// test_tasks.mjs — tasks, claims, leases, needs and proof over HTTP (R-TASK-1 to R-TASK-8, R-PREC-2, R-CLAIM-1 to
// R-CLAIM-8, R-LEASE-1 to R-LEASE-8, R-NEEDS-1 to R-NEEDS-6, R-PROOF-1 to R-PROOF-11, R-OWN-2, R-MSG-8 for a task
// root), and a single task's answers to the shared-task fields and routes (R-SHARE-2, D-73). The shared tasks
// themselves are in test_shared.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { client, CONTROL, RESET, scratchDir, spawnServer, testModeConfig, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const URL_PROOF = [{ kind: 'url', url: 'https://ci.example.test/run/1' }];
const create = (body, o = {}) => s.req('POST', `/boards/${o.board ?? 'alpha'}/tasks`, { person: o.person ?? 'alice', agent: o.agent, key: o.key, headers: o.headers, body: { channel: 'q/t', text: 'a task', ...body } });
const op = (id, name, body = {}, o = {}) => s.req('POST', `/boards/${o.board ?? 'alpha'}/tasks/${id}/${name}`, { person: o.person ?? 'alice', agent: o.agent, key: o.key, headers: o.headers, body });
const read = (id, o = {}) => s.req('GET', `/boards/${o.board ?? 'alpha'}/messages/${id}`, { person: o.person ?? 'alice' });
const list = (q, o = {}) => s.req('GET', `/boards/${o.board ?? 'alpha'}/tasks${q}`, { person: o.person ?? 'alice' });
const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
const events = async (after, boards = 'alpha') => (await s.req('GET', `/events?boards=${boards}&after=${after}`, { person: 'alice' })).body.events;
const advance = (ms) => s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms } });
const setClock = (iso) => s.req('PUT', '/test/clock', { token: CONTROL, body: { now: iso } });
const reset = (extra = {}) => s.reset(extra);
const idOf = async (body = {}, o = {}) => {
  const r = await create(body, o);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.message.id;
};
const reason = (r) => [r.status, r.body?.reason];

describe('a single task and the shared-task input (R-SHARE-2, D-73)', () => {
  before(() => reset());
  test('R-SHARE-2: without participation: shared, max, completion and blind are ignored whatever their values; join and finish on the single task get 409 task_not_shared', async () => {
    const id = await idOf({ max: 0, completion: 'bogus', blind: 'x' });
    const v = (await read(id)).body.task;
    assert.deepEqual(Object.keys(v), ['state', 'owner', 'for', 'needs', 'claim', 'leaseMs', 'result', 'reason', 'blockKind', 'requireVerified']);
    assert.deepEqual(reason(await op(id, 'join', {})), [409, 'task_not_shared']);
    assert.deepEqual(reason(await op(id, 'finish', { outcome: 'failed', reason: 'no' })), [409, 'task_not_shared']);
    assert.deepEqual(reason(await op(id, 'finish', { outcome: 'failed' })), [400, 'usage'], 'the arguments first, on a single task too');
  });

  test('R-MSG-8, R-SHARE-9: the delete of a shared task root cancels it, then stops each active participation, oldest first', async () => {
    const id = await idOf({ participation: 'shared' });
    const b = await op(id, 'join', {}, { person: 'bob' });
    const d = await op(id, 'join', {}, { person: 'dave' });
    const h = (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
    assert.equal((await s.req('DELETE', `/boards/alpha/messages/${id}`, { person: 'alice' })).status, 200);
    const evs = (await s.req('GET', `/events?boards=alpha&after=${h}`, { person: 'alice' })).body.events;
    assert.deepEqual(evs.filter((e) => e.type.startsWith('task.')).map((e) => [e.type, e.payload.by ?? null, e.payload.epoch ?? null]), [
      ['task.canceled', null, null], ['task.stopped', 'bob', b.body.epoch], ['task.stopped', 'dave', d.body.epoch],
    ]);
    assert.deepEqual(reason(await op(id, 'renew', {}, { person: 'dave' })), [409, 'task_finished']);
  });
});

describe('create and the task view', () => {
  before(() => reset());
  test('R-TASK-1, R-TASK-3, R-MSG-10: board.task follows the state through create, claim and complete; the thread read has the task', async () => {
    const r = await create({});
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.task, { state: 'ready', owner: 'alice', for: null, needs: [], claim: null, leaseMs: 1800000, result: null, reason: null, blockKind: null, requireVerified: false });
    const id = r.body.message.id;
    assert.equal(r.body.message.labels['board.task'], 'ready');
    const c = await op(id, 'claim', {}, { person: 'bob' });
    assert.equal(c.body.message.labels['board.task'], 'claimed');
    const done = await op(id, 'complete', { epoch: c.body.epoch, token: c.body.token, proof: URL_PROOF }, { person: 'bob' });
    assert.equal(done.status, 200);
    assert.equal(done.body.message.labels['board.task'], 'completed');
    assert.equal((await read(id)).body.task.state, 'completed');
  });

  test('R-TASK-3, R-CARD-5: a reply is invalid_needs, a card invalid_card; a plain root gets labels.changed, task.created, task.ready', async () => {
    const root = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'r', text: 'root' } })).body.message.id;
    const rep = (await s.req('POST', `/boards/alpha/messages/${root}/replies`, { person: 'alice', body: { text: 'reply' } })).body.message.id;
    assert.deepEqual(reason(await create({ root: rep, channel: undefined, text: undefined })), [422, 'invalid_needs']);
    const card = (await s.req('POST', '/boards/alpha/cards', { person: 'alice', body: { channel: 'c', status: 'in-progress', asked: 'a', did: 'd' } })).body.message.id;
    assert.deepEqual(reason(await create({ root: card, channel: undefined, text: undefined })), [422, 'invalid_card']);
    const h = await head();
    const r = await create({ root, channel: undefined, text: undefined });
    assert.equal(r.status, 201);
    assert.deepEqual((await events(h)).map((e) => e.type), ['labels.changed', 'task.created', 'task.ready']);
    assert.deepEqual(reason(await create({ text: '' })), [400, 'usage']);
  });

  test('R-TASK-4: create with claim: true on a waiting task is 409 task_waiting and creates nothing; else a claim result', async () => {
    const open = await idOf({});
    const h = await head();
    assert.deepEqual(reason(await create({ needs: [open], claim: true }, { person: 'bob' })), [409, 'task_waiting']);
    assert.equal(await head(), h);
    const c = await create({ claim: true }, { person: 'bob' });
    assert.equal(c.status, 201);
    assert.match(c.body.token, /^[0-9a-f]{32}$/);
    assert.deepEqual([c.body.epoch, c.body.task.state, c.body.task.claim.by], [1, 'claimed', 'bob']);
  });

  test('R-PERM-3: create with claim: true needs claim, without it write', async () => {
    assert.deepEqual(reason(await create({ claim: true }, { board: 'beta', person: 'bob' })), [403, 'forbidden']);
    assert.equal((await create({}, { board: 'beta', person: 'bob' })).status, 201);
    assert.equal((await create({ claim: true }, { board: 'beta', person: 'carol' })).status, 201);
  });

  test('R-IDEM-8: a create from a root that is already a task returns it, replayed, with its task.created cursor', async () => {
    const root = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'r', text: 'root' } })).body.message.id;
    const h = await head();
    const first = await create({ root, channel: undefined, text: undefined });
    const created = (await events(h)).find((e) => e.type === 'task.created' && e.message.id === root).cursor;
    const again = await create({ root, channel: undefined, text: undefined });
    assert.deepEqual([again.status, again.body.replayed, again.body.cursor, first.body.message.id], [200, true, created, root]);
  });
});

