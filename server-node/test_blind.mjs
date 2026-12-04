// test_blind.mjs — blind results (R-SHARE-15, DEFAULT D-83): a result of a blind task is shown only to the owner's
// person and the result author's person, and hidden on every read surface from anyone else, a person with manage
// included. alice owns the task, bob completes with a file as proof, and dave (read, write, claim, resolve, manage on
// alpha) joins and reads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { CONTROL, mcpClient, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const as = (person, method, path, body, o = {}) => s.req(method, path, { person, agent: o.agent, key: o.key, body, raw: o.raw, headers: o.headers });
const reason = (r) => [r.status, r.body?.reason ?? null];
const head = async () => (await as('alice', 'GET', '/events/head')).body.cursor;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const HIDDEN = (by, epoch, at) => ({ by, epoch, at, hidden: true });
const advance = (ms) => s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms } });
// The task routes and the history of the reply on `board`: each names it as its {id} (R-SHARE-15 (3)).
const taskCalls = (board, r) => [
  ['POST', `/boards/${board}/tasks/${r}/claim`, {}], ['POST', `/boards/${board}/tasks/${r}/join`, {}],
  ['POST', `/boards/${board}/tasks/${r}/renew`, { epoch: 1, token: 'x' }], ['POST', `/boards/${board}/tasks/${r}/finish`, { outcome: 'failed', reason: 'r' }],
  ['POST', `/boards/${board}/tasks/${r}/cancel`, { reason: 'r' }], ['GET', `/boards/${board}/tasks/${r}/history`],
];

