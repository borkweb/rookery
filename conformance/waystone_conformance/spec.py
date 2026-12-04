"""The contract files that the suite reads: schemas, fixtures, the version and the rules.

Schema validation reads a contract `pattern` as spec/README.md "Patterns" says: a trailing `$` matches only at the very end
of the value, never before a final newline. tools/check-spec.py does the same with `end_only`; a self-test checks that both
give the same pattern.
"""
import glob
import json
import os
import re

from jsonschema import Draft202012Validator, FormatChecker, ValidationError, validators
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SPEC = os.path.join(ROOT, "spec")
BASE = "https://waystone.invalid/contract/schemas/"
RAW_BODY = BASE + "fixture.schema.json#/$defs/rawBody"


def contract_version(spec_dir=SPEC):
    """The contract version in spec/VERSION, which the suite sends as Waystone-Contract."""
    with open(os.path.join(spec_dir, "VERSION")) as f:
        return f.read().strip()


def end_only(pattern):
    """A trailing `$` that is not escaped becomes `\\Z`, so it matches only at the very end (README "Patterns")."""
    if pattern.endswith("$"):
        slashes = len(pattern[:-1]) - len(pattern[:-1].rstrip("\\"))
        if slashes % 2 == 0:
            return pattern[:-1] + "\\Z"
    return pattern


def _pattern_end_only(validator, patrn, instance, schema):
    if validator.is_type(instance, "string") and not re.search(end_only(patrn), instance):
        yield ValidationError(f"{instance!r} does not match {patrn!r}")


ContractValidator = validators.extend(Draft202012Validator, {"pattern": _pattern_end_only})


class Spec:
    """The schemas and fixtures of one spec folder."""

    def __init__(self, spec_dir=SPEC):
        self.dir = spec_dir
        registry = Registry()
        self.schemas = {}
        for p in sorted(glob.glob(os.path.join(spec_dir, "schemas", "**", "*.json"), recursive=True)):
            with open(p) as f:
                doc = json.load(f)
            self.schemas[doc["$id"]] = doc
            registry = registry.with_resource(doc["$id"], Resource.from_contents(doc, default_specification=DRAFT202012))
        self.registry = registry
        self._validators = {}
        self._for_schema = {}
        self._openapi = None
        self._codes = None
        with open(os.path.join(spec_dir, "VERSION")) as f:
            self.version = f.read().strip()

    def validator(self, name):
        """A validator for a schema `$id`, with an optional `#/$defs/...` fragment. A bare file name is read under BASE."""
        uri = name if name.startswith("http") else BASE + name
        if uri not in self._validators:
            resolved = self.registry.resolver().lookup(uri)
            self._validators[uri] = ContractValidator(resolved.contents, registry=self.registry,
                                                      format_checker=FormatChecker(), _resolver=resolved.resolver)
        return self._validators[uri]

    def errors(self, name, instance):
        """Each validation error as one line: the path in the instance, then the message."""
        out = []
        for e in self.validator(name).iter_errors(instance):
            where = "/" + "/".join(str(x) for x in e.absolute_path)
            out.append(f"{where}: {e.message}")
        return out

    def errors_for(self, schema, instance):
        """As errors(), for a schema given as an object whose references are absolute, such as an OpenAPI one."""
        key = json.dumps(schema, sort_keys=True)
        v = self._for_schema.get(key)
        if v is None:
            v = self._for_schema[key] = ContractValidator(schema, registry=self.registry, format_checker=FormatChecker())
        return [f"/{'/'.join(str(x) for x in e.absolute_path)}: {e.message}" for e in v.iter_errors(instance)]

    @property
    def openapi(self):
        """The two OpenAPI documents (openapi.OpenApi), read once."""
        if self._openapi is None:
            from .openapi import OpenApi

            self._openapi = OpenApi(self.dir)
        return self._openapi

    @property
    def error_codes(self):
        """{status: [reason codes]} from rules/errors.md."""
        if self._codes is None:
            from .openapi import error_codes

            self._codes = error_codes(self.dir)
        return self._codes

    def fixture_paths(self):
        return sorted(glob.glob(os.path.join(self.dir, "fixtures", "*.json")))

    def behavior_path(self):
        return os.path.join(self.dir, "rules", "behavior.md")

    def capabilities(self):
        """The capability names of `meta.schema.json#/$defs/capability`."""
        cap = self.schemas[BASE + "meta.schema.json"]["$defs"]["capability"]
        return list(cap["enum"])
