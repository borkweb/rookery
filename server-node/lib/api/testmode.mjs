// testmode.mjs — the six test-mode paths (R-TEST-3 to R-TEST-12). The HTTP layer registers them only on a server
// started in test mode; on any other server a /test/ path is an unknown path (R-TEST-2).
import { iso } from '../clock.mjs';
import { checkBoardSpec, checkLimits, checkProofPolicy, hashToken, LIMIT_BOUNDS, PERSON_RE, SERVER_RE } from '../config.mjs';
import { usage } from '../errors.mjs';
import { cursorOf } from '../model.mjs';
import { checkRange, parseTimestamp } from '../version.mjs';

export const MAX_HOLD_MS = 10000;
const MIN_TOKEN_CHARS = 16;
const RESET_LIMITS = ['maxCheckoutLeaseMs', 'maxWaitMs', 'eventRetentionMs', 'mcpSessionIdleMs'];

const clockState = (ctx) => ({ status: 200, body: { now: iso(ctx.clock.now()), frozen: ctx.clock.frozen } });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkClockValue(v) {
  if (v === null) return null;
  const ms = parseTimestamp(v);
  if (ms === null) usage('the clock takes an RFC 3339 UTC time or null', 'send a time like 2030-01-01T00:00:00.000Z');
  return ms;
}

// Every check runs before the reset deletes anything, so a refused reset keeps the old data and range (R-TEST-4).
function checkReset(ctx, b) {
  const cfg = ctx.app.config;
  if (!Array.isArray(b.persons) || b.persons.length < 1) usage('persons must be a list of at least one person', 'send persons: [{person, token}]');
  const persons = [];
  const names = new Set();
  const tokens = new Set();
  for (const p of b.persons) {
    if (!isObject(p) || typeof p.person !== 'string' || !PERSON_RE.test(p.person)) usage(`invalid person ${JSON.stringify(p?.person)}`, 'a person matches ^[a-z][a-z0-9._-]{0,63}$');
    if (typeof p.token !== 'string' || [...p.token].length < MIN_TOKEN_CHARS) usage(`the token of ${p.person} must be a string of at least ${MIN_TOKEN_CHARS} characters`);
    if (p.displayName !== undefined && typeof p.displayName !== 'string') usage(`the displayName of ${p.person} must be a string`);
    if (names.has(p.person)) usage(`person ${p.person} is listed twice`);
    const hash = hashToken(p.token);
    if (tokens.has(hash) || hash === cfg.controlToken?.sha256) usage(`the token of ${p.person} is not unique`);
    names.add(p.person);
    tokens.add(hash);
    persons.push({ person: p.person, hash, displayName: p.displayName ?? null });
  }
  if (!Array.isArray(b.boards)) usage('boards must be a list', 'send boards: [{name, team, grants}]');
  const boards = [];
  const boardNames = new Set();
  for (const board of b.boards) {
    const e = checkBoardSpec(board);
    if (e) usage(e);
    if (boardNames.has(board.name)) usage(`board ${board.name} is listed twice`);
    boardNames.add(board.name);
    boards.push({ name: board.name, title: board.title ?? board.name, team: board.team, description: board.description ?? null, grants: board.grants });
  }
  if (b.serverName !== undefined && (typeof b.serverName !== 'string' || !SERVER_RE.test(b.serverName))) usage('serverName breaks ^[a-z0-9][a-z0-9._-]{0,63}$');
  if (b.proofPolicy !== undefined) {
    const e = checkProofPolicy(b.proofPolicy);
    if (e) usage(e);
  }
  const limits = {};
  for (const k of RESET_LIMITS) if (b[k] !== undefined) limits[k] = b[k];
  const le = checkLimits(limits);
  if (le) usage(le, `the bounds are those of meta: ${RESET_LIMITS.map((k) => `${k} ${LIMIT_BOUNDS[k][0]}+`).join(', ')}`);
  const range = b.contract === undefined ? cfg.range : checkRange(b.contract);
  if (typeof range === 'string') usage(`the contract range breaks R-VER-14: ${range}`, 'fix the range');
  const clock = b.clock === undefined ? null : checkClockValue(b.clock);
  return {
    persons,
    boards,
    serverName: b.serverName ?? cfg.serverName,
    proofPolicy: b.proofPolicy ? { origins: [...b.proofPolicy.origins] } : cfg.proofPolicy,
    limits: { ...cfg.limits, ...limits },
    range,
    clock,
  };
}

const testOp = (op) => ({ actor: false, test: true, ...op });

