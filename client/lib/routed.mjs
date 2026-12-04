// routed.mjs — the CLI side of routing: which verbs route (brief "Which verbs route"), the ops a routed write queues, the
// immediate send, the routed write result, and the `sync` and `outbox` verbs. A missing routing.json routes nothing and
// runs no git child, so a local write is exactly what it was.
import { randomBytes } from 'node:crypto';
import { cardData } from './cards.mjs';
import { needRepo, repoSlug } from './actor.mjs';
import { fail, usage } from './errors.mjs';
import { resolveArgs } from './inbox.mjs';
import { MESSAGE_ID_RE } from './messages.mjs';
import { copyView, serverInboxItems } from './copy.mjs';
import { BLOCKING, claimOpOf, dropOp, enqueue, findOp, heldClaim, listOps, openServerStore, proposerOf, reconcileStores, retryOp, sendOutbox, serversView } from './outbox.mjs';
import { pullServer } from './pull.mjs';
import { loadRouting, routeCheckout, SERVER_NAME_RE } from './routing.mjs';
import { clock, waystoneHome } from './store.mjs';
import { charCount, checkChannel, checkIdemKey, checkLabels, checkText, cut, jparse, newId, parseSchemaRef } from './util.mjs';
import { cardOpts, int, kv, lease, readText, textOf } from './verbs.mjs';

// How each write verb routes (ruling 10). create: by its checkout (R-ROUTE-C5, C6) or --board <server>:<board> (R-ROUTE-C7).
// target: by its target, when that is a qualified ID. local: never routed in W2-1. unsupported: usage for a routed write.
// outbox: the verbs that work on the outbox itself. Two verbs have both forms, and BUILD picks by the arguments: tasks
// create is a create whose --needs are targets on the same server, and tasks claim takes a qualified task (target) or
// --ready <channel> (create).
export const ROUTING = Object.freeze({
  post: 'create',
  card: 'create',
  'card close': 'create',
  'schemas create': 'create',
  'tasks create': 'create',
  'tasks claim': 'target',
  'tasks join': 'target',
  'tasks finish': 'target',
  reply: 'target',
  edit: 'target',
  delete: 'target',
  react: 'target',
  label: 'target',
  resolve: 'target',
  'tasks renew': 'target',
  'tasks release': 'target',
  'tasks complete': 'target',
  'tasks fail': 'target',
  'tasks block': 'target',
  'tasks unblock': 'target',
  'tasks reopen': 'target',
  'tasks cancel': 'target',
  'tasks assign': 'target',
  'tasks needs': 'target',
  'tasks run': 'unsupported',
  watch: 'local',
  sync: 'outbox',
  follow: 'outbox',
  unfollow: 'outbox',
  'outbox retry': 'outbox',
  'outbox drop': 'outbox',
});

export const QUALIFIED_RE = /^([a-z0-9][a-z0-9._-]{0,63}):([a-z0-9][a-z0-9._-]{0,63}):(msg_[0-9a-z]{8,64})$/;
const NOT_YET = 'not supported for a server route yet';
const agentOf = (actor) => (actor === 'user' ? undefined : actor);
const clientKey = () => `rk-${randomBytes(12).toString('hex')}`;
// A note the CLI writes to stderr. The MCP server collects it into the tool result instead (B17): its stdout is the
// JSON-RPC channel, and a note on stderr reaches no one.
const note = (c, text) => { if (Array.isArray(c.notes)) c.notes.push(text); else process.stderr.write(`waystone: ${text}\n`); };
const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// ---- shared tasks (wave 4, R-SHARE) ---------------------------------------------------------------------------

const COMPLETION_RE = /^(any|all|owner|quorum:([1-9]|[1-9][0-9]|100))$/;
const MAX_FINISH_REASON = 1000; // contract 0.4.0: a shared fail or finish reason is at most 1,000 code points
// The texts of the shared-task argument errors, one wording for the CLI and the MCP server: only the argument's name
// differs (`--max` on the CLI, `max` on MCP).
export const SHARED_TEXT = {
  max: (name) => [`${name} takes an integer from 1 to 100`, `leave ${name} out for no max`],
  completion: (name) => [`${name} takes any, all, owner or quorum:<n> with n from 1 to 100`, `leave ${name} out for any`],
  outcome: (name) => [`${name} takes completed or failed`, 'a failed finish needs a reason'],
  reasonLong: () => [`a finish reason is at most ${MAX_FINISH_REASON} characters`, 'shorten the reason'],
  // names: the shared-only arguments given; shared: how this surface asks for a shared task.
  needsShared: (names, shared) => [`${joinWords(names)} ${names.length > 1 ? 'need' : 'needs'} ${shared}`, `add ${shared} to create a shared task`],
};
export const finishReasonLong = (r) => charCount(r) > MAX_FINISH_REASON;

// The shared-task fields of `tasks create`, checked (R-SHARE-2). Returns null for a single task, else the body fields.
// --max, --completion and --blind are only for a shared task: without --shared they are usage, before anything is written.
export function sharedFields(o) {
  const extra = [['max', o.max !== undefined], ['completion', o.completion !== undefined], ['blind', !!o.blind]].filter(([, on]) => on).map(([n]) => `--${n}`);
  if (!o.shared) {
    if (extra.length) usage(...SHARED_TEXT.needsShared(extra, '--shared'));
    return null;
  }
  let max;
  if (o.max !== undefined) {
    if (!/^(?:[1-9]|[1-9][0-9]|100)$/.test(String(o.max))) usage(...SHARED_TEXT.max('--max'));
    max = Number(o.max);
  }
  if (o.completion !== undefined && !COMPLETION_RE.test(String(o.completion))) usage(...SHARED_TEXT.completion('--completion'));
  return drop({ participation: 'shared', max, completion: o.completion, blind: o.blind ? true : undefined });
}

