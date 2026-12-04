// test_messages.mjs — POST /boards/{b}/messages and GET /boards/{b}/messages/{id}: identity, the message object,
// the argument rules of a post, blocks and attachments, permissions and I-JSON (R-MSG-14). test_writes.mjs covers
// the other message writes and the channel reads.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { testServer } from './testkit.mjs';

const KEYS = ['id', 'channel', 'text', 're', 'replyTo', 'by', 'labels', 'reactions', 'attachments', 'blocks', 'from', 'noSync', 'revision', 'createdAt'];
let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });
const post = (o) => s.req('POST', '/boards/alpha/messages', { person: 'alice', ...o });

describe('a post', () => {
  test('R-MSG-1, R-MSG-2, R-VER-12, R-ID-1, R-ID-3, R-ID-6, R-TIME-1, R-EVT-9: the result has ref, the 14 keys and the cursor of its event', async () => {
    const r = await post({ agent: 'claude:1a2b3c4d', body: { channel: 'ci/demo', text: 'build is green', labels: { repo: 'demo' } } });
    assert.equal(r.status, 201);
    const m = r.body.message;
    assert.deepEqual(Object.keys(m), KEYS);
    assert.match(m.id, /^msg_[0-9a-z]{19}$/);
    assert.equal(r.body.ref, `test:alpha:${m.id}`);
    assert.deepEqual({ ...m, id: 'x' }, { id: 'x', channel: 'ci/demo', text: 'build is green', re: null, replyTo: null, by: 'alice/claude:1a2b3c4d', labels: { repo: 'demo' }, reactions: {}, attachments: [], blocks: [], from: null, noSync: true, revision: 1, createdAt: '2030-01-01T00:00:00.000Z' });
    const head = await s.req('GET', '/events/head', { person: 'alice' });
    assert.equal(head.body.cursor, r.body.cursor);
    assert.equal(r.body.replayed, undefined);
  });

  test('R-MSG-10, R-EVT-10: the thread read returns {ref, message, replies, links, cursor}, and bob can read it', async () => {
    const p = await post({ body: { channel: 'read', text: 'read me' } });
    const r = await s.req('GET', `/boards/alpha/messages/${p.body.message.id}`, { person: 'bob' });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body), ['ref', 'message', 'replies', 'links', 'cursor']);
    assert.deepEqual(r.body.message, p.body.message);
    assert.deepEqual(r.body.replies, []);
    assert.equal(r.body.cursor, (await s.req('GET', '/events/head', { person: 'bob' })).body.cursor);
  });

  test('R-ID-4, R-ID-5: the path id may be qualified; another server is cross_server_reference; another board is not found', async () => {
    const p = await post({ body: { channel: 'q', text: 'qualified' } });
    const id = p.body.message.id;
    for (const ref of [id, `alpha:${id}`, `test:alpha:${id}`]) assert.equal((await s.req('GET', `/boards/alpha/messages/${ref}`, { person: 'bob' })).status, 200, ref);
    const other = await s.req('GET', `/boards/alpha/messages/other:alpha:${id}`, { person: 'bob' });
    assert.equal(other.body.reason, 'cross_server_reference');
    assert.equal((await s.req('GET', `/boards/alpha/messages/beta:${id}`, { person: 'bob' })).body.reason, 'message_not_found');
    assert.equal((await s.req('GET', `/boards/beta/messages/${id}`, { person: 'bob' })).body.reason, 'message_not_found');
    assert.equal((await s.req('GET', '/boards/alpha/messages/msg_missing00', { person: 'bob' })).status, 404);
  });

  test('R-AUTH-5: GET /me returns the person, the agent, the actor and where the agent came from', async () => {
    const me = await s.req('GET', '/me', { person: 'alice', agent: 'claude:1a2b3c4d' });
    assert.deepEqual(me.body, { person: 'alice', agent: 'claude:1a2b3c4d', actor: 'alice/claude:1a2b3c4d', step: 'Waystone-Agent header' });
    const plain = await s.req('GET', '/me', { person: 'bob' });
    assert.deepEqual([plain.body.agent, plain.body.actor, plain.body.step], [null, 'bob', 'none']);
  });

  test('R-PERM-1, R-PERM-2: GET /boards lists only readable boards, each with the effective permissions', async () => {
    const carol = await s.req('GET', '/boards', { person: 'carol' });
    assert.deepEqual(carol.body.boards.map((b) => [b.name, b.ref, b.permissions]), [['beta', 'test:beta', { read: true, write: true, claim: true, resolve: false, manage: false }]]);
    const dave = await s.req('GET', '/boards', { person: 'dave' });
    assert.deepEqual(dave.body.boards.map((b) => [b.name, b.permissions]), [['alpha', { read: true, write: true, claim: true, resolve: true, manage: true }], ['beta', { read: true, write: true, claim: false, resolve: false, manage: false }]]);
    assert.equal((await s.req('GET', '/boards/beta', { person: 'carol' })).body.name, 'beta');
  });

  test('R-MSG-13: a GET writes nothing: the head stays after reads of meta, me, boards, a thread and events', async () => {
    const p = await post({ body: { channel: 'r', text: 'x' } });
    for (const [path, o] of [['/meta', { version: null }], ['/me', {}], ['/boards', {}], ['/boards/alpha', {}], [`/boards/alpha/messages/${p.body.message.id}`, {}], ['/events?boards=alpha', {}], ['/events/head', {}]]) {
      await s.req('GET', path, { person: 'alice', ...o });
    }
    assert.equal((await s.req('GET', '/events/head', { person: 'alice' })).body.cursor, p.body.cursor);
  });

  test('R-AUTH-2, R-AUTH-3, R-AUTH-4: the person comes from the token; the agent header names the agent', async () => {
    const cases = [[undefined, 'alice'], ['user', 'alice'], ['claude:1a2b3c4d', 'alice/claude:1a2b3c4d'], ['source:tracker', 'alice/source:tracker'], ['bob', 'alice/bob']];
    for (const [agent, by] of cases) {
      const r = await post({ agent, body: { channel: 'who', text: 'x', by: 'bob' } });
      assert.equal(r.body.message.by, by, String(agent));
    }
    for (const agent of ['Bad Name', 'source:a:b']) {
      const r = await post({ agent, body: { channel: 'who', text: 'x' } });
      assert.equal(r.status, 400, agent);
      assert.equal(r.body.reason, 'invalid_profile');
    }
  });

  test('R-MSG-3: channels', async () => {
    for (const channel of ['Chat', 'a/b/c/d/e/f/g/h/i', `c/${'a'.repeat(65)}`]) assert.equal((await post({ body: { channel, text: 'x' } })).body.reason, 'invalid_channel', channel);
    assert.equal((await post({ body: { channel: 'a/b/c/d/e/f/g/h', text: 'x' } })).status, 201);
    assert.equal((await post({ body: { text: 'x' } })).body.reason, 'usage');
  });

  test('R-MSG-4: text counts code points', async () => {
    assert.equal((await post({ body: { channel: 't', text: 'a'.repeat(10000) } })).status, 201);
    assert.equal((await post({ body: { channel: 't', text: 'a'.repeat(10001) } })).body.reason, 'text_too_long');
    assert.equal((await post({ body: { channel: 't', text: '\u{1F600}'.repeat(10000) } })).status, 201);
    assert.equal((await post({ body: { channel: 't', text: '\u{1F600}'.repeat(10001) } })).body.reason, 'text_too_long');
  });

  test('R-MSG-5: a post with no text, block or attachment is 400 usage', async () => {
    const r = await post({ body: { channel: 'e' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, 'usage');
  });

  test('R-LABEL-1, R-LABEL-2: caller labels', async () => {
    for (const labels of [{ 'a\nb': 'v' }, { k: 'a\u0007b' }, { k: 'x'.repeat(257) }, { k: 'é'.repeat(129) }]) assert.equal((await post({ body: { channel: 'l', text: 'x', labels } })).body.reason, 'invalid_label', JSON.stringify(labels));
    assert.equal((await post({ body: { channel: 'l', text: 'x', labels: { k: 'é'.repeat(128) } } })).status, 201);
    for (const labels of [{ 'board.task': 'x' }, { 'waystone.inbox': 'open' }]) assert.equal((await post({ body: { channel: 'l', text: 'x', labels } })).body.reason, 'reserved_label');
  });

  test('R-SCHEMA-3: a waystone-* block is reserved_schema, and the channel gets no thread', async () => {
    const head = (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
    const r = await post({ body: { channel: 'proof', blocks: [{ schema: 'waystone-proof@1', data: {} }] } });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, 'reserved_schema');
    assert.equal((await s.req('GET', '/events/head', { person: 'alice' })).body.cursor, head);
  });

  test('R-SCHEMA-5, R-FILE-4: a block naming a schema the board lacks, or an attachment naming a file nobody uploaded, is refused, never stored', async () => {
    const block = await post({ body: { channel: 'b', blocks: [{ schema: 'nope@1', data: { n: 1 } }] } });
    assert.deepEqual([block.status, block.body.reason], [422, 'schema_not_found']);
    const file = await post({ body: { channel: 'b', attachments: [{ id: `file_${'0'.repeat(64)}` }] } });
    assert.deepEqual([file.status, file.body.reason], [422, 'proof_missing_file']);
    const many = await post({ body: { channel: 'b', text: 'x', attachments: Array.from({ length: 11 }, () => ({ id: `file_${'0'.repeat(64)}` })) } });
    assert.deepEqual([many.status, many.body.reason], [400, 'usage']);
  });

  test('R-ID-2: a proposed id is used; another actor proposing it gets 409 message_exists', async () => {
    const id = 'msg_000000000aaaaaaaaaa';
    const a = await post({ key: 'pid', body: { id, channel: 'p', text: 'mine' } });
    assert.equal(a.body.message.id, id);
    const b = await s.req('POST', '/boards/alpha/messages', { person: 'bob', body: { id, channel: 'p', text: 'his' } });
    assert.deepEqual([b.status, b.body.reason], [409, 'message_exists']);
    const again = await post({ key: 'pid', body: { id, channel: 'p', text: 'mine' } });
    assert.deepEqual([again.status, again.body.replayed], [200, true]);
    assert.equal((await post({ body: { id: 'msg_BAD', channel: 'p', text: 'x' } })).body.reason, 'usage');
  });

  test('R-ID-1: 200 messages over two boards have distinct IDs in the grammar', async () => {
    const ids = new Set();
    for (let i = 0; i < 100; i++) {
      for (const board of ['alpha', 'beta']) {
        const r = await s.req('POST', `/boards/${board}/messages`, { person: 'alice', body: { channel: 'many', text: `m${i}` } });
        assert.match(r.body.message.id, /^msg_[0-9a-z]{8,64}$/);
        ids.add(r.body.message.id);
      }
    }
    assert.equal(ids.size, 200);
  });

  test('R-PERM-3, R-PERM-4, R-PERM-6: a post needs write and a read needs read; a refusal changes nothing', async () => {
    const head = (await s.req('GET', '/events/head', { person: 'carol' })).body.cursor;
    const r = await s.req('POST', '/boards/alpha/messages', { person: 'carol', body: { channel: 'x', text: 'no' } });
    assert.deepEqual([r.status, r.body.reason], [403, 'forbidden']);
    const p = await post({ body: { channel: 'x', text: 'yes' } });
    const read = await s.req('GET', `/boards/alpha/messages/${p.body.message.id}`, { person: 'carol' });
    assert.deepEqual([read.status, read.body.reason], [403, 'forbidden']);
    const after = (await s.req('GET', '/events/head', { person: 'carol' })).body.cursor;
    assert.notEqual(after, head); // alice's post moved it
    assert.equal(after, p.body.cursor);
  });
});

