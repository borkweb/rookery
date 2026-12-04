// test_mcp_routed.mjs — wave 5 Part B: the local MCP server routes writes to a server as the CLI does (B1 to B27, the
// rulings R6 to R15 of the spec review). Every test runs mcp.mjs against the fake server and reads its request log, the
// outbox (state.db) and the tool results. Pending lane C (routed MCP on w5-client) until it lands.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { applied, errorBody, HANG, metaBody, startFake } from './fakeserver.mjs';
import { ALICE, briefJson, call, env, INIT, MCP, mcpSession, mkRepo, newRook, NODE, outboxOps, rk, rkAsync, syncAsync, tokenEnv, writeAsync, writeRouting } from './testkit.mjs';
import { BASE_CAPS } from './test_pull_kit.mjs';
import { serveShared } from './test_shared_kit.mjs';

const KEY = 'git.example.test/org/web';
const OTHER_KEY = 'git.example.test/org/other';
const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString(), WAYSTONE_JITTER: '0' });
const SHORT = { WAYSTONE_NET_TIMEOUT_MS: '300' };
const QID = 'example:team-web:msg_0000000000aa';

// Two servers, example and other; the checkout `web` routes to example:team-web, `elsewhere` to other:ops.
async function routed({ url, meta } = {}) {
  const b = newRook();
  const f = await startFake({ name: 'example', ...(meta ? { meta } : {}) });
  const g = await startFake({ name: 'other' });
  const repo = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
  const elsewhere = mkRepo(b, 'elsewhere', { origin: `https://${OTHER_KEY}.git` });
  writeRouting(b, {
    servers: { example: { url: url ? url(f) : f.url, token: 'env:WAYSTONE_TOKEN' }, other: { url: g.url, token: 'env:WAYSTONE_TOKEN' } },
    projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }, { remotes: [OTHER_KEY], server: 'other', board: 'ops' }],
  });
  return { b, f, g, repo, elsewhere, close: async () => { await f.close(); await g.close(); } };
}

// One tool result: isError, the text, and the text parsed as JSON when it is JSON.
function outOf(reply) {
  assert.ok(reply?.result, `a tool result: ${JSON.stringify(reply)}`);
  const text = reply.result.content[0].text;
  let json = null;
  try { json = JSON.parse(text); } catch { /* an error text */ }
  return { isError: reply.result.isError, text, json };
}

// One mcp.mjs run: initialize, then each [tool, args] in order. Every stdout line must be JSON-RPC (B17).
async function mcp(b, calls, extra = {}, client = 'Test Client') {
  const s = await mcpSession(b, [INIT(client), ...calls.map(([name, args], i) => call(i + 2, name, args))], tokenEnv(ALICE, extra));
  for (const l of s.lines) assert.strictEqual(JSON.parse(l).jsonrpc, '2.0', `stdout holds only JSON-RPC: ${l}`);
  return { ...s, out: calls.map((_, i) => outOf(s.replies.find((r) => r?.id === i + 2))) };
}

// An mcp.mjs process that the test talks to one message at a time.
function liveMcp(b, extra = {}) {
  const p = spawn(NODE, [MCP], { env: env(b, tokenEnv(ALICE, extra)), cwd: b.root });
  const waiting = new Map();
  const replies = [];
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line) continue;
      const r = JSON.parse(line);
      replies.push(r);
      waiting.get(r.id)?.(r);
    }
  });
  const exited = new Promise((r) => p.on('close', (code, sig) => r({ code, sig })));
  let id = 100;
  const send = (m) => { p.stdin.write(`${JSON.stringify(m)}\n`); return m.id === undefined ? null : new Promise((r) => waiting.set(m.id, r)); };
  return {
    p, replies, exited,
    init: () => send(INIT()),
    call: (name, args) => send(call(++id, name, args)).then(outOf),
    send,
    end: () => { p.stdin.end(); return exited; },
    kill: () => { p.kill('SIGKILL'); return exited; },
  };
}

const dbFiles = (b) => (existsSync(b.rk) ? readdirSync(b.rk).filter((n) => n.endsWith('.db')).sort() : []);
const stateDb = (b, name = 'example') => join(b.rk, 'servers', name, 'state.db');
const opsIn = (b, name = 'example') => {
  if (!existsSync(stateDb(b, name))) return [];
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(stateDb(b, name), { readOnly: true });
  try { return db.prepare('SELECT * FROM ops ORDER BY seq').all(); } finally { db.close(); }
};
const sentOps = (f) => f.batches().flat();
const usageText = (o, message) => {
  assert.strictEqual(o.isError, true, o.text);
  assert.ok(o.text.startsWith(`usage: ${message}`), `usage: ${message}\ngot: ${o.text}`);
};

test('B1 R-ROUTE-C5 R-ROUTE-C8 the read tools never route: no request and no server store, in any argument form', async () => {
  const { b, f, g, repo, close } = await routed();
  try {
    assert.strictEqual(rk(b, ['post', 'c', 'a local board exists', '--json']).code, 0);
    const s = await mcp(b, [
      ['waystone_brief', { repo }], ['waystone_inbox', { repo }], ['waystone_read', { channel: 'c' }], ['waystone_read', { id: QID }],
      ['waystone_events', {}], ['waystone_tasks', { op: 'list' }], ['waystone_tasks', { op: 'list', repo }],
    ]);
    assert.deepStrictEqual(s.out.slice(0, 3).concat(s.out.slice(4)).map((o) => o.isError), [false, false, false, false, false, false], s.out.map((o) => o.text).join('\n'));
    assert.deepStrictEqual([f.log, g.log], [[], []], 'no request to either server');
    assert.ok(!existsSync(stateDb(b)) && !existsSync(stateDb(b, 'other')), 'no servers/<name>/state.db');
  } finally { await close(); }
});

