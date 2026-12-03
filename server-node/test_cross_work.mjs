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
  const statements = [];
  for (const [sql, args] of trace) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/i.test(sql)) continue;
    const plan = st.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((p) => p.detail);
    plans.push(...plan);
    statements.push([sql.replace(/\s+/g, ' ').trim(), plan]);
  }
  return { res, rows: st.rowsRead - rows0, plans, statements };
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

// Every statement of a move, with its exact plan (EXPLAIN QUERY PLAN), from the token check to the answer.
const MOVE_PLANS = [
  ["SELECT person FROM tokens WHERE hash = ?", ["SEARCH tokens USING INDEX sqlite_autoindex_tokens_1 (hash=?)"]],
  ["SELECT * FROM boards WHERE name = ?", ["SEARCH boards USING INDEX sqlite_autoindex_boards_1 (name=?)"]],
  ["SELECT perm FROM grants WHERE board = ? AND (person = ? OR person = '*')", ["SEARCH grants USING COVERING INDEX sqlite_autoindex_grants_1 (board=? AND person=?)"]],
  ["SELECT 1 FROM tasks WHERE board = ? AND claim_by IS NOT NULL AND state = 'claimed' AND claim_until < ? LIMIT 1", ["SEARCH tasks USING INDEX tasks_claims (board=? AND claim_until<?)"]],
  ['SELECT 1 FROM participations WHERE board = ? AND active = 1 AND until < ? LIMIT 1', ['SEARCH participations USING COVERING INDEX participations_lapse (board=? AND until<?)']],
  ["SELECT * FROM messages WHERE id = ?", ["SEARCH messages USING INDEX sqlite_autoindex_messages_1 (id=?)"]],
  ["SELECT v.value FROM message_labels l JOIN label_values v ON v.id = l.kv WHERE l.msg = ? AND l.key = ?", ["SEARCH l USING INDEX message_labels_key (msg=? AND key=?)", "SEARCH v USING INTEGER PRIMARY KEY (rowid=?)"]],
  ["SELECT id FROM messages WHERE re = ? AND deleted = 0 AND CASE instr(by, '/') WHEN 0 THEN by ELSE substr(by, 1, instr(by, '/') - 1) END <> ? LIMIT 1", ["SEARCH messages USING INDEX messages_re (re=?)"]],
  ["SELECT id FROM links WHERE from_id = ? AND person <> ? LIMIT 1", ["SEARCH links USING INDEX links_from (from_id=?)"]],
  ["SELECT * FROM tasks WHERE id = ?", ["SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 (id=?)"]],
  ["UPDATE messages SET board = ? WHERE id = ?", ["SEARCH messages USING INDEX sqlite_autoindex_messages_1 (id=?)"]],
  ["UPDATE messages SET board = ? WHERE re = ?", ["SEARCH messages USING INDEX messages_re (re=?)"]],
  ['UPDATE hidden_replies SET board = ? WHERE root = ?', ['SEARCH hidden_replies USING INDEX hidden_replies_root (root=?)']],
  ["INSERT OR IGNORE INTO moved (id, board) VALUES (?, ?)", []],
  ["SELECT value FROM store_meta WHERE key = ?", ["SEARCH store_meta USING INDEX sqlite_autoindex_store_meta_1 (key=?)"]],
  ["INSERT INTO store_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", []],
  ["SELECT state FROM tasks WHERE id = ?", ["SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 (id=?)"]],
  ["SELECT l.key, v.value FROM message_labels l JOIN label_values v ON v.id = l.kv WHERE l.msg = ? ORDER BY l.rowid", ["SEARCH l USING INDEX message_labels_key (msg=?)", "SEARCH v USING INTEGER PRIMARY KEY (rowid=?)", "USE TEMP B-TREE FOR ORDER BY"]],
  ["INSERT INTO events (pos, type, board, actor, created_at, message_id, root_id, root_status, channel, payload, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", []],
  ["SELECT id, person, seen FROM links WHERE to_id = ?", ["SEARCH links USING INDEX links_to (to_id=?)"]],
];

describe('move work (R-MOVE-1)', () => {
  before(() => s.reset());

  // n replies to `root` by alice, in one transaction.
  const replies = (root, n, tag) => st.write(() => {
    for (let i = 0; i < n; i++) st.run("INSERT INTO messages (id, board, channel, text, re, by, created_at) VALUES (?, 'alpha', 'w', 't', ?, 'alice', 0)", `msg_rply${tag}${String(i).padStart(8, '0')}`, root);
  });

  // The rows check sees a read of each reply into JavaScript. A per-reply step inside SQLite reads no row into
  // JavaScript and shows SEARCH, not SCAN, so each statement is pinned to its exact plan (MOVE_PLANS): a subquery, a
  // self-join or another statement changes a plan or adds one, whatever the machine (see the README, "Resource bounds
  // (B4)").
  test('a move runs the same statements for a thread of N replies as for one of 10 N, each with its pinned plan, and reads the same rows', async () => {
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
    assert.deepEqual(b.statements.map(([sql]) => sql), a.statements.map(([sql]) => sql), 'the same statements at 10 N as at N');
    const pinned = new Map(MOVE_PLANS);
    for (const [sql, plan] of b.statements) assert.deepEqual([sql, plan], [sql, pinned.get(sql)], 'a statement of a move and its plan');
    assert.deepEqual([...new Set(b.statements.map(([sql]) => sql))].sort(), [...pinned.keys()].sort(), 'every pinned statement runs');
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

  // Each page below must read the same rows at N and 10 N. Between N and 10 N, what it pages over grows
  // too (the task's own thread, the links to the message, the matching messages), so a read without its LIMIT reads
  // more rows at 10 N and fails.
  const LIMIT = 5;

  test('a history page reads the same rows through events_root, however long the thread', async () => {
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

  test('a backlinks page reads the same rows through links_to, however many link to it', async () => {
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

  test('search walks the messages inside SQLite and reads the same rows into JavaScript, however many match (see the README, "Resource bounds")', async () => {
    const one = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'w', text: 'a quokka' })).body.message.id;
    const matching = (n) => st.write(() => cloneTask(st, one, n, { prefix: 'qkka' }));
    matching(N);
    const b = await bounded('search', () => as('alice', 'GET', `/search?q=quokka&limit=${LIMIT}`), { grow: async () => { await beta(); matching(9 * N); }, scan: 'SCAN messages' });
    assert.equal(b.res.body.hits.length, LIMIT);
    assert.ok(b.res.body.next);
  });
});
