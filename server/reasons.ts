// Every Needs Attention rule (#173), one row each (audit M19). The lists the
// rest of the server needs (which are ack-governed, which a PR alone
// produces, ranking) are derived from this table, so adding a rule is one
// row here plus the condition that raises it (classify.ts) and its title
// (queue.ts).
//
// - priority: rank in Needs Attention, 1 first. 1 changes requested or QA
//   rejected, 2 red CI, 3 a human waiting on a reply, 4 ready to merge,
//   5 a status change by someone else, 6 a decision an automatic action
//   left, 7 FYI.
// - stateful: acked by event (CardState.acks): hidden while the event behind
//   it (AttentionEvent.id) is unchanged. Comment reasons are governed by
//   seen horizons instead; the review_* reasons by their own dismissal.
// - source: what it is derived from. 'pr' = a PR alone (prAttention), card or
//   no card; 'jira' = the Jira card alone; 'both' = needs the two.
// Key order is the tie-break order within a rank.
//
// Never raised (#173): the user's own comments, pushes and transitions; bot
// accounts on GitHub and app accounts in Jira; CI that is pending or
// started; anything by an ignoreAuthors name.
export const REASONS = {
  changes_requested: { priority: 1, stateful: true, source: 'pr' },
  qa_rejected: { priority: 1, stateful: true, source: 'jira' },
  ci_failing: { priority: 2, stateful: true, source: 'pr' },
  review_requested: { priority: 3, stateful: false, source: 'pr' },
  // Someone else's PR you reviewed (#179): dismissed like review_requested.
  review_new_commits: { priority: 3, stateful: false, source: 'pr' },
  review_reply: { priority: 3, stateful: false, source: 'pr' },
  new_pr_comments: { priority: 3, stateful: false, source: 'pr' },
  new_jira_comments: { priority: 3, stateful: false, source: 'jira' },
  ready_to_merge: { priority: 4, stateful: true, source: 'pr' },
  status_changed: { priority: 5, stateful: true, source: 'jira' },
  // Auto-transition outcomes (#175) and the manual move it leaves when off.
  auto_transition_blocked: { priority: 6, stateful: true, source: 'both' },
  // The auto-start move failing (#176): ledger and card status only.
  auto_start_blocked: { priority: 6, stateful: true, source: 'jira' },
  merged_multi_pr: { priority: 6, stateful: true, source: 'both' },
  merged_not_in_test: { priority: 6, stateful: true, source: 'both' },
  auto_transitioned: { priority: 7, stateful: true, source: 'both' },
} as const satisfies Record<string, { priority: number; stateful: boolean; source: 'pr' | 'jira' | 'both' }>;

export type Reason = keyof typeof REASONS;
export const isReason = (r: string): r is Reason => Object.hasOwn(REASONS, r);

const all = Object.keys(REASONS) as Reason[];
export const QUEUE_REASONS: readonly string[] = all;
export const STATE_REASONS: readonly string[] = all.filter(r => REASONS[r].stateful);
// The acks a PR carries between its card and state.ownPrs (refresh.ts).
export const PR_ACK_REASONS: readonly string[] = all.filter(r => REASONS[r].stateful && REASONS[r].source === 'pr');
// State reasons a GitHub outage can't affect (refresh.ts queueSeen pruning).
export const JIRA_ONLY_REASONS: readonly string[] = all.filter(r => REASONS[r].stateful && REASONS[r].source === 'jira');
