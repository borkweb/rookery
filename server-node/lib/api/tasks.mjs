// tasks.mjs — the task endpoints (R-TASK-2 to R-TASK-8, R-CLAIM, R-LEASE, R-NEEDS, R-PROOF on complete) and the
// shared-task endpoints and branches (R-SHARE, lib/shared.mjs). Each write runs its checks and its changes in one BEGIN
// IMMEDIATE transaction (ops.mjs), so claim, claim-ready, join and complete are each one atomic step (R-CLAIM-2,
// R-CLAIM-7, R-PROOF-10, R-SHARE-12).
import { checkLabelCap, hasLabel, labelSql, pairId, setLabels } from '../labels.mjs';
import { iso } from '../clock.mjs';
import { fail, usage } from '../errors.mjs';
import { nextTail, pageBudget, pageStart, pageToken } from '../pages.mjs';
import { cursorOf, emit, idTaken, MESSAGE_ID_RE, messageOf, messageRow, permissionsOf, qualify, visibleRow } from '../model.mjs';
import { machineOf, MAX_ATTACHMENTS, prepareProof, checkProofList } from '../proof.mjs';
import {
  ACTOR_RE, assertClaimable, assertHolder, assertNotFinished, assertTaskOwner, checkNeeds, claimInTx, clampLease, endClaim,
  MAX_NEEDS, needTask, parseNeeds, qualifiedNeeds, readiness, readyWaiters, rootView, setState, storeNeeds, taskEvent, taskOf,
  taskRow, viewMessage, waiterBoards,
} from '../tasks.mjs';
import {
  stateSql, stateSqlParams, addResult, assertJoinable, COMPLETION_RE, endPart, finishShared, hideReply, holderPart, isShared, joinInTx, resultPayload,
  roundResults, settle, SHARED_REASON_MAX, stopAll,
} from '../shared.mjs';
import { addFileRefs, resolveAttachments } from './files.mjs';
import { CHANNEL_FILTER_RE, checkAttachments, checkCallerLabels, checkChannel, checkText, insertMessage, LABEL_KEY_RE, parsePathId } from './messages.mjs';

const STATES = new Set(['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled']);
const REPO_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REF_RE = /^(([a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9][a-z0-9._-]{0,63}:)?msg_[0-9a-z]{8,64}$/;
const POSITIVE_RE = /^[1-9][0-9]{0,15}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// The most label conditions of one claim-ready (see the README, "Resource bounds").
export const MAX_CONDITIONS = 64;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const bool = (v, name) => {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') usage(`${name} must be true or false`);
  return v;
};

// R-TIME-2: an integer number of milliseconds.
function leaseArg(v) {
  if (v === undefined || v === null) return undefined;
  if (!Number.isInteger(v) || v < 0) usage('leaseMs must be an integer number of milliseconds', 'send leaseMs as an integer, such as 1800000');
  return v;
}

function credsArg(b) {
  const c = {};
  if (b.epoch !== undefined && b.epoch !== null) {
    if (!Number.isInteger(b.epoch) || b.epoch < 0) usage('epoch must be an integer of at least 0');
    c.epoch = b.epoch;
  }
  if (b.token !== undefined && b.token !== null) {
    if (typeof b.token !== 'string' || b.token.length > 128) usage('token must be a string of at most 128 characters');
    c.token = b.token;
  }
  return c;
}

// R-TASK-5: a non-empty reason.
function reasonArg(v) {
  const r = checkText(v);
  if (!r) usage('a reason is required', 'send reason');
  return r;
}

const codePoints = (s) => { let n = 0; for (const _ of s) n++; return n; };
// D-112: a shared fail's reason, at most SHARED_REASON_MAX code points.
function sharedReason(r) {
  const n = codePoints(r);
  if (n > SHARED_REASON_MAX) usage(`the reason has ${n.toLocaleString('en-US')} characters`, `a shared task's fail reason is at most ${SHARED_REASON_MAX.toLocaleString('en-US')} characters`);
  return r;
}

function actorArg(v, name) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !ACTOR_RE.test(v)) fail('invalid_profile', `invalid ${name} ${JSON.stringify(String(v).slice(0, 80))}`, 'a person, or <person>/<agent>');
  return v;
}

function needsArg(ctx, v, board) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) usage('needs must be a list of message references');
  if (v.length > MAX_NEEDS) usage(`${v.length} needs`, `at most ${MAX_NEEDS} needs for each task`);
  for (const r of v) if (typeof r !== 'string' || !REF_RE.test(r)) usage(`invalid need ${JSON.stringify(String(r).slice(0, 80))}`, 'a need is <id>, <board>:<id> or <server>:<board>:<id>');
  return parseNeeds(ctx, v, board);
}

const target = (ctx, input) => ({ id: parsePathId(ctx, input.params.id, ctx.board), raw: input.params.id });
const byTask = (op) => (ctx, a) => ({ kind: op, target: a.id ?? '' });
const manage = (ctx) => permissionsOf(ctx.store, ctx.board, ctx.person).manage;

// A write's result: the root and its task as stored now.
function taskResult(ctx, t, extra = {}) {
  const row = messageRow(ctx.store, t.id);
  return { status: 200, body: { ref: qualify(ctx, t.board, t.id), message: messageOf(row), task: taskOf(ctx, t), ...extra, cursor: cursorOf(ctx.store.head()) } };
}

