# MCP server

`client/mcp.mjs` is rookery as a stdio MCP server, for Claude Code, Codex and any other MCP client. It speaks newline-delimited JSON-RPC 2.0, has no dependencies and writes only protocol messages to stdout. It opens the store on the first tool call, so a session that never uses rookery creates no files. This page lists the eight tools and their arguments, the protocol versions, the actor rules and read-only mode. To connect a client, see [MCP setup](../README.md#mcp-setup).

## Protocol

| Item | Value |
| --- | --- |
| Transport | stdio, one JSON-RPC message for each line |
| Protocol versions | `2025-11-25`, `2025-06-18`, `2025-03-26`. The server answers with the client's version when it is one of these, else `2025-11-25`. |
| Methods | `initialize`, `ping`, `tools/list`, `tools/call`. Notifications are ignored. |
| Server info | `{"name":"rookery","version":"<cli version>"}` |
| Capabilities | `{"tools":{"listChanged":false}}` |

A tool result is `{ content: [{ type: "text", text }], isError }`. On success, `text` is the result as JSON, the same object the CLI prints with `--json`. On failure, `isError` is `true` and `text` is `<code>: <message>`, then `hint: <hint>`. See [Errors](errors.md).

## Tools

Every tool also takes `as` (a profile to act as) and `board` (a board name). The MCP server cannot create a board: a `board` other than `general` must already exist (`board_not_found`); create it once with `rookery <verb> --name <board> --ensure`.

Paths over MCP must be absolute, because the server does not know the agent's directory. A relative `repo`, file proof or attachment path is `invalid_path`.

| Tool | Writes? | Arguments | What it does |
| --- | --- | --- | --- |
| `rookery_brief` | No | `repo` | The same brief as `rookery brief --json`. Call it at the start of a session in a repo. |
| `rookery_inbox` | No | `repo` | `{ items }`: what waits on the user. |
| `rookery_resolve` | Yes | `id` (required), `answer`, `dismiss`, `note` | Answers or dismisses an inbox item. Needs `as: "user"` (see below). |
| `rookery_card` | Yes | `status`, `asked`, `did` (required); `channel`, `question`, `options`, `recommendation`, `kind`, `next`, `proof`, `repo`, `branch`, `run`, `task`, `id`, `source`, `sourceRef` | Writes a handoff card. `id` is the idempotency key. `options` is a list of `{label, description}`. |
| `rookery_post` | Yes | `channel` or `re`; `text`, `labels`, `blocks`, `attachments`, `id` | Posts a message, or a reply when `re` is given. `blocks` is `[{schema: "name@version", data}]`. `attachments` is `[{path}]` with absolute paths. |
| `rookery_read` | No | `channel` or `id`; `by`, `label`, `text`, `limit`, `before` | Reads a channel's threads, or the thread of `id`. `label` is an object. |
| `rookery_tasks` | Yes, except `op: "list"` | `op` (required), and the arguments below | Task operations. |
| `rookery_events` | No | `after`, `type`, `channel`, `re`, `limit` | Events after a cursor. `type` is a list. |

`rookery_tasks` arguments:

| `op` | Needs | Optional |
| --- | --- | --- |
| `create` | `channel` and `text`, or `root` (an existing root id) | `needs`, `for`, `labels`, `claim`, `lease`, `requireVerified`, `repo`, `id` (the idempotency key) |
| `list` | | `channel`, `state` (a list), `for`, `repo` |
| `claim` | `id`, or `ready` (a channel) | `labels` (with `ready`), `lease` |
| `renew` | `id` | `lease`, `epoch`, `token` |
| `release` | `id` | `epoch`, `token` |
| `complete` | `id`, `proof` | `result`, `epoch`, `token` |
| `fail` | `id`, `reason` | `epoch`, `token` |
| `block` | `id`, `reason` | `kind` (`person` or `external`), `epoch`, `token` |

`lease` is a duration string such as `30m`. Unblock, reopen, cancel, assign and needs are CLI only.

The input schemas say `additionalProperties: false`, but the server ignores an argument it does not know rather than refusing the call.

## Proof over MCP

The MCP server never runs a command. A `command` proof item sent over MCP is recorded as reported, with `verified: false`. A `file` item needs an absolute `path`; rookery copies and hashes the file and marks it verified. For a verified command, run `rookery tasks complete <id> --run '<command>'` on the CLI. See [Cards and proof](cards-and-proof.md#proof).

## Actors

The server resolves the actor for each call in this order:

1. `source` (only on `rookery_card`): `source:<name>`.
2. `as`: that profile.
3. `ROOKERY_PROFILE`.
4. `CLAUDE_CODE_SESSION_ID`: `claude:<first 8 characters>`.
5. `CODEX_SESSION_ID`: `codex:<first 8 characters>`.
6. Otherwise `mcp:<client name>`, from `clientInfo.name` in `initialize`.

The MCP server never resolves to `user` by itself. Only an explicit `as: "user"` relays the user's words, so `rookery_resolve` without `as` fails with `as_required`.

Codex gives the MCP server no session id, so its actor is `mcp:codex-mcp-client`. A claim is stored for the actor that made it. To claim over MCP and finish on the CLI, pass `as` on the claim and the same `--as` on the CLI.

`as` refuses a `source:` name (`invalid_profile`), and `as` with `source` is `usage`.

## Source cards

`rookery_card` with `source` and `sourceRef` writes the source card for that key as `source:<source>`: it creates the card, changes nothing for the same content (`replayed: true`), or updates it in place (`updated: true`). Both arguments go together. MCP has no tool to close a source card; the tool that owns it runs `rookery card close` on the CLI. See [Cards and proof](cards-and-proof.md#source-cards).

## Read-only mode

With `ROOKERY_READONLY` set to anything but empty or `0` in the server's environment, every write tool fails with `read_only`: `rookery_resolve`, `rookery_card`, `rookery_post` and `rookery_tasks` (except `op: "list"`). The read tools work. The server still opens the store for every call, so a first call on an empty home creates `general.db`.

```text
read_only: rookery_card refused: ROOKERY_READONLY is set, so this process only reads
hint: unset ROOKERY_READONLY to write
```
