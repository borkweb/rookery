"""Rule tests against the task double: each passes against the double as written and fails against the double with
the one fault that breaks its rule. The failing half is the evidence that the test can fail; the passing half is the
evidence that it does not fail a server that follows the rule."""
import argparse
import unittest
from unittest import mock

from support import SPEC
from task_double import BUGS, TaskDouble
from rookery_conformance.checks import ResponseChecker
from rookery_conformance.rules import RULE_TESTS

# rule ID -> [(fault, a line of the problem that the fault must cause)]
GET = "carol's GET answer for alice's file against her answers for files nobody uploaded, hashes masked: "
HEAD = "carol's HEAD answer for alice's file against her answers for files nobody uploaded, hashes masked: "
LEAKS = [
    ("leak404", GET + "/message: \"a file with this hash exists, but you cannot read it\", expected \"no route GET"),
    ("leak404_header", HEAD + "header /rookery-file: \"exists\", which no answer for an unknown file carries"),
    ("noisyleak", GET + "/message: \"a file with this hash exists (request "),
    ("noisyleak_next", GET + "/next/0: \"a file with this hash exists (request "),
]
FAULTS = {
    "R-MSG-12": [("channels_reversed", "the channels: [[\"y\", 1], [\"x\", 2]], expected [[\"x\", 2], [\"y\", 1]]")],
    "R-OWN-1": [("own_no_manager", "dave edits alice/claude:a's message: PATCH")],
    "R-REV-1": [("rev_on_label", "the revision after post, edit, label, react and delete: [1, 2, 3, 3, 4]")],
    "R-LABEL-3": [("label_noop_event", "labels.changed payloads after labelling a=1 twice")],
    "R-SCHEMA-2": [("schema_created_again", "the second create's created: true, expected false")],
    "R-FILE-3": [("file_first_name", "bob's name and type: [\"report.txt\", \"text/markdown\"]")],
    "R-FILE-4": LEAKS,
    "R-FILE-5": LEAKS,
}
# rule ID -> faults that the contract allows, so the test must still pass (D-42: the hash, values derived from it,
# and per-request noise)
ALLOWED = {
    "R-FILE-4": ["reqid", "pathhdr", "etag"],
    "R-FILE-5": ["reqid", "pathhdr", "etag"],
}


def rule_test(rule_id):
    found = [t for t in RULE_TESTS if t.name.split(" ", 1)[0] == rule_id]
    assert len(found) == 1, rule_id
    return found[0]


def run_on(test, double):
    checker = ResponseChecker(SPEC)
    ctx = {"spec": SPEC, "clients": {"test": double},
           "args": argparse.Namespace(control_token="test-control-token-0000000000001"),
           "check": checker.check, "checker": checker}
    return test.fn(ctx)


class RulesOnTheDouble(unittest.TestCase):
    def test_every_fault_is_named(self):
        named = {f for faults in FAULTS.values() for f, _ in faults} | {f for fs in ALLOWED.values() for f in fs}
        self.assertEqual(named - set(BUGS), set())

    def test_each_rule_test_passes_the_double_and_fails_its_fault(self):
        for rule_id, faults in FAULTS.items():
            test = rule_test(rule_id)
            with self.subTest(rule_id):
                self.assertEqual(run_on(test, TaskDouble()), [], "against the double")
            for fault, line in faults:
                with self.subTest(rule_id, fault=fault):
                    problems = run_on(test, TaskDouble(bugs={fault}))
                    self.assertTrue(any(line in p for p in problems), f"{fault}: {problems}")

    def test_each_rule_test_passes_what_the_contract_allows(self):
        for rule_id, faults in ALLOWED.items():
            for fault in faults:
                with self.subTest(rule_id, fault=fault):
                    self.assertEqual(run_on(rule_test(rule_id), TaskDouble(bugs={fault})), [], fault)

    def test_the_file_tests_mask_the_hash_that_the_404_names(self):
        # The double's hidden 404 names the hash asked for. Unmasked, its message differs between the two unknown
        # hashes, so it reads as a value derived from the hash and only its type is held: leak404 then passes.
        test = rule_test("R-FILE-5")
        with mock.patch("rookery_conformance.rules.messages_file.same_but_id", lambda value, sha: value):
            self.assertEqual(run_on(test, TaskDouble(bugs={"leak404"})), [])
        self.assertNotEqual(run_on(test, TaskDouble(bugs={"leak404"})), [])
