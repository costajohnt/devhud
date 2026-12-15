import { test, expect } from 'vitest';
import { classifyCard, isTodo, isDone, isCanceled, isBlocked, isInReview, sameStatus, primaryStatus, isPreTest, statusGroups, withinDays, DEFAULT_STATUS_ORDER, NO_STATUS } from './classify.ts';

test('withinDays: true only for a parseable time less than `days` before now', () => {
  const now = '2026-01-15T00:00:00.000Z';
  expect(withinDays('2026-01-10T00:00:00Z', now, 7)).toBe(true);
  expect(withinDays('2026-01-08T00:00:00Z', now, 7)).toBe(false);
  expect(withinDays('2026-01-08T00:00:00Z', now, 14)).toBe(true);
  expect(withinDays(null, now, 7)).toBe(false);
  expect(withinDays('garbage', now, 7)).toBe(false);
});
import type { Ack, Card, Pr, CardState, JiraStatuses, Item } from './types.ts';

const statuses: JiraStatuses = { todo: 'To Do', inTest: 'In Test', done: 'Done', canceled: 'Canceled' };
const base = { username: 'john', statuses };
const card = (o: Partial<Card> = {}): Card => ({ key: 'P-1', status: 'In Progress', myAccountId: 'me', comments: [], summary: '', description: '', url: '', createdAt: null, updatedAt: null, ...o });
const pr = (o: Partial<Pr> = {}): Pr => ({ state: 'open', ciStatus: 'passing', reviewState: 'none', comments: [], repo: 'o/r', number: 1, url: '', title: '', body: '', branch: '', createdAt: '', updatedAt: '', mergedAt: null, closedAt: null, ...o });
const cs = (o: Partial<CardState> = {}): CardState => ({ lastSeenPr: '2026-07-01T00:00:00Z', lastSeenJira: '2026-07-01T00:00:00Z', ...o });

test('ci failing -> ci_failing', () => {
  const r = classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'failing' }), cs: cs() });
  expect(r.attention).toContain('ci_failing');
});

test('new PR comment by someone else -> new_pr_comments; own comments do not count', () => {
  const others = pr({ comments: [{ author: 'reviewer', body: 'x', createdAt: '2026-07-02T00:00:00Z' }] });
  const r = classifyCard({ ...base, card: card(), pr: others, cs: cs() });
  expect(r.attention).toContain('new_pr_comments');
  expect(r.newComments).toHaveLength(1);
  const mine = pr({ comments: [{ author: 'john', body: 'x', createdAt: '2026-07-02T00:00:00Z' }] });
  expect(classifyCard({ ...base, card: card(), pr: mine, cs: cs() }).attention).toEqual([]);
});

test('merged but not In Test -> merged_not_in_test; merged and In Test -> not', () => {
  const m = pr({ state: 'merged' });
  expect(classifyCard({ ...base, card: card(), pr: m, cs: cs() }).attention).toContain('merged_not_in_test');
  expect(classifyCard({ ...base, card: card({ status: 'In Test', description: 'QA instructions: click it' }), pr: m, cs: cs() }).attention).not.toContain('merged_not_in_test');
  expect(isTodo(card({ status: 'To Do' }), statuses)).toBe(true);
});

// #85: replying on the tracker is the resolution of "somebody is waiting on
// you". The developer's latest own comment acts as a watermark alongside the
// explicit ack; a third-party comment after the reply flags again.
test('own Jira reply clears older third-party comments; later ones still flag', () => {
  const qa = { authorId: 'other', author: 'qa', body: 'question', createdAt: '2026-07-02T00:00:00Z' };
  const mine = { authorId: 'me', author: 'john', body: 'answer', createdAt: '2026-07-03T00:00:00Z' };
  const later = { authorId: 'other', author: 'qa', body: 'follow-up', createdAt: '2026-07-04T00:00:00Z' };
  const replied = classifyCard({ ...base, card: card({ comments: [qa, mine] }), pr: null, cs: cs() });
  expect(replied.attention).not.toContain('new_jira_comments');
  expect(replied.newComments).toHaveLength(0);
  const followUp = classifyCard({ ...base, card: card({ comments: [qa, mine, later] }), pr: null, cs: cs() });
  expect(followUp.attention).toContain('new_jira_comments');
  expect(followUp.newComments.map(c => c.body)).toEqual(['follow-up']);
  // an ack newer than the reply still wins
  const acked = classifyCard({ ...base, card: card({ comments: [qa, mine, later] }), pr: null, cs: cs({ lastSeenJira: '2026-07-05T00:00:00Z' }) });
  expect(acked.attention).not.toContain('new_jira_comments');
});

