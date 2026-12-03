// test_move.mjs — moves (R-MOVE-1 to R-MOVE-6, R-REV-3), the parts the conformance suite does not pin: a move there and
// back, a reply's old path, a lapsed claim, a card in the inbox and the source key on the old board.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CONTROL, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const as = (person, method, path, body, agent) => s.req(method, path, { person, agent, body });
const post = async (board = 'alpha', person = 'alice') => (await as(person, 'POST', `/boards/${board}/messages`, { channel: 'm', text: 't' })).body.message.id;
const move = (id, to, o = {}) => as(o.person ?? 'alice', 'POST', `/boards/${o.from ?? 'alpha'}/messages/${id}/move`, { to, ...o.body }, o.agent);
const reason = (r) => [r.status, r.body?.reason];

describe('moves (R-MOVE)', () => {
  before(() => s.reset());

  test('R-MOVE-4: a thread moved there and back is served on its board again, and the board it left answers message_moved', async () => {
    const id = await post();
    const reply = (await as('alice', 'POST', `/boards/alpha/messages/${id}/replies`, { text: 'r' })).body.message.id;
    assert.equal((await move(id, 'beta')).status, 200);
    for (const m of [id, reply]) {
      const r = await as('alice', 'GET', `/boards/alpha/messages/${m}`);
      assert.deepEqual([...reason(r), r.body.next[0]], [409, 'message_moved', `test:beta:${m}`], 'a reply\'s old path too');
    }
    assert.equal((await move(id, 'alpha', { from: 'beta' })).status, 200);
    assert.equal((await as('alice', 'GET', `/boards/alpha/messages/${id}`)).status, 200);
    assert.deepEqual(reason(await as('alice', 'GET', `/boards/beta/messages/${reply}`)), [409, 'message_moved']);
    assert.deepEqual(reason(await as('alice', 'GET', '/boards/beta/messages/msg_000000000missing00')), [404, 'message_not_found'], 'a message that never was there');
  });

  test('R-MOVE-3, R-MOVE-6: a claim that lapsed is not a claim; the move records the lapse first', async () => {
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q/m', text: 't' })).body.message.id;
    await as('bob', 'POST', `/boards/alpha/tasks/${t}/claim`, { leaseMs: 60000 });
    assert.deepEqual(reason(await move(t, 'beta')), [409, 'task_claimed']);
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 61000 } });
    const r = await move(t, 'beta');
    assert.deepEqual([r.status, r.body.task.state, r.body.ref], [200, 'ready', `test:beta:${t}`]);
    const types = (await as('alice', 'GET', `/events?ids=test:beta:${t}`)).body.events.map((e) => [e.type, e.board]);
    assert.deepEqual(types.slice(-2), [['message.moved', 'alpha'], ['message.moved', 'beta']]);
    const lapse = types.findIndex((x) => x[0] === 'task.expired');
    assert.ok(lapse >= 0 && lapse < types.length - 2, 'the lapse is recorded before the move');
  });

  test('R-MOVE-1: an open card stays in the inbox from its new board, and its old source key makes a new card', async () => {
    const card = await as('alice', 'POST', '/boards/alpha/cards', { status: 'needs-decision', asked: 'a', did: 'd', question: 'q?', channel: 'c/m', source: 'tracker', sourceRef: 'M-1' }, 'source:tracker');
    const id = card.body.message.id;
    assert.equal((await move(id, 'beta', { agent: 'source:tracker' })).status, 200);
    const items = (await as('alice', 'GET', '/inbox')).body.items.filter((i) => i.type === 'card');
    assert.deepEqual(items.map((i) => i.id), [`test:beta:${id}`]);
    const again = await as('alice', 'POST', '/boards/alpha/cards', { status: 'in-progress', asked: 'a', did: 'd', channel: 'c/m', source: 'tracker', sourceRef: 'M-1' }, 'source:tracker');
    assert.equal(again.status, 201);
    assert.notEqual(again.body.message.id, id);
  });

  test('R-MOVE-2, R-MOVE-5: another person\'s reply needs manage, a deleted one does not, and a moved thread\'s links stay its own', async () => {
    const id = await post();
    const target = await post('beta', 'bob');
    const lid = (await as('alice', 'POST', `/boards/alpha/messages/${id}/links`, { to: `beta:${target}` })).body.link.id;
    const bobs = (await as('bob', 'POST', `/boards/alpha/messages/${id}/replies`, { text: 'b' })).body.message.id;
    assert.deepEqual(reason(await move(id, 'beta')), [403, 'forbidden']);
    await as('bob', 'DELETE', `/boards/alpha/messages/${bobs}`);
    assert.equal((await move(id, 'beta')).status, 200);
    const links = (await as('alice', 'GET', `/boards/beta/messages/${id}/links`)).body.links;
    assert.deepEqual(links.map((l) => [l.id, l.from, l.ref]), [[lid, `test:beta:${id}`, `test:beta:${lid}`]]);
    assert.deepEqual(reason(await as('alice', 'DELETE', `/boards/alpha/messages/${id}/links/${lid}`)), [409, 'message_moved']);
  });

  test('R-REV-3, R-MOVE-2: the arguments are checked first, then the target board, then the message', async () => {
    const id = await post();
    assert.deepEqual(reason(await move(id, 'alpha')), [400, 'usage']);
    assert.deepEqual(reason(await move(id, '')), [400, 'usage']);
    assert.deepEqual(reason(await move(id, 'beta', { body: { ifRevision: 0 } })), [400, 'usage']);
    assert.deepEqual(reason(await move(id, 'beta', { body: { ifRevision: 2 } })), [409, 'revision_conflict']);
    assert.deepEqual(reason(await move('msg_000000000missing00', 'beta')), [404, 'message_not_found']);
    assert.equal((await move(id, 'beta', { body: { ifRevision: 1 } })).status, 200);
  });
});
