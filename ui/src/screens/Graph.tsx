// Graph.tsx — layered DAG view of tasks, runs, slices, sessions, reviews, questions, and answers.
import { GitFork, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { seg } from '../api';
import { Empty, ErrorBanner, Loading } from '../components/ui';
import { ago } from '../format';
import { layoutGraph, NODE_H, NODE_W } from '../graph/layout';
import { useApi } from '../hooks';
import { href } from '../router';
import type { GraphData, GraphNode } from '../types';

const WINDOWS = ['24h', '7d', '30d', 'all'] as const;

export function GraphView({ board }: { board: string }) {
  const [since, setSince] = useState<(typeof WINDOWS)[number]>('7d');
  const [repo, setRepo] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [zoom, setZoom] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const q = new URLSearchParams({ limit: '400' });
  if (since !== 'all') q.set('since', since);
  if (repo) q.set('repo', repo);

  const res = useApi<GraphData>(`/boards/${seg(board)}/graph?${q}`);

  const [seenRepos, setSeenRepos] = useState<string[]>([]);
  useEffect(() => { setSeenRepos([]); setRepo(''); }, [board]);
  useEffect(() => {
    const incoming = (res.data?.nodes ?? []).map((n) => n.repo).filter((r): r is string => Boolean(r));
    if (!incoming.length) return;
    setSeenRepos((prev) => {
      const next = new Set([...prev, ...incoming]);
      return next.size === prev.length ? prev : [...next].sort();
    });
  }, [res.data]);
  const repos = seenRepos;

  const filtered = useMemo(() => {
    const allNodes = res.data?.nodes ?? [];
    const allEdges = res.data?.edges ?? [];
    if (!statusFilter) return { nodes: allNodes, edges: allEdges };
    const keep = new Set(allNodes.filter((n) => n.status === statusFilter).map((n) => n.id));
    return {
      nodes: allNodes.filter((n) => keep.has(n.id)),
      edges: allEdges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    };
  }, [res.data, statusFilter]);

  const layout = useMemo(() => layoutGraph(filtered.nodes, filtered.edges), [filtered]);
  const selected: GraphNode | null = useMemo(
    () => filtered.nodes.find((n) => n.id === selectedId) ?? null,
    [filtered.nodes, selectedId],
  );

  if (res.error) return <ErrorBanner error={res.error} />;
  if (!res.data) return <Loading label="Loading the graph" />;

  return (
    <section className="graph-wrap" aria-label="Graph view">
      <div className="graph-toolbar">
        <div className="chips" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button key={w} type="button" className={`chip-btn${since === w ? ' on' : ''}`} onClick={() => setSince(w)}>
              {w}
            </button>
          ))}
        </div>
        <select aria-label="Filter by repo" value={repo} onChange={(e) => setRepo(e.target.value)} className="graph-select">
          <option value="">All repos</option>
          {repos.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        <select aria-label="Filter by status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="graph-select">
          <option value="">All statuses</option>
          {['in-progress', 'needs-decision', 'blocked', 'ready', 'claimed', 'done', 'completed', 'failed'].map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <div className="graph-zoom">
          <button type="button" className="icon-btn" aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}><ZoomOut size={15} /></button>
          <span className="mono muted">{Math.round(zoom * 100)}%</span>
          <button type="button" className="icon-btn" aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.15).toFixed(2))))}><ZoomIn size={15} /></button>
        </div>
      </div>

      {!layout.nodes.length ? (
        <Empty icon={<GitFork size={22} aria-hidden="true" />}>No graph nodes in this window.</Empty>
      ) : (
        <div className="graph-body">
          <div className="graph-canvas">
            <svg
              width={Math.round(layout.width * zoom)}
              height={Math.round(layout.height * zoom)}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              role="img"
              aria-label={`Work graph with ${layout.nodes.length} nodes and ${layout.edges.length} edges`}
            >
              <g className="graph-edges">
                {layout.edges.map(({ edge, path }) => (
                  <path key={`${edge.from}-${edge.to}-${edge.type}`} d={path} className={`graph-edge edge-${edge.type}`} fill="none" />
                ))}
              </g>
              <g className="graph-nodes">
                {layout.nodes.map(({ node, x, y }) => {
                  const isSel = node.id === selectedId;
                  return (
                    <g
                      key={node.id}
                      transform={`translate(${x} ${y})`}
                      className={`graph-node st-node-${node.status}${isSel ? ' selected' : ''}`}
                      onClick={() => setSelectedId(node.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setSelectedId(node.id); }}
                    >
                      <rect width={NODE_W} height={NODE_H} rx={8} />
                      <text x={10} y={18} className="gn-kind">{node.kind}{node.stage ? ` · ${node.stage}` : ''}</text>
                      <text x={NODE_W - 10} y={18} textAnchor="end" className="gn-status">{node.status}</text>
                      <text x={10} y={38} className="gn-title">{node.title.slice(0, 26)}</text>
                      <text x={10} y={56} className="gn-meta">{[node.repo, node.model, ago(node.createdAt)].filter(Boolean).join(' · ').slice(0, 32)}</text>
                    </g>
                  );
                })}
              </g>
            </svg>
          </div>

          {selected ? (
            <aside className="graph-drawer" aria-label="Selected node">
              <div className="gd-head">
                <span className="repo-pill">{selected.kind}</span>
                <span className="mono muted">{selected.status}</span>
              </div>
              <h3>{selected.title}</h3>
              <dl className="gd-meta">
                <dt>ID</dt><dd className="mono">{selected.id}</dd>
                <dt>Channel</dt><dd className="mono">{selected.channel}</dd>
                {selected.repo ? <><dt>Repo</dt><dd>{selected.repo}</dd></> : null}
                {selected.stage ? <><dt>Stage</dt><dd>{selected.stage}</dd></> : null}
                {selected.harness ? <><dt>Harness</dt><dd>{selected.harness}</dd></> : null}
                {selected.model ? <><dt>Model</dt><dd className="mono">{selected.model}</dd></> : null}
                {selected.verdict ? <><dt>Verdict</dt><dd>{selected.verdict}</dd></> : null}
              </dl>
              <a className="btn primary" href={href.thread(board, selected.id)}>Open thread</a>
            </aside>
          ) : null}
        </div>
      )}
    </section>
  );
}
