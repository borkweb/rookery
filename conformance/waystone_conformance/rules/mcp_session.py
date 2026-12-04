"""MCP rule tests: the transport, the handshake, sessions and who owns them, the envelope's errors, authentication, idle
lifetime and the contract header (R-MCP-1, R-MCP-2, R-MCP-3, R-MCP-6, R-MCP-11, R-MCP-13, R-VER-11)."""
import json
import re
import secrets

from .core_ids import MCP_HEADERS
from .kit import Stop, mid, rule
from .messages_file import differences, headers_of, same_but_id

AREA = "mcp"
PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26")
DAY = 86400000


def init_body(client="Fancy Client 2", version="2025-06-18", rid=1):
    return {"jsonrpc": "2.0", "id": rid, "method": "initialize",
            "params": {"protocolVersion": version, "capabilities": {},
                       "clientInfo": {"name": client, "version": "1.0"}}}


class Mcp:
    """One MCP session: initialize (which must succeed, so that a later 404 cannot come from a server without /mcp),
    then notifications/initialized."""

    def __init__(self, r, who="alice", client="Fancy Client 2", headers=None):
        self.r, self.who, self.headers, self.rid = r, who, dict(headers or {}), 1
        a = r.need(self.send(init_body(client), session=False), 200, what=f"{who}'s MCP initialize")
        self.sid = a.header("Mcp-Session-Id")
        if not r.true(isinstance(self.sid, str) and self.sid, f"{who}'s MCP initialize: no Mcp-Session-Id"):
            raise Stop()
        self.init = a
        r.need(self.send({"jsonrpc": "2.0", "method": "notifications/initialized"}), 202,
               what="MCP notifications/initialized")

    @property
    def s8(self):
        return self.sid[:8]

    def send(self, body=None, session=True, who=None, sid=None, raw=None, method="POST", extra=None):
        h = {**MCP_HEADERS, **self.headers, **(extra or {})}
        if session:
            h["Mcp-Session-Id"] = sid if sid is not None else self.sid
        kw = {"raw": raw} if raw is not None else ({"body": body} if body is not None else {})
        return self.r.call(method, "/mcp", who=who or self.who, version=None, headers=h, check_request=False, **kw)

    def request(self, method, params=None, expect=200, **kw):
        self.rid += 1
        body = {"jsonrpc": "2.0", "id": self.rid, "method": method}
        if params is not None:
            body["params"] = params
        a = self.send(body, **kw)
        if expect is not None:
            self.r.need(a, expect, what=f"MCP {method}")
        return a

    def tool(self, name, arguments, rid=None, **kw):
        """A tools/call: (isError, the parsed JSON of a success or the text of an error). Stops when the answer is
        not a tool result."""
        if rid is not None:
            self.rid = rid - 1
        a = self.request("tools/call", {"name": name, "arguments": arguments}, **kw)
        self.last = a
        got = tool_result(self.r, a, name)
        if not got[0]:
            sync_shape(self.r, name, arguments, got[1])
        return got


def sync_route(name, args):
    """The sync route that a write tool runs (R-MCP-12), as (method, path), or None for a tool that writes nothing."""
    b, x = "b", "x"
    if name == "waystone_post":
        return "POST", f"/boards/{b}/messages/{x}/replies" if args.get("re") else f"/boards/{b}/messages"
    if name == "waystone_card":
        return "POST", f"/boards/{b}/cards"
    if name == "waystone_resolve":
        # A plain or qualified ID: its last part names a link notice or a message.
        last = str(args.get("id", "")).rsplit(":", 1)[-1]
        return "POST", f"/boards/{b}/links/{x}/resolve" if last.startswith("lnk_") else \
            f"/boards/{b}/messages/{x}/resolve"
    if name == "waystone_tasks":
        op = args.get("op")
        if op == "create":
            return "POST", f"/boards/{b}/tasks"
        if op == "list":
            return "GET", f"/boards/{b}/tasks"
        if op == "claim" and args.get("ready"):
            return "POST", f"/boards/{b}/tasks/claim-ready"
        return "POST", f"/boards/{b}/tasks/{x}/{op}"
    return None


