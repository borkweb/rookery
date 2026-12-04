// schemas.mjs — the JSON Schema subset of R-SCHEMA-1, the built-in schemas of R-SCHEMA-4, and block data checks.
//
// A pattern is checked and matched by client/lib/iregexp.mjs, the one I-Regexp implementation that client and server
// share (R-SCHEMA-7): the same patterns are refused on both, and matching runs in linear time, with no backtracking.
import { BUDGET_MESSAGE, chargeMatch, checkPattern, matchBudget } from '../../client/lib/iregexp.mjs';
import { fail } from './errors.mjs';

const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'const', 'items', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'pattern']);
// How deeply a definition or block data may nest. The checks below recurse, and so does JSON.stringify, so a deeper
// value would end in a stack overflow instead of an answer. 100 is the nesting cap of an I-Regexp too.
export const MAX_DEPTH = 100;

const own = (o, k) => Object.hasOwn(o, k);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
// integer: a number whose value is an integer, so 1.0 and 1e2 are integers (R-SCHEMA-1).
const isType = (v, t) => (t === 'integer' ? Number.isInteger(v) : typeOf(v) === t);
const codePoints = (s) => { let n = 0; for (const _ of s) n++; return n; };

export function depthOf(v) {
  let max = 0;
  const stack = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x === null || typeof x !== 'object') continue;
    if (d > max) max = d;
    if (max > MAX_DEPTH) return max;
    for (const k of Object.keys(x)) stack.push([x[k], d + 1]);
  }
  return max;
}

// JSON equality: objects compare by their members whatever the order, numbers by value.
export function sameJson(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => own(b, k) && sameJson(a[k], b[k]));
}

// Create-time check (R-SCHEMA-1, R-SCHEMA-7). Each matcher is kept, so a check never compiles a pattern twice.
export function checkDefinition(def, path = '$', depth = 1) {
  if (!isObject(def)) fail('invalid_schema', `${path}: a schema is a JSON object`, 'send the definition as an object');
  if (depth > MAX_DEPTH) fail('invalid_schema', `${path}: the definition nests deeper than ${MAX_DEPTH} levels`, `nest at most ${MAX_DEPTH} levels`);
  for (const [k, v] of Object.entries(def)) {
    if (!KEYWORDS.has(k)) fail('invalid_schema', `${path}: keyword ${JSON.stringify(k)} is not supported`, `use only ${[...KEYWORDS].join(', ')}`);
    if (k === 'type') {
      const list = Array.isArray(v) ? v : [v];
      if (!list.length || !list.every((t) => TYPES.has(t))) fail('invalid_schema', `${path}.type must be one of ${[...TYPES].join(', ')}, or a list of them`);
    } else if (k === 'properties') {
      if (!isObject(v)) fail('invalid_schema', `${path}.properties must be an object`);
      for (const [p, sub] of Object.entries(v)) checkDefinition(sub, `${path}.properties.${p}`, depth + 1);
    } else if (k === 'items') checkDefinition(v, `${path}.items`, depth + 1);
    else if (k === 'required') { if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) fail('invalid_schema', `${path}.required must be a list of names`); }
    else if (k === 'additionalProperties') { if (typeof v !== 'boolean') fail('invalid_schema', `${path}.additionalProperties must be true or false`); }
    else if (k === 'enum') { if (!Array.isArray(v)) fail('invalid_schema', `${path}.enum must be a list`); }
    else if (k === 'pattern') {
      if (typeof v !== 'string') fail('invalid_schema', `${path}.pattern must be a string`);
      matcherOf(v, path);
    } else if (k !== 'const' && typeof v !== 'number') fail('invalid_schema', `${path}.${k} must be a number`);
  }
}

// The matcher of a pattern. The client module throws its own error type; the server answers with its own code.
const matchers = new Map();
function matcherOf(pattern, path = '$') {
  let m = matchers.get(pattern);
  if (m) return m;
  try {
    m = checkPattern(pattern, path);
  } catch (e) {
    if (e?.code === 'invalid_schema') fail('invalid_schema', e.message, e.hint ?? null);
    throw e;
  }
  if (matchers.size >= 1000) matchers.delete(matchers.keys().next().value);
  matchers.set(pattern, m);
  return m;
}

// Returns a list of error strings, empty when the data is valid. Every pattern match is charged to budget, the match
// budget of the whole request (iregexp.mjs): the caller makes one for each request or write and passes it to every
// validate() of that request, so every block of a message, and every message of a batch, share it. With no budget, the
// call gets a new one. Once the budget is spent, the data is refused with a message that names it, and no further
// pattern runs.
export function validate(def, data, path = '$', budget = matchBudget()) {
  const errs = check(def, data, path, budget);
  return budget.left < 0 ? [`${path}: ${BUDGET_MESSAGE}`, ...errs] : errs;
}

// The callers report the first 3 errors, so the walk stops after 3, or once the budget is spent (the data is refused
// then anyway): a long list of bad items builds no long list of messages.
const REPORTED = 3;
const enough = (errs, budget) => errs.length >= REPORTED || budget.left < 0;