const joinWords = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

// The body of `tasks finish` (R-SHARE-8), checked: outcome completed or failed; failed needs a reason.
// The checked body is kept on the parsed options, so the route step and the local verb read `--reason-file -` once.
const FINISH_BODY = Symbol('finish body');
export function finishBody(c) {
  const { o } = c;
  if (o[FINISH_BODY]) return o[FINISH_BODY];
  o[FINISH_BODY] = checkFinish(o);
  return o[FINISH_BODY];
}
function checkFinish(o) {
  if (o.outcome === undefined) usage('tasks finish needs --outcome completed or failed');
  if (o.outcome !== 'completed' && o.outcome !== 'failed') usage(...SHARED_TEXT.outcome('--outcome'));
  // Ruling 13: the server ignores a reason on completed, so the client neither reads nor checks nor sends one.
  if (o.outcome !== 'failed') return { outcome: o.outcome };
  const given = o.reason !== undefined || o['reason-file'] !== undefined;
  const reason = given ? checkText(textOf(o, o.reason, 'reason-file')) : undefined;
  if (!reason) usage('--outcome failed needs --reason');
  if (finishReasonLong(reason)) usage(...SHARED_TEXT.reasonLong());
  return { outcome: o.outcome, reason };
}

// ---- the route of one write ----------------------------------------------------------------------------------

function parseExplicit(value, config) {
  const m = /^([a-z0-9][a-z0-9._-]{0,63}):([a-z0-9][a-z0-9._-]{0,63})$/.exec(String(value));
  if (!m) usage(`--board takes <server>:<board>, not ${JSON.stringify(cut(String(value), 80))}`, 'for a local board use --name <board>');
  if (!config?.valid || !config.servers.has(m[1])) usage(`--board names the server ${m[1]}, which is not in a valid routing config`, 'list the server in <WAYSTONE_HOME>/routing.json');
  return { server: m[1], board: m[2] };
}

// The route of a create. Returns null (local), or { server, board, basis, remoteKey }. A failed check stays local with one
// stderr line that names it (fail closed).
function routeCreate(c, config, { label }) {
  const explicit = c.o.board;
  if (!config) {
    if (explicit !== undefined) parseExplicit(explicit, null);
    return null;
  }
  if (!config.valid) {
    if (explicit !== undefined) parseExplicit(explicit, config);
    note(c, `routing stays local: the routing config is not valid: ${config.error}`);
    return null;
  }
  const r = routeCheckout(c.env, c.cwd, config, { label });
  if (explicit !== undefined) {
    const x = parseExplicit(explicit, config);
    const project = r.key ? config.byKey.get(r.key) : null;
    // R-ROUTE-C7: a project's work goes to its own server only.
    if (project && project.server !== x.server) {
      // The MCP form has no flags: it names the `board` argument.
      if (c.surface === 'mcp') usage(`this checkout's project goes to ${project.server}, so board cannot name ${x.server}`, `pass board as ${project.server}:<board>, or leave out board`);
      usage(`this checkout's project goes to ${project.server}, so --board cannot name ${x.server}`, `use --board ${project.server}:<board>, or leave out --board`);
    }
    return { server: x.server, board: x.board, basis: 'explicit', remoteKey: null };
  }
  if (r.failed) {
    note(c, `routing stays local (${r.reason}): ${r.detail}`);
    return null;
  }
  if (!r.server) return null;
  return { server: r.server, board: r.board, basis: 'project', remoteKey: r.key };
}

// The route of a write with a target: a qualified ID goes to its server and board, whatever the checkout; a plain or
// board-qualified ID is local (R-ROUTE-C8).
function routeTarget(ref, config) {
  const m = QUALIFIED_RE.exec(String(ref ?? ''));
  if (!m) return null;
  if (!config?.valid || !config.servers.has(m[1])) usage(`${m[1]}:${m[2]}:${m[3]} names the server ${m[1]}, which is not in a valid routing config`, 'list the server in <WAYSTONE_HOME>/routing.json');
  return { server: m[1], board: m[2], basis: 'target', remoteKey: null, target: m[3] };
}

// IDs a routed write names besides its target (--needs, tasks needs): qualified, on the write's own server.
function serverIds(list, server) {
  return list.map((v) => {
    const m = QUALIFIED_RE.exec(String(v));
    if (!m || m[1] !== server) usage(`a routed write names other messages by <server>:<board>:<id> on ${server}, not ${JSON.stringify(cut(String(v), 80))}`, 'a plain id is a local message');
    return { ref: v, id: m[3] };
  });
}

