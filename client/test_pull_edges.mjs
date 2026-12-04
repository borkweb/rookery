// W2-2 pull edges from reviews r1 and r2: a thread read that is too large (I4, R2-1), a body between 8 and 20 MiB
// (R2-2), a copy.db from a newer waystone (I5), slim link targets (R2-N2), the clock read late (N3), and the rulings
// that no other test pins (N1): thread reads that drop a thread, lose a reply or meet 403 (G12, G14), link events (G4,
// G7), a snapshot that repeats `next`, halves its limit or restarts after a 400 (G6, G9), a reason that is a code only
// (G36), a pull success that ends the back-off, the 24-hour meta refresh (G3), and follow's state.db (G24).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { errorBody, HANG, taskView } from './fakeserver.mjs';
import { MIN, T0, WEB, at, box, boardOf, cli, copyIds, copyPath, copyRows, isPath, msg, overCap, pulledOf, qid, serverItem } from './test_pull_kit.mjs';
import { ALICE, rkAsync, tokenEnv } from './testkit.mjs';

const HOUR = 60 * MIN;
const isSnap = (e) => isPath(e, /^\/boards\/[^/]+\/snapshot$/);
const threadOf = (e) => (isPath(e, /^\/boards\/[^/]+\/messages\/[^/]+$/) ? decodeURIComponent(e.path.split('?')[0].split('/')[4]) : null);
const route = (e) => `${e.method} ${e.path.split('?')[0]}`;

// A sync that must end: a client that loops gets `ms` and is then killed.
async function bounded(b, args, extra, r, ms = 20_000) {
  let child = null;
  let timer = null;
  const ended = cli(b, args, extra, r, { onStart: (p) => { child = p; } });
  const late = new Promise((res) => { timer = setTimeout(() => res(null), ms); });
  const s = await Promise.race([ended, late]);
  clearTimeout(timer);
  if (!s) { child?.kill('SIGKILL'); await ended; }
  return s;
}

// Roots that sync copied, then a task event on each, so each is a dirty root at the next sync.
async function dirtyRoots(b, f, r, n) {
  const roots = Array.from({ length: n }, (_, i) => f.post(WEB, { text: `t${i}` }).id);
  await cli(b, ['sync'], {}, r);
  for (const id of roots) f.setTask(WEB, id, taskView('ready'));
  return roots;
}

// R2-1 (Revision 4): a root whose thread read is over the cap is set aside in `oversized`, out of `dirty`, and the
// board counts as clean: `ok` with the reason thread_too_large, its /inbox read and its synced_at moved.
test('W2-2 R2-1 R-ROUTE-C9 a thread read over the cap sets the root aside: the board is ok, its inbox and synced_at move', async () => {
  const { b, f, r } = await box();
  try {
    const roots = Array.from({ length: 3 }, (_, i) => f.post(WEB, { text: `t${i}` }).id);
    const [old, fresh] = [serverItem('card'), serverItem('card')];
    f.inboxItems = [old];
    await cli(b, ['sync'], at(T0), r);
    for (const id of roots) f.setTask(WEB, id, taskView('ready'));
    const pad = overCap();
    f.answer = (e) => (threadOf(e) === roots[0] ? { status: 200, body: { pad } } : null);
    f.inboxItems = [fresh];
    f.clear();
    const s = await cli(b, ['sync'], at(T0 + MIN), r);
    assert.deepStrictEqual([boardOf(s)?.status, boardOf(s)?.reason], ['ok', 'thread_too_large'], `${s.out} ${s.err}`);
    const reads = roots.map((id) => f.threadReads(WEB).filter((e) => threadOf(e) === id).length);
    assert.deepStrictEqual(reads, [1, 1, 1], 'each root is read once in this sync');
    for (const id of roots.slice(1)) assert.strictEqual((await cli(b, ['read', qid(id)])).result?.task?.state, 'ready', `${id} has its task view`);
    assert.deepStrictEqual(copyRows(b, 'SELECT root FROM dirty WHERE board = ?', [WEB]), [], 'no root keeps a dirty row');
    assert.deepStrictEqual(copyRows(b, 'SELECT board, root FROM oversized').map((x) => [x.board, x.root]), [[WEB, roots[0]]]);
    assert.ok(f.inboxReads().some((e) => (f.query(e).get('boards') ?? '').split(',').includes(WEB)), 'the sync asks /inbox for the board');
    assert.deepStrictEqual(((await cli(b, ['inbox'])).result?.items ?? []).map((x) => x.id), [fresh.id], 'the inbox shows the new server item, not the old one');
    const syncedAt = () => Number(copyRows(b, 'SELECT synced_at FROM boards WHERE board = ?', [WEB])[0].synced_at);
    assert.strictEqual(syncedAt(), T0 + MIN, 'synced_at moves');
    const shown = await cli(b, ['read', qid(roots[0])]);
    assert.strictEqual(shown.result?.message?.text, 't0', `read shows the root's last stored record: ${shown.out} ${shown.err}`);

    f.clear();
    const again = await cli(b, ['sync'], at(T0 + 2 * MIN), r);
    assert.strictEqual(boardOf(again)?.status, 'ok', again.out);
    assert.deepStrictEqual(f.threadReads(WEB).map(threadOf), [], 'the next sync does not read the set-aside root');
    assert.strictEqual(syncedAt(), T0 + 2 * MIN);

    // A new event on the root makes it dirty again, for one more try.
    f.setTask(WEB, roots[0], taskView('claimed'), 'task.claimed');
    f.clear();
    const retry = await cli(b, ['sync'], at(T0 + 3 * MIN), r);
    assert.deepStrictEqual([boardOf(retry)?.status, boardOf(retry)?.reason], ['ok', 'thread_too_large'], retry.out);
    assert.deepStrictEqual(f.threadReads(WEB).map(threadOf), [roots[0]], 'the touched root is read once more');
    f.clear();
    await cli(b, ['sync'], at(T0 + 4 * MIN), r);
    assert.deepStrictEqual(f.threadReads(WEB).map(threadOf), [], 'and then set aside again');
  } finally { await f.close(); }
});

