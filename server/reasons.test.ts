import { expect, test } from "vitest";
import { JIRA_ONLY_REASONS, PR_ACK_REASONS, QUEUE_REASONS, REASONS, STATE_REASONS } from "./reasons.ts";
import { buildQueue } from "./queue.ts";
import { demoReviewRequests } from "./demo.ts";
import type { ReviewRequest } from "./types.ts";

// The rule table (#173) in the issue's order, and the lists derived from it:
// a change here is a behavior change, not a cleanup.
test('the reason table ranks the rules in the order #173 gives and derives the lists', () => {
  expect(Object.fromEntries(Object.entries(REASONS).map(([k, v]) => [k, v.priority]))).toEqual({
    changes_requested: 1, qa_rejected: 1, ci_failing: 2,
    review_requested: 3, review_new_commits: 3, review_reply: 3, new_pr_comments: 3, new_jira_comments: 3,
    ready_to_merge: 4, status_changed: 5,
    auto_transition_blocked: 6, auto_start_blocked: 6, merged_multi_pr: 6, merged_not_in_test: 6, auto_transitioned: 7,
  });
  // Table order is the tie-break order, so it must also be sorted by rank.
  const ranks = QUEUE_REASONS.map(r => REASONS[r as keyof typeof REASONS].priority);
  expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  expect([...STATE_REASONS].sort()).toEqual(['auto_start_blocked', 'auto_transition_blocked', 'auto_transitioned', 'changes_requested', 'ci_failing', 'merged_multi_pr', 'merged_not_in_test', 'qa_rejected', 'ready_to_merge', 'status_changed']);
  expect(PR_ACK_REASONS).toEqual(['changes_requested', 'ci_failing', 'ready_to_merge']);
  expect(JIRA_ONLY_REASONS).toEqual(['qa_rejected', 'status_changed', 'auto_start_blocked']);
  // Quiet card flags since #173, never Needs Attention.
  expect(QUEUE_REASONS).not.toContain('missing_qa_instructions');
  expect(QUEUE_REASONS).not.toContain('missing_fix_version');
});

// #205: the three review reasons tie-break by table order, not by source order.
test('review reasons at the same rank and time list in table order', () => {
  const at = '2026-07-01T00:00:00Z';
  const rr = (n: number, reason?: ReviewRequest['reason']): ReviewRequest => ({
    id: `o/a#${n}`, repo: 'o/a', number: n, url: '', title: 't', author: 'sam', requestedAt: at, updatedAt: at, dismissed: false,
    ...(reason ? { reason, at } : {}),
  });
  const q = buildQueue([], {} as Parameters<typeof buildQueue>[1], [rr(1, 'review_reply'), rr(2, 'review_new_commits'), rr(3)]);
  expect(q.map(e => [e.reason, e.priority])).toEqual([['review_requested', 3], ['review_new_commits', 3], ['review_reply', 3]]);
});

test('demo data covers every review reason', () => {
  const reasons = demoReviewRequests({ org: 'acme' } as Parameters<typeof demoReviewRequests>[0]).map(r => r.reason ?? 'review_requested');
  expect(new Set(reasons)).toEqual(new Set(['review_requested', 'review_new_commits', 'review_reply']));
});
