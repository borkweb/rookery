// test_ui_origin.mjs — the proof of R-UI-C10: the built web UI calls only its own origin. It reads every file of the
// committed bundle in client/ui/ with plain node, so it needs no ui/node_modules, and it checks the CSP that waystone ui
// sends with the page, which enforces the same rule in the browser.
//
// The check looks at request sinks, not at every URL in the files. A sink is a place where the page asks the browser to
// load something: fetch(), new Request(), XMLHttpRequest's open(), EventSource, WebSocket, Worker, sendBeacon,
// importScripts, a dynamic or static import, a <script src> or <link href> written as HTML or as a JSX element
// (`jsx("link", {href: ...})`), a .src or .href assignment, setAttribute("src" | "href", ...), and a CSS url() or @import.
// It also looks at the ways the page could leave for another origin: a <form action> (as HTML or JSX) and an .action
// assignment, a <meta http-equiv="refresh">, location = ..., location.assign() and location.replace(). The CSP has
// form-action 'self', since form-action does not fall back to default-src; navigation is outside what a CSP governs.
// A sink fails the test when its URL argument is a string or template literal that starts with a scheme (https:, wss: and
// so on, except data: and blob:, which load nothing from a server) or with // (protocol-relative).
//
// The rule that exempts library data: a string that is not the URL argument of a sink is data, not a request. So the
// Markdown library's scheme tables ("http:", "//") and its http:// link normalizer, the SVG and MathML namespace URIs,
// React's error-page link and the URL that the sign-in screen shows as text all pass by construction, with no allowlist.
//
// What it cannot see: a URL that reaches a sink through a variable. The web app sends every request through ui/src/api.ts
// with paths relative to the page, and the CSP (connect-src 'self') blocks the rest in the browser.
//
// What it flags although it is not a request: a sink inside a comment. Skipping comments safely would need a lexer that
// tells strings and regex literals apart in minified code; markdown.js holds "/*" inside its data strings, so a simpler
// skip would hide every sink after them. The bundle's minifier keeps no such comment today.
import assert from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startUi } from './lib/ui.mjs';
import { env, newRook, uiRequest } from './testkit.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const UI = join(HERE, 'ui');
// Every file of the bundle is either text that the check reads or a font, which cannot make a request. A file of any
// other kind fails the test until the check learns to read it.
const TEXT = new Set(['.html', '.js', '.css', '.svg']);
const FONTS = new Set(['.woff2']);

// A URL that leaves the page's origin: a scheme other than data:, blob:, mailto:, tel:, about: and javascript:, which load
// nothing from another origin, or // (a browser reads /\ as // too). A
// JavaScript string may write / as \/ or \u002f.
function offOrigin(raw) {
  const url = raw.trim().replace(/\\u002f/gi, '/').replace(/\\\//g, '/');
  if (/^(?:data|blob|mailto|tel|about|javascript):/i.test(url)) return false;
  return /^[a-z][a-z0-9+.-]*:/i.test(url) || /^[/\\]{2}/.test(url);
}

// The start of a JavaScript string or template literal at text[i] (a quote): its characters up to the closing quote, or, in
// a template, up to the first ${. Enough to tell where a URL starts. null when text[i] is not a quote (an expression).
function literalAt(text, i) {
  const q = text[i];
  if (q !== '"' && q !== "'" && q !== '`') return null;
  let out = '';
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') { out += c + (text[j + 1] ?? ''); j++; continue; }
    if (c === q || (q === '`' && c === '$' && text[j + 1] === '{')) return out;
    out += c;
  }
  return out;
}

