"""Every named test of the suite outside the fixtures. A test's name contains the rule IDs it checks, and the coverage
check reads these names: an `http` entry that is not `pending` needs a test here whose name contains its rule ID.

- `startup`: the start-up checks. A failure refuses the run before any test (R-TEST-1, R-TEST-10).
- `server`: the server checks: the meta claims, the production-start fence (R-TEST-2) and the
  concurrency probes (R-TEST-9).
- `rule`: the rule tests from the `Test:` lines, in `waystone_conformance/rules/`. Each has a capability when it needs one.
"""


class SuiteTest:
    def __init__(self, name, kind, start, fn, capability=None, area=None, race=False, last=False):
        self.name = name
        self.kind = kind  # startup, server or rule
        self.start = start  # test or production: which server start it talks to
        self.fn = fn  # fn(context) -> list of problems
        self.capability = capability
        self.area = area  # a rule test's area, as coverage.json names it
        self.race = race  # a race test: both probes of R-TEST-9 run before it
        self.last = last  # a run-wide test: it runs after every other test and reads what the run checked


STARTUP_NAMES = [
    "R-TEST-10 the control token has at least 32 characters",
    "R-TEST-1 GET /meta on the test start reports testMode: true",
    "R-TEST-1 GET /meta on the production start reports testMode: false",
]
PROBE_NAMES = [
    "R-TEST-9 write probe: 16 holds of 2000 ms at once, each held its 2000 ms, all held at one time, the last answer "
    "within 3 s",
    "R-TEST-9 long-poll probe: 15 long-polls and a post, each poll woken within 1 s",
]


def names(control_token="x" * 32, probe_token="y" * 24):
    """The names of every startup and server test, without running any. Used by the coverage check."""
    from .production import fence_checks
    from .rules import RULE_TESTS

    out = list(STARTUP_NAMES)
    out += ["item 1: GET /meta on the test start claims the contract version, a server name and testMode",
            "item 1: GET /meta on the production start claims the contract version, a server name and testMode"]
    out += [n for n, _ in fence_checks(control_token, probe_token)]
    out += PROBE_NAMES
    out += [t.name for t in RULE_TESTS]
    return out
