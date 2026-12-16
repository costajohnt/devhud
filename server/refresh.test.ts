import { test, expect, vi } from 'vitest';
import { buildSnapshot, refresh, CELEBRATION_RETENTION_DAYS, filedFetchPlan } from './refresh.ts';
import { emptyState, loadState } from './state.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Config, Card, Pr, FiledMeta, Snapshot } from './types.ts';

vi.mock('./jira.ts', () => ({
  fetchJiraCards: vi.fn(() => Promise.reject(new Error('jira down'))),
  fetchFiledCards: vi.fn(() => Promise.resolve([])),
  fetchStatusChanges: vi.fn(() => Promise.resolve([])),
  doneWatermark: vi.fn(() => undefined),
}));
// Only the two network functions are stubbed; isThrottleMessage is pure and
// shared with refresh's banner composition, so it keeps its real behavior.
vi.mock('./github.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('./github.ts')>(),
  fetchPrs: vi.fn(() => Promise.resolve({ prs: [], errors: [], failedRepos: [] })),
  fetchReviewRequests: vi.fn(() => Promise.resolve({ requests: [], errors: [], failedRepos: [] })),
  enrichPr: vi.fn((p: Pr) => Promise.resolve(p)),
}));

const config: Config = {
  jira: { projectKey: 'PROJ', accountId: 'me', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done', canceled: 'Canceled' } },
  github: { username: 'john', org: 'o', token: '', repos: [] },
  port: 3010, demo: false, writeEnabled: false, ignoreAuthors: ['John', 'Rovo'],
};
const card = (o: Partial<Card> = {}): Card => ({ key: 'PROJ-1', summary: 'S', status: 'In Progress', description: '',
  url: 'https://x/browse/PROJ-1', createdAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-01T00:00:00Z',
  myAccountId: 'me', comments: [], ...o });
const pr = (o: Partial<Pr> = {}): Pr => ({ repo: 'o/r', number: 1, url: 'https://gh/o/r/pull/1', title: '', body: '',
  branch: 'PROJ-1-x', state: 'open', ciStatus: 'passing', reviewState: 'none', comments: [],
  createdAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-02T00:00:00Z', mergedAt: null, closedAt: null, ...o });
// Every card on the board, and the keys per status group, in board order.
const all = (p: Snapshot) => p.groups.flatMap(g => g.items);
const keysByStatus = (p: Snapshot) => p.groups.map(g => [g.status, g.items.map(i => i.key)]);

test('groups a linked open card under its Jira status', () => {
  const p = buildSnapshot({ cards: [card()], prs: [pr()], state: emptyState(), config, errors: {} });
  expect(p.groups).toHaveLength(1);
  expect(p.groups[0]!.status).toBe('In Progress');
  expect(p.groups[0]!.items[0]).toMatchObject({ key: 'PROJ-1', pr: { number: 1 } });
});

// #171: one group per status, in the configured order (default when unset),
// unlisted statuses after; To Do and Blocked cards included.
test('groups follow jira.statusOrder, then the remaining statuses alphabetically', () => {
  const cards = [
    card({ key: 'PROJ-1', status: 'Code Review' }), card({ key: 'PROJ-2', status: 'In Progress' }),
    card({ key: 'PROJ-3', status: 'Blocked' }), card({ key: 'PROJ-4', status: 'To Do', statusCategory: 'new' }),
    card({ key: 'PROJ-5', status: 'Assigned', statusCategory: 'new' }), card({ key: 'PROJ-6', status: 'in progress' }),
  ];
  const p = buildSnapshot({ cards, prs: [], state: emptyState(), config, errors: {} });
  expect(keysByStatus(p)).toEqual([
    ['To Do', ['PROJ-4']], ['Assigned', ['PROJ-5']], ['In Progress', ['PROJ-2', 'PROJ-6']], ['Code Review', ['PROJ-1']], ['Blocked', ['PROJ-3']],
  ]);
  const custom = buildSnapshot({ cards, prs: [], state: emptyState(), config: { ...config, jira: { ...config.jira, statusOrder: ['Blocked', 'code review'] } }, errors: {} });
  // A listed status is labelled as configured.
  expect(custom.groups.map(g => g.status)).toEqual(['Blocked', 'code review', 'Assigned', 'In Progress', 'To Do']);
});

test('a To Do card is grouped; a Done card with a merged PR lands in doneCards + celebration once, and still logs the PR', () => {
  const state = emptyState();
  const cards = [card({ status: 'To Do', key: 'PROJ-2' }), card({ key: 'PROJ-3', status: 'Done' })];
  const prs = [pr({ branch: 'PROJ-3-x', state: 'merged', mergedAt: '2026-07-03T00:00:00Z' })];
  const p1 = buildSnapshot({ cards, prs, state, config, errors: {} });
  expect(keysByStatus(p1)).toEqual([['To Do', ['PROJ-2']]]);
  expect(p1.doneCards[0]!.key).toBe('PROJ-3');
  expect(p1.newlyDone).toEqual(['PROJ-3']);
  expect(p1.doneTotal).toBe(1);
  // The merged PR is still logged (charts) even though it isn't a payload page.
  expect(p1.prLog).toEqual([{ id: 'o/r#1', repo: 'o/r', openedAt: '2026-07-01T00:00:00Z', mergedAt: '2026-07-03T00:00:00Z', closedAt: null }]);
  const p2 = buildSnapshot({ cards, prs, state, config, errors: {} });
  expect(p2.newlyDone).toEqual([]);   // celebrated already
  expect(p2.doneTotal).toBe(1);
  expect(p2.prLog).toEqual([{ id: 'o/r#1', repo: 'o/r', openedAt: '2026-07-01T00:00:00Z', mergedAt: '2026-07-03T00:00:00Z', closedAt: null }]); // no duplicate on re-run
});

test('canceled cards are excluded from every group and doneCards', () => {
  const cards = [card({ key: 'PROJ-C', status: 'Canceled', statusCategory: 'done' })];
  const p = buildSnapshot({ cards, prs: [], state: emptyState(), config, errors: {} });
  expect(p.groups).toEqual([]);
  expect(p.doneCards).toHaveLength(0);
});

// Blocked cards raised nothing before #171 and still don't: the queue must
// not change with the board.
test('a Blocked card is grouped without attention even with a red PR or unseen comment', () => {
  const cards = [card({ key: 'PROJ-B', status: 'Blocked', statusCategory: 'indeterminate',
    comments: [{ authorId: 'other', author: 'Someone', body: 'waiting', createdAt: '2026-07-09T00:00:00Z' }] })];
  const p = buildSnapshot({ cards, prs: [pr({ branch: 'PROJ-B-x', ciStatus: 'failing' })], state: emptyState(), config, errors: {} });
  expect(keysByStatus(p)).toEqual([['Blocked', ['PROJ-B']]]);
  expect(all(p)[0]).toMatchObject({ attention: [], newComments: [], pr: { number: 1 } });
  expect(p.needsAttention).toEqual([]);
  expect(p).not.toHaveProperty('queue'); // pre-#172 alias, removed in 0.3.0
});

// #172/#173: acks are event-scoped, so a Blocked card keeps them; the one
// thing it raises is a status change by someone else.
test('a Blocked card keeps its acks and raises only a status change by someone else', () => {
  const state = emptyState();
  state.cards['PROJ-B'] = { lastSeenPr: null, lastSeenJira: null, acks: { ci_failing: { id: 'h1', at: null } },
    statusEvent: { id: '7', at: '2026-07-09T00:00:00Z', actor: 'PM', from: 'In Progress', to: 'Blocked', qaRejected: false } };
  const cards = [card({ key: 'PROJ-B', status: 'Blocked', statusCategory: 'indeterminate' })];
  const p = buildSnapshot({ cards, prs: [], state, config, errors: {} });
  expect(p.needsAttention.map(e => [e.id, e.title])).toEqual([['PROJ-B:status_changed', 'PROJ-B moved to Blocked by PM']]);
  expect(state.cards['PROJ-B']!.acks).toEqual({ ci_failing: { id: 'h1', at: null } });
});

test('an assigned card in the To Do category is grouped without attention', () => {
  // Even with an unseen comment that would otherwise raise new_jira_comments.
  const cards = [card({ key: 'PROJ-A', status: 'Assigned', statusCategory: 'new',
    comments: [{ authorId: 'other', author: 'Someone', body: 'ping', createdAt: '2026-07-09T00:00:00Z' }] })];
  const p = buildSnapshot({ cards, prs: [], state: emptyState(), config, errors: {} });
  expect(keysByStatus(p)).toEqual([['Assigned', ['PROJ-A']]]);
  expect(all(p)[0]!.attention).toEqual([]);
  expect(p.needsAttention).toEqual([]);
});

test('a Jira-done card lands in doneCards with a matching doneTotal, celebrated once, and off the board', () => {
  const state = emptyState();
  const cards = [card({ key: 'PROJ-D', status: 'Closed', statusCategory: 'done', updatedAt: '2026-07-08T00:00:00Z' })];
  const p1 = buildSnapshot({ cards, prs: [], state, config, errors: {} });
  expect(p1.doneCards.map(d => d.key)).toEqual(['PROJ-D']);
  expect(p1.doneCards[0]!.doneAt).toBe('2026-07-08T00:00:00Z');
  expect(p1.doneTotal).toBe(1);
  expect(p1.newlyDone).toEqual(['PROJ-D']);
  expect(all(p1)).toHaveLength(0);
  const p2 = buildSnapshot({ cards, prs: [], state, config, errors: {} });
  expect(p2.newlyDone).toEqual([]);     // celebrated already
  expect(p2.doneTotal).toBe(1);
});

test('a Done card stays counted after it stops coming back in a fetch', () => {
  const state = emptyState();
  const done = card({ key: 'PROJ-OLD', status: 'Closed', statusCategory: 'done' });
  expect(buildSnapshot({ cards: [done], prs: [], state, config, errors: {} }).doneTotal).toBe(1);
  // Done cards are fetched incrementally from the watermark, so PROJ-OLD is
  // simply absent from later fetches. It has to survive on the ledger: this is
  // the whole point of a lifetime count.
  const p = buildSnapshot({ cards: [], prs: [], state, config, errors: {} });
  expect(p.doneCards.map(d => d.key)).toEqual(['PROJ-OLD']);
  expect(p.doneTotal).toBe(1);
});

test('the Done counter always equals the rows below it', () => {
  const state = emptyState();
  const cards = [card({ key: 'PROJ-A', status: 'Done' }), card({ key: 'PROJ-B', status: 'Done' })];
  const p = buildSnapshot({ cards, prs: [], state, config, errors: {} });
  expect(p.doneTotal).toBe(p.doneCards.length);
  expect(p.doneTotal).toBe(2);
});

test('a re-seen Done card updates in place instead of duplicating', () => {
  const state = emptyState();
  buildSnapshot({ cards: [card({ key: 'PROJ-D', status: 'Done', summary: 'old' })], prs: [], state, config, errors: {} });
  const p = buildSnapshot({ cards: [card({ key: 'PROJ-D', status: 'Done', summary: 'new' })], prs: [], state, config, errors: {} });
  expect(p.doneCards).toHaveLength(1);
  expect(p.doneCards[0]!.summary).toBe('new');
  expect(p.doneTotal).toBe(1);
});

test('a card QA kicks back out of Done leaves the lifetime ledger', () => {
  const state = emptyState();
  buildSnapshot({ cards: [card({ key: 'PROJ-D', status: 'Done' })], prs: [], state, config, errors: {} });
  const p = buildSnapshot({ cards: [card({ key: 'PROJ-D', status: 'In Progress' })], prs: [], state, config, errors: {} });
  expect(p.doneCards).toHaveLength(0);
  expect(p.doneTotal).toBe(0);
});

test('a Done card later canceled leaves the lifetime ledger', () => {
  const state = emptyState();
  buildSnapshot({ cards: [card({ key: 'PROJ-D', status: 'Done' })], prs: [], state, config, errors: {} });
  const p = buildSnapshot({ cards: [card({ key: 'PROJ-D', status: 'Canceled' })], prs: [], state, config, errors: {} });
  expect(p.doneCards).toHaveLength(0);
});

test('the Done ledger is newest first', () => {
  const state = emptyState();
  const cards = [
    card({ key: 'PROJ-OLD', status: 'Done', updatedAt: '2026-06-01T00:00:00Z' }),
    card({ key: 'PROJ-NEW', status: 'Done', updatedAt: '2026-08-01T00:00:00Z' }),
  ];
  const p = buildSnapshot({ cards, prs: [], state, config, errors: {} });
  expect(p.doneCards.map(d => d.key)).toEqual(['PROJ-NEW', 'PROJ-OLD']);
});

// The ledger's self-heal: a row nothing can use any more expires instead of
// needing a hand-run migration. This is what makes the append-only structure
// tolerable -- the pre-fix assignee bug's foreign rows age out on their own.
test('a ledger entry absent from the fetch and past retention is pruned', () => {
  const state = emptyState();
  const old = new Date(Date.now() - (CELEBRATION_RETENTION_DAYS + 1) * 86400000).toISOString();
  const recent = new Date(Date.now() - 5 * 86400000).toISOString();
  state.doneCelebrated = [
    { id: 'PROJ-ANCIENT', at: old },
    { id: 'PROJ-RECENT', at: recent },
    { id: 'PROJ-NOSTAMP', at: null },
  ];
  buildSnapshot({ cards: [], prs: [], state, config, errors: {} });
  // Unparseable/missing timestamps are kept: never re-celebrating is the safer
  // failure, and the writer always stamps one.
  expect(state.doneCelebrated.map(e => e.id)).toEqual(['PROJ-RECENT', 'PROJ-NOSTAMP']);
});

// Pruning an entry whose card is still fetched would re-celebrate it on the
// next pass, and the one after that -- confetti in a loop.
test('a ledger entry is never pruned while its card is still in the fetch', () => {
  const state = emptyState();
  const old = new Date(Date.now() - (CELEBRATION_RETENTION_DAYS + 1) * 86400000).toISOString();
  state.doneCelebrated = [{ id: 'PROJ-D', at: old }];
  const cards = [card({ key: 'PROJ-D', status: 'Closed', statusCategory: 'done' })];
  const p = buildSnapshot({ cards, prs: [], state, config, errors: {} });
  expect(state.doneCelebrated.map(e => e.id)).toEqual(['PROJ-D']);
  expect(p.newlyDone).toEqual([]);
});

test('a Done card assigned to someone else never enters the celebration ledger', () => {
  const state = emptyState();
  const foreign = card({ key: 'PROJ-THEIRS', status: 'Closed', statusCategory: 'done', assigneeId: 'someone-else' });
  const p = buildSnapshot({ cards: [foreign], prs: [], state, config, errors: {} });
  expect(state.doneCelebrated).toEqual([]);
  expect(p.newlyDone).toEqual([]);
  // still listed for this refresh -- the guard protects permanent state only
  expect(p.doneCards.map(d => d.key)).toEqual(['PROJ-THEIRS']);
});

test('board items carry the card fix versions', () => {
  const cards = [card({ key: 'PROJ-F', fixVersions: ['2026.9'] })];
  const p = buildSnapshot({ cards, prs: [], state: emptyState(), config, errors: {} });
  expect(all(p)[0]!.fixVersions).toEqual(['2026.9']);
});

test('a merged-but-not-Done card stays on the board with its PR shown as merged, and is not counted as done', () => {
  const state = emptyState();
  // In this workflow a merge moves the card to In Test / In QA, not Done.
  const cards = [card({ key: 'PROJ-5', status: 'In Test' })];
  const prs = [pr({ branch: 'PROJ-5-x', state: 'merged', mergedAt: '2026-07-03T00:00:00Z' })];
  const p = buildSnapshot({ cards, prs, state, config, errors: {} });
  // Not complete: absent from doneCards and doneTotal.
  expect(p.doneCards).toHaveLength(0);
  expect(p.doneTotal).toBe(0);
  // Stays on the board (QA can still reject it) with the merged PR as context.
  const item = all(p).find(i => i.key === 'PROJ-5');
  expect(item).toBeDefined();
  expect(item!.pr?.state).toBe('merged');
});

test('upserts every fetched PR into prLog on refresh, keyed by org/repo#num', () => {
  const state = emptyState();
  const p = buildSnapshot({ cards: [card()], prs: [pr({ repo: 'o/r', number: 1 })], state, config, errors: {} });
  expect(p.prLog).toEqual([{ id: 'o/r#1', repo: 'o/r', openedAt: '2026-07-01T00:00:00Z', mergedAt: null, closedAt: null }]);
  expect(state.prLog['o/r#1']).toBeDefined();
});

test('prLog upsert updates an existing entry rather than duplicating it', () => {
  const state = emptyState();
  buildSnapshot({ cards: [card()], prs: [pr({ repo: 'o/r', number: 1, reviewState: 'none' })], state, config, errors: {} });
  const p2 = buildSnapshot({ cards: [card()], prs: [pr({ repo: 'o/r', number: 1, state: 'merged', mergedAt: '2026-07-04T00:00:00Z' })], state, config, errors: {} });
  expect(p2.prLog).toHaveLength(1);
  expect(p2.prLog[0]!.mergedAt).toBe('2026-07-04T00:00:00Z');
});

test('closed-unmerged PRs classify with closedAt set and mergedAt null', () => {
  const state = emptyState();
  const p = buildSnapshot({
    cards: [card()],
    prs: [pr({ repo: 'o/r', number: 2, state: 'closed', mergedAt: null, updatedAt: '2026-07-05T00:00:00Z' })],
    state, config, errors: {},
  });
  expect(p.prLog[0]).toEqual({ id: 'o/r#2', repo: 'o/r', openedAt: '2026-07-01T00:00:00Z', mergedAt: null, closedAt: '2026-07-05T00:00:00Z' });
});

test('merged PRs never get closedAt set, even though state is not "closed"', () => {
  const state = emptyState();
  const p = buildSnapshot({
    cards: [card()],
    prs: [pr({ repo: 'o/r', number: 3, state: 'merged', mergedAt: '2026-07-05T00:00:00Z' })],
    state, config, errors: {},
  });
  expect(p.prLog[0]!.mergedAt).toBe('2026-07-05T00:00:00Z');
  expect(p.prLog[0]!.closedAt).toBeNull();
});

test('unlinked PRs surface; errors pass through', () => {
  const p = buildSnapshot({ cards: [], prs: [pr({ branch: 'other' })], state: emptyState(), config, errors: { jira: 'boom' } });
  expect(p.unlinkedPrs[0]!.number).toBe(1);
  expect(p.errors.jira).toBe('boom');
});

// The file-level vi.mock('./jira.ts') above always rejects fetchJiraCards
// for every other test in this file, so the SUCCESS branch of refresh()
// (`cards = await fetchJiraCards(...)`, `state.lastCards = cards`,
// refresh.ts:150) was never exercised anywhere — breaking that assignment
// wouldn't have failed the suite. This overrides the mock for one call.
test('refresh() success path: a resolved fetchJiraCards sets state.lastCards and the payload reflects the fresh cards', async () => {
  const { fetchJiraCards } = await import('./jira.ts');
  const freshCards = [card({ key: 'PROJ-9', summary: 'Fresh from Jira' })];
  vi.mocked(fetchJiraCards).mockResolvedValueOnce(freshCards);
  const state = emptyState();
  state.lastCards = [card({ key: 'PROJ-OLD', summary: 'Stale' })]; // must be replaced, not merged with

  const payload = await refresh({ config, state });

  expect(state.lastCards).toBe(freshCards);
  expect(payload.errors.jira).toBeNull();
  expect(all(payload).some(i => i.key === 'PROJ-9')).toBe(true);
  expect(all(payload).some(i => i.key === 'PROJ-OLD')).toBe(false);
});

test('refresh() carries the filed list through, and a filed fetch failure keeps the last list and names itself', async () => {
  const { fetchFiledCards } = await import('./jira.ts');
  const filed = [{ key: 'OTHER-3', summary: 'Filed', jiraStatus: 'To Do', jiraUrl: 'https://x/browse/OTHER-3', createdAt: '2026-07-01T00:00:00Z' }];
  vi.mocked(fetchFiledCards).mockResolvedValueOnce(filed);
  const state = emptyState();
  expect((await refresh({ config, state })).filed).toEqual(filed);

  vi.mocked(fetchFiledCards).mockRejectedValueOnce(new Error('reporter query failed'));
  const payload = await refresh({ config, state });
  expect(payload.filed).toEqual(filed);
  // Both Jira queries failed this pass; the banner must name both.
  expect(payload.errors.jira).toBe('jira down; filed cards: reporter query failed');
});

test('never blanks the board: jira error reuses lastCards, errors.jira is set', async () => {
  const state = emptyState();
  state.lastCards = [card()];
  const payload = await refresh({ config, state });
  expect(payload.errors.jira).toBe('jira down');
  expect(all(payload)).toHaveLength(1);
  expect(all(payload)[0]!.key).toBe('PROJ-1');
});

test('recentActivity lists merges within 7 days of now', () => {
  const now = new Date().toISOString();
  const prs = [pr({ branch: 'PROJ-4-x', state: 'merged', mergedAt: now })];
  const p = buildSnapshot({ cards: [card({ key: 'PROJ-4', status: 'Done' })], prs, state: emptyState(), config, errors: {} });
  expect(p.recentActivity.some(e => e.type === 'merged')).toBe(true);
});

test('recentActivity lists closed-unmerged PRs within 7 days of now', () => {
  const now = new Date().toISOString();
  const prs = [pr({ repo: 'o/r', number: 9, branch: 'other', state: 'closed', mergedAt: null, updatedAt: now })];
  const p = buildSnapshot({ cards: [], prs, state: emptyState(), config, errors: {} });
  const entry = p.recentActivity.find(e => e.type === 'closed');
  expect(entry).toBeDefined();
  expect(entry!.url).toBe(prs[0]!.url);
  expect(entry!.date).toBe(now);
});

test('recentActivity lists new comments from board items within 7 days, with source-appropriate url', () => {
  const now = new Date().toISOString();
  const c = card({
    comments: [{ author: 'jira-a', authorId: 'a', body: 'ping', createdAt: now }],
  });
  const p1 = pr({ comments: [{ author: 'gh-a', body: 'gh ping', createdAt: now }] });
  const snap = buildSnapshot({ cards: [c], prs: [p1], state: emptyState(), config, errors: {} });
  const comments = snap.recentActivity.filter(e => e.type === 'comment');
  expect(comments).toHaveLength(2);
  const githubEntry = comments.find(e => e.label.includes('gh-a'));
  const jiraEntry = comments.find(e => e.label.includes('jira-a'));
  expect(githubEntry!.label).toBe('PROJ-1: comment from gh-a');
  expect(githubEntry!.url).toBe(p1.url);
  expect(jiraEntry!.url).toBe(c.url);
});

test('item comments merge both sources, newest first, capped at 10', () => {
  const c = card({
    comments: [
      { author: 'jira-a', authorId: 'a', body: 'old jira', createdAt: '2026-07-01T00:00:00Z' },
      { author: 'jira-b', authorId: 'b', body: 'new jira', createdAt: '2026-07-05T00:00:00Z' },
    ],
  });
  const p1 = pr({
    comments: [
      { author: 'gh-a', body: 'gh comment', createdAt: '2026-07-03T00:00:00Z' },
    ],
  });
  const snap = buildSnapshot({ cards: [c], prs: [p1], state: emptyState(), config, errors: {} });
  const item = all(snap)[0]!;
  expect(item.comments.map(x => x.source)).toEqual(['jira', 'github', 'jira']);
  expect(item.comments[0]!.body).toBe('new jira');
  expect(item.comments).toHaveLength(3);
});

test('per-repo GitHub failure keeps that repo\'s PRs from state.lastPrs instead of vanishing them', async () => {
  const { fetchPrs } = await import('./github.ts');
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [], errors: ['o/r: 500 boom'], failedRepos: ['o/r'] });
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [pr()];
  const payload = await refresh({ config, state });
  expect(payload.errors.github).toContain('o/r: 500 boom');
  expect(all(payload)[0]?.pr?.number).toBe(1);
});

test('a PR whose enrichment rejects keeps its fresh discovery fields and takes enrichment from state.lastPrs', async () => {
  const { fetchPrs, enrichPr } = await import('./github.ts');
  const staleGoodPr = pr({ ciStatus: 'passing', reviewState: 'approved' });
  const freshPr = pr({ ciStatus: 'unknown', reviewState: 'none' });
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [freshPr], errors: [], failedRepos: [] });
  vi.mocked(enrichPr).mockRejectedValueOnce(new Error('enrich failed'));
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [staleGoodPr];
  const payload = await refresh({ config, state });
  expect(payload.errors.github).toContain('enrich failed');
  // reviewState 'approved' comes from the fallback (enrichment-derived); CI
  // is discovery's and stays fresh.
  expect(all(payload)[0]?.pr?.reviewState).toBe('approved');
  expect(all(payload)[0]?.pr?.ciStatus).toBe('unknown');
});

