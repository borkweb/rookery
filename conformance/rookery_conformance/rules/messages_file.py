"""Messages rule tests: files and attachments (R-FILE)."""
import json
import re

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


def same_but_id(value, sha):
    """value with the hash masked in every string: a body, or a header value."""
    return json.loads(json.dumps(value).replace(sha, "<sha256>"))


def unknown_sha(n=1):
    return sha256(f"never uploaded by anyone in this run, {n}".encode())


# Headers that differ between any two answers: they say nothing about a file.
NOISE_HEADERS = {"date", "content-length"}
MISSING = object()
TOKENS = re.compile(r"[A-Za-z0-9]+|[^A-Za-z0-9]+")
WORD = re.compile(r"[A-Za-z0-9]+")


def kind(v):
    return type(v).__name__ if v is not None else "null"


def template(values):
    """A token template of strings that vary per request: each run of letters and digits that differs between them is
    a wildcard, and every other token must be the same. When they do not split alike, the tokens they share at the
    start and the end stay, and what is between them is a wildcard."""
    split = [TOKENS.findall(v) for v in values]
    if len({len(t) for t in split}) == 1:
        parts = []
        for column in zip(*split):
            if len(set(column)) == 1:
                parts.append((re.escape(column[0]), column[0]))
            elif all(WORD.fullmatch(t) for t in column):
                parts.append(("[A-Za-z0-9]+", "*"))
            else:
                break
        else:
            return re.compile("".join(p for p, _ in parts)), "".join(s for _, s in parts)
    head = 0
    while all(len(t) > head for t in split) and len({t[head] for t in split}) == 1:
        head += 1
    tail = 0
    while all(len(t) > head + tail for t in split) and len({t[-1 - tail] for t in split}) == 1:
        tail += 1
    start, end = "".join(split[0][:head]), "".join(split[0][len(split[0]) - tail:])
    return re.compile(re.escape(start) + ".*" + re.escape(end), re.S), start + "*" + end


def differences(theirs, one, again, other, at=""):
    """Where carol's answer about a file that exists differs from her answers about files that do not, all masked: one
    and again are two answers about the same unknown hash, other is about a second one (D-42 as ruled).
    - A value that all three share must be in theirs and equal.
    - A value equal in one and again but not in other is derived from the hash (an ETag): theirs must have its type.
    - A value that differs between one and again is per-request noise: a string must match their token template;
      another value must have its type. Lists of one length are compared item by item.
    - A key present in only some of the three may be noise or derived: theirs may leave it out. A key in none of the
      three is a difference, because it can tell the two files apart."""
    where = at or "/"
    three = (one, again, other)
    if all(isinstance(x, dict) for x in (theirs, *three)):
        found = []
        for k in sorted(set(theirs).union(*three)):
            vals = [x.get(k, MISSING) for x in three]
            t = theirs.get(k, MISSING)
            here = f"{at}/{k}"
            if all(v is MISSING for v in vals):
                found.append(f"{here}: {json.dumps(t)}, which no answer for an unknown file carries")
            elif all(v is not MISSING for v in vals):
                found += [f"{here} is missing, and every answer for an unknown file carries it"] if t is MISSING \
                    else differences(t, *vals, here)
            elif t is not MISSING and kind(t) not in {kind(v) for v in vals if v is not MISSING}:
                found.append(f"{here}: {json.dumps(t)}, a {kind(t)} where the unknown answers carry another type")
        return found
    if all(isinstance(x, list) for x in (theirs, *three)) and len({len(x) for x in (theirs, *three)}) == 1:
        return [p for n, item in enumerate(theirs) for p in differences(item, *(x[n] for x in three), f"{at}/{n}")]
    if one == again == other:
        return [] if theirs == one else [f"{where}: {json.dumps(theirs)}, expected {json.dumps(one)}"]
    if one == again or not all(isinstance(x, str) for x in (theirs, *three)):
        # Derived from the hash, or noise that is not a string: only its type is held.
        return [] if kind(theirs) == kind(one) else [f"{where}: {json.dumps(theirs)}, a {kind(theirs)} where the "
                                                     f"unknown answers carry a {kind(one)}"]
    rx, shown = template(three)
    return [] if rx.fullmatch(theirs) else [f"{where}: {json.dumps(theirs)}, which does not match {json.dumps(shown)}, "
                                            f"the template of the unknown answers"]


def headers_of(a, sha):
    """The headers of an answer by lower-case name, the hash masked, without those that differ on every answer."""
    names = {k.lower() for k, _ in a.resp.header_list} - NOISE_HEADERS
    return {n: same_but_id(a.resp.header(n), sha) for n in names}


def same_as_unknown(r, theirs, sha, unknown, what):
    """theirs, the answer about a file that exists, against answers about files that do not: unknown is
    [(answer, its hash)], two about one hash and one about another. Each is masked by its own hash."""
    bodies = [same_but_id(a.body, s) if isinstance(a.body, (dict, list)) else a.body for a, s in unknown]
    mine = same_but_id(theirs.body, sha) if isinstance(theirs.body, (dict, list)) else theirs.body
    found = differences(mine, *bodies)
    found += [f"header {x}" for x in differences(headers_of(theirs, sha), *(headers_of(a, s) for a, s in unknown))]
    r.true(not found, f"{what}, hashes masked: " + "; ".join(found))


def hidden_as_unknown(r, sha, what):
    """carol's GET and HEAD of a file she may not read get 404, answers that cannot be told from her answers for files
    that nobody uploaded, up to the hash, values derived from it and per-request noise (R-FILE-5, DEFAULT D-42). She
    asks about one unknown hash twice and about a second once, so noise and derived values can be told apart."""
    for method in ("GET", "HEAD"):
        theirs = r.call(method, f"/files/{sha}", who="carol")
        unknown = [(r.call(method, f"/files/{s}", who="carol"), s)
                   for s in (unknown_sha(), unknown_sha(), unknown_sha(2))]
        reason = "route_not_found" if method == "GET" else None
        if r.expect(theirs, 404, reason, f"{method} {what} as carol") and \
                all(r.expect(a, 404, reason, f"{method} a file nobody uploaded as carol") for a, _ in unknown):
            same_as_unknown(r, theirs, sha, unknown,
                            f"carol's {method} answer for {what} against her answers for files nobody uploaded")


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
    unknown = [(r.post(board="beta", channel="f4", who="carol", attachments=[{"id": f"file_{s}"}], expect=None), s)
               for s in (unknown_sha(), unknown_sha(), unknown_sha(2))]
    for a, _ in unknown:
        r.expect(a, 422, "proof_missing_file", "carol attaches a file never uploaded")
    sha = sha256(REPORT)
    r.upload(REPORT)
    r.post(channel="f4", attachments=[{"id": f"file_{sha}"}])
    theirs = r.post(board="beta", channel="f4", who="carol", attachments=[{"id": f"file_{sha}"}], expect=None)
    if r.expect(theirs, 422, "proof_missing_file", "carol attaches alice's file from alpha"):
        # The answers may differ only in the file ID they name and in what differs between any two answers.
        same_as_unknown(r, theirs, sha, unknown, "carol's answer for alice's file against her answers for unknown IDs")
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
