import { test, expect, vi, afterEach } from 'vitest';
import { buildAdfDoc, findTransition, checkWriteGate, performWrite, transitionCard, commentCard, commentPr, autoTransitionMergedCards, autoTransitionStartedCards, autoTransitionCards, getIssueStatus, recordPostedComment, POSTED_COMMENT_IDS_MAX, type LiveStatus, updateIssue, appendToAdf, fixVersionFor, qaBlock, planReadiness, QA_BLOCK_MAX, DESCRIPTION_MAX } from './writeback.ts';
import { classifyCard, failureKind, hasQaInstructions } from './classify.ts';
import { adfToText } from './jira.ts';
import { emptyState, emptySnapshot } from './state.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Ack, AutoTransitionConfig, AutoTransitionRecord, Card, CardState, Config, JiraConfig, GithubConfig, State, Item, Pr, PrRef } from './types.ts';

afterEach(() => vi.unstubAllGlobals());

// performWrite re-reads config from disk on every write and now fails
// CLOSED if that re-read throws (see the fail-closed test below) — so tests
// that aren't specifically exercising the disk re-read itself stub
// loadConfigFn to hand back the in-memory config directly, sidestepping the
// filesystem (and any real config.json that might happen to sit in the
// repo root) entirely.
const NO_CONFIG = '/nonexistent/writeback-test-config.json';
const stubLoadConfig = (cfg: unknown) => () => cfg as Config;

// performWrite's return type is a discriminated union; these tests probe
// every branch (success, demo stub, and every error shape), so assertions
// go through this loose shape rather than narrowing at each call site.
interface LooseWrite {
  ok?: boolean;
  demo?: boolean;
  message?: string;
  error?: string;
  status?: number;
  refreshError?: string;
  transitionedTo?: string;
}

test('buildAdfDoc wraps plain text in a minimal single-paragraph ADF doc', () => {
  expect(buildAdfDoc('hello world')).toEqual({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello world' }] }],
  });
});

test('buildAdfDoc splits blank-line-separated text into multiple paragraph nodes', () => {
  const doc = buildAdfDoc('First paragraph.\n\nSecond paragraph.');
  expect(doc.content).toEqual([
    { type: 'paragraph', content: [{ type: 'text', text: 'First paragraph.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Second paragraph.' }] },
  ]);
});

test('buildAdfDoc turns a single newline into a hardBreak within one paragraph', () => {
  const doc = buildAdfDoc('Line one.\nLine two.');
  expect(doc.content).toEqual([
    { type: 'paragraph', content: [
      { type: 'text', text: 'Line one.' },
      { type: 'hardBreak' },
      { type: 'text', text: 'Line two.' },
    ] },
  ]);
});

test('buildAdfDoc normalizes \\r\\n (Windows line endings) the same as \\n — no stray \\r in any text node', () => {
  const doc = buildAdfDoc('Line one.\r\nLine two.\r\n\r\nSecond paragraph.');
  expect(doc.content).toEqual([
    { type: 'paragraph', content: [
      { type: 'text', text: 'Line one.' },
      { type: 'hardBreak' },
      { type: 'text', text: 'Line two.' },
    ] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Second paragraph.' }] },
  ]);
  const textNodes = doc.content.flatMap(p => p.content).filter(n => n.type === 'text');
  for (const node of textNodes) {
    expect(node.text).not.toContain('\r');
  }
});

test('buildAdfDoc: no text node in the output ever contains a literal newline', () => {
  const doc = buildAdfDoc('a\nb\n\nc\nd\n\n\ne');
  const textNodes = doc.content.flatMap(p => p.content).filter(n => n.type === 'text');
  expect(textNodes.length).toBeGreaterThan(0);
  for (const node of textNodes) {
    expect(node.text).not.toContain('\n');
  }
});

test('buildAdfDoc collapses 3+ consecutive newlines to a single paragraph break (no empty paragraphs)', () => {
  const doc = buildAdfDoc('a\n\n\nb');
  expect(doc.content).toEqual([
    { type: 'paragraph', content: [{ type: 'text', text: 'a' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'b' }] },
  ]);
});

test('findTransition matches to.name case-insensitively', () => {
  const transitions = [
    { id: '11', to: { name: 'In Progress' } },
    { id: '31', to: { name: 'Done' } },
  ];
  expect(findTransition(transitions, 'done')).toEqual({ id: '31', to: { name: 'Done' } });
  expect(findTransition(transitions, 'DONE')).toEqual({ id: '31', to: { name: 'Done' } });
});

test('findTransition throws and lists available names when there is no match', () => {
  const transitions = [{ id: '11', to: { name: 'In Progress' } }, { id: '21', to: { name: 'In Review' } }];
  expect(() => findTransition(transitions, 'Done')).toThrow(/no transition to "Done"/);
  expect(() => findTransition(transitions, 'Done')).toThrow(/In Progress, In Review/);
});

test('findTransition lists "(none)" when there are no transitions at all', () => {
  expect(() => findTransition([], 'Done')).toThrow(/\(none\)/);
});

test('checkWriteGate: demo mode always blocks with a demo-shaped (non-error) refusal', () => {
  expect(checkWriteGate({ demo: true, writeEnabled: true })).toEqual({
    blocked: true, demo: true, message: 'demo mode: write-back is a no-op (nothing real to write to)',
  });
  // Even with writeEnabled: false too — demo wins regardless of the flag.
  expect(checkWriteGate({ demo: true, writeEnabled: false }).demo).toBe(true);
});

test('checkWriteGate: writeEnabled false (non-demo) blocks with a real refusal', () => {
  expect(checkWriteGate({ demo: false, writeEnabled: false })).toEqual({
    blocked: true, demo: false, message: 'write-back disabled; set writeEnabled: true in config.json',
  });
});

test('checkWriteGate: writeEnabled true and not demo is unblocked', () => {
  expect(checkWriteGate({ demo: false, writeEnabled: true })).toEqual({ blocked: false });
});

test('performWrite rejects an unknown type before touching the gate', async () => {
  const result = await performWrite({ state: emptyState(), type: 'delete' });
  expect(result).toEqual({ error: 'unknown write type "delete"', status: 400 });
});

test('performWrite rejects non-string key/repo/body/status before any upstream call (L3)', async () => {
  const state = emptyState();
  const fetchSpy = vi.spyOn(global, 'fetch');
  const err = { error: 'key, repo, body and status must be strings', status: 400 };
  expect(await performWrite({ state, type: 'comment', key: 'P-1', body: { x: 1 } as unknown as string, configPath: NO_CONFIG })).toEqual(err);
  expect(await performWrite({ state, type: 'transition', key: 'P-1', status: 5 as unknown as string, configPath: NO_CONFIG })).toEqual(err);
  expect(await performWrite({ state, type: 'pr_comment', repo: ['o/r'] as unknown as string, number: 1, body: 'hi', configPath: NO_CONFIG })).toEqual(err);
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

test('performWrite validates required fields per type', async () => {
  const state = emptyState();
  expect(await performWrite({ state, type: 'transition', key: 'P-1', configPath: NO_CONFIG })).toEqual({ error: 'transition requires key and status', status: 400 });
  expect(await performWrite({ state, type: 'comment', key: 'P-1', configPath: NO_CONFIG })).toEqual({ error: 'comment requires key and body', status: 400 });
  expect(await performWrite({ state, type: 'pr_comment', repo: 'o/r', configPath: NO_CONFIG })).toEqual({ error: 'pr_comment requires repo, number, and body', status: 400 });
});

test('performWrite: demo mode returns a stub success shape without dispatching a network write', async () => {
  const config = { demo: true, writeEnabled: false, jira: {}, github: {} };
  const result = await performWrite({ state: emptyState(), type: 'transition', key: 'P-1', status: 'Done', loadConfigFn: stubLoadConfig(config) });
  expect(result).toEqual({ ok: true, demo: true, message: 'demo mode: write-back is a no-op (nothing real to write to)' });
});

test('performWrite: writeEnabled false (non-demo) refuses with a real error, not a stub', async () => {
  const config = { demo: false, writeEnabled: false };
  const result = await performWrite({ state: emptyState(), type: 'comment', key: 'P-1', body: 'hi', loadConfigFn: stubLoadConfig(config) });
  expect(result).toEqual({ error: 'write-back disabled; set writeEnabled: true in config.json', status: 403 });
});

test('performWrite rejects a Jira key that looks like a path-traversal attempt', async () => {
  const result = await performWrite({ state: emptyState(), type: 'comment', key: 'PROJ-1/../x', body: 'hi', configPath: NO_CONFIG });
  expect(result).toEqual({ error: 'invalid Jira issue key "PROJ-1/../x"', status: 400 });
});

test('performWrite rejects a malformed repo for pr_comment', async () => {
  const result = await performWrite({ state: emptyState(), type: 'pr_comment', repo: 'not-a-repo', number: 1, body: 'hi', configPath: NO_CONFIG }) as LooseWrite;
  expect(result.status).toBe(400);
  expect(result.error).toContain('invalid repo');
});

test('performWrite rejects a non-integer PR number for pr_comment', async () => {
  const result = await performWrite({ state: emptyState(), type: 'pr_comment', repo: 'o/r', number: '1; rm -rf' as unknown as number, body: 'hi', configPath: NO_CONFIG }) as LooseWrite;
  expect(result.status).toBe(400);
});

test('performWrite re-reads the gate from disk: a config.json flip to false takes effect with no restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-writeback-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
    writeEnabled: false, // the on-disk truth
  }));
  const result = await performWrite({
    state: emptyState(), type: 'comment', key: 'P-1', body: 'hi', configPath,
  });
  expect(result).toEqual({ error: 'write-back disabled; set writeEnabled: true in config.json', status: 403 });
});

test('performWrite fails CLOSED when the config re-read throws', async () => {
  // If the on-disk config can't be read (deleted, permissions, mid-edit),
  // the write must refuse. This is what stops a long-running process from
  // continuing to write after config.json is deleted or made briefly
  // unreadable.
  const result = await performWrite({ state: emptyState(), type: 'comment', key: 'P-1', body: 'hi', configPath: NO_CONFIG }) as LooseWrite;
  expect(result.status).toBe(403);
  expect(result.error).toContain('config re-read failed');
  expect(result.error).toContain('refusing write');
  expect(result.ok).toBeUndefined();
});

test('performWrite: a successful write with a failing post-write refresh is still ok:true, with refreshError set', async () => {
  const config = { demo: false, writeEnabled: true, jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'P' } };
  const fetchMock = () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
  const originalFetch = global.fetch;
  global.fetch = fetchMock;
  try {
    const result = await performWrite({
      state: emptyState(), type: 'comment', key: 'P-1', body: 'hi',
      refreshFn: () => { throw new Error('jira down mid-refresh'); },
      loadConfigFn: stubLoadConfig(config),
    }) as LooseWrite;
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.refreshError).toBe('jira down mid-refresh');
  } finally {
    global.fetch = originalFetch;
  }
});

// transitionCard/commentCard/commentPr are the only mutation code in the
// app — the actual functions that construct and send the Jira/GitHub
// write-back requests. Previously untested beyond performWrite's gate/
// validation layer ahead of the dispatch; these assert the real request
// shape (URL, method, body) and the non-2xx error branch.