// M1 (audit 2026-10-04): a failed comments call used to swap the whole fresh
// discovery object for the stale row, freezing a just-merged PR as open/red.
test('a PR merged since last refresh stays merged when its enrichment rejects', async () => {
  const { fetchPrs, enrichPr } = await import('./github.ts');
  const comment = { author: 'rev', body: 'old', createdAt: '2026-07-01T12:00:00Z' };
  const stale = pr({ state: 'open', ciStatus: 'failing', reviewState: 'approved', comments: [comment],
    updatedAt: '2026-07-01T12:00:00Z', enriched: true, enrichedAt: '2026-07-01T12:05:00Z', enrichConfirmed: true });
  const recent = new Date(Date.now() - 86_400_000).toISOString();
  const fresh = pr({ state: 'merged', mergedAt: recent, ciStatus: 'unknown', updatedAt: recent });
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [fresh], errors: [], failedRepos: [] });
  vi.mocked(enrichPr).mockClear();
  vi.mocked(enrichPr).mockRejectedValueOnce(new Error('GitHub 502 /repos/o/r/issues/1/comments'));
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [stale];
  const payload = await refresh({ config, state });
  const item = all(payload).find(i => i.key === 'PROJ-1');
  expect(item?.pr?.state).toBe('merged');
  expect(item?.attention).toContain('merged_not_in_test');
  expect(item?.attention).not.toContain('ci_failing');
  expect(item?.comments.map(c => c.body)).toEqual(['old']);
  const kept = state.lastPrs?.[0];
  expect(kept).toMatchObject({ state: 'merged', updatedAt: recent, reviewState: 'approved', enriched: true });
  expect(kept?.enrichConfirmed).toBeUndefined();

  // The copied enrichedAt predates the fresh updatedAt, so the next refresh
  // re-enriches instead of reusing the stale comments.
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ ...fresh, comments: [] })], errors: [], failedRepos: [] });
  await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(2);
});