test('new jira comment by someone else since lastSeenJira', () => {
  const c = card({ comments: [{ authorId: 'other', author: '', body: 'x', createdAt: '2026-07-02T00:00:00Z' }] });
  const r = classifyCard({ ...base, card: c, pr: null, cs: cs() });
  expect(r.attention).toContain('new_jira_comments');
  expect(r.newComments[0]!.source).toBe('jira');
});

test('multi-comment sort: jira and github comments sorted descending by createdAt', () => {
  const c = card({ comments: [{ authorId: 'other', author: '', body: 'jira comment', createdAt: '2026-07-02T00:00:00Z' }] });
  const p = pr({ comments: [{ author: 'reviewer', body: 'github comment', createdAt: '2026-07-03T00:00:00Z' }] });
  const r = classifyCard({ ...base, card: c, pr: p, cs: cs() });
  expect(r.newComments).toHaveLength(2);
  expect(r.newComments[0]!.source).toBe('github');
  expect(r.newComments[0]!.createdAt).toBe('2026-07-03T00:00:00Z');
  expect(r.newComments[1]!.source).toBe('jira');
  expect(r.newComments[1]!.createdAt).toBe('2026-07-02T00:00:00Z');
});

test('merged with Done status excludes merged_not_in_test', () => {
  const m = pr({ state: 'merged' });
  const r = classifyCard({ ...base, card: card({ status: 'Done' }), pr: m, cs: cs() });
  expect(r.attention).not.toContain('merged_not_in_test');
});

test('isTodo/isDone follow the status category, not just the exact name', () => {
  // 'Assigned' in the To Do category is a Todo even though it isn't the todo name.
  expect(isTodo(card({ status: 'Assigned', statusCategory: 'new' }), statuses)).toBe(true);
  // A Done-category status that isn't the done name still counts as done.
  expect(isDone(card({ status: 'Closed', statusCategory: 'done' }), statuses)).toBe(true);
  // Exact-name fallback still works when no category is present.
  expect(isTodo(card({ status: 'To Do' }), statuses)).toBe(true);
  expect(isDone(card({ status: 'Done' }), statuses)).toBe(true);
});

test('Canceled (Done category) is canceled, not done', () => {
  const c = card({ status: 'Canceled', statusCategory: 'done' });
  expect(isCanceled(c, statuses)).toBe(true);
  expect(isDone(c, statuses)).toBe(false); // excluded from Done despite the category
});

test('comments from ignored authors (John/Rovo) raise no attention', () => {
  const c = card({ comments: [{ authorId: 'rovo', author: 'Rovo', body: 'auto', createdAt: '2026-07-02T00:00:00Z' }] });
  const r = classifyCard({ ...base, card: c, pr: null, cs: cs(), ignoreAuthors: ['John', 'Rovo'] });
  expect(r.attention).not.toContain('new_jira_comments');
  expect(r.newComments).toHaveLength(0);
  // A PR comment from John (matches the ignore list) is likewise skipped.
  const p = pr({ comments: [{ author: 'John Costa', body: 'note', createdAt: '2026-07-02T00:00:00Z' }] });
  const r2 = classifyCard({ ...base, card: card(), pr: p, cs: cs(), ignoreAuthors: ['John', 'Rovo'] });
  expect(r2.attention).not.toContain('new_pr_comments');
});

// Event-scoped acks (#172): an ack holds for the event it was taken at and
// a newer event raises the reason again.
test('an ack holds while the event is unchanged and a newer event re-raises', () => {
  const red = (headSha: string) => pr({ ciStatus: 'failing', headSha });
  const c = cs({ acks: { ci_failing: { id: 'sha1', at: null } } });
  // Identical re-fetch: still hidden.
  expect(classifyCard({ ...base, card: card(), pr: red('sha1'), cs: c }).attention).toEqual([]);
  // CI re-run on the same head goes pending (reason clears) and fails again:
  // the same event, still hidden.
  classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'pending', headSha: 'sha1' }), cs: c });
  expect(c.acks).toEqual({ ci_failing: { id: 'sha1', at: null } });
  expect(classifyCard({ ...base, card: card(), pr: red('sha1'), cs: c }).attention).toEqual([]);
  // A new push fails: a new event.
  const r = classifyCard({ ...base, card: card(), pr: red('sha2'), cs: c });
  expect(r.attention).toEqual(['ci_failing']);
  expect(r.events.ci_failing!.id).toBe('sha2');
  expect(c.acks).toBeNull();
});

test('review-scoped acks: the reviewer\'s new verdict re-raises, the user\'s push does not', () => {
  const asked = (reviewedAt: string, headSha: string) => pr({ reviewState: 'changes_requested', reviewedAt, reviewedBy: 'amy', headSha });
  const c = cs({ acks: { changes_requested: { id: 'amy@2026-07-02T00:00:00Z', at: null } } });
  expect(classifyCard({ ...base, card: card(), pr: asked('2026-07-02T00:00:00Z', 'pushed'), cs: c }).attention).toEqual([]);
  const r = classifyCard({ ...base, card: card(), pr: asked('2026-07-03T00:00:00Z', 'pushed'), cs: c });
  expect(r.attention).toEqual(['changes_requested']);
  expect(r.events.changes_requested).toEqual({ id: 'amy@2026-07-03T00:00:00Z', at: '2026-07-03T00:00:00Z', actor: 'amy' });
});

