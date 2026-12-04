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
import { callTool, inlineSchema } from './lib/tools.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mcpClient, scratchDir, start, testModeConfig, testServer, TOKENS } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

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
    assert.equal((await tool('alice', sid, 'waystone_post', { board: 'alpha', ...body(2) })).isError, false, 'and over MCP');
    const http = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: body(3) });
    assert.deepEqual([http.status, http.body.reason], [422, 'invalid_block']);
    assert.match(http.body.message, /^block 2 does not match half@1: \$: matching its patterns needs more than the match budget/);
    const mcp = await tool('alice', sid, 'waystone_post', { board: 'alpha', ...body(3) });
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
    const call = (b) => callTool({ app: s.app, person: 'alice', session, budget: b }, 'waystone_post', { board: 'alpha', channel: 'budget', blocks });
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
      [{ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'waystone_post', arguments: { board: 'alpha', channel: 'x', text: 'y' } } }, {}],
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

  test('R-VER-11: a refused Waystone-Contract on /mcp is the status and Upgrade header of R-VER-3 with JSON-RPC error -32001, and opens no session', async () => {
    const r = await rpc('alice', null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { version: '0.0.1' });
    assert.equal(r.status, 426);
    assert.equal(r.headers.get('upgrade'), 'waystone-contract/0.4.0');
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
    const mcp = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'cap', text: 'x', labels });
    assert.equal(mcp.text, asText(http.body));
  });

  test('R-MCP-8: inline content is stored only after the board and permission checks and the size of every item', async () => {
    const sid = await init('carol');
    const small = Buffer.from('carol was here');
    const att = (bytes) => ({ contentBase64: bytes.toString('base64'), name: 'f.txt' });
    const forbidden = await tool('carol', sid, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y', attachments: [att(small)] });
    assert.match(forbidden.text, /^forbidden: /);
    assert.equal(await hasFile(small), false, 'nothing stored for a board carol cannot write');
    const big = Buffer.alloc(s.app.state.limits.maxInlineFileBytes + 1, 1);
    const sid2 = await init('alice');
    const tooBig = await tool('alice', sid2, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y', attachments: [att(small), att(big)] });
    assert.match(tooBig.text, /^proof_too_large: attachment 1: /);
    assert.equal(await hasFile(small), false, 'the first item is not stored when the second is too large');
    const many = await tool('alice', sid2, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y', attachments: Array.from({ length: 11 }, () => att(small)) });
    assert.match(many.text, /^usage: 11 attachments/);
    assert.equal(await hasFile(small), false, 'nothing stored for a list the op refuses for its length');
    const ok = await tool('alice', sid2, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y', attachments: [att(small)] });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(ok.json.message.attachments[0].id, `file_${createHash('sha256').update(small).digest('hex')}`);
    assert.equal(await hasFile(small), true);
  });

  test('R-MCP-7: as user is the person; as with another person or a source is invalid_profile; the token is the session person', async () => {
    const sid = await init('alice');
    assert.equal((await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y', as: 'user' })).json.message.by, 'alice');
    assert.equal((await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y', as: 'claude:a' })).json.message.by, 'alice/claude:a');
    for (const as of ['bob/claude', 'source:gh']) {
      assert.match((await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y', as })).text, /^invalid_profile: /, as);
    }
    assert.equal(TOKENS.alice.length > 0, true);
  });
});

describe('the envelope and the tools', () => {
  const ping = (id = 1) => ({ jsonrpc: '2.0', id, method: 'ping' });

  test('R-MCP-1, R-MCP-11: POST one message as application/json; a notification or a client response is 202 with no body; GET is 405; no token is 401 before JSON-RPC', async () => {
    const sid = await init('alice');
    const r = await rpc('alice', sid, ping());
    assert.deepEqual([r.status, r.headers.get('content-type'), r.body], [200, 'application/json', { jsonrpc: '2.0', id: 1, result: {} }]);
    for (const msg of [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 5, result: {} }]) {
      const n = await rpc('alice', sid, msg);
      assert.deepEqual([n.status, n.text], [202, ''], JSON.stringify(msg));
    }
    const get = await rpc('alice', sid, undefined, { method: 'GET' });
    assert.deepEqual([get.status, get.headers.get('allow')], [405, 'POST, DELETE']);
    const anon = await s.req('POST', '/mcp', { version: null, body: ping() });
    assert.deepEqual([anon.status, anon.body.reason], [401, 'unauthenticated']);
    assert.match(anon.headers.get('www-authenticate'), /^Bearer/);
  });

  test('R-MCP-2, R-MCP-3: initialize echoes a supported protocolVersion, else 2025-11-25, and issues a session; a missing one is 400, DELETE ends it', async () => {
    for (const [asked, got] of [['2025-03-26', '2025-03-26'], ['1999-01-01', '2025-11-25']]) {
      const r = await rpc('alice', null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: asked, clientInfo: { name: 'x' } } });
      assert.equal(r.body.result.protocolVersion, got);
      assert.deepEqual(r.body.result.capabilities, { tools: { listChanged: false } });
      assert.deepEqual(r.body.result._meta, { 'waystone/contract': { minimum: '0.2.0', current: '0.4.0' }, 'waystone/server': 'test' });
      assert.match(r.headers.get('mcp-session-id'), /^[0-9a-f]{8}[0-9a-f]{24}$/);
    }
    const none = await rpc('alice', null, ping(3));
    assert.deepEqual([none.status, none.body.error.code, none.body.id], [400, -32600, 3]);
    const sid = await init('alice');
    assert.equal((await rpc('alice', sid, undefined, { method: 'DELETE' })).status, 204);
    assert.equal((await rpc('alice', sid, ping())).status, 404);
    assert.equal((await rpc('alice', null, undefined, { method: 'DELETE' })).status, 400);
  });

  test('R-MCP-6: not I-JSON is -32700 with id null; not a request -32600; an unknown method -32601; an unknown tool -32602; a bad session comes first', async () => {
    const sid = await init('alice');
    for (const raw of ['{"jsonrpc":"2.0","id":4,', '{"jsonrpc":"2.0","id":4,"method":"ping","x":1e999}', '{"jsonrpc":"2.0","id":4,"method":"\\ud800"}']) {
      const r = await rpc('alice', sid, undefined, { raw });
      assert.deepEqual([r.status, r.body.id, r.body.error.code], [400, null, -32700], raw);
    }
    assert.equal((await rpc('alice', `${'0'.repeat(32)}`, undefined, { raw: '{' })).status, 404, 'the session before the body');
    for (const [msg, code] of [[[ping()], -32600], [{ jsonrpc: '1.0', id: 1, method: 'ping' }, -32600], [{ jsonrpc: '2.0', id: 1, method: 7 }, -32600], [{ jsonrpc: '2.0', id: 1, method: 'nope' }, -32601], [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } }, -32602], [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'waystone_read', arguments: [] } }, -32602]]) {
      const r = await rpc('alice', sid, msg);
      assert.deepEqual([r.status, r.body.error.code], [400, code], JSON.stringify(msg));
    }
    const bad = await rpc('alice', sid, ping(), { headers: { 'MCP-Protocol-Version': '1999-01-01' } });
    assert.deepEqual([bad.status, bad.body.error.code], [400, -32600]);
  });

  test('R-MCP-4: exactly the eight tools, each input schema self-contained, with no $ref and no $schema, $id, title or x-waystone-changed keyword at any level', async () => {
    const sid = await init('alice');
    const { tools } = (await rpc('alice', sid, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result;
    assert.deepEqual(tools.map((t) => t.name), ['waystone_brief', 'waystone_inbox', 'waystone_resolve', 'waystone_card', 'waystone_post', 'waystone_read', 'waystone_tasks', 'waystone_events']);
    const walk = (node, path) => {
      if (Array.isArray(node)) return node.forEach((x, i) => walk(x, `${path}/${i}`));
      if (node === null || typeof node !== 'object') return;
      for (const [k, v] of Object.entries(node)) {
        assert.ok(!['$ref', '$schema', '$id', 'title', 'x-waystone-changed'].includes(k), `${path}/${k}`);
        if (['properties', 'patternProperties', '$defs'].includes(k)) for (const [n, sub] of Object.entries(v)) walk(sub, `${path}/${k}/${n}`);
        else walk(v, `${path}/${k}`);
      }
    };
    for (const t of tools) walk(t.inputSchema, t.name);
    const tasks = tools.find((t) => t.name === 'waystone_tasks').inputSchema;
    assert.equal(JSON.stringify(tasks).includes('quorum'), true, 'the completion rule is inlined');
  });

  test('R-MCP-4 (brief ruling 8): a key is removed only where it is a keyword; a name under properties, patternProperties or $defs stays', () => {
    const { dir, cleanup } = scratchDir();
    try {
      writeFileSync(join(dir, 'target.schema.json'), JSON.stringify({ $id: 't', $defs: { rule: { title: 'Rule', type: 'string', 'x-waystone-changed': '0.3.0' } } }));
      const top = { $schema: 's', $id: 'x', title: 'Tool', type: 'object', properties: { title: { title: 'T', $ref: 'target.schema.json#/$defs/rule', description: 'mine' }, $id: { type: 'string' } }, patternProperties: { '^title$': { title: 'P' } }, $defs: { title: { type: 'integer' } } };
      writeFileSync(join(dir, 'tool.schema.json'), JSON.stringify(top));
      assert.deepEqual(inlineSchema(join(dir, 'tool.schema.json'), top), {
        type: 'object',
        properties: { title: { type: 'string', description: 'mine' }, $id: { type: 'string' } },
        patternProperties: { '^title$': {} },
        $defs: { title: { type: 'integer' } },
      });
    } finally {
      cleanup();
    }
  });

  test('R-MCP-4 (B5 review NIT-5): enum, const, default and examples are data and are copied unchanged; a $ref cycle throws and names it; a target used twice is no cycle', () => {
    const { dir, cleanup } = scratchDir();
    try {
      const data = { title: 'kept', $id: 'kept', $ref: 'kept.schema.json', nested: [{ title: 'kept', 'x-waystone-changed': '1' }] };
      writeFileSync(join(dir, 'defs.schema.json'), JSON.stringify({ $defs: { one: { title: 'One', type: 'string' } } }));
      const top = {
        type: 'object',
        properties: {
          a: { enum: [data, 'b'], const: data, default: data, examples: [data] },
          b: { $ref: 'defs.schema.json#/$defs/one' },
          c: { $ref: 'defs.schema.json#/$defs/one' },
          d: { type: 'array', items: { $ref: 'defs.schema.json#/$defs/one' } },
        },
      };
      writeFileSync(join(dir, 'tool.schema.json'), JSON.stringify(top));
      const out = inlineSchema(join(dir, 'tool.schema.json'), top);
      assert.deepEqual(out.properties.a, { enum: [data, 'b'], const: data, default: data, examples: [data] });
      assert.deepEqual([out.properties.b, out.properties.c, out.properties.d.items], [{ type: 'string' }, { type: 'string' }, { type: 'string' }]);
      const cyclic = { $defs: { node: { type: 'object', properties: { next: { $ref: '#/$defs/node' } } } }, properties: { root: { $ref: '#/$defs/node' } } };
      writeFileSync(join(dir, 'cycle.schema.json'), JSON.stringify(cyclic));
      assert.throws(() => inlineSchema(join(dir, 'cycle.schema.json'), cyclic), (e) => {
        assert.match(e.message, /^\$ref cycle: \S*cycle\.schema\.json#\/\$defs\/node -> \S*cycle\.schema\.json#\/\$defs\/node$/);
        return true;
      });
      writeFileSync(join(dir, 'ping.schema.json'), JSON.stringify({ $defs: { p: { $ref: 'pong.schema.json#/$defs/q' } } }));
      writeFileSync(join(dir, 'pong.schema.json'), JSON.stringify({ $defs: { q: { $ref: 'ping.schema.json#/$defs/p' } } }));
      assert.throws(() => inlineSchema(join(dir, 'tool.schema.json'), { $ref: 'ping.schema.json#/$defs/p' }), /^Error: \$ref cycle: \S*ping\.schema\.json#\/\$defs\/p -> \S*pong\.schema\.json#\/\$defs\/q -> \S*ping\.schema\.json#\/\$defs\/p$/);
    } finally {
      cleanup();
    }
  });

  test('R-MCP-5, R-MCP-10: an error is an isError result with a hint line; a success is the sync JSON; a tasks op without its arguments names them', async () => {
    const sid = await init('alice');
    const missing = await tool('alice', sid, 'waystone_read', { board: 'alpha', id: 'msg_missing00' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /^message_not_found: [^\n]+\nhint: /);
    const posted = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'mcp/x', text: 'hi' });
    const read = await tool('alice', sid, 'waystone_read', { board: 'alpha', id: posted.json.message.id });
    assert.deepEqual(read.json, (await s.req('GET', `/boards/alpha/messages/${posted.json.message.id}`, { person: 'alice' })).body);
    assert.match((await tool('alice', sid, 'waystone_tasks', { op: 'complete' })).text, /^usage: waystone_tasks op=complete needs: id, proof/);
    assert.match((await tool('alice', sid, 'waystone_tasks', { op: 'fail', board: 'alpha', id: 'msg_x0000000' })).text, /^usage: waystone_tasks op=fail needs: reason/);
  });

  test('R-SHARE-16, R-MCP-10: waystone_tasks creates a shared task, joins and finishes it as the sync routes do; a missing argument names itself', async () => {
    const sid = await init('alice');
    const bob = await init('bob');
    assert.match((await tool('alice', sid, 'waystone_tasks', { op: 'join' })).text, /^usage: waystone_tasks op=join needs: id\n/);
    assert.match((await tool('alice', sid, 'waystone_tasks', { op: 'finish', board: 'alpha', id: 'msg_x0000000' })).text, /^usage: waystone_tasks op=finish needs: outcome\n/);
    assert.match((await tool('alice', sid, 'waystone_tasks', { op: 'finish', board: 'alpha', id: 'msg_x0000000', outcome: 'failed' })).text, /^usage: waystone_tasks op=finish needs: reason/);
    const c = (await tool('alice', sid, 'waystone_tasks', { op: 'create', board: 'alpha', channel: 'mcp/share', text: 't', participation: 'shared', max: 2, completion: 'owner', blind: true })).json;
    assert.deepEqual([c.task.participation, c.task.max, c.task.completion, c.task.blind], ['shared', 2, 'owner', true]);
    const id = c.message.id;
    const j = await tool('bob', bob, 'waystone_tasks', { op: 'join', board: 'alpha', id, leaseMs: 60000 });
    assert.equal(j.isError, false, j.text);
    assert.deepEqual([j.json.epoch, j.json.leaseMs, j.json.task.participants.length], [1, 60000, 1]);
    assert.match(j.json.task.participants[0].by, /^bob\/mcp:/, 'the session\'s agent');
    assert.match((await tool('bob', bob, 'waystone_tasks', { op: 'join', board: 'alpha', id })).text, /^task_claimed: /);
    const single = (await tool('alice', sid, 'waystone_tasks', { op: 'create', board: 'alpha', channel: 'mcp/share', text: 's' })).json.message.id;
    assert.match((await tool('bob', bob, 'waystone_tasks', { op: 'join', board: 'alpha', id: single })).text, /^task_not_shared: /);
    const f = await tool('alice', sid, 'waystone_tasks', { op: 'finish', board: 'alpha', id, outcome: 'failed', reason: 'enough' });
    assert.equal(f.isError, false, f.text);
    assert.deepEqual([f.json.task.state, f.json.task.reason, f.json.task.participants], ['failed', 'enough', []]);
    assert.deepEqual(f.json.task, (await s.req('GET', `/boards/alpha/messages/${id}`, { person: 'alice' })).body.task);
  });

  test('R-MCP-9: waystone_brief gives the actor and its step, the open tasks of the repo, and the latest cards, with no claim token', async () => {
    const sid = await init('bob', 'Brief Client');
    const t = await tool('bob', sid, 'waystone_tasks', { op: 'create', board: 'alpha', channel: 'brief/x', text: 'line one\nline two', repo: 'demo', claim: true });
    assert.equal(t.isError, false, t.text);
    await tool('bob', sid, 'waystone_card', { board: 'alpha', repo: 'demo', status: 'done', asked: 'a', did: 'd', next: 'n', proof: [{ kind: 'url', url: 'https://ci.example.test/1' }] });
    const b = await tool('bob', sid, 'waystone_brief', { board: 'alpha', repo: 'demo' });
    assert.deepEqual(b.json.actor, { name: `bob/mcp:brief-client:${sid.slice(0, 8)}`, person: 'bob', agent: `mcp:brief-client:${sid.slice(0, 8)}`, step: 'session' });
    assert.deepEqual(b.json.tasks.map((x) => [x.id, x.state, x.text, x.by]), [[t.json.ref, 'claimed', 'line one', `bob/mcp:brief-client:${sid.slice(0, 8)}`]]);
    assert.deepEqual(b.json.cards.map((c) => [c.status, c.next, c.proofKinds]), [['done', 'n', ['url']]]);
    assert.equal(JSON.stringify(b.json).includes(t.json.token), false, 'no claim token');
    assert.equal((await tool('bob', sid, 'waystone_brief', { as: 'user' })).json.actor.agent, null);
  });

  test('R-MCP-12: id keys posts and creates, idempotencyKey the other ops; the JSON-RPC id is never a key; Waystone-Machine is ignored', async () => {
    await s.reset({ proofPolicy: { origins: ['server', 'client'] } });
    const sid = await init('alice');
    const a = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'k/x', text: 'once', id: 'k1' });
    const b = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'k/x', text: 'once', id: 'k1' });
    assert.deepEqual([b.json.replayed, b.json.message.id], [true, a.json.message.id]);
    const c = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'k/x', text: 'once' });
    assert.notEqual(c.json.message.id, a.json.message.id);
    const t = (await tool('alice', sid, 'waystone_tasks', { op: 'create', board: 'alpha', channel: 'k/t', text: 't', id: 'c1', idempotencyKey: 'ignored' })).json;
    assert.equal((await tool('alice', sid, 'waystone_tasks', { op: 'create', board: 'alpha', channel: 'k/t', text: 't', id: 'c1' })).json.replayed, true);
    const id = t.message.id;
    const claim1 = (await tool('alice', sid, 'waystone_tasks', { op: 'claim', board: 'alpha', id })).json;
    await tool('alice', sid, 'waystone_tasks', { op: 'release', board: 'alpha', id });
    const claim2 = (await tool('alice', sid, 'waystone_tasks', { op: 'claim', board: 'alpha', id })).json;
    assert.deepEqual([claim1.epoch, claim2.epoch, claim2.replayed], [1, 2, undefined]);
    const proof = [{ kind: 'command', command: 'npm test', exitCode: 0, verified: true }];
    const done = await tool('alice', sid, 'waystone_tasks', { op: 'complete', board: 'alpha', id, proof, idempotencyKey: 'd1' }, { headers: { 'Waystone-Machine': 'laptop-1' } });
    assert.equal(done.isError, false, done.text);
    assert.equal((await tool('alice', sid, 'waystone_tasks', { op: 'complete', board: 'alpha', id, proof, idempotencyKey: 'd1' })).json.replayed, true);
    const thread = JSON.stringify((await s.req('GET', `/boards/alpha/messages/${id}`, { person: 'alice' })).body);
    assert.match(thread, /"command":"npm test"[^}]*"verified":false/, 'the stored command item is not verified');
    assert.equal(thread.includes('"verified":true'), false);
    assert.equal(thread.includes('waystone.origin'), false, 'no client-verified origin');
  });

  test('R-MCP-13: a session lives while idle for mcpSessionIdleMs on the server clock, and not a millisecond more', async () => {
    await s.reset();
    const sid = await init('alice');
    const idle = s.app.state.limits.mcpSessionIdleMs;
    await s.req('POST', '/test/clock/advance', { token: 'test-control-token-0000000000001', body: { ms: idle } });
    assert.equal((await rpc('alice', sid, ping())).status, 200, 'idle for exactly mcpSessionIdleMs');
    await s.req('POST', '/test/clock/advance', { token: 'test-control-token-0000000000001', body: { ms: idle + 1 } });
    assert.equal((await rpc('alice', sid, ping())).status, 404);
  });
});

