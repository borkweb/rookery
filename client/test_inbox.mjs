// test_inbox.mjs — what waits on the user: source cards, task and watcher items, brief, and the guard that keeps a source
// card's labels with its source (C11a-C11c, C19e).
import assert from 'node:assert';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { as, call, INIT, inproc, mcpSession, newRook, rk } from './testkit.mjs';

const items = (b, extra = {}) => rk(b, ['inbox', '--json'], extra).json().items;
const eventCount = (b) => rk(b, ['events', '--json']).json().events.length;
const ask = (ref, extra = []) => ['card', 'ci/questions', '--source', 'ci', '--source-ref', ref, '--status', 'needs-decision', '--asked', 'deploy the build', '--did', `asked ${ref}`, '--question', 'Which target?', '--option', 'A=staging', '--option', 'B=production', '--recommendation', 'A', ...extra, '--json'];

// A box with one open source card from the tool `ci`.
function sourced(b = newRook(), ref = 'build-7:q1') {
  const r = rk(b, ask(ref));
  assert.equal(r.code, 0, r.err);
  return { b, id: r.json().message.id, ref };
}

test('a source card is created once for its key, updated in place, and closed by its source', () => {
  const { b, id, ref } = sourced();
  const m = rk(b, ['read', id, '--json']).json().message;
  assert.equal(m.by, 'source:ci');
  assert.deepEqual([m.labels['waystone.source'], m.labels['waystone.source-ref'], m.labels['waystone.inbox'], m.labels['waystone.status']], ['ci', ref, 'open', 'needs-decision']);
  const before = eventCount(b);
  const again = rk(b, ask(ref)).json();
  assert.deepEqual([again.message.id, again.replayed, eventCount(b)], [id, true, before], 'the same content changes nothing and writes no event');
  const changed = rk(b, ask(ref, ['--next', 'wait for the answer'])).json();
  assert.deepEqual([changed.message.id, changed.updated, changed.message.revision], [id, true, 2], 'other content updates the same card (revision 1 to 2)');
  assert.equal(rk(b, ['read', 'ci/questions', '--json']).json().threads.length, 1, 'never a second card');

  const [item] = items(b);
  assert.deepEqual([item.id, item.source, item.answer, item.question], [id, 'ci', null, 'Which target?'], 'no command is printed for a source card');
  assert.match(rk(b, ['inbox']).out, /^ {4}source: ci \(answer it there\)$/m);
  assert.doesNotMatch(rk(b, ['inbox']).out, /answer: /);

  const closed = rk(b, ['card', 'close', '--source', 'ci', '--source-ref', ref, '--answer', 'B', '--json']).json();
  assert.deepEqual([closed.closed, closed.reply.text, closed.reply.by, closed.message.labels['waystone.inbox'], closed.message.labels['waystone.choice']], [true, 'B', 'source:ci', 'done', 'B']);
  assert.equal(items(b).length, 0);
  const n = eventCount(b);
  assert.deepEqual(rk(b, ['card', 'close', '--source', 'ci', '--source-ref', ref, '--answer', 'B', '--json']).json().replayed, true);
  assert.equal(eventCount(b), n, 'closing a closed card changes nothing');
  assert.equal(rk(b, ['card', 'close', '--source', 'ci', '--source-ref', 'nope', '--json']).errJson().reason, 'message_not_found');
  // The same ref under another source is another card.
  assert.notEqual(rk(b, ['card', 'ci/questions', '--source', 'tracker', '--source-ref', ref, '--status', 'in-progress', '--asked', 'a', '--did', 'd', '--json']).json().message.id, id);
});

