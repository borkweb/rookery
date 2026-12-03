"""Core rule tests: the event log (R-EVT)."""
import threading
import time

from .kit import mid, rule, run_wide

DAY_MS = 24 * 3600 * 1000


def posted_ids(events):
    return [(e.get("message") or {}).get("id") for e in events if e.get("type") == "message.posted"]


@rule("R-EVT-2 events have one server-wide order, the commit order")
def evt_2(r):
    start = r.reset().at("cursor")
    ids = [mid(r.post(board=b, channel="e2")) for b in ("alpha", "beta", "alpha")]
    got = posted_ids(r.all_events(boards="alpha,beta", after=start))
    r.eq(got, ids, "the message.posted events of alpha, beta, alpha")


def evt_3_once(r):
    start = r.reset().at("cursor")
    stop = threading.Event()
    seen, errors = [], []

    def reader():
        cursor = start
        last_round = False
        while True:
            try:
                page = r.events(f"boards=alpha&after={cursor}&limit=7")
            except Exception as e:  # noqa: BLE001  reported below
                errors.append(f"the reader's pull failed: {e!r}")
                return
            seen.extend(page.at("events"))
            cursor = page.at("cursor")
            if last_round and not page.at("more"):
                return
            if stop.is_set() and not page.at("more"):
                last_round = True  # one more pull after the writers ended

    def writer(k):
        for i in range(50):
            r.post(channel="e3", text=f"w{k} {i}")

    rt = threading.Thread(target=reader, daemon=True)
    rt.start()
    results = r.at_once(8, writer, limit=300)
    stop.set()
    rt.join(120)
    for k, x in enumerate(results):
        if x is not None:
            r.fail(f"writer {k} did not finish: {x!r}")
    if rt.is_alive():
        r.fail("the reader did not finish within 120 s of the writers")
        return
    for e in errors:
        r.fail(e)
    ids = posted_ids(seen)
    r.eq(len(ids), 400, "message.posted events the reader received")
    r.eq(len(set(ids)), len(ids), "message.posted events the reader received with no repeat")
    full = r.all_events(after=start)
    r.eq([e.get("cursor") for e in seen], [e.get("cursor") for e in full],
         "the cursors the reader received, against a final full pull")


@rule("R-EVT-3 a reader never sees an event appear before one it already received: 8 writers and a paging reader "
      "(run 3 times)", race=True)
def evt_3(r):
    for n in range(1, 4):
        r.part(f"run {n} of 3", lambda: evt_3_once(r))


@rule("R-EVT-4 an events page is {events, cursor, more}, and its cursor resumes with no gap and no repeat")
def evt_4(r):
    for total, sizes, mores in ((5, [2, 2, 1], [True, True, False]), (4, [2, 2], [True, False])):
        cursor = r.reset().at("cursor")
        for i in range(total):
            r.post(channel="e4", text=f"e{i}")
        got_sizes, got_mores = [], []
        for _ in sizes:
            page = r.events(f"boards=alpha&after={cursor}&limit=2")
            got_sizes.append(len(page.at("events")))
            got_mores.append(page.at("more"))
            cursor = page.at("cursor")
        r.eq(got_sizes, sizes, f"{total} events read 2 at a time: page sizes")
        r.eq(got_mores, mores, f"{total} events read 2 at a time: more")


@rule("R-EVT-5 boards and ids are joined with OR")
def evt_5(r):
    start = r.reset().at("cursor")
    a = mid(r.post(board="alpha", channel="e5"))
    b = mid(r.post(board="beta", channel="e5"))
    root = mid(r.post(board="gamma", channel="e5"))
    reply = mid(r.need(r.post_json(f"/boards/gamma/messages/{root}/replies", {"text": "a reply"}), 201, what="reply"))
    page = r.events(f"boards=alpha&ids=test:gamma:{root}&after={start}")
    got = posted_ids(page.at("events"))
    r.true(a in got, f"the alpha post is not in the pull: {got}")
    r.true(reply in got, f"the reply in thread T is not in the pull: {got}")
    r.true(b not in got, f"the beta post is in the pull: {got}")


@rule("R-EVT-7 a long-poll returns a matching event at once, or an empty page with the head after maxWaitMs")
def evt_7(r):
    r.reset(clock=None)
    head = r.head()
    box = {}

    def poll():
        t0 = time.monotonic()
        box["a"] = r.events(f"boards=alpha&after={head}&wait=10000", expect=None, timeout=15)
        box["took"] = time.monotonic() - t0

    t = threading.Thread(target=poll, daemon=True)
    t.start()
    time.sleep(1)
    m = mid(r.post(channel="e7"))
    t.join(15)
    if "a" not in box:
        r.fail("the long-poll did not answer within 15 s")
    elif r.expect(box["a"], 200, what="the long-poll"):
        took = box["took"]
        r.true(took <= 2.0, f"the long-poll answered {took:.2f} s after it was sent, more than 2 s")
        r.true(m in posted_ids(box["a"].at("events")), "the long-poll's page lacks the post")
    r.reset(clock=None, maxWaitMs=2000)
    head = r.head()
    t0 = time.monotonic()
    a = r.events(f"boards=alpha&after={head}&wait=10000", timeout=15)
    took = time.monotonic() - t0
    r.true(1.9 <= took <= 3.0, f"with maxWaitMs 2000 and nothing posted, the long-poll answered after {took:.2f} s")
    r.eq(a.at("events"), [], "the empty long-poll's events")
    r.eq(a.at("cursor"), head, "the empty long-poll's cursor (the head)")


