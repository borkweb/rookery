// shared.mjs — shared tasks on a local board (R-SHARE-1 to R-SHARE-16, with the caps of D-112): the participations and
// results of a round, the state that they give (R-SHARE-5, R-SHARE-7), the shared task view (R-SHARE-3), the
// follow-up event of R-SHARE-10, the finish and its stops (R-SHARE-8, R-SHARE-9), the lapse of a participation
// (R-SHARE-11) and the hidden replies of a blind task (R-SHARE-15). The operations that use them are in tasks.mjs.
// Every function that writes runs inside the caller's write transaction, so a join, a result and the completion that
// it gives are one atomic step (R-SHARE-12).
//
// A shared task's stored state is the state that its stored participations and results give, kept by every write.
// A read shows the state at now, in which a lapsed participation has ended (sharedAt). Inside a write the two agree,
// because write() records every lapse of the board first, in the same transaction and at the same clock reading
// (model.mjs, ruling R16).
//
// Blind results locally (ruling R2): one person owns a local board, so a result is hidden by profile. The task
// owner's profile, the result author's profile and `user` acting directly see it; every other profile, a watcher's
// watcher:<id> included, does not. This is not access control: every local process runs as the one user.
import { usage } from './errors.mjs';
import { applyLabels, emit, iso, messageRow, taskRow } from './model.mjs';
import { charCount, jparse } from './util.mjs';

// D-112: a round takes at most CAP active participations and results together, and a shared fail's reason (and a
// finish's) is at most SHARED_REASON_MAX code points.
export const CAP = 100;
export const SHARED_REASON_MAX = 1000;
// R-SHARE-7: the reason of a blind task that fails under all, the same for every reader.
export const BLIND_REASON = 'every result failed';
// R-SHARE-2: any, all, owner, or quorum:<n> with n from 1 to 100 in decimal with no leading zero.
export const COMPLETION_RE = /^(any|all|owner|quorum:([1-9][0-9]?|100))$/;

export const isShared = (t) => t?.participation === 'shared';
const OPEN = new Set(['ready', 'claimed']);
const maxOf = (t) => (t.max_part === null || t.max_part === undefined ? null : Number(t.max_part));

// R-SHARE-2: the shared fields of a create, checked before any store opens. Returns null for a single task, whose
// max, completion and blind are ignored whatever their values.
export function checkShared({ participation, max, completion, blind } = {}) {
  if (participation === undefined || participation === null || participation === 'single') return null;
  if (participation !== 'shared') usage('participation is single or shared');
  let m = null;
  if (max !== undefined && max !== null) {
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > CAP) usage('max must be an integer from 1 to 100', 'give max as an integer, or leave it out for no max');
    m = max;
  }
  let c = 'any';
  if (completion !== undefined && completion !== null) {
    if (typeof completion !== 'string' || !COMPLETION_RE.test(completion)) usage(`invalid completion ${JSON.stringify(String(completion).slice(0, 40))}`, 'completion is any, all, owner, or quorum:<n> with n from 1 to 100');
    c = completion;
  }
  if (blind !== undefined && blind !== null && typeof blind !== 'boolean') usage('blind must be true or false');
  return { max: m, completion: c, blind: !!blind };
}

// D-112: a shared fail's or finish's reason, at most SHARED_REASON_MAX code points.
export function checkSharedReason(r) {
  const n = charCount(r);
  if (n > SHARED_REASON_MAX) usage(`the reason has ${n.toLocaleString('en-US')} characters`, `a shared task's fail reason is at most ${SHARED_REASON_MAX.toLocaleString('en-US')} characters`);
  return r;
}

export const activeRows = (store, id) => store.all('SELECT * FROM participations WHERE task = ? AND active = 1 ORDER BY seq', id);
export const roundResults = (store, t) => store.all('SELECT * FROM results WHERE task = ? AND round = ? ORDER BY seq', t.id, Number(t.round));
export const activeCount = (store, id) => Number(store.get('SELECT COUNT(*) AS n FROM participations WHERE task = ? AND active = 1', id).n);
export const resultCount = (store, t) => Number(store.get('SELECT COUNT(*) AS n FROM results WHERE task = ? AND round = ?', t.id, Number(t.round)).n);
const hasLapsedPart = (store, id, now) => !!store.get('SELECT 1 AS x FROM participations WHERE task = ? AND active = 1 AND until < ? LIMIT 1', id, now);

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

// The state of any task as a read shows it at now: a lapsed claim reads as ready (R-LEASE-1), and a shared task shows
// what recording its lapsed participations gives (R-SHARE-3).
export function stateAt(store, t, now) {
  if (isShared(t)) return sharedStateAt(store, t, now);
  return t.state === 'claimed' && t.claim_until < now ? 'ready' : t.state;
}

