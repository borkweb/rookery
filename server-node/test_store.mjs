// test_store.mjs — tokens at rest (S-4, R-CLAIM-4, R-IDEM-9), the store's file modes, the migrations, and the
// admin command that writes the configuration (S-5).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { run as admin } from './admin.mjs';
import { checkConfig, loadConfig } from './lib/config.mjs';
import { labelsOf } from './lib/labels.mjs';
import { MIGRATIONS, StartError, Store, STORE_VERSION, TEST_MARKER } from './lib/store.mjs';
import { client, CONTROL, PROBE, productionConfig, scratchDir, spawnServer, start, testModeConfig, TOKENS } from './testkit.mjs';

const files = (db) => [db, `${db}-wal`, `${db}-shm`].filter((f) => existsSync(f));

// Runs fn with a scratch folder, and removes the folder however fn ends (B1R-13).
async function withDir(fn) {
  const { dir, cleanup } = scratchDir();
  try {
    return await fn(dir);
  } finally {
    cleanup();
  }
}

describe('tokens at rest', () => {
  test('S-4: the store holds no raw bearer or control token, and its files are readable by the owner only', () => withDir(async (dir) => {
    const cfg = testModeConfig(dir);
    const s = await start(cfg);
    const check = () => {
      const found = files(cfg.store);
      assert.ok(found.length >= 1);
      for (const f of found) {
        const bytes = readFileSync(f);
        for (const t of [CONTROL, ...Object.values(TOKENS)]) assert.ok(!bytes.includes(t), `${t} in ${f}`);
        assert.equal(statSync(f).mode & 0o077, 0, `${f} mode ${(statSync(f).mode & 0o777).toString(8)}`);
      }
    };
    try {
      await s.reset();
      await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'k', body: { channel: 'x', text: 'hello' } });
      check(); // while the server runs, with the WAL in place
    } finally {
      await s.close();
    }
    check();
  }));
});

