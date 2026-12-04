// test_shared_local_surfaces.mjs — wave 5 Part C over the CLI, the client MCP and the profile: blind hiding by local
// actor (L23, R2 (b)) and on download (R18), a read-only `wait` that writes nothing (R17), the count caps of local lists
// (R20), a shared create from a single task (L5), a finish reason on stdin, read-only refusals (L33), the profile's
// capabilities (L28), brief and inbox (L35) and the exact thread read (L39). The engine's
// own tests are lane S's (test_shared_local.mjs). Pending lane S (the local shared engine, the caps and the read-only
// sweep on w5-server) until it lands.
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startUi } from './lib/ui.mjs';
import * as T from './lib/tasks.mjs';
import { createMessage } from './lib/messages.mjs';
import { call, env, INIT, inproc, mcpSession, mkRepo, newRook, rk, uiRequest } from './testkit.mjs';

const PROOF = ['--url', 'https://proof.example.test/1'];
const as = (p, extra = {}) => ({ WAYSTONE_PROFILE: p, ...extra });
const USER = { WAYSTONE_PROFILE: undefined }; // no profile and no agent marker: the actor is user
const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString() });
const reasonOf = (r) => { try { return r.errJson().reason; } catch { return null; } };

function ok(r, what) {
  assert.strictEqual(r.code, 0, `${what}: ${r.err}`);
  return r.json();
}

async function mcpAs(b, profile, calls) {
  // The client MCP's own actor is mcp:<client> when no profile is set, so the user reads with as: "user".
  const s = await mcpSession(b, [INIT(), ...calls.map(([n, a], i) => call(i + 2, n, profile === 'user' ? { ...a, as: 'user' } : a))], profile === 'user' ? USER : as(profile));
  return calls.map((_, i) => {
    const r = s.replies.find((x) => x?.id === i + 2);
    return { isError: r.result.isError, json: (() => { try { return JSON.parse(r.result.content[0].text); } catch { return null; } })(), text: r.result.content[0].text };
  });
}

// alice owns a blind shared task; bob and carol each complete it with a reply. Returns the IDs.
function blindTask(b) {
  const id = ok(rk(b, ['tasks', 'create', 'q', 'a blind task', '--shared', '--blind', '--completion', 'owner', '--json'], as('alice')), 'create').message.id;
  for (const p of ['bob', 'carol']) {
    ok(rk(b, ['tasks', 'join', id, '--json'], as(p)), `${p} joins`);
    ok(rk(b, ['tasks', 'complete', id, `${p} result`, ...PROOF, '--json'], as(p)), `${p} completes`);
  }
  const thread = ok(rk(b, ['read', id, '--json'], as('alice')), 'the owner reads');
  const reply = Object.fromEntries(thread.replies.map((m) => [m.by, m.id]));
  assert.ok(reply.bob && reply.carol, `the owner sees both replies: ${JSON.stringify(thread.replies.map((m) => m.by))}`);
  return { id, reply };
}

const HIDDEN = ['at', 'by', 'epoch', 'hidden'];
// What a reader may see: the authors whose results and replies it sees.
const READERS = [['alice', ['bob', 'carol']], ['user', ['bob', 'carol']], ['bob', ['bob']], ['carol', ['carol']], ['dave', []]];

function checkView(task, sees, what, reply) {
  assert.strictEqual(task.results.length, 2, what);
  for (const r of task.results) {
    if (sees.includes(r.by)) assert.deepStrictEqual([r.outcome, r.result, 'hidden' in r], ['completed', reply[r.by], false], `${what}: ${r.by}'s result shows, with its reply ID`);
    else assert.deepStrictEqual(Object.keys(r).sort(), HIDDEN, `${what}: ${r.by}'s result is hidden`);
  }
}

