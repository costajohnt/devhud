import { cardState } from './state.ts';
import { linkPrsToCards, unlinked } from './link.ts';
import { buildQueue } from './queue.ts';
import { hideAckedEntries, pruneEntryAcks } from './entry-acks.ts';
import { JIRA_ONLY_REASONS, PR_ACK_REASONS, REASONS, isReason } from './reasons.ts';
import { CARD_STATE_RETENTION_DAYS, autoStartId, autoTransitionId, prAttention, applyAcks, classifyCard, markReachedTest, isTodo, isDone, isCanceled, isBlocked, isPreTest, isIgnoredAuthor, isBotLogin, sameStatus, withinDays, githubNewComment, jiraNewComment, startAttention, statusAttention, statusGroups, type ClassifyResult } from './classify.ts';
import { fetchJiraCards, fetchFiledCards, fetchStatusChanges, doneWatermark } from './jira.ts';
import { fetchPrs, fetchReviewRequests, enrichPr, isThrottleMessage, resetGithubStats, formatGithubStats } from './github.ts';
import type { Card, CardState, Pr, PrComment, PrRef, JiraComment, State, Config, Snapshot, Item, ActivityEntry, PrLogEntry, NewComment, FiledCard, FiledMeta, ReviewRequest, DoneCard, QueueEntry, AutoTransitionRecord, TrailEvent } from './types.ts';

const DAY = 86400000;

// How long a doneCelebrated entry is kept after its card stops appearing in
// fetches. Deliberately far wider than the Done watermark lag: the gap
// is the safety margin against a double celebration. See the prune in
// pruneState.
export const CELEBRATION_RETENTION_DAYS = 90;
// Per-card state (horizons, acks) for a card absent from every fetch
// for CARD_STATE_RETENTION_DAYS (classify.ts) is dropped; a card that comes
// back starts fresh (audit M20).
export { CARD_STATE_RETENTION_DAYS };

// Which repos' data is degraded this refresh; 'all' when the whole fetch
// failed, null when nothing is.
type Degraded = Set<string> | 'all' | null;

const prView = (p: Pr | null): PrRef | null => p && {
  repo: p.repo, number: p.number, url: p.url, branch: p.branch,
  state: p.state, ciStatus: p.ciStatus, ciNewFailures: p.ciNewFailures,
  ...(p.ciBasePending ? { ciBasePending: true } : {}), reviewState: p.reviewState, isDraft: p.isDraft,
};

const newestFirst = (a: NewComment, b: NewComment) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '');

// Detail-panel activity: last 10 comments PER SOURCE, merged newest-first —
// per-source cap so a chatty PR review can't evict the entire Jira history
// from the panel (the detail view renders the sources as separate sections).
// Independent of newComments, which is seen-horizon-filtered and drives
// attention/badges.
const itemComments = (card: Card, pr: Pr | null): NewComment[] => {
  const fromPr: NewComment[] = (pr?.comments ?? []).map(githubNewComment);
  const fromJira: NewComment[] = (card.comments ?? []).map(jiraNewComment);
  const top10 = (cs: NewComment[]) => cs.sort(newestFirst).slice(0, 10);
  return [...top10(fromPr), ...top10(fromJira)].sort(newestFirst);
};

export const TRAIL_MAX = 5;

// A card's recent events, newest first (#174): reviews, PR lifecycle, the
// head's CI verdict, the newest comment per other person (bots, automation
// and ignoreAuthors left out), Jira status moves and devhud's own
// transitions. Built only from data this refresh already holds; an event
// with no parseable time is skipped. Context only: nothing here feeds Needs
// Attention.
export function cardTrail(card: Card, pr: Pr | null, cs: CardState, ledger: Record<string, AutoTransitionRecord>, config: Config): TrailEvent[] {
  const out: TrailEvent[] = [];
  const add = (kind: string, text: string, actor: string | null, at: string | null | undefined) => {
    if (at && !Number.isNaN(Date.parse(at))) out.push({ kind, text, actor, at });
  };
  const ignore = config.ignoreAuthors ?? [];
  const t = (at: string | null | undefined) => Date.parse(at ?? '') || 0;
  const reviewedAt = new Map<string, number>();
  if (pr) {
    add('pr_opened', 'PR opened', null, pr.createdAt);
    if (pr.mergedAt) add('pr_merged', 'PR merged', null, pr.mergedAt);
    else if (pr.state === 'closed') add('pr_closed', 'PR closed', null, pr.closedAt);
    if (pr.state === 'open' && (pr.ciStatus === 'passing' || pr.ciStatus === 'failing')) {
      add('ci', pr.ciStatus === 'passing' ? 'CI passed' : 'CI failed', null, pr.ciAt);
    }
    // Enrichments from before #174 carry only the deciding review.
    const reviews = pr.reviews ?? (pr.reviewedAt && pr.reviewedBy && (pr.reviewState === 'approved' || pr.reviewState === 'changes_requested')
      ? [{ by: pr.reviewedBy, state: pr.reviewState, at: pr.reviewedAt }] : []);
    const self = new Set((config.github.usernames ?? [config.github.username]).map(u => u.toLowerCase()));
    for (const r of reviews) {
      if (!r.by) continue;
      const mine = self.has(r.by.toLowerCase());
      add('review', `${mine ? 'You' : r.by} ${r.state === 'approved' ? 'approved' : 'requested changes'}`, mine ? null : r.by, r.at);
      reviewedAt.set(r.by.toLowerCase(), Math.max(reviewedAt.get(r.by.toLowerCase()) ?? 0, t(r.at)));
    }
    const newest = new Map<string, PrComment>();
    for (const c of pr.comments ?? []) {
      if (!c.author || self.has(c.author.toLowerCase()) || c.isBot || isBotLogin(c.author) || isIgnoredAuthor(c.author, ignore)) continue;
      const prev = newest.get(c.author);
      if (!prev || t(c.createdAt) > t(prev.createdAt)) newest.set(c.author, c);
    }
    // A review's body and inline comments are comments too: a reviewer's
    // verdict stands for everything they said up to it.
    for (const c of newest.values()) {
      if (t(c.createdAt) > (reviewedAt.get(c.author.toLowerCase()) ?? 0)) add('pr_comment', `${c.author} commented on the PR`, c.author, c.createdAt);
    }
  }
  const jira = new Map<string, JiraComment>();
  for (const c of card.comments ?? []) {
    const who = c.author || c.authorId || '';
    if (!who || c.authorId === card.myAccountId || c.automation || isIgnoredAuthor(c.author, ignore)) continue;
    const prev = jira.get(who);
    if (!prev || t(c.createdAt) > t(prev.createdAt)) jira.set(who, c);
  }
  for (const [who, c] of jira) add('jira_comment', `${who} commented in Jira`, who, c.createdAt);
  // A status event from before lastMove existed stands in for it.
  const move = cs.lastMove ?? (cs.statusEvent?.at ? { at: cs.statusEvent.at, actor: cs.statusEvent.actor, to: cs.statusEvent.to, self: false } : undefined);
  if (move) add('status', move.self ? `You moved to ${move.to}` : move.actor ? `${move.actor} moved to ${move.to}` : `Moved to ${move.to}`, move.self ? null : move.actor, move.at);
  for (const [id, r] of Object.entries(ledger)) {
    if (id.startsWith(`${card.key}@`) && r.ok && r.to) add('auto_transition', `devhud moved to ${r.to}`, 'devhud', r.at);
  }
  return out.sort((a, b) => t(b.at) - t(a.at) || a.kind.localeCompare(b.kind) || a.text.localeCompare(b.text)).slice(0, TRAIL_MAX);
}

