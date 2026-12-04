"""What every rule test uses: a reset with its own persons and boards, one request helper that checks every answer, and
expectations that stop a test with one clear line when what follows cannot be checked.

Every answer goes through `Run.call`, which checks it against the OpenAPI response of its operation and status (the
schema, and an error's reason against rules/errors.md) and runs the checks of `checks.py`. Every JSON request body is
first checked against the operation's request schema, so a test that sends a body the contract does not define stops as
a suite bug; a test that sends a bad body on purpose says so with `check_request=False`.
"""
import hashlib
import secrets
import threading
import urllib.parse
import time

from ..http import HttpError, json_body
from ..registry import SuiteTest
from ..replay import check_declared, short

NOBODY = object()
CURRENT = object()
CLOCK = "2030-01-01T00:00:00.000Z"
PERSONS = ("alice", "bob", "carol", "dave")
EVERY = ["read", "write", "claim", "resolve", "manage"]
URL_PROOF = [{"kind": "url", "url": "https://example.test/ci/1", "summary": "ci passed"}]


class Stop(Exception):
    """Ends a test early: what follows depends on an answer that was wrong. The reason is already a problem."""


# The teams of the reset in the test preamble (spec/rules/behavior.md), the fixtures and server-node/testkit.mjs:
# alpha is team a and beta team b; any other board's team is its name.
TEAMS = {"alpha": "a", "beta": "b"}


def board(name, grants=None, team=None):
    return {"name": name, "title": name.title(), "team": team or TEAMS.get(name, name),
            "grants": grants if grants is not None else {"*": ["read", "write", "claim", "resolve"], "dave": EVERY}}


BOARDS = [board("alpha"), board("beta"), board("gamma")]


class Answer:
    def __init__(self, method, path, resp, body):
        self.method = method
        self.path = path
        self.resp = resp
        self.status = resp.status
        self.body = body

    @property
    def reason(self):
        return self.body.get("reason") if isinstance(self.body, dict) else None

    @property
    def label(self):
        return f"{self.method} {self.path}"

    def what(self):
        return f"{self.status}" + (f" {self.reason}" if self.reason else "")

    def header(self, name):
        return self.resp.header(name)

    def has_header(self, name):
        return self.resp.has_header(name)

    def at(self, *keys):
        """The value at keys in the body; stops the test when it is not there."""
        node = self.body
        for k in keys:
            try:
                node = node[k]
            except (KeyError, IndexError, TypeError):
                raise Stop(f"{self.label}: the answer has no {'/'.join(str(x) for x in keys)}") from None
        return node


