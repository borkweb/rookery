// tasks.mjs — the task model: the task view (R-TASK-1, R-LEASE-1), the claim and its token (R-CLAIM-1, R-CLAIM-4,
// R-CLAIM-6), leases (R-LEASE-2, R-LEASE-4, R-LEASE-6), the guard of R-PREC-2, needs (R-NEEDS-1 to R-NEEDS-5) and the
// state changes with their events (R-TASK-8). Every function that writes runs inside the caller's write transaction.
//
// Leases read the server clock (ctx.now); no timer fires on its own. A lapse shows at once in every read (lazily, with
// no write), and the next write to the board records it (sweepExpired, R-LEASE-2).
import { createHash, randomBytes } from 'node:crypto';
import { iso } from './clock.mjs';
import { fail } from './errors.mjs';
import { setLabel } from './labels.mjs';
import { assertNotMoved, emit, messageOf, messageRow, qualify, visibleRow } from './model.mjs';
import { isShared, lapsePart, sharedStateAt, sharedView } from './shared.mjs';

export const FINISHED = new Set(['completed', 'failed', 'canceled']);
export const PERSON_RE = /^[a-z][a-z0-9._-]{0,63}$/;
export const ACTOR_RE = /^[a-z][a-z0-9._-]{0,63}(\/[a-z][a-z0-9:._-]{0,63})?$/;
// The most needs of one task. The contract names no limit (see the README, "Resource bounds").
export const MAX_NEEDS = 100;
// The most need links that the cycle check of R-NEEDS-2 reads for one request (see the README, "Resource bounds").
export const MAX_NEEDS_WALK = 10000;
// The most waiting tasks that may wait on one open task: its completion readies them in its own atomic step (R-NEEDS-3,
// R-TASK-8), so this bounds that step (see the README, "Resource bounds").
export const MAX_WAITERS = 1000;

export const hashClaimToken = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
export const taskRow = (store, id) => store.get('SELECT * FROM tasks WHERE id = ?', id);
export const personOf = (actor) => actor.split('/')[0];

// R-AUTH-7: a person value matches that person and every actor of that person; an actor value matches only itself.
export const actorMatches = (value, actor) => (value.includes('/') ? actor === value : personOf(actor) === value);

// A claim whose `until` is before now has lapsed (R-LEASE-1, R-TIME-4).
export const lapsed = (t, now) => t.claim_by !== null && t.claim_by !== undefined && Number(t.claim_until) < now;
// The state as a read shows it at now: a lapsed claim reads as ready (R-LEASE-1), and a shared task shows what
// recording its lapsed participations gives (R-SHARE-3).
export function stateAt(store, t, now) {
  if (isShared(t)) return sharedStateAt(store, t, now);
  return t.state === 'claimed' && lapsed(t, now) ? 'ready' : t.state;
}

function needsOf(ctx, t) {
  return ctx.store.all('SELECT n.need, m.board FROM task_needs n LEFT JOIN messages m ON m.id = n.need WHERE n.task = ? ORDER BY n.pos', t.id)
    .map((r) => qualify(ctx, r.board ?? t.board, r.need));
}

// The task view as a read shows it now: a lapsed claim reads as ready with claim null (R-LEASE-1). No token, no hash.
// A shared task's view adds the six keys of R-SHARE-3, as `reader` (a person) sees them (R-SHARE-15), and its claim
// is always null.
export function taskOf(ctx, t, now = ctx.now, reader = ctx.person, opts = {}) {
  const shared = isShared(t) ? sharedView(ctx, t, now, reader, opts) : null;
  const state = shared ? shared.state : stateAt(ctx.store, t, now);
  const claim = !shared && state === 'claimed' && t.claim_by ? { by: t.claim_by, epoch: Number(t.epoch), until: iso(Number(t.claim_until)) } : null;
  if (claim && t.claim_checkout) claim.checkout = true;
  const view = {
    state,
    owner: t.owner,
    for: t.for_actor ?? null,
    needs: needsOf(ctx, t),
    claim,
    leaseMs: Number(t.lease_ms),
    result: shared ? shared.result : t.result ?? null,
    reason: shared ? shared.reason : t.reason ?? null,
    blockKind: t.block_kind ?? null,
    requireVerified: !!t.require_verified,
  };
  return shared ? { ...view, ...shared.keys } : view;
}

// The message of a task root as a read shows it: board.task follows the lazy state (R-TASK-1).
export function viewMessage(ctx, row, now = ctx.now) {
  const m = messageOf(row);
  if (row.re) return m;
  const t = taskRow(ctx.store, row.id);
  if (t && Object.hasOwn(m.labels, 'board.task')) m.labels['board.task'] = stateAt(ctx.store, t, now);
  return m;
}