test('B22 R6 R-ROUTE-C8 waystone_read with a qualified id reads the copy offline; other reads of a server board are usage', async () => {
  const { b, f, repo, close } = await routed();
  try {
    f.meta.capabilities = ['batch', 'board-snapshot', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move', 'shared-tasks'];
    f.addBoard('team-web');
    const root = f.post('team-web', { text: 'on the server' }).id;
    const sync = await rkAsync(b, ['sync', '--json'], tokenEnv(ALICE), { cwd: repo });
    assert.strictEqual(sync.code, 0, sync.err);
    const q = `example:team-web:${root}`;
    const cliRead = await rkAsync(b, ['read', q, '--json'], tokenEnv(ALICE), { cwd: repo });
    assert.strictEqual(cliRead.code, 0, cliRead.err);
    f.clear();
    const forms = [
      ['waystone_read', { channel: 'c', board: 'example:team-web' }], ['waystone_events', { board: 'example:team-web' }],
      ['waystone_tasks', { op: 'list', board: 'example:team-web' }], ['waystone_brief', { board: 'example:team-web' }],
      ['waystone_inbox', { board: 'example:team-web' }],
    ];
    const s = await mcp(b, [['waystone_read', { id: q }], ['waystone_read', { id: 'example:team-web:msg_0000000000zz' }], ...forms]);
    assert.strictEqual(s.out[0].isError, false, s.out[0].text);
    assert.deepStrictEqual(s.out[0].json, JSON.parse(cliRead.out), 'the same JSON as waystone read <q> --json');
    assert.strictEqual(s.out[1].isError, true);
    assert.ok(s.out[1].text.startsWith('message_not_found: '), s.out[1].text);
    forms.forEach(([tool], i) => usageText(s.out[i + 2], `${tool} reads local boards; read a server thread from the copy with waystone_read and its qualified id`));
    assert.deepStrictEqual(f.log, [], 'no request');
  } finally { await close(); }
});

test('B3 R-ROUTE-C7 R15 an explicit server board routes a create; an unknown server and another project are usage', async () => {
  const { b, f, g, elsewhere, close } = await routed();
  try {
    const s = await mcp(b, [
      ['waystone_post', { channel: 'c', text: 'explicit', board: 'example:team-web' }],
      ['waystone_post', { channel: 'c', text: 'no such server', board: 'nowhere:web' }],
      ['waystone_post', { channel: 'c', text: 'wrong server', board: 'example:team-web', repo: elsewhere }],
      ['waystone_post', { channel: 'c', text: 'R15: no repo, any configured server', board: 'other:ops' }],
    ]);
    assert.deepStrictEqual([s.out[0].isError, s.out[0].json?.state, s.out[0].json?.where], [false, 'sent', 'example:team-web'], s.out[0].text);
    assert.strictEqual(s.out[1].isError, true, s.out[1].text);
    assert.ok(s.out[1].text.startsWith('usage: '), s.out[1].text);
    usageText(s.out[2], "this checkout's project goes to other, so board cannot name example");
    assert.deepStrictEqual([s.out[3].json?.state, s.out[3].json?.where], ['sent', 'other:ops'], s.out[3].text);
    assert.deepStrictEqual(sentOps(f).map((o) => o.body?.text), ['explicit']);
    assert.deepStrictEqual(sentOps(g).map((o) => o.body?.text), ['R15: no repo, any configured server']);
  } finally { await close(); }
});

test('B25 R6 a plain local board on a write that routes is usage, and nothing is queued', async () => {
  const { b, f, repo, close } = await routed();
  try {
    const s = await mcp(b, [
      ['waystone_post', { channel: 'c', text: 'routed, but named', repo, board: 'general' }],
      ['waystone_card', { status: 'in-progress', asked: 'a', did: 'd', repo, board: 'general' }],
    ]);
    for (const o of s.out) usageText(o, 'board general picks a local board; a routed write goes to its server board');
    assert.deepStrictEqual([f.log, opsIn(b), dbFiles(b)], [[], [], []], 'no request, no op, no board file');
  } finally { await close(); }
});

test('B2 R6 a qualified id routes to its own board; a board on another server is usage', async () => {
  const { b, f, close } = await routed();
  try {
    f.answer = () => HANG; // keep the ops queued, to read their rows
    const s = await mcp(b, [
      ['waystone_tasks', { op: 'release', id: QID, board: 'other:ops' }],
      ['waystone_tasks', { op: 'release', id: QID, board: 'example:another', idempotencyKey: 'k-release-1' }],
      ['waystone_post', { re: QID, text: 'a reply', board: 'other:ops' }],
    ], SHORT);
    usageText(s.out[0], `board names the server other, but ${QID} is on example`);
    usageText(s.out[2], `board names the server other, but ${QID} is on example`);
    assert.strictEqual(s.out[1].isError, false, s.out[1].text);
    assert.deepStrictEqual(opsIn(b).map((o) => [o.op, o.board, o.target]), [['task.release', 'team-web', 'msg_0000000000aa']], 'on the same server, the id wins');
  } finally { await close(); }
});

test('B4 R7 R-ROUTE-C4 the checkout is the repo argument only: no repo stays local, and WAYSTONE_REPO never routes', async () => {
  const { b, f, repo, close } = await routed();
  try {
    const plain = mkRepo(b, 'plain');
    const s = await mcp(b, [
      ['waystone_post', { channel: 'c', text: 'no repo' }],
      ['waystone_post', { channel: 'c', text: 'unlisted repo', repo: plain }],
      ['waystone_post', { channel: 'c', text: 'routed by repo', repo }],
    ], { WAYSTONE_REPO: KEY });
    assert.deepStrictEqual(s.out.map((o) => o.json?.where), ['local', 'local', 'example:team-web'], s.out.map((o) => o.text).join('\n'));
    assert.deepStrictEqual(sentOps(f).map((o) => o.body?.text), ['routed by repo']);
  } finally { await close(); }
});

test('B5 R-ROUTE-C9 a routed write opens and creates no local board', async () => {
  const { b, repo, close } = await routed();
  try {
    const s = await mcp(b, [
      ['waystone_post', { channel: 'c', text: 'routed', repo }],
      ['waystone_post', { channel: 'c', text: 'explicit', board: 'example:team-web' }],
      ['waystone_tasks', { op: 'claim', id: QID }],
    ]);
    for (const o of s.out) assert.strictEqual(o.isError, false, o.text);
    assert.deepStrictEqual(dbFiles(b), [], 'no <home>/*.db');
  } finally { await close(); }
});

test('B6 R12 R-MCP-12 keys pass through; a repeat of a queued op returns the same op; no key gets rk-<24 hex>', async () => {
  const { b, f, repo, close } = await routed();
  try {
    f.answer = () => HANG;
    const post = { channel: 'c', text: 'keyed', repo, id: 'msg_0000000000k1' };
    const release = { op: 'release', id: QID, idempotencyKey: 'k-release-1' };
    const s = await mcp(b, [['waystone_post', post], ['waystone_post', post], ['waystone_tasks', release], ['waystone_tasks', release], ['waystone_post', { channel: 'c', text: 'no key', repo }]], SHORT);
    for (const o of s.out) assert.deepStrictEqual([o.isError, o.json?.state], [false, 'queued'], o.text);
    assert.strictEqual(s.out[0].json.op, s.out[1].json.op, 'the repeated post is the same op');
    assert.strictEqual(s.out[2].json.op, s.out[3].json.op, 'the repeated release is the same op');
    const rows = opsIn(b);
    assert.strictEqual(rows.length, 3, `one row for each distinct op: ${JSON.stringify(rows.map((r) => r.op))}`);
    const keys = rows.map((r) => JSON.parse(r.body ?? 'null')?.idempotencyKey ?? r.key ?? r.idempotency_key);
    assert.strictEqual(keys[0], 'msg_0000000000k1');
    assert.strictEqual(keys[1], 'k-release-1');
    assert.match(String(keys[2]), /^rk-[0-9a-f]{24}$/);
  } finally { await close(); }
});

test('B6 R12 a retry with the key of a refused or expired op queues a new op; while the first is queued, the key returns it', async () => {
  const { b, f, repo, close } = await sharedRouted();
  try {
    // Refused: the server says 403 to the first release; the retry with its key is a new op.
    f.opResult = () => ({ status: 403, error: errorBody('forbidden') });
    const release = { op: 'release', id: QID, idempotencyKey: 'k-r12-release' };
    const [refused] = (await mcp(b, [['waystone_tasks', release]])).out;
    assert.strictEqual(refused.isError, true, refused.text);
    const refusedOp = opsIn(b).find((o) => o.key === 'k-r12-release');
    assert.strictEqual(refusedOp?.state, 'refused', JSON.stringify(refusedOp));
    f.opResult = null;
    f.answer = () => HANG;
    const again = (await mcp(b, [['waystone_tasks', release], ['waystone_tasks', release]], SHORT)).out;
    for (const o of again) assert.deepStrictEqual([o.isError, o.json?.state], [false, 'queued'], o.text);
    assert.notStrictEqual(again[0].json.op, refusedOp.id, 'the retry is a new op');
    assert.strictEqual(again[1].json.op, again[0].json.op, 'while it is queued, the same key returns it');
    // Expired: a join queued with a 10m lease expires at 11 minutes; the same key then queues a new op.
    f.answer = () => ({ status: 503, body: errorBody('unavailable') });
    const join = { op: 'join', id: 'example:team-web:msg_0000000000bb', lease: '10m', idempotencyKey: 'k-r12-join' };
    const [first] = (await mcp(b, [['waystone_tasks', join]], at(T0))).out;
    assert.strictEqual(first.json?.state, 'queued', first.text);
    const later = at(T0 + 11 * 60_000);
    await syncAsync(b, ['--now'], later, repo);
    assert.strictEqual(outboxOps(b, later).find((x) => x.id === first.json.op)?.state, 'expired');
    const [retry] = (await mcp(b, [['waystone_tasks', join]], later)).out;
    assert.strictEqual(retry.json?.state, 'queued', retry.text);
    assert.notStrictEqual(retry.json.op, first.json.op, 'the retry of an expired op is a new op');
  } finally { await close(); }
});

// While the server answers a batch, another process holds state.db with BEGIN EXCLUSIVE, so the write cannot record
// its outcome after the commit. Returns a release function.
function holdStateWhileAnswering(b, f) {
  let holder = null;
  const answer = applied('example');
  f.opResult = (op, i, req) => {
    if (!holder) {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      holder = new DatabaseSync(stateDb(b));
      holder.exec('BEGIN EXCLUSIVE');
    }
    return answer(op, i, req);
  };
  return () => { try { holder?.exec('ROLLBACK'); } catch { /* not in a transaction */ } holder?.close(); holder = null; };
}

test('review r1 a store error after the ops are committed is queued with store_busy in detail, on the CLI and the MCP, and leaves one op', async () => {
  for (const surface of ['cli', 'mcp']) {
    const { b, f, repo, close } = await routed();
    let release = () => {};
    try {
      const before = opsIn(b).length;
      release = holdStateWhileAnswering(b, f);
      let result;
      if (surface === 'cli') {
        const r = await rkAsync(b, ['post', 'c', 'while busy', '--idempotency-key', 'k-busy', '--json'], tokenEnv(ALICE), { cwd: repo });
        assert.strictEqual(r.code, 0, `cli: ${r.out} ${r.err}`);
        result = JSON.parse(r.out);
        assert.match(r.err, new RegExp(`^waystone: ${result.op}: .*store_busy`, 'm'), `cli: stderr names the op and store_busy: ${r.err}`);
      } else {
        const [o] = (await mcp(b, [['waystone_post', { channel: 'c', text: 'while busy', repo, id: 'msg_0000000000kb' }]])).out;
        assert.strictEqual(o.isError, false, `mcp: ${o.text}`);
        result = o.json;
      }
      release();
      assert.strictEqual(result.state, 'queued', `${surface}: ${JSON.stringify(result)}`);
      assert.match(result.op, /^op_[0-9]{12}$/, surface);
      assert.match(result.detail, /store_busy/, `${surface}: detail`);
      assert.strictEqual(opsIn(b).length, before + 1, `${surface}: exactly one op is in the outbox for the write`);
    } finally { release(); await close(); }
  }
});

test('B7 R9 R-MCP-5 a sent result: the CLI JSON plus ref, where, state and op; a local result says where: local', async () => {
  const { b, repo, close } = await routed();
  try {
    const s = await mcp(b, [['waystone_post', { channel: 'c', text: 'routed', repo }], ['waystone_post', { channel: 'c', text: 'local' }]]);
    const [sent, local] = s.out;
    assert.strictEqual(sent.isError, false, sent.text);
    assert.deepStrictEqual([sent.json.state, sent.json.where], ['sent', 'example:team-web']);
    assert.match(sent.json.op, /^op_[0-9]{12}$/);
    assert.match(sent.json.ref, /^example:team-web:msg_/);
    assert.strictEqual(sent.json.message?.text, 'routed', 'the server result is in it');
    assert.deepStrictEqual([local.isError, local.json?.where, local.json?.message?.text], [false, 'local', 'local']);
  } finally { await close(); }
});

test('B8 R-SYNC-C2 a queued result has exactly ref, where, state, op, reason and detail', async () => {
  const { b, f, repo, close } = await routed();
  try {
    f.answer = () => HANG;
    const s = await mcp(b, [['waystone_post', { channel: 'c', text: 'waits', repo }]], SHORT);
    const [o] = s.out;
    assert.strictEqual(o.isError, false, o.text);
    assert.deepStrictEqual(Object.keys(o.json).sort(), ['detail', 'op', 'reason', 'ref', 'state', 'where']);
    assert.deepStrictEqual([o.json.state, o.json.reason, o.json.where], ['queued', 'unreachable', 'example:team-web']);
    assert.match(o.json.detail, /^example did not answer/);
  } finally { await close(); }
});

test('B13 R-VER-C8 a routed join on a server without shared-tasks stays queued with capability_missing', async () => {
  const meta = metaBody('example', { capabilities: ['batch', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move'] });
  const { b, f, close } = await routed({ meta });
  try {
    const s = await mcp(b, [['waystone_tasks', { op: 'join', id: QID }]]);
    assert.deepStrictEqual([s.out[0].isError, s.out[0].json?.state, s.out[0].json?.reason], [false, 'queued', 'capability_missing:shared-tasks'], s.out[0].text);
    assert.deepStrictEqual(f.batches(), [], 'no batch');
  } finally { await close(); }
});

test('B9 R8 a refused result is isError, names the server reason and the op, and the op stays refused', async () => {
  const { b, f, repo, close } = await routed();
  try {
    f.opResult = () => ({ status: 403, error: errorBody('forbidden') });
    const s = await mcp(b, [['waystone_post', { channel: 'c', text: 'refused', repo }]]);
    const [o] = s.out;
    assert.strictEqual(o.isError, true, o.text);
    const [op] = outboxOps(b, {}, repo).filter((x) => x.state === 'refused').map((x) => x.id);
    assert.ok(op, 'the op stays in the outbox as refused');
    assert.ok(o.text.startsWith('forbidden: '), o.text);
    assert.ok(o.text.endsWith(`\nhint: the op ${op} stays in the outbox as refused: waystone outbox retry ${op} --server example sends it again; waystone outbox drop ${op} --server example removes it`), o.text);
  } finally { await close(); }
});

test('B10 R-MCP-5 R-ROUTE-C7 an error before the queue is isError with code, message and hint; nothing is queued and nothing is sent', async () => {
  const { b, f, repo, close } = await routed();
  try {
    const file = join(b.root, 'a-file.txt');
    writeFileSync(file, 'some bytes\n');
    const cases = [
      ['usage', 'a bad argument', ['waystone_tasks', { op: 'create', channel: 'q', text: 'x', participation: 'shared', max: 0, repo }]],
      ['usage', 'attachments, not routed yet', ['waystone_post', { channel: 'c', text: 'x', attachments: [{ path: file }], repo }]],
      ['usage', 'a file proof item, not routed yet', ['waystone_tasks', { op: 'complete', id: QID, proof: [{ kind: 'file', path: file }] }]],
      ['invalid_path', 'a relative repo', ['waystone_post', { channel: 'c', text: 'x', repo: 'relative/web' }]],
      ['invalid_profile', 'a bad as', ['waystone_post', { channel: 'c', text: 'x', as: 'Not A Profile!', repo }]],
    ];
    const s = await mcp(b, cases.map((c) => c[2]));
    cases.forEach(([code, what], i) => {
      const o = s.out[i];
      assert.strictEqual(o.isError, true, `${what}: ${o.text}`);
      assert.match(o.text, new RegExp(`^${code}: [^\\n]+\\nhint: [^\\n]+$`), `${what}: <code>: <message>, then hint: <hint>`);
    });
    assert.deepStrictEqual([opsIn(b), f.log], [[], []], 'nothing is queued and nothing is sent');
  } finally { await close(); }
});

// B10: each object or list argument of a write tool has its schema's type, checked before the route step.
const OBJECT_HINT = (k) => `pass ${k} as a JSON object, or leave it out`;
const LIST_HINT = (k) => `pass ${k} as a JSON array, or leave it out`;
const BAD_SHAPES = [
  ['post labels', 'waystone_post', { channel: 'c1', text: 'x', labels: 'not a map' }, 'labels is an object', OBJECT_HINT('labels')],
  ['post blocks', 'waystone_post', { channel: 'c1', text: 'x', blocks: {} }, 'blocks is a list of {schema, data} objects', LIST_HINT('blocks')],
  ['post attachments', 'waystone_post', { channel: 'c1', text: 'x', attachments: {} }, 'attachments is a list of objects', LIST_HINT('attachments')],
  ['tasks create labels', 'waystone_tasks', { op: 'create', channel: 'c1', text: 'x', labels: 'not a map' }, 'labels is an object', OBJECT_HINT('labels')],
  ['tasks create needs', 'waystone_tasks', { op: 'create', channel: 'c1', text: 'x', needs: 'x' }, 'needs is a list of strings', LIST_HINT('needs')],
  ['claim-ready labels', 'waystone_tasks', { op: 'claim', ready: 'c1', labels: 'x' }, 'labels is an object', OBJECT_HINT('labels')],
  ['card proof', 'waystone_card', { channel: 'c1', status: 'done', asked: 'a', did: 'd', proof: {} }, 'proof is a list of proof items', 'a url, file or command item; a note alone is not proof'],
  ['card options', 'waystone_card', { channel: 'c1', status: 'done', asked: 'a', did: 'd', options: ['A'] }, 'options is a list of objects', LIST_HINT('options')],
  ['tasks create needs with a null', 'waystone_tasks', { op: 'create', channel: 'c1', text: 'x', needs: [null] }, 'needs is a list of strings', LIST_HINT('needs')],
];

test('B10 R-MCP-5 a wrongly typed object or list argument is usage, locally and before the queue on a route; nothing is queued or sent', async () => {
  const local = await mcp(newRook(), BAD_SHAPES.map(([, tool, args]) => [tool, args]));
  const { b, f, repo, close } = await routed();
  try {
    const routedOut = (await mcp(b, BAD_SHAPES.map(([, tool, args]) => [tool, { ...args, repo }]))).out;
    BAD_SHAPES.forEach(([what, , , message, hint], i) => {
      for (const [where, o] of [['local', local.out[i]], ['routed', routedOut[i]]]) {
        assert.strictEqual(o.isError, true, `${what}, ${where}: ${o.text.slice(0, 200)}`);
        assert.strictEqual(o.text, `usage: ${message}\nhint: ${hint}`, `${what}, ${where}`);
      }
    });
    assert.deepStrictEqual([opsIn(b), f.log], [[], []], 'nothing is queued and nothing is sent');
  } finally { await close(); }
});

test('B10 R-SHARE-2 max, completion or blind without participation shared is usage over MCP, as on the CLI; nothing is queued or sent', async () => {
  const hint = 'add participation shared to create a shared task';
  const base = { op: 'create', channel: 'q', text: 'x' };
  const cases = [
    ['max alone', { ...base, max: 2 }, 'max needs participation shared'],
    ['max with participation null', { ...base, participation: null, max: 2 }, 'max needs participation shared'],
    ['completion on a single task', { ...base, participation: 'single', completion: 'all' }, 'completion needs participation shared'],
    ['blind alone', { ...base, blind: true }, 'blind needs participation shared'],
    ['max and blind', { ...base, max: 3, blind: true }, 'max and blind need participation shared'],
    ['all three on a single task', { ...base, participation: 'single', max: 2, completion: 'all', blind: true }, 'max, completion and blind need participation shared'],
  ];
  const local = await mcp(newRook(), cases.map(([, a]) => ['waystone_tasks', a]));
  const { b, f, repo, close } = await routed();
  try {
    const out = (await mcp(b, cases.map(([, a]) => ['waystone_tasks', { ...a, repo }]))).out;
    cases.forEach(([what, , message], i) => {
      for (const [where, o] of [['local', local.out[i]], ['routed', out[i]]]) assert.strictEqual(o.text, `usage: ${message}\nhint: ${hint}`, `${what}, ${where}`);
    });
    assert.deepStrictEqual([opsIn(b), f.log], [[], []], 'nothing is queued and nothing is sent');
    // blind: false counts as not set: a single task.
    const [plain] = (await mcp(b, [['waystone_tasks', { ...base, text: 'blind false', blind: false, repo }]])).out;
    assert.deepStrictEqual([plain.isError, plain.json?.state], [false, 'sent'], plain.text);
    assert.deepStrictEqual(sentOps(f).map((o) => [o.op, o.body?.text, 'participation' in (o.body ?? {}), 'blind' in (o.body ?? {})]), [['task.create', 'blind false', false, false]], 'only the blind: false create is sent, as a single task');
    // The CLI keeps its own text.
    const cli = await rkAsync(b, ['tasks', 'create', 'q', 'x', '--max', '3', '--json'], tokenEnv(ALICE), { cwd: repo });
    const e = JSON.parse(cli.err.trim().split('\n').pop());
    assert.deepStrictEqual([cli.code, e.reason, e.message, e.hint], [2, 'usage', '--max needs --shared', 'add --shared to create a shared task']);
  } finally { await close(); }
});

test('R-MCP-10 B10 missing arguments come before shape errors, and a bad participation before its fields, locally and routed', async () => {
  const cases = [
    ['create with bad labels and no channel or text', { op: 'create', labels: 'x' }, 'waystone_tasks op=create needs: channel, text\nhint: pass channel, text'],
    ['complete with bad proof and no id', { op: 'complete', proof: {} }, 'waystone_tasks op=complete needs: id\nhint: pass id'],
    ['an unknown participation with a bad max', { op: 'create', channel: 'q', text: 'x', participation: 'SHARED', max: 0 }, 'participation is single or shared\nhint: pass participation "shared", or leave it out for a single task'],
    ['bad labels with a channel and text', { op: 'create', channel: 'q', text: 'x', labels: 'x' }, 'labels is an object\nhint: pass labels as a JSON object, or leave it out'],
    ['join with bad needs and no id', { op: 'join', needs: 'x' }, 'waystone_tasks op=join needs: id\nhint: pass id'],
    ['finish with bad proof and no id or outcome', { op: 'finish', proof: {} }, 'waystone_tasks op=finish needs: id, outcome\nhint: pass id, outcome'],
    ['finish with an id and bad labels', { op: 'finish', id: '@', labels: 'x' }, 'waystone_tasks op=finish needs: outcome\nhint: pass outcome'],
    ['a failed finish with bad labels and no reason', { op: 'finish', id: '@', outcome: 'failed', labels: 'x' }, 'waystone_tasks op=finish needs: reason\nhint: pass reason'],
  ];
  const withId = (a, id) => (a.id === '@' ? { ...a, id } : a); // a plain id locally, the qualified id on the route
  const local = await mcp(newRook(), cases.map(([, a]) => ['waystone_tasks', withId(a, 'msg_0000000000aa')]));
  const { b, f, repo, close } = await routed();
  try {
    const out = (await mcp(b, cases.map(([, a]) => ['waystone_tasks', { ...withId(a, QID), repo }]))).out;
    cases.forEach(([what, , message], i) => {
      for (const [where, o] of [['local', local.out[i]], ['routed', out[i]]]) {
        assert.strictEqual(o.isError, true, `${what}, ${where}: ${o.text}`);
        assert.strictEqual(o.text, `usage: ${message}`, `${what}, ${where}`);
      }
    });
    assert.deepStrictEqual([opsIn(b), f.log], [[], []], 'nothing is queued and nothing is sent');
  } finally { await close(); }
});

test('B11 R-LOCAL-C1 read-only mode refuses every write tool in every route form, with no request and no row', async () => {
  const { b, f, repo, close } = await routed();
  try {
    const calls = [
      ['waystone_post', { channel: 'c', text: 'x', repo }], ['waystone_post', { channel: 'c', text: 'x', board: 'example:team-web' }], ['waystone_post', { re: QID, text: 'x' }],
      ['waystone_card', { status: 'in-progress', asked: 'a', did: 'd', repo }], ['waystone_card', { status: 'in-progress', asked: 'a', did: 'd', board: 'example:team-web' }],
      ['waystone_resolve', { id: QID, answer: 'yes' }],
      ['waystone_tasks', { op: 'claim', id: QID }], ['waystone_tasks', { op: 'create', channel: 'c', text: 'x', repo }], ['waystone_tasks', { op: 'join', id: QID }],
    ];
    const s = await mcp(b, [...calls, ['waystone_tasks', { op: 'list' }]], { WAYSTONE_READONLY: '1' });
    s.out.slice(0, calls.length).forEach((o, i) => {
      assert.strictEqual(o.isError, true, `${calls[i][0]}: ${o.text}`);
      assert.ok(o.text.startsWith('read_only: '), `${calls[i][0]}: ${o.text}`);
    });
    assert.strictEqual(s.out.at(-1).isError, false, 'a list works');
    assert.deepStrictEqual([f.log, opsIn(b), dbFiles(b).filter((n) => n !== 'general.db')], [[], [], []], 'no request (not even meta), no op, no board file');
    const again = await mcp(b, [calls[0]], { WAYSTONE_READONLY: '0' });
    assert.strictEqual(again.out[0].json?.state, 'sent', 'WAYSTONE_READONLY=0 writes');
  } finally { await close(); }
});

test('B14 R11 R-MCP-7 the agent: as, the profile, the session, then mcp:<client>:<8 hex> for each process on routed writes only', async () => {
  const { b, f, repo, close } = await routed();
  try {
    const post = (text, extra = {}) => ['waystone_post', { channel: 'c', text, repo, ...extra }];
    const noProfile = { WAYSTONE_PROFILE: undefined };
    const one = await mcp(b, [post('one'), post('two'), ['waystone_post', { channel: 'c', text: 'local' }]], noProfile);
    const two = await mcp(b, [post('three')], noProfile);
    const agents = sentOps(f).map((o) => o.agent);
    assert.match(agents[0], /^mcp:test-client:[0-9a-f]{8}$/);
    assert.strictEqual(agents[1], agents[0], 'one suffix for each process');
    assert.match(agents[2], /^mcp:test-client:[0-9a-f]{8}$/);
    assert.notStrictEqual(agents[2], agents[0], 'another process, another suffix');
    assert.strictEqual(one.out[2].json?.message?.by, 'mcp:test-client', 'a local write keeps mcp:<client>');
    assert.strictEqual(two.out[0].isError, false);
    f.clear();
    const s = await mcp(b, [post('as bob', { as: 'bob' }), post('as user', { as: 'user' }), post('as a source', { as: 'source:ci' })], noProfile);
    await mcp(b, [post('profile')], { WAYSTONE_PROFILE: 'carol' });
    await mcp(b, [post('session')], { WAYSTONE_PROFILE: undefined, CLAUDE_CODE_SESSION_ID: 'abcdef1234567890' });
    const ops = sentOps(f);
    assert.deepStrictEqual(ops.map((o) => o.body?.text), ['as bob', 'as user', 'profile', 'session']);
    assert.strictEqual(ops[0].agent, 'bob');
    assert.ok(!('agent' in ops[1]), 'as user sends no agent');
    assert.strictEqual(ops[2].agent, 'carol');
    assert.strictEqual(ops[3].agent, 'claude:abcdef12');
    assert.ok(s.out[2].isError && s.out[2].text.startsWith('invalid_profile: '), s.out[2].text);
  } finally { await close(); }
});

test('B16 R-ROUTE-C1 no result holds the token, the URL or its userinfo', async () => {
  const { b, f, repo, close } = await routed({ url: (x) => x.url.replace('http://', 'http://u:p4ss@') });
  try {
    const token = 'tok-SECRET-1';
    const results = [];
    const run = async (calls) => { const s = await mcp(b, calls, { WAYSTONE_TOKEN: token }); results.push(...s.out.map((o) => o.text)); };
    await run([['waystone_post', { channel: 'c', text: 'sent', repo }], ['waystone_post', { channel: 'c', text: 'x', repo, board: 'general' }]]);
    f.opResult = () => ({ status: 403, error: errorBody('forbidden') });
    await run([['waystone_post', { channel: 'c', text: 'refused', repo }]]);
    f.answer = () => HANG;
    await run([['waystone_post', { channel: 'c', text: 'queued', repo }], ['waystone_tasks', { op: 'renew', id: QID }]].map(([n, a]) => [n, a]));
    assert.ok(results.length >= 5);
    for (const t of results) for (const secret of [token, 'tok-SECRET', 'p4ss', '127.0.0.1']) assert.ok(!t.includes(secret), `a result holds ${secret}: ${t}`);
  } finally { await close(); }
});

test('B17 R-ROUTE-C3 stdout holds only JSON-RPC, and a write that stays local because of the config says why in notes', async () => {
  const b = newRook();
  const repo = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
  writeRouting(b, { servers: { example: { url: 'ftp://bad', token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] });
  const s = await mcp(b, [['waystone_post', { channel: 'c', text: 'stays local', repo }]]);
  const [o] = s.out;
  assert.deepStrictEqual([o.isError, o.json?.where], [false, 'local'], o.text);
  assert.ok(Array.isArray(o.json.notes) && o.json.notes.some((n) => /routing stays local/.test(n)), `notes name why: ${o.text}`);
  // A valid config whose projects this checkout does not match: local, with no note. No config at all: no note either.
  const { b: b2, close } = await routed();
  try {
    const loose = mkRepo(b2, 'loose', { origin: 'https://git.example.test/org/unrouted.git' });
    const s2 = await mcp(b2, [['waystone_post', { channel: 'c', text: 'no project', repo: loose }], ['waystone_post', { channel: 'c', text: 'no repo' }]]);
    for (const o2 of s2.out) {
      assert.deepStrictEqual([o2.isError, o2.json?.where], [false, 'local'], o2.text);
      assert.ok(!('notes' in o2.json), `notes only when there are some: ${o2.text}`);
    }
  } finally { await close(); }
  const plain = await mcp(newRook(), [['waystone_post', { channel: 'c', text: 'no notes' }]]);
  assert.ok(!('notes' in plain.out[0].json), 'notes only when there are some');
});

test('B18 R-ROUTE-C5 the config is read for each call in one process', async () => {
  const { b, f, g, repo, close } = await routed();
  const m = liveMcp(b);
  try {
    await m.init();
    const first = await m.call('waystone_post', { channel: 'c', text: 'first', repo });
    writeRouting(b, { servers: { other: { url: g.url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'other', board: 'ops' }] });
    const second = await m.call('waystone_post', { channel: 'c', text: 'second', repo });
    assert.deepStrictEqual([first.json?.where, second.json?.where], ['example:team-web', 'other:ops'], second.text);
    assert.deepStrictEqual([sentOps(f).map((o) => o.body?.text), sentOps(g).map((o) => o.body?.text)], [['first'], ['second']]);
  } finally { await m.end(); await close(); }
});

test('B20 R10 R-ROUTE-C9 ping, a read and a write to another server do not wait for a write to a hanging server', async () => {
  const { b, f, g, repo, elsewhere, close } = await routed();
  try {
    f.answer = () => HANG;
    f.metaAnswer = () => HANG;
    const msgs = [INIT(), call(2, 'waystone_post', { channel: 'c', text: 'to the hanging server', repo }), { jsonrpc: '2.0', id: 3, method: 'ping' },
      call(4, 'waystone_read', { channel: 'c' }), call(5, 'waystone_post', { channel: 'c', text: 'to the other server', repo: elsewhere })];
    const s = await mcpSession(b, msgs, tokenEnv(ALICE, { WAYSTONE_NET_TIMEOUT_MS: '2000' }));
    const order = s.replies.filter(Boolean).map((r) => r.id);
    const before = (id) => order.indexOf(id) < order.indexOf(2);
    assert.ok(before(3) && before(4) && before(5), `ping, the read and the other write answer first: ${order}`);
    assert.deepStrictEqual(sentOps(g).map((o) => o.body?.text), ['to the other server']);
    assert.strictEqual(outOf(s.replies.find((r) => r?.id === 2)).json?.state, 'queued');
  } finally { await close(); }
});

test('B19 R10 the deadline: no round starts after 2 x the time-out, a cut-off op says so, and no pull follows', async () => {
  const { b, f, repo, close } = await routed();
  try {
    // A write sends one round unless a reply is over 20 MiB; then it sends halves until each op has an outcome (wave 4).
    // The time-out is 1,000 ms, so the deadline is 2,000 ms after the write's turn comes, just before the first POST.
    // Every reply to more than one op is 21 MiB and immediate. The single-op replies come at fixed times after the first
    // POST, whatever the runner's speed: q1 at 500 ms and q2 at 1,250 ms. The reply to the write's own op would come
    // 950 ms after its round starts, under the time-out of one request, at about 2,200 ms: only the deadline stops it.
    f.answer = () => HANG;
    for (const t of ['q1', 'q2']) assert.strictEqual((await rkAsync(b, ['post', 'c', t, '--json'], tokenEnv(ALICE, { ...at(T0), ...SHORT }), { cwd: repo })).code, 0);
    const pad = 'y'.repeat(21 * 1024 * 1024);
    let first = null;
    const at$ = { q1: 500, q2: 1250 };
    f.answer = (e) => {
      if (e.method !== 'POST') return null;
      first ??= Date.now();
      const ops = e.body.ops;
      const text = ops.length === 1 ? ops[0].body?.text : null;
      const delayMs = text === null ? 0 : text in at$ ? Math.max(0, first + at$[text] - Date.now()) : 950;
      return { status: 200, delayMs, body: { results: ops.map((op, i) => ({ index: i, op: op.op, status: 201, result: { message: { id: op.body?.id ?? 'x' } } })), ...(ops.length > 1 ? { pad } : {}) } };
    };
    f.clear();
    const t0 = Date.now();
    const s = await mcp(b, [['waystone_post', { channel: 'c', text: 'cut off', repo }]], { ...at(T0 + 3_600_000), WAYSTONE_NET_TIMEOUT_MS: '1000' });
    const [o] = s.out;
    assert.deepStrictEqual([o.json?.state, o.json?.reason, o.json?.detail], ['queued', 'unreachable', 'example did not answer'], o.text);
    const rounds = f.batches().map((ops) => ops.map((x) => x.body?.text));
    assert.deepStrictEqual(rounds[0], ['q1', 'q2', 'cut off'], 'one round first');
    assert.deepStrictEqual(rounds.filter((r) => r.length === 1), [['q1'], ['q2'], ['cut off']], `halves down to one op each: ${JSON.stringify(rounds)}`);
    assert.deepStrictEqual(rounds.at(-1), ['cut off'], `the write's own round is the last; none starts after the deadline: ${JSON.stringify(rounds)}`);
    assert.ok(Date.now() - t0 < 8000, 'the write returned');
    assert.deepStrictEqual(f.log.filter((e) => e.method === 'GET' && !e.path.startsWith('/meta')), [], 'no pull after the write');
    const ops = outboxOps(b);
    assert.deepStrictEqual(ops.filter((x) => x.state === 'queued').map((x) => x.id), [o.json.op], 'q1 and q2 were answered before the deadline; only the write waits for sync');
  } finally { await close(); }
});

test('B21 R-SYNC-C2 a killed MCP send leaves the op with its key, and the next sync sends it once', async () => {
  const { b, f, repo, close } = await routed();
  const m = liveMcp(b, { WAYSTONE_NET_TIMEOUT_MS: '20000' });
  try {
    f.answer = (e) => (e.method === 'POST' ? HANG : null);
    await m.init();
    m.send(call(7, 'waystone_post', { channel: 'c', text: 'killed', repo, id: 'msg_0000000000kk' }));
    for (let i = 0; i < 200 && !f.batches().length; i++) await new Promise((r) => setTimeout(r, 25));
    assert.strictEqual(f.batches().length, 1, 'the batch went out');
    await m.kill();
    f.answer = null;
    const s = await rkAsync(b, ['sync', '--json'], tokenEnv(ALICE), { cwd: repo });
    assert.strictEqual(s.code, 0, s.err);
    const keys = f.batches().map((ops) => ops.map((o) => o.idempotencyKey));
    assert.deepStrictEqual(keys, [['msg_0000000000kk'], ['msg_0000000000kk']], 'the sync sends the op once more, with its key');
    assert.deepStrictEqual(outboxOps(b, {}, repo), []);
  } finally { await m.kill(); await close(); }
});

test('B23 R14 R-VER-C3 waystone_brief and waystone_inbox show the routing and the servers, offline', async () => {
  const { b, f, repo, close } = await routed();
  try {
    f.opResult = () => ({ status: 403, error: errorBody('forbidden') });
    await rkAsync(b, ['post', 'c', 'refused', '--json'], tokenEnv(ALICE), { cwd: repo });
    const cli = briefJson(b, {}, repo);
    f.clear();
    const s = await mcp(b, [['waystone_brief', { repo }], ['waystone_brief', {}], ['waystone_inbox', { repo }]]);
    const [brief, bare, inbox] = s.out;
    assert.deepStrictEqual(brief.json.routing, cli.routing);
    assert.deepStrictEqual(brief.json.servers, cli.servers);
    assert.ok(brief.json.servers.find((x) => x.name === 'example').ops.some((o) => o.state === 'refused'), 'the refused op shows');
    assert.deepStrictEqual([bare.json.routing?.key, bare.json.routing?.reason], [null, 'no_key']);
    assert.deepStrictEqual(inbox.json.servers, cli.servers);
    assert.deepStrictEqual(f.log, [], 'offline');
  } finally { await close(); }
});

test('R13 B8 a token the MCP process cannot read: queued with reason token, and no mark', async () => {
  const { b, f, repo, close } = await routed();
  try {
    const s = await mcp(b, [['waystone_post', { channel: 'c', text: 'no token here', repo }]], { WAYSTONE_TOKEN: undefined });
    assert.deepStrictEqual([s.out[0].json?.state, s.out[0].json?.reason], ['queued', 'token'], s.out[0].text);
    assert.deepStrictEqual(f.log, [], 'nothing goes out');
    const marks = briefJson(b, {}, repo).servers.find((x) => x.name === 'example')?.marks ?? [];
    assert.deepStrictEqual(marks.filter((x) => x.kind === 'token'), [], 'no token mark for the other processes');
  } finally { await close(); }
});

// A box whose server `example` lists shared-tasks and answers joins with an epoch and a fresh token (f.tokens).
async function sharedRouted() {
  const box = await routed({ meta: metaBody('example', { capabilities: BASE_CAPS }) });
  serveShared(box.f);
  return box;
}
const SMILE = '\u{1F600}';
const noId = ({ id, ...rest }) => rest;

test('B12 R-SHARE-16 R-SHARE-2 R-SHARE-8 routed join, finish and shared create send the bodies the CLI sends', async () => {
  const { b, f, repo, close } = await sharedRouted();
  try {
    const cases = [
      [['tasks', 'create', 'q', 'plain shared', '--shared'], { op: 'create', channel: 'q', text: 'plain shared', participation: 'shared', repo }],
      [['tasks', 'create', 'q', 'every field', '--shared', '--max', '3', '--completion', 'quorum:2', '--blind'],
        { op: 'create', channel: 'q', text: 'every field', participation: 'shared', max: 3, completion: 'quorum:2', blind: true, repo }],
      [['tasks', 'create', 'q', 'single'], { op: 'create', channel: 'q', text: 'single', participation: 'single', blind: false, repo }],
      [['tasks', 'join', QID], { op: 'join', id: QID }],
      [['tasks', 'join', QID, '--lease', '2h'], { op: 'join', id: QID, lease: '2h' }],
      [['tasks', 'finish', QID, '--outcome', 'completed'], { op: 'finish', id: QID, outcome: 'completed' }],
      [['tasks', 'finish', QID, '--outcome', 'completed', '--reason', 'ignored'], { op: 'finish', id: QID, outcome: 'completed', reason: 'ignored' }],
      [['tasks', 'finish', QID, '--outcome', 'failed', '--reason', 'no'], { op: 'finish', id: QID, outcome: 'failed', reason: 'no' }],
      [['tasks', 'finish', QID, '--outcome', 'failed', '--reason', SMILE.repeat(1000)], { op: 'finish', id: QID, outcome: 'failed', reason: SMILE.repeat(1000) }],
    ];
    for (const [argv, args] of cases) {
      f.clear();
      const w = await writeAsync(b, argv, {}, repo);
      assert.strictEqual(w.result?.state, 'sent', `${argv.join(' ')}: ${w.err}`);
      const [cli] = sentOps(f);
      f.clear();
      const s = await mcp(b, [['waystone_tasks', args]]);
      assert.deepStrictEqual([s.out[0].isError, s.out[0].json?.state], [false, 'sent'], s.out[0].text);
      const [tool] = sentOps(f);
      assert.deepStrictEqual([tool.op, tool.board, tool.target, noId(tool.body)], [cli.op, cli.board, cli.target, noId(cli.body)], `${argv.join(' ')}: the same op and body`);
    }
    f.clear();
    const s = await mcp(b, [['waystone_tasks', { op: 'create', channel: 'q', text: 'joined at once', participation: 'shared', claim: true, lease: '10m', id: 'k-shared-1', repo }]]);
    assert.strictEqual(s.out[0].json?.state, 'sent', s.out[0].text);
    const ops = sentOps(f);
    assert.deepStrictEqual(ops.map((o) => o.op), ['task.create', 'task.join'], 'claim: true on a shared create joins; it never claims');
    assert.deepStrictEqual([ops[1].target.split(':').pop(), ops[1].body, ops[1].dependsOn], [ops[0].body.id, { leaseMs: 600_000 }, [0]], 'the join names the new task and depends on its create');
    assert.deepStrictEqual([ops[0].idempotencyKey, ops[1].idempotencyKey], ['k-shared-1', 'k-shared-1:join']);
    f.clear();
    const bad = await mcp(b, [['waystone_tasks', { op: 'finish', id: QID, outcome: 'failed', reason: SMILE.repeat(1001) }]]);
    usageText(bad.out[0], 'a finish reason is at most 1000 characters\nhint: shorten the reason');
    assert.deepStrictEqual(sentOps(f), [], 'nothing sent');
  } finally { await close(); }
});

test('B15 R-SHARE-14 R-CLAIM-6 a holder op with no credentials uses its agent\'s claim; the result never holds that token', async () => {
  const { b, f, close } = await sharedRouted();
  try {
    const j = await mcp(b, [['waystone_tasks', { op: 'join', id: QID }]]);
    assert.strictEqual(j.out[0].json?.state, 'sent', j.out[0].text);
    const [token] = f.tokens;
    assert.ok(token && j.out[0].json.token === token, 'the join result carries its own token');
    // A renew that is sent: the server's result, with no token in it.
    f.clear();
    const sent = await mcp(b, [['waystone_tasks', { op: 'renew', id: QID }]]);
    assert.strictEqual(sent.out[0].json?.state, 'sent', sent.out[0].text);
    assert.ok(!sent.out[0].text.includes(token), `the sent result holds no token: ${sent.out[0].text}`);
    assert.deepStrictEqual(sentOps(f).map((x) => [x.op, x.body.epoch, x.body.token]), [['task.renew', 1, token]], 'the claim went on the wire');
    // A later session of the same agent (the profile): the renew waits on a hanging server, with the claim filled in.
    f.answer = () => HANG;
    const r = await mcp(b, [['waystone_tasks', { op: 'renew', id: QID }]], SHORT);
    const [o] = r.out;
    assert.deepStrictEqual([o.isError, o.json?.state], [false, 'queued'], o.text);
    assert.ok(!o.text.includes(token), `the result holds no token: ${o.text}`);
    const row = opsIn(b).find((x) => x.id === o.json.op);
    assert.deepStrictEqual([JSON.parse(row.body).epoch, JSON.parse(row.body).token], [1, token], 'the op body in state.db has the claim');
    // Another agent's renew never takes this claim.
    const other = await mcp(b, [['waystone_tasks', { op: 'renew', id: QID, as: 'someone' }]], SHORT);
    assert.ok(!other.out[0].text.includes(token), other.out[0].text);
    const otherRow = opsIn(b).find((x) => x.id === other.out[0].json?.op);
    assert.ok(!otherRow || !otherRow.body.includes(token), `another agent's op does not carry the token: ${otherRow?.body}`);
  } finally { await close(); }
});

test('B15 R-SHARE-14 a renew sent before its join is answered depends on the queued join and carries no credentials', async () => {
  const { b, f, close } = await sharedRouted();
  try {
    f.answer = () => HANG;
    const s = await mcp(b, [['waystone_tasks', { op: 'join', id: QID }], ['waystone_tasks', { op: 'renew', id: QID }]], SHORT);
    const [jo, ro] = s.out;
    assert.deepStrictEqual([jo.json?.state, ro.json?.state], ['queued', 'queued'], `${jo.text} ${ro.text}`);
    assert.notStrictEqual(jo.json.op, ro.json.op, 'each write has its own op');
    const rows = opsIn(b);
    const renew = rows.find((x) => x.id === ro.json.op);
    assert.deepStrictEqual([JSON.parse(renew.depends_on), 'epoch' in JSON.parse(renew.body), 'token' in JSON.parse(renew.body)], [[jo.json.op], false, false], renew.body);
    f.answer = null;
    f.clear();
    const y = await syncAsync(b, ['--now'], SHORT);
    assert.strictEqual(y.code, 0, y.err);
    assert.deepStrictEqual(f.batches().map((ops) => ops.map((x) => [x.op, x.dependsOn ?? null, 'epoch' in x.body || 'token' in x.body])),
      [[['task.join', null, false], ['task.renew', [0], false]]], 'one batch: the renew depends on the join by index, with no credentials');
  } finally { await close(); }
});

test('B15 R10 pipelined holder ops each get their own server result, and no result holds a filled-in token', async () => {
  const { b, f, close } = await sharedRouted();
  const m = liveMcp(b, { WAYSTONE_NET_TIMEOUT_MS: '5000' });
  try {
    await m.init();
    f.delay = 300;
    const [jo, ro, co] = await Promise.all([
      m.call('waystone_tasks', { op: 'join', id: QID }),
      m.call('waystone_tasks', { op: 'renew', id: QID }),
      m.call('waystone_tasks', { op: 'complete', id: QID, proof: [{ kind: 'url', summary: 'done', url: 'https://example.test/ok' }] }),
    ]);
    for (const o of [jo, ro, co]) assert.deepStrictEqual([o.isError, o.json?.state], [false, 'sent'], o.text);
    assert.strictEqual(new Set([jo.json.op, ro.json.op, co.json.op]).size, 3, 'three ops');
    const [token] = f.tokens;
    assert.deepStrictEqual([jo.json.token, jo.json.epoch], [token, 1], `the join result is the server's claim result: ${jo.text}`);
    for (const o of [ro, co]) {
      assert.ok(o.json.task, `its own server result: ${o.text}`);
      assert.ok(!o.text.includes(token), `no token: ${o.text}`);
    }
    const wire = sentOps(f);
    for (const op of wire.filter((x) => x.op !== 'task.join')) {
      const joinAt = wire.findIndex((x) => x.op === 'task.join');
      const sameBatch = f.batches().some((ops) => ops.includes(op) && ops.includes(wire[joinAt]));
      if (sameBatch) assert.ok(op.dependsOn && !('token' in op.body), `${op.op} in the join's batch depends on it: ${JSON.stringify(op)}`);
      else assert.deepStrictEqual([op.body.epoch, op.body.token], [1, token], `${op.op} after the join's reply carries the claim`);
    }
  } finally { await m.end(); await close(); }
});

test('B24 R-SYNC-C4 a routed MCP join or claim queued while the server is down expires past its own lease and is never sent', async () => {
  const { b, f, repo, close } = await sharedRouted();
  try {
    f.answer = () => ({ status: 503, body: errorBody('unavailable') });
    const s = await mcp(b, [['waystone_tasks', { op: 'join', id: QID, lease: '10m' }], ['waystone_tasks', { op: 'claim', id: 'example:team-web:msg_0000000000bb', lease: '10m' }]], at(T0));
    for (const o of s.out) assert.strictEqual(o.json?.state, 'queued', o.text);
    f.answer = null;
    f.clear();
    await syncAsync(b, ['--now'], at(T0 + 11 * 60_000), repo);
    assert.deepStrictEqual(sentOps(f).map((o) => o.op), [], 'never sent');
    const ops = outboxOps(b, at(T0 + 11 * 60_000));
    for (const o of s.out) {
      const op = ops.find((x) => x.id === o.json.op);
      assert.deepStrictEqual([op?.state, op?.reason], ['expired', 'lease'], JSON.stringify(op));
    }
  } finally { await close(); }
});

test('R-MCP-10 a waystone_tasks write names its missing arguments before routing, on every route', async () => {
  const { b, f, repo, close } = await routed();
  try {
    const cases = [
      [{ op: 'complete' }, 'proof'], [{ op: 'fail' }, 'reason'], [{ op: 'block' }, 'reason'],
    ];
    const calls = [];
    for (const [args, missing] of cases) {
      for (const where of [{ id: QID }, { id: 'msg_0000000000cc', repo }, { id: 'msg_0000000000cc' }]) calls.push([{ ...args, ...where }, `waystone_tasks op=${args.op} needs: ${missing}`]);
    }
    for (const where of [{ repo }, {}]) calls.push([{ op: 'claim', ...where }, 'waystone_tasks op=claim needs: id']);
    const s = await mcp(b, calls.map(([a]) => ['waystone_tasks', a]));
    calls.forEach(([a, text], i) => usageText(s.out[i], text));
    assert.deepStrictEqual([f.log, opsIn(b)], [[], []], 'no request and no op');
  } finally { await close(); }
});
