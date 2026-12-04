// test_races.mjs — the race groups that B1 serves, each after the two probes of R-TEST-9 (S-7):
//   R-IDEM-6: 16 posts with one key, 5 times, and a post whose client hangs up after sending it;
//   R-EVT-3: 8 writers and a paging reader, 3 times;
//   R-EVT-10: 4 writers and a reader that reads threads and then pulls after the read's cursor, 3 times;
//   R-CLAIM-2, R-CLAIM-7: 16 actors claim one ready task, 10 times; 16 claim-readies over 4 ready tasks, 5 times;
//     16 completes with one claim's credentials, 5 times;
//   R-LEASE-2: 16 actors claim one lapsed task, 5 times; each lapse is recorded once;
//   R-SHARE-12: 16 actors join one shared task with max 3, 10 times, and with no max; 16 participants complete one
//     task under any and under quorum:3, 5 times each.
// CI runs this file 5 times in a row (C7).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { request } from 'node:http';
import { CONTROL, testServer, TOKENS } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });
const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
const pull = (q, person = 'alice') => s.req('GET', `/events?${q}`, { person });
const post = (o) => s.req('POST', '/boards/alpha/messages', { person: 'alice', ...o });

// Every message.posted event after `from` on alpha, all pages.
async function postedAfter(from) {
  const out = [];
  let c = from;
  for (;;) {
    const r = await pull(`boards=alpha&types=message.posted&after=${c}&limit=500`, 'bob');
    out.push(...r.body.events);
    c = r.body.cursor;
    if (!r.body.more) return out;
  }
}

// R-TEST-9, the write probe: 16 holds of 2 s at once; all answer 200 {held: 2000}, the last within 3 s of the first.
async function writeProbe() {
  const t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: 16 }, () => s.req('POST', '/test/hold', { token: CONTROL, body: { ms: 2000 } }).then((r) => ({ r, at: Date.now() }))));
  for (const { r } of rs) assert.deepEqual([r.status, r.body], [200, { held: 2000 }]);
  const last = Math.max(...rs.map((x) => x.at));
  assert.ok(last - t0 < 3000, `the last hold answered ${last - t0} ms after the first request`);
}

// R-TEST-9, the long-poll probe: reset with maxWaitMs 20000; 15 waits, 1 s, then a post on a 16th connection. The post
// returns within 1 s, and each wait returns that post's event within 1 s of the post's answer.
async function longPollProbe() {
  await s.reset({ maxWaitMs: 20000 });
  const h = await head();
  const waits = Array.from({ length: 15 }, () => pull(`boards=alpha&after=${h}&wait=10000`).then((r) => ({ r, at: Date.now() })));
  await new Promise((r) => setTimeout(r, 1000));
  const t0 = Date.now();
  const p = await post({ body: { channel: 'probe', text: 'wake all' } });
  const answered = Date.now();
  assert.ok(answered - t0 < 1000, `the post took ${answered - t0} ms`);
  for (const { r, at } of await Promise.all(waits)) {
    assert.equal(r.body.events[0].cursor, p.body.cursor);
    assert.equal(r.body.events[0].type, 'message.posted');
    assert.ok(at - answered < 1000, `a wait woke ${at - answered} ms after the post's answer`);
  }
}

async function probes() {
  await writeProbe();
  await longPollProbe();
  await s.reset();
}

describe('R-IDEM-6 race group', () => {
  before(probes);

  test('R-IDEM-6: 16 posts with one key at once: all 2xx, one message, 15 replayed, one event (5 runs)', async () => {
    for (let run = 0; run < 5; run++) {
      const from = await head();
      const key = `race:${run}`;
      const rs = await Promise.all(Array.from({ length: 16 }, () => post({ key, body: { channel: 'race', text: `r${run}` } })));
      assert.ok(rs.every((r) => r.status === 200 || r.status === 201), JSON.stringify(rs.map((r) => r.status)));
      assert.equal(new Set(rs.map((r) => r.body.message.id)).size, 1);
      assert.equal(rs.filter((r) => r.body.replayed === true).length, 15);
      assert.equal((await postedAfter(from)).filter((e) => e.message.id === rs[0].body.message.id).length, 1);
    }
  });

  test('R-IDEM-6, D-56: a post whose client hangs up after sending it still commits once; a retry with its key replays it', async () => {
    const from = await head();
    // Send the whole request, then close the socket before the answer arrives.
    await new Promise((resolve) => {
      const body = JSON.stringify({ channel: 'gone', text: 'hung up' });
      const req = request(`${s.url}/boards/alpha/messages`, { method: 'POST', headers: { 'Waystone-Contract': '0.3.0', Authorization: `Bearer ${TOKENS.alice}`, 'Idempotency-Key': 'k10', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } });
      req.on('error', () => resolve());
      req.on('response', (res) => { res.resume(); resolve(); });
      req.on('finish', () => { req.destroy(); resolve(); });
      req.end(body);
    });
    await new Promise((r) => setTimeout(r, 200));
    const committed = (await postedAfter(from)).filter((e) => e.message.channel === 'gone');
    assert.equal(committed.length, 1, 'the closed connection stopped the write');
    const t0 = Date.now();
    const retry = await post({ key: 'k10', body: { channel: 'gone', text: 'hung up' } });
    assert.ok(Date.now() - t0 < 10000);
    assert.deepEqual([retry.status, retry.body.replayed, retry.body.message.id], [200, true, committed[0].message.id]);
    assert.equal((await postedAfter(from)).filter((e) => e.message.channel === 'gone').length, 1);
  });
});

