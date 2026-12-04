// test_messages.mjs — the message shape (the 14 keys), idempotency, ownership and the input rules (C4a-C4c, C18).
import assert from 'node:assert';
import { truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { cardData, writeCard, writeSourceCard } from './lib/cards.mjs';
import { simpleFold } from './lib/casefold.mjs';
import { blockSummary, createMessage, labelMessage } from './lib/messages.mjs';
import { prepareProof } from './lib/proof.mjs';
import { createSchema } from './lib/schemas.mjs';
import { createTask } from './lib/tasks.mjs';
import { cut, tailChars } from './lib/util.mjs';
import { call, INIT, inproc, mcpSession, newRook, rk, rkAsync, toolJson } from './testkit.mjs';

const BOARD_KEYS = ['attachments', 'blocks', 'by', 'channel', 'createdAt', 'from', 'id', 'labels', 'noSync', 're', 'reactions', 'replyTo', 'revision', 'text'];

test('every message object has exactly the 14 message keys, through the CLI and through MCP', async () => {
  const b = newRook();
  const root = rk(b, ['post', 'c/x', 'root', '--json']).json().message;
  const cliMessages = {
    post: root,
    reply: rk(b, ['reply', root.id, 'a reply', '--json']).json().message,
    card: rk(b, ['card', 'cards/demo', '--status', 'in-progress', '--asked', 'a', '--did', 'd', '--json']).json().message,
    task: rk(b, ['tasks', 'create', 'ci', 'a task', '--json']).json().message,
  };
  const mcp = await mcpSession(b, [
    INIT(),
    call(2, 'waystone_post', { channel: 'c/x', text: 'via mcp' }),
    call(3, 'waystone_post', { re: root.id, text: 'reply via mcp' }),
    call(4, 'waystone_card', { channel: 'cards/demo', status: 'in-progress', asked: 'a', did: 'd' }),
    call(5, 'waystone_tasks', { op: 'create', channel: 'ci', text: 'task via mcp' }),
  ]);
  const mcpMessages = Object.fromEntries(['post', 'reply', 'card', 'task'].map((k, i) => [k, toolJson(mcp.replies[i + 1]).message]));
  for (const [where, set] of [['cli', cliMessages], ['mcp', mcpMessages]]) {
    for (const [kind, m] of Object.entries(set)) assert.deepEqual(Object.keys(m).sort(), BOARD_KEYS, `${where} ${kind}`);
  }
  assert.deepEqual([cliMessages.reply.re, cliMessages.reply.replyTo], [root.id, null]);
});

test('eight processes that post with one idempotency key make one message; a repeat returns the original', async () => {
  const b = newRook();
  const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => rkAsync(b, ['post', 'idem/x', `payload ${i}`, '--idempotency-key', 'job:1', '--json'])));
  assert.deepEqual(runs.map((r) => r.code), Array(8).fill(0));
  const results = runs.map((r) => r.json());
  assert.equal(new Set(results.map((r) => r.message.id)).size, 1);
  assert.equal(results.filter((r) => r.replayed).length, 7);
  const before = rk(b, ['events', '--json']).json().events.length;
  const again = rk(b, ['post', 'other/channel', 'a different payload', '--idempotency-key', 'job:1', '--json']).json();
  assert.equal(again.replayed, true);
  assert.equal(again.message.id, results[0].message.id);
  assert.equal(again.message.channel, 'idem/x');
  assert.equal(rk(b, ['events', '--json']).json().events.length, before, 'a replay emits no event');
  assert.equal(rk(b, ['read', 'idem/x', '--json']).json().threads.length, 1);
});

