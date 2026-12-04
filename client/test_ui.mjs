// test_ui.mjs — `waystone ui`: the access checks of the local profile (R-UI-C1 to R-UI-C3, R-UI-C6), the web UI's files, and
// the command itself. Every server here listens on port 0 and is closed by its test, except where a test holds the default port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createMessage } from './lib/messages.mjs';
import { connect, createServer as netServer } from 'node:net';
import { WaystoneError } from './lib/errors.mjs';
import { CSP, DEFAULT_UI_PORT, errorReply, LIMITS, parsePort, runUi, startUi } from './lib/ui.mjs';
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
  // The shared server requires a token, so the access cases of R-UI-C3 hold; the tokenless default has its own tests.
  ui = await startUi({ env: env(b), requireToken: true });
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
      if (c.expect === 401) assert.equal(r.headers['www-authenticate'], 'Waystone-UI-Token', c.name);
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
  assert.equal(CSP, "default-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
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
  for (const path of ['/../package.json', '/assets/../../lib/ui.mjs', '/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/waystone.mjs', '/assets%2f..%2f..%2fpackage.json',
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
  assert.deepEqual(meta.json.contract, { minimum: '0.3.0', current: version });
  assert.equal(meta.headers['waystone-contract-supported'], `min=0.3.0, current=${version}`);
  for (const contract of [null, '0.2.9', 'banana', '0.3', '00.3.0']) {
    const r = await uiRequest(ui, { path: '/boards', token: null, contract });
    assert.equal(r.status, 426, String(contract));
    assert.equal(r.json.reason, 'upgrade_required');
    assert.equal(r.json.upgrade, 'client');
    assert.deepEqual(r.json.contract, { minimum: '0.3.0', current: version });
    assert.equal(r.headers.upgrade, `waystone-contract/${version}`);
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
  // Wave 4 C12: the local profile serves no shared tasks, so join and finish are routes it does not have.
  for (const op of ['join', 'finish']) {
    const path = `/boards/general/tasks/msg_0000000000aa/${op}`;
    const r = await uiRequest(ui, { method: 'POST', path, body: op === 'finish' ? { outcome: 'completed' } : {} });
    assert.equal(r.status, 404, path);
    assert.equal(r.json.reason, 'route_not_found', path);
  }
});

test('me maps the actor: no Waystone-Agent is user, a profile p is user/p (R-UI-C4)', async () => {
  assert.deepEqual((await uiRequest(ui, { path: '/me' })).json, { person: 'user', agent: null, actor: 'user', step: 'none' });
  const me = (await uiRequest(ui, { path: '/me', agent: 'claude' })).json;
  assert.equal(me.actor, 'user/claude');
  assert.equal(me.person, 'user');
  const bad = await uiRequest(ui, { path: '/me', agent: 'Not A Profile' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.reason, 'invalid_profile');
});

test('Waystone-Agent cannot name a source: the UI has no power the CLI lacks (R-UI-C4, R-SOURCE-3, DEFAULT D-93)', async () => {
  const me = await uiRequest(ui, { path: '/me', agent: 'source:jira' });
  assert.equal(me.status, 400);
  assert.equal(me.json.reason, 'invalid_profile');
  const write = await uiRequest(ui, { method: 'POST', path: `/boards/general/messages/${MSG}/labels`, agent: 'source:jira', body: { set: { mirrored: 'yes' } } });
  assert.equal(write.status, 400, write.text);
  assert.equal(write.json.reason, 'invalid_profile');
  const thread = (await uiRequest(ui, { path: `/boards/general/messages/${MSG}` })).json;
  assert.equal(thread.message.id, MSG);
  assert.equal(thread.message.labels?.mirrored, undefined, 'the label is not set');
});

test('waystone ui refuses another bind address and port 80 with usage (R-UI-C1)', () => {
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
      p.stdout.on('data', (d) => { out += d; const m = /^(http:\/\/127\.0\.0\.1:[0-9]+\/\S*)\n/.exec(out); if (m) { clearTimeout(t); resolve(m[1]); } });
    });
    const u = new URL(url);
    const view = { port: Number(u.port), token: /token=([0-9a-f]{32})/.exec(u.hash)?.[1] ?? null, url };
    await fn(view);
  } finally {
    p.kill(signal);
  }
  return { code: await closed, out, err };
}

test('waystone ui --require-token prints its URL on 127.0.0.1 with a 32-hex token, serves until SIGTERM, then exits 143', async () => {
  const r = await withCommand({}, ['--no-open', '--port', '0', '--require-token'], async (v) => {
    assert.match(v.url, /^http:\/\/127\.0\.0\.1:[0-9]+\/#token=[0-9a-f]{32}$/);
    const meta = await uiRequest(v, { path: '/meta' });
    assert.equal(meta.status, 200);
    assert.equal((await uiRequest(v, { path: '/meta', token: 'f'.repeat(32) })).status, 401);
  });
  assert.equal(r.code, 143, r.err);
});

test('waystone ui --board names the board in the URL, and stops on SIGINT with 130', async () => {
  rk(b, ['post', 'x', 'hi', '--name', 'side', '--ensure']);
  const r = await withCommand({}, ['--no-open', '--port', '0', '--board', 'side', '--require-token'], async (v) => {
    assert.match(v.url, /#token=[0-9a-f]{32}&board=side$/);
  }, 'SIGINT');
  assert.equal(r.code, 130, r.err);
  // Without a token the board is the page's own route.
  const plain = await withCommand({}, ['--no-open', '--port', '0', '--board', 'side'], async (v) => {
    assert.match(v.url, /^http:\/\/127\.0\.0\.1:[0-9]+\/#\/b\/side$/);
  });
  assert.equal(plain.code, 143, plain.err);
  const missing = rk(b, ['ui', '--no-open', '--board', 'nowhere']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /board_not_found/);
});

// Hold a port on 127.0.0.1 for fn. A port that something else already holds counts as held.
async function holdingPort(port, fn) {
  const srv = netServer();
  const held = await new Promise((resolve, reject) => {
    srv.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)));
    srv.listen(port, '127.0.0.1', () => resolve(true));
  });
  try { return await fn(held ? srv.address().port : port); } finally { if (held) await new Promise((r) => srv.close(r)); }
}

test('with no --port, waystone ui tries port 6060; --port 0 still picks a free port', () => {
  assert.equal(DEFAULT_UI_PORT, 6060);
  assert.equal(parsePort(undefined), 6060);
  assert.equal(parsePort('0'), 0);
  assert.equal(parsePort('7000'), 7000);
});

test('with no --port and port 6060 in use, waystone ui says so on stderr and serves on a free port', async () => {
  await holdingPort(DEFAULT_UI_PORT, async () => {
    let port;
    const r = await withCommand({}, ['--no-open'], async (v) => {
      port = v.port;
      assert.equal((await uiRequest(v, { path: '/meta' })).status, 200);
    });
    assert.equal(r.code, 143, r.err);
    assert.notEqual(port, DEFAULT_UI_PORT);
    assert.match(r.err, /waystone ui: port 6060 is in use; serving on a free port\n/);
  });
});

test('a --port that is in use stays an error: waystone ui does not move to another port', async () => {
  await holdingPort(0, async (port) => {
    const r = rk(b, ['ui', '--port', String(port), '--no-open']);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /EADDRINUSE/);
    assert.doesNotMatch(r.err, /serving on a free port/);
    assert.equal(r.out, '', 'no URL is printed');
  });
});

