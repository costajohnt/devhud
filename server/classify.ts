import type { AutoTransitionRecord, Card, Pr, CardState, JiraStatuses, StatusNames, NewComment, PrComment, JiraComment, Item, StatusGroup } from './types.ts';
import { STATE_REASONS } from './reasons.ts';
// Derived from the reason table (reasons.ts); re-exported for existing importers.
export { STATE_REASONS };

// The one place a raw PR/Jira comment becomes a NewComment (300-char body
// cap, source tag, author fallback). classify's attention queue and
// refresh's itemComments both consume these; they used to each hand-roll
// the mapping and had already drifted on the Jira author fallback (`||` vs
// `??` — an empty-string author should fall through to authorId).
export const githubNewComment = (c: PrComment): NewComment =>
  ({ source: 'github', author: c.author, body: c.body?.slice(0, 300) ?? '', createdAt: c.createdAt ?? null });
export const jiraNewComment = (c: JiraComment): NewComment =>
  ({ source: 'jira', author: c.author || c.authorId || '', body: c.body?.slice(0, 300) ?? '', createdAt: c.createdAt });

// Date.parse, not string order: GitHub timestamps have no milliseconds
// ("...:00Z") and stored horizons may ("...:00.000Z"); as strings 'Z' > '.',
// so a comment exactly at the horizon read as newer than it.
const after = (ts: string | null | undefined, since: string | null | undefined): boolean =>
  !since || (!!ts && Date.parse(ts) > Date.parse(since));

// Case-insensitive substring match — 'John' matches 'John Costa' and the
// 'john' GitHub login, 'Rovo' matches 'Rovo (Atlassian Intelligence)'.
const isIgnoredAuthor = (name: string | null | undefined, ignore: string[]): boolean => {
  const n = (name ?? '').toLowerCase();
  return !!n && ignore.some(a => n.includes(a.toLowerCase()));
};

// QA-instructions heuristic for In Test cards: a line mentioning "QA
// instructions" / "QA test instructions" / "test instructions" anywhere in
// the (ADF-flattened) description counts. ponytail: naive substring check,
// tighten to divider+heading parsing if it false-positives in practice.
export const hasQaInstructions = (description: string): boolean =>
  /(qa|test)\s+instructions/i.test(description);

// Whether a failing PR's red CI counts against it: some failed check is not
// also failing on the base branch, or that is unknown for a reason other than
// "the base branch's CI is still running".
export const ciFailureIsNew = (pr: Pick<Pr, 'ciNewFailures' | 'ciBasePending'>): boolean =>
  pr.ciNewFailures ? pr.ciNewFailures.length > 0 : !pr.ciBasePending;

// The reasons a PR alone produces, card or no card. classifyCard and the
// card-less PRs in buildSnapshot both use this, so the two can't drift.
export function prAttention(pr: Pr, lastSeenPr: string | null | undefined, selfNames: Set<string>, ignoreAuthors: string[]): { attention: string[]; newComments: NewComment[] } {
  const attention: string[] = [];
  // Red CI that is red on the base branch too is not this PR's problem;
  // ciNewFailures is [] only when every failed check also fails there (#79).
  // Unknown flags too, except while the base branch's own CI is still running
  // and there is no earlier verdict to go on (#86).
  if (pr.ciStatus === 'failing' && pr.state === 'open' && ciFailureIsNew(pr)) attention.push('ci_failing');
  // Review outcomes on an open PR are TODO items.
  // ready_to_merge waits for green CI: not while running, not while red.
  if (pr.state === 'open' && pr.reviewState === 'changes_requested') attention.push('changes_requested');
  if (pr.state === 'open' && !pr.isDraft && pr.reviewState === 'approved' && pr.ciStatus === 'passing') attention.push('ready_to_merge');
  const newComments = (pr.comments ?? [])
    .filter(c => !selfNames.has(c.author.toLowerCase()) && !isIgnoredAuthor(c.author, ignoreAuthors) && after(c.createdAt, lastSeenPr))
    .map(githubNewComment);
  if (newComments.length) attention.push('new_pr_comments');
  return { attention, newComments };
}

