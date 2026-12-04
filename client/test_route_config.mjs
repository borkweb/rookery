// test_route_config.mjs — which writes route, and where: R-ROUTE-C3 (a config that is not valid keeps every write local),
// R-ROUTE-C5 (the remote key routes each write, every write verb is covered), R-ROUTE-C7 (an explicit
// --board <server>:<board>), R-ROUTE-C8 (qualified results; a plain ID stays local), and the fail-closed criterion
// (C14). A server URL with nothing listening keeps routed writes queued; the fake server's log shows what was sent.
import assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deadUrl, refusal, startFake } from './fakeserver.mjs';
import { assertLocal, briefJson, git, mkRepo, newRook, outboxOps, rkAsync, serverOf, tokenEnv, write, writeAsync, writeRouting } from './testkit.mjs';
import { WRITE_VERBS } from './lib/verbs.mjs';

const KEY = 'github.com/org/web';
const ORIGIN = `https://${KEY}.git`;
const valid = (url, extra = {}) => ({
  servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } },
  projects: [{ remotes: [KEY], server: 'example', board: 'general' }],
  ...extra,
});

// Every way R-ROUTE-C3 makes a config not valid. `names` is text that routing.error must hold.
const INVALID = (url) => [
  { what: 'one key under two projects', cfg: { ...valid(url), servers: { example: { url, token: 'env:WAYSTONE_TOKEN' }, group: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'example', board: 'general' }, { remotes: [KEY], server: 'group', board: 'general' }] }, names: KEY },
  { what: 'a server named local', cfg: { ...valid(url), servers: { local: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'local', board: 'general' }] } },
  { what: 'a key written as a URL', cfg: valid(url, { projects: [{ remotes: [`https://${KEY}`], server: 'example', board: 'general' }] }) },
  { what: 'a key with upper case', cfg: valid(url, { projects: [{ remotes: ['GitHub.com/org/web'], server: 'example', board: 'general' }] }) },
  { what: 'a pin path that starts with ~', cfg: valid(url, { pins: [{ path: '~/web', remote: KEY }] }) },
  { what: 'a file that does not parse', cfg: '{"servers": ' },
  { what: 'a server with no URL', cfg: valid(url, { servers: { example: { token: 'env:WAYSTONE_TOKEN' } } }) },
  { what: 'an http URL on a host that is not loopback', cfg: valid(url, { servers: { example: { url: 'http://waystone.example.test/', token: 'env:WAYSTONE_TOKEN' } } }) },
  { what: 'a server name outside the grammar', cfg: { ...valid(url), servers: { Example: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'Example', board: 'general' }] } },
  { what: 'a project that names a server not listed', cfg: valid(url, { projects: [{ remotes: [KEY], server: 'nowhere', board: 'general' }] }) },
  { what: "a project board outside the board grammar", cfg: valid(url, { projects: [{ remotes: [KEY], server: 'example', board: 'Team Web' }] }) },
  { what: 'a pin key outside the grammar', cfg: valid(url, { pins: [{ path: '/srv/checkouts/web', remote: 'https://git.example.test/a/b' }] }) },
  { what: 'a relative pin path', cfg: valid(url, { pins: [{ path: 'checkouts/web', remote: KEY }] }) },
];

const CARD = ['--status', 'in-progress', '--asked', 'a', '--did', 'd'];

test('R-ROUTE-C3 a routing config that is not valid keeps every write local, and brief says why', async () => {
  const b = newRook();
  const url = await deadUrl();
  const r = mkRepo(b, 'web', { origin: ORIGIN });
  for (const c of INVALID(url)) {
    writeRouting(b, c.cfg);
    const routing = briefJson(b, {}, r).routing;
    assert.deepStrictEqual([routing.valid, routing.reason], [false, 'invalid_config'], c.what);
    assert.ok(typeof routing.error === 'string' && routing.error.length > 0, `${c.what}: routing.error says why`);
    if (c.names) assert.ok(routing.error.includes(c.names), `${c.what}: routing.error names ${c.names}: ${routing.error}`);
    assertLocal(write(b, ['post', 'c3', c.what], {}, r), c.what);
  }
  assert.deepStrictEqual(outboxOps(b, {}, r), [], 'nothing was queued');

  // git.example.test:8443/team/app and host:22/x are valid keys.
  writeRouting(b, valid(url, { projects: [{ remotes: [KEY, 'git.example.test:8443/team/app', 'host:22/x'], server: 'example', board: 'general' }] }));
  const routing = briefJson(b, {}, r).routing;
  assert.deepStrictEqual([routing.valid, routing.error, routing.key, routing.server, routing.board, routing.reason], [true, null, KEY, 'example', 'general', null], 'a valid config');
  const w = write(b, ['post', 'c3', 'after the fix'], {}, r);
  assert.deepStrictEqual([w.code, w.result?.state, w.result?.where], [0, 'queued', 'example:general'], `fixing the config routes the next write: ${w.err}`);
});