describe('the store', () => {
  test('B1R-15: the umask covers only the store file; the process umask is unchanged after a start', () => withDir(async (dir) => {
    const before = process.umask(0o022);
    const s = await start(testModeConfig(dir));
    try {
      assert.equal(process.umask(), 0o022);
      assert.equal(statSync(join(dir, 'test.db')).mode & 0o077, 0);
    } finally {
      await s.close();
      process.umask(before);
    }
  }));

  test('B1R-6, R2-3: commits are synchronous = FULL, with fullfsync for macOS', () => withDir(async (dir) => {
    const s = await start(testModeConfig(dir));
    try {
      assert.equal(Number(s.app.store.get('PRAGMA synchronous').synchronous), 2);
      assert.equal(Number(s.app.store.get('PRAGMA fullfsync').fullfsync), 1);
    } finally {
      await s.close();
    }
  }));

  test('B1R-5: a second server on the same store exits non-zero and says the store is in use', () => withDir(async (dir) => {
    const cfg = productionConfig(dir);
    const first = await spawnServer(cfg, join(dir, 'a.json'));
    try {
      const e = await spawnServer(cfg, join(dir, 'b.json')).then(async (srv) => { await srv.stop(); return null; }, (x) => x);
      assert.ok(e, 'the second server started');
      assert.notEqual(e.code, 0);
      assert.match(e.stderr, /in use by another process/);
      assert.equal((await client(first.url)('GET', '/boards', { token: PROBE })).status, 200);
    } finally {
      await first.stop();
    }
  }));

  test('B1R-5: the lock holds after a test-mode restart, which writes nothing at start', () => withDir(async (dir) => {
    const cfg = testModeConfig(dir);
    await (await spawnServer(cfg, join(dir, 'a.json'))).stop();
    const again = await spawnServer(cfg, join(dir, 'b.json'));
    try {
      const e = await spawnServer(cfg, join(dir, 'c.json')).then(async (srv) => { await srv.stop(); return null; }, (x) => x);
      assert.ok(e, 'the second server started');
      assert.notEqual(e.code, 0);
      assert.match(e.stderr, /in use by another process/);
    } finally {
      await again.stop();
    }
  }));

  test('B1R-15: a config with the reserved proof origins ci or runner is refused', () => {
    for (const origins of [['server', 'ci'], ['server', 'runner']]) {
      assert.throws(() => checkConfig({ serverName: 'x', proofPolicy: { origins } }), /reserved for later contract versions/);
    }
    assert.equal(checkConfig({ serverName: 'x', proofPolicy: { origins: ['server', 'client'] } }).proofPolicy.origins.length, 2);
  });

  test('a store written by a newer server (user_version above this server\'s migrations) is refused at start, and left as it was', () => withDir(async (dir) => {
    const cfg = productionConfig(dir);
    await (await spawnServer(cfg, join(dir, 'a.json'))).stop();
    let db = new DatabaseSync(cfg.store);
    db.exec('PRAGMA user_version = 99');
    db.close();
    const e = await spawnServer(cfg, join(dir, 'b.json')).then(async (srv) => { await srv.stop(); return null; }, (x) => x);
    assert.ok(e, 'the server started');
    assert.notEqual(e.code, 0);
    assert.match(e.stderr, new RegExp(`store version 99, newer than this server's ${STORE_VERSION}`));
    db = new DatabaseSync(cfg.store);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 99);
    db.close();
  }));

  test('a B2 store (version 3) moves its message labels into label rows, in their order, and drops messages.labels', () => withDir(async (dir) => {
    const path = join(dir, 'b2.db');
    const db = new DatabaseSync(path);
    MIGRATIONS.slice(0, 3).forEach((m) => db.exec(m));
    db.prepare("INSERT INTO store_meta (key, value) VALUES ('test_marker', ?)").run(TEST_MARKER);
    db.exec('PRAGMA user_version = 3');
    const add = db.prepare("INSERT INTO messages (id, board, channel, text, by, labels, created_at) VALUES (?, 'alpha', 'c', 't', 'alice', ?, 0)");
    add.run('msg_00000000000a', JSON.stringify({ b: '2', a: '1', c: 'p', 9: 'n' }));
    add.run('msg_00000000000b', JSON.stringify({ a: '1' }));
    add.run('msg_00000000000c', '{}');
    db.close();
    const store = new Store(path, { testMode: true });
    try {
      assert.equal(Number(store.get('PRAGMA user_version').user_version), STORE_VERSION);
      const seq = (id) => store.get('SELECT seq FROM messages WHERE id = ?', id).seq;
      assert.deepEqual(Object.entries(labelsOf(store, seq('msg_00000000000a'))), [['9', 'n'], ['b', '2'], ['a', '1'], ['c', 'p']]);
      assert.deepEqual(labelsOf(store, seq('msg_00000000000b')), { a: '1' });
      assert.deepEqual(labelsOf(store, seq('msg_00000000000c')), {});
      assert.equal(Number(store.get('SELECT COUNT(*) AS n FROM label_values').n), 4, 'a:1 is stored once');
      assert.equal(store.all('PRAGMA table_info(messages)').some((c) => c.name === 'labels'), false);
    } finally {
      store.close();
    }
  }));

  test('a B3 store (version 4) gains the link tables and the folded text of every message, as R-MSG-10 folds it', () => withDir(async (dir) => {
    const path = join(dir, 'b3.db');
    const db = new DatabaseSync(path);
    db.function('waystone_fold', (t) => t);
    MIGRATIONS.slice(0, 4).forEach((m) => db.exec(m));
    db.prepare("INSERT INTO store_meta (key, value) VALUES ('test_marker', ?)").run(TEST_MARKER);
    db.exec('PRAGMA user_version = 4');
    const add = db.prepare("INSERT INTO messages (id, board, channel, text, by, created_at) VALUES (?, 'alpha', 'c', ?, 'alice', 0)");
    add.run('msg_00000000000a', 'Straße ΣΑΣ');
    add.run('msg_00000000000b', '');
    db.close();
    const store = new Store(path, { testMode: true });
    try {
      assert.equal(Number(store.get('PRAGMA user_version').user_version), STORE_VERSION);
      const fold = (id) => store.get('SELECT text_fold FROM messages WHERE id = ?', id).text_fold;
      assert.equal(fold('msg_00000000000a'), 'straße σασ', 'simple folding: ß stays, every sigma folds to σ');
      assert.equal(fold('msg_00000000000b'), '');
      for (const t of ['links', 'link_notices', 'moved']) assert.ok(store.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", t), t);
    } finally {
      store.close();
    }
  }));

  test('S27, R-SHARE-2: a store before W4 (version 8) gains the shared-task tables, and keeps its tasks, their claims and the held-claim records; each old task reads as a single task', () => withDir(async (dir) => {
    const path = join(dir, 'pre-w4.db');
    const db = new DatabaseSync(path);
    db.function('waystone_fold', (t) => t);
    MIGRATIONS.slice(0, 8).forEach((m) => db.exec(m));
    db.prepare("INSERT INTO store_meta (key, value) VALUES ('test_marker', ?)").run(TEST_MARKER);
    db.exec('PRAGMA user_version = 8');
    const msg = db.prepare("INSERT INTO messages (id, board, channel, text, text_fold, by, created_at) VALUES (?, 'alpha', 'q', 't', 't', 'alice', 0)");
    msg.run('msg_00000000000a');
    msg.run('msg_00000000000b');
    db.prepare(`INSERT INTO tasks (id, board, state, owner, owner_person, lease_ms, epoch, claim_by, claim_until, claim_lease_ms, token_hash)
      VALUES ('msg_00000000000a', 'alpha', 'claimed', 'alice', 'alice', 1800000, 3, 'bob', 9999999999999, 1800000, 'h'), ('msg_00000000000b', 'alpha', 'ready', 'alice', 'alice', 1800000, 0, NULL, NULL, NULL, NULL)`).run();
    db.prepare("INSERT INTO held_claims (actor, task, epoch, token_hash) VALUES ('bob', 'msg_00000000000a', 3, 'h')").run();
    db.close();
    const store = new Store(path, { testMode: true });
    try {
      assert.equal(Number(store.get('PRAGMA user_version').user_version), STORE_VERSION);
      assert.deepEqual(store.all('SELECT id, state, epoch, claim_by, participation, max_part, completion, blind, round FROM tasks ORDER BY id').map((r) => ({ ...r })), [
        { id: 'msg_00000000000a', state: 'claimed', epoch: 3, claim_by: 'bob', participation: 'single', max_part: null, completion: null, blind: 0, round: 0 },
        { id: 'msg_00000000000b', state: 'ready', epoch: 0, claim_by: null, participation: 'single', max_part: null, completion: null, blind: 0, round: 0 },
      ]);
      assert.deepEqual({ ...store.get('SELECT actor, epoch FROM held_claims WHERE task = ?', 'msg_00000000000a') }, { actor: 'bob', epoch: 3 });
      for (const table of ['participations', 'results', 'hidden_replies']) assert.equal(Number(store.get(`SELECT COUNT(*) AS n FROM ${table}`).n), 0, table);
      assert.ok(store.all('PRAGMA table_info(idem)').some((c) => c.name === 'epoch'));
      assert.ok(store.get("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'tasks_ready_single'"));
    } finally {
      store.close();
    }
  }));

  test('a store at version 4 without the label tables (written by an earlier B3 build) is refused at start, and the message names the cause', () => withDir(async (dir) => {
    const path = join(dir, 'early-b3.db');
    new Store(path, { testMode: true }).close();
    const db = new DatabaseSync(path);
    db.exec('DROP TABLE message_labels; DROP TABLE label_values; PRAGMA user_version = 4');
    db.close();
    assert.throws(() => new Store(path, { testMode: true }), (e) => e instanceof StartError && /store version 4 but has no message_labels table/.test(e.message) && /start a new store/.test(e.message));
  }));

  test('a checkpoint after a dropped token that does not finish is logged, does not fail the write, and is retried by the next write', () => withDir(async (dir) => {
    const store = new Store(join(dir, 'ckpt.db'), { testMode: true });
    const logged = [];
    const write = process.stderr.write;
    process.stderr.write = (s) => { logged.push(String(s)); return true; };
    try {
      store.walCheckpoint = () => ({ busy: 1, log: 3, checkpointed: 0 });
      assert.equal(store.write(() => { store.dropsToken(); store.setMeta('k', '1'); return 'done'; }), 'done');
      assert.equal(store.meta('k'), '1', 'the write took effect');
      assert.equal(store.scrub, true, 'the mark stays');
      assert.match(logged.join(''), /server-node: the checkpoint after a dropped claim token did not finish .*the next write retries it/);
      assert.throws(() => store.write(() => { throw new Error('rolled back'); }), /rolled back/);
      assert.equal(store.scrub, true, 'a rollback keeps a mark from an earlier commit');
      delete store.walCheckpoint;
      store.write(() => store.setMeta('k', '2'));
      assert.equal(store.scrub, false, 'the next write ran the checkpoint');
      assert.throws(() => store.write(() => { store.dropsToken(); throw new Error('rolled back'); }), /rolled back/);
      assert.equal(store.scrub, false, 'a mark from a transaction that rolls back is undone with it');
    } finally {
      process.stderr.write = write;
      store.close();
    }
  }));

  test('a delete or a purge finds the file references of a message through an index, not a scan of file_refs', () => withDir(async (dir) => {
    const s = await start(testModeConfig(dir));
    try {
      const plan = (sql) => s.app.store.all(`EXPLAIN QUERY PLAN ${sql}`, 'm').map((r) => r.detail).join('; ');
      assert.match(plan('DELETE FROM file_refs WHERE message_id = ?'), /USING (COVERING )?INDEX file_refs_message/);
      assert.match(plan('DELETE FROM file_refs WHERE message_id IN (SELECT id FROM messages WHERE board = ?)'), /file_refs USING (COVERING )?INDEX file_refs_message/);
    } finally {
      await s.close();
    }
  }));
});

