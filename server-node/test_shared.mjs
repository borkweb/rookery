// test_shared.mjs — shared tasks over HTTP (R-SHARE-1 to R-SHARE-16, D-112): the create grammar, the view, join and
// its precedence, the holder operations on one participation, the completion rules, finish, the stops, the events and
// their messages, lapses, the cap, idempotency and held-claim records, break, and the other operations of the
// R-SHARE-13 table. The blind hiding of R-SHARE-15 is in test_blind.mjs, and the races in test_races.mjs.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { stateSql, stateSqlParams } from './lib/shared.mjs';
import { CONTROL, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const URL_PROOF = [{ kind: 'url', url: 'https://ci.example.test/run/1' }];
const as = (person, method, path, body, o = {}) => s.req(method, path, { person, agent: o.agent, key: o.key, body });
const create = (body, o = {}) => as(o.person ?? 'alice', 'POST', `/boards/${o.board ?? 'alpha'}/tasks`, { channel: o.channel ?? 'q/s', text: 'shared', ...body }, o);
const mk = async (body = {}, o = {}) => {
  const r = await create({ participation: 'shared', ...body }, o);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.message.id;
};
const op = (person, id, name, body = {}, o = {}) => as(person, 'POST', `/boards/${o.board ?? 'alpha'}/tasks/${id}/${name}`, body, o);
const read = (id, person = 'alice', board = 'alpha') => as(person, 'GET', `/boards/${board}/messages/${id}`);
const task = async (id, person = 'alice', board = 'alpha') => (await read(id, person, board)).body.task;
const head = async () => (await as('alice', 'GET', '/events/head')).body.cursor;
const pull = async (after, boards = 'alpha', person = 'alice') => (await as(person, 'GET', `/events?boards=${boards}&after=${after}`)).body.events;
const advance = (ms) => s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms } });
const reason = (r) => [r.status, r.body?.reason ?? null];
const types = (evs) => evs.map((e) => e.type);
const labelOf = (e) => e.message?.labels['board.task'];
const complete = (person, id, o = {}, body = {}) => op(person, id, 'complete', { proof: URL_PROOF, ...body }, o);
const single = async () => (await create({})).body.message.id;

const SINGLE_KEYS = ['state', 'owner', 'for', 'needs', 'claim', 'leaseMs', 'result', 'reason', 'blockKind', 'requireVerified'];
const SHARED_KEYS = [...SINGLE_KEYS, 'participation', 'max', 'completion', 'blind', 'participants', 'results'];

describe('create and the view (R-SHARE-2, R-SHARE-3)', () => {
  before(() => s.reset());

  test('R-SHARE-2, D-74: with participation shared, a completion outside the grammar, a max out of range and a non-boolean blind get 400 usage; the edges pass', async () => {
    const bad = [
      { completion: 'quorum:0' }, { completion: 'quorum:101' }, { completion: 'quorum:01' }, { completion: 'quorum:2x' },
      { completion: 'quorum:1\n' }, { completion: 'all\n' }, { completion: 'some' }, { completion: 'quorum:' }, { completion: 'quorum:１' },
      { completion: 7 }, { max: 0 }, { max: 101 }, { max: 1.5 }, { max: '2' }, { max: true }, { blind: 'yes' }, { blind: 1 },
    ];
    for (const b of bad) assert.deepEqual(reason(await create({ participation: 'shared', ...b })), [400, 'usage'], JSON.stringify(b));
    assert.deepEqual(reason(await create({ participation: 'many' })), [400, 'usage']);
    for (const b of [{ completion: 'quorum:1' }, { completion: 'quorum:100' }, { max: 1 }, { max: 100 }, { completion: 'all' }, { completion: 'owner' }]) {
      const r = await create({ participation: 'shared', ...b });
      assert.equal(r.status, 201, JSON.stringify(b));
      for (const [k, v] of Object.entries(b)) assert.equal(r.body.task[k], v);
    }
  });

  test('R-SHARE-2, D-73: without participation shared, max 0, completion bogus and blind "x" give 201 and a single task with the 10 keys of 0.2.0', async () => {
    for (const p of [undefined, null, 'single']) {
      const r = await create({ participation: p, max: 0, completion: 'bogus', blind: 'x' });
      assert.equal(r.status, 201);
      assert.deepEqual(Object.keys(r.body.task), SINGLE_KEYS);
    }
  });

  test('R-SHARE-3: a shared view adds the six keys; max null when absent or null; claim null; a checkout participant carries checkout: true and no token', async () => {
    const r = await create({ participation: 'shared', max: 2, completion: 'quorum:3' });
    assert.deepEqual(Object.keys(r.body.task), SHARED_KEYS);
    assert.deepEqual([r.body.task.participation, r.body.task.max, r.body.task.completion, r.body.task.blind, r.body.task.participants, r.body.task.results], ['shared', 2, 'quorum:3', false, [], []]);
    for (const max of [undefined, null]) assert.equal((await create({ participation: 'shared', max })).body.task.max, null);
    const id = r.body.message.id;
    const j = await op('bob', id, 'join', { checkout: true });
    assert.equal(j.status, 200);
    assert.equal(j.body.checkout, true);
    const v = await task(id);
    assert.equal(v.claim, null);
    assert.deepEqual(v.participants, [{ by: 'bob', epoch: 1, until: j.body.until, checkout: true }]);
    assert.ok(!JSON.stringify(v).includes(j.body.token), 'no token in the view');
    assert.deepEqual(Object.keys(j.body), ['ref', 'message', 'task', 'epoch', 'token', 'until', 'leaseMs', 'checkout', 'cursor']);
  });

  test('R-SHARE-3, D-112: an entry of results carries its reason only in the thread read and the snapshot record; the task\'s own reason is in every view', async () => {
    const id = await mk({ completion: 'owner' }, { channel: 'reasons/x' });
    await op('bob', id, 'join');
    const f = await op('bob', id, 'fail', { reason: 'no luck' });
    const bare = { by: 'bob', epoch: 1, at: f.body.task.results[0].at, outcome: 'failed', result: null };
    assert.deepEqual(f.body.task.results, [bare], 'the fail result');
    assert.deepEqual((await read(id)).body.task.results, [{ ...bare, reason: 'no luck' }], 'the thread read');
    const snap = (await as('alice', 'GET', '/boards/alpha/snapshot?limit=500')).body;
    assert.deepEqual(snap.tasks.find((x) => x.ref.endsWith(id)).task.results, [{ ...bare, reason: 'no luck' }], 'the snapshot record');
    assert.deepEqual((await as('alice', 'GET', '/boards/alpha/tasks?channel=reasons/x')).body.tasks[0].task.results, [bare], 'the task list');
    assert.deepEqual((await as('alice', 'GET', `/refs?ids=alpha:${id}`)).body.refs[0].task.results, [bare], 'refs');
    const root = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'reasons/l', text: 'l' })).body.message.id;
    await as('alice', 'POST', `/boards/alpha/messages/${root}/links`, { to: id });
    assert.deepEqual((await read(root)).body.links[0].target.task.results, [bare], 'a link target in a thread read');
    const fin = await op('alice', id, 'finish', { outcome: 'failed', reason: 'done' });
    assert.deepEqual([fin.body.task.reason, fin.body.task.results], ['done', [bare]]);
    assert.equal((await as('alice', 'GET', '/boards/alpha/tasks?channel=reasons/x')).body.tasks[0].task.reason, 'done');
    assert.equal((await read(id)).body.task.reason, 'done');
  });

  test('R-SHARE-2: claim: true on a shared create joins the creator\'s actor', async () => {
    const r = await create({ participation: 'shared', claim: true, max: 1 });
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.epoch, r.body.task.state, r.body.task.claim, r.body.task.participants.map((p) => p.by)], [1, 'claimed', null, ['alice']]);
    assert.match(r.body.token, /^[0-9a-f]{32}$/);
  });
});

