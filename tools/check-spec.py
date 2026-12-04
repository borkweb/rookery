"""Check the server contract in spec/: JSON parses, schemas compile and their $refs resolve, fixtures validate against the
schemas they name, the OpenAPI documents validate, every error code the client emits is in rules/errors.md, every cited rule
ID and DEFAULT marker is defined, fixtures are replayable, a set of invalid documents is still refused, every rule has a
Test line, every server error code is in the precedence list, no spec file cites a path outside the repo, CHANGES.md has a
section for the version in VERSION, every OpenAPI operation names its profiles and the local profile's table matches them, and
the vectors in spec/vectors validate and pass their own checks (the remote keys against a reference
normalizer, the Markdown cases against a CommonMark renderer, the local access cases against a reference decision).

Usage: uv run --with jsonschema --with openapi-spec-validator --with pyyaml --with markdown-it-py python tools/check-spec.py [spec-dir]
The spec directory defaults to spec/ beside the repo root. Exit 0 when every check passes, 1 otherwise.
"""
import glob
import json
import os
import re
import subprocess
import sys

from jsonschema import Draft202012Validator, FormatChecker, ValidationError, validators
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SPEC = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(ROOT, "spec")
CLIENT = os.path.join(ROOT, "client")
if not os.path.isdir(SPEC):
    sys.exit(f"no spec directory at {SPEC}")
fails = []


def bad(msg):
    fails.append(msg)
    print("FAIL", msg)


# 1. every .json parses
jsons = sorted(glob.glob(f"{SPEC}/**/*.json", recursive=True))
docs = {}
for p in jsons:
    try:
        with open(p) as f:
            docs[p] = json.load(f)
    except Exception as e:  # noqa: BLE001
        bad(f"parse {p}: {e}")
print(f"[parse] {len(docs)}/{len(jsons)} JSON files parse")

# 2. every schema compiles; every $ref resolves
schemas = {p: d for p, d in docs.items() if "/schemas/" in p}
registry = Registry()
for p, d in schemas.items():
    if "$id" not in d:
        bad(f"no $id: {p}")
        continue
    registry = registry.with_resource(d["$id"], Resource.from_contents(d, default_specification=DRAFT202012))
ok = 0
for p, d in schemas.items():
    try:
        Draft202012Validator.check_schema(d)
        ok += 1
    except Exception as e:  # noqa: BLE001
        bad(f"check_schema {p}: {e}")
print(f"[schemas] {ok}/{len(schemas)} schemas pass Draft202012Validator.check_schema")


def walk_refs(node, out):
    if isinstance(node, dict):
        for k, v in node.items():
            if k == "$ref" and isinstance(v, str):
                out.append(v)
            else:
                walk_refs(v, out)
    elif isinstance(node, list):
        for v in node:
            walk_refs(v, out)


nref = 0
for p, d in schemas.items():
    refs = []
    walk_refs(d, refs)
    resolver = registry.resolver(base_uri=d["$id"])
    for r in refs:
        nref += 1
        try:
            resolver.lookup(r)
        except Exception as e:  # noqa: BLE001
            bad(f"unresolved $ref {r} in {p}: {e}")
print(f"[schemas] {nref} $refs resolve")

by_id = {d["$id"]: d for d in schemas.values() if "$id" in d}
BASE = "https://waystone.invalid/contract/schemas/"


def end_only(pattern):
    """README "Patterns": a contract pattern's trailing `$` matches only at the very end, never before a final newline,
    which Python's `$` also allows. A trailing `$` that is not escaped becomes `\\Z`."""
    if pattern.endswith("$"):
        slashes = len(pattern[:-1]) - len(pattern[:-1].rstrip("\\"))
        if slashes % 2 == 0:
            return pattern[:-1] + "\\Z"
    return pattern


def pattern_end_only(validator, patrn, instance, schema):
    if validator.is_type(instance, "string") and not re.search(end_only(patrn), instance):
        yield ValidationError(f"{instance!r} does not match {patrn!r}")


ContractValidator = validators.extend(Draft202012Validator, {"pattern": pattern_end_only})


def validator_for(name):
    uri = name if name.startswith("http") else BASE + name
    resolved = registry.resolver().lookup(uri)
    return ContractValidator(resolved.contents, registry=registry, format_checker=FormatChecker(), _resolver=resolved.resolver)


