// test_handshake.mjs — meta, the version handshake, the precedence of steps 1 to 6, and the shared-task refusals
// that B1 can show. Each test names the rules it checks.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect } from 'node:net';
import { CAPABILITIES } from './lib/api/meta.mjs';
import { HEADERS_TIMEOUT_MS, MAX_CONNECTIONS, REQUEST_TIMEOUT_MS } from './server.mjs';
import { sleep, testServer, TOKENS } from './testkit.mjs';

const RANGE = 'min=0.2.0, current=0.3.0';
let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

describe('meta', () => {
  test('R-VER-5: GET /meta answers 200 with no headers, an old version and a newer major', async () => {
    for (const version of [null, '0.0.1', '9.0.0']) {
      const r = await s.req('GET', '/meta', { version });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('rookery-contract-supported'), RANGE);
      assert.equal(r.headers.get('deprecation'), null);
    }
  });

  test('R-VER-1, S-1: meta reports contract 0.2.0 to 0.3.0 and exactly the eight baseline capabilities, without shared-tasks', async () => {
    const { body } = await s.req('GET', '/meta', { version: null });
    assert.deepEqual(body.contract, { minimum: '0.2.0', current: '0.3.0' });
    assert.deepEqual(body.capabilities, ['batch', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move', 'test-mode']);
    assert.deepEqual(CAPABILITIES, body.capabilities);
    assert.ok(!body.capabilities.includes('shared-tasks'));
    assert.equal(body.server.name, 'test');
    assert.equal(body.testMode, true);
    assert.equal(body.now, '2030-01-01T00:00:00.000Z');
    assert.deepEqual(body.auth, { scheme: 'bearer' });
    assert.equal(body.limits.eventRetentionMs, 2592000000);
  });

  test('R-TEST-11, R-VER-5: GET /meta with the control token gets 200', async () => {
    const r = await s.req('GET', '/meta', { token: 'test-control-token-0000000000001', version: null });
    assert.equal(r.status, 200);
  });
});

describe('the version check', () => {
  test('R-VER-3: an old, malformed or missing version gets 426 before authentication, with the range and Upgrade', async () => {
    for (const [version, sent] of [['0.0.1', '0.0.1'], ['abc', null], [null, null], ['0.1.9', '0.1.9'], ['0.1.0', '0.1.0']]) {
      for (const [method, path] of [['POST', '/boards/alpha/messages'], ['GET', '/boards'], ['POST', '/batch'], ['GET', '/events'], ['GET', '/no/such/path']]) {
        const r = await s.req(method, path, { version, body: method === 'POST' ? { channel: 'v', text: 'x' } : undefined });
        assert.equal(r.status, 426, `${version} ${method} ${path}`);
        assert.equal(r.body.reason, 'upgrade_required');
        assert.equal(r.body.upgrade, 'client');
        assert.deepEqual(r.body.contract, { minimum: '0.2.0', current: '0.3.0' });
        assert.equal(r.body.clientVersion, sent);
        assert.equal(r.headers.get('upgrade'), 'rookery-contract/0.3.0');
        assert.equal(r.headers.get('rookery-contract-supported'), RANGE);
      }
    }
  });

  test('R-VER-3: a newer major gets 400 server_upgrade_required with no Upgrade header', async () => {
    const r = await s.req('GET', '/boards', { version: '1.0.0', person: 'alice' });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, 'server_upgrade_required');
    assert.equal(r.body.upgrade, 'server');
    assert.equal(r.body.clientVersion, '1.0.0');
    assert.equal(r.headers.get('upgrade'), null);
  });

  test('R-VER-3, R-VER-6: versions compare part by part as integers: 0.10.0 and 0.9.0 are accepted', async () => {
    for (const version of ['0.10.0', '0.9.0', '0.2.0', '0.3.0']) {
      const r = await s.req('GET', '/boards', { version, person: 'alice' });
      assert.equal(r.status, 200, version);
    }
  });

  test('R-VER-11: /mcp needs no Rookery-Contract header, so a request with none reaches authentication', async () => {
    const r = await s.req('POST', '/mcp', { version: null, body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 401);
    const old = await s.req('POST', '/mcp', { version: '0.0.1', body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(old.status, 426);
  });

  test('R-VER-1, R-AUTH-1: every response carries Rookery-Contract-Supported: a 404, a 401 and a 403', async () => {
    const responses = [
      await s.req('GET', '/no/such/path', { person: 'alice' }),
      await s.req('GET', '/boards'),
      await s.req('GET', '/boards/alpha', { person: 'carol' }),
    ];
    assert.deepEqual(responses.map((r) => r.status), [404, 401, 403]);
    for (const r of responses) assert.equal(r.headers.get('rookery-contract-supported'), RANGE);
  });
});

describe('precedence', () => {
  test('R-PREC-1, R-PERM-3: version, then authentication, then the board, then the permission, then the arguments', async () => {
    const bad = { channel: 'Bad Channel', text: 'x' };
    assert.equal((await s.req('POST', '/boards/nosuch/messages', { version: '0.0.1', body: bad })).status, 426);
    assert.equal((await s.req('POST', '/boards/nosuch/messages', { body: bad })).status, 401);
    const nf = await s.req('POST', '/boards/nosuch/messages', { person: 'carol', body: bad });
    assert.equal(nf.status, 404);
    assert.equal(nf.body.reason, 'board_not_found');
    const fb = await s.req('POST', '/boards/alpha/messages', { person: 'carol', body: bad });
    assert.equal(fb.status, 403);
    assert.equal(fb.body.reason, 'forbidden');
    const ch = await s.req('POST', '/boards/beta/messages', { person: 'carol', body: bad });
    assert.equal(ch.status, 400);
    assert.equal(ch.body.reason, 'invalid_channel');
  });

  test('R-PREC-1: a body that is not JSON loses to the board and the permission checks', async () => {
    assert.equal((await s.req('POST', '/boards/nosuch/messages', { person: 'alice', raw: '{not json' })).body.reason, 'board_not_found');
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'carol', raw: '{not json' })).body.reason, 'forbidden');
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'alice', raw: '{not json' })).body.reason, 'usage');
  });

  test('R-PREC-1: an unknown route is 404 route_not_found after authentication, and a known path with another method too', async () => {
    const r = await s.req('DELETE', '/boards', { person: 'alice' });
    assert.equal(r.status, 404);
    assert.equal(r.body.reason, 'route_not_found');
    assert.equal(r.headers.get('www-authenticate'), null);
  });

  test('R-PREC-1: the error body is {reason, message, hint, next}', async () => {
    const r = await s.req('GET', '/boards/alpha', { person: 'carol' });
    assert.deepEqual(Object.keys(r.body), ['reason', 'message', 'hint', 'next']);
    assert.ok(Array.isArray(r.body.next));
  });
});