// R-SHARE-15, ruling R2: whether `reader` (a local profile) sees a result that `by` wrote on task `t`.
export const seesResult = (t, by, reader) => !t.blind || reader === 'user' || reader === t.owner || reader === by;

// R-SHARE-15: whether the message is a result reply of a blind task that `reader` does not see. One primary-key
// probe; none on a board store that has no shared tables yet (a version 1 store, read as it is).
export function hiddenFor(store, id, reader) {
  if (reader === 'user' || !store.shared()) return false;
  return !!store.get('SELECT 1 AS x FROM hidden_replies WHERE id = ? AND owner <> ? AND author <> ?', id, reader ?? '', reader ?? '');
}

// R-SHARE-3: the shared task view as `reader` sees it at now. An entry of results carries its reason only when
// `reasons` is set, which only the thread read does (D-112); a result hidden from the reader is {by, epoch, at,
// hidden: true}. No participant entry carries its token or the token's hash, and claim is always null.
export function sharedTaskView(ctx, t, { reasons = false, reader = ctx.actor } = {}) {
  const s = sharedAt(ctx.store, t, ctx.now());
  const results = s.results.map((r) => {
    const out = { by: r.by_actor, epoch: Number(r.epoch), at: iso(Number(r.at)) };
    if (!seesResult(t, r.by_actor, reader)) return { ...out, hidden: true };
    const full = { ...out, outcome: r.outcome, result: r.result ?? null };
    return reasons ? { ...full, reason: r.reason ?? null } : full;
  });
  return {
    state: s.state, owner: t.owner, for: t.for_profile, needs: jparse(t.needs, []), claim: null,
    leaseMs: t.lease_ms, result: s.result, reason: s.reason, blockKind: t.block_kind, requireVerified: !!t.require_verified,
    participation: 'shared', max: maxOf(t), completion: t.completion, blind: !!t.blind,
    participants: s.participants.map((p) => ({ by: p.by_actor, epoch: Number(p.epoch), until: iso(Number(p.until)) })),
    results,
  };
}

// ---- writes, inside the caller's transaction ----------------------------------------------------------------------

export function setState(ctx, id, state, fields = {}) {
  const cols = Object.keys(fields);
  ctx.store.run(`UPDATE tasks SET state = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`, state, ...cols.map((c) => fields[c]), id);
  return applyLabels(ctx, id, { 'board.task': state });
}

const claimedLabel = (ctx, id, actor) => emit(ctx, 'labels.changed', { row: messageRow(ctx.store, id), payload: { set: { 'board.task': 'claimed' }, unset: [] }, actor });

// R-NEEDS-3: each waiting task whose needs are now all completed becomes ready, oldest first.
export function readyWaiters(ctx, needId, actor = ctx.actor) {
  for (const w of ctx.store.all("SELECT t.id, t.needs FROM tasks t JOIN messages m ON m.id = t.id WHERE t.state = 'waiting' ORDER BY m.seq")) {
    const needs = jparse(w.needs, []);
    if (needs.includes(needId) && needs.every((n) => taskRow(ctx.store, n)?.state === 'completed')) {
      emit(ctx, 'task.ready', { row: setState(ctx, w.id, 'ready'), actor });
    }
  }
}

// Ends one participation: a leave, a result or a lapse. A leave and a result end the participant's held record
// (local_claims) when it names this participation; a lapse does not, so a renew after it is claim_lost (R-SHARE-14).
export function endPart(ctx, p, { record }) {
  ctx.store.run('UPDATE participations SET active = 0 WHERE seq = ?', p.seq);
  if (record) ctx.store.run('DELETE FROM local_claims WHERE profile = ? AND task_id = ? AND epoch = ?', p.by_actor, p.task, p.epoch);
}

// A result of the round, by the participation (its participant, whoever runs the command).
export function addResult(ctx, t, p, { outcome, result = null, reason = null }) {
  ctx.store.run(
    'INSERT INTO results (task, round, by_actor, epoch, at, outcome, result, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    t.id, Number(t.round), p.by_actor, p.epoch, ctx.now(), outcome, result, reason,
  );
}

// R-SHARE-10: task.result is {by, epoch}, plus outcome and result or reason when the task is not blind. The stored
// payload is the same for every reader.
export function resultPayload(t, p, { outcome, result, reason }) {
  const out = { by: p.by_actor, epoch: Number(p.epoch) };
  if (t.blind) return out;
  out.outcome = outcome;
  if (outcome === 'completed') out.result = result;
  else out.reason = reason;
  return out;
}