// A claim result (R-CLAIM-1). Its idempotency record names the task, so that the end of the claim drops its token, and
// for a join the participation's epoch, so that the end of that participation drops only its own (R-SHARE-14).
function claimResult(ctx, c, status = 200) {
  return { status, body: { ...c.body, cursor: cursorOf(c.pos) }, created: { objectId: c.body.message.id, cursor: c.pos, epoch: c.epoch ?? null }, rawToken: c.token, keep: true };
}

// R-SHARE-2: participation, and with shared, max, completion and blind. Without shared those three are ignored,
// whatever their values.
function shareArgs(body) {
  const p = body.participation;
  if (p === undefined || p === null || p === 'single') return { shared: false };
  if (p !== 'shared') usage('participation is single or shared');
  let max = null;
  if (body.max !== undefined && body.max !== null) {
    if (typeof body.max !== 'number' || !Number.isInteger(body.max) || body.max < 1 || body.max > 100) usage('max must be an integer from 1 to 100', 'send max as an integer, or leave it out for no max');
    max = body.max;
  }
  let completion = 'any';
  if (body.completion !== undefined && body.completion !== null) {
    if (typeof body.completion !== 'string' || !COMPLETION_RE.test(body.completion)) usage(`invalid completion ${JSON.stringify(String(body.completion).slice(0, 40))}`, 'completion is any, all, owner, or quorum:<n> with n from 1 to 100');
    completion = body.completion;
  }
  return { shared: true, max, completion, blind: bool(body.blind, 'blind') };
}

function createArgs(ctx, body) {
  const share = shareArgs(body);
  const a = {
    share,
    claim: bool(body.claim, 'claim'),
    checkout: bool(body.checkout, 'checkout'),
    requireVerified: bool(body.requireVerified, 'requireVerified'),
    leaseMs: leaseArg(body.leaseMs),
    for: actorArg(body.for, 'for'),
    labels: checkCallerLabels(body.labels),
    needs: needsArg(ctx, body.needs, ctx.board),
  };
  if (body.root !== undefined && body.root !== null) {
    if (body.channel !== undefined || body.text !== undefined || body.id !== undefined) usage('a task from a root takes no channel, text or id', 'send root, or channel and text');
    if (typeof body.root !== 'string' || !MESSAGE_ID_RE.test(body.root)) usage('root must be a message id');
    return { ...a, root: body.root };
  }
  const channel = checkChannel(body.channel);
  const text = checkText(body.text);
  if (!text) usage('a new task needs text', 'send text');
  if (body.id !== undefined && body.id !== null && (typeof body.id !== 'string' || !MESSAGE_ID_RE.test(body.id))) usage('a proposed id matches ^msg_[0-9a-z]{8,64}$');
  return { ...a, channel, text, id: body.id ?? null };
}

const createdCursor = (ctx, id) => Number(ctx.store.get("SELECT pos FROM events WHERE message_id = ? AND type = 'task.created' ORDER BY pos LIMIT 1", id)?.pos ?? ctx.store.head());

// R-IDEM-2: a task create replays the task as stored now with its task.created cursor; one with claim: true replays
// its stored claim result.
function replayCreate(ctx, record) {
  if (record.body !== null && record.body !== undefined) {
    const body = JSON.parse(record.body);
    if (Object.hasOwn(body, 'token')) body.token = record.raw_token ?? null;
    return { status: 200, body: { ...body, replayed: true } };
  }
  const row = messageRow(ctx.store, record.object_id);
  const v = rootView(ctx, row);
  return { status: 200, body: { ref: qualify(ctx, row.board, row.id), message: v.message, task: v.task, cursor: cursorOf(Number(record.cursor)), replayed: true } };
}