// The proof items of a routed card or complete: no file upload yet.
function routedProof(o) {
  if (o.run?.length || o['proof-file']?.length) usage(`--run and --proof-file are ${NOT_YET}`, 'add proof with --url, or --proof with a url, note or command item');
  const items = (o.url ?? []).map((url) => ({ kind: 'url', url }));
  for (const s of o.proof ?? []) {
    // The MCP tool passes items as objects; the CLI as JSON text.
    const j = typeof s === 'string' ? jparse(s, undefined) : s;
    if (j === undefined || j === null || typeof j !== 'object' || Array.isArray(j)) usage(typeof s === 'string' ? '--proof is not valid JSON' : 'a proof item must be an object');
    if (j.kind === 'file') usage(`a file proof item is ${NOT_YET}`);
    const { verified: _v, ...rest } = j;
    items.push(rest);
  }
  return items;
}

// ---- the ops of each verb -------------------------------------------------------------------------------------

function messageBody(c, positional) {
  const { o } = c;
  if (o.attach?.length) usage(`--attach is ${NOT_YET}`);
  if (o.attachments?.length) usage(`attachments are ${NOT_YET}`); // the MCP form
  let text;
  let blocks;
  if (o.schema !== undefined) {
    const data = jparse(positional, undefined);
    if (data === undefined) usage('with --schema, give the block data as JSON after the channel or id');
    parseSchemaRef(o.schema);
    blocks = [{ schema: o.schema, data }];
    text = o.file === undefined ? '' : readText(o.file);
  } else text = textOf(o, positional);
  // The MCP form: blocks as [{schema, data}], labels as an object.
  if (Array.isArray(o.blocks) && o.blocks.length) {
    for (const blk of o.blocks) { if (blk === null || typeof blk !== 'object' || Array.isArray(blk)) usage('a block must be an object {schema, data}'); parseSchemaRef(blk.schema); }
    blocks = o.blocks.map((blk) => ({ schema: blk.schema, data: blk.data }));
  }
  text = checkText(text);
  if (!text && !blocks) usage('a message needs text, a block or an attachment');
  const labels = checkLabels(o.labels ?? kv(o.label));
  return drop({ text, labels: Object.keys(labels).length ? labels : undefined, blocks });
}

const idemOf = (c) => (c.o['idempotency-key'] !== undefined ? checkIdemKey(c.o['idempotency-key']) : clientKey());
const creds = (o) => drop({ epoch: int('epoch', o.epoch), token: o.token });

