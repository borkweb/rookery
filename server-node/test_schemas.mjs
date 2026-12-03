// test_schemas.mjs — the schema registry over HTTP (R-SCHEMA-1 to R-SCHEMA-7), blocks on a post (R-SCHEMA-5) and the
// default text of a post with only a block (R-MSG-5). C11: every case of R-SCHEMA-7's Test line, and U+2028, over HTTP.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { MAX_PATTERN, MAX_PROGRAM } from '../client/lib/iregexp.mjs';
import { BUILTIN } from '../client/lib/schemas.mjs';
import { testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
const create = (schema, definition, o = {}) => s.req('POST', `/boards/${o.board ?? 'alpha'}/schemas`, { person: o.person ?? 'alice', key: o.key, body: { schema, definition, ...(o.description === undefined ? {} : { description: o.description }) } });
const postBlock = (schema, data, o = {}) => s.req('POST', `/boards/${o.board ?? 'alpha'}/messages`, { person: 'alice', body: { channel: o.channel ?? 'blocks', ...(o.text === undefined ? {} : { text: o.text }), blocks: [{ schema, data }] } });
const statusOf = async (schema, data) => (await postBlock(schema, data)).status;

describe('schema create', () => {
  test('R-SCHEMA-1, R-SCHEMA-2, R-SCHEMA-6: create, the same again is created: false with no event, another definition is 409', async () => {
    const def = { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } };
    const a = await create('rec@1', def, { description: 'a record' });
    assert.equal(a.status, 201);
    assert.deepEqual(a.body.schema, { name: 'rec', version: 1, description: 'a record', definition: def });
    assert.equal(a.body.created, true);
    assert.equal(a.body.cursor, await head());
    const ev = await s.req('GET', `/events?boards=alpha&types=schema.created`, { person: 'bob' });
    const mine = ev.body.events.filter((e) => e.cursor === a.body.cursor);
    assert.equal(mine.length, 1);
    assert.deepEqual(mine[0].payload, { name: 'rec', version: 1 });
    assert.equal('message' in mine[0], false);
    // The same definition with its keys in another order is the same schema.
    const b = await create('rec@1', { properties: { n: { type: 'integer' } }, required: ['n'], type: 'object' });
    assert.deepEqual([b.status, b.body.created, b.body.cursor], [200, false, a.body.cursor]);
    assert.equal(await head(), a.body.cursor);
    const c = await create('rec@1', { ...def, required: [] });
    assert.deepEqual([c.status, c.body.reason], [409, 'schema_immutable']);
    assert.equal(await head(), a.body.cursor);
  });

  test('R-SCHEMA-1: a keyword outside the subset, or a bad value for one, is invalid_schema', async () => {
    for (const def of [{ oneOf: [] }, { $ref: '#' }, { type: 'text' }, { type: [] }, { required: 'n' }, { additionalProperties: {} }, { enum: 1 }, { minLength: '1' }, { properties: { a: { allOf: [] } } }, { items: { not: {} } }, { pattern: 1 }, [], 'x']) {
      const r = await create('bad@1', def);
      assert.deepEqual([r.status, r.body.reason], [400, 'invalid_schema'], JSON.stringify(def));
    }
    let deep = {};
    for (let i = 0; i < 120; i++) deep = { items: deep };
    assert.equal((await create('deep@1', deep)).body.reason, 'invalid_schema');
    assert.equal((await create('bad@1', { type: 'string' })).status, 201);
  });

  test('R-SCHEMA-1: integer means an integer value, so 1.0 and 1e2 pass and 1.5 does not; lengths count code points', async () => {
    assert.equal((await create('int@1', { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } })).status, 201);
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'alice', raw: '{"channel":"i","blocks":[{"schema":"int@1","data":{"n":1.0}}]}' })).status, 201);
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'alice', raw: '{"channel":"i","blocks":[{"schema":"int@1","data":{"n":1e2}}]}' })).status, 201);
    const r = await postBlock('int@1', { n: 1.5 });
    assert.deepEqual([r.status, r.body.reason], [422, 'invalid_block']);
    assert.equal((await create('len@1', { type: 'string', minLength: 2, maxLength: 2 })).status, 201);
    assert.equal(await statusOf('len@1', '😀😀'), 201);
    assert.equal(await statusOf('len@1', '😀'), 422);
    assert.equal(await statusOf('len@1', '😀😀😀'), 422);
  });

  test('R-SCHEMA-1: the other keywords hold, and a member named like a prototype property is no exception', async () => {
    const def = {
      type: 'object',
      required: ['constructor'],
      additionalProperties: false,
      properties: { constructor: { enum: [{ a: 1, b: 2 }, 'x'] }, k: { const: 3 }, list: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'number', minimum: 0, maximum: 9 } } },
    };
    assert.equal((await create('all@1', def)).status, 201);
    assert.equal(await statusOf('all@1', { constructor: { b: 2, a: 1 } }), 201);
    for (const bad of [{}, { constructor: 'y' }, { constructor: 'x', k: 4 }, { constructor: 'x', list: [] }, { constructor: 'x', list: [1, 2, 3] }, { constructor: 'x', list: [10] }, { constructor: 'x', list: [-1] }, { constructor: 'x', toString: 1 }, [], 'x']) {
      assert.equal(await statusOf('all@1', bad), 422, JSON.stringify(bad));
    }
  });

  test('R-SCHEMA-3: a rookery- name is reserved_schema', async () => {
    const r = await create('rookery-mine@1', { type: 'object' });
    assert.deepEqual([r.status, r.body.reason], [400, 'reserved_schema']);
  });

  test('R-SCHEMA-4: the built-ins are listed first and read back as the local built-ins', async () => {
    for (const ref of ['rookery-proof@1', 'rookery-handoff@1']) {
      const r = await s.req('GET', `/boards/alpha/schemas/${ref}`, { person: 'bob' });
      assert.equal(r.status, 200, ref);
      assert.deepEqual(r.body, BUILTIN[ref]);
    }
    const list = await s.req('GET', '/boards/beta/schemas', { person: 'carol' });
    assert.deepEqual(list.body.schemas, Object.values(BUILTIN));
    const own = (await s.req('GET', '/boards/alpha/schemas', { person: 'bob' })).body.schemas;
    assert.deepEqual(own.slice(0, 2).map((x) => x.name), ['rookery-proof', 'rookery-handoff']);
    assert.ok(own.some((x) => x.name === 'rec' && x.version === 1));
    const none = await s.req('GET', '/boards/alpha/schemas/rec@9', { person: 'bob' });
    assert.deepEqual([none.status, none.body.reason], [422, 'schema_not_found']);
  });

  test('R-SCHEMA-6, R-PERM-3: schemas belong to one board; create needs write and a read needs read', async () => {
    assert.equal((await create('local@1', { type: 'object' })).status, 201);
    const r = await postBlock('local@1', {}, { board: 'beta' });
    assert.deepEqual([r.status, r.body.reason], [422, 'schema_not_found']);
    const h = await head();
    assert.deepEqual([(await create('x@1', { type: 'object' }, { person: 'carol' })).status], [403]);
    assert.equal((await s.req('GET', '/boards/alpha/schemas', { person: 'carol' })).status, 403);
    assert.equal((await s.req('GET', '/boards/alpha/schemas/local@1', { person: 'carol' })).status, 403);
    assert.equal(await head(), h);
  });

  test('R-IDEM-3, R-IDEM-4: a schema create with a key replays its stored answer', async () => {
    const a = await create('idem@1', { type: 'object' }, { key: 's1' });
    const b = await create('idem@1', { type: 'string' }, { key: 's1' });
    assert.deepEqual([b.status, b.body.replayed, b.body.schema], [201, true, a.body.schema]);
  });
});

