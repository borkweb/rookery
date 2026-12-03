// W2-2 the pull lease (G19, review r1 I2): one pull at a time builds a copy, and a pull that loses its lease commits
// nothing more.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WEB, box, boardOf, cli, copyIds, copyPath, copyRows, isPath, pulledOf, until } from './test_pull_kit.mjs';

const isSnap = (e) => isPath(e, /^\/boards\/[^/]+\/snapshot$/);

test('W2-2 I2 R-ROUTE-C9 two syncs at once: one pulls, the other reports locked, and the copy is whole', async () => {
  const { b, f, r } = await box();
  try {
    const ids = Array.from({ length: 6 }, (_, i) => f.post(WEB, { text: `m${i}` }).id).sort();
    f.pageSize.snapshot = 1;
    f.answer = (e) => (isSnap(e) ? { ...f.serve(e), delayMs: 300 } : null);
    const first = cli(b, ['sync'], {}, r);
    await until(() => f.snapshots(WEB).length >= 1, 15_000, "the first sync's snapshot");
    const second = await cli(b, ['sync'], {}, r);
    const one = await first;
    assert.strictEqual(boardOf(one)?.status, 'ok', `${one.out} ${one.err}`);
    assert.deepStrictEqual(pulledOf(second), { boards: [], inbox: 'locked' }, `the second pull finds the lease held: ${second.out} ${second.err}`);
    assert.deepStrictEqual(copyIds(b), ids, 'the copy holds every message');
    assert.deepStrictEqual(copyRows(b, 'SELECT COUNT(*) AS n FROM staging')[0].n, 0, 'and nothing stays staged');
  } finally { await f.close(); }
});

test('W2-2 I2 R-ROUTE-C9 a pull that loses its lease reports locked and commits nothing more', async () => {
  const { b, f, r } = await box();
  try {
    Array.from({ length: 4 }, (_, i) => f.post(WEB, { text: `m${i}` }));
    f.pageSize.snapshot = 1;
    let stolen = false;
    f.answer = (e) => {
      if (!isSnap(e)) return null;
      // After the first page, another holder takes the lease, as a process that found it expired would.
      if (f.snapshots(WEB).length === 2 && !stolen) {
        stolen = true;
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(copyPath(b));
        try {
          db.exec('PRAGMA busy_timeout=5000');
          db.prepare('UPDATE lock SET holder = ?, pid = ?, until = ? WHERE id = 1').run('another-holder', process.pid, Date.now() + 60_000);
        } finally { db.close(); }
      }
      return { ...f.serve(e), delayMs: 100 };
    };
    const s = await cli(b, ['sync'], {}, r);
    assert.ok(stolen, 'the lease was taken during the snapshot');
    assert.strictEqual(boardOf(s)?.status, 'locked', `${s.out} ${s.err}`);
    assert.strictEqual(f.snapshots(WEB).length, 2, 'no snapshot page after the lease was lost');
    assert.deepStrictEqual(copyIds(b), [], 'no message of the unfinished snapshot is committed');
    assert.deepStrictEqual(copyRows(b, 'SELECT cursor FROM boards WHERE board = ?', [WEB]).map((x) => x.cursor), [null], 'and the board has no cursor');
  } finally { await f.close(); }
});