// State-reason acks stay muted only while continuously true; anything
// else in the list is dropped. Shared by cards (classifyCard) and card-less
// PRs. Returns the visible reasons and the pruned ack list.
export function applyAcks(attention: string[], acked: string[] | null | undefined, degraded: boolean): { visible: string[]; acked: string[] | null } {
  const kept = (acked ?? []).filter(r => STATE_REASONS.includes(r) && (degraded || attention.includes(r)));
  return { visible: attention.filter(r => !kept.includes(r)), acked: kept.length ? kept : null };
}

// How long per-card state survives unseen (refresh.ts prunes after this), and
// so how old a merge can be and still raise merged_not_in_test.
export const CARD_STATE_RETENTION_DAYS = 90;

export interface ClassifyResult {
  attention: string[];
  newComments: NewComment[];
}

// How long the auto_transitioned FYI can show after the move.
export const AUTO_TRANSITIONED_FYI_DAYS = 7;

// A failure's stable kind for ack scoping: each "; "-separated part up to
// its first ": ", so "could not set fix version 1.2: Jira 500: {trace id}"
// is "could not set fix version 1.2" and a retry failing the same way with
// a different response body is the same event.
export const failureKind = (error: string | undefined): string =>
  (error ?? '').split('; ').map(part => part.split(': ')[0]).join('; ');

// State.autoTransitioned key: one ledger entry per (card, merged PR).
export const autoTransitionId = (key: string, pr: { repo: string; number: number }): string => `${key}@${pr.repo}#${pr.number}`;

