"""coverage.json maps every Test line, and the check fails on a deleted entry, a new Test line, an entry
for a rule that is gone, and an http entry marked tested without a test."""
import json
import os
import shutil
import tempfile
import unittest

from support import SPEC
from rookery_conformance import coverage
from rookery_conformance.registry import names

FIXTURES = [os.path.basename(p)[:-5] for p in SPEC.fixture_paths()]


TASKS_LANDED = {"R-TASK-1", "R-TASK-2", "R-TASK-3", "R-TASK-4", "R-TASK-5", "R-TASK-6", "R-TASK-7", "R-TASK-8",
                "R-PREC-2", "R-CLAIM-1", "R-CLAIM-2", "R-CLAIM-3", "R-CLAIM-4", "R-CLAIM-5", "R-CLAIM-6",
                "R-CLAIM-7", "R-CLAIM-8", "R-LEASE-1", "R-LEASE-2", "R-LEASE-3", "R-LEASE-4", "R-LEASE-5",
                "R-LEASE-6", "R-LEASE-7", "R-LEASE-8", "R-NEEDS-1", "R-NEEDS-2", "R-NEEDS-3", "R-NEEDS-4",
                "R-NEEDS-5", "R-NEEDS-6", "R-PROOF-1", "R-PROOF-2", "R-PROOF-3", "R-PROOF-4", "R-PROOF-5",
                "R-PROOF-6", "R-PROOF-7", "R-PROOF-8", "R-PROOF-9", "R-PROOF-11", "R-CARD-1", "R-CARD-2", "R-CARD-3",
                "R-CARD-4", "R-CARD-6", "R-CARD-7", "R-INBOX-1", "R-INBOX-2", "R-INBOX-3", "R-INBOX-4",
                "R-INBOX-5", "R-INBOX-6", "R-INBOX-7", "R-INBOX-8", "R-INBOX-9", "R-INBOX-10"}

