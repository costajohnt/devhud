import { test, expect, vi, afterEach } from 'vitest';
import { fetchReviewRequests, involvementFor, requestedAtFor, resetGithubRateLimit } from './github.ts';
import { buildQueue } from './queue.ts';
import { buildSnapshot } from './refresh.ts';
import { applyAction } from './actions.ts';
import { emptyState } from './state.ts';
import type { Config, GithubConfig, ReviewRequest } from './types.ts';

afterEach(() => { vi.unstubAllGlobals(); resetGithubRateLimit(); });

const statuses = { todo: 'To Do', inTest: 'In Test', done: 'Done' };
const config: Config = {
  jira: { projectKey: 'P', accountId: 'me', statuses },
  github: { username: 'me', org: 'o', token: 't', repos: ['a', 'x/b'] },
  port: 3010, demo: false, writeEnabled: false,
};
const rr = (o: Partial<ReviewRequest> = {}): ReviewRequest => ({
  id: 'o/a#9', repo: 'o/a', number: 9, url: 'https://gh/o/a/9', title: 'Add retries', author: 'sam',
  requestedAt: '2026-07-02T00:00:00Z', updatedAt: '2026-07-03T00:00:00Z', dismissed: false, ...o,
});

test('fetchReviewRequests sends one search per identity covering all its repos, and maps nodes', async () => {
  const queries: string[] = [];
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: { body?: string }) => {
    const { q } = JSON.parse(init!.body!).variables;
    if (q) queries.push(q);
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ data: { search: { nodes: [
      { number: 9, url: 'https://gh/o/a/9', title: 'Add retries', updatedAt: '2026-07-03T00:00:00Z', author: { login: 'sam' },
        repository: { nameWithOwner: 'o/a' }, timelineItems: { nodes: [{ createdAt: '2026-07-02T00:00:00Z', requestedReviewer: { __typename: 'User', login: 'someone-else' } }] } },
      null,
      { title: 'an Issue node, no number' },
    ] } } }) });
  }));
  const r = await fetchReviewRequests(config.github);
  expect(queries).toEqual([
    'is:pr is:open draft:false review-requested:me repo:o/a repo:x/b sort:updated-desc',
    'is:pr is:open draft:false reviewed-by:me -author:me repo:o/a repo:x/b sort:updated-desc',
    'is:pr is:open draft:false involves:me -author:me repo:o/a repo:x/b sort:updated-desc',
  ]);
  expect(r).toEqual({ requests: [rr({ requestedAt: null })], errors: [], failedRepos: [] });
});

test('fetchReviewRequests isolates a failing identity into errors', async () => {
  const cfg: GithubConfig = { ...config.github, identities: [
    { username: 'work', token: 'w', repos: ['a'] },
    { username: 'home', token: 'h', repos: ['x/b'] },
  ] };
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: { headers?: Record<string, string> }) =>
    init?.headers?.Authorization === 'Bearer w'
      ? Promise.resolve({ ok: false, status: 500, headers: { get: () => null }, text: () => Promise.resolve('boom'), json: () => Promise.resolve({}) })
      : Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ data: { search: { nodes: [] } } }) })));
  const r = await fetchReviewRequests(cfg);
  expect(r.requests).toEqual([]);
  expect(r.errors).toHaveLength(1);
  expect(r.errors[0]).toMatch(/^review requests \(work\)/);
  expect(r.failedRepos).toEqual(['o/a']);
});

test('review requests become rank 3 PR-kind entries; dismissed ones are skipped', () => {
  const q = buildQueue([], statuses, [rr(), rr({ id: 'o/a#10', number: 10, dismissed: true })]);
  expect(q).toEqual([{
    id: 'o/a#9:review_requested', source: 'github', cardKey: null, actor: 'sam', kind: 'pr', key: 'o/a#9', summary: 'Add retries', reason: 'review_requested',
    priority: 3, title: 'Review requested: o/a#9 Add retries (sam)', detail: null, url: 'https://gh/o/a/9', at: '2026-07-02T00:00:00Z',
  }]);
});

