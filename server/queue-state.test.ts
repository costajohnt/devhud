// Queue state across refreshes: acks and horizons have to survive the next
// buildSnapshot, not just the in-memory edit applyAction makes. Each test is
// tied to the audit finding (docs/audit-2026-10-29.md) it guards.
import { test, expect } from 'vitest';
import { buildSnapshot, detectStatusChanges } from './refresh.ts';
import { applyAction } from './actions.ts';
import { emptyState, cardState } from './state.ts';
import type { Card, Config, JiraComment, Pr } from './types.ts';
import type { StatusChange } from './jira.ts';

const config: Config = {
  jira: { projectKey: 'P', accountId: 'me', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } },
  github: { username: 'me', org: 'o', token: 't', repos: ['r'] },
  port: 3010, demo: false, writeEnabled: false,
};
const card = (o: Partial<Card> = {}): Card => ({
  key: 'P-1', summary: 'S', status: 'In Progress', description: 'QA instructions: x', fixVersions: ['1'], url: 'https://j/P-1',
  createdAt: null, updatedAt: null, myAccountId: 'me', comments: [], ...o,
});
const pr = (o: Partial<Pr> = {}): Pr => ({
  repo: 'o/r', number: 4, url: 'https://gh/o/r/4', title: 'T', body: '', branch: 'P-1-fix', state: 'open',
  createdAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-05T00:00:00Z', mergedAt: null, closedAt: null,
  ciStatus: 'passing', reviewState: 'none', comments: [], enriched: true, ...o,
});
const upgraded = () => { const s = emptyState(); s.ownPrs = {}; return s; };
const build = (state: ReturnType<typeof emptyState>, cards: Card[], prs: Pr[], o: { dataAsOf?: string; errors?: { github?: string; jira?: string } } = {}) =>
  (state.snapshot = buildSnapshot({ cards, prs, state, config, errors: o.errors ?? {}, dataAsOf: o.dataAsOf }));
const reasons = (state: ReturnType<typeof emptyState>) => state.snapshot!.needsAttention.map(e => e.id);

// H2: the off-board ack reset tested isTodo alone, but a To Do card with a PR
// stays on the board, so its acks were wiped on every refresh.
test('acks stick on a To Do card that has a linked PR', () => {
  const state = upgraded();
  const todo = card({ status: 'To Do', statusCategory: 'new' });
  const red = pr({ ciStatus: 'failing', headSha: 'h1' });
  build(state, [todo], [red]);
  expect(reasons(state)).toContain('P-1:ci_failing');
  applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'ci_failing' });
  build(state, [todo], [red]);
  build(state, [todo], [red]);
  expect(reasons(state)).not.toContain('P-1:ci_failing');
  expect(cardState(state, 'P-1').acks).toEqual({ ci_failing: { id: 'h1', at: expect.any(String) } });
});

// #172: acks are scoped to an event, so a card that leaves the board (Blocked,
// Done) and comes back keeps them: the same red CI stays hidden, a newer
// failure raises. (Before #172 a return re-flagged anything still true.)
test('a card leaving the board keeps its event acks: same event hidden on return, a newer one raises', () => {
  const state = upgraded();
  const red = (headSha: string) => pr({ ciStatus: 'failing', headSha });
  build(state, [card()], [red('h1')]);
  applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'ci_failing' });
  build(state, [card()], [red('h1')]);
  expect(reasons(state)).not.toContain('P-1:ci_failing');
  build(state, [card({ status: 'Blocked' })], [red('h1')]);
  build(state, [card()], [red('h1')]);
  expect(reasons(state)).not.toContain('P-1:ci_failing');
  build(state, [card()], [red('h2')]);
  expect(reasons(state)).toContain('P-1:ci_failing');
});

