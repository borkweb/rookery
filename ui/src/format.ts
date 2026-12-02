// format.ts — small display helpers.

const rtf = typeof Intl !== 'undefined' ? new Intl.RelativeTimeFormat('en', { numeric: 'auto' }) : null;

// "5 min ago", "in 3 h", for a time near now; the date for one further away.
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((t - now) / 1000);
  const a = Math.abs(s);
  if (!rtf) return new Date(t).toLocaleString();
  if (a < 45) return rtf.format(Math.round(s), 'second');
  if (a < 2700) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 64800) return rtf.format(Math.round(s / 3600), 'hour');
  if (a < 7 * 86400) return rtf.format(Math.round(s / 86400), 'day');
  return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export const fullTime = (iso: string | null | undefined): string => (iso ? new Date(iso).toLocaleString() : '');

// The first line of a message's text, for a row title.
export function firstLine(text: string, max = 160): string {
  const line = (text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const plain = line.replace(/^#{1,6}\s+/, '');
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// An ID shown short: msg_0mx6nuhga1313075ab5 stays whole; a qualified one loses its server.
export const shortRef = (ref: string): string => ref.replace(/^local:/, '');