// H2 (audit 2026-10-04): while the base branch's CI runs, discovery cannot
// compute ciNewFailures; refresh carries the previous verdict over.
test('a pending base keeps the previous ciNewFailures verdict, so a pre-existing failure does not flag', async () => {
  const { fetchPrs } = await import('./github.ts');
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [pr({ ciStatus: 'failing', ciNewFailures: [] })];
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ ciStatus: 'failing', ciBasePending: true })], errors: [], failedRepos: [] });
  const payload = await refresh({ config, state });
  const item = all(payload)[0];
  expect(item?.pr?.ciNewFailures).toEqual([]);
  expect(item?.attention).not.toContain('ci_failing');

  // A previous verdict of real new failures is carried just the same.
  state.lastPrs = [pr({ ciStatus: 'failing', ciNewFailures: ['lint'] })];
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ ciStatus: 'failing', ciBasePending: true })], errors: [], failedRepos: [] });
  const red = await refresh({ config, state });
  expect(all(red)[0]?.attention).toContain('ci_failing');

  // No previous verdict at all: base pending alone holds off the flag.
  state.lastPrs = [];
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ ciStatus: 'failing', ciBasePending: true })], errors: [], failedRepos: [] });
  const none = await refresh({ config, state });
  expect(all(none)[0]?.attention).not.toContain('ci_failing');
  expect(all(none)[0]?.pr).toMatchObject({ ciBasePending: true });
});

