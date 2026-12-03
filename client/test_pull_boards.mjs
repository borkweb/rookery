// W2-2 pull: one board's trouble stays with that board (G6 too_large, 403, the inbox), follow and unfollow (G20, G21,
// G27, R-LOCAL-C1), and a long pull does not hold up writes (G19).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorBody, HANG } from './fakeserver.mjs';
import { WEB, box, boardOf, cli, copyIds, copyPath, fileBytes, isPath, qid, rowsNaming, serverItem, until } from './test_pull_kit.mjs';

const isEvents = (e) => isPath(e, /^\/events$/);

test('W2-2 C29 R-ROUTE-C9 too_large is a board status', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    await cli(b, ['sync'], {}, r);
    f.post(WEB, { text: 'web' });
    const o = f.post('ops', { text: 'ops' }).id;
    const pad = 'x'.repeat(9 * 1024 * 1024);
    f.answer = (e) => (isEvents(e) && f.query(e).get('boards') === WEB ? { status: 200, body: { events: [], cursor: f.cursor(), more: false, pad } } : null);
    f.clear();
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(s)?.status, 'too_large', `${s.out} ${s.err}`);
    const limits = f.pulls(WEB).map((e) => f.query(e).get('limit'));
    assert.deepStrictEqual([limits[0], limits[limits.length - 1]], ['100', '1'], `the limit halves from 100 down to 1: ${limits}`);
    assert.strictEqual(boardOf(s, 'ops')?.status, 'ok', 'the other board is pulled');
    assert.ok(copyIds(b, 'ops').includes(o));
    f.answer = null;
    const w = await cli(b, ['post', 'c29', 'after a large page'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', `no back-off: ${w.out} ${w.err}`);
  } finally { await f.close(); }
});

test('W2-2 C32 R-ROUTE-C9 403 on one board', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    const m = f.post(WEB, { text: 'kept' }).id;
    const item = serverItem('card');
    f.inboxItems = [item];
    await cli(b, ['sync'], {}, r);
    f.forbid.add(WEB);
    f.post('ops', { text: 'ops' });
    f.clear();
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(s)?.status, 'forbidden', `${s.out} ${s.err}`);
    assert.deepStrictEqual(copyIds(b), [m], 'the forbidden board keeps its rows');
    assert.strictEqual((await cli(b, ['read', qid(m)])).result?.message?.id, m, 'and stays readable');
    assert.strictEqual(boardOf(s, 'ops')?.status, 'ok', 'the other board is pulled');
    const inbox = f.inboxReads();
    assert.strictEqual(inbox.length, 1, 'one /inbox request');
    assert.strictEqual(f.query(inbox[0]).get('boards'), 'ops', '/inbox names only the boards that pulled ok');
    const items = ((await cli(b, ['inbox'])).result?.items ?? []).map((i) => i.id);
    assert.ok(items.includes(item.id), "the forbidden board's inbox item is kept: the refresh replaced only ops");
  } finally { await f.close(); }
});

test('W2-2 C33 R-ROUTE-C9 inbox failure keeps the old items', async () => {
  const { b, f, r } = await box();
  try {
    const item = serverItem('card');
    f.inboxItems = [item];
    await cli(b, ['sync'], {}, r);
    const ids = async () => (await cli(b, ['inbox'])).result?.items?.map((i) => i.id) ?? [];
    assert.ok((await ids()).includes(item.id), 'sync 1 copied the item');
    f.answer = (e) => (isPath(e, /^\/inbox$/) ? { status: 500, body: errorBody('internal') } : null);
    await cli(b, ['sync'], {}, r);
    assert.ok(f.inboxReads().length >= 2, 'sync 2 asked for the inbox');
    assert.ok((await ids()).includes(item.id), 'the item is still listed');
  } finally { await f.close(); }
});

test('W2-2 C38 R-ROUTE-C9 unfollow', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops', 'dev'] });
  try {
    const named = await cli(b, ['unfollow', `example:${WEB}`]);
    assert.deepStrictEqual([named.code, named.error?.reason], [2, 'usage'], `${named.out} ${named.err}`);
    assert.match(`${named.error?.message} ${named.error?.hint}`, /routing/, 'the error names the config');

    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    f.post('ops', { text: 'ops' });
    const item = serverItem('card', { board: 'ops' });
    f.inboxItems = [item];
    await cli(b, ['sync'], {}, r);
    assert.strictEqual(copyIds(b, 'ops').length, 1, 'sync copied ops');
    const listed = async () => ((await cli(b, ['inbox'])).result?.items ?? []).map((i) => i.id);
    assert.ok((await listed()).includes(`example:ops:${item.id.split(':')[2]}`), 'and its inbox item');
    const u = await cli(b, ['unfollow', 'example:ops']);
    assert.strictEqual(u.code, 0, `${u.out} ${u.err}`);
    assert.deepStrictEqual(rowsNaming(b, 'ops'), {}, 'no row of ops is left');
    assert.deepStrictEqual((await listed()).filter((id) => id.startsWith('example:ops:')), [], 'and inbox lists no item of ops');
    f.inboxItems = [];

    // A pull that is applying a board's page when unfollow drops it commits nothing for that board.
    assert.strictEqual((await cli(b, ['follow', 'example:dev'])).code, 0);
    f.post('dev', { text: 'dev 1' });
    await cli(b, ['sync'], {}, r);
    f.post('dev', { text: 'dev 2' });
    f.answer = (e) => (isEvents(e) && f.query(e).get('boards') === 'dev' ? { ...f.serve(e), delayMs: 2500 } : null);
    f.clear();
    const running = cli(b, ['sync'], {}, r);
    await until(() => f.pulls('dev').length >= 1, 15_000, "sync's pull of dev");
    const d = await cli(b, ['unfollow', 'example:dev']);
    assert.strictEqual(d.code, 0, `${d.out} ${d.err}`);
    await running;
    assert.deepStrictEqual(rowsNaming(b, 'dev'), {}, 'the pull brought no row of dev back');
  } finally { await f.close(); }
});

