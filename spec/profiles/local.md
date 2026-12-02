# The local profile

Contract version 0.3.0 adds this profile. The local profile is the part of the contract that the local rookery client serves to the web UI on one machine, from its own store, with `rookery ui`. It is a subset of the server profile, the profile that a central server implements: each operation behaves as the server profile defines it, except for the points below. The rules are R-UI-C1 to R-UI-C10 in `../rules/behavior.md`. They are client rules, so the conformance suite does not run them, and the suite never runs against the local profile: it has no test mode (R-UI-C6).

## How the local store maps onto the API

| Point | Server profile | Local profile |
| --- | --- | --- |
| Address | any HTTPS base URL | loopback only, `127.0.0.1` or `::1`, plain HTTP; a request for any other `Host` gets `403 forbidden` (R-UI-C1, R-UI-C2, DEFAULT D-92) |
| Authentication | a bearer token for each person (R-AUTH-1) | no login and no bearer token; every write carries the write token of the served page in `Rookery-UI-Token` and the profile's own `Origin` (R-UI-C3, DEFAULT D-92) |
| Person | from the token | always `user` (R-UI-C4, DEFAULT D-93) |
| Actors | `<person>` or `<person>/<agent>` | `user` for the local profile `user`; `user/<profile>` for any other local profile, because the local profile grammar has no `/` (R-UI-C4, DEFAULT D-93) |
| Server name in qualified IDs | the canonical name from meta (R-ID-3) | `local`, so IDs read `local:<board>:<id>` (R-UI-C5, DEFAULT D-93) |
| Handshake | R-VER-1 to R-VER-5 | the same: the header is required, and the range is in meta and on every response (R-UI-C6, DEFAULT D-94) |
| Test mode | R-TEST | none: `testMode: false`, and every `/test/` path gets `404 route_not_found` (R-UI-C6, DEFAULT D-94) |
| Capabilities | every name of its version (R-VER-13) | only the names whose operations it serves (R-UI-C6) |
| Browser access | a server that serves the web UI serves it from the API's own origin; no CORS (R-UI-C10, DEFAULT D-95) | the same origin as the UI it serves |

## Operations

The local profile serves exactly these operations of `../openapi/sync.yaml`, the ones whose `x-rookery-profiles` lists `local`. Every other operation gets `404 route_not_found` (R-UI-C7). `tools/check-spec.py` checks that this table and the OpenAPI document agree.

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
| `cancelTask` | cancelling a task as its owner's person |
| `getInbox` | the inbox |
| `searchMessages` | search |
| `pullEvents` | live updates |
| `eventsHead` | the head cursor |
| `downloadFile` | an attachment or a proof file |
| `fileExists` | whether a file can be read |
