// links.mjs — links between messages (R-LINK-1 to R-LINK-9), their targets, full or stub (R-LINK-2 to R-LINK-4), and
// references to messages on any board of the server (R-ID-4, R-MOVE-5).
//
// A link is one row of `links` (store.mjs, migration 5). Its board is the board of its source message now, so a move
// of the source takes the link along; its `to` is shown on the target's board now (R-MOVE-5). Notices (R-LINK-7) are
// opened by emit() in model.mjs, which compares each link's `seen` status with the target's status after the event.
import { randomBytes } from 'node:crypto';
import { iso } from './clock.mjs';
import { fail, usage } from './errors.mjs';
import { hasLabel, labelOf } from './labels.mjs';
import { assertNotMoved, hiddenFor, MESSAGE_ID_RE, messageRow, movedFrom, permissionsOf, qualify, SEGMENT_RE } from './model.mjs';
import { stateAt, taskOf, taskRow, viewMessage } from './tasks.mjs';

export const LINK_ID_RE = /^lnk_[0-9a-z]{8,64}$/;

// The most links from one message, and to one message (see the README, "Resource bounds").
export const MAX_LINKS = 1000;

// lnk_ + 9 base-36 characters of time + 10 hex characters, as message IDs are made.
export const newLinkId = (ms) => `lnk_${Math.max(0, ms).toString(36).padStart(9, '0').slice(-9)}${randomBytes(5).toString('hex')}`;

// R-ID-4: a reference is a plain ID (board `board`, or any board when board is null), <board>:<id> or
// <server>:<board>:<id>. Another server's reference is 400 cross_server_reference (R-LINK-9). Returns {board, id}.
export function parseRef(ctx, raw, board, what = 'a message reference') {
  if (typeof raw !== 'string') usage(`${what} must be a string`, 'send <id>, <board>:<id> or <server>:<board>:<id>');
  const parts = raw.split(':');
  const id = parts.at(-1);
  if (parts.length > 3 || !MESSAGE_ID_RE.test(id) || parts.slice(0, -1).some((p) => !SEGMENT_RE.test(p))) usage(`invalid ${what} ${JSON.stringify(raw.slice(0, 80))}`, 'send <id>, <board>:<id> or <server>:<board>:<id>');
  if (parts.length === 3 && parts[0] !== ctx.state.serverName) fail('cross_server_reference', `${raw.slice(0, 200)} names another server`, `references stay on server ${ctx.state.serverName}`);
  return { board: parts.length >= 2 ? parts.at(-2) : board, id };
}

// The message a reference names, deleted or not: 409 message_moved for the board it left, 404 message_not_found when
// there is none on that board. A reference with no board takes the message on any board (GET /refs, R-MOVE-5).
// A reply hidden from the reader (R-SHARE-15) is not found, as for a link add (brief ruling 11), unless `hidden` is
// 'stub': GET /refs then gives its stub (R-SHARE-15 (5)).
export function refTarget(ctx, ref, { moved = 'refuse', hidden = 'refuse' } = {}) {
  const found = messageRow(ctx.store, ref.id);
  const row = found && hidden === 'refuse' && found.re && hiddenFor(ctx.store, found.id, ctx.person) ? null : found;
  if (row && ref.board !== null && row.board !== ref.board) {
    if (moved === 'follow' && movedFrom(ctx.store, row, ref.board)) return row;
    assertNotMoved(ctx, row, ref.board);
  }
  if (!row || (ref.board !== null && row.board !== ref.board)) fail('message_not_found', `no message ${ref.id}${ref.board ? ` on ${ref.board}` : ''}`, 'check the id');
  return row;
}

// R-LINK-2: deleted, else the task state (with lazy expiry, unless `recorded`), else the card status, else message.
export function statusOf(ctx, row, { recorded = false } = {}) {
  if (row.deleted) return 'deleted';
  const t = row.re ? null : taskRow(ctx.store, row.id);
  if (t) return recorded ? t.state : stateAt(ctx.store, t, ctx.now);
  return labelOf(ctx.store, row.seq, 'waystone.status') ?? 'message';
}