test('W2-2 R2-1 R-ROUTE-C9 a set-aside root does not take a thread read from the next sync', async () => {
  const { b, f, r } = await box();
  try {
    // 51 dirty roots and a cap of 50 thread reads: the large root, first in line, is read once and set aside, so the
    // next sync reads only the roots left, never the large one.
    const roots = await dirtyRoots(b, f, r, 51);
    const pad = overCap();
    f.answer = (e) => (threadOf(e) === roots[0] ? { status: 200, body: { pad } } : null);
    await cli(b, ['sync'], {}, r);
    await cli(b, ['sync'], {}, r);
    const reads = roots.map((id) => f.threadReads(WEB).filter((e) => threadOf(e) === id).length);
    assert.deepStrictEqual(reads, roots.map(() => 1), `each root is read once over two syncs: ${reads}`);
    assert.deepStrictEqual(copyRows(b, 'SELECT root FROM dirty WHERE board = ?', [WEB]), []);
  } finally { await f.close(); }
});

// A8: the set-aside rows (A1, A2). [root, why] for each row of the board.
const aside = (b) => (copyRows(b, 'SELECT root, why FROM oversized WHERE board = ? ORDER BY root', [WEB]) ?? []).map((x) => [x.root, x.why]);
const reasonOf = (s) => [boardOf(s)?.status, boardOf(s)?.reason];
// The parts of a root's copy that a thread read writes: its task view and its replies.
const keptOf = (b, root) => ({
  task: copyRows(b, 'SELECT json FROM tasks WHERE board = ? AND id = ?', [WEB, root]),
  replies: copyRows(b, 'SELECT id, json FROM messages WHERE board = ? AND root = ? AND id != ? ORDER BY id', [WEB, root, root]),
});

test('W5 A1 R-SYNC-C1 every sync reports thread_too_large while a root stays set aside', async () => {
  const { b, f, r } = await box();
  try {
    const [big, other] = await dirtyRoots(b, f, r, 2);
    const pad = overCap();
    f.answer = (e) => (threadOf(e) === big ? { status: 200, body: { pad } } : null);
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['ok', 'thread_too_large']);
    for (const n of [1, 2]) {
      f.clear();
      const s = await cli(b, ['sync'], {}, r);
      assert.deepStrictEqual(reasonOf(s), ['ok', 'thread_too_large'], `sync ${n} after it, with no new event: ${s.out}`);
      assert.deepStrictEqual(f.threadReads(WEB), [], 'and no thread read');
    }
    // A good read of the root ends it.
    f.answer = null;
    f.setTask(WEB, big, taskView('claimed'), 'task.claimed');
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', null], s.out);
    assert.deepStrictEqual(aside(b), []);
    assert.strictEqual((await cli(b, ['read', qid(other)])).result?.task?.state, 'ready');
  } finally { await f.close(); }
});

// A2: a 200 thread read whose body is not a thread view of the root.
const NOT_OBJECT = [['a body that is not JSON', () => 'not a thread'], ['an array', () => []], ['null', () => null]];
const INVALID = [
  ['no message', () => ({ replies: [], links: [], task: null })],
  ['a message that is not an object', (root) => ({ message: root, replies: [], links: [], task: null })],
  ['a message whose id is not a message id', () => ({ message: msg('t0', { id: 'not-an-id' }), replies: [], links: [], task: null })],
  ['the message of another root', () => ({ message: msg('another'), replies: [], links: [], task: null })],
  ['replies that are not an array', (root) => ({ message: msg('t0', { id: root }), replies: {}, links: [], task: null })],
  ['links that are not an array', (root) => ({ message: msg('t0', { id: root }), replies: [], links: 'none', task: null })],
  ['a task that is neither an object nor null', (root) => ({ message: msg('t0', { id: root }), replies: [], links: [], task: 5 })],
  ['no replies or links', (root) => ({ message: msg('t0', { id: root }), task: null })],
  ['no replies', (root) => ({ message: msg('t0', { id: root }), links: [], task: null })],
  ['no links', (root) => ({ message: msg('t0', { id: root }), replies: [], task: null })],
];

// An object that is not a thread view of `root`: its replies are not an array.
const BAD = (root) => ({ message: msg('t', { id: root }), replies: {}, links: [], task: null });

// After a sync, the commands that render the copy still work: read (human and JSON), brief and inbox exit 0.
async function rendersOk(b, r, root, what) {
  for (const args of [['read', qid(root)], ['read', qid(root), '--json'], ['read', 'c'], ['brief'], ['inbox'], ['inbox', '--json']]) {
    const x = await rkAsync(b, args, tokenEnv(ALICE), { cwd: r });
    assert.strictEqual(x.code, 0, `${what}: ${args.join(' ')} exits 0: ${x.err}`);
  }
}