// M1: the ack horizon was the build-completion time, so a comment created
// after the data was read but before the build finished was missing from the
// snapshot and then treated as seen forever once acked.
test('acking uses the data read time, so a comment that landed mid-refresh still flags', () => {
  const state = upgraded();
  const qa = (createdAt: string): JiraComment => ({ id: createdAt, author: 'qa', authorId: 'qa', body: 'blocked', createdAt });
  const readAt = '2026-07-10T00:00:00.000Z';
  build(state, [card({ status: 'In Test', comments: [qa('2026-07-09T23:00:00.000Z')] })], [], { dataAsOf: readAt });
  expect(state.snapshot!.dataAsOf).toBe(readAt);
  expect(Date.parse(state.snapshot!.updatedAt!)).toBeGreaterThan(Date.parse(readAt));
  applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'new_jira_comments' });
  expect(cardState(state, 'P-1').lastSeenJira).toBe(readAt);

  // A comment created after the read (it was not in that snapshot) arrives
  // on the next refresh and must still be new.
  build(state, [card({ status: 'In Test', comments: [qa('2026-07-09T23:00:00.000Z'), qa('2026-07-10T00:00:05.000Z')] })], []);
  expect(reasons(state)).toContain('P-1:new_jira_comments');
});

// M25: the per-reason Jira ack was untested; deleting the line that persists
// it passed the whole suite.
test('dismissing a Jira-comment entry persists across refreshes', () => {
  const state = upgraded();
  const c = card({ comments: [{ id: '1', author: 'pm', authorId: 'pm', body: 'question', createdAt: '2026-07-02T00:00:00.000Z' }] });
  build(state, [c], [], { dataAsOf: '2026-07-10T00:00:00.000Z' });
  expect(reasons(state)).toContain('P-1:new_jira_comments');
  applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'new_jira_comments' });
  build(state, [c], []);
  expect(reasons(state)).not.toContain('P-1:new_jira_comments');
});

// M7: PR-ref acks were tested for one reason; replacing the ack union with
// [reason] (acking a second reason un-acks the first) survived mutation.
test('acking two reasons on a card-less PR keeps both through a refresh', () => {
  const state = upgraded();
  const own = pr({ branch: 'chore', ciStatus: 'failing', headSha: 'h1', reviewState: 'changes_requested', reviewedAt: '2026-07-02T00:00:00Z', reviewedBy: 'amy',
    comments: [{ author: 'amy', body: 'nit', createdAt: '2026-07-03T00:00:00Z' }] });
  build(state, [], [own], { dataAsOf: '2026-07-10T00:00:00.000Z' });
  expect(reasons(state)).toEqual(['o/r#4:changes_requested', 'o/r#4:ci_failing', 'o/r#4:new_pr_comments']);
  applyAction({ state, config, type: 'ack', key: 'o/r#4', reason: 'ci_failing' });
  applyAction({ state, config, type: 'ack', key: 'o/r#4', reason: 'changes_requested' });
  applyAction({ state, config, type: 'ack', key: 'o/r#4', reason: 'new_pr_comments' });
  expect(state.snapshot!.unlinkedPrs[0]!.newComments).toEqual([]);
  build(state, [], [own]);
  expect(reasons(state)).toEqual([]);
  expect(state.ownPrs!['o/r#4']!.acks).toEqual({ ci_failing: { id: 'h1', at: expect.any(String) }, changes_requested: { id: 'amy@2026-07-02T00:00:00Z', at: expect.any(String) } });
});

// M6: the ownPrs <-> card sync and degraded handling had no tests.
test('a card-less PR gaining a card keeps its seen comments', () => {
  const state = upgraded();
  const own = pr({ comments: [{ author: 'amy', body: 'nit', createdAt: '2026-07-03T00:00:00Z' }] });
  build(state, [], [own], { dataAsOf: '2026-07-10T00:00:00.000Z' });
  applyAction({ state, config, type: 'ack', key: 'o/r#4', reason: 'new_pr_comments' });
  build(state, [card()], [own]);
  expect(reasons(state)).not.toContain('P-1:new_pr_comments');
});