describe('I-JSON (R-MSG-14), a B1 criterion', () => {
  test('R-MSG-14: an escaped lone surrogate in the text is 400 usage', async () => {
    const r = await post({ raw: '{"channel":"j","text":"a\\ud800b"}' });
    assert.deepEqual([r.status, r.body.reason], [400, 'usage']);
  });

  test('R-MSG-14: an escaped lone surrogate in an unknown member or a key is 400 usage', async () => {
    assert.equal((await post({ raw: '{"channel":"j","text":"ok","future":["\\udc00"]}' })).body.reason, 'usage');
    assert.equal((await post({ raw: '{"channel":"j","text":"ok","\\ud800":1}' })).body.reason, 'usage');
  });

  test('R-MSG-14: 1e400 anywhere in the body is 400 usage', async () => {
    assert.deepEqual([(await post({ raw: '{"channel":"j","text":"ok","future":{"n":1e400}}' })).status], [400]);
    assert.equal((await post({ raw: '{"channel":"j","text":"ok","n":-1e400}' })).body.reason, 'usage');
  });

  test('R-MSG-14: bytes that are not UTF-8, and a raw surrogate, are 400 usage', async () => {
    const bad = Buffer.concat([Buffer.from('{"channel":"j","text":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]);
    assert.equal((await post({ raw: bad })).body.reason, 'usage');
    const cesu = Buffer.concat([Buffer.from('{"channel":"j","text":"'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}')]);
    assert.equal((await post({ raw: cesu })).body.reason, 'usage');
  });

  test('R-MSG-14: a duplicate key takes its last value at the position of its first occurrence', async () => {
    const r = await post({ raw: '{"channel":"j","channel":"k","text":"dup"}' });
    assert.equal(r.status, 201);
    assert.equal(r.body.message.channel, 'k');
    const l = await post({ raw: '{"channel":"j","text":"dup","labels":{"a":"1","b":"2","a":"3"}}' });
    assert.deepEqual(Object.entries(l.body.message.labels), [['a', '3'], ['b', '2']]);
  });

  test('labels as rows: their order survives a change, an unset and a set again, and a removed value leaves the store', async () => {
    const id = (await post({ body: { channel: 'l/order', text: 'x', labels: { b: '1', a: 'secret-1', c: 'p', 9: 'n' } } })).body.message.id;
    const label = (body) => s.req('POST', `/boards/alpha/messages/${id}/labels`, { person: 'alice', body });
    const entries = async () => Object.entries((await s.req('GET', `/boards/alpha/messages/${id}`, { person: 'alice' })).body.message.labels);
    assert.deepEqual(await entries(), [['9', 'n'], ['b', '1'], ['a', 'secret-1'], ['c', 'p']]);
    assert.equal((await label({ set: { a: 'secret-2' } })).status, 200);
    assert.deepEqual(await entries(), [['9', 'n'], ['b', '1'], ['a', 'secret-2'], ['c', 'p']], 'a changed value keeps its place');
    assert.equal((await label({ unset: ['b'] })).status, 200);
    assert.equal((await label({ set: { b: '2' } })).status, 200);
    assert.deepEqual(await entries(), [['9', 'n'], ['a', 'secret-2'], ['c', 'p'], ['b', '2']], 'a key set again goes last');
    const stored = (v) => Number(s.app.store.get('SELECT COUNT(*) AS n FROM label_values WHERE value = ?', v).n);
    assert.deepEqual([stored('secret-1'), stored('secret-2'), stored('1')], [0, 1, 0]);
  });

  test('R-MSG-14: U+2028 and U+2029 are accepted and written back as themselves', async () => {
    const r = await post({ raw: '{"channel":"j","text":"a\\u2028b\\u2029c"}' });
    assert.equal(r.status, 201);
    assert.equal(r.body.message.text, 'a b c');
  });

  test('R-MSG-14: a body that is not an object is 400 usage', async () => {
    for (const raw of ['[]', '"x"', '1', 'null', '']) assert.equal((await post({ raw })).body.reason, 'usage', raw);
  });
});