function createTask(ctx, a) {
  // Task create order: proof_unverified, invalid_needs, invalid_card, then task_waiting for claim: true.
  let root = null;
  if (a.root) {
    root = visibleRow(ctx, a.root);
    if (!root || root.board !== ctx.board) fail('message_not_found', `no message ${a.root} on ${ctx.board}`, 'check the id');
    // R-IDEM-8: a root that is already a task returns that task, whatever the key.
    if (taskRow(ctx.store, root.id)) {
      const v = rootView(ctx, root);
      const pos = createdCursor(ctx, root.id);
      return { status: 200, body: { ref: qualify(ctx, ctx.board, root.id), message: v.message, task: v.task, cursor: cursorOf(pos), replayed: true }, created: { objectId: root.id, cursor: pos } };
    }
  }
  if (a.requireVerified && !ctx.state.proofPolicy.origins.includes('client')) {
    fail('proof_unverified', 'this server cannot verify a command: its proof policy has no client origin', 'create the task without requireVerified; no completion could pass it here');
  }
  if (root && (root.re || root.deleted)) fail('invalid_needs', `${root.id} is ${root.deleted ? 'deleted' : 'a reply'}`, 'a task root is a live thread root');
  checkNeeds(ctx, a.needs, root?.id ?? null);
  if (root && hasLabel(ctx.store, root.seq, 'waystone.card')) fail('invalid_card', `${root.id} is a card`, 'a card cannot become a task');
  if (a.id && idTaken(ctx.store, a.id)) fail('message_exists', `${a.id} is already in use`, 'propose another id, or leave it out');
  const allDone = a.needs.every((n) => taskRow(ctx.store, n.id)?.state === 'completed');
  const state = allDone ? 'ready' : 'waiting';
  if (a.claim && state === 'waiting') fail('task_waiting', 'the new task would wait on its needs, so it cannot be claimed', 'create it without claim, and claim it when its needs are completed');
  let id;
  if (root) {
    id = root.id;
    const set = { ...a.labels, 'board.task': state };
    const had = root.labels;
    if (Object.entries(a.labels).some(([k, v]) => had[k] !== v)) checkLabelCap({ ...had, ...set }, had);
    setLabels(ctx.store, root.seq, set);
    emit(ctx, { type: 'labels.changed', board: ctx.board, row: messageRow(ctx.store, id), payload: { set, unset: [] } });
  } else {
    id = insertMessage(ctx, { id: a.id, channel: a.channel, text: a.text, labels: { ...a.labels, 'board.task': state } }).id;
  }
  const owner = ctx.actor;
  const s = a.share;
  ctx.store.run(
    'INSERT INTO tasks (id, board, state, owner, owner_person, for_actor, lease_ms, require_verified, participation, max_part, completion, blind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, ctx.board, state, owner, ctx.person, a.for, ctx.state.limits.defaultLeaseMs, a.requireVerified ? 1 : 0,
    s.shared ? 'shared' : 'single', s.shared ? s.max : null, s.shared ? s.completion : null, s.shared && s.blind ? 1 : 0,
  );
  storeNeeds(ctx, id, a.needs);
  let t = taskRow(ctx.store, id);
  const createdPos = taskEvent(ctx, t, 'task.created', { state, needs: qualifiedNeeds(ctx, a.needs) });
  if (state === 'ready') taskEvent(ctx, t, 'task.ready');
  if (a.claim) {
    // R-SHARE-2: claim: true on a shared create joins the creator's actor.
    const c = s.shared ? joinInTx(ctx, t, { leaseMs: a.leaseMs, checkout: a.checkout }) : claimInTx(ctx, t, { leaseMs: a.leaseMs, checkout: a.checkout });
    return { ...claimResult(ctx, c, 201), created: { objectId: id, cursor: createdPos, epoch: c.epoch ?? null } };
  }
  t = taskRow(ctx.store, id);
  return { status: 201, body: { ref: qualify(ctx, ctx.board, id), message: messageOf(messageRow(ctx.store, id)), task: taskOf(ctx, t), cursor: cursorOf(ctx.store.head()) }, created: { objectId: id, cursor: createdPos } };
}

function listArgs(ctx, q) {
  const channel = q.get('channel');
  if (channel !== null && !CHANNEL_FILTER_RE.test(channel)) fail('invalid_channel', `invalid channel filter ${JSON.stringify(channel.slice(0, 80))}`, 'a channel, or a channel with a trailing / for its subtree');
  const states = q.has('state') ? q.get('state').split(',').filter((x) => x !== '') : [];
  for (const s of states) if (!STATES.has(s)) usage(`unknown state ${JSON.stringify(s.slice(0, 40))}`, `a state is one of ${[...STATES].join(', ')}`);
  const forv = q.get('for');
  if (forv !== null && !ACTOR_RE.test(forv)) fail('invalid_profile', `invalid for ${JSON.stringify(forv.slice(0, 80))}`, 'a person, or <person>/<agent>');
  const repo = q.get('repo');
  if (repo !== null && !REPO_RE.test(repo)) usage(`invalid repo ${JSON.stringify(repo.slice(0, 80))}`);
  let limit = 100;
  if (q.has('limit')) {
    if (!POSITIVE_RE.test(q.get('limit'))) usage('limit must be an integer of at least 1');
    limit = Number(q.get('limit'));
  }
  limit = Math.min(limit, ctx.state.limits.maxPageSize);
  const before = q.has('before') ? { id: parsePathId(ctx, q.get('before'), ctx.board), raw: q.get('before') } : null;
  const a = { channel, states: [...new Set(states)], for: forv, repo, limit, before };
  // R-BOUND-2: after takes a next of this list, on this board with the same filters; the last check of the step.
  a.after = q.has('after') ? pageStart(ctx.store, TASKS_KIND, listQuery(ctx, a), q.get('after')) : 0;
  return a;
}

// R-BOUND-2: a task-list token is bound to the board and the filters, as a search token is to its query.
const TASKS_KIND = 'tasks';
const listQuery = (ctx, a) => [ctx.board, a.channel, [...a.states].sort(), a.for, a.repo];

// SQL for a channel filter on the root (m), and a person-or-actor match (R-AUTH-7).
function channelSql(channel, where, params) {
  if (channel.endsWith('/')) {
    where.push('(m.channel = ? OR substr(m.channel, 1, ?) = ?)');
    params.push(channel.slice(0, -1), channel.length, channel);
  } else {
    where.push('m.channel = ?');
    params.push(channel);
  }
}
function matchSql(col, value, where, params) {
  if (value.includes('/')) {
    where.push(`${col} = ?`);
    params.push(value);
  } else {
    where.push(`(${col} = ? OR substr(${col}, 1, ?) = ?)`);
    params.push(value, value.length + 1, `${value}/`);
  }
}

