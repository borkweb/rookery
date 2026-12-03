// iregexp.mjs — a schema `pattern` is an I-Regexp (RFC 9485) with an optional leading `^` and an optional trailing `$`
// (contract R-SCHEMA-7, DEFAULT D-69). The parser follows the RFC's ABNF and builds a tree. The anchors apply to the whole
// pattern, not to one branch; inside the pattern, `^` and `$` are plain characters, as the ABNF says. Anything else
// (backreferences, lookaround, lazy quantifiers, flags, \d, \w, \s, \b and more) fails with invalid_schema.
//
// Matching is linear in the length of the value: the tree compiles to a small program that a breadth-first simulation runs
// over the value's code points (Thompson's construction), so no pattern can make a match backtrack. Every construct works
// on code points; `.` is any code point but U+000A and U+000D. These are the meanings of the ECMA-262 form of RFC 9485
// section 5.3 (the `u` flag and `^(?:P)$`), which ecmaSource() writes for comparison; nothing matches a value with it.
import { fail } from './errors.mjs';

const HINT = 'a pattern is an I-Regexp (RFC 9485) with an optional leading ^ and trailing $: no backreferences, lookaround, lazy quantifiers, \\d, \\w, \\s or \\b; write [0-9] for \\d';

// The general categories of IsCategory.
const CATEGORIES = new Set(['L', 'Ll', 'Lm', 'Lo', 'Lt', 'Lu', 'M', 'Mc', 'Me', 'Mn', 'N', 'Nd', 'Nl', 'No', 'P', 'Pc', 'Pd', 'Pe', 'Pf', 'Pi', 'Po', 'Ps', 'Z', 'Zl', 'Zp', 'Zs', 'S', 'Sc', 'Sk', 'Sm', 'So', 'C', 'Cc', 'Cf', 'Cn', 'Co']);
// SingleCharEsc: the characters that may follow a backslash.
const SINGLE_ESC = new Set(['(', ')', '*', '+', '-', '.', '?', '[', '\\', ']', '^', 'n', 'r', 't', '{', '|', '}']);

const cp = (c) => c.codePointAt(0);
const inRanges = (c, ranges) => { const n = cp(c); return ranges.some(([lo, hi]) => n >= lo && n <= hi); };
// NormalChar and CCchar (without its SingleCharEsc), as code point ranges; both skip the surrogates.
const NORMAL = [[0x00, 0x27], [0x2C, 0x2C], [0x2D, 0x2D], [0x2F, 0x3E], [0x40, 0x5A], [0x5E, 0x7A], [0x7E, 0xD7FF], [0xE000, 0x10FFFF]];
const CCCHAR = [[0x00, 0x2C], [0x2E, 0x5A], [0x5E, 0xD7FF], [0xE000, 0x10FFFF]];
// The deepest nesting of groups a pattern may have. Deeper nesting fails with its own message, not the engine's stack error.
const MAX_DEPTH = 100;
// The most instructions a new pattern may compile to, counted as instructions() counts them: a counted repeat copies what
// it repeats, so `(a{1000}){1000}` would be a million; a repeated body counts at least 1, even when it is empty, so
// `(){n}` costs n. A class is one instruction; the search of its items is charged to the match budget (work()), so one
// class cannot hide a long scan. A repeat count above the limit is refused as it is read, so no count reaches the
// arithmetic as Infinity. The limit allows a class repeated up to 1,000 times ([a-z]{0,1000} is 2,000), and real patterns
// are far smaller: `^[a-z0-9]{1,64}(\.[a-z0-9]{1,64}){0,3}$` is 514, `^[^@]{1,64}@[^@]{1,255}$` is 637.
export const MAX_PROGRAM = 2000;
// The longest new pattern, in code points. It is checked before anything else, so a long pattern costs no parse and no
// memory, and it bounds the work of a refusal.
export const MAX_PATTERN = 4096;
// A schema stored before the cap may have a larger pattern; it keeps a linear matcher up to this size.
const MAX_STORED_PROGRAM = 1000000;
const show = (c) => (c === undefined ? 'the end' : /^[\x21-\x7E]$/.test(c) ? JSON.stringify(c) : `U+${cp(c).toString(16).toUpperCase().padStart(4, '0')}`);

