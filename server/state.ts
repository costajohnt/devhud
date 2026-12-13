import { readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { statusGroups } from './classify.ts';
import type { Ack, State, CelebratedEntry, Snapshot, Item, QueueEntry } from './types.ts';

export function emptyState(): State {
  // Null-prototype cards dict: defense in depth against prototype pollution
  // (see the guard in actions.ts). Even with that guard rejecting
  // '__proto__'/'constructor'/'prototype' before a key ever reaches here,
  // a null-prototype object means `state.cards[anyKey]` can never resolve
  // to an inherited accessor like Object.prototype.__proto__ in the first
  // place — cardState()'s `??=` sees a real missing key and assigns
  // normally, no matter what string reaches it.
  return { cards: Object.create(null) as State['cards'], doneCelebrated: [], lastRefreshAt: null, snapshot: null, lastCards: null, lastPrs: null, prLog: {}, autoTransitioned: {}, postedCommentIds: [] };
}

// JSON.parse always produces normal-prototype objects, so the `cards` field
// loaded off disk (or merged in from a parsed file below) needs its
// null prototype re-established after every load — Object.create(null)
// only protects state built fresh via emptyState().
function withNullProtoCards(state: State): State {
  // A pre-#172 ack was taken on data no newer than the last snapshot's.
  const asOf = state.snapshot?.dataAsOf ?? state.snapshot?.updatedAt;
  const horizon = typeof asOf === 'string' ? asOf : null;
  state.cards = Object.assign(Object.create(null), state.cards) as State['cards'];
  for (const k of Object.keys(state.cards)) {
    const cs = state.cards[k];
    // A null/non-object entry (plausible hand-edit to "reset" a card) must
    // not throw here — that would send a perfectly parseable file down the
    // corruption path and discard it wholesale. Drop the entry instead;
    // cardState() recreates it on demand.
    if (cs === null || typeof cs !== 'object') {
      console.warn(`devhud: card ${k} has a malformed entry in the state file; dropping it`);
      delete state.cards[k];
      continue;
    }
    migrateAcks(cs, `card ${k}`, horizon);
    // Manual pins went with the bucket board (#171); drop them so the next
    // save stops writing them.
    const legacy = cs as { override?: unknown; overrideAt?: unknown; lastStatus?: unknown };
    delete legacy.override;
    delete legacy.overrideAt;
    delete legacy.lastStatus;
  }
  for (const [ref, ps] of Object.entries(state.ownPrs ?? {})) {
    if (ps && typeof ps === 'object') migrateAcks(ps, `PR ${ref}`, horizon);
  }
  return state;
}

// Pre-#172 acks were a list of reasons muted while continuously true
// (ackedReasons, plus autoTransitionEvent scoping the two decision
// reasons). Each becomes an event-scoped ack: the auto-transition ones keep
// their event id (same format), the rest record '' and adopt whatever event
// is current on the next healthy refresh unless it is newer than the last
// snapshot's data, so an upgrade keeps everything acked muted until
// something newer happens. state.json is hand-editable: acks of the wrong
// shape reset to null here at the load boundary rather than throwing inside
// classify on every refresh; applyAcks drops element junk (unknown reasons,
// malformed acks).
type LegacyAcks = { acks?: Record<string, Ack> | null; ackedReasons?: unknown; autoTransitionEvent?: unknown };
function migrateAcks(o: LegacyAcks, what: string, horizon: string | null): void {
  const { ackedReasons: old, autoTransitionEvent: event } = o;
  delete o.ackedReasons;
  delete o.autoTransitionEvent;
  if (o.acks != null && (typeof o.acks !== 'object' || Array.isArray(o.acks))) {
    console.warn(`devhud: ${what} has malformed acks in the state file; resetting them`);
    o.acks = null;
  }
  if (old == null) return;
  if (!Array.isArray(old)) {
    console.warn(`devhud: ${what} has a malformed ackedReasons in the state file; dropping it`);
    return;
  }
  const scoped = typeof event === 'string' ? event : '';
  const acks: Record<string, Ack> = { ...o.acks };
  for (const r of old) {
    if (typeof r === 'string') acks[r] ??= { id: r === 'merged_multi_pr' || r === 'auto_transition_blocked' ? scoped : '', at: horizon };
  }
  o.acks = Object.keys(acks).length ? acks : null;
}

// Older states carry a `celebrated` list of merged PRs (plain "org/repo#42"
// strings in the oldest files, `{ id, at }` later) and a `mergedTotal`, and
// may predate the prLog field. Synthesize a minimal prLog entry for every
// celebrated merge so the charts don't lose merge history, then drop both
// legacy keys so the next save stops writing them. Real PR lifecycle data
// (openedAt/closedAt) stays unknown for these — only mergedAt is
// recoverable from the celebrated timestamp.
type LegacyState = State & { celebrated?: (CelebratedEntry | string)[]; mergedTotal?: unknown };
function migratePrLog(state: LegacyState): State {
  state.prLog = state.prLog ?? {};
  for (const e of state.celebrated ?? []) {
    const { id, at } = typeof e === 'string' ? { id: e, at: null } : e;
    if (state.prLog[id]) continue;
    state.prLog[id] = { id, repo: id.split('#')[0] ?? id, openedAt: null, mergedAt: at, closedAt: null };
  }
  delete state.celebrated;
  delete state.mergedTotal;
  return state;
}

// Snapshots persisted before #171 carry `buckets` (plus `todo`/`blocked`
// lists) instead of `groups`. Their bucket items regroup by Jira status
// (default order; the next refresh applies config.jira.statusOrder); the
// todo/blocked rows lack Item fields and return on the next refresh.
// Pre-filed snapshots omit `filed`. The web client reads these
// unconditionally, so a missing key would crash the board on first load of
// an old state.json.
type LegacySnapshot = Snapshot & { buckets?: unknown; todo?: unknown; blocked?: unknown; queue?: unknown };
function migrateSnapshot(state: State): State {
  const snap = state.snapshot as LegacySnapshot | null;
  if (snap && !Array.isArray(snap.groups)) {
    const old = snap.buckets && typeof snap.buckets === 'object' ? Object.values(snap.buckets) : [];
    const items = (old.filter(Array.isArray).flat() as Item[]).filter(i => i && typeof i.jiraStatus === 'string');
    for (const i of items) { const legacy = i as { bucket?: unknown; pinned?: unknown; pinnedAt?: unknown }; delete legacy.bucket; delete legacy.pinned; delete legacy.pinnedAt; }
    snap.groups = statusGroups(items);
  }
  const legacyQueue = snap?.queue;
  if (snap) { delete snap.buckets; delete snap.todo; delete snap.blocked; delete snap.queue; }
  if (state.snapshot && !Array.isArray(state.snapshot.filed)) {
    state.snapshot.filed = [];
  }
  // The next refresh (or ops.ts rebuildQueue) rebuilds it; empty until then
  // is the honest value. `queue` is the pre-#172 name, read but no longer
  // written (0.3.0).
  if (state.snapshot && !Array.isArray(state.snapshot.needsAttention)) {
    state.snapshot.needsAttention = Array.isArray(legacyQueue) ? legacyQueue as QueueEntry[] : [];
  }
  if (state.snapshot && !Array.isArray(state.snapshot.reviewRequests)) {
    state.snapshot.reviewRequests = [];
  }
  // The refresh fallbacks that moved out of the snapshot. Absent in older
  // files; anything but an array counts as absent, so refresh falls back to
  // the snapshot's copies instead of throwing.
  if (!Array.isArray(state.lastFiled)) delete state.lastFiled;
  if (!Array.isArray(state.lastReviewRequests)) delete state.lastReviewRequests;
  return state;
}

// Fields added for the auto-transition safety work (H1/L3). postedCommentIds
// is legacy-only since #177 (nothing appends to it; it still filters the
// own-reply watermark in classify). Hand-editable
// file, so anything of the wrong shape resets to the empty default rather
// than throwing inside the tick.
function migrateWritebackLedgers(state: State): State {
  const at = state.autoTransitioned;
  state.autoTransitioned = at && typeof at === 'object' && !Array.isArray(at) ? at : {};
  state.postedCommentIds = Array.isArray(state.postedCommentIds)
    ? state.postedCommentIds.filter((x): x is string => typeof x === 'string')
    : [];
  return state;
}

// A missing file is the normal first-run case (no warn). An existing but
// unparseable file is a corruption signal: warn and fall back to the
// rotating .bak written by saveState, rather than silently losing acks and horizons.
export function loadState(path: string): State {
  const hydrate = (json: string): State =>
    withNullProtoCards(migrateWritebackLedgers(migrateSnapshot(migratePrLog({ ...emptyState(), ...JSON.parse(json) }))));
  const fromBak = (): State | null => {
    try { return hydrate(readFileSync(path + '.bak', 'utf8')); }
    catch { return null; }
  };
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch {
    // A missing state file is the normal first-run case, so no warning when
    // there's no .bak either. But it's ALSO what an interrupted save used to
    // leave behind, and treating that as first-run silently discarded every
    // ack, seen horizon and the whole prLog with a good backup sitting
    // right next to it — so check for one before concluding there's nothing.
    const recovered = fromBak();
    if (!recovered) return emptyState();
    console.warn(`devhud: state file at ${path} is missing; recovered from ${path}.bak`);
    return recovered;
  }
  try { return hydrate(raw); }
  catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.warn(`devhud: state file at ${path} is unparseable (${message}); falling back to ${path}.bak`);
    return fromBak() ?? emptyState();
  }
}

