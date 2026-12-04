"""Core rule tests: the read bounds (R-BOUND-1 to R-BOUND-8, DEFAULT D-113), new in 0.4.0. Every read of many records
pages at 4 MiB of UTF-8 JSON, and `GET /refs` takes at most 100 IDs.

The fixtures are large: each test writes a few hundred messages of 10,000 U+1F600 characters (40,000 bytes each), or a
block of about 4 MiB, so that a page passes the bound."""
import json
import urllib.parse

from .kit import Stop, mid, rule
from .mcp_session import Mcp, ok

MAX_BODY = 4_194_304
EMOJI = "\U0001F600" * 10000
LABELS = {f"k{i}": "v" * 256 for i in range(16)}
BIG_SCHEMA = {"type": "object", "properties": {"s": {"type": "string"}}}
HUGE = 4_200_000
PAGES = 1000


def query(**kw):
    return urllib.parse.urlencode({k: v for k, v in kw.items() if v is not None})


def size(a):
    return len(a.resp.body)


def bounded(r, pages, what):
    """Every body of the pages is at most 4 MiB."""
    for n, a in enumerate(pages, 1):
        r.true(size(a) <= MAX_BODY, f"{what}: page {n} has {size(a)} bytes, more than {MAX_BODY}")


def unique(r, ids, what):
    r.eq(len(set(ids)), len(ids), f"{what}: the number of distinct records against the number of records")


def big_root(r, board, s, channel="b", text="a big block"):
    """A root with a big@1 block whose s is `s` ASCII characters; big@1 must exist on the board."""
    return mid(r.post(board=board, channel=channel, text=text, blocks=[{"schema": "big@1", "data": {"s": "x" * s}}]))


def reply(r, root, text, board="alpha"):
    return mid(r.need(r.post_json(f"/boards/{board}/messages/{root}/replies", {"text": text}), 201,
                      what=f"reply to {root}"))


def link(r, source, target, board="alpha", target_board="alpha"):
    return r.need(r.post_json(f"/boards/{board}/messages/{source}/links", {"to": f"{target_board}:{target}"}), 201,
                  what=f"link {source} to {target}")


# --- the task list (R-BOUND-1, R-BOUND-2) ---

def task_ids(a):
    return [(t.get("message") or {}).get("id") for t in (a.body or {}).get("tasks") or []]


def tasks(r, b="alpha", expect=200, **q):
    a = r.get(f"/boards/{b}/tasks?{query(**q)}")
    if expect is not None:
        r.need(a, expect, what=f"{b}'s task list {q}")
    return a


def task_pages(r, b="alpha", **q):
    """Every page of one paging of the task list, from the start, by after. Checks on each page that next is there
    exactly when more is true."""
    out, after = [], None
    for n in range(1, PAGES + 1):
        a = tasks(r, b, **q, after=after)
        out.append(a)
        more = a.body.get("more")
        r.eq("next" in a.body, more is True, f"page {n} of {b}'s task list {q}: next present, with more {more!r}")
        if more is not True:
            return out
        after = a.at("next")
    raise Stop(f"{b}'s task list {q} did not end within {PAGES} pages")


@rule("R-BOUND-1 a task-list page is at most 4 MiB and ends early with more and next; a task that alone passes the "
      "bound is alone on its page")