describe('R-EVT-3 race group', () => {
  before(probes);

  test('R-EVT-3: 8 writers post 50 messages each while a reader pages with limit 7; each event arrives once (3 runs)', async () => {
    for (let run = 0; run < 3; run++) {
      await s.reset();
      const start = await head();
      let done = false;
      const writers = Array.from({ length: 8 }, async (_, w) => {
        for (let i = 0; i < 50; i++) {
          const r = await post({ agent: `writer:${w}`, body: { channel: 'race', text: `w${w} m${i}` } });
          assert.equal(r.status, 201);
        }
      });
      const seen = [];
      const reader = (async () => {
        let cursor = start;
        for (;;) {
          const finished = done;
          const r = await pull(`boards=alpha&after=${cursor}&limit=7`, 'bob');
          assert.equal(r.status, 200);
          seen.push(...r.body.events.map((e) => e.cursor));
          cursor = r.body.cursor;
          if (finished && !r.body.more && r.body.events.length === 0) break;
        }
      })();
      await Promise.all(writers);
      done = true;
      await reader;
      assert.equal(seen.length, 400, `run ${run}`);
      assert.equal(new Set(seen).size, 400);
      assert.deepEqual(seen, (await postedAfter(start)).map((e) => e.cursor));
    }
  });
});

describe('R-EVT-10 race group', () => {
  before(probes);

  // Every message.posted event on alpha in (from, to].
  async function postedBetween(from, to) {
    const out = [];
    let c = from;
    for (;;) {
      const r = await pull(`boards=alpha&types=message.posted&after=${c}&limit=500`, 'bob');
      out.push(...r.body.events);
      c = r.body.cursor;
      if (!r.body.more) return out.filter((e) => posOf(e.cursor) <= posOf(to));
    }
  }
  const posOf = (cursor) => Number(cursor.slice(1));

  test('R-EVT-10: 4 writers post to c while a reader reads threads?channel=c, then pulls after the read\'s cursor; every post a read misses is in the pull after it (3 runs)', async () => {
    for (let run = 0; run < 3; run++) {
      await s.reset();
      const start = await head();
      let done = false;
      const writers = Array.from({ length: 4 }, async (_, w) => {
        for (let i = 0; i < 40; i++) {
          const r = await post({ agent: `writer:${w}`, body: { channel: 'c', text: `w${w} m${i}` } });
          assert.equal(r.status, 201);
        }
      });
      let reads = 0;
      let missed = 0;
      const reader = (async () => {
        for (;;) {
          const finished = done;
          const read = await s.req('GET', '/boards/alpha/threads?channel=c&limit=500', { person: 'bob' });
          assert.equal(read.status, 200);
          const shown = new Set(read.body.threads.map((t) => t.message.id));
          const p = await pull(`boards=alpha&types=message.posted&after=${read.body.cursor}&limit=500`, 'bob');
          assert.equal(p.status, 200);
          const pulled = new Set(p.body.events.map((e) => e.message.id));
          // Every post committed by the time of the pull is in the read or in the pull.
          for (const e of await postedBetween(start, p.body.cursor)) {
            if (!shown.has(e.message.id)) {
              missed++;
              assert.ok(pulled.has(e.message.id), `run ${run}: ${e.message.id} (${e.cursor}) is in neither the read (cursor ${read.body.cursor}) nor the pull after it`);
            }
          }
          reads++;
          if (finished) break;
        }
      })();
      await Promise.all(writers);
      done = true;
      await reader;
      assert.ok(reads > 1, `run ${run}: only ${reads} reads`);
      // The last read came after every write, so it shows all 160 posts.
      assert.equal((await s.req('GET', '/boards/alpha/threads?channel=c&limit=500', { person: 'bob' })).body.threads.length, 160);
      if (run === 0 && process.env.RACE_VERBOSE) process.stdout.write(`# R-EVT-10 run ${run}: ${reads} reads, ${missed} posts after a read's cursor\n`);
    }
  });
});

