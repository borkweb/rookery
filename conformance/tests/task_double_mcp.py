"""The MCP endpoint of the task double (R-MCP-1 to R-MCP-13, R-VER-11): sessions, the JSON-RPC envelope and the eight
tools, each run through the double's own sync routes, as waystone's HTTP MCP endpoint reuses its sync ops.

`McpMixin` is mixed into `TaskDouble`; `MCP_BUGS` joins its faults. It reads the tool schemas from
spec/schemas/mcp-tools and serves them self-contained. It does not wait in waystone_events (wait is ignored) and
serves no shared tasks."""
import base64
import hashlib
import json
import os
import re
import secrets
import time

from waystone_conformance.spec import SPEC, contract_version

CONTRACT_VERSION = contract_version()

PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26")
TOOLS = ("waystone_brief", "waystone_inbox", "waystone_resolve", "waystone_card", "waystone_post", "waystone_read",
         "waystone_tasks", "waystone_events")
META_KEYS = ("$schema", "$id", "title", "x-waystone-changed")
NAME_MAPS = ("properties", "patternProperties", "$defs")
VERSION = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
AGENT = re.compile(r"^[a-z][a-z0-9:._-]{0,63}$")
LINK_REF = re.compile(r"^(?:(?:([a-z0-9][a-z0-9._-]{0,63}):)?([a-z0-9][a-z0-9._-]{0,63}):)?(lnk_[0-9a-z]{8,64})$")
IDLE_MS = 86400000
INLINE_MAX = 1048576
# The arguments each waystone_tasks op needs, in the order the usage error names them (R-MCP-10).
NEEDS = {"claim": ["id"], "renew": ["id"], "release": ["id"], "complete": ["id", "proof"], "fail": ["id", "reason"],
         "block": ["id", "reason"]}

