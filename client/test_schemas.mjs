// test_schemas.mjs — a schema `pattern` is an I-Regexp with optional anchors that apply to the whole pattern, matched on code
// points (contract R-SCHEMA-7, DEFAULT D-69), and a schema stored before that rule keeps working.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import * as iregexp from './lib/iregexp.mjs';
import { createMessage, readThread } from './lib/messages.mjs';
import { createSchema, getSchema, listSchemas, validate } from './lib/schemas.mjs';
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
  for (const [n, start] of [[101, ''], [2000, '^']]) { // 2,000 levels: the deepest that fits in 4,096 characters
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

// Runs patternMatcher in a worker, so a match that backtracks for ever cannot hang the test run: the worker is stopped at
// the deadline, and the cases it did not finish count as failures.
function timedMatches(cases, deadlineMs) {
  return new Promise((resolve) => {
    const w = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.url).then(({ patternMatcher }) => {
        for (const [p, v] of workerData.cases) {
          const t = performance.now();
          const r = patternMatcher(p).test(v);
          parentPort.postMessage({ p, r, ms: performance.now() - t });
        }
        parentPort.postMessage({ done: true });
      });`, { eval: true, workerData: { url: new URL('./lib/iregexp.mjs', import.meta.url).href, cases } });
    const seen = [];
    const timer = setTimeout(() => { w.terminate(); resolve({ timedOut: true, seen }); }, deadlineMs);
    w.on('message', (m) => {
      if (!m.done) return void seen.push(m);
      clearTimeout(timer);
      w.terminate();
      resolve({ timedOut: false, seen });
    });
  });
}

test('matching is linear: patterns that make a backtracking engine explode answer within 100 ms on 10,000 characters', async () => {
  const value = `${'a'.repeat(10000)}c`;
  const patterns = ['^(a*)*b$', '^(a|a)*b$', '(a+)+$'];
  const { timedOut, seen } = await timedMatches(patterns.map((p) => [p, value]), 5000);
  assert.equal(timedOut, false, `stopped after 5 s; finished: ${JSON.stringify(seen)}`);
  for (const { p, r, ms } of seen) {
    assert.equal(r, false, p);
    assert.ok(ms < 100, `${p} took ${ms.toFixed(1)} ms`);
  }
});

test('a pattern whose compiled program is over the size limit fails with invalid_schema, and the message names the limit', async () => {
  const b = newRook();
  const h = await inproc(b);
  for (const pattern of ['(a{1000}){1000}', 'a{100000}', 'a{99999999999999999999}', `a{${'9'.repeat(400)}}`, `^[a-z]{${iregexp.MAX_PROGRAM + 1}}$`]) {
    let err = null;
    try { createSchema(h.ctx, 'big@1', { type: 'string', pattern }); } catch (e) { err = e; }
    assert.equal(err?.code, 'invalid_schema', pattern);
    assert.match(err.message, new RegExp(`the limit is ${iregexp.MAX_PROGRAM} instructions`), err.message);
  }
  assert.equal(codeOf(() => createSchema(h.ctx, 'fits@1', { type: 'string', pattern: '^[a-z0-9]{1,64}(\\.[a-z0-9]{1,64}){0,3}$' })), 'ok');
  assert.equal(codeOf(() => createSchema(h.ctx, 'edge@1', { type: 'string', pattern: `^[a-z]{${iregexp.MAX_PROGRAM}}$` })), 'ok', 'exactly the limit');
  assert.equal(getSchema(h.store, 'big', 1), null);
  h.close();
});

// Runs checkPattern in a worker, so a compile that does not end cannot hang the test run: the worker is stopped at the
// deadline, and the patterns it did not finish are missing from `seen`.
function timedChecks(patterns, deadlineMs) {
  return new Promise((resolve) => {
    const w = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.url).then(({ checkPattern }) => {
        for (const p of workerData.patterns) {
          const t = performance.now();
          let r = { code: 'ok', message: '' };
          try { checkPattern(p); } catch (e) { r = { code: e.code ?? e.name, message: e.message }; }
          parentPort.postMessage({ p: p.slice(0, 40), ...r, ms: performance.now() - t });
        }
        parentPort.postMessage({ done: true });
      });`, { eval: true, workerData: { url: new URL('./lib/iregexp.mjs', import.meta.url).href, patterns } });
    const seen = [];
    const timer = setTimeout(() => { w.terminate(); resolve({ timedOut: true, seen }); }, deadlineMs);
    w.on('message', (m) => {
      if (!m.done) return void seen.push(m);
      clearTimeout(timer);
      w.terminate();
      resolve({ timedOut: false, seen });
    });
  });
}

