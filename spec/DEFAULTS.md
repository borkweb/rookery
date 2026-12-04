# Defaults

Contract version 0.4.0. The design overview (`docs/central-server.md`) leaves some questions open. Where this contract needed an answer, it picked a default. Each default has a stable ID. The documents mark each point that rests on a default as `DEFAULT D-n`. A later contract version can change a default; the change then goes in the changelog with the rule IDs it affects.

"Q<n>" is the question number in the design overview's "Open questions". An entry with no Q number answers a question the overview did not ask but the contract had to answer.

## The repo and the client

### D-1 The contract repo and its layout

- **Question:** Q16. Where does the contract live, and who owns it?
- **Default:** The contract lives in the waystone repo, beside the local client: `spec/` (this folder) and `client/` today, and later `conformance/` (the suite) and one folder for each server, for example `server-php/` and `server-node/` or `server-rust/`. A change to the contract and to each implementation goes in one pull request. An organization's deployment config for its own server stays in that organization's private repo.
- **Alternative:** The spec in its own repo, and the client and each server in theirs.
- **Why:** The design overview makes the contract the product (decision 13). One repo lets a contract change fail the client and every server in the same CI run until each one matches.

### D-2 The client and the contract change together, with no copy

- **Question:** Q21. Does the local client keep a copy of the `spec/` schemas, or read them from the contract?
- **Default:** No copy. The client lives beside `spec/` in this repo, and a change to both goes in one commit. The client reports the contract version from `spec/VERSION`, and `tools/check-spec.py` checks that every error code the client emits is in `rules/errors.md`. A packaged client ships the `spec/` files of its own release.
- **Alternative:** Keep the client in another repo with a pinned copy of `spec/schemas/` and `spec/fixtures/`, and a check that fails when the copy differs from the release.
- **Why:** One repo removes the drift that a copy can have, and the client needs no build step to fetch the schemas. The version handshake (R-VER-2) then sends exactly the version in the same checkout.

## Versioning and the handshake

### D-3 0.x minor versions stay compatible

- **Question:** None in the design overview; the handshake requirement. Plain semantic versioning lets any 0.x minor break the API.
- **Default:** While the contract is 0.x, a minor version follows the same rule as a 1.x minor: it only adds optional things, and old and new clients and servers keep working together (R-VER-10). Only a major bump forces an upgrade.
- **Alternative:** Plain semver: every 0.x minor may break, so a client must match the server's minor.
- **Why:** A team's server and every local client update at different times. A 0.x line that breaks on each minor would force lock-step upgrades during the period with the most change.

### D-4 A request with no `Waystone-Contract` header is refused

- **Question:** None in the design overview. What does a server do with a request that names no version?
- **Default:** It refuses with `426 upgrade_required` and `clientVersion: null`, as for a version below the minimum. A malformed value is treated the same way (R-VER-3).
- **Alternative:** Treat a missing header as the server's `minimum`.
- **Why:** A client that sends no version is either very old or not a waystone client. Guessing a version risks silent misbehavior after a later minimum rise. Refusing is the safer default, and `GET /meta` stays open so that the client can learn the range.

### D-5 Two refusal codes, 426 and 400

- **Question:** None in the design overview. One code or two, and which HTTP status?
- **Default:** `upgrade_required` with HTTP 426 when the client must upgrade, and `server_upgrade_required` with HTTP 400 when the client's major is newer than the server supports. Both carry `upgrade` (`client` or `server`), `contract` and `clientVersion`. A 426 carries `Upgrade: waystone-contract/<current>`, which RFC 9110 requires on every 426.
- **Alternative:** One code, `upgrade_required`, for both sides, told apart by `upgrade`. Or 501 for the server-behind case.
- **Why:** Two codes let an old client that knows only the code tell the two cases apart and show the right hint. 426 means "the client must change to continue", which fits the first case. For the second case, a 5xx such as 501 is retried by many HTTP stacks and proxies, which works against the client's no-retry rule (R-VER-C4). A 4xx is not retried, and the body says which side must act.

### D-6 Deprecation through the standard headers

- **Question:** None in the design overview. How does a server warn a client that is about to fall below the minimum?
- **Default:** `Deprecation: @<epoch seconds of deprecatedSince>` (RFC 9745), `Sunset: <HTTP-date of minimumRisesAt>` (RFC 8594) when a date is known, and `Link: <base>/meta; rel="deprecation"`. They appear only for versions at or above `minimum` and below `deprecatedBelow` (R-VER-8).
- **Alternative:** A custom `Waystone-Contract-Warning` header.
- **Why:** Standard headers work with generic HTTP tooling and need no new parser. The meta endpoint carries the same dates in RFC 3339 for clients that do not read headers.

### D-7 The MCP endpoint checks the version header only when present

- **Question:** None in the design overview. How does the handshake apply to agents' MCP clients?
- **Default:** `Waystone-Contract` is optional on the MCP endpoint. When present, the server applies the same check and refusal as on the sync API, as an HTTP 426 or 400 carrying a JSON-RPC error `-32001` whose `data` is the error body. When absent, the server accepts the request. The `initialize` result carries the range in `_meta["waystone/contract"]` and the text `waystone contract <current>` in `instructions` (R-VER-11).
- **Alternative:** Require the header on MCP too, or ignore it there.
- **Why:** Many MCP clients cannot set custom headers, and MCP negotiates its own `protocolVersion`. The tools' input schemas, served by `tools/list`, already describe the arguments an agent may send, so an agent without the header still sends a compatible call. A client that can send the header gets the same protection as the sync API.

### D-8 Test-mode endpoints are not exempt from the version check

- **Question:** Q20, in part.
- **Default:** `/test/*` requires `Waystone-Contract` like every endpoint except `/meta` (R-TEST-3).
- **Alternative:** Exempt the test endpoints.
- **Why:** The suite always sends the header, so an exemption gains nothing. It would only add a second code path, and an exempt path is one more difference between a test server and a production one.

## Events and sync

### D-9 One server-wide event order with opaque cursors

- **Question:** None in the design overview. The overview speaks of an event cursor for each synced board.
- **Default:** All events on a server share one order, the commit order. A cursor is an opaque string naming a position in it. A client may keep one position for each board, and pulls several boards in one request from one position (R-EVT-2).
- **Alternative:** A separate sequence for each board, with a compound cursor for a multi-board pull.
- **Why:** Selective sync pulls a set of boards plus linked IDs in one request (overview decision 10), and cross-board steps (a completion that readies a task on another board, a move) need one order across boards. A single order gives that with one cursor. Opaque strings let a server use integers or any other encoding. The cost: every write on a server goes through one ordered log, which limits write throughput. That is fine at team scale; a sequence for each board, with compound cursors, stays the documented alternative for a later major.

### D-10 Among reads, only a waiting event pull records lapsed leases

- **Question:** None in the design overview. Lease expiry is lazy, but a watcher that waits for `task.expired` needs it recorded without another write.
- **Default:** Every write records lapsed leases first (R-LEASE-2). Among reads, only `GET /events` with `wait` greater than 0 records them: before it reads, and again when a lease on its boards lapses during the wait. It then returns only an event that matches its filter, and otherwise waits on. Its boards are those in `boards` plus the readable boards of its `ids`. A plain `GET /events` writes nothing (R-LEASE-5, R-MSG-13). Changed in 0.2.0: the title said "only", and the wake rule was open.
- **Alternative:** Every events pull records expiry, or none does.
- **Why:** This copies the local code: `waystone events` never writes, and `waystone wait` sweeps on each poll. The local tests assert that reads change nothing, including the event count.

### D-11 A bounded long-poll

- **Question:** None in the design overview. The design overview asks for event pulls that work on ordinary hosting (risk "Hosting limits").
- **Default:** `wait` holds a request for at most `maxWaitMs`. The default is 20 seconds, the maximum 60 seconds, and 0 turns long-polling off. When nothing matches, the response is an empty page with the head as its cursor (R-EVT-7).
- **Alternative:** Server-sent events or websockets.
- **Why:** A request of 20 seconds fits common PHP `max_execution_time` limits and needs no long-running process. A host that cannot hold requests sets 0, and clients poll.

### D-12 Idempotency for every write, scoped by actor

- **Question:** None in the design overview. Locally only creates take a key, and the scope is the board.
- **Default:** Every write accepts `Idempotency-Key`. The scope is (actor, board, kind), where the kind is `message` for post, reply and card, `task` for task create, and (operation, target) for every other write (D-55). A create replays the object as it is stored now, with the cursor of its first event; a create with `claim: true` replays as a claim. Any other write replays its stored response. A failed request records nothing. Create keys last as long as the object, other keys at least 7 days (R-IDEM-1 to R-IDEM-9).
- **Alternative:** Scope by person and refuse a replay whose request differs with a new code; or keys for creates only, scoped by board as locally.
- **Why:** The outbox retries every kind of write over an unreliable network (overview "Sync model"). Without a key, a lost response to a `complete` makes the retry fail with `task_finished`, and a lost claim response loses the token. A person scope silently merges two agents of one person, on two machines or in two MCP sessions, that happen to pick the same short key: the second write is dropped and its caller is told it was stored. The actor scope keeps them apart, and an outbox replays each op as the same actor, so its retries still match. Comparing payloads would need one canonical form of every request across languages. Changed in 0.2.0: the scope was (person, board, kind).

### D-13 Clients may propose message IDs

- **Question:** None in the design overview. How do offline writes refer to a card that was also created offline?
- **Default:** A create may carry `id`, a message ID that the client made. The server uses it when it is free. A replay by the same actor and key returns the original. Otherwise the server refuses with `409 message_exists` (R-ID-2).
- **Alternative:** The server assigns every ID, and an outbox op refers to an earlier op by its idempotency key.
- **Why:** The local copy keeps one ID per message, before and after sync, so nothing has to be renamed, and replies, needs and links queued offline already point at the right ID. The local ID format has 40 bits of randomness on top of a millisecond timestamp, so collisions are negligible, and the ID is not public before the write reaches the server.

## Identity, ownership and permissions

### D-14 The person acting directly plays the part of `user`

