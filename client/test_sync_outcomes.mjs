// test_sync_outcomes.mjs — the outcomes table of the brief's "Sending" step 7, one answer at a time, against the fake
// server (test ruling 4): a 503, a 429 with Retry-After, a success, a 307, a 401, a 403 on the whole batch, and op results
// of 503 and 424. Then the ops held behind a refused or expired op (step 8, F18), retention ageing and the retry of an
// expired claim (R-SYNC-C4, step 9), a held claim's epoch and token, and concurrent writers against a server that does not
// replay (C11). Every assertion reads the fake server's request log, or the frozen surfaces. Time is WAYSTONE_NOW, with
// WAYSTONE_JITTER=0, so the transport back-off is exactly 30 s after the first failure.
import assert from 'node:assert';
import test from 'node:test';
import { applied, errorBody, startFake } from './fakeserver.mjs';
import { briefJson, newRook, outboxOps, rkAsync, routedRepo, serverOf, sleep, syncAsync, tokenEnv, writeAsync, writeRouting } from './testkit.mjs';

const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const MIN = 60_000;
const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString(), WAYSTONE_JITTER: '0' });
const ok = applied('example');
const unavailable = () => ({ status: 503, body: errorBody('unavailable') });
const T = 'example:team-web:msg_0000000000aa';
const PROOF = ['--url', 'https://proof.example.test/1'];
const opsOf = (b, r, extra = {}) => serverOf(briefJson(b, extra, r), 'example')?.ops ?? [];
const marksOf = (b, r, extra = {}) => serverOf(briefJson(b, extra, r), 'example')?.marks ?? [];
const sentOps = (f, name) => f.batches().flat().filter((o) => o.op === name);

async function box() {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  const r = routedRepo(b, { url: f.url });
  return { b, f, r };
}

test('R-ROUTE-C9 outcome 503: the send stays queued, and the transport back-off holds the next write and a plain sync', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = unavailable;
    let w = await writeAsync(b, ['post', 'o', 'first'], at(T0), r);
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], w.err);
    f.clear();
    w = await writeAsync(b, ['post', 'o', 'second'], at(T0 + 1000), r);
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], w.err);
    await syncAsync(b, [], at(T0 + 2000), r);
    assert.deepStrictEqual(f.log, [], 'no request from a write or a plain sync inside the back-off');
    f.answer = null;
    await syncAsync(b, [], at(T0 + 31_000), r);
    assert.deepStrictEqual(f.batches().flat().map((o) => o.body?.text), ['first', 'second'], 'a plain sync after the back-off sends both');
    assert.deepStrictEqual(outboxOps(b, {}, r), []);
  } finally { await f.close(); }
});

test('R-ROUTE-C9 outcome 429: Retry-After is the minimum of the transport back-off', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = () => ({ status: 429, headers: { 'Retry-After': '900' }, body: errorBody('rate_limited') });
    const w = await writeAsync(b, ['post', 'o', 'limited'], at(T0), r);
    assert.strictEqual(w.result?.state, 'queued', w.err);
    f.answer = null;
    f.clear();
    await syncAsync(b, [], at(T0 + 10 * MIN), r);
    assert.deepStrictEqual(f.log, [], 'no request at +10 minutes, inside Retry-After: 900');
    await syncAsync(b, [], at(T0 + 16 * MIN), r);
    assert.strictEqual(sentOps(f, 'message.post').length, 1, 'sent after Retry-After');
  } finally { await f.close(); }
});

test('R-ROUTE-C9 outcome success: a success clears the transport back-off and its step', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = unavailable;
    await writeAsync(b, ['post', 'o', 'one'], at(T0), r);
    f.answer = null;
    const s = await syncAsync(b, [], at(T0 + 31_000), r);
    assert.deepStrictEqual(s.result?.servers?.map((x) => x.sent), [1], `a plain sync after 30 s sends: ${s.out} ${s.err}`);
    // The next failure starts the back-off again at 30 s, not 60 s.
    f.answer = unavailable;
    await writeAsync(b, ['post', 'o', 'two'], at(T0 + 32_000), r);
    f.answer = null;
    f.clear();
    await syncAsync(b, [], at(T0 + 63_000), r);
    assert.deepStrictEqual(sentOps(f, 'message.post').map((o) => o.body?.text), ['two'], 'sent 31 s after the second failure');
  } finally { await f.close(); }
});

test('R-ROUTE-C9 outcome 307: a redirect is not followed, and the op stays queued', async () => {
  const { b, f, r } = await box();
  const g = await startFake({ name: 'example' });
  try {
    f.answer = (e) => (e.path === '/batch' ? { status: 307, headers: { Location: `${g.url}batch` }, body: '' } : null);
    const w = await writeAsync(b, ['post', 'o', 'redirected'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], w.err);
    assert.deepStrictEqual(g.log, [], 'the redirect target got nothing');
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => o.state), ['queued']);
  } finally { await f.close(); await g.close(); }
});

