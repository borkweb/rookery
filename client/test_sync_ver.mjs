// test_sync_ver.mjs — the client's side of versioning, against the fake server (test ruling 4): R-VER-C1 to R-VER-C5 and
// R-VER-C7 to R-VER-C10, and R-AUTH-6 (the agent of each batch op). Time is WAYSTONE_NOW, with WAYSTONE_JITTER=0, and every
// assertion about what was sent reads the fake server's log. The CLI runs with rkAsync, because the fake server answers
// from this process.
import assert from 'node:assert';
import test from 'node:test';
import { errorBody, HANG, refusal, startFake } from './fakeserver.mjs';
import { briefJson, mkRepo, newRook, outboxOps, rk, routedRepo, serverOf, syncAsync, tokenEnv, writeAsync, writeRouting } from './testkit.mjs';

const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const MIN = 60_000;
const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString(), WAYSTONE_JITTER: '0' });
const CARD = ['--status', 'in-progress', '--asked', 'a', '--did', 'd'];
const marksOf = (b, r, extra = {}) => serverOf(briefJson(b, extra, r), 'example')?.marks ?? [];
const markOf = (b, r, kind, extra) => marksOf(b, r, extra).find((m) => m.kind === kind);
const warningsOf = (b, r, extra = {}) => briefJson(b, extra, r).warnings ?? [];
const isMeta = (e) => e.method === 'GET' && e.path.split('?')[0] === '/meta';

// A server that has moved past the client: every request but meta gets the refusal, and from the first refusal on its
// meta says the same range, so no later check clears the mark by accident.
function refuse(f, { upgrade = 'client', minimum = '0.5.0', current = '0.6.0' } = {}) {
  f.answer = () => {
    f.meta.contract = { minimum, current };
    return refusal({ upgrade, minimum, current });
  };
}

async function box(opts = {}) {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  const r = routedRepo(b, { url: f.url, ...opts });
  return { b, f, r };
}

