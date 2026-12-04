"""Validate server answers against the contract schemas in spec/schemas, for the server-node tests.

Usage: uv run --with 'jsonschema>=4.23,<5' python -B -I server-node/ci/check_shapes.py <spec/schemas dir> < cases.json

Standard input is a JSON list of [schema file name, instance] pairs, for example ["event.schema.json", {...}]. Every
schema with an $id is in the registry, so cross-file $refs resolve. A pattern's trailing `$` matches only at the very
end, as in tools/check-spec.py. Prints one JSON list: for each pair, the messages of its first three errors (empty
when it validates). Exit 0 when the input was read, whatever the results.
"""
import glob
import json
import os
import re
import sys

from jsonschema import Draft202012Validator, FormatChecker, ValidationError, validators
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

BASE = "https://waystone.invalid/contract/schemas/"


def end_only(pattern):
    if pattern.endswith("$"):
        slashes = len(pattern[:-1]) - len(pattern[:-1].rstrip("\\"))
        if slashes % 2 == 0:
            return pattern[:-1] + "\\Z"
    return pattern


def pattern_end_only(validator, patrn, instance, schema):
    if validator.is_type(instance, "string") and not re.search(end_only(patrn), instance):
        yield ValidationError(f"{instance!r} does not match {patrn!r}")


Contract = validators.extend(Draft202012Validator, {"pattern": pattern_end_only})

registry = Registry()
for path in sorted(glob.glob(os.path.join(sys.argv[1], "*.json"))):
    with open(path) as f:
        doc = json.load(f)
    if "$id" in doc:
        registry = registry.with_resource(doc["$id"], Resource.from_contents(doc, default_specification=DRAFT202012))

out = []
for name, instance in json.load(sys.stdin):
    resolved = registry.resolver().lookup(BASE + name)
    v = Contract(resolved.contents, registry=registry, format_checker=FormatChecker(), _resolver=resolved.resolver)
    out.append([e.message[:200] for e in list(v.iter_errors(instance))[:3]])
print(json.dumps(out))
