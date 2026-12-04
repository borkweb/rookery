# server-node

A waystone server in Node. It serves the sync API of the contract in `spec/` over HTTP, and stores its data in SQLite
through `node:sqlite`. It uses Node built-ins only: `package.json` gains no dependency.

## Status

server-node is built in parts. Part B1 is the core: the HTTP envelope, the version handshake, meta, bearer
authentication, permissions and grants, test mode with both starts, the configuration and `admin.mjs`, the store,
posting and reading a message, idempotency for posts, and the event log with long-polls and pruning. Part B2 adds the
messages: reply, edit, delete, reactions, labels, the channel read (`threads`) and the channel list, the schema
registry with block validation, and files with attachments. Part B3 adds single tasks (create, the task list,
claim, claim-ready, renew, release, complete, fail, block, unblock, reopen, cancel, assign, needs, break), leases and
their expiry, needs, proof, cards and source cards, the inbox and resolve. Part B4 (cross-board) adds links with
their notices and `GET /refs`, a card's links, moves, search, the board views (counts, history, backlinks) and
`POST /batch`. Part B5 adds the MCP endpoint at `/mcp`: sessions, the eight tools on the sync API's own ops, and the
version check of R-VER-11. Part B6 adds the board snapshot of contract 0.4.0, `GET /boards/{board}/snapshot`, under
the capability `board-snapshot` (R-SNAP-1 to R-SNAP-7). Wave W4 adds the shared tasks of contract 0.3.0 under the
capability `shared-tasks` (R-SHARE-1 to R-SHARE-16): join, finish, the completion rules, lapses of each participation,
blind results, and `task.join` and `task.finish` in `/batch` and `waystone_tasks`. Wave W5 adds the read bounds of
contract 0.4.0 (R-BOUND-1 to R-BOUND-8, DEFAULT D-113): every read of many records ends a page at 4 MiB and says so
with the keys that continue it (the task list, the thread read and the link list with a `next` that `after` takes; the
channel page with `more: true`; search and backlinks with their `next`; events and history with `more` and `cursor`),
and `GET /refs` takes at most 100 IDs.

Its meta reports `contract {minimum 0.2.0, current 0.4.0}` and the ten capabilities of 0.4.0 (`batch`,
`board-snapshot`, `checkout`, `events.wait`, `files`, `links`, `mcp`, `move`, `shared-tasks`, `test-mode`).
`join` or `finish` on a single task gets `409 task_not_shared`. Without `participation: "shared"`, `max`, `completion`
and `blind` are ignored (R-SHARE-2). A 0.2.0 client gets the same view, with the six shared keys (D-73).

server-node is not deployed anywhere. It runs in CI and on a developer's machine.

## Run it

```sh
node server-node/server.mjs --config <file> [--store <path>] [--port <n>]
```

The server prints `waystone server listening on <url>` on its first line. `--store` and `--port` override the
config. Port 0 picks a free port.

The two starts that CI uses:

```sh
# test mode: control token test-control-token-0000000000001
node server-node/server.mjs --config server-node/ci/test-mode.json --store /tmp/waystone-test.db
# without test mode: one probe person with the token probe-token-000000000001
node server-node/server.mjs --config server-node/ci/production.json --store /tmp/waystone-production.db
```

`server-node/ci/conformance.sh` starts both on port 0, each on a new store, and runs the conformance suite against
them with no capability turned off. It replays the fixtures listed in `server-node/ci/fixtures.txt` and runs
the rule tests of the rule IDs in `server-node/ci/rules.txt` (`--rules-file`), the ones of the parts that have landed,
with the start-up checks and the probes. Each part adds its own; `rules.txt` names what each left-out core rule test
waits for. Set `CONFORMANCE_DIR` to run the suite from another checkout.

The Node tests are smoke and unit tests: `npm run test:server`. The timed resource bounds are not in that glob: `npm
run test:bounds` runs `bounds_tasks.mjs`, `bounds_cross.mjs`, `bounds_mcp.mjs` and `bounds_shared.mjs`, one at a time (see "Resource bounds"). The acceptance gate is the conformance suite.
`test_fixtures_smoke.mjs` replays the B1 fixtures with a small Node replayer that checks no JSON Schema; it is not
acceptance evidence.

## Configuration

The server reads one JSON file at start, and never changes it. `admin.mjs` writes it (next section).

| Key | Meaning | Default |
| --- | --- | --- |
| `serverName` | The canonical server name in meta and in every qualified ID (D-38). | `waystone` |
| `store` | The SQLite file, relative to the config file. | none: `--store` is then required |
| `host`, `port` | Where to listen. | `127.0.0.1`, `0` |
| `basePath` | A path prefix for every route, such as `/api/waystone/v0`. | empty |
| `testMode` | Start in test mode (R-TEST-1). Only this key turns test mode on. | `false` |
| `controlToken` | `{sha256, chars}`: the SHA-256 hex of the test control token and its length in characters. Required in test mode. | none |
| `contract` | The published range: `minimum`, and optionally the four deprecation fields (R-VER-14). | `{minimum: "0.2.0"}` |
| `proofPolicy` | `{origins: [...]}`, from `server` and `client`. `ci` and `runner` are reserved for later contract versions, and a config that names them is refused. | `{origins: ["server"]}` |
| `limits` | Overrides of the meta limits, inside the bounds of `meta.schema.json`. | the values of the fixtures |
| `persons` | `[{person, displayName?, tokenHashes: [sha256 hex]}]`. Ignored in test mode. | `[]` |
| `boards` | `[{name, title, team, description?, grants: {<person or *>: [permissions]}}]`. Ignored in test mode. | `[]` |

A config file holds no raw token. The control token is stored with its length because a hash alone cannot show that
the token has the 32 characters that R-TEST-10 asks for.

In test mode the server accepts only the tokens that `POST /test/reset` creates, plus the control token under
`/test/`. Without test mode, the persons, tokens, boards and grants in the config replace the ones in the store at
each start. A board that leaves the config goes from the store only while it holds no messages or events. If it still
holds some, the start is refused, with exit code 2 and the board's name, because a board that comes back under the same
name would otherwise show its old messages to its new grantees. Put the board back, or delete its data with
`admin.mjs remove-board <name> --purge`. Test: `test_store.mjs`, "a board that leaves the config".

## admin.mjs

```sh
node server-node/admin.mjs init --config <file> [--server-name <name>] [--store <path>] [--test-mode]
node server-node/admin.mjs add-person --config <file> --person <person> [--display-name <text>]
node server-node/admin.mjs add-token --config <file> --person <person> [--token -]
node server-node/admin.mjs add-board --config <file> --board <name> --team <team> [--title <text>] [--description <text>]
node server-node/admin.mjs grant --config <file> --board <name> --person <person|*> --perms <read,write,claim,resolve,manage>
node server-node/admin.mjs set-control-token --config <file> [--token -]
node server-node/admin.mjs remove-board <name> --config <file> [--store <path>] [--purge]
```

`add-token` and `set-control-token` make a random token when `--token` is not given, and print it once. `--token -`
reads the token from standard input instead, so it shows in no process list and no shell history:

```sh
printf '%s' "$TOKEN" | node server-node/admin.mjs add-token --config <file> --person <person> --token -
```

The file keeps only the hash. `set-control-token` refuses a token shorter than 32 characters. A literal
`--token <token>` also works; use it only for fixed test tokens, such as the fixture literals of the CI configs.

`remove-board` takes a board out of the config. A board that still holds messages or events needs `--purge`, which
deletes them from the store, with the board's idempotency records and grants, in one transaction. The IDs of the
deleted messages go into the `purged_ids` table, and a later post that proposes one of them gets 409 `message_exists`,
so a message ID is never used twice (R-ID-1). The purge raises the event watermark to its last deleted event, so a
pull with an older cursor, or with no cursor, gets `410 cursor_expired` and its client reads its boards again
(R-EVT-13). Stop the server first: it holds the store's lock.

Every command checks the whole config before it writes the file, with mode 0600. Restart the server after a change.

## The probe person

The second start of "How a server claims conformance" (item 3 of `spec/README.md`) runs without test mode, on its
own store, with one probe person. `server-node/ci/production.json` configures it:

```sh
node server-node/admin.mjs init --config server-node/ci/production.json --server-name test --store production.db
node server-node/admin.mjs add-person --config server-node/ci/production.json --person probe
printf '%s' probe-token-000000000001 | node server-node/admin.mjs add-token --config server-node/ci/production.json --person probe --token -
```

The token is the literal `probe-token-000000000001` because the fixture `test-mode-fence` sends it; any other server
takes a random token, or one from standard input.

Test: `test_testmode.mjs`, "a production start".

## Test mode and production data (R-TEST-7)

Test mode comes only from `testMode` in the config (R-TEST-1). A test-mode server ignores `persons` and `boards` in
its config, and accepts only the tokens that a reset creates, so no production token works there. The store marker
(next section) keeps a test-mode server off a store that holds production data. Test: `test_testmode.mjs`,
"a test-mode start ignores the config persons".

## The test marker and the control token (R-TEST-10)

On its first start in test mode, the server writes the row `test_marker` into the table `store_meta`, in the same
transaction as the first migration, so a crash cannot leave the tables without the marker (`lib/store.mjs`). It refuses, with exit code 2:

- to start in test mode on a store that has tables and no marker;
- to start without test mode on a store that has the marker;
- to start in test mode with no control token, or with one shorter than 32 characters (`controlToken.chars`).

Tests: `test_testmode.mjs`, "start-up refusals", each through a child process that must exit non-zero.

Any start also refuses a store whose `user_version` is above this server's migrations, a store written by a later
server: this server does not know its newer tables, so a purge would leave rows behind. Test: `test_store.mjs`, "a store
written by a newer server".

It also refuses a store at version 4 that has no `message_labels` table, and says so. Migration 4 gained the label
tables during B3, before any release, so a store that an earlier B3 build took to version 4 has neither those tables
nor `messages.labels`; served, it would answer every message read with `500 internal`. Such a store is a development
store only: start a new one. Test: `test_store.mjs`, "a store at version 4 without the label tables".

## The deprecation window (R-VER-14)

The operator sets the range in `contract`. The server checks it at start, and `POST /test/reset` checks it with the
same code (`checkRange` in `lib/version.mjs`). The rules: `minimum` from 0.2.0 up to the server's version;
`deprecatedBelow`, `deprecatedSince`, `nextMinimum` and `minimumRisesAt` all present or all absent;
`deprecatedBelow` above `minimum`; `nextMinimum` above `minimum` and at most `deprecatedBelow`; `deprecatedSince`
before `minimumRisesAt`. A bad range stops the start with exit code 2, or gets `400 usage` on a reset.

The window is the time from `deprecatedSince` to `minimumRisesAt`. While the range has `deprecatedBelow`, a client below
it gets `Deprecation`, `Sunset` and a `Link` to meta on every answer except `GET /meta` (R-VER-8). The server never raises `minimum` by
itself: at `minimumRisesAt` the operator sets `minimum` to `nextMinimum` and restarts. Tests: `test_testmode.mjs`;
fixtures `range-rules` and `deprecation-warning`.

## Raw tokens at rest (R-IDEM-9) and token hashes (R-CLAIM-4)

The store and the config hold bearer tokens and the control token only as SHA-256 hashes (table `tokens`,
`controlToken.sha256`). The claim token of a task is stored only as a hash too (`tasks.token_hash`,
`held_claims.token_hash`), and the raw claim token lives only in the claim's idempotency record (`idem.raw_token`)
while the claim lasts. The stored response of that record keeps `token: null`; a replay puts the raw token back while
the claim lasts. Release, complete, fail, block, cancel, break, a delete of the task root and an expiry drop it
(R-IDEM-9).

The store runs in WAL mode, so the database has two files on disk: `<store>` and `<store>-wal`. Every write goes to
the `-wal` file first, and SQLite copies it into the database file later. While a claim lasts, its raw token is on disk
in the `-wal` file, the database file or both, because R-IDEM-9's replay must return it. A dropped token needs two more
steps to leave the disk:

- The store runs with `secure_delete = ON`, so the bytes that a write frees in the database file are overwritten
  rather than left in a page's free space.
