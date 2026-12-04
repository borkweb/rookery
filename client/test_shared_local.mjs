// test_shared_local.mjs — shared tasks on a local board (follow-ups Part C, lane S): the L criteria of the Part C spec
// review and its mutants, against the local engine in process, the profile that `waystone ui` serves, and processes that
// race on one store. Rules R-SHARE-1 to R-SHARE-16 with the D-112 caps, and the rulings R1 to R23 of the follow-ups.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { storeBuffer } from './lib/files.mjs';
import * as E from './lib/events.mjs';
import * as M from './lib/messages.mjs';
import { makeCtx, sweepExpired } from './lib/model.mjs';
import { openStore } from './lib/store.mjs';
import * as T from './lib/tasks.mjs';
import { startUi } from './lib/ui.mjs';
import { env, HERE, newRook, uiRequest } from './testkit.mjs';

// ---- the engine, in process -----------------------------------------------------------------------------------

let clockMs = Date.parse('2026-12-03T10:00:00Z');
async function board(board = 'general') {
  const b = newRook();
  const e = env(b, { WAYSTONE_PROFILE: undefined });
  const store = await openStore({ env: e, board, ensure: true });
  const as = (actor) => { const c = makeCtx({ store, env: e, actor }); c.now = () => clockMs; return c; };
  return { b, e, store, as };
}
const code = (fn) => { try { fn(); return 'ok'; } catch (err) { return err.code ?? err.message; } };
const events = (store, after = 0) => store.all('SELECT * FROM events WHERE cursor > ? ORDER BY cursor', after).map((r) => ({ type: r.type, actor: r.actor, payload: JSON.parse(r.payload), label: r.message ? JSON.parse(r.message).labels['board.task'] : null }));
const head = (store) => Number(store.get('SELECT COALESCE(MAX(cursor),0) AS c FROM events').c);
const proof = [{ kind: 'command', summary: 'ran true', command: 'true', exitCode: 0, verified: true }];
const mk = (ctx, extra = {}) => T.createTask(ctx, { channel: 'work', text: 'do it', participation: 'shared', ...extra });

test('L5 create: checks, view keys, single has none, claim joins, root replay', async () => {
  const { as, store } = await board();
  const u = as('alice');
  for (const bad of [{ max: 0 }, { max: 101 }, { max: 1.5 }, { max: '2' }, { completion: 'quorum:0' }, { completion: 'quorum:101' }, { completion: 'all\n' }, { completion: 'some' }, { blind: 'yes' }, { participation: 'many' }]) {
    const n = head(store);
    assert.equal(code(() => mk(u, bad)), 'usage', JSON.stringify(bad));
    assert.equal(head(store), n);
  }
  const s = mk(u, { max: 3, completion: 'quorum:2', blind: true }).task;
  assert.deepEqual(Object.keys(s), ['state', 'owner', 'for', 'needs', 'claim', 'leaseMs', 'result', 'reason', 'blockKind', 'requireVerified', 'participation', 'max', 'completion', 'blind', 'participants', 'results']);
  assert.deepEqual([s.participation, s.max, s.completion, s.blind, s.claim], ['shared', 3, 'quorum:2', true, null]);
  const single = T.createTask(u, { channel: 'work', text: 'x', max: 'junk', completion: 'junk', blind: 'junk' }).task;
  assert.ok(!('participation' in single));
  const c = mk(u, { claim: true });
  assert.ok(c.token && c.epoch === 1 && c.task.participants.length === 1 && c.task.claim === null);
  const root = M.createMessage(u, { channel: 'work', text: 'root' }).message.id;
  const made = T.createTask(u, { id: root, participation: 'shared' });
  assert.ok(!('notShared' in made));
  assert.ok(!('notShared' in T.createTask(u, { id: root, participation: 'shared' })), 'a shared task asked for again is no notShared');
  const singleRoot = M.createMessage(u, { channel: 'work', text: 'single root' }).message.id;
  T.createTask(u, { id: singleRoot });
  const again = T.createTask(u, { id: singleRoot, participation: 'shared' });
  assert.equal(again.notShared, true);
  assert.equal(again.replayed, true);
  assert.ok(!('participation' in again.task));
  assert.ok(!('notShared' in T.createTask(u, { id: singleRoot })), 'a single create of a single task is no notShared');
  assert.equal(T.createTask(u, { id: root }).task.participation, 'shared');
  assert.equal(made.task.state, 'ready');
});

test('L6 reasons only in the thread read; L34 tokens at rest', async () => {
  const { as, store } = await board();
  const id = mk(as('alice'), { completion: 'owner' }).message.id;
  const j = T.joinTask(as('bob'), id);
  const f = T.failTask(as('bob'), id, 'no luck');
  assert.ok(!('reason' in f.task.results[0]));
  assert.deepEqual(Object.keys(f.task.results[0]), ['by', 'epoch', 'at', 'outcome', 'result']);
  assert.ok(!('reason' in T.listTasks(as('alice')).tasks[0].task.results[0]));
  assert.ok(!('reason' in M.readChannel(as('alice'), 'work').threads[0].task.results[0]));
  assert.equal(M.readThread(as('alice'), id).task.results[0].reason, 'no luck');
  const raw = JSON.stringify(store.all('SELECT * FROM participations'));
  assert.ok(!raw.includes(j.token));
  assert.ok(raw.includes(store.get('SELECT token_hash FROM participations').token_hash));
});

