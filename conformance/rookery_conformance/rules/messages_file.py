"""Messages rule tests: files and attachments (R-FILE)."""
import json

from .kit import EVERY, board, instant, mid, rule, sha256

AREA = "messages"
REPORT = b"report body"
HOUR_MS = 3600 * 1000


def head_file(r, sha, who):
    return r.call("HEAD", f"/files/{sha}", who=who)


def alpha_without_carol():
    """alpha, which carol cannot read; beta, which everyone can."""
    return [board("alpha", {"alice": EVERY, "bob": EVERY, "dave": EVERY}), board("beta")]


@rule("R-FILE-1 a file is stored under the SHA-256 of its bytes, with the ID file_<sha256>", area=AREA)
def file_1(r):
    r.reset()
    r.eq(r.upload(REPORT).at("id"), f"file_{sha256(REPORT)}", "the uploaded file's id")


@rule("R-FILE-2 an upload whose hash differs gets 422 file_hash_mismatch; one over 25 MiB gets 413", area=AREA)
def file_2(r):
    r.reset()
    r.expect(r.upload(b"abc", sha=sha256(b"abd"), expect=None), 422, "file_hash_mismatch",
             "PUT abc under the hash of abd")
    big = b"x" * 26214401
    r.expect(r.upload(big, expect=None), 413, "proof_too_large", "PUT 26,214,401 bytes")
    r.expect(head_file(r, sha256(big), "alice"), 404, what="HEAD after the refused upload")


@rule("R-FILE-3 an upload reports created and its fields per person, never another person's", area=AREA)
def file_3(r):
    r.reset()
    first = r.upload(REPORT, name="report.txt")
    r.eq(first.at("created"), True, "alice's first upload: created")
    again = r.upload(REPORT, name="report.txt", expect=200)
    r.eq(again.at("created"), False, "alice's second upload: created")
    r.advance(HOUR_MS)
    bob = r.upload(REPORT, who="bob", name="bob-copy.md", type="text/markdown")
    r.eq(bob.at("created"), True, "bob's upload: created")
    seconds, ms = instant(first.at("createdAt"))
    r.eq(instant(bob.at("createdAt")), (seconds + 3600, ms), "bob's createdAt, one hour after alice's")
    r.eq((bob.at("name"), bob.at("type")), ("bob-copy.md", "text/markdown"), "bob's name and type")
    r.expect(head_file(r, sha256(REPORT), "carol"), 404, what="HEAD as carol, who never uploaded it")


def same_but_id(body, sha):
    return json.loads(json.dumps(body).replace(sha, "<sha256>")) if isinstance(body, dict) else body


def unknown_sha():
    return sha256(b"never uploaded by anyone in this run")


# Headers that differ between any two answers: they say nothing about a file.
NOISE_HEADERS = {"date", "content-length"}
MISSING = object()


def kind(v):
    return type(v).__name__ if v is not None else "null"


def differences(theirs, one, two, at=""):
    """Where theirs differs from what two answers for an unknown file share. A value the two share must be in theirs
    and equal. A key in both whose values differ varies on its own: theirs must have it, of the same JSON type. A key
    in only one of the two is optional, of that type when present. A key in theirs alone is a difference."""
    if not all(isinstance(x, dict) for x in (theirs, one, two)):
        if one == two and theirs != one:
            return [f"{at or '/'}: {json.dumps(theirs)}, expected {json.dumps(one)}"]
        if one != two and kind(theirs) not in (kind(one), kind(two)):
            return [f"{at or '/'}: {json.dumps(theirs)}, a {kind(theirs)} where the unknown answers vary as "
                    f"{kind(one)}"]
        return []
    found = []
    for k in sorted(set(theirs) | set(one) | set(two)):
        a, b, t = one.get(k, MISSING), two.get(k, MISSING), theirs.get(k, MISSING)
        where = f"{at}/{k}"
        if a is MISSING and b is MISSING:
            found.append(f"{where}: {json.dumps(t)}, which no answer for an unknown file carries")
        elif t is MISSING:
            if a is not MISSING and b is not MISSING:
                found.append(f"{where} is missing, and both answers for an unknown file carry it")
        elif a is MISSING or b is MISSING:
            known = a if b is MISSING else b
            if kind(t) != kind(known):
                found.append(f"{where}: {json.dumps(t)}, a {kind(t)} where an unknown answer has a {kind(known)}")
        else:
            found += differences(t, a, b, where)
    return found


def headers_of(a):
    """The headers of an answer, by lower-case name, without those that differ on every answer."""
    names = {k.lower() for k, _ in a.resp.header_list} - NOISE_HEADERS
    return {n: a.resp.header(n) for n in names}


