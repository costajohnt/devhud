import { test, expect, vi } from 'vitest';
import { loadState, saveState, cardState, emptyState, emptySnapshot } from './state.ts';
import { buildSnapshot } from './refresh.ts';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Config } from './types.ts';

const p = join(mkdtempSync(join(tmpdir(), 'jd-')), 'state.json');

test('fresh state when file missing', () => {
  const s = loadState(p);
  expect(s.cards).toEqual({});
  expect(s.doneCelebrated).toEqual([]);
  expect(s.lastCards).toBeNull();
  expect(s.lastPrs).toBeNull();
  expect(s.prLog).toEqual({});
});

test('round-trips and creates card entries', () => {
  const s = loadState(p);
  cardState(s, 'PROJ-1').lastSeenJira = 'in_qa';
  saveState(p, s);
  const s2 = loadState(p);
  expect(s2.cards['PROJ-1'].lastSeenJira).toBe('in_qa');
});

test('emptyState().cards has a null prototype, and JSON.stringify still serializes it normally', () => {
  const s = emptyState();
  expect(Object.getPrototypeOf(s.cards)).toBeNull();
  cardState(s, 'PROJ-1').lastSeenJira = 'in_qa';
  const json = JSON.stringify(s);
  expect(JSON.parse(json).cards['PROJ-1'].lastSeenJira).toBe('in_qa');
});

test('loadState re-establishes a null prototype on cards after JSON.parse (which always produces a normal-prototype object)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const s1 = emptyState();
  cardState(s1, 'PROJ-1').lastSeenJira = 'in_qa';
  saveState(path, s1);
  const s2 = loadState(path);
  expect(Object.getPrototypeOf(s2.cards)).toBeNull();
  expect(s2.cards['PROJ-1']!.lastSeenJira).toBe('in_qa');
});

test('loadState warns and falls back to .bak on a corrupt main file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const good = emptyState();
  cardState(good, 'PROJ-9').lastSeenJira = 'in_qa';
  writeFileSync(path + '.bak', JSON.stringify(good));
  writeFileSync(path, '{ not json');
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const s = loadState(path);
  expect(s.cards['PROJ-9'].lastSeenJira).toBe('in_qa');
  expect(warnSpy).toHaveBeenCalled();
  warnSpy.mockRestore();
});

test('saveState skips rotating a corrupt current file, protecting the existing .bak', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const good = emptyState();
  cardState(good, 'GOOD').lastSeenJira = 'in_qa';
  writeFileSync(path + '.bak', JSON.stringify(good));
  writeFileSync(path, '{ not json');
  const s = emptyState();
  cardState(s, 'NEW').lastSeenJira = 'in_progress';
  saveState(path, s);
  expect(JSON.parse(readFileSync(path + '.bak', 'utf8')).cards.GOOD.lastSeenJira).toBe('in_qa');
  expect(JSON.parse(readFileSync(path, 'utf8')).cards.NEW.lastSeenJira).toBe('in_progress');
});

test('loadState migrates legacy celebrated/mergedTotal into prLog, and saving drops both keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  writeFileSync(path, JSON.stringify({ ...emptyState(), prLog: undefined, mergedTotal: 2, celebrated: ['org/repo#42', { id: 'org/repo#43', at: '2026-01-01T00:00:00Z' }] }));
  const s = loadState(path);
  expect(s.prLog).toEqual({
    'org/repo#42': { id: 'org/repo#42', repo: 'org/repo', openedAt: null, mergedAt: null, closedAt: null },
    'org/repo#43': { id: 'org/repo#43', repo: 'org/repo', openedAt: null, mergedAt: '2026-01-01T00:00:00Z', closedAt: null },
  });
  saveState(path, s);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  expect(saved).not.toHaveProperty('celebrated');
  expect(saved).not.toHaveProperty('mergedTotal');
  expect(Object.keys(saved.prLog)).toEqual(['org/repo#42', 'org/repo#43']);
});

test('loadState tolerates a state file with no prLog field (pre-existing states)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  writeFileSync(path, JSON.stringify({ ...emptyState(), prLog: undefined }));
  const s = loadState(path);
  expect(s.prLog).toEqual({});
});

