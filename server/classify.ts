import type { Ack, AttentionEvent, AutoTransitionRecord, Card, Pr, CardState, JiraStatuses, StatusNames, NewComment, PrComment, JiraComment, Item, StatusGroup } from './types.ts';
import { REASONS, STATE_REASONS, isReason } from './reasons.ts';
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
export const isIgnoredAuthor = (name: string | null | undefined, ignore: string[]): boolean => {
  const n = (name ?? '').toLowerCase();
  return !!n && ignore.some(a => n.includes(a.toLowerCase()));
};

// GitHub App accounts ("dependabot[bot]"). Bots are never a human reviewer
// or commenter (#173): their reviews and comments raise nothing. A bot
// running as a plain user account needs ignoreAuthors.
export const isBotLogin = (login: string | undefined): boolean => /\[bot\]$/i.test(login ?? '');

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

export type Events = Record<string, AttentionEvent>;

// The newest of some comments as an event: a newer comment is a new event.
const newestComment = (cs: NewComment[]): AttentionEvent => {
  const c = cs.reduce((a, b) => (b.createdAt ?? '') > (a.createdAt ?? '') ? b : a);
  return { id: c.createdAt ?? '', at: c.createdAt, actor: c.author };
};

// The reasons a PR alone produces, card or no card. classifyCard and the
// card-less PRs in buildSnapshot both use this, so the two can't drift.
export function prAttention(pr: Pr, lastSeenPr: string | null | undefined, selfNames: Set<string>, ignoreAuthors: string[], openSeenAt?: string | null): { attention: string[]; events: Events; newComments: NewComment[] } {
  const attention: string[] = [];
  const events: Events = {};
  const raise = (reason: string, e: AttentionEvent) => { attention.push(reason); events[reason] = e; };
  // Red CI that is red on the base branch too is not this PR's problem;
  // ciNewFailures is [] only when every failed check also fails there (#79).
  // Unknown flags too, except while the base branch's own CI is still running
  // and there is no earlier verdict to go on (#86). The event is the failing
  // head: a re-run failing on the same commit is not news, a new push is.
  if (pr.ciStatus === 'failing' && pr.state === 'open' && ciFailureIsNew(pr)) raise('ci_failing', { id: pr.headSha ?? '', at: null, actor: null });
  // Review outcomes on an open PR. ready_to_merge waits for green CI: not
  // while running, not while red. Both are scoped to the human review behind
  // them (bots never count, github.ts), so the user's own push never
  // re-raises one.
  const review = { id: pr.reviewedAt ? `${pr.reviewedBy ?? ''}@${pr.reviewedAt}` : '', at: pr.reviewedAt ?? null, actor: pr.reviewedBy ?? null };
  if (pr.state === 'open' && pr.reviewState === 'changes_requested') raise('changes_requested', review);
  if (pr.state === 'open' && !pr.isDraft && pr.reviewState === 'approved' && pr.ciStatus === 'passing') raise('ready_to_merge', review);
  // A merged or closed PR's earlier comments are settled (#223), but only
  // those the board could have shown: up to the last refresh that saw it open
  // (openSeenAt), else up to the merge or close. A comment that landed just
  // before a merge, inside one refresh interval, still raises.
  const endedAt = pr.state === 'open' ? null : pr.mergedAt ?? pr.closedAt;
  const settled = endedAt && openSeenAt && after(endedAt, openSeenAt) ? openSeenAt : endedAt;
  const seen = settled && after(settled, lastSeenPr) ? settled : lastSeenPr;
  const newComments = (pr.comments ?? [])
    .filter(c => !selfNames.has(c.author.toLowerCase()) && !c.isBot && !isBotLogin(c.author) && !isIgnoredAuthor(c.author, ignoreAuthors) && after(c.createdAt, seen))
    .map(githubNewComment);
  if (newComments.length) raise('new_pr_comments', newestComment(newComments));
  return { attention, events, newComments };
}

