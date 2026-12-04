// bounds_tasks.mjs — the resource bounds of the task routes, timed at full size (the B3 brief's first ruling; see the
// README, "Resource bounds"). test_work.mjs counts the work of the same requests, which holds on any machine; this
// file times them, so that a step whose cost grows faster than its input shows. No assertion here is a fixed number of
// milliseconds, except a hang guard of 5 s:
//   - each timed case is the median of 3 runs, set against a baseline in the same run, the median of 5 runs of the
//     same request at a tenth of the size (or, for claim-ready, a tenth of the board), within the growth it expects;
//   - work that runs in chunks must let a GET /meta answer in under half of its own time;
//   - every other GET /meta sent beside a request must answer.
// It seeds 100,000 tasks and runs for about a minute, so it is not in the parallel test:server glob: npm run
// test:bounds runs it alone, and CI runs it in the server-node job. Each request goes over HTTP to a server in its own
// process; the board is seeded in SQL before that server starts.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { MAX_CONDITIONS } from './lib/api/tasks.mjs';
import { MAX_LABEL_BYTES, MAX_LABELS } from './lib/labels.mjs';
import { MAX_PROOF_ITEMS } from './lib/proof.mjs';
import { MAX_NEEDS, MAX_NEEDS_WALK, MAX_WAITERS, SWEEP_CHUNK } from './lib/tasks.mjs';
import { client, cloneTask, CONTROL, scratchDir, sleep, spawnServer, start, testModeConfig } from './testkit.mjs';

const N = 10000; // tasks on the board for the scans
const BIG = 100000; // ready tasks on beta for the claim-ready scan at its largest
// The labels of the scanned tasks: 63 of the 64 conditions. The 64th pair (k63) is on one plain message only, so no
// ready task matches it. Each pair has a 3-byte key and a 252-byte value, so that a task that matches all 64 stays
// within the label cap of a message (16 KiB, its board.task label included).
const value = (i) => `${i}`.padEnd(252, 'v');
const CONDITIONS = Object.fromEntries(Array.from({ length: MAX_CONDITIONS }, (_, i) => [`k${String(i).padStart(2, '0')}`, value(i)]));
const SCAN_LABELS = Object.fromEntries(Object.entries(CONDITIONS).slice(0, -1));
// Labels at the label cap of a message: 64 caller labels of 3 + 253 bytes, the last 17 bytes shorter, so that with
// board.task=waiting (17 bytes) a task has 16 KiB of labels. R-EVT-12 copies them into each event of the task.
const FAT_LABELS = Object.fromEntries(Array.from({ length: MAX_LABELS }, (_, i) => [`f${String(i).padStart(2, '0')}`, 'v'.repeat(i === MAX_LABELS - 1 ? 236 : 253)]));
const HANG_MS = 5000; // a hang guard only, about 20 times the slowest case on a laptop
const FLOOR_MS = 10; // a baseline below this counts as this, so that timer noise on a fast request is not a ratio
const URL_PROOF = [{ kind: 'url', url: 'https://ci.example.test/1' }];
const T0 = Date.parse('2030-01-01T00:00:00.000Z'); // the reset clock
const LAPSE_AT = (i) => T0 + 10000 + i * 1000; // the batches of lapsed claims at the label cap, on alpha
const BASE_RUNS = 5;
// The ratio limit of the two cases at the label cap (16 MB of event snapshots for each request at full size). On the
// CI runner they grow superlinearly with the machine's page cache and WAL, about 19 times for 10 times the size,
// against 8 to 10 times locally; a quadratic step shows about 100 times, so 40 still catches it. Every other case
// keeps 15.
const AT_CAP_RATIO = 40;
const CASE_RUNS = 3;

let dir;
let srv;
const seeded = {};

