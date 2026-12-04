// test_sync_send.mjs — the criterion tests for sending and its output: C8 (the immediate send is bounded), C10 (no secret
// leaks), C11 (concurrent writers), C12 (the brief --json keys), C15 (the outbox is durable before the send), C16 (sync is
// a write), C17 (write result states and exits) and C18 (brief, outbox and inbox stay offline). Every test that uses the
// fake server runs the CLI with rkAsync, because the fake server answers from this process.
import assert from 'node:assert';
import { createServer as netServer } from 'node:net';
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deadUrl, errorBody, HANG, refusal, startFake } from './fakeserver.mjs';
import { api, briefJson, mkRepo, newRook, outboxOps, resetBody, rkAsync, routedRepo, serverOf, sleep, startServerNode, syncAsync, tokenEnv, writeAsync, writeRouting } from './testkit.mjs';
import { netTimeoutMs } from './lib/outbox.mjs';

const KEY = 'git.example.test/org/web';
const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString(), WAYSTONE_JITTER: '0' });
const keys = (o) => Object.keys(o ?? {}).sort();
const config = (url) => ({ servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] });
const unavailable = () => ({ status: 503, body: errorBody('unavailable') });

test('F32 the user name and password of a server URL never go out (R-ROUTE-C3)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const url = f.url.replace('http://', 'http://url-user:url-pass-sentinel@');
    writeRouting(b, { servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] });
    const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
    const w = await writeAsync(b, ['post', 'f12', 'with user information'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', `${w.out} ${w.err}`);
    assert.ok(f.log.length >= 2, 'meta and the batch');
    const basic = Buffer.from('url-user:url-pass-sentinel').toString('base64');
    for (const e of f.log) {
      const h = JSON.stringify(e.headers);
      assert.ok(!/basic/i.test(e.headers.authorization ?? ''), `${e.method} ${e.path} has no Basic auth: ${e.headers.authorization}`);
      for (const x of ['url-user', 'url-pass-sentinel', basic]) assert.ok(!h.includes(x), `${e.method} ${e.path} carries ${x}`);
    }
  } finally { await f.close(); }
});

test('C8 immediate send is bounded (R-ROUTE-C9)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b, { url: f.url });
    f.answer = () => HANG;
    f.metaAnswer = () => HANG;
    const SHORT = { WAYSTONE_NET_TIMEOUT_MS: '500' };
    const started = Date.now();
    const w = await writeAsync(b, ['post', 'c8', 'black hole'], SHORT, r);
    const took = Date.now() - started;
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], `${w.out} ${w.err}`);
    assert.ok(f.log.length <= 3, `at most 3 requests: ${f.log.length}`);
    assert.ok(took < 3 * 500 + 3000, `the write took ${took} ms`);
    f.clear();
    const again = await writeAsync(b, ['post', 'c8', 'inside the back-off'], SHORT, r);
    assert.deepStrictEqual([again.code, again.result?.state], [0, 'queued'], again.err);
    assert.deepStrictEqual(f.log, [], 'a write inside the transport back-off makes no request');
  } finally { await f.close(); }
});

test('C8 immediate send is bounded when the TLS handshake never answers (R-ROUTE-C9)', async () => {
  const b = newRook();
  const sockets = [];
  const hole = netServer((sock) => { sockets.push(sock); sock.on('error', () => {}); });
  await new Promise((res) => hole.listen(0, '127.0.0.1', res));
  try {
    const r = routedRepo(b, { url: `https://127.0.0.1:${hole.address().port}/` });
    const SHORT = { WAYSTONE_NET_TIMEOUT_MS: '500' };
    const started = Date.now();
    const w = await writeAsync(b, ['post', 'c8', 'tls black hole'], SHORT, r);
    const exited = Date.now() - started;
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], `${w.out} ${w.err}`);
    const conns = sockets.length;
    assert.ok(conns >= 1 && conns <= 3, `1 to 3 connections: ${conns}`);
    assert.ok(exited < conns * 500 + 3000, `the process exited after ${exited} ms`);
    const again = await writeAsync(b, ['post', 'c8', 'inside the back-off'], SHORT, r);
    assert.strictEqual(again.result?.state, 'queued', again.err);
    assert.strictEqual(sockets.length, conns, 'a write inside the transport back-off makes no connection');
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise((res) => hole.close(res));
  }
});