// R-SHARE-15: a reply written as a result of a blind task is hidden from every profile but the owner's and the
// participant's (and user), for as long as it exists (D-83).
export function hideReply(ctx, t, reply, p) {
  ctx.store.run('INSERT INTO hidden_replies (id, root, owner, author) VALUES (?, ?, ?, ?)', reply.id, t.id, t.owner, p.by_actor);
}

// R-SHARE-9: every active participation ends, with task.stopped for each, oldest first; every held record of the task
// ends.
export function stopAll(ctx, id, actor = ctx.actor) {
  for (const p of activeRows(ctx.store, id)) {
    ctx.store.run('UPDATE participations SET active = 0 WHERE seq = ?', p.seq);
    emit(ctx, 'task.stopped', { row: messageRow(ctx.store, id), payload: { by: p.by_actor, epoch: Number(p.epoch) }, actor });
  }
  ctx.store.run('DELETE FROM local_claims WHERE task_id = ?', id);
}

// R-SHARE-8, R-SHARE-9: the task becomes completed (with the result's reply) or failed (with the reason), then every
// active participation stops, oldest first, then the waiters that a completion readies (R-NEEDS-3).
export function finishShared(ctx, t, f, actor = ctx.actor) {
  const row = f.state === 'completed' ? setState(ctx, t.id, 'completed', { result: f.result }) : setState(ctx, t.id, 'failed', { reason: f.reason });
  emit(ctx, f.state === 'completed' ? 'task.completed' : 'task.failed', { row, payload: f.state === 'completed' ? { result: f.result } : { reason: f.reason }, actor });
  stopAll(ctx, t.id, actor);
  if (f.state === 'completed') readyWaiters(ctx, t.id, actor);
  return taskRow(ctx.store, t.id);
}

// R-SHARE-7 and R-SHARE-10, after a join, leave or result: applies the completion rule, and emits the one event that
// follows when it applies: the finish of the task, labels.changed to claimed when the task now takes no join, or
// task.ready when a claimed task takes joins again. Returns the task as stored now.
export function settle(ctx, id, actor = ctx.actor) {
  const cur = taskRow(ctx.store, id);
  const active = activeCount(ctx.store, id);
  const results = roundResults(ctx.store, cur);
  const f = finishOf(cur, active, results);
  if (f) return finishShared(ctx, cur, f, actor);
  const state = takesJoin(cur, active, results.length) ? 'ready' : 'claimed';
  if (state === cur.state) return cur;
  const row = setState(ctx, id, state);
  if (state === 'claimed') claimedLabel(ctx, id, actor);
  else emit(ctx, 'task.ready', { row, actor });
  return taskRow(ctx.store, id);
}

// R-SHARE-11: records the lapse of one participation, if it is still active and still lapsed: task.expired with the
// participant as actor, then the follow-up of R-SHARE-10 with the same actor. The state changes before task.expired,
// so its message shows what a read already showed, as for a claim (R-LEASE-2). Ruling 12: the caller records the
// lapses one by one in until order, and the completion rule applies after each.
export function lapsePart(ctx, seq) {
  const p = ctx.store.get('SELECT * FROM participations WHERE seq = ? AND active = 1 AND until < ?', seq, ctx.now());
  if (!p) return false;
  const by = p.by_actor;
  endPart(ctx, p, { record: false });
  const t = taskRow(ctx.store, p.task);
  const active = activeCount(ctx.store, t.id);
  const results = roundResults(ctx.store, t);
  const f = OPEN.has(t.state) ? finishOf(t, active, results) : null;
  const expired = { by, epoch: Number(p.epoch) };
  if (f) {
    const row = f.state === 'completed' ? setState(ctx, t.id, 'completed', { result: f.result }) : setState(ctx, t.id, 'failed', { reason: f.reason });
    emit(ctx, 'task.expired', { row, payload: expired, actor: by });
    emit(ctx, f.state === 'completed' ? 'task.completed' : 'task.failed', { row, payload: f.state === 'completed' ? { result: f.result } : { reason: f.reason }, actor: by });
    stopAll(ctx, t.id, by);
    if (f.state === 'completed') readyWaiters(ctx, t.id, by);
    return true;
  }
  const state = OPEN.has(t.state) ? (takesJoin(t, active, results.length) ? 'ready' : 'claimed') : t.state;
  if (state === t.state) {
    emit(ctx, 'task.expired', { row: messageRow(ctx.store, t.id), payload: expired, actor: by });
    return true;
  }
  const row = setState(ctx, t.id, state);
  emit(ctx, 'task.expired', { row, payload: expired, actor: by });
  if (state === 'ready') emit(ctx, 'task.ready', { row, actor: by });
  else claimedLabel(ctx, t.id, by);
  return true;
}
