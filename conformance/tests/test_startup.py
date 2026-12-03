"""C2 (S-20): the suite exits non-zero before any test when the control token is short, when the test start's meta says
testMode: false, or when the production start's meta says testMode: true."""
import copy
import json
import os
import tempfile
import unittest
from unittest import mock

from live_double import LiveDouble
from support import SPEC, cli, fixture


def ran_a_test(out):
    return [line for line in out if line.startswith(("PASS fixture", "FAIL", "SKIP", "PASS R-TEST-9", "PASS R-TEST-2"))]


class Refusals(unittest.TestCase):
    def test_a_control_token_shorter_than_32_characters(self):
        d = LiveDouble()
        try:
            code, out = cli(["--base-url", d.url, "--control-token", "x" * 31])
        finally:
            d.close()
        self.assertEqual(code, 2, out)
        self.assertEqual(out[0], "REFUSED R-TEST-10: the control token has 31 characters; it needs at least 32")
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")
        self.assertEqual(d.requests, 0, "refused before any request")
        self.assertEqual(ran_a_test(out), [])

    def test_a_test_start_whose_meta_says_test_mode_false(self):
        d = LiveDouble(test_mode=True, meta_test_mode=False)
        try:
            code, out = cli(["--base-url", d.url])
        finally:
            d.close()
        self.assertEqual(code, 2, out)
        self.assertTrue(any(line.startswith("REFUSED R-TEST-1: GET /meta on the test start") for line in out), out)
        self.assertEqual(d.requests, 1, "only GET /meta")
        self.assertEqual(ran_a_test(out), [])

    def test_a_production_start_whose_meta_says_test_mode_true(self):
        test, prod = LiveDouble(), LiveDouble(test_mode=False, meta_test_mode=True)
        try:
            code, out = cli(["--base-url", test.url, "--production-url", prod.url])
        finally:
            test.close()
            prod.close()
        self.assertEqual(code, 2, out)
        self.assertTrue(any(line.startswith("REFUSED R-TEST-1: GET /meta on the production start") for line in out), out)
        self.assertEqual((test.requests, prod.requests), (1, 1), "only the two GET /meta")
        self.assertEqual(ran_a_test(out), [])
        print("\n    " + "\n    ".join(out))

    def test_a_fixture_with_an_unknown_key(self):
        fx = copy.deepcopy(fixture("post"))
        fx["steps"][1]["ignoreThis"] = ["/message"]
        d = LiveDouble()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                path = os.path.join(tmp, "post.json")
                with open(path, "w") as f:
                    json.dump(fx, f)
                paths = [p for p in SPEC.fixture_paths() if not p.endswith("/post.json")] + [path]
                with mock.patch("rookery_conformance.spec.Spec.fixture_paths", lambda self: paths):
                    code, out = cli(["--base-url", d.url, "--fixtures-only"])
        finally:
            d.close()
        self.assertEqual(code, 2, out)
        self.assertEqual(out[0], "REFUSED the fixtures cannot be replayed as written:")
        self.assertIn("    post.json: unknown key 'ignoreThis' in step 1", out)
        self.assertEqual(d.requests, 0)
        self.assertEqual(ran_a_test(out), [])
