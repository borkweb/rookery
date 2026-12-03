// test_shared_pull.mjs — wave 4: shared tasks in the pulled copy (C13, C14, ruling 17). A read shows participants and
// results as the server sent them, hidden entries included; no output carries a token; a stub message.posted is skipped;
// the four new task event types re-read their root; task.stopped drops the claims row of its epoch.
import assert from 'node:assert/strict';
import test from 'node:test';
import { rkAsync, tokenEnv } from './testkit.mjs';
import { ALICE } from './testkit.mjs';
import { box, boardOf, cli, copyIds, copyRows, qid, WEB } from './test_pull_kit.mjs';
import { claimRows, serveShared, sharedView } from './test_shared_kit.mjs';
import { taskView } from './fakeserver.mjs';

const PLANTED = 'feedfacefeedfacefeedfacefeedface';

// A box whose fake serves shared tasks, with one shared task root on the board.
async function sharedPullBox() {
  const x = await box();
  serveShared(x.f);
  const root = x.f.post(WEB, { text: 'a shared task', channel: 'q' });
  const until = new Date(Date.now() + 1_800_000).toISOString();
  const view = sharedView({ blind: true }, {
    participants: [{ by: 'dave', epoch: 7, until, token: PLANTED }],
    results: [{ by: 'bob', epoch: 3, at: new Date().toISOString(), hidden: true }, { by: 'carol', epoch: 4, at: new Date().toISOString(), outcome: 'failed', result: null, reason: 'no' }],
  });
  x.f.setTask(WEB, root.id, view);
  return { ...x, root, view };
}

const taskOfCopy = (b, id) => JSON.parse(copyRows(b, 'SELECT json FROM tasks WHERE board = ? AND id = ?', [WEB, id])?.[0]?.json ?? 'null');
const human = (b, args, cwd) => rkAsync(b, args, tokenEnv(ALICE), { cwd });

test('W4 C13 read shows participants and results as sent, hidden entries included, and no output carries a token', async () => {
  const { b, f, r, root, view } = await sharedPullBox();
  try {
    const j = await cli(b, ['tasks', 'join', qid(root.id)], {}, r);
    assert.equal(j.result?.state, 'sent', j.err);
    const s = await cli(b, ['sync'], {}, r);
    assert.equal(s.code, 0, s.err);
    const rd = await cli(b, ['read', qid(root.id)], {}, r);
    assert.equal(rd.code, 0, rd.err);
    const task = rd.result?.task;
    assert.deepEqual(task?.participants, [{ by: 'dave', epoch: 7, until: view.participants[0].until }], 'the participant without its token');
    assert.deepEqual(task?.results, view.results, 'the results as sent, the hidden one included');
    assert.deepEqual([task.participation, task.blind, task.claim], ['shared', true, null]);
    assert.ok(!JSON.stringify(taskOfCopy(b, root.id)).includes(PLANTED), 'the copy keeps no token');
    const tokens = [PLANTED, ...f.tokens];
    assert.equal(f.tokens.length, 1);
    const outputs = [
      ['read --json', rd], ['sync --json', s],
      ['brief --json', await cli(b, ['brief'], {}, r)], ['outbox --json', await cli(b, ['outbox'], {}, r)],
      ['read', await human(b, ['read', qid(root.id)], r)], ['brief', await human(b, ['brief'], r)],
      ['outbox', await human(b, ['outbox'], r)], ['sync', await human(b, ['sync'], r)],
    ];
    for (const [what, o] of outputs) for (const t of tokens) assert.ok(!`${o.out}${o.err}`.includes(t), `${what} prints a token`);
  } finally { await f.close(); }
});

test('W4 C14 a stub message.posted is skipped without an error or a dirty mark', async () => {
  const { b, f, r } = await sharedPullBox();
  try {
    assert.equal((await cli(b, ['sync'], {}, r)).code, 0);
    const sid = 'msg_0000000000ee';
    const e = f.emit(WEB, 'message.posted', { payload: {} });
    e.stub = { ref: qid(sid), board: WEB, id: sid, status: 'message', stub: true };
    const reads = f.threadReads(WEB).length;
    const s = await cli(b, ['sync'], {}, r);
    assert.equal(s.code, 0, s.err);
    assert.equal(boardOf(s)?.status, 'ok', s.out);
    assert.ok(!copyIds(b).includes(sid), 'the stub is not in the copy');
    assert.deepEqual(copyRows(b, 'SELECT root FROM dirty WHERE board = ?', [WEB]), [], 'no dirty mark');
    assert.equal(f.threadReads(WEB).length, reads, 'no thread read for the stub');
  } finally { await f.close(); }
});

