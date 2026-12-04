// test_sync_outbox.mjs — what happens to a queued op: R-SYNC-C2 (migration, through the outbox seam), R-SYNC-C3 (a refusal
// stays, and the person retries or drops it), R-SYNC-C4 (a late claim expires), R-SYNC-C5 (message_moved) and R-SYNC-C6
// (message_exists). Test-mode server-node serves every case it can produce (test ruling 3); the fake server is used only
// for a transport fault and for a second message_moved, which a real server does not give for one op.
import assert from 'node:assert';
import test from 'node:test';
import { deadUrl, errorBody, startFake } from './fakeserver.mjs';
import { api, BOB, board, briefJson, newRook, outboxOps, resetBody, rk, routedRepo, serverOf, startServerNode, syncAsync, tokenEnv, write, writeAsync, writeRouting } from './testkit.mjs';

const KEY = 'git.example.test/org/web';
const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const MIN = 60_000;
const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString(), WAYSTONE_JITTER: '0' });
const CARD = ['--status', 'in-progress', '--asked', 'a', '--did', 'd'];
const opsOf = (b, r, extra = {}) => serverOf(briefJson(b, extra, r), 'example')?.ops ?? [];
const config = (url) => ({ servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] });

test('R-SYNC-C2 migrateOp returns the op, or attention when it cannot migrate it', async () => {
  const { MIGRATIONS, migrateOp } = await import('./lib/outbox.mjs');
  const op = { op: 'message.post', board: 'team-web', idempotencyKey: 'k-1', body: { channel: 'c2', text: 'hi' } };
  assert.strictEqual(MIGRATIONS['0.2.0']?.to, '0.3.0', 'the shipped table has 0.2.0 to 0.3.0');
  assert.deepStrictEqual(migrateOp(op, '0.2.0', '0.3.0'), { op }, 'the shipped step is the identity');
  assert.deepStrictEqual(migrateOp(op, '0.1.0', '0.3.0', {}), { attention: 'migration' }, 'no step');
  assert.deepStrictEqual(migrateOp(op, '0.2.0', '0.3.0', { '0.2.0': { to: '0.3.0', migrate() { throw new Error('no shape'); } } }), { attention: 'migration' }, 'the step throws');
  for (const bad of [null, 'op', 7]) {
    assert.deepStrictEqual(migrateOp(op, '0.2.0', '0.3.0', { '0.2.0': { to: '0.3.0', migrate: () => bad } }), { attention: 'migration' }, `the step returns ${JSON.stringify(bad)}`);
  }
});

test('R-SYNC-C2 an op that cannot be migrated waits in attention; the others are sent with their keys', async () => {
  const { openServerStore, enqueue, sendOutbox } = await import('./lib/outbox.mjs');
  const b = newRook();
  const s = await startServerNode(b, { reset: resetBody() });
  try {
    const r = routedRepo(b, { url: s.url });
    const texts = ['one', 'two', 'three'];
    const store = openServerStore(b.rk, 'example');
    for (const text of texts) enqueue(store, { op: 'message.post', board: 'team-web', idempotencyKey: `c2-${text}`, body: { channel: 'c2', text } }, { contract: '0.2.0', remoteKey: KEY });
    store.close?.();
    // The client's contract changed the shape of `two`, and has no way to rewrite it.
    const migrations = { '0.2.0': { to: '0.3.0', migrate(op) { if (op.body.text === 'two') throw new Error('no 0.3.0 shape'); return op; } }, '0.3.0': { to: '0.4.0', migrate: (op) => op } };
    const entry = await sendOutbox({ home: b.rk, server: 'example', env: tokenEnv(), migrations });
    assert.deepStrictEqual([entry.name, entry.sent, entry.attention, entry.error], ['example', 2, 1, null], JSON.stringify(entry));
    for (const text of ['one', 'three']) {
      const res = await api(s.url, 'POST', '/boards/team-web/messages', { key: `c2-${text}`, body: { channel: 'c2', text } });
      assert.strictEqual(res.json?.replayed, true, `${text} was sent with its original key: ${res.text}`);
    }
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.key, o.state, o.reason, o.contract]), [['c2-two', 'attention', 'migration', '0.2.0']], 'the third stays, needing attention');
    assert.deepStrictEqual(opsOf(b, r).map((o) => [o.key, o.state, o.reason]), [['c2-two', 'attention', 'migration']], 'brief lists it');
  } finally { await s.stop(); }
});