// Upsert every fetched PR into the lifecycle log, keyed by "org/repo#num".
// Runs on every refresh (real and demo) so prLog always reflects the latest
// known state of every PR ever seen. Never deletes entries — history only.
// closedAt only fires for closed-and-unmerged PRs; a merged PR gets mergedAt,
// not closedAt, mirroring oss-autopilot's Opened/Merged/Closed series.
function upsertPrLog(state: State, prs: Pr[]): void {
  for (const p of prs) {
    const id = `${p.repo}#${p.number}`;
    state.prLog[id] = {
      id,
      repo: p.repo,
      openedAt: p.createdAt ?? null,
      mergedAt: p.mergedAt ?? null,
      // closedAt from GitHub's own closed_at, not updatedAt: post-close
      // activity (a comment, a label) bumps updated_at and would silently
      // shift the PR between chart months on every refresh.
      closedAt: p.state === 'closed' ? (p.closedAt ?? p.updatedAt ?? null) : null,
    };
  }
}

export function buildSnapshot({ cards, prs, state, config, errors, degradedPrRepos, degradedRequestRepos = 'all', linked = linkPrsToCards(cards, prs), filed, reviewRequests = [], dataAsOf = new Date().toISOString() }: {
  cards: Card[]; prs: Pr[]; state: State; config: Config; errors: { jira?: string; github?: string };
  // When the data was read (see Snapshot.dataAsOf). refresh() passes the time
  // before its first fetch; direct callers get the build start.
  dataAsOf?: string;
  reviewRequests?: ReviewRequest[];
  // Cards this user reported (jira.ts fetchFiledCards). Optional so callers
  // that don't fetch them (tests, direct use) get an empty list.
  filed?: FiledCard[];
  // Which repos' PR data is degraded this refresh ('all' = the whole GitHub
  // fetch failed). Callers that don't track it (tests, direct use) default to
  // 'all' whenever errors.github is set — conservative, never prunes acks on
  // any error. refresh() passes the precise set so one permanently broken
  // repo in the config doesn't disable ack-pruning for every other repo's
  // cards forever.
  degradedPrRepos?: Set<string> | 'all';
  // Repos (lowercased) whose review-request search failed this refresh
  // ('all' = the whole search failed). Their dismissals survive the prune.
  // Defaults to 'all': callers that don't fetch review requests never prune
  // dismissals.
  degradedRequestRepos?: Set<string> | 'all';
  // PR-to-card links. refresh() already computed them to choose what to
  // enrich and passes them through; direct callers get them computed here.
  linked?: Map<string, Pr>;
}): Snapshot {
  state.prLog ??= {};
  state.doneCelebrated ??= [];
  upsertPrLog(state, prs);

  // Both state-based attention reasons derive from PR data; when a card's PR
  // data is degraded this refresh, classify's ack-pruning must not treat
  // "reason missing from this refresh" as "reason cleared" — that would wipe
  // acks a healthy refresh would have kept.
  const degraded: Degraded = degradedPrRepos ?? (errors.github ? 'all' : null);

  // The first refresh after state.ownPrs existed treats existing comments on
  // card-less PRs as seen instead of flooding the queue with their history.
  const firstOwnPrs = state.ownPrs === undefined;
  state.ownPrs ??= {};
  const nowIso = new Date().toISOString();

  const board = classifyCards({ cards, linked, state, config, degraded, dataAsOf });
  const doneLedger = mergeDoneLedger(state, board.doneCards, board.notDone);
  const unlinkedPrs = buildUnlinkedPrs({ prs, linked, state, config, degraded, initialSeen: firstOwnPrs ? nowIso : null });

  // A dismissed review request stays hidden until the PR changes after the
  // dismissal (a new push, comment or re-request bumps updatedAt).
  const requests = reviewRequests.map(rr => {
    const d = state.prs?.[rr.id]?.dismissedAt;
    return { ...rr, dismissed: !!d && !(Date.parse(rr.updatedAt) > Date.parse(d)) };
  });

  const { items, newlyDone } = board;
  const groups = statusGroups(items, config.jira.statusOrder);
  const statuses = config.jira.statuses;

  // Stamp state-reason entries the queue shows for the first time. The first
  // refresh after state.queueSeen existed seeds from the old `at` (updatedAt)
  // so nothing on an upgraded board jumps to "just now".
  const firstQueueSeen = state.queueSeen === undefined;
  state.queueSeen ??= {};
  const unstamped = buildQueue(groups, statuses, requests, unlinkedPrs);
  // A card that just linked a card-less PR carries on that PR's wait.
  const prRef = new Map(items.flatMap(i => i.pr ? [[i.key, `${i.pr.repo}#${i.pr.number}`] as const] : []));
  for (const e of unstamped) {
    if (!isReason(e.reason) || !REASONS[e.reason].stateful) continue;
    const ref = prRef.get(e.key);
    state.queueSeen[e.id] ??= (ref && state.queueSeen[`${ref}:${e.reason}`]) || (firstQueueSeen ? (e.at ?? nowIso) : nowIso);
  }

  pruneState({ state, cards, prs, nowIso, jiraFailed: !!errors.jira, doneCards: board.doneCards, degraded, reviewRequests, degradedRequestRepos, queue: unstamped, items });

  // Id acks (#203) live while their entry does; any failed fetch keeps them.
  if (!errors.jira && !errors.github && !degraded && degradedRequestRepos !== 'all' && !degradedRequestRepos.size) pruneEntryAcks(state.entryAcks, unstamped);
  const needsAttention = hideAckedEntries(buildQueue(groups, statuses, requests, unlinkedPrs, state.queueSeen, state.autoTransitioned), state.entryAcks);
  return {
    updatedAt: new Date().toISOString(),
    dataAsOf,
    errors: { jira: errors.jira ?? null, github: errors.github ?? null },
    groups, needsAttention, reviewRequests: requests,
    unlinkedPrs,
    // Done page and counter both come from the lifetime ledger, so they agree
    // by construction. Deriving the count from a single refresh made it shrink
    // as cards aged out of the fetch window; deriving it from the old
    // append-only doneCelebrated ledger let it drift above the rows (a header
    // reading 32 over a 4-row table). doneCelebrated stays scoped to the one
    // job it is good for: celebrate-once dedup via newlyDone.
    doneCards: doneLedger, doneTotal: doneLedger.length, newlyDone, recentActivity: buildActivity(prs, items),
    prLog: Object.values(state.prLog) as PrLogEntry[],
    filed: filed ?? [],
  };
}

