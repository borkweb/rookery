"""The replay double: an HTTP server, used only by the suite's own tests, that answers from the recorded fixtures.

It is written apart from the replayer and shares no comparison code with it. For each fixture it:

- gives every server-made value a fresh random value of the same form, on each run: the values at `capture` pointers and
  `captureHeaders`, every message, link and cursor ID and every 32-hex token or session ID that a response shows before
  any request sent it, and the parts that `derive` names. The same recorded value gets the same fresh value
  everywhere, inside longer strings too, as a real server's would;
- changes each other value at a `variable` pointer (texts, numbers, lists) to a random one that still validates;
- checks each request it receives against the recording, with its own fresh values in place, and answers 599 when they
  differ, so a replayer that does not carry a captured value into a later request fails;
- answers a `parallel` step with the outcome counts of the fixture, in random order.

A seed makes a run repeatable. `mutations` change a response after it is built, so the self-tests can show that the
replayer fails on each kind of wrong answer.
"""
import copy
import json
import random
import re
import string
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from waystone_conformance.spec import contract_version

GEN = re.compile(r"msg_[0-9a-z]{8,64}|lnk_[0-9a-z]{8,64}|\bc[0-9]{10}\b|\b[0-9a-f]{32}\b")
RAW = "https://waystone.invalid/contract/schemas/fixture.schema.json#/$defs/rawBody"
CONTROL_LITERAL = "test-control-token-0000000000001"
PROBE_LITERAL = "probe-token-000000000001"


def ptr_segs(p):
    return [] if p == "" else [s.replace("~1", "/").replace("~0", "~") for s in p.split("/")[1:]]


def find(doc, segs, path=()):
    """Every (path, value) for pointer segments, with `*` fanning out."""
    if not segs:
        return [(list(path), doc)]
    s, rest = segs[0], segs[1:]
    out = []
    if s == "*":
        items = enumerate(doc) if isinstance(doc, list) else (doc.items() if isinstance(doc, dict) else [])
        for k, v in items:
            out += find(v, rest, path + (k,))
        return out
    if isinstance(doc, list) and s.isdigit() and int(s) < len(doc):
        return find(doc[int(s)], rest, path + (int(s),))
    if isinstance(doc, dict) and s in doc:
        return find(doc[s], rest, path + (s,))
    return []


def at(doc, path):
    for k in path:
        doc = doc[k]
    return doc


def set_at(doc, path, value):
    at(doc, path[:-1])[path[-1]] = value


def strings(node):
    if isinstance(node, str):
        yield node
    elif isinstance(node, list):
        for v in node:
            yield from strings(v)
    elif isinstance(node, dict):
        for k, v in node.items():
            yield k
            yield from strings(v)


class Literals:
    def __init__(self):
        self.map = {}

    def sub(self, node):
        if not self.map:
            return node
        keys = sorted(self.map, key=len, reverse=True)
        rx = re.compile("|".join(re.escape(k) for k in keys))

        def s(x):
            return rx.sub(lambda m: self.map[m.group(0)], x)

        def walk(n):
            if isinstance(n, str):
                return s(n)
            if isinstance(n, list):
                return [walk(v) for v in n]
            if isinstance(n, dict):
                return {s(k): walk(v) for k, v in n.items()}
            return n

        return walk(node)


def parse_embedded(body, ptrs):
    for p in ptrs:
        for path, v in find(body, ptr_segs(p)):
            set_at(body, path, json.loads(v))
    return body


def dump_embedded(body, ptrs):
    for p in sorted(ptrs, key=lambda x: -len(ptr_segs(x))):
        for path, v in find(body, ptr_segs(p)):
            set_at(body, path, json.dumps(v, ensure_ascii=False, separators=(",", ":")))
    return body


