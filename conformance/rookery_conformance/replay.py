"""The fixture replayer: items 1 to 10 of spec/README.md "Golden fixtures", for every key of fixture.schema.json.

A fixture is checked before it runs. A key that the replayer does not know stops the run (it would otherwise be ignored and
the fixture would pass for the wrong reason), and so does a fixture that breaks fixture.schema.json.
"""
import copy
import json
import re
import threading

from . import pointers as P
from .http import HttpError, JsonError, json_body, parse_json
from .spec import BASE, RAW_BODY

ROOT_KEYS = {"id", "title", "rules", "transport", "start", "steps"}
STEP_KEYS = {"name", "request", "requestSchema", "response", "responseSchema", "variable", "variableHeaders", "capture",
             "captureHeaders", "embeddedJson", "embeddedSchemas", "parallel", "outcomes", "match", "matchHeaders",
             "sameAs", "derive", "equalAcross", "note"}
REQUEST_KEYS = {"method", "path", "headers", "body"}
RESPONSE_KEYS = {"status", "headers", "absentHeaders", "body"}
SAME_AS_KEYS = {"step", "pointers", "headers"}
DERIVE_KEYS = {"from", "start", "end"}
OUTCOME_KEYS = {"count", "status", "reason", "replayed"}
# Keys that apply to one response. A parallel step checks its responses by outcome, so vet() refuses these on it.
PARALLEL_IGNORES = ("match", "embeddedJson", "embeddedSchemas", "sameAs")
TRANSPORTS = {"sync", "mcp"}
STARTS = {"test", "production"}

CONTROL_LITERAL = "test-control-token-0000000000001"
PROBE_LITERAL = "probe-token-000000000001"
TEST_CLOCK = "2030-01-01T00:00:00.000Z"
SHARED = "shared-tasks"
# The keys whose values are server-made IDs, cursors or tokens: two different recorded values there must stay different.
# Only these keys are checked, and only as whole values: a message or hint may name any value in any words.
ID_KEYS = {"id", "cursor", "ref", "token"}
# MCP tools (mcp.yaml x-rookery-tools) by what a call does. A read's cursor is a position, a write's names its event
# (R-MCP-5: a tool result is the JSON that the sync API returns). rookery_tasks writes except for op list.
MCP_READ_TOOLS = {"rookery_brief", "rookery_inbox", "rookery_read", "rookery_events"}
MCP_WRITE_TOOLS = {"rookery_post", "rookery_card", "rookery_resolve", "rookery_tasks"}
MCP_READ_OPS = {"rookery_tasks": {"list"}}


class FixtureError(Exception):
    """A fixture that the replayer cannot read. It stops the run before any test."""