test('L23 R2 R-SHARE-15 blind on a local board: the owner, the author and user see a result; every other actor gets it hidden', async () => {
  const b = newRook();
  const { id, reply } = blindTask(b);
  for (const [reader, sees] of READERS) {
    const env1 = reader === 'user' ? USER : as(reader);
    const thread = ok(rk(b, ['read', id, '--json'], env1), `${reader} thread read`);
    checkView(thread.task, sees, `${reader} thread read`, reply);
    assert.deepStrictEqual(thread.replies.map((m) => m.by).sort(), [...sees].sort(), `${reader}: the replies of the thread read`);
    const listed = ok(rk(b, ['tasks', 'list', '--json'], env1), `${reader} list`).tasks.find((t) => t.message.id === id);
    checkView(listed.task, sees, `${reader} tasks list`, reply);
    const channel = ok(rk(b, ['read', 'q', '--json'], env1), `${reader} channel`).threads.find((t) => t.message.id === id);
    assert.strictEqual(channel.replyCount, sees.length, `${reader}: replyCount counts only the replies it sees`);
    for (const author of ['bob', 'carol']) {
      const r = rk(b, ['read', reply[author], '--json'], env1);
      if (sees.includes(author)) assert.strictEqual(r.code, 0, `${reader} reads ${author}'s reply: ${r.err}`);
      else assert.strictEqual(reasonOf(r), 'message_not_found', `${reader} reads ${author}'s reply: ${r.err}`);
    }
    const events = ok(rk(b, ['events', '--re', id, '--limit', '500', '--json'], env1), `${reader} events`).events;
    for (const author of ['bob', 'carol']) {
      const posted = events.find((e) => e.type === 'message.posted' && (e.message?.id === reply[author] || e.stub?.id === reply[author]));
      assert.ok(posted, `${reader}: the event of ${author}'s reply is listed`);
      if (sees.includes(author)) assert.strictEqual(posted.message?.id, reply[author], `${reader}: ${author}'s reply event`);
      else assert.deepStrictEqual(['message' in posted, posted.stub?.status, posted.payload], [false, 'message', {}], `${reader}: ${author}'s reply event is a stub`);
    }
    for (const e of events.filter((x) => x.type === 'task.result')) assert.deepStrictEqual(Object.keys(e.payload).sort(), ['by', 'epoch'], `${reader}: task.result carries only by and epoch`);
  }
});

test('L23 R2 R-SHARE-15 blind over the client MCP: waystone_read, waystone_tasks and waystone_events hide by actor', async () => {
  const b = newRook();
  const { id, reply } = blindTask(b);
  for (const [reader, sees] of READERS) {
    const [thread, list, events, own] = await mcpAs(b, reader, [
      ['waystone_read', { id }], ['waystone_tasks', { op: 'list' }], ['waystone_events', { re: id, limit: 500 }], ['waystone_read', { id: reply.carol }],
    ]);
    checkView(thread.json.task, sees, `${reader} waystone_read`, reply);
    assert.deepStrictEqual(thread.json.replies.map((m) => m.by).sort(), [...sees].sort(), `${reader}: waystone_read replies`);
    checkView(list.json.tasks.find((t) => t.message.id === id).task, sees, `${reader} waystone_tasks list`, reply);
    const carol = events.json.events.find((e) => e.type === 'message.posted' && (e.message?.id === reply.carol || e.stub?.id === reply.carol));
    assert.strictEqual('message' in carol, sees.includes('carol'), `${reader}: waystone_events on carol's reply`);
    if (sees.includes('carol')) assert.strictEqual(own.isError, false, own.text);
    else assert.ok(own.isError && own.text.startsWith('message_not_found: '), `${reader}: ${own.text}`);
  }
});