const Q = '["\'`]';
// [name, regex]: each regex ends where the URL argument starts.
const JS_SINKS = [
  ['fetch()', /\bfetch\s*\(\s*/g],
  ['new Request()', /\bnew\s+Request\s*\(\s*/g],
  ['new EventSource()', /\bEventSource\s*\(\s*/g],
  ['new WebSocket()', /\bWebSocket\s*\(\s*/g],
  ['new Worker()', /\b(?:Shared)?Worker\s*\(\s*/g],
  ['sendBeacon()', /\bsendBeacon\s*\(\s*/g],
  ['importScripts()', /\bimportScripts\s*\(\s*/g],
  ['import()', /\bimport\s*\(\s*/g],
  ['a static import', /\bimport\s*(?=["'`])/g],
  // from only at the end of an import or export clause (import {a as b} from, export * from), not as a word in a string.
  ['a static import', /\b(?:import|export)\b[\w$\s{},*]*?\bfrom\s*(?=["'`])/g],
  ['XMLHttpRequest open()', /\.open\s*\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[A-Za-z_$][\w$]*)\s*,\s*/g],
  ['a JSX <script>, <link> or <form>', new RegExp(`\\(\\s*${Q}(?:script|link|form)${Q}\\s*,\\s*\\{[^{}]*?\\b(?:src|href|action)\\s*:\\s*`, 'g')],
  ['a .src, .href or .action assignment', /\.(?:src|href|action)\s*=(?![=>])\s*/g],
  ['a location assignment', /(?<![\w$])location\s*=(?![=>])\s*/g],
  ['location.assign() or replace()', /(?<![\w$])location\s*\.\s*(?:assign|replace)\s*\(\s*/g],
  ['setAttribute()', new RegExp(`\\bsetAttribute\\s*\\(\\s*${Q}(?:src|href)${Q}\\s*,\\s*`, 'g')],
];
// A <script src>, <link href> or <form action>, in HTML or inside a script's string; the value may be quoted, and in a
// script escaped. A <meta http-equiv="refresh"> names its URL inside content.
const META_REFRESH = /<meta\b[^>]*?http-equiv\s*=\s*\\?["']?refresh\b[^>]*>/gi;
const TAG_SINK = /<(script|link|form)\b[^>]*?\s(src|href|action)\s*=\s*\\?["']?\s*([^"'\s>\\]*(?:\\\/[^"'\s>\\]*)*)/gi;
const CSS_SINKS = [
  ['CSS url()', /\burl\(\s*\\?["']?\s*([^"')\s\\]*)/gi],
  ['CSS @import', /@import\s+(?:url\(\s*)?["']?\s*([^"')\s;]*)/gi],
];

// Every request sink in one file's text: [{ sink, url, at }], url null when the argument is not a literal.
function sinks(text, ext) {
  const out = [];
  if (ext === '.js') {
    for (const [sink, re] of JS_SINKS) {
      for (const m of text.matchAll(re)) out.push({ sink, url: literalAt(text, m.index + m[0].length), at: m.index });
    }
  }
  for (const m of text.matchAll(TAG_SINK)) out.push({ sink: `<${m[1].toLowerCase()} ${m[2].toLowerCase()}>`, url: m[3], at: m.index });
  for (const m of text.matchAll(META_REFRESH)) {
    const url = /\bcontent\s*=\s*\\?["']?\s*[0-9.]*\s*[;,]?\s*url\s*=\s*['"]?([^"'\s>\\;]*)/i.exec(m[0]);
    out.push({ sink: '<meta refresh>', url: url ? url[1] : null, at: m.index });
  }
  if (ext !== '.js') {
    for (const [sink, re] of CSS_SINKS) for (const m of text.matchAll(re)) out.push({ sink, url: m[1], at: m.index });
  }
  return out;
}

const offOriginSinks = (text, ext) => sinks(text, ext).filter((s) => s.url !== null && offOrigin(s.url));

function bundle() {
  const all = readdirSync(UI, { recursive: true }).map((f) => join(UI, f)).filter((f) => statSync(f).isFile());
  return all.map((f) => {
    const name = relative(UI, f);
    const ext = extname(f).toLowerCase();
    return { name, ext, bytes: readFileSync(f), text: TEXT.has(ext) ? readFileSync(f, 'utf8') : null };
  });
}

let b;
let ui;
before(async () => {
  b = newRook();
  ui = await startUi({ env: env(b) });
});
after(async () => { await ui?.close(); });

test('the built web UI names no other origin in a request: fetch, XMLHttpRequest, EventSource, WebSocket, import, <script>, <link> or CSS url() (R-UI-C10)', () => {
  const files = bundle();
  const names = files.map((f) => f.name).sort();
  for (const want of ['index.html', 'theme.js', 'favicon.svg', join('assets', 'app.js'), join('assets', 'markdown.js'), join('assets', 'app.css')]) assert.ok(names.includes(want), `the bundle holds ${want}`);
  // Every file is read as text, or is a font: a WOFF2 file starts with wOF2.
  for (const f of files) {
    if (f.text !== null) continue;
    assert.ok(FONTS.has(f.ext), `${f.name}: the check does not know this kind of file`);
    assert.equal(f.bytes.subarray(0, 4).toString('latin1'), 'wOF2', `${f.name} is a WOFF2 font`);
  }
  const found = files.filter((f) => f.text !== null).flatMap((f) => offOriginSinks(f.text, f.ext).map((s) => `${f.name}: ${s.sink} ${JSON.stringify(s.url)} at ${s.at}`));
  assert.deepEqual(found, [], 'a request to another origin');
  // The check finds the real sinks, so it does not pass because it matched nothing.
  const of = (name) => sinks(files.find((f) => f.name === name).text, extname(name));
  assert.ok(of(join('assets', 'app.js')).some((s) => s.sink === 'fetch()'), 'app.js sends its requests with fetch()');
  assert.ok(of(join('assets', 'app.js')).some((s) => s.sink === 'a static import' && s.url === './markdown.js'), 'app.js imports markdown.js');
  const html = of('index.html').map((s) => `${s.sink} ${s.url}`);
  for (const want of ['<script src> /theme.js', '<script src> /assets/app.js', '<link href> /assets/app.css', '<link href> /favicon.svg']) assert.ok(html.includes(want), `index.html: ${want}`);
  assert.ok(of(join('assets', 'app.css')).some((s) => s.sink === 'CSS url()' && s.url.startsWith('/assets/')), 'app.css loads its fonts with url()');
});

test('waystone ui sends the page with a CSP that limits its requests to its own origin (R-UI-C10)', async () => {
  const page = await uiRequest(ui, { path: '/', token: null, contract: null });
  assert.equal(page.status, 200);
  const csp = page.headers['content-security-policy'];
  const directives = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
  assert.equal(directives['connect-src'], "'self'");
  assert.equal(directives['form-action'], "'self'", 'form-action does not fall back to default-src, so it is set');
  assert.equal(directives['default-src'], "'self'", 'scripts, styles and fonts fall back to the own origin');
  assert.equal(directives['img-src'], "'self'");
  assert.ok(!/https?:|\*/.test(csp), 'the CSP names no other origin and no wildcard');
});

test('the Markdown library\'s scheme tables and other URL strings are data, not requests, so the check passes them', () => {
  const md = readFileSync(join(UI, 'assets', 'markdown.js'), 'utf8');
  const app = readFileSync(join(UI, 'assets', 'app.js'), 'utf8');
  // The data is there: linkify's schemes and its http:// normalizer, and the namespace URIs that React writes on elements.
  assert.ok(/"https:":/.test(md) && md.includes('`http://${'), 'markdown.js holds linkify\'s scheme data');
  assert.ok(app.includes('http://www.w3.org/2000/svg'), 'app.js holds the SVG namespace');
  assert.deepEqual(offOriginSinks(md, '.js'), []);
  // A URL string outside a sink, a relative path, a variable and a comparison are not flagged.
  assert.deepEqual(offOriginSinks('const s = "https://example.com"; fetch("/meta"); fetch(e, {}); fetch(`/files/${id}`); a.href==="https://x"', '.js'), []);
  assert.deepEqual(offOriginSinks('location.href==="https://x"; x.location=y; location.assign("/boards"); f.action="/post"; location=`#/inbox`', '.js'), []);
  assert.deepEqual(offOriginSinks('<meta http-equiv="refresh" content="0;url=/index.html"><form action="/post"></form>', '.html'), []);
  // Schemes that load nothing from another origin: a mail or phone link, about:blank, a javascript: URL.
  assert.deepEqual(offOriginSinks('a.href="mailto:me@example.com";b.href="tel:+15550100";i.src="about:blank";c.href="javascript:void 0";d.href=`MAILTO:x@example.com`', '.js'), []);
  // "from" outside an import or export clause is a word in a string, not a module specifier.
  assert.deepEqual(offOriginSinks('const msg="imported from \'https://example.com\'";const n=`copied from "https://example.com"`', '.js'), []);
});

test('the check fails on fetch("https://example.com"), and on each other kind of request to another origin, added to a copy of the bundle', () => {
  const files = bundle();
  const text = (name) => files.find((f) => f.name === name).text;
  const app = text(join('assets', 'app.js'));
  const html = text('index.html');
  const css = text(join('assets', 'app.css'));
  const svg = text('favicon.svg');
  const cases = [
    ['.js', app, 'fetch("https://example.com")'],
    ['.js', app, "window.fetch('//example.com/api')"],
    ['.js', app, 'fetch(`https://example.com/${path}`)'],
    ['.js', app, 'fetch("https:\\/\\/example.com")'],
    ['.js', app, 'fetch(new Request("https://example.com"))'],
    ['.js', app, 'const x=new XMLHttpRequest();x.open("GET","https://example.com/x")'],
    ['.js', app, 'new EventSource("https://example.com/events")'],
    ['.js', app, 'new WebSocket("wss://example.com/socket")'],
    ['.js', app, 'new Worker("https://example.com/w.js")'],
    ['.js', app, 'import("https://example.com/module.js")'],
    ['.js', app, 'import "https://example.com/module.js";'],
    ['.js', app, 'import{a as b,c}from"https://example.com/module.js";'],
    ['.js', app, 'export * from "https://example.com/module.js";'],
    ['.js', app, "export{d}from'//example.com/module.js';"],
    ['.js', app, 'import e,{f}from`https://example.com/module.js`;'],
    ['.js', app, 'navigator.sendBeacon("https://example.com/beacon",d)'],
    ['.js', app, 'el.innerHTML=`<script src="https://example.com/x.js"></script>`'],
    ['.js', app, '(0,k.jsx)(`link`,{rel:`stylesheet`,href:`https://example.com/x.css`})'],
    ['.js', app, '(0,k.jsx)(`script`,{src:`//example.com/x.js`})'],
    ['.js', app, 's=document.createElement(`script`);s.src="https://example.com/x.js"'],
    ['.js', app, 'l.setAttribute("href","https://example.com/x.css")'],
    ['.html', html, '<script src="https://example.com/x.js"></script>'],
    ['.html', html, '<link rel="stylesheet" href="//example.com/x.css">'],
    ['.css', css, 'a{background:url(https://example.com/x.png)}'],
    ['.css', css, "b{background:url('//example.com/x.png')}"],
    ['.css', css, '@import "https://example.com/x.css";'],
    ['.svg', svg, '<style>@import url(https://example.com/x.css);</style>'],
    ['.html', html, '<form action="https://example.com/post" method="post"></form>'],
    ['.js', app, 'f.action="https://example.com/post"'],
    ['.js', app, '(0,k.jsx)(`form`,{method:`post`,action:`https://example.com/post`})'],
    ['.html', html, '<meta http-equiv="refresh" content="0;url=https://example.com/">'],
    ['.js', app, 'el.innerHTML=`<meta http-equiv="refresh" content="5; URL=//example.com">`'],
    ['.js', app, 'location="https://example.com"'],
    ['.js', app, 'window.location = "//example.com"'],
    ['.js', app, 'location.assign("https://example.com")'],
    ['.js', app, 'window.location.replace(`https://example.com/${p}`)'],
  ];
  for (const [ext, base, added] of cases) {
    assert.deepEqual(offOriginSinks(base, ext), [], 'the copy starts clean');
    assert.ok(offOriginSinks(`${base}\n${added}`, ext).length >= 1, `the check finds ${added}`);
  }
});