export const routes = [
  testOp({
    name: 'testReset',
    method: 'POST',
    path: /^\/test\/reset$/,
    body: 'json',
    write: true,
    args: (ctx, { body }) => checkReset(ctx, body),
    // R-TEST-4: delete all data, then seed. The reset records no event; it uses one position of its own, so its
    // cursor is fresh, equals the head, and has no event before it.
    run(ctx, r) {
      const s = ctx.store;
      s.clearAll();
      ctx.app.sessions?.clear();
      for (const p of r.persons) {
        s.run('INSERT INTO persons (person, display_name) VALUES (?, ?)', p.person, p.displayName);
        s.run('INSERT INTO tokens (hash, person) VALUES (?, ?)', p.hash, p.person);
      }
      for (const b of r.boards) {
        s.run('INSERT INTO boards (name, title, team, description) VALUES (?, ?, ?, ?)', b.name, b.title, b.team, b.description);
        for (const [who, perms] of Object.entries(b.grants)) for (const perm of new Set(perms)) s.run('INSERT INTO grants (board, person, perm) VALUES (?, ?, ?)', b.name, who, perm);
      }
      const pos = s.head() + 1;
      s.setMeta('head', pos);
      s.setMeta('base', pos);
      s.setMeta('watermark', pos);
      const st = ctx.state;
      st.serverName = r.serverName;
      st.range = r.range;
      st.limits = r.limits;
      st.proofPolicy = r.proofPolicy;
      if (r.clock === null) ctx.clock.unfreeze();
      else ctx.clock.freeze(r.clock);
      return { status: 200, body: { reset: true, cursor: cursorOf(pos) } };
    },
  }),
  testOp({
    name: 'testClockGet',
    method: 'GET',
    path: /^\/test\/clock$/,
    run: clockState,
  }),
  testOp({
    name: 'testClockSet',
    method: 'PUT',
    path: /^\/test\/clock$/,
    body: 'json',
    args(ctx, { body }) {
      if (!('now' in body)) usage('the body needs now: a time, or null to unfreeze');
      return { now: checkClockValue(body.now) };
    },
    run(ctx, a) {
      if (a.now === null) ctx.clock.unfreeze();
      else ctx.clock.freeze(a.now);
      return clockState(ctx);
    },
  }),
  testOp({
    name: 'testClockAdvance',
    method: 'POST',
    path: /^\/test\/clock\/advance$/,
    body: 'json',
    args(ctx, { body }) {
      if (!Number.isSafeInteger(body.ms) || body.ms < 0) usage('ms must be an integer of at least 0');
      return { ms: body.ms };
    },
    run(ctx, a) {
      ctx.clock.advance(a.ms);
      return clockState(ctx);
    },
  }),
  // R-TEST-9: the write probe. It runs through the same pipeline as a post and holds no transaction while it waits.
  testOp({
    name: 'testHold',
    method: 'POST',
    path: /^\/test\/hold$/,
    body: 'json',
    args(ctx, { body }) {
      if (!Number.isSafeInteger(body.ms) || body.ms < 0) usage('ms must be an integer of at least 0');
      if (body.ms > MAX_HOLD_MS) usage(`ms is at most ${MAX_HOLD_MS}`, `hold for ${MAX_HOLD_MS} ms or less`);
      return { ms: body.ms };
    },
    async run(ctx, a) {
      await new Promise((resolve) => setTimeout(resolve, a.ms));
      return { status: 200, body: { held: a.ms } };
    },
  }),
  // R-TEST-12: delete the longest prefix of events older than the retention, and keep the watermark (R-EVT-13).
  testOp({
    name: 'testPrune',
    method: 'POST',
    path: /^\/test\/prune$/,
    body: 'json?',
    write: true,
    run(ctx) {
      const s = ctx.store;
      const cutoff = ctx.now - ctx.state.limits.eventRetentionMs;
      const young = s.get('SELECT MIN(pos) AS pos FROM events WHERE created_at >= ?', cutoff)?.pos;
      const last = young === null || young === undefined ? s.get('SELECT MAX(pos) AS pos FROM events')?.pos : Number(young) - 1;
      if (last === null || last === undefined) return { status: 200, body: { pruned: 0 } };
      const gone = s.get('SELECT COUNT(*) AS n, MAX(pos) AS top FROM events WHERE pos <= ?', last);
      const n = Number(gone.n);
      s.run('DELETE FROM events WHERE pos <= ?', last);
      if (n > 0) s.setMeta('watermark', Math.max(Number(s.meta('watermark', '0')), Number(gone.top)));
      return { status: 200, body: { pruned: n } };
    },
  }),
];