test('R-SYNC-C3 a refused write stays in the outbox with the reason, and later writes still go', async () => {
  const b = newRook();
  const s = await startServerNode(b, { reset: resetBody({ boards: [board('team-web'), board('locked', { alice: ['read'], bob: ['read'] })] }) });
  try {
    const r = routedRepo(b, { url: s.url });
    const card = write(b, ['card', 'c3', ...CARD, '--label', 'board=locked'], {}, r);
    assert.deepStrictEqual([card.code, card.result?.state, card.result?.reason, card.result?.where], [1, 'refused', 'forbidden', 'example:locked'], `${card.out} ${card.err}`);
    const post = write(b, ['post', 'c3', 'the next write'], {}, r);
    assert.deepStrictEqual([post.code, post.result?.state], [0, 'sent'], post.err);
    const op = card.result.op;
    const listed = opsOf(b, r).find((o) => o.id === op);
    assert.deepStrictEqual([listed?.state, listed?.reason], ['refused', 'forbidden'], 'brief lists the refused card');
    assert.strictEqual(serverOf(briefJson(b, {}, r), 'example').counts.refused, 1);
    const key = outboxOps(b, {}, r).find((o) => o.id === op).key;

    // The person retries it: it goes again with its key, and is refused again.
    assert.strictEqual(rk(b, ['outbox', 'retry', op], tokenEnv(), { cwd: r }).code, 0);
    const again = await syncAsync(b, ['--now'], {}, r);
    assert.strictEqual(again.code, 1, `a new refusal exits 1: ${again.out}`);
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.id, o.key, o.state, o.reason]), [[op, key, 'refused', 'forbidden']]);

    // Only user, or an explicit --as, drops it.
    assert.notStrictEqual(rk(b, ['outbox', 'drop', op], tokenEnv(), { cwd: r }).code, 0, 'drop as the profile is refused');
    assert.strictEqual(outboxOps(b, {}, r).length, 1, 'the op is still there');
    const dropped = rk(b, ['outbox', 'drop', op, '--as', 'user'], tokenEnv(), { cwd: r });
    assert.strictEqual(dropped.code, 0, dropped.err);
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'dropped');
  } finally { await s.stop(); }
});

test('R-SYNC-C4 a queued claim older than its lease expires and is never sent', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b, { url: f.url });
    f.answer = () => ({ status: 503, body: errorBody('unavailable') });
    const T = 'example:team-web:msg_0000000000aa';
    const claim = await writeAsync(b, ['tasks', 'claim', T, '--lease', '30m'], at(T0), r);
    assert.deepStrictEqual([claim.code, claim.result?.state], [0, 'queued'], claim.err);
    f.answer = null;
    f.clear();
    const s = await syncAsync(b, ['--now'], at(T0 + 31 * MIN), r);
    assert.deepStrictEqual(s.result?.servers?.map((x) => [x.name, x.expired]), [['example', 1]], `${s.out} ${s.err}`);
    assert.ok(!f.batches().flat().some((o) => o.op === 'task.claim'), 'the claim is not sent');
    const listed = opsOf(b, r, at(T0 + 31 * MIN)).find((o) => o.id === claim.result.op);
    assert.deepStrictEqual([listed?.state, listed?.reason], ['expired', 'lease'], 'brief lists it as expired');

    // A claim younger than its lease is sent.
    f.answer = () => ({ status: 503, body: errorBody('unavailable') });
    const young = await writeAsync(b, ['tasks', 'claim', 'example:team-web:msg_0000000000bb', '--lease', '30m'], at(T0 + 31 * MIN), r);
    assert.strictEqual(young.result?.state, 'queued', young.err);
    f.answer = null;
    f.clear();
    await syncAsync(b, ['--now'], at(T0 + 60 * MIN), r);
    assert.deepStrictEqual(f.batches().flat().map((o) => o.op), ['task.claim'], 'the claim 29 minutes old is sent');
  } finally { await f.close(); }
});

