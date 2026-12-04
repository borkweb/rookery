// test_views.mjs — search and the UI views of the local profile (R-SEARCH-1 to R-SEARCH-3, R-VIEW-1 to R-VIEW-3), and the
// operation list of R-UI-C7. The four fixtures search-text, board-counts, task-history and backlinks-stub are written for a
// server in test mode with four persons; the local profile has one person, no test mode and no link store, so each test below
// replays its fixture's steps through the client's own functions and says where it departs from the fixture, and why.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { writeCard } from './lib/cards.mjs';
import { storeBuffer } from './lib/files.mjs';
import { createMessage, deleteMessage } from './lib/messages.mjs';
import { makeCtx } from './lib/model.mjs';
import { openStore } from './lib/store.mjs';
import { blockTask, claimTask, completeTask, createTask, renewTask } from './lib/tasks.mjs';
import { startUi } from './lib/ui.mjs';
import { HERE, env, newRook, uiRequest } from './testkit.mjs';

const ROOT = join(HERE, '..');
const fixture = (name) => JSON.parse(readFileSync(join(ROOT, 'spec/fixtures', `${name}.json`), 'utf8'));
const step = (fx, name) => fx.steps.find((s) => s.name === name) ?? assert.fail(`${fx.id} has no step ${name}`);

let b;
const stores = [];
before(() => { b = newRook(); });
after(() => { for (const s of stores) s.close(); });

// A context on one board as one local profile: alice here is the actor user/alice.
async function on(board, as, extra = {}) {
  const e = env(b, extra);
  const store = await openStore({ env: e, board, ensure: true });
  stores.push(store);
  return makeCtx({ store, env: e, actor: as });
}
async function serve(t, opts = {}) {
  const ui = await startUi({ env: env(b, opts.extra ?? {}), links: opts.links });
  t.after(() => ui.close());
  return ui;
}
const ok = async (ui, path, opts = {}) => {
  const r = await uiRequest(ui, { path, ...opts });
  assert.equal(r.status, 200, `${path}: ${r.text.slice(0, 300)}`);
  return r.json;
};
const texts = (page) => page.hits.map((h) => h.message.text);

