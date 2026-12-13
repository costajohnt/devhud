import { test, expect, vi, afterEach } from 'vitest';
import { refresh } from './refresh.ts';
import { githubStats } from './github.ts';
import { emptyState } from './state.ts';
import type { Config, Card } from './types.ts';

// #72: GitHub request budget per refresh, measured at the fetch boundary with
// the real github.ts underneath. Before this change a refresh over three
// repos with 50 PRs each cost 1 search + 50 detail requests per repo, plus
// 4 requests per linked PR, every tick — whether or not anything changed.

vi.mock('./jira.ts', () => ({
  fetchJiraCards: vi.fn(() => Promise.resolve([])),
  fetchStatusChanges: vi.fn(() => Promise.resolve([])),
  doneWatermark: vi.fn(() => undefined),
}));

afterEach(() => vi.unstubAllGlobals());

const REPOS = ['alpha', 'beta', 'gamma'];
const PRS_PER_REPO = 50;
const LINKED_PER_REPO = 2;
// Open PRs no card links to: enriched too, since they feed the TODO queue.
// Every other PR in the author's window is closed or merged.
const OPEN_UNLINKED_PER_REPO = 2;

const config: Config = {
  jira: { projectKey: 'PROJ', accountId: 'me', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done', canceled: 'Canceled' } },
  github: { username: 'me', org: 'example-org', token: 't', repos: REPOS },
  port: 3010, demo: false, writeEnabled: false,
};

// Card PROJ-<r><n> links to PR n of repo r via the branch name.
const cardKey = (repoIdx: number, n: number) => `PROJ-${repoIdx + 1}${n}`;
const cards: Card[] = REPOS.flatMap((_, r) => Array.from({ length: LINKED_PER_REPO }, (_, i) => ({
  key: cardKey(r, i + 1), summary: 'S', status: 'In Progress', description: '',
  url: `https://jira.example/browse/${cardKey(r, i + 1)}`, createdAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-01T00:00:00Z',
  myAccountId: 'me', comments: [],
})));

// A fake GitHub whose PR updatedAt values can be bumped between refreshes.
function fakeGithub() {
  const updatedAt = new Map<string, string>();
  const key = (repo: string, n: number) => `${repo}#${n}`;
  const node = (repoIdx: number, n: number) => ({
    number: n, url: `https://github.example/${REPOS[repoIdx]}/pull/${n}`, title: 'T', body: '',
    headRefName: n <= LINKED_PER_REPO ? `${cardKey(repoIdx, n)}-feature` : `unrelated-${n}`,
    state: n % 5 === 0 ? 'MERGED' : n <= LINKED_PER_REPO + OPEN_UNLINKED_PER_REPO ? 'OPEN' : 'CLOSED', isDraft: false,
    createdAt: '2026-06-01T00:00:00Z', updatedAt: updatedAt.get(key(REPOS[repoIdx]!, n)) ?? '2026-07-01T00:00:00Z',
    mergedAt: n % 5 === 0 ? '2026-07-01T00:00:00Z' : null, closedAt: n % 5 !== 0 && n > LINKED_PER_REPO + OPEN_UNLINKED_PER_REPO ? '2026-07-01T00:00:00Z' : null,
    labels: { nodes: [] }, reviewRequests: { totalCount: 0 },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  });
  const calls: string[] = [];
  const fetchMock = vi.fn((url: string | URL, init?: { body?: string }) => {
    const u = String(url);
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve(body) });
    if (u.endsWith('/graphql')) {
      const q = String((JSON.parse(init?.body ?? '{}') as { variables?: { q?: string } }).variables?.q ?? '');
      if (/review-requested:|reviewed-by:|involves:/.test(q)) {
        calls.push('graphql review-requests');
        return ok({ data: { search: { nodes: [] } } });
      }
      const repo = q.match(/repo:example-org\/(\S+)/)?.[1] ?? '';
      calls.push(`graphql ${repo}`);
      const repoIdx = REPOS.indexOf(repo);
      const nodes = repoIdx < 0 ? [] : Array.from({ length: PRS_PER_REPO }, (_, i) => node(repoIdx, i + 1));
      return ok({ data: { search: { nodes } } });
    }
    calls.push(u.replace('https://api.github.com', ''));
    if (u.includes('/reviews')) return ok([{ state: 'APPROVED', user: { login: 'rev' }, submitted_at: '2026-07-01T00:00:00Z', body: 'ok' }]);
    return ok([]);
  });
  return {
    fetchMock, calls,
    touch: (repo: string, n: number, at: string) => updatedAt.set(key(repo, n), at),
  };
}

const LINKED = REPOS.length * LINKED_PER_REPO;
// One PR search per repo plus three review searches per identity
// (requested, reviewed-by, involves: #179) and its team lookup (#213).
const SEARCHES = REPOS.length + 4;
// PRs whose comments/reviews are fetched: linked plus open card-less.
const ENRICHED = REPOS.length * (LINKED_PER_REPO + OPEN_UNLINKED_PER_REPO);

