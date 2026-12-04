// test_testmode.mjs — test mode and both starts: the reset, the range rules, the clock, the write probe, the control
// token's scope, the production fence and the start-up refusals.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { hashToken } from './lib/config.mjs';
import { STORE_VERSION } from './lib/store.mjs';
import { CONTROL, PROBE, productionConfig, RESET, scratchDir, spawnServer, start, testModeConfig, testServer } from './testkit.mjs';

// A refused start resolves to its error; a start that should have been refused is stopped and resolves to null.
const stopped = async (srv) => { await srv.stop(); return null; };
const DEPRECATED = { minimum: '0.2.0', deprecatedBelow: '0.3.0', deprecatedSince: '2026-12-01T00:00:00Z', nextMinimum: '0.3.0', minimumRisesAt: '2027-03-01T00:00:00Z' };

describe('a test-mode server', () => {
  let s;
  before(async () => { s = await testServer(); });
  after(async () => { await s.close(); });

  test('R-TEST-3: the test paths refuse a person token with 401, and need the version header', async () => {
    const r = await s.req('POST', '/test/reset', { person: 'alice', body: RESET });
    assert.equal(r.status, 401);
    assert.equal(r.body.reason, 'unauthenticated');
    assert.match(r.headers.get('www-authenticate'), /^Bearer/);
    const v = await s.req('POST', '/test/reset', { token: CONTROL, version: null, body: RESET });
    assert.equal(v.status, 426);
  });

  test('R-TEST-11: the control token gets 401 outside /test/, MCP included', async () => {
    for (const [method, path, version] of [['GET', '/boards'], ['POST', '/boards/alpha/messages'], ['POST', '/mcp', null], ['GET', '/events/head']]) {
      const r = await s.req(method, path, { token: CONTROL, version, body: method === 'POST' ? { channel: 'x', text: 'no' } : undefined });
      assert.equal(r.status, 401, path);
      assert.equal(r.body?.reason ?? 'unauthenticated', 'unauthenticated');
      assert.match(r.headers.get('www-authenticate'), /^Bearer/);
    }
  });

  test('R-TEST-4: a reset deletes the data, records no event, and returns a fresh cursor equal to the head', async () => {
    const head0 = (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
    await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'x', text: 'before' } });
    const r = await s.reset();
    assert.equal(r.status, 200);
    assert.equal(r.body.reset, true);
    assert.notEqual(r.body.cursor, head0);
    const head = await s.req('GET', '/events/head', { person: 'alice' });
    assert.equal(head.body.cursor, r.body.cursor);
    const all = await s.req('GET', '/events?boards=alpha', { person: 'alice' });
    assert.deepEqual(all.body.events, []);
    assert.equal(all.body.cursor, r.body.cursor);
  });

  test('R-TEST-4: a refused reset changes nothing: the old data, tokens and range stay', async () => {
    await s.reset();
    const post = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'keep', text: 'kept' } });
    const bad = await s.req('POST', '/test/reset', { token: CONTROL, body: { ...RESET, persons: [{ person: 'alice', token: 'short' }] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.reason, 'usage');
    const read = await s.req('GET', `/boards/alpha/messages/${post.body.message.id}`, { person: 'alice' });
    assert.equal(read.status, 200);
  });

  test('R-TEST-4: a reset with a minimum above the server version, below 0.2.0, or a short limit gets 400 usage', async () => {
    for (const extra of [{ contract: { minimum: '0.5.0' } }, { contract: { minimum: '0.1.0' } }, { eventRetentionMs: 1000 }, { mcpSessionIdleMs: 1000 }, { maxWaitMs: 60001 }]) {
      const r = await s.req('POST', '/test/reset', { token: CONTROL, body: { ...RESET, ...extra } });
      assert.equal(r.status, 400, JSON.stringify(extra));
      assert.equal(r.body.reason, 'usage');
    }
  });

  test('R-VER-14: a range that breaks a shape rule gets 400 usage', async () => {
    const cases = [
      { ...DEPRECATED, minimumRisesAt: undefined },
      { ...DEPRECATED, nextMinimum: '0.4.0' },
      { ...DEPRECATED, deprecatedBelow: '0.2.0', nextMinimum: '0.2.0' },
      { ...DEPRECATED, minimumRisesAt: '2026-11-01T00:00:00Z' },
      { minimum: '0.2.0', nextMinimum: '0.3.0' },
    ];
    for (const contract of cases) {
      const r = await s.req('POST', '/test/reset', { token: CONTROL, version: '0.2.0', body: { ...RESET, contract } });
      assert.equal(r.status, 400, JSON.stringify(contract));
      assert.equal(r.body.reason, 'usage');
      assert.equal(r.headers.get('deprecation'), null);
    }
  });

  test('R-VER-8, R-VER-14, R-TEST-4: a consistent range is accepted, and the reset answers under it', async () => {
    const r = await s.req('POST', '/test/reset', { token: CONTROL, version: '0.2.0', body: { ...RESET, contract: DEPRECATED } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('waystone-contract-supported'), 'min=0.2.0, current=0.4.0, deprecated-below=0.3.0');
    assert.equal(r.headers.get('deprecation'), '@1796083200');
    assert.equal(r.headers.get('sunset'), 'Mon, 01 Mar 2027 00:00:00 GMT');
    assert.match(r.headers.get('link'), /rel="deprecation"/);
    const meta = await s.req('GET', '/meta', { version: '0.2.0' });
    assert.deepEqual(meta.body.contract, { minimum: '0.2.0', current: '0.4.0', deprecatedBelow: '0.3.0', deprecatedSince: '2026-12-01T00:00:00Z', nextMinimum: '0.3.0', minimumRisesAt: '2027-03-01T00:00:00Z' });
    assert.equal(meta.headers.get('deprecation'), null);
    const old = await s.req('POST', '/boards/alpha/messages', { person: 'alice', version: '0.2.0', body: { channel: 'dep', text: 'still works' } });
    assert.equal(old.status, 201);
    assert.equal(old.headers.get('deprecation'), '@1796083200');
    const err = await s.req('GET', '/boards/alpha', { person: 'carol', version: '0.2.0' });
    assert.equal(err.status, 403);
    assert.equal(err.headers.get('deprecation'), '@1796083200');
    const cur = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'dep', text: 'from 0.3', futureField: { x: 1 } } });
    assert.equal(cur.status, 201);
    assert.equal(cur.headers.get('deprecation'), null);
    assert.equal(cur.headers.get('sunset'), null);
    const plain = await s.reset();
    assert.equal(plain.headers.get('deprecation'), null);
    assert.equal(plain.headers.get('waystone-contract-supported'), 'min=0.2.0, current=0.4.0');
  });

  test('R-TEST-5, R-TIME-4: freeze, advance, read and unfreeze the clock', async () => {
    await s.reset();
    const set = await s.req('PUT', '/test/clock', { token: CONTROL, body: { now: '2030-01-01T00:00:00.500Z' } });
    assert.deepEqual(set.body, { now: '2030-01-01T00:00:00.500Z', frozen: true });
    const adv = await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 61000 } });
    assert.deepEqual(adv.body, { now: '2030-01-01T00:01:01.500Z', frozen: true });
    const post = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'c', text: 't' } });
    assert.equal(post.body.message.createdAt, '2030-01-01T00:01:01.500Z');
    assert.deepEqual((await s.req('GET', '/test/clock', { token: CONTROL })).body, { now: '2030-01-01T00:01:01.500Z', frozen: true });
    const meta = await s.req('GET', '/meta', { version: null });
    assert.equal(meta.body.now, '2030-01-01T00:01:01.500Z');
    const off = await s.req('PUT', '/test/clock', { token: CONTROL, body: { now: null } });
    assert.equal(off.body.frozen, false);
    assert.ok(Math.abs(Date.parse(off.body.now) - Date.now()) < 5000);
    assert.equal((await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: -1 } })).body.reason, 'usage');
  });

  test('R-TEST-9: sixteen holds of 2 s at once all answer within 3 s; a hold over 10000 ms is 400 usage', async () => {
    const t0 = Date.now();
    const rs = await Promise.all(Array.from({ length: 16 }, () => s.req('POST', '/test/hold', { token: CONTROL, body: { ms: 2000 } })));
    const took = Date.now() - t0;
    for (const r of rs) assert.deepEqual([r.status, r.body], [200, { held: 2000 }]);
    assert.ok(took < 3000, `took ${took} ms`);
    const over = await s.req('POST', '/test/hold', { token: CONTROL, body: { ms: 10001 } });
    assert.equal(over.status, 400);
    assert.equal(over.body.reason, 'usage');
  });

  test('R-TEST-2: on a test-mode server an unknown /test/ path with the control token is 404', async () => {
    const r = await s.req('POST', '/test/nope', { token: CONTROL, body: {} });
    assert.equal(r.status, 404);
    assert.equal(r.body.reason, 'route_not_found');
  });
});