def same_as_unknown(r, theirs, sha, unknown, never, what):
    """theirs, the answer about a file that exists, against two answers about a file that does not, with the hashes
    masked: theirs may differ from them only where the two differ from each other (a request ID, a time)."""
    one, two = (same_but_id(a.body, never) for a in unknown)
    found = differences(same_but_id(theirs.body, sha), one, two)
    found += [f"header {x}" for x in differences(headers_of(theirs), *(headers_of(a) for a in unknown))]
    r.true(not found, f"{what}, hashes masked: " + "; ".join(found))


def hidden_as_unknown(r, sha, what):
    """carol's GET and HEAD of a file she may not read get 404, the same answers as for a file nobody uploaded, with
    the hashes masked: the answer does not show whether the file exists (R-FILE-5, DEFAULT D-42). The unknown file is
    asked twice, so what varies from one answer to the next is told apart from what tells the two files apart."""
    never = unknown_sha()
    for method in ("GET", "HEAD"):
        theirs = r.call(method, f"/files/{sha}", who="carol")
        unknown = [r.call(method, f"/files/{never}", who="carol") for _ in range(2)]
        reason = "route_not_found" if method == "GET" else None
        if r.expect(theirs, 404, reason, f"{method} {what} as carol") and \
                all(r.expect(a, 404, reason, f"{method} a file nobody uploaded as carol") for a in unknown):
            same_as_unknown(r, theirs, sha, unknown, never,
                            f"carol's {method} answer for {what} against her answers for a file nobody uploaded")


@rule("R-FILE-4 an attachment names a file the person may read; at most 10, else 400; else 422 proof_missing_file",
      area=AREA)
def file_4(r):
    r.reset(boards=alpha_without_carol())
    ids = [r.upload(f"file {n}".encode()).at("id") for n in range(11)]
    r.post(channel="f4", attachments=[{"id": i} for i in ids[:10]])
    a = r.call("POST", "/boards/alpha/messages",
               body={"channel": "f4", "text": "x", "attachments": [{"id": i} for i in ids]}, check_request=False)
    r.expect(a, 400, "usage", "a post with 11 attachments")
    never = [{"id": f"file_{unknown_sha()}"}]
    r.expect(r.post(channel="f4", attachments=never, expect=None), 422, "proof_missing_file",
             "a post that attaches a file never uploaded")
    unknown = [r.post(board="beta", channel="f4", who="carol", attachments=never, expect=None) for _ in range(2)]
    for a in unknown:
        r.expect(a, 422, "proof_missing_file", "carol attaches a file never uploaded")
    sha = sha256(REPORT)
    r.upload(REPORT)
    r.post(channel="f4", attachments=[{"id": f"file_{sha}"}])
    theirs = r.post(board="beta", channel="f4", who="carol", attachments=[{"id": f"file_{sha}"}], expect=None)
    if r.expect(theirs, 422, "proof_missing_file", "carol attaches alice's file from alpha"):
        # The answers may differ only in the file ID they name and in what differs between any two answers.
        same_as_unknown(r, theirs, sha, unknown, unknown_sha(),
                        "carol's answer for alice's file against her answers for an unknown ID")
    hidden_as_unknown(r, sha, "alice's file")
    t = mid(r.task(board="beta", channel="q/f4", who="carol"))
    c = r.claim("beta", t, who="carol")
    proof = [{"kind": "file", "summary": "the report", "fileId": f"file_{sha}"}]
    r.expect(r.post_json(f"/boards/beta/tasks/{t}/complete", {"proof": proof, "epoch": c.at("epoch"),
                                                               "token": c.at("token")}, who="carol"),
             422, "proof_missing_file", "carol completes a beta task with a file item naming alice's file")


@rule("R-FILE-5 GET /files returns the bytes only to an uploader or a reader of a referencing message", area=AREA)
def file_5(r):
    r.reset(boards=alpha_without_carol())
    sha = sha256(REPORT)
    r.upload(REPORT)
    r.post(channel="f5", attachments=[{"id": f"file_{sha}"}])
    hidden_as_unknown(r, sha, "alice's file")
    a = r.get(f"/files/{sha}", who="bob")
    if r.expect(a, 200, what="GET as bob, who reads alpha"):
        r.eq(a.resp.body, REPORT, "the bytes bob gets")


@rule("R-FILE-6 HEAD /files is 404 before an upload and 200 after", area=AREA)
def file_6(r):
    r.reset()
    sha = sha256(REPORT)
    r.expect(head_file(r, sha, "alice"), 404, what="HEAD before the upload")
    r.upload(REPORT)
    r.expect(head_file(r, sha, "alice"), 200, what="HEAD after the upload")
