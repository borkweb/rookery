// test_work.mjs — the work of the bounded task requests, counted rather than timed, so that it holds on any machine
// (see the README, "Resource bounds"). Each request runs on a board of N items, then of 10 N. Two counts:
//   - the query plan of every statement the request runs (EXPLAIN QUERY PLAN): each must reach its rows through the
//     named index, and none may scan a table. The store runs no ANALYZE, so a plan does not depend on the table's size.
//   - the rows the request reads into JavaScript (Store.rowsRead). This is not the rows SQLite reads to find them: an
//     index range that matches nothing reads its entries and returns none. The plans cover that part.
// The board grows between the two runs, in the shapes each request reads and in unrelated waiting and ready tasks, so
// that work over the whole board shows in the rows or in the plan. bounds_tasks.mjs times the same requests at full
// size.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { MAX_CONDITIONS } from './lib/api/tasks.mjs';
import { cloneTask, testServer } from './testkit.mjs';

const N = 50; // small: the plans do not depend on the size, and the board grows to 10 N inside a test
const CONDITIONS = Object.fromEntries(Array.from({ length: MAX_CONDITIONS }, (_, i) => [`k${i}`, `v${i}`]));
const SCAN_LABELS = Object.fromEntries(Object.entries(CONDITIONS).slice(0, -1));
const URL_PROOF = [{ kind: 'url', url: 'https://ci.example.test/1' }];

let s;
let st;
const seeded = {};
const as = (person, method, path, body) => s.req(method, path, { person, body });
const task = async (body, person = 'alice', board = 'alpha') => (await as(person, 'POST', `/boards/${board}/tasks`, { text: 't', ...body })).body.message.id;

// Runs a request with the store's trace on. Returns its answer, the rows it read into JavaScript and the plan of every
// statement it ran.
async function work(send) {
  st.trace = [];
  const rows0 = st.rowsRead;
  const res = await send();
  const trace = st.trace;
  st.trace = null;
  const rows = st.rowsRead - rows0;
  const plans = [];
  for (const [sql, args] of trace) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/i.test(sql)) continue;
    plans.push(...st.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((p) => p.detail));
  }
  return { res, rows, plans };
}

// A plan row that reads a whole table. A subquery's own result, a constant row and the boards table (one row for each
// board of the config) are not data that grows.
const scans = (plans) => plans.filter((d) => /^SCAN /.test(d) && !/^SCAN (\(subquery-\d+\)|CONSTANT ROW|boards)$/.test(d));
const uses = (plans, index) => plans.some((d) => d.includes(`INDEX ${index} `));

// Adds 9 N more of each seeded shape, so the board holds 10 N. Each N is its own transaction, with a turn of the event
// loop between, so the seeding never holds the loop for long: a server that the test reaches over a kept-alive
// connection would close it after 5 s idle, and the next request would fail.
async function grow() {
  for (let i = 0; i < 9; i++) {
    st.write(() => {
      cloneTask(st, seeded.scan, N, { prefix: 'scan' });
      cloneTask(st, seeded.card, N, { prefix: 'card' });
      cloneTask(st, seeded.blocked, N, { set: { state: 'blocked', block_kind: 'person', reason: 'q' }, prefix: 'blkd' });
      stuckTasks(N);
      // Unrelated tasks on alpha: N waiting on another open task, and N ready.
      waitOn(seeded.other, N);
      cloneTask(st, seeded.ready, N, { prefix: 'redy' });
    });
    await new Promise((r) => setImmediate(r));
  }
}

// n waiting tasks on alpha that wait on `need`.
const waitOn = (need, n) => cloneTask(st, seeded.waiter, n, { set: { state: 'waiting' }, prefix: 'wait' }).forEach((w) => st.run('INSERT INTO task_needs (task, pos, need) VALUES (?, 0, ?)', w, need));

// n tasks of carol's on beta that wait on 100 needs, the last of which failed, with the marks the server keeps. The
// first copy's need links are written one by one, and each other copy's in one statement from the first's.
function stuckTasks(n) {
  const [first, ...rest] = cloneTask(st, seeded.blocked, n, { set: { state: 'waiting', bad_needs: 1 }, channel: 'inbox/s', prefix: 'stck' });
  seeded.needs.forEach((x, i) => st.run('INSERT INTO task_needs (task, pos, need, bad) VALUES (?, ?, ?, ?)', first, i, x, i === 99 ? 1 : 0));
  for (const id of rest) st.run('INSERT INTO task_needs (task, pos, need, bad) SELECT ?, pos, need, bad FROM task_needs WHERE task = ? ORDER BY pos', id, first);
}