def bound_1(r):
    r.reset()

    def line():
        made = [mid(r.task(channel="q/b1", text=EMOJI, labels=LABELS)) for _ in range(100)]
        pages = task_pages(r, limit=100)
        bounded(r, pages, "the task list of 100 tasks")
        first = pages[0].body
        r.true(len(task_ids(pages[0])) < 100 and first.get("more") is True and "next" in first,
               f"the first page holds {len(task_ids(pages[0]))} tasks, with more {first.get('more')!r} and "
               f"next {'present' if 'next' in first else 'absent'}")
        r.eq([i for p in pages for i in task_ids(p)], made, "the tasks of the pages, in insertion order, none twice")

        r.schema("big@1", BIG_SCHEMA, board="beta")
        t1 = mid(r.task(board="beta", channel="q/b1", text="before"))
        big = big_root(r, "beta", HUGE, channel="q/b1")
        r.need(r.post_json("/boards/beta/tasks", {"root": big}), 201, what="a task from the root with the big block")
        t3 = mid(r.task(board="beta", channel="q/b1", text="after"))
        pages = task_pages(r, "beta", limit=3)
        r.eq([i for p in pages for i in task_ids(p)], [t1, big, t3], "beta's tasks over the pages, in order, once")
        alone = [p for p in pages if big in task_ids(p)]
        if r.true(len(alone) == 1, f"the big task is on {len(alone)} pages"):
            r.eq(task_ids(alone[0]), [big], "the page of the big task")
            r.true(alone[0].body.get("more") is True and "next" in alone[0].body,
                   f"the big task's page: more {alone[0].body.get('more')!r}, next "
                   f"{'present' if 'next' in alone[0].body else 'absent'}")
    r.part("the Test line", line)
    r.part("the gamma edge, 1 byte over the bound", lambda: bound_1_edge(r))


def bound_1_edge(r):
    """The line's gamma part: a page whose body with E2 would be 1 byte over the bound must end before E2. The envelope,
    the comma before E2 and the page's next all count. The size comes from an edit of E2's text, measured on the page
    itself at two lengths, in ASCII so that no escaping of other characters changes it. The first task's block leaves
    about 9 KB for the rest of the page, so a server whose two task views take much more stops this part (README,
    "Known limits")."""
    r.reset()
    r.schema("big@1", BIG_SCHEMA, board="gamma")
    e1 = big_root(r, "gamma", MAX_BODY - 9000, channel="q/e")
    r.need(r.post_json("/boards/gamma/tasks", {"root": e1}), 201, what="a task from the root with the big block")
    e2 = mid(r.task(board="gamma", channel="q/e", text="x"))
    e3 = mid(r.task(board="gamma", channel="q/e", text="the tail"))

    def edit(text):
        r.need(r.call("PATCH", f"/boards/gamma/messages/{e2}", body={"text": text}), 200, what="edit the second task")

    def pair():
        a = tasks(r, "gamma", limit=2)
        if not r.eq(task_ids(a), [e1, e2], "the page of two tasks, before the second is sized"):
            raise Stop("the suite could not size the page: the two tasks do not fit")
        return a

    edit("x")
    s1 = size(pair())
    edit("x" * 101)
    measured = pair()
    if not r.eq(size(measured) - s1, 100, "the page's growth for 100 more characters of the second task"):
        raise Stop()
    want = MAX_BODY + 1 - size(measured)
    if not r.true(0 < want <= 9899, f"the second task's text needs {want} more bytes"):
        raise Stop()
    edit("x" * (101 + want))
    a = tasks(r, "gamma", limit=2)
    drift = len(json.dumps(a.body.get("cursor"))) - len(json.dumps(measured.body.get("cursor")))
    if drift < 0:
        raise Stop(f"the suite could not size the page: the cursor got {-drift} bytes shorter")
    r.true(size(a) <= MAX_BODY, f"a page whose body with the second task would be {MAX_BODY + 1 + drift} bytes has "
                                f"{size(a)} bytes")
    r.eq(task_ids(a), [e1], "that page ends before the second task")
    r.true(a.body.get("more") is True and "next" in a.body, "that page has more: true and a next")
    if "next" in a.body:
        r.eq(task_ids(tasks(r, "gamma", limit=2, after=a.body["next"])), [e2, e3], "the page after it")


@rule("R-BOUND-2 the task list carries next exactly when more is true, after continues it with the same filters, and "
      "a token of other filters, another board or no issue gets 400 usage")
def bound_2(r):
    r.reset()
    made = [mid(r.task(channel="q/b2", text=f"T{i}")) for i in range(5)]
    pages = task_pages(r, limit=2)
    r.eq([len(task_ids(p)) for p in pages], [2, 2, 1], "the tasks on each page of limit=2")
    r.eq([i for p in pages for i in task_ids(p)], made, "the tasks of the pages, in insertion order, none twice")
    r.claim("alpha", made[1], who="bob")
    ready = task_pages(r, state="ready", limit=1)
    r.eq([i for p in ready for i in task_ids(p)], made[:1] + made[2:], "the pages of state=ready&limit=1")
    ready_next = ready[0].at("next")
    r.expect(tasks(r, state="claimed", after=ready_next, expect=None), 400, "usage",
             "a next of state=ready sent with state=claimed")
    alpha_next = pages[0].at("next")
    r.expect(tasks(r, "beta", limit=2, after=alpha_next, expect=None), 400, "usage", "a next of alpha sent to beta")
    r.expect(tasks(r, after="x", expect=None), 400, "usage", "after=x")


