// reports.mjs — read-only time and rework reports over stored messages, events, and tasks.
import { parseSinceMs } from './graph.mjs';
import { messageOf } from './model.mjs';
import { cut, jparse } from './util.mjs';

const handoffOf = (m) => m.blocks.find((b) => b.schema === 'waystone-handoff')?.data ?? null;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '0s';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

export function buildReports(ctx, { repo, since } = {}) {
  const now = ctx.now();
  const sinceMs = parseSinceMs(since, now);

  const msgRows = ctx.store.all('SELECT * FROM messages WHERE deleted = 0 ORDER BY seq ASC');
  const msgs = [];
  const msgById = new Map();
  for (const r of msgRows) {
    const m = messageOf(ctx, r);
    if (sinceMs !== null && Date.parse(m.createdAt) < sinceMs) continue;
    if (repo && m.labels.repo !== repo) continue;
    msgs.push(m);
    msgById.set(m.id, m);
  }

  // Group relevant events by message_id in cursor order.
  const eventsByMsg = new Map();
  for (const ev of ctx.store.all('SELECT cursor, type, created_at, message_id, payload, message FROM events ORDER BY cursor ASC')) {
    if (!ev.message_id || !msgById.has(ev.message_id)) continue;
    let list = eventsByMsg.get(ev.message_id);
    if (!list) { list = []; eventsByMsg.set(ev.message_id, list); }
    list.push({ type: ev.type, at: Date.parse(ev.created_at), payload: jparse(ev.payload, {}), message: ev.message ? jparse(ev.message, null) : null });
  }

  // 1. Waiting on me
  const waitItems = [];
  const waitByRepo = Object.create(null);
  const waitBySource = Object.create(null);
  let openMs = 0;
  let openCount = 0;
  let closedCount = 0;

  for (const m of msgs) {
    const inbox = m.labels['waystone.inbox'];
    const d = handoffOf(m);
    if (inbox !== 'open' && inbox !== 'done' && !d?.ask) continue;
    const openedAt = Date.parse(m.createdAt);
    if (!Number.isFinite(openedAt)) continue;
    const evs = eventsByMsg.get(m.id) ?? [];
    let closedAt = null;
    if (inbox === 'done') {
      const doneEv = evs.find((e) => e.type === 'labels.changed' && e.payload?.set?.['waystone.inbox'] === 'done');
      closedAt = doneEv && Number.isFinite(doneEv.at) ? doneEv.at : openedAt;
      closedCount++;
    } else {
      openCount++;
    }
    const durationMs = Math.max(0, (closedAt ?? now) - openedAt);
    if (closedAt === null) openMs += durationMs;
    const rKey = m.labels.repo ?? '(none)';
    const sKey = m.labels['waystone.source'] ?? 'direct';
    waitByRepo[rKey] = (waitByRepo[rKey] ?? 0) + durationMs;
    waitBySource[sKey] = (waitBySource[sKey] ?? 0) + durationMs;
    waitItems.push({
      id: m.id,
      channel: m.channel,
      repo: m.labels.repo ?? null,
      source: m.labels['waystone.source'] ?? null,
      status: inbox === 'done' ? 'done' : 'open',
      durationMs,
      title: cut((d?.ask?.question || d?.asked || m.text).split('\n')[0], 120),
      createdAt: m.createdAt,
    });
  }

  const waitDurations = waitItems.map((x) => x.durationMs).sort((a, b) => a - b);
  const totalWaitMs = waitDurations.reduce((a, b) => a + b, 0);
  const slowest = [...waitItems].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10);

  // 2. Rework
  let totalSlices = 0;
  let rejectedCount = 0;
  let reworkMs = 0;
  const reworkByRepo = Object.create(null);
  const modelMap = new Map();
  const touchModel = (harness, model) => {
    const key = `${harness ?? 'unknown'}::${model ?? 'unknown'}`;
    let entry = modelMap.get(key);
    if (!entry) {
      entry = { harness: harness ?? 'unknown', model: model ?? 'unknown', slices: 0, rejections: 0, rate: 0 };
      modelMap.set(key, entry);
    }
    return entry;
  };

  for (const m of msgs) {
    const kind = m.labels.kind;
    const rKey = m.labels.repo ?? '(none)';
    if (kind === 'slice') {
      totalSlices++;
      const entry = touchModel(m.labels.harness, m.labels.model);
      entry.slices++;
      const round = Number(m.labels.round ?? 1);
      if (Number.isFinite(round) && round > 1) {
        const evs = eventsByMsg.get(m.id) ?? [];
        const createdAt = Date.parse(m.createdAt);
        const rawLast = evs.length ? evs[evs.length - 1].at : now;
        const lastAt = Number.isFinite(rawLast) ? rawLast : now;
        if (Number.isFinite(createdAt)) reworkMs += Math.max(0, lastAt - createdAt);
        reworkByRepo[rKey] = (reworkByRepo[rKey] ?? 0) + 1;
      }
    } else if (kind === 'review' && m.labels.verdict === 'reject') {
      rejectedCount++;
      const entry = touchModel(m.labels.harness, m.labels.model);
      entry.rejections++;
      reworkByRepo[rKey] = (reworkByRepo[rKey] ?? 0) + 1;
    }
  }
  // Count reopened/failed task events as rework when no slice cards exist for those tasks.
  for (const m of msgs) {
    const evs = eventsByMsg.get(m.id) ?? [];
    for (const e of evs) {
      if (e.type === 'task.reopened') {
        rejectedCount++;
        const rKey = m.labels.repo ?? '(none)';
        reworkByRepo[rKey] = (reworkByRepo[rKey] ?? 0) + 1;
      }
    }
  }
  const byModel = [...modelMap.values()].map((e) => ({
    ...e,
    rate: e.slices ? Number((e.rejections / e.slices).toFixed(3)) : 0,
  })).sort((a, b) => b.rejections - a.rejections || b.slices - a.slices);

  // 3. Time per stage
  const stageTotals = Object.create(null);
  const stageSamples = Object.create(null);
  const stageByRepo = Object.create(null);
  let untrackedCount = 0;
  let runCount = 0;

  for (const m of msgs) {
    const isRun = m.labels.kind === 'run' || m.labels['waystone.source-ref']?.endsWith(':run');
    if (!isRun) continue;
    runCount++;
    const evs = eventsByMsg.get(m.id) ?? [];
    const createdAt = Date.parse(m.createdAt);
    const transitions = [];
    const postedEv = evs.find((e) => e.type === 'message.posted');
    const initialStage = postedEv?.message?.labels?.stage ?? postedEv?.payload?.labels?.stage ?? (evs.some((e) => e.type === 'labels.changed' && e.payload?.set?.stage) ? null : m.labels.stage ?? null);
    if (initialStage && Number.isFinite(createdAt)) transitions.push({ at: createdAt, stage: initialStage });
    for (const e of evs) {
      if (!Number.isFinite(e.at)) continue;
      const st = e.type === 'labels.changed' && typeof e.payload?.set?.stage === 'string'
        ? e.payload.set.stage
        : (e.type === 'message.edited' && typeof e.message?.labels?.stage === 'string' ? e.message.labels.stage : null);
      if (st && (!transitions.length || transitions[transitions.length - 1].stage !== st)) {
        transitions.push({ at: e.at, stage: st });
      }
    }
    if (!transitions.length) {
      untrackedCount++;
      continue;
    }
    const status = m.labels['waystone.status'];
    let endAt = now;
    if (status === 'done' || status === 'failed') {
      const term = [...evs].reverse().find((e) => (e.type === 'labels.changed' && (e.payload?.set?.['waystone.status'] === 'done' || e.payload?.set?.['waystone.status'] === 'failed')) || e.type === 'message.edited');
      if (term && Number.isFinite(term.at)) endAt = term.at;
      else if (Number.isFinite(createdAt)) endAt = createdAt;
    }
    const rKey = m.labels.repo ?? '(none)';
    if (!stageByRepo[rKey]) stageByRepo[rKey] = Object.create(null);
    for (let i = 0; i < transitions.length; i++) {
      const cur = transitions[i];
      const nextAt = i + 1 < transitions.length ? transitions[i + 1].at : endAt;
      const dur = Number.isFinite(nextAt) && Number.isFinite(cur.at) ? Math.max(0, nextAt - cur.at) : 0;
      stageTotals[cur.stage] = (stageTotals[cur.stage] ?? 0) + dur;
      stageByRepo[rKey][cur.stage] = (stageByRepo[rKey][cur.stage] ?? 0) + dur;
      if (!stageSamples[cur.stage]) stageSamples[cur.stage] = [];
      stageSamples[cur.stage].push(dur);
    }
  }

  const stageMedian = Object.create(null);
  for (const [k, arr] of Object.entries(stageSamples)) {
    arr.sort((a, b) => a - b);
    stageMedian[k] = percentile(arr, 50);
  }

  return {
    wait: {
      totalMs: totalWaitMs,
      openMs,
      openCount,
      closedCount,
      medianMs: percentile(waitDurations, 50),
      p90Ms: percentile(waitDurations, 90),
      byRepo: waitByRepo,
      bySource: waitBySource,
      slowest,
    },
    rework: {
      totalSlices,
      rejectedCount,
      reworkRate: totalSlices ? Number((rejectedCount / totalSlices).toFixed(3)) : 0,
      reworkMs,
      byRepo: reworkByRepo,
      byModel,
    },
    stages: {
      totalsMs: stageTotals,
      medianMs: stageMedian,
      byRepo: stageByRepo,
      untrackedCount,
      runCount,
    },
  };
}

