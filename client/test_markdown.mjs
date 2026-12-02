// test_markdown.mjs — the proof of R-UI-C8: every case of spec/vectors/markdown.json, run against the web UI's own Markdown
// module. That module is the committed file client/ui/assets/markdown.js, the exact file the page loads, with markdown-it
// inside it, so this test needs plain node and no ui/node_modules. `npm --prefix ui run build` writes it from
// ui/src/markdown.ts, and CI checks that the committed file matches its source.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderMarkdown } from './ui/assets/markdown.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const vectors = JSON.parse(readFileSync(join(ROOT, 'spec', 'vectors', 'markdown.json'), 'utf8'));

// What a reader sees of a tree: its text (an image counts as its alt text), and each link and image in document order.
const textOf = (nodes) => nodes.map((n) => (n.t === 'text' ? n.v : n.t === 'image' ? n.alt : textOf(n.c))).join('');
function linksAndImages(nodes, out = { links: [], images: [] }) {
  for (const n of nodes) {
    if (n.t === 'link') out.links.push({ text: textOf(n.c), href: n.href });
    if (n.t === 'image') out.images.push({ alt: n.alt, href: n.href });
    if (n.t === 'el' || n.t === 'link') linksAndImages(n.c, out);
  }
  return out;
}
// Every node kind and element name the component renders, and nothing else: no node carries HTML to insert.
const TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'em', 'strong', 'hr', 'br']);
function checkShape(nodes, inLink = false) {
  for (const n of nodes) {
    assert.ok(['text', 'el', 'link', 'image'].includes(n.t), `node kind ${n.t}`);
    if (n.t === 'text') assert.equal(typeof n.v, 'string');
    if (n.t === 'el') assert.ok(TAGS.has(n.tag), `element ${n.tag}`);
    if (n.t === 'link') assert.ok(!inLink, 'a link inside a link');
    if (n.t === 'image' && inLink) assert.equal(n.href, null, 'an image inside a link is not a link');
    if (n.t === 'el' || n.t === 'link') checkShape(n.c, inLink || n.t === 'link');
  }
}

test('the vectors file lists the schemes the renderer allows', () => {
  assert.deepEqual(vectors.allowedLinkSchemes, ['http', 'https', 'mailto']);
  assert.deepEqual(vectors.allowedImageSchemes, ['http', 'https']);
  assert.ok(vectors.cases.length >= 30);
});

for (const c of vectors.cases) {
  test(`markdown vector ${c.name}`, () => {
    const tree = renderMarkdown(c.markdown);
    checkShape(tree);
    const got = linksAndImages(tree);
    assert.deepEqual(got.links, c.links, 'links');
    assert.deepEqual(got.images, c.images, 'images');
    for (const s of c.textIncludes ?? []) assert.ok(textOf(tree).includes(s), `the text holds ${JSON.stringify(s)}`);
  });
}

test('the page loads this module: app.js imports markdown.js and has no Markdown parser of its own', () => {
  const app = readFileSync(join(HERE, 'ui', 'assets', 'app.js'), 'utf8');
  assert.match(app, /import\s*\{[^}]*\brenderMarkdown\b[^}]*\}\s*from\s*["']\.\/markdown\.js["']/);
  const md = readFileSync(join(HERE, 'ui', 'assets', 'markdown.js'), 'utf8');
  for (const marker of ['validateLink', 'normalizeLink']) {
    assert.ok(md.includes(marker), `markdown.js holds markdown-it (${marker})`);
    assert.ok(!app.includes(marker), `app.js holds a second copy of markdown-it (${marker})`);
  }
});

test('the rendered tree never holds raw HTML, even for text that looks like it', () => {
  const tree = renderMarkdown('<b onclick="x()">bold</b>\n\n<!-- c -->\n\n<svg onload=alert(1)>');
  checkShape(tree);
  assert.ok(textOf(tree).includes('<b onclick="x()">bold</b>'));
  assert.ok(textOf(tree).includes('<svg onload=alert(1)>'));
});
