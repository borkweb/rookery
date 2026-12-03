// ops.mjs — run one operation through steps 5 to 10 of the error precedence (spec/rules/errors.md, R-PREC-1).
//
// The HTTP layer runs steps 1 to 4 (version, authentication, route, transport limits) once per request. Every
// operation then runs here, from a plain input, so that a batch op (R-BATCH-5, R-BATCH-8) and an MCP tool call
// (R-MCP-12) take the same path as the single endpoint:
//
//   5  board        the path board exists, else 404 board_not_found
//   6  permission   the person holds op.perm on it, else 403 forbidden (R-PERM-3)
//   7  arguments    the agent (R-AUTH-3), the body as I-JSON (R-MSG-14), the idempotency key (R-IDEM-1), op.args
//      (a write)    the lapsed claims of the board are recorded here, in their own transaction, before the
//                   idempotency lookup (R-LEASE-2)
//   8  idempotency  a recorded key returns the stored result (R-IDEM-2, R-IDEM-4)
//   9, 10           op.run: the target, then the operation's own checks and its writes
//
// A write runs steps 8 to 10 in one synchronous store transaction, so the key check and the write are one atomic step
// (R-IDEM-6) and an error leaves nothing behind (R-PREC-6, R-IDEM-5).
//
// An op is { name, board?, perm?, body?, actor?, idempotent?, write?, idem?, args, run, replay? }:
//   board       the name of the input param that holds the path board
//   perm        the permission step 6 needs, or (body) => the permission, for an op whose permission depends on its
//               body (task create with claim: true needs claim, R-PERM-3); body is null when it does not parse
//   body        'json' when the op reads a JSON body; 'json?' when the body may be empty; 'raw' for the bytes as sent
//   access      (ctx, input) => void, step 6 for boards named in parameters
//   actor       false when the op names no actor (the test endpoints)
//   idempotent  true when the op accepts Idempotency-Key
//   write       true for a write
//   idem        (ctx, args) => {kind, target, create}: the key's scope (R-IDEM-3)
//   args        (ctx, input) => args, the argument checks of step 7
//   run         (ctx, args) => {status, body, raw?, headers?, created?, rawToken?, keep?}; raw is a Buffer sent in place
//               of a JSON body; created is {objectId, cursor, epoch?} for a create's record (a claim names its task there,
//               and a join its participation's epoch too, so that the end of the claim or of that participation finds the
//               record); rawToken is a claim's token, which the record keeps only
//               while the claim lasts and never in its body (R-IDEM-9); keep stores the body of a create too
//   replay      (ctx, record) => {status, body}, for a create (R-IDEM-2)
//   lapseBoards (ctx, args) => the other boards whose tasks the write may change, whose lapses it records first too
import { matchBudget } from '../../client/lib/iregexp.mjs';
import { ApiError, fail, usage } from './errors.mjs';
import { IJsonError, parseIJson } from './ijson.mjs';
import { boardRow, permissionsOf } from './model.mjs';
import { hasLapse, recordLapses } from './tasks.mjs';

export const PROFILE_RE = /^[a-z][a-z0-9:._-]{0,63}$/;
export const SOURCE_NAME_RE = /^[a-z][a-z0-9._-]{0,47}$/;
export const IDEM_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

// R-AUTH-3: absent or 'user' means the person acts directly (DEFAULT D-14).
export function resolveAgent(value) {
  if (value === undefined || value === null || value === 'user') return null;
  if (typeof value !== 'string' || !PROFILE_RE.test(value)) fail('invalid_profile', `invalid agent ${JSON.stringify(String(value).slice(0, 80))}`, 'an agent matches ^[a-z][a-z0-9:._-]{0,63}$');
  if (value.startsWith('source:') && !SOURCE_NAME_RE.test(value.slice(7))) fail('invalid_profile', `invalid source name in ${JSON.stringify(value)}`, 'a source name matches ^[a-z][a-z0-9._-]{0,47}$');
  return value;
}

export function parseBody(bytes) {
  if (!bytes || bytes.length === 0) usage('the request needs a JSON body', 'send a JSON object');
  let value;
  try {
    value = parseIJson(bytes);
  } catch (e) {
    if (e instanceof IJsonError) usage(`the body is not I-JSON: ${e.message}`, 'send valid UTF-8 JSON with finite numbers and no lone surrogates');
    throw e;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) usage('the body must be a JSON object', 'send a JSON object');
  return value;
}

