// test_shared_tasks.mjs — wave 4: the client's shared tasks against the fake server (C1 to C11, C16). tasks create
// --shared and its fields, tasks join and tasks finish, the claims row a join keeps, the R-VER-C8 hold for a server
// without shared-tasks, the refusal on a local board, and the local MCP server's checks. What was sent is read from the
// fake server's log.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { briefJson, call, INIT, mcpSession, mkRepo, newRook, outboxOps, rk, rkAsync, serverOf, syncAsync, tokenEnv, toolJson, writeAsync } from './testkit.mjs';
import { BASE_CAPS } from './test_pull_kit.mjs';
import { errorBody } from './fakeserver.mjs';
import { claimRows, sentOps, sharedBox, T, TID } from './test_shared_kit.mjs';

const isMeta = (e) => e.method === 'GET' && e.path.split('?')[0] === '/meta';
const bodyOf = (f, name) => sentOps(f).filter((o) => o.op === name).map((o) => o.body);
const SMILE = '\u{1F600}';

// A usage error of the CLI: exit 2, reason usage, the message given.
function usageOf(w, message, what) {
  let e = null;
  try { e = JSON.parse(w.err.trim().split('\n').pop()); } catch { /* none */ }
  assert.equal(w.code, 2, `${what}: exit ${w.code}: ${w.out} ${w.err}`);
  if (message === undefined) assert.equal(e?.reason, 'usage', `${what}: ${w.err}`);
  else assert.deepEqual([e?.reason, e?.message], ['usage', message], `${what}: ${w.err}`);
  return e;
}

test('W4 C1 C4 tasks create --shared sends participation and only the shared fields given; --claim joins', async () => {
  const { b, f, r } = await sharedBox();
  try {
    const plain = await writeAsync(b, ['tasks', 'create', 'q', 'shared, no fields', '--shared'], {}, r);
    assert.equal(plain.result?.state, 'sent', plain.err);
    const all = await writeAsync(b, ['tasks', 'create', 'q', 'every field', '--shared', '--max', '3', '--completion', 'quorum:2', '--blind'], {}, r);
    assert.equal(all.result?.state, 'sent', all.err);
    const single = await writeAsync(b, ['tasks', 'create', 'q', 'a single task'], {}, r);
    assert.equal(single.result?.state, 'sent', single.err);
    const [p, a, s] = bodyOf(f, 'task.create');
    assert.equal(p.participation, 'shared');
    for (const k of ['max', 'completion', 'blind']) assert.ok(!(k in p), `no ${k} when it was not given: ${JSON.stringify(p)}`);
    assert.deepEqual([a.participation, a.max, a.completion, a.blind], ['shared', 3, 'quorum:2', true], JSON.stringify(a));
    for (const k of ['participation', 'max', 'completion', 'blind']) assert.ok(!(k in s), `a single create has no ${k}`);
    for (const [max, completion] of [['1', 'any'], ['100', 'all'], ['7', 'owner'], ['2', 'quorum:100'], ['2', 'quorum:1']]) {
      const w = await writeAsync(b, ['tasks', 'create', 'q', `max ${max}`, '--shared', '--max', max, '--completion', completion], {}, r);
      assert.equal(w.result?.state, 'sent', `--max ${max} --completion ${completion}: ${w.err}`);
      assert.deepEqual(bodyOf(f, 'task.create').at(-1).max, Number(max));
    }
    f.clear();
    const claimed = await writeAsync(b, ['tasks', 'create', 'q', 'joined at once', '--shared', '--claim', '--lease', '10m', '--idempotency-key', 'k-shared-1'], {}, r);
    assert.equal(claimed.result?.state, 'sent', claimed.err);
    const ops = sentOps(f);
    assert.deepEqual(ops.map((o) => o.op), ['task.create', 'task.join'], 'a shared create with --claim joins; it never claims');
    assert.equal(ops[1].target.split(':').pop(), ops[0].body.id, 'the join names the new task');
    assert.deepEqual(ops[1].body, { leaseMs: 600_000 }, 'the join carries only its lease');
    assert.deepEqual([ops[0].idempotencyKey, ops[1].idempotencyKey], ['k-shared-1', 'k-shared-1:join']);
    f.clear();
    await writeAsync(b, ['tasks', 'create', 'q', 'joined, no lease', '--shared', '--claim'], {}, r);
    assert.deepEqual(sentOps(f).map((o) => [o.op, o.body.leaseMs]), [['task.create', undefined], ['task.join', undefined]]);
  } finally { await f.close(); }
});