export function reportText(r, which = 'all') {
  const L = [];
  if (which === 'all' || which === 'wait') {
    L.push(`waiting on me: total ${formatDuration(r.wait.totalMs)}, open ${r.wait.openCount} (${formatDuration(r.wait.openMs)}), closed ${r.wait.closedCount}, median ${formatDuration(r.wait.medianMs)}, p90 ${formatDuration(r.wait.p90Ms)}`);
    for (const s of r.wait.slowest.slice(0, 5)) {
      L.push(`  ${formatDuration(s.durationMs)}  [${s.status}] ${s.id} ${s.repo ?? s.channel}: ${s.title}`);
    }
  }
  if (which === 'all' || which === 'rework') {
    L.push(`rework: ${r.rework.rejectedCount} rejections across ${r.rework.totalSlices} slices (rate ${(r.rework.reworkRate * 100).toFixed(1)}%, rework time ${formatDuration(r.rework.reworkMs)})`);
    for (const m of r.rework.byModel) {
      L.push(`  ${m.harness}/${m.model}: ${m.rejections}/${m.slices} (${(m.rate * 100).toFixed(1)}%)`);
    }
  }
  if (which === 'all' || which === 'stages') {
    const entries = Object.entries(r.stages.totalsMs);
    L.push(`stages: ${r.stages.runCount} runs (${r.stages.untrackedCount} untracked)`);
    for (const [stage, ms] of entries) {
      L.push(`  ${stage}: total ${formatDuration(ms)}, median ${formatDuration(r.stages.medianMs[stage] ?? 0)}`);
    }
  }
  return L.join('\n');
}
