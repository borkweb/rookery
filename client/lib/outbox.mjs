// outbox.mjs — one outbox for each server (R-ROUTE-C9), in <WAYSTONE_HOME>/servers/<config name>/state.db, and the send of it
// (R-SYNC-C2 to R-SYNC-C6, R-VER-C1 to R-VER-C5, R-VER-C7 to R-VER-C10, R-AUTH-6, R-ROUTE-C10). The store holds the outbox, the
// send lock, the marks, the held claims and the SHA-256 of the server's URL; never the URL or a token. An op is committed
// before any request (durable first), keeps its idempotency key across every resend, and leaves the queue only when the
// server applied it (or replayed it). Every network error becomes a fixed text that names the server by its config name:
// a fetch error can hold the URL.
import { existsSync, readdirSync, renameSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { usage } from './errors.mjs';
import { ensureDir, clock, openPrivateStore, waystoneHome } from './store.mjs';
import { SERVER_NAME_RE, loadRouting, readToken, sha256 } from './routing.mjs';
import { CONTRACT } from './profile.mjs';
import { BOARD_RE, IDEM_RE, jparse } from './util.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, op TEXT NOT NULL, board TEXT NOT NULL, target TEXT,
  key TEXT NOT NULL, agent TEXT, body TEXT NOT NULL, contract TEXT NOT NULL, created_at INTEGER NOT NULL, age_from INTEGER NOT NULL,
  state TEXT NOT NULL, reason TEXT, detail TEXT, ref TEXT, basis TEXT NOT NULL, remote_key TEXT, depends_on TEXT NOT NULL DEFAULT '[]',
  names TEXT NOT NULL DEFAULT '[]', proposes TEXT, retargeted INTEGER NOT NULL DEFAULT 0, lease_ms INTEGER
);
CREATE INDEX IF NOT EXISTS ops_state ON ops(state, seq);
CREATE TABLE IF NOT EXISTS marks (kind TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS claims (board TEXT NOT NULL, task TEXT NOT NULL, agent TEXT NOT NULL, epoch INTEGER NOT NULL, token TEXT NOT NULL, until TEXT, PRIMARY KEY (board, task, agent));
CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, pid INTEGER NOT NULL, until INTEGER NOT NULL);
`;

export const OP_NAMES = new Set(['message.post', 'message.reply', 'message.edit', 'message.delete', 'message.react', 'message.label', 'message.move', 'message.resolve', 'card.write', 'card.close', 'link.add', 'link.remove', 'link.resolve', 'schema.create', 'task.create', 'task.claim', 'task.claimReady', 'task.join', 'task.renew', 'task.release', 'task.complete', 'task.fail', 'task.block', 'task.unblock', 'task.reopen', 'task.cancel', 'task.assign', 'task.needs', 'task.break', 'task.finish']);
// Ruling 9 (wave 4): a queued join expires as a queued claim does (R-SYNC-C4).
const CLAIM_OPS = new Set(['task.claim', 'task.claimReady', 'task.join', 'task.renew']);
const DEFAULT_LEASE_MS = 1_800_000;
const RETENTION_FLOOR_MS = 604_800_000;
const LOCK_MS = 60_000;
export const BLOCKING = ['upgrade_required', 'header_stripped', 'name_mismatch'];
// G3: a cached GET /meta older than this is fetched again (by the waystone clock), so a server that gains a capability is
// seen within a day.
const META_MAX_AGE_MS = 86_400_000;
export const HINTS = { client: 'update the waystone client', server: "the server's operator must update it" };

// ---- migrations (R-SYNC-C2) --------------------------------------------------------------------------------------

// { "<from>": { to: "<to>", migrate(op) } }: a step from one contract version to the next. 0.3.0 only added to 0.2.0, and
// 0.4.0 to 0.3.0, so an op written for the older version is already an op of the newer one.
export const MIGRATIONS = Object.freeze({
  '0.2.0': Object.freeze({ to: '0.3.0', migrate: (op) => op }),
  '0.3.0': Object.freeze({ to: '0.4.0', migrate: (op) => op }),
});

// Chain the steps from `from` to `to`. Returns { op } or { attention: 'migration' }: no step from a version, a loop, a step
// that throws, or one that returns no op. The idempotency key is the op's own, whatever the step returns.
export function migrateOp(op, from, to, migrations = MIGRATIONS) {
  let cur = op;
  let v = from;
  const seen = new Set();
  while (v !== to) {
    if (seen.has(v)) return { attention: 'migration' };
    seen.add(v);
    const step = migrations && Object.hasOwn(migrations, v) ? migrations[v] : null;
    if (!step || typeof step.migrate !== 'function' || typeof step.to !== 'string') return { attention: 'migration' };
    let next;
    try { next = step.migrate(structuredClone(cur)); } catch { return { attention: 'migration' }; }
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return { attention: 'migration' };
    cur = next;
    v = step.to;
  }
  return { op: { ...cur, idempotencyKey: op.idempotencyKey } };
}

// ---- the store ------------------------------------------------------------------------------------------------------

export const serversDir = (home) => join(home, 'servers');

export function openServerStore(home, serverName) {
  if (typeof serverName !== 'string' || !SERVER_NAME_RE.test(serverName) || serverName === 'local') usage(`invalid server name ${JSON.stringify(String(serverName).slice(0, 80))}`);
  ensureDir(home);
  ensureDir(serversDir(home));
  const dir = join(serversDir(home), serverName);
  return openPrivateStore(dir, join(dir, 'state.db'), serverName, SCHEMA);
}

// The names of the server stores under the home.
export function listServerStores(home) {
  let names = [];
  try { names = readdirSync(serversDir(home)); } catch { return []; }
  return names.filter((n) => SERVER_NAME_RE.test(n) && existsSync(join(serversDir(home), n, 'state.db'))).sort();
}

export const kvGet = (store, k) => { const r = store.get('SELECT v FROM kv WHERE k = ?', k); return r ? jparse(r.v, null) : null; };
export const kvSet = (store, k, v) => (v === null || v === undefined ? store.run('DELETE FROM kv WHERE k = ?', k) : store.run('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v)));

export const getMarks = (store) => store.all('SELECT kind, data FROM marks ORDER BY kind').map((r) => ({ kind: r.kind, ...jparse(r.data, {}) }));
export const getMark = (store, kind) => { const r = store.get('SELECT data FROM marks WHERE kind = ?', kind); return r ? { kind, ...jparse(r.data, {}) } : null; };
const setMark = (store, kind, data) => store.run('INSERT INTO marks (kind, data) VALUES (?, ?) ON CONFLICT (kind) DO UPDATE SET data = excluded.data', kind, JSON.stringify(data));
export const clearMark = (store, kind) => store.run('DELETE FROM marks WHERE kind = ?', kind);

// The URL hash, for the rename rule: a store whose name left the config keeps its outbox under the new name of its URL.
export const urlHash = (url) => sha256(`url\n${url}`);
const entryHash = (name, url) => sha256(`entry\n${name}\n${url}`);

// A config entry with no store, and a store whose name left the config with the same URL hash: rename the directory and
// mark the new name `renamed` (brief shows it). A write verb runs this; reads never change the home.
export function reconcileStores(home, config) {
  if (!config?.valid) return [];
  const have = new Set(listServerStores(home));
  const orphans = [...have].filter((n) => !config.servers.has(n));
  const done = [];
  for (const [name, entry] of config.servers) {
    if (have.has(name) || !orphans.length) continue;
    const want = urlHash(entry.url);
    for (const o of orphans) {
      let hash = null;
      const s = openServerStore(home, o);
      try { hash = kvGet(s, 'url_hash'); } finally { s.close(); }
      if (hash !== want) continue;
      renameSync(join(serversDir(home), o), join(serversDir(home), name));
      const n = openServerStore(home, name);
      try { n.tx(() => { setMark(n, 'renamed', { from: o }); kvSet(n, 'name_checked', null); }); } finally { n.close(); }
      orphans.splice(orphans.indexOf(o), 1);
      done.push({ from: o, to: name });
      break;
    }
  }
  return done;
}

// ---- ops ------------------------------------------------------------------------------------------------------------

const iso = (ms) => new Date(ms).toISOString();

// One op as `outbox --json` shows it.
export function opJson(server, r) {
  return {
    id: r.id, server, board: r.board, op: r.op, key: r.key, ref: r.ref ?? null, state: r.state, reason: r.reason ?? null,
    contract: r.contract, createdAt: iso(r.created_at), dependsOn: jparse(r.depends_on, []), basis: r.basis,
  };
}

const opRow = (store, id) => store.get('SELECT * FROM ops WHERE id = ?', id);

// Queue one op: `op` is the outbox.schema.json $defs/op object (its dependsOn, batch indexes, is ignored here). Options:
// contract (the version it is written for), remoteKey (for basis `project`), basis (`project`, `explicit` or `target`),
// dependsOn (op IDs), ref, names (message IDs the op acts on), proposes (its proposed message ID), leaseMs, env (the clock).
// Returns the op in the `outbox --json` shape.
export function enqueue(store, op, { contract = CONTRACT, remoteKey = null, basis, dependsOn = [], ref = null, names = [], proposes = null, leaseMs = null, env = process.env } = {}) {
  if (!op || !OP_NAMES.has(op.op)) usage(`unknown op ${JSON.stringify(String(op?.op).slice(0, 40))}`);
  if (typeof op.board !== 'string' || !BOARD_RE.test(op.board)) usage('an op needs a board name');
  if (typeof op.idempotencyKey !== 'string' || !IDEM_RE.test(op.idempotencyKey)) usage('an op needs an idempotency key');
  const b = basis ?? (remoteKey ? 'project' : 'explicit');
  const now = clock(env)();
  return store.tx(() => {
    // R12 (follow-ups, as ruled): a repeat of an op that is still queued, with the same agent, board, op, target and key,
    // is that op. The server would replay the second, but only after both went out. A repeat after the op was sent,
    // refused, expired or put in attention queues a new op.
    const same = store.get("SELECT id FROM ops WHERE state = 'queued' AND board = ? AND op = ? AND COALESCE(target, '') = ? AND key = ? AND COALESCE(agent, '') = ? ORDER BY seq LIMIT 1",
      op.board, op.op, op.target ?? '', op.idempotencyKey, op.agent && op.agent !== 'user' ? op.agent : '');
    if (same) return opJson(store.board, opRow(store, same.id));
    const res = store.run(
      `INSERT INTO ops (id, op, board, target, key, agent, body, contract, created_at, age_from, state, ref, basis, remote_key, depends_on, names, proposes, lease_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
      `tmp_${randomBytes(8).toString('hex')}`, op.op, op.board, op.target ?? null, op.idempotencyKey, op.agent && op.agent !== 'user' ? op.agent : null,
      JSON.stringify(op.body ?? {}), contract, now, now, ref, b, b === 'project' ? remoteKey : null, JSON.stringify(dependsOn), JSON.stringify(names), proposes, leaseMs,
    );
    const seq = Number(res.lastInsertRowid);
    // Op IDs grow in commit order (C11).
    const id = `op_${String(seq).padStart(12, '0')}`; // ruling 6: one sequence for each server store
    store.run('UPDATE ops SET id = ? WHERE seq = ?', id, seq);
    return opJson(store.board, opRow(store, id));
  });
}