export function classifyCard({ card, pr, cs, statuses, username, usernames, ignoreAuthors = [], prDegraded = false, postedCommentIds = [], autoTransition, now = new Date().toISOString() }: {
  card: Card; pr: Pr | null; cs: CardState; statuses: JiraStatuses; username: string;
  // This card's State.autoTransitioned entry for its current PR, if any.
  autoTransition?: AutoTransitionRecord;
  // All self usernames across identities (#108). When present, a PR comment
  // from any of these logins is treated as "self" and not flagged as new.
  // When absent, only the single `username` is treated as self (legacy path).
  usernames?: string[];
  ignoreAuthors?: string[];
  // Ids of Jira comments the dashboard's own write-back posted (State.
  // postedCommentIds). They carry the user's accountId but are not a reply
  // the user typed, so they must not advance the own-reply watermark (L3).
  postedCommentIds?: readonly string[];
  // Injectable clock for the reachedTestAt stamp below.
  now?: string;
  // True when this refresh's PR data is degraded (GitHub fetch or enrichment
  // errors). Both state-based reasons derive from PR data, so pruning acks
  // against a degraded view would wipe them and put the reason back on
  // the TODO queue on the next healthy refresh.
  prDegraded?: boolean;
}): ClassifyResult {
  const attention: string[] = [];
  const newComments: NewComment[] = [];
  // Build the set of "self" usernames once. Single-identity configs and all
  // existing callers pass only `username`; multi-identity configs also pass
  // `usernames` so every configured login is treated as self.
  // GitHub logins are case-insensitive, so compare lowercased.
  const selfNames = new Set((usernames ?? [username]).map(u => u.toLowerCase()));

  if (pr) {
    const p = prAttention(pr, cs.lastSeenPr, selfNames, ignoreAuthors);
    attention.push(...p.attention);
    newComments.push(...p.newComments);
  }

  // The developer's own latest tracker comment is an implicit watermark
  // alongside the explicit ack: replying is the resolution of "somebody is
  // waiting on you", so third-party comments older than that reply no longer
  // count as new. A comment that lands after the reply flags again (#85).
  // Comments posted by write-back (MCP/CLI/dashboard) are excluded: an
  // agent's automated "PR updated" note must not silently answer QA (L3).
  const posted = new Set(postedCommentIds);
  let seenJira = cs.lastSeenJira;
  for (const c of card.comments ?? []) {
    if (c.id && posted.has(c.id)) continue;
    if (c.authorId === card.myAccountId && c.createdAt && (!seenJira || c.createdAt > seenJira)) seenJira = c.createdAt;
  }
  const jiraNew = (card.comments ?? []).filter(c =>
    c.authorId !== card.myAccountId && !isIgnoredAuthor(c.author, ignoreAuthors) && after(c.createdAt, seenJira));
  if (jiraNew.length) {
    attention.push('new_jira_comments');
    newComments.push(...jiraNew.map(jiraNewComment));
  }

  // Stamp before the merged rule reads it. Done cards never reach
  // classifyCard (buildSnapshot sends them to the Done ledger), so
  // buildSnapshot stamps those itself via markReachedTest.
  if (sameStatus(card.status, statuses.inTest) || isDone(card, statuses)) markReachedTest(cs, now);

  // Flag only a card that is still before QA for this merge: in a pre-test
  // status (In Progress / review — never To Do, never a post-In-Test status
  // like "Ready for Release"), and not seen In Test or Done since the PR
  // merged. The second check is what stops a QA rejection back to In
  // Progress from re-flagging (and auto-transitioning) on the old merge (H1).
  // Merges older than the card-state retention window never flag: a card
  // whose state was pruned (Done, quiet for 90 days) and then reopened has
  // lost its reachedTestAt, and its months-old merge is not news.
  const recentMerge = !pr?.mergedAt || Date.parse(now) - Date.parse(pr.mergedAt) < CARD_STATE_RETENTION_DAYS * 86_400_000;
  if (pr?.state === 'merged' && recentMerge && isPreTest(card, statuses) && !reachedTestSinceMerge(cs, pr)) {
    attention.push('merged_not_in_test');
  }

  // Auto-transition outcomes (writeback.ts autoTransitionMergedCards, #175).
  // The caller passes the record only while autoTransitionMerged is on.
  const rec = autoTransition;
  let event: string | null = null;
  if (rec && pr) {
    const inTest = sameStatus(card.status, statuses.inTest);
    // The record is mutated in place (persisted with state, like cs).
    if (inTest) rec.seenInTest = true;
    else if (rec.seenInTest) rec.leftTest = true;
    if (rec.ok) {
      // FYI for the move, during the card's first stay In Test only (a
      // human moving it back after a QA bounce is not this event), and for
      // AUTO_TRANSITIONED_FYI_DAYS at most: a bounce out and back between
      // two refreshes is never seen. Records from before #175 carry no pr
      // and are not news.
      const stale = Date.parse(now) - Date.parse(rec.at) > AUTO_TRANSITIONED_FYI_DAYS * 86_400_000;
      if (rec.pr && inTest && !rec.leftTest && !stale) attention.push('auto_transitioned');
    } else if (!rec.skipped && !rec.readBackPending) {
      // A decision: a readiness block or the multi-PR label while the merge
      // is still unhandled; a POSTed move that failed or read back as some
      // other status while the card has not reached In Test (merged_not_in_
      // test may be gone: the card can sit in a post-test status). A skip
      // (a human moved the card first) needs nothing.
      const posted = rec.from !== undefined;
      if (posted ? !inTest && !rec.seenInTest : attention.includes('merged_not_in_test')) {
        attention.push(rec.multiPr ? 'merged_multi_pr' : 'auto_transition_blocked');
        event = `${autoTransitionId(card.key, pr)}|${rec.multiPr ? 'multi-pr' : failureKind(rec.error)}`;
      }
    }
  }
  // Event-scoped acks for the two decision reasons: an ack covers the event
  // it was shown for, and a different one (another merged PR, a different
  // failure) re-raises even though the reason never cleared. Not while PR
  // data is degraded, same as ack pruning below.
  if (!prDegraded && event !== (cs.autoTransitionEvent ?? null)) {
    const kept = (cs.ackedReasons ?? []).filter(r => r !== 'merged_multi_pr' && r !== 'auto_transition_blocked');
    cs.ackedReasons = kept.length ? kept : null;
    cs.autoTransitionEvent = event;
  }

  // An In Test card without QA instructions is invisible to QA: nudge the
  // developer to add them before a tester picks the card up. Jira-derived,
  // so it stays valid even when PR data is degraded.
  if (sameStatus(card.status, statuses.inTest) && !hasQaInstructions(card.description ?? '')) {
    attention.push('missing_qa_instructions');
  }

  // Same hand-off gap, other half: a card that reaches QA with no fix version
  // is missing from the release notes and gives the tester nothing to target.
  if (sameStatus(card.status, statuses.inTest) && !(card.fixVersions ?? []).length) {
    attention.push('missing_fix_version');
  }

  // Ack suppression: an acknowledged state-based reason stays muted for as
  // long as it remains continuously true. Once a reason clears, its ack is
  // forgotten — a recurrence is a new event and re-triggers the reason.
  // Skipped while PR data is degraded (see prDegraded above). Filtering
  // against STATE_REASONS also drops junk entries (hand-edited state files)
  // that would otherwise mute comment attention forever. cs is mutated in
  // place; the caller persists card state after the refresh, same as the
  // celebration bookkeeping in buildSnapshot.
  const { visible, acked } = applyAcks(attention, cs.ackedReasons, prDegraded);
  cs.ackedReasons = acked;

  newComments.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  return { attention: visible, newComments };
}