# 3. fixtures validate
fx = sorted(glob.glob(f"{SPEC}/fixtures/*.json"))
fixture_v = validator_for("fixture.schema.json") if fx else None
nbody = 0
for p in fx:
    d = docs.get(p)
    if d is None:
        continue
    errs = list(fixture_v.iter_errors(d))
    for e in errs:
        bad(f"fixture format {os.path.basename(p)}: {e.message} at {list(e.path)}")
    for i, s in enumerate(d.get("steps", [])):
        for side, key in (("request", "requestSchema"), ("response", "responseSchema")):
            if key in s:
                body = s[side].get("body")
                if body is None:
                    bad(f"{os.path.basename(p)} step {i}: {key} named but no {side} body")
                    continue
                for e in validator_for(s[key]).iter_errors(body):
                    bad(f"{os.path.basename(p)} step {i} {side} vs {s[key]}: {e.message} at {list(e.path)}")
                nbody += 1
            elif side == "response" and "body" in s[side]:
                bad(f"{os.path.basename(p)} step {i}: response body without responseSchema")
            elif side == "request" and s[side].get("body") is not None:
                bad(f"{os.path.basename(p)} step {i}: request body without requestSchema")
        for ptr, sid in s.get("embeddedSchemas", {}).items():
            node = s["response"].get("body")
            for seg in ptr.strip("/").split("/"):
                node = node[int(seg)] if isinstance(node, list) else node[seg]
            for e in validator_for(sid).iter_errors(json.loads(node)):
                bad(f"{os.path.basename(p)} step {i} embedded {ptr} vs {sid}: {e.message} at {list(e.path)}")
            nbody += 1
print(f"[fixtures] {len(fx)} fixtures, {nbody} bodies (including embedded JSON) validated against their named schemas")

# 4. OpenAPI documents
for y in ("sync.yaml", "mcp.yaml"):
    path = f"{SPEC}/openapi/{y}"
    if not os.path.exists(path):
        print(f"[openapi] {y} missing")
        continue
    r = subprocess.run([sys.executable, "-m", "openapi_spec_validator", path], capture_output=True, text=True)
    print(f"[openapi] {r.stdout.strip()} {r.stderr.strip()[-400:]}")
    if r.returncode != 0:
        bad(f"openapi {y}")

# 5. local error codes appear in errors.md
src = ""
for p in glob.glob(f"{CLIENT}/lib/*.mjs") + [f"{CLIENT}/waystone.mjs", f"{CLIENT}/mcp.mjs"]:
    src += open(p).read()
codes = set(re.findall(r"(?:fail|WaystoneError|usage)\(\s*'([a-z_]+)'", src))
codes |= set(re.findall(r"add\('([a-z_]+)'", src))  # watcher config problems
codes.add("usage")
errors_md = f"{SPEC}/rules/errors.md"
if os.path.exists(errors_md):
    em = open(errors_md).read()
    missing = sorted(c for c in codes if f"`{c}`" not in em)
    print(f"[errors] {len(codes)} local codes: {', '.join(sorted(codes))}")
    print(f"[errors] missing from errors.md: {missing or 'none'}")
    if missing:
        bad(f"codes missing: {missing}")

# 6. rule IDs cited exist
beh = f"{SPEC}/rules/behavior.md"
RID = re.compile(r"\bR-[A-Z]+-C?\d+\b")
if os.path.exists(beh):
    btxt = open(beh).read()
    defined = set(re.findall(r"^\*\*(R-[A-Z]+-C?\d+)\*\*", btxt, re.M))
    cited = {}
    for p in glob.glob(f"{SPEC}/**/*", recursive=True):
        if os.path.isfile(p) and not p.endswith("VERSION"):
            for m in RID.findall(open(p).read()):
                cited.setdefault(m, set()).add(os.path.relpath(p, SPEC))
    undefined = sorted(set(cited) - defined)
    print(f"[rules] {len(defined)} rule IDs defined; {len(cited)} distinct IDs cited; undefined: {undefined or 'none'}")
    for u in undefined:
        bad(f"rule {u} cited in {sorted(cited[u])} but not defined")
    dup = [r for r in defined if len(re.findall(rf"^\*\*{re.escape(r)}\*\*", btxt, re.M)) > 1]
    if dup:
        bad(f"duplicate rule definitions {dup}")