// Routes every fetched card: dropped (canceled), to the Done ledger, onto the
// board as-is (Blocked, or To Do with no PR), or onto the board through
// classifyCard, syncing each card's seen horizon and PR acks with
// state.ownPrs on the way.
function classifyCards({ cards, linked, state, config, degraded, dataAsOf }: {
  cards: Card[]; linked: Map<string, Pr>; state: State; config: Config; degraded: Degraded; dataAsOf: string;
}) {
  const { statuses } = config.jira;
  const username = config.github.username;
  // Multi-identity: pass all configured usernames so comments from any of them
  // are treated as "self" in classifyCard's new-comments check (#108).
  const usernames = config.github.usernames;
  const ignoreAuthors = config.ignoreAuthors ?? [];
  const items: Item[] = [];
  const toItem = (card: Card, pr: Pr | null, { attention, events, flags, newComments }: ClassifyResult): Item => {
    const lastTs = [card.updatedAt, pr?.updatedAt].filter((x): x is string => Boolean(x)).sort().pop();
    return {
      key: card.key, summary: card.summary, jiraStatus: card.status, jiraUrl: card.url,
      fixVersions: card.fixVersions ?? [],
      attention, events, flags, trail: cardTrail(card, pr, cardState(state, card.key), state.autoTransitioned ?? {}, config),
      newComments, comments: itemComments(card, pr), pr: prView(pr),
      createdAt: card.createdAt, updatedAt: card.updatedAt,
      daysSinceActivity: lastTs ? Math.max(0, Math.floor((Date.now() - Date.parse(lastTs)) / DAY)) : null,
    };
  };
  const doneCards: DoneCard[] = [], newlyDone: string[] = [];
  // Cards seen this refresh that are NOT done (reopened, or canceled after
  // reaching Done). They must leave the lifetime ledger, or a card QA kicks
  // back stays counted as complete forever.
  const notDone = new Set<string>();

  // One seen-comment horizon and set of PR acks per open PR, whether or not
  // a card links it: state.ownPrs[ref] is kept for every open PR and synced
  // both ways with the linking card's CardState, so a PR that gains or loses
  // its card (reassigned, relinked) keeps what was already seen and acked.
  const ownPrs = state.ownPrs!;
  const later = (a: string | null | undefined, b: string | null | undefined): string | null =>
    !a ? b ?? null : !b ? a : Date.parse(b) > Date.parse(a) ? b : a;

  // Acks are kept while a card is off the board (Done, Blocked, To Do with
  // no PR): they are scoped to an event, so a card that comes back raises
  // whatever is newer than what was acked, and nothing older.
  for (const card of cards) {
    // Canceled work is neither active nor complete — drop it from the board,
    // the Done page, and all counts.
    const pr = linked.get(card.key) ?? null;
    const autoStart = config.autoTransitionStarted ? state.autoTransitioned?.[autoStartId(card.key)] : undefined;
    if (!isDone(card, statuses)) notDone.add(card.key);
    if (isCanceled(card, statuses)) continue;
    // Blocked and not-started (To Do, no PR) cards sit in their status group
    // and raise only a status change by someone else (and a failed
    // auto-start, #176): their PR and comments
    // raised nothing before #171 and still don't. Unlike To Do, a linked PR
    // does not make a Blocked card classified: Jira saying blocked is the
    // lifecycle statement.
    if (isBlocked(card, statuses) || (isTodo(card, statuses) && !pr)) {
      const cs = cardState(state, card.key);
      const st = statusAttention(cs), start = startAttention(card, autoStart, statuses);
      const events = { ...st.events, ...start.events };
      const { visible, acks } = applyAcks([...st.attention, ...start.attention], events, cs.acks, false);
      cs.acks = acks;
      items.push(toItem(card, pr, { attention: visible, events: Object.fromEntries(visible.map(r => [r, events[r]!])), flags: [], newComments: [] }));
      continue;
    }
    // lastSeenAt is stamped for every fetched card in pruneState.
    const cs = cardState(state, card.key);

    // A merged PR is supporting context, not completion: it rides along on the
    // active card via prView(pr) (the board's "Merged" pill, the detail panel),
    // and stays on the board so QA can still reject it. Completion follows the
    // Jira Done category below — a done card is celebrated once and drops off
    // the active board.
    if (isDone(card, statuses)) {
      // Done counts as "went through QA" for merged_not_in_test (H1): a card
      // QA or a reopen sends back to In Progress must not be re-flagged on
      // the merge it already shipped with.
      markReachedTest(cs, new Date().toISOString());
      // Only our own cards enter the permanent ledger. The JQL already filters
      // by assignee, but it didn't always: a fetch-layer bug wrote 25 other
      // people's cards here in a single refresh, and an append-only ledger has
      // no way to unlearn them. A fetch bug must not be able to write state
      // that outlives it. assigneeId is undefined for fixtures/demo cards,
      // which pass through as before.
      const mine = card.assigneeId === undefined || card.assigneeId === card.myAccountId;
      if (mine && !state.doneCelebrated.some(e => e.id === card.key)) {
        state.doneCelebrated.push({ id: card.key, at: card.updatedAt ?? new Date().toISOString() });
        newlyDone.push(card.key);
      }
      doneCards.push({ key: card.key, summary: card.summary, jiraStatus: card.status, jiraUrl: card.url, pr: prView(pr), doneAt: card.updatedAt });
      continue;
    }

    // A card with no PR under any degradation is treated as degraded too: we
    // can't tell whether its PR vanished or simply belongs to a failed repo.
    const prRef = pr && `${pr.repo}#${pr.number}`;
    const own = prRef ? ownPrs[prRef] : undefined;
    if (own) {
      cs.lastSeenPr = later(cs.lastSeenPr, own.lastSeenPr);
      // The card's own ack wins over the PR's copy of the same reason.
      const merged = { ...own.acks, ...cs.acks };
      cs.acks = Object.keys(merged).length ? merged : null;
    }
    const prDegraded = degraded === 'all'
      || (degraded !== null && (pr ? degraded.has(pr.repo) : degraded.size > 0));
    const autoTransition = pr && config.autoTransitionMerged ? state.autoTransitioned?.[autoTransitionId(card.key, pr)] : undefined;
    const result = classifyCard({ card, pr, cs, statuses, username, usernames, ignoreAuthors, prDegraded, postedCommentIds: state.postedCommentIds ?? [], autoTransition, autoStart });
    if (pr?.state === 'open') cs.prOpenAt = dataAsOf;
    if (prRef && pr?.state === 'open') {
      const acks = Object.entries(cs.acks ?? {}).filter(([r]) => PR_ACK_REASONS.includes(r));
      ownPrs[prRef] = { lastSeenPr: cs.lastSeenPr, acks: acks.length ? Object.fromEntries(acks) : null };
    }
    items.push(toItem(card, pr, result));
  }
  return { items, doneCards, newlyDone, notDone };
}

