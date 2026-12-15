import { test, expect } from 'vitest';
import { ATTENTION_SOURCES, buildQueue } from './queue.ts';
import type { AttentionSource } from './queue.ts';
import { applyAction } from './actions.ts';
import { classifyCard, statusGroups } from './classify.ts';
import { emptyState, emptySnapshot, cardState } from './state.ts';
import type { Card, Config, Item, JiraStatuses, Pr, PrRef } from './types.ts';

const statuses: JiraStatuses = { todo: 'To Do', inTest: 'In Test', done: 'Done' };
const config: Config = {
  jira: { projectKey: 'P', accountId: 'me', statuses },
  github: { username: 'u', org: 'o', token: '', repos: [] },
  port: 3010, demo: false, writeEnabled: false,
};
const prRef = (o: Partial<PrRef> = {}): PrRef => ({ repo: 'o/r', number: 7, url: 'https://gh/pr/7', branch: 'b', state: 'open', ciStatus: 'passing', reviewState: 'none', ...o });
const item = (o: Partial<Item> = {}): Item => ({
  key: 'P-1', summary: 'S', jiraStatus: 'In Progress', jiraUrl: 'https://jira/P-1',
  attention: [], newComments: [], comments: [], pr: prRef(), createdAt: null, updatedAt: '2026-07-05T00:00:00Z',
  daysSinceActivity: 0, ...o,
});
const groups = (...items: Item[]) => statusGroups(items);

test('one entry per reason, ranked by the rule table then longest waiting', () => {
  const q = buildQueue(groups(
    item({ key: 'P-1', attention: ['ready_to_merge'], updatedAt: '2026-07-01T00:00:00Z' }),
    item({ key: 'P-2', attention: ['new_pr_comments'], newComments: [
      { source: 'github', author: 'bob', body: 'newest', createdAt: '2026-07-04T00:00:00Z' },
      { source: 'github', author: 'amy', body: 'oldest', createdAt: '2026-07-02T00:00:00Z' },
    ] }),
    item({ key: 'P-3', attention: ['ci_failing'], pr: prRef({ ciStatus: 'failing', ciNewFailures: ['lint'] }) }),
    item({ key: 'P-4', attention: ['merged_not_in_test'], updatedAt: '2026-07-03T00:00:00Z' }),
  ), statuses);
  expect(q.map(e => e.id)).toEqual(['P-3:ci_failing', 'P-2:new_pr_comments', 'P-1:ready_to_merge', 'P-4:merged_not_in_test']);
  expect(q.map(e => e.priority)).toEqual([2, 3, 4, 6]);
  const comments = q[1]!;
  expect(comments.title).toBe('2 new PR comments from bob, amy');
  expect(comments.detail).toBe('newest');
  expect(comments.at).toBe('2026-07-02T00:00:00Z');
  expect(comments.url).toBe('https://gh/pr/7');
  expect(q[0]!.detail).toBe('lint');
  expect(q[3]!.title).toBe('PR merged, move P-4 to In Test');
});

// #178: entries carry source, actor and an optional cardKey, and a new source
// plugs in through AttentionSource without the tracker sources changing.
test('entries name their source, actor and card; a plugged-in card-less source ranks alongside', () => {
  const ev = { id: '10', at: '2026-07-02T00:00:00Z', actor: 'Kevin' };
  const extra: AttentionSource = {
    name: 'calendar',
    entries: () => [{ id: 'cal:1:meeting', source: 'calendar', cardKey: null, actor: 'Pat', kind: 'pr', key: 'cal:1', summary: 'Standup',
      reason: 'meeting', priority: 1, title: 'Standup in 5 minutes', detail: null, url: 'https://cal/1', at: null }],
  };
  const q = buildQueue(groups(item({ key: 'P-3', attention: ['qa_rejected'], events: { qa_rejected: ev } })), statuses, [], [], undefined, undefined, [...ATTENTION_SOURCES, extra]);
  expect(q.map(e => [e.id, e.source, e.cardKey, e.actor])).toEqual([
    ['P-3:qa_rejected', 'jira', 'P-3', 'Kevin'],
    ['cal:1:meeting', 'calendar', null, 'Pat'],
  ]);
});

