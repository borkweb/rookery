// store.mjs — the only module that touches node:sqlite. A board is one file: <home>/<board>.db.
//
// node:sqlite is loaded with a dynamic import() under a temporary process.emitWarning filter that drops only the
// SQLite ExperimentalWarning, so no waystone command prints it. Everything else here keeps the file private (0600,
// home 0700), opens it safely when several processes race on a new store, and runs each write in BEGIN IMMEDIATE.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WaystoneError, fail } from './errors.mjs';
import { BOARD_RE } from './util.mjs';

// The schema version of the private stores (the routing state, the copy). A board store has its own version below.
export const SCHEMA_VERSION = 1;
// A board store: version 1, and version 2 adds shared tasks (R-SHARE-1 to R-SHARE-16). A new board store starts at
// version 2. A version 1 store is read as it is, every task a single task, and moves to version 2 in the transaction of
// its first write, which reads user_version again first, so a read and a read-only process never write it (ruling R4).
// A waystone that knows only version 1 refuses a version 2 store (store_too_new), so it never runs a single-task
// operation on a shared task; a board that no new client has written stays readable to it.
export const BOARD_SCHEMA_VERSION = 2;
export const DEFAULT_BOARD = 'general';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, channel TEXT NOT NULL, text TEXT NOT NULL,
  re TEXT, reply_to TEXT, by TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '{}', reactions TEXT NOT NULL DEFAULT '{}',
  attachments TEXT NOT NULL DEFAULT '[]', blocks TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, idem_key TEXT UNIQUE, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, seq);
CREATE INDEX IF NOT EXISTS messages_re ON messages(re);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, state TEXT NOT NULL, owner TEXT NOT NULL, for_profile TEXT, needs TEXT NOT NULL DEFAULT '[]',
  epoch INTEGER NOT NULL DEFAULT 0, token TEXT, claim_by TEXT, claim_until INTEGER, lease_ms INTEGER NOT NULL,
  result TEXT, reason TEXT, block_kind TEXT, require_verified INTEGER NOT NULL DEFAULT 0, idem_key TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state);
CREATE TABLE IF NOT EXISTS local_claims (
  profile TEXT NOT NULL, task_id TEXT NOT NULL, epoch INTEGER NOT NULL, token TEXT NOT NULL, until INTEGER NOT NULL,
  PRIMARY KEY (profile, task_id)
);
CREATE TABLE IF NOT EXISTS events (
  cursor INTEGER PRIMARY KEY, type TEXT NOT NULL, created_at TEXT NOT NULL, actor TEXT, message_id TEXT,
  channel TEXT, re TEXT, payload TEXT NOT NULL, message TEXT
);
CREATE INDEX IF NOT EXISTS events_message ON events(message_id);
CREATE TABLE IF NOT EXISTS schemas (
  name TEXT NOT NULL, version INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (name, version)
);
CREATE TABLE IF NOT EXISTS watchers (id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, failure_card TEXT);
CREATE TABLE IF NOT EXISTS runner (name TEXT PRIMARY KEY, holder TEXT NOT NULL, until INTEGER NOT NULL);
`;

// Each entry moves a board store from version i + 1 to i + 2. Version 2: shared tasks. A task row keeps its kind
// (participation), its max (max_part, null for none), its completion rule, blind and its round; a single task keeps the
// defaults, so every task of a version 1 store reads as the single task it was. A participation is the held claim of one
// actor on a shared task (its token only as a hash); a result belongs to a round. participations_lapse finds the lapses
// of the store in until order. hidden_replies records each reply that a blind result wrote: it is shown only to its
// task's owner profile, its author profile and user (R-SHARE-15, ruling R2).
const BOARD_MIGRATIONS = [
  `
ALTER TABLE tasks ADD COLUMN participation TEXT NOT NULL DEFAULT 'single';
ALTER TABLE tasks ADD COLUMN max_part INTEGER;
ALTER TABLE tasks ADD COLUMN completion TEXT;
ALTER TABLE tasks ADD COLUMN blind INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN round INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS participations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, by_actor TEXT NOT NULL, epoch INTEGER NOT NULL,
  token_hash TEXT, at INTEGER NOT NULL, until INTEGER NOT NULL, lease_ms INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS participations_task ON participations(task, active, seq);