test('R-ROUTE-C5 the remote key, read for each write, routes it; WAYSTONE_REPO does not', async () => {
  const b = newRook();
  writeRouting(b, valid(await deadUrl()));
  const web = mkRepo(b, 'web', { origin: ORIGIN });
  const w = write(b, ['post', 'c5', 'from web'], {}, web);
  assert.deepStrictEqual([w.code, w.result?.state, w.result?.where], [0, 'queued', 'example:general'], w.err);
  const ops = outboxOps(b, {}, web);
  assert.deepStrictEqual(ops.map((o) => [o.server, o.board, o.op, o.basis]), [['example', 'general', 'message.post', 'project']], "the post is in example's outbox");

  const other = mkRepo(b, 'other', { origin: 'https://github.com/org/other.git' });
  assertLocal(write(b, ['post', 'c5', 'from other'], { WAYSTONE_REPO: KEY }, other), 'WAYSTONE_REPO names the listed key in an unlisted checkout');
  assertLocal(write(b, ['tasks', 'create', 'c5', 'with --repo', '--repo', web], {}, other), '--repo names a routed checkout from an unlisted one');

  git(b, other, ['config', '--local', 'remote.origin.url', ORIGIN]);
  const again = write(b, ['post', 'c5', 'after the origin changed'], {}, other);
  assert.deepStrictEqual([again.result?.state, again.result?.where], ['queued', 'example:general'], `the next post routes by the new key: ${again.err}`);
  assert.strictEqual(outboxOps(b, {}, web).length, 2, 'two posts queued');
});

test('R-ROUTE-C7 --board <server>:<board> routes a write with no project, and is refused for a project on another server', async () => {
  const b = newRook();
  const url = await deadUrl();
  writeRouting(b, {
    servers: { example: { url, token: 'env:WAYSTONE_TOKEN' }, group: { url, token: 'env:WAYSTONE_TOKEN' } },
    projects: [{ remotes: [KEY], server: 'group', board: 'tools' }],
  });
  const unlisted = mkRepo(b, 'unlisted', { origin: 'https://github.com/org/other.git' });
  const w = write(b, ['post', 'c7', 'on purpose', '--board', 'example:general'], {}, unlisted);
  assert.deepStrictEqual([w.code, w.result?.state, w.result?.where], [0, 'queued', 'example:general'], w.err);
  assert.deepStrictEqual(outboxOps(b, {}, unlisted).map((o) => [o.server, o.board, o.basis]), [['example', 'general', 'explicit']], 'queued to example, explicitly');

  const web = mkRepo(b, 'web', { origin: ORIGIN });
  const refused = write(b, ['post', 'c7', 'wrong server', '--board', 'example:general'], {}, web);
  assert.strictEqual(refused.code, 2, `exit 2: ${refused.err}`);
  assert.strictEqual(refused.errJson().reason, 'usage');
  assert.strictEqual(outboxOps(b, {}, web).length, 1, 'nothing more is queued, on either server');
});

test('R-ROUTE-C8 a routed result is qualified and shows where it lives; a plain ID resolves locally only', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    writeRouting(b, valid(f.url));
    const r = mkRepo(b, 'web', { origin: ORIGIN });
    const w = await writeAsync(b, ['post', 'c8', 'routed'], {}, r);
    assert.strictEqual(w.code, 0, w.err);
    const id = w.result?.message?.id;
    assert.match(id ?? '', /^msg_[0-9a-z]{8,64}$/, 'the sent result has the message');
    assert.deepStrictEqual([w.result.ref, w.result.where, w.result.state], [`example:general:${id}`, 'example:general', 'sent'], 'the qualified ref and the destination');
    assert.match(w.result.op, /^op_\d{12}$/, 'the op ID');

    const seen = f.log.length;
    assert.notStrictEqual((await rkAsync(b, ['read', id], tokenEnv(), { cwd: r })).code, 0, 'read <plain id> finds nothing locally');
    const reply = await writeAsync(b, ['reply', id, 'a plain-ID reply'], {}, r);
    assert.notStrictEqual(reply.code, 0, `reply <plain id> resolves locally only, where the message is not: ${reply.out}`);
    assert.strictEqual(f.log.length, seen, 'neither asked the server');

    const qualified = await writeAsync(b, ['reply', `example:general:${id}`, 'a qualified reply'], {}, r);
    assert.deepStrictEqual([qualified.code, qualified.result?.state, qualified.result?.where], [0, 'sent', 'example:general'], `a qualified target goes to its server: ${qualified.err}`);
    const sent = f.batches().at(-1);
    assert.deepStrictEqual(sent.map((o) => o.op), ['message.reply'], 'one reply op');
    assert.ok(String(sent[0].target).endsWith(id), `the reply op names the message: ${sent[0].target}`);
  } finally { await f.close(); }
});