- `secure_delete` does not touch the `-wal` file, which keeps the old frames that hold the token. So each transaction
  that drops a raw token is followed by `PRAGMA wal_checkpoint(TRUNCATE)`: it copies the `-wal` file into the database
  file and truncates the `-wal` file to zero bytes (`Store.checkpoint` in `lib/store.mjs`). A purge and a test reset
  do the same. It costs about 5 ms for each claim end that drops a token, measured on an Apple M4 Max (a release with
  an Idempotency-Key: median 10.5 ms, against 5.0 ms without a key), and 10 to 16 ms when the `-wal` file has grown
  to its 4 MB autocheckpoint size. The writes after it pay too: the B3 recheck measured a release with a keyed claim at
  a median of 10 to 11 ms against 5 ms before the checkpoint, and a post between claim ends at 9 to 10 ms against
  5 ms; a post with no claim end before it stays at 5 ms. The likely cause, which no probe isolated, is that each
  commit after a truncation regrows the `-wal` file from zero under `fullfsync`. A claim made without an
  Idempotency-Key has no raw token in the store, and its end runs no checkpoint.
- The checkpoint runs after the commit, so it never fails the write. One that does not finish is logged on stderr
  (`server-node: the checkpoint after a dropped claim token did not finish`), and the store keeps its mark, so the
  next write runs it again. It cannot be busy while the server holds the store's only lock. Test: `test_store.mjs`, "a
  checkpoint after a dropped token that does not finish".

A process crash (tested with SIGKILL) while a claim lasts leaves its raw token on disk in the `-wal` file or the
database file, until a later transaction drops it. A process crash after a write that recorded the claim's end leaves
no raw token: the checkpoint ran before the write answered. Power loss is not tested.

A claim whose lease lapsed has ended for every read (R-LEASE-1), but its raw token stays in `idem.raw_token`, in the
database file or the `-wal` file, until its lapse is recorded: by the next write to its board, or by a waiting pull
that covers the board (R-LEASE-2, R-LEASE-5). No timer records a lapse (R-LEASE-8), so on a board that nobody writes
to or waits on, a lapsed claim's token stays on disk for as long as the board stays idle.

The filesystem may keep the old blocks of a truncated or overwritten file; this server does not reach below the
filesystem. Tests: `test_tasks.mjs`, "after each way a claim ends, neither the store file nor its -wal file holds the
raw claim token", and "after a SIGKILL that follows a claim end, the store files hold no raw claim token". Each reads
the store files after the server's own actions only, with no checkpoint forced by the test.

Because the store can hold that raw token, its files get the protection of a bearer token at rest: the server creates
the database with mode 0600, readable only by the server's user, and sets that mode again at each start. The umask of
077 covers only the creation of the database file, not the whole process. SQLite gives the `-wal` file the mode of the
database.
`admin.mjs` writes the config with mode 0600 too. Test: `test_store.mjs`, which reads the store files and the config
and finds no raw token, and checks the file modes.

## Workers and connections

