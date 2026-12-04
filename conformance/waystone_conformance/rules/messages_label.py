"""Messages rule tests: labels (R-LABEL)."""
import urllib.parse

from .kit import URL_PROOF, mid, rule

AREA = "messages"


def label(r, m, body, who="alice", check_request=True):
    return r.call("POST", f"/boards/alpha/messages/{m}/labels", who=who, body=body, check_request=check_request)


@rule("R-LABEL-1 a label key and value must be valid, else 400 invalid_label; a value is at most 256 bytes",
      area=AREA)
def label_1(r):
    r.reset()
    m = mid(r.post(channel="l1"))
    for labels, what in (({"a\nb": "v"}, "key a\\nb"), ({"k": "a\u0007b"}, "value a\\u0007b"),
                         ({"k": "v" * 257}, "a value of 257 bytes"), ({"k": "é" * 129}, "129 two-byte characters")):
        r.expect(label(r, m, {"set": labels}, check_request=False), 400, "invalid_label", f"label {what}")
    r.expect(label(r, m, {"set": {"k": "é" * 128}}), 200, what="label 128 two-byte characters (256 bytes)")


@rule("R-LABEL-2 a caller cannot set a key under board. or waystone., else 400 reserved_label", area=AREA)
def label_2(r):
    r.reset()
    for labels in ({"board.task": "x"}, {"waystone.inbox": "open"}):
        r.expect(r.call("POST", "/boards/alpha/messages", body={"channel": "l2", "text": "x", "labels": labels}), 400,
                 "reserved_label", f"a post with {labels}")
    m = mid(r.post(channel="l2"))
    r.expect(label(r, m, {"set": {"waystone.inbox": "done"}}), 400, "reserved_label", "label waystone.inbox=done")


@rule("R-LABEL-3 a label change emits one labels.changed with what changed; no change emits nothing", area=AREA)
def label_3(r):
    r.reset()
    m = mid(r.post(channel="l3"))
    start = r.head()
    for n in (1, 2):
        r.need(label(r, m, {"set": {"a": "1"}}), 200, what=f"label a=1 ({n})")
    changed = [e for e in r.all_events(after=start) if e.get("type") == "labels.changed"]
    r.eq([e.get("payload") for e in changed], [{"set": {"a": "1"}, "unset": []}],
         "labels.changed payloads after labelling a=1 twice")


@rule("R-LABEL-4 a failed label condition gets 409 label_conflict and changes nothing", area=AREA)
def label_4(r):
    r.reset()
    m = mid(r.post(channel="l4", labels={"k": "v"}))
    r.expect(label(r, m, {"set": {"x": "y"}, "if": {"k": "other"}}), 409, "label_conflict",
             "label x=y if k=other when k=v")
    r.true("x" not in (r.thread("alpha", m).at("message", "labels") or {}), "x is set after the refused label")


@rule("R-LABEL-5 a label condition may name a reserved key", area=AREA)
def label_5(r):
    r.reset()
    # A done card needs a channel or a repo (R-CARD-3) and a proof item (R-PROOF-1).
    card = r.need(r.post_json("/boards/alpha/cards", {"status": "done", "asked": "a", "did": "d", "channel": "l5",
                                                     "proof": URL_PROOF}), 201, what="a done card")
    r.expect(label(r, mid(card), {"set": {"x": "y"}, "if": {"waystone.status": "done"}}), 200,
             what="label x=y if waystone.status=done on the done card")


@rule("R-LABEL-6 a label filter matches on the message or its thread root, and every key must match", area=AREA)
def label_6(r):
    r.reset()
    root = mid(r.post(channel="l6", labels={"team": "a"}))
    start = r.head()
    reply = mid(r.need(r.post_json(f"/boards/alpha/messages/{root}/replies", {"text": "a reply"}), 201, what="reply"))
    q = urllib.parse.urlencode([("boards", "alpha"), ("after", start), ("label", "team=a")])
    got = [(e.get("type"), (e.get("message") or {}).get("id")) for e in r.events(q).at("events")]
    r.true(("message.posted", reply) in got, f"label=team=a lacks the reply's message.posted: {got}")
    q2 = q + "&" + urllib.parse.urlencode([("label", "x=y")])
    r.eq(r.events(q2).at("events"), [], "label=team=a&label=x=y")