test('R17 R-LOCAL-C1 a read-only wait records no lapse; the same wait with writes allowed records it', async () => {
  for (const readOnly of [true, false]) {
    const b = newRook();
    const single = ok(rk(b, ['tasks', 'create', 'q', 'single', '--json'], as('alice', at(T0))), 'create').message.id;
    ok(rk(b, ['tasks', 'claim', single, '--lease', '1m', '--json'], as('bob', at(T0))), 'claim');
    const shared = ok(rk(b, ['tasks', 'create', 'q', 'shared', '--shared', '--json'], as('alice', at(T0))), 'create shared').message.id;
    ok(rk(b, ['tasks', 'join', shared, '--lease', '1m', '--json'], as('carol', at(T0))), 'join');
    const count = () => ok(rk(b, ['events', '--limit', '500', '--json']), 'events').events.length;
    const before = count();
    const extra = { ...at(T0 + 3_600_000), ...(readOnly ? { WAYSTONE_READONLY: '1' } : {}) };
    for (const id of [single, shared]) rk(b, ['wait', id, '--timeout', '1s', '--json'], as('dave', extra));
    const expired = ok(rk(b, ['events', '--type', 'task.expired', '--limit', '500', '--json']), 'expired').events;
    if (readOnly) {
      assert.strictEqual(count(), before, 'a read-only wait writes no event');
      assert.deepStrictEqual(expired, []);
    } else assert.deepStrictEqual(expired.map((e) => e.payload?.by).sort(), ['bob', 'carol'], 'control: a wait that may write records both lapses');
  }
});

// R20: count caps. Tasks and threads made in process, oldest first.
async function manyTasks(b, n) {
  const { ctx, close } = await inproc(b, { as: 'alice' });
  try { return Array.from({ length: n }, (_, i) => T.createTask(ctx, { channel: 'q', text: `task ${i}` }).message.id); } finally { close(); }
}

test('R20 tasks list returns the oldest 500 with more: true, over the CLI and waystone_tasks', async () => {
  const b = newRook();
  const ids = await manyTasks(b, 501);
  const list = ok(rk(b, ['tasks', 'list', '--json']), 'tasks list');
  assert.deepStrictEqual([list.tasks.length, list.more], [500, true]);
  assert.deepStrictEqual(list.tasks.map((t) => t.message.id), ids.slice(0, 500), 'the oldest 500, in insertion order');
  const human = rk(b, ['tasks', 'list']);
  assert.strictEqual(human.code, 0, human.err);
  assert.strictEqual(human.err.trim().split('\n').filter(Boolean).length, 1, `one stderr line says more tasks exist: ${human.err}`);
  const [mcpList] = await mcpAs(b, 'alice', [['waystone_tasks', { op: 'list' }]]);
  assert.deepStrictEqual([mcpList.json.tasks.length, mcpList.json.more], [500, true]);
  const b2 = newRook();
  await manyTasks(b2, 500);
  assert.notStrictEqual(ok(rk(b2, ['tasks', 'list', '--json']), '500 tasks').more, true, 'exactly 500: no more');
});

test('R20 a limit over 500 reads 500, on read and events over the CLI and the MCP', async () => {
  const b = newRook();
  await manyTasks(b, 501); // 501 threads, and more than 500 events
  const read = ok(rk(b, ['read', 'q', '--limit', '900', '--json']), 'read');
  const events = ok(rk(b, ['events', '--limit', '900', '--json']), 'events');
  assert.deepStrictEqual([read.threads.length, events.events.length], [500, 500]);
  const [r, e] = await mcpAs(b, 'alice', [['waystone_read', { channel: 'q', limit: 900 }], ['waystone_events', { limit: 900 }]]);
  assert.deepStrictEqual([r.json.threads.length, e.json.events.length], [500, 500]);
});

test('R20 Part D the profile resolves at most 100 IDs; 101 is 400 usage', async () => {
  const b = newRook();
  const { ctx, close } = await inproc(b, { as: 'user' });
  let ids;
  try { ids = Array.from({ length: 101 }, (_, i) => createMessage(ctx, { channel: 'q', text: `m${i}` }).message.id); } finally { close(); }
  const ui = await startUi({ env: env(b) });
  try {
    const hundred = await uiRequest(ui, { path: `/refs?ids=${ids.slice(0, 100).join(',')}` });
    assert.deepStrictEqual([hundred.status, hundred.json?.refs?.length], [200, 100], hundred.text.slice(0, 300));
    const over = await uiRequest(ui, { path: `/refs?ids=${ids.join(',')}` });
    assert.deepStrictEqual([over.status, over.json?.reason], [400, 'usage'], over.text.slice(0, 300));
  } finally { await ui.close(); }
});

