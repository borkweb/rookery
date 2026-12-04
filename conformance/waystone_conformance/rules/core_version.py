"""Core rule tests: versioning and the handshake (R-VER)."""
from ..checks import MESSAGE_KEYS
from .kit import rule, run_wide

POST_BODY = {"channel": "v", "text": "version check"}
BATCH_BODY = {"ops": [{"op": "message.post", "board": "alpha", "idempotencyKey": "vb:1", "body": POST_BODY}]}
DEPRECATED_RANGE = {"minimum": "0.2.0", "deprecatedBelow": "0.3.0", "deprecatedSince": "2026-12-01T00:00:00Z",
                    "nextMinimum": "0.3.0", "minimumRisesAt": "2027-03-01T00:00:00Z"}
DEPRECATION = "@1796083200"
SUNSET = "Mon, 01 Mar 2027 00:00:00 GMT"


def version_tuple(v):
    return tuple(int(x) for x in v.split("."))


def supported(a):
    """The Waystone-Contract-Supported header as {min, current, deprecated-below}, or None."""
    values = a.resp.header_values("Waystone-Contract-Supported")
    if not values:
        return None
    out = {}
    for item in ", ".join(values).split(","):
        k, _, v = item.strip().partition("=")
        out[k.strip()] = v.strip()
    return out


def meta(r):
    return r.need(r.get("/meta", who=None, version=None), 200, what="GET /meta").body


@rule("R-VER-1 every response, success or error, carries Waystone-Contract-Supported with meta's minimum and current")
def ver_1(r):
    r.reset()
    m = meta(r)
    want = {"min": m["contract"]["minimum"], "current": m["contract"]["current"]}
    answers = [
        ("GET /meta", r.get("/meta", who=None, version=None), 200, None),
        ("a successful write", r.post(expect=None), 201, None),
        ("a 404 route_not_found", r.get("/no/such/path"), 404, "route_not_found"),
        ("a 401 unauthenticated", r.get("/boards", who=None), 401, "unauthenticated"),
        ("a 426 upgrade_required", r.get("/boards", version="0.0.1"), 426, "upgrade_required"),
    ]
    for what, a, status, reason in answers:
        r.expect(a, status, reason, what)
        got = supported(a)
        if got is None:
            r.fail(f"{what}: {a.label} has no Waystone-Contract-Supported")
            continue
        r.eq({k: got.get(k) for k in want}, want, f"{what}: Waystone-Contract-Supported min and current")


def refused_like(r, label, a, m, status, reason, upgrade):
    if not r.expect(a, status, reason, label):
        return
    r.eq(a.body.get("upgrade"), upgrade, f"{label}: upgrade")
    r.eq(a.body.get("contract"), m["contract"], f"{label}: the range in the body")
    if status == 426:
        r.eq(a.header("Upgrade"), f"waystone-contract/{m['contract']['current']}", f"{label}: the Upgrade header")


@rule("R-VER-3 the version check comes before authentication and routing: 426 for old, malformed or missing versions, "
      "400 server_upgrade_required for a newer major, and versions compare part by part")
def ver_3(r):
    r.reset()
    m = meta(r)
    targets = [("POST", "/boards/alpha/messages", POST_BODY), ("GET", "/boards", None), ("POST", "/batch", BATCH_BODY),
               ("GET", "/events?boards=alpha", None), ("GET", "/no/such/path", None)]
    for method, path, body in targets:
        kw = {} if body is None else {"body": body}
        for version in ("0.0.1", "abc", None):
            a = r.call(method, path, who=None, version=version, **kw)
            refused_like(r, f"{method} {path} with no token and version {version or 'none'}", a, m, 426,
                         "upgrade_required", "client")
        a = r.call(method, path, who=None, version="1.0.0", **kw)
        refused_like(r, f"{method} {path} with no token and version 1.0.0", a, m, 400, "server_upgrade_required",
                     "server")
    r.reset(contract={"minimum": "0.2.0"})
    r.expect(r.get("/boards", version="0.10.0"), 200, what="0.10.0 with minimum 0.2.0 (a newer minor)")
    r.expect(r.get("/boards", version="0.1.9"), 426, "upgrade_required", "0.1.9 with minimum 0.2.0")