// The queued op that proposed this message ID, if any: a later op that names it depends on it (R-SYNC-C6).
export function proposerOf(store, messageId) {
  return store.get("SELECT id FROM ops WHERE proposes = ? AND state IN ('queued', 'attention', 'refused', 'expired') ORDER BY seq DESC LIMIT 1", messageId)?.id ?? null;
}

// The queued claim or claim-ready op for a task, for a holder op that follows it.
export function claimOpOf(store, board, task, agent) {
  return store.get("SELECT id FROM ops WHERE state = 'queued' AND board = ? AND op IN ('task.claim', 'task.join', 'task.create') AND (target = ? OR proposes = ?) AND COALESCE(agent, '') = ? ORDER BY seq DESC LIMIT 1", board, task, task, agent ?? '')?.id ?? null;
}

export function heldClaim(store, board, task, agent) {
  return store.get('SELECT epoch, token FROM claims WHERE board = ? AND task = ? AND agent = ?', board, task, agent ?? '');
}

// ---- the lock (R-SYNC "Send lock") ---------------------------------------------------------------------------------

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// A lease row taken with BEGIN IMMEDIATE, on the wall clock (WAYSTONE_NOW never sets a timer length). A lease whose holder
// process is gone is broken, so a killed send never locks the outbox for its 60 s.
export function takeLock(store) {
  const holder = randomBytes(8).toString('hex');
  try {
    return store.tx(() => {
      const row = store.get('SELECT holder, pid, until FROM lock WHERE id = 1');
      if (row && row.until > Date.now() && alive(Number(row.pid))) return null;
      store.run('INSERT INTO lock (id, holder, pid, until) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, pid = excluded.pid, until = excluded.until', holder, process.pid, Date.now() + LOCK_MS);
      return holder;
    });
  } catch (e) {
    if (e.code === 'store_unwritable') return null;
    throw e;
  }
}
// Ruling 19: before each round, the holder renews its lease. false when another process holds the lock now (this
// lease ran out and was taken): the caller stops, so no batch is sent twice.
export function renewLock(store, holder) {
  try {
    return store.tx(() => Number(store.run('UPDATE lock SET until = ? WHERE id = 1 AND holder = ?', Date.now() + LOCK_MS, holder).changes) === 1);
  } catch { return false; }
}
export const releaseLock = (store, holder) => { try { store.tx(() => store.run('DELETE FROM lock WHERE id = 1 AND holder = ?', holder)); } catch { /* the lease runs out */ } };