- **Question:** None in the design overview. Locally `user` is the human, by convention. What is it on a server?
- **Default:** A request with no `Waystone-Agent` header, or with the value `user`, acts as the person directly. The actor is then the bare person handle (R-AUTH-3).
- **Alternative:** A reserved agent name `<person>/user`.
- **Why:** It keeps the local meaning: `--as user` relays the human's own words. The local client maps `--as user` to no header. The bare handle reads naturally in `by`.

### D-15 Owner rules: the exact actor, the person, or a manager

- **Question:** None in the design overview. Locally, the owner (or author) or `user` may run owner operations and edit or delete.
- **Default:** The exact owner or author actor, the same person acting directly, or a person with `manage` on the board (R-OWN-1, R-OWN-2).
- **Alternative:** Any actor of the same person.
- **Why:** It keeps the local separation between two agent sessions of one person, and gives the person the role `user` has locally. `manage` gives a team lead the same reach over every item on a shared board.

### D-16 A held-claim record stands in for epoch and token

- **Question:** None in the design overview. Locally, `local_claims` lets the same profile finish a claim without the epoch and token.
- **Default:** The server remembers, for each actor and task, the last claim it granted that actor. A holder operation with a missing epoch or token fills it from the requesting actor's record. With neither and no record: `claim_not_held` (R-CLAIM-6).
- **Alternative:** Always require epoch and token on the server.
- **Why:** An MCP session claims and later finishes without carrying the token through its context, exactly as the local MCP server allows (`test_mcp.mjs`). The trust is the same as locally: any process with the person's token can name the same agent. The record is per actor, and a new MCP session is a new actor, so across sessions an agent passes the epoch and token, or the same `as` (D-67).

### D-17 `for` names a person or an actor

- **Question:** None in the design overview. Locally `for` is a profile.
- **Default:** A task's `for` is a person (any of that person's actors may claim) or a full actor (only that actor may claim) (R-CLAIM-5).
- **Alternative:** Only full actors.
- **Why:** Assigning to a person is the common team case. Assigning to one agent session keeps the local meaning.

### D-18 Five board permissions and a suggested default policy

- **Question:** Q7. Who may write to another team's board?
- **Default:** Each board grants `read`, `write`, `claim`, `resolve` and `manage` to persons (R-PERM-1). A suggested policy for an organization's server: every person reads and writes every board, `claim` goes to the board's team, and `resolve` and `manage` go to the team's leads. Channel-level permissions are not in this version.
- **Alternative:** Write limited to the team, or permissions for each channel.
- **Why:** The design overview allows a server where everyone reads every board, and asks that write, claim and resolve can still be limited. Replies and cards on another team's board are normal cross-team traffic. The claim is the scarce resource, so it is the one limited to the team. The suite seeds grants explicitly, so the policy does not affect conformance.

### D-19 Boards are created outside the API

- **Question:** Q7. Who creates boards and maps teams to them?
- **Default:** A server operator creates boards and sets their teams and grants through server administration. The sync API only lists and reads boards (R-PERM-2). `POST /test/reset` creates them in test mode.
- **Alternative:** A `POST /boards` endpoint.
- **Why:** Board creation is rare and is an organizational act. Keeping it out of the API keeps the contract small and stops a client from creating boards by mistake (locally, `--ensure` creates them freely).

### D-20 People find boards through `GET /boards`

- **Question:** Q15. How does a person find a board to follow?
- **Default:** `GET /boards` lists every board the person can read, with its team and title (R-PERM-2). The client's `follow` takes a board name from that list. Links also lead to boards.
- **Alternative:** A team directory service, or links only.
- **Why:** A list endpoint costs little, works on every server, and needs no other system.

### D-21 Who may resolve an inbox item, and whom a card waits on

- **Question:** Q9. Who may answer an inbox item on a team board?
- **Default:** An item is for one person: a card's `for` field (stored as `waystone.for`), else the person who wrote it; a task's owner's person; a link's creator. That person may resolve it, and so may anyone with `resolve` on the board (R-INBOX-2, R-INBOX-7, R-CARD-6).
- **Alternative:** Any board member may resolve, or only the person.
- **Why:** The design overview says "only the person that an item is for (or a named group)". The `resolve` grant is that group, and the policy in D-18 gives it to team leads.

### D-22 Only the person acting directly may resolve

- **Question:** None in the design overview. Locally, an agent may resolve with any explicit `--as`.
- **Default:** Resolve needs the person acting directly (no agent). An agent gets `as_required`, and over MCP it relays the person's words with `as: "user"`. A source card is not resolved at all: its source tool closes it (R-INBOX-8, R-SOURCE-6).
- **Alternative:** Accept any explicit agent, as locally.
- **Why:** On a server, an answer is a decision that other people see and act on. Requiring the person records the claim that a human answered, as locally: it keeps an honest agent from answering by mistake, and the local rule already pushes agents to `--as user`. It is not access control: any process with the person's token can omit `Waystone-Agent`, or pass `as: "user"` over MCP. The difference from the local code is recorded in the README. Changed in 0.2.0: the reason no longer says that every answer is attributable to a human.

### D-23 Checkout leases and who breaks them

- **Question:** Q10. What is the default maximum checkout lease, and who may break one?
- **Default:** A checkout lease (`checkout: true`) may last up to `maxCheckoutLeaseMs`: 3 days by default, configurable from 1 to 30 days. A person with `manage` on the board may break any claim or checkout. A break emits `task.broken` and readies the task (R-LEASE-6, R-LEASE-7).
- **Alternative:** 7 days, or the owner may break too.
- **Why:** Three days covers a long weekend offline without leaving a task reserved for a week. Breaking is a team-lead act, and the event records it, as the design overview's risks ask.

### D-24 Proof origin only, with `waystone-proof@1` unchanged

- **Question:** Q11. Which proof options are in the first version?
- **Default:** Option 1 only, origin. The meta `proofPolicy.origins` lists `server` (always: the server hashed an uploaded file) and optionally `client`. With `client`, a `command` item that a client says it ran is stored `verified: true` when the request names its machine in `Waystone-Machine`, and the message gets `waystone.origin=<machine>`. The person and agent come from `by`. `ci` and `runner` are reserved names for later versions (R-PROOF-5, R-PROOF-6).
- **Alternative:** A `waystone-proof@2` block with an `origin` object on each item.
- **Why:** The design overview calls option 1 the minimum. Built-in schemas are immutable (R-SCHEMA-4), and adding a field to `waystone-proof@1` would break that rule. A message label records the origin without a new block version, because every client-verified item in one write shares one origin.

### D-25 MCP agents get an actor for each session

- **Question:** Q13. Do agents whose MCP client passes no session ID get a per-session actor through the remote transport?
- **Default:** Yes. When no `as` and no `Waystone-Agent` is given, the agent is `mcp:<client name>:<first 8 characters of the Mcp-Session-Id>` (R-MCP-7). Those 8 characters are lower-case hex from at least 32 random bits, and the server never gives two sessions of one person the same default actor (the cleaned client name plus the 8) within `max(maxCheckoutLeaseMs, idempotencyRetentionMs)`, the longest time a claim or a key scope of that actor can matter, create keys excepted, which R-IDEM-7 keeps as long as the object exists (R-MCP-3). Changed after the 0.2.0 review: the 8 characters had no charset and no randomness, so an upper-case or timestamp-first session ID broke the actor grammar or gave two sessions one actor.
- **Alternative:** `mcp:<client name>`, as the local server does.
- **Why:** Over HTTP the server issues the session ID itself, so it can tell two Codex sessions apart even though Codex passes no session ID of its own. Two sessions of one client then hold separate claims, which is the point of claims. An agent that wants to finish elsewhere passes the same `as` on both sides, as the local tool description already says.

### D-26 The source card guard applies on servers

- **Question:** None in the design overview. Does the guard on source cards apply on a server, where no client runs the source tool?
- **Default:** Yes. On a server the source is the agent `source:<name>` under the authenticated person. Only the card's exact `by` actor updates it, edits, deletes or moves it, changes its caller labels or closes it; neither its person nor a manager may (R-OWN-1, R-SOURCE-4, R-MOVE-2). Resolve on a source card is refused with `source_card` for everyone (R-SOURCE-3 to R-SOURCE-6).
- **Alternative:** Drop the guard on servers, or let the person acting directly change a source card.
- **Why:** A source card mirrors state that lives in the tool. A change made in waystone would be lost or contradicted at the tool's next update, so every change goes through the tool. The token still names the person, so on a server the source identity is tied to an authenticated agent, not only to a name.

### D-27 User schemas belong to one board

- **Question:** None in the design overview.
- **Default:** Each board has its own registry of user schemas, as each local board file does (R-SCHEMA-6).
- **Alternative:** One registry for the whole server.
- **Why:** It keeps the local semantics and keeps one team's schema versions from colliding with another's. A server-wide registry can come later as a minor version.

### D-28 Moves: who, and not while claimed

- **Question:** None in the design overview. The overview asks for an explicit move that keeps history and leaves a link.
- **Default:** A move needs `write` on both boards and the author, the author's person or `manage`. A thread that holds another person's message also needs `manage` on the source board, because the move makes that message and its files readable on the target board. A claimed task cannot move (`task_claimed`). A source card moves only by its source actor (D-26), and never onto a board where its key already names a card (`409 message_exists`); afterwards a write by its key on the old board makes a new card. The old path answers `409 message_moved` with the new qualified ID in `next` (R-MOVE-2 to R-MOVE-4). Changed after the 0.2.0 review: the `manage` rule for other people's messages was added. Changed after the 0.2.0 recheck: the source-card key rule was added, and a link from elsewhere to the thread does not count as another person's message. An author's own attachments move with the thread, which grants nothing that attaching them on the target board would not (D-42).
- **Alternative:** Allow moves of claimed tasks, or redirect with HTTP 308.
- **Why:** A move under a live claim would change where the holder's operations go. A 409 with the new ID works with every HTTP client, while a cross-path redirect can drop the `Authorization` header.

### D-29 Link change notices are server inbox items

- **Question:** None in the design overview. The overview says `inbox` shows an item when a linked card changes status.
- **Default:** The server keeps at most one open notice per link, for the link's creator, replaced on each status change and closed by resolve (R-LINK-7, R-INBOX-10).
- **Alternative:** The client builds notices from the events it syncs.
- **Why:** Agents that use only the HTTP MCP endpoint have no local copy and no event history. A server-side notice gives them and the local client the same inbox.

### D-30 A batch goes on after a failed op

