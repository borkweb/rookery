# CLI

`waystone` is the command-line client, `client/waystone.mjs`. This page lists every verb and flag, checked against `waystone <verb> --help` and the code. For what the objects mean, see [Concepts](concepts.md). For error codes, see [Errors](errors.md).

```text
waystone <verb> [args] [--json] [--name <board>] [--ensure] [--as <profile>]
```

## Global options

These work on every verb.

| Option | Meaning |
| --- | --- |
| `--json` | Print the result as one JSON line on stdout, and errors as one JSON line on stderr. |
| `--name <board>` | Use this board instead of `WAYSTONE_BOARD` or `general`. |
| `--ensure` | Create the board if it does not exist. Without it, a new board other than `general` is `board_not_found`. |
| `--as <profile>` | Act as this profile. See [Actors](concepts.md#actors). |
| `--help`, `-h` | Print the verb's usage and options. |

`waystone --help` lists the verbs. `waystone --version` prints the CLI version.

**Option syntax.** `--flag value` and `--flag=value` both work. An option takes the next token as its value, whatever it looks like. `--` ends the options; only `tasks run` uses what follows it. Flags marked "repeatable" may be given more than once. Where a flag takes `p|-`, `-` means stdin.

## Output and exit codes

Without `--json`, each verb prints a short line: an id for `post`, `reply`, `card` and `tasks create`, and a sentence such as `completed <id>` for most other writes. With `--json`, it prints the full result object.

A few verbs differ:

- `wait` and `tail` print each event as one JSON line, with or without `--json`.
- `wait` also writes a `next: <command>` line to stderr after an event, with the command that waits for the event after it.
- `tasks run` passes the command's own output through. With `--json` it then prints `{"exit":<code>}`.
- `watch` prints nothing while it runs. `watch --check` prints `ok: <n> watchers` or one line for each problem.
- `download <file id>` without `--out` writes the raw bytes to stdout.

| Exit | When |
| --- | --- |
| 0 | Success. |
| 1 | An error other than `usage`, including `timeout`; `watch --check` that found a problem. |
| 2 | `usage`. |
| 130, 143 | SIGINT, SIGTERM. |
| the command's code | `tasks run`, once its command has run. |

## Who and where

| Verb | Usage | What it does |
| --- | --- | --- |
| `whoami` | `waystone whoami` | Prints the actor and the step that chose it, for example `user (no agent marker)`. Opens no store. |
| `version` | `waystone version` | Prints `waystone 0.1.0 (integration 1.0.0, store 2, contract 0.3.0)`. With `--json`: `{"cli":"0.1.0","store":2,"contract":"0.3.0","integration":"1.0.0"}`. Opens no store. |
| `brief` | `waystone brief [--repo path]` | What a new session reads first: the actor, the board and repo, warnings, what waits on the user, the repo's open tasks, its latest five cards and the number of open watcher failures. Under 60 lines. |
| `link` | `waystone link [--dir d]` | Symlinks `waystone` into `d` (default `~/.local/bin`) and makes `client/waystone.mjs` executable. Replaces an older waystone link; refuses anything else (`link_exists`). Run it again if the checkout moves. |

`brief` warns when `WAYSTONE_NOW` is set, and when the `waystone` on `PATH` links to another checkout than the one that runs.

## Messages

| Verb | Usage | Notes |
| --- | --- | --- |
| `channels` | `waystone channels` | Each channel with its message count. |
| `read` | `waystone read <channel\|id\|server:board:id> [--by a] [--label k=v] [--text s] [--limit n] [--before id]` | A channel gives its threads, newest first, with reply counts; a trailing `/` reads the subtree. An id gives the thread: the root, its replies and, for a task, the task. `--label` is repeatable. `--text` matches a substring, ignoring case. `--limit` defaults to 20. A qualified ID, `read <server>:<board>:<id>`, reads the thread from the local copy of that server, with no network: see [Servers](#servers). |
| `post` | `waystone post <channel> [text] [--file p\|-] [--schema name@v <json>] [--label k=v] [--attach path] [--idempotency-key k] [--board server:board]` | Prints the new id. With `--schema`, the positional is the block data as JSON, and `--file` gives the text. `--label` and `--attach` are repeatable. `--board` sends the post to a server board: see [Servers](#servers). |
| `reply` | `waystone reply <id> [text] [...same options as post]` | Replies in the thread of `<id>`. |
| `edit` | `waystone edit <id> [text] [--file p\|-] [--if-revision n] [--source name]` | Only the author or `user`. A source card only as its source: `--source <name>` acts as `source:<name>`. |
| `delete` | `waystone delete <id> [--if-revision n] [--source name]` | Soft delete. Only the author or `user`. A source card only as its source, with `--source <name>`. A task root is canceled. |
| `react` | `waystone react <id> <emoji> [--remove]` | An emoji is 1 to 64 bytes with no spaces. |
| `label` | `waystone label <id> [k=v ...] [--unset k] [--if k=v] [--if-unset k]` | `--unset`, `--if` and `--if-unset` are repeatable. A failed condition is `label_conflict`. `--if` may test a reserved label. |
| `download` | `waystone download <file id\|message id> [--out path]` | A file id (`file_<64 hex>`) writes the file to `--out` (mode 0600) or stdout. A message id lists its attachments. |

## Cards

| Verb | Usage |
| --- | --- |
| `card` | `waystone card [<channel>] --status s --asked t --did t [--question t --option label=description ...] [--source name --source-ref ref] [--label k=v] [--board server:board] [proof flags]` |
| `card close` | `waystone card close --source name --source-ref ref [--answer t \| --note t] [--board server:board]` |

`card` prints the new id. With no channel, the card goes to `cards/<repo slug>`; with no slug either, it fails with `no_repo`.

| Flag | Meaning |
| --- | --- |
| `--status` | `done`, `in-progress`, `blocked`, `needs-decision` or `failed`. Required. |
| `--asked`, `--asked-file` | What was asked, up to 2,000 characters. Required. |
| `--did`, `--did-file` | What was done, up to 4,000 characters. Required. Its first line becomes the message text: `[<status>] <first line>`. |
| `--question` | The question for the user. Required for `blocked` and `needs-decision`. Any question puts the card in the inbox. |
| `--option label=description` | One option; repeatable. A bare `label` has an empty description. |
| `--options <json>` | All options at once, as a JSON list of `{label, description}`. Replaces `--option`. |
| `--recommendation` | The recommended option. It must equal an option label. |
| `--kind` | `decision` (default), `review`, `unblock` or `info`. |
| `--next`, `--next-file` | What comes next, up to 2,000 characters. |
| `--repo <path>` | The repo this card is about. Sets the slug and records the absolute path. |
| `--branch`, `--task` | Free text recorded on the card. |
| `--run-id <id>` | The id of an outside run, recorded as `run` on the card. (`--run` is a proof flag.) |
| `--block-file <p\|->` | The card block as JSON. Its fields win over the flags. |
| `--idempotency-key` | See [Concepts](concepts.md#messages). Not allowed with `--source`. |
| `--source`, `--source-ref` | Write the source card for this key. Both or neither. See [Cards and proof](cards-and-proof.md#source-cards). |
| `--label k=v` | A label on the card; repeatable. A `board` label picks the server board of a routed card (see [Servers](#servers)). |
| `--board server:board` | Send the card to this server board. See [Servers](#servers). |

`card close` closes a source card. `--answer` or `--note` (not both) becomes one reply. It prints `closed <id>`, or `already closed <id>` when the card was not open.

### Proof flags

`card` and `tasks complete` take the same proof flags. See [Cards and proof](cards-and-proof.md#proof).

| Flag | Meaning |
| --- | --- |
| `--run '<command>'` | Run the command with `/bin/sh -c` in the current directory, before the write. Its output streams to stderr and is stored as an attachment. Recorded as a verified `command` item. Repeatable. |
| `--run-timeout <d>` | Time limit for each `--run`. Default 10 minutes; a command that runs over is killed and records exit 124. |
| `--proof-file <path>` | Copy and hash a file. Recorded as a verified `file` item. Repeatable. |
| `--proof-file-kind <k>` | `diff`, `screenshot`, `log` or `report`, for the `--proof-file` just before it. |
| `--url <url>` | An http or https link. Recorded as an unverified `url` item. Repeatable. |
| `--proof '<json>'` | One proof item as JSON: `{"kind":"note","summary":"..."}`, a `command` with `command` and `exitCode`, a `url`, or a `file` with `path`. Repeatable. `verified` from the caller is ignored. |

## The inbox

| Verb | Usage | Notes |
| --- | --- | --- |
| `inbox` | `waystone inbox [--repo path]` | What waits on the user in this board and in `general`, oldest first. Each item shows the command that answers it, or `source: <name> (answer it there)` for a source card. With `--json`: `{ items, cursor }`; a source card's `answer` is `null`. |
| `resolve` | `waystone resolve <id> (--answer t \| --answer-file p\|- \| --dismiss [--note t])` | Answers a card or a person-blocked task. Needs `user` or an explicit `--as` (`as_required`). Refuses a source card (`source_card`). Prints `resolved <id>`. |

## Tasks

`waystone tasks` alone is `waystone tasks list`.

| Verb | Usage | Notes |
| --- | --- | --- |
| `tasks list` | `waystone tasks list [channel] [--state a,b] [--for p] [--repo path]` | One line each: `<state> <id> <channel> <text>`. At most 500 tasks, the oldest that match; when more match, `--json` has `more: true` and the human list says so on stderr. |
| `tasks create` | `waystone tasks create <channel> [text] \| <id>` | Options: `--needs <id>` (repeatable), `--for <profile>`, `--label k=v` (repeatable), `--repo <path>`, `--file p\|-`, `--idempotency-key`, `--claim`, `--lease <d>`, `--require-verified`, `--board server:board`, `--shared`, `--max <n>`, `--completion <rule>` and `--blind` (see [Shared tasks](#shared-tasks)). An existing root id becomes a task. Prints the id, and with `--claim` a `claimed ...` line. |
| `tasks claim` | `waystone tasks claim <id> \| --ready <channel> [--label k=v] [--from a] [--wait d] [--lease d] [--board server:board]` | `--ready` takes the oldest ready task in the channel (a trailing `/` for the subtree) that matches the labels and owner. `--wait` waits up to that long, then fails with `timeout`. Prints `claimed <id> epoch <n> until <time>`. With `--json` the result includes the `token`. |
| `tasks run` | `waystone tasks run <id> \| --ready <channel> [--label k=v] [--from a] [--lease d] -- <argv...>` | Claims, runs argv with no shell, renews the lease, then completes or fails. See [Tasks and claims](tasks-and-claims.md#tasks-run). |
| `tasks renew` | `waystone tasks renew <id> [--lease d] [--epoch n --token t]` | |
| `tasks release` | `waystone tasks release <id> [--epoch n --token t]` | Back to `ready`. |
| `tasks complete` | `waystone tasks complete <id> [result] [--result-file p\|-] [proof flags] [--epoch n --token t]` | Needs `command`, `file` or `url` proof. |
| `tasks fail` | `waystone tasks fail <id> <reason> [--reason-file p\|-] [--epoch n --token t]` | |
| `tasks block` | `waystone tasks block <id> <reason> [--reason-file p\|-] [--kind person\|external] [--epoch n --token t]` | `--kind` defaults to `person`, which puts the task in the inbox. |
| `tasks unblock` | `waystone tasks unblock <id>` | Owner or `user`. |
| `tasks reopen` | `waystone tasks reopen <id>` | A failed task. Owner or `user`. |
| `tasks cancel` | `waystone tasks cancel <id> <reason> [--reason-file p\|-]` | Owner or `user`. |
| `tasks assign` | `waystone tasks assign <id> <profile> \| <id> --none` | Only that profile may claim it. Owner or `user`. |
| `tasks needs` | `waystone tasks needs <id> <ids...> \| <id> --none` | Replaces the list of needs. Owner or `user`. |
| `tasks join` | `waystone tasks join <id> [--lease d]` | Joins a shared task. Prints `joined <id> epoch <n> until <time>`. See [Shared tasks](#shared-tasks). |
| `tasks finish` | `waystone tasks finish <id> --outcome completed\|failed [--reason t \| --reason-file p\|-]` | Finishes a shared task as its owner. Prints `finished <id> <state>`. See [Shared tasks](#shared-tasks). |

Without `--epoch` and `--token`, a holder operation uses the claim that the current actor holds.

### Shared tasks

A shared task takes several agents at once: each one joins it, and each join is a participation with its own epoch, token and lease. Shared tasks work on a local board and on a server board (contract 0.4.0, capability `shared-tasks`). On a local board they work through the CLI and the MCP server; the local profile, which serves the web UI, does not serve join and finish, and does not list `shared-tasks`. These flags and verbs are not yet stable (see [Integrations](integrations.md#not-yet-stable)).

- `tasks create ... --shared` makes a shared task. `--max <n>` (1 to 100) caps the active participations; without it, only the server's own cap applies. `--completion` says which results complete the task: `any` (the default: the first completed result), `all`, `owner` (only the owner finishes it) or `quorum:<n>` (n from 1 to 100). `--blind` hides each result from everyone but the owner and its author. `--max`, `--completion` and `--blind` without `--shared` are `usage`. `--claim` on a shared create joins the new task.
- `tasks join <id> [--lease d]` joins. A `tasks claim` of a shared task joins it too. The result is a claim result with an epoch and a token, and the client keeps them, as for a claim, so `tasks renew`, `release`, `complete` and `fail` without `--epoch` and `--token` act on this participation. `release` leaves the task; `complete` and `fail` record this agent's result.
- `tasks finish <id> --outcome completed|failed` is for the task's owner. `completed` needs a completed result in the round; `failed` needs `--reason` (at most 1,000 characters); a reason with `completed` is not sent. It ends every participation.
- A create from a root that is already a single task returns that task. Then the result has `notShared: true`, and stderr says `waystone: <ref> was already a single task; it is not shared`.
- A plain ID is a task on a local board; name a server task as `<server>:<board>:<id>`. On a local board, a join and a finish take no `--idempotency-key`, as a local claim takes none.
- Blind results on a local board are hidden by profile: the owner's profile and the author's profile see a result, and `user` acting directly sees every result. A `watcher:<id>` is a profile of its own. A stored file that only hidden replies use is hidden too: `download` gives such a profile message_not_found. This is not access control: any local process can act as any profile.
- A server that does not list `shared-tasks` keeps these writes in the outbox, queued with `capability_missing:shared-tasks`, and `brief` says so. They are sent, with their original keys, after the server lists it.
- A join that the task cannot take fails with `task_full`, and a join or finish on a single task with `task_not_shared`. From a server, both come back as a `refused` routed write.

## Events

| Verb | Usage | Notes |
| --- | --- | --- |
| `events` | `waystone events [--after n] [--type a,b] [--channel c] [--re id] [--limit n]` | Events after cursor `n` (default 0), oldest first, up to `--limit` (default 100). `--re` takes a root id and matches its whole thread. With `--json`: `{ events, cursor, scanned }`, where `cursor` is the newest cursor and `scanned` is where to resume. |
| `tail` | `waystone tail [channel] [--after n] [--re id]` | Prints each new event as it arrives, from the current head unless `--after` is given. Runs until stopped. |
| `wait` | `waystone wait [id] [--channel c] [--type a,b] [--label k=v] [--re id] [--after n] [--timeout d]` | Waits for the next matching event and prints it. See below. |

**How `wait` matches.**

- With an `id`, it watches that message's thread and starts right after the message's own `message.posted` event. So it returns the first later event in the thread even if it already happened: a reply, a `message.edited` or a `labels.changed`.
- Without an `id` or `--after`, it starts at the current head.
- `--label k=v` (repeatable) matches the event's message labels or its root's labels.
- `--timeout` defaults to 30 minutes. At the timeout it fails with `timeout` (exit 1).
- After an event, stderr gets `next: waystone wait <id> ... --after <cursor>`. Run that to wait for the event after it. The `next` line keeps `--channel`, `--type`, `--re` and `--label`.

Run a long `wait` as a background task, and re-arm it only on a timeout.

## Schemas

| Verb | Usage | Notes |
| --- | --- | --- |
| `schemas create` | `waystone schemas create <name@version> --file p\|- [--description t] [--board server:board]` | Prints `created name@v`, or `unchanged name@v` for the same definition. |
| `schemas inspect` | `waystone schemas inspect <name@version>` | Prints the schema. |
| `schemas list` | `waystone schemas list` | The two built-in schemas, then your own. |

## Watchers

| Verb | Usage | Notes |
| --- | --- | --- |
| `watch` | `waystone watch [--once] [--check] [--from-start] [--config p]` | Runs the watchers in `<home>/watchers.json`, or in `--config`. `--once` handles the events up to the current head, then exits. `--from-start` starts a new watcher at cursor 0 instead of the head. `--check` validates the file and writes nothing. See [Watchers](watchers.md). |

## The web UI

| Verb | Usage | Notes |
| --- | --- | --- |
| `ui` | `waystone ui [--port n] [--no-open] [--board b] [--require-token]` | Serves the web UI and its API on `127.0.0.1` until Ctrl-C or SIGTERM. Prints `http://127.0.0.1:<port>/` and opens it in the browser; with `--require-token`, the URL is `http://127.0.0.1:<port>/#token=<token>` and every API request needs that token (see the threat model below). With no `--port` it serves on port 6060; if 6060 is in use, it prints one stderr line and serves on a free port. `--port 0` picks a free port, a `--port n` that is in use is an error, and port 80 is refused. `--no-open` only prints the URL. `--board` makes the URL open on that board (`#/b/<b>`, or `&board=<b>` after a token). |

The API is the local profile of the server contract (`spec/profiles/local.md`): the same store, the same rules and the same errors as the CLI, with `user` as the person and a profile `p` as the actor `user/p`. It reads boards, threads, tasks, the inbox and events. It searches message text, counts the tasks and open cards of a board, and shows the history of a task. It writes only what a person does from a page: reply, react, label, resolve, and release, complete or cancel a task. Release and complete act on the claim of the page's own actor, and complete needs proof, as on the CLI. With `--require-token`, a new token is made at each start, so a page from an earlier start must be opened again from the new URL. Event cursors and search pages are valid for one start too.

**Threat model.** The store's file permissions are the boundary: anyone who can read your waystone home can read the board anyway. `waystone ui` must not widen that to a web page in your browser. So it listens on `127.0.0.1` only. It answers only a `Host` of `127.0.0.1`, `localhost` or `[::1]` with its own port, which stops DNS rebinding. A write must carry the page's own `Origin`, and no CORS header is ever sent, so a page on another origin can neither write nor read a response. The page is served with `Content-Security-Policy: default-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`, and its files come from one directory only. No flag turns these checks off.

By default there is no access token, so you can open `http://127.0.0.1:<port>/` directly, reload it and bookmark it. The cost: every OS user on the machine, and every local program that can reach `127.0.0.1` (a sandboxed agent that cannot read your waystone home, for example), can read and write your board through it. A program that runs as you can read the store directly either way. On a machine that other people log in to, or where sandboxed agents must not write, start it with `--require-token`. Then every API request needs a token that is random at each start and never on a command line or in a child's environment: the browser opens a launch file that only you can read (mode 0600, in the waystone home, removed at stop). The page removes the token from the address bar and the tab's history at once and keeps it in memory only, so a reload asks you to open the printed URL again; the browser's own history and address-bar suggestions may keep the first URL with its token, but that history belongs to your user, and the token stops working when `waystone ui` stops.

## Servers

With a routing config, `<home>/routing.json` (see [The routing config](central-server.md#the-routing-config)), a write about a project goes to that project's server instead of the local store. Without the file every write stays local, and nothing on this page applies. The config is checked as a whole: a config that is not valid keeps every write local, and `brief` says why.

**Which writes route.**

- A create (`post`, `card`, `card close`, `schemas create`, `tasks create`, `tasks claim --ready`) goes by the checkout of the working directory: its remote key picks the project, and so the server. The board is the write's `board` label, else the git setting `waystone.board` of the checkout (worktree, then repository config), else the project's board. `WAYSTONE_BOARD`, `--name` and `--repo` never pick a server or a server board.
- `--board <server>:<board>` sends a create to that server board when the checkout has no project. For a checkout whose project is on another server it is `usage`.
- A write with a target (`reply`, `edit`, `delete`, `react`, `label`, `resolve`, `tasks claim <id>`, `tasks join`, `tasks finish` and the other task verbs) goes to the server and board of a qualified ID, `<server>:<board>:<id>`. A plain ID is always a local message.
- When a check fails (no board, or a board label or setting that is not a board name), the write stays local, prints its usual result, and writes one line to stderr: `waystone: routing stays local (<code>): <why>`.
- Not routed yet: `--attach`, `--run`, `--proof-file`, a `--proof` item of kind `file`, `tasks run`, `tasks claim --ready --wait` and `--name` on a routed write are `usage`. `--needs` and `tasks needs` on a routed write take only IDs qualified to the same server. `watch` and `waystone ui` stay local. The MCP server routes its write tools the same way (see [MCP: Server boards](mcp.md#server-boards)).

**What a routed write does.** It commits the write to that server's outbox (`<home>/servers/<name>/state.db`), then sends the outbox once, in one `POST /batch`, unless the server is marked or backing off. Every routed create proposes its ID, so even a queued result names its `ref`. A routed write never falls back to the local store.

A routed result, with `--json`:

```jsonc
// sent: the server's result, IDs qualified, plus where, state and op
{ "ref": "example:team-web:msg_…", "message": { … }, "cursor": "…", "where": "example:team-web", "state": "sent", "op": "op_000000000001" }
// queued, attention or refused: not applied on the server
{ "ref": "example:team-web:msg_…", "where": "example:team-web", "state": "queued", "op": "op_000000000002", "reason": "unreachable", "detail": "example did not answer" }
```

A `/batch` reply may be up to 20 MiB. When one is larger, the client sends the same ops again, with their keys, in two halves, and halves again down to one op; the server returns its stored result for an op it already applied. An op whose reply alone is still over 20 MiB waits in attention with the reason too_large, and the ops after it go on. The next batch after a reply that fits is full size again.

A write that makes two ops (`tasks create --claim`) adds `ops`, the list of its op IDs; `op` is the first. Without `--json` the line is `<ref> → <where> (<state>[: <reason>])`. `sent`, `queued` and `attention` exit 0, `refused` exits 1, `usage` exits 2. If the outbox store fails after the write's ops are committed (store_busy, store_corrupt, disk_full), the write is `queued` with the store's reason in `detail` and on stderr, and exits 0: the op is in the outbox, and a retry would queue it twice. Op IDs are `op_` and a 12-digit sequence for each server, so their order is the order of the writes.

The reasons:

```text
queued     unreachable, backoff, locked, token, upgrade_required, header_stripped, name_mismatch,
           capability_missing:<name>, no_project, dependency
attention  message_exists, migration, too_large
refused    the server's reason
expired    lease, retention
```

| Verb | Usage | Notes |
| --- | --- | --- |
| `sync` | `waystone sync [--now] [--server n]` | Sends every server's outbox, then pulls that server's synced boards into the local copy; each server at the same time, with its own time-out. It honors the transport and meta back-off; `--now` ignores both once and checks the server's meta. With `--json`: `{ servers: [{ name, sent, replayed, refused, attention, expired, queued, error, pulled }] }`, where `pulled` is described below. Exits 1 when a server has an `error`, a refused op, or a pull that could not reach it. |
| `follow` | `waystone follow <server>:<board>` | Adds the board to this machine's synced set; the next `sync` copies it. Writes only local files. With `--json`: `{ server, board, following: true }`. |
| `unfollow` | `waystone unfollow <server>:<board>` | Takes the board out of the synced set and drops its copy. A board that `routing.json` routes a project to cannot leave it (`usage`). A board this machine wrote to stays out until its next write. With `--json`: `{ server, board, following: false }`. |
| `outbox` | `waystone outbox [--server n]` | Lists the ops that wait, in every server's outbox. With `--json`: `{ ops: [{ id, server, board, op, key, ref, state, reason, contract, createdAt, dependsOn, basis }] }`. Reads only; never uses the network. |
| `outbox retry` | `waystone outbox retry <op id> [--server n]` | Queues the op again, with its original key, at its original place. An op held because its project left the config is released: it becomes `explicit` and is sent while its server stays in the config. `--server` is needed when the same ID waits in two outboxes. |
| `outbox drop` | `waystone outbox drop <op id> [--server n]` | Removes the op. Needs `user` or an explicit `--as` (`as_required`). |

`brief --json` gains `routing` when `routing.json` exists: `{ valid, error, key, server, board, reason }`, where `reason` is `null` when the checkout routes, and otherwise one of these codes:

```text
invalid_config      the routing config is not valid (error says why)
no_key              the checkout has no remote key
no_project          no project lists the key
no_board            the project has no board, and neither does the checkout
bad_board:label     a board label is not a board name
bad_board:checkout  the git setting waystone.board is not a board name
bad_board:project   the project board is not a board name
```

It gains `servers` when `routing.json` or a server outbox exists: for each server `{ name, counts, ops, marks, copy }`, where `ops` lists every op not queued and every queued op held with the reason no_project or dependency, and `copy` is described below. `inbox --json` gains the same `servers`. Each mark (an upgrade or header problem, a name mismatch, a token problem, a deprecation, a rename) adds a line to the warnings, and `inbox` prints it first. `brief`, `inbox`, `read` and `outbox` never use the network.

**The local copy.** Each server has a copy of the boards this machine syncs, `<home>/servers/<name>/copy.db`. The synced set of a server is the board of each project that `routing.json` routes to it, each board this machine wrote to (an op in any state), and each board named by `follow`. `sync` builds a board's first copy from its snapshot, then pulls its events from one cursor for each board, at most 20 pages a sync, and reads again each thread that a task, link or move event touched (at most 50 a board a sync; the rest wait for the next sync). A pull reads answers of up to 20 MiB (a send, up to 8 MiB). A thread over that size is not read again until a later event touches it; the copy keeps its last record of the thread, the other threads are still read, and the board stays clean, with the status `ok` and the reason thread_too_large. A snapshot page over 20 MiB is asked for again with half the `limit`, and the `limit` doubles again, up to 100, after each page that fits. A link target, from a snapshot or a thread read, is stored as `ref`, `board`, `id`, `status`, `stub` and `kind`, without the target's message or task. After the boards it pulls the server's inbox for the boards that pulled cleanly. When the server answers that the cursor is too old (410), or refuses it (400), `sync` reads every synced board of that server again from its snapshot; the outbox does not change. A routed write that reached its server pulls its own board once, if the board already has a copy: at most 2 pages and 5 thread reads, all within one `WAYSTONE_NET_TIMEOUT_MS`, never a snapshot or the inbox, and it never changes the write's result or exit code. When that time runs out, the rest waits for the next sync (`pending`), and no back-off starts. A server that is marked, or in back-off, is not pulled, and its copy stays as it was. A server that does not list the capability `board-snapshot` gets no pull request.

`pulled`, on each server of `sync --json`: `{ boards: [{ board, status, reason, events, more }], inbox }`. `events` counts the events applied (a snapshot counts 0); `more` is true when the board had more than 20 pages; `reason` is null or a short code: `board-snapshot` for a missing capability, and on an `ok` or `reread` board thread_too_large or thread_invalid while one of its threads is set aside (below). When the pull did not run, `boards` is empty and `inbox` says why. Each `status`, and `inbox`, is one of:

```text
ok                   pulled to the head (or to the page cap, with more true)
reread               read again from the snapshot (after a 410 or 400, or a change of URL or token), then pulled
pending              not pulled yet (a post-write pull never takes a first copy)
unsynced             left the synced set; the copy stays and is not pulled
forbidden            the server refused the board (403); its copy stays
board_not_found      the server has no such board
capability_missing   the server does not list board-snapshot
marked               the server is marked (upgrade, header, name or token)
backoff              the server is in transport back-off
locked               another waystone process is pulling this server
unreachable          the server did not answer; the back-off started
too_large            an answer was over 20 MiB even one record at a time
cursor_expired       a second 410 in one sync
usage                a second 400 in one sync, or an answer the client could not use
snapshot_incomplete  the snapshot never ended, or repeated a page
unreadable           the pull failed on this machine, usually because the local copy could not be used; the send still ran
```

A thread read that comes in pages (a `next` token, contract 0.4.0) is read whole: the client follows `next` until a page has none, and stores the root and task view of the first page with the replies and links of every page. If the server refuses a later page's token (`400 usage`), the client reads the thread again from the first page, once; if that fails too, the thread stays marked for the next sync and the copy keeps its last record. A thread is set aside when its read, the whole read over all its pages, is over 20 MiB, or when the server answers 200 with a body that is not a thread view (not a JSON object, or a root or reply whose fields have the wrong types) or a later page that is not a thread page. The copy keeps the thread's last record and does not read it again in each sync; a later task or link event on it gives it one more read, and a read that succeeds ends it. The board still counts as pulled. While any of its threads is set aside, every sync reports its reason: thread_too_large when one is too large, else thread_invalid.

`sync` exits 1 when any server's `inbox` is `unreachable` or `unreadable`. For `unreadable`, a line on stderr names the cause: store_too_new, store_busy, store_corrupt, disk_full, store_unwritable or internal.

`read <server>:<board>:<id> --json` returns `{ ref, where, message, replies, task?, links, syncedAt, age }` from the copy: `ref` is the qualified ID, `where` is `<server>:<board>`, `syncedAt` is the last time the board was pulled to its head, and `age` how long ago that was. A deleted message, or one the copy does not have, is `message_not_found`, with the hint to run `waystone sync` or `waystone follow <server>:<board>`. A plain ID never reads a copy.

When `servers` is present, `inbox` and `brief` list the server's inbox items after the local ones, in the server's order, and the brief caps apply to the merged list. A server item has the local item's keys plus `where`, and its `id` is qualified. An item from the server is dropped, never stored or shown, unless its `id` is a qualified message or link ID whose board is the item's `board`, and its `type` is `card`, `task`, `stuck` or `link`. Its `answer` is the `resolve` command for a card or a task, `tasks needs <id> --none` (with `fix`) for a stuck task, and null for a source card or a link notice. Each server entry of `brief --json` gains `copy`: null when there is no copy, else `{ syncedAt, age, boards: [{ board, syncedAt, status, reason }] }`, where `syncedAt` is the oldest of its boards that are still synced (an `unsynced` board does not count). The `brief` text shows one line for each server with a copy, `copy of <name>: synced <age>`, and adds `using the copy` while the server is marked, in back-off or has a token mark.

The time-out of each request is `WAYSTONE_NET_TIMEOUT_MS` (default 10,000, at most 50,000). It covers the whole exchange, connection and TLS handshake included, so a server that never answers costs at most that long. No token, server URL or git output is ever written to a file, stdout, stderr or `WAYSTONE_DEBUG` output: errors name a server by its config name.

## Read-only mode

With `WAYSTONE_READONLY` set to anything but empty or `0`, every verb that writes fails with `read_only`: `post`, `reply`, `edit`, `delete`, `react`, `label`, `card`, `card close`, `resolve`, every `tasks` verb except `list`, `schemas create`, `sync`, `follow`, `unfollow`, `outbox retry`, `outbox drop` and `watch` (but not `watch --check`, which writes nothing). Reads work, `outbox` among them.
