// tools.mjs — the eight MCP tools (R1). A waystone error is a tool result with isError, never a JSON-RPC error.
// The MCP server cannot run commands: `command` proof is always unverified and `file` proof needs an absolute path.
import { isAbsolute } from 'node:path';
import { guardReadOnly, repoSlug, resolveActor } from './actor.mjs';
import { writeCard, writeSourceCard } from './cards.mjs';
import { WaystoneError, errorText, fail, usage } from './errors.mjs';
import { queryEvents } from './events.mjs';
import { storeFile } from './files.mjs';
import { briefOf, inboxAll, resolveArgs, resolveItem } from './inbox.mjs';
import { createMessage, readChannel, readThread } from './messages.mjs';
import { makeCtx } from './model.mjs';
import { checkProofShapes, prepareProof } from './proof.mjs';
import { openStore } from './store.mjs';
import * as T from './tasks.mjs';
import { createReplays } from './replays.mjs';
import { COMPLETION_RE, checkShared } from './shared.mjs';
import { checkChannel, checkIdemKey, checkLabels, checkText, parseDuration } from './util.mjs';
import { readCopy } from './copy.mjs';
import { routeTool } from './mcproute.mjs';
import { QUALIFIED_RE, SHARED_TEXT, finishReasonLong, inboxServers, routingBrief, serverItems } from './routed.mjs';

const STR = { type: 'string' };
const common = {
  as: { type: 'string', description: 'Act as this profile; pass "user" only to relay the user\'s own words, unchanged. On a server board, a write without as acts as mcp:<client>:<this process>, so pass as (and the same --as in the CLI) to act on a claim made through the other surface.' },
  board: { type: 'string', description: 'A local board name, or <server>:<board> to send a create to that server board.' },
};
// B26: how a write reaches a server board.
const ROUTES = ' A write goes to a server board by a qualified ID (<server>:<board>:<id>), by board: "<server>:<board>", or by repo when routing.json routes that checkout; else it is local. A server write result has where, state (sent, queued, attention or expired) and op; a refused op is an error that names it.';
const REPO = { type: 'string', description: 'Absolute path of the repo this is about; a relative path fails with invalid_path.' };
const KEY = { type: 'string', description: 'An optional idempotency key, so a retry is safe: a repeat with the same key, by the same actor, on the same target, returns the first result with replayed: true and does not run again. Kept for an hour while this server runs.' };
const PROOF = { type: 'array', description: 'Proof items: {kind: command|file|url|note, summary, ...}. A command item is always unverified here (run `waystone tasks complete <id> --run \'<cmd>\'` for verified proof); a file item needs an absolute path and is copied and hashed.', items: { type: 'object' } };