function listTasks(ctx, a) {
  return ctx.store.read(() => {
    const cursor = cursorOf(ctx.store.head());
    const now = ctx.clock.now();
    const where = ['t.board = ?'];
    const params = [ctx.board];
    if (a.channel) channelSql(a.channel, where, params);
    if (a.states.length) {
      // R-TASK-7, R-SHARE-3: the state as read, so a lapsed claim counts as ready and a shared task as its lapses give.
      where.push(`${stateSql('t')} IN (${a.states.map(() => '?').join(', ')})`);
      params.push(...stateSqlParams(now), ...a.states);
    }
    if (a.for) matchSql('t.for_actor', a.for, where, params);
    if (a.repo) { where.push(labelSql('m.seq')); params.push('repo', a.repo); }
    if (a.before) {
      const b = a.before.id ? taskRow(ctx.store, a.before.id) : null;
      if (!b || b.board !== ctx.board) fail('message_not_found', `no task ${a.before.raw} on ${ctx.board}`, 'before takes a task id');
      where.push('t.seq < ?');
      params.push(Number(b.seq));
    }
    if (a.after) {
      where.push('t.seq > ?');
      params.push(a.after);
    }
    const rows = ctx.store.all(`SELECT t.id, t.seq FROM tasks t JOIN messages m ON m.id = t.id WHERE ${where.join(' AND ')} ORDER BY t.seq LIMIT ?`, ...params, a.limit + 1);
    // R-BOUND-1: the page ends at limit, or before the next entry would take the body past 4 MiB; it holds one entry.
    const tasks = [];
    const budget = pageBudget({ tasks, cursor, more: true });
    let more = rows.length > a.limit;
    let last = null;
    for (const r of rows.slice(0, a.limit)) {
      const entry = { ref: qualify(ctx, ctx.board, r.id), message: viewMessage(ctx, messageRow(ctx.store, r.id), now), task: taskOf(ctx, taskRow(ctx.store, r.id), now) };
      if (!budget.take([['tasks', entry]], nextTail(Number(r.seq)))) { more = true; break; }
      tasks.push(entry);
      last = Number(r.seq);
    }
    const body = { tasks, cursor, more };
    if (more) body.next = pageToken(ctx.store, TASKS_KIND, listQuery(ctx, a), last);
    return { status: 200, body };
  });
}

function conditionsArg(v) {
  if (v === undefined || v === null) return [];
  if (!isObject(v)) usage('labels must be an object of key to value');
  const out = Object.entries(v);
  if (out.length > MAX_CONDITIONS) usage(`${out.length} label conditions`, `at most ${MAX_CONDITIONS}`);
  for (const [k, val] of out) {
    if (!LABEL_KEY_RE.test(k)) fail('invalid_label', `invalid label key ${JSON.stringify(k.slice(0, 80))}`, 'a key matches ^[a-z0-9][a-z0-9_.-]{0,63}$');
    if (typeof val !== 'string' || Buffer.byteLength(val, 'utf8') > 256 || CONTROL.test(val)) fail('invalid_label', `invalid value in the condition on ${k}`, 'a value is at most 256 bytes of UTF-8 with no control characters');
  }
  return out;
}

// How many rows of an index range a count reads at most, at first; each round reads CANDIDATES_STEP times more.
const CANDIDATES_FIRST = 256;
const CANDIDATES_STEP = 8;

// The size of each candidate list, up to a cap: the board's ready tasks (null), and the messages that carry each label
// condition's pair (its id). Counts each list up to the cap, and raises the cap until one list is shorter than it, so
// the work is about the number of lists times the shortest list's length. Returns the lists, shortest first, with the
// shortest's exact length.
function candidateLists(ctx, kvs) {
  const lists = [null, ...kvs];
  for (let cap = CANDIDATES_FIRST; ; cap *= CANDIDATES_STEP) {
    const sized = lists.map((kv) => ({
      kv,
      n: Number((kv === null
        ? ctx.store.get("SELECT COUNT(*) AS n FROM (SELECT 1 FROM tasks INDEXED BY tasks_ready_single WHERE board = ? AND state = 'ready' AND participation = 'single' LIMIT ?)", ctx.board, cap)
        : ctx.store.get('SELECT COUNT(*) AS n FROM (SELECT 1 FROM message_labels WHERE kv = ? LIMIT ?)', kv, cap)).n),
    }));
    if (sized.some((l) => l.n < cap)) return sized.sort((x, y) => x.n - y.n);
  }
}

// R-CLAIM-7: the oldest ready single task that matches, found and claimed in one step; never a shared task (R-SHARE-5).
// tasks_ready_single holds only the board's ready single tasks, so ready shared tasks add no rows to the scan. Each label condition is a pair of
// label_values, and its messages are one range of the message_labels_kv index. The query starts from the shortest
// candidate list, the board's ready tasks or one condition's messages, and checks each candidate against the others
// with one index probe each, so a scan does not read every ready task when a condition holds for few of them.
function claimReady(ctx, a) {
  const where = ["t.board = ?", "t.state = 'ready'", "t.participation = 'single'"];
  const params = [ctx.board];
  channelSql(a.channel, where, params);
  if (a.from) matchSql('t.owner', a.from, where, params);
  // R-CLAIM-5: for is empty, this actor, or this actor's person.
  where.push('(t.for_actor IS NULL OR t.for_actor = ? OR t.for_actor = ?)');
  params.push(ctx.actor, ctx.person);
  const none = () => fail('nothing_ready', `no ready task in ${a.channel} matches`, 'create one, or wait');
  const kvs = [];
  for (const [k, v] of a.labels) {
    const kv = pairId(ctx.store, k, v);
    if (kv === undefined) none();
    kvs.push(kv);
  }
  let r;
  if (!kvs.length) {
    r = ctx.store.get(`SELECT t.id FROM tasks t INDEXED BY tasks_ready_single JOIN messages m ON m.id = t.id WHERE ${where.join(' AND ')} ORDER BY t.seq LIMIT 1`, ...params);
  } else {
    const [first, ...rest] = candidateLists(ctx, kvs);
    if (first.n === 0) none();
    const probes = rest.filter((l) => l.kv !== null).map(() => 'EXISTS (SELECT 1 FROM message_labels p WHERE p.kv = ? AND p.msg = m.seq)');
    const probeParams = rest.filter((l) => l.kv !== null).map((l) => l.kv);
    // CROSS JOIN fixes the join order, so the query starts from the shortest list.
    r = first.kv === null
      ? ctx.store.get(`SELECT t.id FROM tasks t INDEXED BY tasks_ready_single CROSS JOIN messages m WHERE m.id = t.id AND ${[...where, ...probes].join(' AND ')} ORDER BY t.seq LIMIT 1`, ...params, ...probeParams)
      : ctx.store.get(`SELECT t.id FROM message_labels d CROSS JOIN messages m CROSS JOIN tasks t WHERE d.kv = ? AND m.seq = d.msg AND t.id = m.id AND ${[...where, ...probes].join(' AND ')} ORDER BY t.seq LIMIT 1`, first.kv, ...params, ...probeParams);
  }
  if (!r) none();
  return claimResult(ctx, claimInTx(ctx, taskRow(ctx.store, r.id), a));
}

