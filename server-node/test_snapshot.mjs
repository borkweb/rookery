// test_snapshot.mjs — the board snapshot (R-SNAP-1 to R-SNAP-7): its pages, its position tokens, its cursor and the
// consistency guarantee, its records against the thread read, and its refusals. The conformance suite holds the black-box
// cases; these pin the parts that would let a wrong server pass them by luck: the order across roots and replies, a
// token after its message is deleted or moved, a lapsed claim, the claim token, stubs and the check order.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { PAGE_BYTES } from './lib/api/snapshot.mjs';
import { hashToken } from './lib/config.mjs';
import { CONTROL, HERE, ROOT, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });
beforeEach(() => s.reset());

const as = (person, method, path, body) => s.req(method, path, { person, body });
const post = async (text, board = 'alpha', person = 'alice') => (await as(person, 'POST', `/boards/${board}/messages`, { channel: 's', text })).body.message.id;
const reply = async (root, text, board = 'alpha') => (await as('alice', 'POST', `/boards/${board}/messages/${root}/replies`, { text })).body.message.id;
const snap = (board = 'alpha', q = '', person = 'bob') => as(person, 'GET', `/boards/${board}/snapshot${q ? `?${q}` : ''}`);
const reason = (r) => [r.status, r.body?.reason];
const head = async () => (await as('alice', 'GET', '/events/head')).body.cursor;

// Every page of one paging, from the start: [{page body}].
async function pages(board = 'alpha', limit = 1, person = 'bob') {
  const out = [];
  let q = `limit=${limit}`;
  for (let i = 0; i < 1000; i++) {
    const r = await snap(board, q, person);
    assert.equal(r.status, 200, r.text);
    out.push(r.body);
    if (!r.body.more) return out;
    q = `limit=${limit}&after=${r.body.next}`;
  }
  throw new Error('the snapshot did not end');
}
const ids = (ps) => ps.flatMap((p) => p.messages.map((m) => m.id));
// A thread read's link as a snapshot page shows it: the target without message and task (R-SNAP-6).
const slim = (l) => { const { message, task, ...target } = l.target; return { ...l, target }; };