async function invalidReads(cases, { renders = false } = {}) {
  for (const [what, body] of cases) {
    const { b, f, r } = await box();
    try {
      const [root] = await dirtyRoots(b, f, r, 1);
      f.post(WEB, { text: 'a reply', re: root });
      await cli(b, ['sync'], {}, r); // a good read stores the task view (ready) and the reply
      const kept = keptOf(b, root);
      assert.strictEqual(kept.replies.length, 1, `${what}: the reply is stored`);
      f.setTask(WEB, root, taskView('claimed'), 'task.claimed');
      f.answer = (e) => (threadOf(e) === root ? { status: 200, body: body(root) } : null);
      f.clear();
      const s = await cli(b, ['sync'], {}, r);
      assert.deepStrictEqual(reasonOf(s), ['ok', 'thread_invalid'], `${what}: ${s.out} ${s.err}`);
      assert.deepStrictEqual(f.threadReads(WEB).map(threadOf), [root], `${what}: one read`);
      assert.deepStrictEqual(aside(b), [[root, 'invalid']], what);
      assert.deepStrictEqual(copyRows(b, 'SELECT root FROM dirty WHERE board = ?', [WEB]), [], `${what}: out of dirty`);
      assert.deepStrictEqual(keptOf(b, root), kept, `${what}: the stored task view and replies stay`);
      const shown = await cli(b, ['read', qid(root)]);
      assert.deepStrictEqual([shown.result?.message?.id, shown.result?.task?.state], [root, 'ready'], `${what}: read shows the stored thread: ${shown.out}`);
      if (renders) await rendersOk(b, r, root, what);
      // The next sync reads it no more, and still says why.
      f.clear();
      assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['ok', 'thread_invalid'], what);
      assert.deepStrictEqual(f.threadReads(WEB), [], `${what}: no read until a new event`);
    } finally { await f.close(); }
  }
}

test('W5 A2 R-SYNC-C1 an invalid thread read keeps the stored thread and sets the root aside as invalid', () => invalidReads(INVALID));

test('W5 A2 R-SYNC-C1 a 200 thread read whose body is not an object is invalid too', () => invalidReads(NOT_OBJECT));

// A2 (follow-ups): a message whose field has the wrong type is not a message, at the root or in a reply.
const TYPED = [['text', 1], ['channel', 1], ['by', {}], ['createdAt', 5], ['re', 5], ['replyTo', 5], ['revision', 1.5], ['revision', '1'],
  ['labels', { a: 1 }], ['labels', 'a=b'], ['reactions', { '+1': 'bob' }], ['reactions', { '+1': [1] }], ['attachments', [1]], ['attachments', {}],
  ['blocks', ['x']], ['blocks', 'x']];
const BAD_ROOTS = TYPED.map(([k, v]) => [`a root whose ${k} is ${JSON.stringify(v)}`, (root) => ({ message: msg('t0', { id: root, [k]: v }), replies: [], links: [], task: null })]);
const BAD_REPLIES = TYPED.filter(([k]) => k !== 're').map(([k, v]) => [`a reply whose ${k} is ${JSON.stringify(v)}`,
  (root) => ({ message: msg('t0', { id: root }), replies: [msg('fine', { re: root }), msg('r', { re: root, [k]: v })], links: [], task: null })]);

test('W5 A2 R-SYNC-C1 a thread read whose root has a field of the wrong type is invalid, and the copy still renders', () => invalidReads(BAD_ROOTS, { renders: true }));

test('W5 A2 R-SYNC-C1 a thread read with one reply of the wrong field type is invalid as a whole, and the copy still renders', () => invalidReads(BAD_REPLIES, { renders: true }));

// A message that leaves out fields, carries null where the schema allows it, or has a key this client does not know.
const LOOSE = (root) => {
  const bare = { id: root, channel: 'c', text: 't0', by: 'bob', createdAt: new Date().toISOString() };
  const reply = msg('a loose reply', { re: root, replyTo: null, future: { x: 1 } });
  for (const k of ['reactions', 'attachments', 'blocks', 'labels', 'revision', 'from', 'noSync']) delete reply[k];
  return { message: { ...bare, re: null, newer: 'kept out' }, replies: [reply], links: [], task: null };
};

test('W5 A2 R-SYNC-C1 a message with fields left out, nulls or an unknown key is still valid, on a thread read, an event and a snapshot', async () => {
  const { b, f, r } = await box();
  try {
    const [root] = await dirtyRoots(b, f, r, 1);
    f.answer = (e) => (threadOf(e) === root ? { status: 200, body: LOOSE(root) } : null);
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', null], `${s.out} ${s.err}`);
    assert.deepStrictEqual(aside(b), []);
    const shown = await cli(b, ['read', qid(root)]);
    assert.deepStrictEqual([shown.result?.message?.text, (shown.result?.replies ?? []).map((x) => x.text)], ['t0', ['a loose reply']], shown.out);
    await rendersOk(b, r, root, 'loose');
    // The same shapes in an event and in a snapshot.
    f.answer = null;
    const ev = f.post(WEB, { text: 'by event' });
    for (const k of ['reactions', 'attachments', 'blocks', 'from', 'noSync']) delete ev[k];
    ev.future = 1;
    ev.text = 'by event, edited';
    f.emit(WEB, 'message.edited', { id: ev.id });
    await cli(b, ['sync'], {}, r);
    const storedText = () => copyRows(b, 'SELECT json FROM messages WHERE board = ? AND id = ?', [WEB, ev.id]).map((x) => JSON.parse(x.json).text);
    assert.deepStrictEqual(storedText(), ['by event, edited'], 'the loose edit event applies');
    f.expireNext = WEB;
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['reread', null]);
    assert.deepStrictEqual(storedText(), ['by event, edited'], 'the snapshot applies the loose message');
    await rendersOk(b, r, ev.id, 'loose by snapshot');
  } finally { await f.close(); }
});

