// test_cross_work.mjs — the work of the cross-board requests, counted rather than timed, as test_work.mjs counts the
// task requests (see the README, "Resource bounds"): each request runs on a store of N unrelated items, then of 10 N,
// and must read the same rows into JavaScript, through plans that scan no table.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { cloneTask, testServer } from './testkit.mjs';

const N = 50;

let s;
let st;
const as = (person, method, path, body) => s.req(method, path, { person, body });
const post = async (board = 'beta', person = 'alice') => (await as(person, 'POST', `/boards/${board}/messages`, { channel: 'w', text: 't' })).body.message.id;
const task = async (board = 'alpha') => (await as('alice', 'POST', `/boards/${board}/tasks`, { channel: 'q/w', text: 't' })).body.message.id;

// Runs a request with the store's trace on: its answer, the rows it read into JavaScript and every statement's plan.
async function work(send) {
  st.trace = [];
  const rows0 = st.rowsRead;
  const res = await send();
  const trace = st.trace;
  st.trace = null;
  const plans = [];
  for (const [sql, args] of trace) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/i.test(sql)) continue;
    plans.push(...st.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((p) => p.detail));
  }
  return { res, rows: st.rowsRead - rows0, plans };
}

const scans = (plans) => plans.filter((d) => /^SCAN /.test(d) && !/^SCAN (\(subquery-\d+\)|CONSTANT ROW|boards)$/.test(d));
const uses = (plans, index) => plans.some((d) => d.includes(`INDEX ${index} `) || d.includes(`INDEX ${index}`));

// n unrelated links on beta, each from and to its own message, made by bob, each with an open notice for bob.
let grown = 0;
function unrelated(n) {
  st.write(() => {
    for (let i = 0; i < n; i++, grown++) {
      const k = String(grown).padStart(8, '0');
      for (const id of [`msg_grwf${k}`, `msg_grwt${k}`]) st.run("INSERT INTO messages (id, board, channel, text, by, created_at) VALUES (?, 'beta', 'grow', 't', 'bob', 0)", id);
      st.run("INSERT INTO links (id, from_id, to_id, by, person, created_at, seen) VALUES (?, ?, ?, 'bob', 'bob', 0, 'message')", `lnk_grow${k}`, `msg_grwf${k}`, `msg_grwt${k}`);
      st.run("INSERT INTO link_notices (link_id, person, previous, after_msg, created_at) VALUES (?, 'bob', 'ready', 0, 0)", `lnk_grow${k}`);
    }
  });
}

// Runs `send` at N unrelated items, then at 10 N (grow adds 9 N): the same rows each time, and no table scan unless
// `scan` names the one table the request may walk.
async function bounded(name, send, { index, grow = () => unrelated(9 * N), scan = null } = {}) {
  const a = await work(send);
  await grow();
  const b = await work(send);
  assert.ok(a.res.status < 300, `${name}: ${a.res.status} ${JSON.stringify(a.res.body)}`);
  assert.deepEqual(scans([...a.plans, ...b.plans]).filter((d) => d !== scan), [], `${name}: no table scan`);
  assert.equal(b.rows, a.rows, `${name}: the rows read do not grow from N to 10 N`);
  if (index) assert.ok(uses(b.plans, index), `${name}: reads through ${index}: ${b.plans.join(' | ')}`);
  return b;
}

before(async () => {
  s = await testServer();
  st = s.app.store;
});
after(async () => { await s.close(); });

