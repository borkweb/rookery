// W2-2 pull: re-reads. R-SYNC-C1 on 410 and on a 400 for `after` (G9), a crash in the middle of a re-read (G7
// needs_snapshot), a URL change (G10) and a token change (G11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOB, writeRouting } from './testkit.mjs';
import { HANG, errorBody } from './fakeserver.mjs';
import { KEY, T0, WEB, at, afters, box, boardOf, cli, copyIds, isPath, killWhen, qid, refusePosts, serverItem, snapFake } from './test_pull_kit.mjs';

const isSnap = (e) => isPath(e, /^\/boards\/[^/]+\/snapshot$/);
const boardIn = (e) => decodeURIComponent(e.path.split('?')[0].split('/')[2]);

// The `after` of the first /events request for `board` logged after that board's snapshot.
function afterSnapshot(f, board) {
  const i = f.log.findIndex((e) => isSnap(e) && boardIn(e) === board);
  const e = f.log.slice(i + 1).find((x) => isPath(x, /^\/events$/) && f.query(x).get('boards') === board);
  return e ? f.query(e).get('after') : undefined;
}

test('W2-2 C23 R-SYNC-C1 410 re-reads every synced board', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    refusePosts(f);
    const held = await cli(b, ['post', 'c23', 'refused'], {}, r);
    assert.strictEqual(held.result?.state, 'refused', `${held.out} ${held.err}`);
    f.post(WEB, { text: 'web 1' });
    f.post('ops', { text: 'ops 1' });
    await cli(b, ['sync'], {}, r);
    const before = await cli(b, ['outbox'], at(T0), r);
    assert.match(before.out, /refused/, 'the outbox holds the refused op');

    const a = f.post(WEB, { text: 'web 2' }).id;
    const o = f.post('ops', { text: 'ops 2' }).id;
    const item = serverItem('card');
    f.inboxItems = [item];
    f.expireNext = WEB;
    f.clear();
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual([f.snapshots(WEB).length, f.snapshots('ops').length], [1, 1], `each board is read again once: ${s.out} ${s.err}`);
    const head = f.cursor();
    assert.deepStrictEqual([afterSnapshot(f, WEB), afterSnapshot(f, 'ops')], [head, head], "each board continues from its new first page's cursor");
    assert.strictEqual(boardOf(s)?.status, 'reread', s.out);
    assert.ok(copyIds(b).includes(a) && copyIds(b, 'ops').includes(o), 'both copies hold the new posts');
    assert.ok(((await cli(b, ['inbox'])).result?.items ?? []).some((i) => i.id === item.id), 'the inbox of the boards read again is refreshed');
    assert.strictEqual((await cli(b, ['outbox'], at(T0), r)).out, before.out, 'outbox --json is byte-equal');
  } finally { await f.close(); }
});

test('W2-2 C24 R-SYNC-C1 400 on after is a re-read, once', async () => {
  const { b, f, r } = await box();
  try {
    await cli(b, ['sync'], {}, r);
    f.answer = (e) => (isPath(e, /^\/events$/) && f.query(e).get('after') ? { status: 400, body: errorBody('usage') } : null);
    f.clear();
    // Bounded: a client that re-reads again on every 400 never ends this sync, so it gets 20 seconds.
    let child = null;
    let timer = null;
    const ended = cli(b, ['sync'], {}, r, { onStart: (p) => { child = p; } });
    const late = new Promise((res) => { timer = setTimeout(() => res(null), 20_000); });
    const s = await Promise.race([ended, late]);
    clearTimeout(timer);
    if (!s) { child?.kill('SIGKILL'); await ended; }
    assert.ok(s, `the sync ends: ${f.snapshots(WEB).length} snapshots in 20 seconds`);
    assert.strictEqual(f.snapshots(WEB).length, 1, `one re-read: ${s.out} ${s.err}`);
    assert.strictEqual(f.pulls(WEB).length, 2, 'the pull before the re-read and the one after it');
    assert.strictEqual(boardOf(s)?.status, 'usage', s.out);
  } finally { await f.close(); }
});