// #184 review: the deciding review moves back to an older one when the
// newest change-requesting reviewer approves. That is old news, not a new
// change request.
test('an ack is not re-raised by an older event the fingerprint falls back to', () => {
  const asked = (by: string, at: string) => pr({ reviewState: 'changes_requested', reviewedBy: by, reviewedAt: at });
  const c = cs();
  // alice asked at t1, bob at t2: bob's is the deciding review. Acked.
  const shown = classifyCard({ ...base, card: card(), pr: asked('bob', '2026-07-01T02:00:00Z'), cs: c });
  c.acks = { changes_requested: { id: shown.events.changes_requested!.id, at: shown.events.changes_requested!.at } };
  // bob approves at t3; alice's t1 request decides again: still hidden.
  expect(classifyCard({ ...base, card: card(), pr: asked('alice', '2026-07-01T01:00:00Z'), cs: c }).attention).toEqual([]);
  expect(c.acks.changes_requested!.id).toBe('bob@2026-07-01T02:00:00Z');
  // alice asks again at t4: news.
  expect(classifyCard({ ...base, card: card(), pr: asked('alice', '2026-07-01T04:00:00Z'), cs: c }).attention).toEqual(['changes_requested']);
});

// #184 review: an ack with no event id (a pre-#172 ack, or an ack of a row
// enriched before reviews had times) used to adopt the next genuinely new
// review. It records the data horizon and adopts only events from before it.
test('an empty-id ack adopts only events not newer than its time', () => {
  const asked = (by: string, at: string) => pr({ reviewState: 'changes_requested', reviewedBy: by, reviewedAt: at });
  const old = cs({ acks: { changes_requested: { id: '', at: '2026-07-01T12:00:00Z' } } });
  expect(classifyCard({ ...base, card: card(), pr: asked('bob', '2026-07-01T02:00:00Z'), cs: old }).attention).toEqual([]);
  expect(old.acks).toEqual({ changes_requested: { id: 'bob@2026-07-01T02:00:00Z', at: '2026-07-01T12:00:00Z' } });
  const fresh = cs({ acks: { changes_requested: { id: '', at: '2026-07-01T12:00:00Z' } } });
  // Still unknown on the next refresh: hidden, unchanged.
  expect(classifyCard({ ...base, card: card(), pr: pr({ reviewState: 'changes_requested' }), cs: fresh }).attention).toEqual([]);
  expect(classifyCard({ ...base, card: card(), pr: asked('carol', '2026-07-02T00:00:00Z'), cs: fresh }).attention).toEqual(['changes_requested']);
});

// A pre-#172 ack loads as '' (state.ts): it adopts the event current on the
// next healthy refresh, so an upgrade resurrects nothing, and is forgotten
// once the reason clears, as the old acks were.
test('an empty-id ack adopts the current event, and is dropped once the reason clears', () => {
  const m = pr({ state: 'merged' });
  const c = cs({ acks: { merged_not_in_test: { id: '', at: null } } });
  expect(classifyCard({ ...base, card: card(), pr: m, cs: c }).attention).toEqual([]);
  expect(c.acks).toEqual({ merged_not_in_test: { id: 'o/r#1', at: null } });
  const legacy = cs({ acks: { ci_failing: { id: '', at: null } } });
  classifyCard({ ...base, card: card(), pr: null, cs: legacy });
  expect(legacy.acks).toBeNull();
});

test('new comment still surfaces while a state-based reason is acked', () => {
  const m = pr({ state: 'merged', comments: [{ author: 'reviewer', body: 'x', createdAt: '2026-07-02T00:00:00Z' }] });
  const r = classifyCard({ ...base, card: card(), pr: m, cs: cs({ acks: { merged_not_in_test: { id: 'o/r#1', at: null } } }) });
  expect(r.attention).toEqual(['new_pr_comments']);
  expect(r.events.new_pr_comments).toEqual({ id: '2026-07-02T00:00:00Z', at: '2026-07-02T00:00:00Z', actor: 'reviewer' });
});

