// testkit.mjs — fixtures for the rookery tests (not a test file). Every test builds its environment from scratch, never
// from process.env: a temporary HOME and ROOKERY_HOME, and a PATH that holds only the stub herdr, node's directory and
// /usr/bin:/bin, so a live herdr or an installed rookery is unreachable.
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
export const CLI = join(HERE, 'rookery.mjs');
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
  const b = { root, bin: join(root, 'bin'), home: join(root, 'home'), log: join(root, 'herdr.log'), rk: join(root, 'rookery-home') };
  for (const d of [b.bin, b.home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(b.bin, 'herdr'), HERDR_STUB, { mode: 0o755 });
  return b;
}

export const stubPath = (b) => `${b.bin}:${NODE_DIR}:/usr/bin:/bin`;
export const barePath = () => `${NODE_DIR}:/usr/bin:/bin`;
export const calls = (b) => { try { return readFileSync(b.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

export function mkRepo(b, name = 'repo') {
  const r = join(b.root, name);
  mkdirSync(r, { recursive: true });
  const g = (...a) => spawnSync('git', a, { cwd: r, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: b.home, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  g('init', '-q', '-b', 'main');
  writeFileSync(join(r, 'f.txt'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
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
  const e = { PATH: undefined, HOME: b.home, ROOKERY_HOME: b.rk, ROOKERY_PROFILE: 'tester', HERDR_STUB_LOG: b.log, ...extra };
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
    opts.onStart?.(p);
  });
}

// An in-process context on the box's store: the domain functions without a spawn.
export async function inproc(b, { as = 'tester', extra = {} } = {}) {
  const e = env(b, { ROOKERY_PROFILE: undefined, ...extra });
  const store = await openStore({ env: e });
  const ctx = makeCtx({ store, env: e, ...resolveActor(e, { as }) });
  return { ctx, store, close: () => store.close() };
}

// Run a rookery command as another profile on the same store.
export const as = (b, profile, args, extra = {}) => rk(b, args, { ROOKERY_PROFILE: profile, ...extra });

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

// One HTTP request to a running `rookery ui`. node:http, so the test sets Host itself (null sends none). By default the
// request carries the right Host, the token and the contract version; a write also carries the own Origin.
export async function uiRequest(ui, { method = 'GET', path = '/', host, origin, token, contract = '0.3.0', agent, body, headers = {} } = {}) {
  const { request } = await import('node:http');
  const h = { ...headers };
  const theHost = host === undefined ? `127.0.0.1:${ui.port}` : host;
  if (theHost !== null) h.Host = theHost;
  const theOrigin = origin === undefined ? (method === 'GET' || method === 'HEAD' ? null : `http://${theHost}`) : origin;
  if (theOrigin !== null) h.Origin = theOrigin;
  const theToken = token === undefined ? ui.token : token;
  if (theToken !== null) h['Rookery-UI-Token'] = theToken;
  if (contract !== null) h['Rookery-Contract'] = contract;
  if (agent !== undefined) h['Rookery-Agent'] = agent;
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