// Validates [schema, instance] pairs with ci/check_shapes.py, as test_writes.mjs does. null when uv is not installed;
// in CI (CI=true) a missing uv fails instead.
function checkShapes(cases) {
  const r = spawnSync('uv', ['run', '--quiet', '--with', 'jsonschema>=4.23,<5', 'python', '-B', '-I', join(HERE, 'ci', 'check_shapes.py'), join(ROOT, 'spec', 'schemas')], { input: JSON.stringify(cases), encoding: 'utf8', timeout: 120000 });
  if (r.error?.code === 'ENOENT') {
    assert.notEqual(process.env.CI, 'true', 'uv is not installed, and CI must run the contract schema check: set up uv in the job');
    return null;
  }
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

describe('pages (R-SNAP-1, R-SNAP-2)', () => {
  test('R-SNAP-1, R-SNAP-2: a snapshot pages the undeleted messages, roots and replies, in insertion order, and leaves out a deleted one', async () => {
    const a = await post('A');
    const b = await post('B');
    const c = await post('C');
    const r1 = await reply(a, 'R1');
    const r2 = await reply(b, 'R2');
    const d = await post('D');
    assert.equal((await as('alice', 'DELETE', `/boards/alpha/messages/${d}`)).status, 200);
    await post('on beta', 'beta');
    const ps = await pages('alpha', 1);
    assert.equal(ps.length, 5);
    assert.deepEqual(ids(ps), [a, b, c, r1, r2]);
    for (const [i, p] of ps.entries()) {
      assert.deepEqual(Object.keys(p).sort(), (i < 4 ? ['board', 'cursor', 'links', 'messages', 'more', 'next', 'tasks'] : ['board', 'cursor', 'links', 'messages', 'more', 'tasks']));
      assert.equal(p.board, 'alpha');
      assert.equal(p.more, i < 4, `page ${i}: more exactly when next`);
      assert.equal('next' in p, i < 4);
    }
    const whole = (await snap('alpha')).body;
    assert.deepEqual(whole.messages.map((m) => m.id), [a, b, c, r1, r2], 'the default limit of 100 takes the board in one page');
    assert.equal(whole.more, false);
    assert.equal(ids(await pages('alpha', 2)).join(), [a, b, c, r1, r2].join(), 'pages of 2 give the same order');
  });

  test('R-SNAP-1: each task view and link rides on the page of its root, and nowhere else', async () => {
    const a = await post('A');
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 's', text: 'T' })).body.message.id;
    const tr = await reply(t, 'on T');
    const link = (await as('alice', 'POST', `/boards/alpha/messages/${t}/links`, { to: a })).body.link;
    const ps = await pages('alpha', 1);
    assert.deepEqual(ids(ps), [a, t, tr]);
    assert.deepEqual(ps.map((p) => p.tasks.map((x) => x.ref)), [[], [`test:alpha:${t}`], []]);
    assert.deepEqual(ps.map((p) => p.links.map((l) => l.id)), [[], [link.id], []]);
    const thread = (await as('bob', 'GET', `/boards/alpha/messages/${t}`)).body;
    assert.deepEqual(ps[1].tasks[0].task, thread.task);
    assert.deepEqual(ps[1].links, thread.links.map(slim));
    assert.deepEqual(ps[1].messages[0], thread.message);
    assert.deepEqual(ps[2].messages[0], thread.replies[0]);
  });

  test('R-SNAP-2: the token names a position, so a deleted or moved last message still gives the next page', async () => {
    const [m1, m2, m3, m4] = [await post('1'), await post('2'), await post('3'), await post('4')];
    const first = (await snap('alpha', 'limit=2')).body;
    assert.deepEqual(first.messages.map((m) => m.id), [m1, m2]);
    assert.equal(first.more, true);
    assert.match(first.next, /^[A-Za-z0-9._~-]{1,256}$/);
    assert.equal((await as('alice', 'DELETE', `/boards/alpha/messages/${m2}`)).status, 200);
    let r = await snap('alpha', `limit=2&after=${first.next}`);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.messages.map((m) => m.id), [m3, m4]);
    assert.equal(r.body.more, false);
    assert.equal('next' in r.body, false);
    const again = (await snap('alpha', 'limit=1')).body;
    assert.deepEqual(again.messages.map((m) => m.id), [m1]);
    assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${m1}/move`, { to: 'beta' })).status, 200);
    r = await snap('alpha', `limit=5&after=${again.next}`);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.messages.map((m) => m.id), [m3, m4], 'a limit may change between pages');
  });

  test('R-SNAP-2: a limit above maxPageSize is served as maxPageSize', async () => {
    const small = await testServer({ limits: { maxPageSize: 100 } });
    try {
      for (let i = 0; i < 101; i++) await small.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 's', text: `m${i}` } });
      const r = await small.req('GET', '/boards/alpha/snapshot?limit=101', { person: 'bob' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.messages.length, 100);
      assert.equal(r.body.more, true);
      const rest = await small.req('GET', `/boards/alpha/snapshot?limit=1000&after=${r.body.next}`, { person: 'bob' });
      assert.deepEqual(rest.body.messages.map((m) => m.text), ['m100']);
    } finally { await small.close(); }
  });

  test('R-SNAP-1, R-SNAP-2: board, then read, then limit and after; a token of another board or position is 400 usage', async () => {
    await post('1');
    await post('2');
    await post('on beta', 'beta');
    await post('on beta 2', 'beta');
    assert.deepEqual(reason(await snap('alpha', '', 'carol')), [403, 'forbidden']);
    assert.deepEqual(reason(await snap('alpha', 'after=garbage&limit=0', 'carol')), [403, 'forbidden'], 'read comes before the arguments');
    assert.deepEqual(reason(await snap('nosuch')), [404, 'board_not_found']);
    assert.deepEqual(reason(await snap('nosuch', 'limit=0', 'carol')), [404, 'board_not_found'], 'the board comes first');
    for (const q of ['after=garbage', 'after=', 'limit=0', 'limit=-1', 'limit=1.5', 'limit=abc', 'limit=']) assert.deepEqual(reason(await snap('alpha', q)), [400, 'usage'], q);
    const betaNext = (await snap('beta', 'limit=1')).body.next;
    assert.deepEqual(reason(await snap('alpha', `after=${betaNext}`)), [400, 'usage'], 'a token of beta on alpha');
    const next = (await snap('alpha', 'limit=1')).body.next;
    const [pos, mac] = next.split('.');
    assert.deepEqual(reason(await snap('alpha', `after=${(parseInt(pos, 36) + 1).toString(36)}.${mac}`)), [400, 'usage'], 'another position');
    const search = (await as('bob', 'GET', '/search?q=on&limit=1')).body.next;
    assert.deepEqual(reason(await snap('beta', `after=${search}`)), [400, 'usage'], 'a search token');
  });
});

describe('cursor and consistency (R-SNAP-3)', () => {
  test('R-SNAP-3: the page cursor is the head when read, and a post between pages is in the events after the first cursor', async () => {
    await post('1');
    await post('2');
    const first = (await snap('alpha', 'limit=1')).body;
    assert.equal(first.cursor, await head());
    const m3 = await post('3');
    const rest = (await snap('alpha', `limit=1&after=${first.next}`)).body;
    assert.equal(rest.cursor, await head());
    const ev = (await as('bob', 'GET', `/events?boards=alpha&after=${first.cursor}`)).body.events;
    assert.deepEqual(ev.map((e) => [e.type, e.message.id]), [['message.posted', m3]]);
  });

  test('R-SNAP-3: a thread moved in between pages is in no page; its move event and one thread read complete the copy', async () => {
    const n = await post('N', 'beta');
    const nr = await reply(n, 'NR', 'beta');
    await post('1');
    await post('2');
    const first = (await snap('alpha', 'limit=1')).body;
    assert.equal((await as('alice', 'POST', `/boards/beta/messages/${n}/move`, { to: 'alpha' })).status, 200);
    const copy = new Map();
    for (const m of first.messages) copy.set(m.id, m);
    let p = first;
    while (p.more) {
      p = (await snap('alpha', `limit=1&after=${p.next}`)).body;
      for (const m of p.messages) copy.set(m.id, m);
    }
    assert.equal(copy.has(n) || copy.has(nr), false, 'the moved thread kept its place before the boundary');
    const ev = (await as('bob', 'GET', `/events?boards=alpha&after=${first.cursor}`)).body.events;
    assert.deepEqual(ev.map((e) => [e.type, e.payload]), [['message.moved', { from: 'beta', to: 'alpha' }]]);
    for (const e of ev) copy.set(e.message.id, e.message);
    const thread = (await as('bob', 'GET', `/boards/alpha/messages/${n}`)).body;
    copy.set(thread.message.id, thread.message);
    for (const m of thread.replies) copy.set(m.id, m);
    const fresh = (await snap('alpha')).body.messages;
    assert.deepEqual([...copy.keys()].sort(), fresh.map((m) => m.id).sort());
    for (const m of fresh) assert.deepEqual(copy.get(m.id), m, m.id);
  });

  test('R-SNAP-3: a thread moved out after the first page shows message.moved from the board, and is in no later page', async () => {
    await post('1');
    const t = await post('T');
    await reply(t, 'TR');
    const first = (await snap('alpha', 'limit=1')).body;
    assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${t}/move`, { to: 'beta' })).status, 200);
    const rest = (await snap('alpha', `limit=10&after=${first.next}`)).body;
    assert.deepEqual(rest.messages, []);
    assert.equal(rest.more, false);
    const ev = (await as('bob', 'GET', `/events?boards=alpha&after=${first.cursor}`)).body.events;
    assert.deepEqual(ev.map((e) => [e.type, e.board, e.payload]), [['message.moved', 'alpha', { from: 'alpha', to: 'beta' }]]);
  });
});