// input: { params, query, body (bytes or a parsed object), headers, agent, idempotencyKey, signal }
export async function runOp(app, op, input, identity) {
  const ctx = {
    app,
    store: app.store,
    state: app.state,
    clock: app.clock,
    person: identity.person ?? null,
    agent: null,
    actor: identity.person ?? null,
    now: app.clock.now(),
    signal: input.signal,
    emitted: false,
    // The match budget of the request (R-SCHEMA-7): the HTTP layer makes one for each request, and a batch or an MCP
    // call passes the same one to each of its ops; an op run with none gets its own.
    budget: input.budget ?? matchBudget(),
  };
  // Step 5: the board.
  if (op.board) {
    const name = input.params[op.board];
    if (!boardRow(ctx.store, name)) fail('board_not_found', `no board ${JSON.stringify(name)} on this server`, 'list the boards with GET /boards');
    ctx.board = name;
    // Step 6: the permission the operation needs.
    const perm = typeof op.perm === 'function' ? op.perm(peekBody(input.body)) : op.perm;
    if (perm && !permissionsOf(ctx.store, name, ctx.person)[perm]) fail('forbidden', `${ctx.person} lacks ${perm} on ${name}`, null);
  }
  // Step 6 for an op whose boards are parameters, not the path (GET /events, and search later).
  if (op.access) op.access(ctx, input);
  // Step 7: the arguments.
  if (op.actor !== false) {
    ctx.agent = resolveAgent(input.agent);
    ctx.actor = ctx.agent ? `${ctx.person}/${ctx.agent}` : ctx.person;
  }
  const raw = input.body;
  const isBytes = !raw || raw instanceof Uint8Array;
  let body;
  if (op.body === 'json') body = isBytes ? parseBody(raw) : raw;
  else if (op.body === 'json?') body = isBytes ? (raw && raw.length ? parseBody(raw) : {}) : raw;
  else if (op.body === 'raw') body = raw ?? Buffer.alloc(0);
  let key = null;
  if (op.idempotent && input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
    if (typeof input.idempotencyKey !== 'string' || !IDEM_RE.test(input.idempotencyKey)) usage('invalid idempotency key', 'a key matches ^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$');
    key = input.idempotencyKey;
  }
  const args = op.args ? op.args(ctx, { ...input, body }) : {};
  if (!op.write) {
    const out = await op.run(ctx, args);
    return out;
  }
  // R-LEASE-2: the board's lapsed claims are recorded first, in transactions of their own that stay when the write
  // fails. So are those of each other board whose tasks the write changes (op.lapseBoards: a completion readies
  // waiting tasks on other boards). The write then reads its own clock, which is later: a lease that lapsed in between
  // is found inside the write's transaction, before anything else. The write then changes nothing, records that lapse
  // in its own transaction, and runs again, so every lapse up to the write's own clock is recorded before it.
  const boards = () => (ctx.board ? [...new Set([ctx.board, ...(op.lapseBoards ? op.lapseBoards(ctx, args) : [])])] : []);
  let out = LAPSED;
  while (out === LAPSED) {
    await recordLapses(ctx, boards());
    out = ctx.store.write(() => writeStep(ctx, op, args, key, boards));
  }
  if (ctx.emitted) app.notifier.committed();
  return out;
}

const LAPSED = Symbol('a lease lapsed before the write');

// Steps 8 to 10, in one transaction.
function writeStep(ctx, op, args, key, boards) {
  ctx.now = ctx.clock.now();
  if (boards().some((b) => hasLapse(ctx.store, b, ctx.now))) return LAPSED;
  const scope = key && op.idem ? { ...op.idem(ctx, args), key } : null;
  if (scope) {
    const prior = ctx.store.get('SELECT * FROM idem WHERE actor = ? AND board = ? AND kind = ? AND target = ? AND key = ?', ctx.actor, ctx.board ?? '', scope.kind, scope.target ?? '', key);
    if (prior) return scope.create ? op.replay(ctx, prior, args) : { status: prior.status, body: storedBody(prior) };
  }
  const res = op.run(ctx, args);
  if (scope) {
    ctx.store.run(
      'INSERT INTO idem (actor, board, kind, target, key, created_at, object_id, cursor, status, body, raw_token, epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ctx.actor, ctx.board ?? '', scope.kind, scope.target ?? '', key, ctx.now,
      res.created?.objectId ?? null, res.created?.cursor ?? null,
      scope.create && !res.keep ? null : res.status, scope.create && !res.keep ? null : JSON.stringify(res.rawToken ? { ...res.body, token: null } : res.body),
      res.rawToken ?? null, res.created?.epoch ?? null,
    );
  }
  return res;
}

// The body of a stored result as a replay returns it: replayed: true, and a claim result's token while the claim lasts,
// else null (R-IDEM-4, R-IDEM-9).
export function storedBody(prior) {
  const body = JSON.parse(prior.body);
  if (Object.hasOwn(body, 'token')) body.token = prior.raw_token ?? null;
  return { ...body, replayed: true };
}

// The body for step 6 only, when the permission depends on it. A body that does not parse gives null; step 7 reports it.
function peekBody(raw) {
  if (!raw || !(raw instanceof Uint8Array)) return raw ?? null;
  try {
    const v = parseIJson(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export { ApiError };
