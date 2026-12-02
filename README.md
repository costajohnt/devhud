# devhud

A heads-up display for your in-flight work across Jira and GitHub. It watches your cards and their linked PRs and keeps a prioritized TODO list of everything that needs you: a reviewer's comment, a Jira question from QA, red CI, requested changes, an approved PR waiting to be merged, a merged PR whose card never moved. Handle one, mark it done, and the next one is on top.

Runs locally: a Node server (port 3010 by default) serves a Preact SPA, plus a CLI and an MCP server so an agent can work the same queue.

![TODO queue: ranked entries with P1/P2 priority badges, each naming the card, what happened, how long it has waited, and Open/Done buttons.](docs/images/todo.jpg)

See [docs/API.md](docs/API.md) for the full HTTP API reference and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module map, data flow, and design decisions.

![Board view: cards grouped into buckets from Needs Attention through In QA, with stat cards for each bucket plus Backlog and Done totals.](docs/images/board.jpg)

The board groups cards into buckets, with filters for status and repo and a search box above the list.

![Detail panel: a selected card showing its Jira status, CI status, review state, days since activity, and creation date.](docs/images/detail.jpg)

Clicking a card opens its detail panel with Jira status, CI/review state, and comment history.

![Charts and activity: a monthly PR activity line chart, a top-repos stacked bar chart, and a Recent Activity feed grouped by Merged, Closed, and Comments.](docs/images/charts.jpg)

Charts and the Recent Activity feed round out the board with PR lifecycle trends and a 7-day activity log.

## Features

- **TODO queue**: the top of the page. One entry per thing that needs you, across every in-flight card, ranked:
  - **P1**: CI failing on your PR (only checks not already red on the base branch), changes requested by a reviewer, or a new Jira comment on a card that is in QA (the tester is waiting on you).
  - **P2**: someone requested your review on their PR (directly or via your team), new PR comments (issue comments, inline review comments, review summaries), new Jira comments, a merged PR whose card is not in test yet.
  - **P3**: an approved PR with green CI (not pending) ready to merge, a card in test with no QA instructions or fix version.

  Your own open PRs with no Jira card get the same PR entries (CI, requested changes, comments, ready to merge), keyed by `owner/repo#n`.

  Within a priority, whatever has waited longest is first. **Open** takes you to the PR or card; **Done** dismisses that one entry and leaves the card's others. Entries also clear on their own when the underlying thing does (CI goes green, you reply on the Jira card, the PR merges, you submit the review). A dismissed review request comes back if the PR changes again. The tab title shows the count, and the 🔕 bell turns on a desktop notification for each new entry. `devhud todo` and the `todo_list` MCP tool read the same queue.
- **Live updates**: the server refreshes Jira/GitHub on its own schedule (`refreshIntervalSeconds` in `config.json`, default 120) and pushes every new snapshot to open tabs over Server-Sent Events (`GET /api/events`) — leave it on a screen and it stays current, no clicking refresh, and N open tabs still cost one API sweep. Moves and acks in one tab appear in every other tab immediately.
- **Buckets**: cards land in Needs Attention, In Progress, Self Review Needed, Waiting in Review, Mergeable, QA Ready, or In QA based on Jira status and linked PR state. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#classification-rules) for the exact rules.
- **Attention triggers**: a card surfaces in Needs Attention on CI failing, a merged PR whose card isn't yet In Test/Done, or a new Jira comment while the card is In Test — except while its PR is a draft, which routes to Self Review Needed instead until the card reaches a review status. Other triggers (new comments on cards elsewhere, missing QA instructions or fix version) show as pills on the row without moving the card.
- **Drag-and-drop**: drag a card between any bucket except Needs Attention (In Progress, Self Review Needed, Waiting in Review, Mergeable, QA Ready, In QA) to pin it there (an override), independent of what the classifier would otherwise pick. Pinned cards show a **Pinned** line in the detail panel and an **Unpin** button that hands them back to the classifier.
- **Charts**: a Monthly Activity line chart (Opened/Merged/Closed) and a Top Repos stacked bar chart (Active/Merged/Closed), built from the full PR lifecycle log.
- **Activity groups**: a Recent Activity feed grouped by Merged, Closed, and Comments over the last 7 days.
- **Demo mode**: canned data through the real pipeline, no credentials or network calls required.
- **Celebration**: confetti and a toast the first time one of your cards is observed reaching Done in Jira (a merged PR only means the code is ready for QA, so it is not celebrated).
- **Attention notifications** (opt-in): toggle the 🔕 bell in the header to get a desktop notification when a card newly enters Needs Attention. Only fires while the tab is hidden — a board you're looking at already shows the card — and never replays what was already there when the page loaded. Off until you turn it on, and the browser's permission prompt appears on that click rather than at page load.
- **Write-back** (opt-in, off by default): transition a Jira card, comment on a card, or comment on a PR via the CLI or MCP tools, and optionally move cards whose PR merged to In Test automatically (`autoTransitionMerged`). See the Write-back section below.