test('R-ROUTE-C9 outcome 401: a token mark that does not block, cleared by the next success', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = () => ({ status: 401, body: errorBody('unauthorized') });
    let w = await writeAsync(b, ['post', 'o', 'one'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'token'], w.err);
    assert.deepStrictEqual(marksOf(b, r).filter((m) => m.kind === 'token'), [{ kind: 'token', source: 'env' }], 'a token mark');
    f.clear();
    w = await writeAsync(b, ['post', 'o', 'two'], {}, r);
    assert.deepStrictEqual([w.result?.state, w.result?.reason], ['queued', 'token'], w.err);
    assert.strictEqual(f.batches().length, 1, 'the mark does not block: the next write tries once');
    f.answer = null;
    const s = await syncAsync(b, ['--now'], {}, r);
    assert.deepStrictEqual(s.result?.servers?.map((x) => x.sent), [2], `${s.out} ${s.err}`);
    assert.deepStrictEqual(marksOf(b, r).filter((m) => m.kind === 'token'), [], 'a success clears the mark');
  } finally { await f.close(); }
});

test('R-ROUTE-C9 outcome 403 on the whole batch: sync reports an error and exits 1', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = () => ({ status: 403, body: errorBody('forbidden') });
    const w = await writeAsync(b, ['post', 'o', 'forbidden'], {}, r);
    assert.strictEqual(w.result?.state, 'queued', w.err);
    const s = await syncAsync(b, ['--now'], {}, r);
    assert.strictEqual(s.code, 1, `${s.out} ${s.err}`);
    const entry = s.result?.servers?.find((x) => x.name === 'example');
    assert.ok(typeof entry?.error === 'string' && entry.error.length > 0, `the entry has an error: ${JSON.stringify(entry)}`);
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => o.state), ['queued'], 'the op stays queued');
  } finally { await f.close(); }
});

test('R-SYNC-C3 outcome op 503: that op stays queued while a later independent op goes', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = unavailable;
    await writeAsync(b, ['post', 'o', 'slow'], at(T0), r);
    await writeAsync(b, ['post', 'o', 'fast'], at(T0), r);
    f.answer = null;
    f.opResult = (op) => (op.body?.text === 'slow' ? { status: 503, error: errorBody('unavailable') } : ok(op));
    await syncAsync(b, ['--now'], at(T0 + 1000), r);
    const left = outboxOps(b, {}, r);
    assert.deepStrictEqual(left.map((o) => o.state), ['queued'], `only the 503 op is left, queued: ${JSON.stringify(left)}`);
    f.opResult = ok;
    f.clear();
    await syncAsync(b, ['--now'], at(T0 + 2000), r);
    assert.deepStrictEqual(sentOps(f, 'message.post').map((o) => o.body?.text), ['slow'], 'it goes on the next send');
  } finally { await f.close(); }
});

test('R-SYNC-C3 outcome op 424: the op stays queued with dependency', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = unavailable;
    await writeAsync(b, ['post', 'o', 'skipped'], at(T0), r);
    f.answer = null;
    f.opResult = () => ({ status: 424, error: errorBody('dependency_failed') });
    await syncAsync(b, ['--now'], at(T0 + 1000), r);
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.state, o.reason]), [['queued', 'dependency']]);
  } finally { await f.close(); }
});

test('R-SYNC-C3 a reply to a refused post is held until a retry of the post is sent', async () => {
  const { b, f, r } = await box();
  try {
    f.opResult = (op) => (op.op === 'message.post' && op.body?.text === 'refused' ? { status: 422, error: errorBody('invalid_request') } : ok(op));
    const post = await writeAsync(b, ['post', 'o', 'refused'], {}, r);
    assert.deepStrictEqual([post.code, post.result?.state], [1, 'refused'], post.err);
    f.clear();
    const reply = await writeAsync(b, ['reply', post.result.ref, 'held'], {}, r);
    assert.deepStrictEqual([reply.code, reply.result?.state, reply.result?.reason], [0, 'queued', 'dependency'], `${reply.out} ${reply.err}`);
    assert.deepStrictEqual(sentOps(f, 'message.reply'), [], 'the reply is not sent');
    const listed = opsOf(b, r).find((o) => o.id === reply.result.op);
    assert.deepStrictEqual([listed?.state, listed?.reason, listed?.dependsOn], ['queued', 'dependency', [post.result.op]], 'brief lists it with its dependency');

    // A transport failure on a later write does not hide why the reply waits.
    f.answer = unavailable;
    await writeAsync(b, ['post', 'o', 'during an outage'], {}, r);
    const still = opsOf(b, r).find((o) => o.id === reply.result.op);
    assert.deepStrictEqual([still?.state, still?.reason], ['queued', 'dependency'], 'after a 503, brief still lists the reply with its dependency');
    assert.deepStrictEqual(outboxOps(b, {}, r).find((o) => o.id === reply.result.op)?.reason, 'dependency', 'and so does outbox --json');
    f.answer = null;

    f.opResult = ok;
    f.clear();
    assert.strictEqual((await rkAsync(b, ['outbox', 'retry', post.result.op], tokenEnv(), { cwd: r })).code, 0);
    await syncAsync(b, ['--now'], {}, r);
    const sent = f.batches().flat().map((o) => [o.op, o.body?.text]);
    assert.ok(sent.findIndex(([op]) => op === 'message.reply') > sent.findIndex(([, t]) => t === 'refused'), `the retried post, then the reply: ${JSON.stringify(sent)}`);
    assert.strictEqual(sent.filter(([op]) => op === 'message.reply').length, 1);
    assert.deepStrictEqual(outboxOps(b, {}, r), []);
  } finally { await f.close(); }
});