// Every write verb of the CLI, routed: its arguments and the outbox ops it queues. A target verb names a qualified ID.
const T = 'example:team-web:msg_0000000000aa';
const T2 = 'example:team-web:msg_0000000000bb';
const HOLD = ['--epoch', '1', '--token', 'tok_1'];
const ROUTED = {
  post: [['post', 'c', 'hi'], ['message.post']],
  reply: [['reply', T, 'hi'], ['message.reply']],
  edit: [['edit', T, 'changed'], ['message.edit']],
  delete: [['delete', T], ['message.delete']],
  react: [['react', T, 'ok'], ['message.react']],
  label: [['label', T, 'k=v'], ['message.label']],
  card: [['card', 'c', ...CARD], ['card.write']],
  'card close': [['card', 'close', '--source', 'tracker', '--source-ref', 'T-1'], ['card.close']],
  resolve: [['resolve', T, '--dismiss', '--as', 'user'], ['message.resolve']],
  'tasks create': [['tasks', 'create', 'q', 'a task'], ['task.create']],
  'tasks claim': [['tasks', 'claim', T], ['task.claim']],
  'tasks renew': [['tasks', 'renew', T, ...HOLD], ['task.renew']],
  'tasks release': [['tasks', 'release', T, ...HOLD], ['task.release']],
  'tasks complete': [['tasks', 'complete', T, 'done', '--url', 'https://proof.example.test/1', ...HOLD], ['task.complete']],
  'tasks fail': [['tasks', 'fail', T, 'broke', ...HOLD], ['task.fail']],
  'tasks block': [['tasks', 'block', T, 'stuck', ...HOLD], ['task.block']],
  'tasks unblock': [['tasks', 'unblock', T], ['task.unblock']],
  'tasks reopen': [['tasks', 'reopen', T], ['task.reopen']],
  'tasks cancel': [['tasks', 'cancel', T, 'not needed'], ['task.cancel']],
  'tasks assign': [['tasks', 'assign', T, 'claude:1a2b3c4d'], ['task.assign']],
  'tasks needs': [['tasks', 'needs', T, T2], ['task.needs']],
  'tasks join': [['tasks', 'join', T], ['task.join']],
  'tasks finish': [['tasks', 'finish', T, '--outcome', 'completed'], ['task.finish']],
  'schemas create': [['schemas', 'create', 'thing@1', '--file', '-'], ['schema.create'], JSON.stringify({ type: 'object' })],
};
// More forms of the routed verbs above.
const FORMS = [
  ['card --source', ['card', 'c', ...CARD, '--source', 'tracker', '--source-ref', 'T-2'], ['card.write']],
  ['tasks create <ref>', ['tasks', 'create', T], ['task.create']],
  ['tasks create --claim', ['tasks', 'create', 'q', 'claimed at once', '--claim'], ['task.create', 'task.claim']],
  ['tasks claim --ready', ['tasks', 'claim', '--ready', 'q'], ['task.claimReady']],
];
// Write verbs that stay local, and the sync verbs, which are writes under R-LOCAL-C1 but route nothing.
const LOCAL_ONLY = new Set(['watch']);
const SYNC_VERBS = new Set(['sync', 'outbox retry', 'outbox drop', 'follow', 'unfollow']);
const NOT_ROUTED_YET = new Set(['tasks run']);