// ---- versions -------------------------------------------------------------------------------------------------------

const parts = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };

// R-VER-6 from the client's side: the range accepts `ours` when ours is at or above minimum, and its major is one the
// server supports (not above the current major). Returns 'ok', 'client' (the client must upgrade) or 'server'.
export function rangeAccepts(range, ours) {
  const o = parts(ours);
  const min = parts(range?.minimum);
  const cur = parts(range?.current);
  if (!o || !min || !cur) return 'client';
  if (o[0] > cur[0]) return 'server';
  if (cmp(o, min) < 0) return 'client';
  return 'ok';
}

// ---- back-off ------------------------------------------------------------------------------------------------------

// R-VER-C4 jitter: up to 20 percent off each interval; WAYSTONE_JITTER=0 turns it off.
const jitter = (env, ms) => (env.WAYSTONE_JITTER === '0' ? ms : Math.round(ms * (1 - 0.2 * Math.random())));
// The meta back-off of a mark: step 1 waits 1 minute, then 2, 4, ... and stops growing at 60 minutes.
export const metaDelayMs = (step) => Math.min(2 ** (step - 1), 60) * 60_000;
// Transport back-off: 30 s, doubling, stops growing at 10 minutes.
export const transportDelayMs = (step) => Math.min(30_000 * 2 ** (step - 1), 600_000);

function retryAfterMs(h, now) {
  if (!h) return 0;
  if (/^\d+$/.test(h.trim())) return Number(h.trim()) * 1000;
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}

// ---- the network ---------------------------------------------------------------------------------------------------

// The time-out of one request, capped below the send lock's lease (ruling 19), so one request never outlives the lease
// renewed just before it.
export const MAX_NET_TIMEOUT_MS = LOCK_MS - 10_000;
export const netTimeoutMs = (env) => { const n = Number(env.WAYSTONE_NET_TIMEOUT_MS); return Math.min(Number.isInteger(n) && n > 0 ? n : 10_000, MAX_NET_TIMEOUT_MS); };

// One request. Never throws, and never returns a message from fetch, which can hold the URL. The URL's user name and
// password, if any, are dropped. Redirects are errors (an Authorization header never follows one).
// One request with a hard deadline over the whole exchange: connect, TLS handshake, headers and body. It uses node:http and
// node:https with no keep-alive agent and destroys the request at the deadline, so no socket or connect timer outlives it
// and the process can exit at once (C8). fetch could not: after its abort, undici's own 10 s connect time-out kept a
// stalled TLS handshake, and so the process, alive. Redirects are never followed (a 3xx is an answer, step 7). Any failure
// is { transport }, a fixed value: an error can hold the URL.
const MAX_BODY_BYTES = 8 * 1024 * 1024;
// Ruling 2 (wave 4): a /batch reply can carry shared task views at the count cap, so it is read up to 20 MiB, as pulls are.
const BATCH_MAX_BYTES = 20 * 1024 * 1024;
export function request(url, path, { method = 'GET', headers = {}, body, timeoutMs, maxBytes = MAX_BODY_BYTES }) {
  let u;
  try {
    u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return Promise.resolve({ transport: 'bad_url' });
  } catch { return Promise.resolve({ transport: 'bad_url' }); }
  const mod = u.protocol === 'https:' ? https : http;
  const data = body === undefined ? null : Buffer.from(body);
  return new Promise((resolve) => {
    let done = false;
    let req;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (v.transport) req?.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => finish({ transport: 'timeout' }), timeoutMs);
    try {
      // host, port and path only: the URL's user name and password never go out.
      req = mod.request({
        protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, method, agent: false,
        path: `${u.pathname.replace(/\/+$/, '')}${path}`,
        headers: { Accept: 'application/json', ...headers, ...(data ? { 'Content-Length': data.length } : {}) },
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          // N-2: a body over the cap is a transport failure, and the request is destroyed at once.
          size += c.length;
          if (size > maxBytes) { finish({ transport: 'too_large' }); return; }
          chunks.push(c);
        });
        res.on('error', () => finish({ transport: 'failed' }));
        res.on('end', () => {
          const h = res.headers;
          const get = (k) => { const v = h[String(k).toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v); };
          finish({ status: res.statusCode, headers: { get }, json: jparse(Buffer.concat(chunks).toString('utf8'), null), bytes: size });
        });
      });
      req.on('error', () => finish({ transport: 'failed' }));
      if (data) req.write(data);
      req.end();
    } catch { finish({ transport: 'failed' }); }
  });
}

// ---- the send ------------------------------------------------------------------------------------------------------

// The capability an op needs from GET /meta (R-VER-C8).
function capabilityOf(row, body, limits) {
  if (row.op === 'message.move') return 'move';
  if (row.op.startsWith('link.')) return 'links';
  // R-VER-C8 (wave 4): every request that only a shared-tasks server understands. A create asks for a shared task with
  // any of the four fields, and a break names one participation by its epoch.
  if (row.op === 'task.join' || row.op === 'task.finish') return 'shared-tasks';
  if (row.op === 'task.create' && body && ['participation', 'max', 'completion', 'blind'].some((k) => body[k] !== undefined)) return 'shared-tasks';
  if (row.op === 'task.break' && body?.epoch !== undefined) return 'shared-tasks';
  const lease = body?.leaseMs;
  if (typeof lease === 'number' && limits?.maxLeaseMs && lease > limits.maxLeaseMs) return 'checkout';
  return null;
}

const QUALIFIED = /^([a-z0-9][a-z0-9._-]{0,63}):([a-z0-9][a-z0-9._-]{0,63}):(msg_[0-9a-z]{8,64})$/;

