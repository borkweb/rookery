// test_e2e_sync.mjs — the W2-1 flow end to end on test-mode server-node (test ruling 5, criterion C20): writes made while
// the server is down wait in the outbox, a restart on the same store and a new URL in routing.json let `sync --now` send
// them, each lands once, each key replays, and a second sync sends nothing. A direct replay uses the CLI's actor
// (alice/tester), because a key's scope is the actor, the board and the kind (R-IDEM-3).
import assert from 'node:assert';
import { join } from 'node:path';
import test from 'node:test';
import { api, newRook, outboxOps, resetBody, routedRepo, startServerNode, syncAsync, write, writeRouting } from './testkit.mjs';

const KEY = 'git.example.test/org/web';
const CARD = ['--status', 'in-progress', '--asked', 'ship the outbox', '--did', 'queued while the server was down'];
const config = (url) => ({ servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } }, projects: [{ remotes: [KEY], server: 'example', board: 'team-web' }] });

test('R-ROUTE-C9 R-SYNC-C2 e2e: writes queued while the server is down are sent once after it returns', async () => {
  const b = newRook();
  const store = join(b.root, 'server.db');
  let s = await startServerNode(b, { store, reset: resetBody() });
  let task;
  try {
    const created = await api(s.url, 'POST', '/boards/team-web/tasks', { body: { channel: 'e2e', text: 'take this one' } });
    assert.strictEqual(created.status, 201, created.text);
    task = created.json.message.id;
  } finally { await s.stop(); }

  // The server is down: both writes wait in its outbox.
  const r = routedRepo(b, { url: s.url });
  const card = write(b, ['card', 'e2e', ...CARD], {}, r);
  assert.deepStrictEqual([card.code, card.result?.state, card.result?.where], [0, 'queued', 'example:team-web'], `${card.out} ${card.err}`);
  const claim = write(b, ['tasks', 'claim', `example:team-web:${task}`], {}, r);
  assert.deepStrictEqual([claim.code, claim.result?.state], [0, 'queued'], `${claim.out} ${claim.err}`);
  const queued = outboxOps(b, {}, r);
  assert.deepStrictEqual(queued.map((o) => [o.id, o.op, o.state]), [[card.result.op, 'card.write', 'queued'], [claim.result.op, 'task.claim', 'queued']]);

  s = await startServerNode(b, { store, serverName: 'example' });
  try {
    writeRouting(b, config(s.url));
    const first = await syncAsync(b, ['--now'], {}, r);
    assert.strictEqual(first.code, 0, `${first.out} ${first.err}`);
    assert.deepStrictEqual(first.result.servers.map((x) => [x.name, x.sent, x.queued, x.error]), [['example', 2, 0, null]], 'both are sent');
    assert.deepStrictEqual(outboxOps(b, {}, r), [], 'the outbox is empty');

    const threads = await api(s.url, 'GET', '/boards/team-web/threads?channel=e2e');
    const cards = threads.json.threads.filter((t) => t.message.id !== task);
    assert.strictEqual(cards.length, 1, `the card is on the server once: ${threads.text}`);
    const held = await api(s.url, 'GET', `/boards/team-web/messages/${task}`);
    assert.strictEqual(held.json?.task?.state, 'claimed', `the claim is held: ${held.text}`);
    assert.match(held.json.task.claim?.by ?? '', /^alice\/tester$/, 'by the CLI profile');

    const [cardKey, claimKey] = queued.map((o) => o.key);
    const cardReplay = await api(s.url, 'POST', '/boards/team-web/cards', { key: cardKey, agent: 'tester', body: { channel: 'e2e', status: 'in-progress', asked: 'ship the outbox', did: 'queued while the server was down' } });
    assert.strictEqual(cardReplay.json?.replayed, true, `the card's key replays: ${cardReplay.text}`);
    assert.strictEqual(cardReplay.json?.message?.id, cards[0].message.id, 'the same card');
    const claimReplay = await api(s.url, 'POST', `/boards/team-web/tasks/${task}/claim`, { key: claimKey, agent: 'tester', body: {} });
    assert.strictEqual(claimReplay.json?.replayed, true, `the claim's key replays: ${claimReplay.text}`);

    const second = await syncAsync(b, ['--now'], {}, r);
    assert.strictEqual(second.code, 0, second.err);
    assert.deepStrictEqual(second.result.servers.map((x) => [x.name, x.sent, x.replayed, x.queued]), [['example', 0, 0, 0]], 'a second sync sends nothing');
    const after = await api(s.url, 'GET', '/boards/team-web/threads?channel=e2e');
    assert.strictEqual(after.json.threads.length, 2, 'still one card and one task');
  } finally { await s.stop(); }
});
