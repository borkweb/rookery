// ijson.mjs — read a JSON request body as I-JSON (RFC 7493), as R-MSG-14 says.
// Valid UTF-8, no lone surrogate (raw or escaped) in any key or string, and every number finite. A duplicate key keeps
// its last value at the position of its first occurrence, which JSON.parse already does. Every member is checked,
// including members the server does not know, so the answer never depends on which fields a handler reads.

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class IJsonError extends Error {}

export function parseIJson(bytes) {
  let text;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new IJsonError('the body is not valid UTF-8');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new IJsonError(e instanceof RangeError ? 'the body nests too deeply' : 'the body is not valid JSON');
  }
  const stack = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new IJsonError('a number in the body is too large for a double');
    } else if (typeof v === 'string') {
      if (!v.isWellFormed()) throw new IJsonError('a string in the body holds a lone surrogate');
    } else if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
    } else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (!k.isWellFormed()) throw new IJsonError('a key in the body holds a lone surrogate');
        stack.push(v[k]);
      }
    }
  }
  return value;
}