const holderBody = (b) => credsArg(b);

export const routes = [
  {
    name: 'listTasks',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/tasks$/,
    board: 'board',
    perm: 'read',
    args: (ctx, { query }) => listArgs(ctx, query),
    run: listTasks,
  },
  {
    name: 'createTask',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks$/,
    board: 'board',
    // R-PERM-3: a create with claim: true needs claim; any other needs write.
    perm: (body) => (body?.claim === true ? 'claim' : 'write'),
    body: 'json',
    idempotent: true,
    write: true,
    idem: () => ({ kind: 'task', target: '', create: true }),
    args: (ctx, { body }) => createArgs(ctx, body),
    run: createTask,
    replay: replayCreate,
  },
  {
    name: 'claimReady',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/claim-ready$/,
    board: 'board',
    perm: 'claim',
    body: 'json',
    idempotent: true,
    write: true,
    idem: (ctx, a) => ({ kind: 'claimReady', target: a.channel }),
    args(ctx, { body }) {
      if (body.channel === undefined || body.channel === null) usage('claim-ready needs a channel', 'send channel, or channel/ for a subtree');
      if (typeof body.channel !== 'string' || !CHANNEL_FILTER_RE.test(body.channel)) fail('invalid_channel', `invalid channel filter ${JSON.stringify(String(body.channel).slice(0, 80))}`, 'a channel, or a channel with a trailing / for its subtree');
      return { channel: body.channel, labels: conditionsArg(body.labels), from: actorArg(body.from, 'from'), leaseMs: leaseArg(body.leaseMs), checkout: bool(body.checkout, 'checkout') };
    },
    run: claimReady,
  },
  {
    name: 'claimTask',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/(?<id>[^/]+)\/claim$/,
    board: 'board',
    perm: 'claim',
    body: 'json?',
    idempotent: true,
    write: true,
    idem: byTask('claim'),
    args: (ctx, input) => ({ ...target(ctx, input), leaseMs: leaseArg(input.body.leaseMs), checkout: bool(input.body.checkout, 'checkout') }),
    run(ctx, a) {
      const t = needTask(ctx, a);
      // R-SHARE-4: a claim on a shared task joins it, with task_claimed where a join gets task_full.
      if (isShared(t)) {
        assertJoinable(ctx, t, { claim: true });
        return claimResult(ctx, joinInTx(ctx, t, a));
      }
      assertClaimable(ctx, t);
      return claimResult(ctx, claimInTx(ctx, t, a));
    },
  },
  {
    // R-SHARE-4: a new participation in a shared task; a single task gets task_not_shared first (D-73).
    name: 'joinTask',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/(?<id>[^/]+)\/join$/,
    board: 'board',
    perm: 'claim',
    body: 'json?',
    idempotent: true,
    write: true,
    idem: byTask('join'),
    args: (ctx, input) => ({ ...target(ctx, input), leaseMs: leaseArg(input.body.leaseMs), checkout: bool(input.body.checkout, 'checkout') }),
    run(ctx, a) {
      const t = needTask(ctx, a);
      assertShared(t);
      assertJoinable(ctx, t, { claim: false });
      return claimResult(ctx, joinInTx(ctx, t, a));
    },
  },
  {
    // R-LEASE-4: no leaseMs renews for the claim's own lease; a checkout keeps the checkout bound.
    name: 'renewTask',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/(?<id>[^/]+)\/renew$/,
    board: 'board',
    perm: 'claim',
    body: 'json?',
    idempotent: true,
    write: true,
    idem: byTask('renew'),
    args: (ctx, input) => ({ ...target(ctx, input), ...holderBody(input.body), leaseMs: leaseArg(input.body.leaseMs) }),
    run(ctx, a) {
      let t = needTask(ctx, a);
      assertNotFinished(t);
      if (isShared(t)) return renewPart(ctx, t, a);
      assertHolder(ctx, t, a);
      const checkout = !!t.claim_checkout;
      const lease = a.leaseMs === undefined ? Number(t.claim_lease_ms) : clampLease(ctx, a.leaseMs, checkout);
      const until = ctx.now + lease;
      const set = { claim_until: until, claim_lease_ms: lease };
      if (!checkout && a.leaseMs !== undefined) set.lease_ms = lease;
      t = setState(ctx, t, 'claimed', set);
      taskEvent(ctx, t, 'task.renewed', { by: t.claim_by, epoch: Number(t.epoch), until: iso(until), leaseMs: lease });
      return taskResult(ctx, t, { epoch: Number(t.epoch), until: iso(until), leaseMs: lease });
    },
  },
  holderOp('release', {}, (ctx, t, a, p) => {
    // R-SHARE-6: a release on a shared task is the leave of one participation.
    if (p) {
      endPart(ctx, p, { record: true });
      taskEvent(ctx, t, 'task.left', { by: p.by_actor, epoch: Number(p.epoch) });
      return settle(ctx, t);
    }
    const next = setState(ctx, t, 'ready', endClaim(ctx, t, { records: true }));
    taskEvent(ctx, next, 'task.released');
    taskEvent(ctx, next, 'task.ready');
    return next;
  }),
  {
    // R-TASK-6: the claim first, then the proof, in one step (R-PREC-2, R-PROOF-10).
    name: 'completeTask',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/(?<id>[^/]+)\/complete$/,
    board: 'board',
    perm: 'claim',
    body: 'json',
    idempotent: true,
    write: true,
    idem: byTask('complete'),
    // R-LEASE-2 for each board where the completion readies a waiting task (R-NEEDS-3).
    lapseBoards: (ctx, a) => (a.id ? waiterBoards(ctx.store, a.id) : []),
    args(ctx, input) {
      const b = input.body;
      const result = checkText(b.result);
      return {
        ...target(ctx, input),
        ...holderBody(b),
        result: result || 'Completed.',
        proof: checkProofList(b.proof, { required: true }),
        attachments: checkAttachments(b.attachments),
        machine: machineOf(ctx, input.headers),
      };
    },
    run(ctx, a) {
      let t = needTask(ctx, a);
      assertNotFinished(t);
      const part = isShared(t) ? holderPart(ctx, t, a) : null;
      if (!part) assertHolder(ctx, t, a);
      const p = prepareProof(ctx, a.proof, { order: 'complete', done: true, requireVerified: !!t.require_verified, machine: a.machine });
      const atts = [...resolveAttachments(ctx, a.attachments)];
      for (const f of p.files) if (!atts.some((x) => x.sha256 === f.sha256)) atts.push(f);
      if (atts.length > MAX_ATTACHMENTS) usage(`the reply would have ${atts.length} attachments`, `at most ${MAX_ATTACHMENTS} attachments for each message`);
      const root = messageRow(ctx.store, t.id);
      const labels = p.origin ? { 'waystone.origin': p.origin } : {};
      const reply = insertMessage(ctx, {
        channel: root.channel, re: root.id, text: a.result, labels,
        blocks: p.items.map((data) => ({ schema: 'waystone-proof', version: 1, data })), attachments: atts,
      });
      addFileRefs(ctx, reply.id, atts);
      if (part) {
        // R-SHARE-6, R-SHARE-10: the reply, then task.result, then the follow-up of the completion rule. A blind
        // task's reply is hidden from the first event on (R-SHARE-15).
        if (t.blind) hideReply(ctx, t, reply, part);
        addResult(ctx, t, part, { outcome: 'completed', result: reply.id });
        endPart(ctx, part, { record: true });
        emit(ctx, { type: 'message.posted', board: t.board, row: reply });
        taskEvent(ctx, t, 'task.result', resultPayload(t, part, { outcome: 'completed', result: reply.id }));
        return taskResult(ctx, settle(ctx, t), { result: reply.id });
      }
      emit(ctx, { type: 'message.posted', board: t.board, row: reply });
      t = setState(ctx, t, 'completed', { result: reply.id, ...endClaim(ctx, t, { records: true }) });
      taskEvent(ctx, t, 'task.completed', { result: reply.id });
      readyWaiters(ctx, t.id);
      return taskResult(ctx, t, { result: reply.id });
    },
  },
  holderOp('fail', { reason: true }, (ctx, t, a, p) => {
    // R-SHARE-6: a failed result of one participation, with no reply.
    if (p) {
      addResult(ctx, t, p, { outcome: 'failed', reason: a.reason });
      endPart(ctx, p, { record: true });
      taskEvent(ctx, t, 'task.result', resultPayload(t, p, { outcome: 'failed', reason: a.reason }));
      return settle(ctx, t);
    }
    const next = setState(ctx, t, 'failed', { reason: a.reason, ...endClaim(ctx, t, { records: true }) });
    taskEvent(ctx, next, 'task.failed', { reason: a.reason });
    return next;
  }),
  holderOp('block', { reason: true, kind: true }, (ctx, t, a, p) => {
    // R-SHARE-6: a shared task is never blocked (D-77).
    if (p) fail('task_state', `${t.id} is a shared task, which is never blocked`, 'release your participation, or fail it with a reason');
    const next = setState(ctx, t, 'blocked', { reason: a.reason, block_kind: a.kind, ...endClaim(ctx, t, { records: true }) });
    taskEvent(ctx, next, 'task.blocked', { reason: a.reason, kind: a.kind });
    return next;
  }),
  ownerOp('unblock', { from: ['blocked'] }, (ctx, t) => unblockTask(ctx, t)),
  ownerOp('reopen', { from: ['failed'], finished: ['failed'] }, (ctx, t) => {
    const state = readiness(ctx, t.id);
    // R-SHARE-13: a shared task starts a new round, so its participants and results are empty.
    const round = isShared(t) ? { round: Number(t.round) + 1 } : {};
    const next = setState(ctx, t, state, { reason: null, block_kind: null, result: null, ...round });
    taskEvent(ctx, next, 'task.reopened');
    if (state === 'ready') taskEvent(ctx, next, 'task.ready');
    return next;
  }),
  ownerOp('cancel', { from: ['waiting', 'ready', 'claimed', 'blocked', 'failed'], finished: ['failed'], reason: true }, (ctx, t, a) => cancelTask(ctx, t, a.reason)),
  ownerOp('assign', { from: ['waiting', 'ready', 'claimed', 'blocked'], for: true }, (ctx, t, a) => {
    ctx.store.run('UPDATE tasks SET for_actor = ? WHERE id = ?', a.for, t.id);
    const next = taskRow(ctx.store, t.id);
    taskEvent(ctx, next, 'task.assigned', { for: a.for });
    return next;
  }),
  ownerOp('needs', { from: ['waiting', 'ready'], needs: true, idle: true }, (ctx, t, a) => {
    checkNeeds(ctx, a.needs, t.id);
    storeNeeds(ctx, t.id, a.needs);
    const state = readiness(ctx, t.id);
    const next = setState(ctx, t, state);
    taskEvent(ctx, next, 'task.needs', { needs: qualifiedNeeds(ctx, a.needs) });
    if (state === 'ready' && t.state === 'waiting') taskEvent(ctx, next, 'task.ready');
    return next;
  }),
  {
    // R-LEASE-7: manage only (step 6); from claimed only.
    name: 'breakLease',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/(?<id>[^/]+)\/break$/,
    board: 'board',
    perm: 'manage',
    body: 'json',
    idempotent: true,
    write: true,
    idem: byTask('break'),
    // R-LEASE-2 for each board where a shared task's completion readies a waiting task (R-SHARE-7, R-NEEDS-3).
    lapseBoards: sharedWaiterBoards,
    args(ctx, input) {
      const b = input.body;
      if (b.epoch !== undefined && b.epoch !== null && (!Number.isInteger(b.epoch) || b.epoch < 1)) usage('epoch must be an integer of at least 1');
      return { ...target(ctx, input), reason: reasonArg(b.reason), epoch: b.epoch ?? undefined };
    },
    run(ctx, a) {
      const t = needTask(ctx, a);
      assertNotFinished(t);
      if (isShared(t)) return breakPart(ctx, t, a);
      if (t.state !== 'claimed') fail('task_state', `${t.id} is ${t.state}, not claimed`, 'only a claimed task has a lease to break');
      const by = t.claim_by;
      const epoch = Number(t.epoch);
      const next = setState(ctx, t, 'ready', endClaim(ctx, t, { records: false }));
      taskEvent(ctx, next, 'task.broken', { by, epoch, reason: a.reason });
      taskEvent(ctx, next, 'task.ready');
      return taskResult(ctx, next);
    },
  },
  {
    // R-SHARE-8: the owner completes or fails a shared task, under any completion rule. The arguments come first (step
    // 7), on a single task too; then task_not_shared, task_finished, task_state, task_not_owned.
    name: 'finishTask',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/(?<id>[^/]+)\/finish$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: byTask('finish'),
    lapseBoards: (ctx, a) => (a.id ? waiterBoards(ctx.store, a.id) : []),
    args(ctx, input) {
      const b = input.body;
      if (b.outcome !== 'completed' && b.outcome !== 'failed') usage('finish needs outcome: completed or failed', 'send outcome');
      const a = { ...target(ctx, input), outcome: b.outcome };
      // R-SHARE-8: a reason with completed is ignored (ruling 13).
      if (b.outcome === 'failed') a.reason = sharedReason(reasonArg(b.reason));
      return a;
    },
    run(ctx, a) {
      const t = needTask(ctx, a);
      assertShared(t);
      assertNotFinished(t);
      const done = a.outcome === 'completed' ? roundResults(ctx.store, t).filter((r) => r.outcome === 'completed').at(-1) : null;
      if (a.outcome === 'completed' && !done) fail('task_state', `${t.id} has no completed result in this round`, 'finish it as failed, or wait for a completed result');
      assertTaskOwner(ctx, t, manage(ctx));
      const f = a.outcome === 'completed' ? { state: 'completed', result: done.result } : { state: 'failed', reason: a.reason };
      return taskResult(ctx, finishShared(ctx, t, f));
    },
  },
];

