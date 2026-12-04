import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fmtMs, ReportsScreen } from '../src/screens/Reports';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('fmtMs formats seconds, minutes, and hours', () => {
  expect(fmtMs(45_000)).toBe('45s');
  expect(fmtMs(12 * 60_000)).toBe('12m');
  expect(fmtMs(95 * 60_000)).toBe('1h 35m');
});

it('ReportsScreen renders wait, rework, and stage breakdowns', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    board: 'general',
    wait: {
      totalMs: 900_000, openMs: 0, openCount: 0, closedCount: 1, medianMs: 900_000, p90Ms: 900_000,
      byRepo: { app: 900_000 }, bySource: { direct: 900_000 },
      slowest: [{ id: 'msg_q0000001', channel: 'runs/r1', repo: 'app', source: null, status: 'done', durationMs: 900_000, title: 'Proceed?', createdAt: '2026-12-01T10:00:00.000Z' }],
    },
    rework: {
      totalSlices: 2, rejectedCount: 1, reworkRate: 0.5, reworkMs: 600_000, byRepo: { app: 1 },
      byModel: [{ harness: 'codex', model: 'gpt-5', slices: 2, rejections: 1, rate: 0.5 }],
    },
    stages: {
      totalsMs: { plan: 600_000, build: 1_200_000 }, medianMs: { plan: 600_000, build: 1_200_000 },
      byRepo: {}, untrackedCount: 0, runCount: 1,
    },
    cursor: '1',
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

  render(<ReportsScreen board="general" />);
  expect((await screen.findAllByText('50.0%')).length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText('gpt-5')).toBeTruthy();
  expect(screen.getByText('build')).toBeTruthy();
  expect(screen.getByRole('link', { name: /Proceed\?/ }).getAttribute('href')).toBe('#/b/general/m/msg_q0000001');
});
