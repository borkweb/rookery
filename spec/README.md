# The central waystone contract

Version: `0.4.0`, in `VERSION`: the second minor after 0.2.0, the first version a server implements. A 0.4.0 server publishes `minimum: 0.2.0`, so it still serves 0.2.0 and 0.3.0 clients. The 0.1.0 draft is withdrawn (DEFAULT D-50). `CHANGES.md` lists what changed.

This folder is the written contract for a central waystone server. A server in PHP, Node, Rust or any other language implements it. A language-neutral conformance suite tests it over HTTP. A server that passes the suite for a contract version is a valid waystone server for that version. No server's code defines waystone; this folder does (design overview, decision 13).

The contract derives from the local waystone client in this repo (`client/`) and from the design overview of a central waystone server, [docs/central-server.md](../docs/central-server.md). Where the local code and the local design spec differ, the contract follows the code. The differences are listed below.

## Layout

```
spec/
  README.md              this file
  VERSION                the contract version
  DEFAULTS.md            each open question the contract answered, as D-1, D-2, ...
  CHANGES.md             what changed in each version, and how each review finding was resolved
  openapi/
    sync.yaml            the sync API (OpenAPI 3.1): for local waystones and other clients
    mcp.yaml             the HTTP MCP endpoint (OpenAPI 3.1) and its eight tools
  schemas/
    *.schema.json        every record shape (JSON Schema 2020-12)
    mcp-tools/           the input schema of each MCP tool
  rules/
    behavior.md          the behavior rules, R-<AREA>-<n>, each with a black-box test
    errors.md            the error code registry, HTTP statuses and precedence
  fixtures/
    *.json               golden fixtures: recorded request and response pairs
  profiles/
    local.md             the local profile: the subset of the API that the local client serves to the web UI
  vectors/
    local-access.json    Host, token and Origin cases for R-UI-C2 and R-UI-C3, for a profile started with --require-token
    markdown.json        Markdown rendering cases for R-UI-C8
    remote-keys.json     remote key cases for R-ROUTE-C1
                         (each vectors file has its own schema in schemas/ and its own check-spec section)
```

Every operation in the two OpenAPI documents names the profiles that serve it in `x-waystone-profiles`: `server`, the whole contract that a central server implements, and `local`, the subset in `profiles/local.md`. The conformance suite runs only against the server profile.

The repo around this folder holds `client/` (the local waystone client), `tools/` (the checks), `conformance/` (the suite) and `server-node/` (a server in Node, built in parts), and later one folder for each other server, such as `server-php/` or `server-rust/` (DEFAULT D-1). The client changes with this folder in the same commit and keeps no copy of it (DEFAULT D-2).

## Conventions

- **Transport:** HTTPS and JSON. Every path is relative to the base URL that the person's config names. The base URL may carry a prefix such as `/api/waystone/v0` (DEFAULT D-36).
- **Times** are RFC 3339 UTC strings with a `Z` suffix (R-TIME-1). HTTP headers use their own RFC formats.
- **Durations** are integer milliseconds (R-TIME-2).
- **Cursors** are opaque strings (R-TIME-3), even on a server that counts with integers. A client never parses or compares them.
- **Identity:** a bearer token names the person (R-AUTH-1, R-AUTH-2). `Waystone-Agent` names the agent under the person (R-AUTH-3). An actor is `<person>` or `<person>/<agent>`.
- **IDs** that leave a board are qualified: `<server>:<board>:<id>` (R-ID-3).
- **Writes** take `Idempotency-Key` (R-IDEM-1). Edits take `ifRevision` (R-REV-2).
- **Errors** use the error body `{reason, message, hint, next}` (`rules/errors.md`).
- **Patterns:** every `pattern` in the contract's own schemas is read as R-SCHEMA-7 reads a user schema's pattern: `^` matches only at the start of the value and `$` only at its very end, never before a final newline. PCRE needs `DOLLAR_ENDONLY` for this, and Python needs `\Z` or `fullmatch` in place of `$`; ECMA-262 and Rust `regex` read `$` this way already.
- **Concurrency:** a rule that depends on concurrency names the guarantee, for example "the claim check and write are one serializable step", never the mechanism. The contract names no database (DEFAULT D-34). Nothing needs a long-running server process. Lease expiry is lazy, and event waits are bounded long-polls (DEFAULT D-11).

