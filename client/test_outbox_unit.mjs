// test_outbox_unit.mjs — B's unit tests of the server outbox (W2-1): op IDs, the held view that brief reads without a send,
// an op ID that waits in two stores, the two back-off schedules, the contract range, the send lock's renewal, the holds
// a failed send keeps, and an invalid config that never echoes a value. The rule tests are T's
// (test_route*.mjs, test_sync*.mjs, test_e2e_sync.mjs); these pin the module seams those tests reach only through the CLI.
import assert from 'node:assert';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enqueue, findOp, listOps, metaDelayMs, openServerStore, rangeAccepts, sendOutbox, serversView, transportDelayMs } from './lib/outbox.mjs';
import { parseRouting } from './lib/routing.mjs';

const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'rk-outbox-')));
let keys = 0;
const post = (text) => ({ op: 'message.post', board: 'team-web', idempotencyKey: `rk-${String(++keys).padStart(24, '0')}`, body: { channel: 'c', text } });
const KEY = 'git.example.test/org/web';
const config = (projects) => parseRouting(JSON.stringify({
  servers: { a: { url: 'https://a.example.test', token: 'env:T' }, b: { url: 'https://b.example.test', token: 'env:T' } },
  projects,
}));

function queue(h, server, texts, opts = {}) {
  const s = openServerStore(h, server);
  try { return texts.map((t) => enqueue(s, post(t), opts)); } finally { s.close(); }
}

test('R-ROUTE-C9 op IDs are op_ and a 12-digit sequence for each store, so string order is commit order', () => {
  const h = home();
  const ids = queue(h, 'a', ['one', 'two', 'three']).map((o) => o.id);
  assert.deepStrictEqual(ids, ['op_000000000001', 'op_000000000002', 'op_000000000003']);
  assert.deepStrictEqual([...ids].sort(), ids, 'plain string order');
  assert.strictEqual(queue(h, 'b', ['other'])[0].id, 'op_000000000001', "a second store has its own sequence");
});

test('R-ROUTE-C9 an op ID that waits in two stores needs --server', () => {
  const h = home();
  queue(h, 'a', ['one']);
  queue(h, 'b', ['one']);
  assert.throws(() => findOp(h, 'op_000000000001'), (e) => e.code === 'usage' && /a, b/.test(e.message));
  assert.deepStrictEqual(findOp(h, 'op_000000000001', 'b'), { name: 'b' });
  assert.strictEqual(findOp(h, 'op_000000000009'), null);
});

test('R-ROUTE-C9 brief and outbox show a project op as held once its project leaves the config, before any send stores it', () => {
  const h = home();
  queue(h, 'a', ['project op'], { remoteKey: KEY });
  queue(h, 'a', ['explicit op'], { basis: 'explicit' });
  const routed = config([{ remotes: [KEY], server: 'a', board: 'team-web' }]);
  assert.deepStrictEqual(serversView(h, routed).find((s) => s.name === 'a').ops, [], 'a queued op that still routes is not shown');

  const removed = config([]);
  const view = serversView(h, removed).find((s) => s.name === 'a');
  assert.deepStrictEqual(view.ops.map((o) => [o.id, o.state, o.reason, o.basis]), [['op_000000000001', 'queued', 'no_project', 'project']]);
  assert.deepStrictEqual(view.counts, { queued: 2, refused: 0, attention: 0, expired: 0 });
  assert.deepStrictEqual(listOps(h, null, removed).map((o) => o.reason), ['no_project', null], 'outbox --json agrees');

  const s = openServerStore(h, 'a');
  try { assert.strictEqual(s.get("SELECT reason FROM ops WHERE id = 'op_000000000001'").reason, null, 'the view wrote nothing'); } finally { s.close(); }
});

test('R-VER-C4 the meta back-off is 1, 2, 4 ... 60 minutes; the transport back-off is 30 s doubling to 10 min', () => {
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => metaDelayMs(n) / 60_000), [1, 2, 4, 8, 16, 32, 60, 60, 60]);
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 30].map((n) => transportDelayMs(n) / 1000), [30, 60, 120, 240, 480, 600, 600]);
});

test('R-VER-C5 a contract range accepts the client, or says which side must update', () => {
  assert.strictEqual(rangeAccepts({ minimum: '0.2.0', current: '0.3.0' }, '0.3.0'), 'ok');
  assert.strictEqual(rangeAccepts({ minimum: '0.4.0', current: '0.5.0' }, '0.3.0'), 'client');
  assert.strictEqual(rangeAccepts({ minimum: '0.1.0', current: '0.2.0' }, '0.3.0'), 'ok', 'a later minor of the same major (R-VER-6)');
  assert.strictEqual(rangeAccepts({ minimum: '0.2.0', current: '0.3.0' }, '1.0.0'), 'server', 'a major the server does not have');
});