describe('a test-mode start ignores the config persons (R-TEST-7)', () => {
  test('R-TEST-7: a token from the config is refused in test mode; only reset tokens and the control token work', async () => {
    const { dir, cleanup } = scratchDir();
    const s = await start(testModeConfig(dir, { persons: [{ person: 'probe', tokenHashes: [hashToken(PROBE)] }] }));
    try {
      assert.equal((await s.req('GET', '/boards', { token: PROBE })).status, 401);
      await s.reset();
      assert.equal((await s.req('GET', '/boards', { token: PROBE })).status, 401);
      assert.equal((await s.req('GET', '/boards', { person: 'alice' })).status, 200);
    } finally {
      await s.close();
      cleanup();
    }
  });
});

describe('a production start', () => {
  let p;
  let cleanup;
  before(async () => {
    const d = scratchDir();
    cleanup = d.cleanup;
    p = await start(productionConfig(d.dir));
  });
  after(async () => { await p.close(); cleanup(); });

  test('R-TEST-1: meta says testMode false', async () => {
    assert.equal((await p.req('GET', '/meta', { version: null })).body.testMode, false);
  });

  test('R-TEST-2: every /test/ path answers as an unknown path, whatever the token', async () => {
    for (const path of ['/test/reset', '/test/clock', '/test/clock/advance', '/test/hold', '/test/prune']) {
      for (const token of [undefined, CONTROL, PROBE]) {
        const a = await p.req('POST', path, { token, body: {} });
        const b = await p.req('POST', '/no/such/path', { token, body: {} });
        assert.equal(a.status, b.status, `${path} ${token}`);
        assert.equal(a.body.reason, b.body.reason);
        assert.equal(a.headers.get('waystone-contract-supported'), b.headers.get('waystone-contract-supported'));
        assert.equal(a.status, token === PROBE ? 404 : 401);
        if (a.status === 401) assert.match(a.headers.get('www-authenticate'), /^Bearer/);
        else assert.equal(a.headers.get('www-authenticate'), null);
      }
    }
  });

  test('R-AUTH-1: the probe person from the config is accepted, and the control token is not', async () => {
    assert.equal((await p.req('GET', '/boards', { token: PROBE })).status, 200);
    assert.equal((await p.req('GET', '/boards', { token: CONTROL })).status, 401);
  });
});

