// ui.mjs — `waystone ui`: one loopback origin that serves the web UI's files and the local profile of the server contract
// (spec/profiles/local.md). The threat model (DEFAULT D-92): web pages in the browser never reach the store, and with
// --require-token neither does another OS user or a process without the access token. Every request is checked in this
// order: Host on every path (R-UI-C2), then for the API the version handshake (R-UI-C6), the token when the server
// requires one (R-UI-C3), the Origin of a write (R-UI-C3) and the route (R-UI-C7). No flag skips the Host or Origin check.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WaystoneError, fail, usage } from './errors.mjs';
import { CONTRACT, RANGE, createProfile } from './profile.mjs';
import { ensureDir, openStore, waystoneHome } from './store.mjs';
import { BOARD_RE } from './util.mjs';

export const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
export const LOOPBACK = '127.0.0.1';
const MAX_BODY = 1024 * 1024;
const API_ROOTS = new Set(['meta', 'me', 'boards', 'search', 'refs', 'inbox', 'events', 'files', 'test', 'batch', 'mcp']);
// The only types the UI's files are served with; a file of any other type is not served.
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
export const CSP = "default-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const SUPPORTED = `min=${RANGE.minimum}, current=${RANGE.current}`;
// Error statuses: the server codes of spec/rules/errors.md, and the client-only codes the store can raise.
const STATUS = {
  usage: 400, invalid_channel: 400, invalid_label: 400, invalid_profile: 400, text_too_long: 400, reserved_label: 400, reserved_schema: 400,
  invalid_schema: 400, cross_server_reference: 400, no_repo: 400, server_upgrade_required: 400, invalid_duration: 400, invalid_path: 400,
  unauthenticated: 401, forbidden: 403, as_required: 403, message_not_owned: 403, task_assigned: 403, task_not_owned: 403, read_only: 403,
  board_not_found: 404, route_not_found: 404, message_not_found: 404, link_not_found: 404,
  message_deleted: 409, message_exists: 409, message_moved: 409, revision_conflict: 409, label_conflict: 409, schema_immutable: 409, source_card: 409,
  nothing_ready: 409, task_claimed: 409, task_full: 409, task_not_shared: 409, task_waiting: 409, task_blocked: 409, task_finished: 409, task_state: 409, claim_not_held: 409, claim_lost: 409,
  proof_too_large: 413, request_too_large: 413, schema_not_found: 422, invalid_block: 422, invalid_card: 422, invalid_needs: 422,
  proof_required: 422, proof_failed: 422, proof_unverified: 422, proof_missing_file: 422, upgrade_required: 426, store_unwritable: 503, unavailable: 503,
};

// ---- the checks --------------------------------------------------------------------------------------------------

// R-UI-C2: 127.0.0.1, localhost or [::1] with our own port; the name compared ASCII case-insensitively, no trailing dot.
export function checkHost(host, port) {
  const m = typeof host === 'string' ? /^(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/i.exec(host) : null;
  if (!m || m[2] !== String(port)) fail('forbidden', 'this Host is not the address waystone ui listens on', 'open the URL that waystone ui printed');
  return host.toLowerCase();
}

// R-VER-3: the version header, parsed part by part as integers.
function checkVersion(header) {
  const m = typeof header === 'string' ? /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/.exec(header) : null;
  const extra = (side) => ({ upgrade: side, contract: RANGE, clientVersion: m ? header : null });
  const [min] = [RANGE.minimum.split('.').map(Number)];
  if (!m) throw Object.assign(new WaystoneError('upgrade_required', 'send Waystone-Contract with a version such as 0.3.0', 'update the web UI'), { extra: extra('client') });
  const v = m.slice(1).map(Number);
  const below = v[0] < min[0] || (v[0] === min[0] && (v[1] < min[1] || (v[1] === min[1] && v[2] < min[2])));
  if (v[0] > min[0]) throw Object.assign(new WaystoneError('server_upgrade_required', `contract ${header} is newer than this waystone`, 'update waystone'), { extra: extra('server') });
  if (below) throw Object.assign(new WaystoneError('upgrade_required', `contract ${header} is older than ${RANGE.minimum}`, 'update the web UI'), { extra: extra('client') });
}

const digest = (s) => createHash('sha256').update(String(s)).digest();
// R-UI-C3: the token, compared in constant time, when the server requires one (token is null otherwise).
function checkToken(given, token) {
  if (token === null) return;
  if (typeof given !== 'string' || !timingSafeEqual(digest(given), digest(token))) fail('unauthenticated', 'this request has no valid Waystone-UI-Token', 'open the URL that waystone ui printed');
}

// R-UI-C3: a write carries the profile's own origin, http:// plus the checked Host.
function checkOrigin(origin, host) {
  if (typeof origin !== 'string' || origin.toLowerCase() !== `http://${host}`) fail('forbidden', 'a write must come from the page that waystone ui serves', 'use the web UI that waystone ui opened');
}

// ---- responses ---------------------------------------------------------------------------------------------------

const BASE_HEADERS = { 'Waystone-Contract-Supported': SUPPORTED, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...headers });
  res.end(res.req.method === 'HEAD' ? undefined : text);
}