## Versioning and the handshake

The contract uses MAJOR.MINOR.PATCH (`schemas/contract-version.schema.json`):

- A **minor** version only adds things: optional request fields and parameters, endpoints, event types, capabilities, response fields and error codes. Old and new clients and servers keep working together both ways.
- A **patch** changes no wire shape: prose, examples, tests.
- Only a **major** version changes a wire shape incompatibly. A server may still raise its `minimum` within a major, after a deprecation window (R-VER-14, DEFAULT D-62).
- While the contract is 0.x, 0.x minors also stay compatible both ways. This differs from plain semver (DEFAULT D-3). The rule is R-VER-10.
- **0.1.0 is withdrawn.** It was a draft with no implementation, and no server may list it in its range. 0.2.0 is the first version a server implements, and from 0.2.0 on a minor only adds (DEFAULT D-50). `CHANGES.md` lists what changed in each version.
- **Capabilities.** A minor that adds a field a client depends on also adds a capability name in meta, and a client sends the field only to a server that lists it (R-VER-13, R-VER-C8, DEFAULT D-52).

Each side has duties:

- **The server** ignores request fields, parameters and headers that it does not know (R-VER-6).
- **The client** ignores response fields, event types, capabilities and error codes that it does not know, and treats an unknown error code as a generic error with its HTTP status (R-VER-7).
- **The message object** is closed at exactly 14 keys (R-MSG-1). Adding a key to it needs a major.

The handshake:

1. **The client** sends `Waystone-Contract: <version>` on every request except `GET /meta` (R-VER-2).
2. **The server** publishes its range at `GET /meta` as `contract: {minimum, current, deprecatedBelow?, deprecatedSince?, nextMinimum?, minimumRisesAt?}`. It also sends `Waystone-Contract-Supported: min=<minimum>, current=<current>[, deprecated-below=<v>]` on every response, including errors (R-VER-1).
3. **Refusal.** Before authentication, validation, idempotency lookup or any write, the server refuses a missing or malformed header, a version below `minimum`, or an older major, with `426 upgrade_required` (`upgrade: "client"`). It refuses a newer major with `400 server_upgrade_required` (`upgrade: "server"`). Both bodies carry the range (R-VER-3, DEFAULT D-4, DEFAULT D-5).
   - A refusal has no side effects: no event, no idempotency record, no lease change (R-VER-4).
   - A batch is refused as a whole (R-VER-9).
   - `GET /meta` is exempt (R-VER-5). The test-mode endpoints are not (DEFAULT D-8).
4. **Deprecation.** A version at or above `minimum` and below `deprecatedBelow` is served normally, with `Deprecation`, `Sunset` and `Link: rel="deprecation"` (R-VER-8, DEFAULT D-6).
5. **The local client** keeps queuing when it is refused. Its outbox keeps every write. It marks the server "upgrade required", shows that in `brief` and `inbox`, checks `GET /meta` with a back-off, and replays in order once it is compatible (R-VER-C1 to R-VER-C7). `waystone version --json` reports the contract version it sends, beside its CLI version, its store version and the separate version of its integration surface for other local tools. A server never sees the integration version.
6. **The MCP endpoint** checks `Waystone-Contract` only when an MCP client sends it. It also puts the range in the `initialize` result (R-VER-11, DEFAULT D-7).

## How the documents cross-reference

- **Rule IDs.** Every normative behavior has an ID `R-<AREA>-<n>` in `rules/behavior.md`; client-only rules use `R-<AREA>-C<n>`. An ID never changes meaning. A removed rule stays, marked "withdrawn". The other documents cite these IDs:
  - each OpenAPI operation lists its rules in its description;
  - each error code in `rules/errors.md` lists the rules that produce it;
  - each fixture lists the rules it shows in `rules`;
  - schema descriptions cite rules where a schema cannot express one.