test('demo mode builds populated snapshot without network', async () => {
  const { refresh: realRefresh } = await import('./refresh.ts');
  const state = emptyState();
  const demoConfig: Config = {
    demo: true,
    jira: { projectKey: 'DEMO', accountId: 'me', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } },
    github: { username: 'costajohnt', org: 'acme', token: '', repos: [] },
    port: 3010, writeEnabled: false,
  };
  const p = await realRefresh({ config: demoConfig, state });
  const boardCount = all(p).length;
  expect(boardCount).toBeGreaterThan(0);
  expect(p.groups.map(g => g.status)).toEqual(expect.arrayContaining(['To Do', 'Blocked', 'In Progress', 'In Test']));
  expect(p.needsAttention.length).toBeGreaterThan(0);
  expect(p.doneCards.length).toBeGreaterThan(0);   // Jira-done cards drive the Done page
  expect(p.newlyDone.length).toBeGreaterThan(0);
  expect(p.unlinkedPrs.length).toBeGreaterThan(0);
  expect(p.errors).toEqual({ jira: null, github: null });
  expect(p.prLog.length).toBeGreaterThan(0);
  expect(p.prLog[0]).toEqual(expect.objectContaining({ id: expect.any(String), repo: expect.any(String) }));
  expect(p.prLog.some(e => e.closedAt !== null)).toBe(true); // demo includes closed-unmerged PRs (charts)
  // Merged/closed PRs surface only as Recent Activity context, not their own fields.
  expect(p.recentActivity.some(e => e.type === 'merged')).toBe(true);
});

// Concurrent /api/refresh calls (two browser tabs, CLI + the web timer, a
// writeback's post-write refresh) used to each run their own sweep, with a
// sequence gate deciding whose snapshot survived. #72 serializes them per
// State instead: a caller that arrives mid-sweep gets one follow-up sweep,
// shared with every other caller that arrives before it starts. Ordering
// falls out for free (the refresh that fetched last always writes last), and
// the follow-up sees data fetched after the caller asked — a writeback's
// transition is visible to its own post-write refresh.
test('refreshes on one State are serialized, and callers arriving mid-sweep share a single follow-up', async () => {
  const { fetchPrs } = await import('./github.ts');
  const state = emptyState();
  state.lastCards = [card()];

  let resolveFirstCallPrs!: (v: { prs: Pr[]; errors: string[]; failedRepos: string[] }) => void;
  const firstCallPrsPromise = new Promise<{ prs: Pr[]; errors: string[]; failedRepos: string[] }>((resolve) => { resolveFirstCallPrs = resolve; });
  const before = vi.mocked(fetchPrs).mock.calls.length;

  // Call A starts and hangs on its PR fetch.
  vi.mocked(fetchPrs).mockImplementationOnce(() => firstCallPrsPromise);
  const callA = refresh({ config, state });
  // B and C arrive while A is in flight: neither starts a sweep yet, and
  // they share the same follow-up promise.
  const callB = refresh({ config, state });
  const callC = refresh({ config, state });
  expect(callC).toBe(callB);
  await new Promise(r => setTimeout(r, 10));
  expect(vi.mocked(fetchPrs).mock.calls.length - before).toBe(1);
  expect(state.snapshot).toBeNull();

  // A finishes with a distinctive PR list; it writes first.
  resolveFirstCallPrs({ prs: [pr({ repo: 'o/older', number: 99 })], errors: [], failedRepos: [] });
  const payloadA = await callA;
  expect(state.snapshot).toBe(payloadA);
  expect(state.lastPrs!.some(p => p.repo === 'o/older')).toBe(true);

  // Then exactly one follow-up runs (the default mock: no PRs) and, having
  // fetched later, overwrites A's snapshot and caches.
  const payloadB = await callB;
  expect(await callC).toBe(payloadB);
  expect(vi.mocked(fetchPrs).mock.calls.length - before).toBe(2);
  expect(state.snapshot).toBe(payloadB);
  expect(state.lastPrs).toEqual([]);

  // A different State object is an independent lane.
  const other = emptyState();
  await refresh({ config, state: other });
  expect(vi.mocked(fetchPrs).mock.calls.length - before).toBe(3);
});