test('loadState backfills prLog from celebrated entries missing from it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  writeFileSync(path, JSON.stringify({ ...emptyState(), prLog: undefined, celebrated: [{ id: 'org/repo#42', at: '2026-01-01T00:00:00Z' }] }));
  const s = loadState(path);
  expect(s.prLog['org/repo#42']).toEqual({
    id: 'org/repo#42', repo: 'org/repo', openedAt: null, mergedAt: '2026-01-01T00:00:00Z', closedAt: null,
  });
});

test('loadState backfill does not clobber an existing prLog entry for the same id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const state = {
    ...emptyState(),
    celebrated: [{ id: 'org/repo#42', at: '2026-01-01T00:00:00Z' }],
    prLog: { 'org/repo#42': { id: 'org/repo#42', repo: 'org/repo', openedAt: '2025-12-01T00:00:00Z', mergedAt: '2026-01-01T00:00:00Z', closedAt: null } },
  };
  writeFileSync(path, JSON.stringify(state));
  const s = loadState(path);
  expect(s.prLog['org/repo#42'].openedAt).toBe('2025-12-01T00:00:00Z');
});

// #171: a pre-groups state.json (snapshot.buckets plus todo/blocked, pinned
// items, card pins) must load, regroup its board by status and keep the
// queue's inputs.
test('loadState migrates a bucket-era state file: groups rebuilt, pins dropped, nothing crashes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const old = (key: string, jiraStatus: string, bucket: string) => ({
    key, summary: key, jiraStatus, jiraUrl: '', bucket, attention: bucket === 'needs_attention' ? ['merged_not_in_test'] : [],
    newComments: [], comments: [], pr: null, createdAt: null, updatedAt: null, daysSinceActivity: null, pinned: bucket === 'in_qa', pinnedAt: null,
  });
  const { groups: _groups, ...snap } = emptySnapshot();
  writeFileSync(path, JSON.stringify({
    cards: { 'P-1': { lastSeenPr: null, lastSeenJira: null, override: 'in_qa', overrideAt: '2026-07-01T00:00:00Z', lastStatus: 'In Test', ackedReasons: ['ci_failing'] } },
    snapshot: {
      ...snap,
      buckets: {
        needs_attention: [old('P-2', 'In Progress', 'needs_attention')], in_progress: [old('P-3', 'In Progress', 'in_progress')],
        self_review: [], waiting_review: [old('P-4', 'Code Review', 'waiting_review')], mergeable: [], qa_ready: [], in_qa: [old('P-1', 'In Test', 'in_qa')],
        junk: 'not a list',
      },
      todo: [{ key: 'P-5', summary: '', jiraUrl: '', createdAt: null }], blocked: [],
    },
  }));
  const s = loadState(path);
  expect(s.snapshot!.groups.map(g => [g.status, g.items.map(i => i.key)])).toEqual([
    ['In Progress', ['P-2', 'P-3']], ['Code Review', ['P-4']], ['In Test', ['P-1']],
  ]);
  expect(s.snapshot).not.toHaveProperty('buckets');
  expect(s.snapshot).not.toHaveProperty('todo');
  expect(s.snapshot).not.toHaveProperty('blocked');
  expect(s.cards['P-1']).toEqual({ lastSeenPr: null, lastSeenJira: null, acks: { ci_failing: { id: '', at: null } } });
  // Saving writes none of the legacy keys back.
  saveState(path, s);
  const saved = readFileSync(path, 'utf8');
  for (const k of ['"buckets"', '"bucket"', '"pinned"', '"override"', '"overrideAt"', '"lastStatus"', '"todo":', '"blocked":', '"ackedReasons"']) expect(saved).not.toContain(k);
});

test('loadState gives a snapshot with neither groups nor buckets an empty board', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const { groups: _groups, ...snap } = emptySnapshot();
  writeFileSync(path, JSON.stringify({ cards: {}, snapshot: { ...snap, buckets: null } }));
  expect(loadState(path).snapshot!.groups).toEqual([]);
});

test('loadState hydrates a missing snapshot.filed the same way', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const raw = emptyState();
  raw.snapshot = emptySnapshot();
  delete (raw.snapshot as { filed?: unknown }).filed;
  writeFileSync(path, JSON.stringify(raw));
  expect(loadState(path).snapshot!.filed).toEqual([]);
});

