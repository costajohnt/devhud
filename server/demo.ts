import type { Card, Pr, JiraComment, JiraConfig, GithubConfig, FiledCard, ReviewRequest } from './types.ts';

// Canned cards/PRs for demo mode (config.demo). Shapes match jira.ts's
// mapIssue and github.ts's mapPr post-enrichment, so refresh() runs the real
// pipeline.
const DAY = 86400000;
const iso = (daysAgo: number): string => new Date(Date.now() - daysAgo * DAY).toISOString();

type Cat = Card['statusCategory'];
interface CardOpts { comments?: JiraComment[]; description?: string; category?: Cat; fixVersions?: string[] }

export function demoCards(cfg: JiraConfig): Card[] {
  const url = (k: string) => `${cfg.baseUrl?.startsWith('http') ? cfg.baseUrl : 'https://example.atlassian.net'}/browse/${k}`;
  // Infer a plausible status category from the status name when one isn't given
  // explicitly, so demo data flows through the same category-based routing as
  // real Jira data.
  const catFor = (status: string): Cat =>
    status === 'To Do' ? 'new' : status === 'Done' || status === 'Canceled' ? 'done' : 'indeterminate';
  const card = (key: string, summary: string, status: string, age: number, o: CardOpts = {}): Card => ({
    key, summary, status, statusCategory: o.category ?? catFor(status),
    fixVersions: o.fixVersions ?? [], description: o.description ?? '', url: url(key),
    createdAt: iso(age + 10), updatedAt: iso(age),
    myAccountId: cfg.accountId, comments: o.comments ?? [],
  });
  return [
    card('DEMO-101', 'Fix login redirect loop on SSO tenants', 'In Progress', 1, {
      fixVersions: ['2026.9'],
      comments: [
        { author: 'Priya N', authorId: 'priya', body: 'QA blocked on this, any ETA?', createdAt: iso(0.3) },
        // Rovo / self comments must NOT trigger triage or the actionable queue.
        { author: 'Rovo', authorId: 'rovo', body: 'Automated summary: 3 files changed.', createdAt: iso(0.25) },
      ],
    }),
    card('DEMO-97', 'Migrate billing webhooks to v2 signatures', 'In Review', 3, { fixVersions: ['2026.9'] }),
    card('DEMO-104', 'Add rate limiting to public API', 'In Progress', 0),
    card('DEMO-108', 'Refactor notification queue consumer', 'In Progress', 1),
    card('DEMO-99', 'Support CSV export on reports page', 'In Review', 4),
    card('DEMO-95', 'New onboarding checklist flow', 'In Test', 6, {
      fixVersions: ['2026.8'],
      description: 'Adds the new checklist.\n----\nQA test instructions: create a fresh account and step through onboarding.',
    }),
    card('DEMO-92', 'Dark mode for customer portal', 'Done', 2, { fixVersions: ['2026.8'] }),
    card('DEMO-112', 'Spike: evaluate feature flag providers', 'To Do', 1),
    card('DEMO-113', 'Clean up deprecated user settings endpoints', 'To Do', 3),
    // Blocked (In Progress category, parked waiting on something outside us):
    // its own group, never classified.
    card('DEMO-122', 'Waiting on vendor API quota increase', 'Blocked', 5),
    // Assigned-but-not-started (To Do category, non-"To Do" name): its own
    // group, with no attention reasons.
    card('DEMO-120', 'Investigate flaky checkout integration test', 'Assigned', 2, { category: 'new' }),
    // Canceled (Done category, but abandoned): excluded from the dashboard.
    card('DEMO-121', 'Prototype experimental gesture nav', 'Canceled', 4, { category: 'done' }),
    // Older Done cards behind the last 5 months of merged PRs (chart demo data).
    card('DEMO-80', 'Add retry backoff to job queue', 'Done', 20),
    card('DEMO-81', 'Switch mobile push provider', 'Done', 35),
    card('DEMO-82', 'API gateway rate-limit headers', 'Done', 42),
    card('DEMO-83', 'Webapp: lazy-load dashboard charts', 'Done', 55),
    card('DEMO-84', 'Mobile: offline draft sync', 'Done', 68),
    card('DEMO-85', 'API gateway auth token rotation', 'Done', 80),
    card('DEMO-86', 'Webapp: accessibility pass on nav', 'Done', 105),
    card('DEMO-87', 'Mobile: crash reporting integration', 'Done', 130),
  ];
}

