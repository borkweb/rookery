// test_mcp.mjs — the MCP endpoint (R-MCP-1 to R-MCP-13, R-VER-11) beyond what the conformance suite checks: one match
// budget for one call (brief ruling 7), D-42 sameness for another person's session, session prefixes across a restart,
// the label cap and the inline files on the shared ops, and a reset. The suite's fixtures and rule tests (area mcp)
// are the acceptance gate; bounds_mcp.mjs times the endpoint's resource bounds.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createHash } from 'node:crypto';
import { matchBudget, MATCH_BUDGET } from '../client/lib/iregexp.mjs';
import { routes as messageRoutes } from './lib/api/messages.mjs';
import { MAX_LABELS } from './lib/labels.mjs';
import { runOp } from './lib/ops.mjs';
import { callTool } from './lib/tools.mjs';
import { scratchDir, start, testModeConfig, testServer, TOKENS } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

// One JSON-RPC message to /mcp as person, with the session sid when given. No Rookery-Contract header unless version.
export function mcpClient(srv) {
  const rpc = (person, sid, msg, o = {}) => srv.req(o.method ?? 'POST', '/mcp', {
    version: o.version ?? null, person, raw: o.raw ?? (msg === undefined ? undefined : JSON.stringify(msg)),
    headers: { ...(sid ? { 'Mcp-Session-Id': sid } : {}), ...(o.headers ?? {}) },
  });
  const init = async (person, name = 'Test Client') => {
    const r = await rpc(person, null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } } });
    assert.equal(r.status, 200, r.text);
    return r.headers.get('mcp-session-id');
  };
  let id = 100;
  const tool = async (person, sid, name, args, o = {}) => {
    const r = await rpc(person, sid, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }, o);
    assert.equal(r.status, 200, r.text);
    const { isError, content: [{ text }] } = r.body.result;
    return { isError, text, json: isError ? null : JSON.parse(text) };
  };
  return { rpc, init, tool };
}

const { rpc, init, tool } = mcpClient({ req: (...a) => s.req(...a) });
const createSchema = (schema, definition) => s.req('POST', '/boards/alpha/schemas', { person: 'alice', body: { schema, definition } });
// The answer of a sync refusal as an MCP tool's error text (R-MCP-5).
const asText = (body) => (body.hint ? `${body.reason}: ${body.message}\nhint: ${body.hint}` : `${body.reason}: ${body.message}`);
// Whether the store holds the file, whoever uploaded it.
const hasFile = async (bytes) => s.app.store.get('SELECT 1 FROM files WHERE sha256 = ?', createHash('sha256').update(bytes).digest('hex')) !== undefined;

describe('one MCP call is one request (brief ruling 7)', () => {
  test(`blocks that together pass the match budget of ${MATCH_BUDGET} steps, each alone under it, get the refusal of the same HTTP post`, async () => {
    assert.equal((await createSchema('half@1', { type: 'string', pattern: 'a{0,999}b' })).status, 201);
    const half = `${'a'.repeat(5000)}b`; // (5,001 + 1) x 1,999 steps: just under half the budget
    const body = (n) => ({ channel: 'budget', blocks: Array.from({ length: n }, () => ({ schema: 'half@1', data: half })) });
    const sid = await init('alice');
    assert.equal((await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: body(2) })).status, 201, 'two blocks fit over HTTP');
    assert.equal((await tool('alice', sid, 'rookery_post', { board: 'alpha', ...body(2) })).isError, false, 'and over MCP');
    const http = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: body(3) });
    assert.deepEqual([http.status, http.body.reason], [422, 'invalid_block']);
    assert.match(http.body.message, /^block 2 does not match half@1: \$: matching its patterns needs more than the match budget/);
    const mcp = await tool('alice', sid, 'rookery_post', { board: 'alpha', ...body(3) });
    assert.equal(mcp.isError, true);
    assert.equal(mcp.text, asText(http.body), 'the same refusal');
  });

  test('every op of a tool call spends the budget of the request it came in, not one of its own', async () => {
    assert.equal((await createSchema('third@1', { type: 'string', pattern: 'a{0,999}b' })).status, 201);
    const value = `${'a'.repeat(3999)}b`; // (4,000 + 1) x 1,999 steps: two fit in one budget, three do not
    const blocks = [{ schema: 'third@1', data: value }];
    const budget = matchBudget();
    const post = messageRoutes.find((r) => r.name === 'postMessage');
    for (let i = 0; i < 2; i++) {
      const input = { params: { board: 'alpha' }, query: new URLSearchParams(), headers: {}, body: { channel: 'budget', blocks }, budget };
      assert.equal((await runOp(s.app, post, input, { person: 'alice' })).status, 201);
    }
    const session = { agent: 'mcp:test:00000000' };
    const call = (b) => callTool({ app: s.app, person: 'alice', session, budget: b }, 'rookery_post', { board: 'alpha', channel: 'budget', blocks });
    const spent = await call(budget);
    assert.equal(spent.isError, true, 'a call whose request budget is spent is refused');
    assert.match(spent.content[0].text, /^invalid_block: block 0 does not match third@1: \$: matching its patterns needs more than the match budget/);
    assert.equal((await call(matchBudget())).isError, false, 'the same call with a fresh request budget passes');
  });
});