# 7. DEFAULT markers vs DEFAULTS.md
dfile = f"{SPEC}/DEFAULTS.md"
if os.path.exists(dfile):
    dtxt = open(dfile).read()
    entries = set(re.findall(r"^### (D-\d+)\b", dtxt, re.M))
    markers = {}
    for p in glob.glob(f"{SPEC}/**/*", recursive=True):
        if os.path.isfile(p) and not p.endswith("DEFAULTS.md"):
            for m in re.findall(r"DEFAULT (D-\d+)", open(p).read()):
                markers.setdefault(m, set()).add(os.path.relpath(p, SPEC))
    no_entry = sorted(set(markers) - entries, key=lambda s: int(s[2:]))
    uncited = sorted(entries - set(markers), key=lambda s: int(s[2:]))
    print(f"[defaults] {len(entries)} entries; {len(markers)} distinct markers; markers without entry: {no_entry or 'none'}; entries never cited: {uncited or 'none'}")
    if no_entry or uncited:
        bad("defaults mismatch")

# 8. replayability lint: every server-generated value outside a variable pointer must be captured (this step or earlier)
#    or appear in a request of this step or an earlier one.
GEN = re.compile(r"msg_[0-9a-z]{8,64}|lnk_[0-9a-z]{8,64}|\bc[0-9]{10}\b|\b[0-9a-f]{32}\b")


def get_ptr(node, ptr):
    for seg in [x for x in ptr.split("/")[1:]]:
        seg = seg.replace("~1", "/").replace("~0", "~")
        node = node[int(seg)] if isinstance(node, list) else node[seg]
    return node


def strings_outside(node, path, variable, out):
    def is_var(pth):
        for v in variable:
            vs = v.split("/")[1:]
            if len(vs) <= len(pth) and all(a == "*" or a == b for a, b in zip(vs, pth)):
                return True
        return False
    if is_var(path):
        return
    if isinstance(node, dict):
        for k, x in node.items():
            strings_outside(x, path + [k], variable, out)
    elif isinstance(node, list):
        for i, x in enumerate(node):
            strings_outside(x, path + [str(i)], variable, out)
    elif isinstance(node, str):
        out.append(("/" + "/".join(path), node))


RX_ESC = set("\\^$.|?*+()[]{}/-nt")


def regex_in_subset(rx):
    """The fixture regex subset (README, 'Golden fixtures'), read as Python re reads it."""
    i, prev_quant = 0, False
    while i < len(rx):
        c = rx[i]
        if c == "\\":
            if i + 1 >= len(rx) or rx[i + 1] not in RX_ESC:
                return f"escape {rx[i:i + 2]!r}"
            i, prev_quant = i + 2, False
            continue
        if c == "(":
            if not rx.startswith("(?:", i):
                return "a group other than (?:...)"
            i, prev_quant = i + 3, False
            continue
        if c in "*+?{" and prev_quant:
            return "a lazy quantifier" if c == "?" else "a quantifier after a quantifier"
        if c == "{" and not rx[i + 1:i + 2].isdigit():
            return "a { not followed by a digit"
        if c == "[":
            j = i + 1
            while j < len(rx) and rx[j] != "]":
                if rx[j] == "\\":
                    if j + 1 >= len(rx) or rx[j + 1] not in RX_ESC:
                        return f"escape {rx[j:j + 2]!r} in a class"
                    j += 1
                elif rx[j] == "[":
                    return "a nested class"
                j += 1
            i, prev_quant = j + 1, False
            continue
        prev_quant = c in "*+?}"
        i += 1
    return None