def sync_shape(r, name, args, result):
    """A write tool's result is the sync API's JSON (R-MCP-5): it must validate against a 2xx response schema that
    sync.yaml declares for the tool's sync route. A route the contract does not declare is a problem, so no op goes
    unchecked."""
    route = sync_route(name, args)
    if route is None:
        return
    method, path = route
    found = r.spec.openapi.operation(method, path)
    if found is None:
        r.fail(f"{name}'s result: no sync route {method} {path} in the contract")
        return
    errors = []
    for status in sorted(k for k in found[3].get("responses", {}) if k.startswith("2")):
        d = r.spec.openapi.response(method, path, int(status))
        if d is None or d.kind != "schema":
            continue
        said = r.spec.errors_for(d.schema, result)
        if not said:
            return
        errors.append(f"{d.where}: {said[0][:200]}")
    r.fail(f"{name}'s result matches no 2xx answer of its sync route: " + "; ".join(errors))


def tool_result(r, a, name):
    result = (a.body or {}).get("result") if isinstance(a.body, dict) else None
    content = (result or {}).get("content") or []
    if not r.true(isinstance(result, dict) and len(content) == 1 and isinstance(content[0].get("text"), str),
                  f"{name}: not a tool result with one text item: {json.dumps(a.body)[:200]}"):
        raise Stop()
    text = content[0]["text"]
    if result.get("isError"):
        return True, text
    try:
        parsed = json.loads(text)
    except ValueError:
        r.fail(f"{name}: a success whose text is not JSON: {text[:120]!r}")
        raise Stop() from None
    # The result is the sync API's JSON (R-MCP-5), so it gets the record checks that a sync answer gets.
    r.problems += [f"{name}'s result: {p}" for p in r.check(parsed)]
    return False, parsed


def ok(r, got, what):
    """The parsed result of a tool call that must succeed."""
    err, out = got
    if not r.true(not err, f"{what}: an error: {str(out)[:200]}"):
        raise Stop()
    return out


def failed(r, got, reason, what):
    err, out = got
    if r.true(err, f"{what}: a success, expected {reason}: {json.dumps(out)[:160]}"):
        r.true(str(out).startswith(f"{reason}: "), f"{what}: {str(out)[:160]!r}, expected {reason}: ...")


def rpc_error(r, a, status, code, what, null_id=False):
    if r.expect(a, status, what=what):
        err = (a.body or {}).get("error") if isinstance(a.body, dict) else None
        r.eq((err or {}).get("code"), code, f"{what}: error.code")
        if null_id:
            r.true(isinstance(a.body, dict) and "id" in a.body and a.body["id"] is None,
                   f"{what}: id is {(a.body or {}).get('id', 'absent')!r}, not null")


def same_answers(r, theirs, sid, others, what):
    """D-42: an answer about a session another person owns, against answers about sessions nobody opened (two about one
    unknown ID and one about another), each with its own session ID masked."""
    found = differences(same_but_id(theirs.body, sid), *(same_but_id(a.body, s) for a, s in others))
    found += [f"header {x}" for x in differences(headers_of(theirs, sid), *(headers_of(a, s) for a, s in others))]
    found += [] if len({theirs.status, *(a.status for a, _ in others)}) == 1 else [
        f"status {theirs.status} against {[a.status for a, _ in others]}"]
    r.true(not found, f"{what}, session IDs masked: " + "; ".join(found))


@rule("R-MCP-1 the MCP endpoint takes one JSON-RPC message per POST; a notification or a client response gets 202 "
      "with no body, and GET gets 405", area=AREA)