test('a status update reopens or closes the inbox item, and a note closes with a reply', () => {
  const b = newRook();
  const base = ['card', 'ci/runs', '--source', 'ci', '--source-ref', 'build-9', '--asked', 'build 9', '--json'];
  const blocked = rk(b, [...base, '--status', 'blocked', '--did', 'waiting on a key', '--question', 'Add the key?']).json().message;
  assert.equal(items(b).length, 1);
  const done = rk(b, [...base, '--status', 'done', '--did', 'built', '--url', 'https://ci.example.com/build/9']).json().message;
  assert.equal(done.id, blocked.id);
  assert.deepEqual([done.labels['waystone.status'], done.labels['waystone.inbox']], ['done', 'done']);
  assert.equal(items(b).length, 0, 'a card with no question leaves the inbox');
  assert.equal(rk(b, [...base, '--status', 'blocked', '--did', 'broke again', '--question', 'Retry?']).json().message.labels['waystone.inbox'], 'open');
  const closed = rk(b, ['card', 'close', '--source', 'ci', '--source-ref', 'build-9', '--note', 'retried by hand', '--json']).json();
  assert.deepEqual([closed.reply.text, closed.message.labels['waystone.choice']], ['retried by hand', undefined]);
  assert.equal(rk(b, [...base, '--status', 'done', '--did', 'x', '--url', 'https://ci.example.com/build/9', '--idempotency-key', 'k1']).errJson().reason, 'usage');
  assert.equal(rk(b, ['card', 'ci/other', '--source', 'ci', '--source-ref', 'build-9', '--status', 'in-progress', '--asked', 'a', '--did', 'd', '--json']).errJson().reason, 'invalid_card', 'a source card keeps its channel');
  assert.equal(rk(b, ['card', 'ci/runs', '--source', 'ci', '--status', 'in-progress', '--asked', 'a', '--did', 'd', '--json']).errJson().reason, 'usage', '--source needs --source-ref');
  assert.equal(rk(b, ['card', 'ci/runs', '--source', 'ci', '--source-ref', 'bad ref', '--status', 'in-progress', '--asked', 'a', '--did', 'd', '--json']).errJson().reason, 'invalid_label');
});

test('card close on a board with no store creates none and fails message_not_found', () => {
  const b = newRook();
  const r = rk(b, ['card', 'close', '--source', 'ci', '--source-ref', 'x', '--json']);
  assert.equal(r.errJson().reason, 'message_not_found');
  assert.equal(rk(b, ['whoami']).code, 0);
  assert.ok(!existsSync(b.rk));
});

test('resolve refuses a source card with source_card and no command, through the CLI and through MCP', async () => {
  const { b, id } = sourced();
  const refused = rk(b, ['resolve', id, '--answer', 'A', '--as', 'user', '--json']).errJson();
  assert.deepEqual([refused.reason, refused.hint], ['source_card', 'answer it in ci, which closes this card']);
  const s = await mcpSession(b, [INIT(), call(2, 'waystone_resolve', { id, answer: 'A', as: 'user' })]);
  assert.match(s.replies[1].result.content[0].text, /^source_card: /);
  assert.equal(items(b).length, 1, 'still open');
});

test('waystone_card over MCP writes and updates a source card as source:<name>', async () => {
  const b = newRook();
  const card = { channel: 'ci/questions', status: 'needs-decision', asked: 'a', did: 'd', question: 'q?', source: 'ci', sourceRef: 'r1' };
  const s = await mcpSession(b, [INIT('probe'), call(2, 'waystone_card', card), call(3, 'waystone_card', card), call(4, 'waystone_card', { ...card, sourceRef: undefined })]);
  const [first, second] = [JSON.parse(s.replies[1].result.content[0].text), JSON.parse(s.replies[2].result.content[0].text)];
  assert.deepEqual([first.message.by, second.message.id, second.replayed], ['source:ci', first.message.id, true]);
  assert.match(s.replies[3].result.content[0].text, /^usage: /);
});

