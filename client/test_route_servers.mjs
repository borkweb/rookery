// test_route_servers.mjs — one outbox for each server: R-ROUTE-C9 (a server that is down delays no other server, and a
// removed project's queued write stays) and R-ROUTE-C10 (the configured name must equal the server's own name; renaming
// the entry keeps its outbox). Isolation is asserted on the request logs, never on time (F31, F37).
import assert from 'node:assert';
import test from 'node:test';
import { errorBody, HANG, startFake } from './fakeserver.mjs';
import { api, assertLocal, board, briefJson, mkRepo, newRook, outboxOps, resetBody, rk, serverOf, startServerNode, syncAsync, tokenEnv, write, writeAsync, writeRouting } from './testkit.mjs';

const SHORT = { WAYSTONE_NET_TIMEOUT_MS: '500' };

test('R-ROUTE-C9 one server down', async () => {
  const b = newRook();
  const a = await startFake({ name: 'a' });
  const other = await startFake({ name: 'b' });
  try {
    a.answer = () => HANG;
    a.metaAnswer = () => HANG;
    const config = (withA = true) => ({
      servers: { a: { url: a.url, token: 'env:WAYSTONE_TOKEN' }, b: { url: other.url, token: 'env:WAYSTONE_TOKEN' } },
      projects: [...(withA ? [{ remotes: ['git.example.test/org/a'], server: 'a', board: 'general' }] : []), { remotes: ['git.example.test/org/b'], server: 'b', board: 'general' }],
    });
    writeRouting(b, config());
    const ra = mkRepo(b, 'a', { origin: 'https://git.example.test/org/a.git' });
    const rb = mkRepo(b, 'b', { origin: 'https://git.example.test/org/b.git' });

    let w = await writeAsync(b, ['post', 'c9', 'for b'], SHORT, rb);
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'sent'], `the write for b is sent at once: ${w.err}`);
    assert.deepStrictEqual(a.log, [], "b's write sends nothing to a");

    w = await writeAsync(b, ['post', 'c9', 'for a'], SHORT, ra);
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], `the write for a waits: ${w.err}`);
    const queued = w.result.op;
    other.clear();
    await syncAsync(b, [], SHORT, ra);
    assert.deepStrictEqual(outboxOps(b, {}, ra).filter((o) => o.server === 'a').map((o) => [o.id, o.state]), [[queued, 'queued']], "a's op stays queued after one sync");
    assert.deepStrictEqual(other.batches(), [], 'the sync sends nothing new to b');

    // a returns: the queued write is sent.
    a.answer = null;
    a.metaAnswer = null;
    const s = await syncAsync(b, ['--now'], SHORT, ra);
    assert.strictEqual(s.code, 0, s.err);
    assert.deepStrictEqual(a.batches().flat().map((o) => o.body.text), ['for a'], 'a gets its write when it returns');
    assert.deepStrictEqual(outboxOps(b, {}, ra), [], 'both outboxes are empty');

    // a goes down again with a write queued, and its project is removed from the config.
    a.answer = () => HANG;
    a.metaAnswer = () => HANG;
    w = await writeAsync(b, ['post', 'c9', 'for a, then removed'], SHORT, ra);
    assert.strictEqual(w.result?.state, 'queued', w.err);
    writeRouting(b, config(false));
    const held = serverOf(briefJson(b, {}, ra), 'a');
    assert.deepStrictEqual(held?.ops.map((o) => [o.id, o.state, o.reason]), [[w.result.op, 'queued', 'no_project']], 'brief shows the queued write, held');
    assertLocal(await writeAsync(b, ['post', 'c9', 'after the removal'], SHORT, ra), 'the next write from that checkout');
    a.answer = null;
    a.metaAnswer = null;
    const sentBefore = a.batches().length;
    await syncAsync(b, ['--now'], SHORT, ra);
    assert.strictEqual(a.batches().length, sentBefore, 'a held write is never sent on its own');
    assert.deepStrictEqual(outboxOps(b, {}, ra).map((o) => [o.server, o.reason]), [['a', 'no_project']], 'it stays in the outbox');
  } finally { await a.close(); await other.close(); }
});