test('R-SHARE-7 a local shared finish reads its reason from stdin with --reason-file -', () => {
  const b = newRook();
  const id = ok(rk(b, ['tasks', 'create', 'q', 'finish me', '--shared', '--json'], as('alice')), 'create').message.id;
  const r = rk(b, ['tasks', 'finish', id, '--outcome', 'failed', '--reason-file', '-', '--json'], as('alice'), { input: 'the reason from stdin' });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual([r.json().task.state, r.json().task.reason], ['failed', 'the reason from stdin']);
  const read = ok(rk(b, ['read', id, '--json'], as('alice')), 'read');
  assert.deepStrictEqual([read.task.state, read.task.reason], ['failed', 'the reason from stdin'], 'the reason is stored');
});

test('L5 R-SHARE-2 a local shared create from a root that is already a single task returns it with notShared, on the CLI and the MCP', async () => {
  const b = newRook();
  const id = ok(rk(b, ['tasks', 'create', 'q', 'a single task', '--json'], as('alice')), 'create').message.id;
  const line = new RegExp(`^waystone: (\\S+:)?${id} was already a single task; it is not shared$`, 'm');
  const cli = rk(b, ['tasks', 'create', id, '--shared', '--json'], as('alice'));
  assert.strictEqual(cli.code, 0, cli.err);
  assert.deepStrictEqual([cli.json().notShared, cli.json().task.participation ?? 'single', cli.json().message.id], [true, 'single', id]);
  assert.match(cli.err, line, 'the CLI says so on stderr');
  const human = rk(b, ['tasks', 'create', id, '--shared'], as('alice'));
  assert.deepStrictEqual([human.code, line.test(human.err)], [0, true], `the human form says so too: ${human.err}`);
  const [m] = await mcpAs(b, 'alice', [['waystone_tasks', { op: 'create', root: id, participation: 'shared' }]]);
  assert.strictEqual(m.isError, false, m.text);
  assert.strictEqual(m.json.notShared, true, m.text);
  assert.ok((m.json.notes ?? []).some((n) => line.test(`waystone: ${n}`) || line.test(n)), `the MCP puts the line in notes: ${JSON.stringify(m.json.notes)}`);
  // The control: a shared root again and a new shared create say nothing.
  const fresh = rk(b, ['tasks', 'create', 'q', 'shared', '--shared', '--json'], as('alice'));
  assert.deepStrictEqual([fresh.code, 'notShared' in fresh.json(), fresh.err.includes('not shared')], [0, false, false]);
});

test('R18 the CLI download of a file that only a hidden blind reply uses is message_not_found; user and the author still get it', () => {
  const b = newRook();
  const id = ok(rk(b, ['tasks', 'create', 'q', 'blind with a file', '--shared', '--blind', '--completion', 'owner', '--json'], as('alice')), 'create').message.id;
  const proof = join(b.root, 'proof.txt');
  const bytes = `bob's private proof ${id}\n`;
  writeFileSync(proof, bytes);
  const file = `file_${createHash('sha256').update(bytes).digest('hex')}`;
  ok(rk(b, ['tasks', 'join', id, '--json'], as('bob')), 'bob joins');
  ok(rk(b, ['tasks', 'complete', id, 'with a file', '--proof-file', proof, '--json'], as('bob')), 'bob completes with a file');
  const get = (who, extra) => rk(b, ['download', file, '--out', join(b.root, `got-${who}`), '--json'], extra);
  for (const [who, extra] of [['bob', as('bob')], ['alice', as('alice')], ['user', USER]]) {
    const r = get(who, extra);
    assert.strictEqual(r.code, 0, `${who}: ${r.err}`);
    assert.strictEqual(readFileSync(join(b.root, `got-${who}`), 'utf8'), bytes, who);
  }
  for (const who of ['dave', 'carol']) {
    const r = get(who, as(who));
    assert.deepStrictEqual([r.code !== 0, reasonOf(r)], [true, 'message_not_found'], `${who}: ${r.out} ${r.err}`);
    assert.ok(!existsSync(join(b.root, `got-${who}`)), `${who}: no file written`);
  }
});