// The rank comes from the table alone (#173); QA waiting is said in the title.
test('a Jira comment on an In Test card says QA is waiting, at the comment rank', () => {
  const c = { source: 'jira' as const, author: 'qa', body: 'fails on staging', createdAt: '2026-07-02T00:00:00Z' };
  const [qa] = buildQueue(groups(item({ jiraStatus: 'In Test', attention: ['new_jira_comments'], newComments: [c] })), statuses);
  expect(qa).toMatchObject({ priority: 3, url: 'https://jira/P-1', title: '1 new Jira comment from qa (QA waiting)' });
});

test('status events name who moved the card; QA rejection outranks everything but changes requested', () => {
  const ev = { id: '10', at: '2026-07-02T00:00:00Z', actor: 'Kevin' };
  const q = buildQueue(groups(
    item({ key: 'P-1', attention: ['status_changed'], events: { status_changed: ev }, jiraStatus: 'Code Review' }),
    item({ key: 'P-2', attention: ['ci_failing'], pr: prRef({ ciStatus: 'failing' }) }),
    item({ key: 'P-3', jiraUrl: 'https://jira/P-3', attention: ['qa_rejected'], events: { qa_rejected: ev } }),
  ), statuses);
  expect(q.map(e => [e.id, e.priority, e.title, e.url, e.eventId])).toEqual([
    ['P-3:qa_rejected', 1, 'P-3 sent back to In Progress by Kevin', 'https://jira/P-3', '10'],
    ['P-2:ci_failing', 2, 'CI failing on o/r#7', 'https://gh/pr/7', undefined],
    ['P-1:status_changed', 5, 'P-1 moved to Code Review by Kevin', 'https://jira/P-1', '10'],
  ]);
});

test('classify adds changes_requested and ready_to_merge, but not ready_to_merge on red CI or a draft', () => {
  const card: Card = { key: 'P-1', status: 'In Progress', myAccountId: 'me', comments: [], summary: '', description: '', url: '', createdAt: null, updatedAt: null };
  const pr = (o: Partial<Pr>): Pr => ({ state: 'open', ciStatus: 'passing', reviewState: 'none', comments: [], repo: 'o/r', number: 1, url: '', title: '', body: '', branch: '', createdAt: '', updatedAt: '', mergedAt: null, closedAt: null, ...o });
  const run = (p: Pr) => classifyCard({ card, pr: p, cs: { lastSeenPr: null, lastSeenJira: null }, statuses, username: 'u' });
  expect(run(pr({ reviewState: 'changes_requested' })).attention).toContain('changes_requested');
  const approved = run(pr({ reviewState: 'approved' }));
  expect(approved.attention).toContain('ready_to_merge');
  expect(run(pr({ reviewState: 'approved', ciStatus: 'failing' })).attention).not.toContain('ready_to_merge');
  expect(run(pr({ reviewState: 'approved', isDraft: true })).attention).not.toContain('ready_to_merge');
  expect(run(pr({ reviewState: 'approved', state: 'merged' })).attention).not.toContain('ready_to_merge');
});

function stateWith(...items: Item[]) {
  const state = emptyState();
  state.snapshot = { ...emptySnapshot(), updatedAt: '2026-07-10T00:00:00Z', groups: groups(...items) };
  return state;
}

test('per-reason ack dismisses one entry, keeps the others, and rebuilds the queue', () => {
  const state = stateWith(item({
    attention: ['ci_failing', 'new_pr_comments', 'new_jira_comments'],
    newComments: [
      { source: 'github', author: 'a', body: 'x', createdAt: '2026-07-02T00:00:00Z' },
      { source: 'jira', author: 'b', body: 'y', createdAt: '2026-07-02T00:00:00Z' },
    ],
  }));
  expect(applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'new_pr_comments' })).toEqual({ ok: true, jiraStatus: 'In Progress' });
  const it = state.snapshot!.groups[0]!.items[0]!;
  expect(it.attention).toEqual(['ci_failing', 'new_jira_comments']);
  expect(it.newComments.map(c => c.source)).toEqual(['jira']);
  const cs = cardState(state, 'P-1');
  expect(cs.lastSeenPr).toBe('2026-07-10T00:00:00Z');
  expect(cs.lastSeenJira).toBeNull();
  expect(state.snapshot!.needsAttention.map(e => e.reason)).toEqual(['ci_failing', 'new_jira_comments']);

  expect(applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'ci_failing' })).toEqual({ ok: true, jiraStatus: 'In Progress' });
  expect(cs.acks).toEqual({ ci_failing: { id: '', at: expect.any(String) } });
  expect(state.snapshot!.needsAttention.map(e => e.reason)).toEqual(['new_jira_comments']);
});