describe('blocks', () => {
  test('R-SCHEMA-5: data that breaks the schema is invalid_block; an unknown schema is schema_not_found; schema_not_found comes first', async () => {
    assert.equal((await create('need@1', { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } })).status, 201);
    const h = await head();
    const bad = await postBlock('need@1', { n: 'x' });
    assert.deepEqual([bad.status, bad.body.reason], [422, 'invalid_block']);
    const none = await postBlock('nope@1', {});
    assert.deepEqual([none.status, none.body.reason], [422, 'schema_not_found']);
    const both = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'blocks', blocks: [{ schema: 'need@1', data: {} }, { schema: 'nope@1', data: {} }] } });
    assert.equal(both.body.reason, 'schema_not_found');
    assert.equal(await head(), h);
  });

  test('R-SCHEMA-5: a valid block is stored as {schema, version, data}, and the text stays when sent', async () => {
    const r = await postBlock('need@1', { n: 7 }, { text: 'seven' });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.message.blocks, [{ schema: 'need', version: 1, data: { n: 7 } }]);
    assert.equal(r.body.message.text, 'seven');
  });

  test('R-MSG-5: with no text, the text is <schema>@<version>: and the first 160 code points of ECMA JSON.stringify of the data', async () => {
    assert.equal((await create('rec5@1', { type: ['object', 'string'] })).status, 201);
    const one = await postBlock('rec5@1', { n: 1 });
    assert.equal(one.body.message.text, 'rec5@1: {"n":1}');
    const raw = '{"channel":"t","blocks":[{"schema":"rec5@1","data":{"b":"a/é","2":2,"a":1.0,"c":1.5e-10,"e":0.00000015,"q":"\\"\\\\\\u0001\\n"}}]}';
    const order = await s.req('POST', '/boards/alpha/messages', { person: 'alice', raw });
    assert.equal(order.body.message.text, 'rec5@1: {"2":2,"b":"a/é","a":1,"c":1.5e-10,"e":1.5e-7,"q":"\\"\\\\\\u0001\\n"}');
    const long = await postBlock('rec5@1', '😀'.repeat(200));
    const rest = long.body.message.text.slice('rec5@1: '.length);
    assert.equal([...rest].length, 160);
    assert.equal(rest, `"${'😀'.repeat(159)}`);
  });

  test('a block nested deeper than 100 levels is usage, not a server error', async () => {
    let data = 1;
    for (let i = 0; i < 101; i++) data = [data];
    const r = await postBlock('rec5@1', data);
    assert.deepEqual([r.status, r.body.reason], [400, 'usage']);
  });
});

