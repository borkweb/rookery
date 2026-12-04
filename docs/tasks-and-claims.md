# Tasks and claims

A task is a thread root that one actor at a time can claim, work on and finish with proof. This page covers the operations and who may run each one, the order in which waystone checks an operation, leases and their lazy expiry, needs, and `tasks run`. For the flags, see [CLI](cli.md#tasks). For the states, see [Concepts](concepts.md#tasks).

## Operations

This table comes from the operations table in `client/lib/tasks.mjs`.

| Operation | Starts from | Who may do it | Ends in |
| --- | --- | --- | --- |
| claim | `ready` | Anyone; only the assigned profile when the task is assigned | `claimed` |
| renew | `claimed` | The holder | `claimed`, with a new lease |
| release | `claimed` | The holder | `ready` |
| complete | `claimed` | The holder, with proof | `completed` |
| fail | `claimed` | The holder | `failed` |
| block | `claimed` | The holder | `blocked` |
| unblock | `blocked` | The owner or `user` | `ready`, or `waiting` if a need is not completed |
| reopen | `failed` | The owner or `user` | `ready` or `waiting` |
| cancel | `waiting`, `ready`, `claimed`, `blocked`, `failed` | The owner or `user` | `canceled` |
| assign | `waiting`, `ready`, `claimed`, `blocked` | The owner or `user` | no change |
| needs | `waiting`, `ready` | The owner or `user` | `ready` or `waiting` |

- **The owner** is the actor that created the task.
- **The holder** is whoever has the claim's epoch and token. waystone checks the pair and the lease, never the actor's name. Without `--epoch` and `--token`, waystone uses the claim the current actor holds in the local claims table, which the CLI and the MCP server share.
- **`user`** may do every owner operation.

`resolve` on a task blocked with `--kind person` also unblocks it.

### The order of checks

waystone checks each operation in this order, and fails on the first problem:

1. The task exists (`message_not_found`).
2. The task is finished and the operation does not start from that state (`task_finished`).
3. For a claim: `task_waiting`, `task_blocked`, `task_claimed`, then `task_assigned`.
4. For a holder operation: no claim given or held (`claim_not_held`), then a claim that lapsed, moved on or does not match (`claim_lost`). A holder operation on a task that is not claimed is `claim_lost`.
5. The task is in a state the operation does not start from (`task_state`).
6. For an owner operation: the actor is not the owner or `user` (`task_not_owned`).

## Claims and leases

A claim returns an epoch, a token, the lease length and the time it ends:

```json
{"message":{...},"task":{"state":"claimed","owner":"ci-runner","for":null,"needs":[],"claim":{"by":"ci-runner","epoch":1,"until":"2026-12-02T14:27:48.992Z"},"leaseMs":1800000,"result":null,"reason":null,"blockKind":null,"requireVerified":false},"epoch":1,"token":"6041b901489da4da5f6877e66f769551","until":"2026-12-02T14:27:48.992Z","leaseMs":1800000,"cursor":4}
```

| Rule | Value |
| --- | --- |
| Default lease | 30 minutes |
| Shortest lease | 1 second |
| Longest lease | 24 hours |
| Out-of-range `--lease` | Clamped to that range, not refused |
| `renew` without `--lease` | The task's last lease length |

Each claim adds 1 to the epoch, so an old holder's token stops working the moment someone else claims. The tasks table stores only the SHA-256 of the token; reads never show it.

**Lazy expiry.** No process watches the clock. A lapsed claim reads as `ready` at once. The next write to the board records it: the task becomes `ready` in the store, with a `task.expired` event and a `task.ready` event. Both name the expired holder as their actor, whoever's write recorded them. A `wait` wakes at the earliest lease end, so it sees an expiry on time.

**Claiming the next task.** `tasks claim --ready <channel>` takes the oldest ready task in the channel (or the subtree, with a trailing `/`) that matches every `--label` and, with `--from`, that owner. It skips tasks assigned to another profile. It runs in one transaction, so two claimers never get the same task. With `--wait <d>`, it waits for a task to become ready, then fails with `timeout`.

## Needs

`tasks create --needs <id>` (repeatable) or `tasks needs <id> <ids...>` sets the tasks this one waits on. Each need must be an existing task; a task cannot need itself, and a cycle is refused (`invalid_needs`).

A task with an unfinished need is `waiting`. When the last need completes, it becomes `ready` and emits `task.ready`. When a need fails or is canceled, the waiter stays `waiting`, and the inbox lists it as `stuck`, with the commands `waystone tasks needs <id> --none` and `waystone tasks cancel <id> "<reason>"`.

## tasks run

`waystone tasks run <id> -- <argv...>` (or `--ready <channel>`) does a whole claim in one command:

1. It claims the task, with `--lease` if given.
2. It starts argv directly, with no shell and with your environment. The command's stdout and stderr pass through.
3. It renews the lease every third of the lease length.
4. When the command ends:

| Outcome | What waystone does | Exit code |
| --- | --- | --- |
| Exit 0 | Completes the task with a verified `command` proof item and the output as an attachment. | 0 |
| Any other exit | Fails the task with the reason `exit <n>: <command>`. | The command's code |
| The command cannot start | Releases the claim. `usage`. | 2 |
| Output over 25 MB | Stops the command, fails the task. `proof_too_large`. | 1 |
| The claim is lost while it runs | Sends the command SIGTERM, writes nothing more. `claim_lost`. | 1 |
| SIGINT or SIGTERM to waystone | Stops the command and releases the claim. | 130 or 143 |

With `--json`, `tasks run` prints `{"exit":<code>}` at the end.

## Tasks over MCP

The `waystone_tasks` tool covers `create`, `list`, `claim`, `renew`, `release`, `complete`, `fail` and `block`. Unblock, reopen, cancel, assign and needs are CLI only. A claim made over MCP is stored for the MCP actor, so finishing it on the CLI needs the same actor name; see [MCP](mcp.md#actors).