test('only the author or user can edit or delete; a stale revision conflicts; deleting a task root cancels it unless completed', () => {
  const b = newRook();
  const id = rk(b, ['post', 'c/x', 'mine'], { WAYSTONE_PROFILE: 'alice' }).out.trim();
  const reason = (args, p) => rk(b, [...args, '--json'], { WAYSTONE_PROFILE: p }).errJson().reason;
  assert.equal(reason(['edit', id, 'hijack'], 'bob'), 'message_not_owned');
  assert.equal(reason(['delete', id], 'bob'), 'message_not_owned');
  assert.equal(reason(['edit', id, 'stale', '--if-revision', '7'], 'alice'), 'revision_conflict');
  assert.equal(rk(b, ['edit', id, 'by the user'], { WAYSTONE_PROFILE: 'user' }).code, 0);
  const m = rk(b, ['read', id, '--json']).json().message;
  assert.deepEqual([m.text, m.revision], ['by the user', 2]);
  assert.equal(rk(b, ['label', id, 'k=v'], { WAYSTONE_PROFILE: 'bob' }).code, 0, 'a label change does not need ownership');
  assert.equal(rk(b, ['read', id, '--json']).json().message.revision, 2, 'and does not bump the revision');
  assert.equal(reason(['label', id, 'x=y', '--if', 'k=other'], 'bob'), 'label_conflict');
  assert.equal(reason(['label', id, 'waystone.inbox=done'], 'bob'), 'reserved_label');
  assert.equal(reason(['edit', id, 'x', '--if-revision', '2'], 'bob'), 'message_not_owned');

  const open = rk(b, ['tasks', 'create', 'ci', 'open task'], { WAYSTONE_PROFILE: 'alice' }).out.trim();
  assert.equal(rk(b, ['delete', open], { WAYSTONE_PROFILE: 'alice' }).code, 0);
  assert.equal(rk(b, ['read', open, '--json']).json().task.state, 'canceled');
  const done = rk(b, ['tasks', 'create', 'ci', 'done task', '--claim'], { WAYSTONE_PROFILE: 'alice' }).out.split('\n')[0];
  assert.equal(rk(b, ['tasks', 'complete', done, '--run', 'true'], { WAYSTONE_PROFILE: 'alice' }).code, 0);
  assert.equal(rk(b, ['delete', done], { WAYSTONE_PROFILE: 'alice' }).code, 0);
  assert.equal(rk(b, ['read', done, '--json']).json().task.state, 'completed');
  assert.equal(rk(b, ['delete', id], { WAYSTONE_PROFILE: 'alice' }).code, 0);
  assert.equal(reason(['react', id, '+1'], 'bob'), 'message_deleted');
});