// M22 review: pruneState drops ownPrs entries for PRs no longer open, so it has
// to run after classifyCards has merged them into the card that just linked
// the PR. Pruned first, the merge in the same refresh finds nothing.
test('a card-less PR that merges as it gains a card keeps its seen comments', () => {
  const state = upgraded();
  const own = pr({ comments: [{ author: 'amy', body: 'nit', createdAt: '2026-07-03T00:00:00Z' }] });
  build(state, [], [own], { dataAsOf: '2026-07-10T00:00:00.000Z' });
  applyAction({ state, config, type: 'ack', key: 'o/r#4', reason: 'new_pr_comments' });
  build(state, [card()], [{ ...own, state: 'merged', mergedAt: '2026-07-11T00:00:00Z' }]);
  expect(reasons(state)).not.toContain('P-1:new_pr_comments');
});

test('a degraded repo keeps a card-less PR\'s acks instead of pruning them', () => {
  const state = upgraded();
  const red = (headSha: string) => pr({ branch: 'chore', ciStatus: 'failing', headSha });
  build(state, [], [red('h1')]);
  applyAction({ state, config, type: 'ack', key: 'o/r#4', reason: 'ci_failing' });
  // The PR's data is stale this refresh (its repo failed) and shows another
  // head: the ack must not be dropped (nor anything raised) on stale data.
  build(state, [], [red('h2')], { errors: { github: 'o/r: 502' } });
  expect(state.ownPrs!['o/r#4']!.acks).toEqual({ ci_failing: { id: 'h1', at: expect.any(String) } });
  expect(reasons(state)).toEqual([]);
  // Healthy refresh with the new head: a newer event, raised.
  build(state, [], [red('h2')]);
  expect(state.ownPrs!['o/r#4']!.acks ?? null).toBeNull();
  expect(reasons(state)).toEqual(['o/r#4:ci_failing']);
});

// PR #132 review: while any source kept failing, dataAsOf was held at the
// last clean read, so an ack recorded a horizon older than the comments it
// showed and they re-flagged every refresh for the whole outage.
test('a dismissal during a sustained partial outage still covers the comments it showed', () => {
  const state = upgraded();
  const held = '2026-07-10T00:00:00.000Z';
  const commented = pr({ comments: [{ author: 'amy', body: 'nit', createdAt: '2026-07-12T09:30:00Z' }] });
  const outage = { dataAsOf: held, errors: { github: 'o/other: Not Found' } };
  build(state, [card()], [commented], outage);
  expect(reasons(state)).toContain('P-1:new_pr_comments');
  applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'new_pr_comments' });
  for (let i = 0; i < 3; i++) build(state, [card()], [commented], outage);
  expect(reasons(state)).not.toContain('P-1:new_pr_comments');
  // A comment that arrives later is still new.
  build(state, [card()], [pr({ comments: [...commented.comments, { author: 'amy', body: 'ping', createdAt: '2026-07-12T10:00:00Z' }] })], outage);
  expect(reasons(state)).toContain('P-1:new_pr_comments');
});

test('a held horizon never moves a card\'s seen horizon backward', () => {
  const state = upgraded();
  cardState(state, 'P-1').lastSeenPr = '2026-07-15T00:00:00.000Z';
  build(state, [card()], [pr({ ciStatus: 'failing' })], { dataAsOf: '2026-07-10T00:00:00.000Z', errors: { github: 'x' } });
  applyAction({ state, config, type: 'ack', key: 'P-1' });
  expect(cardState(state, 'P-1').lastSeenPr).toBe('2026-07-15T00:00:00.000Z');
});