test('R-SYNC-C5 a reply to a moved message is retargeted once, with its key; a second message_moved refuses it', async () => {
  const b = newRook();
  const s = await startServerNode(b, { reset: resetBody({ boards: [board('team-web'), board('beta')] }) });
  try {
    const r = routedRepo(b, { url: s.url });
    const id = (await api(s.url, 'POST', '/boards/team-web/messages', { body: { channel: 'c5', text: 'to be moved' } })).json.message.id;
    const moved = await api(s.url, 'POST', `/boards/team-web/messages/${id}/move`, { body: { to: 'beta' } });
    assert.strictEqual(moved.status, 200, moved.text);
    const old = await api(s.url, 'GET', `/boards/team-web/messages/${id}`);
    assert.strictEqual(old.json?.reason, 'message_moved', old.text);
    const [, newBoard, newId] = old.json.next[0].split(':');

    write(b, ['reply', `example:team-web:${id}`, 'after the move', '--idempotency-key', 'c5-reply'], {}, r);
    await syncAsync(b, ['--now'], {}, r);
    const thread = await api(s.url, 'GET', `/boards/${newBoard}/messages/${newId}`);
    assert.deepStrictEqual(thread.json?.replies?.map((x) => x.text), ['after the move'], `the reply is on ${newBoard}: ${thread.text}`);
    const replay = await api(s.url, 'POST', `/boards/${newBoard}/messages/${newId}/replies`, { key: 'c5-reply', agent: 'tester', body: { text: 'after the move' } });
    assert.strictEqual(replay.json?.replayed, true, `the retargeted reply kept its key: ${replay.text}`);
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'the outbox is empty');
  } finally { await s.stop(); }

  const b2 = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b2, { url: f.url });
    f.opResult = () => ({ status: 409, error: errorBody('message_moved', { next: ['example:beta:msg_0000000000aa'] }) });
    await writeAsync(b2, ['reply', 'example:team-web:msg_0000000000aa', 'moved twice'], {}, r);
    await syncAsync(b2, ['--now'], {}, r);
    await syncAsync(b2, ['--now'], {}, r);
    const replies = f.batches().flat().filter((o) => o.op === 'message.reply');
    assert.strictEqual(replies.length, 2, `sent once, then once to beta: ${JSON.stringify(replies)}`);
    assert.strictEqual(replies[1].idempotencyKey, replies[0].idempotencyKey, 'the same key');
    assert.deepStrictEqual([replies[0].board, replies[1].board], ['team-web', 'beta'], 'retargeted to next[0]');
    assert.deepStrictEqual(outboxOps(b2, {}, r).map((o) => [o.op, o.state, o.reason]), [['message.reply', 'refused', 'message_moved']], 'a second message_moved refuses it');
  } finally { await f.close(); }
});

test('R-SYNC-C6 a proposed ID taken on the server holds the post and every op that names it', async () => {
  const b = newRook();
  const s = await startServerNode(b, { reset: resetBody() });
  try {
    const r = routedRepo(b, { url: await deadUrl() });
    const post = write(b, ['post', 'c6', 'mine'], {}, r);
    assert.strictEqual(post.result?.state, 'queued', post.err);
    const id = post.result.ref.split(':').pop();
    const reply = write(b, ['reply', post.result.ref, 'a reply to mine'], {}, r);
    assert.strictEqual(reply.result?.state, 'queued', reply.err);

    const bob = await api(s.url, 'POST', '/boards/team-web/messages', { token: BOB, body: { id, channel: 'c6', text: "bob's" } });
    assert.strictEqual(bob.status, 201, bob.text);
    writeRouting(b, config(s.url));
    await syncAsync(b, ['--now'], {}, r);

    const listed = opsOf(b, r);
    const p = listed.find((o) => o.id === post.result.op);
    const q = listed.find((o) => o.id === reply.result.op);
    assert.deepStrictEqual([p?.state, p?.reason], ['attention', 'message_exists'], `brief lists the post: ${JSON.stringify(listed)}`);
    assert.strictEqual(q?.state, 'attention', 'brief lists the reply, held');
    const thread = await api(s.url, 'GET', `/boards/team-web/messages/${id}`);
    assert.deepStrictEqual([thread.json?.message?.text, thread.json?.replies], ["bob's", []], 'the reply was not sent to bob\'s message');
  } finally { await s.stop(); }
});
