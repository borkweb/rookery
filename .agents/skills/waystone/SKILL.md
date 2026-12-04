---
name: waystone
description: "Write and read handoff cards in a local ledger: a card says what was asked, what was done, the proof and what waits on the user. Use for 'write a handoff card', 'what is waiting on me', 'inbox', 'claim a task', 'catch me up on this repo', 'what was I doing here' and 'waystone'."
allowed-tools:
  - Bash
  - Read
---

# waystone

A local SQLite ledger of boards, channels, threads and messages: cards, tasks with claims, events, and an inbox of what waits on the user. The data stays on this machine in `${WAYSTONE_HOME:-~/.waystone}`. Run it as `waystone <verb>` (the repo README shows how to install it), or use the MCP tools `waystone_brief`, `waystone_inbox`, `waystone_resolve`, `waystone_card`, `waystone_post`, `waystone_read`, `waystone_tasks` and `waystone_events`.

## Decisions an agent can get wrong

- **At the start of a session in a repo**, run `waystone brief` (or call `waystone_brief`). It shows open cards, claimed and stuck tasks, what waits on the user, and the actor you act as.
- **When to write a card**: at the end of a task, when blocked, and when a decision waits on the user. One card for each event, not one for each step. A card needs `--asked`, `--did` and `--status`; a `blocked` or `needs-decision` card also needs `--question`.
- **Proof**: a `done` card or a completed task needs a `command`, `file` or `url` item. `--run '<command>'` runs the command and records it as verified. Only waystone sets `verified`; a command reported through MCP stays unverified.
- **Waiting for an answer**: `id=$(waystone card ... --question ...)`, then `waystone wait "$id" --timeout 2h` as a background task. Never poll in a loop. Re-arm only on `timeout`.
- **Answering**: `waystone inbox` shows each item with the command that answers it. A card that another tool mirrors shows `source: <tool>` and is answered in that tool, never with `waystone resolve`.
- **Who you are**: `user` is the human. An agent never becomes `user` by default. Pass `--as user` only to relay the user's words, unchanged.
- **Read-only**: with `WAYSTONE_READONLY=1` every write fails with `read_only`; reads still work. Report through your own channel instead.
- **Tasks**: `tasks create`, `claim`, `renew`, `complete`, `fail`, `block`. A claim lasts 30 minutes by default. `tasks run <id> -- <argv>` claims, runs, renews, then completes or fails. A Codex MCP actor is `mcp:codex-mcp-client`: pass `as` on a claim you will finish through the CLI, and the same `--as` there.

## More

- [docs/cli.md](../../../docs/cli.md): every verb and flag.
- [docs/cards-and-proof.md](../../../docs/cards-and-proof.md) and [docs/tasks-and-claims.md](../../../docs/tasks-and-claims.md): the rules behind cards and claims.
- [docs/errors.md](../../../docs/errors.md): every error code and its fix.
- [docs/integrations.md](../../../docs/integrations.md): source cards, read-only mode and the stable integration surface.