test('R-VER-C1 a version refusal keeps every write for that server in its outbox, in order', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  const g = await startFake({ name: 'group' });
  try {
    const r = routedRepo(b, { url: f.url, servers: { group: { url: g.url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/other'], server: 'group', board: 'team-web' }] });
    // The second server has a queued op, held by an op result of 503 with no transport back-off.
    const other = mkRepo(b, 'other', { origin: 'https://git.example.test/org/other.git' });
    g.opResult = () => ({ status: 503, error: errorBody('unavailable') });
    const wg = await writeAsync(b, ['post', 'c1', 'for group'], {}, other);
    assert.strictEqual(wg.result?.state, 'queued', wg.err);
    g.clear();
    refuse(f);
    const ws = [];
    for (const text of ['one', 'two', 'three']) ws.push(await writeAsync(b, ['post', 'c1', text], {}, r));
    for (const w of ws) assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'upgrade_required'], `${w.out} ${w.err}`);
    assert.deepStrictEqual(outboxOps(b, {}, r).filter((o) => o.server === 'example').map((o) => [o.id, o.server, o.state, o.reason]), ws.map((w) => [w.result.op, 'example', 'queued', 'upgrade_required']), 'the three writes, in order');
    for (const w of ws) {
      const id = w.result.ref.split(':').pop();
      assert.notStrictEqual(rk(b, ['read', id], tokenEnv(), { cwd: r }).code, 0, `${id} is not in the local board`);
    }
    assert.strictEqual(f.batches().length, 1, 'the first write was refused, and the next two were not sent');
    assert.deepStrictEqual(g.log, [], 'no request went to the second server');
  } finally { await f.close(); await g.close(); }
});

test('R-VER-C2 the refusal marks the server with its range and side', async () => {
  const { b, f, r } = await box();
  try {
    refuse(f);
    await writeAsync(b, ['post', 'c2', 'refused'], {}, r);
    const m = markOf(b, r, 'upgrade_required');
    assert.ok(m, `brief has the mark: ${JSON.stringify(marksOf(b, r))}`);
    assert.deepStrictEqual([m.range, m.upgrade, m.hint], [{ min: '0.5.0', current: '0.6.0' }, 'client', 'update the waystone client']);
  } finally { await f.close(); }
});

test('R-VER-C3 brief and inbox show the mark with its range, side and hint', async () => {
  for (const [upgrade, minimum, current, hint] of [['client', '0.5.0', '0.6.0', 'update the waystone client'], ['server', '0.2.0', '0.2.0', "the server's operator must update it"]]) {
    const { b, f, r } = await box();
    try {
      refuse(f, { upgrade, minimum, current });
      await writeAsync(b, ['post', 'c3', 'refused'], {}, r);
      const m = markOf(b, r, 'upgrade_required');
      assert.deepStrictEqual([m?.upgrade, m?.range], [upgrade, { min: minimum, current }], `${upgrade}: the mark`);
      const lines = warningsOf(b, r).filter((l) => l.includes('example') && l.includes(hint));
      assert.strictEqual(lines.length, 1, `${upgrade}: one warning names the server and the hint: ${JSON.stringify(warningsOf(b, r))}`);
      assert.ok(lines[0].includes(minimum) && lines[0].includes(current), `${upgrade}: the warning names min and current: ${lines[0]}`);
      const inbox = rk(b, ['inbox'], tokenEnv(), { cwd: r });
      assert.strictEqual(inbox.code, 0, inbox.err);
      const mine = inbox.out.split('\n').filter((l) => l.startsWith('example: '));
      assert.strictEqual(mine.length, 1, `${upgrade}: inbox prints one line for the server: ${JSON.stringify(inbox.out)}`);
      assert.ok(mine[0].includes(hint), `${upgrade}: the inbox line has the hint: ${mine[0]}`);
      const ij = rk(b, ['inbox', '--json'], tokenEnv(), { cwd: r });
      assert.ok(JSON.parse(ij.out).servers?.some((s) => s.name === 'example' && s.marks.some((x) => x.kind === 'upgrade_required')), `${upgrade}: inbox --json has servers`);
    } finally { await f.close(); }
  }
});

test('R-VER-C4 back-off schedule', async () => {
  const { b, f, r } = await box();
  try {
    refuse(f);
    let now = T0;
    const w = await writeAsync(b, ['post', 'c13', 'refused'], at(now), r);
    assert.strictEqual(w.result?.reason, 'upgrade_required', w.err);
    f.clear();
    const deltas = [];
    let m = markOf(b, r, 'upgrade_required', at(now));
    for (let i = 0; i < 11; i++) {
      assert.ok(m?.nextCheckAt, `step ${i}: the mark has nextCheckAt`);
      const next = Date.parse(m.nextCheckAt);
      deltas.push((next - now) / MIN);
      const before = f.log.length;
      await syncAsync(b, [], at(next - 1000), r);
      assert.strictEqual(f.log.length, before, `step ${i}: no request a second before the check is due`);
      await writeAsync(b, ['post', 'c13', `while marked ${i}`], at(next - 1000), r);
      assert.strictEqual(f.log.length, before, `step ${i}: a routed write sends nothing before the check is due`);
      now = next;
      await syncAsync(b, [], at(now), r);
      assert.strictEqual(f.log.length, before + 1, `step ${i}: one request when the check is due`);
      m = markOf(b, r, 'upgrade_required', at(now));
    }
    assert.deepStrictEqual(deltas, [1, 2, 4, 8, 16, 32, 60, 60, 60, 60, 60], 'minutes between checks');
    assert.ok(f.log.every(isMeta), `only GET /meta after the refusal: ${JSON.stringify(f.log.map((e) => `${e.method} ${e.path}`))}`);
  } finally { await f.close(); }
});

test('R-VER-C4 a due check of a marked server that is down makes one meta request, then the back-off holds', async () => {
  const { b, f, r } = await box();
  try {
    refuse(f);
    const w = await writeAsync(b, ['post', 'n1', 'refused'], at(T0), r);
    assert.strictEqual(w.result?.reason, 'upgrade_required', w.err);
    f.metaAnswer = () => HANG;
    f.clear();
    const down = (ms) => ({ ...at(ms), WAYSTONE_NET_TIMEOUT_MS: '500' });
    const first = await writeAsync(b, ['post', 'n1', 'check due'], down(T0 + 2 * MIN), r);
    assert.deepStrictEqual([first.code, first.result?.state], [0, 'queued'], first.err);
    assert.strictEqual(f.log.length, 1, 'the due check sends one GET /meta');
    assert.ok(f.log.every(isMeta));
    const second = await writeAsync(b, ['post', 'n1', 'inside the back-off'], down(T0 + 2 * MIN + 1000), r);
    assert.strictEqual(second.result?.state, 'queued', second.err);
    await syncAsync(b, [], down(T0 + 2 * MIN + 2000), r);
    assert.strictEqual(f.log.length, 1, 'a write and a plain sync inside the transport back-off make no request');
  } finally { await f.close(); }
});

test('R-VER-C4 a due check runs inside a transport back-off', async () => {
  const { b, f, r } = await box();
  try {
    refuse(f);
    await writeAsync(b, ['post', 'f08', 'refused'], at(T0), r); // upgrade_required, next check at T0 + 1 min
    // Two failed name checks, after a change of the URL's form, start a transport back-off that lasts past T0 + 1 min.
    f.metaAnswer = () => HANG;
    const down = (ms) => ({ ...at(ms), WAYSTONE_NET_TIMEOUT_MS: '500' });
    writeRouting(b, { servers: { example: { url: f.url.replace(/\/$/, ''), token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/web'], server: 'example', board: 'team-web' }] });
    await writeAsync(b, ['post', 'f08', 'name check 1'], down(T0 + 10_000), r); // back-off until T0 + 40 s
    await writeAsync(b, ['post', 'f08', 'name check 2'], down(T0 + 41_000), r); // back-off until T0 + 101 s
    f.metaAnswer = null;
    f.clear();
    await writeAsync(b, ['post', 'f08', 'mark due'], down(T0 + 61_000), r);
    assert.strictEqual(f.log.filter(isMeta).length, 1, 'the due R-VER-C4 check runs, though the transport back-off lasts until T0 + 101 s');
    assert.deepStrictEqual(f.batches(), [], 'and nothing else goes');
  } finally { await f.close(); }
});

test('R-VER-C5 an accepted range clears the mark and replays the outbox in order with the original keys', async () => {
  const { b, f, r } = await box();
  try {
    refuse(f);
    for (const text of ['one', 'two', 'three']) await writeAsync(b, ['post', 'c5', text], {}, r);
    const queued = outboxOps(b, {}, r);
    assert.strictEqual(queued.length, 3);
    f.answer = null;
    f.meta.contract = { minimum: '0.2.0', current: '0.3.0' };
    f.clear();
    const s = await syncAsync(b, ['--now'], {}, r);
    assert.strictEqual(s.code, 0, s.err);
    const sent = f.batches().flat();
    assert.deepStrictEqual(sent.map((o) => o.idempotencyKey), queued.map((o) => o.key), 'the original keys, in the original order');
    assert.deepStrictEqual(sent.map((o) => o.body?.text), ['one', 'two', 'three']);
    assert.deepStrictEqual(s.result?.servers?.map((x) => [x.name, x.sent]), [['example', 3]]);
    assert.strictEqual(markOf(b, r, 'upgrade_required'), undefined, 'the mark is cleared');
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'the outbox is empty');
  } finally { await f.close(); }
});

test('R-VER-C7 Deprecation and Sunset: the write works, and brief warns with the date', async () => {
  const { b, f, r } = await box();
  try {
    f.headers.Deprecation = '@1796083200';
    f.headers.Sunset = 'Mon, 01 Mar 2027 00:00:00 GMT';
    let w = await writeAsync(b, ['post', 'c7', 'deprecated'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'sent'], w.err);
    const lines = () => warningsOf(b, r).filter((l) => l.includes('example') && l.includes('2027-03-01'));
    assert.strictEqual(lines().length, 1, `one warning names the server and the date: ${JSON.stringify(warningsOf(b, r))}`);
    assert.ok(String(markOf(b, r, 'deprecation')?.sunset).includes('2027-03-01'), 'the deprecation mark has the sunset');
    w = await writeAsync(b, ['post', 'c7', 'still works'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state], [0, 'sent'], `a deprecation mark does not block: ${w.err}`);
    delete f.headers.Deprecation;
    delete f.headers.Sunset;
    w = await writeAsync(b, ['post', 'c7', 'not deprecated'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', w.err);
    assert.deepStrictEqual(lines(), [], 'the warning clears on an answer without Deprecation');
  } finally { await f.close(); }
});

test('R-VER-C8 an op whose capability the server does not list stays queued and is not sent', async () => {
  let { b, f, r } = await box();
  try {
    f.meta.capabilities = f.meta.capabilities.filter((c) => c !== 'batch');
    const w = await writeAsync(b, ['post', 'c8', 'no batch'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'capability_missing:batch'], w.err);
    assert.deepStrictEqual(f.batches(), [], 'no batch to a server without batch');
  } finally { await f.close(); }

  ({ b, f, r } = await box());
  try {
    f.meta.capabilities = f.meta.capabilities.filter((c) => c !== 'checkout');
    const claim = await writeAsync(b, ['tasks', 'claim', 'example:team-web:msg_0000000000aa', '--lease', '25h'], {}, r);
    assert.deepStrictEqual([claim.code, claim.result?.state, claim.result?.reason], [0, 'queued', 'capability_missing:checkout'], claim.err);
    const post = await writeAsync(b, ['post', 'c8', 'independent'], {}, r);
    assert.strictEqual(post.result?.state, 'sent', `an independent write is sent: ${post.err}`);
    assert.ok(!f.batches().flat().some((o) => o.op === 'task.claim'), 'the claim over maxLeaseMs was never sent');
    assert.ok(outboxOps(b, {}, r).some((o) => o.op === 'task.claim' && o.reason === 'capability_missing:checkout'), 'the outbox shows why');
  } finally { await f.close(); }
});

test('R-VER-C9 a response without Waystone-Contract-Supported is a transport error, not a refusal', async () => {
  const cases = [
    ['a bare 502', () => ({ status: 502, body: '<html>Bad Gateway</html>', supported: false })],
    ['a refusal body without the header', () => ({ ...refusal({ upgrade: 'client' }), supported: false })],
  ];
  for (const [what, answer] of cases) {
    const { b, f, r } = await box();
    try {
      f.answer = answer;
      const w = await writeAsync(b, ['post', 'c9', what], {}, r);
      assert.deepStrictEqual([w.code, w.result?.state], [0, 'queued'], `${what}: ${w.err}`);
      assert.ok(['unreachable', 'backoff'].includes(w.result.reason), `${what}: a transport reason, not ${w.result.reason}`);
      assert.deepStrictEqual(marksOf(b, r).filter((m) => m.kind === 'upgrade_required' || m.kind === 'header_stripped'), [], `${what}: no version mark`);
      f.answer = null;
      f.clear();
      const s = await syncAsync(b, ['--now'], {}, r);
      assert.deepStrictEqual(s.result?.servers?.map((x) => [x.name, x.sent]), [['example', 1]], `${what}: the retry sends it: ${s.out} ${s.err}`);
      assert.deepStrictEqual(outboxOps(b, {}, r), [], `${what}: the outbox is empty`);
    } finally { await f.close(); }
  }
});

test("R-VER-C10 the last meta result decides header_stripped, not the refusal body's range (ruling 16)", async () => {
  const { b, f, r } = await box();
  try {
    f.answer = () => refusal({ upgrade: 'client', minimum: '0.5.0', current: '0.6.0', clientVersion: null });
    const w = await writeAsync(b, ['post', 'c10', 'meta accepts, the body does not'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'header_stripped'], `${w.out} ${w.err}`);
    assert.deepStrictEqual(marksOf(b, r).map((m) => m.kind).filter((k) => k === 'header_stripped' || k === 'upgrade_required'), ['header_stripped']);
  } finally { await f.close(); }
});

test('R-VER-C10 a stripped header keeps the mark and sends one probe for each back-off step', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = () => refusal({ upgrade: 'client', minimum: '0.2.0', current: '0.3.0', clientVersion: null });
    let now = T0;
    for (const text of ['first', 'second']) {
      const w = await writeAsync(b, ['post', 'c10', text], at(now), r);
      assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'header_stripped'], `${text}: ${w.out} ${w.err}`);
    }
    const keys = outboxOps(b, {}, r).map((o) => o.key);
    f.clear();
    const deltas = [];
    let m = markOf(b, r, 'header_stripped', at(now));
    for (let i = 0; i < 11; i++) {
      assert.ok(m?.nextCheckAt, `step ${i}: the mark stays, with nextCheckAt`);
      const next = Date.parse(m.nextCheckAt);
      deltas.push((next - now) / MIN);
      const before = f.batches().length;
      await syncAsync(b, [], at(next - 1000), r);
      now = next;
      await syncAsync(b, [], at(now), r);
      await syncAsync(b, [], at(now), r);
      const probes = f.batches().slice(before);
      assert.ok(probes.length <= 1, `step ${i}: at most one probe: ${probes.length}`);
      for (const p of probes) assert.deepStrictEqual(p.map((o) => o.idempotencyKey), [keys[0]], `step ${i}: the probe is the first queued op`);
      m = markOf(b, r, 'header_stripped', at(now));
    }
    assert.deepStrictEqual(deltas, [1, 2, 4, 8, 16, 32, 60, 60, 60, 60, 60], 'the R-VER-C4 back-off');
    assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.key, o.state]), keys.map((k) => [k, 'queued']), 'both writes stay queued');
    assert.ok(warningsOf(b, r).some((l) => l.includes('example') && /header/i.test(l)), `brief names the stripped header: ${JSON.stringify(warningsOf(b, r))}`);
  } finally { await f.close(); }
});