// Runs fn with a scratch folder, and removes the folder however fn ends (B1R-13).
async function withDir(fn) {
  const { dir, cleanup } = scratchDir();
  try {
    return await fn(dir);
  } finally {
    cleanup();
  }
}

describe('start-up refusals (R-TEST-10), each a non-zero exit', () => {
  test('R-TEST-10: test mode with a control token shorter than 32 characters', () => withDir(async (dir) => {
    const cfg = testModeConfig(dir, { controlToken: { sha256: hashToken('short-control-token'), chars: 19 } });
    const e = await spawnServer(cfg, join(dir, 'c.json')).then(stopped, (x) => x);
    assert.ok(e, 'the server started');
    assert.notEqual(e.code, 0);
    assert.match(e.stderr, /at least 32 characters/);
  }));

  test('R-TEST-10: test mode on a store that holds data and has no marker', () => withDir(async (dir) => {
    const prod = await spawnServer(productionConfig(dir, { store: join(dir, 'shared.db') }), join(dir, 'p.json'));
    await prod.stop();
    const e = await spawnServer(testModeConfig(dir, { store: join(dir, 'shared.db') }), join(dir, 't.json')).then(stopped, (x) => x);
    assert.ok(e, 'the server started');
    assert.notEqual(e.code, 0);
    assert.match(e.stderr, /holds data and has no test marker/);
  }));

  test('R-TEST-10: a production start on a store that has the test marker', () => withDir(async (dir) => {
    const tm = await spawnServer(testModeConfig(dir, { store: join(dir, 'shared.db') }), join(dir, 't.json'));
    await tm.stop();
    const e = await spawnServer(productionConfig(dir, { store: join(dir, 'shared.db') }), join(dir, 'p.json')).then(stopped, (x) => x);
    assert.ok(e, 'the server started');
    assert.notEqual(e.code, 0);
    assert.match(e.stderr, /has the test marker/);
  }));

  test('R-TEST-10: a fresh store starts in test mode and gets the marker with its first migration; it restarts in test mode', () => withDir(async (dir) => {
    const cfg = testModeConfig(dir);
    const a = await spawnServer(cfg, join(dir, 't.json'));
    await a.stop();
    const b = await spawnServer(cfg, join(dir, 't.json'));
    await b.stop();
    const db = new DatabaseSync(cfg.store);
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), STORE_VERSION);
      assert.equal(db.prepare("SELECT value FROM store_meta WHERE key = 'test_marker'").get().value, 'waystone-server-node test store');
    } finally {
      db.close();
    }
  }));
});