- **Question:** None in the design overview. The overview says a refused write stays in the outbox, marked refused.
- **Default:** Each op runs as its own atomic step and the batch continues after a failure. `stopOnError: true` stops and reports the rest as skipped (424). At most `maxBatchOps` ops, default 100 (R-BATCH-2, R-BATCH-3, R-BATCH-7).
- **Alternative:** Stop at the first failure by default, or make the batch all-or-nothing.
- **Why:** Most outbox writes are independent: a refused card must not hold back unrelated cards. A dependent op does not always fail on its own: when a proposed ID was already taken, a reply to it would land on another person's message. So an op names the ops it needs with `dependsOn`, and the server skips it when one of them failed (D-66). All-or-nothing would mean one long transaction on ordinary hosting. Changed in 0.2.0: the reason no longer says that dependent ops always fail on their own.

### D-31 Revision preconditions are body fields

- **Question:** None in the design overview. The overview mentions headers for revisions.
- **Default:** `ifRevision` in the JSON body, or a query parameter on DELETE (R-REV-2).
- **Alternative:** `If-Match` with the revision as an ETag, answered with 412.
- **Why:** It keeps the local flag's name (`--if-revision`) and the `revision_conflict` code, and works the same inside a batch op.

### D-32 MCP tools take slugs and file IDs, not paths

- **Question:** None in the design overview.
- **Default:** `repo` is the repo slug, not an absolute path. File proof and attachments name an uploaded file (`fileId`) or carry inline bytes (`contentBase64`) up to `maxInlineFileBytes`, default 1 MB (R-MCP-8).
- **Alternative:** Keep paths and fail them on a server.
- **Why:** A server cannot read the agent's disk. Inline bytes cover small reports without a second API. Larger files go through `PUT /files` on the sync API.

### D-33 MCP durations and cursors follow the wire format

- **Question:** None in the design overview.
- **Default:** `waystone_tasks` takes `leaseMs` (integer milliseconds) instead of `lease` (`30m`), and `waystone_events` takes `after` as an opaque string instead of an integer.
- **Alternative:** Keep the local argument types and convert on the server.
- **Why:** The contract has one rule for durations and cursors (R-TIME-2, R-TIME-3). Duration strings stay a convenience of the local CLI.

## Implementation-neutral points

### D-34 The contract is database-neutral

- **Question:** Q3. Which database does a server use, and must the first version support more than one?
- **Default:** The contract names no database. Each rule that depends on concurrency names the guarantee instead: the claim check and write are one serializable step (R-CLAIM-2), the idempotency check and the write are one step (R-IDEM-6), and events become visible in order (R-EVT-3). A first server may target MySQL; a second server may use Postgres or SQLite, which tests a second database too.
- **Alternative:** Write the rules against MySQL's semantics.
- **Why:** The design overview asks that no rule live only in one server's code (risk "Do not let one server become the contract"). Named guarantees are testable over HTTP with concurrent requests.

### D-35 The conformance suite is data-driven and written in Python

- **Question:** Q18. Which language is the suite written in?
- **Default:** The suite replays `spec/fixtures/` and the `Test:` lines of `spec/rules/behavior.md` over HTTP, and is written in Python, which no server and not the local client uses.
- **Alternative:** Node, the local client's language.
- **Why:** A neutral language favors no implementation, and Python has mature JSON Schema and HTTP tooling. The fixtures stay language-neutral data, so the local client's Node tests replay them too.

### D-36 The base URL is opaque

- **Question:** Q19. Does a server run inside a host application, such as a content system's REST API, or as a separate app?
- **Default:** The contract allows both. Every path is relative to a base URL from the person's config, which may carry a prefix such as `/api/waystone/v0`. No path segment carries a `/` (channels go in query strings). A server must pass the `Authorization` header through to its code.
- **Alternative:** Fix the paths at the host root.
- **Why:** A route inside a host application and a separate app both work, and the choice can follow hosting needs. Some hosts strip `Authorization` or reject an encoded `/`; the contract avoids depending on either.

### D-37 Test mode is set at start-up and fenced off

- **Question:** Q20. How does the suite get a clean database and a test clock without a test endpoint that could stay on in production?
- **Default:** Test mode comes only from server configuration read at start-up (R-TEST-1). Without it, `/test/*` is indistinguishable from an unknown path (R-TEST-2). With it, the test endpoints need a separate control token of at least 32 characters (R-TEST-3, R-TEST-10), which gets 401 everywhere else (R-TEST-11); the server uses a store with no production data and refuses production tokens (R-TEST-7); and `GET /meta` says `testMode: true`, which production clients refuse (R-TEST-8). The store itself carries a test marker: a server refuses to start in test mode on a store with data and no marker, and refuses to start without test mode on a store with the marker (R-TEST-10).
- **Alternative:** A separate test build of each server, or a database reset outside HTTP.
- **Why:** The suite must stay black-box (overview "The conformance suite"). Several independent fences make a test server left on in production fail loudly, because no client will sync with it. Configuration alone is one copied file away from a live reset endpoint on production data; the store marker is a fence that the data itself enforces, and a long control token that works nowhere else limits what a copied test config can do. Changed in 0.2.0: the store marker and the control token rules were added.

### D-38 The server's canonical name is in qualified IDs

- **Question:** None in the design overview. The overview's qualified IDs start with the server name from the person's config, which can differ between people.
- **Default:** Each server has a canonical name, published as `server.name` in `GET /meta`. Qualified IDs on the wire use it. A client SHOULD name the server the same way in its config, and otherwise maps between its alias and the canonical name (R-ID-3).
- **Alternative:** Servers accept any prefix, and only clients use qualified IDs.
- **Why:** The server must tell its own references from another server's to refuse cross-server references (R-ID-5). IDs stored on the server, such as needs, must not depend on one person's alias.

### D-39 Person handle grammar

- **Question:** Q2, in part. How does a login become a person name?
- **Default:** A person handle matches `^[a-z][a-z0-9._-]{0,63}$`. Each server maps its login names to handles.
- **Alternative:** The login name as it is.
- **Why:** The handle appears in `by` and in actor strings next to local profile names. Excluding `:` and `/` keeps `<person>/<agent>` unambiguous.

### D-40 `from` and `noSync` keep their local values

- **Question:** None in the design overview.
- **Default:** `from` is `null` and `noSync` is `true` on every message in this version (R-MSG-2).
- **Alternative:** `noSync: false` on server messages.
- **Why:** These keys are for sync with external systems such as GitHub or Slack, which this version does not have. Sync between the local copy and its server is a different thing and needs no flag.

### D-41 The server serves data; clients compose commands and briefs

- **Question:** None in the design overview.
- **Default:** The sync API serves no `brief`, and inbox items carry no `answer` command and no `age`: the local client composes them from its copies. The MCP endpoint's `waystone_brief` composes a server brief (R-INBOX-1, R-MCP-9).
- **Alternative:** The server returns ready-made commands.
- **Why:** The command depends on the client's install path, and `age` depends on when it is shown. Agents on the MCP endpoint answer through `waystone_resolve`, so they need no command text.

### D-42 Who may read a file

- **Question:** None in the design overview.
- **Default:** Each person who uploaded the file, and anyone who can read a message that references the file. Everyone else gets `404 route_not_found`, which does not show whether the file exists (R-FILE-5). A person can attach or cite only a file they may already read; any other file ID gets the same `422 proof_missing_file` as an unknown one (R-FILE-4), so attaching never grants access.
- **Alternative:** Anyone on the server.
- **Why:** Files are content-addressed and shared across boards. Without this rule, a person could read a file on a board they cannot read by guessing its hash, or learn that it exists. Without the check at attach time, a person who learned a file's ID could attach it on a board they can read and then read it through their own message.

## Source cards and the local client

### D-43 Source cards keyed by source and ref

- **Question:** None in the design overview. How does an outside tool mirror its own items into waystone and keep them current?
- **Default:** The tool writes a source card keyed by (board, source, ref) with `card --source <name> --source-ref <ref>`. The same key updates the card in place, and an identical write changes nothing. The tool closes the card with `card close`, with an optional answer or note. Nothing in waystone reads the tool's files or reconciles with it (R-SOURCE-1, R-SOURCE-2, R-SOURCE-5, R-SOURCE-7).
- **Alternative:** Code inside waystone for each tool, which reads the tool's records to decide when a card is done.
- **Why:** A key that the tool already owns makes every write idempotent, so the tool can resend its whole state at any time. With no reconciliation in waystone, waystone knows nothing of any one tool, and any tool can mirror its items with the same two flags.

### D-44 The source identity and its threat model

- **Question:** None in the design overview. Who may change a source card, and what does that rule protect?
- **Default:** `--source <name>` makes the writer the actor `source:<name>`, and only that actor updates the card, changes its caller labels or closes it. `--as`, a profile (`WAYSTONE_PROFILE`) and an MCP `as` cannot name a `source:` actor (`invalid_profile`). Resolve refuses a source card (`source_card`) (R-SOURCE-3, R-SOURCE-4, R-SOURCE-6).
- **Alternative:** Any actor may change a source card, or the tool signs its writes with a secret.
- **Why:** Every local process runs as one user, so no local rule is access control. The identity stops accidental and casual changes: an agent that runs `resolve`, `label` or a plain card write cannot touch a source card. It also makes impersonation explicit: the writer must pass `--source <name>`, and the event log records the actor `source:<name>`. It does not stop a process that passes `--source` on purpose. A secret would not stop it either, because the secret sits on the same disk. On a server, the source is an agent under the person's token (D-26).

### D-45 Read-only mode

- **Question:** None in the design overview. How does a process that must only read, such as an agent in a sandbox, stay out of the store?
- **Default:** `WAYSTONE_READONLY`, set to any non-empty value other than `0`, makes every write verb and every MCP write tool fail with `read_only`. Reads work. No agent marker turns the mode on (R-LOCAL-C1).
- **Alternative:** Refuse writes when an environment variable of one particular workflow is set.
- **Why:** One generic switch works for any tool that starts a read-only agent, and the agent gets a clear code instead of a silent no-op. A switch tied to one workflow would make waystone know about that workflow.

### D-46 The default home is `~/.waystone`