test('W4 C1 a bad shared field, or one without --shared, is usage: exit 2, nothing queued or sent', async () => {
  const { b, f, r } = await sharedBox();
  try {
    const cases = [
      [['--max', '3'], '--max needs --shared'],
      [['--blind'], '--blind needs --shared'],
      [['--max', '3', '--completion', 'all', '--blind'], '--max, --completion and --blind need --shared'],
      [['--blind', '--completion', 'any'], '--completion and --blind need --shared'],
      ...['0', '101', '1.5', '01', '-1', 'x', '1e2'].map((v) => [['--shared', '--max', v], '--max takes an integer from 1 to 100']),
      ...['quorum:0', 'quorum:101', 'quorum:01', 'quorum:2x', 'quorum:', 'some', 'ALL', 'all\n', 'quorum:１'].map((v) => [['--shared', '--completion', v], '--completion takes any, all, owner or quorum:<n> with n from 1 to 100']),
    ];
    for (const [flags, message] of cases) {
      const w = await writeAsync(b, ['tasks', 'create', 'q', 'refused', ...flags], {}, r);
      usageOf(w, message, flags.join(' '));
    }
    assert.deepEqual(outboxOps(b, {}, r), [], 'nothing queued');
    assert.deepEqual(f.log.filter((e) => !isMeta(e)), [], 'nothing sent');
  } finally { await f.close(); }
});

test('W4 C2 C4 tasks join and tasks finish: their help, their bodies, and the finish argument errors', async () => {
  const { b, f, r } = await sharedBox();
  try {
    const jh = rk(b, ['tasks', 'join', '--help'], tokenEnv(), { cwd: r });
    assert.equal(jh.code, 0, jh.err);
    assert.match(jh.out, /^usage: waystone tasks join <id> \[--lease d\]/);
    const fh = rk(b, ['tasks', 'finish', '--help'], tokenEnv(), { cwd: r });
    assert.equal(fh.code, 0, fh.err);
    assert.match(fh.out, /--outcome completed\|failed/);

    const j = await writeAsync(b, ['tasks', 'join', T], {}, r);
    assert.equal(j.result?.state, 'sent', j.err);
    for (const k of ['ref', 'where', 'state', 'op', 'message', 'task', 'epoch', 'token', 'until', 'cursor']) assert.ok(k in j.result, `the join result has ${k}: ${j.out}`);
    await writeAsync(b, ['tasks', 'join', T, '--lease', '2h'], {}, r);
    assert.deepEqual(bodyOf(f, 'task.join'), [{}, { leaseMs: 7_200_000 }], 'a join carries only its lease, never an epoch or a token');

    const file = join(b.root, 'reason.txt');
    writeFileSync(file, 'from a file');
    for (const [args, body, input] of [
      [['--outcome', 'completed'], { outcome: 'completed' }],
      [['--outcome', 'completed', '--reason', 'ignored'], { outcome: 'completed' }],
      [['--outcome', 'failed', '--reason', 'no'], { outcome: 'failed', reason: 'no' }],
      [['--outcome', 'failed', '--reason-file', file], { outcome: 'failed', reason: 'from a file' }],
      [['--outcome', 'failed', '--reason-file', '-'], { outcome: 'failed', reason: 'from stdin' }, 'from stdin'],
      [['--outcome', 'failed', '--reason', SMILE.repeat(1000)], { outcome: 'failed', reason: SMILE.repeat(1000) }],
    ]) {
      f.clear();
      const w = await writeAsync(b, ['tasks', 'finish', T, ...args], {}, r, input);
      assert.equal(w.result?.state, 'sent', `${args.join(' ')}: ${w.err}`);
      assert.deepEqual(bodyOf(f, 'task.finish'), [body], `${args.join(' ')}: the body is exactly the outcome, and the reason given with failed`);
    }
    f.clear();
    const errors = [
      [[], 'tasks finish needs --outcome completed or failed'],
      [['--outcome', 'done'], '--outcome takes completed or failed'],
      [['--outcome', 'failed'], '--outcome failed needs --reason'],
      [['--outcome', 'failed', '--reason', SMILE.repeat(1001)], 'a finish reason is at most 1000 characters'],
    ];
    const before = outboxOps(b, {}, r).length;
    for (const [args, message] of errors) usageOf(await writeAsync(b, ['tasks', 'finish', T, ...args], {}, r), message, args.join(' ') || 'no --outcome');
    assert.equal(outboxOps(b, {}, r).length, before, 'nothing queued');
    assert.deepEqual(sentOps(f), [], 'nothing sent');
  } finally { await f.close(); }
});

