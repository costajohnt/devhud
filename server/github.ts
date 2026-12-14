import type { Pr, PrComment, GithubConfig, CiStatus, ReviewState, ReviewRequest } from './types.ts';
import { qualifyRepo } from './config.ts';
import { isBotLogin, isIgnoredAuthor } from './classify.ts';

// Minimal shapes for the slices of the GitHub responses this file actually
// reads — not full API types, just what's used below. PR discovery is one
// GraphQL search per repo (#72); comments and reviews still come from REST.
interface GqlPr {
  number: number;
  url: string;
  title?: string | null;
  body?: string | null;
  headRefName?: string | null;
  baseRefName?: string | null;
  state: string; // OPEN | CLOSED | MERGED
  isDraft?: boolean | null;
  createdAt: string;
  updatedAt: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  reviewRequests?: { totalCount?: number | null } | null;
  commits?: { nodes?: ({ commit?: { oid?: string | null; statusCheckRollup?: GqlRollup | null } | null } | null)[] | null } | null;
  // Tip of the base branch; null once that branch is deleted.
  baseRef?: { target?: { statusCheckRollup?: GqlRollup | null } | null } | null;
}

// A check run reports name + conclusion, a legacy commit status reports
// context + state; both live in the same rollup.
interface GqlCheck { name?: string | null; conclusion?: string | null; completedAt?: string | null; context?: string | null; state?: string | null; createdAt?: string | null }
interface GqlRollup { state?: string | null; contexts?: { nodes?: (GqlCheck | null)[] | null } | null }

interface RawReview {
  state: string;
  user?: { login?: string; type?: string };
  submitted_at?: string;
  body?: string;
}

interface RawComment {
  user?: { login?: string; type?: string };
  body?: string;
  created_at?: string;
  submitted_at?: string;
}

// The head commit's combined status as GitHub itself rolls it up (check runs
// and commit statuses, latest attempt per check). Replaces the per-PR
// check-runs fetch: the rollup rides along on the discovery query, so CI
// changes cost no extra request (#72).
export function ciFromRollup(state: string | null | undefined): CiStatus {
  switch (state) {
    case 'SUCCESS': return 'passing';
    case 'FAILURE':
    case 'ERROR': return 'failing';
    case 'PENDING':
    case 'EXPECTED': return 'pending';
    default: return 'unknown';
  }
}

const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE'];
// A failed check for the trail's "CI failed" time: FAILED plus the
// conclusions that also turn a rollup red.
const TRAIL_FAILED = [...FAILED, 'CANCELLED', 'ACTION_REQUIRED'];

// Names of the failed checks in a rollup; undefined when the rollup (or its
// contexts) did not come back, which is not the same as "nothing failed".
function failedChecks(rollup: GqlRollup | null | undefined): string[] | undefined {
  const nodes = rollup?.contexts?.nodes;
  if (!nodes) return undefined;
  return nodes.flatMap(c => {
    const name = c?.name ?? c?.context;
    return name && FAILED.includes(c?.conclusion ?? c?.state ?? '') ? [name] : [];
  });
}

// Returns true if the rollup contains any check that has not yet produced a
// verdict: a CheckRun whose conclusion is null (running/queued/waiting), or a
// commit status still in the pending state. An incomplete rollup cannot be
// treated as "green" because zero failures just means "not done yet".
function rollupHasPending(rollup: GqlRollup | null | undefined): boolean {
  const nodes = rollup?.contexts?.nodes;
  if (!nodes) return false;
  return nodes.some(c => {
    if (!c) return false;
    // CheckRun: conclusion is null while the run is in progress or queued.
    if (c.name != null && c.conclusion == null) return true;
    // StatusContext: pending state.
    if (c.context != null && (c.state === 'pending' || c.state === 'PENDING')) return true;
    return false;
  });
}

// What the base branch says about the PR's failed checks (#79, #86).
// newFailures: the PR's failed checks minus the ones already failing on its
// base branch; [] means every failure is pre-existing, so the PR did not
// break CI. undefined means "cannot tell". basePending separates the two
// kinds of "cannot tell":
// - basePending: the base rollup is still running, so its verdict is not in
//   yet. Callers must not flag on this (#86): refresh carries the previous
//   verdict over, and classify suppresses when there is none.
// - otherwise: base data is missing (branch deleted, contexts not returned)
//   or a failing head check never ran on a finished base. Callers keep
//   flagging, as before #89.
// ponytail: compares against the base branch tip, not the merge-base commit;
// fetch the merge-base's checks if a since-fixed base keeps hiding nothing.
export function ciBaseVerdict(head: GqlRollup | null | undefined, base: GqlRollup | null | undefined): { newFailures?: string[]; basePending: boolean } {
  const headFailed = failedChecks(head);
  const baseFailed = failedChecks(base);
  if (!headFailed?.length || !baseFailed) return { basePending: false };

  // Base is still running: rollup is incomplete, so zero base failures does
  // not mean the base is green. Suppress rather than assert (#86). The
  // rollup's own state counts too: a check queued on base may not have a
  // context node yet.
  if (rollupHasPending(base) || ciFromRollup(base?.state) === 'pending') return { basePending: true };

  // If a failing head check is absent from a finished base rollup, there is
  // no base verdict for it to compare against: unknown, keep flagging.
  const baseNodes = base?.contexts?.nodes;
  const baseNames = new Set(
    (baseNodes ?? []).flatMap(c => {
      const n = c?.name ?? c?.context;
      return n ? [n] : [];
    })
  );
  if (headFailed.some(n => !baseNames.has(n))) return { basePending: false };

  return { newFailures: headFailed.filter(n => !baseFailed.includes(n)), basePending: false };
}

