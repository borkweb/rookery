// test_links.mjs — links (R-LINK-1 to R-LINK-9), link notices (R-LINK-7, R-INBOX-10) and GET /refs (R-LINK-5), the
// parts the conformance suite does not pin: the notice's recorded status, removal rights by exact actor, the notice's
// place among inbox items, and the stubs of D-42 and R-PERM-5.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { MAX_REFS } from './lib/api/links.mjs';
import { MAX_LINKS } from './lib/links.mjs';
import { CONTROL, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const as = (person, method, path, body, agent) => s.req(method, path, { person, agent, body });
const post = async (board = 'beta', person = 'alice', channel = 'l') => (await as(person, 'POST', `/boards/${board}/messages`, { channel, text: 't' })).body.message.id;
const task = async (board = 'alpha', person = 'alice') => (await as(person, 'POST', `/boards/${board}/tasks`, { channel: 'q/l', text: 't' })).body.message.id;
const link = (from, to, o = {}) => as(o.person ?? 'alice', 'POST', `/boards/${o.board ?? 'beta'}/messages/${from}/links`, { to }, o.agent);
const unlink = (from, lid, o = {}) => as(o.person ?? 'alice', 'DELETE', `/boards/${o.board ?? 'beta'}/messages/${from}/links/${lid}`, undefined, o.agent);
const op = (id, name, body = {}, o = {}) => as(o.person ?? 'bob', 'POST', `/boards/alpha/tasks/${id}/${name}`, body, o.agent);
const inbox = async (person = 'alice') => (await as(person, 'GET', '/inbox')).body.items;
const advance = (ms) => s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms } });
const head = async () => (await as('alice', 'GET', '/events/head')).body.cursor;
const reason = (r) => [r.status, r.body?.reason];

describe('link notices (R-LINK-7, R-INBOX-10)', () => {
  before(() => s.reset());

  test('R-LINK-7: the notice keeps the state last recorded, status and task alike, while an unrecorded lapse runs; reads show the lapse (R-LINK-2)', async () => {
    const src = await post();
    const t = await task();
    const lid = (await link(src, `alpha:${t}`)).body.link.id;
    await op(t, 'claim', { leaseMs: 60000 });
    const notice = async () => (await inbox()).find((i) => i.type === 'link' && i.link.id === lid);
    assert.deepEqual([(await notice()).previousStatus, (await notice()).link.target.status], ['ready', 'claimed']);
    await advance(61000);
    const h = await head();
    assert.equal((await as('alice', 'GET', `/refs?ids=alpha:${t}`)).body.refs[0].status, 'ready', 'GET /refs shows the lazy state');
    assert.equal((await as('alice', 'GET', `/boards/beta/messages/${src}/links`)).body.links[0].target.status, 'ready', 'the link list shows the lazy state');
    const n = await notice();
    assert.deepEqual([n.previousStatus, n.link.target.status, n.link.target.task.state, n.link.target.message.labels['board.task']], ['ready', 'claimed', 'claimed', 'claimed'], 'the notice shows the recorded state throughout');
    assert.equal(n.link.target.task.claim.by, 'bob', 'and the recorded claim');
    assert.equal(await head(), h, 'no read recorded the lapse');
    await as('bob', 'POST', '/boards/alpha/messages', { channel: 'x', text: 'records the lapse' });
    const m = await notice();
    assert.deepEqual([m.previousStatus, m.link.target.status, m.link.target.task.state, m.link.target.task.claim], ['claimed', 'ready', 'ready', null]);
  });

  test('R-INBOX-1: a notice takes its place among the items when it opens, and moves when it is replaced', async () => {
    await s.reset();
    const card = async (c) => (await as('alice', 'POST', '/boards/alpha/cards', { status: 'needs-decision', asked: 'a', did: 'd', question: 'q?', channel: c })).body.message.id;
    const c1 = await card('i/1');
    const src = await post();
    const t = await task();
    const lid = (await link(src, `alpha:${t}`)).body.link.id;
    await op(t, 'claim');
    const c2 = await card('i/2');
    const ids = async () => (await inbox()).map((i) => (i.type === 'link' ? i.link.id : i.id.split(':').at(-1)));
    assert.deepEqual(await ids(), [c1, lid, c2]);
    await op(t, 'release', { epoch: 1 }).then(async (r) => r.status === 200 || assert.fail(JSON.stringify(r.body)));
    assert.deepEqual(await ids(), [c1, c2, lid], 'the replaced notice is newer than c2');
    assert.equal((await inbox()).at(-1).previousStatus, 'claimed');
  });

  test('R-INBOX-10: a resolve grant does not resolve another person\'s notice; the person does, and it is gone', async () => {
    await s.reset();
    const src = await post();
    const t = await task();
    const lid = (await link(src, `alpha:${t}`)).body.link.id;
    await op(t, 'claim');
    const path = `/boards/beta/links/${lid}/resolve`;
    assert.deepEqual(reason(await as('bob', 'POST', path, { dismiss: true })), [403, 'forbidden']);
    assert.deepEqual(reason(await as('alice', 'POST', '/boards/beta/links/lnk_000000000missing/resolve', { dismiss: true })), [404, 'link_not_found']);
    assert.deepEqual(reason(await as('alice', 'POST', path, {})), [400, 'usage']);
    assert.equal((await as('alice', 'POST', path, { answer: 'seen' })).status, 200);
    assert.deepEqual((await inbox()).filter((i) => i.type === 'link'), []);
  });
});

