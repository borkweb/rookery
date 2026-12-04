// download.ts — saving a stored file. GET /files/{sha256} needs the Waystone-Contract header (and the token under
// --require-token), so a plain link cannot fetch it: the page fetches the bytes and saves them through a blob: URL. A
// blob: URL has the page's own origin, so a stored HTML or SVG file opened from one could run script as the page. So the
// Blob is always application/octet-stream, whatever the file's type, and it is only ever saved through a temporary
// <a download> click, then revoked. The page never navigates to a blob: URL, opens one in a tab, or puts one in an
// iframe, <img> or <object>, and it shows no previews.
import { apiBytes, seg } from './api';

export const SAFE_TYPE = 'application/octet-stream';

// A file name for the save dialog: no path separators or control characters.
export function safeName(name: string | null | undefined, fallback: string): string {
  const clean = String(name ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 200);
  return clean && clean !== '.' && clean !== '..' ? clean : fallback;
}

type Deps = {
  fetchBytes: (path: string) => Promise<ArrayBuffer>;
  doc: Document;
  urls: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
};

const defaults = (): Deps => ({ fetchBytes: (p) => apiBytes(p), doc: document, urls: URL });

// Save the stored file `file_<sha256>` under `name`. Throws ApiError when the server refuses.
// How long the blob: URL lives after the click.
export const REVOKE_MS = 1500;

export async function downloadFile(fileId: string, name: string | null | undefined, deps: Partial<Deps> = {}): Promise<void> {
  const d = { ...defaults(), ...deps };
  const m = /^file_([0-9a-f]{64})$/.exec(fileId);
  if (!m) throw new Error(`not a stored file id: ${fileId.slice(0, 80)}`);
  const bytes = await d.fetchBytes(`/files/${seg(m[1])}`);
  const blob = new Blob([bytes], { type: SAFE_TYPE });
  const url = d.urls.createObjectURL(blob);
  try {
    const a = d.doc.createElement('a');
    a.href = url;
    a.download = safeName(name, `${fileId.slice(0, 17)}.bin`);
    a.rel = 'noopener';
    a.style.display = 'none';
    d.doc.body.append(a);
    a.click();
    a.remove();
  } finally {
    // Revoke once the save has surely started: some browsers cancel a download whose URL is revoked at once.
    setTimeout(() => d.urls.revokeObjectURL(url), REVOKE_MS);
  }
}
