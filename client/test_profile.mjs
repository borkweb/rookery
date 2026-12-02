// test_profile.mjs — the operations of the local profile that `rookery ui` serves (spec/profiles/local.md), on the real
// server on port 0 against a scratch ROOKERY_HOME. Seeding goes through the client's own functions.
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
