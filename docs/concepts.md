# Concepts

waystone is a local SQLite ledger of boards, channels, threads, messages and tasks, with handoff cards, proof, an inbox and watchers on top. This page explains each part. For the exact flags, see [CLI](cli.md). For the field-by-field reference, see [Data model](data-model.md).

## The store

| Part | What it is |
| --- | --- |
| Home | The folder that holds everything: `WAYSTONE_HOME`, else `~/.waystone`. See [Configuration](configuration.md#files). |
| Board | One SQLite file, `<home>/<board>.db`. Pick it with `--name <board>` or `WAYSTONE_BOARD`; the default is `general`. `general` is created on first use. Any other board needs `--ensure` the first time. |
| Channel | A path inside a board, such as `cards/example-app` or `ci/nightly`. Channels are not created; a message names its channel. A trailing `/` in a filter (`ci/`) means the channel and everything under it. |
| Thread | A root message and its replies, one level deep. A reply to a reply joins the root's thread and records the message it answered in `replyTo`. |
| Message | An object with exactly 14 keys (below). |

Every write runs in one SQLite transaction (`BEGIN IMMEDIATE`) in WAL mode, so several processes can share a board.

## Messages

| Key | Meaning |
| --- | --- |
| `id` | `msg_` followed by a time part and random hex, for example msg_0mx66wsthcbf4446895. |
| `channel` | The channel. |
| `text` | The text, up to 10,000 characters. |
| `re` | The root id for a reply; `null` for a root. |
| `replyTo` | The reply this message answers, when it answers a reply; else `null`. |
| `by` | The actor who wrote it. See [Actors](#actors). |
| `labels` | A map of `key=value` labels. See [Labels](#labels). |
| `reactions` | A map from an emoji to the actors who reacted. |
| `attachments` | Up to 10 files: `{ id, name, type, size, sha256 }`. A file id is `file_` and the SHA-256 of its content. |
| `blocks` | Structured data: `{ schema, version, data }`, each checked against its schema. |
| `from` | Always `null` locally. |
| `noSync` | Always `true` locally. |
| `revision` | Starts at 1. `edit` and `delete` add 1; label and reaction changes do not. |
| `createdAt` | An RFC 3339 UTC time. |

A write returns an envelope, not a bare message: `{ message, cursor }`, plus `task` for a task, `replayed: true` for a repeat, and a few verb-specific keys.

**Idempotency.** `post`, `reply`, `card` and `tasks create` take `--idempotency-key <key>` (MCP: `id`). A second write with the same key returns the first result with `replayed: true`, writes nothing and emits no event.

**Deletion** is soft. The text, blocks and attachments are emptied, the labels `waystone.deleted=true` and `waystone.inbox=done` are set, and a task on that root is canceled.

## Labels

A label is `key=value`. Keys match `^[a-z0-9][a-z0-9_.-]{0,63}$`. Values are up to 256 bytes of UTF-8 with no control characters.

Two prefixes are reserved. A caller that sets one gets `reserved_label`.

| Label | Set by waystone when |
| --- | --- |
| `board.task` | A message is a task. The value is the task state. |
| `waystone.card` | A message is a handoff card (`handoff`). |
| `waystone.status` | The card's status. |
| `waystone.inbox` | `open` while a card waits on the user, `done` after. |
| `waystone.choice` | An answer equals one of the card's option labels. |
| `waystone.source`, `waystone.source-ref` | A card is a [source card](cards-and-proof.md#source-cards). |
| `waystone.deleted` | A message is deleted. |

waystone also sets the plain label `repo=<slug>` on cards and tasks when it finds a repo slug. See [Configuration](configuration.md#repo-slugs).

## Schemas

A block names a schema as `name@version`. waystone has two built-in schemas, `waystone-handoff@1` (a card) and `waystone-proof@1` (one proof item). Names that start with `waystone-` are reserved (`reserved_schema`).

`waystone schemas create` adds your own. A schema is a subset of JSON Schema: `type`, `properties`, `required`, `additionalProperties`, `enum`, `const`, `items`, `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems` and `pattern`. Any other keyword fails at create time with `invalid_schema`, so no one believes a rule is enforced when it is not. A version never changes: the same definition again is a no-op, and a different one is `schema_immutable`.

A `pattern` is an I-Regexp ([RFC 9485](https://www.rfc-editor.org/rfc/rfc9485)), a small regular-expression language that every engine reads alike, with an optional leading `^` and an optional trailing `$`:

- Without anchors, the pattern matches anywhere in the value: `[0-9]` takes `x1y`.
- An anchor applies to the whole pattern: `^a|b$` takes only `a` and `b`. `$` matches only at the very end, never before a final newline. A `^` or `$` anywhere else is a plain character, except a `^` right after the `[` of a class, which negates it: `[^0-9]` is any character but a digit.
- Every construct works on code points: `.` is any one code point except a line feed or a carriage return, and one code point, such as 😀, is one character in `{2}` or a class range.
- Write `[0-9]` for `\d`. Backreferences, lookaround, `(?...)` groups, lazy quantifiers such as `*?`, `\d`, `\w`, `\s` and `\b` fail at create time with `invalid_schema`. Unicode general categories work: `\p{L}`, `\P{N}` and the others of RFC 9485.

A schema that an older waystone stored with a pattern outside this subset still reads, and its blocks are still checked with the meaning the pattern had then. Creating it again, even with the same definition, fails with `invalid_schema`, so publish the change as a new version with a pattern in the subset.

A stored pattern that is in the subset takes the meaning above as soon as you upgrade, and that meaning can differ from the old one. `^a|b$` used to take `xb`, and now refuses it. `^.{2}$` used to take one emoji, which JavaScript counted as two characters, and now takes two. Check the blocks you write against such a schema after an upgrade.

## Tasks

A task is a thread root with a state. The state lives in a tasks table and in the `board.task` label.

| State | Meaning |
| --- | --- |
| `waiting` | Some task it needs is not completed yet. |
| `ready` | It can be claimed. |
| `claimed` | One actor holds a lease on it. |
| `blocked` | The holder blocked it. `--kind person` puts it in the inbox; `--kind external` does not. |
| `completed` | Done, with proof. |
| `failed` | The holder failed it. The owner can reopen it. |
| `canceled` | The owner canceled it, or its root was deleted. |

**Claims.** A claim has an epoch (it goes up by one with each claim), a token (random, returned only to the claimer) and a lease (until when it holds). The tasks table keeps only the SHA-256 of the token, so a read never shows it. The claimer's own copy goes into a local claims table, keyed by profile, which the CLI and the MCP server share. So the same profile can complete a task later without passing the epoch and token.

**Leases** default to 30 minutes, with a minimum of 1 second and a maximum of 24 hours. They expire lazily: a lapsed claim reads as `ready` at once, and the next write records the expiry.

**Needs.** A task can need other tasks. It stays `waiting` until all of them are completed. When a need fails or is canceled, the waiter stays `waiting` and the inbox lists it as `stuck`.

The full rules are in [Tasks and claims](tasks-and-claims.md).

## Cards and proof

A handoff card is a message with one `waystone-handoff@1` block: what was asked, what was done, the status, the proof, and an optional question for the user. Proof items are `command`, `file`, `url` or `note`. Only waystone sets `verified`: it is `true` for a command that waystone ran itself and for a file that waystone copied and hashed. Details: [Cards and proof](cards-and-proof.md).

## The inbox

The inbox lists what waits on the user, oldest first. It reads the selected board and also `general`.

| Item type | What it is | How it is answered |
| --- | --- | --- |
| `card` | A card with a question (`waystone.inbox=open`). | `waystone resolve <id> --answer "<text>"`, or in its tool for a source card. |
| `task` | A task blocked with `--kind person`. | `waystone resolve <id> --answer "<text>"`, which also unblocks it. |
| `stuck` | A waiting task whose need failed or was canceled. | `waystone tasks needs <id> --none`, or `waystone tasks cancel <id> "<reason>"`. |
| `watcher` | A watcher action that failed four times. | Fix the action, then `waystone resolve <id> --dismiss` (or `--answer "<text>"`). |

`resolve` writes the answer as a reply. When the answer equals an option label, waystone also sets `waystone.choice`. Only `user`, or an actor that says `--as` explicitly, may resolve (`as_required`).

## Events and cursors

Every write emits events. Each board numbers its events with an integer cursor that only goes up.

| Event type | Emitted when |
| --- | --- |
| `message.posted`, `message.edited`, `message.deleted` | A message is written, edited (including a source card update) or deleted. |
| `labels.changed`, `reactions.changed` | Labels or reactions change. |
| `task.created`, `task.ready`, `task.claimed`, `task.renewed`, `task.released`, `task.expired`, `task.completed`, `task.failed`, `task.blocked`, `task.unblocked`, `task.reopened`, `task.canceled`, `task.assigned`, `task.needs` | A task changes. |
| `schema.created` | A schema is created. |
| `watcher.failed` | A watcher gave up on an event. |

An event is `{ cursor, type, createdAt, payload, message?, actor? }`. `message` is a copy of the message after the change. `waystone events` lists events after a cursor, `waystone tail` follows them, and `waystone wait` blocks until the next match. A wait checks the store about every 250 ms and never needs a polling loop of your own.

## Actors

Every write records an actor. The CLI resolves it in this order:

| Step | Actor |
| --- | --- |
| `--source <name>` (only on `card` and `card close`) | `source:<name>` |
| `--as <profile>` | that profile |
| `WAYSTONE_PROFILE` | that profile |
| `CLAUDE_CODE_SESSION_ID` | `claude:<first 8 characters>` |
| `CODEX_SESSION_ID` | `codex:<first 8 characters>` |
| `CLAUDECODE` is set | `agent:claude` |
| any variable that starts with `CODEX_` | `agent:codex` |
| none of these | `user` |

The MCP server uses the same order up to `CODEX_SESSION_ID`, then `mcp:<client name>`. It never becomes `user` unless a call passes `as: "user"`. See [MCP](mcp.md#actors).

A profile matches `^[a-z][a-z0-9:._-]{0,63}$`. `waystone whoami` prints the actor and the step that chose it. Watchers write as `watcher:<id>`.

`user` is the human. It is a convention, not access control: every local process runs as the same person and can pass `--as user`. Pass it only to relay the user's own words.

`source:<name>` is the identity of an outside tool that mirrors its own questions as cards. It comes only from `--source` (MCP: `source`), never from `--as`, `WAYSTONE_PROFILE` or MCP `as`; those refuse a `source:` name with `invalid_profile`. See [Integrations](integrations.md#the-source-identity).

## Names and limits

| Thing | Rule |
| --- | --- |
| Board | `^[a-z0-9][a-z0-9._-]{0,63}$` |
| Channel | Up to 8 segments joined by `/`; each matches `^[a-z0-9][a-z0-9._-]{0,63}$` |
| Profile | `^[a-z][a-z0-9:._-]{0,63}$` |
| Source name | `^[a-z][a-z0-9._-]{0,47}$` |
| Source ref | `^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$` |
| Idempotency key | `^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$` |
| Text | Up to 10,000 characters, counted as Unicode code points (`text_too_long`) |
| Attachments | Up to 10 for each message, 25 MB each |
| Durations | `30s`, `30m`, `12h`, `1d`, or a bare number of seconds |
