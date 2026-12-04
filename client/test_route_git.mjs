// test_route_git.mjs — how the client reads a checkout's remote key and board from git: R-ROUTE-C2 (origin, after
// insteadOf, from the repository config), R-ROUTE-C4 (pins), R-ROUTE-C5 (nothing in the environment sets the key) and
// R-ROUTE-C6 (the board). Every check reads `brief --json` routing, or a write's --json result, through the CLI. The
// server's URL has nothing listening, so a routed write stays queued and no test reaches the network.
import assert from 'node:assert';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deadUrl } from './fakeserver.mjs';
import { assertLocal, briefJson, git, gitIsolation, mkRepo, newRook, outboxOps, write, writeRouting } from './testkit.mjs';

const KEY = 'git.example.test/org/web';
const config = (url, { board, remotes = [KEY], pins } = {}) => ({
  servers: { example: { url, token: 'env:WAYSTONE_TOKEN' } },
  projects: [{ remotes, server: 'example', ...(board ? { board } : {}) }],
  ...(pins ? { pins } : {}),
});
const CARD = ['--status', 'in-progress', '--asked', 'a', '--did', 'd'];

test('R-ROUTE-C2 the key is the origin URL from the repository config, after insteadOf', async () => {
  const b = newRook();
  writeRouting(b, config(await deadUrl(), { board: 'general' }));

  // An alias in the person's global config rewrites the repo's origin (every scope's insteadOf applies).
  const alias = mkRepo(b, 'alias', { origin: 'gh:org/repo' });
  git(b, alias, ['config', '--global', 'url.https://github.com/.insteadOf', 'gh:']);
  assert.strictEqual(briefJson(b, {}, alias).routing.key, 'github.com/org/repo', 'gh:org/repo with the gh: alias');

  // Another remote is never read, even when origin is missing.
  const up = mkRepo(b, 'upstream-only');
  git(b, up, ['remote', 'add', 'upstream', `https://${KEY}.git`]);
  const r = briefJson(b, {}, up).routing;
  assert.deepStrictEqual([r.key, r.reason], [null, 'no_key'], 'a repo with only an upstream remote');

  // A linked worktree shares the repository config, so it has the main checkout's key.
  const main = mkRepo(b, 'main', { origin: `https://${KEY}.git` });
  git(b, main, ['worktree', 'add', '-q', join(b.root, 'main-wt'), '-b', 'wt']);
  assert.strictEqual(briefJson(b, {}, join(b.root, 'main-wt')).routing.key, KEY, 'the linked worktree');

  // pushurl and pushInsteadOf are never read.
  git(b, main, ['config', '--local', 'remote.origin.pushurl', 'https://push.example.test/other/repo']);
  git(b, main, ['config', '--global', 'url.https://push2.example.test/.pushInsteadOf', 'https://git.example.test/']);
  assert.strictEqual(briefJson(b, {}, main).routing.key, KEY, 'with a pushurl and a pushInsteadOf on other hosts');
});

test('R-ROUTE-C2 global origin and board are ignored', async () => {
  const b = newRook();
  writeRouting(b, config(await deadUrl()));
  const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
  const global = gitIsolation(b).GIT_CONFIG_GLOBAL;
  git(b, r, ['config', '--file', global, 'remote.origin.url', 'https://leak.example.test/x']);
  git(b, r, ['config', '--file', global, 'waystone.board', 'leak']);
  const routing = briefJson(b, {}, r).routing;
  assert.strictEqual(routing.key, KEY, "the repo's own origin, not the global one");
  assert.notStrictEqual(routing.board, 'leak', 'the global waystone.board is never read');
  assert.strictEqual(routing.reason, 'no_board', 'no board is set: the project has none, and the checkout has none');
});

test('R-ROUTE-C5 git environment does not route', async () => {
  const b = newRook();
  writeRouting(b, config(await deadUrl(), { board: 'general' }));
  const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
  const other = mkRepo(b, 'other', { origin: 'https://leak.example.test/other/repo.git' });
  git(b, other, ['config', '--local', 'waystone.board', 'leak']);
  const hostile = {
    GIT_DIR: { GIT_DIR: join(other, '.git') },
    GIT_CONFIG_PARAMETERS: { GIT_CONFIG_PARAMETERS: "'remote.origin.url'='https://leak.example.test/p' 'waystone.board'='leak'" },
    GIT_CONFIG_COUNT: { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'remote.origin.url', GIT_CONFIG_VALUE_0: 'https://leak.example.test/c', GIT_CONFIG_KEY_1: 'waystone.board', GIT_CONFIG_VALUE_1: 'leak' },
  };
  for (const [name, extra] of Object.entries(hostile)) {
    const routing = briefJson(b, extra, r).routing;
    assert.deepStrictEqual([routing.key, routing.board], [KEY, 'general'], `with ${name} in the environment`);
  }
});