test('degraded PR data mutes acked reasons without rewriting them', () => {
  const c = cs({ acks: { ci_failing: { id: 'sha1', at: null }, ready_to_merge: { id: '', at: null } } });
  // GitHub down, no last-known-good: pr is null, so ci_failing is absent this
  // refresh — the ack must survive rather than be mistaken for "cleared".
  classifyCard({ ...base, card: card(), pr: null, cs: c, prDegraded: true });
  expect(c.acks).toEqual({ ci_failing: { id: 'sha1', at: null }, ready_to_merge: { id: '', at: null } });
  // Stale data with a different head must not re-raise or adopt either.
  expect(classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'failing', headSha: 'other' }), cs: c, prDegraded: true }).attention).toEqual([]);
  expect(c.acks).toEqual({ ci_failing: { id: 'sha1', at: null }, ready_to_merge: { id: '', at: null } });
});

// #184 review: a GitHub outage must not hide a new Jira status event.
test('degraded PR data does not mute a newer Jira-only event', () => {
  const c = cs({ acks: { status_changed: { id: '1', at: '2026-07-01T00:00:00Z' }, ci_failing: { id: 'sha1', at: null } },
    statusEvent: { id: '2', at: '2026-07-02T00:00:00Z', actor: 'qa', from: 'Code Review', to: 'In Progress', qaRejected: false } });
  expect(classifyCard({ ...base, card: card(), pr: null, cs: c, prDegraded: true }).attention).toEqual(['status_changed']);
  expect(c.acks).toEqual({ ci_failing: { id: 'sha1', at: null } });
});

test('junk acks (comment reasons, non-string ids) are dropped, never muting comment attention', () => {
  const c = cs({ acks: { new_pr_comments: { id: 'x', at: null }, ci_failing: { id: 5 } as unknown as Ack, ready_to_merge: 'sha' as unknown as Ack } });
  const p = pr({ ciStatus: 'failing', headSha: 'a', comments: [{ author: 'reviewer', body: 'x', createdAt: '2026-07-02T00:00:00Z' }] });
  const r = classifyCard({ ...base, card: card(), pr: p, cs: c });
  expect(r.attention).toEqual(['ci_failing', 'new_pr_comments']);
  expect(c.acks).toBeNull();
});

// #173 never-raise rules.
test('bots and Jira automation never raise a comment reason', () => {
  // Copilot comments as "Copilot", user type Bot (#184 review): github.ts flags it.
  const p = pr({ comments: [{ author: 'dependabot[bot]', body: 'bump', createdAt: '2026-07-02T00:00:00Z' },
    { author: 'Copilot', body: 'nit', createdAt: '2026-07-02T00:00:00Z', isBot: true }] });
  const c = card({ comments: [{ authorId: 'auto', author: 'Automation for Jira', body: 'moved', createdAt: '2026-07-02T00:00:00Z', automation: true }] });
  expect(classifyCard({ ...base, card: c, pr: p, cs: cs() }).attention).toEqual([]);
});

test('a status event by someone else raises qa_rejected or status_changed until acked or replaced', () => {
  const event = { id: '10', at: '2026-07-02T00:00:00Z', actor: 'Kevin', from: 'In Test', to: 'In Progress' };
  const c = cs({ statusEvent: { ...event, qaRejected: true } });
  const r = classifyCard({ ...base, card: card(), pr: null, cs: c });
  expect(r.attention).toEqual(['qa_rejected']);
  expect(r.events.qa_rejected).toEqual({ id: '10', at: '2026-07-02T00:00:00Z', actor: 'Kevin' });
  c.acks = { qa_rejected: { id: '10', at: null } };
  expect(classifyCard({ ...base, card: card(), pr: null, cs: c }).attention).toEqual([]);
  c.statusEvent = { ...event, id: '11', qaRejected: false };
  expect(classifyCard({ ...base, card: card(), pr: null, cs: c }).attention).toEqual(['status_changed']);
});

// Hand-off gaps are quiet card flags since #173, never attention.
test('an In Test card without QA instructions or a fix version gets quiet flags, not attention', () => {
  const r = classifyCard({ ...base, card: card({ status: 'In Test', description: 'just a fix' }), pr: null, cs: cs() });
  expect(r.attention).toEqual([]);
  expect(r.flags).toEqual(['missing_qa_instructions', 'missing_fix_version']);
  const desc = 'Fix the thing.\n----\n**QA test instructions**\n1. open the page';
  expect(classifyCard({ ...base, card: card({ status: 'In Test', description: desc, fixVersions: ['1.0'] }), pr: null, cs: cs() }).flags).toEqual([]);
  // An empty array is how Jira returns an unset field.
  expect(classifyCard({ ...base, card: card({ status: 'In Test', description: desc, fixVersions: [] }), pr: null, cs: cs() }).flags).toEqual(['missing_fix_version']);
  // Only In Test cards.
  expect(classifyCard({ ...base, card: card({ status: 'In Progress' }), pr: null, cs: cs() }).flags).toEqual([]);
});

