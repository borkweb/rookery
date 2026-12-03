// test_work_shared.mjs — the work of the requests that shared tasks change, counted as test_work.mjs counts it (S26):
// each request runs on a board of N shared tasks, then of 10 N; it must reach its rows through the named indexes, scan
// no table, and read the same rows into JavaScript at both sizes. The requests: claim-ready with ready shared tasks
// before the one single task (R-SHARE-5), the lazy state filter of the task list and the counts (R-SHARE-3), the
// sweep that records one lapsed participation (R-SHARE-11), and the channel page and channel list that count out
// hidden replies (R-SHARE-15).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CONTROL, cloneTask, testServer } from './testkit.mjs';

const N = 50;
const URL_PROOF = [{ kind: 'url', url: 'https://ci.example.test/1' }];

let s;
let st;
const seeded = {};
const as = (person, method, path, body) => s.req(method, path, { person, body });
const advance = (ms) => s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms } });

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

const scans = (plans) => plans.filter((d) => /^SCAN /.test(d) && !/^SCAN (\(subquery-\d+\)|CONSTANT ROW|boards)$/.test(d));
const uses = (plans, index) => plans.some((d) => d.includes(`INDEX ${index} `) || d.includes(`INDEX ${index}(`));

// n copies of the ready shared task `src`, each with a copy of its one participation: ready shared tasks with an
// active participation, before any single task that comes after them.
function cloneShared(src, n) {
  const p = st.get('SELECT * FROM participations WHERE task = ?', src);
  for (const id of cloneTask(st, src, n, { prefix: 'shrd' })) {
    st.run('INSERT INTO participations (task, board, epoch, by_actor, until, lease_ms, checkout, token_hash, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)', id, p.board, p.epoch, p.by_actor, p.until, p.lease_ms, p.checkout, p.token_hash);
  }
}

// n replies of the blind root, each hidden from dave: copies of its hidden reply.
function cloneHidden(root, n) {
  const r = st.get('SELECT * FROM messages WHERE re = ? ORDER BY seq LIMIT 1', root);
  const h = st.get('SELECT * FROM hidden_replies WHERE id = ?', r.id);
  for (let i = 0; i < n; i++) {
    const id = `msg_hide${String(seeded.hid++).padStart(8, '0')}`;
    st.run('INSERT INTO messages (id, board, channel, text, text_fold, re, by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, r.board, r.channel, r.text, r.text_fold, r.re, r.by, r.created_at);
    st.run('INSERT INTO hidden_replies (id, root, board, author_person, owner_person) VALUES (?, ?, ?, ?, ?)', id, h.root, h.board, h.author_person, h.owner_person);
  }
}

before(async () => {
  s = await testServer();
  st = s.app.store;
  await s.reset();
  seeded.hid = 0;
  // A ready shared task with one long participation; its copies fill sw/s.
  seeded.shared = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'sw/s', text: 't', participation: 'shared', max: 5 })).body.message.id;
  assert.equal((await as('bob', 'POST', `/boards/alpha/tasks/${seeded.shared}/join`, { leaseMs: 86400000 })).status, 200);
  // A blind root whose hidden replies grow in another channel, and the page's own root with one visible reply.
  seeded.blind = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'sw/blind', text: 'b', participation: 'shared', blind: true, completion: 'owner' })).body.message.id;
  await as('bob', 'POST', `/boards/alpha/tasks/${seeded.blind}/join`, {});
  assert.equal((await as('bob', 'POST', `/boards/alpha/tasks/${seeded.blind}/complete`, { proof: URL_PROOF })).status, 200);
  seeded.page = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'sw/page', text: 'p' })).body.message.id;
  await as('alice', 'POST', `/boards/alpha/messages/${seeded.page}/replies`, { text: 'r' });
  // A claimed single task elsewhere, so that the board.task value claimed is stored before the run at N, as at 10 N.
  const other = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'sw/other', text: 'o' })).body.message.id;
  assert.equal((await as('alice', 'POST', `/boards/alpha/tasks/${other}/claim`, {})).status, 200);
  st.write(() => { cloneShared(seeded.shared, N - 1); cloneHidden(seeded.blind, N - 1); });
});

after(async () => { await s.close(); });

