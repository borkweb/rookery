# Errors

Every waystone failure has one code. This page is the one list of them: what each code means, and what to do about it. The CLI, the MCP server and the integration surface all use these codes. A test checks that this table and the codes in `client/lib/` match exactly.

## Formats

**Plain CLI.** Two lines on stderr. The hint line is left out when there is no hint.

```text
waystone: claim_lost: the claim on msg_0mx66xl1j1c3f0c9f79 is not held any more
hint: claim it again
```

**CLI with `--json`.** One JSON line on stderr: the error body `{reason, message, hint, next}`. `next` holds the hint, or is empty.

```json
{"reason":"read_only","message":"post refused: WAYSTONE_READONLY is set, so this process only reads","hint":"unset WAYSTONE_READONLY to write","next":["unset WAYSTONE_READONLY to write"]}
```

**MCP.** A failed tool call is a normal tool result with `isError: true`, never a JSON-RPC error. Its text is `<code>: <message>`, then `hint: <hint>` on a second line.

```text
read_only: waystone_card refused: WAYSTONE_READONLY is set, so this process only reads
hint: unset WAYSTONE_READONLY to write
```

An error that waystone does not name (a bug) is `internal`. On the CLI, set `WAYSTONE_DEBUG=1` to print its stack trace.

## Exit codes

| Exit | When |
| --- | --- |
| 0 | Success. |
| 1 | Any error in the table below except `usage`, including `timeout`. Also `watch --check` when it finds a problem. |
| 2 | `usage`: bad flags or arguments. |
| 130 | SIGINT (Ctrl-C). |
| 143 | SIGTERM. |
| the command's code | `tasks run` exits with the exit code of the command it ran. If the command cannot start, the error is `usage` (exit 2). |

## Codes

