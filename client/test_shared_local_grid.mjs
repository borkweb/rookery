// test_shared_local_grid.mjs — wave 5 Part C through the CLI: the operations table of a shared task on a local board
// (L19, R-SHARE-13), each of its 13 local operations from each of its 6 states, and the event a `watch` exec child
// reads for a blind task (L40, R-LOCAL-C4, R-SHARE-15). The engine's own tests are lane S's (test_shared_local.mjs).
import assert from 'node:assert';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { newRook, NODE, rk, rkAsync } from './testkit.mjs';

const URL = ['--url', 'https://proof.example.test/1'];
const as = (p) => ({ WAYSTONE_PROFILE: p });
const OWNER = as('tester');
const NO_CREDS = ['--epoch', '1', '--token', '0'.repeat(32)];

async function ok(b, args, env, what) {
  const r = await rkAsync(b, [...args, '--json'], env);
  assert.strictEqual(r.code, 0, `${what}: ${args.join(' ')}: ${r.err}`);
  return JSON.parse(r.out);
}

// A shared task with max 2 and completion owner in `state`. bob is the holder whose credentials the holder ops use;
// in waiting nobody can join, so they carry credentials of no participation.
async function mk(b, state, n) {
  const shared = ['--shared', '--max', '2', '--completion', 'owner'];
  if (state === 'waiting') {
    const need = (await ok(b, ['tasks', 'create', 'q/g', `need ${n}`], OWNER, 'need')).message.id;
    const id = (await ok(b, ['tasks', 'create', 'q/g', `t${n}`, ...shared, '--needs', need], OWNER, 'create')).message.id;
    return { id, creds: NO_CREDS };
  }
  const id = (await ok(b, ['tasks', 'create', 'q/g', `t${n}`, ...shared], OWNER, 'create')).message.id;
  const j = await ok(b, ['tasks', 'join', id], as('bob'), 'bob joins');
  const creds = ['--epoch', String(j.epoch), '--token', j.token];
  if (state === 'claimed') await ok(b, ['tasks', 'join', id], as('carol'), 'carol joins');
  if (state === 'completed') {
    await ok(b, ['tasks', 'complete', id, 'done', ...URL, ...creds], as('bob'), 'bob completes');
    await ok(b, ['tasks', 'finish', id, '--outcome', 'completed'], OWNER, 'finish completed');
  }
  if (state === 'failed') await ok(b, ['tasks', 'finish', id, '--outcome', 'failed', '--reason', 'why'], OWNER, 'finish failed');
  if (state === 'canceled') await ok(b, ['tasks', 'cancel', id, 'why'], OWNER, 'cancel');
  return { id, creds };
}

const OPS = {
  join: (id) => [['tasks', 'join', id], as('dave')],
  claim: (id) => [['tasks', 'claim', id], as('dave')],
  renew: (id, c) => [['tasks', 'renew', id, ...c], as('bob')],
  release: (id, c) => [['tasks', 'release', id, ...c], as('bob')],
  complete: (id, c) => [['tasks', 'complete', id, 'a result', ...URL, ...c], as('bob')],
  fail: (id, c) => [['tasks', 'fail', id, 'no luck', ...c], as('bob')],
  block: (id, c) => [['tasks', 'block', id, 'stuck', ...c], as('bob')],
  unblock: (id) => [['tasks', 'unblock', id], OWNER],
  reopen: (id) => [['tasks', 'reopen', id], OWNER],
  cancel: (id) => [['tasks', 'cancel', id, 'why'], OWNER],
  assign: (id) => [['tasks', 'assign', id, 'someone'], OWNER],
  needs: (id) => [['tasks', 'needs', id, '--none'], OWNER],
  finish: (id) => [['tasks', 'finish', id, '--outcome', 'failed', '--reason', 'why'], OWNER],
};
const STATES = ['waiting', 'ready', 'claimed', 'completed', 'failed', 'canceled'];
// R-SHARE-13 for these setups: ready has one participant (bob) of max 2, claimed two. '->x' is the resulting state.
const F = 'task_finished';
const GRID = {
  join: ['task_waiting', '->claimed', 'task_full', F, F, F],
  claim: ['task_waiting', '->claimed', 'task_claimed', F, F, F],
  renew: ['claim_lost', '->ready', '->claimed', F, F, F],
  release: ['claim_lost', '->ready', '->ready', F, F, F],
  complete: ['claim_lost', '->ready', '->ready', F, F, F],
  fail: ['claim_lost', '->ready', '->ready', F, F, F],
  block: ['claim_lost', 'task_state', 'task_state', F, F, F],
  unblock: ['task_state', 'task_state', 'task_state', F, F, F],
  reopen: ['task_state', 'task_state', 'task_state', F, '->ready', F],
  cancel: ['->canceled', '->canceled', '->canceled', F, '->canceled', F],
  assign: ['->waiting', '->ready', '->claimed', F, F, F],
  needs: ['->ready', 'task_state', 'task_state', F, F, F],
  finish: ['->failed', '->failed', '->failed', F, F, F],
};