test('the browser opens through a 0600 launch file: the token is never in the opener argv or environment, and the file goes at stop', async () => {
  const bin = join(b.root, 'opener-bin');
  mkdirSync(bin, { recursive: true });
  const log = join(b.root, 'opener.json');
  // The stub opener writes its log to a temp file and renames it, so the poll below never reads a log half written.
  const opener = `#!${NODE}\nconst fs = require('node:fs');\nconst f = process.argv[2];\nfs.writeFileSync(${JSON.stringify(log + '.tmp')}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, mode: fs.statSync(f).mode & 0o777, body: fs.readFileSync(f, 'utf8') }));\nfs.renameSync(${JSON.stringify(log + '.tmp')}, ${JSON.stringify(log)});\n`;
  for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), opener, { mode: 0o755 });
  let launch;
  const r = await withCommand({ PATH: `${bin}:${env(b).PATH}`, SECRET_ELSEWHERE: 'not passed on' }, ['--port', '0', '--require-token'], async (v) => {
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

test('without --require-token the browser opener gets the plain URL directly, and no launch file is written', async () => {
  const bin = join(b.root, 'opener-bin-plain');
  mkdirSync(bin, { recursive: true });
  const log = join(b.root, 'opener-plain.json');
  const opener = `#!${NODE}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(log + '.tmp')}, JSON.stringify({ argv: process.argv.slice(2) }));\nfs.renameSync(${JSON.stringify(log + '.tmp')}, ${JSON.stringify(log)});\n`;
  for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), opener, { mode: 0o755 });
  const r = await withCommand({ PATH: `${bin}:${env(b).PATH}` }, ['--port', '0'], async (v) => {
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((res) => setTimeout(res, 50));
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')).argv, [`http://127.0.0.1:${v.port}/`]);
    assert.equal(existsSync(join(b.rk, `ui-${v.port}.html`)), false, 'no launch file');
  });
  assert.equal(r.code, 143, r.err);
});