// The tree:
//   { t: 'alt', items }  { t: 'seq', items }  { t: 'rep', min, max (null: no upper bound), e }  { t: 'one', set }
// where a set of code points is { k: 'lit', code } | { k: 'dot' } | { k: 'cat', name, neg } | { k: 'cls', neg, items }, and a
// class item is { lo, hi } or { cat, neg }.

const tooLarge = (limit) => `the limit is ${limit} instructions, and a counted repeat such as {n,m} copies what it repeats`;

// Parses an I-Regexp body into a tree, or throws an Error whose message says what is outside the subset (with large set
// when it is a repeat count over the limit). offset: the code points before the body (1 after a leading ^), so a position
// counts from the start of the pattern. limit: the most instructions the program may have.
function parse(chars, offset, limit) {
  let i = 0;
  let depth = 0; // open groups; the parser recurses once for each, so a cap keeps it off the end of the stack
  const bad = (why) => { throw new Error(`${why} at position ${offset + i + 1}`); };
  // A count above the limit makes the program larger than the limit whatever it repeats, since every copy counts at least
  // 1. The digits are compared as text first, so a count of any length is never read as an unsafe number or Infinity.
  const count = (d) => {
    const v = d.replace(/^0+(?=[0-9])/, '');
    if (v.length > String(limit).length || Number(v) > limit) {
      throw Object.assign(new Error(`the repeat count ${v.length > 12 ? `${v.slice(0, 12)}...` : v} at position ${offset + i} is more than ${limit}; ${tooLarge(limit)}`), { large: true });
    }
    return Number(v);
  };
  const peek = (k = 0) => chars[i + k];

  function regexp() {
    const items = [branch()];
    while (peek() === '|') { i++; items.push(branch()); }
    return items.length === 1 ? items[0] : { t: 'alt', items };
  }
  function branch() {
    const items = [];
    while (i < chars.length && peek() !== '|' && peek() !== ')') items.push(piece());
    return { t: 'seq', items };
  }
  function piece() {
    const e = atom();
    const q = quantifier();
    return q ? { t: 'rep', ...q, e } : e;
  }
  function quantifier() {
    const c = peek();
    if (c === '*') { i++; return { min: 0, max: null }; }
    if (c === '+') { i++; return { min: 1, max: null }; }
    if (c === '?') { i++; return { min: 0, max: 1 }; }
    if (c !== '{') return null;
    i++;
    const digits = () => { let d = ''; while (/^[0-9]$/.test(peek() ?? '')) { d += peek(); i++; } return d; };
    const lo = digits();
    if (!lo) bad('a { quantifier needs a number');
    let hi = null;
    let comma = false;
    if (peek() === ',') { i++; comma = true; hi = digits(); }
    if (peek() !== '}') bad('a { quantifier ends with }');
    i++;
    const min = count(lo);
    const max = !comma ? min : hi ? count(hi) : null;
    if (max !== null && max < min) bad(`the quantifier {${lo},${hi}} is out of order`);
    return { min, max };
  }
  // \p{..} or \P{..}, at a backslash.
  function category() {
    const neg = peek(1) === 'P';
    if (peek(2) !== '{') bad(`\\${peek(1)} needs {`);
    let j = i + 3;
    let name = '';
    while (j < chars.length && chars[j] !== '}') name += chars[j++];
    if (chars[j] !== '}' || !CATEGORIES.has(name)) bad(`\\${neg ? 'P' : 'p'}{${name}} is not a general category of the subset`);
    i = j + 1;
    return { cat: name, neg };
  }
  // A SingleCharEsc, at a backslash: returns the code point it stands for.
  function singleEscape() {
    const c = peek(1);
    if (c === undefined) bad('a pattern cannot end with \\');
    if (!SINGLE_ESC.has(c)) bad(`\\${c} is not in the I-Regexp subset`);
    i += 2;
    return c === 'n' ? 10 : c === 'r' ? 13 : c === 't' ? 9 : cp(c);
  }
  function atom() {
    const c = peek();
    if (c === '(') {
      if (++depth > MAX_DEPTH) bad(`groups nest deeper than ${MAX_DEPTH} levels`);
      i++;
      if (peek() === '?') bad('(? groups (lookaround, named or non-capturing groups) are not in the I-Regexp subset');
      const inner = regexp();
      if (peek() !== ')') bad('a ( has no )');
      i++;
      depth--;
      return inner;
    }
    if (c === '.') { i++; return { t: 'one', set: { k: 'dot' } }; }
    if (c === '[') return { t: 'one', set: charClass() };
    if (c === '\\') {
      if (peek(1) === 'p' || peek(1) === 'P') { const { cat, neg } = category(); return { t: 'one', set: { k: 'cat', name: cat, neg } }; }
      return { t: 'one', set: { k: 'lit', code: singleEscape() } };
    }
    if (c !== undefined && inRanges(c, NORMAL)) { i++; return { t: 'one', set: { k: 'lit', code: cp(c) } }; }
    if (c === '?' || c === '*' || c === '+' || c === '{') bad(`${show(c)} has nothing to repeat, or follows another quantifier (lazy and possessive quantifiers are not in the subset)`);
    return bad(`${show(c)} is not allowed here`);
  }
  // CCchar: a plain character or a SingleCharEsc. Returns its code point.
  function ccChar() {
    const c = peek();
    if (c === '\\') {
      if (peek(1) === 'p' || peek(1) === 'P') bad('a category escape cannot end a range');
      return singleEscape();
    }
    if (c === undefined || !inRanges(c, CCCHAR)) bad(`${show(c)} is not allowed in a character class`);
    i++;
    return cp(c);
  }
  function cce1() {
    if (peek() === '\\' && (peek(1) === 'p' || peek(1) === 'P')) return category();
    const lo = ccChar();
    if (peek() === '-' && peek(1) !== ']' && peek(1) !== undefined) {
      i++;
      const hi = ccChar();
      if (hi < lo) bad('a class range is out of order');
      return { lo, hi };
    }
    return { lo, hi: lo };
  }
  function charClass() {
    i++;
    const set = { k: 'cls', neg: false, items: [] };
    if (peek() === '^') { i++; set.neg = true; }
    if (peek() === '-') { i++; set.items.push({ lo: 0x2D, hi: 0x2D }); } else set.items.push(cce1());
    for (;;) {
      const c = peek();
      if (c === ']') { i++; return sortClass(set); }
      if (c === undefined) bad('a [ has no ]');
      if (c === '-') {
        if (peek(1) !== ']') bad('a - in a class is first, last or part of a range');
        i++;
        set.items.push({ lo: 0x2D, hi: 0x2D });
        continue;
      }
      set.items.push(cce1());
    }
  }

  const tree = regexp();
  if (i < chars.length) bad(`${show(peek())} has no matching (`);
  return tree;
}

