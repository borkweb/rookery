// store.mjs — the server's SQLite store, through node:sqlite. Only this module opens the database.
//
// One process holds one connection, and that connection holds the store's lock from start to exit (locking_mode
// EXCLUSIVE), so a second process on the same file cannot start (B1R-5). Every write runs as one synchronous
// BEGIN IMMEDIATE transaction with no await inside it, so a write's checks and its changes are one atomic step, and
// writes commit in the order the event loop runs them.
//
// Migrations are an ordered list keyed by PRAGMA user_version. Later parts add tables with new entries; they never
// change an applied one.
import { chmodSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { simpleFold } from '../../client/lib/casefold.mjs';
import { ApiError } from './errors.mjs';

export const TEST_MARKER = 'waystone-server-node test store';

export const MIGRATIONS = [
  // 1: the core. Persons, tokens, boards and grants; messages; the event log; idempotency records.
  `
  CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE persons (person TEXT PRIMARY KEY, display_name TEXT);
  -- Bearer tokens, as SHA-256 hashes only (R-CLAIM-4's SHOULD, applied to every token).
  CREATE TABLE tokens (hash TEXT PRIMARY KEY, person TEXT NOT NULL);
  CREATE TABLE boards (seq INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, title TEXT NOT NULL, team TEXT NOT NULL, description TEXT);
  -- One row for each permission a person (or '*', every person) holds on a board (R-PERM-1).
  CREATE TABLE grants (board TEXT NOT NULL, person TEXT NOT NULL, perm TEXT NOT NULL, PRIMARY KEY (board, person, perm));
  -- seq is the insertion order that every list uses (R-TIME-5). id is unique on the server, forever (R-ID-1): a moved
  -- message keeps its row and changes board.
  CREATE TABLE messages (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    board TEXT NOT NULL,
    channel TEXT NOT NULL,
    text TEXT NOT NULL,
    re TEXT,
    reply_to TEXT,
    by TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '{}',
    reactions TEXT NOT NULL DEFAULT '{}',
    attachments TEXT NOT NULL DEFAULT '[]',
    blocks TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX messages_board_channel ON messages (board, channel, seq);
  CREATE INDEX messages_re ON messages (re, seq);
  -- The event log: one server-wide order, the commit order (R-EVT-2). pos is the cursor position. message is the
  -- message as stored right after the event (R-EVT-12). root_id and root_status serve id pulls and their stubs
  -- (R-LINK-6): the thread root and its status after the event.
  CREATE TABLE events (
    pos INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    board TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    message_id TEXT,
    root_id TEXT,
    root_status TEXT,
    channel TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    message TEXT
  );
  CREATE INDEX events_root ON events (root_id, pos);
  CREATE INDEX events_message ON events (message_id, pos);
  CREATE INDEX events_board ON events (board, pos);
  -- Idempotency records, scoped by (actor, board, kind, target) (R-IDEM-3). A create keeps the object's ID and the
  -- cursor of its first event; another write keeps its status and body. raw_token holds a claim token only while the
  -- claim lasts (R-IDEM-9).
  CREATE TABLE idem (
    actor TEXT NOT NULL,
    board TEXT NOT NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    object_id TEXT,
    cursor INTEGER,
    status INTEGER,
    body TEXT,
    raw_token TEXT,
    PRIMARY KEY (actor, board, kind, target, key)
  );
  `,
  // 2: the IDs of messages that admin.mjs remove-board --purge deleted. A message ID is never used again (R-ID-1).
  `
  CREATE TABLE purged_ids (id TEXT PRIMARY KEY, board TEXT NOT NULL);
  `,
  // 3: B2. Each board's user schemas (R-SCHEMA-6), and files: the bytes under their SHA-256 (R-FILE-1), each person's
  // own upload of them (R-FILE-3), and the messages that attach them (R-FILE-5). A reference grants read only while its
  // message is on a board the person reads and is not deleted, so the read check joins messages.
  `
  CREATE TABLE schemas (
    board TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    description TEXT NOT NULL,
    definition TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (board, name, version)
  );
  CREATE TABLE files (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, bytes BLOB NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE file_uploads (
    sha256 TEXT NOT NULL,
    person TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (sha256, person)
  );
  CREATE TABLE file_refs (sha256 TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY (sha256, message_id));
  CREATE INDEX file_refs_message ON file_refs (message_id);
  `,
  // 4: B3. Tasks: the task fields of a thread root (R-TASK-1), with the claim's token as a SHA-256 hash only
  // (R-CLAIM-4); each task's needs in their order (R-NEEDS-1), indexed by need so that a completion finds its waiters
  // (R-NEEDS-3); the held-claim records (R-CLAIM-6); the source card keys (R-SOURCE-1). messages.inbox_for is the
  // person an open card waits on (R-INBOX-2), set only while waystone.inbox=open, so the inbox reads one index range.
  // tasks.bad_needs counts a waiting task's needs that are failed or canceled, and task_needs.bad marks them, so the
  // inbox finds stuck tasks (R-INBOX-1) and their failed needs in index ranges instead of reading every need of every
  // waiting task.
  `
  CREATE TABLE tasks (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    board TEXT NOT NULL,
    state TEXT NOT NULL,
    owner TEXT NOT NULL,
    owner_person TEXT NOT NULL,
    for_actor TEXT,
    lease_ms INTEGER NOT NULL,
    result TEXT,
    reason TEXT,
    block_kind TEXT,
    require_verified INTEGER NOT NULL DEFAULT 0,
    epoch INTEGER NOT NULL DEFAULT 0,
    claim_by TEXT,
    claim_until INTEGER,
    claim_lease_ms INTEGER,
    claim_checkout INTEGER NOT NULL DEFAULT 0,
    token_hash TEXT,
    bad_needs INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX tasks_board_state ON tasks (board, state, seq);
  CREATE INDEX tasks_owner_state ON tasks (owner_person, state, seq);
  CREATE INDEX tasks_claims ON tasks (board, claim_until) WHERE claim_by IS NOT NULL;
  CREATE INDEX tasks_stuck ON tasks (owner_person, seq) WHERE state = 'waiting' AND bad_needs > 0;
  CREATE TABLE task_needs (task TEXT NOT NULL, pos INTEGER NOT NULL, need TEXT NOT NULL, bad INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (task, pos));
  CREATE INDEX task_needs_bad ON task_needs (task, pos) WHERE bad = 1;
  CREATE INDEX task_needs_need ON task_needs (need);
  CREATE TABLE held_claims (actor TEXT NOT NULL, task TEXT NOT NULL, epoch INTEGER NOT NULL, token_hash TEXT NOT NULL, PRIMARY KEY (actor, task));
  CREATE INDEX held_claims_task ON held_claims (task);
  CREATE TABLE source_cards (board TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (board, source, ref));
  ALTER TABLE messages ADD COLUMN inbox_for TEXT;
  CREATE INDEX messages_inbox ON messages (inbox_for, seq) WHERE inbox_for IS NOT NULL;
  CREATE INDEX idem_object ON idem (object_id) WHERE raw_token IS NOT NULL;
  -- Labels as rows (labels.mjs): each distinct (key, value) pair once, and one row for each label of each message, in
  -- the order set, so that a label condition is an index probe and a change to one label rewrites one row. The labels
  -- of the messages in a B2 store move here, and messages.labels goes.
  CREATE TABLE label_values (id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (key, value));
  CREATE TABLE message_labels (msg INTEGER NOT NULL, key TEXT NOT NULL, kv INTEGER NOT NULL);
  CREATE UNIQUE INDEX message_labels_key ON message_labels (msg, key);
  CREATE INDEX message_labels_kv ON message_labels (kv, msg);
  INSERT INTO label_values (key, value) SELECT DISTINCT j.key, j.value FROM messages m, json_each(m.labels) j;
  INSERT INTO message_labels (msg, key, kv)
    SELECT m.seq, j.key, v.id FROM messages m, json_each(m.labels) j JOIN label_values v ON v.key = j.key AND v.value = j.value
    ORDER BY m.seq, j.id;
  ALTER TABLE messages DROP COLUMN labels;
  `,
  // 5 (B4): links between messages, their notices, the boards that moved messages left, and the folded text search
  // compares.
  //   links: one row for each person's link of a (from, to) pair (R-LINK-1, DEFAULT D-65), in insertion order (seq,
  //     for backlinks). Its board is the board of from now, so a moved source takes its links along (R-MOVE-1). seen is
  //     the target's status as last recorded by an event, which a notice compares against (R-LINK-7).
  //   link_notices: the open notice of a link, for the link's person. after_msg is the last message seq when the
  //     notice opened or was replaced, which places it among the inbox items (R-INBOX-1).
  //   moved: each board a message moved away from, so the old path answers 409 message_moved (R-MOVE-4).
  //   messages.text_fold: the text under R-MSG-10's simple case folding (waystone_fold, registered by the store), which
  //     search matches with instr (R-SEARCH-1).
  `
  CREATE TABLE links (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    by TEXT NOT NULL,
    person TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen TEXT NOT NULL
  );
  CREATE UNIQUE INDEX links_pair ON links (from_id, to_id, person);
  CREATE INDEX links_from ON links (from_id, seq);
  CREATE INDEX links_to ON links (to_id, seq);
  CREATE TABLE link_notices (
    seq INTEGER PRIMARY KEY,
    link_id TEXT NOT NULL UNIQUE,
    person TEXT NOT NULL,
    previous TEXT NOT NULL,
    after_msg INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX link_notices_person ON link_notices (person, seq);
  CREATE TABLE moved (id TEXT NOT NULL, board TEXT NOT NULL, PRIMARY KEY (id, board));
  ALTER TABLE messages ADD COLUMN text_fold TEXT NOT NULL DEFAULT '';
  UPDATE messages SET text_fold = waystone_fold(text);
  `,
  // 6 (B4): the key that signs page tokens (lib/pages.mjs), so that a token the server never issued, or one of another
  // query, is refused (R-SEARCH-2, R-VIEW-3), across restarts and test resets (store_meta is kept by both).
  `
  INSERT INTO store_meta (key, value) VALUES ('page_key', lower(hex(randomblob(32))));
  `,
  // 7 (B5): the session prefixes that the MCP endpoint issued to each person, so that no two sessions of one person
  // opened within max(maxCheckoutLeaseMs, idempotencyRetentionMs) share a default actor, across restarts too
  // (R-MCP-3). The sessions themselves live in memory (lib/sessions.mjs).
  `
  CREATE TABLE mcp_prefixes (person TEXT NOT NULL, prefix TEXT NOT NULL, opened_at INTEGER NOT NULL, PRIMARY KEY (person, prefix));
  CREATE INDEX mcp_prefixes_opened ON mcp_prefixes (person, opened_at);
  `,
  // 8 (snapshot): the board's undeleted messages in insertion order, so that each page of a board snapshot is one
  // range read of at most limit + 1 rows, however large the board (R-SNAP-1, R-SNAP-2).
  `
  CREATE INDEX messages_board_live ON messages (board, seq) WHERE deleted = 0;
  `,
  // 9 (W4): shared tasks (R-SHARE). A task keeps its participation, max, completion rule, blind flag and round; each
  // participation and each result of a round is a row, so a join, a lapse and a result touch one row, and a view reads
  // at most the cap of 100 of them (D-112). participations_lapse makes the lapses of a board one range read, as
  // tasks_claims does for claims (R-SHARE-11), and tasks_ready_single gives claim-ready the board's ready single tasks
  // only, however many shared tasks are ready (R-SHARE-5). hidden_replies holds each reply written as a result of a
  // blind task, with the two persons who see it (R-SHARE-15); its board and root keep the per-reader counts to index
  // reads. idem.epoch names the participation of a join's record, so that the end of one participation drops only its
  // own raw token (R-IDEM-9, R-SHARE-14).
  `
  ALTER TABLE tasks ADD COLUMN participation TEXT NOT NULL DEFAULT 'single';
  ALTER TABLE tasks ADD COLUMN max_part INTEGER;
  ALTER TABLE tasks ADD COLUMN completion TEXT;
  ALTER TABLE tasks ADD COLUMN blind INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN round INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX tasks_ready_single ON tasks (board, seq) WHERE state = 'ready' AND participation = 'single';
  CREATE TABLE participations (
    seq INTEGER PRIMARY KEY,
    task TEXT NOT NULL,
    board TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    by_actor TEXT NOT NULL,
    until INTEGER NOT NULL,
    lease_ms INTEGER NOT NULL,
    checkout INTEGER NOT NULL DEFAULT 0,
    token_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    UNIQUE (task, epoch)
  );
  CREATE INDEX participations_active ON participations (task, seq) WHERE active = 1;
  CREATE INDEX participations_lapse ON participations (board, until) WHERE active = 1;
  CREATE TABLE results (
    seq INTEGER PRIMARY KEY,
    task TEXT NOT NULL,
    round INTEGER NOT NULL,
    by_actor TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    result TEXT,
    reason TEXT
  );
  CREATE INDEX results_round ON results (task, round, seq);
  CREATE TABLE hidden_replies (
    id TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    board TEXT NOT NULL,
    author_person TEXT NOT NULL,
    owner_person TEXT NOT NULL
  );
  CREATE INDEX hidden_replies_root ON hidden_replies (root);
  CREATE INDEX hidden_replies_board ON hidden_replies (board);
  ALTER TABLE idem ADD COLUMN epoch INTEGER;
  `,
];

// The user_version of a store with every migration applied.
export const STORE_VERSION = MIGRATIONS.length;

export class StartError extends Error {}

// How long a statement waits for a lock that another connection holds. The store's own lock is held from the start,
// so only a start beside another process waits, and then fails.
export const BUSY_TIMEOUT_MS = 250;

const isBusy = (e) => e?.code === 'ERR_SQLITE_ERROR' && (e.errcode === 5 || e.errcode === 6 || /locked|busy/i.test(e.message));

export class Store {
  constructor(path, { testMode }) {
    this.path = path;
    this.statements = new Map();
    this.inTx = false;
    // Set when a committed transaction dropped a raw claim token and its checkpoint has not finished yet.
    this.scrub = false;
    this.rowsRead = 0;
    this.trace = null;
    // The store can hold a raw claim token while its claim lasts (R-IDEM-9), so its file is readable by the server's
    // user only. The umask covers only the creation of the file; SQLite gives the -wal file the mode of the database.
    const umask = process.umask(0o077);
    try {
      this.db = new DatabaseSync(path);
    } finally {
      process.umask(umask);
    }
    this.protect();
    // R-MSG-10's comparison, for migration 5 and for search (R-SEARCH-1).
    this.db.function('waystone_fold', { deterministic: true }, (text) => simpleFold(String(text)));
    try {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      this.db.exec('PRAGMA locking_mode = EXCLUSIVE');
      this.db.exec('PRAGMA journal_mode = WAL');
      // FULL: a commit is on disk before its answer, so a power loss cannot drop an acknowledged write (B1R-6). On
      // macOS, fsync leaves the data in the drive's cache; fullfsync makes SQLite use F_FULLFSYNC there (R2-3). Other
      // systems ignore it.
      this.db.exec('PRAGMA synchronous = FULL');
      this.db.exec('PRAGMA fullfsync = ON');
      // A raw claim token is dropped when its claim ends (R-IDEM-9). secure_delete overwrites the freed bytes with
      // zeros, so the dropped token does not stay in a page's free space.
      this.db.exec('PRAGMA secure_delete = ON');
      // Take the lock now and keep it.
      this.db.exec('BEGIN EXCLUSIVE');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.close();
      if (isBusy(e)) throw new StartError(`refusing to start: the store ${path} is in use by another process (another server, or admin.mjs); run one server for each store`);
      throw e;
    }
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    const holdsData = tables.length > 0;
    const marked = tables.includes('store_meta') && this.db.prepare("SELECT 1 FROM store_meta WHERE key = 'test_marker'").get() !== undefined;
    // R-TEST-10: the store marker is a fence that the data itself keeps.
    if (testMode && holdsData && !marked) {
      this.db.close();
      throw new StartError(`refusing to start in test mode: the store ${path} holds data and has no test marker`);
    }
    if (!testMode && marked) {
      this.db.close();
      throw new StartError(`refusing to start without test mode: the store ${path} has the test marker`);
    }
    this.migrate({ testMode });
    this.protect();
  }

  // The store can hold a raw claim token while its claim lasts (R-IDEM-9), so its files get the protection of a
  // bearer token at rest: readable by the server's user only.
  protect() {
    if (this.path === ':memory:') return;
    for (const f of [this.path, `${this.path}-wal`, `${this.path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  }

  // A test-mode store gets its marker in the transaction of the first migration, so a crash cannot leave the tables
  // without the marker (B1R-14).
  // A store from a newer server is refused, not served: this server does not know the newer tables, so a purge would
  // leave rows behind (a rollback after a later part's start).
  migrate({ testMode }) {
    const have = Number(this.db.prepare('PRAGMA user_version').get().user_version);
    if (have > MIGRATIONS.length) {
      this.db.close();
      throw new StartError(`refusing to start: the store ${this.path} has store version ${have}, newer than this server's ${MIGRATIONS.length}; run the server that wrote it, or a newer one`);
    }
    // Migration 4 gained the label tables during B3, before any release, so a store that an earlier B3 build took to
    // version 4 has neither the tables nor messages.labels. It is refused, not served with an error on every read.
    if (have >= 4 && !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_labels'").get()) {
      this.db.close();
      throw new StartError(`refusing to start: the store ${this.path} is at store version ${have} but has no message_labels table: an earlier B3 build of server-node wrote it before migration 4 gained the label tables; start a new store`);
    }
    for (let v = have; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(MIGRATIONS[v]);
        if (v === 0 && testMode) this.db.prepare("INSERT INTO store_meta (key, value) VALUES ('test_marker', ?)").run(TEST_MARKER);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
  }

  close() {
    this.db.close();
  }

  stmt(sql) {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  // rowsRead counts the rows that get and all return to JavaScript, not the rows SQLite reads to find them; trace,
  // while it is an array, collects each statement with its arguments, so a test can read each statement's query plan.
  // test_work.mjs reads both.
  get(sql, ...args) {
    if (this.trace) this.trace.push([sql, args]);
    const r = this.stmt(sql).get(...args);
    if (r !== undefined) this.rowsRead++;
    return r;
  }

  all(sql, ...args) {
    if (this.trace) this.trace.push([sql, args]);
    const rows = this.stmt(sql).all(...args);
    this.rowsRead += rows.length;
    return rows;
  }

  run(sql, ...args) {
    if (this.trace) this.trace.push([sql, args]);
    return this.stmt(sql).run(...args);
  }

  meta(key, fallback = null) {
    const r = this.get('SELECT value FROM store_meta WHERE key = ?', key);
    return r ? r.value : fallback;
  }

  setMeta(key, value) {
    this.run('INSERT INTO store_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, String(value));
  }

  // The last position the server issued: the cursor of the newest event, or of the last reset.
  head() {
    return Number(this.meta('head', '0'));
  }

  // Runs fn in one write transaction. fn must be synchronous: an await inside it would let another request see a
  // state between its checks and its writes. Returns fn's result after the commit.
  write(fn) {
    return this.tx('BEGIN IMMEDIATE', fn);
  }

  // Runs fn in one read transaction, so every row it reads, the head included, comes from one snapshot (R-EVT-10).
  read(fn) {
    return this.tx('BEGIN', fn);
  }

  tx(begin, fn) {
    if (this.inTx) return fn();
    try {
      this.db.exec(begin);
    } catch (e) {
      throw isBusy(e) ? busyError() : e;
    }
    this.inTx = true;
    // A mark from a transaction that rolls back is undone with it; a mark whose checkpoint did not finish stays.
    const pending = this.scrub;
    let out;
    try {
      out = fn();
      if (out && typeof out.then === 'function') throw new Error('a store transaction must not be async');
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      this.scrub = pending;
      throw isBusy(e) ? busyError() : e;
    } finally {
      this.inTx = false;
    }
    if (this.scrub) this.checkpoint();
    return out;
  }

  // A transaction that dropped a raw claim token marks the store (R-IDEM-9). The token's earlier frames are still in
  // the -wal file, which secure_delete does not overwrite, so the write is followed by a checkpoint that copies the
  // WAL into the database file and truncates the WAL to zero bytes. The connection holds the store's only lock, so no
  // reader can keep the checkpoint from finishing.
  dropsToken() {
    this.scrub = true;
  }

  // Runs after the commit, so it never fails the write: a checkpoint that does not finish is logged, and the mark stays
  // for the next write to retry. It cannot be busy while this connection holds the store's only lock.
  checkpoint() {
    if (this.path === ':memory:') { this.scrub = false; return; }
    const r = this.walCheckpoint();
    if (Number(r.busy) === 0) { this.scrub = false; return; }
    process.stderr.write(`server-node: the checkpoint after a dropped claim token did not finish (${JSON.stringify(r)}); the next write retries it\n`);
  }

  walCheckpoint() {
    return this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  }

  // Whether a board still has rows: messages, events, idempotency records or schemas.
  boardHoldsData(name) {
    return ['messages', 'events', 'idem', 'schemas'].some((t) => this.get(`SELECT 1 FROM ${t} WHERE board = ? LIMIT 1`, name) !== undefined);
  }

  // admin.mjs remove-board --purge: delete a board and everything on it, in one transaction (B1R-4). The deleted
  // messages' IDs stay in purged_ids, so they are never used again (R-ID-1). The watermark rises to the last deleted
  // event, so every older cursor gets 410 and its client reads its boards again, instead of a pull that skips the
  // deleted events in silence (R-EVT-13). Later parts that add tables with a board column add them here.
  purgeBoard(name) {
    return this.write(() => {
      const counts = {};
      const top = this.get('SELECT MAX(pos) AS top FROM events WHERE board = ?', name)?.top;
      if (top !== null && top !== undefined) this.setMeta('watermark', Math.max(Number(this.meta('watermark', '0')), Number(top)));
      this.run('INSERT OR IGNORE INTO purged_ids (id, board) SELECT id, board FROM messages WHERE board = ?', name);
      this.run('DELETE FROM file_refs WHERE message_id IN (SELECT id FROM messages WHERE board = ?)', name);
      this.run('DELETE FROM message_labels WHERE msg IN (SELECT seq FROM messages WHERE board = ?)', name);
      this.run('DELETE FROM label_values WHERE NOT EXISTS (SELECT 1 FROM message_labels WHERE kv = label_values.id)');
      this.run('DELETE FROM held_claims WHERE task IN (SELECT id FROM tasks WHERE board = ?)', name);
      // Links from or to the board's messages go, with their notices; so do the board's moved-away records.
      const gone = 'SELECT id FROM messages WHERE board = ?';
      this.run(`DELETE FROM link_notices WHERE link_id IN (SELECT id FROM links WHERE from_id IN (${gone}) OR to_id IN (${gone}))`, name, name);
      this.run(`DELETE FROM links WHERE from_id IN (${gone}) OR to_id IN (${gone})`, name, name);
      this.run(`DELETE FROM moved WHERE board = ? OR id IN (${gone})`, name, name);
      this.run('DELETE FROM task_needs WHERE task IN (SELECT id FROM tasks WHERE board = ?)', name);
      // A shared task's participations and results, and the board's hidden replies (R-SHARE).
      for (const t of ['participations', 'results']) this.run(`DELETE FROM ${t} WHERE task IN (SELECT id FROM tasks WHERE board = ?)`, name);
      this.run(`DELETE FROM hidden_replies WHERE id IN (${gone})`, name);
      for (const t of ['tasks', 'source_cards']) this.run(`DELETE FROM ${t} WHERE board = ?`, name);
      // The board's idempotency records go, with any raw claim token in them.
      this.dropsToken();
      for (const t of ['messages', 'events', 'idem', 'schemas', 'grants']) counts[t] = Number(this.run(`DELETE FROM ${t} WHERE board = ?`, name).changes);
      counts.boards = Number(this.run('DELETE FROM boards WHERE name = ?', name).changes);
      return counts;
    });
  }

  // POST /test/reset: delete every row of every table except the store's own meta (R-TEST-4).
  clearAll() {
    const tables = this.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'store_meta'").map((r) => r.name);
    for (const t of tables) this.db.exec(`DELETE FROM "${t}"`);
    this.dropsToken();
  }
}

function busyError() {
  const e = new ApiError('unavailable', 'the store is busy', 'retry in a moment');
  e.headers['Retry-After'] = '1';
  return e;
}