// 0.3.0 removed the pre-#172 `queue` alias: nothing writes it, but a state
// file saved before #172 (only `queue`) still loads into needsAttention.
test('an old snapshot with only queue loads into needsAttention; queue is never written back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const { needsAttention: _na, ...snap } = emptySnapshot();
  const entry = { id: 'P-1:ci_failing', kind: 'card', key: 'P-1', reason: 'ci_failing', priority: 2, title: 'CI failing', detail: null, url: 'https://gh/pr/1', summary: '', at: null };
  writeFileSync(path, JSON.stringify({ cards: {}, snapshot: { ...snap, queue: [entry] } }));
  const s = loadState(path);
  expect(s.snapshot!.needsAttention).toEqual([entry]);
  expect(s.snapshot).not.toHaveProperty('queue');
  saveState(path, s);
  expect(readFileSync(path, 'utf8')).not.toContain('"queue"');
  expect(emptySnapshot()).not.toHaveProperty('queue');
});

test('emptySnapshot() has the same top-level keys as a real buildSnapshot payload', () => {
  const config: Config = { jira: { projectKey: 'PROJ', accountId: 'me', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } }, github: { username: 'me', org: 'o', token: '', repos: [] }, port: 3010, demo: false, writeEnabled: false };
  const real = buildSnapshot({ cards: [], prs: [], state: emptyState(), config, errors: {} });
  expect(Object.keys(emptySnapshot()).sort()).toEqual(Object.keys(real).sort());
});

test('saveState rotates the previous file to .bak before writing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  const s1 = emptyState();
  cardState(s1, 'A').lastSeenJira = 'in_progress';
  saveState(path, s1);
  const s2 = emptyState();
  cardState(s2, 'B').lastSeenJira = 'in_qa';
  saveState(path, s2);
  expect(JSON.parse(readFileSync(path + '.bak', 'utf8')).cards.A.lastSeenJira).toBe('in_progress');
  expect(JSON.parse(readFileSync(path, 'utf8')).cards.B.lastSeenJira).toBe('in_qa');
});

test('loadState drops a malformed (non-array) ackedReasons and resets malformed acks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  writeFileSync(path, JSON.stringify({ cards: {
    'P-1': { lastSeenPr: null, lastSeenJira: null, override: null, overrideAt: null, ackedReasons: 'ci_failing' },
    'P-2': { lastSeenPr: null, lastSeenJira: null, acks: ['ci_failing'] },
  } }));
  const s = loadState(path);
  expect(s.cards['P-1']).toEqual({ lastSeenPr: null, lastSeenJira: null });
  expect(s.cards['P-2']!.acks).toBeNull();
});

// #172: pre-#172 acks become event-scoped acks. The two auto-transition
// reasons keep the event they were scoped to (same id format); the rest
// record '' and adopt the current event on the next healthy refresh unless
// it is newer than the last snapshot's data (#184 review), so an upgrade
// re-raises nothing that was acked. Card-less PR acks migrate too.
test('loadState migrates ackedReasons and autoTransitionEvent to event-scoped acks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  writeFileSync(path, JSON.stringify({
    cards: { 'P-1': { lastSeenPr: null, lastSeenJira: null, ackedReasons: ['ci_failing', 'merged_multi_pr', 'missing_fix_version', 7], autoTransitionEvent: 'P-1@o/r#4|multi-pr' } },
    ownPrs: { 'o/r#4': { lastSeenPr: null, ackedReasons: ['ready_to_merge'] } },
    snapshot: { updatedAt: '2026-07-05T00:00:00Z', dataAsOf: '2026-07-04T00:00:00Z', errors: { jira: null, github: null }, groups: [] },
  }));
  const s = loadState(path);
  const at = '2026-07-04T00:00:00Z';
  // missing_fix_version is no longer a reason: applyAcks drops it on the next refresh.
  expect(s.cards['P-1']).toEqual({ lastSeenPr: null, lastSeenJira: null, acks: { ci_failing: { id: '', at }, merged_multi_pr: { id: 'P-1@o/r#4|multi-pr', at }, missing_fix_version: { id: '', at } } });
  expect(s.ownPrs!['o/r#4']).toEqual({ lastSeenPr: null, acks: { ready_to_merge: { id: '', at } } });
});