// Lifetime Done ledger, oss-autopilot's mergedPRs pattern: store every Done
// card locally, fetch only what changed since the watermark, and merge by
// key. This refresh's rows win (status/summary/PR can change after Done);
// anything now non-Done is evicted. Result is an all-time list, so the
// counter is the length of a complete list rather than of one fetch page.
function mergeDoneLedger(state: State, doneCards: DoneCard[], notDone: Set<string>): DoneCard[] {
  const ledgerByKey = new Map((state.doneLedger ?? []).map(d => [d.key, d]));
  for (const key of notDone) ledgerByKey.delete(key);
  for (const d of doneCards) ledgerByKey.set(d.key, d);
  const doneLedger = [...ledgerByKey.values()]
    .sort((a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? ''));
  state.doneLedger = doneLedger;
  return doneLedger;
}

// Recent Activity: merges, closures and new comments from the last 7 days,
// newest first.
function buildActivity(prs: Pr[], items: Item[]): ActivityEntry[] {
  const weekAgo = Date.now() - 7 * DAY;

  // Merged/closed PRs from the last 7 days still surface in Recent Activity as
  // supporting context. They're derived straight from the fetched PRs — no
  // dedicated payload field — since the board no longer has Merged/Closed pages.
  const mergedActivity: ActivityEntry[] = prs
    .filter(p => p.mergedAt && Date.parse(p.mergedAt) > weekAgo)
    .map(p => ({ type: 'merged', label: p.title || `${p.repo}#${p.number}`, url: p.url, date: p.mergedAt! }));
  // closedAt (GitHub's closed_at) preferred over updatedAt: post-close
  // activity bumps updated_at and would resurface/re-date old closures.
  const closedActivity: ActivityEntry[] = prs
    .filter(p => p.state === 'closed' && !p.mergedAt)
    .map(p => ({ p, date: p.closedAt ?? p.updatedAt }))
    .filter(({ date }) => date && Date.parse(date) > weekAgo)
    .map(({ p, date }) => ({ type: 'closed' as const, label: p.title || `${p.repo}#${p.number}`, url: p.url, date }));
  // Comments surface from the board items just built: each item's
  // newComments already carries source/author/createdAt, so no re-scan of
  // cards/prs is needed. url follows the comment's source (PR vs Jira card).
  const commentActivity: ActivityEntry[] = [];
  for (const item of items) {
    for (const c of item.newComments) {
      if (!c.createdAt || Date.parse(c.createdAt) <= weekAgo) continue;
      commentActivity.push({
        type: 'comment',
        label: `${item.key}: comment from ${c.author}`,
        url: c.source === 'github' ? (item.pr?.url ?? item.jiraUrl) : item.jiraUrl,
        date: c.createdAt,
      });
    }
  }
  return [...mergedActivity, ...closedActivity, ...commentActivity]
    .sort((a, b) => b.date.localeCompare(a.date));
}

// The user's open PRs with no card still need them: same PR reasons as a
// card's PR, with their own seen horizon and acks in state.ownPrs.
// initialSeen is the horizon a PR seen for the first time starts from.
function buildUnlinkedPrs({ prs, linked, state, config, degraded, initialSeen }: {
  prs: Pr[]; linked: Map<string, Pr>; state: State; config: Config; degraded: Degraded; initialSeen: string | null;
}): Snapshot['unlinkedPrs'] {
  const ownPrs = state.ownPrs!;
  const ignoreAuthors = config.ignoreAuthors ?? [];
  const selfNames = new Set((config.github.usernames ?? [config.github.username]).map(u => u.toLowerCase()));
  return unlinked(prs, linked).filter(p => p.state === 'open').map(p => {
    const ref = `${p.repo}#${p.number}`;
    const ps = (ownPrs[ref] ??= { lastSeenPr: initialSeen });
    const raw = prAttention(p, ps.lastSeenPr, selfNames, ignoreAuthors);
    const { visible, acks } = applyAcks(raw.attention, raw.events, ps.acks, degraded === 'all' || !!degraded?.has(p.repo));
    ps.acks = acks;
    return {
      repo: p.repo, number: p.number, url: p.url, title: p.title, state: p.state,
      attention: visible, events: Object.fromEntries(visible.map(r => [r, raw.events[r]!])), newComments: visible.includes('new_pr_comments') ? raw.newComments.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')) : [],
      pr: prView(p)!, updatedAt: p.updatedAt,
    };
  });
}

