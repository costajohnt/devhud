// Write-back to Jira/GitHub: the only code in devhud that mutates
// external systems. Everything else (refresh, ack) is read-only or
// local-only. Plain fetch, same shape as jira.ts/github.ts — no deps,
// 30s timeouts, throws Error on a non-2xx response.
//
// Gated hard, on by nobody by default: config.writeEnabled must be true,
// and demo mode always refuses regardless of the flag (there's nothing
// real to write to). See checkWriteGate/performWrite below — every write
// path (POST /api/write, the CLI's transition/comment/pr-comment commands,
// the MCP write tools) goes through performWrite() so the gate and the
// post-write refresh can't drift between callers, mirroring applyAction's
// role for ack.
import { createHash } from 'node:crypto';
import { refresh } from './refresh.ts';
import { DEFAULT_AUTO_TRANSITION, loadConfig, qualifyRepo } from './config.ts';
import { fetchBranches, resolveIdentity } from './github.ts';
import { mentions } from './link.ts';
import { autoStartId, autoTransitionId, hasQaInstructions, isAutoStartId, isBlocked, isCanceled, isDone, isPreTest, isTodo, primaryStatus, sameStatus } from './classify.ts';
import { adfToText, basicAuth, fetchStatusChanges, jiraFetch, statusCategory, type AdfNode } from './jira.ts';
import type { AutoTransitionConfig, AutoTransitionRecord, Card, Config, Item, JiraConfig, GithubConfig, Pr, Snapshot, State, StatusNames, WriteGateResult, WriteResult } from './types.ts';

interface JiraTransition {
  id: string;
  to?: { name?: string };
}

// One paragraph node's content: a blank-line-free run of text, hardBreak
// nodes standing in for single \n line breaks within it. ADF has no notion
// of a literal newline inside a text node — every \n has to become either a
// paragraph boundary (blank line) or an explicit hardBreak node.
function adfParagraph(paragraphText: string) {
  const content: Array<{ type: string; text?: string }> = [];
  paragraphText.split('\n').forEach((line, i) => {
    if (i > 0) content.push({ type: 'hardBreak' });
    if (line) content.push({ type: 'text', text: line });
  });
  return { type: 'paragraph', content };
}

/**
 * Minimal ADF (Atlassian Document Format) doc from plain text: blank lines
 * (\n\n or more) become paragraph breaks, single \n becomes a hardBreak
 * within a paragraph. No formatting beyond that — this exists to make a
 * multi-line comment/description readable in Jira's UI, not to support
 * markdown or rich text.
 */
export function buildAdfDoc(text: string) {
  // Normalize Windows (\r\n) and old-Mac (\r) line endings to \n before
  // splitting, so a \r never ends up sitting inside an ADF text node (ADF
  // has no meaning for a literal \r any more than it does for \n).
  const normalized = text.replace(/\r\n?/g, '\n');
  const paragraphs = normalized.split(/\n{2,}/).map(adfParagraph);
  return { type: 'doc', version: 1, content: paragraphs.length ? paragraphs : [adfParagraph('')] };
}

// Case-insensitive match on transition.to.name (the workflow status a
// transition leads to, not the transition's own name/id — "targetStatusName"
// is what a caller thinks of as the destination status).
export function findTransition(transitions: JiraTransition[], targetStatusName: string | undefined): JiraTransition {
  const target = (targetStatusName ?? '').toLowerCase();
  const match = transitions.find(t => (t.to?.name ?? '').toLowerCase() === target);
  if (match) return match;
  const available = transitions.map(t => t.to?.name).filter(Boolean);
  throw new Error(
    `no transition to "${targetStatusName}" available from the card's current status; ` +
    `available: ${available.length ? available.join(', ') : '(none)'}`,
  );
}

export async function transitionCard(cfg: JiraConfig, key: string, targetStatusName: string | undefined): Promise<{ transitionedTo: string }> {
  const auth = basicAuth(cfg);
  // performWrite already validates key against KEY_RE before this is ever
  // called; encodeURIComponent here is belt-and-braces for any other caller.
  const url = new URL(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, cfg.baseUrl);
  const data = await (await jiraFetch(url, auth)).json() as { transitions?: JiraTransition[] };
  const transition = findTransition(data.transitions ?? [], targetStatusName);
  await jiraFetch(url, auth, { transition: { id: transition.id } });
  return { transitionedTo: transition.to?.name ?? '' };
}

// Live status of one issue, read straight from Jira (not the last refresh).
// autoTransitionMergedCards calls this immediately before each transition so
// a card a human moved since the last tick is not moved again, and once
// after it to read the new status back. statusCategory is mapped exactly as
// jira.ts's mapIssue does: anything other than 'new' | 'indeterminate' |
// 'done' becomes '' (name-only matching).
export interface LiveStatus extends Pick<Card, 'status' | 'statusCategory'> {
  // Status transitions from the issue's changelog, oldest first. Optional:
  // callers (and test stubs) that only need the current status omit it.
  statusChanges?: { to: string; at: string }[];
  // Readiness inputs (#175). description is the raw ADF document, so a QA
  // block can be appended without rewriting what is there. Optional: test
  // stubs that only need the status omit them (read as empty).
  fixVersions?: string[];
  labels?: string[];
  description?: AdfNode | null;
}

