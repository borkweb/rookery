# Changes

Each contract version has a section here: what changed on the wire, which rules and defaults changed, and how each finding of the review before it was resolved. A minor or patch may only make the kinds of change that R-VER-10 allows; the release review checks each one against this list.

## 0.2.0

0.2.0 is the first version a server implements. 0.1.0 is withdrawn: it was a draft with no implementation, and no server may list it in its range (DEFAULT D-50). So 0.2.0 may tighten 0.1.0's rules; from 0.2.0 on, a minor only adds (R-VER-10).

### Versioning

- 0.1.0 is withdrawn, and R-VER-10 binds strictly from 0.2.0 (D-50).
- Closed record shapes bind the server; a client drops unknown keys before it validates (R-VER-12, D-51).
- A minor that adds a field a client depends on adds a meta capability, and a client sends the field only to a server that lists it (R-VER-13, R-VER-C8, D-52).
- R-VER-10's `Test:` line now says what checks it: this file and the release review.
- The spec cites the public design overview, `docs/central-server.md`, for its sources and open questions.

### Defaults

New in 0.2.0: D-50 to D-70. Changed in 0.2.0, each with a "Changed" note in its entry or its row below: D-10 (the title and the wake rule), D-12 (the scope is the actor), D-16 (claims across MCP sessions), D-22 (the reason), D-26 (source card edit and delete), D-28 (moves of threads with other people's messages), D-30 (dependent ops), D-37 (the store marker and the control token) and D-42 (the read check at attach). D-9 gains a note on its throughput cost. After the 0.2.0 review, these new defaults changed again before release: D-25, D-53, D-54, D-56, D-58, D-61, D-63, D-66 and D-67.

### Wire changes from the 0.1.0 draft

- New error codes `cursor_expired` (410) and `dependency_failed` (424), and `limits.eventRetentionMs` in meta.
- New test-mode endpoints: `POST /test/hold`, for the write probe, and `POST /test/prune`, for the event watermark.
- New optional fields: `dependsOn` on a batch op, and `idempotencyKey` on the MCP tools `rookery_tasks` and `rookery_resolve`.
- A claim result's `token` may be `null` in a replay after the claim ended.
- `PUT /files` no longer takes `Idempotency-Key`, and its `created` is per person.
- `GET /meta` no longer lists deprecation headers.
- Tightened rules, which 0.1.0's withdrawal allows: the read check at attach, the actor scope of keys, the range rules, link removal, link notice resolve, `requireVerified` at create, the pattern subset and code-point limits.

### Fixtures

New golden fixtures for the 0.2.0 rules and the changed ones:

| Fixture | Shows |
| --- | --- |
| `cursor-expired` | A pull from a cursor older than `eventRetentionMs` gets 410 `cursor_expired`; the head does not expire (R-EVT-13). |
| `batch-depends-on` | An op whose `dependsOn` names a failed op is skipped with 424, and an independent op still runs (R-BATCH-9). |
| `claim-replay-after-end` | A claim's key replayed after the claim completed returns the stored result with `token: null` (R-IDEM-9). |
| `create-claim-replay` | A create with `claim: true`, replayed after its root was edited, returns the stored claim result as first returned (R-IDEM-2). |
| `i-json` | A lone surrogate and an out-of-range number get `400 usage`; `-0`, `1.0` and U+2028 come back as `0`, `1` and U+2028 (R-MSG-14). |
| `cursor-pruned` | After `POST /test/prune`, a pull below the watermark gets 410 although the oldest remaining event is new; a pull at the watermark gets 200 (R-EVT-13, R-TEST-12). |
| `same-key-claims` | Sixteen concurrent claims with one key take effect once, with one epoch and token (R-IDEM-6). |
| `file-attach-needs-read` | `created` per person on upload, and a person who cannot read a file can neither attach, see nor fetch it (R-FILE-3 to R-FILE-6). |
| `mcp-idempotency-key` | `rookery_tasks` with `idempotencyKey`, sent twice, replays the same claim (R-MCP-12). |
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
- The concurrent parts of R-LEASE-2 (16 different actors find one lapse, and it is recorded once) and R-EVT-10 (a read interleaved with concurrent writers). Both need several different requests in flight at once, which `parallel` cannot express. `same-key-claims` covers the one race that a single repeated request can show.
- The deprecation window of R-VER-14, and the contract-review part of R-VER-10 and R-VER-13: they bind operators and releases, not a request. `range-rules` shows R-VER-14's shape rules, and `meta` lists the capabilities of R-VER-13.
- R-VER-12: every fixture shows its server part, because each closed record validates with no extra key. Its client part is a client rule.
- The client rules R-VER-C8 to R-VER-C10 and R-SYNC-C1 to R-SYNC-C7: fixtures record a server's side of an exchange. Once the client syncs, its tests will replay the fixtures above as fake server responses (`cursor-expired`, `batch-depends-on`, `upgrade-required`) to check them.

### Review findings

An independent review of the 0.1.0 draft found 2 BLOCKER, 34 IMPORTANT and 17 NIT findings. The review was external and is not published, so the Subject column says what each finding was, and each row stands on its own. The review named rules as they were before the rookery repo stood alone; the "Rules now" column gives the current IDs. Status is one of:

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
| I-4 | A claim without `leaseMs` inherited the previous claimer's lease, a checkout's included | R-LEASE-4, R-LEASE-6 | fixed | A claim without `leaseMs` uses the task's stored lease, clamped to its own bound; a checkout's lease is never stored on the task, and a renew uses the lease of the claim it renews (D-58). The local client has no checkout, so it already conforms. After the delta review, the plain-claim sentence no longer contradicts the checkout default, and the test runs in a possible order. |
| I-5 | Whether a waiting pull returns at a lapse its filter does not match was unclear | R-LEASE-5, R-EVT-7 | fixed | A waiting pull wakes at the earliest lapse on its boards, records it, and returns only an event that matches its filter, else waits on. Its boards are `boards` plus the readable boards of `ids` (D-10 changed). This is the local behavior. |
| I-6 | Any agent could claim the bridge identity by header | R-AUTH-3, R-SOURCE-3, R-SOURCE-6, R-INBOX-8 | superseded | The finding named the bridge identity, which source cards replaced before this release. Any agent may write as `source:<name>` by design: the source identity is not access control (D-44). No source actor is exempt from `as_required` (R-INBOX-8), and resolve refuses a source card for every actor (R-SOURCE-6), so the identity grants nothing that the person's token does not already grant. Token scopes would need a way to issue tokens, which the contract keeps outside the API (D-19). |
| I-7 | `rookery_tasks`' `id` would become the idempotency key of claims | R-MCP-12 | fixed | `id` is the idempotency key only for `rookery_post`, `rookery_card` and `rookery_tasks` op `create`; on other `rookery_tasks` ops it is the task ID. Those ops and `rookery_resolve` take an optional `idempotencyKey` argument. The local MCP tools lack it (README, "Contract ahead of the client"). |
| I-8 | A create's replay: current object or snapshot, and the token of `claim: true` | R-IDEM-2, R-IDEM-4, R-IDEM-8, R-TASK-4 | fixed | A create replays the object as stored now (after edits and moves, with the current `ref`) and the cursor of its first event; a create with `claim: true` replays as the claim, token included while the claim lasts. The local client now returns the `task.created` cursor on a task replay, with a test; the claim-token replay is in the contract-ahead table. |
| I-9 | Several writes had no idempotency target | R-IDEM-3 | fixed | R-IDEM-3 has a table that names the target of every write; `PUT /files` and `POST /batch` take no key (D-55). |
| I-10 | A person-wide key scope silently merged writes across agents and machines | R-IDEM-2, R-IDEM-3, R-ID-2, R-MCP-12 | fixed | Keys are scoped by actor, not person, so two agents of one person never share a key scope (D-12 changed). The local client's board-wide scope is listed as a deliberate departure. |
| I-11 | Concurrent non-create writes with one key had no defined result | R-IDEM-6 | fixed | Requests with one key in one scope are serialized: a later one replays the first one's success or runs again after its failure. The test adds 16 concurrent claims with one key (D-56). |
| I-12 | Storing claim replays contradicted storing only a hash of the token | R-IDEM-9, R-IDEM-4, R-CLAIM-4 | fixed | A claim's idempotency record may hold the raw token only while the claim lasts, protected like a bearer token; then the server drops it and a replay returns `token: null` (D-57). |
| I-13 | Proposed IDs plus continue-after-failure could attach queued replies to someone else's message | R-BATCH-9, R-SYNC-C6, R-ID-2, R-BATCH-3 | fixed | A batch op may carry `dependsOn`; when an op it names failed or was skipped, the server skips it with 424 (D-66, D-30 changed). R-SYNC-C6 has the client hold queued ops that reference a proposed ID that was taken. |
| I-14 | An MCP session's held claim disappeared when the session was re-initialized | R-MCP-13, R-MCP-3, R-MCP-7, R-CLAIM-6 | fixed | An idle MCP session stays valid for `limits.mcpSessionIdleMs` (at least `maxLeaseMs`, on the test clock in test mode), and the `rookery_tasks` description now tells agents to keep `epoch` and `token`, since a new session is a new actor (D-67, D-16 changed). The local stdio description is listed in the contract-ahead table. |
| I-15 | MCP sessions were not bound to the person who opened them | R-MCP-3, R-MCP-7 | fixed | A session belongs to the person whose token initialized it; another person's token with that session ID gets the same 404 as an unknown session (D-60). The suggested keyed-hash suffix is not adopted: once sessions are bound, the published suffix gives another person nothing, since any `as` they send names an agent of their own person. |
| I-16 | A read's cursor could be later than the state it showed | R-EVT-10 | fixed | A read's cursor may not be later than the state the read shows: the server reads the head first, or both in one snapshot. A concurrent read-then-pull test checks that no post is lost. |
| I-17 | No rule covered cursors older than the server keeps | R-EVT-13, R-SYNC-C1 | fixed | Meta gains `limits.eventRetentionMs` (at least 7 days, 30 by default). A pull whose first missed event is older than that gets the new `410 cursor_expired`, and the client reads its boards again; a position with nothing after it never expires (D-63). After the delta review, a pruning server keeps a watermark and answers 410 below it, and `POST /test/prune` with fixture `cursor-pruned` tests it. |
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
| I-32 | Bridged cards' `run` and `q` labels: refused or accepted on other cards | R-SOURCE-1, R-SOURCE-4 | superseded | The finding named a rule that made the caller labels `run` and `q` special on a bridged card. Source cards replaced bridged cards before this release, and no rule gives those labels a meaning any more: a source card's key is in the reserved labels `rookery.source` and `rookery.source-ref`, which only the source card path sets (R-SOURCE-1), and every caller label on a source card is guarded alike (R-SOURCE-4). Any message may carry any caller label. |
| I-33 | Characters, JSON text and regular expressions were defined by JavaScript | R-MSG-4, R-MSG-5, R-PROOF-8, R-CARD-2, R-SCHEMA-1, R-SCHEMA-7 | fixed | A character is one Unicode code point, and cuts keep whole ones. The block summary's JSON is defined as ECMA-262 `JSON.stringify` writes the parsed data, an `integer` follows JSON Schema 2020-12 (so `1.0` is one), a `pattern` is an I-Regexp whose anchors apply to the whole pattern and whose `.` is one code point, which every server refuses otherwise, and request bodies are I-JSON (D-69, D-70). The local client counts text, card and block `minLength`/`maxLength` limits in code points, and cuts summaries, output tails, block summaries and card fields on whole code points, with end-to-end tests (`complete` with a 600-emoji summary, a card with a 3,000-emoji `did`, a `tasks run` output tail). Its pattern check is in the contract-ahead table. |
| I-34 | The suite proved a concurrency of about 2, so race tests could miss a racy server | R-TEST-9, R-CLAIM-2, R-CLAIM-7, R-IDEM-6, R-EVT-3 | fixed | A conformance server serves at least 16 write requests at once. Before each group of race tests the suite runs two probes: 16 `POST /test/hold` requests on the write path must finish within 3 s of a 2-second hold, and 15 long-polls must wake within 1 s of one write (D-54). Fixture `test-hold`. |
| N-1 | R-IDEM-2 said a replay writes nothing, but the sweep runs first | R-IDEM-2, R-LEASE-2 | fixed | R-IDEM-2 now excepts the expiry record of R-LEASE-2, which comes before the idempotency lookup. |
| N-2 | "Every response" cannot cover responses a proxy makes | R-VER-1, R-VER-C9 | fixed | R-VER-1 excludes responses a proxy makes before the server's code runs, and R-VER-C9 tells the client that a response without the range header is never a refusal. |
| N-3 | `/meta` listed deprecation headers it cannot compute | R-VER-5 | fixed | `GET /meta` no longer lists `Deprecation`, `Sunset` or `Link` response headers. |
| N-4 | "Only a major forces an upgrade" conflicted with raising `minimum` | R-VER-10, R-VER-14 | fixed | The README and the design overview now say that only a major changes a wire shape incompatibly, and that a server may raise its minimum within a major after a deprecation window. |
| N-5 | Whether `deprecatedBelow` may exceed `current` was unstated | R-VER-14, R-VER-8, R-TEST-4 | fixed | `deprecatedBelow` and `nextMinimum` may be above `current`: they announce a minimum that a later server release sets (D-62). `minimum` may not. |
| N-6 | A refusal with `clientVersion: null` could loop | R-VER-C10, R-VER-C4 | fixed | R-VER-C10: when a refusal says `clientVersion: null` but meta accepts the client, the client keeps the mark, reports the stripped header in `brief`, and checks on the back-off instead of looping. |
| N-7 | `more` was ambiguous with exactly `limit` events left | R-EVT-4 | fixed | `more` is true exactly when a matching event existed after `cursor` at the read, and the test covers a page that ends on the last event. |
| N-8 | MCP and `Rookery-Machine` disagreed on verified proof | R-MCP-12, R-MCP-8, R-PROOF-6 | fixed | The MCP endpoint ignores `Rookery-Machine`, so no MCP write stores a client-verified command item. |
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
| F-4 | The test-mode fence compared bytes, failing correct servers | fixed | R-TEST-2 compares the status, the error `reason`, `Rookery-Contract-Supported`, and the presence of a `Bearer` challenge with any RFC 6750 parameters; messages, `hint`, `next` and per-request headers may differ (D-54 changed). errors.md says that no rule or fixture compares `hint` or `next`. |
| F-5 | The MCP actor suffix had no charset or randomness | fixed | A session ID's first 8 characters are lower-case hex from at least 32 random bits, and a server never gives two sessions of one person and client name, opened within `maxCheckoutLeaseMs`, the same 8. The `Mcp-Session-Id` pattern in mcp.yaml and R-MCP-3's test check it (D-25 changed). After the delta review, the pattern sits on the issued response header and the request header accepts any value (unknown means 404), and uniqueness is by actor over the key retention too. |
| F-6 | The session-lifetime test could not fail a real-time expiry | fixed | Meta publishes `limits.mcpSessionIdleMs` (at least `maxLeaseMs`), measured on the test clock in test mode, and a session idle longer gets 404. `mcp-session-lifetime` ends with that 404, and shows that bob's `DELETE /mcp` with alice's session gets 404 and leaves it alive (D-67 changed). |
| F-7 | `cursor_expired` could expire a cursor the server had just issued | fixed | `cursor_expired` now depends on the first event after `after`, whatever the filters, so a position with nothing after it, such as a fresh read cursor, never expires; the rule is also defined for the reset cursor (D-63 changed). |
| F-8 | The renew lease and the task view's lease were open | fixed | A renew of a plain claim with `leaseMs` stores it as the task's lease, a checkout's renew changes only that checkout, a checkout without `leaseMs` gets `maxCheckoutLeaseMs`, and the task view always shows the stored task lease; R-LEASE-4's test has both vectors (D-58 changed). The local client already stores a plain renew's lease. After the delta review, R-LEASE-4's general sentence covers only a plain claim, so the checkout default no longer contradicts it. |
| F-9 | A same-key wait had no bound | fixed | A request waits behind the same key at most 10 seconds, then gets `503 unavailable` with `Retry-After`, and a pending key whose request died counts as failed; R-IDEM-6's test aborts a request and retries it (D-56 changed). |
| F-10 | Request JSON parsing and number round-trip were undefined | fixed | R-MSG-14: request bodies are I-JSON (no lone surrogate, no duplicate key, numbers finite and within 2^53 - 1), else `400 usage`; numbers are stored as doubles and written back as ECMA-262 writes them, and U+2028 is kept. R-MSG-5 drops its lone-surrogate clause. Fixture `i-json` shows the vectors (D-70). |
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
| M-9 | Per-person links and who removes them | fixed | Only the link's creator, their person or a manager removes a link, no longer the source message's author, and a thread view lists every person's links with their `by` (D-61 changed). |
| M-10 | `idempotencyKey` on `rookery_tasks` create | fixed | A server ignores `idempotencyKey` on `rookery_tasks` op `create`, where `id` is the key. |
| M-11 | The `emoji` schema counted bytes as characters | fixed | R-MSG-9 defines an emoji as 1 to 64 bytes with no whitespace from a listed set, and `ids.schema.json` spells the set out instead of `\S`. |
| M-12 | The case-insensitive text filter | fixed | R-MSG-10's text filter lower-cases with Unicode's full default mapping, locale-independent, as ECMA-262 `toLowerCase` does, which is what the local client does. |
| M-13 | CHANGES mapped an unpublished review | fixed | The 0.1.0 table says the review was external and unpublished, and gives each finding a subject. |
| M-14 | R-IDEM-9 missing from README item 4 | fixed | README item 4 lists R-IDEM-9's protection at rest. |
| M-15 | The `test-mode` capability on a production server | fixed | A capability says what a server supports: `test-mode` means it can start in test mode, and `testMode` says whether it is in it. |
| M-16 | The design overview's replay wording | fixed | The design overview says a replay returns the stored result, and a create the object as stored now. |
| M-17 | A replayed write result is history | fixed | R-SYNC-C7: a replayed write result is history, and a client never applies its `message` or `task` to its copy. |

### Findings of the 0.2.0 delta review

A second independent review checked the fixes above and found no BLOCKER, 8 IMPORTANT and 13 NIT findings. Each is fixed, declined with a reason, or deferred to 0.3.0 with a reason.

| Finding | Subject | Status | Resolution |
| --- | --- | --- | --- |
| R2-I1 | R-LEASE-4 contradicted itself on a checkout without `leaseMs` | fixed | R-LEASE-4's first sentence now covers only a plain claim ("clamped to `maxLeaseMs`"), so a checkout without `leaseMs` gets `maxCheckoutLeaseMs` with no contradiction; the Test line runs in a possible order, with each holder releasing first. |
| R2-I2 | A source card could still be moved by its person or a manager | fixed | R-SOURCE-4 and R-MOVE-2: only a source card's exact source actor moves it, else `403 message_not_owned`; R-MOVE-2's test covers the person, a manager and the source actor (D-26). The local client has no move verb. |
| R2-I3 | The `Mcp-Session-Id` request pattern contradicted R-MCP-3's 404 | fixed | The 8-hex pattern moved to the `Mcp-Session-Id` header of the initialize response, which is what a server issues; the request header stays `^[\x21-\x7E]{1,128}$`, and R-MCP-3 says that any value the server did not issue is unknown and gets 404, never 400. |
| R2-I4 | `cursor_expired` could not be computed after pruning | fixed | R-EVT-13: a server that deletes events keeps the watermark, the newest deleted position, and answers 410 for every `after` before it. A test-mode `POST /test/prune` (R-TEST-12) makes a server prune, and fixture `cursor-pruned` shows 410 below the watermark while the oldest remaining event is new, and 200 at the watermark (D-63). |
| R2-I5 | What an MCP request that is not I-JSON gets was unstated | open | |
| R2-I6 | A closed connection released a pending key, which can apply a write twice | open | |
| R2-I7 | The local client could no longer edit or delete a source card | fixed | `edit` and `delete` take `--source <name>`, which acts as `source:<name>` as `card` and `card close` do, so the tool can edit or delete its own card; `user` and another source are still refused, and the refusal's hint names the working command. Tests cover all four cases; `docs/cli.md`, `docs/errors.md` and `docs/integrations.md` describe it. The integration version is unchanged, for the user to decide. |
| R2-I8 | D-70's reason contradicted its duplicate-key refusal | open | |
| R2-N1 | errors.md's link-removal wording | fixed | errors.md's `message_not_owned` row now matches R-LINK-8: the source message's author may not remove another person's link. |
| R2-N2 | The regular-expression dialect of fixture matchers | open | |
| R2-N3 | A case-sensitive `Bearer` match | open | |
| R2-N4 | "Both or neither" for a header in the fence pairs | open | |
| R2-N5 | Parallel step headers and `derive`'s end | open | |
| R2-N6 | Fixture bodies cannot carry raw JSON | open | |
| R2-N7 | `/test/hold` touched no store connection | open | |
| R2-N8 | The session-prefix uniqueness window and name | fixed | R-MCP-3 compares default actors (the cleaned client name plus the prefix) over `max(maxCheckoutLeaseMs, idempotencyRetentionMs)`, so neither held claims nor key scopes are shared (D-25). |
| R2-N9 | R-MSG-14 was stricter than I-JSON and covered uploads | open | |
| R2-N10 | Final_Sigma in the text filter | open | |
| R2-N11 | What counts as another person's message in a move | fixed | R-MOVE-2 counts another person's reply or link, and not a soft-deleted reply, which holds nothing; the test covers both. |
| R2-N12 | An unreached cursor had no precedence step | open | |
| R2-N13 | `dependsOn` bounds, the stop-and-depend overlap, and the reset's session minimum | open | |
