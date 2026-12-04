// test_sync_split.mjs — wave 4: a /batch reply over the 20 MiB the client reads (BATCH_MAX_BYTES) is not a transport
// failure. The client sends the same ops again in halves, with their keys, down to one op; one op whose reply is still
// too large waits in attention as too_large, and the ops after it go on. Against the fake server, whose op results are
// padded: 6 MiB for each op, 21 MiB for the op whose text is `huge`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { applied, startFake } from './fakeserver.mjs';
import { briefJson, newRook, outboxOps, rk, routedRepo, serverOf, syncAsync, tokenEnv, writeAsync, rkAsync } from './testkit.mjs';
import { stateRows } from './test_shared_kit.mjs';

const MIB = 1024 * 1024;
const DETAIL = "example's reply to this op is over 20 MiB";

// A fake whose op results carry a pad: 21 MiB for `huge`, 6 MiB for any other post, none for other ops.
async function paddedBox() {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  const base = applied('example');
  const six = 'x'.repeat(6 * MIB);
  const huge = 'y'.repeat(21 * MIB);
  f.opResult = (op, i, req) => {
    const a = base(op, i, req);
    if (op.op === 'message.post') a.result.pad = op.body.text === 'huge' ? huge : six;
    return a;
  };
  const r = routedRepo(b, { url: f.url });
  return { b, f, r };
}

// Queue posts without sending them: the server's meta stops listing batch while they are written (R-VER-C8).
async function queuePosts(b, f, r, texts) {
  const caps = f.meta.capabilities;
  f.meta.capabilities = caps.filter((c) => c !== 'batch');
  assert.equal((await syncAsync(b, ['--now'], {}, r)).code, 0, 'the client reads the meta without batch');
  const ws = [];
  for (const t of texts) {
    const w = await writeAsync(b, ['post', 'c', t], {}, r);
    assert.deepEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'capability_missing:batch'], `${t}: ${w.err}`);
    ws.push(w);
  }
  f.meta.capabilities = caps;
  return ws;
}

const textsOf = (f) => f.batches().map((ops) => ops.map((o) => o.body?.text ?? o.op));
const backoffOf = (b) => (stateRows(b, "SELECT v FROM kv WHERE k = 'backoff'") ?? []).map((x) => JSON.parse(x.v)).filter((v) => v?.until);

test('W4 a /batch reply over 20 MiB is sent again in halves with the same keys, down to the one op too large', async () => {
  const { b, f, r } = await paddedBox();
  try {
    await queuePosts(b, f, r, ['a', 'b', 'c', 'huge', 'd', 'e']);
    f.clear();
    const s = await syncAsync(b, ['--now'], {}, r);
    assert.equal(s.code, 0, `${s.out} ${s.err}`);
    assert.deepEqual(textsOf(f), [['a', 'b', 'c', 'huge', 'd', 'e'], ['a', 'b', 'c'], ['huge', 'd', 'e'], ['huge', 'd'], ['huge'], ['d'], ['e']],
      'the batches: the whole, then halves of what is left, back to full size after each reply that fits');
    const keyOf = new Map();
    for (const op of f.batches().flat()) {
      if (!keyOf.has(op.body.text)) keyOf.set(op.body.text, op.idempotencyKey);
      assert.equal(op.idempotencyKey, keyOf.get(op.body.text), `${op.body.text} is sent again with its original key`);
    }
    const ops = outboxOps(b, {}, r);
    assert.deepEqual(ops.map((o) => [o.op, o.state, o.reason]), [['message.post', 'attention', 'too_large']], 'only the huge op is left');
    assert.equal(ops[0].key, keyOf.get('huge'));
    assert.deepEqual(stateRows(b, "SELECT detail FROM ops WHERE state != 'sent'").map((x) => x.detail), [DETAIL]);
    const entry = s.result?.servers?.find((x) => x.name === 'example');
    assert.equal(entry?.attention, 1, `sync counts it under attention: ${s.out}`);
    assert.ok(!entry?.error, `no sync error: ${s.out}`);
    assert.deepEqual(backoffOf(b), [], 'no back-off');
    const brief = serverOf(briefJson(b, {}, r), 'example');
    assert.equal(brief.counts.attention, 1);
    assert.deepEqual(brief.ops.map((o) => [o.state, o.reason]), [['attention', 'too_large']]);
    assert.ok(!brief.marks.some((m) => ['unreachable', 'backoff'].includes(m.kind)), JSON.stringify(brief.marks));

    // The next send goes out at full size.
    await queuePosts(b, f, r, ['f', 'g', 'h']);
    f.clear();
    assert.equal((await syncAsync(b, ['--now'], {}, r)).code, 0);
    assert.deepEqual(textsOf(f), [['f', 'g', 'h']], 'one batch of three, without the op in attention');

    // outbox retry sends it again with the same key; outbox drop removes it.
    f.clear();
    const id = outboxOps(b, {}, r)[0].id;
    const retry = await rkAsync(b, ['outbox', 'retry', id, '--json'], tokenEnv(), { cwd: r });
    assert.equal(retry.code, 0, retry.err);
    await syncAsync(b, ['--now'], {}, r);
    assert.deepEqual(f.batches().flat().map((o) => [o.body.text, o.idempotencyKey]), [['huge', keyOf.get('huge')]], 'the retry sends it with its key');
    assert.deepEqual(outboxOps(b, {}, r).map((o) => [o.state, o.reason]), [['attention', 'too_large']]);
    const drop = rk(b, ['outbox', 'drop', id, '--as', 'user', '--json'], tokenEnv(), { cwd: r });
    assert.equal(drop.code, 0, drop.err);
    assert.deepEqual(outboxOps(b, {}, r), [], 'dropped');
  } finally { await f.close(); }
});

