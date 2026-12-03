// test_task_bounds.mjs — the resource bounds of the task routes (the B3 brief's first ruling; see the README, "Resource
// bounds"). Each input whose size or count drives the work of one request is tested at its bound, over HTTP, against a
// server in its own process, with a GET /meta sent while the request runs. The board is seeded in SQL before that
// server starts, because seeding 10,000 tasks over HTTP would take minutes.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { MAX_CONDITIONS } from './lib/api/tasks.mjs';
import { MAX_LABEL_BYTES, MAX_LABELS, setLabel } from './lib/labels.mjs';
import { MAX_PROOF_ITEMS } from './lib/proof.mjs';
import { MAX_NEEDS, MAX_NEEDS_WALK, MAX_WAITERS, SWEEP_CHUNK } from './lib/tasks.mjs';
import { client, CONTROL, scratchDir, sleep, spawnServer, start, testModeConfig } from './testkit.mjs';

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
const LIMIT_MS = 250; // the answer and the GET /meta beside it
// A request whose body is near the 16 MiB limit. A complete with two 8 MB proof strings takes about 300 ms, and the
// GET /meta beside it about 250 ms, over LIMIT_MS. A request near the body cap costs up to about 1 s of parse and
// validation, and the contract sets the body cap (see the README, "Resource bounds"). A post with a block of the same
// size takes as long or longer.
const BODY_LIMIT_MS = 1000;
const URL_PROOF = [{ kind: 'url', url: 'https://ci.example.test/1' }];
const T0 = Date.parse('2030-01-01T00:00:00.000Z'); // the reset clock

let dir;
let srv;
const seeded = {};

