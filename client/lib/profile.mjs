// profile.mjs — the local profile of the server contract (spec/profiles/local.md): the operations that `waystone ui` serves
// to the web UI, on the store's own functions. The person is always `user`; a local profile p other than `user` is the actor
// `user/p` (R-UI-C4); every qualified ID is `local:<board>:<id>` (R-UI-C5). The access checks (Host, token, Origin and the
// version handshake) are in ui.mjs and run before anything here.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { readOnly } from './actor.mjs';
import { simpleFold } from './casefold.mjs';
import { fail, usage } from './errors.mjs';
import { EventLog } from './eventlog.mjs';
import { stored } from './files.mjs';
import { buildGraph } from './graph.mjs';
import { inboxOf, resolveItem } from './inbox.mjs';
import { createMessage, labelMessage, listChannels, reactMessage, readChannel, readThread } from './messages.mjs';
import { nextLapse } from './events.mjs';
import { iso, makeCtx, messageOf, messageRow, sweepExpired, taskRow, taskView } from './model.mjs';
import { callerItem } from './proof.mjs';
import { createReplays, MAX_REPLAYS, REPLAY_MS } from './replays.mjs';
import { buildReports } from './reports.mjs';
import { BUILTIN, checkBlockData } from './schemas.mjs';
import { hiddenFor, stateAt } from './shared.mjs';
import { openStore, waystoneHome } from './store.mjs';
import { cancelTask, completeTask, listTasks, releaseTask } from './tasks.mjs';
import { BOARD_RE, checkChannel, checkIdemKey, checkLabelKey, checkLabels, checkLabelValue, checkProfile, checkText, jparse, MAX_ATTACHMENTS, PROFILE_RE } from './util.mjs';
import { versions } from './version.mjs';

export const SERVER_NAME = 'local';
export const CONTRACT = '0.4.0';
// R-VER-14: the minimum stays 0.3.0, so an open web UI page at 0.3.0 keeps working (0.4.0 only adds).
export const RANGE = { minimum: '0.3.0', current: CONTRACT };
export const MAX_PAGE = 500;
// The most references that one GET /refs takes, as a server's (ruling R20).
const MAX_REFS = 100;
export const MAX_WAIT_MS = 30_000;
const POLL_MS = 250;
const STATES = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'];
// Event types of the contract (event.schema.json). The local-only `watcher.failed` never leaves the client (R-EVT-11).
const EVENT_TYPES = new Set(['message.posted', 'message.edited', 'message.deleted', 'message.moved', 'labels.changed', 'reactions.changed', 'schema.created', 'task.created', 'task.ready', 'task.claimed', 'task.renewed', 'task.released', 'task.expired', 'task.broken', 'task.completed', 'task.failed', 'task.blocked', 'task.unblocked', 'task.reopened', 'task.canceled', 'task.assigned', 'task.needs', 'task.joined', 'task.left', 'task.result', 'task.stopped', 'link.added', 'link.removed']);
const ACTOR_RE = /^[a-z][a-z0-9._-]{0,63}(\/[a-z][a-z0-9:._-]{0,63})?$/;
const MSG_RE = /^msg_[0-9a-z]{8,64}$/;
const REF_RE = /^(?:(?:([a-z0-9][a-z0-9._-]{0,63}):)?([a-z0-9][a-z0-9._-]{0,63}):)?(msg_[0-9a-z]{8,64})$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const FILE_ID_RE = /^file_[0-9a-f]{64}$/;
const LINK_ID_RE = /^lnk_[0-9a-z]{8,64}$/;
const FILE_KINDS = ['diff', 'screenshot', 'log', 'report'];
const PROOF = BUILTIN['waystone-proof@1'];

// A response with a status other than 200.
export const withStatus = (httpStatus, body) => ({ httpStatus, body });

// ---- request bodies (the shapes of requests.schema.json; unknown keys are ignored) -----------------------------------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const optObj = (v, name) => (v === undefined ? undefined : isObj(v) ? v : usage(`${name} is an object`));
const optArr = (v, name) => (v === undefined ? undefined : Array.isArray(v) ? v : usage(`${name} is a list`));
const optBool = (v, name) => (v === undefined ? undefined : typeof v === 'boolean' ? v : usage(`${name} is true or false`));
const optStr = (v, name) => (v === undefined ? undefined : typeof v === 'string' ? v : usage(`${name} is text`));
// A holder's credentials: optional, since the actor's own held-claim record (local_claims) stands in for them.
function credsOf(b) {
  const o = {};
  if (b.epoch !== undefined) { if (!Number.isInteger(b.epoch) || b.epoch < 0) usage('epoch is a whole number'); o.epoch = b.epoch; }
  if (b.token !== undefined) { if (typeof b.token !== 'string' || b.token.length > 128) usage('token is text of at most 128 characters'); o.token = b.token; }
  return o;
}
const strList = (v, name) => (optArr(v, name) ?? []).map((x) => (typeof x === 'string' ? x : usage(`${name} holds text only`)));
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// ---- the mapping between the local store and the contract (R-UI-C4, R-UI-C5) ---------------------------------------

export const actorOf = (profile) => (profile === null || profile === undefined ? profile : profile === 'user' ? 'user' : `user/${profile}`);
export const qid = (board, id) => `${SERVER_NAME}:${board}:${id}`;

export function mapMessage(m) {
  return { ...m, by: actorOf(m.by), reactions: Object.fromEntries(Object.entries(m.reactions ?? {}).map(([k, v]) => [k, v.map(actorOf)])) };
}

// A shared task's participants and results name their actors too (ruling R23).
export function mapTask(board, t) {
  const out = {
    ...t, owner: actorOf(t.owner), for: t.for === null ? null : actorOf(t.for), needs: t.needs.map((n) => qid(board, n)),
    claim: t.claim ? { ...t.claim, by: actorOf(t.claim.by) } : null,
  };
  if (Array.isArray(t.participants)) out.participants = t.participants.map((p) => ({ ...p, by: actorOf(p.by) }));
  if (Array.isArray(t.results)) out.results = t.results.map((x) => ({ ...x, by: actorOf(x.by) }));
  return out;
}

function mapPayload(board, type, p) {
  const out = { ...p };
  if ('by' in out && typeof out.by === 'string') out.by = actorOf(out.by);
  if (type === 'reactions.changed' && typeof out.actor === 'string') out.actor = actorOf(out.actor);
  if (type === 'task.assigned') out.for = out.for === null || out.for === undefined ? null : actorOf(out.for);
  if (Array.isArray(out.needs)) out.needs = out.needs.map((n) => qid(board, n));
  return out;
}

