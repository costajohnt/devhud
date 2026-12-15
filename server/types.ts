// Shared types for server/ and mcp/. Mirrors web/src/types.ts's payload
// shapes (Item, DashboardData and friends) so the two sides agree,
// but is defined independently rather than imported across packages: web/
// is a separate Vite/tsc project with its own tsconfig (DOM lib, JSX), and
// server/mcp run under plain Node with native type stripping (no build
// step), so cross-project imports would drag in an incompatible toolchain.

// --- Config ---

// One status name, or several that mean the same thing to the board (e.g.
// ["Code Review", "PR Review"]). Every comparison goes through sameStatus,
// which accepts either form.
export type StatusNames = string | string[];

export interface JiraStatuses {
  todo: StatusNames;
  // When a list, the first entry is the transition target for
  // autoTransitionMerged.
  inTest: StatusNames;
  done: StatusNames;
  // Status name that means the work was abandoned (Jira puts it in the Done
  // category, but it is not a completion). Cards in this status are excluded
  // from the whole dashboard. Optional so existing { todo, inTest, done }
  // config/test fixtures keep working; defaults to 'Canceled' in loadConfig.
  canceled?: StatusNames;
  // Status name that means the work is out for review. Optional: the two
  // common Jira defaults ('Code Review', 'In Review') are always recognised,
  // so this only needs setting for a project that renamed it (#64).
  review?: StatusNames;
  // Status name that means the work is parked waiting on something outside
  // the developer. Optional so existing { todo, inTest, done } config/test
  // fixtures keep working; defaults to 'Blocked' in loadConfig.
  blocked?: StatusNames;
  // Status name for active development. Together with review it forms the
  // "pre-test" allowlist: the only statuses merged_not_in_test may flag and
  // auto-transition may move from (see isPreTest in classify.ts). Optional;
  // defaults to 'In Progress'.
  inProgress?: StatusNames;
}

// Jira status categories: every status rolls up to one of these three. Used
// for To Do / Done routing that must not depend on an exact status name
// ('Assigned' is To Do, 'Canceled' is Done, etc.).
export type StatusCategory = 'new' | 'indeterminate' | 'done' | '';

export interface JiraConfig {
  baseUrl?: string;
  email?: string;
  apiToken?: string;
  projectKey: string;
  accountId: string;
  statuses: JiraStatuses;
  // Board group order, first to last (#171). Matched like every status name
  // (sameStatus); statuses not listed follow, alphabetically. Optional:
  // DEFAULT_STATUS_ORDER in classify.ts applies when absent.
  statusOrder?: string[];
  // Issue types kept off the board (#222): containers like Epics are
  // discussion, not work. Absent = DEFAULT_EXCLUDED_ISSUE_TYPES; [] = none.
  excludeIssueTypes?: string[];
}

// One GitHub credential set, covering a specific list of fully-qualified repos
// (owner/repo). Used when a developer has separate work and personal accounts.
// loadConfig resolves tokenEnv to a token at startup; github.ts never reads the
// env var itself.
export interface GithubIdentity {
  username: string;
  token: string; // resolved from tokenEnv at load time
  // Repos owned by this identity ("name" qualifies with github.org, or
  // "owner/name"). Empty marks the catch-all: it owns every configured repo
  // no other identity lists. With no catch-all, every repo must be listed
  // under exactly one identity. See resolveIdentity in github.ts.
  repos: string[];
}

export interface GithubConfig {
  token: string;
  org: string;
  repos: string[];
  username: string;
  // Multi-identity support (#108). loadConfig always populates both fields,
  // even for single-identity configs (normalised to a one-element array).
  // Test fixtures that construct GithubConfig directly may omit them; the
  // fallback in github.ts keeps single-identity behaviour in that case.
  identities?: GithubIdentity[];
  // All usernames across all identities, for the "self" check in classify.ts.
  usernames?: string[];
}