- **Defaults.** A point that rests on a chosen default carries the marker `DEFAULT D-n`, and `DEFAULTS.md` has the entry: the question, the default, the main alternative and why.
- **Schemas.** Each schema has an `$id` under `https://waystone.invalid/contract/schemas/`. The `.invalid` host never resolves, so tools must load the local files. Schemas reference each other with relative `$ref`s, which resolve against the files in this folder. The OpenAPI documents `$ref` the schemas and never redefine them.
- **Request bodies are open, record shapes are closed.** Request schemas do not set `additionalProperties: false`, because a server ignores unknown fields (R-VER-6). The message, the claim, the task view and the two built-in blocks are closed. "Closed" binds the server: it sends no key beyond its own version's schema. A client drops the keys it does not know before it validates a record, so a later minor may add keys to the claim and the task view; only the message stays at 14 keys until a major (R-VER-12, DEFAULT D-51).

## Golden fixtures

A fixture (`schemas/fixture.schema.json`) is a list of steps. Each step has a request and the recorded response. Each step also names:

- the schemas that the request and response bodies validate against (`requestSchema`, `responseSchema`);
- the JSON Pointers whose values vary between runs (`variable`), such as IDs and cursors;
- the values to carry into later steps (`capture`, `captureHeaders`).

The conformance suite replays each fixture against a server in test mode:

1. It sends each step's request, after it has replaced every captured recorded value with its live value. A capture applies to the rest of its own response and to every later step. It replaces every occurrence of the recorded literal, including inside longer strings, so `ref` (`test:alpha:<id>`) follows a captured `<id>`.
2. It compares the status, the listed headers and the body with the recording.
3. At a `variable` pointer it checks only that the value exists and is valid against the schema. Everywhere else the values must be equal, except as items 5 to 10 say.
4. A `*` segment in a pointer matches every array index or object key.
5. `embeddedJson` names strings that hold JSON, such as an MCP tool result's text. The suite parses them, and pointers can continue inside them.
6. `match` maps a pointer to a regular expression, tested as a search, and `matchHeaders` does the same for a header, which must be present. Python `re` is the reference dialect: a fixture regex means what Python `re.search` with no flags reads, and a replayer in another language must give the same result, for example by converting `.` and `$` where its engine reads them differently at a line break, U+2028 or an astral code point. Fixture regexes use only this subset: literal characters; `.`; `^` and `$`; character classes `[...]` and `[^...]` with ranges; the quantifiers `*`, `+`, `?`, `{n}`, `{n,}` and `{n,m}`, never lazy, never possessive and never one quantifier after another, and a `{` not followed by a digit is escaped; `|`; non-capturing groups `(?:...)`; and the escapes `\n`, `\t` and a backslash before one of `\ ^ $ . | ? * + ( ) [ ] { } / -`. Nothing else: no `\b`, `\d`, `\w`, `\s`, flags, lookaround, backreferences or capturing groups. `check-spec.py` refuses a fixture regex outside the subset. A matched value is not compared with the recording. Example: `^claim_not_held: ` for an MCP error text, whose wording is not part of the contract.
7. `sameAs` compares this step's live response with an earlier step's live response: the status always, plus each listed pointer and header. Nothing else in the two responses has to be equal.
8. `derive` names part of an earlier capture, from code point `start` up to, but not including, `end`, and substitutes it like a capture. Example: the first 8 characters of a captured session ID, which appear inside an MCP actor name.
9. `parallel` sends a step several times at once. The suite does not compare those bodies with the recording, which only shows one response's shape; it checks each against `responseSchema`, the counts in `outcomes` (status, `reason`, and `replayed`, where `false` means absent or false), and the pointers in `equalAcross`, whose values must be equal in every response. Each response's headers are checked as for any step (`headers`, `absentHeaders`, `matchHeaders`).
10. A body whose schema is `fixture.schema.json#/$defs/rawBody` is raw bytes: the string's UTF-8, sent with the step's own `Content-Type` header. Any request may use it: an upload to `PUT /files/{sha256}`, or a JSON body that a parsed fixture cannot hold, such as an escaped lone surrogate, a duplicate key or `1e400`.