test('inbox lists a person-blocked task, a stuck waiter with its fix commands and an open watcher failure; brief keeps its shape and size', () => {
  const b = newRook();
  const task = rk(b, ['tasks', 'create', 'ci', 'needs a person', '--claim']).out.split('\n')[0];
  assert.equal(rk(b, ['tasks', 'block', task, 'need the staging token']).code, 0);
  const dead = rk(b, ['tasks', 'create', 'ci', 'will fail', '--claim']).out.split('\n')[0];
  rk(b, ['tasks', 'fail', dead, 'broken']);
  const waiter = rk(b, ['tasks', 'create', 'ci', 'waits on the dead one', '--needs', dead]).out.trim();
  mkdirSync(b.rk, { recursive: true, mode: 0o700 });
  const cfg = join(b.rk, 'watchers.json');
  writeFileSync(cfg, JSON.stringify({ watchers: [{ id: 'bad', tail: 'ci/', action: { type: 'exec', argv: ['/nonexistent/program'] } }] }), { mode: 0o600 });
  rk(b, ['post', 'ci/x', 'trigger']);
  assert.equal(rk(b, ['watch', '--once', '--from-start'], { WAYSTONE_WATCH_BACKOFF_MS: '0,0,0' }).code, 0);

  const got = items(b);
  assert.deepEqual(got.map((i) => i.type).sort(), ['stuck', 'task', 'watcher']);
  const stuck = got.find((i) => i.type === 'stuck');
  assert.equal(stuck.id, waiter);
  assert.equal(stuck.fix.length, 2);
  assert.match(stuck.fix[0], new RegExp(`tasks needs ${waiter} --none$`));
  assert.match(stuck.fix[1], new RegExp(`tasks cancel ${waiter} "<reason>"$`));
  assert.equal(got.find((i) => i.type === 'task').question, 'need the staging token');

  const brief = rk(b, ['brief', '--json']).json();
  assert.deepEqual(Object.keys(brief), ['actor', 'board', 'repo', 'inbox', 'tasks', 'inMotion', 'cards', 'watcherFailures', 'warnings']);
  assert.equal(brief.watcherFailures, 1);
  for (let i = 0; i < 14; i++) rk(b, ['card', 'cards/demo', '--status', 'needs-decision', '--asked', 'a', '--did', 'd', '--question', `Question ${i}?`, '--option', 'A=a', '--option', 'B=b', '--recommendation', 'A', '--repo', b.root]);
  const human = rk(b, ['brief', '--repo', b.root], { WAYSTONE_NOW: '2026-01-02T03:04:05Z' });
  assert.ok(human.out.trim().split('\n').length < 60);
  assert.match(human.out, /^warning: WAYSTONE_NOW is set to 2026-01-02T03:04:05Z/m);
  assert.doesNotMatch(rk(b, ['brief']).out, /WAYSTONE_NOW/);
});