// { message, task? } for a thread root or a task list entry, as `reader` sees it.
// opts.reasons: the view of a thread read or a snapshot record, whose results carry their reasons (R-SHARE-3).
export function rootView(ctx, row, now = ctx.now, reader = ctx.person, opts = {}) {
  const t = row.re ? null : taskRow(ctx.store, row.id);
  return { message: viewMessage(ctx, row, now), task: t ? taskOf(ctx, t, now, reader, opts) : undefined };
}

// Sets board.task on the root to the stored state, before the event that reports it (R-EVT-12): one label row.
function setTaskLabel(ctx, id, state) {
  setLabel(ctx.store, Number(ctx.store.get('SELECT seq FROM messages WHERE id = ?', id).seq), 'board.task', state);
}

// Emits one task event on the task's board with its root as stored now.
export function taskEvent(ctx, t, type, payload = {}, actor = ctx.actor) {
  return emit(ctx, { type, board: t.board, payload, row: messageRow(ctx.store, t.id), actor });
}

// Moves a task to a state, with the label, and with any other columns in `set`.
const BAD = new Set(['failed', 'canceled']);

export function setState(ctx, t, state, set = {}) {
  const cols = { state, ...set };
  const keys = Object.keys(cols);
  ctx.store.run(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => cols[k]), t.id);
  setTaskLabel(ctx, t.id, state);
  // A need that becomes failed or canceled, or stops being so, moves the count of its waiting tasks (R-NEEDS-4). An open
  // task has at most MAX_WAITERS of them.
  const was = BAD.has(t.state);
  if (was !== BAD.has(state)) {
    ctx.store.run("UPDATE tasks SET bad_needs = bad_needs + ? WHERE state = 'waiting' AND id IN (SELECT task FROM task_needs WHERE need = ?)", was ? -1 : 1, t.id);
    ctx.store.run("UPDATE task_needs SET bad = ? WHERE need = ? AND EXISTS (SELECT 1 FROM tasks w WHERE w.id = task_needs.task AND w.state = 'waiting')", was ? 0 : 1, t.id);
  }
  return taskRow(ctx.store, t.id);
}

const CLEAR_CLAIM = { claim_by: null, claim_until: null, claim_lease_ms: null, claim_checkout: 0, token_hash: null };

// The claim ended: R-IDEM-9 drops the raw token from every idempotency record of the task's claims.
function dropRawTokens(ctx, t) {
  if (ctx.store.run('UPDATE idem SET raw_token = NULL WHERE object_id = ? AND raw_token IS NOT NULL', t.id).changes) ctx.store.dropsToken();
}

// Release, complete, fail, block and cancel end the claim and every held-claim record of the task (R-CLAIM-6).
export function endClaim(ctx, t, { records }) {
  dropRawTokens(ctx, t);
  if (records) ctx.store.run('DELETE FROM held_claims WHERE task = ?', t.id);
  return CLEAR_CLAIM;
}

// R-LEASE-4, R-LEASE-6: clamped, never refused.
export function clampLease(ctx, ms, checkout) {
  const L = ctx.state.limits;
  return Math.min(Math.max(ms, L.minLeaseMs), checkout ? L.maxCheckoutLeaseMs : L.maxLeaseMs);
}

// R-CLAIM-1: the claim in the caller's transaction. Returns the claim result without its cursor and the raw token.
export function claimInTx(ctx, t, { leaseMs, checkout }) {
  const L = ctx.state.limits;
  let lease;
  if (checkout) lease = clampLease(ctx, leaseMs ?? L.maxCheckoutLeaseMs, true);
  else lease = clampLease(ctx, leaseMs ?? Number(t.lease_ms), false);
  const token = randomBytes(16).toString('hex');
  const hash = hashClaimToken(token);
  const epoch = Number(t.epoch) + 1;
  const until = ctx.now + lease;
  const set = { epoch, claim_by: ctx.actor, claim_until: until, claim_lease_ms: lease, claim_checkout: checkout ? 1 : 0, token_hash: hash };
  if (!checkout && leaseMs !== undefined) set.lease_ms = lease;
  const next = setState(ctx, t, 'claimed', set);
  ctx.store.run('INSERT INTO held_claims (actor, task, epoch, token_hash) VALUES (?, ?, ?, ?) ON CONFLICT (actor, task) DO UPDATE SET epoch = excluded.epoch, token_hash = excluded.token_hash', ctx.actor, t.id, epoch, hash);
  const payload = { by: ctx.actor, epoch, until: iso(until), leaseMs: lease };
  if (checkout) payload.checkout = true;
  const pos = taskEvent(ctx, next, 'task.claimed', payload);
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
  return { body, pos, token };
}

