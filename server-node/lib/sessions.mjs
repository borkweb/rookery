// sessions.mjs — the sessions of the MCP endpoint (R-MCP-2, R-MCP-3, R-MCP-7, R-MCP-13).
//
// A session belongs to the person whose token opened it. Its ID is 8 lower-case hex characters from 32 random bits
// (the prefix, which names the session's default actor mcp:<client>:<prefix>), then 24 more random hex characters.
// Another person's token, an unknown ID and an expired ID all get the same answer, null, and leave every session as it
// was (DEFAULT D-60).
//
// Sessions live in memory: a restart ends them all, and their clients start new ones (see the README, "Spec
// questions"). The prefixes that each person was issued are kept in the store (mcp_prefixes) for
// max(maxCheckoutLeaseMs, idempotencyRetentionMs), so that no two sessions of one person opened within that window
// share a prefix, and so share no default actor, across restarts too (R-MCP-3, DEFAULT D-25).
//
// Idle time is read from the server clock (ctx.now), so test mode's /test/clock drives it, and nothing expires on a
// timer of its own: a session found idle longer than limits.mcpSessionIdleMs is dropped when a request names it, or
// when its person opens another session (R-MCP-13).
import { randomBytes } from 'node:crypto';
import { ApiError } from './errors.mjs';

// The most live sessions one person may hold at once, and the most sessions one person may open within the prefix
// window. Past either, initialize gets 429 rate_limited (see the README, "Resource bounds (B5)").
export const MAX_SESSIONS_PER_PERSON = 1000;
export const MAX_OPENED_PER_WINDOW = 10000;
// Retry-After on the live-session cap. On the window cap it is the time until the oldest prefix row leaves the window,
// which can be the whole window.
export const SESSION_RETRY_AFTER_S = 60;
// How many random prefixes initialize draws before it gives up; each draw collides with probability at most
// MAX_OPENED_PER_WINDOW / 2^32.
const DRAWS = 16;

// R-MCP-7: lower-case; each run of characters outside [a-z0-9:._-] becomes -; leading characters that are not letters
// go; at most 46 characters; `client` when nothing is left.
export function cleanClientName(name) {
  const s = (typeof name === 'string' ? name : '').toLowerCase().replace(/[^a-z0-9:._-]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 46);
  return s || 'client';
}

const rateLimited = (message, hint, retryAfterS = SESSION_RETRY_AFTER_S) => {
  const e = new ApiError('rate_limited', message, hint);
  e.headers['Retry-After'] = String(retryAfterS);
  return e;
};

export class Sessions {
  constructor(app) {
    this.app = app;
    this.byId = new Map();
    this.byPerson = new Map(); // person -> Set of sessions
    // Draws one prefix; a test replaces it to force a collision.
    this.draw = () => randomBytes(4).toString('hex');
  }

  // POST /test/reset deletes every session with the data (R-TEST-4).
  clear() {
    this.byId.clear();
    this.byPerson.clear();
  }

  get idleMs() {
    return this.app.state.limits.mcpSessionIdleMs;
  }

  get windowMs() {
    const l = this.app.state.limits;
    return Math.max(l.maxCheckoutLeaseMs, l.idempotencyRetentionMs);
  }

  expired(s, now) {
    return now - s.last > this.idleMs;
  }

  drop(s) {
    this.byId.delete(s.id);
    const set = this.byPerson.get(s.person);
    set?.delete(s);
    if (set && !set.size) this.byPerson.delete(s.person);
  }

  // The live session with this ID for this person, or null: an unknown ID, an expired one and another person's get the
  // same null. Finding a session does not touch it; the caller touches it once the request is the owner's.
  find(id, person, now) {
    if (typeof id !== 'string') return null;
    const s = this.byId.get(id);
    if (!s) return null;
    if (this.expired(s, now)) {
      this.drop(s);
      return null;
    }
    return s.person === person ? s : null;
  }

  touch(s, now) {
    if (now > s.last) s.last = now;
  }

  // Opens a session for person, whose client named itself clientName. Returns the session. Throws rate_limited past
  // either cap. Runs one write transaction: the prefix check and its record are one step.
  open(person, clientName, now) {
    const mine = this.byPerson.get(person) ?? new Set();
    for (const s of [...mine]) if (this.expired(s, now)) this.drop(s);
    if ((this.byPerson.get(person)?.size ?? 0) >= MAX_SESSIONS_PER_PERSON) {
      throw rateLimited(`${person} holds ${MAX_SESSIONS_PER_PERSON} MCP sessions; the limit is ${MAX_SESSIONS_PER_PERSON}`, 'end a session with DELETE /mcp, or wait for one to go idle');
    }
    const store = this.app.store;
    // A session kept busy outlives its prefix's record, so the live sessions' prefixes are taken as well.
    const live = new Set([...(this.byPerson.get(person) ?? [])].map((s) => s.id.slice(0, 8)));
    const prefix = store.write(() => {
      store.run('DELETE FROM mcp_prefixes WHERE person = ? AND opened_at <= ?', person, now - this.windowMs);
      // The count stops at the cap, so an open reads at most MAX_OPENED_PER_WINDOW index entries.
      const n = Number(store.get('SELECT COUNT(*) AS n FROM (SELECT 1 FROM mcp_prefixes WHERE person = ? LIMIT ?)', person, MAX_OPENED_PER_WINDOW).n);
      if (n >= MAX_OPENED_PER_WINDOW) {
        // A place frees when the oldest row leaves the window, at opened_at + windowMs (rows at or before
        // now - windowMs are deleted above).
        const oldest = Number(store.get('SELECT MIN(opened_at) AS t FROM mcp_prefixes WHERE person = ?', person).t);
        const wait = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
        throw rateLimited(`${person} opened ${MAX_OPENED_PER_WINDOW} MCP sessions within ${this.windowMs} ms; the limit is ${MAX_OPENED_PER_WINDOW}`, `reuse an open session instead of opening a new one; the next place frees in ${wait} s`, wait);
      }
      for (let i = 0; i < DRAWS; i++) {
        const p = this.draw();
        if (live.has(p) || store.get('SELECT 1 FROM mcp_prefixes WHERE person = ? AND prefix = ?', person, p)) continue;
        store.run('INSERT INTO mcp_prefixes (person, prefix, opened_at) VALUES (?, ?, ?)', person, p, now);
        return p;
      }
      throw new ApiError('unavailable', 'no free session prefix was found', 'retry in a moment');
    });
    const s = {
      id: prefix + randomBytes(12).toString('hex'),
      person,
      agent: `mcp:${cleanClientName(clientName)}:${prefix}`,
      opened: now,
      last: now,
    };
    this.byId.set(s.id, s);
    if (!this.byPerson.has(person)) this.byPerson.set(person, new Set());
    this.byPerson.get(person).add(s);
    return s;
  }
}
