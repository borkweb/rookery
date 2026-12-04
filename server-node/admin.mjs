#!/usr/bin/env node
// admin.mjs — write the server's configuration file. The server reads it at start, so restart it after a change.
//
//   node server-node/admin.mjs init --config <file> [--server-name <name>] [--store <path>] [--test-mode]
//   node server-node/admin.mjs add-person --config <file> --person <person> [--display-name <text>]
//   node server-node/admin.mjs add-token --config <file> --person <person> [--token <token>]
//   node server-node/admin.mjs add-board --config <file> --board <name> --team <team> [--title <text>] [--description <text>]
//   node server-node/admin.mjs grant --config <file> --board <name> --person <person|*> --perms <read,write,...>
//   node server-node/admin.mjs set-control-token --config <file> [--token -]
//   node server-node/admin.mjs remove-board <name> --config <file> [--store <path>] [--purge]
//
// add-token and set-control-token make a random token when --token is not given, print it once, and store only its
// SHA-256 hash. A token is never written to the file. `--token -` reads the token from standard input, so it stays out
// of the process list and the shell history. A literal `--token <token>` works too, for fixed test tokens only.
//
// remove-board takes a board out of the config. A board that still holds messages, events or schemas needs --purge, which
// deletes them from the store with the board's idempotency records and grants. The server must be stopped: it holds
// the store's lock.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BOARD_RE, checkConfig, ConfigError, hashToken, MIN_CONTROL_TOKEN_CHARS, PERMS, PERSON_RE, SERVER_RE } from './lib/config.mjs';
import { StartError, Store } from './lib/store.mjs';

const MIN_TOKEN_CHARS = 16;
const newToken = () => randomBytes(32).toString('base64url');

function parse(argv) {
  const [cmd, ...rest] = argv;
  const o = { cmd };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--test-mode') o.testMode = true;
    else if (a === '--purge') o.purge = true;
    else if (!a.startsWith('--') && cmd === 'remove-board' && o.board === undefined) o.board = a;
    else if (a.startsWith('--') && i + 1 < rest.length) o[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = rest[++i];
    else throw new ConfigError(`unknown argument ${a}`);
  }
  if (!o.config) throw new ConfigError('--config <file> is required');
  return o;
}

