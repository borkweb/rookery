// tasks.mjs — tasks are thread roots with state in the label board.task. Claims carry an epoch and a token;
// holder operations check the pair and the lease, never the actor. Every operation checks in the order
// finished, wrong state, assigned, claim, owner (the spec's error precedence). A shared task (R-SHARE-1 to R-SHARE-16)
// takes joins, each a participation with its own epoch and token, and its holder operations act on one
// participation; its state, view, completion rule and lapses are in shared.mjs.
import { createHash, timingSafeEqual } from 'node:crypto';
import { fail, usage } from './errors.mjs';
import { applyLabels, cancelTaskRow, emit, iso, lastCursor, messageOf, messageRow, needMessage, taskRow, taskView, write } from './model.mjs';
import { insertMessage } from './messages.mjs';
import { checkProofRules, proofBlock } from './proof.mjs';
import {
  activeCount, addResult, checkShared, checkSharedReason, endPart, finishShared, hideReply, isShared, readyWaiters, resultCount,
  resultPayload, roundResults, setState, settle, takesJoin,
} from './shared.mjs';
import { checkChannel, checkIdemKey, checkLabels, checkProfile, checkText, jparse, newToken } from './util.mjs';

export const DEFAULT_LEASE_MS = 30 * 60_000;
export const MIN_LEASE_MS = 1000;
export const MAX_LEASE_MS = 24 * 3_600_000;
export const clampLease = (ms) => Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, ms));

const FINISHED = new Set(['completed', 'failed', 'canceled']);
// operation -> the states it starts from; a finished state outside this list is task_finished.
const FROM = {
  claim: ['ready'], renew: ['claimed'], release: ['claimed'], complete: ['claimed'], fail: ['claimed'], block: ['claimed'],
  unblock: ['blocked'], reopen: ['failed'], cancel: ['waiting', 'ready', 'claimed', 'blocked', 'failed'],
  assign: ['waiting', 'ready', 'claimed', 'blocked'], needs: ['waiting', 'ready'],
};
const HOLDER = new Set(['renew', 'release', 'complete', 'fail', 'block']);
const OWNER = new Set(['unblock', 'reopen', 'cancel', 'assign', 'needs']);

const clearClaim = { token: null, claim_by: null, claim_until: null };

// The tasks table keeps only the hash of a claim token; the raw token lives in the claim result and in local_claims.
const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');
const sameToken = (given, storedHash) => typeof storedHash === 'string' && timingSafeEqual(Buffer.from(hashToken(given)), Buffer.from(storedHash));

function needsMet(store, needs) {
  return needs.every((n) => taskRow(store, n)?.state === 'completed');
}

function readyOrWaiting(ctx, needs) { return needsMet(ctx.store, needs) ? 'ready' : 'waiting'; }

// ---- guard: the shared precedence for every operation on an existing task --------------------------------

// Inside a write, whose transaction has already recorded every lapse of the board at its one clock reading (R16).
// `reason` is a fail's reason, for the shared limit that is checked right after message_not_found (D-112).
function guard(ctx, op, id, { epoch, token } = {}, { reason } = {}) {
  const row = needMessage(ctx, id);
  const t = taskRow(ctx.store, id);
  if (!t) fail('message_not_found', `${id} is not a task`, 'create one with waystone tasks create <id>');
  if (isShared(t)) return sharedGuard(ctx, op, row, t, { epoch, token }, reason);
  const from = FROM[op];
  if (FINISHED.has(t.state) && !from.includes(t.state)) fail('task_finished', `${id} is ${t.state}`, t.state === 'failed' ? 'reopen it with waystone tasks reopen' : 'a finished task takes no more operations');
  if (op === 'claim') {
    if (t.state === 'waiting') fail('task_waiting', `${id} waits on other tasks`, 'see its needs with waystone read <id> --json');
    if (t.state === 'blocked') fail('task_blocked', `${id} is blocked`, 'the owner can unblock it');
    if (t.state === 'claimed') fail('task_claimed', `${id} is claimed by ${t.claim_by}`, 'claim another task, or wait for the lease to lapse');
    if (t.for_profile && t.for_profile !== ctx.actor) fail('task_assigned', `${id} is assigned to ${t.for_profile}`, 'only the assigned profile can claim it');
    return { row, t };
  }
  if (HOLDER.has(op)) {
    const local = ctx.store.get('SELECT epoch, token FROM local_claims WHERE profile = ? AND task_id = ?', ctx.actor, id);
    const e = epoch ?? local?.epoch;
    const k = token ?? local?.token;
    if (e === undefined || e === null || !k) fail('claim_not_held', `${ctx.actor} holds no claim on ${id}`, 'claim it first, or pass --epoch and --token');
    if (t.state !== 'claimed' || t.claim_until < ctx.now() || Number(e) !== t.epoch || !sameToken(String(k), t.token)) {
      fail('claim_lost', `the claim on ${id} is not held any more`, 'claim it again');
    }
    return { row, t };
  }
  if (!from.includes(t.state)) fail('task_state', `${op} needs a task that is ${from.join(' or ')}, and ${id} is ${t.state}`, 'read the task state with waystone read <id> --json');
  if (OWNER.has(op) && ctx.actor !== t.owner && ctx.actor !== 'user') fail('task_not_owned', `${id} is owned by ${t.owner}`, 'only the owner or user can do this');
  return { row, t };
}