nlint = 0
nmatch = 0
for p in fx:
    d = docs.get(p)
    known = set()
    recorded = {}  # capture name -> recorded value, for derive
    steps = d.get("steps", [])
    for i, st in enumerate(steps):
        name_i = f"{os.path.basename(p)} step {i}"
        # the comparison matchers: regexes compile, sameAs names an earlier step, equalAcross needs parallel
        for ptr, rx in list(st.get("match", {}).items()) + list(st.get("matchHeaders", {}).items()):
            nmatch += 1
            try:
                re.compile(rx)
            except re.error as e:
                bad(f"{name_i}: match {ptr} is not a valid regular expression: {e}")
            why = regex_in_subset(rx)
            if why:
                bad(f"{name_i}: match {ptr} uses {why}, outside the fixture regex subset")
        for h in st.get("matchHeaders", {}):
            if h in st["response"].get("headers", {}):
                bad(f"{name_i}: header {h} is both matched and listed literally")
        same = st.get("sameAs")
        if same is not None and not 0 <= same["step"] < i:
            bad(f"{name_i}: sameAs names step {same['step']}, which is not an earlier step")
        if st.get("equalAcross") and not st.get("parallel"):
            bad(f"{name_i}: equalAcross without parallel")

        known.update(GEN.findall(json.dumps(st["request"])))
        body = copy_body = json.loads(json.dumps(st["response"].get("body")))
        for ptr in st.get("embeddedJson", []):
            parent_ptr, last = ptr.rsplit("/", 1)
            parent = get_ptr(copy_body, parent_ptr) if parent_ptr else copy_body
            key = int(last) if isinstance(parent, list) else last
            parent[key] = json.loads(parent[key])
        for name, ptr in st.get("capture", {}).items():
            try:
                recorded[name] = str(get_ptr(copy_body, ptr))
                known.add(recorded[name])
            except Exception:  # noqa: BLE001
                bad(f"{os.path.basename(p)} step {i}: capture {name} {ptr} not in the recorded body")
        for name, h in st.get("captureHeaders", {}).items():
            val = st["response"].get("headers", {}).get(h)
            if val is None:
                bad(f"{os.path.basename(p)} step {i}: captureHeaders {h} not in recorded headers")
            else:
                recorded[name] = val
                known.add(val)
        for dname, spec in st.get("derive", {}).items():
            if spec["from"] not in recorded:
                bad(f"{name_i}: derive {dname} from {spec['from']}, which neither this step nor an earlier one captured")
            else:
                part = recorded[spec["from"]][spec["start"]:spec["end"]]
                recorded[dname] = part
                known.add(part)
        for ptr in st.get("match", {}):
            try:
                if not isinstance(get_ptr(copy_body, ptr), str):
                    bad(f"{name_i}: match {ptr} names a value that is not a string")
            except Exception:  # noqa: BLE001
                bad(f"{name_i}: match {ptr} not in the recorded body")
        # values that are not compared literally: variable and matched pointers, and every body of a parallel step
        loose = list(st.get("variable", [])) + list(st.get("match", {}))
        if st.get("parallel"):
            loose = [""]
        out = []
        strings_outside(copy_body, [], loose, out)
        for ptr, sval in out:
            for tok in GEN.findall(sval):
                nlint += 1
                if tok not in known and not any(tok in k for k in known):
                    bad(f"{os.path.basename(p)} step {i} ({st['name']}): {tok} at {ptr} is neither variable, captured nor sent in a request")
# the subset check itself: patterns it must refuse, and the shapes the fixtures use, which it must accept
RX_OUT = ["a*?", "a*+", "x{1,2}+", "a{,3}", "a{2}{3}", "(a)", "\\d", "\\b", "(?=a)", "[a[b]]"]
RX_IN = ["^claim_not_held: ", "^[Bb][Ee][Aa][Rr][Ee][Rr](?: |$)", "^[0-9a-f]{8}$", "a{2,}", "x\\{"]
for rx in RX_OUT:
    if not regex_in_subset(rx):
        bad(f"regex subset check accepts {rx!r}")
for rx in RX_IN:
    if regex_in_subset(rx):
        bad(f"regex subset check refuses {rx!r}: {regex_in_subset(rx)}")
print(f"[replay-lint] {nlint} server-generated values outside variable pointers checked; {nmatch} matchers compile; "
      f"the subset check refuses {len(RX_OUT)} and accepts {len(RX_IN)} sample patterns")

# 9. negative cases: documents the schemas must refuse (and one they must accept), so a loosened schema fails here.
post_fx = docs.get(f"{SPEC}/fixtures/post.json")
if post_fx is None:
    bad("negative cases need fixtures/post.json")