// PR #132 review: an off-board card cleared ownPrs acks for a PR that an
// on-board card still links, depending on card order.
test('an off-board card does not clear acks of a PR an on-board card still links', () => {
  for (const order of ['done-last', 'done-first'] as const) {
    const state = upgraded();
    const red = pr({ ciStatus: 'failing', headSha: 'h1' });
    const p1 = card();
    const p2 = card({ key: 'P-2', status: 'Done', statusCategory: 'done', description: `see ${red.url}` });
    const cards = order === 'done-last' ? [p1, p2] : [p2, p1];
    build(state, cards, [red]);
    applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'ci_failing' });
    build(state, cards, [red]);
    build(state, cards, [red]);
    expect(state.ownPrs!['o/r#4']!.acks, order).toEqual({ ci_failing: { id: 'h1', at: expect.any(String) } });
  }
});

// Audit 2026-10-29 M20: state.cards never shrank.
test('card state unseen for the retention window is pruned; a failed Jira fetch prunes nothing', () => {
  const state = upgraded();
  const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
  state.cards['P-9'] = { lastSeenPr: null, lastSeenJira: null, lastSeenAt: old };
  state.cards['P-8'] = { lastSeenPr: null, lastSeenJira: null };
  state.snapshot = buildSnapshot({ cards: [card()], prs: [], state, config, errors: { jira: 'down' } });
  expect(state.cards['P-9']).toBeDefined();
  state.snapshot = buildSnapshot({ cards: [card()], prs: [], state, config, errors: {} });
  expect(state.cards['P-9']).toBeUndefined();
  // An unstamped entry (older state file) gets a first sighting, not a delete.
  expect(state.cards['P-8']!.lastSeenAt).toBeTruthy();
  expect(state.cards['P-1']!.lastSeenAt).toBeTruthy();
});

// Low (queue.ts:28): a state reason's wait time was the card's Jira
// updatedAt, which moves on every unrelated edit, so "longest waiting first"
// was approximate for CI/review entries. It now counts from first sighting.
const OLD = '2026-01-01T00:00:00.000Z';
const at = (state: ReturnType<typeof emptyState>, id: string) => state.snapshot!.needsAttention.find(e => e.id === id)?.at;

test('a state-reason entry keeps its first-seen time while the card updatedAt moves', () => {
  const state = upgraded();
  state.queueSeen = {};
  const red = pr({ ciStatus: 'failing' });
  build(state, [card({ updatedAt: '2026-07-01T00:00:00.000Z' })], [red]);
  const first = at(state, 'P-1:ci_failing')!;
  expect(first).not.toBe('2026-07-01T00:00:00.000Z');
  expect(state.queueSeen['P-1:ci_failing']).toBe(first);
  build(state, [card({ updatedAt: '2026-07-20T00:00:00.000Z' })], [red]);
  expect(at(state, 'P-1:ci_failing')).toBe(first);
});

test('a card-less PR state-reason entry keeps its first-seen time too', () => {
  const state = upgraded();
  state.queueSeen = { 'o/r#4:ready_to_merge': OLD };
  build(state, [], [pr({ branch: 'no-card', reviewState: 'approved', updatedAt: '2026-07-20T00:00:00Z' })]);
  expect(at(state, 'o/r#4:ready_to_merge')).toBe(OLD);
});

test('the first-seen time resets once the entry has left the queue', () => {
  const state = upgraded();
  state.queueSeen = { 'P-1:ci_failing': OLD };
  build(state, [card()], [pr({ ciStatus: 'failing' })]);
  expect(at(state, 'P-1:ci_failing')).toBe(OLD);
  build(state, [card()], [pr({ ciStatus: 'passing' })]);
  expect(state.queueSeen['P-1:ci_failing']).toBeUndefined();
  build(state, [card()], [pr({ ciStatus: 'failing' })]);
  expect(at(state, 'P-1:ci_failing')).not.toBe(OLD);
});