test('PR reasons list in order: CI before comments', () => {
  const comments = [{ author: 'reviewer', body: 'x', createdAt: '2026-07-02T00:00:00Z' }];
  const r = classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'failing', comments }), cs: cs() });
  expect(r.attention).toEqual(['ci_failing', 'new_pr_comments']);
});

test('In Test card with a new jira comment -> new_jira_comments', () => {
  const c = card({
    status: 'In Test',
    description: 'QA instructions: click it',
    comments: [{ authorId: 'other', author: 'qa', body: 'this still repros', createdAt: '2026-07-02T00:00:00Z' }],
  });
  const r = classifyCard({ ...base, card: c, pr: null, cs: cs() });
  expect(r.attention).toContain('new_jira_comments');
});

// A Jira status name is free text an admin can edit or re-case.
test('the review status matches case-insensitively and ignores surrounding space', () => {
  for (const status of ['code review', 'CODE REVIEW', '  In Review  ', 'in review']) {
    expect(isInReview(status, statuses)).toBe(true);
  }
});

test('a project that renamed the status configures it, and the stock names keep working', () => {
  const renamed: JiraStatuses = { ...statuses, review: 'Peer Review' };
  expect(isInReview('Peer Review', renamed)).toBe(true);
  expect(isInReview('Code Review', renamed)).toBe(true);
});

test('isBlocked matches the status name case-insensitively, not the category', () => {
  expect(isBlocked(card({ status: 'Blocked', statusCategory: 'indeterminate' }), statuses)).toBe(true);
  for (const status of ['blocked', 'BLOCKED', '  Blocked  ']) {
    expect(isBlocked(card({ status }), statuses)).toBe(true);
  }
  expect(isBlocked(card({ status: 'In Progress' }), statuses)).toBe(false);
  expect(isBlocked(card({ status: 'On Hold' }), statuses)).toBe(false);
});

test('a project that renamed Blocked configures it, and the stock name keeps working', () => {
  const renamed: JiraStatuses = { ...statuses, blocked: 'On Hold' };
  expect(isBlocked(card({ status: 'On Hold' }), renamed)).toBe(true);
  expect(isBlocked(card({ status: 'Blocked' }), renamed)).toBe(false);
  expect(isBlocked(card({ status: 'Blocked' }), { todo: 'To Do', inTest: 'In Test', done: 'Done' })).toBe(true);
});

// #67: only isInReview normalized, so a project whose column read "in test"
// routed review case-insensitively and In Test not at all. Every status
// comparison now goes through sameStatus, so each gets its own re-cased case.
test('In Test matches case-insensitively and ignores surrounding space', () => {
  for (const status of ['in test', 'IN TEST', '  In Test  ']) {
    const c = card({ status, description: 'QA instructions: click it', fixVersions: ['1.0'] });
    expect(classifyCard({ ...base, card: c, pr: null, cs: cs() }).flags).toEqual([]);
    expect(classifyCard({ ...base, card: { ...c, description: '' }, pr: null, cs: cs() }).flags).toEqual(['missing_qa_instructions']);
    // The same comparison gates the merged-not-in-test attention reason.
    expect(classifyCard({ ...base, card: c, pr: pr({ state: 'merged' }), cs: cs() }).attention).not.toContain('merged_not_in_test');
  }
});

test('Done, To Do and Canceled match case-insensitively and ignore surrounding space', () => {
  for (const status of ['done', 'DONE', '  Done  ']) expect(isDone(card({ status }), statuses)).toBe(true);
  for (const status of ['to do', 'TO DO', '  To Do  ']) expect(isTodo(card({ status }), statuses)).toBe(true);
  for (const status of ['canceled', 'CANCELED', '  Canceled  ']) {
    expect(isCanceled(card({ status }), statuses)).toBe(true);
    // Canceled sits in the Done category but is an abandonment, not a
    // completion — normalizing must not blur that.
    expect(isDone(card({ status }), statuses)).toBe(false);
  }
});

test('a project that re-cased its statuses in Jira still routes Done and merged-not-in-test', () => {
  const recased: JiraStatuses = { todo: 'to do', inTest: 'in test', done: 'done', canceled: 'canceled' };
  expect(isDone(card({ status: 'Done' }), recased)).toBe(true);
  expect(classifyCard({ ...base, statuses: recased, card: card({ status: 'In Progress' }), pr: pr({ state: 'merged' }), cs: cs() }).attention)
    .toContain('merged_not_in_test');
});

// sameStatus must not treat "both missing" as a match: a card with no status
// and a config with no canceled name are not the same status.
test('sameStatus never matches a blank or missing status', () => {
  expect(sameStatus(undefined, undefined)).toBe(false);
  expect(sameStatus('   ', '')).toBe(false);
  expect(sameStatus('Done', undefined)).toBe(false);
  expect(sameStatus(' Done ', 'done')).toBe(true);
});