@rule("R-BOUND-2 a snapshot next of alpha sent to alpha's task list gets 400 usage", capability="board-snapshot")
def bound_2_snapshot(r):
    r.reset()
    for i in range(3):
        r.task(channel="q/b2", text=f"T{i}")
    token = r.need(r.get("/boards/alpha/snapshot?limit=1"), 200, what="alpha's snapshot of one message").at("next")
    r.expect(tasks(r, after=token, expect=None), 400, "usage", "a snapshot next of alpha sent to the task list")


# --- the thread read (R-BOUND-3) ---

def thread_page(r, b, m, after=None, expect=200):
    a = r.get(f"/boards/{b}/messages/{m}" + (f"?{query(after=after)}" if after is not None else ""))
    if expect is not None:
        r.need(a, expect, what=f"the thread read of {m}" + (" after a next" if after is not None else ""))
    return a


def thread_pages(r, b, m):
    """Every page of one thread read, from the start, by after. Checks that no page carries more."""
    out, after = [], None
    for n in range(1, PAGES + 1):
        a = thread_page(r, b, m, after)
        out.append(a)
        r.true("more" not in a.body, f"page {n} of the thread {m} has a more key")
        if "next" not in a.body:
            return out
        after = a.body["next"]
    raise Stop(f"the thread read of {m} did not end within {PAGES} pages")


def records(a):
    """A thread page's records after its root, in order: ("reply", id) for each reply, then ("link", target id)."""
    body = a.body or {}
    return ([("reply", (m or {}).get("id")) for m in body.get("replies") or []]
            + [("link", ((x or {}).get("target") or {}).get("id")) for x in body.get("links") or []])


@rule("R-BOUND-3 a thread read pages its root with its task view, its replies and then its links at 4 MiB, with next "
      "and no more; later pages carry no root; waystone_read with id and after gives the same pages")
def bound_3(r):
    r.reset()

    def line():
        s = Mcp(r)
        root = mid(r.post(channel="b3", text="root R"))
        replies = [reply(r, root, EMOJI) for _ in range(120)]
        targets = [mid(r.task(channel="q/b3", text=EMOJI)) for _ in range(150)]
        for t in targets:
            link(r, root, t)
        pages = thread_pages(r, "alpha", root)
        # waystone_read right after, with nothing written between, so that the cursors match.
        after = None
        for n, page in enumerate(pages, 1):
            args = {"board": "alpha", "id": root, **({"after": after} if after is not None else {})}
            got = ok(r, s.tool("waystone_read", args), f"waystone_read page {n}")
            r.eq(got, page.body, f"waystone_read page {n} against GET /boards/alpha/messages/<R>")
            after = page.body.get("next")
        bounded(r, pages, "the thread read of R")
        first = pages[0].body
        r.true("message" in first and len(first.get("replies") or []) < 120 and "next" in first,
               f"the first page: message {'present' if 'message' in first else 'absent'}, "
               f"{len(first.get('replies') or [])} replies, next {'present' if 'next' in first else 'absent'}")
        for n, page in enumerate(pages[1:], 2):
            keys = set(page.body)
            r.true({"ref", "replies", "links", "cursor"} <= keys and not keys & {"message", "task"},
                   f"page {n} has the keys {sorted(keys)}")
        r.eq([x for p in pages for x in records(p)], [("reply", i) for i in replies] + [("link", t) for t in targets],
             "the replies and then the links of the pages, in order, none twice")

        r.schema("big@1", BIG_SCHEMA)
        other = mid(r.post(channel="b3", text="another root"))
        short1 = reply(r, other, "short")
        big = mid(r.need(r.post_json(f"/boards/alpha/messages/{other}/replies",
                                     {"text": "big", "blocks": [{"schema": "big@1", "data": {"s": "x" * HUGE}}]}),
                         201, what="the reply with the big block"))
        short2 = reply(r, other, "short")
        pages = thread_pages(r, "alpha", other)
        r.eq([x for p in pages for x in records(p)], [("reply", short1), ("reply", big), ("reply", short2)],
             "the replies of the other root over the pages, in order, once")
        alone = [p for p in pages if ("reply", big) in records(p)]
        if r.true(len(alone) == 1, f"the big reply is on {len(alone)} pages"):
            r.eq(records(alone[0]), [("reply", big)], "the page of the big reply")

        one = mid(r.post(channel="b3", text="a short thread"))
        reply(r, one, "short")
        a = thread_page(r, "alpha", one)
        r.true("next" not in a.body and "more" not in a.body,
               f"a thread of one short reply has the keys {sorted(a.body)}")

        other_next = pages[0].at("next")
        r.expect(thread_page(r, "alpha", root, other_next, expect=None), 400, "usage", "a next of another thread")
        r.expect(thread_page(r, "alpha", root, "x", expect=None), 400, "usage", "after=x")
    r.part("the Test line", line)
    r.part("root S of 3 MB counts toward its first page", lambda: bound_3_root(r))