test('W5 A2 R-SYNC-C1 an event or snapshot message of the wrong field type is skipped, and the other messages apply', async () => {
  const { b, f, r } = await box();
  try {
    const cases = [['text', 1], ['labels', { a: 1 }], ['revision', '2'], ['reactions', { x: 'y' }], ['blocks', [null]]];
    const olds = cases.map(([k]) => f.post(WEB, { text: `old ${k}` }));
    const good = f.post(WEB, { text: 'good' });
    await cli(b, ['sync'], {}, r);
    const stored = (id) => copyRows(b, 'SELECT json FROM messages WHERE board = ? AND id = ?', [WEB, id]).map((x) => JSON.parse(x.json));
    const before = olds.map((m) => stored(m.id));
    // An edit event with a bad field is skipped; a good edit in the same page applies.
    cases.forEach(([k, v], i) => { olds[i][k] = v; f.emit(WEB, 'message.edited', { id: olds[i].id }); });
    good.text = 'good, edited';
    f.emit(WEB, 'message.edited', { id: good.id });
    const fresh = f.post(WEB, { text: 1 });
    const after = f.post(WEB, { text: 'after' });
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(s)?.status, 'ok', `${s.out} ${s.err}`);
    assert.deepStrictEqual(olds.map((m) => stored(m.id)), before, 'each stored message keeps its last good record');
    assert.deepStrictEqual([stored(good.id)[0]?.text, stored(fresh.id), stored(after.id)[0]?.text], ['good, edited', [], 'after'], 'the bad new post is skipped, the rest apply');
    await rendersOk(b, r, good.id, 'events');
    // A snapshot of the same model skips the bad messages and keeps the rest.
    f.expireNext = WEB;
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['reread', null]);
    const ids = copyIds(b);
    assert.deepStrictEqual([...olds, fresh].filter((m) => ids.includes(m.id)).map((m) => m.text), [], 'no bad message is copied');
    assert.ok(ids.includes(good.id) && ids.includes(after.id), 'the good messages are copied');
    await rendersOk(b, r, good.id, 'snapshot');
  } finally { await f.close(); }
});

test('W5 A2 R-SYNC-C1 thread_too_large comes before thread_invalid, a row takes the latest why, and a good read ends each', async () => {
  const { b, f, r } = await box();
  try {
    const [big, bad] = await dirtyRoots(b, f, r, 2).then((x) => [...x].sort());
    const pad = overCap();
    f.answer = (e) => (threadOf(e) === big ? { status: 200, body: { pad } } : threadOf(e) === bad ? { status: 200, body: BAD(bad) } : null);
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['ok', 'thread_too_large']);
    assert.deepStrictEqual(aside(b), [[big, 'too_large'], [bad, 'invalid']]);
    // The large root is read once more and is now invalid: its row takes the new why.
    f.answer = (e) => (threadOf(e) === big || threadOf(e) === bad ? { status: 200, body: BAD(threadOf(e)) } : null);
    f.setTask(WEB, big, taskView('claimed'), 'task.claimed');
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['ok', 'thread_invalid']);
    assert.deepStrictEqual(aside(b), [[big, 'invalid'], [bad, 'invalid']]);
    f.answer = (e) => (threadOf(e) === bad ? { status: 200, body: BAD(bad) } : null);
    f.setTask(WEB, big, taskView('ready'), 'task.released');
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['ok', 'thread_invalid'], 'one invalid root is left');
    assert.deepStrictEqual(aside(b), [[bad, 'invalid']]);
    f.answer = null;
    f.setTask(WEB, bad, taskView('claimed'), 'task.claimed');
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['ok', null]);
    assert.deepStrictEqual(aside(b), []);
  } finally { await f.close(); }
});

test('W5 A2 R-SYNC-C1 a snapshot clears the set-aside rows of its board', async () => {
  const { b, f, r } = await box();
  try {
    const [root] = await dirtyRoots(b, f, r, 1);
    f.answer = (e) => (threadOf(e) === root ? { status: 200, body: BAD(root) } : null);
    await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(aside(b), [[root, 'invalid']]);
    f.answer = null;
    f.expireNext = WEB;
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['reread', null], s.out);
    assert.deepStrictEqual(aside(b), []);
  } finally { await f.close(); }
});

test('W5 A2 R-SYNC-C1 a write open adds the why column to an older copy.db; a read open does not', async () => {
  const { b, f, r } = await box();
  try {
    const [root] = await dirtyRoots(b, f, r, 1);
    const pad = overCap();
    f.answer = (e) => (threadOf(e) === root ? { status: 200, body: { pad } } : null);
    await cli(b, ['sync'], {}, r);
    // The copy.db of an older client: oversized without why.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(copyPath(b));
    try { db.exec('ALTER TABLE oversized DROP COLUMN why'); } finally { db.close(); }
    const hasWhy = () => copyRows(b, 'PRAGMA table_info(oversized)').some((c) => c.name === 'why');
    assert.strictEqual(hasWhy(), false);
    assert.strictEqual((await cli(b, ['read', qid(root)])).result?.message?.id, root, 'a read works on the older copy');
    assert.strictEqual(hasWhy(), false, 'a read open does not migrate');
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', 'thread_too_large'], `${s.out} ${s.err}`);
    assert.deepStrictEqual(aside(b), [[root, 'too_large']], 'the old row becomes too_large');
  } finally { await f.close(); }
});

test('W2-2 I5 R-SYNC-C1 a copy.db from a newer waystone does not hide the send', async () => {
  const { b, f, r } = await box();
  try {
    await cli(b, ['sync'], at(T0), r);
    f.answer = (e) => (e.method === 'POST' && isPath(e, /^\/batch$/) ? HANG : null);
    const q = await cli(b, ['post', 'i5', 'queued'], { ...at(T0 + 1000), WAYSTONE_NET_TIMEOUT_MS: '500' }, r);
    assert.strictEqual(q.result?.state, 'queued', `${q.out} ${q.err}`);
    f.answer = null;
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(copyPath(b));
    try { db.exec('PRAGMA user_version=99'); } finally { db.close(); }
    const s = await cli(b, ['sync'], at(T0 + HOUR), r);
    const entry = s.result?.servers?.find((x) => x.name === 'example');
    assert.strictEqual(entry?.sent, 1, `the send result is printed: ${s.out} ${s.err}`);
    assert.deepStrictEqual(pulledOf(s), { boards: [], inbox: 'unreadable' }, s.out);
    assert.strictEqual(s.code, 1, 'an unreadable copy exits 1, as unreachable does');
    assert.strictEqual(s.err.split('\n').filter((l) => l.includes('store_too_new')).length, 1, `one stderr line names the code: ${s.err}`);
  } finally { await f.close(); }
});

