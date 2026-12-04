// model.mjs — the context every command runs in, row-to-object mappers, events, and the expiry sweep.
// The claim token never leaves a task row through these mappers (C3c): only the claim result and the holder check read it.
import { readOnly } from './actor.mjs';
import { fail } from './errors.mjs';
import { hiddenFor, isShared, lapsePart, sharedTaskView, stateAt, stopAll } from './shared.mjs';
import { clock } from './store.mjs';
import { checkLabelCap, jparse } from './util.mjs';

export function makeCtx({ store, env = process.env, actor, step = null, explicit = false, surface = 'cli' }) {
  return { store, env, actor, step, explicit, surface, now: clock(env), cursor: 0 };
}

export const lastCursor = (store) => Number(store.get('SELECT COALESCE(MAX(cursor), 0) AS c FROM events').c);
export const iso = (ms) => new Date(ms).toISOString();

// ---- messages ------------------------------------------------------------------------------------------

export function rowToMessage(r) {
  return {
    id: r.id, channel: r.channel, text: r.text, re: r.re, replyTo: r.reply_to, by: r.by,
    labels: jparse(r.labels, {}), reactions: jparse(r.reactions, {}), attachments: jparse(r.attachments, []),
    blocks: jparse(r.blocks, []), from: null, noSync: true, revision: r.revision, createdAt: r.created_at,
  };
}

// The label board.task follows the state a read shows (R-TASK-1): a lapsed claim reads as ready, and a shared task as
// what recording its lapsed participations gives (R-SHARE-3), without writing; the next write records them.
export function messageOf(ctx, row) {
  const m = rowToMessage(row);
  const label = m.labels['board.task'];
  if (!row.re && (label === 'claimed' || label === 'ready')) {
    const t = taskRow(ctx.store, row.id);
    if (t) m.labels['board.task'] = stateAt(ctx.store, t, ctx.now());
  }
  return m;
}

export const messageRow = (store, id) => store.get('SELECT * FROM messages WHERE id = ?', id);

// A message by ID as the acting profile sees it: a reply of a blind result that it does not see is no message
// (R-SHARE-15 (3), ruling R2), for a read and for a write that names it.
export function needMessage(ctx, id) {
  const found = typeof id === 'string' ? messageRow(ctx.store, id) : null;
  const row = found && found.re && hiddenFor(ctx.store, found.id, ctx.actor) ? null : found;
  if (!row) fail('message_not_found', `no message ${JSON.stringify(String(id).slice(0, 60))}`, 'ids look like msg_...; list a channel with waystone read <channel>');
  return row;
}

export const rootOf = (row) => row.re ?? row.id;

export function emit(ctx, type, { row = null, payload = {}, actor = ctx.actor } = {}) {
  const m = row ? rowToMessage(row) : null;
  const res = ctx.store.run(
    'INSERT INTO events (type, created_at, actor, message_id, channel, re, payload, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    type, iso(ctx.now()), actor, m?.id ?? null, m?.channel ?? null, m ? (m.re ?? m.id) : null, JSON.stringify(payload), m ? JSON.stringify(m) : null,
  );
  ctx.cursor = Number(res.lastInsertRowid);
  return ctx.cursor;
}

// An event as `ctx.actor` reads it. Every event of a reply hidden from that profile carries a stub of the reply in
// place of its message, and an empty payload (R-SHARE-15 (4), ruling R2), as on a server.
export const eventOf = (r, ctx = null) => {
  const e = { cursor: Number(r.cursor), type: r.type, createdAt: r.created_at, payload: jparse(r.payload, {}) };
  if (ctx && r.message_id && r.re && r.message_id !== r.re && hiddenFor(ctx.store, r.message_id, ctx.actor)) {
    e.payload = {};
    e.stub = { id: r.message_id, status: 'message', stub: true };
  } else if (r.message) e.message = jparse(r.message, null);
  if (r.actor) e.actor = r.actor;
  return e;
};

// The one rule for who may change a label on an existing message. A source card (waystone.source=<name>) belongs to the
// outside tool that mirrors it, so only its actor source:<name> changes its caller labels. waystone's own reserved labels
// (waystone.*, board.*) are set by waystone itself on paths that check their own rules (delete, the close of a source card).
// Every path that sets or removes a label on an existing message reaches this through applyLabels; the table test in
// test_inbox.mjs ("no write path lets another actor change a source card's labels") walks them all.
const RESERVED = /^(waystone|board)\./;
export function assertLabelWritable(ctx, existing, keys) {
  const source = existing['waystone.source'];
  if (source && ctx.actor !== `source:${source}` && keys.some((k) => !RESERVED.test(k))) {
    fail('message_not_owned', `this card is mirrored by the source ${source}; only source:${source} changes its labels`, `answer it in ${source}, which closes this card`);
  }
}

// Update labels on a message (internal keys allowed); returns the stored row. emitEvent adds labels.changed.
export function applyLabels(ctx, id, set = {}, unset = [], { event = false } = {}) {
  const row = messageRow(ctx.store, id);
  const labels = jparse(row.labels, {});
  const before = { ...labels };
  assertLabelWritable(ctx, labels, [...Object.keys(set), ...unset]);
  const changedSet = {};
  const changedUnset = [];
  for (const [k, v] of Object.entries(set)) { if (labels[k] !== v) { labels[k] = v; changedSet[k] = v; } }
  for (const k of unset) { if (k in labels) { delete labels[k]; changedUnset.push(k); } }
  if (!Object.keys(changedSet).length && !changedUnset.length) return row;
  if ([...Object.keys(changedSet), ...changedUnset].some((k) => !RESERVED.test(k))) checkLabelCap(labels, before);
  ctx.store.run('UPDATE messages SET labels = ? WHERE id = ?', JSON.stringify(labels), id);
  const next = messageRow(ctx.store, id);
  if (event) emit(ctx, 'labels.changed', { row: next, payload: { set: changedSet, unset: changedUnset } });
  return next;
}

