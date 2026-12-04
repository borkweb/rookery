// test_profile.mjs — the operations of the local profile that `waystone ui` serves (spec/profiles/local.md), on the real
// server on port 0 against a scratch WAYSTONE_HOME. Seeding goes through the client's own functions.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { writeCard } from './lib/cards.mjs';
import { storeBuffer } from './lib/files.mjs';
import { createMessage, reactMessage } from './lib/messages.mjs';
import { emit } from './lib/model.mjs';
import { blockTask, claimTask, createTask, failTask } from './lib/tasks.mjs';
import { startUi } from './lib/ui.mjs';
import { env, inproc, newRook, rk, sleep, uiRequest } from './testkit.mjs';

let b;
let ui;
const seed = {};
before(async () => {
  b = newRook();
  const user = await inproc(b, { as: 'user' });
  const claude = await inproc(b, { as: 'claude' });
  seed.root = createMessage(claude.ctx, { channel: 'build', text: 'the build is red', labels: { area: 'ci' } }).message.id;
  seed.reply = createMessage(user.ctx, { replyTo: seed.root, text: 'looking' }).message.id;
  reactMessage(claude.ctx, seed.root, '👀');
  const first = createTask(user.ctx, { channel: 'work', text: 'first', for: 'claude' });
  seed.first = first.message.id;
  seed.second = createTask(user.ctx, { channel: 'work', text: 'second', needs: [seed.first] }).message.id;
  claimTask(claude.ctx, seed.first);
  seed.blocked = createTask(claude.ctx, { channel: 'work', text: 'needs a person' }).message.id;
  claimTask(claude.ctx, seed.blocked);
  blockTask(claude.ctx, seed.blocked, 'which database?');
  seed.card = writeCard(claude.ctx, { channel: 'build', status: 'needs-decision', asked: 'fix CI', did: 'looked', question: 'retry or skip?', options: [{ label: 'retry' }, { label: 'skip' }], recommendation: 'retry' }).message.id;
  const failing = createTask(user.ctx, { channel: 'work', text: 'will fail' }).message.id;
  seed.stuck = createTask(user.ctx, { channel: 'work', text: 'stuck behind it', needs: [failing] }).message.id;
  claimTask(claude.ctx, failing);
  failTask(claude.ctx, failing, 'broke');
  emit(user.ctx, 'watcher.failed', { payload: { watcher: 'x' } });
  seed.file = storeBuffer(b.rk, Buffer.from('proof output\n'), 'out.txt');
  user.close();
  claude.close();
  rk(b, ['post', 'side-chan', 'on another board', '--name', 'side', '--ensure']);
  ui = await startUi({ env: env(b) });
});
after(async () => { await ui?.close(); });

const get = async (path, opts = {}) => {
  const r = await uiRequest(ui, { path, ...opts });
  return r;
};
const ok = async (path, opts) => {
  const r = await get(path, opts);
  assert.equal(r.status, 200, `${path}: ${r.text.slice(0, 300)}`);
  return r.json;
};

test('boards: every board file, with its local ref and the permissions of the person (no manage)', async () => {
  const r = await ok('/boards');
  assert.equal(r.server, 'local');
  assert.deepEqual(r.boards.map((x) => x.name), ['general', 'side']);
  assert.deepEqual(r.boards[0], { name: 'general', ref: 'local:general', title: 'general', team: 'local', permissions: { read: true, write: true, claim: true, resolve: true, manage: false } });
  assert.equal((await ok('/boards/side')).ref, 'local:side');
  const missing = await get('/boards/nowhere/channels');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.reason, 'board_not_found');
  assert.equal((await get('/boards/..%2fgeneral')).status, 404);
});

test('a thread maps profiles to actors: claude is user/claude, user stays user, reactions too (R-UI-C4)', async () => {
  const t = await ok(`/boards/general/messages/${seed.root}`);
  assert.equal(t.ref, `local:general:${seed.root}`);
  assert.equal(t.message.by, 'user/claude');
  assert.deepEqual(t.message.reactions['👀'], ['user/claude']);
  assert.equal(t.replies[0].by, 'user');
  assert.deepEqual(t.links, []);
  assert.match(t.cursor, /^[0-9a-f]{8}\.[0-9]+$/);
  for (const ref of [`general:${seed.root}`, `local:general:${seed.root}`]) assert.equal((await ok(`/boards/general/messages/${ref}`)).message.id, seed.root);
  const other = await get(`/boards/general/messages/elsewhere:general:${seed.root}`);
  assert.equal(other.status, 400);
  assert.equal(other.json.reason, 'cross_server_reference');
  const wrongBoard = await get(`/boards/side/messages/${seed.root}`);
  assert.equal(wrongBoard.status, 404);
  assert.equal(wrongBoard.json.reason, 'message_not_found');
});