test('W4 C5 a join keeps its epoch and token for the holder ops; a rejoin replaces them; a finish drops them', async () => {
  const { b, f, r } = await sharedBox();
  try {
    const first = await writeAsync(b, ['tasks', 'join', T], {}, r);
    assert.equal(first.result?.state, 'sent', first.err);
    assert.deepEqual(claimRows(b, TID).map((x) => [x.epoch, x.token]), [[1, f.tokens[0]]], 'the claims row of the join');
    await writeAsync(b, ['tasks', 'renew', T], {}, r);
    const renew = bodyOf(f, 'task.renew').at(-1);
    assert.deepEqual([renew.epoch, renew.token], [1, f.tokens[0]], 'the renew sends the join\'s epoch and token');
    const again = await writeAsync(b, ['tasks', 'join', T], {}, r);
    assert.equal(again.result?.state, 'sent', again.err);
    assert.deepEqual(claimRows(b, TID).map((x) => [x.epoch, x.token]), [[2, f.tokens[1]]], 'a rejoin replaces the row');
    for (const [verb, extra, op] of [['release', [], 'task.release'], ['join', [], null], ['fail', ['broke'], 'task.fail'], ['join', [], null], ['complete', ['done', '--url', 'https://proof.example.test/1'], 'task.complete']]) {
      const w = await writeAsync(b, ['tasks', verb, T, ...extra], {}, r);
      assert.equal(w.result?.state, 'sent', `${verb}: ${w.err}`);
      if (!op) continue;
      const body = bodyOf(f, op).at(-1);
      const token = f.tokens.at(-1);
      assert.deepEqual([body.epoch, body.token], [f.tokens.length, token], `${verb} sends the latest join's credentials`);
      assert.deepEqual(claimRows(b, TID), [], `${verb} ends the participation, so its row goes`);
    }
    await writeAsync(b, ['tasks', 'join', T], {}, r);
    assert.equal(claimRows(b, TID).length, 1);
    const fin = await writeAsync(b, ['tasks', 'finish', T, '--outcome', 'completed'], {}, r);
    assert.equal(fin.result?.state, 'sent', fin.err);
    assert.deepEqual(claimRows(b, TID), [], 'a finish drops the row (ruling 17)');
    const finish = bodyOf(f, 'task.finish').at(-1);
    assert.ok(!('epoch' in finish) && !('token' in finish), 'finish is not a holder op: no credentials');
    await writeAsync(b, ['tasks', 'renew', T], {}, r);
    assert.ok(!f.tokens.includes(bodyOf(f, 'task.renew').at(-1).token), 'a renew after the finish sends no stale token');
  } finally { await f.close(); }
});

