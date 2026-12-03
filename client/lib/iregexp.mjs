// iregexp.mjs — a schema `pattern` is an I-Regexp (RFC 9485) with an optional leading `^` and an optional trailing `$`
// (contract R-SCHEMA-7, DEFAULT D-69). The parser follows the RFC's ABNF and writes the ECMA-262 form of RFC 9485 section 5.3:
// the `u` flag, so every construct works on code points; `.` outside a class as `[^\n\r]`; and the pattern wrapped as
// `^(?:P)$`, so the anchors apply to the whole pattern, not to one branch. Inside the pattern, `^` and `$` are plain
// characters, as the ABNF says. Anything else (backreferences, lookaround, lazy quantifiers, flags, \d, \w, \s, \b and more)
// fails with invalid_schema.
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
const show = (c) => (c === undefined ? 'the end' : /^[\x21-\x7E]$/.test(c) ? JSON.stringify(c) : `U+${cp(c).toString(16).toUpperCase().padStart(4, '0')}`);

// Returns the ECMA-262 source of an I-Regexp body, or throws an Error whose message says what is outside the subset.
// offset: the code points before the body (1 after a leading ^), so a position counts from the start of the pattern.
function toEcma(chars, offset) {
  let i = 0;
  let depth = 0; // open groups; the parser recurses once for each, so a cap keeps it off the end of the stack
  const bad = (why) => { throw new Error(`${why} at position ${offset + i + 1}`); };
  const peek = (k = 0) => chars[i + k];

  function regexp() {
    const branches = [branch()];
    while (peek() === '|') { i++; branches.push(branch()); }
    return branches.join('|');
  }
  function branch() {
    let out = '';
    while (i < chars.length && peek() !== '|' && peek() !== ')') out += piece();
    return out;
  }
  function piece() {
    const a = atom();
    return a + (quantifier() ?? '');
  }
  function quantifier() {
    const c = peek();
    if (c === '*' || c === '+' || c === '?') { i++; return c; }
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
    if (hi && Number(hi) < Number(lo)) bad(`the quantifier {${lo},${hi}} is out of order`);
    return `{${lo}${comma ? `,${hi}` : ''}}`;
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
    return `\\${neg ? 'P' : 'p'}{${name}}`;
  }
  // A SingleCharEsc, at a backslash: returns the escaped character.
  function singleEscape() {
    const c = peek(1);
    if (c === undefined) bad('a pattern cannot end with \\');
    if (!SINGLE_ESC.has(c)) bad(`\\${c} is not in the I-Regexp subset`);
    i += 2;
    return c;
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
      return `(?:${inner})`;
    }
    if (c === '.') { i++; return '[^\\n\\r]'; }
    if (c === '[') return charClass();
    if (c === '\\') {
      if (peek(1) === 'p' || peek(1) === 'P') return category();
      const e = singleEscape();
      return e === '-' ? '-' : `\\${e}`; // \- outside a class is a SyntaxError under the u flag
    }
    if (c !== undefined && inRanges(c, NORMAL)) { i++; return c === '^' || c === '$' ? `\\${c}` : c; }
    if (c === '?' || c === '*' || c === '+' || c === '{') bad(`${show(c)} has nothing to repeat, or follows another quantifier (lazy and possessive quantifiers are not in the subset)`);
    return bad(`${show(c)} is not allowed here`);
  }
  // CCchar: a plain character or a SingleCharEsc. Returns { code, src } with src safe inside an ECMA-262 class.
  function ccChar() {
    const c = peek();
    if (c === '\\') {
      if (peek(1) === 'p' || peek(1) === 'P') bad('a category escape cannot end a range');
      const e = singleEscape();
      const code = e === 'n' ? 10 : e === 'r' ? 13 : e === 't' ? 9 : cp(e);
      return { code, src: `\\${e}` };
    }
    if (c === undefined || !inRanges(c, CCCHAR)) bad(`${show(c)} is not allowed in a character class`);
    i++;
    return { code: cp(c), src: c === '^' ? '\\^' : c };
  }
  function cce1() {
    if (peek() === '\\' && (peek(1) === 'p' || peek(1) === 'P')) return category();
    const lo = ccChar();
    if (peek() === '-' && peek(1) !== ']' && peek(1) !== undefined) {
      i++;
      const hi = ccChar();
      if (hi.code < lo.code) bad('a class range is out of order');
      return `${lo.src}-${hi.src}`;
    }
    return lo.src;
  }
  function charClass() {
    i++;
    let out = '[';
    if (peek() === '^') { i++; out += '^'; }
    if (peek() === '-') { i++; out += '\\-'; } else out += cce1();
    for (;;) {
      const c = peek();
      if (c === ']') { i++; return `${out}]`; }
      if (c === undefined) bad('a [ has no ]');
      if (c === '-') {
        if (peek(1) !== ']') bad('a - in a class is first, last or part of a range');
        i++;
        out += '\\-';
        continue;
      }
      out += cce1();
    }
  }

  const body = regexp();
  if (i < chars.length) bad(`${show(peek())} has no matching (`);
  return body;
}

// Parse and compile a pattern, or return the reason it is outside the subset.
function compile(pattern) {
  if (typeof pattern !== 'string') return { why: 'a pattern is a string' };
  let chars = Array.from(pattern);
  const start = chars[0] === '^';
  if (start) chars = chars.slice(1);
  const end = chars.length > 0 && chars.at(-1) === '$';
  if (end) chars = chars.slice(0, -1);
  let body;
  try { body = toEcma(chars, start ? 1 : 0); } catch (e) { return { why: e.message }; }
  try {
    return { rx: new RegExp(`${start ? '^' : ''}(?:${body})${end ? '$' : ''}`, 'u') };
  } catch (e) {
    return { why: `the engine refuses it: ${e.message}` };
  }
}

const cache = new Map();
const MAX_CACHE = 1000;
function cached(key, make) {
  if (cache.has(key)) return cache.get(key);
  const v = make();
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, v);
  return v;
}

// Create-time check: fails with invalid_schema when the pattern is outside the subset.
// The cache is keyed on strings only: a template key would read ["a"] or 8 as "a" or "8", so a non-string is refused here,
// before any lookup.
export function checkPattern(pattern, path = '$') {
  if (typeof pattern !== 'string') fail('invalid_schema', `${path}.pattern is not an I-Regexp: a pattern is a string, not ${Array.isArray(pattern) ? 'a list' : typeof pattern}`, HINT);
  const r = cached(`i\0${pattern}`, () => compile(pattern));
  if (!r.rx) fail('invalid_schema', `${path}.pattern is not an I-Regexp: ${r.why}`, HINT);
  return r.rx;
}

// The matcher of a stored pattern. A schema stored before the subset whose pattern is outside it keeps the meaning it had
// then, an ECMA-262 pattern without the u flag, so its writes go on as before; a new schema cannot have such a pattern.
// A stored non-string (the old check let new RegExp() coerce it) is compiled as before and never cached.
export function patternMatcher(pattern) {
  if (typeof pattern !== 'string') return new RegExp(pattern);
  return cached(`m\0${pattern}`, () => compile(pattern).rx ?? new RegExp(pattern));
}
