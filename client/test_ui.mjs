// test_ui.mjs — `rookery ui`: the access checks of the local profile (R-UI-C1 to R-UI-C3, R-UI-C6), the web UI's files, and
// the command itself. Every server here listens on port 0 and is closed by its test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createMessage } from './lib/messages.mjs';
import { CSP, startUi } from './lib/ui.mjs';
import { CLI, HERE, NODE, env, inproc, newRook, rk, uiRequest } from './testkit.mjs';

const ROOT = join(HERE, '..');
const VECTORS = JSON.parse(readFileSync(join(ROOT, 'spec/vectors/local-access.json'), 'utf8'));
const MSG = 'msg_0mx5ab0500aaaaaaaaaa';

let b;
let ui;
before(async () => {
  b = newRook();
  const { ctx, close } = await inproc(b, { as: 'user' });
  createMessage(ctx, { channel: 'vectors', text: 'the vectors write to this thread', id: MSG });
  close();
  ui = await startUi({ env: env(b) });
});
after(async () => { await ui?.close(); });

// A vector's port 4321 is the port this server got; any other port (4322) is one it did not.
const portOf = (s) => (s === null ? null : s.replace(':4321', `:${ui.port}`).replace(':4322', `:${ui.port === 65535 ? 65534 : ui.port + 1}`));

test('every case of spec/vectors/local-access.json gets the expected answer (R-UI-C2, R-UI-C3)', async () => {
  assert.equal(VECTORS.cases.length, 25);
  for (const c of VECTORS.cases) {
    const token = c.token === 'right' ? ui.token : c.token === 'wrong' ? 'f'.repeat(32) : null;
    const body = c.method === 'POST' ? { text: 'a reply from the vectors' } : undefined;
    const r = await uiRequest(ui, { method: c.method, path: c.path, host: portOf(c.host), origin: portOf(c.origin), token, body });
    if (c.expect === 'allowed') {
      assert.ok(r.status >= 200 && r.status < 300, `${c.name}: got ${r.status} ${r.text.slice(0, 200)}`);
      if (c.kind === 'api-write') assert.equal(r.json.message.re, MSG, `${c.name}: the reply was written`);
    } else {
      assert.equal(r.status, c.expect, `${c.name}: ${r.text.slice(0, 200)}`);
      assert.equal(r.json?.reason, c.expect === 401 ? 'unauthenticated' : 'forbidden', c.name);
      if (c.expect === 401) assert.equal(r.headers['www-authenticate'], 'Rookery-UI-Token', c.name);
    }
    assert.equal(r.headers['access-control-allow-origin'], undefined, `${c.name}: no CORS headers`);
  }
});

test('a request without the token reads nothing: every API path gets 401 before its route or board is looked at', async () => {
  for (const path of ['/meta', '/me', '/boards', '/boards/general', '/boards/nope/tasks', '/inbox', '/events/head', '/test/reset', '/boards/general/threads']) {
    const r = await uiRequest(ui, { path, token: null });
    assert.equal(r.status, 401, path);
    assert.equal(r.json.reason, 'unauthenticated');
    assert.doesNotMatch(r.text, /general|vectors/, `${path}: the 401 names no board`);
  }
});

test('HTML gets the CSP, no-referrer and nosniff; the served page and script never hold the token', async () => {
  const page = await uiRequest(ui, { path: '/', token: null, contract: null });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.equal(page.headers['content-security-policy'], CSP);
  assert.equal(CSP, "default-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  for (const path of ['/', '/index.html', '/assets/app.js', '/assets/app.css']) {
    const r = await uiRequest(ui, { path, token: null, contract: null });
    assert.equal(r.status, 200, path);
    assert.ok(!r.text.includes(ui.token), `${path} holds the token`);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', path);
  }
  const js = await uiRequest(ui, { path: '/assets/app.js', token: null });
  assert.match(js.headers['content-type'], /^text\/javascript/);
  const api = await uiRequest(ui, { path: '/meta' });
  assert.ok(!api.text.includes(ui.token), 'meta holds the token');
});

