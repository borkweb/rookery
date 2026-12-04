"""Core rule tests: the board snapshot (R-SNAP-1 to R-SNAP-7), new in 0.4.0 behind the capability board-snapshot."""
import urllib.parse

from .kit import EVERY, Stop, board, mid, rule, sha256

CAP = "board-snapshot"
STUB_KEYS = ["board", "id", "ref", "status", "stub"]
SLIM_KEYS = sorted(STUB_KEYS + ["kind"])
MAX_BODY = 4_194_304


def slim(link):
    """A link as a snapshot page shows it (R-SNAP-6): the thread read's link with no message or task in its target."""
    out = dict(link)
    if isinstance(out.get("target"), dict):
        out["target"] = {k: v for k, v in out["target"].items() if k not in ("message", "task")}
    return out


def no_carol(name):
    """A board that carol cannot read."""
    return board(name, {"alice": EVERY, "bob": EVERY, "dave": EVERY})


def snap(r, b="alpha", who="alice", expect=200, **query):
    a = r.get(f"/boards/{b}/snapshot" + (f"?{urllib.parse.urlencode(query)}" if query else ""), who=who)
    if expect is not None:
        r.need(a, expect, what=f"{who}'s snapshot of {b} {query}")
    return a


def paging(r, b="alpha", who="alice", limit=None):
    """Every page of one paging, from the start. Checks on each page that `more` is true exactly when `next` is there."""
    out, after = [], None
    for n in range(1, 10001):
        q = {k: v for k, v in (("limit", limit), ("after", after)) if v is not None}
        page = snap(r, b, who, **q).body
        out.append(page)
        r.eq(page.get("more"), "next" in page, f"page {n} of {b}: more against the presence of next")
        if not page.get("more"):
            return out
        after = page.get("next")
    r.fail(f"the snapshot of {b} did not end within 10000 pages")
    return out


def ids_of(pages):
    return [m.get("id") for p in pages for m in p.get("messages", [])]


def reply(r, m, b="alpha", who="alice", text="a reply"):
    return mid(r.need(r.post_json(f"/boards/{b}/messages/{m}/replies", {"text": text}, who=who), 201,
                      what=f"reply to {m}"))


def delete(r, m, b="alpha", who="alice"):
    r.need(r.call("DELETE", f"/boards/{b}/messages/{m}", who=who), 200, what=f"delete {m}")


def move(r, m, frm, to, who="alice"):
    r.need(r.call("POST", f"/boards/{frm}/messages/{m}/move", who=who, body={"to": to}), 200,
           what=f"move {m} from {frm} to {to}")


def link(r, b, source, to, who="alice"):
    return r.need(r.call("POST", f"/boards/{b}/messages/{source}/links", who=who, body={"to": to}), 201,
                  what=f"link {source} to {to}")


@rule("R-SNAP-1 a snapshot pages through every undeleted message, roots and replies, in insertion order, with the "
      "tasks and links of its roots; 403 for a board the person cannot read, 404 for an unknown board",
      capability=CAP)
