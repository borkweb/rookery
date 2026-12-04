"""The two concurrency probes of R-TEST-9. The suite runs both before each group of race tests, and a server that fails
either fails the suite.

- The write probe: 16 `POST /test/hold {"ms": 2000}` at once; all 16 answer `200 {held: 2000}`, each after holding for
  at least the 2000 ms (R-TEST-9: the server "holds the request for `ms` of real time"), all 16 are held at one time,
  and the last answer arrives within 3 s of the first request.
- The long-poll probe: reset with `maxWaitMs: 20000`, send 15 `GET /events?boards=alpha&after=<head>&wait=10000`, wait 1 s
  after the last is sent, then post a message to `alpha` on a 16th connection; the post returns within 1 s, and each of
  the 15 long-polls returns that post's `message.posted` within 1 s of the post's response. The probe waits up to 3 s
  for a late poll, so that it can say how late it was.

A probe never waits longer than its limit: once a deadline passes, it fails and leaves the open requests behind.
"""
import threading
import time
import urllib.parse

from .http import HttpError, JsonError, json_body
from .replay import TEST_CLOCK
from .spec import contract_version

CONTRACT = {"Waystone-Contract": contract_version()}
GRACE = 0.25  # seconds a thread may take to report; the limits themselves are compared exactly
HOLD_SLACK = 0.05  # seconds a hold may seem shorter than `ms`, for clock reads on two sides of the socket
LATE_WAIT = 3  # a long-poll may answer this many limits after the post and still be measured


def reset_body(**extra):
    """The reset that the rule tests share: the four persons and the boards alpha and beta (behavior.md, top)."""
    body = {
        "serverName": "test",
        "persons": [{"person": p, "token": f"{p}-token-000000000001"} for p in ("alice", "bob", "carol", "dave")],
        "boards": [
            {"name": "alpha", "title": "Alpha", "team": "a",
             "grants": {"alice": ["read", "write", "claim"], "bob": ["read", "write", "claim"],
                        "dave": ["read", "write", "claim", "resolve", "manage"]}},
            {"name": "beta", "title": "Beta", "team": "b", "grants": {"*": ["read", "write"], "carol": ["claim"]}},
        ],
        "proofPolicy": {"origins": ["server"]},
        "clock": TEST_CLOCK,
    }
    body.update(extra)
    return body


def _auth(token):
    return {**CONTRACT, "Authorization": f"Bearer {token}", "Content-Type": "application/json"}


def _wait_all(threads, deadline):
    for t in threads:
        t.join(max(0.0, deadline - time.monotonic()))
    return all(not t.is_alive() for t in threads)


def write_probe(client, control_token, n=16, ms=2000, limit=3.0):
    """Returns a list of problems; empty means the probe passed."""
    results = [None] * n
    started = []
    barrier = threading.Barrier(n)
    body = json_body({"ms": ms})

    def one(k):
        try:
            barrier.wait(timeout=10)
            started.append(time.monotonic())
            results[k] = client.send("POST", "/test/hold", _auth(control_token), body, timeout=limit + 5)
        except (HttpError, threading.BrokenBarrierError) as e:
            results[k] = e

    threads = [threading.Thread(target=one, args=(k,), daemon=True) for k in range(n)]
    t0 = time.monotonic()
    for t in threads:
        t.start()
    finished = _wait_all(threads, t0 + limit + 1.0 + GRACE)
    problems = []
    if not finished:
        problems.append(f"{sum(r is None for r in results)} of {n} holds had no answer within {limit} s")
    done = [r for r in results if hasattr(r, "status")]
    for k, r in enumerate(results):
        if r is None:
            continue
        if not hasattr(r, "status"):
            problems.append(f"hold {k + 1}: {r}")
            continue
        try:
            b = r.json()
        except JsonError:
            b = None
        if r.status != 200 or b != {"held": ms}:
            problems.append(f"hold {k + 1}: status {r.status}, body {r.body[:200]!r}; expected 200 {{\"held\": {ms}}}")
    held = [(k, r) for k, r in enumerate(results) if hasattr(r, "status") and r.status == 200]
    for k, r in held:
        took = r.done_at - r.sent_at
        if took < ms / 1000 - HOLD_SLACK:
            problems.append(f"hold {k + 1} answered after {took:.2f} s, under the {ms / 1000:.1f} s it asked for: "
                            f"/test/hold did not hold")
    if len(held) == n:
        gap = max(r.sent_at for _, r in held) - min(r.done_at for _, r in held)
        if gap >= 0:
            problems.append(f"the holds did not overlap: the last was sent {gap:.2f} s after the first answered")
    if done and started and finished:
        span = max(r.done_at for r in done) - min(started)
        if span > limit:
            problems.append(f"the last answer came {span:.2f} s after the first request, over {limit} s")
    return problems