def bound_3_root(r):
    """The line's root S: the root counts toward the first page's bound, so a root with a block of 3,000,000 characters
    leaves room for about 25 replies of 40,000 bytes on that page."""
    r.reset()
    r.schema("big@1", BIG_SCHEMA)
    root = big_root(r, "alpha", 3_000_000, channel="b3r")
    replies = [reply(r, root, EMOJI) for _ in range(40)]
    pages = thread_pages(r, "alpha", root)
    bounded(r, pages, "the thread read of S")
    first = len(pages[0].body.get("replies") or [])
    r.true(first < 40, f"the first page of S holds {first} replies")
    r.eq([x for p in pages for x in records(p)], [("reply", i) for i in replies],
         "the replies of the pages, in order, none twice")


@rule("R-BOUND-4 GET /refs takes at most 100 IDs, repeats and empty entries counted, else 400 usage")
def bound_4(r):
    r.reset()
    m = f"alpha:{mid(r.post(channel='b4'))}"
    a = r.need(r.get("/refs?ids=" + ",".join([m] * 100)), 200, what="GET /refs with 100 IDs")
    r.eq(len(a.at("refs") or []), 100, "the targets of GET /refs with 100 IDs")
    r.expect(r.get("/refs?ids=" + ",".join([m] * 101)), 400, "usage", "GET /refs with 101 IDs")
    r.expect(r.get("/refs?ids=" + ",".join([m] * 100) + ","), 400, "usage", "GET /refs with 100 IDs and a comma")
    # R-VER-10, DEFAULT D-113: the bound holds at every contract version a request names.
    r.expect(r.get("/refs?ids=" + ",".join([m] * 101), version="0.2.0"), 400, "usage",
             "GET /refs with 101 IDs, naming contract 0.2.0")


# --- the link list (R-BOUND-5) ---

def links(r, m, b="alpha", expect=200, **q):
    a = r.get(f"/boards/{b}/messages/{m}/links" + (f"?{query(**q)}" if q else ""))
    if expect is not None:
        r.need(a, expect, what=f"the links of {m} {q}")
    return a


def link_targets(a):
    return [((x or {}).get("target") or {}).get("id") for x in (a.body or {}).get("links") or []]


def link_pages(r, m):
    out, after = [], None
    for n in range(1, PAGES + 1):
        a = links(r, m, after=after)
        out.append(a)
        more = a.body.get("more")
        r.eq("next" in a.body, more is True, f"page {n} of the links of {m}: next present, with more {more!r}")
        if more is not True:
            return out
        after = a.at("next")
    raise Stop(f"the links of {m} did not end within {PAGES} pages")


@rule("R-BOUND-5 the link list pages at 4 MiB in the order the links were made, with next exactly when more is "
      "true; a token of another root, a thread read's next or no issue gets 400 usage")
