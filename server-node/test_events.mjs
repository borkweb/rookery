// test_events.mjs — the event log: order, pages, filters, long-polls, retention and pruning (R-EVT-*, R-TEST-12).
// The R-EVT-3 race and the probes of R-TEST-9 are in test_races.mjs.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CONTROL, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });
const post = (board, channel, text, { body = {}, ...o } = {}) => s.req('POST', `/boards/${board}/messages`, { person: 'alice', ...o, body: { channel, text, ...body } });
const pull = (q, person = 'alice', o = {}) => s.req('GET', `/events?${q}`, { person, ...o });
const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
const EVENT_KEYS = ['cursor', 'type', 'createdAt', 'board', 'actor', 'payload'];

describe('pages and order', () => {
  test('R-EVT-2, R-EVT-11, R-EVT-12, R-TIME-5: events from two boards come in commit order, with the message as stored', async () => {
    await s.reset();
    const a = await post('alpha', 'o', 'one');
    await post('beta', 'o', 'two');
    await post('alpha', 'o', 'three');
    const r = await pull('boards=alpha,beta');
    assert.deepEqual(r.body.events.map((e) => e.message.text), ['one', 'two', 'three']);
    const e = r.body.events[0];
    assert.deepEqual(Object.keys(e), [...EVENT_KEYS, 'message']);
    assert.deepEqual(e, { cursor: a.body.cursor, type: 'message.posted', createdAt: '2030-01-01T00:00:00.000Z', board: 'alpha', actor: 'alice', payload: {}, message: a.body.message });
    assert.equal(r.body.more, false);
    assert.equal(r.body.cursor, await head());
  });

  test('R-EVT-4: limit pages with a resume cursor, and more is true exactly while a matching event follows', async () => {
    await s.reset();
    for (let i = 0; i < 5; i++) await post('alpha', 'log', `line ${i}`);
    const p1 = await pull('boards=alpha&limit=2');
    const p2 = await pull(`boards=alpha&limit=2&after=${p1.body.cursor}`);
    const p3 = await pull(`boards=alpha&limit=2&after=${p2.body.cursor}`);
    assert.deepEqual([p1, p2, p3].map((p) => [p.body.events.length, p.body.more]), [[2, true], [2, true], [1, false]]);
    assert.equal(p1.body.cursor, p1.body.events[1].cursor);
    await s.reset();
    for (let i = 0; i < 4; i++) await post('alpha', 'log', `line ${i}`);
    const q1 = await pull('boards=alpha&limit=2');
    const q2 = await pull(`boards=alpha&limit=2&after=${q1.body.cursor}`);
    assert.deepEqual([q1, q2].map((p) => [p.body.events.length, p.body.more]), [[2, true], [2, false]]);
    const q3 = await pull(`boards=alpha&after=${q2.body.cursor}`);
    assert.deepEqual([q3.body.events, q3.body.cursor, q3.body.more], [[], await head(), false]);
  });

  test('R-EVT-4: more counts matching events only', async () => {
    await s.reset();
    await post('alpha', 'm', 'match');
    await post('beta', 'm', 'other board');
    const r = await pull('boards=alpha&limit=1');
    assert.deepEqual([r.body.events.length, r.body.more, r.body.cursor], [1, false, await head()]);
  });

  test('R-EVT-8, R-EVT-9: the head equals the last write result cursor and that event\'s cursor', async () => {
    const p = await post('alpha', 'h', 'x');
    assert.equal(await head(), p.body.cursor);
    const evs = (await pull('boards=alpha')).body.events;
    assert.equal(evs.at(-1).cursor, p.body.cursor);
  });

  test('R-EVT-10: a read cursor is the head at the time of the read, so a pull after it starts with the next write', async () => {
    const p = await post('alpha', 'r', 'root');
    const read = await s.req('GET', `/boards/alpha/messages/${p.body.message.id}`, { person: 'bob' });
    const next = await post('alpha', 'r', 'next');
    const r = await pull(`boards=alpha&after=${read.body.cursor}`, 'bob');
    assert.equal(r.body.events[0].cursor, next.body.cursor);
  });
});