// #79: red CI that is just as red on the base branch is not this card's problem.
test('failing CI with no new failures vs the base branch does not flag', () => {
  const r = classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'failing', ciNewFailures: [] }), cs: cs() });
  expect(r.attention).not.toContain('ci_failing');
});

// #86 / H2: unknown because the base branch's CI is still running is not a
// reason to flag; unknown for any other reason still is.
test('failing CI with unknown failures while the base CI is still running does not flag', () => {
  const r = classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'failing', ciBasePending: true }), cs: cs() });
  expect(r.attention).not.toContain('ci_failing');
  // A known verdict (carried over by refresh) wins over the pending marker.
  const carried = classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'failing', ciBasePending: true, ciNewFailures: ['lint'] }), cs: cs() });
  expect(carried.attention).toContain('ci_failing');
});

test('failing CI with new or unknown failures still flags', () => {
  for (const ciNewFailures of [['lint'], undefined]) {
    const r = classifyCard({ ...base, card: card(), pr: pr({ ciStatus: 'failing', ciNewFailures }), cs: cs() });
    expect(r.attention).toContain('ci_failing');
  }
});

// --- H1: merged_not_in_test only for pre-test cards not yet through QA ---

test('merged_not_in_test: a To Do card with a merged PR is not flagged (H1)', () => {
  const m = pr({ state: 'merged', mergedAt: '2026-07-02T00:00:00Z' });
  expect(classifyCard({ ...base, card: card({ status: 'To Do' }), pr: m, cs: cs() }).attention).not.toContain('merged_not_in_test');
  // To Do category under another name ('Assigned') is vetoed too.
  expect(classifyCard({ ...base, card: card({ status: 'Assigned', statusCategory: 'new' }), pr: m, cs: cs() }).attention).not.toContain('merged_not_in_test');
});

test('merged_not_in_test: a post-In-Test status is not flagged (H1)', () => {
  const m = pr({ state: 'merged', mergedAt: '2026-07-02T00:00:00Z' });
  for (const status of ['Ready for Release', 'QA Passed']) {
    expect(classifyCard({ ...base, card: card({ status, statusCategory: 'indeterminate' }), pr: m, cs: cs() }).attention).not.toContain('merged_not_in_test');
  }
});

test('merged_not_in_test: review statuses and a configured inProgress name are flagged', () => {
  const m = pr({ state: 'merged', mergedAt: '2026-07-02T00:00:00Z' });
  const now = '2026-07-03T00:00:00Z';
  expect(classifyCard({ ...base, card: card({ status: 'Code Review' }), pr: m, cs: cs(), now }).attention).toContain('merged_not_in_test');
  const custom = { ...statuses, inProgress: 'Development' };
  expect(classifyCard({ ...base, statuses: custom, card: card({ status: 'Development' }), pr: m, cs: cs(), now }).attention).toContain('merged_not_in_test');
});

test('merged_not_in_test: a QA-rejected card is not re-flagged on the merge it already shipped (H1)', () => {
  const m = pr({ state: 'merged', mergedAt: '2026-07-02T00:00:00Z' });
  const c = cs();
  // Seen In Test after the merge: classify stamps reachedTestAt.
  classifyCard({ ...base, card: card({ status: 'In Test' }), pr: m, cs: c, now: '2026-07-03T00:00:00Z' });
  expect(c.reachedTestAt).toBe('2026-07-03T00:00:00Z');
  // QA rejects back to In Progress: no re-flag.
  const back = classifyCard({ ...base, card: card(), pr: m, cs: c, now: '2026-07-04T00:00:00Z' });
  expect(back.attention).not.toContain('merged_not_in_test');
  // A new merge after the rejection flags again.
  const m2 = pr({ state: 'merged', number: 2, mergedAt: '2026-07-05T00:00:00Z' });
  expect(classifyCard({ ...base, card: card(), pr: m2, cs: c, now: '2026-07-05T01:00:00Z' }).attention).toContain('merged_not_in_test');
});

test('reachedTestSinceMerge compares instants, not strings (GitHub Z vs .000Z)', () => {
  const m = pr({ state: 'merged', mergedAt: '2026-07-02T00:00:00Z' });
  // Same instant in toISOString form: reached, so not flagged.
  const c = cs({ reachedTestAt: '2026-07-02T00:00:00.000Z' });
  expect(classifyCard({ ...base, card: card(), pr: m, cs: c, now: '2026-07-01T00:00:00.000Z' }).attention).not.toContain('merged_not_in_test');
});

