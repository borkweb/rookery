// bounds_cross.mjs — the timed resource bounds of the cross-board routes (B4): the batch, the one B4 request whose
// work is long enough to time (see the README, "Resource bounds (B4)"). The other B4 bounds answer in under 10 ms at
// full size, under the floor a timed ratio needs, so test_cross_work.mjs carries them alone, by counting their work.
// No assertion here is a fixed number of milliseconds, except a hang guard of 5 s:
//   - each timed case is the median of 3 runs, set against a baseline in the same run, the median of 5 runs, within
//     15 times;
//   - a batch runs its ops one by one with a turn of the event loop between, so a GET /meta beside each batch of
//     maxBatchOps ops must answer in under half of the batch's time.
// Each request goes over HTTP to a server in its own process; the store is seeded in SQL before that server starts.
// npm run test:bounds runs it after bounds_tasks.mjs, one file at a time.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { MAX_CARD_LINKS } from './lib/api/cards.mjs';
import { MAX_LINKS } from './lib/links.mjs';
import { client, scratchDir, sleep, spawnServer, start, testModeConfig } from './testkit.mjs';

const HANG_MS = 5000;
const FLOOR_MS = 10;
const BASE_RUNS = 5;
const CASE_RUNS = 3;
const LIMIT = 15;
const ALL = ['read', 'write', 'claim', 'resolve', 'manage'];
const BOARDS = ['alpha', 'beta'].map((name) => ({ name, title: name, team: 't', grants: { alice: ALL, bob: ALL } }));

let dir;
let srv;
const seeded = {};

// Inserts n copies of the message `src` with ids msg_<prefix><i>, in one statement.
function copies(st, src, n, prefix) {
  st.run(
    `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
     INSERT INTO messages (id, board, channel, text, text_fold, by, created_at)
     SELECT printf('msg_%s%08d', ?, i), m.board, m.channel, m.text, m.text_fold, m.by, m.created_at FROM c, messages m WHERE m.id = ? ORDER BY i`,
    n, prefix, src,
  );
}

// n links to `target`, each from its own new message on beta, made by alice.
function linksTo(st, target, n, prefix) {
  const src = st.get("SELECT id FROM messages WHERE board = 'beta' AND re IS NULL ORDER BY seq LIMIT 1").id;
  copies(st, src, n, prefix);
  st.run(`INSERT INTO links (id, from_id, to_id, by, person, created_at, seen)
          SELECT 'lnk_' || substr(id, 5), id, ?, 'alice', 'alice', 0, 'ready' FROM messages WHERE id LIKE ? ORDER BY seq`, target, `msg_${prefix}%`);
}

