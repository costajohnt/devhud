import { test, expect } from 'vitest';
import { REASONS, QUEUE_REASONS, STATE_REASONS, PR_ACK_REASONS } from './reasons.ts';

// The derived lists must equal what the hand-kept ones were (audit M19
// refactor): a change here is a behavior change, not a cleanup.
test('the reason table derives the same lists the code used before', () => {
  expect(QUEUE_REASONS).toEqual(['ci_failing', 'changes_requested', 'review_requested', 'new_pr_comments', 'new_jira_comments', 'merged_not_in_test', 'ready_to_merge', 'missing_qa_instructions', 'missing_fix_version', 'merged_multi_pr', 'auto_transition_blocked', 'auto_transitioned']);
  expect([...STATE_REASONS].sort()).toEqual(['auto_transition_blocked', 'auto_transitioned', 'changes_requested', 'ci_failing', 'merged_multi_pr', 'merged_not_in_test', 'missing_fix_version', 'missing_qa_instructions', 'ready_to_merge']);
  expect(PR_ACK_REASONS).toEqual(['ci_failing', 'changes_requested', 'ready_to_merge']);
  expect(Object.fromEntries(Object.entries(REASONS).map(([k, v]) => [k, v.priority]))).toEqual({
    ci_failing: 1, changes_requested: 1, review_requested: 2, new_pr_comments: 2, new_jira_comments: 2,
    merged_not_in_test: 2, ready_to_merge: 3, missing_qa_instructions: 3, missing_fix_version: 3,
    merged_multi_pr: 2, auto_transition_blocked: 2, auto_transitioned: 3,
  });
});