export async function getIssueStatus(cfg: JiraConfig, key: string, withChanges = true): Promise<LiveStatus> {
  const url = new URL(`/rest/api/3/issue/${encodeURIComponent(key)}`, cfg.baseUrl);
  url.searchParams.set('fields', 'status,fixVersions,labels,description');
  const data = await (await jiraFetch(url, basicAuth(cfg))).json() as { fields?: {
    status?: { name?: string; statusCategory?: { key?: string } };
    fixVersions?: { name?: string }[]; labels?: string[]; description?: AdfNode | null;
  } };
  const f = data.fields;
  return {
    status: f?.status?.name ?? '',
    statusCategory: statusCategory(f?.status?.statusCategory?.key),
    fixVersions: (f?.fixVersions ?? []).map(v => v.name ?? '').filter(Boolean),
    labels: f?.labels ?? [],
    description: f?.description ?? null,
    ...(withChanges ? { statusChanges: await fetchStatusChanges(cfg, key) } : {}),
  };
}

// PUT /issue/{key}: an issue edit, `fields` (set) or `update` (add/remove
// operations). Jira answers 204 with no body.
export async function updateIssue(cfg: JiraConfig, key: string, body: unknown): Promise<void> {
  const url = new URL(`/rest/api/3/issue/${encodeURIComponent(key)}`, cfg.baseUrl);
  await jiraFetch(url, basicAuth(cfg), body, 'PUT');
}

// The existing ADF description with text appended after a divider (rule).
// Existing nodes are kept verbatim; a null description becomes the text alone.
export function appendToAdf(doc: AdfNode | null | undefined, text: string) {
  const added = buildAdfDoc(text).content;
  const existing = doc?.content ?? [];
  return { ...(doc ?? {}), type: 'doc', version: 1, content: existing.length ? [...existing, { type: 'rule' }, ...added] : added };
}

// Resolves with the new comment's id when Jira's response carries one (it
// does: POST /issue/{key}/comment returns the created comment), so
// performWrite can record it in State.postedCommentIds (L3). A response body
// that isn't JSON is not an error — the comment was created either way.
export async function commentCard(cfg: JiraConfig, key: string, body: string): Promise<{ commentId?: string }> {
  // See transitionCard: belt-and-braces encodeURIComponent, key is already
  // validated by performWrite before reaching this function.
  const url = new URL(`/rest/api/3/issue/${encodeURIComponent(key)}/comment`, cfg.baseUrl);
  const res = await jiraFetch(url, basicAuth(cfg), { body: buildAdfDoc(body) });
  let id: unknown;
  try { id = ((await res.json()) as { id?: unknown } | null)?.id; } catch { id = undefined; }
  return id != null && id !== '' ? { commentId: String(id) } : {};
}

// Bound on State.postedCommentIds: only recent comments can still sit in a
// card's fetched comment list, so older ids are dead weight.
export const POSTED_COMMENT_IDS_MAX = 200;

export function recordPostedComment(state: State, id: string): void {
  const ids = (state.postedCommentIds ?? []).filter(x => x !== id);
  ids.push(id);
  state.postedCommentIds = ids.slice(-POSTED_COMMENT_IDS_MAX);
}