// The status, body and headers of an error. A client-only code never reaches the HTTP surface (spec/rules/errors.md): the
// store's store_unwritable is the server code unavailable, with Retry-After, as is unavailable itself: a request that waited
// 10 seconds on another with its idempotency key (R-IDEM-6). read_only is the one R-UI-C9 names.
export function errorReply(e) {
  if (!(e instanceof WaystoneError)) {
    return { status: 500, headers: {}, body: { reason: 'internal', message: 'an unexpected error; nothing was written', hint: 'run waystone ui with WAYSTONE_DEBUG=1 and report the output', next: [] } };
  }
  const headers = {};
  if (e.code === 'upgrade_required') headers.Upgrade = `waystone-contract/${RANGE.current}`;
  if (e.code === 'unauthenticated') headers['WWW-Authenticate'] = 'Waystone-UI-Token';
  if (e.code === 'store_unwritable' || e.code === 'unavailable') headers['Retry-After'] = '1';
  const reason = e.code === 'store_unwritable' ? 'unavailable' : e.code;
  return { status: STATUS[e.code] ?? 500, headers, body: { reason, message: e.message, hint: e.hint ?? null, next: e.hint ? [e.hint] : [], ...(e.extra ?? {}) } };
}

function sendError(res, e, debug) {
  if (debug && !(e instanceof WaystoneError)) process.stderr.write(`${e?.stack ?? e}\n`);
  const { status, body, headers } = errorReply(e);
  sendJson(res, status, body, headers);
}

// ---- the web UI's files ------------------------------------------------------------------------------------------

// One directory only: no `..`, no encoded traversal, no absolute path, no symlink that resolves outside it (R-UI-C3).
export function staticFile(root, rawPath) {
  if (!rawPath.startsWith('/') || rawPath.includes('\\') || /%(?:00|2f|5c)/i.test(rawPath)) return null;
  const parts = rawPath === '/' ? ['index.html'] : rawPath.slice(1).split('/');
  const segs = [];
  for (const p of parts) {
    let d;
    try { d = decodeURIComponent(p); } catch { return null; }
    if (!d || d === '.' || d === '..' || /[\\/\0]/.test(d)) return null;
    segs.push(d);
  }
  const type = TYPES[extname(segs.at(-1)).toLowerCase()];
  if (!type) return null;
  let realRoot;
  let real;
  try { realRoot = realpathSync(root); real = realpathSync(join(realRoot, ...segs)); } catch { return null; }
  if (!real.startsWith(realRoot + sep)) return null;
  try { if (!lstatSync(real).isFile()) return null; } catch { return null; }
  return { path: real, type };
}

function serveStatic(req, res, root, path) {
  const f = (req.method === 'GET' || req.method === 'HEAD') ? staticFile(root, path) : null;
  if (!f) fail('route_not_found', 'no such file', null);
  const body = readFileSync(f.path);
  res.writeHead(200, {
    ...BASE_HEADERS, 'Content-Type': f.type, 'Content-Length': body.length,
    'Content-Security-Policy': CSP, 'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

// A stored file: opened and measured before any header is sent, so a file that is gone is route_not_found (R-FILE-5) and any
// other error is a 500 internal, never a crash. The stream is piped with pipeline, so an aborted download closes the file.
async function sendFile(req, res, out) {
  let fh;
  try { fh = await open(out.file, 'r'); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail('route_not_found', 'no such file', null);
    throw e;
  }
  let size;
  try {
    const st = await fh.stat();
    if (!st.isFile()) fail('route_not_found', 'no such file', null);
    size = st.size;
  } catch (e) { await fh.close(); throw e; }
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Content-Disposition': 'attachment', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  if (!out.body || req.method === 'HEAD') { await fh.close(); res.end(); return; }
  pipeline(fh.createReadStream(), res, (e) => { if (e) res.destroy(); });
}

// ---- the request ---------------------------------------------------------------------------------------------------

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) fail('request_too_large', `the body is over ${MAX_BODY} bytes`, 'send a smaller request');
    chunks.push(c);
  }
  if (!size) return {};
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); } catch { usage('the body is not valid UTF-8'); }
  let body;
  try { body = JSON.parse(text); } catch { usage('the body is not valid JSON'); }
  // I-JSON as waystone reads it (R-MSG-14): no lone surrogate, every number finite.
  const walk = (v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) usage('a number in the body is not finite');
    if (typeof v === 'string' && /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(v)) usage('a string in the body holds a lone surrogate');
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { walk(k); walk(x); }
  };
  walk(body);
  if (!body || typeof body !== 'object' || Array.isArray(body)) usage('the body is a JSON object');
  return body;
}

