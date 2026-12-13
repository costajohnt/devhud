import { test, expect } from 'vitest';
import { applyAction } from './actions.ts';
import { entryFingerprint, hideAckedEntries, pruneEntryAcks } from './entry-acks.ts';
import { emptyState } from './state.ts';
import type { Config, QueueEntry } from './types.ts';

const config: Config = {
  jira: { projectKey: 'PROJ', accountId: 'me', statuses: { todo: 'To Do', inTest: 'In Test', done: 'Done' } },
  github: { username: 'u', org: 'o', token: '', repos: [] },
  port: 3010, demo: false, writeEnabled: false,
};

// An entry from a source actions.ts knows nothing about (#203).
const custom = (o: Partial<QueueEntry> = {}): QueueEntry => ({
  id: 'linear:ABC:triage', source: 'linear', cardKey: null, kind: 'pr', key: 'linear:ABC', summary: 's', reason: 'triage',
  priority: 5, title: 'Triage ABC', detail: null, url: 'https://linear/ABC', at: '2026-07-01T00:00:00Z', eventId: 'e1', ...o,
});

function stateWith(entries: QueueEntry[]) {
  const state = emptyState();
  state.snapshot = {
    updatedAt: '2026-07-01T00:00:00Z', errors: { jira: null, github: null }, needsAttention: entries, reviewRequests: [],
    groups: [{ status: 'In Progress', items: [{
      key: 'P-1', summary: 'S', jiraStatus: 'In Progress', jiraUrl: 'https://x/browse/P-1',
      attention: ['ci_failing'], events: { ci_failing: { id: 'sha1', at: null, actor: null } }, newComments: [],
      comments: [], pr: null, createdAt: null, updatedAt: '2026-07-01T00:00:00Z', daysSinceActivity: 0,
    }] }],
    filed: [], unlinkedPrs: [], doneCards: [], doneTotal: 0, newlyDone: [], recentActivity: [], prLog: [],
  };
  return state;
}

test('an entry from any source is acked by its id and recorded with its fingerprint', () => {
  const e = custom();
  const state = stateWith([e]);
  expect(applyAction({ state, config, type: 'ack', key: 'linear:ABC', reason: 'triage' })).toEqual({ ok: true, jiraStatus: null });
  expect(state.entryAcks).toEqual({ 'linear:ABC:triage': entryFingerprint(e) });
  expect(state.snapshot!.needsAttention.some(x => x.id === e.id)).toBe(false);
});

test('an id ack hides the entry until its source changes it', () => {
  const acks = { 'linear:ABC:triage': entryFingerprint(custom()) };
  const other = custom({ id: 'linear:XYZ:triage', key: 'linear:XYZ' });
  expect(hideAckedEntries([custom(), other], acks)).toEqual([other]);
  expect(hideAckedEntries([custom({ eventId: 'e2' })], acks)).toHaveLength(1);
  expect(hideAckedEntries([custom({ title: 'Triage ABC again' })], acks)).toHaveLength(1);
  expect(hideAckedEntries([custom({ detail: 'new' })], acks)).toHaveLength(1);
  expect(hideAckedEntries([custom()], undefined)).toHaveLength(1);
});

test('an unknown id falls through to the existing validation', () => {
  const state = stateWith([]);
  expect(applyAction({ state, config, type: 'ack', key: 'linear:ABC', reason: 'triage' })).toMatchObject({ status: 400 });
  expect(state.entryAcks).toBeUndefined();
});

test('card reasons keep their own ack path and never enter entryAcks', () => {
  const state = stateWith([]);
  const card: QueueEntry = { ...custom(), id: 'P-1:ci_failing', source: 'jira', key: 'P-1', reason: 'ci_failing' };
  state.snapshot!.needsAttention = [card];
  expect(applyAction({ state, config, type: 'ack', key: 'P-1', reason: 'ci_failing' })).toEqual({ ok: true, jiraStatus: 'In Progress' });
  expect(state.entryAcks).toBeUndefined();
  expect(state.cards['P-1']!.acks).toEqual({ ci_failing: { id: 'sha1', at: '2026-07-01T00:00:00Z' } });
});

test('pruneEntryAcks keeps only acks whose entry is still queued', () => {
  const acks = { 'linear:ABC:triage': 'x', 'linear:GONE:triage': 'y' };
  pruneEntryAcks(acks, [custom()]);
  expect(acks).toEqual({ 'linear:ABC:triage': 'x' });
  expect(() => pruneEntryAcks(undefined, [])).not.toThrow();
});