export async function commentPr(cfg: GithubConfig, repo: string, number: number, body: string): Promise<Record<string, never>> {
  const res = await fetch(`https://api.github.com/repos/${repo}/issues/${number}/comments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${resolveIdentity(cfg, repo).token}`, Accept: 'application/vnd.github+json', 'content-type': 'application/json' },
    body: JSON.stringify({ body }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return {};
}

// Demo mode has nothing real to write to, so it always refuses regardless
// of writeEnabled — but that's not an error state (nothing is misconfigured),
// so callers get a "stub success" shape ({ blocked: true, demo: true, ... })
// rather than one that reads as a failure. writeEnabled: false outside demo
// IS the user's explicit configuration blocking real writes, so that one
// stays a real refusal.
export function checkWriteGate(config: Pick<Config, 'demo' | 'writeEnabled'>): WriteGateResult {
  if (config.demo) {
    return { blocked: true, demo: true, message: 'demo mode: write-back is a no-op (nothing real to write to)' };
  }
  if (!config.writeEnabled) {
    return { blocked: true, demo: false, message: 'write-back disabled; set writeEnabled: true in config.json' };
  }
  return { blocked: false };
}

const WRITE_TYPES = ['transition', 'comment', 'pr_comment'];

// Jira issue key: one or more letters/digits/underscores starting with a
// letter, a dash, then digits (e.g. "PROJ-123"). Rejects anything that
// could smuggle a path segment (e.g. "PROJ-1/../x") into the URL built in
// transitionCard/commentCard below.
export const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
// "org/repo" — word chars, dots, and dashes only, exactly one slash.
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export interface PerformWriteArgs {
  state: State;
  type: string;
  key?: string;
  repo?: string;
  number?: number;
  body?: string;
  status?: string;
  refreshFn?: typeof refresh;
  configPath?: string;
  loadConfigFn?: typeof loadConfig;
  // 'mcp' when an MCP tool asked for the write (audit M4): MCP writes need
  // mcpWriteEnabled as well as writeEnabled, so turning write-back on for
  // the CLI doesn't also hand it to an agent reading third-party text.
  source?: 'mcp';
}

// Shared entry point for every write path. `state` is mutated in place by
// the post-write refresh (same contract as applyAction) — callers persist
// it themselves. `refreshFn` defaults to the real refresh() and exists so
// tests can inject a throwing stub without reaching for module mocking.
// `configPath`/`loadConfigFn` exist for the same reason, feeding the fresh
// re-read below — see that comment for what/why.
// Returns:
//   - { ok: true, demo: true, message } — demo-mode stub, nothing written
//   - { ok: true, ...writebackResult } — real write succeeded, board refreshed
//   - { ok: true, ...writebackResult, refreshError } — write succeeded, but
//     the post-write refresh failed; still a success (the external write
//     went through), refreshError is a warning for the caller to surface,
//     not a reason to report the whole call as failed
//   - { error, status } — validation failure, gate refusal, or write failure
// There is no `config` argument: the gate reads a fresh config from disk
// instead of trusting a possibly-stale in-memory one.
export async function performWrite({
  state, type, key, repo, number, body, status,
  refreshFn = refresh, configPath, loadConfigFn = loadConfig, source,
}: PerformWriteArgs): Promise<WriteResult> {
  if (!WRITE_TYPES.includes(type)) {
    return { error: `unknown write type "${type}"`, status: 400 };
  }
  // HTTP and MCP callers can send any JSON shape; the Jira/GitHub calls
  // below assume strings (audit L3).
  if ([key, repo, body, status].some(v => v !== undefined && typeof v !== 'string')) {
    return { error: 'key, repo, body and status must be strings', status: 400 };
  }
  if (type === 'transition' && (!key || !status)) {
    return { error: 'transition requires key and status', status: 400 };
  }
  if (type === 'comment' && (!key || !body)) {
    return { error: 'comment requires key and body', status: 400 };
  }
  if (type === 'pr_comment' && (!repo || !number || !body)) {
    return { error: 'pr_comment requires repo, number, and body', status: 400 };
  }
  if ((type === 'transition' || type === 'comment') && !KEY_RE.test(key ?? '')) {
    return { error: `invalid Jira issue key "${key}"`, status: 400 };
  }
  if (type === 'pr_comment' && (!REPO_RE.test(repo ?? '') || !Number.isInteger(number))) {
    return { error: `invalid repo "${repo}" or PR number`, status: 400 };
  }

  // Re-read config from disk fresh on every write (not the possibly-
  // long-lived in-memory `config` a caller loaded once at process start),
  // so flipping writeEnabled (or demo) in config.json takes effect on the
  // very next write, with no server/CLI/MCP restart needed. loadConfig()
  // is cheap — one readFileSync + JSON.parse.
  //
  // Fails CLOSED, not open: if the re-read throws, this refuses the write
  // rather than falling back to the caller's possibly-stale in-memory
  // config. The whole point of re-reading is that config.json is the
  // current source of truth for "is writing allowed" — silently trusting
  // a stale in-memory config on read failure would mean deleting
  // config.json (or making it briefly unreadable) doesn't actually stop a
  // long-running process from continuing to write.
  let liveConfig: Config;
  try {
    liveConfig = loadConfigFn(configPath);
  } catch (e) {
    return { error: `config re-read failed (${(e as Error).message}); refusing write`, status: 403 };
  }

  const gate = checkWriteGate(liveConfig);
  if (gate.blocked) {
    if (gate.demo) return { ok: true, demo: true, message: gate.message ?? '' };
    return { error: gate.message ?? 'write-back disabled', status: 403 };
  }
  if (source === 'mcp' && !liveConfig.mcpWriteEnabled) {
    return { error: 'MCP write-back disabled; set mcpWriteEnabled: true in config.json to let MCP tools write (writeEnabled alone covers the CLI)', status: 403 };
  }

  // Scope, not just shape: KEY_RE/REPO_RE stop URL smuggling, but the trust
  // question for the MCP surface is "is this a resource this dashboard
  // manages" — board text is attacker-adjacent (see mcp/handlers.ts's
  // UNTRUSTED_TEXT_NOTE), and without this a prompt-injected agent with
  // writeEnabled on could transition/comment ANY issue or repo the tokens
  // reach. Checked against the fresh liveConfig, same as the gate.
  if ((type === 'transition' || type === 'comment') && !key!.startsWith(`${liveConfig.jira.projectKey}-`)) {
    return { error: `key "${key}" is outside the configured project ${liveConfig.jira.projectKey}`, status: 403 };
  }
  // Same normalization rule as fetchPrs (github.ts): a repos[] entry may
  // already be fully qualified ("otherorg/svc"); only bare names get the
  // configured org prefixed.
  if (type === 'pr_comment' && !liveConfig.github.repos.some(r => qualifyRepo(r, liveConfig.github.org) === repo)) {
    return { error: `repo "${repo}" is not in the configured github.repos list`, status: 403 };
  }

  let result: { transitionedTo?: string };
  try {
    if (type === 'transition') result = await transitionCard(liveConfig.jira, key!, status);
    else if (type === 'comment') {
      // Record the id before the post-write refresh below so that refresh
      // already excludes it from the own-reply watermark (L3). Every write
      // path persists `state` afterwards: the server saves its in-memory
      // state, and CLI/MCP direct mode (ops.ts opWrite) saves the state it
      // loaded from disk. Best-effort: if that save is blocked the id is
      // lost and the comment counts as the user's own reply, as before.
      const { commentId } = await commentCard(liveConfig.jira, key!, body!);
      if (commentId) recordPostedComment(state, commentId);
      result = {};
    } else result = await commentPr(liveConfig.github, repo!, number!, body!);
  } catch (e) {
    return { error: (e as Error).message, status: 502 };
  }

  // Board reflects the write immediately instead of waiting for the next
  // poll. quiet: this call has no business writing to a CLI/MCP caller's
  // stdout on its own (and the old console.log monkeypatch here could
  // permanently noop logging under concurrent server writes).
  //
  // The write itself already succeeded by this point — a refresh failure
  // (Jira/GitHub hiccup, network blip) must not turn a successful write
  // into a reported failure. Caught separately and returned as a warning
  // field instead.
  let refreshError: string | undefined;
  try {
    await refreshFn({ config: liveConfig, state, quiet: true });
  } catch (e) {
    refreshError = (e as Error).message;
  }

  return refreshError ? { ok: true, ...result, refreshError } : { ok: true, ...result };
}

// attempted counts every candidate, including ones the live re-check skipped
// (neither succeeded nor failed: nothing was POSTed for those). failed
// includes readiness blocks and the multi-PR label.
export interface AutoTransitionResult {
  attempted: number;
  succeeded: number;
  failed: number;
}

// Bound on State.autoTransitioned. One entry per (card, merged PR) ever
// auto-fired; oldest dropped first. 500 is years of merges for one developer.
const AUTO_TRANSITIONED_MAX = 500;

// What readiness needs from the merged PR.
export type PrInfo = Pick<Pr, 'title' | 'url' | 'body' | 'baseBranch'>;

// Fix Version for a base branch: an exact key wins, else the longest
// matching "prefix*" key, so "*" is the fallback. Two distinct keys can't be
// equal-length prefixes of one branch, so a mapping is never ambiguous; the
// only failure is no match (or no base branch).
export function fixVersionFor(map: Record<string, string>, branch: string | undefined): { name: string } | { error: string } {
  if (!branch) return { error: 'no fix version: the PR base branch is unknown' };
  if (Object.hasOwn(map, branch)) return { name: map[branch]! };
  const best = Object.keys(map).filter(k => k.endsWith('*') && branch.startsWith(k.slice(0, -1)))
    .sort((a, b) => b.length - a.length)[0];
  return best !== undefined ? { name: map[best]! } : { error: `no fix version: base branch ${branch} is not in autoTransition.fixVersionByBaseBranch` };
}

// Jira's description field holds ~32k characters; a huge PR body must not
// turn the QA write into a 400.
export const QA_BLOCK_MAX = 10_000;
// What the description (existing text plus the block) may grow to, under
// Jira's ~32k limit with room for the ADF divider.
export const DESCRIPTION_MAX = 30_000;
const QA_HEAD = 'QA instructions\n\n';
const seeMore = (pr: PrInfo) => `\n\n... see ${pr.url}`;

// The QA block to append: the template filled in, else the PR body and
// link. Headed "QA instructions" unless the content already says so, so the
// missing_qa_instructions detector (hasQaInstructions) passes afterwards.
// At most `room` characters: longer content is cut (never inside a
// surrogate pair) and ends "... see <PR link>". null when there is nothing
// to build it from.
export function qaBlock(template: string | undefined, pr: PrInfo, room = QA_BLOCK_MAX): string | null {
  const body = pr.body.trim();
  const fill: Record<string, string> = { prTitle: pr.title, prUrl: pr.url, prBody: body };
  const content = template ? template.replace(/\{(prTitle|prUrl|prBody)\}/g, (_, k: string) => fill[k]!)
    : body ? `${body}\n\nPR: ${pr.url}` : null;
  if (!content?.trim()) return null;
  let text = content;
  if (text.length > room - QA_HEAD.length) {
    let keep = Math.max(0, room - QA_HEAD.length - seeMore(pr).length);
    if (/[\uD800-\uDBFF]/.test(text[keep - 1] ?? '')) keep--;
    text = text.slice(0, keep) + seeMore(pr);
  }
  return hasQaInstructions(text) ? text : QA_HEAD + text;
}

// What a card still needs before it may move to In Test (#175): null fields
// are already satisfied. Pure, so the same inputs give the same plan whether
// read live (the attempt) or from state.lastCards (the retry check).
export interface Readiness {
  multiPr: boolean;
  fixVersion: string | null;
  qa: string | null;
  error: string | null;
}

export function planReadiness(card: Pick<Card, 'labels' | 'fixVersions' | 'description'>, pr: PrInfo, cfg: AutoTransitionConfig): Readiness {
  const multiPr = (card.labels ?? []).some(l => l.toLowerCase() === cfg.multiPrLabel.toLowerCase());
  const errors: string[] = [];
  let fixVersion: string | null = null;
  if (!(card.fixVersions ?? []).length) {
    const m = fixVersionFor(cfg.fixVersionByBaseBranch, pr.baseBranch);
    if ('name' in m) fixVersion = m.name; else errors.push(m.error);
  }
  let qa: string | null = null;
  // The block's budget is what the existing description leaves under
  // DESCRIPTION_MAX; too little for even the heading and the link blocks.
  const room = Math.min(QA_BLOCK_MAX, DESCRIPTION_MAX - card.description.length);
  if (!hasQaInstructions(card.description) && room < QA_HEAD.length + seeMore(pr).length) {
    errors.push('no QA instructions: description too long to append QA instructions');
  } else if (!hasQaInstructions(card.description)) {
    qa = qaBlock(cfg.qaTemplate, pr, room);
    if (qa === null) errors.push(cfg.qaTemplate
      ? 'no QA instructions: autoTransition.qaTemplate rendered empty for this PR'
      : 'no QA instructions: no autoTransition.qaTemplate and the PR body is empty');
  }
  return { multiPr, fixVersion, qa, error: errors.join('; ') || null };
}

// A blocked attempt stores this; it is retried only once the card's (or the
// PR's, or the config's) readiness inputs hash differently. A failed write
// also folds in the UTC day (`day`), so a transient Jira error, or a version
// created later, gets one retry a day.
export const readinessKey = (r: Readiness, day = ''): string => createHash('sha256').update(JSON.stringify(r) + day).digest('hex').slice(0, 16);

// What every auto-transition rule (merged -> In Test #175, started -> In
// Progress #176) runs behind. The config is read fresh from disk, never a
// long-lived in-memory copy, and fails closed (same rule as performWrite),
// so flipping writeEnabled or the rule's flag off stops the very next tick
// without a restart. Then the rule's own opt-in flag, the write gate
// (writeEnabled, never demo), and a snapshot no source degraded: on a Jira
// outage refresh falls back to lastCards, whose statuses may be stale.
function autoGate(flag: 'autoTransitionMerged' | 'autoTransitionStarted', state: State, configPath: string | undefined, loadConfigFn: typeof loadConfig): { config: Config; snapshot: Snapshot } | null {
  let config: Config;
  try {
    config = loadConfigFn(configPath);
  } catch (e) {
    console.error(`auto-transition: config re-read failed (${(e as Error).message}); skipping`);
    return null;
  }
  if (!config[flag] || checkWriteGate(config).blocked) return null;
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.errors?.jira || snapshot.errors?.github) return null;
  return { config, snapshot };
}

