// shared.mjs — shared tasks (R-SHARE-1 to R-SHARE-16): the participations and results of a round, the state that they
// give (R-SHARE-5, R-SHARE-7), the shared task view (R-SHARE-3), the join (R-SHARE-4), the holder check on one
// participation (R-SHARE-6), the follow-up event of R-SHARE-10, the finish and its stops (R-SHARE-8, R-SHARE-9), the
// lapse of a participation (R-SHARE-11) and the hidden replies of a blind task (R-SHARE-15). Every function that
// writes runs inside the caller's write transaction, so a join, a result and the completion that it gives are one
// atomic step (R-SHARE-12).
//
// A shared task's stored state is the state that its stored participations and results give, kept by every write.
// A read shows the state at now, in which a lapsed participation has ended (sharedAt). Inside a write the two agree,
// because the write first records every lapse on its boards (hasLapse, ops.mjs).
import { randomBytes } from 'node:crypto';
import { iso } from './clock.mjs';
import { fail } from './errors.mjs';
import { emit, messageOf, messageRow, qualify } from './model.mjs';
import {
  assertNotFinished, clampLease, hashClaimToken, mayClaim, personOf, readyWaiters, setState, taskEvent, taskOf, taskRow,
} from './tasks.mjs';

// D-112: a round takes at most CAP active participations and results together, and a shared fail's reason is at most
// SHARED_REASON_MAX code points.
export const CAP = 100;
export const SHARED_REASON_MAX = 1000;
// R-SHARE-7: the reason of a blind task that fails under all, the same for every reader.
export const BLIND_REASON = 'every result failed';
// R-SHARE-2: any, all, owner, or quorum:<n> with n from 1 to 100 in decimal with no leading zero. JavaScript's $ with
// no m flag matches only at the end, so "all\n" does not match.
export const COMPLETION_RE = /^(any|all|owner|quorum:([1-9][0-9]?|100))$/;

export const isShared = (t) => t?.participation === 'shared';
const OPEN = new Set(['ready', 'claimed']);
const maxOf = (t) => (t.max_part === null || t.max_part === undefined ? null : Number(t.max_part));

export const activeRows = (store, id) => store.all('SELECT * FROM participations WHERE task = ? AND active = 1 ORDER BY seq', id);
export const roundResults = (store, t) => store.all('SELECT * FROM results WHERE task = ? AND round = ? ORDER BY seq', t.id, Number(t.round));
const activeCount = (store, id) => Number(store.get('SELECT COUNT(*) AS n FROM participations WHERE task = ? AND active = 1', id).n);
const resultCount = (store, t) => Number(store.get('SELECT COUNT(*) AS n FROM results WHERE task = ? AND round = ?', t.id, Number(t.round)).n);
const hasLapsedPart = (store, id, now) => !!store.get('SELECT 1 FROM participations WHERE task = ? AND active = 1 AND until < ? LIMIT 1', id, now);

// R-SHARE-5: whether the task takes a join with `active` active participations and `results` results in the round.
export function takesJoin(t, active, results) {
  const max = maxOf(t);
  if (max !== null && active >= max) return false;
  if (t.completion === 'all' && results > 0) return false;
  return active + results < CAP;
}

// R-SHARE-7: the finish that the completion rule gives, or null. Under any and quorum:<n> the result that completed
// the task is the first and the nth completed one; under all, the latest completed one.
export function finishOf(t, active, results) {
  const done = results.filter((r) => r.outcome === 'completed');
  const c = t.completion;
  if (c === 'any' && done.length >= 1) return { state: 'completed', result: done[0].result };
  if (c.startsWith('quorum:')) {
    const n = Number(c.slice('quorum:'.length));
    return done.length >= n ? { state: 'completed', result: done[n - 1].result } : null;
  }
  if (c === 'all' && results.length && active === 0) {
    if (done.length) return { state: 'completed', result: done.at(-1).result };
    return { state: 'failed', reason: t.blind ? BLIND_REASON : results.at(-1).reason };
  }
  return null;
}

