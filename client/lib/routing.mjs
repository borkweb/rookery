// routing.mjs — which server and board a write goes to (R-ROUTE-C1 to R-ROUTE-C7, R-ROUTE-C10's config side). The routing
// config is <WAYSTONE_HOME>/routing.json, personal state that a repo never sees. A missing file means no routing: nothing here
// runs git, and every write stays local. Nothing here prints or stores a URL or a token: errors name a server by its config
// name, a remote by its key.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { waystoneHome } from './store.mjs';
import { REMOTE_KEY_RE, remoteKey } from './remotekey.mjs';
import { BOARD_RE } from './util.mjs';

export const SERVER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const routingFile = (env) => join(waystoneHome(env), 'routing.json');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

// A loopback host for http:// (R-ROUTE-C3): localhost, 127.0.0.0/8 or ::1.
const loopback = (h) => h === 'localhost' || h === '[::1]' || /^127(\.\d{1,3}){3}$/.test(h);

function checkUrl(name, url) {
  if (typeof url !== 'string' || !url) return `the server ${name} has no URL`;
  let u;
  try { u = new URL(url); } catch { return `the URL of the server ${name} does not parse`; }
  if (!u.hostname) return `the URL of the server ${name} has no host`;
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && loopback(u.hostname)) return null;
  return `the URL of the server ${name} is not https:// (http:// is allowed for a loopback host only)`;
}

// Parse and check a routing config text (R-ROUTE-C3). Returns { valid: true, servers, projects, pins, byKey } or
// { valid: false, error }. The error names what is wrong, never a URL or a token.
export function parseRouting(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { return { valid: false, error: 'the routing config does not parse as JSON' }; }
  if (!isObject(raw)) return { valid: false, error: 'the routing config is not a JSON object' };
  const bad = (error) => ({ valid: false, error });
  const servers = new Map();
  const rawServers = raw.servers ?? {};
  if (!isObject(rawServers)) return bad('servers is not an object of name to server');
  // C-5: an entry that is not valid is named by its position, never by its value; a config value can hold a credential.
  for (const [n, [name, s]] of Object.entries(rawServers).entries()) {
    if (name === 'local') return bad('a server is named local, which names the local store');
    if (!SERVER_NAME_RE.test(name)) return bad(`the name of server ${n + 1} breaks ^[a-z0-9][a-z0-9._-]{0,63}$`);
    if (!isObject(s)) return bad(`the server ${name} is not an object`);
    const e = checkUrl(name, s.url);
    if (e) return bad(e);
    servers.set(name, { name, url: s.url, token: s.token });
  }
  const projects = [];
  const byKey = new Map();
  const rawProjects = raw.projects ?? [];
  if (!Array.isArray(rawProjects)) return bad('projects is not a list');
  for (const [i, p] of rawProjects.entries()) {
    if (!isObject(p)) return bad(`project ${i + 1} is not an object`);
    if (typeof p.server !== 'string' || !servers.has(p.server)) return bad(`project ${i + 1} names a server that is not listed`);
    if (p.board !== undefined && p.board !== null && (typeof p.board !== 'string' || !BOARD_RE.test(p.board))) return bad(`project ${i + 1} has a board that breaks ^[a-z0-9][a-z0-9._-]{0,63}$`);
    if (!Array.isArray(p.remotes)) return bad(`project ${i + 1} has no remotes list`);
    const project = { index: i, server: p.server, board: p.board ?? null, remotes: [] };
    for (const [j, k] of p.remotes.entries()) {
      if (typeof k !== 'string' || !REMOTE_KEY_RE.test(k)) return bad(`project ${i + 1}, remote ${j + 1} is not a remote key`);
      const other = byKey.get(k);
      // R-ROUTE-C3: one remote key in two project entries could send one project to two servers. A valid key has no
      // user name or password in its host; one with an @ in its path is still named by position only.
      if (other && other !== project) return bad(`project ${i + 1}, remote ${j + 1} repeats ${k.includes('@') ? 'a remote key' : `the remote key ${k}`} of project ${other.index + 1}, so it is listed under two projects`);
      byKey.set(k, project);
      project.remotes.push(k);
    }
    projects.push(project);
  }
  const pins = [];
  const rawPins = raw.pins ?? [];
  if (!Array.isArray(rawPins)) return bad('pins is not a list');
  for (const [i, p] of rawPins.entries()) {
    if (!isObject(p)) return bad(`pin ${i + 1} is not an object`);
    if (typeof p.path !== 'string' || !isAbsolute(p.path) || p.path.startsWith('~')) return bad(`pin ${i + 1} has a path that is not absolute`);
    if (typeof p.remote !== 'string' || !REMOTE_KEY_RE.test(p.remote)) return bad(`the remote of pin ${i + 1} is not a remote key`);
    pins.push({ path: p.path, remote: p.remote });
  }
  return { valid: true, servers, projects, pins, byKey };
}