describe('the operations table (R-TASK-2) and the guard (R-PREC-2)', () => {
  before(() => reset());
  const OPS = ['claim', 'renew', 'release', 'complete', 'fail', 'block', 'unblock', 'reopen', 'cancel', 'assign', 'needs'];
  const COLS = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'];
  const F = 'task_finished';
  const L = 'claim_lost';
  const S = 'task_state';
  const GRID = {
    claim: ['task_waiting', 'claimed', 'task_claimed', 'task_blocked', F, F, F],
    renew: [L, L, 'claimed', L, F, F, F],
    release: [L, L, 'ready', L, F, F, F],
    complete: [L, L, 'completed', L, F, F, F],
    fail: [L, L, 'failed', L, F, F, F],
    block: [L, L, 'blocked', L, F, F, F],
    unblock: [S, S, S, 'ready', F, F, F],
    reopen: [S, S, S, S, F, 'ready', F],
    cancel: ['canceled', 'canceled', 'canceled', 'canceled', F, 'canceled', F],
    assign: ['waiting', 'ready', 'claimed', 'blocked', F, F, F],
    needs: ['ready', 'ready', S, S, F, F, F],
  };
  // A task in a column state, and the credentials of its claim when it has one.
  async function inState(col) {
    if (col === 'waiting') return { id: await idOf({ needs: [await idOf({})] }) };
    const id = await idOf({});
    if (col === 'ready') return { id };
    if (col === 'canceled') { await op(id, 'cancel', { reason: 'no' }); return { id }; }
    const c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    const creds = { epoch: c.epoch, token: c.token };
    if (col === 'blocked') await op(id, 'block', { ...creds, reason: 'stuck' }, { person: 'bob' });
    if (col === 'completed') await op(id, 'complete', { ...creds, proof: URL_PROOF }, { person: 'bob' });
    if (col === 'failed') await op(id, 'fail', { ...creds, reason: 'broke' }, { person: 'bob' });
    return { id, creds };
  }
  const bodyOf = (name, creds) => {
    const c = creds ?? { epoch: 1, token: 'f'.repeat(32) };
    return {
      claim: {}, renew: c, release: c, complete: { ...c, proof: URL_PROOF }, fail: { ...c, reason: 'r' }, block: { ...c, reason: 'r' },
      unblock: {}, reopen: {}, cancel: { reason: 'r' }, assign: { for: null }, needs: { needs: [] },
    }[name];
  };
  test('every task operation from every state follows the operations table (77 cells)', async () => {
    const got = {};
    for (const name of OPS) {
      got[name] = [];
      for (const col of COLS) {
        const t = await inState(col);
        const holder = ['renew', 'release', 'complete', 'fail', 'block'].includes(name);
        const who = name === 'claim' ? 'alice' : holder ? 'bob' : 'alice';
        const r = await op(t.id, name, bodyOf(name, col === 'claimed' ? t.creds : undefined), { person: who });
        got[name].push(r.status < 300 ? r.body.task.state : r.body.reason);
      }
    }
    assert.deepEqual(got, GRID);
  });

  test('R-PREC-2, R-PROOF-10: waiting beats assigned, finished beats not_owned, the claim is checked before the proof', async () => {
    const w = await idOf({ needs: [await idOf({})], for: 'bob' });
    assert.deepEqual(reason(await op(w, 'claim', {}, { person: 'alice' })), [409, 'task_waiting']);
    const done = (await inState('completed')).id;
    assert.deepEqual(reason(await op(done, 'cancel', { reason: 'x' }, { person: 'bob' })), [409, 'task_finished']);
    const held = await inState('claimed');
    assert.deepEqual(reason(await op(held.id, 'complete', { epoch: 1, token: 'f'.repeat(32), proof: [] }, { person: 'bob' })), [409, 'claim_lost']);
  });

  test('R-OWN-2: owner operations need the owner, the owner\'s person, or manage', async () => {
    const id = await idOf({}, { agent: 'claude:a' });
    assert.deepEqual(reason(await op(id, 'cancel', { reason: 'x' }, { person: 'bob' })), [403, 'task_not_owned']);
    assert.deepEqual(reason(await op(id, 'assign', { for: 'bob' }, { person: 'alice', agent: 'claude:b' })), [403, 'task_not_owned']);
    assert.equal((await op(id, 'assign', { for: 'bob' }, { person: 'dave' })).status, 200);
    assert.equal((await op(id, 'cancel', { reason: 'x' }, { person: 'alice' })).status, 200);
  });

  test('R-TASK-5: fail, block and cancel need a reason; block kind is person or external', async () => {
    const t = await inState('claimed');
    assert.deepEqual(reason(await op(t.id, 'fail', { ...t.creds, reason: '' }, { person: 'bob' })), [400, 'usage']);
    assert.deepEqual(reason(await op(t.id, 'block', { ...t.creds, reason: 'x', kind: 'other' }, { person: 'bob' })), [400, 'usage']);
    assert.deepEqual(reason(await op(t.id, 'cancel', {})), [400, 'usage']);
    const b = await op(t.id, 'block', { ...t.creds, reason: 'x', kind: 'external' }, { person: 'bob' });
    assert.deepEqual([b.body.task.state, b.body.task.blockKind, b.body.task.reason], ['blocked', 'external', 'x']);
  });

  test('R-TASK-8: each operation emits exactly its events, in order', async () => {
    const seq = async (fn) => { const h = await head(); await fn(); return (await events(h)).map((e) => e.type); };
    const id = await idOf({});
    let c;
    assert.deepEqual(await seq(async () => { c = (await op(id, 'claim', {}, { person: 'bob' })).body; }), ['task.claimed']);
    const creds = { epoch: c.epoch, token: c.token };
    assert.deepEqual(await seq(() => op(id, 'renew', creds, { person: 'bob' })), ['task.renewed']);
    assert.deepEqual(await seq(() => op(id, 'release', creds, { person: 'bob' })), ['task.released', 'task.ready']);
    c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    assert.deepEqual(await seq(() => op(id, 'block', { epoch: c.epoch, token: c.token, reason: 'r' }, { person: 'bob' })), ['task.blocked']);
    assert.deepEqual(await seq(() => op(id, 'unblock')), ['task.unblocked', 'task.ready']);
    assert.deepEqual(await seq(() => op(id, 'assign', { for: 'bob' })), ['task.assigned']);
    const w = await idOf({});
    assert.deepEqual(await seq(() => op(id, 'needs', { needs: [w] })), ['task.needs']);
    assert.deepEqual(await seq(() => op(id, 'needs', { needs: [] })), ['task.needs', 'task.ready']);
    c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    assert.deepEqual(await seq(() => op(id, 'fail', { epoch: c.epoch, token: c.token, reason: 'r' }, { person: 'bob' })), ['task.failed']);
    assert.deepEqual(await seq(() => op(id, 'reopen')), ['task.reopened', 'task.ready']);
    c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    assert.deepEqual(await seq(() => op(id, 'break', { reason: 'lead' }, { person: 'dave' })), ['task.broken', 'task.ready']);
    const waiter = await idOf({ needs: [id] });
    c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    assert.deepEqual(await seq(() => op(id, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF }, { person: 'bob' })), ['message.posted', 'task.completed', 'task.ready']);
    assert.equal((await read(waiter)).body.task.state, 'ready');
    const x = await idOf({});
    assert.deepEqual(await seq(() => op(x, 'cancel', { reason: 'r' })), ['task.canceled']);
    assert.deepEqual(await seq(() => create({ claim: true })), ['task.created', 'task.ready', 'task.claimed']);
  });
});