export function newCiFailures(head: GqlRollup | null | undefined, base: GqlRollup | null | undefined): string[] | undefined {
  return ciBaseVerdict(head, base).newFailures;
}

export function mapPr(node: GqlPr, repo: string): Pr {
  const state: Pr['state'] = node.state === 'MERGED' ? 'merged' : node.state === 'OPEN' ? 'open' : 'closed';
  const head = node.commits?.nodes?.[0]?.commit;
  const headRollup = head?.statusCheckRollup;
  const rollup = headRollup?.state;
  const ciStatus = state === 'open' ? ciFromRollup(rollup) : 'unknown';
  const verdict = ciStatus === 'failing' ? ciBaseVerdict(headRollup, node.baseRef?.target?.statusCheckRollup) : null;
  // When the verdict landed (#174 trail): the newest failed check's time on
  // a failing head, the newest finished check's on a passing one, so checks
  // still running or passing later don't move "CI failed" forward.
  const counts = (c: GqlCheck | null): boolean => {
    const result = (c?.conclusion ?? c?.state ?? '').toUpperCase();
    return ciStatus === 'failing' ? TRAIL_FAILED.includes(result) : !!result && !['PENDING', 'EXPECTED'].includes(result);
  };
  const ciAt = ciStatus === 'passing' || ciStatus === 'failing'
    ? (headRollup?.contexts?.nodes ?? []).filter(counts).map(c => c?.completedAt ?? c?.createdAt ?? '').sort().at(-1) || undefined
    : undefined;
  return {
    repo,
    number: node.number,
    url: node.url,
    title: node.title ?? '',
    body: node.body ?? '',
    branch: node.headRefName ?? '',
    ...(node.baseRefName ? { baseBranch: node.baseRefName } : {}),
    state,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    mergedAt: node.mergedAt ?? null,
    closedAt: node.closedAt ?? null,
    // A closed PR's checks are history, not status: keep the pre-#72 'unknown'.
    ciStatus,
    ...(verdict ? { ciNewFailures: verdict.newFailures } : {}),
    ...(verdict?.basePending ? { ciBasePending: true } : {}),
    ...(ciAt ? { ciAt } : {}),
    // Pending review requests are visible at discovery; approvals and change
    // requests need the reviews list, which enrichPr fetches for linked PRs.
    reviewState: (node.reviewRequests?.totalCount ?? 0) > 0 ? 'review_required' : 'none',
    ...(head?.oid ? { headSha: head.oid } : {}),
    isDraft: node.isDraft ?? false,
    comments: [],
  };
}

// Latest approval or change request per human reviewer (isBotLogin, or user
// type Bot, are never one: #173).
function latestReviews(reviews: RawReview[] | undefined): RawReview[] {
  const latest = new Map<string | undefined, RawReview>();
  for (const r of reviews ?? []) {
    if (!['APPROVED', 'CHANGES_REQUESTED'].includes(r.state) || r.user?.type === 'Bot' || isBotLogin(r.user?.login)) continue;
    const prev = latest.get(r.user?.login);
    if (!prev || (r.submitted_at ?? '') > (prev.submitted_at ?? '')) latest.set(r.user?.login, r);
  }
  return [...latest.values()];
}

export function reviewStateFrom(reviewRequested: boolean, reviews: RawReview[] | undefined): ReviewState {
  if (reviewRequested) return 'review_required';
  const states = latestReviews(reviews).map(r => r.state);
  if (states.includes('CHANGES_REQUESTED')) return 'changes_requested';
  if (states.includes('APPROVED')) return 'approved';
  return 'none';
}

// The review that decided reviewState: the newest change request, or the
// newest approval. Its time is the event a changes_requested or
// ready_to_merge ack is scoped to, so a reviewer's new verdict raises again
// and the user's own push (no new review) does not.
export function decidingReview(state: ReviewState, reviews: RawReview[] | undefined): { reviewedAt: string; reviewedBy: string } | null {
  const want = state === 'changes_requested' ? 'CHANGES_REQUESTED' : state === 'approved' ? 'APPROVED' : null;
  const r = latestReviews(reviews).filter(x => x.state === want && x.submitted_at)
    .sort((a, b) => a.submitted_at!.localeCompare(b.submitted_at!)).at(-1);
  return r ? { reviewedAt: r.submitted_at!, reviewedBy: r.user?.login ?? '' } : null;
}

// Per-refresh request instrumentation (#72): refresh() resets this at entry
// and logs it at exit, so a change in request volume is visible in the server
// log rather than inferred from a throttle banner. Refreshes are serialized
// (refresh.ts), so one process-wide counter is one refresh's counter.
export type GithubRequestFamily = 'graphql' | 'issue_comments' | 'review_comments' | 'reviews';
export interface GithubRequestStats {
  requests: number;
  byFamily: Partial<Record<GithubRequestFamily, number>>;
  notModified: number;
  retries: number;
  // Last x-ratelimit-remaining seen on each API; REST and GraphQL have
  // separate budgets. null until a response carried the header.
  rateLimitRemaining: { rest: number | null; graphql: number | null };
}
const freshStats = (): GithubRequestStats =>
  ({ requests: 0, byFamily: {}, notModified: 0, retries: 0, rateLimitRemaining: { rest: null, graphql: null } });