test('L7 lapse on read writes nothing; L9 next write records once, ready task too; L20 claim_lost after lapse', async () => {
  const { as, store } = await board();
  const id = mk(as('alice')).message.id;
  T.joinTask(as('bob'), id, { lease: 60_000 });
  T.joinTask(as('dave'), id, { lease: 600_000 });
  clockMs += 61_000;
  const n = head(store);
  const v = M.readThread(as('alice'), id).task;
  assert.deepEqual(v.participants.map((p) => p.by), ['dave']);
  assert.equal(T.listTasks(as('alice'), { states: ['ready'] }).tasks.length, 1);
  assert.equal(head(store), n);
  M.createMessage(as('erin'), { channel: 'other', text: 'hi' });
  const ev = events(store, n);
  assert.deepEqual(ev.filter((e) => e.type === 'task.expired').map((e) => [e.actor, e.payload.by]), [['bob', 'bob']]);
  M.createMessage(as('erin'), { channel: 'other', text: 'again' });
  assert.equal(events(store, n).filter((e) => e.type === 'task.expired').length, 1);
  assert.equal(code(() => T.renewTask(as('bob'), id)), 'claim_lost');
  assert.equal(code(() => T.renewTask(as('dave'), id)), 'ok');
});

test('L8 + L15 all: lazy finish on read, waiter stays waiting until a write, which readies it', async () => {
  const { as, store } = await board();
  const id = mk(as('alice'), { completion: 'all' }).message.id;
  T.joinTask(as('bob'), id, { lease: 600_000 });
  T.joinTask(as('dave'), id, { lease: 60_000 });
  T.completeTask(as('bob'), id, { text: 'done', items: proof });
  const w = T.createTask(as('alice'), { channel: 'work', text: 'after', needs: [id] }).message.id;
  clockMs += 61_000;
  assert.equal(M.readThread(as('alice'), id).task.state, 'completed');
  assert.equal(M.readThread(as('alice'), w).task.state, 'waiting');
  const n = head(store);
  M.createMessage(as('erin'), { channel: 'other', text: 'tick' });
  assert.deepEqual(events(store, n).map((e) => e.type), ['task.expired', 'task.completed', 'task.ready', 'message.posted']);
  assert.equal(M.readThread(as('alice'), w).task.state, 'ready');
});

test('L11 join precedence and epochs', async () => {
  const { as } = await board();
  const single = T.createTask(as('alice'), { channel: 'work', text: 's' }).message.id;
  assert.equal(code(() => T.joinTask(as('bob'), single)), 'task_not_shared');
  assert.equal(code(() => T.joinTask(as('bob'), 'msg_nothere00')), 'message_not_found');
  const need = T.createTask(as('alice'), { channel: 'work', text: 'n' }).message.id;
  const waiting = mk(as('alice'), { needs: [need] }).message.id;
  assert.equal(code(() => T.joinTask(as('bob'), waiting)), 'task_waiting');
  const id = mk(as('alice'), { max: 1, for: 'bob' }).message.id;
  assert.equal(code(() => T.joinTask(as('carl'), id)), 'task_assigned');
  const a = T.joinTask(as('bob'), id);
  assert.equal(code(() => T.joinTask(as('bob'), id)), 'task_claimed');
  assert.equal(code(() => T.joinTask(as('carl'), id)), 'task_full');
  assert.equal(code(() => T.claimTask(as('carl'), id)), 'task_claimed');
  T.releaseTask(as('bob'), id);
  const b2 = T.joinTask(as('bob'), id);
  assert.equal(b2.epoch, a.epoch + 1);
  assert.notEqual(b2.token, a.token);
});

test('L12 cap: 100 joins, 101st task_full / task_claimed; owner with 100 failures is claimed', async () => {
  const { as } = await board();
  const id = mk(as('alice'), { completion: 'owner' }).message.id;
  for (let i = 0; i < 100; i++) T.joinTask(as(`a${i}`), id);
  assert.equal(code(() => T.joinTask(as('a100'), id)), 'task_full');
  assert.equal(code(() => T.claimTask(as('a100'), id)), 'task_claimed');
  for (let i = 0; i < 100; i++) T.failTask(as(`a${i}`), id, 'r'.repeat(1000));
  const v = M.readThread(as('alice'), id).task;
  assert.equal(v.state, 'claimed');
  assert.equal(v.participants.length, 0);
  assert.equal(v.results.length, 100);
  assert.equal(T.listTasks(as('alice'), { states: ['ready'] }).tasks.length, 0);
  assert.equal(T.listTasks(as('alice'), { states: ['claimed'] }).tasks.length, 1);
  // L30 size
  assert.ok(Buffer.byteLength(JSON.stringify(T.listTasks(as('alice')))) <= 25_000);
  assert.ok(Buffer.byteLength(JSON.stringify(M.readThread(as('alice'), id))) > 100_000);
});

test('L13 claim-ready never selects a shared task', async () => {
  const { as } = await board();
  mk(as('alice'));
  assert.equal(code(() => T.claimReady(as('bob'), { channel: 'work' })), 'nothing_ready');
});