test('isPreTest: name allowlist with category veto', () => {
  expect(isPreTest({ status: 'In Progress', statusCategory: 'indeterminate' }, statuses)).toBe(true);
  expect(isPreTest({ status: 'In Review' }, statuses)).toBe(true);
  expect(isPreTest({ status: 'In Progress', statusCategory: 'new' }, statuses)).toBe(false);
  expect(isPreTest({ status: 'In Progress', statusCategory: 'done' }, statuses)).toBe(false);
  expect(isPreTest({ status: 'In Test' }, statuses)).toBe(false);
  expect(isPreTest({ status: 'To Do' }, statuses)).toBe(false);
  expect(isPreTest({ status: 'Ready for Release', statusCategory: 'indeterminate' }, statuses)).toBe(false);
});

// --- L3: write-back comments don't count as the user's own reply ---

test('own-reply watermark ignores comments posted by write-back (L3)', () => {
  const comments = [
    { id: '1', author: 'QA', authorId: 'qa', body: 'how do I test this?', createdAt: '2026-07-02T00:00:00Z' },
    { id: '2', author: 'Me', authorId: 'me', body: 'PR updated (automated)', createdAt: '2026-07-03T00:00:00Z' },
  ];
  // Without the id recorded, the automated post reads as a reply.
  expect(classifyCard({ ...base, card: card({ comments }), pr: null, cs: cs() }).attention).not.toContain('new_jira_comments');
  // Recorded as a write-back post: QA's question is still waiting.
  const r = classifyCard({ ...base, card: card({ comments }), pr: null, cs: cs(), postedCommentIds: ['2'] });
  expect(r.attention).toContain('new_jira_comments');
  expect(r.newComments.map(c => c.body)).toEqual(['how do I test this?']);
  // A genuine reply (not recorded) still clears it.
  const withReply = [...comments, { id: '3', author: 'Me', authorId: 'me', body: 'click X', createdAt: '2026-07-04T00:00:00Z' }];
  expect(classifyCard({ ...base, card: card({ comments: withReply }), pr: null, cs: cs(), postedCommentIds: ['2'] }).attention).not.toContain('new_jira_comments');
});

// --- Multi-identity: comments from any configured username are treated as self (#108) ---

test('multi-identity: PR comments from any usernames entry are not flagged as new', () => {
  const prWith = (author: string) =>
    pr({ comments: [{ author, body: 'hi', createdAt: '2026-07-02T00:00:00Z' }] });
  // All three logins are "self"; none should trigger new_pr_comments.
  for (const login of ['work-user', 'personal-user']) {
    const result = classifyCard({
      ...base,
      username: 'work-user',
      usernames: ['work-user', 'personal-user'],
      card: card(),
      pr: prWith(login),
      cs: cs(),
    });
    expect(result.attention, `login ${login} should be treated as self`).not.toContain('new_pr_comments');
  }
  // A comment from an external reviewer is still flagged.
  const external = classifyCard({
    ...base,
    username: 'work-user',
    usernames: ['work-user', 'personal-user'],
    card: card(),
    pr: prWith('external-reviewer'),
    cs: cs(),
  });
  expect(external.attention).toContain('new_pr_comments');
});

test('multi-identity: self logins match case-insensitively (GitHub logins are case-insensitive)', () => {
  const result = classifyCard({
    ...base,
    username: 'work-user',
    usernames: ['work-user', 'Personal-User'],
    card: card(),
    pr: pr({ comments: [
      { author: 'Work-User', body: 'hi', createdAt: '2026-07-02T00:00:00Z' },
      { author: 'personal-user', body: 'hi', createdAt: '2026-07-02T00:00:00Z' },
    ] }),
    cs: cs(),
  });
  expect(result.attention).not.toContain('new_pr_comments');
});

// Configured statuses may be lists so teams with several equivalent names
// (two review columns, two QA columns) match without code changes.
test('status lists: any listed name matches, first entry is the primary', () => {
  expect(sameStatus('pr review', ['Code Review', 'PR Review'])).toBe(true);
  expect(sameStatus('In Progress', ['Code Review', 'PR Review'])).toBe(false);
  expect(sameStatus('x', [])).toBe(false);
  expect(primaryStatus(['QA', 'Testing'])).toBe('QA');
  expect(primaryStatus('In Test')).toBe('In Test');

  const listed: JiraStatuses = { ...statuses, inTest: ['QA', 'Testing'], review: ['PR Review', 'Peer Review'] };
  expect(classifyCard({ ...base, statuses: listed, card: card({ status: 'Testing', description: '', fixVersions: ['1'] }), pr: null, cs: cs() }).flags).toEqual(['missing_qa_instructions']);
  expect(isInReview('Peer Review', listed)).toBe(true);
});

// #171: the board is one group per Jira status, in the configured order.
const item = (key: string, jiraStatus: string): Item => ({
  key, summary: '', jiraStatus, jiraUrl: '', attention: [], newComments: [], comments: [], pr: null, createdAt: null, updatedAt: null, daysSinceActivity: null,
});

