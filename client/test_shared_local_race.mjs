// test_shared_local_race.mjs — wave 5 Part C: shared tasks on a local board under concurrent CLI processes (L24, L25,
// L26; R-SHARE-12, R-SHARE-11). Each case runs 16 rookery processes at once on one board store and counts what the store
// recorded. A process that gets store_unwritable (a busy store) counts as a failure. Pending lane S (the local shared
// engine on w5-server) until it lands.
import assert from 'node:assert';
import test from 'node:test';
import { newRook, rk, rkAsync } from './testkit.mjs';

const N = 16;
const REPEATS = 10;
const PROOF = ['--url', 'https://proof.example.test/1'];
const as = (p, extra = {}) => ({ ROOKERY_PROFILE: p, ...extra });

function createShared(b, extra = []) {
  const c = rk(b, ['tasks', 'create', 'q', 'a shared task', '--shared', ...extra, '--json'], as('owner'));
  assert.strictEqual(c.code, 0, c.err);
  return c.json().message.id;
}

const eventsOf = (b, id) => {
  const r = rk(b, ['events', '--re', id, '--limit', '500', '--json']);
  assert.strictEqual(r.code, 0, r.err);
  return r.json().events;
};
const reasonOf = (r) => { try { return r.errJson().reason; } catch { return null; } };
const all = (b, argsOf, extraOf = () => ({})) => Promise.all(Array.from({ length: N }, (_, i) => rkAsync(b, [...argsOf(i), '--json'], as(`a${i}`, extraOf(i)))));

function noBusy(runs, what) {
  for (const r of runs) assert.ok(!/store_unwritable|store_busy|database is locked/.test(r.err), `${what}: a busy store is a failure: ${r.err}`);
}

test('L24 R-SHARE-12 16 joins at once on max 3: exactly 3 join with distinct epochs, 13 get task_full, one label change', async () => {
  const b = newRook();
  for (let rep = 0; rep < REPEATS; rep++) {
    const id = createShared(b, ['--max', '3']);
    const runs = await all(b, () => ['tasks', 'join', id]);
    noBusy(runs, `repeat ${rep}`);
    const joined = runs.filter((r) => r.code === 0);
    assert.strictEqual(joined.length, 3, `repeat ${rep}: ${runs.map((r) => r.code).join(',')}`);
    assert.strictEqual(new Set(joined.map((r) => r.json().epoch)).size, 3, `repeat ${rep}: distinct epochs`);
    assert.deepStrictEqual(runs.filter((r) => r.code !== 0).map(reasonOf), Array(N - 3).fill('task_full'), `repeat ${rep}`);
    const toClaimed = eventsOf(b, id).filter((e) => e.type === 'labels.changed' && e.payload?.set?.['board.task'] === 'claimed');
    assert.strictEqual(toClaimed.length, 1, `repeat ${rep}: one labels.changed to claimed`);
  }
});

test('L25 R-SHARE-12 R-SHARE-9 16 completes at once: any completes once, quorum:3 three times, the rest get task_finished', async () => {
  const b = newRook();
  for (const [completion, wins] of [['any', 1], ['quorum:3', 3]]) {
    for (let rep = 0; rep < REPEATS; rep++) {
      const id = createShared(b, ['--completion', completion]);
      const joins = await all(b, () => ['tasks', 'join', id]);
      assert.deepStrictEqual(joins.map((r) => r.code), Array(N).fill(0), `${completion} ${rep}: every join: ${joins.map((r) => r.err).join('')}`);
      const runs = await all(b, (i) => ['tasks', 'complete', id, `result ${i}`, ...PROOF]);
      noBusy(runs, `${completion} ${rep}`);
      assert.strictEqual(runs.filter((r) => r.code === 0).length, wins, `${completion} ${rep}: ${runs.map((r) => r.code).join(',')}`);
      assert.deepStrictEqual(runs.filter((r) => r.code !== 0).map(reasonOf), Array(N - wins).fill('task_finished'), `${completion} ${rep}`);
      const events = eventsOf(b, id);
      assert.strictEqual(events.filter((e) => e.type === 'task.completed').length, 1, `${completion} ${rep}: one task.completed`);
      assert.strictEqual(events.filter((e) => e.type === 'message.posted' && e.message?.re === id).length, wins, `${completion} ${rep}: one reply for each result`);
      assert.strictEqual(rk(b, ['read', id, '--json']).json().task.state, 'completed');
    }
  }
});

test('L26 R-SHARE-11 after a lapse, 16 writes at once record one task.expired', async () => {
  const b = newRook();
  const T0 = Date.parse('2030-01-01T00:00:00.000Z');
  const at = (ms) => ({ ROOKERY_NOW: new Date(ms).toISOString() });
  for (let rep = 0; rep < REPEATS; rep++) {
    const c = rk(b, ['tasks', 'create', 'q', 'a shared task', '--shared', '--json'], as('owner', at(T0)));
    assert.strictEqual(c.code, 0, c.err);
    const id = c.json().message.id;
    const j = rk(b, ['tasks', 'join', id, '--lease', '1m', '--json'], as('bob', at(T0)));
    assert.strictEqual(j.code, 0, j.err);
    const later = at(T0 + (rep + 1) * 3_600_000); // past the lease, and past every earlier repeat's writes
    const runs = await all(b, (i) => ['post', 'other', `write ${i}`], () => later);
    noBusy(runs, `repeat ${rep}`);
    assert.deepStrictEqual(runs.map((r) => r.code), Array(N).fill(0), `repeat ${rep}`);
    const expired = eventsOf(b, id).filter((e) => e.type === 'task.expired');
    assert.strictEqual(expired.length, 1, `repeat ${rep}: one task.expired, not ${expired.length}`);
    assert.deepStrictEqual([expired[0].actor, expired[0].payload?.by], ['bob', 'bob']);
  }
});