test('R18 a CLI download by an actor other than user skips a broken or empty board file and changes neither in read-only mode', () => {
  const b = newRook();
  const root = ok(rk(b, ['post', 'q', 'a root', '--json'], as('alice')), 'post').message.id;
  const path = join(b.root, 'shown.txt');
  const bytes = `a file in a visible reply ${root}\n`;
  writeFileSync(path, bytes);
  const file = `file_${createHash('sha256').update(bytes).digest('hex')}`;
  ok(rk(b, ['reply', root, 'with a file', '--attach', path, '--json'], as('alice')), 'reply with a file');
  // Next to the good board: a file of garbage that sorts first, and an empty one that sorts last.
  const garbage = join(b.rk, 'aaa.db');
  const empty = join(b.rk, 'zzz.db');
  writeFileSync(garbage, 'this is not a SQLite database at all, only some text\n'.repeat(20));
  writeFileSync(empty, '');
  const snap = () => [garbage, empty].map((f) => [f, readFileSync(f).toString('hex'), statSync(f).size]);
  const before = snap();
  for (const [what, extra] of [['read-only', { WAYSTONE_READONLY: '1' }], ['writable', {}]]) {
    const out = join(b.root, `got-${what}`);
    const r = rk(b, ['download', file, '--out', out, '--json'], as('bob', extra));
    assert.strictEqual(r.code, 0, `${what}: ${r.out} ${r.err}`);
    assert.strictEqual(readFileSync(out, 'utf8'), bytes, what);
    if (what === 'read-only') assert.deepStrictEqual(snap(), before, 'read-only: neither board file changes, in bytes or size');
  }
});

test('R20 ruling 20a the profile task list filters for before the 500 cap: the newest 50 of 600 tasks for one actor are listed', async () => {
  const b = newRook();
  const { ctx, close } = await inproc(b, { as: 'alice' });
  let mine;
  try {
    for (let i = 0; i < 550; i++) T.createTask(ctx, { channel: 'q', text: `task ${i}` });
    mine = Array.from({ length: 50 }, (_, i) => T.createTask(ctx, { channel: 'q', text: `for dave ${i}`, for: 'dave' }).message.id);
  } finally { close(); }
  const ui = await startUi({ env: env(b) });
  try {
    const r = await uiRequest(ui, { path: '/boards/general/tasks?for=user/dave' });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.deepStrictEqual(r.json.tasks.map((t) => t.message.id).sort(), [...mine].sort(), 'the 50 tasks for dave');
    assert.notStrictEqual(r.json.more, true, 'no more');
  } finally { await ui.close(); }
  const cli = ok(rk(b, ['tasks', 'list', '--for', 'dave', '--json']), 'the CLI control');
  assert.strictEqual(cli.tasks.length, 50);
});

test('L33 read-only refuses a local join, finish and shared create on the CLI and the MCP, with read_only and no event', async () => {
  const b = newRook();
  const id = ok(rk(b, ['tasks', 'create', 'q', 'shared', '--shared', '--json'], as('alice')), 'create').message.id;
  const RO = { WAYSTONE_READONLY: '1' };
  const events = () => ok(rk(b, ['events', '--json'], as('alice')), 'events').events.length;
  const before = events();
  for (const [args, who] of [[['tasks', 'join', id], 'bob'], [['tasks', 'finish', id, '--outcome', 'failed', '--reason', 'no'], 'alice'], [['tasks', 'create', 'q', 'another', '--shared'], 'alice']]) {
    const r = rk(b, [...args, '--json'], as(who, RO));
    assert.deepStrictEqual([r.code !== 0, reasonOf(r)], [true, 'read_only'], `${args.join(' ')}: ${r.err}`);
  }
  const s = await mcpSession(b, [INIT(), call(2, 'waystone_tasks', { op: 'join', id }), call(3, 'waystone_tasks', { op: 'finish', id, outcome: 'failed', reason: 'no' }),
    call(4, 'waystone_tasks', { op: 'create', channel: 'q', text: 'another', participation: 'shared' })], as('alice', RO));
  for (const n of [2, 3, 4]) {
    const x = s.replies.find((y) => y?.id === n);
    assert.deepStrictEqual([x?.result?.isError, x?.result?.content[0].text.split(':')[0]], [true, 'read_only'], `call ${n}: ${JSON.stringify(x)}`);
  }
  assert.strictEqual(events(), before, 'no event');
  const t = ok(rk(b, ['read', id, '--json'], as('alice')), 'read').task;
  assert.deepStrictEqual([t.state, t.participants.length], ['ready', 0], 'the task is unchanged');
});

