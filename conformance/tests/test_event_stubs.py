"""Stub events against event.schema.json. R-LINK-6: on a board the person cannot read, an event carries `stub`, no
`message`, and the payload {}. Every event type must take that shape, and only that shape, while an event with a
message still needs its type's payload keys."""
import json
import os
import unittest

from support import SPEC

EVENT = "https://waystone.invalid/contract/schemas/event.schema.json"
ID = "msg_0mx5ab0050ffffffffff"
STUB = {"ref": f"test:alpha:{ID}", "board": "alpha", "id": ID, "status": "claimed", "stub": True}
MESSAGE = {"id": ID, "channel": "ci", "text": "run once", "re": None, "replyTo": None, "by": "alice",
           "labels": {"board.task": "claimed"}, "reactions": {}, "attachments": [], "blocks": [], "from": None,
           "noSync": True, "revision": 1, "createdAt": "2030-01-01T00:00:00.000Z"}


def event_types():
    """Each event type with its payload definition, as event.schema.json's conditionals name them."""
    with open(os.path.join(SPEC.dir, "schemas", "event.schema.json")) as f:
        schema = json.load(f)
    out = {}
    for branch in schema["allOf"]:
        const = branch["if"].get("properties", {}).get("type", {}).get("const")
        if const:
            ref = branch["then"]["properties"]["payload"]["$ref"].rsplit("/", 1)[1]
            out[const] = schema["$defs"]["payloads"][ref]
    return out


def event(kind, **fields):
    return {"cursor": "c0000000005", "type": kind, "createdAt": "2030-01-01T00:00:00.000Z", "board": "alpha",
            "actor": "alice", "payload": {}, **fields}


class StubEvents(unittest.TestCase):
    def test_every_type_names_a_payload(self):
        self.assertGreater(len(event_types()), 20)

    def test_a_stub_of_every_type_with_an_empty_payload_passes(self):
        bad = {k: SPEC.errors(EVENT, event(k, stub=STUB)) for k in event_types()}
        self.assertEqual({k: v for k, v in bad.items() if v}, {})

    def test_a_stub_with_a_payload_or_a_message_fails(self):
        for kind in event_types():
            with self.subTest(kind):
                self.assertNotEqual(SPEC.errors(EVENT, event(kind, stub=STUB, payload={"x": 1})), [])
                self.assertNotEqual(SPEC.errors(EVENT, event(kind, stub=STUB, message=MESSAGE)), [])

    def test_an_event_with_a_message_still_needs_its_payload_keys(self):
        for kind, payload in event_types().items():
            if payload.get("required"):
                with self.subTest(kind):
                    self.assertNotEqual(SPEC.errors(EVENT, event(kind, message=MESSAGE)), [])