describe('join and claim (R-SHARE-4, R-SHARE-5)', () => {
  before(() => s.reset());

  test('R-SHARE-4: precedence: message_not_found, task_not_shared (a finished single task too), task_finished, task_waiting, task_claimed, task_full or task_claimed for a claim, then task_assigned', async () => {
    assert.deepEqual(reason(await op('bob', 'msg_0000000000nonexist', 'join')), [404, 'message_not_found']);
    const s1 = await single();
    assert.deepEqual(reason(await op('alice', s1, 'cancel', { reason: 'gone' })), [200, null]);
    assert.deepEqual(reason(await op('bob', s1, 'join')), [409, 'task_not_shared'], 'task_not_shared before task_finished');
    const open = await single();
    const waiting = await mk({ needs: [open] });
    assert.deepEqual(reason(await op('alice', waiting, 'cancel', { reason: 'x' })), [200, null]);
    assert.deepEqual(reason(await op('bob', waiting, 'join')), [409, 'task_finished'], 'task_finished before task_waiting');
    assert.deepEqual(reason(await op('bob', await mk({ needs: [open] }), 'join')), [409, 'task_waiting']);
    const one = await mk({ max: 1, for: 'bob' });
    assert.deepEqual(reason(await op('bob', one, 'join')), [200, null]);
    assert.deepEqual(reason(await op('bob', one, 'join')), [409, 'task_claimed'], 'task_claimed before task_full');
    assert.deepEqual(reason(await op('dave', one, 'join')), [409, 'task_full'], 'a stranger whom for excludes, on a full task, gets task_full');
    assert.deepEqual(reason(await op('dave', one, 'claim')), [409, 'task_claimed'], 'a claim gets task_claimed where a join gets task_full');
    assert.deepEqual(reason(await op('dave', await mk({ for: 'bob' }), 'join')), [403, 'task_assigned']);
    const owner = await mk({ completion: 'owner' });
    await op('bob', owner, 'join');
    assert.equal((await complete('bob', owner)).status, 200);
    assert.deepEqual(reason(await op('bob', owner, 'join')), [409, 'task_claimed'], 'a result in this round');
  });

  test('R-SHARE-4, R-SHARE-5: max 2: two joins, distinct epochs; ready until full; claim on a shared task joins; claim-ready never picks it', async () => {
    const id = await mk({ max: 2 }, { channel: 'only/shared' });
    const b = await op('bob', id, 'join');
    assert.deepEqual([b.body.epoch, b.body.task.state], [1, 'ready']);
    const listed = async () => (await as('alice', 'GET', '/boards/alpha/tasks?channel=only/shared&state=ready')).body.tasks.length;
    assert.equal(await listed(), 1);
    const d = await op('dave', id, 'claim');
    assert.deepEqual([d.status, d.body.epoch, d.body.task.state, d.body.task.claim], [200, 2, 'claimed', null]);
    assert.equal(await listed(), 0);
    assert.deepEqual(reason(await as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'only/shared' })), [409, 'nothing_ready']);
    const ready = await mk({}, { channel: 'only/ready' });
    assert.deepEqual(reason(await as('bob', 'POST', '/boards/alpha/tasks/claim-ready', { channel: 'only/ready' })), [409, 'nothing_ready'], 'a ready shared task with no participant is not picked either');
    assert.equal((await task(ready)).state, 'ready');
  });

  test('R-SHARE-4, D-112: with no max, 100 actors join; the 101st join gets task_full and its claim task_claimed', async () => {
    const id = await mk();
    for (let i = 0; i < 100; i++) assert.equal((await op('bob', id, 'join', {}, { agent: `a${i}` })).status, 200, `join ${i}`);
    assert.deepEqual(reason(await op('bob', id, 'join', {}, { agent: 'late' })), [409, 'task_full']);
    assert.deepEqual(reason(await op('bob', id, 'claim', {}, { agent: 'late' })), [409, 'task_claimed']);
    assert.equal((await task(id)).state, 'claimed');
  });

  test('R-SHARE-5, D-112: 100 failed results with no active participation: claimed, listed by state=claimed and not ready, and a join gets task_full', async () => {
    const id = await mk({ completion: 'owner' }, { channel: 'cap/results' });
    for (let i = 0; i < 100; i++) {
      assert.equal((await op('bob', id, 'join', {}, { agent: `r${i}` })).status, 200);
      assert.equal((await op('bob', id, 'fail', { reason: `no ${i}` }, { agent: `r${i}` })).status, 200);
    }
    const v = await task(id);
    assert.deepEqual([v.state, v.participants.length, v.results.length], ['claimed', 0, 100]);
    const list = async (st) => (await as('alice', 'GET', `/boards/alpha/tasks?channel=cap/results&state=${st}`)).body.tasks.length;
    assert.deepEqual([await list('ready'), await list('claimed')], [0, 1]);
    assert.deepEqual(reason(await op('dave', id, 'join')), [409, 'task_full']);
    assert.equal((await op('alice', id, 'finish', { outcome: 'failed', reason: 'enough' })).status, 200, 'the owner finishes it');
  });

  test('R-SHARE-4: a join with leaseMs sets the task\'s lease, as a claim does; a rejoin after a leave is a new epoch', async () => {
    const id = await mk();
    const j = await op('bob', id, 'join', { leaseMs: 60000 });
    assert.deepEqual([j.body.leaseMs, j.body.task.leaseMs], [60000, 60000]);
    assert.equal((await op('bob', id, 'release')).status, 200);
    assert.equal((await op('bob', id, 'join')).body.epoch, 2);
  });
});