def snap_1(r):
    r.reset(boards=[no_carol("alpha"), board("beta"), board("gamma"), board("delta", {"alice": EVERY, "carol": ["read"]})])
    a, b, c = (mid(r.post(channel="s1", text=t)) for t in ("A", "B", "C"))
    r1 = reply(r, a, text="R1")
    r2 = reply(r, b, text="R2")
    d = mid(r.post(channel="s1", text="D"))
    delete(r, d)
    pages = paging(r, limit=1)
    r.eq(len(pages), 5, "pages with limit=1")
    r.eq(ids_of(pages), [a, b, c, r1, r2], "the messages of the pages, in order (A, B, C, R1, R2)")
    r.true(d not in ids_of(pages), "the deleted message D is in a page")
    t = mid(r.task(channel="q/s1", text="T"))
    lid = link(r, "alpha", t, f"alpha:{a}").at("link", "id")
    pages = paging(r, limit=1)
    for p in pages:
        here = [m.get("id") for m in p.get("messages", [])]
        refs = [x.get("ref", "").rsplit(":", 1)[-1] for x in p.get("tasks", [])]
        links = [x.get("id") for x in p.get("links", [])]
        if t in here:
            r.eq(refs, [t], "the tasks of the page that holds T")
            r.eq(links, [lid], "the links of the page that holds T")
        else:
            r.eq((refs, links), ([], []), f"the tasks and links of a page without T (it holds {here})")
    r.true(any(t in [m.get("id") for m in p.get("messages", [])] for p in pages), "no page holds the task T")
    # Two linked roots on one page: each one's links are there, with targets in the R-SNAP-6 form.
    u = mid(r.post(channel="s1", text="U"))
    lid2 = link(r, "alpha", u, f"alpha:{b}").at("link", "id")
    page = snap(r).body
    r.eq(sorted(x.get("id") for x in page.get("links", [])), sorted([lid, lid2]), "the links of one page with two linked roots")
    for x in page.get("links", []):
        r.eq(sorted(x.get("target") or {}), SLIM_KEYS, f"the keys of link {x.get('id')}'s target")
    r.post(board="delta", channel="s1", text="for a reader")
    r.need(snap(r, "delta", who="carol", expect=None), 200, what="carol's snapshot of delta, where she has read only")
    r.need(snap(r, "alpha", who="carol", expect=None), 403, "forbidden", what="carol's snapshot of alpha")
    r.need(snap(r, "nosuch", expect=None), 404, "board_not_found", what="the snapshot of an unknown board")


@rule("R-SNAP-2 limit, next and more; a page token names a position that survives a delete, and a token from "
      "elsewhere, a bad limit or garbage gets 400 usage, after the board and read checks", capability=CAP)
def snap_2(r):
    r.reset(boards=[no_carol("alpha"), board("beta"), board("gamma")])
    m1, m2, m3 = (mid(r.post(channel="s2", text=t)) for t in ("M1", "M2", "M3"))
    first = snap(r, limit=2).body
    r.eq(([m.get("id") for m in first.get("messages", [])], first.get("more"), "next" in first), ([m1, m2], True, True),
         "page 1 with limit=2: messages, more and next")
    token = first.get("next")
    rest = snap(r, after=token).body
    r.eq(([m.get("id") for m in rest.get("messages", [])], rest.get("more"), "next" in rest), ([m3], False, False),
         "after=<next>: messages, more and next")
    delete(r, m2)
    again = snap(r, after=token).body
    r.eq([m.get("id") for m in again.get("messages", [])], [m3], "the same after=<next> once M2 is deleted")
    r.need(snap(r, after="garbage", expect=None), 400, "usage", what="after=garbage")
    for t in ("B1", "B2"):
        r.post(board="beta", channel="s2", text=t)
    beta_next = snap(r, "beta", limit=1).body.get("next")
    r.need(snap(r, after=beta_next, expect=None), 400, "usage", what="a next of beta's snapshot sent to alpha")
    for bad in ("0", "-1", "1.5", "x"):
        r.need(snap(r, limit=bad, expect=None), 400, "usage", what=f"limit={bad}")
    r.need(snap(r, "alpha", who="carol", expect=None, limit=0), 403, "forbidden",
           what="carol's limit=0 on alpha (read comes before limit)")
    r.need(snap(r, "nosuch", expect=None, limit=0), 404, "board_not_found",
           what="limit=0 on an unknown board (the board comes first)")
    meta = r.need(r.get("/meta", who=None, version=None), 200, what="GET /meta").body
    cap = (meta.get("limits") or {}).get("maxPageSize", 100)
    for i in range(cap + 1):
        r.post(board="gamma", channel="s2", text=f"g{i}")
    big = snap(r, "gamma", limit=cap + 1).body
    r.eq((len(big.get("messages", [])), big.get("more")), (cap, True), f"limit={cap + 1} with maxPageSize {cap}")


