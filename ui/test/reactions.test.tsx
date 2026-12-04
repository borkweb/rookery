// Reactions: the person adds one from the fixed set or types one, and removes their own. A typed reaction is checked as
// the server checks it, so one the server would refuse is never sent.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { emojiProblem, Reactions } from '../src/components/Reactions';
import { fakeServer, msg, writes } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const PATH = '/boards/general/messages/msg_rea00001/reactions';
const m = msg('msg_rea00001', { reactions: { '👍': ['user', 'user/claude:1a2b3c4d'], '👀': ['user/codex:9f8e7d6c'] } });

it('checks a typed reaction as the server does: 1 to 64 bytes of UTF-8, no white space', () => {
  expect(emojiProblem('🚀'.repeat(16))).toBeNull(); // 64 bytes
  expect(emojiProblem('🚀'.repeat(17))).toMatch(/64 bytes/);
  expect(emojiProblem(':shipit:')).toBeNull();
  expect(emojiProblem('')).not.toBeNull();
  expect(emojiProblem('a b')).toMatch(/spaces/);
  expect(emojiProblem('a b')).toMatch(/spaces/);
});

it("removes the person's own reaction and adds one they have not made", async () => {
  const sent = fakeServer({ [`POST ${PATH}`]: () => ({ body: { ok: true } }) });
  const done = vi.fn();
  render(<Reactions m={m} edit={{ board: 'general', onDone: done }} />);
  fireEvent.click(screen.getByRole('button', { name: '👍 2, remove yours' }));
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: '👀 1, add yours' }));
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(2));
  expect(writes(sent).map((r) => [r.body, r.headers['Waystone-Agent']])).toEqual([[{ emoji: '👍', remove: true }, undefined], [{ emoji: '👀' }, undefined]]);
});

it('adds one from the fixed set, and sends a typed one only when the server would take it', async () => {
  const sent = fakeServer({ [`POST ${PATH}`]: () => ({ body: { ok: true } }) });
  render(<Reactions m={m} edit={{ board: 'general', onDone: () => {} }} />);
  fireEvent.click(screen.getByRole('button', { name: 'React' }));
  fireEvent.click(screen.getByRole('button', { name: '🎉' }));
  await vi.waitFor(() => expect(screen.queryByRole('group', { name: 'Reactions to pick' })).toBeNull());
  expect(writes(sent)).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'React' }));
  fireEvent.change(screen.getByLabelText('Or type one'), { target: { value: '🚀'.repeat(17) } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect((await screen.findByRole('alert')).textContent).toContain('64 bytes');
  fireEvent.change(screen.getByLabelText('Or type one'), { target: { value: '🚀'.repeat(16) } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await vi.waitFor(() => expect(writes(sent)).toHaveLength(2));
  expect(writes(sent).map((r) => r.body)).toEqual([{ emoji: '🎉' }, { emoji: '🚀'.repeat(16) }]);
});

it("shows the server's refusal inline", async () => {
  fakeServer({ [`POST ${PATH}`]: () => ({ status: 404, body: { reason: 'message_not_found', message: 'no message msg_rea00001 on general', hint: null, next: [] } }) });
  render(<Reactions m={m} edit={{ board: 'general', onDone: () => {} }} />);
  fireEvent.click(screen.getByRole('button', { name: '👀 1, add yours' }));
  expect((await screen.findByRole('alert')).textContent).toContain('message_not_found');
});

it('shows the reactions without buttons when the board permits no writes', () => {
  render(<Reactions m={m} edit={null} />);
  expect(screen.queryAllByRole('button')).toEqual([]);
  expect(screen.getByRole('list', { name: 'Reactions' }).textContent).toContain('👍 2');
});