test('a state with no queueSeen seeds first-seen from updatedAt, not now', () => {
  const state = upgraded();
  build(state, [card({ updatedAt: '2026-07-01T00:00:00.000Z' })], [pr({ ciStatus: 'failing' })]);
  expect(at(state, 'P-1:ci_failing')).toBe('2026-07-01T00:00:00.000Z');
  expect(state.queueSeen!['P-1:ci_failing']).toBe('2026-07-01T00:00:00.000Z');
});

test('a failed fetch keeps first-seen times for entries it could not see', () => {
  const state = upgraded();
  state.queueSeen = { 'P-1:ci_failing': OLD };
  build(state, [card()], [], { errors: { github: 'down' } });
  expect(state.queueSeen['P-1:ci_failing']).toBe(OLD);
  build(state, [card()], [], { errors: { jira: 'down' } });
  expect(state.queueSeen['P-1:ci_failing']).toBe(OLD);
});

test('a partly degraded GitHub fetch keeps first-seen only where the PR repo is degraded', () => {
  const state = upgraded();
  state.queueSeen = { 'P-1:ci_failing': OLD, 'o/healthy#9:ci_failing': OLD };
  state.snapshot = buildSnapshot({ cards: [card()], prs: [], state, config, errors: { github: 'o/r failed' }, degradedPrRepos: new Set(['o/r']) });
  expect(state.queueSeen['P-1:ci_failing']).toBe(OLD);
  expect(state.queueSeen['o/healthy#9:ci_failing']).toBeUndefined();
});

// #150 review: under a permanent partial outage, Jira-only reasons and cards
// Jira no longer returns kept their first-seen times forever.
test('a partial GitHub outage still prunes Jira-only reasons and vanished cards', () => {
  const state = upgraded();
  state.queueSeen = {
    'P-1:ci_failing': OLD, 'P-1:status_changed': OLD, 'P-1:qa_rejected': OLD,
    'P-9:ci_failing': OLD, 'P-2:ci_failing': OLD,
  };
  // P-2's PR is in a healthy repo with green CI: its stamp has no excuse.
  const p2 = card({ key: 'P-2', url: 'https://j/P-2' });
  const healthy = pr({ repo: 'o/s', number: 5, url: 'https://gh/o/s/5', branch: 'P-2-fix' });
  state.snapshot = buildSnapshot({ cards: [card(), p2], prs: [healthy], state, config, errors: { github: 'o/r failed' }, degradedPrRepos: new Set(['o/r']) });
  expect(state.queueSeen['P-1:ci_failing']).toBe(OLD);
  expect(state.queueSeen['P-1:status_changed']).toBeUndefined();
  expect(state.queueSeen['P-1:qa_rejected']).toBeUndefined();
  expect(state.queueSeen['P-9:ci_failing']).toBeUndefined();
  expect(state.queueSeen['P-2:ci_failing']).toBeUndefined();
});

test('a card-less PR that gains a card keeps its wait', () => {
  const state = upgraded();
  state.queueSeen = { 'o/r#4:ready_to_merge': OLD };
  build(state, [card()], [pr({ reviewState: 'approved' })]);
  expect(at(state, 'P-1:ready_to_merge')).toBe(OLD);
});

test('an action keeps first-seen times on the rebuilt queue', () => {
  const state = upgraded();
  state.queueSeen = { 'P-1:ci_failing': OLD, 'P-2:ci_failing': OLD };
  const red = (n: number, key: string) => pr({ number: n, branch: `${key}-fix`, url: `https://gh/o/r/${n}`, ciStatus: 'failing' });
  build(state, [card(), card({ key: 'P-2', url: 'https://j/P-2' })], [red(4, 'P-1'), red(5, 'P-2')]);
  applyAction({ state, config, type: 'ack', key: 'P-2', reason: 'ci_failing' });
  expect(at(state, 'P-1:ci_failing')).toBe(OLD);
});

// #173: a Jira status change made by someone else. detectStatusChanges reads
// the changelog only for a card whose status moved since the last fetch.
const change = (o: Partial<StatusChange> = {}): StatusChange =>
  ({ id: '100', to: 'In Progress', at: '2026-07-10T00:00:00.000Z', authorId: 'qa', author: 'Quinn', automation: false, ...o });
