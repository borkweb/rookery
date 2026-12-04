# Cards and proof

A handoff card records the end of a piece of work: what was asked, what was done, the proof behind it, and what waits on the user. This page covers card statuses and questions, proof kinds and the rules that check them, `--require-verified`, and source cards that an outside tool keeps. For the flags, see [CLI](cli.md#cards).

## A card

A card is a message with one `waystone-handoff@1` block. Its text is `[<status>] <first line of did>`.

| Field | Flag | Rule |
| --- | --- | --- |
| `asked` | `--asked`, `--asked-file` | Required. Up to 2,000 characters. |
| `did` | `--did`, `--did-file` | Required. Up to 4,000 characters. |
| `status` | `--status` | Required. See below. |
| `ask` | `--question`, `--option`, `--options`, `--recommendation`, `--kind` | A question for the user. Required for `blocked` and `needs-decision`. |
| `proof` | proof flags | Up to 20 items. |
| `next` | `--next`, `--next-file` | Up to 2,000 characters. |
| `repo`, `repoPath`, `branch`, `run`, `task` | `--repo`, `--branch`, `--run-id`, `--task` | Free text, up to 500 characters each. `run` is the id of an outside run. |

With no channel, a card goes to `cards/<repo slug>`. waystone sets `waystone.card=handoff`, `waystone.status=<status>` and, when the card has a question, `waystone.inbox=open`.

| Status | Meaning | Proof rules apply? | Needs a question? |
| --- | --- | --- | --- |
| `done` | The work is finished. | Yes | No |
| `in-progress` | A checkpoint. | No | No |
| `blocked` | The work cannot go on. | No | Yes |
| `needs-decision` | The user must choose. | No | Yes |
| `failed` | The work failed. Failing evidence is welcome. | No | No |

A question has a kind: `decision` (the default), `review`, `unblock` or `info`. Options are `label=description` pairs with unique labels. A recommendation must equal one label. Any card with a question is in the inbox until it is resolved.

When the user answers with `waystone resolve <id> --answer "<text>"`, the answer becomes a reply, `waystone.inbox` becomes `done`, and if the text equals an option label, `waystone.choice=<label>` is set.

## Proof

A proof item is a `waystone-proof@1` object with a `kind` and a `summary` (1 to 500 characters).

| Kind | How it is made | Stored | `verified` |
| --- | --- | --- | --- |
| `command` | `--run '<command>'`: waystone runs it with `/bin/sh -c` in the current directory, with your environment, before the write. | The command, its exit code, the last 4,000 characters of output, and the full output as an attachment (`command-output.txt`). | `true` |
| `command` | `--proof '{"kind":"command","command":"...","exitCode":0}'`, or any command item sent over MCP: reported, not run. | The command, exit code and optional output tail. | `false` |
| `file` | `--proof-file <path>` (with an optional `--proof-file-kind diff\|screenshot\|log\|report`), or a `file` item with a `path`. waystone copies and hashes the file. | The file as an attachment. | `true` |
| `url` | `--url <url>` or a `url` item. http and https only. | The URL. | `false` |
| `note` | A `note` item. | The summary. | `false` |

Only waystone sets `verified`. A `verified` value from a caller is dropped. The MCP server never runs commands, so a command item sent over MCP is always unverified; for verified proof, run `waystone tasks complete <id> --run '<command>'` on the CLI.

A file or a command's output may be up to 25 MB (`proof_too_large`). A `--run` command has 10 minutes unless `--run-timeout` says otherwise; one that runs over is killed and records exit 124. Commands run and files are copied before the write's transaction, so a slow command never holds the store.

### Proof rules

The rules apply to a `done` card and to `tasks complete`:

1. At least one item is a `command`, `file` or `url`. A note alone is `proof_required`.
2. No `command` item has a non-zero exit code (`proof_failed`). This holds for reported commands too.
3. If the task was created with `--require-verified`, at least one `command` item is verified and exited 0 (`proof_unverified`).

`--require-verified` is a flag of `tasks create` (MCP: `requireVerified`). It is stored with the task, so the rule applies however the task is completed.

## Source cards

A source card is the one card an outside tool keeps for one of its own items, such as a CI job that needs a person to approve a rerun, or a ticket that waits on a reply. The tool names itself with `--source <name>` and its item with `--source-ref <ref>`.

```sh
waystone card ci/nightly --source ci-bot --source-ref build-412 \
  --status needs-decision --asked "Nightly build 412" \
  --did "The build failed on a flaky test" \
  --question "Rerun build 412?" --option "rerun=Run it again" --option "skip=Leave it red"
```

| Write | Result |
| --- | --- |
| The first write for a key | Creates the card. JSON result: `{ message, cursor, created: true }`. |
| The same content again | Changes nothing and emits no event. `{ message, cursor, replayed: true }`. |
| Other content | Updates the card in place: new block, text, attachments and status labels, `revision` plus 1, and a `message.edited` event. `{ message, cursor, updated: true }`. |
| `waystone card close --source <name> --source-ref <ref> [--answer t \| --note t]` | Writes the answer or note as one reply, sets `waystone.inbox=done` (and `waystone.choice` when the answer is an option label). `{ message, reply, closed: true, cursor }`. |
| `card close` on a card that is not open | Changes nothing: `{ message, closed: true, replayed: true, cursor }`. |
| `card close` on an unknown key | `message_not_found`. |

More rules:

- The key is stored in the reserved labels `waystone.source` and `waystone.source-ref`.
- The writer is the actor `source:<name>`. `--as`, `WAYSTONE_PROFILE` and MCP `as` refuse a `source:` name, and `--source` with `--as` is `usage`.
- A source card stays in the channel it was created in. A write that names another channel is `invalid_card`.
- An update that adds a question to a closed card opens it again and clears `waystone.choice`. An update to a status with no question sets `waystone.inbox=done`.
- `--idempotency-key` is not allowed: the source key already makes the write idempotent.
- Only `source:<name>` may change the card's other labels. Anyone else gets `message_not_owned`.
- `waystone resolve` on a source card is `source_card`: the user answers in the tool, and the tool closes the card.
- `inbox` and `brief` show `source: <name> (answer it there)` and no command. In JSON, the item has `source: "<name>"` and `answer: null`. Nothing a label says ever becomes a shell command.

For the full integration pattern, see [Integrations](integrations.md#source-cards).
