# devhud

A heads-up display for your in-flight work across Jira and GitHub. It watches your cards and their linked PRs and keeps a ranked Needs Attention list of every event that needs you: requested changes, QA sending a card back, red CI, a reviewer's comment, a Jira question from QA, an approved PR waiting to be merged, someone else moving your card, a merged PR whose card never moved. Handle one, mark it done, and the next one is on top; it only comes back if something newer happens.

Runs locally: a Node server (port 3010 by default) serves a Preact SPA, plus a CLI and an MCP server so an agent can work the same list.

![Needs Attention: ranked entries with P1 to P6 badges, each naming the card, what happened, how long it has waited, and Open/Done buttons.](docs/images/needs-attention.jpg)

See [docs/API.md](docs/API.md) for the full HTTP API reference and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module map, data flow, and design decisions.

![Board view: cards grouped by Jira status (To Do, Assigned, In Progress, In Review, In Test), cards that need you tinted with a red dot, each showing its fix version, PR badge and latest event.](docs/images/board.jpg)

The board groups cards by their Jira status, in workflow order, with filters for status and repo and a search box above the list. Done cards sit in a collapsed section at the bottom.

![Detail panel: a selected card showing its Jira status, fix version, CI status, review state, recent events, and unread Jira and GitHub comments.](docs/images/detail.jpg)

Clicking a card opens its detail panel with Jira status, CI/review state, recent events, and comment history.

![Charts and activity: a monthly PR activity line chart, a top-repos stacked bar chart, and a Recent Activity feed grouped by Merged, Closed, and Comments.](docs/images/charts.jpg)

Charts and the Recent Activity feed round out the board with PR lifecycle trends and a 7-day activity log.

## Features

