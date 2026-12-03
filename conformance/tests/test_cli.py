"""The whole command against doubles: the output lines, the summary, the exit status, and the
`--without-capability shared-tasks` switch."""
import os
import shutil
import tempfile
import unittest

from double import ReplayDouble
from live_double import CAPABILITIES, LiveDouble
from support import SEED, SPEC, cli, fixtures
from rookery_conformance.replay import is_shared

BASELINE = [c for c in CAPABILITIES if c != "shared-tasks"]


class Servers:
    """A test start and a production start. Each replays its fixtures in the CLI's order, from the first reset on, and
    a live double answers before and after them (the start-up checks, item 1, the fence and the probes)."""

    def __init__(self, without_shared=False, meta_lists_shared=False, only=None):
        caps = CAPABILITIES if meta_lists_shared or not without_shared else BASELINE
        self.live_test = LiveDouble(capabilities=caps)
        self.live_prod = LiveDouble(test_mode=False, capabilities=caps)
        drop = () if meta_lists_shared or not without_shared else ("shared-tasks",)
        self.test = ReplayDouble(SPEC, SEED, fallback=self.live_test, drop_capabilities=drop)
        self.prod = ReplayDouble(SPEC, SEED + 1, fallback=self.live_prod)
        for fx in fixtures():
            if (without_shared and is_shared(fx)) or (only and fx["id"] not in only):
                continue
            (self.prod if fx.get("start") == "production" else self.test).load(fx)

    def close(self):
        for d in (self.test, self.prod, self.live_test, self.live_prod):
            d.close()


