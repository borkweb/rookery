// testkit.mjs — fixtures for the waystone tests (not a test file). Every test builds its environment from scratch, never
// from process.env: a temporary HOME and WAYSTONE_HOME, and a PATH that holds only the stub herdr, node's directory and
// /usr/bin:/bin, so a live herdr or an installed waystone is unreachable.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HERDR_STUB } from './herdr-stub.mjs';
import { makeCtx } from './lib/model.mjs';
import { resolveActor } from './lib/actor.mjs';
import { openStore } from './lib/store.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const CLI = join(HERE, 'waystone.mjs');
export const MCP = join(HERE, 'mcp.mjs');
export const NODE = process.execPath;
const NODE_DIR = dirname(NODE);

// A box is removed when the test process exits. A detached child can still be writing into it, so retry for a while.
function removeBox(root) {
  for (let i = 0; ; i++) {
    try { rmSync(root, { recursive: true, force: true }); return; } catch (e) {
      if (i >= 40 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

export function newRook() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rook-')));
  process.on('exit', () => removeBox(root));
  const b = { root, bin: join(root, 'bin'), home: join(root, 'home'), log: join(root, 'herdr.log'), rk: join(root, 'waystone-home') };
  for (const d of [b.bin, b.home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(b.bin, 'herdr'), HERDR_STUB, { mode: 0o755 });
  return b;
}

export const stubPath = (b) => `${b.bin}:${NODE_DIR}:/usr/bin:/bin`;
export const barePath = () => `${NODE_DIR}:/usr/bin:/bin`;
export const calls = (b) => { try { return readFileSync(b.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

// Git isolation (W2-1 test ruling 1): HOME, XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL point into the box, and the system
// config is off, for git run by a test and for the CLI alike. No test reads or writes the real home.
export const gitIsolation = (b) => ({ HOME: b.home, XDG_CONFIG_HOME: join(b.root, 'xdg'), GIT_CONFIG_GLOBAL: join(b.root, 'gitconfig-global'), GIT_CONFIG_NOSYSTEM: '1' });

// Run git in `cwd` under the box's isolation. Returns { code, out, err }; `check` throws on a non-zero exit.
export function git(b, cwd, args, { check = true } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...gitIsolation(b), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  if (check && r.status !== 0) throw new Error(`git ${args.join(' ')} exited ${r.status}: ${r.stderr}`);
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

// A repo with one commit. `origin`, when given, is its remote.origin.url, set in the repository config.
export function mkRepo(b, name = 'repo', { origin } = {}) {
  const r = join(b.root, name);
  mkdirSync(r, { recursive: true });
  git(b, r, ['init', '-q', '-b', 'main']);
  writeFileSync(join(r, 'f.txt'), 'x\n');
  git(b, r, ['add', '.']);
  git(b, r, ['commit', '-q', '-m', 'init']);
  if (origin !== undefined) git(b, r, ['config', '--local', 'remote.origin.url', origin]);
  return realpathSync(r);
}

// watch gives herdr only named herdr variables, so the stub's HERDR_STUB_* settings cannot ride in the environment. A
// wrapper herdr loads them from the file beside it, then requires the stub into the same process (a killed wrapper
// leaves no child). One directory per distinct setting, so a watch still running never reads a later call's settings.
function herdrWrapper(b, settings) {
  const json = JSON.stringify(settings);
  const dir = join(b.root, `herdr-${createHash('sha256').update(json).digest('hex').slice(0, 16)}`);
  if (existsSync(join(dir, 'herdr'))) return dir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'herdr-stub.json'), json);
  writeFileSync(join(dir, 'herdr'), `#!/usr/bin/env node\nObject.assign(process.env, JSON.parse(require('node:fs').readFileSync(__dirname + '/herdr-stub.json', 'utf8')));\nrequire(${JSON.stringify(join(b.bin, 'herdr'))});\n`, { mode: 0o755 });
  return dir;
}

// An undefined value in `extra` removes the variable.
export function env(b, extra = {}) {
  const e = { PATH: undefined, ...gitIsolation(b), WAYSTONE_HOME: b.rk, WAYSTONE_PROFILE: 'tester', HERDR_STUB_LOG: b.log, ...extra };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  if (!('PATH' in extra)) e.PATH = `${herdrWrapper(b, Object.fromEntries(Object.entries(e).filter(([k]) => k.startsWith('HERDR_STUB_'))))}:${stubPath(b)}`;
  return e;
}

const wrap = (r) => ({ code: r.status ?? r.code, out: r.stdout ?? r.out, err: r.stderr ?? r.err, json: () => JSON.parse(r.stdout ?? r.out), errJson: () => JSON.parse((r.stderr ?? r.err).trim()) });

export function rk(b, args, extra = {}, opts = {}) {
  return wrap(spawnSync(NODE, [CLI, ...args], { env: env(b, extra), encoding: 'utf8', timeout: 40_000, cwd: opts.cwd ?? b.root, input: opts.input }));
}

export function rkAsync(b, args, extra = {}, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(NODE, [CLI, ...args], { env: env(b, extra), cwd: opts.cwd ?? b.root });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code, sig) => resolve(wrap({ code, out, err, sig })));
    p.stdin.end(opts.input ?? '');
    opts.onStart?.(p);
  });
}

// An in-process context on the box's store: the domain functions without a spawn.
export async function inproc(b, { as = 'tester', extra = {} } = {}) {
  const e = env(b, { WAYSTONE_PROFILE: undefined, ...extra });
  const store = await openStore({ env: e });
  const ctx = makeCtx({ store, env: e, ...resolveActor(e, { as }) });
  return { ctx, store, close: () => store.close() };
}

// Run a waystone command as another profile on the same store.
export const as = (b, profile, args, extra = {}) => rk(b, args, { WAYSTONE_PROFILE: profile, ...extra });

// Speak newline-delimited JSON-RPC to mcp.mjs. messages: objects; returns the parsed stdout lines.
export async function mcpSession(b, messages, extra = {}, { nodeArgs = [], exactEnv } = {}) {
  const p = spawn(NODE, [...nodeArgs, MCP], { env: exactEnv ?? env(b, extra), cwd: b.root });
  let out = ''; let err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  const closed = new Promise((r) => p.on('close', (code) => r(code)));
  for (const m of messages) p.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
  p.stdin.end();
  const code = await closed;
  return { code, err, lines: out.split('\n').filter(Boolean), replies: out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }) };
}

