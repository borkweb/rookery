// version.mjs — contract versions, the supported range and its rules (R-VER-1, R-VER-3, R-VER-8, R-VER-14).
import { ApiError } from './errors.mjs';

export const CURRENT = '0.4.0';
export const FLOOR = '0.2.0'; // 0.1.0 is withdrawn: no range may go below 0.2.0 (DEFAULT D-50)
export const VERSION_RE = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,5})$/;
export const TIMESTAMP_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/;

export function parseVersion(v) {
  const m = typeof v === 'string' ? VERSION_RE.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// Part by part, each part an integer, never as strings (R-VER-3).
export function compare(a, b) {
  const x = typeof a === 'string' ? parseVersion(a) : a;
  const y = typeof b === 'string' ? parseVersion(b) : b;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

export function parseTimestamp(s) {
  if (typeof s !== 'string' || !TIMESTAMP_RE.test(s)) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

// Checks a range against the shape rules of R-VER-14 and the contract's own limits. Returns the range with `current`
// filled in, or a string that says what is wrong. Strings are echoed exactly as given.
export function checkRange(input) {
  if (input === undefined || input === null) return { minimum: FLOOR, current: CURRENT };
  if (typeof input !== 'object' || Array.isArray(input)) return 'contract must be an object';
  const r = { minimum: input.minimum ?? FLOOR, current: CURRENT };
  for (const k of ['deprecatedBelow', 'deprecatedSince', 'nextMinimum', 'minimumRisesAt']) if (input[k] !== undefined) r[k] = input[k];
  for (const k of ['minimum', 'deprecatedBelow', 'nextMinimum']) if (k in r && !parseVersion(r[k])) return `${k} is not a contract version`;
  for (const k of ['deprecatedSince', 'minimumRisesAt']) if (k in r && parseTimestamp(r[k]) === null) return `${k} is not an RFC 3339 UTC time`;
  if (compare(r.minimum, FLOOR) < 0) return `minimum ${r.minimum} is below ${FLOOR}; 0.1.0 is withdrawn`;
  if (compare(r.minimum, CURRENT) > 0) return `minimum ${r.minimum} is above the server's version ${CURRENT}`;
  const dep = ['deprecatedBelow', 'deprecatedSince', 'nextMinimum', 'minimumRisesAt'];
  const given = dep.filter((k) => k in r);
  if (given.length && given.length !== dep.length) return 'deprecatedBelow, deprecatedSince, nextMinimum and minimumRisesAt come together';
  if (given.length) {
    if (compare(r.deprecatedBelow, r.minimum) <= 0) return 'deprecatedBelow must be above minimum';
    if (compare(r.nextMinimum, r.minimum) <= 0) return 'nextMinimum must be above minimum';
    if (compare(r.nextMinimum, r.deprecatedBelow) > 0) return 'nextMinimum must be at most deprecatedBelow';
    if (parseTimestamp(r.deprecatedSince) >= parseTimestamp(r.minimumRisesAt)) return 'deprecatedSince must be before minimumRisesAt';
    if (parseVersion(r.deprecatedBelow)[0] !== 0 || parseVersion(r.nextMinimum)[0] !== 0) return 'this server supports major 0 only';
  }
  return r;
}

export function supportedHeader(range) {
  return `min=${range.minimum}, current=${range.current}${range.deprecatedBelow ? `, deprecated-below=${range.deprecatedBelow}` : ''}`;
}

const rangeBody = (range) => {
  const out = { minimum: range.minimum, current: range.current };
  for (const k of ['deprecatedBelow', 'deprecatedSince', 'nextMinimum', 'minimumRisesAt']) if (range[k] !== undefined) out[k] = range[k];
  return out;
};
export { rangeBody };

// R-VER-3: refuse a missing, malformed, too old or newer-major version. Returns the parsed version when accepted.
export function checkClientVersion(header, range) {
  const sent = typeof header === 'string' ? header : null;
  const v = parseVersion(sent);
  const current = parseVersion(range.current);
  const refuse = (reason, message, hint, upgrade) => {
    const e = new ApiError(reason, message, hint, { upgrade, contract: rangeBody(range), clientVersion: v ? sent : null });
    if (reason === 'upgrade_required') e.headers.Upgrade = `waystone-contract/${range.current}`;
    throw e;
  };
  if (!v) {
    refuse('upgrade_required', sent === null ? 'the request has no Waystone-Contract header' : `the Waystone-Contract header ${JSON.stringify(sent.slice(0, 40))} is not a contract version`, 'update the waystone client', 'client');
  }
  if (v[0] > current[0]) refuse('server_upgrade_required', `the client speaks contract ${sent}; this server supports major ${current[0]} only`, "ask the server's operator to update it", 'server');
  if (compare(v, range.minimum) < 0) refuse('upgrade_required', `this server accepts contract ${range.minimum} and later ${current[0]}.x versions; the client sent ${sent}`, 'update the waystone client', 'client');
  return v;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n) => String(n).padStart(2, '0');
export function httpDate(ms) {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()]}, ${p2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} GMT`;
}

// R-VER-8: the deprecation headers for an accepted version inside [minimum, deprecatedBelow).
export function deprecationHeaders(version, range, metaUrl) {
  if (!version || !range.deprecatedBelow || compare(version, range.deprecatedBelow) >= 0) return {};
  const h = { Deprecation: `@${Math.floor(parseTimestamp(range.deprecatedSince) / 1000)}`, Link: `<${metaUrl}>; rel="deprecation"` };
  if (range.minimumRisesAt) h.Sunset = httpDate(parseTimestamp(range.minimumRisesAt));
  return h;
}