test('channels and a channel page, with the person and actor filters of R-AUTH-7', async () => {
  const ch = await ok('/boards/general/channels');
  assert.ok(ch.channels.some((c) => c.channel === 'build' && c.count >= 2));
  const page = await ok('/boards/general/threads?channel=build');
  assert.ok(page.threads.length >= 2);
  assert.ok(page.threads.every((t) => typeof t.replyCount === 'number'));
  assert.equal((await ok('/boards/general/threads?channel=build&by=user%2Fclaude')).threads.length, page.threads.length);
  assert.equal((await ok('/boards/general/threads?channel=build&by=user')).threads.length, page.threads.length);
  assert.equal((await ok('/boards/general/threads?channel=build&by=alice')).threads.length, 0);
  assert.equal((await ok('/boards/general/threads?channel=build&by=user%2Fcodex')).threads.length, 0);
  assert.equal((await ok('/boards/general/threads?channel=build&label=area%3Dci')).threads.length, 1);
  assert.equal((await get('/boards/general/threads')).json.reason, 'usage');
  assert.equal((await get('/boards/general/threads?channel=build&by=Bad')).json.reason, 'invalid_profile');
});

test('tasks: owner, for, claim holder and needs in contract form (R-UI-C4, R-UI-C5)', async () => {
  const r = await ok('/boards/general/tasks?channel=work');
  const first = r.tasks.find((t) => t.message.id === seed.first);
  assert.equal(first.ref, `local:general:${seed.first}`);
  assert.equal(first.task.owner, 'user');
  assert.equal(first.task.for, 'user/claude');
  assert.equal(first.task.claim.by, 'user/claude');
  assert.equal(first.task.token, undefined);
  const second = r.tasks.find((t) => t.message.id === seed.second);
  assert.deepEqual(second.task.needs, [`local:general:${seed.first}`]);
  assert.equal(r.more, false);
  const forClaude = await ok('/boards/general/tasks?for=user%2Fclaude');
  assert.deepEqual(forClaude.tasks.map((t) => t.message.id), [seed.first]);
  assert.equal((await ok('/boards/general/tasks?state=blocked')).tasks.length, 1);
  const one = await ok('/boards/general/tasks?limit=1');
  assert.equal(one.tasks.length, 1);
  assert.equal(one.more, true);
  assert.equal((await get('/boards/general/tasks?state=nope')).json.reason, 'usage');
});

test('the inbox: the card, the blocked task and the stuck task, with qualified ids and no answer command (R-INBOX-1)', async () => {
  const r = await ok('/inbox');
  const types = Object.fromEntries(r.items.map((i) => [i.type, i]));
  assert.equal(types.card.id, `local:general:${seed.card}`);
  assert.equal(types.card.by, 'user/claude');
  assert.equal(types.card.for, 'user');
  assert.deepEqual(types.card.options.map((o) => o.label), ['retry', 'skip']);
  assert.equal(typeof types.card.text, 'string');
  assert.equal(types.task.id, `local:general:${seed.blocked}`);
  assert.equal(types.stuck.id, `local:general:${seed.stuck}`);
  assert.equal(types.stuck.needs.length, 1);
  for (const i of r.items) { assert.equal(i.answer, undefined); assert.equal(i.age, undefined); }
  const denied = await get('/inbox?boards=general,nowhere');
  assert.equal(denied.status, 403);
  assert.equal(denied.json.reason, 'forbidden');
});

test('refs resolve a plain, board and qualified reference; an unknown one is message_not_found', async () => {
  const r = await ok(`/refs?ids=${seed.first},general:${seed.card},local:general:${seed.root}`);
  assert.deepEqual(r.refs.map((x) => [x.kind, x.status, x.stub]), [['task', 'claimed', false], ['card', 'needs-decision', false], ['message', 'message', false]]);
  assert.equal(r.refs[0].task.claim.by, 'user/claude');
  const missing = await get('/refs?ids=msg_0000000000zzzzzzzz');
  assert.equal(missing.status, 404);
});

