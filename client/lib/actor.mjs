// actor.mjs — who is writing (CLI and MCP resolution orders) and which repo a command is about.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fail } from './errors.mjs';
import { waystoneHome } from './store.mjs';
import { checkProfile, jparse, segment } from './util.mjs';

const sanitize = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9:._-]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 56);
// A session id follows a letter-first prefix, so its own leading digits stay.
const session = (s) => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 8) || 'session';

// CLI order (R3): --source, --as, WAYSTONE_PROFILE, the two session ids, an agent marker, and `user` only with no marker.
// surface 'mcp' ends in mcp:<clientInfo.name> and never in `user` unless `as` says so. Returns { actor, step, explicit }.
// source:<name> is the identity of an outside tool that mirrors its items as source cards. It comes only from --source (or
// MCP `source`), never from --as or a profile, so a plain write cannot pass for a source. Every local process runs as one
// user, so this is not access control: it stops an agent from changing a source card by accident or in passing, and it
// makes impersonation explicit (the writer must say --source, and the event log names source:<name>).
export const SOURCE_RE = /^[a-z][a-z0-9._-]{0,47}$/;
export const sourceActor = (name) => {
  if (typeof name !== 'string' || !SOURCE_RE.test(name)) fail('invalid_label', `invalid source name ${JSON.stringify(String(name).slice(0, 60))}`, 'a source name matches ^[a-z][a-z0-9._-]{0,47}$');
  return `source:${name}`;
};
const profile = (p) => {
  const name = checkProfile(p);
  if (name.startsWith('source:')) fail('invalid_profile', `${name} is the identity of a source`, 'a source writes with --source <name>; pick another profile name');
  return name;
};

export function resolveActor(env, { as, source, surface = 'cli', clientName } = {}) {
  if (source !== undefined && source !== null && source !== '') {
    if (as !== undefined && as !== null && as !== '') fail('usage', 'give --source or --as, not both', 'a source card is written as source:<name>');
    return { actor: sourceActor(source), step: '--source', explicit: true };
  }
  if (as !== undefined && as !== null && as !== '') return { actor: profile(as), step: '--as', explicit: true };
  if (env.WAYSTONE_PROFILE) return { actor: profile(env.WAYSTONE_PROFILE), step: 'WAYSTONE_PROFILE', explicit: false };
  if (env.CLAUDE_CODE_SESSION_ID) return { actor: `claude:${session(env.CLAUDE_CODE_SESSION_ID)}`, step: 'CLAUDE_CODE_SESSION_ID', explicit: false };
  if (env.CODEX_SESSION_ID) return { actor: `codex:${session(env.CODEX_SESSION_ID)}`, step: 'CODEX_SESSION_ID', explicit: false };
  if (surface === 'mcp') {
    const name = sanitize(clientName);
    return { actor: `mcp:${name || 'client'}`, step: 'MCP clientInfo.name', explicit: false };
  }
  if (env.CLAUDECODE) return { actor: 'agent:claude', step: 'CLAUDECODE', explicit: false };
  if (Object.keys(env).some((k) => k.startsWith('CODEX_'))) return { actor: 'agent:codex', step: 'CODEX_*', explicit: false };
  return { actor: 'user', step: 'no agent marker', explicit: false };
}

// Read-only mode: with WAYSTONE_READONLY set (any value but empty or 0) nothing writes; reads work. One check, called by the
// CLI for each write verb and by the MCP server for each write tool. For an agent in a sandbox that must only read.
export const readOnly = (env) => env.WAYSTONE_READONLY !== undefined && env.WAYSTONE_READONLY !== '' && env.WAYSTONE_READONLY !== '0';
export function guardReadOnly(env, what) {
  if (readOnly(env)) fail('read_only', `${what} refused: WAYSTONE_READONLY is set, so this process only reads`, 'unset WAYSTONE_READONLY to write');
}

// ---- repo slug ----------------------------------------------------------------------------------------

const normalize = (s) => segment(s);

function readMap(env) {
  const m = jparse((() => { try { return readFileSync(join(waystoneHome(env), 'repos.json'), 'utf8'); } catch { return ''; } })(), null);
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}

// Steps 4 and 5: the alias map, else the basename.
function slugOfPath(env, abs) {
  const mapped = readMap(env)[abs];
  return normalize(typeof mapped === 'string' && mapped ? mapped : basename(abs));
}

// The main worktree of a path: the parent of git's common dir. The child environment is an explicit allowlist.
function mainWorktree(env, path) {
  const r = spawnSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  if (r.error || r.status !== 0) return null;
  const common = r.stdout.trim();
  return common && isAbsolute(common) ? dirname(common) : null;
}

// Returns the slug, or null when no step finds one. `path` is an explicit --repo path; `cwd` the default.
export function repoSlug(env, { path, cwd = process.cwd() } = {}) {
  if (env.WAYSTONE_REPO) {
    return isAbsolute(env.WAYSTONE_REPO) ? slugOfPath(env, resolve(env.WAYSTONE_REPO)) : normalize(env.WAYSTONE_REPO);
  }
  const base = resolve(path || cwd);
  const main = mainWorktree(env, base);
  if (main) return slugOfPath(env, main);
  return path ? slugOfPath(env, base) : null;
}

export const needRepo = (slug) => slug || fail('no_repo', 'no repo slug could be found', 'pass a channel or --repo <path>');