test('by default waystone ui needs no token: reads and same-origin writes work without one; Host and Origin still guard it', async () => {
  const open = await startUi({ env: env(b) });
  try {
    assert.equal(open.token, null);
    assert.equal(open.url, `http://127.0.0.1:${open.port}/`);
    for (const path of ['/meta', '/me', '/boards', '/inbox']) {
      const r = await uiRequest(open, { path, token: null });
      assert.equal(r.status, 200, `${path}: ${r.text.slice(0, 120)}`);
    }
    // A stray or wrong token header is ignored, not refused.
    assert.equal((await uiRequest(open, { path: '/boards', token: 'f'.repeat(32) })).status, 200);
    const reply = await uiRequest(open, { method: 'POST', path: `/boards/general/messages/${MSG}/replies`, token: null, body: { text: 'a tokenless reply' } });
    assert.ok(reply.status >= 200 && reply.status < 300, `same-origin write: ${reply.status} ${reply.text.slice(0, 200)}`);
    const cross = await uiRequest(open, { method: 'POST', path: `/boards/general/messages/${MSG}/replies`, token: null, origin: 'http://evil.example.test', body: { text: 'from another site' } });
    assert.deepEqual([cross.status, cross.json?.reason], [403, 'forbidden']);
    const noOrigin = await uiRequest(open, { method: 'POST', path: `/boards/general/messages/${MSG}/replies`, token: null, origin: null, body: { text: 'no origin' } });
    assert.deepEqual([noOrigin.status, noOrigin.json?.reason], [403, 'forbidden']);
    const rebound = await uiRequest(open, { path: '/boards', token: null, host: `rebind.example.test:${open.port}` });
    assert.deepEqual([rebound.status, rebound.json?.reason], [403, 'forbidden']);
    const page = await uiRequest(open, { path: '/boards', token: null });
    assert.equal(page.headers['access-control-allow-origin'], undefined, 'no CORS header, so another site cannot read a response');
  } finally { await open.close(); }
});

test('the server binds 127.0.0.1 only, and each start makes a new token (R-UI-C1, R-UI-C3)', async () => {
  assert.equal(ui.server.address().address, '127.0.0.1');
  const again = await startUi({ env: env(b), requireToken: true });
  try {
    assert.equal(again.server.address().address, '127.0.0.1');
    assert.notEqual(again.token, ui.token);
    assert.equal((await uiRequest(again, { path: '/me', token: ui.token })).status, 401, 'the old token does not open the new server');
  } finally { await again.close(); }
});

test('a store that cannot be written is the server code unavailable, 503 with Retry-After (spec/rules/errors.md)', () => {
  const r = errorReply(new WaystoneError('store_unwritable', 'waystone ui is stopping', 'start it again'));
  assert.equal(r.status, 503);
  assert.equal(r.body.reason, 'unavailable');
  assert.equal(r.headers['Retry-After'], '1');
  assert.equal(errorReply(new WaystoneError('read_only', 'x')).body.reason, 'read_only', 'read_only stays as R-UI-C9 names it');
  assert.equal(errorReply(new Error('boom')).body.reason, 'internal');
});

test('slow clients are bounded: 10 s for headers, 60 s for a request, 256 connections, and a header-less socket is closed', async () => {
  assert.equal(ui.server.headersTimeout, LIMITS.headersTimeout);
  assert.equal(ui.server.requestTimeout, LIMITS.requestTimeout);
  assert.equal(ui.server.maxConnections, LIMITS.maxConnections);
  assert.deepEqual([LIMITS.headersTimeout, LIMITS.requestTimeout, LIMITS.maxConnections], [10_000, 60_000, 256]);
  assert.ok(LIMITS.requestTimeout > 30_000, 'longer than the longest waiting pull');
  const quick = await startUi({ env: env(b), limits: { headersTimeout: 300, requestTimeout: 600, checkEveryMs: 100 } });
  try {
    const started = Date.now();
    const ended = await new Promise((resolve, reject) => {
      const sock = connect(quick.port, '127.0.0.1', () => sock.write('GET /api/meta HTTP/1.1\r\n'));
      const t = setTimeout(() => { sock.destroy(); reject(new Error('the socket stayed open')); }, 5_000);
      sock.on('error', () => {});
      sock.on('close', () => { clearTimeout(t); resolve(Date.now() - started); });
      sock.resume();
    });
    assert.ok(ended < 5_000, `closed after ${ended} ms`);
    assert.equal((await uiRequest(quick, { path: '/meta' })).status, 200, 'the server still answers');
  } finally { await quick.close(); }
});

test('waystone ui listens for SIGINT and SIGTERM before it writes anything, so an early signal still stops it cleanly', async () => {
  // The test runner reports on stdout too, so the spy keeps only what waystone ui would print: its URL line.
  const before = process.listeners('SIGTERM');
  const beforeInt = process.listeners('SIGINT');
  const writes = [];
  const write = process.stdout.write;
  process.stdout.write = function spy(chunk, ...rest) { if (String(chunk).includes('#token=')) writes.push(String(chunk)); return write.call(this, chunk, ...rest); };
  let run;
  try {
    run = runUi({ env: env(b), o: { 'no-open': true }, json: false });
    const mine = process.listeners('SIGTERM').filter((l) => !before.includes(l));
    assert.equal(mine.length, 1, 'the handler is in place when runUi returns its promise');
    mine[0]();
    assert.deepEqual(await run, { exit: 143 });
  } finally { process.stdout.write = write; }
  assert.deepEqual(writes, [], 'a stop before the URL line prints no URL');
  assert.deepEqual(process.listeners('SIGTERM'), before, 'the handlers are removed at stop');
  assert.deepEqual(process.listeners('SIGINT'), beforeInt);
});
