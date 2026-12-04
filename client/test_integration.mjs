// test_integration.mjs — the golden test of the integration surface (docs/integrations.md, "Integration API"). Each stable
// command runs through the real CLI under a temporary home; the test checks its JSON shape (keys and value types), its exit
// code, and that a repeated write with the same source key or idempotency key changes nothing.
//
// SURFACE below is the pinned shape of every stable output. PINS maps each integration version to the hash of SURFACE, so a
// change to the surface fails here until INTEGRATION_VERSION (lib/version.mjs), PINS and docs/integrations.md change with it.
// Run with PRINT_SURFACE=1 to print the shapes this code produces.
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { INTEGRATION_VERSION } from './lib/version.mjs';
import { HERE, newRook, NODE, rk, rkAsync, sleep } from './testkit.mjs';

const PINS = { '1.0.0': '865c352b', '1.1.0': 'da0a1220' };

// Keys whose values are free-form maps or lists of free-form items: only their kind is pinned.
const FREE = new Set(['labels', 'reactions', 'payload', 'blocks', 'attachments', 'options', 'data', 'fix', 'needs', 'proof', 'warnings', 'claim', 'next']);
function shape(v, key = '') {
  if (v === null) return 'null';
  if (Array.isArray(v)) return FREE.has(key) || !v.length ? 'array' : [shape(v[0])];
  if (typeof v === 'object') return FREE.has(key) ? 'object' : Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k], k)]));
  return typeof v;
}

// The 14 message keys.
const MESSAGE = { attachments: 'array', blocks: 'array', by: 'string', channel: 'string', createdAt: 'string', from: 'null', id: 'string', labels: 'object', noSync: 'boolean', re: 'null', reactions: 'object', replyTo: 'null', revision: 'number', text: 'string' };
const SURFACE = {
  version: { cli: 'string', contract: 'string', integration: 'string', store: 'number' },
  message: MESSAGE,
  sourceCardCreated: ['created', 'cursor', 'message'],
  sourceCardReplayed: ['cursor', 'message', 'replayed'],
  sourceCardUpdated: ['cursor', 'message', 'updated'],
  cardClosed: ['closed', 'cursor', 'message', 'reply'],
  cardCloseReplayed: ['closed', 'cursor', 'message', 'replayed'],
  error: { hint: 'string', message: 'string', next: 'array', reason: 'string' },
  post: ['cursor', 'message'],
  postReplayed: ['cursor', 'message', 'replayed'],
  event: { actor: 'string', createdAt: 'string', cursor: 'number', message: MESSAGE, payload: 'object', type: 'string' },
  events: ['cursor', 'events', 'scanned'],
  taskCreate: ['cursor', 'message', 'task'],
  taskClaim: ['cursor', 'epoch', 'leaseMs', 'message', 'task', 'token', 'until'],
  taskComplete: ['cursor', 'message', 'result', 'task'],
  inbox: ['cursor', 'items'],
  inboxItem: { age: 'string', answer: 'null', board: 'string', by: 'string', channel: 'string', createdAt: 'string', id: 'string', options: 'array', question: 'string', recommendation: 'string', source: 'string', type: 'string' },
  brief: ['actor', 'board', 'cards', 'inMotion', 'inbox', 'repo', 'tasks', 'warnings', 'watcherFailures'],
  exitCodes: { ok: 0, error: 1, usage: 2 },
  execEnv: ['HOME', 'PATH', 'WAYSTONE_EVENT_CURSOR', 'WAYSTONE_EVENT_TYPE', 'WAYSTONE_HOME', 'WAYSTONE_MESSAGE_ID', 'WAYSTONE_PROFILE'],
};
const surfaceHash = () => createHash('sha256').update(JSON.stringify(SURFACE)).digest('hex').slice(0, 8);
const keys = (o) => Object.keys(o).sort();
const seen = {};
const pin = (name, value) => { seen[name] = value; return value; };

test('the integration version is pinned to this surface, and the docs name it', () => {
  if (process.env.PRINT_SURFACE) console.log(JSON.stringify({ hash: surfaceHash() }));
  assert.equal(PINS[INTEGRATION_VERSION], surfaceHash(), 'the surface changed: bump INTEGRATION_VERSION (semver), add its hash to PINS, and update docs/integrations.md');
  assert.match(INTEGRATION_VERSION, /^\d+\.\d+\.\d+$/);
  const doc = readFileSync(join(HERE, '..', 'docs', 'integrations.md'), 'utf8');
  assert.ok(doc.includes('## Integration API'), 'docs/integrations.md has an Integration API section');
  assert.ok(doc.includes(INTEGRATION_VERSION), `docs/integrations.md names integration version ${INTEGRATION_VERSION}`);
});