test('every input rule rejects its nearest bad value with its code', async () => {
  const b = newRook();
  const h = await inproc(b);
  const { ctx } = h;
  const post = (o) => () => createMessage(ctx, { channel: 'c/x', text: 'ok', ...o });
  const seg = (n) => 'a'.repeat(n);
  const big = join(b.root, 'big.bin');
  writeFileSync(big, '');
  truncateSync(big, 25 * 1024 * 1024 + 1);
  const files = Array.from({ length: 11 }, (_, i) => { const f = join(b.root, `f${i}.txt`); writeFileSync(f, `f${i}`); return f; });
  const rows = [
    ['channel uppercase', post({ channel: 'Chat' }), 'invalid_channel'],
    ['channel with 9 segments', post({ channel: 'a/b/c/d/e/f/g/h/i' }), 'invalid_channel'],
    ['channel segment of 65 characters', post({ channel: `c/${seg(65)}` }), 'invalid_channel'],
    ['label key with a control character', post({ labels: { 'a\nb': 'v' } }), 'invalid_label'],
    ['label key under board.', post({ labels: { 'board.task': 'x' } }), 'reserved_label'],
    ['label key under waystone.', post({ labels: { 'waystone.inbox': 'open' } }), 'reserved_label'],
    ['label value with a control character', post({ labels: { k: 'a\u0007b' } }), 'invalid_label'],
    ['label value of 257 bytes', post({ labels: { k: seg(257) } }), 'invalid_label'],
    ['idempotency key of 129 characters', post({ idem: seg(129) }), 'usage'],
    ['text of 10,001 characters', post({ text: seg(10_001) }), 'text_too_long'],
    ['a schema with an unsupported keyword', () => createSchema(ctx, 'bad@1', { oneOf: [] }), 'invalid_schema'],
    ['block data that breaks its schema', () => { createSchema(ctx, 'rec@1', { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } }); return createMessage(ctx, { channel: 'c/x', userBlocks: [{ schema: 'rec@1', data: { n: 'x' } }] }); }, 'invalid_block'],
    ['a recommendation that is not an option label', () => cardData({ status: 'needs-decision', asked: 'a', did: 'd', question: 'q?', options: [{ label: 'A' }], recommendation: 'B' }), 'invalid_card'],
    ['a blocked card without a question', () => cardData({ status: 'blocked', asked: 'a', did: 'd' }), 'invalid_card'],
    ['a needs-decision card without a question', () => cardData({ status: 'needs-decision', asked: 'a', did: 'd' }), 'invalid_card'],
    ['a proof file of 25 MB + 1 byte', () => prepareProof(ctx, { files: [{ path: big }], home: b.rk }), 'proof_too_large'],
  ];
  for (const [name, fn, code] of rows) {
    let got = 'no error';
    try { await fn(); } catch (e) { got = e.code; }
    assert.equal(got, code, name);
  }
  const cli = (args) => rk(b, [...args, '--json']).errJson().reason;
  assert.equal(cli(['post', 'c/x', 'hi', ...files.flatMap((f) => ['--attach', f])]), 'usage', '11 attachments');
  assert.equal(cli(['whoami', '--as', 'Bad Profile']), 'invalid_profile');
  assert.equal(cli(['read', 'c/x', '--name', 'Bad Board']), 'usage');
  assert.equal(rk(b, ['post', 'c/x', 'ok', ...files.slice(0, 10).flatMap((f) => ['--attach', f])]).code, 0, 'ten attachments pass');
  h.close();
});

