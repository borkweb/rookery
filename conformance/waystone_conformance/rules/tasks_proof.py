"""Tasks rule tests: proof items on complete and on cards (R-PROOF-1 to R-PROOF-9, R-PROOF-11)."""
from .kit import mid, rule, sha256
from .tasks_task import hold

AREA = "tasks"
NOTE = {"kind": "note", "summary": "looked at it"}
REPORT = b"report body"
BOTH = {"origins": ["server", "client"]}


def command(code=0, **extra):
    return {"kind": "command", "command": "make test", "exitCode": code, **extra}


def held(r, channel, **fields):
    t = mid(r.task(channel=channel, **fields))
    return t, hold(r.claim("alpha", t))


def complete(r, t, creds, proof, headers=None, check_request=True):
    return r.call("POST", f"/boards/alpha/tasks/{t}/complete", body={"proof": proof, **creds}, headers=headers,
                  check_request=check_request)


def result_reply(r, t):
    """The result reply of a completed task, from the thread read."""
    view = r.thread("alpha", t)
    found = [x for x in view.at("replies") if x.get("id") == view.at("task", "result")]
    r.true(len(found) == 1, f"the task's result is not one reply of its thread: {view.at('task', 'result')!r}")
    return found[0] if found else {}


def items_of(reply):
    return [b.get("data") or {} for b in reply.get("blocks") or [] if b.get("schema") == "waystone-proof"]


def card(r, status, proof, channel="pf", check_request=True):
    return r.call("POST", "/boards/alpha/cards", body={"status": status, "asked": "a", "did": "d", "channel": channel,
                                                       "proof": proof}, check_request=check_request)


def card_items(a):
    blocks = [b for b in a.at("message", "blocks") or [] if b.get("schema") == "waystone-handoff"]
    return ((blocks[0].get("data") or {}).get("proof") or []) if blocks else []


@rule("R-PROOF-1 complete and a done card need a command, file or url item; a note alone gets 422 proof_required",
      area=AREA)
def proof_1(r):
    r.reset()
    t, c = held(r, "q/p1")
    r.expect(complete(r, t, c, [NOTE]), 422, "proof_required", "complete with one note")
    r.eq(r.task_view("alpha", t).get("state"), "claimed", "the state after the refused complete")
    r.expect(card(r, "done", [NOTE]), 422, what="a done card with one note")


@rule("R-PROOF-2 a non-zero exit code fails complete with 422 proof_failed; a failed card keeps it", area=AREA)
def proof_2(r):
    r.reset()
    t, c = held(r, "q/p2")
    r.expect(complete(r, t, c, [command(2)]), 422, "proof_failed", "complete with make test, exit 2")
    a = card(r, "failed", [command(2)])
    if r.expect(a, 201, what="a failed card with make test, exit 2"):
        r.eq([x.get("exitCode") for x in card_items(a)], [2], "the stored item's exitCode")


@rule("R-PROOF-3 a file item names an uploaded file and is stored with the attachment and verified: true", area=AREA)
def proof_3(r):
    r.reset()
    file_id = r.upload(REPORT).at("id")
    t, c = held(r, "q/p3")
    r.need(complete(r, t, c, [{"kind": "file", "fileId": file_id}]), 200, what="complete with the file")
    items = items_of(result_reply(r, t))
    if r.true(len(items) == 1, f"the result reply's proof items: {items}"):
        f = items[0].get("file") or {}
        r.eq((f.get("sha256"), f.get("size"), items[0].get("verified")), (sha256(REPORT), 11, True),
             "the item's file.sha256, file.size and verified")
    t, c = held(r, "q/p3")
    r.expect(complete(r, t, c, [{"kind": "file", "fileId": "file_" + sha256(b"never uploaded")}]), 422,
             "proof_missing_file", "complete with a file ID that was never uploaded")


@rule("R-PROOF-4 a url item needs http or https and is stored verified: false", area=AREA)
def proof_4(r):
    r.reset()
    t, c = held(r, "q/p4")
    r.expect(complete(r, t, c, [{"kind": "url", "url": "ftp://x"}]), 422, "invalid_block", "a url item ftp://x")
    r.need(complete(r, t, c, [{"kind": "url", "url": "https://example.test/ci"}]), 200,
           what="a url item https://example.test/ci")
    r.eq([x.get("verified") for x in items_of(result_reply(r, t))], [False], "the stored item's verified")


