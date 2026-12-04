"""The command line: `npm run conformance -- --base-url <url> [options]`.

Exit status: 0 when nothing failed, 1 when a test failed, 2 when the suite refused to run (a start-up check, a fixture it
cannot read, or a usage error).
"""
import argparse
import json
import os
import re
import sys

from . import coverage
from .checks import ResponseChecker
from .http import Client, HttpError, JsonError
from .production import fence_checks, meta_checks
from .probes import long_poll_probe, write_probe
from .registry import PROBE_NAMES, STARTUP_NAMES, names
from .replay import CONTROL_LITERAL, PROBE_LITERAL, SHARED, FixtureError, Replayer, is_race, is_shared, vet
from .rules import RULE_TESTS
from .spec import Spec

AREAS = ["core", "messages", "tasks", "cross-board", "mcp", "shared-tasks"]
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP_SHARED = "SKIP (capability shared-tasks off)"
NOT_A_CLAIM = "NOT A CONFORMANCE CLAIM"
RULE_ID = re.compile(r"^R-[A-Z]+-[0-9]+$")


class Refused(Exception):
    pass


def parser():
    p = argparse.ArgumentParser(prog="npm run conformance --",
                                description="Run the waystone conformance suite against a server over HTTP.")
    p.add_argument("--base-url", help="the server started in test mode with a clean store")
    p.add_argument("--production-url", help="the second start of the server, without test mode (item 3, R-TEST-2)")
    p.add_argument("--control-token", default=CONTROL_LITERAL,
                   help="the test control token of the test configuration (default: the fixtures' literal)")
    p.add_argument("--probe-token", default=PROBE_LITERAL,
                   help="the probe person's token on the production start (default: the fixtures' literal)")
    p.add_argument("--without-capability", action="append", default=[], choices=sorted(coverage.CAPABILITIES), metavar="NAME",
                   help="skip the tests of a capability the server does not list; the run is then not a claim")
    p.add_argument("--fixtures-only", action="store_true", help="replay the fixtures and skip the other tests")
    p.add_argument("--fixture", action="append", default=[], metavar="ID", help="replay only this fixture (repeatable)")
    p.add_argument("--area", action="append", default=[], choices=AREAS, metavar="AREA",
                   help="run only the rule tests of this coverage.json area (repeatable); the run is then not a claim")
    p.add_argument("--rule", action="append", default=[], metavar="ID",
                   help="run only the rule tests of this rule ID (repeatable); the run is then not a claim")
    p.add_argument("--rules-file", action="append", default=[], metavar="PATH",
                   help="run only the rule tests of the rule IDs in this file, one per line, # starts a comment "
                        "(repeatable); the run is then not a claim")
    p.add_argument("--timeout", type=float, default=30.0, help="seconds to wait for one answer (default 30)")
    p.add_argument("--check-coverage", action="store_true", help="check coverage.json against behavior.md and exit")
    p.add_argument("--behavior", help="the behavior.md for --check-coverage (default: spec/rules/behavior.md)")
    p.add_argument("--coverage", default=coverage.COVERAGE, help=argparse.SUPPRESS)
    p.add_argument("--self-test", action="store_true", help="run the suite's own tests (no server needed) and exit")
    p.add_argument("--seed", type=int, help="with --self-test: the replay double's seed")
    return p


class Out:
    def __init__(self, stream):
        self.stream = stream
        self.counts = {"PASS": 0, "FAIL": 0, "SKIP": 0}

    def line(self, status, label, detail=None):
        word = status.split(" ")[0]
        self.counts[word] += 1
        self.stream.write(f"{status} {label}" + (f": {detail}" if detail else "") + "\n")
        self.stream.flush()

    def issues(self, issues):
        for i in issues:
            self.stream.write(f"    {i}\n")

    def say(self, text):
        self.stream.write(text + "\n")
        self.stream.flush()


def run_check(out, name, fn):
    """Run one server check. A check that cannot finish, because the server's answer has a shape the check did not
    expect, fails with the reason; the run goes on to the summary."""
    try:
        problems = fn()
    except Exception as e:  # noqa: BLE001  one check's failure must not stop the run
        problems = [f"the check could not finish: {type(e).__name__}: {e}"]
    if not isinstance(problems, list):
        # A check returns its problems as a list; one that forgets to return them must not pass.
        problems = [f"the check returned {problems!r}, not a list of problems"]
    # A test may say what it checked: a run-wide test prints its counts on its PASS line too.
    out.line("FAIL" if problems else "PASS", name, None if problems else getattr(problems, "detail", None))
    out.issues(problems)


def probes(out, client, control_token, before=None):
    """Both probes of R-TEST-9, named for the fixture or rule test they run before, if any."""
    for name, fn in ((PROBE_NAMES[0], write_probe), (PROBE_NAMES[1], long_poll_probe)):
        run_check(out, name + (f", before {before}" if before else ""),
                  lambda fn=fn: fn(client, control_token))