// The boards where the completion of a shared task may ready a waiting task. A release, fail or break of a single task
// readies none.
function sharedWaiterBoards(ctx, a) {
  return a.id && isShared(taskRow(ctx.store, a.id)) ? waiterBoards(ctx.store, a.id) : [];
}

// R-SHARE-4, R-SHARE-8: join and finish take a shared task only, checked first after message_not_found (D-73).
function assertShared(t) {
  if (!isShared(t)) fail('task_not_shared', `${t.id} is a single task`, 'claim it, or use the single-task operations');
}

// R-SHARE-6: renew one participation, for its own lease unless leaseMs names one; a checkout keeps the checkout bound.
function renewPart(ctx, t, a) {
  const p = holderPart(ctx, t, a);
  const checkout = !!p.checkout;
  const lease = a.leaseMs === undefined ? Number(p.lease_ms) : clampLease(ctx, a.leaseMs, checkout);
  const until = ctx.now + lease;
  ctx.store.run('UPDATE participations SET until = ?, lease_ms = ? WHERE seq = ?', until, lease, p.seq);
  if (!checkout && a.leaseMs !== undefined) ctx.store.run('UPDATE tasks SET lease_ms = ? WHERE id = ?', lease, t.id);
  const next = taskRow(ctx.store, t.id);
  taskEvent(ctx, next, 'task.renewed', { by: p.by_actor, epoch: Number(p.epoch), until: iso(until), leaseMs: lease });
  return taskResult(ctx, next, { epoch: Number(p.epoch), until: iso(until), leaseMs: lease });
}