const forget = (ctx, id) => ctx.store.run('DELETE FROM local_claims WHERE task_id = ?', id);

const notShared = (id) => fail('task_not_shared', `${id} is a single task`, 'claim it, or use the single-task operations');
const notOwned = (ctx, t) => {
  if (ctx.actor !== t.owner && ctx.actor !== 'user') fail('task_not_owned', `${t.id} is owned by ${t.owner}`, 'only the owner or user can do this');
};

// The guard of a shared task. A holder operation acts on one participation in any open state (R-SHARE-6); a block is
// task_state after the holder checks, as a shared task is never blocked (D-77). needs on a ready task with an active
// participation is task_state (R-SHARE-13).
function sharedGuard(ctx, op, row, t, creds, reason) {
  if (op === 'fail' && reason !== undefined) checkSharedReason(reason);
  if (op === 'claim') { assertJoinable(ctx, t, { claim: true }); return { row, t }; }
  if (HOLDER.has(op)) {
    if (FINISHED.has(t.state)) fail('task_finished', `${t.id} is ${t.state}`, t.state === 'failed' ? 'the owner can reopen it' : 'a finished task takes no more operations');
    const p = holderPart(ctx, t, creds);
    if (op === 'block') fail('task_state', `${t.id} is a shared task, which is never blocked`, 'release your participation, or fail it with a reason');
    return { row, t, p };
  }
  const from = FROM[op];
  if (FINISHED.has(t.state) && !from.includes(t.state)) fail('task_finished', `${t.id} is ${t.state}`, t.state === 'failed' ? 'reopen it with waystone tasks reopen' : 'a finished task takes no more operations');
  if (!from.includes(t.state)) fail('task_state', `${op} needs a task that is ${from.join(' or ')}, and ${t.id} is ${t.state}`, 'read the task state with waystone read <id> --json');
  if (op === 'needs' && activeCount(ctx.store, t.id)) fail('task_state', `${t.id} has an active participation`, 'set its needs when no participation is active');
  if (OWNER.has(op)) notOwned(ctx, t);
  return { row, t };
}

// R-SHARE-4: the join guard after task_finished: task_waiting; task_claimed when the actor has an active
// participation or a result in this round; task_full for a join, or task_claimed for a claim, when the task takes no
// join; then task_assigned. The counts are read here, inside the write's transaction, after its lapses are recorded.
function assertJoinable(ctx, t, { claim }) {
  if (FINISHED.has(t.state)) fail('task_finished', `${t.id} is ${t.state}`, t.state === 'failed' ? 'the owner can reopen it' : 'a finished task takes no more operations');
  if (t.state === 'waiting') fail('task_waiting', `${t.id} waits on other tasks`, 'see its needs with waystone read <id> --json');
  const mine = ctx.store.get('SELECT 1 AS x FROM participations WHERE task = ? AND active = 1 AND by_actor = ?', t.id, ctx.actor)
    || ctx.store.get('SELECT 1 AS x FROM results WHERE task = ? AND round = ? AND by_actor = ?', t.id, Number(t.round), ctx.actor);
  if (mine) fail('task_claimed', `${ctx.actor} already has a participation or a result in this round of ${t.id}`, 'use your participation; a profile joins a round once at a time and records one result in it');
  if (!takesJoin(t, activeCount(ctx.store, t.id), resultCount(ctx.store, t))) {
    if (claim) fail('task_claimed', `${t.id} takes no more participants`, 'join another task, or wait until a participation ends');
    fail('task_full', `${t.id} takes no more participants`, 'join another task, or wait until a participation ends');
  }
  if (t.for_profile && t.for_profile !== ctx.actor) fail('task_assigned', `${t.id} is assigned to ${t.for_profile}`, 'only the assigned profile can join it');
}

