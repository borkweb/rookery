# The server design

waystone today is a local client: one user, one machine, SQLite files in a home folder. This page is the public design overview of a central waystone server, which an organization could run so that several people and machines share boards. It states the decisions that the server contract in `spec/` builds on, how work reaches a server, and the questions the contract had to answer. [spec/README.md](../spec/README.md) is the contract itself. The contract cites this page as "design overview", by section name, by decision number or by question number (Q1, Q2, ...).

The contract is version **0.4.0**. It adds a board snapshot to 0.3.0, which added shared tasks, search and views for a web UI, the local profile, and the client's routing rules to 0.2.0, the first version a server can implement. A newer server still serves the older clients. The 0.1.0 draft that came before them is withdrawn, and no server may list it. The local client sends routed writes to a server and pulls the boards it syncs into a local copy. [spec/CHANGES.md](../spec/CHANGES.md) lists what changed.

## Status

| Item | Status |
| --- | --- |
| Contract version | `0.4.0`, in `spec/VERSION`, with `minimum` 0.2.0. `waystone version --json` reports it as `contract`. The 0.1.0 draft is withdrawn. |
| Servers | `server-node/`, not deployed: it runs in CI and on a developer's machine. It serves the sync API, the MCP endpoint, the board snapshot and, since wave 4, shared tasks, and its meta lists every capability of 0.4.0, `shared-tasks` included. See [server-node/README.md](../server-node/README.md). A server in any language may implement the contract. |
| Conformance suite | In `conformance/`. It replays every fixture over HTTP and runs the start-up checks, the production-start checks and the concurrency probes. The rule tests from the `Test:` lines are pending; `conformance/coverage.json` counts them. CI runs it against server-node, on the fixtures of the parts that have landed. See [conformance/README.md](../conformance/README.md). |
| Local client | Works on its own, and with a routing config sends a routed project's writes to its server: one outbox for each server, `sync`, `outbox`, and the routing and server state in `brief` (wave 2, slice W2-1). `sync` also pulls each synced board into a local copy of the server, which `read <server>:<board>:<id>`, `inbox` and `brief` show offline with its age; `follow` and `unfollow` change the synced set (slice W2-2; see [CLI: Servers](cli.md#servers)). The MCP server sends its writes to a server too, and reads a server thread from the copy (follow-ups, Part B; see [MCP: Server boards](mcp.md#server-boards)). Not done yet: the web UI over a server or its copy, attachments, proof files, `--run`, `tasks run`, linked cards on boards that are not synced, and watcher events from a server. |
| Checks | `npm run check:spec` validates the folder today. See [Contributing](../CONTRIBUTING.md#checks). |

## Goal

People and their agents on different machines coordinate through shared waystone servers. A person can use more than one server: for example, their employer's server for company projects and a second server for an open-source group. One server holds many boards, one for each team. Each machine keeps a local waystone that works offline. Two agents never do the same task at the same time.

Each project goes to at most one server, which its git remote decides. Each card goes to exactly one board on that server: the board of the team that owns the card. A project that the person did not list stays on their machine.

## Decisions

1. **Local first.** The local waystone stays the default. Personal work never leaves the machine.
2. **Only listed projects go to a server.** The person lists them in their own config.
3. **More than one server.** A person can use any number of servers at the same time.
4. **The git remote picks the server.** The project's git remote URL identifies the project, and the person's config maps it to one server.
5. **One project, one server.** A project goes to exactly one server, never to two.
6. **Team boards.** One server holds many boards, one for each team. No team runs a server for each repo. Some repos are shared by several teams; others belong to one team.
7. **A checkout setting or a card label picks the board.** On a shared repo, each team's cards go to that team's board. So a project can send work to more than one board on its one server, one board for each team.
8. **One card, one board.** Each card lives on exactly one board, the board of the team that owns it. It is claimed there.
9. **Links between boards.** A card can link to cards on other boards, with IDs that name the server and the board. Dependencies can cross boards on the same server. `inbox` and watchers tell you when a linked card changes. A link always carries the linked card's status. The full card is readable where permissions allow it.
10. **Selective sync.** A machine's local copy syncs only the boards that the person works on, plus the cards that the person linked to. It never syncs the whole server.
11. **Offline cards and the outbox.** A person can create and update cards offline. The outbox sends them when the server is reachable. Claims still need the server.
12. **Storage.** The local store stays SQLite. A server uses the database its operator chooses, such as MySQL or Postgres.
13. **The contract is the product.** The server API is a written contract, not one server's code. Any server that passes the conformance suite is a valid waystone server.
14. **Any language.** A server can be written in PHP, Node, Rust or another language, and run on ordinary hosting. No rule needs a long-running process.
15. **Version handshake.** A client must run a compatible contract version before a server lets it communicate, so a server update never leaves connected clients talking to it wrongly. See [Contract versions and the handshake](#contract-versions-and-the-handshake).

In short: each machine keeps its local waystone. The person lists shared projects in their own config, by git remote, and each listed project names one server. On that server, each card goes to one team board. Each server is the one source of truth for its boards, and each machine keeps a partial copy of each server plus one outbox for each server. Most writes work offline. Claims need a connection: the server that holds a task is the only place that grants, renews and ends a claim on it. Because a project goes to one server only, and a card lives on one board only, there is always exactly one place that decides.

## Servers and boards

### Team boards

One server holds many boards. Each board belongs to one team. A team does not run its own server, and no repo has its own board by default.

| Repo kind | Example | Where its cards go |
| --- | --- | --- |
| Shared by several teams | `example-org/web`, used by `team-web` and `team-api` | Each team's cards go to that team's board |
| Owned by one team | `example-org/billing`, owned by `team-billing` | All cards go to the owning team's board |

### How the board is picked

The git remote picks the server (see [Which work goes to a server](#which-work-goes-to-a-server)). The board on that server comes from the first of these that is set:

1. **A label on the card**, for example `board=team-web`. An agent or a person sets it for one card.
2. **A project setting in the checkout**, the default for every card from that checkout: the git config value `waystone.board`, which is never committed (Q6). On a shared repo, each person sets their own team's board. On a single-team repo, each person's config can name the team's board as the project's default.
3. **A default board in the person's config** for that project.

If none of these is set, waystone does not guess. The card stays local, and `brief` says which setting is missing.

The board setting can only choose a board on the server that the remote already picked. A setting or a label can never choose a server, so a file in a repo can never send work to a server that the person did not list.

### One card, one board

Each card lives on exactly one board, the board of the team that owns it. It is claimed, completed and resolved there. To move a card to another team's board, a person uses an explicit move operation on the server. The move keeps the card's history and leaves a link at the old place. waystone never copies a card to a second board.

### Links between boards

A card can link to cards on other boards. Links use IDs that name the server and the board: `<server>:<board>:<id>`, for example `example:team-web:msg_0mx5…`.

#### Dependencies can cross boards on the same server

A link can point to any board on the same server. A task's needs can also name a task on another board of the same server. The server checks these dependencies, because all of its boards are in one store.

#### Other servers

A card cannot link to a card on another server, and dependencies cannot cross servers. Cross-server links are out of scope.

#### Status on every link

A link always shows the linked card's current status, for example `ready`, `claimed`, `blocked` or `completed`.

#### Full card where permitted

When the person can read the linked board, waystone shows the full linked card. When the server's permissions do not allow it, the link shows a stub with only the ID, the board and the status. On a server where everyone reads every board, the stub is only a fallback.

#### Change notices

When a linked card changes status, the person's `inbox` shows an item, and a watcher can react to it. For example: a card on another team's board that yours depends on moved to `completed`.

## Which work goes to a server

The project decides which server gets the work, and the project is its git remote. The person's own config lists the shared projects. Every other project is personal, and its work never leaves the machine.

### The routing config

The config is in the person's waystone home. It is personal state and is never committed to a repo. It holds:

- **servers:** each with a name, a URL, and a reference to its login token (never the token itself);
- **projects:** each with one or more remote keys, one server, and an optional default board;
- **pins** (optional): a checkout path and the remote key to use for it, for a checkout that has no usable remote.

Example (shape only; the hosts are not real):

```json
{
  "servers": {
    "example": { "url": "https://waystone.example.test/", "token": "keychain:waystone-example" },
    "group":   { "url": "https://waystone.group.example.test/", "token": "keychain:waystone-group" }
  },
  "projects": [
    { "remotes": ["git.example.test/example-org/web"],     "server": "example" },
    { "remotes": ["git.example.test/example-org/billing"], "server": "example", "board": "team-billing" },
    { "remotes": ["github.com/some-group/shared-tool"],    "server": "group", "board": "tools" }
  ],
  "pins": [
    { "path": "/srv/checkouts/web-mirror", "remote": "git.example.test/example-org/web" }
  ]
}
```

In this example, `example-org/web` has no default board, because several teams share it, so each checkout sets its own team's board. `example-org/billing` belongs to one team, so its entry names that board.

### The remote key

waystone turns a git remote URL into a remote key, so that the same repo gives the same key on every machine:

1. Remove the scheme (`https://`, `ssh://`, `git://`) and the `git@host:` form. Use `host/path`.
2. Remove any user name, password or token from the URL. Never store them.
3. Write the host in lowercase. Remove a port that is the default for the scheme.
4. Remove a trailing `.git` and a trailing `/`.

So `git@github.com:Org/Repo.git` and `https://github.com/Org/Repo` both give `github.com/Org/Repo`. The path keeps its case, so `github.com/org/repo` is a different key; a person whose machines spell one repo two ways lists both keys (Q4). A local path or a `file` URL has no key, because it differs between machines. R-ROUTE-C1 gives every step, and `spec/vectors/remote-keys.json` gives the cases, credentials, ports, IPv6 hosts and the scp-like form included.

### How the client finds the remote key for a write

1. waystone finds the checkout of the write: the current directory, or the checkout that the writing tool names.
2. If a pin matches that checkout path, waystone uses the pin's remote key.
3. Otherwise, waystone reads the URL of the remote named `origin` from the main checkout's git config, after git's `url.<base>.insteadOf` rewrites, as `git remote get-url origin` prints it. All worktrees of a repo share that config, so they get the same key. No other remote is read (Q5): a checkout whose `origin` does not name the project uses a pin.
4. If the checkout has no `origin` and no pin, the write has no remote key.

Only these sources set the remote key. An environment variable, a flag or a file in the repo cannot change it. `WAYSTONE_REPO` still changes only the display slug (the `repo` label).

### Routing rules

1. If the remote key matches a listed project, the write goes to that project's server, through that server's outbox. The board comes from [How the board is picked](#how-the-board-is-picked).
2. If the remote key matches no listed project, the write stays local.
3. If the write has no remote key, it stays local.
4. If the server is known but no board is set, the write stays local, and `brief` says so.
5. A tool that writes on behalf of a checkout, such as a source card writer, follows the same rules for that checkout.
6. waystone never moves a message from local to a server on its own. To share older local work, a person runs an explicit command that copies the message to a board on the server of that message's project, never to a different server.
7. A person can send a write with no project to a board on purpose, with an explicit flag that names `<server>:<board>`. The server must be in the config.
8. waystone refuses an explicit board that names a different server from the one the write's project routes to. A project's work goes to one server only.

### Rules that keep work in the right place

- **Fail closed.** If waystone cannot find a remote key or a board, the write stays local. If the routing config is missing or not valid, everything stays local, and `brief` says so.
- **One project, one server, enforced.** A remote key can appear in only one project entry, and each entry names one server. If the config breaks this rule, waystone treats the whole config as not valid, and everything stays local until the person fixes it.
- **A repo cannot pick a server.** Nothing inside a repo can add the repo to the config or choose a server. A checkout setting can choose only a board, on the server that the person's config already picked.
- **Show the destination.** Each write result and each `inbox` and `brief` item shows where it lives: `local` or `<server>:<board>`.
- **A changed remote changes the route.** waystone reads the remote key for each write. `brief` shows the key and the board for the current checkout, so a change is visible.
- **Forks need their own entry.** A fork has its own remote URL. If work on a fork belongs to the upstream project, the person adds the fork's key to that project's `remotes` list.
- **Removing a project from the config stops new writes.** Data already on the server stays there.
- **Offline writes keep their route.** A write for a shared project waits in its server's outbox while that server is unreachable. It never falls back to local storage or to another server.

### Repos without a usable remote

Some checkouts have no remote that names the real project, for example a working copy synced from another machine with no upstream. A pin in the person's config gives such a checkout its remote key. A pin names one checkout's top-level directory; it does not cover other worktrees of the same repo. Without a pin, its work stays local.

The routing rules are R-ROUTE-C1 to R-ROUTE-C10 in `spec/rules/behavior.md`. Routing happens on the machine, so a server never sees a remote key, and the conformance suite does not test it. No repo file takes part in routing in this version (Q8).

## Multiple servers

### What a person sees

A person works with one local waystone and any number of servers. `inbox` and `brief` merge items from all of them, and each item shows where it comes from: `local`, or the server and board. A filter limits the view to one source.

When a server is unreachable, waystone still shows the items from its local copy, with the time of the last sync. The other sources stay fully usable.

### Per-server state

Each server has its own state on the machine. No state is shared between servers:

| State | Why it is separate |
| --- | --- |
| Login token, kept in the system keychain and named in the config | Each server has its own accounts |
| Partial copy of the server | Each server's event cursors are a separate sequence |
| Outbox, inside the server's copy | A server that is down must not block writes to another server |
| Event cursor for each synced board, inside the server's copy | Each server has its own event order |
| Proof and permission policy, read from the server | Each organization sets its own rules |

Personal channels stay in today's local board files. They are not a server and need no token.

### Identity on each server

A person logs in to each server separately and can have a different account name on each one. waystone records each agent under the person's account on that server, for example `alice/claude:1a2b3c4d` on one server and `asmith/claude:1a2b3c4d` on another. The server, not the client, sets the account on each write.

### Identifiers

A message ID is unique only on its own server. So every ID that leaves its source carries its server and board:

- A server item is written as `<server>:<board>:<id>`. A local item keeps its plain ID.
- `read`, `resolve`, `tasks`, `inbox` and the MCP tools accept the qualified form.
- An answer command that `inbox` prints uses the qualified form, so it reaches the right server and board.
- A reply or a reaction goes to the server and board of the message that it answers.
- Links and needs follow [Links between boards](#links-between-boards): any board on the same server, never another server.

### Claims with more than one server

Each server grants claims only on its own tasks. Because a project goes to one server and a card lives on one board, a task exists in exactly one place, and two servers never need to agree about a claim. An agent can hold claims on several boards and several servers at the same time.

### Watchers with more than one server

A local watcher names the source that it listens to: `local`, a server, or a server and board. The default is `local`. A watcher for one server never fires on events from another server, so one organization's server cannot start an action that the person set up for another's work. If a server is unreachable, its watchers wait, and the other watchers continue.

### Moving work between sources

- waystone never copies a message from one server to another.
- Sharing copies local work to a board on the server of its project only.
- A move between boards on one server is a server operation that keeps the card's history (see [One card, one board](#one-card-one-board)).
- To move work between organizations, a person does it by hand: read it on one side and write it on the other. This step is deliberate, so that work never moves between organizations by accident.

### Login problems

If a token for a server is missing, expired or refused, writes for that server wait in its outbox, and `brief` shows the problem with the command to log in again. They never fall back to local storage or to another server. Reads use the last copy.

### Removing a server from the config

New writes for its projects then stay local, because their remote keys no longer match a listed server. Its local copy stays readable until the person deletes it with an explicit command. waystone does not send the copy anywhere.

## Identity and permissions

Today an actor is the name that the process gives: `--as`, `WAYSTONE_PROFILE`, a session variable or the MCP client name. That is safe only because every process runs as one person on one machine. Locally, by convention, only `user` resolves an inbox item.

Each server needs:

- authentication for each person, for example a token that the organization's login issues;
- agent names under a person, set by the server (see [Identity on each server](#identity-on-each-server));
- permissions for each board: read, write, claim and resolve. On a server where everyone reads every board, write, claim and resolve can still be limited to a board's team;
- a rule for who may answer an inbox item: only the person that an item is for (or a named group).

## Sync model

All of this section applies to each server separately.

### What a machine syncs

A machine never syncs a whole server. Its copy of a server holds only:

- **The boards that the person works on:** the boards that the person's checkouts and config name, plus any board that the person follows by hand.
- **The cards that the person links to.** For each linked card on a board outside the machine's synced set, the copy keeps that card and its status, and updates them when the card changes.

A person can stop following a board. The copy then drops that board's cards, except the cards that the person still links to.

### Writes

1. A local write for a shared project goes into that project's server outbox, with its idempotency key. This includes card creation and updates made offline.
2. When the server is reachable, the outbox sends each write to it in order.
3. The server applies the write, gives it a server cursor and returns the stored message.
4. If the server already has that idempotency key, it returns the stored result instead of writing again (a create returns the object as it is stored now). No duplicate is made.
5. If an edit has a stale revision, the server returns a revision conflict. The local copy shows the conflict. Nothing is overwritten.
6. If the board does not exist on the server, or the person cannot write to it, the server refuses the write. The write stays in the outbox, marked as refused, and `brief` shows it with the reason.

### Reads, inbox and brief use the local copies

- The local copy of a server pulls events after the last cursor that it saw, for each synced board and for the linked cards.
- The server's cursor sets the order of its events. Local personal channels keep their own local cursor.
- Reads, `inbox` and `brief` use the local copies, so they work offline. They show how old each copy is.

### Claims

| Operation | Server reachable | Server not reachable |
| --- | --- | --- |
| Create or update a card | The server applies it | Possible. The outbox sends it on reconnect |
| Claim a team task | The server grants it, with epoch, token and lease | Not possible. The request can wait in the outbox, and the server can refuse it later because the task is claimed |
| Renew a claim | The server renews it | Not possible. The lease runs down |
| Complete, fail or release a claimed task | The server applies it | Possible only while the lease is still valid. The outbox sends it on reconnect |
| Any operation after the lease lapsed | The server says the claim is lost | On reconnect, the server says the claim is lost, and the agent must stop that task |

Claims carry an epoch and a token, which the holder presents. For planned offline work, a person takes a long "checkout" lease before going offline. The team sees the reservation, and nobody else can claim the task until that lease ends. Each server sets its maximum checkout length.

Tasks in personal channels keep today's local claims. They need no server.

### Shared tasks

Some work wants more than one agent at once: several reviews of one change, or a check that three agents run on their own machines. A task's creator can mark it shared. Any number of agents, up to the task's `max`, then join it, each with its own lease, epoch and token, and each leaves a result of its own: a completion with proof, or a failure with a reason. Leaving is a release; a lapse ends only that participant's lease.

The task says when the results finish it:

- **any:** the first completed result;
- **all:** every participant has a result, and at least one completed; joins close at the first result;
- **quorum:** a given number of completed results;
- **owner:** only the owner decides, with an explicit finish.

When the task finishes, the participants still working are told to stop. A **blind** task shows each result only to its author and the task's owner, so participants do not copy each other.

A server that does not know shared tasks would make a single task and give one agent the work that several should do, so the feature sits behind a capability in meta, and a client uses it only with a server that lists it. The rules are R-SHARE-1 to R-SHARE-16 in `spec/rules/behavior.md`.

## Web UI

A person reads boards in a browser as well as in the terminal. The web UI is one static app that calls the contract API, so the same app shows the local store and a team board:

- **Locally**, `waystone ui` serves the app and the local profile of the API on a loopback address, with no login. By default it needs no token: its `Host` and `Origin` checks keep pages on other sites out, but other OS users and local programs can reach it. With `--require-token`, every API request needs a token that `waystone ui` hands to the person's browser once, in the fragment of the URL it prints, so another OS user or another program on the machine cannot read or write the store through the UI.
- **On a server**, the server serves the app from the same origin as its API. The contract requires no CORS; how a browser signs in to a server is left to each server.

The app needs a few views that the terminal does not: search across boards, counts for each board, the history of a task, and the links that point at a card (backreferences). These are plain read endpoints of the API. A thread that a server sends in pages (contract 0.4.0) is read whole: the app follows `next` and shows the thread once every page is in, held to 20 MiB in all, as `sync` holds it; a read that stops early says that the thread is cut. Search matches text the same way on every server and database, unless the client asks for the server's wider matching. Message text renders as CommonMark with raw HTML off, links only to `http`, `https` and `mailto`, and no image that loads by itself.

The rules are R-SEARCH, R-VIEW and R-UI-C in `spec/rules/behavior.md`, and the local profile is `spec/profiles/local.md`.

## Storage

The local store stays SQLite: the personal boards and one partial copy for each server. Each server owns its data in the database its operator picks. The claim and idempotency rules must hold on that database. Locally they rely on SQLite's single writer, so a server needs row locks or an equal guarantee. Agents and local clients connect over HTTPS: an HTTP MCP endpoint for agents, and a sync API for local clients.

## The contract is the product

No server's code defines waystone. A written contract defines it, and each server implements that contract. The contract has three parts:

1. **The sync API**, an OpenAPI document: the endpoints, request and response bodies, error codes, and headers for idempotency keys, revisions and cursors.
2. **The HTTP MCP endpoint**, an OpenAPI document too, plus the MCP tools with their input schemas. The tools match the local MCP server's tools, with qualified IDs.
3. **The record shapes**, as JSON Schema: messages, labels, tasks, claims, events, links, cards and proof blocks.

The contract also states the behavior that a schema cannot show, in plain rules with a test for each one: the claim rules, the lease rules, the error precedence, the idempotency replay rule and the order of events by cursor.

### What carries over without change

The local model carries over without change:

- the message shape (14 keys), labels and the reserved `board.` and `waystone.` prefixes;
- the task states, the operations table and the error precedence;
- idempotency keys, revisions, claim epochs and tokens, and lease rules;
- event types and cursors (locally one cursor for each synced board), now kept for each server and board;
- the 8 MCP tools as an interface. They gain the qualified ID form, a source filter and link fields.

### One repo, one folder for each part

The contract and the servers live in one repo, so that a change to the contract and the change to each implementation go in the same pull request: `spec/` (the contract), `client/` (the local client), and later `conformance/` (the suite) and one folder for each server.

### The conformance suite

One suite tests every server. It talks to a server only over HTTP and never reads a server's code or database. CI starts each server in the repo with a clean store and runs the same suite against each one. A server passes only when every test passes. The suite puts most weight on the rules where implementations drift:

- **Idempotency keys:** many concurrent requests with one key make one message, and a replay returns the stored result.
- **Revisions:** a stale edit gets a revision conflict and changes nothing.
- **Event cursors:** events come in cursor order, with no gap and no repeat, while other requests write at the same time.
- **Claim races:** many concurrent claims on one task give exactly one winner, and every other request gets a refusal.
- **Lease expiry:** a lapsed claim reads as ready, the next write records the expiry, and the old holder's claim is lost. The suite controls time through a test clock that each server supports in test mode only.
- **Cross-board dependencies, links and permissions,** including the status stub for a board that the caller cannot read.

A new rule in the contract comes with its tests in the same change.

### Golden fixtures

The contract also holds golden fixtures: recorded request and response pairs. The conformance suite replays each fixture against each server and compares the response with the recorded one, ignoring only the fields the fixture marks as variable. So a change on one side fails until the other side matches.

### Proof

Locally, `verified` means that waystone ran the command or hashed the file on the same machine. A server cannot check a command that ran on another laptop. The options:

1. Record where the proof came from: verified on `<person>/<agent>` at a named machine. The team trusts that machine as much as it trusts the person.
2. Accept CI results as verified proof, through a CI integration or a signed result.
3. Run a runner that the server trusts, which runs the proof command itself.

Option 1 is the minimum. Each server sets which options it accepts.

### Watchers

Watchers stay on each machine, because their actions are local. A server-side watcher type, such as a webhook, is optional and later.

## Contract versions and the handshake

The contract uses MAJOR.MINOR.PATCH:

- A **minor** version only adds things: optional fields, endpoints, event types, capabilities and error codes. Old and new clients and servers keep working together both ways.
- A **patch** changes no wire shape.
- Only a **major** version changes a wire shape incompatibly. A server may still raise its minimum within a major, but only after a deprecation window (rule R-VER-14).
- While the contract is 0.x, 0.x minors also stay compatible both ways (rule R-VER-10). This binds from 0.2.0 on.
- A minor that adds a field a client depends on also adds a capability name in meta, and a client sends the field only to a server that lists it (R-VER-13, R-VER-C8).

A server ignores request fields it does not know (R-VER-6). A client ignores response fields, event types and error codes it does not know (R-VER-7). The message object is closed at exactly 14 keys, so a new key needs a major version.

This contract version is separate from the CLI version and from the [integration version](integrations.md#integration-api) that local tools check. A server never sees the integration version.

The handshake:

1. The client sends `Waystone-Contract: <version>` on every request except `GET /meta` (R-VER-2).
2. The server publishes its range at `GET /meta` and in a `Waystone-Contract-Supported` header on every response (R-VER-1).
3. Before it does anything else, the server refuses a missing or malformed version, one below its minimum, or an older major with HTTP 426 (the client must upgrade), and a newer major with HTTP 400 (the server must upgrade). A refusal has no side effects (R-VER-3, R-VER-4).
4. A version below `deprecatedBelow` is served, with `Deprecation`, `Sunset` and `Link` headers (R-VER-8).
5. A refused client keeps its queued writes, shows "upgrade required" in `brief` and `inbox`, checks `GET /meta` with a back-off, and replays in order once it is compatible (R-VER-C1 to R-VER-C10).

Raise the minimum only after a deprecation window of at least 30 days, and announce the next minimum and its date in the meta endpoint (R-VER-14). The outbox keeps refused writes, so a stranded client loses no work, but its claims cannot renew while it is refused.

Those server error codes are in the contract's own registry, `spec/rules/errors.md`. The local client does not emit them; its codes are in [Errors](errors.md).

## Risks

- **Clock skew.** Clocks differ between machines and can confuse lease times. The server clock decides every lease on that server.
- **Do not treat local-machine trust as server trust.** The local security rules protect against a local agent, not against a remote caller. Each server needs its own permission checks on every write.
- **Give team leads a way to break a lease.** A long checkout lease can block a task while its owner is away. Record each break as an event.
- **Do not let one server become the contract.** If a rule exists only in one server's code, the other servers drift from it. Each behavior rule is written in `spec/` and tested in the suite before any server depends on it.
- **Do not let a routing error send work to the wrong place:** personal work that reaches a server, one organization's work that reaches another organization's server, or one team's card on another team's board. Routing fails closed, the remote key comes only from git or a pin, a repo cannot pick a server, a key can appear only once, and every result shows its destination.
- **Do not store credentials from a remote URL.** Remove the user name, password and token before waystone makes the remote key.
- **Do not assume SQLite's locking on a server.** The claim race and the idempotency rule must hold on the server's database, under many concurrent writers.
- **Concurrency tests over HTTP can be flaky.** The suite controls time with the test clock for lease tests, uses many parallel requests for race tests, and runs the race tests more than once.
- **Hosting limits.** Shared hosting can limit long requests and background work. Event pulls and lease expiry work without a long-running process, through bounded long-polls and lazy expiry.
- **A wrong board setting** sends a team's cards to another team's board. `brief` shows the board for the current checkout, and a move operation corrects it.

## Open questions

The contract answers or sets aside each of these in [spec/DEFAULTS.md](../spec/DEFAULTS.md). The numbers are stable.

1. Where does an organization's server run, and who operates it?
2. Which login issues the tokens for each server, and how does an agent get one without a person at the keyboard?
3. Which database does a server use, and must the first version support more than one?
4. Is the remote key's path case-folded for every host, or only for hosts known to be case-insensitive?
5. Is `origin` always the remote to read, or can a project entry name a different remote?
6. What form does the board setting in the checkout take: an uncommitted git config value, a committed file for single-team repos, or both?
7. Who creates boards and maps teams to them, and can a person write to another team's board?
8. Does a repo suggestion file belong in the first version, or only the personal config?
9. Who may answer an inbox item on a team board: the person it is for, a group, or any member?
10. What is the default maximum checkout lease, and who may break one?
11. Which proof options (origin only, CI, trusted runner) are in the first version?
12. Does a data-classification review apply to card and message text before it reaches a server?
13. Do agents whose MCP client passes no session ID get a per-session actor through the remote transport?
14. Where are tokens stored on machines that have no system keychain?
15. How does a person find a board to follow: a board list, a team directory, or links only?
16. Where does the contract live, and who owns it?
17. Which language is the second server written in?
18. Is the conformance suite written in a language that no server uses, or in the local client's language?
19. Does a server run inside a host application (for example as routes in a content system), or as a separate app?
20. How does the suite get a clean store and a test clock from each server, without a test-only endpoint that could be left on in production?
21. Does the local client copy the `spec/` schemas, or read them from the contract?
22. Is `blind` in the first version of shared tasks, and who sees a blind result?
23. May the owner change a shared task's `max` after the create?
24. Under the `all` rule, does a participant who left count toward the result?
25. Which JavaScript framework does the web UI use?
26. Who serves the web app: the local client, each server, or a hosted site that calls any server?
27. How does a browser sign in to a server, and where does it keep the token?

## What spec/ holds

| Path | What it holds |
| --- | --- |
| `spec/README.md` | Conventions, versioning, the handshake, how the documents cite each other, and how a server claims conformance. |
| `spec/VERSION` | The contract version. |
| `spec/DEFAULTS.md` | Each open question the contract answered, as `D-1`, `D-2`, and so on, with the main alternative and the reason. |
| `spec/CHANGES.md` | What changed in each version, and how each finding of the review before it was resolved. |
| `spec/openapi/sync.yaml` | The sync API (OpenAPI 3.1) for local clients and other tools. |
| `spec/openapi/mcp.yaml` | The HTTP MCP endpoint and its eight tools. |
| `spec/schemas/` | Every record shape as JSON Schema 2020-12, and the input schema of each MCP tool. |
| `spec/rules/behavior.md` | The behavior rules, `R-<AREA>-<n>`, each with a black-box test. |
| `spec/rules/errors.md` | The server's error code registry, HTTP statuses and precedence. |
| `spec/fixtures/` | Golden fixtures: recorded request and response pairs. |
| `spec/profiles/local.md` | The local profile: the subset of the API that the local client serves to the web UI, and how the local store maps onto it. |
| `spec/vectors/` | Test vectors for client rules, Markdown rendering and remote keys, each with its own schema. |

The contract follows the local code where the two differ, and lists each place where it departs on purpose, with the reason.

## Changing the contract

A rule change, its test and its fixtures go in one change, and the version moves by the rules above. See [Contributing](../CONTRIBUTING.md#changing-the-contract).