MCP_BUGS = {
    "mcp_get_200": "GET /mcp answers 200 instead of 405 (R-MCP-1)",
    "mcp_notification_200": "a notification answers 200 with a body instead of 202 (R-MCP-1)",
    "mcp_protocol_fixed": "initialize always answers protocolVersion 2025-11-25 (R-MCP-2)",
    "mcp_init_session_ignored": "an initialize with an unknown Mcp-Session-Id opens a session (R-MCP-2)",
    "mcp_missing_session_ok": "a request without Mcp-Session-Id after initialize runs (R-MCP-3)",
    "mcp_foreign_session": "a session answers another person's token as its own person (R-MCP-3)",
    "mcp_foreign_403": "a session sent with another person's token gets 403 forbidden, not 404 (R-MCP-3)",
    "mcp_foreign_touch": "a request with another person's token keeps the session alive (R-MCP-3, R-MCP-13)",
    "mcp_prefix_by_name": "the session prefix counts sessions per raw client name, so two names that clean alike "
                          "share an actor (R-MCP-3)",
    "mcp_session_upper": "session IDs start with upper-case hex (R-MCP-3)",
    "mcp_bad_session_400": "an Mcp-Session-Id that is not hex gets 400, not 404 (R-MCP-3)",
    "mcp_tools_seven": "tools/list leaves out waystone_events (R-MCP-4)",
    "mcp_schema_refs": "tools/list serves the schemas with their $ref (R-MCP-4)",
    "mcp_title_top_only": "tools/list removes the four keys only at the top of each schema (R-MCP-4)",
    "mcp_error_jsonrpc": "a waystone error in a tool is a JSON-RPC error, not an isError result (R-MCP-5)",
    "mcp_error_no_hint": "a tool error's text leaves out the hint (R-MCP-5)",
    "mcp_result_wrapped": "a tool success wraps the sync result in {result: ...} (R-MCP-5)",
    "mcp_stub_full": "waystone_read of an ID on a board the person cannot read returns the full thread (R-MCP-5)",
    "mcp_stub_labels": "waystone_read's stub carries the message's labels (R-MCP-5)",
    "mcp_stub_header": "waystone_read of a stub has the header X-Thread-Size, the message's replies (R-MCP-5)",
    "mcp_parse_after_session": "the body is parsed before a present Mcp-Session-Id is checked (R-MCP-6)",
    "mcp_parse_id_kept": "a parse error answers with the request's id, not null (R-MCP-6)",
    "mcp_arguments_unchecked": "a lone surrogate in a tool's arguments reaches the tool (R-MCP-6)",
    "mcp_unknown_method_ok": "an unknown method answers {} (R-MCP-6)",
    "mcp_ping_null": "ping answers null instead of {} (R-MCP-6)",
    "mcp_actor_no_session": "the default actor is mcp:<client> without the session prefix (R-MCP-7)",
    "mcp_actor_raw_name": "the default actor keeps the client name as sent, lower-cased only (R-MCP-7)",
    "mcp_as_other_person": "as may name another person's agent (R-MCP-7)",
    "mcp_as_source": "as may name a source (R-MCP-7)",
    "mcp_undeclared_args": "undeclared tool arguments reach the sync op (R-MCP-8)",
    "mcp_inline_unbounded": "inline file content has no size limit (R-MCP-8)",
    "mcp_brief_no_tasks": "waystone_brief lists no claimed tasks (R-MCP-9)",
    "mcp_usage_unnamed": "a waystone_tasks op without its arguments names none of them (R-MCP-10)",
    "mcp_auth_jsonrpc": "a request without a token gets a JSON-RPC error with HTTP 200 (R-MCP-11)",
    "mcp_jsonrpc_id_key": "a tool call's JSON-RPC id serves as its idempotency key (R-MCP-12)",
    "mcp_create_key_ignored": "waystone_tasks create ignores id as its key (R-MCP-12)",
    "mcp_create_idem_key": "waystone_tasks create keys on idempotencyKey when it is given (R-MCP-12)",
    "mcp_op_id_as_key": "waystone_tasks claim uses the task ID as its key (R-MCP-12)",
    "mcp_key_per_person": "MCP keys are scoped to the person, not the session's actor (R-MCP-12)",
    "mcp_machine_forwarded": "the MCP endpoint passes Waystone-Machine to the op (R-MCP-12)",
    "mcp_idle_real_time": "session idle time runs on the real clock, not the test clock (R-MCP-13)",
    "mcp_idle_short": "a session expires after 22 hours idle (R-MCP-13)",
    "mcp_version_ignored": "the MCP endpoint ignores a Waystone-Contract header (R-VER-11)",
    "mcp_version_session": "an initialize refused for its version still issues a session (R-VER-11)",
    "mcp_no_contract_meta": "initialize carries no _meta waystone/contract (R-VER-11)",
    "mcp_brief_token": "waystone_brief carries the claim token of a claimed task (R-CLAIM-4)",
    "mcp_card_any_actor": "waystone_card with source acts as the session's actor, not source:<source> (R-SOURCE-3)",
    "mcp_resolve_source_ok": "waystone_resolve closes a source card (R-SOURCE-6)",
    "mcp_ttl_from_init": "session idle time counts from initialize, so a request does not refresh it (R-MCP-13)",
    "mcp_no_write_perm": "a tool runs its sync op without the board's write check (R-MCP-12)",
    "mcp_card_key_ignored": "waystone_card does not key on its id (R-MCP-12)",
    "mcp_resolve_key_ignored": "waystone_resolve does not key on its idempotencyKey (R-MCP-12)",
    "mcp_rpc_key_on_ops": "waystone_tasks ops and waystone_resolve without idempotencyKey key on the JSON-RPC id "
                          "(R-MCP-12)",
    "mcp_card_shape": "waystone_card and waystone_tasks complete and create results lose cursor, and their message gets "
                      "a 15th key and a createdAt in +00:00 (R-MCP-5)",
    "mcp_meta_leak": "a waystone_read stub's result carries _meta with the message's reply count (R-MCP-5)",
    "mcp_annotation_leak": "a waystone_read stub's text item carries annotations with the message's reply count "
                           "(R-MCP-5)",
    "mcp_foreign_ping": "ping and notifications with another person's session are answered (R-MCP-3)",
    "mcp_odd_session_400": "an empty, long or non-ASCII Mcp-Session-Id gets 400, not 404 (R-MCP-3)",
    "mcp_protocol_header_ignored": "an unsupported MCP-Protocol-Version is ignored (R-MCP-3)",
    "mcp_read_not_write": "a tool checks read on the board where its sync op checks write (R-MCP-12)",
    "mcp_link_resolve_usage": "waystone_resolve answers usage for a link notice's ID (R-MCP-12)",
    "mcp_no_cursor_others": "waystone_resolve and waystone_tasks create, release, fail and block results lose cursor "
                            "(R-MCP-5)",
}


class McpReply:
    """An MCP answer: its status, headers and JSON body, or None for no body."""

    def __init__(self, status, body=None, headers=()):
        self.status, self.body, self.headers = status, body, list(headers)


class BadJson(ValueError):
    pass


def ijson(raw):
    """The JSON value of a body, read as I-JSON (R-MSG-14): UTF-8, no lone surrogate, every number finite."""
    try:
        text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
    except UnicodeDecodeError:
        raise BadJson("not UTF-8") from None

    def finite(s):
        x = float(s)
        if x in (float("inf"), float("-inf")):
            raise BadJson("a number that is not finite")
        return x

    def constant(s):
        raise BadJson(f"{s} is not JSON")

    try:
        value = json.loads(text, parse_float=finite, parse_constant=constant)
    except ValueError as e:
        raise BadJson(str(e)) from None
    walk = [value]
    while walk:
        x = walk.pop()
        if isinstance(x, str):
            if any("\ud800" <= c <= "\udfff" for c in x):
                raise BadJson("a lone surrogate")
        elif isinstance(x, dict):
            walk += list(x) + list(x.values())
        elif isinstance(x, list):
            walk += x
        elif isinstance(x, int) and not isinstance(x, bool) and abs(x) > 2 ** 1024:
            raise BadJson("a number that is not finite")
    return value