test('version: --version prints the CLI version and version --json gives cli, store, contract and integration', () => {
  const b = newRook();
  const v = rk(b, ['version', '--json']);
  assert.equal(v.code, SURFACE.exitCodes.ok);
  assert.deepEqual(pin('version', shape(v.json())), SURFACE.version);
  assert.equal(v.json().integration, INTEGRATION_VERSION);
  const pkg = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'));
  assert.equal(rk(b, ['--version']).out, `${pkg.version}\n`);
  assert.equal(v.json().cli, pkg.version);
  assert.equal(v.json().contract, readFileSync(join(HERE, '..', 'spec', 'VERSION'), 'utf8').trim());
});

test('source cards: create, replay, update and close by key, with stable shapes; errors are JSON on stderr', () => {
  const b = newRook();
  const card = (extra = []) => rk(b, ['card', 'ci/questions', '--source', 'ci', '--source-ref', 'job-1:q1', '--status', 'needs-decision', '--asked', 'deploy', '--did', 'asked', '--question', 'Ship to production?', '--option', 'yes=ship it', '--option', 'no=hold', '--recommendation', 'no', ...extra, '--json']);
  const created = card();
  assert.equal(created.code, 0, created.err);
  assert.deepEqual(pin('sourceCardCreated', keys(created.json())), SURFACE.sourceCardCreated);
  assert.deepEqual(pin('message', shape(created.json().message)), SURFACE.message);
  const events = () => rk(b, ['events', '--json']).json().events.length;
  const before = events();
  const replayed = card();
  assert.deepEqual(pin('sourceCardReplayed', keys(replayed.json())), SURFACE.sourceCardReplayed);
  assert.equal(events(), before, 'a repeat with the same key writes nothing');
  const updated = card(['--next', 'wait']);
  assert.deepEqual(pin('sourceCardUpdated', keys(updated.json())), SURFACE.sourceCardUpdated);
  assert.equal(updated.json().message.id, created.json().message.id);

  const inbox = rk(b, ['inbox', '--json']).json();
  assert.deepEqual(pin('inbox', keys(inbox)), SURFACE.inbox);
  assert.deepEqual(pin('inboxItem', shape(inbox.items[0])), SURFACE.inboxItem);
  assert.deepEqual(pin('brief', keys(rk(b, ['brief', '--json']).json())), SURFACE.brief);

  const close = () => rk(b, ['card', 'close', '--source', 'ci', '--source-ref', 'job-1:q1', '--answer', 'no', '--json']);
  const closed = close();
  assert.deepEqual(pin('cardClosed', keys(closed.json())), SURFACE.cardClosed);
  const n = events();
  assert.deepEqual(pin('cardCloseReplayed', keys(close().json())), SURFACE.cardCloseReplayed);
  assert.equal(events(), n, 'closing twice writes nothing');

  const missing = rk(b, ['card', 'close', '--source', 'ci', '--source-ref', 'nope', '--json']);
  assert.equal(missing.code, SURFACE.exitCodes.error);
  assert.deepEqual(pin('error', shape(missing.errJson())), SURFACE.error);
  assert.equal(missing.errJson().reason, 'message_not_found');
  assert.equal(rk(b, ['resolve', created.json().message.id, '--answer', 'x', '--as', 'user', '--json']).errJson().reason, 'source_card');
  assert.equal(rk(b, ['card', '--source', 'ci', '--json']).code, SURFACE.exitCodes.usage);
});

test('read-only mode, idempotency keys and events with cursors', () => {
  const b = newRook();
  const post = () => rk(b, ['post', 'ci/x', 'hello', '--idempotency-key', 'build-42', '--json']);
  const first = post();
  assert.deepEqual(pin('post', keys(first.json())), SURFACE.post);
  const again = post();
  assert.deepEqual(pin('postReplayed', keys(again.json())), SURFACE.postReplayed);
  assert.equal(again.json().message.id, first.json().message.id);
  const ev = rk(b, ['events', '--after', '0', '--json']).json();
  assert.deepEqual(pin('events', keys(ev)), SURFACE.events);
  assert.equal(ev.events.length, 1, 'the replay wrote no event');
  assert.deepEqual(pin('event', shape(ev.events[0])), SURFACE.event);
  assert.equal(rk(b, ['events', '--after', String(ev.cursor), '--json']).json().events.length, 0);
  const ro = rk(b, ['post', 'ci/x', 'no', '--json'], { WAYSTONE_READONLY: '1' });
  assert.deepEqual([ro.code, ro.errJson().reason], [SURFACE.exitCodes.error, 'read_only']);
  assert.equal(rk(b, ['inbox', '--json'], { WAYSTONE_READONLY: '1' }).code, 0, 'reads work');
});

