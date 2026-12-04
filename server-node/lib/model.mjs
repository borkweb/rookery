// model.mjs — the records the API returns and the event log: messages (R-MSG-1), boards and permissions (R-PERM-1),
// qualified IDs (R-ID-3), events (R-EVT-2, R-EVT-11, R-EVT-12) and cursors (R-TIME-3).
import { randomBytes } from 'node:crypto';
import { iso } from './clock.mjs';
import { PERMS } from './config.mjs';
import { fail } from './errors.mjs';
import { labelOf, labelsOf } from './labels.mjs';

export const MESSAGE_ID_RE = /^msg_[0-9a-z]{8,64}$/;
export const SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const CURSOR_RE = /^c(0|[1-9][0-9]{0,15})$/;

export const cursorOf = (pos) => `c${pos}`;
export const posOf = (cursor) => (CURSOR_RE.test(cursor) ? Number(cursor.slice(1)) : null);

// msg_ + 9 base-36 characters of time + 10 hex characters, as the local waystone makes them (R-ID-1).
export function newMessageId(ms) {
  return `msg_${Math.max(0, ms).toString(36).padStart(9, '0').slice(-9)}${randomBytes(5).toString('hex')}`;
}

export const qualify = (ctx, board, id) => `${ctx.state.serverName}:${board}:${id}`;

// The 14 keys, in the order of R-MSG-1. from is null and noSync true in this version (R-MSG-2).
export function messageOf(row) {
  return {
    id: row.id,
    channel: row.channel,
    text: row.text,
    re: row.re ?? null,
    replyTo: row.reply_to ?? null,
    by: row.by,
    labels: row.labels,
    reactions: JSON.parse(row.reactions),
    attachments: JSON.parse(row.attachments),
    blocks: JSON.parse(row.blocks),
    from: null,
    noSync: true,
    revision: Number(row.revision),
    createdAt: iso(Number(row.created_at)),
  };
}

// A messages row with its labels: row.labels reads them from message_labels (labels.mjs) on each use, as a fresh object.
export function withLabels(store, row) {
  if (row) Object.defineProperty(row, 'labels', { get: () => labelsOf(store, row.seq), enumerable: true, configurable: true });
  return row;
}

export const messageRow = (store, id) => withLabels(store, store.get('SELECT * FROM messages WHERE id = ?', id));
export const messageRows = (store, sql, ...params) => store.all(sql, ...params).map((r) => withLabels(store, r));
// A message ID is taken while a message has it, and forever after a purge deleted it (R-ID-1).
export const idTaken = (store, id) => !!messageRow(store, id) || !!store.get('SELECT 1 FROM purged_ids WHERE id = ?', id);

// The status a link target shows (R-LINK-2): deleted, else the task state, else the card status, else message. An
// event records the stored state; a read shows a lapsed claim as ready (tasks.mjs).
export function targetStatus(row, store = null) {
  if (!row) return 'message';
  if (row.deleted) return 'deleted';
  const t = store && !row.re ? store.get('SELECT state FROM tasks WHERE id = ?', row.id) : null;
  if (t) return t.state;
  return (store ? labelOf(store, row.seq, 'waystone.status') : row.labels['waystone.status']) ?? 'message';
}

export function boardRow(store, name) {
  return store.get('SELECT * FROM boards WHERE name = ?', name);
}

// A person's effective permissions on a board: the union of their own grants and the grants to '*'.
export function permissionsOf(store, board, person) {
  const rows = store.all("SELECT perm FROM grants WHERE board = ? AND (person = ? OR person = '*')", board, person);
  const have = new Set(rows.map((r) => r.perm));
  return Object.fromEntries(PERMS.map((p) => [p, have.has(p)]));
}

export function boardOf(ctx, row) {
  const out = { name: row.name, ref: `${ctx.state.serverName}:${row.name}`, title: row.title, team: row.team };
  if (row.description !== null && row.description !== undefined) out.description = row.description;
  out.permissions = permissionsOf(ctx.store, row.name, ctx.person);
  return out;
}

