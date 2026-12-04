"""Messages rule tests: posts, threads, edits, deletes, reactions and channels (R-MSG-3 to R-MSG-12)."""
from .kit import URL_PROOF, mid, rule

AREA = "messages"
SMILE = "\U0001F600"


def threads_ids(page):
    return [(t.get("message") or {}).get("id") for t in page.at("threads")]


def events_of(r, start, kind, board="alpha"):
    return [e for e in r.all_events(boards=board, after=start) if e.get("type") == kind]


@rule("R-MSG-3 a channel is 1 to 8 segments of ^[a-z0-9][a-z0-9._-]{0,63}$, else 400 invalid_channel", area=AREA)
def msg_3(r):
    r.reset()
    for channel in ("Chat", "a/b/c/d/e/f/g/h/i", "c/" + "a" * 65):
        a = r.call("POST", "/boards/alpha/messages", body={"channel": channel, "text": "x"}, check_request=False)
        r.expect(a, 400, "invalid_channel", f"a post to {channel[:24]!r}")
    r.post(channel="a/b/c/d/e/f/g/h")


@rule("R-MSG-4 text is at most 10,000 code points, else 400 text_too_long", area=AREA)
def msg_4(r):
    r.reset()
    for unit, what in (("x", "x"), (SMILE, "U+1F600")):
        r.post(channel="m4", text=unit * 10000)
        a = r.call("POST", "/boards/alpha/messages", body={"channel": "m4", "text": unit * 10001}, check_request=False)
        r.expect(a, 400, "text_too_long", f"a post of 10,001 {what}")


@rule("R-MSG-5 a post needs text, a block or an attachment; with only a block its text is the block's summary",
      area=AREA)
def msg_5(r):
    r.reset()
    r.expect(r.call("POST", "/boards/alpha/messages", body={"channel": "m5"}), 400, "usage", "a post with only channel")
    r.schema("rec@1", {})
    a = r.call("POST", "/boards/alpha/messages",
               body={"channel": "m5", "blocks": [{"schema": "rec@1", "data": {"n": 1}}]})
    if r.expect(a, 201, what='a post with only the block rec@1 {"n":1}'):
        r.eq(a.at("message", "text"), 'rec@1: {"n":1}', "its text")
    a = r.call("POST", "/boards/alpha/messages",
               raw='{"channel":"m5","blocks":[{"schema":"rec@1","data":{"b":"a/é","2":2,"a":1.0,"c":1.5e-10}}]}')
    if r.expect(a, 201, what='a post with only the block rec@1 {"b":"a/é","2":2,"a":1.0,"c":1.5e-10}'):
        r.eq(a.at("message", "text"), 'rec@1: {"2":2,"b":"a/é","a":1,"c":1.5e-10}', "its text")
    a = r.call("POST", "/boards/alpha/messages",
               body={"channel": "m5", "blocks": [{"schema": "rec@1", "data": SMILE * 200}]})
    if r.expect(a, 201, what="a post with only a block whose data is 200 U+1F600"):
        text = a.at("message", "text")
        if r.true(text.startswith("rec@1: "), f"its text {text[:20]!r} does not start with 'rec@1: '"):
            r.eq(len(text[len("rec@1: "):]), 160, "code points after 'rec@1: '")


@rule("R-MSG-6 threads are one level deep: a reply to a reply has re the root and replyTo the reply", area=AREA)
def msg_6(r):
    r.reset()
    root = r.post(channel="m6")
    first = r.need(r.post_json(f"/boards/alpha/messages/{mid(root)}/replies", {"text": "one"}), 201, what="reply to R")
    second = r.need(r.post_json(f"/boards/alpha/messages/{mid(first)}/replies", {"text": "two"}), 201,
                    what="reply to the reply")
    r.eq(second.at("message", "re"), mid(root), "the second reply's re")
    r.eq(second.at("message", "replyTo"), mid(first), "the second reply's replyTo")
    for what, a in (("the first reply", first), ("the second reply", second)):
        r.eq(a.at("message", "channel"), "m6", f"{what}'s channel")


@rule("R-MSG-7 an edit changes only the text; blocks and attachments are unchanged", area=AREA)
def msg_7(r):
    r.reset()
    r.schema("rec@1", {})
    f = r.upload(b"m7 attachment")
    a = r.post(channel="m7", text="before", blocks=[{"schema": "rec@1", "data": {"n": 1}}],
               attachments=[{"id": f.at("id")}])
    before = a.at("message")
    e = r.need(r.call("PATCH", f"/boards/alpha/messages/{mid(a)}", body={"text": "after"}), 200, what="edit")
    after = e.at("message")
    r.eq(after.get("text"), "after", "the text after the edit")
    r.eq(after.get("blocks"), before.get("blocks"), "the blocks after the edit")
    r.eq(after.get("attachments"), before.get("attachments"), "the attachments after the edit")