// null when there is no routing.json; else the parse result.
export function loadRouting(env) {
  let text;
  try { text = readFileSync(routingFile(env), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { valid: false, error: `the routing config cannot be read (${e.code ?? 'error'})` };
  }
  return parseRouting(text);
}

// ---- git -------------------------------------------------------------------------------------------------

// The git child's environment: an allowlist, so GIT_DIR, GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and every other GIT_*
// variable from the caller is dropped (R-ROUTE-C5). Global config stays readable, for insteadOf (R-ROUTE-C2).
const GIT_ENV = ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'];
export function gitEnv(env) {
  const out = {};
  for (const k of GIT_ENV) if (typeof env[k] === 'string') out[k] = env[k];
  out.PATH ??= '/usr/bin:/bin';
  return out;
}

// Runs git in cwd. stderr is never read: it can hold the URL. Returns { status, out }.
function git(env, cwd, args) {
  const r = spawnSync('git', args, { cwd, env: gitEnv(env), encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 20 });
  if (r.error) return { status: -1, out: '' };
  return { status: r.status, out: r.stdout ?? '' };
}

const real = (p) => { try { return realpathSync(p); } catch { return null; } };

// The real path of the checkout's top-level directory, or null outside git (R-ROUTE-C4).
export function checkoutTop(env, cwd) {
  const r = git(env, cwd, ['rev-parse', '--show-toplevel']);
  const top = r.status === 0 ? r.out.split('\n')[0] : '';
  return top ? real(top) : null;
}

// The remote key of the checkout at `top` (R-ROUTE-C2): the first local remote.origin.url, after insteadOf. A global or
// system remote.origin.url is never read; no other remote is read.
export function originKey(env, top) {
  const r = git(env, top, ['config', '--local', '--get-all', 'remote.origin.url']);
  if (r.status !== 0) return null;
  const value = r.out.split('\n')[0];
  if (!value) return null;
  if (!value.includes(':')) {
    // R-ROUTE-C1 step 5: a path has no key. A value that names a remote would make ls-remote read that remote (N11).
    if (!value.includes('/')) return null;
    const names = git(env, top, ['remote']);
    if (names.status === 0 && names.out.split('\n').includes(value)) return null;
  }
  const u = git(env, top, ['ls-remote', '--get-url', '--', value]);
  if (u.status !== 0) return null;
  return remoteKey(u.out.split('\n')[0]);
}

// The checkout setting waystone.board (R-ROUTE-C6): the worktree config, else the repository config. Exit 1 or 128 (no
// worktreeConfig extension) at the worktree scope means "not set here". Never --global or --system.
export function boardSetting(env, top) {
  const w = git(env, top, ['config', '--worktree', '--get', 'waystone.board']);
  if (w.status === 0) return w.out.replace(/\n$/, '');
  const l = git(env, top, ['config', '--local', '--get', 'waystone.board']);
  return l.status === 0 ? l.out.replace(/\n$/, '') : null;
}

// The key of the checkout at cwd: a pin on its real top-level path first (R-ROUTE-C4), else origin. { top, key, pinned }.
export function checkoutKey(env, cwd, config) {
  // No checkout at all (an MCP call without `repo`, B4): no git runs and nothing routes by checkout.
  if (cwd === null || cwd === undefined) return { top: null, key: null, pinned: false };
  const top = checkoutTop(env, cwd);
  if (!top) return { top: null, key: null, pinned: false };
  for (const p of config.pins) if (real(p.path) === top) return { top, key: p.remote, pinned: true };
  return { top, key: originKey(env, top), pinned: false };
}

// A board value from a label or a setting: a board name only, never a server (R-ROUTE-C6).
const goodBoard = (v) => typeof v === 'string' && BOARD_RE.test(v);

// Where a create from the checkout at cwd goes (R-ROUTE-C5, R-ROUTE-C6). label: the write's `board` label, or undefined.
// Returns { top, key, server, board, reason, detail }. server is null when the write stays local. reason is one of the
// frozen routing.reason codes (no_key, no_project, no_board, bad_board:label, bad_board:checkout, bad_board:project), or
// null when the checkout routes. Only the no_board and bad_board codes are failed checks (fail closed); no_key and
// no_project are a checkout that is simply not routed.
export function routeCheckout(env, cwd, config, { label } = {}) {
  const { top, key } = checkoutKey(env, cwd, config);
  const out = { top, key, server: null, board: null, reason: null, detail: null, failed: false };
  if (!key) return { ...out, reason: 'no_key', detail: 'this checkout has no remote key' };
  const project = config.byKey.get(key);
  if (!project) return { ...out, reason: 'no_project', detail: `no project lists ${key}` };
  const check = (reason, detail) => ({ ...out, reason, detail, failed: true });
  let board;
  if (label !== undefined) {
    if (!goodBoard(label)) return check('bad_board:label', 'the board label is not a board name');
    board = label;
  } else {
    const setting = boardSetting(env, top);
    if (setting !== null) {
      if (!goodBoard(setting)) return check('bad_board:checkout', 'the git setting waystone.board is not a board name');
      board = setting;
    } else if (project.board !== null) {
      // R-ROUTE-C3 already makes a config with a bad project board invalid; this stays as a guard.
      if (!goodBoard(project.board)) return check('bad_board:project', 'the project board is not a board name');
      board = project.board;
    }
  }
  if (!board) return check('no_board', `no board is set for ${key}: set waystone.board in the checkout, or a board in the project`);
  return { ...out, server: project.server, board };
}

// ---- tokens --------------------------------------------------------------------------------------------------

// The config's token reference: keychain:<service>, env:<VARIABLE> or file:<absolute path>. Returns { token, source } or
// { error: true, source }. Every failure is a token problem, never an invalid config (brief "Token sources").
export function readToken(env, ref) {
  const m = typeof ref === 'string' ? /^(keychain|env|file):([\s\S]+)$/.exec(ref) : null;
  if (!m) return { error: true, source: 'unknown' };
  const [, source, rest] = m;
  let token = null;
  try {
    if (source === 'env') token = env[rest] ?? null;
    else if (source === 'file') {
      if (!isAbsolute(rest)) return { error: true, source };
      const st = statSync(rest);
      if (!st.isFile() || (st.mode & 0o077) !== 0) return { error: true, source };
      token = readFileSync(rest, 'utf8');
    } else {
      if (process.platform !== 'darwin') return { error: true, source };
      const r = spawnSync('security', ['find-generic-password', '-s', rest, '-w'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', ...(env.HOME ? { HOME: env.HOME } : {}) } });
      token = !r.error && r.status === 0 ? r.stdout : null;
    }
  } catch { return { error: true, source }; }
  token = typeof token === 'string' ? token.replace(/[\r\n]+$/, '') : '';
  // A token goes in a header: no control character, no space.
  if (!token || /[\u0000- \u007f-ÿ]/.test(token) || /[^\x21-\x7e]/.test(token)) return { error: true, source };
  return { token, source };
}
