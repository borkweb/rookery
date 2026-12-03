// messages.mjs — POST /boards/{board}/messages and GET /boards/{board}/messages/{id}.
// B1 serves the post and the thread read. The other message endpoints, schemas and files come with B2; until then a
// block names a schema the board does not have and an attachment names a file the server does not hold, and each gets
// the contract's own refusal, never a wrong 2xx.
import { fail, usage } from '../errors.mjs';
import { cursorOf, emit, idTaken, MESSAGE_ID_RE, messageOf, messageRow, newMessageId, qualify, SEGMENT_RE } from '../model.mjs';

export const LABEL_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const SCHEMA_REF_RE = /^[a-z][a-z0-9._-]{0,63}@[0-9]{1,6}$/;
export const FILE_ID_RE = /^file_[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
export const MAX_TEXT = 10000;
export const MAX_ATTACHMENTS = 10;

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
    if (k.startsWith('board.') || k.startsWith('rookery.')) fail('reserved_label', `the label prefix of ${k} is reserved`, 'board. and rookery. keys are written only by the server');
    if (typeof v !== 'string' || Buffer.byteLength(v, 'utf8') > 256 || CONTROL.test(v)) fail('invalid_label', `invalid value for label ${k}`, 'a value is at most 256 bytes of UTF-8 with no control characters');
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

// The shape of each block (R-SCHEMA-3: a rookery-* schema is reserved). Whether the schema exists is checked later.
export function checkBlocks(blocks) {
  if (blocks === undefined || blocks === null) return [];
  if (!Array.isArray(blocks)) usage('blocks must be a list', 'send blocks as [{"schema": "name@1", "data": {...}}]');
  return blocks.map((b, i) => {
    if (!isObject(b) || typeof b.schema !== 'string' || !SCHEMA_REF_RE.test(b.schema) || !('data' in b)) usage(`block ${i} needs schema (name@version) and data`, 'send {"schema": "name@1", "data": {...}}');
    if (b.schema.startsWith('rookery-')) fail('reserved_schema', `${b.schema} is a reserved schema`, 'rookery-* blocks are written only by the card paths and complete');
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

// R-SCHEMA-5: the blocks' schemas and data. The board has no user schema until B2 adds schema create, so every block
// names a schema the board does not have.
export function resolveBlocks(ctx, board, blocks) {
  for (const b of blocks) fail('schema_not_found', `board ${board} has no schema ${b.schema}`, 'create the schema first');
  return [];
}

// R-FILE-4: the attachments name readable uploaded files. The server holds no file until B2 adds PUT /files.
export function resolveAttachments(ctx, atts) {
  for (const a of atts) fail('proof_missing_file', `no readable file ${a.id}`, 'upload the file first with PUT /files/{sha256}');
  return [];
}

export function insertMessage(ctx, m) {
  let id = m.id;
  if (!id) do id = newMessageId(ctx.now); while (idTaken(ctx.store, id));
  ctx.store.run(
    'INSERT INTO messages (id, board, channel, text, re, reply_to, by, labels, attachments, blocks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, ctx.board, m.channel, m.text, m.re ?? null, m.replyTo ?? null, ctx.actor, JSON.stringify(m.labels ?? {}), JSON.stringify(m.attachments ?? []), JSON.stringify(m.blocks ?? []), ctx.now,
  );
  return messageRow(ctx.store, id);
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
    args(ctx, { body }) {
      const channel = checkChannel(body.channel);
      const text = checkText(body.text);
      if (body.id !== undefined && body.id !== null && (typeof body.id !== 'string' || !MESSAGE_ID_RE.test(body.id))) usage('a proposed id matches ^msg_[0-9a-z]{8,64}$');
      const labels = checkCallerLabels(body.labels);
      const blocks = checkBlocks(body.blocks);
      const attachments = checkAttachments(body.attachments);
      if (!text && !blocks.length && !attachments.length) usage('a message needs text, a block or an attachment', 'send text');
      return { channel, text, id: body.id ?? null, labels, blocks, attachments };
    },
    run(ctx, a) {
      // The post order of errors.md: schema_not_found, invalid_block, proof_missing_file, ..., message_exists.
      const blocks = resolveBlocks(ctx, ctx.board, a.blocks);
      const attachments = resolveAttachments(ctx, a.attachments);
      if (a.id && idTaken(ctx.store, a.id)) fail('message_exists', `${a.id} is already in use`, 'propose another id, or leave it out');
      const row = insertMessage(ctx, { id: a.id, channel: a.channel, text: a.text, labels: a.labels, blocks, attachments });
      const pos = emit(ctx, { type: 'message.posted', board: ctx.board, row });
      return { status: 201, body: { ref: qualify(ctx, ctx.board, row.id), message: messageOf(row), cursor: cursorOf(pos) }, created: { objectId: row.id, cursor: pos } };
    },
    replay: replayMessage,
  },
  {
    name: 'readThread',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)$/,
    board: 'board',
    perm: 'read',
    args: (ctx, input) => ({ id: parsePathId(ctx, input.params.id, ctx.board), raw: input.params.id }),
    run(ctx, a) {
      return ctx.store.read(() => {
        const cursor = cursorOf(ctx.store.head());
        const row = a.id ? messageRow(ctx.store, a.id) : null;
        if (!row || row.board !== ctx.board) fail('message_not_found', `no message ${a.raw} on ${ctx.board}`, 'check the id');
        const replies = row.re ? [] : ctx.store.all('SELECT * FROM messages WHERE re = ? ORDER BY seq', row.id).map(messageOf);
        return { status: 200, body: { ref: qualify(ctx, ctx.board, row.id), message: messageOf(row), replies, links: [], cursor } };
      });
    },
  },
];
