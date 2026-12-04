// move.mjs — moving a thread to another board (R-MOVE-1 to R-MOVE-6, R-REV-3).
//
// A move changes the board of the root and its replies (two indexed updates), of its task and of its source card key,
// and records the board the thread left in `moved`, so that the old path answers 409 message_moved (R-MOVE-4). Links
// from the root follow it, since a link's board is its source's board now (lib/links.mjs). No message is copied and
// no label is set, so the label cap is not touched. Earlier events stay on the old board's stream (R-MOVE-1).
import { fail, usage } from '../errors.mjs';
import { labelOf } from '../labels.mjs';
import { assertNotMoved, boardRow, cursorOf, emit, messageRow, permissionsOf, qualify, visibleRow } from '../model.mjs';
import { isShared } from '../shared.mjs';
import { rootView, stateAt, taskRow } from '../tasks.mjs';
import { checkIfRevision, checkRevision, parsePathId } from './messages.mjs';

// The person part of an actor, in SQL.
const PERSON_SQL = "CASE instr(by, '/') WHEN 0 THEN by ELSE substr(by, 1, instr(by, '/') - 1) END";

function move(ctx, a) {
  // Step 9: the message on this board, deleted or not.
  const row = a.id ? visibleRow(ctx, a.id) : null;
  assertNotMoved(ctx, row, ctx.board);
  if (!row || row.board !== ctx.board) fail('message_not_found', `no message ${a.raw} on ${ctx.board}`, 'check the id');
  const source = row.re ? null : labelOf(ctx.store, row.seq, 'waystone.source');
  const manage = !!permissionsOf(ctx.store, ctx.board, ctx.person).manage;
  // R-MOVE-2: the author, else (not a source card) the author's person acting directly or a manager.
  const owner = row.by === ctx.actor || (!source && ((ctx.agent === null && row.by.split('/')[0] === ctx.person) || manage));
  // R-MOVE-2's order after step 9.
  if (!boardRow(ctx.store, a.to)) fail('board_not_found', `no board ${JSON.stringify(a.to)} on this server`, 'list the boards with GET /boards');
  if (!permissionsOf(ctx.store, a.to, ctx.person).write) fail('forbidden', `${ctx.person} cannot write to ${a.to}`, null);
  if (row.re) usage(`${row.id} is a reply; only a thread root moves`, 'move the thread root');
  if (row.deleted) fail('message_deleted', `${row.id} is deleted`, 'a deleted message takes no writes');
  if (!owner) {
    if (source) fail('message_not_owned', `${row.id} is a source card of ${row.by}`, 'only the card\'s source actor moves it');
    fail('message_not_owned', `${row.id} was written by ${row.by}`, 'only the author, the author\'s person or a person with manage on the board moves it');
  }
  // Another person's undeleted reply, or link from the root, needs manage: one probe each, through messages_re and
  // links_from.
  if (!manage) {
    const reply = ctx.store.get(`SELECT id FROM messages WHERE re = ? AND deleted = 0 AND ${PERSON_SQL} <> ? LIMIT 1`, row.id, ctx.person);
    const link = reply ? null : ctx.store.get('SELECT id FROM links WHERE from_id = ? AND person <> ? LIMIT 1', row.id, ctx.person);
    if (reply || link) fail('forbidden', `the thread holds ${reply ? `another person's reply ${reply.id}` : `another person's link ${link.id}`}`, 'a person with manage on the board moves it');
  }
  const ref = source ? labelOf(ctx.store, row.seq, 'waystone.source-ref') : null;
  if (source && ctx.store.get('SELECT 1 FROM source_cards WHERE board = ? AND source = ? AND ref = ?', a.to, source, ref)) {
    fail('message_exists', `the source card ${source}:${ref} is already on ${a.to}`, 'close or update the card on that board');
  }
  const t = taskRow(ctx.store, row.id);
  if (t && stateAt(ctx.store, t, ctx.now) === 'claimed') fail('task_claimed', `${row.id} is claimed`, 'release it, or wait until it is not claimed');
  // R-SHARE-13: a shared task with an active participation does not move, even while it reads ready.
  if (isShared(t) && ctx.store.get('SELECT 1 FROM participations WHERE task = ? AND active = 1 LIMIT 1', t.id)) {
    fail('task_claimed', `${row.id} has an active participation`, 'wait until its participations end, or finish it');
  }
  checkRevision(row, a.ifRevision);
  ctx.store.run('UPDATE messages SET board = ? WHERE id = ?', a.to, row.id);
  ctx.store.run('UPDATE messages SET board = ? WHERE re = ?', a.to, row.id);
  if (t) ctx.store.run('UPDATE tasks SET board = ? WHERE id = ?', a.to, row.id);
  // A shared task's ended participations and the thread's hidden replies name the board too (R-SHARE-15).
  if (isShared(t)) ctx.store.run('UPDATE participations SET board = ? WHERE task = ?', a.to, row.id);
  ctx.store.run('UPDATE hidden_replies SET board = ? WHERE root = ?', a.to, row.id);
  if (source) ctx.store.run('UPDATE source_cards SET board = ? WHERE board = ? AND source = ? AND ref = ?', a.to, ctx.board, source, ref);
  ctx.store.run('INSERT OR IGNORE INTO moved (id, board) VALUES (?, ?)', row.id, ctx.board);
  const moved = messageRow(ctx.store, row.id);
  const payload = { from: ctx.board, to: a.to };
  emit(ctx, { type: 'message.moved', board: ctx.board, row: moved, payload });
  const pos = emit(ctx, { type: 'message.moved', board: a.to, row: moved, payload });
  const v = rootView(ctx, moved);
  const body = { ref: qualify(ctx, a.to, moved.id), message: v.message };
  if (v.task) body.task = v.task;
  body.cursor = cursorOf(pos);
  return { status: 200, body };
}

export const routes = [
  {
    name: 'moveMessage',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/move$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: (ctx, a) => ({ kind: 'move', target: a.id ?? '' }),
    args(ctx, input) {
      const b = input.body;
      // R-MOVE-2: a move to the same board is a usage error, with the arguments.
      if (typeof b.to !== 'string' || b.to === '') usage('a move needs to, the name of another board', 'send {to: <board>}');
      if (b.to === ctx.board) usage(`${b.to} is the message's own board`, 'name another board in to');
      return { id: parsePathId(ctx, input.params.id, ctx.board), raw: input.params.id, to: b.to, ifRevision: checkIfRevision(b.ifRevision) };
    },
    run: move,
  },
];
