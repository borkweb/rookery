// W2-2 pull: how the copy is built and kept. The first page's cursor (G7), the staged snapshot swap, the page and
// cursor commit, the 20-page cap (G8), R-SYNC-C7, message.moved (G12), dirty roots (G7, G14) and R-VER-12 (G25).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HANG, taskView } from './fakeserver.mjs';
import { MESSAGE_KEYS, MIN, T0, WEB, afters, at, box, boardOf, cli, copyIds, copyRows, isPath, keys, killWhen, msg, qid, replay, rowsNaming } from './test_pull_kit.mjs';

const isSnap = (e) => isPath(e, /^\/boards\/[^/]+\/snapshot$/);
const isEvents = (e) => isPath(e, /^\/events$/);
const cursorOf = (b, board = WEB) => copyRows(b, 'SELECT cursor FROM boards WHERE board = ?', [board])?.[0]?.cursor ?? null;
const readQ = (b, id, board = WEB) => cli(b, ['read', qid(id, board)]);

test('W2-2 C18 R-SYNC-C1 first copy resumes from the first page cursor', async () => {
  const { b, f, r } = await box();
  try {
    const pages = [msg('one'), msg('two'), msg('three')];
    f.answer = (e) => {
      const q = f.query(e);
      if (isSnap(e)) {
        const i = q.get('after') ? Number(q.get('after').slice(1)) : 0;
        return { status: 200, body: { board: WEB, cursor: `c${i + 1}`, messages: [pages[i]], tasks: [], links: [], ...(i < 2 ? { next: `n${i + 1}` } : {}), more: i < 2 } };
      }
      if (isEvents(e)) return { status: 200, body: { events: [], cursor: q.get('after') ?? 'c3', more: false } };
      return null;
    };
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(f.snapshots(WEB).length, 3, `three snapshot pages: ${s.out} ${s.err}`);
    assert.strictEqual(afters(f)[0], 'c1', 'the first /events after the snapshot starts at the first page cursor');
    for (const m of pages) assert.strictEqual((await readQ(b, m.id)).result?.message?.id, m.id, `${m.text} is in the copy`);
  } finally { await f.close(); }
});

test('W2-2 C19 R-SYNC-C1 snapshot swap is atomic', async () => {
  const { b, f, r } = await box();
  try {
    const ids = ['one', 'two', 'three'].map((text) => f.post(WEB, { text }).id);
    f.pageSize.snapshot = 1;
    f.answer = (e) => (isSnap(e) && f.query(e).get('after') ? HANG : null);
    await killWhen(b, ['sync'], {}, r, () => f.snapshots(WEB).length >= 2, 'the request for snapshot page 2');
    assert.deepStrictEqual(copyIds(b), [], 'no message row of a snapshot that did not finish');
    assert.strictEqual(cursorOf(b), null, 'no cursor for the board');
    f.answer = null;
    f.clear();
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(f.query(f.snapshots(WEB)[0]).get('after'), null, `the next sync asks for page 1 again: ${s.err}`);
    assert.deepStrictEqual(copyIds(b), [...ids].sort(), 'the whole board after the next sync');
    assert.deepStrictEqual(copyRows(b, 'SELECT id FROM staging WHERE board = ?', [WEB]), [], 'no staged rows are left');
  } finally { await f.close(); }
});