// search-text: the same posts, deletes and queries. Departures: alice, bob and carol are one person here, so "carol, who
// cannot read alpha" becomes a search narrowed with boards=beta, and the 403 cases name a board that does not exist, which
// R-SEARCH-2 answers the same way. The server sees each post before the next (the head is read after each write), as a
// server sees requests one at a time; that fixes the order across the two board files.
test('fixture search-text: exact folding, newest first, stable pages, no deleted message, boards checked first', async (t) => {
  const fx = fixture('search-text');
  const ui = await serve(t);
  const alpha = await on('alpha', 'alice');
  const beta = await on('beta', 'carol');
  const see = () => ok(ui, '/events/head');
  const posted = {};
  for (const name of ['alice posts École du soir', 'alice posts ECOLE', 'alice posts İstanbul trip', 'alice posts istanbul notes', 'alice posts école again']) {
    const { text, channel } = step(fx, name).request.body;
    posted[text] = createMessage(alpha, { channel, text }).message.id;
    await see();
  }
  deleteMessage(alpha, posted['école again']);
  createMessage(beta, step(fx, 'carol posts on beta').request.body);
  await see();

  const ecole = step(fx, 'bob searches école: exact folding, newest first, no deleted message');
  const r1 = await ok(ui, ecole.request.path);
  assert.deepEqual(texts(r1), texts(ecole.response.body));
  assert.equal(r1.next, null);
  assert.deepEqual(r1.hits.map((h) => [h.board, h.ref.split(':')[0]]), [['beta', 'local'], ['alpha', 'local']]);
  assert.equal(r1.hits[1].message.by, 'user/alice');
  assert.deepEqual(texts(await ok(ui, '/search?q=%C3%A9cole&boards=beta')), texts(step(fx, 'carol searches école: alpha is not readable to her').response.body));

  const first = step(fx, 'bob searches istanbul, one hit a page');
  const p1 = await ok(ui, first.request.path);
  assert.deepEqual(texts(p1), texts(first.response.body));
  assert.match(p1.next, /^[A-Za-z0-9._~-]{1,256}$/);
  createMessage(alpha, step(fx, 'a new match is written between the pages').request.body);
  await see();
  const second = step(fx, 'the second page continues after the first, without the new match');
  const p2 = await ok(ui, `/search?q=istanbul&limit=1&page=${p1.next}`);
  assert.deepEqual(texts(p2), texts(second.response.body));
  assert.equal(p2.next, null);

  const err = async (path, status, reason) => {
    const r = await uiRequest(ui, { path });
    assert.equal(r.status, status, `${path}: ${r.text.slice(0, 200)}`);
    assert.equal(r.json.reason, reason, path);
  };
  await err('/search?q=x&boards=nosuch', 403, 'forbidden');
  await err(step(fx, 'an empty query').request.path, 400, 'usage');
  await err('/search?q=&boards=nosuch', 403, 'forbidden');
  await err('/search?q=x&boards=alpha,nosuch', 403, 'forbidden');
  await err(`/search?q=${'x'.repeat(201)}`, 400, 'usage');
  await err('/search?q=x&wide=maybe', 400, 'usage');
  await err('/search?q=x&channel=Bad%20Channel', 400, 'invalid_channel');
  await err(`/search?q=istanbul&limit=1&wide=true&page=${p1.next}`, 400, 'usage');
  await err(`/search?q=other&limit=1&page=${p1.next}`, 400, 'usage');
  await err('/search?q=istanbul&page=AAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 400, 'usage');
  assert.deepEqual(texts(await ok(ui, '/search?q=istanbul&limit=5&page=' + p1.next)), ['İstanbul trip'], 'limit may change between pages');
});

// board-counts: the same tasks, claims and block. Departures: there is no test clock, so "advance the clock 61 s" is a
// second waystone ui on the same home with WAYSTONE_NOW 61 s later; the fixture's unchanged cursor becomes an unchanged
// event count in the store, and the first server's head, which must not move either. The card count, which the fixture
// leaves at 0, is checked with a card that has an ask, as R-VIEW-1's test asks.
test('fixture board-counts: a lapsed claim counts as ready, and counting writes nothing (R-VIEW-1)', async (t) => {
  const fx = fixture('board-counts');
  const alice = await on('counts', 'alice');
  const bob = await on('counts', 'bob');
  const ids = ['create task a', 'create task b', 'create task c'].map((n) => createTask(alice, step(fx, n).request.body).message.id);
  claimTask(bob, ids[0], { lease: step(fx, 'bob claims a for 60 s').request.body.leaseMs });
  claimTask(bob, ids[1]);
  blockTask(bob, ids[1], step(fx, 'bob blocks b').request.body.reason);
  const ui = await serve(t);
  const counts = await ok(ui, '/boards/counts/counts');
  assert.deepEqual(counts.tasks, step(fx, 'the counts').response.body.tasks);
  assert.deepEqual(counts.cards, { open: 0 });
  assert.equal(counts.board, 'counts');
  const events = () => Number(alice.store.get('SELECT MAX(cursor) AS c FROM events').c);
  const before = events();
  const later = await serve(t, { extra: { WAYSTONE_NOW: String(Date.now() + 61_000) } });
  const lapsed = await ok(later, '/boards/counts/counts');
  assert.deepEqual(lapsed.tasks, step(fx, 'the lapse is counted, not recorded').response.body.tasks);
  assert.equal(events(), before, 'nothing was written');
  assert.equal((await ok(ui, '/events/head')).cursor, counts.cursor);
  writeCard(alice, { channel: 'ci', status: 'needs-decision', asked: 'a', did: 'b', question: 'which?' });
  assert.deepEqual((await ok(ui, '/boards/counts/counts')).cards, { open: 1 });
  assert.equal((await uiRequest(ui, { path: '/boards/nowhere/counts' })).json.reason, 'board_not_found');
});

// task-history: the same create, claim, renew, completion and plain post, and the same pages. Departure: the local store
// records a message.posted for the root of a task it creates, before task.created (a server emits only task.created), so
// the local history starts with that event and the first page of two ends one event earlier.
test('fixture task-history: the events of the thread, oldest first, in pages, never truncated (R-VIEW-2)', async (t) => {
  const fx = fixture('task-history');
  const alice = await on('hist', 'alice');
  const bob = await on('hist', 'bob');
  const id = createTask(alice, step(fx, 'alice creates a task').request.body).message.id;
  claimTask(bob, id);
  renewTask(bob, id);
  const proof = step(fx, 'bob completes it').request.body;
  completeTask(bob, id, { text: proof.result, items: proof.proof.map((p) => ({ ...p, verified: false })) });
  const plain = createMessage(alice, step(fx, 'alice posts a plain message').request.body).message.id;
  const ui = await serve(t);
  const want = ['message.posted', ...step(fx, 'the history, two events a page').response.body.events.map((e) => e.type), ...step(fx, 'the rest of the history').response.body.events.map((e) => e.type)];
  const p1 = await ok(ui, `/boards/hist/tasks/${id}/history?limit=2`);
  assert.deepEqual(p1.events.map((e) => e.type), want.slice(0, 2));
  assert.equal(p1.more, true);
  assert.equal(p1.truncated, false);
  const p2 = await ok(ui, `/boards/hist/tasks/${id}/history?after=${p1.cursor}`);
  assert.deepEqual(p2.events.map((e) => e.type), want.slice(2));
  assert.equal(p2.more, false);
  assert.equal(p2.truncated, false);
  assert.equal(p2.events.find((e) => e.type === 'task.claimed').actor, 'user/bob');
  const same = await ok(ui, `/events?ids=${id}`);
  assert.deepEqual([...p1.events, ...p2.events], same.events, 'the same events GET /events?ids=<task> returns');
  const notTask = await uiRequest(ui, { path: `/boards/hist/tasks/${plain}/history` });
  assert.equal(notTask.status, step(fx, 'history of a message that is not a task').response.status);
  assert.equal(notTask.json.reason, 'message_not_found');
});

// backlinks-stub: the local store keeps no links, so the fixture's link comes in through the profile's link source, the
// place a local link store would plug in. Departure: every board in the home is the person's own, so "carol, who cannot
// read alpha" becomes a link from a board that is not in this home, which is the one source the person cannot read.
test('fixture backlinks-stub: a readable source is full, any other is a stub, in pages (R-VIEW-3)', async (t) => {
  const fx = fixture('backlinks-stub');
  const carol = await on('beta', 'carol');
  const alice = await on('alpha', 'alice');
  const target = createMessage(carol, step(fx, 'carol posts on beta').request.body).message.id;
  const source = createTask(alice, step(fx, 'alice creates a task on alpha').request.body).message.id;
  const plain = await serve(t);
  const none = await ok(plain, `/boards/beta/messages/${target}/backlinks`);
  assert.deepEqual([none.backlinks, none.next], [[], null], 'the local store has no links');
  const full = step(fx, 'bob, who reads both boards, sees the link and its source').response.body.backlinks[0];
  const stub = step(fx, 'carol, who cannot read alpha, gets only the stub').response.body.backlinks[0];
  const link = (n, from) => ({ ...full.link, id: `lnk_0mx5ab0432pppppppp0${n}`, ref: `local:${from.split(':')[1]}:lnk_0mx5ab0432pppppppp0${n}`, from, to: `local:beta:${target}`, createdAt: `2030-01-01T00:00:0${n}.000Z` });
  const ui = await serve(t, { links: () => [
    { link: link(2, 'local:elsewhere:msg_0mx5ab0431oooooooooo'), sourceStatus: stub.source.status },
    { link: link(1, `local:alpha:${source}`) },
  ] });
  const r = await ok(ui, `/boards/beta/messages/${target}/backlinks`);
  assert.equal(r.next, null);
  assert.equal(r.backlinks[0].link.id, 'lnk_0mx5ab0432pppppppp01', 'oldest first');
  assert.deepEqual(Object.keys(r.backlinks[0].source).sort(), Object.keys(full.source).sort());
  assert.equal(r.backlinks[0].source.status, full.source.status);
  assert.equal(r.backlinks[0].source.task.owner, 'user/alice');
  assert.deepEqual(r.backlinks[1], { link: null, source: { ref: 'local:elsewhere:msg_0mx5ab0431oooooooooo', board: 'elsewhere', id: 'msg_0mx5ab0431oooooooooo', status: stub.source.status, stub: true } });
  assert.deepEqual(Object.keys(r.backlinks[1].source).sort(), Object.keys(stub.source).sort());
  const p1 = await ok(ui, `/boards/beta/messages/${target}/backlinks?limit=1`);
  assert.equal(p1.backlinks.length, 1);
  const p2 = await ok(ui, `/boards/beta/messages/${target}/backlinks?limit=1&page=${p1.next}`);
  assert.deepEqual(p2.backlinks, [r.backlinks[1]]);
  assert.equal(p2.next, null);
  assert.equal((await uiRequest(ui, { path: `/boards/beta/messages/${target}/backlinks?page=${p1.next}x` })).json.reason, 'usage');
  assert.equal((await uiRequest(ui, { path: '/boards/beta/messages/msg_0000000000zzzzzzzz/backlinks' })).status, 404);
  assert.deepEqual((await ok(ui, `/boards/alpha/messages/${source}/links`)).links.map((l) => l.id), ['lnk_0mx5ab0432pppppppp01']);
});

// R-UI-C7: every operation in the table of profiles/local.md reaches its handler, and nothing else is served.
test('exactly the operations of profiles/local.md are served; batch and claim are route_not_found (R-UI-C7)', async (t) => {
  const table = readFileSync(join(ROOT, 'spec/profiles/local.md'), 'utf8').split('## Operations')[1];
  const listed = [...table.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map((m) => m[1]).sort();
  const ctx = await on('general', 'claude');
  const msg = createMessage(ctx, { channel: 'ops', text: 'ops' }).message.id;
  const task = createTask(ctx, { channel: 'ops', text: 'task' }).message.id;
  const file = storeBuffer(b.rk, Buffer.from('ops'), 'ops.txt').sha256;
  const ui = await serve(t);
  const W = { method: 'POST', body: {} };
  const requests = {
    getMeta: ['/meta'], getMe: ['/me'], listBoards: ['/boards'], getBoard: ['/boards/general'], boardCounts: ['/boards/general/counts'],
    listChannels: ['/boards/general/channels'], readChannel: ['/boards/general/threads?channel=ops'], readThread: [`/boards/general/messages/${msg}`],
    replyMessage: [`/boards/general/messages/${msg}/replies`, W], reactMessage: [`/boards/general/messages/${msg}/reactions`, W],
    labelMessage: [`/boards/general/messages/${msg}/labels`, W], resolveItem: [`/boards/general/messages/${msg}/resolve`, W],
    resolveLinkNotice: ['/boards/general/links/lnk_00000000/resolve', W], listLinks: [`/boards/general/messages/${msg}/links`],
    listBacklinks: [`/boards/general/messages/${msg}/backlinks`], resolveRefs: [`/refs?ids=${msg}`], listTasks: ['/boards/general/tasks'],
    taskHistory: [`/boards/general/tasks/${task}/history`], releaseTask: [`/boards/general/tasks/${task}/release`, W],
    completeTask: [`/boards/general/tasks/${task}/complete`, W], cancelTask: [`/boards/general/tasks/${task}/cancel`, W],
    getInbox: ['/inbox'], searchMessages: ['/search?q=ops'], pullEvents: ['/events?boards=general'], eventsHead: ['/events/head'],
    downloadFile: [`/files/${file}`], fileExists: [`/files/${file}`, { method: 'HEAD' }],
  };
  assert.deepEqual(Object.keys(requests).sort(), listed);
  for (const [op, [path, opts = {}]] of Object.entries(requests)) {
    const r = await uiRequest(ui, { path, ...opts });
    assert.notEqual(r.json?.reason, 'route_not_found', `${op}: ${r.text.slice(0, 200)}`);
  }
  for (const [method, path] of [['POST', '/batch'], ['POST', `/boards/general/tasks/${task}/claim`], ['POST', '/boards/general/messages'], ['DELETE', `/boards/general/messages/${msg}`], ['POST', '/boards/general/tasks'], ['PUT', `/files/${file}`], ['GET', '/boards/general/members']]) {
    const r = await uiRequest(ui, { method, path, body: method === 'GET' ? undefined : {} });
    assert.equal(r.status, 404, `${method} ${path}`);
    assert.equal(r.json.reason, 'route_not_found', `${method} ${path}`);
  }
});