const detect = async (state: ReturnType<typeof emptyState>, c: Card, changes: StatusChange[] | Error, nowMs = Date.parse('2026-07-20T00:00:00Z')) => {
  const reads: string[] = [];
  await detectStatusChanges(config, state, [c], async (_cfg, key) => {
    reads.push(key);
    if (changes instanceof Error) throw changes;
    return changes;
  }, nowMs);
  build(state, [c], []);
  return reads;
};

test('a status change by someone else raises once per event; first sighting and unchanged cards read nothing', async () => {
  const state = upgraded();
  // First sighting (a new card, or every card on upgrade): recorded, not raised.
  expect(await detect(state, card({ status: 'In Test' }), [change()])).toEqual([]);
  expect(reasons(state)).toEqual([]);
  expect(await detect(state, card({ status: 'In Test' }), [change()])).toEqual([]);
  // QA sends it back: the changelog names who.
  expect(await detect(state, card(), [change()])).toEqual(['P-1']);
  expect(state.snapshot!.needsAttention.map(e => [e.id, e.priority, e.title])).toEqual([['P-1:qa_rejected', 1, 'P-1 sent back to In Progress by Quinn']]);
  // Acked, then an identical refresh: stays hidden, no further reads.
  applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'qa_rejected' });
  expect(await detect(state, card(), [change()])).toEqual([]);
  expect(reasons(state)).toEqual([]);
  // Someone moves it on: a newer event, raised as a plain status change.
  await detect(state, card({ status: 'Code Review' }), [change(), change({ id: '101', to: 'Code Review' })]);
  expect(reasons(state)).toEqual(['P-1:status_changed']);
});

test('the user, Jira automation and devhud\'s own auto-transition never raise, and clear an earlier event', async () => {
  const state = upgraded();
  await detect(state, card({ status: 'In Test' }), []);
  await detect(state, card(), [change()]);
  expect(reasons(state)).toEqual(['P-1:qa_rejected']);
  // The user moves it on: handled, the event goes.
  // The trail (#174) shows the move all the same.
  const latest = () => state.snapshot!.groups[0]!.items[0]!.trail?.[0];
  expect(latest()).toMatchObject({ kind: 'status', text: 'Quinn moved to In Progress', actor: 'Quinn' });
  await detect(state, card({ status: 'Code Review' }), [change({ id: '2', to: 'Code Review', authorId: 'me', at: '2026-07-10T01:00:00.000Z' })]);
  expect(reasons(state)).toEqual([]);
  expect(latest()).toMatchObject({ kind: 'status', text: 'You moved to Code Review', actor: null });
  await detect(state, card({ status: 'Blocked' }), [change({ id: '3', to: 'Blocked', automation: true, author: 'Automation for Jira', at: '2026-07-10T02:00:00.000Z' })]);
  expect(reasons(state)).toEqual([]);
  expect(latest()).toMatchObject({ text: 'Automation for Jira moved to Blocked' });
  // devhud moved it with a token of another account: the ledger says so.
  state.autoTransitioned = { 'P-1@o/r#4': { at: '2026-07-11T00:01:00.000Z', ok: true, from: 'Blocked', to: 'In Test', pr: 'o/r#4' } };
  await detect(state, card({ status: 'In Test' }), [change({ id: '4', to: 'In Test', authorId: 'bot-account', at: '2026-07-11T00:00:30.000Z' })]);
  expect(reasons(state)).toEqual([]);
  // Once, as devhud's move, not also as the changelog's.
  expect(state.snapshot!.groups[0]!.items[0]!.trail!.map(e => e.text)).toEqual(['devhud moved to In Test', 'Automation for Jira moved to Blocked']);
});