// Copies the ready task `src` n times in three statements: its message, its labels and its task row. For the scan at
// its largest, where cloneTask would take minutes. Returns the ID of the last copy.
function bulkClone(store, src, n, prefix) {
  const top = Number(store.get('SELECT MAX(seq) AS s FROM messages').s);
  store.run(
    `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
     INSERT INTO messages (id, board, channel, text, by, created_at) SELECT printf('msg_%s%08d', ?, i), m.board, m.channel, m.text, m.by, m.created_at FROM c, messages m WHERE m.id = ? ORDER BY i`,
    n, prefix, src,
  );
  const m = store.get('SELECT seq FROM messages WHERE id = ?', src);
  store.run('INSERT INTO message_labels (msg, key, kv) SELECT n.seq, l.key, l.kv FROM messages n, message_labels l WHERE n.seq > ? AND l.msg = ? ORDER BY n.seq, l.rowid', top, m.seq);
  const t = store.get('SELECT * FROM tasks WHERE id = ?', src);
  const cols = Object.keys(t).filter((c) => c !== 'seq' && c !== 'id');
  store.run(`INSERT INTO tasks (id, ${cols.join(', ')}) SELECT n.id, ${cols.map((c) => `t.${c}`).join(', ')} FROM messages n, tasks t WHERE n.seq > ? AND t.id = ? ORDER BY n.seq`, top, src);
  return store.get('SELECT id FROM messages ORDER BY seq DESC LIMIT 1').id;
}

// Makes `waiter` (a waiting task) wait on each need with `count` waiters: copies of waiter, and waiter itself on the
// first need, which it already waits on.
function waitOn(st, waiter, needs, count) {
  needs.forEach((need, i) => {
    for (const w of cloneTask(st, waiter, i === 0 ? count - 1 : count, { set: { state: 'waiting' }, prefix: 'wait' })) {
      st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', w, need);
    }
  });
}

// The tasks that one person's inbox lists on beta: n cards, n person-blocked tasks and n tasks stuck on 100 needs, the
// last of which failed, with the marks that the server keeps (tasks.bad_needs and task_needs.bad).
function inboxOf(st, { card, blocked, needs }, n) {
  cloneTask(st, card, n - 1, { prefix: 'card' });
  st.run("UPDATE tasks SET state = 'blocked', block_kind = 'person', reason = 'q' WHERE id = ?", blocked);
  cloneTask(st, blocked, n - 1, { set: { state: 'blocked', block_kind: 'person', reason: 'q' }, prefix: 'blkd' });
  for (const id of cloneTask(st, blocked, n, { set: { state: 'waiting', bad_needs: 1, block_kind: null, reason: null }, channel: 'inbox/s', prefix: 'stck' })) {
    needs.forEach((x, i) => st.run('INSERT INTO task_needs (task, pos, need, bad) VALUES (?, ?, ?, ?)', id, i, x, i === 99 ? 1 : 0));
  }
}