@rule("R-VER-4 a version refusal changes nothing: no message, no event, no idempotency record, no lease change")
def ver_4(r):
    r.reset(contract={"minimum": "0.2.0"})
    # The checks that need no task still run on a server without tasks: the version check comes before routing.
    tasks = []
    r.part("a ready task in q/v", lambda: tasks.append(r.task(channel="q/v").at("message", "id")))
    t = tasks[0] if tasks else "msg_00000000notask"
    head = r.head()
    a = r.call("POST", "/boards/alpha/messages", key="k-ver", version="0.0.1", body=POST_BODY)
    r.expect(a, 426, "upgrade_required", "the post with 0.0.1")
    a = r.call("POST", f"/boards/alpha/tasks/{t}/claim", version="0.0.1", body={})
    r.expect(a, 426, "upgrade_required", "the claim with 0.0.1")
    r.eq(r.head(), head, "head after the two refusals")
    if tasks:
        r.eq(r.task_view("alpha", t).get("state"), "ready", "the task's state after the refused claim")
    a = r.call("POST", "/boards/alpha/messages", key="k-ver", version="0.2.0", body=POST_BODY)
    if r.expect(a, 201, what="the same post with 0.2.0"):
        r.true("replayed" not in a.body, f"the post with 0.2.0 is a replay: replayed is {a.body.get('replayed')!r}")
    a = r.call("POST", "/boards/alpha/messages", version="0.1.0", body=POST_BODY)
    r.expect(a, 426, "upgrade_required", "a post with the withdrawn 0.1.0")


@rule("R-VER-5 GET /meta answers 200 with a valid body whatever Waystone-Contract says")
def ver_5(r):
    for version in (None, "0.0.1", "9.0.0"):
        a = r.get("/meta", who=None, version=version)
        if r.expect(a, 200, what=f"GET /meta with Waystone-Contract {version or 'absent'}"):
            for e in r.spec.errors("meta.schema.json", a.body):
                r.fail(f"GET /meta with Waystone-Contract {version or 'absent'}: {e} (meta.schema.json)")


@rule("R-VER-6 a newer minor is accepted and unknown fields and parameters are ignored")
def ver_6(r):
    r.reset()
    body = {**POST_BODY, "futureField": {"x": 1}}
    a = r.call("POST", "/boards/alpha/messages?futureParam=1", version="0.9.0", body=body, check_request=False)
    r.need(a, 201, what="a post with 0.9.0, futureField and futureParam")
    stored = r.thread("alpha", a.at("message", "id")).at("message")
    r.eq(sorted(stored), MESSAGE_KEYS, "the stored message's keys")


@rule("R-VER-7 server part: every message of this run has exactly the 14 keys", last=True)
def ver_7(r):
    run_wide(r, "R-MSG-1", ["message.schema.json"], "messages")


@rule("R-VER-8 a deprecated version gets Deprecation and Sunset, and no other version does")
def ver_8(r):
    r.reset(contract=DEPRECATED_RANGE)
    a = r.call("POST", "/boards/alpha/messages", version="0.2.0", body=POST_BODY)
    if r.expect(a, 201, what="a post with 0.2.0"):
        r.eq(a.header("Deprecation"), DEPRECATION, "a post with 0.2.0: Deprecation")
        r.eq(a.header("Sunset"), SUNSET, "a post with 0.2.0: Sunset")
    a = r.call("POST", "/boards/alpha/messages", version="0.3.0", body=POST_BODY)
    if r.expect(a, 201, what="a post with 0.3.0"):
        for h in ("Deprecation", "Sunset"):
            r.true(not a.has_header(h), f"a post with 0.3.0 has {h}: {a.header(h)}")
    reset = r.reset(contract={"minimum": "0.2.0"})
    answers = [("the reset", reset), ("GET /meta", r.get("/meta", who=None, version="0.2.0")),
               ("a post with 0.2.0", r.call("POST", "/boards/alpha/messages", version="0.2.0", body=POST_BODY)),
               ("a post with 0.3.0", r.call("POST", "/boards/alpha/messages", version="0.3.0", body=POST_BODY)),
               ("GET /boards with 0.2.0", r.get("/boards", version="0.2.0"))]
    for what, a in answers:
        r.true(not a.has_header("Deprecation"),
               f"with no deprecatedBelow, {what} has Deprecation: {a.header('Deprecation')}")