class Script:
    """One fixture, planned for one run: fresh values chosen, every response built."""

    def __init__(self, fx, rng, spec=None, tokens=None, drop_capabilities=()):
        self.fx = fx
        self.rng = rng
        self.spec = spec
        self.tokens = tokens or {}
        self.lit = Literals()
        self.drop_capabilities = set(drop_capabilities)
        self.steps = fx["steps"]
        self.perturb = {}  # step index -> [(path, value)]
        self.randomized = 0
        self._plan()

    # fresh values ----------------------------------------------------------------------------------------------------

    def fresh(self, v):
        r = self.rng
        taken = set(self.lit.map.values())
        for _ in range(100):
            m = re.fullmatch(r"(msg_|lnk_)([0-9a-z]+)", v)
            if m:
                new = m.group(1) + "".join(r.choice(string.digits + string.ascii_lowercase) for _ in m.group(2))
            elif re.fullmatch(r"c[0-9]{10}", v):
                new = "c" + "".join(r.choice(string.digits) for _ in range(10))
            elif re.fullmatch(r"[0-9a-f]{32}", v):
                new = "".join(r.choice("0123456789abcdef") for _ in range(32))
            else:
                new = self.shuffle_text(v)
            if new != v and new not in taken and new not in self.lit.map:
                return new
        raise RuntimeError(f"no fresh value for {v!r}")

    def shuffle_text(self, v):
        r = self.rng
        out = []
        for ch in v:
            if ch.isdigit():
                out.append(r.choice(string.digits))
            elif "a" <= ch <= "z":
                out.append(r.choice(string.ascii_lowercase))
            elif "A" <= ch <= "Z":
                out.append(r.choice(string.ascii_uppercase))
            else:
                out.append(ch)
        return "".join(out)

    def random_like(self, v):
        if isinstance(v, bool) or v is None:
            return v
        if isinstance(v, int):
            return v + self.rng.randint(0, max(v, 1))
        if isinstance(v, str):
            return self.shuffle_text(v)
        if isinstance(v, list):
            return [self.random_like(x) for x in v]
        return v

    # planning --------------------------------------------------------------------------------------------------------

    def _plan(self):
        sent = ""  # every request so far, as text: a value seen here was made by the client, not the server
        recorded = {}
        for i, st in enumerate(self.steps):
            sent += json.dumps(st["request"], ensure_ascii=False)
            rec = st["response"]
            body = copy.deepcopy(rec.get("body"))
            if isinstance(body, (dict, list)):
                body = parse_embedded(body, st.get("embeddedJson", []))

            def server_made(v):
                return isinstance(v, str) and v and v not in sent and v not in self.lit.map

            for name, p in (st.get("capture") or {}).items():
                found = find(body, ptr_segs(p))
                v = found[0][1] if found else None
                recorded[name] = v
                if server_made(v):
                    self.lit.map[v] = self.fresh(v)
            for name, h in (st.get("captureHeaders") or {}).items():
                v = next((x for k, x in (rec.get("headers") or {}).items() if k.lower() == h.lower()), None)
                recorded[name] = v
                if server_made(v):
                    self.lit.map[v] = self.fresh(v)
            for name, d in (st.get("derive") or {}).items():
                src = recorded.get(d["from"])
                if src in self.lit.map:
                    part, live = src[d["start"]:d["end"]], self.lit.map[src][d["start"]:d["end"]]
                    if part not in sent:
                        self.lit.map[part] = live
                recorded[name] = src[d["start"]:d["end"]] if src else None
            texts = list(strings(body)) + list((rec.get("headers") or {}).values())
            for text in texts:
                for tok in GEN.findall(text):
                    if server_made(tok):
                        self.lit.map[tok] = self.fresh(tok)
            # other variable values: random, but still valid against the step's schemas
            changes = []
            if isinstance(body, (dict, list)) and "parallel" not in st:
                for p in st.get("variable", []):
                    for path, v in find(body, ptr_segs(p)):
                        if isinstance(v, str) and any(k in v for k in self.lit.map):
                            continue
                        new = self.random_like(v)
                        if new == v:
                            continue
                        trial = copy.deepcopy(body)
                        set_at(trial, path, new) if path else None
                        if path and self.valid(st, trial):
                            changes.append((path, new))
                            body = trial
            self.perturb[i] = changes
        self.randomized = len(self.lit.map) + sum(len(c) for c in self.perturb.values())

    def valid(self, st, body):
        if self.spec is None:
            return True
        if st.get("responseSchema") and st["responseSchema"] != RAW:
            if self.spec.errors(st["responseSchema"], dump_embedded(copy.deepcopy(body), st.get("embeddedJson", []))):
                return False
        for p, sid in (st.get("embeddedSchemas") or {}).items():
            for _, v in find(body, ptr_segs(p)):
                if self.spec.errors(sid, v):
                    return False
        return True

    # building --------------------------------------------------------------------------------------------------------

    def tok(self, node):
        if not self.tokens:
            return node
        lit = Literals()
        lit.map = dict(self.tokens)
        return lit.sub(node)

    def expected_request(self, i):
        return self.lit.sub(self.tok(copy.deepcopy(self.steps[i]["request"])))

    def response(self, i):
        """(status, headers, body bytes or None) for step i, fresh values in place."""
        st = self.steps[i]
        rec = self.tok(st["response"])
        body = copy.deepcopy(rec.get("body"))
        if isinstance(body, (dict, list)):
            body = parse_embedded(body, st.get("embeddedJson", []))
            for path, v in self.perturb.get(i, []):
                set_at(body, path, copy.deepcopy(v))
            body = self.lit.sub(body)
            if self.drop_capabilities and isinstance(body, dict) and isinstance(body.get("capabilities"), list):
                body["capabilities"] = [c for c in body["capabilities"] if c not in self.drop_capabilities]
        elif isinstance(body, str):
            body = self.lit.sub(body)
        elif "body" not in rec and rec["status"] == 401:
            # The recording leaves out the body, but a 401 carries the error body (mcp.yaml), as a real server's does.
            body = {"reason": "unauthenticated", "message": "a bearer token is required", "hint": None, "next": []}
        headers = {k: self.lit.sub(v) for k, v in (rec.get("headers") or {}).items()}
        for k, rx in (st.get("matchHeaders") or {}).items():
            headers[k] = sample(rx, self.rng)
        return {"status": rec["status"], "headers": headers, "body": body, "embedded": st.get("embeddedJson", []),
                "raw": st.get("responseSchema") == RAW}

    def donor(self, i, status):
        """A body for a status that step i's recording does not show: an earlier step's body for the same operation and
        status, such as the claim result of an earlier claim. IDs in the path count as one segment."""
        def shape(st):
            path = st["request"]["path"].split("?")[0]
            return st["request"]["method"], re.sub(r"(msg|lnk)_[0-9a-z]+", "ID", path)

        for j in range(i - 1, -1, -1):
            st = self.steps[j]
            if shape(st) == shape(self.steps[i]) and st["response"]["status"] == status and "parallel" not in st:
                return self.response(j)["body"]
        return {}

    def parallel_responses(self, i):
        st = self.steps[i]
        base = self.response(i)
        rec_reason = base["body"].get("reason") if isinstance(base["body"], dict) else None
        rec_replayed = isinstance(base["body"], dict) and base["body"].get("replayed") is True
        out = []
        for o in st["outcomes"]:
            for _ in range(o["count"]):
                r = copy.deepcopy(base)
                r["status"] = o["status"]
                same = o["status"] == base["status"] and o.get("reason", rec_reason) == rec_reason
                if same and "replayed" in o and o["replayed"] != rec_replayed:
                    if o["replayed"]:
                        r["body"]["replayed"] = True
                    else:
                        r["body"].pop("replayed", None)
                elif not same:
                    r["body"] = ({"reason": o.get("reason", "usage"), "message": "a losing request", "hint": None,
                                  "next": []} if o["status"] >= 400 else self.donor(i, o["status"]))
                    r["embedded"] = []
                out.append(r)
        self.rng.shuffle(out)
        return out