def bound_5(r):
    r.reset()
    a_root = mid(r.post(channel="b5", text="A"))
    other = mid(r.post(channel="b5", text="another root"))
    targets = [mid(r.task(channel="q/b5", text=EMOJI)) for _ in range(150)]
    for t in targets:
        link(r, a_root, t)
        link(r, other, t)
    pages = link_pages(r, a_root)
    bounded(r, pages, "the links of A")
    first = pages[0].body
    r.true(len(link_targets(pages[0])) < 150 and first.get("more") is True and "next" in first,
           f"the first page holds {len(link_targets(pages[0]))} links, with more {first.get('more')!r}")
    r.eq(["next" in p.body for p in pages], [True] * (len(pages) - 1) + [False], "the pages that carry next")
    r.eq([t for p in pages for t in link_targets(p)], targets, "the links of the pages, in order, none twice")

    one = mid(r.post(channel="b5", text="one link"))
    link(r, one, targets[0])
    a = links(r, one)
    r.true(a.body.get("more") is False and "next" not in a.body and link_targets(a) == [targets[0]],
           f"a root with one link: more {a.body.get('more')!r}, next {'present' if 'next' in a.body else 'absent'}, "
           f"{len(link_targets(a))} links")

    other_next = links(r, other).at("next")
    thread_next = thread_page(r, "alpha", a_root).at("next")
    r.expect(links(r, a_root, after=other_next, expect=None), 400, "usage", "a next of another root")
    r.expect(links(r, a_root, after=thread_next, expect=None), 400, "usage", "a thread-read next of A")
    r.expect(links(r, a_root, after="x", expect=None), 400, "usage", "after=x")


# --- the channel page (R-BOUND-6) ---

def thread_ids(a):
    return [((t or {}).get("message") or {}).get("id") for t in (a.body or {}).get("threads") or []]


@rule("R-BOUND-6 a channel page that ends early at 4 MiB carries more: true and continues with before; a page that "
      "ends at limit has no more key")
def bound_6(r):
    r.reset()
    roots = [mid(r.post(channel="c", text=EMOJI)) for _ in range(150)]
    pages, before = [], None
    for n in range(1, PAGES + 1):
        a = r.threads(channel="c", limit=150, before=before) if before else r.threads(channel="c", limit=150)
        pages.append(a)
        if "more" not in a.body:
            break
        r.eq(a.body.get("more"), True, f"page {n}'s more")
        ids = thread_ids(a)
        if not ids:
            raise Stop(f"page {n} has more and no thread")
        before = ids[-1]
    else:
        raise Stop(f"the channel did not end within {PAGES} pages")
    bounded(r, pages, "the channel c")
    first = pages[0].body
    r.true(len(thread_ids(pages[0])) < 150 and first.get("more") is True,
           f"the first page holds {len(thread_ids(pages[0]))} threads, with more {first.get('more')!r}")
    r.eq([i for p in pages for i in thread_ids(p)], roots[::-1], "the threads of the pages, newest first, none twice")
    a = r.threads(channel="c", limit=2)
    r.true(len(thread_ids(a)) == 2 and "more" not in a.body,
           f"limit=2: {len(thread_ids(a))} threads, with the keys {sorted(a.body)}")


# --- search and backlinks (R-BOUND-7) ---

def next_pages(r, path, items, what, **q):
    """Every page of a read that continues with page=<next> until next is null."""
    out, token = [], None
    for _ in range(PAGES):
        a = r.need(r.get(f"{path}?{query(**q, page=token)}"), 200, what=what)
        out.append(a)
        token = a.at("next")
        if token is None:
            return out
    raise Stop(f"{what} did not end within {PAGES} pages")