else:
    m = post_fx["steps"][1]["response"]["body"]["message"]
    fresh_claim = docs[f"{SPEC}/fixtures/claim-and-lose.json"]["steps"][2]["response"]["body"]
    negative = [
        ("a message with a 15th key", "message.schema.json", {**m, "extra": 1}, True),
        ("a message without noSync", "message.schema.json", {k: x for k, x in m.items() if k != "noSync"}, True),
        ("a message by an invalid actor", "message.schema.json", {**m, "by": "Alice"}, True),
        ("a claim view with its token", "claim.schema.json", {"by": "a", "epoch": 1, "until": "2030-01-01T00:00:00.000Z", "token": "0" * 32}, True),
        ("upgrade_required without its range", "error.schema.json", {"reason": "upgrade_required", "message": "x", "hint": None, "next": []}, True),
        ("task.claimed with an empty payload", "event.schema.json", {"cursor": "c1", "type": "task.claimed", "createdAt": "2030-01-01T00:00:00Z", "board": "a", "actor": "a", "payload": {}}, True),
        ("an unknown event type (accepted)", "event.schema.json", {"cursor": "c1", "type": "future.thing", "createdAt": "2030-01-01T00:00:00Z", "board": "a", "actor": "a", "payload": {"x": 1}}, False),
        ("a link stub with a message", "link.schema.json#/$defs/stub", {"ref": "s:b:msg_aaaaaaaa", "board": "b", "id": "msg_aaaaaaaa", "status": "ready", "stub": True, "message": {}}, True),
        ("contract version 01.0.0", "contract-version.schema.json", "01.0.0", True),
        ("a proof item with an origin field", "proof-item.schema.json", {"kind": "note", "summary": "s", "origin": "x"}, True),
        ("a fresh claim result with token null", "claim.schema.json#/$defs/result", {**fresh_claim, "token": None}, True),
        ("a replayed claim result with token null (accepted)", "claim.schema.json#/$defs/result", {**fresh_claim, "token": None, "replayed": True}, False),
        ("a batch task.join without target", "outbox.schema.json#/$defs/op", {"op": "task.join", "board": "alpha", "idempotencyKey": "k", "body": {}}, True),
        ("a batch task.finish without outcome", "outbox.schema.json#/$defs/op",
         {"op": "task.finish", "board": "alpha", "idempotencyKey": "k", "target": "msg_aaaaaaaa", "body": {}}, True),
        ("a batch task.break with an epoch (accepted)", "outbox.schema.json#/$defs/op",
         {"op": "task.break", "board": "alpha", "idempotencyKey": "k", "target": "msg_aaaaaaaa", "body": {"reason": "r", "epoch": 2}}, False),
        ("a task.result payload with completed and a reason", "event.schema.json#/$defs/payloads/task_result",
         {"by": "bob", "epoch": 1, "outcome": "completed", "result": "msg_aaaaaaaa", "reason": "x"}, True),
        ("a task.result payload with epoch 0", "event.schema.json#/$defs/payloads/task_result", {"by": "bob", "epoch": 0}, True),
        ("a single task create with shared fields out of range (accepted, ignored)", "requests.schema.json#/$defs/taskCreate",
         {"channel": "c", "text": "t", "max": 500, "completion": "some", "blind": "yes"}, False),
        ("a shared task create with the same fields", "requests.schema.json#/$defs/taskCreate",
         {"channel": "c", "text": "t", "participation": "shared", "max": 500, "completion": "some", "blind": "yes"}, True),
        ("a shared task create with completion all and a final newline", "requests.schema.json#/$defs/taskCreate",
         {"channel": "c", "text": "t", "participation": "shared", "completion": "all\n"}, True),
    ]
    for name, sid, inst, refused in negative:
        n = len(list(validator_for(sid).iter_errors(inst)))
        if refused and n == 0:
            bad(f"negative case accepted: {name} ({sid})")
        if not refused and n:
            bad(f"case refused: {name} ({sid}): {n} errors")
    print(f"[negative] {len(negative)} cases")

# 9b. CHANGES.md has a section for the version in VERSION (R-VER-10's release review reads it).
vfile, cfile = f"{SPEC}/VERSION", f"{SPEC}/CHANGES.md"
if os.path.exists(vfile):
    version = open(vfile).read().strip()
    has = os.path.exists(cfile) and re.search(rf"^## {re.escape(version)}$", open(cfile).read(), re.M)
    print(f"[changes] CHANGES.md has a section for {version}: {'yes' if has else 'no'}")
    if not has:
        bad(f"CHANGES.md has no section for {version}")

# 10. every rule has a Test line: the block from one **R-...** to the next must hold a line that starts with "Test:".
if os.path.exists(beh):
    blocks = re.split(r"^(?=\*\*R-[A-Z]+-C?\d+\*\*)", btxt, flags=re.M)[1:]
    no_test = [re.match(r"\*\*(R-[A-Z]+-C?\d+)\*\*", b).group(1) for b in blocks if not re.search(r"^Test: \S", b, re.M)]
    print(f"[tests] {len(blocks)} rules; without a Test line: {no_test or 'none'}")
    for r in no_test:
        bad(f"rule {r} has no Test line")