before(async () => {
  s = await testServer();
  st = s.app.store;
  seeded.scan = await task({ channel: 'scan/x', labels: SCAN_LABELS });
  assert.equal((await as('alice', 'POST', '/boards/alpha/messages', { channel: 'carrier', text: 'x', labels: { k63: 'v63' } })).status, 201);
  seeded.blocked = await task({ channel: 'inbox/b' }, 'carol', 'beta');
  seeded.card = (await as('carol', 'POST', '/boards/beta/cards', { channel: 'inbox/c', status: 'needs-decision', asked: 'a', did: 'd', question: 'q?' })).body.message.id;
  seeded.small = await task({ channel: 'fan/need' });
  seeded.large = await task({ channel: 'fan/need' });
  seeded.failSmall = await task({ channel: 'fan/need' });
  seeded.failLarge = await task({ channel: 'fan/need' });
  seeded.other = await task({ channel: 'fan/other' });
  seeded.ready = await task({ channel: 'fan/ready' });
  seeded.waiter = await task({ channel: 'fan/w', needs: [seeded.small] });
  st.write(() => {
    cloneTask(st, seeded.scan, N - 1, { prefix: 'scan' });
    cloneTask(st, seeded.card, N - 1, { prefix: 'card' });
    st.run("UPDATE tasks SET state = 'blocked', block_kind = 'person', reason = 'q' WHERE id = ?", seeded.blocked);
    cloneTask(st, seeded.blocked, N - 1, { set: { state: 'blocked', block_kind: 'person', reason: 'q' }, prefix: 'blkd' });
    seeded.needs = [
      ...cloneTask(st, seeded.blocked, 99, { set: { state: 'ready', block_kind: null, reason: null }, channel: 'inbox/n', prefix: 'need' }),
      ...cloneTask(st, seeded.blocked, 1, { set: { state: 'failed', reason: 'x', block_kind: null }, channel: 'inbox/f', prefix: 'fail' }),
    ];
    stuckTasks(N);
    // N / 2 waiters on each small need and 10 times as many on each large one.
    waitOn(seeded.small, N / 2 - 1);
    waitOn(seeded.large, 5 * N);
    waitOn(seeded.failSmall, N / 2);
    waitOn(seeded.failLarge, 5 * N);
  });
});

after(async () => { await s.close(); });