describe('the clauses of the MCP rule-test review', () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const advance = (ms) => s.req('POST', '/test/clock/advance', { token: 'test-control-token-0000000000001', body: { ms } });

  test('R-MCP-13: idle time counts from the last request, so a busy session lives past mcpSessionIdleMs', async () => {
    await s.reset();
    const sid = await init('alice');
    for (let i = 0; i < 3; i++) {
      await advance(23 * 3600000);
      assert.equal((await rpc('alice', sid, ping)).status, 200, `${(i + 1) * 23} hours after initialize`);
    }
  });

  test('R-MCP-3: an Mcp-Session-Id the server did not issue, whatever its form, is unknown: 404, not 400', async () => {
    for (const sid of ['', 'a'.repeat(300), 'café']) {
      const r = await s.req('POST', '/mcp', { version: null, person: 'alice', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: { 'Mcp-Session-Id': sid } });
      assert.deepEqual([r.status, r.text], [404, ''], JSON.stringify(sid));
    }
  });

  test('R-MCP-12: no write is forbidden as an isError result, writing nothing; waystone_card replays on id, waystone_resolve on idempotencyKey', async () => {
    await s.reset();
    const head = (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
    const carol = await init('carol');
    const denied = await tool('carol', carol, 'waystone_post', { board: 'alpha', channel: 'x', text: 'y' });
    assert.match(denied.text, /^forbidden: /);
    assert.equal((await s.req('GET', '/events/head', { person: 'alice' })).body.cursor, head);
    const alice = await init('alice');
    const card = { board: 'alpha', channel: 'r/c', status: 'needs-decision', asked: 'a', did: 'd', question: 'which?', options: [{ label: 'A' }, { label: 'B' }], for: 'dave', id: 'card1' };
    const a = await tool('alice', alice, 'waystone_card', card);
    const b = await tool('alice', alice, 'waystone_card', card);
    assert.deepEqual([b.json.replayed, b.json.message.id], [true, a.json.message.id]);
    const dave = await init('dave');
    const args = { board: 'alpha', id: a.json.message.id, answer: 'A', as: 'user', idempotencyKey: 'r1' };
    const first = await tool('dave', dave, 'waystone_resolve', args);
    assert.equal(first.isError, false, first.text);
    assert.equal((await tool('dave', dave, 'waystone_resolve', args)).json.replayed, true);
  });
});