// The scene of the rule's Test line. Returns the IDs, the file, bob's result and the cursor before the result.
async function scene() {
  await s.reset();
  const bytes = Buffer.from('bob\'s report, blind');
  const h = sha(bytes);
  assert.equal((await as('bob', 'PUT', `/files/${h}`, undefined, { raw: bytes, headers: { 'Content-Type': 'text/plain' } })).status, 201);
  const task = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'blind/q', text: 'blind task', participation: 'shared', blind: true, completion: 'owner' })).body.message.id;
  const b = (await as('bob', 'POST', `/boards/alpha/tasks/${task}/join`, {})).body;
  const from = await head();
  const done = await as('bob', 'POST', `/boards/alpha/tasks/${task}/complete`, { result: 'the blind needle answer', proof: [{ kind: 'file', fileId: `file_${h}` }] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const reply = done.body.result;
  const at = done.body.task.results[0].at;
  return { task, reply, sha: h, from, epoch: b.epoch, at };
}

describe('a blind result is hidden from a third person on every read surface (R-SHARE-15)', () => {
  let sc;
  before(async () => { sc = await scene(); });

  test('R-SHARE-15 (1): the task view lists the result as {by, epoch, at, hidden: true} for dave, in the thread read, task list, his own join result, refs, a full link target and snapshot; alice and bob see it whole', async () => {
    const hid = [HIDDEN('bob', sc.epoch, sc.at)];
    const j = await as('dave', 'POST', `/boards/alpha/tasks/${sc.task}/join`, {});
    assert.deepEqual(j.body.task.results, hid, 'his join result');
    assert.deepEqual((await as('dave', 'GET', `/boards/alpha/messages/${sc.task}`)).body.task.results, hid, 'thread read');
    assert.deepEqual((await as('dave', 'GET', '/boards/alpha/tasks?channel=blind/q')).body.tasks[0].task.results, hid, 'task list');
    assert.deepEqual((await as('dave', 'GET', `/refs?ids=alpha:${sc.task}`)).body.refs[0].task.results, hid, 'refs');
    const mine = (await as('dave', 'POST', '/boards/alpha/messages', { channel: 'blind/links', text: 'see the task' })).body.message.id;
    const l = await as('dave', 'POST', `/boards/alpha/messages/${mine}/links`, { to: sc.task });
    assert.deepEqual(l.body.link.target.task.results, hid, 'a full link target');
    const snap = (await as('dave', 'GET', '/boards/alpha/snapshot')).body;
    assert.deepEqual(snap.tasks.find((x) => x.ref.endsWith(sc.task)).task.results, hid, 'snapshot task record');
    const whole = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'blind/links', text: 'mine' })).body.message.id;
    const al = await as('alice', 'POST', `/boards/alpha/messages/${whole}/links`, { to: sc.task });
    assert.equal(al.body.link.target.task.results[0].outcome, 'completed', 'the owner\'s full link target shows the result');
    for (const p of ['alice', 'bob']) {
      const r = (await as(p, 'GET', `/boards/alpha/messages/${sc.task}`)).body.task.results;
      assert.deepEqual(r.map((x) => [x.by, x.outcome, x.result, x.hidden]), [['bob', 'completed', sc.reply, undefined]], p);
    }
    const id = (await as('dave', 'GET', `/boards/alpha/messages/${sc.task}`)).body.task;
    assert.equal(JSON.stringify(id).includes(sc.reply), false, 'the reply ID is not in dave\'s results');
  });

  test('R-SHARE-15 (2): dave\'s lastReplyAt is the last reply he can see, not the later hidden result', async () => {
    const task = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'blind/last', text: 'blind task', participation: 'shared', blind: true, completion: 'owner' })).body.message.id;
    const seen = (await as('alice', 'POST', `/boards/alpha/messages/${task}/replies`, { text: 'a visible note' })).body.message.createdAt;
    await advance(5000);
    await as('bob', 'POST', `/boards/alpha/tasks/${task}/join`, {});
    const done = await as('bob', 'POST', `/boards/alpha/tasks/${task}/complete`, { result: 'later', proof: [{ kind: 'url', url: 'https://example.invalid/r' }] });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const page = async (p) => (await as(p, 'GET', '/boards/alpha/threads?channel=blind/last')).body.threads[0];
    const [d, a] = [await page('dave'), await page('alice')];
    assert.deepEqual([d.replyCount, d.lastReplyAt], [1, seen]);
    assert.equal(a.replyCount, 2);
    assert.notEqual(a.lastReplyAt, seen, 'the owner sees the later result');
  });

  test('R-SHARE-15 (2): dave\'s thread read and waystone_read omit the reply; the channel page and the channel list count it out', async () => {
    assert.deepEqual((await as('dave', 'GET', `/boards/alpha/messages/${sc.task}`)).body.replies, []);
    const { init, tool } = mcpClient({ req: (...a) => s.req(...a) });
    const sid = await init('dave');
    assert.deepEqual((await tool('dave', sid, 'waystone_read', { board: 'alpha', id: sc.task })).json.replies, []);
    assert.match((await tool('dave', sid, 'waystone_read', { board: 'alpha', id: sc.reply })).text, /^message_not_found: /, 'not a refs stub');
    const page = (await as('dave', 'GET', '/boards/alpha/threads?channel=blind/q')).body.threads[0];
    assert.deepEqual([page.replyCount, page.lastReplyAt], [0, null]);
    const alice = (await as('alice', 'GET', '/boards/alpha/threads?channel=blind/q')).body.threads[0];
    assert.equal(alice.replyCount, 1);
    const count = async (p) => (await as(p, 'GET', '/boards/alpha/channels')).body.channels.find((c) => c.channel === 'blind/q').count;
    assert.deepEqual([await count('dave'), await count('alice'), await count('bob')], [1, 2, 2]);
  });

  test('R-SHARE-15 (3), ruling 11: every request that names the reply gets 404 message_not_found for dave, through /batch too; a link to it as well', async () => {
    const r = sc.reply;
    const calls = [
      ['GET', `/boards/alpha/messages/${r}`], ['POST', `/boards/alpha/messages/${r}/replies`, { text: 'x' }],
      ['POST', `/boards/alpha/messages/${r}/reactions`, { emoji: '+1' }], ['POST', `/boards/alpha/messages/${r}/labels`, { set: { k: 'v' } }],
      ['PATCH', `/boards/alpha/messages/${r}`, { text: 'y' }], ['DELETE', `/boards/alpha/messages/${r}`, {}],
      ['POST', `/boards/alpha/messages/${r}/move`, { to: 'beta' }], ['POST', `/boards/alpha/messages/${r}/resolve`, { answer: 'a' }],
      ['GET', `/boards/alpha/messages/${r}/links`], ['GET', `/boards/alpha/messages/${r}/backlinks`],
      ['GET', `/boards/alpha/messages/alpha:${r}`],
    ];
    for (const [m, p, b] of [...calls, ...taskCalls('alpha', r)]) assert.deepEqual(reason(await as('dave', m, p, b)), [404, 'message_not_found'], `${m} ${p}`);
    const mine = (await as('dave', 'POST', '/boards/alpha/messages', { channel: 'blind/links', text: 'to the reply' })).body.message.id;
    assert.deepEqual(reason(await as('dave', 'POST', `/boards/alpha/messages/${mine}/links`, { to: r })), [404, 'message_not_found']);
    for (const [name, body] of [['message.react', { emoji: '+1' }], ['message.edit', { text: 'z' }], ['message.reply', { text: 'z' }]]) {
      const b = await as('dave', 'POST', '/batch', { ops: [{ op: name, board: 'alpha', target: r, idempotencyKey: `b-${name}`, body }] });
      assert.deepEqual(b.body.results.map((x) => [x.status, x.error?.reason]), [[404, 'message_not_found']], name);
    }
    assert.equal((await as('alice', 'GET', `/boards/alpha/messages/${r}`)).status, 200);
    assert.equal((await as('bob', 'GET', `/boards/alpha/messages/${r}`)).status, 200);
  });

  test('R-SHARE-15 (4), (6), (9): every event of the reply is a stub naming it with payload {} for dave, in boards= and ids= pulls and history; task.result is {by, epoch} for everyone', async () => {
    assert.equal((await as('bob', 'PATCH', `/boards/alpha/messages/${sc.reply}`, { text: 'the blind needle answer, edited' })).status, 200);
    assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${sc.reply}/reactions`, { emoji: '+1' })).status, 200);
    const stub = { ref: `test:alpha:${sc.reply}`, board: 'alpha', id: sc.reply, status: 'message', stub: true };
    const ofReply = (evs) => evs.filter((e) => e.message?.id === sc.reply || e.stub?.id === sc.reply);
    for (const q of [`boards=alpha&after=${sc.from}`, `ids=alpha:${sc.task}&after=${sc.from}`]) {
      const evs = (await as('dave', 'GET', `/events?${q}`)).body.events;
      const rs = ofReply(evs);
      assert.equal(rs.length, 3, q);
      for (const e of rs) assert.deepEqual([e.payload, e.stub, e.message], [{}, stub, undefined], `${q} ${e.type}`);
      assert.deepEqual(evs.find((e) => e.type === 'task.result').payload, { by: 'bob', epoch: sc.epoch });
    }
    for (const p of ['alice', 'bob']) {
      const evs = (await as(p, 'GET', `/events?boards=alpha&after=${sc.from}`)).body.events;
      assert.ok(ofReply(evs).every((e) => e.message?.id === sc.reply), p);
      assert.deepEqual(evs.find((e) => e.type === 'task.result').payload, { by: 'bob', epoch: sc.epoch }, p);
    }
    const hist = (await as('dave', 'GET', `/boards/alpha/tasks/${sc.task}/history`)).body.events;
    const posted = hist.find((e) => e.stub?.id === sc.reply);
    assert.deepEqual([posted.type, posted.payload], ['message.posted', {}]);
    assert.equal(JSON.stringify(hist).includes('needle'), false);
  });

  test('R-SHARE-15 (4): a label filter does not match a hidden reply\'s labels for dave: the same events for every value, on boards= and ids=', async () => {
    assert.equal((await as('bob', 'POST', `/boards/alpha/messages/${sc.reply}/labels`, { set: { verdict: 'pass' } })).status, 200);
    const pulls = async (p, k, v) => Promise.all([`boards=alpha&after=${sc.from}`, `ids=alpha:${sc.task}&after=${sc.from}`]
      .map(async (q) => (await as(p, 'GET', `/events?${q}&label=${k}=${v}`)).body.events.map((e) => [e.cursor, e.type])));
    assert.deepEqual(await pulls('dave', 'verdict', 'pass'), await pulls('dave', 'verdict', 'fail'));
    assert.deepEqual(await pulls('dave', 'verdict', 'pass'), [[], []]);
    const bob = await pulls('bob', 'verdict', 'pass');
    assert.ok(bob.every((evs) => evs.some(([, type]) => type === 'labels.changed')), 'bob\'s own pull matches');
  });

  test('R-SHARE-15 (5): GET /refs of the reply and a link target that names it give the stub for dave, in the snapshot\'s slim target too', async () => {
    const stub = { ref: `test:alpha:${sc.reply}`, board: 'alpha', id: sc.reply, status: 'message', stub: true };
    assert.deepEqual((await as('dave', 'GET', `/refs?ids=alpha:${sc.reply}`)).body.refs, [stub]);
    const root = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'blind/links2', text: 'to the reply' })).body.message.id;
    assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${root}/links`, { to: sc.reply })).status, 201);
    const links = (await as('dave', 'GET', `/boards/alpha/messages/${root}/links`)).body.links;
    assert.deepEqual(links[0].target, stub);
    const snap = (await as('dave', 'GET', '/boards/alpha/snapshot')).body;
    assert.deepEqual(snap.links.find((x) => x.from.endsWith(root)).target, stub);
    assert.equal((await as('alice', 'GET', `/boards/alpha/messages/${root}/links`)).body.links[0].target.stub, false);
  });

  test('R-SHARE-15 (7): a file that only the hidden reply references: dave gets 404 on GET and HEAD and 422 proof_missing_file on an attach or a proof item; alice reads it', async () => {
    assert.deepEqual(reason(await as('dave', 'GET', `/files/${sc.sha}`)), [404, 'route_not_found']);
    assert.equal((await as('dave', 'HEAD', `/files/${sc.sha}`)).status, 404);
    assert.equal((await as('alice', 'GET', `/files/${sc.sha}`)).status, 200);
    const fid = `file_${sc.sha}`;
    assert.deepEqual(reason(await as('dave', 'POST', '/boards/alpha/messages', { channel: 'blind/f', text: 'f', attachments: [{ id: fid }] })), [422, 'proof_missing_file']);
    const t = (await as('dave', 'POST', '/boards/alpha/tasks', { channel: 'blind/f', text: 't', claim: true })).body;
    for (const item of [{ kind: 'file', fileId: fid }, { kind: 'command', command: 'x', exitCode: 0, outputFileId: fid }]) {
      const r = await as('dave', 'POST', `/boards/alpha/tasks/${t.message.id}/complete`, { epoch: t.epoch, token: t.token, proof: [item] });
      assert.deepEqual(reason(r), [422, 'proof_missing_file'], item.kind);
    }
  });

  test('R-SHARE-15 (8), (10): search leaves the reply out for dave, with and without wide; dave\'s snapshot has no reply', async () => {
    for (const wide of ['', '&wide=true']) {
      assert.deepEqual((await as('dave', 'GET', `/search?q=needle${wide}`)).body.hits, [], wide);
      assert.equal((await as('alice', 'GET', `/search?q=needle${wide}`)).body.hits.length, 1, wide);
    }
    const ids = (await as('dave', 'GET', '/boards/alpha/snapshot')).body.messages.map((m) => m.id);
    assert.ok(ids.includes(sc.task));
    assert.equal(ids.includes(sc.reply), false);
    assert.ok((await as('alice', 'GET', '/boards/alpha/snapshot')).body.messages.some((m) => m.id === sc.reply));
  });

  test('R-SHARE-15, D-83: the reply stays hidden after a finish, a reopen and a new round, and a move to another board', async () => {
    assert.equal((await as('alice', 'POST', `/boards/alpha/tasks/${sc.task}/finish`, { outcome: 'failed', reason: 'again' })).status, 200);
    assert.equal((await as('alice', 'POST', `/boards/alpha/tasks/${sc.task}/reopen`, {})).status, 200);
    assert.deepEqual(reason(await as('dave', 'GET', `/boards/alpha/messages/${sc.reply}`)), [404, 'message_not_found']);
    assert.deepEqual((await as('dave', 'GET', `/boards/alpha/messages/${sc.task}`)).body.replies, []);
    assert.equal((await as('dave', 'POST', `/boards/alpha/messages/${sc.task}/move`, { to: 'beta' })).status, 200, 'a manager moves the thread with bob\'s reply in it');
    assert.deepEqual(reason(await as('dave', 'GET', `/boards/beta/messages/${sc.reply}`)), [404, 'message_not_found']);
    assert.deepEqual((await as('dave', 'GET', `/boards/beta/messages/${sc.task}`)).body.replies, []);
    assert.equal((await as('alice', 'GET', `/boards/beta/messages/${sc.reply}`)).status, 200);
    assert.deepEqual(reason(await as('dave', 'GET', `/boards/alpha/messages/${sc.reply}`)), [404, 'message_not_found'], 'not 409 message_moved: that would show it exists');
    // R-SHARE-15 (3) after the move: the task routes and the history on the old board, and the history on the new one
    // (dave may only read beta, so its write routes stop at 403 forbidden first).
    for (const [m, p, b] of [...taskCalls('alpha', sc.reply), ...taskCalls('beta', sc.reply).filter(([method]) => method === 'GET')]) {
      assert.deepEqual(reason(await as('dave', m, p, b)), [404, 'message_not_found'], `${m} ${p} after the move`);
    }
  });
});