test('C8 WAYSTONE_NET_TIMEOUT_MS is capped at 50 s, below the send lock lease (ruling 19, R-ROUTE-C9)', () => {
  assert.deepStrictEqual(['600000', '50001', '50000', '500'].map((v) => netTimeoutMs({ WAYSTONE_NET_TIMEOUT_MS: v })), [50_000, 50_000, 50_000, 500]);
});

test('C-NIT-0 R-ROUTE-C9 a write that finds the send lock held stores locked on its own op', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b, { url: f.url });
    const first = await writeAsync(b, ['post', 'locked', 'stores meta'], {}, r);
    assert.strictEqual(first.result?.state, 'sent', first.err);
    // Another live process holds the send lock: this test's own PID, with a lease far in the future.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(join(b.rk, 'servers', 'example', 'state.db'));
    try {
      db.exec('PRAGMA busy_timeout=5000');
      db.prepare('INSERT INTO lock (id, holder, pid, until) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, pid = excluded.pid, until = excluded.until').run('other', process.pid, Date.now() + 10 * 60_000);
    } finally { db.close(); }
    f.clear();
    const w = await writeAsync(b, ['post', 'locked', 'waits'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'locked'], `${w.out} ${w.err}`);
    assert.deepStrictEqual(f.nonMeta(), [], 'nothing is sent while another process holds the lock');
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.id, o.state, o.reason]), [[w.result.op, 'queued', 'locked']], 'outbox shows why the op waits');
  } finally { await f.close(); }
});

// Every file under `dir`, with its path.
function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

