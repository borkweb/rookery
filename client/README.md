# The local client

`client/rookery.mjs` is the `rookery` CLI. [docs/cli.md](../docs/cli.md) lists its verbs. This page covers the client's part of wave 2, slice W2-1: it routes a project's writes to that project's server and sends them through an outbox for each server ([CLI: Servers](../docs/cli.md#servers)).

## Modules

| Module | What it does |
| --- | --- |
| `lib/remotekey.mjs` | `remoteKey(url)` turns a git remote URL into its remote key (R-ROUTE-C1). `REMOTE_KEY_RE` is the key grammar. |
| `lib/routing.mjs` | Reads `<home>/routing.json` and checks it as a whole (R-ROUTE-C3). Finds the checkout's key through git, using a fixed environment (R-ROUTE-C2, C4) and the board (R-ROUTE-C6). Reads the three token sources. |
| `lib/outbox.mjs` | Keeps one SQLite outbox for each server, `<home>/servers/<name>/state.db`, with the ops, marks, held claims and the send lock. `sendOutbox` sends it with `POST /batch` and applies the outcome of each answer. Also holds `MIGRATIONS` and `migrateOp`. |
| `lib/routed.mjs` | `ROUTING`, the route kind of each write verb. Builds each routed verb's ops. Implements `sync`, `outbox`, `outbox retry` and `outbox drop`, and the `routing` and `servers` parts of `brief` and `inbox`. |

`cli.mjs` decides the route of a write before any local store opens. With no `routing.json`, no `--board` and no qualified ID, no git runs and the write is exactly as before.

## Rule table

Each W2-1 rule, with the tests that cover it. T wrote the `test_route*`, `test_sync*` and `test_e2e_sync` files, and B wrote `test_outbox_unit.mjs`.