def vet(spec, fx, name):
    """Every problem that stops this fixture from being replayed as written."""
    problems = [f"{name}: {e}" for e in spec.errors("fixture.schema.json", fx)]

    def unknown(where, obj, known):
        if isinstance(obj, dict):
            for k in obj:
                if k not in known:
                    problems.append(f"{name}: unknown key {k!r} in {where}")

    unknown("the fixture", fx, ROOT_KEYS)
    if fx.get("transport", "sync") not in TRANSPORTS:
        problems.append(f"{name}: unknown transport {fx.get('transport')!r}")
    if fx.get("start", "test") not in STARTS:
        problems.append(f"{name}: unknown start {fx.get('start')!r}")
    steps = fx.get("steps", [])
    for i, st in enumerate(steps):
        where = f"step {i}"
        unknown(where, st, STEP_KEYS)
        unknown(f"{where} request", st.get("request"), REQUEST_KEYS)
        unknown(f"{where} response", st.get("response"), RESPONSE_KEYS)
        unknown(f"{where} sameAs", st.get("sameAs"), SAME_AS_KEYS)
        for d in (st.get("derive") or {}).values():
            unknown(f"{where} derive", d, DERIVE_KEYS)
        for o in st.get("outcomes") or []:
            unknown(f"{where} outcomes", o, OUTCOME_KEYS)
        if ("outcomes" in st or "equalAcross" in st) and "parallel" not in st:
            problems.append(f"{name} {where}: outcomes and equalAcross need parallel")
        for k in PARALLEL_IGNORES:
            if "parallel" in st and k in st:
                problems.append(f"{name} {where}: {k} on a parallel step, which compares no single response")
        if "parallel" in st and "outcomes" not in st:
            problems.append(f"{name} {where}: parallel needs outcomes")
        if "parallel" in st and sum(o.get("count", 0) for o in st.get("outcomes", [])) != st["parallel"]:
            problems.append(f"{name} {where}: the outcome counts do not add up to parallel")
        same = st.get("sameAs")
        if same is not None and not 0 <= same.get("step", -1) < i:
            problems.append(f"{name} {where}: sameAs names step {same.get('step')}, which is not an earlier step")
        for ptr in list(st.get("embeddedSchemas") or {}):
            if ptr not in (st.get("embeddedJson") or []):
                problems.append(f"{name} {where}: embeddedSchemas names {ptr}, which is not in embeddedJson")
        rec_body = copy.deepcopy(st.get("response", {}).get("body"))
        if isinstance(rec_body, (dict, list)):
            try:
                rec_body, _ = parse_embedded(rec_body, st.get("embeddedJson", []), problems, f"{name} {where}: ")
            except Exception as e:  # noqa: BLE001
                problems.append(f"{name} {where}: embeddedJson: {e}")
        for cname, cap in (st.get("capture") or {}).items():
            if "*" in P.parse(cap):
                problems.append(f"{name} {where}: capture pointer {cap} has a * segment")
            elif not isinstance(rec_body, (dict, list)) or not P.expand(rec_body, cap):
                problems.append(f"{name} {where}: capture {cname} {cap} is not in the recorded body")
        for cname, h in (st.get("captureHeaders") or {}).items():
            if not any(k.lower() == h.lower() for k in (st.get("response", {}).get("headers") or {})):
                problems.append(f"{name} {where}: captureHeaders {cname} {h} is not in the recorded headers")
        captured = {n for s in steps[:i + 1] for n in list(s.get("capture") or {}) + list(s.get("captureHeaders") or {})}
        captured |= {n for s in steps[:i] for n in (s.get("derive") or {})}
        for dname, d in (st.get("derive") or {}).items():
            if isinstance(d, dict) and d.get("from") not in captured:
                problems.append(f"{name} {where}: derive {dname} from {d.get('from')!r}, which no step captured")
    if fx.get("start", "test") == "test":
        first = steps[0] if steps else {}
        req = first.get("request", {})
        body = req.get("body") if isinstance(req.get("body"), dict) else {}
        if req.get("method") != "POST" or req.get("path") != "/test/reset" or body.get("clock") != TEST_CLOCK:
            problems.append(f"{name}: a test-mode fixture must start with POST /test/reset and the clock {TEST_CLOCK}")
    return problems


# R-TEST-9: the race groups. The suite runs both probes before each fixture that races requests for one of them.
RACE_RULES = {"R-CLAIM-2", "R-CLAIM-7", "R-IDEM-6", "R-EVT-3", "R-LEASE-2", "R-EVT-10", "R-SHARE-11", "R-SHARE-12"}


def is_race(fx):
    """A fixture is a race test when it has a parallel step and cites a rule of a race group."""
    return any("parallel" in st for st in fx.get("steps", [])) and bool(RACE_RULES & set(fx.get("rules", [])))


def is_shared(fx):
    """A fixture shows shared tasks when it cites an R-SHARE rule."""
    return any(r.startswith("R-SHARE-") for r in fx.get("rules", []))