@rule("R-EVT-8 GET /events/head returns the cursor of the newest event")
def evt_8(r):
    r.reset()
    a = r.post(channel="e8")
    r.eq(r.head(), a.at("cursor"), "head after a post")


@rule("R-EVT-9 a write result's cursor is the position of the event it emitted")
def evt_9(r):
    start = r.reset().at("cursor")
    a = r.post(channel="e9")
    found = [e.get("cursor") for e in r.all_events(after=start)
             if e.get("type") == "message.posted" and (e.get("message") or {}).get("id") == mid(a)]
    r.eq(found, [a.at("cursor")], "the cursor of the post's message.posted event")


def evt_10_once(r, writers=4, each=25):
    r.reset()
    meta = r.need(r.get("/meta", who=None, version=None), 200, what="GET /meta").body
    limit = min(500, (meta.get("limits") or {}).get("maxPageSize", 100))
    if limit < writers * each:
        r.fail(f"maxPageSize {limit} is below the {writers * each} posts this test reads in one page")
        return
    done_at = {}

    def writer(k):
        for i in range(each):
            a = r.post(channel="c", text=f"w{k} {i}")
            done_at[mid(a)] = time.monotonic()

    box = {}
    w = threading.Thread(target=lambda: box.setdefault("w", r.at_once(writers, writer, limit=120)), daemon=True)
    w.start()
    rounds = during = 0
    while True:
        finished = not w.is_alive()
        page = r.need(r.get(f"/boards/alpha/threads?channel=c&limit={limit}"), 200, what="read channel c")
        shown = {(x.get("message") or {}).get("id") for x in page.at("threads")}
        cursor = page.at("cursor")
        pull_start = time.monotonic()
        pulled = set(posted_ids(r.all_events(after=cursor)))
        late = [p for p, t in list(done_at.items()) if t < pull_start and p not in shown and p not in pulled]
        r.true(not late, f"round {rounds}: posts that the read does not show and the pull after its cursor lacks: "
                         f"{late[:5]}")
        rounds += 1
        during += 0 if finished else 1
        if finished:
            break
    for k, x in enumerate(box.get("w") or []):
        if x is not None:
            r.fail(f"writer {k} did not finish: {x!r}")
    r.true(during >= 1, "the reader did not read while the writers ran")


@rule("R-EVT-10 a read's cursor is never later than what it shows: read then pull, with 4 writers (run 3 times)",
      race=True)
def evt_10(r):
    r.reset()
    m = mid(r.post(channel="c"))
    x = r.thread("alpha", m).at("cursor")
    p = mid(r.post(channel="c"))
    events = r.events(f"boards=alpha&after={x}").at("events")
    r.eq(posted_ids(events[:1]), [p], "the first event after the read's cursor")
    for n in range(1, 4):
        r.part(f"run {n} of 3", lambda: evt_10_once(r))


@rule("R-EVT-11 every event of this run validates against event.schema.json and has a known type", last=True)
def evt_11(r):
    run_wide(r, "R-EVT-11", ["event.schema.json"], "events")


@rule("R-EVT-12 an event's message is the message as stored right after its change")
def evt_12(r):
    start = r.reset().at("cursor")
    m = mid(r.post(channel="e12", text="before"))
    r.need(r.call("PATCH", f"/boards/alpha/messages/{m}", body={"text": "after"}), 200, what="edit")
    edited = [e for e in r.all_events(after=start) if e.get("type") == "message.edited"]
    if r.eq(len(edited), 1, "message.edited events"):
        msg = edited[0].get("message") or {}
        r.eq((msg.get("text"), msg.get("revision")), ("after", 2), "the message.edited event's text and revision")


@rule("R-EVT-13 a pull whose next event is older than eventRetentionMs gets 410 cursor_expired; a newer one does not")
def evt_13(r):
    week = 7 * DAY_MS
    r.reset(eventRetentionMs=week)
    a = r.post(channel="e13", text="A").at("cursor")
    r.post(channel="e13", text="B")
    r.advance(8 * DAY_MS)
    c = r.post(channel="e13", text="C").at("cursor")
    r.expect(r.events(f"boards=alpha&after={a}", expect=None), 410, "cursor_expired", "a pull after A's cursor")
    page = r.events(f"boards=alpha&after={c}", expect=None)
    if r.expect(page, 200, what="a pull after C's cursor"):
        r.eq(page.at("events"), [], "the pull after C's cursor")
    r.reset(eventRetentionMs=week)
    first = mid(r.post(channel="e13", text="A"))
    r.advance(8 * DAY_MS)
    x = r.thread("alpha", first).at("cursor")
    d = mid(r.post(channel="e13", text="D"))
    page = r.events(f"boards=alpha&after={x}", expect=None)
    if r.expect(page, 200, what="a pull after the 8-day-old read cursor"):
        r.eq(posted_ids(page.at("events")), [d], "the pull after the 8-day-old read cursor")
    start = r.reset(eventRetentionMs=week).at("cursor")
    r.post(channel="e13", text="E")
    r.expect(r.events(f"boards=alpha&after={start}", expect=None), 200, what="a pull after the reset's cursor")