// The config moves `example` to another server with the same name, so the next write runs a name check (R-ROUTE-C10)
// before the mark's step is due.
const moveTo = (b, url) => writeRouting(b, { servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: ['git.example.test/org/web'], server: 'example', board: 'team-web' }] });

test('R-VER-C10 a name check run before the step is due sends no probe, and the step stays (C-NIT-2)', async () => {
  const { b, f, r } = await box();
  const g = await startFake({ name: 'example' });
  try {
    f.answer = () => refusal({ upgrade: 'client', minimum: '0.2.0', current: '0.3.0', clientVersion: null });
    const w = await writeAsync(b, ['post', 'c10', 'stripped'], at(T0), r);
    assert.deepStrictEqual([w.result?.state, w.result?.reason], ['queued', 'header_stripped'], `${w.out} ${w.err}`);
    const mark = markOf(b, r, 'header_stripped', at(T0));
    assert.ok(Date.parse(mark?.nextCheckAt) > T0 + 1000, JSON.stringify(mark));
    moveTo(b, g.url);
    const again = await writeAsync(b, ['post', 'c10', 'after the move'], at(T0 + 1000), r);
    assert.deepStrictEqual([again.result?.state, again.result?.reason], ['queued', 'header_stripped'], `${again.out} ${again.err}`);
    assert.ok(g.log.some(isMeta), 'the name check asked the new server for meta');
    assert.deepStrictEqual(g.nonMeta(), [], 'no probe before the step is due');
    assert.deepStrictEqual(markOf(b, r, 'header_stripped', at(T0 + 1000)), mark, 'the mark keeps its step and next check');
  } finally { await f.close(); await g.close(); }
});