test('R-VER-C8 tasks create --shared to a 0.2.0 server stays queued with a brief warning that names shared-tasks, and no request carries participation, /join or /finish', async () => {
  const { b, f, r } = await sharedBox({ shared: false });
  try {
    const plain = await writeAsync(b, ['tasks', 'create', 'q', 'shared on an old server', '--shared'], {}, r);
    assert.deepEqual([plain.code, plain.result?.state, plain.result?.reason], [0, 'queued', 'capability_missing:shared-tasks'], plain.err);
    const claimed = await writeAsync(b, ['tasks', 'create', 'q', 'and joined', '--shared', '--max', '2', '--claim'], {}, r);
    assert.deepEqual([claimed.code, claimed.result?.state], [0, 'queued'], claimed.err);
    const join = await writeAsync(b, ['tasks', 'join', T], {}, r);
    assert.deepEqual([join.result?.state, join.result?.reason], ['queued', 'capability_missing:shared-tasks'], join.err);
    const renew = await writeAsync(b, ['tasks', 'renew', T], {}, r);
    assert.deepEqual([renew.result?.state, renew.result?.reason], ['queued', 'dependency'], `a holder op after an unsent join waits for it: ${renew.err}`);
    const finish = await writeAsync(b, ['tasks', 'finish', T, '--outcome', 'failed', '--reason', 'no'], {}, r);
    assert.deepEqual([finish.result?.state, finish.result?.reason], ['queued', 'capability_missing:shared-tasks'], finish.err);
    const single = await writeAsync(b, ['tasks', 'create', 'q', 'a single task is sent'], {}, r);
    assert.equal(single.result?.state, 'sent', single.err);
    const s = await syncAsync(b, ['--now'], {}, r);
    assert.equal(s.code, 0, s.err);

    const ops = outboxOps(b, {}, r);
    const held = ops.filter((o) => o.reason === 'capability_missing:shared-tasks').map((o) => o.op);
    assert.deepEqual(held.sort(), ['task.create', 'task.create', 'task.finish', 'task.join'], JSON.stringify(ops));
    assert.ok(ops.some((o) => o.op === 'task.join' && o.reason === 'dependency'), `the join of the held create waits for it: ${JSON.stringify(ops)}`);
    const warnings = briefJson(b, {}, r).warnings ?? [];
    assert.ok(warnings.includes('example: 4 ops wait for the capability shared-tasks, which the server does not list'), JSON.stringify(warnings));
    const text = rk(b, ['brief'], tokenEnv(), { cwd: r });
    assert.match(text.out, /example: 4 ops wait for the capability shared-tasks, which the server does not list/);
    for (const e of f.log) {
      const raw = JSON.stringify(e.body ?? '');
      for (const k of ['participation', 'completion', '"blind"', '"max"']) assert.ok(!raw.includes(k), `${e.method} ${e.path} carries ${k}`);
      assert.ok(!/\/(join|finish)$/.test(e.path.split('?')[0]), `a request to ${e.path}`);
    }
    assert.ok(!sentOps(f).some((o) => ['task.join', 'task.finish'].includes(o.op)), 'no join or finish op in a batch');
    assert.deepEqual(sentOps(f).filter((o) => o.op === 'task.create').map((o) => o.body.text), ['a single task is sent']);
  } finally { await f.close(); }
});

test('R-VER-C8 a held op waits one op: the warning says op waits', async () => {
  const { b, f, r } = await sharedBox({ shared: false });
  try {
    await writeAsync(b, ['tasks', 'join', T], {}, r);
    assert.ok((briefJson(b, {}, r).warnings ?? []).includes('example: 1 op waits for the capability shared-tasks, which the server does not list'));
  } finally { await f.close(); }
});