# 11. every server error code in the registry appears in the precedence section.
if os.path.exists(errors_md):
    prec = em.split("## Precedence", 1)[1].split("## Server codes", 1)[0]
    server = em.split("## Server codes", 1)[1].split("## Client-only codes", 1)[0]
    server_codes = [m for m in re.findall(r"^\| `([a-z_]+)` \|", server, re.M)]
    unplaced = [c for c in server_codes if f"`{c}`" not in prec]
    print(f"[precedence] {len(server_codes)} server codes; not in the precedence list: {unplaced or 'none'}")
    for c in unplaced:
        bad(f"error code {c} is not in the precedence list")

# 12. no spec file cites a path outside the repo: links and ../ paths must resolve inside it, and no home or temp path.
# The home prefix is split so that the standalone-words test does not match this line.
OUTSIDE = re.compile(r"/Us" r"ers/|/home/|/private/|/tmp/|file://|~/(?!\.waystone\b)")
UP = re.compile(r"(?<![.\w])(?:\.\./)+[\w.{}/-]*")
REPO = os.path.dirname(SPEC)
nout = 0
for p in sorted(glob.glob(f"{SPEC}/**/*", recursive=True)):
    if not os.path.isfile(p):
        continue
    text = open(p).read()
    if os.sep + "vectors" + os.sep in p and p.endswith(".json"):
        # A vector's url and markdown values are input data (a file: URL, a local path), never a citation; the rest is checked.
        def strip_inputs(node):
            if isinstance(node, dict):
                return {k: strip_inputs(v) for k, v in node.items() if k not in ("url", "markdown")}
            if isinstance(node, list):
                return [strip_inputs(v) for v in node]
            return node
        text = json.dumps(strip_inputs(json.loads(text)), indent=1)
    rel = os.path.relpath(p, REPO)
    for m in OUTSIDE.finditer(text):
        bad(f"{rel}: cites a path outside the repo: {text[m.start():m.start() + 60].splitlines()[0]}")
    targets = [t for t in re.findall(r"\]\(([^)\s]+)\)", text) if not re.match(r"[a-z]+:|#", t)] + UP.findall(text)
    for t in targets:
        nout += 1
        dest = os.path.normpath(os.path.join(os.path.dirname(p), t.split("#")[0]))
        if os.path.commonpath([dest, REPO]) != REPO:
            bad(f"{rel}: {t} resolves outside the repo")
        elif "](" + t + ")" in text and not os.path.exists(dest):
            bad(f"{rel}: link {t} does not resolve")
print(f"[paths] {nout} relative paths checked; no home, temp or outside-repo path allowed")

# 13. profiles: every OpenAPI operation lists x-waystone-profiles, a subset of {server, local} that includes server, and the
#     operations marked local are exactly the table in profiles/local.md (R-UI-C7).
import yaml  # noqa: E402

PROFILES = {"server", "local"}
local_ops, nops = set(), 0
for y in ("sync.yaml", "mcp.yaml"):
    path = f"{SPEC}/openapi/{y}"
    if not os.path.exists(path):
        continue
    with open(path) as f:
        api = yaml.safe_load(f)
    for route, item in api.get("paths", {}).items():
        for method, op in item.items():
            if method not in ("get", "put", "post", "delete", "patch", "head", "options"):
                continue
            nops += 1
            prof = op.get("x-waystone-profiles")
            name = op.get("operationId", f"{method} {route}")
            if not isinstance(prof, list) or not prof:
                bad(f"{y} {name}: no x-waystone-profiles")
                continue
            if not set(prof) <= PROFILES or len(set(prof)) != len(prof) or "server" not in prof:
                bad(f"{y} {name}: x-waystone-profiles {prof} must be distinct names from {sorted(PROFILES)} and include server")
            if "local" in prof:
                local_ops.add(name)
lp = f"{SPEC}/profiles/local.md"
ops_md = open(lp).read().split("\n## Operations\n", 1)[-1].split("\n## ", 1)[0] if os.path.exists(lp) else ""
table = set(re.findall(r"^\| `([A-Za-z]+)` \|", ops_md, re.M))
if not os.path.exists(lp):
    bad("profiles/local.md is missing")