async function handle(req, res, s) {
  const host = checkHost(req.headers.host, s.port);
  const raw = req.url ?? '';
  const qi = raw.indexOf('?');
  const path = qi < 0 ? raw : raw.slice(0, qi);
  const seg = path.split('/')[1] ?? '';
  if (!path.startsWith('/') || !API_ROOTS.has(seg)) return serveStatic(req, res, s.root, path);
  if (!(req.method === 'GET' && path === '/meta')) checkVersion(req.headers['waystone-contract']);
  checkToken(req.headers['waystone-ui-token'], s.token);
  const write = req.method !== 'GET' && req.method !== 'HEAD';
  if (write) checkOrigin(req.headers.origin, host);
  const rt = s.profile.route(req.method, path);
  if (!rt) fail('route_not_found', `${req.method} ${path.slice(0, 80)} is not an operation of the local profile`, 'spec/profiles/local.md lists them');
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const body = write ? await readBody(req) : null;
  const out = await s.profile.run(rt, { method: req.method, q: new URLSearchParams(qi < 0 ? '' : raw.slice(qi + 1)), headers: req.headers, body, signal: ac.signal });
  if (out?.file) return sendFile(req, res, out);
  return sendJson(res, out?.httpStatus ?? 200, out?.httpStatus ? out.body : out);
}

// ---- the server ----------------------------------------------------------------------------------------------------

// Start serving. Resolves to { port, token, url, close() }. With requireToken the token is new at each start and the URL
// carries it in its fragment; without it, token is null and the URL is the plain origin (R-UI-C3).
// Slow or idle clients: a request's headers must arrive within 10 s and the whole request within 60 s (a waiting pull lasts
// at most 30 s), and at most 256 connections are open at once. A test may pass shorter limits, never longer ones.
export const LIMITS = { headersTimeout: 10_000, requestTimeout: 60_000, maxConnections: 256, checkEveryMs: 1_000 };

export async function startUi({ env, port = 0, root = UI_DIR, links, limits = {}, requireToken = false } = {}) {
  const lim = Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, Math.min(v, limits[k] ?? v)]));
  const token = requireToken ? randomBytes(16).toString('hex') : null;
  const profile = createProfile({ env, links });
  await profile.openBoards();
  const s = { token, profile, root, port: 0 };
  const debug = !!env.WAYSTONE_DEBUG;
  // Node answers a request with no Host with its own 400; waystone answers it, like any other wrong Host, with 403 (R-UI-C2).
  const server = createServer({ requireHostHeader: false, headersTimeout: lim.headersTimeout, requestTimeout: lim.requestTimeout, connectionsCheckingInterval: lim.checkEveryMs }, (req, res) => {
    handle(req, res, s).catch((e) => { if (!res.headersSent) sendError(res, e, debug); else res.destroy(); });
  });
  server.maxConnections = lim.maxConnections;
  try {
    await new Promise((done, reject) => { server.once('error', reject); server.listen(port, LOOPBACK, () => { server.off('error', reject); done(); }); });
  } catch (e) {
    // A port in use must not leave the boards open: `waystone ui` tries a free port next in the same process.
    await profile.close();
    throw e;
  }
  s.port = server.address().port;
  const close = async () => {
    await profile.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(() => done()));
  };
  const url = token === null ? `http://${LOOPBACK}:${s.port}/` : `http://${LOOPBACK}:${s.port}/#token=${token}`;
  return { port: s.port, token, url, close, server };
}

// ---- the command ---------------------------------------------------------------------------------------------------

// The variables the browser opener gets: enough to reach a desktop session, never the token.
const OPEN_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];

