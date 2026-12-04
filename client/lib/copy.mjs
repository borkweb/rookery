// copy.mjs — the local copy of a server's boards (W2-2): <WAYSTONE_HOME>/servers/<config name>/copy.db, next to the
// server's state.db. It holds the boards this machine syncs (their cursors and status), their messages, task views and
// links, the server's inbox items, the follows and unfollows, and the pull lease. It never holds a token or a URL, only
// their SHA-256 (F32). Reads open the file read-only and only when it exists: a read never creates it (G24).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fail, WaystoneError, usage } from './errors.mjs';
import { ageOf, cliPrefix } from './inbox.mjs';
import { listServerStores, openServerStore, serversDir } from './outbox.mjs';
import { SERVER_NAME_RE, loadRouting } from './routing.mjs';
import { SCHEMA_VERSION, Store, clock, loadSqliteSync, openPrivateStore, waystoneHome } from './store.mjs';
import { BOARD_RE, cut, jparse } from './util.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS boards (
  board TEXT PRIMARY KEY, generation INTEGER NOT NULL, cursor TEXT, synced_at INTEGER, attempted_at INTEGER,
  status TEXT NOT NULL DEFAULT 'pending', reason TEXT, needs_snapshot INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  board TEXT NOT NULL, id TEXT NOT NULL, root TEXT NOT NULL, json TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  pos INTEGER NOT NULL, PRIMARY KEY (board, id)
);
CREATE INDEX IF NOT EXISTS messages_root ON messages(board, root, pos);
CREATE TABLE IF NOT EXISTS tasks (board TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (board, id));
CREATE TABLE IF NOT EXISTS links (board TEXT NOT NULL, id TEXT NOT NULL, root TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (board, id));
CREATE INDEX IF NOT EXISTS links_root ON links(board, root);
CREATE TABLE IF NOT EXISTS dirty (board TEXT NOT NULL, root TEXT NOT NULL, PRIMARY KEY (board, root));
CREATE TABLE IF NOT EXISTS oversized (board TEXT NOT NULL, root TEXT NOT NULL, why TEXT NOT NULL DEFAULT 'too_large', PRIMARY KEY (board, root));
CREATE TABLE IF NOT EXISTS staging (
  board TEXT NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, root TEXT NOT NULL,
  json TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS staging_board ON staging(board, generation);
CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, board TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS follows (board TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS exclusions (board TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, pid INTEGER NOT NULL, until INTEGER NOT NULL);
`;

export const copyFile = (home, name) => join(serversDir(home), name, 'copy.db');

// Open (and on first use create) the copy of one server, for a write: sync, follow, unfollow, the post-write pull.
export function openCopy(home, name) {
  if (typeof name !== 'string' || !SERVER_NAME_RE.test(name) || name === 'local') usage(`invalid server name ${JSON.stringify(String(name).slice(0, 80))}`);
  const store = openPrivateStore(join(serversDir(home), name), copyFile(home, name), name, SCHEMA);
  try { migrateCopy(store); } catch (e) { store.close(); throw e; }
  return store;
}

// Follow-up A2: `oversized` gains `why` (too_large or invalid). A copy.db made before it has the table without the
// column; every row in it was set aside for its size. Only a write opens run this, so the read-only reads never need it.
function migrateCopy(store) {
  const has = () => store.all('PRAGMA table_info(oversized)').some((c) => c.name === 'why');
  if (has()) return;
  store.tx(() => { if (!has()) store.run("ALTER TABLE oversized ADD COLUMN why TEXT NOT NULL DEFAULT 'too_large'"); });
}

// Open the copy read-only, for read, inbox and brief: null when it does not exist, and { unreadable: true } when a newer
// waystone wrote it (G24: it reads as absent and never fails the command).
export function openCopyRead(home, name) {
  if (typeof name !== 'string' || !SERVER_NAME_RE.test(name) || name === 'local') return null;
  const file = copyFile(home, name);
  if (!existsSync(file)) return null;
  let db;
  try {
    const { DatabaseSync } = loadSqliteSync();
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=5000');
    const store = new Store(db, file, join(serversDir(home), name), name);
    if (store.userVersion() > SCHEMA_VERSION) { store.close(); return { unreadable: true }; }
    if (store.userVersion() === 0) { store.close(); return null; } // created but never set up: nothing in it
    return store;
  } catch (e) {
    try { db?.close(); } catch { /* not open */ }
    if (e instanceof WaystoneError && e.code === 'sqlite_unavailable') throw e;
    return { unreadable: true };
  }
}

// kv values are plain text, so `url_hash` and `token_hash` read as the hex digest itself (a frozen test seam).
export const ckvGet = (copy, k) => copy.get('SELECT v FROM kv WHERE k = ?', k)?.v ?? null;
export const ckvSet = (copy, k, v) => (v === null || v === undefined ? copy.run('DELETE FROM kv WHERE k = ?', k) : copy.run('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, String(v)));

// A new board generation: one counter for the whole copy, so a board that is dropped and added again never gets an old
// number back (G20).
export function nextGeneration(copy) {
  const n = Number(ckvGet(copy, 'generation') ?? 0) + 1;
  ckvSet(copy, 'generation', n);
  return n;
}

// ---- records (R-VER-12: unknown keys are dropped before a record is stored) ---------------------------------------

const MESSAGE_KEYS = ['id', 'channel', 'text', 're', 'replyTo', 'by', 'labels', 'reactions', 'attachments', 'blocks', 'from', 'noSync', 'revision', 'createdAt'];
const TASK_KEYS = ['state', 'owner', 'for', 'needs', 'claim', 'leaseMs', 'result', 'reason', 'blockKind', 'requireVerified', 'participation', 'max', 'completion', 'blind', 'participants', 'results'];
const LINK_KEYS = ['id', 'ref', 'from', 'to', 'by', 'createdAt', 'target'];
// R2-N2: a link target is always the slim R-SNAP-6 form, whether it came from a snapshot or a thread read.
const TARGET_KEYS = ['ref', 'board', 'id', 'status', 'stub', 'kind'];
const INBOX_KEYS = ['id', 'type', 'board', 'channel', 'by', 'for', 'createdAt', 'question', 'options', 'recommendation', 'source', 'text', 'labels', 'needs', 'link', 'previousStatus'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const pick = (o, keys) => (isObj(o) ? Object.fromEntries(keys.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]])) : null);

export const cleanMessage = (m) => pick(m, MESSAGE_KEYS);
// C13: the copy never keeps a claim token, of a single task's claim or of a shared task's participation. The rest of
// participants and results stays as the server sent it, hidden entries included.
const noToken = (c) => (isObj(c) && Object.hasOwn(c, 'token') ? Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'token')) : c);
export function cleanTask(t) {
  const out = pick(t, TASK_KEYS);
  if (!out) return null;
  if (Object.hasOwn(out, 'claim')) out.claim = noToken(out.claim);
  if (Array.isArray(out.participants)) out.participants = out.participants.map(noToken);
  return out;
}
export function cleanLink(l) {
  const out = pick(l, LINK_KEYS);
  if (!out) return null;
  if (isObj(out.target)) out.target = pick(out.target, TARGET_KEYS);
  return out;
}
export function cleanInboxItem(i) {
  const out = pick(i, INBOX_KEYS);
  if (out && isObj(out.link)) out.link = cleanLink(out.link);
  return out;
}

// I3: a server inbox item is kept only when its `id` is a qualified ID (ids.schema.json qualifiedId) whose board part is
// its `board`, and its `type` is one this client knows. The ID goes into the `answer` command, so nothing else may.
const QUALIFIED_ITEM_ID = /^[a-z0-9][a-z0-9._-]{0,63}:([a-z0-9][a-z0-9._-]{0,63}):(?:msg|lnk)_[0-9a-z]{8,64}$/;
const INBOX_TYPES = new Set(['card', 'task', 'stuck', 'link']);
export function validInboxItem(it) {
  if (!isObj(it) || !INBOX_TYPES.has(it.type) || typeof it.board !== 'string' || !BOARD_RE.test(it.board)) return false;
  const m = typeof it.id === 'string' ? QUALIFIED_ITEM_ID.exec(it.id) : null;
  return m !== null && m[1] === it.board;
}

const MSG_ID = /^msg_[0-9a-z]{8,64}$/;
// A2 (follow-ups): a message the copy keeps must have the field types that `read`, `brief` and `inbox` render, so a
// server that sends `text: 1` cannot make them throw. Only the types are checked, not the patterns, so a valid record
// from a newer server is never refused. An absent field is fine; null is fine where the schema allows it.
const isStr = (v) => typeof v === 'string';
const strOrNull = (v) => v === undefined || v === null || isStr(v);
const strMap = (v) => v === undefined || (isObj(v) && Object.values(v).every(isStr));
const objList = (v) => v === undefined || (Array.isArray(v) && v.every(isObj));
const reactionMap = (v) => v === undefined || (isObj(v) && Object.values(v).every((a) => Array.isArray(a) && a.every(isStr)));
export const isMessage = (m) => isObj(m) && isStr(m.id) && MSG_ID.test(m.id)
  && (m.text === undefined || isStr(m.text)) && (m.channel === undefined || isStr(m.channel)) && (m.by === undefined || isStr(m.by))
  && strOrNull(m.re) && strOrNull(m.replyTo) && (m.createdAt === undefined || isStr(m.createdAt))
  && (m.revision === undefined || Number.isInteger(m.revision)) && strMap(m.labels) && reactionMap(m.reactions)
  && objList(m.attachments) && objList(m.blocks);
export const rootOf = (m) => (typeof m.re === 'string' && MSG_ID.test(m.re) ? m.re : m.id);
// R-MSG-8: a delete is soft, and leaves the label waystone.deleted=true.
export const isDeleted = (m) => m?.labels?.['waystone.deleted'] === 'true';
// The message ID at the end of a qualified ID.
export const tailId = (q) => (typeof q === 'string' ? q.split(':').pop() : null);

// ---- the synced set (brief ruling 2, revision 2 ruling 1) -------------------------------------------------------------

// The boards that routing.json routes to this server. A project with no board names none.
export function configBoards(config, name) {
  if (!config?.valid) return new Set();
  return new Set(config.projects.filter((p) => p.server === name && p.board).map((p) => p.board));
}

// The synced set of one server: its config boards, every board this machine wrote to (an op in any state, sent
// included) unless an unfollow excluded it and no op came after, and every followed board.
export function syncedSet(config, name, state, copy) {
  const set = configBoards(config, name);
  const excluded = new Map(copy ? copy.all('SELECT board, seq FROM exclusions').map((r) => [r.board, Number(r.seq)]) : []);
  for (const r of state.all('SELECT board, MAX(seq) AS seq FROM ops GROUP BY board')) {
    if (!excluded.has(r.board) || Number(r.seq) > excluded.get(r.board)) set.add(r.board);
  }
  if (copy) for (const r of copy.all('SELECT board FROM follows')) set.add(r.board);
  return new Set([...set].filter((b) => BOARD_RE.test(b)).sort());
}

// Drop one board's copy: its row, messages, task views, links, dirty roots, staged rows and inbox items. One
// transaction; a pull that read the old generation then commits nothing for the board (G20).
export function dropBoard(copy, board) {
  for (const t of ['boards', 'messages', 'tasks', 'links', 'dirty', 'oversized', 'staging', 'inbox']) copy.run(`DELETE FROM ${t} WHERE board = ?`, board);
}

// ---- follow and unfollow ------------------------------------------------------------------------------------------

const SERVER_BOARD = /^([a-z0-9][a-z0-9._-]{0,63}):([a-z0-9][a-z0-9._-]{0,63})$/;

function parseServerBoard(c, verb) {
  const raw = String(c.pos[0] ?? '');
  const m = SERVER_BOARD.exec(raw);
  if (!m) usage(`${verb} takes <server>:<board>, not ${JSON.stringify(cut(raw, 80))}`, 'a board name matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  const config = loadRouting(c.env);
  if (!config?.valid || !config.servers.has(m[1])) usage(`${verb} names the server ${m[1]}, which is not in a valid routing config`, 'list the server in <WAYSTONE_HOME>/routing.json');
  return { server: m[1], board: m[2], config };
}

// follow <server>:<board>: the next sync builds the board's copy. Writes only local files; no network.
export function runFollow(c) {
  const { server, board } = parseServerBoard(c, 'follow');
  const home = waystoneHome(c.env);
  // G24: state.db too, so that the W2-1 listing and the rename of a server directory see this one.
  openServerStore(home, server).close();
  const copy = openCopy(home, server);
  try {
    copy.tx(() => {
      copy.run('INSERT INTO follows (board) VALUES (?) ON CONFLICT (board) DO NOTHING', board);
      copy.run('DELETE FROM exclusions WHERE board = ?', board);
    });
  } finally { copy.close(); }
  return { server, board, following: true };
}

// unfollow <server>:<board>: the board leaves the synced set and its copy is dropped. A board that routing.json routes
// here cannot leave it. A board this machine wrote to is excluded until its next write (revision 2 ruling 1).
export function runUnfollow(c) {
  const { server, board, config } = parseServerBoard(c, 'unfollow');
  if (configBoards(config, server).has(board)) {
    usage(`${server}:${board} is synced because routing.json routes a project to it`, `remove that project from <WAYSTONE_HOME>/routing.json, or point it at another board`);
  }
  const home = waystoneHome(c.env);
  const state = openServerStore(home, server);
  let seq = null;
  try { seq = state.get('SELECT MAX(seq) AS seq FROM ops WHERE board = ?', board)?.seq ?? null; } finally { state.close(); }
  const copy = openCopy(home, server);
  try {
    copy.tx(() => {
      copy.run('DELETE FROM follows WHERE board = ?', board);
      if (seq !== null) copy.run('INSERT INTO exclusions (board, seq) VALUES (?, ?) ON CONFLICT (board) DO UPDATE SET seq = excluded.seq', board, Number(seq));
      dropBoard(copy, board);
    });
  } finally { copy.close(); }
  return { server, board, following: false };
}

export const followText = (r) => `${r.following ? 'following' : 'not following'} ${r.server}:${r.board}`;

// ---- reads (offline) --------------------------------------------------------------------------------------------

const QUALIFIED = /^([a-z0-9][a-z0-9._-]{0,63}):([a-z0-9][a-z0-9._-]{0,63}):(msg_[0-9a-z]{8,64})$/;
const isoOf = (ms) => (Number.isFinite(ms) && ms !== null ? new Date(ms).toISOString() : null);

// read <server>:<board>:<id>: the copied message, its undeleted replies, its task view and links, and the board's
// sync time (R-ROUTE-C8, R-VER-C6, G13, G28). No network; the copy is read whether or not the config still names the
// server.
export function readCopy(env, qid) {
  const m = QUALIFIED.exec(String(qid));
  if (!m) usage(`read takes a message id, a channel or <server>:<board>:<id>, not ${JSON.stringify(cut(String(qid), 80))}`);
  const [, server, board, id] = m;
  const notFound = () => fail('message_not_found', `no copy of ${qid} on this machine`, `run waystone sync, or waystone follow ${server}:${board}`);
  const copy = openCopyRead(waystoneHome(env), server);
  if (!copy || copy.unreadable) return notFound();
  try {
    const row = copy.get('SELECT json FROM messages WHERE board = ? AND id = ? AND deleted = 0', board, id);
    if (!row) return notFound();
    const replies = copy.all('SELECT json FROM messages WHERE board = ? AND root = ? AND id != ? AND deleted = 0 ORDER BY pos', board, id, id).map((r) => jparse(r.json, null));
    const task = copy.get('SELECT json FROM tasks WHERE board = ? AND id = ?', board, id);
    const links = copy.all('SELECT json FROM links WHERE board = ? AND root = ? ORDER BY id', board, id).map((r) => jparse(r.json, null));
    const syncedAt = isoOf(copy.get('SELECT synced_at FROM boards WHERE board = ?', board)?.synced_at ?? null);
    return {
      ref: `${server}:${board}:${id}`, where: `${server}:${board}`, message: jparse(row.json, null), replies,
      ...(task ? { task: jparse(task.json, null) } : {}), links, syncedAt, age: syncedAt ? ageOf(syncedAt, clock(env)()) : null,
    };
  } finally { copy.close(); }
}

// brief's `copy` of one server: null with no copy.db; else the oldest sync time of its synced boards that have a copy,
// and each board's status (G23).
export function copyView(env, name) {
  const copy = openCopyRead(waystoneHome(env), name);
  if (!copy) return null;
  if (copy.unreadable) return Object.defineProperty({ syncedAt: null, age: null, boards: [] }, 'unreadable', { value: true, enumerable: false });
  try {
    const boards = copy.all('SELECT board, synced_at, status, reason FROM boards ORDER BY board').map((r) => ({ board: r.board, syncedAt: isoOf(r.synced_at), status: r.status, reason: r.reason ?? null }));
    // N4: a board that left the synced set keeps its old synced_at, which says nothing about the copy's age.
    const times = copy.all("SELECT synced_at FROM boards WHERE synced_at IS NOT NULL AND status != 'unsynced'").map((r) => Number(r.synced_at));
    const syncedAt = times.length ? isoOf(Math.min(...times)) : null;
    return { syncedAt, age: syncedAt ? ageOf(syncedAt, clock(env)()) : null, boards };
  } finally { copy.close(); }
}

// The server's inbox items from the copy, in the server's order, as inbox and brief show them (G16): the local item's
// keys plus `where`, with `for` dropped and `id` qualified by the config name.
export function copyInboxItems(env, name) {
  const copy = openCopyRead(waystoneHome(env), name);
  if (!copy || copy.unreadable) return [];
  const now = clock(env)();
  const p = cliPrefix(env);
  const out = [];
  try {
    for (const r of copy.all('SELECT json FROM inbox ORDER BY seq')) {
      const it = jparse(r.json, null);
      if (!validInboxItem(it)) continue;
      const tail = it.id.split(':');
      const qid = `${name}:${tail[1]}:${tail[2]}`;
      const created = typeof it.createdAt === 'string' ? it.createdAt : null;
      const item = {
        id: qid, type: it.type, board: it.board, channel: it.channel ?? null, by: it.by ?? null, createdAt: created,
        age: created ? ageOf(created, now) : null, question: typeof it.question === 'string' ? it.question : '',
        options: Array.isArray(it.options) ? it.options : [], recommendation: it.recommendation ?? null, source: it.source ?? null, answer: null,
      };
      if (it.type === 'card') item.answer = item.source ? null : `${p} resolve ${qid} --answer "<text>"`;
      else if (it.type === 'task') item.answer = `${p} resolve ${qid} --answer "<text>"`;
      else if (it.type === 'stuck') {
        const fix = [`${p} tasks needs ${qid} --none`, `${p} tasks cancel ${qid} "<reason>"`];
        item.answer = fix[0];
        item.fix = fix;
      }
      item.where = `${name}:${it.board}`;
      out.push(item);
    }
  } finally { copy.close(); }
  return out;
}

// The server items of every server with a copy, in server-name order: the servers of the config and every server
// directory under the home.
export function serverInboxItems(env, config) {
  const home = waystoneHome(env);
  const names = new Set(listServerStores(home));
  if (config?.valid) for (const n of config.servers.keys()) names.add(n);
  return [...names].sort().flatMap((n) => copyInboxItems(env, n));
}