test('W2-2 C20 R-SYNC-C1 event page and cursor commit together', async () => {
  const { b, f, r } = await box();
  try {
    f.post(WEB, { text: 'before' });
    await cli(b, ['sync'], {}, r);
    const start = cursorOf(b);
    assert.ok(start, 'sync 1 stored a cursor');
    const [m1, m2] = ['e1', 'e2', 'e3'].map((text) => f.post(WEB, { text }).id);
    f.pageSize.events = 1;
    f.clear();
    f.answer = (e) => (isEvents(e) && f.query(e).get('after') !== start ? HANG : null);
    await killWhen(b, ['sync'], {}, r, () => f.pulls(WEB).length >= 2, 'the request for events page 2');
    const page1 = replay(f, f.pulls(WEB)[0]).cursor;
    assert.strictEqual(cursorOf(b), page1, "the board's cursor is page 1's cursor");
    assert.ok(copyIds(b).includes(m1), 'the event of page 1 is in the copy');

    // The seam throws inside page 2's apply transaction, after its events are written and before the commit.
    f.answer = null;
    f.clear();
    await cli(b, ['sync'], { WAYSTONE_TEST_FAIL_AT: 'apply' }, r);
    assert.ok(f.pulls(WEB).length >= 1, 'the failing sync pulled');
    assert.strictEqual(cursorOf(b), page1, 'the cursor did not move');
    assert.ok(!copyIds(b).includes(m2), 'no event of the failed page is in the copy');
    f.clear();
    await cli(b, ['sync'], {}, r);
    assert.strictEqual(afters(f)[0], page1, "the next sync's first after is the old cursor");
    assert.ok(copyIds(b).includes(m2), 'the next sync applies it');
  } finally { await f.close(); }
});

test('W2-2 C21 R-ROUTE-C9 page cap advances the cursor', async () => {
  const { b, f, r } = await box();
  try {
    await cli(b, ['sync'], at(T0), r);
    for (let i = 0; i < 25; i++) f.post(WEB, { text: `p${i}` });
    f.pageSize.events = 1;
    f.clear();
    const s = await cli(b, ['sync'], at(T0 + MIN), r);
    const syncedAt = () => copyRows(b, 'SELECT synced_at FROM boards WHERE board = ?', [WEB])[0].synced_at;
    assert.strictEqual(Number(syncedAt()), T0, 'a round that stops at the page cap does not move synced_at');
    assert.strictEqual(f.pulls(WEB).length, 20, 'one sync makes 20 /events requests');
    assert.deepStrictEqual([boardOf(s)?.more, boardOf(s)?.events], [true, 20], s.out);
    const page20 = replay(f, f.pulls(WEB)[19]).cursor;
    f.clear();
    await cli(b, ['sync'], at(T0 + 2 * MIN), r);
    assert.strictEqual(afters(f)[0], page20, "the next sync starts at page 20's cursor");
    assert.strictEqual(Number(syncedAt()), T0 + 2 * MIN, 'the round that reaches the head moves it');
  } finally { await f.close(); }
});

test('W2-2 C22 R-SYNC-C7 a replayed claim result does not touch the copy', async () => {
  const { b, f, r } = await box();
  try {
    const t = f.post(WEB, { text: 'a task' });
    f.setTask(WEB, t.id, taskView('ready'));
    await cli(b, ['sync'], {}, r);
    f.setTask(WEB, t.id, taskView('completed'), 'task.completed', { result: null });
    await cli(b, ['sync'], {}, r);
    assert.strictEqual((await readQ(b, t.id)).result?.task?.state, 'completed', 'the thread read after task.completed');
    const fallback = f.opResult;
    f.opResult = (op, i, req) => (op.op === 'task.claim'
      ? { status: 200, result: { ref: qid(t.id), message: { ...t, labels: { 'board.task': 'claimed' } }, task: taskView('claimed'), cursor: f.cursor(), replayed: true, epoch: 3, token: 'tok_c22c22c22c22c22c22', until: '2099-01-01T00:00:00.000Z' } }
      : fallback(op, i, req));
    f.clear();
    const w = await cli(b, ['tasks', 'claim', qid(t.id)], {}, r);
    assert.strictEqual(w.code, 0, `${w.out} ${w.err}`);
    assert.strictEqual(f.batches().length, 1, 'the claim was sent');
    const read = await readQ(b, t.id);
    assert.strictEqual(read.result?.task?.state, 'completed', `the copy still shows completed: ${read.out} ${read.err}`);
    assert.deepStrictEqual(read.result?.message?.labels, t.labels, 'and the message as pulled');
  } finally { await f.close(); }
});