// ---- tasks ---------------------------------------------------------------------------------------------

export const taskRow = (store, id) => store.get('SELECT * FROM tasks WHERE id = ?', id);

// The task object, claim token never included. A lapsed claim reads as ready with no claim. A shared task's view
// adds the six keys of R-SHARE-3 as the acting profile sees them; only a thread read passes reasons: true (D-112).
export function taskView(ctx, t, opts = {}) {
  if (isShared(t)) return sharedTaskView(ctx, t, opts);
  const lapsed = t.state === 'claimed' && t.claim_until < ctx.now();
  const claimed = t.state === 'claimed' && !lapsed;
  return {
    state: lapsed ? 'ready' : t.state, owner: t.owner, for: t.for_profile, needs: jparse(t.needs, []),
    claim: claimed ? { by: t.claim_by, epoch: t.epoch, until: iso(t.claim_until) } : null,
    leaseMs: t.lease_ms, result: t.result, reason: t.reason, blockKind: t.block_kind, requireVerified: !!t.require_verified,
  };
}

// ---- writes ----------------------------------------------------------------------------------------------

// One clock reading for one write (ruling R16): inside fn, ctx.now() returns the time read at its start, so its sweep,
// its checks, its counts and its result all agree. A nested call keeps the outer reading.
export function atOneTime(ctx, fn) {
  if (ctx.frozen) return fn();
  const read = ctx.now;
  const t = read();
  ctx.now = () => t;
  ctx.frozen = true;
  try { return fn(); } finally { ctx.now = read; ctx.frozen = false; }
}

// A cheap probe: is a claim or a participation lapsed at now? A participation is probed in every state, so a lapse
// on a ready shared task is found too (R-SHARE-11).
function lapseDue(ctx, now) {
  if (ctx.store.get("SELECT 1 AS x FROM tasks WHERE state = 'claimed' AND claim_until < ? LIMIT 1", now)) return true;
  return ctx.store.shared() && !!ctx.store.get('SELECT 1 AS x FROM participations WHERE active = 1 AND until < ? LIMIT 1', now);
}

// Records every lapse at now, inside the caller's transaction, which selects them, so two processes never record one
// lapse twice. A lapsed claim moves to ready (R-LEASE-2). Each lapsed participation is recorded in until order, and the
// completion rule applies after each (R-SHARE-11, ruling 12); a later lapse of a task that the earlier one finished
// was stopped by it and is not a lapse (L38).
function recordLapses(ctx) {
  const now = ctx.now();
  const rows = ctx.store.all("SELECT id, claim_by, epoch FROM tasks WHERE state = 'claimed' AND claim_until < ? ORDER BY id", now);
  for (const t of rows) {
    ctx.store.run("UPDATE tasks SET state = 'ready', token = NULL, claim_by = NULL, claim_until = NULL WHERE id = ?", t.id);
    const row = applyLabels(ctx, t.id, { 'board.task': 'ready' });
    // The expired holder is the actor of its expiry, whoever's command recorded it (contract R-LEASE-2).
    emit(ctx, 'task.expired', { row, payload: { by: t.claim_by, epoch: t.epoch }, actor: t.claim_by });
    emit(ctx, 'task.ready', { row, actor: t.claim_by });
  }
  let n = rows.length;
  if (ctx.store.shared()) {
    for (const p of ctx.store.all('SELECT seq FROM participations WHERE active = 1 AND until < ? ORDER BY until, seq', now)) if (lapsePart(ctx, p.seq)) n += 1;
  }
  return n;
}

// The sweep of a process that reads and waits (wait, watch, the profile's waiting pull): records the lapses in a
// transaction of its own, only when the probe finds one. With WAYSTONE_READONLY set it writes nothing (ruling R17); the
// reads still show each lapse.
export function sweepExpired(ctx) {
  if (readOnly(ctx.env ?? {})) return 0;
  return atOneTime(ctx, () => (lapseDue(ctx, ctx.now()) ? ctx.store.tx(() => recordLapses(ctx)) : 0));
}

// Every write, at one clock reading: the sweep in its own commit, so a write that then fails leaves the lapses
// recorded (R-LEASE-2, ruling R22); then one BEGIN IMMEDIATE transaction that records any lapse the sweep did not see
// before the operation runs (ruling R16), so the operation's checks count only unlapsed participations.
export function write(ctx, fn) {
  return atOneTime(ctx, () => {
    sweepExpired(ctx);
    // Under the one frozen reading, this sweep finds only lapses that the committed sweep above already recorded, or that
    // another process recorded in between, so it records nothing new today (the mutant that removes it is equivalent).
    // It stays as ruling R16 asks: the operation's checks rely on it, not on a sweep in another transaction.
    return ctx.store.tx(() => { recordLapses(ctx); return fn(); });
  });
}

// Cancel a task (any state but completed or canceled) and clear its claim. Used by `cancel` and by deleting a task root.
// A shared task's round keeps its results.
export function cancelTaskRow(ctx, id, reason) {
  const t = taskRow(ctx.store, id);
  if (!t || t.state === 'completed' || t.state === 'canceled') return false;
  ctx.store.run("UPDATE tasks SET state = 'canceled', reason = ?, token = NULL, claim_by = NULL, claim_until = NULL WHERE id = ?", reason, id);
  const row = applyLabels(ctx, id, { 'board.task': 'canceled' });
  emit(ctx, 'task.canceled', { row, payload: { reason } });
  // R-SHARE-9: a shared task's active participations stop after task.canceled, and every held record of it ends.
  if (isShared(t)) stopAll(ctx, id);
  return true;
}