// R-SHARE-4: a new participation in the actor's name, with the claim result. task.joined, then labels.changed to
// claimed when the join closes the task to joins (R-SHARE-10). The participation keeps only the token's hash; the raw
// token is in the result and in the actor's held record (local_claims), which the join replaces (R-SHARE-14).
function joinInTx(ctx, id, leaseMs) {
  const t = taskRow(ctx.store, id);
  const lease = leaseMs === undefined ? t.lease_ms : clampLease(leaseMs);
  const epoch = t.epoch + 1;
  const token = newToken();
  const until = ctx.now() + lease;
  // R-LEASE-4 as for a claim: a lease that the join names becomes the task's lease.
  if (leaseMs !== undefined) ctx.store.run('UPDATE tasks SET epoch = ?, lease_ms = ? WHERE id = ?', epoch, lease, id);
  else ctx.store.run('UPDATE tasks SET epoch = ? WHERE id = ?', epoch, id);
  ctx.store.run(
    'INSERT INTO participations (task, by_actor, epoch, token_hash, at, until, lease_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, ctx.actor, epoch, hashToken(token), ctx.now(), until, lease,
  );
  ctx.store.run(
    'INSERT INTO local_claims (profile, task_id, epoch, token, until) VALUES (?, ?, ?, ?, ?) ON CONFLICT (profile, task_id) DO UPDATE SET epoch = excluded.epoch, token = excluded.token, until = excluded.until',
    ctx.actor, id, epoch, token, until,
  );
  emit(ctx, 'task.joined', { row: messageRow(ctx.store, id), payload: { by: ctx.actor, epoch, until: iso(until), leaseMs: lease } });
  settle(ctx, id);
  return { message: messageOf(ctx, messageRow(ctx.store, id)), task: taskView(ctx, taskRow(ctx.store, id)), epoch, token, until: iso(until), leaseMs: lease, cursor: ctx.cursor };
}

// R-SHARE-6: the holder check on one participation: the one that epoch names, checked with token, or the one in the
// actor's held record. claim_not_held when neither is given and there is no record; claim_lost when the epoch names
// no active, unlapsed participation of the task or the token is not its token. The actor is never checked.
function holderPart(ctx, t, { epoch, token }) {
  const rec = ctx.store.get('SELECT epoch, token FROM local_claims WHERE profile = ? AND task_id = ?', ctx.actor, t.id);
  const noEpoch = epoch === undefined || epoch === null;
  const noToken = token === undefined || token === null || token === '';
  if (noEpoch && noToken && !rec) fail('claim_not_held', `${ctx.actor} holds no participation in ${t.id}`, 'join it first, or pass --epoch and --token');
  const e = noEpoch ? (rec ? Number(rec.epoch) : undefined) : Number(epoch);
  const k = !noToken ? String(token) : rec && Number(rec.epoch) === e ? rec.token : null;
  const p = e === undefined || !Number.isInteger(e) ? null : ctx.store.get('SELECT * FROM participations WHERE task = ? AND epoch = ?', t.id, e);
  if (!p || !p.active || Number(p.until) < ctx.now() || k === null || !sameToken(k, p.token_hash)) {
    fail('claim_lost', `the participation in ${t.id} is not held any more`, 'join it again');
  }
  return p;
}

