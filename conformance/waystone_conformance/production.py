"""Checks against the second server start, without test mode (spec/README.md "How a server claims conformance", item 3,
and R-TEST-2): every `/test/*` path answers exactly as an unknown path, whatever the `Authorization` header.

For each of the six test paths, with no token, with the test control token and with the probe token, the suite sends the
same request to the test path and to `/no/such/path`. The two answers have the same status, `reason` and
`Waystone-Contract-Supported`. A 401 carries a `Bearer` `WWW-Authenticate`, and a 404 carries none. With the probe token
the status is 404 `route_not_found`; otherwise it is 401 `unauthenticated` (R-PREC-1).
"""
import re

from .http import HttpError, JsonError, json_body
from .replay import TEST_CLOCK
from .spec import contract_version

TEST_PATHS = [
    ("POST", "/test/reset", {}),
    ("GET", "/test/clock", None),
    ("PUT", "/test/clock", {"now": TEST_CLOCK}),
    ("POST", "/test/clock/advance", {"ms": 1000}),
    ("POST", "/test/hold", {"ms": 1}),
    ("POST", "/test/prune", {}),
]
UNKNOWN = "/no/such/path"
BEARER = re.compile(r"^[Bb][Ee][Aa][Rr][Ee][Rr](?: |$)")


def _reason(r):
    try:
        b = r.json()
    except JsonError:
        return None
    return b.get("reason") if isinstance(b, dict) else None


def fence_checks(control_token, probe_token):
    """The (name, function) pairs, one per test path and token. Each function takes the production client and returns
    a list of problems."""
    auths = [("no token", None, 401, "unauthenticated"),
             ("the control token", control_token, 401, "unauthenticated"),
             ("the probe token", probe_token, 404, "route_not_found")]
    checks = []
    for method, path, body in TEST_PATHS:
        for label, token, status, reason in auths:
            def run(client, method=method, path=path, body=body, token=token, status=status, reason=reason):
                headers = {"Waystone-Contract": contract_version()}
                if token is not None:
                    headers["Authorization"] = f"Bearer {token}"
                data = None
                if body is not None:
                    headers["Content-Type"] = "application/json"
                    data = json_body(body)
                try:
                    a = client.send(method, path, headers, data)
                    b = client.send(method, UNKNOWN, headers, data)
                except HttpError as e:
                    return [str(e)]
                problems = []
                for name, r in ((path, a), (UNKNOWN, b)):
                    if r.status != status or _reason(r) != reason:
                        problems.append(f"{method} {name}: {r.status} {_reason(r)!r}, expected {status} {reason!r}")
                    www = r.header("WWW-Authenticate")
                    challenges = r.header_values("WWW-Authenticate")
                    if r.status == 401 and not any(BEARER.search(v) for v in challenges):
                        problems.append(f"{method} {name}: a 401 without a Bearer WWW-Authenticate ({www!r})")
                    if r.status == 404 and r.has_header("WWW-Authenticate"):
                        problems.append(f"{method} {name}: a 404 with WWW-Authenticate {www!r}")
                if a.status != b.status:
                    problems.append(f"status {a.status} for {path}, {b.status} for {UNKNOWN}")
                if _reason(a) != _reason(b):
                    problems.append(f"reason {_reason(a)!r} for {path}, {_reason(b)!r} for {UNKNOWN}")
                ha, hb = a.header("Waystone-Contract-Supported"), b.header("Waystone-Contract-Supported")
                if ha is None or ha != hb:
                    problems.append(f"Waystone-Contract-Supported {ha!r} for {path}, {hb!r} for {UNKNOWN}")
                return problems
            checks.append((f"R-TEST-2 production start: {method} {path} with {label} answers as {method} {UNKNOWN}", run))
    return checks


def meta_checks(spec):
    """Item 1 of "How a server claims conformance", on each start: meta reports the contract version, a server name and
    testMode truthfully."""
    def check(client, test_mode):
        try:
            r = client.send("GET", "/meta")
            m = r.json()
        except (HttpError, JsonError) as e:
            return [f"GET /meta: {e}"]
        problems = [f"GET /meta vs meta.schema.json: {e}" for e in spec.errors("meta.schema.json", m)]
        if r.status != 200:
            problems.append(f"GET /meta: status {r.status}")
        if not isinstance(m, dict):
            return problems + ["GET /meta: not an object"]
        contract = m.get("contract") if isinstance(m.get("contract"), dict) else {}
        if contract.get("current") != spec.version:
            problems.append(f"contract.current is {contract.get('current')!r} (contract is {m.get('contract')!r}), "
                            f"not {spec.version}")
        if m.get("testMode") is not test_mode:
            problems.append(f"testMode is {m.get('testMode')!r}, expected {test_mode}")
        name = (m.get("server") if isinstance(m.get("server"), dict) else {}).get("name")
        if not isinstance(name, str) or not name:
            problems.append(f"server.name is {name!r}")
        return problems
    return check