let stats = freshStats();
// refresh() calls this at entry, so it also opens a fresh throttle wait budget
// for the sweep (see THROTTLE_BUDGET_MS).
export function resetGithubStats(): void { stats = freshStats(); throttleBudgetMs = THROTTLE_BUDGET_MS; }
export function githubStats(): GithubRequestStats {
  return { ...stats, byFamily: { ...stats.byFamily }, rateLimitRemaining: { ...stats.rateLimitRemaining } };
}
export function formatGithubStats(s: GithubRequestStats = githubStats()): string {
  const families = Object.entries(s.byFamily).map(([k, v]) => `${k} ${v}`).join(', ');
  const remaining = [s.rateLimitRemaining.rest, s.rateLimitRemaining.graphql]
    .map(n => n ?? '?').join('/');
  return `${s.requests} requests (${families || 'none'}), ${s.notModified} not-modified, ${s.retries} retries, remaining rest/graphql ${remaining}`;
}

// Conditional-request cache: GitHub 304s don't count against the rate
// limit, and between refresh ticks most responses are byte-identical — with
// the server polling every couple of minutes this turns almost the whole
// sweep free. Keyed by path: a path names one repo, and a repo always
// resolves to the same identity's token (resolveIdentity), so a cached body
// never crosses tokens. Keys are comments/reviews per PR, so the cache grows
// with the number of PRs ever linked; a long-lived server needs the size cap
// below.
// ponytail: bulk-drop at the cap (one re-paid sweep), LRU if it ever matters.
const ETAG_CACHE_MAX = 500;
const etagCache = new Map<string, { etag: string; body: unknown; link: string | null }>();

// GitHub's *secondary* rate limit is rate-shaped, not quota-shaped: it fires on
// bursts and on many requests against one endpoint family in a short window, and
// 304s from the ETag cache above still count against it. Capping concurrency (the
// BATCH loop in refresh.ts) is therefore a guess, not a fix — a large enrich set
// trips it anyway and the raw 403 used to land in the dashboard's error banner
// (#69). GitHub's documented contract is to honor Retry-After / x-ratelimit-reset
// and back off, which is what this does; only an exhausted retry budget throws.
const THROTTLE_RETRIES = 3;
// A ceiling on any server-supplied wait. A primary-limit reset can be most of an
// hour away, and a refresh that blocks that long is worse than a degraded one
// that falls back to last-known-good data and retries on the next tick.
const MAX_THROTTLE_WAIT_MS = 60_000;
// The per-wait cap alone still let one sweep block for minutes: every request
// could wait the cap three times over. This is the total backoff one refresh
// (one resetGithubStats) may spend across all its requests, parallel waits
// counted separately; past it, a throttled request fails at once and the
// refresh degrades to last-known-good data.
const THROTTLE_BUDGET_MS = 90_000;
let throttleBudgetMs = THROTTLE_BUDGET_MS;
// When a response shows the primary limit exhausted with its reset further
// off than one capped wait, no backoff can help: until that reset, every
// request against the same budget (REST and GraphQL are separate) fails
// without touching the network. Module-level, so it spans refreshes.
const rateLimitedUntil: Record<'rest' | 'graphql', number> = { rest: 0, graphql: 0 };
export function resetGithubRateLimit(): void { rateLimitedUntil.rest = 0; rateLimitedUntil.graphql = 0; }

