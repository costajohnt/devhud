# API Reference

devhud exposes a small local HTTP API on `127.0.0.1` (loopback only, not reachable from other machines). Every `/api/*` request needs a credential (see Authentication below). Five board routes under `/api/` (`/api/data`, `/api/events`, `/api/refresh`, `/api/action` and `/api/write`), three auth routes (`/api/probe`, `/api/login-code`, `/api/session`), plus static file serving for the SPA.

## Authentication

Loopback alone would let any local principal that can reach the port read the board and, with `writeEnabled`, write to Jira as you. So:

- **API token.** The server makes a fresh random token on every start and writes it to `data/api-token` (mode 600, next to `state.json`) once it holds its port; it is never printed or put in a URL. The CLI and MCP server read it from there and send it as the `x-devhud-token` header on every request. Anything without a valid token or session gets `401 { "error": "missing or invalid devhud token; ..." }`.
- **Browser session.** The dashboard never sees the token. `devhud open` (holding the token) asks `POST /api/login-code` for a one-time 60-second code and opens the page with it; the page trades the code at `POST /api/session` for a session, keeps it in localStorage (scoped to this port, unlike a cookie) and sends it as the `x-devhud-session` header. `GET /api/events` also accepts `?session=` because EventSource cannot set headers; the request log drops query strings. A code claimed a second time within five minutes revokes the session its first claim produced. At most 32 sessions are kept; the oldest is dropped.
- **`POST /api/write` is token-only.** The SPA has no write UI, so a session on that route is `401` even though the same session reads and acks.

### GET /api/probe

Unauthenticated. `?nonce=<16 to 64 url-safe chars>` returns `{ "proof": "<base64url HMAC-SHA256(token, nonce)>" }`, `400` for a bad nonce. The CLI and MCP use it to check that the listener on the configured port is this server before they send the token anywhere: they also require `data/server.pid` to name a live pid and this port. The proof reveals nothing usable to a caller who does not already hold the token.

### POST /api/login-code

Token header only (a session is `401`). Returns `{ "code": "<one-time code>" }`, valid for 60 seconds.

### POST /api/session

Body `{ "code": "<code>" }`, `Content-Type: application/json`. Returns `{ "session": "<session>" }`, `401` for an unknown, expired or already-claimed code.

There are two other ways to reach the same board: `server/cli.ts` (a plain-TS CLI, see the README's CLI section) and `mcp/` (a stdio MCP server for Claude sessions, see the README's Claude integration section). Both use the same dual-transport rule as this API: proxy through a running server when one's up, otherwise operate directly on `data/state.json` via the same server modules this API uses, so behavior is identical across all three.

## GET /api/data

Returns the last computed snapshot from memory. Does not touch Jira or GitHub; it's a cheap read of whatever `/api/refresh` last produced.

If the server has never run a refresh (fresh `data/state.json`, no snapshot yet), it returns a placeholder shape instead of `null`:

```json
{
  "updatedAt": null,
  "errors": { "jira": null, "github": null },
  "groups": [], "unlinkedPrs": [],
  "doneCards": [], "doneTotal": 0, "newlyDone": [], "recentActivity": [],
  "prLog": [], "filed": []
}
```

This placeholder carries every top-level key a real snapshot has (empty arrays/zeros in place of real data), so callers — the web client, the CLI's direct-mode `status` — never have to special-case true first boot before any refresh has ever run.

## GET /api/events

Server-Sent Events stream of snapshots. On connect the server immediately sends the current snapshot (same shape and placeholder rules as `GET /api/data`), then pushes a new event after every refresh — the server's own scheduled refresh loop (see `refreshIntervalSeconds` in the README), a manual `POST /api/refresh`, or a successful write — and after every `POST /api/action` mutation. Each event is one `data:` line holding the full snapshot JSON.

A refresh whose content is identical to the last broadcast (only `updatedAt` moved) is not re-sent in full; instead the stream carries a named `tick` event whose data is `{ "updatedAt": "..." }`, so clients can keep their "last checked" display current without re-rendering an unchanged board.

Slow consumers are disconnected rather than buffered. If a stream stops reading (e.g. a suspended laptop tab whose socket buffer is full) and more than 4 MB of unsent events have queued for it by the time the next event is due, the server closes the stream instead of queueing more. Brief stalls under that bound are buffered and delivered normally. Clients should reconnect, as `EventSource` does by itself and the web UI does with backoff. Nothing is lost: every new connection starts with the current snapshot.

This is what makes the web UI live: the client holds one `EventSource` open instead of polling, so every open tab re-renders within one server tick of anything changing, and background-tab timer throttling doesn't matter.

## POST /api/refresh