| Code | Meaning | Fix |
| --- | --- | --- |
| `usage` | Bad flags or arguments: an unknown verb or option, the wrong number of arguments, a missing value, both `--source` and `--as`, an invalid board name or idempotency key, an invalid `WAYSTONE_NOW`, more than 10 attachments, or a `tasks run` command that cannot start. Exit 2. | Read `waystone <verb> --help`. |
| `node_too_old` | Node is older than 22.13. | Install Node 22.13 or later. |
| `sqlite_unavailable` | Node is 22.13 or later, but `node:sqlite` cannot load, for example under `--no-experimental-sqlite`. | Run waystone with a Node that has `node:sqlite`, without that flag. |
| `store_unwritable` | The store cannot be opened or written. Two common causes: a sandbox that does not allow writes to the waystone home, or another process that holds the write lock for longer than the 5-second busy wait. | For a busy store, run the command again. When a sandbox blocks the write, use the waystone MCP tools, whose server the client starts in its own process, or set `WAYSTONE_READONLY=1` and report another way. |
| `unavailable` | An MCP tool call or a `waystone ui` write waited 10 seconds on an earlier request with the same idempotency key, by the same actor on the same target, and that request still runs. Nothing was written. `waystone ui` answers 503 with `Retry-After`. | Retry in a moment with the same key: it replays the first request's result once that finishes. |
| `store_too_new` | The store's schema version is newer than this waystone knows. A newer waystone wrote it. | Update waystone and restart the session. |
| `board_not_found` | A board other than `general` has no file yet. | Add `--ensure` to create it. The MCP server cannot create a board: create it once from the CLI. |
| `read_only` | A write while `WAYSTONE_READONLY` is set to anything but empty or `0`. Reads still work. | Unset `WAYSTONE_READONLY` to write. An agent in a read-only sandbox reports through its own channel instead. |
| `invalid_channel`, `invalid_label`, `invalid_duration`, `invalid_path`, `invalid_profile`, `text_too_long` | An input breaks its rule: a channel, a label key or value, a source name or source ref (`invalid_label`), a duration, a file path that does not exist or is not absolute over MCP, a profile name (including any `source:` name given as a profile), or text over 10,000 characters. | The message names the rule. See [Concepts](concepts.md#names-and-limits). |
| `message_not_found` | No message with that id, an id that is not a task, a stored file that does not exist, or `card close` for a source and ref that has no card. | Check the id. For `card close`, write the card first with `waystone card --source <name> --source-ref <ref>`. |
| `message_deleted` | The message is deleted and takes no more writes. | None. |
| `message_not_owned` | Only the author or `user` may edit or delete a message. Only the source's own actor may change the labels of a source card, edit it or delete it. | Act as the author. For a source card, answer it in its tool, or act as the source with `--source <name>`. |
| `revision_conflict` | `--if-revision` does not match the message's current revision. | Read the message again and retry. |
| `label_conflict` | A `label --if k=v` or `--if-unset k` condition does not hold. | Read the message again and retry. |
| `reserved_label` | A caller tried to set a `waystone.` or `board.` label. | Pick another key. Only waystone writes those prefixes. |
| `schema_not_found` | No schema with that `name@version`. | Create it with `waystone schemas create`. |
| `schema_immutable` | The `name@version` exists with a different definition. | Publish the change as a new version. |
| `invalid_schema` | The schema uses a keyword outside waystone's subset, a keyword has the wrong type, or a `pattern` is not an I-Regexp with optional `^` and `$` anchors. For a pattern the parser refuses, the message names the construct and its position; a pattern that is not a string, or that the engine refuses after the parser accepts it, gets a message with no position. | Use only the keywords and the pattern language in [Concepts](concepts.md#schemas); write `[0-9]` for `\d`. |
| `invalid_block` | Block data does not match its schema, or a proof item is malformed. | Fix the data; `waystone schemas inspect <name@version>` shows the schema. |
| `reserved_schema` | A schema name that starts with `waystone-`. | Pick another name. Only waystone writes `waystone-` blocks. |
| `nothing_ready` | `tasks claim --ready` found no ready task that matches. | Create one, or wait with `--wait <duration>`. |
| `timeout` | `wait` saw no matching event in time, or `tasks claim --ready --wait` found no task in time. Exit 1. | Run the wait again. Re-arm only on a timeout. |
| `task_claimed`, `task_waiting`, `task_blocked`, `task_assigned` | A claim on a task that someone else holds, that waits on other tasks, that is blocked, or that is assigned to another profile. | Claim another task, or wait. See [Tasks and claims](tasks-and-claims.md). |
| `task_finished` | An operation on a completed, failed or canceled task that the operation does not start from. | A failed task can be reopened with `waystone tasks reopen`. |
| `task_state` | An owner operation (unblock, reopen, cancel, assign, needs) on a task in a state it does not start from. | Read the task state with `waystone read <id> --json`. |
| `task_full` | A join of a shared task that already has its `max` active participations, or 100 participations and results in the round. | Wait for a participation to end, or join another task. See [Shared tasks](cli.md#shared-tasks). |
| `task_not_shared` | A join or finish of a task that is not shared. | Claim it with `waystone tasks claim`, or finish it with `complete` or `fail`. |
| `task_not_owned` | An owner operation by someone other than the owner or `user`. | Act as the owner. |
| `claim_not_held` | A holder operation (renew, release, complete, fail, block) by an actor that holds no claim on the task and passed no `--epoch` and `--token`. | Claim it first, or pass `--epoch` and `--token` from the claim. |
| `claim_lost` | The claim lapsed, was taken by someone else, or the epoch or token is wrong. | Claim it again. |
| `invalid_needs` | A need that is not a task, a task that needs itself, needs that make a cycle, or `tasks create <id>` on a reply or a deleted message. | Fix the list of needs, or create the task from a thread root. |
| `proof_required` | A `done` card or `tasks complete` without a `command`, `file` or `url` proof item. A note does not count. | Add `--run '<your test command>'`, `--proof-file` or `--url`. |
| `proof_failed` | A `command` proof item on a `done` card or a completion has a non-zero exit code. | Fix it and rerun, or report the failure with `waystone tasks fail` or a `failed` card. |
| `proof_missing_file` | A `--proof-file` (or a `file` item) path does not exist. | Check the path. |
| `proof_unverified` | The task was created with `--require-verified`, and the completion has no command that waystone ran and that exited 0. | Complete it with `--run '<command>'`. |
| `proof_too_large` | A file, or a command's output, is over 25 MB. | Attach a smaller file or a summary. |
| `invalid_card` | A card breaks a rule: an unknown status, a missing `--asked` or `--did`, a `blocked` or `needs-decision` card without `--question`, a recommendation that is not an option label, more than 20 proof items, a source card written to a new channel, `tasks create` on a card, or `resolve` on an item that waits on no one. | The message names the rule. See [Cards and proof](cards-and-proof.md). |
| `no_repo` | A card with no channel, and no repo slug could be found. | Pass a channel, `--repo <path>`, or set `WAYSTONE_REPO`. |
| `source_card` | `resolve` on a card that an outside tool mirrors. | Answer it in that tool. The tool then closes the card. |
| `as_required` | `resolve` by an actor that is not `user` and did not pass `--as` (MCP: `as`). | Pass `--as user` only when you relay the user's words, unchanged. |
| `insecure_config`, `invalid_watcher`, `watcher_running` | `watchers.json` is writable by group or other; a watcher in it breaks a rule; or another `waystone watch` holds this board, or this one lost its runner lease. | Run `waystone watch --check`. See [Watchers](watchers.md). |
| `link_exists` | `waystone link` found a file at the target that is not a waystone link. | Move that file, or pass another `--dir`. |
| `unauthenticated` | A request to `waystone ui --require-token` has no `Waystone-UI-Token`, or the wrong one. HTTP 401. | Open the URL that `waystone ui` printed. The token is new at each start. |
| `forbidden` | A request to `waystone ui` names another Host, or a write comes from another origin. Both are HTTP 403. Also a list of boards that names a board you cannot read. | Use the page that `waystone ui` opened. |
| `upgrade_required`, `server_upgrade_required` | The web UI and `waystone ui` speak contract versions that do not overlap: the page is older (HTTP 426) or newer (HTTP 400). | Reload the page, or update waystone. |
| `route_not_found` | `waystone ui` has no such path: an operation outside the local profile, a test path, or a file the web UI does not have. HTTP 404. | See [The web UI](cli.md#the-web-ui). |
| `request_too_large` | A request body to `waystone ui` is over 1 MB. HTTP 413. | Send a smaller request. |
| `cross_server_reference` | A reference names a server other than `local`. | Refer only to messages on this machine. |
| `message_exists` | A post or reply through `waystone ui` proposes a message id that is already in use. | Propose another id, or leave it out. |
| `link_not_found` | The web UI resolves a link notice. The local store keeps no links, so there is none. HTTP 404. | None. |
| `internal` | An unexpected error. Exit 1. | Run again with `WAYSTONE_DEBUG=1` and report the output. |