test('transitionCard GETs the transitions list, matches the target status case-insensitively, then POSTs the matched id', async () => {
  const calls: { url: string; method?: string; body?: string }[] = [];
  const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body as string | undefined });
    if (!init?.method) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ transitions: [
        { id: '11', to: { name: 'In Progress' } },
        { id: '31', to: { name: 'Done' } },
      ] }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
  vi.stubGlobal('fetch', fetchMock);
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };

  const result = await transitionCard(cfg, 'PROJ-1', 'done');

  expect(result).toEqual({ transitionedTo: 'Done' });
  expect(calls).toHaveLength(2);
  expect(calls[0]!.url).toBe('https://x.atlassian.net/rest/api/3/issue/PROJ-1/transitions');
  expect(calls[0]!.method).toBeUndefined(); // GET (no method = GET)
  expect(calls[1]!.url).toBe('https://x.atlassian.net/rest/api/3/issue/PROJ-1/transitions');
  expect(calls[1]!.method).toBe('POST');
  expect(JSON.parse(calls[1]!.body!)).toEqual({ transition: { id: '31' } });
});

test('transitionCard throws (no POST attempted) when no transition matches the target status', async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ transitions: [
    { id: '11', to: { name: 'In Progress' } },
  ] }) }));
  vi.stubGlobal('fetch', fetchMock);
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };
  await expect(transitionCard(cfg, 'PROJ-1', 'Done')).rejects.toThrow(/no transition to "Done"/);
  expect(fetchMock).toHaveBeenCalledTimes(1); // only the GET, never a POST
});

test('transitionCard throws on a non-2xx GET (transitions list fetch failure)', async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('not found') }));
  vi.stubGlobal('fetch', fetchMock);
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };
  await expect(transitionCard(cfg, 'PROJ-1', 'Done')).rejects.toThrow(/Jira 404/);
});

test('transitionCard throws on a non-2xx POST (the transition itself rejected)', async () => {
  const fetchMock = vi.fn((_url: string | URL, init?: RequestInit) => {
    if (!init?.method) return Promise.resolve({ ok: true, json: () => Promise.resolve({ transitions: [{ id: '31', to: { name: 'Done' } }] }) });
    return Promise.resolve({ ok: false, status: 400, text: () => Promise.resolve('bad transition') });
  });
  vi.stubGlobal('fetch', fetchMock);
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };
  await expect(transitionCard(cfg, 'PROJ-1', 'Done')).rejects.toThrow(/Jira 400/);
});

test('commentCard POSTs the body wrapped in an ADF doc to the comment endpoint', async () => {
  let capturedUrl = '', capturedBody = '';
  const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = init?.body as string;
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
  vi.stubGlobal('fetch', fetchMock);
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };

  await commentCard(cfg, 'PROJ-1', 'looks good');

  expect(capturedUrl).toBe('https://x.atlassian.net/rest/api/3/issue/PROJ-1/comment');
  expect(JSON.parse(capturedBody)).toEqual({ body: buildAdfDoc('looks good') });
});

test('commentCard throws on a non-2xx response', async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: false, status: 403, text: () => Promise.resolve('forbidden') }));
  vi.stubGlobal('fetch', fetchMock);
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };
  await expect(commentCard(cfg, 'PROJ-1', 'hi')).rejects.toThrow(/Jira 403/);
});

test('commentPr POSTs the plain-text body to the GitHub issue-comments endpoint', async () => {
  let capturedUrl = '', capturedBody = '', capturedAuth = '';
  const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = init?.body as string;
    capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
  vi.stubGlobal('fetch', fetchMock);
  const cfg: GithubConfig = { token: 'ghtoken', org: 'acme', repos: [], username: 'me' };

  await commentPr(cfg, 'acme/webapp', 482, 'nice work');

  expect(capturedUrl).toBe('https://api.github.com/repos/acme/webapp/issues/482/comments');
  expect(JSON.parse(capturedBody)).toEqual({ body: 'nice work' });
  expect(capturedAuth).toBe('Bearer ghtoken');
});

test('commentPr throws on a non-2xx response', async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: false, status: 422, text: () => Promise.resolve('unprocessable') }));
  vi.stubGlobal('fetch', fetchMock);
  const cfg: GithubConfig = { token: 't', org: 'acme', repos: [], username: 'me' };
  await expect(commentPr(cfg, 'acme/webapp', 482, 'hi')).rejects.toThrow(/GitHub 422/);
});

// --- write scope: shape-valid targets outside the configured project/repos ---

const scopedConfig = {
  demo: false, writeEnabled: true,
  jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
  github: { token: 't', org: 'o', repos: ['r'], username: 'u' },
};

test('performWrite refuses a well-formed Jira key outside the configured project', async () => {
  const result = await performWrite({
    state: emptyState(), type: 'comment', key: 'OTHER-1', body: 'hi',
    loadConfigFn: stubLoadConfig(scopedConfig),
  }) as LooseWrite;
  expect(result.status).toBe(403);
  expect(result.error).toContain('outside the configured project PROJ');
});

test('performWrite refuses a well-formed repo not in the configured github.repos list', async () => {
  const result = await performWrite({
    state: emptyState(), type: 'pr_comment', repo: 'o/not-mine', number: 1, body: 'hi',
    loadConfigFn: stubLoadConfig(scopedConfig),
  }) as LooseWrite;
  expect(result.status).toBe(403);
  expect(result.error).toContain('not in the configured github.repos list');
});

test('performWrite allows in-scope targets through the scope check', async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
  vi.stubGlobal('fetch', fetchMock);
  const result = await performWrite({
    state: emptyState(), type: 'pr_comment', repo: 'o/r', number: 1, body: 'hi',
    loadConfigFn: stubLoadConfig(scopedConfig),
    refreshFn: (async ({ state: s }: { state: { snapshot: unknown } }) => s.snapshot) as never,
  }) as LooseWrite;
  expect(result.ok).toBe(true);
  expect(result.error).toBeUndefined();
});

// --- autoTransitionMergedCards ---

// Minimal Config shape for autoTransitionMergedCards tests.
const baseAutoConfig: Config = {
  demo: false,
  writeEnabled: true,
  autoTransitionMerged: true,
  jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } },
  github: { token: 'tok', org: 'o', repos: ['r'], username: 'u' },
  port: 3010,
  ignoreAuthors: [],
};

const mergedRef = (key: string, number = 1): PrRef => ({
  repo: 'o/r', number, url: `https://gh/o/r/pull/${number}`, branch: `${key}-x`, state: 'merged', ciStatus: 'passing', reviewState: 'approved',
});

// A live card that already passes readiness (#175): a fix version and a QA
// instructions block, no multi-PR label.
const QA_DOC = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'QA instructions: click it' }] }] };
const READY = { fixVersions: ['1.0'], labels: [] as string[], description: QA_DOC as unknown };

// Live-status stub. The pre-POST read (withChanges defaults true) returns
// `pre` over READY; the post-POST read-back (withChanges false) returns `back`.
const live = (pre: Record<string, unknown>, back = 'In Test') =>
  vi.fn((_cfg: JiraConfig, _key: string, withChanges = true) =>
    Promise.resolve((withChanges ? { ...READY, ...pre } : { status: back, statusCategory: 'indeterminate' }) as LiveStatus));

// Live-status stub for the pre-POST re-check: by default Jira still reports
// the card In Progress (what stateWithMergedCard's snapshot saw).
const liveStatus = (status = 'In Progress', statusCategory: Card['statusCategory'] = 'indeterminate') =>
  live({ status, statusCategory });

// Build a minimal State with one In Progress card with merged_not_in_test
// in its attention list.
function stateWithMergedCard(key: string, acks?: Record<string, Ack>): State {
  const state = emptyState();
  const snap = emptySnapshot();
  const item: Item = {
    key,
    summary: 'Test card',
    jiraStatus: 'In Progress',
    jiraUrl: `https://x.atlassian.net/browse/${key}`,
    fixVersions: [],
    attention: ['merged_not_in_test'],
    newComments: [],
    comments: [],
    pr: mergedRef(key),
    createdAt: null,
    updatedAt: null,
    daysSinceActivity: null,
  };
  snap.groups.push({ status: 'In Progress', items: [item] });
  state.snapshot = snap;
  if (acks) {
    state.cards[key] = { lastSeenPr: null, lastSeenJira: null, acks };
  }
  return state;
}

test('autoTransitionMergedCards: flag off (autoTransitionMerged: false) skips all transitions', async () => {
  const config = { ...baseAutoConfig, autoTransitionMerged: false };
  const state = stateWithMergedCard('PROJ-1');
  const transitionCardFn = vi.fn();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => config, transitionCardFn });
  expect(transitionCardFn).not.toHaveBeenCalled();
  expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
});

test('autoTransitionMergedCards: writeEnabled false skips all transitions', async () => {
  const config = { ...baseAutoConfig, writeEnabled: false };
  const state = stateWithMergedCard('PROJ-1');
  const transitionCardFn = vi.fn();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => config, transitionCardFn });
  expect(transitionCardFn).not.toHaveBeenCalled();
  expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
});

test('autoTransitionMergedCards: demo mode skips all transitions', async () => {
  const config = { ...baseAutoConfig, demo: true };
  const state = stateWithMergedCard('PROJ-1');
  const transitionCardFn = vi.fn();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => config, transitionCardFn });
  expect(transitionCardFn).not.toHaveBeenCalled();
  expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
});

test('autoTransitionMergedCards: card acked for merged_not_in_test is skipped', async () => {
  const state = stateWithMergedCard('PROJ-1', { merged_not_in_test: { id: 'o/r#1', at: null } });
  const transitionCardFn = vi.fn();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn });
  expect(transitionCardFn).not.toHaveBeenCalled();
  expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
});

test('autoTransitionMergedCards: unacked card with merged_not_in_test is transitioned to inTest', async () => {
  const state = stateWithMergedCard('PROJ-1');
  const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
  const getIssueStatusFn = liveStatus();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn });
  expect(getIssueStatusFn).toHaveBeenCalledWith(baseAutoConfig.jira, 'PROJ-1');
  expect(transitionCardFn).toHaveBeenCalledOnce();
  expect(transitionCardFn).toHaveBeenCalledWith(baseAutoConfig.jira, 'PROJ-1', 'In Test');
  expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
});

test('autoTransitionMergedCards: transition throwing is caught, other cards still processed', async () => {
  // Two cards: first throws (no transition available), second succeeds.
  const state = stateWithMergedCard('PROJ-1');
  const item2: Item = {
    key: 'PROJ-2',
    summary: 'Second card',
    jiraStatus: 'In Progress',
    jiraUrl: 'https://x.atlassian.net/browse/PROJ-2',
    fixVersions: [],
    attention: ['merged_not_in_test'],
    newComments: [],
    comments: [],
    pr: mergedRef('PROJ-2'),
    createdAt: null,
    updatedAt: null,
    daysSinceActivity: null,
  };
  state.snapshot!.groups[0]!.items.push(item2);

  let callCount = 0;
  const transitionCardFn = vi.fn().mockImplementation(() => {
    callCount++;
    if (callCount === 1) return Promise.reject(new Error('no transition to "In Test" available'));
    return Promise.resolve({ transitionedTo: 'In Test' });
  });

  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn: liveStatus() });
  expect(transitionCardFn).toHaveBeenCalledTimes(2);
  expect(result).toEqual({ attempted: 2, succeeded: 1, failed: 1 });
});

test('autoTransitionMergedCards: null snapshot returns early without attempting transitions', async () => {
  const state = emptyState(); // snapshot is null
  const transitionCardFn = vi.fn();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn });
  expect(transitionCardFn).not.toHaveBeenCalled();
  expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
});

test('autoTransitionMergedCards: config re-read failure fails closed', async () => {
  const state = stateWithMergedCard('PROJ-1');
  const transitionCardFn = vi.fn();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => { throw new Error('ENOENT'); }, transitionCardFn });
  expect(transitionCardFn).not.toHaveBeenCalled();
  expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
});