test('W4 C9 once meta lists shared-tasks, the held ops are sent at the next meta check with their original keys', async () => {
  const { b, f, r } = await sharedBox({ shared: false });
  try {
    await writeAsync(b, ['tasks', 'create', 'q', 'held, then sent', '--shared', '--claim'], {}, r);
    await writeAsync(b, ['tasks', 'join', T], {}, r);
    const keys = Object.fromEntries(outboxOps(b, {}, r).map((o) => [o.op, o.key]));
    assert.deepEqual(Object.keys(keys).sort(), ['task.create', 'task.join'].sort());
    const held = outboxOps(b, {}, r).map((o) => o.key).sort();
    f.meta.capabilities = BASE_CAPS;
    f.meta.contract = { minimum: '0.2.0', current: '0.4.0' };
    let s = await syncAsync(b, [], {}, r);
    assert.equal(s.code, 0, s.err);
    assert.deepEqual(sentOps(f), [], 'no op goes before the meta check is due');
    s = await syncAsync(b, ['--now'], {}, r);
    assert.equal(s.code, 0, s.err);
    assert.deepEqual(sentOps(f).map((o) => o.idempotencyKey).sort(), held, 'each held op is sent once, with its original key');
    assert.equal(sentOps(f).find((o) => o.op === 'task.create').body.participation, 'shared');
    assert.deepEqual(outboxOps(b, {}, r), [], 'the outbox is empty');
    assert.deepEqual(briefJson(b, {}, r).warnings?.filter((w) => w.includes('shared-tasks')) ?? [], [], 'the warning is gone');
  } finally { await f.close(); }
});

test('W4 C16 a shared create from a root that is already a single task says it is not shared', async () => {
  const root = 'example:team-web:msg_0000000000bb';
  const { b, f, r } = await sharedBox({ singles: new Set([root, 'msg_0000000000bb']) });
  try {
    const w = await writeAsync(b, ['tasks', 'create', root, '--shared'], {}, r);
    assert.deepEqual([w.code, w.result?.state, w.result?.notShared], [0, 'sent', true], `${w.out} ${w.err}`);
    assert.ok(w.err.includes(`waystone: ${w.result.ref} was already a single task; it is not shared`), w.err);
    const human = await rkAsync(b, ['tasks', 'create', root, '--shared'], tokenEnv(), { cwd: r });
    assert.equal(human.code, 0, human.err);
    assert.ok(human.err.includes('was already a single task; it is not shared'), `without --json too: ${human.err}`);
    const shared = await writeAsync(b, ['tasks', 'create', 'example:team-web:msg_0000000000cc', '--shared'], {}, r);
    assert.equal(shared.result?.notShared, undefined, 'a shared result says nothing');
    assert.ok(!shared.err.includes('not shared'));
  } finally { await f.close(); }
});

test('W4 C10 R-SHARE-2 on a local board a shared create, join and finish work; their argument errors come before any store opens', async () => {
  const b = newRook();
  const repo = mkRepo(b, 'plain');
  for (const [args, message] of [
    [['tasks', 'create', 'q', 'x', '--max', '3'], '--max needs --shared'],
    [['tasks', 'create', 'q', 'x', '--shared', '--max', '0'], '--max takes an integer from 1 to 100'],
    [['tasks', 'finish', 'msg_0000000000zz', '--outcome', 'failed'], '--outcome failed needs --reason'],
  ]) usageOf(rk(b, [...args, '--json'], {}, { cwd: repo }), message, args.join(' '));
  assert.ok(!existsSync(b.rk), 'no store home: the arguments were checked first');
  const made = rk(b, ['tasks', 'create', 'q', 'shared here', '--shared', '--max', '2', '--completion', 'owner', '--json'], {}, { cwd: repo });
  assert.equal(made.code, 0, made.err);
  const { id } = made.json().message;
  assert.deepEqual([made.json().task.participation, made.json().task.max, made.json().task.completion], ['shared', 2, 'owner']);
  const joined = rk(b, ['tasks', 'join', id, '--json'], { WAYSTONE_PROFILE: 'bob' }, { cwd: repo });
  assert.equal(joined.code, 0, joined.err);
  assert.deepEqual([joined.json().epoch, typeof joined.json().token], [1, 'string']);
  const finished = rk(b, ['tasks', 'finish', id, '--outcome', 'failed', '--reason', 'no', '--json'], {}, { cwd: repo });
  assert.equal(finished.code, 0, finished.err);
  assert.deepEqual([finished.json().task.state, finished.json().task.reason], ['failed', 'no']);
  assert.ok(!existsSync(join(b.rk, 'servers')), 'no server outbox');
});

const text = (reply) => reply.result.content[0].text;