test('W2-2 C25 R-SYNC-C1 a crash during a re-read', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    await cli(b, ['sync'], {}, r);
    let first = null;
    f.answer = (e) => {
      if (!isSnap(e)) return null;
      first ??= boardIn(e);
      return boardIn(e) === first ? null : HANG;
    };
    f.expireNext = true;
    f.clear();
    await killWhen(b, ['sync'], {}, r, () => f.snapshots().some((e) => boardIn(e) !== first), "the second board's snapshot");
    const second = first === WEB ? 'ops' : WEB;
    f.answer = null;
    f.clear();
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual([f.snapshots(second).length, f.snapshots(first).length], [1, 0], `the next sync reads ${second} again without a 410, and only it: ${s.out} ${s.err}`);
  } finally { await f.close(); }
});

test('W2-2 C44 R-ROUTE-C10 a URL change snapshots again', async () => {
  const { b, f, r } = await box();
  const g = await snapFake({ name: 'example' });
  try {
    const old = f.post(WEB, { text: 'from the first store' }).id;
    const item = serverItem('card');
    f.inboxItems = [item];
    await cli(b, ['sync'], {}, r);
    assert.strictEqual((await cli(b, ['read', qid(old)])).code, 0, 'sync 1 copied it');
    const items = async () => ((await cli(b, ['inbox'])).result?.items ?? []).map((i) => i.id);
    assert.ok((await items()).includes(item.id), 'and the inbox item');
    // The second store's inbox fails, so only the URL change can drop the first store's items.
    g.answer = (e) => (isPath(e, /^\/inbox$/) ? { status: 500, body: errorBody('internal') } : null);
    const fresh = g.post(WEB, { text: 'from the second store' }).id;
    writeRouting(b, { servers: { example: { url: g.url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'example', board: WEB }] });
    await cli(b, ['sync'], {}, r);
    assert.strictEqual(g.snapshots(WEB).length, 1, 'the board is read again from the new URL');
    assert.deepStrictEqual(copyIds(b), [fresh], 'no message of the first store is left');
    const gone = await cli(b, ['read', qid(old)]);
    assert.strictEqual(gone.error?.reason, 'message_not_found', `${gone.out} ${gone.err}`);
    assert.deepStrictEqual(await items(), [], "no inbox item of the first store is left");
  } finally { await f.close(); await g.close(); }
});

test('W2-2 C45 R-SYNC-C1 a token change drops the copy', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    const w = f.post(WEB, { text: 'web' }).id;
    f.post('ops', { text: 'only alice may read this' });
    const item = serverItem('card', { board: 'ops' });
    f.inboxItems = [item];
    await cli(b, ['sync'], {}, r);
    assert.strictEqual(copyIds(b, 'ops').length, 1, 'sync 1 copied ops');
    const items = async () => ((await cli(b, ['inbox'])).result?.items ?? []).map((i) => i.id);
    assert.ok((await items()).includes(item.id), "and alice's inbox item on ops");
    const bobOnOps = (e) => e.headers.authorization === `Bearer ${BOB}` && (f.query(e).get('boards') === 'ops' || /^\/boards\/ops\//.test(e.path));
    f.answer = (e) => (bobOnOps(e) ? { status: 403, body: errorBody('forbidden') } : null);
    f.clear();
    await cli(b, ['sync'], { WAYSTONE_TOKEN: BOB }, r);
    assert.strictEqual(f.snapshots(WEB).length, 1, 'every board is read again');
    assert.deepStrictEqual(copyIds(b, 'ops'), [], 'a board the new token cannot read has no rows');
    assert.deepStrictEqual(copyIds(b), [w], 'the board it can read is copied again');
    assert.ok(!(await items()).includes(item.id), "the old token's inbox item is gone");
  } finally { await f.close(); }
});