test('item comment history is capped per source so a chatty PR cannot evict Jira history', () => {
  // Interleaved timestamps (Jira on the minute, GitHub 30s later) so the
  // final cross-source merge sort is actually exercised, not just the caps.
  const jiraComments = Array.from({ length: 12 }, (_, i) => ({
    author: 'other', authorId: 'other', body: `j${i}`, createdAt: `2026-07-01T00:${String(i).padStart(2, '0')}:00Z`,
  }));
  const prComments = Array.from({ length: 12 }, (_, i) => ({
    author: 'reviewer', body: `g${i}`, createdAt: `2026-07-01T00:${String(i).padStart(2, '0')}:30Z`,
  }));
  const p = buildSnapshot({
    cards: [card({ comments: jiraComments })],
    prs: [pr({ comments: prComments })],
    state: emptyState(), config, errors: {},
  });
  const comments = all(p)[0]!.comments;
  expect(comments.filter(c => c.source === 'jira')).toHaveLength(10);
  expect(comments.filter(c => c.source === 'github')).toHaveLength(10);
  // merged list is fully newest-first across sources
  const ts = comments.map(c => c.createdAt!);
  expect(ts).toEqual([...ts].sort().reverse());
});

test('a card routed off-board (Done) keeps its acks; a reopened card raises only a newer merge', () => {
  const state = emptyState();
  const prs = [pr({ branch: 'PROJ-1-x', state: 'merged', mergedAt: '2026-07-03T00:00:00Z' })];
  // ack while active
  state.cards['PROJ-1'] = { lastSeenPr: null, lastSeenJira: null, acks: { merged_not_in_test: { id: 'o/r#1', at: null } } };
  buildSnapshot({ cards: [card({ status: 'Done' })], prs, state, config, errors: {} });
  expect(state.cards['PROJ-1']!.acks).toEqual({ merged_not_in_test: { id: 'o/r#1', at: null } });
  // reopened on the SAME merge: the card already went through QA for it, so
  // this is a rejection, not a forgotten move — no re-flag (H1).
  const p = buildSnapshot({ cards: [card()], prs, state, config, errors: {} });
  expect(all(p)[0]!.attention).not.toContain('merged_not_in_test');
  // A NEW merge after the card was last seen Done is a newer event, so it
  // re-triggers past the ack. (Future date: reachedTestAt is the wall clock
  // of the Done refresh above.)
  const later = [pr({ branch: 'PROJ-1-y', number: 2, state: 'merged', mergedAt: '2999-01-01T00:00:00Z' })];
  const p2 = buildSnapshot({ cards: [card()], prs: later, state, config, errors: {} });
  expect(all(p2)[0]!.attention).toContain('merged_not_in_test');
});

test('buildSnapshot stamps reachedTestAt for a Done card (H1)', () => {
  const state = emptyState();
  buildSnapshot({ cards: [card({ status: 'Done' })], prs: [], state, config, errors: {} });
  expect(state.cards['PROJ-1']!.reachedTestAt).toBeTruthy();
});

test('buildSnapshot excludes write-back comment ids from the own-reply watermark (L3)', () => {
  const state = emptyState();
  state.cards['PROJ-1'] = { lastSeenPr: null, lastSeenJira: '2026-07-01T00:00:00Z' };
  const comments = [
    { id: '10', author: 'QA', authorId: 'qa', body: 'question?', createdAt: '2026-07-02T00:00:00Z' },
    { id: '11', author: 'Me', authorId: 'me', body: 'automated: PR updated', createdAt: '2026-07-03T00:00:00Z' },
  ];
  const before = buildSnapshot({ cards: [card({ comments })], prs: [], state, config, errors: {} });
  expect(all(before)[0]!.attention).not.toContain('new_jira_comments');
  state.postedCommentIds = ['11'];
  const after = buildSnapshot({ cards: [card({ comments })], prs: [], state, config, errors: {} });
  expect(all(after)[0]!.attention).toContain('new_jira_comments');
});

test('a GitHub error marks PR data degraded so acks are not pruned', () => {
  const state = emptyState();
  state.cards['PROJ-1'] = { lastSeenPr: null, lastSeenJira: null, acks: { ci_failing: { id: '', at: null } } };
  buildSnapshot({ cards: [card()], prs: [], state, config, errors: { github: 'boom' } });
  expect(state.cards['PROJ-1']!.acks).toEqual({ ci_failing: { id: '', at: null } });
});

test('an unrelated repo failure does not stop ack-pruning for cards whose PR data is healthy', async () => {
  const { fetchPrs } = await import('./github.ts');
  const state = emptyState();
  state.lastCards = [card()]; // fetchJiraCards is mocked to reject in this suite
  // A pre-#172 ack (''): dropped once its reason has cleared.
  state.cards['PROJ-1'] = { lastSeenPr: null, lastSeenJira: null, acks: { ci_failing: { id: '', at: null } } };
  // o/r fetched fine (CI now green — the acked reason has cleared); o/dead is
  // permanently broken. The stale-repo failure must degrade only o/dead.
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ ciStatus: 'passing' })], errors: ['o/dead: Not Found'], failedRepos: ['o/dead'] });
  await refresh({ config, state });
  expect(state.cards['PROJ-1']!.acks).toBeNull();
});

test('a whole-fetch GitHub failure degrades everything and preserves acks', async () => {
  const { fetchPrs } = await import('./github.ts');
  const state = emptyState();
  state.lastCards = [card()]; // fetchJiraCards is mocked to reject in this suite
  // The last-known PR reads passing: only the whole-fetch 'all' degradation
  // can keep the ack. With failing CI here the reason was still present and
  // the ack survived with or without degradation, so this tested nothing.
  state.lastPrs = [pr({ ciStatus: 'passing' })];
  state.cards['PROJ-1'] = { lastSeenPr: null, lastSeenJira: null, acks: { ci_failing: { id: '', at: null } } };
  vi.mocked(fetchPrs).mockRejectedValueOnce(new Error('github down'));
  await refresh({ config, state });
  expect(state.cards['PROJ-1']!.acks).toEqual({ ci_failing: { id: '', at: null } });
});

// Regression guard for the GitHub secondary (concurrency) rate limit. The
// batching this asserts was written once, landed on a non-default branch, and
// was silently absent from master until it was cherry-picked back — an
// uncapped Promise.allSettled over every linked PR looks identical in review.
// No mocks are auto-reset in this file, so enrichPr's implementation is put
// back afterwards.
test('enrichPr runs in capped batches, so a big board cannot trip the secondary rate limit', async () => {
  const { fetchPrs, enrichPr } = await import('./github.ts');
  const { fetchJiraCards } = await import('./jira.ts');
  const count = 9;
  const cards = Array.from({ length: count }, (_, i) => card({ key: `PROJ-${i + 1}` }));
  const prs = Array.from({ length: count }, (_, i) => pr({ number: i + 1, branch: `PROJ-${i + 1}-x` }));
  vi.mocked(fetchJiraCards).mockResolvedValueOnce(cards);
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs, errors: [], failedRepos: [] });

  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  const startedAt: number[] = [];
  const original = vi.mocked(enrichPr).getMockImplementation();
  vi.mocked(enrichPr).mockImplementation(async (p: Pr) => {
    calls++;
    startedAt.push(Date.now());
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight--;
    return p;
  });

  const began = Date.now();
  try {
    await refresh({ config, state: emptyState() });
  } finally {
    vi.mocked(enrichPr).mockImplementation(original!);
  }
  const elapsed = Date.now() - began;

  // Counted in the closure, not on the spy: the mock is shared across this
  // file and never reset, so the spy's tally includes earlier tests.
  expect(calls).toBe(count);
  // Capped, but still concurrent: serializing them would also pass a
  // "<= BATCH" assertion while making a 25-PR refresh crawl.
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(3);
  // #69: the secondary limit is rate-shaped as well as concurrency-shaped, so
  // batches are paced, not fired back to back. 9 PRs = 3 batches = 2 pauses.
  expect(elapsed).toBeGreaterThanOrEqual(2 * 200);
  expect(startedAt[3]! - startedAt[0]!).toBeGreaterThanOrEqual(200);
});