test('R-ROUTE-C5 routing covers every write verb', async () => {
  const { ROUTING } = await import('./lib/routed.mjs');
  for (const v of WRITE_VERBS) {
    assert.ok(v in ROUTED || LOCAL_ONLY.has(v) || SYNC_VERBS.has(v) || NOT_ROUTED_YET.has(v), `write verb ${JSON.stringify(v)} is neither routed nor named local-only`);
    const kind = ROUTING[v];
    const want = LOCAL_ONLY.has(v) ? ['local'] : SYNC_VERBS.has(v) ? ['outbox'] : NOT_ROUTED_YET.has(v) ? ['unsupported'] : ['create', 'target'];
    assert.ok(want.includes(kind), `ROUTING[${JSON.stringify(v)}] is ${JSON.stringify(kind)}, expected one of ${want.join(', ')}`);
  }
  for (const v of SYNC_VERBS) assert.ok(WRITE_VERBS.has(v), `${v} is a write verb (R-LOCAL-C1)`);
  const b = newRook();
  writeRouting(b, valid(await deadUrl(), { projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] }));
  const r = mkRepo(b, 'web', { origin: ORIGIN });
  let seen = 0;
  for (const [name, args, ops, input] of [...Object.entries(ROUTED).map(([k, v]) => [k, ...v]), ...FORMS]) {
    const w = write(b, args, {}, r, input);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.where], [0, 'queued', 'example:team-web'], `${name}: ${w.err}`);
    if (['card close', 'schemas create', 'tasks claim --ready'].includes(name)) assert.strictEqual(w.result.ref, null, `${name}: a queued result with no ref yet`);
    else assert.match(w.result.ref ?? '', /^example:team-web:msg_[0-9a-z]+$/, `${name}: the qualified ref`);
    const all = outboxOps(b, {}, r);
    const added = all.slice(seen);
    seen = all.length;
    assert.deepStrictEqual(added.map((o) => o.op), ops, `${name}: the ops it queued`);
    if (ops.length === 2) assert.deepStrictEqual(added[1].dependsOn, [added[0].id], `${name}: the claim depends on the create`);
    const basis = args[1]?.startsWith?.('example:') || args[2]?.startsWith?.('example:') ? 'target' : 'project';
    assert.ok(added.every((o) => o.basis === basis), `${name}: basis ${basis}`);
  }
});

test('R-ROUTE-C5 a routed write that W2-1 cannot send gets usage, and nothing is queued', async () => {
  const b = newRook();
  writeRouting(b, valid(await deadUrl(), { projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] }));
  const r = mkRepo(b, 'web', { origin: ORIGIN });
  const file = join(b.root, 'proof.txt');
  writeFileSync(file, 'proof\n');
  const cases = [
    ['post --attach', ['post', 'c', 'hi', '--attach', file]],
    ['card --proof-file', ['card', 'c', ...CARD, '--proof-file', file]],
    ['card --run', ['card', 'c', ...CARD, '--run', 'true']],
    ['tasks run', ['tasks', 'run', T, '--', 'true']],
    ['--name with a routed create', ['post', 'c', 'hi', '--name', 'side']],
    ['tasks claim --ready --wait', ['tasks', 'claim', '--ready', 'q', '--wait', '1s']],
    ['--proof of kind file', ['card', 'c', ...CARD, '--proof', JSON.stringify({ kind: 'file', path: file })]],
    ['--name with a routed target', ['reply', T, 'hi', '--name', 'side']],
    ['an unqualified --needs', ['tasks', 'create', 'q', 'needs a plain ID', '--needs', 'msg_0000000000cc']],
    ['tasks needs with an unqualified ID', ['tasks', 'needs', T, 'msg_0000000000cc']],
    ['tasks needs with another server', ['tasks', 'needs', T, 'group:team-web:msg_0000000000cc']],
    ['a qualified target on a server not in the config', ['reply', 'nowhere:team-web:msg_0000000000aa', 'hi']],
  ];
  for (const [what, args] of cases) {
    const w = write(b, args, {}, r);
    assert.strictEqual(w.code, 2, `${what}: exit 2: ${w.out} ${w.err}`);
    assert.strictEqual(w.errJson().reason, 'usage', what);
  }
  assert.deepStrictEqual(outboxOps(b, {}, r), [], 'nothing is queued');
});