// 16 actors that may claim on alpha: alice and bob with eight agents each.
const ACTORS = Array.from({ length: 16 }, (_, i) => ({ person: i % 2 ? 'bob' : 'alice', agent: `claude:r${i}` }));
const newTask = async (channel = 'race/t') => (await s.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel, text: 't' } })).body.message.id;
const claimAll = (id, body = {}) => Promise.all(ACTORS.map((a) => s.req('POST', `/boards/alpha/tasks/${id}/claim`, { ...a, body })));
const eventsOf = async (from, id) => {
  const out = [];
  let c = from;
  for (;;) {
    const r = await pull(`boards=alpha&after=${c}&limit=500`, 'bob');
    out.push(...r.body.events.filter((e) => e.message?.id === id));
    c = r.body.cursor;
    if (!r.body.more) return out;
  }
};

describe('R-CLAIM race group', () => {
  before(probes);

  test('R-CLAIM-2: 16 actors claim one ready task at once: one 200 with epoch 1, fifteen 409 task_claimed, one task.claimed (10 runs)', async () => {
    for (let run = 0; run < 10; run++) {
      const id = await newTask();
      const from = await head();
      const rs = await claimAll(id);
      const won = rs.filter((r) => r.status === 200);
      assert.equal(won.length, 1, JSON.stringify(rs.map((r) => r.status)));
      assert.equal(won[0].body.epoch, 1);
      assert.deepEqual(rs.filter((r) => r.status !== 200).map((r) => [r.status, r.body.reason]), Array(15).fill([409, 'task_claimed']));
      assert.equal((await eventsOf(from, id)).filter((e) => e.type === 'task.claimed').length, 1);
    }
  });

  test('R-CLAIM-7: 16 claim-readies over 4 ready tasks: each task claimed once, twelve 409 nothing_ready (5 runs)', async () => {
    for (let run = 0; run < 5; run++) {
      const channel = `race/cr${run}`;
      const ids = [];
      for (let i = 0; i < 4; i++) ids.push(await newTask(channel));
      const rs = await Promise.all(ACTORS.map((a) => s.req('POST', '/boards/alpha/tasks/claim-ready', { ...a, body: { channel } })));
      const won = rs.filter((r) => r.status === 200).map((r) => r.body.message.id);
      assert.deepEqual(won.sort(), [...ids].sort(), JSON.stringify(rs.map((r) => r.status)));
      assert.deepEqual(rs.filter((r) => r.status !== 200).map((r) => [r.status, r.body.reason]), Array(12).fill([409, 'nothing_ready']));
    }
  });

  test('R-CLAIM-2, R-TASK-6: 16 completes with one claim\'s credentials: one completion, one reply, fifteen 409 task_finished (5 runs)', async () => {
    for (let run = 0; run < 5; run++) {
      const id = await newTask();
      const c = (await s.req('POST', `/boards/alpha/tasks/${id}/claim`, { person: 'bob', body: {} })).body;
      const from = await head();
      const body = { epoch: c.epoch, token: c.token, proof: [{ kind: 'url', url: 'https://ci.example.test/1' }] };
      const rs = await Promise.all(ACTORS.map((a) => s.req('POST', `/boards/alpha/tasks/${id}/complete`, { ...a, body })));
      assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => r.status)));
      assert.deepEqual(rs.filter((r) => r.status !== 200).map((r) => [r.status, r.body.reason]), Array(15).fill([409, 'task_finished']));
      const ev = await pull(`boards=alpha&after=${from}&types=task.completed,message.posted&limit=500`, 'bob');
      assert.deepEqual(ev.body.events.map((e) => e.type), ['message.posted', 'task.completed']);
    }
  });
});

