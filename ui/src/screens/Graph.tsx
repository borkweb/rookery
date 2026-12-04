// Graph.tsx — focused layered DAG screen for a single card, task, or run and its connected chain.
import { ArrowLeft, GitFork, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { seg } from '../api';
import { Empty, ErrorBanner, Loading } from '../components/ui';
import { ago } from '../format';
import { layoutGraph, NODE_H, NODE_W } from '../graph/layout';
import { useApi } from '../hooks';
import { href } from '../router';
import type { GraphData, GraphNode } from '../types';

export function GraphScreen({ board, id }: { board: string; id: string }) {
  const [zoom, setZoom] = useState(1);
  const [selectedId, setSelectedId] = useState<string>(id);
  useEffect(() => { setSelectedId(id); }, [id]);

  const res = useApi<GraphData>(`/boards/${seg(board)}/graph?root=${seg(id)}`);

  const nodes = res.data?.nodes ?? [];
  const edges = res.data?.edges ?? [];
  const layout = useMemo(() => layoutGraph(nodes, edges), [nodes, edges]);
  const selected: GraphNode | null = useMemo(
    () => nodes.find((n) => n.id === selectedId) ?? nodes.find((n) => n.id === id) ?? null,
    [nodes, selectedId, id],
  );
  const focal = useMemo(() => nodes.find((n) => n.id === id) ?? null, [nodes, id]);

  if (res.error) return <ErrorBanner error={res.error} />;
  if (!res.data) return <Loading label="Loading the graph" />;

  return (
    <section className="graph-wrap" aria-label="Graph view">
      <a className="back" href={href.thread(board, id)}><ArrowLeft size={14} aria-hidden="true" />Back to thread</a>
      <div className="page-head">
        <div>
          <h1>{focal ? focal.title : id}</h1>
          <p className="sub">
            <span className="mono">{id}</span> · {nodes.length} connected {nodes.length === 1 ? 'node' : 'nodes'}, {edges.length} {edges.length === 1 ? 'edge' : 'edges'}
          </p>
        </div>
        <div className="graph-zoom">
          <button type="button" className="icon-btn" aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}><ZoomOut size={15} /></button>
          <span className="mono muted">{Math.round(zoom * 100)}%</span>
          <button type="button" className="icon-btn" aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.15).toFixed(2))))}><ZoomIn size={15} /></button>
        </div>
      </div>

      {!layout.nodes.length ? (
        <Empty icon={<GitFork size={22} aria-hidden="true" />}>No graph node found for <span className="mono">{id}</span>.</Empty>
      ) : (
        <div className="graph-body">
          <div className="graph-canvas">
            <svg
              width={Math.round(layout.width * zoom)}
              height={Math.round(layout.height * zoom)}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              role="img"
              aria-label={`Work graph for ${id} with ${layout.nodes.length} nodes and ${layout.edges.length} edges`}
            >
              <g className="graph-edges">
                {layout.edges.map(({ edge, path }) => (
                  <path key={`${edge.from}-${edge.to}-${edge.type}`} d={path} className={`graph-edge edge-${edge.type}`} fill="none" />
                ))}
              </g>
              <g className="graph-nodes">
                {layout.nodes.map(({ node, x, y }) => {
                  const isSel = node.id === selected?.id;
                  const isRoot = node.id === id;
                  return (
                    <g
                      key={node.id}
                      transform={`translate(${x} ${y})`}
                      className={`graph-node st-node-${node.status}${isSel ? ' selected' : ''}${isRoot ? ' focal' : ''}`}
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
              {selected.id !== id ? <a className="btn" href={href.graph(board, selected.id)}>Focus graph here</a> : null}
            </aside>
          ) : null}
        </div>
      )}
    </section>
  );
}