// R2-N3: the stderr line of a pull whose copy failed names the SQLite cause.
const skipLines = (s, why) => s.err.split('\n').filter((l) => l === `waystone: the local copy of example could not be used (${why}); its pull was skipped`);

test('W2-2 R2-N3 R-SYNC-C1 a copy.db with corrupt pages: the pull is skipped as store_corrupt', async () => {
  const { b, f, r } = await box();
  try {
    f.post(WEB, { text: 'one' });
    await cli(b, ['sync'], at(T0), r);
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(copyPath(b));
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
    // Page 1 (the header and the schema) stays, so the copy opens; every other page is garbage (SQLITE_CORRUPT, 11).
    const file = copyPath(b);
    const head = readFileSync(file).subarray(0, 100);
    const size = head.readUInt16BE(16) === 1 ? 65536 : head.readUInt16BE(16);
    const n = statSync(file).size;
    assert.ok(n > size, 'the copy has pages past the first');
    const fd = openSync(file, 'r+');
    try { for (let o = size; o < n; o += size) writeSync(fd, Buffer.alloc(size, 0x5a), 0, size, o); } finally { closeSync(fd); }
    const s = await cli(b, ['sync'], at(T0 + MIN), r);
    assert.deepStrictEqual(pulledOf(s), { boards: [], inbox: 'unreadable' }, `${s.out} ${s.err}`);
    assert.strictEqual(s.code, 1);
    assert.strictEqual(skipLines(s, 'store_corrupt').length, 1, `one stderr line names store_corrupt: ${s.err}`);
  } finally { await f.close(); }
});

test('W2-2 R2-N3 R-SYNC-C1 a copy.db write lock taken during the pull: the busy BEGIN is store_busy', async () => {
  const { b, f, r } = await box();
  let holder = null;
  try {
    f.post(WEB, { text: 'one' });
    await cli(b, ['sync'], at(T0), r);
    f.post(WEB, { text: 'two' });
    // Another process takes the copy's write lock after the pull took its lease and before it applies the page: the
    // pull's next transaction cannot BEGIN.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    f.answer = (e) => {
      if (!holder && e.method === 'GET' && isPath(e, /^\/events$/)) { holder = new DatabaseSync(copyPath(b)); holder.exec('BEGIN IMMEDIATE'); }
      return null;
    };
    const s = await cli(b, ['sync'], at(T0 + MIN), r);
    assert.ok(holder, 'the pull asked for events');
    assert.deepStrictEqual(pulledOf(s), { boards: [], inbox: 'unreadable' }, `${s.out} ${s.err}`);
    assert.strictEqual(s.code, 1);
    assert.strictEqual(skipLines(s, 'store_busy').length, 1, `one stderr line names store_busy: ${s.err}`);
  } finally {
    try { holder?.exec('ROLLBACK'); } finally { holder?.close(); }
    await f.close();
  }
});

// A9: the seam WAYSTONE_TEST_FAIL_AT=sqlite:<n> throws a node:sqlite error with result code <n> inside the events-page
// transaction. The low byte is the primary code, so 261 (an extended busy code) is store_busy too; a code outside the
// map is internal.
test('W5 A9 R2-N3 R-SYNC-C1 each SQLite result code of a failed pull names its cause on stderr', async () => {
  const cases = [[5, 'store_busy'], [11, 'store_corrupt'], [13, 'disk_full'], [26, 'store_corrupt'], [261, 'store_busy'], [1, 'internal']];
  for (const [n, why] of cases) {
    const { b, f, r } = await box();
    try {
      f.post(WEB, { text: 'one' });
      await cli(b, ['sync'], at(T0), r);
      f.post(WEB, { text: 'two' }); // one events page to apply
      const s = await cli(b, ['sync'], { ...at(T0 + MIN), WAYSTONE_TEST_FAIL_AT: `sqlite:${n}` }, r);
      assert.deepStrictEqual([pulledOf(s), s.code], [{ boards: [], inbox: 'unreadable' }, 1], `${n}: ${s.out} ${s.err}`);
      assert.strictEqual(skipLines(s, why).length, 1, `${n}: one stderr line names ${why}: ${s.err}`);
    } finally { await f.close(); }
  }
});

test('W5 A9 R2-N3 R-SYNC-C1 a copy.db that is not a database is store_corrupt', async () => {
  const { b, f, r } = await box();
  try {
    f.post(WEB, { text: 'one' });
    await cli(b, ['sync'], at(T0), r);
    writeFileSync(copyPath(b), Buffer.alloc(8192, 0x41));
    const s = await cli(b, ['sync'], at(T0 + MIN), r);
    assert.deepStrictEqual([pulledOf(s), s.code], [{ boards: [], inbox: 'unreadable' }, 1], `${s.out} ${s.err}`);
    assert.strictEqual(skipLines(s, 'store_corrupt').length, 1, `one stderr line names store_corrupt: ${s.err}`);
  } finally { await f.close(); }
});

test('W5 A9 R2-N3 R-SYNC-C1 a copy.db that another process holds when the pull opens it is store_busy', async () => {
  const { b, f, r } = await box();
  let holder = null;
  try {
    f.post(WEB, { text: 'one' });
    await cli(b, ['sync'], at(T0), r);
    // An exclusive lock (locking_mode EXCLUSIVE, then a write) keeps every other connection out, even from a read.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    holder = new DatabaseSync(copyPath(b));
    holder.exec('PRAGMA locking_mode=EXCLUSIVE');
    holder.exec('BEGIN EXCLUSIVE');
    holder.exec('DELETE FROM staging');
    holder.exec('COMMIT');
    const s = await cli(b, ['sync'], at(T0 + MIN), r);
    assert.deepStrictEqual([pulledOf(s), s.code], [{ boards: [], inbox: 'unreadable' }, 1], `${s.out} ${s.err}`);
    assert.strictEqual(skipLines(s, 'store_busy').length, 1, `one stderr line names store_busy: ${s.err}`);
  } finally {
    holder?.close();
    await f.close();
  }
});