export interface Config {
  jira: JiraConfig;
  github: GithubConfig;
  port: number;
  demo: boolean;
  writeEnabled: boolean;
  // MCP write tools also need this (audit M4). Optional: defaults false.
  mcpWriteEnabled?: boolean;
  // Optional so test fixtures and older config.json files need no change;
  // the server applies DEFAULT_REFRESH_INTERVAL_SECONDS when absent.
  refreshIntervalSeconds?: number;
  // Comment authors (case-insensitive substring match) whose comments never
  // raise a comment reason and never enter the actionable New
  // Comments queue — e.g. the user themselves ('John') and the Rovo agent.
  // They remain visible in the full activity history. Defaults in loadConfig.
  ignoreAuthors?: string[];
  // When true, cards flagged merged_not_in_test (PR merged, card not yet In
  // Test or Done) are automatically transitioned to the In Test status after
  // each tick. Off by default so no existing deployment changes behavior.
  // Acked cards are never auto-transitioned; per-card errors are logged and
  // the batch continues. Requires writeEnabled: true. Skipped entirely on a
  // degraded refresh, only moves pre-test statuses (isPreTest), and fires at
  // most once per (card, merged PR) — see autoTransitionMergedCards.
  autoTransitionMerged?: boolean;
  // When true, a card in a To Do-category status whose work has started (an
  // open linked PR, or a branch naming its key) is moved to In Progress
  // after each tick (#176). Off by default; requires writeEnabled. Same
  // gates and read-back as autoTransitionMerged, once per card ever; see
  // autoTransitionStartedCards.
  autoTransitionStarted?: boolean;
  // Readiness rules autoTransitionMerged applies before moving a card (#175).
  // loadConfig always fills it; optional so test fixtures can omit it.
  autoTransition?: AutoTransitionConfig;
}

export interface AutoTransitionConfig {
  // A card carrying this Jira label (case-insensitive) needs more than one
  // PR, so one merge is not "done": no transition, merged_multi_pr instead.
  multiPrLabel: string;
  // PR base branch -> Fix Version name, set on a card that has none. Keys
  // are exact branch names, or a prefix ending in "*" ("release/*").
  fixVersionByBaseBranch: Record<string, string>;
  // QA block appended to a description that has none. {prTitle}, {prUrl}
  // and {prBody} are filled in. Absent: the PR body plus its link.
  qaTemplate?: string;
}

// --- Jira cards ---

export interface JiraComment {
  // Jira comment id. Optional: fixtures and pre-existing lastCards lack it.
  // Used to skip legacy write-back comments (State.postedCommentIds).
  id?: string;
  author: string;
  authorId?: string;
  body: string;
  createdAt: string | null;
  // Posted by a Jira app (accountType 'app', e.g. Automation for Jira):
  // tracker automation never raises Needs Attention (#173).
  automation?: boolean;
}

export interface Card {
  key: string;
  summary: string;
  status: string;
  // Jira status category key ('new' | 'indeterminate' | 'done'). Optional so
  // existing fixtures without it fall back to exact status-name matching.
  statusCategory?: StatusCategory;
  // Jira Fix Version names (a card can target more than one release). Empty
  // array means no Fix Version is set, which the detail view flags explicitly.
  fixVersions?: string[];
  // Jira labels. Optional: fixtures and pre-existing lastCards lack it.
  labels?: string[];
  description: string;
  url: string;
  createdAt: string | null;
  updatedAt: string | null;
  myAccountId: string;
  // Jira accountId of the card's assignee. Optional: fixtures and demo cards
  // omit it, and callers treat undefined as "unknown", not "not mine".
  assigneeId?: string;
  comments: JiraComment[];
}

// --- GitHub PRs ---

export type PrState = 'open' | 'merged' | 'closed';
export type CiStatus = 'passing' | 'failing' | 'pending' | 'unknown';
export type ReviewState = 'review_required' | 'changes_requested' | 'approved' | 'none';

export interface PrComment {
  author: string;
  body: string;
  createdAt: string | null | undefined;
  // A GitHub bot account (user type Bot, or a [bot] login): never a human
  // waiting on a reply (#173). Copilot comments as "Copilot", type Bot.
  isBot?: boolean;
}