describe('inline content of any size within the body (B5 review IMPORTANT-2)', () => {
  const FOUR_MIB = 4 * 1024 * 1024;
  const item = (n) => ({ contentBase64: Buffer.alloc(n, 7).toString('base64'), name: 'big.bin' });
  const stored = (srv, n) => srv.app.store.get('SELECT 1 FROM files WHERE sha256 = ?', createHash('sha256').update(Buffer.alloc(n, 7)).digest('hex')) !== undefined;

  test(`R-MCP-8: with maxInlineFileBytes at 25 MiB, an inline item of ${FOUR_MIB} bytes is stored`, async () => {
    const big = await testServer({ limits: { maxInlineFileBytes: 25 * 1024 * 1024 } });
    try {
      const m = mcpClient(big);
      const sid = await m.init('alice');
      const r = await m.tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'big/x', text: 'big', attachments: [item(FOUR_MIB)] });
      assert.equal(r.isError, false, r.text);
      assert.equal(stored(big, FOUR_MIB), true);
    } finally {
      await big.close();
    }
  });

  test(`R-MCP-8: with the default maxInlineFileBytes, an inline item of ${FOUR_MIB} bytes is proof_too_large, and so is a malformed one that long`, async () => {
    const sid = await init('alice');
    const r = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'big/x', text: 'big', attachments: [item(FOUR_MIB)] });
    assert.match(r.text, new RegExp(`^proof_too_large: attachment 0: the inline content is ${FOUR_MIB} bytes; the limit is 1048576`));
    assert.match(r.text, /\nhint: upload a larger file with PUT \/files/);
    assert.equal(stored(s, FOUR_MIB), false);
    const bad = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'big/x', text: 'big', attachments: [{ contentBase64: `${'A'.repeat(5592404)}!` }] });
    assert.match(bad.text, /^proof_too_large: /);
    for (const [b64, ok] of [['', true], ['QQ==', true], ['QUI=', true], ['QUJD', true], ['QUJ', false], ['Q===', false], ['QU=I', false], ['QUJD\n', false], ['QUJ!', false]]) {
      const t = await tool('alice', sid, 'waystone_post', { board: 'alpha', channel: 'b64/x', text: 't', attachments: [{ contentBase64: b64 }] });
      assert.equal(/contentBase64 is not base64/.test(t.text), !ok, JSON.stringify(b64));
    }
  });
});