function read(file) {
  if (!existsSync(file)) throw new ConfigError(`no config at ${file}; run init first`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

// Checks the whole file before it is written, so admin.mjs never leaves a config the server refuses.
function write(file, cfg) {
  checkConfig(cfg);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

const need = (o, k) => {
  if (o[k] === undefined) throw new ConfigError(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required`);
  return o[k];
};

// The token of --token: `-` reads it from standard input, without its final line break.
function tokenOf(o, stdin) {
  if (o.token !== '-') return o.token;
  return stdin().replace(/\r?\n$/, '');
}

export function run(argv, out = (s) => process.stdout.write(s), { stdin = () => readFileSync(0, 'utf8') } = {}) {
  const o = parse(argv);
  if (o.cmd === 'init') {
    if (existsSync(o.config)) throw new ConfigError(`${o.config} exists`);
    const name = o.serverName ?? 'waystone';
    if (!SERVER_RE.test(name)) throw new ConfigError('--server-name breaks ^[a-z0-9][a-z0-9._-]{0,63}$');
    write(o.config, { serverName: name, store: o.store ?? 'waystone.db', host: '127.0.0.1', port: 0, testMode: !!o.testMode, contract: { minimum: '0.2.0' }, proofPolicy: { origins: ['server'] }, persons: [], boards: [] });
    out(`wrote ${o.config}\n`);
    return;
  }
  const cfg = read(o.config);
  cfg.persons ??= [];
  cfg.boards ??= [];
  const person = (p) => cfg.persons.find((x) => x.person === p);
  switch (o.cmd) {
    case 'add-person': {
      const p = need(o, 'person');
      if (!PERSON_RE.test(p)) throw new ConfigError('--person breaks ^[a-z][a-z0-9._-]{0,63}$');
      if (person(p)) throw new ConfigError(`person ${p} exists`);
      cfg.persons.push({ person: p, ...(o.displayName ? { displayName: o.displayName } : {}), tokenHashes: [] });
      write(o.config, cfg);
      out(`added person ${p}\n`);
      return;
    }
    case 'add-token': {
      const p = person(need(o, 'person'));
      if (!p) throw new ConfigError(`no person ${o.person}; run add-person first`);
      const token = tokenOf(o, stdin) ?? newToken();
      if ([...token].length < MIN_TOKEN_CHARS || /\s/.test(token)) throw new ConfigError(`a token needs at least ${MIN_TOKEN_CHARS} characters and no whitespace`);
      const hash = hashToken(token);
      if (cfg.persons.some((x) => (x.tokenHashes ?? []).includes(hash))) throw new ConfigError('that token is already in use');
      p.tokenHashes = [...(p.tokenHashes ?? []), hash];
      write(o.config, cfg);
      out(o.token ? `added a token for ${p.person}\n` : `added a token for ${p.person}; it is shown once:\n${token}\n`);
      return;
    }
    case 'add-board': {
      const name = need(o, 'board');
      if (!BOARD_RE.test(name)) throw new ConfigError('--board breaks ^[a-z0-9][a-z0-9._-]{0,63}$');
      if (cfg.boards.some((b) => b.name === name)) throw new ConfigError(`board ${name} exists`);
      cfg.boards.push({ name, title: o.title ?? name, team: need(o, 'team'), ...(o.description ? { description: o.description } : {}), grants: {} });
      write(o.config, cfg);
      out(`added board ${name}\n`);
      return;
    }
    case 'grant': {
      const b = cfg.boards.find((x) => x.name === need(o, 'board'));
      if (!b) throw new ConfigError(`no board ${o.board}; run add-board first`);
      const who = need(o, 'person');
      if (who !== '*' && !PERSON_RE.test(who)) throw new ConfigError('--person takes a person or *');
      const perms = need(o, 'perms').split(',').filter(Boolean);
      if (!perms.length || !perms.every((x) => PERMS.includes(x))) throw new ConfigError(`--perms takes a comma list of ${PERMS.join(', ')}`);
      b.grants[who] = [...new Set([...(b.grants[who] ?? []), ...perms])];
      write(o.config, cfg);
      out(`granted ${who} ${b.grants[who].join(', ')} on ${b.name}\n`);
      return;
    }
    case 'set-control-token': {
      const token = tokenOf(o, stdin) ?? newToken();
      if ([...token].length < MIN_CONTROL_TOKEN_CHARS || /\s/.test(token)) throw new ConfigError(`the control token needs at least ${MIN_CONTROL_TOKEN_CHARS} characters and no whitespace (R-TEST-10)`);
      cfg.controlToken = { sha256: hashToken(token), chars: [...token].length };
      write(o.config, cfg);
      out(o.token ? 'set the control token\n' : `set the control token; it is shown once:\n${token}\n`);
      return;
    }
    case 'remove-board': {
      const name = need(o, 'board');
      const path = o.store ?? checkConfig(cfg, dirname(o.config)).store;
      if (path && existsSync(path)) {
        let store;
        try {
          store = new Store(path, { testMode: !!cfg.testMode });
        } catch (e) {
          if (e instanceof StartError) throw new ConfigError(e.message.replace('refusing to start', 'cannot open the store'));
          throw e;
        }
        try {
          if (o.purge) {
            const n = store.purgeBoard(name);
            out(`purged board ${name}: ${n.messages} messages, ${n.events} events, ${n.idem} idempotency records, ${n.grants} grants, ${n.schemas} schemas\n`);
          } else if (store.boardHoldsData(name)) {
            throw new ConfigError(`board ${name} still holds messages, events or schemas; pass --purge to delete them with the board`);
          }
        } finally {
          store.close();
        }
      }
      cfg.boards = cfg.boards.filter((b) => b.name !== name);
      write(o.config, cfg);
      out(`removed board ${name} from ${o.config}\n`);
      return;
    }
    default:
      throw new ConfigError(`unknown command ${o.cmd}; use init, add-person, add-token, add-board, grant, set-control-token or remove-board`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    run(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof ConfigError) && !(e instanceof SyntaxError)) throw e;
    process.stderr.write(`admin: ${e.message}\n`);
    process.exit(2);
  }
}