export function demoPrs(cfg: GithubConfig): Pr[] {
  const org = cfg.org || 'acme';
  const pr = (repo: string, number: number, branch: string, o: Partial<Pr> = {}): Pr => ({
    repo: `${org}/${repo}`, number, url: `https://github.com/${org}/${repo}/pull/${number}`,
    title: '', body: '', branch, state: 'open', createdAt: iso(9), updatedAt: iso(1), mergedAt: null, closedAt: null,
    ciStatus: 'passing', reviewState: 'none', comments: [], ...o,
  });
  return [
    pr('webapp', 482, 'DEMO-101-sso-redirect', {
      ciStatus: 'failing', reviewState: 'changes_requested',
      comments: [{ author: 'sarah-dev', body: 'The retry logic swallows the original error, can you preserve the stack?', createdAt: iso(0.2) }],
    }),
    pr('webapp', 475, 'DEMO-97-webhooks-v2', { state: 'merged', mergedAt: iso(0.1), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('api-gateway', 489, 'DEMO-104-rate-limit', { reviewState: 'approved' }),
    pr('webapp', 478, 'DEMO-99-csv-export', { reviewState: 'review_required' }),
    pr('webapp', 470, 'DEMO-95-onboarding', { state: 'merged', mergedAt: iso(6), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('webapp', 465, 'DEMO-92-dark-mode', { state: 'merged', mergedAt: iso(2), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('webapp', 491, 'chore-bump-node-22', {
      title: 'chore: bump node to 22',
      comments: [{ author: 'mike-ui', body: 'Does the Dockerfile base image need the same bump?', createdAt: iso(0.5) }],
    }),
    // Older merges spread over the past ~5 months, varied repos, so the
    // charts panel (merged per month / merged by repo) has real spread.
    pr('api-gateway', 412, 'DEMO-80-job-retry-backoff', { state: 'merged', mergedAt: iso(19), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('mobile', 220, 'DEMO-81-push-provider', { state: 'merged', mergedAt: iso(34), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('api-gateway', 398, 'DEMO-82-ratelimit-headers', { state: 'merged', mergedAt: iso(41), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('webapp', 458, 'DEMO-83-lazy-load-charts', { state: 'merged', mergedAt: iso(54), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('mobile', 205, 'DEMO-84-offline-draft-sync', { state: 'merged', mergedAt: iso(67), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('api-gateway', 371, 'DEMO-85-token-rotation', { state: 'merged', mergedAt: iso(79), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('webapp', 431, 'DEMO-86-a11y-nav', { state: 'merged', mergedAt: iso(104), reviewState: 'approved', ciStatus: 'unknown' }),
    pr('mobile', 188, 'DEMO-87-crash-reporting', { state: 'merged', mergedAt: iso(129), reviewState: 'approved', ciStatus: 'unknown' }),
    // Closed-unmerged PRs, varied ages/repos, so the Closed series in the
    // Monthly Activity chart has real data.
    pr('webapp', 460, 'stale-experiment-toggle', { state: 'closed', mergedAt: null, createdAt: iso(50), updatedAt: iso(45), reviewState: 'changes_requested', ciStatus: 'failing' }),
    pr('api-gateway', 405, 'abandoned-cache-layer', { state: 'closed', mergedAt: null, createdAt: iso(75), updatedAt: iso(70), reviewState: 'none', ciStatus: 'unknown' }),
    pr('mobile', 210, 'rejected-push-redesign', { state: 'closed', mergedAt: null, createdAt: iso(20), updatedAt: iso(15), reviewState: 'changes_requested', ciStatus: 'unknown' }),
    // Recent closed-unmerged PR (within the 7-day Recent Activity window).
    pr('webapp', 495, 'wont-fix-legacy-toggle', { state: 'closed', mergedAt: null, createdAt: iso(5), updatedAt: iso(2), reviewState: 'none', ciStatus: 'unknown' }),
  ];
}

// Cards the demo user reported. Spans a second project on purpose: the filed
// list is site-wide, unlike the assignee-scoped board.
export function demoFiled(cfg: JiraConfig): FiledCard[] {
  const base = cfg.baseUrl?.startsWith('http') ? cfg.baseUrl : 'https://example.atlassian.net';
  const filed = (key: string, summary: string, jiraStatus: string, age: number): FiledCard =>
    ({ key, summary, jiraStatus, jiraUrl: `${base}/browse/${key}`, createdAt: iso(age) });
  return [
    filed('DEMO-112', 'Flaky timeout in checkout smoke test', 'To Do', 0.5),
    filed('PLAT-311', 'Staging DB snapshot job silently skips weekends', 'In Progress', 4),
    filed('DEMO-104', 'Add rate limiting to public API', 'In Progress', 10),
    filed('PLAT-287', 'Rotate CI runner tokens quarterly', 'Done', 40),
  ];
}

// Teammates' PRs waiting on your review: the queue's review_* sources (#179).
export function demoReviewRequests(cfg: GithubConfig): ReviewRequest[] {
  const org = cfg.org || 'acme';
  const rr = (repo: string, number: number, title: string, author: string, days: number, extra: Partial<ReviewRequest> = {}): ReviewRequest => ({
    id: `${org}/${repo}#${number}`, repo: `${org}/${repo}`, number, url: `https://github.com/${org}/${repo}/pull/${number}`,
    title, author, requestedAt: iso(days), updatedAt: iso(days), dismissed: false, ...extra,
  });
  return [
    rr('api-gateway', 501, 'Retry webhook deliveries with jitter', 'sarah-dev', 1.5),
    rr('webapp', 503, 'Fix date picker timezone drift', 'mike-ui', 0.3),
    rr('api-gateway', 497, 'Paginate audit log export', 'sarah-dev', 2, { requestedAt: null, reason: 'review_new_commits', actor: 'sarah-dev', at: iso(0.8) }),
    rr('webapp', 499, 'Lazy-load settings panels', 'mike-ui', 3, { requestedAt: null, reason: 'review_reply', actor: 'mike-ui', at: iso(0.6) }),
  ];
}