@rule("R-BOUND-7 a search or backlinks page that ends early at 4 MiB carries a next that page continues")
def bound_7(r):
    r.reset()
    text = "\U0001F600" * 9994 + "quokka"
    posted = [mid(r.post(channel="b7", text=text)) for _ in range(150)]

    def hit_ids(a):
        return [((h or {}).get("message") or {}).get("id") for h in a.body.get("hits") or []]
    pages = next_pages(r, "/search", "hits", "search for quokka", q="quokka", limit=150)
    bounded(r, pages, "the search")
    r.true(len(hit_ids(pages[0])) < 150 and isinstance(pages[0].body.get("next"), str),
           f"the first search page holds {len(hit_ids(pages[0]))} hits, with next {pages[0].body.get('next')!r}")
    r.eq([i for p in pages for i in hit_ids(p)], posted[::-1], "the hits of the pages, newest first, none twice")

    target = mid(r.post(channel="b7", text="M"))
    sources = []
    for _ in range(150):
        s = mid(r.post(board="beta", channel="b7", text=text))
        link(r, s, target, board="beta")
        sources.append(s)

    def source_ids(a):
        return [((x or {}).get("source") or {}).get("id") for x in a.body.get("backlinks") or []]
    pages = next_pages(r, f"/boards/alpha/messages/{target}/backlinks", "backlinks", "the backlinks of M", limit=150)
    bounded(r, pages, "the backlinks of M")
    r.true(len(source_ids(pages[0])) < 150 and isinstance(pages[0].body.get("next"), str),
           f"the first backlinks page holds {len(source_ids(pages[0]))} backlinks, with next "
           f"{pages[0].body.get('next')!r}")
    r.eq([i for p in pages for i in source_ids(p)], sources, "the backlinks of the pages, oldest first, none twice")


# --- events and task history (R-BOUND-8) ---

def cursor_pages(r, path, what, **q):
    """Every page of a read that continues with after=<cursor> while more is true. Checks that a page with more has
    its last event's cursor."""
    out, after = [], q.pop("after", None)
    for n in range(1, PAGES + 1):
        a = r.need(r.get(f"{path}?{query(**q, after=after)}"), 200, what=f"{what}, page {n}")
        out.append(a)
        evs = a.at("events") or []
        if a.body.get("more") is not True:
            return out
        if not evs:
            raise Stop(f"{what}: page {n} has more and no event")
        r.eq(a.body.get("cursor"), evs[-1].get("cursor"), f"{what}: page {n}'s cursor against its last event's")
        after = a.body["cursor"]
    raise Stop(f"{what} did not end within {PAGES} pages")


def events_of(pages):
    return [e for p in pages for e in p.body.get("events") or []]


@rule("R-BOUND-8 an events or task-history page that ends early at 4 MiB carries more: true and its last event's "
      "cursor, and after continues it with no gap and no repeat")
def bound_8(r):
    r.reset()
    c = r.head()
    posted = [mid(r.post(channel="b8", text=EMOJI)) for _ in range(150)]
    pages = cursor_pages(r, "/events", "the events of alpha", boards="alpha", after=c, limit=150)
    bounded(r, pages, "the events of alpha")
    first = pages[0].body
    r.true(len(first.get("events") or []) < 150 and first.get("more") is True,
           f"the first events page holds {len(first.get('events') or [])} events, with more {first.get('more')!r}")
    evs = events_of(pages)
    r.eq([(e.get("type"), (e.get("message") or {}).get("id")) for e in evs], [("message.posted", m) for m in posted],
         "the events of the pages, in order, none twice")
    unique(r, [e.get("cursor") for e in evs], "the events' cursors")

    t = mid(r.task(channel="q/b8", text="T"))
    replies = [reply(r, t, EMOJI) for _ in range(150)]
    pages = cursor_pages(r, f"/boards/alpha/tasks/{t}/history", "the history of T", limit=500)
    bounded(r, pages, "the history of T")
    first = pages[0].body
    r.true(first.get("more") is True, f"the first history page holds {len(first.get('events') or [])} events, with "
                                      f"more {first.get('more')!r}")
    evs = events_of(pages)
    unique(r, [e.get("cursor") for e in evs], "the history's cursors")
    posts = [(e.get("message") or {}).get("id") for e in evs if e.get("type") == "message.posted"]
    r.eq([m for m in posts if m != t], replies, "the replies' message.posted events in the history, in order, once")
    by_ids = cursor_pages(r, "/events", "the events of T by ids", ids=f"alpha:{t}", limit=500)
    r.eq([e.get("cursor") for e in evs], [e.get("cursor") for e in events_of(by_ids)],
         "the history's cursors against GET /events?ids=")
