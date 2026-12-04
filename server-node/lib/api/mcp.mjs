// mcp.mjs — the MCP endpoint (R-MCP-1 to R-MCP-13, R-VER-11): MCP Streamable HTTP at /mcp, JSON-RPC 2.0 over POST,
// with no server-sent events. Steps 1 to 4 (version, auth, route, body size) are http.mjs's, as for every route; the
// version is checked only when Waystone-Contract is present, and a refusal is a JSON-RPC error (http.mjs, mcpVersion).
//
// The envelope, in order:
//   GET                                   405, Allow: POST, DELETE
//   an Mcp-Session-Id that is unknown,    404 with no body; another person's session gets the same answer as an
//   expired or another person's           unknown one, and is left as it was (R-MCP-13, DEFAULT D-60)
//   DELETE                                204 and the session ends; 400 -32600 with no Mcp-Session-Id
//   a body that is not I-JSON             400 -32700, id null (R-MCP-11)
//   an unsupported MCP-Protocol-Version   400 -32600
//   not a JSON-RPC 2.0 object             400 -32600
//   a response from the client            202 with no body
//   no session, on anything but           400 -32600
//   initialize
//   a notification                        202 with no body; it keeps its session alive
//   initialize, ping, tools/list,         the result; tools/call with an unknown tool or arguments that are not an
//   tools/call                            object is 400 -32602; any other method is 400 -32601
import { ApiError } from '../errors.mjs';
import { IJsonError, parseIJson } from '../ijson.mjs';
import { SOFTWARE_VERSION, MCP_PROTOCOL_VERSIONS } from './meta.mjs';
import { rangeBody } from '../version.mjs';
import { callTool, isTool, toolList } from '../tools.mjs';

const ALLOW = { Allow: 'POST, DELETE' };
const EMPTY = Buffer.alloc(0);

const reply = (status, body, headers = {}) => ({ status, body, headers });
const noBody = (status, headers = {}) => ({ status, body: null, raw: EMPTY, headers });
const rpcError = (status, id, code, message) => reply(status, { jsonrpc: '2.0', id, error: { code, message } });
const result = (id, value, headers) => reply(200, { jsonrpc: '2.0', id, result: value }, headers);

// R-VER-11: a version refusal on /mcp is the HTTP status and headers of R-VER-3, with a JSON-RPC error whose data is
// the error body. It opens no session.
export function mcpVersion(e) {
  if (!(e instanceof ApiError)) return e;
  const body = e.body();
  e.body = () => ({ jsonrpc: '2.0', id: null, error: { code: -32001, message: body.message, data: body } });
  return e;
}

const header = (input, name) => {
  const v = input.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

async function handle(ctx, input) {
  const { app } = ctx;
  const sessions = app.sessions;
  const method = input.method;
  if (method === 'GET') return noBody(405, ALLOW);
  const sid = header(input, 'mcp-session-id');
  let session = null;
  if (sid !== undefined) {
    session = sessions.find(sid, ctx.person, ctx.now);
    if (!session) return noBody(404);
  }
  if (method === 'DELETE') {
    if (!session) return rpcError(400, null, -32600, 'DELETE /mcp needs the Mcp-Session-Id header');
    sessions.drop(session);
    return noBody(204);
  }
  if (method !== 'POST') return noBody(405, ALLOW);
  let msg;
  try {
    msg = parseIJson(input.body ?? EMPTY);
  } catch (e) {
    if (!(e instanceof IJsonError) && !(e instanceof SyntaxError)) throw e;
    return rpcError(400, null, -32700, `Parse error: the body is not I-JSON (${e.message})`);
  }
  const rid = msg !== null && typeof msg === 'object' && !Array.isArray(msg) ? msg.id : undefined;
  const protocol = header(input, 'mcp-protocol-version');
  if (protocol !== undefined && !MCP_PROTOCOL_VERSIONS.includes(protocol)) {
    return rpcError(400, rid ?? null, -32600, `unsupported MCP-Protocol-Version ${JSON.stringify(protocol.slice(0, 40))}; this server speaks ${MCP_PROTOCOL_VERSIONS.join(', ')}`);
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
    return rpcError(400, null, -32600, 'not a JSON-RPC 2.0 message: send one object with jsonrpc "2.0"');
  }
  // A response to a request of the server's: this server sends none, so it is accepted and dropped.
  if (msg.method === undefined && Object.hasOwn(msg, 'id') && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) return noBody(202);
  if (typeof msg.method !== 'string' || (rid !== undefined && rid !== null && typeof rid !== 'string' && !Number.isInteger(rid))) {
    return rpcError(400, null, -32600, 'not a JSON-RPC request: method must be a string, and id a string or an integer');
  }
  if (msg.method !== 'initialize' && !session) return rpcError(400, rid ?? null, -32600, 'send the Mcp-Session-Id header that initialize returned');
  if (session) sessions.touch(session, ctx.now);
  if (!Object.hasOwn(msg, 'id')) return noBody(202);
  const params = msg.params;
  switch (msg.method) {
    case 'initialize':
      return initialize(ctx, rid, params);
    case 'ping':
      return result(rid, {});
    case 'tools/list':
      return result(rid, { tools: toolList() });
    case 'tools/call': {
      const args = params?.arguments ?? {};
      if (params === null || typeof params !== 'object' || Array.isArray(params) || !isTool(params.name) || args === null || typeof args !== 'object' || Array.isArray(args)) {
        return rpcError(400, rid, -32602, 'tools/call needs params.name, one of the tools that tools/list names, and params.arguments as an object');
      }
      const call = { app, person: ctx.person, session, budget: ctx.budget, signal: ctx.signal, hold: input.hold };
      return result(rid, await callTool(call, params.name, args, input.headers['waystone-agent']));
    }
    default:
      return rpcError(400, rid, -32601, `Method not found: ${msg.method.slice(0, 80)}`);
  }
}

// R-MCP-2, R-MCP-3: a new session for the person, named by the client's clientInfo.name.
function initialize(ctx, rid, params) {
  const p = params !== null && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const asked = p.protocolVersion;
  let s;
  try {
    s = ctx.app.sessions.open(ctx.person, p.clientInfo?.name, ctx.now);
  } catch (e) {
    // Past a session cap: the HTTP status and headers of the error (429, Retry-After), with a JSON-RPC error whose data
    // is the error body, as a version refusal has (see the README, "Spec questions").
    if (!(e instanceof ApiError)) throw e;
    return { status: e.status, body: { jsonrpc: '2.0', id: rid, error: { code: -32000, message: e.message, data: e.body() } }, headers: e.headers };
  }
  const range = ctx.state.range;
  return result(rid, {
    protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'waystone', version: SOFTWARE_VERSION },
    instructions: `waystone contract ${range.current} (minimum ${range.minimum}). Call waystone_brief at the start of a session.`,
    _meta: { 'waystone/contract': rangeBody(range), 'waystone/server': ctx.state.serverName },
  }, { 'Mcp-Session-Id': s.id });
}

// One route for each method on /mcp, so that every method reaches the envelope after the version and auth steps.
export const routes = ['POST', 'GET', 'DELETE', 'PUT', 'PATCH'].map((method) => ({
  name: `mcp${method[0]}${method.slice(1).toLowerCase()}`,
  method,
  path: /^\/mcp$/,
  body: 'raw',
  actor: false,
  args: (ctx, input) => ({ ...input, method }),
  run: handle,
}));