test('W4 C11 R21 the local MCP server serves join and finish, names missing arguments first, and keys their replays', async () => {
  const b = newRook();
  const id = 'msg_0000000000aa';
  const calls = [
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    call(3, 'waystone_tasks', { op: 'finish' }),
    call(4, 'waystone_tasks', { op: 'finish', id, outcome: 'failed' }),
    call(5, 'waystone_tasks', { op: 'join' }),
    call(6, 'waystone_tasks', { op: 'finish', id, outcome: 'done' }),
    call(7, 'waystone_tasks', { op: 'create', channel: 'q', text: 'x', participation: 'bogus' }),
    call(8, 'waystone_tasks', { op: 'create', channel: 'q', text: 'x', participation: 'shared', max: 0 }),
    call(9, 'waystone_tasks', { op: 'create', channel: 'q', text: 'x', participation: 'shared', completion: 'some' }),
    call(10, 'waystone_tasks', { op: 'create', channel: 'q', text: 'x', participation: 'shared', blind: 'x' }),
    call(11, 'waystone_tasks', { op: 'finish', id, outcome: 'failed', reason: SMILE.repeat(1001) }),
    call(12, 'waystone_tasks', { op: 'create', id: 'k-shared', channel: 'q', text: 'shared', participation: 'shared', max: 2 }),
    call(13, 'waystone_tasks', { op: 'create', id: 'k-single', channel: 'q', text: 'single', participation: 'single', max: 0, completion: 'bogus', blind: 'x' }),
    call(14, 'waystone_tasks', { op: 'create', id: 'k-plain', channel: 'q', text: 'plain', participation: 'single', blind: false }),
    call(15, 'waystone_tasks', { op: 'list' }),
  ];
  const s = await mcpSession(b, [INIT(), ...calls]);
  const reply = (n) => s.replies.find((x) => x?.id === n);
  const tasks = reply(2).result.tools.find((t) => t.name === 'waystone_tasks');
  const props = tasks.inputSchema?.properties ?? {};
  for (const op of ['join', 'finish']) assert.ok(props.op.enum.includes(op), `op ${op}`);
  for (const k of ['outcome', 'participation', 'max', 'completion', 'blind']) assert.ok(k in props, `argument ${k}`);
  const expect = {
    3: /^usage: waystone_tasks op=finish needs: id, outcome/,
    4: /^usage: waystone_tasks op=finish needs: reason/,
    5: /^usage: waystone_tasks op=join needs: id/,
    6: /^usage: outcome takes completed or failed/,
    7: /^usage: participation is single or shared/,
    8: /^usage: max takes an integer from 1 to 100\nhint: leave max out for no max$/,
    9: /^usage: completion takes any, all, owner or quorum:<n> with n from 1 to 100\nhint: leave completion out for any$/,
    10: /^usage: blind must be true or false/,
    11: /^usage: a finish reason is at most 1000 characters\nhint: shorten the reason$/,
    13: /^usage: max, completion and blind need participation shared\nhint: add participation shared to create a shared task$/,
  };
  for (const [n, re] of Object.entries(expect)) {
    const x = reply(Number(n));
    assert.equal(x?.result?.isError, true, `call ${n}: ${JSON.stringify(x)}`);
    assert.match(text(x), re, `call ${n}`);
  }
  for (const n of [12, 14]) assert.equal(reply(n)?.result?.isError, false, `call ${n}: ${JSON.stringify(reply(n))}`);
  const shared = toolJson(reply(12));
  assert.deepEqual([shared.task.participation, shared.task.max], ['shared', 2]);
  const made = toolJson(reply(14)).task;
  for (const k of ['participation', 'max', 'completion', 'blind', 'participants']) assert.ok(!(k in made), `a single create has no ${k}`);
  assert.deepEqual(toolJson(reply(15)).tasks.map((t) => t.message.text).sort(), ['plain', 'shared']);

  // bob joins with a key: a replay keeps the token while the participation is live, and gives token null after a release.
  const tid = shared.message.id;
  const j = await mcpSession(b, [INIT(), ...[
    { op: 'join', id: tid, idempotencyKey: 'j1' }, { op: 'join', id: tid, idempotencyKey: 'j1' }, { op: 'release', id: tid }, { op: 'join', id: tid, idempotencyKey: 'j1' },
  ].map((a, i) => call(i + 2, 'waystone_tasks', a))], { WAYSTONE_PROFILE: 'bob' });
  const [first, again, released, after] = [2, 3, 4, 5].map((n) => j.replies.find((x) => x?.id === n));
  for (const x of [first, again, released, after]) assert.equal(x?.result?.isError, false, JSON.stringify(x));
  assert.deepEqual([toolJson(first).epoch, typeof toolJson(first).token], [1, 'string']);
  assert.deepEqual([toolJson(again).replayed, toolJson(again).epoch, toolJson(again).token], [true, 1, toolJson(first).token], 'a live replay keeps its token');
  assert.deepEqual([toolJson(after).replayed, toolJson(after).token], [true, null], 'after a release the replay has no token');
  // The owner finishes it, keyed: the repeat is a replay.
  const f = await mcpSession(b, [INIT(), call(2, 'waystone_tasks', { op: 'finish', id: tid, outcome: 'failed', reason: 'no', idempotencyKey: 'f1' }),
    call(3, 'waystone_tasks', { op: 'finish', id: tid, outcome: 'failed', reason: 'no', idempotencyKey: 'f1' })]);
  const [f1, f2] = [2, 3].map((n) => toolJson(f.replies.find((x) => x?.id === n)));
  assert.deepEqual([f1.task.state, f1.task.reason, f2.replayed], ['failed', 'no', true]);
});

