// test_actor.mjs — who writes (C8a) and which repo a command is about (C19a, C16's git spawn).
import assert from 'node:assert';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { repoSlug, resolveActor } from './lib/actor.mjs';
import { mkRepo, newRook, rk } from './testkit.mjs';

test('the CLI resolves the actor in order: --source, --as, profile, session ids, agent markers, user', () => {
  const rows = [
    [{ source: 'ci', env: { WAYSTONE_PROFILE: 'prof', CLAUDECODE: '1' } }, 'source:ci', '--source'],
    [{ as: 'bob', env: { WAYSTONE_PROFILE: 'prof', CLAUDE_CODE_SESSION_ID: 'abc' } }, 'bob', '--as'],
    [{ env: { WAYSTONE_PROFILE: 'prof', CLAUDE_CODE_SESSION_ID: 'abc', CLAUDECODE: '1' } }, 'prof', 'WAYSTONE_PROFILE'],
    [{ env: { CLAUDE_CODE_SESSION_ID: '07E9EAE0-1a39', CODEX_SESSION_ID: 'zzz', CLAUDECODE: '1' } }, 'claude:07e9eae0', 'CLAUDE_CODE_SESSION_ID'],
    [{ env: { CODEX_SESSION_ID: 'a1b2c3d4e5', CLAUDECODE: '1' } }, 'codex:a1b2c3d4', 'CODEX_SESSION_ID'],
    [{ env: { CLAUDECODE: '1', CODEX_HOME: '/x', WAYSTONE_READONLY: '1' } }, 'agent:claude', 'CLAUDECODE'],
    [{ env: { CODEX_HOME: '/x' } }, 'agent:codex', 'CODEX_*'],
    [{ env: { PATH: '/usr/bin', WAYSTONE_READONLY: '1' } }, 'user', 'no agent marker'],
  ];
  for (const [{ as, source, env }, actor, step] of rows) assert.deepEqual(resolveActor(env, { as, source }), { actor, step, explicit: as !== undefined || source !== undefined }, step);
  assert.equal(resolveActor({}, { surface: 'mcp', clientName: 'Fancy Client 2' }).actor, 'mcp:fancy-client-2');
});

test('whoami prints the actor and the step; an invalid profile fails with invalid_profile', () => {
  const b = newRook();
  const w = rk(b, ['whoami'], { WAYSTONE_PROFILE: undefined, CLAUDECODE: '1' });
  assert.equal(w.out.trim(), 'agent:claude (CLAUDECODE)');
  assert.equal(rk(b, ['whoami', '--as', 'Bad Name', '--json']).errJson().reason, 'invalid_profile');
  assert.equal(rk(b, ['whoami'], { WAYSTONE_PROFILE: 'UPPER' }).code, 1);
});

test('a source identity comes only from --source: --as, WAYSTONE_PROFILE and MCP as refuse source: names', () => {
  const b = newRook();
  assert.equal(rk(b, ['whoami', '--as', 'source:ci', '--json']).errJson().reason, 'invalid_profile');
  assert.equal(rk(b, ['whoami', '--json'], { WAYSTONE_PROFILE: 'source:ci' }).errJson().reason, 'invalid_profile');
  assert.throws(() => resolveActor({}, { as: 'source:ci', surface: 'mcp', clientName: 'x' }), (e) => e.code === 'invalid_profile');
  assert.throws(() => resolveActor({}, { source: 'Bad Name' }), (e) => e.code === 'invalid_label');
  assert.throws(() => resolveActor({}, { source: 'ci', as: 'bob' }), (e) => e.code === 'usage');
});

test('the repo slug follows the override, the main worktree, the alias map and the basename', () => {
  const b = newRook();
  const repo = mkRepo(b, 'alpha-repo');
  const worktree = join(b.root, 'wt');
  const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: b.home, GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('worktree', 'add', '-q', worktree);
  const base = { PATH: process.env.PATH, HOME: b.home, WAYSTONE_HOME: b.rk };
  const rows = [
    ['WAYSTONE_REPO wins and is normalized', { ...base, WAYSTONE_REPO: 'My Repo!' }, { cwd: repo }, 'my-repo-'],
    ['a linked worktree gives the main worktree', base, { cwd: worktree }, 'alpha-repo'],
    ['outside a repo there is no slug', base, { cwd: b.root }, null],
    ['an explicit non-git path gives its basename', base, { path: join(b.root, 'Plain Dir') }, 'plain-dir'],
  ];
  for (const [name, env, args, want] of rows) assert.equal(repoSlug(env, args), want, name);
});

test('the repo slug maps through repos.json', () => {
  const b = newRook();
  const repo = mkRepo(b, 'plain');
  mkdirSync(b.rk, { recursive: true });
  writeFileSync(join(b.rk, 'repos.json'), JSON.stringify({ [repo]: 'team-web' }));
  assert.equal(repoSlug({ PATH: process.env.PATH, HOME: b.home, WAYSTONE_HOME: b.rk }, { cwd: repo }), 'team-web');
});

test('the git spawn for the slug gets only an allowlisted environment (C16)', () => {
  const b = newRook();
  const bin = join(b.root, 'gitbin');
  mkdirSync(bin);
  const dump = join(b.root, 'git-env.json');
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env));\nprocess.stdout.write('/stub/repo/.git\\n');\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const hostile = { PATH: `${bin}:${process.env.PATH}`, HOME: b.home, WAYSTONE_HOME: b.rk, SECRET_MARKER: 'leak', GIT_DIR: '/bad', GIT_CONFIG_COUNT: '1', WAYSTONE_PROFILE: 'someone' };
  assert.equal(repoSlug(hostile, { cwd: b.root }), 'repo');
  const seen = JSON.parse(readFileSync(dump, 'utf8'));
  // macOS adds __CF_USER_TEXT_ENCODING to every process it starts; it is not ours.
  assert.deepEqual(Object.keys(seen).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'PATH']);
});