describe('a hidden reply\'s waystone.origin (R-SHARE-15 (4), R-PROOF-11)', () => {
  test('R-SHARE-15 (4): a label filter on waystone.origin gives dave the same events for every machine, on boards= and ids=', async () => {
    await s.reset({ proofPolicy: { origins: ['server', 'client'] } });
    const id = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'blind/o', text: 't', participation: 'shared', blind: true, completion: 'owner' })).body.message.id;
    await as('bob', 'POST', `/boards/alpha/tasks/${id}/join`, {});
    const from = await head();
    const proof = [{ kind: 'command', command: 'make test', exitCode: 0, verified: true }];
    const done = await as('bob', 'POST', `/boards/alpha/tasks/${id}/complete`, { proof }, { headers: { 'Waystone-Machine': 'bobs-laptop' } });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const own = (await as('bob', 'GET', `/boards/alpha/messages/${id}`)).body.replies[0];
    assert.equal(own.labels['waystone.origin'], 'bobs-laptop', 'the label the filter would probe');
    const pulls = async (p, v) => Promise.all([`boards=alpha&after=${from}`, `ids=alpha:${id}&after=${from}`]
      .map(async (q) => (await as(p, 'GET', `/events?${q}&label=waystone.origin=${v}`)).body.events.map((e) => [e.cursor, e.type])));
    assert.deepEqual(await pulls('dave', 'bobs-laptop'), await pulls('dave', 'other-machine'));
    assert.deepEqual(await pulls('dave', 'bobs-laptop'), [[], []]);
    assert.ok((await pulls('bob', 'bobs-laptop')).every((evs) => evs.length > 0), 'bob\'s own pull matches');
  });
});

