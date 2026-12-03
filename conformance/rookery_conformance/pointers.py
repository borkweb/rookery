"""JSON Pointers with the fixture extension: a `*` segment matches every array index or object key (README "Golden
fixtures", item 4)."""


def parse(pointer):
    if pointer == "":
        return []
    if not pointer.startswith("/"):
        raise ValueError(f"not a JSON Pointer: {pointer!r}")
    return [s.replace("~1", "/").replace("~0", "~") for s in pointer.split("/")[1:]]


def show(path):
    return "/" + "/".join(str(s).replace("~", "~0").replace("/", "~1") for s in path) if path else "(root)"


def _step(node, seg):
    if isinstance(node, list):
        if not seg.isdigit() or (len(seg) > 1 and seg.startswith("0")):
            raise KeyError(seg)
        i = int(seg)
        if i >= len(node):
            raise KeyError(seg)
        return i, node[i]
    if isinstance(node, dict):
        if seg not in node:
            raise KeyError(seg)
        return seg, node[seg]
    raise KeyError(seg)


def expand(doc, pointer):
    """Every (path, value) that the pointer names in doc. A `*` segment fans out. A segment that does not resolve gives
    no match, so a pointer without `*` gives one match or none."""
    out = []

    def walk(node, segs, path):
        if not segs:
            out.append((path, node))
            return
        seg, rest = segs[0], segs[1:]
        if seg == "*":
            if isinstance(node, list):
                for i, v in enumerate(node):
                    walk(v, rest, path + [i])
            elif isinstance(node, dict):
                for k, v in node.items():
                    walk(v, rest, path + [k])
            return
        try:
            key, v = _step(node, seg)
        except KeyError:
            return
        walk(v, rest, path + [key])

    walk(doc, parse(pointer), [])
    return out


def get(doc, path):
    for seg in path:
        doc = doc[seg]
    return doc


def put(doc, path, value):
    """Set the value at a concrete path (a list of keys and indexes). The root cannot be replaced in place."""
    parent = get(doc, path[:-1])
    parent[path[-1]] = value


def covers(pointer_segs, path):
    """True when the pointer (with `*`) names exactly this concrete path."""
    if len(pointer_segs) != len(path):
        return False
    return all(a == "*" or a == str(b) for a, b in zip(pointer_segs, path))