// Each builder returns { route, ops: [{ op, target?, body, key, proposes?, names?, leaseMs?, dependsOnPrev?, holder? }], ref }
// where route is null for a local write. label: the board label of a create.
const BUILD = {
  post(c, config) {
    const labels = c.o.labels ?? kv(c.o.label);
    const route = routeCreate(c, config, { label: labels.board });
    if (!route) return null;
    const body = messageBody(c, c.pos[1]);
    const id = newId(clock(c.env)());
    return { route, ops: [{ op: 'message.post', body: { id, channel: checkChannel(c.pos[0]), ...body }, key: idemOf(c), proposes: id }], id };
  },
  reply(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    const body = messageBody(c, c.pos[1]);
    const id = newId(clock(c.env)());
    return { route, ops: [{ op: 'message.reply', target: route.target, body: { id, ...body }, key: idemOf(c), proposes: id, names: [route.target] }], id };
  },
  edit(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    const text = checkText(textOf(c.o, c.pos[1]), { required: true });
    return { route, ops: [{ op: 'message.edit', target: route.target, body: drop({ text, ifRevision: int('if-revision', c.o['if-revision']) }), key: clientKey(), names: [route.target] }] };
  },
  delete(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    return { route, ops: [{ op: 'message.delete', target: route.target, body: drop({ ifRevision: int('if-revision', c.o['if-revision']) }), key: clientKey(), names: [route.target] }] };
  },
  react(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    return { route, ops: [{ op: 'message.react', target: route.target, body: drop({ emoji: c.pos[1], remove: c.o.remove ? true : undefined }), key: clientKey(), names: [route.target] }] };
  },
  label(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    const set = checkLabels(kv(c.pos.slice(1)));
    const body = drop({ set: Object.keys(set).length ? set : undefined, unset: c.o.unset?.length ? c.o.unset : undefined, if: c.o.if?.length ? kv(c.o.if) : undefined, ifUnset: c.o['if-unset']?.length ? c.o['if-unset'] : undefined });
    return { route, ops: [{ op: 'message.label', target: route.target, body, key: clientKey(), names: [route.target] }] };
  },
  resolve(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    const answer = textOf(c.o, c.o.answer, 'answer-file');
    resolveArgs({ actor: c.actor.actor, explicit: c.actor.explicit }, { answer, dismiss: !!c.o.dismiss, note: c.o.note });
    const body = c.o.dismiss ? drop({ dismiss: true, note: c.o.note }) : { answer };
    return { route, ops: [{ op: 'message.resolve', target: route.target, body, key: idemOf(c), names: [route.target] }] };
  },
  card(c, config) {
    const labels = checkLabels(kv(c.o.label));
    const route = routeCreate(c, config, { label: kv(c.o.label).board });
    if (!route) return null;
    const { o } = c;
    const isSource = o.source !== undefined || o['source-ref'] !== undefined;
    if (isSource && (o.source === undefined || o['source-ref'] === undefined)) usage('--source and --source-ref go together');
    if (isSource && o['idempotency-key'] !== undefined) usage('a source card is keyed by --source and --source-ref; leave out --idempotency-key');
    const base = cardOpts(c);
    const proof = routedProof(o);
    const slug = repoSlug(c.env, { path: o.repo });
    if (c.pos[0] === undefined) needRepo(slug);
    // The card's own checks, without the proof: a routed proof item is the server's to check (it has no local summary).
    const data = cardData({ ...base, proof: [] });
    const id = newId(clock(c.env)());
    const body = drop({
      id, channel: c.pos[0] === undefined ? undefined : checkChannel(c.pos[0]), status: data.status, asked: data.asked, did: data.did,
      question: data.ask?.question, options: data.ask?.options, recommendation: data.ask?.recommendation, kind: data.ask ? data.ask.kind : undefined,
      next: data.next, proof: proof.length ? proof : undefined, repo: slug ?? undefined, repoPath: data.repoPath, branch: data.branch, run: data.run, task: data.task,
      source: isSource ? o.source : undefined, sourceRef: isSource ? o['source-ref'] : undefined,
      labels: Object.keys(labels).length ? labels : undefined,
    });
    // A source write always gets a client-made key (brief "Keys").
    return { route, ops: [{ op: 'card.write', body, key: isSource ? clientKey() : idemOf(c), proposes: id }], id };
  },
  'card close'(c, config) {
    const route = routeCreate(c, config, {});
    if (!route) return null;
    const { o } = c;
    if (o.source === undefined || o['source-ref'] === undefined) usage('card close needs --source and --source-ref');
    if (o.answer !== undefined && o.note !== undefined) usage('give --answer or --note, not both');
    return { route, ops: [{ op: 'card.close', body: drop({ source: o.source, sourceRef: o['source-ref'], answer: o.answer, note: o.note }), key: clientKey() }] };
  },
  'schemas create'(c, config) {
    const route = routeCreate(c, config, {});
    if (!route) return null;
    if (c.o.file === undefined) usage('schemas create needs --file');
    parseSchemaRef(c.pos[0]);
    const definition = jparse(readText(c.o.file), undefined);
    if (definition === undefined || definition === null || typeof definition !== 'object' || Array.isArray(definition)) usage('the schema file is not valid JSON');
    return { route, ops: [{ op: 'schema.create', body: drop({ schema: c.pos[0], definition, description: c.o.description }), key: clientKey() }] };
  },
  'tasks create'(c, config) {
    const { o } = c;
    const qualified = QUALIFIED_RE.test(String(c.pos[0]));
    const route = qualified ? routeTarget(c.pos[0], config) : MESSAGE_ID_RE.test(String(c.pos[0])) ? null : routeCreate(c, config, { label: (o.labels ?? kv(o.label)).board });
    if (!route) return null;
    const needs = serverIds(o.needs ?? [], route.server);
    const slug = repoSlug(c.env, { path: o.repo });
    const labels = checkLabels({ ...(o.labels ?? kv(o.label)), ...(slug ? { repo: slug } : {}) });
    const leaseMs = lease(o);
    const common = drop({ needs: needs.length ? needs.map((n) => n.ref) : undefined, for: o.for, labels: Object.keys(labels).length ? labels : undefined, requireVerified: o['require-verified'] ? true : undefined });
    const shared = sharedFields(o) ?? {};
    const key = idemOf(c);
    const names = needs.map((n) => n.id);
    let id;
    let first;
    if (qualified) {
      id = route.target;
      first = { op: 'task.create', body: { root: id, ...common, ...shared }, key, names: [id, ...names] };
    } else {
      id = newId(clock(c.env)());
      first = { op: 'task.create', body: drop({ id, channel: checkChannel(c.pos[0]), text: checkText(textOf(o, c.pos[1])), ...common, ...shared }), key, proposes: id, names };
    }
    const ops = [first];
    // --claim on a shared task joins it (R-SHARE-2, R-SHARE-4): a join op, held for shared-tasks as the create is.
    const isShared = shared.participation === 'shared';
    const follow = isShared ? 'join' : 'claim';
    if (o.claim) ops.push({ op: `task.${follow}`, target: id, body: drop({ leaseMs }), key: o['idempotency-key'] !== undefined && key.length <= 122 ? `${key}:${follow}` : clientKey(), dependsOnPrev: true, leaseMs, names: [id] });
    return { route, ops, id, shared: isShared };
  },
  'tasks claim'(c, config) {
    const { o } = c;
    if (c.pos[0] && o.ready) usage('give a task id or --ready, not both');
    if (!c.pos[0] && !o.ready) usage('tasks claim needs a task id or --ready <channel>');
    const leaseMs = lease(o);
    if (c.pos[0]) {
      const route = routeTarget(c.pos[0], config);
      if (!route) return null;
      return { route, ops: [{ op: 'task.claim', target: route.target, body: drop({ leaseMs }), key: idemOf(c), leaseMs, names: [route.target] }] };
    }
    const route = routeCreate(c, config, {});
    if (!route) return null;
    if (o.wait !== undefined) usage(`--wait is ${NOT_YET}`);
    const labels = o.labels ?? kv(o.label);
    return { route, ops: [{ op: 'task.claimReady', body: drop({ channel: o.ready, labels: Object.keys(labels).length ? labels : undefined, from: o.from, leaseMs }), key: idemOf(c), leaseMs }] };
  },
  // R-SHARE-4: a join by the task's qualified ID. It takes a lease like a claim and never carries credentials.
  'tasks join'(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    const leaseMs = lease(c.o);
    return { route, ops: [{ op: 'task.join', target: route.target, body: drop({ leaseMs }), key: idemOf(c), leaseMs, names: [route.target] }] };
  },
  // R-SHARE-8: an owner operation, not a holder one, so no epoch or token is filled in.
  'tasks finish'(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    return { route, ops: [{ op: 'task.finish', target: route.target, body: finishBody(c), key: idemOf(c), names: [route.target] }] };
  },
  'tasks renew': (c, config) => holderOp(c, config, 'task.renew', (o) => drop({ leaseMs: lease(o) }), true),
  'tasks release': (c, config) => holderOp(c, config, 'task.release', () => ({})),
  'tasks complete': (c, config) => holderOp(c, config, 'task.complete', (o) => drop({ result: textOf(o, c.pos[1], 'result-file'), proof: routedProof(o) })),
  'tasks fail': (c, config) => holderOp(c, config, 'task.fail', (o) => ({ reason: checkText(textOf(o, c.pos[1], 'reason-file'), { required: true }) })),
  'tasks block': (c, config) => holderOp(c, config, 'task.block', (o) => drop({ reason: checkText(textOf(o, c.pos[1], 'reason-file'), { required: true }), kind: o.kind })),
  'tasks unblock': (c, config) => plainTaskOp(c, config, 'task.unblock', () => ({})),
  'tasks reopen': (c, config) => plainTaskOp(c, config, 'task.reopen', () => ({})),
  'tasks cancel': (c, config) => plainTaskOp(c, config, 'task.cancel', (o) => ({ reason: checkText(textOf(o, c.pos[1], 'reason-file'), { required: true }) })),
  'tasks assign': (c, config) => plainTaskOp(c, config, 'task.assign', (o) => {
    if (!!o.none === (c.pos[1] !== undefined)) usage('give a profile or --none');
    return { for: o.none ? null : c.pos[1] };
  }),
  'tasks needs'(c, config) {
    const route = routeTarget(c.pos[0], config);
    if (!route) return null;
    if (!!c.o.none === (c.pos.length > 1)) usage('give ids or --none');
    const needs = c.o.none ? [] : serverIds(c.pos.slice(1), route.server);
    return { route, ops: [{ op: 'task.needs', target: route.target, body: { needs: needs.map((n) => n.ref) }, key: clientKey(), names: [route.target, ...needs.map((n) => n.id)] }] };
  },
};