test('per-reason ack rejects unknown reasons', () => {
  const state = stateWith(item({ attention: ['ready_to_merge'] }));
  expect(applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'bogus' })).toMatchObject({ status: 400 });
});

test('a full ack also rebuilds the queue', () => {
  const state = stateWith(item({ attention: ['ready_to_merge'], pr: prRef({ reviewState: 'approved' }) }));
  state.snapshot!.needsAttention = buildQueue(state.snapshot!.groups, statuses);
  expect(state.snapshot!.needsAttention).toHaveLength(1);
  applyAction({ state, config, type: 'ack', key: 'P-1' });
  expect(state.snapshot!.needsAttention).toEqual([]);
});

test('same rank and age: table order breaks the tie (PR comments before Jira comments)', () => {
  const c = (source: 'github' | 'jira') => ({ source, author: 'a', body: 'x', createdAt: '2026-07-02T00:00:00Z' });
  const q = buildQueue(groups(item({ attention: ['new_jira_comments', 'new_pr_comments'], newComments: [c('jira'), c('github')] })), statuses);
  expect(q.map(e => e.reason)).toEqual(['new_pr_comments', 'new_jira_comments']);
});

// Review finding: acking a reason the card does not show (or a card off the
// board) used to record it in ackedReasons, pre-muting the next real one.
test('per-reason ack of an absent reason or off-board card records nothing', () => {
  const state = stateWith(item({ attention: ['new_pr_comments'], newComments: [{ source: 'github', author: 'a', body: 'x', createdAt: '2026-07-02T00:00:00Z' }] }));
  expect(applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'ci_failing' })).toEqual({ ok: true, jiraStatus: 'In Progress', applied: false });
  expect(applyAction({ state, config, type: 'ack', key: 'P-9', reason: 'ci_failing' })).toEqual({ ok: true, jiraStatus: null, applied: false });
  expect(cardState(state, 'P-1').acks ?? null).toBeNull();
  expect(cardState(state, 'P-9').acks ?? null).toBeNull();
  expect(cardState(state, 'P-1').lastSeenPr).toBeNull();
});

test('ready_to_merge waits for passing CI', () => {
  const card: Card = { key: 'P-1', status: 'In Progress', myAccountId: 'me', comments: [], summary: '', description: '', url: '', createdAt: null, updatedAt: null };
  const pr = (o: Partial<Pr>): Pr => ({ state: 'open', ciStatus: 'passing', reviewState: 'approved', comments: [], repo: 'o/r', number: 1, url: '', title: '', body: '', branch: '', createdAt: '', updatedAt: '', mergedAt: null, closedAt: null, ...o });
  const run = (p: Pr) => classifyCard({ card, pr: p, cs: { lastSeenPr: null, lastSeenJira: null }, statuses, username: 'u' }).attention;
  expect(run(pr({ ciStatus: 'pending' }))).not.toContain('ready_to_merge');
  expect(run(pr({ ciStatus: 'failing', ciNewFailures: [] }))).not.toContain('ready_to_merge');
  expect(run(pr({ ciStatus: 'unknown' }))).not.toContain('ready_to_merge');
});

// #171: Blocked and To Do cards ride in the groups with no attention, so the
// queue is the same whatever groups the board shows.
test('the queue is fed from every group and ignores group order', () => {
  const a = item({ key: 'P-1', jiraStatus: 'Code Review', attention: ['ready_to_merge'], pr: prRef({ reviewState: 'approved' }) });
  const b = item({ key: 'P-2', jiraStatus: 'Blocked', attention: [] });
  const c = item({ key: 'P-3', jiraStatus: 'In Progress', attention: ['merged_not_in_test'] });
  const one = buildQueue(statusGroups([a, b, c], ['Code Review', 'Blocked', 'In Progress']), statuses);
  const two = buildQueue(statusGroups([c, b, a], ['In Progress', 'Blocked', 'Code Review']), statuses);
  expect(one.map(e => e.id)).toEqual(['P-1:ready_to_merge', 'P-3:merged_not_in_test']);
  expect(two).toEqual(one);
});
