// batch.mjs — POST /batch (R-BATCH-1 to R-BATCH-9): ordered writes from a local outbox.
//
// The whole batch is checked first (the ops list, maxBatchOps, each op's name, body, key and dependsOn); any failure
// there refuses the batch and applies nothing. Then each op runs, in order, through the route of its single endpoint
// and the same op runner (runOp in lib/ops.mjs), with its own key, agent and machine: so it gets the same checks,
// idempotency, lapse recording and transaction as alone, and its result is exactly the single endpoint's (R-BATCH-5).
// Every op is its own atomic step, and a failed op undoes nothing before it (R-BATCH-2). The batch is one request: its
// ops share the request's match budget (R-SCHEMA-7). Version, authentication and the route of /batch are checked
// once, by the HTTP layer, so their errors refuse the whole batch (R-BATCH-8).
import { setImmediate as turn } from 'node:timers/promises';
import { ApiError, fail, usage } from '../errors.mjs';
import { LINK_ID_RE, linkRow } from '../links.mjs';
import { cursorOf, messageRow } from '../model.mjs';
import { runOp } from '../ops.mjs';
import { routes as linkRoutes } from './links.mjs';

// The single endpoint of each op: its method and its path under /boards/{board}/. {t} is the target. link.remove,
// whose path also names the link's source message {m}, which the op does not send, runs through removeById below.
const TASK_OPS = ['claim', 'join', 'renew', 'release', 'complete', 'fail', 'block', 'unblock', 'reopen', 'cancel', 'assign', 'needs', 'break', 'finish'];
export const BATCH_OPS = {
  'message.post': ['POST', 'messages'],
  'message.reply': ['POST', 'messages/{t}/replies'],
  'message.edit': ['PATCH', 'messages/{t}'],
  'message.delete': ['DELETE', 'messages/{t}'],
  'message.react': ['POST', 'messages/{t}/reactions'],
  'message.label': ['POST', 'messages/{t}/labels'],
  'message.move': ['POST', 'messages/{t}/move'],
  'message.resolve': ['POST', 'messages/{t}/resolve'],
  'card.write': ['POST', 'cards'],
  'card.close': ['POST', 'cards/close'],
  'link.add': ['POST', 'messages/{t}/links'],
  'link.remove': ['DELETE', 'messages/{m}/links/{t}'],
  'link.resolve': ['POST', 'links/{t}/resolve'],
  'schema.create': ['POST', 'schemas'],
  'task.create': ['POST', 'tasks'],
  'task.claimReady': ['POST', 'tasks/claim-ready'],
  ...Object.fromEntries(TASK_OPS.map((n) => [`task.${n}`, ['POST', `tasks/{t}/${n}`]])),
};

