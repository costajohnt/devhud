import { test, expect } from 'vitest';
import { applyAction } from './actions.ts';
import { emptyState, cardState } from './state.ts';
import type { Config, Snapshot } from './types.ts';

const config: Config = {
  jira: { projectKey: 'PROJ', accountId: 'me', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } },
  github: { username: 'u', org: 'o', token: '', repos: [] },
  port: 3010, demo: false, writeEnabled: false,
};

// applyAction's result is a discriminated union ({ok:true,jiraStatus} | {error,status});
// tests below probe both branches, so assertions cast to this loose shape
// rather than narrowing with `'error' in result` at every call site.
type LooseResult = { ok?: true; jiraStatus?: string | null; error?: string; status?: number };

function stateWithItem(overrides: Partial<Snapshot> = {}) {
  const state = emptyState();
  state.snapshot = {
    updatedAt: '2026-07-01T00:00:00Z',
    errors: { jira: null, github: null }, needsAttention: [], reviewRequests: [],
    groups: [{
      status: 'In Progress',
      items: [{
        key: 'P-1', summary: 'S', jiraStatus: 'In Progress', jiraUrl: 'https://x/browse/P-1',
        attention: ['ci_failing'], events: { ci_failing: { id: 'sha1', at: null, actor: null } }, newComments: [{ source: 'github', author: 'a', body: 'b', createdAt: null }],
        comments: [], pr: null, createdAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-01T00:00:00Z', daysSinceActivity: 0,
      }],
    }],
    filed: [], unlinkedPrs: [],
    doneCards: [], doneTotal: 0, newlyDone: [], recentActivity: [],
    prLog: [],
    ...overrides,
  };
  return state;
}

const p1 = (state: ReturnType<typeof stateWithItem>) => state.snapshot!.groups[0]!.items[0]!;

// The board is grouped by Jira status (#171): an ack clears the card's
// flags in place and never moves it.
test('ack clears attention/newComments in place and reports the card status', () => {
  const state = stateWithItem();
  const result = applyAction({ state, config, type: 'ack', key: 'P-1' });
  expect(result).toEqual({ ok: true, jiraStatus: 'In Progress' });
  expect(state.snapshot!.groups.map(g => g.items.map(i => i.key))).toEqual([['P-1']]);
  expect(p1(state).attention).toEqual([]);
  expect(p1(state).newComments).toEqual([]);
  expect(cardState(state, 'P-1').lastSeenPr).toBe('2026-07-01T00:00:00Z');
});

test('a per-reason ack clears only that reason and keeps the card where it is', () => {
  const state = stateWithItem();
  p1(state).attention = ['merged_not_in_test', 'new_pr_comments'];
  const result = applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'new_pr_comments' });
  expect(result).toEqual({ ok: true, jiraStatus: 'In Progress' });
  expect(p1(state).attention).toEqual(['merged_not_in_test']);
  expect(p1(state).newComments).toEqual([]);
  expect(state.snapshot!.needsAttention.map(e => e.id)).toEqual(['P-1:merged_not_in_test']);
  // The pre-#172 `queue` alias is gone (0.3.0).
  expect(state.snapshot).not.toHaveProperty('queue');
});

// Manual pins went with the bucket board (#171).
test('move and unpin are no longer actions', () => {
  const state = stateWithItem();
  for (const type of ['move', 'unpin', 'delete']) {
    const result = applyAction({ state, config, type, key: 'P-1' }) as LooseResult;
    expect(result.error).toBe('unknown action type');
    expect(result.status).toBe(400);
  }
});

test('ack on a key not present in the current snapshot is a no-op that still succeeds', () => {
  const state = stateWithItem();
  const ack = applyAction({ state, config, type: 'ack', key: 'GHOST-1' });
  expect(ack).toEqual({ ok: true, jiraStatus: null });
  // Horizon still recorded even though there's nothing on the board.
  expect(cardState(state, 'GHOST-1').lastSeenPr).not.toBeNull();
});

test('applyAction works with no snapshot yet (state.snapshot is null)', () => {
  const state = emptyState();
  const result = applyAction({ state, config, type: 'ack', key: 'P-1' });
  expect(result).toEqual({ ok: true, jiraStatus: null });
});

test('applyAction rejects prototype-pollution key names before ever reaching cardState', () => {
  const state = stateWithItem();
  for (const badKey of ['__proto__', 'constructor', 'prototype']) {
    const result = applyAction({ state, config, type: 'ack', key: badKey });
    expect(result).toEqual({ error: `key "${badKey}" is not allowed`, status: 400 });
  }
  // The sharpest check: Object.prototype itself must be untouched. Before
  // the guard, `state.cards['__proto__'] ??= {...}` read back the live
  // Object.prototype (never nullish, so `??=` never assigned) and
  // subsequent `cs.lastSeenPr = horizon` landed as a real own-property on
  // Object.prototype, inherited by every plain object in the process.
  expect(({} as Record<string, unknown>).lastSeenPr).toBeUndefined();
  expect(Object.keys(state.cards)).toEqual([]);
});