describe('a board that leaves the config (B1R-4)', () => {
  test('B1R-4: dropping a board that holds messages stops the start; remove-board --purge deletes them, so a new grantee sees nothing, the IDs stay retired and older cursors expire', () => withDir(async (dir) => {
    const file = join(dir, 'server.json');
    const say = () => {};
    const tokens = { alice: 'alice-token-000000000001', bob: 'bob-token-000000000001' };
    admin(['init', '--config', file, '--server-name', 'acme', '--store', 'acme.db'], say);
    for (const [person, token] of Object.entries(tokens)) {
      admin(['add-person', '--config', file, '--person', person], say);
      admin(['add-token', '--config', file, '--person', person, '--token', '-'], say, { stdin: () => `${token}\n` });
    }
    admin(['add-board', '--config', file, '--board', 'x', '--team', 'x'], say);
    admin(['grant', '--config', file, '--board', 'x', '--person', 'alice', '--perms', 'read,write'], say);
    admin(['add-board', '--config', file, '--board', 'y', '--team', 'y'], say);
    admin(['grant', '--config', file, '--board', 'y', '--person', 'alice', '--perms', 'read,write'], say);
    const cfg = () => JSON.parse(readFileSync(file, 'utf8'));
    const srv = async () => spawnServer({ ...cfg(), store: join(dir, 'acme.db') }, join(dir, 'start.json'));
    // 1. alice syncs x and y from the start, then posts to x and to y.
    let s = await srv();
    let id;
    let synced;
    try {
      const req = client(s.url);
      synced = (await req('GET', '/events?boards=x,y', { token: tokens.alice })).body.cursor;
      const p = await req('POST', '/boards/x/messages', { token: tokens.alice, body: { channel: 'notes', text: 'alice private note' } });
      assert.equal(p.status, 201);
      id = p.body.message.id;
      assert.equal((await req('POST', '/boards/y/messages', { token: tokens.alice, body: { channel: 'notes', text: 'y one' } })).status, 201);
    } finally {
      await s.stop();
    }
    // 2. A config without x is refused, and the error names the board.
    const without = cfg();
    without.boards = without.boards.filter((b) => b.name !== 'x');
    writeFileSync(file, JSON.stringify(without));
    const e = await srv().then(async (x) => { await x.stop(); return null; }, (x) => x);
    assert.ok(e, 'the server started without board x');
    assert.notEqual(e.code, 0);
    assert.match(e.stderr, /drops board x, which still holds messages/);
    // remove-board without --purge refuses too; with --purge it deletes the board's rows.
    assert.throws(() => admin(['remove-board', 'x', '--config', file], say), /--purge/);
    const out = [];
    admin(['remove-board', 'x', '--config', file, '--purge'], (l) => out.push(l));
    // The refused start changed nothing, so alice's two grants on x are still in the store.
    assert.match(out.join(''), /purged board x: 1 messages, 1 events, 0 idempotency records, 2 grants/);
    // 3. The start without x now works; 4. x comes back with bob only, and holds nothing.
    s = await srv();
    await s.stop();
    admin(['add-board', '--config', file, '--board', 'x', '--team', 'x'], say);
    admin(['grant', '--config', file, '--board', 'x', '--person', 'bob', '--perms', 'read,write'], say);
    s = await srv();
    try {
      const req = client(s.url);
      const read = await req('GET', `/boards/x/messages/${id}`, { token: tokens.bob });
      assert.deepEqual([read.status, read.body.reason], [404, 'message_not_found']);
      // R-EVT-13 (R2-1): the purge raised the watermark to its last event, so a cursor from before the purge, or a
      // pull from the start, gets 410 and its client reads its boards again; nothing answers from the rows that remain.
      const old = await req('GET', `/events?boards=y&after=${synced}`, { token: tokens.alice });
      assert.deepEqual([old.status, old.body.reason, old.body.events?.map((e) => e.message?.text)], [410, 'cursor_expired', undefined]);
      const evs = await req('GET', '/events?boards=x', { token: tokens.bob });
      assert.deepEqual([evs.status, evs.body.reason], [410, 'cursor_expired']);
      const head = (await req('GET', '/events/head', { token: tokens.alice })).body.cursor;
      const now = await req('GET', `/events?boards=y&after=${head}`, { token: tokens.alice });
      assert.deepEqual([now.status, now.body.events], [200, []]);
      // R-ID-1: a purged message ID stays unusable forever, so bob cannot propose it again.
      const again = await req('POST', '/boards/x/messages', { token: tokens.bob, body: { id, channel: 'notes', text: 'reuse' } });
      assert.deepEqual([again.status, again.body.reason], [409, 'message_exists']);
      const fresh = await req('POST', '/boards/x/messages', { token: tokens.bob, body: { channel: 'notes', text: 'new' } });
      assert.equal(fresh.status, 201);
    } finally {
      await s.stop();
    }
  }));
});

