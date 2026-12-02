// markdown.ts — the one place the web UI turns message text into something to show (R-UI-C8, DEFAULT D-96). It is pure:
// it takes text and returns a tree of plain objects, which the Markdown component maps to React elements, so no HTML string
// ever reaches the DOM. CommonMark with raw HTML off; a link keeps its destination only when the scheme, read after entity
// and backslash decoding, is http, https or mailto; an image never loads and shows as a link to its http or https source.
// The build emits this file as its own module, client/ui/assets/markdown.js, which the app imports and the root test runs.
import MarkdownIt, { type Token } from 'markdown-it';

export const LINK_SCHEMES = ['http', 'https', 'mailto'];
export const IMAGE_SCHEMES = ['http', 'https'];

export type MdNode =
  | { t: 'text'; v: string }
  | { t: 'el'; tag: MdTag; start?: number; lang?: string; c: MdNode[] }
  | { t: 'link'; href: string | null; title?: string; c: MdNode[] }
  | { t: 'image'; href: string | null; alt: string; title?: string };

// The only elements the tree can name; the component maps each to the element of the same name.
export const TAGS = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'em', 'strong', 'hr', 'br'] as const;
export type MdTag = (typeof TAGS)[number];
const TAG_SET = new Set<string>(TAGS);

const md = new MarkdownIt('commonmark', { html: false, linkify: false, typographer: false });
// markdown-it would leave a link it refuses as literal source text; the allowlist below decides instead, after decoding.
md.validateLink = () => true;

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;

// The destination, if its scheme is on the list; null for any other scheme and for a relative destination. markdown-it has
// already decoded entities and backslash escapes and percent-encoded the rest, so a character that hid a scheme
// (a tab, a newline, a space) is no longer a scheme character here.
export function allowedHref(href: string | null | undefined, schemes: readonly string[]): string | null {
  if (typeof href !== 'string') return null;
  const m = SCHEME.exec(href);
  return m && schemes.includes(m[1].toLowerCase()) ? href : null;
}

const attr = (tok: Token, name: string): string | undefined => {
  const v = tok.attrGet(name);
  return v === null || v === undefined ? undefined : String(v);
};

// The text of an image's alt: markdown-it keeps it as child tokens.
function plainText(tokens: Token[] | null): string {
  let s = '';
  for (const t of tokens ?? []) {
    if (t.type === 'text' || t.type === 'code_inline') s += t.content;
    else if (t.type === 'softbreak' || t.type === 'hardbreak') s += '\n';
    else if (t.type === 'image') s += plainText(t.children);
  }
  return s;
}

type Frame = { node: { c: MdNode[] }; close: string };

// Turn a token stream (block or inline) into nodes appended to `root`. Open and close tokens nest; `inLink` counts the
// links around the current token, so an image inside a link adds only its alt text (no link inside a link).
function walk(tokens: Token[], root: MdNode[], linkDepth = 0): void {
  const stack: Frame[] = [{ node: { c: root }, close: '' }];
  const top = () => stack[stack.length - 1].node.c;
  const inLink = () => linkDepth + stack.filter((f) => f.close === 'link_close').length > 0;
  for (const tok of tokens) {
    switch (tok.type) {
      case 'inline':
        walk(tok.children ?? [], top(), linkDepth + stack.filter((f) => f.close === 'link_close').length);
        break;
      case 'text':
        top().push({ t: 'text', v: tok.content });
        break;
      case 'softbreak':
        top().push({ t: 'text', v: '\n' });
        break;
      case 'hardbreak':
        top().push({ t: 'el', tag: 'br', c: [] });
        break;
      case 'code_inline':
        top().push({ t: 'el', tag: 'code', c: [{ t: 'text', v: tok.content }] });
        break;
      case 'code_block':
      case 'fence': {
        const lang = tok.type === 'fence' ? tok.info.trim().split(/\s+/)[0] : '';
        top().push({ t: 'el', tag: 'pre', c: [{ t: 'el', tag: 'code', ...(lang ? { lang } : {}), c: [{ t: 'text', v: tok.content }] }] });
        break;
      }
      case 'hr':
        top().push({ t: 'el', tag: 'hr', c: [] });
        break;
      // Raw HTML is off, so these never appear; if one did, it would show as text.
      case 'html_block':
      case 'html_inline':
        top().push({ t: 'text', v: tok.content });
        break;
      case 'image': {
        const alt = plainText(tok.children);
        const title = attr(tok, 'title');
        const href = inLink() ? null : allowedHref(attr(tok, 'src'), IMAGE_SCHEMES);
        top().push({ t: 'image', href, alt, ...(title ? { title } : {}) });
        break;
      }
      case 'link_open': {
        const title = attr(tok, 'title');
        const node: MdNode = { t: 'link', href: allowedHref(attr(tok, 'href'), LINK_SCHEMES), ...(title ? { title } : {}), c: [] };
        top().push(node);
        stack.push({ node, close: 'link_close' });
        break;
      }
      default: {
        // A paragraph in a tight list is hidden: its content joins the list item directly.
        if (tok.hidden && (tok.type === 'paragraph_open' || tok.type === 'paragraph_close')) break;
        if (tok.nesting === 1) {
          const tag = TAG_SET.has(tok.tag) ? (tok.tag as MdTag) : null;
          const start = tok.type === 'ordered_list_open' ? Number(attr(tok, 'start') ?? 1) : undefined;
          const node = tag ? { t: 'el' as const, tag, ...(start !== undefined && start !== 1 ? { start } : {}), c: [] as MdNode[] } : null;
          if (node) top().push(node);
          // An unknown container keeps its children in its parent.
          stack.push({ node: node ?? { c: top() }, close: tok.type.replace(/_open$/, '_close') });
        } else if (tok.nesting === -1) {
          if (stack.length > 1 && stack[stack.length - 1].close === tok.type) stack.pop();
        } else if (tok.content) {
          top().push({ t: 'text', v: tok.content });
        }
      }
    }
  }
}

// The tree for a message's text.
export function renderMarkdown(src: string): MdNode[] {
  const out: MdNode[] = [];
  walk(md.parse(String(src ?? ''), {}), out);
  return out;
}

// The visible text of a list of nodes: an image counts as its alt text.
export function textOf(nodes: MdNode[]): string {
  let s = '';
  for (const n of nodes) {
    if (n.t === 'text') s += n.v;
    else if (n.t === 'image') s += n.alt;
    else s += textOf(n.c);
  }
  return s;
}

// Every link and image in a tree, in document order: what the vectors of spec/vectors/markdown.json compare.
export function linksAndImages(nodes: MdNode[]): { links: { text: string; href: string | null }[]; images: { alt: string; href: string | null }[] } {
  const links: { text: string; href: string | null }[] = [];
  const images: { alt: string; href: string | null }[] = [];
  const visit = (list: MdNode[]) => {
    for (const n of list) {
      if (n.t === 'link') links.push({ text: textOf(n.c), href: n.href });
      if (n.t === 'image') images.push({ alt: n.alt, href: n.href });
      if (n.t === 'el' || n.t === 'link') visit(n.c);
    }
  };
  visit(nodes);
  return { links, images };
}