export interface PrReview {
  by: string;
  state: 'approved' | 'changes_requested';
  at: string;
}

export interface Pr {
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  branch: string;
  // Branch the PR merges into (GraphQL baseRefName). Optional: fixtures and
  // pre-existing lastPrs lack it.
  baseBranch?: string;
  state: PrState;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  ciStatus: CiStatus;
  // Only set while ciStatus is 'failing': the failed checks that are not also
  // failing on the base branch. [] = all pre-existing, so not this PR's fault
  // and not a ci_failing reason; undefined = unknown, keep flagging (#79)
  // unless ciBasePending says why it is unknown.
  ciNewFailures?: string[];
  // Set while ciStatus is 'failing' and the base branch's CI is still running,
  // so ciNewFailures could not be computed this refresh. refresh() carries the
  // previous verdict over; with none to carry, classify does not flag (#86).
  ciBasePending?: boolean;
  reviewState: ReviewState;
  // The human review behind reviewState (newest change request, or newest
  // approval), set by enrichPr: the event a changes_requested or
  // ready_to_merge ack is scoped to. Absent when unknown (older lastPrs).
  reviewedAt?: string;
  reviewedBy?: string;
  // Each human reviewer's latest approval or change request (github.ts
  // latestReviews), for the card's event trail (#174). Absent in older lastPrs.
  reviews?: PrReview[];
  // When the head commit's CI verdict landed (newest check completion), set
  // while ciStatus is passing or failing. Trail only (#174).
  ciAt?: string;
  // Head commit SHA: the event a ci_failing ack is scoped to.
  headSha?: string;
  isDraft?: boolean;
  comments: PrComment[];
  // Set once enrichPr has filled comments/reviewState. refresh() reuses a
  // last-known PR's enrichment when its updatedAt is unchanged, and an
  // enriched PR with no comments is otherwise indistinguishable from one
  // that was never linked (#72).
  enriched?: boolean;
  // When enrichPr last ran for this PR. refresh() treats an enrichment
  // recorded within a couple of seconds of the updatedAt it saw as
  // unconfirmed and re-enriches it once, because GitHub's timestamps are
  // whole seconds and a comment landing in the same second leaves updatedAt
  // equal while the comment list is stale (#75).
  enrichedAt?: string;
  // Set by refresh() once an enrichment has been re-checked (or was never in
  // doubt) for this updatedAt. It is what makes the re-check one-shot: the
  // time comparison alone re-fires on every poll when this host's clock runs
  // behind GitHub's, and only a moved updatedAt clears the flag, because a
  // fresh enrichPr result never carries it.
  enrichConfirmed?: boolean;
}

// --- Board / snapshot payload (mirrors web/src/types.ts) ---

export interface NewComment {
  source: 'github' | 'jira';
  author: string;
  body: string;
  createdAt: string | null;
}

export interface PrRef {
  repo: string;
  number: number;
  url: string;
  branch: string;
  state: PrState;
  ciStatus: CiStatus;
  // Only set while ciStatus is 'failing': the failed checks that are not also
  // failing on the base branch. [] = all pre-existing, so not this PR's fault
  // and not a ci_failing reason; undefined = unknown, keep flagging (#79)
  // unless ciBasePending is set (base CI still running, #86).
  ciNewFailures?: string[];
  ciBasePending?: boolean;
  reviewState: ReviewState;
  isDraft?: boolean;
}

// The event behind one attention reason (#172/#173): id is its fingerprint
// (an ack records it, and the reason stays hidden until a newer event brings
// a different id), at and actor say when and who, where known. Shaped so a
// card can show its latest event (#174).
export interface AttentionEvent {
  id: string;
  at: string | null;
  actor: string | null;
}

// One card trail entry (#174). text reads on its own ("Kevin approved",
// "You moved to In Test"); actor is who did it, null when unknown.
export interface TrailEvent {
  kind: string;
  text: string;
  actor: string | null;
  at: string;
}