test('L35 R-SHARE-9 R-SHARE-6 brief lists shared tasks in ready and claimed by their owner; the inbox has no item for a stop and no blocked shared task', () => {
  const b = newRook();
  const repo = mkRepo(b, 'web', { origin: 'https://git.example.test/org/web.git' });
  const run = (who, args) => rk(b, [...args, '--json'], as(who), { cwd: repo });
  const mk = (text, max) => ok(run('alice', ['tasks', 'create', 'q', text, '--shared', '--max', String(max), '--completion', 'owner']), 'create').message.id;
  const ready = mk('shared, a seat free', 3);
  const full = mk('shared, full', 1);
  for (const [who, id] of [['bob', ready], ['bob', full], ['carol', ready]]) ok(run(who, ['tasks', 'join', id]), `${who} joins`);
  ok(run('carol', ['tasks', 'fail', ready, 'could not']), 'carol fails her participation; the task stays ready');
  ok(run('dave', ['tasks', 'join', ready]), 'dave joins');
  assert.strictEqual(reasonOf(run('dave', ['tasks', 'block', ready, 'stuck'])), 'task_state', 'a shared task is never blocked');
  // The control: a single task blocked on a person is an inbox item.
  const single = ok(run('alice', ['tasks', 'create', 'q', 'single']), 'single').message.id;
  ok(run('bob', ['tasks', 'claim', single]), 'bob claims the single task');
  ok(run('bob', ['tasks', 'block', single, 'ask the user']), 'bob blocks it');
  // A stop: alice finishes a third task while bob's participation is active.
  const stopped = mk('shared, finished under bob', 2);
  ok(run('bob', ['tasks', 'join', stopped]), 'bob joins the third task');
  ok(run('alice', ['tasks', 'finish', stopped, '--outcome', 'failed', '--reason', 'x']), 'alice finishes it');
  const stops = ok(run('alice', ['events']), 'events').events.filter((e) => e.type === 'task.stopped' && (e.message?.id ?? e.re) === stopped);
  assert.deepStrictEqual(stops.map((e) => e.payload?.by), ['bob'], 'the finish stops bob\'s participation');
  const brief = ok(run('alice', ['brief']), 'brief');
  const row = (id) => brief.tasks.find((t) => t.id === id);
  assert.deepStrictEqual([row(ready)?.state, row(ready)?.by], ['ready', 'alice'], `a ready shared task, by its owner: ${JSON.stringify(brief.tasks)}`);
  assert.deepStrictEqual([row(full)?.state, row(full)?.by], ['claimed', 'alice'], 'a claimed shared task, by its owner');
  assert.strictEqual(row(single)?.state, 'blocked', 'the control: the blocked single task');
  const items = ok(run('alice', ['inbox']), 'inbox').items;
  const about = (id) => items.filter((i) => JSON.stringify(i).includes(id));
  assert.deepStrictEqual([about(ready), about(full)], [[], []], `no inbox item for the shared tasks: ${JSON.stringify(items)}`);
  for (const who of ['alice', 'bob']) {
    const mine = ok(run(who, ['inbox']), `${who}'s inbox`).items;
    assert.deepStrictEqual(mine.filter((i) => JSON.stringify(i).includes(stopped)), [], `${who}'s inbox has no item for the stop`);
  }
  assert.strictEqual(about(single).length, 1, 'the control: the blocked single task is an item');
  assert.deepStrictEqual(brief.inbox.items?.length ?? brief.inbox.length ?? null, items.length, 'brief shows the same inbox');
});