def long_poll_probe(client, control_token, n=15, wait_ms=10000, settle=1.0, limit=1.0):
    problems = []
    try:
        r = client.send("POST", "/test/reset", _auth(control_token), json_body(reset_body(maxWaitMs=20000)))
        if r.status != 200:
            return [f"reset with maxWaitMs 20000: status {r.status}, body {r.body[:200]!r}"]
        alice = "alice-token-000000000001"
        r = client.send("GET", "/events/head", _auth(alice))
        head = r.json().get("cursor") if r.status == 200 else None
        if not isinstance(head, str):
            return [f"GET /events/head: status {r.status}, body {r.body[:200]!r}"]
    except (HttpError, JsonError, AttributeError) as e:
        return [f"setup: {e}"]

    path = f"/events?boards=alpha&after={urllib.parse.quote(head, safe='')}&wait={wait_ms}"
    results = [None] * n
    sent = [threading.Event() for _ in range(n)]
    conns = []

    def poll(k):
        conn = client.connect(timeout=wait_ms / 1000 + 5)
        conns.append(conn)
        try:
            args = client.start(conn, "GET", path, _auth(alice))
            sent[k].set()
            results[k] = client.finish(conn, *args)
        except HttpError as e:
            results[k] = e
            sent[k].set()
        finally:
            conn.close()

    threads = [threading.Thread(target=poll, args=(k,), daemon=True) for k in range(n)]
    for t in threads:
        t.start()
    sent_by = time.monotonic() + 10
    for e in sent:
        e.wait(max(0.0, sent_by - time.monotonic()))
    if not all(e.is_set() for e in sent):
        return [f"{sum(not e.is_set() for e in sent)} of {n} long-polls could not be sent within 10 s"]
    time.sleep(settle)
    post_result = []

    def post():
        try:
            post_result.append(client.send("POST", "/boards/alpha/messages",
                                           {**_auth(alice), "Idempotency-Key": "probe-long-poll"},
                                           json_body({"channel": "probe", "text": "long-poll probe"}),
                                           timeout=limit + 5))
        except HttpError as e:
            post_result.append(e)

    t_post = threading.Thread(target=post, daemon=True)
    t_start = time.monotonic()
    t_post.start()
    t_post.join(limit + GRACE)
    if t_post.is_alive() or not post_result:
        return [f"the post had no answer within {limit} s while {n} long-polls waited"]
    pr = post_result[0]
    if not hasattr(pr, "status"):
        return [f"the post: {pr}"]
    if pr.done_at - t_start > limit:
        problems.append(f"the post took {pr.done_at - t_start:.2f} s, over {limit} s")
    try:
        msg_id = pr.json()["message"]["id"]
    except (JsonError, KeyError, TypeError):
        return problems + [f"the post: status {pr.status}, body {pr.body[:200]!r}"]
    if not _wait_all(threads, pr.done_at + LATE_WAIT * limit + GRACE):
        late = sum(r is None for r in results)
        problems.append(f"{late} of {n} long-polls had no answer within {LATE_WAIT * limit} s of the post's response")
    for k, r in enumerate(results):
        if r is None:
            continue
        if not hasattr(r, "status"):
            problems.append(f"long-poll {k + 1}: {r}")
            continue
        try:
            events = r.json().get("events", [])
        except (JsonError, AttributeError):
            events = []
        if not isinstance(events, list):
            events = []
        hit = any(isinstance(e, dict) and e.get("type") == "message.posted"
                  and isinstance(e.get("message"), dict) and e["message"].get("id") == msg_id for e in events)
        if r.status != 200 or not hit:
            problems.append(f"long-poll {k + 1}: status {r.status}, no message.posted for {msg_id}: {r.body[:200]!r}")
        elif r.done_at - pr.done_at > limit:
            problems.append(f"long-poll {k + 1} answered {r.done_at - pr.done_at:.2f} s after the post, over {limit} s")
    return problems
