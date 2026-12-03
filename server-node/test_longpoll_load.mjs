// test_longpoll_load.mjs — long-polls must not stall the server (the brief's long-poll fairness; R-EVT-7, R-TEST-9).
// 100 waiters with a filter that matches nothing sit over a log of 20,000 events. Each commit wakes them all; a
// request sent right after a post must still answer quickly.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { testServer } from './testkit.mjs';

const EVENTS = 20000;
const WAITERS = 100;
const BOUND_MS = 200;
let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

// Copies one real message.posted event n times, as if alice had posted that often to alpha. The copy blocks this
// process's event loop, server included; under a loaded machine that can pass the server's keep-alive timeout. The
// pause at the end lets the server close that idle connection first, so the next request opens a new one instead of
// meeting a reset.
async function seed(cursor, n = EVENTS) {
  const store = s.app.store;
  store.write(() => {
    const row = store.get('SELECT * FROM events WHERE pos = ?', Number(cursor.slice(1)));
    let pos = store.head();
    for (let i = 0; i < n; i++) {
      pos += 1;
      store.run('INSERT INTO events (pos, type, board, actor, created_at, message_id, root_id, root_status, channel, payload, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        pos, row.type, row.board, row.actor, row.created_at, row.message_id, row.root_id, row.root_status, row.channel, row.payload, row.message);
    }
    store.setMeta('head', pos);
  });
  await new Promise((r) => setTimeout(r, 50));
}

// A filter that matches one event past 100,000 that do not match: the pull scans to the head in one answer, so the
// cursor and more keep R-EVT-4's meaning.
const LONG = 100000;

test(`R-EVT-4: a pull over more than ${LONG} positions returns the match, the head and more false`, async () => {
  await s.reset();
  const start = (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
  const first = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'busy', text: 'noise' } });
  await seed(first.body.cursor, LONG + 1000);
  const hit = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'rare', text: 'the one' } });
  const tail = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'busy', text: 'after' } });
  const p = await s.req('GET', `/events?boards=alpha&channel=rare&after=${start}`, { person: 'bob' });
  assert.deepEqual([p.status, p.body.events.map((e) => e.cursor), p.body.more, p.body.cursor], [200, [hit.body.cursor], false, tail.body.cursor]);
  const none = await s.req('GET', `/events?boards=alpha&channel=nomatch&after=${start}`, { person: 'bob' });
  assert.deepEqual([none.status, none.body.events, none.body.more, none.body.cursor], [200, [], false, tail.body.cursor]);
});

test(`R-EVT-7: ${WAITERS} waiting pulls with a channel filter over ${EVENTS} events do not stall a request sent after a post`, async (t) => {
  const start = (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
  const first = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'busy', text: 'noise' } });
  await seed(first.body.cursor);
  const ac = new AbortController();
  // Spread over the three readers of alpha, so no person passes the limit of open long-polls (MAX_WAITS_PER_PERSON).
  const readers = ['alice', 'bob', 'dave'];
  const waits = Array.from({ length: WAITERS }, (_, i) => s.req('GET', `/events?boards=alpha&channel=nomatch&after=${start}&wait=20000`, { person: readers[i % readers.length], signal: ac.signal }).catch(() => null));
  // Start once every waiter has made its first read and waits for a commit.
  for (let i = 0; i < 300 && s.app.notifier.waiters.size < WAITERS; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.app.notifier.waiters.size, WAITERS);
  const times = [];
  try {
    for (let i = 0; i < 5; i++) {
      // The post and a GET /meta sent 20 ms after it, both timed from when they were sent.
      const t0 = Date.now();
      const posted = s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'busy', text: `post ${i}` } }).then((r) => ({ r, ms: Date.now() - t0 }));
      await new Promise((r) => setTimeout(r, 20));
      const t1 = Date.now();
      const meta = await s.req('GET', '/meta', { version: null });
      const metaMs = Date.now() - t1;
      const p = await posted;
      assert.deepEqual([p.r.status, meta.status], [201, 200]);
      times.push(Math.max(p.ms, metaMs));
    }
  } finally {
    ac.abort();
    await Promise.all(waits);
  }
  t.diagnostic(`the slower of each post and its GET /meta: ${times.join(', ')} ms`);
  assert.ok(Math.max(...times) < BOUND_MS, `the slower of each post and its GET /meta took ${times.join(', ')} ms`);
});