test('a repeat of an empty group or of x{0}, and a count past the limit or past a safe integer, fail with invalid_schema at once', async () => {
  const nines = '9'.repeat(400);
  const patterns = ['((){100000}){100000}', '(){1000000000,}', '(a{0}){99999999}', `a{${nines}}`, `a{${nines},${nines}}`, `a{1,${nines}}`, `(){${nines}}`];
  const { timedOut, seen } = await timedChecks(patterns, 5000);
  assert.equal(timedOut, false, `stopped after 5 s; finished: ${JSON.stringify(seen)}`);
  assert.equal(seen.length, patterns.length);
  for (const r of seen) {
    assert.equal(r.code, 'invalid_schema', `${r.p}: ${r.message}`);
    assert.match(r.message, new RegExp(`the limit is ${iregexp.MAX_PROGRAM} instructions`), r.message);
    assert.ok(r.ms < 100, `${r.p} took ${r.ms.toFixed(1)} ms`);
  }
  const fits = await timedChecks([`(){${iregexp.MAX_PROGRAM}}`, `((){2}){${iregexp.MAX_PROGRAM / 2}}`], 5000);
  assert.deepEqual(fits.seen.map((r) => r.code), ['ok', 'ok'], 'an empty body counts as one instruction, so these are exactly the limit');
});

test('a class costs its search, not its item count, and a pattern longer than 4,096 code points fails before it is parsed', async () => {
  const items = Array.from({ length: iregexp.MAX_PROGRAM + 1 }, (_, k) => String.fromCodePoint(0x4E00 + 2 * k)).join(''); // 2,001 ranges
  const props = '\\p{Lu}'.repeat(682);
  const { timedOut, seen } = await timedChecks([`[${items}]`, `[^${items}\\p{L}\\p{N}]`, `[${'b'.repeat(1e6)}]`, `${props}abcd`, `${props}abcde`], 5000);
  assert.equal(timedOut, false, `stopped after 5 s; finished: ${JSON.stringify(seen)}`);
  const [many, withCategories, huge, longest, tooLong] = seen;
  assert.equal(many.code, 'ok', 'one class is one instruction; its binary search is charged to the match budget');
  assert.equal(withCategories.code, 'ok');
  assert.equal(huge.code, 'invalid_schema');
  assert.match(huge.message, /the limit is 4,096 characters/, huge.message);
  assert.ok(huge.ms < 100, `a 1,000,002-character pattern took ${huge.ms.toFixed(1)} ms to refuse`);
  assert.equal(longest.code, 'ok', '4,096 code points is exactly the length limit');
  assert.equal(tooLong.code, 'invalid_schema');
  assert.match(tooLong.message, /the limit is 4,096 characters/, tooLong.message);
  // The charge for each code point: the instructions, then each set's search, then each category's lookup.
  const W = iregexp.CATEGORY_WEIGHT;
  assert.equal(iregexp.checkPattern(`[${items}]`).cost, 1 + (1 + 11), '1 instruction + a search of 2,001 ranges (11 halvings)');
  assert.equal(iregexp.checkPattern(`[^${items}\\p{L}\\p{N}]`).cost, 1 + (1 + 11 + 2) + 2 * W);
  assert.equal(iregexp.checkPattern('\\p{N}').cost, 1 + (1 + 1) + W);
  assert.equal(iregexp.checkPattern('a{0,999}b').cost, 1999, 'literals cost their instructions only');
  assert.equal(iregexp.checkPattern('[a-z]{0,999}\\p{L}\\p{L}').cost, 2000 + (1 + 1) * 3 + W, 'each set is searched once a step, and each category is read once a step');
});