let serial = 0;
// Copies the task `src` (message, labels and task rows) n times with the task columns in `set`. Returns the new IDs.
function clone(store, src, n, set = {}, channel = null) {
  const m = store.get('SELECT * FROM messages WHERE id = ?', src);
  const t = store.get('SELECT * FROM tasks WHERE id = ?', src);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = `msg_seed${(serial++).toString(36).padStart(8, '0')}`;
    const seq = store.run('INSERT INTO messages (id, board, channel, text, by, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, m.board, channel ?? m.channel, m.text, m.by, m.created_at).lastInsertRowid;
    store.run('INSERT INTO message_labels (msg, key, kv) SELECT ?, key, kv FROM message_labels WHERE msg = ? ORDER BY rowid', seq, m.seq);
    if (set.state) setLabel(store, Number(seq), 'board.task', set.state);
    const row = { ...t, ...set, id };
    delete row.seq;
    const cols = Object.keys(row);
    store.run(`INSERT INTO tasks (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((c) => row[c]));
    ids.push(id);
  }
  return ids;
}

// Copies the ready task `src` n times in three statements: its message, its labels and its task row. For the scan at
// its largest, where clone() would take minutes. Returns the ID of the last copy.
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

before(async () => {
  dir = scratchDir();
  // Seed in this process, then serve the store from another.
  const s = await start(testModeConfig(dir.dir));
  assert.equal((await s.reset()).status, 200);
  const task = async (body, person = 'alice') => (await s.req('POST', '/boards/alpha/tasks', { person, body: { channel: 'seed/x', text: 't', ...body } })).body.message.id;
  const st = s.app.store;
  try {
    // N claims that lapse at T0 + 1 s, on beta, so the other cases on alpha do not record them.
    const lapsing = (await s.req('POST', '/boards/beta/tasks', { person: 'bob', body: { channel: 'lapse/x', text: 't' } })).body.message.id;
    // An open need with MAX_WAITERS - 1 waiting tasks, and one more.
    const need = await task({ channel: 'waiters/need' });
    const first = await task({ channel: 'waiters/w', needs: [need] });
    // A chain of MAX_NEEDS_WALK + 1 links behind its first task, and one task to point at it.
    const chainHead = await task({ channel: 'chain/x' });
    const pointer = await task({ channel: 'chain/p' });
    // A second open need with MAX_WAITERS waiting tasks, to fail and reopen.
    const failNeed = await task({ channel: 'stuck/need' });
    const failFirst = await task({ channel: 'stuck/w', needs: [failNeed] });
    // A third open need with MAX_WAITERS waiting tasks, each at the label cap; and SWEEP_CHUNK claims at the label cap
    // that lapse at T0 + 1 s, on alpha.
    const fatNeed = await task({ channel: 'fat/need' });
    const fatFirst = await task({ channel: 'fat/w', needs: [fatNeed], labels: FAT_LABELS });
    const fatLapsing = await task({ channel: 'fat/lapse', labels: FAT_LABELS });
    // N ready tasks in scan/ on alpha, and BIG in scan/ on beta, each with the first 63 of the 64 conditions; the 64th
    // pair is on one plain message.
    const scan = await task({ channel: 'scan/x', labels: SCAN_LABELS });
    const bigScan = (await s.req('POST', '/boards/beta/tasks', { person: 'carol', body: { channel: 'scan/x', text: 't', labels: SCAN_LABELS } })).body.message.id;
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'carrier', text: 'x', labels: { k63: value(63) } } })).status, 201);
    // For carol's inbox on beta: N cards, N person-blocked tasks, and N stuck tasks with 100 needs, the last of which
    // failed. Seeded in SQL, each stuck task gets the marks that the server keeps: its count of failed needs
    // (tasks.bad_needs) and the failed need's link (task_needs.bad).
    const blocked = (await s.req('POST', '/boards/beta/tasks', { person: 'carol', body: { channel: 'inbox/b', text: 't' } })).body.message.id;
    const card = (await s.req('POST', '/boards/beta/cards', { person: 'carol', body: { channel: 'inbox/c', status: 'needs-decision', asked: 'a', did: 'd', question: 'q?' } })).body.message.id;
    st.write(() => {
      clone(st, lapsing, N - 1, { state: 'claimed', claim_by: 'bob', epoch: 1, claim_until: T0 + 1000, claim_lease_ms: 1000, token_hash: '0'.repeat(64) });
      st.run("UPDATE tasks SET state = 'claimed', claim_by = 'bob', epoch = 1, claim_until = ?, claim_lease_ms = 1000, token_hash = ? WHERE id = ?", T0 + 1000, '0'.repeat(64), lapsing);
      const waiters = clone(st, first, MAX_WAITERS - 2, { state: 'waiting' });
      waiters.forEach((w) => st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', w, need));
      const chain = clone(st, chainHead, MAX_NEEDS_WALK + 1, { state: 'ready' }, 'chain/x');
      st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', chainHead, chain[0]);
      for (let i = 1; i < chain.length; i++) st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', chain[i - 1], chain[i]);
    clone(st, failFirst, MAX_WAITERS - 1, { state: 'waiting' }).forEach((w) => st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', w, failNeed));
    clone(st, scan, N - 1);
      clone(st, fatFirst, MAX_WAITERS - 1, { state: 'waiting' }).forEach((w) => st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', w, fatNeed));
      clone(st, fatLapsing, SWEEP_CHUNK - 1, { state: 'claimed', claim_by: 'bob', epoch: 1, claim_until: T0 + 1000, claim_lease_ms: 1000, token_hash: '0'.repeat(64) });
      st.run("UPDATE tasks SET state = 'claimed', claim_by = 'bob', epoch = 1, claim_until = ?, claim_lease_ms = 1000, token_hash = ? WHERE id = ?", T0 + 1000, '0'.repeat(64), fatLapsing);
      setLabel(st, Number(st.get('SELECT seq FROM messages WHERE id = ?', fatLapsing).seq), 'board.task', 'claimed');
      clone(st, blocked, N, { state: 'blocked', block_kind: 'person', reason: 'q' });
      const opens = clone(st, blocked, 99, { state: 'ready' }, 'inbox/n');
      const failed = clone(st, blocked, 1, { state: 'failed', reason: 'x' }, 'inbox/f');
      const stuck = clone(st, blocked, N, { state: 'waiting', bad_needs: 1 }, 'inbox/s');
      for (const id of stuck) [...opens, ...failed].forEach((x, i) => st.run('INSERT INTO task_needs (task, pos, need, bad) VALUES (?, ?, ?, ?)', id, i, x, i === 99 ? 1 : 0));
      const m = st.get('SELECT * FROM messages WHERE id = ?', card);
      for (let i = 0; i < N; i++) {
        const seq = st.run('INSERT INTO messages (id, board, channel, text, by, blocks, created_at, inbox_for) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          `msg_card${i.toString(36).padStart(8, '0')}`, m.board, m.channel, m.text, m.by, m.blocks, m.created_at, 'carol').lastInsertRowid;
        st.run('INSERT INTO message_labels (msg, key, kv) SELECT ?, key, kv FROM message_labels WHERE msg = ? ORDER BY rowid', seq, m.seq);
      }
    });
    st.write(() => { seeded.bigLast = bulkClone(st, bigScan, BIG - 1, 'big'); });
    Object.assign(seeded, { need, chainHead, pointer, lapsing, failNeed, fatNeed });
  } finally {
    await s.close();
  }
  srv = await spawnServer(testModeConfig(dir.dir), join(dir.dir, 'bounds.json'));
  srv.req = client(srv.url);
  // The clock is the server's own: set it to the reset time that the seeded leases count from.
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

// Sends the request, then a GET /meta 20 ms later; returns both answers with their times from when each was sent, and
// prints both times.
async function beside(send, what = 'request', limit = LIMIT_MS) {
  const t = Date.now();
  const main = send().then((r) => ({ ...r, ms: Date.now() - t }));
  await sleep(20);
  const m = Date.now();
  const meta = await srv.req('GET', '/meta', { version: null, signal: AbortSignal.timeout(30000) }).then((r) => ({ status: r.status, ms: Date.now() - m }));
  const r = await main;
  process.stdout.write(`${what}: ${r.status} in ${r.ms} ms; GET /meta ${meta.ms} ms\n`);
  assert.equal(meta.status, 200);
  assert.ok(meta.ms < limit, `GET /meta took ${meta.ms} ms`);
  return r;
}
const reason = (r) => [r.status, r.body?.reason];
const as = (person, method, path, body) => srv.req(method, path, { person, body });

describe('the bounds of one request', () => {
  test(`needs: ${MAX_NEEDS} pass, ${MAX_NEEDS + 1} is 400 usage`, async () => {
    const ids = [];
    for (let i = 0; i < MAX_NEEDS + 1; i++) ids.push((await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'needs/x', text: 'n' })).body.message.id);
    assert.deepEqual(reason(await beside(() => as('alice', 'POST', '/boards/alpha/tasks', { channel: 'needs/y', text: 't', needs: ids }), `create with ${MAX_NEEDS + 1} needs`)), [400, 'usage']);
    const r = await beside(() => as('alice', 'POST', '/boards/alpha/tasks', { channel: 'needs/y', text: 't', needs: ids.slice(1) }), `create with ${MAX_NEEDS} needs`);
    assert.equal(r.status, 201);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
  });

  test(`the cycle walk: a need with more than ${MAX_NEEDS_WALK} links behind it is 422 invalid_needs, quickly`, async () => {
    const r = await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${seeded.pointer}/needs`, { needs: [seeded.chainHead] }), `needs over ${MAX_NEEDS_WALK + 1} links`);
    assert.deepEqual(reason(r), [422, 'invalid_needs']);
    assert.match(r.body.message, /10,000 links/);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
  });

  test(`waiters: ${MAX_WAITERS} tasks may wait on one open task, the next is 422 invalid_needs; completing it readies them all quickly`, async () => {
    const add = () => as('alice', 'POST', '/boards/alpha/tasks', { channel: 'waiters/w', text: 'w', needs: [seeded.need] });
    assert.equal((await add()).status, 201);
    assert.deepEqual(reason(await beside(add, `waiter ${MAX_WAITERS + 1}`)), [422, 'invalid_needs']);
    const c = (await as('bob', 'POST', `/boards/alpha/tasks/${seeded.need}/claim`, {})).body;
    const r = await beside(() => as('bob', 'POST', `/boards/alpha/tasks/${seeded.need}/complete`, { epoch: c.epoch, token: c.token, proof: URL_PROOF }), `complete readying ${MAX_WAITERS} waiters`);
    assert.equal(r.status, 200);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
    const ready = await as('alice', 'GET', '/boards/alpha/tasks?channel=waiters/w&state=ready&limit=500');
    assert.deepEqual([ready.body.tasks.length, ready.body.more], [500, true]);
  });

  test(`waiters at the label cap: completing a need readies ${MAX_WAITERS} waiting tasks with ${MAX_LABEL_BYTES} bytes of labels each, and GET /meta answers meanwhile`, async () => {
    const c = (await as('bob', 'POST', `/boards/alpha/tasks/${seeded.fatNeed}/claim`, {})).body;
    const r = await beside(() => as('bob', 'POST', `/boards/alpha/tasks/${seeded.fatNeed}/complete`, { epoch: c.epoch, token: c.token, proof: URL_PROOF }), `complete readying ${MAX_WAITERS} waiters with ${MAX_LABEL_BYTES} bytes of labels each`);
    assert.equal(r.status, 200);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
    const ready = await as('alice', 'GET', '/boards/alpha/tasks?channel=fat/w&state=ready&limit=500');
    assert.deepEqual([ready.body.tasks.length, ready.body.more], [500, true]);
    assert.deepEqual(ready.body.tasks[0].message.labels.f63, FAT_LABELS.f63);
  });

  test(`a need with ${MAX_WAITERS} waiting tasks fails and reopens quickly, and its waiters are stuck in between`, async () => {
    const c = (await as('bob', 'POST', `/boards/alpha/tasks/${seeded.failNeed}/claim`, {})).body;
    const failed = await beside(() => as('bob', 'POST', `/boards/alpha/tasks/${seeded.failNeed}/fail`, { epoch: c.epoch, token: c.token, reason: 'broke' }), `fail a need of ${MAX_WAITERS} waiting tasks`);
    assert.equal(failed.status, 200);
    assert.ok(failed.ms < LIMIT_MS, `${failed.ms} ms`);
    const stuck = (await as('alice', 'GET', '/inbox?boards=alpha')).body.items.filter((i) => i.type === 'stuck');
    assert.equal(stuck.length, MAX_WAITERS);
    const reopened = await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${seeded.failNeed}/reopen`, {}), `reopen a need of ${MAX_WAITERS} waiting tasks`);
    assert.equal(reopened.status, 200);
    assert.ok(reopened.ms < LIMIT_MS, `${reopened.ms} ms`);
    assert.equal((await as('alice', 'GET', '/inbox?boards=alpha')).body.items.filter((i) => i.type === 'stuck').length, 0);
  });

  test(`proof: ${MAX_PROOF_ITEMS + 1} items on complete is 400 usage`, async () => {
    const id = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'proof/x', text: 't', claim: true })).body;
    const items = Array.from({ length: MAX_PROOF_ITEMS + 1 }, () => URL_PROOF[0]);
    assert.deepEqual(reason(await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${id.message.id}/complete`, { epoch: id.epoch, token: id.token, proof: items }), `complete with ${MAX_PROOF_ITEMS + 1} proof items`)), [400, 'usage']);
  });

  test('proof strings: a command and a url that fill the 16 MiB body are stored whole; the complete costs what any 16 MiB body costs', async () => {
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'proof/big', text: 't', claim: true })).body;
    const command = 'c'.repeat(8000000);
    const url = `https://ci.example.test/${'u'.repeat(8000000)}`;
    const body = { epoch: t.epoch, token: t.token, proof: [{ kind: 'command', command, exitCode: 0 }, { kind: 'url', url }] };
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 16 * 1024 * 1024);
    const r = await beside(() => as('alice', 'POST', `/boards/alpha/tasks/${t.message.id}/complete`, body), 'complete with an 8 MB command and an 8 MB url', BODY_LIMIT_MS);
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    assert.ok(r.ms < BODY_LIMIT_MS, `${r.ms} ms`);
    const read = await beside(() => as('alice', 'GET', `/boards/alpha/messages/${t.message.id}`), 'read the thread with that result', BODY_LIMIT_MS);
    const items = read.body.replies.at(-1).blocks.map((b) => b.data);
    assert.deepEqual([items[0].command.length, items[1].url.length], [command.length, url.length]);
    assert.ok(read.ms < BODY_LIMIT_MS, `${read.ms} ms`);
  });

  test(`claim-ready: ${MAX_CONDITIONS + 1} conditions is 400 usage; ${MAX_CONDITIONS} that ${N} ready tasks match all but the last of answer quickly`, async () => {
    assert.deepEqual(reason(await as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: { ...CONDITIONS, k64: 'v' } })), [400, 'usage']);
    const r = await beside(() => as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: CONDITIONS }), `claim-ready with ${MAX_CONDITIONS} conditions, all but the last matched, over ${N} tasks`);
    assert.deepEqual(reason(r), [409, 'nothing_ready']);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
  });

  test(`claim-ready: ${MAX_CONDITIONS} conditions that ${BIG} ready tasks match all but the last of answer quickly, and find the one task that matches all`, async () => {
    const claim = () => as('carol', 'POST', '/boards/beta/tasks/claim-ready', { channel: 'scan/', labels: CONDITIONS });
    const r = await beside(claim, `claim-ready with ${MAX_CONDITIONS} conditions, all but the last matched, over ${BIG} tasks`);
    assert.deepEqual(reason(r), [409, 'nothing_ready']);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
    assert.equal((await as('carol', 'POST', `/boards/beta/messages/${seeded.bigLast}/labels`, { set: { k63: value(63) } })).status, 200);
    const won = await beside(claim, `claim-ready with ${MAX_CONDITIONS} conditions over ${BIG} tasks, the newest of which matches all`);
    assert.deepEqual([won.status, won.body.message.id], [200, seeded.bigLast]);
    assert.ok(won.ms < LIMIT_MS, `${won.ms} ms`);
  });

  test(`the task list: filters that match nothing over ${N} tasks answer quickly`, async () => {
    for (const q of ['state=failed', 'for=carol', 'repo=none', 'channel=scan/&state=claimed']) {
      const r = await beside(() => as('bob', 'GET', `/boards/alpha/tasks?${q}`), `list ${q} over ${N} tasks`);
      assert.deepEqual([r.status, r.body.tasks.length], [200, 0], q);
      assert.ok(r.ms < LIMIT_MS, `${q}: ${r.ms} ms`);
    }
  });

  test(`the inbox: ${N} cards, ${N} blocked and ${N} stuck tasks and the seed card give all ${3 * N + 1} items, quickly`, async () => {
    const r = await beside(() => as('carol', 'GET', '/inbox'), `inbox of ${3 * N + 1} items`);
    assert.equal(r.status, 200);
    assert.equal(r.body.items.length, 3 * N + 1);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
  });

  // Last: it moves the clock.
  test(`lapses: ${N} lapsed claims are recorded by the next write in chunks of ${SWEEP_CHUNK}, and GET /meta answers meanwhile`, async () => {
    const h = (await as('bob', 'GET', '/events/head')).body.cursor;
    assert.equal((await srv.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 2000 } })).status, 200);
    const r = await beside(() => as('bob', 'POST', '/boards/beta/messages', { channel: 'lapse/post', text: 'after' }), `a post recording ${N} lapses`);
    assert.equal(r.status, 201);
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

  // After the clock moved: the next write on alpha records its SWEEP_CHUNK lapsed claims, all at the label cap.
  test(`lapses at the label cap: one chunk of ${SWEEP_CHUNK} lapsed claims with ${MAX_LABEL_BYTES} bytes of labels each is recorded by the next write, and GET /meta answers meanwhile`, async () => {
    const h = (await as('alice', 'GET', '/events/head')).body.cursor;
    const r = await beside(() => as('alice', 'POST', '/boards/alpha/messages', { channel: 'fat/post', text: 'after' }), `a post recording ${SWEEP_CHUNK} lapses with ${MAX_LABEL_BYTES} bytes of labels each`);
    assert.equal(r.status, 201);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
    const events = (await as('alice', 'GET', `/events?boards=alpha&types=task.expired&after=${h}&limit=500`)).body.events;
    assert.equal(events.length, SWEEP_CHUNK);
    assert.equal(events[0].message.labels.f63, FAT_LABELS.f63);
  });
});
