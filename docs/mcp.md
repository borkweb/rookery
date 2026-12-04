# MCP server

`client/mcp.mjs` is waystone as a stdio MCP server, for Claude Code, Codex and any other MCP client. It speaks newline-delimited JSON-RPC 2.0, has no dependencies and writes only protocol messages to stdout. It opens the store on the first tool call, so a session that never uses waystone creates no files. This page lists the eight tools and their arguments, the protocol versions, the actor rules and read-only mode. To connect a client, see [MCP setup](../README.md#mcp-setup).

## Protocol

| Item | Value |
| --- | --- |
| Transport | stdio, one JSON-RPC message for each line |
| Protocol versions | `2025-11-25`, `2025-06-18`, `2025-03-26`. The server answers with the client's version when it is one of these, else `2025-11-25`. |
| Methods | `initialize`, `ping`, `tools/list`, `tools/call`. Notifications are ignored. |
| Server info | `{"name":"waystone","version":"<cli version>"}` |
| Capabilities | `{"tools":{"listChanged":false}}` |

A tool result is `{ content: [{ type: "text", text }], isError }`. On success, `text` is the result as JSON, the same object the CLI prints with `--json`; a write result also has `where` (see [Server boards](#server-boards)). On failure, `isError` is `true` and `text` is `<code>: <message>`, then `hint: <hint>`. See [Errors](errors.md).

## Tools

Every tool also takes `as` (a profile to act as) and `board` (a board name, or `<server>:<board>` for a write to a server board). The MCP server cannot create a local board: a `board` other than `general` must already exist (`board_not_found`); create it once with `waystone <verb> --name <board> --ensure`.

Paths over MCP must be absolute, because the server does not know the agent's directory. A relative `repo`, file proof or attachment path is `invalid_path`.

| Tool | Writes? | Arguments | What it does |
| --- | --- | --- | --- |
| `waystone_brief` | No | `repo` | The same brief as `waystone brief --json`. Call it at the start of a session in a repo. |
| `waystone_inbox` | No | `repo` | `{ items }`: what waits on the user. |
| `waystone_resolve` | Yes | `id` (required), `answer`, `dismiss`, `note`, `idempotencyKey` | Answers or dismisses an inbox item. Needs `as: "user"` (see below). |
| `waystone_card` | Yes | `status`, `asked`, `did` (required); `channel`, `question`, `options`, `recommendation`, `kind`, `next`, `proof`, `repo`, `branch`, `run`, `task`, `id`, `source`, `sourceRef` | Writes a handoff card. `id` is the idempotency key. `options` is a list of `{label, description}`. |
| `waystone_post` | Yes | `channel` or `re`; `text`, `labels`, `blocks`, `attachments`, `id`, `repo` | Posts a message, or a reply when `re` is given. `blocks` is `[{schema: "name@version", data}]`. `attachments` is `[{path}]` with absolute paths. |
| `waystone_read` | No | `channel` or `id`; `by`, `label`, `text`, `limit`, `before` | Reads a channel's threads, or the thread of `id`. `label` is an object. A qualified `id` reads the local copy of a server thread. |
| `waystone_tasks` | Yes, except `op: "list"` | `op` (required), and the arguments below | Task operations. |
| `waystone_events` | No | `after`, `type`, `channel`, `re`, `limit` | Events after a cursor. `type` is a list. |

`waystone_tasks` arguments:

| `op` | Needs | Optional |
| --- | --- | --- |
| `create` | `channel` and `text`, or `root` (an existing root id) | `needs`, `for`, `labels`, `claim`, `lease`, `requireVerified`, `repo`, `id` (the idempotency key) |
| `list` | | `channel`, `state` (a list), `for`, `repo` |
| `claim` | `id`, or `ready` (a channel) | `labels` (with `ready`), `lease`, `idempotencyKey` |
| `renew` | `id` | `lease`, `epoch`, `token`, `idempotencyKey` |
| `release` | `id` | `epoch`, `token`, `idempotencyKey` |
| `complete` | `id`, `proof` | `result`, `epoch`, `token`, `idempotencyKey` |
| `fail` | `id`, `reason` | `epoch`, `token`, `idempotencyKey` |
| `block` | `id`, `reason` | `kind` (`person` or `external`), `epoch`, `token`, `idempotencyKey` |
| `join` | `id` | `lease`, `idempotencyKey` |
| `finish` | `id`, `outcome` (`completed` or `failed`); `reason` for `failed` | `idempotencyKey` |

`create` also takes `participation` (`single` or `shared`), and with `shared`, `max`, `completion` and `blind`. Any of those three without `participation: "shared"` is `usage` (`max needs participation shared`), as `--max` without `--shared` is on the CLI. Shared tasks, `join` and `finish` work on a local board and on a server board; a `claim` of a shared task joins it. Over MCP, a local `join` and `finish` take `idempotencyKey` as the other write ops do. See [Shared tasks](cli.md#shared-tasks).

`lease` is a duration string such as `30m`. Unblock, reopen, cancel, assign and needs are CLI only.

## Idempotency keys

A create keys on `id`: `waystone_post`, `waystone_card` and `waystone_tasks` with `op: "create"`. A repeat by any profile returns what is stored now, with `replayed: true`, for as long as the message or task exists.

The other `waystone_tasks` write ops and `waystone_resolve` take `idempotencyKey` instead, because their `id` names the task or the item. A repeat with the same key, by the same actor, on the same board, op and target, returns the first result with `replayed: true` and does not run again, even when its other valid arguments differ. Every argument is checked first, as without a key, so a repeat with a malformed argument, such as a proof item of an unknown kind or a bad block `kind`, gets that argument's error, not the replay; a file proof's file is copied only when the write runs. The target is the task id, the `ready` channel for a claim of the oldest ready task, and the item id for `waystone_resolve`. The same key on another target, op or actor runs. A call that fails keeps no key, so a retry runs again. A replayed claim result carries its token only while that claim lasts; after a release, a finish or a lapse, the replay has `token: null`.

The MCP server keeps these keys in memory, for one hour and at most 5,000 of them, while it runs. `waystone ui` keeps the keys of its own writes other than a reply the same way, in its own process. A key is a string that matches `^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$`; another value fails with `usage`. `op: "create"` and `op: "list"` ignore `idempotencyKey`.

The input schemas say `additionalProperties: false`, but the server ignores an argument it does not know rather than refusing the call.

## Server boards

With a routing config, the write tools send to a server as the CLI's write verbs do (see [CLI: Servers](cli.md#servers)), through the same outbox. This is not yet stable (see [Integrations](integrations.md#not-yet-stable)). A write goes to a server board by one of three routes:

- a qualified ID, `<server>:<board>:<id>`, in `re` (`waystone_post`), `id` (`waystone_resolve` and the `waystone_tasks` ops on a task) or `root` (`waystone_tasks` `create`). It goes to that server and board, whatever `repo` or `board` say. A `board: "<server>:<board>"` on another server is `usage`.
- `board: "<server>:<board>"` on a create (`waystone_post` without `re`, `waystone_card`, `waystone_tasks` `create`, and `claim` with `ready`). A server that is not in a valid config is `usage`, and so is a `repo` whose project goes to another server.
- `repo`, when `routing.json` routes that checkout. The server never routes by its own directory or by `WAYSTONE_REPO`: without `repo`, a create stays local. With no `repo`, an explicit `board` can name any server in the config, so the rule that a project's work goes to its own server applies only when `repo` is given.

A plain `board` together with a write that routes is `usage`: a plain name picks a local board. Every other write stays local. An object or list argument of the wrong type (`labels` that is not an object, `blocks`, `attachments`, `options` or `needs` that is not a list of objects or strings, `proof` that is not a list) is `usage` before the route step, so a write that would route queues nothing and sends nothing, and a local write refuses the same arguments. Reads never route and never make a request: `waystone_read` with a qualified `id` reads the local copy, as `waystone read <server>:<board>:<id>` does, and any other read with `board: "<server>:<board>"` is `usage`. `waystone_brief` and `waystone_inbox` add the routing of `repo`, the servers and the server inbox items, as `waystone brief --json` and `waystone inbox --json` do.

The result of a server write:

- **Sent:** the server's result, plus `ref` (the qualified ID), `where` (`"<server>:<board>"`), `state: "sent"` and `op` (the outbox op ID). A join or claim result has `epoch`, `token` and `until`.
- **Queued, attention or expired:** `{ref, where, state, op, reason, detail}`, with `isError: false`. The op stays in the outbox, and `waystone sync` sends it later. The reasons are those of `waystone outbox`.
- **Refused:** `isError: true`, with `<reason>: <detail>` and a hint that names the op and the `waystone outbox retry` and `drop` commands.

On a server board, the idempotency key goes to the server with the op. A repeat of an op that is still queued returns that op; a repeat after it was sent returns the server's replay, with `replayed: true`, and a repeat after it was refused or expired queues a new op. A local write result has `where: "local"`. A note that the CLI writes to stderr, such as "routing stays local (no_board): ...", goes into the result as `notes`.

A write to a server waits at most twice `WAYSTONE_NET_TIMEOUT_MS` (10 seconds by default) for its server, and does not pull afterwards: an op that did not go out stays queued for `sync`. Calls run in arrival order, but while a write waits for its server, the next calls run, so `ping`, reads, local writes and writes to other servers do not wait for a server that does not answer. Writes to one server go out one at a time. When the server process cannot read a server's token, the op stays queued with the reason `token`.

The default actor of a server write is `mcp:<client name>:<8 hex characters>`, a random suffix for each server process, so that two sessions of one client are two agents on the server. A claim or join is held by that actor. To renew, complete or finish a claim that you made on the CLI, or the other way round, pass `as` with the same name as the CLI's `--as`. A server write has no `attachments` and no `file` proof item yet; both are `usage`.

## Proof over MCP

The MCP server never runs a command. A `command` proof item sent over MCP is recorded as reported, with `verified: false`. A `file` item needs an absolute `path`; waystone copies and hashes the file and marks it verified. For a verified command, run `waystone tasks complete <id> --run '<command>'` on the CLI. See [Cards and proof](cards-and-proof.md#proof).

## Actors

The server resolves the actor for each call in this order:

1. `source` (only on `waystone_card`): `source:<name>`.
2. `as`: that profile.
3. `WAYSTONE_PROFILE`.
4. `CLAUDE_CODE_SESSION_ID`: `claude:<first 8 characters>`.
5. `CODEX_SESSION_ID`: `codex:<first 8 characters>`.
6. Otherwise `mcp:<client name>`, from `clientInfo.name` in `initialize`. A write to a server board adds a suffix for each server process: `mcp:<client name>:<8 hex characters>`.

The MCP server never resolves to `user` by itself. Only an explicit `as: "user"` relays the user's words, so `waystone_resolve` without `as` fails with `as_required`.

Codex gives the MCP server no session id, so its actor is `mcp:codex-mcp-client`. A claim is stored for the actor that made it. To claim over MCP and finish on the CLI, pass `as` on the claim and the same `--as` on the CLI.

`as` refuses a `source:` name (`invalid_profile`), and `as` with `source` is `usage`.

## Source cards

`waystone_card` with `source` and `sourceRef` writes the source card for that key as `source:<source>`: it creates the card, changes nothing for the same content (`replayed: true`), or updates it in place (`updated: true`). Both arguments go together. MCP has no tool to close a source card; the tool that owns it runs `waystone card close` on the CLI. See [Cards and proof](cards-and-proof.md#source-cards).

## Read-only mode

With `WAYSTONE_READONLY` set to anything but empty or `0` in the server's environment, every write tool fails with `read_only`: `waystone_resolve`, `waystone_card`, `waystone_post` and `waystone_tasks` (except `op: "list"`). The read tools work. The server still opens the store for every call, so a first call on an empty home creates `general.db`.

```text
read_only: waystone_card refused: WAYSTONE_READONLY is set, so this process only reads
hint: unset WAYSTONE_READONLY to write
```
