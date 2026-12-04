// W2-2 what the pull leaves behind: no secret in copy.db or in any output, private file modes (G28), and the shape of
// `sync --json` `pulled` (G23).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deadUrl } from './fakeserver.mjs';
import { writeRouting } from './testkit.mjs';
import { KEY, STATUSES, WEB, box, cli, copyIds, copyPath, keys, pulledOf } from './test_pull_kit.mjs';

test('W2-2 C46 R-SYNC-C1 secrets never reach copy.db', async () => {
  const SECRET = 'pw-sentinel-5e1f';
  for (const how of ['env', 'file']) {
    const TOKEN = `tok-sentinel-${how}-9a7c3d`;
    const { b, f, r } = await box();
    try {
      const u = new URL(f.url);
      const url = `${u.protocol}//carol:${SECRET}@${u.host}${u.pathname}`;
      let token = 'env:WAYSTONE_TOKEN';
      if (how === 'file') {
        const file = join(b.rk, 'token.txt');
        writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
        token = `file:${file}`;
      }
      writeRouting(b, { servers: { example: { url, token } }, projects: [{ remotes: [KEY], server: 'example', board: WEB }] });
      const env = how === 'env' ? { WAYSTONE_TOKEN: TOKEN } : { WAYSTONE_TOKEN: '' };
      const m = f.post(WEB, { text: 'copied' }).id;
      const outs = [];
      for (const args of [['post', 'c46', 'one'], ['sync'], ['brief'], ['inbox']]) {
        const x = await cli(b, args, env, r);
        outs.push(x.out, x.err);
      }
      assert.ok(copyIds(b).includes(m), `${how}: the pull ran and copied the board`);
      assert.ok(f.log.some((e) => e.headers.authorization === `Bearer ${TOKEN}`), `${how}: the token was used`);
      const dir = dirname(copyPath(b));
      for (const name of readdirSync(dir).filter((n) => n.startsWith('copy.db'))) {
        const bytes = readFileSync(join(dir, name)).toString('latin1');
        for (const s of [TOKEN, SECRET]) assert.ok(!bytes.includes(s), `${how}: ${name} holds ${s}`);
      }
      for (const s of [TOKEN, SECRET]) assert.ok(!outs.join('\n').includes(s), `${how}: the output holds ${s}`);
      assert.strictEqual(statSync(copyPath(b)).mode & 0o777, 0o600, `${how}: copy.db mode`);
      assert.strictEqual(statSync(dir).mode & 0o777, 0o700, `${how}: the directory mode`);
    } finally { await f.close(); }
  }
});

test('W2-2 C48 R-ROUTE-C9 sync --json pulled shape', async () => {
  const { b, f, r } = await box({ boards: [WEB, 'ops'] });
  try {
    assert.strictEqual((await cli(b, ['follow', 'example:ops'])).code, 0);
    f.forbid.add('ops');
    const dead = await deadUrl();
    writeRouting(b, {
      servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' }, gone: { url: dead, token: 'env:WAYSTONE_TOKEN' } },
      projects: [{ remotes: [KEY], server: 'example', board: WEB }, { remotes: ['git.example.test/org/gone'], server: 'gone', board: WEB }],
    });
    const s = await cli(b, ['sync'], { WAYSTONE_NET_TIMEOUT_MS: '1000' }, r);
    for (const name of ['example', 'gone']) {
      const p = pulledOf(s, name);
      assert.deepStrictEqual(keys(p), ['boards', 'inbox'], `${name}: ${s.out} ${s.err}`);
      assert.ok(STATUSES.includes(p.inbox), `${name}: inbox ${p.inbox}`);
      for (const x of p.boards) {
        assert.deepStrictEqual(keys(x), ['board', 'events', 'more', 'reason', 'status'], `${name}: ${JSON.stringify(x)}`);
        assert.ok(STATUSES.includes(x.status), `${name}: ${x.board} status ${x.status}`);
      }
    }
    const p = pulledOf(s);
    assert.deepStrictEqual(p.boards.map((x) => [x.board, x.status]).sort(), [['ops', 'forbidden'], [WEB, 'ok']]);
    assert.deepStrictEqual(pulledOf(s, 'gone'), { boards: [], inbox: 'unreachable' }, 'a pull that did not run');
  } finally { await f.close(); }
});