// Adds to a class its ranges, sorted and merged, so takes() finds a code point by binary search, and its categories, each
// once. items stays as written, for ecmaSource().
function sortClass(set) {
  const ranges = set.items.filter((x) => !x.cat).sort((a, b) => a.lo - b.lo);
  const lo = [];
  const hi = [];
  for (const r of ranges) {
    if (lo.length > 0 && r.lo <= hi[hi.length - 1] + 1) hi[hi.length - 1] = Math.max(hi[hi.length - 1], r.hi);
    else { lo.push(r.lo); hi.push(r.hi); }
  }
  const seen = new Set();
  set.lo = Int32Array.from(lo);
  set.hi = Int32Array.from(hi);
  set.cats = set.items.filter((x) => x.cat && !seen.has(`${x.neg}:${x.cat}`) && seen.add(`${x.neg}:${x.cat}`));
  return set;
}

// The instructions of a compiled program, in parallel arrays: CHAR consumes one code point that its set takes and goes on
// at x, SPLIT goes on at both x and y, JMP goes on at x, MATCH accepts.
const CHAR = 0;
const SPLIT = 1;
const JMP = 2;
const MATCH = 3;

// How many instructions a tree compiles to, MATCH not counted: the exact length of the program, for its arrays. It is
// called only after instructions() passed, which is never less.
function size(n) {
  switch (n.t) {
    case 'one': return 1;
    case 'seq': return n.items.reduce((s, x) => s + size(x), 0);
    case 'alt': return n.items.reduce((s, x) => s + size(x), 0) + 2 * (n.items.length - 1);
    default: {
      const s = size(n.e);
      return n.min * s + (n.max === null ? s + 2 : (n.max - n.min) * (s + 1));
    }
  }
}