def events_after(r, b, cursor):
    return r.all_events(boards=b, after=cursor)


@rule("R-SNAP-3 the first page's cursor: a post between pages arrives as an event after it, a thread moved in "
      "between pages comes right with one thread read, and a thread moved out shows message.moved from the board",
      capability=CAP)
def snap_3(r):
    r.reset()
    r.post(channel="s3", text="M1")
    r.post(channel="s3", text="M2")
    p1 = snap(r, limit=1).body
    m3 = mid(r.post(channel="s3", text="M3"))
    rest = snap(r, after=p1.get("next")).body
    while rest.get("more"):
        rest = snap(r, after=rest.get("next")).body
    posted = [(e.get("message") or {}).get("id") for e in events_after(r, "alpha", p1.get("cursor"))
              if e.get("type") == "message.posted"]
    r.true(m3 in posted, f"M3's message.posted is not in the events after page 1's cursor: {posted}")

    r.part("a thread moved in between pages", lambda: moved_in(r))

    r.reset()
    tt = mid(r.post(channel="s3", text="T"))
    r.post(channel="s3", text="U")
    p1 = snap(r, limit=1).body
    move(r, tt, "alpha", "beta")
    moved = [e for e in events_after(r, "alpha", p1.get("cursor")) if e.get("type") == "message.moved"]
    r.eq([(e.get("board"), (e.get("payload") or {}).get("from"), (e.get("message") or {}).get("id")) for e in moved],
         [("alpha", "alpha", tt)], "the message.moved events on alpha after page 1's cursor: board, from, id")


def moved_in(r):
    r.reset()
    n = mid(r.post(board="beta", channel="s3", text="N"))
    reply(r, n, b="beta", text="NR")
    r.post(channel="s3", text="M1")
    r.post(channel="s3", text="M2")
    pages = [snap(r, limit=1).body]
    move(r, n, "beta", "alpha")
    while pages[-1].get("more"):
        pages.append(snap(r, limit=1, after=pages[-1].get("next")).body)
    copy = {m["id"]: m for p in pages for m in p.get("messages", [])}
    reread = set()
    for e in events_after(r, "alpha", pages[0].get("cursor")):
        m, t, pay = e.get("message") or {}, e.get("type", ""), e.get("payload") or {}
        root = m.get("re") or m.get("id")
        if t == "message.moved" and pay.get("from") == "alpha":
            copy = {k: v for k, v in copy.items() if k != root and v.get("re") != root}
            continue
        if t == "message.deleted":
            copy.pop(m.get("id"), None)
        elif m.get("id"):
            copy[m["id"]] = m
        if (t == "message.moved" and pay.get("to") == "alpha") or t.startswith(("task.", "link.")):
            reread.add(root)
    r.true(n in reread, f"no message.moved to alpha names N among the events after page 1's cursor")
    for root in reread:
        th = r.thread("alpha", root).body
        for m in [th.get("message")] + list(th.get("replies") or []):
            copy[m["id"]] = m
    fresh = {m["id"]: m for p in paging(r) for m in p.get("messages", [])}
    r.eq(sorted(copy), sorted(fresh), "the message IDs: pages, events and thread reads against a fresh snapshot")
    for k in sorted(set(copy) & set(fresh)):
        r.eq(copy[k], fresh[k], f"the record of {k} against a fresh snapshot")


@rule("R-SNAP-4 a page shows what a thread read by the same person shows: the claim but never its token, and a link "
      "to a board the reader cannot read as a stub", capability=CAP)