before(async () => {
  dir = scratchDir();
  // Seed in this process, then serve the store from another.
  const s = await start(testModeConfig(dir.dir));
  assert.equal((await s.reset()).status, 200);
  const create = async (body, person = 'alice', board = 'alpha') => (await s.req('POST', `/boards/${board}/tasks`, { person, body: { channel: 'seed/x', text: 't', ...body } })).body.message.id;
  const st = s.app.store;
  try {
    // N claims that lapse at T0 + 1 s, on beta, so the other cases on alpha do not record them.
    const lapsing = await create({ channel: 'lapse/x' }, 'bob', 'beta');
    // A chain of MAX_NEEDS_WALK + 1 links behind its first task, and one task to point at it.
    const chainHead = await create({ channel: 'chain/x' });
    const pointer = await create({ channel: 'chain/p' });
    // Needs for the fan-outs: CASE_RUNS with MAX_WAITERS waiting tasks and BASE_RUNS with a tenth as many, plain and at
    // the label cap; and one need of each size to fail and reopen.
    const needs = async (n) => { const out = []; for (let i = 0; i < n; i++) out.push(await create({ channel: 'fan/need' })); return out; };
    Object.assign(seeded, { waitCase: await needs(CASE_RUNS), waitBase: await needs(BASE_RUNS), fatCase: await needs(CASE_RUNS), fatBase: await needs(BASE_RUNS), failCase: await create({ channel: 'stuck/need' }), failBase: await create({ channel: 'stuck/need' }) });
    const plain = await create({ channel: 'fan/w', needs: [seeded.waitCase[0]] });
    const plainBase = await create({ channel: 'fan/w', needs: [seeded.waitBase[0]] });
    const fat = await create({ channel: 'fat/w', needs: [seeded.fatCase[0]], labels: FAT_LABELS });
    const fatBase = await create({ channel: 'fat/w', needs: [seeded.fatBase[0]], labels: FAT_LABELS });
    const stuck = await create({ channel: 'stuck/w', needs: [seeded.failCase] });
    const stuckBase = await create({ channel: 'stuck/w', needs: [seeded.failBase] });
    // The lapsed claims at the label cap, on alpha: BASE_RUNS batches of a tenth of SWEEP_CHUNK, then CASE_RUNS of
    // SWEEP_CHUNK, each lapsing at its own time.
    const fatLapse = await create({ channel: 'fat/lapse', labels: FAT_LABELS });
    // N ready tasks in scan/ on alpha, and BIG in scan/ on beta, each with the first 63 of the 64 conditions; the 64th
    // pair is on one plain message.
    const scan = await create({ channel: 'scan/x', labels: SCAN_LABELS });
    const bigScan = await create({ channel: 'scan/x', labels: SCAN_LABELS }, 'carol', 'beta');
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'carrier', text: 'x', labels: { k63: value(63) } } })).status, 201);
    // The inboxes on beta: carol's of 3 N items, and dave's of a tenth as many.
    const inbox = async (person) => ({
      blocked: await create({ channel: 'inbox/b' }, person, 'beta'),
      card: (await s.req('POST', '/boards/beta/cards', { person, body: { channel: 'inbox/c', status: 'needs-decision', asked: 'a', did: 'd', question: 'q?' } })).body.message.id,
    });
    const carol = await inbox('carol');
    const dave = await inbox('dave');
    st.write(() => {
      const claimed = { state: 'claimed', claim_by: 'bob', epoch: 1, claim_lease_ms: 1000, token_hash: '0'.repeat(64) };
      cloneTask(st, lapsing, N - 1, { set: { ...claimed, claim_until: T0 + 1000 }, prefix: 'laps' });
      st.run("UPDATE tasks SET state = 'claimed', claim_by = 'bob', epoch = 1, claim_until = ?, claim_lease_ms = 1000, token_hash = ? WHERE id = ?", T0 + 1000, '0'.repeat(64), lapsing);
      const chain = cloneTask(st, chainHead, MAX_NEEDS_WALK + 1, { set: { state: 'ready' }, channel: 'chain/x', prefix: 'chan' });
      st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', chainHead, chain[0]);
      for (let i = 1; i < chain.length; i++) st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', chain[i - 1], chain[i]);
      waitOn(st, plain, seeded.waitCase, MAX_WAITERS);
      waitOn(st, plainBase, seeded.waitBase, MAX_WAITERS / 10);
      waitOn(st, fat, seeded.fatCase, MAX_WAITERS);
      waitOn(st, fatBase, seeded.fatBase, MAX_WAITERS / 10);
      waitOn(st, stuck, [seeded.failCase], MAX_WAITERS);
      waitOn(st, stuckBase, [seeded.failBase], MAX_WAITERS / 10);
      seeded.lapseBatches = [];
      for (let i = 0; i < BASE_RUNS + CASE_RUNS; i++) {
        const n = i < BASE_RUNS ? SWEEP_CHUNK / 10 : SWEEP_CHUNK;
        cloneTask(st, fatLapse, n, { set: { ...claimed, claim_until: LAPSE_AT(i) }, prefix: 'fatl' });
        seeded.lapseBatches.push(n);
      }
      cloneTask(st, scan, N - 1, { prefix: 'scan' });
      const needsOf = (owner) => [
        ...cloneTask(st, owner, 99, { set: { state: 'ready' }, channel: 'inbox/n', prefix: 'need' }),
        ...cloneTask(st, owner, 1, { set: { state: 'failed', reason: 'x' }, channel: 'inbox/f', prefix: 'fail' }),
      ];
      inboxOf(st, { ...carol, needs: needsOf(carol.blocked) }, N);
      inboxOf(st, { ...dave, needs: needsOf(dave.blocked) }, N / 10);
    });
    st.write(() => { seeded.bigLast = bulkClone(st, bigScan, BIG - 1, 'big'); });
    Object.assign(seeded, { chainHead, pointer });
  } finally {
    await s.close();
  }
  srv = await spawnServer(testModeConfig(dir.dir), join(dir.dir, 'bounds.json'));
  srv.req = client(srv.url);
  // The clock is the server's own: set it to the reset time that the seeded leases count from.
  assert.equal((await setClock(T0)).status, 200);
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