describe('holder operations on one participation (R-SHARE-6)', () => {
  before(() => s.reset());

  test('R-SHARE-6, R-CLAIM-3, ruling 1: the epoch and token of any participation, never the actor; the result is the participant\'s and the reply the actor\'s', async () => {
    const id = await mk({ completion: 'owner' });
    const b = (await op('bob', id, 'join')).body;
    const d = (await op('dave', id, 'join')).body;
    assert.equal((await op('bob', id, 'renew', { epoch: b.epoch, token: b.token })).status, 200, 'the first joiner\'s token is checked against his participation (M5)');
    const r = await op('bob', id, 'renew', { epoch: d.epoch, token: d.token, leaseMs: 120000 });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.epoch, (await task(id)).participants.find((p) => p.by === 'dave').until], [2, r.body.until]);
    assert.deepEqual(reason(await op('bob', id, 'renew', { epoch: d.epoch, token: b.token })), [409, 'claim_lost'], 'the token of another participation');
    assert.deepEqual(reason(await op('bob', id, 'renew', { epoch: 9 })), [409, 'claim_lost']);
    const c = await complete('bob', id, {}, { epoch: d.epoch, token: d.token, result: 'for dave' });
    assert.equal(c.status, 200);
    const v = await task(id);
    assert.deepEqual(v.results.map((x) => [x.by, x.epoch, x.outcome]), [['dave', 2, 'completed']]);
    assert.equal((await read(c.body.result)).body.message.by, 'bob', 'the reply is the request actor\'s');
    assert.deepEqual(reason(await op('dave', id, 'renew')), [409, 'claim_not_held'], 'the participant\'s record ended');
    assert.equal((await op('bob', id, 'renew')).status, 200, 'bob\'s own record still names his participation');
    assert.deepEqual(reason(await op('bob', id, 'block', { reason: 'r' })), [409, 'task_state'], 'block after valid holder checks');
    assert.deepEqual(reason(await op('dave', id, 'block', { reason: 'r' })), [409, 'claim_not_held'], 'the holder checks come first');
  });

  test('R-SHARE-6, D-112: a shared fail reason over 1,000 code points is 400 usage right after message_not_found, and the participation stays active; 1,000 passes', async () => {
    const id = await mk({ completion: 'owner' });
    await op('bob', id, 'join');
    const long = 'é'.repeat(1001);
    assert.deepEqual(reason(await op('bob', 'msg_0000000000nonexist', 'fail', { reason: long })), [404, 'message_not_found']);
    assert.deepEqual(reason(await op('bob', id, 'fail', { reason: long })), [400, 'usage']);
    assert.equal((await task(id)).participants.length, 1);
    await op('alice', id, 'cancel', { reason: 'x' });
    assert.deepEqual(reason(await op('bob', id, 'fail', { reason: long })), [400, 'usage'], 'before task_finished');
    const other = await mk({ completion: 'owner' });
    await op('bob', other, 'join');
    assert.equal((await op('bob', other, 'fail', { reason: 'é'.repeat(1000) })).status, 200);
    const s1 = await single();
    await op('bob', s1, 'claim');
    assert.equal((await op('bob', s1, 'fail', { reason: long })).status, 200, 'a single task keeps 10,000');
  });
});