class Cli(unittest.TestCase):
    def test_a_full_run_passes_but_is_not_a_claim_while_entries_are_pending(self):
        s = Servers()
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        self.assertEqual([line for line in out if line.startswith("FAIL")], [])
        self.assertEqual(sum(line.startswith("PASS fixture ") for line in out), 37)
        self.assertEqual(sum(line.startswith("PASS R-TEST-2 production start") for line in out), 18)
        self.assertEqual(sum(line.startswith("PASS R-TEST-9") for line in out), 2)
        self.assertEqual(sum(line.startswith("PASS R-TEST-1") or line.startswith("PASS R-TEST-10") for line in out), 3)
        self.assertFalse(any(line.startswith("SKIP") for line in out))
        self.assertTrue(out[-3].startswith("coverage: 285 Test lines"), out[-3])
        self.assertRegex(out[-2], r"^not a claim: \d+ coverage entries are pending$")
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")
        print("\n    " + "\n    ".join(out[:4] + ["..."] + out[-6:]))

    def test_without_shared_tasks_skips_exactly_the_shared_items(self):
        s = Servers(without_shared=True)
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only",
                             "--without-capability", "shared-tasks"])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        skips = [line for line in out if line.startswith("SKIP")]
        # Expected: the 5 shared fixtures, and every recorded meta body that lists shared-tasks, found here from the
        # fixtures themselves (meta.json has two; control-token-scope and deprecation-warning read meta too).
        caps = "expected ['batch', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move', 'test-mode'] instead"
        expected = []
        for fx in fixtures():
            if is_shared(fx):
                expected.append(f"SKIP (capability shared-tasks off) fixture {fx['id']}")
                continue
            for st in fx["steps"]:
                if "shared-tasks" in ((st["response"].get("body") or {}).get("capabilities") or []):
                    expected.append(f"SKIP (capability shared-tasks off) fixture {fx['id']} /capabilities compared "
                                    f"with the recording in step {st['name']!r}: {caps}")
        self.assertEqual(sorted(skips), sorted(expected))
        self.assertEqual(sum("fixture shared-" in line for line in skips), 5)
        self.assertEqual(sum("fixture meta /capabilities" in line for line in skips), 2)
        # The two other fixtures that read meta compare a capability list too, and the switch covers them.
        for fid in ("control-token-scope", "deprecation-warning"):
            self.assertTrue(any(f"fixture {fid} /capabilities" in line for line in skips), fid)
        self.assertEqual(sum(line.startswith("PASS fixture ") for line in out), 32)
        self.assertIn("capability shared-tasks off; --fixtures-only", out[-2])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")
        print("\n    " + "\n    ".join(skips + out[-4:]))

    def test_without_shared_tasks_a_meta_that_lists_it_fails(self):
        s = Servers(without_shared=True, meta_lists_shared=True, only=["meta"])
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only",
                             "--without-capability", "shared-tasks", "--fixture", "meta"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        self.assertIn("FAIL fixture meta", out)
        self.assertTrue(any("body /capabilities: 9 items, expected 8" in line for line in out), out)
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")

    def test_a_missing_production_url_fails_the_production_items(self):
        s = Servers(only=["post", "test-mode-fence"])
        try:
            code, out = cli(["--base-url", s.test.url, "--fixtures-only", "--fixture", "post",
                             "--fixture", "test-mode-fence"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        self.assertIn("PASS fixture post", out)
        self.assertIn("FAIL fixture test-mode-fence", out)
        self.assertIn("    start 'production' needs --production-url", out)

    def test_the_coverage_check_prints_the_counts_and_fails_on_a_new_test_line(self):
        tmp = tempfile.mkdtemp()
        try:
            beh = os.path.join(tmp, "behavior.md")
            shutil.copy(SPEC.behavior_path(), beh)
            code, out = cli(["--check-coverage", "--behavior", beh])
            self.assertEqual(code, 0, out)
            self.assertTrue(out[0].startswith("coverage: 285 Test lines"), out)
            with open(beh, "a") as f:
                f.write("\n**R-TEST-99** A new rule.\nTest: Something new.\n")
            code, out = cli(["--check-coverage", "--behavior", beh])
        finally:
            shutil.rmtree(tmp)
        self.assertEqual(code, 1, out)
        self.assertEqual(out, ["FAIL coverage: R-TEST-99: Test line 1 has no entry in coverage.json",
                               out[1], "RESULT FAIL"])
        print("\n    " + "\n    ".join(out))

    def test_a_rule_test_that_needs_shared_tasks_is_skipped_only_under_the_switch(self):
        from unittest import mock
        from rookery_conformance.registry import SuiteTest

        ran = []
        demo = SuiteTest("R-SHARE-4 (demo) a shared rule test", "rule", "test", lambda ctx: ran.append(1) or [],
                         capability="shared-tasks")
        plain = SuiteTest("R-MSG-3 (demo) a plain rule test", "rule", "test", lambda ctx: ran.append(2) or [])
        outs = {}
        for switch in (False, True):
            s = Servers(without_shared=switch, only=["meta"])
            try:
                with mock.patch("rookery_conformance.cli.RULE_TESTS", [demo, plain]):
                    argv = ["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta"]
                    code, outs[switch] = cli(argv + (["--without-capability", "shared-tasks"] if switch else []))
            finally:
                s.close()
            self.assertEqual(code, 0, "\n".join(outs[switch]))
        self.assertIn("PASS R-SHARE-4 (demo) a shared rule test", outs[False])
        self.assertIn("SKIP (capability shared-tasks off) R-SHARE-4 (demo) a shared rule test", outs[True])
        self.assertIn("PASS R-MSG-3 (demo) a plain rule test", outs[True])
        self.assertEqual(ran, [1, 2, 2])
        self.assertEqual(outs[True][-1], "NOT A CONFORMANCE CLAIM")

    def test_a_server_without_one_route_still_gets_a_line_for_every_fixture_and_a_summary(self):
        # A server that does not serve /mcp yet: the fixtures that use it fail with their reasons, and the run goes on.
        s = Servers()
        s.test.not_found = ("/mcp",)
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        self.assertFalse(any(line.startswith("REFUSED") for line in out), out)
        uses_mcp = {fx["id"] for fx in fixtures() if fx.get("start") != "production"
                    and any(st["request"]["path"].startswith("/mcp") for st in fx["steps"] if "request" in st)}
        failed = {line.split()[2] for line in out if line.startswith("FAIL fixture ")}
        passed = {line.split()[2] for line in out if line.startswith("PASS fixture ")}
        self.assertEqual(failed, uses_mcp)
        self.assertEqual(len(failed | passed), 37)
        self.assertTrue(any("mcp-i-json" in line for line in out if line.startswith("FAIL")))
        self.assertTrue(out[-4].startswith("SUMMARY "), out[-4])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")
        print("\n    " + "\n    ".join(line for line in out if not line.startswith("PASS")))
