// test_package.mjs — structural checks: the plugin layout for Claude Code and Codex, the bins, imports, and the docs kept in
// step with the code (every error code, every environment variable, every relative link) (C15a-C15d, C19g).
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const json = (p) => JSON.parse(read(p));
const sources = () => [...readdirSync(join(HERE, 'lib')).map((f) => join('lib', f)), 'waystone.mjs', 'mcp.mjs'].filter((f) => f.endsWith('.mjs'));
const code = () => sources().map((f) => readFileSync(join(HERE, f), 'utf8')).join('\n');
const DOCS = ['README.md', 'CONTRIBUTING.md', 'AGENTS.md', '.agents/skills/waystone/SKILL.md', ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

test('one Claude manifest serves Claude Code and Codex, with the skill in .agents/skills and both marketplaces', () => {
  const pkg = json('package.json');
  const plugin = json('.claude-plugin/plugin.json');
  assert.deepEqual([plugin.name, plugin.version, plugin.skills], ['waystone', pkg.version, ['./.agents/skills/waystone']]);
  assert.ok(!('mcpServers' in plugin), 'the server is registered once, in .mcp.json; Codex prefers a manifest entry over .mcp.json');
  assert.ok(existsSync(join(ROOT, '.agents/skills/waystone/SKILL.md')));
  for (const p of ['.codex-plugin', '.mcp.codex.json', 'gemini-extension.json']) assert.ok(!existsSync(join(ROOT, p)), `${p} is not shipped`);
  const claudeMarket = json('.claude-plugin/marketplace.json');
  assert.deepEqual([claudeMarket.name, claudeMarket.plugins.map((p) => [p.name, p.source])], ['waystone', [['waystone', './']]]);
  const codexMarket = json('.agents/plugins/marketplace.json');
  assert.deepEqual([codexMarket.name, codexMarket.plugins.map((p) => [p.name, p.source])], ['waystone', [['waystone', { source: 'local', path: './' }]]]);
  const server = json('.mcp.json').mcpServers.waystone;
  assert.deepEqual([server.command, server.args[0], server.cwd], ['node', '-e', '.']);
  assert.match(server.args[1], /\$\{CLAUDE_PLUGIN_ROOT\}/);
  assert.deepEqual([...server.env_vars].sort(), ['CODEX_SESSION_ID', 'HOME', 'PATH', 'WAYSTONE_BOARD', 'WAYSTONE_HOME', 'WAYSTONE_PROFILE', 'WAYSTONE_READONLY', 'WAYSTONE_REPO']);
});

// Start the .mcp.json entry as each client does and complete a handshake: Claude Code substitutes ${CLAUDE_PLUGIN_ROOT} and
// runs from the session's directory; Codex leaves the string as is and runs from the plugin root (cwd ".").
async function handshake(args, cwd) {
  const home = mkdtempSync(join(tmpdir(), 'rook-mcp-'));
  const p = spawn(process.execPath, args, { cwd, env: { PATH: process.env.PATH, HOME: home, WAYSTONE_HOME: join(home, 'rk') } });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  const closed = new Promise((r) => p.on('close', r));
  p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'probe' } } })}\n`);
  p.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  await closed;
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('the .mcp.json launcher starts the server the way Claude Code runs it and the way Codex runs it', async () => {
  const [, script] = json('.mcp.json').mcpServers.waystone.args;
  const elsewhere = mkdtempSync(join(tmpdir(), 'rook-session-'));
  const claude = await handshake(['-e', script.replaceAll('${CLAUDE_PLUGIN_ROOT}', resolve(ROOT))], elsewhere);
  const codex = await handshake(['-e', script], resolve(ROOT));
  for (const [name, replies] of [['claude', claude], ['codex', codex]]) {
    assert.equal(replies[0].result.serverInfo.name, 'waystone', name);
    assert.equal(replies[1].result.tools.length, 8, name);
  }
});

test('the bins exist, start with a node shebang, are executable, and engines matches the version check in store.mjs', () => {
  const pkg = json('package.json');
  assert.deepEqual(pkg.bin, { waystone: 'client/waystone.mjs', 'waystone-mcp': 'client/mcp.mjs' });
  for (const bin of Object.values(pkg.bin)) {
    assert.ok(read(bin).startsWith('#!/usr/bin/env node\n'), bin);
    assert.ok(statSync(join(ROOT, bin)).mode & 0o111, `${bin} is executable`);
  }
  const [, maj, min] = /maj < (\d+) \|\| \(maj === \d+ && min < (\d+)\)/.exec(read('client/lib/store.mjs'));
  assert.equal(pkg.engines.node, `>=${maj}.${min}`);
  assert.deepEqual([pkg.private, pkg.type, pkg.dependencies, pkg.devDependencies], [true, 'module', undefined, undefined]);
});

test('waystone imports only node builtins and files inside client/, loads node:sqlite in store.mjs alone and never strips the warning listeners', () => {
  for (const f of sources()) {
    const src = readFileSync(join(HERE, f), 'utf8');
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
      assert.ok(m[1].startsWith('node:') || /^\.{1,2}\/[\w./-]+$/.test(m[1]), `${f} imports ${m[1]}`);
      if (!m[1].startsWith('node:')) assert.ok(resolve(HERE, dirname(f), m[1]).startsWith(HERE), `${f} imports ${m[1]} from outside client/`);
    }
    assert.ok(!/removeAllListeners\(\s*['"]warning['"]/.test(src), `${f} must not remove the warning listeners`);
    if (!f.endsWith('store.mjs')) assert.ok(!/node:sqlite/.test(src.replace(/^\s*\/\/.*$/gm, '')), `${f} must not load node:sqlite`);
  }
});

const emittedCodes = () => {
  const emitted = new Set();
  for (const f of sources()) {
    const src = readFileSync(join(HERE, f), 'utf8');
    for (const m of src.matchAll(/\bfail\(\s*'([a-z_]+)'/g)) emitted.add(m[1]);
    for (const m of src.matchAll(/\badd\(\s*'((?:invalid|insecure)_[a-z_]+)'/g)) emitted.add(m[1]);
    for (const m of src.matchAll(/\busage\(/g)) emitted.add('usage');
    // Every other emit site: a typed error built by hand (the MCP crash fallback) and the CLI's own stderr line.
    for (const m of src.matchAll(/new WaystoneError\(\s*'([a-z_]+)'/g)) emitted.add(m[1]);
    for (const m of src.matchAll(/`waystone: ([a-z_]+): \$\{/g)) emitted.add(m[1]);
  }
  return emitted;
};