describe('filters and permissions', () => {
  test('R-EVT-5, R-TIME-2, R-ID-5: boards or ids is required; a bad after, limit or wait is 400 usage; a cursor never reached is 400', async () => {
    assert.equal((await pull('')).body.reason, 'usage');
    for (const q of ['boards=alpha&after=nope', 'boards=alpha&limit=0', 'boards=alpha&limit=x', 'boards=alpha&wait=-1', 'boards=alpha&wait=1s', 'boards=alpha&re=nope', 'boards=alpha&label=novalue', 'boards=alpha&types=Bad']) {
      assert.deepEqual([(await pull(q)).status, (await pull(q)).body.reason], [400, 'usage'], q);
    }
    assert.equal((await pull('boards=alpha&channel=Bad')).body.reason, 'invalid_channel');
    assert.equal((await pull('boards=alpha&after=c999999999')).body.reason, 'usage');
    assert.equal((await pull('ids=other:alpha:msg_0000000000aaaaaaaaaa')).body.reason, 'cross_server_reference');
  });

  test('R-EVT-5, R-LABEL-6, R-LINK-6: boards and ids join with OR; channel, types, re and label narrow', async () => {
    await s.reset();
    const a = await post('alpha', 'ci/a', 'in alpha', { body: { labels: { team: 'a' } } });
    await post('beta', 'ci/b', 'in beta');
    const g = await post('beta', 'gamma', 'thread root');
    await post('alpha', 'cid', 'not in the subtree');
    const both = await pull(`boards=alpha&ids=test:beta:${g.body.message.id}`);
    assert.deepEqual(both.body.events.map((e) => e.message.text), ['in alpha', 'thread root', 'not in the subtree']);
    assert.deepEqual((await pull('boards=alpha,beta&channel=ci/')).body.events.map((e) => e.message.text), ['in alpha', 'in beta']);
    assert.deepEqual((await pull('boards=alpha,beta&channel=ci')).body.events.map((e) => e.message.text), []);
    assert.deepEqual((await pull(`boards=alpha,beta&re=${a.body.message.id}`)).body.events.map((e) => e.message.text), ['in alpha']);
    assert.deepEqual((await pull('boards=alpha&label=team=a')).body.events.map((e) => e.message.text), ['in alpha']);
    assert.deepEqual((await pull('boards=alpha&label=team=a&label=x=y')).body.events, []);
    assert.deepEqual((await pull('boards=alpha&types=task.created')).body.events, []);
    assert.equal((await pull('boards=alpha&types=message.posted')).body.events.length, 2);
  });

  test('R-EVT-6, R-PERM-5: a board the person cannot read, or that does not exist, is 403 forbidden', async () => {
    for (const q of ['boards=alpha', 'boards=beta,alpha', 'boards=nosuch']) {
      const r = await pull(q, 'carol');
      assert.deepEqual([r.status, r.body.reason], [403, 'forbidden'], q);
    }
    assert.equal((await pull('boards=beta', 'carol')).status, 200);
  });

  test('R-PERM-5, R-LINK-6: an ids pull on a board the person cannot read returns stubs with no message and no payload', async () => {
    await s.reset();
    const a = await post('alpha', 'secret', 'hidden text', { body: { labels: { k: 'v' } } });
    const r = await pull(`ids=test:alpha:${a.body.message.id}`, 'carol');
    assert.equal(r.status, 200);
    assert.equal(r.body.events.length, 1);
    const e = r.body.events[0];
    assert.deepEqual(e, { cursor: a.body.cursor, type: 'message.posted', createdAt: '2030-01-01T00:00:00.000Z', board: 'alpha', actor: 'alice', payload: {}, stub: { ref: `test:alpha:${a.body.message.id}`, board: 'alpha', id: a.body.message.id, status: 'message', stub: true } });
    assert.ok(!r.text.includes('hidden text'));
    assert.deepEqual((await pull(`ids=test:alpha:${a.body.message.id}&label=k=v`, 'carol')).body.events, []);
  });
});

describe('ids name a board (B1R-8)', () => {
  test('R-LINK-6, R-ID-4: an ids entry matches only while the message is on the board it names', async () => {
    await s.reset();
    const a = await post('alpha', 'ids', 'on alpha');
    const id = a.body.message.id;
    for (const person of ['alice', 'carol']) {
      assert.deepEqual((await pull(`ids=beta:${id}`, person)).body.events, [], person);
      assert.deepEqual((await pull(`ids=test:beta:${id}`, person)).body.events, [], person);
      assert.deepEqual((await pull(`ids=alpha:${id}`, person)).body.events.map((e) => e.cursor), [a.body.cursor], person);
    }
    assert.deepEqual((await pull(`ids=beta:${id},alpha:${id}`)).body.events.map((e) => e.cursor), [a.body.cursor]);
  });
});