// Send one server's outbox. server: its config name (the entry comes from routing.json under `home`) or an entry
// { name, url, token }. mode: 'write' (the immediate send of a write: a due meta check, a name check and one batch at
// most), 'sync' (honors both back-offs) or 'now' (sync --now: ignores both, once). Returns one `sync --json` server
// entry; its non-enumerable `outcomes` maps each op ID this send decided to { state, reason, detail, result }.
// deadline (an epoch ms, the routed MCP write, R10): no batch round starts after it, and each batch request waits only for
// the time left. tokenMark false (the MCP process, R13): a token that cannot be read sets no mark. sink (a Map): every
// outcome of this send is also put there, so a later write of the same process whose ops this send took finds them.
export async function sendOutbox({ home, server, env = process.env, migrations = MIGRATIONS, mode = 'sync', own = [], deadline = null, tokenMark = true, sink = null } = {}) {
  const e = { ...env, WAYSTONE_HOME: home ?? waystoneHome(env) };
  const config = loadRouting(e);
  const name = typeof server === 'string' ? server : server?.name;
  const entry = typeof server === 'string' ? (config?.valid ? config.servers.get(server) ?? null : null) : server;
  const out = { name, sent: 0, replayed: 0, refused: 0, attention: 0, expired: 0, queued: 0, error: null };
  const outcomes = new Map();
  Object.defineProperty(out, 'outcomes', { value: outcomes, enumerable: false });
  Object.defineProperty(out, 'reason', { value: null, enumerable: false, writable: true });
  Object.defineProperty(out, 'detail', { value: null, enumerable: false, writable: true });
  // The preflight result of this send, for the pull that follows it (G3): null when the send ran none.
  Object.defineProperty(out, 'pre', { value: null, enumerable: false, writable: true });
  const store = openServerStore(e.WAYSTONE_HOME, name);
  try {
    const holder = takeLock(store);
    if (!holder) {
      out.reason = 'locked';
      out.detail = `another waystone process is sending to ${name}`;
      // Stored on this process's own ops only (its write's ops), so outbox shows why they wait; never on another's.
      if (own.length) {
        try {
          store.tx(() => { for (const id of own) store.run("UPDATE ops SET reason = 'locked', detail = ? WHERE id = ? AND state = 'queued' AND reason IS NULL", out.detail, id); });
        } catch { /* the outbox is busy; the result still says locked */ }
      }
    } else {
      try {
        await sendLocked({ store, name, entry, config, env: e, migrations, mode, out, outcomes, holder, deadline, tokenMark });
      } finally {
        releaseLock(store, holder);
        if (sink) for (const [id, oc] of outcomes) { sink.delete(id); sink.set(id, oc); }
      }
    }
    out.queued = Number(store.get("SELECT COUNT(*) AS n FROM ops WHERE state = 'queued'").n);
  } finally { store.close(); }
  return out;
}

async function sendLocked({ store, name, entry, config, env, migrations, mode, out, outcomes, holder, deadline = null, tokenMark = true }) {
  const now = clock(env)();
  const ours = CONTRACT;
  const meta = kvGet(store, 'meta');

  // Housekeeping, before each send: ageing (R-SYNC-C4), migration (R-SYNC-C2) and the no_project hold.
  store.tx(() => {
    const lim = meta?.limits ?? {};
    const retention = Number.isInteger(lim.idempotencyRetentionMs) ? lim.idempotencyRetentionMs : RETENTION_FLOOR_MS;
    for (const r of store.all(`SELECT * FROM ops WHERE state = 'queued' AND op IN (${[...CLAIM_OPS].map(() => '?').join(',')})`, ...CLAIM_OPS)) {
      const lease = r.lease_ms ?? (Number.isInteger(lim.defaultLeaseMs) ? lim.defaultLeaseMs : DEFAULT_LEASE_MS);
      const age = now - r.age_from;
      const why = age > lease ? 'lease' : age > retention ? 'retention' : null;
      if (!why) continue;
      store.run("UPDATE ops SET state = 'expired', reason = ?, detail = NULL WHERE id = ?", why, r.id);
      outcomes.set(r.id, { state: 'expired', reason: why });
      out.expired++;
    }
    for (const r of store.all("SELECT * FROM ops WHERE state = 'queued' AND contract != ?", ours)) {
      const op = { op: r.op, board: r.board, ...(r.target ? { target: r.target } : {}), idempotencyKey: r.key, ...(r.agent ? { agent: r.agent } : {}), body: jparse(r.body, {}) };
      const res = migrateOp(op, r.contract, ours, migrations);
      if (res.op && OP_NAMES.has(res.op.op) && typeof res.op.board === 'string' && BOARD_RE.test(res.op.board)) {
        store.run('UPDATE ops SET op = ?, board = ?, target = ?, body = ?, contract = ? WHERE id = ?', res.op.op, res.op.board, res.op.target ?? null, JSON.stringify(res.op.body ?? {}), ours, r.id);
      } else {
        store.run("UPDATE ops SET state = 'attention', reason = 'migration', detail = NULL WHERE id = ?", r.id);
        outcomes.set(r.id, { state: 'attention', reason: 'migration' });
        out.attention++;
      }
    }
    if (config?.valid) {
      const gone = !config.servers.has(name);
      for (const r of store.all("SELECT id, basis, remote_key FROM ops WHERE state = 'queued' AND COALESCE(reason, '') != 'no_project'")) {
        if (gone || (r.basis === 'project' && config.byKey.get(r.remote_key)?.server !== name)) {
          store.run("UPDATE ops SET reason = 'no_project', detail = NULL WHERE id = ?", r.id);
          outcomes.set(r.id, { state: 'queued', reason: 'no_project' });
        }
      }
    }
  });

  // Mark every op still waiting with one reason for the whole send, and stop.
  const stop = (reason, detail, error = null) => {
    // A hold with its own reason keeps it (C-4): no_project, a dependency (F18, ruling 3) or a missing capability. The next
    // batch decides those again.
    store.tx(() => store.run("UPDATE ops SET reason = ?, detail = ? WHERE state = 'queued' AND COALESCE(reason, '') NOT IN ('no_project', 'dependency') AND COALESCE(reason, '') NOT LIKE 'capability_missing:%'", reason, detail));
    out.reason = reason;
    out.detail = detail;
    if (error) out.error = error;
  };

  if (!entry || !config?.valid || !config.servers.has(name)) { out.reason = 'no_project'; out.detail = `${name} is not in a valid routing config`; return; }
  if (kvGet(store, 'url_hash') !== urlHash(entry.url)) store.tx(() => kvSet(store, 'url_hash', urlHash(entry.url)));
  if (!store.get("SELECT 1 AS x FROM ops WHERE state = 'queued' AND COALESCE(reason, '') != 'no_project' LIMIT 1")) return;

  const pre = await preflight({ store, name, entry, env, mode, now, tokenMark });
  out.pre = pre;
  if (!pre.ok) {
    stop(pre.reason, pre.detail, pre.error);
    return;
  }
  const { tok, timeoutMs } = pre;
  let { probe } = pre;
  const startBackoff = (min = 0) => backoffStart(store, env, now, min);

  const known = kvGet(store, 'meta');
  const caps = new Set(known?.capabilities ?? []);
  const limits = known?.limits ?? {};
  if (!caps.has('batch')) {
    stop('capability_missing:batch', `${name} does not list the batch capability`);
    return;
  }
  const maxOps = Number.isInteger(limits.maxBatchOps) && limits.maxBatchOps > 0 ? limits.maxBatchOps : 100;

  // Wave 4: a reply over BATCH_MAX_BYTES sends the same ops again in halves, with their keys (the server replays what it
  // applied), down to one op; one op whose reply is still too large waits in attention as too_large. `cap` returns to
  // the full size after a reply that fits. `split` holds the ops of an oversized batch that still wait, so a write's
  // send goes on until they are decided.
  let cap = maxOps;
  const split = new Set();
  // An op that a later reply answered, or that buildBatch held, has its outcome for this send and stops the wait.
  const splitLeft = () => [...split].some((id) => !outcomes.has(id) && opRow(store, id)?.state === 'queued');
  for (let round = 0; round < 50 + 4 * maxOps; round++) {
    const max = probe ? 1 : cap;
    const batch = buildBatch(store, { caps, limits, maxOps: max, outcomes });
    if (!batch.length) return;
    if (deadline !== null && Date.now() >= deadline) {
      // R10: the write's time is up; what is left stays queued for `sync`.
      stop('unreachable', `${name} did not answer in time`);
      return;
    }
    if (!renewLock(store, holder)) {
      // The lease ran out and another process took the lock: it sends what is left.
      out.reason = 'locked';
      out.detail = `another waystone process is sending to ${name}`;
      return;
    }
    const res = await request(entry.url, '/batch', {
      method: 'POST', timeoutMs: deadline === null ? timeoutMs : Math.max(1, Math.min(timeoutMs, deadline - Date.now())), maxBytes: BATCH_MAX_BYTES,
      headers: { 'Content-Type': 'application/json', 'Waystone-Contract': ours, Authorization: `Bearer ${tok.token}` },
      body: JSON.stringify({ ops: batch.map((b) => b.wire) }),
    });
    if (res.transport === 'too_large') {
      for (const x of batch) { split.add(x.row.id); outcomes.delete(x.row.id); }
      if (batch.length > 1) { cap = Math.ceil(batch.length / 2); continue; }
      const r = batch[0].row;
      const detail = `${name}'s reply to this op is over ${BATCH_MAX_BYTES / 1024 / 1024} MiB`;
      store.tx(() => store.run("UPDATE ops SET state = 'attention', reason = 'too_large', detail = ? WHERE id = ?", detail, r.id));
      outcomes.set(r.id, { state: 'attention', reason: 'too_large', detail });
      out.attention++;
      continue;
    }
    const more = handleBatch({ store, name, env, now, res, batch, full: batch.length >= max, out, outcomes, stop, startBackoff, probe, tokenSource: tok.source });
    if (res.status === 200) cap = maxOps;
    const left = !res.transport && res.status === 200 && splitLeft();
    if ((!more || mode === 'write') && !left) return;
    probe = false;
  }
}

