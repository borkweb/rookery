// replays.mjs — the replay record of the writes other than creates (contract R-IDEM-4 to R-IDEM-6). A create keeps its key in
// the store (messages.idem_key, tasks.idem_key); every other write keeps its first success here, in this process's memory,
// for one key scope. `waystone ui` and the MCP server each hold one record for as long as they run.
import { fail } from './errors.mjs';

export const REPLAY_MS = 3_600_000;
export const MAX_REPLAYS = 5000;
export const WAIT_MS = 10_000; // the longest a request waits on another with its scope (R-IDEM-6)

// A record lives replayMs (an hour), and the record keeps at most maxReplays (5,000), so a long run cannot grow it without
// bound. A scope is a string that the caller builds from the actor, the board, the operation, the target and the key.
// waitMs is the wait limit of R-IDEM-6; a test passes a shorter one.
export function createReplays({ replayMs = REPLAY_MS, maxReplays = MAX_REPLAYS, waitMs = WAIT_MS } = {}) {
  const pending = new Map(); // scope -> the promise of the request that runs with it (R-IDEM-6)
  const replays = new Map(); // scope -> { at, out } of its first success (R-IDEM-4), oldest first

  function prune(now) {
    for (const [k, v] of replays) { if (now - v.at < replayMs && replays.size <= maxReplays) break; replays.delete(k); }
  }
  function lookup(scope) {
    prune(Date.now());
    return replays.has(scope) ? replays.get(scope) : null;
  }
  function remember(scope, out) {
    replays.delete(scope);
    replays.set(scope, { at: Date.now(), out });
    prune(Date.now());
  }

  // Run apply once for a scope. A later request with the scope waits for the one that runs (at most waitMs), then replays
  // its success, or runs again when it failed (R-IDEM-5): a failure records nothing. keep(out) is what the record stores,
  // replay(record) what a repeat returns; record.out may be changed in place, so a replay can drop what the record must not
  // keep (R-IDEM-9).
  async function once(scope, apply, { keep = (out) => out, replay }) {
    // Wait while another request runs with the scope, at most waitMs in all; then fail with unavailable, which records
    // nothing. The loop stays here, not in a helper: its last pending.has() and the pending.set() below must run with no
    // await between them, or two waiters that wake together could both run apply after a failure.
    const deadline = Date.now() + waitMs;
    while (pending.has(scope)) {
      let timer;
      const late = new Promise((res) => { timer = setTimeout(() => res(true), Math.max(0, deadline - Date.now())); });
      const timedOut = await Promise.race([pending.get(scope).then(() => false), late]);
      clearTimeout(timer);
      if (timedOut && pending.has(scope)) fail('unavailable', `a request with this idempotency key still runs after ${waitMs} ms`, 'retry in a moment with the same key');
    }
    const prior = lookup(scope);
    if (prior) return replay(prior);
    let done;
    pending.set(scope, new Promise((res) => { done = res; }));
    try {
      const out = await apply();
      remember(scope, keep(out));
      return out;
    } finally { pending.delete(scope); done(); }
  }

  return { once, waitMs };
}