- **Question:** None in the design overview. Where does the local client keep its data?
- **Default:** `WAYSTONE_HOME` when it is set, else `~/.waystone` (R-LOCAL-C2).
- **Alternative:** A directory that another tool's variable names, or the platform's data directory.
- **Why:** A dot directory named after the tool is easy to find and back up, and it depends on no other tool. `WAYSTONE_HOME` covers tests and custom places.

### D-47 The repo slug order

- **Question:** None in the design overview. How does the client name the repo that a command is about?
- **Default:** `WAYSTONE_REPO`, then the git main worktree, then the alias map `<home>/repos.json`, then the directory name (R-LOCAL-C3).
- **Alternative:** Also read a record that another tool writes for each of its jobs.
- **Why:** Every linked worktree of one repo gets the same slug from the main worktree, and the alias map fixes a directory name that differs from the name people use. Reading another tool's records would tie waystone to that tool. A tool that knows the slug sets `WAYSTONE_REPO`.

### D-48 Watchers have two action types, `herdr` and `exec`

- **Question:** None in the design overview. What may a watcher do when an event matches?
- **Default:** `herdr` sends one templated line to a herdr pane. `exec` runs a fixed argv with no shell and passes the event as JSON on stdin. `exec` is how a watcher starts another tool's workflow (R-LOCAL-C4).
- **Alternative:** One action type for each tool that a watcher starts.
- **Why:** `exec` starts any tool's workflow under one set of safety rules: no shell, no template in the argv, an allowlisted environment, and message text only on stdin. A type for each tool would grow with every integration and tie waystone to each one.

### D-49 The integration surface has its own version

- **Question:** None in the design overview. How does a tool that builds on the local CLI know which features it can use?
- **Default:** `waystone version --json` returns `cli`, `store` (the store's `user_version`), `contract` (this contract's `VERSION`) and `integration`. `integration` is a semver, starting at 1.0.0, for the surface that other tools build on: source cards, `card close`, read-only mode, idempotency keys, `--json` output, the `wait` and `events` cursors, `tasks` claim and complete, `inbox --json`, `brief --json` and exec watchers. A minor version only adds to it; only a major version breaks it. `waystone --version` prints the CLI version. A server never sees the integration version.
- **Alternative:** Tools check the CLI version or the contract version.
- **Why:** The CLI version changes for fixes that no tool sees, and the contract version describes the server wire, not the local CLI. A separate version gives a tool one number to check for what it uses.

## Defaults added in 0.2.0

### D-50 0.1.0 is a withdrawn draft

- **Question:** None in the design overview. The 0.1.0 draft was public before its review. Its fixes tighten rules that a 0.1.0 client could rely on, which R-VER-10 does not allow in a minor.
- **Default:** 0.1.0 is withdrawn: a draft with no implementation, which a server must not list in its range. 0.2.0 is the first version a server implements, and R-VER-10 binds strictly from 0.2.0 on: a minor only adds (R-VER-10).
- **Alternative:** Call the fixes a major bump to 1.0.0, or keep 0.1.0 listable and accept the tightening as an exception.
- **Why:** No server or client implemented 0.1.0, so withdrawing it strands nobody. A 1.0.0 would promise a stability the contract has not earned yet, and an exception would make R-VER-10 mean less from its first use.

### D-51 Closed record shapes bind the server; clients drop unknown keys

- **Question:** None in the design overview. The message, the claim, the task view and the built-in blocks set `additionalProperties: false`. May a minor add a key to them, and what does an older client do with it?
- **Default:** "Closed" binds the server: it sends no key beyond its own version's schema. A client drops the keys it does not know from a record before it validates it, so a newer minor's added keys never fail an older client. The message is the one exception: it gains no key before a major (R-VER-12, R-VER-7).
- **Alternative:** The server shapes each response to the version in the request's `Waystone-Contract`.
- **Why:** It keeps the schemas strict for the server, which the suite tests, and lets a minor add fields to the task view and the claim without a major. Shaping each response per version would give every server more work and need its own tests. A client that validated against its own closed schema without dropping keys would refuse every addition.

### D-52 A field a client depends on comes with a capability

- **Question:** None in the design overview. A server ignores unknown request fields (R-VER-6). How does a newer-minor client know that a server honors a field it depends on?
- **Default:** A minor that adds such a field, parameter or endpoint adds a capability name. A server that implements it lists the name in `GET /meta`, and a client does not send the addition to a server that does not list it (R-VER-13, R-VER-C8). The 0.2.0 baseline needs no name: every 0.2.0 server lists them all.
- **Alternative:** The server echoes the fields it honored in each response.
- **Why:** The client already reads meta for the handshake, so one list costs nothing per request. An echo would change every response shape and still tell the client only after the write.

### D-53 Upload results are per person

- **Question:** None in the design overview. Files are stored once by hash. What does an upload of bytes the server already holds report?
- **Default:** The whole answer is per person. `created` is `true` (201) the first time this person uploads the bytes and `false` (200) only when this person uploaded them before; `createdAt`, `name` and `type` are this person's first upload's. An attachment with no name or type takes this person's own, else `file` and `application/octet-stream`. The upload makes the person an uploader, which lets them read and attach the file (R-FILE-3, R-FILE-4, R-FILE-5). Changed after the 0.2.0 review: only `created` was per person.
- **Alternative:** Report `created: false` whenever the server holds the bytes, as a single-user store does.
- **Why:** A server-wide `created: false` tells anyone who can guess a document's bytes that another person uploaded it, the classic deduplication side channel. A per-person answer shows only what the person already knows.

### D-54 The suite fences test mode by comparison, and proves its own concurrency

- **Question:** Q20, in part. How does the suite check the production fence on test mode and the race rules without a production token or a view inside the server?
- **Default:** A second start without test mode, on its own store with no test marker (R-TEST-10), takes one configured probe person. The suite compares each `/test/*` request with the same request to an unknown path, with no token, the control token and the probe token: the status, the error `reason` and the range header must be equal, each 401 must carry a `Bearer` challenge and a 404 none, while messages and per-request headers may differ (R-TEST-2). Before each group of race tests, two probes run: 16 `POST /test/hold` requests, which go through the write path and, while they wait, hold no store connection or transaction of their own, must all finish within 3 s of a 2-second hold; and 15 long-polls must all wake within 1 s of one write. A server must serve 16 write requests at once in conformance runs (R-TEST-9). Changed after the 0.2.0 review: only the long-poll probe existed, which a server with a separate long-poll pool passes with two write workers. Changed after the 0.2.0 recheck: the 404s of a pair could both carry the challenge, and a hold also held a store connection, which a server with fewer than 16 write connections could not pass.
- **Alternative:** Check `/test/*` routes before authentication so that every answer is 404; trust each server's own report of its worker count.
- **Why:** The comparison works under the error precedence as written, so no server needs a special route order. It compares what a client acts on, not wording or per-request headers, so a correct server that names the path in a message or adds a request ID still passes. Changed after the 0.2.0 review: the comparison was byte-equal. Sixteen concurrent requests is the size of the race tests; with fewer workers, the races would overlap by chance only, and a racy server could pass. A server that serializes writes behind one lock still passes, as long as it accepts and holds the requests.

### D-55 Each write's idempotency target

- **Question:** None in the design overview. The key scope of a non-create write includes its target, but some writes have no obvious one.
- **Default:** The table in R-IDEM-3: a message write targets the message, a task operation the task, claim-ready its `channel`, schema create `name@version`, link add the source message, link remove and link notice resolve the link, and card close its (`source`, `sourceRef`) pair. `PUT /files` and `POST /batch` take no key: an upload is idempotent by its hash, and each batch op has its own key.
- **Alternative:** A key scope with no target, so one key covers one write of each operation per board.
- **Why:** Two servers that chose targets differently would replay one request and run the other. A target that names what the write changes keeps a reused key from replaying an unrelated write, such as a claim-ready on another channel.

### D-56 Requests with one key wait for each other

- **Question:** None in the design overview. What do concurrent requests with one key get when the operation can fail, such as a claim that loses a race?
- **Default:** They are serialized. A later request waits for the first, at most 10 seconds, then replays its success, or runs again after its failure; after 10 seconds it gets `503 unavailable` with `Retry-After`. A pending key is released only when its request ended without committing, never because the client's connection closed, and a write that has not committed within 30 seconds is rolled back (R-IDEM-6, D-71). Changed after the 0.2.0 review: the wait had no bound.
- **Alternative:** A later request that arrives while the first runs gets a `409` that says the key is in use.
- **Why:** A client that retries after a timeout must get the first request's result, not an error that it has to retry again. A failed first request recorded nothing (R-IDEM-5), so running the next one again is what a retry means.

### D-57 A claim's idempotency record drops its token when the claim ends

- **Question:** None in the design overview. A claim replay returns the stored response, which holds the token, but a server should store only a hash of a token (R-CLAIM-4).
- **Default:** The idempotency record of a claim may keep the raw token while the claim lasts, protected like a bearer token at rest. When the claim ends, the server drops it, and a replay returns `token: null` (R-IDEM-9).
- **Alternative:** Keep the token for the whole retention time, or never replay the token.
- **Why:** A lost claim response must not lose the token while the claim is live; that is why claims take keys (D-12). After the claim ends, the token opens nothing, so keeping it is only a risk.

### D-58 A plain claim uses the task's lease; a checkout lease stays with its claim

- **Question:** None in the design overview. What lease does a claim without `leaseMs` get after an earlier claim set one, including a multi-day checkout?
- **Default:** The task's stored `leaseMs` (30 minutes until a plain claim or a plain renew sets another), clamped to the new claim's own bound. A checkout's lease is not stored on the task; a checkout without `leaseMs` gets `maxCheckoutLeaseMs`; a renew uses the lease of the claim it renews; and the task view always shows the stored task lease (R-LEASE-4). Changed after the 0.2.0 review: the renew with `leaseMs`, the task view and the checkout default were open.
- **Alternative:** Every claim without `leaseMs` gets the 30-minute default.
- **Why:** It keeps the local behavior, where a task remembers the lease its work needs, and it stops a checkout of several days from becoming the lease of the next ordinary claim.

### D-59 The expired holder is the actor of an expiry