| Rule | Tests |
| --- | --- |
| R-ROUTE-C1 | `R-ROUTE-C1 remote-key vectors`; `R-ROUTE-C1 remote-key vectors with insteadOf, through git`; `F32 secrets never leak, and the key drops user information (R-ROUTE-C1)` |
| R-ROUTE-C2 | `R-ROUTE-C2 the key is the origin URL from the repository config, after insteadOf`; `R-ROUTE-C2 global origin and board are ignored` |
| R-ROUTE-C3 | `R-ROUTE-C3 a routing config that is not valid keeps every write local, and brief says why`; `R-ROUTE-C3 fail closed sends nothing`; `F32 the user name and password of a server URL never go out (R-ROUTE-C3)`; B: `R-ROUTE-C3 a routing config that is not valid names the entry by its position, never by its value` |
| R-ROUTE-C4 | `R-ROUTE-C4 a pin matches the checkout's real path, not a subdirectory, a parent or another worktree` |
| R-ROUTE-C5 | `R-ROUTE-C5 the remote key, read for each write, routes it; ROOKERY_REPO does not`; `R-ROUTE-C5 routing covers every write verb`; `R-ROUTE-C5 a routed write that W2-1 cannot send gets usage, and nothing is queued`; `R-ROUTE-C5 git environment does not route` |
| R-ROUTE-C6 | `R-ROUTE-C6 the board is the label, then rookery.board, then the project; else the write stays local`; `R-ROUTE-C6 ROOKERY_BOARD never chooses a routed board`; `R-ROUTE-C6 linked worktree without worktreeConfig` |
| R-ROUTE-C7 | `R-ROUTE-C7 --board <server>:<board> routes a write with no project, and is refused for a project on another server` |
| R-ROUTE-C8 | `R-ROUTE-C8 a routed result is qualified and shows where it lives; a plain ID resolves locally only`; `R-ROUTE-C8 write result states and exits`. Writes only: reads are W2-2. A local result does not say `local` (see Spec questions). |
| R-ROUTE-C9 | `R-ROUTE-C9 one server down`; `R-ROUTE-C9 a write for one server sends nothing to another server's outbox`; `C8 immediate send is bounded (R-ROUTE-C9)`; `C8 immediate send is bounded when the TLS handshake never answers (R-ROUTE-C9)`; `R-ROUTE-C9 per-server state is private, and a file token must be too (F32)`; `R-ROUTE-C9 concurrent writers`; `R-ROUTE-C9 concurrent writers send each op in exactly one batch`; `R-ROUTE-C9 staggered writers send each op in exactly one batch`; `F13 outbox is durable before send, and a killed send replays (R-ROUTE-C9)`; `R-ROUTE-C9 R-SYNC-C2 e2e: writes queued while the server is down are sent once after it returns`; `R-ROUTE-C9 outcome 503: the send stays queued, and the transport back-off holds the next write and a plain sync`; `R-ROUTE-C9 outcome 429: Retry-After is the minimum of the transport back-off`; `R-ROUTE-C9 outcome success: a success clears the transport back-off and its step`; `R-ROUTE-C9 outcome 307: a redirect is not followed, and the op stays queued`; `R-ROUTE-C9 outcome 401: a token mark that does not block, cleared by the next success`; `R-ROUTE-C9 outcome 403 on the whole batch: sync reports an error and exits 1`; `R-ROUTE-C9 outbox retry releases a no_project hold (ruling 18)`; B: `R-ROUTE-C9 op IDs are op_ and a 12-digit sequence for each store, so string order is commit order`; `R-ROUTE-C9 an op ID that waits in two stores needs --server`; `R-ROUTE-C9 brief and outbox show a project op as held once its project leaves the config, before any send stores it`; `R-ROUTE-C9 the send lock is renewed before each batch, and a send that lost it stops (ruling 19)`; `R-ROUTE-C9 a response body over 8 MB is a transport failure, and the request is destroyed at once` |
| R-ROUTE-C10 | `R-ROUTE-C10 a URL change checks the name again`; `R-ROUTE-C10 rename keeps the outbox`; the mismatch part of `R-ROUTE-C3 fail closed sends nothing` |
| R-SYNC-C1 | Not covered: pull and `410 cursor_expired` are W2-2. |
| R-SYNC-C2 | `R-SYNC-C2 migrateOp returns the op, or attention when it cannot migrate it`; `R-SYNC-C2 an op that cannot be migrated waits in attention; the others are sent with their keys`; `F13 outbox is durable before send, and a killed send replays (R-ROUTE-C9)`; `R-ROUTE-C9 R-SYNC-C2 e2e: writes queued while the server is down are sent once after it returns` |
| R-SYNC-C3 | `R-SYNC-C3 a refused write stays in the outbox with the reason, and later writes still go`; `R-SYNC-C3 outcome op 503: that op stays queued while a later independent op goes`; `R-SYNC-C3 outcome op 424: the op stays queued with dependency`; `R-SYNC-C3 a reply to a refused post is held until a retry of the post is sent`; B: `R-SYNC-C3 a failed send keeps the dependency and capability holds, and their reasons` |
| R-SYNC-C4 | `R-SYNC-C4 a queued claim older than its lease expires and is never sent`; `R-SYNC-C4 a complete behind an expired claim is held until a retry of the claim is sent`; `R-SYNC-C4 a claim older than idempotencyRetentionMs expires, and a retry sends it once`; `R-SYNC-C4 a holder op after a sent claim carries the claim's epoch and token` |
| R-SYNC-C5 | `R-SYNC-C5 a reply to a moved message is retargeted once, with its key; a second message_moved refuses it` |
| R-SYNC-C6 | `R-SYNC-C6 a proposed ID taken on the server holds the post and every op that names it` |
| R-SYNC-C7 | Not covered: a replayed result is applied to no copy, because W2-1 keeps no copies. Copies are W2-2. |
| R-VER-C1 | `R-VER-C1 a version refusal keeps every write for that server in its outbox, in order` |
| R-VER-C2 | `R-VER-C2 the refusal marks the server with its range and side` |
| R-VER-C3 | `R-VER-C3 brief and inbox show the mark with its range, side and hint`; `R-VER-C3 brief --json servers and routing keys` |
| R-VER-C4 | `R-VER-C4 back-off schedule`; `C18 brief, outbox and inbox stay offline, with checks due (R-VER-C4)`; `R-VER-C4 a due check of a marked server that is down makes one meta request, then the back-off holds`; `R-VER-C4 a due check runs inside a transport back-off`; B: `R-VER-C4 the meta back-off is 1, 2, 4 ... 60 minutes; the transport back-off is 30 s doubling to 10 min` |
| R-VER-C5 | `R-VER-C5 an accepted range clears the mark and replays the outbox in order with the original keys` (the server-range branch); B: `R-VER-C5 a contract range accepts the client, or says which side must update`. The "client was updated" branch is not covered (see Spec questions). |
| R-VER-C6 | Not covered: reads from a local copy of a server are W2-2. In W2-1, `brief` and `inbox` show the mark but no copy or copy age. |
| R-VER-C7 | `R-VER-C7 Deprecation and Sunset: the write works, and brief warns with the date` |
| R-VER-C8 | `R-VER-C8 an op whose capability the server does not list stays queued and is not sent`. The `--shared` half is not covered (see Spec questions). |
| R-VER-C9 | `R-VER-C9 a response without Rookery-Contract-Supported is a transport error, not a refusal` |
| R-VER-C10 | `R-VER-C10 the last meta result decides header_stripped, not the refusal body's range (ruling 16)`; `R-VER-C10 a stripped header keeps the mark and sends one probe for each back-off step` |
| R-AUTH-6 | `R-AUTH-6 op agent` |
| R-LOCAL-C1 | `R-LOCAL-C1 sync is a write` |

## Spec questions

Each place where W2-1 departs from the contract, the brief, or the files it was given.