test('W2-2 C39 R-LOCAL-C1 follow and unfollow are writes', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    const m = f.post(WEB, { text: 'copied' }).id;
    await cli(b, ['sync'], {}, r);
    const RO = { ROOKERY_READONLY: '1' };
    for (const verb of ['follow', 'unfollow']) {
      const x = await cli(b, [verb, 'example:ops'], RO);
      assert.strictEqual(x.error?.reason, 'read_only', `${verb}: ${x.out} ${x.err}`);
    }
    for (const args of [['read', qid(m)], ['inbox'], ['brief']]) {
      const x = await cli(b, args, RO, r);
      assert.strictEqual(x.code, 0, `${args[0]}: ${x.out} ${x.err}`);
    }
  } finally { await f.close(); }
});

test('W2-2 C40 R-ROUTE-C9 follow checks its input', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    await cli(b, ['sync'], {}, r);
    const before = fileBytes(copyPath(b));
    for (const arg of ['example:a,b', 'example:Bad', 'nosuch:web']) {
      const x = await cli(b, ['follow', arg]);
      assert.deepStrictEqual([x.code, x.error?.reason], [2, 'usage'], `${arg}: ${x.out} ${x.err}`);
    }
    assert.ok(fileBytes(copyPath(b)).equals(before), 'copy.db is unchanged');
    f.clear();
    const on = await cli(b, ['follow', 'example:ops']);
    assert.deepStrictEqual([on.code, on.result], [0, { server: 'example', board: 'ops', following: true }], `${on.out} ${on.err}`);
    const again = await cli(b, ['follow', 'example:ops']);
    assert.deepStrictEqual([again.code, again.result?.following], [0, true], 'a second follow changes nothing');
    const off = await cli(b, ['unfollow', 'example:ops']);
    assert.deepStrictEqual([off.code, off.result], [0, { server: 'example', board: 'ops', following: false }], `${off.out} ${off.err}`);
    assert.deepStrictEqual(f.log, [], 'follow and unfollow run no network');
  } finally { await f.close(); }
});

test('W2-2 C43 R-ROUTE-C9 pulls do not hold up writes', async () => {
  const { b, f, r } = await box();
  try {
    f.post(WEB, { text: 'a board to copy' });
    f.answer = (e) => (isPath(e, /^\/boards\/[^/]+\/snapshot$/) ? HANG : null);
    const running = cli(b, ['sync'], { ROOKERY_NET_TIMEOUT_MS: '4000' }, r);
    await until(() => f.snapshots(WEB).length >= 1, 15_000, 'the snapshot request');
    const w = await cli(b, ['post', 'c43', 'while a pull hangs'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', `${w.out} ${w.err}`);
    await running;
  } finally { await f.close(); }
});

test('W2-2 C63 R-ROUTE-C9 unfollow of a written-to board', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'web'] });
  try {
    f.post('web', { text: 'on web' });
    const w1 = await cli(b, ['post', 'c63', 'first', '--board', 'example:web'], {}, r);
    assert.strictEqual(w1.result?.state, 'sent', `${w1.out} ${w1.err}`);
    await cli(b, ['sync'], {}, r);
    assert.ok(f.snapshots('web').length >= 1 && copyIds(b, 'web').length >= 1, 'sync copied the written-to board');
    const u = await cli(b, ['unfollow', 'example:web']);
    assert.strictEqual(u.code, 0, `${u.out} ${u.err}`);
    f.clear();
    await cli(b, ['sync'], {}, r);
    const forWeb = f.log.filter((e) => /^\/boards\/web\//.test(e.path) || (f.query(e).get('boards') ?? '').split(',').includes('web'));
    assert.deepStrictEqual(forWeb.map((e) => e.path), [], 'the next sync sends no request for web');
    assert.deepStrictEqual(rowsNaming(b, 'web'), {}, 'web has no rows');
    const w2 = await cli(b, ['post', 'c63', 'second', '--board', 'example:web'], {}, r);
    assert.strictEqual(w2.result?.state, 'sent', `${w2.out} ${w2.err}`);
    f.clear();
    await cli(b, ['sync'], {}, r);
    assert.strictEqual(f.snapshots('web').length, 1, 'after another write, the next sync reads web again');
  } finally { await f.close(); }
});
