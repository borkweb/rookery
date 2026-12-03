// test_fixtures_smoke.mjs — SMOKE ONLY. Replays the B1 golden fixtures against server-node with a small Node
// replayer, to catch a regression while the code changes. It is not acceptance evidence: it checks no JSON Schema and
// reads fixture regexes as JavaScript regexes. The acceptance gate is the Python conformance suite
// (server-node/ci/conformance.sh).
//
// Like the suite with --without-capability shared-tasks, it expects the 8 baseline capabilities wherever a fixture
// compares /capabilities: server-node does not serve shared tasks yet (README, "Status").
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { CAPABILITIES } from './lib/api/meta.mjs';
import { productionConfig, ROOT, scratchDir, start, testModeConfig } from './testkit.mjs';

export const B1_FIXTURES = ['meta', 'upgrade-required', 'deprecation-warning', 'range-rules', 'control-token-scope', 'test-hold', 'test-mode-fence', 'post', 'idempotent-replay', 'events-page', 'cursor-expired', 'cursor-pruned'];

const unescape = (s) => s.replace(/~1/g, '/').replace(/~0/g, '~');
const segments = (p) => (p === '' ? [] : p.slice(1).split('/').map(unescape));

// Every concrete pointer in `value` that `pattern` (with * segments) names.
function expand(value, segs, prefix = []) {
  if (!segs.length) return [prefix];
  const [h, ...rest] = segs;
  if (value === null || typeof value !== 'object') return [];
  if (h === '*') return Object.keys(value).flatMap((k) => expand(value[k], rest, [...prefix, k]));
  return h in value ? expand(value[h], rest, [...prefix, h]) : [];
}
const at = (value, segs) => segs.reduce((v, k) => (v === undefined || v === null ? undefined : v[k]), value);
const key = (segs) => JSON.stringify(segs);

// Replaces every recorded literal with its live value, inside longer strings too, longest literal first.
function substitute(value, subs) {
  if (typeof value === 'string') {
    let s = value;
    for (const [from, to] of subs) s = s.split(from).join(to);
    return s;
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, subs));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [substitute(k, subs), substitute(v, subs)]));
  return value;
}
const addSub = (subs, from, to) => {
  if (from === to || typeof from !== 'string' || typeof to !== 'string') return;
  subs.push([from, to]);
  subs.sort((a, b) => b[0].length - a[0].length);
};

// Compares live with recorded, skipping pointers in `skip` (variable and match pointers, which are checked apart).
function compare(live, rec, skip, path, errors) {
  if (skip.has(key(path))) return;
  if (rec === null || typeof rec !== 'object') {
    if (live !== rec) errors.push(`${'/' + path.join('/')}: ${JSON.stringify(live)} != ${JSON.stringify(rec)}`);
    return;
  }
  if (Array.isArray(rec) !== Array.isArray(live) || live === null || typeof live !== 'object') {
    errors.push(`${'/' + path.join('/')}: ${JSON.stringify(live)} != ${JSON.stringify(rec)}`);
    return;
  }
  const keys = new Set([...Object.keys(rec), ...Object.keys(live)]);
  if (Array.isArray(rec) && rec.length !== live.length) errors.push(`${'/' + path.join('/')}: length ${live.length} != ${rec.length}`);
  for (const k of keys) {
    if (!(k in live)) { if (!skip.has(key([...path, k]))) errors.push(`${'/' + [...path, k].join('/')}: missing`); continue; }
    if (!(k in rec)) { if (!skip.has(key([...path, k]))) errors.push(`${'/' + [...path, k].join('/')}: unexpected`); continue; }
    compare(live[k], rec[k], skip, [...path, k], errors);
  }
}

async function send(base, req) {
  const headers = { ...(req.headers ?? {}) };
  let body;
  if (typeof req.body === 'string') body = Buffer.from(req.body, 'utf8');
  else if (req.body !== undefined) {
    body = JSON.stringify(req.body);
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(base + req.path, { method: req.method, headers, body });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: res.status, headers: res.headers, body: json };
}

function checkHeaders(live, resp, step, errors) {
  for (const [h, v] of Object.entries(resp.headers ?? {})) if (live.headers.get(h) !== v) errors.push(`header ${h}: ${live.headers.get(h)} != ${v}`);
  for (const h of resp.absentHeaders ?? []) if (live.headers.get(h) !== null) errors.push(`header ${h} present: ${live.headers.get(h)}`);
  for (const [h, re] of Object.entries(step.matchHeaders ?? {})) {
    const v = live.headers.get(h);
    if (v === null || !new RegExp(re).test(v)) errors.push(`header ${h}: ${v} !~ ${re}`);
  }
}

