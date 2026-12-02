# Contributing to rookery

Thanks for helping. This guide covers what belongs in rookery, the security rules every change must keep, where code lives, which checks to run, and what a pull request needs. For installing and running rookery, start with the [README](README.md).

## What belongs here

rookery is a local ledger for coding agents: a CLI, a stdio MCP server, a skill, and the written contract for a future server.

- **No dependencies.** The client uses only Node built-ins (`node:` modules) and relative imports. Do not add an npm dependency. Only `client/lib/store.mjs` loads `node:sqlite`.
- **Node 22.13 or later.** `package.json` says so in `engines`. Do not use a newer Node feature without raising that floor.
- **The CLI and the MCP server share one model.** A behavior belongs in `client/lib/`, and both surfaces call it. Do not fork a rule into one surface.
- **Errors have one code each,** thrown with a string literal (`fail('claim_lost', ...)`), and every code is in [docs/errors.md](docs/errors.md).
- **Keep it generic.** rookery stands alone. Examples use neutral names (`example-org`, `team-web`, a CI job, a ticket tracker). Name no outside tool except herdr, Claude Code and Codex.

### Security rules

Every local process runs as the same user, so rookery cannot stop a determined process. These rules keep an agent from doing the wrong thing by accident, and keep text from becoming a command. They are not optional:

- **The MCP server never resolves to `user` by itself.** Without a session id or a profile, its actor is `mcp:<client>`. Only an explicit `as: "user"` acts as the user.
- **Writes are refused under `ROOKERY_READONLY`.** Every write verb and write tool calls the one guard in `client/lib/actor.mjs` before it touches the store. A new write verb or tool must be marked as a write.
- **Only rookery sets `verified`.** A `verified` value from a caller is dropped. A command is verified only when rookery ran it; the MCP server never runs commands.
- **Child environments come from explicit allowlists.** The git lookup and every watcher action get a named list of variables, never `process.env` minus a denylist. `--run` and `tasks run` are the exception on purpose: they run the caller's own command, with the caller's environment.
- **Watcher templates never render free text.** Only ids, the channel, the actor and label values that match a strict charset reach a herdr line. An exec argv takes no templates at all; the event goes to stdin.
- **Nothing a label says becomes a shell command.** `inbox` and `brief` print no command for a source card, and no label value is ever run.
- **`source:<name>` comes only from `--source`.** `--as`, `ROOKERY_PROFILE` and MCP `as` refuse it, and only that source changes its cards' labels.

## Repository layout

| Path | What it holds |
| --- | --- |
| `client/rookery.mjs` | The CLI entry point. |
| `client/mcp.mjs` | The stdio MCP server. |
| `client/lib/` | The model: store, messages, cards, proof, tasks, events, inbox, watchers, the verb table and the MCP tools. |
| `client/test_*.mjs`, `client/testkit.mjs`, `client/herdr-stub.mjs` | The tests, their helpers and a stub herdr. |
| `.agents/skills/rookery/` | The skill, `SKILL.md`. Keep it under 4 KB. |
| `.agents/plugins/marketplace.json` | The Codex marketplace entry for this repo. |
| `.claude-plugin/plugin.json` | The plugin manifest, read by Claude Code and Codex. |
| `.claude-plugin/marketplace.json` | The Claude Code marketplace entry for this repo. |
| `.mcp.json` | Registers the MCP server for both clients. |
| `docs/` | User and contributor docs, one topic for each file, linked from the README. |
| `spec/` | The server contract. See [The server contract](docs/central-server.md). |
| `tools/check-spec.py` | The spec check. |
| `.github/workflows/` | CI: `npm test` on Node 22 and 24 on Linux and macOS, and the spec check. |

## Plugin layout

One manifest serves both clients:

- **`.claude-plugin/plugin.json`** is the only plugin manifest. Codex reads `.codex-plugin/plugin.json` first and falls back to `.claude-plugin/plugin.json`, so the repo ships no `.codex-plugin/`.
- **The skill lives in `.agents/skills/rookery/`.** Codex discovers skills there. Claude Code takes the path from the manifest's `skills` list.
- **`.mcp.json` registers the server for both clients with one entry:**

  ```json
  {
    "mcpServers": {
      "rookery": {
        "command": "node",
        "args": ["-e", "const r='${CLAUDE_PLUGIN_ROOT}';import(require('node:url').pathToFileURL(require('node:path').resolve(r.startsWith('$')?'':r,'client/mcp.mjs')).href)"],
        "cwd": ".",
        "env_vars": ["HOME", "PATH", "ROOKERY_HOME", "ROOKERY_BOARD", "ROOKERY_PROFILE", "ROOKERY_REPO", "ROOKERY_READONLY", "CODEX_SESSION_ID"]
      }
    }
  }
  ```

  Claude Code substitutes `${CLAUDE_PLUGIN_ROOT}` inside the `node -e` launcher string, so the launcher loads `client/mcp.mjs` from the plugin root. Codex leaves the string as is and starts the server with its working directory set to the plugin root; the launcher sees the unexpanded `$`, and resolves `client/mcp.mjs` against the working directory instead. `env_vars` is Codex's allowlist of variables passed to the server; Claude Code ignores it. A new variable the server reads must be added there too.