describe('claims (R-CLAIM)', () => {
  before(() => reset());
  test('R-CLAIM-1: epoch 1, a 32-hex token, until = clock + 30 minutes', async () => {
    const id = await idOf({});
    const c = await op(id, 'claim', {}, { person: 'bob' });
    assert.deepEqual([c.status, c.body.epoch, c.body.until, c.body.leaseMs], [200, 1, '2030-01-01T00:30:00.000Z', 1800000]);
    assert.match(c.body.token, /^[0-9a-f]{32}$/);
    assert.equal(c.body.checkout, undefined);
  });

  test('R-CLAIM-3: the pair is checked, never the actor', async () => {
    const id = await idOf({});
    const c = (await op(id, 'claim', {}, { person: 'alice' })).body;
    assert.deepEqual(reason(await op(id, 'renew', { epoch: c.epoch, token: 'f'.repeat(32) }, { person: 'bob' })), [409, 'claim_lost']);
    assert.equal((await op(id, 'renew', { epoch: c.epoch, token: c.token }, { person: 'bob' })).status, 200);
  });

  test('R-CLAIM-4: the token is only in the claim result', async () => {
    const id = await idOf({});
    const h = await head();
    const c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    const bodies = [await read(id), await list(''), await s.req('GET', `/events?boards=alpha&after=${h}`, { person: 'bob' }), await s.req('GET', '/boards/alpha/threads?channel=q/', { person: 'bob' }), await s.req('GET', '/inbox', { person: 'alice' })];
    for (const b of bodies) assert.equal(b.text.includes(c.token), false, b.text.slice(0, 200));
    assert.deepEqual(reason(await op(id, 'claim', {}, { person: 'alice' })), [409, 'task_claimed']);
  });

  test('R-CLAIM-5: a task for a person takes that person\'s actors; for an actor, only that actor', async () => {
    const forBob = await idOf({ for: 'bob' });
    assert.deepEqual(reason(await op(forBob, 'claim', {}, { person: 'alice' })), [403, 'task_assigned']);
    assert.equal((await op(forBob, 'claim', {}, { person: 'bob', agent: 'claude:x' })).status, 200);
    const forActor = await idOf({ for: 'bob/claude:x' });
    assert.deepEqual(reason(await op(forActor, 'claim', {}, { person: 'bob', agent: 'claude:y' })), [403, 'task_assigned']);
    assert.equal((await op(forActor, 'claim', {}, { person: 'bob', agent: 'claude:x' })).status, 200);
  });

  test('R-CLAIM-6: the held-claim record stands in for missing credentials', async () => {
    const id = await idOf({});
    await op(id, 'claim', { leaseMs: 60000 }, { person: 'alice', agent: 'claude:a' });
    assert.deepEqual(reason(await op(id, 'complete', { proof: URL_PROOF }, { person: 'alice', agent: 'claude:b' })), [409, 'claim_not_held']);
    assert.equal((await op(id, 'renew', {}, { person: 'alice', agent: 'claude:a' })).status, 200);
    await advance(61000);
    assert.deepEqual(reason(await op(id, 'renew', {}, { person: 'alice', agent: 'claude:a' })), [409, 'claim_lost']);
    const id2 = await idOf({});
    await op(id2, 'claim', {}, { person: 'alice', agent: 'claude:a' });
    assert.equal((await op(id2, 'complete', { proof: URL_PROOF }, { person: 'alice', agent: 'claude:a' })).status, 200);
  });

  test('R-CLAIM-7, R-AUTH-7: claim-ready takes the oldest match it may claim; none is 409 nothing_ready', async () => {
    await reset();
    const t1 = await idOf({ channel: 'q/a', for: 'carol' });
    const t2 = await idOf({ channel: 'q/b' });
    const r = await s.req('POST', '/boards/alpha/tasks/claim-ready', { person: 'bob', body: { channel: 'q/' } });
    assert.deepEqual([r.status, r.body.message.id], [200, t2]);
    assert.notEqual(r.body.message.id, t1);
    assert.deepEqual(reason(await s.req('POST', '/boards/alpha/tasks/claim-ready', { person: 'bob', body: { channel: 'q/' } })), [409, 'nothing_ready']);
    const own = await idOf({ channel: 'p/one', labels: { team: 'x' } }, { agent: 'claude:a' });
    assert.deepEqual(reason(await s.req('POST', '/boards/alpha/tasks/claim-ready', { person: 'bob', body: { channel: 'p/', from: 'alice/claude:b' } })), [409, 'nothing_ready']);
    assert.deepEqual(reason(await s.req('POST', '/boards/alpha/tasks/claim-ready', { person: 'bob', body: { channel: 'p/', labels: { team: 'y' } } })), [409, 'nothing_ready']);
    const m = await s.req('POST', '/boards/alpha/tasks/claim-ready', { person: 'bob', body: { channel: 'p/', from: 'alice', labels: { team: 'x' } } });
    assert.deepEqual([m.status, m.body.message.id], [200, own]);
  });

  test('R-CLAIM-8: a lapsed claim is claimable at once with the next epoch', async () => {
    const id = await idOf({});
    await op(id, 'claim', { leaseMs: 1000 }, { person: 'alice' });
    await advance(2000);
    const c = await op(id, 'claim', {}, { person: 'bob' });
    assert.deepEqual([c.status, c.body.epoch], [200, 2]);
  });
});