// Every retention rule for per-entity state, run once after the snapshot is
// built. Each one skips whatever a failed source can't vouch for this
// refresh, so an outage never reads as "gone".
function pruneState({ state, cards, prs, nowIso, jiraFailed, doneCards, degraded, reviewRequests, degradedRequestRepos, queue, items }: {
  state: State; cards: Card[]; prs: Pr[]; nowIso: string; jiraFailed: boolean; doneCards: DoneCard[];
  degraded: Degraded; reviewRequests: ReviewRequest[]; degradedRequestRepos: Set<string> | 'all';
  queue: QueueEntry[]; items: Item[];
}): void {
  // state.cards used to grow forever: every card ever classified, plus any
  // key an ack named. Stamp the cards this fetch returned, give
  // unstamped entries (older state files, acks on unknown keys) a first
  // sighting, and drop entries unseen for the retention window. No deletes
  // when the Jira fetch failed (the cards then came from lastCards); those
  // still count as seen, which keeps entries alive through an outage.
  const fetchedKeys = new Set(cards.map(c => c.key));
  const cardCutoff = Date.now() - CARD_STATE_RETENTION_DAYS * DAY;
  for (const [key, cs] of Object.entries(state.cards)) {
    if (fetchedKeys.has(key) || !cs.lastSeenAt) cs.lastSeenAt = nowIso;
    else if (!jiraFailed && Date.parse(cs.lastSeenAt) < cardCutoff) delete state.cards[key];
  }

  // Ledger retention. The ledger's only job is celebrating a card once, and an
  // entry can only do that job while its card can still turn up in a fetch —
  // Done cards are fetched only from the watermark forward. An entry that is
  // both absent from this refresh and older than the window is dead weight, so it
  // is dropped and the ledger stops growing without bound.
  //
  // This is also what gives an append-only structure a way to heal: a bad row
  // (the 25 cards a fetch-layer assignee bug wrote here) expires on its own
  // instead of needing a hand-run migration forever.
  //
  // Two properties this ordering depends on:
  //   - Entries for cards in *this* refresh are never dropped, whatever their
  //     age. Dropping one would re-celebrate the same card on the very next
  //     pass, every pass — confetti in a loop.
  //   - The window is far wider than the watermark lag, so an ordinary
  //     card is long gone from every fetch before its entry expires. Only a
  //     card resurrected after 90 silent days can celebrate twice, once.
  // An entry with a missing or unparseable timestamp is kept: never
  // re-celebrating is the safer failure, and the writer always stamps one.
  const fetchedDone = new Set(doneCards.map(d => d.key));
  const ledgerCutoff = Date.now() - CELEBRATION_RETENTION_DAYS * DAY;
  state.doneCelebrated = state.doneCelebrated.filter(e => {
    if (fetchedDone.has(e.id)) return true;
    const at = e.at ? Date.parse(e.at) : NaN;
    return Number.isNaN(at) || at > ledgerCutoff;
  });

  // Card-less PR state lives while the PR is open; a repo whose fetch failed
  // keeps its entries.
  const ownPrs = state.ownPrs!;
  const openRefs = new Set(prs.filter(p => p.state === 'open').map(p => `${p.repo}#${p.number}`));
  for (const ref of Object.keys(ownPrs)) {
    const repo = ref.slice(0, ref.lastIndexOf('#'));
    if (!openRefs.has(ref) && degraded !== 'all' && !degraded?.has(repo)) delete ownPrs[ref];
  }

  // Review-request dismissals live while the request does; a repo whose
  // search failed keeps its dismissals.
  if (state.prs && degradedRequestRepos !== 'all') {
    const live = new Set(reviewRequests.map(r => r.id));
    for (const id of Object.keys(state.prs)) {
      if (!live.has(id) && !degradedRequestRepos.has(id.slice(0, id.lastIndexOf('#')).toLowerCase())) delete state.prs[id];
    }
  }

  // Queue first-seen times live while their entry is in the queue, so a
  // reason that leaves (cleared or acked) and comes back starts over. An
  // entry missing only because a source failed keeps its time: nothing on a
  // Jira failure, and on a GitHub failure nothing whose PR data is degraded,
  // using classifyCards' rule (a card with no PR counts as degraded under
  // any degradation, and so does a card no longer on the board). Jira-only
  // reasons and cards Jira no longer returns never depend on GitHub, so one
  // permanently broken repo can't keep them forever.
  if (!jiraFailed && degraded !== 'all') {
    const live = new Set(queue.map(e => e.id));
    const boardPr = new Map(items.map(i => [i.key, i.pr?.repo ?? null]));
    for (const id of Object.keys(state.queueSeen!)) {
      if (live.has(id)) continue;
      const key = id.slice(0, id.lastIndexOf(':'));
      const reason = id.slice(id.lastIndexOf(':') + 1);
      if (degraded?.size) {
        if (key.includes('#') ? degraded.has(key.slice(0, key.lastIndexOf('#'))) : fetchedKeys.has(key) && !JIRA_ONLY_REASONS.includes(reason)
          && (boardPr.get(key) ? degraded.has(boardPr.get(key)!) : true)) continue;
      }
      delete state.queueSeen![id];
    }
  }
}


// How close an enrichment may sit to the updatedAt it read before the
// same-second hole (see the enrichment skip in refresh()) makes it
// unconfirmed (#75). Two seconds covers the second-granularity rounding plus
// modest clock skew between GitHub and this host; a larger skew is why the
// caller also records enrichConfirmed rather than trusting this test alone.
const UNCONFIRMED_ENRICHMENT_MS = 2_000;

// The enrichment-derived review fields, from a last-known row.
function copyReview(p: Pr, last: Pr): void {
  p.reviewState = last.reviewState;
  if (last.reviewedAt) { p.reviewedAt = last.reviewedAt; p.reviewedBy = last.reviewedBy ?? ''; }
}

function enrichmentUnconfirmed(last: Pr): boolean {
  if (last.enrichConfirmed) return false;
  if (!last.enrichedAt) return true;
  return Date.parse(last.updatedAt) >= Date.parse(last.enrichedAt) - UNCONFIRMED_ENRICHMENT_MS;
}

// While the base branch's CI is still running, discovery cannot say whether a
// failing PR's red checks are its own (#86). Keep the previous refresh's
// verdict for the same PR rather than flagging ci_failing
// for the length of the base run; with no earlier verdict, ciBasePending
// alone makes classify hold off. Only a known verdict is carried: an earlier
// unknown has nothing to add.
// ponytail: carries across a push to the PR too (no head SHA on Pr); the
// next refresh after the base finishes corrects it.
export function carryOverCiVerdicts(prs: Pr[], previous: Map<string, Pr>): void {
  for (const p of prs) {
    if (!p.ciBasePending || p.ciNewFailures) continue;
    const last = previous.get(`${p.repo}#${p.number}`);
    if (last?.state === 'open' && last.ciStatus === 'failing' && last.ciNewFailures) p.ciNewFailures = last.ciNewFailures;
  }
}

// Concurrent refreshes (two browser tabs, the CLI, a writeback's post-write
// refresh, the server's own timer) are serialized per State, and every caller
// that arrives while one is in flight shares a single follow-up (#72). That
// bounds the API spend to at most one extra sweep however many callers pile
// up, and it keeps the ordering guarantee the old sequence gate provided:
// snapshot and last-known-good caches are always written by the refresh
// that fetched most recently. A follow-up rather than a join, because a
// writeback's post-write refresh needs data fetched *after* its write, and
// the in-flight sweep may have read Jira before it.
const running = new WeakMap<State, Promise<Snapshot>>();
const queued = new WeakMap<State, Promise<Snapshot>>();