test('ack with a PR ref dismisses the request until the PR changes again', () => {
  const state = emptyState();
  state.snapshot = buildSnapshot({ cards: [], prs: [], state, config, errors: {}, reviewRequests: [rr()] });
  expect(state.snapshot.needsAttention).toHaveLength(1);

  expect(applyAction({ state, config, type: 'ack', key: 'o/a#9', reason: 'review_requested' })).toEqual({ ok: true, jiraStatus: null });
  expect(state.snapshot.needsAttention).toEqual([]);
  expect(state.prs).toEqual({ 'o/a#9': { dismissedAt: '2026-07-03T00:00:00Z' } });

  // Same PR, unchanged: stays dismissed across a refresh.
  expect(buildSnapshot({ cards: [], prs: [], state, config, errors: {}, reviewRequests: [rr()] }).needsAttention).toEqual([]);
  // A new push or comment bumps updatedAt: back on the queue.
  expect(buildSnapshot({ cards: [], prs: [], state, config, errors: {}, reviewRequests: [rr({ updatedAt: '2026-07-04T00:00:00Z' })] }).needsAttention).toHaveLength(1);
});

test('a review_requested ack needs a PR ref', () => {
  const state = emptyState();
  for (const key of ['P-1', '__proto__', 'o/a', 'o/a#', 'a/b/c#1']) {
    expect(applyAction({ state, config, type: 'ack', key, reason: 'review_requested' })).toMatchObject({ status: 400 });
  }
  expect(state.prs).toBeUndefined();
});

// Review finding: grouping by username sent one search with the first token,
// and GitHub silently drops repos that token can't see.
test('two tokens for the same username each get their own search', async () => {
  const cfg: GithubConfig = { ...config.github, identities: [
    { username: 'me', token: 'orgA', repos: ['a'] },
    { username: 'me', token: 'orgB', repos: ['x/b'] },
  ] };
  const seen: string[] = [];
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: { body?: string; headers?: Record<string, string> }) => {
    seen.push(`${init!.headers!.Authorization} ${JSON.parse(init!.body!).variables.q}`);
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ data: { search: { nodes: [] } } }) });
  }));
  await fetchReviewRequests(cfg);
  expect(seen.filter(s => s.includes('review-requested:'))).toEqual([
    'Bearer orgA is:pr is:open draft:false review-requested:me repo:o/a sort:updated-desc',
    'Bearer orgB is:pr is:open draft:false review-requested:me repo:x/b sort:updated-desc',
  ]);
  // Three searches plus one team lookup per token.
  expect(seen).toHaveLength(8);
});

// Review finding: last: 1 took the newest request to anyone, so adding a
// second reviewer reset how long this user had been waiting.
test('requestedAt is the request to this user, else a team request, else unknown', () => {
  const ev = (createdAt: string, reviewer: { __typename: string; login?: string }) => ({ createdAt, requestedReviewer: reviewer });
  const node = (...nodes: ReturnType<typeof ev>[]) => ({ timelineItems: { nodes } });
  expect(requestedAtFor(node(ev('2026-07-01T00:00:00Z', { __typename: 'User', login: 'Me' }), ev('2026-07-04T00:00:00Z', { __typename: 'User', login: 'bob' })), 'me')).toBe('2026-07-01T00:00:00Z');
  expect(requestedAtFor(node(ev('2026-07-02T00:00:00Z', { __typename: 'Team' }), ev('2026-07-04T00:00:00Z', { __typename: 'User', login: 'bob' })), 'me')).toBe('2026-07-02T00:00:00Z');
  expect(requestedAtFor(node(ev('2026-07-04T00:00:00Z', { __typename: 'User', login: 'bob' })), 'me')).toBeNull();
});

// #179: PRs the user reviewed, commented on or was mentioned in.
const T = (d: number) => `2026-07-${String(d).padStart(2, '0')}T00:00:00Z`;
const c = (login: string, d: number, body = '') => ({ createdAt: T(d), body, author: { login } });
const pr = (o: Partial<Parameters<typeof involvementFor>[0]> = {}) => ({
  number: 9, url: 'https://gh/o/a/9', title: 'Add retries', updatedAt: T(20), author: { login: 'sam' }, repository: { nameWithOwner: 'o/a' },
  reviews: { nodes: [{ submittedAt: T(5) }] },
  pushes: { nodes: [{ commit: { committedDate: T(1), author: { user: { login: 'sam' } } } }] },
  comments: { nodes: [] }, reviewThreads: { nodes: [] }, ...o,
});
const commit = (d: number, login = 'sam') => ({ commit: { committedDate: T(d), author: { user: { login } } } });
const forcePush = (d: number, login = 'sam') => ({ createdAt: T(d), actor: { login } });
const head = (d: number, login = 'sam') => ({ pushes: { nodes: [commit(d, login)] } });