// C11: each case of R-SCHEMA-7's Test line, over HTTP, plus U+2028 under ^.$, plus the size cap.
describe('R-SCHEMA-7 over HTTP', () => {
  test('patterns outside the I-Regexp subset are invalid_schema', async () => {
    for (const pattern of ['(', '(a)\\1', '(?=a)', 'a*?', '\\d+']) {
      const r = await create('pat@1', { type: 'string', pattern });
      assert.deepEqual([r.status, r.body.reason], [400, 'invalid_schema'], pattern);
    }
  });

  test('^[a-z]+$: "abc" 201, "A" 422, "abc\\n" 422', async () => {
    assert.equal((await create('az@1', { type: 'string', pattern: '^[a-z]+$' })).status, 201);
    assert.deepEqual([await statusOf('az@1', 'abc'), await statusOf('az@1', 'A'), await statusOf('az@1', 'abc\n')], [201, 422, 422]);
  });

  test('[0-9] unanchored: "x1y" 201', async () => {
    assert.equal((await create('digit@1', { type: 'string', pattern: '[0-9]' })).status, 201);
    assert.equal(await statusOf('digit@1', 'x1y'), 201);
  });

  test('^a|b$: "b" 201, "xb" 422, "ax" 422', async () => {
    assert.equal((await create('alt@1', { type: 'string', pattern: '^a|b$' })).status, 201);
    assert.deepEqual([await statusOf('alt@1', 'b'), await statusOf('alt@1', 'xb'), await statusOf('alt@1', 'ax')], [201, 422, 422]);
  });

  test('^.$: U+1F600 201, U+2028 201; "\\n" and two code points 422', async () => {
    assert.equal((await create('dot@1', { type: 'string', pattern: '^.$' })).status, 201);
    assert.deepEqual([await statusOf('dot@1', '😀'), await statusOf('dot@1', ' '), await statusOf('dot@1', '\n'), await statusOf('dot@1', 'ab')], [201, 201, 422, 422]);
  });

  test(`a pattern that compiles to more than ${MAX_PROGRAM} instructions is invalid_schema at once, and the message names the limit`, async () => {
    const nines = '9'.repeat(400);
    const items = Array.from({ length: MAX_PROGRAM + 1 }, (_, k) => String.fromCodePoint(0x4E00 + k)).join('');
    // A repeat of an empty group or of x{0} counts each copy, a count is never read as Infinity, and a class counts its items.
    for (const pattern of [`^[a-z]{${MAX_PROGRAM + 1}}$`, '((){100000}){100000}', '(){1000000000,}', '(a{0}){99999999}', `a{${nines}}`, `a{${nines},${nines}}`, `(){${nines}}`, `[${items}]`]) {
      const t = Date.now();
      const r = await create('big@1', { type: 'string', pattern });
      assert.deepEqual([r.status, r.body.reason], [400, 'invalid_schema'], pattern.slice(0, 40));
      assert.match(r.body.message, new RegExp(`the limit is ${MAX_PROGRAM} instructions`));
      assert.ok(Date.now() - t < 1000, `${pattern.slice(0, 40)}: ${Date.now() - t} ms`);
    }
  });

  test(`a pattern longer than ${MAX_PATTERN} code points is invalid_schema before it is parsed`, async () => {
    const t = Date.now();
    const r = await create('long@1', { type: 'string', pattern: `[${'b'.repeat(1e6)}]` });
    assert.deepEqual([r.status, r.body.reason], [400, 'invalid_schema']);
    assert.match(r.body.message, /the limit is 4,096 characters/);
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
    assert.equal((await create('long@1', { type: 'string', pattern: `${'\\p{Lu}'.repeat(682)}abcd` })).status, 201, `exactly ${MAX_PATTERN}`);
  });

  test('matching is linear: ^(a|a)*b$ on 10,000 a and a c answers at once', async () => {
    assert.equal((await create('evil@1', { type: 'string', pattern: '^(a|a)*b$' })).status, 201);
    const t = Date.now();
    assert.equal(await statusOf('evil@1', `${'a'.repeat(10000)}c`), 422);
    assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
  });
});
