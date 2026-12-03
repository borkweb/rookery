// test_task_bounds.mjs — the resource bounds of the task routes (the B3 brief's first ruling; see the README, "Resource
// bounds"). Each input whose size or count drives the work of one request is tested at its bound, over HTTP, against a
// server in its own process, with a GET /meta sent while the request runs. The board is seeded in SQL before that
// server starts, because seeding 10,000 tasks over HTTP would take minutes.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { MAX_CONDITIONS } from './lib/api/tasks.mjs';
import { MAX_PROOF_ITEMS } from './lib/proof.mjs';
import { MAX_NEEDS, MAX_NEEDS_WALK, MAX_WAITERS, SWEEP_CHUNK } from './lib/tasks.mjs';
import { client, CONTROL, scratchDir, sleep, spawnServer, start, testModeConfig } from './testkit.mjs';

const N = 10000; // tasks on the board for the scans
const LIMIT_MS = 250; // the answer and the GET /meta beside it
const URL_PROOF = [{ kind: 'url', url: 'https://ci.example.test/1' }];
const T0 = Date.parse('2030-01-01T00:00:00.000Z'); // the reset clock

let dir;
let srv;
const seeded = {};

let serial = 0;
// Copies the task `src` (message and task rows) n times with the task columns in `set`. Returns the new IDs.
function clone(store, src, n, set = {}, channel = null) {
  const m = store.get('SELECT * FROM messages WHERE id = ?', src);
  const t = store.get('SELECT * FROM tasks WHERE id = ?', src);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = `msg_seed${(serial++).toString(36).padStart(8, '0')}`;
    const labels = JSON.parse(m.labels);
    if (set.state) labels['board.task'] = set.state;
    store.run('INSERT INTO messages (id, board, channel, text, by, labels, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, m.board, channel ?? m.channel, m.text, m.by, JSON.stringify(labels), m.created_at);
    const row = { ...t, ...set, id };
    delete row.seq;
    const cols = Object.keys(row);
    store.run(`INSERT INTO tasks (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((c) => row[c]));
    ids.push(id);
  }
  return ids;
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
    // N ready tasks in scan/ that no condition matches.
    const scan = await task({ channel: 'scan/x', labels: { team: 'a' } });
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
      clone(st, blocked, N, { state: 'blocked', block_kind: 'person', reason: 'q' });
      const opens = clone(st, blocked, 99, { state: 'ready' }, 'inbox/n');
      const failed = clone(st, blocked, 1, { state: 'failed', reason: 'x' }, 'inbox/f');
      const stuck = clone(st, blocked, N, { state: 'waiting', bad_needs: 1 }, 'inbox/s');
      for (const id of stuck) [...opens, ...failed].forEach((x, i) => st.run('INSERT INTO task_needs (task, pos, need, bad) VALUES (?, ?, ?, ?)', id, i, x, i === 99 ? 1 : 0));
      const m = st.get('SELECT * FROM messages WHERE id = ?', card);
      for (let i = 0; i < N; i++) {
        st.run('INSERT INTO messages (id, board, channel, text, by, labels, blocks, created_at, inbox_for) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          `msg_card${i.toString(36).padStart(8, '0')}`, m.board, m.channel, m.text, m.by, m.labels, m.blocks, m.created_at, 'carol');
      }
    });
    Object.assign(seeded, { need, chainHead, pointer, lapsing, failNeed });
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
async function beside(send, what = 'request') {
  const t = Date.now();
  const main = send().then((r) => ({ ...r, ms: Date.now() - t }));
  await sleep(20);
  const m = Date.now();
  const meta = await srv.req('GET', '/meta', { version: null, signal: AbortSignal.timeout(30000) }).then((r) => ({ status: r.status, ms: Date.now() - m }));
  const r = await main;
  process.stdout.write(`${what}: ${r.status} in ${r.ms} ms; GET /meta ${meta.ms} ms\n`);
  assert.equal(meta.status, 200);
  assert.ok(meta.ms < LIMIT_MS, `GET /meta took ${meta.ms} ms`);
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

  test(`claim-ready: ${MAX_CONDITIONS + 1} conditions is 400 usage; ${MAX_CONDITIONS} over ${N} ready tasks that do not match answer quickly`, async () => {
    const labels = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v']));
    assert.deepEqual(reason(await as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: labels(MAX_CONDITIONS + 1) })), [400, 'usage']);
    const r = await beside(() => as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: labels(MAX_CONDITIONS) }), `claim-ready with ${MAX_CONDITIONS} conditions over ${N} tasks`);
    assert.deepEqual(reason(r), [409, 'nothing_ready']);
    assert.ok(r.ms < LIMIT_MS, `${r.ms} ms`);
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
});