describe('link work (R-LINK-1 to R-LINK-8, R-INBOX-1, R-LINK-5)', () => {
  before(async () => { await s.reset(); grown = 0; unrelated(N); });

  test('a write to a message with no links probes links_to once, whatever the other links', async () => {
    await bounded('post', () => as('alice', 'POST', '/boards/beta/messages', { channel: 'w', text: 't' }), { index: 'links_to' });
  });

  test('a status change of a linked task reads its own links only, and opens their notices', async () => {
    const src = await post();
    const t = await task();
    await as('alice', 'POST', `/boards/beta/messages/${src}/links`, { to: `alpha:${t}` });
    let epoch = 0;
    const flip = async () => {
      const r = await as('bob', 'POST', `/boards/alpha/tasks/${t}/claim`, {});
      epoch = r.body.epoch;
      await as('bob', 'POST', `/boards/alpha/tasks/${t}/release`, { epoch });
      return r;
    };
    await bounded('claim', flip, { index: 'links_to' });
  });

  test('a link add, the thread view, the link list and GET /refs read only their messages\' links', async () => {
    const src = await post();
    const to = await post();
    const targets = [await post(), await post()];
    await bounded('add', () => as('alice', 'POST', `/boards/beta/messages/${src}/links`, { to: targets.pop() }), { index: 'links_pair' });
    await bounded('thread view', () => as('alice', 'GET', `/boards/beta/messages/${src}`), { index: 'links_from' });
    await bounded('link list', () => as('alice', 'GET', `/boards/beta/messages/${src}/links`), { index: 'links_from' });
    await bounded('refs', () => as('alice', 'GET', `/refs?ids=beta:${src},beta:${to}`));
  });

  test('the inbox reads this person\'s notices through link_notices_person', async () => {
    const src = await post();
    const t = await task();
    await as('alice', 'POST', `/boards/beta/messages/${src}/links`, { to: `alpha:${t}` });
    await as('bob', 'POST', `/boards/alpha/tasks/${t}/claim`, {});
    const b = await bounded('inbox', () => as('alice', 'GET', '/inbox'), { index: 'link_notices_person' });
    assert.deepEqual(b.res.body.items.map((x) => x.type), ['link', 'link'], 'alice\'s two notices, none of bob\'s');
  });
});

describe('move work (R-MOVE-1)', () => {
  before(() => s.reset());

  // n replies to `root` by alice, in one transaction.
  const replies = (root, n, tag) => st.write(() => {
    for (let i = 0; i < n; i++) st.run("INSERT INTO messages (id, board, channel, text, re, by, created_at) VALUES (?, 'alpha', 'w', 't', ?, 'alice', 0)", `msg_rply${tag}${String(i).padStart(8, '0')}`, root);
  });

  // The rows check sees a read of each reply into JavaScript. A per-reply step inside SQLite reads no row into
  // JavaScript and shows SEARCH, not SCAN, in its plan; the one form a plan shows is a correlated subquery, run again
  // for each row, so no statement of a move may have one. What neither check sees is a quadratic step that SQLite runs
  // as one uncorrelated statement, such as a self-join of the replies (see the README, "Resource bounds (B4)").
  test('a move reads the same rows for a thread of N replies as for one of 10 N, updates them through messages_re, and runs no correlated subquery', async () => {
    const small = await post('alpha');
    const big = await post('alpha');
    replies(small, N, 's');
    replies(big, 10 * N, 'b');
    const a = await work(() => as('alice', 'POST', `/boards/alpha/messages/${small}/move`, { to: 'beta' }));
    const b = await work(() => as('alice', 'POST', `/boards/alpha/messages/${big}/move`, { to: 'beta' }));
    assert.deepEqual([a.res.status, b.res.status], [200, 200]);
    assert.deepEqual(scans([...a.plans, ...b.plans]), []);
    assert.equal(b.rows, a.rows, 'the replies are not read into JavaScript');
    assert.ok(uses(b.plans, 'messages_re'), b.plans.join(' | '));
    assert.deepEqual([...a.plans, ...b.plans].filter((d) => /CORRELATED/.test(d)), [], 'no subquery runs once for each reply');
    assert.equal(Number(st.get("SELECT COUNT(*) AS n FROM messages WHERE re = ? AND board = 'beta'", big).n), 10 * N);
  });
});