class Coverage(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.beh = os.path.join(self.tmp, "behavior.md")
        self.cov = os.path.join(self.tmp, "coverage.json")
        shutil.copy(SPEC.behavior_path(), self.beh)
        shutil.copy(coverage.COVERAGE, self.cov)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def run_check(self):
        return coverage.check(self.beh, self.cov, names(), FIXTURES)

    def edit_coverage(self, fn):
        with open(self.cov) as f:
            doc = json.load(f)
        fn(doc["entries"])
        with open(self.cov, "w") as f:
            json.dump(doc, f)

    def test_the_real_files_pass(self):
        problems, counts = self.run_check()
        self.assertEqual(problems, [])
        self.assertEqual(counts["lines"], 285)
        self.assertEqual(counts["tested"] + counts["pending"], counts["http"])
        self.assertGreater(counts["pending"], 0)
        print("\n    " + coverage.describe(counts))

    def test_every_landed_entry_is_tested_and_no_other(self):
        # core and messages have landed whole; tasks lands family by family.
        http = [e for e in coverage.entries() if e.get("category") == "http"]

        def landed(e):  # a shared-tasks part stays pending: shared tasks are not served yet
            return e["area"] in ("core", "messages") or (e["rule"] in TASKS_LANDED and e["area"] == "tasks")

        self.assertEqual([e["rule"] for e in http if landed(e) and e["status"] != "tested"], [])
        self.assertEqual([e["rule"] for e in http if not landed(e) and e["status"] != "pending"], [])
        self.assertEqual((sum(e["status"] == "tested" for e in http), sum(e["status"] == "pending" for e in http)),
                         (159, 69))

    def test_a_deleted_entry_fails(self):
        self.edit_coverage(lambda es: es.remove(next(e for e in es if e["rule"] == "R-LINK-2")))
        problems, _ = self.run_check()
        self.assertEqual(problems, ["R-LINK-2: Test line 1 has no entry in coverage.json"])

    def test_a_new_test_line_fails(self):
        with open(self.beh, "a") as f:
            f.write("\n**R-TEST-99** A new rule.\nTest: Something new.\n")
        problems, counts = self.run_check()
        self.assertEqual(problems, ["R-TEST-99: Test line 1 has no entry in coverage.json"])
        self.assertEqual(counts["lines"], 286)

    def test_a_second_test_line_in_a_rule_fails(self):
        text = open(self.beh).read().replace("Test: The suite refuses to run unless",
                                             "Test: Another line.\nTest: The suite refuses to run unless")
        with open(self.beh, "w") as f:
            f.write(text)
        problems, _ = self.run_check()
        self.assertEqual(problems, ["R-TEST-1: Test line 2 has no entry in coverage.json"])

    def test_an_entry_for_a_removed_rule_fails(self):
        self.edit_coverage(lambda es: es.append({"rule": "R-GONE-1", "category": "http", "status": "pending"}))
        problems, _ = self.run_check()
        self.assertEqual(problems, ["R-GONE-1: coverage.json has an entry for Test line 1, which behavior.md does "
                                    "not have"])

    def test_tested_without_a_test_and_pending_with_one_fail(self):
        def edit(es):
            next(e for e in es if e["rule"] == "R-LINK-2")["status"] = "tested"
            next(e for e in es if e["rule"] == "R-TEST-9")["status"] = "pending"
        self.edit_coverage(edit)
        problems, _ = self.run_check()
        self.assertEqual(problems, ["R-LINK-2: marked tested, but no test name contains R-LINK-2",
                                    "R-TEST-9 (the two probes, and before the race groups of single tasks): marked "
                                    "pending, but 2 tests name R-TEST-9; mark it tested",
                                    "R-TEST-9 (the probes before the R-SHARE-11 and R-SHARE-12 race groups): marked "
                                    "pending, but 2 tests name R-TEST-9; mark it tested"])

    def test_the_categories_are_checked(self):
        def edit(es):
            next(e for e in es if e["rule"] == "R-LINK-2").update(category="not-http", reason="x")
            next(e for e in es if e["rule"] == "R-ID-6")["category"] = "covered-by:R-NOPE-1"
            next(e for e in es if e["rule"] == "R-MSG-3").update(category="client")
        self.edit_coverage(edit)
        problems, _ = self.run_check()
        self.assertEqual(sorted(problems), [
            "R-ID-6: covered by R-NOPE-1, which has no http entry",
            "R-LINK-2: not-http only for a line that says so or a rule of README item 4",
            "R-MSG-3: client only for a -C rule or a line that says Client test or Client rule"])

    def test_a_test_line_that_names_shared_tasks_needs_a_shared_part(self):
        def merge(entries):
            keep = [e for e in entries if e["rule"] != "R-NEEDS-5"]
            keep.append({"rule": "R-NEEDS-5", "category": "http", "status": "tested", "area": "tasks"})
            entries[:] = keep
        self.edit_coverage(merge)
        problems, _ = self.run_check()
        self.assertEqual(problems, ["R-NEEDS-5: Test line 1 names shared tasks (`shared-blind`), but no http entry has "
                                    "capability shared-tasks; split off that part"])

    def test_every_shared_clause_of_the_switch_is_marked(self):
        with open(coverage.COVERAGE) as f:
            entries = json.load(f)["entries"]
        for rule in ("R-NEEDS-5", "R-SEARCH-3", "R-TEST-9"):
            caps = [e.get("capability") for e in entries if e["rule"] == rule]
            self.assertIn("shared-tasks", caps, rule)
            self.assertIn(None, caps, rule)

    def test_one_part_of_a_split_rule_may_stay_pending(self):
        parts = {e.get("part"): e["status"] for e in coverage.entries() if e["rule"] == "R-TEST-9"}
        self.assertEqual(parts, {"the two probes, and before the race groups of single tasks": "tested",
                                 "the probes before the R-SHARE-11 and R-SHARE-12 race groups": "pending"})
        self.assertEqual(self.run_check()[0], [])