test('W4 C14 task.joined, task.left, task.result and task.stopped re-read the root; task.stopped drops the claims row of its epoch', async () => {
  const { b, f, r, root } = await sharedPullBox();
  try {
    const j = await cli(b, ['tasks', 'join', qid(root.id)], {}, r);
    assert.equal(j.result?.state, 'sent', j.err);
    assert.equal(claimRows(b, root.id).length, 1, 'the join keeps a claims row');
    const epoch = j.result.epoch;
    assert.equal((await cli(b, ['sync'], {}, r)).code, 0);
    const tasks = f.model.boards.get(WEB).tasks;
    const until = new Date(Date.now() + 1_800_000).toISOString();
    const steps = [
      ['task.joined', { by: 'erin', epoch: 8, until, leaseMs: 1_800_000 }, [{ by: 'erin', epoch: 8, until }]],
      ['task.left', { by: 'erin', epoch: 8 }, []],
      ['task.result', { by: 'frank', epoch: 9 }, [{ by: 'gwen', epoch: 10, until }]],
      ['task.stopped', { by: 'alice', epoch }, []],
    ];
    for (const [type, payload, participants] of steps) {
      tasks.set(root.id, sharedView({ blind: true }, { participants }));
      const reads = f.threadReads(WEB).filter((e) => e.path.split('?')[0].endsWith(root.id)).length;
      f.emit(WEB, type, { id: root.id, payload });
      const s = await cli(b, ['sync'], {}, r);
      assert.equal(s.code, 0, `${type}: ${s.err}`);
      assert.equal(f.threadReads(WEB).filter((e) => e.path.split('?')[0].endsWith(root.id)).length, reads + 1, `${type} re-reads the root`);
      assert.deepEqual(taskOfCopy(b, root.id)?.participants, participants, `${type}: the copy's participants`);
    }
    assert.deepEqual(claimRows(b, root.id), [], 'task.stopped dropped the row of its epoch');
  } finally { await f.close(); }
});

test('W4 C14 task.stopped of another epoch keeps the claims row', async () => {
  const { b, f, r, root } = await sharedPullBox();
  try {
    const j = await cli(b, ['tasks', 'join', qid(root.id)], {}, r);
    assert.equal(j.result?.state, 'sent', j.err);
    assert.equal((await cli(b, ['sync'], {}, r)).code, 0);
    f.emit(WEB, 'task.stopped', { id: root.id, payload: { by: 'dave', epoch: j.result.epoch + 5 } });
    assert.equal((await cli(b, ['sync'], {}, r)).code, 0);
    assert.deepEqual(claimRows(b, root.id).map((x) => x.epoch), [j.result.epoch], 'another participation stopped: the row stays');
  } finally { await f.close(); }
});

test('W4 C13 the copy and read of a claimed task never hold its claim token', async () => {
  const { b, f, r } = await box();
  try {
    const planted = 'deadbeefdeadbeefdeadbeefdeadbeef';
    const root = f.post(WEB, { text: 'a claimed single task', channel: 'q' });
    const until = new Date(Date.now() + 1_800_000).toISOString();
    f.setTask(WEB, root.id, taskView('claimed', { claim: { by: 'dave', epoch: 3, until, token: planted } }));
    const s = await cli(b, ['sync'], {}, r);
    assert.equal(s.code, 0, s.err);
    assert.ok(taskOfCopy(b, root.id), 'the task is in the copy');
    assert.ok(!JSON.stringify(taskOfCopy(b, root.id)).includes(planted), 'the copy keeps no claim token');
    const rd = await cli(b, ['read', qid(root.id)], {}, r);
    assert.equal(rd.code, 0, rd.err);
    assert.deepEqual(rd.result?.task?.claim, { by: 'dave', epoch: 3, until }, 'the claim without its token');
    for (const [what, o] of [['read --json', rd], ['read', await human(b, ['read', qid(root.id)], r)], ['sync --json', s]]) {
      assert.ok(!`${o.out}${o.err}`.includes(planted), `${what} prints the claim token`);
    }
  } finally { await f.close(); }
});