// The server's label cap of a message: at most 64 caller labels, and 16 KiB of label bytes (keys plus values, UTF-8);
// board.* and waystone.* labels count against the bytes, not against the 64. The client refuses the same writes with
// the same code.
test('a write that would give a message more than 64 caller labels or 16 KiB of them is invalid_label', async () => {
  const b = newRook();
  const h = await inproc(b);
  const { ctx } = h;
  // n labels l000, l001, ... (4-byte keys), each value `size` bytes.
  const fill = (n, size = 1, from = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`l${String(from + i).padStart(3, '0')}`, 'v'.repeat(size)]));
  const refused = (fn, limit, name) => {
    let got = null;
    try { fn(); } catch (e) { got = e; }
    assert.equal(got?.code, 'invalid_label', name);
    assert.match(`${got.message} ${got.hint}`, limit, name);
  };
  const COUNT = /64 caller labels/;
  const BYTES = /16 KiB/;
  const post = (labels, o = {}) => createMessage(ctx, { channel: 'cap', text: 'x', labels, ...o });
  const card = (o) => writeCard(ctx, { channel: 'c/cap', status: 'in-progress', asked: 'a', did: 'd', ...o });
  // 256 labels of 4 + 256 bytes: 66,560 bytes.
  refused(() => post(fill(256, 256)), COUNT, '64 KiB of labels');
  refused(() => post(fill(64, 256)), BYTES, '64 labels of 260 bytes');
  refused(() => post(fill(65)), COUNT, '65 labels');
  // 64 labels of 4 + 252 bytes: 16,384 bytes.
  const id = post(fill(64, 252)).message.id;
  refused(() => post({ ...fill(64, 252), l000: 'v'.repeat(253) }), BYTES, '16,385 bytes');
  refused(() => post(fill(65), { replyTo: id }), COUNT, 'a reply of 65 labels');
  assert.ok(post(fill(64, 252), { replyTo: id }).message.id);
  // board.task and a card's waystone.* labels count against the bytes, not against the 64; a card's repo label counts
  // against both.
  assert.equal(Object.keys(createTask(ctx, { channel: 'q/cap', text: 't', labels: fill(64) }).message.labels).length, 65);
  refused(() => createTask(ctx, { channel: 'q/cap', text: 't', labels: fill(65) }), COUNT, 'a task of 65 labels');
  // board.task=ready is 15 bytes: with it, 63 labels of 256 bytes and one of 241 fill 16,384.
  const full = { ...fill(64, 252), l063: 'v'.repeat(237) };
  assert.ok(createTask(ctx, { channel: 'q/cap', text: 't', labels: full }).message.id);
  refused(() => createTask(ctx, { channel: 'q/cap', text: 't', labels: { ...full, l063: 'v'.repeat(238) } }), BYTES, 'a task of 16,385 bytes with board.task');
  assert.ok(card({ labels: fill(64) }).message.id);
  refused(() => card({ labels: fill(64, 252) }), BYTES, 'a card of 16,384 caller bytes and its waystone labels');
  assert.ok(card({ labels: fill(63), repo: 'demo' }).message.id);
  refused(() => card({ labels: fill(64), repo: 'demo' }), COUNT, 'a card of 64 labels and a repo');
  // A label set or a task from a root counts the labels the message would have.
  const m = post(fill(60, 252)).message.id;
  refused(() => labelMessage(ctx, m, { set: fill(5, 1, 60) }), COUNT, 'a label set to 65 labels');
  refused(() => labelMessage(ctx, m, { set: fill(4, 253, 60) }), BYTES, 'a label set to 16,388 bytes');
  assert.equal(labelMessage(ctx, m, { set: fill(4, 252, 60) }).message.labels.l063, 'v'.repeat(252));
  refused(() => labelMessage(ctx, m, { set: { l000: 'w'.repeat(253) } }), BYTES, 'a changed value one byte longer');
  assert.ok(labelMessage(ctx, m, { set: { l064: 'x' }, unset: ['l001'] }));
  refused(() => createTask(ctx, { id: m, labels: { l999: 'x' } }), COUNT, 'a task from a root of 64 labels');
  assert.equal(createTask(ctx, { id: m, labels: { l000: 'y' } }).message.labels['board.task'], 'ready');
  // A task from a root with no labels sets only board.task, which waystone writes alone: it may take the root a few
  // bytes past 16 KiB, and never fails on the cap.
  assert.equal(createTask(ctx, { id: post(fill(64, 252)).message.id }).message.labels['board.task'], 'ready');
  // A write that does not grow a message already past a limit passes; one that grows it is refused.
  const past = post(fill(64, 252)).message.id;
  createTask(ctx, { id: past });
  assert.ok(labelMessage(ctx, past, { set: { l000: 'w'.repeat(252) } }), 'a same-size value at 16,399 bytes');
  refused(() => labelMessage(ctx, past, { set: { l000: 'w'.repeat(253) } }), BYTES, 'a longer value at 16,399 bytes');
  const same = post(fill(64, 252)).message.id;
  assert.ok(createTask(ctx, { id: same, labels: { l000: 'v'.repeat(252) } }), 'a task from a root whose labels stay as they are');
  const old = post(fill(60)).message.id;
  ctx.store.run('UPDATE messages SET labels = ? WHERE id = ?', JSON.stringify(fill(100)), old); // as a store from before the cap may hold
  assert.ok(labelMessage(ctx, old, { unset: ['l000'] }), 'an unset on 100 labels');
  assert.ok(labelMessage(ctx, old, { set: { l001: 'w' } }), 'a same-size value on 99 labels');
  refused(() => labelMessage(ctx, old, { set: { l100: 'x' } }), COUNT, 'a new label on 99 labels');
  refused(() => createTask(ctx, { id: old, labels: { l100: 'x' } }), COUNT, 'a task from a root of 99 labels with a new label');
  // A source card's update refuses a request past a limit.
  const src = { ...ctx, actor: 'source:tracker' };
  const sourceCard = (labels) => writeSourceCard(src, { source: 'tracker', sourceRef: 'CAP-1', channel: 'c/cap', status: 'in-progress', asked: 'a', did: 'd', labels });
  assert.ok(sourceCard(fill(1)).created);
  refused(() => sourceCard(fill(65)), COUNT, 'a source card update of 65 labels');
  refused(() => sourceCard(fill(64, 256)), BYTES, 'a source card update of 64 labels of 260 bytes');
  h.close();
});