test('docs/errors.md lists every error code the source emits and none it never emits; data-model.md keeps no second table', () => {
  const emitted = emittedCodes();
  const documented = new Set(read('docs/errors.md').split('\n').filter((l) => l.startsWith('| `')).flatMap((l) => [...l.split('|')[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1])));
  assert.deepEqual([...emitted].filter((c) => !documented.has(c)).sort(), [], 'emitted but not in docs/errors.md');
  assert.deepEqual([...documented].filter((c) => !emitted.has(c)).sort(), [], 'in docs/errors.md but never emitted');
  assert.ok(emitted.has('task_state') && emitted.has('source_card') && emitted.has('read_only') && emitted.has('internal'));
  assert.ok(!/^## Errors/m.test(read('docs/data-model.md')), 'one errors table, in docs/errors.md');
  assert.ok(!existsSync(join(ROOT, 'docs/board-mapping.md')), 'data-model.md replaced the old mapping');
});

// Backticked snake_case words in the docs that are neither error codes nor MCP tools. Add a word here only when it is a real
// identifier in the code; anything else in backticks that looks like an error code must be one.
const IDENTIFIERS = new Set(['user_version', 'local_claims', 'busy_timeout', 'agent_blocked', 'env_vars', 'block_kind', 'idem_key', 'failure_card', 'journal_mode', 'claim_until', 'require_verified']);

test('every error code a doc names exists, and every backticked snake_case word is a code, a tool or a known identifier', () => {
  const emitted = emittedCodes();
  const unknown = [];
  for (const f of DOCS) {
    for (const m of read(f).matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
      const w = m[1];
      if (!emitted.has(w) && !w.startsWith('waystone_') && !IDENTIFIERS.has(w)) unknown.push(`${f}: ${w}`);
    }
  }
  assert.deepEqual([...new Set(unknown)], []);
});

test('docs/configuration.md lists every variable the code reads, and no doc names a WAYSTONE_ variable the code does not have', () => {
  const src = code();
  const read_ = new Set([...src.matchAll(/env(?:\.|\[')([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]));
  const known = new Set([...read_, ...[...src.matchAll(/\b(WAYSTONE_[A-Z0-9_]+)\b/g)].map((m) => m[1]), ...[...src.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1])]);
  const table = new Set(read('docs/configuration.md').split('\n').filter((l) => /^\| `[A-Z][A-Z0-9_*]+` \|/.test(l)).map((l) => /^\| `([A-Z][A-Z0-9_*]+)`/.exec(l)[1]));
  assert.deepEqual([...read_].filter((v) => !table.has(v)).sort(), [], 'read by the code but missing from docs/configuration.md');
  assert.deepEqual([...table].filter((v) => !known.has(v) && v !== 'CODEX_*').sort(), [], 'in docs/configuration.md but not in the code');
  const named = new Set(DOCS.flatMap((f) => [...read(f).matchAll(/\b(WAYSTONE_[A-Z0-9_]+)\b/g)].map((m) => m[1])));
  assert.deepEqual([...named].filter((v) => !known.has(v)).sort(), [], 'a doc names a WAYSTONE_ variable the code does not have');
});

test('every relative link in the docs resolves to a file in the repo', () => {
  const broken = [];
  for (const f of DOCS) {
    for (const m of read(f).matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      const target = m[1];
      if (/^[a-z]+:/i.test(target)) continue;
      if (!existsSync(resolve(ROOT, dirname(f), target))) broken.push(`${f}: ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test('SKILL.md stays small and triggers on the phrases people say', () => {
  const skill = read('.agents/skills/waystone/SKILL.md');
  assert.ok(statSync(join(ROOT, '.agents/skills/waystone/SKILL.md')).size < 4096);
  assert.match(skill, /^name: waystone$/m);
  const desc = /^description:\s*"(.*)"$/m.exec(skill)[1];
  for (const phrase of ['write a handoff card', 'what is waiting on me', 'inbox', 'claim a task', 'catch me up on this repo', 'what was I doing here', 'waystone']) assert.ok(desc.includes(phrase), phrase);
});