export const INIT = (name = 'Test Client', v = '2025-06-18') => ({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v, clientInfo: { name } } });
export const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
export const toolJson = (reply) => JSON.parse(reply.result.content[0].text);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One HTTP request to a running `waystone ui`. node:http, so the test sets Host itself (null sends none). By default the
// request carries the right Host, the token and the contract version; a write also carries the own Origin.
export async function uiRequest(ui, { method = 'GET', path = '/', host, origin, token, contract = '0.3.0', agent, body, headers = {} } = {}) {
  const { request } = await import('node:http');
  const h = { ...headers };
  const theHost = host === undefined ? `127.0.0.1:${ui.port}` : host;
  if (theHost !== null) h.Host = theHost;
  const theOrigin = origin === undefined ? (method === 'GET' || method === 'HEAD' ? null : `http://${theHost}`) : origin;
  if (theOrigin !== null) h.Origin = theOrigin;
  const theToken = token === undefined ? ui.token : token;
  if (theToken !== null) h['Waystone-UI-Token'] = theToken;
  if (contract !== null) h['Waystone-Contract'] = contract;
  if (agent !== undefined) h['Waystone-Agent'] = agent;
  const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = data.length; }
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: ui.port, method, path, headers: h, setHost: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---- W2-1: routing, the outbox and a real server ---------------------------------------------------------------

export const ROOT = join(HERE, '..');
export const CONTROL_TOKEN = 'test-control-token-0000000000001';
export const ALICE = 'alice-token-000000000001';
export const BOB = 'bob-token-000000000001';
export const CONTRACT_VERSION = '0.3.0';

// <WAYSTONE_HOME>/routing.json: an object is written as JSON, a string as it is.
export function writeRouting(b, cfg) {
  mkdirSync(b.rk, { recursive: true });
  writeFileSync(join(b.rk, 'routing.json'), typeof cfg === 'string' ? cfg : JSON.stringify(cfg, null, 2));
}

// One routed project: a checkout whose origin gives `key`, a server `name` at `url` with the token in WAYSTONE_TOKEN, and
// the project's board. Returns the checkout's path. The CLI environment needs { WAYSTONE_TOKEN: token } (tokenEnv).
export function routedRepo(b, { url, name = 'example', key = 'git.example.test/org/web', board = 'team-web', repo = 'web', servers = {}, projects = [] } = {}) {
  const r = mkRepo(b, repo, { origin: `https://${key}.git` });
  writeRouting(b, {
    servers: { [name]: { url, token: 'env:WAYSTONE_TOKEN' }, ...servers },
    projects: [{ remotes: [key], server: name, ...(board ? { board } : {}) }, ...projects],
  });
  return r;
}
export const tokenEnv = (token = ALICE, extra = {}) => ({ WAYSTONE_TOKEN: token, ...extra });

