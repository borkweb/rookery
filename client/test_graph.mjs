import assert from 'node:assert/strict';
import test from 'node:test';
import { writeCard, writeSourceCard } from './lib/cards.mjs';
import { buildGraph } from './lib/graph.mjs';
import { createMessage } from './lib/messages.mjs';
import { createProfile } from './lib/profile.mjs';
import { createTask } from './lib/tasks.mjs';
import { inproc, newRook } from './testkit.mjs';

test('buildGraph links tasks, runs, slices, reviews, questions, answers and sessions without cycles', async () => {
  const b = newRook();
  const u = await inproc(b, { as: 'user' });
  const asSrc = (name) => ({ ...u.ctx, actor: `source:${name}` });
  try {
    const t1 = createTask(u.ctx, { channel: 'backlog/app', text: 'base task', labels: { repo: 'app', kind: 'ship' } }).message.id;
    const t2 = createTask(u.ctx, { channel: 'backlog/app', text: 'dependent task', needs: [t1], labels: { repo: 'app', kind: 'ship' } }).message.id;

    const run = writeSourceCard(asSrc('ci-runner'), {
      channel: 'runs/r1', source: 'ci-runner', sourceRef: 'r1:run', status: 'in-progress',
      asked: 'build feature', did: 'Running', repo: 'app',
      labels: { parent: t2, kind: 'run', run: 'r1', stage: 'build' },
    }).message.id;

    const slice = writeSourceCard(asSrc('ci-slice'), {
      channel: 'runs/r1', source: 'ci-slice', sourceRef: 'r1:s1', status: 'in-progress',
      asked: 'slice 1', did: 'Building', repo: 'app',
      labels: { 'parent-ref': 'ci-runner:r1:run', kind: 'slice', run: 'r1', slice: 's1', harness: 'codex', model: 'gpt-5', round: '1' },
    }).message.id;

    const rev = writeSourceCard(asSrc('ci-review'), {
      channel: 'runs/r1', source: 'ci-review', sourceRef: 'r1:s1:r1', status: 'done',
      asked: 'review s1', did: 'Approved', repo: 'app', proofItems: [{ kind: 'url', summary: 'review', url: 'https://example.test/r1', verified: false }],
      labels: { 'parent-ref': 'ci-slice:r1:s1', kind: 'review', run: 'r1', slice: 's1', verdict: 'pass' },
    }).message.id;

    const q = writeSourceCard(asSrc('ci-runner'), {
      channel: 'runs/r1', source: 'ci-runner', sourceRef: 'r1:Q1', status: 'needs-decision',
      asked: 'build feature', did: 'Asked Q1', question: 'Ship now?', options: [{ label: 'yes' }, { label: 'no' }], recommendation: 'yes', repo: 'app',
      labels: { 'parent-ref': 'ci-runner:r1:run', kind: 'question', run: 'r1' },
    }).message.id;

    const ans = createMessage(u.ctx, { replyTo: q, text: 'yes' }).message.id;

    const sess = writeSourceCard(asSrc('ci-session'), {
      channel: 'sessions/app', source: 'ci-session', sourceRef: 'claude:abc', status: 'in-progress',
      asked: 'session work', did: 'Active', repo: 'app',
      labels: { run: 'r1', harness: 'claude', model: 'claude-opus', session: 'claude:abc' },
    }).message.id;

    // Deliberate cycle between two cards via parent labels should not hang buildGraph.
    const c1 = writeCard(u.ctx, { channel: 'cards/app', status: 'in-progress', asked: 'a', did: 'a', repo: 'app' }).message.id;
    const c2 = writeCard(u.ctx, { channel: 'cards/app', status: 'in-progress', asked: 'b', did: 'b', repo: 'app', labels: { parent: c1 } }).message.id;
    u.store.run('UPDATE messages SET labels = json_set(labels, \'$.parent\', ?) WHERE id = ?', c2, c1);

    const g = buildGraph(u.ctx, { repo: 'app' });
    const nodeIds = new Set(g.nodes.map((n) => n.id));
    for (const id of [t1, t2, run, slice, rev, q, ans, sess, c1, c2]) assert.ok(nodeIds.has(id), `missing node ${id}`);

    const hasEdge = (from, to, type) => g.edges.some((e) => e.from === from && e.to === to && e.type === type);
    assert.ok(hasEdge(t1, t2, 'needs'), 't1 -> t2 needs');
    assert.ok(hasEdge(t2, run, 'parent'), 't2 -> run parent');
    assert.ok(hasEdge(run, slice, 'parent'), 'run -> slice parent-ref');
    assert.ok(hasEdge(slice, rev, 'parent'), 'slice -> rev parent-ref');
    assert.ok(hasEdge(run, q, 'parent'), 'run -> q parent-ref');
    assert.ok(hasEdge(q, ans, 'reply'), 'q -> ans reply');
    assert.ok(hasEdge(run, sess, 'join'), 'run -> sess join');

    // Scoped root graph returns only the connected component around slice, excluding unrelated c1/c2.
    const focused = buildGraph(u.ctx, { root: slice });
    const focusedIds = new Set(focused.nodes.map((n) => n.id));
    assert.equal(focused.root, slice);
    for (const id of [t1, t2, run, slice, rev, q, ans, sess]) assert.ok(focusedIds.has(id), `focused missing ${id}`);
    assert.ok(!focusedIds.has(c1) && !focusedIds.has(c2), 'unrelated cycle excluded from focused graph');
  } finally {
    u.close();
  }
});