describe('leases (R-LEASE)', () => {
  before(() => reset());
  test('R-LEASE-1, R-LEASE-2: a lapse reads as ready with no write; the next write records it once, with the holder as actor', async () => {
    const id = await idOf({ channel: 'l/one' });
    await op(id, 'claim', { leaseMs: 1800000 }, { person: 'alice', agent: 'claude:a' });
    await advance(3600000);
    const h = await head();
    const t = await read(id, { person: 'bob' });
    assert.deepEqual([t.body.task.state, t.body.task.claim, t.body.message.labels['board.task']], ['ready', null, 'ready']);
    assert.equal((await list('?state=ready')).body.tasks.some((x) => x.message.id === id), true);
    assert.equal(await head(), h, 'the reads wrote nothing');
    await s.req('POST', '/boards/alpha/messages', { person: 'bob', body: { channel: 'elsewhere', text: 'x' } });
    const ev = await events(h);
    assert.deepEqual(ev.map((e) => e.type), ['task.expired', 'task.ready', 'message.posted']);
    assert.deepEqual([ev[0].actor, ev[1].actor, ev[0].payload], ['alice/claude:a', 'alice/claude:a', { by: 'alice/claude:a', epoch: 1 }]);
    await s.req('POST', '/boards/alpha/messages', { person: 'bob', body: { channel: 'elsewhere', text: 'y' } });
    assert.equal((await events(h)).filter((e) => e.type === 'task.expired').length, 1, 'recorded once');
  });

  test('R-LEASE-2, R-PREC-6: the expiry stays recorded when the write that recorded it fails', async () => {
    const id = await idOf({});
    await op(id, 'claim', { leaseMs: 1000 }, { person: 'bob' });
    await advance(2000);
    const h = await head();
    assert.deepEqual(reason(await s.req('POST', '/boards/alpha/messages', { person: 'bob', body: { channel: 'Bad Channel', text: 'x' } })), [400, 'invalid_channel']);
    assert.equal(await head(), h, 'an argument error is before the sweep... ');
    assert.deepEqual(reason(await op('msg_000000000missing00', 'claim', {}, { person: 'bob' })), [404, 'message_not_found']);
    assert.deepEqual((await events(h)).map((e) => e.type), ['task.expired', 'task.ready']);
  });

  test('R-LEASE-2: a lease that lapses after the lapse check, before the write reads its clock, is recorded first, and a claim gets the task', async () => {
    const id = await idOf({ channel: 'l/window' });
    await op(id, 'claim', { leaseMs: 1000 }, { person: 'bob' });
    // The clock reads 500 ms on outside a transaction and 2 s on from the first transaction: the lease lapses between
    // the lapse check that runs before the write and the write's own clock.
    const { clock, store } = s.app;
    const base = clock.now();
    let late = false;
    clock.now = () => { late ||= store.inTx; return base + (late ? 2000 : 500); };
    try {
      const h = await head();
      const r = await op(id, 'claim', {}, { person: 'alice' });
      assert.deepEqual([r.status, r.body.epoch], [200, 2], JSON.stringify(r.body));
      assert.deepEqual((await events(h)).map((e) => e.type), ['task.expired', 'task.ready', 'task.claimed']);
    } finally {
      delete clock.now;
    }
  });

  test('R-LEASE-3: a holder operation after the lapse is claim_lost, and the task is ready', async () => {
    const id = await idOf({});
    const c = (await op(id, 'claim', { leaseMs: 60000 }, { person: 'bob' })).body;
    await advance(61000);
    assert.deepEqual(reason(await op(id, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF }, { person: 'bob' })), [409, 'claim_lost']);
    assert.equal((await read(id)).body.task.state, 'ready');
  });

  test('R-LEASE-4, R-LEASE-6, R-TIME-2: clamps, the stored task lease, and checkouts; leaseMs is an integer', async () => {
    const lease = async (body, who = 'alice') => {
      const id = await idOf({});
      return (await op(id, 'claim', body, { person: who })).body;
    };
    assert.equal((await lease({ leaseMs: 10 })).leaseMs, 1000);
    assert.equal((await lease({ leaseMs: 999999999 })).leaseMs, 86400000);
    const co = await lease({ checkout: true, leaseMs: 172800000 });
    assert.deepEqual([co.leaseMs, co.checkout, co.task.claim.checkout], [172800000, true, true]);
    const id = await idOf({});
    const now = Date.parse('2030-01-01T00:00:00.000Z');
    await setClock('2030-01-01T00:00:00.000Z');
    const until = (r) => Date.parse(r.body.until) - now;
    let c = await op(id, 'claim', { leaseMs: 600000 });
    assert.equal(until(await op(id, 'renew', {})), 600000);
    await op(id, 'release', {});
    c = await op(id, 'claim', {}, { person: 'bob' });
    assert.equal(c.body.leaseMs, 600000);
    await op(id, 'release', {}, { person: 'bob' });
    c = await op(id, 'claim', { checkout: true, leaseMs: 172800000 });
    assert.equal(until(await op(id, 'renew', {})), 172800000);
    await op(id, 'release', {});
    c = await op(id, 'claim', {}, { person: 'bob' });
    assert.equal(c.body.leaseMs, 600000);
    assert.equal((await op(id, 'renew', { leaseMs: 120000 }, { person: 'bob' })).body.leaseMs, 120000);
    await op(id, 'release', {}, { person: 'bob' });
    c = await op(id, 'claim', {});
    assert.equal(c.body.leaseMs, 120000);
    await op(id, 'release', {});
    c = await op(id, 'claim', { checkout: true });
    assert.equal(c.body.leaseMs, 259200000);
    assert.equal((await read(id)).body.task.leaseMs, 120000);
    assert.deepEqual(reason(await op(await idOf({}), 'claim', { leaseMs: '30m' })), [400, 'usage']);
  });

  test('R-LEASE-5: a waiting pull records a lapse and returns it; a plain pull writes nothing; no record for an unreadable board', async () => {
    await reset();
    const id = await idOf({});
    await op(id, 'claim', { leaseMs: 60000 }, { person: 'bob' });
    await advance(61000);
    const h = await head();
    const plain = await s.req('GET', `/events?boards=alpha&after=${h}`, { person: 'alice' });
    assert.deepEqual([plain.body.events.length, await head()], [0, h], 'a plain pull writes nothing');
    const t0 = Date.now();
    const w = await s.req('GET', `/events?boards=alpha&after=${h}&types=task.expired&wait=5000`, { person: 'alice' });
    assert.deepEqual(w.body.events.map((e) => e.type), ['task.expired']);
    assert.ok(Date.now() - t0 < 2000, 'at once');
    const c = await op(id, 'claim', { leaseMs: 60000 }, { person: 'bob' });
    assert.equal(c.status, 200);
    await advance(61000);
    const hc = await head();
    const carol = await s.req('GET', `/events?ids=alpha:${id}&after=${hc}&wait=300`, { person: 'carol' });
    assert.equal(carol.status, 200);
    assert.equal(await head(), hc, 'carol cannot read alpha, so her pull records nothing');
  });

  test('R-LEASE-5 on the real clock: the wait wakes at the lapse and returns its expiry', async () => {
    await reset({ clock: null });
    const id = await idOf({});
    await op(id, 'claim', { leaseMs: 1000 }, { person: 'bob' });
    const h = await head();
    const t0 = Date.now();
    const w = await s.req('GET', `/events?boards=alpha&after=${h}&types=task.expired&wait=6000`, { person: 'alice' });
    const ms = Date.now() - t0;
    assert.deepEqual(w.body.events.map((e) => e.type), ['task.expired']);
    assert.ok(ms >= 500 && ms < 3000, `woke after ${ms} ms, at the lapse and not at the end of the wait`);
    assert.deepEqual((await events(h)).map((e) => e.type), ['task.expired', 'task.ready']);
    await reset();
  });

  test('R-LEASE-5 on the real clock: a lapse that matches no filter does not end the wait, and is recorded', async () => {
    await reset({ clock: null });
    const id = await idOf({});
    await op(id, 'claim', { leaseMs: 1000 }, { person: 'bob' });
    const h = await head();
    const t0 = Date.now();
    const w = await s.req('GET', `/events?boards=alpha&after=${h}&types=message.posted&wait=2500`, { person: 'alice' });
    assert.deepEqual(w.body.events, []);
    assert.ok(Date.now() - t0 >= 2400, 'the lapse ended the wait');
    assert.deepEqual((await events(h)).map((e) => e.type), ['task.expired', 'task.ready']);
    await reset();
  });

  test('R-LEASE-7: break needs manage; it clears the claim and the holder gets claim_lost', async () => {
    const id = await idOf({});
    const c = (await op(id, 'claim', { checkout: true }, { person: 'alice' })).body;
    assert.deepEqual(reason(await op(id, 'break', { reason: 'lead' }, { person: 'bob' })), [403, 'forbidden']);
    const b = await op(id, 'break', { reason: 'lead' }, { person: 'dave' });
    assert.deepEqual([b.status, b.body.task.state], [200, 'ready']);
    assert.deepEqual(reason(await op(id, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF })), [409, 'claim_lost']);
  });

  test('R-LEASE-8, R-TIME-4: the frozen clock sets values only; lease ends are exact to the millisecond', async () => {
    await setClock('2030-01-01T00:00:00.500Z');
    const id = await idOf({});
    const c = await op(id, 'claim', { leaseMs: 1000 }, { person: 'bob' });
    assert.equal(c.body.until, '2030-01-01T00:00:01.500Z');
    await advance(999);
    assert.equal((await read(id)).body.task.state, 'claimed');
    await advance(2);
    assert.equal((await read(id)).body.task.state, 'ready');
    const t0 = Date.now();
    // The pull records the lapse (R-LEASE-5) but waits for a matching event in real time.
    await s.req('GET', `/events?boards=alpha&after=${await head()}&types=message.posted&wait=1000`, { person: 'alice' });
    assert.ok(Date.now() - t0 >= 900, 'the wait is real time');
  });
});

