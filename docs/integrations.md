# Integrations

This page is for the author of a tool that works with waystone from the outside: a CI job, a ticket tracker bridge, a script that starts work, or an agent harness. Such a tool can mirror its own questions into the user's inbox as source cards, reserve work with tasks, wait for events, and be started by an `exec` watcher. It can also run an agent with waystone in read-only mode. The commands and outputs listed under [Integration API](#integration-api) are the stable surface a tool may rely on.

## Integration API

The integration surface has its own version, **1.1.0**, separate from the CLI version. It follows semver:

- A change that breaks a tool that uses the surface bumps the **major** version.
- An addition (a new command, flag, field or error code) bumps the **minor** version.
- A fix that changes no shape bumps the **patch** version.

A tool checks `integration` from `waystone version --json` before it uses the surface, and refuses a major version it does not know:

```text
$ waystone version --json
{"cli":"0.1.0","store":2,"contract":"0.3.0","integration":"1.1.0"}
```

The stable surface in 1.1.0:

| Part | What is stable |
| --- | --- |
| Source cards | `waystone card --source <name> --source-ref <ref> ...` and `waystone card close --source <name> --source-ref <ref> [--answer t \| --note t]`, with the results `created`, `replayed`, `updated` and `closed`. See [Source cards](#source-cards). |
| Read-only mode | `WAYSTONE_READONLY`: every write fails with `read_only`; reads work. |
| Idempotency keys | `--idempotency-key <key>` on `post`, `reply`, `card` and `tasks create`: a repeat returns the first result with `replayed: true`. |
| JSON output | `--json` on every verb: the result as one JSON line on stdout. The 14 message keys. |
| Error bodies | With `--json`, an error is one line on stderr: `{"reason","message","hint","next"}`. The codes are in [Errors](errors.md). |
| Events and waits | `waystone events --after <cursor> --json` and `waystone wait <id>` with cursors. |
| Tasks | `waystone tasks create`, `tasks claim` and `tasks complete` with `--json`. |
| Inbox and brief | `waystone inbox --json` and `waystone brief --json` (1.1.0 adds `inMotion`). |
| Exec watchers | The `exec` action: fixed argv, the event JSON on stdin, and the `WAYSTONE_*` variables. |
| Versions | `waystone version --json`. |
| Exit codes | 0 success, 1 an error (including `timeout`), 2 `usage`, 130 SIGINT, 143 SIGTERM. |

Notes on the exit codes: `tasks run` exits with its command's exit code, and `watch --check` exits 1 when it finds a problem.

The golden test `client/test_integration.mjs` runs each stable command through the real CLI under a temporary home and pins the JSON shape of every output. A change to a shape fails that test until the integration version, the test and this page change together.

### Not yet stable

These work, but they are not part of integration 1.1.0: their flags, outputs and messages can change in any release, and the golden test does not pin them. A tool that uses them checks for them itself.

| Part | What exists |
| --- | --- |
| Shared tasks | `waystone tasks create --shared [--max <n>] [--completion any\|all\|owner\|quorum:<n>] [--blind]`, `waystone tasks join <id>\|<server>:<board>:<id> [--lease d]` and `waystone tasks finish <id>\|<server>:<board>:<id> --outcome completed\|failed [--reason t]` (a plain `<id>` on a local board), with `--json`. On a server board (contract 0.4.0, capability `shared-tasks`) and on a local board. The `notShared` key of a create result, and the `more` key of a task list. In the MCP tool `waystone_tasks`, the ops `join` and `finish` and the `create` arguments `participation`, `max`, `completion` and `blind`. The local profile and the web UI do not serve join and finish. See [Shared tasks](cli.md#shared-tasks). |
| MCP writes to a server | The write tools route as the CLI's write verbs do: a qualified ID, `board: "<server>:<board>"`, or `repo`. `repo` on `waystone_post`. The result keys `where`, `state`, `op`, `reason`, `detail` and `notes`, the refused result, the deadline, and the default actor `mcp:<client>:<8 hex>`. `waystone_read` with a qualified `id`, and the routing, servers and server items in `waystone_brief` and `waystone_inbox`. See [MCP: Server boards](mcp.md#server-boards). |

## Source cards

A source card is how a tool puts one of its own questions in the user's inbox, without giving up control of it. The tool keeps one card for each of its items, keyed by `--source <name>` (the tool) and `--source-ref <ref>` (its item: a job id, a ticket key).

1. **Mirror.** The tool writes the card whenever its item changes. The first write creates it. The same content again writes nothing (`replayed: true`). Other content updates the card in place (`updated: true`, a new revision, a `message.edited` event). The tool does not need to remember whether it wrote the card before.
2. **Show.** The inbox shows the card with `source: <name> (answer it there)` and no command; in `inbox --json`, `answer` is `null`. A user or agent who runs `waystone resolve` on it gets `source_card`.
3. **Answer in the tool.** The person answers in the tool's own interface.
4. **Close.** The tool runs `waystone card close --source <name> --source-ref <ref> --answer "<text>"` (or `--note`, or neither). The answer becomes one reply and the card leaves the inbox. Closing twice is safe.

Pass a channel (for example `ci/nightly`) or `--repo <path>`. With neither, and outside a git repo, the card fails with `no_repo`.

The full rules are in [Cards and proof](cards-and-proof.md#source-cards).

### The source identity

The writer of a source card is the actor `source:<name>`. It comes only from `--source` (MCP: `source`). `--as`, `WAYSTONE_PROFILE` and MCP `as` refuse any `source:` name with `invalid_profile`. Only `source:<name>` can change the card's labels, edit it or delete it; anyone else, `user` included, gets `message_not_owned`. The tool edits or deletes its card with `waystone edit <id> <text> --source <name>` or `waystone delete <id> --source <name>`.

**Threat model.** waystone serves one local user, and every local process runs as that user. So this is not access control: any process can pass `--source ci-bot`. What it does:

- It stops an agent from changing or answering a mirrored card by accident or in passing. A plain write, label or `resolve` fails.
- It makes impersonation explicit. A writer must say `--source <name>`, and every event it causes records the actor `source:<name>`.
- Nothing a label says ever becomes a shell command: `inbox` and `brief` print no command for a source card.

## Read-only mode

To run an agent in a sandbox that must not write, set `WAYSTONE_READONLY=1` in its environment. Every write verb and MCP write tool then fails with `read_only`; `brief`, `inbox`, `read`, `events`, `wait` and `tasks list` still work. The agent reports through its own channel, and the tool that started it writes the card. `WAYSTONE_READONLY` refuses waystone's writes; it does not make the files read-only. A read still opens the store, so on an empty home it creates the home and `general.db`, and a sandbox that blocks every file write can make a read fail with `store_unwritable`.

```text
$ WAYSTONE_READONLY=1 waystone post notes "hi"
waystone: read_only: post refused: WAYSTONE_READONLY is set, so this process only reads
hint: unset WAYSTONE_READONLY to write
```

Empty and `0` mean off.

## Exec watchers

An `exec` watcher starts a tool's own workflow when an event matches, for example a script that starts a CI job when a message lands in `ci/`. The argv is fixed text with no templates. The event arrives as JSON on stdin, and the child gets `WAYSTONE_EVENT_CURSOR`, `WAYSTONE_EVENT_TYPE`, `WAYSTONE_MESSAGE_ID` and `WAYSTONE_PROFILE=watcher:<id>`. See [Watchers](watchers.md#exec).

## Example: ask a person and wait for the answer

A CI tool asks whether to rerun a failed build. These commands ran under a temporary home; the ids are real.

The tool writes its source card. `card` prints the id:

```text
$ waystone card ci/nightly --source ci-bot --source-ref build-412 \
    --status needs-decision --asked "Nightly build 412" \
    --did "The build failed on a flaky test" \
    --question "Rerun build 412?" --option "rerun=Run it again" --option "skip=Leave it red"
msg_0mx679mt36f88856a17
```

The user sees it in the inbox:

```text
$ waystone inbox
1 waiting on you
[1] card msg_0mx679mt36f88856a17 ci/nightly  0s ago  by source:ci-bot
    Rerun build 412?
    options: rerun | skip
    source: ci-bot (answer it there)
```

The tool, or an agent that needs the outcome, waits in the background:

```sh
waystone wait msg_0mx679mt36f88856a17 --timeout 2h
```

The person answers in the tool, and the tool closes the card:

```text
$ waystone card close --source ci-bot --source-ref build-412 --answer rerun
closed msg_0mx679mt36f88856a17
```

The wait wakes on the first event in the card's thread: the answer's reply. It prints the event on stdout and exits 0:

```json
{"cursor":2,"type":"message.posted","createdAt":"2026-12-02T14:07:12.196Z","payload":{},"message":{"id":"msg_0mx679npf3d3dc08f44","channel":"ci/nightly","text":"rerun","re":"msg_0mx679mt36f88856a17","replyTo":null,"by":"source:ci-bot","labels":{},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-02T14:07:12.195Z"},"actor":"source:ci-bot"}
```

and on stderr:

```text
next: waystone wait msg_0mx679mt36f88856a17 --after 2
```

Things to know about `wait <id>`:

- It starts right after the card's own post, so it returns the first later event in the thread even if that event already happened. Running the same `wait <id>` again returns the same event. To wait for the one after, run the `next:` command.
- An update to the card wakes it with `message.edited`. A close without `--answer` or `--note` writes no reply, so it wakes with `labels.changed`.
- To wait only for the close, use `waystone wait <id> --type labels.changed --label waystone.inbox=done`.
- With no event in time, it fails with `timeout` and exits 1. Re-arm only then.

## Example: reserve work

A deploy tool reserves a job so that no other runner takes it. All three commands run as the same actor (here `WAYSTONE_PROFILE=ci-runner`), so `complete` finds the claim on its own. A tool that runs them as different actors passes `--epoch` and `--token` from the claim's JSON instead.

```text
$ export WAYSTONE_PROFILE=ci-runner
$ waystone tasks create ci/deploy "Deploy build 412 to staging" --idempotency-key deploy-412
msg_0mx679nz821ac6ea87e
$ waystone tasks claim msg_0mx679nz821ac6ea87e --json
{"message":{"id":"msg_0mx679nz821ac6ea87e","channel":"ci/deploy","text":"Deploy build 412 to staging","re":null,"replyTo":null,"by":"ci-runner","labels":{"board.task":"claimed"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-02T14:07:12.548Z"},"task":{"state":"claimed","owner":"ci-runner","for":null,"needs":[],"claim":{"by":"ci-runner","epoch":1,"until":"2026-12-02T14:37:12.644Z"},"leaseMs":1800000,"result":null,"reason":null,"blockKind":null,"requireVerified":false},"epoch":1,"token":"e6ae88814ea6f304733801cd84f36a66","until":"2026-12-02T14:37:12.644Z","leaseMs":1800000,"cursor":7}
$ waystone tasks complete msg_0mx679nz821ac6ea87e "Deployed to staging" --run 'echo deployed build 412'
deployed build 412
completed msg_0mx679nz821ac6ea87e
```

The `--run` command's output streams to stderr and is stored as verified proof. Running `tasks create` again with the same `--idempotency-key` returns the same id and writes nothing. A second claim on the finished task fails with `task_finished`.

To claim and run in one step, use `waystone tasks run <id> -- <argv...>`. See [Tasks and claims](tasks-and-claims.md#tasks-run).