server-node is one process with one SQLite connection, in WAL mode with `synchronous = FULL` and `fullfsync = ON`
(which on macOS also flushes the drive's cache), so a commit is on disk before its answer and a power loss cannot drop
an acknowledged write. Every write is one synchronous
`BEGIN IMMEDIATE` transaction with no `await` inside it (`Store.write` refuses an async function). The event loop
therefore runs writes one after another, and each write's checks and changes are one atomic step:

- R-IDEM-6: a second request with the same key runs after the first one committed, and replays it. It never waits on
  a pending key, so the 10-second `503 unavailable` cannot happen in one process, and a write cannot hang inside a
  transaction, so the 30-second rollback of D-71 never triggers. A client that hangs up does not stop a write that
  has started.
- R-EVT-3: events commit in position order, so a reader never sees a gap that fills later.
- R-CLAIM-2, R-CLAIM-7, R-PROOF-10: claim, claim-ready and complete each check and write in one transaction, so two
  claims of one task cannot both win, and a completion's proof checks and its reply are one step. The race groups in
  `test_races.mjs` show it with 16 concurrent requests.
- R-LEASE-2: an expiry is recorded in its own transactions before the write's idempotency lookup (see "Resource
  bounds"); each re-reads the lapsed claims inside its transaction, so concurrent writes record each lapse once. The
  write then reads its own clock inside its transaction and checks the board for a lapse again. A lease that lapsed
  between the two reads of the clock makes the write change nothing, record that lapse in its own transaction, and run
  again, so a claim never gets a false `409 task_claimed` from a lapse that is not yet recorded (`runOp` in
  `lib/ops.mjs`). A completion does the same for each board of the waiting tasks that it can ready (R-NEEDS-3), so
  that board's older lapses come before its `task.ready`. Tests: `test_tasks.mjs`, "a lease that lapses after the
  lapse check, before the write reads its clock, is recorded first, and a claim gets the task", and "a completion
  that readies a waiter on another board records that board's lapses first". A sweep does it too: a lapsed
  participation can complete its shared task under `all` (R-SHARE-11) and ready waiters on other boards, so before each
  chunk `recordLapses` records the lapses of those boards first (`lapseWaiterBoards` in `lib/tasks.mjs`; a cycle of
  needs between boards ends at a board already taken up). Test: `test_shared.mjs`, "a sweep's lapse that completes an
  all task records the lapses of its waiters' boards first".

The HTTP server takes requests concurrently, so `POST /test/hold` and long-polls wait without holding the store
(R-TEST-9): 16 holds of 2 s answer together. A long-poll is woken right after a commit that emitted events.

Connection limits (`server.mjs`, `lib/http.mjs`; tests: `test_handshake.mjs`, "transport"):

| Limit | Value | What happens |
| --- | --- | --- |
| Open connections | no server-wide cap | Only the process's file-descriptor limit (`ulimit -n`) bounds them. A cap would let one client, or anyone with bare sockets and no token, lock every other client out. |
| Open long-polls per person | 64 (`MAX_WAITS_PER_PERSON`) | A `GET /events` with a `wait` other than 0 past the limit gets `429 rate_limited` with `Retry-After: 1`, at step 4 of R-PREC-1. Pulls without `wait`, writes and other persons are not affected. R-TEST-9's probe holds 15. |
| First request on a new socket | 5 s | A socket that sends no request is closed. |
| Request headers | 5 s (`headersTimeout`) | Counted from the request's first byte. |
| Whole request | 60 s (`requestTimeout`) | The timer stops once the request has arrived, so a long-poll that waits up to `maxWaitMs` (at most 60 s) is not cut off. |
| Idle keep-alive socket | 5 s (`keepAliveTimeout`) | Closed after 5 s without a new request. |

Node checks the header and request timers every second (`connectionsCheckingInterval`).

A pull runs every filter (`boards`, `ids`, `types`, `channel`, `re`, `label`) in SQL, and scans the log in windows of
5,000 positions (`lib/api/events.mjs`). It always scans to the head or to a full page, so its cursor and `more` keep
the meaning of R-EVT-4: a pull over more than 100,000 positions returns its match and the head
(`test_longpoll_load.mjs`). A waiting long-poll that wakes scans only the events after the head of its last empty
page, so 100 waiters over a long log cost little per commit (`test_longpoll_load.mjs`).

The connection holds the store's lock from start to exit (`locking_mode = EXCLUSIVE`). A second server, or
`admin.mjs remove-board`, on the same store waits `busy_timeout` (250 ms) and then refuses to start, with exit code 2
and the message that the store is in use. So no other process can hold a lock that stalls this one. Test:
`test_store.mjs`, "a second server on the same store".

The lock also keeps every other process from reading the store, so a backup cannot run beside the server. To back up,
stop the server (it writes the WAL back into the store as it closes), then copy the store file, or write a compact copy
with `VACUUM INTO`:

```sh
node -e 'const { DatabaseSync } = require("node:sqlite"); new DatabaseSync(process.argv[1]).prepare("VACUUM INTO ?").run(process.argv[2])' waystone.db backup.db
```

Then start the server again.

## Event retention and pruning

Events are kept for `limits.eventRetentionMs` (30 days by default). A pull whose next event is older than that, or
whose cursor is below the pruned prefix, gets `410 cursor_expired` (R-EVT-13). In B1, events are deleted only by
`POST /test/prune` in test mode (R-TEST-12) and by `admin.mjs remove-board --purge`; both raise the watermark. A
production server otherwise keeps every event; a pruning job comes later.

## Schema patterns (R-SCHEMA-7)

A `pattern` is checked and matched by `client/lib/iregexp.mjs`, the one I-Regexp module that the client and
server-node share, so both refuse exactly the same patterns. The module parses the pattern itself and matches with a
Pike VM over code points (a Thompson NFA run breadth first), so matching time is linear in the length of the value
times the size of the compiled pattern, with no backtracking. The only JavaScript `RegExp` left in matching tests
one code point against a `\p{…}` property, so it cannot backtrack. The server needs no V8 flag. A pattern longer
than 4,096 code points (`MAX_PATTERN`) gets `400 invalid_schema` before it is parsed. A pattern whose compiled program
would have more than 2,000 instructions (`MAX_PROGRAM`) gets `400 invalid_schema`, with a message that names the limit.
A counted repeat copies what it repeats, so `[a-z]{2000}` is at the limit; a class is one instruction, whatever its
items; a repeated body counts at least one, even when it is empty; and a count above 2,000 is refused as it is read.

One change in `client/` is an authorized exception to C12, which keeps server-node out of the client: commit 5f1db39 changes only the comment above `CATEGORY_WEIGHT` in `client/lib/iregexp.mjs`, to give a new
measurement and its method (B2 review NIT-16). The client's label cap has its own ruling (see "Spec questions").
A refused pattern is never cached. So `^[A-Za-z0-9_.-]{0,400}$` (800 instructions), `^[a-zA-Z0-9 ]{0,500}$` and
`^[\p{L}\p{N}\p{P}\p{Zs}]{1,1000}$` (1,999) are accepted.

Linear time alone does not bound a match, because a block's strings have no length limit below the 16 MiB body, and a
message has no limit on its blocks. So each request has one match budget (`MATCH_BUDGET`, in the same module, so the
client refuses the same posts): every pattern match costs (code points of the string + 1) times the cost of the pattern,
charged before it runs, and summed over every block of the request. The cost of a pattern is the work of one code
point: its instructions, plus for each distinct class 1 + ceil(log2(ranges + 1)) + its categories (the binary search of
its sorted ranges; a class is searched at most once a code point), plus 6 (`CATEGORY_WEIGHT`) for each distinct
`\p{…}` category, which is read from the engine at most once a code point. The weight 6 is measured: a category read
takes about 15 to 30 ns against about 5 ns for a step, so `\p{N}` costs 9. The HTTP layer makes the budget and passes
it to the op (`lib/ops.mjs`, `ctx.budget`); the client makes one for each write. An MCP tool call passes the budget of
its request to every op it runs (`lib/tools.mjs`), so one call is one request (`test_mcp.mjs`, brief ruling 7); the
intent for B4, not built yet, is that a batch does the same. A request that needs more than 20,000,000 steps gets `422 invalid_block` for the
block that passes the budget, with a message that names it, and no further pattern runs. In a batch that is the
failing op's result; by R-BATCH-2 and R-BATCH-3 the ops before it stand and the batch goes on unless `stopOnError`,
but every later op that matches a pattern is refused too, since the budget is spent. Measured on Node 22 on an Apple
M4 Max, at the budget (median and highest of 7 runs): the worst request found takes 150 to 172 ms over HTTP, 12
classes of a category and a letter repeated 40 times (`([\p{L}a][\p{Ll}a]…[\p{Nd}a]){0,40}x`, 31,795 code points);
`[\p{L}\p{N}\p{P}\p{Zs}]{0,999}#` and a class of 2,000 ranges in `{0,999}` take about 125 ms, `a{0,999}b` 100 to
150 ms, an unanchored `\p{N}` 33 to 70 ms, and the class of all 34 categories on CJK text 44 to 49 ms. A
2,000,000-code-point value under `a{0,999}b`, or 200 blocks each just inside the budget, are refused in a few
milliseconds of matching. The budget does not cover reading the body: parsing and walking a JSON body near 16 MiB, such
as an array of a million strings, takes about 0.2 to 0.5 s before any pattern runs, as for any route that takes a large
body.

A stored pattern that a new schema could not have (more than 2,000 instructions, longer than 4,096 code points, or
outside the I-Regexp subset) is data from before these limits, in a client's local store from B1. It keeps its B1
meaning and is not charged to the budget: up to 1,000,000 instructions it runs on the linear matcher, and above that
through the engine (the RFC 9485 form with the `u` flag for a pattern of the subset, else the pattern as written). So
`^[a-z]{0,5000}$` still accepts 3,000 letters. server-node stores only patterns that pass today's check, so this band
is empty on a server.

The tests are in `client/test_schemas.mjs` (a differential test on 371 seeded and edge cases against the ECMA
mapping of RFC 9485, written by the test's own generator and not by the module; a time test; size and length tests;
the budget; a stored pattern above the stored limit) and in `test_schemas.mjs` (every case of the Test line over HTTP,
the size and length limits, and the budget, with `GET /meta` answered during a refused post).

## Files (R-FILE-1 to R-FILE-6)

`PUT /files/{sha256}` takes up to 26,214,400 bytes, above the 16 MiB limit of a JSON body; a larger body, declared or
streamed, gets `413 proof_too_large` and closes the connection, and nothing is stored. The bytes live in the store
(table `files`), under their SHA-256. Each person's upload is its own record (`file_uploads`: name, type, time), so an
answer never shows another person's upload.

A person may read a file when they uploaded it, or when they read a board that holds a message attaching it. The read
check joins the attaching message (`file_refs` to `messages`), so the grant holds only while the message is on that
board and not deleted: a delete empties the attachments and ends it. A person who may not read a file gets the answer
of a file the server does not hold: `422 proof_missing_file` on an attachment, `404 route_not_found` on `GET` and
`HEAD`. A reference from a reply hidden from the person (R-SHARE-15 item (7)) does not count.

## Resource bounds (B3)

Each input whose size or count drives the work of one task request has a bound: a contract limit, or a server-node
limit that is a departure (see "Spec questions"). Two test files hold them, and neither asserts a fixed time below a
5 s hang guard, so that they pass on a slow or loaded machine and still fail when the work grows:

- `test_work.mjs` (in `npm run test:server`) counts the work of claim-ready (one that finds nothing and one that
  finds the newest task), four list filters, the inbox, a completion that readies its waiters, and the fail and
  reopen of a need with waiters, on a board of N items and then of 10 N. Between the two, the board also gains
  unrelated waiting and ready tasks. Every statement each request runs must reach its rows through the named index
  (`EXPLAIN QUERY PLAN`; the store runs no `ANALYZE`, so a plan does not depend on the table's size), and none may
  scan a table; claim-ready must start from a condition's messages, and a completion, a fail and a reopen must find
  the waiters by their need (`task_needs_need`) and read no range of the board's tasks (`tasks_board_state`). The
  store counts the rows each statement returns to JavaScript (`Store.rowsRead`, not the rows SQLite reads to find
  them): claim-ready, the list, a fail and a reopen read the same rows at 10 N as at N, the inbox at most 3 rows for
  each item it lists, and a completion that readies 10 times the waiters at most 12 times the rows. Neither count
  sees work that stays inside one SQLite statement over the right index, such as a statement that counts all the
  waiters again for each waiter; node:sqlite exposes no step counter.
- `bounds_tasks.mjs` (`npm run test:bounds`, and its own step in the CI `server-node` job; it seeds 100,000 tasks and
  takes about a minute, so it runs alone) times each bound over HTTP against a server in its own process, with a
  `GET /meta` sent while the request runs. Each timed case is the median of 3 runs against a baseline in the same
  run, the median of 5 runs of the same request at a tenth of the size: at most 15 times the baseline (3 times for
  claim-ready, over 10 times the board), so that a cost that grows faster than its input fails, whatever the speed
  of the machine. A baseline under 10 ms counts as 10 ms. Lapses, which run in chunks, must let `GET /meta` answer
  in under half the time of the write that records them. Every `GET /meta` must answer, and every request must end
  within 5 s.

The numbers below were measured on an Apple-silicon laptop. They are information, not gates:

| Input | Bound | Over the bound | Measured at the bound |
| --- | --- | --- | --- |
| Needs of one task | 100 (`MAX_NEEDS`) | `400 usage` | create with 100 needs: 12 ms |
| Need links the cycle check reads (R-NEEDS-2) | 10,000 (`MAX_NEEDS_WALK`) | `422 invalid_needs` | 10,001 links: 20 ms |
| Waiting tasks on one open task (R-NEEDS-3) | 1,000 (`MAX_WAITERS`) | `422 invalid_needs` | a completion that readies 1,000: 35 to 44 ms, `GET /meta` 14 to 22 ms, against 8 to 18 ms for 100 (3.7 times); with 16 KiB of labels on each waiter (the label cap of a message): 150 to 155 ms, `GET /meta` beside it 129 to 134 ms, against 17 to 27 ms for 100 (8.1 times). A need of 1,000 waiting tasks fails in 7 ms and reopens in 8 ms |
| Proof items of a complete or a card | 20 (`MAX_PROOF_ITEMS`; R-CARD-2's card limit) | complete: `400 usage`; card: `422 invalid_card` | at once |
| Attachments of a result reply, files of proof items included | 10 (R-FILE-4, R-PROOF-9) | `400 usage` | |
| Label conditions of a claim-ready | 64 (`MAX_CONDITIONS`) | `400 usage` | 64 conditions of a 3-byte key and a 252-byte value each (so that a task that matches all 64 stays within the label cap of a message), where every ready task matches all but the last: 1 to 8 ms over 10,000 ready tasks, 1 to 3 ms over 100,000; over 100,000, where the newest matches all, 6 to 12 ms. The shape that is not bounded: where every condition holds for most ready tasks and none holds for all, 88 ms over 10,000 and 880 ms over 100,000 (a probe, not a test; see "Spec questions") |
| The task list | `limit` at most `maxPageSize`, and 4 MiB of body with at least one entry (`PAGE_BYTES`, R-BOUND-1), continued by `after` (R-BOUND-2); filters on indexed columns or one label row | the page ends early, with `next` | four filters that match nothing over 10,000 tasks: at most 12 ms. Each reads the board's tasks through one index range (see below). The 4 MiB bound: "Shared tasks (B7)" |
| Inbox items | none: every open item (the contract has no inbox page) | | 30,000 open items (cards, blocked, stuck): 140 to 150 ms, `GET /meta` about 120 ms, against 14 to 16 ms for 3,000 (8.8 to 10 times) |
| Lapsed claims that one write records | all of them, in transactions of 500 (`SWEEP_CHUNK`), with a turn of the event loop between | | 10,000 lapses before one post: the post in 521 to 534 ms, `GET /meta` meanwhile in 28 to 35 ms; one transaction of 500 lapses with 16 KiB of labels on each task (the label cap of a message): the post in 145 to 155 ms, `GET /meta` beside it 128 to 134 ms, against about 20 ms for 50 (7.3 to 8 times) |
| Labels of a message | 64 caller labels (`MAX_LABELS`; `board.*` and `waystone.*` labels do not count), and 16 KiB (16,384 bytes) of label keys and values in UTF-8, all labels included (`MAX_LABEL_BYTES`) (see "Spec questions") | `400 invalid_label`, with a message that names the limit | the waiter and lapse rows above, and "Labels of a message" below |
| Lease values | clamped to `minLeaseMs` and `maxLeaseMs` (a checkout to `maxCheckoutLeaseMs`) (R-LEASE-4) | clamped | |
| Strings | `result`, `reason` and answers as message text: 10,000 characters (R-MSG-4); card fields: R-CARD-2's limits; proof output keeps its last 4,000 characters and a summary is cut to 500 (R-PROOF-8) | `400 text_too_long`, `422 invalid_card` | |
| Proof `command` and `url` strings | none below the 16 MiB JSON body (`MAX_JSON_BYTES`); stored whole (see "Spec questions") | `413 request_too_large` for the body | a complete with an 8,000,000-character command and an 8,000,024-character url: 251 to 314 ms, `GET /meta` beside it 199 to 261 ms, against 27 to 46 ms for a tenth of the size (about 7 times); a read of that thread: 85 to 95 ms, against about 11 ms. A request near the 16 MiB body cap costs up to about 1 s of parse and validation; the contract sets the body cap. For comparison, a post with one block holding the same two strings under a user schema takes 481 to 1,106 ms, with `GET /meta` beside it at 416 to 1,034 ms (3 runs of a probe), so the complete costs no more than such a body on the post route |

`bounds_tasks.mjs` holds each case to 15 times its baseline, except the two at the label cap, which it holds to 40
times: on the ubuntu CI runner they measured 302 ms against 16 ms (18.9 times) and 284 ms against 16 ms (17.8 times),
with the 100-case baseline swinging between 15 and 32 ms, because 16 MB of event snapshots for each request outgrow the
runner's page cache and WAL; a quadratic step at 10 times the size shows about 100 times.

How each is kept bounded:

- **Renewal.** A renew is one row update. No timer fires on its own (R-LEASE-8): a lapse is found by the next write to
  the board, or by a waiting pull that covers the board, which wakes at the earliest lapse (one indexed `MIN`) and
  records it.
- **Claim-ready.** Labels are rows (`lib/labels.mjs`): `label_values` holds each distinct (key, value) pair once, and
  `message_labels` has one row for each label of each message, with an index on (pair, message) that serves as the
  (key, value, message) index. A condition is one pair, and the messages that carry it are one index range. The scan
  counts each candidate list up to a cap that grows eightfold each round, until one list is shorter than the cap:
  the board's ready tasks, and each condition's messages. It then starts from the shortest list and checks each
  candidate against the other conditions with one index probe each, shortest list first. So its work is about the
  shortest list's length times the number of conditions, whatever the size of the labels. When every list is long
  and their intersection is empty (each ready task lacks a different condition), that is still the number of ready
  tasks times the conditions it checks: 880 ms over 100,000 ready tasks.
- **Labels of a message.** A state change rewrites one label row (`board.task`), and a label write one row per key,
  whatever the size of the other labels. But each task event stores the message as it is right after the event, all
  of its labels included (R-EVT-12), and a fan-out writes one or two events for each task it changes. So the labels
  of one message are capped, for the whole set the message would have after a write that sets caller labels: at most
  64 caller labels (`board.*` and `waystone.*` labels do not count), and at most 16 KiB of label keys and values in
  UTF-8, all labels included. A post, a reply, a task create (from a root too), a card and a label set past either
  limit get `400 invalid_label`, and nothing is written, as does a request whose own labels pass either limit (a
  source card's update, which keeps the card's labels, too); the client refuses the same writes with the same code.
  A change that sets no caller label (a task's state, a card's close, a task from a root with no labels) is not
  checked: it never fails on the cap, and may take a message a few bytes past 16 KiB. A write is refused only when it
  grows the message on a limit it would pass, so a message already past a limit stays writable: an unset, or a value
  of the same size, passes. That covers a message taken past 16 KiB by a server-set label, and a message that a B2
  store holds with more than 64 labels or 16 KiB, which migration 4 keeps whole. At
  the cap, a completion that readies 1,000 waiters takes about 160 ms and one transaction of 500 lapses about 155 ms,
  each with a `GET /meta` beside it under 150 ms (`bounds_tasks.mjs`, which holds each to 15 times the same write at a
  tenth of the size). Before the cap, with about 1 MB of labels
  on each task (4,000 labels of 256 bytes, a probe), the same two writes took 6.7 s and 6.8 s, and a `GET /meta` sent
  meanwhile had its connection reset.
- **The inbox.** Open cards are an index range (`messages.inbox_for`). Person-blocked tasks are an index range of the
  owner's tasks. A stuck task is found by a count the server keeps (`tasks.bad_needs`, the waiting task's needs that
  are failed or canceled), and its failed needs by a mark on those need links (`task_needs.bad`), so the inbox reads
  no other needs. The count and the marks move when a need fails, is canceled or reopens, which touches at most
  `MAX_WAITERS` waiting tasks. The work grows with the person's open items only, and the answer lists them all.
- **A completion.** Readies its waiters in one indexed query, within the same transaction (R-NEEDS-3); `MAX_WAITERS`
  bounds that transaction.
- **The task list.** A page is at most `maxPageSize` tasks, but a filter is a condition on the board's tasks, read in
  order through one index range (`tasks_board_state`, board first). A filter that matches few tasks therefore reads
  every task of the board inside SQLite before it fills a page or ends: its work is linear in the board's tasks, about
  1 to 12 ms over 10,000. Nothing in the contract bounds a board's tasks. `test_work.mjs` pins the plan, so a change
  that scans the whole table, or reads the rows into JavaScript, fails; it does not make the read shorter.

## Resource bounds (B4)

The cross-board routes follow the same two forms, but only the batch is timed.

- `test_cross_work.mjs` (in `npm run test:server`) counts the work of a post, a status change of a linked task, a
  link add, the thread view, the link list, `GET /refs`, the inbox, a move, counts, history, backlinks and search at
  N and 10 N, with unrelated links, tasks, claimed tasks, cards, posts and events grown between the two. Each
  statement must use its named index and scan no table, and read the same rows into JavaScript at 10 N as at N.
  Between N and 10 N, what each page pages over grows too: the task's own thread for history, the links to the
  message for backlinks and the matching messages for search, so a page that loses its `LIMIT` reads more rows and
  fails. A move of 10 N replies must run the same statements and read the same rows as one of N, and each of its
  statements must have its pinned plan.
- `bounds_cross.mjs` (`npm run test:bounds`, after `bounds_tasks.mjs`; about 15 s) times the batch over HTTP against
  a server in its own process: the median of 3 runs against the median of 5 baseline runs in the same run, at most 15
  times, with a `GET /meta` beside each batch that must answer in under half its time, and every batch within 5 s.
  The other B4 requests answer in under 10 ms at full size, below the 10 ms floor of a baseline, so a timed ratio
  would be a fixed wall-clock gate: the counted test carries them alone. Their times in the table below were measured
  once, as information.

| Input | Bound | Over the bound | Measured at the bound |
| --- | --- | --- | --- |
| Ops of a batch | `maxBatchOps` (100 by default, at most 1,000 by config) (R-BATCH-7) | `400 usage`, nothing applied | 100 posts: 427 to 485 ms, `GET /meta` beside it 1 to 5 ms; with every `dependsOn` (4,950 indexes), the same |
| What one batch can do | `maxBatchOps` times one request's bound: at 100 ops, 10,000 card links (100 cards of `MAX_CARD_LINKS`), or 100,000 notice writes (100 claims and releases of a task with `MAX_LINKS` links, each replacing the same 1,000 notices); at the configured maximum of 1,000 ops, ten times as many | | 100 cards of 100 links: 1,064 to 1,190 ms, `GET /meta` beside it 2 to 13 ms, against about 590 ms for 10 links each; 100 claims and releases with 1,000 links: 1,300 to 1,420 ms, `GET /meta` 6 to 9 ms, against about 1,040 ms with 100 links (`bounds_cross.mjs`). At 1,000 ops a batch takes about ten times as long, and `GET /meta` still answers between its ops |
| `dependsOn` of one op | distinct indexes of earlier ops, so at most the op's own index (R-BATCH-9) | `400 usage`, nothing applied | in the row above |
| Matching work of a batch | one match budget for the whole batch (ruling 7) | the op that passes it: `422 invalid_block` | |
| Labels set by a batch op | the label cap of a message, on each op that sets labels (post, reply, label, card, task create) | that op: `400 invalid_label` | |
| Links from one message, and links to one message | 1,000 each (`MAX_LINKS`) (see "Spec questions") | `400 usage` | a claim whose target has 1,000 links opens 1,000 notices in 8 to 16 ms, against 5 to 9 ms for 100 |
| IDs of one `GET /refs` | 100 (`MAX_REFS`, R-BOUND-4) | `400 usage` | 100 worst shared tasks: 2,352,627 bytes in 26 ms (B7) |
| A thread read page (R-BOUND-1, R-BOUND-3) | 4 MiB of body (`PAGE_BYTES`): the root and its task view, then replies, then links, with at least one record; `after` continues without the root | the page ends early, with `next` | a root with 1,000 links to worst shared tasks: 6 pages of at most 4,180,197 bytes, 307 ms in all (B7) |
| A link list page (R-BOUND-1, R-BOUND-5) | 4 MiB of body (`PAGE_BYTES`), with at least one link; `after` continues | the page ends early, with `more: true` and `next` | a root with 1,000 links to worst shared tasks: 6 pages of at most 4,179,899 bytes (B7) |
| A channel page (R-BOUND-1, R-BOUND-6) | `limit` roots, and 4 MiB of body with at least one thread; `before` continues | the page ends early, with `more: true` | |
| A search or backlinks page (R-BOUND-1, R-BOUND-7) | `limit` hits or backlinks, and 4 MiB of body with at least one | the page ends early, with `next` | |
| An events or task-history page (R-BOUND-1, R-BOUND-8) | `limit` events, and 4 MiB of body with at least one; each event is read whole only when it joins the page | the page ends early, with `more: true` and its last event's `cursor` | |
| Links of one card | 100 (`MAX_CARD_LINKS`) | `400 usage` | |
| Replies a move carries | none: a move takes the whole thread (R-MOVE-1), in set updates by `re` | | 10,000 replies: 17 to 28 ms, against about 7 ms for 1,000 |
| `q` of a search | 200 characters (R-SEARCH-1) | `400 usage` | |
| Messages a search walks | none: every message of the store, newest first, until `limit` + 1 hits (see below) | | a `q` of 200 characters that matches nothing over 100,000 messages: 9 to 13 ms, against 2 to 6 ms over 10,000; a page of 500 hits: about 5 ms |
| A page of search, backlinks or history | `limit` at most `maxPageSize` (a larger one is served as `maxPageSize`; 0 is `400 usage`) | clamped | a history page of 100 in a thread of 10,000 events, first or after 500: 1 to 4 ms |
| A board snapshot page (B6) | `limit` messages, at most `maxPageSize`, and 4 MiB of body (`PAGE_BYTES`, R-SNAP-7), with at least one message; link targets carry no message or task (R-SNAP-6), so one root's links are at most `MAX_LINKS` of about 340 bytes each | the page ends early, with `next` | 100 roots with 1,000 links each, to messages of 10,000 characters: a page of 12 roots and 12,000 links, 4,047,299 bytes, in 235 to 255 ms; a `GET /meta` sent beside it waits 225 to 237 ms, because the page is one synchronous read. With full targets, the same page would have held about 1 GB (`test_snapshot.mjs`; the times are from a probe) |
| Counts | three aggregate reads through `tasks_board_state`, `tasks_claims` and `message_labels_kv` | | 100,000 tasks: 4 to 6 ms |

- **Search.** A substring has no index. The read walks the store's messages newest first by `seq` inside SQLite
  (`NOT INDEXED`: the board index would read every message of the boards and sort the hits) and stops at `limit` +
  1 hits, so only hits come into JavaScript. When hits are few, its work is linear in the messages of the store, all
  boards included (see "Spec questions").
- **A move.** One update for the root and one for its replies (`messages_re`), plus its task and source card key,
  and two events; links need no update (a link's board is its source's board), and no row comes into JavaScript for
  each reply. A move sets no label, so the label cap does not apply to it; a batch's `message.move` op is the same.
  The counted test pins each statement of a move to its exact `EXPLAIN QUERY PLAN` lines, so a statement added for
  each reply, a correlated subquery or a self-join of the replies fails it. What it cannot see is work that leaves
  every plan unchanged, such as a slower SQLite under the same plan; no timed test covers a move.
- **Pages.** History, backlinks and search page through `LIMIT` in SQL. `test_cross_work.mjs` pins that each reads
  the same rows at N and 10 N while what it pages over grows tenfold; it does not pin the count to `limit` + 1.
- **Link notices.** A status change opens a notice for each link to the message and its root, through `links_to`.
  `MAX_LINKS` bounds them.
- **A batch.** Each op is one request's work, through the same runner, with a turn of the event loop before each op,
  so a batch's work is linear in its op count, and other requests are served between its ops.

## Resource bounds (B5)

Each input of the MCP endpoint whose size or count drives work has a bound: a contract limit, or a server-node limit
that is a departure (see "Spec questions"). `bounds_mcp.mjs` (in `npm run test:bounds`) tests each over HTTP to a
server in its own process, with a `GET /meta` beside each request, under the rules of `bounds_tasks.mjs`: medians
against a baseline in the same run, chunked work under half its time for `GET /meta`, and no fixed time below a 5 s
hang guard. It pins the statements of a session open and of the brief's card read to their indexes by query plan. A session
open has no time gate: the cap of live sessions and that plan pin bound it.
The times below are from one run on an Apple laptop with Node 24.

- **Request size.** The body cap of every route, 16 MiB (`MAX_JSON_BYTES`). A tools/call of 16 MiB is read and
  answered (about 155 ms, most of it the parse); one byte more is `413 request_too_large`, with the plain error body
  of step 4.
- **Sessions per person.** At most 1,000 live sessions (`MAX_SESSIONS_PER_PERSON`). The next `initialize` gets HTTP
  429 with `Retry-After: 60` and JSON-RPC error `-32000`, whose `data` is the `rate_limited` body, and opens no
  session. A session idle past `mcpSessionIdleMs` frees its place. At most 10,000 sessions opened in the prefix
  window (`MAX_OPENED_PER_WINDOW`), with the same refusal, except that its `Retry-After` is the time until the
  oldest of those opens leaves the window. That lockout can last up to the whole window (at least
  `idempotencyRetentionMs`, 7 days). The count that finds the cap stops there. An open is
  bounded by these caps and by the query-plan pin of its `mcp_prefixes` statements, not by a time gate: the work
  that grows with live sessions is a sweep of at most 1,000 entries in memory, well under a millisecond, which no
  ratio over a request of a few ms can see.
- **Tool-call fan-out.** A call runs one op of the sync API, plus one upload for each inline file. `waystone_brief`
  runs the inbox, one page of the task list (`maxPageSize`, with a warning past it) and the card read. At most 10
  inline files in one call, the attachments a message takes (a card's file proofs become its attachments); 11 get
  `400 usage` before any upload. A list longer than its op takes (20 proof items, 10 attachments) goes to the op
  unchanged, which refuses it, so nothing is uploaded. Every inline item is checked before the first upload: first
  its decoded size, from its length alone (over `maxInlineFileBytes` is `proof_too_large`, before any pattern runs),
  then its base64 form, with a length check and one flat character class that cannot backtrack. A grouped pattern
  overflowed the regex stack from about 4.4 million characters, so a larger item got `internal`; now any item the
  body can carry is checked (`test_mcp.mjs` stores a 4 MiB item). The body cap still bounds an item: base64 adds a
  third, so one call carries at most about 12.5 MB of inline content (16 MiB x 3/4, less the JSON-RPC envelope; an
  item of 12 MiB already gets `413 request_too_large`). A configured `maxInlineFileBytes` above that, up to its 25 MiB
  bound, lets no larger item through; a larger file goes up with `PUT /files/{sha256}`. The uploads run after the
  board and permission steps. 10 files of 1 MiB take about 170 ms, with a turn of the event loop between uploads, and
  a `GET /meta` beside the call answers in about 33 ms.
- **Waits.** `waystone_events` with `wait` counts against the person's 64 open long-polls (`MAX_WAITS_PER_PERSON`),
  shared with `GET /events`. Past it, the tool result is `rate_limited`.
- **The brief's cards.** The sync API has no card list, so `waystone_brief` reads the newest 10,000 messages with the
  repo label (`BRIEF_CARD_SCAN`, through `message_labels_kv`) and keeps the latest 5 handoff cards on the board
  among them. Older cards are not listed, and the brief warns. Over 200,000 messages of one repo the brief takes
  about 36 ms, the same as over 20,000.
- **The prefix table.** `mcp_prefixes` has one row for each session opened in the window: at most 10,000 for each
  person. An open first deletes that person's rows older than the window (`mcp_prefixes_opened`).

## The board snapshot (B6)

`GET /boards/{board}/snapshot` (`lib/api/snapshot.mjs`) reads the page's head and rows in one store snapshot, so the
page's `cursor` is never later than the page (R-EVT-10, R-SNAP-3). Its rows are the board's undeleted messages after
the token's position, in `seq` order, through the partial index `messages_board_live (board, seq) WHERE deleted = 0`
(migration 8): one range read of at most `limit + 1` row numbers, however large the board, then one row at a time
until the page is full. The `next` token
is a page token of `lib/pages.mjs` over the `seq` of the page's last message, signed with the board as its query: a
position, not a message, so it stays valid when that message is deleted or moves away, and a token of another board,
of search or of backlinks gets `400 usage` (R-SNAP-2). A root goes through `rootView`, as in the thread read, so a
lapsed claim reads `ready` and no token or hash appears (R-SNAP-4). A link goes through `linkOf` with a slim target
(`targetOf`'s `slim`): `ref`, `board`, `id`, `status`, `stub` and `kind`, with no message or task lookup, and the stub
for a board the reader cannot read (R-SNAP-6). A page is full at `limit` messages or before its body would pass 4 MiB
(`PAGE_BYTES`, R-SNAP-7): each message's records (the message, and for a root its task view and links) are built and
measured before they are added, so a page that ends early builds one message past its end, and always holds one
message. The budget is `pageBudget` in `lib/pages.mjs`, which every paged read shares (R-BOUND-1): it counts the
envelope, each record with the comma before it, and what ending the page after the record adds: the `next` with that
record's own token (`nextTail`; for search and backlinks, whose envelope has `next: null`, 12 bytes less), the
channel page's `,"more":true`, or, for events and history, the longer of the record's cursor and the head's and one
byte for `more: false`. So a page that ends early with a `next` is exactly the size it counted, and a last page, with
no `next`, is smaller. An events or history page reserves that one byte, so it can end 1 byte before a page of
exactly 4 MiB would. R-SHARE-15's item (10): a reply hidden from the reader is left out
of `messages` by the page's own read (so sizes count after hiding), a task record lists a hidden result as
`{by, epoch, at, hidden: true}`, and a slim target that names a hidden reply is its stub. A page writes nothing, and
records no lapse (R-MSG-13).

## Shared tasks (B7)

A shared task's view lists its active participations and the results of its round, so its size has a bound of its
own (DEFAULT D-112, the contract amendment of this wave):

- **Participations and results.** At most 100 active participations plus results in one round (`CAP` in
  `lib/shared.mjs`), whether or not `max` is set; `max` (1 to 100) only lowers it. The next join gets
  `409 task_full`, and a claim on the task `409 task_claimed`. A task at the cap takes no join, so it reads `claimed`
  and is not in `state=ready`, even with no active participation (R-SHARE-5). A reopen starts a new round with no
  results.
- **The bytes of one result.** A failed result's `reason` is at most 1,000 code points (`SHARED_REASON_MAX`), on a
  participation's fail and on finish `failed`; a longer one gets `400 usage`, checked right after
  `message_not_found`. As `\u0001` escapes that is 6,000 bytes of JSON. A completed result names its reply by ID; the
  reply's text is not in the view. An actor is at most 129 characters.
- **Where the reasons go.** An entry of `results` carries its `reason` only in the task view of a thread read (the
  root's, also through `waystone_read` with `id`) and in a snapshot's task record (R-SHARE-3, D-112). Every other view of the
  task leaves the key out: the channel read, the task list, `GET /refs`, link targets (a thread read's included), the
  inbox, cards, write, claim and join results, `/batch` results, `waystone_tasks` and `waystone_brief`. `rootView` and
  `taskOf` take `{ reasons: true }` for the two that carry them. The task's own `reason` is in every view.

`bounds_shared.mjs` (in `npm run test:bounds`) builds the worst task: 100 failed results, each by a 129-character
actor with a 16-digit epoch and a reason of 1,000 U+0001 code points. It times each body that carries such views over
HTTP to a server in its own process, with a `GET /meta` beside each request, against a baseline at a tenth of the size
(linear growth, within 20 times), under a 15 s hang guard. A paged read (R-BOUND-1) is followed to its end, and each
of its pages must be within 4 MiB. The numbers below are from one run on an Apple laptop with 16 cores, Node 22, at a
load average of about 8 to 12 (other work on the machine), after the read bounds of W5; the column "Before W5" is the
same file on the same machine before them:

| Body | Bytes | Time | Before W5 |
| --- | --- | --- | --- |
| One worst task view, with the reasons (thread read, snapshot record) | 624,297 | | 624,297 |
| One worst task view, without them (every other surface) | 23,097 | | 23,097 |
| The thread read of its root | 624,673 | 5 ms | 624,673 in 4 ms |
| The first snapshot page of a board of such tasks | 3,747,852 (6 tasks; the 4 MiB page bound ends it, R-SNAP-7) | 15 ms | the same |
| The task list of 50 such tasks (one page) | 1,171,725 | 17 ms | 1,171,690 in 16 ms (no `next` then) |
| The task list of 500 (`maxPageSize`) such tasks | 3 pages, the first of 178 tasks and 4,171,149 bytes, none over 4 MiB (R-BOUND-1) | 56 ms for the first page, 154 ms for all three | one page of 11,716,541 bytes in 149 ms |
| `GET /refs` of 10 / 100 (`MAX_REFS`, R-BOUND-4) such tasks | 235,287 / 2,352,627 | 4 / 26 ms | 500 IDs: 11,763,027 in 131 ms |
| A thread read whose root links to 100 such tasks (one page) | 2,375,240 | 30 ms | 2,375,240 in 27 ms |
| A thread read whose root links to 1,000 (`MAX_LINKS`) such tasks | 6 pages, the largest 4,180,197 bytes (R-BOUND-3) | 54 ms for the first page, 307 ms for all six | one body of 23,749,338 bytes in 293 ms |
| The link list of that root, 100 / 1,000 links | 2,374,941 (one page) / 6 pages, the largest 4,179,899 bytes (R-BOUND-5) | 36 ms / 55 ms for the first page, 306 ms for all six | one body of all 1,000 links (not measured alone; the thread read above carried the same links) |
| `waystone_brief` over 500 such open tasks | 75,336 (the brief lists each task in one line, and follows the task list's pages) | 119 ms | 75,336 in 99 ms |
| A `/batch` of 10 / 100 (`maxBatchOps`) joins on tasks one short of the cap | 235,220 / 2,351,920 | 86 / 610 ms | the same bytes, in 71 / 560 ms |

Each grows linearly with the number of views it carries (about 9 to 10 times at ten times the size, over all pages).
The times moved by up to about 20 percent between the two runs on a loaded machine; paging adds no work for each
record, only one request for each page. 100 joins in a row on one task take 66 ms for joins 1 to 10 and 55 ms for
joins 91 to 100: a join reads its own task's participations and results once, so a run of joins is linear.

No page of two or more records of a paged read passes 4 MiB now, so each fits the 20 MiB that the reference client
reads of a pull reply; a record over 4 MiB comes alone on its page.

Before the reasons left these surfaces, the same task list and `GET /refs` were about 312 MB, a thread read with 100
links 62 MB (1,000 links would have passed what one JavaScript string holds), and the `/batch` of 100 joins 62 MB.
Now a shared task adds at most about 23 KB to a view. A single task's view could already carry about 120 KB before
0.4.0: a text and a `reason` of 10,000 code points each, 60,000 bytes of JSON each as escapes (worked out, not run).
So no read is larger than it could be before 0.4.0, by the view's own size. What is left:

- Every paged read pages at 4 MiB (R-BOUND-1), and `GET /refs` of 100 such tasks is about 2.2 MiB (R-BOUND-4).
- Known residuals, parked by the D-113 ruling (see "Spec questions"). A message has no size limit below the 16 MiB
  body, so three bodies are still bounded only by counts:
  - `GET /refs`: 100 targets, each with its full message. Measured: 2,352,627 bytes for 100 worst shared tasks.
    Worked out, not run: 100 messages of about 16 MiB each (a block that fills one request body) give about 1.6 GiB.
  - The inbox: every open item, with full link targets; it has no page and no count cap, so it has no finite worst
    case. Measured: 30,000 open items in 140 to 150 ms (B3). Worked out: each item can carry a message of up to about
    16 MiB, so the bytes are the open items times that.
  - `/batch` results: each op's result, as one request gives it. A write cannot end early, so a batch is not paged.
    Measured: a `/batch` of 100 joins on such tasks is 2,351,920 bytes. Worked out, not run: a label op returns the
    whole message (`writeResult`), so 100 label ops (`maxBatchOps`) on 100 messages of about 16 MiB give about
    1.6 GiB, and 16 GiB at the configured maximum of 1,000 ops.

`test_work_shared.mjs` (in `npm run test:server`) counts the work of the requests that shared tasks change, at N and
10 N shared tasks: claim-ready with ready shared tasks before the one single task (through `tasks_ready_single`), the
lazy `state=` filter, the counts (through `participations_lapse`), the sweep that records one lapsed participation,
and the channel page and channel list that count out hidden replies (through `messages_re` and
`hidden_replies_board`). Each reads the same rows at both sizes and scans no table.

## Spec questions

server-node takes these choices where the contract is silent or contradicts itself. Each is parked for a contract
change.

| Question | What server-node does |
| --- | --- |
| Repeat counts in a pattern. RFC 9485 sets no limit on `{n,m}`; PCRE2 refuses a count over 65,535. | A count above 2,000 (the program-size cap) gets `invalid_schema` as the parser reads it, with a message that names the limit, whatever its number of digits. A larger count can never fit the cap, because every copy counts at least one instruction, even the copy of an empty group or of `x{0}`. |
| The length of a pattern. | More than 4,096 characters (code points) gets `invalid_schema` before the pattern is parsed, with a message that names the limit. The contract names no limit. |
| Nesting in a pattern. | A pattern that nests groups deeper than 100 levels gets `invalid_schema` (the client module's cap). |
| `^` followed by a quantifier, such as `^*a`. RFC 9485 has no anchors; R-SCHEMA-7 adds them, and engines differ on a quantified anchor. | `invalid_schema`: a quantifier needs something to repeat. |
| The size of a compiled pattern. | More than 2,000 instructions gets `invalid_schema` (see "Schema patterns"); a class is one instruction, and its search is charged to the match budget. The contract names no limit, so another server may accept a pattern that server-node refuses. |
| The matching work of one request. The contract names no limit on the length of a string that a pattern is matched against, nor on the blocks of a message. | A request whose pattern matches would take more than 20,000,000 steps ((code points + 1) times pattern cost, summed over every block of the request) gets `422 invalid_block`, with a message that names the budget (see "Schema patterns"). Another server may accept such a request. |
| The unit of the match budget. | One budget for each request: every block of a message shares it, every op of a batch does too (ruling 7; `test_batch.mjs`), and so does every op of an MCP tool call (ruling 7; `test_mcp.mjs`); the client makes one for each write. A pattern costs its instructions plus the search of its classes and the reads of its categories, for each code point. So 200 blocks, each within the budget alone, are refused together, and a batch op past the budget gets `422 invalid_block` as its result. |
| R-FILE-3 says an upload never shows whether another person uploaded the file. The store keeps one copy of each file, by its SHA-256. | One copy for each SHA-256: an upload of bytes the server already holds skips the write, so it answers faster (about 25 ms against 70 ms for 20 MiB). The answer itself is the uploader's own record either way. Per-uploader copies would close the timing difference at the cost of storage. |
| R-SCHEMA-4 says the built-ins are exactly the definitions in `proof-item.schema.json` and `handoff-block.schema.json`. Those use `$ref`, `title`, `description` and `$defs`, which the subset of `user-schema.schema.json` does not allow in a schema response, and the Test line compares with the local built-in, which differs from them (`file` and `outputFile` are plain objects there). | Serves the local built-ins, which are in the subset. |
| How deeply a definition or block data may nest. | More than 100 levels: `invalid_schema` for a definition, `usage` for block data, so the server answers instead of overflowing its stack. |
| `GET /boards/{b}/schemas/{ref}` for a schema the board lacks. | `422 schema_not_found`. |
| A label request that sets and unsets the same key. | `400 usage`. |
| `limit` on `threads` has no maximum. | Capped at `limits.maxPageSize` (500 by default), as on `GET /events`. |
| The number of needs of one task. R-NEEDS has no limit. | More than 100 gets `400 usage` (see "Resource bounds"). |
| How far the cycle check of R-NEEDS-2 may walk. | More than 10,000 need links behind the new needs gets `422 invalid_needs`, with a message that names the limit. |
| How many tasks may wait on one task. R-NEEDS-3 readies them all in the completion's step. | At most 1,000 waiting tasks on one open task; the next gets `422 invalid_needs`, with a message that names the limit. A completed need has no limit: nothing waits on it. |
| The proof items of a complete. R-CARD-2 limits a card to 20; complete has no limit. | More than 20 gets `400 usage`. |
| The length of a proof item's `command` and `url`. `proof-item.schema.json` sets `maxLength` only on `summary` (500) and `output` (4,000), and R-PROOF-8 cuts only those two. | No limit below the 16 MiB body; both are stored whole, in the result reply or the card's block. A complete whose two strings fill the body takes about 300 ms, and a `GET /meta` beside it about 250 ms (see "Resource bounds"). Ruled: a request near the 16 MiB body cap costs up to about 1 s of parse and validation, and the contract sets the body cap, so server-node adds no limit of its own. |
| The label conditions of a claim-ready. | More than 64 gets `400 usage`. |
| How many label rows a claim-ready may check. When every condition holds for most ready tasks and none holds for all, the scan checks each ready task. | No cap: 88 ms over 10,000 ready tasks and 880 ms over 100,000, with 64 such conditions (a probe; see "Resource bounds"). Accepted with this measurement: a cap on the candidates a scan reads would answer `nothing_ready` for a match it did not reach. |
| How many labels a message may have. The contract names no per-message label limit: R-LABEL-1 limits each key and value, not their number or their sum, and R-EVT-12 stores the message, its labels included, with each event. | At most 64 caller labels for each message, where `board.*` and `waystone.*` labels do not count, and at most 16 KiB of label keys and values (UTF-8), where all labels count. A write that sets caller labels and would take the message past a limit, or further past one, gets `400 invalid_label`, with a message that names the limit, and the client refuses the same writes. Another server may accept a message that server-node refuses. Events keep their full copy of the message (R-EVT-12): events that referred to shared labels would show a later change to them. At the cap, a fan-out of 1,000 waiters or 500 lapses takes about 160 ms; before it, with about 1 MB of labels on each task, about 7 s (see "Resource bounds"). |
| `GET /inbox` has no page and no sign of a cut. | Every open item, oldest first: server-node leaves nothing out. 30,001 items answer in about 150 ms (see "Resource bounds"). |
| R-LEASE-2 records every lapse of a board "first", and "the expiry is its own atomic step". | server-node reads "its own atomic step" as: each expiry is atomic, and apart from the write's own step. Each expiry's state change, `task.expired` and `task.ready` commit together, in a transaction of up to 500 expiries, with a turn of the event loop between transactions, so 10,000 lapses do not stop the server for half a second. Every lapse on the board is recorded before the write's idempotency lookup and its own events, and stays recorded when the write fails. Each transaction reads the lapsed claims again inside itself, so a lapse is recorded exactly once, even when another write runs between two transactions and records lapses too. |
| How many links a message may have. R-LINK has no limit, and a status change opens a notice for every link to the message (R-LINK-7). | At most 1,000 links from one message and 1,000 to one message; the next gets `400 usage`, with a message that names the limit. |
| How many links one card may make (R-CARD-7). | At most 100; more gets `400 usage`, and nothing is written. |
| The messages one search reads. R-SEARCH-1 asks for a substring match on the folded text, which no index serves. | The search walks every message of the store, newest first, until it has `limit` + 1 hits: linear in the store when hits are few (about 10 ms over 100,000 messages). Accepted with this measurement, as for the list filters; a full-text index would change what a substring matches. |
| A search, backlinks or history `limit` over `maxPageSize`. | Served as `maxPageSize`, as on `GET /events` and `threads`. |
| A notice opened during a lapse that no write has recorded (R-LINK-7). | Ruled: the notice is a record of the last recorded transition, so its whole `link.target` (the `status`, the `task` with its claim, and the `board.task` label) shows the recorded state, `claimed`. Reads of the link itself (`GET …/links`, `GET /refs`) show the lapse (R-LINK-2). |
| Which links a moved message keeps. | All of them: a link's board is its source's board now, so links from the thread move with it, and links to it stay and follow it (R-MOVE-1). `GET /refs` follows a moved reference; other paths that name the old board answer `409 message_moved`. |
| The body size of the reads that the read bounds do not bound: `GET /refs` (100 targets), the inbox (every open item, link items with full targets) and `/batch` results. A message has no size limit below the 16 MiB body, so each can carry many messages of several MiB. | No byte bound. Parked by the D-113 ruling: the inbox has no page, a write cannot end early, and `GET /refs` is bounded by its count of 100. Their worst cases are in "Shared tasks (B7)". |
| A link whose source is a hidden reply (R-SHARE-15). The rule hides the reply, and says nothing of backlinks or snapshot links from it. | Ruled (brief ruling 10): such a link is left out of backlinks and snapshot `links` for a reader who cannot see the reply. server-node makes links from thread roots only (R-LINK-1), so no such link exists, and nothing is filtered. |
| A link add whose target is a reply hidden from the person (R-SHARE-15). | Ruled (brief ruling 11): `404 message_not_found`, as item (3) answers for the reply's own `{id}`. `GET /refs` of it gives the stub (item (5)). |
| How a reply hidden from a person shows in `GET .../channels` and a channel page. | The channel count and `replyCount` leave it out, and `lastReplyAt` is the newest visible reply's (or `null`). The channel list reads the board's `hidden_replies` rows; a channel page reads each root's replies, as before. |
| A batch op whose single endpoint this server does not serve (none today; `test_batch.mjs` removes the `finish` route to make one). | A route error: `404 route_not_found` for the whole batch, nothing applied (R-BATCH-8). |
| A batch `link.remove` names a link only, but its single endpoint's path also names the link's source message (R-BATCH-5), and R-LINK-8 answers an unknown link with `404 link_not_found`. | Ruled: the op finds the source from the link only when that message is on the op's board now. An unknown link, a link from another board and a link whose source moved off the board all get `404 link_not_found`, whose text names only the link ID sent, so the answer shows nothing of a board the person may not read (D-42). |
| Whether a source card's `links` (R-CARD-7) count as its content on an update (R-SOURCE-2). | Ruled: they do. An update that adds a link is a change: not `replayed`, it emits the `link.added` events, and its `cursor` is the last of them (R-EVT-9). An update with the same content and the same links is a replay that emits nothing. A card's `cursor`, and its key replay's, is always the write's last event, its `link.added` events included. |
| An empty entry in `GET /refs` `ids`, such as a trailing comma. R-LINK-5 is silent. | `400 usage`, as the reference client refuses `parseRef('')`. An empty entry counts toward the 100 (R-BOUND-4). |
| R-MOVE-4's `409 message_moved` puts the new qualified ID, with its board, in `next`, also for a reader of the old board who cannot read the new one. | As the rule says: `next` names the new board. |
| A lone surrogate, or a non-finite number, inside one batch op's body. R-BATCH-8 applies argument errors to each op alone; R-MSG-14 applies to the request body. | The batch body is not I-JSON, so the whole batch gets `400 usage` and nothing is applied, as the rule for request bodies says. |
| A batch whose own `Waystone-Agent` header is set. | Ignored: each op's `agent` sets its actor (R-BATCH-4). |
| A task create with both `root` and `channel` or `text`. | `400 usage`. |
| R-SOURCE-2 lists what a source card update replaces (the block, the text, the status and the inbox) and says nothing of attachments. R-MSG-7 makes attachments immutable apart from that update. | An update sets the attachments as a new card with the same content would: the request's attachments, then each file of its proof (R-PROOF-9), with their file references. So the card attaches the file its block names, and a reader of the board reads that file through it. Test: `test_cards.mjs`, "an update with file proof attaches the file, as a new card does, and the board reads it". |
| Where MCP sessions live. | In memory: a restart ends every session, and its client gets `404` and starts a new one. The prefixes issued to each person are kept in the store (`mcp_prefixes`) for max(`maxCheckoutLeaseMs`, `idempotencyRetentionMs`), so a restart does not issue a default actor again within that window (R-MCP-3). |
| How many MCP sessions one person may hold or open. The contract names no limit. | 1,000 live, and 10,000 opened within the prefix window. Past either, `initialize` gets HTTP 429 and JSON-RPC error `-32000`, whose `data` is the `rate_limited` body. `Retry-After` is 60 on the live cap; on the window cap it is the time until the oldest open in the window leaves it, which can be up to the window (at least 7 days). The contract names a JSON-RPC code only for a version refusal (`-32001`). |
| How many inline files one tool call may carry. R-MCP-8 bounds the size of each, not their number. | At most 10, the attachments a message takes: more gets `400 usage` before any upload (see "Resource bounds (B5)"). |
| R-MCP-3: an `Mcp-Session-Id` "whatever its form (empty, long or not ASCII included)" gets `404`. | Two exceptions. Request headers over 16 KiB in total (Node's default `maxHeaderSize`) get Node's `431` before the router runs, on every route, so an `Mcp-Session-Id` of about 16,000 characters or more gets `431`; shorter IDs get `404`. `GET /mcp` gets `405` with `Allow: POST, DELETE` whatever its session ID (the transport allows 405 on GET), so another person's ID and an unknown ID get the same answer there too. |
| A body over 16 MiB on `/mcp`. | `413 request_too_large` with the plain error body, as on every route (step 4); not a JSON-RPC error. |
| `waystone_brief`'s cards. The sync API has no card list. | The latest 5 handoff cards among the newest 10,000 messages with the repo label; older cards are not listed, and the brief warns. |
| `waystone_read` of a message on a board the person cannot read. | A stub `{ref, stub, cursor}`, as the suite's rule test for R-MCP-5 expects: `stub` is the target that `GET /refs` gives for the qualified ID (R-LINK-4), the message's reference, board, ID and status, and nothing else, and `cursor` is that read's. The tool runs the refs op itself, with the board the call named, so an ID from another board gets `404 message_not_found`, as a missing one does (D-42). A message that moved to a board the person reads is followed, as `GET /refs` follows it (R-MOVE-5), and read there. A person who reads the old board does not take this path: `waystone_read` of the old reference runs the thread read, and gets `409 message_moved` with the new reference, as `GET /boards/{old}/messages/{id}` does (R-MOVE-4). |
| An unexpected fault inside a tool. | An `isError` result `internal: ...` (R-MCP-5), logged on stderr; not a JSON-RPC error. |

## Layout

| File | Role |
| --- | --- |
| `server.mjs` | The command line, the route list, the start-up checks, and the production sync of the config into the store. |
| `admin.mjs` | Writes the config file. |
| `lib/http.mjs` | The envelope: precedence steps 1 to 4 (version, authentication, route, body size) and the response headers. |
| `lib/ops.mjs` | Steps 5 onward for one operation: board, permission, arguments, idempotency, and the write transaction. MCP (B5) and batch (B4) call the same runner. |
| `lib/store.mjs` | The SQLite store, its migrations and its transactions. |
| `lib/model.mjs` | IDs, cursors, the message object, events and stubs. |
| `lib/schemas.mjs` | The JSON Schema subset, block data checks and the built-in schemas. Patterns go through `client/lib/iregexp.mjs`. |
| `lib/api/*.mjs` | The operations, one module per area: `meta`, `messages`, `snapshot` (the board snapshot of B6), `schemas`, `files`, `events`, `tasks`, `cards` (cards, source cards, the inbox and resolve), `testmode`, `mcp`, and the cross-board routes of B4 (`cross` lists them): `links` (links, notices, `GET /refs`), `move`, `views` (counts, history, backlinks, search) and `batch`. |
| `lib/links.mjs`, `lib/pages.mjs` | The link model (references, targets, stubs, notices' targets) and signed page tokens. |
| `lib/api/mcp.mjs` | The MCP endpoint at `/mcp`: the JSON-RPC envelope, `initialize`, and the JSON-RPC form of a version refusal (R-VER-11). |
| `lib/tools.mjs` | The eight MCP tools, each on the ops of the sync routes through `runOp`; the served input schemas (`$ref` inlined); `waystone_brief`. |
| `lib/sessions.mjs` | MCP sessions, in memory, and the prefixes issued to each person (`mcp_prefixes`). |
| `lib/tasks.mjs`, `lib/proof.mjs` | The task model (state, claims, leases and their expiry, needs) and proof items. |
| `lib/shared.mjs` | Shared tasks (W4): participations and results, the lazy state of reads, join, the completion rules, finish and the stops, the lapse of one participation, and blind results. |
| `lib/labels.mjs` | Message labels as rows: a message's labels in their order, one label, and the SQL of a label condition. |
| `lib/config.mjs`, `lib/version.mjs`, `lib/ijson.mjs`, `lib/clock.mjs`, `lib/notify.mjs`, `lib/errors.mjs` | Config checks, the version range, I-JSON parsing, the test clock, long-poll wake-ups, error codes. |

## Rule table

One row for each rule in `spec/rules/behavior.md` that does not end in `-C<n>` (S-8). "B1" rows
name the tests that prove the rule; the files are in this folder. `test_readme.mjs` checks that the table has
exactly these rows, and that each B1 row's test files name the rule.

| Rule | Part | Test, or why not yet |
| --- | --- | --- |
| R-VER-1 | B1 | test_handshake.mjs, test_testmode.mjs; fixtures `meta`, `deprecation-warning` |
| R-VER-2 | client | Client rule: the client sends the header. The server side is R-VER-3. |
| R-VER-3 | B1 | test_handshake.mjs; fixture `upgrade-required` |
| R-VER-4 | B1 | test_idempotency.mjs; fixture `upgrade-required` |
| R-VER-5 | B1 | test_handshake.mjs; fixture `meta` |
| R-VER-6 | B1 | test_handshake.mjs |
| R-VER-7 | client | Client rule. |
| R-VER-8 | B1 | test_testmode.mjs; fixture `deprecation-warning` |
| R-VER-9 | B4 | test_batch.mjs |
| R-VER-10 | none | Rule for contract versions, not for a server. |
| R-VER-11 | B5 | test_mcp.mjs, test_handshake.mjs; fixture `mcp-initialize-and-call`; the suite's rule tests (area mcp) |
| R-VER-12 | B1 | test_messages.mjs (the message object); the claim result and the task view: the fixtures of ci/fixtures.txt, checked by the suite |
| R-VER-13 | B1 | test_handshake.mjs (meta lists `shared-tasks` and `board-snapshot`, the capabilities of 0.3.0 and 0.4.0); fixture `meta` |
| R-VER-14 | B1 | test_testmode.mjs; fixture `range-rules` |
| R-TIME-1 | B1 | test_messages.mjs |
| R-TIME-2 | B1 | test_events.mjs (`wait` and `ms`), test_tasks.mjs (`leaseMs: "30m"` on a claim) |
| R-TIME-3 | client | Client rule. The server issues opaque `c<n>` cursors. |
| R-TIME-4 | B1 | test_testmode.mjs |
| R-TIME-5 | B2 | test_events.mjs (the event order), test_writes.mjs (the channel read), test_tasks.mjs (the task list) |
| R-AUTH-1 | B1 | test_handshake.mjs, test_testmode.mjs |
| R-AUTH-2 | B1 | test_messages.mjs |
| R-AUTH-3 | B1 | test_messages.mjs; fixture `post` |
| R-AUTH-4 | B1 | test_messages.mjs; fixture `post` |
| R-AUTH-5 | B1 | test_messages.mjs, test_store.mjs |
| R-AUTH-6 | client | Client rule. |
| R-AUTH-7 | B3 | test_tasks.mjs, test_writes.mjs; fixture `person-matches-actors` |
| R-PERM-1 | B1 | test_messages.mjs, test_store.mjs |
| R-PERM-2 | B1 | test_messages.mjs |
| R-PERM-3 | B1 | test_messages.mjs, test_handshake.mjs, test_writes.mjs, test_schemas.mjs (post, reply, edit, delete, react, label, reads, schemas; the task operations come with B3) |
| R-PERM-4 | B1 | test_messages.mjs |
| R-PERM-5 | B1 | test_events.mjs (events), test_links.mjs (link events and refs, B4) |
| R-PERM-6 | B1 | test_messages.mjs |
| R-ID-1 | B1 | test_messages.mjs |
| R-ID-2 | B2 | test_messages.mjs (post), test_writes.mjs (reply); card and task create come with B3 |
| R-ID-3 | B1 | test_messages.mjs; fixture `post` |
| R-ID-4 | B1 | test_messages.mjs (the path segment), test_links.mjs (links and refs, B4) |
| R-ID-5 | B1 | test_messages.mjs, test_events.mjs |
| R-ID-6 | B1 | test_messages.mjs (`ref`), test_tasks.mjs (`needs`), test_links.mjs (link `from` and `to`, and a link notice's inbox `id`) |
| R-MSG-1 | B1 | test_messages.mjs; fixture `post` |
| R-MSG-2 | B1 | test_messages.mjs; fixture `post` |
| R-MSG-3 | B1 | test_messages.mjs |
| R-MSG-4 | B1 | test_messages.mjs |
| R-MSG-5 | B2 | test_messages.mjs, test_schemas.mjs (the default text of a block-only post); fixture `i-json` |
| R-MSG-6 | B2 | test_writes.mjs |
| R-MSG-7 | B2 | test_writes.mjs. The source card update is B3. |
| R-MSG-8 | B2 | test_writes.mjs, test_files.mjs, test_tasks.mjs (a task root's delete cancels its task) |
| R-MSG-9 | B2 | test_writes.mjs |
| R-MSG-10 | B2 | test_messages.mjs, test_writes.mjs (the thread read, `threads` and its filters), test_tasks.mjs (`task` in the thread read) |
| R-MSG-11 | B2 | test_writes.mjs (reply, edit, delete, react, label); move and resolve come with B4 and B3 |
| R-MSG-12 | B2 | test_writes.mjs |
| R-MSG-13 | B1 | test_messages.mjs |
| R-MSG-14 | B1 | test_messages.mjs (C10); fixture `i-json` |
| R-OWN-1 | B2 | test_writes.mjs; test_cards.mjs for a source card (R-SOURCE-4) |
| R-OWN-2 | B3 | test_tasks.mjs |
| R-OWN-3 | B2 | test_writes.mjs |
| R-REV-1 | B2 | test_writes.mjs; fixture `revision-conflict` |
| R-REV-2 | B2 | test_writes.mjs; fixture `revision-conflict`. The move comes with B4. |
| R-REV-3 | B4 | test_move.mjs |
| R-REV-4 | B2 | test_writes.mjs |
| R-IDEM-1 | B1 | test_idempotency.mjs |
| R-IDEM-2 | B1 | test_idempotency.mjs; fixture `idempotent-replay` |
| R-IDEM-3 | B1 | test_idempotency.mjs, test_writes.mjs, test_schemas.mjs, test_files.mjs; fixture `idempotent-replay` |
| R-IDEM-4 | B2 | test_writes.mjs (edit, delete, and a react and a label replayed with their keys), test_schemas.mjs (schema create); the claim replay comes with B3 |
| R-IDEM-5 | B1 | test_idempotency.mjs |
| R-IDEM-6 | B1 | test_races.mjs |
| R-IDEM-7 | B1 | test_idempotency.mjs |
| R-IDEM-8 | B3 | test_tasks.mjs |
| R-IDEM-9 | B3 | test_tasks.mjs; fixture `claim-replay-after-end`. The store files are 0600 (test_store.mjs) |
| R-LABEL-1 | B1 | test_messages.mjs (caller labels on a post); test_writes.mjs (the label cap of a message, which the contract does not set: see "Spec questions") |
| R-LABEL-2 | B1 | test_messages.mjs (caller labels on a post) |
| R-LABEL-3 | B2 | test_writes.mjs |
| R-LABEL-4 | B2 | test_writes.mjs |
| R-LABEL-5 | B2 | test_writes.mjs: a reserved key in `ifUnset` passes and in `if` fails on a message that is not a card; the Test line's `if: {"waystone.status": "done"}` on a done card passes (the card has the `repo` that R-CARD-3 asks for). The suite's case stays parked in `ci/rules.txt`: its card has no `repo`. |
| R-LABEL-6 | B2 | test_events.mjs (events), test_writes.mjs (`threads`, on the root) |
| R-LABEL-7 | B2 | test_writes.mjs (`waystone.deleted` and `waystone.inbox` on delete); the card, source and proof labels come with B3 |
| R-SCHEMA-1 | B2 | test_schemas.mjs |
| R-SCHEMA-2 | B2 | test_schemas.mjs |
| R-SCHEMA-3 | B2 | test_messages.mjs, test_schemas.mjs |
| R-SCHEMA-4 | B2 | test_schemas.mjs. See "Spec questions". |
| R-SCHEMA-5 | B2 | test_messages.mjs, test_schemas.mjs; fixture `i-json` |
| R-SCHEMA-6 | B2 | test_schemas.mjs |
| R-SCHEMA-7 | B2 | test_schemas.mjs (every case of the Test line over HTTP, and U+2028; C11); client/test_schemas.mjs (the matcher). See "Schema patterns". |
| R-TASK-1 | B3 | test_tasks.mjs |
| R-TASK-2 | B3 | test_tasks.mjs |
| R-TASK-3 | B3 | test_tasks.mjs |
| R-TASK-4 | B3 | test_tasks.mjs; fixture `create-claim-replay` |
| R-TASK-5 | B3 | test_tasks.mjs |
| R-TASK-6 | B3 | test_tasks.mjs, test_races.mjs |
| R-TASK-7 | B3 | test_tasks.mjs |
| R-TASK-8 | B3 | test_tasks.mjs |
| R-PREC-1 | B1 | test_handshake.mjs |
| R-PREC-2 | B3 | test_tasks.mjs, test_cards.mjs |
| R-PREC-3 | B2 | test_writes.mjs |
| R-PREC-4 | B2 | test_writes.mjs; the source card guard: test_cards.mjs (R-SOURCE-4) and the suite's R-PREC-4 |
| R-PREC-5 | B3 | test_cards.mjs |
| R-PREC-6 | B1 | test_idempotency.mjs; fixture `revision-conflict` |
| R-CLAIM-1 | B3 | test_tasks.mjs |
| R-CLAIM-2 | B3 | test_races.mjs |
| R-CLAIM-3 | B3 | test_tasks.mjs; fixture `claim-and-lose` |
| R-CLAIM-4 | B3 | test_tasks.mjs |
| R-CLAIM-5 | B3 | test_tasks.mjs |
| R-CLAIM-6 | B3 | test_tasks.mjs |
| R-CLAIM-7 | B3 | test_tasks.mjs, test_races.mjs |
| R-CLAIM-8 | B3 | test_tasks.mjs |
| R-LEASE-1 | B3 | test_tasks.mjs |
| R-LEASE-2 | B3 | test_tasks.mjs, test_races.mjs |
| R-LEASE-3 | B3 | test_tasks.mjs; fixture `claim-lost-after-lapse` |
| R-LEASE-4 | B3 | test_tasks.mjs |
| R-LEASE-5 | B3 | test_tasks.mjs, test_races.mjs |
| R-LEASE-6 | B3 | test_tasks.mjs |
| R-LEASE-7 | B3 | test_tasks.mjs |
| R-LEASE-8 | B1 | test_events.mjs (the long-poll wait is real time under a frozen clock), test_tasks.mjs (lease times under the frozen clock) |
| R-NEEDS-1 | B3 | test_tasks.mjs |
| R-NEEDS-2 | B3 | test_tasks.mjs |
| R-NEEDS-3 | B3 | test_tasks.mjs |
| R-NEEDS-4 | B3 | test_tasks.mjs |
| R-NEEDS-5 | B3 | test_tasks.mjs |
| R-NEEDS-6 | B3 | test_tasks.mjs |
| R-SHARE-1 | W4 | test_handshake.mjs, test_fixtures_smoke.mjs; fixture `meta` |
| R-SHARE-2 | W4 | test_shared.mjs, test_tasks.mjs, test_handshake.mjs |
| R-SHARE-3 | W4 | test_shared.mjs (the reasons of `results` only in the thread read and the snapshot), test_work_shared.mjs, bounds_shared.mjs; fixture `shared-join-and-full` |
| R-SHARE-4 | W4 | test_shared.mjs, test_races.mjs; fixture `shared-join-and-full` |
| R-SHARE-5 | W4 | test_shared.mjs, test_work_shared.mjs; fixture `shared-join-and-full` |
| R-SHARE-6 | W4 | test_shared.mjs |
| R-SHARE-7 | W4 | test_shared.mjs; fixture `shared-completion-all` |
| R-SHARE-8 | W4 | test_shared.mjs; fixture `shared-finish` |
| R-SHARE-9 | W4 | test_shared.mjs, test_tasks.mjs; fixture `shared-finish` |
| R-SHARE-10 | W4 | test_shared.mjs |
| R-SHARE-11 | W4 | test_shared.mjs (a sweep's lapse records its waiters' boards first, R-LEASE-2); fixture `shared-lapse` |
| R-SHARE-12 | W4 | test_races.mjs |
| R-SHARE-13 | W4 | test_shared.mjs |
| R-SHARE-14 | W4 | test_shared.mjs |
| R-SHARE-15 | W4 | test_blind.mjs, test_shared.mjs; fixture `shared-blind` |
| R-SHARE-16 | W4 | test_mcp.mjs, test_batch.mjs |
| R-PROOF-1 | B3 | test_tasks.mjs, test_cards.mjs |
| R-PROOF-2 | B3 | test_tasks.mjs |
| R-PROOF-3 | B3 | test_tasks.mjs |
| R-PROOF-4 | B3 | test_tasks.mjs |
| R-PROOF-5 | B3 | test_tasks.mjs |
| R-PROOF-6 | B3 | test_tasks.mjs |
| R-PROOF-7 | B3 | test_tasks.mjs |
| R-PROOF-8 | B3 | test_tasks.mjs |
| R-PROOF-9 | B3 | test_tasks.mjs |
| R-PROOF-10 | B3 | test_tasks.mjs |
| R-PROOF-11 | B3 | test_tasks.mjs |
| R-CARD-1 | B3 | test_cards.mjs |
| R-CARD-2 | B3 | test_cards.mjs |
| R-CARD-3 | B3 | test_cards.mjs |
| R-CARD-4 | B3 | test_cards.mjs |
| R-CARD-5 | B3 | test_tasks.mjs |
| R-CARD-6 | B3 | test_cards.mjs |
| R-CARD-7 | B4 | test_cards.mjs |
| R-INBOX-1 | B3 | test_cards.mjs |
| R-INBOX-2 | B3 | test_cards.mjs |
| R-INBOX-3 | B3 | test_cards.mjs |
| R-INBOX-4 | B3 | test_cards.mjs |
| R-INBOX-5 | B3 | test_cards.mjs |
| R-INBOX-6 | B3 | test_cards.mjs |
| R-INBOX-7 | B3 | test_cards.mjs |
| R-INBOX-8 | B3 | test_cards.mjs |
| R-INBOX-9 | B3 | test_cards.mjs |
| R-INBOX-10 | B4 | test_links.mjs |
| R-SOURCE-1 | B3 | test_cards.mjs |
| R-SOURCE-2 | B3 | test_cards.mjs |
| R-SOURCE-3 | B3 | test_cards.mjs |
| R-SOURCE-4 | B3 | test_cards.mjs |
| R-SOURCE-5 | B3 | test_cards.mjs |
| R-SOURCE-6 | B3 | test_cards.mjs |
| R-SOURCE-7 | B3 | test_cards.mjs |
| R-LINK-1 | B4 | test_links.mjs |
| R-LINK-2 | B4 | test_links.mjs |
| R-LINK-3 | B4 | test_links.mjs |
| R-LINK-4 | B4 | test_links.mjs |
| R-LINK-5 | B4 | test_links.mjs |
| R-LINK-6 | B1 | test_events.mjs (`ids` pulls and their stubs) |
| R-LINK-7 | B4 | test_links.mjs |
| R-LINK-8 | B4 | test_links.mjs |
| R-LINK-9 | B4 | test_links.mjs |
| R-MOVE-1 | B4 | test_move.mjs |
| R-MOVE-2 | B4 | test_move.mjs |
| R-MOVE-3 | B4 | test_move.mjs |
| R-MOVE-4 | B4 | test_move.mjs |
| R-MOVE-5 | B4 | test_move.mjs |
| R-MOVE-6 | B4 | test_move.mjs |
| R-EVT-1 | B1 | test_idempotency.mjs; fixture `idempotent-replay` |
| R-EVT-2 | B1 | test_events.mjs |
| R-EVT-3 | B1 | test_races.mjs |
| R-EVT-4 | B1 | test_events.mjs; fixture `events-page` |
| R-EVT-5 | B1 | test_events.mjs |
| R-EVT-6 | B1 | test_events.mjs |
| R-EVT-7 | B1 | test_events.mjs |
| R-EVT-8 | B1 | test_events.mjs; fixture `idempotent-replay` |
| R-EVT-9 | B1 | test_messages.mjs, test_events.mjs; fixture `post` |
| R-EVT-10 | B2 | test_messages.mjs, test_events.mjs, test_writes.mjs (thread and `threads` reads), test_races.mjs (the race) |
| R-EVT-11 | B1 | test_events.mjs (`message.posted`); test_writes.mjs (B2's `message.edited`, `message.deleted`, `reactions.changed`, `labels.changed` and `schema.created`, each checked against `event.schema.json` with `ci/check_shapes.py`; skipped when `uv` is not installed, and failed then when `CI=true`) |
| R-EVT-12 | B1 | test_events.mjs; test_writes.mjs (the `message.edited` event's message has the new text and revision 2, and each B2 event carries the message after its change) |
| R-EVT-13 | B1 | test_events.mjs; fixtures `cursor-expired`, `cursor-pruned` |
| R-SNAP-1 | B6 | test_snapshot.mjs (the order of roots and replies, a deleted message, tasks and links on their root's page, the check order) |
| R-SNAP-2 | B6 | test_snapshot.mjs (a token after its message is deleted or moved, a token of another board, position or query, a limit above `maxPageSize`) |
| R-SNAP-3 | B6 | test_snapshot.mjs (the page cursor, a post between pages, a thread moved in and out between pages) |
| R-SNAP-4 | B6 | test_snapshot.mjs (a claim without its token, a lapsed claim as `ready` with no write, a stub link target) |
| R-SNAP-5 | B6 | test_snapshot.mjs, test_handshake.mjs (meta lists `board-snapshot`) |
| R-SNAP-6 | B6 | test_snapshot.mjs (slim targets with exactly six keys, the thread read's full target, no target text in the page) |
| R-SNAP-7 | B6 | test_snapshot.mjs (large messages, 14 roots of 1,000 links, the envelope counted at 50 bytes over and 100 under, one message over 4 MiB on its own page) |
| R-BOUND-1 | W5 | test_read_bounds.mjs (task-list, thread-read, link-list, channel, search, backlinks, events and history pages 1 byte under, at and 1 byte over 4 MiB; a record over 4 MiB alone on its page for each; a root over 4 MiB alone on the first page; 100 tasks of large text and labels) |
| R-BOUND-2 | W5 | test_read_bounds.mjs (insertion order with each task once, `next` exactly with `more`, filters and `before` with `after`, a token of other filters, another board, a snapshot or none) |
| R-BOUND-3 | W5 | test_read_bounds.mjs (root, replies, then links; later pages without the root; one page with no `next` or `more` when the thread fits; a deleted reply and a removed link at a page's end; tokens of another thread, board or endpoint; `waystone_read` with `after`) |
| R-BOUND-4 | W5 | test_links.mjs (100 IDs, 101, and 100 with an empty entry) |
| R-BOUND-5 | W5 | test_read_bounds.mjs (the link list's pages in order, `more` and `next` together, one page with `more: false` and no `next`, a token of another root, of a thread read or none, and a token whose link was removed) |
| R-BOUND-6 | W5 | test_read_bounds.mjs (`more: true` only on a page that ends early, `before` continues, no `more` key at `limit` or at the last thread) |
| R-BOUND-7 | W5 | test_read_bounds.mjs (search and backlinks pages that end early carry a `next` that `page` continues) |
| R-BOUND-8 | W5 | test_read_bounds.mjs (events and history pages that end early carry `more: true` and their last event's `cursor`, and `after` continues; a last page whose head cursor is longer than its last event's stays within 4 MiB) |
| R-SEARCH-1 | B4 | test_views.mjs |
| R-SEARCH-2 | B4 | test_views.mjs |
| R-SEARCH-3 | B4 | test_views.mjs |
| R-VIEW-1 | B4 | test_views.mjs |
| R-VIEW-2 | B4 | test_views.mjs |
| R-VIEW-3 | B4 | test_views.mjs |
| R-VIEW-4 | none | Not a server test (the release review checks it); server-node serves the R-SEARCH and R-VIEW routes at 0.3.0 with no capability name. |
| R-FILE-1 | B2 | test_files.mjs; fixture `file-attach-needs-read` |
| R-FILE-2 | B2 | test_files.mjs |
| R-FILE-3 | B2 | test_files.mjs; fixture `file-attach-needs-read` |
| R-FILE-4 | B2 | test_messages.mjs, test_files.mjs; fixture `file-attach-needs-read`. Proof items come with B3. |
| R-FILE-5 | B2 | test_files.mjs; fixture `file-attach-needs-read` |
| R-FILE-6 | B2 | test_files.mjs; fixture `file-attach-needs-read` |
| R-BATCH-1 | B4 | test_batch.mjs |
| R-BATCH-2 | B4 | test_batch.mjs |
| R-BATCH-3 | B4 | test_batch.mjs |
| R-BATCH-4 | B4 | test_batch.mjs |
| R-BATCH-5 | B4 | test_batch.mjs |
| R-BATCH-6 | B4 | test_batch.mjs |
| R-BATCH-7 | B4 | test_batch.mjs |
| R-BATCH-8 | B4 | test_batch.mjs |
| R-BATCH-9 | B4 | test_batch.mjs |
| R-MCP-1 | B5 | test_mcp.mjs; fixture `mcp-initialize-and-call` |
| R-MCP-2 | B5 | test_mcp.mjs; fixture `mcp-initialize-and-call` |
| R-MCP-3 | B5 | test_mcp.mjs (another person's session answers as an unknown one, headers included; prefixes across a restart); fixtures `mcp-initialize-and-call`, `mcp-session-lifetime`, `mcp-i-json` |
| R-MCP-4 | B5 | test_mcp.mjs (the served schemas; the inliner on property names, brief ruling 8, on data values and on `$ref` cycles) |
| R-MCP-5 | B5 | test_mcp.mjs; fixtures `mcp-initialize-and-call`, `mcp-idempotency-key` |
| R-MCP-6 | B5 | test_mcp.mjs; fixture `mcp-i-json` |
| R-MCP-7 | B5 | test_mcp.mjs; fixture `mcp-initialize-and-call` |
| R-MCP-8 | B5 | test_mcp.mjs (inline files after the permission check, every item's size and the count); bounds_mcp.mjs (at most 10 inline files in one call) |
| R-MCP-9 | B5 | test_mcp.mjs; bounds_mcp.mjs (the card read) |
| R-MCP-10 | B5 | test_mcp.mjs |
| R-MCP-11 | B5 | test_mcp.mjs |
| R-MCP-12 | B5 | test_mcp.mjs (the keys of every write tool; a link notice closed through its sync route; a card's links, its cursor and a source card update's replay); fixtures `mcp-initialize-and-call`, `mcp-idempotency-key` |
| R-MCP-13 | B5 | test_mcp.mjs; fixture `mcp-session-lifetime` |
| R-TEST-1 | B1 | test_testmode.mjs; fixture `test-mode-fence` |
| R-TEST-2 | B1 | test_testmode.mjs; fixture `test-mode-fence` |
| R-TEST-3 | B1 | test_testmode.mjs; fixtures `control-token-scope`, `test-hold` |
| R-TEST-4 | B1 | test_testmode.mjs |
| R-TEST-5 | B1 | test_testmode.mjs |
| R-TEST-6 | B1 | test_events.mjs |
| R-TEST-7 | B1 | test_testmode.mjs; README "Test mode and production data" |
| R-TEST-8 | client | Client rule. |
| R-TEST-9 | B1 | test_testmode.mjs, test_races.mjs; fixture `test-hold` |
| R-TEST-10 | B1 | test_testmode.mjs; README "The test marker and the control token" |
| R-TEST-11 | B1 | test_testmode.mjs; fixture `control-token-scope` |
| R-TEST-12 | B1 | test_events.mjs; fixture `cursor-pruned` |