test('involvementFor: new commits after the review raise until the user reviews again', () => {
  expect(involvementFor(pr(head(7)), 'me')).toEqual({ reason: 'review_new_commits', at: T(7), actor: 'sam' });
  expect(involvementFor(pr({ ...head(7), reviews: { nodes: [{ submittedAt: T(8) }] } }), 'Me')).toBeNull();
  // Commits before the review, the user's own commits, a bot's, or no review yet: nothing.
  expect(involvementFor(pr(), 'me')).toBeNull();
  expect(involvementFor(pr(head(7, 'me')), 'me')).toBeNull();
  expect(involvementFor(pr(head(7, 'renovate[bot]')), 'me')).toBeNull();
  expect(involvementFor(pr({ ...head(7), reviews: { nodes: [] } }), 'me')).toBeNull();
});

// #210: a rebase after the review keeps old commit dates; the force push dates it.
test('involvementFor: a force push after the review raises even with old commit dates', () => {
  const pushes = (...nodes: (ReturnType<typeof commit> | ReturnType<typeof forcePush> | null)[]) => ({ pushes: { nodes } });
  expect(involvementFor(pr(pushes(commit(1), commit(3), forcePush(7, 'ann'))), 'me')).toEqual({ reason: 'review_new_commits', at: T(7), actor: 'ann' });
  // Newest of the events wins, whatever their order.
  expect(involvementFor(pr(pushes(commit(8), forcePush(6))), 'me')).toEqual({ reason: 'review_new_commits', at: T(8), actor: 'sam' });
  // A force push before the review, or by the user or a bot: nothing.
  expect(involvementFor(pr(pushes(commit(1), forcePush(4))), 'me')).toBeNull();
  expect(involvementFor(pr(pushes(commit(1), forcePush(7, 'Me'))), 'me')).toBeNull();
  expect(involvementFor(pr(pushes(commit(1), forcePush(7, 'renovate[bot]'))), 'me')).toBeNull();
  // A null node or an empty timeline: nothing.
  expect(involvementFor(pr(pushes(null)), 'me')).toBeNull();
  expect(involvementFor(pr({ pushes: null }), 'me')).toBeNull();
});

// #210 fix: a plain commit pushed after the review (by timeline position) but
// with committedDate before the review must still raise.
test('involvementFor: a commit with committedDate before the review raises when pushed after (timeline position)', () => {
  const reviewEvent = (d: number, login = 'me') => ({ submittedAt: T(d), author: { login } });
  const pushes = (...nodes: (ReturnType<typeof commit> | ReturnType<typeof forcePush> | ReturnType<typeof reviewEvent> | null)[]) => ({ pushes: { nodes } });
  // Review appears first in the timeline, then the commit with old date — it was pushed after the review.
  expect(involvementFor(pr(pushes(reviewEvent(5), commit(1))), 'me')).toEqual({ reason: 'review_new_commits', at: T(1), actor: 'sam' });
  // Commit appears before the review in the timeline — not new.
  expect(involvementFor(pr(pushes(commit(1), reviewEvent(5))), 'me')).toBeNull();
  // The user reviewed again after the commit — not new.
  expect(involvementFor(pr(pushes(reviewEvent(5), commit(1), reviewEvent(8))), 'me')).toBeNull();
  // Another reviewer's review event does not count as the user's review.
  expect(involvementFor(pr(pushes(reviewEvent(5, 'ann'), commit(1))), 'me')).toBeNull();
});

