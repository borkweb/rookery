// test_cross_work.mjs — the work of the cross-board requests, counted rather than timed, as test_work.mjs counts the
// task requests (see the README, "Resource bounds"): each request runs on a store of N unrelated items, then of 10 N,
// and must read the same rows into JavaScript, through plans that scan no table.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { testServer } from './testkit.mjs';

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

// Runs `send` at N unrelated links, then at 10 N: the same rows each time, and no table scan.
async function bounded(name, send, { index } = {}) {
  const a = await work(send);
  unrelated(9 * N);
  const b = await work(send);
  assert.ok(a.res.status < 300, `${name}: ${a.res.status} ${JSON.stringify(a.res.body)}`);
  assert.deepEqual(scans([...a.plans, ...b.plans]), [], `${name}: no table scan`);
  assert.equal(b.rows, a.rows, `${name}: the rows read do not grow with unrelated links`);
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

  test('a move reads the same rows for a thread of N replies as for one of 10 N, and updates them through messages_re', async () => {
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
    assert.equal(Number(st.get("SELECT COUNT(*) AS n FROM messages WHERE re = ? AND board = 'beta'", big).n), 10 * N);
  });
});
