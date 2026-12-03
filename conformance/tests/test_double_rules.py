"""Rule tests against the task double: each passes against the double as written and fails against the double with
the one fault that breaks its rule. The failing half is the evidence that the test can fail; the passing half is the
evidence that it does not fail a server that follows the rule."""
import argparse
import unittest

from support import SPEC
from task_double import BUGS, TaskDouble
from rookery_conformance.checks import ResponseChecker
from rookery_conformance.rules import RULE_TESTS

# rule ID -> (fault, a line of the problem that the fault must cause)
FAULTS = {
    "R-MSG-12": ("channels_reversed", "the channels: [[\"y\", 1], [\"x\", 2]], expected [[\"x\", 2], [\"y\", 1]]"),
    "R-OWN-1": ("own_no_manager", "dave edits alice/claude:a's message: PATCH"),
    "R-REV-1": ("rev_on_label", "the revision after post, edit, label, react and delete: [1, 2, 3, 3, 4]"),
    "R-LABEL-3": ("label_noop_event", "labels.changed payloads after labelling a=1 twice"),
    "R-SCHEMA-2": ("schema_created_again", "the second create's created: true, expected false"),
    "R-FILE-3": ("file_first_name", "bob's name and type: [\"report.txt\", \"text/markdown\"]"),
    "R-FILE-4": ("leak404", "carol's GET answer for alice's file against her answer for a file nobody uploaded"),
    "R-FILE-5": ("leak404", "carol's GET answer for alice's file against her answer for a file nobody uploaded"),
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
        self.assertEqual({f for f, _ in FAULTS.values()} - set(BUGS), set())

    def test_each_rule_test_passes_the_double_and_fails_its_fault(self):
        for rule_id, (fault, line) in FAULTS.items():
            with self.subTest(rule_id):
                test = rule_test(rule_id)
                self.assertEqual(run_on(test, TaskDouble()), [], "against the double")
                problems = run_on(test, TaskDouble(bugs={fault}))
                self.assertTrue(any(line in p for p in problems), f"{fault}: {problems}")
