// config.mjs — the server's configuration file: its name, store, listen address, test mode, the control token's hash,
// the contract range, the proof policy, limits, and the persons, token hashes, boards and grants of a production start.
// The file holds token hashes only, never a raw token. admin.mjs writes it.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { checkRange } from './version.mjs';

export const PERSON_RE = /^[a-z][a-z0-9._-]{0,63}$/;
export const BOARD_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SERVER_RE = BOARD_RE;
export const PERMS = ['read', 'write', 'claim', 'resolve', 'manage'];
export const MIN_CONTROL_TOKEN_CHARS = 32;
export const HASH_RE = /^[0-9a-f]{64}$/;

export const DEFAULT_LIMITS = Object.freeze({
  maxTextChars: 10000,
  maxAttachments: 10,
  maxFileBytes: 26214400,
  maxInlineFileBytes: 1048576,
  maxLabelValueBytes: 256,
  defaultLeaseMs: 1800000,
  minLeaseMs: 1000,
  maxLeaseMs: 86400000,
  maxCheckoutLeaseMs: 259200000,
  maxWaitMs: 20000,
  maxBatchOps: 100,
  maxPageSize: 500,
  idempotencyRetentionMs: 604800000,
  eventRetentionMs: 2592000000,
  mcpSessionIdleMs: 86400000,
});

// The limits a configuration or a reset may set, with their bounds from meta.schema.json.
export const LIMIT_BOUNDS = Object.freeze({
  maxInlineFileBytes: [0, 26214400],
  maxCheckoutLeaseMs: [86400000, 2592000000],
  maxWaitMs: [0, 60000],
  maxBatchOps: [1, 1000],
  maxPageSize: [100, Number.MAX_SAFE_INTEGER],
  idempotencyRetentionMs: [604800000, Number.MAX_SAFE_INTEGER],
  eventRetentionMs: [604800000, Number.MAX_SAFE_INTEGER],
  mcpSessionIdleMs: [86400000, Number.MAX_SAFE_INTEGER],
});

export const hashToken = (token) => createHash('sha256').update(token, 'utf8').digest('hex');

export function sameHash(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Returns an error string, or null when the limit overrides are valid.
export function checkLimits(limits) {
  for (const [k, v] of Object.entries(limits)) {
    const b = LIMIT_BOUNDS[k];
    if (!b) return `limit ${k} cannot be set`;
    if (!Number.isInteger(v) || v < b[0] || v > b[1]) return `limit ${k} must be an integer from ${b[0]}${b[1] === Number.MAX_SAFE_INTEGER ? ' up' : ` to ${b[1]}`}`;
  }
  return null;
}

// The origins that meta.schema.json reserves for later versions. A config may not set them (B1R-15).
export const RESERVED_ORIGINS = ['ci', 'runner'];

// Returns an error string, or null when the proof policy is valid (meta.schema.json#/$defs/proofPolicy).
export function checkProofPolicy(p) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.origins)) return 'proofPolicy.origins must be a list';
  const ok = ['server', 'client', 'ci', 'runner'];
  if (!p.origins.every((o) => ok.includes(o))) return `proofPolicy.origins takes only ${ok.join(', ')}`;
  if (new Set(p.origins).size !== p.origins.length) return 'proofPolicy.origins has a duplicate';
  if (!p.origins.includes('server')) return 'proofPolicy.origins must include server';
  return null;
}

// Returns an error string, or null when the grants map is valid: a person or '*' to a list of permissions.
export function checkGrants(grants) {
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) return 'grants must be an object';
  for (const [who, perms] of Object.entries(grants)) {
    if (who !== '*' && !PERSON_RE.test(who)) return `grant holder ${JSON.stringify(who)} is not a person or *`;
    if (!Array.isArray(perms) || !perms.every((p) => PERMS.includes(p))) return `the grants of ${who} must be a list of ${PERMS.join(', ')}`;
  }
  return null;
}

export function checkBoardSpec(b) {
  if (!b || typeof b !== 'object') return 'a board must be an object';
  if (typeof b.name !== 'string' || !BOARD_RE.test(b.name)) return `board name ${JSON.stringify(b.name)} breaks ^[a-z0-9][a-z0-9._-]{0,63}$`;
  if (typeof b.team !== 'string') return `board ${b.name} needs a team`;
  if (b.title !== undefined && typeof b.title !== 'string') return `board ${b.name}: title must be a string`;
  if (b.description !== undefined && typeof b.description !== 'string') return `board ${b.name}: description must be a string`;
  return checkGrants(b.grants);
}