@rule("R-PROOF-5 the server sets verified on every stored item and replaces the caller's", area=AREA)
def proof_5(r):
    r.reset()
    t, c = held(r, "q/p5")
    r.need(complete(r, t, c, [command(verified=True)]), 200, what="complete with a command item that says verified")
    r.eq([x.get("verified") for x in items_of(result_reply(r, t))], [False], "the stored item's verified")


@rule("R-PROOF-6 with client in the policy, a verified command item with Waystone-Machine is stored verified",
      area=AREA)
def proof_6(r):
    r.reset(proofPolicy=BOTH)
    t, c = held(r, "q/p6")
    r.need(complete(r, t, c, [command(verified=True)], headers={"Waystone-Machine": "laptop-1"}), 200,
           what="complete with a verified command item and Waystone-Machine: laptop-1")
    reply = result_reply(r, t)
    r.eq([x.get("verified") for x in items_of(reply)], [True], "the stored item's verified, with the header")
    r.eq((reply.get("labels") or {}).get("waystone.origin"), "laptop-1", "the reply's waystone.origin, with the header")
    t, c = held(r, "q/p6")
    r.need(complete(r, t, c, [command(verified=True)]), 200, what="complete with a verified command item, no header")
    reply = result_reply(r, t)
    r.eq([x.get("verified") for x in items_of(reply)], [False], "the stored item's verified, without the header")
    r.true("waystone.origin" not in (reply.get("labels") or {}), "the reply has waystone.origin without the header")


@rule("R-PROOF-7 requireVerified needs a client-verified command with exit 0, and a policy that includes client",
      area=AREA)
def proof_7(r):
    r.reset()
    r.expect(r.task(channel="q/p7", requireVerified=True, expect=None), 422, "proof_unverified",
             "create with requireVerified under the policy [server]")
    r.eq(r.threads(channel="q/p7").at("threads"), [], "the threads of channel q/p7")
    r.reset(proofPolicy=BOTH)
    file_id = r.upload(REPORT).at("id")
    t, c = held(r, "q/p7", requireVerified=True)
    r.expect(complete(r, t, c, [{"kind": "file", "fileId": file_id}]), 422, "proof_unverified",
             "complete with a file item")
    r.expect(complete(r, t, c, [command(verified=True)], headers={"Waystone-Machine": "laptop-1"}), 200,
             what="complete with a client-verified command item")


@rule("R-PROOF-8 a command's output keeps its last 4,000 characters; a summary is cut to 500 with an ellipsis",
      area=AREA)
def proof_8(r):
    r.reset()
    output = "".join(chr(ord("a") + n % 26) for n in range(5000))
    t, c = held(r, "q/p8")
    r.need(complete(r, t, c, [command(output=output)]), 200, what="complete with an output of 5,000 characters")
    items = items_of(result_reply(r, t))
    r.true([x.get("output") for x in items] == [output[-4000:]],
           f"the stored output is not the last 4,000 characters: {[len(x.get('output') or '') for x in items]}")
    t, c = held(r, "q/p8")
    summary = "\U0001F600" * 600
    r.need(complete(r, t, c, [{"kind": "url", "url": "https://example.test/ci", "summary": summary}],
                    check_request=False), 200, what="complete with a summary of 600 U+1F600")
    got = [x.get("summary") for x in items_of(result_reply(r, t))]
    r.true(got == ["\U0001F600" * 499 + "…"], f"the stored summary is not 499 U+1F600 and an ellipsis: "
                                                   f"{[(len(s or ''), (s or '')[-2:]) for s in got]}")


@rule("R-PROOF-9 the files of a complete's proof become the reply's attachments, once each", area=AREA)
def proof_9(r):
    r.reset()
    file_id = r.upload(REPORT).at("id")
    t, c = held(r, "q/p9")
    item = {"kind": "file", "fileId": file_id}
    r.need(complete(r, t, c, [item, dict(item)]), 200, what="complete with two file items that name one file")
    r.eq([x.get("sha256") for x in result_reply(r, t).get("attachments") or []], [sha256(REPORT)],
         "the reply's attachments")


@rule("R-PROOF-11 a proof item of an unknown kind gets 422 invalid_block", area=AREA)
def proof_11(r):
    r.reset()
    t, c = held(r, "q/p11")
    r.expect(complete(r, t, c, [{"kind": "video"}], check_request=False), 422, "invalid_block",
             "a proof item {kind: video}")
