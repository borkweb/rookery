"""Messages rule tests: user schemas, blocks and patterns (R-SCHEMA)."""
import json
import os

from .kit import rule

AREA = "messages"
INT_N = {"type": "object", "required": ["n"], "properties": {"n": {"type": "integer"}}}


def block_post(r, ref, data, board="alpha", channel="s"):
    return r.call("POST", f"/boards/{board}/messages",
                  body={"channel": channel, "blocks": [{"schema": ref, "data": data}]})


def raw_block_post(r, ref, data_json, channel="s"):
    return r.call("POST", "/boards/alpha/messages",
                  raw=f'{{"channel":"{channel}","blocks":[{{"schema":"{ref}","data":{data_json}}}]}}')


@rule("R-SCHEMA-1 a definition uses only the keyword subset, else 400 invalid_schema; 1.0 and 1e2 are integers",
      area=AREA)
def schema_1(r):
    r.reset()
    r.expect(r.schema("bad@1", {"oneOf": []}, expect=None), 400, "invalid_schema", "bad@1 with oneOf")
    r.schema("int@1", INT_N)
    for literal, status in (("1.0", 201), ("1e2", 201), ("1.5", 422)):
        a = raw_block_post(r, "int@1", f'{{"n":{literal}}}')
        r.expect(a, status, "invalid_block" if status == 422 else None, f"a block int@1 with n: {literal}")


@rule("R-SCHEMA-2 the same definition again gives created: false; a different one gets 409 schema_immutable",
      area=AREA)
def schema_2(r):
    start = r.reset().at("cursor")
    first = r.schema("rec@1", INT_N)
    r.eq(first.at("created"), True, "the first create's created")
    again = r.schema("rec@1", INT_N, expect=200)
    r.eq(again.at("created"), False, "the second create's created")
    created = [e for e in r.all_events(after=start) if e.get("type") == "schema.created"]
    r.eq(len(created), 1, "schema.created events after two creates")
    other = dict(INT_N, required=[])
    r.expect(r.schema("rec@1", other, expect=None), 409, "schema_immutable", "rec@1 with a different required")


@rule("R-SCHEMA-3 a waystone-* block in a post gets 400 reserved_schema", area=AREA)
def schema_3(r):
    r.reset()
    a = block_post(r, "waystone-proof@1", {"kind": "note", "summary": "x"}, channel="s3")
    r.expect(a, 400, "reserved_schema", "a post with a waystone-proof@1 block")
    r.eq(r.threads(channel="s3").at("threads"), [], "the threads of channel s3")


def builtin(r, name):
    with open(os.path.join(r.spec.dir, "schemas", name), encoding="utf-8") as f:
        return json.load(f)


@rule("R-SCHEMA-4 GET /boards/{b}/schemas/waystone-proof@1 returns the local built-in definition", area=AREA)
def schema_4(r):
    r.reset()
    a = r.need(r.get("/boards/alpha/schemas/waystone-proof@1"), 200, what="GET /boards/alpha/schemas/waystone-proof@1")
    r.eq(a.at("definition"), builtin(r, "proof-item.schema.json"), "the definition against proof-item.schema.json")


@rule("R-SCHEMA-5 a block names an existing schema and validates, else 422 invalid_block or schema_not_found",
      area=AREA)
def schema_5(r):
    r.reset()
    r.schema("rec@1", INT_N)
    r.expect(block_post(r, "rec@1", {"n": "x"}), 422, "invalid_block", 'a block rec@1 {"n": "x"}')
    r.expect(block_post(r, "nope@1", {}), 422, "schema_not_found", "a block nope@1")


@rule("R-SCHEMA-6 a user schema belongs to one board", area=AREA)
def schema_6(r):
    r.reset()
    r.schema("rec@1", INT_N)
    r.expect(block_post(r, "rec@1", {"n": 1}, board="beta"), 422, "schema_not_found", "a block rec@1 on beta")


@rule("R-SCHEMA-7 a pattern is an I-Regexp with optional anchors over the whole pattern, on code points", area=AREA)
def schema_7(r):
    r.reset()
    for pattern in ("(", "(a)\\1", "(?=a)", "a*?", "\\d+"):
        r.expect(r.schema("bad@1", {"type": "string", "pattern": pattern}, expect=None), 400, "invalid_schema",
                 f"a schema with pattern {pattern!r}")
    cases = (("^[a-z]+$", (("abc", 201), ("A", 422), ("abc\n", 422))),
             ("[0-9]", (("x1y", 201),)),
             ("^a|b$", (("b", 201), ("xb", 422), ("ax", 422))),
             ("^.$", (("\U0001F600", 201),)))
    for n, (pattern, posts) in enumerate(cases, 1):
        ref = f"p{n}@1"
        if r.expect(r.schema(ref, {"type": "string", "pattern": pattern}, expect=None), 201,
                    what=f"a schema with pattern {pattern!r}"):
            for value, status in posts:
                r.expect(block_post(r, ref, value), status, "invalid_block" if status == 422 else None,
                         f"pattern {pattern!r}, value {value!r}")
