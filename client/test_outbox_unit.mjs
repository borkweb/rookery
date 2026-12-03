// test_outbox_unit.mjs — B's unit tests of the server outbox (W2-1): op IDs, the held view that brief reads without a send,
// an op ID that waits in two stores, the two back-off schedules and the contract range. The rule tests are T's
// (test_route*.mjs, test_sync*.mjs, test_e2e_sync.mjs); these pin the module seams those tests reach only through the CLI.
import assert from 'node:assert';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enqueue, findOp, listOps, metaDelayMs, openServerStore, rangeAccepts, serversView, transportDelayMs } from './lib/outbox.mjs';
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
