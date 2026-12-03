// bounds_cross.mjs — the resource bounds of the cross-board routes (B4), timed at full size, as bounds_tasks.mjs times
// the task routes (see the README, "Resource bounds"). test_cross_work.mjs counts the work of the same requests. No
// assertion here is a fixed number of milliseconds, except a hang guard of 5 s:
//   - each timed case is the median of 3 runs, set against a baseline in the same run, the median of 5 runs of the
//     same request at a tenth of the size, within 15 times;
//   - a batch runs its ops one by one with a turn of the event loop between, so a GET /meta beside a batch of
//     maxBatchOps ops must answer in under half of the batch's time;
//   - every other GET /meta sent beside a request must answer.
// Each request goes over HTTP to a server in its own process; the store is seeded in SQL before that server starts.
// npm run test:bounds runs it after bounds_tasks.mjs, one file at a time.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { MAX_LINKS } from './lib/links.mjs';
import { client, CONTROL, scratchDir, sleep, spawnServer, start, testModeConfig } from './testkit.mjs';

const HANG_MS = 5000;
const FLOOR_MS = 10;
const BASE_RUNS = 5;
const CASE_RUNS = 3;
const LIMIT = 15;
const SEARCH_N = 100000; // messages in the store for search at full size; the baseline has a tenth
const COUNT_N = 100000; // tasks on the board for counts
const REPLIES = 10000; // replies of a moved thread
const EVENTS = 10000; // events of a task's thread, for history
const ALL = ['read', 'write', 'claim', 'resolve', 'manage'];
const BOARDS = ['alpha', 'beta', 'big', 'small'].map((name) => ({ name, title: name, team: 't', grants: { alice: ALL, bob: ALL } }));

let dir;
let srv;
const seeded = {};

// Inserts n copies of the message `src` with ids msg_<prefix><i>, on `board`, with `set` columns, in one statement.
function copies(st, src, n, prefix, set = {}) {
  const cols = { board: 'm.board', channel: 'm.channel', text: 'm.text', text_fold: 'm.text_fold', re: 'm.re', by: 'm.by', created_at: 'm.created_at' };
  const params = [];
  for (const [k, v] of Object.entries(set)) { cols[k] = '?'; params.push(v); }
  st.run(
    `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
     INSERT INTO messages (id, ${Object.keys(cols).join(', ')}) SELECT printf('msg_%s%08d', ?, i), ${Object.values(cols).join(', ')} FROM c, messages m WHERE m.id = ? ORDER BY i`,
    n, prefix, ...params, src,
  );
}

// n ready tasks on `board`, copies of the task `src`, in three statements (message, labels, task row).
function tasks(st, src, n, prefix, board) {
  const top = Number(st.get('SELECT MAX(seq) AS s FROM messages').s);
  copies(st, src, n, prefix, { board });
  const m = st.get('SELECT seq FROM messages WHERE id = ?', src);
  st.run('INSERT INTO message_labels (msg, key, kv) SELECT n.seq, l.key, l.kv FROM messages n, message_labels l WHERE n.seq > ? AND l.msg = ? ORDER BY n.seq, l.rowid', top, m.seq);
  const t = st.get('SELECT * FROM tasks WHERE id = ?', src);
  const cols = Object.keys(t).filter((c) => c !== 'seq' && c !== 'id' && c !== 'board');
  st.run(`INSERT INTO tasks (id, board, ${cols.join(', ')}) SELECT n.id, ?, ${cols.map((c) => `t.${c}`).join(', ')} FROM messages n, tasks t WHERE n.seq > ? AND t.id = ? ORDER BY n.seq`, board, top, src);
}

// n links to `target`, each from its own new message on beta, made by alice.
function linksTo(st, target, n, prefix) {
  const src = st.get("SELECT id FROM messages WHERE board = 'beta' AND re IS NULL ORDER BY seq LIMIT 1").id;
  copies(st, src, n, prefix);
  st.run(`INSERT INTO links (id, from_id, to_id, by, person, created_at, seen)
          SELECT 'lnk_' || substr(id, 5), id, ?, 'alice', 'alice', 0, 'ready' FROM messages WHERE id LIKE ? ORDER BY seq`, target, `msg_${prefix}%`);
}