// Every Jira status name — configured or fetched — is free text an admin can
// re-case or pad, so no status comparison in this file may be an exact `===`.
// The review comparison normalized (#64) while In Test / Done / Canceled / To Do
// stayed exact, so a project whose column read "in test" routed review
// case-insensitively and In Test not at all (#67). This helper is the single
// comparison every one of them now goes through. An undefined or blank status
// never matches, including against another blank. `b` may be a configured
// list of names (StatusNames); any entry matching counts.
export const sameStatus = (a: string | undefined, b: StatusNames | undefined): boolean => {
  const x = a?.trim().toLowerCase();
  if (!x || b === undefined) return false;
  return (Array.isArray(b) ? b : [b]).some(n => x === n?.trim().toLowerCase());
};

// Board group order when config.jira.statusOrder is unset (#171).
export const DEFAULT_STATUS_ORDER = ['New', 'To Do', 'Assigned', 'In Progress', 'Code Review', 'In Review', 'In Test', 'Blocked', 'Need Info'];
// Label for cards whose Jira status is empty; that group sorts last.
export const NO_STATUS = '(no status)';

// One group per Jira status, in `order` (sameStatus matching), then any
// status not in it alphabetically, then the no-status group. Cards whose
// status differs only in case or padding share a group. Its label is the
// matching `order` entry, else the first card's trimmed spelling, so it does
// not change with whichever card happens to come first; item order within a
// group is the caller's.
export function statusGroups(items: Item[], order: readonly string[] = DEFAULT_STATUS_ORDER): StatusGroup[] {
  const groups = new Map<string, StatusGroup & { rank: number }>();
  for (const item of items) {
    const name = item.jiraStatus.trim();
    const id = name.toLowerCase();
    let g = groups.get(id);
    if (!g) {
      const i = name ? order.findIndex(o => sameStatus(name, o)) : -1;
      const status = !name ? NO_STATUS : i >= 0 ? order[i]!.trim() : name;
      groups.set(id, g = { status, items: [], rank: !name ? order.length + 1 : i >= 0 ? i : order.length });
    }
    g.items.push(item);
  }
  return [...groups.values()]
    .sort((a, b) => a.rank - b.rank || a.status.localeCompare(b.status))
    .map(({ status, items }) => ({ status, items }));
}