test('autoTransitionMergedCards: card outside the configured project is skipped', async () => {
  const state = stateWithMergedCard('OTHER-1');
  const transitionCardFn = vi.fn();
  const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn });
  expect(transitionCardFn).not.toHaveBeenCalled();
  expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
});

// --- H1 safety rules ---

const silence = () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  return () => { log.mockRestore(); err.mockRestore(); };
};

test('autoTransitionMergedCards: degraded snapshot (Jira or GitHub error) skips the whole batch', async () => {
  for (const errors of [{ jira: 'Jira 503', github: null }, { jira: null, github: 'GitHub 502' }]) {
    const state = stateWithMergedCard('PROJ-1');
    state.snapshot!.errors = errors;
    const transitionCardFn = vi.fn();
    const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn });
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
  }
});

test('autoTransitionMergedCards: a To Do card is never transitioned', async () => {
  // Item status name alone.
  const byName = stateWithMergedCard('PROJ-1');
  byName.snapshot!.groups[0]!.items[0]!.jiraStatus = 'To Do';
  // Status from lastCards: To Do category under another name.
  const byCategory = stateWithMergedCard('PROJ-1');
  byCategory.lastCards = [{ key: 'PROJ-1', summary: '', status: 'In Progress', statusCategory: 'new', description: '', url: '', createdAt: null, updatedAt: null, myAccountId: 'id', comments: [] }];
  for (const state of [byName, byCategory]) {
    const transitionCardFn = vi.fn();
    const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn });
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(result.attempted).toBe(0);
  }
});

test('autoTransitionMergedCards: In Test and post-In-Test statuses are never transitioned', async () => {
  for (const status of ['In Test', 'Ready for Release', 'QA Passed']) {
    const state = stateWithMergedCard('PROJ-1');
    state.snapshot!.groups[0]!.items[0]!.jiraStatus = status;
    const transitionCardFn = vi.fn();
    await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn });
    expect(transitionCardFn).not.toHaveBeenCalled();
  }
});

test('autoTransitionMergedCards: review status is allowed', async () => {
  const restore = silence();
  try {
    const state = stateWithMergedCard('PROJ-1');
    state.snapshot!.groups[0]!.items[0]!.jiraStatus = 'Code Review';
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn: liveStatus('code review') });
    expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
  } finally { restore(); }
});

test('autoTransitionMergedCards: fires at most once per (card, merged PR), success or failure', async () => {
  const restore = silence();
  try {
    const state = stateWithMergedCard('PROJ-1');
    const ok = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn: ok, getIssueStatusFn: liveStatus(), now: () => '2026-10-04T00:00:00Z' });
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toEqual({ at: '2026-10-04T00:00:00Z', ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' });
    // Same flag still present next tick (e.g. QA rejected back): no second fire.
    const again = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn: ok, getIssueStatusFn: liveStatus() });
    expect(ok).toHaveBeenCalledOnce();
    expect(again.attempted).toBe(0);

    // A failure is recorded and not retried on the next tick.
    const state2 = stateWithMergedCard('PROJ-2');
    const fail = vi.fn().mockRejectedValue(new Error('no transition to "In Test" available'));
    const r1 = await autoTransitionMergedCards({ state: state2, loadConfigFn: () => baseAutoConfig, transitionCardFn: fail, getIssueStatusFn: liveStatus() });
    expect(r1).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
    expect(state2.autoTransitioned!['PROJ-2@o/r#1']).toMatchObject({ ok: false, error: expect.stringContaining('no transition') });
    await autoTransitionMergedCards({ state: state2, loadConfigFn: () => baseAutoConfig, transitionCardFn: fail, getIssueStatusFn: liveStatus() });
    expect(fail).toHaveBeenCalledOnce();

    // A different merged PR on the same card is a new event.
    state.snapshot!.groups[0]!.items[0]!.pr = mergedRef('PROJ-1', 7);
    await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn: ok, getIssueStatusFn: liveStatus() });
    expect(ok).toHaveBeenCalledTimes(2);
  } finally { restore(); }
});

test('autoTransitionMergedCards: QA-rejected card (end-to-end through buildSnapshot) is not re-transitioned', async () => {
  const restore = silence();
  try {
    const { buildSnapshot } = await import('./refresh.ts');
    const state = emptyState();
    const cfg = { ...baseAutoConfig, github: { ...baseAutoConfig.github, repos: ['o/r'] } };
    const card = (status: string) => ({ key: 'PROJ-1', summary: 'S', status, statusCategory: 'indeterminate' as const, description: '', url: '', createdAt: null, updatedAt: null, myAccountId: 'id', comments: [] });
    const prs = [{ repo: 'o/r', number: 1, url: 'https://gh/o/r/pull/1', title: '', body: '', branch: 'PROJ-1-x', state: 'merged' as const, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', mergedAt: '2026-01-02T00:00:00Z', closedAt: null, ciStatus: 'passing' as const, reviewState: 'approved' as const, comments: [] }];
    const tick = async (status: string) => {
      state.lastCards = [card(status)];
      state.snapshot = buildSnapshot({ cards: state.lastCards, prs, state, config: cfg, errors: {} });
    };
    // Card In Test (moved by hand), then QA rejects back to In Progress.
    await tick('In Test');
    await tick('In Progress');
    expect(state.snapshot!.groups.flatMap(g => g.items).flatMap(i => i.attention)).not.toContain('merged_not_in_test');
    const transitionCardFn = vi.fn();
    await autoTransitionMergedCards({ state, loadConfigFn: () => cfg, transitionCardFn });
    expect(transitionCardFn).not.toHaveBeenCalled();
  } finally { restore(); }
});

// --- Live status re-check before each auto-transition POST ---

test('autoTransitionMergedCards: live status unchanged (case-insensitive) -> transitions', async () => {
  const restore = silence();
  try {
    const state = stateWithMergedCard('PROJ-1');
    state.lastCards = [{ key: 'PROJ-1', summary: '', status: 'In Progress', statusCategory: 'indeterminate', description: '', url: '', createdAt: null, updatedAt: null, myAccountId: 'id', comments: [] }];
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    const getIssueStatusFn = liveStatus('in progress');
    const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn, now: () => 'T' });
    expect(getIssueStatusFn).toHaveBeenCalledTimes(2); // re-check, then read-back
    expect(getIssueStatusFn).toHaveBeenLastCalledWith(baseAutoConfig.jira, 'PROJ-1', false);
    expect(transitionCardFn).toHaveBeenCalledOnce();
    expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toEqual({ at: 'T', ok: true, from: 'in progress', to: 'In Test', pr: 'o/r#1' });
  } finally { restore(); }
});

test('autoTransitionMergedCards: live status moved to Done or To Do -> no POST, skip recorded, not re-checked', async () => {
  const restore = silence();
  try {
    for (const [status, cat] of [['Done', 'done'], ['To Do', 'new']] as const) {
      const state = stateWithMergedCard('PROJ-1');
      const transitionCardFn = vi.fn();
      const getIssueStatusFn = liveStatus(status, cat);
      const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn, now: () => 'T' });
      expect(transitionCardFn).not.toHaveBeenCalled();
      expect(result).toEqual({ attempted: 1, succeeded: 0, failed: 0 });
      expect(state.autoTransitioned!['PROJ-1@o/r#1']).toEqual({ at: 'T', ok: false, skipped: true, error: `status changed: In Progress -> ${status}` });
      // Recorded: the next tick neither re-checks nor POSTs.
      const again = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn });
      expect(again.attempted).toBe(0);
      expect(getIssueStatusFn).toHaveBeenCalledOnce();
      expect(transitionCardFn).not.toHaveBeenCalled();
    }
  } finally { restore(); }
});

test('autoTransitionMergedCards: live status is a different pre-test status -> skipped (must match the snapshot)', async () => {
  const restore = silence();
  try {
    const state = stateWithMergedCard('PROJ-1');
    const transitionCardFn = vi.fn();
    await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn: liveStatus('Code Review') });
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ ok: false, skipped: true, error: 'status changed: In Progress -> Code Review' });
  } finally { restore(); }
});

test('autoTransitionMergedCards: live status GET fails -> no POST, no ledger entry, retried next call', async () => {
  const restore = silence();
  try {
    const state = stateWithMergedCard('PROJ-1');
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    const getIssueStatusFn = vi.fn()
      .mockRejectedValueOnce(new Error('Jira 503: unavailable'))
      .mockImplementation(liveStatus());
    const r1 = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn });
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(r1).toEqual({ attempted: 1, succeeded: 0, failed: 0 });
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toBeUndefined();
    const r2 = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn });
    expect(getIssueStatusFn).toHaveBeenCalledTimes(3); // failed GET, re-check, read-back
    expect(transitionCardFn).toHaveBeenCalledOnce();
    expect(r2).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ ok: true });
  } finally { restore(); }
});

test('getIssueStatus reads fields=status and maps statusCategory like jira.ts', async () => {
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };
  const issueOr = (body: unknown) => (url: URL | string) => Promise.resolve({ ok: true, json: () => Promise.resolve(String(url).includes('/changelog') ? { total: 0, values: [] } : body) });
  const fetchMock = vi.fn((url: URL, _init: RequestInit) => issueOr({ fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } })(url));
  vi.stubGlobal('fetch', fetchMock);
  const empty = { fixVersions: [], labels: [], description: null };
  expect(await getIssueStatus(cfg, 'PROJ-1')).toEqual({ status: 'Done', statusCategory: 'done', statusChanges: [], ...empty });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe('https://x.atlassian.net/rest/api/3/issue/PROJ-1?fields=status%2CfixVersions%2Clabels%2Cdescription');
  expect((init.headers as Record<string, string>).Authorization).toMatch(/^Basic /);
  vi.stubGlobal('fetch', vi.fn(issueOr({ fields: { status: { name: 'Odd', statusCategory: { key: 'weird' } } } })));
  expect(await getIssueStatus(cfg, 'PROJ-1')).toEqual({ status: 'Odd', statusCategory: '', statusChanges: [], ...empty });
  // Read-back mode skips the changelog; readiness fields map from the issue.
  vi.stubGlobal('fetch', vi.fn(issueOr({ fields: { status: { name: 'In Test' }, fixVersions: [{ name: '1.2' }, {}], labels: ['multi-pr'], description: QA_DOC } })));
  expect(await getIssueStatus(cfg, 'PROJ-1', false)).toEqual({ status: 'In Test', statusCategory: '', fixVersions: ['1.2'], labels: ['multi-pr'], description: QA_DOC });
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve('down') })));
  await expect(getIssueStatus(cfg, 'PROJ-1')).rejects.toThrow('Jira 503: down');
});

// --- L3: comment ids posted by write-back ---

test('commentCard returns the created comment id from Jira\'s response', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ id: '10042' }) })));
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };
  expect(await commentCard(cfg, 'PROJ-1', 'hi')).toEqual({ commentId: '10042' });
  // A non-JSON body is not an error: the comment was still created.
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.reject(new SyntaxError('bad')) })));
  expect(await commentCard(cfg, 'PROJ-1', 'hi')).toEqual({});
});

test('performWrite records the posted comment id in state before the post-write refresh', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ id: '555' }) })));
  const state = emptyState();
  let seenInRefresh: string[] | undefined;
  const result = await performWrite({
    state, type: 'comment', key: 'PROJ-1', body: 'automated note',
    loadConfigFn: stubLoadConfig(baseAutoConfig),
    refreshFn: (async ({ state: s }: { state: State }) => { seenInRefresh = [...(s.postedCommentIds ?? [])]; return s.snapshot; }) as never,
  }) as LooseWrite;
  expect(result.ok).toBe(true);
  expect(state.postedCommentIds).toEqual(['555']);
  expect(seenInRefresh).toEqual(['555']);
  expect(result).not.toHaveProperty('commentId');
});