// The instructions of a tree, the measure that MAX_PROGRAM limits: a repeated body counts at least 1, so the copies of an
// empty body, which are loop turns of program(), count too. A class is one instruction, whatever its items: what it costs
// to search is charged to the match budget by work(). It is only compared with a limit, so a huge product is fine.
function instructions(n) {
  switch (n.t) {
    case 'one': return 1;
    case 'seq': return n.items.reduce((s, x) => s + instructions(x), 0);
    case 'alt': return n.items.reduce((s, x) => s + instructions(x), 0) + 2 * (n.items.length - 1);
    default: {
      const s = Math.max(1, instructions(n.e));
      return n.min * s + (n.max === null ? s + 2 : (n.max - n.min) * (s + 1));
    }
  }
}

// What a category lookup costs, in steps. Measured 2026-12-03 on Node 22.22 on an Apple M4 Max, as the median of 7
// timed calls of test() after a warm-up, each on the longest value the match budget allows:
// - a step (one instruction for one code point): [a-y]{0,999}z on 9,994 code points takes 123 ms for 20,000,000
//   steps, 6.1 ns a step;
// - a category: an unanchored \p{N} on 2,222,221 code points, which change at every step so that each step asks the
//   engine, takes 43 ms on "abab…" (\p{L} on "1-1-…": 49 ms) and 62 ms on "acac…": 19.5 to 28 ns a code point. The
//   B2 review measured 36.5 ns.
// The charge of \p{N} is 1 instruction + 2 for the set + CATEGORY_WEIGHT = 9 steps, about 55 ns at 6.1 ns a step,
// which covers each measure. See the README of server-node, "Schema patterns", for the worst cases.
export const CATEGORY_WEIGHT = 6;
// The work of one step beyond the instructions, in steps. A set is asked at most once a step (its memo): a class costs 1
// for the call, one for each halving of its binary search, and one for each category item, a remembered answer after the
// first. A category is read from the engine at most once a step however many sets name it: CATEGORY_WEIGHT each.
function work(tree) {
  const sets = new Set();
  const walk = (n) => {
    if (n.t === 'one') { if (n.set.k === 'cls' || n.set.k === 'cat') sets.add(n.set); } else if (n.t === 'rep') walk(n.e);
    else n.items.forEach(walk);
  };
  walk(tree);
  const names = new Set();
  let w = 0;
  for (const set of sets) {
    if (set.k === 'cat') {
      w += 2;
      names.add(set.name);
    } else {
      w += 1 + Math.ceil(Math.log2(set.lo.length + 1)) + set.cats.length;
      for (const c of set.cats) names.add(c.cat);
    }
  }
  return w + CATEGORY_WEIGHT * names.size;
}

// A general category is read from the engine's Unicode tables, one code point at a time: each RegExp here takes exactly one
// code point, so it cannot backtrack. Every thread of one step reads the same code point, so each category remembers its
// last answer and is asked at most once per step, however many sets name it.
const categoryTests = new Map();
function inCategory(name, code) {
  let t = categoryTests.get(name);
  if (!t) categoryTests.set(name, (t = { rx: new RegExp(`^\\p{${name}}$`, 'u'), code: -1, takes: false }));
  if (t.code !== code) {
    t.takes = t.rx.test(String.fromCodePoint(code));
    t.code = code;
  }
  return t.takes;
}
// Whether a class takes a code point: a binary search of its sorted ranges, then its categories.
function inClass(set, code) {
  const { lo, hi } = set;
  let a = 0;
  let b = lo.length - 1;
  while (a <= b) {
    const m = (a + b) >> 1;
    if (code < lo[m]) b = m - 1;
    else if (code > hi[m]) a = m + 1;
    else return true;
  }
  return set.cats.some((x) => inCategory(x.cat, code) !== x.neg);
}
function takes(set, code) {
  switch (set.k) {
    case 'lit': return code === set.code;
    case 'dot': return code !== 10 && code !== 13;
    default: {
      // A repeat copies one set into many instructions, and every thread of one step reads the same code point: remember
      // the last answer, so each set is asked once per step.
      if (set.memo === code) return set.memoTakes;
      const r = set.k === 'cat' ? inCategory(set.name, code) !== set.neg : inClass(set, code) !== set.neg;
      set.memo = code;
      set.memoTakes = r;
      return r;
    }
  }
}

