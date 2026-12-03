// test_views.mjs — counts (R-VIEW-1), history (R-VIEW-2), backlinks (R-VIEW-3) and search (R-SEARCH-1 to R-SEARCH-3),
// the parts the conformance suite does not pin: signed page tokens, limits above maxPageSize, a history across a move,
// truncation of a task created fresh, and deleted cards in the counts.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CONTROL, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const as = (person, method, path, body) => s.req(method, path, { person, body });
const post = async (text = 't', board = 'alpha', channel = 'v') => (await as('alice', 'POST', `/boards/${board}/messages`, { channel, text })).body.message.id;
const reason = (r) => [r.status, r.body?.reason];
const texts = (r) => r.body.hits.map((h) => h.message.text);

describe('page tokens (R-SEARCH-2, R-VIEW-3)', () => {
  before(() => s.reset());

  test('R-SEARCH-2: a token is bound to its query and position; a changed one, or one from backlinks, gets 400 usage', async () => {
    for (let i = 0; i < 3; i++) await post(`kiwi ${i}`);
    const first = await as('alice', 'GET', '/search?q=kiwi&limit=1');
    const token = first.body.next;
    assert.match(token, /^[A-Za-z0-9._~-]{1,256}$/);
    assert.deepEqual(texts(await as('alice', 'GET', `/search?q=kiwi&limit=1&page=${token}`)), ['kiwi 1']);
    const [pos, mac] = token.split('.');
    const moved = `${(parseInt(pos, 36) + 1).toString(36)}.${mac}`;
    assert.deepEqual(reason(await as('alice', 'GET', `/search?q=kiwi&limit=1&page=${moved}`)), [400, 'usage'], 'another position');
    assert.deepEqual(reason(await as('alice', 'GET', `/search?q=kiwi&limit=1&wide=true&page=${token}`)), [400, 'usage'], 'another wide');
    assert.deepEqual(reason(await as('alice', 'GET', `/search?q=kiwi&boards=alpha&limit=1&page=${token}`)), [400, 'usage'], 'another boards');
    const target = await post('target');
    for (let i = 0; i < 2; i++) await as('alice', 'POST', `/boards/alpha/messages/${await post()}/links`, { to: target });
    const bl = (await as('alice', 'GET', `/boards/alpha/messages/${target}/backlinks?limit=1`)).body.next;
    assert.deepEqual(reason(await as('alice', 'GET', `/search?q=kiwi&limit=1&page=${bl}`)), [400, 'usage'], 'a backlinks token');
    assert.equal((await as('alice', 'GET', `/boards/alpha/messages/${target}/backlinks?limit=1&page=${bl}`)).body.backlinks.length, 1);
    await s.reset();
    for (let i = 0; i < 3; i++) await post(`kiwi ${i}`);
    assert.equal((await as('alice', 'GET', `/search?q=kiwi&limit=1&page=${token}`)).status, 200, 'the key outlives a reset');
  });

  test('R-VIEW-3, R-SEARCH-2: a limit above maxPageSize is served as maxPageSize; 0 is 400 usage', async () => {
    const max = (await as('alice', 'GET', '/meta')).body.limits.maxPageSize;
    assert.equal((await as('alice', 'GET', `/search?q=kiwi&limit=${max + 1}`)).status, 200);
    assert.deepEqual(reason(await as('alice', 'GET', '/search?q=kiwi&limit=0')), [400, 'usage']);
    const id = await post();
    assert.equal((await as('alice', 'GET', `/boards/alpha/messages/${id}/backlinks?limit=${max + 1}`)).status, 200);
  });
});