// R-SHARE-13: break names an active participation by epoch and ends only that one, with task.broken; the held-claim
// record stays (R-SHARE-14).
function breakPart(ctx, t, a) {
  const p = a.epoch === undefined ? null : ctx.store.get('SELECT * FROM participations WHERE task = ? AND epoch = ? AND active = 1', t.id, a.epoch);
  if (!p) fail('task_state', a.epoch === undefined ? `${t.id} is a shared task: break names a participation by its epoch` : `epoch ${a.epoch} names no active participation of ${t.id}`, 'send the epoch of an active participation');
  endPart(ctx, p, { record: false });
  taskEvent(ctx, t, 'task.broken', { by: p.by_actor, epoch: Number(p.epoch), reason: a.reason });
  return taskResult(ctx, settle(ctx, t));
}

// release, fail, block: the holder's operations (R-TASK-2).
function holderOp(op, want, apply) {
  return {
    name: `${op}Task`,
    method: 'POST',
    path: new RegExp(`^/boards/(?<board>[^/]+)/tasks/(?<id>[^/]+)/${op}$`),
    board: 'board',
    perm: 'claim',
    body: want.reason ? 'json' : 'json?',
    idempotent: true,
    write: true,
    idem: byTask(op),
    // R-LEASE-2 for each board where a shared task's completion readies a waiting task (R-SHARE-7, R-NEEDS-3).
    lapseBoards: sharedWaiterBoards,
    args(ctx, input) {
      const b = input.body;
      const a = { ...target(ctx, input), ...holderBody(b) };
      if (want.reason) a.reason = reasonArg(b.reason);
      if (want.kind) {
        if (b.kind !== undefined && b.kind !== null && b.kind !== 'person' && b.kind !== 'external') usage('kind is person or external');
        a.kind = b.kind ?? 'person';
      }
      return a;
    },
    run(ctx, a) {
      const t = needTask(ctx, a);
      // D-112: a shared fail's reason is checked right after message_not_found.
      if (want.reason && op === 'fail' && isShared(t)) sharedReason(a.reason);
      assertNotFinished(t);
      if (isShared(t)) return taskResult(ctx, apply(ctx, t, a, holderPart(ctx, t, a)));
      assertHolder(ctx, t, a);
      return taskResult(ctx, apply(ctx, t, a, null));
    },
  };
}