function program(tree, n) {
  const op = new Uint8Array(n + 1);
  const x = new Int32Array(n + 1);
  const y = new Int32Array(n + 1);
  const lit = new Int32Array(n + 1).fill(-1); // a CHAR of one literal code point, compared without a call
  const sets = new Array(n + 1);
  let pc = 0;
  const emit = (o) => { op[pc] = o; return pc++; };
  function gen(node) {
    switch (node.t) {
      case 'one': {
        const at = emit(CHAR);
        sets[at] = node.set;
        if (node.set.k === 'lit') lit[at] = node.set.code;
        x[at] = at + 1;
        return;
      }
      case 'seq': for (const item of node.items) gen(item); return;
      case 'alt': {
        const jumps = [];
        node.items.forEach((item, k) => {
          if (k === node.items.length - 1) return void gen(item);
          const split = emit(SPLIT);
          x[split] = pc;
          gen(item);
          jumps.push(emit(JMP));
          y[split] = pc;
        });
        for (const j of jumps) x[j] = pc;
        return;
      }
      default: {
        for (let k = 0; k < node.min; k++) gen(node.e);
        if (node.max === null) {
          const split = emit(SPLIT);
          x[split] = pc;
          gen(node.e);
          x[emit(JMP)] = split;
          y[split] = pc;
          return;
        }
        const splits = [];
        for (let k = node.min; k < node.max; k++) {
          const split = emit(SPLIT);
          x[split] = pc;
          splits.push(split);
          gen(node.e);
        }
        for (const s of splits) y[s] = pc;
      }
    }
  }
  gen(tree);
  emit(MATCH);
  if (pc !== n + 1) throw new Error(`iregexp: the program has ${pc} instructions, not ${n + 1}`);
  // The buffers of run(), made once for the program and reused by every match. mark holds the step that last added each
  // instruction, so gen goes on from match to match and never repeats a value still in mark.
  return { op, x, y, lit, sets, length: pc, cur: new Int32Array(pc), next: new Int32Array(pc), mark: new Uint32Array(pc), stack: new Int32Array(2 * pc + 2), gen: 0 };
}

// Runs a program over the value's code points with every live thread at once, so a match costs at most
// (code points) x (instructions). start: the match begins at the first code point; end: it ends after the last.
function run(prog, start, end, value) {
  const { op, x, y, lit, sets, mark, stack } = prog;
  let { cur, next, gen } = prog;
  let matched = false;
  // A new step: a value of gen that no instruction holds in mark. At the end of the range, mark starts again from zero.
  const step = () => {
    if (++gen === 0xFFFFFFFF) { mark.fill(0); gen = 1; }
  };
  const done = (r) => { prog.gen = gen; return r; };
  // Adds the thread at `at`, and every thread it reaches without consuming, to list; returns the new count.
  function add(list, count, at) {
    let sp = 0;
    stack[sp++] = at;
    while (sp > 0) {
      const p = stack[--sp];
      if (mark[p] === gen) continue;
      mark[p] = gen;
      const o = op[p];
      if (o === SPLIT) { stack[sp++] = y[p]; stack[sp++] = x[p]; } else if (o === JMP) stack[sp++] = x[p];
      else {
        if (o === MATCH) matched = true;
        list[count++] = p;
      }
    }
    return count;
  }
  step();
  let nc = add(cur, 0, 0);
  let i = 0;
  const len = value.length;
  for (;;) {
    if (matched && (!end || i >= len)) return done(true);
    if (i >= len) return done(false);
    const code = value.codePointAt(i);
    i += code > 0xFFFF ? 2 : 1;
    step();
    matched = false;
    let nn = 0;
    for (let k = 0; k < nc; k++) {
      const p = cur[k];
      if (op[p] === CHAR && (lit[p] >= 0 ? lit[p] === code : takes(sets[p], code))) nn = add(next, nn, x[p]);
    }
    // Unanchored at the start, so a match may also begin here.
    if (!start) nn = add(next, nn, 0);
    [cur, next] = [next, cur];
    nc = nn;
    if (nc === 0) return done(false);
  }
}