// The x-ratelimit-reset (epoch ms) of a primary-limit-exhausted throttle
// whose reset is too far away to wait for, else null.
function exhaustedUntil(res: { status: number; headers?: { get(name: string): string | null } }, now: number): number | null {
  if (res.status !== 403 && res.status !== 429) return null;
  if (res.headers?.get('x-ratelimit-remaining') !== '0') return null;
  const reset = Number(res.headers?.get('x-ratelimit-reset'));
  if (!Number.isFinite(reset)) return null;
  return reset * 1000 - now > MAX_THROTTLE_WAIT_MS ? reset * 1000 : null;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Returns how long to wait before retrying, or null if this failure isn't a
// throttle. Detects the secondary limit by body text, and both limits by the
// presence of Retry-After / an exhausted x-ratelimit-remaining, so a 429 or a
// 403 carrying only headers is still recognised.
export function throttleWaitMs(
  res: { status: number; headers?: { get(name: string): string | null } },
  body: string,
  attempt: number,
  now = Date.now(),
): number | null {
  if (res.status !== 403 && res.status !== 429) return null;
  const num = (name: string) => {
    const raw = res.headers?.get(name);
    const n = raw == null ? NaN : Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const retryAfter = num('retry-after');
  const reset = num('x-ratelimit-reset');
  const exhausted = res.headers?.get('x-ratelimit-remaining') === '0';
  const secondary = /secondary rate limit/i.test(body);
  // A 403 that is not a throttle (a bad token, a repo the token can't see)
  // must still fail fast — retrying it just delays the banner.
  if (!secondary && retryAfter == null && !exhausted) return null;
  // Exponential backoff is the floor: GitHub often answers a secondary limit
  // with no Retry-After at all.
  let wait = 1000 * 2 ** attempt;
  if (retryAfter != null && retryAfter > 0) wait = Math.max(wait, retryAfter * 1000);
  else if (exhausted && reset != null) wait = Math.max(wait, reset * 1000 - now);
  return Math.min(Math.max(wait, 0), MAX_THROTTLE_WAIT_MS);
}

// True for an error message produced by an exhausted throttle retry budget, so
// callers can say "GitHub throttled us" instead of pasting a URL and a JSON blob
// into the UI. Matches on the message because per-repo failures are flattened to
// strings before they reach the banner (fetchPrs).
export const isThrottleMessage = (msg: string | undefined): boolean =>
  /secondary rate limit|rate limit exceeded|api rate limit/i.test(msg ?? '');

// One fetch with the throttle contract above, counted into the stats. Returns
// the response for the caller to read (a 304 is a success here, not an error).
async function send(family: GithubRequestFamily, path: string, token: string,
  init: { method?: 'POST'; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const bucket = family === 'graphql' ? 'graphql' : 'rest';
  for (let attempt = 0; ; attempt++) {
    // Message names the rate limit, so isThrottleMessage still recognises it.
    if (Date.now() < rateLimitedUntil[bucket]) {
      throw new Error(`GitHub API rate limit exceeded until ${new Date(rateLimitedUntil[bucket]).toISOString()} (${bucket}); not sent: ${path}`);
    }
    stats.requests++;
    stats.byFamily[family] = (stats.byFamily[family] ?? 0) + 1;
    if (attempt > 0) stats.retries++;
    const res = await fetch(`https://api.github.com${path}`, {
      method: init.method ?? 'GET',
      body: init.body,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', ...init.headers },
      signal: AbortSignal.timeout(30_000),
    });
    // Optional chain: test stubs (and any minimal fetch shim) may return a
    // response without a headers object.
    const remaining = Number(res.headers?.get('x-ratelimit-remaining'));
    if (Number.isFinite(remaining)) stats.rateLimitRemaining[bucket] = remaining;
    if (res.ok || res.status === 304) return res;
    const text = await res.text();
    const until = exhaustedUntil(res, Date.now());
    if (until !== null) rateLimitedUntil[bucket] = Math.max(rateLimitedUntil[bucket], until);
    const wait = attempt < THROTTLE_RETRIES && until === null ? throttleWaitMs(res, text, attempt) : null;
    if (wait !== null && wait <= throttleBudgetMs) {
      throttleBudgetMs -= wait;
      await sleep(wait);
      continue;
    }
    throw new Error(`GitHub ${res.status} ${path}: ${text.slice(0, 200)}`);
  }
}

// REST GET through the ETag cache, with the response's Link header (cached
// alongside the body, since a 304 carries no pagination of its own).
async function ghPage<T>(family: GithubRequestFamily, path: string, token: string): Promise<{ body: T; link: string | null }> {
  const cached = etagCache.get(path);
  const res = await send(family, path, token, cached ? { headers: { 'If-None-Match': cached.etag } } : {});
  if (res.status === 304) {
    if (!cached) throw new Error(`GitHub 304 ${path}: no cached body`);
    stats.notModified++;
    return { body: cached.body as T, link: cached.link };
  }
  const body = await res.json() as T;
  const link = res.headers?.get('link') ?? null;
  const etag = res.headers?.get('etag');
  if (etag) {
    if (etagCache.size >= ETAG_CACHE_MAX) etagCache.clear();
    etagCache.set(path, { etag, body, link });
  }
  return { body, link };
}

async function gh<T>(family: GithubRequestFamily, path: string, token: string): Promise<T> {
  return (await ghPage<T>(family, path, token)).body;
}

// The page number of a Link header's rel="last" entry, or null when there is
// only one page (GitHub omits rel="last" on the last page itself).
export function lastPageFromLink(link: string | null | undefined): number | null {
  for (const part of (link ?? '').split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="last"/);
    if (!m) continue;
    const page = Number(new URL(m[1]!, 'https://api.github.com').searchParams.get('page'));
    return Number.isInteger(page) && page > 0 ? page : null;
  }
  return null;
}

// The issue-comments endpoint lists oldest first and ignores sort/direction,
// so a thread over 100 comments (bot-heavy PRs) would hand back only the
// oldest page and miss the newest human comments. Fetch page 1 (which says
// how many pages there are), then the last page and the one before it, so
// the newest 100-200 comments are always in hand. Costs one request up to
// 100 comments, two up to 200, three beyond.
async function newestPages<T>(family: GithubRequestFamily, path: string, token: string): Promise<T[]> {
  const first = await ghPage<T[]>(family, `${path}?per_page=100`, token);
  const last = lastPageFromLink(first.link);
  if (!last || last < 2) return first.body;
  const pages = last === 2 ? [2] : [last - 1, last];
  const rest = await Promise.all(pages.map(n => gh<T[]>(family, `${path}?per_page=100&page=${n}`, token)));
  // Page 1 is kept too (it is already fetched): for reviews, a change request
  // there that nobody superseded still blocks the merge.
  return [...first.body, ...rest.flat()];
}
const newestIssueComments = (path: string, token: string) => newestPages<RawComment>('issue_comments', path, token);

interface GqlResponse<T> { data?: T | null; errors?: { message?: string }[] }

// GraphQL POST. No ETag (POSTs aren't conditional) and its own rate-limit
// budget. A rate-limit error can arrive as a 200 with an errors array; its
// message names the rate limit, so isThrottleMessage still recognises it.
async function graphql<T>(query: string, variables: Record<string, unknown>, token: string): Promise<T> {
  const res = await send('graphql', '/graphql', token,
    { method: 'POST', body: JSON.stringify({ query, variables }), headers: { 'Content-Type': 'application/json' } });
  const body = await res.json() as GqlResponse<T>;
  if (body.errors?.length) {
    throw new Error(`GitHub graphql: ${body.errors.map(e => e.message ?? 'error').join('; ').slice(0, 200)}`);
  }
  if (!body.data) throw new Error('GitHub graphql: empty response');
  return body.data;
}

// One request per repo: the author's 50 most recently updated PRs with every
// field mapPr needs. The old shape was Search (issue shape only, no branch or
// merge state) plus one /pulls/{n} detail request per hit — 51 requests per
// repo, most of them 304s that still counted against the secondary limit (#72).
const PR_SEARCH = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 50) {
    nodes {
      ... on PullRequest {
        number url title body headRefName baseRefName state isDraft createdAt updatedAt mergedAt closedAt
        reviewRequests(first: 1) { totalCount }
        commits(last: 1) { nodes { commit { oid statusCheckRollup { state ...Checks } } } }
        baseRef { target { ... on Commit { statusCheckRollup { state ...Checks } } } }
      }
    }
  }
}`;

// Per-check results ride along on the discovery query (one more connection
// per PR, no extra request), so base-branch failures need no cache (#79).
const PR_SEARCH_QUERY = `${PR_SEARCH}
fragment Checks on StatusCheckRollup {
  contexts(first: 50) { nodes { ... on CheckRun { name conclusion completedAt } ... on StatusContext { context state createdAt } } }
}`;

interface PrSearchData { search?: { nodes?: (Partial<GqlPr> | null)[] | null } | null }

// The user's latest submitted review, recent pushes, and recent comments
// ride along so involvementFor can tell what changed since (#179).
const REVIEW_REQUEST_SEARCH = `query($q: String!, $login: String!) {
  search(query: $q, type: ISSUE, first: 50) {
    nodes {
      ... on PullRequest {
        number url title updatedAt
        author { login }
        repository { nameWithOwner }
        timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 20) {
          nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } } } }
        }
        reviews(author: $login, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED], last: 1) { nodes { submittedAt } }
        pushes: timelineItems(itemTypes: [PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_REVIEW], last: 20) {
          nodes {
            ... on PullRequestCommit { commit { committedDate author { user { login } } } }
            ... on HeadRefForcePushedEvent { createdAt actor { login } }
            ... on PullRequestReview { submittedAt author { login } }
          }
        }
        comments(last: 30) { nodes { createdAt body author { login } } }
        reviewThreads(last: 20) { nodes { comments(last: 10) { nodes { createdAt body author { login } } } } }
      }
    }
  }
}`;

interface GqlComment { createdAt?: string; body?: string; author?: { login?: string } | null }
interface ReviewRequestNode {
  number?: number; url?: string; title?: string; updatedAt?: string;
  author?: { login?: string } | null;
  repository?: { nameWithOwner?: string } | null;
  timelineItems?: { nodes?: ({ createdAt?: string; requestedReviewer?: { __typename?: string; login?: string } | null } | null)[] | null } | null;
  reviews?: { nodes?: ({ submittedAt?: string | null } | null)[] | null } | null;
  pushes?: { nodes?: ({
    commit?: { committedDate?: string; author?: { user?: { login?: string } | null } | null } | null;
    createdAt?: string; actor?: { login?: string } | null;
    submittedAt?: string | null; author?: { login?: string } | null;
  } | null)[] | null } | null;
  comments?: { nodes?: (GqlComment | null)[] | null } | null;
  reviewThreads?: { nodes?: ({ comments?: { nodes?: (GqlComment | null)[] | null } | null } | null)[] | null } | null;
}

const newer = (a: string | undefined | null, b: string | null): boolean => !!a && (!b || Date.parse(a) > Date.parse(b));

// Why a PR the user reviewed, commented on or was mentioned in waits on them
// (#179), or null. New commits count after their latest submitted review,
// so only a new review clears them; a reply counts after their latest review
// or comment. A reply is another human's comment in a review thread they
// wrote in, any comment (thread or conversation) that mentions them (#214),
// or a conversation comment that follows one of theirs. The user's own and bots' activity never raises.
// Commits are dated by the PR timeline (#210): a force push (rebase, amend)
// by its event time; a plain commit by committedDate when that is after the
// review time, or by its position in the combined timeline (which includes
// PULL_REQUEST_REVIEW events) when committedDate predates the review — this
// catches rebased commits pushed after the review.
// teams are the user's "org/slug" names; an @org/slug mention counts like @username (#213).
export function involvementFor(node: ReviewRequestNode, username: string, ignoreAuthors: string[] = [], teams: string[] = []): { reason: 'review_new_commits' | 'review_reply'; at: string; actor: string } | null {
  const me = username.toLowerCase();
  const mine = (c: GqlComment | null | undefined) => c?.author?.login?.toLowerCase() === me;
  // Ignored authors (#209) count like bots: their replies and commits raise nothing.
  const human = (login: string | undefined): login is string => !!login && login.toLowerCase() !== me && !isBotLogin(login) && !isIgnoredAuthor(login, ignoreAuthors);
  const reviewedAt = node.reviews?.nodes?.at(-1)?.submittedAt ?? null;
  // Find the user's last review position in the combined push timeline,
  // which includes PULL_REQUEST_REVIEW events for ordering (#210).
  const pushNodes = node.pushes?.nodes ?? [];
  let lastReviewPos = -1;
  for (let i = 0; i < pushNodes.length; i++) {
    const item = pushNodes[i];
    if (item?.submittedAt != null && item?.author?.login?.toLowerCase() === me) lastReviewPos = i;
  }
  const push = pushNodes
    .flatMap((p, idx) => {
      if (!p) return [];
      if (p.createdAt != null) {
        // HeadRefForcePushedEvent: has event time; only new if after the review by time.
        return newer(p.createdAt, reviewedAt) ? [{ at: p.createdAt, by: p.actor?.login }] : [];
      }
      if (p.commit != null) {
        // PullRequestCommit: new if its committedDate is after the review time OR it
        // appears after the user's last review event in the combined timeline (#210).
        const afterByTime = newer(p.commit.committedDate, reviewedAt);
        const afterByPos = lastReviewPos >= 0 && idx > lastReviewPos;
        if (afterByTime || afterByPos) return [{ at: p.commit.committedDate, by: p.commit.author?.user?.login }];
      }
      return [];
    })
    .reduce<{ at?: string; by?: string } | null>((a, b) => (newer(b.at, a?.at ?? null) ? b : a), null);
  if (reviewedAt && push && (!push.by || human(push.by))) {
    return { reason: 'review_new_commits', at: push.at!, actor: push.by ?? '' };
  }
  const threads = (node.reviewThreads?.nodes ?? []).map(t => (t?.comments?.nodes ?? []).filter((c): c is GqlComment => !!c));
  const conversation = (node.comments?.nodes ?? []).filter((c): c is GqlComment => !!c);
  const lastMine = [reviewedAt, ...[...threads.flat(), ...conversation].filter(mine).map(c => c.createdAt ?? null)]
    .reduce<string | null>((a, b) => (newer(b, a) ? b : a), null);
  const handles = [username, ...teams].map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const mention = new RegExp(`@(?:${handles.join('|')})(?![\\w-])`, 'i');
  const repliedInConversation = conversation.some(mine);
  const replies = [
    ...threads.flatMap(t => (t.some(mine) ? t : t.filter(c => mention.test(c.body ?? '')))),
    ...conversation.filter(c => repliedInConversation || mention.test(c.body ?? '')),
  ].filter(c => human(c.author?.login) && newer(c.createdAt, lastMine))
    .sort((a, b) => Date.parse(a.createdAt!) - Date.parse(b.createdAt!));
  const first = replies[0];
  return first ? { reason: 'review_reply', at: first.createdAt!, actor: first.author!.login! } : null;
}

// When this user's review was asked for: the newest request naming them,
// else (a team request) the newest team request, else unknown. The newest
// request to *anyone* would reset the clock whenever a second reviewer is
// added, which breaks the queue's longest-waiting-first order.
export function requestedAtFor(node: ReviewRequestNode, username: string): string | null {
  const events = (node.timelineItems?.nodes ?? []).filter((e): e is NonNullable<typeof e> => !!e?.createdAt);
  const mine = events.filter(e => e.requestedReviewer?.login?.toLowerCase() === username.toLowerCase());
  const team = events.filter(e => e.requestedReviewer?.__typename === 'Team');
  return (mine.length ? mine : team).at(-1)?.createdAt ?? null;
}

const TEAMS_QUERY = `query($login: String!) {
  viewer { organizations(first: 100) { nodes { login teams(first: 100, userLogins: [$login]) { nodes { slug } } } } }
}`;

// The user's teams as "org/slug", for team mentions (#213). Listing teams
// needs read:org; without it the user still gets direct mentions, so a
// failure here yields no teams rather than failing the refresh.
async function teamsOf(login: string, token: string): Promise<string[]> {
  try {
    const data = await graphql<{ viewer?: { organizations?: { nodes?: ({ login?: string; teams?: { nodes?: ({ slug?: string } | null)[] | null } | null } | null)[] | null } | null } | null }>(TEAMS_QUERY, { login }, token);
    return (data.viewer?.organizations?.nodes ?? []).flatMap(o =>
      o?.login ? (o.teams?.nodes ?? []).flatMap(t => t?.slug ? [`${o.login}/${t.slug}`] : []) : []);
  } catch {
    return [];
  }
}

// Open, non-draft PRs in the configured repos that request this user's
// review (directly or via a team). One search per identity, not per repo:
// repo: qualifiers OR together, so the extra cost is one request a refresh.
// failedRepos lists every repo whose search did not answer, so the caller
// can keep last-known entries for exactly those and trust the rest.
export async function fetchReviewRequests(cfg: GithubConfig, ignoreAuthors: string[] = []): Promise<{ requests: ReviewRequest[]; errors: string[]; failedRepos: string[] }> {
  // Keyed by token, not username: one account with two fine-grained tokens
  // (one per org) needs both searches. GitHub search silently drops a repo:
  // the token can't see, so sharing the first token would lose the other
  // org's requests with no error.
  const groups = new Map<string, { username: string; token: string; repos: string[] }>();
  const errors: string[] = [];
  const failedRepos: string[] = [];
  for (const repo of cfg.repos) {
    const full = qualifyRepo(repo, cfg.org);
    try {
      const id = resolveIdentity(cfg, full);
      const k = `${id.username}\0${id.token}`;
      const g = groups.get(k) ?? { ...id, repos: [] };
      g.repos.push(full);
      groups.set(k, g);
    } catch (e) {
      errors.push(`review requests ${full}: ${(e as Error).message}`);
      failedRepos.push(full);
    }
  }
  const requests: ReviewRequest[] = [];
  for (const g of groups.values()) {
    try {
      // Requested first, so a PR in several searches keeps its request. Then
      // others' PRs the user reviewed, and ones they commented on or were
      // mentioned in (involves:), for #179's follow-ups.
      const who = [`review-requested:${g.username}`, `reviewed-by:${g.username} -author:${g.username}`, `involves:${g.username} -author:${g.username}`];
      const seen = new Set<string>();
      const teams = await teamsOf(g.username, g.token);
      for (const [i, w] of who.entries()) {
        const q = `is:pr is:open draft:false ${w} ${g.repos.map(r => `repo:${r}`).join(' ')} sort:updated-desc`;
        const data = await graphql<{ search?: { nodes?: (ReviewRequestNode | null)[] | null } | null }>(REVIEW_REQUEST_SEARCH, { q, login: g.username }, g.token);
        for (const n of data.search?.nodes ?? []) {
          if (!n || typeof n.number !== 'number' || !n.repository?.nameWithOwner) continue;
          const repo = n.repository.nameWithOwner;
          const id = `${repo}#${n.number}`;
          if (seen.has(id)) continue;
          // Follow-ups on ignored authors' PRs raise nothing (#204); an explicit request still shows.
          if (i > 0 && isIgnoredAuthor(n.author?.login, ignoreAuthors)) continue;
          const inv = i === 0 ? null : involvementFor(n, g.username, ignoreAuthors, teams);
          if (i > 0 && !inv) continue;
          seen.add(id);
          requests.push({
            id, repo, number: n.number, url: n.url ?? '', title: n.title ?? '',
            author: n.author?.login ?? '', requestedAt: i === 0 ? requestedAtFor(n, g.username) : null,
            updatedAt: n.updatedAt ?? '', dismissed: false, ...inv,
          });
        }
      }
    } catch (e) {
      errors.push(`review requests (${g.username}): ${(e as Error).message}`);
      failedRepos.push(...g.repos);
    }
  }
  return { requests, errors, failedRepos };
}