test('R-ROUTE-C3 fail closed sends nothing', async () => {
  const b = newRook();
  const f = await startFake({ name: 'example' });
  try {
    const r = mkRepo(b, 'web', { origin: ORIGIN });
    const batches = () => f.batches().length;

    // Each R-ROUTE-C3 case: no request at all.
    for (const c of INVALID(f.url)) {
      writeRouting(b, c.cfg);
      assertLocal(await writeAsync(b, ['post', 'c14', c.what], {}, r), c.what);
      assert.strictEqual(briefJson(b, {}, r).routing.reason, 'invalid_config', `${c.what}: brief names the check`);
    }
    assert.deepStrictEqual(f.log, [], 'no request for a config that is not valid');

    // No board.
    writeRouting(b, valid(f.url, { projects: [{ remotes: [KEY], server: 'example' }] }));
    assertLocal(await writeAsync(b, ['post', 'c14', 'no board'], {}, r), 'no board');
    assert.strictEqual(briefJson(b, {}, r).routing.reason, 'no_board');
    // A bad board label.
    writeRouting(b, valid(f.url));
    const bad = await writeAsync(b, ['post', 'c14', 'bad label', '--label', 'board=Not A Board'], {}, r);
    assertLocal(bad, 'a bad board label');
    assert.match(bad.err, /board/, `the write's stderr line names the check: ${JSON.stringify(bad.err)}`);
    assert.deepStrictEqual(f.log, [], 'no request for no board or a bad label');

    // A token source that cannot be read: a blocking token mark, and no request.
    let w = await writeAsync(b, ['post', 'c14', 'no token'], { WAYSTONE_TOKEN: undefined }, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'token'], `an unreadable token: ${w.err}`);
    assert.deepStrictEqual(f.log, [], 'no request at all without a token');
    assert.deepStrictEqual(serverOf(briefJson(b, { WAYSTONE_TOKEN: undefined }, r), 'example').marks.filter((m) => m.kind === 'token'), [{ kind: 'token', source: 'env' }], 'brief names the token source');

    // A name mismatch (R-ROUTE-C10): meta is read, nothing is sent.
    f.meta.server.name = 'other';
    w = await writeAsync(b, ['post', 'c14', 'mismatch'], {}, r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'name_mismatch'], w.err);
    assert.strictEqual(batches(), 0, 'no batch to a server whose name does not match');
    assert.ok(serverOf(briefJson(b, {}, r), 'example').marks.some((m) => m.kind === 'name_mismatch'), 'brief names the mismatch');
    const seen = f.log.length;
    w = await writeAsync(b, ['post', 'c14', 'after the mismatch'], {}, r);
    assert.deepStrictEqual([w.result?.state, w.result?.reason], ['queued', 'name_mismatch'], w.err);
    assert.strictEqual(f.log.length, seen, 'a write after the stored mismatch makes no request');
    f.meta.server.name = 'example';

    // upgrade_required: after the refusal, the next write sends nothing.
    const b2 = newRook();
    const r2 = mkRepo(b2, 'web', { origin: ORIGIN });
    writeRouting(b2, valid(f.url));
    f.answer = () => {
      f.meta.contract = { minimum: '0.5.0', current: '0.6.0' };
      return refusal({ upgrade: 'client', minimum: '0.5.0', current: '0.6.0' });
    };
    await writeAsync(b2, ['post', 'c14', 'refused'], {}, r2);
    f.clear();
    w = await writeAsync(b2, ['post', 'c14', 'while marked'], {}, r2);
    assert.deepStrictEqual([w.result?.state, w.result?.reason], ['queued', 'upgrade_required'], w.err);
    assert.deepStrictEqual(f.log, [], 'nothing goes to an upgrade-marked server before its next check');
    assert.ok(serverOf(briefJson(b2, {}, r2), 'example').marks.some((m) => m.kind === 'upgrade_required'));

    // header_stripped: the refusal says clientVersion null while meta accepts the client.
    const b3 = newRook();
    const r3 = mkRepo(b3, 'web', { origin: ORIGIN });
    writeRouting(b3, valid(f.url));
    f.meta.contract = { minimum: '0.2.0', current: '0.3.0' };
    f.answer = () => refusal({ upgrade: 'client', minimum: '0.2.0', current: '0.3.0', clientVersion: null });
    await writeAsync(b3, ['post', 'c14', 'stripped'], {}, r3);
    f.clear();
    w = await writeAsync(b3, ['post', 'c14', 'while stripped'], {}, r3);
    assert.deepStrictEqual([w.result?.state, w.result?.reason], ['queued', 'header_stripped'], w.err);
    assert.deepStrictEqual(f.log, [], 'nothing goes to a header-stripped server before its next check');
    assert.ok(serverOf(briefJson(b3, {}, r3), 'example').marks.some((m) => m.kind === 'header_stripped'));
  } finally { await f.close(); }
});