describe('ruling 1 and a blind all task (R-SHARE-15, R-SHARE-7)', () => {
  test('R-SHARE-15, ruling 1: a result made with another participation\'s credentials is the participant\'s: its person sees it, the request actor\'s person does not', async () => {
    await s.reset();
    const id = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'blind/r1', text: 't', participation: 'shared', blind: true, completion: 'owner' })).body.message.id;
    const d = (await as('dave', 'POST', `/boards/alpha/tasks/${id}/join`, {})).body;
    const c = await as('bob', 'POST', `/boards/alpha/tasks/${id}/complete`, { epoch: d.epoch, token: d.token, proof: [{ kind: 'url', url: 'https://ci.example.test/1' }] });
    assert.equal(c.status, 200);
    assert.equal(c.body.task.results[0].hidden, true, 'bob\'s own result body hides dave\'s result from bob');
    assert.deepEqual(reason(await as('bob', 'GET', `/boards/alpha/messages/${c.body.result}`)), [404, 'message_not_found']);
    assert.equal((await as('dave', 'GET', `/boards/alpha/messages/${c.body.result}`)).body.message.by, 'bob');
  });

  test('R-SHARE-15: the owner is a person: a task created by alice/claude shows the result to alice and to alice/other, not to dave', async () => {
    await s.reset();
    const id = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'blind/agent', text: 't', participation: 'shared', blind: true, completion: 'owner' }, { agent: 'claude' })).body.message.id;
    await as('bob', 'POST', `/boards/alpha/tasks/${id}/join`, {});
    const c = await as('bob', 'POST', `/boards/alpha/tasks/${id}/complete`, { proof: [{ kind: 'url', url: 'https://ci.example.test/1' }] });
    for (const [p, agent] of [['alice', undefined], ['alice', 'other']]) {
      const r = await as(p, 'GET', `/boards/alpha/messages/${id}`, undefined, { agent });
      assert.equal(r.body.task.results[0].outcome, 'completed', `${p}/${agent}`);
      assert.equal((await as(p, 'GET', `/boards/alpha/messages/${c.body.result}`, undefined, { agent })).status, 200);
    }
    assert.equal((await as('dave', 'GET', `/boards/alpha/messages/${id}`)).body.task.results[0].hidden, true);
  });

  test('R-SHARE-15, R-SHARE-7: a blind all task whose results all fail reads failed with "every result failed" for every reader, and task.failed carries it', async () => {
    await s.reset();
    const id = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'blind/all', text: 't', participation: 'shared', blind: true, completion: 'all' })).body.message.id;
    await as('bob', 'POST', `/boards/alpha/tasks/${id}/join`, {});
    await as('dave', 'POST', `/boards/alpha/tasks/${id}/join`, {});
    const h = await head();
    await as('bob', 'POST', `/boards/alpha/tasks/${id}/fail`, { reason: 'bob secret' });
    await as('dave', 'POST', `/boards/alpha/tasks/${id}/fail`, { reason: 'dave secret' });
    for (const p of ['alice', 'bob', 'dave']) {
      const v = (await as(p, 'GET', `/boards/alpha/messages/${id}`)).body.task;
      assert.deepEqual([v.state, v.reason], ['failed', 'every result failed'], p);
      const evs = (await as(p, 'GET', `/events?boards=alpha&after=${h}`)).body.events;
      assert.equal(evs.find((e) => e.type === 'task.failed').payload.reason, 'every result failed', p);
      assert.equal(JSON.stringify(evs).includes('secret'), false, 'no result reason in the events');
    }
  });
});