test('the web UI files come from one directory: traversal, encoded traversal, absolute paths and unknown types get 404', async () => {
  for (const path of ['/../package.json', '/assets/../../lib/ui.mjs', '/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/rookery.mjs', '/assets%2f..%2f..%2fpackage.json',
    '/%2fetc/passwd', '//etc/passwd', '/assets/%5c..%5cindex.html', '/.%2e/package.json', '/assets/./app.js', '/assets//app.js', '/index.html%00.js', '/lib/ui.mjs', '/assets/missing.js', '/test_ui.mjs']) {
    const r = await uiRequest(ui, { path, token: null });
    assert.equal(r.status, 404, `${path}: ${r.text.slice(0, 100)}`);
    assert.equal(r.json.reason, 'route_not_found', path);
  }
  const post = await uiRequest(ui, { method: 'POST', path: '/', token: null, body: {} });
  assert.equal(post.status, 404, 'a write to a UI file');
});

test('a symlink that resolves outside the UI directory is not served; one that stays inside is', async () => {
  const root = join(b.root, 'ui-root');
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<!DOCTYPE html><title>t</title>');
  writeFileSync(join(b.root, 'secret.txt'), 'outside the root');
  symlinkSync(join(b.root, 'secret.txt'), join(root, 'leak.txt'));
  symlinkSync(b.root, join(root, 'up'));
  symlinkSync(join(root, 'index.html'), join(root, 'assets', 'alias.html'));
  const other = await startUi({ env: env(b), root });
  try {
    for (const path of ['/leak.txt', '/up/secret.txt']) {
      const r = await uiRequest(other, { path, token: null });
      assert.equal(r.status, 404, path);
      assert.ok(!r.text.includes('outside the root'), path);
    }
    assert.equal((await uiRequest(other, { path: '/assets/alias.html', token: null })).status, 200);
  } finally { await other.close(); }
});

test('the version handshake comes before the token; GET /meta is exempt and the range is spec/VERSION (R-UI-C6, R-VER-3)', async () => {
  const meta = await uiRequest(ui, { path: '/meta', contract: null });
  assert.equal(meta.status, 200);
  const version = readFileSync(join(ROOT, 'spec/VERSION'), 'utf8').trim();
  assert.deepEqual(meta.json.contract, { minimum: version, current: version });
  assert.equal(meta.headers['rookery-contract-supported'], `min=${version}, current=${version}`);
  for (const contract of [null, '0.2.9', 'banana', '0.3', '00.3.0']) {
    const r = await uiRequest(ui, { path: '/boards', token: null, contract });
    assert.equal(r.status, 426, String(contract));
    assert.equal(r.json.reason, 'upgrade_required');
    assert.equal(r.json.upgrade, 'client');
    assert.deepEqual(r.json.contract, { minimum: version, current: version });
    assert.equal(r.headers.upgrade, `rookery-contract/${version}`);
  }
  const newer = await uiRequest(ui, { path: '/boards', contract: '1.0.0' });
  assert.equal(newer.status, 400);
  assert.equal(newer.json.reason, 'server_upgrade_required');
  assert.equal(newer.json.upgrade, 'server');
  assert.equal((await uiRequest(ui, { path: '/boards', contract: '0.3.7' })).status, 200, 'a newer minor of the same major');
  assert.equal((await uiRequest(ui, { path: '/boards', contract: '0.10.0' })).status, 200, 'parts compare as integers');
});

test('meta is the local profile: server local, no test mode, no shared tasks, the server proof origin only (R-UI-C7)', async () => {
  const { json: m } = await uiRequest(ui, { path: '/meta' });
  assert.equal(m.server.name, 'local');
  assert.equal(m.testMode, false);
  assert.deepEqual(m.capabilities, ['events.wait'], 'no shared-tasks, and no files or links: no upload, no link writes');
  assert.deepEqual(m.proofPolicy.origins, ['server']);
  for (const path of ['/test/reset', '/test/clock', '/batch', '/mcp', '/boards/general/members']) {
    const r = await uiRequest(ui, { method: path.startsWith('/test') ? 'POST' : 'GET', path, body: path.startsWith('/test') ? {} : undefined });
    assert.equal(r.status, 404, path);
    assert.equal(r.json.reason, 'route_not_found', path);
  }
});

