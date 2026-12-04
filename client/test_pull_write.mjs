// W2-2 the pull after a write (G18): one events page right after a sent write, nothing after a queued one, never a
// snapshot, a bounded number of thread reads, and no effect on the write's exit code or JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorBody, HANG, taskView } from './fakeserver.mjs';
import { WEB, box, cli, isPath, keys, refusePosts, until } from './test_pull_kit.mjs';

const SENT_KEYS = ['cursor', 'message', 'op', 'ref', 'state', 'where'];
const isEvents = (e) => isPath(e, /^\/events$/);
const isBatch = (e) => e.method === 'POST' && isPath(e, /^\/batch$/);
// The logged requests after the last /batch.
const afterBatch = (f) => f.log.slice(f.log.findLastIndex(isBatch) + 1);

test('W2-2 C41 R-ROUTE-C9 post-write pull', async () => {
  {
    const { b, f, r } = await box({ boards: [WEB, 'ops'] });
    try {
      assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
      await cli(b, ['sync'], {}, r);
      f.clear();
      const w = await cli(b, ['post', 'c41', 'sent'], {}, r);
      assert.deepStrictEqual([w.code, w.result?.state], [0, 'sent'], `${w.out} ${w.err}`);
      assert.deepStrictEqual(keys(w.result), SENT_KEYS);
      assert.ok(f.log.some(isBatch), 'the write went out');
      const pulls = afterBatch(f).filter((e) => isEvents(e) && f.query(e).get('boards') === WEB);
      assert.strictEqual(pulls.length, 1, `exactly one /events for ${WEB} after the /batch: ${f.log.map((e) => e.path).join(' ')}`);
      assert.deepStrictEqual(f.pulls('ops'), [], 'and none for the other synced board');

      // A refused write got an op-level result in a 200 batch, so it pulls too.
      refusePosts(f);
      f.clear();
      const no = await cli(b, ['post', 'c41', 'refused'], {}, r);
      assert.strictEqual(no.result?.state, 'refused', `${no.out} ${no.err}`);
      assert.strictEqual(afterBatch(f).filter(isEvents).length, 1, 'a refused write pulls its board once');

      f.answer = (e) => (isEvents(e) ? { status: 503, body: errorBody('unavailable') } : null);
      f.clear();
      const down = await cli(b, ['post', 'c41', 'pull fails'], {}, r);
      assert.ok(f.log.some(isEvents), 'the pull ran');
      assert.deepStrictEqual([down.code, down.result?.state], [0, 'sent'], `the write still succeeds: ${down.out} ${down.err}`);
      assert.deepStrictEqual(keys(down.result), SENT_KEYS, 'and its --json keys are unchanged');
    } finally { await f.close(); }
  }
  // A queued write, in a second home: the 503 above starts the back-off.
  {
    const { b, f, r } = await box();
    try {
      await cli(b, ['sync'], {}, r);
      f.answer = (e) => (isBatch(e) ? HANG : null);
      f.clear();
      const q = await cli(b, ['post', 'c41', 'queued'], { WAYSTONE_NET_TIMEOUT_MS: '500' }, r);
      assert.deepStrictEqual([q.code, q.result?.state], [0, 'queued'], `${q.out} ${q.err}`);
      assert.ok(f.log.some(isBatch), 'the write was tried');
      assert.deepStrictEqual(f.log.filter(isEvents), [], 'a queued write makes no pull');
    } finally { await f.close(); }
  }
  // A write queued because another process is sending (the send lock), with the server up and no back-off.
  {
    const { b, f, r } = await box();
    try {
      await cli(b, ['sync'], {}, r);
      f.answer = (e) => (isBatch(e) ? { status: 200, body: { results: e.body.ops.map((op, i) => ({ index: i, op: op.op, ...f.opResult(op, i, e) })), cursor: f.cursor() }, delayMs: 5000 } : null);
      f.clear();
      const slow = cli(b, ['post', 'c41', 'slow'], {}, r);
      await until(() => f.log.some(isBatch), 15_000, 'the slow batch');
      const q = await cli(b, ['post', 'c41', 'locked out'], {}, r);
      assert.deepStrictEqual([q.result?.state, q.result?.reason], ['queued', 'locked'], `${q.out} ${q.err}`);
      const during = f.log.filter(isEvents).length;
      assert.strictEqual((await slow).result?.state, 'sent');
      assert.strictEqual(during, 0, 'the write that the send lock queued made no pull');
    } finally { await f.close(); }
  }
});

test('W2-2 C42 R-ROUTE-C9 post-write pull is bounded', async () => {
  const { b, f, r } = await box();
  try {
    f.post(WEB, { text: 'a board with no cursor yet' });
    const w = await cli(b, ['post', 'c42', 'first'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', `${w.out} ${w.err}`);
    assert.deepStrictEqual(f.snapshots().map((e) => e.path), [], 'a write to a board with no cursor makes no snapshot request');

    const roots = Array.from({ length: 10 }, (_, i) => f.post(WEB, { text: `t${i}` }).id);
    await cli(b, ['sync'], {}, r);
    for (const id of roots) f.setTask(WEB, id, taskView('ready'));
    f.clear();
    const x = await cli(b, ['post', 'c42', 'ten dirty roots'], {}, r);
    assert.strictEqual(x.result?.state, 'sent', `${x.out} ${x.err}`);
    assert.ok(f.pulls(WEB).length >= 1, 'the write pulled its board');
    assert.ok(f.threadReads(WEB).length <= 5, `at most 5 thread reads: ${f.threadReads(WEB).length}`);
    assert.deepStrictEqual(f.snapshots().map((e) => e.path), [], 'and no snapshot');

    // At most 2 events pages after a write.
    f.pageSize.events = 1;
    for (let i = 0; i < 6; i++) f.post(WEB, { text: `e${i}` });
    f.clear();
    const y = await cli(b, ['post', 'c42', 'six events behind'], {}, r);
    assert.strictEqual(y.result?.state, 'sent', `${y.out} ${y.err}`);
    assert.strictEqual(f.pulls(WEB).length, 2, `2 events pages: ${f.pulls(WEB).length}`);
  } finally { await f.close(); }
});