| Topic | What W2-1 does | Why |
| --- | --- | --- |
| R-ROUTE-C8: `local` in a result | A local write's result and its human line are unchanged and do not say `local`. Only a routed result has `where`. | `client/test_integration.mjs` pins the local output, and `INTEGRATION_VERSION` may not change (brief N2). |
| R-ROUTE-C8: brief keys on a fresh home | `brief --json` has `routing` only when `routing.json` exists. `brief --json` and `inbox --json` have `servers` only when `routing.json` or a server outbox exists. | The integration test pins the exact keys of `brief --json` and `inbox --json` (ruling 9). |
| R-ROUTE-C5: every write | The web UI, the MCP server and `watch` stay local. A plain or board-qualified ID is local (R-ROUTE-C8). | Brief "Out of scope". |
| R-ROUTE-C5: uploads | On a routed write, `--attach`, `--run`, `--proof-file`, a `--proof` item of kind `file`, `tasks run` and `tasks claim --ready --wait` are `usage`. | Uploads, `--run` and `tasks run` are a later slice (ruling 13). |
| R-ROUTE-C8: `--needs` | On a routed write, `--needs` and `tasks needs` take only IDs qualified to the same server. Anything else is `usage`. | Ruling 13. |
| R-ROUTE-C6: the `board` label | A routed `post` or `card` also sends its `board` label to the server, as one of its labels. | The label is part of the write. The server needs no rule for it. |
| `routing.reason` | `bad_board:project` can't happen, because R-ROUTE-C3 already makes a config with a bad project board invalid. The check stays as a guard. | Ruling 2 freezes the code. |
| Token sources | A token source that can't be read gives a `token` mark, not an invalid config. `keychain:` off macOS can't be read, so it gives a `token` mark too. | R-ROUTE-C3 lists no token condition (spec review F7). |
| The order of a send | The token is read before `GET /meta`. A token source that can't be read sends no request at all, not even meta. | C14 asks for no request when the server is marked. The brief's step 3 puts the meta check first but doesn't order the token read. |
| 401 | Not a departure. A 401 leaves the op queued and sets a `token` mark that does not block. It starts no transport back-off of its own: the outcomes table names none for 401, so the next write or `sync` tries again, within any back-off that is already running. The mark clears on the next success. | Brief "Sending" steps 3 and 7. |
| Op IDs | An op ID is `op_` and a 12-digit sequence for each server store. The same ID can wait in two outboxes, so `outbox retry` and `outbox drop` need `--server` then, and are `usage` without it. | Ruling 6. |
| R-VER-C3 hint | The client writes the hint itself, from the side: "update the rookery client" for `client`, "the server's operator must update it" for `server`. It never copies the body's `hint`. The fixture `spec/fixtures/upgrade-required.json` words the server hint differently ("ask the server's operator to update it"). | Ruling 14: the rule's own text wins. |
| Token mark `source` | The mark names only the form: `keychain`, `env` or `file`, never the variable, the service or the path. A token reference in none of the three forms gives `unknown`. | Rulings 15 and 17. |
| `header_stripped` | A refusal with `clientVersion: null` is `header_stripped` when the client's last meta result accepts its version. That includes a meta check run earlier in the same send, so the first write's result is `queued` with reason `header_stripped`. | Ruling 16. |
| `outbox retry` of a held op | A project op held with `no_project` becomes an `explicit` op when retried: `outbox --json` shows `basis: "explicit"`, and it is sent while its server stays in the config. | Ruling 18. |
| Requests | Requests go through `node:http` and `node:https` with no keep-alive agent and one deadline for the whole exchange, at which the request is destroyed. `fetch` left undici's own 10 s connect time-out running after its abort, so a stalled TLS handshake kept the process alive for about 10.6 s whatever `ROOKERY_NET_TIMEOUT_MS` was (review C-1). A 3xx is an answer, never followed. A response body over 8 MB is a transport failure, and the request is destroyed at once (review N-2). | C8. |
| Send lock | The holder renews its 60 s lease before each batch, and stops when another process holds the lock. `ROOKERY_NET_TIMEOUT_MS` is capped at 50,000, below the lease. | Ruling 19. |
| `sync` exit | `sync` exits 1 when a server reports an `error` or a refused op. Otherwise it exits 0. | The brief doesn't freeze this exit. |
| R-VER-C5 | Only the server-range branch is tested. The "client was updated" branch needs a client whose contract version changes while the test runs. | Brief "Module seams". |
| R-VER-C8 | The `--shared` half isn't covered. There is no `--shared` flag, because shared tasks are wave 4. | Brief "Sending" step 6. |
| R-VER-C6, R-SYNC-C1, R-SYNC-C7 | Not done in W2-1. | They need pulls and local copies, which are W2-2. |
| Files outside B's list | `docs/configuration.md` gains `ROOKERY_NET_TIMEOUT_MS`, `ROOKERY_JITTER`, `routing.json` and the server stores. `client/test_outbox_unit.mjs` is B's own unit test file, outside B's list and outside T's paths. `client/test_inbox.mjs` counts `sync`, `outbox retry` and `outbox drop` as writes that write no message. | `client/test_package.mjs` requires every variable the code reads in `docs/configuration.md`. The write-verb classifier in `test_inbox.mjs` failed on the new verbs. |
