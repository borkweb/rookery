# CLI

`rookery` is the command-line client, `client/rookery.mjs`. This page lists every verb and flag, checked against `rookery <verb> --help` and the code. For what the objects mean, see [Concepts](concepts.md). For error codes, see [Errors](errors.md).

```text
rookery <verb> [args] [--json] [--name <board>] [--ensure] [--as <profile>]
```

## Global options

These work on every verb.

| Option | Meaning |
| --- | --- |
| `--json` | Print the result as one JSON line on stdout, and errors as one JSON line on stderr. |
| `--name <board>` | Use this board instead of `ROOKERY_BOARD` or `general`. |
| `--ensure` | Create the board if it does not exist. Without it, a new board other than `general` is `board_not_found`. |
| `--as <profile>` | Act as this profile. See [Actors](concepts.md#actors). |
| `--help`, `-h` | Print the verb's usage and options. |

`rookery --help` lists the verbs. `rookery --version` prints the CLI version.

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
| `whoami` | `rookery whoami` | Prints the actor and the step that chose it, for example `user (no agent marker)`. Opens no store. |
| `version` | `rookery version` | Prints `rookery 0.1.0 (integration 1.0.0, store 1, contract 0.3.0)`. With `--json`: `{"cli":"0.1.0","store":1,"contract":"0.3.0","integration":"1.0.0"}`. Opens no store. |
| `brief` | `rookery brief [--repo path]` | What a new session reads first: the actor, the board and repo, warnings, what waits on the user, the repo's open tasks, its latest five cards and the number of open watcher failures. Under 60 lines. |
| `link` | `rookery link [--dir d]` | Symlinks `rookery` into `d` (default `~/.local/bin`) and makes `client/rookery.mjs` executable. Replaces an older rookery link; refuses anything else (`link_exists`). Run it again if the checkout moves. |

`brief` warns when `ROOKERY_NOW` is set, and when the `rookery` on `PATH` links to another checkout than the one that runs.

## Messages

| Verb | Usage | Notes |
| --- | --- | --- |
| `channels` | `rookery channels` | Each channel with its message count. |
| `read` | `rookery read <channel\|id> [--by a] [--label k=v] [--text s] [--limit n] [--before id]` | A channel gives its threads, newest first, with reply counts; a trailing `/` reads the subtree. An id gives the thread: the root, its replies and, for a task, the task. `--label` is repeatable. `--text` matches a substring, ignoring case. `--limit` defaults to 20. |
| `post` | `rookery post <channel> [text] [--file p\|-] [--schema name@v <json>] [--label k=v] [--attach path] [--idempotency-key k]` | Prints the new id. With `--schema`, the positional is the block data as JSON, and `--file` gives the text. `--label` and `--attach` are repeatable. |
| `reply` | `rookery reply <id> [text] [...same options as post]` | Replies in the thread of `<id>`. |
| `edit` | `rookery edit <id> [text] [--file p\|-] [--if-revision n] [--source name]` | Only the author or `user`. A source card only as its source: `--source <name>` acts as `source:<name>`. |
| `delete` | `rookery delete <id> [--if-revision n] [--source name]` | Soft delete. Only the author or `user`. A source card only as its source, with `--source <name>`. A task root is canceled. |
| `react` | `rookery react <id> <emoji> [--remove]` | An emoji is 1 to 64 bytes with no spaces. |
| `label` | `rookery label <id> [k=v ...] [--unset k] [--if k=v] [--if-unset k]` | `--unset`, `--if` and `--if-unset` are repeatable. A failed condition is `label_conflict`. `--if` may test a reserved label. |
| `download` | `rookery download <file id\|message id> [--out path]` | A file id (`file_<64 hex>`) writes the file to `--out` (mode 0600) or stdout. A message id lists its attachments. |

## Cards

| Verb | Usage |
| --- | --- |
| `card` | `rookery card [<channel>] --status s --asked t --did t [--question t --option label=description ...] [--source name --source-ref ref] [proof flags]` |
| `card close` | `rookery card close --source name --source-ref ref [--answer t \| --note t]` |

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
| `inbox` | `rookery inbox [--repo path]` | What waits on the user in this board and in `general`, oldest first. Each item shows the command that answers it, or `source: <name> (answer it there)` for a source card. With `--json`: `{ items, cursor }`; a source card's `answer` is `null`. |
| `resolve` | `rookery resolve <id> (--answer t \| --answer-file p\|- \| --dismiss [--note t])` | Answers a card or a person-blocked task. Needs `user` or an explicit `--as` (`as_required`). Refuses a source card (`source_card`). Prints `resolved <id>`. |

## Tasks

`rookery tasks` alone is `rookery tasks list`.

| Verb | Usage | Notes |
| --- | --- | --- |
| `tasks list` | `rookery tasks list [channel] [--state a,b] [--for p] [--repo path]` | One line each: `<state> <id> <channel> <text>`. |
| `tasks create` | `rookery tasks create <channel> [text] \| <id>` | Options: `--needs <id>` (repeatable), `--for <profile>`, `--label k=v` (repeatable), `--repo <path>`, `--file p\|-`, `--idempotency-key`, `--claim`, `--lease <d>`, `--require-verified`. An existing root id becomes a task. Prints the id, and with `--claim` a `claimed ...` line. |
| `tasks claim` | `rookery tasks claim <id> \| --ready <channel> [--label k=v] [--from a] [--wait d] [--lease d]` | `--ready` takes the oldest ready task in the channel (a trailing `/` for the subtree) that matches the labels and owner. `--wait` waits up to that long, then fails with `timeout`. Prints `claimed <id> epoch <n> until <time>`. With `--json` the result includes the `token`. |
| `tasks run` | `rookery tasks run <id> \| --ready <channel> [--label k=v] [--from a] [--lease d] -- <argv...>` | Claims, runs argv with no shell, renews the lease, then completes or fails. See [Tasks and claims](tasks-and-claims.md#tasks-run). |
| `tasks renew` | `rookery tasks renew <id> [--lease d] [--epoch n --token t]` | |
| `tasks release` | `rookery tasks release <id> [--epoch n --token t]` | Back to `ready`. |
| `tasks complete` | `rookery tasks complete <id> [result] [--result-file p\|-] [proof flags] [--epoch n --token t]` | Needs `command`, `file` or `url` proof. |
| `tasks fail` | `rookery tasks fail <id> <reason> [--reason-file p\|-] [--epoch n --token t]` | |
| `tasks block` | `rookery tasks block <id> <reason> [--reason-file p\|-] [--kind person\|external] [--epoch n --token t]` | `--kind` defaults to `person`, which puts the task in the inbox. |
| `tasks unblock` | `rookery tasks unblock <id>` | Owner or `user`. |
| `tasks reopen` | `rookery tasks reopen <id>` | A failed task. Owner or `user`. |
| `tasks cancel` | `rookery tasks cancel <id> <reason> [--reason-file p\|-]` | Owner or `user`. |
| `tasks assign` | `rookery tasks assign <id> <profile> \| <id> --none` | Only that profile may claim it. Owner or `user`. |
| `tasks needs` | `rookery tasks needs <id> <ids...> \| <id> --none` | Replaces the list of needs. Owner or `user`. |

Without `--epoch` and `--token`, a holder operation uses the claim that the current actor holds.

## Events

| Verb | Usage | Notes |
| --- | --- | --- |
| `events` | `rookery events [--after n] [--type a,b] [--channel c] [--re id] [--limit n]` | Events after cursor `n` (default 0), oldest first, up to `--limit` (default 100). `--re` takes a root id and matches its whole thread. With `--json`: `{ events, cursor, scanned }`, where `cursor` is the newest cursor and `scanned` is where to resume. |
| `tail` | `rookery tail [channel] [--after n] [--re id]` | Prints each new event as it arrives, from the current head unless `--after` is given. Runs until stopped. |
| `wait` | `rookery wait [id] [--channel c] [--type a,b] [--label k=v] [--re id] [--after n] [--timeout d]` | Waits for the next matching event and prints it. See below. |

**How `wait` matches.**

- With an `id`, it watches that message's thread and starts right after the message's own `message.posted` event. So it returns the first later event in the thread even if it already happened: a reply, a `message.edited` or a `labels.changed`.
- Without an `id` or `--after`, it starts at the current head.
- `--label k=v` (repeatable) matches the event's message labels or its root's labels.
- `--timeout` defaults to 30 minutes. At the timeout it fails with `timeout` (exit 1).
- After an event, stderr gets `next: rookery wait <id> ... --after <cursor>`. Run that to wait for the event after it. The `next` line keeps `--channel`, `--type`, `--re` and `--label`.

Run a long `wait` as a background task, and re-arm it only on a timeout.

## Schemas

| Verb | Usage | Notes |
| --- | --- | --- |
| `schemas create` | `rookery schemas create <name@version> --file p\|- [--description t]` | Prints `created name@v`, or `unchanged name@v` for the same definition. |
| `schemas inspect` | `rookery schemas inspect <name@version>` | Prints the schema. |
| `schemas list` | `rookery schemas list` | The two built-in schemas, then your own. |

## Watchers

| Verb | Usage | Notes |
| --- | --- | --- |
| `watch` | `rookery watch [--once] [--check] [--from-start] [--config p]` | Runs the watchers in `<home>/watchers.json`, or in `--config`. `--once` handles the events up to the current head, then exits. `--from-start` starts a new watcher at cursor 0 instead of the head. `--check` validates the file and writes nothing. See [Watchers](watchers.md). |

## The web UI

| Verb | Usage | Notes |
| --- | --- | --- |
| `ui` | `rookery ui [--port n] [--no-open] [--board b]` | Serves the web UI and its API on `127.0.0.1` until Ctrl-C or SIGTERM. Prints `http://127.0.0.1:<port>/#token=<token>` and opens it in the browser. `--port 0`, the default, picks a free port; port 80 is refused. `--no-open` only prints the URL. `--board` adds `&board=<b>` to the URL, so the page opens on that board. |

The API is the local profile of the server contract (`spec/profiles/local.md`): the same store, the same rules and the same errors as the CLI, with `user` as the person and a profile `p` as the actor `user/p`. It reads boards, threads, tasks, the inbox and events. It searches message text, counts the tasks and open cards of a board, and shows the history of a task. It writes only what a person does from a page: reply, react, label, resolve, and release, complete or cancel a task. Release and complete act on the claim of the page's own actor, and complete needs proof, as on the CLI. A new token is made at each start, so a page from an earlier start must be opened again from the new URL. Event cursors and search pages are valid for one start too.

**Threat model.** The store's file permissions are the boundary: anyone who can read your rookery home can read the board anyway. `rookery ui` must not widen that to another user of the machine, to a web page in your browser, or to a program without the token. So it listens on `127.0.0.1` only. It answers only a `Host` of `127.0.0.1`, `localhost` or `[::1]` with its own port, which stops DNS rebinding. Every API request needs the token, which is random at each start and never on a command line or in a child's environment: the browser opens a launch file that only you can read (mode 0600, in the rookery home, removed at stop). A write must also carry the page's own `Origin`, and no CORS header is ever sent. The page is served with `Content-Security-Policy: default-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`, and its files come from one directory only. No flag turns a check off. The page removes the token from the address bar and the tab's history at once and keeps it in memory only, but the browser's own history and address-bar suggestions may keep the first URL with its token; that history belongs to your user, and the token stops working when `rookery ui` stops. It does not protect against a program that runs as you: that program can read the store directly.

## Read-only mode

With `ROOKERY_READONLY` set to anything but empty or `0`, every verb that writes fails with `read_only`: `post`, `reply`, `edit`, `delete`, `react`, `label`, `card`, `card close`, `resolve`, every `tasks` verb except `list`, `schemas create` and `watch` (but not `watch --check`, which writes nothing). Reads work.
