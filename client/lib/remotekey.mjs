// remotekey.mjs — R-ROUTE-C1: a git remote URL to its remote key, or null for no key. The URL is the one that git's
// insteadOf rules already rewrote (R-ROUTE-C2, routing.mjs). The key never holds a user name, password, token, query or
// scheme. This is a port of the reference normalizer in tools/check-spec.py (remote_key), which spec/vectors/remote-keys.json
// checks.

// The remote-key grammar of R-ROUTE-C1 step 7 (remote-key-vectors.schema.json $defs/remoteKey).
export const REMOTE_KEY_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9._~-]+)(:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?(\/[^/\u0000- \u007f-\u009f]+)+$/;

const DEFAULT_PORTS = { http: 80, https: 443, ssh: 22, 'git+ssh': 22, 'ssh+git': 22, git: 9418 };
const TRIM = new Set([' ', '\t', '\n', '\r', '\f']);

// Trim U+0009, U+000A, U+000C, U+000D and U+0020 only; a vertical tab stays and makes the URL keyless.
function trim(s) {
  let a = 0;
  let b = s.length;
  while (a < b && TRIM.has(s[a])) a++;
  while (b > a && TRIM.has(s[b - 1])) b--;
  return s.slice(a, b);
}

const lowerAscii = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const stripSlashes = (s) => s.replace(/^\/+/, '').replace(/\/+$/, '');

export function remoteKey(raw) {
  if (typeof raw !== 'string') return null;
  const url = trim(raw);
  if (!url || /[\u0000- \u007f-\u009f]/.test(url) || /^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return null;
  let host;
  let path;
  let port = '';
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s.exec(url);
  if (m) {
    const scheme = m[1].toLowerCase();
    if (!Object.hasOwn(DEFAULT_PORTS, scheme)) return null;
    const rest = m[2];
    const cut = rest.search(/[/?#]/);
    let auth = cut < 0 ? rest : rest.slice(0, cut);
    path = cut < 0 ? '' : rest.slice(cut);
    path = path.split(/[?#]/, 1)[0];
    auth = auth.slice(auth.lastIndexOf('@') + 1);
    const hm = auth.startsWith('[') ? /^(\[[^\]]*\])(?::(.*))?$/s.exec(auth) : /^([^:]*)(?::(.*))?$/s.exec(auth);
    if (!hm) return null;
    host = hm[1];
    const p = hm[2];
    if (p) {
      if (!/^[0-9]{1,5}$/.test(p)) return null;
      const n = Number(p);
      if (n < 1 || n > 65535) return null;
      if (n !== DEFAULT_PORTS[scheme]) port = `:${n}`;
    }
  } else {
    const sm = /^(?:[^@/:[\]]*@)?(\[[^\]/]*\]|[^:/@[\]]+):(.*)$/s.exec(url);
    if (!sm || sm[1].length === 1) return null;
    host = sm[1];
    path = sm[2];
  }
  host = lowerAscii(host);
  if (!/^\[[0-9a-f:.]+\]$/.test(host) && !/^[a-z0-9._~-]+$/.test(host)) return null;
  path = stripSlashes(path.replace(/\/+/g, '/'));
  if (path.endsWith('.git')) path = path.slice(0, -4);
  path = stripSlashes(path);
  if (!path) return null;
  return `${host}${port}/${path}`;
}