A `note` is for people. It never changes how a step is compared: every exception to an exact comparison is in one of the fields above.

Every fixture starts with `POST /test/reset` and a frozen clock at `2030-01-01T00:00:00.000Z`, so times are fixed and need no variable marker. The one exception is a fixture with `start: production`, which runs against the second start without test mode (item 3 of "How a server claims conformance"), with no reset and no test clock. A captured value replaces the same recorded literal in later steps, so equal values express equality. For example, the head cursor after a refused write must equal the head before it.

Once the local client syncs, its tests will use the same fixtures as fake server responses. Today no client code reads them (see "Contract ahead of the client").

Fixtures from 0.1.0: `meta`, `post`, `idempotent-replay`, `revision-conflict`, `claim-and-lose`, `claim-lost-after-lapse`, `events-page`, `link-stub`, `batch-partial-failure`, `mcp-initialize-and-call`, `upgrade-required` and `deprecation-warning`. Added in 0.2.0: `cursor-expired`, `batch-depends-on`, `claim-replay-after-end`, `same-key-claims`, `file-attach-needs-read`, `mcp-idempotency-key`, `mcp-session-lifetime`, `test-mode-fence`, `control-token-scope`, `range-rules`, `person-matches-actors`, `create-claim-replay`, `i-json`, `test-hold`, `cursor-pruned` and `mcp-i-json`. Added in 0.3.0, written by hand because no server or client implements shared tasks yet: `shared-join-and-full`, `shared-completion-all`, `shared-lapse`, `shared-finish` and `shared-blind`; and, written by hand for the same reason, `search-text`, `board-counts`, `task-history` and `backlinks-stub`. `CHANGES.md` lists the rules that no fixture can show, and why.

## How a server claims conformance

A server claims conformance with one contract version, for example "waystone contract 0.4.0":

1. Its `GET /meta` reports that version as `contract.current`, its canonical `server.name`, and `testMode` truthfully.
2. Started in test mode with a clean store, it passes every test in `conformance/` for that version. A server cannot skip a test. It serves at least 16 requests at once, and the suite's concurrency probe runs before each group of race tests (R-TEST-9). The race tests (R-CLAIM-2, R-CLAIM-7, R-IDEM-6, R-EVT-3, R-SHARE-11, R-SHARE-12) run several times in each CI run.
3. Started a second time without test mode, on its own store that has no test marker (R-TEST-10), with one probe person and that person's token in its configuration, it answers every `/test/*` path exactly as it answers an unknown path, whatever the `Authorization` header (R-TEST-2).
4. Its README says how it meets the rules that are not testable over HTTP (R-TEST-7, R-TEST-10, the deprecation window of R-VER-14, the protection of a held token at rest in R-IDEM-9, and "SHOULD store only a hash of the token" in R-CLAIM-4), how many workers or connections it needs to meet R-TEST-9 (its long-poll and write paths share one pool in conformance runs, and `POST /test/hold` goes through the write path), and how to configure the probe person for item 3.

The suite is data-driven: it replays `fixtures/` and runs the `Test:` lines of `rules/behavior.md`, written in a language no server uses (DEFAULT D-35). A new rule comes with its test and fixture in the same change.

## Endpoints

Sync API (`openapi/sync.yaml`):

