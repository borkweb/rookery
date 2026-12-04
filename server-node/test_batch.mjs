// test_batch.mjs — POST /batch (R-BATCH-1 to R-BATCH-9), the parts the conformance suite does not pin: one match
// budget for the whole batch (ruling 7), the label cap on each op, an op the server does not serve, the shared-task
// ops, link ops by link ID, and an op's own agent and key.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { MATCH_BUDGET } from '../client/lib/iregexp.mjs';
import { MAX_LABEL_BYTES, MAX_LABELS } from './lib/labels.mjs';
import { BATCH_OPS, served } from './lib/api/batch.mjs';
import { testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const as = (person, method, path, body, agent) => s.req(method, path, { person, agent, body });
const batch = (ops, o = {}) => as(o.person ?? 'alice', 'POST', '/batch', { ops, ...(o.stop === undefined ? {} : { stopOnError: o.stop }) }, o.agent);
let n = 0;
const op = (name, body, extra = {}) => ({ op: name, board: 'alpha', idempotencyKey: `k${n++}`, body, ...extra });
const outcomes = (r) => r.body.results.map((x) => [x.status, x.error?.reason ?? null]);
const head = async () => (await as('alice', 'GET', '/events/head')).body.cursor;

describe('the batch (R-BATCH)', () => {
  before(() => s.reset());

  test(`R-BATCH-1, ruling 7: a batch is one match budget of ${MATCH_BUDGET.toLocaleString('en-US')} steps; ops that pass it together, though each fits alone, get the refusal of one post with the same blocks`, async () => {
    assert.equal((await as('alice', 'POST', '/boards/alpha/schemas', { schema: 'half@1', definition: { type: 'string', pattern: 'a{0,999}b' } })).status, 201);
    const half = `${'a'.repeat(5000)}b`; // (5,001 + 1) x 1,999 steps: just under half the budget
    const block = { schema: 'half@1', data: half };
    const one = await as('alice', 'POST', '/boards/alpha/messages', { channel: 'budget/one', blocks: [block, block, block] });
    assert.deepEqual([one.status, one.body.reason], [422, 'invalid_block']);
    const r = await batch([0, 1, 2].map(() => op('message.post', { channel: 'budget/batch', blocks: [block] })));
    assert.deepEqual(outcomes(r), [[201, null], [201, null], [422, 'invalid_block']]);
    const said = (m) => m.replace(/^block \d+ does not match/, 'block does not match');
    assert.equal(said(r.body.results[2].error.message), said(one.body.message), 'the same refusal');
    assert.match(r.body.results[2].error.message, /the match budget of 20,000,000 steps/);
    const again = await batch([op('message.post', { channel: 'budget/next', blocks: [block] })]);
    assert.deepEqual(outcomes(again), [[201, null]], 'the next request has a budget of its own');
  });

  test('the label cap applies to each op that sets labels: a post, a label op and a task create', async () => {
    const big = Object.fromEntries(Array.from({ length: MAX_LABELS + 1 }, (_, i) => [`k${i}`, 'v']));
    const fat = { k: 'v'.repeat(MAX_LABEL_BYTES) };
    const id = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'cap', text: 't' })).body.message.id;
    const r = await batch([
      op('message.post', { channel: 'cap', text: 't', labels: big }),
      op('message.label', { set: fat }, { target: id }),
      op('task.create', { channel: 'q/cap', text: 't', labels: fat }),
      op('message.post', { channel: 'cap', text: 'fits', labels: { k: 'v' } }),
    ]);
    assert.deepEqual(outcomes(r), [[400, 'invalid_label'], [400, 'invalid_label'], [400, 'invalid_label'], [201, null]]);
  });

  test('R-BATCH-8: an op this server does not serve (task.finish, on a server whose routes lack it) is a route error that refuses the whole batch', async () => {
    const at = s.app.routes.findIndex((r) => r.name === 'finishTask');
    const [route] = s.app.routes.splice(at, 1);
    try {
      const h = await head();
      const r = await batch([op('message.post', { channel: 'j', text: 't' }), op('task.finish', { outcome: 'completed' }, { target: 'msg_000000000missing00' })]);
      assert.deepEqual([r.status, r.body.reason], [404, 'route_not_found']);
      assert.equal(await head(), h, 'nothing applied');
    } finally {
      s.app.routes.splice(at, 0, route);
    }
  });

  test('R-BATCH-5, R-SHARE-16: this server serves every op, task.join and task.finish included, and their results equal the single endpoints\'', async () => {
    assert.deepEqual(Object.keys(BATCH_OPS).filter((name) => !served({ app: s.app }, name)), []);
    const mk = async () => (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q/share', text: 't', participation: 'shared', completion: 'owner' })).body.message.id;
    const [a, b] = [await mk(), await mk()];
    const one = await as('bob', 'POST', `/boards/alpha/tasks/${a}/join`, {});
    const r = await batch([op('task.join', {}, { target: b })], { person: 'bob' });
    assert.deepEqual(outcomes(r), [[200, null]]);
    const shape = (x) => ({ ...x, ref: null, message: { ...x.message, id: null }, token: typeof x.token, cursor: null });
    assert.deepEqual(shape(r.body.results[0].result), shape(one.body));
    const fin = (await as('alice', 'POST', `/boards/alpha/tasks/${a}/finish`, { outcome: 'failed', reason: 'no' })).body;
    const f = await batch([op('task.finish', { outcome: 'failed', reason: 'no' }, { target: b })]);
    assert.deepEqual(outcomes(f), [[200, null]]);
    assert.deepEqual(shape(f.body.results[0].result), shape(fin));
  });

  test('R-BATCH-5: link.remove and link.resolve take a link ID as target and answer as their single endpoints', async () => {
    const src = (await as('alice', 'POST', '/boards/alpha/messages', { channel: 'l', text: 's' })).body.message.id;
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q/l', text: 't' })).body.message.id;
    const lid = (await as('alice', 'POST', `/boards/alpha/messages/${src}/links`, { to: t })).body.link.id;
    await as('bob', 'POST', `/boards/alpha/tasks/${t}/claim`, {});
    const r = await batch([
      op('link.resolve', { dismiss: true }, { target: lid }),
      op('link.remove', {}, { target: `alpha:${lid}` }),
      op('link.remove', {}, { target: lid }),
    ]);
    assert.deepEqual(outcomes(r), [[200, null], [200, null], [404, 'link_not_found']], 'a removed link is an unknown link');
    assert.equal(r.body.results[1].result.link.id, lid);
  });

  test('D-42, R-LINK-8: a link.remove of a link from a board carol cannot read, of one whose source moved away, and of an unknown link answer the same 404 link_not_found, headers included', async () => {
    const link = async (board) => {
      const src = (await as('alice', 'POST', `/boards/${board}/messages`, { channel: 'd42', text: 's' })).body.message.id;
      const to = (await as('alice', 'POST', `/boards/${board}/messages`, { channel: 'd42', text: 't' })).body.message.id;
      return { src, lid: (await as('alice', 'POST', `/boards/${board}/messages/${src}/links`, { to })).body.link.id };
    };
    const hidden = (await link('alpha')).lid;
    const away = await link('beta');
    assert.equal((await as('alice', 'POST', `/boards/beta/messages/${away.src}/move`, { to: 'alpha' })).status, 200);
    const unknown = `lnk_${'0'.repeat(hidden.length - 4)}`;
    const answers = [];
    for (const lid of [hidden, away.lid, unknown]) {
      const r = await batch([op('link.remove', {}, { target: lid, board: 'beta' })], { person: 'carol' });
      const headers = Object.fromEntries(r.headers);
      assert.ok(Object.keys(headers).length > 2, 'the headers are compared');
      delete headers.date;
      delete headers['content-length'];
      answers.push(JSON.stringify([r.status, headers, r.body]).replaceAll(lid, '<link>'));
    }
    assert.equal(answers[0], answers[2], 'a hidden link answers as an unknown one');
    assert.equal(answers[1], answers[2], 'a link whose source moved away answers as an unknown one');
    assert.match(answers[2], /"status":404,"error":\{[^}]*"reason":"link_not_found"/);
    assert.ok(!answers[0].includes('msg_'), 'no message ID in the answer');
    const mine = await batch([op('link.remove', {}, { target: away.lid, board: 'alpha' })]);
    assert.deepEqual(outcomes(mine), [[200, null]], 'on the source\'s board now, alice removes it');
  });

  test('R-BATCH-4: an op\'s agent sets its actor, an invalid one fails that op alone, and an op key is scoped to its actor', async () => {
    const post = (agent, key) => ({ ...op('message.post', { channel: 'a', text: 'same key' }), idempotencyKey: key, ...(agent ? { agent } : {}) });
    const r = await batch([post('claude:a', 'same'), post('Bad Agent', 'same'), post(null, 'same'), post('claude:a', 'same')], { agent: 'codex:zz' });
    assert.deepEqual(outcomes(r), [[201, null], [400, 'invalid_profile'], [201, null], [200, null]]);
    assert.deepEqual([r.body.results[0].result.message.by, r.body.results[2].result.message.by, r.body.results[3].result.replayed], ['alice/claude:a', 'alice', true]);
    const bad = await batch([post(null, 'header')], { agent: 'Bad Agent' });
    assert.deepEqual([bad.status, ...outcomes(bad)], [200, [201, null]], 'the batch\'s own invalid Waystone-Agent is ignored, not refused');
    assert.equal(bad.body.results[0].result.message.by, 'alice');
  });

  test('R-VER-9, R-BATCH-7: an old version or more than maxBatchOps ops refuses the whole batch and applies nothing', async () => {
    const h = await head();
    const old = await s.req('POST', '/batch', { person: 'alice', version: '0.0.1', body: { ops: [op('message.post', { channel: 'v', text: 't' })] } });
    assert.deepEqual([old.status, old.body.reason], [426, 'upgrade_required']);
    const most = (await as('alice', 'GET', '/meta')).body.limits.maxBatchOps;
    const many = await batch(Array.from({ length: most + 1 }, () => op('message.post', { channel: 'v', text: 't' })));
    assert.deepEqual([many.status, many.body.reason], [400, 'usage']);
    assert.equal(await head(), h);
    assert.equal((await batch(Array.from({ length: most }, () => op('message.post', { channel: 'v', text: 't' })))).status, 200, 'maxBatchOps ops pass');
  });

  test('R-BATCH-2, R-BATCH-6: a failed op keeps the ops before it, and the same batch again replays them and runs it again', async () => {
    const ops = [op('message.post', { channel: 'r', text: 'one' }), op('message.edit', { text: 'x', ifRevision: 9 }, { target: 'msg_000000000missing00' }), op('message.post', { channel: 'r', text: 'two' })];
    assert.deepEqual(outcomes(await batch(ops)), [[201, null], [404, 'message_not_found'], [201, null]]);
    const again = await batch(ops);
    assert.deepEqual(outcomes(again), [[200, null], [404, 'message_not_found'], [200, null]]);
    assert.deepEqual(again.body.results.map((x) => x.result?.replayed), [true, undefined, true]);
  });

  test('R-BATCH-6: a resent batch replays a source card\'s create, its updates with and without links, and a same-content write, each with its first cursor', async () => {
    const target = (await as('alice', 'POST', '/boards/beta/messages', { channel: 'src', text: 't' })).body.message.id;
    const body = { source: 'tracker', sourceRef: 'B-1', status: 'in-progress', asked: 'a', did: 'd', channel: 'c/src' };
    const ops = [
      op('card.write', body, { agent: 'source:tracker' }),
      op('card.write', { ...body, did: 'd2', links: [`beta:${target}`] }, { agent: 'source:tracker' }),
      op('card.write', { ...body, did: 'd3' }, { agent: 'source:tracker' }),
      op('card.write', { ...body, did: 'd3' }, { agent: 'source:tracker' }),
    ];
    const first = await batch(ops);
    assert.deepEqual(outcomes(first), [[201, null], [200, null], [200, null], [200, null]]);
    const h = await head();
    const again = await batch(ops);
    assert.deepEqual(again.body.results.map((x) => [x.status, x.result?.replayed, x.result?.cursor]), first.body.results.map((x) => [200, true, x.result.cursor]));
    assert.equal(await head(), h, 'the resent batch emits nothing');
  });

  test('R-BATCH-3, R-BATCH-9: a stop-skipped op is 424 usage, and an op that names it is dependency_failed', async () => {
    const r = await batch([
      op('message.edit', { text: 'x' }, { target: 'msg_000000000missing00' }),
      op('message.post', { channel: 's', text: 't' }),
      op('message.post', { channel: 's', text: 't' }, { dependsOn: [1] }),
    ], { stop: true });
    assert.deepEqual(outcomes(r), [[404, 'message_not_found'], [424, 'usage'], [424, 'dependency_failed']]);
    assert.match(r.body.results[2].error.message, /op 2 depends on op 1, which was skipped/);
    assert.deepEqual(r.body.results.map((x) => x.skipped), [undefined, true, true]);
  });
});