- **Question:** None in the design overview. Every event has an actor, but an expiry is recorded by whichever request comes next, maybe another person's read.
- **Default:** `task.expired` and its `task.ready` carry the expired holder as `actor`, the same value as `payload.by` (R-LEASE-2).
- **Alternative:** The actor whose request recorded the expiry, or a reserved system actor.
- **Why:** Feeds and watchers filter on `actor`, and the holder is the one the expiry is about. Attributing it to a stranger's post or a reader's long-poll would make the stranger look as if they released the task. A system actor would need a name outside the actor grammar.

### D-60 An MCP session belongs to one person

- **Question:** None in the design overview. MCP sessions are looked up by ID. What stops another person from using one?
- **Default:** A session belongs to the person whose token initialized it. Another person's token with that session ID gets `404`, as an unknown session does (R-MCP-3). The agent suffix stays the first 8 characters of the session ID (D-25).
- **Alternative:** Also derive the agent suffix from a keyed hash of the session ID, so that the published suffix reveals nothing.
- **Why:** Binding is what MCP's own security guidance asks for, and it closes the hole: without it, a person could act through another person's session. With it, the published suffix gives nothing away. Another person who sends `as` with that suffix acts as an agent of their own person, and the held-claim record is kept per actor, person included. A keyed hash would add a server secret and change the actor format for no further gain.

### D-61 Who may remove a link

- **Question:** None in the design overview. Edit and delete need ownership (R-OWN-1). Does removing a link?
- **Default:** The link's creator, the creator's person acting directly, or a person with `manage` on the source board. Anyone else, the source message's author included, gets `403 message_not_owned` (R-LINK-8). Changed after the 0.2.0 review: the source message's author could remove another person's link, which links per person (D-65) made wrong.
- **Alternative:** Anyone with `write` on the board, as for labels.
- **Why:** A link drives notices and shows a dependency that a team relies on. Letting any writer remove another person's link would silently stop that person's notices.

### D-62 The range rules and the deprecation window

- **Question:** None in the design overview. The design overview asks for a deprecation window before the minimum rises. How long, and what must the published range say during it?
- **Default:** At least `minDeprecationWindowMs`, 30 days by default, with `nextMinimum` and `minimumRisesAt` published and every version below the next minimum warned. `deprecatedBelow` needs `deprecatedSince`, `nextMinimum` and `minimumRisesAt`, and `nextMinimum` is at most `deprecatedBelow`. `deprecatedBelow` and `nextMinimum` may be above `current`, because they announce a minimum that a later server release will set (R-VER-14).
- **Alternative:** Leave the window to each operator, or require `deprecatedBelow` to be at most `current`.
- **Why:** A server update must not strand clients without warning; a month covers a release cycle for most teams. A server can only warn about a version it has not yet released if the announced versions may be above `current`, and the shape rules let the suite check what it can see through `/test/reset`.

### D-63 Events are kept at least 30 days by default, and an older cursor expires

- **Question:** None in the design overview. A server prunes its event log at some point. What does a client that pulls from a pruned position get?
- **Default:** `limits.eventRetentionMs` in meta, at least 7 days and 30 days by default. A pull gets `410 cursor_expired` when the first event after its position is older than that, and the client reads its boards again (R-EVT-13, R-SYNC-C1). A server that prunes deletes only a prefix of positions, keeps a watermark, the highest deleted position, and answers 410 below it; a test-mode `POST /test/prune` lets the suite make it prune (R-TEST-12). Changed after the 0.2.0 review: the age was the age of the event at the position, which could expire a cursor the server had just issued.
- **Alternative:** Keep every event forever, or answer a pruned cursor with `400 usage` like a forged one.
- **Why:** One log for the whole server grows without bound. A distinct code lets a client tell "read everything again" from "you sent garbage". Basing expiry on the age of the first event the client would miss makes the answer the same on every server, whether or not it has pruned yet, so the suite can test it. A position with nothing after it never expires, so an idle client that missed nothing keeps its place.

### D-64 A person value matches all of that person's actors

- **Question:** None in the design overview. Filters and assignments take a person or an actor. Does `from=alice` match a task owned by `alice/claude:a`?
- **Default:** A person value matches the person and every actor of that person; an actor value matches exactly (R-AUTH-7).
- **Alternative:** Plain string equality everywhere.
- **Why:** It is the rule that `for` already follows at claim time (D-17), and it is what a person means by "my tasks". Equality would make `from=alice` miss every task an agent of alice made.

### D-65 Each person has their own link for a pair

- **Question:** None in the design overview. Two people link the same pair of messages. Is that one link or two?
- **Default:** Two. A repeat by the same person replays that person's link; another person gets a new link, with its own notices (R-LINK-1).
- **Alternative:** One link per pair, with a list of followers for notices.
- **Why:** Notices go to the link's creator (D-29). With one shared link, the second person would get the first person's link as a replay and never a notice. Separate links need no follower list and keep removal rights simple (D-61).

### D-66 Batch ops name the ops they depend on

- **Question:** None in the design overview. A batch goes on after a failed op (D-30). How does an op that needs an earlier op's result avoid running against the wrong target?
- **Default:** An op may carry `dependsOn`, the indexes of earlier ops in the batch. When one of them failed or was skipped, the server skips the op with status 424 and `dependency_failed`, a code of its own so that a client does not read it as a malformed op (R-BATCH-9). The client also holds queued ops that reference a proposed ID that was taken (R-SYNC-C6).
- **Alternative:** Stop the whole batch at the first failure, or refer to an earlier op by its idempotency key instead of an ID.
- **Why:** Proposed IDs (D-13) let offline replies point at an offline card, but an ID can be taken by the time the outbox drains. `dependsOn` keeps independent ops going and stops only the ones that would act on someone else's message. It needs no change to IDs or keys.

### D-67 MCP sessions outlive a plain claim, and agents keep their tokens

- **Question:** None in the design overview. A claim made in an MCP session is held by that session's actor. What happens when the session expires before the work ends?
- **Default:** An idle session stays valid for `limits.mcpSessionIdleMs`, published in meta and at least `maxLeaseMs` (24 hours), measured on the server clock (the test clock in test mode), and gets 404 after it. The `waystone_tasks` description tells agents to keep `epoch` and `token` and pass them, and that a new session continues a claim only with those or with the same `as` (R-MCP-13).
- **Alternative:** Sessions that last as long as the longest checkout lease, or a held-claim record per person instead of per actor.
- **Why:** A session that ends mid-claim leaves the task reserved by an actor nobody can name, until the lease lapses. A day covers every plain lease, and a session row costs a server little. Checkouts last days, and their holders are expected to keep the token. A record per person would let any of a person's agents finish another's claim, which the actor separation exists to prevent (D-15).

### D-68 A link notice is personal

- **Question:** None in the design overview. Who may close a link notice: the person it is for, or also anyone with `resolve` on the board, and may an agent?
- **Default:** Only the person it is for, acting directly. An agent gets `as_required`, and anyone else gets `forbidden`, even with `resolve` (R-INBOX-10).
- **Alternative:** Apply R-INBOX-7 as for cards, so team leads with `resolve` close notices too.
- **Why:** A notice tells one person that something they linked changed; it asks the team nothing. Letting a lead close it would hide it from the one person it is for. The agent rule matches every other resolve (D-22).

### D-69 Characters, JSON text, integers and patterns mean one thing in every language

- **Question:** None in the design overview. The local client's limits, cuts, block summaries and schema checks used JavaScript's own meanings, which PHP, Rust and other languages do not share.
- **Default:** A character is one Unicode code point; limits count code points and cuts keep whole ones. A block summary's JSON is what ECMA-262 `JSON.stringify` writes for the parsed data: compact, array-index keys first and then the order sent, only the escapes JSON requires, and numbers as ECMA-262 writes them. An `integer` is a number whose value is an integer, as JSON Schema 2020-12 says. A `pattern` is an I-Regexp (RFC 9485) with optional `^` and `$` anchors that apply to the whole pattern, matching on code points, and every server refuses any other pattern at create (R-MSG-4, R-MSG-5, R-SCHEMA-1, R-SCHEMA-7).
- **Alternative:** UTF-16 units as JavaScript counts them; "integer" as a number written without a fraction; ECMA-262 patterns, with each server refusing what it cannot run.
- **Why:** Code points are what PHP's `mb_strlen` and Rust's `chars()` count, and they never split a character. JavaScript cannot tell `1.0` from `1` after parsing, so an integer rule based on how the number was written could not be met by a JavaScript server; for the same reason the summary follows the JavaScript form of the parsed data, which other languages can produce, rather than the text the client sent. A pattern subset that every engine evaluates alike means a schema exists on every server or on none, and the anchors keep the common `^...$` form working the same everywhere.

### D-70 Request bodies are I-JSON

- **Question:** None in the design overview. JSON parsers differ on lone surrogates, duplicate keys and large numbers: PHP and Rust refuse an escaped lone surrogate that JavaScript and Python accept, and JavaScript rounds `12345678901234567890` where Python keeps it.
- **Default:** Every JSON request body is I-JSON (RFC 7493) as waystone reads it: no lone surrogate, and every number finite. Every number is read as the nearest IEEE double, whatever its literal form, so only a number such as `1e400` is refused; anything else that breaks the rule is `400 usage` (on MCP, HTTP 400 and `-32700`, wherever the bad value sits). A duplicate key takes its last value, at its first position. A server reads the body into a generic JSON value first (in Rust, `serde_json::Value` with `preserve_order`, then `from_value`). Numbers are stored as doubles and written back as ECMA-262 writes them (R-MSG-14). Changed after the 0.2.0 delta review: duplicate keys were refused, and the number cap covered every number. Changed after the 0.2.0 recheck: on MCP, broken tool arguments got an `isError` result, which only a hand-written parser can tell from a broken envelope in PHP or Rust; and integer literals beyond 2^53 - 1 were refused, which not every standard parser lets a server detect (PHP `json_decode` reads them as the same double as a fraction), and which refused the server's own output when a JavaScript client sent it back.
- **Alternative:** Accept whatever each parser accepts; refuse duplicate keys; cap integer literals; or keep numbers as the text the client sent.
- **Why:** These are the cases the standard parsers of JavaScript, PHP, Python and Rust can each detect from the parsed value or already agree on, so one request gets one answer on every server with no hand-written parser. Converting an exact integer (PHP `int`, Python `int`, Rust `u64`) to a double gives the same correctly rounded result as parsing the text, so every server reads one number the same way. All of them read a duplicate key as its last value once the body is a generic value, so defining that costs nothing, while refusing it would need a custom parser in each language. Keeping numbers as text, or capping integer literals, would need one too, and a JavaScript server must be able to conform.

