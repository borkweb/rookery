// http.mjs — the request pipeline: steps 1 to 4 of the error precedence (R-PREC-1), then ops.mjs for the rest.
//
//   GET /meta     exempt from the version check and from authentication (R-VER-5)
//   1 version     Waystone-Contract (R-VER-3); on /mcp only when the header is present (R-VER-11)
//   2 auth        the bearer token (R-AUTH-1); the test control token works only under /test/ in test mode
//                 (R-TEST-3, R-TEST-11), and a person's token never works there
//   3 route       an unknown path, or a /test/ path on a server not in test mode, is 404 route_not_found (R-TEST-2)
//   4 transport   a body over the limit is 413 request_too_large (proof_too_large on PUT /files); a long-poll over the person's limit of open waits
//                 is 429 rate_limited with Retry-After (R2-2)
//
// Every response carries Waystone-Contract-Supported (R-VER-1), and every response to an accepted version inside the
// deprecation window carries Deprecation, Link and Sunset (R-VER-8). Both use the range in force when the response is
// sent, so a reset answers under the range it sets (R-TEST-4).
import { matchBudget } from '../../client/lib/iregexp.mjs';
import { hashToken, sameHash } from './config.mjs';
import { ApiError } from './errors.mjs';
import { runOp } from './ops.mjs';
import { metaOf } from './api/meta.mjs';
import { mcpVersion } from './api/mcp.mjs';
import { checkClientVersion, deprecationHeaders, supportedHeader } from './version.mjs';

export const MAX_JSON_BYTES = 16 * 1024 * 1024;
// The most long-polls (GET /events with a wait other than 0) one person may hold open at once. R-TEST-9's probe holds
// 15 from one person; a request past the limit gets 429 rate_limited, so one person cannot take every socket.
export const MAX_WAITS_PER_PERSON = 64;
export const WAIT_RETRY_AFTER_S = 1;

const unauthenticated = (message, hint) => new ApiError('unauthenticated', message, hint);

const jsonTooLarge = (limit) => (size) => new ApiError('request_too_large', size === null ? `the body is over ${limit} bytes` : `the body is ${size} bytes; the limit is ${limit}`, 'send a smaller body');

// Reads the body up to limit bytes. Past the limit it stops keeping bytes and refuses with tooLarge(size), size null
// when only the bytes so far show it. PUT /files has its own limit and refusal (R-FILE-2).
function readBody(req, limit, tooLarge = jsonTooLarge(limit)) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) return reject(tooLarge(declared));
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) over = true;
      else chunks.push(c);
      if (over) reject(tooLarge(null));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    // A client that hangs up mid-body ends the request silently; it is not a server error (B1R-9).
    req.on('error', (e) => reject(e?.code === 'ECONNRESET' || e?.message === 'aborted' ? new ClientGone() : e));
  });
}

class ClientGone extends Error {}

// A 413 (request_too_large, proof_too_large) is sent after the rest of the request body has been read and dropped, up
// to DRAIN_MAX_BYTES, so that a client still sending a body too large for its route reads the 413 instead of a broken
// pipe. Past that, the refusal goes at once and the connection closes.
export const DRAIN_MAX_BYTES = 64 * 1024 * 1024;
function drain(req) {
  return new Promise((resolve) => {
    if (Number(req.headers['content-length']) > DRAIN_MAX_BYTES) return resolve();
    let size = 0;
    const done = () => {
      req.off('data', count);
      resolve();
    };
    const count = (c) => {
      size += c.length;
      if (size > DRAIN_MAX_BYTES) done();
    };
    req.on('data', count);
    req.once('end', done);
    req.once('close', done);
    req.once('error', done);
    req.resume();
  });
}