test('realistic repeated classes fit the size limit again (each class is one instruction a copy)', () => {
  for (const p of ['^[A-Za-z0-9_.-]{0,400}$', '^[a-zA-Z0-9 ]{0,500}$', '^[\\p{L}\\p{N}\\p{P}\\p{Zs}]{1,1000}$']) {
    assert.equal(codeOf(() => iregexp.checkPattern(p)), 'ok', p);
  }
});

test('a class matches through its sorted ranges: members, gaps, both ends and categories', () => {
  const m = iregexp.checkPattern('^[zyxa-cb-de\u{1F600}-\u{1F602}\\p{Nd}]+$');
  assert.deepEqual(['abcde', 'xyz', '\u{1F601}', '٣', 'f', 'w', '\u{1F603}', '`'].map((v) => m.test(v)), [true, true, true, true, false, false, false, false]);
  const neg = iregexp.checkPattern('^[^a-c\\p{Lu}]$');
  assert.deepEqual(['d', 'b', 'Q', '1'].map((v) => neg.test(v)), [true, false, false, true]);
});

test('a refused pattern is not kept: refusing 300 distinct large patterns leaves the heap flat', () => {
  const url = new URL('./lib/iregexp.mjs', import.meta.url).href;
  const script = `const { checkPattern } = await import(${JSON.stringify(url)});
    gc(); const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 300; i++) { try { checkPattern('a'.repeat(4000) + '{2}' + i); } catch {} }
    gc(); console.log(JSON.stringify({ grewMB: (process.memoryUsage().heapUsed - before) / 1048576 }));`;
  const r = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const { grewMB } = JSON.parse(r.stdout);
  assert.ok(grewMB < 10, `the heap grew by ${grewMB.toFixed(1)} MB`);
});

test('the match budget: one write may match up to 20,000,000 steps, (code points + 1) x pattern cost; past it, invalid_block at once', async () => {
  const b = newRook();
  const h = await inproc(b);
  createSchema(h.ctx, 'near@1', { type: 'string', pattern: 'a{0,999}b' });
  createSchema(h.ctx, 'near-all@1', { type: 'array', items: { type: 'string', pattern: 'a{0,999}b' } });
  const post = (schema, data) => { try { createMessage(h.ctx, { channel: 'c/x', userBlocks: [{ schema, data }] }); return { code: 'ok' }; } catch (e) { return { code: e.code, message: e.message }; } };
  const fits = Math.floor(iregexp.MATCH_BUDGET / 1999) - 1; // a{0,999}b costs 1,999
  assert.equal(post('near@1', `${'a'.repeat(fits - 1)}b`).code, 'ok', `${fits} code points fit`);
  assert.equal(post('near@1', `${'\u{1F600}'.repeat(fits - 1)}b`).code, 'ok', 'an astral code point counts once');
  const over = post('near@1', `${'a'.repeat(fits)}b`);
  assert.equal(over.code, 'invalid_block', 'one more code point');
  assert.match(over.message, /the match budget of 20,000,000 steps/);
  for (const [schema, data] of [['near@1', 'a'.repeat(2000000)], ['near-all@1', Array(1000000).fill('b')]]) {
    const t = performance.now();
    const r = post(schema, data);
    const ms = performance.now() - t;
    assert.equal(r.code, 'invalid_block', schema);
    assert.match(r.message, /the match budget of 20,000,000 steps/);
    assert.ok(ms < 1000, `${schema} took ${ms.toFixed(0)} ms`);
  }
  h.close();
});

