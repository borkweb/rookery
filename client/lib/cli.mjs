// cli.mjs — argument handling, the read-only guard, store opening, output and error formatting for waystone.mjs.
import { fileURLToPath } from 'node:url';
import { guardReadOnly, resolveActor } from './actor.mjs';
import { GLOBAL, checkPos, helpText, parseArgs } from './args.mjs';
import { WaystoneError, errorText, fail, usage } from './errors.mjs';
import { storeFile } from './files.mjs';
import { makeCtx } from './model.mjs';
import { openStore } from './store.mjs';
import { VERBS, WRITE_VERBS } from './verbs.mjs';
import { QUALIFIED_RE, ROUTING, routeWrite, writeLine } from './routed.mjs';
import { versions } from './version.mjs';

const RUNNER = fileURLToPath(new URL('../waystone.mjs', import.meta.url));
const TASK_SUBS = new Set(['create', 'list', 'claim', 'run', 'renew', 'release', 'complete', 'fail', 'block', 'unblock', 'reopen', 'assign', 'needs', 'cancel', 'join', 'finish']);
const SCHEMA_SUBS = new Set(['create', 'inspect', 'list']);

const TOP_HELP = () => `usage: waystone <verb> [args] [--json] [--name <board>] [--ensure] [--as <profile>]
verbs:
${[...new Set(Object.keys(VERBS).map((k) => k.split(' ')[0]))].map((v) => `  ${v}`).join('\n')}
Run waystone <verb> --help for a verb's options.
`;

function findVerb(argv) {
  const [v, ...rest] = argv;
  if (v === 'tasks') return TASK_SUBS.has(rest[0]) ? { key: `tasks ${rest[0]}`, args: rest.slice(1) } : { key: 'tasks list', args: rest };
  if (v === 'card' && rest[0] === 'close') return { key: 'card close', args: rest.slice(1) };
  if (v === 'outbox' && ['retry', 'drop'].includes(rest[0])) return { key: `outbox ${rest[0]}`, args: rest.slice(1) };
  if (v === 'schemas') return SCHEMA_SUBS.has(rest[0]) ? { key: `schemas ${rest[0]}`, args: rest.slice(1) } : usage('schemas needs create, inspect or list');
  return { key: v, args: rest };
}

function printError(e, json) {
  if (json) process.stderr.write(`${JSON.stringify({ reason: e.code, message: e.message, hint: e.hint ?? null, next: e.hint ? [e.hint] : [] })}\n`);
  else process.stderr.write(`waystone: ${e.code}: ${e.message}${e.hint ? `\nhint: ${e.hint}` : ''}\n`);
}

// Returns the exit code. Never throws.
export async function main(argv, env = process.env) {
  const json = argv.includes('--json');
  let store = null;
  try {
    if (!argv.length || ['--help', '-h', 'help'].includes(argv[0])) { process.stdout.write(TOP_HELP()); return 0; }
    if (argv[0] === '--version') { process.stdout.write(`${versions().cli}\n`); return 0; }
    const { key, args } = findVerb(argv);
    const verb = VERBS[key];
    if (!verb) usage(`unknown verb ${JSON.stringify(String(key).slice(0, 40))}`, 'waystone --help');
    const { o, pos, rest } = parseArgs(verb, args);
    if (o.help) { process.stdout.write(helpText(key, verb)); return 0; }
    checkPos(verb, pos, key);
    // `tasks run`, `watch` and `ui` handle the signals themselves: one must stop its child and release the claim, one release its
    // lease, and one close its server and remove its launch file.
    if (!['tasks run', 'watch', 'ui'].includes(key)) for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.on(sig, () => process.exit(code));
    if (WRITE_VERBS.has(key) && !(verb.checkOnly && o.check)) guardReadOnly(env, key); // watch --check writes nothing
    const actor = resolveActor(env, { as: o.as, source: verb.source ? o.source : undefined });
    // A routed write goes to its server's outbox and never opens a local board (brief "Which verbs route").
    if (ROUTING[key]) {
      const routed = await routeWrite({ key, o, pos, rest, env, cwd: process.cwd(), actor });
      if (routed) {
        process.stdout.write(`${json ? JSON.stringify(routed.result) : writeLine(routed.result)}\n`);
        return routed.exit;
      }
    }
    const open = (board, create = true) => openStore({ env, board, ensure: !!o.ensure, create });
    // R-ROUTE-C8: read <server>:<board>:<id> reads the server's copy and never opens or creates a local board.
    const copyRead = key === 'read' && QUALIFIED_RE.test(String(pos[0] ?? ''));
    if (!verb.noStore && !(verb.checkOnly && o.check) && !copyRead) {
      store = await open(o.name, !verb.existingStore);
      if (!store) fail('message_not_found', `the board ${o.name ?? env.WAYSTONE_BOARD ?? 'general'} has no store yet, so nothing is there to find`, 'write the card first');
    }
    const ctx = makeCtx({ store, env, ...actor });
    const c = {
      ctx, o, pos, rest, env, json,
      attach: (p) => storeFile(store.home, p, () => fail('invalid_path', `no attachment at ${JSON.stringify(String(p).slice(0, 120))}`, 'check the path')),
      openGeneral: () => openStore({ env, board: 'general', create: false }),
      open,
    };
    const result = await verb.run(c);
    const code = verb.exitOf ? verb.exitOf(result) : 0;
    if (!verb.exitOf || result.exit === undefined) {
      if (json) process.stdout.write(`${JSON.stringify(verb.jsonOf ? verb.jsonOf(result) : result)}\n`);
      else { const t = verb.human(result, c); if (t !== undefined && t !== '') process.stdout.write(`${t}\n`); }
    } else if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
    return code;
  } catch (e) {
    if (e instanceof WaystoneError) { printError(e, json); return e.exit; }
    process.stderr.write(`waystone: internal: ${e?.message ?? e}\n`);
    if (env.WAYSTONE_DEBUG) process.stderr.write(`${e?.stack}\n`);
    return 1;
  } finally {
    store?.close();
  }
}

export { RUNNER, errorText, GLOBAL };
