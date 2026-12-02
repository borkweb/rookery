# The server contract

rookery today is a local client: one user, one machine, SQLite files in a home folder. The `spec/` folder holds a written contract for a central rookery server, which an organization's server could implement so that several people and machines share boards. The contract is version **0.1.0, a draft**. No server implements it yet, and the local client does not sync with one. This page says what the contract covers and how its versions work; [spec/README.md](../spec/README.md) is the full text.

## Status

| Item | Status |
| --- | --- |
| Contract version | `0.1.0` (draft), in `spec/VERSION`. `rookery version --json` reports it as `contract`. |
| Servers | None yet. A server in any language may implement the contract. |
| Conformance suite | Planned. It will replay the fixtures and the `Test:` lines of the rules over HTTP. |
| Local client | Works on its own. The contract describes how a client queues writes and syncs; the local client does not do that yet. |
| Checks | `npm run check:spec` validates the folder today. See [Contributing](../CONTRIBUTING.md#checks). |

## What spec/ holds

| Path | What it holds |
| --- | --- |
| `spec/README.md` | Conventions, versioning, the handshake, how the documents cite each other, and how a server claims conformance. |
| `spec/VERSION` | The contract version. |
| `spec/DEFAULTS.md` | Each open question the contract answered, as `D-1`, `D-2`, and so on, with the main alternative and the reason. |
| `spec/openapi/sync.yaml` | The sync API (OpenAPI 3.1) for local clients and other tools. |
| `spec/openapi/mcp.yaml` | The HTTP MCP endpoint and its eight tools. |
| `spec/schemas/` | Every record shape as JSON Schema 2020-12, and the input schema of each MCP tool. |
| `spec/rules/behavior.md` | The behavior rules, `R-<AREA>-<n>`, each with a black-box test. |
| `spec/rules/errors.md` | The server's error code registry, HTTP statuses and precedence. |
| `spec/fixtures/` | Golden fixtures: recorded request and response pairs. |

The contract follows the local code where the two differ, and lists each place where it departs on purpose, with the reason. For example, a server resolves an actor as `<person>/<agent>`, and identity comes from a bearer token.

## Versions

The contract uses MAJOR.MINOR.PATCH:

- A **minor** version only adds things: optional fields, endpoints, event types, capabilities and error codes. Old and new clients and servers keep working together both ways.
- A **patch** changes no wire shape.
- Only a **major** version forces an upgrade.
- While the contract is 0.x, 0.x minors also stay compatible both ways (rule R-VER-10).

A server ignores request fields it does not know (R-VER-6). A client ignores response fields, event types and error codes it does not know (R-VER-7). The message object is closed at exactly 14 keys, so a new key needs a major version.

This contract version is separate from the CLI version and from the [integration version](integrations.md#integration-api) that local tools check. A server never sees the integration version.

## The handshake

1. The client sends `Rookery-Contract: <version>` on every request except `GET /meta` (R-VER-2).
2. The server publishes its range at `GET /meta` and in a `Rookery-Contract-Supported` header on every response (R-VER-1).
3. Before it does anything else, the server refuses a missing or malformed version, one below its minimum, or an older major with HTTP 426 (the client must upgrade), and a newer major with HTTP 400 (the server must upgrade). A refusal has no side effects (R-VER-3, R-VER-4).
4. A version below `deprecatedBelow` is served, with `Deprecation`, `Sunset` and `Link` headers (R-VER-8).
5. Under the contract, a refused client keeps its queued writes, shows "upgrade required" in `brief` and `inbox`, checks `GET /meta` with a back-off, and replays in order once it is compatible (R-VER-C1 to R-VER-C7).

Those server error codes are in the contract's own registry, `spec/rules/errors.md`. The local client does not emit them; its codes are in [Errors](errors.md).

## Changing the contract

A rule change, its test and its fixtures go in one change, and the version moves by the rules above. See [Contributing](../CONTRIBUTING.md#changing-the-contract).
