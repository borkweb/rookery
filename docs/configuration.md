# Configuration

waystone has no config file of its own. It reads a few environment variables, keeps its data in one home folder, and reads two optional JSON files there. This page lists every variable the code reads, the variables it sets for watcher children, the files in the home, and their modes.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `WAYSTONE_HOME` | `~/.waystone` | The home folder: board files, stored files, `repos.json`, `watchers.json`. |
| `WAYSTONE_BOARD` | `general` | The board to use when `--name` (MCP: `board`) is not given. |
| `WAYSTONE_PROFILE` | unset | The actor, when `--as` is not given. Refuses a `source:` name. See [Actors](concepts.md#actors). |
| `WAYSTONE_REPO` | unset | The repo slug, or an absolute path that is turned into one. Overrides the git lookup. See [Repo slugs](#repo-slugs). |
| `WAYSTONE_READONLY` | unset | Any value but empty or `0` makes every write fail with `read_only`, `waystone ui` included; reads work. For an agent in a read-only sandbox. It does not make the files read-only: a first read still creates the home and `general.db`. |
| `WAYSTONE_NOW` | unset | Freezes waystone's clock at an ISO time or epoch milliseconds. It sets the time that waystone records, not timer lengths. `brief` warns while it is set. For tests and demos. |
| `WAYSTONE_DEBUG` | unset | Any value prints the stack trace of an `internal` error. |
| `WAYSTONE_NET_TIMEOUT_MS` | `10000` | The time-out of each request to a waystone server, in milliseconds, at most 50000 (below the send lock's 60 s lease). See [Servers](cli.md#servers). |
| `WAYSTONE_JITTER` | unset | `0` turns off the random jitter of the server meta back-off (R-VER-C4). For tests. |
| `WAYSTONE_TEST_FAIL_AT` | unset | `apply` makes a pull fail inside the transaction of each events page, after the page is written and before it commits, so a test can show that a page and its cursor commit together. `sqlite:<n>` throws, at the same point, an error with the SQLite result code `<n>` (for example `sqlite:13`), so a test can show the code that a failed pull names. For tests only. |
| `WAYSTONE_WATCH_BACKOFF_MS` | `1000,5000,25000` | Test hook, not for normal use: the three retry delays of a failed watcher action. |
| `WAYSTONE_WATCH_LEASE_MS` | `60000` | Test hook, not for normal use: a shorter runner lease for `watch`, from 300 to 60000 ms. |
| `CLAUDE_CODE_SESSION_ID` | set by Claude Code | The actor becomes `claude:<first 8 characters>`. |
| `CODEX_SESSION_ID` | set by Codex | The actor becomes `codex:<first 8 characters>`. |
| `CLAUDECODE` | set by Claude Code | Without a session id, the CLI actor becomes `agent:claude`. |
| `CODEX_*` | set by Codex | Any variable with this prefix, without a session id, makes the CLI actor `agent:codex`. |
| `HOME` | your home | The default home is `$HOME/.waystone`; `waystone link` defaults to `$HOME/.local/bin`. Passed to watcher children. |
| `PATH` | your path | Finds `git` for the repo slug. `inbox` and `brief` print `waystone ...` in their commands when `waystone` is on `PATH`, else `node <path to waystone.mjs> ...`. Passed to watcher children. |

The MCP server never uses `CLAUDECODE` or `CODEX_*`: without a session id or a profile, its actor is `mcp:<client name>`.

## Variables for exec children

`waystone watch` gives each `exec` child an allowlisted environment: `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `WAYSTONE_HOME` and `WAYSTONE_BOARD` when they are set, and these four for each event:

| Variable | Value |
| --- | --- |
| `WAYSTONE_EVENT_CURSOR` | The event's cursor. |
| `WAYSTONE_EVENT_TYPE` | The event type, such as `message.posted`. |
| `WAYSTONE_MESSAGE_ID` | The event's message id. |
| `WAYSTONE_PROFILE` | `watcher:<id>`, so the child's own waystone writes do not trigger the watcher. |

The full event is on the child's stdin as JSON. See [Watchers](watchers.md#exec).

`waystone ui` starts one child, the browser opener (`open` on macOS, else `xdg-open`), with one argument (the plain URL, or under `--require-token` the launch file's path) and an allowlisted environment: `PATH`, `HOME`, `TMPDIR`, `LANG`, `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` when they are set. The access token is in neither. See [The web UI](cli.md#the-web-ui).

## Files

| Path | What it holds |
| --- | --- |
| `<home>` | `WAYSTONE_HOME`, else `~/.waystone`. Created on first use. |
| `<home>/<board>.db` | One SQLite file for each board, in WAL mode, with its `-wal` and `-shm` files beside it while it is open. `general.db` is created on first use. |
| `<home>/files/` | Attachments and proof output, stored by content: `files/<sha256>`. |
| `<home>/repos.json` | Optional. Maps an absolute repo path to a slug. |
| `<home>/watchers.json` | Optional. The watcher config. See [Watchers](watchers.md). |
| `<home>/routing.json` | Optional. The routing config: servers, projects and pins. Without it every write stays local. See [Servers](cli.md#servers). |
| `<home>/servers/<name>/state.db` | One SQLite file for each configured server: its outbox, send lock, marks and held claims, and the SHA-256 of its URL. Never a URL or a token. |
| `<home>/servers/<name>/copy.db` | The local copy of that server's synced boards: their cursors and status, messages, task views, links and inbox items, the follows, and the pull lease. The SHA-256 of the URL and of the token, never either one. Created by `sync` or `follow`; reads never create it. |
| `<home>/ui-<port>.html` | While `waystone ui --require-token` runs and opened the browser: the launch file that holds the URL with its access token. Removed at stop. See [The web UI](cli.md#the-web-ui). |

The store's schema version is 1. A store written by a newer waystone fails with `store_too_new`.

### Modes

| Item | Mode |
| --- | --- |
| The home and `files/` | `0700`. waystone sets it each time it opens them. |
| Board files and stored files | `0600`. `download --out` also writes `0600`. |
| `watchers.json` | Must not be writable by group or other, or `watch` fails with `insecure_config`. |
| `servers/` and each `servers/<name>/` | `0700`; each `state.db` is `0600`. |
| A `file:` token | Must not be readable or writable by group or other (0600 or 0400), or its server gets a `token` mark. |
| `ui-<port>.html` | `0600`, so only your OS user can read the token in it. |

## Repo slugs

Cards and tasks carry a repo slug: the default card channel is `cards/<slug>`, and `brief`, `inbox --repo` and `tasks list --repo` filter by the `repo` label. waystone finds the slug in this order:

1. `WAYSTONE_REPO`. A plain value is the slug. An absolute path is looked up in `repos.json`, else its last folder name is used.
2. The git main worktree of `--repo <path>`, or of the current directory. In a linked worktree this is the main checkout, so every worktree of a repo shares one slug. The main worktree's path is looked up in `repos.json`, else its folder name is used.
3. With `--repo <path>` outside git, the path is looked up in `repos.json`, else its folder name is used.
4. Otherwise there is no slug. A card with no channel then fails with `no_repo`.

`repos.json` maps absolute paths to slugs:

```json
{
  "/home/you/src/web-app": "team-web",
  "/home/you/src/web-app-legacy": "team-web"
}
```

A slug is lowercased, and any character outside `a-z 0-9 . _ -` becomes `-`.