test('recordPostedComment keeps a bounded, deduped list', () => {
  const state = emptyState();
  for (let i = 0; i < POSTED_COMMENT_IDS_MAX + 5; i++) recordPostedComment(state, String(i));
  recordPostedComment(state, '10');
  expect(state.postedCommentIds).toHaveLength(POSTED_COMMENT_IDS_MAX);
  expect(state.postedCommentIds!.at(-1)).toBe('10');
  expect(state.postedCommentIds!.filter(x => x === '10')).toHaveLength(1);
  expect(state.postedCommentIds).not.toContain('0');
});

test('commentPr authenticates with the identity that owns the PR repo, not the first identity (#108)', async () => {
  let capturedAuth = '';
  vi.stubGlobal('fetch', vi.fn((_url: string | URL, init?: RequestInit) => {
    capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  }));
  const cfg: GithubConfig = {
    token: 'tok-work', org: 'acme', repos: ['acme/webapp', 'me/side'], username: 'work-user',
    identities: [
      { username: 'work-user', token: 'tok-work', repos: ['acme/webapp'] },
      { username: 'personal-user', token: 'tok-personal', repos: ['me/side'] },
    ],
  };
  await commentPr(cfg, 'me/side', 7, 'hi');
  expect(capturedAuth).toBe('Bearer tok-personal');
});

test('commentPr refuses a repo no identity owns and never posts (#108)', async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
  vi.stubGlobal('fetch', fetchMock);
  const cfg: GithubConfig = {
    token: 'tok-work', org: 'acme', repos: ['acme/webapp', 'acme/other'], username: 'work-user',
    identities: [{ username: 'work-user', token: 'tok-work', repos: ['acme/webapp'] }],
  };
  await expect(commentPr(cfg, 'acme/other', 7, 'hi')).rejects.toThrow(/no GitHub identity owns "acme\/other"/);
  expect(fetchMock).not.toHaveBeenCalled();
});

// Audit 2026-10-29 M2: a card moved In Test -> back to In Progress between two
// refreshes left no reachedTestAt stamp, so auto-transition re-moved it on the
// old merge. The live check reads the changelog: a trip through In Test/Done
// after the merge is a skip, recorded in the ledger. Other edits after the
// merge (comments, automation) don't block it (PR #137 review).
test('autoTransitionMergedCards: skips a card that already went through QA after its PR merged', async () => {
  const run = async (statusChanges: { to: string; at: string }[]) => {
    const state = stateWithMergedCard('PROJ-1');
    state.lastPrs = [{ repo: 'o/r', number: 1, url: '', title: '', body: '', branch: 'PROJ-1-x', state: 'merged', createdAt: '', updatedAt: '', mergedAt: '2026-07-01T12:00:00Z', closedAt: null, ciStatus: 'passing', reviewState: 'approved', comments: [] }];
    const transitionCardFn = vi.fn().mockResolvedValue(undefined);
    const getIssueStatusFn = live({ status: 'In Progress', statusCategory: 'indeterminate', statusChanges });
    const result = await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn });
    return { result, transitionCardFn, ledger: state.autoTransitioned! };
  };
  const rejected = await run([
    { to: 'In Progress', at: '2026-06-30T09:00:00.000+0000' },
    { to: 'In Test', at: '2026-07-01T15:00:00.000+0000' },
    { to: 'In Progress', at: '2026-07-02T09:00:00.000+0000' },
  ]);
  expect(rejected.transitionCardFn).not.toHaveBeenCalled();
  expect(rejected.result).toEqual({ attempted: 1, succeeded: 0, failed: 0 });
  expect(Object.values(rejected.ledger)[0]).toMatchObject({ ok: false, skipped: true, error: expect.stringMatching(/already went to In Test after the merge/) });
  // Only status moves before the merge: transition as before.
  const fresh = await run([{ to: 'In Progress', at: '2026-06-30T09:00:00.000+0000' }]);
  expect(fresh.transitionCardFn).toHaveBeenCalledTimes(1);
});

test('getIssueStatus reads the newest changelog page for status changes', async () => {
  const cfg: JiraConfig = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } };
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: URL | string) => {
    const u = String(url); urls.push(u);
    const body = !u.includes('/changelog') ? { fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } }
      : u.includes('startAt=0') ? { total: 130, values: [] }
      : { total: 130, values: [{ id: '55', created: '2026-07-02T09:00:00.000+0000', author: { accountId: 'u1', displayName: 'Una', accountType: 'atlassian' }, items: [{ field: 'assignee', toString: 'x' }, { field: 'status', toString: 'In Test' }] }] };
    return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
  }));
  const live = await getIssueStatus(cfg, 'PROJ-1');
  expect(live.statusChanges).toEqual([{ id: '55', to: 'In Test', at: '2026-07-02T09:00:00.000+0000', authorId: 'u1', author: 'Una', automation: false }]);
  expect(urls.some(u => u.includes('/changelog?startAt=30&maxResults=100'))).toBe(true);
});

// PR #137 round 2: the changelog carries names only, so matching just the
// configured In Test/Done names missed Closed, Released, a jump straight to a
// post-test status, and Canceled. Any post-merge non-pre-test move counts.
test('autoTransitionMergedCards: any post-merge move outside the pre-test statuses counts as a QA trip', async () => {
  for (const to of ['Closed', 'Ready for Release', 'Canceled', 'QA']) {
    const state = stateWithMergedCard('PROJ-1');
    state.lastPrs = [{ repo: 'o/r', number: 1, url: '', title: '', body: '', branch: 'PROJ-1-x', state: 'merged', createdAt: '', updatedAt: '', mergedAt: '2026-07-01T12:00:00Z', closedAt: null, ciStatus: 'passing', reviewState: 'approved', comments: [] }];
    const transitionCardFn = vi.fn().mockResolvedValue(undefined);
    const getIssueStatusFn = live({ status: 'In Progress', statusCategory: 'indeterminate', statusChanges: [
      { to, at: '2026-07-01T15:00:00.000+0000' }, { to: 'In Progress', at: '2026-07-02T09:00:00.000+0000' },
    ] });
    await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn });
    expect(transitionCardFn, to).not.toHaveBeenCalled();
  }
  // Moves among pre-test statuses after the merge (In Progress <-> Code Review) still transition.
  const state = stateWithMergedCard('PROJ-1');
  state.lastPrs = [{ repo: 'o/r', number: 1, url: '', title: '', body: '', branch: 'PROJ-1-x', state: 'merged', createdAt: '', updatedAt: '', mergedAt: '2026-07-01T12:00:00Z', closedAt: null, ciStatus: 'passing', reviewState: 'approved', comments: [] }];
  const transitionCardFn = vi.fn().mockResolvedValue(undefined);
  const getIssueStatusFn = live({ status: 'In Progress', statusCategory: 'indeterminate', statusChanges: [
    { to: 'Code Review', at: '2026-07-01T15:00:00.000+0000' }, { to: 'In Progress', at: '2026-07-02T09:00:00.000+0000' },
  ] });
  await autoTransitionMergedCards({ state, loadConfigFn: () => baseAutoConfig, transitionCardFn, getIssueStatusFn });
  expect(transitionCardFn).toHaveBeenCalledTimes(1);
});

// --- #175: readiness before auto transition ---

const PR1: Pr = {
  repo: 'o/r', number: 1, url: 'https://gh/o/r/pull/1', title: 'Fix login', body: 'Click login twice.', branch: 'PROJ-1-x', baseBranch: 'release/1.2',
  state: 'merged', createdAt: '', updatedAt: '', mergedAt: '2026-07-01T12:00:00Z', closedAt: null, ciStatus: 'passing', reviewState: 'approved', comments: [],
};
const rulesConfig = (rules: Partial<AutoTransitionConfig> = {}): Config =>
  ({ ...baseAutoConfig, autoTransition: { multiPrLabel: 'multi-pr', fixVersionByBaseBranch: { 'release/*': '1.2' }, ...rules } });
const lastCard = (o: Partial<Card> = {}): Card => ({
  key: 'PROJ-1', summary: '', status: 'In Progress', statusCategory: 'indeterminate', fixVersions: [], labels: [], description: '',
  url: '', createdAt: null, updatedAt: null, myAccountId: 'id', comments: [], ...o,
});
function readinessState(card: Partial<Card> = {}, pr: Partial<Pr> = {}): State {
  const state = stateWithMergedCard('PROJ-1');
  state.lastCards = [lastCard(card)];
  state.lastPrs = [{ ...PR1, ...pr }];
  return state;
}
// A live card that is NOT ready: no fix version, no description.
const bare = (o: Record<string, unknown> = {}, back?: string) =>
  live({ status: 'In Progress', statusCategory: 'indeterminate', fixVersions: [], labels: [], description: null, ...o }, back);
const autoRun = (state: State, config: Config, fns: Partial<Parameters<typeof autoTransitionMergedCards>[0]> = {}) =>
  autoTransitionMergedCards({ state, loadConfigFn: () => config, now: () => 'T', transitionCardFn: vi.fn().mockResolvedValue({ transitionedTo: 'In Test' }), getIssueStatusFn: bare(), updateIssueFn: vi.fn().mockResolvedValue(undefined), ...fns });

test('fixVersionFor: exact key wins, then the longest matching prefix; "*" is the fallback (review #182 item 4)', () => {
  const map = { main: '2.0', 'release/*': '1.2', 'release/1*': '1.x', 'hotfix/*': '1.2.1' };
  expect(fixVersionFor(map, 'main')).toEqual({ name: '2.0' });
  expect(fixVersionFor(map, 'hotfix/a')).toEqual({ name: '1.2.1' });
  expect(fixVersionFor(map, 'release/1.2')).toEqual({ name: '1.x' });
  expect(fixVersionFor(map, 'release/2.0')).toEqual({ name: '1.2' });
  expect(fixVersionFor({ ...map, 'release/1.2': '1.2.0' }, 'release/1.2')).toEqual({ name: '1.2.0' });
  // Reviewer probe P4: a "*" fallback must not make every release branch ambiguous.
  expect(fixVersionFor({ main: '2.0', 'release/*': '1.2', '*': 'Backlog' }, 'release/1.2')).toEqual({ name: '1.2' });
  expect(fixVersionFor({ main: '2.0', 'release/*': '1.2', '*': 'Backlog' }, 'develop')).toEqual({ name: 'Backlog' });
  expect(fixVersionFor(map, 'develop')).toEqual({ error: expect.stringContaining('develop is not in autoTransition.fixVersionByBaseBranch') });
  expect(fixVersionFor(map, undefined)).toEqual({ error: expect.stringContaining('base branch is unknown') });
});

test('qaBlock: template placeholders, PR body fallback, nothing to build from; always passes the QA detector', () => {
  const fromTemplate = qaBlock('Steps for {prTitle}:\n{prBody}\nSee {prUrl} ($& stays literal)', PR1)!;
  expect(fromTemplate).toBe('QA instructions\n\nSteps for Fix login:\nClick login twice.\nSee https://gh/o/r/pull/1 ($& stays literal)');
  expect(qaBlock('Test instructions: {prBody}', PR1)).toBe('Test instructions: Click login twice.'); // already headed
  const fromBody = qaBlock(undefined, PR1)!;
  expect(fromBody).toBe('QA instructions\n\nClick login twice.\n\nPR: https://gh/o/r/pull/1');
  for (const b of [fromTemplate, fromBody]) expect(hasQaInstructions(adfToText(appendToAdf(null, b)))).toBe(true);
  expect(qaBlock(undefined, { ...PR1, body: '  ' })).toBeNull();
  expect(qaBlock('{prBody}', { ...PR1, body: '' })).toBeNull();
});