// R-SHARE-3: the task as a read shows it at `now`. In ready or claimed, a participation whose until is before now has
// ended, and the state is what recording those lapses gives, the finish of R-SHARE-7 included.
export function sharedAt(store, t, now) {
  const results = roundResults(store, t);
  const parts = activeRows(store, t.id);
  const base = { state: t.state, participants: parts, results, result: t.result ?? null, reason: t.reason ?? null };
  if (!OPEN.has(t.state)) return base;
  const live = parts.filter((p) => Number(p.until) >= now);
  const f = finishOf(t, live.length, results);
  if (f) return { ...base, state: f.state, participants: [], result: f.result ?? null, reason: f.reason ?? null };
  return { ...base, state: takesJoin(t, live.length, results.length) ? 'ready' : 'claimed', participants: live };
}

// The state alone, with one index probe when no participation has lapsed.
export function sharedStateAt(store, t, now) {
  if (!OPEN.has(t.state) || !hasLapsedPart(store, t.id, now)) return t.state;
  return sharedAt(store, t, now).state;
}

// R-SHARE-3 in SQL, for state= filters: the state as a read shows it, for single and shared tasks. Its parameters are
// stateSqlParams(now). The subqueries run only for a shared task in ready or claimed with a lapsed participation, and
// each reads at most CAP rows through participations_active and results_round. sharedAt is the same rule in JS;
// test_shared.mjs checks that they agree.
export function stateSql(t = 't') {
  const A = `(SELECT COUNT(*) FROM participations p WHERE p.task = ${t}.id AND p.active = 1 AND p.until >= ?)`;
  const R = `(SELECT COUNT(*) FROM results r WHERE r.task = ${t}.id AND r.round = ${t}.round)`;
  const C = `(SELECT COUNT(*) FROM results r WHERE r.task = ${t}.id AND r.round = ${t}.round AND r.outcome = 'completed')`;
  return `(CASE
    WHEN ${t}.participation = 'shared' AND ${t}.state IN ('ready', 'claimed')
      AND EXISTS (SELECT 1 FROM participations p WHERE p.task = ${t}.id AND p.active = 1 AND p.until < ?) THEN
      CASE WHEN ${t}.completion = 'all' AND ${R} > 0 AND ${A} = 0 THEN (CASE WHEN ${C} > 0 THEN 'completed' ELSE 'failed' END)
        WHEN (${t}.max_part IS NOT NULL AND ${A} >= ${t}.max_part) OR (${t}.completion = 'all' AND ${R} > 0) OR ${A} + ${R} >= ${CAP} THEN 'claimed'
        ELSE 'ready' END
    WHEN ${t}.state = 'claimed' AND ${t}.claim_until < ? THEN 'ready'
    ELSE ${t}.state END)`;
}
export const stateSqlParams = (now) => [now, now, now, now, now];

const participantOf = (p) => {
  const o = { by: p.by_actor, epoch: Number(p.epoch), until: iso(Number(p.until)) };
  if (p.checkout) o.checkout = true;
  return o;
};

// R-SHARE-15: a result of a blind task is shown only to the task owner's person and its participant's person.
export const seesResult = (t, r, reader) => !t.blind || reader === t.owner_person || reader === personOf(r.by_actor);

// R-SHARE-3: the shared part of the task view, as `reader` (a person) sees it at `now`, with the state, result and
// reason that the view shows. An entry of results carries its reason only when `reasons` is set: in a thread read's
// view and a snapshot's task record (DEFAULT D-112). Everywhere else a view at the cap stays about 23 KB.
export function sharedView(ctx, t, now, reader, { reasons = false } = {}) {
  const s = sharedAt(ctx.store, t, now);
  const results = s.results.map((r) => {
    const out = { by: r.by_actor, epoch: Number(r.epoch), at: iso(Number(r.at)) };
    if (!seesResult(t, r, reader)) return { ...out, hidden: true };
    const full = { ...out, outcome: r.outcome, result: r.result ?? null };
    return reasons ? { ...full, reason: r.reason ?? null } : full;
  });
  return {
    state: s.state,
    result: s.result,
    reason: s.reason,
    keys: { participation: 'shared', max: maxOf(t), completion: t.completion, blind: !!t.blind, participants: s.participants.map(participantOf), results },
  };
}

