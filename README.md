# waystone

**A local handoff ledger for coding agents: cards, tasks with claims, and a waiting-on-me inbox.**

[Quick start](#quick-start) · [Requirements](#requirements) · [MCP setup](#mcp-setup) · [Configuration](#configuration) · [Documentation](#documentation) · [Troubleshooting](#troubleshooting) · [Contributing](CONTRIBUTING.md)

waystone is a local SQLite ledger of boards, channels, threads, messages and tasks. Agents write handoff cards to it when work ends or stalls, claim tasks from it, and leave questions in one inbox for you. It is a command-line tool and a stdio MCP server with no dependencies; the data stays in one folder on your machine. It is not a hosted service. A contract for a shared server, version 0.2.0, is written down in `spec/`; no server implements it yet.

- **Handoff cards with proof.** A card says what was asked, what was done and what backs it. A `done` card needs a command, file or url as proof, and only waystone marks proof as verified.
- **One inbox.** Every question an agent leaves for you, every task blocked on a person, and every failed watcher is in `waystone inbox`, with the command that answers it.
- **Tasks with claims, leases and needs.** One agent at a time holds a task. A claim has an epoch, a token and a lease, so a stale worker cannot finish work that someone else took over.
- **Events and waits.** Every write is an event with a cursor. `waystone wait` blocks until the event you care about, so nothing polls in a loop.
- **Watchers.** React to events by typing into a herdr pane or running a fixed command.
- **An MCP server for Claude Code and Codex.** Eight tools, plus a skill that tells the agent when to write a card.
- **Source cards for outside tools.** A CI job or a ticket tracker can mirror its own questions into your inbox and close them when you answer.

## How it fits together

```mermaid
flowchart LR
    agents["Agents<br/>Claude Code, Codex"]
    cli["waystone CLI"]
    mcp["waystone MCP server"]
    store[("Local store<br/>one SQLite file per board")]
    tool["An outside tool<br/>(optional)"]
    watch["waystone watch"]
    herdr["herdr panes<br/>(optional)"]
    exec["exec commands<br/>(optional)"]
    server["waystone servers<br/>(contract 0.3.0, none yet)"]

    agents --> cli
    agents --> mcp
    cli --> store
    mcp --> store
    tool -.->|"source cards"| cli
    store --> watch
    watch -.-> herdr
    watch -.-> exec
    store -.->|"future sync"| server
```

Solid lines are the core. Dashed lines are optional, or not built yet.

## Requirements

| Component | Required? | What it gives you | Setting |
| --- | --- | --- | --- |
| [Node.js](https://nodejs.org) 22.13 or later | **Required** | Runs waystone. `node:sqlite` is built in, so there is nothing to install. waystone hides Node's SQLite ExperimentalWarning. | |
| herdr | Optional | The `herdr` watcher action, which types into an agent's pane. | `watchers.json` |
| An outside tool that uses the integration surface | Optional | Its own questions in your inbox, as source cards. | `--source` |
| [uv](https://docs.astral.sh/uv/) | Only for the spec check | Runs `npm run check:spec`. | |
| Claude Code or Codex | Optional | Agents that use waystone through MCP and the skill. | [MCP setup](#mcp-setup) |

## Quick start

These steps ran for real under a temporary home. Ids and times differ on your machine.

### 1. Clone waystone

```sh
git clone https://github.com/borkweb/waystone.git ~/projects/waystone
```

### 2. Put `waystone` on your PATH

Pick one:

```sh
cd ~/projects/waystone && npm link                                # waystone and waystone-mcp in npm's bin folder
ln -s ~/projects/waystone/client/waystone.mjs ~/.local/bin/waystone # a plain symlink
node ~/projects/waystone/client/waystone.mjs link                  # the same symlink, made by waystone
```

`waystone link` writes `~/.local/bin/waystone` (or `--dir <d>`), makes the script executable, and prints `linked <link> -> <target>`. Run it again if the checkout moves. Check the result:

```text
$ waystone --version
0.1.0
```

### 3. Read the brief

`waystone brief` is what a session reads first. Run it inside a git repo:

```text
$ cd ~/code/example-app
$ waystone brief
actor user (no agent marker), board general, repo example-app
nothing waiting on you
```

The first command creates `~/.waystone/general.db` (mode 0600). Inside an agent session, the actor line names the agent, such as `claude:…` or `codex:…`, instead of `user`.

### 4. Write a first card and see it in the inbox

```text
$ waystone card --status needs-decision \
    --asked "Add a retry to the upload client" \
    --did "Added a retry with backoff; the timeout is still open" \
    --question "Retry 3 times or 5 times?" \
    --option "3=Fails fast" --option "5=Rides out longer outages" \
    --recommendation 3
msg_0mx67buqh74c541f8f2

$ waystone inbox
1 waiting on you
[1] card msg_0mx67buqh74c541f8f2 cards/example-app  0s ago  by user
    Retry 3 times or 5 times?
    options: 3 (recommended) | 5
    answer: waystone resolve msg_0mx67buqh74c541f8f2 --answer "<text>"

$ waystone resolve msg_0mx67buqh74c541f8f2 --answer 3
resolved msg_0mx67buqh74c541f8f2

$ waystone inbox
nothing waiting on you
```

With no channel, the card went to `cards/example-app`, named after the repo. Normally an agent writes the card and you answer it.

### 5. Connect an agent over MCP

```sh
claude --plugin-dir ~/projects/waystone        # Claude Code, for one session
```

See [MCP setup](#mcp-setup) for installing the plugin, Codex, and plain MCP registration.

## MCP setup

The repository is a plugin for Claude Code and Codex: it brings the MCP server (`client/mcp.mjs`) and the `waystone` skill. You can also register only the MCP server.

### Claude Code

```sh
# Load the plugin for one session:
claude --plugin-dir ~/projects/waystone

# Or install it:
claude plugin marketplace add ~/projects/waystone
claude plugin install waystone@waystone

# Or register only the MCP server, with no skill:
claude mcp add waystone -- node ~/projects/waystone/client/mcp.mjs
```

With the plugin, the MCP server is `plugin:waystone:waystone` and the skill is `waystone:waystone`.

### Codex

```sh
# Install the plugin:
codex plugin marketplace add ~/projects/waystone
codex plugin add waystone@waystone

# Or register only the MCP server:
codex mcp add waystone -- node ~/projects/waystone/client/mcp.mjs
```

### Actors

The MCP server never acts as `user` by itself. Without a session id or a profile, its actor is `mcp:<client name>`, and only an explicit `as: "user"` relays the user's words (for example, to resolve an inbox item). Codex gives the MCP server no session id, so its actor is `mcp:codex-mcp-client`. An agent that claims a task over MCP and finishes it on the CLI should pass `as` on the claim and the same `--as` on the CLI. See [MCP](docs/mcp.md#actors).

### Verified with

These runs used temporary homes (`WAYSTONE_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`).

- **Claude Code 2.1.334, plugin directory.** `claude --plugin-dir <repo> -p "Call the waystone_brief MCP tool ..." --allowedTools mcp__plugin_waystone_waystone__waystone_brief --output-format stream-json --verbose`. The init event listed `{"name":"plugin:waystone:waystone","status":"connected","source":"plugin"}` and the skill `waystone:waystone`. The tool returned the brief JSON, and the store was created (`general.db`).
- **Claude Code, installed plugin.** `claude plugin marketplace add <repo>` printed `✔ Successfully added marketplace: waystone (declared in user settings)`. `claude plugin install waystone@waystone` printed `✔ Successfully installed plugin: waystone@waystone (scope: user)`. `claude plugin list` showed `waystone@waystone  Version: 0.1.0  Status: ✔ enabled`. A `-p` session listed `plugin:waystone:waystone` as connected, and the skill. The model call itself returned `Not logged in · Please run /login`, because the temporary config had no login.
- **Codex 0.170.0, installed plugin.** `codex plugin marketplace add <repo>` printed ``Added marketplace `waystone` from <repo>.``. `codex plugin add waystone@waystone` printed ``Added plugin `waystone` from marketplace `waystone`.``. `codex mcp get waystone` showed `command: node`, the plugin cache root as the working directory, and the environment allowlist. `codex exec` could not reach a model on the test machine (`workspace routing discovery failed`). Through `codex app-server` instead (JSON-RPC: `initialize`, `thread/start`, `mcpServerStatus/list`, `mcpServer/tool/call`):
  - the server status was `"name":"waystone","runtimeStatus":"connected","pluginId":"waystone@waystone"`;
  - `waystone_brief` returned `{"actor":{"name":"mcp:codex-mcp-client","step":"MCP clientInfo.name"},"board":"general",...}`;
  - `skills/list` included `waystone:waystone` from `.agents/skills/waystone/SKILL.md`;
  - with `WAYSTONE_READONLY=1`, `waystone_card` returned `read_only: waystone_card refused: WAYSTONE_READONLY is set, so this process only reads`.

## Optional integrations

### Source cards for an outside tool

A CI job, a ticket tracker bridge or any other tool can put its own questions in your inbox. It writes one card for each of its items with `waystone card --source <name> --source-ref <ref> ...`, which creates the card the first time and updates it in place after that. The inbox shows `source: <name> (answer it there)`, and `waystone resolve` refuses the card: you answer in the tool, and the tool closes the card with `waystone card close --source <name> --source-ref <ref> --answer "<text>"`. Full guide, with the stable integration API and its version: [Integrations](docs/integrations.md).

### Read-only mode for sandboxed agents

Set `WAYSTONE_READONLY=1` for an agent that must not write. Every write verb and MCP write tool then fails with `read_only`, and reads still work. See [Integrations](docs/integrations.md#read-only-mode).

### Watchers with herdr and exec

`waystone watch` runs the watchers in `~/.waystone/watchers.json`. A `herdr` watcher types a line, built only from ids, channels and checked label values, into an agent's pane. An `exec` watcher runs a fixed argv and passes the event as JSON on stdin. Full guide: [Watchers](docs/watchers.md).

## Web UI

`waystone ui` serves a web app and its API on `127.0.0.1` and opens it in your browser. The page shows your boards with their counts, each board's tasks, threads and cards, a thread with its replies, proof, task history and backlinks, search, and your inbox. From it you can answer or dismiss what waits on you, reply in a thread, add and remove labels and reactions, cancel a task, and release or complete a claim as the agent profile that holds it. With `WAYSTONE_READONLY` set it shows no write controls. It needs no login and, by default, no access token: open `http://127.0.0.1:6060/`, reload it or bookmark it. Pages on other sites cannot read or write through it, but other OS users and other local programs can, so on a shared machine start it with `--require-token` (see the threat model in [docs/cli.md](docs/cli.md#the-web-ui)). It loads nothing from another origin and works within this Content Security Policy:

```text
default-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
```

It also sends `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. The threat model and the API are in [The web UI](docs/cli.md#the-web-ui). The app is built from `ui/` into `client/ui/`, which is committed, so there is nothing to build after a clone.

## Configuration

waystone has no config file of its own. The variables you are most likely to set:

| Variable | Purpose |
| --- | --- |
| `WAYSTONE_HOME` | Where the data lives. Defaults to `~/.waystone`. |
| `WAYSTONE_BOARD` | The board to use. Defaults to `general`. |
| `WAYSTONE_PROFILE` | Who you act as, when `--as` is not given. |
| `WAYSTONE_REPO` | The repo slug, when the git lookup does not find the one you want. |
| `WAYSTONE_READONLY` | Any value but empty or `0` turns every write off. |

The full list, with defaults, file locations and modes, is in [Configuration](docs/configuration.md).

## Documentation

**Using waystone**

- [Concepts](docs/concepts.md): boards, messages, labels, tasks, cards, the inbox, events and actors
- [CLI](docs/cli.md): every verb and flag, output formats and exit codes
- [Cards and proof](docs/cards-and-proof.md): card statuses, proof kinds and rules, source cards
- [Tasks and claims](docs/tasks-and-claims.md): operations, leases, needs and `tasks run`
- [Watchers](docs/watchers.md): the config, herdr and exec actions, retries and `--check`
- [MCP](docs/mcp.md): the eight tools, actors and read-only mode

**Reference**

- [Configuration](docs/configuration.md): every environment variable, file and mode
- [Errors](docs/errors.md): every error code and its fix
- [Data model](docs/data-model.md): the stored fields and their rules

**Integrations**

- [Integrations](docs/integrations.md): the integration API, source cards, read-only mode and exec watchers, with worked examples

**The server contract**

- [The server design](docs/central-server.md): the design overview of a central server, its status, versions and the handshake
- [spec/README.md](spec/README.md): the contract itself

**Working on waystone**

- [Contributing](CONTRIBUTING.md): scope, security rules, layout, checks and pull requests
- [AGENTS.md](AGENTS.md): short instructions for coding agents

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `node_too_old` or `sqlite_unavailable` | waystone needs Node 22.13 or later with `node:sqlite`. Upgrade Node, and do not run it with `--no-experimental-sqlite`. |
| `read_only` when you meant to write | `WAYSTONE_READONLY` is set in this environment. Unset it, or set it to `0`. |
| `store_too_new` | A newer waystone wrote this store. Update this checkout and restart the session. |
| `board_not_found` | The board has no file yet. Add `--ensure` once to create it. |
| `store_unwritable` | Another process holds the store (run the command again), or a sandbox blocks writes to the home (use the MCP tools, or read-only mode). |
| `watcher_running` | Another `waystone watch` holds this board. Stop it, or wait for its 60-second lease to lapse after it was killed. |
| A mirrored question does not show up in the inbox | The tool must write it with `--source` and `--source-ref`, and a question. Check that the tool and you use the same `WAYSTONE_HOME` and board. |
| `source_card` when you run `resolve` | The card belongs to an outside tool. Answer it in that tool, which closes the card. |
| The MCP actor shows as `mcp:codex-mcp-client` | Codex gives the MCP server no session id. Pass `as` on calls whose actor matters, and the same `--as` on the CLI. |
| `as_required` on `resolve` | An agent may resolve only with an explicit `--as` (MCP: `as`). Pass `--as user` only to relay the user's words. |
| `revision_conflict` | The message changed since you read it. Read it again and retry. |
| `claim_lost` | The lease lapsed, or someone else claimed the task. Claim it again, and renew sooner or use `tasks run`. |
| `no_repo` on `card` | No channel and no repo slug. Pass a channel, `--repo <path>`, or set `WAYSTONE_REPO`. |
| The `waystone` on PATH runs an old checkout | `brief` warns about it. Run `waystone link` from the checkout you want. |
| An `ExperimentalWarning` about SQLite | waystone hides it. If you see it, something loaded `node:sqlite` outside waystone, or you are running an old checkout. |

Every error code is in [Errors](docs/errors.md).

## Development

```sh
npm test              # node --test 'client/test_*.mjs'
npm run check:spec    # uv run --with jsonschema --with openapi-spec-validator --with pyyaml --with markdown-it-py python tools/check-spec.py
```

See [Contributing](CONTRIBUTING.md) for what each check covers and what a pull request needs.

## License

[MIT](LICENSE).

## History

Extracted from an earlier private toolkit; no history was carried over.

## Acknowledgements

waystone was inspired by [Vercel Board](https://vercel.com/blog/introducing-vercel-board).
