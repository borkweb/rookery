// pages.mjs — opaque page tokens for search (R-SEARCH-2), backlinks (R-VIEW-3), the snapshot (R-SNAP-2), the task list
// (R-BOUND-2) and the thread read (R-BOUND-3), and the byte budget of a page (R-SNAP-7, R-BOUND-1). A token is the
// position after which the next page starts, in base 36, and a MAC over the kind, the query and that position, under
// the store's page key (migration 6). So a token from another query, or one the server never issued, fails its MAC and
// gets 400 usage; and a page starts after a fixed position, so later writes never repeat or shift a hit. A token
// matches ^[A-Za-z0-9._~-]{1,256}$.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { usage } from './errors.mjs';

const mac = (store, kind, query, pos) => createHmac('sha256', store.meta('page_key')).update(JSON.stringify([kind, query, pos])).digest('base64url').slice(0, 22);

export const pageToken = (store, kind, query, pos) => `${pos.toString(36)}.${mac(store, kind, query, pos)}`;

// The length of pageToken(..., pos): its base-36 digits, a dot and the 22 characters of the MAC.
export const tokenLength = (pos) => pos.toString(36).length + 23;

// The position a token names, or 400 usage.
export function pageStart(store, kind, query, token) {
  const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{22})$/.exec(token);
  const pos = m ? parseInt(m[1], 36) : NaN;
  if (!m || !Number.isSafeInteger(pos) || !timingSafeEqual(Buffer.from(m[2]), Buffer.from(mac(store, kind, query, pos)))) {
    usage('the page token is not one this server issued for this query', 'start again without page, or send the next of the page before');
  }
  return pos;
}

// limit for a page: an integer of at least 1, at most maxPageSize, default `fallback`.
export function pageLimit(ctx, q, fallback) {
  if (!q.has('limit')) return fallback;
  const raw = q.get('limit');
  if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < 1) usage('limit must be an integer of at least 1');
  return Math.min(Number(raw), ctx.state.limits.maxPageSize);
}

// R-SNAP-7, R-BOUND-1 (DEFAULT D-111, D-113): the most bytes of UTF-8 JSON in one page body.
export const PAGE_BYTES = 4 * 1024 * 1024;

export const jsonBytes = (x) => Buffer.byteLength(JSON.stringify(x), 'utf8');

// `,"next":""` around a token.
const NEXT_KEY = 10;

// The byte budget of one page body (R-SNAP-7, R-BOUND-1). `envelope` is the body as the route sends it with its record
// arrays empty, without `next`, and with `more: true` when it carries `more`; `held` is the number of records it already
// holds (a thread read's first page holds its root). take(parts, pos) adds one record, given as [[array, value], ...]
// (a snapshot message brings its task and links), when the body with it, and with the `next` that a page ending after
// it carries (the token of position `pos`), stays within PAGE_BYTES; or when the page holds no record yet, because a
// page always holds one. The sum is the exact size of a body that ends early. A page that ends because nothing
// follows has no `next`, so it is smaller (`more: false` is one byte longer than `more: true`, and the missing `next`
// saves at least 33). So no page of two or more records passes the bound.
export function pageBudget(envelope, held = 0) {
  let used = jsonBytes(envelope);
  let count = held;
  const filled = new Set();
  return {
    take(parts, pos) {
      let size = 0;
      const seen = new Set(filled);
      for (const [array, value] of parts) {
        size += jsonBytes(value) + (seen.has(array) ? 1 : 0);
        seen.add(array);
      }
      if (count > 0 && used + size + NEXT_KEY + tokenLength(pos) > PAGE_BYTES) return false;
      used += size;
      for (const a of seen) filled.add(a);
      count++;
      return true;
    },
    get used() { return used; },
  };
}