// R-SHARE-4: the join guard after task_finished: task_waiting; task_claimed when the actor has an active
// participation or a result in this round; task_full for a join, or task_claimed for a claim, when the task takes no
// join; then task_assigned.
export function assertJoinable(ctx, t, { claim }) {
  assertNotFinished(t);
  if (t.state === 'waiting') fail('task_waiting', `${t.id} waits on its needs`, 'join it when its needs are completed');
  const mine = ctx.store.get('SELECT 1 FROM participations WHERE task = ? AND active = 1 AND by_actor = ?', t.id, ctx.actor)
    || ctx.store.get('SELECT 1 FROM results WHERE task = ? AND round = ? AND by_actor = ?', t.id, Number(t.round), ctx.actor);
  if (mine) fail('task_claimed', `${ctx.actor} already has a participation or a result in this round of ${t.id}`, 'use your participation; an actor joins a round once at a time and records one result in it');
  // The count is read here, inside the write's step, after the board's lapses are recorded (R-SHARE-12, R-LEASE-2).
  // Read earlier, with the arguments, it would count a lapsed participation as a taken seat (test_shared: "a lapsed
  // seat of a full task is free"), and a yield of recordLapses between chunks would let concurrent joins pass max.
  if (!takesJoin(t, activeCount(ctx.store, t.id), resultCount(ctx.store, t))) {
    if (claim) fail('task_claimed', `${t.id} takes no more participants`, 'join another task, or wait until a participation ends');
    fail('task_full', `${t.id} takes no more participants`, 'join another task, or wait until a participation ends');
  }
  if (!mayClaim(t, ctx.actor)) fail('task_assigned', `${t.id} is for ${t.for_actor}`, 'only the person or actor the task is for may join it');
}

// R-SHARE-4: a new participation in the actor's name, with the claim result of R-CLAIM-1. task.joined, then
// labels.changed to claimed when the join closes the task to joins (R-SHARE-10). Returns the result without its
// cursor, the cursor of its last event, the raw token and the epoch.
export function joinInTx(ctx, t, { leaseMs, checkout }) {
  const L = ctx.state.limits;
  const lease = checkout ? clampLease(ctx, leaseMs ?? L.maxCheckoutLeaseMs, true) : clampLease(ctx, leaseMs ?? Number(t.lease_ms), false);
  const token = randomBytes(16).toString('hex');
  const hash = hashClaimToken(token);
  const epoch = Number(t.epoch) + 1;
  const until = ctx.now + lease;
  // R-LEASE-4 as for a claim: a lease that the join names becomes the task's lease.
  if (!checkout && leaseMs !== undefined) ctx.store.run('UPDATE tasks SET epoch = ?, lease_ms = ? WHERE id = ?', epoch, lease, t.id);
  else ctx.store.run('UPDATE tasks SET epoch = ? WHERE id = ?', epoch, t.id);
  ctx.store.run(
    'INSERT INTO participations (task, board, epoch, by_actor, until, lease_ms, checkout, token_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    t.id, t.board, epoch, ctx.actor, until, lease, checkout ? 1 : 0, hash,
  );
  ctx.store.run('INSERT INTO held_claims (actor, task, epoch, token_hash) VALUES (?, ?, ?, ?) ON CONFLICT (actor, task) DO UPDATE SET epoch = excluded.epoch, token_hash = excluded.token_hash', ctx.actor, t.id, epoch, hash);
  const payload = { by: ctx.actor, epoch, until: iso(until), leaseMs: lease };
  if (checkout) payload.checkout = true;
  taskEvent(ctx, taskRow(ctx.store, t.id), 'task.joined', payload);
  const next = settle(ctx, t);
  const body = {
    ref: qualify(ctx, next.board, next.id),
    message: messageOf(messageRow(ctx.store, next.id)),
    task: taskOf(ctx, next),
    epoch,
    token,
    until: iso(until),
    leaseMs: lease,
  };
  if (checkout) body.checkout = true;
  return { body, next, pos: ctx.store.head(), token, epoch };
}

