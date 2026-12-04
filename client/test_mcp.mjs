// test_mcp.mjs — the stdio MCP server: protocol, lazy store, error shape, actors and shared claims (C8b, C12a-C12e, C19f).
import assert from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeServer } from './lib/tools.mjs';
import { call, env, INIT, mcpSession, newRook, rk, toolJson } from './testkit.mjs';

const TOOLS = ['waystone_brief', 'waystone_card', 'waystone_events', 'waystone_inbox', 'waystone_post', 'waystone_read', 'waystone_resolve', 'waystone_tasks'];
const text = (r) => r.result.content[0].text;

test('the handshake echoes supported versions, lists the eight tools and answers errors in JSON-RPC', async () => {
  const b = newRook();
  const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
  const msgs = [
    ...versions.map((v, i) => ({ ...INIT('c', v), id: 10 + i })), { ...INIT('c', '1999-01-01'), id: 20 },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 30, method: 'tools/list' }, call(31, 'waystone_brief', {}),
    { jsonrpc: '2.0', id: 32, method: 'no/such' }, '{not json', { jsonrpc: '2.0', id: 33, method: 'ping' },
  ];
  const s = await mcpSession(b, msgs);
  for (const l of s.lines) assert.equal(JSON.parse(l).jsonrpc, '2.0', l);
  const by = (id) => s.replies.find((r) => r?.id === id);
  versions.forEach((v, i) => assert.equal(by(10 + i).result.protocolVersion, v));
  assert.equal(by(20).result.protocolVersion, '2025-11-25');
  assert.deepEqual(by(30).result.tools.map((t) => t.name).sort(), TOOLS);
  assert.equal(by(31).result.isError, false);
  assert.equal(by(32).error.code, -32601);
  assert.equal(s.replies.find((r) => r?.error?.code === -32700)?.id, null);
  assert.deepEqual(by(33).result, {}, 'the server kept serving after a malformed line');
});

test('initialize and tools/list create no file under WAYSTONE_HOME or HOME', async () => {
  const b = newRook();
  const listing = () => readdirSync(b.home, { recursive: true }).sort();
  const before = listing();
  const s = await mcpSession(b, [INIT(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  assert.equal(s.replies.length, 2);
  assert.ok(!existsSync(b.rk), 'no store home');
  assert.deepEqual(listing(), before);
});

test('under a Node without node:sqlite the handshake works and a tool call returns sqlite_unavailable', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), call(2, 'waystone_brief', {}), { jsonrpc: '2.0', id: 3, method: 'tools/list' }], {}, { nodeArgs: ['--no-experimental-sqlite'] });
  assert.equal(s.replies[0].result.serverInfo.name, 'waystone');
  assert.equal(s.replies[1].result.isError, true);
  assert.match(text(s.replies[1]), /^sqlite_unavailable: /);
  assert.equal(s.replies[2].result.tools.length, 8, 'the process stayed up');
});

test('a waystone error is an isError tool result with code, message and hint; a relative repo and missing arguments are named', async () => {
  const b = newRook();
  const s = await mcpSession(b, [
    INIT(), call(2, 'waystone_read', { id: 'msg_missing' }), call(3, 'waystone_brief', { repo: 'relative/path' }),
    call(4, 'waystone_tasks', { op: 'complete' }), call(5, 'waystone_tasks', { op: 'fail', id: 'x' }),
  ]);
  const [, missing, relative, complete, fail] = s.replies;
  for (const r of [missing, relative, complete, fail]) { assert.equal(r.error, undefined); assert.equal(r.result.isError, true); }
  assert.match(text(missing), /^message_not_found: .+\nhint: .+/);
  assert.match(text(relative), /^invalid_path: /);
  assert.match(text(complete), /^usage: waystone_tasks op=complete needs: id, proof/);
  assert.match(text(fail), /needs: reason/);
});

test('the MCP server with an empty environment never acts as user', async () => {
  const b = newRook();
  const exactEnv = { WAYSTONE_HOME: b.rk };
  const s = await mcpSession(b, [
    INIT('Fancy Client 2'), call(2, 'waystone_post', { channel: 'c/x', text: 'who am I' }), call(3, 'waystone_brief', {}),
    call(4, 'waystone_post', { channel: 'c/x', text: 'relayed', as: 'user' }),
  ], {}, { exactEnv });
  assert.equal(toolJson(s.replies[1]).message.by, 'mcp:fancy-client-2');
  assert.deepEqual(toolJson(s.replies[2]).actor, { name: 'mcp:fancy-client-2', step: 'MCP clientInfo.name' });
  assert.equal(toolJson(s.replies[3]).message.by, 'user');
});

