// Needs Attention (#172): every pending thing on the board that needs the
// developer, one entry per (card, attention reason), ranked by the rule
// table (reasons.ts). Derived purely from the snapshot's board items, so it
// is rebuilt after every refresh and every action and can never drift from
// the highlights the board shows.
import { autoStartId, autoTransitionId, primaryStatus, sameStatus } from './classify.ts';
import { REASONS, QUEUE_REASONS, isReason } from './reasons.ts';
import type { AutoTransitionRecord, Item, JiraStatuses, QueueEntry, ReviewRequest, Snapshot, StatusGroup, UnlinkedPr } from './types.ts';

// Every reason Needs Attention knows how to render (reasons.ts). Also the
// allowlist for a per-reason ack (actions.ts), so an ack can't name something
// the queue would never show.
export { QUEUE_REASONS };

const plural = (n: number, word: string) => `${n} new ${word}${n === 1 ? '' : 's'}`;
const authors = (names: string[]) => [...new Set(names)].join(', ');

// ledger is State.autoTransitioned: the auto-transition reasons read their
// details (read-back status, the specific block) from it.
type Ledger = Record<string, AutoTransitionRecord> | undefined;

function entry(item: Item, reason: string, statuses: JiraStatuses, ledger?: Ledger): QueueEntry | null {
  const pr = item.pr;
  const prName = pr ? `${pr.repo}#${pr.number}` : '';
  if (!isReason(reason)) return null;
  const ev = item.events?.[reason];
  const base = {
    id: `${item.key}:${reason}`, source: 'jira', cardKey: item.key as string | null, actor: ev?.actor ?? null, kind: 'card' as const, key: item.key, summary: item.summary, reason, priority: REASONS[reason].priority as number, detail: null as string | null, at: item.updatedAt,
    ...(ev?.id ? { eventId: ev.id } : {}),
  };
  switch (reason) {
    case 'ci_failing':
      return pr && { ...base, title: `CI failing on ${prName}`, url: pr.url, detail: pr.ciNewFailures?.length ? pr.ciNewFailures.join(', ') : null };
    case 'changes_requested':
      return pr && { ...base, title: `Changes requested on ${prName}${ev?.actor ? ` by ${ev.actor}` : ''}`, url: pr.url };
    case 'ready_to_merge':
      return pr && { ...base, title: `${prName} is approved, ready to merge`, url: pr.url };
    case 'qa_rejected':
    case 'status_changed': {
      const to = item.jiraStatus;
      const by = ev?.actor ? ` by ${ev.actor}` : '';
      return { ...base, title: reason === 'qa_rejected' ? `${item.key} sent back to ${to}${by}` : `${item.key} moved to ${to}${by}`, url: item.jiraUrl };
    }
    case 'new_pr_comments':
    case 'new_jira_comments': {
      const source = reason === 'new_pr_comments' ? 'github' : 'jira';
      // newComments is newest first; the oldest unread comment is how long
      // someone has been waiting.
      const cs = item.newComments.filter(c => c.source === source);
      if (!cs.length) return null;
      const oldest = cs[cs.length - 1]!;
      // A Jira comment on a card in QA is the tester waiting on the
      // developer: said in the title (the rank stays the table's).
      const qaWaiting = source === 'jira' && sameStatus(item.jiraStatus, statuses.inTest);
      return {
        ...base,
        title: `${plural(cs.length, source === 'github' ? 'PR comment' : 'Jira comment')} from ${authors(cs.map(c => c.author))}${qaWaiting ? ' (QA waiting)' : ''}`,
        url: source === 'github' && pr ? pr.url : item.jiraUrl,
        detail: cs[0]!.body || null,
        at: oldest.createdAt ?? item.updatedAt,
      };
    }
    case 'merged_not_in_test':
      return { ...base, title: `PR merged, move ${item.key} to ${primaryStatus(statuses.inTest)}`, url: item.jiraUrl };
    case 'auto_transitioned': {
      const rec = pr ? ledger?.[autoTransitionId(item.key, pr)] : undefined;
      return pr && { ...base, title: `Moved ${item.key} to ${rec?.to || primaryStatus(statuses.inTest)} after ${prName} merged`, url: item.jiraUrl, detail: rec?.wrote?.length ? `Also set: ${rec.wrote.join('; ')}` : null };
    }
    case 'merged_multi_pr':
      return { ...base, title: `PR merged on ${item.key}, other PRs still open?`, url: item.jiraUrl };
    case 'auto_transition_blocked': {
      const rec = pr ? ledger?.[autoTransitionId(item.key, pr)] : undefined;
      return { ...base, title: `${item.key} not moved to ${primaryStatus(statuses.inTest)}: needs a decision`, url: item.jiraUrl, detail: rec?.error ?? null };
    }
    case 'auto_start_blocked':
      return { ...base, title: `${item.key} not moved to ${primaryStatus(statuses.inProgress ?? 'In Progress')}: needs a decision`, url: item.jiraUrl, detail: ledger?.[autoStartId(item.key)]?.error ?? null };
    default:
      return null;
  }
}