class Run:
    """One run of one rule test."""

    def __init__(self, ctx):
        self.spec = ctx["spec"]
        self.client = ctx["clients"]["test"]
        self.check = ctx["check"]
        self.checker = ctx.get("checker")
        self.control = ctx["args"].control_token
        self.version = self.spec.version
        self.problems = []
        self.tokens = {}
        self.detail = None  # what a passing test prints after its name
        self.log = []  # (label, raw body) of every answer, for scans over the whole test

    # --- requests ---

    def reset(self, boards=None, persons=PERSONS, clock=CLOCK, expect=200, version=CURRENT, check_request=True,
              **extra):
        """POST /test/reset with fresh tokens for the persons and the boards given (default alpha, beta and gamma)."""
        self.tokens = {p: f"{p}-token-{secrets.token_hex(8)}" for p in persons}
        body = {"serverName": "test", "persons": [{"person": p, "token": t} for p, t in self.tokens.items()],
                "boards": BOARDS if boards is None else boards, "proofPolicy": {"origins": ["server"]}, "clock": clock}
        body.update(extra)
        a = self.call("POST", "/test/reset", who="control", body=body, version=version, check_request=check_request)
        if expect is not None:
            self.need(a, expect, what="reset")
        return a

    def call(self, method, path, who="alice", agent=None, version=CURRENT, key=None, body=NOBODY, raw=None,
             headers=None, check_request=True, timeout=None, token=None):
        """Send one request and check its answer. `who` is a person of the last reset, "control" for the control token
        or None for no Authorization; `token` sends that literal token instead. `version` None sends no
        Waystone-Contract."""
        h = {}
        version = self.version if version is CURRENT else version
        if version is not None:
            h["Waystone-Contract"] = version
        if token is not None:
            h["Authorization"] = f"Bearer {token}"
        elif who == "control":
            h["Authorization"] = f"Bearer {self.control}"
        elif who is not None:
            if who not in self.tokens:
                raise Stop(f"suite bug: no token for {who!r}; reset first")
            h["Authorization"] = f"Bearer {self.tokens[who]}"
        if agent is not None:
            h["Waystone-Agent"] = agent
        if key is not None:
            h["Idempotency-Key"] = key
        data = None
        if raw is not None:
            data = raw if isinstance(raw, bytes) else raw.encode("utf-8")
            h["Content-Type"] = "application/json"
        elif body is not NOBODY:
            if check_request:
                schema = self.spec.openapi.request_schema(method, path)
                errors = self.spec.errors_for(schema, body) if schema is not None else []
                if errors:
                    raise Stop(f"suite bug: the body of {method} {path} breaks its request schema: {errors[0]}")
            data = json_body(body)
            h["Content-Type"] = "application/json"
        h.update(headers or {})
        try:
            resp = self.client.send(method, path, h, data, timeout)
        except HttpError as e:
            self.problems.append(f"{method} {path}: no answer: {e}")
            raise Stop() from None
        issues = []
        parsed = check_declared(self.spec, method, path, resp, issues, f"{method} {path}: ")
        if isinstance(parsed, (dict, list)):
            issues += [f"{method} {path}: {p}" for p in self.check(parsed)]
        self.problems += issues
        self.log.append((f"{method} {path}", resp.body))
        return Answer(method, path, resp, parsed)

    def get(self, path, **kw):
        return self.call("GET", path, **kw)

    def post_json(self, path, body, **kw):
        return self.call("POST", path, body=body, **kw)

    # --- expectations ---

    def fail(self, text):
        self.problems.append(text)

    def expect(self, a, status, reason=None, what=None):
        """True when the answer has this status (and reason); otherwise a problem."""
        if a.status == status and (reason is None or a.reason == reason):
            return True
        want = f"{status}" + (f" {reason}" if reason else "")
        lead = "route not served: " if a.status == 404 and a.reason == "route_not_found" else ""
        self.fail(f"{lead}{what + ': ' if what else ''}{a.label} answered {a.what()}, expected {want}")
        return False

    def need(self, a, status, reason=None, what=None):
        """As expect, but stop the test when the answer is not that."""
        if not self.expect(a, status, reason, what):
            raise Stop()
        return a

    def eq(self, actual, expected, what):
        if actual != expected:
            self.fail(f"{what}: {short(actual)}, expected {short(expected)}")
            return False
        return True

    def true(self, cond, text):
        if not cond:
            self.fail(text)
        return bool(cond)

    def part(self, name, fn):
        """Run one part of a table-driven test. A part that stops does not stop the others; its problems carry its
        name."""
        start = len(self.problems)
        try:
            fn()
        except Stop as e:
            if e.args and e.args[0]:
                self.problems.append(e.args[0])
        self.problems[start:] = [f"{name}: {p}" for p in self.problems[start:]]

    def at_once(self, n, fn, limit=60):
        """Run fn(k) for k in 0..n-1 on n threads released together. Returns each result, or the exception it raised;
        a thread still running after `limit` seconds leaves None."""
        results = [None] * n
        barrier = threading.Barrier(n)

        def one(k):
            try:
                barrier.wait(timeout=10)
                results[k] = fn(k)
            except Exception as e:  # noqa: BLE001  reported by the caller
                results[k] = e

        threads = [threading.Thread(target=one, args=(k,), daemon=True) for k in range(n)]
        for t in threads:
            t.start()
        deadline = time.monotonic() + limit
        for t in threads:
            t.join(max(0.0, deadline - time.monotonic()))
        return results

    def abandon(self, method, path, who="alice", key=None, body=None):
        """Send a request and close the connection before the answer arrives."""
        h = {"Waystone-Contract": self.version, "Authorization": f"Bearer {self.tokens[who]}",
             "Content-Type": "application/json"}
        if key is not None:
            h["Idempotency-Key"] = key
        conn = self.client.connect()
        try:
            self.client.start(conn, method, path, h, json_body(body if body is not None else {}))
        finally:
            conn.close()

    # --- common operations ---

    def post(self, board="alpha", channel="c", text="hello", who="alice", agent=None, key=None, expect=201, **fields):
        a = self.call("POST", f"/boards/{board}/messages", who=who, agent=agent, key=key,
                      body={"channel": channel, "text": text, **fields})
        if expect is not None:
            self.need(a, expect, what=f"post to {board}/{channel}")
        return a

    def task(self, board="alpha", channel="q/a", text="a task", who="alice", agent=None, key=None, expect=201,
             **fields):
        a = self.call("POST", f"/boards/{board}/tasks", who=who, agent=agent, key=key,
                      body={"channel": channel, "text": text, **fields})
        if expect is not None:
            self.need(a, expect, what=f"task create on {board}/{channel}")
        return a

    def claim(self, board, mid, who="alice", agent=None, key=None, expect=200, **fields):
        a = self.call("POST", f"/boards/{board}/tasks/{mid}/claim", who=who, agent=agent, key=key, body=dict(fields))
        if expect is not None:
            self.need(a, expect, what=f"claim {mid}")
        return a

    def schema(self, ref, definition, board="alpha", who="alice", expect=201):
        """POST /boards/{board}/schemas."""
        a = self.call("POST", f"/boards/{board}/schemas", who=who, body={"schema": ref, "definition": definition})
        if expect is not None:
            self.need(a, expect, what=f"schema {ref} on {board}")
        return a

    def upload(self, data, who="alice", name="report.txt", type="text/plain", sha=None, expect=201):
        """PUT /files/{sha256} with the bytes, under their own hash unless `sha` names another."""
        a = self.call("PUT", f"/files/{sha or sha256(data)}", who=who, raw=data,
                      headers={"Content-Type": type, "Waystone-File-Name": name})
        if expect is not None:
            self.need(a, expect, what=f"upload {name} as {who}")
        return a

    def threads(self, board="alpha", who="alice", expect=200, **query):
        """GET /boards/{board}/threads with the query parameters given."""
        a = self.get(f"/boards/{board}/threads?{urllib.parse.urlencode(query)}", who=who)
        if expect is not None:
            self.need(a, expect, what=f"read {query}")
        return a

    def head(self, who="alice"):
        return self.need(self.get("/events/head", who=who), 200, what="head").at("cursor")

    def events(self, query, who="alice", expect=200, timeout=None):
        a = self.get(f"/events?{query}", who=who, timeout=timeout)
        if expect is not None:
            self.need(a, expect, what="pull")
        return a

    def all_events(self, boards="alpha", after=None, who="alice", extra=""):
        """Every event after `after` on the boards, page by page."""
        out, cursor = [], after
        for _ in range(1000):
            q = f"boards={boards}" + (f"&after={cursor}" if cursor else "") + extra
            page = self.events(q, who=who)
            out += page.at("events")
            cursor = page.at("cursor")
            if not page.at("more"):
                return out
        raise Stop("pull: more than 1000 pages")

    def thread(self, board, mid, who="alice", expect=200):
        a = self.get(f"/boards/{board}/messages/{mid}", who=who)
        if expect is not None:
            self.need(a, expect, what=f"read thread {mid}")
        return a

    def task_view(self, board, mid, who="alice"):
        return self.thread(board, mid, who=who).at("task")

    def set_clock(self, now):
        return self.need(self.call("PUT", "/test/clock", who="control", body={"now": now}), 200, what="set clock")

    def advance(self, ms):
        return self.need(self.call("POST", "/test/clock/advance", who="control", body={"ms": ms}), 200,
                         what="advance clock")


