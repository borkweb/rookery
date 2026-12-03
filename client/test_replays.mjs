// test_replays.mjs — the replay record of the writes other than creates, which rookery ui and the MCP server share
// (replays.mjs; contract R-IDEM-4 to R-IDEM-6).
import assert from 'node:assert';
import test from 'node:test';
import { RookeryError } from './lib/errors.mjs';
import { createReplays } from './lib/replays.mjs';
import { errorReply } from './lib/ui.mjs';

const keep = (out) => out;
const replay = ({ out }) => ({ ...out, replayed: true });

test('a call that waits longer than the wait limit on a scope another call holds fails with unavailable, and nothing is recorded for it (R-IDEM-6)', async () => {
  const r = createReplays({ waitMs: 50 });
  let finish;
  const first = r.once('s', () => new Promise((done) => { finish = done; }), { keep, replay });
  const started = Date.now();
  await assert.rejects(r.once('s', () => ({ second: true }), { keep, replay }), (e) => e instanceof RookeryError && e.code === 'unavailable' && /10 seconds|50 ms|still runs/.test(e.message));
  assert.ok(Date.now() - started >= 45, 'it waited for the limit first');
  finish({ first: true });
  assert.deepEqual(await first, { first: true });
  assert.deepEqual(await r.once('s', () => ({ third: true }), { keep, replay }), { first: true, replayed: true }, 'the first call still records its success');
  // Another scope never waits.
  assert.deepEqual(await r.once('t', () => ({ other: true }), { keep, replay }), { other: true });
});

test('the default wait limit is 10 seconds, and a call that finishes within it is replayed to the waiter', async () => {
  const r = createReplays();
  assert.equal(r.waitMs, 10_000);
  let finish;
  const first = r.once('s', () => new Promise((done) => { finish = done; }), { keep, replay });
  const second = r.once('s', () => ({ second: true }), { keep, replay });
  setTimeout(() => finish({ first: true }), 20);
  assert.deepEqual(await first, { first: true });
  assert.deepEqual(await second, { first: true, replayed: true });
});

test('rookery ui answers unavailable with 503 and Retry-After (R-IDEM-6)', () => {
  const r = errorReply(new RookeryError('unavailable', 'a request with this key still runs', 'retry in a moment'));
  assert.equal(r.status, 503);
  assert.equal(r.headers['Retry-After'], '1');
  assert.equal(r.body.reason, 'unavailable');
});