try:
    from re import _parser as sre_parse  # Python 3.11 and later
    from re import _constants as sre_c
except ImportError:  # pragma: no cover
    import sre_constants as sre_c
    import sre_parse


def sample(rx, rng):
    """A random string that re.search(rx, s) accepts, for the fixture regex subset. Unanchored ends get random text."""
    def gen(items):
        out = []
        for op, av in items:
            if op is sre_c.LITERAL:
                out.append(chr(av))
            elif op is sre_c.ANY:
                out.append(rng.choice(string.ascii_letters))
            elif op is sre_c.IN:
                neg = any(o is sre_c.NEGATE for o, _ in av)
                if neg:
                    banned = {chr(a) for o, a in av if o is sre_c.LITERAL}
                    out.append(rng.choice([c for c in string.ascii_letters if c not in banned]))
                else:
                    o, a = rng.choice([x for x in av if x[0] is not sre_c.NEGATE])
                    out.append(chr(a) if o is sre_c.LITERAL else chr(rng.randint(a[0], a[1])))
            elif op in (sre_c.MAX_REPEAT, sre_c.MIN_REPEAT):
                lo, hi, sub = av
                for _ in range(rng.randint(lo, min(hi, lo + 3))):
                    out.append(gen(sub))
            elif op is sre_c.BRANCH:
                out.append(gen(rng.choice(av[1])))
            elif op is sre_c.SUBPATTERN:
                out.append(gen(av[-1]))
            elif op is sre_c.AT:
                pass
            else:
                raise ValueError(f"sample: {op} is outside the fixture regex subset")
        return "".join(out)

    for _ in range(50):
        parsed = list(sre_parse.parse(rx))
        s = gen(parsed)
        if not rx.startswith("^"):
            s = "<https://example.invalid/" + rng.choice(["a", "b", "c"]) + ">; " + s
        if re.search(rx, s):
            return s
    raise ValueError(f"no sample for {rx!r}")