export function refresh(opts: { config: Config; state: State; quiet?: boolean }): Promise<Snapshot> {
  const { state } = opts;
  const current = running.get(state);
  if (!current) {
    const p = runRefresh(opts).finally(() => { if (running.get(state) === p) running.delete(state); });
    running.set(state, p);
    return p;
  }
  const follow = queued.get(state);
  if (follow) return follow;
  // The follow-up starts once the current sweep settles (success or failure
  // alike: a failed refresh already fell back to last-known-good data).
  const p = current.then(() => undefined, () => undefined).then(() => {
    queued.delete(state);
    return refresh(opts);
  });
  queued.set(state, p);
  return p;
}

// The incremental Filed fetch never drops rows, so do a full one at least
// this often to shed deleted, moved and re-reported cards.
export const FILED_FULL_FETCH_MS = 24 * 60 * 60 * 1000;

// Whether this refresh's Filed fetch should be a delta over `cached` or a
// full refetch. Full when there is no provenance stamp (first run, or a
// state file from before the stamp), when the stamp is older than
// FILED_FULL_FETCH_MS (or unparseable / in the future), or when the cached
// list belongs to a different Jira account or site (`sameScope` false: the
// cached list is then not a valid fallback either). `meta` is the stamp to
// store once a full fetch succeeds.
export function filedFetchPlan(prior: FiledMeta | undefined, jira: { accountId: string; baseUrl?: string },
  cached: FiledCard[], now = Date.now()): { full: boolean; sameScope: boolean; previous: FiledCard[]; meta: FiledMeta } {
  const meta: FiledMeta = { fullFetchAt: new Date(now).toISOString(), accountId: jira.accountId, baseUrl: jira.baseUrl ?? null };
  // No stamp means unknown provenance: refetch in full, but keep the cached
  // list as last-known-good if that fetch fails (pre-stamp state files).
  const sameScope = !prior || (prior.accountId === meta.accountId && (prior.baseUrl ?? null) === meta.baseUrl);
  const age = prior ? now - Date.parse(prior.fullFetchAt) : NaN;
  const full = !prior || !sameScope || !(age >= 0 && age < FILED_FULL_FETCH_MS);
  return { full, sameScope, previous: full ? [] : cached, meta };
}

// On a source failure, reuse that source's last-known-good data instead of
// blanking the board — a transient Jira/GitHub outage shouldn't wipe out
// everything the user was tracking.
// `quiet` suppresses the operational log line — for callers whose stdout is
// a protocol channel (MCP) or user-facing output (CLI, writeback's
// post-write refresh), which previously monkeypatched the global
// console.log around the call; under concurrent server requests two
// interleaved patches could permanently noop console.log for the process.
async function runRefresh({ config, state, quiet }: { config: Config; state: State; quiet?: boolean }): Promise<Snapshot> {
  const errors: { jira?: string; github?: string } = {};
  // Taken before the first fetch: nothing read below can be newer than this,
  // so it is safe as the ack horizon (Snapshot.dataAsOf).
  const fetchStart = new Date().toISOString();
  if (config.demo) {
    // Demo mode: canned data through the real pipeline, no network.
    const { demoCards, demoPrs, demoFiled, demoReviewRequests } = await import('./demo.ts');
    const cards = demoCards(config.jira);
    const prs = demoPrs(config.github);
    const payload = buildSnapshot({ cards, prs, state, config, errors, filed: demoFiled(config.jira), reviewRequests: demoReviewRequests(config.github), dataAsOf: fetchStart });
    state.snapshot = payload;
    state.lastRefreshAt = payload.updatedAt;
    if (!quiet) console.log(`refresh (demo): ${cards.length} cards, ${prs.length} prs`);
    return payload;
  }
  resetGithubStats();
  let jiraOk = false;
  let cards: Card[];
  try {
    cards = await fetchJiraCards(config.jira, doneWatermark(state.doneLedger ?? []));
    jiraOk = true;
  } catch (e) {
    errors.jira = (e as Error).message;
    cards = state.lastCards ?? [];
  }
  const filed = await readFiled(config, state);
  if (filed.error) errors.jira = [errors.jira, `filed cards: ${filed.error}`].filter(Boolean).join('; ');
  const gh = await readPrs(config, state, cards);
  const rr = await readReviewRequests(config, state);
  // Collected rather than concatenated as we go, so the compose step below can
  // tell a throttle apart from a real failure and keep both legible (#69).
  const githubErrors = [...gh.errors, ...rr.errors];
  // A throttle that survives gh()'s retries is the least alarming failure the
  // banner can carry: the last-known-good splices keep the board usable
  // and the next tick usually clears it, so every throttled path collapses into
  // one calm sentence instead of pasting a URL and a JSON blob at the user
  // (#69). Any non-throttle failure keeps its own message — that one still
  // needs reading.
  const throttled = githubErrors.filter(isThrottleMessage);
  const realFailures = githubErrors.filter(m => !isThrottleMessage(m));
  if (throttled.length) realFailures.unshift('GitHub throttled this refresh (rate limit) — showing last known data.');
  if (realFailures.length) errors.github = realFailures.join('; ');
  // Any source that fell back served last-known-good data from an earlier
  // read, so the horizon must not move past that earlier read.
  const prevAsOf = state.snapshot?.dataAsOf ?? state.snapshot?.updatedAt ?? null;
  const fellBack = Boolean(errors.jira || errors.github);
  const dataAsOf = fellBack && prevAsOf && Date.parse(prevAsOf) < Date.parse(fetchStart) ? prevAsOf : fetchStart;
  if (jiraOk) await detectStatusChanges(config, state, cards);
  const payload = buildSnapshot({ cards, prs: gh.prs, linked: gh.linked, state, config, errors, degradedPrRepos: gh.degraded, filed: filed.cards, reviewRequests: rr.requests, degradedRequestRepos: rr.degraded, dataAsOf });
  state.snapshot = payload;
  state.lastRefreshAt = payload.updatedAt;
  // The last-known-good caches are the outage fallback; only a source that
  // answered this refresh may overwrite its cache. Filed cards and review
  // requests are stored as served: a failed fetch already served its own
  // fallback (or nothing, for another Jira account's list).
  if (jiraOk) state.lastCards = cards;
  if (gh.ok) state.lastPrs = gh.prs;
  state.lastFiled = filed.cards;
  state.lastReviewRequests = rr.requests;
  if (!quiet) {
    console.log(`refresh: ${cards.length} cards, ${gh.prs.length} prs — jira ${errors.jira ? `error: ${errors.jira}` : 'ok'}, github ${errors.github ? `error: ${errors.github}` : 'ok'}`);
    console.log(`refresh: github ${formatGithubStats()}, ${gh.reused} PRs reused unchanged`);
  }
  return payload;
}