def mcp_1(r):
    r.reset()
    s = Mcp(r)
    a = s.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
    if r.expect(a, 202, what="notifications/initialized"):
        r.eq(a.resp.body, b"", "the 202's body")
    a = s.send({"jsonrpc": "2.0", "id": 99, "result": {}})
    if r.expect(a, 202, what="a client response"):
        r.eq(a.resp.body, b"", "the client response's 202 body")
    r.expect(s.send(method="GET", session=True), 405, what="GET /mcp")
    a = s.request("ping")
    r.true((a.header("Content-Type") or "").startswith("application/json"),
           f"ping's Content-Type: {a.header('Content-Type')!r}")


@rule("R-MCP-2 initialize echoes a supported protocolVersion, else 2025-11-25, issues a session, and checks a present "
      "Mcp-Session-Id", area=AREA)
def mcp_2(r):
    r.reset()
    s = Mcp(r)
    for version in PROTOCOLS + ("1999-01-01",):
        a = s.send(init_body(version=version), session=False)
        if r.expect(a, 200, what=f"initialize with {version}"):
            got = a.at("result")
            r.eq(got.get("protocolVersion"), version if version in PROTOCOLS else "2025-11-25",
                 f"the protocolVersion for {version}")
            r.eq([got.get("capabilities"), (got.get("serverInfo") or {}).get("name")],
                 [{"tools": {"listChanged": False}}, "waystone"], f"the capabilities and server name for {version}")
            r.true(a.header("Mcp-Session-Id"), f"initialize with {version}: no Mcp-Session-Id")
    r.expect(s.send(init_body(), sid="nope"), 404, what="initialize with Mcp-Session-Id: nope")
    r.expect(s.send(init_body(), session=False), 200, what="the same initialize without the header")


@rule("R-MCP-3 every request after initialize carries its session, which belongs to the person who opened it; session "
      "IDs start with 8 random lower-case hex characters, and no two of a person's sessions share an actor", area=AREA)
def mcp_3(r):
    r.reset()
    s = Mcp(r)
    r.expect(s.request("tools/list", session=False, expect=None), 400, what="tools/list without Mcp-Session-Id")
    r.expect(s.request("tools/list", sid="nope", expect=None), 404, what="tools/list with Mcp-Session-Id: nope")
    r.expect(s.request("tools/list", sid="NOT-HEX", expect=None), 404, what="tools/list with Mcp-Session-Id: NOT-HEX")
    for what, sid in (("an empty Mcp-Session-Id", ""), ("an Mcp-Session-Id of 300 characters", "a" * 300),
                      ("Mcp-Session-Id: café", "café")):
        r.expect(s.request("tools/list", sid=sid, expect=None), 404, what=f"tools/list with {what}")
    for version, status in (("1999-01-01", 400), ("2025-06-18", 200)):
        r.expect(s.request("tools/list", extra={"MCP-Protocol-Version": version}, expect=None), status,
                 what=f"tools/list with MCP-Protocol-Version: {version}")

    def foreign():
        head = r.head()
        post = {"board": "alpha", "channel": "m3", "text": "bob's post through alice's session"}
        for what, send in (("tools/list", lambda sid: s.request("tools/list", sid=sid, who="bob", expect=None)),
                           ("a waystone_post call", lambda sid: s.request(
                               "tools/call", {"name": "waystone_post", "arguments": post}, sid=sid, who="bob",
                               expect=None)),
                           ("ping", lambda sid: s.request("ping", sid=sid, who="bob", expect=None)),
                           ("notifications/initialized", lambda sid: s.send(
                               {"jsonrpc": "2.0", "method": "notifications/initialized"}, sid=sid, who="bob")),
                           ("DELETE /mcp", lambda sid: s.send(method="DELETE", sid=sid, who="bob"))):
            theirs = send(s.sid)
            r.expect(theirs, 404, what=f"bob's {what} with alice's session")
            unknown, other = s.sid[:8] + secrets.token_hex(12), secrets.token_hex(16)
            others = [(send(unknown), unknown), (send(unknown), unknown), (send(other), other)]
            same_answers(r, theirs, s.sid, others,
                         f"bob's {what} with alice's session against his with sessions nobody opened")
        r.eq(r.head(), head, "the head after bob's requests")
        r.expect(s.request("tools/list", expect=None), 200, what="alice's next call in her session")
    r.part("another person's token", foreign)

    def prefixes():
        r.reset()
        sessions = [Mcp(r, client="Fancy Client") for _ in range(20)]
        sessions += [Mcp(r, client=("Fancy Client", "fancy-client")[n % 2]) for n in range(10)]
        heads = [x.s8 for x in sessions]
        bad = [h for h in heads if not re.match(r"^[0-9a-f]{8}$", h)]
        r.true(not bad, f"session IDs that do not start with 8 lower-case hex characters: {bad[:3]}")
        r.eq(len(set(heads)), len(heads), "the number of distinct first 8 characters among 30 sessions")
        by = [ok(r, x.tool("waystone_post", {"board": "alpha", "channel": "m3/p", "text": "x"}), "post")
              .get("message", {}).get("by") for x in sessions[-2:]]
        r.true(len(set(by)) == 2, f"the actors of the last two sessions, one per name: {by}")
    r.part("session prefixes", prefixes)

    def kept():
        # bob's request with alice's session leaves it as it was, so it does not keep the session alive.
        r.reset(mcpSessionIdleMs=DAY)
        a = Mcp(r)
        r.advance(DAY - 3600000)
        r.expect(a.request("tools/list", who="bob", expect=None), 404, what="bob's tools/list after 23 hours")
        r.advance(3600001)
        r.expect(a.request("tools/list", expect=None), 404, what="alice's tools/list after a day and a millisecond")
    r.part("another person's request leaves the session idle", kept)