// Whether ctx.actor still holds the claim or participation of `epoch` on task `id`, unlapsed: an idempotent claim or
// join replays its token only while this is true (R-IDEM-9, R-SHARE-14).
export function holdsLive(ctx, id, epoch) {
  const t = taskRow(ctx.store, id);
  if (!t) return false;
  const now = ctx.now();
  if (!isShared(t)) return t.state === 'claimed' && t.epoch === Number(epoch) && t.claim_by === ctx.actor && t.claim_until >= now;
  const p = ctx.store.get('SELECT by_actor, until FROM participations WHERE task = ? AND epoch = ? AND active = 1', id, Number(epoch));
  return !!p && p.by_actor === ctx.actor && Number(p.until) >= now;
}

// ---- needs -------------------------------------------------------------------------------------------------

function checkNeeds(ctx, id, needs) {
  const list = [...new Set(needs)];
  for (const n of list) {
    if (typeof n !== 'string' || !taskRow(ctx.store, n)) fail('invalid_needs', `${JSON.stringify(String(n).slice(0, 60))} is not a task`, 'a need is the id of an existing task');
    if (n === id) fail('invalid_needs', `${id} cannot need itself`, 'remove the id from the needs');
  }
  if (id) {
    const seen = new Set();
    const walk = (n) => {
      if (n === id) fail('invalid_needs', `these needs make a cycle through ${id}`, 'break the cycle');
      if (seen.has(n)) return;
      seen.add(n);
      for (const m of jparse(taskRow(ctx.store, n)?.needs ?? '[]', [])) walk(m);
    };
    list.forEach(walk);
  }
  return list;
}

// ---- create ------------------------------------------------------------------------------------------------

function claimInTx(ctx, id, leaseMs) {
  const t = taskRow(ctx.store, id);
  const lease = leaseMs === undefined ? t.lease_ms : clampLease(leaseMs);
  const epoch = t.epoch + 1;
  const token = newToken();
  const until = ctx.now() + lease;
  const row = setState(ctx, id, 'claimed', { epoch, token: hashToken(token), claim_by: ctx.actor, claim_until: until, lease_ms: lease });
  ctx.store.run(
    'INSERT INTO local_claims (profile, task_id, epoch, token, until) VALUES (?, ?, ?, ?, ?) ON CONFLICT (profile, task_id) DO UPDATE SET epoch = excluded.epoch, token = excluded.token, until = excluded.until',
    ctx.actor, id, epoch, token, until,
  );
  emit(ctx, 'task.claimed', { row, payload: { by: ctx.actor, epoch, until: iso(until), leaseMs: lease } });
  return { message: messageOf(ctx, row), task: taskView(ctx, taskRow(ctx.store, id)), epoch, token, until: iso(until), leaseMs: lease, cursor: ctx.cursor };
}

const taskResult = (ctx, id, extra = {}) => ({ message: messageOf(ctx, messageRow(ctx.store, id)), task: taskView(ctx, taskRow(ctx.store, id)), ...extra, cursor: ctx.cursor });

// A replayed create returns the task as it is now, with the cursor of its own task.created event (contract R-IDEM-2).
const createReplay = (ctx, id) => {
  const c = ctx.store.get("SELECT MIN(cursor) AS c FROM events WHERE message_id = ? AND type = 'task.created'", id);
  return { ...taskResult(ctx, id, { replayed: true }), cursor: Number(c?.c ?? lastCursor(ctx.store)) };
};

