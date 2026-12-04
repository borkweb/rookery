// testkit.mjs — helpers for the server-node tests: a scratch store, a server on port 0, and a small HTTP client.
// These are smoke and unit tests. The acceptance gate is the conformance suite (spec/README.md, "How a server claims
// conformance").
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConfig, hashToken } from './lib/config.mjs';
import { CURRENT } from './lib/version.mjs';
import { startServer } from './server.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..');
export const CONTROL = 'test-control-token-0000000000001';
export const PROBE = 'probe-token-000000000001';
export const TOKENS = { alice: 'alice-token-000000000001', bob: 'bob-token-000000000001', carol: 'carol-token-000000000001', dave: 'dave-token-000000000001' };

// The reset body every fixture uses: four persons, alpha (team a) and beta (team b).
export const RESET = {
  serverName: 'test',
  persons: Object.entries(TOKENS).map(([person, token]) => ({ person, token })),
  boards: [
    { name: 'alpha', title: 'Alpha', team: 'a', grants: { alice: ['read', 'write', 'claim'], bob: ['read', 'write', 'claim'], dave: ['read', 'write', 'claim', 'resolve', 'manage'] } },
    { name: 'beta', title: 'Beta', team: 'b', grants: { '*': ['read', 'write'], carol: ['claim'] } },
  ],
  proofPolicy: { origins: ['server'] },
  clock: '2030-01-01T00:00:00.000Z',
};

export function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), 'waystone-server-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function testModeConfig(dir, extra = {}) {
  return { serverName: 'test', store: join(dir, 'test.db'), testMode: true, controlToken: { sha256: hashToken(CONTROL), chars: CONTROL.length }, ...extra };
}

export function productionConfig(dir, extra = {}) {
  return {
    serverName: 'test',
    store: join(dir, 'production.db'),
    persons: [{ person: 'probe', tokenHashes: [hashToken(PROBE)] }],
    boards: [{ name: 'probe', title: 'Probe', team: 'probe', grants: { probe: ['read', 'write'] } }],
    ...extra,
  };
}

// Starts a server in this process. Returns { url, app, close, req, reset, dir }.
export async function start(rawConfig) {
  const s = await startServer(checkConfig(rawConfig));
  const req = client(s.url);
  return { ...s, req, reset: (extra = {}) => req('POST', '/test/reset', { token: CONTROL, body: { ...RESET, ...extra } }) };
}

// A test-mode server on a scratch store, reset with RESET. The caller closes it.
export async function testServer(extra = {}) {
  const { dir, cleanup } = scratchDir();
  const s = await start(testModeConfig(dir, extra));
  const r = await s.reset();
  if (r.status !== 200) throw new Error(`reset failed: ${JSON.stringify(r.body)}`);
  return { ...s, dir, close: async () => { await s.close(); cleanup(); } };
}

// req(method, path, {token, person, agent, key, version, body, raw, headers}) => {status, headers, body, text}.
// version null sends no Waystone-Contract header. raw sends a string body as is.
export function client(base) {
  return async function req(method, path, o = {}) {
    const headers = { ...(o.headers ?? {}) };
    if (o.version !== null) headers['Waystone-Contract'] = o.version ?? CURRENT;
    const token = o.token ?? (o.person ? TOKENS[o.person] : undefined);
    if (token) headers.Authorization = `Bearer ${token}`;
    if (o.agent) headers['Waystone-Agent'] = o.agent;
    if (o.key) headers['Idempotency-Key'] = o.key;
    let body;
    if (o.raw !== undefined) body = o.raw;
    else if (o.body !== undefined) body = JSON.stringify(o.body);
    if (body !== undefined) headers['Content-Type'] ??= 'application/json';
    const res = await fetch(base + path, { method, headers, body, signal: o.signal });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, headers: res.headers, body: json, text };
  };
}

// Writes a config file and starts the CLI server in a child process. Resolves to { url, child, stop }, or rejects
// with { code, stderr } when the server exits first.
export function spawnServer(config, file) {
  writeFileSync(file, JSON.stringify(config, null, 2));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(HERE, 'server.mjs'), '--config', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = /listening on (\S+)/.exec(out);
      if (m) resolve({ url: m[1], child, stop: () => new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); }) });
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => reject(Object.assign(new Error(`server exited ${code}: ${err}`), { code, stderr: err })));
  });
}

// An MCP client for test_mcp.mjs and bounds_mcp.mjs, on a server {req}. rpc sends one JSON-RPC message to /mcp as
// person, with the session sid when given, and no Waystone-Contract header unless o.version; init opens a session and
// returns its ID; tool calls a tool and returns {isError, text, json}.
export function mcpClient(srv) {
  const check = (ok, text) => { if (!ok) throw new Error(text); };
  const rpc = (person, sid, msg, o = {}) => srv.req(o.method ?? 'POST', '/mcp', {
    version: o.version ?? null, person, raw: o.raw ?? (msg === undefined ? undefined : JSON.stringify(msg)),
    headers: { ...(sid ? { 'Mcp-Session-Id': sid } : {}), ...(o.headers ?? {}) },
  });
  const init = async (person, name = 'Test Client') => {
    const r = await rpc(person, null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } } });
    check(r.status === 200, `initialize: ${r.status} ${r.text}`);
    return r.headers.get('mcp-session-id');
  };
  let id = 100;
  const tool = async (person, sid, name, args, o = {}) => {
    const r = await rpc(person, sid, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }, o);
    check(r.status === 200, `tools/call ${name}: ${r.status} ${r.text}`);
    const { isError, content: [{ text }] } = r.body.result;
    return { isError, text, json: isError ? null : JSON.parse(text) };
  };
  return { rpc, init, tool };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Seeding in SQL, for the work and bounds tests (test_work.mjs, bounds_tasks.mjs), where seeding over HTTP would take
// minutes. Copies the task `src` (its message, label rows and task row) n times, with the task columns in `set`; a set
// state also sets board.task. ids are msg_<prefix><n> and unique within the store. Runs inside the caller's
// transaction. Returns the new IDs.
let cloned = 0;
export function cloneTask(store, src, n, { set = {}, channel = null, prefix = 'seed' } = {}) {
  const m = store.get('SELECT * FROM messages WHERE id = ?', src);
  const t = store.get('SELECT * FROM tasks WHERE id = ?', src);
  const task = store.get("SELECT kv FROM message_labels WHERE msg = ? AND key = 'board.task'", m.seq);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = `msg_${prefix}${(cloned++).toString(36).padStart(8, '0')}`;
    const seq = Number(store.run('INSERT INTO messages (id, board, channel, text, text_fold, by, blocks, created_at, inbox_for) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, m.board, channel ?? m.channel, m.text, m.text_fold, m.by, m.blocks, m.created_at, m.inbox_for).lastInsertRowid);
    store.run('INSERT INTO message_labels (msg, key, kv) SELECT ?, key, kv FROM message_labels WHERE msg = ? ORDER BY rowid', seq, m.seq);
    if (t) {
      const row = { ...t, ...set, id };
      delete row.seq;
      const cols = Object.keys(row);
      store.run(`INSERT INTO tasks (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((c) => row[c]));
      if (set.state && task) {
        let kv = store.get("SELECT id FROM label_values WHERE key = 'board.task' AND value = ?", set.state)?.id;
        if (kv === undefined) kv = Number(store.run("INSERT INTO label_values (key, value) VALUES ('board.task', ?)", set.state).lastInsertRowid);
        store.run("UPDATE message_labels SET kv = ? WHERE msg = ? AND key = 'board.task'", kv, seq);
      }
    }
    ids.push(id);
  }
  return ids;
}