CREATE INDEX IF NOT EXISTS participations_lapse ON participations(until, seq) WHERE active = 1;
CREATE TABLE IF NOT EXISTS results (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, round INTEGER NOT NULL, by_actor TEXT NOT NULL,
  epoch INTEGER NOT NULL, at INTEGER NOT NULL, outcome TEXT NOT NULL, result TEXT, reason TEXT
);
CREATE INDEX IF NOT EXISTS results_task ON results(task, round, seq);
CREATE TABLE IF NOT EXISTS hidden_replies (id TEXT PRIMARY KEY, root TEXT NOT NULL, owner TEXT NOT NULL, author TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hidden_replies_root ON hidden_replies(root);
`,
];

// Creates a new board store, or moves an older one to BOARD_SCHEMA_VERSION, inside the caller's transaction.
export function migrateBoard(db, from) {
  if (from === 0) db.exec(SCHEMA_SQL);
  for (let v = Math.max(from, 1); v < BOARD_SCHEMA_VERSION; v++) db.exec(BOARD_MIGRATIONS[v - 1]);
  db.exec(`PRAGMA user_version=${BOARD_SCHEMA_VERSION}`);
}

// ---- homes, clock ---------------------------------------------------------------------------------------

// The home holds the board files, the files store, repos.json and watchers.json: WAYSTONE_HOME, else ~/.waystone.
export const waystoneHome = (env) => env.WAYSTONE_HOME || join(env.HOME || homedir(), '.waystone');

// One clock for all of waystone. WAYSTONE_NOW (ISO time or epoch milliseconds) sets this value only, never timer lengths.
export function clock(env = process.env) {
  const raw = env.WAYSTONE_NOW;
  if (raw === undefined || raw === '') return () => Date.now();
  const t = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  if (!Number.isFinite(t)) fail('usage', `WAYSTONE_NOW is not an ISO time or epoch milliseconds: ${JSON.stringify(raw.slice(0, 40))}`, 'unset WAYSTONE_NOW');
  return () => t;
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

// ---- node:sqlite ---------------------------------------------------------------------------------------

let sqlite = null;

async function loadSqlite() {
  if (sqlite) return sqlite;
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) fail('node_too_old', `Node ${process.versions.node} is too old for waystone`, 'Install Node 22.13 or later');
  const orig = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && /SQLite/.test(String(warning))) return undefined;
    return orig.call(process, warning, ...rest);
  };
  try {
    sqlite = await import('node:sqlite');
  } catch (e) {
    fail('sqlite_unavailable', `node:sqlite cannot be loaded (${e.code ?? e.message})`, 'run waystone with a Node that has node:sqlite (22.13 or later) and without --no-experimental-sqlite');
  } finally {
    process.emitWarning = orig;
  }
  return sqlite;
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// A lock another process holds is not a sandbox: the hint says to retry, not to switch to the MCP tools.
const BUSY_HINT = 'another waystone process holds the store; run the command again in a moment';
const isBusy = (e) => /locked|busy/i.test(String(e?.message)) || /BUSY|LOCKED/.test(String(e?.errstr ?? ''));

// journal_mode switches can return SQLITE_BUSY without waiting on the busy handler; retry for a few seconds.
function retryBusy(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (let wait = 2; ;) {
    try { return fn(); } catch (e) {
      if (!isBusy(e) || Date.now() > end) throw e;
      sleepMs(wait);
      wait = Math.min(wait * 2, 50);
    }
  }
}

export class Store {
  constructor(db, file, home, board) {
    this.db = db;
    this.file = file;
    this.home = home;
    this.board = board;
    this.inTx = false;
    this.busyMs = 5000;
    this.stmts = new Map();
    this.maxVersion = SCHEMA_VERSION;
    this.migrate = null;
    this.hasShared = false;
  }

  // Whether this store has the tables of shared tasks (a board store at version 2 or later). Another process may move
  // the store to version 2 at any time, so a no is read again on each call; a yes stays, as no version goes back.
  shared() {
    if (!this.hasShared) this.hasShared = this.maxVersion >= 2 && this.userVersion() >= 2;
    return this.hasShared;
  }

  stmt(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }

  get(sql, ...p) { const r = this.stmt(sql).get(...p); return r === undefined ? null : { ...r }; }
  all(sql, ...p) { return this.stmt(sql).all(...p).map((r) => ({ ...r })); }
  run(sql, ...p) { return this.stmt(sql).run(...p); }
  dataVersion() { return this.db.prepare('PRAGMA data_version').get().data_version; }

  userVersion() { return this.db.prepare('PRAGMA user_version').get().user_version; }
  assertVersion() {
    const v = this.userVersion();
    if (v > this.maxVersion) fail('store_too_new', `the store is schema version ${v}; this waystone knows ${this.maxVersion}`, 'Update waystone and restart the session');
  }

  // A write for work that has a next chance (the watcher's lease renewal): it never waits on a lock another process holds, so it
  // cannot stall the event loop for the busy time. Returns false when the store was busy.
  tryTx(fn) {
    const was = this.busyMs;
    this.busyMs = 0;
    this.db.exec('PRAGMA busy_timeout=0');
    try { this.tx(fn); return true; } catch (e) {
      if (e.code === 'store_unwritable') return false;
      throw e;
    } finally {
      this.busyMs = was;
      this.db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(was))}`);
    }
  }

  // One write: BEGIN IMMEDIATE, re-read user_version, run fn, COMMIT. Nothing slow runs inside fn.
  tx(fn) {
    if (this.inTx) return fn();
    try {
      retryBusy(() => this.db.exec('BEGIN IMMEDIATE'), this.busyMs);
    } catch (e) {
      if (isBusy(e)) fail('store_unwritable', `the store is busy: ${e.message}`, BUSY_HINT);
      throw e;
    }
    this.inTx = true;
    try {
      this.assertVersion();
      if (this.migrate) this.migrate();
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }
}

