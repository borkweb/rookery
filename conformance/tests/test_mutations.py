"""C6: each wrong answer of S-15 makes the replayer fail. The replay double builds the right answer, a mutation changes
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
    r["headers"].pop("Rookery-Contract-Supported")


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
    ("a missing header", "post", 1, missing_header, "header Rookery-Contract-Supported is missing"),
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
                bad = ReplayDouble(SPEC, SEED, mutations={(fid, step): mutate})
                try:
                    clean.load(fx)
                    self.assertEqual(replay(clean, fx)[0], "PASS", f"{fid} without the mutation")
                    bad.load(fx)
                    status, issues, _ = replay(bad, fx)
                finally:
                    clean.close()
                    bad.close()
                self.assertEqual(status, "FAIL", name)
                self.assertTrue(any(phrase in i for i in issues), f"{name}: {phrase!r} not in {issues}")
                report.append(f"{name} ({fid} step {step}): FAIL\n        " + "\n        ".join(issues))
        print("\n    " + "\n    ".join(report))