describe('stubs (B5 review NIT-1)', () => {
  test('D-42: a stub read names its board: an ID from another board, under a board the person cannot read, answers as a missing ID', async () => {
    await s.reset();
    const onBeta = (await s.req('POST', '/boards/beta/messages', { person: 'alice', body: { channel: 'x', text: 'beta' } })).body.message.id;
    const onAlpha = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'x', text: 'alpha' } })).body.message.id;
    const sid = await init('carol');
    const stub = await tool('carol', sid, 'waystone_read', { id: `alpha:${onAlpha}` });
    assert.deepEqual(Object.keys(stub.json.stub).sort(), ['board', 'id', 'ref', 'status', 'stub'], 'a stub of a message on alpha');
    const missing = 'msg_missing0000000000';
    const elsewhere = await tool('carol', sid, 'waystone_read', { id: `alpha:${onBeta}` });
    const none = await tool('carol', sid, 'waystone_read', { id: `alpha:${missing}` });
    assert.equal(elsewhere.isError, true);
    assert.equal(elsewhere.text.replaceAll(onBeta, missing), none.text);
  });
});

describe('links over MCP (the B4 rebase)', () => {
  const post = async (board, channel = 'l') => (await s.req('POST', `/boards/${board}/messages`, { person: 'alice', body: { channel, text: 't' } })).body.message.id;
  const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
  const types = async (h, board = 'alpha') => (await s.req('GET', `/events?boards=${board}&after=${h}`, { person: 'alice' })).body.events.map((e) => e.type);
  const SRC = { board: 'alpha', channel: 'c7/src', status: 'in-progress', asked: 'a', did: 'd', source: 'tracker' };

  test('R-INBOX-10, R-MCP-12: waystone_resolve closes a link notice named by its link ID, through its sync route, and replays on idempotencyKey', async () => {
    await s.reset();
    const src = await post('beta');
    const t = (await s.req('POST', '/boards/alpha/tasks', { person: 'alice', body: { channel: 'q/l', text: 't' } })).body.message.id;
    const lid = (await s.req('POST', `/boards/beta/messages/${src}/links`, { person: 'alice', body: { to: `alpha:${t}` } })).body.link.id;
    assert.equal((await s.req('POST', `/boards/alpha/tasks/${t}/claim`, { person: 'bob', body: {} })).status, 200);
    const links = async () => (await s.req('GET', '/inbox', { person: 'alice' })).body.items.filter((i) => i.type === 'link');
    assert.equal((await links()).length, 1, 'the claim opened a notice for alice');
    const sid = await init('alice');
    const bobs = await init('bob');
    assert.match((await tool('alice', sid, 'waystone_resolve', { id: `beta:${lid}`, dismiss: true })).text, /^as_required: /, 'the session actor is an agent');
    assert.match((await tool('bob', bobs, 'waystone_resolve', { id: `beta:${lid}`, dismiss: true, as: 'user' })).text, /^forbidden: /);
    const missing = await tool('alice', sid, 'waystone_resolve', { id: 'beta:lnk_000000000missing', dismiss: true, as: 'user' });
    assert.equal(missing.text, asText((await s.req('POST', '/boards/beta/links/lnk_000000000missing/resolve', { person: 'alice', body: { dismiss: true } })).body));
    const done = await tool('alice', sid, 'waystone_resolve', { id: `beta:${lid}`, dismiss: true, as: 'user', idempotencyKey: 'ln-1' });
    assert.equal(done.isError, false, done.text);
    assert.deepEqual([done.json.link.id, done.json.cursor], [lid, await head()]);
    assert.deepEqual(await links(), []);
    const again = await tool('alice', sid, 'waystone_resolve', { id: `beta:${lid}`, dismiss: true, as: 'user', idempotencyKey: 'ln-1' });
    assert.deepEqual([again.json.replayed, again.json.link.id, again.json.cursor], [true, lid, done.json.cursor]);
  });

  test('R-MOVE-5: waystone_read of a message that left a board the person cannot read follows it, as GET /refs does, and reads it where it is', async () => {
    const id = await post('alpha', 'mv');
    assert.equal((await s.req('POST', `/boards/alpha/messages/${id}/move`, { person: 'alice', body: { to: 'beta' } })).status, 200);
    const sid = await init('carol');
    const r = await tool('carol', sid, 'waystone_read', { id: `alpha:${id}` });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.json, (await s.req('GET', `/boards/beta/messages/${id}`, { person: 'carol' })).body);
  });

  test('R-CARD-7, R-EVT-9: waystone_card with links makes them in its step, and its cursor is its last link.added, as is its replay\'s on id', async () => {
    const [x, y] = [await post('beta'), await post('beta')];
    const sid = await init('alice');
    const h = await head();
    const r = await tool('alice', sid, 'waystone_card', { board: 'alpha', channel: 'c7/cursor', status: 'in-progress', asked: 'a', did: 'd', links: [`beta:${x}`, `beta:${y}`], id: 'c7-mcp' });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(await types(h), ['message.posted', 'link.added', 'link.added']);
    assert.equal(r.json.cursor, await head(), 'the cursor of the second link.added');
    assert.deepEqual((await s.req('GET', `/boards/alpha/messages/${r.json.message.id}`, { person: 'alice' })).body.links.map((l) => l.to.split(':').at(-1)), [x, y]);
    const again = await tool('alice', sid, 'waystone_card', { board: 'alpha', channel: 'c7/cursor', status: 'in-progress', asked: 'a', did: 'd', links: [`beta:${x}`, `beta:${y}`], id: 'c7-mcp' });
    assert.deepEqual([again.json.replayed, again.json.cursor, again.json.message.id], [true, r.json.cursor, r.json.message.id]);
  });

  test('R-SOURCE-2, R-CARD-7: over MCP a source card update that adds a link is a change, and the same links again are a replay that emits nothing', async () => {
    const target = await post('beta');
    const sid = await init('alice');
    const body = { ...SRC, sourceRef: 'L-1' };
    assert.equal((await tool('alice', sid, 'waystone_card', body)).isError, false);
    const h = await head();
    const linked = await tool('alice', sid, 'waystone_card', { ...body, links: [`beta:${target}`] });
    assert.equal(linked.isError, false, linked.text);
    assert.deepEqual([linked.json.replayed, linked.json.cursor], [undefined, await head()]);
    assert.deepEqual(await types(h), ['link.added'], 'its link.added, and no message.edited');
    const h2 = await head();
    const same = await tool('alice', sid, 'waystone_card', { ...body, links: [`beta:${target}`] });
    assert.deepEqual([same.json.replayed, same.json.cursor], [true, h2]);
    assert.equal(await head(), h2, 'a replay emits nothing');
  });

  test('R-IDEM-2, R-MCP-12: a key replay of a source card update over MCP (id) is replayed with that update\'s cursor; the JSON-RPC id is no key', async () => {
    const target = await post('beta');
    const sid = await init('alice');
    const body = { ...SRC, sourceRef: 'K-1', channel: 'c7/key' };
    assert.equal((await tool('alice', sid, 'waystone_card', { ...body, id: 'k-create' })).isError, false);
    for (const [key, b] of [['k-links', { ...body, did: 'd2', links: [`beta:${target}`] }], ['k-edit', { ...body, did: 'd3' }], ['k-same', { ...body, did: 'd3' }]]) {
      const first = await tool('alice', sid, 'waystone_card', { ...b, id: key });
      assert.equal(first.isError, false, `${key}: ${first.text}`);
      const h = await head();
      const again = await tool('alice', sid, 'waystone_card', { ...b, id: key });
      assert.deepEqual([again.json.replayed, again.json.cursor], [true, first.json.cursor], key);
      assert.equal(await head(), h, `${key}: the replay emits nothing`);
    }
    const call = (did) => rpc('alice', sid, { jsonrpc: '2.0', id: 'same-rpc-id', method: 'tools/call', params: { name: 'waystone_card', arguments: { ...body, did } } });
    const one = JSON.parse((await call('d4')).body.result.content[0].text);
    const two = JSON.parse((await call('d5')).body.result.content[0].text);
    assert.deepEqual([one.replayed, two.replayed], [undefined, undefined], 'two updates with one JSON-RPC id are two changes');
    assert.notEqual(two.cursor, one.cursor);
  });
});