// #75: GitHub's timestamps are whole seconds, so a comment landing in the same
// second as the updatedAt an enrichment read leaves updatedAt equal while the
// comment list is stale, until the next PR event. An enrichment recorded that
// close to the updatedAt it saw is fetched once more instead of reused.
test('an enrichment recorded in the same second as the PR\'s updatedAt is re-enriched once, then reused', async () => {
  const { fetchPrs, enrichPr } = await import('./github.ts');
  const at = '2026-07-02T00:00:00Z';
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [pr({ updatedAt: at, enriched: true, enrichedAt: '2026-07-02T00:00:00.700Z',
    comments: [{ author: 'a', body: 'stale', createdAt: at }] })];
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ updatedAt: at })], errors: [], failedRepos: [] });
  vi.mocked(enrichPr).mockClear();
  // The re-check runs on the next poll, 30s later here, and sees the comment
  // that landed in the same second as updatedAt.
  vi.mocked(enrichPr).mockImplementationOnce(async (p: Pr) => {
    p.comments = [{ author: 'a', body: 'stale', createdAt: at }, { author: 'b', body: 'same-second', createdAt: at }];
    p.enriched = true;
    p.enrichedAt = '2026-07-02T00:00:30Z';
    return p;
  });
  const first = await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(1);
  expect(all(first)[0]?.comments.map(c => c.body)).toEqual(['stale', 'same-second']);
  expect(state.lastPrs?.[0]?.enrichConfirmed).toBe(true);

  // Confirmed for this updatedAt: the next refresh reuses it and carries the
  // stamp and the flag forward, so the one-time re-fetch stays one-time.
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ updatedAt: at })], errors: [], failedRepos: [] });
  const second = await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(1);
  expect(all(second)[0]?.comments).toHaveLength(2);
  expect(state.lastPrs?.[0]?.enrichedAt).toBe('2026-07-02T00:00:30Z');
  expect(state.lastPrs?.[0]?.enrichConfirmed).toBe(true);

  // A moved updatedAt reopens the question: the fresh row is enriched again
  // and its result carries no flag until the following poll settles it.
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ updatedAt: '2026-07-02T00:02:00Z' })], errors: [], failedRepos: [] });
  await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(2);
});

// A host clock 5s behind GitHub's keeps every enrichment stamp "within 2s of"
// (in fact before) the updatedAt it read, so the time test alone would re-fetch
// a quiet PR on every poll forever. The confirmed flag is what stops it.
test('a host clock behind GitHub does not re-enrich a quiet PR on every poll: exactly once, then reused', async () => {
  const { fetchPrs, enrichPr } = await import('./github.ts');
  const at = '2026-07-02T00:00:00Z';
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [pr({ updatedAt: at, enriched: true, enrichedAt: '2026-07-01T23:59:55Z' })];
  vi.mocked(enrichPr).mockClear();
  // The clock is still 5s behind on the re-check, two seconds later.
  vi.mocked(enrichPr).mockImplementationOnce(async (p: Pr) => { p.enriched = true; p.enrichedAt = '2026-07-01T23:59:57Z'; return p; });
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ updatedAt: at })], errors: [], failedRepos: [] });
  await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(1);
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ updatedAt: at })], errors: [], failedRepos: [] });
  await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(1);
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ updatedAt: at })], errors: [], failedRepos: [] });
  await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(1);
});

test('a last-known PR enriched before enrichedAt existed is re-enriched once rather than trusted', async () => {
  const { fetchPrs, enrichPr } = await import('./github.ts');
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [pr({ enriched: true })];
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr()], errors: [], failedRepos: [] });
  vi.mocked(enrichPr).mockClear();
  await refresh({ config, state });
  expect(enrichPr).toHaveBeenCalledTimes(1);
});

// #184 review: a row enriched before #173 has a review verdict but no review
// behind it, so its review acks would be scoped to no event. Re-enriched
// once; a row that has the review is reused as before.
test('a last-known PR with a review verdict but no review time is re-enriched once', async () => {
  const { fetchPrs, enrichPr } = await import('./github.ts');
  const confirmed = { enriched: true, enrichedAt: '2026-07-02T00:00:00Z', enrichConfirmed: true, reviewState: 'changes_requested' as const };
  for (const [last, calls] of [[pr(confirmed), 1], [pr({ ...confirmed, reviewedAt: '2026-07-01T00:00:00Z', reviewedBy: 'amy' }), 0]] as const) {
    const state = emptyState();
    state.lastCards = [card()];
    state.lastPrs = [last];
    vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [pr({ reviewState: 'none' })], errors: [], failedRepos: [] });
    vi.mocked(enrichPr).mockClear();
    await refresh({ config, state });
    expect(enrichPr).toHaveBeenCalledTimes(calls);
  }
});

// #69: a throttle that outlives gh()'s retries used to reach the banner as a raw
// URL plus a JSON blob, which reads like an outage even though the board still
// shows last-known-good data.
test('a GitHub throttle collapses into one calm banner, keeping any real failure alongside it', async () => {
  const { fetchPrs } = await import('./github.ts');
  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [], errors: [
    'o/r: GitHub 403 /repos/o/r/issues/1/comments: { "message": "You have exceeded a secondary rate limit." }',
  ], failedRepos: ['o/r'] });
  const state = emptyState();
  state.lastCards = [card()];
  state.lastPrs = [pr()];
  const payload = await refresh({ config, state });
  expect(payload.errors.github).toBe('GitHub throttled this refresh (rate limit) — showing last known data.');
  // The fallback still runs: the throttled repo's PRs stay on the board.
  expect(all(payload)[0]?.pr?.number).toBe(1);

  vi.mocked(fetchPrs).mockResolvedValueOnce({ prs: [], errors: [
    'o/r: GitHub 403 /repos/o/r: { "message": "You have exceeded a secondary rate limit." }',
    'o/other: GitHub 404 /repos/o/other: not found',
  ], failedRepos: ['o/r', 'o/other'] });
  const both = await refresh({ config, state: emptyState() });
  expect(both.errors.github).toContain('GitHub throttled this refresh');
  expect(both.errors.github).toContain('404');
  expect(both.errors.github).not.toContain('secondary rate limit');
});