// The single status name to transition a card to when config lists several.
export const primaryStatus = (s: StatusNames): string => (Array.isArray(s) ? s[0] ?? '' : s);

// Unlike To Do / Done, this cannot be decided by status category: Jira files
// both 'In Progress' and 'Code Review' under the same 'indeterminate'
// category, so the name is the only signal. The two stock names stay
// recognised alongside any configured one so existing configs (which have no
// `review` key) keep working (#64).
const REVIEW_ALIASES = ['code review', 'in review'];

export const isInReview = (status: string | undefined, statuses: JiraStatuses | undefined): boolean => {
  const name = status?.trim().toLowerCase();
  if (!name) return false;
  return sameStatus(name, statuses?.review) || REVIEW_ALIASES.includes(name);
};

// Category-first, exact-name fallback. Jira routing must follow the status
// *category*, not one hard-coded name: 'Assigned' is a To Do status, 'Canceled'
// is a Done status, and neither equals the configured todo/done name. Fixtures
// and configs without a category fall back to the exact-name comparison.
export const isCanceled = (card: Card, statuses: JiraStatuses): boolean =>
  sameStatus(card.status, statuses.canceled ?? 'Canceled');

// Name-only, not category: Jira files Blocked under the same 'indeterminate'
// category as In Progress, so the status name is the only signal. Same
// optional-config pattern as canceled/review.
export const isBlocked = (card: Card, statuses: JiraStatuses): boolean =>
  sameStatus(card.status, statuses.blocked ?? 'Blocked');

export const isTodo = (card: Card, statuses: JiraStatuses): boolean =>
  card.statusCategory === 'new' || sameStatus(card.status, statuses.todo);

// Completion is the Jira Done category, minus Canceled (which lives in the Done
// category but is an abandonment, not a completion — see isCanceled).
export const isDone = (card: Card, statuses: JiraStatuses): boolean =>
  !isCanceled(card, statuses) && (card.statusCategory === 'done' || sameStatus(card.status, statuses.done));

// Pre-test statuses: the configured In Progress status (default 'In
// Progress') and the review status(es) (isInReview). This is a NAME
// allowlist, deliberately not "the In Progress category": Jira files In
// Test itself and post-test statuses such as "Ready for Release" / "QA
// Passed" under the same 'indeterminate' category, so the category cannot
// tell before-QA from after-QA. The category is still used to veto: a status
// filed under To Do ('new') or Done never counts, whatever its name. Projects
// with renamed statuses set jira.statuses.inProgress / review.
// Used by both the merged_not_in_test rule and autoTransitionMergedCards so
// the flag and the write can't disagree.
export const isPreTest = (card: Pick<Card, 'status' | 'statusCategory'>, statuses: JiraStatuses): boolean => {
  if (card.statusCategory === 'new' || card.statusCategory === 'done') return false;
  if (sameStatus(card.status, statuses.todo) || sameStatus(card.status, statuses.inTest) || sameStatus(card.status, statuses.done)) return false;
  return sameStatus(card.status, statuses.inProgress ?? 'In Progress') || isInReview(card.status, statuses);
};

export const markReachedTest = (cs: CardState, now: string): void => {
  if (!cs.reachedTestAt || Date.parse(now) > Date.parse(cs.reachedTestAt)) cs.reachedTestAt = now;
};

// True when the card was seen In Test/Done at or after this PR merged. A
// merged PR with no mergedAt (shouldn't happen) is treated as reached when
// the card has ever reached test — the safe direction for an automated write.
export const reachedTestSinceMerge = (cs: CardState, pr: Pick<Pr, 'mergedAt'>): boolean =>
  // Date.parse, not string order: GitHub's "…:00Z" and toISOString's
  // "…:00.000Z" don't sort correctly against each other as strings.
  !!cs.reachedTestAt && (!pr.mergedAt || !(Date.parse(cs.reachedTestAt) < Date.parse(pr.mergedAt)));
