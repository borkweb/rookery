"""Core rule tests: idempotency keys (R-IDEM)."""
import hashlib
import time

from .kit import URL_PROOF, Stop, mid, rule

SIX_DAYS_MS = 6 * 24 * 3600 * 1000


def posted_cursor(r, message_id, boards="alpha"):
    """The cursor of the message.posted event of message_id."""
    found = [e for e in r.all_events(boards=boards)
             if e.get("type") == "message.posted" and (e.get("message") or {}).get("id") == message_id]
    if len(found) != 1:
        raise Stop(f"{len(found)} message.posted events for {message_id}, expected 1")
    return found[0].get("cursor")


def events_of(r, kind, message_id, boards="alpha"):
    return [e for e in r.all_events(boards=boards)
            if e.get("type") == kind and (e.get("message") or {}).get("id") == message_id]


@rule("R-IDEM-1 an Idempotency-Key that breaks the grammar gets 400 usage")
def idem_1(r):
    r.reset()
    r.expect(r.post(channel="i1", key="a" * 129, expect=None), 400, "usage", "a post with a 129-character key")


@rule("R-IDEM-2 a create repeated with its key returns the object as stored now, with the original event's cursor")
def idem_2(r):
    r.reset()
    first = r.post(channel="idem/x", text="first", key="job:1")
    m = mid(first)
    head = r.head()
    again = r.post(channel="other/channel", text="different", key="job:1", expect=None)
    if r.expect(again, 200, what="the same key with another channel and text"):
        r.eq(again.body.get("replayed"), True, "replayed")
        r.eq(again.at("message", "id"), m, "the replay's message.id")
        r.eq(again.at("message", "channel"), "idem/x", "the replay's channel")
    r.eq(r.head(), head, "head after the replay")
    r.need(r.call("PATCH", f"/boards/alpha/messages/{m}", body={"text": "edited"}), 200, what="edit the post")
    again = r.post(channel="idem/x", text="first", key="job:1", expect=None)
    if r.expect(again, 200, what="the repeat after the edit"):
        r.eq(again.at("message", "text"), "edited", "the replay's text after the edit")
        r.eq(again.at("message", "revision"), 2, "the replay's revision after the edit")
        r.eq(again.at("cursor"), posted_cursor(r, m), "the replay's cursor (the original message.posted cursor)")
    r.need(r.post_json(f"/boards/alpha/messages/{m}/move", {"to": "beta"}), 200, what="move the post to beta")
    again = r.post(channel="idem/x", text="first", key="job:1", expect=None)
    if r.expect(again, 200, what="the repeat on alpha after the move"):
        r.eq(again.at("ref"), f"test:beta:{m}", "the replay's ref after the move")

    created = r.task(channel="q/i2", text="claimed at create", key="tc:1", claim=True)
    t = mid(created)
    r.need(r.call("PATCH", f"/boards/alpha/messages/{t}", body={"text": "root edited"}), 200, what="edit the root")
    again = r.task(channel="q/i2", text="claimed at create", key="tc:1", claim=True, expect=None)
    if r.expect(again, 200, what="the repeat of the create with claim"):
        r.eq(again.body.get("replayed"), True, "replayed")
        for k in ("epoch", "token", "cursor", "message"):
            r.eq(again.body.get(k), created.body.get(k), f"the replay's {k}, as first returned")

    root = mid(r.post(channel="i2r", text="a root"))
    r.need(r.post_json("/boards/alpha/tasks", {"root": root}, key="tr:1"), 201, what="a task from a root")
    created = task_created_cursor(r, root)
    r.post(channel="elsewhere", text="later")
    again = r.need(r.post_json("/boards/alpha/tasks", {"root": root}, key="tr:1"), 200, what="the repeat of tr:1")
    r.eq(again.at("cursor"), created, "the replay's cursor (the task.created cursor)")


def task_created_cursor(r, root):
    """The cursor of the root's task.created event, read from the events. A create answers with the cursor of its last
    event (task.ready for a ready task, R-EVT-9); a replay answers with this one (R-IDEM-2)."""
    found = [e.get("cursor") for e in r.all_events()
             if e.get("type") == "task.created" and (e.get("message") or {}).get("id") == root]
    if len(found) != 1:
        r.fail(f"task.created events of {root}: {len(found)}, expected 1")
        raise Stop()
    return found[0]