describe('completion rules (R-SHARE-7)', () => {
  before(() => s.reset());

  test('R-SHARE-7: any: a failed result leaves the task open; the first completed result completes it', async () => {
    const id = await mk({ max: 3 });
    await op('bob', id, 'join');
    await op('dave', id, 'join');
    assert.equal((await op('bob', id, 'fail', { reason: 'no' })).body.task.state, 'ready');
    const c = await complete('dave', id);
    assert.deepEqual([c.body.task.state, c.body.task.result], ['completed', c.body.result]);
  });

  test('R-SHARE-7: quorum:2 counts completed results of this round only', async () => {
    const id = await mk({ completion: 'quorum:2' });
    for (const p of ['alice', 'bob', 'dave']) await op(p, id, 'join');
    await op('alice', id, 'fail', { reason: 'no' });
    assert.equal((await complete('bob', id)).body.task.state, 'ready', 'a failed result does not count');
    assert.equal((await op('alice', id, 'finish', { outcome: 'failed', reason: 'restart' })).status, 200);
    assert.equal((await op('alice', id, 'reopen')).body.task.state, 'ready');
    await op('bob', id, 'join');
    await op('dave', id, 'join');
    assert.equal((await complete('bob', id)).body.task.state, 'ready', 'the last round\'s result does not count');
    const c = await complete('dave', id);
    assert.deepEqual([c.body.task.state, c.body.task.result], ['completed', c.body.result], 'the 2nd completed result of the round');
  });

  test('R-SHARE-7: all: a leaver before the first result never counts; the last result completes with the latest completed reply', async () => {
    const id = await mk({ completion: 'all', max: 3 });
    for (const p of ['alice', 'bob', 'dave']) await op(p, id, 'join');
    assert.equal((await op('alice', id, 'release')).body.task.state, 'ready');
    const b = await complete('bob', id);
    assert.equal(b.body.task.state, 'claimed', 'the first result closes joins');
    const d = await complete('dave', id);
    assert.deepEqual([d.body.task.state, d.body.task.result], ['completed', d.body.result]);
  });

  test('R-SHARE-7: all where every result fails: failed with the last reason; blind: every result failed', async () => {
    for (const [blind, want] of [[false, 'second'], [true, 'every result failed']]) {
      const id = await mk({ completion: 'all', max: 2, blind });
      await op('bob', id, 'join');
      await op('dave', id, 'join');
      await op('bob', id, 'fail', { reason: 'first' });
      const r = await op('dave', id, 'fail', { reason: 'second' });
      assert.deepEqual([r.body.task.state, r.body.task.reason], ['failed', want]);
    }
  });

  test('R-SHARE-7: owner never completes on its own; quorum:2 whose for names one actor stays open until its owner finishes it', async () => {
    const id = await mk({ completion: 'owner' });
    await op('bob', id, 'join');
    assert.equal((await complete('bob', id)).body.task.state, 'ready');
    const q = await mk({ completion: 'quorum:2', for: 'bob/one' });
    await op('bob', q, 'join', {}, { agent: 'one' });
    assert.equal((await complete('bob', q, { agent: 'one' })).body.task.state, 'ready');
    assert.deepEqual(reason(await op('bob', q, 'join', {}, { agent: 'one' })), [409, 'task_claimed']);
    assert.equal((await op('alice', q, 'finish', { outcome: 'completed' })).body.task.state, 'completed');
  });
});

describe('finish and the stops (R-SHARE-8, R-SHARE-9)', () => {
  before(() => s.reset());

  test('R-SHARE-8: precedence: arguments first (a single task too), then message_not_found, task_not_shared, task_finished, task_state, task_not_owned', async () => {
    const none = 'msg_0000000000nonexist';
    for (const body of [{}, { outcome: 'done' }, { outcome: 'failed' }, { outcome: 'failed', reason: '' }, { outcome: 'failed', reason: 'x'.repeat(1001) }]) {
      assert.deepEqual(reason(await op('alice', none, 'finish', body)), [400, 'usage'], JSON.stringify(body).slice(0, 60));
    }
    assert.deepEqual(reason(await op('alice', none, 'finish', { outcome: 'completed' })), [404, 'message_not_found']);
    const s1 = await single();
    await op('alice', s1, 'cancel', { reason: 'x' });
    assert.deepEqual(reason(await op('alice', s1, 'finish', { outcome: 'completed' })), [409, 'task_not_shared']);
    const gone = await mk();
    await op('alice', gone, 'cancel', { reason: 'x' });
    assert.deepEqual(reason(await op('bob', gone, 'finish', { outcome: 'completed' })), [409, 'task_finished']);
    const id = await mk({ completion: 'owner' });
    assert.deepEqual(reason(await op('bob', id, 'finish', { outcome: 'completed' })), [409, 'task_state'], 'a stranger with no result: task_state, not 403');
    assert.deepEqual(reason(await op('bob', id, 'finish', { outcome: 'failed', reason: 'x' })), [403, 'task_not_owned']);
    assert.equal((await op('alice', id, 'finish', { outcome: 'failed', reason: 'x'.repeat(1000) })).status, 200);
    const m = await mk({ completion: 'owner' });
    assert.equal((await op('dave', m, 'finish', { outcome: 'failed', reason: 'manage' })).status, 200, 'manage finishes');
  });

  test('R-SHARE-8: completed takes the latest completed result; a reason with completed is ignored', async () => {
    const id = await mk({ completion: 'owner' });
    for (const p of ['alice', 'bob', 'dave']) await op(p, id, 'join');
    const first = await complete('bob', id);
    await op('alice', id, 'fail', { reason: 'no' });
    const latest = await complete('dave', id);
    const f = await op('alice', id, 'finish', { outcome: 'completed', reason: 'ignored' });
    assert.deepEqual([f.body.task.state, f.body.task.result, f.body.task.reason], ['completed', latest.body.result, null]);
    assert.notEqual(first.body.result, latest.body.result);
  });

  test('R-SHARE-9, R-SHARE-10, R-NEEDS-3: finish: task.completed, the stops oldest first, then the waiters\' task.ready; the stopped holder gets task_finished; every record ends', async () => {
    const id = await mk({ completion: 'owner' });
    await op('bob', id, 'join');
    const d = (await op('dave', id, 'join')).body;
    await op('alice', id, 'join');
    await complete('bob', id);
    const w = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'waits', needs: [`alpha:${id}`] })).body.message.id;
    const h = await head();
    assert.equal((await op('alice', id, 'finish', { outcome: 'completed' })).status, 200);
    const evs = await pull(h, 'alpha,beta');
    assert.deepEqual(evs.map((e) => [e.type, e.payload.by ?? null, e.board]), [
      ['task.completed', null, 'alpha'], ['task.stopped', 'dave', 'alpha'], ['task.stopped', 'alice', 'alpha'], ['task.ready', null, 'beta'],
    ]);
    assert.deepEqual(evs[1].payload, { by: 'dave', epoch: d.epoch });
    assert.equal((await task(w, 'alice', 'beta')).state, 'ready');
    assert.deepEqual(reason(await complete('dave', id)), [409, 'task_finished']);
    assert.deepEqual(reason(await op('dave', id, 'renew', { epoch: d.epoch, token: d.token })), [409, 'task_finished']);
    assert.equal(Number(s.app.store.get('SELECT COUNT(*) AS n FROM held_claims WHERE task = ?', id).n), 0);
  });

  test('R-SHARE-8, R-LEASE-2: a finish records the lapses of its waiters\' boards first', async () => {
    const id = await mk({ completion: 'owner' });
    await op('bob', id, 'join');
    await complete('bob', id);
    const w = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'waits', needs: [`alpha:${id}`] })).body.message.id;
    const held = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'held' })).body.message.id;
    assert.equal((await op('carol', held, 'claim', { leaseMs: 60000 }, { board: 'beta' })).status, 200);
    await advance(61000);
    const h = await head();
    assert.equal((await op('alice', id, 'finish', { outcome: 'completed' })).status, 200);
    assert.deepEqual((await pull(h, 'alpha,beta')).map((e) => [e.type, e.message?.id ?? null]), [
      ['task.expired', held], ['task.ready', held], ['task.completed', id], ['task.ready', w],
    ]);
  });

  test('R-SHARE-9: cancel stops every active participation after task.canceled', async () => {
    const id = await mk();
    await op('bob', id, 'join');
    await op('dave', id, 'join');
    const h = await head();
    await op('alice', id, 'cancel', { reason: 'x' });
    assert.deepEqual((await pull(h)).map((e) => [e.type, e.payload.by ?? null]), [['task.canceled', null], ['task.stopped', 'bob'], ['task.stopped', 'dave']]);
  });
});