test('L19 R-SHARE-13 the 78 cells of the local shared-task table over the CLI: each operation from each state', async () => {
  const b = newRook();
  rk(b, ['post', 'c', 'the store exists']);
  const got = {};
  let n = 0;
  for (const state of STATES) {
    await Promise.all(Object.entries(OPS).map(async ([op, fn]) => {
      const t = await mk(b, state, n++);
      const [args, env] = fn(t.id, t.creds);
      const r = await rkAsync(b, [...args, '--json'], env);
      let out;
      if (r.code === 0) out = `->${JSON.parse(r.out).task.state}`;
      else { try { out = JSON.parse(r.err.trim().split('\n').pop()).reason; } catch { out = r.err; } }
      got[`${op} from ${state}`] = out;
    }));
  }
  const want = {};
  for (const [op, row] of Object.entries(GRID)) STATES.forEach((state, i) => { want[`${op} from ${state}`] = row[i]; });
  assert.deepStrictEqual(got, want);
});

test('L19 R-SHARE-13 a reopen starts a new round and keeps the replies; needs is task_state only with an active participation; assign ends none', async () => {
  const b = newRook();
  const view = async (id) => (await ok(b, ['read', id], OWNER, 'read'));
  const id = (await ok(b, ['tasks', 'create', 'q/g', 'a round', '--shared', '--max', '2', '--completion', 'owner'], OWNER, 'create')).message.id;
  const need = (await ok(b, ['tasks', 'create', 'q/g', 'a need'], OWNER, 'need')).message.id;
  assert.strictEqual((await ok(b, ['tasks', 'needs', id, need], OWNER, 'needs with no participation')).task.state, 'waiting');
  await ok(b, ['tasks', 'needs', id, '--none'], OWNER, 'needs none');
  for (const p of ['bob', 'carol']) await ok(b, ['tasks', 'join', id], as(p), `${p} joins`);
  const assigned = await ok(b, ['tasks', 'assign', id, 'someone'], OWNER, 'assign');
  assert.deepStrictEqual(assigned.task.participants.map((x) => x.by).sort(), ['bob', 'carol'], 'assign ends no participation');
  await ok(b, ['tasks', 'complete', id, 'bob did it', ...URL], as('bob'), 'bob completes');
  await ok(b, ['tasks', 'fail', id, 'carol could not'], as('carol'), 'carol fails');
  const replies = (await view(id)).replies.map((m) => m.id);
  assert.strictEqual(replies.length, 1, 'one result reply');
  await ok(b, ['tasks', 'finish', id, '--outcome', 'failed', '--reason', 'not enough'], OWNER, 'finish failed');
  const reopened = await ok(b, ['tasks', 'reopen', id], OWNER, 'reopen');
  assert.deepStrictEqual([reopened.task.state, reopened.task.participants, reopened.task.results], ['ready', [], []], 'a new round');
  const after = await view(id);
  assert.deepStrictEqual([after.task.participants, after.task.results, after.replies.map((m) => m.id)], [[], [], replies], 'the replies stay in the thread');
  // A new round takes joins again from everyone, the earlier participants included.
  assert.strictEqual((await ok(b, ['tasks', 'join', id], as('someone'), 'a join in the new round')).epoch > 2, true);
});