// An ack (CardState.acks): the event id it was taken at, and that event's
// time, or the data horizon when the event's time (or the event) was not
// known. A different event re-raises only if it is not older than this, so
// a fingerprint that falls back to an earlier event (the newest of two
// change-requesting reviewers approves) does not bring back old news.
export interface Ack {
  id: string;
  at: string | null;
}

export interface Item {
  key: string;
  summary: string;
  jiraStatus: string;
  jiraUrl: string;
  fixVersions?: string[];
  attention: string[];
  // The event behind each visible attention reason. Optional: absent in
  // snapshots persisted before #172.
  events?: Record<string, AttentionEvent>;
  // Quiet card flags ('missing_qa_instructions', 'missing_fix_version'):
  // shown on the card, never in Needs Attention. Optional like events.
  flags?: string[];
  // Recent events on the card, newest first, at most TRAIL_MAX (refresh.ts
  // cardTrail, #174): context only, never Needs Attention. Optional: absent
  // in snapshots persisted before it existed.
  trail?: TrailEvent[];
  newComments: NewComment[];
  comments: NewComment[];
  pr: PrRef | null;
  createdAt: string | null;
  updatedAt: string | null;
  daysSinceActivity: number | null;
}

// One board group: every active card in one Jira status. Snapshot.groups is
// ordered by config.jira.statusOrder (classify.ts statusGroups).
export interface StatusGroup {
  status: string;
  items: Item[];
}

// Someone else's open PR waiting on this user's review. id is the PR ref
// "owner/repo#n", which is also the key a dismissal (ack) uses.
export interface ReviewRequest {
  id: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string;
  // When the review was requested (latest request event), else null.
  requestedAt: string | null;
  updatedAt: string;
  // Dismissed from the queue until the PR changes again (State.prs).
  dismissed: boolean;
  // Why a PR the user is not (or no longer) requested on is waiting (#179):
  // commits after their review, or a reply to their comment. Absent for a
  // plain review request (and in state from before #179). `at` and `actor`
  // are the oldest such event and who made it.
  reason?: ReviewReason;
  at?: string;
  actor?: string;
}

// The Needs Attention reasons of a PR under review (#179); ackable by PR ref.
export type ReviewReason = 'review_requested' | 'review_new_commits' | 'review_reply';

// One Needs Attention entry (server/queue.ts): a single pending thing, e.g.
// CI failing or unread PR comments, from one AttentionSource. It need not
// have a card (#178): cardKey says which, so the UI never asks the source.
// id is `${key}:${reason}`.
export interface QueueEntry {
  id: string;
  // The AttentionSource that produced it, e.g. 'jira' or 'github'. Optional:
  // absent in snapshots persisted before #178.
  source?: string;
  // The board card this entry opens, or null when it has none. Optional:
  // absent before #178, where kind 'card' meant cardKey = key.
  cardKey?: string | null;
  // Who caused it (reviewer, commenter, mover), when known.
  actor?: string | null;
  // 'card': key is a Jira key on the board. 'pr': key is a PR ref
  // ("owner/repo#n") with no card, e.g. a review request.
  kind: 'card' | 'pr';
  key: string;
  summary: string;
  reason: string;
  // The reason's rank in REASONS (server/reasons.ts), 1 = most urgent.
  priority: number;
  title: string;
  // Extra context: the failing checks, or the newest unread comment.
  detail: string | null;
  // Where to go to address it (the PR or the Jira card).
  url: string;
  // How long it has been waiting: the oldest unread comment for a comment
  // reason, the request time for a review request, and for a state reason
  // when the entry first appeared (State.queueSeen), else the card's last
  // update.
  at: string | null;
  // The event behind the entry (AttentionEvent.id), when it has one: a
  // newer event on an entry that never left is news to notify about.
  eventId?: string;
}