// R-LINK-3, R-LINK-4: the full target for a reader of its board, else exactly the five stub keys. opts.readable caches
// a person's read permission by board; opts.stub gives the stub to anyone (an event's payload, which every reader of
// the source board reads, R-PERM-5); opts.recorded gives the task's stored state in status, task and message, as a notice shows it (R-LINK-7);
// opts.slim stops after kind, with no message and no task, as a board snapshot shows a target (R-SNAP-6).
export function targetOf(ctx, row, person, opts = {}) {
  const { recorded = false, readable = new Map() } = opts;
  const out = { ref: qualify(ctx, row.board, row.id), board: row.board, id: row.id, status: statusOf(ctx, row, { recorded }) };
  if (opts.stub || !canRead(ctx, person, row.board, readable)) return { ...out, stub: true };
  // R-SHARE-15 (5): a reply hidden from this reader is a stub with status message, as its events show it.
  if (row.re && hiddenFor(ctx.store, row.id, person)) return { ...out, status: 'message', stub: true };
  const t = row.re ? null : taskRow(ctx.store, row.id);
  out.stub = false;
  out.kind = t ? 'task' : hasLabel(ctx.store, row.seq, 'waystone.card') ? 'card' : 'message';
  if (opts.slim) return out;
  // A notice is the record of the last recorded transition (R-LINK-7), so its whole snapshot shows the stored state:
  // a time before every lapse.
  const at = recorded ? -Infinity : ctx.now;
  out.message = viewMessage(ctx, row, at);
  if (t) out.task = taskOf(ctx, t, at, person);
  return out;
}

export function canRead(ctx, person, board, cache = new Map()) {
  if (!cache.has(board)) cache.set(board, !!permissionsOf(ctx.store, board, person).read);
  return cache.get(board);
}

// A links row with the board of its source now.
export const linkRow = (store, id) => store.get('SELECT l.*, m.board AS board FROM links l JOIN messages m ON m.id = l.from_id WHERE l.id = ?', id);

// The link object (link.schema.json), with its target as `person` may see it.
export function linkOf(ctx, l, person, opts = {}) {
  const to = messageRow(ctx.store, l.to_id);
  return {
    id: l.id,
    ref: qualify(ctx, l.board, l.id),
    from: qualify(ctx, l.board, l.from_id),
    to: qualify(ctx, to.board, to.id),
    by: l.by,
    createdAt: iso(Number(l.created_at)),
    target: targetOf(ctx, to, person, opts),
  };
}

// The links from a thread root, oldest first, every person's.
export const linksFrom = (store, id) => store.all('SELECT l.*, m.board AS board FROM links l JOIN messages m ON m.id = l.from_id WHERE l.from_id = ? ORDER BY l.seq', id);

// Adds the link from `from` (a thread root) to `to` for this actor's person, inside the write's transaction, or
// returns the person's link of that pair (R-LINK-1, DEFAULT D-65). Returns {link, created}.
export function addLink(ctx, from, to) {
  const have = ctx.store.get('SELECT l.*, m.board AS board FROM links l JOIN messages m ON m.id = l.from_id WHERE l.from_id = ? AND l.to_id = ? AND l.person = ?', from.id, to.id, ctx.person);
  if (have) return { link: have, created: false };
  // The fan-out bounds (see the README, "Resource bounds"): a status change of a target writes one notice for each
  // link to it, and a thread view and a move read every link from the root.
  const count = (col, id) => Number(ctx.store.get(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM links WHERE ${col} = ? LIMIT ?)`, id, MAX_LINKS).n);
  if (count('to_id', to.id) >= MAX_LINKS) usage(`${to.id} already has ${MAX_LINKS.toLocaleString('en-US')} links to it, the most that one message may have`, 'link another message');
  if (count('from_id', from.id) >= MAX_LINKS) usage(`${from.id} already has ${MAX_LINKS.toLocaleString('en-US')} links, the most that one message may have`, 'link from another message');
  let id;
  do id = newLinkId(ctx.now); while (ctx.store.get('SELECT 1 FROM links WHERE id = ?', id));
  ctx.store.run('INSERT INTO links (id, from_id, to_id, by, person, created_at, seen) VALUES (?, ?, ?, ?, ?, ?, ?)', id, from.id, to.id, ctx.actor, ctx.person, ctx.now, statusOf(ctx, to, { recorded: true }));
  return { link: linkRow(ctx.store, id), created: true };
}