type AutoEvent = Pick<AutoTransitionRecord, 'from' | 'pr' | 'branch' | 'wrote' | 'seenInTest' | 'leftTest'>;

// The POST, read-back and ledger half both rules share. target is the status
// the rule moves cards to; a POST counts only once Jira reads the card back
// in it.
function autoLedger({ state, config, target, now, transitionCardFn, getIssueStatusFn }: {
  state: State; config: Config; target: StatusNames; now: () => string;
  transitionCardFn: typeof transitionCard; getIssueStatusFn: typeof getIssueStatus;
}) {
  const ledger = (state.autoTransitioned ??= {});
  const counts = { succeeded: 0, failed: 0 };
  // Settle a POSTed transition from its read-back status ('' = unreadable).
  const settle = (id: string, key: string, event: AutoEvent, back: string) => {
    if (sameStatus(back, target)) {
      console.log(`auto-transition: ${key} ${event.from} -> ${back}${event.wrote?.length ? ` (set ${event.wrote.join(', ')})` : ''}`);
      ledger[id] = { at: now(), ok: true, ...event, to: back };
      counts.succeeded++;
      return;
    }
    const error = back ? `transitioned, but Jira reads the status back as ${back}` : 'transitioned, but the status could not be read back';
    console.error(`auto-transition: ${key} ${error} (not retried for ${event.pr ?? event.branch})`);
    ledger[id] = { at: now(), ok: false, error: error.slice(0, 200), ...event, ...(back ? { to: back } : {}) };
    counts.failed++;
  };
  const readBack = async (key: string): Promise<string | null> => {
    try {
      return (await getIssueStatusFn(config.jira, key, false)).status;
    } catch (e) {
      console.error(`auto-transition: ${key} read-back failed — ${(e as Error).message}`);
      return null;
    }
  };
  return {
    ledger,
    counts,
    // Last tick's POSTs (of the ids `mine` accepts) whose read-back failed:
    // one more read, then settled either way (the card may no longer be a
    // candidate once it moved). By now the card may have moved on (a tester
    // took it from In Test to QA Passed), so the move counts if the board
    // already saw the card in the target status, or the changelog has it
    // entering the target since just before the POST. rec.at is stamped
    // before the POST; the 5 minute margin absorbs clock skew.
    async settlePending(mine: (id: string) => boolean) {
      for (const [id, rec] of Object.entries(ledger)) {
        if (!rec.readBackPending || !mine(id)) continue;
        const key = id.slice(0, id.indexOf('@'));
        let live: LiveStatus | null = null;
        try {
          live = await getIssueStatusFn(config.jira, key);
        } catch (e) {
          console.error(`auto-transition: ${key} read-back failed again — ${(e as Error).message}`);
        }
        const since = Date.parse(rec.at) - 5 * 60_000;
        const reached = rec.seenInTest ? rec.to ?? primaryStatus(target)
          : live && sameStatus(live.status, target) ? live.status
          : live?.statusChanges?.find(c => sameStatus(c.to, target) && Date.parse(c.at) >= since)?.to;
        settle(id, key, {
          from: rec.from, pr: rec.pr, ...(rec.branch ? { branch: rec.branch } : {}), ...(rec.wrote ? { wrote: rec.wrote } : {}),
          ...(rec.seenInTest ? { seenInTest: true } : {}), ...(rec.leftTest ? { leftTest: true } : {}),
        }, reached ?? live?.status ?? '');
      }
    },
    // POST the move, then read the status back. A workflow post-function or
    // a same-named transition can land the card somewhere else, and that is
    // not a success. An unreadable status is not a failure yet: next tick
    // reads it once more (settlePending). Every outcome is recorded, so the
    // attempt is never repeated.
    async move(id: string, key: string, event: AutoEvent) {
      const postedAt = now();
      try {
        await transitionCardFn(config.jira, key, primaryStatus(target));
      } catch (e) {
        const message = (e as Error).message;
        console.error(`auto-transition: ${key} failed — ${message} (not retried for ${event.pr ?? event.branch})`);
        ledger[id] = { at: now(), ok: false, error: message.slice(0, 200), ...event };
        counts.failed++;
        return;
      }
      const back = await readBack(key);
      if (back === null) {
        ledger[id] = { at: postedAt, ok: false, readBackPending: true, error: 'transitioned; status read-back pending', ...event };
        return;
      }
      settle(id, key, event, back);
    },
    // Bound the ledger, oldest dropped first.
    prune() {
      const ids = Object.keys(ledger);
      if (ids.length > AUTO_TRANSITIONED_MAX) {
        ids.sort((a, b) => ledger[a]!.at.localeCompare(ledger[b]!.at));
        for (const old of ids.slice(0, ids.length - AUTO_TRANSITIONED_MAX)) delete ledger[old];
      }
    },
  };
}