// create <channel> [text] | create <id> (an existing root becomes a task).
// A shared task (participation: shared) takes max, completion and blind (R-SHARE-2), checked with the other arguments;
// a single task ignores them. claim: true on a shared task joins it.
export function createTask(ctx, o) {
  const share = checkShared(o);
  const idem = checkIdemKey(o.idem);
  const forProfile = o.for ? checkProfile(o.for) : null;
  const labels = checkLabels(o.labels);
  const text = checkText(o.text);
  if (!o.id) { checkChannel(o.channel); if (!text) usage('a task needs text'); }
  return write(ctx, () => {
    if (idem) {
      const prior = ctx.store.get('SELECT id FROM tasks WHERE idem_key = ?', idem);
      if (prior) return createReplay(ctx, prior.id);
    }
    let id = o.id;
    if (id) {
      const row = needMessage(ctx, id);
      if (row.re || row.deleted) fail('invalid_needs', `${id} is not a thread root`, 'a task is a thread root');
      // A root that is already a task returns it (R-IDEM-8). A shared create whose task is single says so (L5).
      const prior = taskRow(ctx.store, id);
      if (prior) return share && !isShared(prior) ? { ...createReplay(ctx, id), notShared: true } : createReplay(ctx, id);
      if (jparse(row.labels, {})['waystone.card']) fail('invalid_card', `${id} is a card, not a task root`, 'a card is answered with resolve; create a task from a plain message');
    }
    const needs = checkNeeds(ctx, id ?? null, o.needs ?? []);
    const state = readyOrWaiting(ctx, needs);
    if (o.claim && state !== 'ready') fail('task_waiting', 'a task that waits on other tasks cannot be claimed at create', 'create it without --claim');
    let row;
    if (id) row = applyLabels(ctx, id, { ...labels, ...(o.internalLabels ?? {}), 'board.task': state }, [], { event: true });
    else {
      row = insertMessage(ctx, { channel: o.channel, text, labels: { ...labels, ...(o.internalLabels ?? {}), 'board.task': state }, blocks: o.blocks ?? [], attachments: o.attachments ?? [] });
      id = row.id;
    }
    if (share) {
      ctx.store.run(
        "INSERT INTO tasks (id, state, owner, for_profile, needs, lease_ms, require_verified, idem_key, participation, max_part, completion, blind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'shared', ?, ?, ?)",
        id, state, ctx.actor, forProfile, JSON.stringify(needs), DEFAULT_LEASE_MS, o.requireVerified ? 1 : 0, idem, share.max, share.completion, share.blind ? 1 : 0,
      );
    } else {
      ctx.store.run(
        'INSERT INTO tasks (id, state, owner, for_profile, needs, lease_ms, require_verified, idem_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        id, state, ctx.actor, forProfile, JSON.stringify(needs), DEFAULT_LEASE_MS, o.requireVerified ? 1 : 0, idem,
      );
    }
    emit(ctx, 'task.created', { row: messageRow(ctx.store, id), payload: { state, needs } });
    if (state === 'ready') emit(ctx, 'task.ready', { row: messageRow(ctx.store, id) });
    if (o.claim) return share ? joinInTx(ctx, id, o.lease) : { ...claimInTx(ctx, id, o.lease) };
    return taskResult(ctx, id);
  });
}

// ---- claim -------------------------------------------------------------------------------------------------

// A claim of a shared task joins it, with task_claimed where a join gets task_full (R-SHARE-4).
export function claimTask(ctx, id, { lease } = {}) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'claim', id);
    return isShared(t) ? joinInTx(ctx, id, lease) : claimInTx(ctx, id, lease);
  });
}

// join <id>: a new participation in a shared task; a single task gets task_not_shared first (D-73). The result is
// the claim result: { message, task, epoch, token, until, leaseMs, cursor }.
export function joinTask(ctx, id, { lease } = {}) {
  return write(ctx, () => {
    needMessage(ctx, id);
    const t = taskRow(ctx.store, id);
    if (!t) fail('message_not_found', `${id} is not a task`, 'create one with waystone tasks create <id>');
    if (!isShared(t)) notShared(id);
    assertJoinable(ctx, t, { claim: false });
    return joinInTx(ctx, id, lease);
  });
}

const channelMatch = (channel, want) => (want.endsWith('/') ? channel === want.slice(0, -1) || channel.startsWith(want) : channel === want);

// claim --ready <channel>: the oldest ready task that matches; one transaction, so two claimers never get one task.
export function claimReady(ctx, { channel, labels = {}, from, lease }) {
  checkChannel(channel.replace(/\/$/, ''));
  checkLabels(labels);
  return write(ctx, () => {
    // Never a shared task (R-SHARE-5, D-76). The transaction has moved a version 1 store, so participation exists.
    const rows = ctx.store.all("SELECT m.* FROM tasks t JOIN messages m ON m.id = t.id WHERE t.state = 'ready' AND t.participation <> 'shared' ORDER BY m.seq");
    for (const m of rows) {
      const t = taskRow(ctx.store, m.id);
      const lb = jparse(m.labels, {});
      if (!channelMatch(m.channel, channel)) continue;
      if (!Object.entries(labels).every(([k, v]) => lb[k] === v)) continue;
      if (from && t.owner !== from) continue;
      if (t.for_profile && t.for_profile !== ctx.actor) continue;
      return claimInTx(ctx, m.id, lease);
    }
    return fail('nothing_ready', `no ready task in ${channel}`, 'create one, or wait with --wait <duration>');
  });
}