test('the match budget is one for each write: the blocks of one post share it, and calls given one budget share it', async () => {
  const b = newRook();
  const h = await inproc(b);
  createSchema(h.ctx, 'half@1', { type: 'string', pattern: 'a{0,999}b' });
  const half = `${'a'.repeat(5000)}b`; // (5,001 + 1) x 1,999: just under half the budget
  const post = (n, value = half) => { try { createMessage(h.ctx, { channel: 'c/x', userBlocks: Array.from({ length: n }, () => ({ schema: 'half@1', data: value })) }); return { code: 'ok' }; } catch (e) { return { code: e.code, message: e.message }; } };
  assert.equal(post(2).code, 'ok', 'two blocks fit together');
  const three = post(3);
  assert.equal(three.code, 'invalid_block', 'three do not, though each fits alone');
  assert.match(three.message, /the match budget of 20,000,000 steps/);
  const near = `${'a'.repeat(Math.floor(iregexp.MATCH_BUDGET / 1999) - 2)}b`;
  assert.equal(post(1, near).code, 'ok', 'a single block under the budget passes');
  const t = performance.now();
  const many = post(200, near);
  assert.equal(many.code, 'invalid_block');
  assert.ok(performance.now() - t < 1000, `200 blocks took ${(performance.now() - t).toFixed(0)} ms`);
  // A batch passes one budget to the validation of every message in it.
  const budget = iregexp.matchBudget();
  const def = { type: 'string', pattern: 'a{0,999}b' };
  assert.deepEqual([validate(def, half, '$', budget), validate(def, half, '$', budget)], [[], []]);
  assert.match(validate(def, half, '$', budget)[0], /the match budget of 20,000,000 steps/);
  h.close();
});

test('validate stops after the 3 errors that are reported, and once the match budget is spent', () => {
  assert.equal(validate({ type: 'array', items: { type: 'number' } }, Array(1000000).fill('x')).length, 3);
  const over = validate({ type: 'array', items: { type: 'string', pattern: 'a{0,999}b' } }, Array(1000000).fill('b'));
  assert.equal(over.length, 1);
  assert.match(over[0], /the match budget of 20,000,000 steps/);
});

