// The vectors of R-UI-C8 against the source module; the root test runs the same vectors against the built file.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { linksAndImages, renderMarkdown, textOf } from '../src/markdown';

const vectors = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'spec', 'vectors', 'markdown.json'), 'utf8'));

for (const c of vectors.cases) {
  it(`vector ${c.name}`, () => {
    const tree = renderMarkdown(c.markdown);
    expect(linksAndImages(tree)).toEqual({ links: c.links, images: c.images });
    for (const s of c.textIncludes ?? []) expect(textOf(tree)).toContain(s);
  });
}