test('R-SYNC-C4 a complete behind an expired claim is held until a retry of the claim is sent', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = unavailable;
    const claim = await writeAsync(b, ['tasks', 'claim', T, '--lease', '30m'], at(T0), r);
    const done = await writeAsync(b, ['tasks', 'complete', T, 'done', ...PROOF], at(T0 + 1000), r);
    assert.deepStrictEqual([claim.result?.state, done.result?.state], ['queued', 'queued'], `${claim.err} ${done.err}`);
    f.answer = null;
    f.clear();
    await syncAsync(b, ['--now'], at(T0 + 31 * MIN), r);
    assert.deepStrictEqual(f.batches().flat().map((o) => o.op), [], 'neither the expired claim nor the complete is sent');
    const listed = opsOf(b, r, at(T0 + 31 * MIN));
    assert.deepStrictEqual(listed.find((o) => o.id === claim.result.op)?.state, 'expired');
    assert.deepStrictEqual(listed.find((o) => o.id === done.result.op)?.reason, 'dependency', 'brief lists the complete with its dependency');

    assert.strictEqual((await rkAsync(b, ['outbox', 'retry', claim.result.op], tokenEnv(undefined, at(T0 + 31 * MIN)), { cwd: r })).code, 0);
    await syncAsync(b, ['--now'], at(T0 + 31 * MIN), r);
    assert.deepStrictEqual(f.batches().flat().map((o) => o.op), ['task.claim', 'task.complete'], 'the retried claim, then the complete');
  } finally { await f.close(); }
});

test('R-SYNC-C4 a claim older than idempotencyRetentionMs expires, and a retry sends it once', async () => {
  const { b, f, r } = await box();
  try {
    f.meta.limits.idempotencyRetentionMs = 60_000;
    const first = await writeAsync(b, ['post', 'o', 'reads meta'], at(T0), r);
    assert.strictEqual(first.result?.state, 'sent', first.err);
    f.answer = unavailable;
    const claim = await writeAsync(b, ['tasks', 'claim', T, '--lease', '30m'], at(T0), r);
    assert.strictEqual(claim.result?.state, 'queued', claim.err);
    f.answer = null;
    f.clear();
    const s = await syncAsync(b, ['--now'], at(T0 + 2 * MIN), r);
    assert.deepStrictEqual(s.result?.servers?.map((x) => x.expired), [1], `${s.out} ${s.err}`);
    const listed = opsOf(b, r, at(T0 + 2 * MIN)).find((o) => o.id === claim.result.op);
    assert.deepStrictEqual([listed?.state, listed?.reason], ['expired', 'retention'], 'older than retention, younger than its lease');
    assert.deepStrictEqual(sentOps(f, 'task.claim'), []);

    assert.strictEqual((await rkAsync(b, ['outbox', 'retry', claim.result.op], tokenEnv(undefined, at(T0 + 2 * MIN)), { cwd: r })).code, 0);
    await syncAsync(b, ['--now'], at(T0 + 2 * MIN), r);
    assert.strictEqual(sentOps(f, 'task.claim').length, 1, 'the retried claim has a new age, and is sent once');
  } finally { await f.close(); }
});

test("R-SYNC-C4 a holder op after a sent claim carries the claim's epoch and token", async () => {
  const { b, f, r } = await box();
  try {
    f.opResult = (op) => {
      const x = ok(op);
      return op.op === 'task.claim' ? { ...x, result: { ...x.result, epoch: 3, token: 'tok-held-3', until: '2030-01-01T00:30:00.000Z' } } : x;
    };
    const claim = await writeAsync(b, ['tasks', 'claim', T], {}, r);
    assert.strictEqual(claim.result?.state, 'sent', claim.err);
    const done = await writeAsync(b, ['tasks', 'complete', T, 'done', ...PROOF], {}, r);
    assert.strictEqual(done.result?.state, 'sent', done.err);
    const [complete] = sentOps(f, 'task.complete');
    assert.deepStrictEqual([complete?.body?.epoch, complete?.body?.token], [3, 'tok-held-3'], `the held claim: ${JSON.stringify(complete)}`);
  } finally { await f.close(); }
});