test('filedFetchPlan: delta inside the window, full when stale, unstamped, or the account/site changed (M6)', () => {
  const now = Date.parse('2026-10-04T12:00:00Z');
  const cached = [{ key: 'OTHER-1', summary: '', jiraStatus: 'To Do', jiraUrl: '', createdAt: null, updatedAt: '2026-10-04T00:00:00Z' }];
  const jira = { accountId: 'me', baseUrl: 'https://a.atlassian.net' };
  const stamp = (o: Partial<FiledMeta> = {}): FiledMeta => ({ fullFetchAt: '2026-10-04T00:00:00Z', accountId: 'me', baseUrl: 'https://a.atlassian.net', ...o });

  expect(filedFetchPlan(stamp(), jira, cached, now)).toMatchObject({ full: false, sameScope: true, previous: cached });
  // Unstamped (first run / pre-stamp state file): full, but the old list is still a fallback.
  expect(filedFetchPlan(undefined, jira, cached, now)).toMatchObject({ full: true, sameScope: true, previous: [] });
  // Stale stamp, or one from the future / garbage.
  expect(filedFetchPlan(stamp({ fullFetchAt: '2026-10-03T11:59:59Z' }), jira, cached, now)).toMatchObject({ full: true, sameScope: true, previous: [] });
  expect(filedFetchPlan(stamp({ fullFetchAt: '2026-10-05T00:00:00Z' }), jira, cached, now).full).toBe(true);
  expect(filedFetchPlan(stamp({ fullFetchAt: 'nope' }), jira, cached, now).full).toBe(true);
  // Account or site changed: full, and the cached list is not a valid fallback.
  expect(filedFetchPlan(stamp({ accountId: 'someone-else' }), jira, cached, now)).toMatchObject({ full: true, sameScope: false, previous: [] });
  expect(filedFetchPlan(stamp({ baseUrl: 'https://b.atlassian.net' }), jira, cached, now)).toMatchObject({ full: true, sameScope: false });
  expect(filedFetchPlan(stamp(), jira, cached, now).meta).toEqual({ fullFetchAt: new Date(now).toISOString(), accountId: 'me', baseUrl: 'https://a.atlassian.net' });
});

test('refresh() Filed fetch: full and stamped on first run, delta within 24h, full again after, and an account change drops the old list (M6)', async () => {
  const { fetchFiledCards } = await import('./jira.ts');
  const fetchMock = vi.mocked(fetchFiledCards);
  const old = [{ key: 'OTHER-1', summary: 'Old', jiraStatus: 'To Do', jiraUrl: '', createdAt: null, updatedAt: '2026-10-01T00:00:00Z' }];
  const state = emptyState();
  vi.useFakeTimers({ now: Date.parse('2026-10-04T00:00:00Z'), toFake: ['Date'] });
  try {
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(old);
    await refresh({ config, state });
    expect(fetchMock.mock.calls[0]![1]).toEqual([]);
    expect(state.filedMeta).toEqual({ fullFetchAt: '2026-10-04T00:00:00.000Z', accountId: 'me', baseUrl: null });

    vi.setSystemTime(Date.parse('2026-10-04T12:00:00Z'));
    fetchMock.mockResolvedValueOnce(old);
    await refresh({ config, state });
    expect(fetchMock.mock.calls[1]![1]).toEqual(old);
    expect(state.filedMeta!.fullFetchAt).toBe('2026-10-04T00:00:00.000Z');

    vi.setSystemTime(Date.parse('2026-10-05T00:00:01Z'));
    fetchMock.mockResolvedValueOnce([]);
    const payload = await refresh({ config, state });
    expect(fetchMock.mock.calls[2]![1]).toEqual([]);
    expect(payload.filed).toEqual([]); // the deleted card is gone
    expect(state.filedMeta!.fullFetchAt).toBe('2026-10-05T00:00:01.000Z');

    // Account switch with a failing fetch: the old account's list is not reused.
    state.lastFiled = old;
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    const switched = await refresh({ config: { ...config, jira: { ...config.jira, accountId: 'other' } }, state });
    expect(fetchMock.mock.calls[3]![1]).toEqual([]);
    expect(switched.filed).toEqual([]);
    expect(state.filedMeta!.accountId).toBe('me');
  } finally {
    vi.useRealTimers();
  }
});

test('review requests: a failed fetch keeps the last list; a clean fetch prunes stale dismissals', async () => {
  const { fetchReviewRequests } = await import('./github.ts');
  const req = { id: 'o/r#9', repo: 'o/r', number: 9, url: 'u', title: 'T', author: 'sam', requestedAt: null, updatedAt: '2026-07-03T00:00:00Z', dismissed: false };
  const state = emptyState();
  state.prs = { 'o/r#9': { dismissedAt: '2026-07-01T00:00:00Z' }, 'o/r#1': { dismissedAt: '2026-07-01T00:00:00Z' } };

  vi.mocked(fetchReviewRequests).mockResolvedValueOnce({ requests: [req], errors: [], failedRepos: [] });
  const first = await refresh({ config, state, quiet: true });
  expect(first.reviewRequests.map(r => r.id)).toEqual(['o/r#9']);
  expect(first.needsAttention.map(e => e.id)).toContain('o/r#9:review_requested');
  expect(Object.keys(state.prs)).toEqual(['o/r#9']);

  vi.mocked(fetchReviewRequests).mockResolvedValueOnce({ requests: [], errors: ['review requests (me): 502'], failedRepos: ['o/r'] });
  const second = await refresh({ config, state, quiet: true });
  expect(second.reviewRequests.map(r => r.id)).toEqual(['o/r#9']);
  expect(second.errors.github).toContain('review requests (me): 502');
  expect(Object.keys(state.prs)).toEqual(['o/r#9']);
});

// Review finding: one failing identity used to freeze every identity's list.
test('review requests: only the failed identity\'s repos keep last-known entries', async () => {
  const { fetchReviewRequests } = await import('./github.ts');
  const mk = (id: string) => ({ id, repo: id.slice(0, id.indexOf('#')), number: 1, url: 'u', title: 'T', author: 'a', requestedAt: null, updatedAt: '2026-07-03T00:00:00Z', dismissed: false });
  const state = emptyState();
  vi.mocked(fetchReviewRequests).mockResolvedValueOnce({ requests: [mk('work/a#1'), mk('home/b#1')], errors: [], failedRepos: [] });
  await refresh({ config, state, quiet: true });
  state.prs = { 'work/a#1': { dismissedAt: '2026-07-01T00:00:00Z' }, 'home/b#1': { dismissedAt: '2026-07-01T00:00:00Z' } };

  // work's token fails; home answers with a new request and without b#1 (reviewed).
  vi.mocked(fetchReviewRequests).mockResolvedValueOnce({ requests: [mk('home/b#2')], errors: ['review requests (work): 401'], failedRepos: ['work/a'] });
  const snap = await refresh({ config, state, quiet: true });
  expect(snap.reviewRequests.map(r => r.id).sort()).toEqual(['home/b#2', 'work/a#1']);
  expect(Object.keys(state.prs)).toEqual(['work/a#1']);
});

// The filed list and review requests fall back through their own state
// fields, so a failed fetch serves them even with no snapshot at all.
test('a failed filed or review-request fetch serves state.lastFiled / lastReviewRequests, not the snapshot', async () => {
  const { fetchFiledCards } = await import('./jira.ts');
  const { fetchReviewRequests } = await import('./github.ts');
  const filed = [{ key: 'OTHER-3', summary: 'Filed', jiraStatus: 'To Do', jiraUrl: '', createdAt: null }];
  const req = { id: 'o/r#9', repo: 'o/r', number: 9, url: 'u', title: 'T', author: 'sam', requestedAt: null, updatedAt: '2026-07-03T00:00:00Z', dismissed: false };
  const state = emptyState();
  vi.mocked(fetchFiledCards).mockResolvedValueOnce(filed);
  vi.mocked(fetchReviewRequests).mockResolvedValueOnce({ requests: [req], errors: [], failedRepos: [] });
  await refresh({ config, state, quiet: true });
  expect(state.lastFiled).toEqual(filed);
  expect(state.lastReviewRequests).toEqual([req]);

  // The snapshot is output only: dropping it loses no fallback.
  state.snapshot = null;
  vi.mocked(fetchFiledCards).mockRejectedValueOnce(new Error('reporter query failed'));
  vi.mocked(fetchReviewRequests).mockRejectedValueOnce(new Error('search down'));
  const snap = await refresh({ config, state, quiet: true });
  expect(snap.filed).toEqual(filed);
  expect(snap.reviewRequests.map(r => r.id)).toEqual(['o/r#9']);
  expect(snap.errors.github).toContain('review requests: search down');
});