test('W4 an op that depends on the op too large stays queued with dependency', async () => {
  const { b, f, r } = await paddedBox();
  try {
    const [huge] = await queuePosts(b, f, r, ['huge']);
    f.meta.capabilities = f.meta.capabilities.filter((c) => c !== 'batch');
    const reply = await writeAsync(b, ['reply', huge.result.ref, 'a reply'], {}, r);
    assert.equal(reply.result?.state, 'queued', reply.err);
    f.meta.capabilities = [...f.meta.capabilities, 'batch'];
    f.clear();
    assert.equal((await syncAsync(b, ['--now'], {}, r)).code, 0);
    assert.deepEqual(textsOf(f)[0], ['huge', 'a reply'], 'the first batch holds both');
    assert.ok(!textsOf(f).slice(1).flat().includes('a reply'), 'the reply is not sent after its post went to attention');
    const ops = outboxOps(b, {}, r);
    assert.deepEqual(ops.map((o) => [o.op, o.state, o.reason]), [['message.post', 'attention', 'too_large'], ['message.reply', 'queued', 'dependency']]);
  } finally { await f.close(); }
});

test('W4 a routed write whose own op is too large ends in attention, exit 0', async () => {
  const { b, f, r } = await paddedBox();
  try {
    const w = await writeAsync(b, ['post', 'c', 'huge'], {}, r);
    assert.equal(w.code, 0, w.err);
    assert.deepEqual([w.result?.state, w.result?.reason, w.result?.detail], ['attention', 'too_large', DETAIL], w.out);
    for (const k of ['ref', 'where', 'op']) assert.ok(k in w.result, `the result has ${k}`);
    assert.deepEqual(textsOf(f), [['huge']]);
    assert.deepEqual(backoffOf(b), [], 'no back-off');
    const human = await rkAsync(b, ['post', 'c', 'huge'], tokenEnv(), { cwd: r });
    assert.equal(human.code, 0, human.err);
    assert.match(human.out, /^example:team-web:msg_\S+ → example:team-web \(attention: too_large\)$/m);
  } finally { await f.close(); }
});

test('W4 a write that splits goes on until every op of the oversized batch has an outcome', async () => {
  const { b, f, r } = await paddedBox();
  try {
    await queuePosts(b, f, r, ['a', 'b', 'c']);
    f.clear();
    // A day later by the waystone clock, the cached meta (without batch) is stale, so the write reads meta again.
    const later = { WAYSTONE_NOW: new Date(Date.now() + 25 * 3_600_000).toISOString(), WAYSTONE_JITTER: '0' };
    const w = await writeAsync(b, ['post', 'c', 'huge'], later, r);
    assert.equal(w.code, 0, w.err);
    assert.deepEqual(textsOf(f), [['a', 'b', 'c', 'huge'], ['a', 'b'], ['c', 'huge'], ['c'], ['huge']]);
    assert.deepEqual([w.result?.state, w.result?.reason], ['attention', 'too_large']);
    assert.deepEqual(outboxOps(b, {}, r).map((o) => o.state), ['attention']);
  } finally { await f.close(); }
});

test('W4 after a reply that fits, the next batch goes back to full size before it halves again', async () => {
  const { b, f, r } = await paddedBox();
  try {
    await queuePosts(b, f, r, ['a', 'b', 'c', 'huge', 'd', 'e', 'f', 'g']);
    f.clear();
    assert.equal((await syncAsync(b, ['--now'], {}, r)).code, 0);
    // Four posts of 6 MiB are over 20 MiB and three are not; each reply that fits sends the rest whole again.
    assert.deepEqual(textsOf(f), [
      ['a', 'b', 'c', 'huge', 'd', 'e', 'f', 'g'], ['a', 'b', 'c', 'huge'], ['a', 'b'],
      ['c', 'huge', 'd', 'e', 'f', 'g'], ['c', 'huge', 'd'], ['c', 'huge'], ['c'],
      ['huge', 'd', 'e', 'f', 'g'], ['huge', 'd', 'e'], ['huge', 'd'], ['huge'], ['d'], ['e', 'f', 'g'],
    ]);
    assert.deepEqual(outboxOps(b, {}, r).map((o) => [o.state, o.reason]), [['attention', 'too_large']]);
  } finally { await f.close(); }
});
