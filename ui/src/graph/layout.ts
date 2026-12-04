// layout.ts — zero-dependency left-to-right layered DAG layout for the Graph view.
import type { GraphEdge, GraphNode } from '../types';

export const NODE_W = 210;
export const NODE_H = 68;
const COL_GAP = 72;
const ROW_GAP = 22;
const PAD = 24;

export type LayoutNode = { node: GraphNode; x: number; y: number; col: number; row: number };
export type LayoutEdge = { edge: GraphEdge; path: string };
export type LayoutResult = { nodes: LayoutNode[]; edges: LayoutEdge[]; width: number; height: number };

export function layoutGraph(nodes: GraphNode[], edges: GraphEdge[]): LayoutResult {
  if (!nodes.length) return { nodes: [], edges: [], width: 400, height: 180 };

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const validEdges = edges.filter((e) => e.from !== e.to && byId.has(e.from) && byId.has(e.to));

  // Assign columns via Kahn-style relaxation with a bounded pass count so cycles never loop.
  const col = new Map<string, number>();
  for (const n of nodes) col.set(n.id, 0);
  const maxPasses = Math.min(nodes.length, 32);
  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = false;
    for (const e of validEdges) {
      const nextCol = Math.min(maxPasses, (col.get(e.from) ?? 0) + 1);
      if (nextCol > (col.get(e.to) ?? 0)) {
        col.set(e.to, nextCol);
        moved = true;
      }
    }
    if (!moved) break;
  }

  const columns = new Map<number, GraphNode[]>();
  for (const n of nodes) {
    const c = col.get(n.id) ?? 0;
    let list = columns.get(c);
    if (!list) { list = []; columns.set(c, list); }
    list.push(n);
  }

  const pos = new Map<string, LayoutNode>();
  const positioned: LayoutNode[] = [];
  let maxX = 0;
  let maxY = 0;

  for (const c of [...columns.keys()].sort((a, b) => a - b)) {
    const list = columns.get(c)!;
    list.sort((a, b) => (a.run ?? '').localeCompare(b.run ?? '') || a.createdAt.localeCompare(b.createdAt));
    list.forEach((node, row) => {
      const x = PAD + c * (NODE_W + COL_GAP);
      const y = PAD + row * (NODE_H + ROW_GAP);
      const ln = { node, x, y, col: c, row };
      positioned.push(ln);
      pos.set(node.id, ln);
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + NODE_H);
    });
  }

  const layoutEdges: LayoutEdge[] = validEdges.map((edge) => {
    const a = pos.get(edge.from)!;
    const b = pos.get(edge.to)!;
    const x1 = a.x + NODE_W;
    const y1 = a.y + NODE_H / 2;
    const x2 = b.x;
    const y2 = b.y + NODE_H / 2;
    const dx = Math.max(32, Math.abs(x2 - x1) * 0.45);
    const path = x2 >= x1
      ? `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1 + 40} ${y1 - 40}, ${x2 - 40} ${y2 - 40}, ${x2} ${y2}`;
    return { edge, path };
  });

  return { nodes: positioned, edges: layoutEdges, width: maxX + PAD, height: maxY + PAD };
}