// A scripted server on 127.0.0.1: answer(req, body) returns [status, json]. Every answer carries the contract header.
async function serve(answer) {
  const log = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      log.push(req.url);
      const [status, json] = answer(req, body ? JSON.parse(body) : null);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Waystone-Contract-Supported': 'min=0.2.0, current=0.3.0' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, log, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
const META = (maxBatchOps = 100) => ({ contract: { minimum: '0.2.0', current: '0.3.0' }, server: { name: 'a' }, capabilities: ['batch'], limits: { maxBatchOps } });
const routeTo = (h, url) => writeFileSync(join(h, 'routing.json'), JSON.stringify({ servers: { a: { url, token: 'env:T' } }, projects: [{ remotes: [KEY], server: 'a', board: 'team-web' }] }));

test('R-ROUTE-C9 the send lock is renewed before each batch, and a send that lost it stops (ruling 19)', async () => {
  const h = home();
  queue(h, 'a', ['one', 'two', 'three'], { remoteKey: KEY });
  const f = await serve((req, body) => {
    if (req.url === '/meta') return [200, META(1)];
    // While the first batch is in flight, its lease runs out and another process takes the lock.
    const s = openServerStore(h, 'a');
    try { s.tx(() => s.run("UPDATE lock SET holder = 'other', until = ? WHERE id = 1", Date.now() + 60_000)); } finally { s.close(); }
    return [200, { results: body.ops.map((o, i) => ({ index: i, op: o.op, status: 201, result: { message: { id: o.body.id ?? 'x' } } })) }];
  });
  try {
    routeTo(h, f.url);
    const r = await sendOutbox({ home: h, server: 'a', env: { T: 'tok' }, mode: 'now' });
    assert.deepStrictEqual(f.log, ['/meta', '/batch'], 'no second batch after the lock was lost');
    assert.deepStrictEqual([r.sent, r.queued, r.reason], [1, 2, 'locked']);
  } finally { await f.close(); }
});

test('R-SYNC-C3 a failed send keeps the dependency and capability holds, and their reasons', async () => {
  const h = home();
  const [post] = queue(h, 'a', ['post'], { remoteKey: KEY });
  const s = openServerStore(h, 'a');
  try {
    const reply = enqueue(s, { op: 'message.reply', board: 'team-web', target: 'msg_0000000000aa', idempotencyKey: `rk-${'9'.repeat(24)}`, body: { text: 'r' } }, { remoteKey: KEY, dependsOn: [post.id] });
    const move = enqueue(s, { op: 'message.move', board: 'team-web', target: 'msg_0000000000bb', idempotencyKey: `rk-${'8'.repeat(24)}`, body: { to: 'x' } }, { remoteKey: KEY });
    s.tx(() => {
      s.run("UPDATE ops SET state = 'refused', reason = 'invalid_request' WHERE id = ?", post.id);
      s.run("UPDATE ops SET reason = 'dependency' WHERE id = ?", reply.id);
      s.run("UPDATE ops SET reason = 'capability_missing:move' WHERE id = ?", move.id);
    });
  } finally { s.close(); }
  queue(h, 'a', ['later'], { remoteKey: KEY });
  const f = await serve((req) => (req.url === '/meta' ? [200, META()] : [503, { reason: 'unavailable' }]));
  try {
    routeTo(h, f.url);
    await sendOutbox({ home: h, server: 'a', env: { T: 'tok' }, mode: 'now' });
    assert.deepStrictEqual(listOps(h, 'a').map((o) => [o.op, o.state, o.reason]), [
      ['message.post', 'refused', 'invalid_request'], ['message.reply', 'queued', 'dependency'], ['message.move', 'queued', 'capability_missing:move'], ['message.post', 'queued', 'unreachable'],
    ]);
  } finally { await f.close(); }
});

test('R-ROUTE-C3 a routing config that is not valid names the entry by its position, never by its value', () => {
  const secret = 'tok-SENTINEL-1';
  const server = { url: 'https://a.example.test', token: 'env:T' };
  for (const cfg of [
    { servers: { a: server }, projects: [{ remotes: [`https://u:${secret}@github.com/org/web`], server: 'a' }] },
    { servers: { a: server }, pins: [{ path: '/srv/web', remote: `https://u:${secret}@github.com/org/web` }] },
    { servers: { [`u:${secret}`]: server } },
    { servers: { a: server }, projects: [{ remotes: [`github.com/u@${secret}`], server: 'a' }, { remotes: [`github.com/u@${secret}`], server: 'a' }] },
  ]) {
    const r = parseRouting(JSON.stringify(cfg));
    assert.strictEqual(r.valid, false);
    assert.ok(!r.error.includes(secret), r.error);
  }
  const dup = parseRouting(JSON.stringify({ servers: { a: server }, projects: [{ remotes: [KEY], server: 'a' }, { remotes: [KEY], server: 'a' }] }));
  assert.strictEqual(dup.error, `project 2, remote 1 repeats the remote key ${KEY} of project 1, so it is listed under two projects`);
});

test('R-ROUTE-C9 a response body over 8 MB is a transport failure, and the request is destroyed at once', async () => {
  const h = home();
  queue(h, 'a', ['one'], { remoteKey: KEY });
  // The server sends 9 MB and never ends the answer: only the cap ends the request before the 20 s time-out.
  let closedAfter = null;
  const srv = createServer((req, res) => {
    const t = Date.now();
    res.on('close', () => { closedAfter = Date.now() - t; });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Waystone-Contract-Supported': 'min=0.2.0, current=0.3.0' });
    res.write('{"pad":"');
    res.write('x'.repeat(9 * 1024 * 1024));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    routeTo(h, `http://127.0.0.1:${srv.address().port}`);
    const r = await sendOutbox({ home: h, server: 'a', env: { T: 'tok', WAYSTONE_NET_TIMEOUT_MS: '20000' }, mode: 'now' });
    assert.deepStrictEqual([r.sent, r.queued, r.reason], [0, 1, 'unreachable']);
    await new Promise((r2) => setTimeout(r2, 50));
    assert.ok(closedAfter !== null && closedAfter < 10_000, `the client closed the request at the cap, not at the time-out: ${closedAfter} ms`);
  } finally { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
});
