"""The production-start checks (item 3, R-TEST-2): pass against a server whose /test/ paths answer as unknown paths, and
fail against one whose fence leaks."""
import unittest

from live_double import LiveDouble
from support import SPEC
from rookery_conformance.http import Client
from rookery_conformance.production import fence_checks, meta_checks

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