export async function replay(fixture, base) {
  const subs = [];
  const lives = [];
  const captured = {};
  for (const [i, raw] of fixture.steps.entries()) {
    const step = substitute(raw, subs);
    const resp = step.response;
    const where = `${fixture.id} step ${i} (${raw.name})`;
    const errors = [];
    if (step.parallel) {
      const all = await Promise.all(Array.from({ length: step.parallel }, () => send(base, step.request)));
      for (const live of all) checkHeaders(live, resp, step, errors);
      for (const o of step.outcomes) {
        const n = all.filter((l) => l.status === o.status && (o.reason === undefined || l.body?.reason === o.reason) && (o.replayed === undefined || (l.body?.replayed === true) === o.replayed)).length;
        if (n !== o.count) errors.push(`outcome ${JSON.stringify(o)}: ${n} responses`);
      }
      for (const p of step.equalAcross ?? []) if (new Set(all.map((l) => JSON.stringify(at(l.body, segments(p))))).size !== 1) errors.push(`equalAcross ${p} differs`);
      lives.push(all[0]);
      assert.deepEqual(errors, [], where);
      continue;
    }
    const live = await send(base, step.request);
    lives.push(live);
    if (live.status !== resp.status) errors.push(`status ${live.status} != ${resp.status}: ${JSON.stringify(live.body)}`);
    checkHeaders(live, resp, step, errors);
    if (step.sameAs) {
      const other = lives[step.sameAs.step];
      if (other.status !== live.status) errors.push(`sameAs status ${live.status} != ${other.status}`);
      for (const p of step.sameAs.pointers ?? []) assert.deepEqual(at(live.body, segments(p)), at(other.body, segments(p)), `${where} sameAs ${p}`);
      for (const h of step.sameAs.headers ?? []) if (live.headers.get(h) !== other.headers.get(h)) errors.push(`sameAs header ${h}`);
    }
    // Captures first: they apply to the rest of this response too.
    for (const [name, p] of Object.entries(step.capture ?? {})) {
      const segs = segments(p);
      const rec = at(resp.body, segs);
      const val = at(live.body, segs);
      if (val === undefined) errors.push(`capture ${name} ${p} missing`);
      captured[name] = val;
      addSub(subs, rec, val);
    }
    for (const [name, h] of Object.entries(step.captureHeaders ?? {})) addSub(subs, resp.headers?.[h], live.headers.get(h));
    const recorded = substitute(resp.body, subs);
    if (step.sameAs) { assert.deepEqual(errors, [], where); continue; }
    const skip = new Set();
    for (const p of step.variable ?? []) {
      for (const segs of expand(recorded, segments(p))) skip.add(key(segs));
      const found = expand(live.body, segments(p));
      if (!found.length) errors.push(`variable ${p} missing`);
      for (const segs of found) skip.add(key(segs));
    }
    for (const [p, re] of Object.entries(step.match ?? {})) {
      const found = expand(live.body, segments(p));
      if (!found.length) errors.push(`match ${p} missing`);
      for (const segs of found) {
        skip.add(key(segs));
        const v = at(live.body, segs);
        if (typeof v !== 'string' || !new RegExp(re).test(v)) errors.push(`match ${p}: ${JSON.stringify(v)} !~ ${re}`);
      }
    }
    let rec = recorded;
    if (rec && typeof rec === 'object' && Array.isArray(rec.capabilities) && rec.capabilities.includes('shared-tasks')) rec = { ...rec, capabilities: rec.capabilities.filter((c) => c !== 'shared-tasks') };
    if (resp.body !== undefined) compare(live.body, rec, skip, [], errors);
    assert.deepEqual(errors, [], where);
  }
  return captured;
}

const load = (id) => JSON.parse(readFileSync(join(ROOT, 'spec', 'fixtures', `${id}.json`), 'utf8'));

describe('SMOKE: the B1 golden fixtures replay against server-node (not acceptance evidence)', () => {
  let t;
  let p;
  const dirs = [];
  before(async () => {
    const a = scratchDir();
    const b = scratchDir();
    dirs.push(a, b);
    t = await start(testModeConfig(a.dir));
    p = await start(productionConfig(b.dir));
  });
  after(async () => {
    await t.close();
    await p.close();
    for (const d of dirs) d.cleanup();
  });

  test('the 8 baseline capabilities are the fixture list without shared-tasks', () => {
    assert.deepEqual(CAPABILITIES, load('meta').steps.find((x) => x.response.body?.capabilities).response.body.capabilities.filter((c) => c !== 'shared-tasks'));
  });

  for (const id of B1_FIXTURES) {
    test(`fixture ${id}`, async () => {
      const f = load(id);
      await replay(f, f.start === 'production' ? p.url : t.url);
    });
  }
});