describe('events and their messages (R-SHARE-10, D-80)', () => {
  before(() => s.reset());

  test('R-SHARE-10: a filling join: task.joined still says ready, then labels.changed to claimed', async () => {
    const id = await mk({ max: 2 });
    await op('bob', id, 'join');
    const h = await head();
    await op('dave', id, 'join');
    const evs = await pull(h);
    assert.deepEqual(evs.map((e) => [e.type, labelOf(e)]), [['task.joined', 'ready'], ['labels.changed', 'claimed']]);
    assert.deepEqual(evs[1].payload, { set: { 'board.task': 'claimed' }, unset: [] });
  });

  test('R-SHARE-10: release is task.left, with task.ready only when a claimed task takes joins again', async () => {
    const id = await mk({ max: 2 });
    await op('bob', id, 'join');
    let h = await head();
    await op('bob', id, 'release');
    assert.deepEqual(types(await pull(h)), ['task.left'], 'it was ready: no task.ready');
    await op('bob', id, 'join');
    await op('dave', id, 'join');
    h = await head();
    await op('dave', id, 'release');
    const evs = await pull(h);
    assert.deepEqual(evs.map((e) => [e.type, labelOf(e)]), [['task.left', 'claimed'], ['task.ready', 'ready']]);
  });

  test('R-SHARE-10: under all, the first result with participants left: task.result says the old label, then labels.changed; no labels.changed when the label does not change', async () => {
    const id = await mk({ completion: 'all', max: 3 });
    await op('bob', id, 'join');
    await op('dave', id, 'join');
    let h = await head();
    await complete('bob', id);
    let evs = await pull(h);
    assert.deepEqual(evs.map((e) => [e.type, labelOf(e) ?? null]), [['message.posted', null], ['task.result', 'ready'], ['labels.changed', 'claimed']]);
    assert.deepEqual(Object.keys(evs[1].payload), ['by', 'epoch', 'outcome', 'result']);
    const full = await mk({ completion: 'all', max: 2 });
    await op('bob', full, 'join');
    await op('dave', full, 'join');
    h = await head();
    await complete('bob', full);
    evs = await pull(h);
    assert.deepEqual(types(evs), ['message.posted', 'task.result']);
  });

  test('D-80: a copy that folds only the 0.2.0 event types ends with the board.task label of a thread read', async () => {
    const start = await head();
    const id = await mk({ completion: 'all', max: 2 });
    const steps = [
      () => op('bob', id, 'join'), () => op('dave', id, 'join'), () => op('dave', id, 'release'), () => op('dave', id, 'join'),
      () => op('bob', id, 'fail', { reason: 'no' }), () => op('dave', id, 'fail', { reason: 'no' }), () => op('alice', id, 'reopen'), () => op('bob', id, 'join'),
      () => op('dave', id, 'join'), () => complete('bob', id), () => op('dave', id, 'release'),
    ];
    const OLD = new Set(['labels.changed', 'task.ready', 'task.completed', 'task.failed', 'task.canceled', 'task.reopened', 'task.needs', 'task.created', 'task.claimed', 'task.expired']);
    for (const [i, step] of steps.entries()) {
      const r = await step();
      assert.ok(r.status < 300, `step ${i}: ${JSON.stringify(r.body)}`);
      let label = null;
      for (const e of await pull(start)) if (OLD.has(e.type) && e.message?.id === id) label = labelOf(e);
      assert.equal(label, (await read(id)).body.message.labels['board.task']);
    }
  });
});

