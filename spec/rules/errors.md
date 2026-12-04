# Error code registry

Contract version 0.4.0. Each error is a response with a non-2xx status and the body in `schemas/error.schema.json`:

```json
{ "reason": "task_claimed", "message": "msg_0mx5... is claimed by alice/claude:1a2b3c4d", "hint": "claim another task, or wait for the lease to lapse", "next": [] }
```

- `reason` is a code from this registry. A client MUST treat a code it does not know as a generic error with the HTTP status (R-VER-7).
- `message` is for people. Its wording is not part of the contract.
- `hint` is a string or `null`. `next` is a list of strings, empty when there is nothing to suggest. The local CLI puts the hint in `next`. A server MAY do the same. Like `message`, the wording of `hint` and `next` is not part of the contract: no rule or fixture compares them, and a client acts only on `reason` and the status.
- Over the MCP endpoint, a waystone error is a tool result with `isError: true` and the text `<reason>: <message>` and, when there is a hint, `\nhint: <hint>` (R-MCP-5).
- A version refusal adds `upgrade`, `contract` and `clientVersion` to the body (R-VER-3).
- An error changes nothing: no row, no event, no idempotency record, no lease change (R-PREC-6).

## Precedence

When a request breaks more than one rule, the server returns the first error in this order (R-PREC-1):

1. **Version:** `upgrade_required`, `server_upgrade_required`. This runs before anything else, even before the server reads the token (R-VER-3). `GET /meta` is exempt.
2. **Authentication:** `unauthenticated`.
3. **Route:** `route_not_found`, including a test-mode endpoint on a server that is not in test mode (R-TEST-2). Route comes after authentication, so on such a server a `/test/` path without a valid token gets `unauthenticated`, exactly as an unknown path does.
4. **Transport limits:** `request_too_large`, `rate_limited`, `unavailable`.
5. **Board:** `board_not_found`.
6. **Board permission for the operation:** `forbidden` (R-PERM-3).
7. **Arguments:** `usage`, `invalid_channel`, `invalid_label`, `invalid_profile`, `text_too_long`, `reserved_label`, `reserved_schema`, `invalid_schema`, `cross_server_reference`, `no_repo`, and `as_required` on resolve. The server validates every argument before it reads any stored row. `invalid_card` and `invalid_block` from validating the shape of a request also belong here.
8. **Idempotency lookup:** a key that is already recorded returns the stored result here, with no error (R-IDEM-2).
9. **Target:** `message_not_found`, `message_moved`, `link_not_found`, and for an events pull, `usage` for an `after` of the right form that names a position the server never reached (R-EVT-5), then `cursor_expired` (R-EVT-13).
10. **Operation:** the order of each family below.

The order for each operation family, from the local code:

| Family | Order after step 9 | Rule |
| --- | --- | --- |
| Task operations | `task_finished`; then for `claim`: `task_waiting`, `task_blocked`, `task_claimed`, then `task_assigned`; for holder operations: `claim_not_held`, then `claim_lost`; for the others: `task_state`, then `task_not_owned`. Then, for `complete`: the proof errors in the order `proof_missing_file`, `invalid_block`, `proof_required`, `proof_failed`, `proof_unverified`. | R-PREC-2, R-PROOF-10 |
| Shared tasks: join and finish | `task_not_shared` (a single task), then `task_finished`; then for `join`: `task_waiting`, `task_claimed` (the actor already has an active participation or a result in this round), `task_full`, then `task_assigned`; for `finish`: `task_state` (no completed result for `completed`), then `task_not_owned`. A finish `reason` over 1,000 code points is `400 usage` at step 7; a fail on a shared task with one is `400 usage` right after `message_not_found` (D-112). Every other operation on a shared task keeps the order of the row above: a claim checks `task_claimed` where a join checks `task_full`, and `block` gets `task_state` after the holder checks. | R-SHARE-4, R-SHARE-6, R-SHARE-8 |
| Task create and needs | `proof_unverified` (`requireVerified` on a server whose policy cannot verify a command), `invalid_needs` (a root that is a reply or deleted, or a need that is missing, the task itself or a cycle), `invalid_card` (a root that is a card), then for create with `claim: true`: `task_waiting` | R-TASK-3, R-TASK-4, R-NEEDS-2 |
| Claim-ready | `nothing_ready` when no ready task matches | R-CLAIM-7 |
| Schema create | `schema_immutable` | R-SCHEMA-2 |
| File upload | `proof_too_large` (the body is over the limit), then `file_hash_mismatch`. Inline MCP content over `maxInlineFileBytes` gets `proof_too_large` with the arguments (step 7). | R-FILE-2, R-MCP-8 |
| Edit and delete | `message_deleted`, `message_not_owned`, `revision_conflict` | R-PREC-3 |
| Label | `message_deleted`, `label_conflict`, then the source card guard (`message_not_owned`) | R-PREC-4 |
| Resolve | `message_deleted`, `source_card`, `invalid_card` (not waiting), `forbidden` (not for you), then the task order for a task item | R-PREC-5 |
| Post, reply, card | `message_deleted` (reply target, or a source card update), `message_not_owned` (a source card update by another actor), `schema_not_found`, `invalid_block`, `proof_missing_file`, `proof_required`, `proof_failed`, `message_exists` | R-PREC-1, R-SOURCE-2 |
| Board snapshot | Step 5 and step 6 apply to the path board: `board_not_found`, then `forbidden` without `read`. Then `limit` and `after` at step 7 (`400 usage`, for an `after` token that the server did not issue for a snapshot of this board too). There is no target error: a token whose last message was deleted or moved still gives the next page | R-SNAP-1, R-SNAP-2 |
| Paged reads | `limit`, `after` and `page` at step 7: `400 usage` for a token that the server did not issue for this read (a task list of this board with the same filters, a thread read or a link list of this root on this board, or search and backlinks as R-SEARCH-2 says). A thread read and a link list then check their root at step 9 as without `after` (`message_not_found`, `409 message_moved`). There is no target error for a token: a token whose last task, reply or link was deleted, moved or removed still gives the next page. `GET /refs` with more than 100 IDs is `400 usage` at step 7 | R-BOUND-2 to R-BOUND-5 |
| Search | Step 5 does not apply: `boards` is a parameter, not the path, so an unknown `boards` entry gets `403 forbidden` at step 6, as an unreadable one does, before any argument error of step 7 | R-SEARCH-2 |
| Batch op | `dependency_failed` (424) for an op whose `dependsOn` names an op that failed or was skipped, before the op's own checks | R-BATCH-9 |
| Card close | `message_not_found` (unknown key), `message_deleted`, `message_not_owned`, then a replay when the card is already closed | R-SOURCE-5 |
| Link remove | `link_not_found`, then `message_not_owned` | R-LINK-8 |
| Link notice resolve | `as_required` with the arguments; then `link_not_found`, then `forbidden` (the notice is not for you) | R-INBOX-10 |
| Move | `board_not_found` and `forbidden` for `to`, `usage` (a reply), `message_deleted`, `message_not_owned` (including a source card moved by anyone but its source actor), `forbidden` (another person's message, without `manage`), `message_exists` (a source card whose key names a card on `to`), `task_claimed`, `revision_conflict` | R-MOVE-2 |

`internal` (500) and `unavailable` (503) can come at any step after step 1, when the server itself fails. Nothing is written (R-PREC-6).

The local design spec lists the task order as "argument errors, `message_not_found`, `task_finished`, `task_waiting`/`task_blocked`/`task_claimed`, `task_assigned`, `claim_lost`, `task_not_owned`". The code adds `task_state` and `claim_not_held`, and puts the holder check before the state check. A holder operation on a `waiting`, `ready` or `blocked` task therefore gets `claim_lost`, not `task_state`. The contract follows the code.

## Server codes

The **Rules** column names the rules in `behavior.md` that produce the code.

### Version and transport

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `upgrade_required` | 426 | The client must upgrade. Its version is below the server's `minimum`, or its major is older than every major the server supports, or the `Waystone-Contract` header is missing or malformed (DEFAULT D-4). The body has `upgrade: "client"`, the range and the version that was sent. The response carries `Upgrade: waystone-contract/<current>` as RFC 9110 requires for 426 (DEFAULT D-5). | R-VER-3, R-VER-4, R-VER-9, R-VER-11 |
| `server_upgrade_required` | 400 | The server is behind. The client's major is newer than every major the server supports. The body has `upgrade: "server"` and the range. The status is 4xx so that no HTTP layer retries it (DEFAULT D-5). | R-VER-3, R-VER-4 |
| `unauthenticated` | 401 | No bearer token, or the server does not accept it. The response carries `WWW-Authenticate: Bearer`. | R-AUTH-1 |
| `route_not_found` | 404 | No such endpoint. A test-mode endpoint on a server that is not in test mode gets this same response, and so does a file that the person may not read, so that the response does not show whether it exists. | R-TEST-2, R-FILE-5, R-FILE-6 |
| `request_too_large` | 413 | The JSON body is larger than the server accepts. | R-BATCH-7 |
| `rate_limited` | 429 | Too many requests. The response carries `Retry-After`. | R-PREC-1 |
| `unavailable` | 503 | The server cannot serve the request now, for example its database is busy past its wait, or a request with the same idempotency key has run longer than 10 seconds (R-IDEM-6). The response carries `Retry-After`. Nothing was written. This is the server form of the local `store_unwritable`. | R-PREC-6, R-IDEM-6 |
| `internal` | 500 | An unexpected error that has no code. Nothing was written, or the step was rolled back. | R-PREC-6 |

### Boards, permissions and identity

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `board_not_found` | 404 | No board with this name on this server. A server never creates a board through the API (DEFAULT D-19). | R-PERM-1 |
| `forbidden` | 403 | The person lacks the board permission that the operation needs, or tries to resolve an item or a link notice that is not for them. | R-PERM-3, R-PERM-4, R-INBOX-7, R-INBOX-10, R-MOVE-2, R-LEASE-7, R-SNAP-1 |
| `invalid_profile` | 400 | A `Waystone-Agent` value, an MCP `as` value, a `for` value or a `from` filter that breaks its grammar, a `Waystone-Agent` value `source:<name>` whose name breaks the source grammar, or an MCP `as` that names a source. Local: a `--as`, a profile or an MCP `as` that starts with `source:`. | R-AUTH-3, R-CLAIM-5, R-MCP-7, R-SOURCE-3 |
| `as_required` | 403 | An agent tried to resolve an item. Only the person acting directly may resolve (DEFAULT D-22). Local: a non-`user` actor without an explicit `--as`. | R-INBOX-8 |
| `cross_server_reference` | 400 | A reference names a different server. Links, needs, moves and replies never cross servers. | R-ID-5, R-LINK-9 |

### Messages, labels and schemas

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `usage` | 400 | A malformed request, or a body that is not I-JSON (R-MSG-14) (and, with status 424, the error of a batch op that `stopOnError` skipped): bad JSON, a missing or wrongly typed field, an invalid idempotency key, more than 10 attachments, a message with no text, block or attachment, a `resolve` with neither answer nor dismiss, `source` without `sourceRef` or the reverse, a card close with both `answer` and `note`, `waystone_card` with both `source` and `as`, or an MCP `waystone_tasks` op that lacks arguments (the message names them). | R-MSG-5, R-MSG-14, R-FILE-4, R-IDEM-1, R-MCP-10, R-SOURCE-1, R-SOURCE-3, R-SOURCE-5, R-BATCH-3, R-BATCH-9, R-SNAP-2 |
| `invalid_channel` | 400 | A channel that breaks the segment grammar or has more than 8 segments. | R-MSG-3 |
| `invalid_label` | 400 | A label key that breaks its grammar, a value over 256 bytes or with a control character, or a source name or source ref that breaks its grammar. | R-LABEL-1, R-SOURCE-1 |
| `reserved_label` | 400 | A caller label under `board.` or `waystone.`. | R-LABEL-2 |
| `text_too_long` | 400 | Text over 10,000 characters (Unicode code points). | R-MSG-4 |
| `message_not_found` | 404 | No message with this ID on this board, a task operation on a message that is not a task, or a card close whose source key names no card. | R-PREC-2, R-MSG-10, R-SOURCE-5 |
| `message_moved` | 409 | The message moved to another board. `next` holds its new qualified ID. | R-MOVE-4 |
| `message_deleted` | 409 | A write to a soft-deleted message. | R-MSG-11, R-SOURCE-2 |
| `message_not_owned` | 403 | An edit or delete by someone other than the author, the author's person or a manager, or the edit, delete or move of a source card by anyone but its source actor. Also: a change to a caller label on a source card, or an update or close of a source card, by anyone but the card's source actor; and the removal of a link by anyone but its creator, their person or a manager, so the source message's author may not remove another person's link. | R-OWN-1, R-SOURCE-2, R-SOURCE-4, R-SOURCE-5, R-LINK-8 |
| `message_exists` | 409 | A proposed message ID is already in use, and the request is not a replay of the write that used it (DEFAULT D-13). Also: a move of a source card to a board on which its key already names a card. | R-ID-2, R-MOVE-2 |
| `revision_conflict` | 409 | `ifRevision` does not match the stored revision. Nothing changed. | R-REV-2 |
| `label_conflict` | 409 | A label condition (`if`, `ifUnset`) failed. Nothing changed. | R-LABEL-4 |
| `schema_not_found` | 422 | A block names a schema that the board does not have. | R-SCHEMA-5 |
| `schema_immutable` | 409 | A schema version exists with a different definition. | R-SCHEMA-2 |
| `invalid_schema` | 400 | A schema definition uses a keyword outside the subset, or a pattern outside the I-Regexp subset. | R-SCHEMA-1, R-SCHEMA-7 |
| `invalid_block` | 422 | Block data that does not match its schema, or a proof item that breaks the proof item rules. | R-SCHEMA-5, R-PROOF-11 |
| `reserved_schema` | 400 | A `waystone-*` schema in a post or reply block, or a new schema under that name. | R-SCHEMA-3 |

### Cards, inbox and links

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `invalid_card` | 422 | A card that breaks a card rule. Also: `resolve` on an item that waits on nobody, a task create on a card, and a source card request from an actor other than `<person>/source:<source>`. | R-CARD-2, R-CARD-5, R-INBOX-9, R-SOURCE-3 |
| `no_repo` | 400 | A card with neither a channel nor a repo slug. Locally: no step of the slug order found one (DEFAULT D-47). | R-CARD-3, R-LOCAL-C3 |
| `source_card` | 409 | `resolve` on a source card. The item is answered in the source tool, which closes the card (DEFAULT D-43). | R-SOURCE-6, R-PREC-5 |
| `link_not_found` | 404 | No link with this ID from this message. | R-LINK-8, R-LINK-7 |

### Outbox

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `dependency_failed` | 424 | A batch op was not applied because an op it names in `dependsOn` failed or was skipped. Only in a batch op result (DEFAULT D-66). | R-BATCH-9, R-SYNC-C3 |

### Events

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `cursor_expired` | 410 | The first event after the `after` cursor is older than the server keeps events for (`limits.eventRetentionMs`), or the cursor is before the watermark of deleted events. Read the boards again by snapshot and continue from each board's first page's cursor (R-SNAP-3, DEFAULT D-63). | R-EVT-13, R-TEST-12, R-SYNC-C1 |

### Tasks, claims and leases

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `nothing_ready` | 409 | `claim-ready` found no ready task that matches. | R-CLAIM-7 |
| `task_claimed` | 409 | The task is claimed: a losing claim in a race, a claim on a held task, or a move of a claimed task. On a shared task: a claim when the task takes no join, a join or claim by an actor that already has an active participation or a result in this round, or a move while a participation is active. | R-CLAIM-2, R-MOVE-3, R-SHARE-4, R-SHARE-13 |
| `task_waiting` | 409 | A claim on a waiting task, or `claim: true` at create on a task that waits. | R-TASK-2, R-TASK-4 |
| `task_blocked` | 409 | A claim on a blocked task. | R-TASK-2 |
| `task_finished` | 409 | An operation on a `completed`, `failed` or `canceled` task that the operation does not start from. | R-TASK-2 |
| `task_assigned` | 403 | A claim by someone the task is not `for`. | R-CLAIM-5 |
| `task_not_owned` | 403 | An owner operation by someone other than the owner, the owner's person or a manager. | R-OWN-2 |
| `task_state` | 409 | An owner operation from a state it does not start from, when the state is not finished. On a shared task also: block, needs while a participation is active, break without the `epoch` of an active participation, and finish `completed` with no completed result. | R-TASK-2, R-SHARE-6, R-SHARE-8, R-SHARE-13 |
| `task_full` | 409 | A join on a shared task that takes no join: `max` participations are active, the completion is `all` and the round has a result, or the round's active participations and results number 100 together (D-112). | R-SHARE-4, R-SHARE-5, R-SHARE-12 |
| `task_not_shared` | 409 | A join or a finish on a single task. Claim it instead, or use the single-task operations. | R-SHARE-4, R-SHARE-8 |
| `claim_not_held` | 409 | A holder operation with no epoch and token, and no held-claim record for this actor. | R-CLAIM-6 |
| `claim_lost` | 409 | A holder operation with a wrong epoch or token, or after the lease lapsed or was broken. Claim again. | R-CLAIM-3, R-LEASE-3, R-LEASE-7 |
| `invalid_needs` | 422 | A need that is not a task, is the task itself, makes a cycle, or does not exist. Also: a task create from a reply or a deleted root, as the local code does. | R-NEEDS-2, R-TASK-3 |

### Proof and files

| Code | HTTP | Meaning | Rules |
| --- | --- | --- | --- |
| `proof_required` | 422 | `complete` or a `done` card with no `command`, `file` or `url` item. | R-PROOF-1 |
| `proof_failed` | 422 | `complete` or a `done` card with a `command` item whose exit code is not 0. | R-PROOF-2 |
| `proof_unverified` | 422 | A `requireVerified` task completed without a verified `command` item that exited 0, or a `requireVerified` task created on a server whose proof policy cannot verify a command. | R-PROOF-7 |
| `proof_missing_file` | 422 | A proof item or attachment names a file ID that the server does not hold, or one that the person may not read (the same answer, so it does not show whether the file exists). Local: a path that does not exist. | R-PROOF-3, R-PROOF-9, R-FILE-4 |
| `proof_too_large` | 413 | A file over 25 MB (26,214,400 bytes), or inline MCP content over `maxInlineFileBytes`. | R-FILE-2, R-MCP-8 |
| `file_hash_mismatch` | 422 | The uploaded bytes do not hash to the SHA-256 in the path. Nothing is stored. | R-FILE-2 |

## Client-only codes

The local waystone emits these codes. A server never returns them. They stay in the registry so that one table covers the local client and the servers, and so that `docs/data-model.md` can point here.

| Code | Local meaning | Server equivalent |
| --- | --- | --- |
| `node_too_old` | Node below 22.13 | none |
| `sqlite_unavailable` | Node without `node:sqlite` | none |
| `store_unwritable` | The local store under `WAYSTONE_HOME`, else `~/.waystone`, cannot be opened or written, or is busy (DEFAULT D-46) | `unavailable` (503) |
| `store_too_new` | The local store's `user_version` is newer than the code | none; the version handshake covers servers |
| `read_only` | A write verb or an MCP write tool while `WAYSTONE_READONLY` is set (DEFAULT D-45) | none; the client refuses before it writes or sends (R-LOCAL-C1) |
| `invalid_duration` | A duration string such as `30x` | none; the wire carries integer milliseconds (R-TIME-2) |
| `invalid_path` | A relative path where an absolute one is needed, or an attachment path that does not exist | none; the wire carries file IDs (R-FILE-4) |
| `timeout` | `wait` or `claim --wait` ran out of time (exit 1) | none; a long-poll that finds nothing returns an empty page (R-EVT-7) |
| `link_exists` | `waystone link` found a file in the way | none |
| `insecure_config`, `invalid_watcher`, `watcher_running` | Watcher configuration (actions `herdr` and `exec` only, DEFAULT D-48) and the runner lease | none; watchers stay local (R-LOCAL-C4) |

The local client also reports the server codes above when it relays a server's refusal, for example `upgrade_required` in `brief` (R-VER-C3).

## Not error codes

A grep of the local source for quoted snake_case words also finds `agent_blocked`, which is a marker that the watcher looks for in herdr output, and `msg_sample`, a sample ID that watcher templates render. Neither is an error code.