test('L14 holder ops: ready too, release is leave, fail reason limits, block task_state', async () => {
  const { as } = await board();
  const id = mk(as('alice')).message.id;
  assert.equal(code(() => T.renewTask(as('bob'), id)), 'claim_not_held');
  const j = T.joinTask(as('bob'), id);
  assert.equal(code(() => T.renewTask(as('carl'), id, { epoch: j.epoch, token: 'nope' })), 'claim_lost');
  assert.equal(code(() => T.renewTask(as('carl'), id, { epoch: j.epoch, token: j.token })), 'ok');
  assert.equal(code(() => T.blockTask(as('bob'), id, 'stuck')), 'task_state');
  assert.equal(code(() => T.failTask(as('bob'), id, 'x'.repeat(1001))), 'usage');
  assert.equal(M.readThread(as('alice'), id).task.participants.length, 1);
  assert.equal(code(() => T.failTask(as('bob'), 'msg_nothere00', 'x'.repeat(1001))), 'message_not_found');
  const single = T.createTask(as('alice'), { channel: 'work', text: 's', claim: true });
  assert.equal(code(() => T.failTask(as('alice'), single.message.id, 'x'.repeat(5000))), 'ok');
});

test('L15 completion rules: any, quorum (counts completed only), owner never', async () => {
  const { as } = await board();
  const any = mk(as('alice')).message.id;
  T.joinTask(as('bob'), any); T.joinTask(as('carl'), any);
  T.failTask(as('bob'), any, 'nope');
  assert.equal(M.readThread(as('alice'), any).task.state, 'ready');
  T.completeTask(as('carl'), any, { text: 'yes', items: proof });
  assert.equal(M.readThread(as('alice'), any).task.state, 'completed');
  const q = mk(as('alice'), { completion: 'quorum:2' }).message.id;
  for (const p of ['b', 'c', 'd']) T.joinTask(as(p), q);
  T.failTask(as('b'), q, 'no'); T.completeTask(as('c'), q, { items: proof });
  assert.equal(M.readThread(as('alice'), q).task.state, 'ready');
  T.completeTask(as('d'), q, { items: proof });
  assert.equal(M.readThread(as('alice'), q).task.state, 'completed');
  const o = mk(as('alice'), { completion: 'owner' }).message.id;
  T.joinTask(as('b'), o); T.completeTask(as('b'), o, { items: proof });
  assert.equal(M.readThread(as('alice'), o).task.state, 'ready');
});

test('L16 finish order', async () => {
  const { as } = await board();
  const single = T.createTask(as('alice'), { channel: 'work', text: 's' }).message.id;
  assert.equal(code(() => T.finishTask(as('alice'), single, { outcome: 'failed', reason: 'x'.repeat(1001) })), 'usage');
  assert.equal(code(() => T.finishTask(as('alice'), single, { outcome: 'failed', reason: 'r' })), 'task_not_shared');
  assert.equal(code(() => T.finishTask(as('alice'), single, { outcome: 'nah' })), 'usage');
  const id = mk(as('alice'), { completion: 'owner' }).message.id;
  assert.equal(code(() => T.finishTask(as('alice'), id, { outcome: 'completed' })), 'task_state');
  T.joinTask(as('bob'), id); T.completeTask(as('bob'), id, { items: proof });
  assert.equal(code(() => T.finishTask(as('bob'), id, { outcome: 'completed' })), 'task_not_owned');
  const r = T.finishTask(as('user'), id, { outcome: 'completed', reason: 'ignored' });
  assert.equal(r.task.state, 'completed');
  assert.equal(r.task.reason, null);
  assert.equal(code(() => T.finishTask(as('alice'), id, { outcome: 'failed', reason: 'x' })), 'task_finished');
});

test('L17 stops after finishing event, oldest first; cancel and delete stop; later holder op task_finished', async () => {
  const { as, store } = await board();
  const id = mk(as('alice'), { completion: 'owner' }).message.id;
  T.joinTask(as('bob'), id); T.joinTask(as('carl'), id);
  const n = head(store);
  T.finishTask(as('alice'), id, { outcome: 'failed', reason: 'enough' });
  assert.deepEqual(events(store, n).map((e) => [e.type, e.payload.by ?? null]), [['task.failed', null], ['task.stopped', 'bob'], ['task.stopped', 'carl']]);
  assert.equal(code(() => T.renewTask(as('bob'), id)), 'task_finished');
  const id2 = mk(as('alice')).message.id;
  const j = T.joinTask(as('bob'), id2); T.joinTask(as('carl'), id2);
  const n2 = head(store);
  M.deleteMessage(as('alice'), id2);
  assert.deepEqual(events(store, n2).map((e) => e.type), ['message.deleted', 'task.canceled', 'task.stopped', 'task.stopped']);
  assert.equal(code(() => T.renewTask(as('bob'), id2, { epoch: j.epoch, token: j.token })), 'task_finished');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM local_claims WHERE task_id = ?', id2).n, 0);
});

test('L18 events: filling join label, leave, complete', async () => {
  const { as, store } = await board();
  const id = mk(as('alice'), { max: 1 }).message.id;
  let n = head(store);
  T.joinTask(as('bob'), id);
  assert.deepEqual(events(store, n).map((e) => [e.type, e.label]), [['task.joined', 'ready'], ['labels.changed', 'claimed']]);
  n = head(store);
  T.releaseTask(as('bob'), id);
  assert.deepEqual(events(store, n).map((e) => [e.type, e.label]), [['task.left', 'claimed'], ['task.ready', 'ready']]);
  T.joinTask(as('bob'), id);
  n = head(store);
  T.completeTask(as('bob'), id, { text: 'r', items: proof });
  assert.deepEqual(events(store, n).map((e) => e.type), ['message.posted', 'task.result', 'task.completed']);
});

