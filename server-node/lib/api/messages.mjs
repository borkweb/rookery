// messages.mjs — POST /boards/{board}/messages and GET /boards/{board}/messages/{id}. Blocks name the board's schemas
// (R-SCHEMA-5); attachments name files the person may read (R-FILE-4). The other message endpoints come next in B2.
import { fail, usage } from '../errors.mjs';
import { cursorOf, emit, idTaken, MESSAGE_ID_RE, messageOf, messageRow, newMessageId, qualify, SEGMENT_RE } from '../model.mjs';
import { depthOf, MAX_DEPTH, validate } from '../schemas.mjs';
import { addFileRefs, resolveAttachments } from './files.mjs';
import { findSchema } from './schemas.mjs';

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
    const errs = validate(s.definition, b.data);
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
  let id = m.id;
  if (!id) do id = newMessageId(ctx.now); while (idTaken(ctx.store, id));
  ctx.store.run(
    'INSERT INTO messages (id, board, channel, text, re, reply_to, by, labels, attachments, blocks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, ctx.board, m.channel, m.text, m.re ?? null, m.replyTo ?? null, ctx.actor, JSON.stringify(m.labels ?? {}), JSON.stringify(m.attachments ?? []), JSON.stringify(m.blocks ?? []), ctx.now,
  );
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
