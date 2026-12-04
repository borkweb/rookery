# Watchers

A watcher reacts to events with one fixed action: it types a line into a herdr pane, or it runs a command. `waystone watch` runs every watcher in one config file for one board. This page covers the config format, the two actions, the template fields and the safety rules, the runner lease, retries and failure cards, and `--check`.

## The config file

`waystone watch` reads `<home>/watchers.json`, or the file named by `--config`. The file must not be writable by group or other (`insecure_config`); `chmod 600` is a good default.

```json
{
  "watchers": [
    {
      "id": "review-pane",
      "tail": "cards/",
      "types": ["message.posted"],
      "label": { "waystone.status": "needs-decision" },
      "action": {
        "type": "herdr",
        "pane": "w1:p2",
        "text": "waystone: {{message.id}} in {{message.channel}} needs a decision (repo {{labels.repo}})"
      }
    }
  ]
}
```

| Field | Required | Rule |
| --- | --- | --- |
| `id` | Yes | `^[a-z0-9_-]{1,48}$`, unique in the file. At most 32 watchers. |
| `tail` | Yes | A channel, or a subtree with a trailing `/` (`ci/` matches `ci` and everything under it). |
| `types` | No | A list of event types. Default `["message.posted"]`. |
| `label` | No | A map of `key: value`. Every pair must match the event's message labels or its thread root's labels. |
| `action` | Yes | `{ "type": "herdr", "pane", "text" }` or `{ "type": "exec", "argv" }`. |

A watcher skips events that have no message (such as `schema.created`) and events that it wrote itself (actor `watcher:<id>`), so an action that writes to waystone does not trigger itself.

## Actions

### herdr

waystone runs `herdr agent prompt <pane> <line>`, where the line is `text` with its template fields filled in.

- `pane` matches `^[A-Za-z0-9][A-Za-z0-9:._-]*$`.
- The action fails on a spawn error, a non-zero exit, a JSON error body on stdout or stderr, or herdr reporting that the agent is blocked.

### exec

waystone runs `argv` directly, with no shell.

- **argv is fixed text.** A `{{` or `}}` in it is `invalid_watcher`. Nothing from the event ever reaches the command line.
- **The event arrives on stdin** as one JSON object: `{ cursor, type, createdAt, payload, message, actor }`.
- **The environment is an allowlist.** See the table below.
- A non-zero exit or a spawn error is a failure.

This exec watcher starts a CI job's script whenever a message lands in a `ci/` channel:

```json
{
  "watchers": [
    {
      "id": "ci-start",
      "tail": "ci/",
      "types": ["message.posted"],
      "action": { "type": "exec", "argv": ["/usr/local/bin/start-ci-job", "--from-waystone"] }
    }
  ]
}
```

A real run of a script like this saw this environment (paths shortened), then the event on stdin:

```text
HOME=/home/you
PATH=/usr/local/bin:/usr/bin:/bin
WAYSTONE_EVENT_CURSOR=1
WAYSTONE_EVENT_TYPE=message.posted
WAYSTONE_MESSAGE_ID=msg_0mx66xxic2d661c9158
WAYSTONE_PROFILE=watcher:ci-start
{"cursor":1,"type":"message.posted","createdAt":"2026-12-02T13:58:05.029Z","payload":{},"message":{"id":"msg_0mx66xxic2d661c9158","channel":"ci/nightly","text":"Nightly build 413 is ready to test","re":null,"replyTo":null,"by":"user","labels":{},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-02T13:58:05.028Z"},"actor":"user"}
```

Because `WAYSTONE_PROFILE` is `watcher:<id>`, any `waystone` command the script runs writes as the watcher, and the watcher skips those events.

### Child environments

Each child gets only these variables, when they are set in the `watch` process:

| Action | Variables |
| --- | --- |
| Both | `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL` |
| herdr | `HERDR_ENV`, `HERDR_SOCKET_PATH`, `HERDR_CLIENT_SOCKET_PATH`, `HERDR_SESSION`, `HERDR_BIN_PATH`, `HERDR_WORKSPACE_ID`, `HERDR_TAB_ID`, `HERDR_PANE_ID`, `HERDR_HOME`, `HERDR_CONFIG_PATH` |
| exec | `WAYSTONE_HOME`, `WAYSTONE_BOARD`, and the four set for each event: see [Configuration](configuration.md#variables-for-exec-children) |

Each action has 60 seconds. waystone keeps up to 1 MB of its output to read an error body and discards the rest.

## Templates

Only a herdr `text` takes templates. A template field is `{{ field }}`:

| Field | Value |
| --- | --- |
| `event.type` | The event type. |
| `event.cursor` | The event cursor. |
| `message.id` | The message id, or `-`. |
| `message.channel` | The channel, or `-`. |
| `message.by` | The author, or `-`. |
| `labels.<key>` | The message's label value, only when it matches `^[a-z0-9][a-z0-9._-]{0,63}$`. Otherwise `-`, and a warning on stderr. |

Any other field, such as `message.text`, is `invalid_watcher`. Message text and block data never reach a pane line. waystone also removes control characters from the line and cuts it to 300 characters.

## The runner

| Rule | Value |
| --- | --- |
| Watchers for each board | One `waystone watch` at a time. It holds a runner lease in the board's store. |
| Runner lease | 60 seconds, renewed every 20 seconds. |
| A second `watch` | Fails with `watcher_running`. After a `watch` is killed, a new one can start once the lease lapses. |
| Lost lease | The watch stops its actions, prints `waystone: watcher_running: ...` and exits 1. |
| Where a new watcher starts | At the current head, so it does not replay history. `--from-start` starts it at cursor 0. |
| Cursor | Each watcher keeps its own cursor in the store, and moves it after each event. Moving the cursor emits no event. |
| `--once` | Handle the events up to the head at start, then exit 0. |
| SIGINT, SIGTERM | Send running actions SIGTERM, SIGKILL after 2 seconds, release the lease, exit 130 or 143. |

## Retries and failure cards

When an action fails, waystone tries it again after 1, 5 and 25 seconds: four attempts in all. If all four fail:

- It writes a `failed` card in the channel `waystone/watchers`, with the label `watcher=<id>` and a question, so the failure is in the inbox as a `watcher` item and counted in `brief`.
- While that card is open, later failures of the same watcher add a reply ("Failed again.") instead of a new card.
- It emits a `watcher.failed` event.
- It moves on to the next event.

Fix the action, then resolve the card: `waystone resolve <id> --dismiss --note "fixed the pane id"`.

## --check

`waystone watch --check` reads the config and writes nothing:

- It lists every problem in the file, one line each: `waystone watch --check: <code>: <message>`.
- It renders each herdr template against a sample event.
- It runs `herdr agent get <pane>` for each herdr watcher, and reports a pane that fails.

It prints `ok: <n> watchers` and exits 0, or prints the problems and exits 1.

```text
$ waystone watch --check
waystone watch --check: invalid_watcher: watcher "x": argv is fixed text; a template is not allowed in it
waystone watch --check: invalid_watcher: watcher "y": template field "message.text" is not allowed; use event.type, event.cursor, message.id, message.channel, message.by or labels.<key>
```

`watch` counts as a write, so under `WAYSTONE_READONLY` it fails with `read_only`. `watch --check` writes nothing and still works.