test('F32 secrets never leak, and the key drops user information (R-ROUTE-C1)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  const g = await startFake({ name: 'filed' });
  const h = await startFake({ name: 'hang' });
  try {
    const ENV_TOKEN = 'sentinel-env-token-7f3a9c';
    const FILE_TOKEN = 'sentinel-file-token-1b2c4d';
    const tokenFile = join(b.root, 'filed-token');
    writeFileSync(tokenFile, `${FILE_TOKEN}\n`);
    chmodSync(tokenFile, 0o600);
    const dead = await deadUrl();
    h.answer = () => HANG;
    h.metaAnswer = () => HANG;
    const valid = {
      servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' }, filed: { url: g.url, token: `file:${tokenFile}` }, dead: { url: dead, token: 'env:WAYSTONE_TOKEN' }, hang: { url: h.url, token: 'env:WAYSTONE_TOKEN' } },
      projects: [['r', 'example'], ['s', 'filed'], ['d', 'dead'], ['h', 'hang']].map(([x, server]) => ({ remotes: [`git.example.test/o/${x}`], server, board: 'team-web' })),
    };
    writeRouting(b, valid);
    const repo = (x) => mkRepo(b, x, { origin: `https://user:secret@git.example.test/o/${x}.git` });
    const [r, s, d, hr] = ['r', 's', 'd', 'h'].map(repo);
    const E = { WAYSTONE_TOKEN: ENV_TOKEN };
    const DEBUG = { ...E, WAYSTONE_DEBUG: '1', WAYSTONE_NET_TIMEOUT_MS: '500' };
    const runs = [];
    const run = async (args, extra, cwd) => { const x = await rkAsync(b, args, tokenEnv(ENV_TOKEN, extra), { cwd }); runs.push(x); return x; };

    await run(['post', 'c10', 'sent', '--json'], E, r);
    await run(['post', 'c10', 'sent', '--json'], E, s);
    f.answer = () => ({ status: 500, body: errorBody('internal') });
    g.answer = () => ({ status: 401, body: errorBody('unauthorized') });
    await run(['post', 'c10', 'a forced error', '--json'], DEBUG, r);
    await run(['post', 'c10', 'a forced error'], DEBUG, s);
    // The transport-error paths: nothing listens, and a server that never answers.
    for (const cwd of [d, hr]) {
      await run(['post', 'c10', 'no answer', '--json'], DEBUG, cwd);
      await run(['post', 'c10', 'no answer'], DEBUG, cwd);
      await run(['sync', '--now', '--json'], DEBUG, cwd);
      await run(['sync', '--now'], DEBUG, cwd);
    }
    await run(['sync', '--now', '--json'], DEBUG, r);
    await run(['sync', '--now'], DEBUG, s);
    for (const cwd of [r, d, hr]) for (const args of [['brief'], ['brief', '--json'], ['outbox'], ['outbox', '--json'], ['inbox'], ['inbox', '--json']]) await run(args, DEBUG, cwd);
    await run(['post', 'c10', 'no token', '--json'], { WAYSTONE_TOKEN: undefined, WAYSTONE_DEBUG: '1' }, r);

    // A config that is not valid, with a credential URL where a remote key belongs.
    writeRouting(b, { ...valid, projects: [{ remotes: ['https://user:secret@git.example.test/o/r'], server: 'example', board: 'team-web' }] });
    await run(['post', 'c10', 'with a bad config', '--json'], DEBUG, r);
    await run(['post', 'c10', 'with a bad config'], DEBUG, r);
    for (const args of [['brief'], ['brief', '--json'], ['inbox', '--json'], ['sync', '--now', '--json']]) await run(args, DEBUG, r);
    writeRouting(b, valid);

    assert.ok(f.log.some((e) => e.headers.authorization === `Bearer ${ENV_TOKEN}`), 'the env: token was used');
    assert.ok(g.log.some((e) => e.headers.authorization === `Bearer ${FILE_TOKEN}`), 'the file: token was used');
    assert.ok(h.log.length > 0, 'the server that never answers was asked');
    assert.strictEqual(briefJson(b, E, r).routing.key, 'git.example.test/o/r', 'the key has no user information');
    const secrets = [ENV_TOKEN, FILE_TOKEN, 'secret'];
    const urls = [f.url, g.url, h.url, dead].flatMap((u) => [u, new URL(u).host]);
    for (const [i, x] of runs.entries()) {
      for (const sec of [...secrets, ...urls]) {
        assert.ok(!x.out.includes(sec) && !x.err.includes(sec), `run ${i} prints ${sec}: ${x.out} ${x.err}`);
      }
    }
    for (const file of filesUnder(b.rk)) {
      const bytes = readFileSync(file);
      for (const sec of secrets) assert.ok(!bytes.includes(sec), `${file} holds ${sec}`);
    }
  } finally { await f.close(); await g.close(); await h.close(); }
});

test('R-ROUTE-C9 per-server state is private, and a file token must be too (F32)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const tokenFile = join(b.root, 'open-token');
    writeFileSync(tokenFile, 'alice-token-000000000001\n');
    chmodSync(tokenFile, 0o644);
    writeRouting(b, { servers: { example: { url: f.url, token: `file:${tokenFile}` } }, projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] });
    const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
    let w = await writeAsync(b, ['post', 'modes', 'open token'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'token'], `a token file at 0644 is refused: ${w.out} ${w.err}`);
    assert.deepStrictEqual(serverOf(briefJson(b, {}, r), 'example')?.marks.filter((m) => m.kind === 'token'), [{ kind: 'token', source: 'file' }]);
    assert.deepStrictEqual(f.log, [], 'nothing is sent with it');
    chmodSync(tokenFile, 0o600);
    w = await writeAsync(b, ['post', 'modes', 'private token'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', `at 0600 it is read: ${w.err}`);
    const mode = (p) => statSync(p).mode & 0o777;
    assert.deepStrictEqual([mode(join(b.rk, 'servers')), mode(join(b.rk, 'servers', 'example')), mode(join(b.rk, 'servers', 'example', 'state.db'))], [0o700, 0o700, 0o600], 'servers/, servers/example/ and state.db');
  } finally { await f.close(); }
});

