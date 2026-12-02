// The proof form: it sends the proof items the person filled in, and it says plainly when the server wants proof.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api';
import { type CompleteBody, ProofForm, proofItems } from '../src/components/ProofForm';
import { agentFor, pickerActors } from '../src/components/TaskActions';

afterEach(cleanup);

it('shows proof_required as its own error, with what counts as proof', async () => {
  const submit = vi.fn(async () => {
    throw new ApiError(422, 'proof_required', 'completing needs proof of kind command, file or url; a note does not count', "add --run '<your test command>'");
  });
  render(<ProofForm actor="user/claude:1a2b3c4d" onSubmit={submit} onCancel={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Complete' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Proof is required');
  expect(alert.textContent).toContain('Add at least one command, file or URL proof item');
  expect(alert.textContent).toContain('proof_required');
  expect(submit).toHaveBeenCalledWith({ proof: [] });
});

it('sends a URL, a command with its exit code, and a stored file, with the result', async () => {
  const sent: CompleteBody[] = [];
  render(<ProofForm actor="user/claude:1a2b3c4d" onSubmit={async (b) => { sent.push(b); }} onCancel={() => {}} />);
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://example.test/pull/1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add a proof item' }));
  fireEvent.click(screen.getAllByRole('button', { name: 'command' })[1]);
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npm test' } });
  fireEvent.change(screen.getByLabelText('Exit code'), { target: { value: '0' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add a proof item' }));
  fireEvent.click(screen.getAllByRole('button', { name: 'file' })[2]);
  fireEvent.change(screen.getByLabelText('Stored file'), { target: { value: `file_${'a'.repeat(64)}` } });
  fireEvent.change(screen.getByLabelText('Result (optional)'), { target: { value: 'Paging works.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Complete' }));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    result: 'Paging works.',
    proof: [
      { kind: 'url', url: 'https://example.test/pull/1' },
      { kind: 'command', command: 'npm test', exitCode: 0 },
      { kind: 'file', fileId: `file_${'a'.repeat(64)}` },
    ],
  });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('drops empty items, so a blank form sends no proof and the server decides', () => {
  const blank = { url: '', command: '', exitCode: '0', fileId: '', fileKind: '', summary: '' };
  expect(proofItems([{ kind: 'url', ...blank }, { kind: 'command', ...blank }])).toEqual([]);
});

it('acts only as the person or a plain agent profile, never as a source', () => {
  expect(agentFor('user')).toBeNull();
  expect(agentFor('user/claude:1a2b3c4d')).toBe('claude:1a2b3c4d');
  expect(agentFor('user/source:tracker')).toBeNull();
  expect(pickerActors('user/claude:1a2b3c4d')).toEqual(['user/claude:1a2b3c4d', 'user']);
  expect(pickerActors('user/source:tracker')).toEqual(['user']);
  expect(pickerActors(null)).toEqual(['user']);
});
