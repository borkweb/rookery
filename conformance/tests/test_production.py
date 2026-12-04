"""The production-start checks (item 3, R-TEST-2): pass against a server whose /test/ paths answer as unknown paths, and
fail against one whose fence leaks."""
import re
import unittest

from live_double import LiveDouble
from support import SPEC
from waystone_conformance.http import Client
from waystone_conformance.production import fence_checks, meta_checks

CONTROL = "test-control-token-0000000000001"
PROBE = "probe-token-000000000001"


class Fence(unittest.TestCase):
    def test_a_closed_fence_passes_every_path_and_token(self):
        d = LiveDouble(test_mode=False)
        try:
            c = Client(d.url)
            checks = fence_checks(CONTROL, PROBE)
            self.assertEqual(len(checks), 18)
            for name, fn in checks:
                self.assertEqual(fn(c), [], name)
            self.assertEqual(meta_checks(SPEC)(c, False), [])
        finally:
            d.close()

    def test_a_leaking_fence_fails(self):
        d = LiveDouble(test_mode=False, broken_fence=True)
        try:
            c = Client(d.url)
            failed = {name: fn(c) for name, fn in fence_checks(CONTROL, PROBE)}
        finally:
            d.close()
        failed = {k: v for k, v in failed.items() if v}
        self.assertEqual(list(failed), ["R-TEST-2 production start: POST /test/reset with the probe token answers as "
                                        "POST /no/such/path"])
        print("\n    " + "\n    ".join(next(iter(failed.values()))))

    def test_meta_must_say_test_mode_truthfully(self):
        d = LiveDouble(test_mode=False, meta_test_mode=True)
        try:
            problems = meta_checks(SPEC)(Client(d.url), False)
        finally:
            d.close()
        self.assertEqual(problems, ["testMode is True, expected False"])

    def test_a_401_with_two_challenges_passes_when_one_is_bearer(self):
        d = LiveDouble(test_mode=False, two_challenges=True)
        try:
            c = Client(d.url)
            failed = {name: p for name, fn in fence_checks(CONTROL, PROBE) if (p := fn(c))}
        finally:
            d.close()
        self.assertEqual(failed, {})

    def leaks(self, **double):
        d = LiveDouble(test_mode=False, **double)
        try:
            c = Client(d.url)
            return {name: p for name, fn in fence_checks(CONTROL, PROBE) if (p := fn(c))}
        finally:
            d.close()

    def test_a_test_path_with_another_contract_header_fails(self):
        failed = self.leaks(fence_supported=f"min=0.1.0, current={SPEC.version}")
        self.assertEqual(len(failed), 18)
        for problems in failed.values():
            self.assertEqual(len(problems), 1, problems)
            self.assertRegex(problems[0], rf"^Waystone-Contract-Supported 'min=0.1.0, current={re.escape(SPEC.version)}' for /test/")
        print("\n    " + next(iter(failed.values()))[0])

    def test_a_test_path_401_without_a_challenge_fails(self):
        failed = self.leaks(fence_no_www=True)
        self.assertEqual(len(failed), 12, "the 401s: six paths, no token and the control token")
        for problems in failed.values():
            self.assertEqual(len(problems), 1, problems)
            self.assertIn("a 401 without a Bearer WWW-Authenticate (None)", problems[0])
        print("\n    " + next(iter(failed.values()))[0])
