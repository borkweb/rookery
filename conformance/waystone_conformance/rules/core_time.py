"""Core rule tests: times, durations, cursors and order (R-TIME)."""
from .kit import instant, mid, rule, run_wide


@rule("R-TIME-1 every timestamp of this run is an RFC 3339 UTC string with a Z suffix", last=True)
def time_1(r):
    run_wide(r, "R-TIME-1", ["timestamp"], "timestamps")


@rule("R-TIME-2 a duration string such as 30m gets 400 usage")
def time_2(r):
    r.reset()
    t = mid(r.task(channel="q/t2"))
    a = r.call("POST", f"/boards/alpha/tasks/{t}/claim", body={"leaseMs": "30m"}, check_request=False)
    r.expect(a, 400, "usage", 'a claim with {"leaseMs": "30m"}')


@rule("R-TIME-3 every cursor of this run is a string", last=True)
def time_3(r):
    run_wide(r, "R-TIME-3", ["cursor"], "cursors")


@rule("R-TIME-4 the server clock decides every time, with millisecond precision")
def time_4(r):
    r.reset()
    r.set_clock("2030-01-01T00:00:00.000Z")
    p = r.post(channel="t4")
    r.eq(instant(p.at("message", "createdAt")), instant("2030-01-01T00:00:00.000Z"), "a post's createdAt")
    t = mid(r.task(channel="q/t4"))
    c = r.claim("alpha", t, leaseMs=60000)
    r.eq(instant(c.at("until")), instant("2030-01-01T00:01:00.000Z"), "a claim's until with leaseMs 60000")
    r.set_clock("2030-01-01T00:00:00.500Z")
    t2 = mid(r.task(channel="q/t4"))
    c = r.claim("alpha", t2, leaseMs=1000)
    r.eq(instant(c.at("until")), instant("2030-01-01T00:00:01.500Z"), "a claim's until with leaseMs 1000 at .500")
    r.advance(999)
    r.eq(r.task_view("alpha", t2).get("state"), "claimed", "the task 999 ms later")
    r.advance(2)
    r.eq(r.task_view("alpha", t2).get("state"), "ready", "the task 1001 ms later")


@rule("R-TIME-5 every order uses insertion order, not createdAt")
def time_5(r):
    r.reset()
    ids = [mid(r.post(channel="t5", text=t)) for t in ("a", "b", "c")]
    page = r.need(r.get("/boards/alpha/threads?channel=t5"), 200, what="read channel t5")
    listed = [th.get("message", {}).get("id") for th in page.at("threads")]
    r.eq(listed, ids[::-1], "the channel page under a frozen clock (c, b, a)")
    t1 = mid(r.task(channel="q5/x", text="t1"))
    mid(r.task(channel="q5/x", text="t2"))
    a = r.need(r.post_json("/boards/alpha/tasks/claim-ready", {"channel": "q5/"}), 200, what="claim-ready in q5/")
    r.eq(a.at("message", "id"), t1, "the task that claim-ready claims")
