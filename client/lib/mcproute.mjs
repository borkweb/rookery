// mcproute.mjs — the MCP server's routed writes (follow-ups Part B). Each write tool becomes the arguments of its CLI verb,
// and goes through the same route step and builders as the CLI (routed.mjs), so a routed MCP write queues the same op
// as the CLI does for the same arguments (B2). Only the result differs: notes go into the result, never to stderr or
// stdout (B17), and a refused op is an error result (R8).
import { randomBytes } from 'node:crypto';
import { WaystoneError, usage } from './errors.mjs';
import { netTimeoutMs } from './outbox.mjs';
import { QUALIFIED_RE, routeMcp, storeReason } from './routed.mjs';
import { cut } from './util.mjs';

// R11: one random suffix for each MCP process, on the default actor of routed writes only.
const SUFFIX = randomBytes(4).toString('hex');

const isServerBoard = (b) => typeof b === 'string' && b.includes(':');
const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

// The qualified ID a write names, if any: it routes to its own server and board, whatever `repo` or `board` say.
function targetOf(name, args) {
  if (name === 'waystone_post') return args.re;
  if (name === 'waystone_resolve') return args.id;
  if (name === 'waystone_tasks') return args.op === 'create' ? args.root : args.id;
  return undefined;
}

// The CLI verb and its parsed arguments for one write tool call. `board` with a colon is the CLI's --board; without
// one it is a local board name, the CLI's --name.
export function cliForm(name, args) {
  const where = isServerBoard(args.board) ? { board: args.board } : args.board !== undefined && args.board !== null ? { name: args.board } : {};
  switch (name) {
    case 'waystone_post':
      return args.re !== undefined && args.re !== null
        ? { key: 'reply', pos: [args.re, args.text], o: drop({ labels: args.labels, blocks: args.blocks, attachments: args.attachments, 'idempotency-key': args.id, ...where }) }
        : { key: 'post', pos: [args.channel, args.text], o: drop({ labels: args.labels, blocks: args.blocks, attachments: args.attachments, 'idempotency-key': args.id, ...where }) };
    case 'waystone_card': {
      const isSource = args.source !== undefined || args.sourceRef !== undefined;
      return {
        key: 'card', pos: args.channel === undefined || args.channel === null ? [] : [args.channel],
        o: drop({
          status: args.status, asked: args.asked, did: args.did, question: args.question, options: Array.isArray(args.options) ? JSON.stringify(args.options) : undefined,
          recommendation: args.recommendation, kind: args.kind, next: args.next, proof: args.proof, repo: args.repo, branch: args.branch, 'run-id': args.run, task: args.task,
          source: args.source, 'source-ref': args.sourceRef, 'idempotency-key': isSource ? undefined : args.id, ...where,
        }),
      };
    }
    case 'waystone_resolve':
      return { key: 'resolve', pos: [args.id], o: drop({ answer: args.answer, dismiss: args.dismiss ? true : undefined, note: args.note, 'idempotency-key': args.idempotencyKey, ...where }) };
    default: {
      const key = args.idempotencyKey;
      const creds = { epoch: args.epoch, token: args.token };
      switch (args.op) {
        case 'create': {
          const shared = args.participation === 'shared' ? { shared: true, max: args.max === undefined || args.max === null ? undefined : String(args.max), completion: args.completion, blind: args.blind ? true : undefined } : {};
          return {
            key: 'tasks create', pos: args.root ? [args.root] : [args.channel, args.text],
            o: drop({ needs: args.needs, for: args.for, labels: args.labels, claim: args.claim ? true : undefined, lease: args.lease, 'require-verified': args.requireVerified ? true : undefined, repo: args.repo, 'idempotency-key': args.id, ...shared, ...where }),
          };
        }
        case 'claim': return { key: 'tasks claim', pos: args.id ? [args.id] : [], o: drop({ ready: args.ready, labels: args.ready ? args.labels : undefined, lease: args.lease, 'idempotency-key': key, ...where }) };
        case 'renew': return { key: 'tasks renew', pos: [args.id], o: drop({ lease: args.lease, ...creds, 'idempotency-key': key, ...where }) };
        case 'release': return { key: 'tasks release', pos: [args.id], o: drop({ ...creds, 'idempotency-key': key, ...where }) };
        case 'complete': return { key: 'tasks complete', pos: [args.id, args.result], o: drop({ proof: args.proof, ...creds, 'idempotency-key': key, ...where }) };
        case 'fail': return { key: 'tasks fail', pos: [args.id, args.reason], o: drop({ ...creds, 'idempotency-key': key, ...where }) };
        case 'block': return { key: 'tasks block', pos: [args.id, args.reason], o: drop({ kind: args.kind, ...creds, 'idempotency-key': key, ...where }) };
        case 'join': return { key: 'tasks join', pos: [args.id], o: drop({ lease: args.lease, 'idempotency-key': key, ...where }) };
        case 'finish': return { key: 'tasks finish', pos: [args.id], o: drop({ outcome: args.outcome, reason: args.reason, 'idempotency-key': key, ...where }) };
        default: return null;
      }
    }
  }
}