// After each tick's refresh, move cards flagged merged_not_in_test to the In
// Test status. Called from the tick in index.ts before it broadcasts.
//
// Does NOT call performWrite() (which triggers a re-entrant refresh and
// doubles API spend). Calls transitionCard() directly; the tick re-runs the
// refresh itself when anything succeeded.
//
// Safety rules (H1), all on top of the config/write gates:
//  - The whole batch is skipped when the snapshot is degraded (errors.jira or
//    errors.github): on a Jira outage refresh falls back to lastCards, and a
//    stale "In Progress" may already be Done in Jira.
//  - Only cards whose current status is pre-test (isPreTest in classify.ts:
//    the configured In Progress/review names, never a To Do- or Done-category
//    status, never In Test or anything after it). The status is read from
//    state.lastCards (which carries statusCategory) when the card is there,
//    else from the snapshot item's jiraStatus name alone.
//  - Live re-check: immediately before each transition the issue's current
//    status is re-read from Jira (getIssueStatus). The snapshot status can be
//    up to refreshIntervalSeconds old, and transitionCard transitions from
//    the LIVE status, so a card a human moved since (to Done, back to To Do,
//    ...) must not be moved. It proceeds only if the live status is still
//    pre-test AND the same status the snapshot saw; otherwise it is skipped
//    and recorded in the ledger ({ ok: false, skipped: true, error }) so it
//    is not re-checked every tick. If the GET itself fails nothing is POSTed
//    and nothing is recorded, so the card is re-checked next tick.
//  - Readiness (#175), decided from that same live read (planReadiness):
//    a card labelled autoTransition.multiPrLabel is never moved (recorded
//    multiPr, raises merged_multi_pr). A card with no Fix Version gets one
//    from the PR base branch mapping, and a description with no QA block gets
//    one appended. If either cannot be built (no mapping, no content)
//    nothing is written; if a write fails the later writes and the
//    transition are not attempted (an earlier successful write stays).
//    Each case records the error (raises auto_transition_blocked) with a
//    retryKey: the attempt is retried only once the readiness inputs change
//    (fix version or QA block added by hand, label removed, PR body or
//    mapping changed), so an unchanged card is never re-written every tick.
//    A failed write (writeFailed) also retries once a UTC day.
//  - Read-back: after the POST the status is read again, and only an In Test
//    status counts as success ({ ok: true, from, to, pr, wrote? }, the event
//    #174 shows, and the informational auto_transitioned item). If that GET
//    fails the record is readBackPending and the next tick reads it once
//    more before settling it.
//  - At most once per (card, merged PR) otherwise: every other attempt,
//    success or failure, is recorded in state.autoTransitioned and never
//    retried, so a workflow with no In Test transition logs one error, not
//    one every tick. The caller persists state.
//
// Per-card errors are logged and swallowed so one unavailable Jira transition
// does not abort the whole batch. transitionCardFn/getIssueStatusFn/
// updateIssueFn/now are injectable for tests.
export async function autoTransitionMergedCards({ state, configPath, loadConfigFn = loadConfig, transitionCardFn = transitionCard, getIssueStatusFn = getIssueStatus, updateIssueFn = updateIssue, now = () => new Date().toISOString() }: {
  state: State;
  configPath?: string;
  loadConfigFn?: typeof loadConfig;
  transitionCardFn?: typeof transitionCard;
  getIssueStatusFn?: typeof getIssueStatus;
  updateIssueFn?: typeof updateIssue;
  now?: () => string;
}): Promise<AutoTransitionResult> {
  const gate = autoGate('autoTransitionMerged', state, configPath, loadConfigFn);
  if (!gate) return { attempted: 0, succeeded: 0, failed: 0 };
  const { config, snapshot } = gate;

  const statuses = config.jira.statuses;
  const rules = config.autoTransition ?? DEFAULT_AUTO_TRANSITION;
  const run = autoLedger({ state, config, target: statuses.inTest, now, transitionCardFn, getIssueStatusFn });
  const { ledger, counts } = run;
  const lastCards = new Map((state.lastCards ?? []).map(c => [c.key, c]));
  const lastPrs = new Map((state.lastPrs ?? []).map(p => [`${p.repo}#${p.number}`, p]));
  const prInfo = (item: Item): PrInfo => {
    const p = lastPrs.get(`${item.pr!.repo}#${item.pr!.number}`);
    return { title: p?.title ?? '', url: item.pr!.url, body: p?.body ?? '', ...(p?.baseBranch ? { baseBranch: p.baseBranch } : {}) };
  };
  const today = () => now().slice(0, 10);
  // A recorded attempt is final unless it was a readiness block whose inputs
  // (as of this refresh, plus the day for a failed write) no longer hash to
  // what it was decided on.
  const retryable = (item: Item, rec: AutoTransitionRecord): boolean => {
    const card = lastCards.get(item.key);
    return !!rec.retryKey && !!card && readinessKey(planReadiness(card, prInfo(item), rules), rec.writeFailed ? today() : '') !== rec.retryKey;
  };
  // The pre-POST changelog check below already ruled out an earlier
  // post-merge In Test for these.
  await run.settlePending(id => !isAutoStartId(id));

  // Items have already had acked reasons filtered out by classifyCard, but
  // the spec asks for an explicit ack check here too — belt-and-braces.
  const candidates = snapshot.groups.flatMap(g => g.items).filter(item => {
    if (!item.attention.includes('merged_not_in_test')) return false;
    // Same project scope check performWrite applies to transitions.
    if (!item.key.startsWith(`${config.jira.projectKey}-`)) return false;
    if (Object.hasOwn(state.cards[item.key]?.acks ?? {}, 'merged_not_in_test')) return false;
    if (!item.pr || item.pr.state !== 'merged') return false;
    const rec = ledger[autoTransitionId(item.key, item.pr)];
    if (rec && !retryable(item, rec)) return false;
    const card = lastCards.get(item.key);
    return isPreTest(card ?? { status: item.jiraStatus }, statuses);
  });

  for (const item of candidates) {
    const id = autoTransitionId(item.key, item.pr!);
    const prName = `${item.pr!.repo}#${item.pr!.number}`;
    const seen = lastCards.get(item.key)?.status ?? item.jiraStatus;
    let live: LiveStatus;
    try {
      live = await getIssueStatusFn(config.jira, item.key);
    } catch (e) {
      // Transient (network/5xx): no POST, no ledger entry, retried next tick.
      console.error(`auto-transition: ${item.key} live status check failed — ${(e as Error).message} (will retry next tick)`);
      continue;
    }
    if (!sameStatus(live.status, seen) || !isPreTest(live, statuses)) {
      const reason = `status changed: ${seen} -> ${live.status || '(none)'}`;
      console.log(`auto-transition: ${item.key} skipped — ${reason}`);
      ledger[id] = { at: now(), ok: false, skipped: true, error: reason.slice(0, 200) };
      continue;
    }
    // A trip In Test -> back to pre-test between two refreshes leaves no
    // reachedTestAt stamp, so the old merge looks unhandled (audit M2). The
    // changelog says whether the card already went through QA after this
    // merge: if so, QA sent it back and moving it again would undo that.
    const mergedAt = lastPrs.get(prName)?.mergedAt;
    // Any post-merge move to a status that isn't pre-test by name counts:
    // the changelog carries no status category, so a Done-category status
    // with another name (Closed, Released), a jump straight to a post-test
    // status, Canceled, or a since-renamed In Test would otherwise slip
    // through. A false skip only leaves a ledger entry and the flag up.
    const afterMerge = mergedAt ? (live.statusChanges ?? []).find(c =>
      Date.parse(c.at) >= Date.parse(mergedAt) && !isPreTest({ status: c.to, statusCategory: '' }, statuses)) : undefined;
    if (afterMerge) {
      const reason = `already went to ${afterMerge.to} after the merge (${afterMerge.at}); not moving it again`;
      console.log(`auto-transition: ${item.key} skipped — ${reason}`);
      ledger[id] = { at: now(), ok: false, skipped: true, error: reason.slice(0, 200) };
      continue;
    }

    // Readiness, from the live read. `after` tracks what is still missing as
    // writes land, so a block's retryKey matches the card it leaves behind.
    const plan = planReadiness({ labels: live.labels, fixVersions: live.fixVersions, description: adfToText(live.description).trim() }, prInfo(item), rules);
    const wrote: string[] = [];
    const block = (error: string, after: Readiness, extra: Partial<AutoTransitionRecord> = {}) => {
      console.log(`auto-transition: ${item.key} blocked — ${error}`);
      ledger[id] = { at: now(), ok: false, error: error.slice(0, 200), retryKey: readinessKey(after, extra.writeFailed ? today() : ''), ...(wrote.length ? { wrote: [...wrote] } : {}), ...extra };
      counts.failed++;
    };
    if (plan.multiPr) { block(`labelled ${rules.multiPrLabel}: other PRs may still be open`, plan, { multiPr: true }); continue; }
    if (plan.error) { block(plan.error, plan); continue; }
    const after = { ...plan };
    const writes: { label: string; field: 'fixVersion' | 'qa'; body: unknown }[] = [];
    if (plan.fixVersion) writes.push({ label: `fix version ${plan.fixVersion}`, field: 'fixVersion', body: { update: { fixVersions: [{ add: { name: plan.fixVersion } }] } } });
    if (plan.qa) writes.push({ label: 'QA instructions', field: 'qa', body: { fields: { description: appendToAdf(live.description, plan.qa) } } });
    let writeError: string | null = null;
    for (const w of writes) {
      try {
        await updateIssueFn(config.jira, item.key, w.body);
        wrote.push(w.label);
        after[w.field] = null;
      } catch (e) {
        writeError = `could not set ${w.label}: ${(e as Error).message}`;
        break;
      }
    }
    if (writeError) { block(writeError, after, { writeFailed: true }); continue; }

    await run.move(id, item.key, { from: live.status, pr: prName, ...(wrote.length ? { wrote } : {}) });
  }
  run.prune();
  return { attempted: candidates.length, ...counts };
}