export class ConfigError extends Error {}

// Reads and checks the file. Paths in it are relative to the file's folder.
export function loadConfig(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new ConfigError(`cannot read the config ${file}: ${e.message}`);
  }
  return checkConfig(raw, dirname(resolve(file)));
}

export function checkConfig(raw, baseDir = process.cwd()) {
  const bad = (m) => { throw new ConfigError(m); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('the config must be a JSON object');
  const serverName = raw.serverName ?? 'waystone';
  if (typeof serverName !== 'string' || !SERVER_RE.test(serverName)) bad('serverName breaks ^[a-z0-9][a-z0-9._-]{0,63}$');
  if (raw.store !== undefined && typeof raw.store !== 'string') bad('store must be a path');
  const store = raw.store === undefined ? null : isAbsolute(raw.store) ? raw.store : resolve(baseDir, raw.store);
  const host = raw.host ?? '127.0.0.1';
  const port = raw.port ?? 0;
  if (typeof host !== 'string') bad('host must be a string');
  if (!Number.isInteger(port) || port < 0 || port > 65535) bad('port must be an integer from 0 to 65535');
  const basePath = raw.basePath ?? '';
  if (typeof basePath !== 'string' || (basePath && !/^(\/[A-Za-z0-9._~-]+)+$/.test(basePath))) bad('basePath must be empty or like /api/waystone/v0');
  const testMode = raw.testMode ?? false;
  if (typeof testMode !== 'boolean') bad('testMode must be true or false');
  let controlToken = null;
  if (raw.controlToken !== undefined) {
    const c = raw.controlToken;
    if (!c || typeof c.sha256 !== 'string' || !HASH_RE.test(c.sha256) || !Number.isInteger(c.chars)) bad('controlToken must be {sha256, chars}; set it with admin.mjs set-control-token');
    controlToken = { sha256: c.sha256, chars: c.chars };
  }
  const range = checkRange(raw.contract);
  if (typeof range === 'string') bad(`contract: ${range}`);
  const proofPolicy = raw.proofPolicy ?? { origins: ['server'] };
  const pp = checkProofPolicy(proofPolicy) ?? (proofPolicy.origins.some((o) => RESERVED_ORIGINS.includes(o)) ? `proofPolicy.origins: ${RESERVED_ORIGINS.join(' and ')} are reserved for later contract versions; use server and client` : null);
  if (pp) bad(pp);
  const limits = raw.limits ?? {};
  if (typeof limits !== 'object' || Array.isArray(limits)) bad('limits must be an object');
  const lim = checkLimits(limits);
  if (lim) bad(lim);
  if (limits.mcpSessionIdleMs !== undefined && limits.mcpSessionIdleMs < DEFAULT_LIMITS.maxLeaseMs) bad('limit mcpSessionIdleMs must be at least maxLeaseMs');
  const persons = raw.persons ?? [];
  if (!Array.isArray(persons)) bad('persons must be a list');
  const seen = new Set();
  for (const p of persons) {
    if (!p || typeof p.person !== 'string' || !PERSON_RE.test(p.person)) bad(`person ${JSON.stringify(p?.person)} breaks ^[a-z][a-z0-9._-]{0,63}$`);
    if (seen.has(p.person)) bad(`person ${p.person} is listed twice`);
    seen.add(p.person);
    if (p.displayName !== undefined && typeof p.displayName !== 'string') bad(`person ${p.person}: displayName must be a string`);
    const hashes = p.tokenHashes ?? [];
    if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === 'string' && HASH_RE.test(h))) bad(`person ${p.person}: tokenHashes must be SHA-256 hex strings`);
  }
  const boards = raw.boards ?? [];
  if (!Array.isArray(boards)) bad('boards must be a list');
  const names = new Set();
  for (const b of boards) {
    const e = checkBoardSpec(b);
    if (e) bad(e);
    if (names.has(b.name)) bad(`board ${b.name} is listed twice`);
    names.add(b.name);
  }
  return {
    serverName,
    store,
    host,
    port,
    basePath,
    testMode,
    controlToken,
    range,
    proofPolicy: { origins: [...proofPolicy.origins] },
    limits: { ...DEFAULT_LIMITS, ...limits },
    persons: persons.map((p) => ({ person: p.person, displayName: p.displayName ?? null, tokenHashes: [...(p.tokenHashes ?? [])] })),
    boards: boards.map((b) => ({ name: b.name, title: b.title ?? b.name, team: b.team, description: b.description ?? null, grants: structuredClone(b.grants) })),
  };
}