test('cold, warm, and one-changed-PR refreshes stay inside their request bounds', async () => {
  const gh = fakeGithub();
  vi.stubGlobal('fetch', gh.fetchMock);
  const { fetchJiraCards } = await import('./jira.ts');
  vi.mocked(fetchJiraCards).mockResolvedValue(cards);
  const state = emptyState();

  // Cold: one GraphQL search per repo, then comments + review comments +
  // reviews for each linked PR. No per-PR detail request for the 150 search
  // hits, and no check-runs request (CI rides on the search).
  await refresh({ config, state, quiet: true });
  const cold = githubStats();
  expect(cold.requests).toBe(SEARCHES + 3 * ENRICHED);
  expect(cold.byFamily).toEqual({ graphql: SEARCHES, issue_comments: ENRICHED, review_comments: ENRICHED, reviews: ENRICHED });
  expect(gh.calls.filter(c => c.includes('/pulls/') && !c.includes('/comments') && !c.includes('/reviews'))).toEqual([]);
  expect(gh.calls.some(c => c.includes('check-runs'))).toBe(false);
  const board = state.snapshot!.groups.flatMap(g => g.items);
  expect(board).toHaveLength(LINKED);
  expect(board.every(i => i.pr?.ciStatus === 'passing' && i.pr.reviewState === 'approved')).toBe(true);
  expect(board.every(i => i.comments.length === 1)).toBe(true);

  // Warm, nothing changed: one request per repo, independent of the 150 PRs
  // and of the 6 linked ones. Enrichment is reused from state.lastPrs.
  gh.calls.length = 0;
  await refresh({ config, state, quiet: true });
  const warm = githubStats();
  expect(warm.requests).toBe(SEARCHES);
  expect(warm.byFamily).toEqual({ graphql: SEARCHES });
  const warmBoard = state.snapshot!.groups.flatMap(g => g.items);
  expect(warmBoard.every(i => i.pr?.reviewState === 'approved' && i.comments.length === 1)).toBe(true);

  // One linked PR changed (a new comment bumps updated_at): that PR alone is
  // re-enriched, so the refresh costs one request per repo plus three.
  gh.touch('beta', 1, '2026-07-02T00:00:00Z');
  gh.calls.length = 0;
  await refresh({ config, state, quiet: true });
  const changed = githubStats();
  expect(changed.requests).toBe(SEARCHES + 3);
  expect(gh.calls.filter(c => c.startsWith('/repos/'))).toEqual([
    '/repos/example-org/beta/issues/1/comments?per_page=100',
    '/repos/example-org/beta/pulls/1/comments?per_page=100&sort=created&direction=desc',
    '/repos/example-org/beta/pulls/1/reviews?per_page=100',
  ]);

  // A closed card-less PR changing costs nothing beyond discovery.
  gh.touch('gamma', 40, '2026-07-02T00:00:00Z');
  await refresh({ config, state, quiet: true });
  expect(githubStats().requests).toBe(SEARCHES);

  // An open card-less PR changing is re-enriched: it feeds the TODO queue.
  gh.touch('gamma', 3, '2026-07-02T00:00:00Z');
  await refresh({ config, state, quiet: true });
  expect(githubStats().requests).toBe(SEARCHES + 3);
});

test('a PR that becomes linked after being seen unlinked is enriched, not served an empty comment list', async () => {
  const gh = fakeGithub();
  vi.stubGlobal('fetch', gh.fetchMock);
  const { fetchJiraCards } = await import('./jira.ts');
  // First refresh: no cards, so every PR is discovered but none is linked.
  vi.mocked(fetchJiraCards).mockResolvedValueOnce([]);
  const state = emptyState();
  await refresh({ config, state, quiet: true });
  // Open card-less PRs are enriched for the queue, so they arrive with data.
  expect(githubStats().requests).toBe(SEARCHES + 3 * ENRICHED);
  // Second refresh: the cards arrive and link to PRs that were already
  // enriched while card-less and are unchanged: reused, not refetched, and
  // still not served an empty comment list.
  vi.mocked(fetchJiraCards).mockResolvedValueOnce(cards);
  await refresh({ config, state, quiet: true });
  expect(githubStats().requests).toBe(SEARCHES);
  expect(state.snapshot!.groups.flatMap(g => g.items).every(i => i.comments.length === 1)).toBe(true);
});

test('a refresh logs its GitHub request count and endpoint breakdown', async () => {
  const gh = fakeGithub();
  vi.stubGlobal('fetch', gh.fetchMock);
  const { fetchJiraCards } = await import('./jira.ts');
  vi.mocked(fetchJiraCards).mockResolvedValueOnce(cards);
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(String(args[0])); });
  try {
    await refresh({ config, state: emptyState() });
  } finally {
    log.mockRestore();
  }
  const line = lines.find(l => l.includes('github ') && l.includes('requests'));
  expect(line).toContain(`${SEARCHES + 3 * ENRICHED} requests`);
  expect(line).toContain(`graphql ${SEARCHES}`);
  expect(line).toContain(`reviews ${ENRICHED}`);
  expect(line).toContain('0 PRs reused unchanged');
});