@rule("R-VER-9 a batch with an incompatible version is refused as a whole")
def ver_9(r):
    r.reset()
    head = r.head()
    ops = [{"op": "message.post", "board": "alpha", "idempotencyKey": f"v9:{i}",
            "body": {"channel": "v", "text": f"batch post {i}"}} for i in (1, 2)]
    r.expect(r.call("POST", "/batch", version="0.0.1", body={"ops": ops}), 426, "upgrade_required",
             "a batch of two posts with 0.0.1")
    r.eq(r.head(), head, "head after the refused batch")
    page = r.need(r.get("/boards/alpha/threads?channel=v"), 200, what="read channel v")
    r.eq(page.at("threads"), [], "the threads of channel v after the refused batch")


@rule("R-VER-10 server part: GET /meta reports a contract.minimum of 0.2.0 or above")
def ver_10(r):
    m = meta(r)
    try:
        ok = version_tuple(m["contract"]["minimum"]) >= (0, 2, 0)
    except (KeyError, TypeError, ValueError):
        r.fail(f"GET /meta: contract.minimum is not a version: {m.get('contract')!r}")
        return
    r.true(ok, f"GET /meta: contract.minimum is {m['contract']['minimum']}, below 0.2.0")


@rule("R-VER-12 server part: every record of this run validates against its closed schema", last=True)
def ver_12(r):
    run_wide(r, "R-VER-12", ["message.schema.json", "claim.schema.json", "task.schema.json", "block.schema.json"],
             "records")


def capabilities_check(r, names):
    m = meta(r)
    caps = m.get("capabilities")
    if not isinstance(caps, list):
        r.fail(f"GET /meta: capabilities is {caps!r}")
        return
    missing = [n for n in names if n not in caps]
    r.true(not missing, f"GET /meta: capabilities {caps} lack {missing}")


@rule("R-VER-13 GET /meta lists every capability of the version but shared-tasks")
def ver_13(r):
    capabilities_check(r, [n for n in r.spec.capabilities() if n != "shared-tasks"])


@rule("R-VER-13 GET /meta lists the capability shared-tasks", capability="shared-tasks")
def ver_13_shared(r):
    capabilities_check(r, ["shared-tasks"])


@rule("R-VER-14 a reset with an inconsistent range gets 400 usage, and a consistent one answers under its new range")
def ver_14(r):
    r.reset()
    bad = [
        ("deprecatedBelow without minimumRisesAt",
         {k: v for k, v in DEPRECATED_RANGE.items() if k != "minimumRisesAt"}),
        ("nextMinimum 0.4.0 with deprecatedBelow 0.3.0", {**DEPRECATED_RANGE, "nextMinimum": "0.4.0"}),
        ("deprecatedBelow equal to minimum", {**DEPRECATED_RANGE, "deprecatedBelow": "0.2.0"}),
        ("minimumRisesAt before deprecatedSince", {**DEPRECATED_RANGE, "minimumRisesAt": "2026-11-01T00:00:00Z"}),
    ]
    for what, contract in bad:
        a = r.reset(contract=contract, expect=None, check_request=False)
        r.expect(a, 400, "usage", f"a reset with {what}")
    a = r.reset(contract=DEPRECATED_RANGE, expect=None, version="0.2.0")
    if r.expect(a, 200, what="a reset with a consistent deprecation range, sent with 0.2.0"):
        r.eq(a.header("Deprecation"), DEPRECATION, "that reset's own answer: Deprecation")
        r.eq(a.header("Sunset"), SUNSET, "that reset's own answer: Sunset")
        got = meta(r).get("contract") or {}
        r.eq({k: got.get(k) for k in DEPRECATED_RANGE}, DEPRECATED_RANGE, "GET /meta contract after that reset")