test('applyAction rejects a falsy or non-string key before touching state (covers all transports)', () => {
  const state = stateWithItem();
  for (const badKey of [undefined, null, '', 0, {}, ['P-1']]) {
    const result = applyAction({ state, config, type: 'ack', key: badKey });
    expect(result).toEqual({ error: 'key is required and must be a non-empty string', status: 400 });
  }
  // Nothing got written into state.cards for any of these.
  expect(Object.keys(state.cards)).toEqual([]);
});

test('ack records each state reason with the event it was shown for', () => {
  const state = stateWithItem();
  applyAction({ state, config, type: 'ack', key: 'P-1' });
  expect(cardState(state, 'P-1').acks).toEqual({ ci_failing: { id: 'sha1', at: '2026-07-01T00:00:00Z' } });
});

test('ack merges into prior acks instead of overwriting them; no event id records empty', () => {
  const state = stateWithItem();
  cardState(state, 'P-1').acks = { merged_not_in_test: { id: 'o/r#1', at: null } };
  p1(state).attention = ['ci_failing', 'ready_to_merge'];
  applyAction({ state, config, type: 'ack', key: 'P-1' });
  expect(cardState(state, 'P-1').acks).toEqual({ merged_not_in_test: { id: 'o/r#1', at: null }, ci_failing: { id: 'sha1', at: '2026-07-01T00:00:00Z' }, ready_to_merge: { id: '', at: '2026-07-01T00:00:00Z' } });
});

test('ack with only comment-based attention records no acks', () => {
  const state = stateWithItem();
  p1(state).attention = ['new_pr_comments'];
  applyAction({ state, config, type: 'ack', key: 'P-1' });
  expect(cardState(state, 'P-1').acks).toBeNull();
});

test('applyAction validates type, key format and reason before creating any state entry (L4)', () => {
  const state = stateWithItem();
  const cases: Array<[string, unknown, string | undefined, string]> = [
    ['ack', 'not a key', undefined, 'key must be a Jira issue key like PROJ-123'],
    ['ack', 'PROJ-1/../x', undefined, 'key must be a Jira issue key like PROJ-123'],
    ['ack', 'PROJ', undefined, 'key must be a Jira issue key like PROJ-123'],
    ['delete', 'PROJ-7', undefined, 'unknown action type'],
    ['', 'PROJ-7', undefined, 'unknown action type'],
    ['move', 'PROJ-7', undefined, 'unknown action type'],
    ['ack', 'PROJ-7', 'nope', 'reason must be one of changes_requested, qa_rejected, ci_failing, review_requested, review_new_commits, review_reply, new_pr_comments, new_jira_comments, ready_to_merge, status_changed, auto_transition_blocked, auto_start_blocked, merged_multi_pr, merged_not_in_test, auto_transitioned'],
  ];
  for (const [type, key, reason, error] of cases) {
    expect(applyAction({ state, config, type, key, reason })).toEqual({ error, status: 400 });
  }
  expect(Object.keys(state.cards)).toEqual([]);
});

// #222: a Done from a tab whose board differs from the server's must not
// report success while changing nothing.
test('a comment-reason ack advances the watermark even when the server snapshot does not list the reason', () => {
  const state = stateWithItem();
  expect(p1(state).attention).not.toContain('new_jira_comments');
  const r = applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'new_jira_comments' });
  expect(r).toEqual({ ok: true, jiraStatus: 'In Progress' });
  expect(cardState(state, 'P-1').lastSeenJira).toBe('2026-07-01T00:00:00Z');
  // The other source's watermark and the card's state reasons are untouched.
  expect(cardState(state, 'P-1').lastSeenPr).toBeNull();
  expect(p1(state).attention).toEqual(['ci_failing']);
});

test('a state-reason ack the card does not show, or an off-board card, reports applied: false', () => {
  const state = stateWithItem();
  expect(applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'changes_requested' })).toEqual({ ok: true, jiraStatus: 'In Progress', applied: false });
  expect(applyAction({ state, config, type: 'ack', key: 'P-9', reason: 'new_jira_comments' })).toEqual({ ok: true, jiraStatus: null, applied: false });
  expect(cardState(state, 'P-1').acks ?? null).toBeNull();
  expect(cardState(state, 'P-9').lastSeenJira).toBeNull();
});