test("R-ROUTE-C4 a pin matches the checkout's real path, not a subdirectory, a parent or another worktree", async () => {
  const b = newRook();
  const url = await deadUrl();
  const mirror = mkRepo(b, 'web-mirror', { origin: 'https://git.example.test/org/mirror-origin.git' });
  mkdirSync(join(mirror, 'src'));
  writeFileSync(join(mirror, 'src', 'a.txt'), 'a\n');
  git(b, mirror, ['add', '.']);
  git(b, mirror, ['commit', '-q', '-m', 'src']);
  writeRouting(b, config(url, { board: 'team-web', pins: [{ path: mirror, remote: KEY }] }));

  assert.strictEqual(briefJson(b, {}, mirror).routing.key, KEY, 'the pinned checkout uses the pin, not its origin');
  assert.strictEqual(briefJson(b, {}, join(mirror, 'src')).routing.key, KEY, 'its subdirectory src/, whose top level is the pinned path');
  const w = write(b, ['post', 'c4', 'from the pinned checkout'], {}, join(mirror, 'src'));
  assert.deepStrictEqual([w.code, w.result?.where, w.result?.state], [0, 'example:team-web', 'queued'], `the write from src/: ${w.err}`);

  git(b, mirror, ['worktree', 'add', '-q', join(b.root, 'mirror-wt'), '-b', 'wt']);
  const wt = briefJson(b, {}, join(b.root, 'mirror-wt')).routing;
  assert.deepStrictEqual([wt.key, wt.reason], ['git.example.test/org/mirror-origin', 'no_project'], "a linked worktree uses the repo's own origin");

  // A pin on a subdirectory does not cover the checkout above it.
  writeRouting(b, config(url, { board: 'team-web', pins: [{ path: join(mirror, 'src'), remote: KEY }] }));
  assert.strictEqual(briefJson(b, {}, mirror).routing.key, 'git.example.test/org/mirror-origin', 'a pin on src/ does not match its parent');

  // Real paths: a symbolic link to the checkout, with the pin naming either side.
  const link = join(b.root, 'link-to-mirror');
  symlinkSync(mirror, link);
  writeRouting(b, config(url, { board: 'team-web', pins: [{ path: link, remote: KEY }] }));
  assert.strictEqual(briefJson(b, {}, mirror).routing.key, KEY, 'the pin names the link, the write runs in the checkout');
  writeRouting(b, config(url, { board: 'team-web', pins: [{ path: mirror, remote: KEY }] }));
  assert.strictEqual(briefJson(b, {}, link).routing.key, KEY, 'the pin names the checkout, the write runs through the link');
});

test('R-ROUTE-C6 the board is the label, then waystone.board, then the project; else the write stays local', async () => {
  const b = newRook();
  writeRouting(b, config(await deadUrl()));
  const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
  git(b, r, ['config', '--local', 'waystone.board', 'team-api']);

  let w = write(b, ['card', 'c6', ...CARD, '--label', 'board=team-web'], {}, r);
  assert.deepStrictEqual([w.code, w.result?.where], [0, 'example:team-web'], `a card labeled board=team-web: ${w.err}`);
  w = write(b, ['card', 'c6', ...CARD], {}, r);
  assert.deepStrictEqual([w.code, w.result?.where], [0, 'example:team-api'], `a card with no label: ${w.err}`);
  assert.deepStrictEqual(outboxOps(b, {}, r).map((o) => [o.op, o.board]), [['card.write', 'team-web'], ['card.write', 'team-api']], 'the queued cards');

  // board=<server>:<board> names a server: the write stays local, and its stderr says why.
  const g = briefJson(b, {}, r);
  w = write(b, ['card', 'c6', ...CARD, '--label', 'board=other:team-web'], {}, r);
  assertLocal(w, 'board=other:team-web');
  assert.strictEqual(w.err.trim().split('\n').length, 1, `one stderr line says why: ${JSON.stringify(w.err)}`);
  assert.match(w.err, /board/, 'the stderr line names the check');
  assert.strictEqual(outboxOps(b, {}, r).length, 2, 'nothing more is queued');
  assert.strictEqual(briefJson(b, {}, r).routing.reason, g.routing.reason, 'routing describes the checkout, not the last write');

  // A checkout setting that is not a board name is not used.
  git(b, r, ['config', '--local', 'waystone.board', 'Not A Board']);
  assert.strictEqual(briefJson(b, {}, r).routing.reason, 'bad_board:checkout', 'a bad waystone.board');

  // waystone.board only in the person's global config, and no project board: no board is set.
  git(b, r, ['config', '--local', '--unset', 'waystone.board']);
  git(b, r, ['config', '--global', 'waystone.board', 'team-api']);
  const routing = briefJson(b, {}, r).routing;
  assert.deepStrictEqual([routing.board, routing.reason], [null, 'no_board'], 'waystone.board in the global config only');
  const before = outboxOps(b, {}, r).length;
  w = write(b, ['card', 'c6', ...CARD], {}, r);
  assertLocal(w, 'a card with no board');
  assert.strictEqual(outboxOps(b, {}, r).length, before, 'nothing more is queued');
});

test('R-ROUTE-C6 WAYSTONE_BOARD never chooses a routed board', async () => {
  const b = newRook();
  writeRouting(b, config(await deadUrl()));
  const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
  git(b, r, ['config', '--local', 'waystone.board', 'team-api']);
  const w = write(b, ['card', 'c6', ...CARD], { WAYSTONE_BOARD: 'other' }, r);
  assert.deepStrictEqual([w.code, w.result?.where], [0, 'example:team-api'], `${w.out} ${w.err}`);
});

test('R-ROUTE-C6 linked worktree without worktreeConfig', async () => {
  const b = newRook();
  writeRouting(b, config(await deadUrl()));
  const r = mkRepo(b, 'web', { origin: `https://${KEY}.git` });
  git(b, r, ['config', '--local', 'waystone.board', 'team-api']);
  git(b, r, ['worktree', 'add', '-q', join(b.root, 'web-wt'), '-b', 'wt']);
  assert.strictEqual(git(b, r, ['config', '--local', '--get', 'extensions.worktreeConfig'], { check: false }).code, 1, 'the repo has no worktreeConfig extension');
  const routing = briefJson(b, {}, join(b.root, 'web-wt')).routing;
  assert.deepStrictEqual([routing.key, routing.board, routing.reason], [KEY, 'team-api', null], 'the worktree reads waystone.board from the repository config');
  const w = write(b, ['post', 'c5', 'from the worktree'], {}, join(b.root, 'web-wt'));
  assert.strictEqual(w.result?.where, 'example:team-api', `the post from the worktree: ${w.err}`);
});