test('no write path lets another actor change a source card\'s labels', async () => {
  // How the paths were found: `grep -n "applyLabels\|UPDATE messages SET labels" lib/*.mjs` lists every writer of a label on an
  // existing message. The callers are cards.mjs and inbox.mjs (fixed waystone.* values), messages.mjs (delete, label), model.mjs
  // (the expiry sweep and cancel) and tasks.mjs (createTask on an existing root, and the fixed board.task value). The two that take
  // caller labels are `label` and `tasks create <id>`. The loops below also cover every other write verb and write tool, and the
  // last two checks fail when a verb or tool is added without being classified here.
  const b = newRook();
  const C = rk(b, [...ask('r1').slice(0, -1), '--repo', join(b.root, 'app'), '--json']).json().message.id;
  const O = sourced(b, 'r2').id;
  const me = 'claude:abcd1234';
  const labelsOf = () => rk(b, ['read', C, '--json']).json().message.labels;
  const original = labelsOf();
  assert.deepEqual([original.repo, original['waystone.source'], original['waystone.source-ref']], ['app', 'ci', 'r1']);
  const intact = (what) => {
    const l = labelsOf();
    assert.deepEqual(Object.fromEntries(Object.entries(l).filter(([k]) => !['waystone.deleted', 'waystone.inbox'].includes(k))), Object.fromEntries(Object.entries(original).filter(([k]) => k !== 'waystone.inbox')), what);
  };
  const lab = ['--label', 'repo=other', '--label', 'env=prod'];

  // CLI: [name, args, the code it must fail with, or null when any outcome is fine as long as the labels are unchanged]
  const cli = [
    ['label set an existing key', ['label', C, 'repo=other'], 'message_not_owned'],
    ['label set a new key', ['label', C, 'env=prod'], 'message_not_owned'],
    ['label unset', ['label', C, '--unset', 'repo'], 'message_not_owned'],
    ['label with --if', ['label', C, 'env=prod', '--if', 'repo=app'], 'message_not_owned'],
    ['label with --if-unset', ['label', C, 'env=prod', '--if-unset', 'nothing'], 'message_not_owned'],
    ['label a reserved key', ['label', C, 'waystone.source=other'], 'reserved_label'],
    ['tasks create from the card with labels', ['tasks', 'create', C, ...lab], 'invalid_card'],
    ['tasks create from the card, claimed', ['tasks', 'create', C, '--claim', ...lab], 'invalid_card'],
    ['tasks create from the card, no labels', ['tasks', 'create', C], 'invalid_card'],
    ['reply with labels', ['reply', C, 'a reply', ...lab], null],
    ['edit', ['edit', C, 'new text'], null],
    ['delete', ['delete', C], null],
    ['react', ['react', C, '+1'], null],
    ['resolve', ['resolve', C, '--answer', 'x'], 'as_required'],
    ['resolve as user', ['resolve', C, '--answer', 'x', '--as', 'user'], 'source_card'],
    ['card close as another source', ['card', 'close', '--source', 'tracker', '--source-ref', 'r1'], 'message_not_found'],
    ['tasks claim', ['tasks', 'claim', C], null],
    ['tasks renew', ['tasks', 'renew', C], null],
    ['tasks release', ['tasks', 'release', C], null],
    ['tasks complete', ['tasks', 'complete', C, 'done', '--run', 'true'], null],
    ['tasks fail', ['tasks', 'fail', C, 'why'], null],
    ['tasks block', ['tasks', 'block', C, 'why'], null],
    ['tasks unblock', ['tasks', 'unblock', C], null],
    ['tasks reopen', ['tasks', 'reopen', C], null],
    ['tasks cancel', ['tasks', 'cancel', C, 'why'], null],
    ['tasks assign', ['tasks', 'assign', C, 'someone'], null],
    ['tasks needs', ['tasks', 'needs', C, O], null],
    // A card is not a task, so a join or finish of it is message_not_found.
    ['tasks join', ['tasks', 'join', C], 'message_not_found'],
    ['tasks finish', ['tasks', 'finish', C, '--outcome', 'completed'], 'message_not_found'],
    ['label as source:ci through --as', ['label', C, 'env=prod', '--as', 'source:ci'], 'invalid_profile'],
    ['tasks create as source:ci through --as', ['tasks', 'create', C, ...lab, '--as', 'source:ci'], 'invalid_profile'],
  ];
  // sync, outbox retry and outbox drop work on the server outboxes (client/lib/outbox.mjs) and write no message.
  const exempt = new Set(['post', 'card', 'watch', 'link', 'schemas create', 'tasks create', 'tasks run', 'sync', 'outbox retry', 'outbox drop', 'follow', 'unfollow']);
  for (const [name, args, code] of cli) {
    const r = rk(b, [...args, '--json'], { WAYSTONE_PROFILE: me });
    if (code) assert.equal(r.errJson().reason, code, name); else assert.ok(r.code !== undefined, name);
    intact(name);
  }
  const viaProfile = rk(b, ['label', C, 'env=prod', '--json'], { WAYSTONE_PROFILE: 'source:ci' });
  assert.equal(viaProfile.errJson().reason, 'invalid_profile', 'WAYSTONE_PROFILE=source:ci');
  intact('profile source:ci');
  // post and card create new messages; tasks run needs a claimable task and cannot name a message that is not one.
  const { WRITE_VERBS } = await import('./lib/verbs.mjs');
  const covered = new Set(cli.map(([, args]) => (['tasks', 'card'].includes(args[0]) && /^[a-z]+$/.test(args[1]) ? `${args[0]} ${args[1]}` : args[0])));
  assert.deepEqual([...WRITE_VERBS].filter((v) => !covered.has(v) && !exempt.has(v)), [], 'a write verb that no row above classifies');

  // MCP: every write tool that takes an existing message id, with label changes where the tool takes labels.
  const mcp = [
    ['waystone_tasks create from the card', 'waystone_tasks', { op: 'create', root: C, labels: { repo: 'other', env: 'prod' } }],
    ['waystone_tasks create, claimed', 'waystone_tasks', { op: 'create', root: C, claim: true, labels: { env: 'prod' } }],
    ['waystone_tasks create as source:ci', 'waystone_tasks', { op: 'create', root: C, labels: { env: 'prod' }, as: 'source:ci' }],
    ['waystone_post as a reply', 'waystone_post', { re: C, text: 'reply', labels: { env: 'prod' } }],
    ['waystone_post as source:ci', 'waystone_post', { re: C, text: 'reply', labels: { env: 'prod' }, as: 'source:ci' }],
    ['waystone_resolve', 'waystone_resolve', { id: C, answer: 'x', as: 'user' }],
    ['waystone_tasks claim', 'waystone_tasks', { op: 'claim', id: C }],
    ['waystone_tasks complete', 'waystone_tasks', { op: 'complete', id: C, proof: [{ kind: 'command', command: 'true' }] }],
  ];
  const s = await mcpSession(b, [INIT('probe'), ...mcp.map(([, name, args], i) => call(10 + i, name, args))], { WAYSTONE_PROFILE: me });
  mcp.forEach(([name], i) => {
    const r = s.replies.find((x) => x.id === 10 + i);
    assert.ok(r, name);
    if (/create|source:ci|resolve/.test(name)) assert.equal(r.result.isError, true, `${name} is refused`);
    intact(name);
  });
  const { TOOLS } = await import('./lib/tools.mjs');
  const mcpCovered = new Set(mcp.map(([, name]) => name));
  assert.deepEqual(TOOLS.filter((t) => t.write && !mcpCovered.has(t.name)).map((t) => t.name), ['waystone_card'], 'waystone_card writes a new message, or a source card only as its own source; any other write tool must be a row above');
  // A store written outside waystone cannot make the inbox print a command from a label.
  const { store, close } = await inproc(b);
  try {
    store.run('UPDATE messages SET labels = json_set(labels, \'$."waystone.source"\', ?) WHERE id = ?', 'x;touch${IFS}/tmp/pwn;#', O);
    const bad = items(b).find((i) => i.id === O);
    assert.equal(bad.answer, null);
  } finally { close(); }
});

test('only the source actor edits or deletes a source card: --source works, user and another source are refused', () => {
  const b = newRook();
  const id = rk(b, ask('T-ED')).json().message.id;
  for (const args of [['edit', id, 'rewritten'], ['delete', id], ['edit', id, 'rewritten', '--source', 'other'], ['delete', id, '--source', 'other']]) {
    const r = rk(b, [...args, '--json']);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.errJson().reason, 'message_not_owned', args.join(' '));
  }
  assert.match(rk(b, ['delete', id, '--json']).errJson().hint, new RegExp(`waystone delete ${id} --source ci`));
  assert.equal(rk(b, ['read', id, '--json']).json().message.revision, 1);
  const edited = rk(b, ['edit', id, 'rewritten by the source', '--source', 'ci', '--json']);
  assert.equal(edited.code, 0, edited.err);
  assert.equal(edited.json().message.text, 'rewritten by the source');
  const deleted = rk(b, ['delete', id, '--source', 'ci', '--json']);
  assert.equal(deleted.code, 0, deleted.err);
  assert.equal(deleted.json().message.labels['waystone.deleted'], 'true');
});