export function renewTask(ctx, id, { lease, epoch, token } = {}) {
  return write(ctx, () => {
    const { t, p } = guard(ctx, 'renew', id, { epoch, token });
    if (p) return renewPart(ctx, id, p, lease);
    const ms = lease === undefined ? t.lease_ms : clampLease(lease);
    const until = ctx.now() + ms;
    ctx.store.run('UPDATE tasks SET claim_until = ?, lease_ms = ? WHERE id = ?', until, ms, id);
    ctx.store.run('UPDATE local_claims SET until = ? WHERE task_id = ? AND epoch = ?', until, id, t.epoch);
    emit(ctx, 'task.renewed', { row: messageRow(ctx.store, id), payload: { by: t.claim_by, epoch: t.epoch, until: iso(until), leaseMs: ms } });
    return { message: messageOf(ctx, messageRow(ctx.store, id)), task: taskView(ctx, taskRow(ctx.store, id)), epoch: t.epoch, until: iso(until), leaseMs: ms, cursor: ctx.cursor };
  });
}

// R-SHARE-6: renew one participation, for its own lease unless lease names one (which becomes the task's lease).
function renewPart(ctx, id, p, lease) {
  const ms = lease === undefined ? Number(p.lease_ms) : clampLease(lease);
  const until = ctx.now() + ms;
  ctx.store.run('UPDATE participations SET until = ?, lease_ms = ? WHERE seq = ?', until, ms, p.seq);
  if (lease !== undefined) ctx.store.run('UPDATE tasks SET lease_ms = ? WHERE id = ?', ms, id);
  ctx.store.run('UPDATE local_claims SET until = ? WHERE task_id = ? AND epoch = ?', until, id, p.epoch);
  emit(ctx, 'task.renewed', { row: messageRow(ctx.store, id), payload: { by: p.by_actor, epoch: Number(p.epoch), until: iso(until), leaseMs: ms } });
  return { message: messageOf(ctx, messageRow(ctx.store, id)), task: taskView(ctx, taskRow(ctx.store, id)), epoch: Number(p.epoch), until: iso(until), leaseMs: ms, cursor: ctx.cursor };
}

// A release of a shared task is the leave of one participation: task.left, then its follow-up (R-SHARE-6, R-SHARE-10).
export function releaseTask(ctx, id, creds = {}) {
  return write(ctx, () => {
    const { p } = guard(ctx, 'release', id, creds);
    if (p) {
      endPart(ctx, p, { record: true });
      emit(ctx, 'task.left', { row: messageRow(ctx.store, id), payload: { by: p.by_actor, epoch: Number(p.epoch) } });
      settle(ctx, id);
      return taskResult(ctx, id);
    }
    const row = setState(ctx, id, 'ready', clearClaim);
    forget(ctx, id);
    emit(ctx, 'task.released', { row });
    emit(ctx, 'task.ready', { row });
    return taskResult(ctx, id);
  });
}

// complete: the proof items were prepared before this transaction; the rules and the claim are checked inside it. `prepare`,
// when given, builds { items, attachments } after the claim check, so its errors come after claim_lost (contract R-PREC-2).
export function completeTask(ctx, id, { text, items = [], attachments = [], prepare, epoch, token } = {}) {
  const body = checkText(text);
  return write(ctx, () => {
    const { row, t, p } = guard(ctx, 'complete', id, { epoch, token });
    if (prepare) ({ items, attachments } = prepare());
    checkProofRules(items, { requireVerified: !!t.require_verified, status: 'done' });
    const reply = insertMessage(ctx, { channel: row.channel, text: body || 'Completed.', re: id, blocks: items.map(proofBlock), attachments });
    if (p) {
      // R-SHARE-6, R-SHARE-10: the reply (message.posted), then task.result, then the follow-up of the completion rule.
      // A blind task's reply is hidden from its first event on (R-SHARE-15). The result is the participation's.
      if (t.blind) hideReply(ctx, t, reply, p);
      addResult(ctx, t, p, { outcome: 'completed', result: reply.id });
      endPart(ctx, p, { record: true });
      emit(ctx, 'task.result', { row: messageRow(ctx.store, id), payload: resultPayload(t, p, { outcome: 'completed', result: reply.id }) });
      settle(ctx, id);
      return taskResult(ctx, id, { result: reply.id });
    }
    const done = setState(ctx, id, 'completed', { ...clearClaim, result: reply.id });
    forget(ctx, id);
    emit(ctx, 'task.completed', { row: done, payload: { result: reply.id } });
    readyWaiters(ctx, id);
    return taskResult(ctx, id, { result: reply.id });
  });
}