// n events of the thread `root` on alpha, after the head; the head moves past them.
function events(st, root, n) {
  const head = Number(st.meta('head', '0'));
  st.run(
    `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
     INSERT INTO events (pos, type, board, actor, created_at, message_id, root_id, root_status, channel, payload, message)
     SELECT ? + i, 'message.reacted', 'alpha', 'alice', 0, ?, ?, 'ready', 'q/h', '{}', NULL FROM c`,
    n, head, root, root,
  );
  st.setMeta('head', head + n);
}

async function seed(fn) {
  const s = await start(testModeConfig(dir.dir));
  try { await fn(s); } finally { await s.close(); }
}

async function serve() {
  srv = await spawnServer(testModeConfig(dir.dir), join(dir.dir, 'bounds.json'));
  srv.req = client(srv.url);
}

async function stop() {
  const gone = new Promise((r) => { if (srv.child.exitCode !== null) r(); else srv.child.once('exit', r); });
  srv.child.kill('SIGTERM');
  const timer = setTimeout(() => srv.child.kill('SIGKILL'), 3000);
  await gone;
  clearTimeout(timer);
  srv = null;
}

before(async () => {
  dir = scratchDir();
  await seed(async (s) => {
    assert.equal((await s.reset({ boards: BOARDS })).status, 200);
    const as = (method, path, body, person = 'alice') => s.req(method, path, { person, body });
    const post = async (board, text, channel = 's') => (await as('POST', `/boards/${board}/messages`, { channel, text })).body.message.id;
    const task = async (board = 'alpha', channel = 'q/b') => (await as('POST', `/boards/${board}/tasks`, { channel, text: 't' })).body.message.id;
    const st = s.app.store;
    await post('beta', 'a link source');
    // Link fan-out: CASE_RUNS targets with MAX_LINKS links each, BASE_RUNS with a tenth as many.
    seeded.fanCase = [];
    seeded.fanBase = [];
    for (let i = 0; i < CASE_RUNS; i++) seeded.fanCase.push(await task('alpha', 'fan/c'));
    for (let i = 0; i < BASE_RUNS; i++) seeded.fanBase.push(await task('alpha', 'fan/b'));
    // Moves: CASE_RUNS threads of REPLIES replies, BASE_RUNS of a tenth as many.
    seeded.moveCase = [];
    seeded.moveBase = [];
    for (let i = 0; i < CASE_RUNS; i++) seeded.moveCase.push(await post('alpha', 'big thread', 'mv/c'));
    for (let i = 0; i < BASE_RUNS; i++) seeded.moveBase.push(await post('alpha', 'small thread', 'mv/b'));
    const reply = (await as('POST', `/boards/alpha/messages/${seeded.moveCase[0]}/replies`, { text: 'r' })).body.message.id;
    // Counts: COUNT_N tasks on big, a tenth as many on small.
    const big = await task('big');
    const small = await task('small');
    // History: a task whose thread has EVENTS events, and one with a tenth as many.
    seeded.histCase = await task('alpha', 'h/c');
    seeded.histBase = await task('alpha', 'h/b');
    st.write(() => {
      seeded.fanCase.forEach((t, i) => linksTo(st, t, MAX_LINKS, `fc${i}`));
      seeded.fanBase.forEach((t, i) => linksTo(st, t, MAX_LINKS / 10, `fb${i}`));
      seeded.moveCase.forEach((m, i) => copies(st, reply, i === 0 ? REPLIES - 1 : REPLIES, `mc${i}`, { re: m }));
      seeded.moveBase.forEach((m, i) => copies(st, reply, REPLIES / 10, `mb${i}`, { re: m }));
      tasks(st, big, COUNT_N - 1, 'bigt', 'big');
      tasks(st, small, COUNT_N / 10 - 1, 'smlt', 'small');
    });
    st.write(() => {
      events(st, seeded.histCase, EVENTS);
      events(st, seeded.histBase, EVENTS / 10);
    });
  });
  await serve();
});