## Demo mode

Set `"demo": true` in `config.json` (or run with `DEVHUD_DEMO=1`) to feed canned cards and PRs through the real pipeline with no network calls. Useful for trying the UI before adding real credentials. Set it back to `false` once your tokens are in.

## Install

From npm (Node >= 22.18):

```bash
npm i -g devhud
devhud init        # asks for Jira/GitHub details, writes ~/.devhud/config.json (mode 600)
devhud serve       # http://localhost:3010
devhud todo        # the same TODO list in the terminal
claude mcp add devhud --scope user -- devhud-mcp   # optional: let Claude work the list
```

Or `npx devhud init` without installing. The rest of this section covers running from a git checkout, which is the development setup.

### Setting up from an agent

`devhud init` prompts; an agent with no one to type runs `devhud init --from-env` instead, which takes every answer from `DEVHUD_INIT_*` environment variables (tokens never go on the command line) and still looks up the Jira accountId, the project's status names and the GitHub login itself:

```bash
DEVHUD_INIT_JIRA_URL=https://yourcompany.atlassian.net \
DEVHUD_INIT_JIRA_EMAIL=you@company.com \
DEVHUD_INIT_JIRA_TOKEN="$JIRA_API_TOKEN" \
DEVHUD_INIT_JIRA_PROJECT=PROJ \
DEVHUD_INIT_GITHUB_USERNAME=you \
DEVHUD_INIT_GITHUB_ORG=yourorg \
DEVHUD_INIT_GITHUB_REPOS=web,api \
devhud init --from-env
```

`DEVHUD_INIT_GITHUB_TOKEN` is optional: left out, the config keeps an empty token and devhud reads `GITHUB_TOKEN` at runtime. `DEVHUD_INIT_GITHUB_USERNAME` and `DEVHUD_INIT_GITHUB_ORG` can be dropped when a GitHub token (either variable) is set: they default to its login. `DEVHUD_INIT_JIRA_ACCOUNT_ID` is only needed when Jira rejects the credentials, so being asked for it means the Jira email or token is wrong. A missing required variable exits 1 naming it, and nothing is written. Then:

```bash
devhud refresh --json   # fetches once; errors name the failing source
devhud todo --json      # the prioritized queue, one entry per thing waiting on you
devhud serve            # optional: dashboard + background refresh on :3010
```

`refresh` exits 0 even when Jira or GitHub fails (the board falls back to the last good data), so check the `errors` object in its JSON output.

Write-back stays off (`writeEnabled: false`) until a person turns it on, and MCP write tools additionally need `mcpWriteEnabled: true` (see Write-back).

## Setup

**Where files live:** from a git checkout, `config.json` sits at the repo root and state in `data/`, as below. An installed package (`npm i -g devhud`, or `npx devhud init`) can't write next to its code, so it uses `~/.devhud/config.json` and `~/.devhud/data/`; run `devhud init` to create the config there. `DEVHUD_HOME=/some/dir` overrides both. `npm run pack:check` builds the package, installs the tarball into a scratch prefix and runs the installed `devhud` and `devhud-mcp` end to end.

Requires **Node ≥ 22.18** — the whole repo runs TypeScript directly via Node's native type stripping; older Node fails at startup with `ERR_UNKNOWN_FILE_EXTENSION`.

### 1. Configure

Quickest: after installing (step 2), run `node server/cli.ts init`. It asks for your Jira site, email and API token, project key, GitHub token and repos; looks up your Jira accountId, your project's status names and your GitHub login itself; guesses the status mapping; and writes `config.json` with mode 600. Tokens are not echoed. It refuses to overwrite an existing config unless you pass `--force`.

