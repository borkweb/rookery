"""The coverage check: conformance/coverage.json has an entry for every `Test:` line of spec/rules/behavior.md.

An entry names a rule and the Test line in it (`test`, counted from 1 in the rule's block; 1 when absent). A Test line
that mixes kinds has one entry for each part, each with its own `part`. The categories:

- `http`: an HTTP test. `status` is `pending` until a test whose name contains the rule ID exists, then `tested`. When a
  rule's line is split into parts, a part may stay `pending` while another part of the rule is `tested`.
- `covered-by:<targets>`: another test covers it. Targets are rule IDs, each with an `http` entry, or `fixture:<id>`,
  separated by commas.
- `not-http`: only for a line that says "Not a server test" or "Not black-box testable", or a rule of
  spec/README.md "How a server claims conformance", item 4. `reason` says why.
- `review`: a part that the release review checks.
- `client`: a client test: a `-C` rule, or a line that says "Client test" or "Client rule".

`capability` names the capability that a part needs (`shared-tasks` or `board-snapshot`), so that
`--without-capability` skips it.
"""
import json
import os
import re

RULE = re.compile(r"^\*\*(R-[A-Z]+-C?\d+)\*\*", re.M)
README_ITEM_4 = {"R-TEST-7", "R-TEST-10", "R-VER-14", "R-IDEM-9", "R-CLAIM-4"}
CATEGORIES = ("http", "covered-by", "not-http", "review", "client")
CAPABILITIES = {"shared-tasks", "board-snapshot"}
# A Test line outside R-SHARE that names a shared-task fixture or rule has a shared part: one of its http entries must
# carry the capability, so that --without-capability skips that part and the counts show it.
SHARED_MENTION = re.compile(r"\bR-SHARE-\d+|`shared-[a-z-]+`")
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COVERAGE = os.path.join(HERE, "coverage.json")


def test_lines(behavior_text):
    """[(rule, n, text)] for every Test line, in order. n counts the Test lines of the rule's block from 1."""
    out = []
    blocks = re.split(r"^(?=\*\*R-[A-Z]+-C?\d+\*\*)", behavior_text, flags=re.M)
    # Test lines before the first rule (none today) belong to no rule and are reported as such.
    for line in re.findall(r"^Test:.*$", blocks[0], re.M):
        out.append((None, 1, line))
    for b in blocks[1:]:
        rule = RULE.match(b).group(1)
        for n, line in enumerate(re.findall(r"^Test:.*$", b, re.M), 1):
            out.append((rule, n, line))
    return out


def rule_pattern(rule):
    return re.compile(rf"(?<![\w-]){re.escape(rule)}(?!\d)")