// Jira status changes made by someone else (#173). Each fetched card's status
// is compared with what the last answered Jira fetch saw (CardState.
// seenStatus), and only a card whose status moved has its changelog read,
// to learn who moved it. Called only when this refresh's Jira fetch
// answered: lastCards would compare stale with stale. A changelog that
// can't be read raises nothing and leaves seenStatus alone, so it is
// retried: an hour later, warning only the first time, so one card Jira
// refuses doesn't cost a request and a log line every refresh. The latest
// move decides: by the user, Jira automation, a workflow or system move
// (no author), an ignoreAuthors name or devhud's own auto-transition clears
// the card's status event; by anyone else it becomes the event, a QA
// rejection when the card went from In Test (or Done) back to a pre-test
// or To Do status. A card seen for the first time (new, or every card on
// upgrade) is recorded, not raised. Reads run 4 at a time. ponytail: a card
// that leaves and returns to the same status between two refreshes is not
// seen; reading every card's changelog each refresh would be the fix.
const CHANGELOG_RETRY_MS = 60 * 60_000;
export async function detectStatusChanges(config: Config, state: State, cards: Card[], read = fetchStatusChanges, nowMs = Date.now()): Promise<void> {
  const { statuses, accountId } = config.jira;
  const norm = (s: string) => s.trim().toLowerCase();
  const moved: Card[] = [];
  for (const card of cards) {
    const cs = cardState(state, card.key);
    const seen = cs.seenStatus;
    if (!seen) cs.seenStatus = { status: card.status, statusCategory: card.statusCategory };
    else if (norm(seen.status) !== norm(card.status)
      && !(cs.statusReadFailedAt && nowMs - Date.parse(cs.statusReadFailedAt) < CHANGELOG_RETRY_MS)) moved.push(card);
  }
  const detect = async (card: Card) => {
    const cs = cardState(state, card.key);
    const seen = cs.seenStatus!;
    let changes;
    try {
      changes = await read(config.jira, card.key);
    } catch (e) {
      if (!cs.statusReadFailedAt) console.warn(`devhud: changelog of ${card.key} unreadable (${(e as Error).message}); retrying hourly`);
      cs.statusReadFailedAt = new Date(nowMs).toISOString();
      return;
    }
    delete cs.statusReadFailedAt;
    cs.seenStatus = { status: card.status, statusCategory: card.statusCategory };
    const last = changes.at(-1);
    // Auto-transition POSTs with the configured Jira credentials, normally
    // the user's own account; the ledger covers a token of another account.
    const byDevhud = !!last && Object.entries(state.autoTransitioned ?? {}).some(([id, r]) =>
      id.startsWith(`${card.key}@`) && r.from !== undefined && sameStatus(last.to, r.to ?? '') && Math.abs(Date.parse(r.at) - Date.parse(last.at)) < 10 * 60_000);
    // The trail (#174) records every move but devhud's (the ledger has those).
    if (last && sameStatus(last.to, card.status) && !byDevhud) {
      cs.lastMove = { at: last.at, actor: last.author || null, to: card.status, ...(last.authorId && last.authorId === accountId ? { self: true } : {}) };
    }
    // A newest move that doesn't land on the current status (a renamed
    // status, a changelog not yet written) has no known actor: no raise.
    // A move older than the retention window is history, not news (#218).
    if (!last || !withinDays(last.at, new Date(nowMs).toISOString(), CARD_STATE_RETENTION_DAYS) || !last.authorId || !sameStatus(last.to, card.status) || last.authorId === accountId || last.automation || isIgnoredAuthor(last.author, config.ignoreAuthors ?? []) || byDevhud) {
      cs.statusEvent = null;
      return;
    }
    const tested = sameStatus(seen.status, statuses.inTest) || isDone(seen, statuses);
    cs.statusEvent = {
      id: last.id, at: last.at, actor: last.author || null, from: seen.status, to: card.status,
      qaRejected: tested && (isPreTest(card, statuses) || isTodo(card, statuses)),
    };
  };
  await Promise.all(Array.from({ length: Math.min(4, moved.length) }, async () => {
    for (let card = moved.shift(); card; card = moved.shift()) await detect(card);
  }));
}

// The filed list is a second Jira query with its own failure: it must not
// take the board down with it, and the board's failure must not blank it.
// Last-known-good is state.lastFiled; a state file from before that field
// falls back to the previous snapshot's list, where it used to live.
// filedFetchPlan decides between a delta over the cached list and a full
// refetch (periodic, or after an account/site change).
async function readFiled(config: Config, state: State): Promise<{ cards: FiledCard[]; error?: string }> {
  const cached = state.lastFiled ?? state.snapshot?.filed ?? [];
  const plan = filedFetchPlan(state.filedMeta, config.jira, cached);
  try {
    const cards = await fetchFiledCards(config.jira, plan.previous);
    if (plan.full) state.filedMeta = plan.meta;
    return { cards };
  } catch (e) {
    // Another account's or site's list is not last-known-good for this one.
    return { cards: plan.sameScope ? cached : [], error: (e as Error).message };
  }
}

// PR discovery plus enrichment, falling back per repo (and wholesale) to
// state.lastPrs. degraded names the repos whose PR data is stale this
// refresh (fetch or enrichment failure — even with a last-known-good
// fallback the data is stale), 'all' when the whole fetch failed; it feeds
// ack-pruning (see buildSnapshot's degradedPrRepos). linked is the
// PR-to-card map enrichment was chosen from, handed on to buildSnapshot;
// absent when the fetch failed and prs came from the cache.
async function readPrs(config: Config, state: State, cards: Card[]): Promise<{
  prs: Pr[]; linked?: Map<string, Pr>; degraded: Set<string> | 'all'; errors: string[]; reused: number; ok: boolean;
}> {
  const errors: string[] = [];
  const degraded = new Set<string>();
  try {
    const gh = await fetchPrs(config.github);
    const prs = gh.prs;
    const previous = new Map((state.lastPrs ?? []).map(p => [`${p.repo}#${p.number}`, p]));
    carryOverCiVerdicts(prs, previous);
    // fetchPrs isolates per-repo failures into "org/repo: msg" strings so one
    // bad repo doesn't blank the others; splice that repo's last-known-good
    // PRs back in from state.lastPrs so it doesn't vanish from the board.
    if (gh.errors.length) {
      errors.push(...gh.errors);
      for (const failedRepo of gh.failedRepos) {
        degraded.add(failedRepo);
        prs.push(...(state.lastPrs ?? []).filter(p => p.repo === failedRepo));
      }
    }
    const linked = linkPrsToCards(cards, prs);
    // Open card-less PRs are enriched too: their comments and reviews feed
    // Needs Attention. Closed/merged card-less PRs never show, so they skip it.
    const candidates = new Set([...linked.values(), ...unlinked(prs, linked).filter(u => u.state === 'open')]);
    const enriched = await enrichChanged([...candidates], previous, config);
    errors.push(...enriched.errors);
    for (const repo of enriched.failedRepos) degraded.add(repo);
    return { prs, linked, degraded, errors, reused: enriched.reused, ok: true };
  } catch (e) {
    errors.push((e as Error).message);
    return { prs: state.lastPrs ?? [], degraded: 'all', errors, reused: 0, ok: false };
  }
}