// R-SHARE-6: the holder check on one participation: the one that epoch names, checked with token, or the one in the
// actor's held-claim record. claim_not_held when neither is given and there is no record; claim_lost when the epoch
// names no active, unlapsed participation of the task or the token is not its token. The actor is never checked.
export function holderPart(ctx, t, creds) {
  const rec = ctx.store.get('SELECT epoch, token_hash FROM held_claims WHERE actor = ? AND task = ?', ctx.actor, t.id);
  if (creds.epoch === undefined && creds.token === undefined && !rec) fail('claim_not_held', `${ctx.actor} holds no participation in ${t.id}`, 'send the epoch and the token of your participation');
  const epoch = creds.epoch ?? (rec ? Number(rec.epoch) : undefined);
  const hash = creds.token !== undefined ? hashClaimToken(creds.token) : rec && Number(rec.epoch) === epoch ? rec.token_hash : null;
  const p = epoch === undefined ? null : ctx.store.get('SELECT * FROM participations WHERE task = ? AND epoch = ?', t.id, epoch);
  if (!p || !p.active || Number(p.until) < ctx.now || hash === null || hash !== p.token_hash) {
    fail('claim_lost', `the participation in ${t.id} is no longer held with these credentials`, 'join it again');
  }
  return p;
}

// Ends one participation: a leave, a result, a lapse or a break. R-IDEM-9: its own raw token goes from the records of
// its join. A leave and a result end the participant's held-claim record when it names this participation; a lapse
// and a break do not (R-SHARE-14).
export function endPart(ctx, p, { record }) {
  ctx.store.run('UPDATE participations SET active = 0 WHERE seq = ?', p.seq);
  if (ctx.store.run('UPDATE idem SET raw_token = NULL WHERE object_id = ? AND epoch = ? AND raw_token IS NOT NULL', p.task, p.epoch).changes) ctx.store.dropsToken();
  if (record) ctx.store.run('DELETE FROM held_claims WHERE actor = ? AND task = ? AND epoch = ?', p.by_actor, p.task, p.epoch);
}

// A result of the round, by the participation (ruling 1: its participant, whoever sends the request).
export function addResult(ctx, t, p, { outcome, result = null, reason = null }) {
  ctx.store.run(
    'INSERT INTO results (task, round, by_actor, epoch, at, outcome, result, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    t.id, Number(t.round), p.by_actor, p.epoch, ctx.now, outcome, result, reason,
  );
}

// R-SHARE-10: task.result is {by, epoch}, plus outcome and result or reason when the task is not blind.
export function resultPayload(t, p, { outcome, result, reason }) {
  const out = { by: p.by_actor, epoch: Number(p.epoch) };
  if (t.blind) return out;
  out.outcome = outcome;
  if (outcome === 'completed') out.result = result;
  else out.reason = reason;
  return out;
}

// R-SHARE-7 and R-SHARE-10, after a join, leave, result or break: applies the completion rule, and emits the one event
// that follows when it applies: the finish of the task, labels.changed to claimed when the task now takes no join, or
// task.ready when a claimed task takes joins again. Returns the task as stored now.
export function settle(ctx, t, actor = ctx.actor) {
  const cur = taskRow(ctx.store, t.id);
  const active = activeCount(ctx.store, cur.id);
  const results = roundResults(ctx.store, cur);
  const f = finishOf(cur, active, results);
  if (f) return finishShared(ctx, cur, f, actor);
  const state = takesJoin(cur, active, results.length) ? 'ready' : 'claimed';
  if (state === cur.state) return cur;
  const next = setState(ctx, cur, state);
  if (state === 'claimed') emit(ctx, { type: 'labels.changed', board: next.board, row: messageRow(ctx.store, next.id), payload: { set: { 'board.task': 'claimed' }, unset: [] }, actor });
  else taskEvent(ctx, next, 'task.ready', {}, actor);
  return next;
}