test('buildGraph recognizes legacy :run source refs without kind=run and joins sibling cards on run label', async () => {
  const b = newRook();
  const u = await inproc(b, { as: 'user' });
  const runner = { ...u.ctx, actor: 'source:ci-runner' };
  try {
    const run = writeSourceCard(runner, {
      channel: 'runs/legacy-1', source: 'ci-runner', sourceRef: 'legacy-1:run', status: 'done',
      asked: 'legacy run', did: 'done', repo: 'app',
      proofItems: [{ kind: 'url', summary: 'pr', url: 'https://example.test/1', verified: false }],
      labels: { run: 'legacy-1' },
    }).message.id;
    const q = writeSourceCard(runner, {
      channel: 'runs/legacy-1', source: 'ci-runner', sourceRef: 'legacy-1:Q1', status: 'needs-decision',
      asked: 'legacy run', did: 'asked', question: 'ok?', options: [{ label: 'yes' }], recommendation: 'yes', repo: 'app',
      labels: { run: 'legacy-1' },
    }).message.id;
    const g = buildGraph(u.ctx, { root: run });
    assert.equal(g.nodes.length, 2);
    assert.equal(g.nodes.find((n) => n.id === run).kind, 'run');
    assert.ok(g.edges.some((e) => e.from === run && e.to === q && e.type === 'join'));
  } finally {
    u.close();
  }
});

test('profile listRepos, boardCounts and listChannels support repo filtering', async () => {
  const b = newRook();
  const u = await inproc(b, { as: 'user' });
  try {
    createTask(u.ctx, { channel: 'backlog/alpha', text: 'a1', labels: { repo: 'alpha' } });
    createTask(u.ctx, { channel: 'backlog/beta', text: 'b1', labels: { repo: 'beta' } });
    writeCard(u.ctx, { channel: 'cards/alpha', status: 'needs-decision', asked: 'q', did: 'd', question: 'ok?', options: [{ label: 'yes' }], recommendation: 'yes', repo: 'alpha' });
  } finally {
    u.close();
  }
  const p = createProfile({ env: { WAYSTONE_HOME: b.rk } });
  try {
    const req = (path, qs = '') => p.run(p.route('GET', path), { q: new URLSearchParams(qs), headers: {} });
    const repos = await req('/boards/general/repos');
    assert.deepEqual(repos.repos, [{ repo: 'alpha', count: 2 }, { repo: 'beta', count: 1 }]);

    const countsAlpha = await req('/boards/general/counts', 'repo=alpha');
    assert.equal(countsAlpha.tasks.ready, 1);
    assert.equal(countsAlpha.cards.open, 1);

    const countsBeta = await req('/boards/general/counts', 'repo=beta');
    assert.equal(countsBeta.tasks.ready, 1);
    assert.equal(countsBeta.cards.open, 0);

    const chansAlpha = await req('/boards/general/channels', 'repo=alpha');
    assert.deepEqual(chansAlpha.channels.map((c) => c.channel), ['backlog/alpha', 'cards/alpha']);
  } finally {
    await p.close();
  }
});