// Enrich only the candidates that changed since the last refresh. GitHub bumps
// a PR's updated_at for every comment, review, review request, push and
// label — and for an edit or deletion of an existing comment too (checked
// against the REST issues endpoint, 2026-09-05) — so an unchanged
// updatedAt means last refresh's comments and review state still hold;
// CI arrives with discovery (mapPr) and is already fresh on the new
// object. This is what makes a quiet refresh cost one request per repo
// instead of three per linked PR (#72).
//
// One hole in that equality (#75): the timestamps are whole seconds, so a
// comment that lands in the same second as the updatedAt an enrichment
// read leaves updatedAt equal while the comment list is stale, and
// nothing bumps it again until the next PR event, which on a quiet PR can
// be days. An enrichment recorded that close to the updatedAt it saw is
// therefore unconfirmed and is fetched once more. That re-fetch runs a
// whole poll later, so it sees any same-second comment, and the row is
// marked enrichConfirmed for this updatedAt: the time test is not trusted
// to settle on its own, since a host clock running behind GitHub's would
// keep it true on every poll. Only a moved updatedAt (a fresh enrichPr
// result, which carries no flag) reopens the question. A last-known PR
// with no enrichedAt at all (state written before the stamp existed)
// takes the same one-time re-fetch, as does one enriched before #173 that
// shows a review verdict without the review behind it (reviewedAt): its
// review acks would otherwise be scoped to no event.
async function enrichChanged(candidates: Pr[], previous: Map<string, Pr>, config: Config): Promise<{ errors: string[]; failedRepos: string[]; reused: number }> {
  const toEnrich: Pr[] = [];
  let reused = 0;
  for (const p of candidates) {
    const last = previous.get(`${p.repo}#${p.number}`);
    if (!last?.enriched || last.updatedAt !== p.updatedAt) { toEnrich.push(p); continue; }
    // Same updatedAt as last time: either re-check it once, or reuse it.
    // Either way this updatedAt is confirmed from here on. (A rejected
    // re-check is replaced by its unflagged last-known row below, so the
    // next refresh tries again.)
    p.enrichConfirmed = true;
    const noReviewEvent = (last.reviewState === 'changes_requested' || last.reviewState === 'approved') && !last.reviewedAt;
    if (enrichmentUnconfirmed(last) || noReviewEvent) { toEnrich.push(p); continue; }
    p.comments = last.comments;
    if (last.reviews) p.reviews = last.reviews;
    if (p.reviewState !== 'review_required') copyReview(p, last);
    p.enriched = true;
    p.enrichedAt = last.enrichedAt;
    reused++;
  }
  // Enrich in small batches to avoid GitHub's secondary rate limit. Each
  // enrichPr fires 3 parallel API calls, so a batch of 3 means ~9
  // concurrent requests, well under the concurrency threshold — but that
  // limit is rate-shaped too, and back-to-back batches sustain a request
  // *rate* that trips it on a large enrich set (#69). The pause between
  // batches shapes the whole sweep rather than just its width; gh() backs
  // off and retries if one gets through anyway.
  const BATCH = 3;
  const BATCH_PAUSE_MS = 200;
  const results: PromiseSettledResult<Pr>[] = [];
  for (let i = 0; i < toEnrich.length; i += BATCH) {
    if (i > 0) await new Promise(r => setTimeout(r, BATCH_PAUSE_MS));
    const batch = toEnrich.slice(i, i + BATCH);
    results.push(...await Promise.allSettled(batch.map(p => enrichPr(p, config.github))));
  }
  const failed = results.filter(r => r.status === 'rejected');
  const errors = failed.map(f => (f as PromiseRejectedResult).reason?.message).filter((m): m is string => !!m);
  const failedRepos: string[] = [];
  // A PR whose enrichment rejected keeps its fresh discovery object (state,
  // CI, draft flag, base comparison all come from discovery and are
  // current) and takes only the enrichment-derived fields from its
  // last-known-good counterpart (matched by repo+number), so a transient
  // detail-fetch failure neither strips review/comment data the board
  // already had nor freezes a merged PR as open. enrichConfirmed stays
  // unset and the copied enrichedAt predates the fresh updatedAt (or sits
  // within the same-second window of it), so the next refresh re-enriches
  // instead of reusing.
  results.forEach((r, i) => {
    if (r.status !== 'rejected') return;
    const pr = toEnrich[i]!;
    failedRepos.push(pr.repo);
    delete pr.enrichConfirmed;
    const fallback = previous.get(`${pr.repo}#${pr.number}`);
    if (!fallback) return;
    pr.comments = fallback.comments;
    if (fallback.reviews) pr.reviews = fallback.reviews;
    if (pr.reviewState !== 'review_required') copyReview(pr, fallback);
    if (fallback.enriched) pr.enriched = true; else delete pr.enriched;
    if (fallback.enrichedAt) pr.enrichedAt = fallback.enrichedAt; else delete pr.enrichedAt;
  });
  return { errors, failedRepos, reused };
}

// Review requests are their own search, isolated per identity like
// fetchPrs is per repo: a repo whose search failed keeps its last-known
// entries (and, in pruneState, its dismissals); every other repo gets this
// refresh's answer. Last-known-good is state.lastReviewRequests, or the
// previous snapshot's list for a state file from before that field.
async function readReviewRequests(config: Config, state: State): Promise<{
  requests: ReviewRequest[]; errors: string[]; degraded: Set<string> | 'all';
}> {
  const previous = state.lastReviewRequests ?? state.snapshot?.reviewRequests ?? [];
  try {
    const rr = await fetchReviewRequests(config.github, config.ignoreAuthors ?? []);
    const failed = new Set(rr.failedRepos.map(r => r.toLowerCase()));
    return { requests: [...rr.requests, ...previous.filter(r => failed.has(r.repo.toLowerCase()))], errors: rr.errors, degraded: failed };
  } catch (e) {
    return { requests: previous, errors: [`review requests: ${(e as Error).message}`], degraded: 'all' };
  }
}
