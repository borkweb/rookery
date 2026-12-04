"""Cross-board rule tests: search, its comparison, pages, order of checks and what it leaves out (R-SEARCH-1 to
R-SEARCH-3)."""
import urllib.parse

from .cross_link import without_carol
from .cross_view import same_as_other_boards
from .kit import mid, rule
from .messages_file import differences, header_differences, same_but_id

AREA = "cross-board"


def search(r, who="alice", expect=200, what=None, **query):
    a = r.get("/search?" + urllib.parse.urlencode(query), who=who)
    if expect is not None:
        r.need(a, expect, what=what or f"{who} searches {query}")
    return a


def texts(a):
    return [(h.get("message") or {}).get("text") for h in a.at("hits") or []]


@rule("R-SEARCH-1 search matches text under simple case folding with U+0130 as i and no normalization, only in "
      "the current text, and checks q and wide", area=AREA)
def search_1(r):
    r.reset()
    for text in ("École du soir", "ECOLE", "İstanbul", "istanbul", "Straße", "école decomposed"):
        r.post(channel="s1", text=text)
    r.eq(texts(search(r, q="école")), ["École du soir"], "q=école")
    r.eq(sorted(texts(search(r, q="istanbul"))), ["istanbul", "İstanbul"], "q=istanbul")
    r.eq(texts(search(r, q="strasse")), [], "q=strasse (full folding would find Straße)")
    r.eq(texts(search(r, q="straße")), ["Straße"], "q=straße")
    r.eq(texts(search(r, q="école")), ["école decomposed"], "q=école, decomposed")
    for q in ("", "x" * 201):
        r.expect(search(r, q=q, expect=None), 400, "usage", f"a q of {len(q)} characters")
    r.eq(len(search(r, q="x" * 200).at("hits") or []), 0, "a q of 200 characters")
    r.expect(search(r, q="école", wide="yes", expect=None), 400, "usage", "wide=yes")
    r.true("École du soir" in texts(search(r, q="école", wide="true")), "wide=true leaves out an exact match")

    def only_text():
        root = mid(r.post(channel="s1/t", text="giraffe", labels={"topic": "zebra"}))
        r.need(r.post_json(f"/boards/alpha/messages/{root}/replies", {"text": "a reply about the okapi"}), 201,
               what="reply")
        r.need(r.call("PATCH", f"/boards/alpha/messages/{root}", body={"text": "now a gazelle"}), 200, what="edit")
        r.eq(texts(search(r, q="zebra")), [], "q=zebra, a label value")
        r.eq(texts(search(r, q="giraffe")), [], "q=giraffe, the text before the edit")
        r.eq(texts(search(r, q="gazelle")), ["now a gazelle"], "q=gazelle, the text after the edit")
        r.eq(texts(search(r, q="okapi")), ["a reply about the okapi"], "q=okapi, a reply")
    r.part("only the current text", only_text)


@rule("R-SEARCH-2 hits are newest first in pages whose token ignores later writes; boards, channel, limit and page "
      "are checked in the order of R-PREC-1", area=AREA)
def search_2(r):
    r.reset(boards=without_carol())
    for n in range(5):
        r.post(channel="s2/a", text=f"match {n}")
    r.post(board="beta", channel="s2", text="match on beta")
    first = search(r, q="match", boards="alpha", limit="2")
    r.eq(texts(first), ["match 4", "match 3"], "the first page of two")
    token = first.at("next")
    if r.true(isinstance(token, str), f"the first page's next: {token!r}"):
        r.post(channel="s2/a", text="match 5, written between the pages")
        second = search(r, q="match", boards="alpha", limit="2", page=token)
        r.eq(texts(second), ["match 2", "match 1"], "the second page")
        last = search(r, q="match", boards="alpha", limit="5", page=second.at("next") or "")
        r.eq([texts(last), last.at("next")], [["match 0"], None], "the last page, with a larger limit")
        r.expect(search(r, q="other", boards="alpha", limit="2", page=token, expect=None), 400, "usage",
                 "the token with another q")
    r.expect(search(r, q="match", page="never-issued", expect=None), 400, "usage", "a token the server never issued")
    r.eq(texts(search(r, q="match", channel="s2/")), ["match 5, written between the pages", "match on beta"] +
         [f"match {n}" for n in range(4, -1, -1)], "channel=s2/, a subtree on both boards")
    r.eq(texts(search(r, q="match", channel="s2")), ["match on beta"], "channel=s2, the channel alone")
    r.eq(texts(search(r, who="carol", q="match", boards="beta")), ["match on beta"], "carol with boards=beta")
    for what, query, status, reason in (
            ("boards=alpha", {"q": "match", "boards": "alpha"}, 403, "forbidden"),
            ("boards=alpha and an empty q", {"q": "", "boards": "alpha"}, 403, "forbidden"),
            ("boards=nosuch", {"q": "match", "boards": "nosuch"}, 403, "forbidden"),
            ("limit=0", {"q": "match", "limit": "0"}, 400, "usage"),
            ("a bad channel and a bad token", {"q": "match", "channel": "Bad Channel", "page": "never-issued"}, 400,
             "invalid_channel")):
        r.expect(search(r, who="carol", expect=None, **query), status, reason, f"carol's search with {what}")

    def hidden_board():
        # D-42: carol's 403 for alpha, which exists, against her 403s for boards that do not.
        theirs = search(r, who="carol", q="match", boards="alpha", expect=None)
        others = [(search(r, who="carol", q="match", boards=n, expect=None), n) for n in ("nosuch", "nosuch", "nope")]
        same_as_other_boards(r, theirs, "alpha", others,
                             "carol's 403 for boards=alpha against her 403s for boards that do not exist")
    r.part("boards that carol cannot read", hidden_board)


@rule("R-SEARCH-3 search leaves out deleted messages and every message on a board the person cannot read, and "
      "writes nothing", area=AREA)
def search_3(r):
    r.reset(boards=without_carol())
    gone = mid(r.post(channel="s3", text="walrus one"))
    r.post(channel="s3", text="walrus two")
    r.post(channel="s3", text="walrus three")
    r.need(r.call("DELETE", f"/boards/alpha/messages/{gone}"), 200, what="delete a match")
    r.eq(texts(search(r, q="walrus")), ["walrus three", "walrus two"], "q=walrus after the delete")
    r.eq(texts(search(r, who="carol", q="walrus")), [], "carol's q=walrus, which is only on alpha")
    # D-42: with one hit a page, her answer for a word on alpha, body and headers, equals her answers for words nobody
    # wrote, each masked by its own word.
    theirs = search(r, who="carol", q="walrus", limit="1")
    others = [(search(r, who="carol", q=q, limit="1"), q) for q in ("narwhal", "narwhal", "manatee")]
    found = differences(same_but_id(theirs.body, "walrus"), *(same_but_id(a.body, q) for a, q in others))
    found += header_differences(theirs, ["walrus"], [(a, [q]) for a, q in others])
    r.true(not found, "carol's search for a word on alpha against her searches for words nobody wrote, words masked: "
           + "; ".join(found))

    t = mid(r.task(channel="q/s3", text="walrus task"))
    r.claim("alpha", t, who="bob", leaseMs=60000)
    r.advance(61000)
    head = r.head()
    search(r, q="walrus")
    r.eq(r.head(), head, "the head after a search over a lapsed claim")