def snap_4(r):
    r.reset(boards=[no_carol("alpha"), board("beta")])
    t = mid(r.task(channel="q/s4", text="claimed"))
    token = r.claim("alpha", t).at("token")
    raw = snap(r, "alpha", who="bob")
    text = raw.resp.body.decode("utf-8", "replace")
    r.true(token not in text, "bob's snapshot of alpha contains the claim token")
    r.true(sha256(token.encode()) not in text, "bob's snapshot of alpha contains the SHA-256 of the claim token")
    views = {x.get("ref", "").rsplit(":", 1)[-1]: x.get("task") for x in raw.body.get("tasks", [])}
    r.eq(views.get(t), r.thread("alpha", t, who="bob").at("task"), "the task view against bob's thread read")
    r.eq((views.get(t) or {}).get("claim", {}).get("by"), "alice", "the claim in the task view")
    m = mid(r.post(channel="s4", text="target"))
    src = mid(r.post(board="beta", channel="s4", text="source"))
    link(r, "beta", src, f"alpha:{m}")
    pages = paging(r, "beta", who="carol")
    links = [x for p in pages for x in p.get("links", [])]
    r.eq(len(links), 1, "the links in carol's snapshot of beta")
    target = (links[0] if links else {}).get("target") or {}
    r.eq(sorted(target), STUB_KEYS, "the keys of the link target on alpha, which carol cannot read")
    r.eq(target.get("stub"), True, "the target's stub flag")
    for p in pages:
        for msg in p.get("messages", []):
            root = msg.get("re") or msg.get("id")
            th = r.thread("beta", root, who="carol").body
            shown = {x["id"]: x for x in [th.get("message")] + list(th.get("replies") or [])}
            r.eq(msg, shown.get(msg.get("id")), f"carol's page record of {msg.get('id')} against her thread read")
            if msg.get("id") == src:
                r.eq(links, [slim(x) for x in th.get("links") or []],
                     "the page's links against carol's thread read of the source, with no message or task in a target")


@rule("R-SNAP-5 GET /meta lists board-snapshot, and the snapshot answers 200 with a snapshotPage", capability=CAP)
def snap_5(r):
    r.reset()
    meta = r.need(r.get("/meta", who=None, version=None), 200, what="GET /meta").body
    r.true(CAP in (meta.get("capabilities") or []), f"GET /meta does not list {CAP}: {meta.get('capabilities')}")
    r.post(channel="s5")
    page = snap(r).body
    errors = r.spec.errors("envelopes.schema.json#/$defs/snapshotPage", page)
    r.eq(errors, [], "the page against envelopes.schema.json#/$defs/snapshotPage")


@rule("R-SNAP-6 a snapshot page's link targets carry ref, board, id, status, stub and kind, with no message or task; "
      "a stub is unchanged, and a thread read keeps the full target", capability=CAP)
def snap_6(r):
    r.reset(boards=[no_carol("alpha"), board("beta")])
    text = "x" * 500
    t = mid(r.task(channel="q/s6", text=text))
    a = mid(r.post(channel="s6", text="A"))
    lid = link(r, "alpha", a, f"alpha:{t}").at("link", "id")
    raw = snap(r, "alpha", who="bob")
    links = [x for x in raw.body.get("links", []) if x.get("id") == lid]
    r.eq(len(links), 1, "the link A to T in bob's snapshot of alpha")
    target = (links[0] if links else {}).get("target") or {}
    r.eq(sorted(target), SLIM_KEYS, "the keys of the link's target")
    r.eq((target.get("stub"), target.get("kind")), (False, "task"), "the target's stub and kind")
    th = r.thread("alpha", a, who="bob").body
    full = next((x for x in th.get("links") or [] if x.get("id") == lid), {})
    r.eq(target.get("status"), (full.get("target") or {}).get("status"), "the target's status against bob's thread read")
    r.eq(raw.resp.body.decode("utf-8", "replace").count(text), 1, "the times the raw body holds T's text")
    r.true({"message", "task"} <= set(full.get("target") or {}), "bob's thread read of A shows the full target")
    m = mid(r.post(channel="s6", text="target"))
    src = mid(r.post(board="beta", channel="s6", text="source"))
    link(r, "beta", src, f"alpha:{m}")
    stubs = [x.get("target") or {} for p in paging(r, "beta", who="carol") for x in p.get("links", [])]
    r.eq([sorted(x) for x in stubs], [STUB_KEYS], "the target keys of the link to alpha in carol's snapshot of beta")