@rule("R-MCP-6 a body that is not I-JSON gets -32700 with id null, a bad message -32600, an unknown method -32601; "
      "ping answers {}; a present session is checked before the body", area=AREA)
def mcp_6(r):
    r.reset()
    s = Mcp(r)
    head = r.head()
    rpc_error(r, s.send(raw="{not json"), 400, -32700, "{not json", null_id=True)
    r.expect(s.send(raw="{not json", sid="nope"), 404, what="{not json with Mcp-Session-Id: nope")
    rpc_error(r, s.request("no/such", expect=None), 400, -32601, "the method no/such")
    a = s.request("ping")
    r.eq((a.body or {}).get("result"), {}, "ping's result")
    rpc_error(r, s.send(raw='{"jsonrpc":"2.0","id":7,"method":"ping","n":1e400}'), 400, -32700,
              "a ping with 1e400", null_id=True)
    rpc_error(r, s.send(raw='{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"waystone_post",'
                            '"arguments":{"board":"alpha","channel":"j","text":"\\ud800"}}}'), 400, -32700,
              "a lone surrogate in a tool's arguments", null_id=True)
    rpc_error(r, s.send({"jsonrpc": "2.0", "id": 9}), 400, -32600, "a message with no method")
    r.eq(r.threads("alpha", channel="j").at("threads"), [], "the posts after the refused tool call")
    r.eq(r.head(), head, "the head after the refused requests")


@rule("R-MCP-11 the MCP endpoint answers a request without a valid token with HTTP 401 and a Bearer challenge",
      area=AREA)