def complete(r, t):
    c = r.claim("alpha", t)
    body = {"proof": URL_PROOF, "epoch": c.at("epoch"), "token": c.at("token")}
    r.need(r.post_json(f"/boards/alpha/tasks/{t}/complete", body), 200, what="complete")


@rule("R-MSG-8 a delete is soft; deleting an open task root cancels the task, a completed one stays completed",
      area=AREA)
def msg_8(r):
    r.reset()
    open_root = mid(r.task(channel="q/m8", text="open"))
    done_root = mid(r.task(channel="q/m8", text="done"))
    complete(r, done_root)
    for t, state in ((open_root, "canceled"), (done_root, "completed")):
        r.need(r.call("DELETE", f"/boards/alpha/messages/{t}"), 200, what=f"delete the task root that becomes {state}")
        view = r.thread("alpha", t)
        r.eq((view.at("task") or {}).get("state"), state, f"the task after its root was deleted ({state})")
        msg = view.at("message")
        r.eq(msg.get("text"), "", "the deleted message's text")
        labels = msg.get("labels") or {}
        r.eq((labels.get("waystone.deleted"), labels.get("waystone.inbox")), ("true", "done"),
             "the deleted message's waystone.deleted and waystone.inbox")


@rule("R-MSG-9 a reaction is added once and emits one reactions.changed; a bad emoji gets 400 usage", area=AREA)
def msg_9(r):
    start = r.reset().at("cursor")
    m = mid(r.post(channel="m9"))
    for n in (1, 2):
        a = r.need(r.post_json(f"/boards/alpha/messages/{m}/reactions", {"emoji": "+1"}), 200, what=f"react +1 ({n})")
    r.eq((a.at("message", "reactions") or {}).get("+1"), ["alice"], "the +1 list after two reactions")
    r.eq(len(events_of(r, start, "reactions.changed")), 1, "reactions.changed events")
    for emoji, what in (("a﻿b", "a U+FEFF b"), ("a" * 65, "65 bytes")):
        a = r.call("POST", f"/boards/alpha/messages/{m}/reactions", body={"emoji": emoji}, check_request=False)
        r.expect(a, 400, "usage", f"react with {what}")


@rule("R-MSG-10 threads lists roots newest first, with a subtree channel, limit, before and case-folded text",
      area=AREA)
def msg_10(r):
    r.reset()
    a = mid(r.post(channel="ci/a"))
    b = mid(r.post(channel="ci/b/c"))
    r.post(channel="cid")
    r.eq(threads_ids(r.threads(channel="ci/")), [b, a], "threads?channel=ci/ (newest first, not cid)")
    r.eq(len(r.threads(channel="ci/", limit=1).at("threads")), 1, "threads?channel=ci/&limit=1")
    r.eq(threads_ids(r.threads(channel="ci/", before=b)), [a], "threads?channel=ci/&before=<newest>")
    g = mid(r.post(channel="g", text="ΟΔΟΣ"))
    for text in ("οδος", "οδοσ"):
        r.eq(threads_ids(r.threads(channel="g", text=text)), [g], f"threads?channel=g&text={text}")
    i = mid(r.post(channel="g", text="İstanbul"))
    r.eq(threads_ids(r.threads(channel="g", text="istanbul")), [i], "threads?channel=g&text=istanbul")


@rule("R-MSG-11 a write to a deleted message gets 409 message_deleted", area=AREA)
def msg_11(r):
    r.reset()
    m = mid(r.post(channel="m11"))
    r.need(r.call("DELETE", f"/boards/alpha/messages/{m}"), 200, what="delete")
    r.expect(r.post_json(f"/boards/alpha/messages/{m}/reactions", {"emoji": "+1"}), 409, "message_deleted",
             "react to the deleted message")


@rule("R-MSG-12 GET /boards/{b}/channels lists each channel with its count, sorted by name", area=AREA)
def msg_12(r):
    r.reset()
    for channel in ("y", "x", "x"):
        r.post(channel=channel)
    a = r.need(r.get("/boards/alpha/channels"), 200, what="GET /boards/alpha/channels")
    r.eq([(c.get("channel"), c.get("count")) for c in a.at("channels")], [("x", 2), ("y", 1)], "the channels")
