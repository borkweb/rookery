# The rookery conformance suite

This folder holds the conformance suite for a central rookery server. The suite tests a server over HTTP only. It imports no server code and no client code. It is written in Python, which no server and not the local client uses (spec/DEFAULTS.md, D-35).

The suite replays the golden fixtures in `spec/fixtures/` and runs the `Test:` lines of `spec/rules/behavior.md`. It replays every fixture, runs the server checks of R-TEST-1, R-TEST-2, R-TEST-9 and R-TEST-10, and runs the rule tests of every area. `coverage.json` maps each `Test:` line to its tests, and the suite counts any entry that is still pending.

## Run it

You need [uv](https://docs.astral.sh/uv/). The suite runs with jsonschema 4.23 or later below 5 and pyyaml 6, which uv fetches. Start the server twice:

1. in test mode, on a clean store;
2. without test mode, on its own store, with one probe person and that person's token in its configuration (spec/README.md, "How a server claims conformance", item 3).

Then run:

```sh
npm run conformance -- --base-url http://127.0.0.1:8080 --production-url http://127.0.0.1:8081
```

| Option | Meaning |
| --- | --- |
| `--base-url <url>` | The test-mode start. The URL may carry a path prefix. Required. |
| `--production-url <url>` | The start without test mode. Without it, the production checks fail. |
| `--control-token <t>` | The test control token. Default: `test-control-token-0000000000001`, the fixtures' value. |
| `--probe-token <t>` | The probe person's token on the production start. Default: `probe-token-000000000001`. |
| `--without-capability shared-tasks` | Skip the tests of shared tasks, for a server that does not list `shared-tasks` yet. |
| `--without-capability board-snapshot` | Skip the tests of the board snapshot (R-SNAP), and the R-BOUND-2 test that sends a snapshot `next` to the task list, for a 0.3.0 server that does not list `board-snapshot`. |
| `--fixtures-only` | Replay the fixtures and skip the other tests. |
| `--fixture <id>` | Replay only this fixture. Repeat it to select more. |
| `--area <area>` | Run only the rule tests of this `coverage.json` area (`core`, `messages`, `tasks`, `cross-board`, `mcp`, `shared-tasks`). Repeat it to select more. The run is then not a claim. |
| `--rule <id>` | Run only the rule tests filed under this rule ID, such as `R-EVT-5`. Repeat it to select more. With `--area` or `--rules-file`, a rule test runs when any of them selects it. The IDs of the server checks (R-TEST-1, R-TEST-2, R-TEST-9, R-TEST-10) are accepted; those checks run in every run without `--fixtures-only`. An ID with neither a rule test nor a server check refuses the run, and so does `--fixtures-only` with any rule filter. The run is then not a claim. |
| `--rules-file <path>` | As `--rule`, for each rule ID in the file: one per line, blank lines ignored, `#` starts a comment. A line that is not one rule ID, or a file that names none, refuses the run. A server part keeps such a file of the rule tests that its routes fully serve, and its CI runs them. |
| `--timeout <s>` | Seconds to wait for one answer. Default: 30. |
| `--check-coverage` | Check `coverage.json` against `behavior.md` and exit. |
| `--self-test [--seed <n>]` | Run the suite's own tests and exit. No server is needed. |

The suite substitutes the two tokens into every fixture, so a server may use its own tokens.

## What a run does

1. **Start-up checks.** The suite refuses to run, with exit status 2 and before any test, when:
   - the control token is shorter than 32 characters (R-TEST-10);
   - `GET /meta` on the test start does not say `testMode: true` (R-TEST-1);
   - `GET /meta` on the production start does not say `testMode: false`;
   - a fixture has a key that the replayer does not know, or breaks `fixture.schema.json`.
2. **Fixtures.** The suite replays each fixture as items 1 to 10 of "Golden fixtures" in spec/README.md say. A fixture with `start: production` runs against the production start. Before each race fixture (one with a `parallel` step that cites a race-group rule of R-TEST-9: today `claim-and-lose` and `same-key-claims`), it runs both probes of R-TEST-9, in every mode, `--fixtures-only` included. A fixture that cannot be replayed against the server fails with its reason, and the run goes on.
3. **Server checks.** Unless `--fixtures-only` is given:
   - `GET /meta` on each start claims the contract version, a server name and `testMode` truthfully (item 1);
   - on the production start, each of the six `/test/` paths, with no token, with the control token and with the probe token, answers as `/no/such/path` does (item 3, R-TEST-2);
   - the write probe and the long-poll probe of R-TEST-9 pass.

   A check that meets an answer it did not expect, such as a `contract` that is not an object, fails with the reason, and the run goes on to the summary.
4. **Rule tests.** Each rule test runs, one server area at a time as the areas land (`--area`, `--rule` and `--rules-file` select some). A test implements its rule's `Test:` line as written, with its repeat counts. Before each race test (R-IDEM-6, R-EVT-3, R-EVT-10 and the other race groups of R-TEST-9), both probes run again, named for the test. The run-wide tests (R-VER-7, R-VER-12, R-TIME-1, R-TIME-3 and R-EVT-11, whose `Test:` lines speak of every response) run last: each passes when the checks on every response body found no problem of its rule in this run, and fails when the run checked none of what it is about.

   Every request of a rule test goes through `rules/kit.py`. A JSON request body must match its operation's request schema, or the test stops as a suite bug, unless the test sends a bad body on purpose. Every answer is checked against the OpenAPI response of its operation and status, with the reason-code check, and against the checks on every response body. An answer of `404 route_not_found` where the test needs the route is printed as `route not served`.

The replayer goes beyond the recording in four places:

- **Responses the recording does not describe.** In a `parallel` step, a response whose status differs from the recorded one (the winning claim of `claim-and-lose`) is checked against what `spec/openapi/sync.yaml` or `mcp.yaml` gives for its operation and status, and its outcome pins its `reason`. A step whose recording has no body is checked the same way: the body must be empty where the contract gives none (the MCP 202, which says "No body"), and must validate where the contract gives one (the MCP 401 error body). An error body's `reason` must be a code that `spec/rules/errors.md` maps to its status. Where the contract declares no content and says nothing more (the MCP 404s), the body is not checked. For HEAD, 204 and 304, Python's `http.client` reads no body, so the suite cannot see one there.
- **Error bodies are open.** `error.schema.json` allows keys it does not name, and R-VER-12 closes only the records, so an error body may carry a key that the recording lacks. Every other body must match the recording key for key, outside the `variable` and `match` pointers.
- **Different recorded values stay different.** A live value that stands for one recorded literal may not be captured for another. At a `variable` pointer that names one new thing, the whole live value may not be one that stood for a different recorded value earlier in the fixture, as a capture or at such a pointer. An `id`, `ref`, `token` or key ending in `Id` names a new thing, and so does a `cursor` in an event list or in the answer to a write. The reset's cursor counts too: it has no event before it (R-TEST-4), so no event or write may answer it. The cursor of a head or a read is a position, and so is the cursor of an MCP read (`rookery_brief`, `rookery_inbox`, `rookery_read`, `rookery_events` and `rookery_tasks` with op `list`), since a tool result is the JSON that the sync API returns (R-MCP-5): two positions with nothing written between them may be one live value, however the recording numbers them. So a second message with the first one's ID, a write whose cursor did not move, or a first write that answers the reset's cursor, fails. Prose such as an error's `message`, `hint` and `next` is never checked, so it may name any value, and values are compared whole, so cursors where one is a prefix of another pass.
- **The write probe checks the holds.** Each hold must last at least its `ms`, and the 16 holds must be held at one time, so a server with one write worker and a hold that answers at once fails.

Known limits of these checks:

- **A write that emits no event.** R-EVT-9 says which cursor a write answers (its last event's) and a replay answers (the original event's), but not which cursor a write that emits no event answers, such as an R-LABEL-3 no-op or an R-SOURCE-2 card that changes nothing. The suite checks that cursor as a write answer's, so a fixture with such a step may fail a correct server. No shipped fixture has one. This is parked as a spec question.

Every response body also gets these checks: closed records (R-VER-12), the 14 message keys (R-MSG-1), events (R-EVT-11), timestamps (R-TIME-1) and cursors as strings (R-TIME-3). Schema patterns read `$` as the end of the value only, as `tools/check-spec.py` does.

## Output

The suite prints one line for each fixture and each test: `PASS`, `FAIL` or `SKIP`, with the reasons for a failure on the lines below it. Then it prints a summary and the coverage counts.

- The exit status is 0 when nothing failed, 1 when a test failed, and 2 when the suite refused to run.
- A server cannot skip a test. A `SKIP` happens only when you turn a capability off. Each one prints `SKIP (capability shared-tasks off)`.
- The last line is `CONFORMS to rookery contract <version>` only when every test ran and passed, no capability was off, a production URL was given and no coverage entry is pending. Otherwise the line before it gives the reasons, and the last line is `NOT A CONFORMANCE CLAIM`.

### The shared-tasks switch

`--without-capability shared-tasks` is for a server that does not implement shared tasks yet. With it, the suite skips:

- the fixtures that cite an R-SHARE rule (the five `shared-*` fixtures);
- the comparison of each recorded meta body's `capabilities` with the recording. The suite expects the recorded list without the names turned off instead (nine names with shared-tasks off);
- the rule tests and coverage entries marked with the capability `shared-tasks`.

The exit status is 0 only when nothing else fails.

## What a pass means

A server conforms to a contract version when a run with both starts, no switch and no pending entry prints `CONFORMS`. The suite cannot check the rules that are not testable over HTTP. The server's README says how it meets them (spec/README.md, "How a server claims conformance", item 4).

## Test lines narrower than their rules

Each rule test does what its `Test:` line says, and no more unless this table says so. Where the line checks less than
its rule, a server can break the rest of the rule and still pass. These are follow-ups for the contract's Test lines:

| Rule | What the rule says that the Test line does not check |
| --- | --- |
| R-BOUND-1 | No page passes the bound, and the envelope, the commas and the page's `next` count toward it. The line's tasks are about 45,000 bytes each, so a server that leaves the envelope out passes it unless a page lands within a few hundred bytes of the bound. The suite tests it in a part past the line: on `gamma`, a task from a root with a `big@1` block of 4,185,304 bytes, then two short tasks. It sizes the second task's text in ASCII, measured on the page itself, so that the page of the first two would be 1 byte over the bound. That page must hold only the first task, with `more: true` and a `next` that gives the other two. |
| R-BOUND-3 | The root and its task view count toward the first page's bound. The line's root is short. The suite tests it in a part past the line: a root with a `big@1` block of 3,000,000 bytes and 40 replies of 40,000 bytes pages with every body at most 4 MiB, and gives each reply once, in order. |
| R-BOUND-4 | The bound holds at every contract version a request names (R-VER-10, DEFAULT D-113). The line sends the current version only. The suite tests it in a part past the line: 101 IDs sent with `Rookery-Contract: 0.2.0` get `400 usage`. |
| R-CARD-7 | A card's write result carries the cursor of the last event it emitted, its `link.added` events included (R-EVT-9). The line checks only the links. The suite tests it in a part past the line: a card with two links answers the head after it. |
| R-CLAIM-7 | Claim-ready takes the oldest matching ready task. The line never has two ready tasks that the actor may claim, so it cannot see the order. The suite tests the rule here: a part past the line makes two ready tasks in `o/` and expects claim-ready to take the older. |
| R-INBOX-6 | A resolve with neither `answer` nor `dismiss` gets `400 usage`. The line checks only a dismiss. The suite tests the clause on the link notice route in a part past the line: `{}` gets `400 usage` for a notice and for an unknown link, before `link_not_found`, as `errors.md` orders it. That part needs the link routes (`POST .../links`), so a server that does not serve them fails R-INBOX-6 there with "route not served". |
| R-LABEL-6 | A filter matches on the message itself or on its thread root. The line checks only a reply that matches through its root, so a server that matches only on the root passes. |
| R-PERM-5 | `link.added` and `link.removed` go to every reader of the source board, so their target is the stub even when the actor may read the target's board, as server-node sends it. The line pulls only `ids=`. The suite tests it in a part past the line: carol's link events on `beta` carry the stub of an `alpha` target. |
| R-SCHEMA-7 | The pattern grammar refuses flags, `\w`, `\s` and `\b`. The line tries none of them. |
| R-SOURCE-2 | A source card's links count as content (spec question SQ-2, as ruled; R-CARD-7 does not say). The suite tests it in a part past the line: the same card with a new link is no replay, emits `link.added` and answers its cursor; with the same links again it replays and emits nothing. A second part replays updates by key (R-IDEM-4): an update with a new link and one without, each sent again with its key, answer `replayed: true` and the update's cursor; the same content with a new key, and that key again, answer `replayed: true` and the head. |

The cross-board tests also check parts of their rules that the lines leave out, each as its own part or check, so a
failure there names the clause:

| Rule | What the test checks past its line, from the rule's text |
| --- | --- |
| R-LINK-1 | A link from a reply gets `400 usage`. |
| R-LINK-2 | The status of a card (its `rookery.status`), a plain message and a deleted message, beside the line's task. |
| R-LINK-3 | The `kind` of a task, a card and a message, and their `message` and `task` against the thread view. |
| R-LINK-4 | D-42: carol's stub of a labelled task with a reply equals her stubs of two plain tasks, up to the ID, and the headers of her link lists match, masked by source and target IDs. |
| R-LINK-5 | The answer follows the order of `ids`, and an unknown ID gets `404 message_not_found`. The rule is silent on an empty entry; as ruled, `ids=beta:<id>,` gets `400 usage`, as the reference client and server-node answer. |
| R-LINK-6 | The events of the thread's replies, and the keys of each stub event against a reader's event. |
| R-LINK-7 | Resolving an unknown link gets `404 link_not_found`. Each resolve sends `dismiss: true`, which R-INBOX-6 requires. During a lapse that no write has recorded, a notice's whole `link.target` is the recorded one: its `status` and its `task.state`. |
| R-LINK-8 | A remover who may not remove the link gets `404 link_not_found` first, once it is gone. |
| R-VIEW-1 | A deleted card is not counted. D-42: carol's `403` for a board that holds tasks equals her `403`s for boards that hold nothing, board names masked. |
| R-VIEW-2 | Pages with `limit` and `after`, the same events as `GET /events?ids=`, `404` for a message that is no task, and `truncated` for a task made from a root whose `message.posted` was pruned. A non-reader gets the same `403` for a missing ID as for a task (R-PREC-1), and D-42: the same body and headers, IDs masked. |
| R-VIEW-3 | Pages with a link made between them, `400` for a token never issued, `403` without `read`, D-42 among stubs, and D-42 on whole answers, headers included: carol's backlinks of a message that only bob's task links to against her backlinks of messages that only plain tasks link to. A non-reader gets the same `403` for a missing ID as for a message (R-PREC-1), and D-42: the same body and headers, IDs masked. |
| R-SEARCH-1 | `strasse` does not find `Straße` (no full folding), a precomposed `é` does not find a decomposed one, a label value and an earlier revision are not searched, a reply is, and `wide=true` still finds an exact match. |
| R-SEARCH-2 | `channel` narrows to a channel or a subtree, `limit=0` gets `400`, a bad `channel` comes before a bad `page`, and D-42 for `boards`. |
| R-SEARCH-3 | D-42 for hits, body and headers, with one hit a page, each answer masked by its own `q`, and a search over a lapsed claim writes nothing (R-MSG-13). |
| R-BATCH-1 | The ops' `message.posted` events come in the order of the ops. |
| R-BATCH-9 | An op that depends on a skipped op is skipped, also when `stopOnError` skipped it, a reply that depends on a post that succeeded is applied, and a `dependsOn` that names a later op refuses the batch. |
| R-BATCH-4 | The batch's own `Rookery-Agent` is ignored. |
| R-BATCH-5 | An op's error and a replayed op are compared too, beside the line's post. A `link.remove` names only a link, and the single endpoint needs its source too, so the suite reads the rule as: a link whose source is not on the op's board now, because carol cannot read its board or it moved there, answers `404 link_not_found` as an unknown link does. Under D-42, carol's answers for both are compared with those for unknown links, IDs masked. |
| R-BATCH-6 | An op that failed runs again, so it succeeds once its condition holds. A batch with a source card's `card.write` create and update, by `alice/source:tracker` with keys, sent twice, replays both ops and emits nothing. |
| R-BATCH-8 | A permission error fails only its op; an old version and no token refuse the whole batch. |
| R-MOVE-1 | Links move with the root, earlier events stay on the old board, and a blocked task keeps its state. |
| R-MOVE-2 | A move to the same board gets `400 usage`. |
| R-MOVE-4 | A reply, an edit and a task operation on the old path, beside the line's read. |
| R-MOVE-5 | Links and `GET /refs` name the new board, and completing a moved need readies its waiter. |

The MCP tests check these parts past their lines, each as its own part or check:

| Rule | What the test checks past its line, from the rule's text |
| --- | --- |
| R-MCP-3 | D-42: bob's answers with alice's session equal his answers with sessions nobody opened, body and headers, session IDs masked. bob's request does not refresh alice's session: it still expires after `mcpSessionIdleMs` idle. bob gets the same `404` on `ping` and `notifications/initialized` too. An empty, a 300-character and a non-ASCII `Mcp-Session-Id` each get `404`, and `MCP-Protocol-Version: 1999-01-01` gets `400`. |
| R-MCP-5 | A success is the sync API's JSON: `rookery_read` equals the thread view, and `rookery_events ids=` equals `GET /events?ids=`. D-42: carol's `rookery_read` and `rookery_events` of bob's labelled task on a board she cannot read equal hers of plain tasks there, up to the ID: the whole JSON-RPC body, with the result's text read as JSON, and the HTTP headers. The results of `rookery_card` and `rookery_tasks` complete have the keys of the sync answers to the same writes. Every tool result gets the record checks a sync answer gets, and every write tool's result must validate against a 2xx response schema that `sync.yaml` declares for the tool's sync route. |
| R-MCP-7 | `Rookery-Agent` names the agent when there is no `as`, and `as` wins over it. Client names clean as the rule says: case, characters outside the name set, a leading digit run, an empty name and the length cap. |
| R-MCP-8 | Inline `contentBase64` one byte over `maxInlineFileBytes` gets `proof_too_large` and writes nothing; a small one is attached. |
| R-MCP-12 | Keys are scoped per actor, so the same `id` in a second session makes a new post, and the same `as` in both sessions replays. The JSON-RPC `id` is not a key, on a post or on a claim. `rookery_tasks` create keys on `id` and ignores `idempotencyKey`. `rookery_card` replays on its `id`, and `rookery_resolve` on its `idempotencyKey`. `rookery_resolve` closes a link notice named by its qualified ID, and its result is checked against the link resolve route's schema. A person with `read` but not `write` gets `forbidden` from `rookery_post`, and nothing is written. A successful `fail` and `block` are sent, so their results meet the sync schemas too. |
| R-MCP-13 | Idle time counts from the last request: a session used at 23 hours lives 23 hours more, then expires after a day and a millisecond idle. |

The shared-task tests (`rules/shared_tasks.py` and `rules/shared_more.py`) check these parts past their lines. After
each of them, a token scan reads every answer the test got: a token that a join or a claim issued may appear only as
the token of its own claim result or that result's replay, never in a view, an event, a list, a snapshot, an error,
an MCP text or another actor's result.

| Rule | What the test checks past its line, from the rule's text |
| --- | --- |
| R-SHARE-2 | More bad `completion` values (`quorum:1\n`, `quorum:`, a full-width digit, the empty string), `max` of 0, 101, 1.5, `"2"`, `true` and -1, and a non-boolean `blind`, each `400 usage`; the bounds 1 and 100 pass. Without `participation`, out-of-range values are ignored too. `claim: true` joins the creator, and a shared create from a root that is a single task returns the single task. |
| R-SHARE-3 | The lazy state on every surface: thread reads, `state=` lists, counts, `GET /refs`, full link targets, the snapshot (when listed), `rookery_tasks` list and `rookery_brief`, with the head unchanged after each. Under `all`, a lapse after a completed, a failed and only failed blind results, and with no result. A result's `reason` on the thread read and the snapshot record only, absent from the fail result, the task list and `GET /refs`, and the task's own `reason` in every view. |
| R-SHARE-4 | Each precedence pair: `message_not_found`, then `task_not_shared` (also on a finished single task), `task_waiting` before `task_claimed` for an actor with a result, `task_claimed` before `task_full`, `task_full` before `task_assigned`; a claim on a full task gets `task_claimed`. A 0.2.0 client's claim, renew, block, fail and release on a shared task, its pull of a blind reply, and a lapse of two participations. |
| R-SHARE-5 | `claim-ready` passes over a shared task that takes joins and takes a single task after it. Under `all`, the first result closes joins while a participant is active. |
| R-SHARE-6 | A block with no active participation's credentials gets `claim_lost`; a result's keys, without `reason` in the complete and fail results and with it on the thread read; fail writes no reply, and a second fail with the ended record gets `claim_not_held`. A fail reason of exactly 1,000 code points passes. |
| R-SHARE-7 | `quorum:n` counts only the current round; `all` when a participant left before the first result, and when the last one leaves after it. |
| R-SHARE-8 | Each step of the precedence: `task_finished` and `task_state` before `task_not_owned`; `400 usage` for a bad outcome, a missing reason and a long one, on a single task too. `finish failed` under `any`, `all` and `quorum:3`, and a finish that readies a waiter on another board after it records a lapse there. |
| R-SHARE-9 | Completion, `finish completed`, `finish failed`, cancel and the delete of the root, each with three participants and a waiter on another board: the `task.stopped` payloads oldest first, after the finishing event and before the waiter's `task.ready`, `task_finished` for each stopped participant, and no inbox item. |
| R-SHARE-10 | Every operation's event list, including create with `claim: true`, a create from a root, renew, break, finish, reopen, assign and needs, and a leave under `all` that leaves the task `claimed` (no `labels.changed`). A second test folds only the 0.2.0 event types, as a 0.2.0 client does, and compares its `board.task` with the thread read after each step (DEFAULT D-80). |
| R-SHARE-11 | A lapse on a ready task, two lapses in one step under `all`, and a lapse that finishes an `all` task recorded by a waiting pull, with the waiter readied on a board the puller cannot read. The race runs 10 rounds. |
| R-SHARE-12 | 16 joins of a task with no `max` all pass. |
| R-SHARE-13 | Each † cell again under `any` and `all`; a break with an epoch that names no participation; reopen keeps the result replies; assign ends no participation; a move with a participant gets `task_claimed` and one without passes; reopen to `waiting` and `finish completed` from `waiting`. No 0.2.0 route answers `task_full` or `task_not_shared` (DEFAULT D-73). |
| R-SHARE-14 | A join replay after another participant leaves keeps its token, and the leaver's replay gives `token: null`; a renew after a leave gets `claim_not_held`, after a lapse `claim_lost`, and after a finish `task_finished`; a finish replays on its key. A claim with a join's key is a claim of its own (`task_claimed`, not a replay). `/batch` `task.join` gives the single join's keys, and `/batch` `task.finish` finishes (R-BATCH-5). |
| R-SHARE-15 | Every item (1) to (10), as dave, with alice and bob (with and without an agent) seeing the result: later events on the reply (an edit, a reaction, a label and its delete) are stubs too, in `GET /events`, `?ids=` and `rookery_events`; every route that names the reply gets `404`, also in `/batch`, `rookery_read` and a link add to it; `HEAD` of the file. dave's join and release results show the result hidden. The owner's person sees it through any of its actors (alice and alice/claude on a task alice/claude created), and so do alice's and bob's full link targets. With a visible reply before the result, dave's `lastReplyAt` is the visible reply's time. A label filter on `GET /events` (`boards=` and `ids=`) gives dave the same events for every value of a hidden reply's label: a user label, and `rookery.origin` from a client-verified proof when the server's proof policy can take `client`. Hiding lasts through a finish, a reopen, a new round and a move. |
| R-SHARE-16 | A finish `failed` without a reason names `reason`; a shared create over MCP; `finish completed` with no result gets `task_state`; a finish over MCP. |

## Known limits

- R-FILE-4 and R-FILE-5 compare carol's answer for a file she may not read with her answers for files nobody uploaded: two about one unknown hash and one about a second (DEFAULT D-42). The answers may differ only in the hash, in values derived from it (such as an ETag) and in per-request noise, matched token by token. A key or header that a correct server sends on some answers and not on others, such as a sampled trace header, is in none of the unknown answers when it happens to come only with carol's, so the test then fails at random.
- In the same comparison, a string that varies between the unknown answers, as per-request noise or as a value derived from the hash, is matched against the tokens that all three share at its start and its end, with anything between. A leak inside that varying middle span passes.
- The cross-board tests use the same comparison for D-42: stubs, backlinks and search hits against those of other
  items, and `403`s for boards against those for other boards, each masked by its own ID or board name.
- R-TASK-2 lets unblock and reopen go to `waiting` (and R-NEEDS-5 has the matching clause), but a single task cannot get there over HTTP: a claim needs `ready`, so every need of a task that is later blocked or failed is already `completed`, and `needs` is refused on a blocked or failed task. No test checks those cells for a single task. A shared task gets there: R-SHARE-13 reopens a failed shared task with an open need to `waiting` and finishes one from `waiting`, and the shared part of R-NEEDS-5 reopens one to `waiting` with `reason: null`.
- `inbox-item.schema.json` describes a `link` item as "the link and its target's current status". R-LINK-7 says
  that a lapse no write has recorded changes the link's status in reads, not the notice, so a notice keeps the
  recorded status, and R-LINK-7 tests that. The suite reads this for the whole `link.target`: its `status`, its
  `task.state` and anything else derived from the task show the recorded state. The description is a wording issue
  only, for a later contract pass.
- A `limit` over `maxPageSize` on a paged read (search, backlinks, history and the others) is not refused. The
  contract says "at most `maxPageSize`" and `sync.yaml` gives no `maximum`, so the suite reads it as a clamp, as the
  reference client and server-node do: the page has at most `maxPageSize` items. No rule test sends such a limit; the double's self-test checks
  that it clamps.

- The per-request match budget is a server-node bound that the contract does not state, so the suite does not check
  whether an MCP call or a batch shares one budget. server-node's own tests cover it.
- R-MCP-4 removes `$schema`, `$id`, `title` and `x-rookery-changed` from each tool's `inputSchema`. The suite reads
  that as: at every level, inlined targets included, but only where they are schema keywords. A property named
  `title` in a `properties`, `patternProperties` or `$defs` map is a name, not a keyword, and stays. The test expects
  `completion` with no `title`. No tool schema has a property named `title` today, so no test shows that such a
  property survives.
- R-MSG-14's MCP part, a body that is not I-JSON on `/mcp`, is proven on the double only by the `mcp-i-json` replay;
  R-MCP-6 checks the same answers on a server.
- The double ignores `rookery_events`' `wait`: it answers at once. No MCP test waits.

## coverage.json

`coverage.json` has one entry for each `Test:` line of `behavior.md`. A line that mixes kinds has one entry for each part, each with its own `part`. The categories:

| Category | Meaning |
| --- | --- |
| `http` | A test over HTTP. `status` is `pending` until a test whose name contains the rule ID exists, then `tested`. When a line is split into parts, a part may stay `pending` while another part of the rule is `tested`. `area` names the server area whose rules it tests: core, messages, tasks, cross-board, mcp or shared-tasks. |
| `covered-by:<targets>` | Another test covers the line. Each target is a rule ID with an `http` entry, or `fixture:<id>`. |
| `not-http` | Only for a line that says "Not a server test" or "Not black-box testable", or a rule of item 4. `reason` says why. |
| `review` | A part that the release review checks. |
| `client` | A client test: a `-C` rule, or a line that says "Client test" or "Client rule". |

`capability: shared-tasks` marks the entries that the switch skips. The check fails when a `Test:` line has no entry, when an entry names a line that no longer exists, when a `tested` entry has no test, and when a `pending` entry already has one. Run it with `npm run conformance -- --check-coverage`.

## The self-tests

`npm run conformance -- --self-test` runs the tests in `tests/`. CI runs them in the `conformance` job. They need no server:

- `tests/double.py` is a replay double: an HTTP server that answers from the fixtures. On each run it gives every server-made value a fresh random value: IDs, cursors, tokens and session IDs. It also changes the other values at `variable` pointers. It checks each request against the recording, so a replayer that does not carry a captured value into a later request fails. Every fixture must pass against it. The run prints its seed, and `--seed <n>` repeats it.
- `tests/test_mutations.py` changes one answer at a time and checks that the replayer fails: a wrong status, a changed value, a missing header, a failed `match`, a header that `absentHeaders` forbids, a missing `matchHeaders` header, a `sameAs` value that differs, an `equalAcross` value that differs, an outcome count off by one, a `replayed` count off by one, a schema-invalid variable value, an extra key in a closed record, a captured value that a later step does not carry, a wrong header value, a parallel response that only its schema catches, a record error that only the checks on every body catch, a malformed or missing winning claim, a body on an MCP 202, a wrong reason on the MCP 401, a repeated message ID, a cursor that did not move, a first write that answers the reset's cursor, two events of one page with one cursor, and a second capture of one live value. It also checks that the answers the contract allows pass: an extra key in an error body, a body on an MCP 404, a 410 message that names the live cursor, a hint that names the live task ID, cursors where one is a prefix of a later one, and a head read right after a reset at the reset's cursor.
- `tests/live_double.py` is a small live server. The probes pass against it, and fail against the same server when it serves one request at a time, when its hold answers at once, when its holds take 3.5 s, and when its long-polls answer 1.5 s late. The production fence passes, and fails when one path leaks, when a test path sends another `Rookery-Contract-Supported`, and when a test path's 401 sends no challenge.
- `tests/task_double.py` is a transport double that serves the message and task model in memory, built from behavior.md and the schemas. `tests/test_double_rules.py` runs rule tests against it: each passes against the double, fails against the double with each fault (`BUGS`) that breaks its rule, and passes against a fault that the contract allows, such as a random request ID on every error.
- `tests/test_fixture_schemas.py` checks every recorded body against what the OpenAPI documents declare for its operation and status, and every JSON request body of a step that succeeds against its declared request body. A declared schema that no valid body can pass fails every correct server in the rule tests, so it fails here first.
- The other tests cover the start-up refusals, the coverage check, the end-only `$` and the command line.

## Layout

| Path | What it holds |
| --- | --- |
| `run.py` | The entry point that `npm run conformance` calls. |
| `rookery_conformance/replay.py` | The fixture replayer. |
| `rookery_conformance/checks.py` | The checks on every response body. |
| `rookery_conformance/probes.py` | The two probes of R-TEST-9. |
| `rookery_conformance/production.py` | The meta claims and the production fence. |
| `rookery_conformance/coverage.py` | The coverage check. |
| `rookery_conformance/rules/` | The rule tests, one module for each server area. |
| `rookery_conformance/spec.py`, `http.py`, `pointers.py` | The contract files, the HTTP client and JSON Pointers with `*`. |
| `coverage.json` | The map from `Test:` lines to tests. |
| `tests/` | The self-tests and the two doubles. |

## Add a rule test

1. Write the test in a module under `rookery_conformance/rules/` with `@kit.rule`, and import the module in `rules/__init__.py`. Start its name with the rule IDs it checks. Set `capability="shared-tasks"` when it checks a shared clause, `race=True` for a race group of R-TEST-9, and `last=True` when it reads what the whole run checked.
2. Change the rule's entry in `coverage.json` from `pending` to `tested` in the same commit.
3. Run it against a server, and run `npm run conformance -- --self-test`.