test("R-ROUTE-C9 a write for one server sends nothing to another server's outbox", async () => {
  const b = newRook();
  const a = await startFake({ name: 'a' });
  const other = await startFake({ name: 'b' });
  try {
    writeRouting(b, {
      servers: { a: { url: a.url, token: 'env:WAYSTONE_TOKEN' }, b: { url: other.url, token: 'env:WAYSTONE_TOKEN' } },
      projects: [{ remotes: ['git.example.test/org/a'], server: 'a', board: 'general' }, { remotes: ['git.example.test/org/b'], server: 'b', board: 'general' }],
    });
    const ra = mkRepo(b, 'a', { origin: 'https://git.example.test/org/a.git' });
    const rb = mkRepo(b, 'b', { origin: 'https://git.example.test/org/b.git' });
    // An op result of 503 keeps a's op queued and starts no transport back-off, so a's outbox could still be sent.
    a.opResult = () => ({ status: 503, error: errorBody('unavailable') });
    const wa = await writeAsync(b, ['post', 'c9', 'for a'], {}, ra);
    assert.deepStrictEqual([wa.code, wa.result?.state], [0, 'queued'], wa.err);
    a.clear();
    const wb = await writeAsync(b, ['post', 'c9', 'for b'], {}, rb);
    assert.strictEqual(wb.result?.state, 'sent', wb.err);
    assert.deepStrictEqual(a.log, [], "b's write sends nothing to a, though a has a queued op");
    assert.deepStrictEqual(outboxOps(b, {}, ra).map((o) => [o.server, o.state]), [['a', 'queued']]);
  } finally { await a.close(); await other.close(); }
});

// T-NIT-4: sync asks every server at the same time. Ordering only, never time: when each request arrives, no request to
// either server has ended yet. A sync that runs the servers one after another asks the second only after the first one's
// request has timed out and closed.
test('R-ROUTE-C9 sync asks two hanging servers before either time-out ends', async () => {
  const b = newRook();
  const a = await startFake({ name: 'a' });
  const other = await startFake({ name: 'b' });
  try {
    writeRouting(b, {
      servers: { a: { url: a.url, token: 'env:WAYSTONE_TOKEN' }, b: { url: other.url, token: 'env:WAYSTONE_TOKEN' } },
      projects: [{ remotes: ['git.example.test/org/a'], server: 'a', board: 'general' }, { remotes: ['git.example.test/org/b'], server: 'b', board: 'general' }],
    });
    const ra = mkRepo(b, 'a', { origin: 'https://git.example.test/org/a.git' });
    const rb = mkRepo(b, 'b', { origin: 'https://git.example.test/org/b.git' });
    const HOLD = { WAYSTONE_NET_TIMEOUT_MS: '1000' };
    for (const f of [a, other]) { f.answer = () => HANG; f.metaAnswer = () => HANG; }
    for (const [r, text] of [[ra, 'for a'], [rb, 'for b']]) {
      const w = await writeAsync(b, ['post', 'c9', text], HOLD, r);
      assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], `each server has a queued write: ${w.err}`);
    }
    const arrivals = [];
    for (const [f, name] of [[a, 'a'], [other, 'b']]) {
      f.clear();
      f.answer = () => { arrivals.push({ name, ended: [...a.log, ...other.log].filter((e) => e.closed).length }); return HANG; };
      f.metaAnswer = f.answer;
    }
    await syncAsync(b, ['--now'], HOLD, ra);
    assert.deepStrictEqual(arrivals.map((x) => x.name).sort(), ['a', 'b'], `each server gets one request: ${JSON.stringify(arrivals)}`);
    assert.deepStrictEqual(arrivals.map((x) => x.ended), [0, 0], `both requests arrived before either ended: ${JSON.stringify(arrivals)}`);
  } finally { await a.close(); await other.close(); }
});

