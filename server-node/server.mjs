#!/usr/bin/env node
// server.mjs — the waystone server for Node: `node server-node/server.mjs --config <file> [--store <path>] [--port <n>]`.
// It prints one line, `waystone server listening on <url>`, once it accepts requests. See server-node/README.md.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Clock } from './lib/clock.mjs';
import { ConfigError, loadConfig, MIN_CONTROL_TOKEN_CHARS } from './lib/config.mjs';
import { createHandler } from './lib/http.mjs';
import { Notifier } from './lib/notify.mjs';
import { StartError, Store } from './lib/store.mjs';
import { routes as eventRoutes } from './lib/api/events.mjs';
import { routes as fileRoutes } from './lib/api/files.mjs';
import { routes as messageRoutes } from './lib/api/messages.mjs';
import { routes as metaRoutes } from './lib/api/meta.mjs';
import { routes as schemaRoutes } from './lib/api/schemas.mjs';
import { routes as snapshotRoutes } from './lib/api/snapshot.mjs';
import { routes as testRoutes } from './lib/api/testmode.mjs';
import { routes as taskRoutes } from './lib/api/tasks.mjs';
import { routes as cardRoutes } from './lib/api/cards.mjs';
import { routes as crossRoutes } from './lib/api/cross.mjs';
import { routes as mcpRoutes } from './lib/api/mcp.mjs';
import { Sessions } from './lib/sessions.mjs';

export const ROUTES = [...metaRoutes, ...snapshotRoutes, ...messageRoutes, ...schemaRoutes, ...fileRoutes, ...eventRoutes, ...taskRoutes, ...cardRoutes, ...testRoutes];
ROUTES.push(...crossRoutes);
ROUTES.push(...mcpRoutes);

// A production start takes its persons, token hashes, boards and grants from the configuration. A test-mode start
// ignores them: its persons and boards come only from POST /test/reset (R-TEST-7).
function syncConfig(store, config) {
  store.write(() => {
    for (const t of ['tokens', 'persons', 'grants']) store.run(`DELETE FROM ${t}`);
    for (const p of config.persons) {
      store.run('INSERT INTO persons (person, display_name) VALUES (?, ?)', p.person, p.displayName);
      for (const h of p.tokenHashes) store.run('INSERT INTO tokens (hash, person) VALUES (?, ?)', h, p.person);
    }
    // A board that leaves the config while it still holds data would hand that data to whoever gets the name next, so
    // the start is refused (B1R-4). An empty board just goes.
    const keep = new Set(config.boards.map((b) => b.name));
    const dropped = store.all('SELECT name FROM boards').map((r) => r.name).filter((n) => !keep.has(n));
    const full = dropped.filter((n) => store.boardHoldsData(n));
    if (full.length) {
      throw new StartError(`refusing to start: the config drops ${full.length === 1 ? 'board' : 'boards'} ${full.join(', ')}, which still ${full.length === 1 ? 'holds' : 'hold'} messages, events or schemas; put ${full.length === 1 ? 'it' : 'them'} back in the config, or delete ${full.length === 1 ? 'its' : 'their'} data with: node server-node/admin.mjs remove-board <name> --config <file> --purge`);
    }
    for (const n of dropped) store.run('DELETE FROM boards WHERE name = ?', n);
    for (const b of config.boards) {
      store.run(
        'INSERT INTO boards (name, title, team, description) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET title = excluded.title, team = excluded.team, description = excluded.description',
        b.name, b.title, b.team, b.description,
      );
      for (const [who, perms] of Object.entries(b.grants)) for (const perm of new Set(perms)) store.run('INSERT INTO grants (board, person, perm) VALUES (?, ?, ?)', b.name, who, perm);
    }
  });
}