def encode(resp):
    body = resp["body"]
    if body is None:
        return None
    if resp.get("raw") or isinstance(body, str):
        return body.encode("utf-8")
    body = dump_embedded(copy.deepcopy(body), resp.get("embedded", []))
    return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class ReplayDouble:
    """Serve fixtures in order. load() queues scripts; a request goes to the current step of the first script."""

    def __init__(self, spec=None, seed=0, tokens=None, mutations=None, fallback=None, drop_capabilities=(),
                 not_found=()):
        self.spec = spec
        self.not_found = tuple(not_found)  # path prefixes that answer 404, as on a server without that route
        self.rng = random.Random(seed)
        self.tokens = tokens or {}
        self.mutations = mutations or {}
        self.fallback = fallback
        self.drop_capabilities = drop_capabilities
        self.queue = []
        self.armed = False
        self.lock = threading.Lock()
        self.mismatches = []
        self.requests = 0
        self.scripts = []
        double = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def handle_any(self):
                n = int(self.headers.get("Content-Length") or 0)
                data = self.rfile.read(n) if n else b""
                status, headers, body = double.answer(self.command, self.path, self.headers, data)
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                if body is not None and not any(k.lower() == "content-type" for k in headers):
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body or b"")))
                self.send_header("Connection", "close")
                self.end_headers()
                if body and self.command != "HEAD":
                    self.wfile.write(body)
                self.close_connection = True

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = handle_any

        class Server(ThreadingHTTPServer):
            daemon_threads = True
            request_queue_size = 64

        self.server = Server(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def load(self, fx):
        s = Script(fx, self.rng, self.spec, self.tokens, self.drop_capabilities)
        with self.lock:
            self.queue.append([s, 0, None, 0])  # script, step, parallel answers, parallel answered
            self.scripts.append(s)
        return s

    def answer(self, method, path, headers, data):
        out = self._scripted(method, path, headers, data)
        if out is None:
            # With a fallback, the queued fixtures start at the first reset, and the fallback answers before and after.
            return self.fallback(method, path, headers, data)
        return out

    def _scripted(self, method, path, headers, data):
        with self.lock:
            self.requests += 1
            while self.queue and self.queue[0][1] >= len(self.queue[0][0].steps):
                self.queue.pop(0)
                self.armed = False  # between fixtures, the fallback answers (the probes, for one)
            is_reset = method == "POST" and path.endswith("/test/reset")
            if is_reset:
                # A reset that the current step does not expect starts the next fixture: drop the rest of one that the
                # replayer stopped part way.
                while len(self.queue) > 1 and self.queue[0][1] > 0:
                    exp = self.queue[0][0].expected_request(self.queue[0][1])
                    if (exp["method"], exp["path"]) == (method, path):
                        break
                    self.queue.pop(0)
                    self.armed = False
            if self.fallback:
                if is_reset and self.queue and not self.armed:
                    # Only the fixture's own reset starts its script; another reset (a probe's) goes to the fallback.
                    self.armed = self.check_request(self.queue[0][0], self.queue[0][1], method, path, headers,
                                                    data) is None
                if not self.queue or not self.armed:
                    return None
            if not self.queue:
                return 598, {}, json.dumps({"reason": "no_step", "message": f"no step left for {method} {path}"}).encode()
            entry = self.queue[0]
            script, i = entry[0], entry[1]
            if self.not_found and urllib.parse.urlsplit(path).path.startswith(self.not_found):
                entry[1], entry[2], entry[3] = i + 1, None, 0
                return 404, {"Waystone-Contract-Supported": f"min=0.2.0, current={contract_version()}"}, json.dumps(
                    {"reason": "route_not_found", "message": f"no route for {method} {path}"}).encode()
            st = script.steps[i]
            problem = self.check_request(script, i, method, path, headers, data)
            fid = script.fx["id"]
            if "parallel" in st:
                if entry[2] is None:
                    entry[2] = script.parallel_responses(i)
                    mut = self.mutations.get((fid, i))
                    if mut:
                        mut(entry[2])
                resp = entry[2][entry[3]]
                entry[3] += 1
                if entry[3] >= st["parallel"]:
                    entry[1], entry[2], entry[3] = i + 1, None, 0
            else:
                resp = script.response(i)
                mut = self.mutations.get((fid, i))
                if mut:
                    mut(resp)
                entry[1] = i + 1
        if problem:
            self.mismatches.append(f"{fid} step {i}: {problem}")
            return 599, {}, json.dumps({"reason": "double_mismatch", "message": problem}).encode()
        return resp["status"], resp["headers"], encode(resp)

    def check_request(self, script, i, method, path, headers, data):
        exp = script.expected_request(i)
        st = script.steps[i]
        if method != exp["method"] or path != exp["path"]:
            return f"got {method} {path}, expected {exp['method']} {exp['path']}"
        for k, v in (exp.get("headers") or {}).items():
            if headers.get(k) != v:
                return f"header {k}: got {headers.get(k)!r}, expected {v!r}"
        if "body" not in exp:
            return f"a body {data[:80]!r} where the recording has none" if data else None
        if st.get("requestSchema") == RAW:
            if data != exp["body"].encode("utf-8"):
                return f"raw body {data[:80]!r}, expected {exp['body'][:80]!r}"
            return None
        try:
            got = json.loads(data.decode("utf-8"))
        except ValueError:
            return f"a body that is not JSON: {data[:80]!r}"
        if json.dumps(got, sort_keys=True) != json.dumps(exp["body"], sort_keys=True):
            return f"body {json.dumps(got)[:200]}, expected {json.dumps(exp['body'])[:200]}"
        return None