const setClock = (ms) => srv.req('PUT', '/test/clock', { token: CONTROL, body: { now: new Date(ms).toISOString() } });

// Sends the request, then a GET /meta 20 ms later. Asserts that GET /meta answers and that the request ends within the
// hang guard. Returns the answer with its time and the time of GET /meta, each from when it was sent, and prints both.
async function beside(send, what) {
  const t = Date.now();
  const main = send().then((r) => ({ ...r, ms: Date.now() - t }));
  await sleep(20);
  const m = Date.now();
  const meta = await srv.req('GET', '/meta', { version: null, signal: AbortSignal.timeout(30000) }).then((r) => ({ status: r.status, ms: Date.now() - m }));
  const r = await main;
  process.stdout.write(`${what}: ${r.status} in ${r.ms} ms; GET /meta ${meta.ms} ms\n`);
  assert.equal(meta.status, 200, `GET /meta beside ${what}`);
  assert.ok(r.ms < HANG_MS, `${what} took ${r.ms} ms, past the hang guard`);
  return { ...r, metaMs: meta.ms };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// The case's median within k times the baseline's (FLOOR_MS at least). Prints both.
function within(what, cases, bases, k) {
  const [c, b] = [median(cases.map((r) => r.ms)), median(bases.map((r) => r.ms))];
  process.stdout.write(`${what}: median ${c} ms against a baseline of ${b} ms (${(c / Math.max(b, FLOOR_MS)).toFixed(1)}x; at most ${k}x)\n`);
  assert.ok(c <= k * Math.max(b, FLOOR_MS), `${what}: ${c} ms is more than ${k} times the baseline of ${b} ms`);
}

const reason = (r) => [r.status, r.body?.reason];
const as = (person, method, path, body) => srv.req(method, path, { person, body });

async function complete(need, what) {
  const c = (await as('bob', 'POST', `/boards/alpha/tasks/${need}/claim`, {})).body;
  const r = await beside(() => as('bob', 'POST', `/boards/alpha/tasks/${need}/complete`, { epoch: c.epoch, token: c.token, proof: URL_PROOF }), what);
  assert.equal(r.status, 200, what);
  return r;
}

describe('the bounds of one request', () => {
  test(`needs: ${MAX_NEEDS} pass, ${MAX_NEEDS + 1} is 400 usage`, async () => {
    const ids = [];
    for (let i = 0; i < MAX_NEEDS + 1; i++) ids.push((await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'needs/x', text: 'n' })).body.message.id);
    assert.deepEqual(reason(await beside(() => as('alice', 'POST', '/boards/alpha/tasks', { channel: 'needs/y', text: 't', needs: ids }), `create with ${MAX_NEEDS + 1} needs`)), [400, 'usage']);
    assert.equal((await beside(() => as('alice', 'POST', '/boards/alpha/tasks', { channel: 'needs/y', text: 't', needs: ids.slice(1) }), `create with ${MAX_NEEDS} needs`)).status, 201);
  });

  test(`the cycle walk: a need with more than ${MAX_NEEDS_WALK} links behind it is 422 invalid_needs`, async () => {
    const r = await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${seeded.pointer}/needs`, { needs: [seeded.chainHead] }), `needs over ${MAX_NEEDS_WALK + 1} links`);
    assert.deepEqual(reason(r), [422, 'invalid_needs']);
    assert.match(r.body.message, /10,000 links/);
  });

  test(`waiters: ${MAX_WAITERS} tasks may wait on one open task, the next is 422 invalid_needs; a completion that readies ${MAX_WAITERS} costs at most 15 times one that readies ${MAX_WAITERS / 10}`, async () => {
    const add = () => as('alice', 'POST', '/boards/alpha/tasks', { channel: 'fan/w', text: 'w', needs: [seeded.waitCase[0]] });
    assert.deepEqual(reason(await beside(add, `waiter ${MAX_WAITERS + 1}`)), [422, 'invalid_needs']);
    const bases = [];
    for (const need of seeded.waitBase) bases.push(await complete(need, `complete readying ${MAX_WAITERS / 10} waiters`));
    const cases = [];
    for (const need of seeded.waitCase) cases.push(await complete(need, `complete readying ${MAX_WAITERS} waiters`));
    within(`readying ${MAX_WAITERS} waiters`, cases, bases, 15);
    const ready = await as('alice', 'GET', '/boards/alpha/tasks?channel=fan/w&state=ready&limit=500');
    assert.deepEqual([ready.body.tasks.length, ready.body.more], [500, true]);
  });

  test(`waiters at the label cap: a completion that readies ${MAX_WAITERS} waiting tasks with ${MAX_LABEL_BYTES} bytes of labels each costs at most ${AT_CAP_RATIO} times one that readies ${MAX_WAITERS / 10}`, async () => {
    const bases = [];
    for (const need of seeded.fatBase) bases.push(await complete(need, `complete readying ${MAX_WAITERS / 10} waiters with ${MAX_LABEL_BYTES} bytes of labels each`));
    const cases = [];
    for (const need of seeded.fatCase) cases.push(await complete(need, `complete readying ${MAX_WAITERS} waiters with ${MAX_LABEL_BYTES} bytes of labels each`));
    within(`readying ${MAX_WAITERS} waiters at the label cap`, cases, bases, AT_CAP_RATIO);
    const ready = await as('alice', 'GET', '/boards/alpha/tasks?channel=fat/w&state=ready&limit=500');
    assert.deepEqual(ready.body.tasks[0].message.labels.f63, FAT_LABELS.f63);
  });

  test(`a need with ${MAX_WAITERS} waiting tasks fails and reopens at most 15 times as slowly as one with ${MAX_WAITERS / 10}, and its waiters are stuck in between`, async () => {
    const cycle = async (need, n, runs) => {
      const fails = [];
      const reopens = [];
      for (let i = 0; i < runs; i++) {
        const c = (await as('bob', 'POST', `/boards/alpha/tasks/${need}/claim`, {})).body;
        const failed = await beside(() => as('bob', 'POST', `/boards/alpha/tasks/${need}/fail`, { epoch: c.epoch, token: c.token, reason: 'broke' }), `fail a need of ${n} waiting tasks`);
        assert.equal(failed.status, 200);
        fails.push(failed);
        if (i === 0 && n === MAX_WAITERS) assert.equal((await as('alice', 'GET', '/inbox?boards=alpha')).body.items.filter((x) => x.type === 'stuck').length, MAX_WAITERS);
        const reopened = await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${need}/reopen`, {}), `reopen a need of ${n} waiting tasks`);
        assert.equal(reopened.status, 200);
        reopens.push(reopened);
      }
      return { fails, reopens };
    };
    const base = await cycle(seeded.failBase, MAX_WAITERS / 10, BASE_RUNS);
    const big = await cycle(seeded.failCase, MAX_WAITERS, CASE_RUNS);
    within(`failing a need of ${MAX_WAITERS} waiting tasks`, big.fails, base.fails, 15);
    within(`reopening a need of ${MAX_WAITERS} waiting tasks`, big.reopens, base.reopens, 15);
    assert.equal((await as('alice', 'GET', '/inbox?boards=alpha')).body.items.filter((x) => x.type === 'stuck').length, 0);
  });

  test(`proof: ${MAX_PROOF_ITEMS + 1} items on complete is 400 usage`, async () => {
    const id = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'proof/x', text: 't', claim: true })).body;
    const items = Array.from({ length: MAX_PROOF_ITEMS + 1 }, () => URL_PROOF[0]);
    assert.deepEqual(reason(await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${id.message.id}/complete`, { epoch: id.epoch, token: id.token, proof: items }), `complete with ${MAX_PROOF_ITEMS + 1} proof items`)), [400, 'usage']);
  });

  test('proof strings: a command and a url that fill the 16 MiB body are stored whole, and cost at most 15 times a tenth of their size', async () => {
    const run = async (size) => {
      const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'proof/big', text: 't', claim: true })).body;
      const command = 'c'.repeat(size);
      const url = `https://ci.example.test/${'u'.repeat(size)}`;
      const body = { epoch: t.epoch, token: t.token, proof: [{ kind: 'command', command, exitCode: 0 }, { kind: 'url', url }] };
      assert.ok(Buffer.byteLength(JSON.stringify(body)) < 16 * 1024 * 1024);
      const done = await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${t.message.id}/complete`, body), `complete with a ${size}-character command and url`);
      assert.equal(done.status, 200, JSON.stringify(done.body).slice(0, 300));
      let read = await beside(() => as('alice', 'GET', `/boards/alpha/messages/${t.message.id}`), `read the thread with that result (${size})`);
      // R-BOUND-1, R-BOUND-3: a result reply over 4 MiB is alone on the thread's second page; the timed read is the page
      // that holds it.
      if (read.body.next) read = await beside(() => as('alice', 'GET', `/boards/alpha/messages/${t.message.id}?after=${read.body.next}`), `read the page with that result (${size})`);
      const items = read.body.replies.at(-1).blocks.map((b) => b.data);
      assert.deepEqual([items[0].command.length, items[1].url.length], [command.length, url.length]);
      return { done, read };
    };
    const bases = [];
    for (let i = 0; i < BASE_RUNS; i++) bases.push(await run(800000));
    const cases = [];
    for (let i = 0; i < CASE_RUNS; i++) cases.push(await run(8000000));
    within('a complete with an 8 MB command and an 8 MB url', cases.map((x) => x.done), bases.map((x) => x.done), 15);
    within('a read of that thread', cases.map((x) => x.read), bases.map((x) => x.read), 15);
  });

  test(`claim-ready: ${MAX_CONDITIONS + 1} conditions is 400 usage; ${MAX_CONDITIONS} that every ready task matches all but the last of cost no more over ${BIG} ready tasks than over ${N}, and find the one task that matches all`, async () => {
    assert.deepEqual(reason(await as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: { ...CONDITIONS, k64: 'v' } })), [400, 'usage']);
    const bases = [];
    for (let i = 0; i < BASE_RUNS; i++) {
      const r = await beside(() => as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: CONDITIONS }), `claim-ready with ${MAX_CONDITIONS} conditions, all but the last matched, over ${N} tasks`);
      assert.deepEqual(reason(r), [409, 'nothing_ready']);
      bases.push(r);
    }
    const claim = () => as('carol', 'POST', '/boards/beta/tasks/claim-ready', { channel: 'scan/', labels: CONDITIONS });
    const cases = [];
    for (let i = 0; i < CASE_RUNS; i++) {
      const r = await beside(claim, `claim-ready with ${MAX_CONDITIONS} conditions, all but the last matched, over ${BIG} tasks`);
      assert.deepEqual(reason(r), [409, 'nothing_ready']);
      cases.push(r);
    }
    // The scan starts from the shortest candidate list, the one message with k63, whatever the board's size.
    within(`claim-ready over ${BIG} ready tasks`, cases, bases, 3);
    assert.equal((await as('carol', 'POST', `/boards/beta/messages/${seeded.bigLast}/labels`, { set: { k63: value(63) } })).status, 200);
    const won = await beside(claim, `claim-ready with ${MAX_CONDITIONS} conditions over ${BIG} tasks, the newest of which matches all`);
    // One sample, held only to the hang guard: test_work.mjs counts the work of a claim-ready that finds its task.
    assert.deepEqual([won.status, won.body.message.id], [200, seeded.bigLast]);
  });

  test(`the task list: filters that match nothing over ${N} tasks answer (test_work.mjs pins their plans)`, async () => {
    for (const q of ['state=failed', 'for=carol', 'repo=none', 'channel=scan/&state=claimed']) {
      const r = await beside(() => as('bob', 'GET', `/boards/alpha/tasks?${q}`), `list ${q} over ${N} tasks`);
      assert.deepEqual([r.status, r.body.tasks.length], [200, 0], q);
    }
  });

  test(`the inbox: ${N} cards, ${N} blocked and ${N} stuck tasks give all ${3 * N} items, at most 15 times the cost of ${3 * N / 10}`, async () => {
    const bases = [];
    for (let i = 0; i < BASE_RUNS; i++) {
      const r = await beside(() => as('dave', 'GET', '/inbox?boards=beta'), `inbox of ${3 * N / 10} items`);
      assert.equal(r.body.items.length, 3 * N / 10);
      bases.push(r);
    }
    const cases = [];
    for (let i = 0; i < CASE_RUNS; i++) {
      const r = await beside(() => as('carol', 'GET', '/inbox?boards=beta'), `inbox of ${3 * N} items`);
      assert.equal(r.body.items.length, 3 * N);
      cases.push(r);
    }
    within(`an inbox of ${3 * N} items`, cases, bases, 15);
  });

  // It moves the clock.
  test(`lapses: ${N} lapsed claims are recorded by the next write in chunks of ${SWEEP_CHUNK}, and GET /meta answers in under half the write's time`, async () => {
    const h = (await as('bob', 'GET', '/events/head')).body.cursor;
    assert.equal((await setClock(T0 + 2000)).status, 200);
    const r = await beside(() => as('bob', 'POST', '/boards/beta/messages', { channel: 'lapse/post', text: 'after' }), `a post recording ${N} lapses`);
    assert.equal(r.status, 201);
    // The event loop turns between chunks: GET /meta waits for one chunk, not for all of them.
    assert.ok(r.metaMs < r.ms / 2, `GET /meta took ${r.metaMs} ms beside a write of ${r.ms} ms`);
    let expired = 0;
    let c = h;
    for (;;) {
      const p = await as('bob', 'GET', `/events?boards=beta&types=task.expired,message.posted&after=${c}&limit=500`);
      expired += p.body.events.filter((e) => e.type === 'task.expired').length;
      if (p.body.events.some((e) => e.type === 'message.posted')) assert.equal(expired, N, 'every expiry comes before the post');
      c = p.body.cursor;
      if (!p.body.more) break;
    }
    assert.equal(expired, N);
  });

  // Last: it moves the clock to each batch's lapse in turn.
  test(`lapses at the label cap: a chunk of ${SWEEP_CHUNK} lapsed claims with ${MAX_LABEL_BYTES} bytes of labels each costs at most ${AT_CAP_RATIO} times one of ${SWEEP_CHUNK / 10}`, async () => {
    const runs = [];
    for (const [i, n] of seeded.lapseBatches.entries()) {
      assert.equal((await setClock(LAPSE_AT(i) + 500)).status, 200);
      const h = (await as('alice', 'GET', '/events/head')).body.cursor;
      const r = await beside(() => as('alice', 'POST', '/boards/alpha/messages', { channel: 'fat/post', text: 'after' }), `a post recording ${n} lapses with ${MAX_LABEL_BYTES} bytes of labels each`);
      assert.equal(r.status, 201);
      // R-BOUND-8: 500 expiries with 16 KiB of labels each pass 4 MiB, so the pull pages on from each page's cursor.
      const events = [];
      for (let c = h, more = true; more;) {
        const p = (await as('alice', 'GET', `/events?boards=alpha&types=task.expired&after=${c}&limit=500`)).body;
        events.push(...p.events);
        ({ cursor: c, more } = p);
      }
      assert.equal(events.length, n);
      assert.equal(events[0].message.labels.f63, FAT_LABELS.f63);
      runs.push(r);
    }
    within(`a chunk of ${SWEEP_CHUNK} lapses at the label cap`, runs.slice(BASE_RUNS), runs.slice(0, BASE_RUNS), AT_CAP_RATIO);
  });
});