// One HTTP request to a server under test, as a client of the contract would send it. Returns { status, headers, json }.
export async function api(url, method, path, { token = ALICE, body, key, agent, contract = CONTRACT_VERSION } = {}) {
  const headers = {};
  if (contract) headers['Waystone-Contract'] = contract;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['Idempotency-Key'] = key;
  if (agent) headers['Waystone-Agent'] = agent;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(new URL(path.replace(/^\//, ''), url), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

export const board = (name, grants = { alice: ['read', 'write', 'claim', 'resolve', 'manage'], bob: ['read', 'write', 'claim'] }) => ({ name, title: name, team: name, grants });

// The body of POST /test/reset: alice and bob, and the boards given.
export const resetBody = ({ serverName = 'example', boards = [board('team-web')] } = {}) => ({
  serverName, persons: [{ person: 'alice', token: ALICE }, { person: 'bob', token: BOB }], boards, proofPolicy: { origins: ['server'] },
});

// Start server-node in test mode on `store` (a path; default a new one in the box) and wait for its URL. With `reset`, seed
// it through POST /test/reset with the control token (F22); a restart on the same store passes no reset and keeps its
// data. The server's name comes from its config file, not from the store, so a restart passes `serverName` (the default
// is the reset's) to keep the name it had. Returns { url, store, stop }. The process is killed when the test process exits.
export async function startServerNode(b, { store = join(b.root, `server-${Date.now()}-${Math.random().toString(16).slice(2)}.db`), reset, serverName = reset?.serverName } = {}) {
  let config = join(ROOT, 'server-node', 'ci', 'test-mode.json');
  if (serverName) {
    const named = { ...JSON.parse(readFileSync(config, 'utf8')), serverName };
    config = join(b.root, `test-mode-${serverName}-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(config, JSON.stringify(named, null, 2));
  }
  const p = spawn(NODE, [join(ROOT, 'server-node', 'server.mjs'), '--config', config, '--store', store, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const kill = () => { try { p.kill('SIGKILL'); } catch { /* gone */ } };
  process.on('exit', kill);
  let out = ''; let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const url = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`server-node did not start: ${err}`)), 20_000);
    p.stdout.on('data', (d) => { out += d; const m = /listening on (\S+)/.exec(out); if (m) { clearTimeout(t); resolve(m[1].endsWith('/') ? m[1] : `${m[1]}/`); } });
    p.on('exit', (code) => { clearTimeout(t); reject(new Error(`server-node exited ${code}: ${err}`)); });
  });
  if (reset) {
    const r = await api(url, 'POST', '/test/reset', { token: CONTROL_TOKEN, body: reset });
    if (r.status !== 200) throw new Error(`reset answered ${r.status}: ${r.text}`);
  }
  const stop = () => new Promise((resolve) => { if (p.exitCode !== null) return resolve(); p.on('exit', () => resolve()); p.kill('SIGTERM'); });
  return { url, store, stop };
}

// The routed write's --json result, with its exit code.
export function write(b, args, extra = {}, cwd, input) {
  const i = args.indexOf('--');
  const argv = i < 0 ? [...args, '--json'] : [...args.slice(0, i), '--json', ...args.slice(i)];
  const r = rk(b, argv, tokenEnv(undefined, extra), { cwd, input });
  let json = null;
  try { json = JSON.parse(r.out); } catch { /* none */ }
  return { ...r, result: json };
}

// The same, without blocking this process: a test whose server runs in this process (fakeserver.mjs) must use this one,
// because spawnSync would stop that server from answering.
export async function writeAsync(b, args, extra = {}, cwd, input) {
  const i = args.indexOf('--');
  const argv = i < 0 ? [...args, '--json'] : [...args.slice(0, i), '--json', ...args.slice(i)];
  const r = await rkAsync(b, argv, tokenEnv(undefined, extra), { cwd, input });
  let json = null;
  try { json = JSON.parse(r.out); } catch { /* none */ }
  return { ...r, result: json };
}

// `waystone sync [args] --json` without blocking this process: its exit code and its parsed result.
export async function syncAsync(b, args = [], extra = {}, cwd) {
  const r = await rkAsync(b, ['sync', ...args, '--json'], tokenEnv(undefined, extra), { cwd });
  let json = null;
  try { json = JSON.parse(r.out); } catch { /* none */ }
  return { ...r, result: json };
}

// `outbox --json` ops, and `brief --json`, read in `cwd`. Neither uses the network (C18), so both may block.

export function outboxOps(b, extra = {}, cwd) {
  const r = rk(b, ['outbox', '--json'], tokenEnv(undefined, extra), { cwd });
  if (r.code !== 0) throw new Error(`outbox --json exited ${r.code}: ${r.err}`);
  return JSON.parse(r.out).ops;
}
export function briefJson(b, extra = {}, cwd) {
  const r = rk(b, ['brief', '--json'], tokenEnv(undefined, extra), { cwd });
  if (r.code !== 0) throw new Error(`brief --json exited ${r.code}: ${r.err}`);
  return JSON.parse(r.out);
}
export const serverOf = (brief, name) => (brief.servers ?? []).find((s) => s.name === name);

// A write that stayed local prints today's local result: exit 0, the message, and no destination or state.
export function assertLocal(w, what) {
  if (w.code !== 0) throw new Error(`${what}: exit ${w.code}: ${w.err}`);
  if (!w.result?.message?.id) throw new Error(`${what}: no local result: ${w.out}`);
  if (w.result.state !== undefined || w.result.where !== undefined) throw new Error(`${what}: a destination on what should be a local result: ${w.out}`);
}