test('L39 R-SHARE-3 the thread read of a shared task shows every result with its reason, oldest first, and the replies, in one read', () => {
  const b = newRook();
  const id = ok(rk(b, ['tasks', 'create', 'q', 'three tries', '--shared', '--max', '3', '--completion', 'owner', '--json'], as('alice')), 'create').message.id;
  for (const who of ['bob', 'carol', 'dave']) ok(rk(b, ['tasks', 'join', id, '--json'], as(who)), `${who} joins`);
  ok(rk(b, ['tasks', 'complete', id, 'bob did it', ...PROOF, '--json'], as('bob')), 'bob completes');
  ok(rk(b, ['tasks', 'fail', id, 'carol could not', '--json'], as('carol')), 'carol fails');
  ok(rk(b, ['tasks', 'complete', id, 'dave did it too', ...PROOF, '--json'], as('dave')), 'dave completes');
  const t = ok(rk(b, ['read', id, '--json'], as('alice')), 'read');
  const replies = t.replies.map((m) => [m.by, m.text]);
  assert.deepStrictEqual(replies, [['bob', 'bob did it'], ['dave', 'dave did it too']], 'the result replies, in the thread');
  const byOf = Object.fromEntries(t.replies.map((m) => [m.by, m.id]));
  assert.deepStrictEqual(t.task.results.map((r) => [r.by, r.epoch, r.outcome, r.result, r.reason]), [
    ['bob', 1, 'completed', byOf.bob, null],
    ['carol', 2, 'failed', null, 'carol could not'],
    ['dave', 3, 'completed', byOf.dave, null],
  ], 'every result with its reason, oldest first');
  for (const r of t.task.results) assert.deepStrictEqual(Object.keys(r).sort(), ['at', 'by', 'epoch', 'outcome', 'reason', 'result']);
  const at = t.task.results.map((r) => Date.parse(r.at));
  assert.deepStrictEqual(at, [...at].sort((x, y) => x - y), 'oldest first by at');
});

test('L28 R-UI-C6 R-SHARE-1 the profile lists only capabilities whose operations it serves', async () => {
  const b = newRook();
  const id = ok(rk(b, ['tasks', 'create', 'q', 'shared', '--shared', '--json'], as('alice')), 'create').message.id;
  const ui = await startUi({ env: env(b) });
  try {
    const meta = await uiRequest(ui, { path: '/meta' });
    assert.strictEqual(meta.status, 200, meta.text);
    // One probe for each capability the profile could list: it must reach a handler, not route_not_found.
    const PROBES = {
      'events.wait': async () => {
        const head = await uiRequest(ui, { path: '/events?boards=general' });
        assert.strictEqual(head.status, 200, head.text.slice(0, 200));
        const t0 = Date.now();
        const r = await uiRequest(ui, { path: `/events?boards=general&after=${encodeURIComponent(head.json.cursor)}&wait=400` });
        assert.strictEqual(r.status, 200, `events.wait: ${r.text.slice(0, 200)}`);
        assert.ok(Date.now() - t0 >= 300, 'events.wait: the wait is served, not ignored');
      },
      'shared-tasks': async () => {
        const r = await uiRequest(ui, { method: 'POST', path: `/boards/general/tasks/${id}/join`, body: {}, agent: 'bob' });
        assert.notStrictEqual(r.json?.reason, 'route_not_found', `shared-tasks: join reaches a handler: ${r.text.slice(0, 200)}`);
      },
    };
    for (const name of meta.json.capabilities) {
      assert.ok(PROBES[name], `the profile lists ${name}, an operation this test does not know it serves`);
      await PROBES[name]();
    }
    const join = await uiRequest(ui, { method: 'POST', path: `/boards/general/tasks/${id}/join`, body: {}, agent: 'bob' });
    if (!meta.json.capabilities.includes('shared-tasks')) assert.strictEqual(join.json?.reason, 'route_not_found', 'not listed, and not served');
  } finally { await ui.close(); }
});
