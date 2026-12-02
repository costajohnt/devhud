# Architecture

## Module map

### Server (`server/`, TypeScript, erasable-syntax only — Node's native type stripping runs `.ts` files directly in a checkout; `scripts/build.ts` strips them to `dist/` for the npm package, since Node won't strip types under `node_modules`)

- **index.ts**: HTTP server (`node:http`). Routes `/api/data`, `/api/events` (SSE), `/api/refresh`, `/api/action`, and `/api/write`, and falls back to static file serving + SPA fallback for everything else. Owns the single in-memory `state` object, the scheduled refresh loop (which also runs the opt-in `autoTransitionMergedCards` after each tick), the SSE broadcast set (with a per-stream buffer cap: a stream with more than 4 MB of unsent events is disconnected, so it reconnects for a fresh snapshot instead of buffering without limit), and the single-instance guard.
- **config.ts**: Loads and validates `config.json`. Fills defaults (port 3010, default Jira statuses; each status may be one name or a list, validated non-empty), reads `GITHUB_TOKEN` env var as a token fallback.
- **state.ts**: `data/state.json` load/save, migrations (legacy `celebrated`/`mergedTotal` → `prLog` backfill), `migrateSnapshot` (rebuilds `groups` from a pre-#171 `buckets` snapshot and strips the retired pin keys), and `cardState` (per-card seen-horizon/ack lookup, created lazily).
- **jira.ts**: Jira Cloud REST client: JQL search, ADF-to-plain-text flattening, comment pagination fallback for cards with more comments than the search endpoint embeds.
- **github.ts**: GitHub client. PR discovery is one GraphQL search per configured repo (the author's 50 most recently updated PRs with branch, state, draft flag, pending review requests and the head commit's CI rollup in a single response, #72); comments and reviews for PRs linked to a card come from REST. Every request goes through one `send()` helper that counts it into per-refresh stats (total, per endpoint family, 304s, retries, last `x-ratelimit-remaining`) and carries the secondary-rate-limit backoff: a 403/429 that names the secondary limit or carries `Retry-After`/an exhausted `x-ratelimit-remaining` is retried up to 3 times (Retry-After, else the reset timestamp, else exponential backoff from 1s, capped at 60s) before it throws (#69). REST GETs add a conditional-request (ETag) cache. Refresh paces its enrich batches for the same reason — the limit is rate-shaped, so concurrency caps alone don't hold it.
  `fetchReviewRequests()` is the second discovery search: one per identity (repo: qualifiers OR together), returning open non-draft PRs requesting the user's review for the queue.
- **link.ts**: Matches PRs to Jira cards by branch name, PR title, PR body (`/browse/KEY` link), or card description (containing the PR URL); returns the unlinked leftovers.
- **classify.ts**: Given a card + its linked PR + its stored `cardState`, decides the attention flags. `statusGroups()` groups board items by Jira status in `jira.statusOrder` order (`DEFAULT_STATUS_ORDER` when unset).
- **queue.ts**: `buildQueue()` turns every board item's attention reasons into the ranked TODO queue (`snapshot.queue`), one entry per (card, reason). Pure and derived only from the grouped items, so `buildSnapshot` and every action (`applyAction` rebuilds it after mutating) produce it the same way and it can never disagree with the badges. Group order does not affect it: the queue is sorted on its own keys.
- **reasons.ts**: the table of attention reasons (priority, stateful, produced by a PR alone). `QUEUE_REASONS`, `STATE_REASONS` and `PR_ACK_REASONS` are derived from it; key order is the queue's tie-break order.
- **refresh.ts**: Orchestrates one refresh cycle: fetch (or demo-generate), link, classify, build the full snapshot payload (`buildSnapshot`), including `prLog` upsert and the `recentActivity`/`doneCards` derivations. Also the fallback-to-last-known-good logic on partial fetch failure.
- **demo.ts**: Canned cards/PRs shaped to match `jira.ts`/`github.ts` output, so demo mode runs the real `buildSnapshot` pipeline with no network.
- **actions.ts**: `applyAction()` — shared ack logic used by the HTTP handler (`POST /api/action`), the CLI's `ack` command and the MCP `ack_card` tool, so the transports can't drift on semantics.
- **transport.ts**: Dual-transport primitives shared by the CLI and MCP server: `probeServer()` (is a real server answering on the configured port), `writePidFile()` (the writer half of the pid-file contract), `serverAppearsRunning()`/`saveStateGuarded()` (the split-brain guard for direct-mode writes — see Concurrency below).
- **ops.ts**: The dual-transport OPERATIONS built on those primitives — `opSnapshot`/`opRefresh`/`opAction`/`opWrite`, each deciding once between the HTTP proxy path (a live server's in-memory state is the source of truth) and the direct-disk path with the split-brain guards. The CLI and MCP handlers both consume these; callers own presentation only.
- **writeback.ts**: `performWrite()` — the single entry point for every write-back path (`POST /api/write`, the CLI's `transition`/`comment`/`pr-comment` commands, the MCP write tools). Builds the minimal ADF doc for Jira comments, re-reads `config.json` fresh on every call so `writeEnabled` takes effect without a restart, and refreshes the board after a successful write. Also `autoTransitionMergedCards()`, the opt-in (`autoTransitionMerged`, requires `writeEnabled`) tick-time transition of `merged_not_in_test` cards to In Test, after readiness checks (`planReadiness`: multi-PR label, Fix Version from the base branch mapping, QA instructions block; config `autoTransition`) and with a status read-back. It shares `performWrite`'s fail-closed config re-read, demo refusal and project-prefix gates, but calls `transitionCard()` directly so it doesn't trigger a re-entrant refresh. See the README's Write-back section for its guards.
- **init.ts**: `devhud init`: interactive setup that looks up the Jira accountId, the project's status names and the GitHub login, guesses the status mapping, and writes `config.json` through `writeFilePrivate` (0600). Prompt and fetch are injectable for tests.
- **paths.ts**: where files live. A source checkout keeps `config.json` and `data/` in the repo; an installed package uses `~/.devhud`; `DEVHUD_HOME` overrides. Also `PACKAGE_ROOT` and `WEB_DIST`.
- **cli.ts**: `devhud` CLI (`init`/`todo`/`status`/`refresh`/`ack`/`transition`/`comment`/`pr-comment`/`serve`/`open`). Argv parsing and output formatting only — the actual operations come from `ops.ts`, so the CLI and MCP server can't drift on transport semantics.
- **types.ts**: Shared types (Card, Pr, Item, Snapshot, State, Config, ActionResult, WriteResult) mirroring `web/src/types.ts`'s payload shapes.

### MCP (`mcp/`, TypeScript, erasable-syntax only, built to `dist/mcp` like the server)

A stdio MCP server exposing the board to Claude sessions, using the exact same dual-transport rule as the CLI (see `transport.ts` above and the Concurrency section below — MCP direct-mode writes go through the same split-brain guard).

- **handlers.ts**: Tool handler functions (`boardStatus`, `todoList`, `doRefresh`, `ackCard`, `cardComments`, `transitionCard`, `commentCard`, `commentPr`), kept separate from the stdio wiring so they're callable directly in tests without a real MCP transport. Every operation delegates to `server/ops.ts` (the shared dual-transport layer, see below); this file only shapes tool results (summaries, untrusted-text notes) on top.
- **index.ts**: Registers the 8 tools above on an `McpServer` and connects a `StdioServerTransport`. The five board tools (`board_status`, `todo_list`, `refresh`, `ack_card`, `card_comments`) are always available and never touch Jira or GitHub beyond reading; the three write tools (`transition_card`, `comment_card`, `comment_pr`) are real mutations gated by `writeEnabled` and always a no-op in demo mode, and their tool descriptions explicitly instruct the calling model to draft content and get the user's approval before calling them.

### Web (`web/src/`, Preact + TypeScript, Vite build)

- **main.tsx**: Entry point: mounts `<App>` wrapped in an `<ErrorBoundary>`.
- **app.tsx**: Top-level shell: live-update/refresh wiring, theme state (OS-aware), route branching (`/`, `/done`, `/filed`, 404), header, banners, toast. Fires the completion confetti and toast when a refresh reports `newlyDone` cards (a card reaching Done). Successful acks are announced through an always-mounted, visually hidden polite live region; the toast lives in an always-mounted `role="status"` wrapper. Closing the detail panel returns focus to the row button that opened it.
- **notify.ts**: Desktop-notification rules for new TODO queue entries. Split like live-event.ts — `decideNotification()` is pure (keyed on queue entry identity, not list length; skips the connect replay; only fires while the tab is hidden; always advances its baseline even when suppressed) and the Notification API calls sit below it.
- **live-event.ts**: Pure decision for each incoming SSE snapshot: whether it is a new refresh (fire `onRefreshed`, which drives confetti) or a connect replay / re-broadcast of the same snapshot (don't).
- **use-data.ts**: `useData()` hook: holds an `EventSource` on `/api/events` for all data (initial render included), exposes `refresh()` for the manual button and `act()` for `/api/action` calls with error handling.
- **board.tsx**: `useBoardFilter()` hook (search/status/repo filter state) plus `BoardStats`, `BoardFilterBar`, `BoardList` components and `prBadge()`. `BoardList` renders one section per status group, then the newest Done cards in a collapsed section. Each row shows key, title, fix version and a compact PR badge (draft/open/merged, CI, review). Each board row is a plain container; its selectable part is a real `<button class="pr-row-main">` (key + summary, Enter/Space select), and the PR link is a sibling tab stop, never nested inside the button.
- **detail.tsx**: Card detail side panel: a prominent status + next-action strip, Fix Version (with an explicit missing-state), PR/CI/review status, actionable New Jira Comments / New GitHub Comments queues, the per-source comment history behind "All Jira activity" / "All GitHub activity" disclosures, and the ack action. A labelled `role="complementary"` region that takes focus (`tabIndex={-1}`) when it opens or switches card (not on live re-renders of the same card); Escape closes it.
- **queue.tsx**: `QueuePanel`, the TODO queue at the top of the board. Done posts a per-reason ack; clicking an entry opens its card's detail panel.
- **extras.tsx**: Unlinked PRs section, Recent Activity (grouped by merged/closed/comment).
- **done.tsx**: `/done` full-page sortable table of `doneCards` (cards Jira has marked Done). Replaces the former `/merged` and `/closed` pages.
- **filed.tsx**: `/filed` full-page table of `filed` (cards this user reported, any project), newest first.
- **chart-panel.tsx**: Chart.js-backed Monthly Activity (line) and Top Repos (stacked bar) charts, built from `prLog`.
- **chart-panel-lazy.tsx**: Dynamic-import wrapper around `chart-panel.tsx` so Chart.js ships in its own chunk, not the initial bundle.
- **celebrate.ts**: Lazy-loaded `canvas-confetti` wrapper, respects `prefers-reduced-motion`.
- **count-up.tsx**: `AnimatedValue`: eased count-up animation for stat card numbers.
- **error-boundary.tsx**: Top-level render-error catch, so a bad payload shape doesn't blank the whole page.
- **skeleton-loader.tsx**: Loading-state placeholder cards.
- **types.ts**: Shared TypeScript types mirroring the server payload shape (see API.md for the authoritative field list).

## Data flow

```
config.json ──► loadConfig()
                    │
POST /api/refresh   ▼
     │        fetchJiraCards() / fetchPrs()+enrichPr()   (or demo.ts in demo mode)
     │            enrichPr only for linked and open card-less PRs whose updatedAt changed since
     │            state.lastPrs; concurrent refreshes serialize per State (#72)
     │                    │
     │            linkPrsToCards()  : match PRs to cards (once, before enrichment)
     │                    │
     │                    ▼
     │            classifyCard()    : attention, per card
     │                    │
     │                    ▼
     │            buildSnapshot()   : assembles the full payload:
     │                                groups (statusGroups), unlinkedPrs,
     │                                doneCards, recentActivity, prLog
     │                    │
     │                    ▼
     │            state.snapshot = payload;  saveState(data/state.json)
     ▼
  response ──► GET /api/data returns state.snapshot directly (no recompute)
```

`POST /api/action` (ack) mutates `state.snapshot` in place (clearing attention on the item, which stays in its group) and persists, without going through `buildSnapshot` again. It's a local edit of the last snapshot, not a new fetch.

Freshness is server-owned: `index.ts` runs its own refresh loop (`refreshIntervalSeconds`, default 120s) and broadcasts every new snapshot over `GET /api/events` (Server-Sent Events) — after scheduled refreshes, manual `/api/refresh` calls, actions, and writes. On the client, `useData()` holds one `EventSource` open and renders whatever arrives; the initial render comes from the connect event (the server sends the current snapshot immediately), so there is no mount-time `/api/data` fetch and no client-side poll timer. The manual Refresh button still calls `/api/refresh` directly.

## state.json anatomy

```
{
  cards: { [jiraKey]: { lastSeenPr, lastSeenJira, ackedReasons, reachedTestAt, lastSeenAt } },  // pruned after 90 days unseen
  doneCelebrated: [{ id: "jiraKey", at: isoString | null }],
  doneLedger: DoneCard[],  // lifetime Done list, newest first (optional in older files)
  lastRefreshAt: isoString | null,
  snapshot: <last full payload, or null>,
  lastCards: <last successful Jira fetch, or null>,
  lastPrs: <last successful GitHub fetch, or null>,
  lastFiled: FiledCard[],  // filed list the last refresh served (optional)
  lastReviewRequests: ReviewRequest[],  // review requests the last refresh served (optional)
  prLog: { [id]: { id, repo, openedAt, mergedAt, closedAt } },
  prs: { ["owner/repo#n"]: { dismissedAt } },  // dismissed review requests (optional)
  ownPrs: { ["owner/repo#n"]: { lastSeenPr, ackedReasons } },  // card-less PRs' seen horizon + acks (optional)
  queueSeen: { ["KEY:reason" | "owner/repo#n:reason"]: isoString },  // when each state-reason queue entry first appeared (optional)
  filedMeta: { fullFetchAt, accountId, baseUrl },  // provenance of lastFiled (optional)
  autoTransitioned: { ["KEY@owner/repo#n"]: { at, ok, error?, skipped?, from?, to?, pr?, wrote?, retryKey?, multiPr?, writeFailed?, readBackPending?, seenInTest?, leftTest? } },  // autoTransitionMerged ledger (optional); from/to/pr/at is the event
  postedCommentIds: string[]  // Jira comments write-back posted, excluded from the own-reply watermark (optional)
}
```

- **cards**: per-card local state. `lastSeenPr`/`lastSeenJira` are the comment "seen" horizons used by `classifyCard` to decide what counts as new; `ackedReasons` lists acknowledged state-based attention reasons (muted while continuously true). All are optional in pre-existing state files. Files from before #171 also carry `override`/`overrideAt`/`lastStatus` (manual bucket pins); `loadState` drops them.
- **queueSeen**: the `at` (wait start) of every state-reason TODO queue entry (`ci_failing`, `changes_requested`, `ready_to_merge`, `merged_not_in_test`, `missing_*`), keyed by queue entry id. Those reasons carry no timestamp, so `buildSnapshot` stamps an id with the refresh time the first time it appears and `buildQueue` uses that instead of the card's `updatedAt`, which moves on every unrelated edit. Comment reasons keep the oldest unread comment and review requests their request time. An id is pruned once its entry leaves the queue (cleared or acked), so a reason that comes back starts a fresh wait; ids a failed source can't vouch for (any Jira failure, or a degraded PR repo) are kept, except Jira-only reasons and cards Jira no longer returns. A card that links a card-less PR keeps that PR's wait. A state file without the key seeds every live entry from its old `updatedAt` on the first refresh, so an upgrade doesn't reset every wait to "just now".
- **Legacy keys**: older state files carry `celebrated` (PR-merge celebration ids) and `mergedTotal`. `migratePrLog` backfills `prLog` from `celebrated` on load and drops both keys, so the next save no longer writes them.
- **doneCelebrated**: Jira cards observed in the Done category (keyed by card key), so the completion confetti only fires once per card. The `doneTotal` counter is not derived from it. The counter is `doneLedger.length` (see **doneLedger** below), so the number always matches the Done list. Completion — not a PR merge — is what the UI celebrates and counts. Two rules keep this ledger honest, both learned the hard way:
  - **Only your own cards are appended.** Before `buildJql`'s assignee filter was fixed, the board fetched other people's cards and the refresh loop celebrated every Done one it saw — 25 foreign rows in permanent state. A fetch-layer bug must not be able to write state that outlives it, so the writer checks `card.assigneeId` against the configured account rather than trusting the fetch.
  - **Entries expire.** An entry's only job is preventing a second celebration, and it can only do that job while its card can still turn up in a fetch (`buildJql` only fetches Done cards updated since the `doneLedger` watermark). An entry both absent from the current refresh and older than `CELEBRATION_RETENTION_DAYS` (90) is dropped, so the ledger stays bounded and a bad row ages out instead of needing a hand-run migration. Entries for cards in the *current* fetch are never dropped at any age: dropping one would re-celebrate that card on every subsequent refresh.
- **doneLedger**: the lifetime ledger of Done cards, and the source of both `snapshot.doneCards` and `snapshot.doneTotal` (`doneLedger.length`). Done cards are fetched incrementally against a watermark (`doneWatermark()` in `jira.ts`: the newest `doneAt` in the ledger minus one day, date-only). Each refresh merges the fetched Done cards in by key, with this refresh's row winning, and evicts any card the fetch now shows as not Done. So the count is all-time and does not shrink as cards age. A missing or empty ledger means an unbounded first fetch that seeds it.
- **lastCards** / **lastPrs**: last-known-good fetch results, used to backfill the board on a partial or total source failure instead of blanking it.
- **lastFiled** / **lastReviewRequests**: what the last refresh served for the Filed page and review requests, the fallback when that fetch fails (a failed review-request search falls back per repo). Unlike `lastCards`/`lastPrs` they are written on every refresh, since a failed fetch already served its own fallback. Absent in older state files: the first refresh then falls back to `snapshot.filed`/`snapshot.reviewRequests`, where these lived before, and writes both fields. A non-array value loads as absent.
- **prLog**: full PR lifecycle history (see API.md), upserted from every fetched PR each refresh; never pruned.
- **snapshot**: the exact payload the API returns; recomputed by `buildSnapshot` on every refresh, read as-is by `GET /api/data`. Output only: refresh reads no fallback data from it (only the previous `dataAsOf`).

### `.bak` rotation strategy

`saveState` only rotates the current `state.json` to `state.json.bak` if the current file parses as valid JSON. This protects against overwriting a good `.bak` with a corrupt one: if the current file is already corrupt (e.g. from a crash mid-write on a prior run), rotating it would destroy the one fallback `loadState` has. `loadState` itself: on a missing file, returns a fresh empty state (normal first run, no warning). On an unparseable file, it warns and falls back to `.bak`; if `.bak` is also unparseable, falls back to empty state.

Writes go through a temp file (`state.json.tmp`) and `renameSync`, so a crash mid-write never leaves a half-written `state.json` in place; the rename is atomic on the same filesystem.

## Grouping and attention

The board is grouped by Jira status and nothing else (#171). `statusGroups()` in `classify.ts` makes one group per distinct status among the in-flight cards, merging names that differ only in case or surrounding whitespace (labelled with the matching `statusOrder` entry, else the first card's trimmed spelling; an empty status becomes a last `(no status)` group), and orders them by `jira.statusOrder` (default New, To Do, Assigned, In Progress, Code Review, In Review, In Test, Blocked, Need Info). Unlisted statuses follow, alphabetically. Until #171 cards went into workflow buckets (Needs Attention, Self Review, Mergeable, QA Ready and so on) that a manual move could pin; the bucket ladder, pins and the `move`/`unpin` actions are gone, and the attention signals live only in the TODO queue and the row pills.

Before grouping, `classifyCards` in `refresh.ts` sorts each card:

1. **Canceled** cards (status matching `statuses.canceled`, default "Canceled") are dropped entirely: no group, no done, no counts.
2. **Done category** cards (excluding Canceled) are added to `doneCards`, and to `doneCelebrated` once if assigned to the configured account, and leave the board. Completion follows Jira's Done state, not the PR merge. The fetched Done cards are then merged into `doneLedger`, and `doneTotal` is `doneLedger.length` (the lifetime count), not the `doneCelebrated` size.
3. **Blocked** cards (status matching `statuses.blocked`, default "Blocked") and **To Do category** cards with no linked PR are grouped with no attention: they never raise TODO entries, and stored acks for them are wiped as before.
4. Everything else goes through `classifyCard` for its attention reasons. A merged-but-not-Done card stays on the board (QA can still reject it) with the merged PR carried on the item's `pr` as context.

Status category (`new`/`indeterminate`/`done`) decides To Do and Done, so `Assigned` counts as To Do and `Closed` as Done. Where a name is the only signal (review status, In Test, Done, To Do, Canceled, Blocked), every comparison goes through `sameStatus` in `classify.ts`, trimmed and lowercased, because a status name is free text an admin can re-case (#67).

Attention reasons, appended to `item.attention` and shown as a pill on the row (they never move it):

| Reason | Condition |
|---|---|
| `ci_failing` | Linked PR is open, its CI status is `failing`, and at least one failing check is not also failing on the base branch. While the base branch's CI is still running the previous verdict is carried over (or the card is not flagged if there is none). |
| `merged_not_in_test` | Linked PR is merged, the card is in a pre-test status (`jira.statuses.inProgress`, default "In Progress", or a review status; never a To Do- or Done-category status), and the card has not been seen In Test or Done since the PR merged (`cardState.reachedTestAt`), so a QA rejection does not re-flag on the old merge. |
| `changes_requested` | Linked PR is open and its review state is changes requested. |
| `ready_to_merge` | Linked PR is open, not a draft, approved, and its CI is passing (not while pending or red). |
| `new_pr_comments` | One or more GitHub PR comments from someone other than the configured username, newer than `cardState.lastSeenPr`. Renders as the "N new comments" pill. |
| `new_jira_comments` | One or more Jira comments from someone other than you (the configured `accountId`), and posted after your own latest reply on the card, newer than `cardState.lastSeenJira`. Same pill. Priority 1 in the queue on an In Test card (QA is waiting on you), otherwise 2. |
| `missing_qa_instructions` | Card is in the configured "In Test" status and its description has no QA/test instructions. Renders as the "No QA Instructions" pill. |
| `missing_fix_version` | Card is in the configured "In Test" status and has no fix version set. Renders as the "No Fix Version" pill, or "No Fix Version or QA" when both hand-off reasons fire. |
| `merged_multi_pr` | `merged_not_in_test` holds and auto-transition left the card alone because it carries `autoTransition.multiPrLabel` (`state.autoTransitioned` entry with `multiPr`). |
| `auto_transition_blocked` | The auto-transition attempt for this PR failed. A readiness value could not be built or written: shown while `merged_not_in_test` holds. The POSTed transition failed or read back as another status: shown until the card is first seen In Test. The queue detail is the specific failure. |
| `auto_transitioned` | Auto-transition moved the card for this PR (`ok: true` entry with `pr`) and the card is in its first stay In Test since, for at most 7 days (a bounce out and back between two refreshes is invisible). Informational; ack to dismiss. |

All three show only while `autoTransitionMerged` is on. An ack of `merged_multi_pr` or `auto_transition_blocked` covers one event (`cardState.autoTransitionEvent`: ledger id plus the failure kind, the error without its Jira response body); a different event re-raises it.

Comments authored by anyone in `config.ignoreAuthors` (default `["Rovo"]`; your own comments are already excluded by Jira accountId and GitHub username, case-insensitive substring match) never fire `new_pr_comments`/`new_jira_comments` and never enter the actionable New Comments queue; they still appear in the full activity history.

Comment reasons are cleared by acking, which advances the seen horizon. State reasons (CI, merge, review, hand-off) are re-evaluated fresh every refresh; an ack mutes one only while it stays continuously true.

## Concurrency

`state.json` has three kinds of writer, with three different levels of protection:

- **A single running server.** Fully safe. `index.ts` loads `state.json` once into an in-memory closure and every request handler mutates that one object synchronously (no `await` between mutate and `saveState`), so two concurrent HTTP requests can't interleave a partial write — see the first bullet under "Design decisions worth knowing" below.
- **The server plus a direct-mode CLI/MCP call.** Guarded, not eliminated. Direct mode (CLI/MCP with no server answering the probe) checks `serverAppearsRunning()` — is `data/server.pid` present and does that pid respond to `process.kill(pid, 0)` — both early (before doing any real work: a Jira/GitHub write, a full refresh) and again immediately before the actual `saveState()` call (`saveStateGuarded()` in `server/transport.ts`), closing the window where a server starts mid-operation. This stops the server and a direct-mode process from silently clobbering each other's save. It is **not** perfect: a pid can be reused by an unrelated process after the original server died (an accepted, deliberately-not-solved residual risk — see the comment on `serverAppearsRunning`).
- **Two direct-mode processes running at the same time, no server at all.** **Unguarded.** Two `devhud ack PROJ-1` invocations launched back to back from two terminals (or two MCP tool calls landing concurrently with no server up) each `loadState()` their own in-memory copy, mutate it, and `saveState()` — last writer wins, silently. `serverAppearsRunning()` only detects an actual server (identified by `data/server.pid`); a sibling direct-mode process writes no pid file and is invisible to it. This is a known gap, not an oversight: closing it would need a lock file or similar cross-process coordination that direct mode's whole design (no daemon, no lock server, just read-mutate-write against a JSON file) doesn't have. In practice this matters only if you're scripting concurrent direct-mode calls; the common case (interactive CLI use, or a server running) doesn't hit it.

## Design decisions worth knowing

- **In-memory shared state, write-through to disk.** `index.ts` loads `state.json` once at server startup and holds it in a closure for the life of the process; every request handler mutates that same object and persists it. Reading from disk per-request would be safe but wasteful; the actual reason for the once-only load is to avoid a lost-update race between concurrent `/api/refresh` and `/api/action` calls. Since every handler's mutate+save section runs synchronously with no `await` in between, interleaving can only happen at an `await` boundary, at which point no partially-mutated state is ever visible to a different handler.
- **Loopback bind (`127.0.0.1`), not `0.0.0.0`, plus a token.** Binding to all interfaces would expose card data and mutation endpoints to the local network. Loopback alone still let any local principal that can reach the port (another OS user, a container) read the board and write as the user, so every `/api/*` request also needs the token in `data/api-token` (0600, regenerated each start and written only after `listen()` succeeds, so a second start that fails on the port can't replace a running server's token). The CLI/MCP send it as `x-devhud-token`. Browsers get a separate session: `devhud open` mints a one-time 60-second code (`POST /api/login-code`, token only), the page trades it at `POST /api/session` and sends the session as `x-devhud-session` (or `?session=` on `/api/events`, since EventSource can't set headers; the request log drops query strings). Sessions are headers, not cookies, because cookies are sent to every port on `localhost`. The code passes through the opener's argv, which other local users can read; a code claimed twice revokes the session its first claim produced (the browser always claims, so a raced session dies within the 60 s window) and the server logs it. Out of scope: processes running as the user, which can read the token file. This is a single-user local tool by design.
- **Lazy-loaded chart chunk.** Chart.js is tens of KB gzipped. `chart-panel-lazy.tsx` defers importing the real `chart-panel.tsx` until it actually mounts (gated on `prLog.length > 0`), so a fresh install or a demo-mode-off/no-data state doesn't pay that download cost before first paint. A skeleton renders in the same slot while the chunk fetches, so there's no layout shift.
- **`preact-iso`'s `useLocation()` instead of `<Router>`/`<Route>`.** `<Router>`/`<Route>` memoize the rendered route on `[url, JSON.stringify(matchProps)]` and freeze the *first* render's closure. An inline `component={() => (...)}` referencing outer state (`data`, `board`, `selected`) would never see later updates after that first freeze. Clicks, search, and refresh would silently stop working after mount. Reading `path` from `useLocation()` and branching in plain JS inside one component sidesteps that memoization entirely, at the cost of manually handling the "no route matched" case.
- **Charts created once, updated in place, not destroyed and recreated on every data change.** Every `/api/data`/`/api/refresh`/`/api/action` response produces fresh array/object identities for `prLog`. A naive `useEffect` that destroys and recreates the Chart.js instance on every identity change would replay the ~1.5s entrance animation on every refresh and every action. Both charts instead hold a `useRef<Chart>` and call `chart.update('none')` on subsequent effect runs, only calling `new Chart(...)` once; the ref is destroyed only on component unmount.