// The most lapses that one transaction records (see the README, "Resource bounds").
export const SWEEP_CHUNK = 500;

// R-LEASE-2, R-SHARE-11: records the expiry of up to `limit` lapsed claims and participations on a board, each once,
// in the order of their until. A claim: task.expired then task.ready, with the expired holder as actor. A
// participation: lapsePart. The claims index and the participations index make each one range read. Only a claimed
// task holds a claim; only an active participation lapses.
export function sweepExpired(ctx, board, limit = SWEEP_CHUNK) {
  const claims = ctx.store.all("SELECT * FROM tasks WHERE board = ? AND claim_by IS NOT NULL AND state = 'claimed' AND claim_until < ? ORDER BY claim_until, seq LIMIT ?", board, ctx.now, limit)
    .map((t) => ({ at: Number(t.claim_until), t }));
  const parts = ctx.store.all('SELECT seq, until FROM participations WHERE board = ? AND active = 1 AND until < ? ORDER BY until, seq LIMIT ?', board, ctx.now, limit)
    .map((p) => ({ at: Number(p.until), seq: p.seq }));
  // Ruling 12: several lapses in one sweep are recorded one by one in until order, each with its completion rule.
  const all = [...claims, ...parts].sort((x, y) => x.at - y.at).slice(0, limit);
  for (const x of all) {
    if (x.seq !== undefined) {
      lapsePart(ctx, x.seq);
      continue;
    }
    const t = x.t;
    const by = t.claim_by;
    const epoch = Number(t.epoch);
    dropRawTokens(ctx, t);
    const next = setState(ctx, t, 'ready', CLEAR_CLAIM);
    taskEvent(ctx, next, 'task.expired', { by, epoch }, by);
    taskEvent(ctx, next, 'task.ready', {}, by);
  }
  return all.length;
}

export const hasLapse = (store, board, now) => !!store.get("SELECT 1 FROM tasks WHERE board = ? AND claim_by IS NOT NULL AND state = 'claimed' AND claim_until < ? LIMIT 1", board, now)
  || !!store.get('SELECT 1 FROM participations WHERE board = ? AND active = 1 AND until < ? LIMIT 1', board, now);

// R-LEASE-2, R-LEASE-5: records every lapsed claim on these boards before a write's idempotency lookup, or before a
// waiting pull reads. Each chunk of SWEEP_CHUNK lapses is its own transaction, so it stays recorded when the write
// then fails, and the server answers other requests between chunks. A chunk re-reads the lapses inside its
// transaction, so concurrent requests record each lapse once between them. A lapsed participation can finish its
// shared task (R-SHARE-11) and ready waiters on other boards, so before each chunk the lapses of those boards are
// recorded first, as a finish records them (lapseBoards). `seen` holds the boards this call has taken up, so a cycle
// of needs between boards ends.
export async function recordLapses(ctx, boards, seen = new Set()) {
  for (const b of boards) {
    if (seen.has(b)) continue;
    seen.add(b);
    for (let first = true; hasLapse(ctx.store, b, ctx.clock.now()); first = false) {
      if (!first) await new Promise((r) => setImmediate(r));
      const others = lapseWaiterBoards(ctx.store, b, ctx.clock.now()).filter((w) => !seen.has(w));
      if (others.length) await recordLapses(ctx, others, seen);
      ctx.emitted = false;
      ctx.store.write(() => {
        ctx.now = ctx.clock.now();
        sweepExpired(ctx, b);
      });
      if (ctx.emitted) ctx.app.notifier.committed();
      ctx.emitted = false;
    }
  }
}

// The boards other than `board` with a task waiting on a shared task of `board` that has a lapsed participation: the
// boards whose waiters recording those lapses can ready. One range read of the board's lapsed participations
// (participations_lapse), then the waiters of each one's task (task_needs_need).
export const lapseWaiterBoards = (store, board, now) => store.all(
  `SELECT DISTINCT w.board FROM participations p JOIN task_needs n ON n.need = p.task JOIN tasks w ON w.id = n.task
   WHERE p.board = ? AND p.active = 1 AND p.until < ? AND w.state = 'waiting' AND w.board != ?`, board, now, board,
).map((r) => r.board);

