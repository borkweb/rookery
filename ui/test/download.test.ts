// Saving a stored file: the bytes become an application/octet-stream Blob, saved through a temporary <a download> and then
// revoked. The page never navigates to the blob: URL, opens it, or embeds it.
import { afterEach, expect, it, vi } from 'vitest';
import { downloadFile, REVOKE_MS, SAFE_TYPE, safeName } from '../src/download';

const ID = `file_${'b'.repeat(64)}`;
afterEach(() => vi.useRealTimers());

it('saves the file as an octet-stream Blob through a download link, revokes it, and never navigates', async () => {
  vi.useFakeTimers();
  const blobs: Blob[] = [];
  const revoked: string[] = [];
  const urls = {
    createObjectURL: (b: Blob) => { blobs.push(b); return 'blob:http://127.0.0.1/abc'; },
    revokeObjectURL: (u: string) => { revoked.push(u); },
  };
  const clicked: HTMLAnchorElement[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this); });
  const open = vi.fn();
  vi.stubGlobal('open', open);
  const hrefBefore = location.href;
  const fetched: string[] = [];
  // The stored type is HTML, which would run as the page if it were opened from a blob: URL.
  await downloadFile(ID, 'report.html', { fetchBytes: async (p) => { fetched.push(p); return new TextEncoder().encode('<script>x()</script>').buffer; }, urls });
  expect(fetched).toEqual([`/files/${'b'.repeat(64)}`]);
  expect(blobs).toHaveLength(1);
  expect(blobs[0].type).toBe(SAFE_TYPE);
  expect(SAFE_TYPE).toBe('application/octet-stream');
  expect(clicked).toHaveLength(1);
  expect(clicked[0].download).toBe('report.html');
  expect(clicked[0].getAttribute('href')).toBe('blob:http://127.0.0.1/abc');
  expect(clicked[0].target).toBe('');
  expect(clicked[0].isConnected).toBe(false);
  vi.advanceTimersByTime(REVOKE_MS - 1);
  expect(revoked).toEqual([]); // still alive while the browser starts the save
  vi.advanceTimersByTime(1);
  expect(revoked).toEqual(['blob:http://127.0.0.1/abc']);
  expect(open).not.toHaveBeenCalled();
  expect(location.href).toBe(hrefBefore);
  expect(document.querySelector('iframe, img, object, embed')).toBeNull();
  click.mockRestore();
  vi.unstubAllGlobals();
});

it('refuses an id that is not a stored file, before any request', async () => {
  const fetchBytes = vi.fn();
  await expect(downloadFile('../../etc/passwd', 'x', { fetchBytes })).rejects.toThrow('not a stored file id');
  expect(fetchBytes).not.toHaveBeenCalled();
});

it('gives the save dialog a plain file name', () => {
  expect(safeName('../a/b\\c.txt', 'f')).toBe('.._a_b_c.txt');
  expect(safeName('', 'fallback.bin')).toBe('fallback.bin');
  expect(safeName('..', 'fallback.bin')).toBe('fallback.bin');
});