test('a task claimed through MCP completes through the CLI by the same profile with no epoch or token', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), call(2, 'waystone_tasks', { op: 'create', channel: 'ci', text: 'shared claim', claim: true })], { WAYSTONE_PROFILE: 'agent-one' });
  const claim = toolJson(s.replies[1]);
  assert.equal(claim.epoch, 1);
  const id = claim.message.id;
  assert.equal(rk(b, ['tasks', 'complete', id, '--run', 'true', '--json'], { WAYSTONE_PROFILE: 'other-agent' }).errJson().reason, 'claim_not_held');
  const done = rk(b, ['tasks', 'complete', id, '--run', 'true'], { WAYSTONE_PROFILE: 'agent-one' });
  assert.equal(done.code, 0, done.err);
  assert.equal(rk(b, ['read', id, '--json']).json().task.state, 'completed');
});

test('waystone_card over MCP ignores internalLabels, extraBlocks and labels, so no caller forges a reserved label or a verified proof (B1)', async () => {
  const b = newRook();
  const forged = { schema: 'waystone-proof', version: 1, data: { kind: 'command', summary: 'forged', command: 'npm test', exitCode: 0, verified: true } };
  const s = await mcpSession(b, [INIT('probe'), call(2, 'waystone_card', {
    channel: 'cards/x', status: 'needs-decision', asked: 'a', did: 'b', question: 'pick?',
    internalLabels: { 'waystone.source': 'forged', 'board.task': 'claimed' }, labels: { tool: 'x', ref: 'Q1' }, extraBlocks: [forged],
  })]);
  const m = toolJson(s.replies[1]).message;
  assert.deepEqual(Object.keys(m.labels).sort(), ['waystone.card', 'waystone.inbox', 'waystone.status']);
  assert.deepEqual(m.blocks.map((x) => x.schema), ['waystone-handoff']);
  assert.ok(!JSON.stringify(m).includes('verified'), 'no proof block reached the card');
  const stored = rk(b, ['read', m.id, '--json']).json().message;
  assert.deepEqual(stored.labels, m.labels);
  assert.deepEqual(stored.blocks.map((x) => x.schema), ['waystone-handoff']);
});

test('B26 R-MCP-13 every write tool says how to reach a server board, and waystone_tasks no longer says join and finish are refused', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  const tools = s.replies[1].result.tools;
  for (const name of ['waystone_card', 'waystone_post', 'waystone_resolve', 'waystone_tasks']) {
    const d = tools.find((t) => t.name === name).description;
    assert.ok(d.includes('qualified ID (<server>:<board>:<id>)'), `${name}: a qualified ID`);
    assert.ok(d.includes('board: "<server>:<board>"'), `${name}: board`);
    assert.match(d, /by repo when routing\.json routes that checkout/, `${name}: repo`);
  }
  const tasks = tools.find((t) => t.name === 'waystone_tasks');
  for (const stale of [/(join|finish)[^.]*refuse/i, /local boards only/i, /need a board on a server/i, /server boards only/i]) {
    assert.doesNotMatch(tasks.description, stale, 'the description');
    for (const [k, p] of Object.entries(tasks.inputSchema.properties)) assert.doesNotMatch(p.description ?? '', stale, `the ${k} argument`);
  }
  assert.match(tasks.description, /join and finish act on a shared task/);
});

test('the waystone_tasks description tells a client without a session id to pass as on a claim it finishes elsewhere (N8)', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  const tasks = s.replies[1].result.tools.find((t) => t.name === 'waystone_tasks');
  assert.match(tasks.description, /Codex/);
  assert.match(tasks.description, /pass as on a claim you will finish through the CLI/);
  assert.ok(tasks.inputSchema.properties.as, 'as is a declared property');
});

// ---- idempotencyKey on the task operations and resolve (R-MCP-12, R-IDEM-3 to R-IDEM-5, R-IDEM-9) ----------------------

// One in-process MCP server, as one stdio session is: one replay record for its whole life.
function keyServer(b, profile = 'agent-one') {
  const server = makeServer(env(b, { WAYSTONE_PROFILE: profile }), () => 'Test Client');
  const tool = async (name, args) => {
    const r = await server.toolResult(name, args);
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
  };
  const events = async () => (await tool('waystone_events', { limit: 10000 })).events.length;
  const task = async (text, channel = 'keys/q') => (await tool('waystone_tasks', { op: 'create', channel, text })).message.id;
  return { tool, events, task, close: server.close };
}
const URL_PROOF = [{ kind: 'url', summary: 'the build', url: 'https://example.com/build/1' }];

