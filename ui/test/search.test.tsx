// Search paging (R-SEARCH-2): Older asks for the page after the server's token with the same query, Newer goes back, and a
// new query starts again at the first page.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { matchAt, SearchScreen, Snippet } from '../src/screens/Search';
import { forgetToken, takeLaunch } from '../src/token';

const msg = (id: string, text: string) => ({ id, channel: 'notes', text, re: null, replyTo: null, by: 'user', labels: {}, reactions: {}, attachments: [], blocks: [], revision: 1, createdAt: '2026-12-01T00:00:00.000Z' });

let searches: URLSearchParams[] = [];
beforeEach(() => {
  forgetToken();
  history.replaceState(null, '', `/#token=${'c'.repeat(32)}`);
  takeLaunch(window);
  searches = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const [path, qs] = url.split('?');
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (path === '/boards') return json({ server: 'local', boards: [{ name: 'alpha', ref: 'local:alpha', title: 'alpha', team: 'local', permissions: {} }] });
    const q = new URLSearchParams(qs);
    searches.push(q);
    const page = q.get('page');
    return json(page === 'T1'
      ? { hits: [{ ref: 'local:general:msg_00000002', board: 'general', message: msg('msg_00000002', 'older hit') }], next: null, cursor: 'c.1' }
      : { hits: [{ ref: 'local:general:msg_00000001', board: 'general', message: msg('msg_00000001', 'newest hit') }], next: 'T1', cursor: 'c.1' });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('pages with the server token and the same query, and goes back without one', async () => {
  const { rerender } = render(<SearchScreen q="hit" board={null} />);
  expect(await screen.findByText('newest')).toBeTruthy();
  expect(searches.at(-1)!.get('page')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Older' }));
  expect(await screen.findByText('older')).toBeTruthy();
  const second = searches.at(-1)!;
  expect([second.get('q'), second.get('limit'), second.get('page'), second.get('boards')]).toEqual(['hit', '25', 'T1', null]);
  expect((screen.getByRole('button', { name: 'Older' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
  expect(await screen.findByText('newest')).toBeTruthy();
  expect(searches.at(-1)!.get('page')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Older' }));
  expect(await screen.findByText('older')).toBeTruthy();
  rerender(<SearchScreen q="hit" board="alpha" />);
  await vi.waitFor(() => expect(searches.at(-1)!.get('boards')).toBe('alpha'));
  expect(searches.at(-1)!.get('page')).toBeNull();
  expect(searches.filter((s) => s.get('boards') === 'alpha' && s.get('page') !== null)).toEqual([]);
});

it('marks the match where the server found it, even when lower case changes the length of the text before it', () => {
  const { container } = render(<Snippet text={'İstanbul and Ankara'} q="AND" />);
  expect(container.querySelector('mark')?.textContent).toBe('and');
  expect(matchAt('😀 Hello', 'hello')).toEqual({ start: 2, end: 7 });
  expect(matchAt('abc', 'x')).toBeNull();
});
