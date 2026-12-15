import { cardState } from './state.ts';
import { STATE_REASONS } from './classify.ts';
import { QUEUE_REASONS, rebuildQueue } from './queue.ts';
import { KEY_RE } from './writeback.ts';
import { entryFingerprint, hideAckedEntries } from './entry-acks.ts';
import type { Ack, State, Config, ActionResult, NewComment, AttentionEvent } from './types.ts';

// "owner/repo#123". Has a slash and a '#', so it can never be __proto__ and
// friends when used as a State.prs key.
const PR_REF_RE = /^[\w.-]+\/[\w.-]+#\d+$/;

// The time the current snapshot's data was read (Snapshot.dataAsOf). Not
// updatedAt: that is stamped after every fetch finishes, so a comment that
// landed mid-refresh would sit before it, be missing from the snapshot, and
// be silently treated as seen once acked. Older snapshots fall back to
// updatedAt.
const dataHorizon = (state: State): string =>
  state.snapshot?.dataAsOf ?? state.snapshot?.updatedAt ?? new Date().toISOString();

// The seen horizon an ack records for one comment source: the latest of
// the data horizon, the newest comment the entry actually showed, and the
// previous horizon. The data horizon alone is held back while any source is
// falling back (refresh.ts), so a dismissal during a long partial outage
// would otherwise not cover the comments it showed and they'd re-flag every
// refresh. Like any timestamp horizon it can't recover a comment that
// becomes visible later with an older timestamp (a pending GitHub review's
// inline comments carry their draft time; a refresh can land between the
// tab rendering and the click), so it covers the comments the entry showed
// and anything older. Keeping the previous value means a held horizon can
// never move a card's horizon backward.
export function seenThrough(horizon: string, previous: string | null | undefined, shown: readonly NewComment[], source: NewComment['source']): string {
  let t = horizon;
  for (const c of shown) if (c.source === source && c.createdAt && Date.parse(c.createdAt) > Date.parse(t)) t = c.createdAt;
  return previous && Date.parse(previous) > Date.parse(t) ? previous : t;
}

// Adds an ack for each state reason shown, scoped to the event it was shown
// for (CardState.acks): a newer event raises the reason again (applyAcks in
// classify.ts). Merged into, not overwriting, the earlier acks: a reason
// already acked is hidden from attention and must stay acked. Comment
// reasons never enter this map (the lastSeen watermarks govern those). The
// ack keeps the event's time, or else the data horizon: whatever the user
// saw happened by then. A snapshot from before #172 carries no events, so
// its ack records '' and adopts the current event on the next refresh,
// unless that event is newer than the horizon.
const ackReasons = (prior: Record<string, Ack> | null | undefined, attention: string[], events: Record<string, AttentionEvent> | undefined, horizon: string): Record<string, Ack> | null => {
  const merged = { ...prior };
  for (const r of attention) if (STATE_REASONS.includes(r)) merged[r] = { id: events?.[r]?.id ?? '', at: events?.[r]?.at ?? horizon };
  return Object.keys(merged).length ? merged : null;
};

// Shared ack logic used by the HTTP handler (server/index.ts POST
// /api/action), the CLI and MCP (server/ops.ts) so the transports can never
// drift on semantics. Mutates `state` in place; callers are responsible for
// saveState(). Returns `{ ok: true, jiraStatus }` on success — the
// card's Jira status, or null if the card isn't on the current board (a
// valid no-op: it may have gone Done or never been fetched) — or
// `{ error, status }` on failure.
export function applyAction(args: {
  state: State; config: Config; type: string; key: unknown; reason?: unknown;
}): ActionResult {
  const result = applyActionToSnapshot(args);
  // Every action can change attention, so the queue is rebuilt
  // from the edited snapshot rather than patched alongside it.
  const snap = args.state.snapshot;
  if (!('error' in result) && snap) {
    rebuildQueue(snap, args.config.jira.statuses, args.state.queueSeen, args.state.autoTransitioned);
    snap.needsAttention = hideAckedEntries(snap.needsAttention, args.state.entryAcks);
  }
  return result;
}

