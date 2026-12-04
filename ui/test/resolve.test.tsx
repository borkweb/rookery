// Resolve (R-INBOX-8): the person answers or dismisses an item from the inbox or from its thread. The request never sends
// Waystone-Agent, the page offers it only where the board allows resolve, the server's refusal shows inline, and the view
// reloads after a success.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { board, fakeServer, msg, writes } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const item = (id: string, o: Record<string, unknown> = {}) => ({
  id: `local:general:${id}`, type: 'card', board: 'general', channel: 'planning', by: 'user/claude:1a2b3c4d', for: 'user', createdAt: '2026-12-01T00:00:00.000Z',
  question: `question of ${id}`, options: [], recommendation: null, source: null, ...o,
});
const ITEMS = [
  item('msg_card0001', { options: [{ label: 'ship', description: 'merge it' }, { label: 'wait' }], recommendation: 'ship' }),
  item('msg_stuck001', { type: 'stuck' }),
  item('msg_mirror01', { source: 'tracker' }),
  item('msg_other001', { board: 'locked', id: 'local:locked:msg_other001' }),
];

function inboxPage(resolve: (body: unknown) => { status?: number; body: unknown }) {
  let items = ITEMS;
  const sent = fakeServer({
    'GET /boards': () => ({ body: { server: 'local', boards: [board('general', true), board('locked', false)] } }),
    'GET /inbox': () => ({ body: { items } }),
    'POST /boards/general/messages/msg_card0001/resolve': (r) => {
      const out = resolve(r.body);
      if (!out.status) items = items.slice(1);
      return out;
    },
  });
  history.replaceState(null, '', '/#/inbox');
  render(<App />);
  return sent;
}
const card = async (id: string) => (await screen.findByText(`question of ${id}`)).closest('li') as HTMLElement;

it('answers a card with one of its options as the person, then reloads the inbox', async () => {
  const sent = inboxPage(() => ({ status: 201, body: { ok: true } }));
  const li = await card('msg_card0001');
  for (const id of ['msg_stuck001', 'msg_mirror01', 'msg_other001']) {
    expect(within(await card(id)).queryByRole('button', { name: 'Answer or dismiss' })).toBeNull();
  }
  fireEvent.click(within(li).getByRole('button', { name: 'Answer or dismiss' }));
  fireEvent.click(within(li).getByRole('button', { name: /^ship/ }));
  fireEvent.click(within(li).getByRole('button', { name: 'Answer' }));
  await vi.waitFor(() => expect(writes(sent)).toHaveLength(1));
  const w = writes(sent)[0];
  expect(w.body).toEqual({ answer: 'ship' });
  expect(w.headers['Waystone-Agent']).toBeUndefined();
  expect(w.headers['Idempotency-Key']).toMatch(/^ui-[0-9a-f]{32}$/);
  await vi.waitFor(() => expect(sent.filter((r) => r.path === '/inbox').length).toBeGreaterThan(1));
});

it('dismisses with a note', async () => {
  const sent = inboxPage(() => ({ status: 201, body: { ok: true } }));
  const li = await card('msg_card0001');
  fireEvent.click(within(li).getByRole('button', { name: 'Answer or dismiss' }));
  fireEvent.click(within(li).getByRole('button', { name: 'Dismiss instead' }));
  fireEvent.change(within(li).getByLabelText('Note (optional)'), { target: { value: 'not needed' } });
  fireEvent.click(within(li).getByRole('button', { name: 'Dismiss' }));
  await vi.waitFor(() => expect(writes(sent)).toHaveLength(1));
  expect(writes(sent)[0].body).toEqual({ dismiss: true, note: 'not needed' });
});

it("shows the server's refusal inline and keeps the form", async () => {
  inboxPage(() => ({ status: 409, body: { reason: 'invalid_card', message: 'msg_card0001 is not waiting on anyone', hint: 'waystone inbox lists what waits on you', next: [] } }));
  const li = await card('msg_card0001');
  fireEvent.click(within(li).getByRole('button', { name: 'Answer or dismiss' }));
  fireEvent.change(within(li).getByLabelText('Answer'), { target: { value: 'in words' } });
  fireEvent.click(within(li).getByRole('button', { name: 'Answer' }));
  const alert = await within(li).findByRole('alert');
  expect(alert.textContent).toContain('invalid_card');
  expect(alert.textContent).toContain('is not waiting on anyone');
  expect(within(li).getByLabelText('Answer')).toBeTruthy();
});

it('answers a task blocked on the person from its thread, without Waystone-Agent', async () => {
  const blocked = { state: 'blocked', owner: 'user', for: null, needs: [], claim: null, leaseMs: 1, result: null, reason: 'Which port?', blockKind: 'person', requireVerified: false };
  const sent = fakeServer({
    'GET /boards/general': () => ({ body: board('general', true) }),
    'GET /boards/general/messages/msg_task0001': () => ({ body: { ref: 'local:general:msg_task0001', message: msg('msg_task0001'), replies: [], links: [], cursor: 'c.1', task: blocked } }),
    'GET /boards/general/tasks/msg_task0001/history': () => ({ body: { events: [], cursor: 'c.1', more: false, truncated: false } }),
    'GET /boards/general/messages/msg_task0001/backlinks': () => ({ body: { backlinks: [], next: null, cursor: 'c.1' } }),
    'POST /boards/general/messages/msg_task0001/resolve': () => ({ status: 201, body: { ok: true } }),
  });
  history.replaceState(null, '', '/#/b/general/m/msg_task0001');
  render(<App />);
  expect(await screen.findByText('Which port?', { selector: '.ask-q' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Answer'), { target: { value: '8080' } });
  fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
  expect(await screen.findByText('Answered.')).toBeTruthy();
  expect(writes(sent).map((r) => [r.path, r.body, r.headers['Waystone-Agent']])).toEqual([['/boards/general/messages/msg_task0001/resolve', { answer: '8080' }, undefined]]);
});