@rule("R-SNAP-7 a page body is at most 4 MiB, a page that ends early has more and next, and a page always holds at "
      "least one message", capability=CAP)
def snap_7(r):
    r.reset()
    labels = {f"k{i}": "v" * 256 for i in range(16)}
    roots = [mid(r.post(channel="s7", text="\U0001F600" * 10000, labels=labels)) for _ in range(100)]
    pages, after = [], None
    for n in range(1, 201):
        q = {"limit": 100, **({"after": after} if after else {})}
        raw = snap(r, **q)
        size = len(raw.resp.body)
        r.true(size <= MAX_BODY, f"page {n} has {size} bytes, more than {MAX_BODY}")
        page = raw.body
        r.true(len(page.get("messages", [])) >= 1, f"page {n} holds no message")
        r.eq(page.get("more"), "next" in page, f"page {n}: more against the presence of next")
        pages.append(page)
        if not page.get("more"):
            break
        after = page.get("next")
    first = pages[0] if pages else {}
    r.true(len(first.get("messages", [])) < 100 and first.get("more") is True,
           f"the first page holds {len(first.get('messages', []))} messages with more {first.get('more')}")
    r.eq(ids_of(pages), roots, "the roots of the pages, in order, none twice")
    snap_7_edge(r)


def snap_7_edge(r):
    """R-SNAP-7 at the byte: a page that would be 1 byte over the bound with message T, the next field, every comma and
    a task root just before T counted, must end before T. The sizes come from edits of two messages, measured on the
    page itself."""
    r.reset()
    labels = {f"k{i}": "v" * 256 for i in range(16)}
    full = dict(channel="s7e", text="\U0001F600" * 10000, labels=labels)
    ids = [mid(r.post(**full)) for _ in range(3)]
    p1, p2 = (len(snap(r, limit=n).resp.body) for n in (1, 2))
    step = p2 - p1
    count = (MAX_BODY - (p1 - step) - 7500) // step
    if not r.true(0 < count <= 96, f"{count} full messages fill the page, with {step} bytes each"):
        raise Stop()
    ids += [mid(r.post(**full)) for _ in range(count - 3)]
    grow = mid(r.post(channel="s7e", text="x"))
    ids += [grow, mid(r.task(channel="q/s7e", text="a task root near the bound"))]
    t = mid(r.post(channel="s7e", text="x" * 1000, labels=labels))
    ids += [t, mid(r.post(channel="s7e", text="the tail"))]
    k = len(ids) - 1

    def edit(m, text):
        r.need(r.call("PATCH", f"/boards/alpha/messages/{m}", body={"text": text}), 200, what=f"edit {m}")

    def size():
        raw = snap(r, limit=k)
        r.eq(ids_of([raw.body]), ids[:k], f"the page of {k} messages, before T is sized")
        return len(raw.resp.body)

    # Grow message `grow` to leave about 8000 bytes, then size T to the byte.
    edit(grow, "x")
    s0 = size()
    edit(grow, "\U0001F600" * 1000)
    per = (size() - s0) / 1000
    edit(grow, "\U0001F600" * max(0, int((MAX_BODY - s0 - 8000) // per)))
    edit(t, "x" * 1000)
    s1 = size()
    edit(t, "x" * 1100)
    r.eq(size() - s1, 100, "the page's growth for 100 more characters of T")
    need = MAX_BODY + 1 - s1
    if not r.true(0 < need <= 9000, f"T needs {need} more bytes"):
        raise Stop()
    edit(t, "x" * (1000 + need))
    raw = snap(r, limit=k)
    body = len(raw.resp.body)
    r.true(body <= MAX_BODY, f"a page whose body with T would be {MAX_BODY + 1} bytes has {body} bytes")
    r.eq(ids_of([raw.body]), ids[:k - 1], "that page ends before T")
    r.eq(ids_of(paging(r, limit=k)), ids, "the pages, in order, none twice")
