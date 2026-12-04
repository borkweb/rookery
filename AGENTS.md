# Instructions for coding agents

waystone is a local handoff ledger for coding agents: a CLI (`client/waystone.mjs`), a stdio MCP server (`client/mcp.mjs`), a skill (`.agents/skills/waystone/SKILL.md`) and a server contract (`spec/`). Read [CONTRIBUTING.md](CONTRIBUTING.md) before a change; this page is the short version.

## Layout

- `client/lib/`: the model. The CLI verb table is `verbs.mjs`, the MCP tools are `tools.mjs`, and only `store.mjs` loads `node:sqlite`.
- `client/test_*.mjs`: the tests, run under temporary homes through `client/testkit.mjs`.
- `docs/`: user docs. [docs/errors.md](docs/errors.md) is the one list of error codes; [docs/configuration.md](docs/configuration.md) the one list of variables.
- `spec/` and `tools/check-spec.py`: the server contract and its check.

## Checks

```sh
npm test              # every client/test_*.mjs
npm run check:spec    # when spec/ or an error code changes; needs uv
npm run ui:build && npm run ui:test   # when ui/ changes; needs npm ci --prefix ui
```

Run the CLI from the checkout with `node client/waystone.mjs <verb>`, and set `WAYSTONE_HOME` to a temporary folder so you never write to the user's own store.

## Rules

- **No dependencies.** Node built-ins and relative imports only. Node 22.13 or later. The web app in `ui/` is the one exception, with its own `package.json`; its build output in `client/ui/` is committed, and `npm run ui:build` regenerates it and the bundle's notices.
- **Keep the security rules** in [CONTRIBUTING.md](CONTRIBUTING.md#security-rules): the MCP server never acts as `user` by itself; writes are refused under `WAYSTONE_READONLY`; only waystone sets `verified`; child environments come from allowlists; watcher templates never render free text; nothing a label says becomes a shell command.
- **Errors:** throw with a string-literal code, and add a new code to `docs/errors.md` and `spec/rules/errors.md` in the same change.
- **Integration surface:** a change to it updates `docs/integrations.md`, `client/test_integration.mjs` and the integration version in `client/lib/version.mjs` together.
- **Standalone words:** waystone stands alone. Do not name the private toolkit it came from, its workflows or its paths, and do not name outside tools other than herdr, Claude Code and Codex. Use neutral examples. `client/test_standalone.mjs` checks every tracked file.
- **Docs:** check every command, flag, default and output against the code or a real run.
- **Do not commit or push unless asked.** Stage files by explicit path.