// Is ISO time a after b? Parsed, since Jira and GitHub write different
// offsets. Anything else (hand-written times) compares as strings: Date.parse
// is lenient enough to read "T1" as a date.
const iso = (s: string) => /^\d{4}-\d\d-\d\dT/.test(s) ? Date.parse(s) : NaN;
const later = (a: string, b: string): boolean => {
  const x = iso(a), y = iso(b);
  return Number.isNaN(x) || Number.isNaN(y) ? a > b : x > y;
};

// Event-scoped acks (#172), shared by cards (classifyCard) and card-less PRs.
// An acked state reason stays hidden while its event is the one acked. A
// different event re-raises it, unless both times are known and the
// current event is not newer than the acked one: a fingerprint that falls
// back to an earlier event (the newest of two change-requesting reviewers
// approves, so the older request decides again) is old news. An ack of ''
// (a pre-#172 ack, or one taken when the event id was unknown) adopts the
// current event, except one newer than the ack. Acks outlive their reason
// clearing, so CI flapping on one commit or a re-approval of the same review
// stays quiet; only '' acks are dropped then, matching the old "forgotten
// once clear" rule they came from. While PR data is degraded nothing a PR
// feeds is rewritten and those acked reasons stay hidden: stale data must not
// re-raise or adopt anything. Jira-only reasons don't read PR data, so they
// follow the normal rule. Junk (non-state reasons, malformed acks from a
// hand-edited file) is dropped.
export function applyAcks(attention: string[], events: Events, acks: Record<string, Ack> | null | undefined, prDegraded: boolean): { visible: string[]; acks: Record<string, Ack> | null } {
  const kept: Record<string, Ack> = {};
  for (const [r, ack] of Object.entries(acks ?? {})) {
    if (!isReason(r) || !STATE_REASONS.includes(r) || typeof ack?.id !== 'string' || (ack.at !== null && typeof ack.at !== 'string')) continue;
    const e = events[r];
    if (prDegraded && REASONS[r].source !== 'jira') kept[r] = ack;
    else if (!e) { if (ack.id) kept[r] = ack; }
    else if (e.id === ack.id) kept[r] = ack;
    else if (e.at && ack.at) { if (!later(e.at, ack.at)) kept[r] = ack.id ? ack : { id: e.id, at: ack.at }; }
    else if (!ack.id) kept[r] = { id: e.id, at: e.at ?? ack.at };
  }
  return { visible: attention.filter(r => !Object.hasOwn(kept, r)), acks: Object.keys(kept).length ? kept : null };
}

// qa_rejected / status_changed from the card's stored status event
// (refresh.ts detectStatusChanges). Event reasons, not conditions: shown
// until acked or until the card's next status change replaces the event.
export function statusAttention(cs: CardState): { attention: string[]; events: Events } {
  const e = cs.statusEvent;
  if (!e) return { attention: [], events: {} };
  const reason = e.qaRejected ? 'qa_rejected' : 'status_changed';
  return { attention: [reason], events: { [reason]: { id: e.id, at: e.at, actor: e.actor } } };
}

// How long per-card state survives unseen (refresh.ts prunes after this), and
// so how old a merge can be and still raise merged_not_in_test.
export const CARD_STATE_RETENTION_DAYS = 90;
// How recent a branch head commit must be to count as an auto-start (#176).
export const AUTO_START_BRANCH_DAYS = 14;
// Recent enough to still be news: less than `days` before now. An unknown or
// unparseable time is not.
export const withinDays = (at: string | null | undefined, now: string, days: number): boolean =>
  !!at && Date.parse(now) - Date.parse(at) < days * 86_400_000;

