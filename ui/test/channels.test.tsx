import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { href, parseRoute } from '../src/router';
import { BoardScreen, groupChannels } from '../src/screens/Board';
import { board, fakeServer, msg } from './fake';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('groupChannels collapses hundreds of prefixed channels into top-level prefix groups', () => {
  const groups = groupChannels([
    { channel: 'backlog/alpha', count: 19 },
    { channel: 'backlog/beta', count: 26 },
    { channel: 'runs/2026-11-10-a', count: 1 },
    { channel: 'runs/2026-11-10-b', count: 1 },
    { channel: 'cards/alpha', count: 2 },
    { channel: 'general', count: 3 },
  ]);
  expect(groups.map((g) => [g.prefix, g.count, g.items.length])).toEqual([
    ['backlog/', 45, 2],
    ['cards/', 2, 1],
    ['general', 3, 1],
    ['runs/', 2, 2],
  ]);
});

it('router round-trips repo on board and reports routes', () => {
  expect(href.board('general', { repo: 'alpha', view: 'cards' })).toBe('#/b/general?repo=alpha&view=cards');
  expect(parseRoute('#/b/general?repo=alpha&view=cards')).toEqual({
    name: 'board', board: 'general', repo: 'alpha', channel: null, view: 'cards', state: null,
  });
  expect(href.reports('general', 'alpha')).toBe('#/reports?repo=alpha');
  expect(parseRoute('#/reports?repo=alpha')).toEqual({ name: 'reports', board: 'general', repo: 'alpha' });
});

it('BoardScreen scopes counts, channels, inbox and tasks to the selected repo', async () => {
  const sent = fakeServer({
    'GET /boards/general': () => ({ body: board('general') }),
    'GET /boards/general/repos': () => ({ body: { repos: [{ repo: 'alpha', count: 3 }, { repo: 'beta', count: 1 }], cursor: '1' } }),
    'GET /boards/general/counts': () => ({
      body: { board: 'general', tasks: { waiting: 0, ready: 2, claimed: 0, blocked: 0, completed: 0, failed: 0, canceled: 0 }, cards: { open: 0 }, cursor: '1' },
    }),
    'GET /boards/general/channels': () => ({ body: { channels: [{ channel: 'backlog/alpha', count: 2 }] } }),
    'GET /inbox': () => ({ body: { items: [], cursor: '1' } }),
    'GET /boards/general/tasks': () => ({
      body: {
        tasks: [{
          ref: 'local:general:msg_t0000001',
          message: msg('msg_t0000001', { channel: 'backlog/alpha', text: 'Alpha task', labels: { repo: 'alpha' } }),
          task: { state: 'ready', owner: 'user', for: null, needs: [], claim: null, leaseMs: 1800000, result: null, reason: null, blockKind: null, requireVerified: false },
        }],
        more: false,
        cursor: '1',
      },
    }),
  });

  render(<BoardScreen route={{ name: 'board', board: 'general', repo: 'alpha', channel: null, view: 'tasks', state: null }} />);
  expect(await screen.findByText('Alpha task')).toBeTruthy();
  const select = screen.getByLabelText('Filter by repository') as HTMLSelectElement;
  expect(select.value).toBe('alpha');
  expect(sent.find((r) => r.path === '/boards/general/counts')?.query.get('repo')).toBe('alpha');
  expect(sent.find((r) => r.path === '/boards/general/channels')?.query.get('repo')).toBe('alpha');
  expect(sent.find((r) => r.path === '/boards/general/tasks')?.query.get('repo')).toBe('alpha');
  expect(sent.find((r) => r.path === '/inbox')?.query.get('repo')).toBe('alpha');

  fireEvent.change(select, { target: { value: 'beta' } });
  expect(window.location.hash).toBe('#/b/general?repo=beta');
});