// One of the user's open PRs that no card links to. It still feeds Needs
// Attention (kind 'pr', key "owner/repo#n") from its own PR reasons.
export interface UnlinkedPr {
  repo: string;
  number: number;
  url: string;
  title: string;
  state: string;
  // Optional: absent in snapshots persisted before the queue covered them.
  attention?: string[];
  events?: Record<string, AttentionEvent>;
  newComments?: NewComment[];
  pr?: PrRef;
  updatedAt?: string | null;
}

// A card Jira has marked complete (Done category, excluding Canceled). Drives
// the Done page. Carries the linked PR (if any) purely as supporting context.
export interface DoneCard {
  key: string;
  summary: string;
  jiraStatus: string;
  jiraUrl: string;
  pr: PrRef | null;
  doneAt: string | null;
}

// A card this user reported (Jira reporter), any project, any status. Drives
// the Filed page and its stat card; never enters the board groups.
export interface FiledCard {
  key: string;
  summary: string;
  jiraStatus: string;
  jiraUrl: string;
  createdAt: string | null;
  // Feeds the next fetch's watermark (jira.ts fetchFiledCards). Optional:
  // snapshots persisted before #81 lack it, which just forces one full fetch.
  updatedAt?: string | null;
}

export interface ActivityEntry {
  type: 'merged' | 'closed' | 'comment';
  label: string;
  url: string;
  date: string;
}

export interface PrLogEntry {
  id: string;
  repo: string;
  openedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
}

export interface Snapshot {
  updatedAt: string | null;
  // When this snapshot's data was read: taken before the first fetch, and
  // never later than an earlier read a source fell back to. It is the "seen"
  // horizon for acks, so a comment that lands while a refresh is running is
  // still new afterwards. updatedAt (build completion) is for display only.
  // Optional: absent in snapshots persisted before it existed.
  dataAsOf?: string | null;
  errors: { jira: string | null; github: string | null };
  // Every active (not Done, not Canceled) card, one group per Jira status.
  // Snapshots persisted with the old `buckets` are rebuilt by migrateSnapshot.
  groups: StatusGroup[];
  // Ranked Needs Attention list derived from groups (server/queue.ts).
  // Absent in older snapshots; migrateSnapshot backfills [].
  // Older snapshots named it `queue` (pre-#172), which migrateSnapshot
  // reads; 0.3.0 stopped writing that alias.
  needsAttention: QueueEntry[];
  // Open PRs requesting this user's review. Absent in older snapshots;
  // migrateSnapshot backfills [].
  reviewRequests: ReviewRequest[];
  unlinkedPrs: UnlinkedPr[];
  // Completion is driven by the Jira Done category (a merged PR only means code
  // is ready for QA). A merged PR rides along on its active card's `pr` as
  // supporting context; merged/closed PRs in the last 7 days show in
  // recentActivity. There is no Merged/Closed page or counter.
  doneCards: DoneCard[];
  doneTotal: number;
  newlyDone: string[];
  recentActivity: ActivityEntry[];
  prLog: PrLogEntry[];
  // Cards this user reported, newest first. Absent in snapshots persisted
  // before the field existed; migrateSnapshot in state.ts backfills it.
  filed: FiledCard[];
}

// --- Local state (data/state.json) ---