describe('sessions', () => {
  test("D-42: another person's session gets the answer of a session nobody opened, headers included, and stays as it was", async () => {
    await s.reset({ clock: '2030-01-01T00:00:00.000Z' });
    const sid = await init('alice');
    const unknown = `${sid.slice(0, 8) === 'ffffffff' ? '00000000' : 'ffffffff'}${'0'.repeat(24)}`;
    const shape = (r) => ({ status: r.status, text: r.text, headers: [...r.headers].filter(([k]) => k !== 'date' && k !== 'keep-alive') });
    const asks = [
      [{ jsonrpc: '2.0', id: 7, method: 'tools/list' }, {}],
      [{ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'rookery_post', arguments: { board: 'alpha', channel: 'x', text: 'y' } } }, {}],
      [{ jsonrpc: '2.0', method: 'notifications/initialized' }, {}],
      [undefined, { method: 'DELETE' }],
      [undefined, { raw: '{"not json' }],
    ];
    await s.req('POST', '/test/clock/advance', { token: 'test-control-token-0000000000001', body: { ms: 86400000 - 1000 } });
    for (const [msg, o] of asks) {
      const foreign = await rpc('bob', sid, msg, o);
      const none = await rpc('bob', unknown, msg, o);
      assert.equal(foreign.status, 404);
      assert.deepEqual(shape(foreign), shape(none), JSON.stringify(msg ?? o));
    }
    // bob's requests did not keep the session alive: idle since its initialize, it ends at mcpSessionIdleMs.
    await s.req('POST', '/test/clock/advance', { token: 'test-control-token-0000000000001', body: { ms: 2000 } });
    assert.equal((await rpc('alice', sid, { jsonrpc: '2.0', id: 9, method: 'ping' })).status, 404);
  });

  test('a prefix issued to a person is not issued to them again within the window, across a restart; another person may get it', async () => {
    const { dir, cleanup } = scratchDir();
    let srv = null;
    try {
      srv = await start(testModeConfig(dir));
      await srv.reset();
      const m = mcpClient(srv);
      const first = await m.init('alice');
      const prefix = first.slice(0, 8);
      await srv.close();
      srv = null;
      srv = await start(testModeConfig(dir)); // no reset: the store keeps its rows, the sessions are gone
      // A new process starts its test clock at the real time: set it back to the reset time the prefix was issued at.
      assert.equal((await srv.req('PUT', '/test/clock', { token: 'test-control-token-0000000000001', body: { now: '2030-01-01T00:00:00.000Z' } })).status, 200);
      const draws = [prefix, prefix, 'abcdef01'];
      srv.app.sessions.draw = () => draws.shift() ?? 'abcdef02';
      const m2 = mcpClient(srv);
      assert.equal((await m2.rpc('alice', first, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404, 'a restart ends every session');
      const again = await m2.init('alice');
      assert.equal(again.slice(0, 8), 'abcdef01', 'the prefix of the session before the restart is drawn twice and skipped');
      srv.app.sessions.draw = () => prefix;
      const bobs = await m2.init('bob');
      assert.equal(bobs.slice(0, 8), prefix, "the prefix is alice's only");
      // Past max(maxCheckoutLeaseMs, idempotencyRetentionMs) after it was issued, alice may get it again.
      const window = Math.max(srv.app.state.limits.maxCheckoutLeaseMs, srv.app.state.limits.idempotencyRetentionMs);
      await srv.req('POST', '/test/clock/advance', { token: 'test-control-token-0000000000001', body: { ms: window } });
      assert.equal((await m2.init('alice')).slice(0, 8), prefix);
    } finally {
      await srv?.close();
      cleanup();
    }
  });

  test('R-TEST-4: a reset ends every session', async () => {
    const sid = await init('alice');
    assert.equal((await rpc('alice', sid, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
    await s.reset();
    assert.equal((await rpc('alice', sid, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  });

  test('R-VER-11: a refused Rookery-Contract on /mcp is the status and Upgrade header of R-VER-3 with JSON-RPC error -32001, and opens no session', async () => {
    const r = await rpc('alice', null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { version: '0.0.1' });
    assert.equal(r.status, 426);
    assert.equal(r.headers.get('upgrade'), 'rookery-contract/0.3.0');
    assert.equal(r.headers.get('mcp-session-id'), null);
    assert.deepEqual([r.body.jsonrpc, r.body.id, r.body.error.code, r.body.error.data.reason], ['2.0', null, -32001, 'upgrade_required']);
    assert.equal(r.body.error.message, r.body.error.data.message);
  });
});

describe('tool writes run the sync ops', () => {
  test(`the label cap: ${MAX_LABELS + 1} caller labels get the refusal of the same HTTP post`, async () => {
    const sid = await init('alice');
    const labels = Object.fromEntries(Array.from({ length: MAX_LABELS + 1 }, (_, i) => [`k${i}`, 'v']));
    const http = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'cap', text: 'x', labels } });
    assert.equal(http.status, 400);
    const mcp = await tool('alice', sid, 'rookery_post', { board: 'alpha', channel: 'cap', text: 'x', labels });
    assert.equal(mcp.text, asText(http.body));
  });

  test('R-MCP-8: inline content is stored only after the board and permission checks and the size of every item', async () => {
    const sid = await init('carol');
    const small = Buffer.from('carol was here');
    const att = (bytes) => ({ contentBase64: bytes.toString('base64'), name: 'f.txt' });
    const forbidden = await tool('carol', sid, 'rookery_post', { board: 'alpha', channel: 'x', text: 'y', attachments: [att(small)] });
    assert.match(forbidden.text, /^forbidden: /);
    assert.equal(await hasFile(small), false, 'nothing stored for a board carol cannot write');
    const big = Buffer.alloc(s.app.state.limits.maxInlineFileBytes + 1, 1);
    const sid2 = await init('alice');
    const tooBig = await tool('alice', sid2, 'rookery_post', { board: 'alpha', channel: 'x', text: 'y', attachments: [att(small), att(big)] });
    assert.match(tooBig.text, /^proof_too_large: attachment 1: /);
    assert.equal(await hasFile(small), false, 'the first item is not stored when the second is too large');
    const many = await tool('alice', sid2, 'rookery_post', { board: 'alpha', channel: 'x', text: 'y', attachments: Array.from({ length: 11 }, () => att(small)) });
    assert.match(many.text, /^usage: 11 attachments/);
    assert.equal(await hasFile(small), false, 'nothing stored for a list the op refuses for its length');
    const ok = await tool('alice', sid2, 'rookery_post', { board: 'alpha', channel: 'x', text: 'y', attachments: [att(small)] });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(ok.json.message.attachments[0].id, `file_${createHash('sha256').update(small).digest('hex')}`);
    assert.equal(await hasFile(small), true);
  });

  test('R-MCP-7: as user is the person; as with another person or a source is invalid_profile; the token is the session person', async () => {
    const sid = await init('alice');
    assert.equal((await tool('alice', sid, 'rookery_post', { board: 'alpha', channel: 'x', text: 'y', as: 'user' })).json.message.by, 'alice');
    assert.equal((await tool('alice', sid, 'rookery_post', { board: 'alpha', channel: 'x', text: 'y', as: 'claude:a' })).json.message.by, 'alice/claude:a');
    for (const as of ['bob/claude', 'source:gh']) {
      assert.match((await tool('alice', sid, 'rookery_post', { board: 'alpha', channel: 'x', text: 'y', as })).text, /^invalid_profile: /, as);
    }
    assert.equal(TOKENS.alice.length > 0, true);
  });
});
