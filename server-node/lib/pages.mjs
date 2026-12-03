// pages.mjs — opaque page tokens for search (R-SEARCH-2) and backlinks (R-VIEW-3). A token is the position after which
// the next page starts, in base 36, and a MAC over the kind, the query and that position, under the store's page key
// (migration 6). So a token from another query, or one the server never issued, fails its MAC and gets 400 usage; and a
// page starts after a fixed position, so later writes never repeat or shift a hit. A token matches
// ^[A-Za-z0-9._~-]{1,256}$.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { usage } from './errors.mjs';

const mac = (store, kind, query, pos) => createHmac('sha256', store.meta('page_key')).update(JSON.stringify([kind, query, pos])).digest('base64url').slice(0, 22);

export const pageToken = (store, kind, query, pos) => `${pos.toString(36)}.${mac(store, kind, query, pos)}`;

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