describe('needs (R-NEEDS)', () => {
  before(() => reset());
  test('R-NEEDS-1, R-ID-4, R-ID-6: qualified, without duplicates, in order, across boards', async () => {
    const a = await idOf({});
    const b = await idOf({}, { board: 'beta', person: 'bob' });
    const id = await idOf({});
    const r = await op(id, 'needs', { needs: [a, a, `beta:${b}`, `test:alpha:${a}`] });
    assert.deepEqual(r.body.task.needs, [`test:alpha:${a}`, `test:beta:${b}`]);
    assert.deepEqual(reason(await op(id, 'needs', { needs: [`other:alpha:${a}`] })), [400, 'cross_server_reference']);
  });

  test('R-NEEDS-2: self, a non-task, a missing ID and a cycle across boards are invalid_needs', async () => {
    const id = await idOf({});
    const plain = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'p', text: 'x' } })).body.message.id;
    for (const n of [id, plain, 'msg_000000000missing00']) assert.deepEqual(reason(await op(id, 'needs', { needs: [n] })), [422, 'invalid_needs'], n);
    const a = await idOf({});
    const b = await idOf({ needs: [`alpha:${a}`] }, { board: 'beta', person: 'bob' });
    assert.deepEqual(reason(await op(a, 'needs', { needs: [`beta:${b}`] })), [422, 'invalid_needs']);
  });

  test('R-NEEDS-3: completing a need readies its waiter on another board, after the completion', async () => {
    const a = await idOf({});
    const w = await idOf({ needs: [`alpha:${a}`] }, { board: 'beta', person: 'bob' });
    const c = (await op(a, 'claim', {}, { person: 'bob' })).body;
    const done = await op(a, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF }, { person: 'bob' });
    const beta = await s.req('GET', `/events?boards=beta&after=${done.body.cursor.replace(/\d+$/, (n) => String(Number(n) - 2))}`, { person: 'bob' });
    assert.equal(beta.body.events.some((e) => e.type === 'task.ready' && e.message.id === w), true);
    assert.equal((await read(w, { board: 'beta', person: 'bob' })).body.task.state, 'ready');
  });

  test('R-NEEDS-3, R-LEASE-2: a completion that readies a waiter on another board records that board\'s lapses first', async () => {
    const a = await idOf({});
    const w = await idOf({ needs: [`alpha:${a}`] }, { board: 'beta', person: 'bob' });
    const l = await idOf({}, { board: 'beta', person: 'carol' });
    await op(l, 'claim', { leaseMs: 1000 }, { board: 'beta', person: 'carol' });
    const c = (await op(a, 'claim', {}, { person: 'bob' })).body;
    await advance(2000);
    const h = await head();
    assert.equal((await op(a, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF }, { person: 'bob' })).status, 200);
    const beta = (await events(h, 'beta')).map((e) => [e.type, e.message.id]);
    assert.deepEqual(beta, [['task.expired', l], ['task.ready', l], ['task.ready', w]]);
  });

  test('R-NEEDS-4: a failed or canceled need readies nothing; the waiter is stuck until the need completes', async () => {
    for (const end of ['fail', 'cancel']) {
      const a = await idOf({});
      const w = await idOf({ needs: [a] });
      if (end === 'fail') {
        const c = (await op(a, 'claim', {}, { person: 'bob' })).body;
        await op(a, 'fail', { epoch: c.epoch, token: c.token, reason: 'x' }, { person: 'bob' });
      } else await op(a, 'cancel', { reason: 'x' });
      assert.equal((await read(w)).body.task.state, 'waiting');
      const stuck = (await s.req('GET', '/inbox', { person: 'alice' })).body.items.filter((i) => i.type === 'stuck' && i.id.endsWith(w));
      assert.deepEqual(stuck.map((i) => i.needs), [[`test:alpha:${a}`]]);
      if (end === 'fail') {
        await op(a, 'reopen');
        const c = (await op(a, 'claim', {}, { person: 'bob' })).body;
        await op(a, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF }, { person: 'bob' });
        assert.equal((await read(w)).body.task.state, 'ready');
        assert.equal((await s.req('GET', '/inbox', { person: 'alice' })).body.items.some((i) => i.id.endsWith(w)), false);
      }
    }
    // A task that needs an already canceled task is stuck from its create, and names that need.
    const gone = await idOf({});
    await op(gone, 'cancel', { reason: 'x' });
    const late = await idOf({ needs: [await idOf({}), gone] });
    const item = (await s.req('GET', '/inbox', { person: 'alice' })).body.items.find((i) => i.id.endsWith(late));
    assert.deepEqual([item?.type, item?.needs], ['stuck', [`test:alpha:${gone}`]]);
  });

  test('R-NEEDS-5: needs sets ready or waiting; unblock and reopen clear the reason', async () => {
    const open = await idOf({});
    const id = await idOf({});
    assert.equal((await op(id, 'needs', { needs: [open] })).body.task.state, 'waiting');
    assert.equal((await op(id, 'needs', { needs: [] })).body.task.state, 'ready');
    const c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    await op(id, 'fail', { epoch: c.epoch, token: c.token, reason: 'broke' }, { person: 'bob' });
    const r = await op(id, 'reopen');
    assert.deepEqual([r.body.task.state, r.body.task.reason, r.body.task.blockKind], ['ready', null, null]);
  });

  test('R-NEEDS-6: a need may name a task on a board the person cannot read', async () => {
    const a = await idOf({});
    const mine = await idOf({}, { board: 'beta', person: 'carol' });
    assert.equal((await op(mine, 'needs', { needs: [`alpha:${a}`] }, { board: 'beta', person: 'carol' })).status, 200);
  });
});

