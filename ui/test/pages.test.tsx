// Paging the board's threads and cards (U2-1): nothing behind the newest 30 of a channel is lost, a merged list never shows
// an older thread before the newer ones of another channel are loaded, and cards are asked of the server by label.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { merge } from '../src/pages';
import { BoardScreen } from '../src/screens/Board';
import { board, fakeServer, msg, type Sent } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString();
const id = (ch: string, n: number) => `msg_${ch.slice(0, 4)}${String(n).padStart(4, '0')}`;
// 45 roots in busy (seconds 100..144) and 1 older root in quiet (second 5); busy root 3 is an open card.
const ROOTS = [
  ...Array.from({ length: 45 }, (_, i) => msg(id('busy', i), { channel: 'busy', text: `busy ${i}`, createdAt: at(100 + i), labels: i === 3 ? { 'waystone.card': 'handoff', 'waystone.inbox': 'open' } : {} })),
  msg(id('quiet', 0), { channel: 'quiet', text: 'quiet 0', createdAt: at(5) }),
];

function serve(channelsHeld?: Promise<void>): Sent[] {
  return fakeServer({
    'GET /boards/general': () => ({ body: board('general') }),
    'GET /boards/general/repos': () => ({ body: { repos: [], cursor: 'c.1' } }),
    'GET /boards/general/counts': () => ({ body: { board: 'general', tasks: { waiting: 0, ready: 0, claimed: 0, blocked: 0, completed: 0, failed: 0, canceled: 0 }, cards: { open: 1 }, cursor: 'c.1' } }),
    'GET /boards/general/channels': async () => { await channelsHeld; return { body: { channels: [{ channel: 'busy', count: 45 }, { channel: 'quiet', count: 1 }] } }; },
    'GET /inbox': () => ({ body: { items: [] } }),
    'GET /boards/general/threads': ({ query }) => {
      const want = Object.fromEntries(query.getAll('label').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      let list = ROOTS.filter((m) => m.channel === query.get('channel') && Object.entries(want).every(([k, v]) => (m.labels as Record<string, string>)[k] === v)).reverse();
      const before = query.get('before');
      if (before) list = list.slice(list.findIndex((m) => m.id === before) + 1);
      return { body: { threads: list.slice(0, Number(query.get('limit'))).map((message) => ({ message, replyCount: 0, lastReplyAt: null })), cursor: 'c.1' } };
    },
  });
}
const route = (o: { view: 'threads' | 'cards'; state?: string | null; channel?: string | null; repo?: string | null }) => ({ name: 'board' as const, board: 'general', repo: o.repo ?? null, channel: o.channel ?? null, view: o.view, state: o.state ?? null });
const shown = () => screen.queryAllByText(/^(busy|quiet) \d+$/).map((e) => e.textContent);

it('shows the newest 30 of a busy channel, holds back an older thread of another channel, and loads the rest with Older', async () => {
  const sent = serve();
  render(<BoardScreen route={route({ view: 'threads' })} />);
  expect(await screen.findByText('busy 44')).toBeTruthy();
  expect(shown()).toEqual(Array.from({ length: 30 }, (_, i) => `busy ${44 - i}`));
  // Each row is a link, not a table row that hides it, and the current view says so.
  expect(screen.queryAllByRole('row')).toEqual([]);
  expect(screen.getByText('busy 44').closest('a')?.getAttribute('href')).toBe(`#/b/general/m/${id('busy', 44)}`);
  expect(screen.getByRole('link', { name: 'threads' }).getAttribute('aria-current')).toBe('page');
  fireEvent.click(screen.getByRole('button', { name: 'Older threads' }));
  expect(await screen.findByText('quiet 0')).toBeTruthy();
  expect(shown()).toEqual([...Array.from({ length: 45 }, (_, i) => `busy ${44 - i}`), 'quiet 0']);
  const pages = sent.filter((r) => r.path === '/boards/general/threads');
  expect(pages.map((r) => [r.query.get('channel'), r.query.get('limit'), r.query.get('before')])).toEqual([
    ['busy', '31', null], ['quiet', '31', null], ['busy', '31', id('busy', 15)],
  ]);
  expect(screen.queryByRole('button', { name: 'Older threads' })).toBeNull();
});

it('asks the server for cards by label, and lists the open cards that the tile counts', async () => {
  const sent = serve();
  const { rerender } = render(<BoardScreen route={route({ view: 'cards' })} />);
  expect(await screen.findByText('busy 3')).toBeTruthy();
  expect(sent.filter((r) => r.path === '/boards/general/threads').every((r) => r.query.getAll('label').join() === 'waystone.card=handoff')).toBe(true);
  rerender(<BoardScreen route={route({ view: 'cards', state: 'open' })} />);
  expect(await screen.findByText('busy 3')).toBeTruthy();
  expect(sent.filter((r) => r.path === '/boards/general/threads').at(-1)!.query.getAll('label')).toEqual(['waystone.inbox=open']);
  expect(screen.getByRole('link', { name: /Open cards/ }).getAttribute('aria-current')).toBe('true');
});

it('merges channels down to the newest cutoff of the channels that have more', () => {
  const t = (n: number, ch: string) => ({ message: msg(`msg_${ch}${n}`, { createdAt: at(n), channel: ch }), replyCount: 0, lastReplyAt: null });
  const out = merge({ a: { threads: [t(50, 'a'), t(40, 'a')], more: true }, b: { threads: [t(45, 'b'), t(30, 'b')], more: false } });
  expect(out.threads.map((x) => x.message.createdAt)).toEqual([at(50), at(45), at(40)]);
  expect(out.more).toBe(true);
});

it('shows loading, not an empty list, while the channel list is on its way', async () => {
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  serve(held);
  render(<BoardScreen route={route({ view: 'threads' })} />);
  expect(await screen.findByRole('status', { name: 'Loading the threads' })).toBeTruthy();
  expect(screen.queryByText(/No threads/)).toBeNull();
  await act(async () => { open(); await held; });
  expect(await screen.findByText('busy 44')).toBeTruthy();
  expect(screen.queryByText(/No threads/)).toBeNull();
});