// A small seeded generator (mulberry32), so the corpus is the same on every run.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Each pattern of the corpus comes with its ECMA-262 form, written by the generator itself, not by the module: RFC 9485
// section 5.3 maps P to ^(?:P)$ with the u flag, . to [^\n\r], and a group to (?:...). So a mistake of the parser shows as
// a difference instead of appearing on both sides.
function corpus() {
  const r = rng(20261202);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  // [I-Regexp atom, ECMA-262 atom]
  const ATOMS = [
    ['a', 'a'], ['b', 'b'], ['é', 'é'], ['\u{1F600}', '\u{1F600}'], ['\\.', '\\.'], ['.', '[^\\n\\r]'], ['[ab]', '[ab]'], ['[^a]', '[^a]'],
    ['[a-c]', '[a-c]'], ['[\u{1F600}-\u{1F602}]', '[\u{1F600}-\u{1F602}]'], ['\\p{L}', '\\p{L}'], ['\\P{L}', '\\P{L}'], ['\\p{Nd}', '\\p{Nd}'],
    ['[\\p{Lu}x]', '[\\p{Lu}x]'], ['[^\\p{L}a]', '[^\\p{L}a]'], ['\\n', '\\n'], [' ', ' '], ['-', '-'], ['[\\-a]', '[\\-a]'],
  ];
  const QUANTS = ['', '', '', '?', '*', '+', '{2}', '{1,3}', '{0,2}', '{2,}', '{0}'];
  // Returns [I-Regexp, ECMA-262] for one regexp of at most `depth` nested groups.
  const gen = (depth) => {
    const ire = [];
    const ecma = [];
    for (let i = 0, nb = 1 + Math.floor(r() * 2); i < nb; i++) {
      let s = '';
      let e = '';
      for (let j = 0, np = Math.floor(r() * 3) + (i === 0 ? 1 : 0); j < np; j++) {
        const [as, ae] = depth > 0 && r() < 0.25 ? (([gs, ge]) => [`(${gs})`, `(?:${ge})`])(gen(depth - 1)) : pick(ATOMS);
        const q = pick(QUANTS);
        s += as + q;
        e += ae + q;
      }
      ire.push(s);
      ecma.push(e);
    }
    return [ire.join('|'), ecma.join('|')];
  };
  const CHARS = ['a', 'b', 'c', 'é', '\u{1F600}', '\u{1F601}', '.', '1', '\n', '\r', ' ', 'X', '-'];
  const word = () => Array.from({ length: Math.floor(r() * 7) }, () => pick(CHARS)).join('');
  const cases = [];
  for (let i = 0; i < 80; i++) {
    const start = r() < 0.4;
    const [body, ecmaBody] = gen(2);
    const end = r() < 0.4;
    const p = `${start ? '^' : ''}${body}${end ? '$' : ''}`;
    const ecma = `${start ? '^' : ''}(?:${ecmaBody})${end ? '$' : ''}`;
    for (let k = 0; k < 4; k++) cases.push([p, ecma, word()]);
  }
  // [I-Regexp, its ECMA-262 form written by hand, values]
  const edges = [
    ['^[a-z]+$', '^(?:[a-z]+)$', ['abc', 'A', 'abc\n']], ['[0-9]', '(?:[0-9])', ['x1y']], ['^a|b$', '^(?:a|b)$', ['b', 'xb', 'ax', 'ab']],
    ['^a|b', '^(?:a|b)', ['xb']], ['^.$', '^(?:[^\\n\\r])$', ['\u{1F600}', ' ', ' ', '\n', '\r', 'ab']], ['^a$b$', '^(?:a\\$b)$', ['a$b']],
    ['', '(?:)', ['', 'x']], ['^', '^(?:)', ['x']], ['$', '(?:)$', ['x']], ['^$', '^(?:)$', ['', '\n']], ['a{0}', '(?:a{0})', ['']],
    ['^a{0}$', '^(?:a{0})$', ['a']], ['^(a|)$', '^(?:(?:a|))$', ['']], ['^()$', '^(?:(?:))$', ['']], ['^a{2,}$', '^(?:a{2,})$', ['aaaa', 'a']],
    ['^a{2,3}$', '^(?:a{2,3})$', ['aaaa']], ['^\u{1F600}{2}$', '^(?:\u{1F600}{2})$', ['\u{1F600}\u{1F600}', '\u{1F600}']],
    ['^[\u{1F600}-\u{1F602}]$', '^(?:[\u{1F600}-\u{1F602}])$', ['\u{1F603}']], ['^\\p{L}+$', '^(?:\\p{L}+)$', ['\u{10400}éa', 'a1']],
    ['^[\\-a]+$', '^(?:[\\-a]+)$', ['-a-']], ['^[a-]$', '^(?:[a\\-])$', ['-']], ['^\\.$', '^(?:\\.)$', ['.', 'x']],
    ['^[^\\p{L}a]$', '^(?:[^\\p{L}a])$', ['1', 'a']], ['\\P{Nd}', '(?:\\P{Nd})', ['123']], ['^(a|ab)(c|bcd)(d*)$', '^(?:(?:a|ab)(?:c|bcd)(?:d*))$', ['abcd']],
    ['^(a*)*b$', '^(?:(?:a*)*b)$', ['aaab']], ['(a+)+$', '(?:(?:a+)+)$', ['aaa']], ['^[\\n\\r\\t]$', '^(?:[\\n\\r\\t])$', ['\t']],
    ['^\\{\\}\\(\\)\\[\\]\\|\\*\\+\\?\\^\\\\$', '^(?:\\{\\}\\(\\)\\[\\]\\|\\*\\+\\?\\^\\\\)$', ['{}()[]|*+?^\\']],
    ['^[zyxa-cb-de]+$', '^(?:[zyxa-cb-de]+)$', ['abcdexyz', 'abf']], ['^[^a-cb-d\\p{Lu}]$', '^(?:[^a-cb-d\\p{Lu}])$', ['e', 'c', 'Q']],
  ];
  for (const [p, ecma, values] of edges) for (const v of values) cases.push([p, ecma, v]);
  return cases;
}