describe('the task list (R-TASK-7)', () => {
  before(() => reset());
  test('R-TASK-7, R-TIME-5: insertion order; state as read; for, repo, channel, limit and before', async () => {
    const ids = [];
    for (const i of [1, 2, 3]) ids.push(await idOf({ channel: `l/${i}`, for: i === 2 ? 'bob/claude:x' : null, labels: i === 3 ? { repo: 'demo' } : {} }));
    await op(ids[0], 'claim', { leaseMs: 1000 }, { person: 'bob' });
    assert.deepEqual((await list('?state=ready')).body.tasks.map((t) => t.message.id), [ids[1], ids[2]]);
    await advance(2000);
    assert.deepEqual((await list('?state=ready')).body.tasks.map((t) => t.message.id), ids);
    assert.deepEqual((await list('?for=bob')).body.tasks.map((t) => t.message.id), [ids[1]]);
    assert.deepEqual((await list('?for=bob/claude:x')).body.tasks.map((t) => t.message.id), [ids[1]]);
    assert.deepEqual((await list('?for=bob/claude:y')).body.tasks, []);
    assert.deepEqual((await list('?repo=demo')).body.tasks.map((t) => t.message.id), [ids[2]]);
    assert.deepEqual((await list('?channel=l/2')).body.tasks.map((t) => t.message.id), [ids[1]]);
    const page = (await list('?limit=2')).body;
    assert.deepEqual([page.tasks.length, page.more], [2, true]);
    assert.deepEqual((await list(`?before=${ids[2]}`)).body.tasks.map((t) => t.message.id), [ids[0], ids[1]]);
    assert.deepEqual(reason(await list('?state=nope')), [400, 'usage']);
  });
});