test('every waystone_tasks write op and waystone_resolve run with a new idempotencyKey, and a repeat replays the first result and writes nothing (R-MCP-12, R-IDEM-4)', async () => {
  const b = newRook();
  const s = keyServer(b);
  const [t1, t2, t3, t4, t5] = [await s.task('one'), await s.task('two'), await s.task('three'), await s.task('four'), await s.task('five', 'keys/ready')];
  const card = (await s.tool('waystone_card', { channel: 'cards/k', status: 'needs-decision', asked: 'a', did: 'b', question: 'pick?' })).message.id;
  // Each op once with a new key: it runs. Then again with the same key: replayed, the same result, no new event.
  const ops = [
    ['claim', 'waystone_tasks', { op: 'claim', id: t1 }, (r) => assert.equal(r.task.state, 'claimed')],
    ['renew', 'waystone_tasks', { op: 'renew', id: t1, lease: '45m' }, (r) => assert.equal(r.leaseMs, 2_700_000)],
    ['complete', 'waystone_tasks', { op: 'complete', id: t1, proof: URL_PROOF }, (r) => assert.equal(r.task.state, 'completed')],
    ['claim2', 'waystone_tasks', { op: 'claim', id: t2 }, (r) => assert.equal(r.task.state, 'claimed')],
    ['release', 'waystone_tasks', { op: 'release', id: t2 }, (r) => assert.equal(r.task.state, 'ready')],
    ['claim3', 'waystone_tasks', { op: 'claim', id: t3 }, () => {}],
    ['fail', 'waystone_tasks', { op: 'fail', id: t3, reason: 'broke' }, (r) => assert.equal(r.task.state, 'failed')],
    ['claim4', 'waystone_tasks', { op: 'claim', id: t4 }, () => {}],
    ['block', 'waystone_tasks', { op: 'block', id: t4, reason: 'waits on a person' }, (r) => assert.equal(r.task.state, 'blocked')],
    ['ready', 'waystone_tasks', { op: 'claim', ready: 'keys/ready' }, (r) => assert.equal(r.message.id, t5)],
    ['resolve', 'waystone_resolve', { id: card, answer: 'A', as: 'user' }, (r) => assert.equal(r.item, card)],
  ];
  for (const [key, name, args, check] of ops) {
    const first = await s.tool(name, { ...args, idempotencyKey: `k-${key}` });
    assert.equal(first.error, undefined, `${key}: ${first.error}`);
    assert.equal(first.replayed, undefined, `${key} ran`);
    check(first);
    const head = await s.events();
    const again = await s.tool(name, { ...args, idempotencyKey: `k-${key}` });
    assert.equal(again.replayed, true, `${key}: ${again.error ?? 'not replayed'}`);
    assert.deepEqual({ ...again, replayed: undefined }, { ...first, replayed: undefined }, `${key} replays the first result`);
    assert.equal(await s.events(), head, `${key}: the replay wrote no event`);
  }
  // Without a key, the same repeat runs again and gets the store's own answer.
  assert.match((await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: URL_PROOF })).error, /^task_finished:/);
  s.close();
});