// The earliest unrecorded lapse on these boards, as a clock value, or null.
export function nextLapse(store, boards) {
  if (!boards.length) return null;
  const ph = boards.map(() => '?').join(', ');
  const ats = [
    store.get(`SELECT MIN(claim_until) AS at FROM tasks WHERE claim_by IS NOT NULL AND state = 'claimed' AND board IN (${ph})`, ...boards)?.at,
    store.get(`SELECT MIN(until) AS at FROM participations WHERE active = 1 AND board IN (${ph})`, ...boards)?.at,
  ].filter((v) => v !== null && v !== undefined).map(Number);
  return ats.length ? Math.min(...ats) : null;
}

// Step 9 for a task operation: the message is a task on this board (message_not_found otherwise, R-PREC-2). A reply
// hidden from the reader is no message, before the move check too (R-SHARE-15 (3)).
export function needTask(ctx, a) {
  const row = a.id ? visibleRow(ctx, a.id) : null;
  assertNotMoved(ctx, row, ctx.board);
  const t = row && row.board === ctx.board && !row.re ? taskRow(ctx.store, row.id) : null;
  if (!t) fail('message_not_found', `no task ${a.raw} on ${ctx.board}`, 'check the id; GET /boards/{board}/tasks lists the tasks');
  return t;
}

export function assertNotFinished(t, startsFrom = []) {
  if (FINISHED.has(t.state) && !startsFrom.includes(t.state)) fail('task_finished', `${t.id} is ${t.state}`, 'a finished task takes no further operation');
}

// R-OWN-2: the owner (the exact actor), the owner's person acting directly, or a person with manage.
export function assertTaskOwner(ctx, t, manage) {
  if (t.owner === ctx.actor) return;
  if (ctx.agent === null && personOf(t.owner) === ctx.person) return;
  if (manage) return;
  fail('task_not_owned', `${t.id} is owned by ${t.owner}`, 'only the owner, the owner\'s person or a person with manage on the board does this');
}

// R-CLAIM-3, R-CLAIM-6: the holder check. The epoch and the token, or the actor's held-claim record for a missing one;
// never the actor. claim_not_held when neither is given and there is no record; claim_lost for anything else that is
// not the current, unlapsed claim.
export function assertHolder(ctx, t, creds) {
  const rec = ctx.store.get('SELECT epoch, token_hash FROM held_claims WHERE actor = ? AND task = ?', ctx.actor, t.id);
  if (creds.epoch === undefined && creds.token === undefined && !rec) fail('claim_not_held', `${ctx.actor} holds no claim on ${t.id}`, 'send the epoch and the token of your claim');
  const epoch = creds.epoch ?? (rec ? Number(rec.epoch) : undefined);
  const hash = creds.token !== undefined ? hashClaimToken(creds.token) : rec && Number(rec.epoch) === epoch ? rec.token_hash : null;
  const lost = () => fail('claim_lost', `the claim on ${t.id} is no longer held with these credentials`, 'claim it again');
  if (t.state !== 'claimed' || lapsed(t, ctx.now) || epoch !== Number(t.epoch) || hash === null || hash !== t.token_hash) lost();
}

// R-CLAIM-5 with R-AUTH-7.
export function mayClaim(t, actor) {
  return !t.for_actor || actorMatches(t.for_actor, actor);
}

// The claim guard of R-PREC-2: task_finished, task_waiting, task_blocked, task_claimed, task_assigned.
export function assertClaimable(ctx, t) {
  assertNotFinished(t);
  if (t.state === 'waiting') fail('task_waiting', `${t.id} waits on its needs`, 'claim it when its needs are completed');
  if (t.state === 'blocked') fail('task_blocked', `${t.id} is blocked`, 'its owner unblocks it');
  if (t.state === 'claimed') fail('task_claimed', `${t.id} is claimed by ${t.claim_by}`, 'claim another task, or wait for the lease to lapse');
  if (!mayClaim(t, ctx.actor)) fail('task_assigned', `${t.id} is for ${t.for_actor}`, 'only the person or actor the task is for may claim it');
}

// R-ID-4 and R-NEEDS-1: each need as { board, id }, in the order given, without duplicates. A need on another server is
// cross_server_reference (step 7).
export function parseNeeds(ctx, list, board) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const parts = raw.split(':');
    if (parts.length === 3 && parts[0] !== ctx.state.serverName) fail('cross_server_reference', `${raw} names another server`, `needs stay on server ${ctx.state.serverName}`);
    const id = parts.at(-1);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ board: parts.length >= 2 ? parts.at(-2) : board, id, raw });
  }
  return out;
}