// L40: a watcher is its own profile, watcher:<id>, so for a blind task it is neither the owner nor an author.
test('L40 R-LOCAL-C4 R-SHARE-15 a watch exec child reads a blind task.result as by and epoch, and the reply event as a stub', async () => {
  const b = newRook();
  const dump = join(b.root, 'exec-dump');
  const script = join(b.root, 'exec.js');
  mkdirSync(dump);
  writeFileSync(script, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(dump)} + '/' + process.env.WAYSTONE_EVENT_CURSOR, fs.readFileSync(0, 'utf8'));`);
  mkdirSync(b.rk, { recursive: true, mode: 0o700 });
  const file = join(b.rk, 'watchers.json');
  writeFileSync(file, JSON.stringify({ watchers: [{ id: 'results', tail: 'q/', types: ['task.result', 'message.posted'], action: { type: 'exec', argv: [NODE, script] } }] }), { mode: 0o600 });
  chmodSync(file, 0o600);
  const tasks = {};
  for (const kind of ['blind', 'open']) {
    const id = (await ok(b, ['tasks', 'create', 'q/w', `a ${kind} task`, '--shared', '--completion', 'owner', ...(kind === 'blind' ? ['--blind'] : [])], OWNER, 'create')).message.id;
    await ok(b, ['tasks', 'join', id], as('bob'), 'bob joins');
    await ok(b, ['tasks', 'complete', id, `bob's ${kind} result`, ...URL], as('bob'), 'bob completes');
    const reply = (await ok(b, ['read', id], OWNER, 'the owner reads')).replies[0].id;
    tasks[kind] = { id, reply };
  }
  const r = rk(b, ['watch', '--once', '--from-start', '--json'], { WAYSTONE_WATCH_BACKOFF_MS: '0,0,0' });
  assert.strictEqual(r.code, 0, r.err);
  const events = readdirSync(dump).map((f) => JSON.parse(readFileSync(join(dump, f), 'utf8')));
  const resultOf = (kind) => events.find((e) => e.type === 'task.result' && (e.message?.id ?? e.stub?.id ?? e.re) === tasks[kind].id);
  const postedOf = (kind) => events.find((e) => e.type === 'message.posted' && (e.message?.id ?? e.stub?.id) === tasks[kind].reply);
  assert.ok(resultOf('blind') && resultOf('open'), `the child got both task.result events: ${events.map((e) => e.type)}`);
  assert.deepStrictEqual(Object.keys(resultOf('blind').payload).sort(), ['by', 'epoch'], 'a blind task.result is by and epoch');
  assert.deepStrictEqual([resultOf('open').payload.outcome, resultOf('open').payload.result], ['completed', tasks.open.reply], 'the control: an open task.result names its outcome and reply');
  // R2: the watcher never gets the hidden reply. Its event is a stub, which a tail filter cannot match (a stub has no
  // channel), so the child gets the stub or nothing.
  const hidden = postedOf('blind');
  if (hidden) assert.deepStrictEqual(['message' in hidden, hidden.stub?.status, hidden.payload], [false, 'message', {}], 'the hidden reply event is a stub (R2)');
  assert.ok(!JSON.stringify(events).includes("bob's blind result"), 'no event the child reads holds the hidden reply text');
  assert.strictEqual(postedOf('open')?.message?.id, tasks.open.reply, 'the open reply event carries its message');
});