test('me maps the actor: no Rookery-Agent is user, a profile p is user/p (R-UI-C4)', async () => {
  assert.deepEqual((await uiRequest(ui, { path: '/me' })).json, { person: 'user', agent: null, actor: 'user', step: 'none' });
  const me = (await uiRequest(ui, { path: '/me', agent: 'claude' })).json;
  assert.equal(me.actor, 'user/claude');
  assert.equal(me.person, 'user');
  const bad = await uiRequest(ui, { path: '/me', agent: 'Not A Profile' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.reason, 'invalid_profile');
});

test('rookery ui refuses another bind address and port 80 with usage (R-UI-C1)', () => {
  for (const args of [['ui', '--host', '0.0.0.0'], ['ui', '--port', '80'], ['ui', '--port', '70000'], ['ui', '--port', 'x']]) {
    const r = rk(b, [...args, '--no-open']);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, /usage/);
  }
});

// Start the command, wait for its URL line, run fn, then stop it with `signal`.
async function withCommand(extra, args, fn, signal = 'SIGTERM') {
  const p = spawn(NODE, [CLI, 'ui', ...args], { env: env(b, extra), cwd: b.root });
  let out = '';
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const closed = new Promise((r) => p.on('close', (code) => r(code)));
  try {
    const url = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no URL: ${err}`)), 20_000);
      p.stdout.on('data', (d) => { out += d; const m = /^(http:\/\/127\.0\.0\.1:[0-9]+\/#token=[0-9a-f]{32}\S*)\n/.exec(out); if (m) { clearTimeout(t); resolve(m[1]); } });
    });
    const u = new URL(url);
    const view = { port: Number(u.port), token: /token=([0-9a-f]{32})/.exec(u.hash)[1], url };
    await fn(view);
  } finally {
    p.kill(signal);
  }
  return { code: await closed, out, err };
}

test('rookery ui prints its URL on 127.0.0.1 with a 32-hex token, serves until SIGTERM, then exits 143', async () => {
  const r = await withCommand({}, ['--no-open'], async (v) => {
    assert.match(v.url, /^http:\/\/127\.0\.0\.1:[0-9]+\/#token=[0-9a-f]{32}$/);
    const meta = await uiRequest(v, { path: '/meta' });
    assert.equal(meta.status, 200);
    assert.equal((await uiRequest(v, { path: '/meta', token: 'f'.repeat(32) })).status, 401);
  });
  assert.equal(r.code, 143, r.err);
});

test('rookery ui --board names the board in the fragment, and stops on SIGINT with 130', async () => {
  rk(b, ['post', 'x', 'hi', '--name', 'side', '--ensure']);
  const r = await withCommand({}, ['--no-open', '--board', 'side'], async (v) => {
    assert.match(v.url, /#token=[0-9a-f]{32}&board=side$/);
  }, 'SIGINT');
  assert.equal(r.code, 130, r.err);
  const missing = rk(b, ['ui', '--no-open', '--board', 'nowhere']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /board_not_found/);
});

test('the browser opens through a 0600 launch file: the token is never in the opener argv or environment, and the file goes at stop', async () => {
  const bin = join(b.root, 'opener-bin');
  mkdirSync(bin, { recursive: true });
  const log = join(b.root, 'opener.json');
  const opener = `#!${NODE}\nconst fs = require('node:fs');\nconst f = process.argv[2];\nfs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, mode: fs.statSync(f).mode & 0o777, body: fs.readFileSync(f, 'utf8') }));\n`;
  for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), opener, { mode: 0o755 });
  let launch;
  const r = await withCommand({ PATH: `${bin}:${env(b).PATH}`, SECRET_ELSEWHERE: 'not passed on' }, [], async (v) => {
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((res) => setTimeout(res, 50));
    const seen = JSON.parse(readFileSync(log, 'utf8'));
    assert.equal(seen.argv.length, 1);
    launch = seen.argv[0];
    assert.equal(launch, join(b.rk, `ui-${v.port}.html`));
    assert.equal(seen.mode, 0o600);
    assert.ok(seen.body.includes(v.token), 'the launch file holds the URL');
    assert.ok(!seen.argv.join(' ').includes(v.token), 'the token is not in argv');
    assert.ok(!JSON.stringify(seen.env).includes(v.token), 'the token is not in the environment');
    assert.equal(seen.env.SECRET_ELSEWHERE, undefined, 'the opener gets only the allowlisted variables');
  });
  assert.equal(r.code, 143, r.err);
  assert.equal(existsSync(launch), false, 'the launch file is removed at stop');
});