// Appends one event inside the current write transaction and returns its position. The message is stored as it is
// right after the change (R-EVT-12); root_status is the thread root's status after the change, for stubs (R-LINK-6).
export function emit(ctx, { type, board, payload = {}, row = null, actor = ctx.actor }) {
  const pos = ctx.store.head() + 1;
  ctx.store.setMeta('head', pos);
  const rootId = row ? (row.re ?? row.id) : null;
  const root = row ? (row.re ? messageRow(ctx.store, row.re) : row) : null;
  ctx.store.run(
    'INSERT INTO events (pos, type, board, actor, created_at, message_id, root_id, root_status, channel, payload, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    pos, type, board, actor, ctx.now, row?.id ?? null, rootId, root ? targetStatus(root, ctx.store) : null, row?.channel ?? null,
    JSON.stringify(payload), row ? JSON.stringify(messageOf(row)) : null,
  );
  ctx.emitted = true;
  if (row) {
    noticeCheck(ctx, row.id);
    if (rootId !== row.id) noticeCheck(ctx, rootId);
  }
  return pos;
}

// R-SHARE-15: whether the message is a result reply of a blind shared task that `person` may not see: it has a
// hidden_replies row, and neither the task owner's person nor the result author's person is the reader. A reply that
// is hidden stays hidden for as long as it exists (DEFAULT D-83). One primary-key probe.
export const hiddenFor = (store, id, person) => !!store.get('SELECT 1 FROM hidden_replies WHERE id = ? AND author_person <> ? AND owner_person <> ?', id, person ?? '', person ?? '');

// The SQL form of "not hidden from the reader" for a message ID column. It takes the reader's person twice.
export const notHiddenSql = (col) => `NOT EXISTS (SELECT 1 FROM hidden_replies h WHERE h.id = ${col} AND h.author_person <> ? AND h.owner_person <> ?)`;

// A step-9 lookup of a message by ID as this reader sees it: a hidden reply is no message (R-SHARE-15 (3)).
export function visibleRow(ctx, id) {
  const row = messageRow(ctx.store, id);
  return row && row.re && hiddenFor(ctx.store, row.id, ctx.person) ? null : row;
}

// Whether a message's thread left `board` by a move (R-MOVE-4). A move records the root only; a reply goes with it.
export const movedFrom = (store, row, board) => !!store.get('SELECT 1 FROM moved WHERE id = ? AND board = ?', row.re ?? row.id, board);

// R-MOVE-4: a request that names a message on a board its thread moved away from gets 409 message_moved, with the new
// qualified ID first in next. Called by every step-9 lookup of a message on a board, before its not-found check.
export function assertNotMoved(ctx, row, board) {
  if (row && row.board !== board && movedFrom(ctx.store, row, board)) fail('message_moved', `${row.id} moved to ${row.board}`, qualify(ctx, row.board, row.id));
}

// R-LINK-7: after an event on a message, each link to it whose target status changed since the last recorded change
// opens a notice for the link's person, or replaces the open one. Only an event records a change, so a lapse that no
// write has recorded yet leaves the notice as it was. One index probe when the message has no links.
function noticeCheck(ctx, id) {
  const links = ctx.store.all('SELECT id, person, seen FROM links WHERE to_id = ?', id);
  if (!links.length) return;
  const status = targetStatus(messageRow(ctx.store, id), ctx.store);
  for (const l of links) {
    if (l.seen === status) continue;
    const after = Number(ctx.store.get('SELECT MAX(seq) AS s FROM messages').s ?? 0);
    ctx.store.run('INSERT OR REPLACE INTO link_notices (link_id, person, previous, after_msg, created_at) VALUES (?, ?, ?, ?, ?)', l.id, l.person, l.seen, after, ctx.now);
    ctx.store.run('UPDATE links SET seen = ? WHERE id = ?', status, l.id);
  }
}

// An event as GET /events shows it. On a board the person cannot read, the event carries a stub of its thread root
// in place of the message, and an empty payload (R-LINK-6).
export function eventOf(ctx, r, { readable }) {
  const e = { cursor: cursorOf(r.pos), type: r.type, createdAt: iso(Number(r.created_at)), board: r.board, actor: r.actor };
  // R-SHARE-15 (4): every event of a hidden reply carries the reply's stub, as an unreadable board's events do.
  if (readable && r.message_id !== null && r.message_id !== r.root_id && hiddenFor(ctx.store, r.message_id, ctx.person)) {
    e.payload = {};
    e.stub = { ref: qualify(ctx, r.board, r.message_id), board: r.board, id: r.message_id, status: 'message', stub: true };
  } else if (readable) {
    e.payload = JSON.parse(r.payload);
    if (r.message !== null) e.message = JSON.parse(r.message);
  } else {
    e.payload = {};
    e.stub = { ref: qualify(ctx, r.board, r.root_id), board: r.board, id: r.root_id, status: r.root_status ?? 'message', stub: true };
  }
  return e;
}