test('R-ROUTE-C9 concurrent writers', async () => {
  const b = newRook();
  const s = await startServerNode(b, { reset: resetBody() });
  try {
    const r = routedRepo(b, { url: s.url });
    const ws = await Promise.all(Array.from({ length: 10 }, (_, i) => writeAsync(b, ['post', 'c11', `m${i}`], {}, r)));
    for (const w of ws) assert.ok(w.code === 0 && ['sent', 'queued'].includes(w.result?.state), `${w.out} ${w.err}`);
    await syncAsync(b, ['--now'], {}, r);
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'every op was sent');
    const ev = await api(s.url, 'GET', '/events?boards=team-web&types=message.posted&limit=500');
    assert.strictEqual(ev.status, 200, ev.text);
    const onServer = ev.json.events.filter((e) => e.message?.channel === 'c11').map((e) => e.message.id);
    const inOpOrder = [...ws].sort((x, y) => (x.result.op < y.result.op ? -1 : 1)).map((w) => w.result.ref.split(':').pop());
    assert.deepStrictEqual(onServer, inOpOrder, 'each message once, in the order of the op IDs');
  } finally { await s.stop(); }
});

test('R-VER-C3 brief --json servers and routing keys', async () => {
  // A fresh home has neither key (ruling 9), so the integration pins hold.
  const fresh = newRook();
  const plain = mkRepo(fresh, 'plain');
  assert.ok(!('routing' in briefJson(fresh, {}, plain)) && !('servers' in briefJson(fresh, {}, plain)), 'a fresh home: brief --json has no routing or servers');
  const freshInbox = await rkAsync(fresh, ['inbox', '--json'], tokenEnv(), { cwd: plain });
  assert.ok(!('servers' in JSON.parse(freshInbox.out)), 'a fresh home: inbox --json has no servers');

  const b = newRook();
  const f = await startFake({ name: 'example' });
  const up = await startFake({ name: 'up' });
  const strip = await startFake({ name: 'strip' });
  const acme = await startFake({ name: 'acme.example' });
  try {
    f.headers.Deprecation = '@1796083200';
    f.headers.Sunset = 'Mon, 01 Mar 2027 00:00:00 GMT';
    f.opResult = () => ({ status: 422, error: errorBody('invalid_request') });
    up.answer = () => refusal({ upgrade: 'client' });
    strip.answer = () => refusal({ upgrade: 'client', minimum: '0.2.0', current: '0.3.0', clientVersion: null });
    const names = { example: f.url, up: up.url, strip: strip.url, acme: acme.url, third: await deadUrl() };
    writeRouting(b, {
      servers: Object.fromEntries(Object.entries(names).map(([n, url]) => [n, { url, token: n === 'third' ? 'env:NOT_SET_ANYWHERE' : 'env:WAYSTONE_TOKEN' }])),
      projects: Object.keys(names).map((n) => ({ remotes: [`git.example.test/org/${n}`], server: n, board: 'team-web' })),
    });
    const repos = Object.fromEntries(Object.keys(names).map((n) => [n, mkRepo(b, n, { origin: `https://git.example.test/org/${n}.git` })]));
    for (const n of Object.keys(names)) await writeAsync(b, ['post', 'c12', 'refused'], {}, repos[n]);

    const brief = briefJson(b, {}, repos.example);
    assert.deepStrictEqual(keys(brief.routing), ['board', 'error', 'key', 'reason', 'server', 'valid']);
    const OP = ['basis', 'board', 'contract', 'createdAt', 'dependsOn', 'id', 'key', 'op', 'reason', 'ref', 'server', 'state'];
    const MARK = {
      upgrade_required: ['hint', 'kind', 'nextCheckAt', 'range', 'step', 'upgrade'],
      header_stripped: ['kind', 'nextCheckAt', 'step'],
      name_mismatch: ['configName', 'kind', 'serverName'],
      token: ['kind', 'source'],
      deprecation: ['kind', 'sunset'],
      renamed: ['from', 'kind'],
    };
    const seen = new Set();
    for (const s of brief.servers) {
      assert.deepStrictEqual(keys(s), ['copy', 'counts', 'marks', 'name', 'ops'], s.name);
      if (s.copy !== null) {
        assert.deepStrictEqual(keys(s.copy), ['age', 'boards', 'syncedAt'], `${s.name} copy`);
        for (const x of s.copy.boards) assert.deepStrictEqual(keys(x), ['board', 'reason', 'status', 'syncedAt'], `${s.name} copy board`);
      }
      assert.deepStrictEqual(keys(s.counts), ['attention', 'expired', 'queued', 'refused'], `${s.name} counts`);
      for (const o of s.ops) assert.deepStrictEqual(keys(o), OP, `${s.name} op`);
      for (const m of s.marks) {
        assert.deepStrictEqual(keys(m), MARK[m.kind], `${s.name} mark ${m.kind}`);
        if (m.kind === 'upgrade_required') assert.deepStrictEqual(keys(m.range), ['current', 'min']);
        seen.add(m.kind);
      }
    }
    for (const kind of ['upgrade_required', 'header_stripped', 'name_mismatch', 'token', 'deprecation']) assert.ok(seen.has(kind), `brief has a ${kind} mark`);
    assert.ok(serverOf(brief, 'example').ops.some((o) => o.state === 'refused'), 'a refused op is listed');
    const inbox = await rkAsync(b, ['inbox', '--json'], tokenEnv(), { cwd: repos.example });
    assert.deepStrictEqual(JSON.parse(inbox.out).servers, brief.servers, 'inbox --json has the same servers');
  } finally { for (const x of [f, up, strip, acme]) await x.close(); }
});