class Substitution:
    """Recorded literal to live value. One pass, longest literal first, so a literal never replaces inside a value that
    another literal just put there (README "Golden fixtures", items 1 and 8)."""

    def __init__(self, mapping=None):
        self.map = dict(mapping or {})
        self.ids = {}  # live server-made value (a capture, or an ID or cursor at a variable pointer) -> its recorded value
        self._rx = None

    def add(self, recorded, live):
        self.map[recorded] = live
        self._rx = None

    def text(self, s):
        if not self.map:
            return s
        if self._rx is None:
            keys = sorted((k for k in self.map if k), key=len, reverse=True)
            self._rx = re.compile("|".join(re.escape(k) for k in keys)) if keys else None
        if self._rx is None:
            return s
        return self._rx.sub(lambda m: self.map[m.group(0)], s)

    def apply(self, node):
        if isinstance(node, str):
            return self.text(node)
        if isinstance(node, list):
            return [self.apply(v) for v in node]
        if isinstance(node, dict):
            return {self.text(k): self.apply(v) for k, v in node.items()}
        return node


def json_equal(a, b):
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(json_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(json_equal(a[k], b[k]) for k in a)
    return type(a) is type(b) and a == b


def short(v, n=120):
    s = json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else repr(v)
    return s if len(s) <= n else s[:n] + "..."


def parse_embedded(body, ptrs, issues, label):
    """Parse the JSON strings at the embeddedJson pointers in place. Returns the parsed values by pointer."""
    out = {}
    for ptr in ptrs:
        found = P.expand(body, ptr)
        if not found:
            issues.append(f"{label}embeddedJson {ptr} is missing")
        for path, v in found:
            if not isinstance(v, str):
                issues.append(f"{label}embeddedJson {P.show(path)} is not a string")
                continue
            try:
                parsed = parse_json(v)
            except JsonError as e:
                issues.append(f"{label}embeddedJson {P.show(path)} is not JSON: {e}")
                continue
            if path:
                P.put(body, path, parsed)
            else:
                body = parsed
            out.setdefault(ptr, []).append(parsed)
    return body, out


class Live:
    """One live response, parsed: kept for sameAs."""

    def __init__(self, resp, body):
        self.resp = resp
        self.body = body


class Replayer:
    def __init__(self, spec, checker, clients, control_token=CONTROL_LITERAL, probe_token=PROBE_LITERAL,
                 without=(), hooks=None):
        """clients maps a start ('test', 'production') to its Client, or to None when that start is not available."""
        self.spec = spec
        self.checker = checker
        self.clients = clients
        self.tokens = Substitution({CONTROL_LITERAL: control_token, PROBE_LITERAL: probe_token})
        self.without = set(without)
        self.hooks = hooks or {}

    def prepare(self, fx):
        """The fixture with the run's tokens in place of the fixture literals."""
        return self.tokens.apply(fx)

    def run(self, fx):
        """Replay one fixture. Returns (status, issues, notes): status is PASS, FAIL or SKIP."""
        notes = []
        if SHARED in self.without and is_shared(fx):
            return "SKIP", [], notes
        start = fx.get("start", "test")
        client = self.clients.get(start)
        if client is None:
            return "FAIL", [f"start {start!r} needs {'--production-url' if start == 'production' else '--base-url'}"], notes
        fx = self.prepare(fx)
        subst = Substitution()
        recorded = {}  # capture name -> recorded literal
        lives = {}
        for i, st in enumerate(fx["steps"]):
            label = f"step {i} {st['name']!r}: "
            issues = []
            try:
                live = self.step(i, st, client, subst, recorded, lives, issues, notes, label)
            except HttpError as e:
                issues.append(f"{label}{e}")
                live = None
            if issues:
                return "FAIL", issues, notes
            lives[i] = live
        return "PASS", [], notes

    # -- one step ------------------------------------------------------------------------------------------------------

    def request_of(self, st, subst, issues, label):
        req = subst.apply(copy.deepcopy(st["request"]))
        req = self.hooks.get("request", lambda r: r)(req)
        headers = dict(req.get("headers") or {})
        body = None
        if "body" in req:
            schema = st.get("requestSchema")
            if schema == RAW_BODY:
                if not isinstance(req["body"], str):
                    issues.append(f"{label}a rawBody request body must be a string")
                    return None
                body = req["body"].encode("utf-8")
            else:
                if schema:
                    for e in self.spec.errors(schema, req["body"]):
                        issues.append(f"{label}request body vs {schema}: {e}")
                body = json_body(req["body"])
                if not any(k.lower() == "content-type" for k in headers):
                    headers["Content-Type"] = "application/json"
        return req["method"], req["path"], headers, body

    def step(self, i, st, client, subst, recorded, lives, issues, notes, label):
        sent = self.request_of(st, subst, issues, label)
        if sent is None or issues:
            return None
        method, path, headers, body = sent
        if "parallel" in st:
            return self.parallel_step(st, client, sent, subst, recorded, issues, label)
        resp = client.send(method, path, headers, body)
        rec = st["response"]
        if resp.status != rec["status"]:
            issues.append(f"{label}status {resp.status}, expected {rec['status']}{self._reason(resp)}")

        live_body = None
        has_body = "body" in rec
        raw = st.get("responseSchema") == RAW_BODY
        if has_body and not raw:
            try:
                live_body = resp.json()
            except JsonError as e:
                issues.append(f"{label}the body is not I-JSON: {e}; body {short(resp.body.decode('utf-8', 'replace'))}")
                return Live(resp, None)
            if st.get("responseSchema"):
                for e in self.spec.errors(st["responseSchema"], live_body):
                    issues.append(f"{label}body vs {st['responseSchema'].replace(BASE, '')}: {e}")
        elif not has_body and resp.status == rec["status"]:
            # The recording has no body: the contract says what the body is (or that there is none).
            live_body = self.check_declared(method, path, resp, issues, label)

        if isinstance(live_body, (dict, list)):
            live_body, live_embedded = parse_embedded(live_body, st.get("embeddedJson", []), issues, label)
            for ptr, sid in (st.get("embeddedSchemas") or {}).items():
                for value in live_embedded.get(ptr, []):
                    for e in self.spec.errors(sid, value):
                        issues.append(f"{label}embedded {ptr} vs {sid.replace(BASE, '')}: {e}")

        # captures and derives: recorded literal -> live value, for the rest of this response and every later step
        rec_body = copy.deepcopy(rec.get("body"))
        if isinstance(rec_body, (dict, list)):
            rec_body, _ = parse_embedded(rec_body, st.get("embeddedJson", []), [], "")
        self.capture(st, rec_body, rec, live_body, resp, subst, recorded, issues, label)

        exp_body = subst.apply(rec_body) if has_body else None
        exp_body = self.adjust_capabilities(st, exp_body, notes)
        self.check_headers(rec, st, resp, subst, issues, label)
        if has_body:
            if raw:
                text = resp.body.decode("utf-8", "replace")
                if text != exp_body:
                    issues.append(f"{label}raw body {short(text)}, expected {short(exp_body)}")
            elif live_body is not None:
                self.compare_body(st, exp_body, live_body, issues, label, open_error=resp.status >= 400)
        if has_body and isinstance(live_body, (dict, list)) and isinstance(rec_body, (dict, list)):
            self.check_aliases(st, rec_body, live_body, subst, issues, label)
        same = st.get("sameAs")
        if same is not None:
            self.check_same_as(same, resp, live_body, lives.get(same["step"]), issues, label)
        if isinstance(live_body, (dict, list)):
            for p in self.checker.check(live_body):
                issues.append(f"{label}{p}")
        return Live(resp, live_body)

    @staticmethod
    def _reason(resp):
        try:
            b = resp.json()
            if isinstance(b, dict) and "reason" in b:
                return f" ({b['reason']}: {b.get('message')})"
        except JsonError:
            pass
        return ""

    def capture(self, st, rec_body, rec, live_body, resp, subst, recorded, issues, label):
        for name, ptr in (st.get("capture") or {}).items():
            rv = P.expand(rec_body, ptr) if rec_body is not None else []
            lv = P.expand(live_body, ptr) if isinstance(live_body, (dict, list)) else []
            if not rv:
                raise FixtureError(f"capture {name} {ptr} is not in the recorded body")
            if not lv:
                issues.append(f"{label}capture {name}: {ptr} is missing from the response")
                continue
            self._bind(name, rv[0][1], lv[0][1], subst, recorded, issues, label)
            if name in recorded and self.distinct(st, rv[0][0]):
                subst.ids.setdefault(lv[0][1], rv[0][1])
        for name, h in (st.get("captureHeaders") or {}).items():
            rvals = [v for k, v in (rec.get("headers") or {}).items() if k.lower() == h.lower()]
            if not rvals:
                raise FixtureError(f"captureHeaders {name} {h} is not in the recorded headers")
            lval = resp.header(h)
            if lval is None:
                issues.append(f"{label}capture {name}: header {h} is missing")
                continue
            self._bind(name, rvals[0], lval, subst, recorded, issues, label)
        for name, d in (st.get("derive") or {}).items():
            if d["from"] not in recorded:
                # vet() checks that an earlier capture names it, so here the live server did not give that value.
                issues.append(f"{label}derive {name}: {d['from']} was not captured from the live responses")
                continue
            rv = recorded[d["from"]][d["start"]:d["end"]]
            lv = subst.map.get(recorded[d["from"]], "")[d["start"]:d["end"]]
            if len(lv) != d["end"] - d["start"]:
                issues.append(f"{label}derive {name}: the live {d['from']} is shorter than {d['end']} characters")
                continue
            self._bind(name, rv, lv, subst, recorded, issues, label)

    @staticmethod
    def distinct(st, path):
        """Whether the value at `path` of this step's answer names one new thing, so that two different recorded values
        there must be two different live values. IDs, refs and tokens are fresh by rule. A cursor names one event in an
        event list or in the answer to a write, and the reset's cursor has no event before it (R-TEST-4), so no event or
        write may answer it. A head or a read, MCP reads included, gives a position instead: two positions with nothing
        written between them are one live value, however the recording numbers them."""
        key = path[-1] if path else None
        if not isinstance(key, str):
            return False
        if key == "cursor":
            if len(path) >= 3 and path[-3] == "events":
                return True
            req = st["request"]
            if req["path"] == "/mcp":
                return Replayer.mcp_writes(req.get("body"), path)
            return req["path"] == "/test/reset" or (req["method"] not in ("GET", "HEAD")
                                                    and not req["path"].startswith("/test/"))
        return key in ID_KEYS or key.endswith("Id")

    @staticmethod
    def mcp_writes(body, path):
        """Whether the MCP call whose answer holds `path` is a write: a tools/call of a write tool, or of rookery_tasks
        with an op other than list. Any other call (initialize, tools/list, a read tool, a tool the contract does not
        name) answers no write cursor. The contract names no JSON-RPC batch, so a list body is not matched to its calls."""
        if not isinstance(body, dict) or body.get("method") != "tools/call":
            return False
        params = body.get("params") if isinstance(body.get("params"), dict) else {}
        name = params.get("name")
        args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        if name not in MCP_WRITE_TOOLS:
            return False
        return args.get("op") not in MCP_READ_OPS.get(name, set())

    @classmethod
    def check_aliases(cls, st, rec_body, live, subst, issues, label):
        """Different recorded values stay different live values. At each `variable` pointer that names one new thing
        (see `distinct`), the whole live value may not be one that stood for a different recorded value earlier in the
        fixture, as a capture or at such a pointer. Prose (`message`, `hint`, `next`) is never checked, and no value is
        searched for inside another."""
        for ptr in st.get("variable", []):
            recs = {tuple(path): v for path, v in P.expand(rec_body, ptr)}
            for path, lv in P.expand(live, ptr):
                rv = recs.get(tuple(path))
                if not isinstance(lv, str) or not isinstance(rv, str) or not cls.distinct(st, path):
                    continue
                prev = subst.ids.setdefault(lv, rv)
                if prev != rv:
                    issues.append(f"{label}variable {P.show(path)}: {short(lv)} again, where the recording has "
                                  f"{short(rv)}; it stood for {short(prev)} before")

    @staticmethod
    def _bind(name, rec_value, live_value, subst, recorded, issues, label):
        if not isinstance(rec_value, str) or not isinstance(live_value, str):
            issues.append(f"{label}capture {name}: a captured value must be a string, got {short(live_value)}")
            return
        other = next((x for x, v in subst.map.items() if v == live_value and x != rec_value), None)
        if other is not None:
            issues.append(f"{label}capture {name}: the live value {live_value!r} stands for both {other!r} and "
                          f"{rec_value!r}, which the recording keeps apart")
            return
        if rec_value in subst.map and subst.map[rec_value] != live_value:
            issues.append(f"{label}capture {name}: the recording has {rec_value!r} here and earlier, but the live values "
                          f"differ: {subst.map[rec_value]!r} and {live_value!r}")
            return
        recorded[name] = rec_value
        subst.add(rec_value, live_value)

    def adjust_capabilities(self, st, exp_body, notes):
        """With a capability off, meta must list the other names exactly, not the recorded list."""
        if not self.without or not isinstance(exp_body, dict) or not st.get("responseSchema", "").endswith("meta.schema.json"):
            return exp_body
        caps = exp_body.get("capabilities")
        if isinstance(caps, list) and any(c in self.without for c in caps):
            exp_body = dict(exp_body)
            exp_body["capabilities"] = [c for c in caps if c not in self.without]
            notes.append(("SKIP", f"/capabilities compared with the recording in step {st['name']!r}",
                          f"expected {exp_body['capabilities']} instead"))
        return exp_body

    def check_headers(self, rec, st, resp, subst, issues, label):
        variable = {h.lower() for h in st.get("variableHeaders", [])}
        for name, value in (rec.get("headers") or {}).items():
            live = resp.header(name)
            if live is None:
                issues.append(f"{label}header {name} is missing")
            elif name.lower() not in variable and live != subst.text(value):
                issues.append(f"{label}header {name}: {live!r}, expected {subst.text(value)!r}")
        for name in st.get("variableHeaders", []):
            if resp.header(name) is None:
                issues.append(f"{label}header {name} is missing")
        for name in rec.get("absentHeaders", []):
            if resp.has_header(name):
                issues.append(f"{label}header {name} must be absent, got {resp.header(name)!r}")
        for name, rx in (st.get("matchHeaders") or {}).items():
            lines = resp.header_values(name)
            if not lines:
                issues.append(f"{label}header {name} is missing (matchHeaders {rx!r})")
            elif not any(re.search(rx, v) for v in lines):
                # A header may come as several field lines, such as two WWW-Authenticate challenges; one must match.
                issues.append(f"{label}header {name}: no field line of {lines!r} matches {rx!r}")

    def check_declared(self, method, path, resp, issues, label):
        """Check a response that the recording does not describe against what the OpenAPI documents declare for its
        operation and status. Returns the parsed body, or None.

        - The contract says there is no body (HEAD, 204, or a response such as the MCP 202 that says "No body"): the live
          body must be empty.
        - The contract gives a JSON body: it must be there and validate. An error body's `reason` must be a code that
          rules/errors.md maps to the status.
        - The contract declares no content and says nothing more (the MCP 404s): no body check.

        Python's http.client reads no body for HEAD, 204 or 304, whatever the server sends, so for those the empty-body
        check cannot see a body. It does see one on a 202 or a 200 that the contract gives none.
        """
        d = self.spec.openapi.response(method, path, resp.status)
        if d is None or d.kind == "open":
            try:
                return resp.json() if resp.body else None
            except JsonError:
                return None
        if d.kind == "empty":
            if resp.body:
                issues.append(f"{label}a body on a response that has none ({d.where}): "
                              f"{short(resp.body.decode('utf-8', 'replace'))}")
            return None
        if not resp.body:
            issues.append(f"{label}no body; {d.where} gives a JSON body")
            return None
        try:
            body = resp.json()
        except JsonError as e:
            issues.append(f"{label}the body is not I-JSON: {e}")
            return None
        for e in self.spec.errors_for(d.schema, body):
            issues.append(f"{label}body vs {d.where}: {e}")
        codes = self.spec.error_codes.get(resp.status, [])
        if d.error_body and codes and isinstance(body, dict) and body.get("reason") not in codes:
            want = codes[0] if len(codes) == 1 else f"one of {codes}"
            issues.append(f"{label}reason {body.get('reason')!r} with status {resp.status}, expected {want} "
                          f"(rules/errors.md)")
        return body

    def compare_body(self, st, expected, live, issues, label, open_error=False):
        variable = [P.parse(p) for p in st.get("variable", [])]
        matches = [(P.parse(p), rx, p) for p, rx in (st.get("match") or {}).items()]
        for ptr in st.get("variable", []):
            if "*" not in ptr and not P.expand(live, ptr):
                issues.append(f"{label}variable {ptr} is missing")
        for segs, rx, ptr in matches:
            found = P.expand(live, ptr)
            if not found and "*" not in ptr:
                issues.append(f"{label}match {ptr} is missing")
            for path, v in found:
                if not isinstance(v, str):
                    issues.append(f"{label}match {P.show(path)} is not a string: {short(v)}")
                elif not re.search(rx, v):
                    issues.append(f"{label}match {P.show(path)}: {short(v)} does not match {rx!r}")

        def walk(exp, got, path):
            if any(P.covers(v, path) for v in variable) or any(P.covers(m[0], path) for m in matches):
                return
            where = P.show(path)
            if isinstance(exp, dict):
                if not isinstance(got, dict):
                    issues.append(f"{label}body {where}: {short(got)}, expected an object")
                    return
                for k in exp:
                    if k not in got:
                        issues.append(f"{label}body {P.show(path + [k])} is missing")
                    else:
                        walk(exp[k], got[k], path + [k])
                # error.schema.json is open (R-VER-12 closes only the records), so an error body may carry a key
                # that the recording lacks; a parallel step's error bodies are checked the same way.
                if not (open_error and not path and "reason" in exp):
                    for k in got:
                        if k not in exp:
                            issues.append(f"{label}body {P.show(path + [k])} is an extra key")
            elif isinstance(exp, list):
                if not isinstance(got, list):
                    issues.append(f"{label}body {where}: {short(got)}, expected an array")
                    return
                if len(exp) != len(got):
                    issues.append(f"{label}body {where}: {len(got)} items, expected {len(exp)}")
                for n, (a, b) in enumerate(zip(exp, got)):
                    walk(a, b, path + [n])
            elif not json_equal(exp, got):
                issues.append(f"{label}body {where}: {short(got)}, expected {short(exp)}")

        walk(expected, live, [])

    def check_same_as(self, same, resp, live_body, earlier, issues, label):
        if earlier is None:
            issues.append(f"{label}sameAs step {same['step']} has no live response")
            return
        if resp.status != earlier.resp.status:
            issues.append(f"{label}sameAs step {same['step']}: status {resp.status}, step {same['step']} had "
                          f"{earlier.resp.status}")
        for ptr in same.get("pointers", []):
            a = P.expand(live_body, ptr) if isinstance(live_body, (dict, list)) else []
            b = P.expand(earlier.body, ptr) if isinstance(earlier.body, (dict, list)) else []
            if not a or not b or len(a) != len(b) or not all(json_equal(x[1], y[1]) for x, y in zip(a, b)):
                issues.append(f"{label}sameAs step {same['step']} {ptr}: {short([v for _, v in a])}, step "
                              f"{same['step']} had {short([v for _, v in b])}")
        for h in same.get("headers", []):
            a, b = resp.header(h), earlier.resp.header(h)
            if a is None or a != b:
                issues.append(f"{label}sameAs step {same['step']} header {h}: {a!r}, step {same['step']} had {b!r}")

    # -- parallel ------------------------------------------------------------------------------------------------------

    def parallel_step(self, st, client, sent, subst, recorded, issues, label):
        method, path, headers, body = sent
        n = st["parallel"]
        results = [None] * n
        barrier = threading.Barrier(n)

        def one(k):
            try:
                barrier.wait(timeout=30)
                results[k] = client.send(method, path, headers, body)
            except (HttpError, threading.BrokenBarrierError) as e:
                results[k] = e

        threads = [threading.Thread(target=one, args=(k,), daemon=True) for k in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        rec = st["response"]
        bodies = []
        for k, r in enumerate(results):
            lab = f"{label}response {k + 1} of {n}: "
            if not hasattr(r, "status"):
                issues.append(f"{lab}{r}")
                bodies.append(None)
                continue
            self.check_headers(rec, st, r, subst, issues, lab)
            b = None
            if r.status == rec["status"] and st.get("responseSchema"):
                if r.body:
                    try:
                        b = r.json()
                    except JsonError as e:
                        issues.append(f"{lab}the body is not I-JSON: {e}")
                if b is None:
                    issues.append(f"{lab}no JSON body to validate against {st['responseSchema'].replace(BASE, '')}")
                else:
                    for e in self.spec.errors(st["responseSchema"], b):
                        issues.append(f"{lab}body vs {st['responseSchema'].replace(BASE, '')}: {e}")
            else:
                # A status that the recording does not show: the contract's own response for it, and the outcome
                # below pins its reason.
                b = self.check_declared(method, path, r, issues, lab)
            if isinstance(b, (dict, list)):
                for p in self.checker.check(b):
                    issues.append(f"{lab}{p}")
            bodies.append(b)
        # outcomes: each response matches exactly one outcome, and each outcome has exactly its count
        counts = [0] * len(st["outcomes"])
        for k, r in enumerate(results):
            if not hasattr(r, "status"):
                continue
            b = bodies[k] if isinstance(bodies[k], dict) else {}
            hits = [j for j, o in enumerate(st["outcomes"]) if self._outcome_matches(o, r.status, b)]
            if len(hits) != 1:
                issues.append(f"{label}response {k + 1} of {n} (status {r.status}, reason {b.get('reason')!r}, "
                              f"replayed {b.get('replayed')!r}) matches {len(hits)} outcomes")
            for j in hits:
                counts[j] += 1
        for j, o in enumerate(st["outcomes"]):
            if counts[j] != o["count"]:
                issues.append(f"{label}outcome {short(o)}: {counts[j]} responses, expected {o['count']}")
        for ptr in st.get("equalAcross", []):
            vals = []
            for b in bodies:
                found = P.expand(b, ptr) if isinstance(b, (dict, list)) else []
                vals.append([v for _, v in found] if found else None)
            if any(v is None for v in vals):
                issues.append(f"{label}equalAcross {ptr} is missing from {sum(v is None for v in vals)} responses")
            elif not all(json_equal(vals[0], v) for v in vals[1:]):
                distinct = sorted({json.dumps(v) for v in vals})
                issues.append(f"{label}equalAcross {ptr} differs across responses: {', '.join(distinct)[:300]}")
        if st.get("capture"):
            first = next((k for k, r in enumerate(results) if hasattr(r, "status") and r.status == rec["status"]), None)
            if first is not None:
                rec_body = copy.deepcopy(rec.get("body"))
                self.capture(st, rec_body, rec, bodies[first], results[first], subst, recorded, issues, label)
        first = next((k for k, r in enumerate(results) if hasattr(r, "status")), None)
        return Live(results[first], bodies[first]) if first is not None else None

    @staticmethod
    def _outcome_matches(o, status, body):
        if status != o["status"]:
            return False
        if "reason" in o and body.get("reason") != o["reason"]:
            return False
        if "replayed" in o and (body.get("replayed") is True) != o["replayed"]:
            return False
        return True