export interface CardState {
  lastSeenPr: string | null;
  lastSeenJira: string | null;
  // Acked state reasons (STATE_REASONS), each with the event it was acked
  // at: the reason stays hidden until a newer event (applyAcks in
  // classify.ts). An id of '' adopts the current event, unless that event is
  // newer than the ack's time: what a pre-#172 ackedReasons entry loads as,
  // and what an ack of an event with no known id records. Optional: absent
  // until the first ack.
  acks?: Record<string, Ack> | null;
  // When reading this card's changelog last failed (refresh.ts
  // detectStatusChanges): it is retried at most once an hour.
  statusReadFailedAt?: string | null;
  // Last refresh at which the card was seen In Test or in Done (ISO time).
  // merged_not_in_test is suppressed when this is at or after the PR's
  // mergedAt: the card already went through QA for that merge, so being back
  // in In Progress means QA rejected it, not that it was never moved (H1).
  // Optional: absent in pre-existing state files.
  reachedTestAt?: string | null;
  // Data horizon of the last refresh that saw the linked PR open (#223). Once
  // it merges or closes, comments up to here count as seen: the board showed
  // them while it was open. Optional: absent in older state files.
  prOpenAt?: string | null;
  // Last refresh whose Jira fetch returned this card; entries unseen for
  // CARD_STATE_RETENTION_DAYS are pruned (refresh.ts). Optional: absent in
  // older state files, stamped on the next refresh.
  lastSeenAt?: string | null;
  // The card's Jira status as of the last refresh whose Jira fetch answered
  // (refresh.ts detectStatusChanges). A different status on the next fetch
  // is a status change, and only then is the changelog read to learn who
  // made it. Optional: absent until the card is first fetched.
  seenStatus?: Pick<Card, 'status' | 'statusCategory'>;
  // The latest status change, while it was made by someone else (null once
  // the user, automation or devhud moves the card): raises qa_rejected
  // (from In Test or Done back to a pre-test status) or status_changed.
  statusEvent?: StatusEvent | null;
  // The latest status change by anyone but devhud (whose moves are in
  // State.autoTransitioned), for the card's trail (#174). self: the user
  // made it. Optional: absent until a change is read.
  lastMove?: { at: string; actor: string | null; to: string; self?: boolean };
}

export interface StatusEvent extends AttentionEvent {
  from: string;
  to: string;
  qaRejected: boolean;
}

// One auto-transition attempt, keyed in State.autoTransitioned by
// `${cardKey}@${repo}#${number}` so a given merged PR fires at most once per
// card, success or failure (failures are not retried). `skipped` marks an
// attempt abandoned before any POST because the live Jira status no longer
// matched the snapshot (ok is false; error reads "status changed: X -> Y").
// A readiness block or multi-PR label carries retryKey: it is retried once
// the inputs it was decided on change, never on an unchanged card.
export interface AutoTransitionRecord {
  at: string;
  ok: boolean;
  error?: string;
  skipped?: boolean;
  // The event (#174): set once a transition was POSTed. from/to are the
  // live status before and the read-back status after; pr is "repo#n".
  // An auto-start (#176) is keyed `${cardKey}@start` and names what showed
  // the work started: pr, or branch ("repo:branch").
  from?: string;
  to?: string;
  pr?: string;
  branch?: string;
  // Readiness writes made for this attempt, e.g. "fix version 1.2".
  wrote?: string[];
  // Hash of the readiness inputs a block was decided on (writeback.ts
  // readinessKey).
  retryKey?: string;
  // Blocked by the multi-PR label rather than a readiness failure.
  multiPr?: boolean;
  // A readiness write failed (Jira error): retryKey also carries the UTC
  // day, so it is retried at most once a day, not every tick.
  writeFailed?: boolean;
  // The transition was POSTed but its status read-back GET failed: the next
  // tick reads it back once more and settles the record either way.
  readBackPending?: boolean;
  // Set by classifyCard: the card has been seen In Test since this record,
  // and then seen outside it again. They bound the auto_transitioned FYI to
  // the card's first stay In Test, and a failed move's decision item to
  // before the card first reaches In Test.
  seenInTest?: boolean;
  leftTest?: boolean;
}

export interface CelebratedEntry {
  id: string;
  at: string | null;
}

export interface FiledMeta {
  fullFetchAt: string;
  accountId: string;
  baseUrl: string | null;
}