test('W4 C11 the local MCP server checks shared-task arguments before any store opens', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), call(2, 'waystone_tasks', { op: 'join' }), call(3, 'waystone_tasks', { op: 'create', channel: 'q', text: 'x', participation: 'shared', max: 0 }),
    call(4, 'waystone_tasks', { op: 'finish', id: 'msg_0000000000aa', outcome: 'failed' })]);
  for (const n of [2, 3, 4]) assert.equal(s.replies.find((x) => x?.id === n)?.result?.isError, true);
  assert.ok(!existsSync(b.rk), 'no store home');
});

test('W4 C1 a qualified tasks create --shared --blind routes to its server with participation and blind', async () => {
  const { b, f, r } = await sharedBox();
  try {
    const w = await writeAsync(b, ['tasks', 'create', 'example:team-web:msg_0000000000dd', '--shared', '--blind'], {}, r);
    assert.equal(w.result?.state, 'sent', w.err);
    const op = sentOps(f).find((o) => o.op === 'task.create');
    assert.deepEqual([op.body.root.split(':').pop(), op.body.participation, op.body.blind], ['msg_0000000000dd', 'shared', true]);
    assert.ok(serverOf(briefJson(b, {}, r), 'example'), 'the server is in brief');
  } finally { await f.close(); }
});

test('R-VER-C8 the shared-tasks hold follows the capability, never the version the server reports', async () => {
  // A 0.4.0 server that does not list shared-tasks: held.
  let { b, f, r } = await sharedBox({ shared: false });
  try {
    f.meta.contract = { minimum: '0.2.0', current: '0.4.0' };
    const w = await writeAsync(b, ['tasks', 'create', 'q', 'held on 0.4.0', '--shared'], {}, r);
    assert.deepEqual([w.result?.state, w.result?.reason], ['queued', 'capability_missing:shared-tasks'], w.err);
    const j = await writeAsync(b, ['tasks', 'join', T], {}, r);
    assert.deepEqual([j.result?.state, j.result?.reason], ['queued', 'capability_missing:shared-tasks'], j.err);
    assert.deepEqual(sentOps(f), [], 'nothing sent');
  } finally { await f.close(); }
  // A server that reports 0.2.0 and lists shared-tasks: sent.
  ({ b, f, r } = await sharedBox({ shared: false }));
  try {
    f.meta.capabilities = BASE_CAPS;
    const w = await writeAsync(b, ['tasks', 'create', 'q', 'sent on 0.2.0', '--shared'], {}, r);
    assert.equal(w.result?.state, 'sent', w.err);
    assert.equal(bodyOf(f, 'task.create')[0].participation, 'shared');
  } finally { await f.close(); }
});

