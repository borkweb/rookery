// replays.mjs — the replay record of the writes other than creates (contract R-IDEM-4 to R-IDEM-6). A create keeps its key in
// the store (messages.idem_key, tasks.idem_key); every other write keeps its first success here, in this process's memory,
// for one key scope. `rookery ui` and the MCP server each hold one record for as long as they run.
export const REPLAY_MS = 3_600_000;
export const MAX_REPLAYS = 5000;

// A record lives replayMs (an hour), and the record keeps at most maxReplays (5,000), so a long run cannot grow it without
// bound. A scope is a string that the caller builds from the actor, the board, the operation, the target and the key.
export function createReplays({ replayMs = REPLAY_MS, maxReplays = MAX_REPLAYS } = {}) {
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

  // Run apply once for a scope. A later request with the scope waits for the one that runs, then replays its success, or runs
  // again when it failed (R-IDEM-5): a failure records nothing. keep(out) is what the record stores, replay(record, scope)
  // what a repeat returns; record.out may be changed in place, so a replay can drop what the record must not keep (R-IDEM-9).
  async function once(scope, apply, { keep = (out) => out, replay }) {
    while (pending.has(scope)) await pending.get(scope);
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

  return { once };
}