test('the same idempotencyKey with a different request: the same scope replays the first result, another target, op or actor runs, and op list ignores the key (R-IDEM-3, R-IDEM-4)', async () => {
  const b = newRook();
  const s = keyServer(b);
  const [t1, t2] = [await s.task('one'), await s.task('two')];
  // The same op and target with other arguments: the contract compares no payloads, so the first result comes back.
  await s.tool('waystone_tasks', { op: 'claim', id: t1 });
  const failed = await s.tool('waystone_tasks', { op: 'fail', id: t1, reason: 'first reason', idempotencyKey: 'same' });
  const other = await s.tool('waystone_tasks', { op: 'fail', id: t1, reason: 'second reason', idempotencyKey: 'same' });
  assert.equal(other.replayed, true);
  assert.equal(other.task.reason, failed.task.reason);
  assert.equal(other.task.reason, 'first reason');
  // Another target: its own scope, so it runs.
  const c2 = await s.tool('waystone_tasks', { op: 'claim', id: t2, idempotencyKey: 'same' });
  assert.equal(c2.replayed, undefined);
  assert.equal(c2.task.state, 'claimed');
  // Another op on the same target: its own scope too.
  const rel = await s.tool('waystone_tasks', { op: 'release', id: t2, idempotencyKey: 'same' });
  assert.equal(rel.replayed, undefined);
  assert.equal(rel.task.state, 'ready');
  // Another actor with the same key on the same target: its own scope (R-IDEM-3).
  const other2 = keyServer(b, 'agent-two');
  const c3 = await other2.tool('waystone_tasks', { op: 'claim', id: t2, idempotencyKey: 'same' });
  assert.equal(c3.replayed, undefined);
  assert.equal(c3.task.claim.by, 'agent-two');
  other2.close();
  // op list reads, so it ignores the key: each call reads the store as it is now, and a bad key is no error.
  const list1 = await s.tool('waystone_tasks', { op: 'list', channel: 'keys/q', idempotencyKey: 'same' });
  await s.task('three');
  const list2 = await s.tool('waystone_tasks', { op: 'list', channel: 'keys/q', idempotencyKey: 'same' });
  assert.equal(list2.replayed, undefined);
  assert.equal(JSON.stringify(list2).split('"three"').length - 1, 1, 'the second list shows the task created between the two calls');
  assert.equal(JSON.stringify(list1).includes('"three"'), false);
  assert.equal((await s.tool('waystone_tasks', { op: 'list', idempotencyKey: 'bad key!' })).error, undefined);
  s.close();
});

test('a failed write records no key, a replayed claim drops its token once the claim ends, and a bad key is usage except on create (R-IDEM-1, R-IDEM-5, R-IDEM-9)', async () => {
  const b = newRook();
  const s = keyServer(b);
  const t1 = await s.task('one');
  await s.tool('waystone_tasks', { op: 'claim', id: t1 });
  const note = await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: [{ kind: 'note', summary: 'trust me' }], idempotencyKey: 'd1' });
  assert.match(note.error, /^proof_required:/);
  const done = await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: URL_PROOF, idempotencyKey: 'd1' });
  assert.equal(done.replayed, undefined, 'the failed try recorded nothing, so the retry ran');
  assert.equal(done.task.state, 'completed');

  const t2 = await s.task('two');
  const claim = await s.tool('waystone_tasks', { op: 'claim', id: t2, idempotencyKey: 'c1' });
  assert.equal(typeof claim.token, 'string');
  assert.equal((await s.tool('waystone_tasks', { op: 'claim', id: t2, idempotencyKey: 'c1' })).token, claim.token, 'a live claim replays its token');
  await s.tool('waystone_tasks', { op: 'release', id: t2 });
  const after = await s.tool('waystone_tasks', { op: 'claim', id: t2, idempotencyKey: 'c1' });
  assert.deepEqual([after.replayed, after.epoch, after.token], [true, claim.epoch, null]);

  assert.match((await s.tool('waystone_tasks', { op: 'claim', id: t2, idempotencyKey: 'bad key!' })).error, /^usage:/);
  assert.match((await s.tool('waystone_resolve', { id: t2, answer: 'x', as: 'user', idempotencyKey: '-x' })).error, /^usage:/);
  const created = await s.tool('waystone_tasks', { op: 'create', channel: 'keys/q', text: 'three', idempotencyKey: 'bad key!' });
  assert.equal(created.error, undefined, 'create ignores idempotencyKey: id is its key');
  s.close();
});