def clean_client(name):
    """R-MCP-7: lower-case, each run outside [a-z0-9:._-] becomes -, leading non-letters go, at most 46, else client."""
    s = re.sub(r"[^a-z0-9:._-]+", "-", (name or "").lower())
    s = re.sub(r"^[^a-z]+", "", s)[:46]
    return s or "client"


def inline_schema(path, node=None, top=True, strip=True):
    """The schema at path with every $ref replaced by its target and the four keys removed where they are keywords."""
    if node is None:
        with open(path) as f:
            node = json.load(f)
    if isinstance(node, list):
        return [inline_schema(path, x, False, strip) for x in node]
    if not isinstance(node, dict):
        return node
    out = {}
    if "$ref" in node:
        target_file, _, frag = node["$ref"].partition("#")
        tpath = os.path.normpath(os.path.join(os.path.dirname(path), target_file)) if target_file else path
        with open(tpath) as f:
            target = json.load(f)
        for part in [p for p in frag.split("/") if p]:
            target = target[part]
        out.update(inline_schema(tpath, target, False, strip))
    for k, v in node.items():
        if k == "$ref" or (k in META_KEYS and (top or strip)):
            continue
        if k in NAME_MAPS and isinstance(v, dict):
            out[k] = {name: inline_schema(path, sub, False, strip) for name, sub in v.items()}
        else:
            out[k] = inline_schema(path, v, False, strip)
    return out