// Open the URL through a launch file only the person's OS user can read (mode 0600 under the home), so the token is never in
// a command line or a child's environment (R-UI-C3, DEFAULT D-92). Returns the launch file's path.
function openBrowser(env, home, port, url, secret) {
  if (!secret) {
    // No token: the URL holds no secret, so the opener gets it directly.
    spawnOpener(env, url);
    return null;
  }
  const file = join(home, `ui-${port}.html`);
  rmSync(file, { force: true });
  const attr = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  writeFileSync(file, `<!DOCTYPE html>\n<meta charset="utf-8">\n<meta name="referrer" content="no-referrer">\n<meta http-equiv="refresh" content="0; url=${attr}">\n<title>waystone</title>\n<a href="${attr}">Open waystone</a>\n`, { mode: 0o600, flag: 'wx' });
  spawnOpener(env, file);
  return file;
}

// Start the platform's opener on one argument, with the allowlisted environment.
function spawnOpener(env, arg) {
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const childEnv = {};
  for (const k of OPEN_ENV) if (env[k] !== undefined) childEnv[k] = env[k];
  try {
    const p = spawn(cmd, [arg], { env: childEnv, stdio: 'ignore', detached: true });
    p.on('error', () => process.stderr.write(`waystone ui: could not start ${cmd}; open the URL above yourself\n`));
    p.unref();
  } catch { process.stderr.write(`waystone ui: could not start ${cmd}; open the URL above yourself\n`); }
}

// The port `waystone ui` tries when no --port is given. If it is in use, waystone ui serves on a free port instead.
export const DEFAULT_UI_PORT = 6060;

export function parsePort(v) {
  if (v === undefined) return DEFAULT_UI_PORT;
  if (!/^[0-9]{1,5}$/.test(v) || Number(v) > 65535) usage('--port is a number from 0 to 65535', `0 picks a free port; with no --port, waystone ui tries ${DEFAULT_UI_PORT}`);
  if (Number(v) === 80) usage('waystone ui never listens on port 80', 'a browser leaves port 80 out of Host; pick another port, or 0');
  return Number(v);
}

// `waystone ui [--port n] [--no-open] [--board b] [--require-token]`: serve until SIGINT or SIGTERM, then stop cleanly.
export async function runUi(c) {
  const { env, o } = c;
  // The handlers come first, so a signal at any moment stops waystone ui through the same cleanup.
  let code = null;
  let wake;
  const stopped = new Promise((done) => { wake = done; });
  const on = (n) => () => { if (code === null) { code = n; wake(n); } };
  const onInt = on(130);
  const onTerm = on(143);
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  try {
    return await serveUntilStopped(c, stopped, () => code);
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

async function serveUntilStopped(c, stopped, signalled) {
  const { env, o } = c;
  const port = parsePort(o.port);
  const requireToken = !!o['require-token'];
  const board = o.board ?? o.name ?? env.WAYSTONE_BOARD ?? 'general';
  if (!BOARD_RE.test(board)) usage(`invalid board name ${JSON.stringify(String(board).slice(0, 80))}`, 'a board name matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  const home = waystoneHome(env);
  ensureDir(home);
  // The first start creates general.db, as any other verb does; another board must exist, or be made with --ensure.
  (await openStore({ env, board: 'general' })).close();
  (await openStore({ env, board, ensure: !!o.ensure })).close();
  let ui;
  try {
    ui = await startUi({ env, port, requireToken });
  } catch (e) {
    // Only the default port falls back; a --port that is in use stays an error.
    if (o.port !== undefined || e?.code !== 'EADDRINUSE') throw e;
    process.stderr.write(`waystone ui: port ${DEFAULT_UI_PORT} is in use; serving on a free port\n`);
    ui = await startUi({ env, port: 0, requireToken });
  }
  let launch = null;
  if (signalled() === null) {
    // With a token the page reads the board from the launch fragment; without one the board is the page's own route.
    const named = !(board === 'general' && o.board === undefined);
    const url = !named ? ui.url : ui.token === null ? `${ui.url}#/b/${board}` : `${ui.url}&board=${board}`;
    process.stdout.write(c.json ? `${JSON.stringify({ url, port: ui.port, contract: CONTRACT })}\n` : `${url}\n`);
    process.stderr.write(`waystone ui: serving ${home} on http://${LOOPBACK}:${ui.port}/ until Ctrl-C\n`);
    launch = o['no-open'] ? null : openBrowser(env, home, ui.port, url, ui.token !== null);
  }
  const code = await stopped;
  if (launch) rmSync(launch, { force: true });
  await ui.close();
  return { exit: code };
}