for name in sorted(local_ops - table):
    bad(f"operation {name} is marked local but is not in profiles/local.md")
for name in sorted(table - local_ops):
    bad(f"profiles/local.md lists {name}, which no operation marks local")
print(f"[profiles] {nops} operations name their profiles; {len(local_ops)} are in the local profile; table matches: "
      f"{'yes' if local_ops == table else 'no'}")


# 14. vectors: each file in vectors/ validates against its own schema and passes its own check.
def check_markdown(d, name):
    links, images = set(d["allowedLinkSchemes"]), set(d["allowedImageSchemes"])
    if not images <= links:
        bad(f"{name}: an image scheme that links may not use")
    names = [c["name"] for c in d["cases"]]
    if len(names) != len(set(names)):
        bad(f"{name}: duplicate case names")
    for c in d["cases"]:
        for kind, items, allowed in (("link", c["links"], links), ("image", c["images"], images)):
            for it in items:
                href = it["href"]
                if href is None:
                    continue
                m = re.match(r"([A-Za-z][A-Za-z0-9+.-]*):", href)
                if not m or m.group(1).lower() not in allowed:
                    bad(f"{name} {c['name']}: {kind} href {href!r} does not use an allowed scheme")
        got = render_markdown(c["markdown"], links, images)
        want = (c["links"], c["images"])
        if got[:2] != want:
            bad(f"{name} {c['name']}: the reference renderer gives links {got[0]} and images {got[1]}")
        for t in c.get("textIncludes", []):
            if t not in got[2]:
                bad(f"{name} {c['name']}: the rendered text lacks {t!r}")
        for t in c.get("textExcludes", []):
            if t in got[2]:
                bad(f"{name} {c['name']}: the rendered text has {t!r}")
    return len(d["cases"])


def render_markdown(md, link_schemes, image_schemes):
    """R-UI-C8 on top of a CommonMark reference renderer: links, images and visible text."""
    from markdown_it import MarkdownIt

    parser = MarkdownIt("commonmark", {"html": False})
    parser.validateLink = lambda url: True  # the rule's own scheme check below decides

    def allowed(href, schemes):
        m = re.match(r"([A-Za-z][A-Za-z0-9+.-]*):", href)
        return bool(m) and m.group(1).lower() in schemes

    links, images, text = [], [], []
    for tok in parser.parse(md):
        if tok.type != "inline":
            continue
        cur = None
        for ch in tok.children:
            if ch.type == "link_open":
                cur = {"href": ch.attrGet("href"), "text": ""}
            elif ch.type == "link_close":
                links.append({"text": cur["text"], "href": cur["href"] if allowed(cur["href"], link_schemes) else None})
                cur = None
            elif ch.type == "image":
                src = ch.attrGet("src")
                images.append({"alt": ch.content, "href": None if cur is not None or not allowed(src, image_schemes) else src})
                text.append(ch.content)
                if cur is not None:
                    cur["text"] += ch.content
            elif ch.type in ("text", "code_inline", "html_inline"):
                text.append(ch.content)
                if cur is not None:
                    cur["text"] += ch.content
            elif ch.type in ("softbreak", "hardbreak"):
                text.append("\n")
    return links, images, "".join(text)


DEFAULT_PORTS = {"http": 80, "https": 443, "ssh": 22, "git+ssh": 22, "ssh+git": 22, "git": 9418}