export interface State {
  cards: Record<string, CardState>;
  // Cards celebrated as complete, keyed by Jira card key, so the completion
  // confetti fires once per card. The Done counter is not derived from this —
  // it's the length of the current Done list (see buildSnapshot).
  doneCelebrated: CelebratedEntry[];
  // Lifetime ledger of completed cards, newest first, deduped by key. This is
  // the Done page and the Done counter: Done cards are fetched incrementally
  // against a watermark (jira.ts doneWatermark) rather than re-listed every
  // refresh, so the count is all-time and does not shrink as cards age out of
  // a fetch window. Optional: absent in pre-existing state files, which seed
  // it on the next refresh.
  doneLedger?: DoneCard[];
  // Provenance of lastFiled (refresh.ts filedFetchPlan): when the last
  // full reporter fetch ran and for which Jira account and site. The list is
  // otherwise fetched incrementally, which can never drop a deleted, moved or
  // re-reported card, so a stale stamp or a changed account/site forces a
  // full refetch. Optional: absent in older state files (forces one).
  filedMeta?: FiledMeta;
  lastRefreshAt: string | null;
  snapshot: Snapshot | null;
  lastCards: Card[] | null;
  lastPrs: Pr[] | null;
  // The filed list and review requests the last refresh served: the
  // fallback when their fetch fails (refresh.ts readFiled,
  // readReviewRequests), so the snapshot is only ever output. Optional:
  // absent in older state files, where refresh falls back to the snapshot's
  // copies once and writes these from then on.
  lastFiled?: FiledCard[];
  lastReviewRequests?: ReviewRequest[];
  prLog: Record<string, PrLogEntry>;
  // Auto-transition ledger (see AutoTransitionRecord). Optional: absent in
  // pre-existing state files; loadState defaults it to {}.
  autoTransitioned?: Record<string, AutoTransitionRecord>;
  // Legacy, read-only: ids of Jira comments posted by the comment write-back
  // that older versions had (removed in #177; nothing appends here now).
  // Kept so classify still excludes those old posts from the own-reply
  // watermark; dropping it would make them count as the user answering a
  // question (L3). Optional; loadState defaults it to [].
  postedCommentIds?: string[];
  // Per-PR local state for PRs with no card, keyed by "owner/repo#n".
  // dismissedAt: the PR's updatedAt when its review request was dismissed;
  // the entry comes back once the PR changes. Optional; pruned to the PRs
  // still requesting review on each successful fetch.
  prs?: Record<string, { dismissedAt: string | null }>;
  // Seen-comment horizon and acked reasons for the user's own card-less
  // PRs, keyed by "owner/repo#n" (the card equivalent is CardState). Pruned
  // to the open card-less PRs on each refresh that fetched their repo.
  ownPrs?: Record<string, { lastSeenPr: string | null; acks?: Record<string, Ack> | null }>;
  // When each state-reason entry (QueueEntry.id, e.g.
  // "KEY-1:ci_failing" or "owner/repo#n:ready_to_merge") first appeared,
  // used as its `at` so "waiting" counts from the reason, not the card's
  // last edit. Stamped with the refresh time on first sighting; dropped once
  // the entry leaves the queue (an ack hides it too), so a reason that comes
  // back starts over. Pruning skips ids a failed fetch can't vouch for.
  // Optional: absent in older state files, and the first refresh after that
  // seeds each live entry from its old `at` (updatedAt) instead of now.
  queueSeen?: Record<string, string>;
  // Acks of Needs Attention entries no built-in ack path owns (#203), e.g. a
  // newer AttentionSource's: QueueEntry.id -> entryFingerprint at ack time.
  // The entry stays hidden while its source renders it the same way and
  // comes back once the source changes it. Optional: absent in older files.
  entryAcks?: Record<string, string>;
}

// --- Action / write-back results ---

export type ActionResult =
  // jiraStatus: the acked card's Jira status (its board group), or null when it
  // is not on the board or the key is a PR ref.
  // applied: false when the ack changed nothing (no matching entry on the
  // server's board), so callers can say so instead of reporting success (#222).
  | { ok: true; jiraStatus: string | null; applied?: boolean }
  | { error: string; status?: number };

export interface WriteGateResult {
  blocked: boolean;
  demo?: boolean;
  message?: string;
}

export type WriteResult =
  | { ok: true; demo: true; message: string }
  | { ok: true; transitionedTo?: string; refreshError?: string; saveBlockedError?: string }
  | { error: string; status?: number };