// Start or extend the transport back-off: 30 s, doubling, stops growing at 10 minutes (or `min`, a Retry-After).
export function backoffStart(store, env, now, min = 0) {
  const step = (kvGet(store, 'backoff')?.step ?? 0) + 1;
  const until = now + Math.max(jitter(env, transportDelayMs(step)), min);
  store.tx(() => kvSet(store, 'backoff', { step, until }));
  return until;
}

// The preflight that a send and a pull share (W2-2 G3): the token read, the back-off, the due mark checks, GET /meta with
// the name check (R-ROUTE-C10) and the range check (R-VER-C4, R-VER-C5, R-VER-C10), and the stop on a blocking mark.
// Returns { ok: true, tok, timeoutMs, probe } or { ok: false, reason, detail, error }. It stores marks, meta and the
// back-off, and never changes an op: the caller decides what a stop means for its ops.
export async function preflight({ store, name, entry, env, mode = 'sync', now = clock(env)(), tokenMark = true }) {
  const ours = CONTRACT;
  const no = (reason, detail, error = null) => ({ ok: false, reason, detail, error });
  const meta = kvGet(store, 'meta');

  // The token is read first, every time: a source that cannot be read is a blocking mark, and nothing goes out, not
  // even GET /meta (brief "Sending" step 3, C14).
  const tok = readToken(env, entry.token);
  if (tok.error) {
    if (tokenMark) store.tx(() => setMark(store, 'token', { source: tok.source, blocking: true }));
    return no('token', `the token of ${name} cannot be read from its ${tok.source} source`);
  }
  if (getMark(store, 'token')?.blocking) store.tx(() => clearMark(store, 'token'));

  const timeoutMs = netTimeoutMs(env);
  const backoff = kvGet(store, 'backoff');
  const inBackoff = mode !== 'now' && backoff && backoff.until > now;

  // The meta check (R-VER-C4, R-VER-C5, R-VER-C10) and the name check (R-ROUTE-C10): both read GET /meta, so one request
  // serves both.
  const eh = entryHash(name, entry.url);
  const upgrade = getMark(store, 'upgrade_required');
  const stripped = getMark(store, 'header_stripped');
  const markDue = (m) => m && (mode === 'now' || Date.parse(m.nextCheckAt) <= now);
  const nameDue = kvGet(store, 'name_checked') !== eh;
  let probe = false;
  // Brief step 3: a due R-VER-C4 check runs first, even in a transport back-off (C-NIT-1); a meta answer ends the back-off.
  // Otherwise the back-off holds the whole send, with no request at all (C8).
  if (inBackoff && !markDue(upgrade) && !markDue(stripped)) return no('backoff', `${name} did not answer; the next try is after ${iso(backoff.until)}`);
  const stale = !meta || !Number.isFinite(meta.fetchedAt) || now - meta.fetchedAt >= META_MAX_AGE_MS;
  if (mode === 'now' || stale || nameDue || markDue(upgrade) || markDue(stripped)) {
    const r = await request(entry.url, '/meta', { timeoutMs });
    const m = r.json;
    if (r.transport || r.status !== 200 || !m || typeof m.server?.name !== 'string' || !m.contract) {
      const until = backoffStart(store, env, now);
      // N-1: the due check ran and the server did not answer, so each due mark's next check waits for the back-off.
      // Otherwise the mark stays due, and every later write inside the back-off would ask for meta again and wait for
      // its time-out. The mark's step does not change: the check was not answered.
      store.tx(() => {
        for (const mk of [upgrade, stripped]) {
          if (!mk || !markDue(mk) || !(Date.parse(mk.nextCheckAt) < until)) continue;
          const { kind, ...data } = mk;
          setMark(store, kind, { ...data, nextCheckAt: iso(until) });
        }
      });
      return no('unreachable', `${name} did not answer`, `${name} did not answer GET /meta`);
    }
    store.tx(() => {
      kvSet(store, 'meta', { contract: m.contract, capabilities: Array.isArray(m.capabilities) ? m.capabilities : [], limits: m.limits ?? {}, server: m.server.name, fetchedAt: now });
      kvSet(store, 'name_checked', eh);
      kvSet(store, 'backoff', null);
    });
    if (m.server.name !== name) {
      store.tx(() => setMark(store, 'name_mismatch', { configName: name, serverName: String(m.server.name).slice(0, 64) }));
      return no('name_mismatch', `the config names ${name}, but the server reports ${String(m.server.name).slice(0, 64)}`, `${name} reports the name ${String(m.server.name).slice(0, 64)}`);
    }
    store.tx(() => clearMark(store, 'name_mismatch'));
    const side = rangeAccepts(m.contract, ours);
    // A check run for another reason (a config change) before the mark's step is due: the schedule stays.
    if (side !== 'ok' && upgrade && !markDue(upgrade)) return no('upgrade_required', markText(name, upgrade));
    if (side !== 'ok') {
      // Still refused, or refused for the first time: keep the mark, one more step (R-VER-C4).
      const prev = upgrade ?? (stripped ? { step: stripped.step } : null);
      const step = prev ? (prev.step ?? 0) + 1 : 1;
      store.tx(() => {
        setMark(store, 'upgrade_required', { range: { min: m.contract.minimum, current: m.contract.current }, upgrade: side, hint: HINTS[side], nextCheckAt: iso(now + jitter(env, metaDelayMs(step))), step });
        clearMark(store, 'header_stripped');
      });
      return no('upgrade_required', `${name} accepts contract ${m.contract.minimum} to ${m.contract.current}; ${HINTS[side]}`);
    }
    if (upgrade) store.tx(() => clearMark(store, 'upgrade_required')); // R-VER-C5: the range accepts this client now
    if (stripped) {
      // R-VER-C10: one probe for each back-off step, only when the step is due (C-NIT-2). A check run for another reason
      // leaves the mark blocking until then.
      if (!markDue(stripped)) return no('header_stripped', markText(name, stripped));
      probe = true;
    }
  } else {
    const blocking = getMarks(store).find((k) => BLOCKING.includes(k.kind));
    if (blocking) return no(blocking.kind, markText(name, blocking));
  }
  return { ok: true, tok, timeoutMs, probe };
}

