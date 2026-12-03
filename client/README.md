# The local client

`client/rookery.mjs` is the `rookery` CLI. [docs/cli.md](../docs/cli.md) lists its verbs. This page covers the client's part of wave 2. Slice W2-1 routes a project's writes to that project's server and sends them through an outbox for each server. Slice W2-2 pulls the boards a machine syncs into a local copy of each server, which `read <server>:<board>:<id>`, `inbox` and `brief` show offline ([CLI: Servers](../docs/cli.md#servers)).

## Modules

| Module | What it does |
| --- | --- |
| `lib/remotekey.mjs` | `remoteKey(url)` turns a git remote URL into its remote key (R-ROUTE-C1). `REMOTE_KEY_RE` is the key grammar. |
| `lib/routing.mjs` | Reads `<home>/routing.json` and checks it as a whole (R-ROUTE-C3). Finds the checkout's key through git, using a fixed environment (R-ROUTE-C2, C4) and the board (R-ROUTE-C6). Reads the three token sources. |
| `lib/outbox.mjs` | Keeps one SQLite outbox for each server, `<home>/servers/<name>/state.db`, with the ops, marks, held claims and the send lock. `sendOutbox` sends it with `POST /batch` and applies the outcome of each answer. Also holds `MIGRATIONS` and `migrateOp`. |
| `lib/routed.mjs` | `ROUTING`, the route kind of each write verb. Builds each routed verb's ops. Implements `sync` (send, then pull), the post-write pull, `outbox`, `outbox retry` and `outbox drop`, and the `routing` and `servers` parts of `brief` and `inbox`. |
| `lib/copy.mjs` | The local copy of each server, `<home>/servers/<name>/copy.db`: its schema, the synced set, `follow` and `unfollow`, and the offline reads (`read <server>:<board>:<id>`, the server inbox items, `brief`'s `copy`). Reads open the file read-only and only when it exists. |
| `lib/pull.mjs` | `pullServer`: the snapshot, events and thread reads of each synced board, and the server inbox, under the copy's own lease. It reuses `outbox.mjs`'s preflight, `request()`, answer checks and back-off. |

`cli.mjs` decides the route of a write before any local store opens. With no `routing.json`, no `--board` and no qualified ID, no git runs and the write is exactly as before.

## Rule table

Each W2-1 and W2-2 rule, with the tests that cover it. The tests are in `client/test_route*`, `test_sync*`, `test_pull*`, `test_read_copy`, `test_e2e_*` and `test_outbox_unit.mjs`.

| Rule | Tests |
| --- | --- |
| R-ROUTE-C1 | `R-ROUTE-C1 remote-key vectors`; `R-ROUTE-C1 remote-key vectors with insteadOf, through git`; `F32 secrets never leak, and the key drops user information (R-ROUTE-C1)` |
| R-ROUTE-C2 | `R-ROUTE-C2 the key is the origin URL from the repository config, after insteadOf`; `R-ROUTE-C2 global origin and board are ignored` |
| R-ROUTE-C3 | `R-ROUTE-C3 a routing config that is not valid keeps every write local, and brief says why`; `R-ROUTE-C3 fail closed sends nothing`; `F32 the user name and password of a server URL never go out (R-ROUTE-C3)`; `R-ROUTE-C3 a routing config that is not valid names the entry by its position, never by its value` |
| R-ROUTE-C4 | `R-ROUTE-C4 a pin matches the checkout's real path, not a subdirectory, a parent or another worktree` |
| R-ROUTE-C5 | `R-ROUTE-C5 the remote key, read for each write, routes it; ROOKERY_REPO does not`; `R-ROUTE-C5 routing covers every write verb`; `R-ROUTE-C5 a routed write that W2-1 cannot send gets usage, and nothing is queued`; `R-ROUTE-C5 git environment does not route` |
| R-ROUTE-C6 | `R-ROUTE-C6 the board is the label, then rookery.board, then the project; else the write stays local`; `R-ROUTE-C6 ROOKERY_BOARD never chooses a routed board`; `R-ROUTE-C6 linked worktree without worktreeConfig` |
| R-ROUTE-C7 | `R-ROUTE-C7 --board <server>:<board> routes a write with no project, and is refused for a project on another server` |
| R-ROUTE-C8 | `R-ROUTE-C8 a routed result is qualified and shows where it lives; a plain ID resolves locally only`; `R-ROUTE-C8 write result states and exits`. Reads: `W2-2 C30 R-ROUTE-C8 a plain id never reads the copy`; `W2-2 C31 R-ROUTE-C8 reads stay offline and create nothing`; `W2-2 C37 R-ROUTE-C8 deleted reads as absent`; `W2-2 C50 R-ROUTE-C8 inbox server items by type`; `W2-2 C51 R-ROUTE-C8 inbox and brief merge order`. A local result does not say `local` (see Spec questions). |
| R-ROUTE-C9 | `R-ROUTE-C9 one server down`; `R-ROUTE-C9 a write for one server sends nothing to another server's outbox`; `C8 immediate send is bounded (R-ROUTE-C9)`; `C8 immediate send is bounded when the TLS handshake never answers (R-ROUTE-C9)`; `R-ROUTE-C9 per-server state is private, and a file token must be too (F32)`; `R-ROUTE-C9 concurrent writers`; `R-ROUTE-C9 concurrent writers send each op in exactly one batch`; `R-ROUTE-C9 staggered writers send each op in exactly one batch`; `F13 outbox is durable before send, and a killed send replays (R-ROUTE-C9)`; `R-ROUTE-C9 R-SYNC-C2 e2e: writes queued while the server is down are sent once after it returns`; `R-ROUTE-C9 outcome 503: the send stays queued, and the transport back-off holds the next write and a plain sync`; `R-ROUTE-C9 outcome 429: Retry-After is the minimum of the transport back-off`; `R-ROUTE-C9 outcome success: a success clears the transport back-off and its step`; `R-ROUTE-C9 outcome 307: a redirect is not followed, and the op stays queued`; `R-ROUTE-C9 outcome 401: a token mark that does not block, cleared by the next success`; `R-ROUTE-C9 outcome 403 on the whole batch: sync reports an error and exits 1`; `R-ROUTE-C9 outbox retry releases a no_project hold (ruling 18)`; `R-ROUTE-C9 op IDs are op_ and a 12-digit sequence for each store, so string order is commit order`; `R-ROUTE-C9 an op ID that waits in two stores needs --server`; `R-ROUTE-C9 brief and outbox show a project op as held once its project leaves the config, before any send stores it`; `R-ROUTE-C9 the send lock is renewed before each batch, and a send that lost it stops (ruling 19)`; `R-ROUTE-C9 a response body over 8 MB is a transport failure, and the request is destroyed at once`; W2-2: `W2-2 C17 R-ROUTE-C9 pull headers: contract 0.4.0 and the bearer token, never wait or an agent`; `W2-2 C21 R-ROUTE-C9 page cap advances the cursor`; `W2-2 C29 R-ROUTE-C9 too_large is a board status`; `W2-2 C32 R-ROUTE-C9 403 on one board`; `W2-2 C33 R-ROUTE-C9 inbox failure keeps the old items`; `W2-2 C38 R-ROUTE-C9 unfollow`; `W2-2 C40 R-ROUTE-C9 follow checks its input`; `W2-2 C41 R-ROUTE-C9 post-write pull`; `W2-2 C42 R-ROUTE-C9 post-write pull is bounded`; `W2-2 C43 R-ROUTE-C9 pulls do not hold up writes`; `W2-2 C48 R-ROUTE-C9 sync --json pulled shape`; `W2-2 C63 R-ROUTE-C9 unfollow of a written-to board` |
| R-ROUTE-C10 | `R-ROUTE-C10 a URL change checks the name again`; `R-ROUTE-C10 rename keeps the outbox`; the mismatch part of `R-ROUTE-C3 fail closed sends nothing`; W2-2: `W2-2 C16 R-ROUTE-C10 a follow-only server is checked first`; `W2-2 C44 R-ROUTE-C10 a URL change snapshots again` |
| R-SYNC-C1 | `W2-2 C18 R-SYNC-C1 first copy resumes from the first page cursor`; `W2-2 C19 R-SYNC-C1 snapshot swap is atomic`; `W2-2 C20 R-SYNC-C1 event page and cursor commit together`; `W2-2 C23 R-SYNC-C1 410 re-reads every synced board`; `W2-2 C24 R-SYNC-C1 400 on after is a re-read, once`; `W2-2 C25 R-SYNC-C1 a crash during a re-read`; `W2-2 C34 R-SYNC-C1 message.moved removes the thread`; `W2-2 C35 R-SYNC-C1 move to an unsynced board`; `W2-2 C36 R-SYNC-C1 dirty roots are kept past the cap`; `W2-2 C45 R-SYNC-C1 a token change drops the copy`; `W2-2 C46 R-SYNC-C1 secrets never reach copy.db`; `W2-2 C52 R-SYNC-C1 end to end against server-node: an expired cursor re-reads the board by snapshot` |
| R-SYNC-C2 | `R-SYNC-C2 migrateOp returns the op, or attention when it cannot migrate it`; `R-SYNC-C2 an op that cannot be migrated waits in attention; the others are sent with their keys`; `F13 outbox is durable before send, and a killed send replays (R-ROUTE-C9)`; `R-ROUTE-C9 R-SYNC-C2 e2e: writes queued while the server is down are sent once after it returns` |
| R-SYNC-C3 | `R-SYNC-C3 a refused write stays in the outbox with the reason, and later writes still go`; `R-SYNC-C3 outcome op 503: that op stays queued while a later independent op goes`; `R-SYNC-C3 outcome op 424: the op stays queued with dependency`; `R-SYNC-C3 a reply to a refused post is held until a retry of the post is sent`; `R-SYNC-C3 a failed send keeps the dependency and capability holds, and their reasons` |
| R-SYNC-C4 | `R-SYNC-C4 a queued claim older than its lease expires and is never sent`; `R-SYNC-C4 a complete behind an expired claim is held until a retry of the claim is sent`; `R-SYNC-C4 a claim older than idempotencyRetentionMs expires, and a retry sends it once`; `R-SYNC-C4 a holder op after a sent claim carries the claim's epoch and token` |
| R-SYNC-C5 | `R-SYNC-C5 a reply to a moved message is retargeted once, with its key; a second message_moved refuses it` |
| R-SYNC-C6 | `R-SYNC-C6 a proposed ID taken on the server holds the post and every op that names it` |
| R-SYNC-C7 | `W2-2 C22 R-SYNC-C7 a replayed claim result does not touch the copy` |
| R-VER-C1 | `R-VER-C1 a version refusal keeps every write for that server in its outbox, in order` |
| R-VER-C2 | `R-VER-C2 the refusal marks the server with its range and side` |
| R-VER-C3 | `R-VER-C3 brief and inbox show the mark with its range, side and hint`; `R-VER-C3 brief --json servers and routing keys` |
| R-VER-C4 | `R-VER-C4 back-off schedule`; `C18 brief, outbox and inbox stay offline, with checks due (R-VER-C4)`; `R-VER-C4 a due check of a marked server that is down makes one meta request, then the back-off holds`; `R-VER-C4 a due check runs inside a transport back-off`; `R-VER-C4 the meta back-off is 1, 2, 4 ... 60 minutes; the transport back-off is 30 s doubling to 10 min`; W2-2: `W2-2 C26 R-VER-C4 no pull while marked`; `W2-2 C28 R-VER-C4 no pull in back-off; a pull failure starts it` |
| R-VER-C5 | `R-VER-C5 an accepted range clears the mark and replays the outbox in order with the original keys` (the server-range branch); `R-VER-C5 a contract range accepts the client, or says which side must update`. The "client was updated" branch is not covered (see Spec questions). |
| R-VER-C6 | `W2-2 C27 R-VER-C6 read and brief use the copy while marked`; `W2-2 C49 R-VER-C6 brief --json servers copy` |
| R-VER-C7 | `R-VER-C7 Deprecation and Sunset: the write works, and brief warns with the date`; W2-2: `W2-2 C28 R-VER-C7 a deprecation mark does not stop a pull` |
| R-VER-C8 | `R-VER-C8 an op whose capability the server does not list stays queued and is not sent`. W2-2: `W2-2 C15 R-VER-C8 no snapshot without board-snapshot`. The `--shared` half is not covered (see Spec questions). |
| R-VER-C9 | `R-VER-C9 a response without Rookery-Contract-Supported is a transport error, not a refusal` |
| R-VER-C10 | `R-VER-C10 the last meta result decides header_stripped, not the refusal body's range (ruling 16)`; `R-VER-C10 a stripped header keeps the mark and sends one probe for each back-off step` |
| R-VER-12 | `W2-2 C47 R-VER-12 copied records drop unknown keys` |
| R-AUTH-6 | `R-AUTH-6 op agent` |
| R-LOCAL-C1 | `R-LOCAL-C1 sync is a write`; W2-2: `W2-2 C39 R-LOCAL-C1 follow and unfollow are writes` |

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

### W2-2

Each place where W2-2 departs from its brief (revision 2) or the spec review's rulings, or decides what they leave open.

| Topic | What W2-2 does | Why |
| --- | --- | --- |
| R-ROUTE-C8: server items and `copy` (G16, G38) | `inbox` and `brief` items from a server have `where`, and a link notice has `type: link`. `brief --json` and `inbox --json` `servers[]` have `copy`. All three appear only when routing exists. `INTEGRATION_VERSION` stays 1.0.0. | Revision 2 ruling 6: additions shown only when routing exists, as in W2-1. |
| The client's contract version | Ops are written and sent at `CONTRACT` from `lib/profile.mjs` (0.4.0), not at `spec/VERSION`. `version --json` still reports `spec/VERSION`. `RANGE` is { minimum 0.3.0, current 0.4.0 }. | The client's version is its own code; ruling 3 (G30) keeps the web UI's minimum. |
| G10: a server reset | A server reset whose new head is past the client's old cursor cannot be seen: the pull gets 200 and goes on. A change of URL is seen, through the URL hash in `copy.db`. | R-EVT-5 gives 400 only for a position past the head. |
| Inbox and `--repo` | Server items are not filtered by `--repo` or by `brief`'s repo slug. | A source or repo filter on server items is out of scope (brief ruling 4). |
| `pulled.inbox` with nothing to pull | A server with no synced board and no copy gets no request at all, and its `pulled` is `{ boards: [], inbox: "ok" }`. When no board pulled cleanly, no `/inbox` request goes, the old items stay, and `inbox` is `pending`. | G15 and G23 leave both values open. |
| A pull answer of 5xx or no answer | Any request of a pull (snapshot, events, thread read, `/inbox`) that gets no answer, 429 or 5xx starts the transport back-off and stops that server's pull: `inbox` is `unreachable`, and `sync` exits 1. The boards not reached keep their copy. | G3 and G14: the W2-1 back-off path. G23: an unreachable pull fails the sync. |
| 401 on a pull | Sets the 401 `token` mark (not blocking) and stops that server's pull with the status `marked`. | G22; G23 has no `token` status. |
| A post-write pull's 503 | It never changes the write's result or exit, but it does start the back-off, so the next write queues until it ends. | G3: a transport failure during a pull starts the back-off. |
| A post-write 410 or 400 | Sets needs_snapshot on every synced board of the server, and the next `sync` re-reads them. The post-write pull itself takes no snapshot. | G9 and G18 together. |
| `capability_missing` with no copy | A server without `board-snapshot` gets no `copy.db` from `sync`; each board is reported, nothing is stored. | G24: a copy only for what was pulled. |
| The meta age (G3) | 24 hours on the rookery clock (`ROOKERY_NOW` included), with `fetchedAt` in kv `meta`. A meta stored by W2-1 has no `fetchedAt` and is fetched again once. | The back-off uses the same clock. |
| `brief` copy line | One line for each server that has a copy, right after the first line, above the warnings, so the 58-line cap never drops it. A server with no copy has no line. | C49; W2-1's brief text stays as it was without a copy. |
| `read` of a reply's qualified ID | Returns the reply as `message`, with no replies, task or links. | A thread read of a reply does the same on the server. |
| `unfollow` of a board that is not followed | Exits 0 and drops any copy of the board. It records an exclusion when this machine wrote to the board. | G20 makes `follow` of a followed board a no-op; the same holds the other way. |
| `ROOKERY_TEST_FAIL_AT=apply` | The pull throws inside each events page's transaction, and the page is not committed. Like any pull error, it gives that server `pulled: { boards: [], inbox: "unreadable" }`, and `sync` exits 1. | A test seam. |
| A pull error | An error in one server's pull, such as a `copy.db` that is too new or damaged, gives that server `pulled: { boards: [], inbox: "unreadable" }` and a line on stderr that names the error code only. Its send result and the other servers' stay. `sync` exits 1, as for `unreachable`. | The ruling names the status; the exit code is not set by it. A copy the client cannot use is a failed sync. |
| Server inbox items | An item is dropped before it is stored, and again before it is shown, unless its `id` matches the qualified ID pattern (a message or link ID), the board in its `id` is its `board`, the board is valid, and its `type` is `card`, `task`, `stuck` or `link`. The server part of the `id` is replaced by the config name. | The `id` goes into the `answer` command that an agent runs. |
| A thread read over 8 MB | The root keeps its dirty mark and moves to the back of the queue; the other dirty roots are read in the same round. The board reports `too_large`, and its `synced_at` does not move. | The board must not be blocked by one thread. |
| Post-write time | A post-write pull has one deadline of `ROOKERY_NET_TIMEOUT_MS` for all its requests. A request cut short by that deadline starts no back-off; the board reports `pending`. | The deadline is the client's, not the server's failure. |
| The copy's age | `copy.syncedAt` and the brief line leave out `unsynced` boards. | A board that left the synced set keeps an old time. |
| Snapshot page size | After a page over 8 MB the `limit` halves; after each page that fits it doubles, up to 100. | One large thread must not hold the rest of the snapshot at a small limit. |
| Snapshot link targets | A link in a snapshot page carries its target without `message` or `task`; the client stores what it gets, and a page may end early with `next`. | The amended R-SNAP-4. |
