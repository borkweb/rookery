"""Each wrong answer makes the replayer fail. The replay double builds the right answer, a mutation changes
it, and the test checks that the fixture fails for that reason. Each failure is printed."""
import copy
import unittest

from double import ReplayDouble
from support import SEED, SPEC, fixture, replay


def wrong_status(r):
    r["status"] = 200


def changed_value(r):
    r["body"]["message"]["text"] = "build is red"


def missing_header(r):
    r["headers"].pop("Waystone-Contract-Supported")


def failed_match(r):
    r["body"]["result"]["content"][0]["text"] = "not found"


def one_more_winner(rs):
    loser = next(r for r in rs if r["status"] == 409)
    loser["status"], loser["body"] = 200, copy.deepcopy(next(x for x in rs if x["status"] == 200)["body"])


def absent_header_present(r):
    r["headers"]["Deprecation"] = "@1893456000"


def match_header_missing(r):
    r["headers"].pop("WWW-Authenticate")


def same_as_differs(r):
    r["body"]["reason"] = "route_not_found"


def equal_across_differs(rs):
    rs[3]["body"]["token"] = "f" * 32


def invalid_variable(r):
    r["body"]["limits"]["maxWaitMs"] = "20000"


def extra_key_in_closed_record(rs):
    rs[5]["body"]["task"]["extra"] = 1


def replayed_off_by_one(rs):
    r = next(r for r in rs if r["body"].get("replayed") is True)
    r["body"].pop("replayed")


def wrong_header_value(r):
    r["headers"]["Waystone-Contract-Supported"] = "min=0.2.0, current=9.9.9"


def parallel_body_missing_a_field(rs):
    rs[4]["body"].pop("leaseMs")


def extra_key_in_message(r):
    r["body"]["message"]["extra"] = 1


def malformed_winner(rs):
    next(r for r in rs if r["status"] == 200)["body"] = {"totally": "wrong"}


def winner_without_body(rs):
    next(r for r in rs if r["status"] == 200)["body"] = None


def body_on_202(r):
    r["body"] = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "not a request"}}


def wrong_reason_on_mcp_401(r):
    r["body"] = {"reason": "forbidden", "message": "no", "hint": None, "next": []}


def extra_key_in_error_body(r):
    r["body"]["extra"] = "a key that error.schema.json allows"


def extra_key_in_parallel_error_body(rs):
    for r in rs:
        if r["status"] == 409:
            r["body"]["extra"] = "a key that error.schema.json allows"


class WithDouble:
    """A mutation built from the double's own fresh values, after the fixture is loaded."""

    def __init__(self, build):
        self.build = build


def alias(pointer, recorded):
    def build(double):
        live = double.scripts[0].lit.map[recorded]

        def mutate(r):
            node = r["body"]
            for k in pointer[:-1]:
                node = node[k]
            node[pointer[-1]] = live
        return mutate
    return WithDouble(build)


def same_event_cursor(r):
    r["body"]["events"][1]["cursor"] = r["body"]["events"][0]["cursor"]


def name_in_prose(fid, step, field, template, recorded):
    """A correct answer whose prose names a live value: a message or hint is free text (A1R-15)."""
    def build(double):
        live = double.scripts[0].lit.map[recorded]

        def mutate(r):
            r["body"][field] = template.format(live)
        return mutate
    return WithDouble(build)


def prefix_cursors(double):
    """Cursors in a legal format where one is a prefix of a later one, as a stream ID with a counter can be."""
    double.scripts[0].lit.map["c0000000101"] = "1893456000000-1"
    double.scripts[0].lit.map["c0000000102"] = "1893456000000-12"
    return lambda r: None


def head_at_reset(double):
    """Nothing is written between the reset and the head read, so a server may give both one cursor, although the
    recording numbers them apart."""
    lit = double.scripts[0].lit.map
    lit["c0000000900"] = lit["c0000000000"]
    return lambda r: None


def capture_twice(double):
    first = double.scripts[0].lit.map["msg_0mx5ab0019ssssssssss"]

    def mutate(r):
        r["body"]["message"]["id"] = first
        r["body"]["ref"] = "test:alpha:" + first
    return mutate


