# The local profile

Contract version 0.3.0 adds this profile. The local profile is the part of the contract that the local waystone client serves to the web UI on one machine, from its own store, with `waystone ui`. It is a subset of the server profile, the profile that a central server implements: each operation behaves as the server profile defines it, except for the points below. The rules are R-UI-C1 to R-UI-C10 in `../rules/behavior.md`, and `../vectors/local-access.json` lists the access decisions of R-UI-C2 and R-UI-C3. They are client rules, so the conformance suite does not run them, and the suite never runs against the local profile: it has no test mode (R-UI-C6).

## How the local store maps onto the API

| Point | Server profile | Local profile |
| --- | --- | --- |
| Address | any HTTPS base URL | loopback only, `127.0.0.1` or `::1`, plain HTTP, never port 80; a request to any path, the UI's files included, for any other `Host` gets `403 forbidden` (R-UI-C1, R-UI-C2, DEFAULT D-92) |
| Authentication | a bearer token for each person (R-AUTH-1) | no login and no bearer token, and by default no access token; every write carries `Origin: http://<the checked Host>`, else `403 forbidden`. Started with `--require-token`, every API request, reads and `GET /meta` included, also carries the access token in `Waystone-UI-Token`, else `401 unauthenticated`; that token is new at each start and is delivered once, in the fragment of the URL that `waystone ui` prints or opens; no response carries it (R-UI-C3, DEFAULT D-92) |
| Person | from the token | always `user` (R-UI-C4, DEFAULT D-93) |
| Actors | `<person>` or `<person>/<agent>` | `user` for the local profile `user`; `user/<profile>` for any other local profile, because the local profile grammar has no `/` (R-UI-C4, DEFAULT D-93) |
| Server name in qualified IDs | the canonical name from meta (R-ID-3) | `local`, so IDs read `local:<board>:<id>` (R-UI-C5, DEFAULT D-93) |
| Handshake | R-VER-1 to R-VER-5 | the same: the header is required, and the range is in meta and on every response (R-UI-C6, DEFAULT D-94) |
| Test mode | R-TEST | none: `testMode: false`, and every `/test/` path gets `404 route_not_found` (R-UI-C6, DEFAULT D-94) |
| Capabilities | every name of its version (R-VER-13) | only the names whose operations it serves (R-UI-C6) |
| Browser access | a server that serves the web UI serves it from the API's own origin; no CORS (R-UI-C10, DEFAULT D-95) | the same origin as the UI it serves |
| Release and complete | the holder operations of R-CLAIM-6 and R-TASK-2 | the same, for the request's actor: `user`, or `user/<profile>` with `Waystone-Agent` (R-UI-C4). The credentials are that actor's held-claim record or the `epoch` and `token` in the body, as on a server; no actor, `user` included, releases or completes a claim it does not hold, and there is no break, because the local client has none. A complete needs proof by the same rule as the CLI and every server (R-PROOF-1, `proof_required`), with no bypass and no implicit proof; a `file` proof names a file already in the store, because the profile has no upload. Each is a write, so it needs the `Origin` check, and the access token under `--require-token` (R-UI-C3) (R-UI-C7, DEFAULT D-93, DEFAULT D-94) |
| Read bounds | every read of many records ends a page at 4 MiB and pages on with `next`, `after`, `more` or `cursor`; `GET /refs` takes at most 100 IDs (R-BOUND-1 to R-BOUND-8, DEFAULT D-113) | none of the byte bounds and none of the new paging keys: no `next` or `after` on the task list, the thread read or the link list, no `more` on the link list or the channel page; a task list stops at 500 tasks with `more: true` and no `next`. `GET /refs` takes at most 100 IDs, as on a server: 101 is `400 usage` (R-BOUND-4) |
| Threat model | each server's own | the local store's file permissions are the boundary; the profile must not widen it to a browser page on another origin. By default, other OS users and loopback clients can use it; with `--require-token`, it also keeps out another OS user and a process without the token (DEFAULT D-92) |

## Operations

The local profile serves exactly these operations of `../openapi/sync.yaml`, the ones whose `x-waystone-profiles` lists `local`. Every other operation gets `404 route_not_found` (R-UI-C7). `tools/check-spec.py` checks that this table and the OpenAPI document agree.

| Operation | What the web UI uses it for |
| --- | --- |
| `getMeta` | the range, the server name and the capabilities |
| `getMe` | the person |
| `listBoards` | the board list |
| `getBoard` | one board |
| `boardCounts` | the task and card counts of a board |
| `listChannels` | the channels of a board |
| `readChannel` | a channel page |
| `readThread` | a thread or a card |
| `replyMessage` | a reply |
| `reactMessage` | a reaction |
| `labelMessage` | a label change |
| `resolveItem` | answering or dismissing an inbox item |
| `resolveLinkNotice` | answering or dismissing a link notice |
| `listLinks` | the links of a thread root |
| `listBacklinks` | the links that point at a message |
| `resolveRefs` | the status of a referenced message |
| `listTasks` | the task list |
| `taskHistory` | the history of one task |
| `releaseTask` | releasing a claim that the UI's actor holds (`POST /boards/{b}/tasks/{id}/release`) |
| `completeTask` | completing, with proof, a task that the UI's actor holds (`POST /boards/{b}/tasks/{id}/complete`) |
| `cancelTask` | cancelling a task as its owner's person |
| `getInbox` | the inbox |
| `searchMessages` | search |
| `pullEvents` | live updates |
| `eventsHead` | the head cursor |
| `downloadFile` | an attachment or a proof file |
| `fileExists` | whether a file can be read |

Shared tasks: the local profile does not list `shared-tasks` and serves no `joinTask` and no `finishTask` (R-UI-C6, R-UI-C7). The local client takes shared tasks on its own boards through its CLI and its MCP server only. Its reads show a shared task as the server profile does, with the six keys of R-SHARE-3, and its `releaseTask` and `completeTask` act on the participation of the request's actor (R-SHARE-6). A later version may add the shared-task operations to this profile.