test('W2-2 N1 R-SYNC-C1 thread reads: 404 drops the thread, a reply it no longer lists goes, 403 is forbidden', async () => {
  const { b, f, r } = await box();
  try {
    const [gone, kept, closed] = await dirtyRoots(b, f, r, 3);
    const reply = f.post(WEB, { text: 'a reply', re: kept }).id;
    await cli(b, ['sync'], {}, r);
    assert.ok(copyIds(b).includes(reply), 'the reply is copied');
    for (const id of [gone, kept]) f.setTask(WEB, id, taskView('claimed'), 'task.claimed');
    f.answer = (e) => {
      if (threadOf(e) === gone) return { status: 404, body: errorBody('message_not_found') };
      if (threadOf(e) === kept) {
        const out = f.serve(e);
        return { ...out, body: { ...out.body, replies: [] } };
      }
      return null;
    };
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(s)?.status, 'ok', `${s.out} ${s.err}`);
    assert.ok(!copyIds(b).includes(gone), 'a thread read that gets 404 drops the thread');
    assert.ok(!copyIds(b).includes(reply), 'a reply that the thread read no longer lists leaves the copy');

    f.setTask(WEB, closed, taskView('claimed'), 'task.claimed');
    f.answer = (e) => (threadOf(e) === closed ? { status: 403, body: errorBody('forbidden') } : null);
    const x = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(x)?.status, 'forbidden', `a thread read that gets 403: ${x.out}`);
  } finally { await f.close(); }
});

test('W2-2 N1 R-SYNC-C1 a link event marks its root for a thread read', async () => {
  const { b, f, r } = await box();
  try {
    const root = f.post(WEB, { text: 'root' }).id;
    const other = f.post(WEB, { text: 'target' }).id;
    await cli(b, ['sync'], {}, r);
    const link = { id: `lnk_${'e'.repeat(12)}`, ref: `example:${WEB}:lnk_${'e'.repeat(12)}`, from: qid(root), to: qid(other), by: 'bob', createdAt: new Date().toISOString(), target: { ref: qid(other), board: WEB, id: other, status: null, stub: false } };
    f.addLink(WEB, root, link);
    f.clear();
    await cli(b, ['sync'], {}, r);
    assert.ok(f.threadReads(WEB).some((e) => threadOf(e) === root), 'the root is read');
    assert.deepStrictEqual((await cli(b, ['read', qid(root)])).result?.links?.map((l) => l.id), [link.id]);
  } finally { await f.close(); }
});

test('W2-2 N1 R-SYNC-C1 a snapshot: a repeated next ends it, too_large halves the limit, a 400 restarts it once', async () => {
  {
    const { b, f, r } = await box();
    try {
      const one = msg('the only message');
      f.answer = (e) => (isSnap(e) ? { status: 200, body: { board: WEB, cursor: f.cursor(), messages: [one], tasks: [], links: [], next: 'p1', more: true } } : null);
      const s = await bounded(b, ['sync'], {}, r);
      assert.ok(s, `the sync ends: ${f.snapshots(WEB).length} snapshot requests`);
      assert.strictEqual(boardOf(s)?.status, 'snapshot_incomplete', s.out);
      assert.ok(f.snapshots(WEB).length <= 3, `${f.snapshots(WEB).length} snapshot requests`);
    } finally { await f.close(); }
  }
  {
    const { b, f, r } = await box();
    try {
      const ids = Array.from({ length: 3 }, (_, i) => f.post(WEB, { text: `m${i}` }).id).sort();
      const pad = overCap();
      f.answer = (e) => (isSnap(e) && Number(f.query(e).get('limit')) > 25 ? { status: 200, body: { pad } } : null);
      const s = await cli(b, ['sync'], {}, r);
      assert.strictEqual(boardOf(s)?.status, 'ok', `${s.out} ${s.err}`);
      assert.deepStrictEqual(f.snapshots(WEB).map((e) => f.query(e).get('limit')).slice(0, 3), ['100', '50', '25'], 'the limit halves');
      assert.deepStrictEqual(copyIds(b), ids);
    } finally { await f.close(); }
  }
  {
    const { b, f, r } = await box();
    try {
      const ids = Array.from({ length: 3 }, (_, i) => f.post(WEB, { text: `m${i}` }).id).sort();
      f.pageSize.snapshot = 1;
      let refused = 0;
      f.answer = (e) => (isSnap(e) && f.query(e).get('after') && !refused++ ? { status: 400, body: errorBody('usage') } : null);
      const s = await cli(b, ['sync'], {}, r);
      assert.strictEqual(boardOf(s)?.status, 'ok', `${s.out} ${s.err}`);
      assert.strictEqual(f.snapshots(WEB).filter((e) => !f.query(e).get('after')).length, 2, 'the snapshot starts again from page 1, once');
      assert.deepStrictEqual(copyIds(b), ids);
    } finally { await f.close(); }
  }
});

test('W2-2 N1 R-ROUTE-C9 a board reason is a code, never the server text', async () => {
  const { b, f, r } = await box();
  try {
    const TEXT = 'words-from-the-server-0c4f';
    f.answer = (e) => (isSnap(e) ? { status: 422, body: { reason: 'snapshot_refused', message: TEXT, hint: TEXT, next: [] } } : null);
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual([boardOf(s)?.status, boardOf(s)?.reason], ['usage', 'snapshot_refused'], s.out);
    const br = await cli(b, ['brief'], {}, r);
    assert.ok(!`${s.out}${br.out}`.includes(TEXT), 'no server text in sync or brief');
  } finally { await f.close(); }
});