test('events: one server-wide order across boards, contract actors, and no watcher.failed (R-EVT-2, R-EVT-11)', async () => {
  const all = await ok('/events?boards=general,side&limit=500');
  assert.equal(all.more, false);
  assert.ok(all.events.some((e) => e.board === 'side'));
  assert.ok(!all.events.some((e) => e.type === 'watcher.failed'));
  const claimed = all.events.find((e) => e.type === 'task.claimed');
  assert.equal(claimed.actor, 'user/claude');
  const needs = all.events.find((e) => e.type === 'task.created' && e.payload.needs.length);
  assert.deepEqual(needs.payload.needs, [`local:general:${seed.first}`]);
  const head = await ok('/events/head');
  assert.equal(head.cursor, all.cursor);
  // Paging walks the same order.
  const seen = [];
  let after = '';
  for (;;) {
    const page = await ok(`/events?boards=general,side&limit=3${after}`);
    seen.push(...page.events.map((e) => e.cursor));
    if (!page.more) break;
    after = `&after=${page.cursor}`;
  }
  assert.deepEqual(seen, all.events.map((e) => e.cursor));
  for (const bad of ['nope', '00000000.1', `${head.cursor.split('.')[0]}.999999`]) {
    const r = await get(`/events?boards=general&after=${bad}`);
    assert.equal(r.status, 400, bad);
    assert.equal(r.json.reason, 'usage');
  }
  assert.equal((await get('/events?boards=nowhere')).status, 403);
  const thread = await ok(`/events?ids=${seed.root}`);
  assert.ok(thread.events.length >= 2 && thread.events.every((e) => (e.message?.re ?? e.message?.id) === seed.root || e.payload));
});

test('a waiting pull wakes on a write from the CLI', async () => {
  const { cursor } = await ok('/events/head');
  const pending = ok(`/events?boards=general&after=${cursor}&wait=10000`);
  await sleep(300);
  rk(b, ['post', 'late', 'a late post']);
  const r = await pending;
  assert.equal(r.events[0].type, 'message.posted');
  assert.equal(r.events[0].message.text, 'a late post');
  assert.equal(r.events[0].actor, 'user/tester');
});

test('files: GET downloads as an attachment, HEAD answers without a body, an unknown file is route_not_found (R-FILE-5)', async () => {
  const got = await get(`/files/${seed.file.sha256}`);
  assert.equal(got.status, 200);
  assert.equal(got.text, 'proof output\n');
  assert.equal(got.headers['content-type'], 'application/octet-stream');
  assert.equal(got.headers['content-disposition'], 'attachment');
  const head = await get(`/files/${seed.file.sha256}`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  const none = await get(`/files/${createHash('sha256').update('nothing').digest('hex')}`);
  assert.equal(none.status, 404);
  assert.equal(none.json.reason, 'route_not_found');
  assert.equal((await get('/files/..%2f..%2fetc')).status, 404);
});

// ---- writes ------------------------------------------------------------------------------------------------------------

const post = (path, body, opts = {}) => uiRequest(ui, { method: 'POST', path, body, ...opts });
const eventCount = async () => (await ok('/events?boards=general&limit=500')).events.length;
async function freshTask(text, { claimAs } = {}) {
  const user = await inproc(b, { as: 'user' });
  const id = createTask(user.ctx, { channel: 'work', text }).message.id;
  user.close();
  if (claimAs) { const p = await inproc(b, { as: claimAs }); claimTask(p.ctx, id); p.close(); }
  return id;
}

test('a reply is 201 as its actor; a repeat with its key is 200 and replayed, and writes nothing (R-IDEM-2, R-UI-C4)', async () => {
  const path = `/boards/general/messages/${seed.root}/replies`;
  const first = await post(path, { text: 'from the UI' }, { agent: 'claude', headers: { 'Idempotency-Key': 'k-1' } });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.message.by, 'user/claude');
  assert.equal(first.json.ref, `local:general:${first.json.message.id}`);
  const before = await eventCount();
  const again = await post(path, { text: 'different text' }, { agent: 'claude', headers: { 'Idempotency-Key': 'k-1' } });
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.message.id, first.json.message.id);
  assert.equal(again.json.cursor, first.json.cursor, 'the cursor of the original message.posted');
  assert.equal(await eventCount(), before);
  const other = await post(path, { text: 'the person, same key' }, { headers: { 'Idempotency-Key': 'k-1' } });
  assert.equal(other.status, 201, 'another actor has its own scope (R-IDEM-3)');
  assert.notEqual(other.json.message.id, first.json.message.id);
  assert.equal((await post(path, { text: 'x' }, { headers: { 'Idempotency-Key': 'bad key!' } })).json.reason, 'usage');
});