## Set up

```sh
git clone https://github.com/borkweb/rookery.git
cd rookery
npm test
```

There is nothing to install. Use Node 22.13 or later. Run the CLI from the checkout with `node client/rookery.mjs <verb>`, and point `ROOKERY_HOME` at a temporary folder while you try things, so your own store stays clean.

## Checks

Run these before you open a pull request:

```sh
npm test              # node --test 'client/test_*.mjs'
npm run check:spec    # needs uv
```

| Check | What it covers | When to run it |
| --- | --- | --- |
| `npm test` | Every `client/test_*.mjs`: the store, messages, cards and proof, tasks and `tasks run`, the inbox, the CLI, the MCP server, watchers (with a stub herdr), the package and docs checks, and the two below. | Always. |
| `npm run check:spec` | `tools/check-spec.py`: JSON parses, schemas compile and their references resolve, fixtures validate and can be replayed, both OpenAPI documents validate, every client error code is in the contract's registry, every rule ID and default marker is defined. | When you change `spec/` or add an error code. |
| `client/test_standalone.mjs` (part of `npm test`) | No tracked file names the private toolkit rookery was extracted from, or its workflows. | Always; it runs with `npm test`. |
| `client/test_integration.mjs` (part of `npm test`) | The golden test of the integration surface: each stable command runs under a temporary home, and the shapes of its JSON output are pinned to the integration version. | When you change any output in the [integration API](docs/integrations.md#integration-api). |

The package and docs checks keep the docs honest: every error code the code emits is in [docs/errors.md](docs/errors.md) and nothing else is; every variable the code reads is in [docs/configuration.md](docs/configuration.md); relative links resolve.

### Judging a failing test

Compare with `main` before you blame your change. Run the same test on a clean checkout of the merge-base and note which failures were there already. A pull request owns only the failures it introduces.

## Writing tests

- A test must be able to fail. Before you trust a new test, break the code it covers and see it go red for the reason you expect.
- Test what a caller sees: the CLI's output and exit code, an MCP tool result, the events written. `client/testkit.mjs` runs the real CLI under a temporary home.
- Watcher tests use `client/herdr-stub.mjs`, never a real herdr.

## Changing the contract

- **A rule change, its conformance test and its fixtures go in one change.** Every rule in `spec/rules/behavior.md` has a `Test:` line; a new fixture names the rules it shows.
- **Version bumps follow semver as in [spec/README.md](spec/README.md#versioning-and-the-handshake):** a minor only adds, a patch changes no wire shape, a major forces an upgrade, and 0.x minors stay compatible both ways.
- **The client and the contract change together.** A new client error code goes in `spec/rules/errors.md` in the same change.

## Changing the integration surface

The integration surface has its own version (`INTEGRATION_VERSION` in `client/lib/version.mjs`). A change to any part of it updates three things together:

1. [docs/integrations.md](docs/integrations.md), including the version it states;
2. `client/test_integration.mjs`, whose pinned shapes must match;
3. `INTEGRATION_VERSION`: the major for a change that breaks a tool, the minor for an addition.

## Documentation

- The README covers installing and running. Behavior goes in `docs/`, one topic for each file, linked from the README's [Documentation](README.md#documentation) list.
- Check every command, flag, default and output you document against the code or a real run. A wrong doc is worse than a missing one.
- Use American English, short sentences and tables for reference material.
- A new environment variable goes in [docs/configuration.md](docs/configuration.md); a new error code in [docs/errors.md](docs/errors.md).

## Pull requests

- Keep a pull request to one change. Say what changed, why, and how you checked it.
- Run `npm test`, and `npm run check:spec` when `spec/` changed. Say if you could not run a check.
- Stage files by explicit path. Do not commit `*.db` files, a rookery home or installed npm packages.
- Open pull requests against `main`.

## License

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
