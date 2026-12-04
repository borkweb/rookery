// bounds_shared.mjs — the size and time of shared tasks at their bound (DEFAULT D-112; see the README, "Shared tasks
// (B7)"). The worst task holds 100 failed results in one round, the cap of R-SHARE-5, each by a 129-character actor
// with a 16-digit epoch and a reason of 1,000 U+0001 code points, which JSON escapes as 6,000 bytes. It measures the
// bytes and the time of every body that carries such task views: one view, its thread read and the snapshot page that
// holds it, which carry the reasons (R-SHARE-3); the task list of maxPageSize such tasks, paged at 4 MiB (R-BOUND-1),
// and waystone_brief over them; GET /refs with MAX_REFS of them (R-BOUND-4); a thread read whose root links to MAX_LINKS
// of them, paged at 4 MiB (R-BOUND-3), and its link list, paged the same way (R-BOUND-5); and a /batch of maxBatchOps joins, which carry the results without their
// reasons. It also times 100 joins in a row on one task.
// As in bounds_tasks.mjs, no assertion is a fixed number of milliseconds, except a hang guard; each timed case is set
// against a baseline at a tenth of the size, within the growth it expects, and a GET /meta sent beside it must answer.
// The seeding runs in this process; the timed requests go over HTTP to a server in its own process. npm run
// test:bounds runs this file alone; it is not in the parallel test:server glob.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { MAX_REFS } from './lib/api/links.mjs';
import { MAX_LINKS } from './lib/links.mjs';
import { PAGE_BYTES } from './lib/pages.mjs';
import { client, CONTROL, mcpClient, scratchDir, sleep, spawnServer, start, testModeConfig } from './testkit.mjs';

const HANG_MS = 15000; // a hang guard only
const FLOOR_MS = 10;
const PAGE = 500; // maxPageSize, the default
const OPS = 100; // maxBatchOps, the default
const LINKS = MAX_LINKS; // links from one root to worst tasks
const T0 = Date.parse('2030-01-01T00:00:00.000Z');
// The bound of DEFAULT D-112, written here rather than imported, so that a server without it fails this file.
const CAP = 100;
const SHARED_REASON_MAX = 1000;
const AGENT = 'x'.repeat(64);
const ACTOR = `${'p'.repeat(64)}/${AGENT}`; // 129 characters
const REASON = '\u0001'.repeat(SHARED_REASON_MAX);

let dir;
let srv;
let m;
const ids = { worst: [], more: [], open: [], one: null, root: null, small: null };

// Gives each task of `list` CAP - 1 failed results of the worst size, in one statement.
function fill(st, list) {
  for (const id of list) {
    st.run(
      `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
       INSERT INTO results (task, round, by_actor, epoch, at, outcome, result, reason) SELECT ?, 0, ?, 1000000000000000 + i, ?, 'failed', NULL, ? FROM c`,
      CAP - 1, id, ACTOR, T0, REASON,
    );
    st.run('UPDATE tasks SET epoch = 1000000000000000 + ? WHERE id = ?', CAP - 1, id);
  }
}

