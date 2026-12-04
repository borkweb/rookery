import assert from 'node:assert/strict';
import test from 'node:test';
import { closeSourceCard, writeSourceCard } from './lib/cards.mjs';
import { labelMessage } from './lib/messages.mjs';
import { buildReports } from './lib/reports.mjs';
import { inproc, newRook, rk } from './testkit.mjs';

test('buildReports computes wait, rework, and stage durations cleanly', async () => {
  const b = newRook();
  let t = Date.parse('2026-12-01T10:00:00.000Z');
  const clock = () => t;
  const u = await inproc(b, { as: 'user' });
  const ctxOf = (actor) => ({ ...u.ctx, actor, now: clock });
  const runner = ctxOf('source:ci-runner');
  const slicer = ctxOf('source:ci-slice');
  const reviewer = ctxOf('source:ci-review');
  try {
    // Run starts in plan at 10:00, moves to build at 10:10 (10m), review at 10:30 (20m), done at 10:45 (15m).
    const run = writeSourceCard(runner, {
      channel: 'runs/r1', source: 'ci-runner', sourceRef: 'r1:run', status: 'in-progress',
      asked: 'ship x', did: 'Running', repo: 'app',
      labels: { kind: 'run', run: 'r1', stage: 'plan' },
    }).message.id;

    // Question opened at 10:05, answered at 10:20 (15m wait).
    t = Date.parse('2026-12-01T10:05:00.000Z');
    writeSourceCard(runner, {
      channel: 'runs/r1', source: 'ci-runner', sourceRef: 'r1:Q1', status: 'needs-decision',
      asked: 'ship x', did: 'Asked Q1', question: 'Proceed?', options: [{ label: 'yes' }], recommendation: 'yes', repo: 'app',
      labels: { kind: 'question', run: 'r1' },
    });

    t = Date.parse('2026-12-01T10:10:00.000Z');
    labelMessage(runner, run, { set: { stage: 'build' } });

    // Slice 1: round 1 rejected, round 2 passed.
    writeSourceCard(slicer, {
      channel: 'runs/r1', source: 'ci-slice', sourceRef: 'r1:s1', status: 'in-progress',
      asked: 's1', did: 'building', repo: 'app',
      labels: { kind: 'slice', run: 'r1', slice: 's1', harness: 'codex', model: 'gpt-5', round: '2' },
    });
    writeSourceCard(reviewer, {
      channel: 'runs/r1', source: 'ci-review', sourceRef: 'r1:s1:r1', status: 'failed',
      asked: 'review s1', did: 'rejected', repo: 'app',
      labels: { kind: 'review', run: 'r1', slice: 's1', harness: 'codex', model: 'gpt-5', verdict: 'reject' },
    });

    t = Date.parse('2026-12-01T10:20:00.000Z');
    closeSourceCard(runner, { source: 'ci-runner', sourceRef: 'r1:Q1', answer: 'yes' });

    t = Date.parse('2026-12-01T10:30:00.000Z');
    labelMessage(runner, run, { set: { stage: 'review' } });

    t = Date.parse('2026-12-01T10:45:00.000Z');
    writeSourceCard(runner, {
      channel: 'runs/r1', source: 'ci-runner', sourceRef: 'r1:run', status: 'done',
      asked: 'ship x', did: 'Done', repo: 'app', proofItems: [{ kind: 'url', summary: 'pr', url: 'https://example.test/1', verified: false }],
      labels: { kind: 'run', run: 'r1', stage: 'review' },
    });

    const r = buildReports(ctxOf('user'), { repo: 'app' });
    assert.equal(r.wait.closedCount, 1);
    assert.equal(r.wait.openCount, 0);
    assert.equal(r.wait.totalMs, 15 * 60_000);
    assert.equal(r.wait.medianMs, 15 * 60_000);

    assert.equal(r.rework.totalSlices, 1);
    assert.equal(r.rework.rejectedCount, 1);
    assert.equal(r.rework.reworkRate, 1);
    assert.equal(r.rework.byModel[0].model, 'gpt-5');

    assert.equal(r.stages.totalsMs.plan, 10 * 60_000);
    assert.equal(r.stages.totalsMs.build, 20 * 60_000);
    assert.equal(r.stages.totalsMs.review, 15 * 60_000);
    assert.equal(r.stages.untrackedCount, 0);
  } finally {
    u.close();
  }
});

test('waystone report CLI prints wait, rework, and stages as JSON and human text; brief separates inMotion from latest cards', () => {
  const b = newRook();
  const s = rk(b, ['card', 'sessions/app', '--source', 'ci-session', '--source-ref', 'claude:123', '--status', 'in-progress', '--asked', 'work', '--did', 'active', '--repo', 'app', '--label', 'model=claude-opus', '--json']);
  assert.equal(s.code, 0, s.err);
  const h = rk(b, ['card', 'cards/app', '--status', 'done', '--asked', 'handoff', '--did', 'finished', '--url', 'https://example.test/pr/1', '--repo', 'app', '--json']);
  assert.equal(h.code, 0, h.err);

  const br = rk(b, ['brief', '--repo', 'app', '--json']);
  assert.equal(br.code, 0, br.err);
  const bj = br.json();
  assert.equal(bj.inMotion.length, 1);
  assert.equal(bj.inMotion[0].model, 'claude-opus');
  assert.equal(bj.cards.length, 1);
  assert.equal(bj.cards[0].id, h.json().message.id);

  const rep = rk(b, ['report', '--repo', 'app', '--json']);
  assert.equal(rep.code, 0, rep.err);
  assert.ok(rep.json().wait && rep.json().rework && rep.json().stages);
  const human = rk(b, ['report', 'wait', '--repo', 'app']);
  assert.equal(human.code, 0, human.err);
  assert.match(human.out, /waiting on me:/);
});

test('buildReports handles prototype-key label values like stage=toString and repo=constructor safely', async () => {
  const b = newRook();
  const u = await inproc(b, { as: 'user' });
  const runner = { ...u.ctx, actor: 'source:ci-runner' };
  try {
    writeSourceCard(runner, {
      channel: 'runs/r-proto', source: 'ci-runner', sourceRef: 'r-proto:run', status: 'done',
      asked: 'proto', did: 'done', repo: 'constructor',
      proofItems: [{ kind: 'url', summary: 'ok', url: 'https://example.test/ok', verified: false }],
      labels: { kind: 'run', run: 'r-proto', stage: 'toString' },
    });
    const r = buildReports(u.ctx, {});
    assert.equal(r.stages.totalsMs.toString, 0);
    assert.equal(r.stages.byRepo.constructor.toString, 0);
  } finally {
    u.close();
  }
});