describe('the work of one request, at N and at 10 N', () => {
  const at = {};

  test('at N: claim-ready, the task list, the inbox and a completion', async () => {
    at.n = await measure(seeded.small, seeded.failSmall, N / 2);
  });

  test('at 10 N: the same requests use the same indexes, scan no table, and read the same rows, except the inbox, whose answer lists every item', async (t) => {
    const t0 = Date.now();
    await grow();
    t.diagnostic(`grew the board in ${Date.now() - t0} ms`);
    const ten = await measure(seeded.large, seeded.failLarge, 5 * N);
    for (const k of Object.keys(ten)) {
      const [one, big] = [at.n[k], ten[k]];
      t.diagnostic(`${k}: ${one.rows} rows at N, ${big.rows} at 10 N`);
      assert.deepEqual(scans(big.plans), [], `${k} scans a table: ${scans(big.plans).join(' | ')}`);
      for (const index of big.indexes) assert.ok(uses(big.plans, index), `${k} does not use ${index}: ${big.plans.join(' | ')}`);
      if (k === 'claimReady' || k === 'claimFound') {
        // The scan starts from the shortest list, one condition's messages, and not from the board's ready tasks.
        assert.ok(big.plans.some((d) => /^SEARCH d USING (COVERING )?INDEX message_labels_kv \(kv=\?/.test(d)), `claim-ready does not start from a condition's messages: ${big.plans.join(' | ')}`);
      }
      if (['complete', 'fail', 'reopen'].includes(k)) {
        // The waiters of a need are found from the need (task_needs_need), never from the board's tasks.
        assert.deepEqual(big.plans.filter((d) => d.includes('tasks_board_state')), [], `${k} reads the board's tasks: ${big.plans.join(' | ')}`);
        assert.ok(big.plans.some((d) => /INDEX task_needs_need \(need=\?\)/.test(d)), `${k} does not find the waiters by their need: ${big.plans.join(' | ')}`);
      }
      if (k === 'inbox') {
        // Every item is in the answer, and each costs the same few rows: no stuck task reads its 100 needs.
        assert.deepEqual([one.items, big.items], [3 * N, 3 * 10 * N]);
        assert.ok(big.rows <= 3 * big.items, `the inbox read ${big.rows} rows for ${big.items} items`);
        assert.ok((big.rows - one.rows) <= 3 * (big.items - one.items), `the inbox read ${big.rows - one.rows} more rows for ${big.items - one.items} more items`);
      } else if (k === 'complete') {
        // A completion reads each waiter it readies once, and a few rows more.
        assert.ok(big.rows <= 12 * one.rows, `readying ${5 * N} waiters read ${big.rows} rows; ${N / 2} read ${one.rows}`);
      } else if (k === 'claimFound') {
        // The claim of the run at N is still open, and costs the run at 10 N a row or two more.
        assert.ok(big.rows <= one.rows + 5, `${k} read ${one.rows} rows over N and ${big.rows} over 10 N`);
      } else {
        assert.equal(big.rows, one.rows, `${k} read ${one.rows} rows over N and ${big.rows} over 10 N`);
      }
    }
  });
});

// The requests whose work is counted. Each returns its plans, its rows and the indexes it must use.
async function measure(need, failing, waiters) {
  const out = {};
  const claim = await work(() => as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: CONDITIONS }));
  assert.deepEqual([claim.res.status, claim.res.body.reason], [409, 'nothing_ready']);
  // The candidate lists are counted with message_labels_kv and tasks_ready_single (the ready single tasks, R-SHARE-5),
  // and the scan starts from the shortest, the 64th condition's one message, with one message_labels_kv probe for each
  // other condition.
  out.claimReady = { ...claim, indexes: ['message_labels_kv', 'tasks_ready_single'] };
  // The newest ready task in scan/ gains the 64th pair, so it is the one task that matches all 64, and claim-ready finds
  // and claims it.
  const newest = st.get("SELECT t.id FROM tasks t JOIN messages m ON m.id = t.id WHERE m.channel = 'scan/x' AND t.state = 'ready' ORDER BY t.seq DESC LIMIT 1").id;
  assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${newest}/labels`, { set: { k63: 'v63' } })).status, 200);
  const found = await work(() => as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'scan/', labels: CONDITIONS }));
  assert.deepEqual([found.res.status, found.res.body.message?.id], [200, newest]);
  out.claimFound = { ...found, indexes: ['message_labels_kv'] };
  // Each list filter reads the board's tasks through tasks_board_state (board=?): one index range, the length of the
  // board, inside SQLite (see the README). It returns no row here.
  for (const q of ['state=failed', 'for=carol', 'repo=none', 'channel=scan/&state=blocked']) {
    const r = await work(() => as('bob', 'GET', `/boards/alpha/tasks?${q}`));
    assert.deepEqual([r.res.status, r.res.body.tasks.length], [200, 0], q);
    out[`list ${q}`] = { ...r, indexes: ['tasks_board_state'] };
  }
  const inbox = await work(() => as('carol', 'GET', '/inbox'));
  assert.equal(inbox.res.status, 200);
  out.inbox = { ...inbox, items: inbox.res.body.items.length, indexes: ['messages_inbox', 'tasks_owner_state'] };
  const c = (await as('bob', 'POST', `/boards/alpha/tasks/${need}/claim`, {})).body;
  const done = await work(() => as('bob', 'POST', `/boards/alpha/tasks/${need}/complete`, { epoch: c.epoch, token: c.token, proof: URL_PROOF }));
  assert.equal(done.res.status, 200);
  assert.equal(Number(st.get("SELECT COUNT(*) AS n FROM task_needs n JOIN tasks w ON w.id = n.task WHERE n.need = ? AND w.state = 'ready'", need).n), waiters);
  out.complete = { ...done, indexes: ['task_needs_need', 'tasks_claims'] };
  // Failing a need marks its waiters stuck, and reopening it clears the marks: each one update for all the waiters.
  const f = (await as('bob', 'POST', `/boards/alpha/tasks/${failing}/claim`, {})).body;
  const failed = await work(() => as('bob', 'POST', `/boards/alpha/tasks/${failing}/fail`, { epoch: f.epoch, token: f.token, reason: 'broke' }));
  assert.equal(failed.res.status, 200);
  assert.equal(Number(st.get('SELECT COUNT(*) AS n FROM task_needs WHERE need = ? AND bad = 1', failing).n), waiters);
  out.fail = { ...failed, indexes: ['task_needs_need'] };
  const reopened = await work(() => as('alice', 'POST', `/boards/alpha/tasks/${failing}/reopen`, {}));
  assert.equal(reopened.res.status, 200);
  assert.equal(Number(st.get('SELECT COUNT(*) AS n FROM task_needs WHERE need = ? AND bad = 1', failing).n), 0);
  out.reopen = { ...reopened, indexes: ['task_needs_need'] };
  return out;
}