// A new socket must start its first request within FIRST_REQUEST_TIMEOUT_MS: Node's headersTimeout counts only from
// the first byte, so a socket that sends nothing needs a timer of its own. A request must send its headers within
// HEADERS_TIMEOUT_MS and the whole request within REQUEST_TIMEOUT_MS, and a keep-alive socket closes after
// KEEP_ALIVE_TIMEOUT_MS without a request. Node checks its timers every CONNECTIONS_CHECK_MS. There is no server-wide
// connection cap, which would let one client lock every other out (R2-2); the per-person limit of open long-polls is
// in http.mjs.
export const FIRST_REQUEST_TIMEOUT_MS = 5000;
export const HEADERS_TIMEOUT_MS = 5000;
export const REQUEST_TIMEOUT_MS = 60000;
export const KEEP_ALIVE_TIMEOUT_MS = 5000;
export const CONNECTIONS_CHECK_MS = 1000;

// Opens the store and builds the app. Throws StartError for every refusal of R-TEST-10.
export function createApp(config) {
  if (config.testMode && (!config.controlToken || config.controlToken.chars < MIN_CONTROL_TOKEN_CHARS)) {
    throw new StartError(`refusing to start in test mode: the control token must have at least ${MIN_CONTROL_TOKEN_CHARS} characters; set one with admin.mjs set-control-token`);
  }
  if (!config.store) throw new StartError('the config names no store; set store, or pass --store <path>');
  const store = new Store(config.store, { testMode: config.testMode });
  try {
    if (!config.testMode) syncConfig(store, config);
  } catch (e) {
    store.close();
    throw e;
  }
  const state = {
    testMode: config.testMode,
    serverName: config.serverName,
    range: config.range,
    limits: { ...config.limits },
    proofPolicy: config.proofPolicy,
  };
  // routes: the route table, for a batch's ops (lib/api/batch.mjs).
  const app = { config, store, state, clock: new Clock(), notifier: new Notifier(), routes: ROUTES };
  app.sessions = new Sessions(app);
  return app;
}

// Starts the HTTP server. Resolves to { url, server, app, close }.
export async function startServer(config, { log = () => {} } = {}) {
  const app = createApp(config);
  // B1R-10, R2-2: the header and request timers stop once the request has arrived, so a long-poll that waits up to
  // maxWaitMs (at most 60 s) for its answer is not cut off.
  const server = createServer({
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    headersTimeout: HEADERS_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
    connectionsCheckingInterval: CONNECTIONS_CHECK_MS,
  }, createHandler(app, ROUTES));
  server.maxRequestsPerSocket = 0;
  const firstRequest = Symbol('firstRequest');
  server.on('connection', (socket) => {
    socket[firstRequest] = setTimeout(() => socket.destroy(), FIRST_REQUEST_TIMEOUT_MS);
    socket.once('close', () => clearTimeout(socket[firstRequest]));
  });
  server.on('request', (req) => clearTimeout(req.socket[firstRequest]));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const { port } = server.address();
  const host = config.host.includes(':') ? `[${config.host}]` : config.host;
  const url = `http://${host}:${port}${config.basePath}`;
  log(`waystone server listening on ${url}\n`);
  const close = () => new Promise((resolve) => {
    app.notifier.close();
    server.close(() => { app.store.close(); resolve(); });
    server.closeAllConnections();
  });
  return { url, server, app, close };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' || a === '--store' || a === '--port') out[a.slice(2)] = argv[++i];
    else throw new ConfigError(`unknown argument ${a}`);
  }
  if (!out.config) throw new ConfigError('usage: node server-node/server.mjs --config <file> [--store <path>] [--port <n>]');
  return out;
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const config = loadConfig(args.config);
    if (args.store) config.store = args.store;
    if (args.port !== undefined) {
      const p = Number(args.port);
      if (!Number.isInteger(p) || p < 0 || p > 65535) throw new ConfigError('--port takes 0 to 65535');
      config.port = p;
    }
    const { close } = await startServer(config, { log: (s) => process.stdout.write(s) });
    const stop = () => close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof StartError) {
      process.stderr.write(`server-node: ${e.message}\n`);
      process.exit(2);
    }
    throw e;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