describe('view work (R-VIEW-1 to R-VIEW-3, R-SEARCH-1)', () => {
  const seeded = {};
  before(async () => {
    await s.reset();
    seeded.task = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'q/g', text: 'grow' })).body.message.id;
    seeded.card = (await as('alice', 'POST', '/boards/beta/cards', { status: 'needs-decision', asked: 'a', did: 'd', question: 'q?', channel: 'c/g' })).body.message.id;
    seeded.post = await post('beta');
  });

  // 9 N each of beta's tasks, claimed tasks, open cards and posts, and N events in other threads.
  async function beta() {
    st.write(() => {
      cloneTask(st, seeded.task, 9 * N, { prefix: 'gtsk' });
      cloneTask(st, seeded.task, 9 * N, { set: { state: 'claimed', claim_by: 'bob', claim_until: 0, epoch: 1 }, prefix: 'gclm' });
      cloneTask(st, seeded.card, 9 * N, { prefix: 'gcrd' });
      cloneTask(st, seeded.post, 9 * N, { prefix: 'gpst' });
    });
    for (let i = 0; i < N; i++) await as('alice', 'POST', '/boards/beta/messages', { channel: 'w', text: 'event' });
    unrelated(9 * N);
  }

  test('counts read three aggregates through the board\'s indexes, whatever the other boards hold', async () => {
    const t = await task();
    await as('bob', 'POST', `/boards/alpha/tasks/${t}/claim`, {});
    const b = await bounded('counts', () => as('alice', 'GET', '/boards/alpha/counts'), { index: 'tasks_board_state', grow: beta });
    assert.ok(uses(b.plans, 'tasks_claims'), b.plans.join(' | '));
  });

  // Each page below reads at most limit + 1 of the rows it pages over. Between N and 10 N, what it pages over grows
  // too (the task's own thread, the links to the message, the matching messages), so a read without its LIMIT reads
  // more rows at 10 N and fails.
  const LIMIT = 5;

  test('a history page reads limit + 1 of its thread\'s events through events_root, however long the thread', async () => {
    const t = await task();
    // n events in t's own thread, after the head.
    const thread = (n) => st.write(() => {
      const head = st.head();
      for (let i = 1; i <= n; i++) st.run("INSERT INTO events (pos, type, board, actor, created_at, message_id, root_id, root_status, channel, payload) VALUES (?, 'message.reacted', 'alpha', 'alice', 0, ?, ?, 'ready', 'q/w', '{}')", head + i, t, t);
      st.setMeta('head', head + n);
    });
    thread(N);
    const b = await bounded('history', () => as('alice', 'GET', `/boards/alpha/tasks/${t}/history?limit=${LIMIT}`), { index: 'events_root (root_id=? AND pos>?)', grow: async () => { await beta(); thread(9 * N); } });
    assert.deepEqual([b.res.body.events.length, b.res.body.more], [LIMIT, true]);
  });

  test('a backlinks page reads limit + 1 of the message\'s links through links_to, however many link to it', async () => {
    const m = await post('alpha');
    // n links to m, each from its own new message on beta.
    let k = 0;
    const linksTo = (n) => st.write(() => {
      for (let i = 0; i < n; i++, k++) {
        const id = `msg_blnk${String(k).padStart(8, '0')}`;
        st.run("INSERT INTO messages (id, board, channel, text, by, created_at) VALUES (?, 'beta', 'w', 't', 'alice', 0)", id);
        st.run("INSERT INTO links (id, from_id, to_id, by, person, created_at, seen) VALUES (?, ?, ?, 'alice', 'alice', 0, 'message')", `lnk_blnk${String(k).padStart(8, '0')}`, id, m);
      }
    });
    linksTo(N);
    const b = await bounded('backlinks', () => as('alice', 'GET', `/boards/alpha/messages/${m}/backlinks?limit=${LIMIT}`), { index: 'links_to', grow: async () => { await beta(); linksTo(9 * N); } });
    assert.equal(b.res.body.backlinks.length, LIMIT);
    assert.ok(b.res.body.next);
  });

  test('search walks the messages inside SQLite and reads only limit + 1 hits into JavaScript, however many match (see the README, "Resource bounds")', async () => {
    const one = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'w', text: 'a quokka' })).body.message.id;
    const matching = (n) => st.write(() => cloneTask(st, one, n, { prefix: 'qkka' }));
    matching(N);
    const b = await bounded('search', () => as('alice', 'GET', `/search?q=quokka&limit=${LIMIT}`), { grow: async () => { await beta(); matching(9 * N); }, scan: 'SCAN messages' });
    assert.equal(b.res.body.hits.length, LIMIT);
    assert.ok(b.res.body.next);
  });
});