describe('records (R-SNAP-4)', () => {
  test('R-SNAP-4: a claimed task shows its claim and never the token; a lapsed claim reads ready; the snapshot writes nothing', async () => {
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 's', text: 'T' })).body.message.id;
    const claim = (await as('alice', 'POST', `/boards/alpha/tasks/${t}/claim`, { leaseMs: 60000 })).body;
    assert.match(claim.token, /^[0-9a-f]{32}$/);
    let r = await snap('alpha');
    assert.equal(r.text.includes(claim.token), false, 'no claim token in the body');
    assert.equal(r.text.includes(hashToken(claim.token)), false, 'no token hash in the body');
    assert.equal(r.body.tasks[0].task.state, 'claimed');
    assert.equal(r.body.tasks[0].task.claim.by, 'alice');
    assert.deepEqual(r.body.tasks[0].task, (await as('bob', 'GET', `/boards/alpha/messages/${t}`)).body.task);
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 61000 } });
    const before = await head();
    r = await snap('alpha');
    const thread = (await as('bob', 'GET', `/boards/alpha/messages/${t}`)).body;
    assert.equal(r.body.tasks[0].task.state, 'ready', 'a lapsed claim reads ready');
    assert.equal(r.body.tasks[0].task.claim, null);
    assert.equal(r.body.messages[0].labels['board.task'], 'ready');
    assert.deepEqual(r.body.tasks[0].task, thread.task);
    assert.deepEqual(r.body.messages[0], thread.message);
    assert.equal(await head(), before, 'the snapshot recorded no lapse');
  });

  test('R-SNAP-4, R-SNAP-6: a link to a board the reader cannot read is the stub that the thread read shows; a reader gets the slim target', async () => {
    const target = await post('secret');
    const src = await post('source', 'beta', 'carol');
    assert.equal((await as('alice', 'POST', `/boards/beta/messages/${src}/links`, { to: `alpha:${target}` })).status, 201);
    const r = await snap('beta', '', 'carol');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.links.length, 1);
    assert.deepEqual(Object.keys(r.body.links[0].target).sort(), ['board', 'id', 'ref', 'status', 'stub']);
    assert.equal(r.body.links[0].target.stub, true);
    assert.equal(r.text.includes('secret'), false);
    assert.deepEqual(r.body.links, (await as('carol', 'GET', `/boards/beta/messages/${src}`)).body.links);
    const bob = await snap('beta', '', 'bob');
    const full = bob.body.links[0].target;
    assert.equal(full.stub, false, 'bob reads alpha, so his snapshot has a target that is not a stub');
    assert.deepEqual(Object.keys(full).sort(), ['board', 'id', 'kind', 'ref', 'status', 'stub']);
    assert.equal(bob.text.includes('secret'), false, 'the target message is not in the page');
    assert.equal((await as('bob', 'GET', `/boards/beta/messages/${src}`)).body.links[0].target.message.text, 'secret', 'the thread read keeps the full target');
  });
});