describe('long-polls', () => {
  test('R-EVT-7: a wait returns a matching event as soon as it commits', async () => {
    const h = await head();
    const t0 = Date.now();
    const waiting = pull(`boards=alpha&after=${h}&wait=10000`);
    setTimeout(() => { post('alpha', 'w', 'wake'); }, 300);
    const r = await waiting;
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(r.body.events[0].message.text, 'wake');
  });

  test('R-EVT-7, R-LEASE-8, R-TEST-6: with nothing to return, a wait ends after min(wait, maxWaitMs) of real time with the head', async () => {
    const h = await head();
    const t0 = Date.now();
    const r = await pull(`boards=alpha&after=${h}&wait=800`);
    const took = Date.now() - t0;
    assert.ok(took >= 750 && took < 3000, `took ${took}`);
    assert.deepEqual([r.body.events, r.body.cursor, r.body.more], [[], h, false]);
    // A non-matching write does not end the wait.
    const t1 = Date.now();
    const waiting = pull(`boards=alpha&after=${h}&wait=800`);
    await post('beta', 'w', 'elsewhere');
    const r2 = await waiting;
    assert.ok(Date.now() - t1 >= 750);
    assert.deepEqual(r2.body.events, []);
  });

  test('R-EVT-7: maxWaitMs 0 turns long-polling off', async () => {
    await s.reset({ maxWaitMs: 0 });
    const t0 = Date.now();
    await pull('boards=alpha&wait=5000');
    assert.ok(Date.now() - t0 < 1000);
    await s.reset();
  });
});

describe('retention and pruning', () => {
  test('R-EVT-13: a pull whose next event is older than the retention gets 410; the head never expires', async () => {
    await s.reset({ eventRetentionMs: 604800000 });
    const a = await post('alpha', 'sync', 'before the window');
    await post('alpha', 'sync', 'also before');
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 8 * 86400000 } });
    const c = await post('alpha', 'sync', 'after eight days');
    const old = await pull(`boards=alpha&after=${a.body.cursor}`);
    assert.deepEqual([old.status, old.body.reason], [410, 'cursor_expired']);
    // The check ignores the filters: the first event on the server after the position decides.
    assert.equal((await pull(`boards=beta&after=${a.body.cursor}`)).status, 410);
    const fresh = await pull(`boards=alpha&after=${c.body.cursor}`);
    assert.deepEqual([fresh.status, fresh.body.events, fresh.body.cursor], [200, [], c.body.cursor]);
  });

  test('R-EVT-13: an old read cursor with only new events after it is not expired; the reset cursor works', async () => {
    const r = await s.reset({ eventRetentionMs: 604800000 });
    const a = await post('alpha', 'sync', 'A');
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 8 * 86400000 } });
    const read = await s.req('GET', `/boards/alpha/messages/${a.body.message.id}`, { person: 'alice' });
    assert.equal(read.body.cursor, a.body.cursor);
    const d = await post('alpha', 'sync', 'D');
    const pulled = await pull(`boards=alpha&after=${read.body.cursor}`);
    assert.deepEqual(pulled.body.events.map((e) => e.cursor), [d.body.cursor]);
    assert.equal((await pull(`boards=alpha&after=${r.body.cursor}`)).status, 410);
  });

  test('R-TEST-12, R-EVT-13: prune deletes the old prefix, keeps the watermark, and answers 410 below it', async () => {
    await s.reset({ eventRetentionMs: 604800000 });
    const a = await post('alpha', 'sync', 'first');
    const b = await post('alpha', 'sync', 'second');
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 8 * 86400000 } });
    const c = await post('alpha', 'sync', 'after eight days');
    const pr = await s.req('POST', '/test/prune', { token: CONTROL, body: {} });
    assert.deepEqual(pr.body, { pruned: 2 });
    const below = await pull(`boards=alpha&after=${a.body.cursor}`);
    assert.deepEqual([below.status, below.body.reason], [410, 'cursor_expired']);
    const at = await pull(`boards=alpha&after=${b.body.cursor}`);
    assert.deepEqual(at.body.events.map((e) => e.cursor), [c.body.cursor]);
    assert.equal((await pull('boards=alpha')).status, 410);
    assert.deepEqual((await s.req('POST', '/test/prune', { token: CONTROL, body: {} })).body, { pruned: 0 });
    assert.equal(await head(), c.body.cursor);
  });
});