test('R-ROUTE-C9 concurrent writers send each op in exactly one batch', async () => {
  const { b, f, r } = await box();
  try {
    f.delay = 150;
    const ws = await Promise.all(Array.from({ length: 10 }, (_, i) => writeAsync(b, ['post', 'c11', `m${i}`], {}, r)));
    for (const w of ws) assert.ok(w.code === 0 && ['sent', 'queued'].includes(w.result?.state), `${w.out} ${w.err}`);
    await syncAsync(b, ['--now'], {}, r);
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'every op was sent');
    const keys = f.batches().flat().map((o) => o.idempotencyKey);
    assert.strictEqual(keys.length, 10, `each key in exactly one batch: ${JSON.stringify(keys)}`);
    assert.strictEqual(new Set(keys).size, 10);
  } finally { await f.close(); }
});

test('R-ROUTE-C9 outbox retry releases a no_project hold (ruling 18)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b, { url: f.url });
    f.answer = unavailable;
    const w = await writeAsync(b, ['post', 'o', 'orphaned'], {}, r);
    assert.strictEqual(w.result?.state, 'queued', w.err);
    writeRouting(b, { servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/elsewhere'], server: 'example', board: 'team-web' }] });
    f.answer = null;
    f.clear();
    await syncAsync(b, ['--now'], {}, r);
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.state, o.reason]), [['queued', 'no_project']], 'held');
    assert.deepStrictEqual(sentOps(f, 'message.post'), [], 'a held op is never sent on its own');

    assert.strictEqual((await rkAsync(b, ['outbox', 'retry', w.result.op], tokenEnv(), { cwd: r })).code, 0);
    assert.notStrictEqual(outboxOps(b, {}, r)[0]?.reason, 'no_project', 'the retry released the hold');
    await syncAsync(b, ['--now'], {}, r);
    assert.deepStrictEqual(sentOps(f, 'message.post').map((o) => o.body?.text), ['orphaned'], 'and the next sync sends it');
    assert.deepStrictEqual(outboxOps(b, {}, r), []);
  } finally { await f.close(); }
});

test('R-ROUTE-C9 outbox retry releases a no_project hold that only the view shows (ruling 18)', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = routedRepo(b, { url: f.url });
    f.answer = unavailable;
    const w = await writeAsync(b, ['post', 'o', 'orphaned'], {}, r);
    assert.strictEqual(w.result?.state, 'queued', w.err);
    // The project moves away, and no send runs before the retry: the stored reason is still the 503's, and only brief
    // and outbox show the hold.
    writeRouting(b, { servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/elsewhere'], server: 'example', board: 'team-web' }] });
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.state, o.reason]), [['queued', 'no_project']], 'the view shows the hold');
    assert.strictEqual((await rkAsync(b, ['outbox', 'retry', w.result.op], tokenEnv(), { cwd: r })).code, 0);
    f.answer = null;
    f.clear();
    await syncAsync(b, ['--now'], {}, r);
    assert.deepStrictEqual(sentOps(f, 'message.post').map((o) => o.body?.text), ['orphaned'], 'the retry released it, so the next sync sends it');
    assert.deepStrictEqual(outboxOps(b, {}, r), []);
  } finally { await f.close(); }
});

test('R-ROUTE-C9 staggered writers send each op in exactly one batch', async () => {
  const { b, f, r } = await box();
  try {
    const first = await writeAsync(b, ['post', 'c11', 'stores meta'], {}, r);
    assert.strictEqual(first.result?.state, 'sent', first.err);
    f.clear();
    f.delay = 1000;
    const one = writeAsync(b, ['post', 'c11', 'one'], {}, r);
    await sleep(400);
    const two = writeAsync(b, ['post', 'c11', 'two'], {}, r); // while the batch of "one" is in flight
    const ws = await Promise.all([one, two]);
    for (const w of ws) assert.ok(w.code === 0 && ['sent', 'queued'].includes(w.result?.state), `${w.out} ${w.err}`);
    f.delay = 0;
    await syncAsync(b, ['--now'], {}, r);
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'both were sent');
    const sent = f.batches().flat().map((o) => o.body?.text);
    assert.deepStrictEqual([...sent].sort(), ['one', 'two'], `each op in exactly one batch: ${JSON.stringify(f.batches().map((x) => x.map((o) => o.body?.text)))}`);
  } finally { await f.close(); }
});