export interface ClassifyResult {
  attention: string[];
  events: Events;
  // Quiet card flags (Item.flags): never in Needs Attention.
  flags: string[];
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
// The auto-start rule's key (#176): one entry per card, ever. A merged-rule
// id always carries "#", so the two never collide.
export const autoStartId = (key: string): string => `${key}@start`;
export const isAutoStartId = (id: string): boolean => id.endsWith('@start');

// auto_start_blocked (#176): devhud's move to In Progress failed (no such
// transition, or Jira read the card back elsewhere) and the card still sits
// where that left it: its read-back status, else a To Do status. A skip
// (a human moved the card first) and a pending read-back raise nothing. The
// event is the ledger id plus the failure kind, like auto_transition_blocked.
export function startAttention(card: Pick<Card, 'key' | 'status' | 'statusCategory'>, rec: AutoTransitionRecord | undefined, statuses: JiraStatuses): { attention: string[]; events: Events } {
  if (!rec || rec.ok || rec.skipped || rec.readBackPending) return { attention: [], events: {} };
  if (!(rec.to ? sameStatus(card.status, rec.to) : isTodo(card, statuses))) return { attention: [], events: {} };
  return { attention: ['auto_start_blocked'], events: { auto_start_blocked: { id: `${autoStartId(card.key)}|${failureKind(rec.error)}`, at: rec.at, actor: 'devhud' } } };
}

export function classifyCard({ card, pr, cs, statuses, username, usernames, ignoreAuthors = [], prDegraded = false, postedCommentIds = [], autoTransition, autoStart, now = new Date().toISOString() }: {
  card: Card; pr: Pr | null; cs: CardState; statuses: JiraStatuses; username: string;
  // This card's State.autoTransitioned entry for its current PR, if any.
  autoTransition?: AutoTransitionRecord;
  // Its auto-start entry (autoStartId), passed only while
  // autoTransitionStarted is on.
  autoStart?: AutoTransitionRecord;
  // All self usernames across identities (#108). When present, a PR comment
  // from any of these logins is treated as "self" and not flagged as new.
  // When absent, only the single `username` is treated as self (legacy path).
  usernames?: string[];
  ignoreAuthors?: string[];
  // Ids of Jira comments posted by the comment write-back of older versions
  // (State.postedCommentIds, legacy-only since #177). They carry the user's
  // accountId but are not a reply the user typed, so they must not advance
  // the own-reply watermark (L3).
  postedCommentIds?: readonly string[];
  // Injectable clock for the reachedTestAt stamp below.
  now?: string;
  // True when this refresh's PR data is degraded (GitHub fetch or enrichment
  // errors). Ack ids are mostly PR events, so rewriting acks against a
  // degraded view would drop them and put the reason back in Needs
  // Attention on the next healthy refresh.
  prDegraded?: boolean;
}): ClassifyResult {
  const attention: string[] = [];
  const events: Events = {};
  const raise = (reason: string, e: AttentionEvent) => { attention.push(reason); events[reason] = e; };
  const newComments: NewComment[] = [];
  // Build the set of "self" usernames once. Single-identity configs and all
  // existing callers pass only `username`; multi-identity configs also pass
  // `usernames` so every configured login is treated as self.
  // GitHub logins are case-insensitive, so compare lowercased.
  const selfNames = new Set((usernames ?? [username]).map(u => u.toLowerCase()));

  if (pr) {
    const p = prAttention(pr, cs.lastSeenPr, selfNames, ignoreAuthors, cs.prOpenAt);
    attention.push(...p.attention);
    Object.assign(events, p.events);
    newComments.push(...p.newComments);
  }
  for (const st of [statusAttention(cs), startAttention(card, autoStart, statuses)]) {
    attention.push(...st.attention);
    Object.assign(events, st.events);
  }

  // The developer's own latest tracker comment is an implicit watermark
  // alongside the explicit ack: replying is the resolution of "somebody is
  // waiting on you", so third-party comments older than that reply no longer
  // count as new. A comment that lands after the reply flags again (#85).
  // Comments posted by older versions' comment write-back (legacy
  // postedCommentIds) are excluded: an agent's automated "PR updated" note
  // must not silently answer QA (L3).
  const posted = new Set(postedCommentIds);
  let seenJira = cs.lastSeenJira;
  for (const c of card.comments ?? []) {
    if (c.id && posted.has(c.id)) continue;
    if (c.authorId === card.myAccountId && c.createdAt && (!seenJira || c.createdAt > seenJira)) seenJira = c.createdAt;
  }
  const jiraNew = (card.comments ?? []).filter(c =>
    c.authorId !== card.myAccountId && !c.automation && !isIgnoredAuthor(c.author, ignoreAuthors) && after(c.createdAt, seenJira)).map(jiraNewComment);
  if (jiraNew.length) {
    raise('new_jira_comments', newestComment(jiraNew));
    newComments.push(...jiraNew);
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
  const recentMerge = !pr?.mergedAt || withinDays(pr.mergedAt, now, CARD_STATE_RETENTION_DAYS);
  if (pr?.state === 'merged' && recentMerge && isPreTest(card, statuses) && !reachedTestSinceMerge(cs, pr)) {
    raise('merged_not_in_test', { id: `${pr.repo}#${pr.number}`, at: pr.mergedAt, actor: null });
  }

  // Auto-transition outcomes (writeback.ts autoTransitionMergedCards, #175).
  // The caller passes the record only while autoTransitionMerged is on.
  const rec = autoTransition;
  if (rec && pr) {
    const id = autoTransitionId(card.key, pr);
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
      if (rec.pr && inTest && !rec.leftTest && withinDays(rec.at, now, AUTO_TRANSITIONED_FYI_DAYS)) raise('auto_transitioned', { id, at: rec.at, actor: 'devhud' });
    } else if (!rec.skipped && !rec.readBackPending) {
      // A decision: a readiness block or the multi-PR label while the merge
      // is still unhandled; a POSTed move that failed or read back as some
      // other status while the card has not reached In Test (merged_not_in_
      // test may be gone: the card can sit in a post-test status). A skip
      // (a human moved the card first) needs nothing. The event is the
      // ledger entry plus the failure kind: another merged PR or a
      // different failure re-raises an acked decision.
      const posted = rec.from !== undefined;
      if (posted ? !inTest && !rec.seenInTest : attention.includes('merged_not_in_test')) {
        raise(rec.multiPr ? 'merged_multi_pr' : 'auto_transition_blocked',
          { id: `${id}|${rec.multiPr ? 'multi-pr' : failureKind(rec.error)}`, at: rec.at, actor: 'devhud' });
      }
    }
  }

  // Hand-off gaps on an In Test card: quiet flags on the card, not Needs
  // Attention (#173), since auto-transition fills both at merge time (#175).
  const flags: string[] = [];
  if (sameStatus(card.status, statuses.inTest)) {
    if (!hasQaInstructions(card.description ?? '')) flags.push('missing_qa_instructions');
    if (!(card.fixVersions ?? []).length) flags.push('missing_fix_version');
  }

  // cs is mutated in place; the caller persists card state after the
  // refresh, same as the celebration bookkeeping in buildSnapshot.
  const { visible, acks } = applyAcks(attention, events, cs.acks, prDegraded);
  cs.acks = acks;

  newComments.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  return { attention: visible, events: Object.fromEntries(visible.map(r => [r, events[r]!])), flags, newComments };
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
type StatusOf = Pick<Card, 'status' | 'statusCategory'>;

export const isCanceled = (card: StatusOf, statuses: JiraStatuses): boolean =>
  sameStatus(card.status, statuses.canceled ?? 'Canceled');

// Name-only, not category: Jira files Blocked under the same 'indeterminate'
// category as In Progress, so the status name is the only signal. Same
// optional-config pattern as canceled/review.
export const isBlocked = (card: StatusOf, statuses: JiraStatuses): boolean =>
  sameStatus(card.status, statuses.blocked ?? 'Blocked');

export const isTodo = (card: StatusOf, statuses: JiraStatuses): boolean =>
  card.statusCategory === 'new' || sameStatus(card.status, statuses.todo);

// Completion is the Jira Done category, minus Canceled (which lives in the Done
// category but is an abandonment, not a completion — see isCanceled).
export const isDone = (card: StatusOf, statuses: JiraStatuses): boolean =>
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
export const isPreTest = (card: StatusOf, statuses: JiraStatuses): boolean => {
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
