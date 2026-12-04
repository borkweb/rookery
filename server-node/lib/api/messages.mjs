// messages.mjs — the message endpoints: post, reply, edit, delete, react, label, the thread read, the channel read
// (threads) and the channel list. Blocks name the board's schemas (R-SCHEMA-5); attachments name files the person may
// read (R-FILE-4). Moves (R-MOVE-*) and the `ids` filter are B4. A task root reads with its task (R-MSG-10) and is
// canceled by its delete (R-MSG-8); a source card takes edits, deletes and caller labels only from its source actor
// (R-SOURCE-4).
import { simpleFold } from '../../../client/lib/casefold.mjs';
import { iso } from '../clock.mjs';
import { fail, usage } from '../errors.mjs';
import { checkLabelCap, defineLabel, hasLabel, labelSql, setLabels, unsetLabel } from '../labels.mjs';
import { assertNotMoved, cursorOf, emit, idTaken, MESSAGE_ID_RE, messageOf, messageRow, messageRows, newMessageId, notHiddenSql, permissionsOf, qualify, SEGMENT_RE, visibleRow } from '../model.mjs';
import { depthOf, MAX_DEPTH, validate } from '../schemas.mjs';
import { addFileRefs, dropFileRefs, resolveAttachments } from './files.mjs';
import { findSchema } from './schemas.mjs';
import { linkOf, linksFrom } from '../links.mjs';
import { nextTail, pageBudget, pageStart, pageToken } from '../pages.mjs';
import { rootView, taskRow } from '../tasks.mjs';
import { cancelTask } from './tasks.mjs';