describe('proof (R-PROOF)', () => {
  before(() => reset());
  const claimed = async () => {
    const id = await idOf({});
    const c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    return { id, creds: { epoch: c.epoch, token: c.token } };
  };
  const complete = async (t, proof, o = {}) => op(t.id, 'complete', { ...t.creds, proof, ...(o.result ? { result: o.result } : {}) }, { person: 'bob', headers: o.headers });
  const upload = async (bytes, person = 'bob') => {
    const sha = createHash('sha256').update(bytes).digest('hex');
    await s.req('PUT', `/files/${sha}`, { person, raw: bytes, headers: { 'Content-Type': 'text/plain', 'Waystone-File-Name': 'report.txt' } });
    return `file_${sha}`;
  };
  const replyOf = async (t, r) => (await read(t.id)).body.replies.find((m) => m.id === r.body.result);

  test('R-PROOF-1, R-TASK-6: a note alone is proof_required; complete writes the result reply with one proof block an item', async () => {
    const t = await claimed();
    assert.deepEqual(reason(await complete(t, [{ kind: 'note', summary: 'n' }])), [422, 'proof_required']);
    assert.equal((await read(t.id)).body.task.state, 'claimed');
    const r = await complete(t, [{ kind: 'url', url: 'https://example.test/ci' }], { result: 'done it' });
    const reply = await replyOf(t, r);
    assert.deepEqual([reply.text, reply.blocks.length, reply.blocks[0].schema, r.body.task.result], ['done it', 1, 'waystone-proof', r.body.result]);
    const t2 = await claimed();
    assert.equal((await replyOf(t2, await complete(t2, URL_PROOF))).text, 'Completed.', 'no result text gives Completed.');
  });

  test('R-PROOF-2, R-PROOF-4, R-PROOF-11: command needs exitCode, a failing one is proof_failed; url scheme; unknown kind', async () => {
    const t = await claimed();
    assert.deepEqual(reason(await complete(t, [{ kind: 'command', command: 'make test', exitCode: 2 }])), [422, 'proof_failed']);
    assert.deepEqual(reason(await complete(t, [{ kind: 'command', command: 'make test' }])), [422, 'invalid_block']);
    assert.deepEqual(reason(await complete(t, [{ kind: 'url', url: 'ftp://x' }])), [422, 'invalid_block']);
    assert.deepEqual(reason(await complete(t, [{ kind: 'video' }])), [422, 'invalid_block']);
    assert.deepEqual(reason(await complete(t, ['x'])), [422, 'invalid_block']);
    const r = await complete(t, [{ kind: 'url', url: 'https://example.test/ci' }]);
    assert.deepEqual((await replyOf(t, r)).blocks[0].data, { kind: 'url', summary: 'url: https://example.test/ci', url: 'https://example.test/ci', verified: false });
  });

  test('R-PROOF-3, R-PROOF-9: a file item names a readable upload, verified; one attachment for one file', async () => {
    const t = await claimed();
    const fid = await upload(Buffer.from('report body'));
    assert.deepEqual(reason(await complete(t, [{ kind: 'file', fileId: `file_${'0'.repeat(64)}` }])), [422, 'proof_missing_file']);
    const hidden = await upload(Buffer.from('only carol'), 'carol');
    assert.deepEqual(reason(await complete(t, [{ kind: 'file', fileId: hidden }])), [422, 'proof_missing_file']);
    const r = await complete(t, [{ kind: 'file', fileId: fid }, { kind: 'file', fileId: fid, fileKind: 'report' }]);
    const reply = await replyOf(t, r);
    const item = reply.blocks[0].data;
    assert.deepEqual([item.file.sha256, item.file.size, item.verified, item.summary], [fid.slice(5), 11, true, 'file: report.txt']);
    assert.equal(reply.blocks[1].data.summary, 'report: report.txt');
    assert.equal(reply.attachments.length, 1);
  });

  test('R-PROOF-5, R-PROOF-6: the server sets verified; a client-verified command needs the client origin and Waystone-Machine', async () => {
    const t = await claimed();
    const cmd = [{ kind: 'command', command: 'make test', exitCode: 0, verified: true }];
    const r = await complete(t, cmd, { headers: { 'Waystone-Machine': 'laptop-1' } });
    assert.deepEqual([(await replyOf(t, r)).blocks[0].data.verified, (await replyOf(t, r)).labels['waystone.origin']], [false, undefined]);
    await reset({ proofPolicy: { origins: ['server', 'client'] } });
    const t2 = await claimed();
    const r2 = await complete(t2, cmd, { headers: { 'Waystone-Machine': 'laptop-1' } });
    const reply = await replyOf(t2, r2);
    assert.deepEqual([reply.blocks[0].data.verified, reply.labels['waystone.origin']], [true, 'laptop-1']);
    const t3 = await claimed();
    const r3 = await complete(t3, cmd);
    assert.deepEqual([(await replyOf(t3, r3)).blocks[0].data.verified, (await replyOf(t3, r3)).labels['waystone.origin']], [false, undefined]);
  });

  test('R-PROOF-7: requireVerified needs a client origin at create, and a verified passing command at complete', async () => {
    await reset();
    const h = await head();
    assert.deepEqual(reason(await create({ requireVerified: true })), [422, 'proof_unverified']);
    assert.equal(await head(), h);
    await reset({ proofPolicy: { origins: ['server', 'client'] } });
    const id = await idOf({ requireVerified: true });
    const c = (await op(id, 'claim', {}, { person: 'bob' })).body;
    const creds = { epoch: c.epoch, token: c.token };
    const fid = await upload(Buffer.from('x'));
    assert.deepEqual(reason(await op(id, 'complete', { ...creds, proof: [{ kind: 'file', fileId: fid }] }, { person: 'bob' })), [422, 'proof_unverified']);
    const ok = await op(id, 'complete', { ...creds, proof: [{ kind: 'command', command: 't', exitCode: 0, verified: true }] }, { person: 'bob', headers: { 'Waystone-Machine': 'ci-1' } });
    assert.equal(ok.status, 200);
  });

  test('R-PROOF-8: output keeps its last 4,000 characters; summary is cut to 500 with …, never splitting a pair', async () => {
    await reset();
    const t = await claimed();
    const out = `${'a'.repeat(1000)}${'b'.repeat(4000)}`;
    const r = await complete(t, [{ kind: 'command', command: 'x', exitCode: 0, output: out, summary: '\u{1F600}'.repeat(600) }]);
    const item = (await replyOf(t, r)).blocks[0].data;
    assert.equal(item.output, 'b'.repeat(4000));
    assert.equal(item.summary, `${'\u{1F600}'.repeat(499)}…`);
    const t2 = await claimed();
    const long = `cmd ${'z'.repeat(200)}`;
    const r2 = await complete(t2, [{ kind: 'command', command: long, exitCode: 0 }]);
    assert.equal((await replyOf(t2, r2)).blocks[0].data.summary, `reported ${long.slice(0, 119)}…, exit 0`);
  });

  test('R-PROOF-9: more than 10 attachments in all is 400 usage', async () => {
    const t = await claimed();
    const items = [];
    for (let i = 0; i < 11; i++) items.push({ kind: 'file', fileId: await upload(Buffer.from(`f${i}`)) });
    assert.deepEqual(reason(await complete(t, items)), [400, 'usage']);
  });
});