test('a reply may propose its id; an id in use is 409 message_exists (R-ID-2)', async () => {
  const path = `/boards/general/messages/${seed.root}/replies`;
  const id = 'msg_0mx5ab0500proposed01';
  const r = await post(path, { text: 'proposed', id });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.message.id, id);
  const taken = await post(path, { text: 'again', id });
  assert.equal(taken.status, 409);
  assert.equal(taken.json.reason, 'message_exists');
  assert.equal((await post(path, { text: 'bad', id: 'msg_X' })).json.reason, 'usage');
  const missing = await post('/boards/general/messages/msg_0000000000zzzzzzzz/replies', { text: 'x', attachments: [{ id: `file_${'0'.repeat(64)}` }] });
  assert.equal(missing.status, 404, 'the target comes before the files');
  const noFile = await post(path, { text: 'x', attachments: [{ id: `file_${'0'.repeat(64)}` }] });
  assert.equal(noFile.status, 422);
  assert.equal(noFile.json.reason, 'proof_missing_file');
  const withFile = await post(path, { text: 'with the output', attachments: [{ id: seed.file.id, name: 'out.txt' }] });
  assert.equal(withFile.status, 201);
  assert.deepEqual(withFile.json.message.attachments[0], { id: seed.file.id, name: 'out.txt', type: 'application/octet-stream', size: seed.file.size, sha256: seed.file.sha256 });
});