describe('views (R-VIEW-1, R-VIEW-2)', () => {
  before(() => s.reset());

  test('R-VIEW-1: a deleted open card is not counted, nor one on another board, nor a resolved one', async () => {
    const card = async (board = 'alpha') => (await as('alice', 'POST', `/boards/${board}/cards`, { status: 'needs-decision', asked: 'a', did: 'd', question: 'q?', channel: 'c/v' })).body.message.id;
    const [a, b] = [await card(), await card()];
    await card();
    await card('beta');
    await as('alice', 'DELETE', `/boards/alpha/messages/${a}`);
    await as('alice', 'POST', `/boards/alpha/messages/${b}/resolve`, { answer: 'yes' });
    assert.deepEqual((await as('alice', 'GET', '/boards/alpha/counts')).body.cards, { open: 1 });
  });

  test('R-VIEW-1: a lapsed claim counts as ready, and the counts record nothing', async () => {
    await s.reset();
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q/v', text: 't' })).body.message.id;
    await as('bob', 'POST', `/boards/alpha/tasks/${t}/claim`, { leaseMs: 60000 });
    const tasks = async () => (await as('alice', 'GET', '/boards/alpha/counts')).body.tasks;
    assert.deepEqual([(await tasks()).claimed, (await tasks()).ready], [1, 0]);
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 61000 } });
    const head = (await as('alice', 'GET', '/events/head')).body.cursor;
    assert.deepEqual([(await tasks()).claimed, (await tasks()).ready], [0, 1]);
    assert.equal((await as('alice', 'GET', '/events/head')).body.cursor, head);
  });

  test('R-VIEW-2: a history follows its task to a new board, and the old path answers message_moved', async () => {
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q/v', text: 't' })).body.message.id;
    await as('alice', 'POST', `/boards/alpha/messages/${t}/move`, { to: 'beta' });
    const h = await as('alice', 'GET', `/boards/beta/tasks/${t}/history`);
    assert.deepEqual(h.body.events.map((e) => [e.type, e.board]), [['task.created', 'alpha'], ['task.ready', 'alpha'], ['message.moved', 'alpha'], ['message.moved', 'beta']]);
    assert.deepEqual(reason(await as('alice', 'GET', `/boards/alpha/tasks/${t}/history`)), [409, 'message_moved']);
    assert.deepEqual(reason(await as('alice', 'GET', `/boards/alpha/tasks/${t}/history?after=c999999`)), [400, 'usage'], 'after past the head');
  });

  test('R-VIEW-2: truncated once a fresh task\'s task.created is pruned, not before, and never 410', async () => {
    await s.reset({ eventRetentionMs: 604800000 });
    const t = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q/v', text: 't' })).body.message.id;
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 8 * 86400000 } });
    await as('bob', 'POST', `/boards/alpha/tasks/${t}/claim`, {});
    const fresh = (await as('alice', 'POST', '/boards/alpha/tasks', { channel: 'q/v', text: 'fresh' })).body.message.id;
    assert.equal((await s.req('POST', '/test/prune', { token: CONTROL, body: {} })).status, 200);
    const old = await as('alice', 'GET', `/boards/alpha/tasks/${t}/history`);
    assert.deepEqual([old.status, old.body.truncated, old.body.events.map((e) => e.type)], [200, true, ['task.claimed']]);
    assert.equal((await as('alice', 'GET', `/boards/alpha/tasks/${fresh}/history`)).body.truncated, false);
  });
});

describe('search (R-SEARCH-1, R-SEARCH-3)', () => {
  before(() => s.reset());

  test('R-SEARCH-1: the stored fold matches R-MSG-10 after an edit; a reply is a hit; q counts characters, not bytes', async () => {
    const id = await post('İstanbul trip');
    await as('alice', 'POST', `/boards/alpha/messages/${id}/replies`, { text: 'ISTANBUL again' });
    assert.deepEqual(texts(await as('alice', 'GET', '/search?q=istanbul')), ['ISTANBUL again', 'İstanbul trip']);
    await as('alice', 'PATCH', `/boards/alpha/messages/${id}`, { text: 'Straße' });
    assert.deepEqual(texts(await as('alice', 'GET', '/search?q=istanbul')), ['ISTANBUL again']);
    assert.deepEqual(texts(await as('alice', 'GET', '/search?q=STRASSE')), []);
    assert.deepEqual(texts(await as('alice', 'GET', '/search?q=STRAßE')), ['Straße']);
    assert.equal((await as('alice', 'GET', `/search?q=${encodeURIComponent('é'.repeat(200))}`)).status, 200, '200 characters, 400 bytes');
  });

  test('R-SEARCH-3: carol sees no hit on alpha and no next that would count one; a deleted message is no hit', async () => {
    for (let i = 0; i < 3; i++) await post('okapi');
    const gone = await post('okapi');
    await as('alice', 'DELETE', `/boards/alpha/messages/${gone}`);
    const carol = await as('carol', 'GET', '/search?q=okapi&limit=1');
    assert.deepEqual([carol.body.hits, carol.body.next], [[], null]);
    assert.equal((await as('alice', 'GET', '/search?q=okapi&limit=5')).body.hits.length, 3);
  });
});