describe('delete of a task root (R-MSG-8)', () => {
  before(() => reset());
  test('R-MSG-8: an open task is canceled; a completed one stays completed', async () => {
    const open = await idOf({});
    await s.req('DELETE', `/boards/alpha/messages/${open}`, { person: 'alice' });
    const t = (await read(open)).body.task;
    assert.deepEqual([t.state, t.reason], ['canceled', 'the task message was deleted']);
    const done = await idOf({});
    const c = (await op(done, 'claim', {}, { person: 'bob' })).body;
    await op(done, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF }, { person: 'bob' });
    await s.req('DELETE', `/boards/alpha/messages/${done}`, { person: 'alice' });
    assert.equal((await read(done)).body.task.state, 'completed');
  });
});

describe('a task root in a stub (R-LINK-2, R-LINK-6)', () => {
  test('the stub status of a task root is its task state, ahead of a card status', async () => {
    await reset();
    const id = await idOf({});
    const h = await head();
    await op(id, 'claim', {}, { person: 'bob' });
    const e = (await s.req('GET', `/events?ids=alpha:${id}&after=${h}`, { person: 'carol' })).body.events;
    assert.deepEqual(e.map((x) => [x.type, x.stub.status]), [['task.claimed', 'claimed']]);
  });
});

// The store files (the database, its -wal and -shm files) in dir that hold this raw token.
const filesHolding = (dir, token) => readdirSync(dir).filter((n) => n.startsWith('test.db')).filter((f) => readFileSync(`${dir}/${f}`).includes(Buffer.from(token)));

describe('raw claim tokens at rest (C4, R-IDEM-9)', () => {
  test('after each way a claim ends, neither the store file nor its -wal file holds the raw claim token', async () => {
    await reset();
    const ends = {
      release: (id, c) => op(id, 'release', { epoch: c.epoch, token: c.token }, { person: 'bob' }),
      complete: (id, c) => op(id, 'complete', { epoch: c.epoch, token: c.token, proof: URL_PROOF }, { person: 'bob' }),
      fail: (id, c) => op(id, 'fail', { epoch: c.epoch, token: c.token, reason: 'x' }, { person: 'bob' }),
      block: (id, c) => op(id, 'block', { epoch: c.epoch, token: c.token, reason: 'x' }, { person: 'bob' }),
      cancel: (id) => op(id, 'cancel', { reason: 'x' }),
      break: (id) => op(id, 'break', { reason: 'x' }, { person: 'dave' }),
      delete: (id) => s.req('DELETE', `/boards/alpha/messages/${id}`, { person: 'alice' }),
      expiry: async () => {
        await advance(1800001);
        return s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'p', text: 'records the lapse' } });
      },
    };
    for (const [how, end] of Object.entries(ends)) {
      const id = await idOf({});
      const c = (await op(id, 'claim', {}, { person: 'bob', key: `c-${how}` })).body;
      assert.notDeepEqual(filesHolding(s.dir, c.token), [], `${how}: while the claim lasts, its token is on disk, for the replay of R-IDEM-9`);
      const r = await end(id, c);
      assert.ok(r.status < 300, `${how}: ${JSON.stringify(r.body)}`);
      const replay = await op(id, 'claim', {}, { person: 'bob', key: `c-${how}` });
      assert.deepEqual([replay.body.replayed, replay.body.token], [true, null], how);
      assert.deepEqual(filesHolding(s.dir, c.token), [], `${how}: the files that hold the token after the claim ended`);
    }
  });

  test('after a SIGKILL that follows a claim end, the store files hold no raw claim token', async () => {
    const d = scratchDir();
    let srv = await spawnServer(testModeConfig(d.dir), join(d.dir, 'kill.json'));
    try {
      const req = client(srv.url);
      assert.equal((await req('POST', '/test/reset', { token: CONTROL, body: RESET })).status, 200);
      const id = (await req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel: 'q/t', text: 't' } })).body.message.id;
      const c = (await req('POST', `/boards/alpha/tasks/${id}/claim`, { person: 'bob', key: 'k-kill', body: {} })).body;
      assert.notDeepEqual(filesHolding(d.dir, c.token), []);
      assert.equal((await req('POST', `/boards/alpha/tasks/${id}/release`, { person: 'bob', body: { epoch: c.epoch, token: c.token } })).status, 200);
      const gone = new Promise((r) => srv.child.once('exit', r));
      srv.child.kill('SIGKILL');
      await gone;
      srv = null;
      assert.deepEqual(filesHolding(d.dir, c.token), []);
    } finally {
      if (srv) await srv.stop();
      d.cleanup();
    }
  });
});
