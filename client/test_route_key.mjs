// test_route_key.mjs — R-ROUTE-C1: the remote key of a git remote URL. The vectors without an insteadOf map go through the
// module seam remoteKey(url); the ones with a map go through git (F28): the map goes into the repo's config, and the key
// is read from `brief --json` routing.key.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { briefJson, git, mkRepo, newRook, ROOT, writeRouting } from './testkit.mjs';

const VECTORS = JSON.parse(readFileSync(join(ROOT, 'spec', 'vectors', 'remote-keys.json'), 'utf8')).cases;

// A valid config that routes none of the vector keys, so brief --json shows the checkout's key and nothing else.
const CONFIG = {
  servers: { example: { url: 'https://waystone.example.test/', token: 'env:WAYSTONE_TOKEN' } },
  projects: [{ remotes: ['git.example.test/nobody/nothing'], server: 'example', board: 'general' }],
};

test('R-ROUTE-C1 remote-key vectors', async () => {
  const { remoteKey } = await import('./lib/remotekey.mjs');
  const plain = VECTORS.filter((c) => !c.insteadOf);
  assert.ok(plain.length > 60, 'the vectors file has its cases');
  for (const c of plain) assert.strictEqual(remoteKey(c.url), c.key, `${c.name}: ${JSON.stringify(c.url)}`);
});

test('R-ROUTE-C1 remote-key vectors with insteadOf, through git', () => {
  const b = newRook();
  writeRouting(b, CONFIG);
  const cases = VECTORS.filter((x) => x.insteadOf);
  assert.ok(cases.length >= 4, 'the vectors file has its insteadOf cases');
  for (const c of cases) {
    const r = mkRepo(b, `v-${c.name}`, { origin: c.url });
    for (const [base, prefixes] of Object.entries(c.insteadOf)) for (const p of prefixes) git(b, r, ['config', '--local', '--add', `url.${base}.insteadOf`, p]);
    assert.strictEqual(briefJson(b, {}, r).routing?.key, c.key, `${c.name}: ${JSON.stringify(c.url)}`);
  }
});