def printable(text):
    """Text for one output line: control characters, backslashes and quotes escaped as in JSON."""
    return json.dumps(text, ensure_ascii=False)[1:-1]


def rule_id(test):
    """The rule ID a rule test is filed under: the first word of its name."""
    return test.name.split(" ", 1)[0]


def server_check_ids(args):
    """The rule IDs of the start-up checks, the fence checks and the probes, which every run without --fixtures-only
    runs: R-TEST-1, R-TEST-2, R-TEST-9 and R-TEST-10."""
    every = STARTUP_NAMES + [n for n, _ in fence_checks(args.control_token, args.probe_token)] + PROBE_NAMES
    return {n.split(" ", 1)[0] for n in every}


def chosen_rules(args):
    """The rule IDs of --rule and every --rules-file. Refuses an unreadable file, a file that names no rule ID, a line
    that is not one rule ID, and an ID that neither a rule test nor a server check has."""
    ids = list(args.rule)
    for path in args.rules_file:
        named = len(ids)
        try:
            with open(path, encoding="utf-8") as f:
                lines = f.read().splitlines()
        except OSError as e:
            raise Refused(f"cannot read --rules-file {printable(path)}: {e.strerror}") from None
        for n, line in enumerate(lines, 1):
            text = line.split("#", 1)[0].strip()
            if not text:
                continue
            if not RULE_ID.match(text):
                raise Refused(f"--rules-file {printable(path)}: line {n} is not one rule ID: {text!r}")
            ids.append(text)
        if len(ids) == named:
            raise Refused(f"--rules-file {printable(path)} names no rule ID")
    unknown = sorted(set(ids) - {rule_id(t) for t in RULE_TESTS} - server_check_ids(args))
    if unknown:
        raise Refused(f"no rule test for {unknown}")
    return set(ids)


def selected(tests, args, rules=frozenset()):
    """The rule tests that --area, --rule and --rules-file keep, in their order: with any of them, a test runs when one
    of them selects it."""
    if not (args.area or rules):
        return list(tests)
    return [t for t in tests if t.area in args.area or rule_id(t) in rules]


def check_coverage(args, spec, out):
    problems, counts = coverage.check(args.behavior or spec.behavior_path(), args.coverage, names(),
                                      [os.path.basename(p)[:-5] for p in spec.fixture_paths()])
    for p in problems:
        out.say(f"FAIL coverage: {p}")
    out.say(coverage.describe(counts))
    return problems, counts


def load_fixtures(spec, args):
    fixtures, problems = [], []
    for p in spec.fixture_paths():
        with open(p) as f:
            fx = json.load(f)
        problems += vet(spec, fx, os.path.basename(p))
        fixtures.append(fx)
    if args.fixture:
        unknown = set(args.fixture) - {fx["id"] for fx in fixtures}
        if unknown:
            problems.append(f"no fixture {sorted(unknown)}")
        fixtures = [fx for fx in fixtures if fx["id"] in args.fixture]
    return fixtures, problems


def startup(args, out, clients):
    """Refuse to run, before any test, on a short control token or a start whose meta says the wrong testMode."""
    if len(args.control_token) < 32:
        raise Refused(f"R-TEST-10: the control token has {len(args.control_token)} characters; it needs at least 32")
    out.line("PASS", STARTUP_NAMES[0])
    for start, want, name in (("test", True, STARTUP_NAMES[1]), ("production", False, STARTUP_NAMES[2])):
        client = clients.get(start)
        if client is None:
            continue
        try:
            r = client.send("GET", "/meta")
            meta = r.json()
        except (HttpError, JsonError) as e:
            raise Refused(f"GET /meta on the {start} start ({client.base_url}): {e}") from None
        mode = meta.get("testMode") if isinstance(meta, dict) else None
        if r.status != 200 or mode is not want:
            raise Refused(f"R-TEST-1: GET /meta on the {start} start ({client.base_url}) answered {r.status} with "
                          f"testMode {mode!r}; the suite runs only when it is {want}")
        out.line("PASS", name)


