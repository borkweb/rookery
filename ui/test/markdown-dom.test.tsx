// The Markdown component (R-UI-C8) on every vector: the DOM it draws holds only allowlisted tags, no <img>, only the hrefs
// the vector allows, and every link that opens a new tab carries rel="noopener noreferrer nofollow".
import { cleanup, render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { Markdown } from '../src/components/Markdown';
import { TAGS } from '../src/markdown';

afterEach(cleanup);

const vectors = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'spec', 'vectors', 'markdown.json'), 'utf8'));
// The component's own wrappers: a link, a span for a refused link or image, and the icon of an image link.
const ALLOWED = new Set<string>([...TAGS, 'a', 'span', 'div', 'svg', 'path', 'rect', 'circle', 'polyline', 'line']);

for (const c of vectors.cases) {
  it(`draws vector ${c.name} safely`, () => {
    const { container } = render(<Markdown text={c.markdown} />);
    const tags = [...container.querySelectorAll('*')].map((e) => e.tagName.toLowerCase());
    expect(tags.filter((t) => !ALLOWED.has(t))).toEqual([]);
    expect(container.querySelectorAll('img, iframe, object, embed, script, style').length).toBe(0);
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    const allowed = [...c.links, ...c.images].map((x: { href: string | null }) => x.href).filter((h: string | null) => h !== null);
    expect(hrefs.sort()).toEqual(allowed.sort());
    for (const a of container.querySelectorAll('a')) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(a.getAttribute('referrerpolicy')).toBe('no-referrer');
    }
    expect(container.querySelectorAll('[style], [onerror], [onclick], [srcset], [src]').length).toBe(0);
    for (const s of c.textIncludes ?? []) expect(container.textContent).toContain(s);
  });
}