export const TOOLS = [
  { name: 'waystone_brief', write: false, description: 'Call at the start of a session in a repo. Returns your actor, what waits on the user, open tasks and the latest cards.', properties: { repo: REPO } },
  { name: 'waystone_inbox', write: false, description: 'List the items that wait on the user, oldest first, each with the exact command that answers it. A card that an outside tool mirrors (source is set) has no command: it is answered in that tool.', properties: { repo: REPO } },
  { name: 'waystone_resolve', write: true, description: `Answer or dismiss an inbox item. Pass as "user" and the user's words unchanged when you relay an answer. Pass idempotencyKey to make a retry safe.${ROUTES}`, required: ['id'], properties: { id: STR, answer: STR, dismiss: { type: 'boolean' }, note: STR, idempotencyKey: KEY } },
  { name: 'waystone_card', write: true, description: `Write a handoff card when a task ends, blocks, or needs a decision. status: done needs command, file or url proof. An outside tool that mirrors its own items passes source and sourceRef: the card for that key is created, or updated in place, and written as source:<source>.${ROUTES}`, required: ['status', 'asked', 'did'], properties: { source: { type: 'string', description: 'The name of the tool that owns this card (with sourceRef).' }, sourceRef: { type: 'string', description: 'The tool\'s own key for this card (with source).' }, channel: STR, status: { enum: ['done', 'in-progress', 'blocked', 'needs-decision', 'failed'] }, asked: STR, did: STR, question: STR, options: { type: 'array', items: { type: 'object' } }, recommendation: STR, kind: STR, next: STR, proof: PROOF, repo: REPO, branch: STR, run: STR, task: STR, id: { type: 'string', description: 'Idempotency key.' } } },
  { name: 'waystone_post', write: true, description: `Post a message to a channel, or a reply when re is given. waystone-* schemas are reserved.${ROUTES}`, properties: { repo: REPO, channel: STR, re: { type: 'string', description: 'Message id to reply to.' }, text: STR, labels: { type: 'object' }, blocks: { type: 'array', items: { type: 'object' }, description: '[{schema: "name@version", data}]' }, attachments: { type: 'array', items: { type: 'object' }, description: '[{path}] absolute paths' }, id: { type: 'string', description: 'Idempotency key.' } } },
  { name: 'waystone_read', write: false, description: 'Read a channel (threads, newest first), or a thread when id is given. A qualified id (<server>:<board>:<id>) reads that server thread from the local copy, offline; run waystone sync to refresh it.', properties: { channel: STR, id: STR, by: STR, label: { type: 'object' }, text: STR, limit: { type: 'integer' }, before: STR } },
  {
    name: 'waystone_tasks', write: true, description: `Tasks. op: create | list | claim | renew | release | complete | fail | block | join | finish. Each op names its missing arguments. join and finish act on a shared task (create with participation: shared); a claim of a shared task joins it. A claim stays with your profile, so waystone tasks complete <id> --run <cmd> finishes it. Some clients (Codex) give the MCP server no session id, so the actor is mcp:<client>, not the profile your shell uses: pass as on a claim you will finish through the CLI, and use the same name there (--as).${ROUTES}`,
    required: ['op'], properties: { op: { enum: ['create', 'list', 'claim', 'renew', 'release', 'complete', 'fail', 'block', 'join', 'finish'] }, id: { type: 'string', description: 'The task id (create: the idempotency key).' }, idempotencyKey: { ...KEY, description: `Every op but create and list. ${KEY.description} On create it is ignored; id is the key.` }, root: { type: 'string', description: 'create: an existing root message id to turn into a task.' }, channel: STR, text: STR, needs: { type: 'array', items: STR }, for: STR, labels: { type: 'object' }, claim: { type: 'boolean' }, requireVerified: { type: 'boolean' }, lease: { type: 'string', description: 'Duration such as 30m.' }, ready: { type: 'string', description: 'claim: the channel to take the oldest ready task from.' }, reason: STR, result: STR, kind: { enum: ['person', 'external'] }, proof: PROOF, epoch: { type: 'integer' }, token: STR, state: { type: 'array', items: STR }, repo: REPO, outcome: { enum: ['completed', 'failed'], description: 'finish: the outcome; failed needs reason.' }, participation: { enum: ['single', 'shared'], description: 'create: shared lets several agents join.' }, max: { type: 'integer', description: 'create, shared only: the most active participations, 1 to 100.' }, completion: { type: 'string', description: 'create, shared only: any, all, owner or quorum:<n>.' }, blind: { type: 'boolean', description: 'create, shared only: hide each result from other participants.' } },
  },
  { name: 'waystone_events', write: false, description: 'Events after a cursor, oldest first.', properties: { after: { type: 'integer' }, type: { type: 'array', items: STR }, channel: STR, re: STR, limit: { type: 'integer' } } },
];

export const toolList = () => TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object', properties: { ...t.properties, ...common }, required: t.required ?? [], additionalProperties: false } }));

const repoArg = (v) => { if (v !== undefined && (typeof v !== 'string' || !isAbsolute(v))) fail('invalid_path', `repo must be an absolute path, got ${JSON.stringify(String(v).slice(0, 80))}`, 'pass an absolute path'); return v; };

// The MCP server does not know the agent's directory: no `repo` argument means only the env overrides apply.
const slugOf = (env, args) => {
  const repo = repoArg(args.repo);
  if (repo) return repoSlug(env, { path: repo });
  return env.WAYSTONE_REPO ? repoSlug(env, { cwd: '/' }) : null;
};

