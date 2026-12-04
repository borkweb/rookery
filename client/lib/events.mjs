// events.mjs — events, tail and wait. A wait never polls in a loop for the agent: it reads PRAGMA data_version about
// every 250 ms, and wakes at the earliest lease expiry so a lapsed claim is seen.
import { fail } from './errors.mjs';
import { eventOf, lastCursor, messageRow, needMessage, rootOf, sweepExpired } from './model.mjs';
import { jparse, parseDuration } from './util.mjs';

export const POLL_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const channelMatch = (channel, want) => (want.endsWith('/') ? channel === want.slice(0, -1) || channel?.startsWith(want) : channel === want);

// A stub of a hidden reply (R-SHARE-15) matches on what the reader already sees of it: its type, and the channel and
// root of its thread, read from the event row. A label filter matches its root's labels only, never the reply's own,
// so a filter cannot probe a hidden reply's labels.
function matches(ctx, e, f, r = null) {
  const channel = e.message?.channel ?? (e.stub ? r?.channel : null);
  const re = e.message ? (e.message.re ?? e.message.id) : (e.stub ? r?.re : null);
  if (f.types?.length && !f.types.includes(e.type)) return false;
  if (f.channel && !(channel && channelMatch(channel, f.channel))) return false;
  if (f.re && re !== f.re) return false;
  if (f.labels && Object.keys(f.labels).length) {
    const root = re ? messageRow(ctx.store, re) : null;
    const rootLabels = root ? jparse(root.labels, {}) : {};
    const own = e.message?.labels ?? {};
    if (!Object.entries(f.labels).every(([k, v]) => own[k] === v || rootLabels[k] === v)) return false;
  }
  return true;
}

// At most MAX_EVENTS events; a larger limit is clamped, never usage (ruling R20).
export const MAX_EVENTS = 500;

export function queryEvents(ctx, { after = 0, types, channel, re, labels, limit = 100 } = {}) {
  const max = Math.min(MAX_EVENTS, Number.isFinite(Number(limit)) ? Number(limit) : 100);
  const out = [];
  let cursor = Number(after);
  for (;;) {
    const rows = ctx.store.all('SELECT * FROM events WHERE cursor > ? ORDER BY cursor LIMIT 500', cursor);
    if (!rows.length) break;
    for (const r of rows) {
      cursor = Number(r.cursor);
      const e = eventOf(r, ctx);
      if (matches(ctx, e, { types, channel, re, labels }, r)) { out.push(e); if (out.length >= max) return { events: out, cursor: lastCursor(ctx.store), scanned: cursor }; }
    }
  }
  return { events: out, cursor: lastCursor(ctx.store), scanned: cursor };
}

// The start point of `wait <id>`: the root's thread, after the cursor of <id>'s own message.posted event.
export function threadStart(ctx, id) {
  const row = needMessage(ctx, id);
  const own = ctx.store.get("SELECT MIN(cursor) AS c FROM events WHERE message_id = ? AND type = 'message.posted'", id);
  return { re: rootOf(row), after: Number(own?.c ?? 0) };
}

// The earliest lease end of the board at or after now: a claimed task's claim, or any active participation of a
// shared task, which may lapse in any open state (R-LEASE-5, R-SHARE-11). A lease already past is left out: a
// read-only process records no lapse (ruling R17), so waking for it again would only spin.
export function nextLapse(store, now) {
  const claim = store.get("SELECT MIN(claim_until) AS u FROM tasks WHERE state = 'claimed' AND claim_until >= ?", now)?.u ?? null;
  const part = store.shared() ? store.get('SELECT MIN(until) AS u FROM participations WHERE active = 1 AND until >= ?', now)?.u ?? null : null;
  if (claim === null) return part === null ? null : Number(part);
  return part === null ? Number(claim) : Math.min(Number(claim), Number(part));
}

// Sleep until the next poll; wake early at the earliest lease expiry so the sweep runs on time.
export async function pause(ctx, deadline) {
  const lease = nextLapse(ctx.store, ctx.now());
  const now = Date.now();
  let ms = POLL_MS;
  if (lease !== null) ms = Math.min(ms, Math.max(5, lease - ctx.now() + 5));
  if (deadline !== undefined) ms = Math.min(ms, Math.max(0, deadline - now));
  if (ms > 0) await sleep(ms);
}

// Returns the first matching event after `after`, or null at the timeout. filter: { types, channel, re, labels }.
export async function waitEvent(ctx, { after, filter = {}, timeoutMs }) {
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  let cursor = after;
  let seenVersion = -1;
  for (;;) {
    sweepExpired(ctx);
    const v = ctx.store.dataVersion();
    if (v !== seenVersion || lastCursor(ctx.store) > cursor) {
      seenVersion = v;
      const { events, scanned } = queryEvents(ctx, { after: cursor, ...filter, limit: 1 });
      if (events.length) return events[0];
      cursor = Math.max(cursor, scanned);
    }
    if (deadline !== undefined && Date.now() >= deadline) return null;
    await pause(ctx, deadline);
  }
}

export const timeoutError = (what) => fail('timeout', what, 'run the wait again; re-arm only on timeout');
export { parseDuration };