test('R-VER-C4 a name check run before the step is due keeps the upgrade schedule', async () => {
  const { b, f, r } = await box();
  const g = await startFake({ name: 'example' });
  try {
    refuse(f);
    const w = await writeAsync(b, ['post', 'c4', 'refused'], at(T0), r);
    assert.strictEqual(w.result?.reason, 'upgrade_required', `${w.out} ${w.err}`);
    const mark = markOf(b, r, 'upgrade_required', at(T0));
    assert.ok(Date.parse(mark?.nextCheckAt) > T0 + 1000, JSON.stringify(mark));
    g.meta.contract = { minimum: '0.5.0', current: '0.6.0' };
    moveTo(b, g.url);
    const again = await writeAsync(b, ['post', 'c4', 'after the move'], at(T0 + 1000), r);
    assert.deepStrictEqual([again.result?.state, again.result?.reason], ['queued', 'upgrade_required'], `${again.out} ${again.err}`);
    assert.ok(g.log.some(isMeta), 'the name check asked the new server for meta');
    assert.deepStrictEqual(g.nonMeta(), [], 'nothing is sent to a server that still refuses');
    assert.deepStrictEqual(markOf(b, r, 'upgrade_required', at(T0 + 1000)), mark, 'the early check does not step the mark');
  } finally { await f.close(); await g.close(); }
});

test('R-AUTH-6 op agent', async () => {
  const { b, f, r } = await box();
  try {
    const writes = [
      [['post', 'c7', 'as user', '--as', 'user'], undefined],
      [['post', 'c7', 'as claude', '--as', 'claude:1a2b3c4d'], 'claude:1a2b3c4d'],
      [['card', 'c7', ...CARD, '--source', 'tracker', '--source-ref', 'T-1'], 'source:tracker'],
    ];
    for (const [args, agent] of writes) {
      f.clear();
      const w = await writeAsync(b, args, {}, r);
      assert.strictEqual(w.result?.state, 'sent', `${args.join(' ')}: ${w.out} ${w.err}`);
      const ops = f.batches().flat();
      assert.strictEqual(ops.length, 1, `${args.join(' ')}: one op`);
      assert.strictEqual(ops[0].agent, agent, `${args.join(' ')}: ops[0].agent`);
      if (agent === undefined) assert.ok(!('agent' in ops[0]), 'the field is absent for user');
      assert.ok(f.log.every((e) => !('waystone-agent' in e.headers)), `${args.join(' ')}: no request carries Waystone-Agent`);
    }
  } finally { await f.close(); }
});