test('F13 outbox is durable before send, and a killed send replays (R-ROUTE-C9)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  let s;
  try {
    const r = routedRepo(b, { url: f.url });
    f.answer = (e) => (e.path === '/batch' ? HANG : null);
    let child;
    const done = rkAsync(b, ['post', 'c15', 'held', '--json'], tokenEnv(), { cwd: r, onStart: (p) => { child = p; } });
    for (let i = 0; i < 500 && f.batches().length === 0; i++) await sleep(20);
    assert.strictEqual(f.batches().length, 1, 'the batch request is held');
    child.kill('SIGKILL');
    await done;
    const heldKey = f.batches()[0][0].idempotencyKey;
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.key, o.state]), [[heldKey, 'queued']], 'the op is in the outbox with the key it was sent with');

    s = await startServerNode(b, { reset: resetBody() });
    writeRouting(b, config(s.url));
    const sync = await syncAsync(b, [], {}, r);
    assert.strictEqual(sync.code, 0, `${sync.out} ${sync.err}`);
    const entry = sync.result.servers.find((x) => x.name === 'example');
    assert.strictEqual(entry.sent + entry.replayed, 1, `one first apply or replay: ${JSON.stringify(entry)}`);
    const ev = await api(s.url, 'GET', '/events?boards=team-web&types=message.posted&limit=500');
    assert.deepStrictEqual(ev.json.events.filter((e) => e.message?.channel === 'c15').map((e) => e.message.text), ['held'], 'once on the server');
    const replay = await api(s.url, 'POST', '/boards/team-web/messages', { key: heldKey, agent: 'tester', body: f.batches()[0][0].body });
    assert.strictEqual(replay.json?.replayed, true, `the same key replays: ${replay.text}`);
  } finally { await f.close(); await s?.stop(); }
});

test('R-LOCAL-C1 sync is a write', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b, { url: f.url });
    f.answer = unavailable;
    const w = await writeAsync(b, ['post', 'c16', 'queued'], {}, r);
    assert.strictEqual(w.result?.state, 'queued', w.err);
    f.clear();
    const RO = { WAYSTONE_READONLY: '1' };
    for (const args of [['sync'], ['sync', '--now'], ['outbox', 'retry', w.result.op], ['outbox', 'drop', w.result.op, '--as', 'user']]) {
      const x = await rkAsync(b, [...args, '--json'], tokenEnv(undefined, RO), { cwd: r });
      assert.strictEqual(x.code, 1, `${args.join(' ')}: ${x.out} ${x.err}`);
      assert.strictEqual(x.errJson().reason, 'read_only', args.join(' '));
    }
    assert.deepStrictEqual(f.log, [], 'nothing was sent');
    assert.strictEqual(outboxOps(b, RO, r).length, 1, 'outbox --json still reads, and the op is still there');
  } finally { await f.close(); }
});

