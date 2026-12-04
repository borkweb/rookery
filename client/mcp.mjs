#!/usr/bin/env node
// mcp.mjs — waystone as a stdio MCP server: newline-delimited JSON-RPC 2.0, no dependencies. Only protocol messages go to
// stdout. The store opens on the first tool call, so a session that never uses waystone creates no files.
import { createInterface } from 'node:readline';
import { makeServer, toolList } from './lib/tools.mjs';
import { versions } from './lib/version.mjs';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26'];
let clientName = '';
const server = makeServer(process.env, () => clientName);

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const reply = (id, result) => send({ id, result });
const error = (id, code, message) => send({ id, error: { code, message } });

// release: lets the next message start before this one ends (a routed write, once its ops are committed).
async function handle(msg, release) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') { error(msg?.id ?? null, -32600, 'Invalid Request'); return; }
  const { id, method, params } = msg;
  const isNotification = id === undefined;
  switch (method) {
    case 'initialize': {
      clientName = String(params?.clientInfo?.name ?? '');
      const v = params?.protocolVersion;
      reply(id, { protocolVersion: SUPPORTED.includes(v) ? v : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'waystone', version: versions().cli } });
      return;
    }
    case 'ping': if (!isNotification) reply(id, {}); return;
    case 'tools/list': reply(id, { tools: toolList() }); return;
    case 'tools/call': reply(id, await server.toolResult(params?.name, params?.arguments ?? {}, release)); return;
    default:
      if (!isNotification && !method.startsWith('notifications/')) error(id, -32601, `Method not found: ${method.slice(0, 80)}`);
  }
}

// R10 (follow-ups): messages run in arrival order, so a read sees the local writes sent before it and replies keep their
// order. A routed write holds that order only until its ops are committed: then the next message runs while the write
// waits for its server (one send at a time for each server, lib/tools.mjs), so ping, reads and writes to other servers
// never wait on a server that does not answer. Its reply comes when the send ends, with its request id.
const rl = createInterface({ input: process.stdin });
let queue = Promise.resolve();
const inFlight = new Set();
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { queue = queue.then(() => error(null, -32700, 'Parse error')); return; }
  let release;
  const turn = new Promise((r) => { release = r; });
  queue = queue.then(() => {
    const p = handle(msg, release).catch((e) => { process.stderr.write(`waystone mcp: ${e?.message ?? e}\n`); }).finally(release);
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
    return turn;
  });
});
rl.on('close', () => { queue.then(() => Promise.allSettled([...inFlight])).finally(() => { server.close(); }); });