before(async () => {
  dir = scratchDir();
  const s = await start(testModeConfig(dir.dir));
  try {
    assert.equal((await s.reset({ boards: BOARDS })).status, 200);
    const as = (method, path, body) => s.req(method, path, { person: 'alice', body });
    const post = async (board) => (await as('POST', `/boards/${board}/messages`, { channel: 's', text: 't' })).body.message.id;
    const task = async () => (await as('POST', '/boards/alpha/tasks', { channel: 'q/n', text: 't' })).body.message.id;
    await post('beta');
    // Card link targets: MAX_CARD_LINKS messages on beta.
    const target = await post('beta');
    const st = s.app.store;
    // Notices: a task with MAX_LINKS links, and one with a tenth as many.
    seeded.fanCase = await task();
    seeded.fanBase = await task();
    st.write(() => {
      copies(st, target, MAX_CARD_LINKS - 1, 'ctgt');
      linksTo(st, seeded.fanCase, MAX_LINKS, 'fanc');
      linksTo(st, seeded.fanBase, MAX_LINKS / 10, 'fanb');
    });
    seeded.targets = [target, ...st.all("SELECT id FROM messages WHERE id LIKE 'msg_ctgt%' ORDER BY seq").map((r) => r.id)].map((id) => `beta:${id}`);
  } finally {
    await s.close();
  }
  srv = await spawnServer(testModeConfig(dir.dir), join(dir.dir, 'bounds.json'));
  srv.req = client(srv.url);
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

// Sends the batch, then a GET /meta 20 ms later. Asserts that GET /meta answers, that every op succeeded and that the
// batch ends within the hang guard. Returns the answer with its time and the time of GET /meta, and prints both.
async function beside(ops, what) {
  const t = Date.now();
  const main = srv.req('POST', '/batch', { person: 'alice', body: { ops } }).then((r) => ({ ...r, ms: Date.now() - t }));
  await sleep(20);
  const m = Date.now();
  const meta = await srv.req('GET', '/meta', { version: null, signal: AbortSignal.timeout(30000) }).then((r) => ({ status: r.status, ms: Date.now() - m }));
  const r = await main;
  process.stdout.write(`${what}: ${r.status} in ${r.ms} ms; GET /meta ${meta.ms} ms\n`);
  assert.equal(meta.status, 200, `GET /meta beside ${what}`);
  assert.ok(r.ms < HANG_MS, `${what} took ${r.ms} ms, past the hang guard`);
  assert.equal(r.status, 200, what);
  assert.deepEqual(r.body.results.filter((x) => x.status >= 300), [], `${what}: every op succeeds`);
  return { ...r, metaMs: meta.ms };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// The case's median within LIMIT times the baseline's (FLOOR_MS at least), and GET /meta beside the cases under half
// of their batch's time. Prints both.
function within(what, cases, bases) {
  const [c, b] = [median(cases.map((r) => r.ms)), median(bases.map((r) => r.ms))];
  process.stdout.write(`${what}: median ${c} ms against a baseline of ${b} ms (${(c / Math.max(b, FLOOR_MS)).toFixed(1)}x; at most ${LIMIT}x)\n`);
  assert.ok(c <= LIMIT * Math.max(b, FLOOR_MS), `${what}: ${c} ms is more than ${LIMIT} times the baseline of ${b} ms`);
  const meta = median(cases.map((r) => r.metaMs));
  assert.ok(meta < c / 2, `GET /meta took ${meta} ms beside ${what} of ${c} ms`);
}

let key = 0;
const op = (name, body, extra = {}) => ({ op: name, board: 'alpha', idempotencyKey: `bt${key++}`, body, ...extra });

async function runs(n, what, ops) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await beside(ops(), what));
  return out;
}

describe('the bounds of a batch', () => {
  let most;
  before(async () => { most = (await srv.req('GET', '/meta', { person: 'alice' })).body.limits.maxBatchOps; });

  // A batch's work is its ops, each one request's work, so it is linear in the op count, which maxBatchOps caps
  // (test_batch.mjs). This shows that dependsOn adds nothing that grows faster: maxBatchOps ops that each name every
  // op before them (4,950 indexes) against the same ops with no dependsOn.
  test('a batch of maxBatchOps posts, each with dependsOn naming every op before it, costs at most 15 times the same posts without dependsOn, and GET /meta answers between its ops', async () => {
    const ops = (deps) => () => Array.from({ length: most }, (_, i) => op('message.post', { channel: 'batch', text: 'from a batch' }, deps ? { dependsOn: Array.from({ length: i }, (__, d) => d) } : {}));
    const bases = await runs(BASE_RUNS, `a batch of ${most} posts`, ops(false));
    const cases = await runs(CASE_RUNS, `a batch of ${most} posts with every dependsOn`, ops(true));
    within(`a batch of ${most} posts with every dependsOn`, cases, bases);
  });

  // The products a batch can reach: maxBatchOps times one request's bound.
  test(`a batch of maxBatchOps cards with ${MAX_CARD_LINKS} links each (MAX_CARD_LINKS) costs at most 15 times one with ${MAX_CARD_LINKS / 10}, and GET /meta answers between its ops`, async () => {
    const cards = (n) => () => Array.from({ length: most }, () => op('card.write', { status: 'in-progress', asked: 'a', did: 'd', channel: 'c/b', links: seeded.targets.slice(0, n) }));
    const bases = await runs(BASE_RUNS, `a batch of ${most} cards with ${MAX_CARD_LINKS / 10} links`, cards(MAX_CARD_LINKS / 10));
    const cases = await runs(CASE_RUNS, `a batch of ${most} cards with ${MAX_CARD_LINKS} links`, cards(MAX_CARD_LINKS));
    within(`a batch of ${most} cards with ${MAX_CARD_LINKS} links each`, cases, bases);
  });

  test(`a batch of maxBatchOps claims and releases of a task with ${MAX_LINKS} links (MAX_LINKS), each replacing their notices, costs at most 15 times one with ${MAX_LINKS / 10}, and GET /meta answers between its ops`, async () => {
    const epochs = new Map();
    const flips = (t) => () => Array.from({ length: most }, (_, i) => {
      if (i % 2 === 0) {
        epochs.set(t, (epochs.get(t) ?? 0) + 1);
        return op('task.claim', {}, { target: t });
      }
      return op('task.release', { epoch: epochs.get(t) }, { target: t });
    });
    const bases = await runs(BASE_RUNS, `a batch of ${most} claims and releases opening ${MAX_LINKS / 10} notices each`, flips(seeded.fanBase));
    const cases = await runs(CASE_RUNS, `a batch of ${most} claims and releases opening ${MAX_LINKS} notices each`, flips(seeded.fanCase));
    within(`a batch of ${most} claims and releases opening ${MAX_LINKS} notices each`, cases, bases);
  });
});