function applyActionToSnapshot({ state, type, key, reason }: {
  state: State; type: string; key: unknown; reason?: unknown;
}): ActionResult {
  // Validated once here so every transport (HTTP, CLI direct mode, MCP
  // direct mode) gets the same rejection instead of cardState() silently
  // creating a `state.cards["undefined"]` (or similar) entry for a bad key.
  if (typeof key !== 'string' || !key) {
    return { error: 'key is required and must be a non-empty string', status: 400 };
  }
  // Prototype-pollution guard: `state.cards[key] ??= {...}` in cardState()
  // is a bracket-assignment sink. For key === '__proto__', the read side of
  // that expression returns the live Object.prototype (an inherited
  // accessor, not a missing key), which is never nullish — so `??=` never
  // assigns, and cardState() hands back Object.prototype itself. Every
  // subsequent `cs.lastSeenPr = ...` then lands as a real own-property on
  // Object.prototype, inherited by every plain object for the rest of the
  // process. 'constructor' and 'prototype' are blocked too as the same
  // class of key-as-accessor risk, even though only '__proto__' is
  // exploitable through a plain object today.
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    return { error: `key "${key}" is not allowed`, status: 400 };
  }
  // A PR under review (#179) has no card: it is keyed by its PR ref and
  // dismissed until the PR next changes (State.prs, applied in buildSnapshot).
  if (type === 'ack' && (reason === 'review_requested' || reason === 'review_new_commits' || reason === 'review_reply')) {
    if (!PR_REF_RE.test(key)) return { error: `${reason} acks take a PR ref like owner/repo#123`, status: 400 };
    const rr = state.snapshot?.reviewRequests?.find(r => r.id === key);
    if (!rr) return { ok: true, jiraStatus: null, applied: false };
    rr.dismissed = true;
    (state.prs ??= {})[key] = { dismissedAt: rr.updatedAt };
    return { ok: true, jiraStatus: null };
  }
  // Any other entry (#203), e.g. from a newer AttentionSource or a reason the
  // card and PR paths below don't own: acked by its id, kept hidden until
  // its source renders it differently.
  if (type === 'ack' && typeof reason === 'string' && !(QUEUE_REASONS.includes(reason) && (KEY_RE.test(key) || PR_REF_RE.test(key)))) {
    const e = state.snapshot?.needsAttention.find(x => x.id === `${key}:${reason}`);
    if (e) {
      (state.entryAcks ??= {})[e.id] = entryFingerprint(e);
      return { ok: true, jiraStatus: null };
    }
  }
  // One of the user's card-less PRs: same per-reason semantics as a card
  // (comments advance the seen horizon, state reasons mute while true), and
  // likewise only for a reason the PR currently shows.
  if (type === 'ack' && typeof reason === 'string' && PR_REF_RE.test(key)) {
    const u = state.snapshot?.unlinkedPrs?.find(p => `${p.repo}#${p.number}` === key);
    // Comments may be marked seen even when the entry is not showing (a stale
    // tab, #222): newer comments still land after the watermark.
    if (!u || (reason !== 'new_pr_comments' && !u.attention?.includes(reason))) return { ok: true, jiraStatus: null, applied: false };
    const ps = ((state.ownPrs ??= {})[key] ??= { lastSeenPr: null });
    if (reason === 'new_pr_comments') {
      ps.lastSeenPr = seenThrough(dataHorizon(state), ps.lastSeenPr, u.newComments ?? [], 'github');
      u.newComments = [];
    } else {
      ps.acks = ackReasons(ps.acks, [reason], u.events, dataHorizon(state));
    }
    u.attention = (u.attention ?? []).filter(r => r !== reason);
    return { ok: true, jiraStatus: null };
  }
  // Everything else is validated before cardState() too: it creates a
  // state.cards entry on first touch, so a bad type, reason or a key that is
  // not a Jira key would otherwise grow state.json without limit.
  if (!KEY_RE.test(key)) return { error: 'key must be a Jira issue key like PROJ-123', status: 400 };
  if (type !== 'ack') return { error: 'unknown action type', status: 400 };
  if (reason !== undefined && (typeof reason !== 'string' || !QUEUE_REASONS.includes(reason))) {
    return { error: `reason must be one of ${QUEUE_REASONS.join(', ')}`, status: 400 };
  }
  const cs = cardState(state, key);
  const item = state.snapshot?.groups.flatMap(g => g.items).find(x => x.key === key);
  // "Seen" horizon is the data horizon, not wall-clock time — a comment that
  // arrived after the data was read must still be treated as new.
  const horizon = dataHorizon(state);

  // Per-reason ack: dismisses one Needs Attention entry and leaves the card's other
  // entries alone. Comment reasons advance only their own source's seen
  // horizon; state reasons are muted the same way a full ack mutes them.
  if (typeof reason === 'string') {
    // Only an entry the user can actually see may be dismissed. Recording an
    // ack for a reason not currently on the card would pre-mute it: the next
    // real CI failure would arrive already acked (classifyCard keeps acks
    // whose reason is true) and never surface.
    // Comment reasons are the exception (#222): advancing a watermark to the
    // data horizon cannot hide a comment that arrives later, and the UI's
    // view of the card may be ahead of or behind the server's.
    const comment = reason === 'new_pr_comments' || reason === 'new_jira_comments';
    if (!item || (!comment && !item.attention.includes(reason))) return { ok: true, jiraStatus: item?.jiraStatus ?? null, applied: false };
    if (reason === 'new_pr_comments') cs.lastSeenPr = seenThrough(horizon, cs.lastSeenPr, item.newComments, 'github');
    else if (reason === 'new_jira_comments') cs.lastSeenJira = seenThrough(horizon, cs.lastSeenJira, item.newComments, 'jira');
    else cs.acks = ackReasons(cs.acks, [reason], item.events, horizon);
    const source = reason === 'new_pr_comments' ? 'github' : reason === 'new_jira_comments' ? 'jira' : null;
    item.attention = item.attention.filter(r => r !== reason);
    if (source) item.newComments = item.newComments.filter(c => c.source !== source);
    return { ok: true, jiraStatus: item.jiraStatus };
  }

  // Full ack: marks every comment the card showed as seen and mutes its
  // state-based reasons.
  cs.lastSeenPr = seenThrough(horizon, cs.lastSeenPr, item?.newComments ?? [], 'github');
  cs.lastSeenJira = seenThrough(horizon, cs.lastSeenJira, item?.newComments ?? [], 'jira');
  if (!item) return { ok: true, jiraStatus: null };
  // Record acked state-based reasons so classifyCard keeps them muted on
  // subsequent refreshes — see CardState.acks and ackReasons above.
  cs.acks = ackReasons(cs.acks, item.attention, item.events, horizon);
  item.attention = [];
  item.newComments = [];
  return { ok: true, jiraStatus: item.jiraStatus };
}