### D-71 A write that does not commit within 30 seconds is rolled back

- **Question:** None in the design overview. A pending idempotency key is released only when its request ends without committing (R-IDEM-6). What happens to a request that hangs, neither committing nor ending?
- **Default:** A write request that has not committed within 30 seconds after the server starts to run it is rolled back, which releases its key; the next request with the key then runs (R-IDEM-6).
- **Alternative:** No limit, so a retry gets `503 unavailable` for as long as the request hangs; or release the key after a time without rolling back.
- **Why:** A stuck promise or a lock wait would otherwise block a key, and every retry with it, until the server restarts. Releasing the key without a rollback would let the hung request commit later, after a retry ran, and apply the write twice. Thirty seconds is three times the 10-second wait of a later request, far above any write the contract asks for, and counted after the body is read, so a slow upload does not count.

## Defaults added in 0.3.0

D-72 to D-89 are for shared tasks, D-90 to D-104 for the web UI and the local profile, and D-105 to D-119 for routing. A number that a range does not use stays unused.

### D-72 Shared tasks are in 0.3.0, behind a capability that every 0.3.0 server lists

- **Question:** Overview Q22 and the 0.2.0 review: are shared tasks specified now, or left for a later version?
- **Default:** Now. The fields and endpoints sit behind the capability `shared-tasks`. A server that claims 0.3.0 or later lists it and implements every R-SHARE rule (R-SHARE-1). A client sends none of them to a server that does not list it, whatever version the server reports (R-VER-C8). No server and no client implements them yet, so their fixtures are written by hand (README, "Contract ahead of the client").
- **Alternative:** Leave shared tasks out until a client needs them, or make the capability optional for 0.3.0 servers.
- **Why:** The task model is easiest to extend before servers exist, and a capability lets a 0.2.0 server stay correct: it would ignore `participation` and make a single task, which is the wrong 2xx that R-VER-13 guards against. Making it mandatory for 0.3.0 keeps one meaning for "a 0.3.0 server", so a client checks one name instead of a matrix of optional features.

### D-73 A claim on a shared task joins it; a join on a single task is refused

- **Question:** What does `claim` do on a shared task, and what does `join` do on a single task?
- **Default:** A claim on a shared task is a join: it adds a participation and returns the claim result for it, with a token. A join on a single task gets `409 task_not_shared`. Every refusal of an existing endpoint on a shared task uses a code of 0.2.0: a claim on a task that takes no join gets `task_claimed`, a block gets `task_state`. The two new codes, `task_full` and `task_not_shared`, come only from the new endpoints (R-SHARE-4).
- **Alternative:** Refuse a claim on a shared task, or let a join on a single task claim it.
- **Why:** A 0.2.0 client that meets a shared task made by a newer client can still take part with the calls it knows, and its later renew, complete and release act on its participation. A join on a single task would take the whole task from a caller that asked to share it, so it is refused. R-VER-10 lets a new code apply only to a new field, parameter or endpoint, so the old endpoints keep their old codes.

### D-74 The participation fields are fixed at create, with small bounds

- **Question:** Overview Q23: may the owner change `max` after the create? And the edges of `quorum:n`: its grammar, its bounds, its relation to `max`, and its error code.
- **Default:** `participation`, `max`, `completion` and `blind` are fixed at create. `max` is 1 to 100, or absent for no limit. `completion` is `any`, `all`, `owner` or `quorum:<n>` with `n` from 1 to 100, written without leading zeros. On a shared create, each bad value gets `400 usage`; there is no new code. Without `participation: shared`, the server ignores `max`, `completion` and `blind`, as a 0.2.0 server ignores fields it does not know, so no request that a 0.2.0 server accepted is refused (R-VER-10). `n` above `max` is accepted: `max` counts active participations, and a finished one frees its place, so the quorum can still be reached (R-SHARE-2).
- **Alternative:** An owner operation that changes `max`; a separate integer field for the quorum; refusing `n` above `max`.
- **Why:** A change of `max` while participants work would need rules for who is dropped and how the state moves, for little gain: the owner can cancel and create again. Small bounds keep every number inside the range that every JSON parser reads exactly. The grammar is one anchored pattern of ASCII literals. Like every `pattern` in the contract's own schemas, its `$` matches only at the very end of the value, never before a final newline (README, "Conventions"), so `all\n` gets `400 usage` on every server, whatever its regex engine.

### D-75 Leaves, lapses and breaks are not results

- **Question:** Overview Q24: under `all`, does a participant who left count? And how does a lapse count under `all` and `quorum`?
- **Default:** Only a result counts. A leave, a lapse or a break ends a participation without a result, and no completion rule counts it. Under `all`, the task finishes when the round has a result and no active participation remains; it is `completed` if any result completed, else `failed` with the last failure's reason. A participant who left before the first result never counts; one who leaves after it no longer holds the task open. On a blind task that fails this way, the reason is the fixed text `every result failed`, so the task's `reason` does not show a hidden result. Under `any` and `quorum`, a failed result never fails the task; only the owner ends it, with finish or cancel. That holds even when no further result can come, for example a `quorum:2` task whose `for` names one actor: the owner must finish it (R-SHARE-7).
- **Alternative:** Count a leave or a lapse as a failed result; under `all`, wait for every participant that ever joined.
- **Why:** A lapse says nothing about the work, so counting it as a failure would let one crashed agent fail a task that others completed. Waiting for everyone who ever joined could block the task forever on an agent that will never come back.

### D-76 Claim-ready skips shared tasks, and `ready` means "takes joins"

- **Question:** Does `claim-ready` join shared tasks? Does `state=ready` list a shared task that already has participants?
- **Default:** `claim-ready` never selects a shared task. A shared task in an open state is `ready` while it takes joins, with or without participants, and `claimed` when it has participants and takes none: `max` are active, or `all` has its first result. So `state=ready` lists it while a join can succeed (R-SHARE-5).
- **Alternative:** Let `claim-ready` join shared tasks; or make a shared task `claimed` as soon as anyone joins.
- **Why:** An agent loop that calls `claim-ready` again after each task would join the same shared task over and over, because it stays ready after the join. A client joins a shared task on purpose, by its ID. Keeping `ready` true while joins succeed gives the list filter one meaning for both kinds of task, and keeps the state inside the 0.2.0 enum.

### D-77 The operations table for a shared task

- **Question:** What does each task operation do on a shared task, from each state?
- **Default:** The table of R-SHARE-13. Holder operations act on the caller's participation; release is the leave; complete and fail record a result; block is refused with `task_state`, so a shared task is never blocked; break names one participation by `epoch`; needs is refused while a participation is active; reopen starts a new round; cancel and finish stop every participation.
- **Alternative:** A separate set of endpoints for shared tasks; or allowing block, which would park every participant at once.
- **Why:** Reusing the operations keeps one vocabulary, and a 0.2.0 client's calls keep a sensible meaning. Blocking a task that several agents work on would need a rule for each of them; a participant that is stuck leaves or fails instead. Changing needs under a participant would move a task that someone is working on back to `waiting`.

### D-78 The owner finishes a shared task with `finish`

- **Question:** How does an `owner` task complete, and how does an owner fail a shared task?
- **Default:** A new owner operation, `POST .../tasks/{id}/finish` with `outcome` `completed` or `failed`. It works under every completion rule. `completed` needs a completed result in the round and takes the latest one as the task's `result`; `failed` needs a `reason` (R-SHARE-8).
- **Alternative:** Let the owner call `complete`, which is a holder operation with proof; or allow `finish` only under `owner`.
- **Why:** `complete` needs a claim and proof that the owner does not have; the proof is in the participants' results. Allowing `finish` under every rule lets an owner stop a `quorum` task that has enough, or fail an `any` task that nobody can finish, without cancelling it.

### D-79 A stop notice is an event, and no inbox item

- **Question:** When a shared task finishes while participants still work, how are they told?
- **Default:** One `task.stopped` event for each active participation, after the event that finished the task, and `task_finished` on its next holder operation (R-SHARE-9). The inbox gets no item.
- **Alternative:** An inbox item of a new type for each stopped participant.
- **Why:** The inbox item `type` is an enum in a response, so a minor cannot add a value to it (R-VER-10). An agent learns of the stop from the event or from its next call. An inbox item for stops can come with a major.

### D-80 State changes of a shared task ride on 0.2.0 event types

- **Question:** Which events does a shared task emit, given that a 0.2.0 client ignores new event types?
- **Default:** Four new types carry what only a 0.3.0 client mirrors: `task.joined`, `task.left`, `task.result` and `task.stopped`. Every change of the `board.task` label is carried by a 0.2.0 type whose `message` shows the new label: `labels.changed` when the task stops taking joins, `task.ready` when it takes them again, and `task.completed`, `task.failed` or `task.canceled` when it finishes (R-SHARE-10).
- **Alternative:** `task.claimed` for every join, or only new types.
- **Why:** R-VER-10 forbids a new event type for a change to a record that a client mirrors unless an old type also carries it. A 0.2.0 client mirrors the message and its label, so each label change needs an old type; it does not mirror the new keys of the task view, so their changes may use new types. `task.claimed` would tell a 0.2.0 client that the task has one holder, which is not true; `labels.changed` says only what changed.

### D-81 Each participation lapses on its own, recorded once

- **Question:** How is the lapse of one participant recorded?
- **Default:** As R-LEASE-2 does for a claim, for each participation: the next write to the board records `task.expired` with that participation's `{by, epoch}` and the participant as actor, exactly once, then the events that the lapse causes, such as `task.ready` or the completion under `all`, with the same actor (R-SHARE-11).
- **Alternative:** One expiry event for all lapsed participations of a task.
- **Why:** The epoch names the participation, so the 0.2.0 condition for recording it once ("the epoch is still current and the lease still lapsed") becomes "the participation is still active and its lease still lapsed". One event for each keeps the 0.2.0 payload and actor rule.

### D-82 Idempotency targets and the held-claim record for participations