// Splits off the anchors and parses the rest: { tree, start, end }, or { why, large } when the pattern is refused.
function treeOf(pattern, limit) {
  let chars = Array.from(pattern);
  const start = chars[0] === '^';
  if (start) chars = chars.slice(1);
  const end = chars.length > 0 && chars.at(-1) === '$';
  if (end) chars = chars.slice(0, -1);
  try { return { tree: parse(chars, start ? 1 : 0, limit), start, end }; } catch (e) { return { large: e.large === true, why: e.message }; }
}

// Parses and compiles a pattern, or returns the reason it is refused. limit: the most instructions it may have.
function compile(pattern, limit = MAX_PROGRAM) {
  if (typeof pattern !== 'string') return { why: 'a pattern is a string' };
  const parsed = treeOf(pattern, limit);
  if (!parsed.tree) return parsed;
  const { tree, start, end } = parsed;
  const n = instructions(tree);
  if (!(n <= limit)) return { large: true, tree, start, end, why: `it compiles to more than ${limit} instructions; ${tooLarge(limit)}` };
  const prog = program(tree, size(tree));
  // cost: the steps of one code point, for the match budget.
  return { tree, start, end, matcher: { test: (value) => run(prog, start, end, String(value)), cost: n + work(tree) } };
}

// Whether a string has more than max code points. The length in UTF-16 units settles most strings without a count.
function longer(s, max) {
  if (s.length <= max) return false;
  if (s.length > 2 * max) return true;
  let n = 0;
  for (const _ of s) if (++n > max) return true;
  return false;
}

// Accepted patterns only: a refusal is never kept, so refused patterns cannot fill the memory, and a refusal costs at most
// the parse of MAX_PATTERN code points.
const cache = new Map();
const MAX_CACHE = 1000;
function cached(key, make) {
  if (cache.has(key)) return cache.get(key);
  const v = make();
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, v);
  return v;
}

// Create-time check: fails with invalid_schema when the pattern is outside the subset, longer than MAX_PATTERN code points
// or over the size limit. Returns the matcher. The cache is keyed on strings only: a template key would read ["a"] or 8 as
// "a" or "8", so a non-string is refused here, before any lookup. The length is checked before the cache key is made.
export function checkPattern(pattern, path = '$') {
  if (typeof pattern !== 'string') fail('invalid_schema', `${path}.pattern is not an I-Regexp: a pattern is a string, not ${Array.isArray(pattern) ? 'a list' : typeof pattern}`, HINT);
  if (longer(pattern, MAX_PATTERN)) fail('invalid_schema', `${path}.pattern is too large: it has more than ${MAX_PATTERN.toLocaleString('en-US')} characters (code points); the limit is ${MAX_PATTERN.toLocaleString('en-US')} characters`, 'write a shorter pattern');
  const key = `i\0${pattern}`;
  if (cache.has(key)) return cache.get(key);
  const r = compile(pattern);
  if (r.large) fail('invalid_schema', `${path}.pattern is too large: ${r.why}`, 'use smaller repeat counts or classes, or fewer of them');
  if (!r.matcher) fail('invalid_schema', `${path}.pattern is not an I-Regexp: ${r.why}`, HINT);
  return cached(key, () => r.matcher);
}

// The most matching work that one request may ask for, in steps: the sum, over every string matched against a pattern
// in every block of the request, of (its code points + 1) x (the cost of the pattern). A request is one HTTP request or
// MCP tool call on a server, every op of a batch included, and one write on the client. A step is one instruction for one
// code point (about 5 ns on the reference machine; see the README of server-node), so the budget bounds the matching of a
// request whatever the length or the number of its strings and blocks. Each match is charged before it runs, so client
// and server refuse the same posts.
export const MATCH_BUDGET = 20000000;
export const BUDGET_MESSAGE = `matching its patterns needs more than the match budget of ${MATCH_BUDGET.toLocaleString('en-US')} steps (code points times pattern size, summed over the request)`;
export const matchBudget = () => ({ left: MATCH_BUDGET });