describe('admin.mjs', () => {
  test('S-5, R-AUTH-5, R-PERM-1, B1R-11: init, add-person, add-token, add-board, grant and set-control-token write a config the server starts with', () => withDir(async (dir) => {
    const file = join(dir, 'server.json');
    const out = [];
    const say = (s) => out.push(s);
    admin(['init', '--config', file, '--server-name', 'acme', '--store', 'acme.db'], say);
    admin(['add-person', '--config', file, '--person', 'probe', '--display-name', 'The Probe'], say);
    // B1R-11: --token - reads the token from standard input, without its line break.
    admin(['add-token', '--config', file, '--person', 'probe', '--token', '-'], say, { stdin: () => `${PROBE}\n` });
    admin(['add-person', '--config', file, '--person', 'erin'], say);
    admin(['add-token', '--config', file, '--person', 'erin'], say);
    const erinToken = out.at(-1).trim().split('\n').at(-1);
    admin(['add-board', '--config', file, '--board', 'ops', '--team', 'ops', '--title', 'Ops'], say);
    admin(['grant', '--config', file, '--board', 'ops', '--person', '*', '--perms', 'read'], say);
    admin(['grant', '--config', file, '--board', 'ops', '--person', 'erin', '--perms', 'write,claim'], say);
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(PROBE) && !text.includes(erinToken), 'a raw token is in the config');
    assert.equal(statSync(file).mode & 0o077, 0);
    assert.throws(() => admin(['set-control-token', '--config', file, '--token', 'too-short'], say), /at least 32/);
    assert.throws(() => admin(['grant', '--config', file, '--board', 'ops', '--person', 'erin', '--perms', 'fly'], say), /--perms/);
    assert.throws(() => admin(['add-token', '--config', file, '--person', 'probe', '--token', PROBE], say), /already in use/);
    const cfg = loadConfig(file);
    assert.equal(cfg.store, join(dir, 'acme.db'));
    const srv = await spawnServer(JSON.parse(text), join(dir, 'copy.json')).catch((e) => { throw e; });
    try {
      const req = client(srv.url);
      const me = await req('GET', '/me', { token: PROBE });
      assert.deepEqual(me.body, { person: 'probe', agent: null, actor: 'probe', step: 'none', displayName: 'The Probe' });
      const boards = await req('GET', '/boards', { token: erinToken });
      assert.deepEqual(boards.body, { server: 'acme', boards: [{ name: 'ops', ref: 'acme:ops', title: 'Ops', team: 'ops', permissions: { read: true, write: true, claim: true, resolve: false, manage: false } }] });
    } finally {
      await srv.stop();
    }
  }));

  test('S-5, B1R-11: set-control-token reads the token from standard input, stores the hash and the length; a test-mode start accepts that token under /test/', () => withDir(async (dir) => {
    const file = join(dir, 'tm.json');
    admin(['init', '--config', file, '--server-name', 'test', '--test-mode'], () => {});
    admin(['set-control-token', '--config', file, '--token', '-'], () => {}, { stdin: () => `${CONTROL}\n` });
    assert.ok(!readFileSync(file, 'utf8').includes(CONTROL));
    const srv = await spawnServer(JSON.parse(readFileSync(file, 'utf8')), join(dir, 'copy.json'));
    try {
      const r = await client(srv.url)('GET', '/test/clock', { token: CONTROL });
      assert.equal(r.status, 200);
    } finally {
      await srv.stop();
    }
  }));
});