- **Question:** What is the idempotency target of join, leave and each participant's result, and how does the held-claim record work for a participant?
- **Default:** The task ID, as for every task operation, in the actor's own scope. An actor holds at most one active participation in a task, so a key names one join, one leave or one result. The held-claim record is kept per actor and task and names the actor's latest participation; it ends at that participation's leave or result and, for everyone, when the task finishes; not at a lapse or a break (R-SHARE-14).
- **Alternative:** Target the participation's epoch.
- **Why:** The epoch is not known before the join, and a retry of a lost join must replay, not join again. Ending the record at a lapse would differ from 0.2.0, where a holder learns of the lapse from `claim_lost`.

### D-83 Blind hides results on every read surface, and is never lifted in 0.3.0

- **Question:** Overview Q22: is `blind` in the first version, who sees a blind result, and when, if ever, is it shown to everyone?
- **Default:** Yes. A blind result is shown only to the owner's person and the author's person. Everyone else gets it hidden on each read surface that R-SHARE-15 names: the task view, thread reads and channel counts, a read of the reply, events on the reply, link targets and `GET /refs`, the `task.result` payload, files that only hidden replies reference, search, and task history. Blind is not lifted when the task finishes.
- **Alternative:** Lift blind when the task finishes; or show results to holders of `manage`.
- **Why:** Lifting it would change what a reader may see without any event for that change, so a client's copy would keep the stub; a reveal needs its own event and comes with a later version. A manager may also be a participant, so `manage` cannot see blind results without breaking the point of blind. The owner can post a summary.

### D-90 Search matches exactly by default, and widens only when asked

- **Question:** The 0.2.0 deep review: what does search guarantee on every database, which fields does it search, and may a server do better?
- **Default:** `GET /search` searches message `text` only, roots and replies, with the comparison of the 0.2.0 `text` filter: simple case folding from Unicode 15.1 plus U+0130 to `i`, then a code-point substring (R-MSG-10). Without `wide`, the hits are exactly that set, so every server returns the same list for the same data. With `wide=true` a server may add hits by its own matching (full case folding, stemming, more fields) or ignore the flag. Hits are newest first by insertion order, in pages with an opaque token, and leave out deleted messages, unreadable boards and hidden blind results (R-SEARCH-1 to R-SEARCH-3).
  The match applies no Unicode normalization: a message typed in NFD (as some keyboards send it) does not match an NFC query for the same word on any server, so a UI normalizes the query to the form its users type, or asks for `wide=true`.
- **Alternative:** Let every server widen the default match, and test only that the guaranteed hits are among the results.
- **Why:** The folding table already exists and is testable on SQLite, Postgres and MySQL; a fixture can compare an exact list but cannot compare "at least these". A client that wants better recall asks for it, and gets a correct answer from a server that ignores the flag.

### D-91 Task history comes from the event log, bounded by its retention

- **Question:** The 0.2.0 deep review: where does task history come from, and how far back does it reach?
- **Default:** From the event log: the history of a task is the events of its thread, as `GET /events?ids=<task>` returns them, oldest first. It reaches back as far as the server keeps events, at least `eventRetentionMs` (7 days at the minimum, 30 by default). When the server has deleted any of the task's events, the history starts at the oldest event that remains and says `truncated: true`, instead of `410` (R-VIEW-2).
- **Alternative:** Keep a separate history table for each task, without a time bound.
- **Why:** The log already holds every change in order, with the actor, so a second store would duplicate it and could disagree with it. A server that wants longer history keeps events longer. `truncated` tells the UI to say "history before this point is gone" instead of failing.

### D-92 The local profile is loopback only, and its access token is opt-in

- **Question:** Overview Q27, for the local machine: how does the browser reach the local store safely without a login?
- **Default:** The threat model: the boundary is the local store's file permissions, which let only the person's OS user read or write it. The web UI MUST NOT widen that boundary to a browser page on another origin. So `waystone ui` listens on `127.0.0.1` or `::1` only, never on port 80, and checks `Host` on every path, the UI's files included; every write needs the profile's own `Origin`, which is `http://` plus the request's checked `Host`; and no response carries a CORS header, so a page on another origin can neither read nor write the store. By default there is no access token: another OS user on the machine, or a local process that can reach loopback but cannot read the store's files (such as a sandboxed agent), can read and write the board through the profile. `waystone ui --require-token` closes that: every API request, reads included, then needs an access token that is new at each start, delivered once in the fragment of the URL that `waystone ui` prints or opens through a launch file readable only by the person's OS user; no response, page or command line carries it (R-UI-C1 to R-UI-C3). `vectors/local-access.json` gives the access decisions with `--require-token`.
- **Alternative:** A token on every start, always (0.3.0, and 0.4.0 before this amendment); a token kept across starts and in the browser's storage; or a bearer token with a login.
- **Why:** The person runs the web UI as an always-on local service and opens it by its plain address. A token that changes at each start and lives in page memory breaks reloads, bookmarks and new tabs, and a token kept in storage adds a secret to protect for little gain on a one-person machine, where no other OS user exists and a process that runs as the person can read the store anyway. The `Host` check stops DNS rebinding, the `Origin` check stops a page on another origin from writing even if it guessed a request shape, and without CORS such a page cannot read a response. `--require-token` keeps the full guard for a machine that other OS users share, or where sandboxed agents must not write.

### D-93 On the local profile the person is `user` and the server name is `local`

- **Question:** The 0.2.0 deep review: how do the local store's plain IDs and profile names map onto qualified IDs (R-ID-3) and actors (R-AUTH-4)?
- **Default:** The local profile reports `server.name: "local"` and qualifies every ID as `local:<board>:<id>`. It answers for one person, `user`: the local profile `user` is the actor `user`, and any other local profile `p` is the actor `user/p` (R-UI-C4, R-UI-C5).
  The UI acts as `user` or `user/<profile>`, and gets no power that the CLI lacks for that actor: release and complete use that actor's held-claim record, as `waystone tasks release` and `waystone tasks complete` do (`client/lib/tasks.mjs` `guard`, the `HOLDER` branch), so `user` cannot release or complete a claim that another actor holds. For the same reason a `Waystone-Agent` of `source:<name>` gets `invalid_profile`: locally only `--source` acts as a source (R-SOURCE-3).
- **Alternative:** Plain IDs and the bare profile names, as the local store writes them.
- **Why:** The UI then reads the local profile with the same code as a server, and the record schemas still validate: a bare profile such as `claude:1a2b3c4d` is not a valid actor, because the person part has no `:`.

### D-94 The local profile keeps the handshake, has no test mode, and serves a named subset

- **Question:** The 0.2.0 deep review: does the local profile require the version header, does it have a test mode, and which operations does it serve?
- **Default:** It keeps the whole handshake (R-VER-1 to R-VER-5), reports `testMode: false` and answers every `/test/` path with `404 route_not_found`. It serves the operations whose `x-waystone-profiles` lists `local`, which `profiles/local.md` lists and `check-spec.py` checks; every other operation gets `404 route_not_found` (R-UI-C6, R-UI-C7). The conformance suite does not run against it.
- **Changed in 0.3.0 by the user's ruling:** the served operations include release and complete (`releaseTask`, `completeTask`), as holder operations of the UI's actor, with the proof rule unchanged. Claim, create and break stay out.
- **Alternative:** Skip the header on loopback; give the local profile a test mode so the suite can run against it.
- **Why:** With the handshake, the same UI build can talk to the local profile and to a server and learn what each supports. A test mode on the local profile would put a reset endpoint on every developer's machine for no test that the client's own tests cannot run directly.

### D-95 The web UI is served same-origin, and the contract needs no CORS

- **Question:** Overview Q26 and Q27: who serves the web app, and how does a browser sign in to a central server and keep its token?
- **Default:** The local client serves the web UI for the local profile. A server that serves the web UI serves it from the same origin as its API. The contract requires no CORS and no client depends on a CORS header (R-UI-C10). Browser sign-in to a central server, and where a browser keeps a server token, are deployment questions left to each server, like token issuing (Q2); the local profile's access token lives only in the page's memory (R-UI-C3).
- **Alternative:** Specify CORS headers so one hosted UI can call any server; specify a browser login flow.
- **Why:** Same origin needs no new header and no preflight rules in any server, and keeps tokens away from other origins. A hosted UI that calls many servers, and a browser login, can come in a later minor once a server needs them; CHANGES.md records the deferral.

### D-96 Rendered text is CommonMark with raw HTML off and an allowlist of URL schemes

- **Question:** The 0.2.0 deep review: how does the web UI render message text safely?
- **Default:** CommonMark 0.31.2 with raw HTML off, so HTML shows as text. A link destination is used only when its scheme, read after entity and backslash decoding, is `http`, `https` or `mailto`; an image source only when it is `http` or `https`. Any other destination, a relative one included, shows its text with no link. No image loads by itself: it shows as a link with its alt text. `vectors/markdown.json` holds the cases that a renderer must pass (R-UI-C8).
- **Alternative:** Sanitize rendered HTML with a denylist; load remote images.
- **Why:** An allowlist read after decoding defeats the usual tricks (`JaVaScRiPt:`, `&#106;avascript:`, a leading space, a percent-encoded newline), where a denylist misses new ones. A remote image would tell its host who read a message and when, so the reader decides.

### D-105 The remote key keeps the path's case

- **Question:** Overview Q4: is the remote key's path case-folded for every host, or only for hosts known to be case-insensitive?
- **Default:** Never. The host is lower-cased and the path keeps its case, so `github.com/Org/Repo` and `github.com/org/repo` are two keys (R-ROUTE-C1). A person whose machines clone one repo with two spellings lists both keys in the project's `remotes`.
- **Alternative:** Fold the path for every host, or only for a list of hosts known to ignore case.
- **Why:** A mismatch fails closed: the write stays local and `brief` shows the key, so the person sees it and adds the key. Folding fails open: on a host whose paths are case-sensitive, two repos would share a key and one's work would reach the other's server. A list of hosts would have to be kept the same on every machine, which is what the key exists to avoid.

### D-106 Only `origin` sets the remote key

- **Question:** Overview Q5: is `origin` always the remote to read, or can a project entry name a different remote?
- **Default:** Only `origin`. A checkout whose `origin` does not name the project uses a pin (R-ROUTE-C2, R-ROUTE-C4).
- **Alternative:** A project entry names its remote, for example `upstream` for a fork.
- **Why:** The client needs the key to find the project, so a remote name in the project entry would have to be tried for every project before the project is known, and two projects could then claim one checkout through two remotes. Forks already have a rule: the person adds the fork's key to the upstream project's `remotes`.