@rule("R-IDEM-3 the key scope is (actor, board, kind)")
def idem_3(r):
    cases = [
        ("alice and bob", [dict(who="alice"), dict(who="bob")]),
        ("alice/claude:a and alice/claude:b", [dict(agent="claude:a"), dict(agent="claude:b")]),
        ("alice on alpha and on beta", [dict(board="alpha"), dict(board="beta")]),
    ]
    for what, posts in cases:
        r.reset()
        answers = [r.post(channel="i3", key="same", expect=None, **p) for p in posts]
        ok = all(r.expect(a, 201, what=f"{what}: a post with key same") for a in answers)
        if ok:
            r.true(mid(answers[0]) != mid(answers[1]), f"{what}: one message for two scopes")
    r.reset()
    p = r.post(channel="i3", key="k", expect=None)
    # Outside q/ and r/: claim-ready takes the oldest ready task of its subtree (R-CLAIM-7).
    t = r.task(channel="i3/k", key="k", expect=None)
    if r.expect(p, 201, what="a post with k") and r.expect(t, 201, what="a task create with k"):
        r.true(mid(p) != mid(t), "a post and a task create with one key made one message")
    q = mid(r.task(channel="q/x", text="in q"))
    s = mid(r.task(channel="r/x", text="in r"))
    first = r.post_json("/boards/alpha/tasks/claim-ready", {"channel": "q/"}, key="cr")
    if r.expect(first, 200, what="claim-ready in q/ with key cr"):
        r.eq(first.at("message", "id"), q, "the task claimed in q/")
    second = r.post_json("/boards/alpha/tasks/claim-ready", {"channel": "r/"}, key="cr")
    if r.expect(second, 200, what="claim-ready in r/ with key cr"):
        r.eq(second.at("message", "id"), s, "the task claimed in r/")
        r.true(second.body.get("replayed") is not True, "claim-ready in r/ with key cr is a replay")
    hashes = []
    for data in (b"first bytes", b"second bytes"):
        h = hashlib.sha256(data).hexdigest()
        a = r.call("PUT", f"/files/{h}", key="same-file", raw=data,
                   headers={"Content-Type": "text/plain", "Waystone-File-Name": "f.txt"})
        if r.expect(a, 201, what=f"upload {data.decode()} with key same-file"):
            r.eq(a.body.get("sha256"), h, f"the hash of {data.decode()}")
        hashes.append(h)
    for h in hashes:
        r.expect(r.call("HEAD", f"/files/{h}"), 200, what=f"HEAD /files/{h[:12]}…")


@rule("R-IDEM-4 a repeated write returns its stored response with replayed: true and does not run again")
def idem_4(r):
    r.reset()
    t = mid(r.task(channel="q/i4"))
    c = r.claim("alpha", t, key="c1")
    r.eq(c.at("epoch"), 1, "the first claim's epoch")
    again = r.claim("alpha", t, key="c1", expect=None)
    if r.expect(again, 200, what="the repeated claim"):
        r.eq(again.body.get("replayed"), True, "replayed")
        r.eq((again.body.get("epoch"), again.body.get("token")), (c.at("epoch"), c.at("token")),
             "the replay's epoch and token")
    r.eq(len(events_of(r, "task.claimed", t)), 1, "task.claimed events")
    body = {"proof": URL_PROOF, "epoch": c.at("epoch"), "token": c.at("token")}
    r.need(r.post_json(f"/boards/alpha/tasks/{t}/complete", body, key="d1"), 200, what="complete with d1")
    again = r.post_json(f"/boards/alpha/tasks/{t}/complete", body, key="d1")
    if r.expect(again, 200, what="the repeated complete (not task_finished)"):
        r.eq(again.body.get("replayed"), True, "replayed")


@rule("R-IDEM-5 a request that fails records no key, so a retry runs again")
def idem_5(r):
    r.reset()
    t = mid(r.task(channel="q/i5"))
    c = r.claim("alpha", t)
    hold = {"epoch": c.at("epoch"), "token": c.at("token")}
    r.expect(r.post_json(f"/boards/alpha/tasks/{t}/complete", {"proof": [], **hold}, key="p1"), 422,
             "proof_required", "complete without proof, key p1")
    a = r.post_json(f"/boards/alpha/tasks/{t}/complete", {"proof": URL_PROOF, **hold}, key="p1")
    if r.expect(a, 200, what="complete with proof, key p1"):
        r.true(a.body.get("replayed") is not True, "the complete with proof is a replay")


def sixteen(r, what, send, n=16):
    """n requests at once; the answers, each checked as 2xx."""
    results = r.at_once(n, lambda k: send())
    answers = []
    for k, a in enumerate(results):
        if not hasattr(a, "status"):
            r.fail(f"{what}: request {k} had no answer: {a!r}")
        else:
            answers.append(a)
    return answers


def retry_settles(r, what, send, deadline=40.0):
    """The retry of an abandoned request: within 10 s a replay, a fresh run, or 503 with Retry-After, never 409. A 503
    is retried until the answer is 200 or 201."""
    end = time.monotonic() + deadline
    while True:
        t0 = time.monotonic()
        a = send()
        took = time.monotonic() - t0
        r.true(took <= 10.5, f"{what}: the retry took {took:.1f} s, more than 10 s")
        if a.status == 503:
            r.true(a.has_header("Retry-After"), f"{what}: 503 without Retry-After")
            if time.monotonic() > end:
                r.fail(f"{what}: still 503 after {deadline:.0f} s")
                return
            time.sleep(1)
            continue
        r.true(a.status in (200, 201), f"{what}: the retry answered {a.what()}, expected a replay, a fresh run or 503")
        return