// R-SHARE-8, R-SHARE-9: the task becomes completed (with the result's reply) or failed (with the reason), then every
// active participation stops, oldest first, then the waiters that a completion readies (R-NEEDS-3).
export function finishShared(ctx, t, f, actor = ctx.actor) {
  const next = f.state === 'completed' ? setState(ctx, t, 'completed', { result: f.result }) : setState(ctx, t, 'failed', { reason: f.reason });
  taskEvent(ctx, next, f.state === 'completed' ? 'task.completed' : 'task.failed', f.state === 'completed' ? { result: f.result } : { reason: f.reason }, actor);
  stopAll(ctx, next, actor);
  if (f.state === 'completed') readyWaiters(ctx, next.id, actor);
  return taskRow(ctx.store, next.id);
}

// R-SHARE-9: every active participation ends, with task.stopped for each, oldest first; every held-claim record of the
// task ends, and its raw tokens go (R-IDEM-9).
export function stopAll(ctx, t, actor = ctx.actor) {
  for (const p of activeRows(ctx.store, t.id)) {
    ctx.store.run('UPDATE participations SET active = 0 WHERE seq = ?', p.seq);
    taskEvent(ctx, t, 'task.stopped', { by: p.by_actor, epoch: Number(p.epoch) }, actor);
  }
  ctx.store.run('DELETE FROM held_claims WHERE task = ?', t.id);
  if (ctx.store.run('UPDATE idem SET raw_token = NULL WHERE object_id = ? AND raw_token IS NOT NULL', t.id).changes) ctx.store.dropsToken();
}

// R-SHARE-11: records the lapse of one participation, if it is still active and still lapsed: task.expired with the
// participant as actor, then the follow-up of R-SHARE-10 with the same actor. The events show the message as a read
// shows it, which already reflects the lapse, so the state changes before task.expired, as for a claim (R-LEASE-2).
export function lapsePart(ctx, seq) {
  const p = ctx.store.get('SELECT * FROM participations WHERE seq = ? AND active = 1 AND until < ?', seq, ctx.now);
  if (!p) return false;
  const by = p.by_actor;
  endPart(ctx, p, { record: false });
  const t = taskRow(ctx.store, p.task);
  const active = activeCount(ctx.store, t.id);
  const results = roundResults(ctx.store, t);
  const f = OPEN.has(t.state) ? finishOf(t, active, results) : null;
  const expired = { by, epoch: Number(p.epoch) };
  if (f) {
    const next = f.state === 'completed' ? setState(ctx, t, 'completed', { result: f.result }) : setState(ctx, t, 'failed', { reason: f.reason });
    taskEvent(ctx, next, 'task.expired', expired, by);
    taskEvent(ctx, next, f.state === 'completed' ? 'task.completed' : 'task.failed', f.state === 'completed' ? { result: f.result } : { reason: f.reason }, by);
    stopAll(ctx, next, by);
    if (f.state === 'completed') readyWaiters(ctx, next.id, by);
    return true;
  }
  const state = OPEN.has(t.state) ? (takesJoin(t, active, results.length) ? 'ready' : 'claimed') : t.state;
  if (state === t.state) {
    taskEvent(ctx, t, 'task.expired', expired, by);
    return true;
  }
  const next = setState(ctx, t, state);
  taskEvent(ctx, next, 'task.expired', expired, by);
  if (state === 'ready') taskEvent(ctx, next, 'task.ready', {}, by);
  else emit(ctx, { type: 'labels.changed', board: next.board, row: messageRow(ctx.store, next.id), payload: { set: { 'board.task': 'claimed' }, unset: [] }, actor: by });
  return true;
}

// R-SHARE-15: a reply written as a result of a blind task is hidden from every person but the owner's and the
// participant's, for as long as it exists.
export function hideReply(ctx, t, reply, p) {
  ctx.store.run(
    'INSERT INTO hidden_replies (id, root, board, author_person, owner_person) VALUES (?, ?, ?, ?, ?)',
    reply.id, t.id, t.board, personOf(p.by_actor), t.owner_person,
  );
}
