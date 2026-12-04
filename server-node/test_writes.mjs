// test_writes.mjs — reply, edit, delete, react and label (R-MSG-6 to R-MSG-9, R-MSG-11, R-OWN, R-REV, R-LABEL-3 to
// R-LABEL-5, R-PREC-3, R-PREC-4, R-IDEM-4), and the channel reads (R-MSG-10, R-MSG-12, R-TIME-5, R-LABEL-6).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setLabels } from './lib/labels.mjs';
import { HERE, ROOT, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const post = (o = {}, board = 'alpha') => s.req('POST', `/boards/${board}/messages`, { person: o.person ?? 'alice', agent: o.agent, key: o.key, body: { channel: o.channel ?? 'w', text: o.text ?? 'hello', ...(o.labels ? { labels: o.labels } : {}) } });
const msg = (id, o = {}) => s.req(o.method ?? 'GET', `/boards/${o.board ?? 'alpha'}/messages/${id}${o.suffix ?? ''}`, { person: o.person ?? 'alice', agent: o.agent, key: o.key, body: o.body });
const reply = (id, body, o = {}) => msg(id, { ...o, method: 'POST', suffix: '/replies', body });
const edit = (id, body, o = {}) => msg(id, { ...o, method: 'PATCH', body });
const del = (id, o = {}) => msg(id, { ...o, method: 'DELETE', suffix: o.ifRevision === undefined ? '' : `?ifRevision=${o.ifRevision}` });
const react = (id, body, o = {}) => msg(id, { ...o, method: 'POST', suffix: '/reactions', body });
const label = (id, body, o = {}) => msg(id, { ...o, method: 'POST', suffix: '/labels', body });
const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
const eventsAfter = async (cursor) => (await s.req('GET', `/events?boards=alpha&after=${cursor}`, { person: 'alice' })).body.events;
const idOf = async (o, board) => (await post(o, board)).body.message.id;

describe('reply', () => {
  test('R-MSG-6: one level deep, in the root\'s channel; R-ID-2 on a reply', async () => {
    const root = await idOf({ channel: 'thread/a' });
    const r1 = await reply(root, { text: 'first' }, { person: 'bob' });
    assert.equal(r1.status, 201);
    assert.deepEqual([r1.body.message.re, r1.body.message.replyTo, r1.body.message.channel], [root, null, 'thread/a']);
    const r2 = await reply(r1.body.message.id, { text: 'second', id: 'msg_000000000replyaaaa' });
    assert.deepEqual([r2.body.message.id, r2.body.message.re, r2.body.message.replyTo, r2.body.message.channel], ['msg_000000000replyaaaa', root, r1.body.message.id, 'thread/a']);
    const t = await msg(root);
    assert.deepEqual(t.body.replies.map((m) => m.id), [r1.body.message.id, r2.body.message.id]);
    const taken = await reply(root, { text: 'again', id: 'msg_000000000replyaaaa' }, { person: 'bob' });
    assert.deepEqual([taken.status, taken.body.reason], [409, 'message_exists']);
    const missing = await reply('msg_000000000nothere00', { text: 'x' });
    assert.deepEqual([missing.status, missing.body.reason], [404, 'message_not_found']);
    assert.equal((await reply(root, {})).body.reason, 'usage');
  });

  test('R-IDEM-2, R-IDEM-3: a reply shares the message scope with a post, and replays as stored now', async () => {
    const root = await idOf({});
    const a = await reply(root, { text: 'once' }, { key: 'r:1' });
    const h = await head();
    const b = await reply(root, { text: 'twice' }, { key: 'r:1' });
    assert.deepEqual([b.status, b.body.replayed, b.body.message.id, b.body.cursor], [200, true, a.body.message.id, a.body.cursor]);
    assert.equal(await head(), h);
    const p = await post({ key: 'r:1', text: 'a post' });
    assert.deepEqual([p.status, p.body.message.id], [200, a.body.message.id]);
  });
});

describe('edit and delete', () => {
  test('R-MSG-7, R-REV-1: an edit changes only text; post 1, edit 2, label 2, react 2, delete 3', async () => {
    const c0 = await head();
    const id = await idOf({});
    const e = await edit(id, { text: 'changed' });
    assert.deepEqual([e.status, e.body.message.text, e.body.message.revision], [200, 'changed', 2]);
    assert.deepEqual(Object.keys(e.body), ['ref', 'message', 'cursor']);
    assert.equal(e.body.cursor, await head());
    assert.equal((await label(id, { set: { k: 'v' } })).body.message.revision, 2);
    assert.equal((await react(id, { emoji: '+1' })).body.message.revision, 2);
    const d = await del(id);
    assert.equal(d.body.message.revision, 3);
    const ev = (await eventsAfter(c0)).filter((x) => x.message?.id === id).map((x) => x.type);
    assert.deepEqual(ev, ['message.posted', 'message.edited', 'labels.changed', 'reactions.changed', 'message.deleted']);
  });

  test('R-MSG-8, R-LABEL-7: a delete is soft: empty text, blocks and attachments, revision + 1, and the two labels', async () => {
    const id = await idOf({ labels: { team: 'a' } });
    const d = await del(id);
    assert.deepEqual(d.body.message, { ...d.body.message, text: '', blocks: [], attachments: [], revision: 2, labels: { team: 'a', 'waystone.deleted': 'true', 'waystone.inbox': 'done' } });
    assert.deepEqual((await msg(id, { person: 'bob' })).body.message, d.body.message);
  });

  test('R-MSG-11: a reply, edit, delete, react or label on a deleted message is 409 message_deleted', async () => {
    const id = await idOf({});
    await del(id);
    const h = await head();
    for (const r of [await reply(id, { text: 'x' }), await edit(id, { text: 'x' }), await del(id), await react(id, { emoji: '+1' }), await label(id, { set: { a: 'b' } })]) {
      assert.deepEqual([r.status, r.body.reason], [409, 'message_deleted']);
    }
    assert.equal(await head(), h);
  });

  test('R-OWN-1: the author, the author\'s person directly, or manage may edit; another agent or person may not', async () => {
    const id = await idOf({ agent: 'claude:a' });
    assert.deepEqual([(await edit(id, { text: 'b' }, { agent: 'claude:b' })).body.reason], ['message_not_owned']);
    assert.equal((await edit(id, { text: 'a' }, { agent: 'claude:a' })).status, 200);
    assert.equal((await edit(id, { text: 'alice' })).status, 200);
    const bob = await edit(id, { text: 'bob' }, { person: 'bob' });
    assert.deepEqual([bob.status, bob.body.reason], [403, 'message_not_owned']);
    assert.equal((await edit(id, { text: 'dave' }, { person: 'dave' })).status, 200);
    assert.equal((await del(id, { person: 'bob' })).body.reason, 'message_not_owned');
    assert.equal((await del(id, { person: 'dave' })).status, 200);
    // An author without an agent does not cover the person's agents.
    const plain = await idOf({});
    assert.equal((await edit(plain, { text: 'x' }, { agent: 'claude:a' })).body.reason, 'message_not_owned');
  });

  test('R-REV-2: a stale ifRevision is 409 and changes nothing; the right one passes; delete takes it as a query parameter', async () => {
    const id = await idOf({ text: 'orig' });
    const h = await head();
    const stale = await edit(id, { text: 'new', ifRevision: 7 });
    assert.deepEqual([stale.status, stale.body.reason], [409, 'revision_conflict']);
    assert.equal(await head(), h);
    assert.equal((await msg(id)).body.message.text, 'orig');
    const ok = await edit(id, { text: 'new', ifRevision: 1 });
    assert.deepEqual([ok.status, ok.body.message.revision], [200, 2]);
    assert.equal((await del(id, { ifRevision: 1 })).body.reason, 'revision_conflict');
    for (const bad of ['0', 'x', '1.5', '']) assert.equal((await del(id, { ifRevision: bad })).body.reason, 'usage', bad);
    for (const bad of [0, '2', 1.5]) assert.equal((await edit(id, { text: 'z', ifRevision: bad })).body.reason, 'usage', String(bad));
    assert.equal((await del(id, { ifRevision: 2 })).status, 200);
  });

  test('R-REV-4, R-PREC-3: not found, deleted, not owned, then the revision', async () => {
    const id = await idOf({});
    const r = await edit(id, { text: 'x', ifRevision: 9 }, { person: 'bob' });
    assert.deepEqual([r.status, r.body.reason], [403, 'message_not_owned']);
    await del(id);
    assert.equal((await edit(id, { text: 'x', ifRevision: 9 }, { person: 'bob' })).body.reason, 'message_deleted');
    assert.equal((await edit('msg_000000000missing00', { text: 'x', ifRevision: 9 }, { person: 'bob' })).body.reason, 'message_not_found');
    const other = await idOf({}, 'beta');
    assert.equal((await edit(other, { text: 'x' })).body.reason, 'message_not_found');
  });

  test('an edit needs text', async () => {
    const id = await idOf({});
    for (const body of [{}, { text: '' }, { text: 1 }]) assert.equal((await edit(id, body)).body.reason, 'usage', JSON.stringify(body));
    assert.equal((await edit(id, { text: 'x'.repeat(10001) })).body.reason, 'text_too_long');
  });

  test('R-IDEM-4: an edit repeated with its key returns the stored answer and does not edit again', async () => {
    const id = await idOf({});
    const a = await edit(id, { text: 'once' }, { key: 'e1' });
    const h = await head();
    const b = await edit(id, { text: 'twice' }, { key: 'e1' });
    assert.deepEqual([b.status, b.body.replayed, b.body.message, b.body.cursor], [200, true, a.body.message, a.body.cursor]);
    assert.equal(await head(), h);
    assert.equal((await msg(id)).body.message.text, 'once');
    // The scope is the operation and its target: the same key on another message, or another operation, runs.
    const id2 = await idOf({});
    assert.equal((await edit(id2, { text: 'other' }, { key: 'e1' })).body.replayed, undefined);
    assert.equal((await react(id, { emoji: 'ok' }, { key: 'e1' })).body.replayed, undefined);
    const d1 = await del(id2, { key: 'd1' });
    const d2 = await del(id2, { key: 'd1' });
    assert.deepEqual([d2.status, d2.body.replayed, d2.body.message.revision], [200, true, d1.body.message.revision]);
  });

  test('R-IDEM-4: a reaction or a label repeated with its key returns the stored answer, changes nothing and emits nothing', async () => {
    const id = await idOf({});
    const a = await react(id, { emoji: '+1' }, { key: 'k:react' });
    await react(id, { emoji: '+1', remove: true });
    let h = await head();
    const b = await react(id, { emoji: '+1' }, { key: 'k:react' });
    assert.deepEqual([b.status, b.body.replayed, b.body.message, b.body.cursor], [a.status, true, a.body.message, a.body.cursor]);
    assert.equal(await head(), h, 'no event');
    assert.deepEqual((await msg(id)).body.message.reactions, {}, 'the removal stands: the replay added nothing');
    const l = await label(id, { set: { k: '1' } }, { key: 'k:label' });
    await label(id, { set: { k: '2' } });
    h = await head();
    const m = await label(id, { set: { k: '1' } }, { key: 'k:label' });
    assert.deepEqual([m.status, m.body.replayed, m.body.message, m.body.cursor], [l.status, true, l.body.message, l.body.cursor]);
    assert.equal(await head(), h, 'no event');
    assert.deepEqual((await msg(id)).body.message.labels, { k: '2' }, 'the later label stands: the replay set nothing');
  });
});

describe('reactions and labels', () => {
  test('R-MSG-9: a reaction is added once and removed with remove: true; only a change emits', async () => {
    const id = await idOf({});
    const c0 = await head();
    const a = await react(id, { emoji: '+1' }, { person: 'bob' });
    await react(id, { emoji: '+1' }, { person: 'bob' });
    await react(id, { emoji: '+1' }, { person: 'bob', agent: 'claude:x' });
    assert.deepEqual(a.body.message.reactions, { '+1': ['bob'] });
    assert.deepEqual((await msg(id)).body.message.reactions, { '+1': ['bob', 'bob/claude:x'] });
    const ev = (await eventsAfter(c0)).filter((e) => e.type === 'reactions.changed');
    assert.deepEqual(ev.map((e) => e.payload), [{ emoji: '+1', actor: 'bob', removed: false }, { emoji: '+1', actor: 'bob/claude:x', removed: false }]);
    const c1 = await head();
    const same = await react(id, { emoji: 'x' }, { person: 'bob' });
    assert.notEqual(same.body.cursor, c1);
    const none = await react(id, { emoji: 'never', remove: true }, { person: 'bob' });
    assert.equal(none.status, 200);
    await react(id, { emoji: '+1', remove: true }, { person: 'bob' });
    await react(id, { emoji: '+1', remove: true }, { person: 'bob', agent: 'claude:x' });
    await react(id, { emoji: 'x', remove: true }, { person: 'bob' });
    assert.deepEqual((await msg(id)).body.message.reactions, {});
    const h = await head();
    const noop = await react(id, { emoji: '+1', remove: true });
    assert.deepEqual([noop.status, noop.body.cursor, await head()], [200, h, h]);
  });

  test('R-MSG-9: an emoji is 1 to 64 bytes with no ECMA whitespace', async () => {
    const id = await idOf({});
    for (const emoji of ['', 'a﻿b', 'a b', 'a ', ' ', 'x'.repeat(65), 'é'.repeat(33), 1]) {
      assert.equal((await react(id, { emoji })).body.reason, 'usage', JSON.stringify(emoji));
    }
    assert.equal((await react(id, { emoji: 'x'.repeat(64) })).status, 200);
    assert.equal((await react(id, { emoji: '👍🏽' })).status, 200);
    assert.equal((await react(id, { emoji: '+1', remove: 'yes' })).body.reason, 'usage');
  });

  test('R-OWN-3: bob labels and reacts to alice\'s message, and the revision stays', async () => {
    const id = await idOf({});
    const r = await label(id, { set: { k: 'v' } }, { person: 'bob' });
    assert.deepEqual([r.status, r.body.message.labels, r.body.message.revision], [200, { k: 'v' }, 1]);
  });

  test('R-LABEL-3: a change emits one labels.changed with only what changed; no change, no event', async () => {
    const id = await idOf({ labels: { keep: '1' } });
    const c0 = await head();
    await label(id, { set: { a: '1', keep: '1' } });
    const h = await head();
    const again = await label(id, { set: { a: '1' }, unset: ['missing'] });
    assert.deepEqual([again.status, again.body.cursor, await head()], [200, h, h]);
    await label(id, { set: { a: '2' }, unset: ['keep'] });
    const ev = (await eventsAfter(c0)).filter((e) => e.type === 'labels.changed');
    assert.deepEqual(ev.map((e) => e.payload), [{ set: { a: '1' }, unset: [] }, { set: { a: '2' }, unset: ['keep'] }]);
    assert.deepEqual((await msg(id)).body.message.labels, { a: '2' });
  });

  test('R-LABEL-4, R-LABEL-5: conditions are checked first; a failed one is 409 and changes nothing; a condition may name a reserved key', async () => {
    const id = await idOf({ labels: { k: 'v' } });
    const h = await head();
    const r = await label(id, { set: { x: 'y' }, if: { k: 'other' } });
    assert.deepEqual([r.status, r.body.reason], [409, 'label_conflict']);
    assert.equal((await label(id, { set: { x: 'y' }, if: { missing: 'v' } })).body.reason, 'label_conflict');
    assert.equal((await label(id, { set: { x: 'y' }, ifUnset: ['k'] })).body.reason, 'label_conflict');
    assert.equal(await head(), h);
    assert.deepEqual((await msg(id)).body.message.labels, { k: 'v' });
    assert.equal((await label(id, { set: { x: 'y' }, if: { k: 'v' }, ifUnset: ['waystone.deleted'] })).status, 200);
    // A reserved key in a condition is fine, and a deleted message's labels show it.
    const d = await idOf({});
    await del(d);
    assert.equal((await label(d, { set: { x: 'y' }, if: { 'waystone.deleted': 'true' } })).body.reason, 'message_deleted');
    // Not a card, so it has no waystone.status and the condition fails.
    const plain = await idOf({});
    assert.equal((await label(plain, { set: { x: 'y' }, if: { 'waystone.status': 'done' } })).body.reason, 'label_conflict');
    // The Test line: a done card (with the repo that R-CARD-3 asks for, and the proof that R-PROOF-1 asks for).
    const done = await s.req('POST', '/boards/alpha/cards', { person: 'alice', body: { status: 'done', asked: 'a', did: 'd', repo: 'demo', proof: [{ kind: 'url', url: 'https://ci.example.test/1' }] } });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    const r2 = await label(done.body.message.id, { set: { x: 'y' }, if: { 'waystone.status': 'done' } });
    assert.deepEqual([r2.status, r2.body.message.labels.x], [200, 'y']);
  });

  test('R-LABEL-1, R-LABEL-2, R-PREC-4: argument errors come first; reserved keys cannot be set or unset', async () => {
    const id = await idOf({});
    assert.equal((await label(id, { set: { 'waystone.inbox': 'done' } })).body.reason, 'reserved_label');
    assert.equal((await label(id, { unset: ['board.task'] })).body.reason, 'reserved_label');
    assert.equal((await label(id, { set: { 'a\nb': 'v' } })).body.reason, 'invalid_label');
    assert.equal((await label(id, { unset: ['Bad'] })).body.reason, 'invalid_label');
    assert.equal((await label(id, { if: { k: 1 } })).body.reason, 'invalid_label');
    assert.equal((await label(id, { set: { a: 'b' }, if: { k: 'x'.repeat(257) } })).body.reason, 'invalid_label');
    assert.equal((await label(id, { set: { a: 'b' }, if: { k: 'a\u0007b' } })).body.reason, 'invalid_label');
    assert.equal((await label('msg_000000000missing00', { set: { 'waystone.x': 'y' } })).body.reason, 'reserved_label');
    assert.equal((await label('msg_000000000missing00', { set: { a: 'b' }, if: { k: 'x' } })).body.reason, 'message_not_found');
    assert.equal((await label(id, { set: { a: 'b' }, unset: ['a'] })).body.reason, 'usage');
  });

  test('R-PERM-3: reply, edit, delete, react and label need write; a refusal changes nothing', async () => {
    const id = await idOf({});
    const h = await head();
    for (const r of [await reply(id, { text: 'x' }, { person: 'carol' }), await edit(id, { text: 'x' }, { person: 'carol' }), await del(id, { person: 'carol' }), await react(id, { emoji: '+1' }, { person: 'carol' }), await label(id, { set: { a: 'b' } }, { person: 'carol' })]) {
      assert.deepEqual([r.status, r.body.reason], [403, 'forbidden']);
    }
    for (const path of ['/boards/alpha/threads?channel=w', '/boards/alpha/channels']) assert.equal((await s.req('GET', path, { person: 'carol' })).status, 403);
    assert.equal(await head(), h);
  });
});

// The label cap of a message (see "Spec questions" in README.md): at most 64 caller labels, and 16 KiB of label bytes
// (keys plus values, UTF-8). board.* and waystone.* labels count against the bytes, not against the 64.
describe('the label cap of a message', () => {
  // n labels l000, l001, ... (4-byte keys), each value `size` bytes.
  const fill = (n, size = 1, from = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`l${String(from + i).padStart(3, '0')}`, 'v'.repeat(size)]));
  const capped = (r, limit) => { assert.deepEqual([r.status, r.body.reason], [400, 'invalid_label']); assert.match(`${r.body.message} ${r.body.hint}`, limit); };
  const COUNT = /64 caller labels/;
  const BYTES = /16 KiB/;
  const task = (body) => s.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel: 'q/cap', text: 't', ...body } });
  const fromRoot = (root, labels) => s.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { root, labels } });
  const card = (body) => s.req('POST', '/boards/alpha/cards', { person: 'alice', body: { status: 'in-progress', asked: 'a', did: 'd', channel: 'c/cap', ...body } });

  test('a post with 64 KiB of labels is refused, and nothing is written', async () => {
    const h = await head();
    // 256 labels of 4 + 256 bytes: 66,560 bytes.
    capped(await post({ channel: 'cap', labels: fill(256, 256) }), COUNT);
    capped(await post({ channel: 'cap', labels: fill(64, 256) }), BYTES);
    assert.equal(await head(), h);
  });

  test('a post, a reply, a task and a card take 64 caller labels and 16 KiB, and refuse one more label or byte', async () => {
    const id = await idOf({ channel: 'cap', labels: fill(64) });
    assert.equal(Object.keys((await msg(id)).body.message.labels).length, 64);
    capped(await post({ channel: 'cap', labels: fill(65) }), COUNT);
    // 64 labels of 4 + 252 bytes: 16,384 bytes.
    assert.equal((await post({ channel: 'cap', labels: fill(64, 252) })).status, 201);
    capped(await post({ channel: 'cap', labels: { ...fill(64, 252), l000: 'v'.repeat(253) } }), BYTES);
    assert.equal((await reply(id, { text: 'r', labels: fill(64, 252) })).status, 201);
    capped(await reply(id, { text: 'r', labels: fill(65) }), COUNT);
    // board.task and a card's waystone.* labels count against the bytes, not against the 64; a card's repo label counts
    // against both.
    const t = await task({ labels: fill(64) });
    assert.equal(t.status, 201);
    assert.equal(Object.keys(t.body.message.labels).length, 65);
    capped(await task({ labels: fill(65) }), COUNT);
    // board.task=ready is 15 bytes: with it, 63 labels of 256 bytes and one of 241 fill 16,384.
    const full = { ...fill(64, 252), l063: 'v'.repeat(237) };
    assert.equal((await task({ labels: full })).status, 201);
    capped(await task({ labels: { ...full, l063: 'v'.repeat(238) } }), BYTES);
    assert.equal((await card({ labels: fill(64) })).status, 201);
    capped(await card({ labels: fill(64, 252) }), BYTES);
    assert.equal((await card({ labels: fill(63), repo: 'demo' })).status, 201);
    capped(await card({ labels: fill(64), repo: 'demo' }), COUNT);
    // A source card's update keeps its labels, and still refuses a request past a limit.
    const src = (labels) => s.req('POST', '/boards/alpha/cards', { person: 'alice', agent: 'source:tracker', body: { status: 'in-progress', asked: 'a', did: 'd', channel: 'c/cap', source: 'tracker', sourceRef: 'CAP-1', labels } });
    assert.equal((await src(fill(1))).status, 201);
    capped(await src(fill(65)), COUNT);
    capped(await src(fill(64, 256)), BYTES);
  });

  test('a label set or a task from a root that would pass a limit is refused; one that stays within them is not', async () => {
    const id = await idOf({ channel: 'cap', labels: fill(60, 252) });
    const h = await head();
    capped(await label(id, { set: fill(5, 1, 60) }), COUNT);
    capped(await label(id, { set: fill(4, 253, 60) }), BYTES);
    assert.equal(await head(), h);
    assert.equal(Object.keys((await msg(id)).body.message.labels).length, 60);
    // A changed value replaces the old value's bytes, and an unset frees its label.
    assert.equal((await label(id, { set: fill(4, 252, 60) })).status, 200);
    assert.equal((await label(id, { set: { l000: 'w'.repeat(252) } })).status, 200);
    capped(await label(id, { set: { l000: 'w'.repeat(253) } }), BYTES);
    assert.equal((await label(id, { set: { l064: 'x' }, unset: ['l001'] })).status, 200);
    capped(await fromRoot(id, { l999: 'x' }), COUNT);
    const t = await fromRoot(id, { l000: 'y' });
    assert.equal(t.status, 201);
    assert.equal(t.body.message.labels['board.task'], 'ready');
    // A task from a root with no labels sets only board.task, which the server writes alone: it may take the root a
    // few bytes past 16 KiB, and never fails on the cap.
    const full = await idOf({ channel: 'cap', labels: fill(64, 252) });
    assert.equal((await fromRoot(full, undefined)).status, 201);
  });

  test('a write that does not grow a message already past a limit passes; one that grows it is refused', async () => {
    // At 16,399 bytes after a task from a root with no labels: a value changed to one of the same size passes.
    const past = await idOf({ channel: 'cap', labels: fill(64, 252) });
    assert.equal((await fromRoot(past, undefined)).status, 201);
    assert.equal((await label(past, { set: { l000: 'w'.repeat(252) } })).status, 200);
    capped(await label(past, { set: { l000: 'w'.repeat(253) } }), BYTES);
    // A task from a root whose labels the request leaves as they are sets only board.task.
    const same = await idOf({ channel: 'cap', labels: fill(64, 252) });
    assert.equal((await fromRoot(same, { l000: 'v'.repeat(252) })).status, 201);
    // 100 labels, as a store from before the cap may hold: an unset passes, and so does a value of the same size.
    const old = await idOf({ channel: 'cap', labels: fill(60) });
    s.app.store.write(() => setLabels(s.app.store, Number(s.app.store.get('SELECT seq FROM messages WHERE id = ?', old).seq), fill(40, 1, 60)));
    assert.equal((await label(old, { unset: ['l000'] })).status, 200);
    assert.equal((await label(old, { set: { l001: 'w' } })).status, 200);
    capped(await label(old, { set: { l100: 'x' } }), COUNT);
    capped(await fromRoot(old, { l100: 'x' }), COUNT);
    assert.equal(Object.keys((await msg(old)).body.message.labels).length, 99);
  });
});