test('a character is one code point: limits count code points, and cuts never split a surrogate pair', () => {
  const b = newRook();
  const smile = '\u{1F600}';
  assert.equal(rk(b, ['post', 'cp', smile.repeat(10_000)]).code, 0, '10,000 code points (20,000 UTF-16 units) pass');
  const over = rk(b, ['post', 'cp', smile.repeat(10_001), '--json']);
  assert.equal(over.code, 1);
  assert.equal(over.errJson().reason, 'text_too_long');
  const s = cut(smile.repeat(600), 500);
  assert.equal([...s].length, 500);
  assert.ok(s.isWellFormed() && s.endsWith('\u2026'));
  const tail = tailChars(`x${smile.repeat(4000)}`, 4000);
  assert.ok(tail.isWellFormed());
  assert.equal([...tail].length, 4000);
  const sum = blockSummary({ schema: 'rec', version: 1, data: { s: smile.repeat(200) } });
  assert.ok(sum.isWellFormed());
  assert.equal([...sum.slice('rec@1: '.length)].length, 160);
});

test('end to end, limits and cuts count code points: a 600-emoji proof summary, a 3,000-emoji did, and long card fields', () => {
  const b = newRook();
  const smile = '\u{1F600}';
  const id = rk(b, ['tasks', 'create', 'cp', 'emoji proof']).out.trim();
  assert.equal(rk(b, ['tasks', 'claim', id]).code, 0);
  const item = JSON.stringify({ kind: 'url', url: 'https://example.test/ci', summary: smile.repeat(600) });
  const done = rk(b, ['tasks', 'complete', id, '--proof', item, '--json']);
  assert.equal(done.code, 0, done.err);
  const reply = rk(b, ['read', id, '--json']).json().replies[0];
  const summary = reply.blocks[0].data.summary;
  assert.ok(summary.isWellFormed());
  assert.equal([...summary].length, 500);
  assert.equal(summary, `${smile.repeat(499)}\u2026`);
  const card = rk(b, ['card', 'cards/demo', '--status', 'in-progress', '--asked', 'a', '--did', smile.repeat(3000), '--branch', `x${smile.repeat(600)}`, '--json']);
  assert.equal(card.code, 0, card.err);
  const data = card.json().message.blocks[0].data;
  assert.equal([...data.did].length, 3000);
  assert.ok(data.branch.isWellFormed());
  assert.equal([...data.branch].length, 500);
  const over = rk(b, ['card', 'cards/demo', '--status', 'in-progress', '--asked', 'a', '--did', smile.repeat(4001), '--json']);
  assert.equal(over.errJson().reason, 'invalid_card');
});

test('the read text filter compares by simple case folding: a final sigma and a dotted capital I still match', () => {
  const b = newRook();
  assert.equal(rk(b, ['post', 'g', 'ΟΔΟΣ']).code, 0);
  assert.equal(rk(b, ['post', 'g', 'İstanbul']).code, 0);
  const find = (q) => rk(b, ['read', 'g', '--text', q, '--json']).json().threads.map((t) => t.message.text);
  assert.deepEqual(find('οδος'), ['ΟΔΟΣ']);
  assert.deepEqual(find('οδοσ'), ['ΟΔΟΣ']);
  assert.deepEqual(find('istanbul'), ['İstanbul']);
});

test('simple case folding follows Unicode 15.1 whatever the runtime has', () => {
  assert.equal(simpleFold('ΟΔΟΣ'), simpleFold('οδος'));
  assert.equal(simpleFold('\u00b5\u017f\u212a'), '\u03bcsk');
  assert.equal(simpleFold('\uab70'), '\u13a0');
  assert.equal(simpleFold('\ua7cb'), '\ua7cb');
});