before(async () => {
  dir = scratchDir();
  const s = await start(testModeConfig(dir.dir));
  try {
    assert.equal((await s.reset()).status, 200);
    const create = async (channel, labels) => (await s.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel, text: 'worst', participation: 'shared', completion: 'owner', labels } })).body.message.id;
    for (let i = 0; i < PAGE; i++) ids.worst.push(await create('worst/t', { repo: 'w' }));
    for (let i = PAGE; i < LINKS; i++) ids.more.push(await create('worst/u', { repo: 'u' }));
    for (let i = 0; i < OPS + OPS / 10; i++) ids.open.push(await create('worst/open'));
    ids.small = await create('worst/small');
    const st = s.app.store;
    st.write(() => fill(st, [...ids.worst, ...ids.more, ...ids.open]));
    // The 100th result of each worst task goes through the server: a join and a fail, which leave it claimed at the cap.
    for (const id of [...ids.worst, ...ids.more]) {
      const j = await s.req('POST', `/boards/alpha/tasks/${id}/join`, { person: 'bob', agent: AGENT, body: {} });
      assert.equal(j.status, 200, JSON.stringify(j.body).slice(0, 200));
      const f = await s.req('POST', `/boards/alpha/tasks/${id}/fail`, { person: 'bob', agent: AGENT, body: { reason: REASON } });
      assert.deepEqual([f.status, f.body.task.state, f.body.task.results.length], [200, 'claimed', CAP], JSON.stringify(f.body).slice(0, 200));
    }
    ids.one = ids.worst[0];
    ids.root = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'worst/links', text: 'links' } })).body.message.id;
    for (const id of [...ids.worst, ...ids.more].slice(0, LINKS)) assert.equal((await s.req('POST', `/boards/alpha/messages/${ids.root}/links`, { person: 'alice', body: { to: id } })).status, 201);
    ids.tenth = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'worst/links10', text: 'links' } })).body.message.id;
    for (const id of ids.worst.slice(0, LINKS / 10)) assert.equal((await s.req('POST', `/boards/alpha/messages/${ids.tenth}/links`, { person: 'alice', body: { to: id } })).status, 201);
  } finally {
    await s.close();
  }
  srv = await spawnServer(testModeConfig(dir.dir), join(dir.dir, 'bounds.json'));
  srv.req = client(srv.url);
  m = mcpClient(srv);
  assert.equal((await srv.req('PUT', '/test/clock', { token: CONTROL, body: { now: new Date(T0).toISOString() } })).status, 200);
});

after(async () => {
  if (srv) {
    const gone = new Promise((r) => { if (srv.child.exitCode !== null) r(); else srv.child.once('exit', r); });
    srv.child.kill('SIGTERM');
    const timer = setTimeout(() => srv.child.kill('SIGKILL'), 3000);
    await gone;
    clearTimeout(timer);
  }
  dir.cleanup();
});

const mb = (n) => `${(n / 1048576).toFixed(1)} MiB`;

// Sends the request, then a GET /meta 20 ms later; both must answer, the request within the hang guard. Prints the
// time and the body's bytes.
async function beside(send, what) {
  const t = Date.now();
  const main = send().then((r) => ({ ...r, ms: Date.now() - t }));
  await sleep(20);
  const meta = await srv.req('GET', '/meta', { version: null, signal: AbortSignal.timeout(30000) });
  const r = await main;
  const bytes = Buffer.byteLength(r.text);
  process.stdout.write(`${what}: ${r.status}, ${bytes} bytes (${mb(bytes)}) in ${r.ms} ms\n`);
  assert.equal(meta.status, 200, `GET /meta beside ${what}`);
  assert.ok(r.ms < HANG_MS, `${what} took ${r.ms} ms, past the hang guard`);
  return { ...r, bytes };
}

// Every page of a paged read, from `path`: the first beside a GET /meta, the rest after it. `next(path, body)` gives the
// path of the page that follows, or null. Returns {pages, bodies, bytes (the largest page), ms (all pages), status}.
async function paged(path, next, what) {
  const first = await beside(() => srv.req('GET', path, { person: 'alice' }), `${what}, page 1`);
  const out = { pages: 1, bodies: [first.body], bytes: first.bytes, ms: first.ms, status: first.status };
  for (let p = next(path, first.body); p; p = next(path, out.bodies.at(-1))) {
    const t = Date.now();
    const r = await srv.req('GET', p, { person: 'alice' });
    out.ms += Date.now() - t;
    assert.equal(r.status, 200, r.text.slice(0, 200));
    out.pages++;
    out.bodies.push(r.body);
    out.bytes = Math.max(out.bytes, Buffer.byteLength(r.text));
  }
  process.stdout.write(`${what}: ${out.pages} pages, the largest ${out.bytes} bytes (${mb(out.bytes)}), ${out.ms} ms in all\n`);
  assert.ok(out.bytes <= PAGE_BYTES, `${what}: a page of ${out.bytes} bytes`);
  return out;
}