test('appendToAdf keeps existing nodes and adds a divider; a null description becomes the block alone', () => {
  const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Existing', marks: [{ type: 'strong' }] }] }] };
  const out = appendToAdf(doc as never, 'QA instructions\n\nDo it');
  expect(out.content).toEqual([doc.content[0], { type: 'rule' }, ...buildAdfDoc('QA instructions\n\nDo it').content]);
  expect(appendToAdf(null, 'QA instructions')).toEqual({ type: 'doc', version: 1, content: buildAdfDoc('QA instructions').content });
});

test('updateIssue PUTs the body to the issue', async () => {
  const fetchMock = vi.fn((_u: URL, _i: RequestInit) => Promise.resolve({ ok: true, status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
  await updateIssue(baseAutoConfig.jira, 'PROJ-1', { update: { fixVersions: [{ add: { name: '1.2' } }] } });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe('https://x.atlassian.net/rest/api/3/issue/PROJ-1');
  expect(init.method).toBe('PUT');
  expect(JSON.parse(String(init.body))).toEqual({ update: { fixVersions: [{ add: { name: '1.2' } }] } });
});

test('auto transition: sets the fix version and appends QA instructions, then transitions and records the event', async () => {
  const restore = silence();
  try {
    const state = readinessState();
    const existing = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Old text' }] }] };
    const updateIssueFn = vi.fn().mockResolvedValue(undefined);
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    const result = await autoRun(state, rulesConfig({ qaTemplate: 'Try {prTitle}' }), { updateIssueFn, transitionCardFn, getIssueStatusFn: bare({ description: existing }) });
    expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(updateIssueFn.mock.calls).toEqual([
      [baseAutoConfig.jira, 'PROJ-1', { update: { fixVersions: [{ add: { name: '1.2' } }] } }],
      [baseAutoConfig.jira, 'PROJ-1', { fields: { description: appendToAdf(existing as never, 'QA instructions\n\nTry Fix login') } }],
    ]);
    expect(transitionCardFn).toHaveBeenCalledWith(baseAutoConfig.jira, 'PROJ-1', 'In Test');
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toEqual({ at: 'T', ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1', wrote: ['fix version 1.2', 'QA instructions'] });
  } finally { restore(); }
});

test('auto transition: a card already carrying both needs no writes', async () => {
  const restore = silence();
  try {
    const updateIssueFn = vi.fn();
    const result = await autoRun(readinessState(), rulesConfig(), { updateIssueFn, getIssueStatusFn: liveStatus() });
    expect(result.succeeded).toBe(1);
    expect(updateIssueFn).not.toHaveBeenCalled();
  } finally { restore(); }
});

test('auto transition: read-back that is not In Test is not a success and is not retried', async () => {
  const restore = silence();
  try {
    const state = readinessState();
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    const result = await autoRun(state, rulesConfig(), { transitionCardFn, getIssueStatusFn: live({ status: 'In Progress', statusCategory: 'indeterminate' }, 'Ready for Release') });
    expect(result).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toEqual({ at: 'T', ok: false, error: 'transitioned, but Jira reads the status back as Ready for Release', from: 'In Progress', to: 'Ready for Release', pr: 'o/r#1' });
    expect((await autoRun(state, rulesConfig(), { transitionCardFn })).attempted).toBe(0);
    expect(transitionCardFn).toHaveBeenCalledOnce();
  } finally { restore(); }
});

test('auto transition: multi-PR label (any case) blocks without writing; retried once the label is gone', async () => {
  const restore = silence();
  try {
    const state = readinessState({ labels: ['Multi-PR'] });
    const updateIssueFn = vi.fn().mockResolvedValue(undefined);
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    const getIssueStatusFn = bare({ labels: ['Multi-PR'] });
    const r1 = await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn, getIssueStatusFn });
    expect(r1).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
    expect(updateIssueFn).not.toHaveBeenCalled();
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ ok: false, multiPr: true, error: 'labelled multi-pr: other PRs may still be open', retryKey: expect.any(String) });
    // Unchanged card: not re-read, not retried.
    expect((await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn, getIssueStatusFn })).attempted).toBe(0);
    expect(getIssueStatusFn).toHaveBeenCalledOnce();
    // Label removed (seen by the next refresh): retried and moved.
    state.lastCards = [lastCard()];
    const r3 = await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn, getIssueStatusFn: bare() });
    expect(r3).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
  } finally { restore(); }
});

test('auto transition: no mapping, unknown base branch, or no QA content blocks before any write', async () => {
  const restore = silence();
  try {
    const cases: [Config, Partial<Pr>, RegExp][] = [
      [rulesConfig({ fixVersionByBaseBranch: {} }), {}, /base branch release\/1\.2 is not in autoTransition\.fixVersionByBaseBranch/],
      [rulesConfig({ fixVersionByBaseBranch: { 'hotfix/*': '1.2' } }), {}, /base branch release\/1\.2 is not in/],
      [rulesConfig(), { baseBranch: undefined }, /base branch is unknown/],
      [rulesConfig(), { body: '' }, /no QA instructions: no autoTransition\.qaTemplate and the PR body is empty/],
      [baseAutoConfig, {}, /not in autoTransition\.fixVersionByBaseBranch/], // no autoTransition key at all: defaults, no mapping
    ];
    for (const [config, pr, error] of cases) {
      const state = readinessState({}, pr);
      const updateIssueFn = vi.fn();
      const transitionCardFn = vi.fn();
      const result = await autoRun(state, config, { updateIssueFn, transitionCardFn });
      expect(result, String(error)).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
      expect(updateIssueFn, String(error)).not.toHaveBeenCalled();
      expect(transitionCardFn, String(error)).not.toHaveBeenCalled();
      expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ ok: false, error: expect.stringMatching(error), retryKey: expect.any(String) });
      expect(state.autoTransitioned!['PROJ-1@o/r#1']!.multiPr).toBeUndefined();
    }
  } finally { restore(); }
});

test('auto transition: a failed fix version write stops before the QA write and the transition; never re-POSTed unchanged', async () => {
  const restore = silence();
  try {
    const state = readinessState();
    const updateIssueFn = vi.fn().mockRejectedValue(new Error('Jira 400: version 1.2 does not exist'));
    const transitionCardFn = vi.fn();
    await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn });
    expect(updateIssueFn).toHaveBeenCalledOnce();
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ ok: false, error: 'could not set fix version 1.2: Jira 400: version 1.2 does not exist' });
    expect(state.autoTransitioned!['PROJ-1@o/r#1']!.wrote).toBeUndefined();
    await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn });
    expect(updateIssueFn).toHaveBeenCalledOnce();
  } finally { restore(); }
});

test('auto transition: fix version set, then the QA write fails -> blocked, partial write kept, retried only once QA is added by hand', async () => {
  const restore = silence();
  try {
    const state = readinessState();
    const updateIssueFn = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Jira 500: boom'));
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
    const r1 = await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn });
    expect(r1).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ ok: false, error: 'could not set QA instructions: Jira 500: boom', wrote: ['fix version 1.2'] });
    // The next refresh sees the fix version that did land: same inputs as the
    // block left them, so no retry (the failing QA write is not re-POSTed).
    state.lastCards = [lastCard({ fixVersions: ['1.2'] })];
    expect((await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn })).attempted).toBe(0);
    expect(updateIssueFn).toHaveBeenCalledTimes(2);
    // QA block added by hand: retried, nothing left to write, transitioned.
    state.lastCards = [lastCard({ fixVersions: ['1.2'], description: 'QA instructions: by hand' })];
    const r3 = await autoRun(state, rulesConfig(), { updateIssueFn, transitionCardFn, getIssueStatusFn: liveStatus() });
    expect(r3).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(updateIssueFn).toHaveBeenCalledTimes(2);
  } finally { restore(); }
});

test('auto transition: readiness is decided from the live card, not the snapshot', async () => {
  const restore = silence();
  try {
    // Snapshot says nothing is set; Jira already has both.
    const updateIssueFn = vi.fn();
    const result = await autoRun(readinessState(), rulesConfig({ fixVersionByBaseBranch: {} }), { updateIssueFn, getIssueStatusFn: liveStatus() });
    expect(result.succeeded).toBe(1);
    expect(updateIssueFn).not.toHaveBeenCalled();
  } finally { restore(); }
});

test('auto transition: readiness never writes when the write gate is closed or in demo mode', async () => {
  for (const config of [{ ...rulesConfig(), writeEnabled: false }, { ...rulesConfig(), demo: true }, { ...rulesConfig(), autoTransitionMerged: false }]) {
    const updateIssueFn = vi.fn();
    const getIssueStatusFn = bare();
    const result = await autoRun(readinessState(), config, { updateIssueFn, getIssueStatusFn });
    expect(result).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
    expect(getIssueStatusFn).not.toHaveBeenCalled();
    expect(updateIssueFn).not.toHaveBeenCalled();
  }
});

test('planReadiness matches between the live read and lastCards for an unchanged card', () => {
  const rules = rulesConfig().autoTransition!;
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] };
  const fromLive = planReadiness({ labels: [], fixVersions: [], description: adfToText(doc).trim() }, PR1, rules);
  expect(fromLive).toEqual({ multiPr: false, fixVersion: '1.2', qa: 'QA instructions\n\nClick login twice.\n\nPR: https://gh/o/r/pull/1', error: null });
  expect(planReadiness(lastCard({ description: 'Body', labels: undefined }), PR1, rules)).toEqual(fromLive);
});

test('auto transition outcomes reach the board: blocked and multi-PR while unmoved, then an ackable FYI once In Test', async () => {
  const { buildSnapshot } = await import('./refresh.ts');
  const cfg = { ...rulesConfig(), github: { ...baseAutoConfig.github, repos: ['o/r'] } };
  // Recent: merges older than the card-state retention window never flag.
  const mergedAt = new Date(Date.now() - 86_400_000).toISOString();
  const prs = [{ ...PR1, createdAt: mergedAt, updatedAt: mergedAt, mergedAt }];
  const snap = (state: State, status: string) => buildSnapshot({ cards: [lastCard({ status, description: 'QA instructions: x', fixVersions: ['1.2'] })], prs, state, config: cfg, errors: {} });
  const queue = (state: State, status: string) => (state.snapshot = snap(state, status)).queue.filter(e => e.key === 'PROJ-1').map(e => [e.reason, e.title, e.detail]);

  const state = emptyState();
  state.autoTransitioned = { 'PROJ-1@o/r#1': { at: 'T', ok: false, error: 'could not set QA instructions: Jira 500', retryKey: 'k' } };
  expect(queue(state, 'In Progress')).toContainEqual(['auto_transition_blocked', 'PROJ-1 not moved to In Test: needs a decision', 'could not set QA instructions: Jira 500']);
  state.autoTransitioned = { 'PROJ-1@o/r#1': { at: 'T', ok: false, multiPr: true, error: 'labelled multi-pr', retryKey: 'k' } };
  expect(queue(state, 'In Progress')).toContainEqual(['merged_multi_pr', 'PR merged on PROJ-1, other PRs still open?', null]);
  // A skip (a human moved it first) asks for nothing.
  state.autoTransitioned = { 'PROJ-1@o/r#1': { at: 'T', ok: false, skipped: true, error: 'status changed' } };
  expect(queue(state, 'In Progress').map(e => e[0])).toEqual(['merged_not_in_test']);

  state.autoTransitioned = { 'PROJ-1@o/r#1': { at: 'T', ok: true, from: 'Code Review', to: 'In Test', pr: 'o/r#1', wrote: ['fix version 1.2'] } };
  expect(queue(state, 'In Test')).toEqual([['auto_transitioned', 'Moved PROJ-1 to In Test after o/r#1 merged', 'Also set: fix version 1.2']]);
  // Dismissed with an ack; stays dismissed on the next refresh.
  const { applyAction } = await import('./actions.ts');
  expect(applyAction({ state, config: cfg, type: 'ack', key: 'PROJ-1', reason: 'auto_transitioned' })).toMatchObject({ ok: true });
  expect(state.snapshot!.queue.filter(e => e.key === 'PROJ-1')).toEqual([]);
  expect(queue(state, 'In Test')).toEqual([]);
  // Gone once the card leaves In Test.
  state.cards['PROJ-1']!.acks = null;
  expect(queue(state, 'In Progress').map(e => e[0])).not.toContain('auto_transitioned');
});