// R-NEEDS-2: each need is an existing task on the board it names, not the task itself, and closes no cycle. The walk
// follows needs across every board, and stops after MAX_NEEDS_WALK links.
export function checkNeeds(ctx, needs, self) {
  for (const n of needs) {
    const t = taskRow(ctx.store, n.id);
    if (!t || t.board !== n.board) fail('invalid_needs', `${n.raw} is not a task`, 'a need names an existing task');
    if (self && n.id === self) fail('invalid_needs', 'a task cannot need itself', 'remove it from the needs');
    if (t.state !== 'completed') {
      const w = ctx.store.get(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM task_needs x JOIN tasks w ON w.id = x.task WHERE x.need = ? AND w.state = 'waiting' AND x.task <> ? LIMIT ?)",
        n.id, self ?? '', MAX_WAITERS,
      );
      if (Number(w.n) >= MAX_WAITERS) fail('invalid_needs', `${n.raw} already has ${MAX_WAITERS.toLocaleString('en-US')} waiting tasks, the most that one task may have`, 'need another task, or wait until this one completes');
    }
  }
  if (!self || !needs.length) return;
  // A new task is needed by nothing, so it closes no cycle; an existing one closes a cycle when a need reaches it.
  // The walk reads at most MAX_NEEDS_WALK need edges, so its work is bounded whatever the shape of the graph.
  const seen = new Set();
  const stack = needs.map((n) => n.id);
  let edges = 0;
  while (stack.length) {
    const id = stack.pop();
    if (id === self) fail('invalid_needs', 'these needs close a cycle', 'a task cannot wait on a task that waits on it');
    if (seen.has(id)) continue;
    seen.add(id);
    const next = ctx.store.all('SELECT need FROM task_needs WHERE task = ?', id);
    edges += next.length;
    if (edges > MAX_NEEDS_WALK) fail('invalid_needs', `the needs behind these needs have more than ${MAX_NEEDS_WALK.toLocaleString('en-US')} links to check for a cycle`, 'need fewer, closer tasks');
    for (const r of next) stack.push(r.need);
  }
}

export function storeNeeds(ctx, id, needs) {
  ctx.store.run('DELETE FROM task_needs WHERE task = ?', id);
  needs.forEach((n, i) => ctx.store.run('INSERT INTO task_needs (task, pos, need) VALUES (?, ?, ?)', id, i, n.id));
  ctx.store.run("UPDATE task_needs SET bad = 1 WHERE task = ? AND need IN (SELECT id FROM tasks WHERE state IN ('failed', 'canceled'))", id);
  ctx.store.run('UPDATE tasks SET bad_needs = (SELECT COUNT(*) FROM task_needs WHERE task = ? AND bad = 1) WHERE id = ?', id, id);
}

// ready when every need is completed, else waiting (R-TASK-3, R-NEEDS-5).
export function readiness(ctx, id) {
  const open = ctx.store.get("SELECT 1 FROM task_needs n LEFT JOIN tasks t ON t.id = n.need WHERE n.task = ? AND (t.state IS NULL OR t.state <> 'completed') LIMIT 1", id);
  return open ? 'waiting' : 'ready';
}

// R-NEEDS-3: completing a task readies, in the same step, every waiting task whose needs are now all completed, with
// task.ready on that task's board, in the name of `actor` (a lapse's participant when a lapse completes it, R-SHARE-11).
// One indexed query finds them.
export function readyWaiters(ctx, needId, actor = ctx.actor) {
  const rows = ctx.store.all(
    `SELECT w.* FROM task_needs n JOIN tasks w ON w.id = n.task
     WHERE n.need = ? AND w.state = 'waiting'
       AND NOT EXISTS (SELECT 1 FROM task_needs o LEFT JOIN tasks x ON x.id = o.need WHERE o.task = w.id AND (x.state IS NULL OR x.state <> 'completed'))
     GROUP BY w.id ORDER BY w.seq`,
    needId,
  );
  for (const w of rows) taskEvent(ctx, setState(ctx, w, 'ready'), 'task.ready', {}, actor);
  return rows.length;
}

// The boards of the waiting tasks that wait on a task: the boards whose tasks its completion may ready.
export const waiterBoards = (store, id) => store.all("SELECT DISTINCT w.board FROM task_needs n JOIN tasks w ON w.id = n.task WHERE n.need = ? AND w.state = 'waiting'", id).map((r) => r.board);

export const qualifiedNeeds = (ctx, needs) => needs.map((n) => qualify(ctx, n.board, n.id));
