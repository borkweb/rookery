# Changes

Each contract version has a section here: what changed on the wire, which rules and defaults changed, and how each finding of the review before it was resolved. A minor or patch may only make the kinds of change that R-VER-10 allows; the release review checks each one against this list.

## 0.4.0

0.4.0 is a minor under R-VER-10: it only adds. A client or server that uses none of the new features behaves as under 0.3.0. It adds the board snapshot, which a client needs to build its first copy of a board and to rebuild the copy after `410 cursor_expired` (R-SYNC-C1).

### Board snapshot

Wire changes:

- New endpoint `GET /boards/{board}/snapshot` (operationId `boardSnapshot`), with the query parameters `after` and `limit`, in the server profile only. Its response shape is `snapshotPage` in `envelopes.schema.json`: `board`, `cursor`, `messages`, `tasks`, `links`, `more` and, when more messages follow, `next`.
- New capability `board-snapshot` in `meta.schema.json` `$defs/capability`.
- `snapshotPage` lists its links as `snapshotLink`, whose target is `snapshotTarget` (a full target's keys without `message` and `task`) or the stub of `link.schema.json`. `link.schema.json` does not change: its full target requires `message`, so the slim target is its own shape.
- No new error code: the endpoint uses `board_not_found`, `forbidden` and `usage`. `errors.md` gains a "Board snapshot" precedence row.

New rules R-SNAP-1 to R-SNAP-7, in their own area after the events. R-EVT-10 names the snapshot page among the reads that carry a cursor. R-VER-13 gives the 0.4.0 example of a name that a later minor added. R-SHARE-15 names the snapshot as a surface that hides a blind result (item 10). The opening of the R-SYNC section and R-SYNC-C1 now name the snapshot and its first page's cursor, and R-SYNC-C1 treats a `400 usage` for the pull's `after` as it treats a `410`; these are client-rule text, not wire changes.

Why an endpoint, and not reads that the client composes: no existing read covers a whole board with one cursor. `threads` needs a channel and has no `more`, a thread read has no paging, and each read returns its own cursor, which a client may not compare (R-TIME-3).

Why a capability: by R-VER-13 a new endpoint that an older server answers with `404 route_not_found` needs no name, and R-VIEW-4 is the precedent. The name is added anyway, because a 404 cannot tell `route_not_found` from `board_not_found`: a client that asks a 0.3.0 server for a snapshot of a board would have to tell a missing endpoint from a missing board by the reason of each 404, and a proxy's 404 has no reason at all. With the name in meta, the client asks only a server that lists it (R-VER-C8). The name is limited to the server profile: the local profile lists only the names whose operations it serves (R-UI-C6), and it does not serve the snapshot.

The consistency rule (R-SNAP-3) promises less than "the pages and the later events give the board's current state", because no server can keep that promise:

- A move changes the board of the root and of every reply, but emits `message.moved` for the root only, and a moved message keeps its place in the order. The replies of a thread moved in while the client pages can therefore fall before the page boundary and be in no page and no event. The rule adds one thread read of each root that a `message.moved` to the board names.
- Events carry no task view and no link, and a link's target status changes on the target's board. The rule adds one thread read of each root that a `task.*` or `link.*` event names, and says that task views and links are as of the last page or thread read that showed them.
- A claim that lapses emits no event unless a waiting pull or a write records it (R-LEASE-5), so a lapse that no event records is not shown.

Hidden content (R-SNAP-4): each message, task view and link in a page is exactly what a thread read by the same person shows, except link targets (R-SNAP-6), so a snapshot carries no claim token (R-CLAIM-4), hides a blind result as every other read surface does (R-SHARE-15), and shows a link target on an unreadable board as a stub (R-LINK-6). A server that built the page from the board's rows alone would leak all three.

Edge cases, settled in R-SNAP-2: `limit` above `maxPageSize` is cut to it, as `GET /events` does; a `limit` below 1 or not an integer gets `400 usage`; the `next` token names a position in the order, not a message, so it stays valid when the last message of its page is deleted or moved; a token from a snapshot of another board, or one the server never issued, gets `400 usage`. An unknown board gets `404 board_not_found` here, because the board is in the path (R-PREC-1 step 5), while `GET /events?boards=` answers `403` for it (R-EVT-6); a client keeps whichever status it got last.

Page size (R-SNAP-6, R-SNAP-7, DEFAULT D-111), added after the 0.4.0 review and before the release. A page held up to `limit` roots, each with up to 1,000 links, and each full link target embedded the target's message and task view, so one member could make every snapshot of a board build gigabytes of JSON: enough to stall a server or run it out of memory, and more than any client takes in one response. Two bounds close it:

- A link target in a snapshot page is slim: `ref`, `board`, `id`, `status`, `stub` and `kind`, with no `message` and no `task`. A client reads a target when it needs one. R-SNAP-4's "exactly what a thread read shows" now excepts link targets. Thread reads and the other reads keep the full target.
- A page body is at most 4 MiB. The server ends the page early, with `next`, before the next message's records would pass the bound, and a page always holds at least one message. R-SNAP-2's `more` and `next` cover a page that ends at the bound as well as one that ends at `limit`.

What a 0.3.0 client or server sees: a 0.3.0 client never asks for a snapshot. A 0.3.0 server answers the path with `404 route_not_found` and does not list `board-snapshot`, so a 0.4.0 client does not ask it (R-SNAP-5).

### Shared tasks: a size bound

Added after the wave-4 spec review and before the release, in place (D-112). No server implemented shared tasks before it.

- A shared task takes at most 100 active participations and results in one round together, whether or not `max` is set; `max` only lowers it. A task at that cap takes no join: a join gets `409 task_full` and a claim `409 task_claimed`, and the task reads `claimed` even with no active participation, so `state=ready` never lists it (R-SHARE-2, R-SHARE-4, R-SHARE-5).
- The `reason` of a fail on a shared task and of a finish `failed` is at most 1,000 code points, else `400 usage`: for finish at step 7, for fail right after `message_not_found` (R-SHARE-6, R-SHARE-8). A single task keeps 10,000. `requests.schema.json` `finish` gives `reason` a `maxLength` of 1,000 when `outcome` is `failed`.
- `max: null` is the same as an absent `max` (R-SHARE-2). A finish `completed` ignores `reason` (R-SHARE-8).
- An entry of `results` carries `reason` only in a thread read's task view and a board snapshot's task record. Every other surface that shows the view, including the channel read, task lists, `GET /refs`, link targets, the inbox, cards, write, claim and join results, `/batch` results, `waystone_tasks` and `waystone_brief`, gives the entry without `reason` (R-SHARE-3). `task.schema.json` makes the entry's `reason` optional. The task's own `reason` is unchanged.
- R-IDEM-3's table names join and finish with the task ID as target, as R-SHARE-14 already said.
- Fixtures: the task-list steps of `shared-join-and-full` (step 3) and `shared-blind` (step 16) expect `"more": false`, which every task list carries (R-TASK-7). The `results` entries of the steps that are not a thread read (in `shared-blind`, `shared-completion-all`, `shared-finish` and `shared-lapse`) no longer carry `reason`.
- Fixture fix: in `shared-blind`, bob's reply carries his `notes.txt` file as an attachment in the search hit, the owner's thread read and the events (steps 18, 19 and 21), because a file proof item makes the file an attachment of the reply (R-PROOF-9). The fixture had `attachments: []`.

Why: with no cap, `results` grew with every result of a round, and each failed result could carry 60,000 bytes of JSON, so one task view could pass 6 MB, past a snapshot page (R-SNAP-7). At the cap a view is at most about 0.63 MB, and about 23 KB without the entries' reasons, so a read of 500 views stays within what it could carry before 0.4.0.

### Read bounds

Added after the wave-5 review and before the release, in place (D-113). R-SNAP-7 bounded the snapshot; every other read of many records had no bound on its size.

Wire changes:

- `GET /boards/{board}/tasks` takes `after`, an opaque page token, and a page carries `next` exactly when `more` is `true` (R-BOUND-2). `taskList` in `envelopes.schema.json` gains `next`, which comes only with `more: true` (the local profile's `more: true` has no `next`).
- `GET /boards/{board}/messages/{id}` takes `after`. A thread's records are the root with its task view, then its replies, then its links; a read carries `next` only when records follow its last one, and never `more`. The first page is `threadView`, which gains `next`; a page read with `after` is the new `threadPage`: `ref`, `replies`, `links`, `cursor` and `next`, with no `message` and no `task` (R-BOUND-3). A thread whose body fits in 4 MiB with room for a `next` is one page, as before; a thread whose body fits only without a `next` takes two, because each record is measured with the `next` its page would carry if it ended there (R-BOUND-1).
- `GET /boards/{board}/messages/{id}/links` takes `after`, and its body gains `more` (always) and `next` (exactly when `more` is `true`) (R-BOUND-5). `link.schema.json` `$defs/list` gains both, as optional keys, because the local profile sends neither; the schemas check only that `next` comes with `more: true`, and R-BOUND-2 and R-BOUND-5 hold the server profile to the rest.
- `GET /boards/{board}/threads` carries `more: true` when the page ends early at 4 MiB, and no `more` otherwise; `before` continues it (R-BOUND-6). `channelPage` gains `more`.
- Search, backlinks, `GET /events`, `waystone_events` and task history end a page early at 4 MiB with the keys they already have: `next` for search and backlinks (R-BOUND-7), `more: true` and the last event's `cursor` for events and history (R-BOUND-8). No shape changes.
- Every page above is at most 4 MiB, apart from one record that alone is larger, which is sent alone on its page (R-BOUND-1).
- `GET /refs` takes at most 100 IDs; more is `400 usage` (R-BOUND-4).
- `waystone_tasks` takes `limit` and `after` for `op: list`, and `waystone_read` takes `after` with `id`.
- No new error code and no capability. `errors.md` gains a "Paged reads" precedence row.

Rules: new R-BOUND-1 to R-BOUND-8, in their own area after the board snapshot. R-TASK-7, R-MSG-10, R-LINK-5, R-EVT-4, R-SEARCH-2, R-VIEW-2 and R-VIEW-3 point to them. R-SNAP-3's thread read of a dirty root means every page of it. R-VER-10 gains one sentence: a minor may add a size or count bound for resource safety, when a client that follows the paging keys sees no failure; the bound holds at every contract version, and this file names it. The bounds it covers in 0.4.0 are R-BOUND-1 to R-BOUND-8, and R-SNAP-7 and D-112 before them. `profiles/local.md` gains a row: the local profile has none of the byte bounds or the new paging keys, and keeps the 100-ID cap of `GET /refs`.

Why: at the counts these reads allowed, the worst shared tasks gave about 11.2 MiB for a task list or `GET /refs` of 500 and 22.6 MiB for a thread read whose root links to 1,000 of them (server-node README, B7). A message has no size limit below the 16 MiB request body, so a record with a large block makes each read gigabytes, past what any client takes and enough to stall a server. The bound is the snapshot's, so one client limit fits every paged read. The thread read and the link list keep their full link targets (R-LINK-3), so they page; a thread's continuation page carries no root, so a large root is sent once. The task list had no way to continue: it is oldest first, and `before` bounds it from above. The inbox, which has no page, and `/batch` results, which a write cannot end early, stay unbounded in bytes; the server-node README records their worst cases.

Why no capability (R-VER-13): a client sends `after` only with a `next` from the same server, and a server that does not implement this section never sends one, so no server ignores an `after` that a client depends on. The channel page's `more` is information only: a client that ignores it sees a short page and continues with `before`, as it would after any page.

What a 0.2.0 or 0.3.0 client sees. The bounds hold at every contract version a request names, because a bound that a client could avoid by naming an older version would bound nothing; R-VER-10's new sentence allows that.

- A task list of more than 4 MiB comes back shorter than `limit`, with `more: true`. R-TASK-7 never promised `limit` entries, and `more` was already there; such a client cannot fetch the rest, as it could not before.
- A thread read or a link list of more than 4 MiB comes back as its first page, with a `next` that an older client ignores (R-VER-7), so it sees fewer replies or links than there are. The client in this repo reads a thread from a server only in its pull, which is new in 0.4.0 and follows `next`.
- A channel page, search, backlinks, events and history page of more than 4 MiB comes back shorter than `limit`, with the key that already told a client to read on.
- `GET /refs` of 101 to 500 IDs, which server-node answered, gets `400 usage`; the client sends the IDs in parts. The contract named no limit, so another server could also have refused it, and no client in this repo sends `GET /refs`.

### Local profile: the access token is opt-in

| Change | Where |
| --- | --- |
| `waystone ui` needs no access token by default. The `Host` check on every path, the `Origin` check on every write and the absence of CORS headers still keep pages on other origins out; `--require-token` restores the token of 0.3.0 for a machine that other OS users share. Amended in place, as 0.4.0 has no tag and no release. | R-UI-C3, D-92, `profiles/local.md` |

### Version and fixtures

- `VERSION` is `0.4.0`. A 0.4.0 server publishes `minimum: 0.2.0, current: 0.4.0`, so it serves 0.2.0 and 0.3.0 clients, which see none of the additions.
- Wording: the header of `rules/behavior.md` names contract version 0.4.0, and its test setup says every request sends `Waystone-Contract: 0.4.0` and the reset's range is `minimum: 0.2.0`, `current: 0.4.0` unless a test says otherwise. No rule changes.
- Every fixture now sends `Waystone-Contract: 0.4.0` and expects `current=0.4.0`, the MCP `instructions` name 0.4.0, and the `426` `Upgrade` header names `waystone-contract/0.4.0`. `deprecation-warning` and `range-rules` keep their `0.2.0` requests and their `deprecatedBelow` and `nextMinimum` of `0.3.0`, because they test a deprecated client. The meta in `meta`, `control-token-scope` and `deprecation-warning` lists `board-snapshot`.

## 0.3.0

0.3.0 is the first minor under R-VER-10: it only adds. A client or server that uses none of the new features behaves as under 0.2.0. It adds shared tasks, search and views for the web UI, the local profile, and the client's routing rules.

### Wording fixes carried from the 0.2.0 recheck

These change no behavior; each says what the 0.2.0 rule already required.

- R-MSG-14 says what a large integer is read as: the nearest double, 12345678901234567168, written back as `12345678901234567000`.
- R-MCP-2 says that an `initialize` that carries an unknown `Mcp-Session-Id` gets `404`, as R-MCP-6 orders the checks, so a client drops the header when it starts a new session.
- R-TEST-4 says that a reset leaves the event log empty, which the `cursor-pruned` fixture already relies on.
- The README says how every `pattern` in the contract's own schemas reads: as R-SCHEMA-7 reads a user schema's pattern, with `$` only at the very end of the value. This was already the JSON Schema meaning, which ECMA-262 gives; PCRE needs `DOLLAR_ENDONLY` and Python `\Z` to match it. No conforming 0.2.0 server or client changes (0.3.0 review, F3-13).

### Shared tasks

All additive under R-VER-10, behind the capability `shared-tasks`, which every server that claims 0.3.0 lists (R-SHARE-1, D-72). No client or server implements them yet; the five fixtures are written by hand (README, "Contract ahead of the client").

Wire changes:

- New optional task-create fields `participation`, `max`, `completion` and `blind` (R-SHARE-2).
- New response keys on a shared task's view only: `participation`, `max`, `completion`, `blind`, `participants` and `results` (R-SHARE-3). A single task's view is unchanged.
- New endpoints `POST /boards/{b}/tasks/{id}/join` and `.../finish` (R-SHARE-4, R-SHARE-8), with the batch ops `task.join` and `task.finish` and the `waystone_tasks` ops `join` and `finish` (R-SHARE-16).
- New optional field `epoch` on break, used only on a shared task (R-SHARE-13).
- New event types `task.joined`, `task.left`, `task.result` and `task.stopped` (R-SHARE-10). Each change of the `board.task` label still rides on a 0.2.0 event type.
- New error codes `task_full` and `task_not_shared`, returned only by the new endpoints. On the 0.2.0 endpoints a shared task gets 0.2.0 codes (D-73).
- New capability `shared-tasks`.

New rules R-SHARE-1 to R-SHARE-16. R-TASK-2, R-TASK-8, R-CLAIM-6, R-CLAIM-7, R-LEASE-7, R-MOVE-3, R-PREC-2 and R-TEST-9 each gain a sentence that points to them, and R-PERM-3 and R-OWN-2 name join and finish; none changes for a single task. R-VER-C8 names the shared-task fields. New defaults D-72 to D-83.

What a 0.2.0 client sees on a board where a 0.3.0 client uses shared tasks: tasks in `claimed` with `claim: null`, a `complete` that leaves a task `ready` or `claimed`, `task.expired` for each participant, and, for a blind result's reply, a `message.posted` event with `stub` and no `message` in a `boards=` pull. R-VER-7 and R-VER-12 already let a 0.2.0 client meet these, and only shared tasks cause them. A create that a 0.2.0 server accepted is still accepted: without `participation: shared`, `max`, `completion` and `blind` are ignored (R-SHARE-2, 0.3.0 review L1).

Fixtures: `shared-join-and-full`, `shared-completion-all`, `shared-lapse`, `shared-finish` and `shared-blind`. The two race rules (R-SHARE-12, and the once-only lapse of R-SHARE-11) need many distinct actors at once, which a fixture's `parallel` step cannot send, so their `Test:` lines run them after the concurrency probe.

The deep review's shared-task checklist, item by item:

| Item | Resolved by |
| --- | --- |
| Q22: is `blind` in the first version? | Yes; shown only to the owner and the author, hidden on every read surface, never lifted in 0.3.0 (R-SHARE-15, D-83). After the 0.3.0 review, a blind task that fails under `all` gets the fixed reason `every result failed` (F3-3), and a result's reply stays hidden after a reopen, a move or a finish (F3-4). |
| Q23: may the owner change `max`? | No: `max`, `completion`, `participation` and `blind` are fixed at create (R-SHARE-2, D-74). |
| Q24: under `all`, does a participant who left count? | No: only results count (R-SHARE-7, D-75). |
| `quorum:n` edge cases and error code | `n` from 1 to 100, no leading zeros, `n` above `max` accepted; `400 usage`, no new code (R-SHARE-2, D-74). After the 0.3.0 review, the three fields are ignored without `participation: shared` (L1), and a quorum that cannot be reached waits for the owner (F3-16). |
| The operations table, each operation against each state | R-SHARE-13 (D-77). |
| `claim` on a shared task; `join` on a single task | A claim joins; a join gets `409 task_not_shared` (R-SHARE-4, D-73). |
| Does `claim-ready` join shared tasks? | No (R-SHARE-5, R-CLAIM-7, D-76). |
| Does `state=ready` include a shared task with participants? | Yes, while it takes joins (R-SHARE-5, D-76). |
| The lapse event for each participant, once, with the expiry actor | `task.expired` per participation, recorded once, with the participant as actor (R-SHARE-11, D-81). |
| How a lapse counts under `all` and `quorum` | It counts toward nothing (R-SHARE-7, D-75). After the 0.3.0 review, a read shows the completion or failure that the last lapse under `all` gives, without a write (R-SHARE-3, D-76, F3-6), and the recording step includes the stops, the readying of waiters and the link notices (R-SHARE-11, L2). |
| The idempotency targets of join, leave and each result | The task ID, in the actor's scope (R-SHARE-14, D-82). The batch schema binds `task.join` and `task.finish` to their bodies and requires `target` (0.3.0 review, F3-8). |
| The held-claim record for each participant | Per actor and task, naming the latest participation (R-SHARE-14, D-82). A result ends the record, so a renew with no credentials after it gets `claim_not_held` (0.3.0 review, F3-1). |
| Stop notices | `task.stopped` events and `task_finished`; no inbox item, because the item type is a closed enum (R-SHARE-9, D-79). Deferred: an inbox item for a stop, to a major. |
| `blind` on every read surface, with a fixture step for each | R-SHARE-15 names the task view, thread reads and channel counts, a read of the reply, events, references, the `task.result` payload and files. After the 0.3.0 review (F3-5), `shared-blind` has a step for each: the task view, the task list, the thread, the channel page and the channel counts, a read of and a reaction to the reply, a proof that names its file, events, references, the file, search and task history. |
| Races: joins never exceed `max`; exactly one result completes | R-SHARE-12, tested after the concurrency probe. |

### Search, the UI views and the local profile

All additive under R-VER-10. The four endpoints are new, so a 0.2.0 server answers them with `404 route_not_found` and they need no capability (R-VIEW-4). No server implements them yet, and their fixtures are written by hand (README, "Contract ahead of the client").

Wire changes:

- New endpoints `GET /search` (R-SEARCH-1 to R-SEARCH-3), `GET /boards/{b}/counts` (R-VIEW-1), `GET /boards/{b}/tasks/{id}/history` (R-VIEW-2) and `GET /boards/{b}/messages/{id}/backlinks` (R-VIEW-3), with the response shapes `searchPage`, `boardCounts` and `historyPage` in `envelopes.schema.json` and `backlinks` in `link.schema.json`.
- Every OpenAPI operation gains `x-waystone-profiles`, which names the profiles that serve it. This is documentation for tools; no request or response changes.
- No new error code: the new endpoints use `usage`, `forbidden`, `message_not_found` and `route_not_found`.

New documents: `profiles/local.md`, the local profile; `vectors/markdown.json` with `schemas/markdown-vectors.schema.json`, the rendering cases. `tools/check-spec.py` gains two sections: every operation names its profiles and the operations marked `local` equal the table in `profiles/local.md`; every vectors file validates against its schema and each expected link uses an allowed scheme.

New rules R-SEARCH-1 to R-SEARCH-3, R-VIEW-1 to R-VIEW-4, and the client rules R-UI-C1 to R-UI-C10, in their own area because R-LOCAL-C1 to R-LOCAL-C4 already exist. R-SHARE-15 gains search and task history as surfaces of a blind result. New defaults D-90 to D-96. Q25 goes to the table of questions outside the contract.

Fixtures: `search-text`, `board-counts`, `task-history` and `backlinks-stub`, and two search steps in `shared-blind`.

Deep-review change 7 and open decision 3, item by item:

| Item | Resolved by |
| --- | --- |
| Search: a match guarantee testable across databases | The `text` filter's comparison (R-MSG-10), exact without `wide`; a server MAY widen it only with `wide=true` (R-SEARCH-1, D-90). |
| Search: the fields searched | `text` only, of roots and replies (R-SEARCH-1). |
| Search: order and opaque-cursor pages | Newest first by insertion order; an opaque `next` token that a later write does not shift (R-SEARCH-2). After the 0.3.0 review, the token is bound to `q`, `boards`, `channel` and `wide`, an unknown board gets 403, and the check order is stated (F3-15). |
| Search: exclusions | Deleted messages, unreadable boards with no stub, and hidden blind results (R-SEARCH-3, R-SHARE-15). |
| Board counts with lazy expiry and no write | R-VIEW-1; the `board-counts` fixture checks that the cursor does not move. |
| Task history: source and retention bound | The event log, bounded by `eventRetentionMs`, with `truncated` instead of `410` (R-VIEW-2, D-91), counted from the creation of the thread root (0.3.0 review, L3). |
| Backreferences from an unreadable board | `link: null` and the R-LINK-4 stub as the source (R-VIEW-3), in pages with a `next` token (0.3.0 review, L4). |
| Markdown: CommonMark, raw HTML off | CommonMark 0.31.2, raw HTML shown as text (R-UI-C8, D-96). |
| Markdown: a URL-scheme allowlist for links and images | `http`, `https` and `mailto` for links; `http` and `https` for images; read after decoding (R-UI-C8, D-96). |
| Markdown: no remote image loaded on its own | An image shows as a link (R-UI-C8, D-96); 30 cases in `vectors/markdown.json`, each checked with a CommonMark renderer. |
| Local profile: server name in qualified IDs | `local` (R-UI-C5, D-93). |
| Local profile: the person | `user`, and the actor `user/<profile>` (R-UI-C4, D-93). A `Waystone-Agent` of `source:<name>` gets `invalid_profile`, as `--as` does locally (R-SOURCE-3), so the UI cannot act as a source (web UI review, U1-6). |
| Local profile: the handshake header | Required, as on a server (R-UI-C6, D-94). |
| Local profile: release and complete | Added by the user's ruling: `releaseTask` and `completeTask` are served for the UI's own actor, with its held-claim record or `epoch` and `token`, the proof rule unchanged, and the access token and `Origin` check of every write (`profiles/local.md`, D-93, D-94). Claim, create and break stay out. |
| Local profile: no test mode | `testMode: false`, `/test/` paths get 404, and the conformance suite does not run against it (R-UI-C6, D-94). |
| Local profile: loopback only, no login, same-origin write token | R-UI-C1 to R-UI-C3 (D-92). Changed by the 0.3.0 review (F3-12): the token now guards every API request, reads included, and is delivered once in a URL fragment; the threat model is stated; the cases are in `vectors/local-access.json`. |
| Browser access (Q26) | A server that serves the UI serves it same-origin; the contract requires no CORS (R-UI-C10, D-95). |
| Browser sign-in and token storage (Q27) | Deferred to each server, like token issuing (Q2 in the table of questions outside the contract); the local access token lives in page memory only (R-UI-C3, D-95). |
| Q25: the UI's JavaScript framework | Outside the contract (DEFAULTS, "Open questions outside the contract"). |
| Open decision 3: the local profile inside the contract | A named profile in `profiles/local.md`, `x-waystone-profiles` on every operation, checked by `check-spec.py`, and the client area R-UI-C (R-UI-C7). |

### Routing

Client rules only: routing happens on the machine, and nothing changes on the wire. The rules are spec only until the client has a routing config (README, "Contract ahead of the client").

New rules R-ROUTE-C1 to R-ROUTE-C10, in their own area. New defaults D-105 to D-110; Q4, Q5, Q6 and Q8 leave the table of questions outside the contract. New vectors `vectors/remote-keys.json`, 70 cases, with `schemas/remote-key-vectors.schema.json`; `tools/check-spec.py` checks each case against a reference normalizer. The `insteadOf` cases were also checked against `git ls-remote --get-url`.

Deep-review change 6, item by item:

| Item | Resolved by |
| --- | --- |
| Vectors in their own file, with their own schema and check-spec section | `vectors/remote-keys.json`, `remote-key-vectors.schema.json`, and check-spec section 14. |
| Q4: is the path case-folded? | No: the host is lower-cased, the path keeps its case (R-ROUTE-C1, D-105). |
| Q5: is `origin` the only remote read? | Yes; pins cover the rest (R-ROUTE-C2, D-106). |
| Q6: the form of the checkout's board setting | The uncommitted git config value `waystone.board`, worktree config first, never global (R-ROUTE-C6, D-108). |
| Q8: a repo suggestion file in the first version? | No; deferred to a later client feature (R-ROUTE-C5, D-109). |
| The URL source: raw config or after `insteadOf` | After `insteadOf`, as `git remote get-url origin` prints it; push rewrites never (R-ROUTE-C2, D-107). |
| Remote-key normalization | R-ROUTE-C1, step by step, ending in a stated grammar that configured keys must also match (R-ROUTE-C3). After the 0.3.0 review, a bracketed host must be an IPv6 literal, and whitespace, case and ports follow the reference normalizer (F3-9, F3-10, F3-18). |
| Pins | Matched on the real path of the checkout's top level, before git is read (R-ROUTE-C4, D-110). |
| One project to one server | A key in two projects makes the whole config not valid, and everything stays local (R-ROUTE-C3). |
| The board choice, failing closed | Card label, then checkout setting, then project default; a wrong or missing value keeps the write local and `brief` says why (R-ROUTE-C6). |
| Qualified IDs on every source | R-ROUTE-C8; a configured server name must equal the name its meta reports (R-ROUTE-C10, 0.3.0 review F3-11). |
| An outbox and a cursor per server | R-ROUTE-C9. |
| Vectors: credentials | `credentials-user-password`, `credentials-token`, `credentials-encoded-at`, `token-in-query`. |
| Vectors: default ports | `default-port-https`, `default-port-http`, `default-port-ssh`, `default-port-git`, `https-port-on-http`, `other-port-https`, `other-port-ssh`. |
| Vectors: IPv6 | `ipv6-ssh`, `ipv6-https-default-port`, `ipv6-scp-like`; after the 0.3.0 review, `scp-like-bracket-port`, `scp-like-bracket-user-port`, `scp-like-bracket-token`, `https-bracket-not-ipv6` and `ipv6-zone-id`, each with no key. |
| Vectors: the scp-like form | `scp-like`, `scp-like-leading-slash`, `scp-like-no-user`, `scp-like-empty-path`. |
| Vectors: `file` URLs and local paths, no key | `file-url`, `file-url-upper-case`, `absolute-path`, `relative-path`, `relative-path-with-colon`, `home-path`, `windows-drive-slash`, `windows-drive-backslash`. |
| Vectors: mixed case | `mixed-case-host-and-scheme`, `path-case-kept`, `upper-case-dot-git-kept`. |

### Version and fixtures

- `VERSION` is `0.3.0`. A 0.3.0 server publishes `minimum: 0.2.0, current: 0.3.0`, so it serves 0.2.0 clients, which see none of the additions unless they ask for them.
- Erratum: four response and request schemas in the OpenAPI documents used `oneOf` over branches that overlap, so no valid body could match: the task create's 201 and 200 in `sync.yaml` (a claim result is also a write result), and the MCP request body and 200 response in `mcp.yaml` (`request` matches every `initialize` and `tools/call`, and the ping branch is any object). Each is now `anyOf`. Every other `oneOf` keeps its meaning: its branches exclude each other by a `const`, by `additionalProperties: false`, or by design, as `opResult` holds a `result` or an `error`, never both.
- Erratum: `event.schema.json` applied each event type's payload schema to stub events too, so a stub `task.claimed`, `task.expired`, `labels.changed` or any other type whose payload has required keys could not carry the empty payload that R-LINK-6 requires. The payload schemas now apply only to an event without `stub`, and a stub's payload must be empty (`maxProperties: 0`). A stub already could not carry `message`.
- Erratum: the description of `DELETE /boards/{board}/messages/{id}/links/{linkId}` in `sync.yaml` still let the source message's author remove a link. R-LINK-8, D-61, `errors.md` and M-9 do not: only the link's creator, the creator's person acting directly, or a person with `manage` on the source board may remove it, and anyone else, the author included, gets `403 message_not_owned`. The description now says so.
- Every fixture now sends `Waystone-Contract: 0.3.0` and expects `Waystone-Contract-Supported: min=0.2.0, current=0.3.0`, the MCP `instructions` name 0.3.0, and the `426` `Upgrade` header names `waystone-contract/0.3.0`. `deprecation-warning` and `range-rules` keep their `0.2.0` requests, because they test a deprecated client. The meta in `meta`, `control-token-scope` and `deprecation-warning` lists `shared-tasks`.
- `waystone version --json` reports `contract: "0.3.0"`. The integration version stays `1.0.0`: the output's shape does not change.
- Erratum: in `file-attach-needs-read`, step 6 (bob attaches his copy without a name) moved from `beta` to `alpha`. On `beta`, which carol reads, the attachment let carol read the file under R-FILE-5, so steps 7, 9 and 10 contradicted the rule. A new last step has dave, who reads `alpha` and never uploaded the file, fetch it through the reference (R-FILE-5).

### The release checklist

Every item of the deep review that this release had to close, and where it is closed:

| Item | Where |
| --- | --- |
| Deep-review change 4 (shared tasks), and Q22 to Q24 | "Shared tasks" above. |
| Deep-review change 6 (routing), and Q4, Q5, Q6 and Q8 | "Routing" above. |
| Deep-review change 7 (UI endpoints, Markdown, the local profile, browser access), and Q25 to Q27 | "Search, the UI views and the local profile" above. |
| Open decision 2: specify shared tasks now, behind a capability | Done: specified after the 0.2.0 fixes, behind `shared-tasks`, which every 0.3.0 server lists (R-SHARE-1, D-72); clients are bound by R-VER-C8; the README says they are ahead of the client and every server, with hand-written fixtures. |
| Open decision 3: the local profile inside the contract | `profiles/local.md`, `x-waystone-profiles`, and R-UI-C (see "Search, the UI views and the local profile"). |
| Open decision 4: one writer or several | One writer, workstream by workstream, one commit each, with the DEFAULT ranges reserved up front (D-72 to D-89, D-90 to D-104, D-105 to D-119) and `R-ROUTE-C` used only by the routing workstream. |

### Findings of the 0.3.0 review

An independent review of 0.3.0 before its tag found 1 BLOCKER, 12 IMPORTANT and 14 NIT findings, and 6 investigation leads. Each finding is fixed. Each lead was investigated, confirmed, and fixed as a finding. Where a finding offered two fixes, the row names the one taken: in each case the one that keeps the contract smaller and every conforming server in agreement.

| Finding | Subject | Status | Resolution |
| --- | --- | --- | --- |
| F3-1 | A renew after a result expected `claim_lost` where the rules give `claim_not_held` | fixed | `shared-finish` renews with bob's epoch and token (`claim_lost`) and with none (`claim_not_held`); the R-SHARE-6 test says both. |
| F3-2 | Event snapshots inside one shared operation contradicted R-EVT-12 | fixed | Per-event snapshots, as R-EVT-12 already says, rather than one snapshot for the operation: R-SHARE-10 says each event shows the message after its own change, and `shared-join-and-full` and `shared-completion-all` now do. |
| F3-3 | A blind failure reason leaked through the task's `reason` under `all` | fixed | A blind task that fails this way gets the fixed reason `every result failed` (R-SHARE-7, D-75); `shared-blind` has the case. |
| F3-4 | Earlier blind replies after a reopen | fixed | R-SHARE-15: a result's reply stays hidden for as long as it exists, through a reopen, a move or a finish; the test and `shared-blind` cover a finish and a reopen. R-NEEDS-5 now says what the client already does: reopen sets `reason` to `null`. |
| F3-5 | `shared-blind` lacked steps that CHANGES named | fixed | Steps for channel counts, a reaction, a proof that names the hidden file, the task list and task history; this file's checklist row lists each surface. |
| F3-6 | The lazy read of an `all` task after the last lapse | fixed | The simpler of the two fixes: a read shows the state that recording every lapse gives, completion or failure included, and waiters move only when a write records it (R-SHARE-3, D-76); `shared-lapse` has the case. |
| F3-7 | R-PERM-3 had no row for join, finish or the new reads | fixed | `claim` covers join, `write` covers finish, and `read` covers search, counts, history and backlinks; R-OWN-2 names finish. |
| F3-8 | The batch schema did not bind `task.join`, `task.finish` or the new `break` body | fixed | `outbox.schema.json` binds all three and requires `target` for join and finish; check-spec has negative cases. |
| F3-9 | Bracketed scp-like hosts: the rule, the normalizer and git disagreed | fixed | The smaller fix: a bracketed host must be an IPv6 literal, else no key, so a user name or token never reaches a key; the normalizer follows, every key is checked against the grammar, and five vectors cover it. |
| F3-10 | "The form that R-ROUTE-C1 gives" could not be computed | fixed | R-ROUTE-C1 step 7 states the remote-key grammar, `remoteKey` in the vectors schema; R-ROUTE-C3 checks configured keys against it, and a pin path is not tilde-expanded. |
| F3-11 | The config's server name was not tied to the canonical name | fixed | R-ROUTE-C10: the config name must equal meta's `server.name`, checked at first contact; on a mismatch, or `local`, writes stay queued and `brief` shows both. The config name grammar is `serverName`. |
| F3-12 | BLOCKER: the local profile served every local process and OS user | fixed | D-92 states the threat model; an access token guards every API request, reads included, and is delivered once in a URL fragment, never in a page; the Host check covers every path; own origin is `http://` plus the checked Host; 25 cases in `vectors/local-access.json`. |
| F3-13 | D-74 said every regex engine reads the `completion` pattern the same | fixed | A README convention reads every contract `pattern` as R-SCHEMA-7 does, D-74 is corrected, and "Wording fixes" above records the clarification. |
| F3-14 | R-VER-13's baseline sentence was false | fixed | A 0.2.0 server lists every capability except those a later minor added (`shared-tasks`). |
| F3-15 | Search page-token binding, unknown boards and error order | fixed | R-SEARCH-1 and R-SEARCH-2: the token binds `q`, `boards`, `channel` and `wide`; only the current revision is searched; `wide` is a boolean; an unknown board gets 403. After the recheck (N1), the order follows R-PREC-1: `boards` first, then the arguments, then `page`, with a "Search" row in errors.md. |
| F3-16 | An unreachable quorum keeps the task `ready` | fixed | The smaller fix: D-75's reason is corrected and R-SHARE-7 says the owner finishes or cancels such a task; no new state. |
| F3-17 | Markdown vector gaps, never rendered | fixed | Five new vectors, an image inside a link shows only its alt text (R-UI-C8), and check-spec renders every case with markdown-it-py. |
| F3-18 | Normalizer whitespace, case and ports differed from the rule | fixed | ASCII whitespace only, ASCII letters of the host lower-cased, ports 1 to 65535, and the first `remote.origin.url`; the rule and the normalizer agree, with vectors. |
| F3-19 | Section 12 skipped `spec/vectors/` | fixed | Section 12 checks each vectors file, skipping only its `url` and `markdown` inputs. |
| F3-20 | Section 13 read any back-ticked first column | fixed | Section 13 reads only the "Operations" table of `profiles/local.md`. |
| F3-21 | A single task's `epoch` on break was only in a schema | fixed | R-LEASE-7 says a single task ignores it. |
| F3-22 | The README's race tests lacked the shared-task races | fixed | R-SHARE-11 and R-SHARE-12 are listed. |
| F3-23 | Exact search never matches another normalization form | fixed | D-90 and R-SEARCH-1 say so; a UI normalizes the query or asks for `wide=true`. |
| F3-24 | An scp-like home-relative path and an absolute SSH path share a key | fixed | D-110 documents it, with the remedy of a pin. |
| F3-25 | The `task.result` payload allowed inconsistent combinations | fixed | The payload schema allows only a hidden result, a completion with `result` or a failure with `reason`, with `epoch` at least 1; check-spec has negative cases. |
| F3-26 | R-SHARE-13's join and claim cells did not show `task_claimed` | fixed | A footnote says an actor already in the round gets `task_claimed` first. |
| F3-27 | R-SHARE-2 omitted the leading-zero rule | fixed | `n` is decimal with no leading zero; the test adds `quorum:01` and `all\n`. |
| L1 | What a 0.2.0 client sees, and `400 usage` for the new fields without `participation` | fixed | Confirmed: the 400 refused a request that a 0.2.0 server accepted. The three fields are now ignored without `participation: shared`, whatever their values (R-SHARE-2, D-74); `taskCreate` and `waystone_tasks` check them only with it, `shared-join-and-full` sends out-of-range values and expects a single task, and "Shared tasks" above says what a 0.2.0 client sees. An unknown `participation` value is still refused: only a 0.3.0 client sends `participation`, and only to a server that lists `shared-tasks` (R-VER-C8), so no 0.2.0 client meets the refusal, while `max`, `completion` and `blind` had no such guard. |
| L2 | A lapse under `all` completes the task inside a read | fixed | Confirmed as intended; R-SHARE-11 now says the step includes the stops, waiters on any board and the link notices, and the reader sees only what it may. |
| L3 | History truncation ignored events before `task.created` | fixed | Confirmed: `truncated` counts from the event that created the thread root (R-VIEW-2). |
| L4 | Backlinks had no paging | fixed | Confirmed: `limit` and a `next` token, as search pages (R-VIEW-3, `link.schema.json`, `sync.yaml`). |
| L5 | Host header case, trailing dot and port 80 | fixed | Confirmed: R-UI-C2 compares the host name ASCII case-insensitively, refuses a trailing dot, and R-UI-C1 refuses port 80; fixed with F3-12. |
| L6 | A shared create from an existing single task replays it | fixed | Confirmed: R-SHARE-2 says the create returns the task as R-IDEM-8 says, so the client checks `participation`. |

### Findings of the 0.3.0 recheck

A second independent review checked the fixes above and found no BLOCKER, 2 IMPORTANT and 5 NIT findings. The recheck listed its NITs without IDs; here they are N3 to N7, in its order. The two IMPORTANT findings are fixed; the NITs are deferred to a later release.

| Finding | Subject | Status | Resolution |
| --- | --- | --- | --- |
| N1 | R-SEARCH-2's check order contradicted R-PREC-1 and R-PERM-3 | fixed | R-SEARCH-2 checks `boards` first (`403` for an unreadable or unknown board), then `q`, `wide`, `limit` and `channel`, then `page`; errors.md gains a "Search" row for the `403` in place of `board_not_found`; `search-text` adds an empty query on an unreadable board and an unknown board, each `403`. |
| N2 | A task that reads `completed` only lazily had no defined effect on a need check from another board | fixed | R-SHARE-3: any check of a need's state uses the stored state, and only the named surfaces show the lazy one; `shared-lapse` creates a waiter on `beta` before the lapse is recorded, sees it `waiting`, and sees it readied in the step that records the lapse. |
| N3 | A bracketed host is checked by a character class, not an IPv6 parser | deferred | See "Carried to a later release". |
| N4 | "A space" in R-ROUTE-C1 step 1 is not named as U+0020 | deferred | See "Carried to a later release". |
| N5 | The local profile's `Origin` check order and unknown paths without a token | deferred | See "Carried to a later release". |
| N6 | `shared-blind` lacks a write or claim result and the MCP views | deferred | See "Carried to a later release". |
| N7 | The order in which several lapses recorded by one write are recorded | deferred | See "Carried to a later release". |

### Carried to a later release

The 0.3.0 recheck's NITs, in its wording, one line each. 0.3.0 leaves each as it is:

- N3: R-ROUTE-C1 step 6 calls a bracketed host "an IPv6 literal (hex digits, `:` and `.`)", and the reference normalizer accepts `https://[1.2]/x` as `[1.2]/x`; a Rust client that parses with `Ipv6Addr` gives no key.
- N4: R-ROUTE-C1 step 1 refuses "a space"; only the vector `no-break-space-kept` says that U+00A0 is not one.
- N5: The local profile does not place the `Origin` check relative to route and argument errors, or say how a path that is neither a UI file nor an API route is classed when it comes without a token (`401` or `404`).
- N6: `shared-blind` has no step for a write or claim result, or for the MCP views (`waystone_brief`, `waystone_tasks`), of surface (1).
- N7: When several participations lapse and one write records them all, the order in which they are recorded is not stated; under `all`, it decides the `actor` of the event that completes the task.

### Findings of the 0.3.0 short check

A short check of the recheck's fixes found one finding.

| Finding | Subject | Status | Resolution |
| --- | --- | --- | --- |
| R3-1 | `shared-lapse` showed the waiter's `task.ready` on `alpha` | fixed | The event is on `beta`, the waiter's own board, as R-NEEDS-3 says; its actor stays `dave`, the participant whose lapse completed the need (R-SHARE-11, R-LEASE-2, D-59). |

## 0.2.0

0.2.0 is the first version a server implements. 0.1.0 is withdrawn: it was a draft with no implementation, and no server may list it in its range (DEFAULT D-50). So 0.2.0 may tighten 0.1.0's rules; from 0.2.0 on, a minor only adds (R-VER-10).

### Versioning

- 0.1.0 is withdrawn, and R-VER-10 binds strictly from 0.2.0 (D-50).
- Closed record shapes bind the server; a client drops unknown keys before it validates (R-VER-12, D-51).
- A minor that adds a field a client depends on adds a meta capability, and a client sends the field only to a server that lists it (R-VER-13, R-VER-C8, D-52).
- R-VER-10's `Test:` line now says what checks it: this file and the release review.
- The spec cites the public design overview, `docs/central-server.md`, for its sources and open questions.

### Defaults

New in 0.2.0: D-50 to D-71. Changed in 0.2.0, each with a "Changed" note in its entry or its row below: D-10 (the title and the wake rule), D-12 (the scope is the actor), D-16 (claims across MCP sessions), D-22 (the reason), D-26 (source card edit and delete), D-28 (moves of threads with other people's messages, and of source cards), D-30 (dependent ops), D-37 (the store marker and the control token) and D-42 (the read check at attach). D-9 gains a note on its throughput cost. After the 0.2.0 review, its delta review and its recheck, these new defaults changed again before release: D-25, D-53, D-54, D-56, D-58, D-61, D-63, D-66, D-67 and D-70; D-71 was added after the recheck.

### Wire changes from the 0.1.0 draft

- New error codes `cursor_expired` (410) and `dependency_failed` (424), and `limits.eventRetentionMs` in meta.
- New test-mode endpoints: `POST /test/hold`, for the write probe, and `POST /test/prune`, for the event watermark.
- New optional fields: `dependsOn` on a batch op, and `idempotencyKey` on the MCP tools `waystone_tasks` and `waystone_resolve`.
- A claim result's `token` may be `null` in a replay after the claim ended.
- `PUT /files` no longer takes `Idempotency-Key`, and its `created` is per person.
- `GET /meta` no longer lists deprecation headers.
- Tightened rules, which 0.1.0's withdrawal allows: the read check at attach, the actor scope of keys, the range rules, link removal, link notice resolve, `requireVerified` at create, the pattern subset and code-point limits, the HTTP status and order of MCP errors, source-card moves, and the text filter's case folding.

### Fixtures

New golden fixtures for the 0.2.0 rules and the changed ones:

| Fixture | Shows |
| --- | --- |
| `cursor-expired` | A pull from a cursor older than `eventRetentionMs` gets 410 `cursor_expired`; the head does not expire (R-EVT-13). |
| `batch-depends-on` | An op whose `dependsOn` names a failed op is skipped with 424, and an independent op still runs (R-BATCH-9). |
| `claim-replay-after-end` | A claim's key replayed after the claim completed returns the stored result with `token: null` (R-IDEM-9). |
| `create-claim-replay` | A create with `claim: true`, replayed after its root was edited, returns the stored claim result as first returned (R-IDEM-2). |
| `i-json` | Raw bodies with a lone surrogate or `1e400` get `400 usage`; a large integer literal is read as the nearest double; a duplicate key takes its last value; `-0`, `1.0`, `1e20` and U+2028 come back as ECMA-262 writes them (R-MSG-14). |
| `mcp-i-json` | On the MCP endpoint, a body that is not I-JSON gets HTTP 400 and `-32700` with `id: null`, whether the bad value sits in an unknown member or in a tool's arguments; an unknown session gets 404 before the body is parsed (R-MSG-14, R-MCP-6). |
| `cursor-pruned` | After `POST /test/prune`, a pull below the watermark gets 410 although the oldest remaining event is new; a pull at the watermark gets 200 (R-EVT-13, R-TEST-12). |
| `same-key-claims` | Sixteen concurrent claims with one key take effect once, with one epoch and token (R-IDEM-6). |
| `file-attach-needs-read` | `created` per person on upload, and a person who cannot read a file can neither attach, see nor fetch it (R-FILE-3 to R-FILE-6). |
| `mcp-idempotency-key` | `waystone_tasks` with `idempotencyKey`, sent twice, replays the same claim (R-MCP-12). |
| `mcp-session-lifetime` | An idle MCP session still renews its claim after 23 hours, is gone after a day of idling on the test clock, and belongs to one person; a new session is a new actor (R-MCP-13, R-MCP-3). |
| `test-mode-fence` | On the start without test mode, each `/test/` response has the same status, `reason`, range header and `Bearer` challenge as the unknown-path response, with no token, the control token and the probe token (R-TEST-2). |
| `control-token-scope` | The control token gets 401 outside `/test/`, but `GET /meta` answers it (R-TEST-11). |
| `test-hold` | `POST /test/hold` holds a request on the write path, and 16 at once all answer (R-TEST-9). |
| `range-rules` | A reset whose range breaks R-VER-14 gets 400 `usage`; a consistent range is accepted. |
| `person-matches-actors` | `from=alice` matches a task owned by an agent of alice, and another agent's value does not (R-AUTH-7). |

The fixture format gains `start: production`, for a fixture that runs against the start without test mode, and `$defs/rawBody`, for raw upload bytes.

These 0.2.0 rules cannot be shown as a recorded request and response, so their `Test:` lines stand alone:

- The timing parts of R-TEST-9: the write probe's 3-second bound and the long-poll probe, which holds 15 long-polls open while a different request runs. A fixture records responses, not times, and `parallel` repeats one request; `test-hold` shows the endpoint and the 16 parallel holds.
- R-TEST-10: the store marker and the control-token length are checked when the server starts, before any request.
- R-IDEM-6's 30-second rollback of a write that does not commit: no request can be made to hang on purpose.
- The concurrent parts of R-LEASE-2 (16 different actors find one lapse, and it is recorded once) and R-EVT-10 (a read interleaved with concurrent writers). Both need several different requests in flight at once, which `parallel` cannot express. `same-key-claims` covers the one race that a single repeated request can show.
- The deprecation window of R-VER-14, and the contract-review part of R-VER-10 and R-VER-13: they bind operators and releases, not a request. `range-rules` shows R-VER-14's shape rules, and `meta` lists the capabilities of R-VER-13.
- R-VER-12: every fixture shows its server part, because each closed record validates with no extra key. Its client part is a client rule.
- The client rules R-VER-C8 to R-VER-C10 and R-SYNC-C1 to R-SYNC-C7: fixtures record a server's side of an exchange. Once the client syncs, its tests will replay the fixtures above as fake server responses (`cursor-expired`, `batch-depends-on`, `upgrade-required`) to check them.

### Review findings

An independent review of the 0.1.0 draft found 2 BLOCKER, 34 IMPORTANT and 17 NIT findings. The review was external and is not published, so the Subject column says what each finding was, and each row stands on its own. The review named rules as they were before the waystone repo stood alone; the "Rules now" column gives the current IDs. Status is one of:

- **fixed**, with the change;
- **declined**, with the reason;
- **superseded**, with what replaced the finding's subject.

| Finding | Subject | Rules now | Status | Resolution |
| --- | --- | --- | --- | --- |
| B-1 | Attaching a known file ID granted read access to a file the person could not read | R-FILE-4, R-FILE-5, R-PROOF-3, R-PROOF-9 | fixed | A file named by an attachment `id`, a `fileId` or an `outputFileId` must be one the person may already read; any other ID gets the same `422 proof_missing_file` as an unknown one. Uploaders are recorded per person, and a reference counts only when the message passed that check, so attaching never grants access (D-42 changed). |
| B-2 | The test-mode fence test contradicted the error precedence and could not run | R-TEST-2, R-PREC-1 | fixed | On a server not in test mode, a `/test/` request gets the same answer as the same request to an unknown path, whatever its token: 401 without a valid token, 404 with a person's. Status, `reason`, the range header and the `Bearer` challenge must be equal; messages and per-request headers may differ. The test compares the pairs with no token, the control token and a configured probe person's token, and fixture `test-mode-fence` records them with `sameAs` (D-54). |
| I-1 | D-10's title said only a waiting pull records lapsed leases, against the write sweep | R-LEASE-2, R-LEASE-5 | fixed | D-10 is retitled "Among reads, only a waiting event pull records lapsed leases", and its body and the events endpoint's description start from the rule that every write records them first (D-10 changed). |
| I-2 | Two concurrent sweeps could record one expiry twice | R-LEASE-2, R-CLAIM-8 | fixed | Each lapse is recorded exactly once: the expiry write takes effect only while the claim's epoch is current and its lease lapsed. The test sends 16 concurrent claims at a lapsed task and expects one `task.expired`. |
| I-3 | The actor of an expiry event was unspecified | R-LEASE-2, R-EVT-11 | fixed | `task.expired` and its `task.ready` carry the expired holder as actor (D-59). The fixture no longer marks the actor variable. The local client now does the same, with a test. |
| I-4 | A claim without `leaseMs` inherited the previous claimer's lease, a checkout's included | R-LEASE-4, R-LEASE-6 | fixed | A claim without `leaseMs` uses the task's stored lease, clamped to its own bound; a checkout's lease is never stored on the task, and a renew uses the lease of the claim it renews (D-58). The local client has no checkout, so it already conforms. After the delta review, the plain-claim sentence no longer contradicts the checkout default, and the test runs in a possible order. After the recheck: its own bound is `maxLeaseMs`, as R-LEASE-4 says. |
| I-5 | Whether a waiting pull returns at a lapse its filter does not match was unclear | R-LEASE-5, R-EVT-7 | fixed | A waiting pull wakes at the earliest lapse on its boards, records it, and returns only an event that matches its filter, else waits on. Its boards are `boards` plus the readable boards of `ids` (D-10 changed). This is the local behavior. |
| I-6 | Any agent could claim the bridge identity by header | R-AUTH-3, R-SOURCE-3, R-SOURCE-6, R-INBOX-8 | superseded | The finding named the bridge identity, which source cards replaced before this release. Any agent may write as `source:<name>` by design: the source identity is not access control (D-44). No source actor is exempt from `as_required` (R-INBOX-8), and resolve refuses a source card for every actor (R-SOURCE-6), so the identity grants nothing that the person's token does not already grant. Token scopes would need a way to issue tokens, which the contract keeps outside the API (D-19). |
| I-7 | `waystone_tasks`' `id` would become the idempotency key of claims | R-MCP-12 | fixed | `id` is the idempotency key only for `waystone_post`, `waystone_card` and `waystone_tasks` op `create`; on other `waystone_tasks` ops it is the task ID. Those ops and `waystone_resolve` take an optional `idempotencyKey` argument. The local MCP tools lack it (README, "Contract ahead of the client"). |
| I-8 | A create's replay: current object or snapshot, and the token of `claim: true` | R-IDEM-2, R-IDEM-4, R-IDEM-8, R-TASK-4 | fixed | A create replays the object as stored now (after edits and moves, with the current `ref`) and the cursor of its first event; a create with `claim: true` replays as the claim, token included while the claim lasts. The local client now returns the `task.created` cursor on a task replay, with a test; the claim-token replay is in the contract-ahead table. |
| I-9 | Several writes had no idempotency target | R-IDEM-3 | fixed | R-IDEM-3 has a table that names the target of every write; `PUT /files` and `POST /batch` take no key (D-55). |
| I-10 | A person-wide key scope silently merged writes across agents and machines | R-IDEM-2, R-IDEM-3, R-ID-2, R-MCP-12 | fixed | Keys are scoped by actor, not person, so two agents of one person never share a key scope (D-12 changed). The local client's board-wide scope is listed as a deliberate departure. |
| I-11 | Concurrent non-create writes with one key had no defined result | R-IDEM-6 | fixed | Requests with one key in one scope are serialized: a later one replays the first one's success or runs again after its failure. The test adds 16 concurrent claims with one key (D-56). |
| I-12 | Storing claim replays contradicted storing only a hash of the token | R-IDEM-9, R-IDEM-4, R-CLAIM-4 | fixed | A claim's idempotency record may hold the raw token only while the claim lasts, protected like a bearer token; then the server drops it and a replay returns `token: null` (D-57). |
| I-13 | Proposed IDs plus continue-after-failure could attach queued replies to someone else's message | R-BATCH-9, R-SYNC-C6, R-ID-2, R-BATCH-3 | fixed | A batch op may carry `dependsOn`; when an op it names failed or was skipped, the server skips it with 424 (D-66, D-30 changed). R-SYNC-C6 has the client hold queued ops that reference a proposed ID that was taken. |
| I-14 | An MCP session's held claim disappeared when the session was re-initialized | R-MCP-13, R-MCP-3, R-MCP-7, R-CLAIM-6 | fixed | An idle MCP session stays valid for `limits.mcpSessionIdleMs` (at least `maxLeaseMs`, on the test clock in test mode), and the `waystone_tasks` description now tells agents to keep `epoch` and `token`, since a new session is a new actor (D-67, D-16 changed). The local stdio description is listed in the contract-ahead table. |
| I-15 | MCP sessions were not bound to the person who opened them | R-MCP-3, R-MCP-7 | fixed | A session belongs to the person whose token initialized it; another person's token with that session ID gets the same 404 as an unknown session (D-60). The suggested keyed-hash suffix is not adopted: once sessions are bound, the published suffix gives another person nothing, since any `as` they send names an agent of their own person. |
| I-16 | A read's cursor could be later than the state it showed | R-EVT-10 | fixed | A read's cursor may not be later than the state the read shows: the server reads the head first, or both in one snapshot. A concurrent read-then-pull test checks that no post is lost. |
| I-17 | No rule covered cursors older than the server keeps | R-EVT-13, R-SYNC-C1 | fixed | Meta gains `limits.eventRetentionMs` (at least 7 days, 30 by default). A pull whose first missed event is older than that gets the new `410 cursor_expired`, and the client reads its boards again; a position with nothing after it never expires (D-63). After the delta review, a pruning server keeps a watermark and answers 410 below it, and `POST /test/prune` with fixture `cursor-pruned` tests it. After the recheck, pruning deletes a prefix of positions, and the watermark is the highest deleted position. |
| I-18 | The rules said `labels` where the OpenAPI document said `label` | R-EVT-5, R-LABEL-6, R-MSG-10 | fixed | The filter is `label`, repeated, one `key=value` each, in the rules, their tests and the OpenAPI document alike. |
| I-19 | Person versus actor matching in filters was undefined | R-AUTH-7, R-CLAIM-7, R-TASK-7, R-MSG-10, R-CLAIM-5 | fixed | R-AUTH-7: a person value matches the person and all their actors, and an actor value matches exactly, in every filter and in `for` (D-64). |
| I-20 | Link notices and lazy expiry disagreed | R-LINK-7, R-LINK-2 | fixed | A link notice changes only on a recorded transition, including the `task.expired` that a write records; an unrecorded lapse changes reads, not the notice. |
| I-21 | Linking the same pair again replayed another person's link | R-LINK-1, R-LINK-7 | fixed | Each person has their own link for a pair: a repeat by the same person replays it, and another person gets a new link with its own notices (D-65). |
| I-22 | No deprecation window was required before `minimum` rises | R-VER-14, R-VER-1, R-VER-8 | fixed | R-VER-14 sets the range rules (`deprecatedBelow` needs `deprecatedSince`, `nextMinimum` and `minimumRisesAt`; `nextMinimum` is at most `deprecatedBelow`) and a deprecation window of at least 30 days before `minimum` rises (D-62). The schemas carry the field dependencies; the reset refuses a range that breaks the rest. |
| I-23 | Nothing tested numeric version comparison | R-VER-3, R-VER-6 | fixed | Versions compare part by part as integers, and the test checks `0.10.0` against a minimum of `0.2.0` and refuses `0.1.9`. |
| I-24 | A newer-minor client could not tell that a server ignored a field it relies on | R-VER-13, R-VER-C8 | fixed | A minor that adds a field, parameter or endpoint whose effect a client depends on adds a capability name; a server that implements it lists the name, and a client sends the addition only to a server that lists it (D-52). |
| I-25 | The outbox rules did not cover replay across a major upgrade | R-SYNC-C2, R-VER-C5 | fixed | R-SYNC-C2: the outbox stores each op with its contract version and migrates it after an upgrade, keeping its key; an op it cannot migrate stays queued and needs attention. |
| I-26 | Refused writes and expired keys could lose or repeat queued work | R-SYNC-C3, R-SYNC-C4, R-VER-C1 | fixed | R-SYNC-C3 keeps a refused write in the outbox, marked with its reason and shown in `brief`. R-SYNC-C4 never sends a queued claim, claim-ready or renew that is older than its lease or the key retention. |
| I-27 | `PUT /files` told anyone whether the server already held a file | R-FILE-3, R-FILE-4 | fixed | The whole upload answer is per person: `created`, and also `createdAt`, `name` and `type`, which are this person's own; an attachment's fall-back name and type never come from another person's upload (D-53). |
| I-28 | Anyone with `write` could remove anyone's link | R-LINK-8 | fixed | Only the link's creator, their person acting directly or a manager may remove a link; anyone else gets `403 message_not_owned` (D-61). |
| I-29 | Who may close a link notice, and whether an agent may, was undefined | R-INBOX-10, R-INBOX-7, R-INBOX-8, R-PERM-3 | fixed | A link notice is closed only by the person it is for, acting directly: an agent gets `as_required`, and anyone else `forbidden`, even with `resolve` (D-68). The permission table and the precedence list have the case. |
| I-30 | Test mode had no fence that the data store itself enforces | R-TEST-10, R-TEST-11, R-TEST-1, R-TEST-7 | fixed | A server writes a test marker into its store on its first test-mode start, refuses test mode on a store with data and no marker, and refuses production mode on a store with the marker. The control token is at least 32 characters and gets 401 outside `/test/`; the fixtures' control token is now 32 characters (D-37 changed). |
| I-31 | A `requireVerified` task could never complete on a server that verifies no command | R-PROOF-7 | fixed | A task create with `requireVerified: true` gets `422 proof_unverified` when the server's policy cannot verify a command, and creates nothing. Locally the client runs the command, so the flag can always be met. |
| I-32 | Bridged cards' `run` and `q` labels: refused or accepted on other cards | R-SOURCE-1, R-SOURCE-4 | superseded | The finding named a rule that made the caller labels `run` and `q` special on a bridged card. Source cards replaced bridged cards before this release, and no rule gives those labels a meaning any more: a source card's key is in the reserved labels `waystone.source` and `waystone.source-ref`, which only the source card path sets (R-SOURCE-1), and every caller label on a source card is guarded alike (R-SOURCE-4). Any message may carry any caller label. |
| I-33 | Characters, JSON text and regular expressions were defined by JavaScript | R-MSG-4, R-MSG-5, R-PROOF-8, R-CARD-2, R-SCHEMA-1, R-SCHEMA-7 | fixed | A character is one Unicode code point, and cuts keep whole ones. The block summary's JSON is defined as ECMA-262 `JSON.stringify` writes the parsed data, an `integer` follows JSON Schema 2020-12 (so `1.0` is one), a `pattern` is an I-Regexp whose anchors apply to the whole pattern and whose `.` is one code point, which every server refuses otherwise, and request bodies are I-JSON (D-69, D-70). The local client counts text, card and block `minLength`/`maxLength` limits in code points, and cuts summaries, output tails, block summaries and card fields on whole code points, with end-to-end tests (`complete` with a 600-emoji summary, a card with a 3,000-emoji `did`, a `tasks run` output tail). Its pattern check is in the contract-ahead table. After the delta review, request JSON follows the revised I-JSON rule of R-MSG-14 (D-70). |
| I-34 | The suite proved a concurrency of about 2, so race tests could miss a racy server | R-TEST-9, R-CLAIM-2, R-CLAIM-7, R-IDEM-6, R-EVT-3 | fixed | A conformance server serves at least 16 write requests at once. Before each group of race tests the suite runs two probes: 16 `POST /test/hold` requests on the write path must finish within 3 s of a 2-second hold, and 15 long-polls must wake within 1 s of one write (D-54). Fixture `test-hold`. |
| N-1 | R-IDEM-2 said a replay writes nothing, but the sweep runs first | R-IDEM-2, R-LEASE-2 | fixed | R-IDEM-2 now excepts the expiry record of R-LEASE-2, which comes before the idempotency lookup. |
| N-2 | "Every response" cannot cover responses a proxy makes | R-VER-1, R-VER-C9 | fixed | R-VER-1 excludes responses a proxy makes before the server's code runs, and R-VER-C9 tells the client that a response without the range header is never a refusal. |
| N-3 | `/meta` listed deprecation headers it cannot compute | R-VER-5 | fixed | `GET /meta` no longer lists `Deprecation`, `Sunset` or `Link` response headers. |
| N-4 | "Only a major forces an upgrade" conflicted with raising `minimum` | R-VER-10, R-VER-14 | fixed | The README and the design overview now say that only a major changes a wire shape incompatibly, and that a server may raise its minimum within a major after a deprecation window. |
| N-5 | Whether `deprecatedBelow` may exceed `current` was unstated | R-VER-14, R-VER-8, R-TEST-4 | fixed | `deprecatedBelow` and `nextMinimum` may be above `current`: they announce a minimum that a later server release sets (D-62). `minimum` may not. |
| N-6 | A refusal with `clientVersion: null` could loop | R-VER-C10, R-VER-C4 | fixed | R-VER-C10: when a refusal says `clientVersion: null` but meta accepts the client, the client keeps the mark, reports the stripped header in `brief`, and checks on the back-off instead of looping. |
| N-7 | `more` was ambiguous with exactly `limit` events left | R-EVT-4 | fixed | `more` is true exactly when a matching event existed after `cursor` at the read, and the test covers a page that ends on the last event. |
| N-8 | MCP and `Waystone-Machine` disagreed on verified proof | R-MCP-12, R-MCP-8, R-PROOF-6 | fixed | The MCP endpoint ignores `Waystone-Machine`, so no MCP write stores a client-verified command item. |
| N-9 | D-22's reason overclaimed | R-INBOX-8 | fixed | D-22's reason now says that the rule records the claim of a human answer and is not access control (D-22 changed). |
| N-10 | The check order of a move's target board was undefined | R-MOVE-2 | fixed | R-MOVE-2 orders the checks for `to` after the source board's steps, then the reply check (`400 usage`), ownership, the claim and the revision; the precedence list has a Move row. |
| N-11 | A move makes other people's replies readable on the target board | R-MOVE-2, R-MOVE-1 | fixed | Declined at first, then fixed after the 0.2.0 review showed that a move also grants other people's attachments: a move of a thread that holds another person's message needs `manage` on the source board (D-28). |
| N-12 | Cycle detection runs through boards the person cannot read | R-NEEDS-2 | fixed | R-NEEDS-2 notes that the cycle check runs through unreadable boards and accepts the small leak, since message IDs cannot be guessed. |
| N-13 | Whether resolve also needs `write` was unstated | R-PERM-3, R-INBOX-7 | fixed | The permission table says that resolve needs `read` and no `write`: its reply is the answer the item asked the person for. The test covers a read-only person resolving their own card. |
| N-14 | Who gets a task that another person's agent blocked was unstated | R-INBOX-2 | fixed | R-INBOX-2 states the choice: a task that another person's agent blocked goes to the owner's person, and the test covers it. |
| N-15 | Storage precision of lease times was unstated | R-TIME-4, R-LEASE-4 | fixed | R-TIME-4 requires millisecond precision in storage and comparison, with a test at a half-second boundary. |
| N-16 | One server-wide event log limits throughput | R-EVT-2 | fixed | D-9 now notes the throughput limit of one ordered log and keeps a sequence for each board as the alternative for a later major. |
| N-17 | A queued op whose target moved had no client rule | R-SYNC-C5, R-MOVE-4 | fixed | R-SYNC-C5: a queued op that gets `message_moved` is retargeted once to `next[0]` with the same key. |

### Findings of the 0.2.0 review

An independent review of this version before its release found 1 BLOCKER, 15 IMPORTANT (the F findings) and 17 NIT (the M findings). Each is fixed, declined with a reason, or deferred to 0.3.0 with a reason.

| Finding | Subject | Status | Resolution |
| --- | --- | --- | --- |
| F-1 | The client's code-point change broke its own block validation | fixed | The client's block validator counts `minLength` and `maxLength` in code points, and the `tasks run` output tail and card fields cut on whole code points. End-to-end tests cover a 600-emoji proof summary, a 3,000-emoji `did`, long card fields and an output tail; they fail on the code before the fix. |
| F-2 | Upload responses showed another person's file metadata | fixed | An upload's whole answer is this person's: `createdAt` of their first upload, and the `name` and `type` they sent. An attachment's fall-back name and type come from the person's own upload, else `file` and `application/octet-stream`. The fixture advances the clock and changes the name before bob's upload, and shows bob's own fall-back on his attachment (D-53 changed). |
| F-3 | Fixture comparison exceptions lived in prose notes | fixed | The fixture format gains `match`, `matchHeaders`, `sameAs`, `derive` and `equalAcross`, and defines how `parallel` bodies are checked. A `note` never changes a comparison. `test-mode-fence`, `mcp-session-lifetime`, `same-key-claims`, `mcp-initialize-and-call` and `deprecation-warning` now state every exception in those fields; `same-key-claims` also checks for exactly one `task.claimed`. |
| F-4 | The test-mode fence compared bytes, failing correct servers | fixed | R-TEST-2 compares the status, the error `reason`, `Waystone-Contract-Supported`, and the presence of a `Bearer` challenge with any RFC 6750 parameters; messages, `hint`, `next` and per-request headers may differ (D-54 changed). errors.md says that no rule or fixture compares `hint` or `next`. |
| F-5 | The MCP actor suffix had no charset or randomness | fixed | A session ID's first 8 characters are lower-case hex from at least 32 random bits, and a server never gives two sessions of one person and client name, opened within `maxCheckoutLeaseMs`, the same 8. The `Mcp-Session-Id` pattern in mcp.yaml and R-MCP-3's test check it (D-25 changed). After the delta review, the pattern sits on the issued response header and the request header accepts any value (unknown means 404), and uniqueness is by actor over the key retention too. After the recheck, the request header has no pattern at all, so any value the server did not issue gets 404, and create keys fall outside the uniqueness window. |
| F-6 | The session-lifetime test could not fail a real-time expiry | fixed | Meta publishes `limits.mcpSessionIdleMs` (at least `maxLeaseMs`), measured on the test clock in test mode, and a session idle longer gets 404. `mcp-session-lifetime` ends with that 404, and shows that bob's `DELETE /mcp` with alice's session gets 404 and leaves it alive (D-67 changed). |
| F-7 | `cursor_expired` could expire a cursor the server had just issued | fixed | `cursor_expired` now depends on the first event after `after`, whatever the filters, so a position with nothing after it, such as a fresh read cursor, never expires; the rule is also defined for the reset cursor (D-63 changed). |
| F-8 | The renew lease and the task view's lease were open | fixed | A renew of a plain claim with `leaseMs` stores it as the task's lease, a checkout's renew changes only that checkout, a checkout without `leaseMs` gets `maxCheckoutLeaseMs`, and the task view always shows the stored task lease; R-LEASE-4's test has both vectors (D-58 changed). The local client already stores a plain renew's lease. After the delta review, R-LEASE-4's general sentence covers only a plain claim, so the checkout default no longer contradicts it. |
| F-9 | A same-key wait had no bound | fixed | A request waits behind the same key at most 10 seconds, then gets `503 unavailable` with `Retry-After`, and a pending key whose request died counts as failed; R-IDEM-6's test aborts a request and retries it (D-56 changed). After the delta review, a closed connection alone no longer releases a pending key; only a request that ended without committing does, so a retry cannot apply the write twice. After the recheck, a write that has not committed within 30 seconds is rolled back, which releases its key (D-71). |
| F-10 | Request JSON parsing and number round-trip were undefined | fixed | R-MSG-14: request bodies are I-JSON (no lone surrogate, no duplicate key, numbers finite and within 2^53 - 1), else `400 usage`; numbers are stored as doubles and written back as ECMA-262 writes them, and U+2028 is kept. R-MSG-5 drops its lone-surrogate clause. Fixture `i-json` shows the vectors (D-70). After the delta review, duplicate keys take their last value instead of being refused, the cap covers only integer literals, and an MCP body gets `-32700` or an `isError` `usage` result. After the recheck, no integer literal is refused: every number is read as the nearest double, and only one that is not finite gets `400 usage`; a server parses to a generic value first; and every MCP body that is not I-JSON gets HTTP 400 and `-32700`. |
| F-11 | Pattern anchors with alternation, and `.`, were undefined | fixed | R-SCHEMA-7: an anchor applies to the whole I-Regexp, `.` matches one code point except CR and LF, and the rule names the ECMA-262 `u`, PCRE2 and Rust mappings, with the vectors `^a|b$` and `^.$`. The local client's pattern check stays in the contract-ahead table. |
| F-12 | R-VER-10 allowed new error codes and event types but banned tightening | fixed | R-VER-10 now says that a new error code may apply only to a new field, parameter or endpoint or replace an existing refusal's code, that a minor adds no value to a response enum other than event types, and that a new event type may not be the only carrier of a change to a mirrored record. |
| F-13 | The concurrency probe proved long-poll concurrency, not write concurrency | fixed | A test-mode `POST /test/hold` goes through the write path, and the write probe requires 16 of them to finish within 3 s of a 2-second hold, beside the long-poll probe, which now waits 1 s after sending instead of watching connections. The server's README states that both paths share one pool (D-54 changed). Fixture `test-hold`. |
| F-14 | A move exposed other people's attachments | fixed | A move of a thread that holds another person's message needs `manage` on the source board, else `403 forbidden`, so a move never makes other people's replies or files readable on the target board (D-28 changed). This reverses the earlier decline of the same point. |
| F-15 | Who may edit or delete a source card was undefined | fixed | Only a source card's exact source actor edits or deletes it; neither its person nor a manager may (R-OWN-1, R-SOURCE-4, D-26 changed), and a deleted card's key stays deleted, so the tool uses a new ref. The local client now refuses edit and delete of a source card by `user`, with a test. After the delta review, a move follows the same guard, and the local `edit` and `delete` take `--source <name>`, so the source can still edit or delete its card locally. |
| F-16 | The replay of a create with `claim: true` had two rules | fixed | R-IDEM-2 has one rule for a create with `claim: true`: it replays the stored claim result exactly as first returned, with the token rule of R-IDEM-9. Fixture `create-claim-replay` edits the root before the replay. |
| M-1 | D-13 said person, not actor | fixed | D-13 says "the same actor". |
| M-2 | R-IDEM-2's cursor wording for task creates | fixed | R-IDEM-2's cursor is `message.posted` for a post, reply or card, and `task.created` for every task create. |
| M-3 | Gaps in the range rules | fixed | R-VER-14 requires `nextMinimum` above `minimum` and `deprecatedSince` before `minimumRisesAt`, and names `minDeprecationWindowMs` as operator configuration; R-VER-10 and D-50 say MUST NOT; a successful reset answers under its new range, and `range-rules` records the deprecation headers on it. |
| M-4 | R-TEST-9's list of race groups | fixed | R-TEST-9 lists every race group that runs after the probes, R-LEASE-2 and R-EVT-10 included. |
| M-5 | `token: null` allowed on a fresh claim | fixed | `claim.schema.json` allows `token: null` only with `replayed: true`, and two negative cases in check-spec.py hold it. |
| M-6 | R-MCP-13's test and the unused token | fixed | `mcp-session-lifetime` now continues the claim in the second session with the epoch and token it captured, and matches the `claim_not_held` text instead of relying on a note. |
| M-7 | An `after` the server did not issue | fixed | R-EVT-5 refuses an `after` that is not of the server's cursor form with the arguments, and one that names a position never reached after them. |
| M-8 | Malformed `dependsOn` and the skipped op's code | fixed | A `dependsOn` that is not a list of distinct lower integers refuses the whole batch; a skipped dependent op gets its own code, `dependency_failed` (424), and R-SYNC-C3 keeps it queued with its dependency. |
| M-9 | Per-person links and who removes them | fixed | Only the link's creator, their person or a manager removes a link, no longer the source message's author, and a thread view lists every person's links with their `by` (D-61 changed). After the delta review, the `message_not_owned` row of errors.md agrees with R-LINK-8 too. |
| M-10 | `idempotencyKey` on `waystone_tasks` create | fixed | A server ignores `idempotencyKey` on `waystone_tasks` op `create`, where `id` is the key. |
| M-11 | The `emoji` schema counted bytes as characters | fixed | R-MSG-9 defines an emoji as 1 to 64 bytes with no whitespace from a listed set, and `ids.schema.json` spells the set out instead of `\S`. |
| M-12 | The case-insensitive text filter | fixed | R-MSG-10's text filter lower-cases with Unicode's full default mapping, locale-independent, as ECMA-262 `toLowerCase` does, which is what the local client does. After the delta review, the mapping is the simple one per code point, without Final_Sigma, and the local client follows it. After the recheck, the filter uses Unicode 15.1 simple case folding (statuses C and S, plus U+0130 to `i`), so a final sigma in a query matches again; the local client folds with a table built from that data. |
| M-13 | CHANGES mapped an unpublished review | fixed | The 0.1.0 table says the review was external and unpublished, and gives each finding a subject. |
| M-14 | R-IDEM-9 missing from README item 4 | fixed | README item 4 lists R-IDEM-9's protection at rest. |
| M-15 | The `test-mode` capability on a production server | fixed | A capability says what a server supports: `test-mode` means it can start in test mode, and `testMode` says whether it is in it. |
| M-16 | The design overview's replay wording | fixed | The design overview says a replay returns the stored result, and a create the object as stored now. |
| M-17 | A replayed write result is history | fixed | R-SYNC-C7: a replayed write result is history, and a client never applies its `message` or `task` to its copy. |

### Findings of the 0.2.0 delta review

A second independent review checked the fixes above and found no BLOCKER, 8 IMPORTANT and 13 NIT findings. Each is fixed, declined with a reason, or deferred to 0.3.0 with a reason. Where the recheck below changed a resolution, the row says so.

| Finding | Subject | Status | Resolution |
| --- | --- | --- | --- |
| R2-I1 | R-LEASE-4 contradicted itself on a checkout without `leaseMs` | fixed | R-LEASE-4's first sentence now covers only a plain claim ("clamped to `maxLeaseMs`"), so a checkout without `leaseMs` gets `maxCheckoutLeaseMs` with no contradiction; the Test line runs in a possible order, with each holder releasing first. |
| R2-I2 | A source card could still be moved by its person or a manager | fixed | R-SOURCE-4 and R-MOVE-2: only a source card's exact source actor moves it, else `403 message_not_owned`; R-MOVE-2's test covers the person, a manager and the source actor (D-26). The local client has no move verb. After the recheck, a move onto a board where the card's key already names a card gets `409 message_exists`, and a write by key on the old board makes a new card. |
| R2-I3 | The `Mcp-Session-Id` request pattern contradicted R-MCP-3's 404 | fixed | The 8-hex pattern moved to the `Mcp-Session-Id` header of the initialize response, which is what a server issues; the request header stays `^[\x21-\x7E]{1,128}$`, and R-MCP-3 says that any value the server did not issue is unknown and gets 404, never 400. After the recheck, the request header has no pattern at all, and a present session ID is checked before the body is parsed. |
| R2-I4 | `cursor_expired` could not be computed after pruning | fixed | R-EVT-13: a server that deletes events keeps the watermark, the newest deleted position, and answers 410 for every `after` before it. A test-mode `POST /test/prune` (R-TEST-12) makes a server prune, and fixture `cursor-pruned` shows 410 below the watermark while the oldest remaining event is new, and 200 at the watermark (D-63). After the recheck, the watermark is the highest deleted position, pruning deletes a prefix of positions, and `cursor-pruned` checks the pruned count. |
| R2-I5 | What an MCP request that is not I-JSON gets was unstated | fixed | R-MSG-14 and R-MCP-6: on the MCP endpoint, an envelope that is not I-JSON gets HTTP 400 and `-32700` with `id: null`, and tool arguments that are not get an `isError` result `usage: ...`. Fixture `mcp-i-json` shows both. After the recheck, tool arguments get the same HTTP 400 and `-32700`, because only a hand-written parser can tell them from the envelope in PHP or Rust; the `isError` branch is gone. |
| R2-I6 | A closed connection released a pending key, which can apply a write twice | fixed | R-IDEM-6 releases a pending key only when its request ended without committing; a closed client connection alone never releases it. The test now requires exactly one `task.completed`, or one `message.posted`, after an aborted request and its retry (D-56). After the recheck, a write that has not committed within 30 seconds is rolled back, so a hung request cannot hold a key forever (D-71). |
| R2-I7 | The local client could no longer edit or delete a source card | fixed | `edit` and `delete` take `--source <name>`, which acts as `source:<name>` as `card` and `card close` do, so the tool can edit or delete its own card; `user` and another source are still refused, and the refusal's hint names the working command. Tests cover all four cases; `docs/cli.md`, `docs/errors.md` and `docs/integrations.md` describe it. The integration version is unchanged, for the user to decide. |
| R2-I8 | D-70's reason contradicted its duplicate-key refusal | fixed | A duplicate key is no longer refused: it takes its last value at its first position, which the standard parsers of JavaScript, PHP and Rust already do. R-MSG-14, its test, fixture `i-json` and D-70 say so. After the recheck, R-MSG-14 adds that this holds only for a generic value (in Rust, `serde_json::Value` with `preserve_order`), because a `serde` derive refuses a duplicate field, so a server parses to a generic value first. |
| R2-N1 | errors.md's link-removal wording | fixed | errors.md's `message_not_owned` row now matches R-LINK-8: the source message's author may not remove another person's link. After the recheck, the row says outright that the source message's author may not remove another person's link. |
| R2-N2 | The regular-expression dialect of fixture matchers | fixed | The README names a fixture regex subset that Python `re`, ECMA-262 and PCRE2 read alike, and `check-spec.py` refuses a fixture regex outside it. After the recheck, the README names Python `re` as the reference dialect, because ECMA-262 reads `.` and `$` differently at a line break, and the check also refuses a quantifier after a quantifier and a `{` not followed by a digit. |
| R2-N3 | A case-sensitive `Bearer` match | fixed | The `Bearer` matchers are case-insensitive by construction (`^[Bb][Ee][Aa][Rr][Ee][Rr](?: |$)`), inside the subset. |
| R2-N4 | "Both or neither" for a header in the fence pairs | fixed | The 404 pair of `test-mode-fence` lists `WWW-Authenticate` in `absentHeaders` on both steps, and the 401 pairs match it on both, so each pair shows both or neither. After the recheck, R-TEST-2 says the same: each 401 carries the `Bearer` challenge and a 404 carries none. |
| R2-N5 | Parallel step headers and `derive`'s end | fixed | A `parallel` step's headers are checked as for any step, and `derive`'s `end` is exclusive, in the README and the schema. |
| R2-N6 | Fixture bodies cannot carry raw JSON | fixed | `rawBody` may carry any request body with the step's `Content-Type`. `i-json` and `mcp-i-json` send the lone surrogate, the duplicate key, the large integer and `1e400` as raw bodies, so no fixture file holds a lone surrogate. After the recheck, the `-0`, `1.0`, `1e20` and U+2028 step is a raw body too, so no replayer re-serializes its numbers. |
| R2-N7 | `/test/hold` touched no store connection | declined | The delta review's fix made the hold hold one store connection from the writes' pool. The recheck found that this fails every server with fewer than 16 write connections, such as one SQLite writer or a pool of the usual default size, although a server that serializes its writes is correct, so the clause was dropped and the hold measures the HTTP path only. Its other part stays: an `ms` over 10,000 gets `400 usage` (a `test-hold` step), and the 3-second bound stays in this file's list of what no fixture can show. |
| R2-N8 | The session-prefix uniqueness window and name | fixed | R-MCP-3 compares default actors (the cleaned client name plus the prefix) over `max(maxCheckoutLeaseMs, idempotencyRetentionMs)`, so neither held claims nor key scopes are shared (D-25). After the recheck, create keys fall outside the window, because R-IDEM-7 keeps them as long as the object exists. |
| R2-N9 | R-MSG-14 was stricter than I-JSON and covered uploads | fixed | R-MSG-14 covers every JSON request body (not `PUT /files`), requires finite doubles, and caps only integer literals at 2^53 - 1, as I-JSON's SHOULD made a MUST; `1e20` is accepted. After the recheck, the integer cap is gone as well: every number is read as the nearest double, and only one that is not finite is refused. |
| R2-N10 | Final_Sigma in the text filter | fixed | R-MSG-10's text filter uses Unicode's simple lowercase mapping per code point, from Unicode 15.0 data or later, with no Final_Sigma and no locale. The local client now does the same, with a test for a final sigma and a dotted capital I. After the recheck, the filter uses Unicode 15.1 simple case folding instead, under which Σ, σ and ς all match. |
| R2-N11 | What counts as another person's message in a move | fixed | R-MOVE-2 counts another person's reply or link, and not a soft-deleted reply, which holds nothing; the test covers both. After the recheck, another person's link from elsewhere to a message of the thread does not count, because it exposes nothing of theirs. |
| R2-N12 | An unreached cursor had no precedence step | fixed | errors.md's step 9 places `usage` for an unreached cursor before `cursor_expired`. |
| R2-N13 | `dependsOn` bounds, the stop-and-depend overlap, and the reset's session minimum | fixed | `dependsOn` indexes are non-negative, `dependency_failed` wins over `stopOnError`'s `usage` when a named op failed, and the reset's `mcpSessionIdleMs` and `eventRetentionMs` have meta's minimums. |

### Findings of the 0.2.0 recheck

A third independent review rechecked the fixes of the delta review and found no BLOCKER, 5 IMPORTANT and 11 NIT findings. Each resolution makes the contract simpler. Each is fixed, declined with a reason, or deferred to 0.3.0 with a reason.

| Finding | Subject | Status | Resolution |
| --- | --- | --- | --- |
| R3-I1 | The integer-literal cap could not be detected with standard parsers, and refused the server's own output | fixed | The cap is gone. Every number is read as the nearest IEEE double, whatever its literal form, and only a number that is not finite, such as `1e400`, gets `400 usage`; the "SHOULD made a MUST" clause is removed. `i-json` reads `12345678901234567890` back as `12345678901234567000`, and sends the `-0`, `1.0`, `1e20` and U+2028 step as a raw body (D-70). |
| R3-I2 | The MCP split between envelope and tool arguments needed a hand-written parser in PHP and Rust | fixed | Any MCP body that is not I-JSON, wherever the bad value sits, unknown members and tool arguments included, gets HTTP 400 and `-32700` with `id: null`. The `isError` branch is gone from R-MSG-14, R-MCP-6, D-70 and mcp.yaml, and `mcp-i-json` expects 400 and `-32700` for bad tool arguments. |
| R3-I3 | Duplicate-key "last wins" held for generic values only, not for typed deserialization | fixed | R-MSG-14 and D-70 carry an implementation note: a server reads the body into a generic JSON value first; in Rust, `serde_json::Value` with `preserve_order`, then `from_value`, because a `serde` derive refuses a duplicate field. Last wins stays. |
| R3-I4 | Holding a store connection in `/test/hold` contradicted "a server that serializes its writes is correct" | fixed | The store clause is dropped from R-TEST-9 and the `/test/hold` description: the hold measures the HTTP path only, and a server that serializes its writes is correct. D-54 never had the clause; its note now records the change. An `ms` over 10,000 still gets `400 usage`. |
| R3-I5 | A source card moved by its source could collide with a card of the same key on the target board | fixed | R-MOVE-2: a move of a source card to a board on which its key already names a card gets `409 message_exists`, checked after `forbidden` and before `task_claimed`. After a move, a card write by key on the old board finds no card and creates a new one, which the source owns. R-MOVE-2's test shows both, and errors.md and D-28 list the case. |
| R3-N1 | The regex subset was not read alike by every engine, and the check let two gaps through | fixed | The README names Python `re` as the reference dialect for fixture regexes. `check-spec.py` refuses a quantifier after a quantifier and a `{` not followed by a digit, and checks itself against sample patterns that it must refuse and accept. |
| R3-N2 | `test-mode-fence`'s 404 pair was stricter than R-TEST-2 | fixed | R-TEST-2, its test and D-54 are narrowed to what the fixture checks: each 401 carries a `Bearer` `WWW-Authenticate`, and a 404 carries none. |
| R3-N3 | The request header pattern still contradicted "whatever its form" | fixed | The `Mcp-Session-Id` request header has no pattern in mcp.yaml; any value the server did not issue, empty, long or not ASCII included, gets 404 (R-MCP-3). |
| R3-N4 | Which deleted event is "newest", and a prune endpoint that could conflict with coarse pruning | fixed | R-EVT-13: the watermark is the highest position among the deleted events, and pruning deletes a prefix of positions. R-TEST-12 deletes at least every event older than the retention that R-EVT-13 lets it delete, whatever the server's own granularity. `cursor-pruned` checks `pruned: 2`, because the reset leaves no events (D-63). |
| R3-N5 | The simple lowercase mapping lost the natural Greek query, and "15.0 or later" let servers differ | fixed | R-MSG-10 uses simple case folding: `CaseFolding.txt` statuses C and S, plus U+0130 to `i`, pinned to Unicode 15.1, and a code point that this data does not fold compares unchanged. The local client folds with a table built from that file and checked against it for every code point, with tests that `οδος` finds `ΟΔΟΣ` and that a case pair added after 15.1 compares unchanged. |
| R3-N6 | The order of MCP errors, and the HTTP status of the other JSON-RPC errors, were unstated | fixed | R-MCP-6: a present `Mcp-Session-Id` is checked before the body is parsed, so an unknown one gets 404 even when the body would get `-32700`; a missing one is judged after the parse. `-32600` and `-32601` get HTTP 400, in R-MCP-6 and mcp.yaml, and `mcp-i-json` shows the order. |
| R3-N7 | errors.md's link-removal wording could be read the wrong way | fixed | The `message_not_owned` row now says that the source message's author may not remove another person's link. |
| R3-N8 | A request that never ends kept its key pending forever | fixed | New DEFAULT D-71 in R-IDEM-6: a write request that has not committed within 30 seconds after the server starts to run it is rolled back, which releases its key. No fixture can make a request hang, so this joins the list of rules shown by their `Test:` lines only. |
| R3-N9 | R-MOVE-2 covered another person's link to the thread only by implication | fixed | R-MOVE-2: an incoming link from another person's message does not count, because it exposes nothing of theirs; the test moves a root that such a link points to. |
| R3-N10 | R-MCP-3's window did not cover create keys | fixed | R-MCP-3 and D-25 say that create keys are excluded from the window, because R-IDEM-7 keeps them as long as the object exists. |
| R3-N11 | Some rows of this file still described text that was since superseded | fixed | Every row whose resolution a later fix changed now has a note that says how, including the rows of the delta review above. |