def capture_not_carried(fx):
    recorded = fx["steps"][1]["response"]["body"]["message"]["id"]

    def mutate(r):
        r["body"]["message"]["id"] = recorded
        r["body"]["ref"] = "test:alpha:" + recorded
    return mutate


# (name, fixture, step, mutation, a phrase the failure must contain)
MUTATIONS = [
    ("a wrong status", "post", 1, wrong_status, "status 200, expected 201"),
    ("a changed body value outside a variable pointer", "post", 1, changed_value, "body /message/text"),
    ("a missing header", "post", 1, missing_header, "header Waystone-Contract-Supported is missing"),
    ("a failed match", "mcp-initialize-and-call", 4, failed_match, "does not match"),
    ("a parallel outcome count off by one", "claim-and-lose", 5, one_more_winner, "2 responses, expected 1"),
    ("a header from absentHeaders that is present", "post", 1, absent_header_present, "Deprecation must be absent"),
    ("a matchHeaders header that is missing", "test-mode-fence", 0, match_header_missing,
     "header WWW-Authenticate is missing"),
    ("a sameAs pointer that differs", "test-mode-fence", 1, same_as_differs, "sameAs step 0 /reason"),
    ("an equalAcross value that differs", "same-key-claims", 2, equal_across_differs, "equalAcross /token differs"),
    ("a schema-invalid value at a variable pointer", "meta", 1, invalid_variable, "body vs meta.schema.json"),
    ("an extra key in a closed record", "same-key-claims", 2, extra_key_in_closed_record,
     "R-VER-12: /task: Additional properties are not allowed"),
    ("a replayed count off by one in a parallel step", "same-key-claims", 2, replayed_off_by_one,
     '"replayed": false}: 2 responses, expected 1'),
    ("a captured value that is not carried into a later step", "post", 2, None, "body /message/id"),
    ("a wrong header value", "post", 1, wrong_header_value,
     f"header Waystone-Contract-Supported: 'min=0.2.0, current=9.9.9', expected 'min=0.2.0, current={SPEC.version}'"),
    ("a parallel response that only its schema catches", "same-key-claims", 2, parallel_body_missing_a_field,
     "body vs claim.schema.json#/$defs/result: /: 'leaseMs' is a required property"),
    ("a malformed body on a status the recording does not show (the winning claim)", "claim-and-lose", 5,
     malformed_winner, "body vs sync.yaml POST /boards/{board}/tasks/{id}/claim 200: /: 'ref' is a required property"),
    ("no body on a status the recording does not show (the winning claim)", "claim-and-lose", 5, winner_without_body,
     "no body; sync.yaml POST /boards/{board}/tasks/{id}/claim 200 gives a JSON body"),
    ("a body on an MCP 202, which has none", "mcp-initialize-and-call", 2, body_on_202,
     "a body on a response that has none (mcp.yaml POST /mcp 202)"),
    ("a wrong reason on an MCP 401 that the recording gives no body", "control-token-scope", 3,
     wrong_reason_on_mcp_401, "reason 'forbidden' with status 401, expected unauthenticated"),
    ("another person's new message with the first message's ID", "idempotent-replay", 4,
     alias(["message", "id"], "msg_0mx5ab0002bbbbbbbbbb"),
     "where the recording has 'msg_0mx5ab0003cccccccccc'; it stood for 'msg_0mx5ab0002bbbbbbbbbb' before"),
    ("a write whose cursor did not move past the first post's", "idempotent-replay", 4,
     alias(["cursor"], "c0000000101"), "where the recording has 'c0000000102'; it stood for 'c0000000101' before"),
    ("the first write after the reset answers the reset's cursor", "post", 1, alias(["cursor"], "c0000000000"),
     "where the recording has 'c0000000001'; it stood for 'c0000000000' before"),
    ("two events of one page with one cursor, neither captured", "claim-lost-after-lapse", 6, same_event_cursor,
     "variable /events/1/cursor"),
    ("a second captured message with the first one's ID", "deprecation-warning", 3, WithDouble(capture_twice),
     "stands for both 'msg_0mx5ab0019ssssssssss' and 'msg_0mx5ab0020tttttttttt'"),
]

