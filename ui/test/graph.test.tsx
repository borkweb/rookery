import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { layoutGraph } from '../src/graph/layout';
import { GraphScreen } from '../src/screens/Graph';
import type { GraphNode } from '../src/types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mkNode = (id: string, kind: string, status = 'done'): GraphNode => ({
  id, kind, status, title: `Node ${id}`, repo: 'app', channel: 'runs/r1', actor: 'user',
  source: null, harness: 'codex', model: 'gpt-5', stage: null, run: 'r1', slice: null, round: null, verdict: null,
  createdAt: '2026-12-01T10:00:00.000Z', revision: 1,
});

it('layoutGraph assigns left-to-right columns and handles cycles safely', () => {
  const a = mkNode('msg_a0000001', 'task');
  const b = mkNode('msg_b0000002', 'run');
  const c = mkNode('msg_c0000003', 'slice');
  const res = layoutGraph([a, b, c], [
    { from: a.id, to: b.id, type: 'parent' },
    { from: b.id, to: c.id, type: 'parent' },
    { from: c.id, to: a.id, type: 'parent' },
  ]);
  expect(res.nodes.length).toBe(3);
  expect(res.edges.length).toBe(3);
  expect(res.width).toBeGreaterThan(200);
});

it('GraphScreen renders focused connected nodes, selects clicked node, and links back to thread', async () => {
  const a = mkNode('msg_a0000001', 'task', 'ready');
  const b = mkNode('msg_b0000002', 'run', 'in-progress');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    board: 'general',
    root: a.id,
    nodes: [a, b],
    edges: [{ from: a.id, to: b.id, type: 'parent' }],
    cursor: '1',
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

  render(<GraphScreen board="general" id={a.id} />);
  const nodeTitle = await screen.findByText('Node msg_b0000002');
  fireEvent.click(nodeTitle);
  const threadLink = await screen.findByRole('link', { name: 'Open thread' });
  expect(threadLink.getAttribute('href')).toBe('#/b/general/m/msg_b0000002');
  const focusLink = await screen.findByRole('link', { name: 'Focus graph here' });
  expect(focusLink.getAttribute('href')).toBe('#/b/general/m/msg_b0000002/graph');
  const backLink = screen.getByRole('link', { name: 'Back to thread' });
  expect(backLink.getAttribute('href')).toBe('#/b/general/m/msg_a0000001');
});