// The case against its baseline at a tenth of the size: linear growth, within k times.
function linear(what, big, base, k = 20) {
  const ms = Math.max(base.ms, FLOOR_MS);
  process.stdout.write(`${what}: ${big.ms} ms against ${base.ms} ms at a tenth (${(big.ms / ms).toFixed(1)}x; at most ${k}x)\n`);
  assert.ok(big.ms <= k * ms, `${what}: ${big.ms} ms is more than ${k} times ${base.ms} ms`);
}

describe('shared tasks at their bound (B7)', () => {
  test('S32: one worst task: its view, its thread read and the snapshot page that holds it; the page stays within 4 MiB with more than one message', async () => {
    const r = await beside(() => srv.req('GET', `/boards/alpha/messages/${ids.one}`, { person: 'alice' }), 'the thread read of one worst task');
    assert.equal(r.body.task.results.length, CAP);
    const view = Buffer.byteLength(JSON.stringify(r.body.task));
    process.stdout.write(`one worst task view: ${view} bytes\n`);
    assert.ok(view > CAP * 6 * SHARED_REASON_MAX, 'the thread read carries the reasons, escaped at 6 bytes each');
    const page = await beside(() => srv.req('GET', '/boards/alpha/snapshot?limit=500', { person: 'alice' }), 'the first snapshot page');
    assert.ok(page.bytes <= PAGE_BYTES, `${page.bytes} bytes`);
    assert.ok(page.body.messages.length > 1 && page.body.more, 'the bound ends the page, not the one-message exception');
    process.stdout.write(`the snapshot page holds ${page.body.tasks.length} worst tasks\n`);
  });

  test(`S33: the task list of ${PAGE} worst tasks, paged at 4 MiB, and waystone_brief over them`, async () => {
    const after = (path, body) => (body.more ? `${path.replace(/&after=.*$/, '')}&after=${body.next}` : null);
    const base = await paged(`/boards/alpha/tasks?channel=worst/t&limit=${PAGE / 10}`, () => null, `a task list of ${PAGE / 10}`);
    const big = await paged(`/boards/alpha/tasks?channel=worst/t&limit=${PAGE}`, after, `the task list of ${PAGE}`);
    assert.equal(base.pages, 1);
    assert.ok(big.pages > 1 && big.bodies[0].tasks.length < PAGE, 'the 4 MiB bound ends the first page early');
    process.stdout.write(`the first page holds ${big.bodies[0].tasks.length} worst tasks\n`);
    const all = big.bodies.flatMap((b) => b.tasks.map((t) => t.message.id));
    assert.deepEqual(all.slice(0, PAGE), ids.worst);
    linear('the task list, all pages', big, base);
    // R-SHARE-3: off the thread read an entry of results has no reason, so a view at the cap is small.
    const view = big.bodies[0].tasks[0].task;
    assert.equal(view.results.length, CAP);
    assert.ok(view.results.every((r) => !('reason' in r) && r.outcome === 'failed'), 'no entry carries its reason');
    const vb = Buffer.byteLength(JSON.stringify(view));
    process.stdout.write(`one worst task view in the task list: ${vb} bytes\n`);
    assert.ok(vb < CAP * 400, `${vb} bytes`);
    const sid = await m.init('alice');
    const brief = await beside(() => m.rpc('alice', sid, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'waystone_brief', arguments: { board: 'alpha', repo: 'w' } } }), `waystone_brief over ${PAGE} worst tasks`);
    assert.equal(brief.status, 200);
    assert.equal(JSON.parse(brief.body.result.content[0].text).tasks.length, PAGE);
  });

  test(`S33: GET /refs with ${MAX_REFS} worst tasks`, async () => {
    const q = (n) => `/refs?ids=${ids.worst.slice(0, n).map((id) => `alpha:${id}`).join(',')}`;
    const base = await beside(() => srv.req('GET', q(MAX_REFS / 10), { person: 'alice' }), `GET /refs of ${MAX_REFS / 10}`);
    const big = await beside(() => srv.req('GET', q(MAX_REFS), { person: 'alice' }), `GET /refs of ${MAX_REFS}`);
    assert.equal(big.body.refs.length, MAX_REFS);
    linear('GET /refs', big, base);
  });

  test(`S33: a thread read whose root links to ${LINKS} worst tasks, paged at 4 MiB`, async () => {
    const after = (path, body) => (body.next ? `${path.replace(/\?after=.*$/, '')}?after=${body.next}` : null);
    const base = await paged(`/boards/alpha/messages/${ids.tenth}`, after, `a thread read with ${LINKS / 10} links`);
    const big = await paged(`/boards/alpha/messages/${ids.root}`, after, `a thread read with ${LINKS} links`);
    assert.equal(base.pages, 1);
    assert.equal(big.bodies.flatMap((b) => b.links).length, LINKS);
    assert.ok(big.pages > 1);
    linear('the thread read with links, all pages', big, base);
  });

  test(`S33: the link list of a root that links to ${LINKS} worst tasks, paged at 4 MiB (R-BOUND-5)`, async () => {
    const after = (path, body) => (body.more ? `${path.replace(/\?after=.*$/, '')}?after=${body.next}` : null);
    const base = await paged(`/boards/alpha/messages/${ids.tenth}/links`, after, `the link list of ${LINKS / 10} links`);
    const big = await paged(`/boards/alpha/messages/${ids.root}/links`, after, `the link list of ${LINKS} links`);
    assert.equal(base.pages, 1);
    assert.equal(big.bodies.flatMap((b) => b.links).length, LINKS);
    assert.ok(big.pages > 1);
    linear('the link list, all pages', big, base);
  });

  test(`S33: a /batch of ${OPS} joins on tasks one short of the cap`, async () => {
    const ops = (list, k) => list.map((id, i) => ({ op: 'task.join', board: 'alpha', target: id, idempotencyKey: `${k}${i}`, body: {} }));
    const base = await beside(() => srv.req('POST', '/batch', { person: 'dave', body: { ops: ops(ids.open.slice(OPS), 'b') } }), `a /batch of ${OPS / 10} joins`);
    const big = await beside(() => srv.req('POST', '/batch', { person: 'bob', body: { ops: ops(ids.open.slice(0, OPS), 'j') } }), `a /batch of ${OPS} joins`);
    linear('the /batch of joins', big, base);
    assert.deepEqual(big.body.results.map((x) => x.status), Array(OPS).fill(200));
    assert.equal(base.body.results.length, OPS / 10);
  });

  test('S34: 100 joins in a row on one task take time linear in 100: joins 91 to 100 against joins 1 to 10', async () => {
    const id = (await srv.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel: 'worst/joins', text: 't', participation: 'shared' } })).body.message.id;
    const times = [];
    for (let i = 0; i < CAP; i++) {
      const t = performance.now();
      const r = await srv.req('POST', `/boards/alpha/tasks/${id}/join`, { person: i % 2 ? 'bob' : 'dave', agent: `${AGENT.slice(0, 60)}${String(i).padStart(4, '0')}`, body: {} });
      times.push(performance.now() - t);
      assert.equal(r.status, 200);
    }
    const sum = (xs) => xs.reduce((a, b) => a + b, 0);
    const [first, last] = [sum(times.slice(0, 10)), sum(times.slice(-10))];
    process.stdout.write(`joins 1 to 10: ${first.toFixed(1)} ms; joins 91 to 100: ${last.toFixed(1)} ms (${(last / first).toFixed(1)}x)\n`);
    assert.ok(last <= 4 * Math.max(first, FLOOR_MS), `joins 91 to 100 took ${last.toFixed(1)} ms against ${first.toFixed(1)} ms`);
    assert.deepEqual((await srv.req('POST', `/boards/alpha/tasks/${id}/join`, { person: 'alice', body: {} })).body.reason, 'task_full');
  });
});