// Route one write tool call. Returns { result } for a write that went to a server's outbox, or { local: true, notes }
// for a local one. Throws a WaystoneError for a refused op (R8) or an error before the queue (B10).
// actor: resolveActor's result; serialize(server, fn): runs fn after the earlier sends to that server (R10); release():
// lets the next MCP message start, once the ops are committed.
export async function routeTool(env, name, args, actor, serialize, release = () => {}, outcomesOf = () => new Map()) {
  const form = cliForm(name, args);
  if (!form) return { local: true, notes: [] };
  const ref = targetOf(name, args);
  const qualified = QUALIFIED_RE.exec(String(ref ?? ''));
  if (qualified && isServerBoard(args.board) && args.board.split(':')[0] !== qualified[1]) {
    usage(`board names the server ${cut(args.board.split(':')[0], 64)}, but ${cut(String(ref), 120)} is on ${qualified[1]}`, 'leave out board: a qualified ID routes to its own server');
  }
  // A target write with a plain ID and a server board: the ID must say its server and board (R-ROUTE-C8).
  const isTarget = ref !== undefined && ref !== null && !(name === 'waystone_tasks' && args.op === 'create');
  if (isTarget && !qualified && isServerBoard(args.board)) usage(`${cut(String(ref), 120)} is a local ID; name a server message as <server>:<board>:<id>`, 'pass the qualified ID instead of board');
  // R11: the MCP default actor gets this process's suffix on a routed write; as, WAYSTONE_PROFILE and a session ID win.
  const routedActor = actor.step === 'MCP clientInfo.name' ? { ...actor, actor: `${actor.actor}:${SUFFIX}` } : actor;
  const notes = [];
  const c = {
    key: form.key, o: form.o, pos: form.pos, rest: [], env, cwd: args.repo ?? null, actor: routedActor, surface: 'mcp', notes,
    mcp: { budgetMs: 2 * netTimeoutMs(env), serialize, release, outcomesOf },
  };
  let routed;
  try {
    routed = await routeMcp(c);
  } catch (e) {
    // R26: a store failure in a routed write has its code, never internal.
    const why = storeReason(e);
    if (why) throw new WaystoneError(why, `the outbox could not be used (${why})`, why === 'store_busy' ? 'another waystone process holds it; try again' : 'run waystone sync from a shell to see the cause');
    throw e;
  }
  if (!routed) return { local: true, notes };
  const r = routed.result;
  if (r.state === 'refused') {
    // R8: a refused op is an error result that names the op, its server's reason, and how to retry or drop it.
    const server = String(r.where ?? '').split(':')[0];
    throw new WaystoneError(String(r.reason ?? 'refused'), r.detail ?? `${server} refused the op`,
      `the op ${r.op} stays in the outbox as refused: waystone outbox retry ${r.op} --server ${server} sends it again; waystone outbox drop ${r.op} --server ${server} removes it`);
  }
  return { result: notes.length ? { ...r, notes } : r };
}
