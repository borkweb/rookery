// test_store.mjs — tokens at rest (S-4, R-CLAIM-4, R-IDEM-9), the store's file modes, the migrations, and the
// admin command that writes the configuration (S-5).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { run as admin } from './admin.mjs';
import { loadConfig } from './lib/config.mjs';
import { CONTROL, PROBE, scratchDir, spawnServer, start, testModeConfig, TOKENS } from './testkit.mjs';
import { client } from './testkit.mjs';

const files = (db) => [db, `${db}-wal`, `${db}-shm`].filter((f) => existsSync(f));

describe('tokens at rest', () => {
  test('S-4: the store holds no raw bearer or control token, and its files are readable by the owner only', async () => {
    const { dir, cleanup } = scratchDir();
    const cfg = testModeConfig(dir);
    const s = await start(cfg);
    await s.reset();
    await s.req('POST', '/boards/alpha/messages', { person: 'alice', key: 'k', body: { channel: 'x', text: 'hello' } });
    const check = () => {
      const found = files(cfg.store);
      assert.ok(found.length >= 1);
      for (const f of found) {
        const bytes = readFileSync(f);
        for (const t of [CONTROL, ...Object.values(TOKENS)]) assert.ok(!bytes.includes(t), `${t} in ${f}`);
        assert.equal(statSync(f).mode & 0o077, 0, `${f} mode ${(statSync(f).mode & 0o777).toString(8)}`);
      }
    };
    check(); // while the server runs, with the WAL in place
    await s.close();
    check();
    cleanup();
  });
});

describe('admin.mjs', () => {
  test('S-5, R-AUTH-5, R-PERM-1: init, add-person, add-token, add-board, grant and set-control-token write a config the server starts with', async () => {
    const { dir, cleanup } = scratchDir();
    const file = join(dir, 'server.json');
    const out = [];
    const say = (s) => out.push(s);
    admin(['init', '--config', file, '--server-name', 'acme', '--store', 'acme.db'], say);
    admin(['add-person', '--config', file, '--person', 'probe', '--display-name', 'The Probe'], say);
    admin(['add-token', '--config', file, '--person', 'probe', '--token', PROBE], say);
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
      cleanup();
    }
  });

  test('S-5: set-control-token stores the hash and the length; a test-mode start accepts that token under /test/', async () => {
    const { dir, cleanup } = scratchDir();
    const file = join(dir, 'tm.json');
    admin(['init', '--config', file, '--server-name', 'test', '--test-mode'], () => {});
    admin(['set-control-token', '--config', file, '--token', CONTROL], () => {});
    assert.ok(!readFileSync(file, 'utf8').includes(CONTROL));
    const srv = await spawnServer(JSON.parse(readFileSync(file, 'utf8')), join(dir, 'copy.json'));
    try {
      const r = await client(srv.url)('GET', '/test/clock', { token: CONTROL });
      assert.equal(r.status, 200);
    } finally {
      await srv.stop();
      cleanup();
    }
  });
});
