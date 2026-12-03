// fakeserver.mjs — a scriptable rookery server for the W2-1 client tests (not a test file). It serves only what the
// transport-fault tests need (test ruling 4): GET /meta and POST /batch, with no Rookery-Contract-Supported header, the
// version refusals, clientVersion null, Deprecation and Sunset, no answer at all, 5xx, 429 and 3xx. Every case that a
// real server can produce goes to server-node (testkit's startServerNode). It logs every request, so a test can assert
// what was not sent.
//
//   const f = await startFake({ name: 'example' });
//   f.url                      http://127.0.0.1:<port>/
//   f.log                      [{ method, path, headers (lower-case names), body (parsed JSON, or the raw text) }]
//   f.batches()                the ops of each POST /batch, one array per request
//   f.meta                     the GET /meta body; change it in place (f.meta.contract.minimum = '0.4.0')
//   f.headers                  headers added to every answer (f.headers.Deprecation = '@1796083200')
//   f.supported = false        drop Rookery-Contract-Supported from every answer
//   f.answer = fn | null       fn(req) for any request but GET /meta: return { status, headers, body } or HANG
//   f.metaAnswer = fn | null   the same, for GET /meta
//   f.opResult = fn            fn(op, index, req): one batch result { status, result | error }; the default applies it
//   f.delay = ms               wait this long before each answer, so that two clients overlap
//   await f.close()
import { createServer } from 'node:http';

export const HANG = Symbol('hang');
import { CONTRACT } from './lib/profile.mjs';

export { CONTRACT };

// The meta body of a server that accepts the client: the shape of spec/fixtures/meta.json.
export function metaBody(name, { minimum = '0.2.0', current = CONTRACT, capabilities } = {}) {
  return {
    contract: { minimum, current },
    server: { name, software: 'fake', softwareVersion: '0.0.0' },
    capabilities: capabilities ?? ['batch', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move'],
    limits: {
      maxTextChars: 10000, maxAttachments: 10, maxFileBytes: 26214400, maxInlineFileBytes: 1048576, maxLabelValueBytes: 256,
      defaultLeaseMs: 1800000, minLeaseMs: 1000, maxLeaseMs: 86400000, maxCheckoutLeaseMs: 259200000, maxWaitMs: 20000,
      maxBatchOps: 100, maxPageSize: 500, idempotencyRetentionMs: 604800000, eventRetentionMs: 2592000000, mcpSessionIdleMs: 86400000,
    },
    proofPolicy: { origins: ['server'] },
    auth: { scheme: 'bearer' },
    mcp: { path: '/mcp', protocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26'] },
    testMode: false,
    now: new Date().toISOString(),
  };
}

// A version refusal body (spec/fixtures/upgrade-required.json): `upgrade` is 'client' (426 upgrade_required) or
// 'server' (400 server_upgrade_required).
export function refusal({ upgrade = 'client', minimum = '0.5.0', current = '0.6.0', clientVersion = CONTRACT } = {}) {
  const client = upgrade === 'client';
  const hint = client ? 'update the rookery client' : "ask the server's operator to update it";
  return {
    status: client ? 426 : 400,
    headers: client ? { Upgrade: `rookery-contract/${current}` } : {},
    body: {
      reason: client ? 'upgrade_required' : 'server_upgrade_required',
      message: client ? `this server accepts contract ${minimum} and later 0.x versions; the client sent ${clientVersion}` : `the client speaks contract ${clientVersion}`,
      hint, next: [hint], upgrade, contract: { minimum, current }, clientVersion,
    },
  };
}

export const errorBody = (reason, extra = {}) => ({ reason, message: reason.replace(/_/g, ' '), hint: null, next: [], ...extra });

const CREATES = { 'message.post': 'post', 'card.write': 'card', 'task.create': 'task', 'schema.create': 'schema' };
let seq = 0;

// The default result of one op: applied, as a server would answer it. A create's ID is the proposed one.
export function applied(name) {
  return (op) => {
    const cursor = `c${String(++seq).padStart(10, '0')}`;
    const id = op.body?.id ?? (typeof op.target === 'string' ? op.target.split(':').pop() : `msg_fake${String(seq).padStart(8, '0')}`);
    const message = { id, channel: op.body?.channel ?? 'c', text: op.body?.text ?? '', re: null, replyTo: null, by: 'alice', labels: {}, reactions: {}, attachments: [], blocks: [], from: null, noSync: true, revision: 1, createdAt: new Date().toISOString() };
    return { status: op.op in CREATES ? 201 : 200, result: { ref: `${name}:${op.board}:${id}`, message, cursor } };
  };
}

export async function startFake({ name = 'example', meta } = {}) {
  const f = {
    log: [], meta: meta ?? metaBody(name), headers: {}, supported: true, answer: null, metaAnswer: null, delay: 0,
    opResult: applied(name),
  };
  const sockets = new Set();
  const range = () => `min=${f.meta.contract.minimum}, current=${f.meta.contract.current}`;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body = text;
      try { body = text ? JSON.parse(text) : null; } catch { /* the raw text */ }
      const entry = { method: req.method, path: req.url, headers: { ...req.headers }, body };
      f.log.push(entry);
      const isMeta = req.method === 'GET' && req.url.split('?')[0] === '/meta';
      const fn = isMeta ? f.metaAnswer : f.answer;
      let out = fn ? fn(entry) : null;
      if (out === HANG) return; // no answer; close() destroys the socket
      if (!out) {
        if (isMeta) out = { status: 200, body: f.meta };
        else if (req.method === 'POST' && req.url === '/batch') {
          const ops = body?.ops ?? [];
          const results = ops.map((op, i) => ({ index: i, op: op.op, ...f.opResult(op, i, entry) }));
          out = { status: 200, body: { results, cursor: `c${String(++seq).padStart(10, '0')}` } };
        } else out = { status: 404, body: errorBody('route_not_found') };
      }
      const headers = { ...(f.supported && out.supported !== false ? { 'Rookery-Contract-Supported': range() } : {}), ...f.headers, ...(out.headers ?? {}) };
      const payload = out.body === undefined ? '' : typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
      if (payload && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = typeof out.body === 'string' ? 'text/plain' : 'application/json';
      const send = () => { res.writeHead(out.status, headers); res.end(payload); };
      if (f.delay > 0) setTimeout(send, f.delay); else send();
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  f.port = server.address().port;
  f.url = `http://127.0.0.1:${f.port}/`;
  f.batches = () => f.log.filter((e) => e.method === 'POST' && e.path === '/batch').map((e) => e.body?.ops ?? []);
  f.nonMeta = () => f.log.filter((e) => !(e.method === 'GET' && e.path.split('?')[0] === '/meta'));
  f.clear = () => { f.log.length = 0; };
  f.close = () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return f;
}

// A loopback URL with nothing listening: every request to it is refused at once (a transport error, no time-out).
export async function deadUrl() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}/`;
}
