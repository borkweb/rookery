// test_read_bounds.mjs — the read bounds (R-BOUND-1 to R-BOUND-4, DEFAULT D-113): the task list's pages and its 4 MiB
// body bound, and the cap on GET /refs (in test_links.mjs). The conformance suite holds the black-box cases; these pin
// the edges a wrong server could pass by luck: a body 1 byte under, at and 1 byte over the bound, the envelope counted,
// one entry over the bound alone on its page, and a token bound to its board and filters.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { PAGE_BYTES } from './lib/pages.mjs';
import { mcpClient, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });
beforeEach(() => s.reset());

const as = (person, method, path, body) => s.req(method, path, { person, body });
const reason = (r) => [r.status, r.body?.reason];
const task = async (text = 'T', channel = 'q', board = 'alpha') => (await as('alice', 'POST', `/boards/${board}/tasks`, { channel, text })).body.message.id;
const list = (q, board = 'alpha') => as('bob', 'GET', `/boards/${board}/tasks${q ? `?${q}` : ''}`);
const setText = (id, text) => s.app.store.write(() => s.app.store.run('UPDATE messages SET text = ? WHERE id = ?', text, id));
const ids = (body) => body.tasks.map((t) => t.message.id);

// Every page of one paging of the task list, from `q`: [{status, text, body}].
async function pages(q) {
  const out = [];
  let next = null;
  for (let i = 0; i < 1000; i++) {
    const r = await list(next ? `${q}&after=${next}` : q);
    assert.equal(r.status, 200, r.text);
    out.push(r);
    assert.equal(r.body.more, 'next' in r.body, 'next is present exactly when more is true');
    if (!r.body.more) return out;
    next = r.body.next;
  }
  throw new Error('the task list did not end');
}

describe('the task list pages (R-BOUND-2)', () => {
  test('R-BOUND-2: next and after page the list in insertion order, each task once, and the last page has no next', async () => {
    const made = [];
    for (let i = 0; i < 5; i++) made.push(await task(`T${i}`));
    const ps = await pages('limit=2');
    assert.deepEqual(ps.map((p) => ids(p.body).length), [2, 2, 1]);
    assert.deepEqual(ps.flatMap((p) => ids(p.body)), made);
    assert.equal(ps[2].body.more, false);
    assert.equal('next' in ps[2].body, false);
    // limit may change between pages.
    const first = (await list('limit=1')).body;
    assert.deepEqual(ids((await list(`limit=10&after=${first.next}`)).body), made.slice(1));
  });

  test('R-BOUND-2: after keeps the filters, and before still bounds the list from above', async () => {
    const a = await task('A');
    const b = await task('B');
    const c = await task('C', 'other');
    const d = await task('D');
    const e = await task('E');
    assert.equal((await as('bob', 'POST', `/boards/alpha/tasks/${b}/claim`, { leaseMs: 60000 })).status, 200);
    const ready = await pages('limit=1&state=ready&channel=q');
    assert.deepEqual(ready.flatMap((p) => ids(p.body)), [a, d, e]);
    const below = (await list(`limit=10&before=${e}&after=${(await list('limit=1')).body.next}`)).body;
    assert.deepEqual(ids(below), [b, c, d]);
  });

  test('R-BOUND-2: a token of other filters, another board, a snapshot or no issue at all gets 400 usage', async () => {
    await task('A');
    await task('B');
    await task('C', 'q', 'beta');
    await task('D', 'q', 'beta');
    const next = (await list('limit=1&state=ready')).body.next;
    assert.equal((await list(`limit=1&state=ready&after=${next}`)).status, 200);
    assert.deepEqual(reason(await list(`limit=1&state=claimed&after=${next}`)), [400, 'usage']);
    assert.deepEqual(reason(await list(`limit=1&state=ready&channel=q&after=${next}`)), [400, 'usage']);
    assert.deepEqual(reason(await list(`limit=1&state=ready&after=${next}`, 'beta')), [400, 'usage']);
    const snap = (await as('bob', 'GET', '/boards/alpha/snapshot?limit=1')).body.next;
    assert.deepEqual(reason(await list(`after=${snap}`)), [400, 'usage']);
    assert.deepEqual(reason(await list('after=x')), [400, 'usage']);
    // The order of a state list does not matter.
    const both = (await list('limit=1&state=ready,claimed')).body.next;
    assert.equal((await list(`limit=1&state=claimed,ready&after=${both}`)).status, 200);
  });
});