describe('shared tasks are refused, not served (S-1 point 4)', () => {
  test('R-SHARE-1 (expected failure): join and finish get 404 route_not_found', async () => {
    for (const op of ['join', 'finish']) {
      const r = await s.req('POST', `/boards/alpha/tasks/msg_0000000000aaaaaaaaaa/${op}`, { person: 'alice', body: {} });
      assert.equal(r.status, 404, op);
      assert.equal(r.body.reason, 'route_not_found');
    }
  });

  test('R-SHARE-1 (expected failure): a task create with participation shared gets no 2xx', async () => {
    const r = await s.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel: 'q', text: 't', participation: 'shared' } });
    assert.ok(r.status >= 400, `status ${r.status}`);
  });
});

describe('transport', () => {
  test('R-PREC-1 (B1R-9): a client that hangs up in the middle of a body is a silent end, not an internal error', async () => {
    const logged = [];
    const write = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => { logged.push(String(chunk)); return write.call(process.stderr, chunk, ...rest); };
    try {
      const { port, hostname } = new URL(s.url);
      const sock = connect(Number(port), hostname);
      await new Promise((r) => sock.once('connect', r));
      sock.write(`POST /boards/alpha/messages HTTP/1.1\r\nHost: x\r\nRookery-Contract: 0.3.0\r\nAuthorization: Bearer ${TOKENS.alice}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"ch`);
      await sleep(100);
      sock.destroy();
      await sleep(200);
    } finally {
      process.stderr.write = write;
    }
    assert.deepEqual(logged.filter((l) => l.startsWith('server-node:')), []);
    assert.equal((await s.req('GET', '/boards', { person: 'alice' })).status, 200);
  });

  test('R-TEST-9 (B1R-10): headers within 10 s, the request within 60 s, at most 512 connections, and never fewer than 16', () => {
    assert.equal(s.server.headersTimeout, HEADERS_TIMEOUT_MS);
    assert.equal(s.server.requestTimeout, REQUEST_TIMEOUT_MS);
    assert.equal(s.server.maxConnections, MAX_CONNECTIONS);
    assert.deepEqual([HEADERS_TIMEOUT_MS, REQUEST_TIMEOUT_MS, MAX_CONNECTIONS], [10000, 60000, 512]);
    // The request timer stops once the request has arrived, so it must not be shorter than the longest long-poll wait.
    assert.ok(REQUEST_TIMEOUT_MS >= 60000 && MAX_CONNECTIONS >= 16);
  });
});