describe('R-LEASE race group', () => {
  before(probes);

  test('R-LEASE-2: 16 actors claim one lapsed task at once: one task.expired, one 200 with epoch 2, fifteen 409 task_claimed (5 runs)', async () => {
    for (let run = 0; run < 5; run++) {
      const id = await newTask();
      await s.req('POST', `/boards/alpha/tasks/${id}/claim`, { person: 'dave', body: { leaseMs: 1000 } });
      await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 2000 } });
      const from = await head();
      const rs = await claimAll(id);
      const won = rs.filter((r) => r.status === 200);
      assert.equal(won.length, 1, JSON.stringify(rs.map((r) => r.status)));
      assert.equal(won[0].body.epoch, 2);
      assert.deepEqual(rs.filter((r) => r.status !== 200).map((r) => [r.status, r.body.reason]), Array(15).fill([409, 'task_claimed']));
      const ev = await eventsOf(from, id);
      assert.deepEqual(ev.map((e) => e.type), ['task.expired', 'task.ready', 'task.claimed']);
      assert.deepEqual([ev[0].actor, ev[0].payload], ['dave', { by: 'dave', epoch: 1 }]);
    }
  });

  test('R-LEASE-2, R-LEASE-5: 8 waiting pulls and 8 posts meet one lapse: it is recorded once (5 runs)', async () => {
    for (let run = 0; run < 5; run++) {
      const id = await newTask();
      await s.req('POST', `/boards/alpha/tasks/${id}/claim`, { person: 'dave', body: { leaseMs: 1000 } });
      await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 2000 } });
      const from = await head();
      await Promise.all([
        ...Array.from({ length: 8 }, () => pull(`boards=alpha&after=${from}&types=task.expired&wait=2000`)),
        ...Array.from({ length: 8 }, (_, i) => post({ body: { channel: 'race/lapse', text: `p${i}` } })),
      ]);
      assert.equal((await eventsOf(from, id)).filter((e) => e.type === 'task.expired').length, 1);
    }
  });
});

describe('R-SHARE race group', () => {
  before(probes);
  const shared = async (body) => (await s.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel: 'race/s', text: 't', participation: 'shared', ...body } })).body.message.id;
  const joinAll = (id) => Promise.all(ACTORS.map((a) => s.req('POST', `/boards/alpha/tasks/${id}/join`, { ...a, body: {} })));
  const taskOf = async (id) => (await s.req('GET', `/boards/alpha/messages/${id}`, { person: 'alice' })).body.task;

  test('R-SHARE-12, R-SHARE-4: 16 actors join one shared task with max 3 at once: three 200 with epochs 1 to 3, thirteen 409 task_full, three task.joined (10 runs)', async () => {
    for (let run = 0; run < 10; run++) {
      const id = await shared({ max: 3 });
      const from = await head();
      const rs = await joinAll(id);
      const won = rs.filter((r) => r.status === 200);
      assert.deepEqual(won.map((r) => r.body.epoch).sort(), [1, 2, 3], JSON.stringify(rs.map((r) => r.status)));
      assert.deepEqual(rs.filter((r) => r.status !== 200).map((r) => [r.status, r.body.reason]), Array(13).fill([409, 'task_full']));
      const v = await taskOf(id);
      assert.deepEqual([v.state, v.participants.length], ['claimed', 3]);
      const evs = await eventsOf(from, id);
      assert.equal(evs.filter((e) => e.type === 'task.joined').length, 3);
      assert.equal(evs.filter((e) => e.type === 'labels.changed').length, 1, 'one join fills it');
    }
  });

  test('R-SHARE-12: 16 actors join one shared task with no max at once: sixteen 200 with distinct epochs (5 runs)', async () => {
    for (let run = 0; run < 5; run++) {
      const id = await shared({});
      const rs = await joinAll(id);
      assert.deepEqual(rs.map((r) => r.status), Array(16).fill(200));
      assert.deepEqual(rs.map((r) => r.body.epoch).sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i + 1));
      assert.equal((await taskOf(id)).participants.length, 16);
    }
  });

  for (const completion of ['any', 'quorum:3']) {
    test(`R-SHARE-12: 16 participants complete one task under ${completion} at once: exactly one finishing completion, one task.completed, the rest 409 task_finished (5 runs)`, async () => {
      const need = completion === 'any' ? 1 : 3;
      for (let run = 0; run < 5; run++) {
        const id = await shared({ completion });
        const joins = await joinAll(id);
        const from = await head();
        const proof = [{ kind: 'url', url: 'https://ci.example.test/1' }];
        const rs = await Promise.all(ACTORS.map((a, i) => s.req('POST', `/boards/alpha/tasks/${id}/complete`, { ...a, body: { epoch: joins[i].body.epoch, token: joins[i].body.token, proof } })));
        const ok = rs.filter((r) => r.status === 200);
        assert.equal(ok.length, need, JSON.stringify(rs.map((r) => r.status)));
        assert.equal(ok.filter((r) => r.body.task.state === 'completed').length, 1, 'exactly one request completes the task');
        assert.deepEqual(rs.filter((r) => r.status !== 200).map((r) => [r.status, r.body.reason]), Array(16 - need).fill([409, 'task_finished']));
        const evs = await eventsOf(from, id);
        assert.equal(evs.filter((e) => e.type === 'task.completed').length, 1);
        assert.equal(evs.filter((e) => e.type === 'task.result').length, need);
        assert.equal(evs.filter((e) => e.type === 'task.stopped').length, 16 - need);
      }
    });
  }
});