// An actor filter (`by`, `for`): a person matches every actor of that person, an actor exactly that actor (R-AUTH-7). Every
// local actor is `user`'s, so `user` matches them all and another person matches none. Returns null (no filter) or
// { person, agent }, agent null for a person.
function actorFilter(value, name) {
  if (value === null || value === undefined) return null;
  if (!ACTOR_RE.test(value)) fail('invalid_profile', `${name} ${JSON.stringify(value.slice(0, 80))} is not a person or an actor`, 'a person such as user, or an actor such as user/claude:1a2b3c4d');
  const [person, agent = null] = value.split('/');
  if (agent === 'user') fail('invalid_profile', `${name}: user is a person, not an agent name`, 'use user for the person acting directly');
  return { person, agent };
}
const actorMatches = (f, profile) => profile !== null && profile !== undefined && f.person === 'user' && (f.agent === null || profile === f.agent);

// ---- request arguments --------------------------------------------------------------------------------------------

function intParam(q, name, { def, max }) {
  const v = q.get(name);
  if (v === null) return def;
  if (!/^[0-9]{1,9}$/.test(v) || Number(v) < 1) usage(`${name} must be a positive integer`);
  return Math.min(Number(v), max);
}

function labelFilter(q) {
  const out = {};
  for (const s of q.getAll('label')) {
    const i = s.indexOf('=');
    if (i < 1) usage(`label ${JSON.stringify(s.slice(0, 40))} is not key=value`);
    out[checkLabelKey(s.slice(0, i), { internal: true })] = s.slice(i + 1);
  }
  return out;
}

const channelFilter = (v) => {
  if (v === null || v === undefined) return undefined;
  checkChannel(v.endsWith('/') ? v.slice(0, -1) : v);
  return v;
};

// The actor of a request: no Waystone-Agent (or `user`) is the person; anything else is an agent with the local profile
// grammar, or source:<name> with the source grammar (R-AUTH-3). Returns the local profile name.
export function agentOf(headers) {
  const h = headers['waystone-agent'];
  if (h === undefined || h === '' || h === 'user') return { profile: 'user', agent: null };
  if (typeof h !== 'string' || !PROFILE_RE.test(h)) checkProfile(String(h));
  // A source identity comes only from --source on the CLI, never from --as or a profile (R-SOURCE-3), and the UI has no
  // power the CLI lacks (R-UI-C4, DEFAULT D-93).
  if (h.startsWith('source:')) fail('invalid_profile', `${JSON.stringify(h.slice(0, 60))} is the identity of a source`, 'a source writes with waystone --source <name>; waystone ui acts as user or user/<profile>');
  return { profile: h, agent: h };
}

// A message reference in a path or a list (R-ID-4, R-ID-5). `board` is the board a plain ID means, or null to find it.
function parseRef(raw, board) {
  const m = REF_RE.exec(String(raw));
  if (!m) usage(`${JSON.stringify(String(raw).slice(0, 80))} is not a message reference`, 'a reference is msg_..., <board>:msg_... or local:<board>:msg_...');
  if (m[1] !== undefined && m[1] !== SERVER_NAME) fail('cross_server_reference', `${raw} names the server ${m[1]}; this is ${SERVER_NAME}`, 'links, needs and references stay on one server');
  return { board: m[2] ?? board, id: m[3] };
}

// ---- the profile ------------------------------------------------------------------------------------------------------

