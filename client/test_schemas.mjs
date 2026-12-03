// test_schemas.mjs — a schema `pattern` is an I-Regexp with optional anchors that apply to the whole pattern, matched on code
// points (contract R-SCHEMA-7, DEFAULT D-69), and a schema stored before that rule keeps working.
import assert from 'node:assert';
import test from 'node:test';
import { createMessage, readThread } from './lib/messages.mjs';
import { createSchema, getSchema, listSchemas } from './lib/schemas.mjs';
import { inproc, newRook, rk } from './testkit.mjs';

const codeOf = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code ?? e.message; } };

// One schema with one string field `v` under `pattern`, and a poster of `v` values.
function patternBoard(ctx) {
  let n = 0;
  return (pattern) => {
    const ref = `p${++n}@1`;
    createSchema(ctx, ref, { type: 'object', required: ['v'], properties: { v: { type: 'string', pattern } } });
    return (v) => codeOf(() => createMessage(ctx, { channel: 'c/x', userBlocks: [{ schema: ref, data: { v } }] }));
  };
}

test('a pattern outside the I-Regexp subset fails with invalid_schema at create: lookaround, backreferences, lazy quantifiers, flags and \\d (R-SCHEMA-7)', async () => {
  const b = newRook();
  const h = await inproc(b);
  const bad = ['(', '(a)\\1', '(?=a)', '(?!a)b', '(?<=a)b', '(?<n>a)', '(?:a)', 'a*?', 'a+?', 'a{2}?', '(?i)a', '\\d+', '\\w', '\\s', '\\b', '\\$', '[]', '[z-a]', '\\p{Lx}', 'a{3,2}', 5];
  for (const pattern of bad) {
    assert.equal(codeOf(() => createSchema(h.ctx, 'bad@1', { type: 'string', pattern })), 'invalid_schema', JSON.stringify(pattern));
  }
  assert.equal(getSchema(h.store, 'bad', 1), null, 'nothing was stored');
  const r = rk(b, ['schemas', 'create', 'bad@1', '--file', '-', '--json'], {}, { input: JSON.stringify({ type: 'string', pattern: '(?=a)' }) });
  assert.equal(r.errJson().reason, 'invalid_schema');
  assert.match(r.errJson().message, /not an I-Regexp/);
  h.close();
});

test('a pattern that is not a string fails with invalid_schema, even after the same text as a string passed (R-SCHEMA-7)', async () => {
  const b = newRook();
  const h = await inproc(b);
  const two = (x, y) => codeOf(() => createSchema(h.ctx, 'mixed@1', { type: 'object', properties: { x: { type: 'string', pattern: x }, y: { type: 'string', pattern: y } } }));
  assert.equal(two('a', ['a']), 'invalid_schema', '"a" then ["a"]');
  assert.equal(two('8', 8), 'invalid_schema', '"8" then 8');
  assert.equal(two('true', true), 'invalid_schema', '"true" then true');
  assert.equal(getSchema(h.store, 'mixed', 1), null);
  h.close();
});

test('groups nested deeper than 100 fail with invalid_schema, a message that says so and the position of the 101st (', async () => {
  const b = newRook();
  const h = await inproc(b);
  const nested = (n) => `${'('.repeat(n)}a${')'.repeat(n)}`;
  assert.equal(codeOf(() => createSchema(h.ctx, 'deep@1', { type: 'string', pattern: nested(100) })), 'ok', '100 levels are allowed');
  for (const [n, start] of [[101, ''], [20000, '^']]) {
    let err = null;
    try { createSchema(h.ctx, `deep${n}@1`, { type: 'string', pattern: `${start}${nested(n)}` }); } catch (e) { err = e; }
    assert.equal(err?.code, 'invalid_schema', `${n} levels`);
    assert.match(err.message, new RegExp(`groups nest deeper than 100 levels at position ${101 + start.length}$`), err.message);
  }
  h.close();
});

test('the vectors of R-SCHEMA-7: anchors apply to the whole pattern, $ only at the very end, unanchored is a search, . is one code point', async () => {
  const b = newRook();
  const h = await inproc(b);
  const withPattern = patternBoard(h.ctx);
  const lower = withPattern('^[a-z]+$');
  assert.deepEqual([lower('abc'), lower('A'), lower('abc\n')], ['ok', 'invalid_block', 'invalid_block']);
  assert.equal(withPattern('[0-9]')('x1y'), 'ok', 'no anchors: a search anywhere in the value');
  const either = withPattern('^a|b$');
  assert.deepEqual([either('a'), either('b'), either('xb'), either('ax'), either('ab')], ['ok', 'ok', 'invalid_block', 'invalid_block', 'invalid_block'], '^a|b$ matches only a and b');
  const lead = withPattern('^a|b');
  assert.deepEqual([lead('ab'), lead('xb'), lead('b')], ['ok', 'invalid_block', 'ok'], 'a leading ^ alone anchors every branch at the start');
  const one = withPattern('^.$');
  assert.deepEqual([one('\u{1F600}'), one('ab'), one('\n'), one('\r'), one('\u2028'), one('\u2029')], ['ok', 'invalid_block', 'invalid_block', 'invalid_block', 'ok', 'ok'], '. is any one code point but LF and CR, so U+2028 and U+2029 match too (RFC 9485, not the ECMA-262 .)');
  const literal = withPattern('^a$b$');
  assert.deepEqual([literal('a$b'), literal('ab')], ['ok', 'invalid_block'], 'a $ inside the pattern is a plain character');
  h.close();
});