// The next batch: queued ops in outbox order, without held ones (no_project), ops whose dependency is refused, in
// attention, expired or not in this batch (dependency), and ops whose capability the server lacks.
function buildBatch(store, { caps, limits, maxOps, outcomes }) {
  const rows = store.all("SELECT * FROM ops WHERE state = 'queued' AND COALESCE(reason, '') != 'no_project' ORDER BY seq");
  const batch = [];
  const index = new Map();
  const hold = [];
  for (const r of rows) {
    if (batch.length >= maxOps) break;
    const body = jparse(r.body, {});
    const wireDeps = [];
    let held = null;
    for (const d of jparse(r.depends_on, [])) {
      const dep = opRow(store, d);
      if (dep?.state === 'sent') continue;
      if (dep?.state === 'queued' && index.has(d)) { wireDeps.push(index.get(d)); continue; }
      held = d;
      break;
    }
    if (held) { hold.push([r.id, 'dependency']); continue; }
    const cap = capabilityOf(r, body, limits);
    if (cap && !caps.has(cap)) { hold.push([r.id, `capability_missing:${cap}`]); continue; }
    index.set(r.id, batch.length);
    batch.push({ row: r, wire: { op: r.op, board: r.board, ...(r.target ? { target: r.target } : {}), idempotencyKey: r.key, ...(r.agent ? { agent: r.agent } : {}), ...(wireDeps.length ? { dependsOn: wireDeps } : {}), body } });
  }
  if (hold.length || batch.length) {
    store.tx(() => {
      for (const [id, why] of hold) { store.run('UPDATE ops SET reason = ?, detail = NULL WHERE id = ?', why, id); outcomes.set(id, { state: 'queued', reason: why }); }
      for (const b of batch) store.run('UPDATE ops SET reason = NULL, detail = NULL WHERE id = ?', b.row.id);
    });
  }
  return batch;
}

const isRefusal = (body) => body && (body.reason === 'upgrade_required' || body.reason === 'server_upgrade_required');

// The checks that every answer of a send or a pull goes through, in this order (W2-2 G3): a transport failure, no
// Waystone-Contract-Supported (R-VER-C9), Deprecation (R-VER-C7), a version refusal (R-VER-C4, R-VER-C10), 401, and 429 or
// 5xx. Returns null when the answer passed them all, else the stop { reason, detail, error }: `unreachable` (the
// transport back-off has started), a blocking mark's kind, or `token` (the 401 mark).
export function answerStop({ store, name, env, now, res, tokenSource }) {
  if (res.transport) {
    backoffStart(store, env, now);
    return { reason: 'unreachable', detail: `${name} did not answer`, error: `${name} did not answer` };
  }
  // R-VER-C9: an answer without Waystone-Contract-Supported did not come from the server's code: a transport error.
  if (!res.headers.get('waystone-contract-supported')) {
    backoffStart(store, env, now);
    const t = `${name} answered ${res.status} without its contract header`;
    return { reason: 'unreachable', detail: t, error: t };
  }
  const body = res.json;
  // R-VER-C7: a deprecation warning, cleared by the first answer without Deprecation.
  const dep = res.headers.get('deprecation');
  store.tx(() => {
    if (dep) {
      const s = Date.parse(res.headers.get('sunset') ?? '');
      setMark(store, 'deprecation', { sunset: Number.isFinite(s) ? iso(s) : null });
    } else clearMark(store, 'deprecation');
  });
  if (isRefusal(body)) {
    const range = body.contract ?? {};
    // Ruling 16: the client's last meta result decides, including a meta check run earlier in this same send.
    const lastMeta = kvGet(store, 'meta')?.contract;
    const metaAccepts = !!lastMeta && rangeAccepts(lastMeta, CONTRACT) === 'ok';
    store.tx(() => {
      if (body.clientVersion === null && metaAccepts) {
        // R-VER-C10: the client sent Waystone-Contract, the server saw none, and its last meta range accepts the client:
        // something between strips the header. Keep the mark; check again on the back-off.
        const step = (getMark(store, 'header_stripped')?.step ?? 0) + 1;
        setMark(store, 'header_stripped', { nextCheckAt: iso(now + jitter(env, metaDelayMs(step))), step });
      } else {
        const up = body.upgrade === 'server' || body.reason === 'server_upgrade_required' ? 'server' : 'client';
        const step = (getMark(store, 'upgrade_required')?.step ?? 0) + 1;
        setMark(store, 'upgrade_required', { range: { min: range.minimum ?? null, current: range.current ?? null }, upgrade: up, hint: HINTS[up], nextCheckAt: iso(now + jitter(env, metaDelayMs(step))), step });
      }
    });
    const m = getMarks(store).find((k) => BLOCKING.includes(k.kind));
    return { reason: m.kind, detail: markText(name, m), error: null };
  }
  if (res.status === 401) {
    store.tx(() => setMark(store, 'token', { source: tokenSource, blocking: false }));
    const t = `${name} refused the token (401)`;
    return { reason: 'token', detail: t, error: t };
  }
  if (res.status === 429 || res.status >= 500) {
    backoffStart(store, env, now, res.status === 429 ? retryAfterMs(res.headers.get('retry-after'), now) : 0);
    const why = body && typeof body.reason === 'string' ? ` ${body.reason.slice(0, 64)}` : '';
    const t = `${name} answered ${res.status}${why}`;
    return { reason: 'unreachable', detail: t, error: t };
  }
  return null;
}