def remote_key(url, instead_of=None):
    """The reference normalizer of R-ROUTE-C1, after the insteadOf rewrite of R-ROUTE-C2. None means no key."""
    url = url.strip(" \t\n\r\f")
    best = ("", "")
    for base, prefixes in (instead_of or {}).items():
        for pre in prefixes:
            if url.startswith(pre) and len(pre) > len(best[0]):
                best = (pre, base)
    if best[0]:
        url = best[1] + url[len(best[0]):]
    if not url or re.search(r"[\x00-\x20\x7f-\x9f]", url) or re.match(r"[A-Za-z][A-Za-z0-9+.-]*::", url):
        return None
    m = re.match(r"([A-Za-z][A-Za-z0-9+.-]*)://(.*)$", url, re.S)
    port = ""
    if m:
        scheme = m.group(1).lower()
        if scheme not in DEFAULT_PORTS:
            return None
        rest = m.group(2)
        cut = re.search(r"[/?#]", rest)
        auth, path = (rest[:cut.start()], rest[cut.start():]) if cut else (rest, "")
        path = re.split(r"[?#]", path, maxsplit=1)[0]
        auth = auth.rsplit("@", 1)[-1]
        hm = re.match(r"(\[[^\]]*\])(?::(.*))?$", auth) if auth.startswith("[") else re.match(r"([^:]*)(?::(.*))?$", auth)
        if not hm:
            return None
        host, p = hm.group(1), hm.group(2)
        if p:
            if not re.fullmatch(r"[0-9]{1,5}", p) or not 1 <= int(p) <= 65535:
                return None
            if int(p) != DEFAULT_PORTS[scheme]:
                port = f":{int(p)}"
    else:
        sm = re.match(r"(?:[^@/:\[\]]*@)?(\[[^\]/]*\]|[^:/@\[\]]+):(.*)$", url, re.S)
        if not sm or len(sm.group(1)) == 1:
            return None
        host, path = sm.group(1), sm.group(2)
    host = "".join(ch.lower() if "A" <= ch <= "Z" else ch for ch in host)
    if not (re.fullmatch(r"\[[0-9a-f:.]+\]", host) or re.fullmatch(r"[a-z0-9._~-]+", host)):
        return None
    path = re.sub(r"/+", "/", path).strip("/")
    if path.endswith(".git"):
        path = path[:-4]
    path = path.strip("/")
    if not path:
        return None
    return f"{host}{port}/{path}"


KEY_GRAMMAR = by_id[BASE + "remote-key-vectors.schema.json"]["$defs"]["remoteKey"]["pattern"].lstrip("^").rstrip("$")


def check_remote_keys(d, name):
    names = [c["name"] for c in d["cases"]]
    if len(names) != len(set(names)):
        bad(f"{name}: duplicate case names")
    for c in d["cases"]:
        got = remote_key(c["url"], c.get("insteadOf"))
        if got != c["key"]:
            bad(f"{name} {c['name']}: the reference normalizer gives {got!r}, the case says {c['key']!r}")
        if got is not None and not re.fullmatch(KEY_GRAMMAR, got):
            bad(f"{name} {c['name']}: the key {got!r} breaks the remote-key grammar")
    return len(d["cases"])


def local_access(c, port):
    """The reference decision of R-UI-C2 and R-UI-C3 for one request."""
    host = c["host"]
    if host is None or not re.fullmatch(rf"(127\.0\.0\.1|localhost|\[::1\]):{port}", host, re.I | re.A):
        return 403
    if c["kind"] == "ui-file":
        return "allowed"
    if c["token"] != "right":
        return 401
    if c["kind"] == "api-write" and (c["origin"] is None or c["origin"].lower() != f"http://{host}".lower()):
        return 403
    return "allowed"


def check_local_access(d, name):
    names = [c["name"] for c in d["cases"]]
    if len(names) != len(set(names)):
        bad(f"{name}: duplicate case names")
    for c in d["cases"]:
        got = local_access(c, d["port"])
        if got != c["expect"]:
            bad(f"{name} {c['name']}: the reference decision is {got!r}, the case says {c['expect']!r}")
    return len(d["cases"])


VECTORS = {"markdown.json": ("markdown-vectors.schema.json", check_markdown),
           "local-access.json": ("local-access-vectors.schema.json", check_local_access),
           "remote-keys.json": ("remote-key-vectors.schema.json", check_remote_keys)}
nvec = 0
for p in sorted(glob.glob(f"{SPEC}/vectors/*")):
    name = os.path.basename(p)
    if name not in VECTORS:
        bad(f"vectors/{name} has no schema and check in check-spec.py")
        continue
    sid, fn = VECTORS[name]
    d = docs.get(p)
    if d is None:
        continue
    errs = list(validator_for(sid).iter_errors(d))
    for e in errs:
        bad(f"vectors/{name} vs {sid}: {e.message} at {list(e.path)}")
    if not errs:
        n = fn(d, f"vectors/{name}")
        nvec += n
        print(f"[vectors] vectors/{name}: {n} cases validate against {sid} and pass their check")
for name in sorted(set(VECTORS) - {os.path.basename(p) for p in glob.glob(f"{SPEC}/vectors/*")}):
    bad(f"vectors/{name} is missing")

print("RESULT", "FAIL" if fails else "PASS", len(fails))
sys.exit(1 if fails else 0)