Fetches fresh data from Jira and GitHub (or generates canned data in demo mode, see Demo Mode below), rebuilds the snapshot, persists state to disk, and returns the new snapshot. The server's own scheduled loop runs this same pipeline on an interval, and `POST /api/write` also reaches Jira; this is just the only way to *request* a fetch.

No request body. Response is the full payload described in Payload Shape.

## POST /api/action

Acknowledges one card, or one Needs Attention entry on it. Body is JSON:

```json
{ "type": "ack", "key": "PROJ-123" }
```

`ack` is the only action type. The `move` and `unpin` actions (manual pins to a bucket) went away with the buckets in #171 and now get the unknown-type `400`.

### `type: "ack"`

Acknowledges a card's attention flags:

- Clears `item.attention` and `item.newComments` on the in-memory snapshot. The card stays in its status group: grouping is the Jira status alone.
- Resets the "seen" horizon (`cardState.lastSeenPr` and `lastSeenJira`) to the *data horizon*, not wall-clock time: the last snapshot's `dataAsOf`, the time its data was read (taken before the first fetch, and held at an earlier read when a source fell back to cached data). Not `updatedAt`, which is stamped after every fetch finishes: a comment that landed during the refresh would sit before it, be missing from the snapshot, and be silently treated as seen. Snapshots persisted before `dataAsOf` existed fall back to `updatedAt`.

With an optional `reason` (one of the reasons below), the ack dismisses just that one Needs Attention entry: `{ "type": "ack", "key": "PROJ-123", "reason": "new_pr_comments" }`. `new_pr_comments` advances only `lastSeenPr`, `new_jira_comments` only `lastSeenJira`, and any other reason is recorded in `cardState.acks` against the event behind it (`item.events[reason]`: its id, and its time or else the data horizon): hidden while that event is current, raised again by a newer one (another failing push, a new review, another status change), and not by an older one the fingerprint falls back to. A whole-card ack does the same for every visible reason. The card's other attention reasons and its other source's comments are untouched. An unknown reason is a `400`.

`reason: "review_requested"` takes a PR ref instead of a Jira key (`{ "type": "ack", "key": "acme/api#12", "reason": "review_requested" }`, `400` if it is not `owner/repo#n`). It records `state.prs[key].dismissedAt` = the PR's `updatedAt`, and the request stays out of Needs Attention until the PR's `updatedAt` moves past that (a push, comment or re-request). Dismissals are pruned to the PRs still requesting review on each clean fetch.

Every action rebuilds `needsAttention` from the edited snapshot before it is saved and broadcast.

### Required fields

`key` is required (a Jira issue key, or a PR ref for the PR-only acks above). `type` must be `"ack"`.

### 400 cases

- Body is not valid JSON: `{ "error": "invalid JSON body" }`.
- `type` is anything other than `"ack"`: `{ "error": "unknown action type" }`.
- `reason` is not a Needs Attention reason: `{ "error": "reason must be one of ..." }`.

An action against an unknown `key` (a card not on the board, or never seen before) does not 400. `cardState` is created lazily and the horizon fields are still written to `data/state.json`, but there's no matching snapshot item to clear, so the action is a no-op on the visible board. This is intentional: it makes acking a card that just left the board (e.g. Jira marked it Done and it moved to `doneCards` between page load and the click) harmless instead of an error.

On success the action responds `{ "ok": true, "jiraStatus": string | null }`, where `jiraStatus` is the card's current Jira status, or `null` if it isn't on the current board (see the unknown-`key` case above), and persists `data/state.json` before returning.

## POST /api/write