// Apply one /batch answer (brief "Outcomes"). Returns true when another batch may follow at once.
function handleBatch({ store, name, env, now, res, batch, full, out, outcomes, stop, startBackoff, probe, tokenSource }) {
  const s = answerStop({ store, name, env, now, res, tokenSource });
  if (s) {
    stop(s.reason, s.detail, s.error);
    return false;
  }
  const body = res.json;
  if (res.status !== 200 || !Array.isArray(body?.results)) {
    startBackoff();
    const why = body && typeof body.reason === 'string' ? ` ${body.reason.slice(0, 64)}` : '';
    stop('unreachable', `${name} answered ${res.status}${why}`, `${name} answered ${res.status}${why}`);
    return false;
  }
  // A success clears the transport back-off, a 401 token mark and the header mark of a probe that got through.
  let retarget = false;
  let applied = 0;
  store.tx(() => {
    kvSet(store, 'backoff', null);
    clearMark(store, 'token');
    if (probe) clearMark(store, 'header_stripped');
    const byIndex = new Map(body.results.filter((x) => x && Number.isInteger(x.index)).map((x) => [x.index, x]));
    batch.forEach((b, i) => {
      const r = b.row;
      const x = byIndex.get(i);
      // No answer for the op, or an earlier result in this batch already decided it (R-SYNC-C6 attention).
      if (!x || outcomes.get(r.id)?.state === 'attention') return;
      const st = Number(x.status);
      if (st >= 200 && st < 300) {
        store.run("UPDATE ops SET state = 'sent', reason = NULL, detail = NULL, body = '{}' WHERE id = ?", r.id);
        const result = x.result ?? {};
        if (result.replayed === true) out.replayed++; else out.sent++;
        keepClaim(store, r, result);
        outcomes.set(r.id, { state: 'sent', result });
        applied++;
        return;
      }
      const err = x.error ?? {};
      const reason = typeof err.reason === 'string' ? err.reason.slice(0, 64) : `http_${st}`;
      const detail = typeof err.message === 'string' ? err.message.slice(0, 300) : null;
      if (st >= 500 || st === 429) {
        store.run("UPDATE ops SET reason = 'unreachable', detail = ? WHERE id = ?", `${name} answered ${st} for this op`, r.id);
        outcomes.set(r.id, { state: 'queued', reason: 'unreachable', detail: `${name} answered ${st} for this op` });
        return;
      }
      if (st === 424) {
        store.run("UPDATE ops SET reason = 'dependency', detail = NULL WHERE id = ?", r.id);
        outcomes.set(r.id, { state: 'queued', reason: 'dependency' });
        return;
      }
      if (st === 409 && reason === 'message_moved') {
        // R-SYNC-C5: retarget once to next[0], with the same key; a second move refuses it.
        const m = QUALIFIED.exec(Array.isArray(err.next) ? String(err.next[0] ?? '') : '');
        if (!r.retargeted && m && m[1] === name && r.target) {
          store.run('UPDATE ops SET board = ?, target = ?, ref = ?, retargeted = 1, reason = NULL, detail = NULL WHERE id = ?', m[2], m[3], `${name}:${m[2]}:${m[3]}`, r.id);
          outcomes.set(r.id, { state: 'queued', reason: null, retargeted: true });
          retarget = true;
          return;
        }
      }
      if (st === 409 && reason === 'message_exists') {
        // R-SYNC-C6: this op, and every queued op that names its ID or depends on it, needs attention.
        store.run("UPDATE ops SET state = 'attention', reason = 'message_exists', detail = ? WHERE id = ?", detail, r.id);
        outcomes.set(r.id, { state: 'attention', reason: 'message_exists', detail });
        out.attention++;
        attentionOf(store, r, outcomes, out);
        return;
      }
      store.run("UPDATE ops SET state = 'refused', reason = ?, detail = ? WHERE id = ?", reason, detail, r.id);
      outcomes.set(r.id, { state: 'refused', reason, detail });
      out.refused++;
    });
  });
  // Ops beyond a full batch, or a retargeted op, go in the next batch of a sync. An op that stays queued does not.
  return retarget || (full && applied > 0);
}

function attentionOf(store, root, outcomes, out) {
  const id = root.proposes;
  const todo = [root.id];
  const seen = new Set(todo);
  while (todo.length) {
    const cur = todo.pop();
    for (const r of store.all("SELECT id, names, depends_on FROM ops WHERE state = 'queued'")) {
      if (seen.has(r.id)) continue;
      if (!jparse(r.depends_on, []).includes(cur) && !(id && jparse(r.names, []).includes(id))) continue;
      seen.add(r.id);
      todo.push(r.id);
      store.run("UPDATE ops SET state = 'attention', reason = 'message_exists', detail = NULL WHERE id = ?", r.id);
      outcomes.set(r.id, { state: 'attention', reason: 'message_exists' });
      out.attention++;
    }
  }
}

// The claims this client holds, for the holder ops that follow (brief "Claims").
function keepClaim(store, r, result) {
  const task = result?.message?.id ?? r.target; // a result without a message still names its task by the op's target
  const agent = r.agent ?? '';
  if (!task) return;
  // A join keeps its participation as a claim (R-SHARE-14: one per actor and task), and a rejoin replaces it. A finish
  // ends every participation, so it drops the row first, whatever its result carries (ruling 17).
  if (['task.release', 'task.complete', 'task.fail', 'task.cancel', 'task.finish'].includes(r.op)) {
    store.run('DELETE FROM claims WHERE board = ? AND task = ? AND agent = ?', r.board, task, agent);
  } else if (Number.isInteger(result.epoch) && typeof result.token === 'string') {
    store.run('INSERT INTO claims (board, task, agent, epoch, token, until) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (board, task, agent) DO UPDATE SET epoch = excluded.epoch, token = excluded.token, until = excluded.until', r.board, task, agent, result.epoch, result.token, result.until ?? null);
  }
}

// ---- what brief, inbox and outbox show --------------------------------------------------------------------------