function reasoned(op, event, state) {
  return (ctx, id, reason, { creds = {}, kind } = {}) => {
    const r = checkText(reason, { required: true });
    return write(ctx, () => {
      const { t, p } = guard(ctx, op, id, creds, { reason: r });
      if (p) {
        // R-SHARE-6: a failed result of one participation, with no reply (a block never gets here).
        addResult(ctx, t, p, { outcome: 'failed', reason: r });
        endPart(ctx, p, { record: true });
        emit(ctx, 'task.result', { row: messageRow(ctx.store, id), payload: resultPayload(t, p, { outcome: 'failed', reason: r }) });
        settle(ctx, id);
        return taskResult(ctx, id);
      }
      const row = setState(ctx, id, state, { ...clearClaim, reason: r, block_kind: kind ?? null });
      forget(ctx, id);
      emit(ctx, event, { row, payload: { reason: r, ...(kind ? { kind } : {}) } });
      return taskResult(ctx, id);
    });
  };
}
export const failTask = reasoned('fail', 'task.failed', 'failed');
const blockTask_ = reasoned('block', 'task.blocked', 'blocked');
// A block's kind: person (the default) or external. A caller that looks up an idempotency key checks it first (R-PREC-1).
export function checkBlockKind(kind = 'person') {
  if (!['person', 'external'].includes(kind)) usage('--kind is person or external');
  return kind;
}
export function blockTask(ctx, id, reason, { creds = {}, kind = 'person' } = {}) {
  return blockTask_(ctx, id, reason, { creds, kind: checkBlockKind(kind) });
}

export function unblockTask(ctx, id) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'unblock', id);
    const state = readyOrWaiting(ctx, jparse(t.needs, []));
    const row = setState(ctx, id, state, { block_kind: null, reason: null });
    emit(ctx, 'task.unblocked', { row });
    if (state === 'ready') emit(ctx, 'task.ready', { row });
    return taskResult(ctx, id);
  });
}

export function reopenTask(ctx, id) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'reopen', id);
    const state = readyOrWaiting(ctx, jparse(t.needs, []));
    // R-SHARE-13: a shared task starts a new round, so its participants and results are empty; the replies stay.
    const round = isShared(t) ? { result: null, round: Number(t.round) + 1 } : {};
    const row = setState(ctx, id, state, { reason: null, block_kind: null, ...round });
    emit(ctx, 'task.reopened', { row });
    if (state === 'ready') emit(ctx, 'task.ready', { row });
    return taskResult(ctx, id);
  });
}

export function cancelTask(ctx, id, reason) {
  const r = checkText(reason, { required: true });
  return write(ctx, () => {
    guard(ctx, 'cancel', id);
    cancelTaskRow(ctx, id, r);
    forget(ctx, id);
    return taskResult(ctx, id);
  });
}

export function assignTask(ctx, id, profile) {
  const p = profile === null ? null : checkProfile(profile);
  return write(ctx, () => {
    guard(ctx, 'assign', id);
    ctx.store.run('UPDATE tasks SET for_profile = ? WHERE id = ?', p, id);
    emit(ctx, 'task.assigned', { row: messageRow(ctx.store, id), payload: { for: p } });
    return taskResult(ctx, id);
  });
}

export function setNeeds(ctx, id, needs) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'needs', id);
    const list = checkNeeds(ctx, id, needs);
    const state = readyOrWaiting(ctx, list);
    ctx.store.run('UPDATE tasks SET needs = ? WHERE id = ?', JSON.stringify(list), id);
    emit(ctx, 'task.needs', { row: messageRow(ctx.store, id), payload: { needs: list } });
    if (state !== t.state) {
      const row = setState(ctx, id, state);
      if (state === 'ready') emit(ctx, 'task.ready', { row });
    }
    return taskResult(ctx, id);
  });
}