function plainTaskOp(c, config, op, bodyOf) {
  const route = routeTarget(c.pos[0], config);
  if (!route) return null;
  return { route, ops: [{ op, target: route.target, body: bodyOf(c.o), key: idemOf(c), names: [route.target] }] };
}

// A holder op: --epoch and --token win; else the held claim of this agent (filled in at enqueue); else the server's own
// record of the actor's claim (R-CLAIM-6).
function holderOp(c, config, op, bodyOf, isRenew = false) {
  const route = routeTarget(c.pos[0], config);
  if (!route) return null;
  const leaseMs = isRenew ? lease(c.o) : undefined;
  return { route, ops: [{ op, target: route.target, body: { ...bodyOf(c.o), ...creds(c.o) }, key: idemOf(c), names: [route.target], holder: true, leaseMs }] };
}

// ---- the write ------------------------------------------------------------------------------------------------

const UNSUPPORTED = { 'tasks run': true };

// Route one write verb, or return null when it stays local. c: { key, o, pos, env, cwd, actor: { actor, explicit } }.
// Returns { result, exit } when the write went to a server's outbox.
export async function routeWrite(c) {
  const routed = await routeOne(c);
  if (routed) return routed;
  // A shared-task write that stays local runs in the local engine (follow-ups Part C). Its flags are checked here, before
  // any local store opens, as for a routed one (R-PREC-1).
  if (c.key === 'tasks create') sharedFields(c.o);
  if (c.key === 'tasks finish') finishBody(c);
  return null;
}

// The MCP server's route step (Part B): the CLI's routing and builders; tools.mjs checks its own arguments.
// c gains surface 'mcp', notes (an array) and mcp: { deadline }. Returns { result, exit } or null for a local write.
export const routeMcp = (c) => routeOne(c);

async function routeOne(c) {
  const kind = ROUTING[c.key];
  if (!kind || kind === 'local' || kind === 'outbox') return null;
  const config = loadRouting(c.env);
  if (UNSUPPORTED[c.key]) {
    const ref = c.pos[0];
    if (QUALIFIED_RE.test(String(ref ?? ''))) usage(`${c.key} is ${NOT_YET}`);
    if (c.key === 'tasks run' && c.o.ready && config?.valid) {
      const r = routeCheckout(c.env, c.cwd, config, {});
      if (r.server) usage(`${c.key} is ${NOT_YET}`);
    }
    return null;
  }
  if (!config && c.o.board === undefined && !QUALIFIED_RE.test(String(c.pos[0] ?? ''))) return null;
  const plan = BUILD[c.key](c, config);
  if (!plan) return null;
  if (c.o.name !== undefined) {
    if (c.surface === 'mcp') usage(`board ${cut(String(c.o.name), 64)} picks a local board; a routed write goes to its server board`, 'leave out board, or pass board as <server>:<board>');
    usage('--name picks a local board; a routed write goes to its server board', 'leave out --name');
  }
  return sendWrite(c, config, plan);
}