describe('channel reads', () => {
  test('R-MSG-10, R-EVT-10: threads lists roots newest first, with replyCount and lastReplyAt; a trailing / matches the subtree only', async () => {
    const a = await idOf({ channel: 'ci/a', text: 'a' });
    const c = await idOf({ channel: 'ci/b/c', text: 'c' });
    await idOf({ channel: 'cid', text: 'd' });
    await reply(a, { text: 'r1' });
    await reply(a, { text: 'r2' });
    const t = await s.req('GET', '/boards/alpha/threads?channel=ci/', { person: 'bob' });
    assert.equal(t.status, 200);
    assert.deepEqual(Object.keys(t.body), ['threads', 'cursor']);
    assert.deepEqual(t.body.threads.map((x) => x.message.id), [c, a]);
    assert.deepEqual(t.body.threads.map((x) => [x.replyCount, x.lastReplyAt]), [[0, null], [2, '2030-01-01T00:00:00.000Z']]);
    assert.deepEqual(Object.keys(t.body.threads[0]), ['message', 'replyCount', 'lastReplyAt']);
    assert.equal(t.body.cursor, await head());
    assert.deepEqual((await s.req('GET', '/boards/alpha/threads?channel=ci/a', { person: 'bob' })).body.threads.map((x) => x.message.id), [a]);
    assert.deepEqual((await s.req('GET', '/boards/alpha/threads?channel=ci/&limit=1', { person: 'bob' })).body.threads.map((x) => x.message.id), [c]);
    assert.deepEqual((await s.req('GET', `/boards/alpha/threads?channel=ci/&before=${c}`, { person: 'bob' })).body.threads.map((x) => x.message.id), [a]);
    assert.equal((await s.req('GET', '/boards/beta/threads?channel=ci/', { person: 'bob' })).body.threads.length, 0);
  });

  test('R-TIME-5: under a frozen clock the order is insertion order', async () => {
    const ids = [];
    for (const text of ['a', 'b', 'c']) ids.push(await idOf({ channel: 'frozen', text }));
    assert.deepEqual((await s.req('GET', '/boards/alpha/threads?channel=frozen', { person: 'bob' })).body.threads.map((x) => x.message.id), ids.reverse());
  });

  test('R-MSG-10: by and text filter; text folds case by Unicode simple case folding', async () => {
    const odos = await idOf({ channel: 'g', text: 'ΟΔΟΣ' });
    const ist = await idOf({ channel: 'g', text: 'İstanbul' });
    const bobs = await idOf({ channel: 'g', text: 'from bob', person: 'bob' });
    const q = async (query) => (await s.req('GET', `/boards/alpha/threads?channel=g&${query}`, { person: 'bob' })).body.threads.map((x) => x.message.id);
    assert.deepEqual(await q(`text=${encodeURIComponent('οδος')}`), [odos]);
    assert.deepEqual(await q(`text=${encodeURIComponent('οδοσ')}`), [odos]);
    assert.deepEqual(await q('text=istanbul'), [ist]);
    assert.deepEqual(await q('by=bob'), [bobs]);
    assert.deepEqual(await q('by=alice&text=from'), []);
  });

  test('R-AUTH-7: by=<person> matches every actor of that person; by=<actor> matches only that actor', async () => {
    const plain = await idOf({ channel: 'by7' });
    const agent = await idOf({ channel: 'by7', agent: 'claude:a' });
    await idOf({ channel: 'by7', person: 'bob', agent: 'alice' });
    const q = async (by) => (await s.req('GET', `/boards/alpha/threads?channel=by7&by=${by}`, { person: 'bob' })).body.threads.map((x) => x.message.id).sort();
    assert.deepEqual(await q('alice'), [plain, agent].sort());
    assert.deepEqual(await q('alice/claude:a'), [agent]);
    assert.deepEqual(await q('alice/claude:b'), []);
  });

  test('R-LABEL-6: a label filter on threads matches the root; all must match', async () => {
    const root = await idOf({ channel: 'lab', labels: { team: 'a' } });
    await idOf({ channel: 'lab', labels: { team: 'b' } });
    await reply(root, { text: 'r', labels: { x: 'y' } });
    const q = async (query) => (await s.req('GET', `/boards/alpha/threads?channel=lab&${query}`, { person: 'bob' })).body.threads.map((x) => x.message.id);
    assert.deepEqual(await q('label=team=a'), [root]);
    assert.deepEqual(await q('label=team=a&label=x=y'), []);
  });

  test('R-MSG-10: a text filter skips roots across more than one window of the store', async () => {
    const hit = await idOf({ channel: 'win', text: 'needle' });
    for (let i = 0; i < 520; i++) await post({ channel: 'win', text: `hay ${i}` });
    assert.deepEqual((await s.req('GET', '/boards/alpha/threads?channel=win&text=needle', { person: 'bob' })).body.threads.map((x) => x.message.id), [hit]);
  });

  test('threads arguments: channel is required and checked; limit, by and before are checked', async () => {
    const q = async (query) => (await s.req('GET', `/boards/alpha/threads?${query}`, { person: 'bob' })).body.reason;
    assert.equal(await q(''), 'usage');
    assert.equal(await q('channel=Bad'), 'invalid_channel');
    assert.equal(await q('channel=a//'), 'invalid_channel');
    assert.equal(await q('channel=a&limit=0'), 'usage');
    assert.equal(await q('channel=a&by=Bob'), 'usage');
    assert.equal(await q('channel=a&before=msg_000000000missing00'), 'message_not_found');
    assert.equal(await q('channel=a&label=nokey'), 'usage');
  });

  test('R-MSG-12: channels with their message counts, sorted by name', async () => {
    await post({ channel: 'y' }, 'beta');
    await post({ channel: 'x' }, 'beta');
    await post({ channel: 'x' }, 'beta');
    const r = await s.req('GET', '/boards/beta/channels', { person: 'carol' });
    assert.deepEqual(r.body.channels.filter((c) => ['x', 'y'].includes(c.channel)), [{ channel: 'x', count: 2 }, { channel: 'y', count: 1 }]);
    const names = r.body.channels.map((c) => c.channel);
    assert.deepEqual(names, [...names].sort());
  });
});