test('W2-2 N1 R-VER-C4 a pull success clears a 401 token mark', async () => {
  const { b, f, r } = await box();
  try {
    await cli(b, ['sync'], at(T0), r);
    f.post(WEB, { text: 'second' });
    let once = true;
    f.answer = (e) => (isPath(e, /^\/events$/) && once ? ((once = false), { status: 401, body: errorBody('unauthorized') }) : null);
    await cli(b, ['sync'], at(T0 + 1000), r);
    const marks = async (t) => ((await cli(b, ['brief'], at(t), r)).result?.servers?.find((x) => x.name === 'example')?.marks ?? []).map((m) => m.kind);
    assert.ok((await marks(T0 + 1500)).includes('token'), 'the 401 set a token mark');
    const s = await cli(b, ['sync'], at(T0 + 2000), r);
    assert.strictEqual(boardOf(s)?.status, 'ok', `a 401 mark does not stop the pull: ${s.out} ${s.err}`);
    assert.ok(!f.log.some((e) => e.method === 'POST'), 'no batch went out to clear it');
    assert.ok(!(await marks(T0 + 2500)).includes('token'), 'the pull success cleared the token mark');
  } finally { await f.close(); }
});

test('W2-2 N1 R-VER-C4 a pull reads GET /meta again after a day', async () => {
  const { b, f, r } = await box();
  try {
    await cli(b, ['sync'], at(T0), r);
    f.clear();
    await cli(b, ['sync'], at(T0 + 25 * HOUR), r);
    assert.strictEqual(route(f.log[0] ?? { method: '', path: '' }), 'GET /meta', `the first request a day later: ${f.log.map(route)}`);
  } finally { await f.close(); }
});

test('W2-2 N1 R-LOCAL-C1 follow makes the server store, with no network', async () => {
  const { b, f } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    assert.ok(existsSync(join(b.rk, 'servers', 'example', 'state.db')), 'state.db exists');
    assert.deepStrictEqual(f.log, []);
  } finally { await f.close(); }
});

test('W2-2 N2 R-ROUTE-C9 the post-write pull has one deadline: cut, it is pending and starts no back-off', async () => {
  const { b, f, r } = await box();
  try {
    await cli(b, ['sync'], {}, r);
    f.pageSize.events = 1;
    const e = Array.from({ length: 4 }, (_, i) => f.post(WEB, { text: `e${i}` }).id);
    // The first events page answers at once and the second after 4 s, past the pull's 1.5 s deadline.
    let pages = 0;
    f.answer = (x) => (isPath(x, /^\/events$/) ? { ...f.serve(x), delayMs: pages++ === 0 ? 0 : 4000 } : null);
    f.clear();
    const w = await cli(b, ['post', 'n2', 'a slow pull'], { WAYSTONE_NET_TIMEOUT_MS: '1500' }, r);
    assert.strictEqual(w.result?.state, 'sent', `${w.out} ${w.err}`);
    assert.strictEqual(f.pulls(WEB).length, 2, 'the pull asked for a second page');
    assert.deepStrictEqual([copyIds(b).includes(e[0]), copyIds(b).includes(e[1])], [true, false], 'the deadline cut the second page: only the first is applied');
    f.answer = null;
    const next = await cli(b, ['post', 'n2', 'no back-off'], {}, r);
    assert.strictEqual(next.result?.state, 'sent', `no back-off: ${next.out} ${next.err}`);
  } finally { await f.close(); }
});

test('W2-2 N5 R-SYNC-C1 the snapshot limit doubles after each page that fits, up to 100', async () => {
  const { b, f, r } = await box();
  try {
    Array.from({ length: 100 }, (_, i) => f.post(WEB, { text: `m${i}` }));
    const pad = overCap();
    let large = 2;
    f.answer = (e) => (isSnap(e) && large > 0 ? (large--, { status: 200, body: { pad } }) : null);
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(s)?.status, 'ok', `${s.out} ${s.err}`);
    assert.deepStrictEqual(f.snapshots(WEB).map((e) => f.query(e).get('limit')), ['100', '50', '25', '50', '100']);
    assert.strictEqual(copyIds(b).length, 100);
  } finally { await f.close(); }
});

test('W2-2 R2-2 R-SYNC-C1 a message of 9 MiB is copied; a pull body over 20 MiB is still too_large', async () => {
  const big = 'y'.repeat(9 * 1024 * 1024);
  const textOf = (b, id) => JSON.parse(copyRows(b, 'SELECT json FROM messages WHERE board = ? AND id = ?', [WEB, id])[0]?.json ?? '{}').text;
  {
    const { b, f, r } = await box();
    try {
      // The snapshot page that holds the message is about 9 MB: past the 8 MiB send cap, inside the 20 MiB pull cap.
      const one = f.post(WEB, { text: big }).id;
      const s = await cli(b, ['sync'], {}, r);
      assert.strictEqual(boardOf(s)?.status, 'ok', `${s.out} ${s.err}`);
      assert.deepStrictEqual(f.snapshots(WEB).map((e) => f.query(e).get('limit')), ['100'], 'one snapshot page, at the first limit');
      assert.strictEqual(textOf(b, one)?.length, big.length, 'the copy holds the whole message');
      // An events page of about 9 MB.
      const two = f.post(WEB, { text: big }).id;
      f.clear();
      const e = await cli(b, ['sync'], {}, r);
      assert.strictEqual(boardOf(e)?.status, 'ok', `${e.out} ${e.err}`);
      assert.strictEqual(textOf(b, two)?.length, big.length, 'the events page is applied');
      // A thread read of about 9 MB.
      f.setTask(WEB, one, taskView('ready'));
      f.clear();
      const t = await cli(b, ['sync'], {}, r);
      assert.deepStrictEqual([boardOf(t)?.status, boardOf(t)?.reason ?? null], ['ok', null], `${t.out} ${t.err}`);
      assert.strictEqual(f.threadReads(WEB).length, 1);
      const task = copyRows(b, 'SELECT json FROM tasks WHERE board = ? AND id = ?', [WEB, one]);
      assert.strictEqual(JSON.parse(task[0]?.json ?? '{}').state, 'ready', 'the thread read is applied');
    } finally { await f.close(); }
  }
  {
    const { b, f, r } = await box();
    try {
      f.post(WEB, { text: 'small' });
      const pad = overCap();
      f.answer = (e) => (isSnap(e) ? { status: 200, body: { pad } } : null);
      const s = await cli(b, ['sync'], {}, r);
      assert.strictEqual(boardOf(s)?.status, 'too_large', `${s.out} ${s.err}`);
      const limits = f.snapshots(WEB).map((e) => f.query(e).get('limit'));
      assert.deepStrictEqual([limits[0], limits[limits.length - 1]], ['100', '1'], `the limit halves down to 1: ${limits}`);
    } finally { await f.close(); }
  }
});