after(async () => {
  if (srv) await stop();
  dir.cleanup();
});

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

function within(what, cases, bases, k = LIMIT) {
  const [c, b] = [median(cases.map((r) => r.ms)), median(bases.map((r) => r.ms))];
  process.stdout.write(`${what}: median ${c} ms against a baseline of ${b} ms (${(c / Math.max(b, FLOOR_MS)).toFixed(1)}x; at most ${k}x)\n`);
  assert.ok(c <= k * Math.max(b, FLOOR_MS), `${what}: ${c} ms is more than ${k} times the baseline of ${b} ms`);
}

const as = (person, method, path, body) => srv.req(method, path, { person, body });
let key = 0;

async function runs(n, what, send, check = (r) => assert.ok(r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`)) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const r = await beside(() => send(i), what);
    check(r);
    out.push(r);
  }
  return out;
}

describe('the bounds of the cross-board requests', () => {
  // A batch's work is its ops, each one request's work, so it is linear in the op count, which maxBatchOps caps
  // (test_batch.mjs). This shows that dependsOn adds nothing that grows faster: maxBatchOps ops that each name every
  // op before them (4,950 indexes) against the same ops with no dependsOn.
  test('a batch of maxBatchOps posts, each with dependsOn naming every op before it, costs at most 15 times the same posts without dependsOn, and GET /meta answers between its ops', async () => {
    const most = (await as('alice', 'GET', '/meta')).body.limits.maxBatchOps;
    const ops = (deps) => Array.from({ length: most }, (_, i) => ({ op: 'message.post', board: 'alpha', idempotencyKey: `bt${key++}`, body: { channel: 'batch', text: 'from a batch' }, ...(deps ? { dependsOn: Array.from({ length: i }, (__, d) => d) } : {}) }));
    const ok = (r) => assert.deepEqual([r.status, r.body.results.filter((x) => x.status === 201).length], [200, most]);
    const bases = await runs(BASE_RUNS, `a batch of ${most} posts`, () => as('alice', 'POST', '/batch', { ops: ops(false) }), ok);
    const cases = await runs(CASE_RUNS, `a batch of ${most} posts with every dependsOn`, () => as('alice', 'POST', '/batch', { ops: ops(true) }), ok);
    within(`a batch of ${most} posts with every dependsOn`, cases, bases);
    const meta = median(cases.map((r) => r.metaMs));
    assert.ok(meta < median(cases.map((r) => r.ms)) / 2, `GET /meta took ${meta} ms beside a batch of ${median(cases.map((r) => r.ms))} ms`);
  });

  test(`link fan-out: a claim of a task with ${MAX_LINKS} links (MAX_LINKS) opens their notices at most 15 times as slowly as one with ${MAX_LINKS / 10}`, async () => {
    const claim = (ts) => (i) => as('bob', 'POST', `/boards/alpha/tasks/${ts[i]}/claim`, {});
    const bases = await runs(BASE_RUNS, `a claim opening ${MAX_LINKS / 10} notices`, claim(seeded.fanBase));
    const cases = await runs(CASE_RUNS, `a claim opening ${MAX_LINKS} notices`, claim(seeded.fanCase));
    within(`a claim opening ${MAX_LINKS} notices`, cases, bases);
  });

  test(`a move of a thread of ${REPLIES} replies costs at most 15 times one of ${REPLIES / 10}`, async () => {
    const move = (ms) => (i) => as('alice', 'POST', `/boards/alpha/messages/${ms[i]}/move`, { to: 'beta' });
    const bases = await runs(BASE_RUNS, `a move of ${REPLIES / 10} replies`, move(seeded.moveBase));
    const cases = await runs(CASE_RUNS, `a move of ${REPLIES} replies`, move(seeded.moveCase));
    within(`a move of ${REPLIES} replies`, cases, bases);
  });

  test(`counts of a board of ${COUNT_N} tasks cost at most 15 times those of ${COUNT_N / 10}`, async () => {
    const bases = await runs(BASE_RUNS, `counts of ${COUNT_N / 10} tasks`, () => as('alice', 'GET', '/boards/small/counts'));
    const cases = await runs(CASE_RUNS, `counts of ${COUNT_N} tasks`, () => as('alice', 'GET', '/boards/big/counts'));
    assert.equal(cases[0].body.tasks.ready, COUNT_N);
    within(`counts of ${COUNT_N} tasks`, cases, bases);
  });

  test(`a history page of 100 events, first and deep, in a thread of ${EVENTS} events costs at most 15 times one in a thread of ${EVENTS / 10}`, async () => {
    const deepAfter = async (t) => (await as('alice', 'GET', `/boards/alpha/tasks/${t}/history?limit=500`)).body.cursor;
    const after = { [seeded.histBase]: await deepAfter(seeded.histBase), [seeded.histCase]: await deepAfter(seeded.histCase) };
    const page = (t, deep) => () => as('alice', 'GET', `/boards/alpha/tasks/${t}/history?limit=100${deep ? `&after=${after[t]}` : ''}`);
    for (const deep of [false, true]) {
      const bases = await runs(BASE_RUNS, `a history page in ${EVENTS / 10} events${deep ? ', after 500' : ''}`, page(seeded.histBase, deep));
      const cases = await runs(CASE_RUNS, `a history page in ${EVENTS} events${deep ? ', after 500' : ''}`, page(seeded.histCase, deep));
      assert.equal(cases[0].body.events.length, 100);
      within(`a history page in ${EVENTS} events${deep ? ', after 500' : ''}`, cases, bases);
    }
  });

  // Last: on a store of its own, since a search walks every message of the store. It serves SEARCH_N / 10 messages,
  // then stops the server, grows the store tenfold and serves it again.
  test(`search: a q of 200 characters that matches nothing walks ${SEARCH_N} messages at most 15 times as slowly as ${SEARCH_N / 10}, and a page of 500 hits costs at most 15 times one of 50`, async () => {
    await stop();
    dir.cleanup();
    dir = scratchDir();
    await seed(async (s) => {
      assert.equal((await s.reset({ boards: BOARDS })).status, 200);
      const plain = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 's', text: 'nothing to find here' } })).body.message.id;
      s.app.store.write(() => copies(s.app.store, plain, SEARCH_N / 10 - 1, 'srch'));
    });
    await serve();
    const q = encodeURIComponent('z'.repeat(200));
    const none = () => as('alice', 'GET', `/search?q=${q}`);
    const hits = (limit) => () => as('alice', 'GET', `/search?q=nothing&limit=${limit}`);
    const nb = await runs(BASE_RUNS, `a search with no hit over about ${SEARCH_N / 10} messages`, none);
    const hb = await runs(BASE_RUNS, 'a search page of 50 hits', hits(50));
    const hc = await runs(CASE_RUNS, 'a search page of 500 hits', hits(500), (r) => assert.equal(r.body.hits.length, 500));
    within('a search page of 500 hits', hc, hb);
    await stop();
    await seed(async (s) => {
      const st = s.app.store;
      const plain = st.get("SELECT id FROM messages WHERE id LIKE 'msg_srch%' LIMIT 1").id;
      st.write(() => { for (let i = 0; i < 9; i++) copies(st, plain, SEARCH_N / 10, `sr${i}x`); });
    });
    await serve();
    const nc = await runs(CASE_RUNS, `a search with no hit over about ${SEARCH_N} messages`, none);
    within(`a search with no hit over about ${SEARCH_N} messages`, nc, nb);
  });
});