| Area | Endpoints |
| --- | --- |
| Meta | `GET /meta`, `GET /me` |
| Boards | `GET /boards`, `GET /boards/{board}`, `GET /boards/{board}/channels`, `GET /boards/{board}/counts` (R-VIEW-1), `GET /boards/{board}/snapshot` (R-SNAP) |
| Messages | `GET /boards/{board}/threads?channel=`, `POST /boards/{board}/messages`, `GET`, `PATCH` and `DELETE /boards/{board}/messages/{id}`, `POST .../{id}/replies`, `.../reactions`, `.../labels` |
| Cards | `POST /boards/{board}/cards`, `POST /boards/{board}/cards/close`, `POST .../messages/{id}/move` |
| Inbox | `GET /inbox`, `POST /boards/{board}/messages/{id}/resolve`, `POST /boards/{board}/links/{linkId}/resolve` |
| Links | `GET` and `POST /boards/{board}/messages/{id}/links`, `DELETE .../links/{linkId}`, `GET /refs?ids=`, `GET .../messages/{id}/backlinks` (R-VIEW-3) |
| Schemas | `GET` and `POST /boards/{board}/schemas`, `GET /boards/{board}/schemas/{name@version}` |
| Tasks | `GET` and `POST /boards/{board}/tasks`, `POST /boards/{board}/tasks/claim-ready`, `POST /boards/{board}/tasks/{id}/{claim, renew, release, complete, fail, block, unblock, reopen, cancel, assign, needs, break}`; for shared tasks, `POST .../tasks/{id}/join` and `.../finish` (R-SHARE); `GET .../tasks/{id}/history` (R-VIEW-2) |
| Search | `GET /search?q=` (R-SEARCH) |
| Events | `GET /events`, `GET /events/head` |
| Files | `PUT`, `GET` and `HEAD /files/{sha256}` |
| Outbox | `POST /batch` |
| Test mode | `POST /test/reset`, `GET` and `PUT /test/clock`, `POST /test/clock/advance`, `POST /test/hold`, `POST /test/prune` |

MCP (`openapi/mcp.yaml`): `POST /mcp` (JSON-RPC 2.0), `GET /mcp` (405), `DELETE /mcp` (end the session). Tools: `waystone_brief`, `waystone_inbox`, `waystone_resolve`, `waystone_card`, `waystone_post`, `waystone_read`, `waystone_tasks`, `waystone_events`.

### Mapping the local operations

| Local verb | Server |
| --- | --- |
| `whoami` | `GET /me` |
| `channels` | `GET /boards/{board}/channels` |
| `read <channel>` / `read <id>` | `GET .../threads?channel=` / `GET .../messages/{id}` |
| `post`, `reply`, `edit`, `delete`, `react`, `label` | the message endpoints above |
| `card` | `POST .../cards` |
| `card close` | `POST .../cards/close` |
| `inbox`, `resolve` | `GET /inbox`, `POST .../resolve` |
| `brief` | composed by the client from its copies; `waystone_brief` on MCP (DEFAULT D-41) |
| `tasks list`, `tasks create` | `GET` and `POST .../tasks` |
| `tasks claim <id>`, `tasks claim --ready` | `.../tasks/{id}/claim`, `.../tasks/claim-ready` |
| `tasks renew`, `release`, `complete`, `fail`, `block`, `unblock`, `reopen`, `cancel`, `assign`, `needs` | `.../tasks/{id}/<op>` |
| `tasks run` | client-side: claim, run, renew, then complete or fail |
| `events`, `wait`, `tail` | `GET /events` (with `wait`), `GET /events/head` |
| `schemas create`, `inspect`, `list` | `.../schemas` |
| `download` | `GET /files/{sha256}` |
| `watch`, `link` | local only |
| (new) | `move`, `break`, links, `GET /refs`, `PUT /files`, `POST /batch`, test mode |
| (new in 0.3.0) | shared tasks: `join`, `finish`, and the create fields `participation`, `max`, `completion` and `blind` |
| `sync` (the pull, new in 0.4.0) | `GET /boards/{board}/snapshot` for a board's first copy, then `GET /events?boards=` from the first page's `cursor` (R-SNAP-3) |

## Where the local code and the local design spec differ

The contract follows the code in each case:

| Point | Local design spec | Local code, and the contract |
| --- | --- | --- |
| Attachment object | `{id, name, type, size}` | adds `sha256` (`files.mjs`) |
| Task error precedence | no `task_state`; `claim_lost` after `task_assigned` | holder check before the state check, so holder operations on `waiting`, `ready` or `blocked` give `claim_lost`; `task_state` for owner operations (R-PREC-2) |
| `tasks create <id>` on a reply or a deleted root | not stated | `invalid_needs` (R-TASK-3) |
| `read <id>` shape | `{message, replies, cursor}` | adds `task` on a task root |
| MCP undeclared arguments | the input schema says `additionalProperties: false` | ignored, not refused (R-MCP-8) |