// A state reason (REASONS.stateful) has no timestamp of its own; entry()
// stands in the card's (or card-less PR's) updatedAt, which moves on every
// unrelated edit. seen is State.queueSeen: when this entry id first appeared
// in the queue, stamped by buildSnapshot. Comment reasons keep their oldest
// unread comment and review requests their requestedAt, both real times.
const firstSeen = (e: QueueEntry, seen: Record<string, string> | undefined): QueueEntry => {
  const at = isReason(e.reason) && REASONS[e.reason].stateful ? seen?.[e.id] : undefined;
  return at ? { ...e, at } : e;
};

// What a source reads from: the refreshed board and its side lists.
export interface QueueInput {
  groups: StatusGroup[];
  statuses: JiraStatuses;
  reviewRequests: ReviewRequest[];
  unlinkedPrs: UnlinkedPr[];
  ledger?: Ledger;
}

// A Needs Attention source (#178): turns the input into entries, each with
// its own source, title, url, actor, at, priority and optional cardKey. A new
// source is one more row in ATTENTION_SOURCES; the UI renders any entry
// from those fields and never branches on the source.
export interface AttentionSource {
  name: string;
  entries(input: QueueInput): QueueEntry[];
}

const nonNull = <T>(x: T | null): x is T => x !== null;

// The user's PRs with no card: the same PR reasons a card's PR produces,
// rendered through the same entry() as an item keyed by the PR ref.
const unlinkedPrSource: AttentionSource = {
  name: 'github',
  entries: ({ unlinkedPrs, statuses }) => unlinkedPrs.flatMap(u => {
    if (!u.pr) return [];
    const key = `${u.repo}#${u.number}`;
    const asItem: Item = {
      key, summary: u.title, jiraStatus: '', jiraUrl: u.url, attention: u.attention ?? [], events: u.events,
      newComments: u.newComments ?? [], comments: [], pr: u.pr, createdAt: null, updatedAt: u.updatedAt ?? null,
      daysSinceActivity: null,
    };
    return asItem.attention.map(r => entry(asItem, r, statuses)).filter(nonNull)
      .map(e => ({ ...e, source: 'github', cardKey: null, kind: 'pr' as const, summary: `${key} ${u.title}` }));
  }),
};

// Someone else's PR waiting on your review (#179): requested or
// re-requested, new commits since your review, or a reply to your comment.
// No card, keyed by the PR ref; all three rank with review_requested.
const reviewTitle = { review_requested: 'Review requested', review_new_commits: 'New commits since your review', review_reply: 'Reply to your comment' };
const reviewRequestSource: AttentionSource = {
  name: 'github-review',
  entries: ({ reviewRequests }) => reviewRequests.filter(rr => !rr.dismissed).map(rr => {
    const reason = rr.reason ?? 'review_requested';
    const actor = rr.actor ?? rr.author;
    return {
      id: `${rr.id}:${reason}`, source: 'github', cardKey: null, actor: actor || null, kind: 'pr' as const, key: rr.id, summary: rr.title, reason,
      priority: REASONS.review_requested.priority as number, title: `${reviewTitle[reason]}: ${rr.id} ${rr.title}${actor ? ` (${actor})` : ''}`,
      detail: null, url: rr.url, at: rr.at ?? rr.requestedAt ?? rr.updatedAt,
    };
  }),
};

// The tracker's in-flight cards: one entry per (card, attention reason).
const cardSource: AttentionSource = {
  name: 'jira',
  entries: ({ groups, statuses, ledger }) => groups.flatMap(({ items }) =>
    items.flatMap(item => item.attention.map(r => entry(item, r, statuses, ledger)).filter(nonNull))),
};

export const ATTENTION_SOURCES: readonly AttentionSource[] = [unlinkedPrSource, reviewRequestSource, cardSource];

// Highest rank first; within a rank, whoever has waited longest first
// (entries with no timestamp last).
export function buildQueue(groups: StatusGroup[], statuses: JiraStatuses, reviewRequests: ReviewRequest[] = [], unlinkedPrs: UnlinkedPr[] = [], seen?: Record<string, string>, ledger?: Ledger, sources: readonly AttentionSource[] = ATTENTION_SOURCES): QueueEntry[] {
  const input: QueueInput = { groups, statuses, reviewRequests, unlinkedPrs, ledger };
  const out = sources.flatMap(s => s.entries(input)).map(e => firstSeen(e, seen));
  // QUEUE_REASONS order breaks ties, so red CI lists before the review on
  // the same PR. A reason outside the table (a new source's own) sorts after.
  const reasonRank = (r: string) => { const i = QUEUE_REASONS.indexOf(r); return i < 0 ? QUEUE_REASONS.length : i; };
  return out.sort((a, b) =>
    a.priority - b.priority
    || (a.at && b.at ? a.at.localeCompare(b.at) : a.at ? -1 : b.at ? 1 : 0)
    || reasonRank(a.reason) - reasonRank(b.reason)
    || a.key.localeCompare(b.key));
}

export const rebuildQueue = (snap: Snapshot, statuses: JiraStatuses, seen: Record<string, string> | undefined, ledger?: Ledger): void => {
  snap.needsAttention = buildQueue(snap.groups, statuses, snap.reviewRequests, snap.unlinkedPrs, seen, ledger);
};