### D-107 The client reads the remote URL after git's `insteadOf` rewrite

- **Question:** The 0.2.0 deep review: does the client read the raw `remote.origin.url`, or the URL after `url.<base>.insteadOf` rewriting?
- **Default:** The rewritten fetch URL, as `git remote get-url origin` prints it; never `pushurl` or `pushInsteadOf` (R-ROUTE-C2). `vectors/remote-keys.json` has the cases.
- **Alternative:** The raw config value.
- **Why:** The rewritten URL is the one git fetches from, so a short alias such as `gh:org/repo` gives the real host's key; the raw value would give the key `gh/org/repo` on one machine and a real key on another. A rewrite to a mirror gives the mirror's key, which fails closed until the person lists it.

### D-108 The checkout's board setting is the git config value `waystone.board`

- **Question:** Overview Q6: what form does the board setting in the checkout take: an uncommitted git config value, a committed file for single-team repos, or both?
- **Default:** Only the uncommitted git config value `waystone.board`, from the worktree config, else the repository config; the global and system configs are never read (R-ROUTE-C6). A single-team repo sets the board as the project's `board` in each person's routing config.
- **Alternative:** Also a committed file in the repo that names a default board for every checkout.
- **Why:** A committed file would let a repo choose a board for every person who clones it, and a mistake in it would send one team's cards to another team's board on many machines at once. The worktree config lets two worktrees of one repo work for two teams. A global value would apply to every repo on the machine.

### D-109 No repo suggestion file in this version

- **Question:** Overview Q8: does a repo suggestion file belong in the first version, or only the personal config?
- **Default:** Only the personal routing config. The client reads no file in a repo for routing (R-ROUTE-C5).
- **Alternative:** A committed file that suggests a project entry, which the client offers to add after the person confirms.
- **Why:** "A repo cannot pick a server" is a design decision, and a suggestion flow needs a trust prompt, a way to show what changes, and a way to refuse it for good. It can come in a later minor as a client feature without a contract change.

### D-110 A remote key exists only for network URLs, and a pin matches one checkout

- **Question:** The 0.2.0 deep review: which URLs have no key, and how does a pin match a checkout?
- **Default:** Only `https`, `http`, `ssh`, `git`, `git+ssh` and `ssh+git` URLs and the scp-like form have a key. URLs with the `file` scheme, local paths, drive letters, remote helpers (`<transport>::`) and every other scheme have none, so their writes stay local unless a pin matches. A pin matches when the real path of the checkout's top level equals the pin's real path (R-ROUTE-C1, R-ROUTE-C4).
  A bracketed host gets a key only when it is an IPv6 literal: git's own `[<user>@<host>:<port>]:<path>` form gets none, so a user name or token inside the brackets never reaches a key. The key also drops the difference between an scp-like path relative to the login's home (`host:repo.git`) and an absolute SSH path (`ssh://host/repo.git`): both give `host/repo`. On a self-hosted SSH server these can be two repositories, which would then share a key; a person who has both lists only one of them, or pins the other.
- **Alternative:** Derive a key from a local path, or match a pin on any path inside it, including other worktrees.
- **Why:** A local path differs between machines, so a key made from it would not identify the repo anywhere else. One pin for one checkout keeps a pin from catching a nested repo or a worktree that a person meant to keep personal.

## Defaults added in 0.4.0

### D-111 A snapshot page stops at 4 MiB, and its link targets are slim

- **Question:** The 0.4.0 review: a snapshot page holds up to `limit` roots, each with up to its links, and each full link target embeds a message and a task view. What bounds the size of one page?
- **Default:** Two bounds. A link target in a snapshot page carries `ref`, `board`, `id`, `status`, `stub` and `kind`, with no `message` and no `task` (R-SNAP-6). A page body is at most 4 MiB (4,194,304 bytes of UTF-8 JSON): the server ends the page early, with `next`, before the next message's records would pass it, and a page always holds at least one message (R-SNAP-7).
- **Alternative:** A count of links for each page, or a limit published in `GET /meta`.
- **Why:** With full targets, one member who links 100 roots to 1,000 large messages each makes every snapshot of the board build gigabytes of JSON, which stalls a server and can run it out of memory, and no client could take the page whole. A slim target keeps a link to a few hundred bytes, and the client reads a target when it needs one. A byte bound covers every source of size at once (text, labels, links), where a count covers one. 4 MiB is half of the 8 MiB that the local client in this repo accepts for one response, so a page that keeps the bound always fits. A fixed figure needs no new meta field, and a later minor can publish one.

### D-112 A shared task takes at most 100 participations and results in a round, and a shared fail's reason is short

- **Question:** The wave-4 spec review: an absent `max` meant no limit on participants, and `results` grew with each result of a round, each with a `reason` of up to 10,000 code points (60,000 bytes of JSON as `\u0001` escapes). One task view could pass 6 MB, a snapshot page and a client's `/batch` response cap with it. What bounds one task view?
- **Default:** A count cap and a shorter reason. A shared task takes at most 100 active participations and results in one round together, whether or not `max` is set; `max` (1 to 100) only lowers it. A task at the cap takes no join (`409 task_full`, a claim `409 task_claimed`) and reads `claimed`, even with no active participation (R-SHARE-4, R-SHARE-5). The `reason` of a fail on a shared task, a participation's fail or a finish `failed`, is at most 1,000 code points, else `400 usage` (R-SHARE-6, R-SHARE-8). `max: null` is the same as an absent `max` (R-SHARE-2). An entry of `results` carries its `reason` only in a thread read's task view and a board snapshot's task record; every other surface gives the entry without `reason` (R-SHARE-3), as a snapshot gives a link target without its message (R-SNAP-6).
- **Alternative:** No cap, with a byte budget on every read that shows a task view; or a byte cap on a round's results.
- **Why:** 100 is the top of `max`'s own range, so a task without `max` takes no more than a task with the largest one. With the shorter reason a result is at most about 6.3 KB of JSON and a participant about 215 bytes, so a view at the cap is at most about 0.63 MB. A read that carries many views (a task list of 500, `GET /refs` of 500, a thread read with 1,000 link targets, a `/batch` of 100) would then reach about 300 to 600 MB from one request, about ten times what the same read could carry before 0.4.0, when a single task's text and `reason` (10,000 code points each) give at most about 120 KB a view. Without the entries' reasons a view at the cap is about 23 KB, so those reads stay within their earlier sizes. The thread read and the snapshot, which show one task's view or page by byte budget, keep the reasons. It takes the next free number, D-112, because a number that the 0.3.0 ranges do not use stays unused. No server implemented shared tasks before 0.4.0, so the tighter limits break no client in use.

### D-113 Every read of many records stops at 4 MiB, and `GET /refs` takes at most 100 IDs

- **Question:** After D-111 and D-112, the snapshot was the only read with a bound on its size. A task-list page of up to `maxPageSize` entries, a thread read with every reply and up to 1,000 full link targets, the link list, the channel page, search, backlinks, events and task history all had none, and `GET /refs` named no limit on its IDs. A message has no size limit below the request body, so each record can be megabytes. What bounds them?
- **Default:** The snapshot's model. A page of each of these reads is at most 4 MiB (4,194,304 bytes of UTF-8 JSON); the server ends the page early, before the next record would pass it, and a page always holds one record (R-BOUND-1). Each read says so with the keys it already has where it can: search and backlinks with their `next` (R-BOUND-7), events and history with `more` and `cursor` (R-BOUND-8). The task list and the link list gain `next` and `after` (R-BOUND-2, R-BOUND-5); the thread read lists the root with its task view, then replies, then links, and continues with `after=<next>` with pages that carry no root (R-BOUND-3); the channel page carries `more: true` when it ends early and continues with `before` (R-BOUND-6). `GET /refs` takes at most 100 IDs, else `400 usage` (R-BOUND-4). The bounds hold at every contract version a request names, under the sentence that R-VER-10 gains for resource bounds. The local profile has none of the byte bounds or new paging keys; it keeps its count caps, and the 100-ID cap.
- **Alternative:** Slim link targets in thread reads, as in the snapshot (R-SNAP-6); a count cap on replies; a byte bound that refuses the read with an error instead of ending the page; or bounds only for requests that name 0.4.0.
- **Why:** At the counts these reads allowed, the worst shared tasks gave about 11.2 MiB for a task list or `GET /refs` of 500 and 22.6 MiB for a thread read with 1,000 link targets, past the 20 MiB that the client in this repo reads of a pull reply; a message of several MiB in each record gives gigabytes, enough to stall a server. A byte bound covers every source of size at once, and 4 MiB is the snapshot's figure, so one client limit fits every paged read. The thread read keeps its full targets, which the web UI shows, so its links page with its replies; a continuation page carries no root, so a root of several MiB is sent once. The task list could not be continued before: `before` bounds it from above, and the list is oldest first. 100 IDs keep `GET /refs` of the worst shared tasks to about 2.3 MiB, and no client in this repo sends `GET /refs`. `after` needs no capability (R-VER-13): a client sends it only with a `next` that the server gave, and a server without this default never gives one. A bound that a client could avoid by naming an older version would bound nothing, so the bounds hold at every version. The inbox and `/batch` results stay unbounded in bytes: the inbox has no page, and a write cannot end early (server-node README, B7).

## Open questions outside the contract

These open questions do not change the wire contract. They belong to deployment or to the local client. The routing questions Q4, Q5, Q6 and Q8, listed here before 0.3.0, are answered by D-105 to D-109.

| Question | Why the contract does not answer it |
| --- | --- |
| Q1. Where an organization's server runs and who operates it | Deployment. The contract only requires that a server pass the suite. |
| Q2. Which login issues tokens, and how an agent gets one unattended | Deployment. The contract requires a bearer token (R-AUTH-1) and a person handle (D-39), not how they are issued. |
| Q12. Whether a data-classification review applies before text reaches a server | Policy. If it applies, the client enforces it before the outbox. |
| Q14. Token storage on machines without a system keychain | Client. |
| Q17. Which language the second server uses | Implementation. The contract is language-neutral by construction. |
| Q25. Which JavaScript framework the web UI uses | Client. The UI is one static app over the contract API; the contract fixes what it calls and how it renders text (R-UI-C8), not how it is built. |