describe('links (R-LINK-1, R-LINK-8, R-PERM-5)', () => {
  before(() => s.reset());

  test('R-LINK-8: the exact creating actor or its person acting directly removes a link; another actor of the person does not', async () => {
    const src = await post();
    const to = await post('beta', 'bob', 'm');
    const lid = (await link(src, to, { agent: 'claude:x' })).body.link.id;
    assert.deepEqual(reason(await unlink(src, lid, { agent: 'codex:y' })), [403, 'message_not_owned']);
    assert.deepEqual(reason(await unlink(src, lid, { person: 'bob' })), [403, 'message_not_owned'], 'bob wrote the target, not the link');
    assert.equal((await unlink(src, lid, { agent: 'claude:x' })).status, 200);
    const again = (await link(src, to, { agent: 'claude:x' })).body.link.id;
    assert.equal((await unlink(src, again)).status, 200, 'alice, acting directly');
    const bobs = (await link(src, to, { person: 'bob' })).body.link.id;
    assert.deepEqual(reason(await unlink(src, bobs)), [403, 'message_not_owned'], 'alice wrote the source, not bob\'s link');
    assert.deepEqual(reason(await unlink(src, bobs, { person: 'carol' })), [403, 'message_not_owned'], 'carol has write on beta, not manage');
  });

  test('R-LINK-1: each person has one link for a pair, whichever actor repeats it', async () => {
    const src = await post();
    const to = await post();
    const a = await link(src, to);
    const b = await link(src, `test:beta:${to}`, { agent: 'claude:x' });
    assert.deepEqual([a.status, b.status, b.body.replayed, b.body.link.id, b.body.link.by], [201, 200, true, a.body.link.id, 'alice']);
    const c = await link(src, to, { person: 'bob' });
    assert.equal(c.status, 201);
    assert.notEqual(c.body.link.id, a.body.link.id);
    assert.deepEqual((await as('carol', 'GET', `/boards/beta/messages/${src}`)).body.links.map((l) => l.by), ['alice', 'bob']);
  });

  test('R-PERM-5: link.added shows the target as a stub, since every reader of the source board reads the event', async () => {
    const src = await post();
    const t = await task();
    const h = await head();
    const r = await link(src, `alpha:${t}`);
    assert.equal(r.body.link.target.stub, false, 'alice reads alpha');
    const ev = (await as('carol', 'GET', `/events?boards=beta&after=${h}`)).body.events.find((e) => e.type === 'link.added');
    assert.deepEqual(Object.keys(ev.payload.link.target).sort(), ['board', 'id', 'ref', 'status', 'stub']);
    assert.equal(JSON.stringify(ev.payload).includes('"message"'), false, 'no target message in the payload');
  });

  test('R-ID-4, R-ID-6: a link target may be a plain ID, <board>:<id> or <server>:<board>:<id>, and GET /refs takes both qualified forms; output is qualified; an empty refs entry is 400 usage', async () => {
    const src = await post();
    const [x, y, z] = [await post(), await post(), await post()];
    const tos = [];
    for (const to of [x, `beta:${y}`, `test:beta:${z}`]) tos.push((await link(src, to)).body.link.to);
    assert.deepEqual(tos, [`test:beta:${x}`, `test:beta:${y}`, `test:beta:${z}`]);
    const t = await task();
    const lid = (await link(src, `alpha:${t}`)).body.link;
    assert.equal(lid.from, `test:beta:${src}`);
    await op(t, 'claim');
    const item = (await inbox()).find((i) => i.type === 'link' && i.link.id === lid.id);
    assert.equal(item.id, `test:beta:${lid.id}`, 'a notice item\'s id is qualified');
    const refs = await as('alice', 'GET', `/refs?ids=beta:${x},test:beta:${y}`);
    assert.equal(refs.status, 200);
    assert.deepEqual(reason(await as('alice', 'GET', `/refs?ids=beta:${x},`)), [400, 'usage'], 'as the client refuses parseRef(\'\') (see "Spec questions")');
  });

  test('R-LINK-9, R-ID-5: a link and GET /refs that name another server get 400 cross_server_reference', async () => {
    const src = await post();
    assert.deepEqual(reason(await link(src, `other:beta:${src}`)), [400, 'cross_server_reference']);
    assert.deepEqual(reason(await as('alice', 'GET', `/refs?ids=beta:${src},other:beta:${src}`)), [400, 'cross_server_reference']);
  });

  test('R-LINK-3, R-LINK-4, D-42: a target on a board the person cannot read is a stub, and a missing message there is 404, as R-LINK-5 allows', async () => {
    const t = await task();
    const src = await post('beta', 'carol');
    const r = await link(src, `alpha:${t}`, { person: 'carol' });
    assert.deepEqual(Object.keys(r.body.link.target).sort(), ['board', 'id', 'ref', 'status', 'stub']);
    assert.deepEqual(reason(await link(src, 'alpha:msg_000000000missing00', { person: 'carol' })), [404, 'message_not_found']);
    const refs = await as('carol', 'GET', `/refs?ids=alpha:${t},beta:${src}`);
    assert.deepEqual(refs.body.refs.map((x) => x.stub), [true, false]);
    assert.deepEqual(Object.keys(refs.body.refs[1]).sort(), ['board', 'id', 'kind', 'message', 'ref', 'status', 'stub']);
  });

  test('a message has at most 1,000 links from it and 1,000 to it (MAX_LINKS; see the README, "Resource bounds")', async () => {
    const st = s.app.store;
    const fill = (from, to, n, dir) => st.write(() => {
      for (let i = 0; i < n; i++) {
        const other = `msg_fill${dir}${String(i).padStart(8, '0')}`;
        st.run("INSERT INTO messages (id, board, channel, text, by, created_at) VALUES (?, 'beta', 'fill', 't', 'alice', 0)", other);
        st.run("INSERT INTO links (id, from_id, to_id, by, person, created_at, seen) VALUES (?, ?, ?, 'alice', 'alice', 0, 'message')", `lnk_fill${dir}${String(i).padStart(8, '0')}`, from ?? other, to ?? other);
      }
    });
    const src = await post();
    fill(src, null, MAX_LINKS - 1, 'a');
    assert.equal((await link(src, await post())).status, 201, 'the 1,000th link from it');
    assert.deepEqual(reason(await link(src, await post())), [400, 'usage']);
    const to = await post();
    fill(null, to, MAX_LINKS - 1, 'b');
    assert.equal((await link(await post(), to)).status, 201, 'the 1,000th link to it');
    assert.deepEqual(reason(await link(await post(), to)), [400, 'usage']);
  });

  test('R-BOUND-4: GET /refs takes at most 100 IDs, repeats and empty entries counted', async () => {
    const id = await post();
    const ok = await as('alice', 'GET', `/refs?ids=${Array(100).fill(id).join(',')}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.refs.length, 100);
    assert.deepEqual(reason(await as('alice', 'GET', `/refs?ids=${Array(101).fill(id).join(',')}`)), [400, 'usage']);
    assert.deepEqual(reason(await as('alice', 'GET', `/refs?ids=${Array(100).fill(id).join(',')},`)), [400, 'usage'], 'an empty 101st entry counts');
    assert.equal(MAX_REFS, 100);
  });
});