// Returns the identity (username + token) that owns fullRepo ("owner/repo").
// An identity whose repos list contains the repo owns it; bare names in that
// list are qualified with cfg.org first, the same rule fetchPrs applies to
// cfg.repos, and matching is case-insensitive like GitHub's own names. A
// repo no explicit list claims goes to the catch-all identity (the one with
// an empty repos list; loadConfig allows at most one). With no catch-all it
// throws: falling back to another identity would read or post as the wrong
// account. Configs without identities use the top-level fields.
export function resolveIdentity(cfg: GithubConfig, fullRepo: string): { username: string; token: string } {
  const identities = cfg.identities;
  if (!identities?.length) return { username: cfg.username, token: cfg.token };
  const key = fullRepo.toLowerCase();
  const qualify = (r: string) => qualifyRepo(r, cfg.org).toLowerCase();
  const owner = identities.find(id => id.repos.some(r => qualify(r) === key))
    ?? identities.find(id => !id.repos.length);
  if (!owner) throw new Error(`no GitHub identity owns "${fullRepo}"; list it under one identity or add a catch-all identity`);
  return owner;
}

// Fetches PRs across repos. Returns { prs, errors } to isolate per-repo failures.
//
// Author filtering happens server-side. Asking /pulls for the repo's 50
// most-recently-updated PRs and filtering by author locally dropped ~95% of
// the author's PRs on a busy repo; a search applies the window to *the user's*
// PRs instead, so it returns the author's 50 newest.
// failedRepos lists the repos whose search failed, so refresh() can splice in
// their last-known PRs without parsing repo names back out of error text.
export async function fetchPrs(cfg: GithubConfig): Promise<{ prs: Pr[]; errors: string[]; failedRepos: string[] }> {
  const prs: Pr[] = [];
  const errors: string[] = [];
  const failedRepos: string[] = [];
  for (const repo of cfg.repos) {
    const full = qualifyRepo(repo, cfg.org);
    try {
      const { username, token } = resolveIdentity(cfg, full);
      // sort:updated-desc in the query string: GraphQL search has no sort
      // argument and defaults to best match, which would break the "author's
      // 50 most recently updated" window once the author has more PRs than fit.
      const data = await graphql<PrSearchData>(PR_SEARCH_QUERY, { q: `is:pr author:${username} repo:${full} sort:updated-desc` }, token);
      for (const node of data.search?.nodes ?? []) {
        // A search typed ISSUE can hand back an Issue node, which the
        // PullRequest fragment leaves empty.
        if (node && typeof node.number === 'number') prs.push(mapPr(node as GqlPr, full));
      }
    } catch (e) {
      errors.push(`${full}: ${(e as Error).message}`);
      failedRepos.push(full);
    }
  }
  return { prs, errors, failedRepos };
}