describe('page size (R-SNAP-6, R-SNAP-7)', () => {
  test('R-SNAP-6: a link target in a snapshot carries ref, board, id, status, stub and kind, and no message or task', async () => {
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 's', text: 'x'.repeat(500) })).body.message.id;
    const a = await post('A');
    assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${a}/links`, { to: t })).status, 201);
    const r = await snap('alpha', '', 'bob');
    const target = r.body.links[0].target;
    assert.deepEqual(Object.keys(target).sort(), ['board', 'id', 'kind', 'ref', 'status', 'stub']);
    assert.equal(target.stub, false);
    assert.equal(target.kind, 'task');
    const thread = (await as('bob', 'GET', `/boards/alpha/messages/${a}`)).body;
    assert.equal(target.status, thread.links[0].target.status);
    assert.equal(r.text.split('x'.repeat(500)).length - 1, 1, "the task's text is in the page once, in its own message");
    assert.ok(thread.links[0].target.message && thread.links[0].target.task, 'the thread read keeps the full target');
  });

  test('R-SNAP-7: a snapshot page of large messages ends early under 4 MiB, and the paging still gives every message once', async () => {
    const labels = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, 'v'.repeat(256)]));
    const posted = [];
    for (let i = 0; i < 100; i++) posted.push((await as('alice', 'POST', '/boards/alpha/messages', { channel: 's', text: '\u{1F600}'.repeat(10000), labels })).body.message.id);
    const seen = [];
    let q = 'limit=100';
    let first = null;
    for (;;) {
      const r = await snap('alpha', q);
      assert.equal(r.status, 200);
      assert.ok(Buffer.byteLength(r.text) <= PAGE_BYTES, `a page of ${Buffer.byteLength(r.text)} bytes`);
      first ??= r.body;
      seen.push(...r.body.messages.map((m) => m.id));
      if (!r.body.more) break;
      q = `limit=100&after=${r.body.next}`;
    }
    assert.ok(first.messages.length < 100, `the first page held ${first.messages.length} messages`);
    assert.equal(first.more, true);
    assert.deepEqual(seen, posted);
  });

  test('R-SNAP-6, R-SNAP-7: a snapshot of 14 roots with 1,000 links each (about 4.7 MB of slim links) ends early, and no link target carries its message', async () => {
    const st = s.app.store;
    const root = await post('root');
    const target = await post('T'.repeat(10000), 'beta');
    st.write(() => {
      const copy = (src, n, prefix) => st.run(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
         INSERT INTO messages (id, board, channel, text, text_fold, by, created_at)
         SELECT printf('msg_%s%08d', ?, i), m.board, m.channel, m.text, m.text_fold, m.by, m.created_at FROM c, messages m WHERE m.id = ? ORDER BY i`,
        n, prefix, src,
      );
      copy(root, 13, 'snr');
      // 1,000 links from each root to the one target, one for each of 1,000 persons (a link is one per person and
      // pair, R-LINK-1), so that the seed stays small.
      st.run(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1000)
              INSERT INTO links (id, from_id, to_id, by, person, created_at, seen)
              SELECT printf('lnk_%s%04d', substr(r.id, 5), i), r.id, ?, printf('p%04d', i), printf('p%04d', i), 0, 'message'
              FROM messages r, c WHERE r.id = ? OR r.id LIKE 'msg_snr%' ORDER BY r.seq, i`, target, root);
    });
    const pagesSeen = [];
    let q = 'limit=100';
    for (;;) {
      const r = await snap('alpha', q);
      assert.equal(r.status, 200);
      assert.ok(Buffer.byteLength(r.text) <= PAGE_BYTES, `a page of ${Buffer.byteLength(r.text)} bytes`);
      assert.equal(r.text.includes('TTTTTTTTTT'), false, 'no link target carries its message');
      pagesSeen.push(r.body);
      if (!r.body.more) break;
      q = `limit=100&after=${r.body.next}`;
    }
    assert.ok(pagesSeen.length > 1, 'the 14 roots do not fit one page');
    assert.equal(pagesSeen[0].messages.length < 14, true);
    assert.equal(pagesSeen.flatMap((p) => p.messages).length, 14);
    assert.equal(pagesSeen.flatMap((p) => p.links).length, 14000);
    for (const p of pagesSeen) {
      const roots = new Set(p.messages.map((m) => `test:alpha:${m.id}`));
      assert.ok(p.links.every((l) => roots.has(l.from)), 'each link rides on the page of its root');
    }
  });

  test('R-SNAP-7: a snapshot page counts its envelope: two messages that would make a body 50 bytes over 4 MiB are split, and 100 bytes under are not', async () => {
    const st = s.app.store;
    const [m1, m2, m3] = [await post('1'), await post('2'), await post('3')];
    const setText = (id, text) => st.write(() => st.run('UPDATE messages SET text = ? WHERE id = ?', text, id));
    setText(m1, 'a'.repeat(2000000));
    setText(m2, 'b'.repeat(2000000));
    const both = await snap('alpha', 'limit=2');
    assert.deepEqual(both.body.messages.map((m) => m.id), [m1, m2]);
    const room = PAGE_BYTES - Buffer.byteLength(both.text);
    setText(m2, 'b'.repeat(2000000 + room - 100));
    const under = await snap('alpha', 'limit=2');
    assert.equal(Buffer.byteLength(under.text), PAGE_BYTES - 100);
    assert.deepEqual(under.body.messages.map((m) => m.id), [m1, m2], 'a body 100 bytes under the bound keeps both');
    setText(m2, 'b'.repeat(2000000 + room + 50));
    const over = await snap('alpha', 'limit=2');
    assert.ok(Buffer.byteLength(over.text) <= PAGE_BYTES);
    assert.deepEqual(over.body.messages.map((m) => m.id), [m1], 'a body 50 bytes over the bound ends after m1');
    const rest = (await snap('alpha', `limit=2&after=${over.body.next}`)).body;
    assert.deepEqual(rest.messages.map((m) => m.id), [m2, m3]);
  });

  test('R-SNAP-7 at the byte: with a task root just before T, a page that would be 1 byte over ends before T, and one at the estimate\'s exact bound keeps it', async () => {
    // The page counts every record (the task root's task view too), a comma after each record and the longest next
    // token. Its slack over the real body is the next token (the estimate takes 35 characters; the page's own token can
    // be shorter) and the comma it counts after the first record of each array that has one (messages and tasks here).
    const st = s.app.store;
    const fill = await post('f');
    // 40 small messages: their commas outweigh the slack of the next token, so a page that left commas out would pass.
    const small = [];
    for (let i = 0; i < 40; i++) small.push(await post(`s${i}`));
    const task = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 's', text: 'a task root near the bound', claim: false })).body.message.id;
    const T = await post('T');
    const tail = await post('tail');
    const setText = (id, text) => st.write(() => st.run('UPDATE messages SET text = ? WHERE id = ?', text, id));
    setText(fill, 'f'.repeat(4000000));
    const page = async () => {
      const r = await snap('alpha', 'limit=43');
      assert.equal(r.status, 200);
      return { r, size: Buffer.byteLength(r.text), ids: r.body.messages.map((m) => m.id) };
    };
    const first = await page();
    assert.deepEqual(first.ids, [fill, ...small, task, T], 'the page holds T while the body is small');
    assert.ok(first.r.body.tasks.length === 1 && first.r.body.more, 'the task record and the next token are on the page');
    const slack = 35 - Buffer.byteLength(first.r.body.next) + 2;
    // Grow T so that the page with T would be exactly at the estimate's bound: it keeps T.
    const sizeAt = async (n) => { setText(T, 'x'.repeat(n)); return page(); };
    const grow = (want) => 1 + (want - first.size);
    const atBound = await sizeAt(grow(PAGE_BYTES - slack));
    assert.equal(atBound.size, PAGE_BYTES - slack);
    assert.deepEqual(atBound.ids, [fill, ...small, task, T], `a body of ${atBound.size} bytes (the estimate exactly ${PAGE_BYTES}) keeps T`);
    // One byte more, so that the estimate is exactly 1 byte over the bound: the page ends before T. A bound loosened by
    // even 1 byte would keep T here.
    const over = await sizeAt(grow(PAGE_BYTES - slack + 1));
    assert.ok(over.size <= PAGE_BYTES, `${over.size} bytes`);
    assert.deepEqual(over.ids, [fill, ...small, task], 'a body whose estimate would be 1 byte over 4 MiB ends before T');
    const rest = (await snap('alpha', `limit=43&after=${over.r.body.next}`)).body;
    assert.deepEqual(rest.messages.map((m) => m.id), [T, tail]);
  });

  test('R-SNAP-7: a message whose records alone pass 4 MiB is sent on its own page', async () => {
    const st = s.app.store;
    const before = await post('before');
    const huge = await post('huge');
    const after = await post('after');
    st.write(() => st.run('UPDATE messages SET text = ? WHERE id = ?', 'h'.repeat(PAGE_BYTES + 1), huge));
    const p1 = (await snap('alpha', 'limit=10')).body;
    assert.deepEqual(p1.messages.map((m) => m.id), [before]);
    assert.equal(p1.more, true);
    const p2 = await snap('alpha', `limit=10&after=${p1.next}`);
    assert.deepEqual(p2.body.messages.map((m) => m.id), [huge]);
    assert.ok(Buffer.byteLength(p2.text) > PAGE_BYTES);
    assert.equal(p2.body.more, true);
    const p3 = (await snap('alpha', `limit=10&after=${p2.body.next}`)).body;
    assert.deepEqual(p3.messages.map((m) => m.id), [after]);
    assert.equal(p3.more, false);
  });
});

test('R-SNAP-5: meta lists board-snapshot, and each page validates against snapshotPage', async (t) => {
  const meta = (await as('alice', 'GET', '/meta')).body;
  assert.ok(meta.capabilities.includes('board-snapshot'));
  assert.equal(meta.contract.current, '0.4.0');
  const target = await post('target');
  const t1 = (await as('alice', 'POST', '/boards/beta/tasks', { channel: 's', text: 'T' })).body.message.id;
  assert.equal((await as('carol', 'POST', `/boards/beta/tasks/${t1}/claim`, { leaseMs: 60000 })).status, 200);
  await reply(t1, 'R', 'beta');
  assert.equal((await as('alice', 'POST', `/boards/beta/messages/${t1}/links`, { to: `alpha:${target}` })).status, 201);
  await post('last', 'beta');
  const pagesOf = async (person) => {
    const first = (await snap('beta', 'limit=2', person)).body;
    const rest = (await snap('beta', `limit=2&after=${first.next}`, person)).body;
    assert.equal(first.more, true);
    assert.equal(rest.more, false);
    return [first, rest];
  };
  const [stub, full] = [await pagesOf('carol'), await pagesOf('bob')];
  assert.equal(stub[0].links[0].target.stub, true);
  assert.equal(full[0].links[0].target.stub, false);
  assert.equal(stub[0].tasks[0].task.state, 'claimed');
  const results = checkShapes([...stub, ...full].map((p) => ['envelopes.schema.json#/$defs/snapshotPage', p]));
  if (results === null) return void t.skip('uv is not installed, so the contract schemas were not checked');
  assert.deepEqual(results, [[], [], [], []], JSON.stringify(results));
  const broken = checkShapes([['envelopes.schema.json#/$defs/snapshotPage', { ...stub[0], next: undefined }], ['envelopes.schema.json#/$defs/snapshotPage', { ...stub[1], next: stub[0].next }]].map(([s, p]) => [s, JSON.parse(JSON.stringify(p))]));
  assert.ok(broken.every((errs) => errs.length > 0), `a page with more and next out of step passed: ${JSON.stringify(broken)}`);
});