test('involvementFor: a reply to the user raises until they review or comment again', () => {
  const thread = (...cs: ReturnType<typeof c>[]) => ({ reviewThreads: { nodes: [{ comments: { nodes: cs } }] } });
  // Inline thread: oldest reply after the user's comment, with who wrote it.
  expect(involvementFor(pr(thread(c('me', 5), c('sam', 6), c('ann', 7))), 'me')).toEqual({ reason: 'review_reply', at: T(6), actor: 'sam' });
  // The user answered: cleared.
  expect(involvementFor(pr(thread(c('me', 5), c('sam', 6), c('me', 7))), 'me')).toBeNull();
  // A thread the user never wrote in, and bots, do not count.
  expect(involvementFor(pr(thread(c('ann', 5), c('sam', 6))), 'me')).toBeNull();
  expect(involvementFor(pr(thread(c('me', 5), c('ci[bot]', 6))), 'me')).toBeNull();
  // ...unless a comment there mentions the user (#214): only that comment counts, and not before their review.
  const noReview = { reviews: { nodes: [] } };
  expect(involvementFor(pr({ ...thread(c('ann', 5), c('sam', 6, 'cc @me'), c('ann', 7)), ...noReview }), 'me')).toEqual({ reason: 'review_reply', at: T(6), actor: 'sam' });
  expect(involvementFor(pr({ ...thread(c('ann', 5), c('sam', 6, 'cc @meg')), ...noReview }), 'me')).toBeNull();
  expect(involvementFor(pr({ ...thread(c('ci[bot]', 6, '@me')), ...noReview }), 'me')).toBeNull();
  expect(involvementFor(pr(thread(c('sam', 4, '@me'))), 'me')).toBeNull();
  // Conversation: a mention raises (not a longer login), as does any comment after one of theirs.
  const convo = (...cs: ReturnType<typeof c>[]) => ({ comments: { nodes: cs }, reviews: { nodes: [] } });
  expect(involvementFor(pr(convo(c('sam', 6, 'ping @me please'))), 'me')).toEqual({ reason: 'review_reply', at: T(6), actor: 'sam' });
  expect(involvementFor(pr(convo(c('sam', 6, 'ping @me-too'), c('sam', 7, '@meg'))), 'me')).toBeNull();
  expect(involvementFor(pr(convo(c('me', 5, 'lgtm?'), c('sam', 6, 'yes'))), 'me')).toEqual({ reason: 'review_reply', at: T(6), actor: 'sam' });
  // A mention older than the user's latest review is already answered.
  expect(involvementFor(pr({ comments: { nodes: [c('sam', 4, '@me')] } }), 'me')).toBeNull();
});

test('involvementFor: replies and head commits by ignoreAuthors raise nothing (#209)', () => {
  const thread = (...cs: ReturnType<typeof c>[]) => ({ reviewThreads: { nodes: [{ comments: { nodes: cs } }] } });
  expect(involvementFor(pr(head(7, 'Rovo')), 'me', ['rovo'])).toBeNull();
  expect(involvementFor(pr(thread(c('me', 5), c('rovo', 6))), 'me', ['Rovo'])).toBeNull();
  // A later human reply still raises past the ignored one.
  expect(involvementFor(pr(thread(c('me', 5), c('Rovo', 6), c('ann', 7))), 'me', ['Rovo'])).toEqual({ reason: 'review_reply', at: T(7), actor: 'ann' });
  expect(involvementFor(pr(head(7)), 'me', ['Rovo'])).toEqual({ reason: 'review_new_commits', at: T(7), actor: 'sam' });
});

test('fetchReviewRequests adds involved PRs once, a request winning over a follow-up', async () => {
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: { body?: string }) => {
    const { q, login } = JSON.parse(init!.body!).variables;
    expect(login).toBe('me');
    const nodes = q.includes('review-requested:') ? [pr({ number: 1, ...head(7) })]
      : q.includes('reviewed-by:') ? [pr({ number: 1, ...head(7) }), pr({ number: 2, ...head(7) }), pr({ number: 3 })]
      : [pr({ number: 2, ...head(7) }), pr({ number: 4, comments: { nodes: [c('ann', 9, 'cc @me')] } })];
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ data: { search: { nodes } } }) });
  }));
  const r = await fetchReviewRequests({ ...config.github, repos: ['a'] });
  expect(r.requests.map(x => [x.number, x.reason, x.actor, x.at])).toEqual([
    [1, undefined, undefined, undefined],
    [2, 'review_new_commits', 'sam', T(7)],
    [4, 'review_reply', 'ann', T(9)],
  ]);
});

test('involvementFor: an @org/team mention of one of the user\'s teams counts like a direct mention (#213)', () => {
  const convo = (...cs: ReturnType<typeof c>[]) => ({ comments: { nodes: cs }, reviews: { nodes: [] } });
  expect(involvementFor(pr(convo(c('sam', 6, 'cc @acme/Platform please'))), 'me', [], ['acme/platform'])).toEqual({ reason: 'review_reply', at: T(6), actor: 'sam' });
  // Another team, a longer slug, or no teams known: nothing.
  expect(involvementFor(pr(convo(c('sam', 6, 'cc @acme/web'))), 'me', [], ['acme/platform'])).toBeNull();
  expect(involvementFor(pr(convo(c('sam', 6, 'cc @acme/platform-infra'))), 'me', [], ['acme/platform'])).toBeNull();
  expect(involvementFor(pr(convo(c('sam', 6, 'cc @acme/platform'))), 'me')).toBeNull();
});