describe('lapses (R-SHARE-11, R-SHARE-3)', () => {
  before(() => s.reset());

  test('R-SHARE-11, R-SHARE-3: a lapse on a ready task shows at once with no write, and the next write records it once in the participant\'s name, with no follow-up', async () => {
    const id = await mk({ max: 3 });
    await op('bob', id, 'join', { leaseMs: 60000 });
    await op('dave', id, 'join', { leaseMs: 600000 });
    await advance(61000);
    const h = await head();
    const v = await task(id);
    assert.deepEqual([v.state, v.participants.map((p) => p.by)], ['ready', ['dave']]);
    assert.equal(await head(), h, 'the read wrote nothing');
    await as('alice', 'POST', '/boards/alpha/messages', { channel: 'chat', text: 'hi' });
    const evs = await pull(h);
    assert.deepEqual(evs.map((e) => [e.type, e.actor]), [['task.expired', 'bob'], ['message.posted', 'alice']]);
    assert.deepEqual(evs[0].payload, { by: 'bob', epoch: 1 });
    assert.deepEqual(reason(await op('bob', id, 'renew')), [409, 'claim_lost'], 'the lapse keeps the record');
    assert.equal((await op('dave', id, 'renew')).status, 200, 'a lapse of one participation never ends another');
    const again = await op('bob', id, 'join');
    assert.equal(again.body.epoch, 3);
    assert.equal((await op('bob', id, 'renew')).status, 200, 'the rejoin moved the record to the new epoch');
  });

  test('R-SHARE-11, ruling 12: two lapses under all in one sweep, in until order: the task completes at the second, in its participant\'s name, and readies a waiter on another board', async () => {
    const id = await mk({ completion: 'all', max: 3 });
    await op('bob', id, 'join', {}, { agent: 'a' });
    await op('bob', id, 'join', { leaseMs: 60000 }, { agent: 'b' });
    await op('bob', id, 'join', { leaseMs: 90000 }, { agent: 'c' });
    const c = await complete('bob', id, { agent: 'a' });
    const w = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'waits', needs: [`alpha:${id}`] })).body.message.id;
    await advance(100000);
    const h = await head();
    const v = await task(id);
    assert.deepEqual([v.state, v.result, v.participants], ['completed', c.body.result, []]);
    assert.equal((await read(id)).body.message.labels['board.task'], 'completed');
    assert.equal((await task(w, 'alice', 'beta')).state, 'waiting', 'waiters stay waiting until a write records the lapse');
    assert.equal(await head(), h);
    await as('alice', 'POST', '/boards/alpha/messages', { channel: 'chat', text: 'hi' });
    const evs = await pull(h, 'alpha,beta');
    assert.deepEqual(evs.map((e) => [e.type, e.actor, labelOf(e) ?? null]), [
      ['task.expired', 'bob/b', 'claimed'], ['task.expired', 'bob/c', 'completed'], ['task.completed', 'bob/c', 'completed'],
      ['task.ready', 'bob/c', 'ready'], ['message.posted', 'alice', null],
    ]);
    assert.equal((await task(w, 'alice', 'beta')).state, 'ready');
  });

  test('R-SHARE-3, R-NEEDS-2: a need check uses the stored state: a waiter of an all task that reads completed after a lapse is created waiting, and readied by the write that records the lapse', async () => {
    const id = await mk({ completion: 'all' });
    await op('bob', id, 'join', {}, { agent: 'a' });
    await op('bob', id, 'join', { leaseMs: 60000 }, { agent: 'b' });
    await complete('bob', id, { agent: 'a' });
    await advance(61000);
    assert.equal((await task(id)).state, 'completed', 'the lazy state');
    const w = await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'waits', needs: [`alpha:${id}`] });
    assert.deepEqual([w.status, w.body.task.state], [201, 'waiting']);
    const v = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'later' })).body.message.id;
    const set = await op('alice', v, 'needs', { needs: [`alpha:${id}`] }, { board: 'beta' });
    assert.deepEqual([set.status, set.body.task.state], [200, 'waiting'], 'setting the need on a ready task');
    await as('alice', 'POST', '/boards/alpha/messages', { channel: 'chat', text: 'hi' });
    assert.equal((await task(w.body.message.id, 'alice', 'beta')).state, 'ready');
    assert.equal((await task(v, 'alice', 'beta')).state, 'ready');
  });

  test('R-SHARE-3, R-INBOX-1: the inbox\'s stuck items use the stored state: a waiter of an all task that reads failed after a lapse is stuck only once a write records it', async () => {
    const f = await mk({ completion: 'all' });
    await op('bob', f, 'join');
    await op('dave', f, 'join', { leaseMs: 60000 });
    await op('bob', f, 'fail', { reason: 'broke' });
    const w = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'waits', needs: [`alpha:${f}`] })).body.message.id;
    await advance(61000);
    assert.equal((await task(f)).state, 'failed', 'the lazy state');
    const stuck = async () => (await as('alice', 'GET', '/inbox')).body.items.filter((i) => i.type === 'stuck').map((i) => i.id.split(':').at(-1));
    assert.deepEqual(await stuck(), []);
    await as('alice', 'POST', '/boards/alpha/messages', { channel: 'chat', text: 'hi' });
    assert.deepEqual(await stuck(), [w]);
  });

  test('R-SHARE-4, R-SHARE-12, R-LEASE-2: a join counts the active participations inside its own step, after the lapses are recorded: a lapsed seat of a full task is free', async () => {
    // M35: a join that counted the participations before its write step (when it read its arguments) would still see
    // bob's lapsed participation as active, and answer task_full.
    const id = await mk({ max: 1 });
    await op('bob', id, 'join', { leaseMs: 60000 });
    assert.deepEqual(reason(await op('dave', id, 'join')), [409, 'task_full']);
    await advance(61000);
    const j = await op('dave', id, 'join');
    assert.equal(j.status, 200, JSON.stringify(j.body));
    assert.deepEqual(j.body.task.participants.map((p) => p.by), ['dave']);
    assert.equal((await op('alice', id, 'cancel', { reason: 'done' })).status, 200, 'no participation left to lapse in a later test');
  });

  test('R-SHARE-11, R-LEASE-2: a sweep\'s lapse that completes an all task records the lapses of its waiters\' boards first', async () => {
    const id = await mk({ completion: 'all' });
    await op('bob', id, 'join', {}, { agent: 'a' });
    await op('bob', id, 'join', { leaseMs: 90000 }, { agent: 'b' });
    await complete('bob', id, { agent: 'a' });
    const w = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'waits', needs: [`alpha:${id}`] })).body.message.id;
    const held = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 'w', text: 'held' })).body.message.id;
    assert.equal((await op('carol', held, 'claim', { leaseMs: 60000 }, { board: 'beta' })).status, 200);
    await advance(100000);
    const h = await head();
    assert.equal((await as('alice', 'POST', '/boards/alpha/messages', { channel: 'chat', text: 'hi' })).status, 201);
    assert.deepEqual((await pull(h, 'alpha,beta')).map((e) => [e.type, e.board, e.actor]), [
      ['task.expired', 'beta', 'carol'], ['task.ready', 'beta', 'carol'],
      ['task.expired', 'alpha', 'bob/b'], ['task.completed', 'alpha', 'bob/b'], ['task.ready', 'beta', 'bob/b'],
      ['message.posted', 'alpha', 'alice'],
    ]);
    assert.equal((await task(w, 'alice', 'beta')).state, 'ready');
  });

  test('R-SHARE-3: under all, a lapse with no result in the round reads ready, not finished; a lapse after a failed result reads failed with its reason', async () => {
    const id = await mk({ completion: 'all' });
    await op('bob', id, 'join', { leaseMs: 60000 });
    const f = await mk({ completion: 'all' });
    await op('bob', f, 'join');
    await op('dave', f, 'join', { leaseMs: 60000 });
    await op('bob', f, 'fail', { reason: 'broke' });
    await advance(61000);
    assert.deepEqual([(await task(id)).state, (await task(f)).state, (await task(f)).reason], ['ready', 'failed', 'broke']);
  });

  test('R-SHARE-11, R-LEASE-5: a waiting pull of a person who cannot read the waiter\'s board records a lapse that finishes the task, and readies the waiter there; it shows only its own board', async () => {
    const id = await mk({ completion: 'all' }, { board: 'beta' });
    await op('carol', id, 'join', {}, { board: 'beta', agent: 'a' });
    await op('carol', id, 'join', { leaseMs: 60000 }, { board: 'beta', agent: 'b' });
    await complete('carol', id, { board: 'beta', agent: 'a' });
    const w = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'w', text: 'waits', needs: [`beta:${id}`] })).body.message.id;
    await advance(61000);
    const h = await head();
    const r = await as('carol', 'GET', `/events?boards=beta&after=${h}&wait=2000`);
    assert.deepEqual(r.body.events.map((e) => [e.type, e.board]), [['task.expired', 'beta'], ['task.completed', 'beta']]);
    assert.equal((await task(w)).state, 'ready');
    assert.deepEqual((await pull(h, 'alpha')).map((e) => [e.type, e.actor]), [['task.ready', 'carol/b']]);
  });

  test('R-SHARE-3: the lazy state filter in SQL agrees with the view in every state the lapses give', async () => {
    const ids = [];
    const make = async (body, joins) => {
      const id = await mk(body, { channel: 'agree' });
      for (const [agent, j] of joins) {
        await op('bob', id, 'join', { leaseMs: j.lease ?? 3600000 }, { agent });
        if (j.result === 'completed') await complete('bob', id, { agent });
        if (j.result === 'failed') await op('bob', id, 'fail', { reason: `r-${agent}` }, { agent });
      }
      ids.push(id);
    };
    const short = { lease: 60000 };
    await make({ completion: 'all' }, [['a', { result: 'completed' }], ['b', short]]);
    await make({ completion: 'all' }, [['a', { result: 'failed' }], ['b', short]]);
    await make({ completion: 'all', blind: true }, [['a', { result: 'failed' }], ['b', short]]);
    await make({ completion: 'all' }, [['a', short]]);
    await make({ completion: 'all', max: 2 }, [['a', short], ['b', {}]]);
    await make({ max: 2 }, [['a', short], ['b', {}]]);
    await make({ max: 1 }, [['a', short]]);
    await make({ max: 2 }, [['a', {}], ['b', {}]]);
    await make({ completion: 'owner' }, [['a', { result: 'failed' }]]);
    await advance(61000);
    const sql = `SELECT id, ${stateSql('t')} AS s FROM tasks t WHERE t.id IN (${ids.map(() => '?').join(', ')})`;
    const rows = new Map(s.app.store.all(sql, ...stateSqlParams(s.app.clock.now()), ...ids).map((r) => [r.id, r.s]));
    const states = [];
    for (const id of ids) {
      const v = await task(id);
      states.push(v.state);
      assert.equal(rows.get(id), v.state, id);
      assert.equal((await read(id)).body.message.labels['board.task'], v.state);
    }
    assert.deepEqual(states, ['completed', 'failed', 'failed', 'ready', 'ready', 'ready', 'ready', 'claimed', 'ready']);
    for (const st of ['ready', 'claimed', 'completed', 'failed']) {
      const listed = (await as('alice', 'GET', `/boards/alpha/tasks?channel=agree&state=${st}`)).body.tasks.map((x) => x.message.id);
      assert.deepEqual(listed, ids.filter((_, i) => states[i] === st), st);
    }
    // R-VIEW-1: the counts tally the state of every task as its view shows it.
    const counts = (await as('alice', 'GET', '/boards/alpha/counts')).body.tasks;
    const tally = { waiting: 0, ready: 0, claimed: 0, blocked: 0, completed: 0, failed: 0, canceled: 0 };
    for (const x of (await as('alice', 'GET', '/boards/alpha/tasks?limit=500')).body.tasks) tally[x.task.state] += 1;
    assert.deepEqual(counts, tally);
  });
});