test('R-ROUTE-C8 write result states and exits', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b, { url: f.url });
    const sent = await writeAsync(b, ['post', 'c17', 'sent'], {}, r);
    assert.deepStrictEqual([sent.code, sent.result?.state], [0, 'sent'], sent.err);
    assert.deepStrictEqual(keys(sent.result), ['cursor', 'message', 'op', 'ref', 'state', 'where']);

    f.opResult = () => ({ status: 409, error: errorBody('message_exists') });
    const attention = await writeAsync(b, ['post', 'c17', 'attention'], {}, r);
    assert.deepStrictEqual([attention.code, attention.result?.state, attention.result?.reason], [0, 'attention', 'message_exists'], attention.err);

    f.opResult = () => ({ status: 422, error: errorBody('invalid_request') });
    const refused = await writeAsync(b, ['post', 'c17', 'refused'], {}, r);
    assert.deepStrictEqual([refused.code, refused.result?.state, refused.result?.reason], [1, 'refused', 'invalid_request'], refused.err);
    assert.deepStrictEqual(keys(refused.result), ['detail', 'op', 'reason', 'ref', 'state', 'where']);

    f.answer = unavailable;
    const queued = await writeAsync(b, ['post', 'c17', 'queued'], {}, r);
    assert.deepStrictEqual([queued.code, queued.result?.state], [0, 'queued'], queued.err);
    assert.deepStrictEqual(keys(queued.result), ['detail', 'op', 'reason', 'ref', 'state', 'where']);
    const human = await rkAsync(b, ['post', 'c17', 'queued, in words'], tokenEnv(), { cwd: r });
    assert.match(human.out.trim(), /^example:team-web:msg_[0-9a-z]+ → example:team-web \(queued: [a-z_:]+\)$/, 'the human line');

    // An R-ROUTE-C7 refusal.
    writeRouting(b, {
      servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' }, group: { url: f.url, token: 'env:WAYSTONE_TOKEN' } },
      projects: [{ remotes: [KEY], server: 'group', board: 'tools' }],
    });
    const usage = await writeAsync(b, ['post', 'c17', 'usage', '--board', 'example:general'], {}, r);
    assert.strictEqual(usage.code, 2, usage.err);
    assert.strictEqual(usage.errJson().reason, 'usage');
  } finally { await f.close(); }
});

test('C18 brief, outbox and inbox stay offline, with checks due (R-VER-C4)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  const g = await startFake({ name: 'group' });
  try {
    writeRouting(b, {
      servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' }, group: { url: g.url, token: 'env:WAYSTONE_TOKEN' } },
      projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }, { remotes: ['git.example.test/org/group'], server: 'group', board: 'team-web' }],
    });
    const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
    const q = mkRepo(b, 'group', { origin: 'https://git.example.test/org/group.git' });
    f.answer = () => refusal({ upgrade: 'client' });
    g.answer = unavailable;
    await writeAsync(b, ['post', 'c18', 'marked'], at(T0), r);
    await writeAsync(b, ['post', 'c18', 'backed off'], at(T0), q);
    f.clear();
    g.clear();
    const later = at(T0 + 2 * 3600_000);
    for (const args of [['brief'], ['brief', '--json'], ['outbox'], ['outbox', '--json'], ['inbox'], ['inbox', '--json']]) {
      for (const cwd of [r, q]) {
        const x = await rkAsync(b, args, tokenEnv(undefined, later), { cwd });
        assert.strictEqual(x.code, 0, `${args.join(' ')}: ${x.err}`);
      }
    }
    assert.deepStrictEqual([f.log, g.log], [[], []], 'no request from brief, outbox or inbox, with checks due');
  } finally { await f.close(); await g.close(); }
});

