// The reply composer: the preview is drawn by the same Markdown component as the messages, a double click posts one reply
// as the person, and a refusal shows inline with the text kept.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReplyComposer } from '../src/components/Composer';
import { fakeServer, writes } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const PATH = '/boards/general/messages/msg_root0001/replies';

it('previews the Markdown as a message shows it, with no unsafe link', () => {
  fakeServer({});
  render(<ReplyComposer board="general" id="msg_root0001" onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText('Reply text'), { target: { value: '**bold** [x](javascript:alert(1)) ![i](https://example.test/a.png) <b>raw</b>' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const preview = screen.getByLabelText('Preview');
  expect(preview.querySelector('strong')?.textContent).toBe('bold');
  expect(preview.querySelector('.md-nolink')?.textContent).toBe('x');
  expect(preview.querySelector('img')).toBeNull();
  expect(preview.querySelector('a.md-image')?.getAttribute('href')).toBe('https://example.test/a.png');
  expect(preview.querySelector('b')).toBeNull();
  expect(preview.textContent).toContain('<b>raw</b>');
});

it('posts one reply as the person for a double click, then clears the text', async () => {
  let answer!: () => void;
  const held = new Promise<void>((r) => { answer = r; });
  const sent = fakeServer({ [`POST ${PATH}`]: async () => { await held; return { status: 201, body: { ok: true } }; } });
  const done = vi.fn();
  render(<ReplyComposer board="general" id="msg_root0001" onDone={done} />);
  fireEvent.change(screen.getByLabelText('Reply text'), { target: { value: 'Looks good.' } });
  const post = screen.getByRole('button', { name: 'Post reply' });
  fireEvent.click(post);
  fireEvent.click(post);
  await act(async () => { answer(); await held; });
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(writes(sent)).toHaveLength(1);
  expect(writes(sent)[0].body).toEqual({ text: 'Looks good.' });
  expect(writes(sent)[0].headers['Waystone-Agent']).toBeUndefined();
  expect((screen.getByLabelText('Reply text') as HTMLTextAreaElement).value).toBe('');
});

it('retries a refused reply with the same key, and keeps the text', async () => {
  let n = 0;
  const sent = fakeServer({ [`POST ${PATH}`]: () => (++n === 1 ? { status: 503, body: { reason: 'store_busy', message: 'the store is busy', hint: 'try again', next: [] } } : { status: 201, body: { ok: true } }) });
  render(<ReplyComposer board="general" id="msg_root0001" onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText('Reply text'), { target: { value: 'Again.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Post reply' }));
  expect((await screen.findByRole('alert')).textContent).toContain('store_busy');
  expect((screen.getByLabelText('Reply text') as HTMLTextAreaElement).value).toBe('Again.');
  fireEvent.click(screen.getByRole('button', { name: 'Post reply' }));
  await vi.waitFor(() => expect(writes(sent)).toHaveLength(2));
  expect(writes(sent)[1].headers['Idempotency-Key']).toBe(writes(sent)[0].headers['Idempotency-Key']);
});