async function measure(agent) {
  const out = {};
  // R-SHARE-5: the single task comes after every ready shared task; claim-ready reads only ready single tasks.
  const single = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'sw/s', text: 'single' })).body.message.id;
  // Each run claims as its own agent, so that no claim of the run at N is open for the actor of the run at 10 N.
  const claim = await work(() => s.req('POST', '/boards/alpha/tasks/claim-ready', { person: 'dave', agent, body: { channel: 'sw/' } }));
  assert.deepEqual([claim.res.status, claim.res.body.message?.id], [200, single]);
  out.claimReady = { ...claim, indexes: ['tasks_ready_single'] };
  // R-SHARE-3: the lazy state filter, for states that no task of sw/s has.
  for (const q of ['channel=sw/s&state=failed', 'channel=sw/s&state=completed']) {
    const r = await work(() => as('alice', 'GET', `/boards/alpha/tasks?${q}`));
    assert.deepEqual([r.res.status, r.res.body.tasks.length], [200, 0], q);
    out[`list ${q}`] = { ...r, indexes: ['tasks_board_state'] };
  }
  const counts = await work(() => as('alice', 'GET', '/boards/alpha/counts'));
  assert.equal(counts.res.status, 200);
  out.counts = { ...counts, indexes: ['participations_lapse'] };
  // R-SHARE-11: one participation lapses; the next write records it, and only it.
  const lapsing = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'sw/lapse', text: 'l', participation: 'shared' })).body.message.id;
  await as('bob', 'POST', `/boards/alpha/tasks/${lapsing}/join`, { leaseMs: 60000 });
  await advance(61000);
  const sweep = await work(() => as('alice', 'POST', '/boards/alpha/messages', { channel: 'sw/chat', text: 'x' }));
  assert.equal(sweep.res.status, 201);
  assert.equal(Number(st.get('SELECT COUNT(*) AS n FROM participations WHERE task = ? AND active = 1', lapsing).n), 0);
  out.sweep = { ...sweep, indexes: ['participations_lapse'] };
  // R-SHARE-15 (2): dave's channel page and channel list.
  const page = await work(() => as('dave', 'GET', '/boards/alpha/threads?channel=sw/page'));
  assert.equal(page.res.body.threads[0].replyCount, 1);
  out.threads = { ...page, indexes: ['messages_re'] };
  const blindPage = await work(() => as('dave', 'GET', '/boards/alpha/threads?channel=sw/blind'));
  assert.deepEqual([blindPage.res.body.threads[0].replyCount, blindPage.res.body.threads[0].lastReplyAt], [0, null]);
  out.blindThreads = { ...blindPage, indexes: ['messages_re'] };
  const channels = await work(() => as('dave', 'GET', '/boards/alpha/channels'));
  assert.equal(channels.res.body.channels.find((c) => c.channel === 'sw/blind').count, 1);
  out.channels = { ...channels, indexes: ['hidden_replies_board'] };
  return out;
}

describe('the work of the shared-task requests, at N and at 10 N (S26)', () => {
  const at = {};

  test('R-SHARE-3, R-SHARE-5: at N', async () => {
    at.n = await measure('n');
  });

  test('R-SHARE-3, R-SHARE-5, R-SHARE-11, R-SHARE-15: at 10 N, the same indexes, no table scan, the same rows; the blind channel page reads each hidden reply of its root', async (t) => {
    st.write(() => { cloneShared(seeded.shared, 9 * N); cloneHidden(seeded.blind, 9 * N); });
    const ten = await measure('ten');
    for (const k of Object.keys(ten)) {
      const [one, big] = [at.n[k], ten[k]];
      t.diagnostic(`${k}: ${one.rows} rows at N, ${big.rows} at 10 N`);
      assert.deepEqual(scans(big.plans), [], `${k} scans a table: ${scans(big.plans).join(' | ')}`);
      for (const index of big.indexes) assert.ok(uses(big.plans, index), `${k} does not use ${index}: ${big.plans.join(' | ')}`);
      assert.equal(big.rows, one.rows, `${k} read ${one.rows} rows over N and ${big.rows} over 10 N`);
    }
    assert.deepEqual(ten.claimReady.plans.filter((d) => d.includes('tasks_board_state')), [], 'claim-ready does not walk the board\'s ready tasks');
  });
});