Points where the contract deliberately departs from the local code, each with its reason in a rule or a default:

| Point | Local code | Contract |
| --- | --- | --- |
| Events page cursor | `cursor` is the head even when `limit` stopped the page; `scanned` is the resume point | `cursor` is the resume point (R-EVT-4) |
| `resolve` actor | `user`, or any explicit `--as` | only the person acting directly (DEFAULT D-22) |
| Idempotency | a create's key is scoped by board: any profile's repeat of a key replays. The other writes of `waystone ui`, and the MCP `waystone_tasks` ops other than create and `waystone_resolve`, scope their keys by actor, board, operation and target, in memory for one hour; the CLI keeps keys for creates only | every write, scoped by actor, board and kind, with a target for each write (DEFAULT D-12, DEFAULT D-55); the local store has one person and no lost responses |
| MCP actor | `mcp:<client>` | `mcp:<client>:<session>` (DEFAULT D-25) |
| MCP `repo`, file proof, attachments | absolute paths | slugs and uploaded file IDs (DEFAULT D-32) |
| MCP `lease`, `after` | `30m`, an integer | `leaseMs`, an opaque string (DEFAULT D-33) |
| Brief | `watcherFailures` | no `watcherFailures`; adds `server` (R-MCP-9) |

## Contract ahead of the client

The local client does not sync with a server yet. These parts of the contract have no client code, or the client has not caught up with them. Each row says why. A row leaves this table when the client implements it, in the same commit as its test.

| Contract | Client today | Why |
| --- | --- | --- |
| R-VER-C1 to R-VER-C10, R-SYNC-C1 and later | spec only | The client has no sync, outbox or handshake code yet. These rules wait for the client's sync phase. |
| R-VER-12 (client part: drop unknown keys before validating) | spec only | The client reads no server records yet. |
| R-AUTH-6 (profile to `Waystone-Agent`) | spec only | The client sends no requests to a server yet. |
| R-TEST-8 (refuse a test-mode server) | spec only | The client has no server config yet. |
| R-IDEM-2: a create with `claim: true` replays as the stored claim result, token included | the replay returns the task as it is now, with no epoch or token | The local held-claim record (`local_claims`) lets the same profile finish the claim without the token, and no response is lost on one machine. The client adopts the rule with its sync phase. |
| R-MCP-13: the `waystone_tasks` description tells agents to keep `epoch` and `token` | the local description says that a later call by the same actor needs neither | A local stdio session lasts as long as its process and its actor never changes, so the local description is true locally. |
| R-SCHEMA-7, for a schema that a store already held before the client took the subset, with a `pattern` outside it | creating a schema refuses such a pattern with `invalid_schema`, the same definition again included, and every pattern in the subset has the R-SCHEMA-7 meaning; but a block that names the stored schema is still checked with the pattern's old meaning, an ECMA-262 pattern without the `u` flag (`iregexp.mjs` `patternMatcher`) | No server can hold such a schema, but a local store may, and refusing its blocks would break the tools that write them on upgrade. The fix is a new version with a pattern in the subset. The client refuses or replaces such a schema with its sync phase, before it can reach a server. |
| Shared tasks: R-SHARE-1 to R-SHARE-16, and the shared-task sentence of R-VER-C8 | spec only, ahead of the client and of every server | No client and no server implements shared tasks. Their five fixtures are written by hand from the rules, not recorded from a server, so the first server to implement them checks the fixtures as well as itself. The local client has only single tasks, and gains shared ones with its sync phase or before. |
| Routing: R-ROUTE-C1 to R-ROUTE-C10, `vectors/remote-keys.json` | spec only | The client has no routing config, remote key or per-server outbox yet. Routing happens on the machine, so the conformance suite never runs these rules; the client's own tests will, with the vectors. `tools/check-spec.py` already checks the vectors against a reference normalizer. |