test('reactions and labels write as the actor; a failed label condition is 409 label_conflict', async () => {
  const r = await post(`/boards/general/messages/${seed.root}/reactions`, { emoji: '🎉' }, { agent: 'codex' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.message.reactions['🎉'], ['user/codex']);
  const l = await post(`/boards/general/messages/${seed.root}/labels`, { set: { triage: 'done' } });
  assert.equal(l.json.message.labels.triage, 'done');
  const c = await post(`/boards/general/messages/${seed.root}/labels`, { set: { triage: 'again' }, if: { triage: 'open' } });
  assert.equal(c.status, 409);
  assert.equal(c.json.reason, 'label_conflict');
  assert.equal((await post(`/boards/general/messages/${seed.root}/labels`, { set: { 'waystone.x': '1' } })).json.reason, 'reserved_label');
});

test('only the person resolves: an agent gets 403 as_required, even for a missing item (R-INBOX-8, R-PREC-5)', async () => {
  const agent = await post('/boards/general/messages/msg_0000000000zzzzzzzz/resolve', { answer: 'retry' }, { agent: 'claude' });
  assert.equal(agent.status, 403);
  assert.equal(agent.json.reason, 'as_required');
  const user = await inproc(b, { as: 'claude' });
  const card = writeCard(user.ctx, { channel: 'build', status: 'needs-decision', asked: 'a', did: 'b', question: 'which?', options: [{ label: 'one' }, { label: 'two' }] }).message.id;
  user.close();
  const r = await post(`/boards/general/messages/${card}/resolve`, { answer: 'two' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.item, `local:general:${card}`);
  assert.equal(r.json.message.by, 'user');
  const link = await post('/boards/general/links/lnk_0000000000/resolve', { answer: 'ok' }, { agent: 'claude' });
  assert.equal(link.json.reason, 'as_required');
  const none = await post('/boards/general/links/lnk_0000000000/resolve', { answer: 'ok' });
  assert.equal(none.status, 404);
  assert.equal(none.json.reason, 'link_not_found');
});

test('release and complete are the actor\'s own: user cannot release user/claude\'s claim; claude completes only with proof (R-UI-C7)', async () => {
  const id = await freshTask('held by claude', { claimAs: 'claude' });
  const byUser = await post(`/boards/general/tasks/${id}/release`, {});
  assert.equal(byUser.status, 409);
  assert.equal(byUser.json.reason, 'claim_not_held');
  const lost = await post(`/boards/general/tasks/${id}/complete`, { proof: [], epoch: 99, token: 'nope' }, { agent: 'claude' });
  assert.equal(lost.status, 409, 'the claim is checked before the proof (R-PREC-2)');
  assert.equal(lost.json.reason, 'claim_lost');
  const noteOnly = await post(`/boards/general/tasks/${id}/complete`, { result: 'done', proof: [{ kind: 'note', summary: 'trust me' }] }, { agent: 'claude' });
  assert.equal(noteOnly.status, 422);
  assert.equal(noteOnly.json.reason, 'proof_required');
  assert.equal((await post(`/boards/general/tasks/${id}/complete`, { result: 'done' }, { agent: 'claude' })).json.reason, 'usage', 'proof is required');
  const missingFile = await post(`/boards/general/tasks/${id}/complete`, { proof: [{ kind: 'file', fileId: `file_${'1'.repeat(64)}` }] }, { agent: 'claude' });
  assert.equal(missingFile.json.reason, 'proof_missing_file');
  const done = await post(`/boards/general/tasks/${id}/complete`, { result: 'shipped', proof: [{ kind: 'url', url: 'https://example.com/ci/7' }, { kind: 'file', fileId: seed.file.id, fileKind: 'log' }] }, { agent: 'claude' });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.task.state, 'completed');
  assert.equal(done.json.task.claim, null);
  assert.match(done.json.result, /^msg_/);
  assert.equal(done.json.message.id, id);
  const second = await freshTask('released by claude', { claimAs: 'claude' });
  const rel = await post(`/boards/general/tasks/${second}/release`, {}, { agent: 'claude' });
  assert.equal(rel.status, 200);
  assert.equal(rel.json.task.state, 'ready');
});

test('cancel is an owner operation; a repeat with its key replays the first response (R-IDEM-4)', async () => {
  const id = await freshTask('to cancel');
  const stranger = await post(`/boards/general/tasks/${id}/cancel`, { reason: 'mine now' }, { agent: 'claude' });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.json.reason, 'task_not_owned');
  const first = await post(`/boards/general/tasks/${id}/cancel`, { reason: 'not needed' }, { headers: { 'Idempotency-Key': 'cancel-1' } });
  assert.equal(first.status, 200);
  const before = await eventCount();
  const again = await post(`/boards/general/tasks/${id}/cancel`, { reason: 'not needed' }, { headers: { 'Idempotency-Key': 'cancel-1' } });
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.task.state, 'canceled');
  assert.equal(again.json.cursor, first.json.cursor);
  assert.equal(await eventCount(), before);
  const fresh = await post(`/boards/general/tasks/${id}/cancel`, { reason: 'not needed' });
  assert.equal(fresh.json.reason, 'task_finished', 'without the key it runs again');
});

test('concurrent writes with one key take effect once (R-IDEM-6)', async () => {
  const before = await eventCount();
  const all = await Promise.all(Array.from({ length: 6 }, (_, i) => post(`/boards/general/messages/${seed.root}/reactions`, { emoji: '🚀' }, { headers: { 'Idempotency-Key': 'same' }, agent: `bot${i % 1}` })));
  assert.ok(all.every((r) => r.status === 200));
  assert.equal(all.filter((r) => !r.json.replayed).length, 1);
  assert.equal(await eventCount(), before + 1);
});

test('a body over 1 MB is 413 request_too_large; a body that is not a JSON object is usage', async () => {
  const big = await post(`/boards/general/messages/${seed.root}/replies`, JSON.stringify({ text: 'x'.repeat(1_100_000) }));
  assert.equal(big.status, 413);
  assert.equal(big.json.reason, 'request_too_large');
  for (const body of ['[1]', '{', '"text"']) assert.equal((await post(`/boards/general/messages/${seed.root}/replies`, body)).json.reason, 'usage', body);
});