// One mark as brief shows it: the frozen keys only.
export function markJson(m) {
  switch (m.kind) {
    case 'upgrade_required': return { kind: m.kind, range: { min: m.range?.min ?? null, current: m.range?.current ?? null }, upgrade: m.upgrade, hint: m.hint, nextCheckAt: m.nextCheckAt, step: m.step };
    case 'header_stripped': return { kind: m.kind, nextCheckAt: m.nextCheckAt, step: m.step };
    case 'name_mismatch': return { kind: m.kind, configName: m.configName, serverName: m.serverName };
    case 'token': return { kind: m.kind, source: m.source };
    case 'deprecation': return { kind: m.kind, sunset: m.sunset ?? null };
    case 'renamed': return { kind: m.kind, from: m.from };
    default: return { kind: m.kind };
  }
}

export function markText(name, m) {
  switch (m.kind) {
    case 'upgrade_required': return `${name}: upgrade required: the server accepts contract ${m.range?.min} to ${m.range?.current}; ${m.hint}; next check at ${m.nextCheckAt}`;
    case 'header_stripped': return `${name}: the Waystone-Contract header does not reach the server (something between strips it); next check at ${m.nextCheckAt}`;
    case 'name_mismatch': return `${name}: the config names the server ${m.configName}, but it reports ${m.serverName}; nothing is sent until they match`;
    case 'token': return m.blocking ? `${name}: the token cannot be read from its ${m.source} source; writes stay queued` : `${name}: the server refused the token from its ${m.source} source (401)`;
    case 'deprecation': return `${name}: the server deprecates this client's contract version${m.sunset ? `, until ${m.sunset.slice(0, 10)}` : ''}; update the waystone client`;
    case 'renamed': return `${name}: its outbox moved here from ${m.from}, the server's old name in the config`;
    default: return `${name}: ${m.kind}`;
  }
}

// The hold of brief "Sending" step 13, read without a send: a queued op whose server left a valid config, or a project op
// whose key no longer routes to its server, shows as held with no_project before the next send stores it. Reads only.
function viewRow(config, name, r) {
  if (r.state !== 'queued' || r.reason === 'no_project' || !config?.valid) return r;
  const held = !config.servers.has(name) || (r.basis === 'project' && config.byKey.get(r.remote_key)?.server !== name);
  return held ? { ...r, reason: 'no_project', detail: null } : r;
}

// The servers part of brief and inbox: every server in a valid config and every store under the home. Reads only.
export function serversView(home, config) {
  const names = new Set(listServerStores(home));
  if (config?.valid) for (const n of config.servers.keys()) names.add(n);
  const list = [];
  for (const name of [...names].sort()) {
    const view = { name, counts: { queued: 0, refused: 0, attention: 0, expired: 0 }, ops: [], marks: [] };
    let holds = [];
    if (existsSync(join(serversDir(home), name, 'state.db'))) {
      const s = openServerStore(home, name);
      try {
        for (const r of s.all('SELECT state, COUNT(*) AS n FROM ops GROUP BY state')) if (r.state in view.counts) view.counts[r.state] = Number(r.n);
        // Ruling 3: every op not queued, and every queued op held with no_project or dependency.
        view.ops = s.all("SELECT * FROM ops WHERE state != 'sent' ORDER BY seq").map((r) => viewRow(config, name, r))
          .filter((r) => r.state !== 'queued' || r.reason === 'no_project' || r.reason === 'dependency').map((r) => opJson(name, r));
        view.marks = getMarks(s);
        // R-VER-C8: queued ops held for a capability the server does not list, one line for each capability.
        holds = s.all("SELECT reason, COUNT(*) AS n FROM ops WHERE state = 'queued' AND reason LIKE 'capability_missing:%' GROUP BY reason ORDER BY reason")
          .map((h) => { const n = Number(h.n); return `${name}: ${n} ${n === 1 ? 'op waits' : 'ops wait'} for the capability ${h.reason.slice('capability_missing:'.length)}, which the server does not list`; });
        Object.defineProperty(view, 'backoffUntil', { value: kvGet(s, 'backoff')?.until ?? null, enumerable: false });
      } finally { s.close(); }
    }
    Object.defineProperty(view, 'texts', { value: [...view.marks.map((m) => markText(name, m)), ...holds], enumerable: false });
    view.marks = view.marks.map(markJson);
    list.push(view);
  }
  return list;
}

// Every op of every store (or of one), for `outbox`.
export function listOps(home, only, config = null) {
  const out = [];
  for (const name of listServerStores(home)) {
    if (only && name !== only) continue;
    const s = openServerStore(home, name);
    try { for (const r of s.all("SELECT * FROM ops WHERE state != 'sent' ORDER BY seq")) out.push(opJson(name, viewRow(config, name, r))); } finally { s.close(); }
  }
  return out;
}

// Find an op by ID in any store (or in one). Returns { name } or null.
// Op IDs are one sequence for each server store (ruling 6), so one ID can wait in two stores: then --server must pick.
export function findOp(home, id, only) {
  const found = [];
  for (const name of listServerStores(home)) {
    if (only && name !== only) continue;
    const s = openServerStore(home, name);
    try { if (s.get("SELECT 1 AS x FROM ops WHERE id = ? AND state != 'sent'", id)) found.push(name); } finally { s.close(); }
  }
  if (found.length > 1) usage(`the op ${id} waits in the outboxes of ${found.join(', ')}`, `pass --server ${found[0]}`);
  return found.length ? { name: found[0] } : null;
}

// outbox retry: queue the op again, with its key, at its position. An expired claim gets a new age. A dependency that
// was dropped is forgotten. A project op held with no_project is released (ruling 18): it becomes an explicit op, the
// person's own choice of its server and board, so it is sent while its server stays in the config.
export function retryOp(store, id, env, config = null) {
  return store.tx(() => {
    const r = opRow(store, id);
    if (!r || r.state === 'sent') return null;
    const deps = jparse(r.depends_on, []).filter((d) => opRow(store, d));
    // Held now: stored by a send, or as brief and outbox show it from the config (viewRow).
    const held = r.reason === 'no_project' || viewRow(config, store.board, r).reason === 'no_project';
    const release = held && r.basis === 'project' ? 'explicit' : r.basis;
    store.run("UPDATE ops SET state = 'queued', reason = NULL, detail = NULL, retargeted = 0, depends_on = ?, basis = ?, remote_key = CASE WHEN ? = 'explicit' THEN NULL ELSE remote_key END, age_from = CASE WHEN state = 'expired' THEN ? ELSE age_from END WHERE id = ?", JSON.stringify(deps), release, release, clock(env)(), id);
    return opJson(store.board, opRow(store, id));
  });
}

export function dropOp(store, id) {
  return store.tx(() => {
    const r = opRow(store, id);
    if (!r || r.state === 'sent') return null;
    store.run('DELETE FROM ops WHERE id = ?', id);
    return opJson(store.board, r);
  });
}