export function createHandler(app, routes) {
  const { state } = app;
  const table = routes.filter((r) => !r.test || state.testMode);
  const waits = new Map();

  // Counts an open long-poll of a person, or refuses it at step 4. Returns the release function.
  function holdWait(person) {
    const n = waits.get(person) ?? 0;
    if (n >= MAX_WAITS_PER_PERSON) {
      const e = new ApiError('rate_limited', `${person} already holds ${n} waiting pulls; the limit is ${MAX_WAITS_PER_PERSON}`, 'wait for one of them to answer, or pull without wait');
      e.headers['Retry-After'] = String(WAIT_RETRY_AFTER_S);
      throw e;
    }
    waits.set(person, n + 1);
    return () => {
      const left = waits.get(person) - 1;
      if (left > 0) waits.set(person, left);
      else waits.delete(person);
    };
  }

  function authenticate(req, path) {
    const m = /^Bearer +([^\s]+) *$/i.exec(req.headers.authorization ?? '');
    if (!m) throw unauthenticated('a bearer token is required', 'sign in to get a token');
    const hash = hashToken(m[1]);
    const testPath = path === '/test' || path.startsWith('/test/');
    if (state.testMode && app.config.controlToken && sameHash(hash, app.config.controlToken.sha256)) {
      if (testPath) return { control: true };
      throw unauthenticated('this token is not accepted here', 'the test control token works only under /test/');
    }
    if (state.testMode && testPath) throw unauthenticated('the test endpoints need the test control token', 'use the control token of the test configuration');
    const row = app.store.get('SELECT person FROM tokens WHERE hash = ?', hash);
    if (!row) throw unauthenticated('this token is not accepted', 'get a new token');
    return { person: row.person };
  }

  // body is a JSON value, or raw bytes (a Buffer) for GET /files.
  function send(res, version, status, body, headers = {}) {
    const h = { 'Content-Type': 'application/json', 'Waystone-Contract-Supported': supportedHeader(state.range), ...headers };
    if (version) Object.assign(h, deprecationHeaders(version, state.range, `${app.config.basePath}/meta`));
    if (!res.headersSent) {
      res.writeHead(status, h);
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    }
  }

  function sendError(res, version, e, req) {
    let err = e;
    if (!(e instanceof ApiError)) {
      process.stderr.write(`server-node: ${req.method} ${req.url}: ${e?.stack ?? e}\n`);
      err = new ApiError('internal', 'an unexpected error; nothing was written', null);
    }
    const headers = { ...err.headers };
    if (err.status === 401) headers['WWW-Authenticate'] = 'Bearer';
    if (err.reason === 'request_too_large' || err.reason === 'proof_too_large') headers.Connection = 'close';
    send(res, version, err.status, err.body(), headers);
  }

  return async function handle(req, res) {
    let version = null;
    let release = null;
    try {
      const url = new URL(req.url, 'http://server.invalid');
      let path = url.pathname;
      const base = app.config.basePath;
      if (base) path = path === base || path.startsWith(`${base}/`) ? path.slice(base.length) || '/' : '\0outside';
      if (path === '/meta' && req.method === 'GET') {
        req.resume();
        return send(res, null, 200, metaOf(app));
      }
      // Step 1: the version, before anything else.
      const header = req.headers['waystone-contract'];
      if (path === '/mcp') {
        // R-VER-11: on /mcp only when the header is present, and a refusal is a JSON-RPC error.
        try {
          if (header !== undefined) version = checkClientVersion(header, state.range);
        } catch (e) {
          throw mcpVersion(e);
        }
      } else version = checkClientVersion(header, state.range);
      // Step 2: authentication.
      const identity = authenticate(req, path);
      // Step 3: the route.
      let route = null;
      let match = null;
      for (const r of table) {
        if (r.method !== req.method) continue;
        match = r.path.exec(path);
        if (match) { route = r; break; }
      }
      if (!route) throw new ApiError('route_not_found', `no route ${req.method} ${path === '\0outside' ? url.pathname : path}`, 'check the path');
      const params = {};
      for (const [k, v] of Object.entries(match.groups ?? {})) {
        try { params[k] = decodeURIComponent(v); } catch { params[k] = v; }
      }
      // Step 4: transport limits.
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readBody(req, route.bodyLimit ?? MAX_JSON_BYTES, route.tooLarge) : (req.resume(), null);
      if (identity.person && route.waits?.(url.searchParams)) release = holdWait(identity.person);
      const closed = new AbortController();
      res.on('close', () => closed.abort());
      const out = await runOp(app, route, {
        budget: matchBudget(),
        params,
        query: url.searchParams,
        body,
        headers: req.headers,
        agent: req.headers['waystone-agent'],
        idempotencyKey: req.headers['idempotency-key'],
        signal: closed.signal,
        // An MCP call that may wait counts against the same limit of open long-polls (tools.mjs, waystone_events).
        hold: identity.person ? () => holdWait(identity.person) : null,
      }, identity);
      send(res, version, out.status, out.raw ?? out.body, out.headers);
    } catch (e) {
      if (e instanceof ClientGone) return void res.destroy();
      // Only a body too large for its route is drained, so that its sender reads the 413; any other refusal answers at once.
      if (!req.readableEnded && (e?.reason === 'request_too_large' || e?.reason === 'proof_too_large')) await drain(req);
      sendError(res, version, e, req);
    } finally {
      release?.();
    }
  };
}