// The shared-task arguments (R-SHARE-16, R-MCP-10), checked before the route step and before any store opens. By the w6
// ruling, a create with max, completion or blind but without participation shared is usage, as on the CLI (blind false
// and null count as not set). shared.mjs checkShared still ignores them on a single create, but this check and the
// CLI's sharedFields run first, so it never sees one. Returns whether the op is a shared-task op.
function checkSharedArgs(args) {
  const op = args.op;
  if (op === 'join') need(args, op, ['id']);
  else if (op === 'finish') {
    need(args, op, ['id', 'outcome']);
    if (args.outcome !== 'completed' && args.outcome !== 'failed') usage(...SHARED_TEXT.outcome('outcome'));
    if (args.outcome === 'failed') {
      need(args, op, ['reason']);
      checkText(args.reason);
      if (finishReasonLong(args.reason)) usage(...SHARED_TEXT.reasonLong()); // the CLI's text
    }
  } else if (op === 'create') {
    // The participation itself first (S's text), so a bad value is never reported as a bad max or completion.
    const p = args.participation;
    if (p !== undefined && p !== null && p !== 'single' && p !== 'shared') usage('participation is single or shared', 'pass participation "shared", or leave it out for a single task');
    if (args.participation === undefined || args.participation === null || args.participation === 'single') {
      // Ruling (w6): max, completion and blind without participation shared are usage, as on the CLI.
      const set = (v) => v !== undefined && v !== null && v !== false;
      const extra = ['max', 'completion', 'blind'].filter((n) => set(args[n]));
      if (extra.length) usage(...SHARED_TEXT.needsShared(extra, 'participation shared'));
      return false;
    }
    need(args, op, args.root ? [] : ['channel', 'text']);
    // max and completion with the CLI's texts (only the name differs), then S's check (R-SHARE-2) for the rest.
    const set = (v) => v !== undefined && v !== null;
    if (set(args.max) && !(Number.isInteger(args.max) && args.max >= 1 && args.max <= 100)) usage(...SHARED_TEXT.max('max'));
    if (set(args.completion) && (typeof args.completion !== 'string' || !COMPLETION_RE.test(args.completion))) usage(...SHARED_TEXT.completion('completion'));
    checkShared(args);
  } else return false;
  return true;
}

// B10, docs/errors.md usage ("a wrongly typed field"): each object or list argument of a write tool has the type its
// schema gives, checked before the route step, so the local path and a routed write refuse the same arguments and a
// routed write never queues one. null counts as absent. The element checks of proof items stay with proof.mjs.
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const SHAPE_TEXT = {
  proof: ['proof is a list of proof items', 'a url, file or command item; a note alone is not proof'],
  blocks: ['blocks is a list of {schema, data} objects', 'pass blocks as a JSON array, or leave it out'],
};
function checkShapes(tool, args) {
  for (const [k, p] of Object.entries(tool.properties ?? {})) {
    const v = args[k];
    if (v === undefined || v === null) continue;
    if (p.type === 'object' && !isMap(v)) usage(`${k} is an object`, `pass ${k} as a JSON object, or leave it out`);
    if (p.type !== 'array') continue;
    const of = k === 'proof' ? null : p.items?.type === 'object' ? 'objects' : p.items?.type === 'string' ? 'strings' : null;
    const ok = Array.isArray(v) && (of === 'objects' ? v.every(isMap) : of === 'strings' ? v.every((x) => typeof x === 'string') : true);
    if (!ok) usage(...(SHAPE_TEXT[k] ?? [`${k} is a list${of ? ` of ${of}` : ''}`, `pass ${k} as a JSON array, or leave it out`]));
  }
}

// R-MCP-10 on every route: each waystone_tasks write op names its missing arguments in MCP terms before the route step,
// so a routed op never gets a CLI flag name in its error.
const TASK_OPS = ['create', 'list', 'claim', 'renew', 'release', 'complete', 'fail', 'block', 'join', 'finish'];
function checkTaskArgs(args) {
  const op = args.op;
  if (!TASK_OPS.includes(op)) usage('waystone_tasks needs op: create, list, claim, renew, release, complete, fail, block, join or finish');
  if (op === 'create') need(args, op, args.root ? [] : ['channel', 'text']);
  else if (op === 'claim') {
    if (args.ready !== undefined && args.ready !== null) { if (typeof args.ready !== 'string') usage('ready is a channel'); } else need(args, op, ['id']);
  } else if (op === 'renew' || op === 'release') need(args, op, ['id']);
  else if (op === 'complete') need(args, op, ['id', 'proof']);
  else if (op === 'fail' || op === 'block') need(args, op, ['id', 'reason']);
  // R-SHARE-16: join needs id; finish needs id and outcome, and reason when outcome is failed. checkSharedArgs checks
  // their values after checkShapes.
  else if (op === 'join') need(args, op, ['id']);
  else if (op === 'finish') {
    need(args, op, ['id', 'outcome']);
    if (args.outcome === 'failed') need(args, op, ['reason']);
  }
}

