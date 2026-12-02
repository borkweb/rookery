// test_standalone.mjs — rookery stands alone: no tracked file names the toolkit it came from, its workflows or its paths,
// and no file compares rookery with the outside product that inspired it. The words are built from pieces so this file does
// not match itself. The exceptions: LICENSE, the repo's own URL (owner/rookery), and the one README line in ALLOWED.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = ['bo', 'rkweb'].join('');
const j = (...parts) => parts.join('');
const WORDS = [
  new RegExp(j('bo', 'rk'), 'i'),
  new RegExp(j('runs', '\\.mjs'), 'i'),
  new RegExp(j('\\bde', 'sk\\b'), 'i'),
  new RegExp(j('off', 'load'), 'i'),
  new RegExp(j('AGENT_', 'HANDOFFS'), 'i'),
  new RegExp(j('/d', 'o\\b'), 'i'),
  new RegExp(j('\\bd', 'o[- ]runs?\\b'), 'i'),
  new RegExp(j('`d', 'o`'), 'i'),
  new RegExp(j('run', '\\.json'), 'i'),
  new RegExp(j('\\barchi', 'tect\\b'), 'i'),
  new RegExp(j('ver', 'cel'), 'i'),
  // Capital B only, so rookery's own boards are not caught.
  new RegExp(j('Ver', 'cel Board')),
  new RegExp(j('Board', "'s")),
  new RegExp(j('Board', '-style')),
  new RegExp(j('Board', '-compatible')),
  new RegExp(j('Board', ' shape')),
];
// Exact lines that may stay: the README credits the product that inspired rookery, once.
const ALLOWED = new Set([`README.md:rookery was inspired by [${j('Ver', 'cel')} Board](https://${j('ver', 'cel')}.com/blog/introducing-${j('ver', 'cel')}-board).`]);

test('no tracked file names the toolkit rookery came from, its workflows or its paths', () => {
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', HOME: process.env.HOME ?? '/' } });
  assert.equal(r.status, 0, r.stderr);
  const files = r.stdout.split('\0').filter((f) => f && f !== 'LICENSE');
  assert.ok(files.length > 50, `${files.length} files listed`);
  const hits = [];
  for (const f of files) {
    let text;
    try { text = readFileSync(join(ROOT, f)); } catch { continue; } // listed but deleted in the working tree
    if (text.includes(0)) continue; // binary
    const lines = text.toString('utf8').split('\n');
    lines.forEach((line, i) => {
      if (ALLOWED.has(`${f}:${line.trim()}`)) return;
      const plain = line.replaceAll(new RegExp(`${OWNER}/rookery`, 'gi'), '');
      for (const w of WORDS) if (w.test(plain)) hits.push(`${f}:${i + 1}: ${w.source}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(hits, []);
});