test('loadState drops a null card entry without discarding the rest of the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const path = join(dir, 'state.json');
  writeFileSync(path, JSON.stringify({ lastRefreshAt: '2026-07-08T00:00:00Z', cards: { 'P-1': null, 'P-2': { lastSeenPr: null, lastSeenJira: 'in_qa' } } }));
  const s = loadState(path);
  expect(s.cards['P-1']).toBeUndefined();
  expect(s.cards['P-2']!.lastSeenJira).toBe('in_qa');
  expect(s.lastRefreshAt).toBe('2026-07-08T00:00:00Z');
});

// --- crash durability: state.json must never be absent mid-save ---

// Contract check, not a regression guard: copy-vs-rename differs only in
// what a crash mid-save leaves behind, which isn't observable from outside.
// The recovery test below is what actually holds that fix in place.
test('saveState leaves both a live state.json and a prior-generation .bak', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-durable-'));
  const path = join(dir, 'state.json');
  const s = emptyState();
  cardState(s, 'PROJ-1').lastSeenJira = 'in_qa';
  saveState(path, s);
  expect(existsSync(path)).toBe(true);

  cardState(s, 'PROJ-2').lastSeenJira = 'mergeable';
  saveState(path, s);

  expect(existsSync(path)).toBe(true);
  expect(existsSync(path + '.bak')).toBe(true);
  const bak = JSON.parse(readFileSync(path + '.bak', 'utf8')) as { cards: Record<string, { lastSeenJira?: string | null }> };
  expect(bak.cards['PROJ-1']?.lastSeenJira).toBe('in_qa'); // .bak holds the prior generation
  expect(bak.cards['PROJ-2']).toBeUndefined();
  expect(loadState(path).cards['PROJ-2']?.lastSeenJira).toBe('mergeable');
});

test('loadState recovers from .bak when state.json is missing entirely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-recover-'));
  const path = join(dir, 'state.json');
  const s = emptyState();
  cardState(s, 'PROJ-9').lastSeenJira = 'qa_ready';
  saveState(path, s);
  saveState(path, s); // second save populates .bak

  // Simulate a crash that left only the backup behind.
  rmSync(path);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(loadState(path).cards['PROJ-9']?.lastSeenJira).toBe('qa_ready');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('recovered from'));
  } finally {
    warn.mockRestore();
  }
});

test('a genuinely first-run load stays silent and empty', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'jd-firstrun-')), 'state.json');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(loadState(path).cards).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test('loadState defaults the write-back ledgers for pre-existing or hand-mangled state files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jd-'));
  const p = join(dir, 'state.json');
  writeFileSync(p, JSON.stringify({ cards: {} }));
  const old = loadState(p);
  expect(old.autoTransitioned).toEqual({});
  expect(old.postedCommentIds).toEqual([]);
  writeFileSync(p, JSON.stringify({ cards: {}, autoTransitioned: ['junk'], postedCommentIds: 'nope' }));
  const bad = loadState(p);
  expect(bad.autoTransitioned).toEqual({});
  expect(bad.postedCommentIds).toEqual([]);
  writeFileSync(p, JSON.stringify({ cards: {}, autoTransitioned: { 'P-1@o/r#1': { at: 'x', ok: true } }, postedCommentIds: ['1', 2] }));
  const good = loadState(p);
  expect(good.autoTransitioned).toEqual({ 'P-1@o/r#1': { at: 'x', ok: true } });
  expect(good.postedCommentIds).toEqual(['1']);
});

test.skipIf(process.platform === 'win32')('saveState writes state.json and .bak owner-only, tightening existing 0644 files (L6)', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'jd-mode-')), 'state.json');
  const mode = (f: string) => statSync(f).mode & 0o777;
  // Pre-existing world-readable files, plus a stale temp file from a crash.
  writeFileSync(path, JSON.stringify(emptyState()), { mode: 0o644 });
  writeFileSync(path + '.bak', JSON.stringify(emptyState()), { mode: 0o644 });
  writeFileSync(path + '.tmp', 'junk', { mode: 0o644 });
  saveState(path, emptyState());
  expect(mode(path)).toBe(0o600);
  expect(mode(path + '.bak')).toBe(0o600);
  expect(existsSync(path + '.tmp')).toBe(false);
  // Fresh directory: created owner-only too.
  const fresh = join(mkdtempSync(join(tmpdir(), 'jd-mode-')), 'state.json');
  saveState(fresh, emptyState());
  saveState(fresh, emptyState());
  expect(mode(fresh)).toBe(0o600);
  expect(mode(fresh + '.bak')).toBe(0o600);
});