describe('idempotency and held-claim records (R-SHARE-14)', () => {
  before(() => s.reset());

  test('R-SHARE-14, R-IDEM-9: a join replay keeps its token while the participation lasts; bob\'s leave does not null dave\'s; a result does', async () => {
    const id = await mk({ completion: 'owner' });
    const b = await op('bob', id, 'join', {}, { key: 'jb' });
    const d = await op('dave', id, 'join', {}, { key: 'jd' });
    const again = await op('bob', id, 'join', {}, { key: 'jb' });
    assert.deepEqual([again.body.replayed, again.body.epoch, again.body.token], [true, b.body.epoch, b.body.token]);
    await op('bob', id, 'release');
    assert.equal((await op('bob', id, 'join', {}, { key: 'jb' })).body.token, null, 'bob\'s participation ended');
    assert.equal((await op('dave', id, 'join', {}, { key: 'jd' })).body.token, d.body.token, 'dave\'s still lasts');
    const c = await complete('dave', id, { key: 'cd' });
    assert.equal(c.status, 200);
    const replay = await complete('dave', id, { key: 'cd' });
    assert.deepEqual([replay.status, replay.body.replayed], [200, true], 'a replayed complete after the record ended');
    assert.equal((await op('dave', id, 'join', {}, { key: 'jd' })).body.token, null);
    assert.equal(Number(s.app.store.get('SELECT COUNT(*) AS n FROM idem WHERE object_id = ? AND raw_token IS NOT NULL', id).n), 0);
  });

  test('R-SHARE-14, R-IDEM-3: join has its own key scope: a claim\'s key does not replay a join', async () => {
    const id = await mk();
    const c = await op('bob', id, 'claim', {}, { key: 'same' });
    assert.equal(c.status, 200);
    assert.equal((await op('bob', id, 'claim', {}, { key: 'same' })).body.replayed, true);
    assert.deepEqual(reason(await op('bob', id, 'join', {}, { key: 'same' })), [409, 'task_claimed']);
  });

  test('R-SHARE-14: a break or a lapse keeps the record; the token goes', async () => {
    const id = await mk();
    const b = await op('bob', id, 'join', {}, { key: 'kb' });
    assert.equal((await op('dave', id, 'break', { epoch: b.body.epoch, reason: 'stuck' })).status, 200);
    assert.deepEqual(reason(await op('bob', id, 'renew')), [409, 'claim_lost']);
    assert.equal((await op('bob', id, 'join', {}, { key: 'kb' })).body.token, null);
  });
});