test('R-ROUTE-C10 a URL change checks the name again', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  const g = await startFake({ name: 'other' });
  try {
    const project = (url) => ({ servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/web'], server: 'example', board: 'team-web' }] });
    writeRouting(b, project(f.url));
    const r = mkRepo(b, 'web', { origin: 'https://git.example.test/org/web.git' });
    const first = await writeAsync(b, ['post', 'c10', 'to example'], {}, r);
    assert.strictEqual(first.result?.state, 'sent', first.err);
    writeRouting(b, project(g.url));
    const w = await writeAsync(b, ['post', 'c10', 'after the URL changed'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'name_mismatch'], `${w.out} ${w.err}`);
    assert.deepStrictEqual(g.batches(), [], 'no batch to the server at the new URL');
    const m = serverOf(briefJson(b, {}, r), 'example')?.marks.find((x) => x.kind === 'name_mismatch');
    assert.deepStrictEqual(m, { kind: 'name_mismatch', configName: 'example', serverName: 'other' });
  } finally { await f.close(); await g.close(); }
});

test('R-ROUTE-C10 rename keeps the outbox', async () => {
  const b = newRook();
  const s = await startServerNode(b, { reset: resetBody({ serverName: 'acme.example', boards: [board('team-web')] }) });
  try {
    const project = (name) => ({ servers: { [name]: { url: s.url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/web'], server: name, board: 'team-web' }] });
    writeRouting(b, project('acme'));
    const r = mkRepo(b, 'web', { origin: 'https://git.example.test/org/web.git' });
    const w = write(b, ['post', 'c10', 'to acme'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'name_mismatch'], w.err);
    const id = w.result.ref?.split(':').pop();
    const marks = serverOf(briefJson(b, {}, r), 'acme')?.marks ?? [];
    assert.deepStrictEqual(marks.filter((m) => m.kind === 'name_mismatch'), [{ kind: 'name_mismatch', configName: 'acme', serverName: 'acme.example' }], 'brief shows both names');
    assert.strictEqual((await api(s.url, 'GET', `/boards/team-web/messages/${id}`)).status, 404, 'nothing was sent');

    writeRouting(b, project('acme.example'));
    const sync = rk(b, ['sync', '--now', '--json'], tokenEnv(), { cwd: r });
    assert.strictEqual(sync.code, 0, sync.err);
    assert.deepStrictEqual(JSON.parse(sync.out).servers.map((x) => [x.name, x.sent, x.error]), [['acme.example', 1, null]], 'the renamed entry sends the queued post');
    assert.strictEqual((await api(s.url, 'GET', `/boards/team-web/messages/${id}`)).status, 200, 'the post is on the server');
    const after = serverOf(briefJson(b, {}, r), 'acme.example');
    assert.ok(after?.marks.some((m) => m.kind === 'renamed' && m.from === 'acme'), `brief says the store was renamed: ${JSON.stringify(after?.marks)}`);
    assert.ok(!after.marks.some((m) => m.kind === 'name_mismatch'), 'the mismatch is gone');
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'the outbox is empty');
  } finally { await s.stop(); }

  // A server that reports the name `local`: its writes stay queued.
  const b2 = newRook();
  const f = await startFake({ name: 'local' });
  try {
    writeRouting(b2, { servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/web'], server: 'example', board: 'team-web' }] });
    const r = mkRepo(b2, 'web', { origin: 'https://git.example.test/org/web.git' });
    const w = await writeAsync(b2, ['post', 'c10', 'to a server named local'], {}, r);
    assert.deepStrictEqual([w.result?.state, w.result?.reason], ['queued', 'name_mismatch'], w.err);
    await syncAsync(b2, ['--now'], {}, r);
    assert.deepStrictEqual(f.batches(), [], 'nothing is sent to a server that reports local');
  } finally { await f.close(); }
});