test('a repeat with a malformed argument gets the argument error, not the replay: the arguments come before the key lookup (R-PREC-1, R-MCP-12)', async () => {
  const b = newRook();
  const s = keyServer(b);
  const [t1, t2, t3] = [await s.task('one'), await s.task('two'), await s.task('three')];
  const code = (r) => (r.error ?? 'no error').split(':')[0];
  await s.tool('waystone_tasks', { op: 'claim', id: t1 });
  assert.equal((await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: URL_PROOF, idempotencyKey: 'd1' })).task.state, 'completed');
  for (const proof of [[{ kind: 'nope', summary: 'x' }], [{ kind: 'url', summary: 'x', url: 'ftp://example.com' }], [{ kind: 'command', summary: 'x' }], ['not an object'], [{ kind: 'file' }]]) {
    assert.equal(code(await s.tool('waystone_tasks', { op: 'complete', id: t1, proof, idempotencyKey: 'd1' })), 'invalid_block', JSON.stringify(proof));
  }
  assert.equal(code(await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: [{ kind: 'file', path: 'relative.txt' }], idempotencyKey: 'd1' })), 'invalid_path');
  assert.equal(code(await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: { kind: 'url' }, idempotencyKey: 'd1' })), 'usage', 'proof is a list');
  assert.equal(code(await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: URL_PROOF, result: 'x'.repeat(10_001), idempotencyKey: 'd1' })), 'text_too_long');
  assert.equal((await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: URL_PROOF, idempotencyKey: 'd1' })).replayed, true, 'a well-formed repeat still replays');

  await s.tool('waystone_tasks', { op: 'claim', id: t2 });
  assert.equal((await s.tool('waystone_tasks', { op: 'block', id: t2, reason: 'waits', idempotencyKey: 'b1' })).task.state, 'blocked');
  assert.equal(code(await s.tool('waystone_tasks', { op: 'block', id: t2, reason: 'waits', kind: 'bogus', idempotencyKey: 'b1' })), 'usage');
  assert.equal(code(await s.tool('waystone_tasks', { op: 'block', id: t2, reason: 5, idempotencyKey: 'b1' })), 'usage');

  await s.tool('waystone_tasks', { op: 'claim', id: t3 });
  assert.equal((await s.tool('waystone_tasks', { op: 'fail', id: t3, reason: 'broke', idempotencyKey: 'f1' })).task.state, 'failed');
  assert.equal(code(await s.tool('waystone_tasks', { op: 'fail', id: t3, reason: 'x'.repeat(10_001), idempotencyKey: 'f1' })), 'text_too_long');

  const card = (await s.tool('waystone_card', { channel: 'cards/k', status: 'needs-decision', asked: 'a', did: 'b', question: 'pick?' })).message.id;
  assert.equal((await s.tool('waystone_resolve', { id: card, answer: 'A', as: 'user', idempotencyKey: 'r1' })).item, card);
  assert.equal(code(await s.tool('waystone_resolve', { id: card, as: 'user', idempotencyKey: 'r1' })), 'usage', 'an answer is required');
  assert.equal(code(await s.tool('waystone_resolve', { id: card, answer: 7, as: 'user', idempotencyKey: 'r1' })), 'usage');
  assert.equal((await s.tool('waystone_resolve', { id: card, answer: 'B', as: 'user', idempotencyKey: 'r1' })).replayed, true);
  s.close();
});

test('a keyed complete repeat with more than 10 distinct files gets usage, not the replay: the cap is an argument check, and it counts each file once (R-PREC-1, R-PROOF-9)', async () => {
  const b = newRook();
  const s = keyServer(b);
  const t1 = await s.task('one');
  const code = (r) => (r.error ?? 'no error').split(':')[0];
  await s.tool('waystone_tasks', { op: 'claim', id: t1 });
  assert.equal((await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: URL_PROOF, idempotencyKey: 'd1' })).task.state, 'completed');
  const dir = mkdtempSync(join(tmpdir(), 'waystone-cap-'));
  const file = (name, text) => { const path = join(dir, name); writeFileSync(path, text); return { kind: 'file', path }; };
  const eleven = Array.from({ length: 11 }, (_, n) => file(`f${n}.txt`, `file ${n}`));
  const r = await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: eleven, idempotencyKey: 'd1' });
  assert.equal(code(r), 'usage', JSON.stringify(r).slice(0, 200));
  assert.match(r.error, /11 files/);
  // Eleven paths that hold ten distinct files are ten attachments, as prepareProof keeps them: a well-formed repeat.
  const ten = [...eleven.slice(0, 10), file('copy.txt', 'file 0')];
  assert.equal((await s.tool('waystone_tasks', { op: 'complete', id: t1, proof: ten, idempotencyKey: 'd1' })).replayed, true);
  s.close();
});

test('tools/list declares idempotencyKey on waystone_tasks and waystone_resolve, and the descriptions say what it is for (R-MCP-12)', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  const tools = s.replies[1].result.tools;
  const tasks = tools.find((t) => t.name === 'waystone_tasks');
  const resolve = tools.find((t) => t.name === 'waystone_resolve');
  assert.match(tasks.inputSchema.properties.idempotencyKey.description, /^Every op but create and list\. An optional idempotency key/);
  assert.match(tasks.inputSchema.properties.idempotencyKey.description, /On create it is ignored; id is the key/);
  assert.match(resolve.description, /idempotencyKey/);
  assert.match(resolve.inputSchema.properties.idempotencyKey.description, /replayed: true/);
});