// Charges one match of value to budget. Returns false, and spends the budget, when the match does not fit, and from then
// on for every later match. A matcher with no cost (a stored pattern outside the subset, a RegExp) is not charged. The
// lower bound of the code points (half the UTF-16 length) refuses a long string before it is counted.
export function chargeMatch(budget, matcher, value) {
  const c = matcher.cost;
  if (c === undefined) return true;
  if (budget.left < 0 || (Math.ceil(value.length / 2) + 1) * c > budget.left) {
    budget.left = -1;
    return false;
  }
  let n = 0;
  for (let i = 0; i < value.length; i++) {
    const u = value.charCodeAt(i);
    if (u >= 0xD800 && u <= 0xDBFF && i + 1 < value.length) {
      const v = value.charCodeAt(i + 1);
      if (v >= 0xDC00 && v <= 0xDFFF) i++;
    }
    n++;
  }
  if ((n + 1) * c > budget.left) {
    budget.left = -1;
    return false;
  }
  budget.left -= (n + 1) * c;
  return true;
}

// The matcher of a stored pattern, { test(value), cost? }. A schema stored before the size limit keeps a linear matcher up
// to MAX_STORED_PROGRAM instructions, with no cost; above that, a pattern of the subset keeps its meaning through the
// engine, which runs its RFC 9485 form (ecmaOf) with the u flag, again with no cost. Its counts are read
// again without a limit for that; if the engine refuses one of them, the pattern falls back as below. A schema stored
// before the subset whose pattern is outside it keeps the meaning it had then, an ECMA-262 pattern without the u flag, so
// its writes go on as before; a new schema cannot have such a pattern. A stored non-string (the old check let new RegExp()
// coerce it) is compiled as before and never cached.
export function patternMatcher(pattern) {
  if (typeof pattern !== 'string') return new RegExp(pattern);
  return cached(`m\0${pattern}`, () => {
    // A pattern that checkPattern accepts today is charged to the match budget. One it would refuse (over MAX_PROGRAM,
    // longer than MAX_PATTERN, or outside the subset) is the local store's own data from before these limits: it keeps
    // its B1 meaning and B1 cost, with no charge (its matcher has no cost).
    if (!longer(pattern, MAX_PATTERN)) {
      const now = compile(pattern);
      if (now.matcher) return now.matcher;
    }
    const r = compile(pattern, MAX_STORED_PROGRAM);
    if (r.matcher) return { test: r.matcher.test };
    if (r.large) {
      const t = r.tree ? r : treeOf(pattern, Number.MAX_SAFE_INTEGER);
      if (t.tree) {
        try { return new RegExp(ecmaOf(t.tree, t.start, t.end), 'u'); } catch { /* the engine refuses a count; fall back */ }
      }
    }
    return new RegExp(pattern);
  });
}

// The ECMA-262 source of RFC 9485 section 5.3 for a pattern of the subset, to compile with the u flag: `^(?:P)$` with the
// anchors the pattern has, `.` as [^\n\r] and every literal as \u{...}. For tests and comparisons with other engines only.
export function ecmaSource(pattern) {
  const r = compile(pattern);
  if (!r.tree) throw new Error(`not a pattern of the subset: ${r.why}`);
  return ecmaOf(r.tree, r.start, r.end);
}
function ecmaOf(tree, start, end) {
  const u = (code) => `\\u{${code.toString(16)}}`;
  const cat = (name, neg) => `\\${neg ? 'P' : 'p'}{${name}}`;
  const set = (s) => {
    if (s.k === 'lit') return u(s.code);
    if (s.k === 'dot') return '[^\\n\\r]';
    if (s.k === 'cat') return cat(s.name, s.neg);
    return `[${s.neg ? '^' : ''}${s.items.map((x) => (x.cat ? cat(x.cat, x.neg) : x.lo === x.hi ? u(x.lo) : `${u(x.lo)}-${u(x.hi)}`)).join('')}]`;
  };
  const src = (n) => {
    if (n.t === 'one') return set(n.set);
    if (n.t === 'seq') return n.items.map((m) => (m.t === 'alt' ? `(?:${src(m)})` : src(m))).join('');
    if (n.t === 'alt') return n.items.map(src).join('|');
    return `(?:${src(n.e)}){${n.min},${n.max === null ? '' : n.max}}`;
  };
  return `${start ? '^' : ''}(?:${src(tree)})${end ? '$' : ''}`;
}