test('fetchReviewRequests looks teams up once per identity and counts their mentions (#213)', async () => {
  let teamLookups = 0;
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: { body?: string }) => {
    const { q } = JSON.parse(init!.body!).variables;
    const data = !q
      ? (teamLookups++, { viewer: { organizations: { nodes: [{ login: 'acme', teams: { nodes: [{ slug: 'platform' }, null] } }, null] } } })
      : { search: { nodes: q.includes('involves:') ? [pr({ number: 5, comments: { nodes: [c('ann', 9, 'cc @acme/platform')] } })] : [] } };
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ data }) });
  }));
  const r = await fetchReviewRequests({ ...config.github, repos: ['a'] });
  expect(teamLookups).toBe(1);
  expect(r.requests.map(x => [x.number, x.reason, x.actor])).toEqual([[5, 'review_reply', 'ann']]);
});

test('fetchReviewRequests still runs when the team lookup fails (no read:org)', async () => {
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: { body?: string }) => {
    const { q } = JSON.parse(init!.body!).variables;
    const body = !q ? { errors: [{ message: 'Resource not accessible by integration' }] }
      : { data: { search: { nodes: q.includes('involves:') ? [pr({ number: 5, comments: { nodes: [c('ann', 9, 'cc @me')] } })] : [] } } };
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve(body) });
  }));
  const r = await fetchReviewRequests({ ...config.github, repos: ['a'] });
  expect(r.errors).toEqual([]);
  expect(r.requests.map(x => [x.number, x.reason])).toEqual([[5, 'review_reply']]);
});

test('fetchReviewRequests drops follow-ups on PRs by ignoreAuthors, keeping explicit requests (#204)', async () => {
  const rovo = { author: { login: 'rovo-dev' } };
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: { body?: string }) => {
    const { q } = JSON.parse(init!.body!).variables;
    const nodes = q.includes('review-requested:') ? [pr({ number: 1, ...rovo })]
      : q.includes('reviewed-by:') ? [pr({ number: 2, ...rovo, ...head(7) }), pr({ number: 3, ...head(7) })]
      : [pr({ number: 4, ...rovo, comments: { nodes: [c('ann', 9, 'cc @me')] } })];
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ data: { search: { nodes } } }) });
  }));
  const r = await fetchReviewRequests({ ...config.github, repos: ['a'] }, ['Rovo']);
  expect(r.requests.map(x => [x.number, x.reason])).toEqual([[1, undefined], [3, 'review_new_commits']]);
});

test('follow-ups become rank 3 PR entries titled by reason, and ack by PR ref until the PR changes', () => {
  const q = buildQueue([], statuses, [
    rr({ id: 'o/a#2', number: 2, reason: 'review_new_commits', actor: 'sam', at: T(7) }),
    rr({ id: 'o/a#4', number: 4, reason: 'review_reply', actor: 'ann', at: T(1) }),
  ]);
  expect(q.map(e => [e.id, e.priority, e.actor, e.at, e.title])).toEqual([
    ['o/a#4:review_reply', 3, 'ann', T(1), 'Reply to your comment: o/a#4 Add retries (ann)'],
    ['o/a#2:review_new_commits', 3, 'sam', T(7), 'New commits since your review: o/a#2 Add retries (sam)'],
  ]);

  const state = emptyState();
  const reply = rr({ reason: 'review_reply', actor: 'ann', at: T(1) });
  state.snapshot = buildSnapshot({ cards: [], prs: [], state, config, errors: {}, reviewRequests: [reply] });
  expect(applyAction({ state, config, type: 'ack', key: 'o/a#9', reason: 'review_reply' })).toEqual({ ok: true, jiraStatus: null });
  expect(state.snapshot.needsAttention).toEqual([]);
  expect(buildSnapshot({ cards: [], prs: [], state, config, errors: {}, reviewRequests: [reply] }).needsAttention).toEqual([]);
  expect(buildSnapshot({ cards: [], prs: [], state, config, errors: {}, reviewRequests: [{ ...reply, updatedAt: T(30) }] }).needsAttention).toHaveLength(1);
  expect(applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'review_new_commits' })).toMatchObject({ status: 400 });
});