// After each tick's refresh, move cards whose work has started to In
// Progress (#176). Same gates, live re-check, read-back and once-only
// ledger as autoTransitionMergedCards, through the same helpers.
//
//  - Eligible: a card of the configured project assigned to the user, in a
//    To Do-category status (New, To Do, Assigned; isTodo), never Blocked,
//    Canceled or Done, with no ledger entry yet (autoStartId: once per card,
//    success or failure, so a workflow with no In Progress transition logs
//    one error, not one every tick).
//  - Started: its linked PR is open (draft or not; link.ts decides the
//    link), else a branch in a configured repo names its key (link.ts
//    mentions: word-bounded, so PROJ-1 is not PROJ-12). Branches come from
//    one refs query per repo (github.ts fetchBranches), sent only when some
//    eligible card has no open PR. A repo whose query fails (no identity,
//    no access, GitHub down) is logged and skipped; the cards it would have
//    matched are tried next tick. Commits are not a trigger: a commit with
//    no branch or PR would need a commit search per repo per tick.
//  - Live re-check: the status is read from Jira just before the POST. A
//    card no longer in a To Do status (a human started, blocked or closed
//    it) is skipped and recorded. So is one whose changelog shows it was In
//    Progress (or anything after) before: a human moved it back, and an old
//    branch must not undo that.
//  - Success is a quiet trail event (refresh.ts cardTrail, "devhud moved to
//    In Progress"), not a Needs Attention item. A failed POST or a read-back
//    elsewhere raises auto_start_blocked (classify.ts startAttention).
export async function autoTransitionStartedCards({ state, configPath, loadConfigFn = loadConfig, transitionCardFn = transitionCard, getIssueStatusFn = getIssueStatus, fetchBranchesFn = fetchBranches, now = () => new Date().toISOString() }: {
  state: State;
  configPath?: string;
  loadConfigFn?: typeof loadConfig;
  transitionCardFn?: typeof transitionCard;
  getIssueStatusFn?: typeof getIssueStatus;
  fetchBranchesFn?: typeof fetchBranches;
  now?: () => string;
}): Promise<AutoTransitionResult> {
  const gate = autoGate('autoTransitionStarted', state, configPath, loadConfigFn);
  if (!gate) return { attempted: 0, succeeded: 0, failed: 0 };
  const { config, snapshot } = gate;
  const { statuses, projectKey } = config.jira;
  const run = autoLedger({ state, config, target: statuses.inProgress ?? 'In Progress', now, transitionCardFn, getIssueStatusFn });
  await run.settlePending(isAutoStartId);

  const notStarted = (c: Pick<Card, 'status' | 'statusCategory'>) =>
    isTodo(c, statuses) && !isBlocked(c, statuses) && !isCanceled(c, statuses) && !isDone(c, statuses);
  const lastCards = new Map((state.lastCards ?? []).map(c => [c.key, c]));
  const eligible = snapshot.groups.flatMap(g => g.items).filter(item => {
    if (!item.key.startsWith(`${projectKey}-`) || run.ledger[autoStartId(item.key)]) return false;
    const card = lastCards.get(item.key);
    if (card?.assigneeId !== undefined && card.assigneeId !== card.myAccountId) return false;
    return notStarted(card ?? { status: item.jiraStatus });
  });

  const triggers = new Map<string, Pick<AutoTransitionRecord, 'pr' | 'branch'>>();
  for (const item of eligible) {
    if (item.pr?.state === 'open') triggers.set(item.key, { pr: `${item.pr.repo}#${item.pr.number}` });
  }
  const noPr = eligible.filter(item => !triggers.has(item.key));
  if (noPr.length) {
    const { branches, errors } = await fetchBranchesFn(config.github, projectKey);
    for (const e of errors) console.error(`auto-transition: branch lookup failed — ${e}`);
    for (const item of noPr) {
      const b = branches.find(b => mentions(b.name, item.key));
      if (b) triggers.set(item.key, { branch: `${b.repo}:${b.name}` });
    }
  }

  const candidates = eligible.filter(item => triggers.has(item.key));
  for (const item of candidates) {
    const id = autoStartId(item.key);
    const seen = lastCards.get(item.key)?.status ?? item.jiraStatus;
    let live: LiveStatus;
    try {
      live = await getIssueStatusFn(config.jira, item.key);
    } catch (e) {
      console.error(`auto-transition: ${item.key} live status check failed — ${(e as Error).message} (will retry next tick)`);
      continue;
    }
    const skip = (reason: string) => {
      console.log(`auto-transition: ${item.key} skipped — ${reason}`);
      run.ledger[id] = { at: now(), ok: false, skipped: true, error: reason.slice(0, 200) };
    };
    if (!notStarted(live)) { skip(`status changed: ${seen} -> ${live.status || '(none)'}`); continue; }
    // By name: the changelog carries no status category.
    const before = (live.statusChanges ?? []).find(c => {
      const s = { status: c.to, statusCategory: '' as const };
      return isPreTest(s, statuses) || sameStatus(c.to, statuses.inTest) || isDone(s, statuses);
    });
    if (before) { skip(`already went to ${before.to} (${before.at}); not moving it again`); continue; }
    await run.move(id, item.key, { from: live.status, ...triggers.get(item.key) });
  }
  run.prune();
  return { attempted: candidates.length, ...run.counts };
}

// The tick's one entry point for automatic transitions: each rule gates
// itself, so either can be on alone.
export async function autoTransitionCards(args: Parameters<typeof autoTransitionStartedCards>[0] & Parameters<typeof autoTransitionMergedCards>[0]): Promise<AutoTransitionResult> {
  const merged = await autoTransitionMergedCards(args);
  const started = await autoTransitionStartedCards(args);
  return { attempted: merged.attempted + started.attempted, succeeded: merged.succeeded + started.succeeded, failed: merged.failed + started.failed };
}