def run(args, out):
    spec = Spec()
    clients = {"test": Client(args.base_url, args.timeout),
               "production": Client(args.production_url, args.timeout) if args.production_url else None}
    without = set(args.without_capability)
    fixtures, problems = load_fixtures(spec, args)
    if problems:
        raise Refused("the fixtures cannot be replayed as written:\n    " + "\n    ".join(problems))
    rules = chosen_rules(args)
    cov_problems, counts = coverage.check(spec.behavior_path(), args.coverage, names(),
                                          [os.path.basename(p)[:-5] for p in spec.fixture_paths()])
    startup(args, out, clients)

    checker = ResponseChecker(spec)
    replayer = Replayer(spec, checker, clients, args.control_token, args.probe_token, without)
    for fx in fixtures:
        label = f"fixture {fx['id']}"
        if SHARED in without and is_shared(fx):
            out.line(SKIP_SHARED, label)
            continue
        if is_race(fx):
            # R-TEST-9: both probes run before each group of race tests, in every mode.
            probes(out, clients["test"], args.control_token, before=f"fixture {fx['id']}")
        try:
            status, issues, notes = replayer.run(fx)
        except FixtureError as e:
            # vet() refuses a malformed fixture before any test, so this comes from what the server answered.
            status, issues, notes = "FAIL", [f"cannot be replayed against this server: {e}"], []
        except Exception as e:  # noqa: BLE001  one fixture's failure must not stop the run
            status, issues, notes = "FAIL", [f"cannot be replayed against this server: {type(e).__name__}: {e}"], []
        for kind, what, detail in notes:
            out.line(SKIP_SHARED, f"{label} {what}", detail)
        out.line(status, label)
        out.issues(issues)

    if not args.fixtures_only:
        prod = clients["production"]
        check_meta = meta_checks(spec)
        for start, mode in (("test", True), ("production", False)):
            name = (f"item 1: GET /meta on the {start} start claims the contract version, a server name and testMode")
            client = clients[start]
            if client is None:
                out.line("FAIL", name, "needs --production-url")
                continue
            run_check(out, name, lambda client=client, mode=mode: check_meta(client, mode))
        for name, fn in fence_checks(args.control_token, args.probe_token):
            if prod is None:
                out.line("FAIL", name, "needs --production-url")
                continue
            run_check(out, name, lambda fn=fn: fn(prod))
        probes(out, clients["test"], args.control_token)
        # Run-wide tests come last: they read what the whole run checked.
        for t in sorted(selected(RULE_TESTS, args, rules), key=lambda t: t.last):
            if t.capability in without:
                out.line(f"SKIP (capability {t.capability} off)", t.name)
                continue
            if t.race:
                # R-TEST-9: both probes run before each group of race tests.
                probes(out, clients["test"], args.control_token, before=f"rule test {rule_id(t)}")
            ctx = {"spec": spec, "clients": clients, "args": args, "check": checker.check, "checker": checker}
            run_check(out, t.name, lambda t=t, ctx=ctx: t.fn(ctx))

    for p in cov_problems:
        out.line("FAIL", "coverage", p)
    c = out.counts
    out.say(f"SUMMARY {c['PASS']} passed, {c['FAIL']} failed, {c['SKIP']} skipped")
    out.say(coverage.describe(counts))
    reasons = []
    if without:
        reasons.append(f"capability {', '.join(sorted(without))} off")
    if args.fixtures_only:
        reasons.append("--fixtures-only")
    if args.fixture:
        reasons.append("--fixture selects a subset")
    if args.area:
        reasons.append("--area selects a subset of the rule tests")
    if args.rule:
        reasons.append("--rule selects a subset of the rule tests")
    for path in args.rules_file:
        reasons.append(f"--rules-file {printable(path)} selects a subset of the rule tests")
    if clients["production"] is None:
        reasons.append("no --production-url")
    if counts["pending"]:
        reasons.append(f"{counts['pending']} coverage entries are pending")
    if c["FAIL"]:
        reasons.append(f"{c['FAIL']} failed")
    if reasons:
        out.say("not a claim: " + "; ".join(reasons))
        out.say(NOT_A_CLAIM)
    else:
        out.say(f"CONFORMS to waystone contract {spec.version}")
    return 1 if c["FAIL"] else 0


def self_test(args):
    import unittest

    if args.seed is not None:
        os.environ["CONFORMANCE_SEED"] = str(args.seed)
    suite = unittest.defaultTestLoader.discover(os.path.join(HERE, "tests"))
    result = unittest.TextTestRunner(stream=sys.stdout, verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


def main(argv=None, stream=None):
    out = Out(stream or sys.stdout)
    args = parser().parse_args(argv)
    if args.self_test:
        return self_test(args)
    if args.check_coverage:
        problems, _ = check_coverage(args, Spec(), out)
        out.say("RESULT " + ("FAIL" if problems else "PASS"))
        return 1 if problems else 0
    if not args.base_url:
        out.say("usage: --base-url is required (see --help)")
        return 2
    if args.fixtures_only:
        filters = (("--area", args.area), ("--rule", args.rule), ("--rules-file", args.rules_file))
        given = [flag for flag, value in filters if value]
        if given:
            out.say(f"usage: --fixtures-only runs no rule test, so it cannot take {', '.join(given)}")
            return 2
    try:
        return run(args, out)
    except Refused as e:
        out.say(f"REFUSED {e}")
        out.say(NOT_A_CLAIM)
        return 2