// --- PR #182 review fixes ---

const kStatuses = { todo: 'To Do', inTest: 'In Test', done: 'Done' };
const kCard = (o: Partial<Card> = {}): Card => lastCard({ key: 'P-1', description: 'QA instructions', fixVersions: ['1'], ...o });
const kPr = (o: Partial<Pr> = {}): Pr => ({ ...PR1, mergedAt: '2026-07-01T00:00:00Z', ...o });
const kCs = () => ({ lastSeenPr: '2026-07-01T00:00:00Z', lastSeenJira: '2026-07-01T00:00:00Z', override: null, overrideAt: null } as CardState);
const classify = (card: Card, pr: Pr, cs: CardState, autoTransition: AutoTransitionRecord) =>
  classifyCard({ card, pr, cs, statuses: kStatuses, username: 'john', now: '2026-07-10T00:00:00Z', autoTransition }).attention;

test('review item 1: a POSTed move that read back outside pre-test still asks for a decision, until the card reaches In Test', () => {
  // Reviewer probe P3: post-function landed it in Ready for Release.
  const rec: AutoTransitionRecord = { at: 'T', ok: false, error: 'transitioned, but Jira reads the status back as Ready for Release', from: 'In Progress', to: 'Ready for Release', pr: 'o/r#1' };
  const cs = kCs();
  for (const status of ['Ready for Release', 'Blocked', 'In Progress']) {
    expect(classify(kCard({ status }), kPr(), cs, rec), status).toContain('auto_transition_blocked');
  }
  // Once it is seen In Test the decision is moot, also after a later QA bounce.
  expect(classify(kCard({ status: 'In Test' }), kPr(), cs, rec)).not.toContain('auto_transition_blocked');
  expect(classify(kCard({ status: 'In Progress' }), kPr(), cs, rec)).not.toContain('auto_transition_blocked');
  // A pending read-back asks for nothing yet.
  expect(classify(kCard({ status: 'Ready for Release' }), kPr(), kCs(), { at: 'T', ok: false, readBackPending: true, from: 'In Progress', pr: 'o/r#1' })).toEqual([]);
});

test('review item 1: a failed read-back GET is not a failure; the next tick reads back once more and settles', async () => {
  const restore = silence();
  try {
    for (const [second, want] of [
      [Promise.resolve({ status: 'In Test', statusCategory: 'indeterminate' }), { ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' }],
      [Promise.reject(new Error('Jira 503')), { ok: false, error: 'transitioned, but the status could not be read back', from: 'In Progress', pr: 'o/r#1' }],
    ] as const) {
      const state = readinessState({ fixVersions: ['1'], description: 'QA instructions' });
      const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Test' });
      const pre = liveStatus();
      const getIssueStatusFn = vi.fn((cfg: JiraConfig, key: string, withChanges = true) => withChanges ? pre(cfg, key) : Promise.reject(new Error('Jira 502')));
      const r1 = await autoRun(state, rulesConfig(), { transitionCardFn, getIssueStatusFn });
      expect(r1).toEqual({ attempted: 1, succeeded: 0, failed: 0 });
      expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ ok: false, readBackPending: true, from: 'In Progress', pr: 'o/r#1' });
      // Next tick: the card has left the candidates (it moved), but the read-back still settles.
      state.snapshot!.groups = [];
      const readBack = vi.fn((_c: JiraConfig, _k: string, _w?: boolean) => second as Promise<LiveStatus>);
      await autoRun(state, rulesConfig(), { transitionCardFn, getIssueStatusFn: readBack });
      expect(readBack).toHaveBeenCalledWith(baseAutoConfig.jira, 'PROJ-1'); // with the changelog
      expect(state.autoTransitioned!['PROJ-1@o/r#1']).toEqual({ at: 'T', ...want });
      expect(transitionCardFn).toHaveBeenCalledOnce();
      // Settled: no third read.
      await autoRun(state, rulesConfig(), { transitionCardFn, getIssueStatusFn: readBack });
      expect(readBack).toHaveBeenCalledOnce();
    }
  } finally { restore(); }
});

test('review item 2: acks on merged_multi_pr / auto_transition_blocked hold for one event only', () => {
  // Reviewer probe P2: a second PR merges on a multi-PR card.
  const cs = kCs();
  const multi = (number: number): AutoTransitionRecord => ({ at: `2026-07-0${number}T00:00:00Z`, ok: false, error: 'labelled multi-pr', multiPr: true, retryKey: `k${number}` });
  const card = kCard({ labels: ['multi-pr'] });
  expect(classify(card, kPr(), cs, multi(1))).toContain('merged_multi_pr');
  cs.acks = { merged_multi_pr: { id: '', at: null } };
  expect(classify(card, kPr(), cs, { ...multi(1), at: '2026-07-01T09:00:00Z' })).not.toContain('merged_multi_pr'); // same event, still muted
  expect(classify(card, kPr({ number: 2, mergedAt: '2026-07-05T00:00:00Z' }), cs, multi(2))).toContain('merged_multi_pr');
  // A retry that fails differently re-raises; failing the same way does not.
  // Each attempt is stamped when it runs (writeback.ts), so a retry is newer.
  const cs2 = kCs();
  const blocked = (error: string, at = 'T1'): AutoTransitionRecord => ({ at, ok: false, error, retryKey: 'k' });
  expect(classify(kCard(), kPr(), cs2, blocked('no fix version'))).toContain('auto_transition_blocked');
  cs2.acks = { auto_transition_blocked: { id: '', at: null }, merged_not_in_test: { id: '', at: null } };
  expect(classify(kCard(), kPr(), cs2, blocked('no fix version', 'T2'))).not.toContain('auto_transition_blocked');
  const again = classify(kCard(), kPr(), cs2, blocked('could not set QA instructions: Jira 500', 'T3'));
  expect(again).toContain('auto_transition_blocked');
  expect(again).not.toContain('merged_not_in_test'); // other acks untouched
});