test('R-MCP-5 the CLI and the MCP server give one message and hint for each shared-task argument error, with only the argument name changed', async () => {
  const b = newRook();
  const id = 'msg_0000000000aa';
  const long = 'x'.repeat(1001);
  const cases = [
    ['max', ['tasks', 'create', 'q', 'x', '--shared', '--max', '0'], { op: 'create', channel: 'q', text: 'x', participation: 'shared', max: 0 }, ['--max', 'max']],
    ['completion', ['tasks', 'create', 'q', 'x', '--shared', '--completion', 'most'], { op: 'create', channel: 'q', text: 'x', participation: 'shared', completion: 'most' }, ['--completion', 'completion']],
    ['outcome', ['tasks', 'finish', id, '--outcome', 'done'], { op: 'finish', id, outcome: 'done' }, ['--outcome', 'outcome']],
    ['a long reason', ['tasks', 'finish', id, '--outcome', 'failed', '--reason', long], { op: 'finish', id, outcome: 'failed', reason: long }, [null, null]],
  ];
  const s = await mcpSession(b, [INIT(), ...cases.map((c, i) => call(i + 2, 'waystone_tasks', c[2]))]);
  cases.forEach(([what, args, , [flag, name]], i) => {
    const e = usageOf(rk(b, [...args, '--json']), undefined, what);
    const x = s.replies.find((r) => r?.id === i + 2);
    assert.strictEqual(x?.result?.isError, true, `${what}: ${JSON.stringify(x)}`);
    const swap = (t) => (flag ? t.split(flag).join(name) : t);
    assert.ok(!flag || e.message.includes(flag), `${what}: the CLI names ${flag}: ${e.message}`);
    assert.strictEqual(text(x), `usage: ${swap(e.message)}\nhint: ${swap(e.hint)}`, `${what}: the same message and hint`);
  });
  assert.ok(!existsSync(b.rk), 'no store home: all are argument errors');
});

test('W4 C4 a finish completed ignores a long --reason and sends none; a finish failed with 1,001 characters is usage', async () => {
  const { b, f, r } = await sharedBox();
  try {
    const long = 'x'.repeat(1001);
    const w = await writeAsync(b, ['tasks', 'finish', T, '--outcome', 'completed', '--reason', long], {}, r);
    assert.deepEqual([w.code, w.result?.state], [0, 'sent'], w.err);
    assert.deepEqual(bodyOf(f, 'task.finish'), [{ outcome: 'completed' }], 'the finish completed sends no reason');
    f.clear();
    const bad = await writeAsync(b, ['tasks', 'finish', T, '--outcome', 'failed', '--reason', long], {}, r);
    usageOf(bad, 'a finish reason is at most 1000 characters', 'a finish failed with 1,001 characters');
    assert.deepEqual(sentOps(f), [], 'nothing sent');
  } finally { await f.close(); }
});

test('R-SYNC-C4 a queued join older than its lease expires with reason lease and is never sent', async () => {
  const { b, f, r } = await sharedBox();
  try {
    const T0 = Date.parse('2030-01-01T00:00:00.000Z');
    const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString(), WAYSTONE_JITTER: '0' });
    f.answer = () => ({ status: 503, body: errorBody('unavailable') });
    const j = await writeAsync(b, ['tasks', 'join', T, '--lease', '30m'], at(T0), r);
    assert.equal(j.result?.state, 'queued', j.err);
    f.answer = null;
    f.clear();
    await syncAsync(b, ['--now'], at(T0 + 31 * 60_000), r);
    assert.deepEqual(sentOps(f).map((o) => o.op), [], 'the expired join is not sent');
    const op = serverOf(briefJson(b, at(T0 + 31 * 60_000), r), 'example')?.ops?.find((o) => o.id === j.result.op);
    assert.deepEqual([op?.state, op?.reason], ['expired', 'lease'], JSON.stringify(op));
  } finally { await f.close(); }
});
