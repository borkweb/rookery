// The one component that shows message text. It maps the plain tree of markdown.ts to React elements: text stays text
// (React escapes it), an element is one of the allowlisted tags, and a link or image source was already checked against
// the scheme allowlist. No HTML string is inserted anywhere (R-UI-C8).
import { ImageIcon } from 'lucide-react';
import { createElement, type ReactNode, useMemo } from 'react';
import { renderMarkdown, TAGS, type MdNode } from '../markdown';

const TAG_SET = new Set<string>(TAGS);
const EXTERNAL = { target: '_blank', rel: 'noopener noreferrer nofollow', referrerPolicy: 'no-referrer' as const };

function render(nodes: MdNode[], key: string): ReactNode[] {
  return nodes.map((n, i) => node(n, `${key}.${i}`));
}

function node(n: MdNode, key: string): ReactNode {
  switch (n.t) {
    case 'text':
      return n.v;
    case 'link':
      if (n.href === null) return <span key={key} className="md-nolink" title="Not a link: only http, https and mailto links open">{render(n.c, key)}</span>;
      return <a key={key} href={n.href} title={n.title ?? n.href} {...EXTERNAL}>{render(n.c, key)}</a>;
    case 'image':
      // An image never loads by itself: it is a link to its source, which the person may follow.
      if (n.href === null) return <span key={key} className="md-alt">{n.alt}</span>;
      return (
        <a key={key} className="md-image" href={n.href} title={`Image, not loaded: ${n.href}`} {...EXTERNAL}>
          <ImageIcon size={13} aria-hidden="true" />
          {n.alt || 'image'}
        </a>
      );
    case 'el': {
      if (!TAG_SET.has(n.tag)) return render(n.c, key);
      const props: Record<string, unknown> = { key };
      if (n.tag === 'ol' && n.start !== undefined) props.start = n.start;
      if (n.tag === 'code' && n.lang) props['data-lang'] = n.lang;
      if (n.tag === 'hr' || n.tag === 'br') return createElement(n.tag, props);
      return createElement(n.tag, props, ...render(n.c, key));
    }
    default:
      return null;
  }
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const tree = useMemo(() => renderMarkdown(text), [text]);
  return <div className={`md${className ? ` ${className}` : ''}`}>{render(tree, 'm')}</div>;
}