test('W2-2 C34 R-SYNC-C1 message.moved removes the thread', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    const root = f.post(WEB, { text: 'root' }).id;
    const reply = f.post(WEB, { text: 'reply', re: root }).id;
    await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(copyIds(b), [root, reply].sort(), 'sync 1 copied the thread');
    f.move(root, WEB, 'ops');
    f.clear();
    await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(copyRows(b, 'SELECT id FROM messages WHERE board = ? AND (id = ? OR root = ?)', [WEB, root, root]), [], 'no row of the thread on the old board');
    assert.deepStrictEqual(f.threadReads(WEB), [], 'no thread read on the old board');
    assert.deepStrictEqual(f.threadReads('ops').map((e) => e.path.split('?')[0]), [`/boards/ops/messages/${root}`], 'one thread read on the new board');
    assert.deepStrictEqual(copyIds(b, 'ops'), [root, reply].sort(), 'the new board has the root and its reply');
  } finally { await f.close(); }
});

test('W2-2 C35 R-SYNC-C1 move to an unsynced board', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ghost'] });
  try {
    const root = f.post(WEB, { text: 'root' }).id;
    f.post(WEB, { text: 'reply', re: root });
    await cli(b, ['sync'], {}, r);
    assert.ok(copyIds(b).includes(root), 'sync 1 copied the root');
    f.move(root, WEB, 'ghost');
    await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(rowsNaming(b, 'ghost'), {}, 'no copy.db row names the unsynced board');
    assert.deepStrictEqual(copyIds(b), [], 'and the thread left the old board');
  } finally { await f.close(); }
});

test('W2-2 C36 R-SYNC-C1 dirty roots are kept past the cap', async () => {
  const { b, f, r } = await box();
  try {
    const roots = Array.from({ length: 60 }, (_, i) => f.post(WEB, { text: `t${i}` }).id);
    await cli(b, ['sync'], {}, r);
    for (const id of roots) f.setTask(WEB, id, taskView('ready'));
    f.threadCursor = 'c9999999999';
    f.clear();
    await cli(b, ['sync'], {}, r);
    assert.strictEqual(f.threadReads(WEB).length, 50, 'sync 2 reads 50 roots');
    const head = f.cursor();
    f.clear();
    await cli(b, ['sync'], {}, r);
    assert.strictEqual(f.threadReads(WEB).length, 10, 'sync 3 reads the other 10');
    assert.strictEqual(afters(f)[0], head, "sync 3 resumes from the events page's cursor");
    assert.ok(!afters(f).includes('c9999999999'), "a thread read's cursor is never a board cursor");
    assert.deepStrictEqual(copyRows(b, 'SELECT root FROM dirty WHERE board = ?', [WEB]), [], 'no dirty root is left');
  } finally { await f.close(); }
});

test('W2-2 C47 R-VER-12 copied records drop unknown keys', async () => {
  const { b, f, r } = await box();
  try {
    const m = f.post(WEB, { text: 'with a 15th key' });
    f.message(WEB, m.id).extra = 'a key from a later contract';
    await cli(b, ['sync'], {}, r);
    const read = await readQ(b, m.id);
    assert.strictEqual(read.code, 0, `${read.out} ${read.err}`);
    assert.deepStrictEqual(keys(read.result.message), MESSAGE_KEYS);
    // A task view that a thread read brings has its unknown keys dropped too.
    f.setTask(WEB, m.id, taskView('ready', { later: 'a key from a later contract' }));
    await cli(b, ['sync'], {}, r);
    const t = await readQ(b, m.id);
    assert.deepStrictEqual(keys(t.result?.task), keys(taskView('ready')), `the thread read's task view: ${t.out}`);
  } finally { await f.close(); }
});