Or by hand: copy `config.example.json` to `config.json` and fill in, then `chmod 600 config.json` — it holds long-lived Jira/GitHub credentials, and the default umask leaves it readable by every other account on the machine (`loadConfig` warns at startup if you skip this).

- **Jira**: `baseUrl` must be an `https://` URL (every request carries your API token as Basic auth); `http://` is accepted only for `localhost`/`127.0.0.1`/`[::1]`, e.g. a Data Center instance over an SSH tunnel. Get your API token at https://id.atlassian.com/manage-profile/security/api-tokens. Get your accountId by visiting `https://<baseUrl>/rest/api/3/myself` (e.g., `https://mysite.atlassian.net/rest/api/3/myself`) while logged in, then copy the `accountId` field, or ask a Claude session with the Atlassian MCP to look it up.
- **GitHub**: Create a token with `repo` read scope. Falls back to `GITHUB_TOKEN` env var if not provided in config. An empty token is not checked at load: every GitHub call then fails with a 401 banner, so when you leave `github.token` blank make sure `GITHUB_TOKEN` reaches the server (under launchd it only does through `EnvironmentVariables`, see below).
- **Jira statuses**: `jira.statuses` maps your workflow's status names onto the board's stages (`todo`, `inProgress`, `review`, `inTest`, `done`, `blocked`, `canceled`). Each takes one name or a list, e.g. `"review": ["Code Review", "PR Review"]`; matching ignores case. For `inTest`, the first name in a list is what `autoTransitionMerged` moves cards to. Anything you leave out keeps the defaults shown in `config.example.json`.
- **autoTransition** (optional, used only with `autoTransitionMerged`): what a card needs before it is moved to In Test. `multiPrLabel` (default `"multi-pr"`) is a Jira label, matched ignoring case, that marks a card needing more than one PR. `fixVersionByBaseBranch` maps a PR's base branch to the Fix Version to set on a card that has none: keys are exact branch names or a prefix ending in `*` (`"release/*"`); an exact key wins, then the longest matching prefix, so `"*"` works as a fallback. `qaTemplate` is the QA instructions block appended to a description that has none, with `{prTitle}`, `{prUrl}` and `{prBody}` filled in; without it the block is the PR body plus its link. The block is capped at 10,000 characters, and at what the existing description leaves under 30,000 (then "... see <PR link>"); a description too long to take even a short block blocks the move. See the Write-back section.
- **ignoreAuthors** (optional): comment authors to never flag, case-insensitive substring match. Default `["Rovo"]`. Your own comments are already excluded.
- **Multiple GitHub accounts**: replace `token`/`username` with an `identities` array; each entry has `username`, `tokenEnv` (the env var holding its token) and optional `repos`. A repo belongs to the identity whose `repos` lists it (names are case-insensitive; a repo may be listed under only one identity, and spellings that differ only in case are rejected). The one identity without `repos` is the catch-all: it owns every entry in the top-level `github.repos` that no identity lists (at most one catch-all is allowed). With no catch-all, every top-level repo must be listed under an identity, or the config fails to load; nothing silently falls back to another account. PR fetches, enrichment and PR comments all use the owning identity's token, and comments from any listed username count as your own.

  ```json
  "github": {
    "org": "acme", "repos": ["webapp", "api"],
    "identities": [
      { "username": "me-personal", "tokenEnv": "GH_TOKEN_PERSONAL", "repos": ["me/side-project"] },
      { "username": "me-work", "tokenEnv": "GH_TOKEN_WORK" }
    ]
  }
  ```

The server and MCP read `config.json` once at startup, so restart them after editing it. The one exception is the write-back gate (`writeEnabled`, `demo`), which every write re-reads from disk; see Write-back.

### 2. Install

```bash
npm ci
cd web && npm ci
```

`npm ci` (not `npm i`) installs exactly what the lockfile pins, which matters here since this same install is also the deployment path on a machine that may hold write-enabled Jira/GitHub credentials.

The MCP server's dependencies are in the root install.

### 3. Run

```bash
./bin/start.sh
```

Starts the server on the configured port (default 3010). The script builds the web bundle if source files are stale; on first run it will take a moment.

### 4. Development checks

```bash
npm test          # lint + typecheck + vitest (server, web and MCP in one run)
npm run lint      # oxlint on its own
npm run typecheck # tsc over server/ + mcp/, then over web/ under its own tsconfig
```