The only endpoint that mutates Jira; nothing in devhud writes to GitHub (the other write paths are the opt-in `autoTransitionMerged` and `autoTransitionStarted` ticks, which also only write to Jira; see Config notes below). Off by default: gated by `writeEnabled` in `config.json` (see server/writeback.ts's `checkWriteGate`). Body is JSON, and `transition` is the only type:

```json
{ "type": "transition", "key": "PROJ-123", "status": "In Review" }
```

It fetches the card's available Jira transitions and posts the one whose destination status (`to.name`) matches `status`, case-insensitively. Errors if no transition to that status is available, listing the available destination status names. Any other `type` (including the `comment` and `pr_comment` types older versions accepted) is a `400`, `{ "error": "unknown write type \"comment\"" }`.

Gate semantics:

- `writeEnabled: false` (the default) outside demo mode: `403`, `{ "error": "write-back disabled; set writeEnabled: true in config.json" }`. Nothing is written, nothing is refreshed.
- Demo mode: **always** refuses, regardless of `writeEnabled` — there's nothing real to write to. Unlike the case above this is `200`, not `403`: `{ "ok": true, "demo": true, "message": "demo mode: write-back is a no-op (nothing real to write to)" }`. It's a stub success, not an error, because nothing is misconfigured.
- Unknown `type`, a non-string `key` or `status`, or a missing `key` or `status`: `400`.
- A target outside the dashboard's own scope: `403`. `key` must start with the configured `jira.projectKey` (`{ "error": "key \"OTHER-1\" is outside the configured project PROJ" }`). This is a *scope* check, distinct from the syntax check below: the well-formed key `OTHER-1` passes validation and still fails here. It exists because the MCP surface hands the write tool to a model reading third-party Jira/GitHub text, so "well-formed" is not the same question as "a resource this dashboard manages".
- A malformed `key` (not `ABC-123` shaped): `400`.
- The underlying Jira call failing (bad key, no matching transition, network error): `502`, with the upstream error message.
- The config re-read itself failing (file deleted or unreadable mid-edit): `403`, refusing the write rather than falling back to an in-memory config — see the fail-closed note above.

On a real success (`writeEnabled: true`, not demo, the write succeeded), the server immediately runs the same refresh pipeline `/api/refresh` uses (so the board reflects the change without waiting for the next poll), persists `data/state.json`, and responds `{ "ok": true, ...writeSpecificFields }` — e.g. `{ "ok": true, "transitionedTo": "In Review" }` for a transition.

If the write succeeded but saving local state afterwards failed, the response is still `200`, with `saveBlockedError` set: the Jira transition already happened, so retrying would write it again. The board snapshot in memory is current; it is what fails to persist.

The CLI (`devhud transition`) and the MCP write tool (`transition_card`) both go through this same endpoint when a server is running, and through the same `performWrite()` function directly on disk when one isn't, so gate semantics and the post-write refresh can't drift between the three surfaces.

### Config notes

Keys in `config.json` that change what is written to Jira, all re-read from disk on every write (fail closed if the read fails):

- `writeEnabled` (default `false`): the master gate described above. Nothing writes while it is `false`.
- `demo` (default `false`): when `true`, every write is a stub success and nothing is written, regardless of `writeEnabled`.
- `autoTransitionMerged` (default `false`): opt-in automatic transitions. After each scheduled refresh tick (the server's own loop, not `POST /api/refresh`), `autoTransitionMergedCards()` in `server/writeback.ts` moves cards flagged `merged_not_in_test` to `jira.statuses.inTest`. It does not go through this endpoint: it calls the Jira transition directly so the write doesn't trigger a second refresh. It shares this endpoint's gates. It does nothing unless `writeEnabled` is `true`, refuses in demo mode, and only touches keys inside `jira.projectKey`. It also skips cards whose `merged_not_in_test` reason is acked. Further guards:
  - It skips the batch when the refresh's data is degraded (`errors.jira` or `errors.github` set).
  - It only moves a card out of a review or in-progress status (`jira.statuses.inProgress`, default "In Progress", or the review status), never out of To Do or a status past In Test.
  - Immediately before each transition it re-reads the issue's live status (`GET /rest/api/3/issue/{key}?fields=status`). It proceeds only if that status is still pre-test and is the same status the snapshot saw (case-insensitive). Otherwise it skips the card without transitioning and records the skip in `state.autoTransitioned` (`{ ok: false, skipped: true, error: "status changed: X -> Y" }`) so it is not re-checked every tick. If the status GET fails, nothing is transitioned or recorded, and the card is re-checked next tick.
  - It fires at most once per merged PR. Failures are remembered rather than retried every tick.
  - It never re-flags a card that QA sent back after the card had reached In Test.
  - Readiness (`autoTransition` config): the same live GET also reads `fixVersions`, `labels` and `description`. A card with the `autoTransition.multiPrLabel` label is not moved (`merged_multi_pr`). A card with no Fix Version gets one from `autoTransition.fixVersionByBaseBranch` (`PUT /rest/api/3/issue/{key}` with `{"update":{"fixVersions":[{"add":{"name":...}}]}}`), and a description with no QA instructions block gets one appended (`PUT` with the existing ADF plus a `rule` and the block). If a value cannot be built nothing is written; if a write fails the rest is not attempted. Both record `{ ok: false, error, retryKey, wrote? }` (`auto_transition_blocked`), retried only once the card's readiness inputs hash to a different `retryKey`; a failed write (`writeFailed`) folds the UTC day into the key, so it retries at most once a day. Fix Version mapping: exact branch key, else the longest matching `prefix*` key (`*` is a fallback). The QA block is capped at 10,000 characters and at `30,000 - existing description length`; with no room for even the heading and link it blocks (`description too long to append QA instructions`).
  - After the transition it reads the status back (`fields` only, no changelog). Success is recorded as `{ ok: true, from, to, pr, wrote? }` (`auto_transitioned` while the card is In Test); any other read-back is `{ ok: false, error, from, to, pr }`, not retried. A failed read-back GET records `{ ok: false, readBackPending: true, from, pr }` (`at` is stamped before the POST), read once more with the changelog on the next tick and then settled: success if the board has seen the card In Test since, or the status or a changelog entry from 5 minutes before `at` onwards is In Test.

  Per-card failures are logged and the batch continues. It never comments and never writes to GitHub.
- `autoTransitionStarted` (default `false`; anything but a boolean fails config load): opt-in move to In Progress when work starts (#176). After the same tick, `autoTransitionStartedCards()` moves a card to the first `jira.statuses.inProgress` name (default "In Progress"), with the same gates (`writeEnabled`, demo refused, `jira.projectKey` scope, fresh config read, batch skipped on degraded data) and the same direct transition call. `index.ts` runs both rules through `autoTransitionCards()`.
  - Eligible: a card in a To Do-category status (`isTodo`: status category `new`, or `jira.statuses.todo` by name), not Blocked, Done or Canceled, assigned to the user, with no `state.autoTransitioned["KEY@start"]` entry.
  - Started: the linked PR (`server/link.ts`) is open, draft or not; else, for a card with no linked PR at all (a merged or closed PR's leftover branch never counts), a branch in a configured repo names the key (`mentions` in `server/link.ts`: case-insensitive, not preceded by a letter, digit or dash, not followed by a digit) and its head commit's `committedDate` is within `CARD_STATE_RETENTION_DAYS` (90, the window `merged_not_in_test` uses for a merge; undated heads never count). Branches come from `repository { refs(refPrefix: "refs/heads/", query: <jira.projectKey>, first: 100, after: <cursor>, orderBy: ALPHABETICAL ASC) { pageInfo, nodes { name, target { committedDate } } } }` (`fetchBranches` in `server/github.ts`; GitHub's `TAG_COMMIT_DATE` order does not order branches), paged up to 5 pages (500 names) per repo per tick, with one warning per repo when the cap cuts it short. Sent only when some eligible card has no PR. A repo's failure (no identity, GitHub error) is logged and that repo is skipped this tick. Commits with no branch or PR naming the key are not a trigger.
  - Live re-check (`GET /rest/api/3/issue/{key}?fields=status,fixVersions,labels,description,assignee` plus its changelog): a card no longer eligible, no longer assigned to `jira.accountId` (`assignee changed: <id | unassigned>`), or whose changelog has an earlier move to an in-progress, review, In Test or Done status by name, is recorded `{ ok: false, skipped: true, error }` and never moved. The changelog read is the newest 100 histories, so an older move is not seen. A failed GET, or an answer with an empty status or no `assignee` field, records nothing and is retried next tick.
  - Then the transition, read back exactly like the In Test rule against `inProgress`: `{ ok: true, from, to, pr | branch }`, `{ ok: false, error, from, to?, pr | branch }`, or `readBackPending`, settled next tick. `branch` is `"owner/repo:branch-name"`. Once per card, success or failure.
  - Success is a trail event (`item.trail`, "devhud moved to In Progress"), never a Needs Attention entry. A failure raises `auto_start_blocked` [6] while the card stays where it left it (its read-back status, else a To Do status), shown only while the flag is on.

## Payload shape

The full snapshot returned by `/api/refresh` and (once populated) `/api/data`:

```
{
  updatedAt: string | null,        // ISO timestamp of this snapshot (null only in the first-boot placeholder)
  dataAsOf?: string | null,        // when its data was read; the ack horizon (see type: "ack")
  errors: { jira: string | null, github: string | null },
  groups: { status: string, items: Item[] }[],  // one per Jira status, in jira.statusOrder order (see below)
  needsAttention: QueueEntry[],     // the ranked Needs Attention list, see below (its pre-#172 alias `queue` was removed in 0.3.0)
  reviewRequests: ReviewRequest[],  // open PRs in your repos requesting your review (incl. dismissed ones)
  unlinkedPrs: UnlinkedPr[],
  doneCards: DoneCard[],           // lifetime ledger of cards Jira has marked Done, newest first — drives the /done page
  doneTotal: number,               // doneCards.length (the lifetime ledger's size) — the "Done" counter
  newlyDone: string[],             // cards that reached Done on this refresh — drives confetti
  recentActivity: ActivityEntry[], // merged/closed/comment activity in the last 7 days
  prLog: PrLogEntry[],
  filed: FiledCard[]               // cards this user reported, newest first — drives the /filed page
}
```

`groups` holds every in-flight card (To Do and Blocked included; Done and Canceled are not), one group per distinct Jira status. Statuses that differ only in case or surrounding whitespace share a group, labelled with the matching `jira.statusOrder` entry, or else the first card's trimmed spelling. Cards with an empty status go in a last group labelled `(no status)`. Groups are ordered by `jira.statusOrder` (default New, To Do, Assigned, In Progress, Code Review, In Review, In Test, Blocked, Need Info), with unlisted statuses after them alphabetically. This replaced the `buckets`/`todo`/`blocked` fields in #171; a `state.json` written before that has its groups rebuilt from the old bucket items on load.

### Item (board card)

```
{
  key: string,                     // Jira issue key, e.g. "PROJ-123"
  summary: string,
  jiraStatus: string,               // raw Jira status name
  jiraUrl: string,
  fixVersions: string[],            // Jira Fix Version names; empty array = none set (flagged in the detail view)
  attention: string[],              // visible Needs Attention reasons, e.g. 'ci_failing', 'qa_rejected', 'new_pr_comments';
                                    // the card is highlighted in its group
  events?: { [reason]: { id: string, at: string | null, actor: string | null } },
                                    // the event behind each visible reason: id is the ack fingerprint, actor/at say
                                    // who and when (null when unknown)
  flags?: ('missing_qa_instructions' | 'missing_fix_version')[],  // quiet In Test hand-off pills, never an entry
  trail?: { kind: string, text: string, actor: string | null, at: string }[],
                                    // recent events, newest first, at most 5 (see below); context only
  newComments: Comment[],           // comments newer than the seen horizon, from others (not self)
  comments: Comment[],              // comment history, last 10 per source, merged newest first
  pr: PrRef | null,
  createdAt: string | null,         // Jira card created (null if Jira's timestamp was unparseable)
  updatedAt: string | null,         // Jira card updated (same)
  daysSinceActivity: number | null  // days since max(card.updatedAt, pr.updatedAt)
}
```

`newComments` and `comments` are deliberately separate, not one filtered from the other:

- `newComments` is seen-horizon-filtered (only comments after `cardState.lastSeenPr`/`lastSeenJira`, excluding the card owner's own comments) and drives the `attention` flags and the Detail panel's "New Jira Comments" / "New GitHub Comments" sections.
- `comments` is the last-10-per-source comment history (up to 20 total, merged newest first) regardless of seen status, for the Detail panel's per-source activity disclosures, so you can read context even after acking.

`trail` (#174) is the card's recent events, newest first, capped at 5, for the quiet line under each card ("Kevin approved, 2h ago") and the Detail panel's Recent events. `text` reads on its own; `actor` is who did it, `null` when unknown or when it was you. `kind` is one of `review` (each human reviewer's latest approval or change request), `pr_opened`, `pr_merged`, `pr_closed`, `ci` (the open PR's head passed or failed), `pr_comment` / `jira_comment` (the newest comment per other person; bots, Jira automation and `ignoreAuthors` are left out, and what a reviewer said up to their latest verdict is not repeated as a comment), `status` (the latest Jira status move, "You moved to In Test" when it was you) and `auto_transition` (devhud's own move, from the auto-transition ledger). An event with no usable time is skipped; equal times sort by kind, then text. The trail adds nothing to Needs Attention: an event can be in both. Optional because older snapshots lack it.

`Comment`:

```
{ source: 'github' | 'jira', author: string, body: string, createdAt: string | null }
```

`body` is truncated to 300 characters at the source (`refresh.ts`/`classify.ts`), not on the client.

`PrRef` (a trimmed view of the linked PR, `null` if the card has no linked PR):

```
{ repo: string, number: number, url: string, branch: string, state: 'open' | 'merged' | 'closed', ciStatus: 'passing' | 'failing' | 'pending' | 'unknown', reviewState: 'review_required' | 'changes_requested' | 'approved' | 'none', ciNewFailures?: string[], ciBasePending?: boolean, isDraft?: boolean }
```

`ciNewFailures` is present only while `ciStatus` is `'failing'`: the failed checks that are not also failing on the PR's base branch. `[]` means every failure is pre-existing on the base, so the card gets no `ci_failing` reason; absent means the comparison was not possible and the card is flagged as before, unless `ciBasePending` is `true`: the base branch's CI is still running, so the verdict is unknown and the card is not flagged (refresh carries over the previous verdict for the same PR when it has one). The board shows such a PR as "CI red, base running".

`isDraft` is `true` for a GitHub draft PR. The board's PR badge reads "Draft" for one, and a draft never raises `ready_to_merge`.

### QueueEntry (Needs Attention)

Built by `server/queue.ts` from its `ATTENTION_SOURCES` (each an `AttentionSource`: in-flight cards, card-less PRs, review requests): one entry per (card or PR, reason). A new source is one more `AttentionSource`; the UI renders any entry from its fields, opening `cardKey` when set and `url` otherwise. The type keeps its old name. The rules live in `server/reasons.ts`; docs/ARCHITECTURE.md has the conditions.

```
{
  id: string,            // "<key>:<reason>"
  source?: string,       // the AttentionSource that built it: 'jira' (cards) or 'github' (card-less PRs, review requests)
  cardKey?: string | null, // the board card it opens, null when it has none (#178); absent in older snapshots
  actor?: string | null, // who caused it (reviewer, commenter, mover), when known
  kind: 'card' | 'pr',   // 'pr': key is a PR ref "owner/repo#n" with no card (review requests)
  key: string, summary: string,
  reason: 'changes_requested' | 'qa_rejected' | 'ci_failing' | 'review_requested' | 'new_pr_comments'
        | 'new_jira_comments' | 'ready_to_merge' | 'status_changed' | 'auto_transition_blocked'
        | 'auto_start_blocked' | 'merged_multi_pr' | 'merged_not_in_test' | 'auto_transitioned',
  priority: number,      // rank 1-7: 1 changes requested / QA rejected, 2 CI failing, 3 comments and review
                         // requests, 4 ready to merge, 5 status changed by someone else, 6 auto-transition
                         // decisions, 7 FYI
  title: string,         // e.g. "2 new PR comments from amy, bob"
  detail: string | null, // the failing checks, or the newest unread comment
  url: string,           // the PR or the Jira card to act on
  at: string | null,     // how long it has waited: oldest unread comment, else the card's last update
  eventId?: string       // the event behind it (item.events[reason].id); the web UI notifies on a new entry or a new eventId
}
```

Sorted by priority, then `at` ascending (longest waiting first, missing timestamps last), then reason order (the order of the union above), then key. Before #173 priority was 1 to 3 and `missing_qa_instructions`/`missing_fix_version` were entries; they are now `item.flags`.

### ReviewRequest

`{ id: "owner/repo#n", repo, number, url, title, author, requestedAt: string | null, updatedAt, dismissed: boolean }`. Fetched by `fetchReviewRequests` (one GitHub search per configured identity: open, non-draft PRs in your repos with `review-requested:<you>`, which includes team requests). `requestedAt` is the latest review-request event. A request leaves the list once you submit the review. On a failed fetch the previous list is kept.

### UnlinkedPr

```
{ repo: string, number: number, url: string, title: string, state: string,
  attention?: string[], events?: Item['events'], newComments?: NewComment[], pr?: PrRef, updatedAt?: string | null }
```

`attention`/`newComments` are the PR's own reasons (`ci_failing`, `changes_requested`, `new_pr_comments`, `ready_to_merge`, computed by the same `prAttention` cards use) after acks, with `events` as on an Item; they feed Needs Attention as `kind: "pr"` entries keyed `owner/repo#n`. Open card-less PRs are enriched (comments, reviews) like linked ones, with the same unchanged-`updatedAt` reuse. Their seen horizon and acks live in `state.ownPrs`; ack one with the PR ref and the reason, same semantics as a card. Optional because older snapshots lack them.

Open PRs that couldn't be matched to any tracked Jira card by branch name, PR title, PR body (containing a `/browse/KEY` link), or card description (containing the PR URL). Only `state === 'open'` unlinked PRs are surfaced; unlinked merged/closed PRs are silently dropped from this list (they still land in `prLog`).

### DoneCard

```
{ key: string, summary: string, jiraStatus: string, jiraUrl: string, pr: PrRef | null, doneAt: string | null }
```

Cards Jira has marked complete — status category `done`, excluding Canceled. Drives the `/done` page and the header's Done counter. The list is a lifetime ledger (`state.doneLedger`), not one fetch: see doneTotal below. `doneAt` is the card's last-updated time (when it reached Done); `pr` is the linked PR, if any, as supporting context. Completion follows the **Jira card's Done state**, not a PR merge — a merged-but-not-Done card stays on the active board with its merged PR shown as context.

There is no Merged or Closed page/counter/field. A merged PR surfaces only on its active card (the board's "Merged" pill and the detail panel's "PR merged" chip) and, for merges/closes in the last 7 days, in `recentActivity`.

### filed

```ts
{ key: string, summary: string, jiraStatus: string, jiraUrl: string, createdAt: string | null }
```

Every card whose Jira **reporter** is the configured `accountId`, site-wide (not limited to `projectKey`) and in any status, ordered by `created` descending. A second JQL query per refresh, incremental: it fetches only recently updated cards and merges them into the previous list. A full refetch runs every 24 hours (and immediately when `jira.accountId` or `jira.baseUrl` changes), which drops deleted or moved cards. If the query fails, the previous list is kept (or emptied after an account/site change) and the failure is appended to `errors.jira`. Drives the "Filed by me" stat card and the `/filed` page.

### doneTotal / newlyDone

`doneTotal` is `doneCards.length`, so the header counter always matches the `/done` list it labels. Both come from `state.doneLedger`, a lifetime ledger of Done cards, so the count is all-time and does not shrink as cards age. Done cards are fetched incrementally against a watermark: `doneWatermark()` in `jira.ts` takes the newest `doneAt` in the ledger minus one day (date-only, since Jira evaluates a bare date in the user's timezone), and the board's JQL fetches Done cards only from that date on. Each refresh merges what it fetched into the ledger by key (this refresh's row wins) and evicts any card the fetch now shows as not Done, such as one reopened in Jira. An empty ledger, on first run or with a pre-ledger `state.json`, means no lower bound: the first fetch seeds it with every Done card assigned to you.

`newlyDone` is the list of Jira keys that reached Done on *this* refresh only, empty on every refresh after the first celebration. Drives the completion confetti/toast in the UI.

### recentActivity

Flat list across three types, all within the last 7 days, newest first:

```
{ type: 'merged' | 'closed' | 'comment', label: string, url: string, date: string }
```

- `merged`: PRs with `mergedAt` in the last 7 days.
- `closed`: closed-unmerged PRs (`state === 'closed'`, no `mergedAt`) with `updatedAt` in the last 7 days, derived straight from the fetched PRs.
- `comment`: derived from each board item's `newComments` (not a separate scan): any unseen comment newer than 7 days, `label` is `"{key}: comment from {author}"`, `url` points at the PR if the comment is from GitHub, otherwise the Jira card.

### prLog (PR lifecycle log)

```
{ id: string, repo: string, openedAt: string | null, mergedAt: string | null, closedAt: string | null }
```

One entry per PR ever fetched, keyed by `org/repo#number` (`id`). Upserted (not appended) on every refresh, real or demo, from the live fetched PR list: `openedAt` from `createdAt`, `mergedAt` as-is, `closedAt` only when `state === 'closed'` and there's no `mergedAt` (a merged PR never carries `closedAt`). Entries are never deleted, so this is a full history, not just what's currently open. Powers the Monthly Activity line chart (Opened/Merged/Closed series) and the Top Repos stacked bar chart in the web UI. States created before this field existed get a synthesized entry per legacy `celebrated` merge (`openedAt`/`closedAt` unknown, only `mergedAt` recoverable).

`state.doneCelebrated` has the same append-only, unbounded character as `prLog` below: one `{ id, at }` entry per card that has ever reached Done, never pruned. It's much smaller per entry and isn't part of the payload, but it does grow every `state.json` write forever.

**Known limitation: `prLog` is append-only and unbounded.** There is no eviction, no age-based pruning, and no cap on entry count — every PR the account has ever had fetched into it (across every repo in `github.repos`, for as long as `data/state.json` has existed) stays in `prLog` forever, growing `state.json` and the `/api/data`/`/api/refresh` payload size a little more with each newly-seen PR. For a single-user personal tool at realistic PR volumes this is a non-issue in practice, but it's a real limitation if this ever needs to scale to a high-volume repo or run unattended for years.

## Error semantics

`errors.jira` and `errors.github` are independent, both null on a clean refresh. A refresh never blanks the board on a source failure:

- If Jira fetch throws, `errors.jira` is set to the error message and `cards` falls back to `state.lastCards` (the last successful fetch), so the board keeps showing what it had.
- If the GitHub PR list fetch fails per-repo (one bad repo shouldn't blank the others), that repo's error is appended into `errors.github`, and that repo's PRs are spliced back in from `state.lastPrs`.
- If enriching an individual linked PR (comments/CI/review detail) rejects, `errors.github` gets the failure message appended, and that one PR falls back to its `state.lastPrs` counterpart (matched by repo + number) rather than losing its CI/review/comment data.
- If the whole GitHub fetch step throws unexpectedly, `errors.github` is set and `prs` falls back to `state.lastPrs` wholesale.
- Rate limiting is retried inside `gh()` first (see `github.ts`). Whatever still reaches `errors.github` as a rate-limit failure — from any of the paths above — is replaced by the single line `GitHub throttled this refresh (rate limit) — showing last known data.`, since the fallbacks above have already kept the board usable; any non-throttle failure in the same refresh keeps its own message alongside it (#69).

`errors` on the payload always reflects the current refresh's outcome (not accumulated across refreshes); a clean refresh after a failed one resets both back to `null`.

## Request guards and status codes

Guards that apply across routes, rather than to one endpoint. A client written only against the per-endpoint sections above will otherwise meet these as surprises.

| Code | When | Body |
| --- | --- | --- |
| `403` | **Every** `/api/*` route, reads included: the `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` (the port the connection actually landed on). | `{ "error": "invalid Host header" }` |
| `415` | `POST /api/refresh`, `/api/action`, `/api/write`: `Content-Type` is not `application/json`. | `{ "error": "Content-Type must be application/json" }` |
| `401` | **Every** `/api/*` route except `GET /api/probe`: no valid `x-devhud-token` or `x-devhud-session` header (see Authentication). `POST /api/write` and `POST /api/login-code` take the token only. | `{ "error": "missing or invalid devhud token; ..." }` |
| `413` | `POST /api/action`, `/api/write`: request body exceeded the 1 MB cap. | `{ "error": "body too large" }` |
| `400` | `POST /api/action`, `/api/write`, `/api/session`: body is not parseable JSON, or parses to something other than an object (`null`, an array, a scalar). | `{ "error": "invalid JSON body" }` |
| `503` | `GET /api/events`: 32 event streams are already open. | `{ "error": "too many event streams" }` |
| `500` | Any unhandled error. The real error (which can carry filesystem paths) is logged server-side only. | `{ "error": "internal error" }` |

The `Host` check is DNS-rebinding protection, and it covers reads for a reason: binding to `127.0.0.1` does not defend against rebinding on its own, and a read-only endpoint is exactly what a rebinding attack targets (confidentiality, not mutation). The `Content-Type` requirement is the CSRF gate — none of the CORS-safelisted content types qualify as JSON, so a cross-origin caller needs a preflight, and this server never sends `Access-Control-Allow-Origin`.

Static responses (not `/api/*`) additionally carry `X-Content-Type-Options: nosniff` and a `Content-Security-Policy` restricting scripts, styles, images, and connections to `'self'` with `frame-ancestors 'none'`. The policy allows `'unsafe-inline'` (required by the pre-paint theme script and inline style attributes), so it buys exfiltration resistance and framing protection rather than inline-injection protection; Preact's text escaping remains the primary XSS defense.

## Static serving and SPA fallback

Any request not starting with `/api/` is treated as a static file request against `webDist` (the built `web/dist` directory):

- Path traversal is blocked: the resolved path must stay within `webDist`, otherwise the server responds `403`.
- If the resolved path is a real file, it's served with a `content-type` derived from its extension (`.html`, `.js`, `.css`, `.svg`, `.woff2`, `.png`, `.json`; anything else falls back to `application/octet-stream`).
- If the path doesn't resolve to a file (a client-side route like `/done`, or any unknown path), the server falls back to serving `index.html` so the SPA router (`preact-iso`, reading `window.location` client-side) can render its own not-found or route view.

`/api/*` paths that don't match `GET /api/data`, `GET /api/events`, `POST /api/refresh`, `POST /api/action`, `POST /api/write`, `GET /api/probe`, `POST /api/login-code` or `POST /api/session` (wrong method or unknown path) return `404` with `{ "error": "not found" }` instead of falling through to the SPA.

## Single-instance behavior

The server binds `127.0.0.1:<port>` (loopback only, not reachable from other hosts on the network) via `http.Server#listen`. If another instance is already bound to that port, `listen` fails with `EADDRINUSE`; the server logs `already running on port <port>` and exits with code 1, rather than probing a pid file (a pid file can false-negative after a crash, or false-positive if the pid was reused by an unrelated process). On successful bind, a `data/server.pid` file is written with `{ pid, port, startedAt }` (not used for the instance check itself, but the CLI and MCP require it before they trust the port, see `GET /api/probe`), and removed together with `data/api-token` on `SIGINT`/`SIGTERM`.

## CLI

`server/cli.ts` exposes `init`/`attention`/`status`/`refresh`/`ack`/`transition`/`serve`/`open` over this same API surface without a browser. Its core design is dual transport: if `data/server.pid` names a live process and this port, it probes `GET /api/probe` on `127.0.0.1:<port>` with a ~500ms timeout and checks the proof against `data/api-token`; if that succeeds it drives every command through the HTTP endpoints documented above (so a running server's live in-memory state is the one read/mutated); if nothing answers, it operates directly on `data/state.json` via the same `loadState`/`saveState`/`refresh`/`applyAction` modules the server itself uses, so behavior is identical either way. That branch is chosen once per command in `server/ops.ts`, which both the CLI and the MCP server consume, and `ack` semantics in particular come from a single shared `applyAction` function (`server/actions.ts`) that both the HTTP handler and the CLI call, so the two transports can never drift. Which transport was used is always printed to stderr in human-readable mode. The deprecated `devhud todo` command and `todo_list` MCP tool (pre-#172 names of `devhud attention` and `needs_attention`) were removed in 0.3.0. See the README's CLI section for usage examples.

## Demo mode

Set `"demo": true` in `config.json`, or run with `DEVHUD_DEMO=1` in the environment. In demo mode, `/api/refresh` skips Jira and GitHub entirely and imports canned data from `server/demo.ts` (`demoCards`/`demoPrs`), shaped to match what `jira.ts`'s `mapIssue` and `github.ts`'s `mapPr` (post-enrichment) would produce. That canned data runs through the same `buildSnapshot` pipeline as real data (classification, linking, `prLog` upsert, everything), so demo mode exercises the real logic end to end with no network calls and no credentials required. `errors.jira`/`errors.github` are always `null` in demo mode.
