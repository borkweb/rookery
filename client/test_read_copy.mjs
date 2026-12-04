// W2-2 reads: read <server>:<board>:<id>, inbox and brief show the copy with no network (R-ROUTE-C8, R-VER-C6), never
// create it (G24), leave deleted messages out (G13), and give server items their own shape (G16) after the local ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { refusal } from './fakeserver.mjs';
import { ALICE, newRook, rkAsync, routedRepo, tokenEnv, writeRouting } from './testkit.mjs';
import { MIN, T0, WEB, at, box, cli, copyPath, copyRows, keys, qid, serverItem } from './test_pull_kit.mjs';

const LOCAL_KEYS = ['age', 'answer', 'board', 'by', 'channel', 'createdAt', 'id', 'options', 'question', 'recommendation', 'source', 'type'];
const SERVER_KEYS = [...LOCAL_KEYS, 'where'].sort();
const text = async (b, args, extra = {}, cwd) => (await rkAsync(b, args, tokenEnv(ALICE, extra), { cwd })).out;
const localCard = (b, n) => cli(b, ['card', 'local/q', '--status', 'needs-decision', '--asked', `ask ${n}`, '--did', `did ${n}`, '--question', `local question ${n}?`]);
const serverOf = (r, name = 'example') => r.result?.servers?.find((s) => s.name === name);

test('W2-2 C27 R-VER-C6 read and brief use the copy while marked', async () => {
  const { b, f, r } = await box();
  try {
    const m = f.post(WEB, { text: 'copied' }).id;
    await cli(b, ['sync'], at(T0), r);
    f.answer = (e) => {
      if (e.path !== '/batch') return null;
      f.meta.contract = { minimum: '0.5.0', current: '0.6.0' };
      return refusal({ upgrade: 'client' });
    };
    const w = await cli(b, ['post', 'c27', 'refused'], at(T0 + MIN), r);
    assert.strictEqual(w.result?.reason, 'upgrade_required', `${w.out} ${w.err}`);
    const later = at(T0 + 2 * MIN);
    const read = await cli(b, ['read', qid(m)], later);
    assert.strictEqual(read.result?.message?.id, m, `${read.out} ${read.err}`);
    const br = await cli(b, ['brief'], later, r);
    assert.strictEqual(Date.parse(serverOf(br)?.copy?.syncedAt), T0, `the copy's last sync time: ${br.out}`);
    assert.match(await text(b, ['brief'], later, r), /using the copy/);
  } finally { await f.close(); }
});

test('W2-2 C30 R-ROUTE-C8 a plain id never reads the copy', async () => {
  const { b, f, r } = await box();
  try {
    const m = f.post(WEB, { text: 'copied' }).id;
    await cli(b, ['sync'], {}, r);
    f.clear();
    const plain = await cli(b, ['read', m]);
    assert.strictEqual(plain.error?.reason, 'message_not_found', `${plain.out} ${plain.err}`);
    const q = await cli(b, ['read', qid(m)]);
    assert.deepStrictEqual([q.code, q.result?.ref, q.result?.where, q.result?.message?.id], [0, qid(m), `example:${WEB}`, m], `${q.out} ${q.err}`);
    assert.deepStrictEqual(f.log, [], 'no request');
  } finally { await f.close(); }
});

test('W2-2 C31 R-ROUTE-C8 reads stay offline and create nothing', async () => {
  const { b, f, r } = await box();
  try {
    const m = f.post(WEB, { text: 'copied' }).id;
    await cli(b, ['sync'], {}, r);
    f.clear();
    for (const args of [['read', qid(m)], ['inbox'], ['brief'], ['outbox']]) {
      const x = await cli(b, args, {}, r);
      assert.strictEqual(x.code, 0, `${args[0]}: ${x.out} ${x.err}`);
    }
    assert.deepStrictEqual(f.log, [], 'the reads sent nothing');

    const b2 = newRook();
    const r2 = routedRepo(b2, { url: f.url });
    for (const args of [['read', qid(m)], ['inbox'], ['brief'], ['outbox']]) await cli(b2, args, {}, r2);
    assert.deepStrictEqual(f.log, [], 'reads on a home with no copy send nothing');
    assert.strictEqual(existsSync(copyPath(b2)), false, 'and create no copy.db');
  } finally { await f.close(); }
});