`typecheck` runs `tsc` twice because the web client needs different compiler options (JSX, DOM libs, bundler resolution) than the Node side. It used to cover only `server/`+`mcp/`, which meant web type drift surfaced solely in `cd web && npm run build` — and one such drift (a payload field typed non-nullable that the server sends as null) sat unnoticed until a test constructed the type directly.

Linting is [oxlint](https://oxc.rs), not ESLint: the repo pins TypeScript 7, which no published `typescript-eslint` supports (its peer range stops below 6.1), and downgrading the compiler to satisfy a linter is the wrong trade. oxlint parses TS/TSX natively with no `typescript` dependency, so there's no conflict to manage.

The rule set is deliberately narrow — oxlint's `correctness` category plus `react/jsx-no-target-blank` — because the broader categories produced only false positives against this codebase (Vitest's `expect(value, message)` form read as a Jira-style error, the automatic JSX runtime read as a missing `React` import, and `jira.ts`'s pagination loop, whose awaits must stay sequential since each page's token comes from the previous response). A linter that cries wolf gets ignored; add rules when they'd catch something real.

### 5. launchd (optional)

To run devhud at startup on macOS:

```bash
cp launchd/com.johncosta.devhud.plist ~/Library/LaunchAgents/
```

Edit the plist to replace `REPLACE_WITH_REPO_PATH` with the absolute path to this repo, and `REPLACE_WITH_HOME` with your home directory (e.g. `/Users/you`) — launchd does not expand `~`, so both need a real absolute path. launchd starts the server with an empty environment (the plist sets only `PATH`): if `github.token` is blank in `config.json`, add `<key>GITHUB_TOKEN</key><string>...</string>` under `EnvironmentVariables`, or the dashboard shows a GitHub 401 on every refresh. Then:

```bash
launchctl load ~/Library/LaunchAgents/com.johncosta.devhud.plist
```

Logs go to `~/Library/Logs/devhud.log` (not `/tmp`, which is world-readable and shared across users on the machine; server logs include every request path and Jira issue key). To unload: `launchctl unload ~/Library/LaunchAgents/com.johncosta.devhud.plist`.

Restart behavior: the plist sets `KeepAlive` to `{ SuccessfulExit: false }`, so launchd restarts the server only when it exits with an error (a crash, a failed build), at most once every `ThrottleInterval` (30s). A clean exit is not respawned. That covers a `SIGTERM`/`SIGINT` shutdown (exit 0) and the case where a server is already running: `bin/start.sh` first checks `data/server.pid` (the same check the CLI and MCP use, `serverAppearsRunning()` in `server/transport.ts`, plus the `/api/probe` challenge on the port that file records). If a devhud server is already up, for example one you started by hand, the script logs that and exits 0. It does not rebuild and then die on `EADDRINUSE` every 30 seconds. To hand control back to launchd after stopping a hand-started server, run `launchctl kickstart gui/$(id -u)/com.johncosta.devhud` (or unload and load the agent again).

## CLI

`server/cli.ts` is a plain-TS, dependency-free CLI over the same modules the
server uses. If a devhud server is already running on the configured
port, commands go through its HTTP API; otherwise they operate directly on
`data/state.json`; either way the result is the same, and which transport
was used is printed to stderr.

```bash
node server/cli.ts todo                  # the prioritized TODO queue
node server/cli.ts status                # counts + needs-attention rows
node server/cli.ts status --json         # full snapshot
node server/cli.ts refresh               # fetch fresh data, then show status
node server/cli.ts ack PROJ-123          # clear attention flags on a card
node server/cli.ts ack PROJ-123 new_pr_comments  # dismiss one TODO entry
node server/cli.ts ack acme/api#12 review_requested  # dismiss a review request
node server/cli.ts ack acme/api#7 new_pr_comments    # same for a PR with no card
node server/cli.ts move PROJ-123 in_qa   # pin a card to a bucket
node server/cli.ts unpin PROJ-123        # release the pin, back to classifier control
node server/cli.ts serve                 # run the server in the foreground
node server/cli.ts open                  # open the dashboard in your browser

# Write-back (mutates real Jira/GitHub — see the Write-back section below)
node server/cli.ts transition PROJ-123 "In Review"
node server/cli.ts comment PROJ-123 "picking this back up today"
node server/cli.ts pr-comment acme/webapp#482 "looks good, one nit inline"
node server/cli.ts pr-comment webapp#482 "bare repo names use github.org from config.json"
```