// unblock, reopen, cancel, assign, needs: the owner's operations (R-OWN-2). task_finished, task_state, task_not_owned.
function ownerOp(op, want, apply) {
  return {
    name: op === 'needs' ? 'setNeeds' : `${op}Task`,
    method: 'POST',
    path: new RegExp(`^/boards/(?<board>[^/]+)/tasks/(?<id>[^/]+)/${op}$`),
    board: 'board',
    perm: 'write',
    body: want.reason || want.for || want.needs ? 'json' : 'json?',
    idempotent: true,
    write: true,
    idem: byTask(op),
    args(ctx, input) {
      const b = input.body;
      const a = target(ctx, input);
      if (want.reason) a.reason = reasonArg(b.reason);
      if (want.for) {
        if (!Object.hasOwn(b, 'for')) usage('assign needs for (a person, an actor, or null)');
        a.for = actorArg(b.for, 'for');
      }
      if (want.needs) {
        if (!Array.isArray(b.needs)) usage('needs must be a list of message references');
        a.needs = needsArg(ctx, b.needs, ctx.board);
      }
      return a;
    },
    run(ctx, a) {
      const t = needTask(ctx, a);
      assertOwnerOp(ctx, t, op, want);
      return taskResult(ctx, apply(ctx, t, a));
    },
  };
}

function assertOwnerOp(ctx, t, op, want) {
  assertNotFinished(t, want.finished ?? []);
  if (!want.from.includes(t.state)) fail('task_state', `${op} does not apply to a ${t.state} task`, 'read the task and pick an operation for its state');
  // R-SHARE-13: needs on a ready shared task with an active participation.
  if (want.idle && isShared(t) && ctx.store.get('SELECT 1 FROM participations WHERE task = ? AND active = 1 LIMIT 1', t.id)) {
    fail('task_state', `${t.id} has an active participation`, 'set its needs when no participation is active');
  }
  assertTaskOwner(ctx, t, manage(ctx));
}

// Shared by unblock and resolve on a person-blocked task (R-INBOX-5).
export function unblockTask(ctx, t) {
  const state = readiness(ctx, t.id);
  const next = setState(ctx, t, state, { reason: null, block_kind: null });
  taskEvent(ctx, next, 'task.unblocked');
  if (state === 'ready') taskEvent(ctx, next, 'task.ready');
  return next;
}

// Shared by cancel and the delete of a task root (R-MSG-8).
// A shared task's active participations stop after task.canceled (R-SHARE-9).
export function cancelTask(ctx, t, reason) {
  const next = setState(ctx, t, 'canceled', { reason, ...endClaim(ctx, t, { records: true }) });
  taskEvent(ctx, next, 'task.canceled', { reason });
  if (isShared(next)) stopAll(ctx, next);
  return next;
}

export { assertOwnerOp };