// link.remove by link ID alone: the single endpoint's route, with its board, permission and idempotency steps, which
// finds the source message from the link only when that message is on the op's board now. An unknown link, a link
// from another board and a link whose source moved off the board get the same 404 link_not_found (R-LINK-8), whose
// text names only the ID the client sent, so the answer shows nothing of a board the person may not read (D-42).
const removeLink = linkRoutes.find((r) => r.name === 'removeLink');
const removeById = {
  ...removeLink,
  name: 'batchRemoveLink',
  path: null,
  args: (ctx, input) => ({ linkId: input.params.linkId, raw: input.params.raw }),
  run(ctx, a) {
    const l = LINK_ID_RE.test(a.linkId) ? linkRow(ctx.store, a.linkId) : null;
    const from = l ? messageRow(ctx.store, l.from_id) : null;
    if (!from || from.board !== ctx.board) fail('link_not_found', `no link ${a.raw.slice(0, 80)}`, 'list the links with GET .../links');
    return removeLink.run(ctx, { id: from.id, raw: from.id, linkId: a.linkId });
  },
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The route and path parameters of an op, or an ApiError for the op alone.
function resolve(ctx, o) {
  const [method, template] = BATCH_OPS[o.op];
  if (typeof o.board !== 'string' || o.board.includes('/')) return new ApiError('board_not_found', `no board ${JSON.stringify(String(o.board)).slice(0, 80)} on this server`, 'list the boards with GET /boards');
  let path = template;
  if (template.includes('{t}')) {
    if (typeof o.target !== 'string' || o.target === '' || o.target.includes('/')) return new ApiError('usage', `op ${o.op} needs a target, a message or link ID`, 'send target');
    const t = o.target.split(':').at(-1);
    if (o.op === 'link.remove') return { route: removeById, params: { board: o.board, linkId: t, raw: o.target } };
    path = path.replace('{t}', encodeURIComponent(o.op === 'link.resolve' ? t : o.target));
  }
  const full = `/boards/${encodeURIComponent(o.board)}/${path}`;
  for (const r of ctx.app.routes) {
    if (r.method !== method || r.test) continue;
    const m = r.path.exec(full);
    if (!m) continue;
    const params = {};
    for (const [k, v] of Object.entries(m.groups ?? {})) params[k] = decodeURIComponent(v);
    return { route: r, params };
  }
  return new ApiError('route_not_found', `no route ${method} ${full}`, 'this server does not serve the op');
}

// Whether this server serves an op's single endpoint. An op whose route it does not serve is a route error, which
// refuses the whole batch (R-BATCH-8). Every op of BATCH_OPS has a route here, so the check guards a server whose
// routes lack one (test_batch.mjs builds one).
export function served(ctx, name) {
  const probe = resolve(ctx, { op: name, board: 'b', target: 'msg_00000000' });
  return !(probe instanceof ApiError && probe.reason === 'route_not_found');
}

function errorResult(index, o, e) {
  return { index, op: o.op, status: e.status, error: e.body() };
}

async function batch(ctx, a) {
  const results = [];
  const gone = new Map(); // index -> 'failed' or 'was skipped'
  let first = null;
  for (const [i, o] of a.ops.entries()) {
    // A turn of the event loop before each op, so other requests are served between the ops of a long batch.
    if (i > 0) await turn();
    // R-BATCH-9: a dependency that failed or was skipped wins over stopOnError (DEFAULT D-66).
    const dep = (o.dependsOn ?? []).find((d) => gone.has(d));
    if (dep !== undefined) {
      results.push({ ...errorResult(i, o, new ApiError('dependency_failed', `op ${i} depends on op ${dep}, which ${gone.get(dep)}`, `fix op ${dep} and send the batch again`)), skipped: true });
      gone.set(i, 'was skipped');
      continue;
    }
    // R-BATCH-3.
    if (a.stopOnError && first !== null) {
      const skip = new ApiError('usage', `op ${first} failed, and stopOnError is true`, 'fix it and send the batch again');
      skip.status = 424; // a skipped op reports 424 with the error usage (DEFAULT D-30)
      results.push({ ...errorResult(i, o, skip), skipped: true });
      gone.set(i, 'was skipped');
      continue;
    }
    let out;
    try {
      const at = resolve(ctx, o);
      if (at instanceof ApiError) throw at;
      out = await runOp(ctx.app, at.route, {
        budget: ctx.budget,
        params: at.params,
        query: new URLSearchParams(),
        body: o.body,
        headers: o.machine === undefined ? {} : { 'waystone-machine': o.machine },
        agent: o.agent,
        idempotencyKey: o.idempotencyKey,
        signal: ctx.signal,
      }, { person: ctx.person });
    } catch (e) {
      // An unexpected error after earlier ops committed is reported as this op's, not as the batch's.
      const err = e instanceof ApiError ? e : new ApiError('internal', 'an unexpected error; this op wrote nothing', null);
      if (!(e instanceof ApiError)) process.stderr.write(`server-node: batch op ${i} (${o.op}): ${e?.stack ?? e}\n`);
      results.push(errorResult(i, o, err));
      gone.set(i, 'failed');
      first ??= i;
      continue;
    }
    results.push({ index: i, op: o.op, status: out.status, result: out.body });
  }
  return { status: 200, body: { results, cursor: cursorOf(ctx.store.head()) } };
}

export const routes = [
  {
    name: 'batch',
    method: 'POST',
    path: /^\/batch$/,
    body: 'json',
    // R-BATCH-4: the batch's own Waystone-Agent is ignored; each op names its agent.
    actor: false,
    args(ctx, { body: b }) {
      const most = ctx.state.limits.maxBatchOps;
      if (!Array.isArray(b.ops) || b.ops.length === 0) usage('ops must be a list of 1 or more ops', 'send {ops: [...]}');
      // R-BATCH-7.
      if (b.ops.length > most) usage(`a batch holds at most ${most} ops (maxBatchOps); this has ${b.ops.length}`, 'send the ops in more than one batch');
      if (b.stopOnError !== undefined && b.stopOnError !== null && typeof b.stopOnError !== 'boolean') usage('stopOnError must be true or false');
      const known = new Map();
      for (const [i, o] of b.ops.entries()) {
        if (!isObject(o) || !Object.hasOwn(BATCH_OPS, o.op) || !isObject(o.body)) usage(`op ${i} is not an op: it needs a known op name and a body object`, 'see outbox.schema.json');
        if (!known.has(o.op)) known.set(o.op, served(ctx, o.op));
        if (!known.get(o.op)) fail('route_not_found', `op ${i}: this server does not serve ${o.op}`, 'leave the op out');
        // R-BATCH-4.
        if (o.idempotencyKey === undefined || o.idempotencyKey === null || o.idempotencyKey === '') usage(`op ${i} has no idempotencyKey`, 'every op of a batch carries its own key');
        // R-BATCH-9: distinct non-negative integers, each below the op's own index.
        if (o.dependsOn !== undefined) {
          const d = o.dependsOn;
          if (!Array.isArray(d) || new Set(d).size !== d.length || !d.every((x) => Number.isInteger(x) && x >= 0 && x < i)) {
            usage(`op ${i}'s dependsOn must be a list of distinct indexes of earlier ops`, 'name only ops before it, each once');
          }
        }
      }
      return { ops: b.ops, stopOnError: b.stopOnError === true };
    },
    run: batch,
  },
];
