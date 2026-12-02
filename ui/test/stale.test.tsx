// Stale answers: a list drops its old data as soon as its inputs change, and a task's history never shows the events of
// the task the page showed before.
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useApiAll } from '../src/hooks';
import { ThreadScreen } from '../src/screens/Thread';
import { board, fakeServer, msg } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('drops the old answers of useApiAll when its paths change, and keeps them on a reload', async () => {
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  fakeServer({ 'GET /a': () => ({ body: 'a' }), 'GET /b': async () => { await held; return { body: 'b' }; } });
  const { result, rerender } = renderHook(({ paths }) => useApiAll<string>(paths), { initialProps: { paths: ['/a'] } });
  await vi.waitFor(() => expect(result.current.data).toEqual(['a']));
  rerender({ paths: ['/b'] });
  expect(result.current.data).toBeNull();
  expect(result.current.loading).toBe(true);
  await act(async () => { open(); await held; });
  await vi.waitFor(() => expect(result.current.data).toEqual(['b']));
  act(() => result.current.reload());
  expect(result.current.data).toEqual(['b']);
});

it("never shows an earlier task's history under the next task", async () => {
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  const task = { state: 'ready', owner: 'user', for: null, needs: [], claim: null, leaseMs: 1, result: null, reason: null, blockKind: null, requireVerified: false };
  const thread = (id: string) => () => ({ body: { ref: `local:general:${id}`, message: msg(id), replies: [], links: [], cursor: 'c.1', task } });
  const ev = (type: string) => ({ cursor: `c.${type}`, type, createdAt: '2026-12-01T00:00:00.000Z', board: 'general', actor: 'user', payload: {} });
  fakeServer({
    'GET /boards/general': () => ({ body: board('general', false) }),
    'GET /boards/general/messages/msg_first001': thread('msg_first001'),
    'GET /boards/general/messages/msg_secnd001': thread('msg_secnd001'),
    'GET /boards/general/tasks/msg_first001/history': async () => { await held; return { body: { events: [ev('task.failed')], cursor: 'c.1', more: false, truncated: false } }; },
    'GET /boards/general/tasks/msg_secnd001/history': () => ({ body: { events: [ev('task.created')], cursor: 'c.1', more: false, truncated: false } }),
    'GET /boards/general/messages/msg_first001/backlinks': () => ({ body: { backlinks: [], next: null, cursor: 'c.1' } }),
    'GET /boards/general/messages/msg_secnd001/backlinks': () => ({ body: { backlinks: [], next: null, cursor: 'c.1' } }),
  });
  const { rerender } = render(<ThreadScreen board="general" id="msg_first001" onChanged={() => {}} />);
  await screen.findByText('text of msg_first001', { selector: 'p' });
  rerender(<ThreadScreen board="general" id="msg_secnd001" onChanged={() => {}} />);
  expect(await screen.findByText('task.created')).toBeTruthy();
  await act(async () => { open(); await held; });
  await new Promise((r) => setTimeout(r, 10));
  expect(screen.queryByText('task.failed')).toBeNull();
  expect(screen.getByText('task.created')).toBeTruthy();
});