test('L19 reopen new round; needs with active participation is task_state; assign keeps participations', async () => {
  const { as } = await board();
  const id = mk(as('alice'), { completion: 'all' }).message.id;
  T.joinTask(as('bob'), id);
  assert.equal(code(() => T.setNeeds(as('alice'), id, [])), 'task_state');
  T.assignTask(as('alice'), id, 'bob');
  assert.equal(M.readThread(as('alice'), id).task.participants.length, 1);
  T.failTask(as('bob'), id, 'nope');
  assert.equal(M.readThread(as('alice'), id).task.state, 'failed');
  assert.equal(code(() => T.joinTask(as('bob'), id)), 'task_finished');
  T.reopenTask(as('alice'), id);
  const v = M.readThread(as('alice'), id);
  assert.deepEqual([v.task.state, v.task.participants.length, v.task.results.length], ['ready', 0, 0]);
  assert.equal(code(() => T.joinTask(as('bob'), id)), 'ok');
});

test('L20 held records: a leave ends only own row', async () => {
  const { as } = await board();
  const id = mk(as('alice')).message.id;
  T.joinTask(as('bob'), id); T.joinTask(as('dave'), id);
  T.releaseTask(as('bob'), id);
  assert.equal(code(() => T.renewTask(as('dave'), id)), 'ok');
});

test('L22 blind: payload {by, epoch}, all-fail reason fixed; L23 hidden from others', async () => {
  const { as, store } = await board();
  const id = mk(as('alice'), { completion: 'all', blind: true }).message.id;
  T.joinTask(as('bob'), id); T.joinTask(as('carl'), id);
  const r = T.completeTask(as('bob'), id, { text: 'secret', items: proof }).result;
  T.failTask(as('carl'), id, 'no');
  const res = events(store).filter((e) => e.type === 'task.result').map((e) => e.payload);
  assert.deepEqual(res, [{ by: 'bob', epoch: 1 }, { by: 'carl', epoch: 2 }]);
  const view = (who) => M.readThread(as(who), id);
  assert.equal(view('carl').replies.length, 0);
  assert.equal(view('bob').replies.length, 1);
  assert.equal(view('alice').replies.length, 1);
  assert.equal(view('user').replies.length, 1);
  assert.deepEqual(view('carl').task.results[0], { by: 'bob', epoch: 1, at: view('carl').task.results[0].at, hidden: true });
  assert.equal(code(() => M.readThread(as('carl'), r)), 'message_not_found');
  assert.equal(code(() => M.reactMessage(as('carl'), r, 'x')), 'message_not_found');
  const id2 = mk(as('alice'), { completion: 'all', blind: true }).message.id;
  T.joinTask(as('bob'), id2); T.failTask(as('bob'), id2, 'mine');
  assert.equal(M.readThread(as('alice'), id2).task.reason, 'every result failed');
});

test('L27 one clock for one write: a join just after a lapse sees the seat free', async () => {
  const { as } = await board();
  const id = mk(as('alice'), { max: 1 }).message.id;
  T.joinTask(as('bob'), id, { lease: 1000 });
  const c = as('carl');
  let t = clockMs + 1000;
  c.now = () => { t += 1; return t; };
  assert.equal(code(() => T.joinTask(c, id)), 'ok');
});

test('L36 one result in a round; L37 quorum above max; L38 no lapse after finish', async () => {
  const { as, store } = await board();
  const id = mk(as('alice'), { max: 2, completion: 'quorum:3' }).message.id;
  T.joinTask(as('a'), id); T.completeTask(as('a'), id, { items: proof });
  assert.equal(code(() => T.joinTask(as('a'), id)), 'task_claimed');
  T.joinTask(as('b'), id); T.completeTask(as('b'), id, { items: proof });
  T.joinTask(as('c'), id, { lease: 1000 }); T.joinTask(as('d'), id, { lease: 1000 });
  T.completeTask(as('c'), id, { items: proof });
  assert.equal(M.readThread(as('alice'), id).task.state, 'completed');
  clockMs += 5000;
  const n = head(store);
  M.createMessage(as('e'), { channel: 'x', text: 'tick' });
  assert.ok(!events(store, n).some((e) => e.type === 'task.expired'));
});

test('L1 L4: a v1 store reads as single tasks unmigrated and migrates on the first write', async () => {
  const { b, e, store, as } = await board();
  T.createTask(as('alice'), { channel: 'work', text: 'old' });
  store.db.exec('BEGIN; DROP TABLE participations; DROP TABLE results; DROP TABLE hidden_replies;');
  for (const c of ['participation', 'max_part', 'completion', 'blind', 'round']) store.db.exec(`ALTER TABLE tasks DROP COLUMN ${c}`);
  store.db.exec('PRAGMA user_version=1; COMMIT;');
  store.close();
  const s2 = await openStore({ env: e });
  const c = makeCtx({ store: s2, env: e, actor: 'alice' });
  const before = JSON.stringify(T.listTasks(c));
  const strip = (o) => JSON.stringify({ ...o, cursor: 0 });
  const oldId = T.listTasks(c).tasks[0].message.id;
  const reads = () => [strip(M.readThread(c, oldId)), strip(M.readChannel(c, 'work')), JSON.stringify(E.queryEvents(c, { after: 0, channel: 'work' }).events)];
  const readsBefore = reads();
  assert.equal(s2.userVersion(), 1);
  JSON.stringify(M.readChannel(c, 'work'));
  sweepExpired(makeCtx({ store: s2, env: { ...e, WAYSTONE_READONLY: '1' }, actor: 'alice' }));
  assert.equal(s2.userVersion(), 1);
  M.createMessage(c, { channel: 'x', text: 'first write' });
  assert.equal(s2.userVersion(), 2);
  assert.equal(JSON.stringify({ ...T.listTasks(c), cursor: JSON.parse(before).cursor }), before);
  assert.deepEqual(reads(), readsBefore);
  void b;
});

