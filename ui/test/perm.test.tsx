// Read-only mode (R-UI-C9): a write control shows only when the board's permissions say true, so a read-only server shows
// none from the first render, and none shows while the board is still loading.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { permsOf } from '../src/perm';
import { ThreadScreen } from '../src/screens/Thread';
import { board, fakeServer, msg } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const claimed = {
  ref: 'local:general:msg_aaaaaaaa', message: msg('msg_aaaaaaaa'), replies: [], links: [], cursor: 'c.1',
  task: { state: 'claimed', owner: 'user', for: null, needs: [], claim: { by: 'user/claude:1a2b3c4d', epoch: 1, until: '2026-12-02T00:00:00.000Z' }, leaseMs: 1, result: null, reason: null, blockKind: null, requireVerified: false },
};
const thread = () => ({ body: claimed });
const history = () => ({ body: { events: [], cursor: 'c.1', more: false, truncated: false } });
const backlinks = () => ({ body: { backlinks: [], next: null, cursor: 'c.1' } });
const routes = {
  'GET /boards/general/messages/msg_aaaaaaaa': thread,
  'GET /boards/general/tasks/msg_aaaaaaaa/history': history,
  'GET /boards/general/messages/msg_aaaaaaaa/backlinks': backlinks,
};
const writeButtons = () => ['Complete', 'Release', 'Cancel task'].flatMap((name) => screen.queryAllByRole('button', { name }));

it('offers a write only when the permission is exactly true', () => {
  expect(permsOf(board('a', true), false)).toEqual({ write: true, resolve: true, readOnly: false });
  expect(permsOf(board('a', false), false)).toEqual({ write: false, resolve: false, readOnly: true });
  expect(permsOf(null, false)).toEqual({ write: false, resolve: false, readOnly: false });
  expect(permsOf({ permissions: {} as never }, false).write).toBe(false);
  expect(permsOf(board('a', true), true)).toEqual({ write: false, resolve: false, readOnly: true });
});

it('shows no write control on a read-only board, from the first render, and says why', async () => {
  fakeServer({ ...routes, 'GET /boards/general': () => ({ body: board('general', false) }) });
  render(<ThreadScreen board="general" id="msg_aaaaaaaa" onChanged={() => {}} />);
  expect(await screen.findByRole('note')).toBeTruthy();
  expect(screen.getByRole('note').textContent).toContain('WAYSTONE_READONLY');
  expect(screen.getByText('text of msg_aaaaaaaa', { selector: 'p' })).toBeTruthy();
  expect(writeButtons()).toEqual([]);
});

it('shows no write control while the board is loading, and shows them once it permits writes', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  fakeServer({ ...routes, 'GET /boards/general': async () => { await gate; return { body: board('general', true) }; } });
  render(<ThreadScreen board="general" id="msg_aaaaaaaa" onChanged={() => {}} />);
  expect(await screen.findByText('text of msg_aaaaaaaa', { selector: 'p' })).toBeTruthy();
  expect(writeButtons()).toEqual([]);
  open();
  expect(await screen.findByRole('button', { name: 'Complete' })).toBeTruthy();
  expect(screen.queryByRole('note')).toBeNull();
});
