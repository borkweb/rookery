// graph.mjs — read-only graph projection over messages, cards, tasks, and replies.
import { messageOf, taskRow } from './model.mjs';
import { hiddenFor } from './shared.mjs';
import { cut, jparse, parseDuration } from './util.mjs';

const VALID_KINDS = new Set(['task', 'run', 'slice', 'session', 'review', 'question', 'answer', 'card']);

export function parseSinceMs(since, now) {
  if (!since) return null;
  const s = String(since).trim();
  if (!s) return null;
  const msMatch = s.match(/^(\d+)ms$/i);
  if (msMatch) return now - Number(msMatch[1]);
  if (/^\d+[smhd]$/i.test(s)) return now - parseDuration(s.toLowerCase());
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

const handoffOf = (m) => m.blocks.find((b) => b.schema === 'waystone-handoff')?.data ?? null;

function kindOf(m, task) {
  const k = m.labels.kind;
  if (VALID_KINDS.has(k)) return k;
  if (task) return 'task';
  if (m.re) return 'answer';
  if (typeof m.labels['waystone.source-ref'] === 'string' && m.labels['waystone.source-ref'].endsWith(':run')) return 'run';
  if (typeof m.labels['waystone.source'] === 'string' && m.labels['waystone.source'].endsWith('-session')) return 'session';
  if (m.labels['waystone.inbox'] || handoffOf(m)?.ask) return 'question';
  return 'card';
}

function stripBoardPrefix(ref) {
  const parts = String(ref).split(':');
  return parts[parts.length - 1];
}

export function buildGraph(ctx, { repo, run, root, since, limit = 500 } = {}) {
  const now = ctx.now();
  const sinceMs = parseSinceMs(since, now);
  const cap = Math.min(2000, Math.max(1, Number(limit) || 500));
  const rows = ctx.store.all('SELECT * FROM messages WHERE deleted = 0 ORDER BY seq DESC');

  const roots = [];
  const replies = [];
  const byId = new Map();
  const bySourceRef = new Map();
  const runNodeByRunId = new Map();

  for (const r of rows) {
    if (r.re && hiddenFor(ctx.store, r.id, ctx.actor)) continue;
    const m = messageOf(ctx, r);
    const created = Date.parse(m.createdAt);
    if (!root && sinceMs !== null && Number.isFinite(created) && created < sinceMs) continue;
    if (m.re) {
      replies.push(m);
      continue;
    }
    if (!root && repo && m.labels.repo !== repo) continue;
    if (!root && run && m.labels.run !== run) continue;
    if (root || roots.length < cap) roots.push(m);
  }

  const rootIds = new Set(roots.map((m) => m.id));
  const msgs = [...roots, ...replies.filter((m) => rootIds.has(m.re))];

  const nodes = [];
  for (const m of msgs) {
    const t = taskRow(ctx.store, m.id);
    const d = handoffOf(m);
    const kind = kindOf(m, t);
    const status = t ? t.state : (d?.status ?? m.labels['waystone.status'] ?? (m.re ? 'done' : 'open'));
    const title = cut((d?.asked || m.text || m.id).split('\n')[0], 140);
    const node = {
      id: m.id,
      kind,
      status,
      title,
      repo: m.labels.repo ?? null,
      channel: m.channel,
      actor: t?.claim_by ?? m.by,
      source: m.labels['waystone.source'] ?? null,
      harness: m.labels.harness ?? null,
      model: m.labels.model ?? null,
      stage: m.labels.stage ?? null,
      run: m.labels.run ?? d?.run ?? null,
      slice: m.labels.slice ?? null,
      round: m.labels.round !== undefined && Number.isFinite(Number(m.labels.round)) ? Number(m.labels.round) : null,
      verdict: m.labels.verdict ?? null,
      createdAt: m.createdAt,
      revision: m.revision,
    };
    nodes.push(node);
    byId.set(m.id, { m, t, node });
    if (m.labels['waystone.source'] && m.labels['waystone.source-ref']) {
      bySourceRef.set(`${m.labels['waystone.source']}:${m.labels['waystone.source-ref']}`, m.id);
    }
    if (kind === 'run' && node.run && !runNodeByRunId.has(node.run)) {
      runNodeByRunId.set(node.run, m.id);
    }
  }

  const edges = [];
  const edgeKeys = new Set();
  const incomingNonNeeds = new Set();
  const addEdge = (from, to, type) => {
    if (!from || !to || from === to) return;
    if (!byId.has(from) || !byId.has(to)) return;
    const key = `${from}->${to}:${type}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, type });
    if (type !== 'needs') incomingNonNeeds.add(to);
  };

  for (const { m, t } of byId.values()) {
    if (t) {
      const needs = jparse(t.needs, []);
      for (const n of needs) addEdge(stripBoardPrefix(n), m.id, 'needs');
    }
    if (m.labels.parent) addEdge(stripBoardPrefix(m.labels.parent), m.id, 'parent');
    if (m.labels['parent-ref']) {
      const target = bySourceRef.get(m.labels['parent-ref']);
      if (target) addEdge(target, m.id, 'parent');
    }
    if (m.re) addEdge(m.re, m.id, 'reply');
  }

  // Fallback join edges: connect nodes carrying run=<id> to their run node when no explicit parent/reply edge exists.
  for (const { m, node } of byId.values()) {
    if (incomingNonNeeds.has(m.id) || node.kind === 'run' || !node.run) continue;
    const runId = runNodeByRunId.get(node.run);
    if (runId) addEdge(runId, m.id, 'join');
  }

  if (root) {
    const focus = stripBoardPrefix(root);
    if (!byId.has(focus)) return { root: focus, nodes: [], edges: [] };
    const adj = new Map();
    for (const e of edges) {
      if (!adj.has(e.from)) adj.set(e.from, []);
      if (!adj.has(e.to)) adj.set(e.to, []);
      adj.get(e.from).push(e.to);
      adj.get(e.to).push(e.from);
    }
    const visited = new Set([focus]);
    const queue = [focus];
    while (queue.length && visited.size < cap) {
      const cur = queue.shift();
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next) && visited.size < cap) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return {
      root: focus,
      nodes: nodes.filter((n) => visited.has(n.id)),
      edges: edges.filter((e) => visited.has(e.from) && visited.has(e.to)),
    };
  }

  return { root: null, nodes, edges };
}
