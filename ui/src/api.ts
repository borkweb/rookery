// api.ts — every request of the web UI goes through here, to the page's own origin only (R-UI-C10). Each request sends the
// access token (Rookery-UI-Token) and the contract handshake (Rookery-Contract); a write may act as an agent profile with
// Rookery-Agent (R-UI-C4, DEFAULT D-93). A 401 switches the whole page to the "open the printed URL again" screen.
import { getToken } from './token';

export const CONTRACT = '0.3.0';

export class ApiError extends Error {
  status: number;
  reason: string;
  hint: string | null;
  constructor(status: number, reason: string, message: string, hint: string | null) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.hint = hint;
  }
}

type Listener = () => void;
const unauthorized = new Set<Listener>();
const readOnly = new Set<Listener>();
let locked = false;
let readOnlySeen = false;

// The page shows the 401 screen once any request is refused for its token, or when it has no token at all.
export function onUnauthorized(fn: Listener): () => void {
  unauthorized.add(fn);
  return () => unauthorized.delete(fn);
}
export const isLocked = (): boolean => locked || getToken() === null;

// A new token from the URL: the page may try again. The server may have started again, without ROOKERY_READONLY, so a
// read_only refusal seen before no longer holds.
export function unlock(): void {
  locked = false;
  readOnlySeen = false;
}

// A write refused with read_only means ROOKERY_READONLY is set: the page hides its write controls from then on (R-UI-C9).
export function onReadOnly(fn: Listener): () => void {
  readOnly.add(fn);
  return () => readOnly.delete(fn);
}
export const isReadOnly = (): boolean => readOnlySeen;

export type RequestOptions = { method?: 'GET' | 'POST'; body?: unknown; agent?: string | null; signal?: AbortSignal; idempotencyKey?: string };

// A new Idempotency-Key: ui- and 32 random hex digits.
export function newKey(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return `ui-${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
}

// The raw bytes of a GET, for a file download (GET /files/{sha256}), with the same headers and the same 401 handling.
export async function apiBytes(path: string, opts: { signal?: AbortSignal } = {}): Promise<ArrayBuffer> {
  const token = getToken();
  if (token === null) {
    locked = true;
    for (const fn of unauthorized) fn();
    throw new ApiError(401, 'unauthenticated', 'this page has no access token', 'open the URL that rookery ui printed');
  }
  let res: Response;
  try {
    res = await fetch(path, { headers: { 'Rookery-UI-Token': token, 'Rookery-Contract': CONTRACT }, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: opts.signal });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'rookery ui did not answer', 'check that rookery ui is still running, then open the URL it printed');
  }
  if (res.ok) return res.arrayBuffer();
  let err: { reason?: string; message?: string; hint?: string | null } = {};
  try { err = await res.json(); } catch { /* not JSON */ }
  if (res.status === 401) {
    locked = true;
    for (const fn of unauthorized) fn();
  }
  throw new ApiError(res.status, err.reason ?? `http_${res.status}`, err.message ?? `rookery ui answered ${res.status}`, err.hint ?? null);
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  return (await apiSized<T>(path, opts)).data;
}

// The same request, with the size of the answer's body in bytes (UTF-8), for reads that keep a byte budget.
export async function apiSized<T>(path: string, opts: RequestOptions = {}): Promise<{ data: T; bytes: number }> {
  const token = getToken();
  if (token === null) {
    locked = true;
    for (const fn of unauthorized) fn();
    throw new ApiError(401, 'unauthenticated', 'this page has no access token', 'open the URL that rookery ui printed');
  }
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = { 'Rookery-UI-Token': token, 'Rookery-Contract': CONTRACT, Accept: 'application/json' };
  if (opts.agent) headers['Rookery-Agent'] = opts.agent;
  let body: string | undefined;
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = opts.idempotencyKey ?? newKey();
    body = JSON.stringify(opts.body ?? {});
  }
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: opts.signal });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'rookery ui did not answer', 'check that rookery ui is still running, then open the URL it printed');
  }
  let data: unknown = null;
  let bytes = 0;
  try {
    const text = await res.text();
    bytes = new TextEncoder().encode(text).length;
    data = JSON.parse(text);
  } catch { /* not JSON */ }
  if (res.ok) return { data: data as T, bytes };
  const err = (data ?? {}) as { reason?: string; message?: string; hint?: string | null };
  if (res.status === 401) {
    locked = true;
    for (const fn of unauthorized) fn();
  }
  if (err.reason === 'read_only' && !readOnlySeen) {
    readOnlySeen = true;
    for (const fn of readOnly) fn();
  }
  throw new ApiError(res.status, err.reason ?? `http_${res.status}`, err.message ?? `rookery ui answered ${res.status}`, err.hint ?? null);
}

// A path segment, encoded.
export const seg = (s: string): string => encodeURIComponent(s);