describe('the task list byte bound (R-BOUND-1)', () => {
  // Three tasks; the first two fill a page that ends after the second with next, because the third follows. Returns
  // the IDs and the room left under the bound for that page.
  async function edge() {
    const [t1, t2, t3] = [await task('1'), await task('2'), await task('3')];
    setText(t1, 'a'.repeat(2000000));
    setText(t2, 'b'.repeat(2000000));
    const both = await list('limit=2');
    assert.deepEqual(ids(both.body), [t1, t2]);
    assert.equal(both.body.more, true);
    return { t1, t2, t3, room: PAGE_BYTES - Buffer.byteLength(both.text) };
  }

  test('R-BOUND-1: a page 1 byte under and exactly at 4 MiB keeps both entries, and one that would be 1 byte over ends early', async () => {
    const { t1, t2, t3, room } = await edge();
    setText(t2, 'b'.repeat(2000000 + room - 1));
    const under = await list('limit=2');
    assert.equal(Buffer.byteLength(under.text), PAGE_BYTES - 1);
    assert.deepEqual(ids(under.body), [t1, t2], 'a body 1 byte under the bound keeps both');
    setText(t2, 'b'.repeat(2000000 + room));
    const at = await list('limit=2');
    assert.equal(Buffer.byteLength(at.text), PAGE_BYTES);
    assert.deepEqual(ids(at.body), [t1, t2], 'a body of exactly 4 MiB keeps both');
    setText(t2, 'b'.repeat(2000000 + room + 1));
    const over = await list('limit=2');
    assert.ok(Buffer.byteLength(over.text) <= PAGE_BYTES);
    assert.deepEqual(ids(over.body), [t1], 'a body 1 byte over the bound ends after the first entry');
    assert.equal(over.body.more, true);
    const rest = (await list(`limit=2&after=${over.body.next}`)).body;
    assert.deepEqual(ids(rest), [t2, t3]);
    assert.equal(rest.more, false);
  });

  test('R-BOUND-1: an entry whose bytes alone pass 4 MiB is sent alone on its page, with next when a task follows', async () => {
    const [t1, t2, t3] = [await task('before'), await task('huge'), await task('after')];
    setText(t2, 'h'.repeat(PAGE_BYTES + 1));
    const ps = await pages('limit=10');
    assert.deepEqual(ps.map((p) => ids(p.body)), [[t1], [t2], [t3]]);
    assert.ok(Buffer.byteLength(ps[1].text) > PAGE_BYTES);
    assert.equal(ps[1].body.more, true);
    assert.ok(Buffer.byteLength(ps[0].text) <= PAGE_BYTES);
  });

  test('R-BOUND-1: 100 tasks of 10,000 emoji and 16 labels of 256 bytes end the first page early, and the pages give each task once', async () => {
    const labels = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, 'v'.repeat(256)]));
    const made = [];
    for (let i = 0; i < 100; i++) made.push((await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q', text: '\u{1F600}'.repeat(10000), labels })).body.message.id);
    const ps = await pages('limit=100');
    for (const p of ps) assert.ok(Buffer.byteLength(p.text) <= PAGE_BYTES, `a page of ${Buffer.byteLength(p.text)} bytes`);
    assert.ok(ids(ps[0].body).length < 100, `the first page held ${ids(ps[0].body).length} tasks`);
    assert.deepEqual(ps.flatMap((p) => ids(p.body)), made);
  });
});