def check(behavior_path, coverage_path=COVERAGE, test_names=(), fixture_ids=()):
    """Returns (problems, counts). counts has the number of Test lines, entries by category, and http pending/tested."""
    with open(behavior_path) as f:
        lines = test_lines(f.read())
    with open(coverage_path) as f:
        doc = json.load(f)
    entries = doc.get("entries", [])
    problems = []
    by_line = {}
    for e in entries:
        by_line.setdefault((e.get("rule"), e.get("test", 1)), []).append(e)
    texts = {(r, n): t for r, n, t in lines}
    http_rules = {e.get("rule") for e in entries if e.get("category") == "http"}

    for r, n, _ in lines:
        if r is None:
            problems.append("a Test line before the first rule has no rule")
        elif (r, n) not in by_line:
            problems.append(f"{r}: Test line {n} has no entry in coverage.json")
    for (r, n), es in by_line.items():
        if (r, n) not in texts:
            problems.append(f"{r}: coverage.json has an entry for Test line {n}, which behavior.md does not have")
            continue
        parts = [e.get("part") for e in es]
        if len(es) > 1 and (None in parts or len(set(parts)) != len(parts)):
            problems.append(f"{r}: a Test line with {len(es)} entries needs a distinct part in each")
        http = [e for e in es if e.get("category") == "http"]
        if (not r.startswith("R-SHARE-") and http and SHARED_MENTION.search(texts[(r, n)])
                and not any(e.get("capability") == "shared-tasks" for e in http)):
            problems.append(f"{r}: Test line {n} names shared tasks ({SHARED_MENTION.search(texts[(r, n)]).group(0)}), "
                            f"but no http entry has capability shared-tasks; split off that part")
    known_keys = {"rule", "test", "part", "category", "status", "reason", "capability", "area"}
    for e in entries:
        r, n = e.get("rule"), e.get("test", 1)
        text = texts.get((r, n), "")
        where = f"{r}" + (f" ({e['part']})" if e.get("part") else "")
        extra = set(e) - known_keys
        if extra:
            problems.append(f"{where}: unknown keys {sorted(extra)}")
        cat = e.get("category", "")
        kind = cat.split(":", 1)[0]
        if kind not in CATEGORIES:
            problems.append(f"{where}: unknown category {cat!r}")
            continue
        if e.get("capability") is not None and e["capability"] not in CAPABILITIES:
            problems.append(f"{where}: unknown capability {e['capability']!r}")
        if kind == "http":
            status = e.get("status")
            tested = [t for t in test_names if rule_pattern(r).search(t)]
            if status not in ("pending", "tested"):
                problems.append(f"{where}: an http entry needs status pending or tested, not {status!r}")
            elif status == "tested" and not tested:
                problems.append(f"{where}: marked tested, but no test name contains {r}")
            elif status == "pending" and tested and not any(
                    o.get("rule") == r and o.get("category") == "http" and o.get("status") == "tested" for o in entries):
                # A rule whose parts are split may keep a part pending while another part is tested.
                problems.append(f"{where}: marked pending, but {len(tested)} tests name {r}; mark it tested")
        elif kind == "covered-by":
            targets = [t.strip() for t in cat.split(":", 1)[1].split(",")] if ":" in cat else []
            if not targets or not all(targets):
                problems.append(f"{where}: covered-by needs at least one target")
            for t in targets:
                if t.startswith("fixture:"):
                    if t[len("fixture:"):] not in fixture_ids:
                        problems.append(f"{where}: covered by {t}, which does not exist")
                elif t not in http_rules:
                    problems.append(f"{where}: covered by {t}, which has no http entry")
            if not re.match(r"Test: Covered by\b", text):
                problems.append(f"{where}: covered-by, but the Test line does not start with 'Covered by'")
        elif kind == "not-http":
            if not e.get("reason"):
                problems.append(f"{where}: a not-http entry needs a reason")
            if not re.search(r"Not a server test|Not black-box testable", text) and r not in README_ITEM_4:
                problems.append(f"{where}: not-http only for a line that says so or a rule of README item 4")
        elif kind == "review":
            if "review" not in text:
                problems.append(f"{where}: review, but the Test line names no review")
        elif kind == "client":
            if not re.search(r"-C\d+$", r or "") and not re.search(r"Client (test|rule)", text):
                problems.append(f"{where}: client only for a -C rule or a line that says Client test or Client rule")
    counts = {"lines": len(lines), "entries": len(entries)}
    for kind in CATEGORIES:
        counts[kind] = sum(1 for e in entries if e.get("category", "").split(":", 1)[0] == kind)
    counts["pending"] = sum(1 for e in entries if e.get("category") == "http" and e.get("status") == "pending")
    counts["tested"] = sum(1 for e in entries if e.get("category") == "http" and e.get("status") == "tested")
    counts["shared"] = sum(1 for e in entries if e.get("capability") == "shared-tasks")
    return problems, counts


def entries(coverage_path=COVERAGE):
    with open(coverage_path) as f:
        return json.load(f).get("entries", [])


def describe(counts):
    return (f"coverage: {counts['lines']} Test lines, {counts['entries']} entries: http {counts['http']} "
            f"({counts['tested']} tested, {counts['pending']} pending), covered-by {counts['covered-by']}, "
            f"not-http {counts['not-http']}, review {counts['review']}, client {counts['client']}; "
            f"{counts['shared']} need shared-tasks")
