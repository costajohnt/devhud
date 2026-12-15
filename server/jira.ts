import type { Card, FiledCard, JiraConfig, JiraComment } from './types.ts';

// Minimal ADF (Atlassian Document Format) node shape — a recursive tree of
// text/paragraph/mention/hardBreak nodes. Only the fields adfToText reads.
export interface AdfNode {
  type?: string;
  text?: string;
  attrs?: { text?: string };
  content?: AdfNode[];
}

// Flatten Atlassian Document Format to plain text (links + text nodes only).
export function adfToText(node: AdfNode | string | null | undefined): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'mention') return node.attrs?.text ?? '@user';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content ?? []).map(adfToText).join('');
  return node.type === 'paragraph' ? inner + '\n' : inner;
}

// null (not a throw) for an unparseable timestamp: `new Date(junk).toISOString()`
// raises RangeError, and one malformed field on one comment would otherwise
// fail the entire Jira fetch and drop the board back to state.lastCards.
const iso = (t: string | undefined | null): string | null => {
  if (!t) return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// Done cards are fetched incrementally against a watermark: the board keeps a
// lifetime ledger of them (state.doneLedger), so each refresh only needs the
// ones that changed since the newest entry. `doneSince` absent means first-ever
// fetch — no lower bound, so the ledger seeds with every Done card there is.
//
// The bound is date-only and deliberately lagged a day by doneWatermark(): Jira
// evaluates a bare date in the *user's* timezone, and a boundary card must be
// re-fetched (it dedups by key) rather than missed, since nothing goes back for
// it later.
export const DEFAULT_EXCLUDED_ISSUE_TYPES = ['Epic'];

export function buildJql(cfg: JiraConfig, doneSince?: string): string {
  // No watermark: drop the status clause entirely rather than keeping
  // `statusCategory != Done`, which would exclude the very cards the seeding
  // fetch exists to collect.
  const clause = doneSince ? ` AND (statusCategory != Done OR updated >= "${doneSince}")` : '';
  return `project = ${cfg.projectKey} AND assignee = "${cfg.accountId}"${clause} ORDER BY updated DESC`;
}

// Cards this user reported, site-wide rather than project-scoped: a bug filed
// against another team's project is exactly the kind of card the reporter
// loses track of. Newest first so the list needs no client-side sort.
// updatedSince (yyyy-MM-dd) narrows the query to cards touched since the last
// fetch; the caller merges that delta into the list it already holds (#81).
export function buildFiledJql(cfg: JiraConfig, updatedSince?: string): string {
  const clause = updatedSince ? ` AND updated >= "${updatedSince}"` : '';
  return `reporter = "${cfg.accountId}"${clause} ORDER BY created DESC`;
}

// yyyy-MM-dd, one day before the newest Done card already stored. undefined
// (fetch everything) when the ledger is empty or its timestamps are unusable.
export function doneWatermark(ledger: { doneAt: string | null }[]): string | undefined {
  const newest = ledger
    .map(e => (e.doneAt ? Date.parse(e.doneAt) : NaN))
    .filter(t => !Number.isNaN(t))
    .sort((a, b) => b - a)[0];
  if (newest === undefined) return undefined;
  return new Date(newest - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Minimal shape for the slice of the raw Jira REST API issue response this
// file reads — not the full API type, just what's used below.
interface RawJiraIssue {
  key: string;
  fields: {
    summary?: string;
    status?: { name?: string; statusCategory?: { key?: string } };
    issuetype?: { name?: string };
    assignee?: { accountId?: string };
    fixVersions?: { name?: string }[];
    labels?: string[];
    description?: AdfNode;
    created?: string;
    updated?: string;
    comment?: { comments?: RawJiraComment[]; total?: number };
  };
}

// Jira's statusCategory.key is one of 'new' | 'indeterminate' | 'done'; map
// anything unexpected to '' so downstream code falls back to status-name
// matching rather than trusting a bogus category.
export function statusCategory(key: string | undefined): Card['statusCategory'] {
  return key === 'new' || key === 'indeterminate' || key === 'done' ? key : '';
}

interface RawJiraUser { displayName?: string; accountId?: string; accountType?: string }

interface RawJiraComment {
  id?: string;
  author?: RawJiraUser;
  body?: AdfNode;
  created?: string;
}

// Tracker automation (#173): Jira app accounts, Automation for Jira among
// them. The name check covers a response without accountType.
const isAutomation = (u: RawJiraUser | undefined): boolean =>
  u?.accountType === 'app' || /automation for jira/i.test(u?.displayName ?? '');

const mapComment = (c: RawJiraComment): JiraComment => ({
  ...(c.id ? { id: String(c.id) } : {}),
  author: c.author?.displayName ?? '',
  authorId: c.author?.accountId ?? '',
  body: adfToText(c.body).trim(),
  createdAt: iso(c.created),
  ...(isAutomation(c.author) ? { automation: true } : {}),
});

// One status transition from an issue's changelog. id is the changelog
// entry's id: the event a status_changed or qa_rejected ack is scoped to.
export interface StatusChange {
  id: string;
  to: string;
  at: string;
  authorId: string;
  author: string;
  automation: boolean;
}

// The issue's status transitions, oldest first, from the newest changelog
// page (the endpoint pages oldest first). Recent transitions are all any
// caller needs: did the card go through In Test after a merge
// (writeback.ts), and who made the latest move (refresh.ts).
export async function fetchStatusChanges(cfg: JiraConfig, key: string): Promise<StatusChange[]> {
  type Page = { total?: number; values?: { id?: string | number; created?: string; author?: RawJiraUser; items?: { field?: string; toString?: string | null }[] }[] };
  const auth = basicAuth(cfg);
  const page = async (startAt: number) => {
    const url = new URL(`/rest/api/3/issue/${encodeURIComponent(key)}/changelog`, cfg.baseUrl);
    url.searchParams.set('startAt', String(startAt));
    url.searchParams.set('maxResults', '100');
    return await (await jiraFetch(url, auth)).json() as Page;
  };
  let p = await page(0);
  if ((p.total ?? 0) > 100) p = await page((p.total ?? 0) - 100);
  return (p.values ?? []).flatMap(h => (h.items ?? [])
    .filter(i => i.field === 'status' && i.toString && h.created)
    .map(i => ({
      id: String(h.id ?? h.created), to: i.toString!, at: h.created!,
      authorId: h.author?.accountId ?? '', author: h.author?.displayName ?? '', automation: isAutomation(h.author),
    })));
}

export function mapIssue(issue: RawJiraIssue, cfg: JiraConfig): Card {
  const f = issue.fields;
  return {
    key: issue.key,
    summary: f.summary ?? '',
    status: f.status?.name ?? '',
    statusCategory: statusCategory(f.status?.statusCategory?.key),
    fixVersions: (f.fixVersions ?? []).map(v => v.name ?? '').filter(Boolean),
    labels: f.labels ?? [],
    description: adfToText(f.description).trim(),
    url: `${cfg.baseUrl}/browse/${issue.key}`,
    createdAt: iso(f.created),
    updatedAt: iso(f.updated),
    myAccountId: cfg.accountId,
    assigneeId: f.assignee?.accountId,
    comments: (f.comment?.comments ?? []).map(mapComment),
  };
}

// When a card has more comments than fields.comment returned (Jira caps the
// embedded comment list), refetch the newest 50 from the dedicated comment
// endpoint so attention-worthy recent comments aren't silently dropped.
async function fetchLatestComments(key: string, cfg: JiraConfig, auth: string): Promise<JiraComment[]> {
  // encodeURIComponent to match writeback.ts's handling of the same kind of
  // key. The key comes from Jira's own search response rather than a caller,
  // so this is consistency rather than a live exposure.
  const url = new URL(`/rest/api/3/issue/${encodeURIComponent(key)}/comment`, cfg.baseUrl);
  url.searchParams.set('orderBy', '-created');
  url.searchParams.set('maxResults', '50');
  const data = await (await jiraFetch(url, auth)).json() as { comments?: RawJiraComment[] };
  return (data.comments ?? []).map(mapComment);
}

export async function fetchJiraCards(cfg: JiraConfig, doneSince?: string): Promise<Card[]> {
  const auth = basicAuth(cfg);
  const fields = 'summary,status,fixVersions,labels,description,created,updated,comment,assignee,issuetype';
  // Filtered here, not in JQL: Jira rejects a JQL issuetype name the site
  // does not have, which would fail every refresh on a site with no Epics.
  const excluded = new Set((cfg.excludeIssueTypes ?? DEFAULT_EXCLUDED_ISSUE_TYPES).map(t => t.trim().toLowerCase()));
  const cards: Card[] = [];
  const seenKeys = new Set<string>();

  const processIssues = async (issues: RawJiraIssue[]) => {
    for (const issue of issues) {
      if (seenKeys.has(issue.key)) continue;
      seenKeys.add(issue.key);
      if (excluded.has((issue.fields?.issuetype?.name ?? '').trim().toLowerCase())) continue;
      const mapped = mapIssue(issue, cfg);
      const total = issue.fields?.comment?.total ?? mapped.comments.length;
      if (total > mapped.comments.length) {
        console.warn(`devhud: ${issue.key} has ${total} comments but only ${mapped.comments.length} were returned; refetching latest 50`);
        try { mapped.comments = await fetchLatestComments(issue.key, cfg, auth); }
        catch (e) { console.warn(`devhud: refetch of ${issue.key} comments failed: ${(e as Error).message}`); }
      }
      cards.push(mapped);
    }
  };

  for await (const page of searchPages(cfg, auth, buildJql(cfg, doneSince), fields)) await processIssues(page);

  return cards;
}

export const basicAuth = (cfg: JiraConfig): string =>
  'Basic ' + Buffer.from(`${cfg.email}:${cfg.apiToken}`).toString('base64');

// Every Jira REST call (reads here, write-back in writeback.ts): JSON
// Accept, 30s timeout, throws on a non-2xx with the first 200 chars of the
// body. A `body` makes it a JSON POST (or PUT, for an issue edit).
export async function jiraFetch(url: URL, auth: string, body?: unknown, method: 'POST' | 'PUT' = 'POST'): Promise<Response> {
  const res = await fetch(url, body === undefined
    ? { headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) }
    : {
      method,
      headers: { Authorization: auth, Accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

// One page of issues per iteration, following Jira's nextPageToken cursor
// until it runs out.
async function* searchPages(cfg: JiraConfig, auth: string, jql: string, fields: string): AsyncGenerator<RawJiraIssue[]> {
  let nextPageToken: string | undefined;
  do {
    const url = new URL('/rest/api/3/search/jql', cfg.baseUrl);
    url.searchParams.set('jql', jql);
    url.searchParams.set('fields', fields);
    url.searchParams.set('maxResults', '50');
    if (nextPageToken) url.searchParams.set('nextPageToken', nextPageToken);
    const data = await (await jiraFetch(url, auth)).json() as { issues?: RawJiraIssue[]; nextPageToken?: string };
    yield data.issues ?? [];
    nextPageToken = data.nextPageToken;
  } while (nextPageToken);
}

// Every card this user reported, newest first. Not routed through the board
// pipeline: the reporter list is a read-only reference, so it carries only
// what the Filed page renders.
//
// `previous` is the last list fetched. When it carries usable updatedAt
// stamps, only cards updated since (doneWatermark's one-day overlap) are
// queried and merged over it by key, instead of re-downloading the whole
// reporter history every refresh. No stamps (first run, or a snapshot from
// before updatedAt existed) means a full fetch.
// A delta can only add or update rows: a card deleted, moved to another
// project or re-reported to someone else never shows up in it, so it would
// linger forever (`previous` is persisted in state.json across restarts).
// The caller (refresh.ts filedFetchPlan) passes an empty `previous` to force
// a full fetch periodically and whenever the Jira account or site changes.
export async function fetchFiledCards(cfg: JiraConfig, previous: FiledCard[] = []): Promise<FiledCard[]> {
  const since = doneWatermark(previous.map(f => ({ doneAt: f.updatedAt ?? null })));
  const byKey = new Map<string, FiledCard>(since ? previous.map(f => [f.key, f]) : []);
  for await (const page of searchPages(cfg, basicAuth(cfg), buildFiledJql(cfg, since), 'summary,status,created,updated')) {
    for (const issue of page) {
      byKey.set(issue.key, {
        key: issue.key,
        summary: issue.fields.summary ?? '',
        jiraStatus: issue.fields.status?.name ?? '',
        jiraUrl: `${cfg.baseUrl}/browse/${issue.key}`,
        createdAt: iso(issue.fields.created),
        updatedAt: iso(issue.fields.updated),
      });
    }
  }
  // A full fetch is already in Jira's created-DESC order; only a merge
  // needs re-sorting (same comparator as web/src/filed.tsx).
  const merged = [...byKey.values()];
  return since ? merged.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')) : merged;
}