def mcp_11(r):
    r.reset()
    s = Mcp(r)
    for what, kw in (("no token", {"who": None}), ("an unknown token", {"token": "nope-nope-nope-nope"})):
        a = r.call("POST", "/mcp", version=None, body=init_body(), headers=MCP_HEADERS, check_request=False, **kw)
        if r.expect(a, 401, what=f"initialize with {what}"):
            r.true((a.header("WWW-Authenticate") or "").lower().startswith("bearer"),
                   f"initialize with {what}: WWW-Authenticate is {a.header('WWW-Authenticate')!r}")
            r.eq(a.reason, "unauthenticated", f"initialize with {what}: the reason")
    a = r.call("POST", "/mcp", who=None, version=None, body={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
               headers={**MCP_HEADERS, "Mcp-Session-Id": s.sid}, check_request=False)
    r.expect(a, 401, what="tools/list in alice's session with no token")


@rule("R-MCP-13 a session lives while idle for mcpSessionIdleMs on the server clock; a new session continues a claim "
      "only with its credentials; waystone_tasks says so", area=AREA)
def mcp_13(r):
    r.reset(mcpSessionIdleMs=DAY)
    limits = r.need(r.get("/meta"), 200, what="meta").at("limits")
    idle, most = limits.get("mcpSessionIdleMs"), limits.get("maxLeaseMs")
    r.true(isinstance(idle, int) and isinstance(most, int) and idle >= most,
           f"meta's mcpSessionIdleMs {idle!r} against maxLeaseMs {most!r}")
    t = mid(r.task(channel="long", text="a day's work"))
    s = Mcp(r)
    claim = ok(r, s.tool("waystone_tasks", {"op": "claim", "board": "alpha", "id": t, "leaseMs": DAY}), "the claim")
    r.advance(23 * 3600000)
    ok(r, s.tool("waystone_tasks", {"op": "renew", "board": "alpha", "id": t}), "renew after 23 hours, same session")
    two = Mcp(r)
    failed(r, two.tool("waystone_tasks", {"op": "renew", "board": "alpha", "id": t}), "claim_not_held",
           "renew in a second session without credentials")
    ok(r, two.tool("waystone_tasks", {"op": "renew", "board": "alpha", "id": t, "epoch": claim.get("epoch"),
                                     "token": claim.get("token")}), "renew in the second session with the credentials")
    # Idle time counts from the session's last request: 46 hours old but 23 idle, it lives.
    r.advance(23 * 3600000)
    r.expect(s.request("tools/list", expect=None), 200, what="the first session 23 hours after its renew")
    r.advance(DAY + 1)
    r.expect(s.request("tools/list", expect=None), 404, what="the first session after a day and a millisecond idle")
    three = Mcp(r)
    listed = {x.get("name"): x for x in three.request("tools/list").at("result", "tools")}
    said = (listed.get("waystone_tasks") or {}).get("description") or ""
    r.true("epoch" in said and "token" in said, f"waystone_tasks' description names no epoch or token: {said[:120]!r}")


@rule("R-VER-11 the MCP endpoint checks Waystone-Contract only when it is sent; initialize carries the range; a refusal "
      "is the HTTP status of R-VER-3 with JSON-RPC error -32001", area=AREA)
def ver_11(r):
    r.reset()
    s = Mcp(r)
    result = s.init.at("result")
    r.eq((result.get("_meta") or {}).get("waystone/contract"), {"minimum": "0.2.0", "current": r.version},
         "initialize's _meta waystone/contract")
    r.true(f"waystone contract {r.version}" in (result.get("instructions") or ""),
           f"initialize's instructions: {result.get('instructions')!r}")
    for sent, status, reason in (("0.0.1", 426, "upgrade_required"), ("abc", 426, "upgrade_required"),
                                 ("1.0.0", 400, "server_upgrade_required")):
        a = s.send(init_body(), session=False, extra={"Waystone-Contract": sent})
        if r.expect(a, status, what=f"initialize with Waystone-Contract {sent}"):
            err = (a.body or {}).get("error") or {}
            r.eq([err.get("code"), (err.get("data") or {}).get("reason")], [-32001, reason],
                 f"initialize with {sent}: error.code and data.reason")
            r.eq(a.header("Mcp-Session-Id"), None, f"initialize with {sent}: Mcp-Session-Id")
            if status == 426:
                r.true((a.header("Upgrade") or "").startswith("waystone-contract/"),
                       f"initialize with {sent}: Upgrade is {a.header('Upgrade')!r}")
    r.expect(s.send(init_body(), session=False, extra={"Waystone-Contract": r.version}), 200,
             what=f"initialize with Waystone-Contract {r.version}")
    r.expect(s.request("tools/list", session=False, expect=None), 400, what="tools/list without Mcp-Session-Id")