test('with WAYSTONE_READONLY set, every write is refused with read_only and nothing is written (R-UI-C9)', async () => {
  const ro = await startUi({ env: env(b, { WAYSTONE_READONLY: '1' }) });
  try {
    const before = await eventCount();
    const r = await uiRequest(ro, { method: 'POST', path: `/boards/general/messages/${seed.root}/replies`, body: { text: 'no' } });
    assert.equal(r.status, 403);
    assert.equal(r.json.reason, 'read_only');
    assert.equal(await eventCount(), before);
    const boards = await uiRequest(ro, { path: '/boards' });
    assert.equal(boards.status, 200, 'reads work');
    const none = { read: true, write: false, claim: false, resolve: false, manage: false };
    assert.ok(boards.json.boards.length >= 1);
    for (const board of boards.json.boards) assert.deepEqual(board.permissions, none, `${board.name} says it is read-only`);
    assert.deepEqual((await uiRequest(ro, { path: '/boards/general' })).json.permissions, none);
  } finally { await ro.close(); }
});

test('a completion holds each file once and at most 10 in all, across attachments, file items and outputFileId (R-PROOF-9)', async () => {
  const files = Array.from({ length: 11 }, (_, i) => storeBuffer(b.rk, Buffer.from(`file ${i}\n`), `f${i}.txt`));
  const tooMany = await freshTask('eleven files', { claimAs: 'claude' });
  const r = await post(`/boards/general/tasks/${tooMany}/complete`, {
    proof: [{ kind: 'file', fileId: files[10].id }, { kind: 'url', url: 'https://example.com/ci/9' }],
    attachments: files.slice(0, 10).map((f) => ({ id: f.id })),
  }, { agent: 'claude' });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.reason, 'usage');
  const ten = await post(`/boards/general/tasks/${tooMany}/complete`, {
    proof: [{ kind: 'file', fileId: files[0].id }, { kind: 'command', command: 'npm test', exitCode: 0, outputFileId: files[9].id }],
    attachments: files.slice(0, 10).map((f) => ({ id: f.id })),
  }, { agent: 'claude' });
  assert.equal(ten.status, 200, 'ten distinct files, some named twice, pass');
  const once = await freshTask('one file three times', { claimAs: 'claude' });
  const done = await post(`/boards/general/tasks/${once}/complete`, {
    proof: [{ kind: 'file', fileId: files[0].id, fileKind: 'log' }, { kind: 'file', fileId: files[0].id }, { kind: 'command', command: 'make', exitCode: 0, outputFileId: files[0].id }],
    attachments: [{ id: files[0].id, name: 'build.log' }],
  }, { agent: 'claude' });
  assert.equal(done.status, 200, done.text);
  const reply = (await ok(`/boards/general/messages/${done.json.result}`)).message;
  assert.deepEqual(reply.attachments.map((a) => a.id), [files[0].id]);
  assert.equal(reply.attachments[0].name, 'build.log', 'the request\'s own attachment names the file');
  assert.equal(reply.blocks.length, 3);
});

test('a stored file that cannot be read is a 500 internal, and the server keeps answering (R-PREC-6)', async () => {
  const { chmodSync } = await import('node:fs');
  const { stored } = await import('./lib/files.mjs');
  const f = storeBuffer(b.rk, Buffer.from('locked away\n'), 'locked.txt');
  const path = stored(b.rk, f.id);
  chmodSync(path, 0o000);
  try {
    const r = await get(`/files/${f.sha256}`);
    assert.equal(r.status, 500, r.text);
    assert.equal(r.json.reason, 'internal');
    assert.equal(r.headers['content-disposition'], undefined, 'no download headers before the error');
  } finally { chmodSync(path, 0o600); }
  assert.equal((await get('/meta')).status, 200);
  assert.equal((await get(`/files/${f.sha256}`)).text, 'locked away\n');
});

test('a waiting pull records a lapsed claim before it reads (R-LEASE-5)', async () => {
  const { cursor } = await ok('/events/head');
  const id = await freshTask('lapses soon');
  const claude = await inproc(b, { as: 'claude' });
  claimTask(claude.ctx, id, { lease: 1000 });
  claude.close();
  await sleep(1300);
  const page = await ok(`/events?boards=general&after=${cursor}&wait=5000&limit=500`);
  const types = page.events.filter((e) => e.message?.id === id).map((e) => e.type);
  assert.deepEqual(types.slice(-2), ['task.expired', 'task.ready'], types.join(','));
  assert.equal(page.events.find((e) => e.type === 'task.expired').actor, 'user/claude');
});