- **Needs Attention**: the top of the page (called TODO before #172). One entry per event that needs you, across every in-flight card, ranked (the rules live in one table, `server/reasons.ts`):
  1. Changes requested on your PR, or QA sending the card back (someone else moved it from In Test or Done to a pre-test or To Do status).
  2. CI failing on the PR head (only checks not already red on the base branch).
  3. A new human comment on the PR (issue comments, inline review comments, review summaries) or the Jira card, or someone requesting your review on their PR (directly or via your team). A Jira comment on a card in test says "(QA waiting)".
  4. An approved PR with green CI (not pending): ready to merge.
  5. A Jira status change made by someone else.
  6. A decision an automatic action left: a merged PR whose card is not in test yet, an auto-transition that was blocked or found other PRs still open (see `autoTransitionMerged`), or an automatic move to In Progress that failed (see `autoTransitionStarted`).
  7. FYI: devhud moved the card to In Test.

  Never raised: your own comments, pushes and transitions; bots (GitHub `[bot]` accounts) and Jira automation (app accounts such as Automation for Jira); CI that is pending or just started; anyone in `ignoreAuthors`. A card in test with no QA instructions or fix version gets a quiet pill on the card instead of an entry.

  Your own open PRs with no Jira card get the same PR entries (CI, requested changes, comments, ready to merge), keyed by `owner/repo#n`.

  Within a rank, whatever has waited longest is first. **Open** takes you to the PR or card; clicking the entry opens the card and scrolls to it in its status group, where it is marked with a red dot. **Done** dismisses that one entry and leaves the card's others; it comes back only when a newer event of the same kind arrives (another failing push, a new review, a newer comment, another status change), not while the same one is still true. Entries also clear on their own when the underlying thing does (CI goes green, you reply on the Jira card, the PR merges, you submit the review). Once a PR merges or closes, its earlier comments count as seen; only a comment after that raises an entry. If Done finds nothing to dismiss on the server (a stale tab), the dashboard says so instead of hiding the entry. A dismissed review request comes back if the PR changes again. The tab title shows the count, and the 🔕 bell turns on a desktop notification for each new entry. `devhud attention` and the `needs_attention` MCP tool read the same list.
- **Live updates**: the server refreshes Jira/GitHub on its own schedule (`refreshIntervalSeconds` in `config.json`, default 120) and pushes every new snapshot to open tabs over Server-Sent Events (`GET /api/events`) — leave it on a screen and it stays current, no clicking refresh, and N open tabs still cost one API sweep. Acks in one tab appear in every other tab immediately.
- **Status groups**: one group per Jira status, ordered by `jira.statusOrder` (default New, To Do, Assigned, In Progress, Code Review, In Review, In Test, Blocked, Need Info). Statuses not in the list follow it alphabetically. Each card shows its key, title, fix version and a compact PR badge (draft/open/merged, CI, review), with its latest event on a quiet line underneath ("Kevin approved, 2h ago"; the card's detail panel lists the last five). That line is context only and never adds to Needs Attention. Grouping is the card's Jira status and nothing else; a card with a Needs Attention entry stays in its group, tinted and marked with a red dot.
- **Pills**: a card wears a pill for red CI, new comments, or (quietly, no entry) missing QA instructions or fix version. Pills never move a card.
- **Charts**: a Monthly Activity line chart (Opened/Merged/Closed) and a Top Repos stacked bar chart (Active/Merged/Closed), built from the full PR lifecycle log.
- **Activity groups**: a Recent Activity feed grouped by Merged, Closed, and Comments over the last 7 days.
- **Demo mode**: canned data through the real pipeline, no credentials or network calls required.
- **Celebration**: confetti and a toast the first time one of your cards is observed reaching Done in Jira (a merged PR only means the code is ready for QA, so it is not celebrated).
- **Attention notifications** (opt-in): toggle the 🔕 bell in the header to get a desktop notification for each new Needs Attention entry. Only fires while the tab is hidden — a board you're looking at already shows the card — and never replays what was already there when the page loaded. Off until you turn it on, and the browser's permission prompt appears on that click rather than at page load.
- **Write-back** (opt-in, off by default): transition a Jira card via the CLI or MCP tool, and optionally move cards whose PR merged to In Test (`autoTransitionMerged`) or whose work started to In Progress (`autoTransitionStarted`) automatically. See the Write-back section below.

## Demo mode

Set `"demo": true` in `config.json` (or run with `DEVHUD_DEMO=1`) to feed canned cards and PRs through the real pipeline with no network calls. Useful for trying the UI before adding real credentials. Set it back to `false` once your tokens are in.

## Install

From npm (Node >= 22.18):

```bash
npm i -g devhud
devhud init        # asks for Jira/GitHub details, writes ~/.devhud/config.json (mode 600)
devhud serve       # http://localhost:3010
devhud attention   # the same Needs Attention list in the terminal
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
devhud attention --json # the ranked list, one entry per thing waiting on you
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
- **Group order**: `jira.statusOrder` lists status names in the order the board shows their groups, matched ignoring case and surrounding whitespace. Statuses you leave out come after the listed ones, alphabetically. Omit it for the default shown in `config.example.json`.
- **Issue types left off the board**: `jira.excludeIssueTypes` lists issue types the board query skips, default `["Epic"]` (an Epic is discussion about the effort, not a work item). Set `[]` to show every type.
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
node server/cli.ts attention             # the ranked Needs Attention list
node server/cli.ts status                # cards grouped by Jira status
node server/cli.ts status --json         # full snapshot
node server/cli.ts refresh               # fetch fresh data, then show status
node server/cli.ts ack PROJ-123          # clear attention flags on a card
node server/cli.ts ack PROJ-123 new_pr_comments  # dismiss one Needs Attention entry
node server/cli.ts ack acme/api#12 review_requested  # dismiss a review request
node server/cli.ts ack acme/api#7 new_pr_comments    # same for a PR with no card
node server/cli.ts serve                 # run the server in the foreground
node server/cli.ts open                  # open the dashboard in your browser

# Write-back (mutates real Jira; see the Write-back section below)
node server/cli.ts transition PROJ-123 "In Review"
```

For `transition`, everything after the key is taken verbatim as the status name. Put flags before the key; a single trailing `--json` is still read as the flag, and `--` before the status disables that.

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

- `needs_attention`: the ranked Needs Attention list, the main tool. Each entry has a url to act on and a `reason`; dismiss one with `ack_card` and that reason.
- `board_status`: the full current board snapshot (same payload as `GET /api/data`).
- `refresh`: fetch fresh Jira/GitHub data and return a summary (per-status card counts, errors, newly Done cards).
- `ack_card`: acknowledge a card's attention flags, or with `reason` dismiss one Needs Attention entry (PR-only entries take the PR ref, `owner/repo#n`).
- `card_comments`: one card's comment history and unseen comments.
- `transition_card`: the write-back tool, see the Write-back section below. Its description instructs Claude to tell you the target status and only call the tool after you approve it in conversation.

## Write-back

devhud can optionally *write* to Jira, transitioning a card's status, instead of only reading. It never posts comments to Jira or GitHub. This is off by default and stays off until you explicitly turn it on:

- Set `"writeEnabled": true` in `config.json`. The default (`false`, matching `config.example.json`) makes every write path refuse with a clear error: `write-back disabled; set writeEnabled: true in config.json`.
- The MCP write tool (`transition_card`) additionally needs `"mcpWriteEnabled": true`, so enabling `writeEnabled` for the CLI doesn't also expose writes through MCP tool calls, where an agent reads third-party Jira and GitHub text that could try to steer it. This gates the MCP tool only: an agent that can run shell commands can still run the CLI `transition` command.
- The gate is re-checked from disk on **every single write** (not just at process startup): `performWrite()` reloads `config.json` fresh before deciding whether to allow the call. Flip `writeEnabled` to `false` in `config.json` and the very next `transition` refuses, with no server/CLI/MCP restart required. This fails **closed**: if that fresh read throws for any reason (the file was deleted, permissions changed, it's transiently unreadable mid-edit), the write is refused rather than falling back to whatever config the caller already had in memory, so a long-running process can't keep writing just because its in-memory config happened to say `writeEnabled: true` before `config.json` became unreadable.
- Demo mode **always** refuses writes, regardless of `writeEnabled` — there's nothing real for canned demo data to write to. That refusal is a "stub success" (not an error), so scripting against the CLI/MCP doesn't need special-case error handling for demo mode.
- The dashboard web UI itself stays entirely read-only: there is no write-back UI in the SPA. Manual transitions only ever happen through an explicit CLI command (`transition`) or an explicit MCP tool call (`transition_card`). Those require you (or, for MCP, a Claude session you're actively steering) to trigger them on purpose.
- **The automatic writes are opt-in.** The first is `"autoTransitionMerged": true` (default `false`). With it on, the server's scheduled refresh loop moves cards flagged `merged_not_in_test` (linked PR merged, card not yet In Test or Done) to the configured In Test status (`jira.statuses.inTest`). It never comments and never writes to GitHub. It writes nothing unless `writeEnabled` is also `true`. It re-reads `config.json` every tick with the same fail-closed rule as every other write, refuses in demo mode, stays inside `jira.projectKey`, and skips cards whose `merged_not_in_test` flag you have acked. It is also guarded against moving cards it should not:
  - It skips the whole batch when that refresh's Jira or GitHub data is degraded (`errors.jira`/`errors.github` set, so the board is showing last-known data).
  - It only moves cards out of a review or in-progress status. A To Do card, or one already past In Test (e.g. "Ready for Release"), is left alone. The in-progress status is "In Progress" by default; set `jira.statuses.inProgress` if your project renamed it, or those cards are never flagged or moved.
  - It skips a card whose Jira changelog shows it already went to In Test (or Done) after the PR merged: QA moved it there and back between two refreshes, which the board can't see. The skip is recorded in the ledger, and the card still shows its "move to In Test" entry.
  - Right before each move it re-reads the card's live status from Jira. If someone moved the card since the last refresh (to Done, back to To Do, or anywhere else), it leaves the card alone and remembers that, so it does not try again. If that status check itself fails (network error, Jira 5xx), nothing is written and the card is checked again next tick.
  - It fires at most once per merged PR. A failed attempt is not retried every tick.
  - It never re-flags a card that QA sent back after the card had reached In Test.
  - It leaves a card labelled `autoTransition.multiPrLabel` (default `multi-pr`) where it is and asks "PR merged on KEY, other PRs still open?" in Needs Attention instead.
  - It makes the card ready first, deciding from the live card. No Fix Version: it sets one from `autoTransition.fixVersionByBaseBranch` using the PR's base branch. No QA instructions block: it appends one to the description (after a divider, existing text untouched), from `autoTransition.qaTemplate` or else the PR body and link. If either cannot be built (no mapping for the branch, no template and an empty PR body, a template that renders empty) it writes nothing and does not move the card. If a write fails it stops there (a Fix Version that already landed stays) and does not move the card. Either way Needs Attention shows "KEY not moved to In Test: needs a decision" with the reason. A blocked card is retried only once what blocked it changes (you set the Fix Version or add the QA block yourself, remove the label, the PR body or the mapping changes), never every tick on an unchanged card; a failed write (a Jira error) is also retried once a day. Acking "needs a decision" or "other PRs still open?" mutes that one event: another merged PR or a different failure raises it again.
  - After the move it reads the status back, and only counts it as done when Jira reports In Test (if the read itself fails, it reads once more next tick, and counts the move if the card has since been seen In Test or its changelog shows it entering In Test). A successful move shows "Moved KEY to In Test after repo#n merged" in Needs Attention during the card's first stay In Test, for a week at most; ack it to dismiss. A failed transition or a different read-back status (say a workflow post-function moved it to Ready for Release) shows as "needs a decision" until the card is seen In Test, and is not retried. With `autoTransitionMerged` off none of these items show.

- **The second is `"autoTransitionStarted": true`** (default `false`, must be `true` or `false`). With it on, the same loop moves a card of yours from a To Do-category status (New, To Do, Assigned) to In Progress (the first `jira.statuses.inProgress` name, default "In Progress") once work on it has started: its linked PR is open (draft counts), or, for a card with no linked PR, a branch in one of your `github.repos` names its key and its newest commit is from the last 90 days (the window a merge has to raise "move to In Test"). A merged or closed PR's leftover branch never starts a card, and turning the flag on does not sweep every card that has an old branch. Branch names match the key the way PR linking does, ignoring case and never as part of a longer key (`PROJ-1` is not `PROJ-12`); a branch naming two keys starts both. It has the same guards as the In Test rule: `writeEnabled`, re-read every tick, demo refused, project scoped, the whole batch skipped on degraded data, the live status and assignee re-read right before the move, and the status read back after it. Also:
  - It never touches a Blocked, Done or Canceled card, a card already In Progress or past it, or a card assigned to someone else (checked again live). If Jira's answer has no status or assignee, it tries again next tick.
  - It moves each card at most once, ever. If the live re-check finds the card already started (someone moved it), or its changelog shows it was In Progress (or later) before and someone moved it back, it leaves it alone and remembers that. Only the newest 100 changelog entries are read, so a trip through In Progress further back than that is not seen.
  - Branches cost one or more GitHub GraphQL requests per configured repo per tick (pages of 100 branches whose name contains `jira.projectKey`, up to 5 pages; past 500 a warning is logged once and later names are not seen), and only while some eligible card has no PR; with the flag off there are none. A repo whose branch lookup fails is logged and skipped, and its cards are tried again next tick. A commit pushed straight to a branch that does not name the key, with no PR, is not seen: finding it would take a commit search per repo every tick.
  - A successful move is a quiet line on the card ("devhud moved to In Progress, 2m ago"), not a Needs Attention entry. A failed transition (no such transition from the card's status) or a read-back elsewhere shows "KEY not moved to In Progress: needs a decision" while the card stays where that left it; acking it mutes that failure.

  Leave both off and nothing in devhud writes to Jira or GitHub on a timer.
- All three write paths (the CLI, the MCP tool, and `POST /api/write` itself) funnel through the same `performWrite()` function (`server/writeback.ts`), so the gate and the "refresh the board after a successful write" behavior can't drift between them. See [docs/API.md](docs/API.md#post-apiwrite) for the endpoint and gate semantics in full.

## API

Full reference: [docs/API.md](docs/API.md). Summary:

Every `/api/*` request needs the server's access token. The server makes a fresh one on every start and writes it to `data/api-token` (mode 600, next to `state.json`) once it holds its port; it is never printed or put in a URL. The CLI and MCP server read it from there and send it as the `x-devhud-token` header. The browser instead gets its own session: `devhud open` asks the server for a one-time, 60-second login code and opens the dashboard with it; the page trades the code for a session and keeps it in localStorage (scoped to this port, unlike a cookie) and sends it as a header. Opened any other way, the page says to run `devhud open`.

What this protects against: other OS users on the machine, and processes or containers that can reach `127.0.0.1` but can't read your files. It can't stop software running as you, which can read the token file like the CLI does.

- `GET /api/data` returns the last snapshot from memory.
- `GET /api/events` is a Server-Sent Events stream: the current snapshot on connect, then a new one after every refresh, action and successful write.
- `POST /api/refresh` fetches fresh Jira/GitHub data (or demo data) and rebuilds the snapshot.
- `POST /api/action` acknowledges a card, or one Needs Attention entry on it.
- `POST /api/write` (gated, off by default) only transitions a card.

Acknowledgements are stored locally in `data/state.json`. GitHub is always read-only; Jira is read-only unless you've explicitly enabled write-back.

## Status groups

- The board has one group per distinct Jira status among your in-flight cards, including To Do and Blocked. Canceled cards are left off; Done cards go to the collapsed Done section and the `/done` page.
- Group order comes from `jira.statusOrder`, default New, To Do, Assigned, In Progress, Code Review, In Review, In Test, Blocked, Need Info. Unlisted statuses go after the listed ones, alphabetically.
- Status names are compared case-insensitively and ignoring surrounding whitespace, since a Jira status name is free text an admin can re-case. Two cards whose statuses differ only in case share a group, labelled with the `jira.statusOrder` spelling when the status is listed there.
- The detail panel offers **Acknowledge** only on a card with something to acknowledge (an attention reason or unread comments).
- To Do cards with no PR and Blocked cards are grouped and raise only a status change made by someone else.

## Upgrading an existing checkout

```bash
git pull
npm ci && (cd web && npm ci)                          # only if a lockfile changed
npm run build                                         # only if you npm-linked the devhud bin (it runs dist/)
./bin/start.sh                                        # or reload the launchd agent
```

After upgrading, reload any open dashboard tabs and restart MCP clients
(Claude sessions using `devhud-mcp`). Releases sometimes change the snapshot
shape (the switch from buckets to status groups did, and #172 renamed `queue`
to `needsAttention`), and an old tab or MCP process keeps running the code it
loaded.

Acks made before #172 carry over: each stays muted until a newer event of its
kind arrives. Status changes are tracked from the first refresh after the
upgrade, so nothing that happened before it raises.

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

### Upgrading to 0.4.0

- Epics leave the board and Needs Attention by default (#222). Set
  `jira.excludeIssueTypes` to `[]` to keep them, or list other types to hide.
- `ack` results carry `applied: false` when nothing was dismissed; the CLI,
  MCP and dashboard say so instead of reporting success.

### Upgrading to 0.3.0

0.3.0 removes the aliases 0.2.0 (#172) kept for one release when TODO became
Needs Attention:

- `devhud todo` is gone; use `devhud attention`.
- The `todo_list` MCP tool is gone; use `needs_attention`.
- The `queue` key is gone from the snapshot, `GET /api/data`, `devhud status --json`
  and the MCP JSON; read `needsAttention`. A `state.json` saved before #172 (with
  only `queue`) still loads.

It also drops the comment write-back (#187): the `devhud comment` and
`devhud pr-comment` commands and the `comment_card` and `comment_pr` MCP tools.
Restart MCP clients after upgrading so they stop offering the old tools.

## Local State

Acknowledgements and seen horizons are stored in `data/state.json`. Server reads live Jira/GitHub state on each `/api/refresh` and merges it with that local state. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#statejson-anatomy) for the full shape.