test('wait <id> returns the next event on the card after a cursor, and exits 1 with timeout when none comes', async () => {
  const b = newRook();
  const made = rk(b, ['card', 'ci/questions', '--source', 'ci', '--source-ref', 'w1', '--status', 'needs-decision', '--asked', 'a', '--did', 'd', '--question', 'q?', '--json']).json();
  const id = made.message.id;
  const none = rk(b, ['wait', id, '--after', String(made.cursor), '--timeout', '1s', '--json']);
  assert.deepEqual([none.code, none.errJson().reason], [SURFACE.exitCodes.error, 'timeout']);
  const waiting = rkAsync(b, ['wait', id, '--after', String(made.cursor), '--timeout', '20s', '--json']);
  await sleep(300);
  rk(b, ['card', 'close', '--source', 'ci', '--source-ref', 'w1', '--answer', 'yes']);
  const got = await waiting;
  assert.equal(got.code, 0, got.err);
  assert.deepEqual([got.json().type, got.json().message.re], ['message.posted', id], 'the answer reply is the next event in the card\'s thread');
  assert.match(got.err, /^next: .* wait msg_[0-9a-z]+ --after \d+$/m);
});

test('tasks: create, claim and complete with --json; a second claim is refused, so two workers never hold one task', () => {
  const b = newRook();
  const made = rk(b, ['tasks', 'create', 'work/queue', 'index the docs', '--json']);
  assert.deepEqual(pin('taskCreate', keys(made.json())), SURFACE.taskCreate);
  const id = made.json().message.id;
  const claim = rk(b, ['tasks', 'claim', id, '--json'], { WAYSTONE_PROFILE: 'worker-a' });
  assert.deepEqual(pin('taskClaim', keys(claim.json())), SURFACE.taskClaim);
  const other = rk(b, ['tasks', 'claim', id, '--json'], { WAYSTONE_PROFILE: 'worker-b' });
  assert.deepEqual([other.code, other.errJson().reason], [SURFACE.exitCodes.error, 'task_claimed']);
  const done = rk(b, ['tasks', 'complete', id, '--run', 'true', '--json'], { WAYSTONE_PROFILE: 'worker-a' });
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(pin('taskComplete', keys(done.json())), SURFACE.taskComplete);
  assert.equal(done.json().task.state, 'completed');
});

test('an exec watcher runs a fixed argv with the event on stdin and an allowlisted environment', () => {
  const b = newRook();
  const dump = join(b.root, 'exec.json');
  const script = join(b.root, 'hook.cjs');
  writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ stdin: require('node:fs').readFileSync(0, 'utf8'), env: process.env }));`);
  mkdirSync(b.rk, { recursive: true, mode: 0o700 });
  const cfg = join(b.rk, 'watchers.json');
  writeFileSync(cfg, JSON.stringify({ watchers: [{ id: 'start-job', tail: 'ci/', action: { type: 'exec', argv: [NODE, script] } }] }));
  chmodSync(cfg, 0o600);
  const check = rk(b, ['watch', '--check']);
  assert.deepEqual([check.code, check.out], [0, 'ok: 1 watcher\n']);
  const posted = rk(b, ['post', 'ci/build', 'build 7 failed', '--json']).json();
  assert.equal(rk(b, ['watch', '--once', '--from-start']).code, 0);
  const got = JSON.parse(readFileSync(dump, 'utf8'));
  assert.equal(JSON.parse(got.stdin).message.id, posted.message.id);
  assert.deepEqual(pin('execEnv', Object.keys(got.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort()), SURFACE.execEnv);
});

test('every pinned shape was checked', () => {
  if (process.env.PRINT_SURFACE) console.log(JSON.stringify(seen, null, 1));
  assert.deepEqual(Object.keys(seen).sort(), Object.keys(SURFACE).filter((k) => k !== 'exitCodes').sort());
});