// Review of #185: a ledger entry only covers a move to its own target, so
// QA bouncing the card minutes after devhud moved it is QA's move.
test('a human move within minutes of devhud\'s transition still raises and leads the trail', async () => {
  const state = upgraded();
  await detect(state, card(), []);
  state.autoTransitioned = { 'P-1@o/r#4': { at: '2026-07-11T00:00:00.000Z', ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#4' } };
  const devhud = change({ id: '2', to: 'In Test', authorId: 'me', at: '2026-07-11T00:00:00.000Z' });
  await detect(state, card({ status: 'In Test' }), [devhud]);
  await detect(state, card(), [devhud, change({ id: '3', to: 'In Progress', at: '2026-07-11T00:05:00.000Z' })]);
  expect(reasons(state)).toContain('P-1:qa_rejected');
  expect(state.snapshot!.groups[0]!.items[0]!.trail!.map(e => e.text).slice(0, 2)).toEqual(['Quinn moved to In Progress', 'devhud moved to In Test']);
});

test('an unreadable changelog raises nothing and is retried hourly; two moves between refreshes count from the last seen status', async () => {
  const state = upgraded();
  const t0 = Date.parse('2026-07-20T00:00:00Z');
  await detect(state, card({ status: 'In Test' }), []);
  // In Test -> In Progress -> Code Review, both by QA, while the read fails.
  expect(await detect(state, card({ status: 'Code Review' }), new Error('Jira 503'), t0)).toEqual(['P-1']);
  expect(reasons(state)).toEqual([]);
  expect(cardState(state, 'P-1').seenStatus!.status).toBe('In Test');
  // Not again within the hour (review of #184: a refused card cost a read
  // and a warning every refresh).
  expect(await detect(state, card({ status: 'Code Review' }), [change()], t0 + 59 * 60_000)).toEqual([]);
  // An hour on it is read: still a QA rejection, from In Test.
  await detect(state, card({ status: 'Code Review' }), [change(), change({ id: '101', to: 'Code Review' })], t0 + 60 * 60_000);
  expect(cardState(state, 'P-1').statusReadFailedAt).toBeUndefined();
  expect(reasons(state)).toEqual(['P-1:qa_rejected']);
  expect(cardState(state, 'P-1').statusEvent).toMatchObject({ id: '101', from: 'In Test', to: 'Code Review', qaRejected: true });
});

// #184 review: a changelog entry with no author is a workflow post-function
// or a system move, not a person: never raised.
test('an authorless status change raises nothing', async () => {
  const state = upgraded();
  await detect(state, card({ status: 'In Test' }), []);
  await detect(state, card(), [change({ authorId: '', author: '' })]);
  expect(reasons(state)).toEqual([]);
  expect(cardState(state, 'P-1').statusEvent).toBeNull();
});

// #218: a move older than the card-state retention window is not news.
test('a status change older than the retention window raises nothing', async () => {
  const state = upgraded();
  await detect(state, card({ status: 'In Test' }), []);
  await detect(state, card(), [change()], Date.parse('2026-07-10T00:00:00Z') + 91 * 86_400_000);
  expect(reasons(state)).toEqual([]);
  expect(cardState(state, 'P-1').statusEvent).toBeNull();
});

test('changelog reads run at most 4 at a time', async () => {
  const state = upgraded();
  const cards = Array.from({ length: 9 }, (_, i) => card({ key: `P-${i + 1}` }));
  for (const c of cards) cardState(state, c.key).seenStatus = { status: 'In Test', statusCategory: 'indeterminate' };
  let running = 0, peak = 0;
  await detectStatusChanges(config, state, cards, async () => {
    peak = Math.max(peak, ++running);
    await new Promise(r => setTimeout(r, 5));
    running--;
    return [change()];
  }, Date.parse('2026-07-20T00:00:00Z'));
  expect(peak).toBe(4);
  expect(cards.every(c => cardState(state, c.key).statusEvent?.qaRejected)).toBe(true);
});