// Open (and on first use create) the store of one board. Returns null when create is false and there is no file.
export async function openStore({ env = process.env, board, ensure = false, create = true, busyMs = 5000 } = {}) {
  const name = board || env.WAYSTONE_BOARD || DEFAULT_BOARD;
  if (!BOARD_RE.test(name)) fail('usage', `invalid board name ${JSON.stringify(name.slice(0, 80))}`, 'a board name matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  const home = waystoneHome(env);
  const file = join(home, `${name}.db`);
  if (!existsSync(file)) {
    if (!create) return null;
    if (name !== DEFAULT_BOARD && !ensure) fail('board_not_found', `no board named ${name}`, 'Add --ensure to create it');
  }
  const { DatabaseSync } = await loadSqlite();
  let db;
  try {
    ensureDir(home);
    // Create the file private before SQLite opens it; SQLite gives -wal and -shm the same mode.
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyMs))}`);
    retryBusy(() => db.exec('PRAGMA journal_mode=WAL'), busyMs);
  } catch (e) {
    try { db?.close(); } catch { /* not open */ }
    if (e.code === 'WAYSTONE' || e.exit) throw e;
    fail('store_unwritable', `cannot open the store ${file}: ${e.code ?? e.message}`, isBusy(e) ? BUSY_HINT : 'use the waystone MCP tools');
  }
  const store = new Store(db, file, home, name);
  store.busyMs = busyMs;
  store.maxVersion = BOARD_SCHEMA_VERSION;
  try {
    store.assertVersion();
    // A new store is created at the current version. An older one moves in its first write's transaction (ruling R4).
    if (store.userVersion() === 0) {
      store.tx(() => { if (store.userVersion() === 0) migrateBoard(db, 0); });
    }
    store.migrate = () => { const v = store.userVersion(); if (v < BOARD_SCHEMA_VERSION) migrateBoard(db, v); };
  } catch (e) {
    store.close();
    if (e.exit) throw e;
    fail('store_unwritable', `cannot write the store ${file}: ${e.message}`, isBusy(e) ? BUSY_HINT : 'use the waystone MCP tools');
  }
  return store;
}

// ---- private stores that are not boards ------------------------------------------------------------------------

// node:sqlite loaded synchronously with process.getBuiltinModule (Node 22.3 and later), for the per-server stores of
// routing (outbox.mjs), whose opener is synchronous. The same filter drops only the SQLite ExperimentalWarning.
export function loadSqliteSync() {
  if (sqlite) return sqlite;
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) fail('node_too_old', `Node ${process.versions.node} is too old for waystone`, 'Install Node 22.13 or later');
  const orig = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && /SQLite/.test(String(warning))) return undefined;
    return orig.call(process, warning, ...rest);
  };
  try {
    sqlite = process.getBuiltinModule('node:sqlite') ?? null;
    if (!sqlite) throw new Error('no node:sqlite');
  } catch (e) {
    fail('sqlite_unavailable', `node:sqlite cannot be loaded (${e.code ?? e.message})`, 'run waystone with a Node that has node:sqlite (22.13 or later) and without --no-experimental-sqlite');
  } finally {
    process.emitWarning = orig;
  }
  return sqlite;
}

// Open a private SQLite file that is not a board: its directory 0700, the file 0600, WAL, and `schema` run once (user_version
// 0 to SCHEMA_VERSION). Returns a Store whose board is `name`. Errors name `name`, never the path's owner data.
export function openPrivateStore(dir, file, name, schema, { busyMs = 5000 } = {}) {
  const { DatabaseSync } = loadSqliteSync();
  let db;
  try {
    ensureDir(dir);
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyMs))}`);
    retryBusy(() => db.exec('PRAGMA journal_mode=WAL'), busyMs);
  } catch (e) {
    try { db?.close(); } catch { /* not open */ }
    if (e.exit) throw e;
    throw keepErrcode(e, new WaystoneError('store_unwritable', `cannot open the store of ${name}: ${e.code ?? 'error'}`, isBusy(e) ? BUSY_HINT : 'check the permissions of the waystone home'));
  }
  const store = new Store(db, file, dir, name);
  store.busyMs = busyMs;
  try {
    store.assertVersion();
    if (store.userVersion() === 0) store.tx(() => { if (store.userVersion() === 0) { db.exec(schema); db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`); } });
  } catch (e) {
    store.close();
    if (e.exit) throw e;
    throw keepErrcode(e, new WaystoneError('store_unwritable', `cannot write the store of ${name}`, isBusy(e) ? BUSY_HINT : 'check the permissions of the waystone home'));
  }
  return store;
}

// Follow-up A9: the wrapped error keeps node:sqlite's result code, so a caller can tell a busy file (5), a corrupt one
// (11) or one that is not a database (26) from a plain write failure.
function keepErrcode(cause, err) {
  if (Number.isInteger(cause?.errcode)) err.errcode = cause.errcode;
  return err;
}
