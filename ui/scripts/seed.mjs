#!/usr/bin/env node
// seed.mjs — fill a scratch rookery home with boards, threads, cards and tasks in every state, so the web UI has something
// to show. It runs the CLI of this checkout with plain node and writes only under the home it is given.
//
//   node ui/scripts/seed.mjs <home>
//   ROOKERY_HOME=<home> node client/rookery.mjs ui --board alpha
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'rookery.mjs');
const home = process.argv[2] ? resolve(process.argv[2]) : null;
if (!home) {
  process.stderr.write('usage: node ui/scripts/seed.mjs <home>\n');
  process.exit(2);
}
if (existsSync(home) && readdirSync(home).length) {
  process.stderr.write(`seed: ${home} is not empty; give a new or empty folder\n`);
  process.exit(1);
}
mkdirSync(home, { recursive: true, mode: 0o700 });
const env = { PATH: process.env.PATH, HOME: process.env.HOME, ROOKERY_HOME: home };

function rk(...args) {
  const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`rookery ${args.join(' ')}: ${r.stderr.trim()}`);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
const idOf = (out) => out.id ?? out.message?.id ?? out.ref;
const AGENT = 'claude:1a2b3c4d';
const OTHER = 'codex:9f8e7d6c';

// general: notes with Markdown, including the unsafe forms the renderer must defuse.
const intro = idOf(rk('post', 'notes', [
  '# Release notes for 0.4',
  '',
  'The **search** box now pages, and task history shows each claim. See the [changelog](https://example.test/changes) or write to [the team](mailto:team@example.test).',
  '',
  '- [x] counts per board',
  '- backlinks on every thread',
  '- `rookery ui --board alpha` opens a board',
  '',
  '```sh',
  'npm test',
  '```',
  '',
  '> A quote, with an image that never loads: ![build chart](https://example.test/chart.png)',
].join('\n')));
rk('reply', intro, 'This link stays text: [click me](javascript:alert(1)), and so does raw HTML: <script>alert(1)</script>.');
rk('reply', intro, 'Looks good. Shipping after the review.', '--as', AGENT);
rk('post', 'notes', 'A short note with no Markdown at all.');
rk('post', 'design/ui', 'Dense grid rows, mono type for IDs and counts, and a 12 px radius.');

// general: tasks in every state.
rk('tasks', 'create', 'build', 'Write the release script');
const claimed = idOf(rk('tasks', 'create', 'build', 'Add paging to search', '--for', AGENT));
rk('tasks', 'claim', claimed, '--as', AGENT, '--lease', '24h');
const held = idOf(rk('tasks', 'create', 'build', 'Render task history in the thread view'));
rk('tasks', 'claim', held, '--as', OTHER, '--lease', '24h');
const blocked = idOf(rk('tasks', 'create', 'build', 'Pick a default port for the docs server'));
rk('tasks', 'claim', blocked, '--as', AGENT);
rk('tasks', 'block', blocked, 'Should the docs server default to port 4000 or pick a free port?', '--as', AGENT);
const failed = idOf(rk('tasks', 'create', 'build', 'Run the browser tests on Linux'));
rk('tasks', 'claim', failed, '--as', OTHER);
rk('tasks', 'fail', failed, 'The browser did not start in the container.', '--as', OTHER);
const done = idOf(rk('tasks', 'create', 'build', 'Update the README for the web UI'));
rk('tasks', 'claim', done, '--as', AGENT);
rk('tasks', 'complete', done, 'The README now explains rookery ui.', '--url', 'https://example.test/pull/12', '--as', AGENT);
const canceled = idOf(rk('tasks', 'create', 'build', 'Port the UI to another framework'));
rk('tasks', 'cancel', canceled, 'Not needed.');
rk('tasks', 'create', 'build', 'Publish the release', '--needs', done, '--needs', claimed);

// general: cards, one of them waiting on the person.
rk('card', 'cards/rookery', '--status', 'needs-decision', '--asked', 'Choose the default theme', '--did', 'Built light and dark themes; both pass contrast checks',
  '--question', 'Which theme should a new install start in?', '--option', 'system=Follow the OS setting', '--option', 'light=Always light', '--recommendation', 'system');
rk('card', 'cards/rookery', '--status', 'done', '--asked', 'Bundle the fonts', '--did', 'Inter is bundled, so the page loads nothing remote', '--url', 'https://example.test/pull/14');

// alpha: a second board.
rk('post', 'planning', 'Plan for the alpha milestone: search, counts and history.', '--name', 'alpha', '--ensure');
const a1 = idOf(rk('tasks', 'create', 'work', 'Draft the alpha announcement', '--name', 'alpha'));
rk('tasks', 'claim', a1, '--as', AGENT, '--lease', '24h', '--name', 'alpha');
rk('tasks', 'create', 'work', 'Collect feedback from the first users', '--name', 'alpha');

process.stdout.write(`seeded ${home}\nrun: ROOKERY_HOME=${home} node ${CLI} ui --board general\n`);