describe('the thread read pages (R-BOUND-1, R-BOUND-3)', () => {
  const root = async (text = 'R', board = 'alpha') => (await as('alice', 'POST', `/boards/${board}/messages`, { channel: 'c', text })).body.message.id;
  const reply = async (r, text = 'r', board = 'alpha') => (await as('alice', 'POST', `/boards/${board}/messages/${r}/replies`, { text })).body.message.id;
  const link = async (from, to) => assert.equal((await as('alice', 'POST', `/boards/alpha/messages/${from}/links`, { to })).status, 201);
  const read = (id, after = null, board = 'alpha') => as('bob', 'GET', `/boards/${board}/messages/${id}${after ? `?after=${after}` : ''}`);

  // Every page of one thread read: [{status, text, body}].
  async function threadPages(id) {
    const out = [];
    let next = null;
    for (let i = 0; i < 1000; i++) {
      const r = await read(id, next);
      assert.equal(r.status, 200, r.text);
      assert.equal('more' in r.body, false, 'a thread read never carries more');
      out.push(r);
      if (!('next' in r.body)) return out;
      next = r.body.next;
    }
    throw new Error('the thread read did not end');
  }
  const replyIds = (ps) => ps.flatMap((p) => p.body.replies.map((m) => m.id));
  const linkTargets = (ps) => ps.flatMap((p) => p.body.links.map((l) => l.target.id));

  test('R-BOUND-3: the root and its task view, then the replies, then the links, each once; later pages carry no root', async () => {
    const r = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'c', text: 'R' })).body.message.id;
    const replies = [];
    for (let i = 0; i < 4; i++) replies.push(await reply(r, `r${i}`));
    const targets = [];
    for (let i = 0; i < 3; i++) targets.push(await root(`t${i}`));
    for (const t of targets) await link(r, t);
    for (const id of replies) setText(id, 'x'.repeat(1500000));
    for (const id of targets) setText(id, 'y'.repeat(1500000));
    const ps = await threadPages(r);
    assert.ok(ps.length >= 3, `${ps.length} pages`);
    for (const p of ps) assert.ok(Buffer.byteLength(p.text) <= PAGE_BYTES, `a page of ${Buffer.byteLength(p.text)} bytes`);
    assert.equal(ps[0].body.message.id, r);
    assert.equal(ps[0].body.task.state, 'ready');
    for (const p of ps.slice(1)) {
      assert.deepEqual(Object.keys(p.body).sort(), ['cursor', 'links', 'ref', 'replies', ...('next' in p.body ? ['next'] : [])].sort());
      assert.equal(p.body.ref, `test:alpha:${r}`);
    }
    assert.deepEqual(replyIds(ps), replies);
    assert.deepEqual(linkTargets(ps), targets);
    // No page holds a link before a reply of a later page.
    const lastReplyPage = ps.findLastIndex((p) => p.body.replies.length > 0);
    assert.ok(ps.slice(0, lastReplyPage).every((p) => p.body.links.length === 0));
    assert.ok(ps.every((p) => p.body.links.every((l) => l.target.message && l.target.message.text.length === 1500000)), 'thread reads keep the full target');
  });

  test('R-BOUND-3: a thread that fits is one page with no next and no more, as before', async () => {
    const r = await root();
    await reply(r, 'short');
    const one = await read(r);
    assert.deepEqual(Object.keys(one.body).sort(), ['cursor', 'links', 'message', 'ref', 'replies']);
  });

  test('R-BOUND-1: a thread page 1 byte under and exactly at 4 MiB keeps both replies, and one that would be 1 byte over ends early', async () => {
    const r = await root();
    const [r1, r2, r3] = [await reply(r, '1'), await reply(r, '2'), await reply(r, '3')];
    setText(r1, 'a'.repeat(2000000));
    setText(r2, 'b'.repeat(2000000));
    setText(r3, 'c'.repeat(1000000));
    const both = await read(r);
    assert.deepEqual(both.body.replies.map((m) => m.id), [r1, r2]);
    assert.ok('next' in both.body);
    const room = PAGE_BYTES - Buffer.byteLength(both.text);
    for (const [grow, keep] of [[room - 1, true], [room, true], [room + 1, false]]) {
      setText(r2, 'b'.repeat(2000000 + grow));
      const page = await read(r);
      if (keep) {
        assert.equal(Buffer.byteLength(page.text), PAGE_BYTES - room + grow, `grow ${grow}`);
        assert.deepEqual(page.body.replies.map((m) => m.id), [r1, r2], `a body ${room - grow} bytes under the bound keeps both`);
      } else {
        assert.ok(Buffer.byteLength(page.text) <= PAGE_BYTES);
        assert.deepEqual(page.body.replies.map((m) => m.id), [r1], 'a body 1 byte over the bound ends after r1');
        const rest = (await read(r, page.body.next)).body;
        assert.deepEqual(rest.replies.map((m) => m.id), [r2, r3]);
        assert.equal('next' in rest, false);
      }
    }
  });

  test('R-BOUND-1: a reply over 4 MiB is alone on its page, and a root over 4 MiB is alone on the first page', async () => {
    const r = await root();
    const [r1, r2, r3] = [await reply(r, '1'), await reply(r, 'huge'), await reply(r, '3')];
    setText(r2, 'h'.repeat(PAGE_BYTES + 1));
    const ps = await threadPages(r);
    assert.deepEqual(ps.map((p) => p.body.replies.map((m) => m.id)), [[r1], [r2], [r3]]);
    assert.ok(Buffer.byteLength(ps[1].text) > PAGE_BYTES);
    const big = await root();
    const b1 = await reply(big, 'after the root');
    setText(big, 'R'.repeat(PAGE_BYTES + 1));
    const bp = await threadPages(big);
    assert.deepEqual(bp.map((p) => p.body.replies.map((m) => m.id)), [[], [b1]]);
    assert.equal(bp[0].body.message.id, big);
    assert.equal('message' in bp[1].body, false, 'the root is sent once');
  });

  test('R-BOUND-3: the token names a position, so a deleted reply or a removed link does not break it; other tokens get 400 usage', async () => {
    const r = await root();
    const [r1, r2, r3] = [await reply(r, '1'), await reply(r, '2'), await reply(r, '3')];
    setText(r1, 'a'.repeat(3000000));
    setText(r2, 'b'.repeat(3000000));
    const first = await read(r);
    assert.deepEqual(first.body.replies.map((m) => m.id), [r1]);
    assert.equal((await as('alice', 'DELETE', `/boards/alpha/messages/${r1}`)).status, 200);
    const rest = await read(r, first.body.next);
    assert.deepEqual(rest.body.replies.map((m) => m.id), [r2, r3]);
    assert.equal('next' in rest.body, false);
    const other = await root();
    assert.deepEqual(reason(await read(other, first.body.next)), [400, 'usage']);
    assert.deepEqual(reason(await read(r, 'x')), [400, 'usage']);
    assert.deepEqual(reason(await read(r, first.body.next, 'beta')), [400, 'usage'], 'a token of alpha on beta, checked before the message');
    const snap = (await as('bob', 'GET', '/boards/alpha/snapshot?limit=1')).body.next;
    assert.deepEqual(reason(await read(r, snap)), [400, 'usage']);
    // A page that ends inside the links: its last link is removed, and the next page still starts after it.
    const l = await root();
    const targets = [await root(), await root(), await root()];
    for (const t of targets) await link(l, t);
    for (const t of targets) setText(t, 'y'.repeat(1500000));
    const p1 = await read(l);
    assert.deepEqual(p1.body.links.map((x) => x.target.id), targets.slice(0, 2));
    assert.equal((await as('alice', 'DELETE', `/boards/alpha/messages/${l}/links/${p1.body.links[1].id}`)).status, 200);
    const p2 = await read(l, p1.body.next);
    assert.deepEqual(p2.body.links.map((x) => x.target.id), [targets[2]]);
    assert.deepEqual(p2.body.replies, []);
  });

  test('R-BOUND-3: rookery_read with id and after gives the same pages', async () => {
    const { init, tool } = mcpClient({ req: (...a) => s.req(...a) });
    const r = await root();
    const [r1, r2] = [await reply(r, '1'), await reply(r, '2')];
    setText(r1, 'a'.repeat(3000000));
    setText(r2, 'b'.repeat(3000000));
    const sid = await init('bob');
    const http = (await read(r)).body;
    const p1 = await tool('bob', sid, 'rookery_read', { board: 'alpha', id: r });
    assert.deepEqual(p1.json.replies.map((m) => m.id), [r1]);
    assert.equal(p1.json.next, http.next);
    const p2 = await tool('bob', sid, 'rookery_read', { board: 'alpha', id: r, after: p1.json.next });
    assert.deepEqual(p2.json.replies.map((m) => m.id), [r2]);
    assert.equal('message' in p2.json, false);
  });
});