// R6: a read of a server board is a thread read from the copy by qualified id; any other read with one is usage.
function checkReadBoard(name, args) {
  if (typeof args.board === 'string' && args.board.includes(':')) usage(`${name} reads local boards; read a server thread from the copy with waystone_read and its qualified id`, 'pass id as <server>:<board>:<id> to waystone_read');
}

const need = (args, op, names) => {
  const missing = names.filter((n) => args[n] === undefined || args[n] === null || args[n] === '');
  if (missing.length) usage(`waystone_tasks op=${op} needs: ${missing.join(', ')}`, `pass ${missing.join(', ')}`);
};

// One server keeps one open store per board.
export function makeServer(env, getClientName) {
  const stores = new Map();
  // The replay record of the writes other than creates, the one that waystone ui keeps too (R-MCP-12, R-IDEM-4).
  const replays = createReplays();
  const storeOf = async (board) => {
    const key = board ?? env.WAYSTONE_BOARD ?? 'general';
    if (!stores.has(key)) stores.set(key, await openStore({ env, board }));
    return stores.get(key);
  };
  // R10: routed sends run one at a time for each server, and sends to different servers at the same time. Everything
  // else runs in arrival order in mcp.mjs, which lets the next message start once a routed write has committed its ops.
  const chains = new Map();
  const serialize = (key, fn) => {
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    chains.set(key, tail);
    tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  };
  // The outcomes of each server's sends in this process, until the write whose ops they are reads them (mcproute.mjs).
  // Outcomes of ops that no call of this process waits for (another process's) are dropped past 5,000.
  const sinks = new Map();
  const outcomesOf = (server) => {
    if (!sinks.has(server)) sinks.set(server, new Map());
    const sink = sinks.get(server);
    while (sink.size > 5000) sink.delete(sink.keys().next().value);
    return sink;
  };

  // release: called once this call no longer needs to hold back the next message (a routed write, after its commit).
  async function call(name, args = {}, release = () => {}) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) fail('usage', `unknown tool ${JSON.stringify(String(name).slice(0, 40))}`);
    if (args === null || typeof args !== 'object' || Array.isArray(args)) usage('arguments must be an object');
    const isWrite = tool.write && !(name === 'waystone_tasks' && args.op === 'list');
    if (isWrite) guardReadOnly(env, name);
    const actor = resolveActor(env, { as: args.as, source: name === 'waystone_card' ? args.source : undefined, surface: 'mcp', clientName: getClientName() });
    if (!isWrite) {
      // R6, B22: a qualified id reads the copy offline; every other read of a server board is usage. Reads never route.
      if (name === 'waystone_read' && QUALIFIED_RE.test(String(args.id ?? ''))) return readCopy(env, args.id);
      checkReadBoard(name, args);
      return run(name, args, actor);
    }
    // The arguments first (R-MCP-10, R-PREC-1), then the route, before any local store opens (B5).
    repoArg(args.repo);
    // R-MCP-10's missing-argument names come first, then the argument types, then the shared-task arguments.
    if (name === 'waystone_tasks') checkTaskArgs(args);
    checkShapes(tool, args);
    if (name === 'waystone_tasks') checkSharedArgs(args);
    const routed = await routeTool(env, name, args, actor, serialize, release, outcomesOf);
    if (routed.result) return routed.result;
    // R9, B17: a local write result says where it lives, and why it stayed local when routing had a reason.
    const out = await run(name, args, actor);
    // R-SHARE-2, B17: a shared create from a root that is already a single task returns that task, as on a server.
    if (out?.notShared && out.message?.id) routed.notes.push(`${out.message.id} was already a single task; it is not shared`);
    return { ...out, where: 'local', ...(routed.notes.length ? { notes: routed.notes } : {}) };
  }

  async function run(name, args, actor) {
    const store = await storeOf(args.board);
    const ctx = makeCtx({ store, env, ...actor, surface: 'mcp' });
    const home = store.home;
    const openGeneral = () => openStore({ env, board: 'general', create: false });
    switch (name) {
      case 'waystone_brief': {
        // R14, B23: what `waystone brief --json` adds when routing exists, offline: the routing of `repo`, the servers and
        // the server items after the local ones.
        const b = await briefOf(ctx, { slug: slugOf(env, args), openGeneral });
        Object.assign(b, routingBrief(env, args.repo ?? null, b.warnings));
        if (b.servers) b.inbox.push(...serverItems(env));
        return b;
      }
      case 'waystone_inbox': {
        const slug = args.repo ? slugOf(env, args) : null;
        const servers = inboxServers(env);
        const items = [...await inboxAll(ctx, slug ? { repo: slug } : {}, openGeneral), ...(servers ? serverItems(env) : [])];
        return { items, ...(servers ? { servers } : {}) };
      }
      case 'waystone_resolve': {
        const key = checkIdemKey(args.idempotencyKey);
        const o = { answer: args.answer, dismiss: !!args.dismiss, note: args.note };
        resolveArgs(ctx, o); // the arguments before the key lookup (R-PREC-1)
        return keyed(ctx, 'resolve', args.id, key, () => resolveItem(ctx, args.id, o));
      }
      case 'waystone_card': {
        const proof = await prepareProof(ctx, { items: args.proof ?? [], home });
        // A fixed pick list, as cardOpts does for the CLI: internalLabels and extraBlocks are for waystone's own in-process callers only.
        const { channel, status, asked, did, question, options, recommendation, kind, next, branch, task, run } = args;
        const card = { channel, status, asked, did, question, options, recommendation, kind, next, branch, task, run, repoPath: args.repo, repo: slugOf(env, args), proofItems: proof.items, attachments: proof.attachments, idem: args.id };
        if (args.source !== undefined || args.sourceRef !== undefined) {
          if (args.source === undefined || args.sourceRef === undefined) usage('source and sourceRef go together');
          return writeSourceCard(ctx, { ...card, source: args.source, sourceRef: args.sourceRef });
        }
        return writeCard(ctx, card);
      }
      case 'waystone_post': {
        const attachments = (args.attachments ?? []).map((a) => {
          if (typeof a?.path !== 'string' || !isAbsolute(a.path)) fail('invalid_path', 'an attachment path must be absolute', 'pass an absolute path');
          return storeFile(home, a.path, () => fail('invalid_path', `no attachment at ${JSON.stringify(a.path.slice(0, 120))}`));
        });
        return createMessage(ctx, { channel: args.channel, replyTo: args.re, text: args.text, labels: args.labels, userBlocks: args.blocks, attachments, idem: args.id });
      }
      case 'waystone_read': {
        if (args.id) return readThread(ctx, args.id);
        if (!args.channel) usage('waystone_read needs channel or id');
        return readChannel(ctx, args.channel, { by: args.by, labels: args.label ?? {}, text: args.text, limit: args.limit ?? 20, before: args.before });
      }
      case 'waystone_events': return queryEvents(ctx, { after: args.after ?? 0, types: args.type, channel: args.channel, re: args.re, limit: args.limit ?? 100 });
      default: return tasks(ctx, home, args, env);
    }
  }

  // Run a write other than a create with its key: the scope is (actor, board, operation, target), as R-IDEM-3 says, and a
  // repeat returns the first result with replayed: true. No key runs the write as it is.
  function keyed(ctx, op, target, key, apply) {
    if (key === null) return apply();
    const scope = [ctx.actor, ctx.store.board, op, String(target), key].join('\0');
    return replays.once(scope, apply, { replay: (record) => replayOf(ctx, record) });
  }

  // A stored claim or join result keeps its token only while that claim or participation lasts (R-IDEM-9, R-SHARE-14):
  // once it has ended, the record drops the token, and this replay and every later one carry token: null (R21).
  // The drop is lazy: the in-memory record holds the raw token until a replay sees the claim has ended or the record is pruned.
  function replayOf(ctx, record) {
    const out = record.out;
    if (typeof out.token === 'string' && !T.holdsLive(ctx, out.message?.id, out.epoch)) record.out = { ...out, token: null };
    return { ...record.out, replayed: true };
  }

  async function tasks(ctx, home, args, e) {
    const op = args.op;
    const lease = args.lease === undefined ? undefined : parseDuration(args.lease);
    const creds = { epoch: args.epoch, token: args.token };
    // create keys on id and list reads, so both ignore idempotencyKey (R-MCP-12). Every write op below checks all of its
    // arguments before keyed() looks the key up (R-PREC-1, steps 7 and 8); only the proof files are copied after it.
    const key = op === 'create' || op === 'list' ? null : checkIdemKey(args.idempotencyKey);
    switch (op) {
      case 'create': {
        need(args, op, args.root ? [] : ['channel', 'text']);
        const slug = slugOf(e, args);
        const shared = args.participation === 'shared' ? { participation: 'shared', max: args.max, completion: args.completion, blind: args.blind } : {};
        return T.createTask(ctx, { ...(args.root ? { id: args.root } : { channel: args.channel, text: args.text }), needs: args.needs ?? [], for: args.for, labels: { ...(args.labels ?? {}), ...(slug ? { repo: slug } : {}) }, claim: !!args.claim, lease, requireVerified: !!args.requireVerified, idem: args.id, ...shared });
      }
      case 'list': return T.listTasks(ctx, { channel: args.channel, states: args.state, forProfile: args.for, repo: args.repo ? slugOf(e, args) : undefined });
      case 'claim':
        // claim-ready targets its channel, a claim of one task the task (R-IDEM-3).
        if (args.ready) {
          if (typeof args.ready !== 'string') usage('ready is a channel');
          checkChannel(args.ready.replace(/\/$/, ''));
          checkLabels(args.labels ?? {});
          return keyed(ctx, 'claim-ready', args.ready, key, () => T.claimReady(ctx, { channel: args.ready, labels: args.labels ?? {}, lease }));
        }
        need(args, op, ['id']);
        return keyed(ctx, op, args.id, key, () => T.claimTask(ctx, args.id, { lease }));
      case 'renew': need(args, op, ['id']); return keyed(ctx, op, args.id, key, () => T.renewTask(ctx, args.id, { lease, ...creds }));
      case 'release': need(args, op, ['id']); return keyed(ctx, op, args.id, key, () => T.releaseTask(ctx, args.id, creds));
      case 'complete': {
        need(args, op, ['id', 'proof']);
        checkProofShapes(home, args.proof, ctx.surface);
        checkText(args.result);
        return keyed(ctx, op, args.id, key, async () => {
          const proof = await prepareProof(ctx, { items: args.proof, home });
          return T.completeTask(ctx, args.id, { text: args.result, items: proof.items, attachments: proof.attachments, ...creds });
        });
      }
      case 'fail':
        need(args, op, ['id', 'reason']);
        checkText(args.reason, { required: true });
        return keyed(ctx, op, args.id, key, () => T.failTask(ctx, args.id, args.reason, { creds }));
      case 'block':
        need(args, op, ['id', 'reason']);
        checkText(args.reason, { required: true });
        T.checkBlockKind(args.kind);
        return keyed(ctx, op, args.id, key, () => T.blockTask(ctx, args.id, args.reason, { creds, kind: args.kind }));
      // A join and a finish take idempotencyKey over MCP, as every other write op here does (R-MCP-12).
      case 'join': need(args, op, ['id']); return keyed(ctx, op, args.id, key, () => T.joinTask(ctx, args.id, { lease }));
      case 'finish': return keyed(ctx, op, args.id, key, () => T.finishTask(ctx, args.id, { outcome: args.outcome, reason: args.reason }));
      default: return usage(`waystone_tasks needs op: create, list, claim, renew, release, complete, fail, block, join or finish`);
    }
  }

  // Returns the MCP tool result for one call.
  async function toolResult(name, args, release) {
    try {
      const r = await call(name, args, release);
      return { content: [{ type: 'text', text: JSON.stringify(r) }], isError: false };
    } catch (e) {
      const err = e instanceof WaystoneError ? e : new WaystoneError('internal', e?.message ?? String(e));
      return { content: [{ type: 'text', text: errorText(err) }], isError: true };
    }
  }

  return { toolResult, close: () => { for (const s of stores.values()) s.close(); } };
}