test('review item 3: the auto_transitioned FYI does not come back after a QA bounce and a human move back', () => {
  // Reviewer probe P1.
  const rec: AutoTransitionRecord = { at: '2026-07-08T01:00:00Z', ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' };
  const cs = kCs();
  expect(classify(kCard({ status: 'In Test' }), kPr(), cs, rec)).toContain('auto_transitioned');
  cs.acks = { auto_transitioned: { id: '', at: null } };
  expect(classify(kCard({ status: 'In Test' }), kPr(), cs, rec)).not.toContain('auto_transitioned');
  classify(kCard({ status: 'In Progress' }), kPr(), cs, rec);
  expect(classify(kCard({ status: 'In Test' }), kPr(), cs, rec)).not.toContain('auto_transitioned');
  // Not yet seen In Test (stale snapshot before the move landed): it is not expired.
  const fresh: AutoTransitionRecord = { at: rec.at, ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' };
  classify(kCard({ status: 'In Progress' }), kPr(), kCs(), fresh);
  expect(classify(kCard({ status: 'In Test' }), kPr(), kCs(), fresh)).toContain('auto_transitioned');
});

test('review item 5: a failed readiness write retries at most once a UTC day', async () => {
  const restore = silence();
  try {
    const state = readinessState();
    const updateIssueFn = vi.fn().mockRejectedValue(new Error('Jira 503: unavailable'));
    const at = (t: string) => () => t;
    await autoRun(state, rulesConfig(), { updateIssueFn, now: at('2026-07-01T09:00:00.000Z') });
    expect(state.autoTransitioned!['PROJ-1@o/r#1']).toMatchObject({ writeFailed: true });
    expect((await autoRun(state, rulesConfig(), { updateIssueFn, now: at('2026-07-01T23:59:00.000Z') })).attempted).toBe(0);
    expect(updateIssueFn).toHaveBeenCalledOnce();
    // Next day: one retry, which now succeeds.
    updateIssueFn.mockResolvedValue(undefined);
    const r = await autoRun(state, rulesConfig(), { updateIssueFn, now: at('2026-07-02T00:01:00.000Z') });
    expect(r).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    // Readiness (non-write) blocks get no daily retry.
    const blocked = readinessState({}, { baseBranch: 'develop' });
    await autoRun(blocked, rulesConfig(), { now: at('2026-07-01T09:00:00.000Z') });
    expect((await autoRun(blocked, rulesConfig(), { now: at('2026-07-09T09:00:00.000Z') })).attempted).toBe(0);
  } finally { restore(); }
});

test('review item 6: no auto-transition items with the flag off, and none for pre-#175 ledger records', async () => {
  const { buildSnapshot } = await import('./refresh.ts');
  const mergedAt = new Date(Date.now() - 86_400_000).toISOString();
  const prs = [{ ...PR1, createdAt: mergedAt, updatedAt: mergedAt, mergedAt }];
  const reasons = (config: Config, status: string, rec: AutoTransitionRecord) => {
    const state = emptyState();
    state.autoTransitioned = { 'PROJ-1@o/r#1': rec };
    return buildSnapshot({ cards: [lastCard({ status, description: 'QA instructions: x', fixVersions: ['1.2'] })], prs, state, config: { ...config, github: { ...baseAutoConfig.github, repos: ['o/r'] } }, errors: {} })
      .queue.map(e => e.reason);
  };
  const off = { ...rulesConfig(), autoTransitionMerged: false };
  expect(reasons(off, 'In Progress', { at: 'T', ok: false, error: 'x', retryKey: 'k' })).not.toContain('auto_transition_blocked');
  expect(reasons(off, 'In Progress', { at: 'T', ok: false, multiPr: true, error: 'x', retryKey: 'k' })).not.toContain('merged_multi_pr');
  expect(reasons(off, 'In Test', { at: 'T', ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' })).not.toContain('auto_transitioned');
  expect(reasons(rulesConfig(), 'In Test', { at: 'T', ok: true })).not.toContain('auto_transitioned');
  expect(reasons(rulesConfig(), 'In Test', { at: 'T', ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' })).toContain('auto_transitioned');
});

test('review item 7: an empty-rendering qaTemplate is named in the error', () => {
  // Reviewer probe P5.
  const rules = { multiPrLabel: 'multi-pr', fixVersionByBaseBranch: {}, qaTemplate: '{prBody}' };
  const r = planReadiness({ labels: [], fixVersions: ['1'], description: '' }, { title: 't', url: 'u', body: '' }, rules);
  expect(r.error).toBe('no QA instructions: autoTransition.qaTemplate rendered empty for this PR');
});

test('review item 8: the QA block is capped so a huge PR body cannot 400 the description write', () => {
  const block = qaBlock(undefined, { ...PR1, body: 'x'.repeat(50_000) })!;
  expect(block.length).toBeLessThan(QA_BLOCK_MAX + 200);
  expect(block.endsWith('... see https://gh/o/r/pull/1')).toBe(true);
  expect(hasQaInstructions(block)).toBe(true);
  expect(qaBlock(undefined, PR1)).not.toContain('... see');
});

// --- PR #182 review round 2 ---

test('review r2 item 1: a pending read-back counts the move once the card reached In Test, even if it has moved on since', async () => {
  const restore = silence();
  try {
    const pending = async () => {
      const state = readinessState({ fixVersions: ['1'], description: 'QA instructions' });
      const pre = liveStatus();
      const getIssueStatusFn = vi.fn((cfg: JiraConfig, key: string, withChanges = true) => withChanges ? pre(cfg, key) : Promise.reject(new Error('Jira 502')));
      await autoRun(state, rulesConfig(), { getIssueStatusFn, now: () => '2026-07-01T10:00:00.000Z' });
      state.snapshot!.groups = [];
      return state;
    };
    const id = 'PROJ-1@o/r#1';
    // Reviewer probe A: the board saw it In Test, then a tester moved it to QA Passed.
    const a = await pending();
    expect(a.autoTransitioned![id]).toMatchObject({ readBackPending: true, at: '2026-07-01T10:00:00.000Z' });
    const cs = kCs();
    classify(kCard({ status: 'In Test' }), kPr(), cs, a.autoTransitioned![id]!);
    await autoRun(a, rulesConfig(), { getIssueStatusFn: vi.fn().mockResolvedValue({ status: 'QA Passed', statusCategory: 'indeterminate' }) });
    expect(a.autoTransitioned![id]).toMatchObject({ ok: true, to: 'In Test', seenInTest: true });
    expect(classify(kCard({ status: 'QA Passed' }), kPr(), cs, a.autoTransitioned![id]!)).toEqual([]);
    // Not seen by the board, but the changelog has it entering In Test (Jira clock a little behind).
    const b = await pending();
    await autoRun(b, rulesConfig(), { getIssueStatusFn: vi.fn().mockResolvedValue({ status: 'QA Passed', statusCategory: 'indeterminate', statusChanges: [
      { to: 'In Test', at: '2026-07-01T09:59:30.000+0000' }, { to: 'QA Passed', at: '2026-07-01T10:01:00.000+0000' },
    ] }) });
    expect(b.autoTransitioned![id]).toMatchObject({ ok: true, to: 'In Test' });
    // An In Test entry well before the POST is not this move.
    const c = await pending();
    await autoRun(c, rulesConfig(), { getIssueStatusFn: vi.fn().mockResolvedValue({ status: 'Ready for Release', statusCategory: 'indeterminate', statusChanges: [
      { to: 'In Test', at: '2026-06-20T09:00:00.000+0000' },
    ] }) });
    expect(c.autoTransitioned![id]).toMatchObject({ ok: false, error: 'transitioned, but Jira reads the status back as Ready for Release' });
    // Seen In Test and the second read fails too: still a success.
    const d = await pending();
    classify(kCard({ status: 'In Test' }), kPr(), kCs(), d.autoTransitioned![id]!);
    await autoRun(d, rulesConfig(), { getIssueStatusFn: vi.fn().mockRejectedValue(new Error('Jira 502')) });
    expect(d.autoTransitioned![id]).toMatchObject({ ok: true, to: 'In Test' });
  } finally { restore(); }
});

test('review r2 item 2: the QA block cap never splits a surrogate pair', () => {
  // Reviewer probe B.
  for (const pad of ['a', 'ab']) {
    const block = qaBlock(undefined, { ...PR1, body: pad + '\u{1F600}'.repeat(6000) })!;
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(block), pad).toBe(false);
    expect(block.length).toBeLessThanOrEqual(QA_BLOCK_MAX);
  }
});

test('review r2 item 3: the QA block fits what the existing description leaves; too little room blocks', () => {
  const rules = rulesConfig().autoTransition!;
  const big = { ...PR1, body: 'x'.repeat(20_000) };
  const plan = planReadiness({ labels: [], fixVersions: ['1'], description: 'd'.repeat(25_000) }, big, rules);
  expect(plan.error).toBeNull();
  expect(plan.qa!.length).toBeLessThanOrEqual(DESCRIPTION_MAX - 25_000);
  expect(plan.qa!.endsWith('... see https://gh/o/r/pull/1')).toBe(true);
  expect(hasQaInstructions(plan.qa!)).toBe(true);
  const full = planReadiness({ labels: [], fixVersions: ['1'], description: 'd'.repeat(DESCRIPTION_MAX - 10) }, big, rules);
  expect(full).toMatchObject({ qa: null, error: 'no QA instructions: description too long to append QA instructions' });
});

test('review r2 item 5: the auto_transitioned FYI expires after a week', () => {
  const rec = (at: string): AutoTransitionRecord => ({ at, ok: true, from: 'In Progress', to: 'In Test', pr: 'o/r#1' });
  expect(classify(kCard({ status: 'In Test' }), kPr(), kCs(), rec('2026-07-04T00:00:00Z'))).toContain('auto_transitioned');
  expect(classify(kCard({ status: 'In Test' }), kPr(), kCs(), rec('2026-07-02T23:00:00Z'))).not.toContain('auto_transitioned');
});

test('review r2 item 6: an ack survives a retry that fails the same way with a different Jira response body', () => {
  expect(failureKind('could not set fix version 1.2: Jira 500: {"traceId":"a1"}')).toBe('could not set fix version 1.2');
  expect(failureKind('no fix version: base branch x is not in y; no QA instructions: no template')).toBe('no fix version; no QA instructions');
  const cs = kCs();
  const rec = (error: string, at: string): AutoTransitionRecord => ({ at, ok: false, error, retryKey: 'k', writeFailed: true });
  expect(classify(kCard(), kPr(), cs, rec('could not set QA instructions: Jira 500: {"traceId":"a1"}', 'T1'))).toContain('auto_transition_blocked');
  cs.acks = { auto_transition_blocked: { id: '', at: null } };
  expect(classify(kCard(), kPr(), cs, rec('could not set QA instructions: Jira 500: {"traceId":"b2"}', 'T2'))).not.toContain('auto_transition_blocked');
  expect(classify(kCard(), kPr(), cs, rec('could not set fix version 1.2: Jira 400: no such version', 'T3'))).toContain('auto_transition_blocked');
});

// --- autoTransitionStartedCards (#176) ---

const startConfig: Config = { ...baseAutoConfig, autoTransitionMerged: false, autoTransitionStarted: true };
const openRef = (key: string, number = 1): PrRef => ({ ...mergedRef(key, number), state: 'open', isDraft: true });
// One snapshot item per card, every card To Do (category new) and the
// user's unless overridden.
function startState(cards: { key: string; pr?: PrRef; card?: Partial<Card> }[]): State {
  const state = emptyState();
  const snap = emptySnapshot();
  state.lastCards = cards.map(c => lastCard({ key: c.key, status: 'To Do', statusCategory: 'new', ...c.card }));
  snap.groups.push({ status: 'To Do', items: state.lastCards.map((card, i) => ({
    key: card.key, summary: '', jiraStatus: card.status, jiraUrl: '', fixVersions: [], attention: [], newComments: [], comments: [],
    pr: cards[i]!.pr ?? null, createdAt: null, updatedAt: null, daysSinceActivity: null,
  })) });
  state.snapshot = snap;
  return state;
}
// Live stub: pre-POST reads `pre` (To Do by default), the read-back `back`.
const startLive = (pre: Record<string, unknown> = {}, back = 'In Progress') =>
  vi.fn((_cfg: JiraConfig, _key: string, withChanges = true) =>
    Promise.resolve((withChanges ? { status: 'To Do', statusCategory: 'new', statusChanges: [], ...pre } : { status: back, statusCategory: 'indeterminate' }) as LiveStatus));
const branches = (...names: string[]) => vi.fn().mockResolvedValue({ branches: names.map(name => ({ repo: 'o/r', name })), errors: [] });
const startRun = (state: State, fns: Partial<Parameters<typeof autoTransitionStartedCards>[0]> = {}) =>
  autoTransitionStartedCards({ state, loadConfigFn: () => startConfig, now: () => 'T', transitionCardFn: vi.fn().mockResolvedValue({ transitionedTo: 'In Progress' }), getIssueStatusFn: startLive(), fetchBranchesFn: branches(), ...fns });

test('autoTransitionStartedCards: an open (draft) linked PR moves a To Do card to In Progress once, read back, no branch query', async () => {
  const restore = silence();
  try {
    const state = startState([{ key: 'PROJ-1', pr: openRef('PROJ-1') }]);
    const transitionCardFn = vi.fn().mockResolvedValue({ transitionedTo: 'In Progress' });
    const fetchBranchesFn = branches();
    expect(await startRun(state, { transitionCardFn, fetchBranchesFn })).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(transitionCardFn).toHaveBeenCalledWith(startConfig.jira, 'PROJ-1', 'In Progress');
    expect(fetchBranchesFn).not.toHaveBeenCalled();
    expect(state.autoTransitioned).toEqual({ 'PROJ-1@start': { at: 'T', ok: true, from: 'To Do', to: 'In Progress', pr: 'o/r#1' } });
    // Once only: the next tick (card still To Do in a stale snapshot) does nothing.
    expect(await startRun(state, { transitionCardFn })).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
    expect(transitionCardFn).toHaveBeenCalledTimes(1);
  } finally { restore(); }
});

test('autoTransitionStartedCards: a branch naming the key starts the card, word-bounded and case-insensitive', async () => {
  const restore = silence();
  try {
    const state = startState([{ key: 'PROJ-1' }, { key: 'PROJ-2' }, { key: 'PROJ-3' }, { key: 'PROJ-4' }]);
    const transitionCardFn = vi.fn().mockResolvedValue({});
    // PROJ-12 is not PROJ-1; one branch naming two keys starts both.
    const fetchBranchesFn = branches('feature/PROJ-12-x', 'proj-1-login', 'PROJ-2_PROJ-3-shared', 'XPROJ-4-y');
    expect(await startRun(state, { transitionCardFn, fetchBranchesFn })).toEqual({ attempted: 3, succeeded: 3, failed: 0 });
    expect(fetchBranchesFn).toHaveBeenCalledTimes(1);
    expect(fetchBranchesFn).toHaveBeenCalledWith(startConfig.github, 'PROJ');
    expect(transitionCardFn.mock.calls.map(c => c[1])).toEqual(['PROJ-1', 'PROJ-2', 'PROJ-3']);
    expect(state.autoTransitioned!['PROJ-1@start']).toMatchObject({ ok: true, branch: 'o/r:proj-1-login' });
    expect(state.autoTransitioned!['PROJ-4@start']).toBeUndefined();
  } finally { restore(); }
});

test('autoTransitionStartedCards: gates (flag, writeEnabled, demo, degraded, config read) make no API call at all', async () => {
  const restore = silence();
  try {
    for (const [name, cfg, errors] of [
      ['flag off', { ...startConfig, autoTransitionStarted: false }, {}],
      ['flag absent', { ...startConfig, autoTransitionStarted: undefined }, {}],
      ['writeEnabled off', { ...startConfig, writeEnabled: false }, {}],
      ['demo', { ...startConfig, demo: true }, {}],
      ['jira degraded', startConfig, { jira: 'down' }],
      ['github degraded', startConfig, { github: 'down' }],
    ] as const) {
      const state = startState([{ key: 'PROJ-1' }, { key: 'PROJ-2', pr: openRef('PROJ-2') }]);
      state.snapshot!.errors = { jira: null, github: null, ...errors };
      const fns = { transitionCardFn: vi.fn(), getIssueStatusFn: vi.fn(), fetchBranchesFn: vi.fn() };
      expect(await startRun(state, { ...fns, loadConfigFn: () => cfg as Config }), name).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
      for (const fn of Object.values(fns)) expect(fn, name).not.toHaveBeenCalled();
    }
    const fns = { transitionCardFn: vi.fn(), getIssueStatusFn: vi.fn(), fetchBranchesFn: vi.fn() };
    await startRun(startState([{ key: 'PROJ-1' }]), { ...fns, loadConfigFn: () => { throw new Error('gone'); } });
    for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
  } finally { restore(); }
});

test('autoTransitionStartedCards: only the user\'s not-started cards of the project are candidates', async () => {
  const restore = silence();
  try {
    const pr = (key: string) => openRef(key);
    const state = startState([
      { key: 'PROJ-1', pr: pr('PROJ-1'), card: { status: 'In Progress', statusCategory: 'indeterminate' } },
      { key: 'PROJ-2', pr: pr('PROJ-2'), card: { status: 'Blocked', statusCategory: 'new' } },
      { key: 'PROJ-3', pr: pr('PROJ-3'), card: { status: 'Done', statusCategory: 'done' } },
      { key: 'PROJ-4', pr: pr('PROJ-4'), card: { assigneeId: 'someone-else' } },
      { key: 'OTHER-5', pr: pr('OTHER-5') },
      { key: 'PROJ-6', pr: { ...pr('PROJ-6'), state: 'merged' } },
      { key: 'PROJ-7', pr: { ...pr('PROJ-7'), state: 'closed' } },
      { key: 'PROJ-8', pr: pr('PROJ-8'), card: { status: 'Assigned', statusCategory: 'new', assigneeId: 'id' } },
    ]);
    const transitionCardFn = vi.fn().mockResolvedValue({});
    await startRun(state, { transitionCardFn });
    // A merged or closed PR is not work starting; with no branch either, nothing.
    expect(transitionCardFn.mock.calls.map(c => c[1])).toEqual(['PROJ-8']);
  } finally { restore(); }
});

test('autoTransitionStartedCards: live re-check skips a card a human started, or one that was In Progress before', async () => {
  const restore = silence();
  try {
    for (const [pre, reason] of [
      [{ status: 'In Progress', statusCategory: 'indeterminate' }, 'status changed: To Do -> In Progress'],
      [{ status: 'Blocked', statusCategory: 'new' }, 'status changed: To Do -> Blocked'],
      [{ statusChanges: [{ to: 'In Progress', at: 'A' }, { to: 'To Do', at: 'B' }] }, 'already went to In Progress (A); not moving it again'],
      [{ statusChanges: [{ to: 'Done', at: 'A' }, { to: 'To Do', at: 'B' }] }, 'already went to Done (A); not moving it again'],
    ] as const) {
      const state = startState([{ key: 'PROJ-1', pr: openRef('PROJ-1') }]);
      const transitionCardFn = vi.fn();
      expect(await startRun(state, { transitionCardFn, getIssueStatusFn: startLive(pre) })).toEqual({ attempted: 1, succeeded: 0, failed: 0 });
      expect(transitionCardFn).not.toHaveBeenCalled();
      expect(state.autoTransitioned!['PROJ-1@start']).toEqual({ at: 'T', ok: false, skipped: true, error: reason });
    }
    // New -> Assigned since the snapshot is still not started: it moves.
    const state = startState([{ key: 'PROJ-1', pr: openRef('PROJ-1') }]);
    expect(await startRun(state, { getIssueStatusFn: startLive({ status: 'Assigned', statusChanges: [{ to: 'Assigned', at: 'A' }] }) })).toMatchObject({ succeeded: 1 });
    // A failed live GET posts nothing and records nothing: retried next tick.
    const retry = startState([{ key: 'PROJ-1', pr: openRef('PROJ-1') }]);
    const transitionCardFn = vi.fn();
    await startRun(retry, { transitionCardFn, getIssueStatusFn: vi.fn().mockRejectedValue(new Error('Jira 503')) });
    expect(transitionCardFn).not.toHaveBeenCalled();
    expect(retry.autoTransitioned).toEqual({});
  } finally { restore(); }
});

test('autoTransitionStartedCards: a failed POST or a read-back elsewhere is recorded once; an unreadable read-back settles next tick', async () => {
  const restore = silence();
  try {
    const failed = startState([{ key: 'PROJ-1', pr: openRef('PROJ-1') }]);
    expect(await startRun(failed, { transitionCardFn: vi.fn().mockRejectedValue(new Error('no transition to "In Progress" available')) })).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
    expect(failed.autoTransitioned!['PROJ-1@start']).toEqual({ at: 'T', ok: false, error: 'no transition to "In Progress" available', from: 'To Do', pr: 'o/r#1' });

    const elsewhere = startState([{ key: 'PROJ-1' }]);
    expect(await startRun(elsewhere, { fetchBranchesFn: branches('PROJ-1'), getIssueStatusFn: startLive({}, 'Selected for Development') })).toMatchObject({ failed: 1 });
    expect(elsewhere.autoTransitioned!['PROJ-1@start']).toMatchObject({ ok: false, to: 'Selected for Development', branch: 'o/r:PROJ-1', error: 'transitioned, but Jira reads the status back as Selected for Development' });

    const pending = startState([{ key: 'PROJ-1', pr: openRef('PROJ-1') }]);
    let reads = 0;
    const getIssueStatusFn = vi.fn((_c: JiraConfig, _k: string, withChanges = true) => {
      if (!withChanges) return Promise.reject(new Error('Jira 503'));
      return Promise.resolve({ status: reads++ ? 'In Progress' : 'To Do', statusCategory: 'new', statusChanges: [] } as LiveStatus);
    });
    expect(await startRun(pending, { getIssueStatusFn })).toEqual({ attempted: 1, succeeded: 0, failed: 0 });
    expect(pending.autoTransitioned!['PROJ-1@start']).toMatchObject({ readBackPending: true });
    // The merged rule leaves the auto-start pending record alone.
    await autoRun(pending, rulesConfig(), { getIssueStatusFn });
    expect(pending.autoTransitioned!['PROJ-1@start']).toMatchObject({ readBackPending: true });
    expect(await startRun(pending, { getIssueStatusFn })).toEqual({ attempted: 0, succeeded: 1, failed: 0 });
    expect(pending.autoTransitioned!['PROJ-1@start']).toEqual({ at: 'T', ok: true, from: 'To Do', pr: 'o/r#1', to: 'In Progress' });
  } finally { restore(); }
});

test('autoTransitionStartedCards: a failed branch lookup is logged, not thrown; PR-linked cards still move', async () => {
  const restore = silence();
  try {
    const state = startState([{ key: 'PROJ-1' }, { key: 'PROJ-2', pr: openRef('PROJ-2') }]);
    const fetchBranchesFn = vi.fn().mockResolvedValue({ branches: [], errors: ['o/r: GitHub 500'] });
    expect(await startRun(state, { fetchBranchesFn })).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(state.autoTransitioned!['PROJ-1@start']).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith('auto-transition: branch lookup failed — o/r: GitHub 500');
  } finally { restore(); }
});

test('autoTransitionCards runs both rules, each behind its own flag', async () => {
  const restore = silence();
  try {
    const state = startState([{ key: 'PROJ-1', pr: openRef('PROJ-1') }]);
    const merged = stateWithMergedCard('PROJ-9');
    state.snapshot!.groups.push(...merged.snapshot!.groups);
    const transitionCardFn = vi.fn().mockResolvedValue({});
    const getIssueStatusFn = vi.fn((_c: JiraConfig, key: string, withChanges = true) => Promise.resolve((key === 'PROJ-9'
      ? (withChanges ? { ...READY, status: 'In Progress', statusCategory: 'indeterminate' } : { status: 'In Test' })
      : (withChanges ? { status: 'To Do', statusCategory: 'new' } : { status: 'In Progress' })) as LiveStatus));
    const both = { ...startConfig, autoTransitionMerged: true };
    expect(await autoTransitionCards({ state, loadConfigFn: () => both, now: () => 'T', transitionCardFn, getIssueStatusFn, fetchBranchesFn: branches() }))
      .toEqual({ attempted: 2, succeeded: 2, failed: 0 });
    expect(transitionCardFn.mock.calls.map(c => [c[1], c[2]])).toEqual([['PROJ-9', 'In Test'], ['PROJ-1', 'In Progress']]);
  } finally { restore(); }
});

test('auto-start outcomes on the board: a quiet trail event on success, an ackable decision on failure, nothing with the flag off', async () => {
  const { buildSnapshot } = await import('./refresh.ts');
  const cfg = { ...startConfig, github: { ...baseAutoConfig.github, repos: ['o/r'] } };
  const card = (status: string, statusCategory: Card['statusCategory']) => lastCard({ status, statusCategory });
  const view = (state: State, status: string, statusCategory: Card['statusCategory'] = 'new', config: Config = cfg) => {
    state.snapshot = buildSnapshot({ cards: [card(status, statusCategory)], prs: [], state, config, errors: {} });
    const item = state.snapshot.groups.flatMap(g => g.items).find(i => i.key === 'PROJ-1')!;
    return { queue: state.snapshot.queue.filter(e => e.key === 'PROJ-1').map(e => [e.reason, e.title, e.detail]), trail: item.trail?.map(e => e.text) };
  };
  const at = new Date(Date.now() - 3_600_000).toISOString();

  const state = emptyState();
  state.autoTransitioned = { 'PROJ-1@start': { at, ok: true, from: 'To Do', to: 'In Progress', branch: 'o/r:PROJ-1-x' } };
  expect(view(state, 'In Progress', 'indeterminate')).toEqual({ queue: [], trail: ['devhud moved to In Progress'] });

  state.autoTransitioned = { 'PROJ-1@start': { at, ok: false, error: 'no transition to "In Progress" available; available: Done', from: 'To Do', pr: 'o/r#1' } };
  expect(view(state, 'To Do').queue).toEqual([['auto_start_blocked', 'PROJ-1 not moved to In Progress: needs a decision', 'no transition to "In Progress" available; available: Done']]);
  expect(view(state, 'To Do', 'new', { ...cfg, autoTransitionStarted: false }).queue).toEqual([]);
  // Moot once the card leaves To Do by any hand.
  expect(view(state, 'In Progress', 'indeterminate').queue).toEqual([]);
  // A read-back elsewhere asks while the card sits there.
  state.autoTransitioned = { 'PROJ-1@start': { at, ok: false, error: 'transitioned, but Jira reads the status back as Triage', from: 'To Do', to: 'Triage', pr: 'o/r#1' } };
  expect(view(state, 'Triage', 'new').queue.map(e => e[0])).toEqual(['auto_start_blocked']);
  // Acked: stays hidden for this failure.
  const { applyAction } = await import('./actions.ts');
  expect(applyAction({ state, config: cfg, type: 'ack', key: 'PROJ-1', reason: 'auto_start_blocked' })).toMatchObject({ ok: true });
  expect(view(state, 'Triage', 'new').queue).toEqual([]);
  // Skips and pending read-backs ask for nothing.
  for (const rec of [{ at, ok: false, skipped: true, error: 'status changed' }, { at, ok: false, readBackPending: true, from: 'To Do' }]) {
    const s = emptyState();
    s.autoTransitioned = { 'PROJ-1@start': rec };
    expect(view(s, 'To Do').queue).toEqual([]);
  }
});
