// Labels: the person adds and removes caller labels. The page never offers to remove a board. or waystone. label, and the
// server's refusal of a reserved key shows inline.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LabelEditor } from '../src/components/LabelEditor';
import { fakeServer, msg, writes } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const PATH = '/boards/general/messages/msg_lab00001/labels';
const m = msg('msg_lab00001', { labels: { review: 'open', 'waystone.card': 'handoff', 'board.task': 'x' } });

it('removes a caller label and offers no remove for reserved ones', async () => {
  const sent = fakeServer({ [`POST ${PATH}`]: () => ({ body: { ok: true } }) });
  const done = vi.fn();
  render(<LabelEditor board="general" m={m} onDone={done} />);
  expect(screen.queryByRole('button', { name: 'Remove the label waystone.card' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove the label board.task' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Remove the label review' }));
  await vi.waitFor(() => expect(done).toHaveBeenCalled());
  expect(writes(sent).map((r) => [r.path, r.body, r.headers['Waystone-Agent']])).toEqual([[PATH, { unset: ['review'] }, undefined]]);
});

it('adds a label with its value', async () => {
  const sent = fakeServer({ [`POST ${PATH}`]: () => ({ body: { ok: true } }) });
  const done = vi.fn();
  render(<LabelEditor board="general" m={m} onDone={done} />);
  fireEvent.click(screen.getByRole('button', { name: 'Add a label' }));
  fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'area' } });
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'ui' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add label' }));
  await vi.waitFor(() => expect(done).toHaveBeenCalled());
  expect(writes(sent)[0].body).toEqual({ set: { area: 'ui' } });
  expect(screen.queryByLabelText('Key')).toBeNull();
});

it("shows the server's refusal of a reserved key inline", async () => {
  fakeServer({ [`POST ${PATH}`]: () => ({ status: 400, body: { reason: 'reserved_label', message: 'the label prefix of waystone.inbox is reserved', hint: 'board. and waystone. keys are written only by waystone', next: [] } }) });
  const done = vi.fn();
  render(<LabelEditor board="general" m={m} onDone={done} />);
  fireEvent.click(screen.getByRole('button', { name: 'Add a label' }));
  fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'waystone.inbox' } });
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'done' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add label' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('reserved_label');
  expect(alert.textContent).toContain('the label prefix of waystone.inbox is reserved');
  expect((screen.getByLabelText('Key') as HTMLInputElement).value).toBe('waystone.inbox');
  expect(done).not.toHaveBeenCalled();
  // Close drops the refused key and the error, so the next add starts empty.
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Add a label' }));
  expect((screen.getByLabelText('Key') as HTMLInputElement).value).toBe('');
});