// The MCP server (R10) commits the ops in arrival order, then lets the next message run (c.mcp.release) while this
// write waits for its server: one send at a time for each server, and sends to different servers at the same time.
// The deadline starts when this write's turn comes.
async function sendWrite(c, config, plan) {
  const ids = enqueueWrite(c, config, plan);
  // Review r1: the ops are committed, so a store error from here on must not read as a write that failed. A retry with
  // no key would queue the op again. The result says queued, exit 0; the store's reason goes in detail (and on stderr).
  const after = async (deadline) => {
    try {
      return await finishWrite(c, plan, ids, deadline);
    } catch (e) {
      const why = storeReason(e);
      if (!why) throw e;
      const out = committedResult(plan, ids, why);
      if (!c.mcp) process.stderr.write(`waystone: ${out.result.op}: ${out.result.detail}\n`);
      return out;
    }
  };
  if (!c.mcp) return after(null);
  c.mcp.release();
  return c.mcp.serialize(plan.route.server, () => after(Date.now() + c.mcp.budgetMs));
}

function committedResult(plan, ids, why) {
  const { server, board } = plan.route;
  const op = plan.ops[0];
  const id = op.proposes ?? op.target ?? plan.id ?? null;
  const result = {
    ref: id ? `${server}:${board}:${id}` : null, where: `${server}:${board}`, state: 'queued', op: ids[0], reason: null,
    detail: `the op is in the outbox, but its state could not be read after the commit (${why}); waystone sync sends it, and waystone outbox shows it`,
  };
  if (ids.length > 1) result.ops = ids;
  return { result, exit: 0 };
}

// The ops are committed, with their keys, before any request (R-SYNC-C2).
function enqueueWrite(c, config, plan) {
  const home = waystoneHome(c.env);
  const { server, board } = plan.route;
  reconcileStores(home, config);
  const agent = agentOf(c.actor.actor);
  const ids = [];
  const store = openServerStore(home, server);
  try {
    store.tx(() => {
      for (const op of plan.ops) {
        const dependsOn = new Set();
        if (op.dependsOnPrev && ids.length) dependsOn.add(ids.at(-1));
        // R-SYNC-C6: an op that names a queued create's proposed ID depends on that create.
        for (const n of op.names ?? []) { const p = proposerOf(store, n); if (p) dependsOn.add(p); }
        const body = { ...op.body };
        if (op.holder && body.epoch === undefined && body.token === undefined) {
          const held = heldClaim(store, board, op.target, agent);
          if (held) { body.epoch = held.epoch; body.token = held.token; } else {
            const q = claimOpOf(store, board, op.target, agent);
            if (q) dependsOn.add(q);
          }
        }
        const ref = op.proposes ? `${server}:${board}:${op.proposes}` : op.target ? `${server}:${board}:${op.target}` : null;
        const j = enqueue(store, { op: op.op, board, ...(op.target ? { target: op.target } : {}), idempotencyKey: op.key, ...(agent ? { agent } : {}), body }, {
          remoteKey: plan.route.remoteKey, basis: plan.route.basis, dependsOn: [...dependsOn], ref, names: op.names ?? [], proposes: op.proposes ?? null, leaseMs: op.leaseMs ?? null, env: c.env,
        });
        ids.push(j.id);
      }
    });
  } finally { store.close(); }
  return ids;
}

async function finishWrite(c, plan, ids, deadline) {
  const home = waystoneHome(c.env);
  const { server, board } = plan.route;
  // The MCP server (R10, R13): one deadline for the write, and no token mark from a process that may not see the variable.
  const sink = c.mcp ? c.mcp.outcomesOf(server) : null;
  const sent = await sendOutbox({ home, server, env: c.env, mode: 'write', own: ids, deadline, tokenMark: !c.mcp, sink });
  // MCP (R10): an earlier write's send may have taken this write's ops, which were already committed. Their outcomes
  // are in the process's sink for this server.
  let entry = sent;
  if (sink) {
    const mine = new Map();
    for (const id of ids) { if (sink.has(id)) { mine.set(id, sink.get(id)); sink.delete(id); } }
    entry = { outcomes: mine, reason: sent.reason, detail: sent.detail };
  }
  const out = writeResult({ home, server, board, ids, entry, plan });
  // R-SHARE-2, R-IDEM-8: a create from a root that is already a single task returns that task. Say so.
  if (plan.shared && out.result.state === 'sent' && out.result.task && out.result.task.participation !== 'shared') {
    out.result.notShared = true;
    note(c, `${out.result.ref} was already a single task; it is not shared`);
  }
  // G18: a write that reached the server (an op-level result in a 200 batch) pulls its own board once, bounded. It
  // never changes the write's result, its JSON, its line or its exit code: a failure shows only in the copy's status.
  // R10: no pull after a routed MCP write; the next `sync` pulls.
  if (!c.mcp && ids.some((id) => ['sent', 'refused', 'attention'].includes(entry.outcomes.get(id)?.state))) {
    try { await pullServer({ home, name: server, env: c.env, mode: 'write', sent, board }); } catch { /* the copy keeps its status */ }
  }
  return out;
}