// state.json, its .bak and server.pid hold Jira summaries and comments (or
// point at them), so they are owner-only. Written to a sibling temp file and
// renamed into place: readers never see a half-written file, and the target
// takes the temp file's 0600 mode even when an older 0644 copy exists
// (writeFileSync's `mode` only applies when it creates the file, so a stale
// temp file left by a crash is chmodded too).
export function writeFilePrivate(path: string, data: string): void {
  // The pid file can be written before any state save, and an installed
  // package's data dir (~/.devhud/data) does not exist on first run.
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

// Only copy the current file into .bak when it actually parses as JSON.
// Backing up a corrupt current file would overwrite a still-good .bak with
// garbage, destroying the one fallback loadState relies on.
export function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  let current: string | null;
  try { current = readFileSync(path, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; current = null; }
  if (current !== null) {
    let valid = true;
    try { JSON.parse(current); } catch { valid = false; }
    // Copy, not rename. Renaming the live file out of the way left NO
    // state.json at all until the tmp rename below landed; a crash in that
    // window was unrecoverable data loss. Writing a copy keeps a valid
    // state.json present at every instant: during the .bak write and the tmp
    // write the original is untouched, and the swap itself is one atomic
    // rename. A torn .bak costs nothing — state.json is still good.
    if (valid) writeFilePrivate(path + '.bak', current);
  }
  writeFilePrivate(path, JSON.stringify(state, null, 2));
}

// Placeholder shape for GET /api/data (and the CLI's direct-mode `status`)
// before any refresh has ever run, so callers get a well-formed empty board
// instead of null. Must carry every top-level key buildSnapshot() produces —
// board.tsx and friends read fields like doneCards.length unconditionally,
// so a missing key here crashes the web client on true first boot rather
// than just showing an empty state.
export function emptySnapshot(): Snapshot {
  return {
    updatedAt: null, dataAsOf: null, errors: { jira: null, github: null },
    groups: [], needsAttention: [], reviewRequests: [], unlinkedPrs: [],
    doneCards: [], doneTotal: 0, newlyDone: [], recentActivity: [],
    prLog: [], filed: [],
  };
}

export function cardState(state: State, key: string) {
  return (state.cards[key] ??= { lastSeenPr: null, lastSeenJira: null });
}