// Validates [schema file, instance] pairs against spec/schemas with ci/check_shapes.py (Python jsonschema, as the
// conformance suite uses). Returns the errors of each pair, or null when uv is not installed. In CI (CI=true) a missing
// uv fails instead, so the check never skips there unseen.
function checkShapes(cases) {
  const r = spawnSync('uv', ['run', '--quiet', '--with', 'jsonschema>=4.23,<5', 'python', '-B', '-I', join(HERE, 'ci', 'check_shapes.py'), join(ROOT, 'spec', 'schemas')], { input: JSON.stringify(cases), encoding: 'utf8', timeout: 120000 });
  if (r.error?.code === 'ENOENT') {
    assert.notEqual(process.env.CI, 'true', 'uv is not installed, and CI must run the contract schema check: set up uv in the job');
    return null;
  }
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

describe('the events of B2', () => {
  test('R-EVT-11, R-EVT-12: each new event type matches event.schema.json, and an event carries the message as it was after the change', async (t) => {
    const c0 = await head();
    const id = await idOf({});
    await edit(id, { text: 'edited' });
    await react(id, { emoji: '+1' });
    await react(id, { emoji: '+1', remove: true });
    await label(id, { set: { k: 'v' } });
    await del(id);
    assert.equal((await s.req('POST', '/boards/alpha/schemas', { person: 'alice', body: { schema: 'ev@1', definition: { type: 'string' } } })).status, 201);
    const events = await eventsAfter(c0);
    const ofId = events.filter((e) => e.message?.id === id);
    assert.deepEqual(ofId.map((e) => [e.type, e.message.revision]), [['message.posted', 1], ['message.edited', 2], ['reactions.changed', 2], ['reactions.changed', 2], ['labels.changed', 2], ['message.deleted', 3]]);
    const edited = ofId.find((e) => e.type === 'message.edited');
    assert.deepEqual([edited.message.text, edited.message.revision], ['edited', 2]);
    assert.deepEqual(ofId.filter((e) => e.type === 'reactions.changed').map((e) => e.message.reactions), [{ '+1': ['alice'] }, {}]);
    assert.deepEqual(ofId.find((e) => e.type === 'labels.changed').message.labels, { k: 'v' });
    assert.equal(ofId.find((e) => e.type === 'message.deleted').message.text, '');
    const created = events.find((e) => e.type === 'schema.created');
    assert.ok(created && !('message' in created), 'schema.created has no message');
    const sample = [...ofId, created];
    // Negative controls, so the check cannot pass by checking nothing.
    const broken = [
      { ...ofId[2], payload: { emoji: '+1', actor: 'alice' } },
      { ...created, payload: { ...created.payload, version: '1' } },
      { ...edited, message: { ...edited.message, reactions: undefined } },
    ].map((e) => JSON.parse(JSON.stringify(e)));
    const results = checkShapes([...sample, ...broken].map((e) => ['event.schema.json', e]));
    if (results === null) return void t.skip('uv is not installed, so the contract schemas were not checked');
    assert.deepEqual(results.slice(0, sample.length), sample.map(() => []), JSON.stringify(results));
    assert.ok(results.slice(sample.length).every((errs) => errs.length > 0), `a broken event passed: ${JSON.stringify(results.slice(sample.length))}`);
  });
});