test('W2-2 C37 R-ROUTE-C8 deleted reads as absent', async () => {
  const { b, f, r } = await box();
  try {
    const root = f.post(WEB, { text: 'root' }).id;
    const gone = f.post(WEB, { text: 'deleted reply', re: root }).id;
    const kept = f.post(WEB, { text: 'kept reply', re: root }).id;
    const d = f.post(WEB, { text: 'deleted root' }).id;
    await cli(b, ['sync'], {}, r);
    f.del(WEB, d);
    f.del(WEB, gone);
    await cli(b, ['sync'], {}, r);
    const x = await cli(b, ['read', qid(d)]);
    assert.strictEqual(x.error?.reason, 'message_not_found', `${x.out} ${x.err}`);
    const t = await cli(b, ['read', qid(root)]);
    assert.deepStrictEqual(t.result?.replies?.map((m) => m.id), [kept], `${t.out} ${t.err}`);
  } finally { await f.close(); }
});

test('W2-2 C49 R-VER-C6 brief --json servers copy', async () => {
  const { b, f, r } = await box();
  try {
    const before = await cli(b, ['brief'], {}, r);
    assert.strictEqual(serverOf(before)?.copy, null, `copy is null with no copy.db: ${before.out}`);
    // Two boards synced at different times: the server's time is the older one.
    f.addBoard('ops');
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    await cli(b, ['sync'], at(T0), r);
    f.forbid.add('ops');
    await cli(b, ['sync'], at(T0 + MIN), r);
    const two = serverOf(await cli(b, ['brief'], at(T0 + 2 * MIN), r))?.copy;
    assert.deepStrictEqual(Object.fromEntries(two.boards.map((x) => [x.board, Date.parse(x.syncedAt)])), { ops: T0, [WEB]: T0 + MIN }, JSON.stringify(two));
    assert.strictEqual(Date.parse(two.syncedAt), T0, "the server's syncedAt is its oldest board's");
    f.forbid.delete('ops');
    assert.strictEqual((await cli(b, ['unfollow', 'example:ops'])).code, 0);
    await cli(b, ['sync'], {}, r);
    const after = await cli(b, ['brief'], {}, r);
    const copy = serverOf(after)?.copy;
    assert.deepStrictEqual(keys(copy), ['age', 'boards', 'syncedAt'], after.out);
    assert.ok(copy.boards.length >= 1);
    for (const x of copy.boards) assert.deepStrictEqual(keys(x), ['board', 'reason', 'status', 'syncedAt']);

    // 60 more servers at the same URL, each routed: every one fails its name check, so the brief has 60 warnings.
    const servers = { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' } };
    const projects = [{ remotes: ['git.example.test/org/web'], server: 'example', board: WEB }];
    for (let i = 10; i < 70; i++) {
      servers[`s${i}`] = { url: f.url, token: 'env:WAYSTONE_TOKEN' };
      projects.push({ remotes: [`git.example.test/org/s${i}`], server: `s${i}`, board: WEB });
    }
    writeRouting(b, { servers, projects });
    await cli(b, ['sync'], at(T0), r);
    // One clock for both briefs, so the copy's age is the same in each.
    const many = await cli(b, ['brief'], at(T0 + MIN), r);
    assert.ok(many.result.warnings.length >= 60, `60 warnings: ${many.result.warnings.length}`);
    const age = serverOf(many)?.copy?.age;
    const lines = (await text(b, ['brief'], at(T0 + MIN), r)).trimEnd().split('\n');
    assert.ok(lines.length <= 58, `${lines.length} lines`);
    assert.ok(lines.some((l) => l.includes('example') && l.includes(age)), `the copy line of example, with its age ${age}:\n${lines.join('\n')}`);
  } finally { await f.close(); }
});

test('W2-2 C50 R-ROUTE-C8 inbox server items by type', async () => {
  const { b, f, r } = await box();
  try {
    const local = await localCard(b, 1);
    assert.strictEqual(local.code, 0, `${local.out} ${local.err}`);
    const items = {
      card: serverItem('card'),
      source: serverItem('card', { source: 'tracker' }),
      task: serverItem('task'),
      stuck: serverItem('stuck'),
      link: serverItem('link'),
    };
    // Items that the client must drop (review r1 I3): an id that is not a qualified ID, an id whose board part is not
    // the item's board, a board that breaks the board pattern, and an unknown type.
    const bad = [
      serverItem('card', { id: `example:${WEB}:msg_aaaaaaaa$(touch ${b.root}/pwned)` }),
      serverItem('card', { id: `example:other:msg_${'b'.repeat(12)}` }),
      serverItem('card', { id: `example:Bad:msg_${'c'.repeat(12)}`, board: 'Bad' }),
      serverItem('verdict', { id: `example:${WEB}:msg_${'d'.repeat(12)}` }),
    ];
    f.inboxItems = [...Object.values(items), ...bad];
    await cli(b, ['sync'], {}, r);
    const stored = copyRows(b, 'SELECT json FROM inbox').map((x) => JSON.parse(x.json).id).sort();
    assert.deepStrictEqual(stored, Object.values(items).map((x) => x.id).sort(), 'copy.db stores no bad item (review r2 F03)');
    const all = (await cli(b, ['inbox'])).result?.items ?? [];
    const mine = all.filter((i) => !('where' in i));
    assert.strictEqual(mine.length, 1, 'the local card');
    assert.deepStrictEqual(keys(mine[0]), LOCAL_KEYS, 'a local item keeps its keys');
    const p = mine[0].answer.split(' resolve ')[0];
    const got = Object.fromEntries(all.filter((i) => 'where' in i).map((i) => [i.id, i]));
    for (const [what, item] of Object.entries(items)) {
      const x = got[item.id];
      assert.ok(x, `${what}: listed`);
      assert.deepStrictEqual(keys(x), what === 'stuck' ? [...SERVER_KEYS, 'fix'].sort() : SERVER_KEYS, `${what}: keys`);
      assert.strictEqual(x.where, `example:${WEB}`, `${what}: where`);
    }
    assert.strictEqual(got[items.card.id].answer, `${p} resolve ${items.card.id} --answer "<text>"`);
    assert.strictEqual(got[items.source.id].answer, null);
    assert.strictEqual(got[items.task.id].answer, `${p} resolve ${items.task.id} --answer "<text>"`);
    assert.strictEqual(got[items.stuck.id].answer, `${p} tasks needs ${items.stuck.id} --none`);
    assert.deepStrictEqual(got[items.stuck.id].fix, [`${p} tasks needs ${items.stuck.id} --none`, `${p} tasks cancel ${items.stuck.id} "<reason>"`]);
    assert.strictEqual(got[items.link.id].answer, null);
    assert.strictEqual(all.length, 1 + Object.keys(items).length, `the bad items are dropped: ${all.map((i) => i.id).join(' ')}`);
    assert.ok(!JSON.stringify(all).includes('$('), 'no item carries the shell text');
    // An item already in copy.db is checked again before it is shown.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(copyPath(b));
    try {
      db.exec('PRAGMA busy_timeout=5000');
      db.prepare('INSERT INTO inbox (board, json) VALUES (?, ?)').run(WEB, JSON.stringify(serverItem('card', { id: `example:${WEB}:msg_aaaaaaaa$(touch ${b.root}/pwned)` })));
    } finally { db.close(); }
    const shown = (await cli(b, ['inbox'])).result?.items ?? [];
    assert.ok(!JSON.stringify(shown).includes('$('), 'an item planted in copy.db with shell text is not shown');
  } finally { await f.close(); }
});

test('W2-2 N4 R-VER-C6 the server copy age leaves out an unsynced board', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    const servers = { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' } };
    const web = { remotes: ['git.example.test/org/web'], server: 'example', board: WEB };
    writeRouting(b, { servers, projects: [web, { remotes: ['git.example.test/org/ops'], server: 'example', board: 'ops' }] });
    await cli(b, ['sync'], at(T0), r);
    // ops leaves the routing, and so the synced set, by no unfollow: it keeps its copy with the status unsynced.
    writeRouting(b, { servers, projects: [web] });
    await cli(b, ['sync'], at(T0 + MIN), r);
    const copy = serverOf(await cli(b, ['brief'], at(T0 + 2 * MIN), r))?.copy;
    const ops = copy?.boards?.find((x) => x.board === 'ops');
    assert.deepStrictEqual([ops?.status, Date.parse(ops?.syncedAt)], ['unsynced', T0], JSON.stringify(copy));
    assert.strictEqual(Date.parse(copy.syncedAt), T0 + MIN, "the server's syncedAt is that of its synced boards only");
  } finally { await f.close(); }
});

test('W2-2 C51 R-ROUTE-C8 inbox and brief merge order', async () => {
  const { b, f, r } = await box();
  try {
    const locals = [];
    for (const n of [1, 2, 3]) locals.push((await localCard(b, n)).result?.message?.id);
    const base = Date.parse('2029-06-01T00:00:00.000Z');
    // The server's order, which is not the order of createdAt: the client keeps it.
    f.inboxItems = Array.from({ length: 7 }, (_, i) => serverItem('card', { createdAt: new Date(base - i * MIN).toISOString(), question: `server ${i}` }));
    await cli(b, ['sync'], {}, r);
    const ids = ((await cli(b, ['inbox'])).result?.items ?? []).map((i) => i.id);
    const want = [...locals, ...f.inboxItems.map((i) => i.id)];
    assert.deepStrictEqual(ids, want, 'local items first, then the server items in its order');
    const shown = (await text(b, ['brief'])).split('\n').map((l) => /^\[\d+\] \S+ (\S+)/.exec(l)?.[1]).filter(Boolean);
    assert.deepStrictEqual(shown, want.slice(0, 8), 'brief shows the first 8 of the merged list');
  } finally { await f.close(); }
});
