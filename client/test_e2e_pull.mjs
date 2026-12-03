// W2-2 end to end against server-node: R-SYNC-C1 after a real 410 cursor_expired (the G1 recipe). The order matters:
// a write that gets a result in a 200 batch pulls its own board once right after (G18), so every client write comes
// before Bob's post that must expire.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOB, CONTROL_TOKEN, api, board, newRook, resetBody, routedRepo, startServerNode } from './testkit.mjs';
import { T0, WEB, at, boardOf, cli, qid } from './test_pull_kit.mjs';

const DAY = 86_400_000;

test('W2-2 C52 R-SYNC-C1 end to end against server-node: an expired cursor re-reads the board by snapshot', async () => {
  const b = newRook();
  // alice has no manage grant, so the server refuses her edit of Bob's message (R-OWN-1).
  const boards = [board(WEB, { alice: ['read', 'write', 'claim', 'resolve'], bob: ['read', 'write', 'claim'] })];
  const s = await startServerNode(b, { reset: { ...resetBody({ boards }), eventRetentionMs: 7 * DAY } });
  let stopped = false;
  try {
    const r = routedRepo(b, { url: s.url });
    const bobPost = async (text) => {
      const res = await api(s.url, 'POST', `/boards/${WEB}/messages`, { token: BOB, body: { channel: 'e2e', text } });
      assert.strictEqual(res.status, 201, res.text);
      return res.json.message.id;
    };
    const bob0 = await bobPost('bob0');
    const edit = await cli(b, ['edit', qid(bob0), 'not mine to edit'], {}, r);
    assert.strictEqual(edit.result?.state, 'refused', `the edit of bob0 is refused and held: ${edit.out} ${edit.err}`);
    const mine = await cli(b, ['post', 'e2e', 'mine'], {}, r);
    assert.strictEqual(mine.result?.state, 'sent', `${mine.out} ${mine.err}`);
    const first = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(first)?.status, 'ok', `the first copy: ${first.out} ${first.err}`);

    const bob1 = await bobPost('bob1');
    const jump = await api(s.url, 'POST', '/test/clock/advance', { token: CONTROL_TOKEN, body: { ms: 8 * DAY } });
    assert.strictEqual(jump.status, 200, jump.text);
    const bob2 = await bobPost('bob2');
    const before = await cli(b, ['outbox'], at(T0), r);
    assert.match(before.out, /refused/, 'the outbox holds the refused edit');

    const again = await cli(b, ['sync'], {}, r);
    assert.strictEqual(boardOf(again)?.status, 'reread', `the pull got 410 and read the board again: ${again.out} ${again.err}`);
    await s.stop();
    stopped = true;
    for (const [name, id] of [['bob1', bob1], ['bob2', bob2]]) {
      const read = await cli(b, ['read', qid(id)]);
      assert.deepStrictEqual([read.code, read.result?.message?.text], [0, name], `${name} reads from the copy with the server down: ${read.out} ${read.err}`);
    }
    assert.strictEqual((await cli(b, ['outbox'], at(T0), r)).out, before.out, 'outbox --json is byte-equal');
  } finally { if (!stopped) await s.stop(); }
});