@rule("R-IDEM-6 requests with one key are serialized: 16 at once take effect once (repeated 5 times)", race=True)
def idem_6(r):
    for n in range(1, 6):
        r.part(f"run {n} of 5", lambda: idem_6_once(r))


def idem_6_once(r):
    r.reset()
    posts = sixteen(r, "16 posts with key race:1",
                    lambda: r.call("POST", "/boards/alpha/messages", key="race:1",
                                   body={"channel": "race", "text": "x"}))
    r.true(all(a.status in (200, 201) for a in posts), f"16 posts with key race:1: {[a.status for a in posts]}")
    ids = {(a.body.get("message") or {}).get("id") for a in posts if isinstance(a.body, dict)}
    r.eq(len(ids), 1, "message IDs among the 16 posts")
    r.eq(sum(1 for a in posts if isinstance(a.body, dict) and a.body.get("replayed") is True), 15,
         "posts with replayed: true")
    if len(ids) == 1:
        r.eq(len(events_of(r, "message.posted", ids.pop())), 1, "message.posted events for race:1")

    post = {"channel": "k10", "text": "abandoned"}
    r.abandon("POST", "/boards/alpha/messages", key="k10", body=post)
    retry_settles(r, "the post k10", lambda: r.call("POST", "/boards/alpha/messages", key="k10", body=post))
    posted = [e for e in r.all_events() if e.get("type") == "message.posted"
              and (e.get("message") or {}).get("channel") == "k10"]
    r.eq(len(posted), 1, "message.posted events for k10")

    t = mid(r.task(channel="q/i6"))
    claims = sixteen(r, "16 claims with key race:c", lambda: r.claim("alpha", t, key="race:c", expect=None))
    r.true(all(a.status == 200 for a in claims), f"16 claims with key race:c: {[a.status for a in claims]}")
    pairs = {(a.body.get("epoch"), a.body.get("token")) for a in claims if isinstance(a.body, dict)}
    r.eq(len(pairs), 1, "epoch and token pairs among the 16 claims")
    r.eq(sum(1 for a in claims if isinstance(a.body, dict) and a.body.get("replayed") is True), 15,
         "claims with replayed: true")
    r.eq(len(events_of(r, "task.claimed", t)), 1, "task.claimed events")

    if len(pairs) == 1:
        epoch, token = next(iter(pairs))
        body = {"proof": URL_PROOF, "epoch": epoch, "token": token}
        path = f"/boards/alpha/tasks/{t}/complete"
        r.abandon("POST", path, key="k9", body=body)
        retry_settles(r, "the complete k9", lambda: r.call("POST", path, key="k9", body=body))
        r.eq(len(events_of(r, "task.completed", t)), 1, "task.completed events after k9")


@rule("R-IDEM-7 a claim key is kept for at least 6 days")
def idem_7(r):
    r.reset()
    t = mid(r.task(channel="q/i7"))
    r.claim("alpha", t, key="keep")
    r.advance(SIX_DAYS_MS)
    a = r.claim("alpha", t, key="keep", expect=None)
    if r.expect(a, 200, what="the claim repeated 6 days later"):
        r.eq(a.body.get("replayed"), True, "replayed")


@rule("R-IDEM-8 a task create from a root that is already a task returns that task as a replay")
def idem_8(r):
    r.reset()
    root = mid(r.post(channel="i8"))
    r.need(r.post_json("/boards/alpha/tasks", {"root": root}), 201, what="a task from root R")
    created = task_created_cursor(r, root)
    again = r.post_json("/boards/alpha/tasks", {"root": root})
    if r.expect(again, 200, what="a task from R again, with no key"):
        r.eq(again.body.get("replayed"), True, "replayed")
        r.eq(again.at("cursor"), created, "the replay's cursor (the task.created cursor)")


@rule("R-IDEM-9 a claim replay after the claim ended returns token: null")
def idem_9(r):
    r.reset()
    t = mid(r.task(channel="q/i9"))
    c = r.claim("alpha", t, key="c2")
    r.need(r.post_json(f"/boards/alpha/tasks/{t}/release", {"epoch": c.at("epoch"), "token": c.at("token")}), 200,
           what="release")
    a = r.claim("alpha", t, key="c2", expect=None)
    if r.expect(a, 200, what="the claim repeated after the release"):
        r.eq(a.body.get("replayed"), True, "replayed")
        r.eq(a.body.get("epoch"), c.at("epoch"), "the replay's epoch")
        r.true("token" in a.body and a.body["token"] is None,
               f"the replay's token is {a.body.get('token', 'absent')!r}")
    r.eq(r.task_view("alpha", t).get("state"), "ready", "the task after the replay")
    t2 = mid(r.task(channel="q/i9", text="lapses"))
    r.claim("alpha", t2, key="c3", leaseMs=60000)
    r.advance(61000)
    r.post(channel="i9")
    a = r.claim("alpha", t2, key="c3", expect=None)
    if r.expect(a, 200, what="the claim repeated after the lapse"):
        r.true("token" in a.body and a.body["token"] is None,
               f"the replay's token is {a.body.get('token', 'absent')!r}")