test('arguments are checked before the idempotency lookup, and the in-memory record is bounded (R-PREC-1, R-IDEM-4)', async () => {
  const path = `/boards/general/messages/${seed.root}/reactions`;
  const first = await post(path, { emoji: '🧪' }, { headers: { 'Idempotency-Key': 'args-first' } });
  assert.equal(first.status, 200);
  for (const body of [{ emoji: 7 }, { emoji: 'two words' }, {}]) {
    const r = await post(path, body, { headers: { 'Idempotency-Key': 'args-first' } });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.reason, 'usage');
  }
  assert.equal((await post(path, { emoji: '🧪' }, { headers: { 'Idempotency-Key': 'args-first' } })).json.replayed, true);
  const task = await freshTask('completed once', { claimAs: 'claude' });
  const proof = [{ kind: 'url', url: 'https://example.com/ci/2' }];
  const keyed = { agent: 'claude', headers: { 'Idempotency-Key': 'complete-once' } };
  assert.equal((await post(`/boards/general/tasks/${task}/complete`, { proof }, keyed)).status, 200);
  const bad = await post(`/boards/general/tasks/${task}/complete`, { proof: [...proof, { kind: 'note' }] }, keyed);
  assert.equal(bad.status, 422, 'a proof item that breaks waystone-proof@1 is refused before the key replays');
  assert.equal(bad.json.reason, 'invalid_block');
  assert.equal((await post(`/boards/general/tasks/${task}/complete`, { proof }, keyed)).json.replayed, true);
  const { createProfile } = await import('./lib/profile.mjs');
  const p = createProfile({ env: env(b), maxReplays: 2 });
  await p.openBoards();
  const label = (key, v) => p.run(p.route('POST', `/boards/general/messages/${seed.root}/labels`), { headers: { 'idempotency-key': key }, body: { set: { bounded: v } }, q: new URLSearchParams() });
  for (const [i, key] of ['a', 'b', 'c'].entries()) await label(key, String(i));
  assert.equal((await label('c', 'x')).body.replayed, true, 'a recent key replays');
  const evicted = await label('a', '9');
  assert.equal(evicted.replayed, undefined, 'the oldest record was dropped at the cap, so the write runs again');
  assert.equal(evicted.message.labels.bounded, '9');
  await p.close();
  const q = createProfile({ env: env(b), replayMs: 0 });
  await q.openBoards();
  const lbl = (v) => q.run(q.route('POST', `/boards/general/messages/${seed.root}/labels`), { headers: { 'idempotency-key': 'old' }, body: { set: { aged: v } }, q: new URLSearchParams() });
  await lbl('1');
  assert.equal((await lbl('2')).message.labels.aged, '2', 'an expired record does not replay');
  await q.close();
});

test('each proof item is checked against waystone-proof@1, as the CLI checks it: a note with no summary is invalid_block (U1-9)', async () => {
  const id = await freshTask('empty note', { claimAs: 'claude' });
  const r = await post(`/boards/general/tasks/${id}/complete`, { proof: [{ kind: 'url', url: 'https://example.com/ci/1' }, { kind: 'note' }] }, { agent: 'claude' });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.reason, 'invalid_block');
  assert.match(r.json.message, /waystone-proof@1/);
  assert.equal((await ok(`/boards/general/messages/${id}`)).task.state, 'claimed', 'nothing was written');
});

test('search skips a message that has no position yet: it was written after the search took its head (R-SEARCH-2)', async () => {
  const { createProfile } = await import('./lib/profile.mjs');
  const p = createProfile({ env: env(b) });
  await p.openBoards();
  const search = async () => p.run(p.route('GET', '/search'), { headers: {}, body: {}, q: new URLSearchParams({ q: 'positionless needle', boards: 'general' }) });
  const user = await inproc(b, { as: 'user' });
  createMessage(user.ctx, { channel: 'search', text: 'positionless needle one' });
  assert.equal((await search()).hits.length, 1);
  // Hold the event log still, as if the next write landed between the search's head and its read of the messages.
  const ingest = p.log.ingest;
  p.log.ingest = function held() { return this.entries.length; };
  try {
    createMessage(user.ctx, { channel: 'search', text: 'positionless needle two' });
    const r = await search();
    assert.deepEqual(r.hits.map((h) => h.message.text), ['positionless needle one'], 'the later message waits for a later search');
  } finally { p.log.ingest = ingest; user.close(); }
  assert.equal((await search()).hits.length, 2);
  await p.close();
});