// `links` lists the links of the server as [{ link, sourceStatus }], link in contract form (link.schema.json). The local store
// keeps no links, so it is empty; a test passes its own to check the backlinks view (R-VIEW-3). sourceStatus is the status
// a stub shows for a source on a board that is not one of this home's boards.
export function createProfile({ env, links = () => [], replayMs = REPLAY_MS, maxReplays = MAX_REPLAYS }) {
  const home = waystoneHome(env);
  const stores = new Map();
  const waits = new Set();
  const replays = createReplays({ replayMs, maxReplays }); // the writes other than a reply (R-IDEM-4 to R-IDEM-6)
  const pageKey = randomBytes(32); // signs page tokens, so a token this start did not issue is refused (R-SEARCH-2)

  // A page token: where the last page ended, bound to its query by an HMAC. Only this start of waystone ui can make one.
  const mac = (kind, query, last) => createHmac('sha256', pageKey).update(`${kind}\0${query}\0${last}`).digest('base64url').slice(0, 32);
  const pageToken = (kind, query, last) => `${Buffer.from(last).toString('base64url')}.${mac(kind, query, last)}`;
  function readPage(kind, query, token) {
    if (token === null) return null;
    const m = /^([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{32})$/.exec(token);
    const last = m ? Buffer.from(m[1], 'base64url').toString('utf8') : null;
    if (!m || !timingSafeEqual(Buffer.from(m[2]), Buffer.from(mac(kind, query, last)))) usage('this page token was not issued for this query', 'start again without page');
    return last;
  }
  let closed = false;

  const boardNames = () => {
    let names = [];
    try { names = readdirSync(home).filter((f) => f.endsWith('.db')).map((f) => f.slice(0, -3)).filter((n) => BOARD_RE.test(n)); } catch { /* no home yet */ }
    return names.sort();
  };
  const hasBoard = (name) => typeof name === 'string' && BOARD_RE.test(name) && boardNames().includes(name);
  const storeOf = (name) => {
    const s = stores.get(name);
    if (!s) fail('board_not_found', `no board named ${name}`, 'create it from the CLI with --ensure');
    return s;
  };
  const log = new EventLog({ boards: () => boardNames().filter((n) => stores.has(n)), storeOf });

  // Open every board file, now and whenever a new one appears (the CLI creates boards with --ensure).
  async function openBoards() {
    for (const name of boardNames()) {
      if (stores.has(name)) continue;
      const s = await openStore({ env, board: name, create: false });
      if (s) stores.set(name, s);
    }
  }
  async function needBoard(name) {
    if (!hasBoard(name)) fail('board_not_found', `no board named ${JSON.stringify(String(name).slice(0, 64))}`, 'create it from the CLI with --ensure');
    await openBoards();
    return storeOf(name);
  }
  // The actor is never "explicit": only the person acting directly resolves (R-INBOX-8), so an agent gets as_required.
  // The position of each message's message.posted event in the server-wide order: the insertion order of R-SEARCH-2.
  function postedPositions(board) {
    const at = log.at.get(board) ?? new Map();
    const out = new Map();
    for (const e of storeOf(board).all("SELECT message_id, MIN(cursor) AS c FROM events WHERE type = 'message.posted' GROUP BY message_id")) out.set(e.message_id, at.get(Number(e.c)) ?? 0);
    return out;
  }

  const ctxOf = (store, profile = 'user') => makeCtx({ store, env, actor: profile, step: 'Waystone-Agent header', explicit: false, surface: 'ui' });

  // R-SHARE-15 (7), ruling R18: a stored file that only replies hidden from `reader` use is hidden from it. A file with
  // no use at all (uploaded, not yet attached) is not, and the uses on every board count, as the file store is shared.
  function fileHiddenSync(sha, reader) {
    if (reader === 'user') return false;
    const like = `%${sha}%`;
    let used = false;
    for (const store of stores.values()) {
      for (const row of store.all('SELECT id, re FROM messages WHERE attachments LIKE ? OR blocks LIKE ?', like, like)) {
        if (!row.re || !hiddenFor(store, row.id, reader)) return false;
        used = true;
      }
    }
    return used;
  }

  // A stored file named by a request (R-FILE-4). Every stored file is the person's own; an unknown one is proof_missing_file,
  // and so is one that only replies hidden from the acting profile use (ruling R18).
  function fileAttachment(id, name, type, reader = 'user') {
    const path = typeof id === 'string' && FILE_ID_RE.test(id) ? stored(home, id) : null;
    let st = null;
    try { st = path ? statSync(path) : null; } catch { /* not held */ }
    if (!st?.isFile() || fileHiddenSync(id.slice(5), reader)) fail('proof_missing_file', `no stored file ${JSON.stringify(String(id).slice(0, 80))}`, 'attach a file that waystone already holds');
    return { id, name: name ?? 'file', type: type ?? 'application/octet-stream', size: st.size, sha256: id.slice(5) };
  }

  // Attachments: their shape is an argument, the files are looked up later (operation step).
  function attachmentShapes(list) {
    const out = (optArr(list, 'attachments') ?? []).map((a) => {
      if (!isObj(a)) usage('an attachment is an object');
      if (typeof a.id !== 'string' || !FILE_ID_RE.test(a.id)) usage('an attachment id is file_ and the SHA-256 of the file');
      for (const k of ['name', 'type']) if (a[k] !== undefined && (typeof a[k] !== 'string' || !a[k] || a[k].length > 255)) usage(`an attachment ${k} is 1 to 255 characters`);
      return a;
    });
    if (out.length > MAX_ATTACHMENTS) usage(`at most ${MAX_ATTACHMENTS} attachments`);
    return out;
  }
  const attachmentsOf = (shapes, reader) => shapes.map((a) => fileAttachment(a.id, a.name, a.type, reader));

  // Proof items over the web UI: a file item names a stored file (fileId) instead of a path, and a command item may name its
  // output (outputFileId). The shape is checked first; the files are looked up after the claim check (R-PREC-2).
  function proofShapes(list) {
    return list.map((raw) => {
      if (!isObj(raw)) fail('invalid_block', 'a proof item is an object');
      if (raw.kind === 'file') {
        if (typeof raw.fileId !== 'string' || !FILE_ID_RE.test(raw.fileId)) fail('invalid_block', 'a file proof item needs fileId');
        if (raw.fileKind !== undefined && !FILE_KINDS.includes(raw.fileKind)) fail('invalid_block', `fileKind is one of ${FILE_KINDS.join(', ')}`);
        return { raw };
      }
      const { outputFileId, fileId, fileKind, ...rest } = raw;
      if (outputFileId !== undefined && (typeof outputFileId !== 'string' || !FILE_ID_RE.test(outputFileId))) fail('invalid_block', 'outputFileId is file_ and a SHA-256');
      const { item } = callerItem(home, rest, 'ui');
      checkBlockData(PROOF, item); // an argument, so before the idempotency lookup; a file item is checked with its file
      return { raw, item };
    });
  }
  // The distinct files a completion names, in its attachments, its file items and its outputFileIds. A message holds each
  // file once and at most MAX_ATTACHMENTS in all (R-PROOF-9), as prepareProof keeps them for the CLI and MCP.
  function completionFiles(shapes, proof) {
    const ids = new Set([...shapes.map((a) => a.id), ...proof.map(({ raw }) => (raw.kind === 'file' ? raw.fileId : raw.outputFileId)).filter(Boolean)]);
    if (ids.size > MAX_ATTACHMENTS) usage(`${ids.size} files`, `at most ${MAX_ATTACHMENTS} attachments for each message, counting each file once`);
  }

  // The proof items and the message's attachments: the request's own attachments first, then each proof file not yet held.
  function proofItems(shapes, attachmentShapesList, reader) {
    const attachments = [];
    const add = (id, name, type) => {
      const held = attachments.find((a) => a.id === id);
      if (held) return held;
      const a = fileAttachment(id, name, type, reader);
      attachments.push(a);
      return a;
    };
    for (const a of attachmentShapesList) add(a.id, a.name, a.type);
    const items = [];
    for (const { raw, item } of shapes) {
      if (item) {
        if (raw.outputFileId) item.outputFile = add(raw.outputFileId, 'command-output.txt', 'text/plain');
        items.push(item);
        continue;
      }
      const file = add(raw.fileId);
      const summary = typeof raw.summary === 'string' && raw.summary ? raw.summary.slice(0, 500) : `${raw.fileKind ?? 'file'}: ${file.id.slice(0, 17)}`;
      items.push({ kind: 'file', summary, file, verified: false });
    }
    for (const i of items) if (i.kind === 'file' || i.outputFile) checkBlockData(PROOF, i);
    return { items, attachments };
  }

  // A write's result in contract form: the board cursor of its last event becomes a server-wide cursor.
  function writeResult(board, ctx, out, { ref, extra = {} } = {}) {
    const position = out.cursor ? log.positionOf(board, out.cursor) : 0;
    const body = { ref: qid(board, ref ?? out.message.id), message: mapMessage(out.message), cursor: position ? log.token(position) : log.head(), ...extra };
    if (out.task) body.task = mapTask(board, out.task);
    if (out.replayed) body.replayed = true;
    return body;
  }

  // The message ID in a write's path: the plain, board or qualified form, on this board.
  function targetId(board, raw) {
    const ref = parseRef(raw, board);
    if (ref.board !== board) fail('message_not_found', `${raw} is not on ${board}`, 'write to the board that holds the message');
    return ref.id;
  }

  // A list of boards in a query (`boards=a,b`): one the person cannot read, or that does not exist, is 403 forbidden, so the
  // answer does not show which boards exist (R-SEARCH-2, R-EVT-6).
  async function boardList(value) {
    await openBoards();
    if (value === null || value === undefined) return boardNames().filter((n) => stores.has(n));
    const list = [...new Set(value.split(','))];
    for (const b of list) if (!hasBoard(b) || !stores.has(b)) fail('forbidden', `you cannot read the board ${JSON.stringify(b.slice(0, 64))}`, 'GET /boards lists the boards you can read');
    return list;
  }

  // The person's permissions on a board (R-PERM-2). In read-only mode (R-LOCAL-C1) every write is refused, so the board says
  // so, and the web UI can hide its write controls before it tries one (R-UI-C9).
  const boardView = (name) => {
    const can = !readOnly(env);
    return { name, ref: `${SERVER_NAME}:${name}`, title: name, team: SERVER_NAME, permissions: { read: true, write: can, claim: can, resolve: can, manage: false } };
  };

  // A reply of a blind result that the acting profile does not see is no message (R-SHARE-15 (3), ruling R2).
  function needTarget(ctx, board, raw) {
    const ref = parseRef(raw, board);
    const found = ref.board === board ? messageRow(ctx.store, ref.id) : null;
    const row = found && found.re && hiddenFor(ctx.store, found.id, ctx.actor) ? null : found;
    if (!row) fail('message_not_found', `no message ${JSON.stringify(String(raw).slice(0, 80))} on ${board}`, 'list a channel with GET /boards/{board}/threads');
    return row;
  }

  // An event as `reader` sees it: every event of a reply hidden from that profile carries the reply's stub in place of
  // its message, and an empty payload (R-SHARE-15 (4), ruling R2).
  function eventOf(board, row, position, reader = 'user') {
    const e = { cursor: log.token(position), type: row.type, createdAt: row.created_at, board, actor: actorOf(row.actor ?? 'user'), payload: mapPayload(board, row.type, jparse(row.payload, {})) };
    if (isHiddenEvent(board, row, reader)) {
      e.payload = {};
      e.stub = { ref: qid(board, row.message_id), board, id: row.message_id, status: 'message', stub: true };
    } else if (row.message) e.message = mapMessage(jparse(row.message, null));
    return e;
  }
  const isHiddenEvent = (board, row, reader) => !!(row.message_id && row.re && row.message_id !== row.re && stores.has(board) && hiddenFor(storeOf(board), row.message_id, reader));

  // Link targets (R-LINK-2, R-LINK-3). Every board is the person's own, so a target is never a stub here.
  function targetOf(board, ctx, row) {
    // R-SHARE-15 (5): a reply hidden from the acting profile is a stub with status message, as its events show it.
    if (row.re && hiddenFor(ctx.store, row.id, ctx.actor)) return { ref: qid(board, row.id), board, id: row.id, status: 'message', stub: true };
    const m = messageOf(ctx, row);
    const t = row.re ? null : taskRow(ctx.store, row.id);
    const view = t ? taskView(ctx, t) : null;
    const kind = t ? 'task' : m.labels['waystone.card'] ? 'card' : 'message';
    const status = row.deleted ? 'deleted' : view ? view.state : kind === 'card' ? m.labels['waystone.status'] : 'message';
    return { ref: qid(board, row.id), board, id: row.id, status, stub: false, kind, message: mapMessage(m), ...(view ? { task: mapTask(board, view) } : {}) };
  }

  // ---- the operations (spec/profiles/local.md) ----------------------------------------------------------------------

  const ops = {
    getMeta: () => ({
      contract: RANGE,
      server: { name: SERVER_NAME, software: 'waystone', softwareVersion: versions().cli },
      // Only the names whose operations this profile serves in full (R-UI-C6): it serves wait on GET /events, but no upload
      // (files) and no link add or remove (links).
      capabilities: ['events.wait'],
      limits: {
        maxTextChars: 10000, maxAttachments: 10, maxFileBytes: 26214400, maxInlineFileBytes: 0, maxLabelValueBytes: 256,
        defaultLeaseMs: 1800000, minLeaseMs: 1000, maxLeaseMs: 86400000, maxCheckoutLeaseMs: 86400000, maxWaitMs: MAX_WAIT_MS,
        maxBatchOps: 1, maxPageSize: MAX_PAGE, idempotencyRetentionMs: 604800000, eventRetentionMs: 3153600000000, mcpSessionIdleMs: 86400000,
      },
      proofPolicy: { origins: ['server'] },
      testMode: false,
      now: iso(makeCtx({ store: null, env, actor: 'user' }).now()),
    }),

    getMe: (r) => ({ person: 'user', agent: r.agent, actor: actorOf(r.profile), step: r.agent ? 'Waystone-Agent header' : 'none' }),

    listBoards: async () => { await openBoards(); return { server: SERVER_NAME, boards: boardNames().filter((n) => stores.has(n)).map(boardView) }; },
    getBoard: (r) => boardView(r.board),

    listChannels: (r) => {
      const repo = r.q.get('repo');
      if (repo !== null && !SLUG_RE.test(repo)) usage('repo is a repo slug');
      return listChannels(ctxOf(r.store, r.profile), repo === null ? {} : { repo });
    },

    listRepos: (r) => {
      const rows = r.store.all(
        `SELECT json_extract(labels, '$.repo') AS repo, COUNT(*) AS count
         FROM messages
         WHERE deleted = 0 AND re IS NULL AND json_extract(labels, '$.repo') IS NOT NULL
         GROUP BY repo
         ORDER BY repo`,
      );
      return { repos: rows.map((row) => ({ repo: row.repo, count: Number(row.count) })), cursor: log.head() };
    },

    readChannel: (r) => {
      const { q } = r;
      const channel = q.get('channel');
      if (channel === null) usage('channel is required', 'GET /boards/{board}/threads?channel=<channel>');
      channelFilter(channel);
      const by = actorFilter(q.get('by'), 'by');
      const labels = labelFilter(q);
      const limit = intParam(q, 'limit', { def: 20, max: MAX_PAGE });
      const before = q.get('before');
      if (before !== null && !MSG_RE.test(before)) usage('before must be a message id');
      const cursor = log.head();
      const ctx = ctxOf(r.store, r.profile);
      // readChannel matches one local profile exactly: an actor filter becomes its profile, and the person `user` no filter.
      const threads = by && by.person !== 'user' ? []
        : readChannel(ctx, channel, { by: by?.agent ?? undefined, labels, text: q.get('text') ?? undefined, limit, before: before ?? undefined }).threads;
      return { threads: threads.map((t) => ({ ...t, message: mapMessage(t.message), ...(t.task ? { task: mapTask(r.board, t.task) } : {}) })), cursor };
    },

    readThread: (r) => {
      const cursor = log.head();
      const ctx = ctxOf(r.store, r.profile);
      const row = needTarget(ctx, r.board, r.params.id);
      const t = readThread(ctx, row.id);
      const from = qid(r.board, row.re ?? row.id);
      return { ref: qid(r.board, row.id), message: mapMessage(t.message), replies: t.replies.map(mapMessage), ...(t.task ? { task: mapTask(r.board, t.task) } : {}), links: links().map((x) => x.link).filter((l) => l.from === from), cursor };
    },

    listLinks: (r) => {
      const cursor = log.head();
      needTarget(ctxOf(r.store, r.profile), r.board, r.params.id);
      const from = qid(r.board, needTarget(ctxOf(r.store, r.profile), r.board, r.params.id).id);
      return { links: links().map((x) => x.link).filter((l) => l.from === from), cursor };
    },

    listTasks: (r) => {
      const { q } = r;
      const channel = channelFilter(q.get('channel') ?? undefined);
      const states = q.get('state') === null ? undefined : q.get('state').split(',');
      if (states && !states.every((s) => STATES.includes(s))) usage(`state is a comma list of ${STATES.join(', ')}`);
      const forTest = actorFilter(q.get('for'), 'for');
      const repo = q.get('repo');
      if (repo !== null && !SLUG_RE.test(repo)) usage('repo is a repo slug');
      const limit = intParam(q, 'limit', { def: 100, max: MAX_PAGE });
      const before = q.get('before');
      if (before !== null && !MSG_RE.test(before)) usage('before must be a message id');
      const cursor = log.head();
      const ctx = ctxOf(r.store, r.profile);
      const beforeSeq = before === null ? Infinity : needTarget(ctx, r.board, before).seq;
      // The actor and before filters go into the list itself, so its cap of 500 counts only the tasks that match them.
      const match = ({ message: m, task }) => (!forTest || actorMatches(forTest, task.for)) && messageRow(ctx.store, m.id).seq < beforeSeq;
      const listed = listTasks(ctx, { channel, states, repo: repo ?? undefined, match });
      const all = listed.tasks;
      // The engine stops at 500 tasks with more: true (ruling R20); that more holds here too.
      return { tasks: all.slice(0, limit).map(({ message: m, task }) => ({ ref: qid(r.board, m.id), message: mapMessage(m), task: mapTask(r.board, task) })), cursor, more: all.length > limit || !!listed.more };
    },

    getInbox: async (r) => {
      const boards = await boardList(r.q.get('boards'));
      const repo = r.q.get('repo');
      if (repo !== null && !SLUG_RE.test(repo)) usage('repo is a repo slug');
      const cursor = log.head();
      const items = [];
      for (const board of boards) {
        const ctx = ctxOf(storeOf(board), r.profile);
        for (const i of inboxOf(ctx, board, repo === null ? {} : { repo })) {
          const row = messageRow(ctx.store, i.id);
          const m = messageOf(ctx, row);
          const item = { id: qid(board, i.id), type: i.type === 'watcher' ? 'card' : i.type, board, channel: i.channel, by: actorOf(i.by), for: 'user', createdAt: i.createdAt, question: i.question, options: i.options, recommendation: i.recommendation, source: i.source };
          if (item.type === 'card') Object.assign(item, { text: m.text, labels: m.labels });
          if (i.type === 'stuck') item.needs = jparse(taskRow(ctx.store, i.id).needs, []).filter((n) => ['failed', 'canceled'].includes(taskRow(ctx.store, n)?.state)).map((n) => qid(board, n));
          items.push({ item, seq: row.seq });
        }
      }
      // Oldest first: by time across boards, by insertion within one (R-INBOX-1).
      items.sort((a, b) => (a.item.createdAt < b.item.createdAt ? -1 : a.item.createdAt > b.item.createdAt ? 1 : a.item.board < b.item.board ? -1 : a.item.board > b.item.board ? 1 : a.seq - b.seq));
      return { items: items.map((x) => x.item), cursor };
    },

    resolveRefs: async (r) => {
      const raw = r.q.get('ids');
      if (raw === null || raw === '') usage('ids is required', 'GET /refs?ids=<ref>,<ref>');
      const list = raw.split(',');
      // At most 100 references, as a server's GET /refs takes (ruling R20).
      if (list.length > MAX_REFS) usage(`${list.length} references`, `at most ${MAX_REFS} references for each request`);
      const refs = list.map((x) => parseRef(x, null));
      await openBoards();
      const cursor = log.head();
      const refsOut = refs.map((ref) => {
        const boards = ref.board ? [ref.board] : boardNames().filter((n) => stores.has(n));
        for (const board of boards) {
          if (!stores.has(board)) continue;
          const ctx = ctxOf(storeOf(board), r.profile);
          const row = messageRow(ctx.store, ref.id);
          if (row) return targetOf(board, ctx, row);
        }
        return fail('message_not_found', `no message ${ref.id}${ref.board ? ` on ${ref.board}` : ''}`, 'check the reference');
      });
      return { refs: refsOut, cursor };
    },

    eventsHead: () => ({ cursor: log.head() }),

    // ---- search and the views (R-SEARCH-1 to R-SEARCH-3, R-VIEW-1 to R-VIEW-3) -----------------------------------------

    // Exact search: the text filter's simple case folding and a code-point substring, newest first, in stable pages.
    searchMessages: async (r) => {
      const { q } = r;
      const boards = await boardList(q.get('boards'));
      const text = q.get('q');
      if (text === null || Array.from(text).length < 1 || Array.from(text).length > 200) usage('q is 1 to 200 characters');
      const wide = q.get('wide');
      if (wide !== null && wide !== 'true' && wide !== 'false') usage('wide is true or false');
      const limit = intParam(q, 'limit', { def: 20, max: MAX_PAGE });
      const channel = channelFilter(q.get('channel') ?? undefined);
      const query = JSON.stringify([text, q.get('boards'), channel ?? null, wide === 'true']);
      const after = readPage('search', query, q.get('page'));
      const below = after === null ? Infinity : Number(after);
      const cursor = log.head();
      const folded = simpleFold(text);
      const hits = [];
      for (const board of boards) {
        const store = storeOf(board);
        const ctx = ctxOf(store, r.profile);
        const at = postedPositions(board);
        for (const row of store.all('SELECT * FROM messages WHERE deleted = 0')) {
          // R-SHARE-15 (8): a reply hidden from this profile is no hit.
          if (row.re && hiddenFor(store, row.id, r.profile)) continue;
          if (channel && !(channel.endsWith('/') ? row.channel === channel.slice(0, -1) || row.channel.startsWith(channel) : row.channel === channel)) continue;
          if (!simpleFold(row.text).includes(folded)) continue;
          // A message with no position yet was written after this search's head, so it belongs to a later search.
          const position = at.get(row.id) ?? 0;
          if (position === 0 || position >= below) continue;
          hits.push({ position, board, seq: row.seq, ctx, row });
        }
      }
      hits.sort((a, b) => b.position - a.position || (a.board < b.board ? -1 : a.board > b.board ? 1 : b.seq - a.seq));
      const pageHits = hits.slice(0, limit);
      const next = hits.length > limit ? pageToken('search', query, String(pageHits.at(-1).position)) : null;
      return { hits: pageHits.map((h) => ({ ref: qid(h.board, h.row.id), board: h.board, message: mapMessage(messageOf(h.ctx, h.row)) })), next, cursor };
    },

    // Counts as reads show them: a lapsed claim counts as ready, and nothing is written (R-VIEW-1).
    boardCounts: (r) => {
      const cursor = log.head();
      const ctx = ctxOf(r.store, r.profile);
      const repo = r.q.get('repo');
      if (repo !== null && !SLUG_RE.test(repo)) usage('repo is a repo slug');
      const now = ctx.now();
      const tasks = Object.fromEntries(STATES.map((s) => [s, 0]));
      // A shared task counts in the state that recording its lapsed participations gives (R-SHARE-3).
      const taskRows = repo === null
        ? r.store.all('SELECT * FROM tasks')
        : r.store.all(`SELECT t.* FROM tasks t JOIN messages m ON m.id = t.id WHERE m.deleted = 0 AND json_extract(m.labels, '$.repo') = ?`, repo);
      for (const t of taskRows) tasks[stateAt(r.store, t, now)] += 1;
      const open = repo === null
        ? Number(r.store.get(`SELECT COUNT(*) AS n FROM messages WHERE deleted = 0 AND json_extract(labels, '$."waystone.inbox"') = 'open'`).n)
        : Number(r.store.get(`SELECT COUNT(*) AS n FROM messages WHERE deleted = 0 AND json_extract(labels, '$."waystone.inbox"') = 'open' AND json_extract(labels, '$.repo') = ?`, repo).n);
      return { board: r.board, tasks, cards: { open }, cursor };
    },

    boardGraph: (r) => {
      const ctx = ctxOf(r.store, r.profile);
      const limit = intParam(r.q, 'limit', { def: 500, max: 2000 });
      const data = buildGraph(ctx, { repo: r.q.get('repo') ?? undefined, run: r.q.get('run') ?? undefined, root: r.q.get('root') ?? undefined, since: r.q.get('since') ?? undefined, limit });
      return { board: r.board, ...data, cursor: log.head() };
    },

    boardReports: (r) => {
      const ctx = ctxOf(r.store, r.profile);
      const data = buildReports(ctx, { repo: r.q.get('repo') ?? undefined, since: r.q.get('since') ?? undefined });
      return { board: r.board, ...data, cursor: log.head() };
    },

    // The events of a task's thread from the event log, as GET /events?ids=<task> shows them (R-VIEW-2). The local store never
    // deletes an event, so the history is never truncated.
    taskHistory: (r) => {
      const limit = intParam(r.q, 'limit', { def: 100, max: MAX_PAGE });
      const id = targetId(r.board, r.params.id);
      const from = log.parse(r.q.get('after') ?? undefined);
      const row = messageRow(r.store, id);
      if (!row || !taskRow(r.store, id)) fail('message_not_found', `${id} is not a task on ${r.board}`, 'list the tasks with GET /boards/{board}/tasks');
      log.ingest();
      const root = row.re ?? row.id;
      const page = eventPage(from, limit, new Set([r.board]), (board, e) => EVENT_TYPES.has(e.type) && e.re === root, r.profile);
      return { ...page, truncated: false };
    },

    // The links whose target is this message, oldest first, in pages; a source on a board that is not one of this home's
    // boards shows only its stub (R-VIEW-3, R-LINK-4).
    listBacklinks: (r) => {
      const limit = intParam(r.q, 'limit', { def: 100, max: MAX_PAGE });
      const to = qid(r.board, targetId(r.board, r.params.id));
      const after = readPage('backlinks', to, r.q.get('page'));
      const cursor = log.head();
      needTarget(ctxOf(r.store, r.profile), r.board, r.params.id);
      const key = (l) => `${l.createdAt}\0${l.id}`;
      // A link whose source is a reply hidden from the acting profile is left out (W4 ruling 10, R-SHARE-15).
      const hiddenSource = (l) => {
        const src = parseRef(l.from, null);
        const row = src.board && stores.has(src.board) ? messageRow(storeOf(src.board), src.id) : null;
        return !!(row && row.re && hiddenFor(storeOf(src.board), row.id, r.profile));
      };
      const all = links().filter((x) => x.link.to === to && !hiddenSource(x.link)).sort((a, b) => (key(a.link) < key(b.link) ? -1 : key(a.link) > key(b.link) ? 1 : 0))
        .filter((x) => after === null || key(x.link) > after);
      const page = all.slice(0, limit);
      const backlinks = page.map(({ link, sourceStatus }) => {
        const src = parseRef(link.from, null);
        const row = src.board && stores.has(src.board) ? messageRow(storeOf(src.board), src.id) : null;
        if (row) return { link, source: targetOf(src.board, ctxOf(storeOf(src.board), r.profile), row) };
        return { link: null, source: { ref: link.from, board: src.board, id: src.id, status: sourceStatus ?? 'message', stub: true } };
      });
      return { backlinks, next: all.length > limit ? pageToken('backlinks', to, key(page.at(-1).link)) : null, cursor };
    },

    // ---- writes: each as the request's actor, with the store's own rules and errors ---------------------------------
    // A write checks its arguments when it is called (step 7 of R-PREC-1) and returns the function that applies it, so run()
    // looks up the idempotency key (step 8) between the two.

    // A reply. The idempotency key is kept in the store, scoped to the actor (R-IDEM-2, R-IDEM-3).
    replyMessage: (r) => {
      const b = r.body;
      const text = optStr(b.text, 'text') ?? '';
      const labels = optObj(b.labels, 'labels') ?? {};
      const blocks = (optArr(b.blocks, 'blocks') ?? []).map((x) => (isObj(x) ? x : usage('a block is an object')));
      const shapes = attachmentShapes(b.attachments);
      if (b.id !== undefined && (typeof b.id !== 'string' || !MSG_RE.test(b.id))) usage('a proposed id matches ^msg_[0-9a-z]{8,64}$');
      const id = targetId(r.board, r.params.id);
      return () => {
        const ctx = ctxOf(r.store, r.profile);
        const idem = r.idem ? `ui.${createHash('sha256').update(`${r.profile}\0${r.idem}`).digest('hex').slice(0, 40)}` : null;
        const replay = idem && ctx.store.get('SELECT 1 AS x FROM messages WHERE idem_key = ?', idem);
        // The target before the files, as R-PREC-1 orders them; a replay looks at neither.
        if (!replay && !messageRow(ctx.store, id)) fail('message_not_found', `no message ${id} on ${r.board}`, 'list a channel with GET /boards/{board}/threads');
        const out = createMessage(ctx, { replyTo: id, text, labels, userBlocks: blocks, attachments: replay ? [] : attachmentsOf(shapes, r.profile), idem, id: b.id });
        return withStatus(out.replayed ? 200 : 201, writeResult(r.board, ctx, out));
      };
    },

    reactMessage: (r) => {
      const emoji = optStr(r.body.emoji, 'emoji') ?? usage('emoji is required');
      if (!emoji || /\s/.test(emoji) || Buffer.byteLength(emoji) > 64) usage('an emoji is 1 to 64 bytes with no spaces');
      const remove = optBool(r.body.remove, 'remove') ?? false;
      const id = targetId(r.board, r.params.id);
      return () => { const ctx = ctxOf(r.store, r.profile); return writeResult(r.board, ctx, reactMessage(ctx, id, emoji, { remove })); };
    },

    labelMessage: (r) => {
      const b = r.body;
      const o = { set: checkLabels(optObj(b.set, 'set') ?? {}), unset: strList(b.unset, 'unset'), ifEq: optObj(b.if, 'if') ?? {}, ifUnset: strList(b.ifUnset, 'ifUnset') };
      // The store's own label checks, run here so they come before the idempotency lookup (messages.mjs labelMessage).
      for (const k of o.unset) checkLabelKey(k);
      for (const [k, v] of Object.entries(o.ifEq)) { checkLabelKey(k, { internal: true }); checkLabelValue(v); }
      const id = targetId(r.board, r.params.id);
      return () => { const ctx = ctxOf(r.store, r.profile); return writeResult(r.board, ctx, labelMessage(ctx, id, o)); };
    },

    // Resolve: only the person acting directly (R-INBOX-8); as_required comes first, with the arguments (R-PREC-5).
    resolveItem: (r) => {
      if (r.profile !== 'user') fail('as_required', `${actorOf(r.profile)} cannot resolve an item`, 'the person resolves it, acting directly');
      const b = r.body;
      const o = { answer: optStr(b.answer, 'answer'), dismiss: optBool(b.dismiss, 'dismiss') ?? false, note: optStr(b.note, 'note') };
      if (o.dismiss) checkText(o.note ?? 'no reason given'); else checkText(o.answer, { required: true });
      const id = targetId(r.board, r.params.id);
      return () => {
        const ctx = ctxOf(r.store, r.profile);
        const out = resolveItem(ctx, id, o);
        return writeResult(r.board, ctx, out, { extra: { item: qid(r.board, out.item) } });
      };
    },

    // The local store keeps no links, so no link notice exists to resolve (R-INBOX-10).
    resolveLinkNotice: (r) => {
      if (r.profile !== 'user') fail('as_required', `${actorOf(r.profile)} cannot resolve a link notice`, 'the person resolves it, acting directly');
      const b = r.body;
      const dismiss = optBool(b.dismiss, 'dismiss') ?? false;
      if (dismiss) checkText(optStr(b.note, 'note') ?? ''); else checkText(optStr(b.answer, 'answer'), { required: true });
      if (!LINK_ID_RE.test(r.params.linkId)) usage('a link id matches ^lnk_[0-9a-z]{8,64}$');
      return () => fail('link_not_found', `no link ${r.params.linkId} on ${r.board}`, 'the local store keeps no links');
    },

    // Release and complete are holder operations of the request's actor, with its held-claim record (R-UI-C7, DEFAULT D-93).
    releaseTask: (r) => {
      const creds = credsOf(r.body);
      const id = targetId(r.board, r.params.id);
      return () => { const ctx = ctxOf(r.store, r.profile); return writeResult(r.board, ctx, releaseTask(ctx, id, creds)); };
    },

    completeTask: (r) => {
      const b = r.body;
      const text = checkText(optStr(b.result, 'result') ?? '');
      if (!Array.isArray(b.proof)) usage('proof is required: a list of proof items', 'a url, file or command item; a note alone is not proof');
      const proof = proofShapes(b.proof);
      const shapes = attachmentShapes(b.attachments);
      completionFiles(shapes, proof);
      const creds = credsOf(b);
      const id = targetId(r.board, r.params.id);
      return () => {
        const ctx = ctxOf(r.store, r.profile);
        const out = completeTask(ctx, id, { text, prepare: () => proofItems(proof, shapes, r.profile), ...creds });
        return writeResult(r.board, ctx, out, { extra: { result: out.result } });
      };
    },

    cancelTask: (r) => {
      const reason = checkText(optStr(r.body.reason, 'reason') ?? usage('reason is required'), { required: true });
      const id = targetId(r.board, r.params.id);
      return () => { const ctx = ctxOf(r.store, r.profile); return writeResult(r.board, ctx, cancelTask(ctx, id, reason)); };
    },

    pullEvents: (r) => pull(r),

    downloadFile: (r) => fileOf(r, true),
    fileExists: (r) => fileOf(r, false),
  };

  // A stored file, by its SHA-256. ui.mjs opens it: a file that is not stored gets the answer of an unknown path (R-FILE-5).
  // A file that only replies hidden from the acting profile use gets the answer of an unknown path (ruling R18).
  async function fileOf(r, body) {
    const sha = r.params.sha256;
    if (!SHA_RE.test(sha)) fail('route_not_found', 'no such file', null);
    await openBoards();
    if (fileHiddenSync(sha, r.profile)) fail('route_not_found', 'no such file', null);
    return { file: stored(home, `file_${sha}`), body };
  }

  // One page of events after the position `from`: at most `limit` that match, the cursor of the last one when more follow,
  // else the head, since every event up to it was read (R-EVT-4).
  function eventPage(from, limit, wanted, matches, reader = 'user') {
    const events = [];
    let stop = 0;
    for (const { position, board, row } of log.walk(from, wanted)) {
      if (!matches(board, row)) continue;
      if (events.length === limit) return { events, cursor: log.token(stop), more: true };
      events.push(eventOf(board, row, position, reader));
      stop = position;
    }
    return { events, cursor: log.token(log.entries.length), more: false };
  }

  // GET /events (R-EVT-4 to R-EVT-7, R-LEASE-5, R-LINK-6).
  async function pull(r) {
    const { q } = r;
    if (q.get('boards') === null && q.get('ids') === null) usage('give boards or ids', 'GET /events?boards=<board>');
    const boards = q.get('boards') === null ? [] : await boardList(q.get('boards'));
    const ids = q.get('ids') === null ? [] : q.get('ids').split(',').map((x) => parseRef(x, null));
    const types = q.get('types') === null ? null : new Set(q.get('types').split(','));
    const channel = channelFilter(q.get('channel') ?? undefined);
    const re = q.get('re');
    if (re !== null && !MSG_RE.test(re)) usage('re must be a message id');
    const labels = labelFilter(q);
    const limit = intParam(q, 'limit', { def: 100, max: MAX_PAGE });
    const waitRaw = q.get('wait');
    if (waitRaw !== null && !/^[0-9]{1,9}$/.test(waitRaw)) usage('wait is a number of milliseconds');
    const wait = Math.min(Number(waitRaw ?? 0), MAX_WAIT_MS);
    await openBoards();
    let from = log.parse(q.get('after') ?? undefined);
    // The selected threads: an ID with no board is looked up on every board.
    const threads = new Map();
    for (const ref of ids) {
      for (const board of ref.board ? [ref.board] : boardNames()) {
        if (!stores.has(board)) continue;
        const row = messageRow(storeOf(board), ref.id);
        if (row) { if (!threads.has(board)) threads.set(board, new Set()); threads.get(board).add(row.re ?? row.id); }
      }
    }
    const wanted = new Set([...boards, ...threads.keys()]);
    const matches = (board, row) => {
      if (!EVENT_TYPES.has(row.type)) return false;
      if (!boards.includes(board) && !(threads.get(board)?.has(row.re))) return false;
      if (types && !types.has(row.type)) return false;
      const m = row.message ? jparse(row.message, null) : null;
      if (channel && !(m && (channel.endsWith('/') ? m.channel === channel.slice(0, -1) || m.channel.startsWith(channel) : m.channel === channel))) return false;
      if (re !== null && (m ? m.re ?? m.id : null) !== re) return false;
      if (Object.keys(labels).length) {
        const root = m ? messageRow(storeOf(board), m.re ?? m.id) : null;
        const rootLabels = root ? jparse(root.labels, {}) : {};
        // A hidden reply's own labels never match, so a filter cannot probe them; its root's labels do (R-SHARE-15).
        const own = isHiddenEvent(board, row, r.profile) ? {} : m?.labels ?? {};
        if (!Object.entries(labels).every(([k, v]) => own[k] === v || rootLabels[k] === v)) return false;
      }
      return true;
    };
    const page = () => eventPage(from, limit, wanted, matches, r.profile);
    // A waiting pull records the lapsed claims of the boards it covers before it reads, and again whenever one lapses
    // (R-LEASE-5), as the CLI's wait does.
    const sweep = () => { for (const b of wanted) sweepExpired(ctxOf(storeOf(b))); };
    if (wait > 0) sweep();
    let result = (log.ingest(), page());
    if (result.events.length || wait === 0) return result;
    const deadline = Date.now() + wait;
    for (;;) {
      log.ingest();
      result = page();
      if (result.events.length || closed || r.signal?.aborted || Date.now() >= deadline) return result;
      let ms = Math.min(POLL_MS, deadline - Date.now());
      // Wake at the next lease end of each board: a claim, or a participation in any open state (R-LEASE-5).
      for (const b of wanted) {
        const now = ctxOf(storeOf(b)).now();
        const lease = nextLapse(storeOf(b), now);
        if (lease !== null) ms = Math.min(ms, Math.max(5, lease - now + 5));
      }
      await pause(ms, r.signal);
      sweep();
    }
  }

  function pause(ms, signal) {
    return new Promise((done) => {
      const w = { done: () => { clearTimeout(w.timer); waits.delete(w); signal?.removeEventListener('abort', w.done); done(); } };
      w.timer = setTimeout(w.done, Math.max(0, ms));
      waits.add(w);
      signal?.addEventListener('abort', w.done, { once: true });
    });
  }

  // ---- routes: exactly the operations of profiles/local.md (R-UI-C7) -------------------------------------------------

  const ROUTES = [
    ['GET', /^\/meta$/, 'getMeta', []],
    ['GET', /^\/me$/, 'getMe', []],
    ['GET', /^\/boards$/, 'listBoards', []],
    ['GET', /^\/boards\/([^/]+)$/, 'getBoard', ['board']],
    ['GET', /^\/boards\/([^/]+)\/channels$/, 'listChannels', ['board']],
    ['GET', /^\/boards\/([^/]+)\/repos$/, 'listRepos', ['board']],
    ['GET', /^\/boards\/([^/]+)\/threads$/, 'readChannel', ['board']],
    ['GET', /^\/boards\/([^/]+)\/messages\/([^/]+)$/, 'readThread', ['board', 'id']],
    ['GET', /^\/boards\/([^/]+)\/messages\/([^/]+)\/links$/, 'listLinks', ['board', 'id']],
    ['GET', /^\/boards\/([^/]+)\/tasks$/, 'listTasks', ['board']],
    ['GET', /^\/boards\/([^/]+)\/counts$/, 'boardCounts', ['board']],
    ['GET', /^\/boards\/([^/]+)\/graph$/, 'boardGraph', ['board']],
    ['GET', /^\/boards\/([^/]+)\/reports$/, 'boardReports', ['board']],
    ['GET', /^\/boards\/([^/]+)\/tasks\/([^/]+)\/history$/, 'taskHistory', ['board', 'id']],
    ['GET', /^\/boards\/([^/]+)\/messages\/([^/]+)\/backlinks$/, 'listBacklinks', ['board', 'id']],
    ['GET', /^\/search$/, 'searchMessages', []],
    ['GET', /^\/refs$/, 'resolveRefs', []],
    ['GET', /^\/inbox$/, 'getInbox', []],
    ['GET', /^\/events$/, 'pullEvents', []],
    ['GET', /^\/events\/head$/, 'eventsHead', []],
    ['GET', /^\/files\/([^/]+)$/, 'downloadFile', ['sha256']],
    ['HEAD', /^\/files\/([^/]+)$/, 'fileExists', ['sha256']],
    ['POST', /^\/boards\/([^/]+)\/messages\/([^/]+)\/replies$/, 'replyMessage', ['board', 'id']],
    ['POST', /^\/boards\/([^/]+)\/messages\/([^/]+)\/reactions$/, 'reactMessage', ['board', 'id']],
    ['POST', /^\/boards\/([^/]+)\/messages\/([^/]+)\/labels$/, 'labelMessage', ['board', 'id']],
    ['POST', /^\/boards\/([^/]+)\/messages\/([^/]+)\/resolve$/, 'resolveItem', ['board', 'id']],
    ['POST', /^\/boards\/([^/]+)\/links\/([^/]+)\/resolve$/, 'resolveLinkNotice', ['board', 'linkId']],
    ['POST', /^\/boards\/([^/]+)\/tasks\/([^/]+)\/release$/, 'releaseTask', ['board', 'id']],
    ['POST', /^\/boards\/([^/]+)\/tasks\/([^/]+)\/complete$/, 'completeTask', ['board', 'id']],
    ['POST', /^\/boards\/([^/]+)\/tasks\/([^/]+)\/cancel$/, 'cancelTask', ['board', 'id']],
  ];

  // The operation for a method and a path, or null (404 route_not_found).
  function route(method, path) {
    for (const [m, re, op, names] of ROUTES) {
      if (m !== method) continue;
      const hit = re.exec(path);
      if (!hit) continue;
      const params = {};
      try { names.forEach((n, i) => { params[n] = decodeURIComponent(hit[i + 1]); }); } catch { return null; }
      return { op, params, write: method !== 'GET' && method !== 'HEAD' };
    }
    return null;
  }

  // Run one routed request: read-only mode (R-UI-C9), the board (step 5 of R-PREC-1), the actor and the idempotency key
  // (arguments, step 7), the idempotency lookup (step 8), then the operation.
  async function run(rt, req) {
    if (closed) fail('store_unwritable', 'waystone ui is stopping', 'start it again');
    if (rt.write && readOnly(env)) fail('read_only', `${rt.op} refused: WAYSTONE_READONLY is set, so waystone ui only reads`, 'unset WAYSTONE_READONLY and start waystone ui again to write');
    const r = { ...req, params: rt.params };
    if ('board' in rt.params) { r.board = rt.params.board; r.store = await needBoard(r.board); }
    Object.assign(r, agentOf(req.headers));
    if (!rt.write) return ops[rt.op](r);
    const key = req.headers['idempotency-key'];
    r.idem = key === undefined ? null : checkIdemKey(key);
    const apply = ops[rt.op](r); // every argument is checked here, before any key is looked up (R-PREC-1)
    // A reply keeps its key in the store (R-IDEM-2). Every other write replays from this process's own record (R-IDEM-4).
    if (!r.idem || rt.op === 'replyMessage') return apply();
    const scope = [r.profile, r.board, rt.op, rt.params.id ?? rt.params.linkId, r.idem].join('\0');
    return replays.once(scope, apply, {
      keep: (out) => (out?.httpStatus ? out : withStatus(200, out)),
      replay: ({ out }) => withStatus(out.httpStatus, { ...out.body, replayed: true }),
    });
  }

  async function close() {
    closed = true;
    for (const w of [...waits]) w.done();
    for (const s of stores.values()) s.close();
    stores.clear();
  }

  return { route, run, close, openBoards, log, home };
}