// Branches whose name contains `query` (GitHub matches it as a
// case-insensitive substring), with their head commit's date: the auto-start
// trigger for a card with no PR yet (#176). Sent only by
// autoTransitionStartedCards; each repo fails alone, like fetchPrs. A short
// project key matches plenty of unrelated names, so the refs are paged,
// alphabetically (GitHub's TAG_COMMIT_DATE order does not order branches),
// up to BRANCH_PAGES pages of 100 per repo per tick.
// ponytail: past the cap, later names are not seen; a warning says so once
// per repo per process. Raise BRANCH_PAGES if a real repo hits it.
export const BRANCH_PAGES = 5;
const branchCapWarned = new Set<string>();
const BRANCH_QUERY = `query($owner: String!, $name: String!, $q: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/heads/", query: $q, first: 100, after: $after, orderBy: { field: ALPHABETICAL, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes { name target { ... on Commit { committedDate } } }
    }
  }
}`;
interface BranchPage { repository?: { refs?: {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
  nodes?: ({ name?: string; target?: { committedDate?: string } | null } | null)[] | null;
} | null } | null }

export async function fetchBranches(cfg: GithubConfig, query: string): Promise<{ branches: { repo: string; name: string; committedAt: string | null }[]; errors: string[] }> {
  const branches: { repo: string; name: string; committedAt: string | null }[] = [];
  const errors: string[] = [];
  for (const repo of cfg.repos) {
    const full = qualifyRepo(repo, cfg.org);
    try {
      const [owner, name] = full.split('/');
      const { token } = resolveIdentity(cfg, full);
      let after: string | null = null;
      for (let page = 1; ; page++) {
        const data: BranchPage = await graphql<BranchPage>(BRANCH_QUERY, { owner, name, q: query, after }, token);
        const refs = data.repository?.refs;
        for (const n of refs?.nodes ?? []) if (n?.name) branches.push({ repo: full, name: n.name, committedAt: n.target?.committedDate ?? null });
        after = refs?.pageInfo?.hasNextPage ? refs.pageInfo.endCursor ?? null : null;
        if (!after) break;
        if (page === BRANCH_PAGES) {
          if (!branchCapWarned.has(full)) console.warn(`devhud: ${full} has more than ${BRANCH_PAGES * 100} branches matching "${query}"; auto-start reads the first ${BRANCH_PAGES * 100} by name`);
          branchCapWarned.add(full);
          break;
        }
      }
    } catch (e) {
      errors.push(`${full}: ${(e as Error).message}`);
    }
  }
  return { branches, errors };
}