function check(def, data, path, budget) {
  const errs = [];
  if (own(def, 'type')) {
    const list = Array.isArray(def.type) ? def.type : [def.type];
    if (!list.some((t) => isType(data, t))) return [`${path}: expected ${list.join(' or ')}, got ${typeOf(data)}`];
  }
  if (own(def, 'enum') && !def.enum.some((e) => sameJson(e, data))) errs.push(`${path}: not one of ${JSON.stringify(def.enum)}`);
  if (own(def, 'const') && !sameJson(def.const, data)) errs.push(`${path}: must equal ${JSON.stringify(def.const)}`);
  if (typeof data === 'string') {
    // Lengths count code points (R-SCHEMA-1).
    if (own(def, 'minLength') && codePoints(data) < def.minLength) errs.push(`${path}: shorter than ${def.minLength}`);
    if (own(def, 'maxLength') && codePoints(data) > def.maxLength) errs.push(`${path}: longer than ${def.maxLength}`);
    if (own(def, 'pattern')) {
      const m = matcherOf(def.pattern);
      if (chargeMatch(budget, m, data) && !m.test(data)) errs.push(`${path}: does not match ${def.pattern}`);
    }
  }
  if (typeof data === 'number') {
    if (own(def, 'minimum') && data < def.minimum) errs.push(`${path}: below ${def.minimum}`);
    if (own(def, 'maximum') && data > def.maximum) errs.push(`${path}: above ${def.maximum}`);
  }
  if (Array.isArray(data)) {
    if (own(def, 'minItems') && data.length < def.minItems) errs.push(`${path}: fewer than ${def.minItems} items`);
    if (own(def, 'maxItems') && data.length > def.maxItems) errs.push(`${path}: more than ${def.maxItems} items`);
    if (own(def, 'items')) for (let i = 0; i < data.length && !enough(errs, budget); i++) errs.push(...check(def.items, data[i], `${path}[${i}]`, budget));
  }
  if (isObject(data)) {
    const props = own(def, 'properties') ? def.properties : {};
    for (const r of own(def, 'required') ? def.required : []) if (!own(data, r)) errs.push(`${path}: missing ${r}`);
    for (const [p, sub] of Object.entries(props)) if (own(data, p) && !enough(errs, budget)) errs.push(...check(sub, data[p], `${path}.${p}`, budget));
    if (def.additionalProperties === false) for (const k of Object.keys(data)) if (!own(props, k)) errs.push(`${path}: unexpected ${k}`);
  }
  return errs;
}

// Keys sorted at every level, for the comparison of R-SCHEMA-2.
export function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (isObject(v)) {
    const out = {};
    for (const k of Object.keys(v).sort()) Object.defineProperty(out, k, { value: sortKeys(v[k]), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return v;
}

// ---- built-in schemas (R-SCHEMA-4) --------------------------------------------------------------------------
// The local built-ins, in the subset. proof-item.schema.json and handoff-block.schema.json state the same data with
// $ref and annotations, which the subset does not have and a schema response may not carry (user-schema.schema.json);
// see "Spec questions" in the README.

const PROOF_ITEM = {
  type: 'object',
  required: ['kind', 'summary'],
  properties: {
    kind: { enum: ['command', 'file', 'url', 'note'] }, summary: { type: 'string', minLength: 1, maxLength: 500 },
    command: { type: 'string' }, exitCode: { type: 'integer' }, output: { type: 'string', maxLength: 4000 }, outputFile: { type: 'object' },
    file: { type: 'object', required: ['id', 'name', 'type', 'size', 'sha256'] }, url: { type: 'string' }, verified: { type: 'boolean' },
  },
  additionalProperties: false,
};

export const BUILTIN = Object.freeze({
  'waystone-proof@1': { name: 'waystone-proof', version: 1, description: 'One proof item: a command, file, url or note.', definition: PROOF_ITEM },
  'waystone-handoff@1': {
    name: 'waystone-handoff', version: 1, description: 'A handoff card.',
    definition: {
      type: 'object',
      required: ['asked', 'did', 'status'],
      properties: {
        asked: { type: 'string', minLength: 1, maxLength: 2000 }, did: { type: 'string', minLength: 1, maxLength: 4000 },
        status: { enum: ['done', 'in-progress', 'blocked', 'needs-decision', 'failed'] },
        proof: { type: 'array', maxItems: 20, items: PROOF_ITEM },
        ask: { type: 'object', required: ['question'], properties: { kind: { enum: ['decision', 'review', 'unblock', 'info'] }, question: { type: 'string', minLength: 1 }, options: { type: 'array', items: { type: 'object', required: ['label'], properties: { label: { type: 'string', minLength: 1 }, description: { type: 'string' } }, additionalProperties: false } }, recommendation: { type: 'string' } }, additionalProperties: false },
        next: { type: 'string', maxLength: 2000 }, repo: { type: 'string' }, repoPath: { type: 'string' }, branch: { type: 'string' }, run: { type: 'string' }, task: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
});