test('statusGroups: configured order first, unlisted statuses after alphabetically, case and padding merged', () => {
  const items = [item('A-1', 'Zeta'), item('A-2', 'In Test'), item('A-3', 'alpha'), item('A-4', 'in progress '), item('A-5', 'In Progress'), item('A-6', 'In test')];
  const groups = statusGroups(items, ['In Progress', 'In Test']);
  // Listed statuses take the configured spelling, whichever card came first.
  expect(groups.map(g => g.status)).toEqual(['In Progress', 'In Test', 'alpha', 'Zeta']);
  // Item order within a group is the input order.
  expect(groups.map(g => g.items.map(i => i.key))).toEqual([['A-4', 'A-5'], ['A-2', 'A-6'], ['A-3'], ['A-1']]);
  expect(statusGroups([])).toEqual([]);
});

test('statusGroups: the default order follows the tracker workflow', () => {
  const statusesIn = ['Need Info', 'Blocked', 'In Review', 'Code Review', 'New', 'In Test', 'To Do', 'Assigned', 'In Progress', 'Backlog'];
  expect(statusGroups(statusesIn.map((st, i) => item(`A-${i}`, st))).map(g => g.status)).toEqual([...DEFAULT_STATUS_ORDER, 'Backlog']);
});

// #171 review: an empty status made a "" group, and an unlisted status kept
// whatever padding its first card had.
test('statusGroups: empty status is a last "(no status)" group; unlisted labels are trimmed', () => {
  const groups = statusGroups([item('A-1', ''), item('A-2', ' Zed '), item('A-3', '  '), item('A-4', 'zed'), item('A-5', 'New')]);
  expect(groups.map(g => [g.status, g.items.map(i => i.key)])).toEqual([['New', ['A-5']], ['Zed', ['A-2', 'A-4']], [NO_STATUS, ['A-1', 'A-3']]]);
  expect(NO_STATUS).toBe('(no status)');
});

// PR #137 review: pruning drops a long-Done card's reachedTestAt, so a card
// reopened after the retention window would re-flag on its months-old merge.
test('merged_not_in_test: a merge older than the card-state retention window never flags', () => {
  const m = pr({ state: 'merged', mergedAt: '2026-01-10T00:00:00Z' });
  expect(classifyCard({ ...base, card: card(), pr: m, cs: cs(), now: '2026-03-01T00:00:00Z' }).attention).toContain('merged_not_in_test');
  expect(classifyCard({ ...base, card: card(), pr: m, cs: cs(), now: '2026-04-15T00:00:00Z' }).attention).not.toContain('merged_not_in_test');
});

// #223: a merged PR's pre-merge comments are settled, even with no watermark.
test('merged PR: comments before the merge are not new; a comment after it is', () => {
  const merged = (comments: Pr['comments']) => pr({ state: 'merged', mergedAt: '2026-07-10T00:00:00Z', comments });
  const before = { author: 'reviewer', body: 'nit', createdAt: '2026-07-09T00:00:00Z' };
  const afterMerge = { author: 'reviewer', body: 'this broke prod', createdAt: '2026-07-11T00:00:00Z' };
  const none = cs({ lastSeenPr: null });
  expect(classifyCard({ ...base, card: card(), pr: merged([before]), cs: none }).attention).not.toContain('new_pr_comments');
  const r = classifyCard({ ...base, card: card(), pr: merged([before, afterMerge]), cs: none });
  expect(r.attention).toContain('new_pr_comments');
  expect(r.newComments.map(c => c.body)).toEqual(['this broke prod']);
  // A watermark past the merge still wins.
  expect(classifyCard({ ...base, card: card(), pr: merged([afterMerge]), cs: cs({ lastSeenPr: '2026-07-12T00:00:00Z' }) }).attention).not.toContain('new_pr_comments');
  // Closed unmerged: closedAt plays the same part.
  const closed = pr({ state: 'closed', closedAt: '2026-07-10T00:00:00Z', comments: [before] });
  expect(classifyCard({ ...base, card: card(), pr: closed, cs: none }).attention).not.toContain('new_pr_comments');
  // A comment the board never showed open (it landed between the last open
  // refresh and the merge) still raises; one from before that refresh does not.
  const late = { author: 'reviewer', body: 'follow up on X', createdAt: '2026-07-09T23:59:30Z' };
  const openAt = cs({ lastSeenPr: null, prOpenAt: '2026-07-09T23:58:00Z' });
  const r2 = classifyCard({ ...base, card: card(), pr: merged([before, late]), cs: openAt });
  expect(r2.newComments.map(c => c.body)).toEqual(['follow up on X']);
  // Open PR unchanged: no watermark means every comment is new.
  expect(classifyCard({ ...base, card: card(), pr: pr({ comments: [before] }), cs: none }).attention).toContain('new_pr_comments');
});