test('L10 pause wakes at a participation until', async () => {
  const { as, store } = await board();
  const id = mk(as('alice')).message.id;
  T.joinTask(as('bob'), id, { lease: 1000 });
  const c = makeCtx({ store, env: { HOME: '/nonexistent' }, actor: 'alice' });
  const t0 = Date.now();
  c.now = () => clockMs + (Date.now() - t0);
  const ev = await E.waitEvent(c, { after: head(store), filter: { re: id }, timeoutMs: 3000 });
  assert.equal(ev?.type, 'task.expired');
});

test('L7 L6 L14 L15 R-SHARE-3 labels and the list filter follow the lazy state; participant keys; the reason before the holder check; all with no result (M33 M34 M38 M43 M47)', async () => {
  const { as } = await board();
  const full = mk(as('alice'), { max: 1 }).message.id;
  T.joinTask(as('bob'), full, { lease: 1000 });
  const all = mk(as('alice'), { completion: 'all' }).message.id;
  T.joinTask(as('bob'), all, { lease: 600_000 });
  T.joinTask(as('carl'), all, { lease: 1000 });
  T.completeTask(as('bob'), all, { items: proof });
  const none = mk(as('alice'), { completion: 'all' }).message.id;
  T.joinTask(as('dave'), none, { lease: 1000 });
  assert.deepEqual(Object.keys(M.readThread(as('alice'), full).task.participants[0]), ['by', 'epoch', 'until']);
  assert.equal(code(() => T.failTask(as('zed'), full, 'x'.repeat(1001))), 'usage');
  clockMs += 2000;
  const label = (id) => M.readThread(as('alice'), id).message.labels['board.task'];
  assert.equal(label(full), 'ready');
  assert.equal(label(all), 'completed');
  assert.equal(label(none), 'ready');
  assert.deepEqual(T.listTasks(as('alice'), { states: ['ready'] }).tasks.map((x) => x.message.id).sort(), [full, none].sort());
  assert.deepEqual(T.listTasks(as('alice'), { states: ['completed'] }).tasks.map((x) => x.message.id), [all]);
});

test('L8 R-SHARE-3 a lazily failed need makes no stuck item until a write records it (M35)', async () => {
  const { as } = await board();
  const id = mk(as('alice'), { completion: 'all' }).message.id;
  T.joinTask(as('bob'), id, { lease: 600_000 });
  T.joinTask(as('carl'), id, { lease: 1000 });
  T.failTask(as('bob'), id, 'nope');
  const w = T.createTask(as('alice'), { channel: 'work', text: 'after', needs: [id] }).message.id;
  clockMs += 2000;
  assert.equal(M.readThread(as('alice'), id).task.state, 'failed');
  assert.equal(T.stuckTasks(as('alice')).length, 0);
  M.createMessage(as('erin'), { channel: 'x', text: 'tick' });
  assert.deepEqual(T.stuckTasks(as('alice')).map((x) => x.message.id), [w]);
});

test('L3 R-VER the private stores keep version 1 (M26)', async () => {
  const { openPrivateStore } = await import('./lib/store.mjs');
  const b = newRook();
  const s = openPrivateStore(b.root, `${b.root}/x.db`, 'x', 'CREATE TABLE t (a INTEGER);');
  assert.equal(s.userVersion(), 1);
  s.close();
});

test('L27 one reading: the until, the events and the participation of a join use the first reading', async () => {
  const { as, store } = await board();
  const id = mk(as('alice')).message.id;
  const c = as('carl');
  const first = clockMs + 10;
  let t = first;
  c.now = () => t++;
  const n = head(store);
  const j = T.joinTask(c, id, { lease: 60_000 });
  assert.equal(j.until, new Date(first + 60_000).toISOString());
  const times = store.all('SELECT created_at FROM events WHERE cursor > ?', n).map((r) => r.created_at);
  assert.deepEqual([...new Set(times)], [new Date(first).toISOString()]);
});

test('L13 R19 tasks run: joins a shared task and completes its participation; --ready skips shared tasks', async () => {
  const { runTask } = await import('./lib/taskrun.mjs');
  const { as, store } = await board();
  const id = mk(as('alice'), { completion: 'quorum:2' }).message.id;
  const c = as('runner');
  c.now = () => Date.now();
  assert.equal(await runTask(c, { id, argv: ['true'] }), 0);
  const v = M.readThread(as('alice'), id).task;
  assert.deepEqual(v.results.map((r) => [r.by, r.outcome]), [['runner', 'completed']]);
  assert.equal(v.participants.length, 0);
  assert.equal(v.state, 'ready');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM local_claims WHERE task_id = ?', id).n, 0);
  await assert.rejects(runTask(as('other'), { ready: 'work', argv: ['true'] }), (e) => e.code === 'nothing_ready');
});