# Answers that the contract allows and the recording does not show: each must still pass.
ALLOWED = [
    ("an extra key in an error body", "test-mode-fence", 0, extra_key_in_error_body),
    ("an extra key in a parallel step's error bodies", "claim-and-lose", 5, extra_key_in_parallel_error_body),
    ("a body on an MCP 404, for which mcp.yaml declares no content", "mcp-i-json", 5, wrong_reason_on_mcp_401),
    ("a 410 message that names the live cursor", "cursor-pruned", 6,
     name_in_prose("cursor-pruned", 6, "message", "events after {} were deleted", "c0000002001")),
    ("a hint that names the live task ID", "claim-lost-after-lapse", 5,
     name_in_prose("claim-lost-after-lapse", 5, "hint", "claim {} again", "msg_0mx5ab0007gggggggggg")),
    ("cursors where one is a prefix of a later one", "idempotent-replay", 4, WithDouble(prefix_cursors)),
    ("a head read right after a reset at the reset's cursor", "upgrade-required", 1, WithDouble(head_at_reset)),
]


class Mutations(unittest.TestCase):
    def test_each_mutation_fails_the_replay(self):
        report = []
        for name, fid, step, mutate, phrase in MUTATIONS:
            with self.subTest(name):
                fx = fixture(fid)
                if mutate is None:
                    mutate = capture_not_carried(fx)
                clean = ReplayDouble(SPEC, SEED)
                bad = ReplayDouble(SPEC, SEED, mutations={} if isinstance(mutate, WithDouble) else {(fid, step): mutate})
                try:
                    clean.load(fx)
                    self.assertEqual(replay(clean, fx)[0], "PASS", f"{fid} without the mutation")
                    bad.load(fx)
                    if isinstance(mutate, WithDouble):
                        bad.mutations[(fid, step)] = mutate.build(bad)
                    status, issues, _ = replay(bad, fx)
                finally:
                    clean.close()
                    bad.close()
                self.assertEqual(status, "FAIL", name)
                self.assertTrue(any(phrase in i for i in issues), f"{name}: {phrase!r} not in {issues}")
                report.append(f"{name} ({fid} step {step}): FAIL\n        " + "\n        ".join(issues))
        print("\n    " + "\n    ".join(report))

    def test_each_allowed_answer_passes(self):
        for name, fid, step, mutate in ALLOWED:
            with self.subTest(name):
                fx = fixture(fid)
                d = ReplayDouble(SPEC, SEED, mutations={} if isinstance(mutate, WithDouble) else {(fid, step): mutate})
                try:
                    d.load(fx)
                    if isinstance(mutate, WithDouble):
                        d.mutations[(fid, step)] = mutate.build(d)
                    status, issues, _ = replay(d, fx)
                finally:
                    d.close()
                self.assertEqual((status, issues), ("PASS", []), name)

    def test_the_record_checks_run_on_a_plain_step(self):
        # A step whose message sits under a variable pointer and that names no response schema: only the checks on
        # every response body (R-MSG-1, R-VER-12) can see an extra key in the message.
        fx = copy.deepcopy(fixture("post"))
        st = fx["steps"][1]
        st.pop("responseSchema")
        st["variable"] = ["/message", "/cursor"]
        bad = ReplayDouble(SPEC, SEED, mutations={("post", 1): extra_key_in_message})
        clean = ReplayDouble(SPEC, SEED)
        try:
            clean.load(fx)
            self.assertEqual(replay(clean, fx)[:2], ("PASS", []))
            bad.load(fx)
            status, issues, _ = replay(bad, fx)
        finally:
            clean.close()
            bad.close()
        self.assertEqual(status, "FAIL")
        self.assertTrue(any("R-MSG-1: /message has extra keys ['extra']" in i for i in issues), issues)
        print("\n    " + "\n    ".join(issues))