class McpMixin:
    def mcp_reset(self, body):
        self.sessions = {}  # session ID -> {"person", "client", "agent", "last", "opened", "name"}
        self.idle_ms = body.get("mcpSessionIdleMs", IDLE_MS)
        self.name_counts = {}

    def mcp_clock(self):
        return int(time.time() * 1000) if "mcp_idle_real_time" in self.bugs else self.now()

    # --- the envelope ---

    def mcp_route(self, m, h, raw):
        sent = h.get("waystone-contract")
        if sent is not None and "mcp_version_ignored" not in self.bugs:
            refused = self.version_refusal(sent)
            if refused is not None:
                status, body, headers = refused
                reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32001, "message": body["message"],
                                                                  "data": body}}
                if "mcp_version_session" in self.bugs:
                    headers = headers + [("Mcp-Session-Id", self.open_session(h, {}))]
                return status, McpReply(status, reply, headers)
        person = self.persons.get(h.get("authorization", "")[7:]) if h.get("authorization", "").startswith(
            "Bearer ") else None
        if person is None:
            if "mcp_auth_jsonrpc" in self.bugs:
                return 200, McpReply(200, {"jsonrpc": "2.0", "id": None, "error": {"code": -32001,
                                                                                    "message": "unauthenticated"}})
            from task_double import Err
            raise Err(401, "unauthenticated", "send Authorization: Bearer <token>",
                      headers=[("WWW-Authenticate", 'Bearer realm="waystone"')])
        if m == "GET":
            if "mcp_get_200" in self.bugs:
                return 200, McpReply(200, {})
            return 405, McpReply(405, None, [("Allow", "POST, DELETE")])
        sid = h.get("mcp-session-id")
        session = None
        if sid is not None and not ("mcp_parse_after_session" in self.bugs and m == "POST"):
            session = self.session_of(sid, person)
            if session is None and "mcp_foreign_ping" in self.bugs and sid in self.sessions and (
                    b'"ping"' in (raw or b"") or b'"notifications/' in (raw or b"")):
                session = self.sessions[sid]
            if session is None and not ("mcp_init_session_ignored" in self.bugs and b'"initialize"' in (raw or b"")):
                return 404, self.not_found(sid)
        if m == "DELETE":
            if sid is None:
                return 400, McpReply(400, self.rpc_error(None, -32600, "DELETE /mcp needs Mcp-Session-Id"))
            del self.sessions[sid]
            return 204, McpReply(204)
        if m != "POST":
            return 405, McpReply(405, None, [("Allow", "POST, DELETE")])
        try:
            msg = ijson(raw or b"")
        except BadJson as e:
            bad_args = "mcp_arguments_unchecked" in self.bugs and b'"arguments"' in (raw or b"")
            if not bad_args:
                rid = None
                if "mcp_parse_id_kept" in self.bugs:
                    found = re.search(rb'"id"\s*:\s*(\d+)', raw or b"")
                    rid = int(found.group(1)) if found else None
                return 400, McpReply(400, self.rpc_error(rid, -32700, f"Parse error: the body is not I-JSON ({e})"))
            msg = json.loads(raw)
        if sid is not None and session is None and "mcp_init_session_ignored" not in self.bugs:
            session = self.session_of(sid, person)
            if session is None:
                return 404, self.not_found(sid)
        version = h.get("mcp-protocol-version")
        rid = msg.get("id") if isinstance(msg, dict) else None
        if version is not None and version not in PROTOCOLS and "mcp_protocol_header_ignored" not in self.bugs:
            return 400, McpReply(400, self.rpc_error(rid, -32600, f"unsupported MCP-Protocol-Version {version}"))
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
            return 400, McpReply(400, self.rpc_error(None, -32600, "not a JSON-RPC 2.0 message"))
        method = msg.get("method")
        if method is None and "id" in msg and ("result" in msg or "error" in msg):
            return self.accepted(msg)
        if not isinstance(method, str) or (rid is not None and not isinstance(rid, (str, int))):
            return 400, McpReply(400, self.rpc_error(None, -32600, "not a JSON-RPC request"))
        if method != "initialize" and session is None and "mcp_missing_session_ok" not in self.bugs:
            return 400, McpReply(400, self.rpc_error(rid, -32600, "send the Mcp-Session-Id from initialize"))
        if session is not None:
            session["last"] = self.mcp_clock()
        if "id" not in msg:
            return self.accepted(msg)
        if method == "initialize":
            return self.initialize(h, person, msg)
        if method == "ping":
            return 200, McpReply(200, {"jsonrpc": "2.0", "id": rid, "result": None if "mcp_ping_null" in self.bugs
                                       else {}})
        if method == "tools/list":
            return 200, McpReply(200, {"jsonrpc": "2.0", "id": rid, "result": {"tools": self.tool_list()}})
        if method == "tools/call":
            params = msg.get("params")
            if not isinstance(params, dict) or params.get("name") not in TOOLS or \
                    not isinstance(params.get("arguments", {}), dict):
                return 400, McpReply(400, self.rpc_error(rid, -32602, "tools/call needs a known name and arguments"))
            if session is None:
                session = {"person": person, "agent": "mcp:client", "client": "client"}
            return 200, self.tool_call(h, person, session, rid, params["name"], params.get("arguments") or {})
        if "mcp_unknown_method_ok" in self.bugs:
            return 200, McpReply(200, {"jsonrpc": "2.0", "id": rid, "result": {}})
        return 400, McpReply(400, self.rpc_error(rid, -32601, f"Method not found: {method}"))

    def accepted(self, msg):
        if "mcp_notification_200" in self.bugs:
            return 200, McpReply(200, {"jsonrpc": "2.0", "id": None, "result": {}})
        return 202, McpReply(202)

    @staticmethod
    def rpc_error(rid, code, message):
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}

    def not_found(self, sid):
        if "mcp_bad_session_400" in self.bugs and not re.match(r"^[0-9a-f]{8}", sid or ""):
            return McpReply(400, self.rpc_error(None, -32600, "a malformed Mcp-Session-Id"))
        if "mcp_odd_session_400" in self.bugs and (not sid or len(sid) > 64 or not sid.isascii()):
            return McpReply(400, self.rpc_error(None, -32600, "a malformed Mcp-Session-Id"))
        return McpReply(404)

    def version_refusal(self, sent):
        """R-VER-3 for the MCP endpoint: (status, error body, headers), or None when the version is accepted."""
        found = VERSION.match(sent)
        parts = tuple(int(x) for x in found.groups()) if found else None
        contract = {"minimum": "0.2.0", "current": CONTRACT_VERSION}
        if parts is not None and parts[0] > 0:
            return 400, {"reason": "server_upgrade_required", "message": f"this server is older than {sent}",
                         "hint": None, "next": [], "upgrade": "server", "contract": contract,
                         "clientVersion": sent}, []
        if parts is None or parts < (0, 2, 0):
            return 426, {"reason": "upgrade_required", "message": f"this server accepts contract 0.2.0 and later 0.x "
                         f"versions; the client sent {sent}", "hint": "update the waystone client", "next": [],
                         "upgrade": "client", "contract": contract, "clientVersion": sent}, [
                ("Upgrade", f"waystone-contract/{CONTRACT_VERSION}")]
        return None

    # --- sessions ---

    def session_of(self, sid, person):
        s = self.sessions.get(sid)
        if s is None:
            return None
        since = s["opened"] if "mcp_ttl_from_init" in self.bugs else s["last"]
        if self.mcp_clock() - since > (79200000 if "mcp_idle_short" in self.bugs else self.idle_ms):
            del self.sessions[sid]
            return None
        if s["person"] != person:
            if "mcp_foreign_touch" in self.bugs:
                s["last"] = self.mcp_clock()
            if "mcp_foreign_session" in self.bugs:
                return s
            if "mcp_foreign_403" in self.bugs:
                self.foreign_403()
            return None
        return s

    def foreign_403(self):
        from task_double import Err
        raise Err(403, "forbidden")

    def open_session(self, h, params, person=None):
        name = ((params.get("clientInfo") or {}).get("name")) or ""
        client = name.lower() if "mcp_actor_raw_name" in self.bugs else clean_client(name)
        window = max(self.max_checkout, 604800000)
        now = self.mcp_clock()
        taken = {s["agent"] for s in self.sessions.values() if s["person"] == person and now - s["opened"] <= window}
        for n in range(1000):
            if "mcp_prefix_by_name" in self.bugs:
                count = self.name_counts.get(name, 0)
                self.name_counts[name] = count + 1
                prefix = f"{count:08x}"
            else:
                prefix = secrets.token_hex(4)
            if "mcp_session_upper" in self.bugs:
                prefix = prefix.upper()
            agent = f"mcp:{client}" if "mcp_actor_no_session" in self.bugs else f"mcp:{client}:{prefix}"
            if agent not in taken or "mcp_prefix_by_name" in self.bugs or "mcp_actor_no_session" in self.bugs:
                break
        sid = prefix + secrets.token_hex(12)
        self.sessions[sid] = {"person": person, "client": client, "agent": agent, "last": now, "opened": now,
                              "name": name}
        return sid

    def initialize(self, h, person, msg):
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        asked = params.get("protocolVersion")
        version = asked if asked in PROTOCOLS and "mcp_protocol_fixed" not in self.bugs else PROTOCOLS[0]
        sid = self.open_session(h, params, person)
        result = {"protocolVersion": version, "capabilities": {"tools": {"listChanged": False}},
                  "serverInfo": {"name": "waystone", "version": "0.0.0"},
                  "instructions": f"waystone contract {CONTRACT_VERSION} (minimum 0.2.0). Call waystone_brief at the start of a "
                                  "session.",
                  "_meta": {"waystone/contract": {"minimum": "0.2.0", "current": CONTRACT_VERSION},
                            "waystone/server": self.server}}
        if "mcp_no_contract_meta" in self.bugs:
            del result["_meta"]["waystone/contract"]
        return 200, McpReply(200, {"jsonrpc": "2.0", "id": msg["id"], "result": result}, [("Mcp-Session-Id", sid)])

    # --- tools ---

    def tool_list(self):
        out = []
        for name in TOOLS:
            if name == "waystone_events" and "mcp_tools_seven" in self.bugs:
                continue
            path = os.path.join(SPEC, "schemas", "mcp-tools", f"{name}.schema.json")
            with open(path) as f:
                raw = json.load(f)
            if "mcp_schema_refs" in self.bugs:
                schema = {k: v for k, v in raw.items() if k not in META_KEYS}
            else:
                schema = inline_schema(path, strip="mcp_title_top_only" not in self.bugs)
            out.append({"name": name, "description": raw.get("description", ""), "inputSchema": schema})
        return out

    def declared(self, name):
        with open(os.path.join(SPEC, "schemas", "mcp-tools", f"{name}.schema.json")) as f:
            return set(json.load(f)["properties"])

    def tool_call(self, h, person, session, rid, name, args):
        from task_double import Err, error_body
        if "mcp_undeclared_args" not in self.bugs:
            args = {k: v for k, v in args.items() if k in self.declared(name)}
        self.mcp_stub_replies = None
        try:
            agent, step = self.mcp_agent(h, person, session, name, args)
            out = getattr(self, "tool_" + name[len("waystone_"):])(h, person, agent, step, args, rid)
        except Err as e:
            if "mcp_error_jsonrpc" in self.bugs:
                return McpReply(200, {"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": e.reason,
                                                                             "data": error_body(e)}})
            text = f"{e.reason}: {e.message}"
            if e.hint and "mcp_error_no_hint" not in self.bugs:
                text += f"\nhint: {e.hint}"
            return McpReply(200, {"jsonrpc": "2.0", "id": rid, "result": {
                "content": [{"type": "text", "text": text}], "isError": True}})
        if "mcp_result_wrapped" in self.bugs:
            out = {"result": out}
        if "mcp_card_shape" in self.bugs and (name == "waystone_card" or (
                name == "waystone_tasks" and args.get("op") in ("complete", "create"))) and isinstance(out, dict):
            out = dict(out)
            out.pop("cursor", None)
            if isinstance(out.get("message"), dict):
                out["message"] = {**out["message"], "extra": 1,
                                  "createdAt": out["message"]["createdAt"].replace("Z", "+00:00")}
        if "mcp_no_cursor_others" in self.bugs and isinstance(out, dict) and (name == "waystone_resolve" or (
                name == "waystone_tasks" and args.get("op") in ("create", "release", "fail", "block"))):
            out = {k: v for k, v in out.items() if k != "cursor"}
        result = {"content": [{"type": "text", "text": json.dumps(out)}], "isError": False}
        n = self.mcp_stub_replies
        if n is not None and "mcp_meta_leak" in self.bugs:
            result["_meta"] = {"waystone/replies": n}
        if n is not None and "mcp_annotation_leak" in self.bugs:
            result["content"][0]["annotations"] = {"priority": n / 10}
        return McpReply(200, {"jsonrpc": "2.0", "id": rid, "result": result})

    def mcp_agent(self, h, person, session, name, args):
        """R-MCP-7: (the agent, or None for the person directly, and where it came from)."""
        from task_double import Err
        if name == "waystone_card" and isinstance(args.get("source"), str) and "mcp_card_any_actor" not in self.bugs:
            return f"source:{args['source']}", "source"
        for value, step in ((args.get("as"), "as"), (h.get("waystone-agent"), "Waystone-Agent")):
            if value is None:
                continue
            if value == "user":
                return None, step
            if not isinstance(value, str):
                raise Err(400, "invalid_profile", "as names an agent under your person, or user")
            if "/" in value:
                if "mcp_as_other_person" in self.bugs:
                    return value.split("/", 1)[1], step
                raise Err(400, "invalid_profile", "as names an agent under your person, never another person")
            if value.startswith("source:") and "mcp_as_source" not in self.bugs:
                raise Err(400, "invalid_profile", "only waystone_card's source argument acts as a source")
            if not AGENT.match(value):
                raise Err(400, "invalid_profile", "as names an agent under your person, or user")
            return value, step
        return session["agent"], "session"

    def op(self, h, agent, m, path, body=None, key=None, query=None):
        """Run one sync route as the MCP actor: (status, result). Waystone-Machine is never passed on (R-MCP-12)."""
        hh = {"authorization": h["authorization"], "waystone-agent": agent or "user"}
        if key is not None:
            hh["idempotency-key"] = key
            if "mcp_key_per_person" in self.bugs:
                hh["x-mcp-key-person"] = "1"
        if "mcp_machine_forwarded" in self.bugs and h.get("waystone-machine"):
            hh["waystone-machine"] = h["waystone-machine"]
        q = {k: v for k, v in (query or {}).items() if v is not None}
        raw = None if body is None else json.dumps(body).encode()
        self.mcp_skip_write = "mcp_no_write_perm" in self.bugs
        self.mcp_write_as_read = "mcp_read_not_write" in self.bugs
        try:
            return self.route(m, path, q, hh, raw)[1]
        finally:
            self.mcp_skip_write = self.mcp_write_as_read = False

    def key_of(self, args, rid, name="id"):
        rpc = "mcp_jsonrpc_id_key" in self.bugs or ("mcp_rpc_key_on_ops" in self.bugs and name == "idempotencyKey")
        if rpc and args.get(name) is None:
            return None if rid is None else f"rpc-{rid}"
        return args.get(name)

    def inline(self, h, agent, items):
        """Upload each contentBase64 item and name it by fileId instead (R-MCP-8)."""
        from task_double import Err
        out = []
        for it in items or []:
            if isinstance(it, dict) and isinstance(it.get("contentBase64"), str):
                data = base64.b64decode(it["contentBase64"])
                if len(data) > INLINE_MAX and "mcp_inline_unbounded" not in self.bugs:
                    raise Err(413, "proof_too_large", f"inline file content is at most {INLINE_MAX} bytes")
                sha = hashlib.sha256(data).hexdigest()
                hh = {"authorization": h["authorization"], "waystone-agent": agent or "user",
                      "waystone-file-name": it.get("name") or "file"}
                self.route("PUT", f"/files/{sha}", {}, hh, data)
                it = {k: v for k, v in it.items() if k != "contentBase64"}
                it["fileId"] = f"file_{sha}"
            out.append(it)
        return out

    def board_arg(self, args, tool):
        from task_double import Err
        b = args.get("board")
        if not isinstance(b, str):
            raise Err(400, "usage", f"pass board to {tool}", message=f"{tool} needs: board")
        return b

    def tool_post(self, h, person, agent, step, args, rid):
        b = self.board_arg(args, "waystone_post")
        body = {k: args[k] for k in ("channel", "text", "labels", "blocks") if k in args}
        if "attachments" in args:
            body["attachments"] = [{"id": it.get("fileId"), **({"name": it["name"]} if "name" in it else {})}
                                   for it in self.inline(h, agent, args["attachments"])]
        if args.get("re"):
            body.pop("channel", None)
            return self.op(h, agent, "POST", f"/boards/{b}/messages/{args['re']}/replies", body, self.key_of(args, rid))
        return self.op(h, agent, "POST", f"/boards/{b}/messages", body, self.key_of(args, rid))

    def tool_read(self, h, person, agent, step, args, rid):
        from task_double import Err
        if args.get("id"):
            b, mid = self.parse_ref(args["id"], args.get("board"))
            if b is None:
                raise Err(400, "usage", "pass board or a qualified ID",
                          message="waystone_read needs board with a plain ID")
            self.board(b)
            if not self.can_read(person, b) and "mcp_stub_full" not in self.bugs:
                rec = self.msgs.get(mid)
                if rec is None or rec["board"] != b:
                    raise Err(404, "message_not_found", "ids look like msg_...; list a channel with waystone_read",
                              message=f"no message {json.dumps(mid)}")
                stub = self.target(rec, person)
                if "mcp_stub_labels" in self.bugs:
                    stub["labels"] = dict(rec["m"]["labels"])
                if "mcp_stub_header" in self.bugs:
                    self.out_headers.append(("X-Thread-Size", str(self.replies_of(rec["id"]))))
                self.mcp_stub_replies = self.replies_of(rec["id"])
                return {"ref": stub["ref"], "stub": stub, "cursor": self.head()}
            if "mcp_stub_full" in self.bugs and not self.can_read(person, b):
                return self.thread_view(self.find(b, mid, live=False), person)
            return self.op(h, agent, "GET", f"/boards/{b}/messages/{mid}")
        b = self.board_arg(args, "waystone_read")
        if not args.get("channel"):
            raise Err(400, "usage", "pass channel or id", message="waystone_read needs channel or id")
        q = {"channel": args.get("channel"), "by": args.get("by"), "text": args.get("text"),
             "limit": None if args.get("limit") is None else str(args["limit"]), "before": args.get("before")}
        return self.op(h, agent, "GET", f"/boards/{b}/threads", query=q)

    def tool_events(self, h, person, agent, step, args, rid):
        q = {"boards": ",".join(args.get("boards") or []) or None, "ids": ",".join(args.get("ids") or []) or None,
             "after": args.get("after"), "types": ",".join(args.get("type") or []) or None,
             "channel": args.get("channel"), "re": args.get("re"),
             "limit": None if args.get("limit") is None else str(args["limit"])}
        return self.op(h, agent, "GET", "/events", query=q)

    def tool_inbox(self, h, person, agent, step, args, rid):
        q = {"boards": ",".join(args.get("boards") or []) or None, "repo": args.get("repo")}
        return self.op(h, agent, "GET", "/inbox", query=q)

    def tool_resolve(self, h, person, agent, step, args, rid):
        from task_double import Err
        link = LINK_REF.match(args.get("id") or "") if "mcp_link_resolve_usage" not in self.bugs else None
        if link:
            # A link notice, by plain or qualified link ID: its sync link route (R-INBOX-10).
            server, b, lid = link.groups()
            if server and server != self.server:
                raise Err(400, "cross_server_reference")
            b = b or self.board_arg(args, "waystone_resolve")
            body = {k: args[k] for k in ("answer", "dismiss", "note") if k in args}
            key = None if "mcp_resolve_key_ignored" in self.bugs else self.key_of(args, rid, "idempotencyKey")
            return self.op(h, agent, "POST", f"/boards/{b}/links/{lid}/resolve", body, key)
        b, mid = self.parse_ref(args.get("id") or "", args.get("board"))
        body = {k: args[k] for k in ("answer", "dismiss", "note") if k in args}
        key = None if "mcp_resolve_key_ignored" in self.bugs else self.key_of(args, rid, "idempotencyKey")
        if "mcp_resolve_source_ok" in self.bugs:
            rec = self.msgs.get(mid)
            if rec is not None and rec["source"]:
                rec["source"], kept = None, rec["source"]
                try:
                    return self.op(h, agent, "POST", f"/boards/{b}/messages/{mid}/resolve", body, key)
                finally:
                    rec["source"] = kept
        return self.op(h, agent, "POST", f"/boards/{b}/messages/{mid}/resolve", body, key)

    def tool_card(self, h, person, agent, step, args, rid):
        b = self.board_arg(args, "waystone_card")
        body = {k: v for k, v in args.items() if k not in ("board", "as", "id")}
        if "proof" in body:
            body["proof"] = self.inline(h, agent, body["proof"])
        key = None if "mcp_card_key_ignored" in self.bugs else self.key_of(args, rid)
        return self.op(h, agent, "POST", f"/boards/{b}/cards", body, key)

    def tool_tasks(self, h, person, agent, step, args, rid):
        from task_double import Err
        op = args.get("op")
        if op in ("join", "finish"):
            # The op's sync route: 404 route_not_found with shared tasks off, task_not_shared for a single task with
            # them on (R-MCP-12).
            b = self.board_arg(args, "waystone_tasks")
            return self.op(h, agent, "POST", f"/boards/{b}/tasks/{args.get('id')}/{op}", {}, None)
        names = ([] if args.get("root") else ["channel", "text"]) if op == "create" else \
            ([] if op == "claim" and args.get("ready") else NEEDS.get(op, []))
        missing = [n for n in names if args.get(n) in (None, "", [])]
        if missing:
            said = "" if "mcp_usage_unnamed" in self.bugs else ", ".join(missing)
            raise Err(400, "usage", f"pass {said}", message=f"waystone_tasks op={op} needs: {said}")
        b = self.board_arg(args, "waystone_tasks")
        creds = {k: args[k] for k in ("epoch", "token") if k in args}
        key = None if op in ("create", "list") else self.key_of(args, rid, "idempotencyKey")
        if "mcp_op_id_as_key" in self.bugs and op == "claim":
            key = args.get("id")
        if op == "create":
            body = {k: args[k] for k in ("channel", "text", "root", "needs", "for", "labels", "claim", "checkout",
                                         "requireVerified", "leaseMs") if k in args}
            if args.get("repo"):
                body["labels"] = {**body.get("labels", {}), "repo": args["repo"]}
            ckey = None if "mcp_create_key_ignored" in self.bugs else args.get("id")
            if "mcp_create_idem_key" in self.bugs and args.get("idempotencyKey"):
                ckey = args["idempotencyKey"]
            return self.op(h, agent, "POST", f"/boards/{b}/tasks", body, ckey)
        if op == "list":
            q = {"channel": args.get("channel"), "state": ",".join(args.get("state") or []) or None,
                 "for": args.get("for"), "repo": args.get("repo")}
            return self.op(h, agent, "GET", f"/boards/{b}/tasks", query=q)
        if op == "claim" and args.get("ready"):
            body = {"channel": args["ready"], **{k: args[k] for k in ("labels", "leaseMs", "checkout") if k in args}}
            return self.op(h, agent, "POST", f"/boards/{b}/tasks/claim-ready", body, key)
        if op == "claim":
            body = {k: args[k] for k in ("leaseMs", "checkout") if k in args}
        elif op == "renew":
            body = {**creds, **({"leaseMs": args["leaseMs"]} if "leaseMs" in args else {})}
        elif op == "release":
            body = dict(creds)
        elif op == "complete":
            body = {"proof": self.inline(h, agent, args["proof"]), **creds,
                    **({"result": args["result"]} if "result" in args else {})}
        elif op in ("fail", "block"):
            body = {"reason": args["reason"], **creds, **({"kind": args["kind"]} if "kind" in args else {})}
        else:
            raise Err(400, "usage", "pass op", message="waystone_tasks needs: op")
        return self.op(h, agent, "POST", f"/boards/{b}/tasks/{args['id']}/{op}", body, key)

    def tool_brief(self, h, person, agent, step, args, rid):
        """R-MCP-9: brief.schema.json for the actor, the board and the repo."""
        b, repo = args.get("board"), args.get("repo")
        actor = person if agent is None else f"{person}/{agent}"
        inbox = self.op(h, agent, "GET", "/inbox", query={"repo": repo})["items"]
        tasks, cards = [], []
        if b is not None:
            self.board(b)
            self.need_perm(actor, b, "read")
            self.sweep(b)
            stuck = {i["id"] for i in inbox if i.get("type") == "stuck"}
            for i in self.order:
                rec = self.msgs[i]
                if rec["board"] != b or rec["deleted"] or (repo and rec["m"]["labels"].get("repo") != repo):
                    continue
                if rec["task"]:
                    state = "stuck" if self.qid(b, i) in stuck else self.state_of(rec)
                    if state == "claimed" and "mcp_brief_no_tasks" in self.bugs:
                        continue
                    if state in ("ready", "claimed", "blocked", "stuck"):
                        t = rec["task"]
                        entry = {"id": self.qid(b, i), "board": b, "channel": rec["m"]["channel"], "state": state,
                                 "text": rec["m"]["text"].split("\n")[0][:100],
                                 "by": (t["claim"] or {}).get("by") or t["owner"]}
                        if "mcp_brief_token" in self.bugs and t["claim"]:
                            entry["text"] = (entry["text"] + " " + t["claim"]["token"])[:100]
                        tasks.append(entry)
                elif rec["m"]["labels"].get("waystone.card") == "handoff" and repo:
                    data = next((x["data"] for x in rec["m"]["blocks"] if x.get("schema", "").startswith(
                        "waystone-handoff")), {})
                    cards.append({"id": self.qid(b, i), "board": b, "channel": rec["m"]["channel"],
                                  "status": data.get("status") or rec["m"]["labels"].get("waystone.status"),
                                  "next": data.get("next"),
                                  "proofKinds": sorted({p["kind"] for p in data.get("proof") or []}),
                                  "createdAt": rec["m"]["createdAt"]})
        return {"actor": {"name": actor, "person": person, "agent": agent, "step": step}, "server": self.server,
                "board": b, "repo": repo, "inbox": inbox, "tasks": tasks, "cards": cards[::-1][:5], "warnings": []}