describe('break and the other operations (R-SHARE-13)', () => {
  before(() => s.reset());

  test('R-SHARE-13, R-LEASE-7: break needs the epoch of an active participation and ends only that one with task.broken and its follow-up', async () => {
    const id = await mk({ max: 2 });
    const b = (await op('bob', id, 'join')).body;
    await op('dave', id, 'join');
    assert.deepEqual(reason(await op('dave', id, 'break', { reason: 'x' })), [409, 'task_state']);
    assert.deepEqual(reason(await op('dave', id, 'break', { epoch: 9, reason: 'x' })), [409, 'task_state']);
    const h = await head();
    const r = await op('dave', id, 'break', { epoch: b.epoch, reason: 'stuck' });
    assert.equal(r.status, 200);
    const evs = await pull(h);
    assert.deepEqual(evs.map((e) => [e.type, labelOf(e)]), [['task.broken', 'claimed'], ['task.ready', 'ready']]);
    assert.deepEqual(evs[0].payload, { by: 'bob', epoch: b.epoch, reason: 'stuck' });
    assert.deepEqual(r.body.task.participants.map((p) => p.by), ['dave']);
    assert.deepEqual(reason(await op('dave', id, 'break', { epoch: b.epoch, reason: 'x' })), [409, 'task_state'], 'no longer active');
    const s1 = await single();
    await op('bob', s1, 'claim');
    assert.equal((await op('dave', s1, 'break', { epoch: 77, reason: 'x' })).status, 200, 'a single task ignores epoch');
  });

  test('R-SHARE-13, R-MOVE-3: a ready shared task with an active participation does not move (task_claimed); with none it moves', async () => {
    const id = await mk({ max: 3 });
    await op('bob', id, 'join');
    assert.equal((await task(id)).state, 'ready');
    assert.deepEqual(reason(await as('alice', 'POST', `/boards/alpha/messages/${id}/move`, { to: 'beta' })), [409, 'task_claimed']);
    await op('bob', id, 'release');
    assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${id}/move`, { to: 'beta' })).status, 200);
  });

  test('R-SHARE-13: needs with an active participation gets task_state; assign ends no participation; reopen empties the round and lets a past author join', async () => {
    const id = await mk({ completion: 'all', max: 2 });
    await op('bob', id, 'join');
    const other = await single();
    assert.deepEqual(reason(await op('alice', id, 'needs', { needs: [other] })), [409, 'task_state']);
    assert.equal((await op('alice', id, 'assign', { for: 'dave' })).body.task.participants.length, 1);
    assert.equal((await op('alice', id, 'assign', { for: null })).status, 200);
    await op('dave', id, 'join');
    await op('bob', id, 'fail', { reason: 'a' });
    assert.equal((await op('dave', id, 'fail', { reason: 'b' })).body.task.state, 'failed');
    const r = await op('alice', id, 'reopen');
    assert.deepEqual([r.body.task.state, r.body.task.participants, r.body.task.results, r.body.task.reason, r.body.task.result], ['ready', [], [], null, null]);
    assert.equal((await op('bob', id, 'join')).status, 200, 'a past author joins the new round');
    for (const name of ['unblock']) assert.deepEqual(reason(await op('alice', id, name)), [409, 'task_state']);
  });
});