test('W2-2 N2 R-ROUTE-C9 the post-write deadline is one for the pull: two pages that each take 60% of it pass it', async () => {
  const { b, f, r } = await box();
  try {
    await cli(b, ['sync'], {}, r);
    f.pageSize.events = 1;
    const e = Array.from({ length: 2 }, (_, i) => f.post(WEB, { text: `e${i}` }).id);
    // A 4 s deadline, and each events page answers after 2.4 s: the second page is cut at 4 s, though no one request
    // takes 4 s.
    f.answer = (x) => (isPath(x, /^\/events$/) ? { ...f.serve(x), delayMs: 2400 } : null);
    f.clear();
    const w = await cli(b, ['post', 'n2', 'two slow pages'], { WAYSTONE_NET_TIMEOUT_MS: '4000' }, r);
    assert.strictEqual(w.result?.state, 'sent', `${w.out} ${w.err}`);
    assert.strictEqual(f.pulls(WEB).length, 2, 'the pull asked for a second page');
    assert.deepStrictEqual([copyIds(b).includes(e[0]), copyIds(b).includes(e[1])], [true, false], 'the shared deadline cut the second page');
  } finally { await f.close(); }
});

test('W2-2 N3 R-SYNC-C1 synced_at and the back-off read the clock when they are set, not when the pull starts', async () => {
  {
    const { b, f, r } = await box();
    try {
      f.post(WEB, { text: 'slow' });
      let asked = 0;
      f.answer = (e) => (isSnap(e) ? ((asked = Date.now()), { ...f.serve(e), delayMs: 1500 }) : null);
      const s = await cli(b, ['sync'], { WAYSTONE_JITTER: '0' }, r);
      assert.strictEqual(boardOf(s)?.status, 'ok', `${s.out} ${s.err}`);
      const synced = Number(copyRows(b, 'SELECT synced_at FROM boards WHERE board = ?', [WEB])[0]?.synced_at);
      assert.ok(synced >= asked + 1400, `synced_at ${synced} is after the slow page came back, ${asked} + 1.5 s`);
    } finally { await f.close(); }
  }
  {
    const { b, f, r } = await box();
    try {
      await cli(b, ['sync'], { WAYSTONE_JITTER: '0' }, r);
      f.post(WEB, { text: 'second' });
      let asked = 0;
      f.answer = (e) => (isPath(e, /^\/events$/) ? ((asked = Date.now()), { status: 503, body: errorBody('unavailable'), delayMs: 2000 }) : null);
      await cli(b, ['sync'], { WAYSTONE_JITTER: '0' }, r);
      assert.ok(asked > 0, 'the sync pulled the board');
      f.answer = null;
      // The first transport back-off is 30 s from the 503, which came 2 s after the request: at 31 s it still holds.
      const w = await cli(b, ['post', 'n3', 'in the back-off'], at(asked + 31_000), r);
      assert.deepStrictEqual([w.result?.state, w.result?.reason], ['queued', 'backoff'], `${w.out} ${w.err}`);
    } finally { await f.close(); }
  }
});

test('W2-2 R2-N2 R-SYNC-C1 a link that a thread read gives is stored with the slim target of a snapshot', async () => {
  const { b, f, r } = await box();
  try {
    const root = f.post(WEB, { text: 'root' }).id;
    const other = f.post(WEB, { text: 'target task' }).id;
    f.setTask(WEB, other, taskView('ready'));
    await cli(b, ['sync'], {}, r);
    const id = `lnk_${'f'.repeat(12)}`;
    // A thread read keeps the full target (R-SNAP-6): with its message and its task view.
    const target = { ref: qid(other), board: WEB, id: other, status: 'ready', stub: false, kind: 'task', message: f.message(WEB, other), task: taskView('ready') };
    f.addLink(WEB, root, { id, ref: qid(id), from: qid(root), to: qid(other), by: 'bob', createdAt: new Date().toISOString(), target });
    f.clear();
    await cli(b, ['sync'], {}, r);
    assert.ok(f.threadReads(WEB).some((e) => threadOf(e) === root), 'the root is read');
    const SLIM = ['board', 'id', 'kind', 'ref', 'status', 'stub'];
    const stored = copyRows(b, 'SELECT json FROM links WHERE board = ?', [WEB]).map((x) => JSON.parse(x.json));
    assert.deepStrictEqual(stored.map((l) => [l.id, Object.keys(l.target ?? {}).sort()]), [[id, SLIM]], 'copy.db holds the slim target');
    const shown = (await cli(b, ['read', qid(root)])).result?.links ?? [];
    assert.deepStrictEqual(shown.map((l) => Object.keys(l.target ?? {}).sort()), [SLIM], 'read shows the slim target');
  } finally { await f.close(); }
});
