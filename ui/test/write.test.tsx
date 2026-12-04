// One write per form submit (R-IDEM-4): a double click sends one request, a retry of the same request keeps its
// Idempotency-Key, and a changed request or the next write after a success gets a new one.
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TaskActions } from '../src/components/TaskActions';
import { useWrite } from '../src/write';
import { fakeServer, writes } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const KEY = /^ui-[0-9a-f]{32}$/;

it('keeps the key across retries of the same request and makes a new one when the request changes or succeeds', async () => {
  let fail = true;
  const sent = fakeServer({ 'POST /x': () => (fail ? { status: 503, body: { reason: 'store_busy', message: 'busy', hint: null, next: [] } } : { body: { ok: true } }) });
  const { result } = renderHook(() => useWrite());
  const attempt = (body: unknown) => act(async () => { await result.current.send('/x', body).catch(() => {}); });
  await attempt({ text: 'a' });
  expect(result.current.error?.reason).toBe('store_busy');
  await attempt({ text: 'a' });
  await attempt({ text: 'b' });
  fail = false;
  await attempt({ text: 'b' });
  await attempt({ text: 'b' });
  const keys = writes(sent).map((r) => r.headers['Idempotency-Key']);
  expect(keys.every((k) => KEY.test(k))).toBe(true);
  expect(keys[0]).toBe(keys[1]); // a retry of the same request
  expect(keys[2]).not.toBe(keys[1]); // a changed request
  expect(keys[3]).toBe(keys[2]); // the retry that succeeds
  expect(keys[4]).not.toBe(keys[3]); // the next write after a success
  expect(result.current.error).toBeNull();
});

it('sends one release for a double click', async () => {
  let answer!: () => void;
  const held = new Promise<void>((r) => { answer = r; });
  const sent = fakeServer({ 'POST /boards/general/tasks/msg_aaaaaaaa/release': async () => { await held; return { body: { ok: true } }; } });
  const done = vi.fn();
  const task = { state: 'claimed' as const, owner: 'user', for: null, needs: [], claim: { by: 'user/claude:1a2b3c4d', epoch: 1, until: '2026-12-02T00:00:00.000Z' }, leaseMs: 1, result: null, reason: null, blockKind: null, requireVerified: false };
  render(<TaskActions board="general" id="msg_aaaaaaaa" task={task} onDone={done} />);
  fireEvent.click(screen.getByRole('button', { name: 'Release' }));
  const confirm = screen.getByRole('button', { name: 'Release' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await act(async () => { answer(); await held; });
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith('released'));
  expect(writes(sent)).toHaveLength(1);
  expect(writes(sent)[0].headers['Waystone-Agent']).toBe('claude:1a2b3c4d');
});