def instant(ts):
    """A timestamp as (seconds, milliseconds) since the epoch, so that two spellings of one instant compare equal; the
    string itself when it is not a timestamp."""
    import datetime
    import re

    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$", ts) if isinstance(ts, str) else None
    if not m:
        return ts
    whole = datetime.datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc)
    return int(whole.timestamp()), int((m.group(2) or "0").ljust(3, "0")[:3])


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def mid(a):
    """The message ID of a write result."""
    return a.at("message", "id")


def run_wide(r, rule_id, schemas, what):
    """A run-wide test: the checks of checks.py ran on every response of this run, and none found a problem of rule_id.
    It fails when the run checked none of what it is about, and it prints what it checked, on a PASS line too."""
    seen = {s: r.checker.seen[s] for s in schemas}
    r.detail = f"checked {seen}"
    if not any(seen.values()):
        r.fail(f"this run checked no {what}: {seen}")
    found = r.checker.found[rule_id]
    r.true(found == 0, f"{found} {rule_id} problems in this run, each printed with its fixture or test; checked {seen}")


TESTS = []


class Problems(list):
    """A rule test's problems, with the detail that its PASS line prints."""

    def __init__(self, problems, detail=None):
        super().__init__(problems)
        self.detail = detail


def rule(name, area="core", race=False, last=False, capability=None):
    """Register a rule test. Its name starts with the rule IDs it checks (the coverage check reads it)."""

    def deco(fn):
        def run(ctx):
            r = Run(ctx)
            try:
                fn(r)
            except Stop as e:
                if e.args and e.args[0]:
                    r.problems.append(e.args[0])
                if not r.problems:
                    r.problems.append("the test stopped early")
            return Problems(r.problems, r.detail)

        TESTS.append(SuiteTest(name, "rule", "test", run, capability=capability, area=area, race=race, last=last))
        return fn

    return deco