// finish <id> --outcome completed|failed [--reason]: the owner (or user) completes or fails a shared task, under any
// completion rule (R-SHARE-8). The arguments come first, on a single task too: outcome, and for failed a reason of at
// most 1,000 code points (D-112); a reason sent with completed is ignored. Then message_not_found, task_not_shared,
// task_finished, task_state (no completed result in the round, for completed) and task_not_owned. Completed takes the
// latest completed result of the round.
export function finishTask(ctx, id, { outcome, reason } = {}) {
  if (outcome !== 'completed' && outcome !== 'failed') usage('finish needs an outcome: completed or failed');
  let r = null;
  if (outcome === 'failed') {
    // As a shared fail's reason and as on a server: the text check first (text_too_long over 10,000), then the shared
    // limit of 1,000 (usage), on a single task too.
    if (reason === undefined || reason === null || reason === '') usage('a failed finish needs a reason');
    r = checkSharedReason(checkText(reason, { required: true }));
  }
  return write(ctx, () => {
    needMessage(ctx, id);
    const t = taskRow(ctx.store, id);
    if (!t) fail('message_not_found', `${id} is not a task`, 'create one with waystone tasks create <id>');
    if (!isShared(t)) notShared(id);
    if (FINISHED.has(t.state)) fail('task_finished', `${id} is ${t.state}`, t.state === 'failed' ? 'reopen it with waystone tasks reopen' : 'a finished task takes no more operations');
    const done = outcome === 'completed' ? roundResults(ctx.store, t).filter((x) => x.outcome === 'completed').at(-1) : null;
    if (outcome === 'completed' && !done) fail('task_state', `${id} has no completed result in this round`, 'finish it as failed, or wait for a completed result');
    notOwned(ctx, t);
    finishShared(ctx, t, outcome === 'completed' ? { state: 'completed', result: done.result } : { state: 'failed', reason: r });
    return taskResult(ctx, id);
  });
}

// ---- reads ---------------------------------------------------------------------------------------------------

// A list holds at most MAX_LIST tasks, the oldest that match in insertion order, and adds more: true when more match
// (ruling R20). The state filter is the state a read shows (R-SHARE-3). `match`, a caller's own filter on each
// { message, task }, applies before the cap, so the cap counts only the tasks that match every filter.
export const MAX_LIST = 500;
export function listTasks(ctx, { channel, states, forProfile, repo, match, limit = MAX_LIST } = {}) {
  const cap = Math.min(MAX_LIST, Math.max(1, Number.isInteger(limit) ? limit : MAX_LIST));
  const rows = ctx.store.all('SELECT m.* FROM tasks t JOIN messages m ON m.id = t.id ORDER BY m.seq');
  const tasks = [];
  for (const m of rows) {
    if (channel && !channelMatch(m.channel, channel)) continue;
    const view = taskView(ctx, taskRow(ctx.store, m.id));
    if (states?.length && !states.includes(view.state)) continue;
    if (forProfile && view.for !== forProfile) continue;
    const message = messageOf(ctx, m);
    if (repo && message.labels.repo !== repo) continue;
    if (match && !match({ message, task: view })) continue;
    if (tasks.length >= cap) return { tasks, cursor: lastCursor(ctx.store), more: true };
    tasks.push({ message, task: view });
  }
  return { tasks, cursor: lastCursor(ctx.store) };
}

// Waiters on a failed or canceled need stay waiting (R10); the inbox lists them as stuck. Both checks read the stored
// state, as need checks do, so a lapse that no write has recorded yet makes no stuck item (R-SHARE-3). No cap.
export function stuckTasks(ctx) {
  const out = [];
  for (const m of ctx.store.all("SELECT m.* FROM tasks t JOIN messages m ON m.id = t.id WHERE t.state = 'waiting' ORDER BY m.seq")) {
    const t = taskRow(ctx.store, m.id);
    if (jparse(t.needs, []).some((n) => ['failed', 'canceled'].includes(taskRow(ctx.store, n)?.state))) out.push({ message: messageOf(ctx, m), task: taskView(ctx, t) });
  }
  return out;
}