test('L16 reason checks: over 10,000 is text_too_long for finish and shared fail alike', async () => {
  const { as } = await board();
  const id = mk(as('alice'), { completion: 'owner' }).message.id;
  T.joinTask(as('bob'), id);
  assert.equal(code(() => T.finishTask(as('alice'), id, { outcome: 'failed', reason: 'x'.repeat(10_001) })), 'text_too_long');
  assert.equal(code(() => T.failTask(as('bob'), id, 'x'.repeat(10_001))), 'text_too_long');
});

// ---- the read surfaces and the profile -------------------------------------------------------------------------

test('L30 R20 the profile task list caps after its for filter: the newest 50 of 600 are found, with no more', async () => {
  const { e, store } = await board();
  const c = makeCtx({ store, env: e, actor: 'user' });
  for (let i = 0; i < 550; i++) T.createTask(c, { channel: 'many', text: `t${i}` });
  for (let i = 0; i < 50; i++) T.createTask(c, { channel: 'many', text: `f${i}`, for: 'claude:f' });
  assert.equal(T.listTasks(c, { match: ({ task }) => task.for === 'claude:f' }).tasks.length, 50);
  const ui = await startUi({ env: e });
  try {
    const r = await uiRequest(ui, { path: '/boards/general/tasks?for=user/claude:f&limit=500' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.tasks.length, 50);
    assert.equal(r.json.more, false);
    const all = await uiRequest(ui, { path: '/boards/general/tasks?limit=500' });
    assert.equal(all.json.tasks.length, 500);
    assert.equal(all.json.more, true);
  } finally {
    await ui.close();
    store.close();
  }
});

describe('read surfaces and the profile', () => {
const proof = [{ kind: 'command', summary: 'ran true', command: 'true', exitCode: 0, verified: true }];
let b; let e; let store; let ui; const s = {};
const as = (actor) => makeCtx({ store, env: e, actor });
before(async () => {
  b = newRook();
  e = env(b, { WAYSTONE_PROFILE: undefined });
  store = await openStore({ env: e });
  s.blind = T.createTask(as('owner'), { channel: 'work', text: 'blind', participation: 'shared', blind: true, labels: { area: 'x' } }).message.id;
  const j = T.joinTask(as('claude:x'), s.blind);
  s.token = j.token;
  s.file = storeBuffer(b.rk, Buffer.from('secret output\n'), 'out.txt');
  s.orphan = storeBuffer(b.rk, Buffer.from('not yet attached\n'), 'later.txt');
  s.reply = T.completeTask(as('claude:x'), s.blind, { text: 'needle secret', items: proof, attachments: [s.file] }).result;
  M.labelMessage(as('user'), s.reply, { set: { probe: 'yes' } });
  s.open = T.createTask(as('owner'), { channel: 'work', text: 'open', participation: 'shared' }).message.id;
  T.joinTask(as('claude:y'), s.open, { lease: 1000 });
  s.full = T.createTask(as('owner'), { channel: 'work', text: 'full', participation: 'shared', max: 1 }).message.id;
  T.joinTask(as('claude:z'), s.full, { lease: 1000 });
  ui = await startUi({ env: e });
});
after(async () => { await ui?.close(); store?.close(); });

test('L7 L10 R-LEASE-5 boardCounts counts the lazy state; a wait wakes at the participation lapse (M31 M32)', async () => {
  assert.equal((await uiRequest(ui, { path: '/boards/general/counts' })).json.tasks.claimed, 1);
  const lapse = Number(store.get('SELECT until FROM participations WHERE task = ?', s.full).until);
  await new Promise((r) => setTimeout(r, Math.max(0, lapse - Date.now()) + 30));
  assert.equal((await uiRequest(ui, { path: '/boards/general/counts' })).json.tasks.claimed, 0);
  const id = T.createTask(as('owner'), { channel: 'work', text: 'wake', participation: 'shared' }).message.id;
  T.joinTask(as('claude:w'), id, { lease: 1000 });
  const c = makeCtx({ store, env: e, actor: 'user' });
  const until = Number(store.get('SELECT until FROM participations WHERE task = ?', id).until);
  // The wait's pause wakes at the earliest lease end, a participation of a ready task included (M31).
  assert.equal(E.nextLapse(store, Date.now()), until);
  const ev = await E.waitEvent(c, { after: Number(store.get('SELECT MAX(cursor) AS c FROM events').c), filter: { re: id, types: ['task.expired'] }, timeoutMs: 5000 });
  assert.equal(ev?.type, 'task.expired');
});

test('L23 events: hidden reply events are stubs; a label filter cannot probe its labels', () => {
  const ev = E.queryEvents(as('carl'), { re: s.blind, limit: 100 }).events;
  const posted = ev.find((x) => x.type === 'message.posted' && x.stub);
  assert.ok(posted && !posted.message && Object.keys(posted.payload).length === 0);
  assert.ok(!JSON.stringify(ev).includes('needle'));
  assert.equal(E.queryEvents(as('carl'), { labels: { probe: 'yes' } }).events.length, 0);
  assert.equal(E.queryEvents(as('owner'), { labels: { probe: 'yes' } }).events.length, 1);
  assert.ok(E.queryEvents(as('carl'), { labels: { area: 'x' } }).events.some((x) => x.stub));
  assert.ok(JSON.stringify(E.queryEvents(as('owner'), { re: s.blind }).events).includes('needle'));
});

test('L23 channel read counts and listChannels leave out hidden replies', () => {
  const th = (who) => M.readChannel(as(who), 'work').threads.find((t) => t.message.id === s.blind);
  assert.equal(th('carl').replyCount, 0);
  assert.equal(th('carl').lastReplyAt, null);
  assert.equal(th('owner').replyCount, 1);
  const cnt = (who) => M.listChannels(as(who)).channels.find((c) => c.channel === 'work').count;
  assert.equal(cnt('owner') - cnt('carl'), 1);
});

test('L30 R20 event and channel reads clamp at 500', () => {
  const c = as('user');
  for (let i = 0; i < 505; i++) M.createMessage(c, { channel: 'bulk', text: `m${i}` });
  assert.equal(M.readChannel(c, 'bulk', { limit: 10_000 }).threads.length, 500);
  assert.equal(E.queryEvents(c, { channel: 'bulk', limit: 10_000 }).events.length, 500);
  const many = T.listTasks(c);
  assert.ok(!many.more);
});

test('L29 profile: mapped participants and results, no token, reasons only in thread, hidden for an agent', async () => {
  const get = (path, agent) => uiRequest(ui, { path, agent });
  const list = await get('/boards/general/tasks');
  assert.equal(list.status, 200);
  const blind = list.json.tasks.find((x) => x.message.id === s.blind).task;
  assert.deepEqual(blind.results.map((r) => r.by), ['user/claude:x']);
  const open = list.json.tasks.find((x) => x.message.id === s.open).task;
  assert.ok(['ready'].includes(open.state));
  assert.ok(!list.text.includes(s.token));
  const thread = await get(`/boards/general/messages/${s.blind}`, 'carl');
  assert.equal(thread.status, 200);
  assert.equal(thread.json.replies.length, 0);
  assert.equal(thread.json.task.results[0].hidden, true);
  assert.equal((await get(`/boards/general/messages/${s.reply}`, 'carl')).status, 404);
  assert.equal((await get(`/boards/general/messages/${s.reply}`)).status, 200);
  assert.equal((await get(`/boards/general/messages/${s.reply}/links`, 'carl')).status, 404);
  assert.equal((await get(`/boards/general/messages/${s.reply}/backlinks`, 'carl')).status, 404);
  assert.equal((await get(`/boards/general/messages/${s.reply}/links`, 'owner')).status, 200);
  const refs = await get(`/refs?ids=${s.reply}`, 'carl');
  assert.equal(refs.json.refs[0].stub, true);
  const tooMany = await get(`/refs?ids=${Array.from({ length: 101 }, () => s.blind).join(',')}`);
  assert.equal(tooMany.status, 400);
  const search = await get('/search?q=needle&boards=general', 'carl');
  assert.equal(search.status, 200, search.text);
  assert.equal(search.json.hits.length, 0);
  assert.equal((await get('/search?q=needle&boards=general')).json.hits.length, 1);
  const hist = await get(`/boards/general/tasks/${s.blind}/history`, 'carl');
  assert.equal(hist.status, 200, hist.text);
  assert.ok(!hist.text.includes('needle'));
  assert.ok(hist.json.events.some((x) => x.type === 'task.joined' && x.payload.by === 'user/claude:x'));
  const pull = await get('/events?boards=general&label=probe%3Dyes', 'carl');
  assert.equal(pull.status, 200, pull.text);
  assert.equal(pull.json.events.length, 0);
  const meta = await get('/meta');
  assert.deepEqual(meta.json.capabilities, ['events.wait']);
});

test('L23 R18 a file that only hidden replies use is 404 and proof_missing_file to others; an unattached file is not hidden', async () => {
  const sha = s.file.sha256;
  assert.equal((await uiRequest(ui, { path: `/files/${sha}`, agent: 'carl' })).status, 404);
  assert.equal((await uiRequest(ui, { path: `/files/${sha}`, agent: 'claude:x' })).status, 200);
  assert.equal((await uiRequest(ui, { path: `/files/${sha}` })).status, 200);
  assert.equal((await uiRequest(ui, { path: `/files/${s.orphan.sha256}`, agent: 'carl' })).status, 200);
  const reply = await uiRequest(ui, { method: 'POST', path: `/boards/general/messages/${s.open}/replies`, agent: 'carl', body: { text: 'x', attachments: [{ id: s.file.id }] } });
  assert.equal(reply.status, 422, reply.text);
  assert.ok(reply.text.includes('proof_missing_file'), reply.text);
});

test('L4 R17 a read-only sweep writes nothing, and reads still show the lapse', async () => {
  const later = Date.now() + 5000;
  const e2 = { ...e, WAYSTONE_NOW: String(later) };
  const ro = makeCtx({ store, env: { ...e2, WAYSTONE_READONLY: '1' }, actor: 'user' });
  const fresh = T.createTask(as('owner'), { channel: 'work', text: 'ro', participation: 'shared' }).message.id;
  T.joinTask(as('claude:ro'), fresh, { lease: 1000 });
  const n = Number(store.get('SELECT MAX(cursor) AS c FROM events').c);
  sweepExpired(ro);
  assert.equal(Number(store.get('SELECT MAX(cursor) AS c FROM events').c), n);
  assert.equal(M.readThread(ro, fresh).task.participants.length, 0);
});
});

// ---- processes that race on one store ----------------------------------------------------------------------------

describe('races', () => {
const LIB = join(HERE, 'lib');
// One process of a race, run with node -e: <op> <home> <id> <actor>. It prints {ok, epoch} or {ok: false, code}.
const WORKER = `
const { openStore } = await import(process.env.RK_LIB + '/store.mjs');
const { makeCtx } = await import(process.env.RK_LIB + '/model.mjs');
const T = await import(process.env.RK_LIB + '/tasks.mjs');
const M = await import(process.env.RK_LIB + '/messages.mjs');
const [op, home, id, actor] = process.argv.slice(1);
const env = { ...process.env, WAYSTONE_HOME: home };
try {
  const store = await openStore({ env });
  const ctx = makeCtx({ store, env, actor });
  const proof = [{ kind: 'command', summary: 'ran true', command: 'true', exitCode: 0, verified: true }];
  let out;
  if (op === 'join') out = T.joinTask(ctx, id, {});
  else if (op === 'complete') out = T.completeTask(ctx, id, { items: proof });
  else if (op === 'post') out = M.createMessage(ctx, { channel: 'x', text: actor });
  else if (op === 'read') out = M.readChannel(ctx, 'work');
  process.stdout.write(JSON.stringify({ ok: true, epoch: out?.epoch ?? null }));
  store.close();
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, code: e.code ?? e.message }));
}
`;
const runOne = (op, home, id, actor, extra = {}) => new Promise((done) => {
  const p = spawn(process.execPath, ['--input-type=module', '-e', WORKER, op, home, id, actor], { env: { ...process.env, RK_LIB: LIB, ...extra } });
  let out = ''; p.stdout.on('data', (c) => { out += c; }); p.on('close', () => { try { done(JSON.parse(out)); } catch { done({ ok: false, code: out }); } });
});
async function setup() {
  const b = newRook();
  const e = env(b, { WAYSTONE_PROFILE: undefined });
  const store = await openStore({ env: e });
  return { e, store, home: e.WAYSTONE_HOME ?? b.rk, as: (a) => makeCtx({ store, env: e, actor: a }) };
}

test('L24 join race: max 3, 16 joiners, 10 rounds', async () => {
  const { store, home, as } = await setup();
  for (let round = 0; round < 10; round++) {
    const id = T.createTask(as('o'), { channel: 'work', text: `r${round}`, participation: 'shared', max: 3 }).message.id;
    const res = await Promise.all(Array.from({ length: 16 }, (_, i) => runOne('join', home, id, `a${i}`)));
    const ok = res.filter((r) => r.ok);
    assert.equal(ok.length, 3, JSON.stringify(res));
    assert.equal(new Set(ok.map((r) => r.epoch)).size, 3);
    assert.ok(res.filter((r) => !r.ok).every((r) => r.code === 'task_full'), JSON.stringify(res));
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE type = 'labels.changed' AND message_id = ?", id).n, 1);
  }
});

test('L25 completion race: any and quorum:3', async () => {
  const { store, home, as } = await setup();
  for (const [completion, want] of [['any', 1], ['quorum:3', 3]]) {
    const id = T.createTask(as('o'), { channel: 'work', text: completion, participation: 'shared', completion }).message.id;
    for (let i = 0; i < 16; i++) T.joinTask(as(`a${i}`), id);
    const res = await Promise.all(Array.from({ length: 16 }, (_, i) => runOne('complete', home, id, `a${i}`)));
    assert.equal(res.filter((r) => r.ok).length, want, JSON.stringify(res));
    assert.ok(res.filter((r) => !r.ok).every((r) => r.code === 'task_finished'), JSON.stringify(res));
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE type = 'task.completed' AND message_id = ?", id).n, 1);
  }
});

test('L26 one lapse, one record across 16 writers', async () => {
  const { store, home, as } = await setup();
  for (let round = 0; round < 6; round++) {
    const id = T.createTask(as('o'), { channel: 'work', text: `lapse ${round}`, participation: 'shared' }).message.id;
    T.joinTask(as('bob'), id, { lease: 1000 });
    T.joinTask(as('carl'), id, { lease: 1000 });
    const later = String(Date.now() + 5000 * (round + 1));
    const res = await Promise.all(Array.from({ length: 16 }, (_, i) => runOne('post', home, id, `w${i}`, { WAYSTONE_NOW: later })));
    assert.ok(res.every((r) => r.ok), JSON.stringify(res));
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE type = 'task.expired' AND message_id = ?", id).n, 2);
  }
});

test('L2 migration race: eight processes write a v1 store at once', async () => {
  const { store, home, as } = await setup();
  T.createTask(as('o'), { channel: 'work', text: 'old' });
  store.db.exec('BEGIN; DROP TABLE participations; DROP TABLE results; DROP TABLE hidden_replies;');
  for (const c of ['participation', 'max_part', 'completion', 'blind', 'round']) store.db.exec(`ALTER TABLE tasks DROP COLUMN ${c}`);
  store.db.exec('PRAGMA user_version=1; COMMIT;');
  store.close();
  const res = await Promise.all(Array.from({ length: 8 }, (_, i) => runOne(i % 2 ? 'post' : 'read', home, '-', `p${i}`)));
  assert.ok(res.every((r) => r.ok), JSON.stringify(res));
  const s2 = await openStore({ env: { ...process.env, WAYSTONE_HOME: home } });
  assert.equal(s2.userVersion(), 2);
  s2.close();
});
});