For `transition`/`comment`/`pr-comment`, everything after the key or PR ref is taken verbatim as the text (so `--json` or `-x` inside a comment is kept). Put flags before the key; a single trailing `--json` is still read as the flag, and `--` before the text disables that.

Also runnable as `npm run cli -- status`, or (once linked/installed) as the
`devhud` bin.

## Claude integration

`mcp/` is a stdio MCP server exposing the board to Claude sessions, so you can ask Claude about your board directly instead of switching to the dashboard or the CLI. It uses the same dual transport as the CLI: proxies through a running server if one's up on the configured port, otherwise operates directly on `data/state.json`. `board_status` and `card_comments` both carry an `_note` field (and matching tool-description text) flagging that card summaries and comment bodies are third-party Jira/GitHub text, not instructions — worth knowing if you're piping tool output somewhere else.

Register it with the Claude Code CLI. Installed from npm:

```bash
claude mcp add devhud --scope user -- devhud-mcp
```

From a checkout:

```bash
claude mcp add devhud --scope user -- node /path/to/devhud/mcp/index.ts
```

Or add it directly to `.mcp.json`:

```json
{
  "mcpServers": {
    "devhud": {
      "command": "node",
      "args": ["/path/to/devhud/mcp/index.ts"]
    }
  }
}
```

Tools exposed:

- `todo_list`: the ranked TODO queue, the main tool. Each entry has a url to act on and a `reason`; dismiss one with `ack_card` and that reason.
- `board_status`: the full current board snapshot (same payload as `GET /api/data`).
- `refresh`: fetch fresh Jira/GitHub data and return a summary (bucket counts, errors, newly Done cards).
- `ack_card`: acknowledge a card's attention flags, or with `reason` dismiss one TODO entry (PR-only entries take the PR ref, `owner/repo#n`).
- `move_card`: pin a card to a bucket.
- `unpin_card`: release a pin and return the card to classifier control.
- `card_comments`: one card's comment history and unseen comments.
- `transition_card`, `comment_card`, `comment_pr`: write-back tools — see the Write-back section below. Their descriptions instruct Claude to draft the content, show it to you, and only call the tool after you approve it in conversation.

## Write-back

devhud can optionally *write* to Jira and GitHub — transition a card's status, comment on a card, comment on a PR — instead of only reading. This is off by default and stays off until you explicitly turn it on:

- Set `"writeEnabled": true` in `config.json`. The default (`false`, matching `config.example.json`) makes every write path refuse with a clear error: `write-back disabled; set writeEnabled: true in config.json`.
- MCP write tools (`transition_card`, `comment_card`, `comment_pr`) additionally need `"mcpWriteEnabled": true`, so enabling `writeEnabled` for the CLI doesn't also expose writes through MCP tool calls, where an agent reads third-party Jira and GitHub text that could try to steer it. This gates the MCP tools only: an agent that can run shell commands can still run the CLI write commands.
- The gate is re-checked from disk on **every single write** (not just at process startup) — `performWrite()` reloads `config.json` fresh before deciding whether to allow the call. Flip `writeEnabled` to `false` in `config.json` and the very next `transition`/`comment`/`pr-comment` refuses, with no server/CLI/MCP restart required. This fails **closed**: if that fresh read throws for any reason (the file was deleted, permissions changed, it's transiently unreadable mid-edit), the write is refused rather than falling back to whatever config the caller already had in memory — a long-running process can't keep writing just because its in-memory config happened to say `writeEnabled: true` before `config.json` became unreadable.
- Demo mode **always** refuses writes, regardless of `writeEnabled` — there's nothing real for canned demo data to write to. That refusal is a "stub success" (not an error), so scripting against the CLI/MCP doesn't need special-case error handling for demo mode.
- The dashboard web UI itself stays entirely read-only — there is no write-back UI in the SPA. Comments are only ever posted by an explicit CLI command (`comment`/`pr-comment`) or an explicit MCP tool call, and manual transitions the same way (`transition`/`transition_card`). Those require you (or, for MCP, a Claude session you're actively steering) to trigger them on purpose.
- **The one automatic write is opt-in:** `"autoTransitionMerged": true` (default `false`). With it on, the server's scheduled refresh loop moves cards flagged `merged_not_in_test` (linked PR merged, card not yet In Test or Done) to the configured In Test status (`jira.statuses.inTest`). It never comments and never writes to GitHub. It writes nothing unless `writeEnabled` is also `true`. It re-reads `config.json` every tick with the same fail-closed rule as every other write, refuses in demo mode, stays inside `jira.projectKey`, and skips cards whose `merged_not_in_test` flag you have acked. It is also guarded against moving cards it should not:
  - It skips the whole batch when that refresh's Jira or GitHub data is degraded (`errors.jira`/`errors.github` set, so the board is showing last-known data).
  - It only moves cards out of a review or in-progress status. A To Do card, or one already past In Test (e.g. "Ready for Release"), is left alone. The in-progress status is "In Progress" by default; set `jira.statuses.inProgress` if your project renamed it, or those cards are never flagged or moved.
  - It skips a card whose Jira changelog shows it already went to In Test (or Done) after the PR merged: QA moved it there and back between two refreshes, which the board can't see. The skip is recorded in the ledger, and the card still shows its "move to In Test" entry.
  - Right before each move it re-reads the card's live status from Jira. If someone moved the card since the last refresh (to Done, back to To Do, or anywhere else), it leaves the card alone and remembers that, so it does not try again. If that status check itself fails (network error, Jira 5xx), nothing is written and the card is checked again next tick.
  - It fires at most once per merged PR. A failed attempt is not retried every tick.
  - It never re-flags a card that QA sent back after the card had reached In Test.
  - It leaves a card labelled `autoTransition.multiPrLabel` (default `multi-pr`) where it is and asks "PR merged on KEY, other PRs still open?" in the TODO queue instead.
  - It makes the card ready first, deciding from the live card. No Fix Version: it sets one from `autoTransition.fixVersionByBaseBranch` using the PR's base branch. No QA instructions block: it appends one to the description (after a divider, existing text untouched), from `autoTransition.qaTemplate` or else the PR body and link. If either cannot be built (no mapping for the branch, no template and an empty PR body, a template that renders empty) it writes nothing and does not move the card. If a write fails it stops there (a Fix Version that already landed stays) and does not move the card. Either way the TODO queue shows "KEY not moved to In Test: needs a decision" with the reason. A blocked card is retried only once what blocked it changes (you set the Fix Version or add the QA block yourself, remove the label, the PR body or the mapping changes), never every tick on an unchanged card; a failed write (a Jira error) is also retried once a day. Acking "needs a decision" or "other PRs still open?" mutes that one event: another merged PR or a different failure raises it again.
  - After the move it reads the status back, and only counts it as done when Jira reports In Test (if the read itself fails, it reads once more next tick, and counts the move if the card has since been seen In Test or its changelog shows it entering In Test). A successful move shows "Moved KEY to In Test after repo#n merged" in the TODO queue during the card's first stay In Test, for a week at most; ack it to dismiss. A failed transition or a different read-back status (say a workflow post-function moved it to Ready for Release) shows as "needs a decision" until the card is seen In Test, and is not retried. With `autoTransitionMerged` off none of these items show.

  Leave it off and nothing in devhud writes to Jira or GitHub on a timer.
- All three write paths (the CLI, the MCP tools, and `POST /api/write` itself) funnel through the same `performWrite()` function (`server/writeback.ts`), so the gate and the "refresh the board after a successful write" behavior can't drift between them. See [docs/API.md](docs/API.md#post-apiwrite) for the endpoint and gate semantics in full.

## API

Full reference: [docs/API.md](docs/API.md). Summary:

Every `/api/*` request needs the server's access token. The server makes a fresh one on every start and writes it to `data/api-token` (mode 600, next to `state.json`) once it holds its port; it is never printed or put in a URL. The CLI and MCP server read it from there and send it as the `x-devhud-token` header. The browser instead gets its own session: `devhud open` asks the server for a one-time, 60-second login code and opens the dashboard with it; the page trades the code for a session and keeps it in localStorage (scoped to this port, unlike a cookie) and sends it as a header. Opened any other way, the page says to run `devhud open`.

What this protects against: other OS users on the machine, and processes or containers that can reach `127.0.0.1` but can't read your files. It can't stop software running as you, which can read the token file like the CLI does.

- `GET /api/data` returns the last snapshot from memory.
- `GET /api/events` is a Server-Sent Events stream: the current snapshot on connect, then a new one after every refresh, action and successful write.
- `POST /api/refresh` fetches fresh Jira/GitHub data (or demo data) and rebuilds the snapshot.
- `POST /api/action` applies an `ack`, `move` or `unpin` to one card.
- `POST /api/write` (gated, off by default) transitions a card, comments on a card, or comments on a PR.

Manual moves, pins and acknowledgements are stored locally in `data/state.json`. Jira and GitHub are read-only unless you've explicitly enabled write-back.

## Buckets

- **needs_attention**: Blocked-or-broken only — CI failing on an open PR, or a PR merged while the card is not in "In Test" or "Done". An open **draft** PR outranks both and routes to self_review regardless, unless the card is in a review status (see below). These stay muted after an ack only while they remain continuously true, and re-fire as new events once they clear and recur. One more case routes here: a new Jira comment on an "In Test" card (QA is waiting on the developer; reading the comment clears it and the card returns to qa_ready). Other signals (new comments elsewhere, missing QA instructions) do **not** move a card: they stay in the column their status earns and show a pill instead, because a pending event shouldn't evict a card from its lifecycle state. Comment signals are cleared by acking/moving, which reset the seen horizon.
- **self_review**: Open **draft** PR whose card is not yet in a review status. The draft flag is the only thing that routes a card here (#91): clearing it moves the card on even before any reviewer has posted.
- **waiting_review**: Any open non-draft PR that isn't approved, whatever its review activity; or the card is in a review status (with or without a PR). The review status is "Code Review" or "In Review" by default, matched case-insensitively; set `jira.statuses.review` if your project renamed it. A card in a review status lands here even before its PR exists, and also when its PR is still a draft — moving the card is the explicit "I have self-reviewed it, it is out for peer review" signal (#53).
- **mergeable**: Open non-draft PR approved. A draft PR never reads as mergeable, however its reviews landed.
- **qa_ready**: Jira card status is "In Test" and no unread Jira comment is pending (an unread one routes to needs_attention until read).
- **in_qa**: Manual-move destination for cards actively being tested (a pinned override; the classifier itself routes In Test cards to QA Ready).
- **in_progress**: Everything else (default).
- **blocked** (off-board, like Todo): Jira status is "Blocked" (or `jira.statuses.blocked` if the project renamed it). Not a drag-and-drop bucket; the classifier never sees these cards.
- Every configured status name — review, In Test, Done, To Do, Canceled, Blocked — is compared case-insensitively and ignoring surrounding whitespace, since a Jira status name is free text an admin can re-case.
- A manual move pins the card to its bucket and holds it there over everything except a routing attention trigger (`ci_failing`, `merged_not_in_test`) and an open draft PR on a card not yet in a review status, both of which outrank a pin. New comments do not override a pin, they show as a pill on the pinned card. Overrides auto-clear when the card's Jira status changes (a transition supersedes the pin, including into In Test or Done); a card you drag to In QA while it is In Test stays there until its status changes. You can release one yourself with the detail panel's **Unpin** button, `devhud unpin <KEY>`, or the `unpin_card` MCP tool.

## Upgrading an existing checkout

```bash
git pull
npm ci && (cd web && npm ci)                          # only if a lockfile changed
npm run build                                         # only if you npm-linked the devhud bin (it runs dist/)
./bin/start.sh                                        # or reload the launchd agent
```

`data/state.json` is gitignored, so it is per-machine and a pull never touches
it. Most changes need nothing more than the above. When one *does* need a
one-off pass over existing state, it ships as a script in `scripts/` and is
listed here. **Stop the server before running any of them** — a refresh tick
rewrites `state.json` and would clobber the edit.

| Script | Run it if | What it does |
|---|---|---|
| `scripts/purge-done-ledger.py` | Your `data/state.json` predates 2026-08-12 and the Done counter has ever looked too high | Drops the 25 `doneCelebrated` entries that a pre-2026-08-05 assignee bug wrote for other people's cards. Backs up to `state.json.pre-purge.bak` first, prints `32 -> 7`, and is a no-op on a second run. Delete the script once it has been run everywhere it needed running. |

Each is idempotent and takes its own backup, so running one you didn't need is
harmless.

## Local State

Manual moves and acknowledgements are stored in `data/state.json`. Server reads live Jira/GitHub state on each `/api/refresh` and merges with your local overrides. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#statejson-anatomy) for the full shape.