// A state file from before lastFiled/lastReviewRequests holds its fallbacks
// only in the snapshot: the first refresh reads them from there, then writes
// the new fields. A malformed field loads as absent rather than throwing.
test('an older state file with fallbacks only in the snapshot loads and still falls back to them', async () => {
  const { fetchFiledCards } = await import('./jira.ts');
  const { fetchReviewRequests } = await import('./github.ts');
  const filed = [{ key: 'OTHER-4', summary: 'Old filed', jiraStatus: 'To Do', jiraUrl: '', createdAt: null }];
  const req = { id: 'o/r#7', repo: 'o/r', number: 7, url: 'u', title: 'T', author: 'sam', requestedAt: null, updatedAt: '2026-07-03T00:00:00Z', dismissed: false };
  const path = join(mkdtempSync(join(tmpdir(), 'jd-')), 'state.json');
  writeFileSync(path, JSON.stringify({ cards: {}, snapshot: { filed, reviewRequests: [req] }, lastReviewRequests: 'junk' }));
  const state = loadState(path);
  expect(state.lastFiled).toBeUndefined();
  expect(state.lastReviewRequests).toBeUndefined();

  vi.mocked(fetchFiledCards).mockRejectedValueOnce(new Error('reporter query failed'));
  vi.mocked(fetchReviewRequests).mockRejectedValueOnce(new Error('search down'));
  const snap = await refresh({ config, state, quiet: true });
  expect(snap.filed).toEqual(filed);
  expect(snap.reviewRequests.map(r => r.id)).toEqual(['o/r#7']);
  expect(state.lastFiled).toEqual(filed);
  expect(state.lastReviewRequests).toEqual([req]);
});

// Audit 2026-10-29 M1: when a source falls back to last-known-good data, the
// ack horizon must not move past the earlier read that data came from.
test('dataAsOf: fresh read time normally, previous read time when a source fell back', async () => {
  const { fetchJiraCards } = await import('./jira.ts');
  const state = emptyState();
  vi.mocked(fetchJiraCards).mockResolvedValueOnce([card()]);
  const before = Date.now();
  const fresh = await refresh({ config, state, quiet: true });
  expect(Date.parse(fresh.dataAsOf!)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(fresh.dataAsOf!)).toBeLessThanOrEqual(Date.parse(fresh.updatedAt!));

  // Jira fails (the file-level mock rejects): cards come from lastCards.
  // A real pause, so a fresh read time could not equal the earlier one.
  await new Promise(r => setTimeout(r, 10));
  const stale = await refresh({ config, state, quiet: true });
  expect(stale.errors.jira).toBeTruthy();
  expect(stale.dataAsOf).toBe(fresh.dataAsOf);
});

// #174: the card trail, newest first, built from what the refresh holds.
test('cardTrail: reviews, PR, CI and comments by others, deduped, capped and skipping undated events', () => {
  const p = pr({
    createdAt: '2026-07-01T00:00:00Z', ciAt: '2026-07-02T00:00:00Z',
    reviews: [{ by: 'kevin', state: 'approved', at: '2026-07-05T00:00:00Z' }, { by: 'ana', state: 'changes_requested', at: '2026-07-01T12:00:00Z' }],
    comments: [
      // kevin's review body and an inline comment drafted before it: the
      // review already says them.
      { author: 'kevin', body: 'lgtm', createdAt: '2026-07-05T00:00:00Z' },
      { author: 'kevin', body: 'nit', createdAt: '2026-07-04T23:50:00Z' },
      // ana spoke again after her verdict: her newest comment shows.
      { author: 'ana', body: 'old', createdAt: '2026-07-03T00:00:00Z' },
      { author: 'ana', body: 'newer', createdAt: '2026-07-03T12:00:00Z' },
      { author: 'john', body: 'mine', createdAt: '2026-07-06T00:00:00Z' },
      { author: 'Copilot', body: 'bot', createdAt: '2026-07-06T00:00:00Z', isBot: true },
      { author: 'renovate[bot]', body: 'bot', createdAt: '2026-07-06T00:00:00Z' },
      { author: 'zed', body: 'undated', createdAt: null },
    ],
  });
  const c = card({ comments: [
    { author: 'Me', authorId: 'me', body: 'mine', createdAt: '2026-07-07T00:00:00Z' },
    { author: 'Rovo', authorId: 'r', body: 'ignored', createdAt: '2026-07-07T00:00:00Z' },
    { author: 'Automation for Jira', authorId: 'a', body: 'auto', createdAt: '2026-07-07T00:00:00Z', automation: true },
  ] });
  const trail = buildSnapshot({ cards: [c], prs: [p], state: emptyState(), config, errors: {} }).groups[0]!.items[0]!.trail!;
  expect(trail.map(e => [e.kind, e.text, e.actor])).toEqual([
    ['review', 'kevin approved', 'kevin'],
    ['pr_comment', 'ana commented on the PR', 'ana'],
    ['ci', 'CI passed', null],
    ['review', 'ana requested changes', 'ana'],
    ['pr_opened', 'PR opened', null],
  ]);
  // Cap: a sixth, newer event pushes the oldest out.
  c.comments.push({ author: 'Quinn', authorId: 'q', body: 'hi', createdAt: '2026-07-08T00:00:00Z' });
  const capped = buildSnapshot({ cards: [c], prs: [p], state: emptyState(), config, errors: {} }).groups[0]!.items[0]!.trail!;
  expect(capped).toHaveLength(5);
  expect(capped[0]).toEqual({ kind: 'jira_comment', text: 'Quinn commented in Jira', actor: 'Quinn', at: '2026-07-08T00:00:00Z' });
  expect(capped.at(-1)!.text).toBe('ana requested changes');
});

test('cardTrail: merged PR and devhud moves; an older enrichment falls back to the deciding review; equal times order stably', () => {
  const state = emptyState();
  state.autoTransitioned = {
    'PROJ-1@o/r#1': { at: '2026-07-03T00:00:00Z', ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' },
    'PROJ-1@o/r#9': { at: '2026-07-04T00:00:00Z', ok: false, error: 'boom' },
    'PROJ-2@o/r#1': { at: '2026-07-05T00:00:00Z', ok: true, to: 'In Test' },
  };
  const p = pr({ state: 'merged', mergedAt: '2026-07-02T00:00:00Z', ciStatus: 'unknown', reviewState: 'approved', reviewedAt: '2026-07-02T00:00:00Z', reviewedBy: 'kevin' });
  const trail = buildSnapshot({ cards: [card({ status: 'In Test' })], prs: [p], state, config, errors: {} }).groups[0]!.items[0]!.trail!;
  expect(trail.map(e => e.text)).toEqual(['devhud moved to In Test', 'PR merged', 'kevin approved', 'PR opened']);
});

// Review of #185: your own review reads "You", and a review with no login is dropped.
test('cardTrail: your own review reads as You; a review with no login is skipped', () => {
  const p = pr({ reviews: [{ by: 'John', state: 'approved', at: '2026-07-06T00:00:00Z' }, { by: '', state: 'approved', at: '2026-07-07T00:00:00Z' }] });
  const trail = buildSnapshot({ cards: [card()], prs: [p], state: emptyState(), config, errors: {} }).groups[0]!.items[0]!.trail!;
  expect(trail.map(e => [e.text, e.actor])).toEqual([['You approved', null], ['PR opened', null]]);
});

test('cardTrail: a card with nothing to say has an empty trail', () => {
  const p = buildSnapshot({ cards: [card()], prs: [], state: emptyState(), config, errors: {} });
  expect(p.groups[0]!.items[0]!.trail).toEqual([]);
});

// #223: the last refresh that saw the linked PR open bounds which comments a
// later merge settles.
test('buildSnapshot stamps prOpenAt while the linked PR is open, and keeps it once merged', () => {
  const state = emptyState();
  buildSnapshot({ cards: [card()], prs: [pr()], state, config, errors: {}, dataAsOf: '2026-07-09T00:00:00.000Z' });
  expect(state.cards['PROJ-1']!.prOpenAt).toBe('2026-07-09T00:00:00.000Z');
  buildSnapshot({ cards: [card()], prs: [pr({ state: 'merged', mergedAt: '2026-07-10T00:00:00Z' })], state, config, errors: {}, dataAsOf: '2026-07-11T00:00:00.000Z' });
  expect(state.cards['PROJ-1']!.prOpenAt).toBe('2026-07-09T00:00:00.000Z');
});