// Detail-fetch only PRs the queue needs (linked to a card, or the user's own
// open card-less PRs), and only when the PR changed since the last refresh:
// refresh.ts reuses the last-known enrichment when updatedAt is unchanged (#72).
// CI is not fetched here — it arrives with discovery (mapPr).
export async function enrichPr(pr: Pr, cfg: GithubConfig): Promise<Pr> {
  const [owner, repo] = pr.repo.split('/');
  const base = `/repos/${owner}/${repo}`;
  const { token } = resolveIdentity(cfg, pr.repo);
  // Review comments take sort=created&direction=desc so a >100-comment thread
  // keeps the newest comments (the ones that matter for attention) instead of
  // silently truncating to the oldest page. Issue comments ignore those
  // parameters, so newestIssueComments pages to the end instead. The reviews
  // endpoint is left as-is.
  const [issueComments, reviewComments, reviews] = await Promise.all([
    newestIssueComments(`${base}/issues/${pr.number}/comments`, token),
    gh<RawComment[]>('review_comments', `${base}/pulls/${pr.number}/comments?per_page=100&sort=created&direction=desc`, token),
    // Reviews come back oldest first like issue comments; past 100 the newest
    // approval or change request lived on a page that was never fetched.
    newestPages<RawReview>('reviews', `${base}/pulls/${pr.number}/reviews`, token),
  ]);
  // Bots by account type too: Copilot reviews as login "Copilot", type Bot.
  const comment = (c: RawComment): PrComment => ({
    author: c.user?.login ?? '', body: c.body ?? '', createdAt: c.created_at ?? c.submitted_at,
    ...(c.user?.type === 'Bot' || isBotLogin(c.user?.login) ? { isBot: true } : {}),
  });
  pr.comments = [
    ...issueComments.map(comment),
    ...reviewComments.map(comment),
    ...reviews.filter(r => r.body).map(comment),
  ].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  // A pending review request (seen at discovery) outranks any earlier review.
  pr.reviewState = reviewStateFrom(pr.reviewState === 'review_required', reviews);
  const decided = decidingReview(pr.reviewState, reviews);
  delete pr.reviewedAt;
  delete pr.reviewedBy;
  if (decided) Object.assign(pr, decided);
  pr.reviews = latestReviews(reviews).flatMap(r => r.submitted_at && r.user?.login
    ? [{ by: r.user?.login ?? '', state: r.state === 'APPROVED' ? 'approved' as const : 'changes_requested' as const, at: r.submitted_at }] : []);
  pr.enriched = true;
  pr.enrichedAt = new Date().toISOString();
  return pr;
}