export const LABEL_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const SCHEMA_REF_RE = /^[a-z][a-z0-9._-]{0,63}@[0-9]{1,6}$/;
export const FILE_ID_RE = /^file_[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
export const MAX_TEXT = 10000;
export const MAX_ATTACHMENTS = 10;
// R-BOUND-3: a thread read's page token, and the replies it reads from the store at a time.
const THREAD_KIND = 'thread';
const REPLY_CHUNK = 64;
export const CHANNEL_FILTER_RE = /^[a-z0-9][a-z0-9._-]{0,63}(\/[a-z0-9][a-z0-9._-]{0,63}){0,7}\/?$/;
// R-MSG-9: the ECMA-262 whitespace set, spelled out.
const EMOJI_SPACE = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const POSITIVE_RE = /^[1-9][0-9]{0,15}$/;

export const codePoints = (s) => { let n = 0; for (const _ of s) n++; return n; };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// R-MSG-3.
export function checkChannel(ch) {
  if (ch === undefined || ch === null) usage('a channel is required', 'send channel');
  if (typeof ch !== 'string') usage('channel must be a string', 'send channel as a string');
  const parts = ch.split('/');
  if (parts.length > 8 || !parts.every((p) => SEGMENT_RE.test(p))) fail('invalid_channel', `invalid channel ${JSON.stringify(ch.slice(0, 80))}`, 'up to 8 segments joined by /; each matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  return ch;
}

// R-MSG-4.
export function checkText(text) {
  if (text === undefined || text === null) return '';
  if (typeof text !== 'string') usage('text must be a string', 'send text as a string');
  if (codePoints(text) > MAX_TEXT) fail('text_too_long', `the text has ${codePoints(text)} characters`, `at most ${MAX_TEXT} characters (code points)`);
  return text;
}

// R-LABEL-1 and R-LABEL-2: caller labels. Returns a fresh map in the order sent.
export function checkCallerLabels(labels) {
  if (labels === undefined || labels === null) return {};
  if (!isObject(labels)) usage('labels must be an object of key to value', 'send labels as {"key": "value"}');
  const out = {};
  for (const [k, v] of Object.entries(labels)) {
    if (!LABEL_KEY_RE.test(k)) fail('invalid_label', `invalid label key ${JSON.stringify(k.slice(0, 80))}`, 'a key matches ^[a-z0-9][a-z0-9_.-]{0,63}$');
    if (k.startsWith('board.') || k.startsWith('waystone.')) fail('reserved_label', `the label prefix of ${k} is reserved`, 'board. and waystone. keys are written only by the server');
    if (typeof v !== 'string' || Buffer.byteLength(v, 'utf8') > 256 || CONTROL.test(v)) fail('invalid_label', `invalid value for label ${k}`, 'a value is at most 256 bytes of UTF-8 with no control characters');
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return checkLabelCap(out);
}

// The shape of each block (R-SCHEMA-3: a waystone-* schema is reserved). Whether the schema exists is checked later.
export function checkBlocks(blocks) {
  if (blocks === undefined || blocks === null) return [];
  if (!Array.isArray(blocks)) usage('blocks must be a list', 'send blocks as [{"schema": "name@1", "data": {...}}]');
  return blocks.map((b, i) => {
    if (!isObject(b) || typeof b.schema !== 'string' || !SCHEMA_REF_RE.test(b.schema) || !('data' in b)) usage(`block ${i} needs schema (name@version) and data`, 'send {"schema": "name@1", "data": {...}}');
    if (b.schema.startsWith('waystone-')) fail('reserved_schema', `${b.schema} is a reserved schema`, 'waystone-* blocks are written only by the card paths and complete');
    if (depthOf(b.data) > MAX_DEPTH) usage(`block ${i}: the data nests deeper than ${MAX_DEPTH} levels`);
    return { schema: b.schema, data: b.data };
  });
}

// The shape of each attachment, and at most 10 of them (R-FILE-4).
export function checkAttachments(atts) {
  if (atts === undefined || atts === null) return [];
  if (!Array.isArray(atts)) usage('attachments must be a list', 'send attachments as [{"id": "file_<sha256>"}]');
  if (atts.length > MAX_ATTACHMENTS) usage(`${atts.length} attachments`, `at most ${MAX_ATTACHMENTS} attachments for each message`);
  return atts.map((a, i) => {
    if (!isObject(a) || typeof a.id !== 'string' || !FILE_ID_RE.test(a.id)) usage(`attachment ${i} needs id (file_<sha256>)`, 'upload the file first with PUT /files/{sha256}');
    for (const k of ['name', 'type']) {
      if (a[k] !== undefined && (typeof a[k] !== 'string' || codePoints(a[k]) < 1 || codePoints(a[k]) > 255)) usage(`attachment ${i}: ${k} must be 1 to 255 characters`);
    }
    return { id: a.id, name: a.name, type: a.type };
  });
}

// R-SCHEMA-5: every block names a schema of this board (schema_not_found), then every block's data matches its schema
// (invalid_block), in the order of errors.md. Stored as {schema, version, data}.
export function resolveBlocks(ctx, blocks) {
  const found = blocks.map((b) => {
    const at = b.schema.lastIndexOf('@');
    const s = findSchema(ctx.store, ctx.board, b.schema.slice(0, at), Number(b.schema.slice(at + 1)));
    if (!s) fail('schema_not_found', `board ${ctx.board} has no schema ${b.schema}`, `create it first with POST /boards/${ctx.board}/schemas`);
    return s;
  });
  return blocks.map((b, i) => {
    const s = found[i];
    const errs = validate(s.definition, b.data, '$', ctx.budget);
    if (errs.length) fail('invalid_block', `block ${i} does not match ${s.name}@${s.version}: ${errs.slice(0, 3).join('; ')}`, `read the schema with GET /boards/${ctx.board}/schemas/${s.name}@${s.version}`);
    return { schema: s.name, version: s.version, data: b.data };
  });
}

// R-MSG-5: the text of a post with no text and a block. JSON.stringify of the data as JSON.parse read it, so the key
// order and the number forms are ECMA-262's; then the first 160 code points.
export function blockSummary(b) {
  const json = JSON.stringify(b.data);
  let head = '';
  let n = 0;
  for (const c of json) { if (n++ === 160) break; head += c; }
  return `${b.schema}@${b.version}: ${head}`;
}

export function insertMessage(ctx, m) {
  checkLabelCap(m.labels);
  let id = m.id;
  if (!id) do id = newMessageId(ctx.now); while (idTaken(ctx.store, id));
  const seq = ctx.store.run(
    'INSERT INTO messages (id, board, channel, text, text_fold, re, reply_to, by, attachments, blocks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, ctx.board, m.channel, m.text, simpleFold(m.text), m.re ?? null, m.replyTo ?? null, ctx.actor, JSON.stringify(m.attachments ?? []), JSON.stringify(m.blocks ?? []), ctx.now,
  ).lastInsertRowid;
  setLabels(ctx.store, Number(seq), m.labels);
  return messageRow(ctx.store, id);
}

// A post or a reply, after its target checks: schema_not_found, invalid_block, proof_missing_file, message_exists, in
// the order of errors.md. Returns the run result of a create.
function createMessage(ctx, a, where) {
  const blocks = resolveBlocks(ctx, a.blocks);
  const attachments = resolveAttachments(ctx, a.attachments);
  if (a.id && idTaken(ctx.store, a.id)) fail('message_exists', `${a.id} is already in use`, 'propose another id, or leave it out');
  const text = a.text || (blocks.length ? blockSummary(blocks[0]) : '');
  const row = insertMessage(ctx, { id: a.id, ...where, text, labels: a.labels, blocks, attachments });
  addFileRefs(ctx, row.id, attachments);
  const pos = emit(ctx, { type: 'message.posted', board: ctx.board, row });
  return { status: 201, body: { ref: qualify(ctx, ctx.board, row.id), message: messageOf(row), cursor: cursorOf(pos) }, created: { objectId: row.id, cursor: pos } };
}

// The body of a post or a reply, checked at step 7.
function createArgs(body, channel) {
  const text = checkText(body.text);
  if (body.id !== undefined && body.id !== null && (typeof body.id !== 'string' || !MESSAGE_ID_RE.test(body.id))) usage('a proposed id matches ^msg_[0-9a-z]{8,64}$');
  const labels = checkCallerLabels(body.labels);
  const blocks = checkBlocks(body.blocks);
  const attachments = checkAttachments(body.attachments);
  if (!text && !blocks.length && !attachments.length) usage('a message needs text, a block or an attachment', 'send text');
  return { channel, text, id: body.id ?? null, labels, blocks, attachments };
}

// A create replays the object as it is stored now, with the cursor of its first event (R-IDEM-2).
export function replayMessage(ctx, record) {
  const row = messageRow(ctx.store, record.object_id);
  return { status: 200, body: { ref: qualify(ctx, row.board, row.id), message: messageOf(row), cursor: cursorOf(Number(record.cursor)), replayed: true } };
}

// R-ID-4: a path {id} may be plain, <board>:<id> or <server>:<board>:<id>. Returns the plain ID, or null when the
// reference names another board of this server.
export function parsePathId(ctx, raw, board) {
  const parts = raw.split(':');
  const id = parts.at(-1);
  if (parts.length > 3 || !MESSAGE_ID_RE.test(id)) usage(`invalid message id ${JSON.stringify(raw.slice(0, 80))}`, 'a message id matches ^msg_[0-9a-z]{8,64}$');
  if (parts.length === 3 && parts[0] !== ctx.state.serverName) fail('cross_server_reference', `${raw} names another server`, `references stay on server ${ctx.state.serverName}`);
  if (parts.length >= 2 && parts.at(-2) !== board) return null;
  return id;
}

// Step 9: the target message, on this board. A reference to another board of this server is not found here.
function needMessage(ctx, a) {
  const row = a.id ? visibleRow(ctx, a.id) : null;
  assertNotMoved(ctx, row, ctx.board);
  if (!row || row.board !== ctx.board) fail('message_not_found', `no message ${a.raw} on ${ctx.board}`, 'check the id');
  return row;
}

// R-MSG-11.
function notDeleted(row) {
  if (row.deleted) fail('message_deleted', `${row.id} is deleted`, 'a deleted message takes no writes');
  return row;
}

const isSourceCard = (ctx, row) => hasLabel(ctx.store, row.seq, 'waystone.source');
const notSourceActor = (row) => fail('message_not_owned', `${row.id} is a source card of ${row.by}`, 'only the card\'s source actor changes it');

// R-OWN-1: the author (the exact actor), the author's person acting directly, or a person with manage on the board. A
// source card: only its exact source actor (R-SOURCE-4).
function assertOwner(ctx, row) {
  if (row.by === ctx.actor) return;
  if (isSourceCard(ctx, row)) notSourceActor(row);
  if (ctx.agent === null && row.by.split('/')[0] === ctx.person) return;
  if (permissionsOf(ctx.store, ctx.board, ctx.person).manage) return;
  fail('message_not_owned', `${row.id} was written by ${row.by}`, 'only the author, the author\'s person or a person with manage on the board edits or deletes it');
}

// R-REV-2.
export function checkRevision(row, ifRevision) {
  if (ifRevision !== undefined && ifRevision !== Number(row.revision)) fail('revision_conflict', `${row.id} is at revision ${row.revision}, not ${ifRevision}`, 'read the message again and retry');
}

export function checkIfRevision(v) {
  if (v === undefined || v === null) return undefined;
  if (!Number.isInteger(v) || v < 1) usage('ifRevision must be an integer of at least 1');
  return v;
}

// A label key in a condition or an unset list. Conditions may name a reserved key (R-LABEL-5); unset may not (R-LABEL-2).
function checkKey(k, { reserved }) {
  if (typeof k !== 'string' || !LABEL_KEY_RE.test(k)) fail('invalid_label', `invalid label key ${JSON.stringify(String(k).slice(0, 80))}`, 'a key matches ^[a-z0-9][a-z0-9_.-]{0,63}$');
  if (!reserved && (k.startsWith('board.') || k.startsWith('waystone.'))) fail('reserved_label', `the label prefix of ${k} is reserved`, 'board. and waystone. keys are written only by the server');
  return k;
}

function keyList(v, what, opts) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) usage(`${what} must be a list of label keys`);
  return v.map((k) => checkKey(k, opts));
}

// The key=value filters of a read (R-LABEL-6).
export function labelFilters(q) {
  return q.getAll('label').map((l) => {
    const i = l.indexOf('=');
    if (i < 1 || !LABEL_KEY_RE.test(l.slice(0, i))) usage(`label takes key=value: ${JSON.stringify(l.slice(0, 80))}`);
    return [l.slice(0, i), l.slice(i + 1)];
  });
}

const target = (ctx, input) => ({ id: parsePathId(ctx, input.params.id, ctx.board), raw: input.params.id });
const writeResult = (ctx, row, pos) => ({ status: 200, body: { ref: qualify(ctx, ctx.board, row.id), message: messageOf(row), cursor: cursorOf(pos ?? ctx.store.head()) } });
const byPath = (op) => (ctx, a) => ({ kind: op, target: a.id ?? '' });

// One thread summary of the channel read (R-MSG-10), with the task of a task root.
// R-SHARE-15 (2): replies hidden from the reader count out of replyCount and lastReplyAt.
function summaryOf(ctx, row, now) {
  const visible = notHiddenSql('messages.id');
  const n = Number(ctx.store.get(`SELECT COUNT(*) AS n FROM messages WHERE re = ? AND ${visible}`, row.id, ctx.person, ctx.person).n);
  const last = n ? ctx.store.get(`SELECT created_at FROM messages WHERE re = ? AND ${visible} ORDER BY seq DESC LIMIT 1`, row.id, ctx.person, ctx.person) : null;
  const v = rootView(ctx, row, now);
  const out = { message: v.message, replyCount: n, lastReplyAt: last ? iso(Number(last.created_at)) : null };
  if (v.task) out.task = v.task;
  return out;
}

// How many roots the channel read takes from the store at a time while a text filter skips some.
const THREAD_WINDOW = 500;

export const routes = [
  {
    name: 'postMessage',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/messages$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: () => ({ kind: 'message', target: '', create: true }),
    args: (ctx, { body }) => createArgs(body, checkChannel(body.channel)),
    run: (ctx, a) => createMessage(ctx, a, { channel: a.channel }),
    replay: replayMessage,
  },
  {
    // R-MSG-10, R-BOUND-1, R-BOUND-3: the root with its task view, then the replies, then the links, in pages of at
    // most 4 MiB. A later page (after) carries no root.
    name: 'readThread',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)$/,
    board: 'board',
    perm: 'read',
    args(ctx, input) {
      const a = { id: parsePathId(ctx, input.params.id, ctx.board), raw: input.params.id };
      // Step 7: a token of a thread read of this root on this board.
      a.after = input.query?.has('after') ? pageStart(ctx.store, THREAD_KIND, [ctx.board, a.id ?? a.raw], input.query.get('after')) : null;
      return a;
    },
    run(ctx, a) {
      return ctx.store.read(() => {
        const cursor = cursorOf(ctx.store.head());
        const row = a.id ? visibleRow(ctx, a.id) : null;
        assertNotMoved(ctx, row, ctx.board);
        if (!row || row.board !== ctx.board) fail('message_not_found', `no message ${a.raw} on ${ctx.board}`, 'check the id');
        const ref = qualify(ctx, ctx.board, row.id);
        const replies = [];
        const links = [];
        let body;
        let budget;
        if (a.after === null) {
          const v = rootView(ctx, row, ctx.clock.now(), ctx.person, { reasons: true });
          body = { ref, message: v.message, replies };
          if (v.task) body.task = v.task;
          Object.assign(body, { links, cursor });
          budget = pageBudget(body, 1);
        } else {
          body = { ref, replies, links, cursor };
          budget = pageBudget(body);
        }
        // A position: 2 * seq after a reply (0 before the first), 2 * seq + 1 after a link (R-BOUND-3).
        let last = a.after ?? 0;
        let more = false;
        if (!row.re) {
          if (last % 2 === 0) {
            // R-SHARE-15 (2): a reply hidden from this reader is not among the replies. The rows come one at a time,
            // so a page that ends early builds one reply past its end.
            for (let from = last / 2; !more;) {
              const seqs = ctx.store.all(`SELECT seq FROM messages WHERE re = ? AND seq > ? AND ${notHiddenSql('messages.id')} ORDER BY seq LIMIT ?`, row.id, from, ctx.person, ctx.person, REPLY_CHUNK).map((r) => Number(r.seq));
              for (const seq of seqs) {
                const [reply] = messageRows(ctx.store, 'SELECT * FROM messages WHERE seq = ?', seq);
                const m = messageOf(reply);
                if (!budget.take([['replies', m]], nextTail(2 * seq))) { more = true; break; }
                replies.push(m);
                last = 2 * seq;
              }
              if (seqs.length < REPLY_CHUNK) break;
              from = seqs.at(-1);
            }
          }
          // Every person's links from the root, each with its by (R-LINK-8); a reply is never a source (R-LINK-1).
          const readable = new Map();
          const after = last % 2 === 1 ? (last - 1) / 2 : 0;
          for (const l of more ? [] : linksFrom(ctx.store, row.id)) {
            const seq = Number(l.seq);
            if (seq <= after) continue;
            const view = linkOf(ctx, l, ctx.person, { readable });
            if (!budget.take([['links', view]], nextTail(2 * seq + 1))) { more = true; break; }
            links.push(view);
            last = 2 * seq + 1;
          }
        }
        if (more) body.next = pageToken(ctx.store, THREAD_KIND, [ctx.board, row.id], last);
        return { status: 200, body };
      });
    },
  },
  {
    // R-MSG-6: one level deep, in the root's channel.
    name: 'replyMessage',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/replies$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    // R-IDEM-3: a reply shares the scope `message` with a post.
    idem: () => ({ kind: 'message', target: '', create: true }),
    args(ctx, input) {
      const c = createArgs(input.body, null);
      return { ...c, proposed: c.id, ...target(ctx, input) };
    },
    run(ctx, a) {
      const t = notDeleted(needMessage(ctx, a));
      return createMessage(ctx, { ...a, id: a.proposed }, { channel: t.channel, re: t.re ?? t.id, replyTo: t.re ? t.id : null });
    },
    replay: replayMessage,
  },
  {
    // R-MSG-7: only the text changes. R-REV-4: not found, deleted, not owned, then the revision.
    name: 'editMessage',
    method: 'PATCH',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: byPath('editMessage'),
    args(ctx, input) {
      const text = checkText(input.body.text);
      if (!text) usage('an edit needs text', 'send the new text');
      return { ...target(ctx, input), text, ifRevision: checkIfRevision(input.body.ifRevision) };
    },
    run(ctx, a) {
      const row = notDeleted(needMessage(ctx, a));
      assertOwner(ctx, row);
      checkRevision(row, a.ifRevision);
      ctx.store.run('UPDATE messages SET text = ?, text_fold = ?, revision = revision + 1 WHERE id = ?', a.text, simpleFold(a.text), row.id);
      const next = messageRow(ctx.store, row.id);
      return writeResult(ctx, next, emit(ctx, { type: 'message.edited', board: ctx.board, row: next }));
    },
  },
  {
    // R-MSG-8: a soft delete. ifRevision is a query parameter (R-REV-2).
    name: 'deleteMessage',
    method: 'DELETE',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)$/,
    board: 'board',
    perm: 'write',
    idempotent: true,
    write: true,
    idem: byPath('deleteMessage'),
    args(ctx, input) {
      let ifRevision;
      if (input.query.has('ifRevision')) {
        const raw = input.query.get('ifRevision');
        if (!POSITIVE_RE.test(raw)) usage('ifRevision must be an integer of at least 1');
        ifRevision = Number(raw);
      }
      return { ...target(ctx, input), ifRevision };
    },
    run(ctx, a) {
      const row = notDeleted(needMessage(ctx, a));
      assertOwner(ctx, row);
      checkRevision(row, a.ifRevision);
      setLabels(ctx.store, row.seq, { 'waystone.deleted': 'true', 'waystone.inbox': 'done' });
      ctx.store.run("UPDATE messages SET text = '', text_fold = '', blocks = '[]', attachments = '[]', revision = revision + 1, deleted = 1, inbox_for = NULL WHERE id = ?", row.id);
      // The message no longer attaches its files, so it no longer lets its board's readers read them (R-FILE-5).
      dropFileRefs(ctx, row.id);
      let next = messageRow(ctx.store, row.id);
      const pos = emit(ctx, { type: 'message.deleted', board: ctx.board, row: next });
      // R-MSG-8: deleting a task root cancels the task, unless it is completed or already canceled.
      const t = row.re ? null : taskRow(ctx.store, row.id);
      if (t && t.state !== 'completed' && t.state !== 'canceled') {
        cancelTask(ctx, t, 'the task message was deleted');
        next = messageRow(ctx.store, row.id);
        return writeResult(ctx, next);
      }
      return writeResult(ctx, next, pos);
    },
  },
  {
    // R-MSG-9, R-OWN-3: write is enough; the revision stays.
    name: 'reactMessage',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/reactions$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: byPath('reactMessage'),
    args(ctx, input) {
      const { emoji, remove } = input.body;
      if (typeof emoji !== 'string' || emoji === '' || Buffer.byteLength(emoji, 'utf8') > 64 || EMOJI_SPACE.test(emoji)) usage('an emoji is 1 to 64 bytes of UTF-8 with no whitespace');
      if (remove !== undefined && typeof remove !== 'boolean') usage('remove must be true or false');
      return { ...target(ctx, input), emoji, remove: remove === true };
    },
    run(ctx, a) {
      const row = notDeleted(needMessage(ctx, a));
      const reactions = JSON.parse(row.reactions);
      const list = Object.hasOwn(reactions, a.emoji) ? reactions[a.emoji] : [];
      const has = list.includes(ctx.actor);
      if (a.remove ? !has : has) return writeResult(ctx, row);
      const next = a.remove ? list.filter((x) => x !== ctx.actor) : [...list, ctx.actor];
      if (next.length) Object.defineProperty(reactions, a.emoji, { value: next, enumerable: true, writable: true, configurable: true });
      else delete reactions[a.emoji];
      ctx.store.run('UPDATE messages SET reactions = ? WHERE id = ?', JSON.stringify(reactions), row.id);
      const updated = messageRow(ctx.store, row.id);
      return writeResult(ctx, updated, emit(ctx, { type: 'reactions.changed', board: ctx.board, row: updated, payload: { emoji: a.emoji, actor: ctx.actor, removed: a.remove } }));
    },
  },
  {
    // R-LABEL-3 to R-LABEL-5, R-PREC-4, R-OWN-3. The source card guard comes last, with B3's source cards.
    name: 'labelMessage',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/labels$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: byPath('labelMessage'),
    args(ctx, input) {
      const b = input.body;
      const set = checkCallerLabels(b.set);
      const unset = keyList(b.unset, 'unset', { reserved: false });
      const conds = b.if === undefined || b.if === null ? {} : b.if;
      if (typeof conds !== 'object' || Array.isArray(conds)) usage('if must be an object of key to value');
      for (const [k, v] of Object.entries(conds)) {
        checkKey(k, { reserved: true });
        if (typeof v !== 'string' || Buffer.byteLength(v, 'utf8') > 256 || CONTROL.test(v)) fail('invalid_label', `invalid value in the condition on ${k}`, 'a value is at most 256 bytes of UTF-8 with no control characters');
      }
      const ifUnset = keyList(b.ifUnset, 'ifUnset', { reserved: true });
      for (const k of unset) if (Object.hasOwn(set, k)) usage(`${k} is both set and unset`, 'set or unset a key, not both');
      return { ...target(ctx, input), set, unset, conds, ifUnset };
    },
    run(ctx, a) {
      const row = notDeleted(needMessage(ctx, a));
      const labels = row.labels;
      for (const [k, v] of Object.entries(a.conds)) {
        if (!Object.hasOwn(labels, k) || labels[k] !== v) fail('label_conflict', `${k} is ${Object.hasOwn(labels, k) ? JSON.stringify(labels[k]) : 'not set'}, not ${JSON.stringify(v)}`, 'read the message and retry');
      }
      for (const k of a.ifUnset) if (Object.hasOwn(labels, k)) fail('label_conflict', `${k} is already set`, 'read the message and retry');
      const set = {};
      const unset = [];
      for (const [k, v] of Object.entries(a.set)) {
        if (Object.hasOwn(labels, k) && labels[k] === v) continue;
        defineLabel(set, k, v);
      }
      for (const k of a.unset) if (Object.hasOwn(labels, k)) unset.push(k);
      // R-SOURCE-4, R-PREC-4: last, a caller label on a source card changes only through its exact source actor.
      if ((Object.keys(a.set).length || a.unset.length) && Object.hasOwn(labels, 'waystone.source') && row.by !== ctx.actor) notSourceActor(row);
      if (!Object.keys(set).length && !unset.length) return writeResult(ctx, row);
      const after = { ...labels, ...set };
      for (const k of unset) delete after[k];
      checkLabelCap(after, labels);
      setLabels(ctx.store, row.seq, set);
      for (const k of unset) unsetLabel(ctx.store, row.seq, k);
      const next = messageRow(ctx.store, row.id);
      return writeResult(ctx, next, emit(ctx, { type: 'labels.changed', board: ctx.board, row: next, payload: { set, unset } }));
    },
  },
  {
    // R-MSG-10, R-TIME-5, R-EVT-10: roots newest first by insertion order; the head is read before the rows, in one
    // snapshot.
    name: 'readChannel',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/threads$/,
    board: 'board',
    perm: 'read',
    args(ctx, { query: q }) {
      const channel = q.get('channel');
      if (channel === null || channel === '') usage('threads needs a channel', 'send channel=<channel>, or channel=<channel>/ for its subtree');
      if (!CHANNEL_FILTER_RE.test(channel)) fail('invalid_channel', `invalid channel filter ${JSON.stringify(channel.slice(0, 80))}`, 'a channel, or a channel with a trailing / for its subtree');
      const by = q.get('by');
      if (by !== null && !/^[a-z][a-z0-9._-]{0,63}(\/[a-z][a-z0-9:._-]{0,63})?$/.test(by)) usage(`invalid actor ${JSON.stringify(by.slice(0, 80))}`);
      let limit = 20;
      if (q.has('limit')) {
        if (!POSITIVE_RE.test(q.get('limit'))) usage('limit must be an integer of at least 1');
        limit = Math.min(Number(q.get('limit')), ctx.state.limits.maxPageSize);
      }
      const before = q.has('before') ? { id: parsePathId(ctx, q.get('before'), ctx.board), raw: q.get('before') } : null;
      const text = q.get('text');
      return { channel, by, labels: labelFilters(q), text: text ? simpleFold(text) : null, limit, before };
    },
    run(ctx, a) {
      return ctx.store.read(() => {
        const cursor = cursorOf(ctx.store.head());
        const now = ctx.clock.now();
        const where = ['board = ?', 're IS NULL'];
        const params = [ctx.board];
        if (a.channel.endsWith('/')) {
          where.push('(channel = ? OR substr(channel, 1, ?) = ?)');
          params.push(a.channel.slice(0, -1), a.channel.length, a.channel);
        } else {
          where.push('channel = ?');
          params.push(a.channel);
        }
        // R-AUTH-7: a person matches that person and every actor of that person; an actor matches only itself.
        if (a.by && a.by.includes('/')) { where.push('by = ?'); params.push(a.by); }
        else if (a.by) { where.push('(by = ? OR substr(by, 1, ?) = ?)'); params.push(a.by, a.by.length + 1, `${a.by}/`); }
        // R-LABEL-6 on a root: the root's own labels, one index probe each.
        for (const [k, v] of a.labels) { where.push(labelSql('messages.seq')); params.push(k, v); }
        let below = Number.MAX_SAFE_INTEGER;
        if (a.before) below = Number(needMessage(ctx, a.before).seq);
        // The roots' text only, for the text filter; each kept root is read whole, one at a time (R-BOUND-1).
        const sql = `SELECT seq, text FROM messages WHERE ${where.join(' AND ')} AND seq < ? ORDER BY seq DESC LIMIT ?`;
        const threads = [];
        // R-BOUND-6: a page that ends early at 4 MiB says more: true (`,"more":true`, 12 bytes); before continues it.
        const budget = pageBudget({ threads, cursor });
        let more = false;
        for (;;) {
          const rows = ctx.store.all(sql, ...params, below, a.text === null ? a.limit : THREAD_WINDOW);
          for (const r of rows) {
            if (a.text !== null && !simpleFold(r.text).includes(a.text)) continue;
            const [row] = messageRows(ctx.store, 'SELECT * FROM messages WHERE seq = ?', Number(r.seq));
            const summary = summaryOf(ctx, row, now);
            if (!budget.take([['threads', summary]], 12)) { more = true; break; }
            threads.push(summary);
            if (threads.length >= a.limit) break;
          }
          if (more || threads.length >= a.limit || rows.length < (a.text === null ? a.limit : THREAD_WINDOW)) break;
          below = Number(rows.at(-1).seq);
        }
        const body = { threads, cursor };
        if (more) body.more = true;
        return { status: 200, body };
      });
    },
  },
  {
    // R-MSG-12.
    name: 'listChannels',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/channels$/,
    board: 'board',
    perm: 'read',
    run(ctx) {
      const rows = ctx.store.all('SELECT channel, COUNT(*) AS n FROM messages WHERE board = ? GROUP BY channel ORDER BY channel', ctx.board);
      // R-SHARE-15 (2): the replies hidden from this reader count out, from the board's hidden_replies rows only.
      const hidden = new Map(ctx.store.all(
        'SELECT m.channel AS channel, COUNT(*) AS n FROM hidden_replies h JOIN messages m ON m.id = h.id WHERE h.board = ? AND h.author_person <> ? AND h.owner_person <> ? GROUP BY m.channel',
        ctx.board, ctx.person, ctx.person,
      ).map((r) => [r.channel, Number(r.n)]));
      const channels = rows.map((r) => ({ channel: r.channel, count: Number(r.n) - (hidden.get(r.channel) ?? 0) }));
      return { status: 200, body: { channels } };
    },
  },
];