test('the linear matcher agrees with the u-flag RegExp of RFC 9485 section 5.3, written apart from the module, on a seeded corpus and the edge cases', () => {
  const cases = corpus();
  assert.ok(cases.length >= 200, `${cases.length} cases`);
  const differ = [];
  for (const [p, ecma, v] of cases) {
    iregexp.checkPattern(p);
    const want = new RegExp(ecma, 'u').test(v);
    if (iregexp.patternMatcher(p).test(v) !== want) differ.push({ p, ecma, v, want });
  }
  assert.deepEqual(differ, []);
});

test('a schema stored before the size limit with a larger pattern keeps working, with a linear matcher and the same meaning', async () => {
  const b = newRook();
  const h = await inproc(b);
  const n = iregexp.MAX_PROGRAM + 1;
  h.store.run('INSERT INTO schemas (name, version, definition, description, created_at) VALUES (?, ?, ?, ?, ?)', 'wide', 1, JSON.stringify({ type: 'string', pattern: `^\u{1F600}{${n}}$` }), '', new Date(0).toISOString());
  const post = (v) => codeOf(() => createMessage(h.ctx, { channel: 'c/x', userBlocks: [{ schema: 'wide@1', data: v }] }));
  assert.deepEqual([post('\u{1F600}'.repeat(n)), post('\u{1F600}'.repeat(n - 1))], ['ok', 'invalid_block'], 'an astral code point is still one character');
  assert.equal(codeOf(() => createSchema(h.ctx, 'wide@2', { type: 'string', pattern: `^\u{1F600}{${n}}$` })), 'invalid_schema', 'a new schema cannot have it');
  h.close();
});

test('a stored pattern that a new schema could not have keeps its B1 meaning and is not charged to the match budget', async () => {
  const b = newRook();
  const h = await inproc(b);
  h.store.run('INSERT INTO schemas (name, version, definition, description, created_at) VALUES (?, ?, ?, ?, ?)', 'wide5000', 1, JSON.stringify({ type: 'string', pattern: '^[a-z]{0,5000}$' }), '', new Date(0).toISOString());
  const post = (v) => codeOf(() => createMessage(h.ctx, { channel: 'c/x', userBlocks: [{ schema: 'wide5000@1', data: v }] }));
  assert.deepEqual([post('a'.repeat(3000)), post('a'.repeat(5000)), post('a'.repeat(5001)), post('A')], ['ok', 'ok', 'invalid_block', 'invalid_block'], 'valid as in B1: the budget does not apply');
  assert.equal(iregexp.patternMatcher('^[a-z]{0,5000}$').cost, undefined);
  assert.equal(iregexp.patternMatcher('^.{0,100000}$').cost, undefined, 'over the size limit, on the linear stored path');
  assert.equal(iregexp.patternMatcher('^.{0,100000}$').test('x'.repeat(100000)), true);
  assert.equal(typeof iregexp.patternMatcher('^[a-z]{0,500}$').cost, 'number', 'a pattern a new schema could have is charged');
  h.close();
});

test('a stored pattern of the subset above the stored size limit keeps its meaning: the engine runs its RFC 9485 form with the u flag', async () => {
  const b = newRook();
  const h = await inproc(b);
  // (1,000 x 1 + ...) x 1,001: above MAX_STORED_PROGRAM, so no linear matcher; the meaning must still count code points.
  h.store.run('INSERT INTO schemas (name, version, definition, description, created_at) VALUES (?, ?, ?, ?, ?)', 'huge', 1, JSON.stringify({ type: 'string', pattern: '^(\u{1F600}{1000}){1001}$' }), '', new Date(0).toISOString());
  const post = (v) => codeOf(() => createMessage(h.ctx, { channel: 'c/x', userBlocks: [{ schema: 'huge@1', data: v }] }));
  assert.deepEqual([post('\u{1F600}'.repeat(1001000)), post('\u{1F600}'.repeat(1000999))], ['ok', 'invalid_block'], 'an astral code point is one character');
  const m = iregexp.patternMatcher('^(\u{1F600}{1000}){1001}$');
  assert.equal(m.flags, 'u');
  h.close();
});