// The routed write result (brief "A write result"): the server's result for a sent write, else where it waits and why.
function writeResult({ home, server, board, ids, entry, plan }) {
  const where = `${server}:${board}`;
  const store = openServerStore(home, server);
  const states = [];
  try {
    for (const id of ids) {
      const row = store.get('SELECT * FROM ops WHERE id = ?', id);
      const oc = entry.outcomes.get(id);
      const state = row?.state ?? oc?.state ?? 'sent';
      const reason = state === 'sent' ? null : oc?.reason ?? row?.reason ?? entry.reason ?? null;
      const detail = state === 'sent' ? null : oc?.detail ?? row?.detail ?? (reason === entry.reason ? entry.detail : null) ?? null;
      states.push({ id, ref: row?.ref ?? null, state, reason, detail, result: oc?.result ?? null });
    }
  } finally { store.close(); }
  const first = states[0];
  const ref = first.ref ?? (plan.id ? `${server}:${board}:${plan.id}` : null);
  const open = states.find((s) => s.state !== 'sent');
  if (!open) {
    const merged = Object.assign({}, ...states.map((s) => s.result ?? {}));
    const result = { ...merged, ref: merged.ref ?? ref, where, state: 'sent', op: first.id };
    if (ids.length > 1) result.ops = ids;
    return { result, exit: 0 };
  }
  const result = { ref, where, state: open.state, op: first.id, reason: open.reason, detail: open.detail ?? defaultDetail(server, open.reason) };
  if (ids.length > 1) result.ops = ids;
  return { result, exit: open.state === 'refused' ? 1 : 0 };
}

function defaultDetail(server, reason) {
  if (!reason) return null;
  if (reason === 'unreachable' || reason === 'backoff') return `${server} did not answer`;
  if (reason === 'locked') return `another waystone process is sending to ${server}`;
  if (reason === 'dependency') return 'it waits on an earlier op in the outbox';
  return null;
}

export const writeLine = (r) => `${r.ref ?? '-'} → ${r.where} (${r.state}${r.reason ? `: ${r.reason}` : ''})`;

// ---- sync and outbox ------------------------------------------------------------------------------------------

export async function runSync(c) {
  const home = waystoneHome(c.env);
  const config = loadRouting(c.env);
  if (config && !config.valid) process.stderr.write(`waystone: routing stays local: the routing config is not valid: ${config.error}\n`);
  const names = config?.valid ? [...config.servers.keys()] : [];
  if (c.o.server !== undefined && !names.includes(c.o.server)) usage(`no server named ${JSON.stringify(cut(String(c.o.server), 64))} in a valid routing config`);
  reconcileStores(home, config);
  const todo = c.o.server !== undefined ? [c.o.server] : names;
  // R-ROUTE-C9: each server at the same time, each with its own time-out; one that is down delays no other. Each sends
  // its outbox, releases the send lock, then pulls its synced boards under the copy's own lease (G19).
  const mode = c.o.now ? 'now' : 'sync';
  const servers = await Promise.all(todo.map(async (name) => {
    const s = await sendOutbox({ home, server: name, env: c.env, mode });
    // I5: an error in one server's pull (a copy.db that is too new, corrupt, busy or on a full disk) costs that server
    // its pull only. Its send result and every other server's stay.
    try {
      s.pulled = await pullServer({ home, name, env: c.env, mode, sent: s });
    } catch (e) {
      s.pulled = { boards: [], inbox: 'unreadable' };
      const why = storeReason(e) ?? (typeof e?.code === 'string' && /^[a-z_]{1,40}$/.test(e.code) ? e.code : 'internal');
      process.stderr.write(`waystone: the local copy of ${name} could not be used (${why}); its pull was skipped\n`);
    }
    return s;
  }));
  return { servers };
}

// R2-N3, A9, R26: the code of a store failure. A node:sqlite error names its SQLite result code (busy 5, corrupt 11 or
// not a database 26, full 13), also when openPrivateStore wrapped it. A transaction that cannot start because another
// process holds the file is store_unwritable, "the store is busy" (store.mjs tx): that one is store_busy too. null for
// anything else.
const SQLITE = { 5: 'store_busy', 11: 'store_corrupt', 13: 'disk_full', 26: 'store_corrupt' };
export function storeReason(e) {
  if (Number.isInteger(e?.errcode) && SQLITE[e.errcode & 0xff]) return SQLITE[e.errcode & 0xff];
  if (e?.code === 'store_unwritable' && /\bbusy\b/.test(String(e.message))) return 'store_busy';
  return null;
}

// G23: a pull that could not reach its server, or whose copy could not be used, fails the sync, as a send does. Board
// statuses do not.
export const syncExit = (r) => (r.servers.some((s) => s.error || s.refused > 0 || s.pulled?.inbox === 'unreachable' || s.pulled?.inbox === 'unreadable') ? 1 : 0);
function pulledText(p) {
  if (!p) return '';
  const counts = new Map();
  for (const b of p.boards) counts.set(b.status, (counts.get(b.status) ?? 0) + 1);
  const parts = [...counts].map(([k, n]) => `${k} ${n}`);
  return `pulled ${p.boards.length} board${p.boards.length === 1 ? '' : 's'}${parts.length ? `; ${parts.join(', ')}` : ''}; inbox ${p.inbox}`;
}
export const syncText = (r) => (r.servers.length ? r.servers.map((s) => `${s.name}: sent ${s.sent}, replayed ${s.replayed}, refused ${s.refused}, attention ${s.attention}, expired ${s.expired}, queued ${s.queued}${s.error ? `; error: ${s.error}` : ''}${s.pulled ? `\n${s.name}: ${pulledText(s.pulled)}` : ''}`).join('\n') : 'no servers in the routing config');

