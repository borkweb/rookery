// test_idempotency.mjs — idempotency for posts (R-IDEM-1 to R-IDEM-7) and the side-effect rules (R-VER-4, R-PREC-6).
// The R-IDEM-6 race is in test_races.mjs.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CONTROL, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });
const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;

describe('idempotency for posts', () => {
  test('R-IDEM-1: a key that breaks the grammar is 400 usage, and so is one of 129 characters', async () => {
    for (const key of ['a'.repeat(129), '-leading', 'has space']) {
      const r = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key, body: { channel: 'k', text: 'x' } });
      assert.deepEqual([r.status, r.body.reason], [400, 'usage'], key);
    }
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'a'.repeat(128), body: { channel: 'k', text: 'x' } })).status, 201);
  });

  test('R-IDEM-2, R-EVT-1: a repeat returns the original, even with another payload, and emits nothing', async () => {
    const first = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'job:1', body: { channel: 'idem/x', text: 'payload 0' } });
    assert.equal(first.status, 201);
    const h = await head();
    const again = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'job:1', body: { channel: 'other/channel', text: 'a different payload' } });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { ...first.body, replayed: true });
    assert.equal(await head(), h);
  });

  test('R-IDEM-3: the scope is the actor, the board and the kind', async () => {
    const ids = new Set();
    const send = async (o) => { const r = await s.req('POST', `/boards/${o.board ?? 'alpha'}/messages`, { key: 'same', body: { channel: 'scope', text: 'x' }, ...o }); assert.equal(r.status, 201, JSON.stringify(o)); ids.add(r.body.message.id); };
    await send({ person: 'alice' });
    await send({ person: 'bob' });
    await send({ person: 'alice', agent: 'claude:a' });
    await send({ person: 'alice', agent: 'claude:b' });
    await send({ person: 'alice', board: 'beta' });
    assert.equal(ids.size, 5);
  });

  test('R-IDEM-5, R-PREC-6: a request that fails records no key; a retry runs fresh', async () => {
    const bad = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'p1', body: { channel: 'Bad', text: 'x' } });
    assert.equal(bad.body.reason, 'invalid_channel');
    const late = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'p2', body: { channel: 'x', blocks: [{ schema: 'nope@1', data: {} }] } });
    assert.equal(late.body.reason, 'schema_not_found');
    for (const key of ['p1', 'p2']) {
      const ok = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key, body: { channel: 'good', text: 'x' } });
      assert.equal(ok.status, 201, key);
      assert.equal(ok.body.replayed, undefined);
    }
  });

  test('R-VER-4: a refused version records no key, no message and no event', async () => {
    const h = await head();
    const old = await s.req('POST', '/boards/alpha/messages', { version: '0.0.1', key: 'k-ver', body: { channel: 'v', text: 'from an old client' } });
    assert.equal(old.status, 426);
    const old2 = await s.req('POST', '/boards/alpha/messages', { person: 'alice', version: '0.1.0', key: 'k-ver', body: { channel: 'v', text: 'withdrawn' } });
    assert.equal(old2.status, 426);
    assert.equal(await head(), h);
    const ok = await s.req('POST', '/boards/alpha/messages', { person: 'alice', version: '0.2.0', key: 'k-ver', body: { channel: 'v', text: 'from a current client' } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.replayed, undefined);
  });

  test('R-IDEM-7: a create key still replays after the clock moves 8 days', async () => {
    const first = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'old', body: { channel: 'o', text: 'x' } });
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 8 * 86400000 } });
    const again = await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'old', body: { channel: 'o', text: 'x' } });
    assert.deepEqual([again.status, again.body.message.id, again.body.cursor], [200, first.body.message.id, first.body.cursor]);
  });
});