test('astral code points are one character: in a quantifier, a class range and a category (R-SCHEMA-7, DEFAULT D-69)', async () => {
  const b = newRook();
  const h = await inproc(b);
  const withPattern = patternBoard(h.ctx);
  const two = withPattern('^\u{1F600}{2}$');
  assert.deepEqual([two('\u{1F600}\u{1F600}'), two('\u{1F600}')], ['ok', 'invalid_block']);
  const range = withPattern('^[\u{1F600}-\u{1F602}]$');
  assert.deepEqual([range('\u{1F601}'), range('\u{1F603}')], ['ok', 'invalid_block']);
  const letters = withPattern('^\\p{L}+$');
  assert.deepEqual([letters('\u{10400}éa'), letters('a1')], ['ok', 'invalid_block'], '\\p{L} takes the astral Deseret letter');
  // Every general category of the RFC's IsCategory compiles, plain, negated and in a negated class.
  const categories = ['L', 'Ll', 'Lm', 'Lo', 'Lt', 'Lu', 'M', 'Mc', 'Me', 'Mn', 'N', 'Nd', 'Nl', 'No', 'P', 'Pc', 'Pd', 'Pe', 'Pf', 'Pi', 'Po', 'Ps', 'Z', 'Zl', 'Zp', 'Zs', 'S', 'Sc', 'Sk', 'Sm', 'So', 'C', 'Cc', 'Cf', 'Cn', 'Co'];
  let n = 0;
  for (const c of categories) {
    for (const pattern of [`\\p{${c}}`, `\\P{${c}}`, `[^\\p{${c}}a]`]) assert.equal(codeOf(() => createSchema(h.ctx, `cat${++n}@1`, { type: 'string', pattern })), 'ok', pattern);
  }
  assert.equal(codeOf(() => createSchema(h.ctx, 'cat-cs@1', { type: 'string', pattern: '\\p{Cs}' })), 'invalid_schema', 'Cs is not in the subset');
  const lone = codeOf(() => createSchema(h.ctx, 'lone@1', { type: 'string', pattern: '\ud83d' }));
  assert.equal(lone, 'invalid_schema', 'a lone surrogate is not a code point the subset allows');
  h.close();
});

test('a pattern that was valid before and is in the subset keeps working, with the same meaning', async () => {
  const b = newRook();
  const h = await inproc(b);
  const withPattern = patternBoard(h.ctx);
  const ticket = withPattern('^[A-Z]{2,5}-[0-9]+$');
  assert.deepEqual([ticket('OPS-12'), ticket('ops-12'), ticket('OPS-')], ['ok', 'invalid_block', 'invalid_block']);
  const escaped = withPattern('^v[0-9]+\\.[0-9]+(\\.[0-9]+)?$');
  assert.deepEqual([escaped('v1.2'), escaped('v1.2.3'), escaped('v1x2')], ['ok', 'ok', 'invalid_block']);
  const dash = withPattern('^[-a-z_]+$');
  assert.deepEqual([dash('a-b_c'), dash('a b')], ['ok', 'invalid_block']);
  h.close();
});

test('a schema stored before the subset with a pattern outside it: reads work, its writes keep the old meaning, and creating it again fails', async () => {
  const b = newRook();
  const h = await inproc(b);
  // Written as the client before R-SCHEMA-7 stored it: \d is outside the subset.
  const def = { type: 'object', required: ['n'], properties: { n: { type: 'string', pattern: '^\\d+$' } } };
  h.store.run('INSERT INTO schemas (name, version, definition, description, created_at) VALUES (?, ?, ?, ?, ?)', 'legacy', 1, JSON.stringify(def), '', new Date(0).toISOString());
  assert.deepEqual(getSchema(h.store, 'legacy', 1).definition, def);
  assert.ok(listSchemas(h.store).some((s) => s.name === 'legacy'));
  const post = (n) => createMessage(h.ctx, { channel: 'c/x', userBlocks: [{ schema: 'legacy@1', data: { n } }] });
  const id = post('123').message.id;
  assert.equal(readThread(h.ctx, id).message.blocks[0].data.n, '123');
  assert.equal(codeOf(() => post('12a')), 'invalid_block', 'the old meaning still checks the data');
  assert.equal(rk(b, ['schemas', 'inspect', 'legacy@1', '--json']).code, 0);
  assert.equal(codeOf(() => createSchema(h.ctx, 'legacy@1', def)), 'invalid_schema', 'the same definition again is a create, and the subset refuses it');
  assert.equal(codeOf(() => createSchema(h.ctx, 'legacy@2', { ...def, properties: { n: { type: 'string', pattern: '^[0-9]+$' } } })), 'ok');
  // A stored pattern that is in the subset takes the subset's meaning: ^a|b$ now anchors both branches.
  h.store.run('INSERT INTO schemas (name, version, definition, description, created_at) VALUES (?, ?, ?, ?, ?)', 'branches', 1, JSON.stringify({ type: 'string', pattern: '^a|b$' }), '', new Date(0).toISOString());
  const branch = (v) => codeOf(() => createMessage(h.ctx, { channel: 'c/x', userBlocks: [{ schema: 'branches@1', data: v }] }));
  assert.deepEqual([branch('b'), branch('xb'), branch('ax')], ['ok', 'invalid_block', 'invalid_block']);
  h.close();
});