export function runOutbox(c) {
  if (c.o.server !== undefined && !SERVER_NAME_RE.test(String(c.o.server))) usage('--server takes a server name');
  return { ops: listOps(waystoneHome(c.env), c.o.server, loadRouting(c.env)) };
}
export const outboxText = (r) => (r.ops.length ? r.ops.map((o) => `${o.id} ${o.server}:${o.board} ${o.op} ${o.state}${o.reason ? `: ${o.reason}` : ''}${o.ref ? ` ${o.ref}` : ''}`).join('\n') : 'the outbox is empty');

function onOp(c, fn) {
  const home = waystoneHome(c.env);
  reconcileStores(home, loadRouting(c.env));
  const at = findOp(home, c.pos[0], c.o.server);
  if (!at) usage(`no op ${JSON.stringify(cut(String(c.pos[0]), 64))} waits in the outbox`, 'waystone outbox lists the ops');
  const store = openServerStore(home, at.name);
  try { return { op: fn(store) }; } finally { store.close(); }
}

export const runRetry = (c) => onOp(c, (s) => retryOp(s, c.pos[0], c.env, loadRouting(c.env)));

export function runDrop(c) {
  if (c.ctx.actor !== 'user' && !c.ctx.explicit) fail('as_required', `${c.ctx.actor} cannot drop an op without saying so`, 'pass --as user, or --as <profile>, to drop an op on purpose');
  return onOp(c, (s) => dropOp(s, c.pos[0]));
}

// ---- brief and inbox ------------------------------------------------------------------------------------------

// The keys brief --json gains (brief "Output"): routing when routing.json exists, servers when it exists or a server store
// does. Mark lines join `warnings`. Reads only: no network, no rename.
export function routingBrief(env, cwd, warnings) {
  const home = waystoneHome(env);
  const config = loadRouting(env);
  const out = {};
  if (config) {
    if (!config.valid) {
      out.routing = { valid: false, error: config.error, key: null, server: null, board: null, reason: 'invalid_config' };
      warnings.push(`the routing config is not valid, so every write stays local: ${config.error}`);
    } else {
      // routing describes the checkout, not the last write: a bad board label shows only in that write's stderr line.
      const r = routeCheckout(env, cwd, config, {});
      const project = r.key ? config.byKey.get(r.key) : null;
      out.routing = { valid: true, error: null, key: r.key, server: project?.server ?? null, board: r.board, reason: r.reason };
      if (r.failed) warnings.push(`writes from this checkout stay local: ${r.detail}`);
    }
  }
  const servers = withCopy(env, serversView(home, config));
  if (config || servers.length) {
    out.servers = servers;
    for (const s of servers) warnings.push(...s.texts);
  }
  return out;
}

// Each server view gains `copy` (G23): null with no copy.db, else { syncedAt, age, boards }. Reads only.
function withCopy(env, servers) {
  for (const s of servers) s.copy = copyView(env, s.name);
  return servers;
}

// The server items that inbox and brief add after the local ones, when routing exists (G16, the W2-1 precedent): each
// server's copied items in the server's order. Offline.
export function serverItems(env) {
  const home = waystoneHome(env);
  const config = loadRouting(env);
  if (!config && !serversView(home, config).length) return [];
  return serverInboxItems(env, config);
}

// brief: one line for each server with a copy, kept above the warnings so the line cap never drops it (C49).
export function briefCopyLines(b, env) {
  const now = clock(env)();
  const L = [];
  for (const s of b.servers ?? []) {
    if (!s.copy) continue;
    const why = [];
    if (s.marks.some((m) => BLOCKING.includes(m.kind))) why.push('marked');
    if (s.marks.some((m) => m.kind === 'token')) why.push('token');
    if (s.backoffUntil && s.backoffUntil > now) why.push('backoff');
    const age = s.copy.unreadable ? 'unreadable (a newer waystone wrote it)' : s.copy.syncedAt ? `synced ${s.copy.age}` : 'not synced yet';
    L.push(`copy of ${s.name}: ${age}${why.length ? `; using the copy (${why.join(', ')})` : ''}`);
  }
  return L;
}

export function briefRoutingText(b) {
  const L = [];
  if (b.routing) {
    const r = b.routing;
    L.push(!r.valid ? 'routing: the config is not valid; every write stays local'
      : r.server && r.board && !r.reason ? `routing: ${r.key} → ${r.server}:${r.board}`
        : `routing: ${r.key ?? 'no remote key'} stays local${r.reason ? ` (${r.reason})` : ''}`);
  }
  for (const s of b.servers ?? []) {
    const { queued, refused, attention, expired } = s.counts;
    if (queued || refused || attention || expired) L.push(`server ${s.name}: ${queued} queued, ${refused} refused, ${attention} attention, ${expired} expired`);
    for (const o of s.ops.slice(0, 5)) L.push(`  ${o.state}${o.reason ? `: ${o.reason}` : ''} ${o.id} ${o.op}${o.ref ? ` ${o.ref}` : ''}`);
  }
  return L;
}

// inbox: one line for each marked server first (R-VER-C3).
export function inboxServers(env) {
  const home = waystoneHome(env);
  const config = loadRouting(env);
  const servers = withCopy(env, serversView(home, config));
  if (!config && !servers.length) return null;
  return servers;
}
export const serverLines = (servers) => (servers ?? []).filter((s) => s.texts.length).map((s) => `${s.name}: ${s.texts.map((t) => t.slice(s.name.length + 2)).join('; ')}`);