## Where the design overview and the local code disagree

| Point | Design overview | Local code | Contract |
| --- | --- | --- | --- |
| Who resolves | "only `user` resolves an inbox item", by convention | any actor with an explicit `--as` (`inbox.mjs` `resolveItem`) | only the person acting directly (DEFAULT D-22) |
| Event cursors | one cursor for each synced board | one integer cursor for each board file; `waystone ui` merges them into one order as it first reads each event (the events already stored by time, then board, then board cursor, and each later batch after them, merged the same way), so within a batch the order across boards follows the recorded times, not the commit order, with the cursor `<start id>.<position>`, valid for one start | one server-wide order that never moves; the client may keep a position for each board (DEFAULT D-9, R-EVT-2, R-EVT-3) |
| Operations table | "carries over without change" | 11 operations | the same 11, unchanged (R-TASK-2), plus two new server operations: `break` (`manage` only) and `move` |
| Claims "carry an epoch and a token" | holder operations present them | `local_claims` lets the same profile omit them | the server keeps a held-claim record for each actor (DEFAULT D-16) |
| Actor names | `alice/claude:1a2b3c4d` | the profile grammar has no `/` | `<person>/<agent>`, where the agent keeps the profile grammar (R-AUTH-4) |
| MCP task operations | the 8 tools "as an interface" | `waystone_tasks` has 8 ops; unblock, reopen, cancel, assign and needs are CLI only | the same 8 ops; the rest are on the sync API only |
| Idempotency of other writes | a write carries its idempotency key, and a repeat returns the stored result | the CLI keeps keys for creates only; `waystone ui` keeps a reply's key in the store, scoped to its actor, and the key of every other write in memory for one hour, at most 5,000 of them, and only while it runs; the MCP server keeps the `idempotencyKey` of its `waystone_tasks` ops other than create, and of `waystone_resolve`, in the same kind of record (`replays.mjs`) in its own process, scoped to the actor, board, operation and target; so meta's `idempotencyRetentionMs` (7 days, the schema minimum) does not hold for those writes | every write except `PUT /files` and `POST /batch` takes `Idempotency-Key`, kept at least 7 days (R-IDEM-1, R-IDEM-7) |
| Proof files over the web UI | not named | the CLI and MCP copy a path into the store; `waystone ui` takes `fileId`, a file the store already holds, and stores the item with `verified: false` | a file item names an uploaded file by `fileId` (R-FILE-4) |
| Events of a task create | not named | the store records `message.posted` for a task's new root, then `task.created` and `task.ready`; `waystone ui` passes them on as they are | a task create emits `task.created` and `task.ready` (fixtures `board-counts`, `task-history`) |
| Links | a card links to cards on other boards of its server, and a link shows a stub when the person cannot read the linked board | the store keeps no links: `waystone ui` lists none, finds no backlinks, and answers a link notice with `link_not_found` | links, backlinks and link notices (R-LINK, R-VIEW-3, R-INBOX-10) |
| Proposed message ids | not named | the CLI and MCP never propose one; through `waystone ui`, the store takes a proposed id and refuses one in use with `message_exists` | a client may propose an id (R-ID-2) |

## Checking this folder

These checks ran on this version, with the results in the hand-off:

- every `.json` file parses;
- every schema passes `Draft202012Validator.check_schema` and every `$ref` resolves;
- every fixture body validates against the schema it names, including JSON inside MCP tool-result text;
- every fixture can be replayed: each server-generated value (message, link and file IDs, cursors, tokens, the MCP session) outside a `variable` pointer was captured or sent in a request first;
- `openapi-spec-validator` accepts both OpenAPI documents;
- every error code in the local waystone source appears in `rules/errors.md`;
- every cited rule ID exists;
- every `DEFAULT D-n` marker has an entry, and every entry is cited;
- every rule has a `Test:` line;
- every server error code in `rules/errors.md` is in its precedence list;
- no file in this folder cites a path outside the repo;
- `CHANGES.md` has a section for the version in `VERSION`.
