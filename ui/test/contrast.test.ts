// Contrast (WCAG AA, 4.5:1 for text this size): each text color of the stylesheet on each background it is used on, in
// both themes. The dark tokens of the media query and of data-theme="dark" are the same.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(__dirname, '../src/styles.css'), 'utf8');
const block = (start: string): Record<string, string> => {
  const i = css.indexOf(start);
  const body = css.slice(css.indexOf('{', i + start.length - 1) + 1, css.indexOf('}', i));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
};
const light = block(':root {');
const darkMedia = block(':root:not([data-theme="light"]) {');
const dark = block(':root[data-theme="dark"] {');

const lum = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  .reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// [text, background]: muted text on every surface, and each state pill, tag, notice and error on its soft background.
const PAIRS = [
  ['text-3', 'surface'], ['text-3', 'bg'], ['text-3', 'surface-2'], ['text-2', 'surface-3'], ['text-2', 'surface-2'],
  ['accent', 'accent-soft'], ['bot', 'bot-soft'], ['warn', 'warn-soft'], ['ok', 'ok-soft'], ['bad', 'bad-soft'], ['you', 'you-soft'],
  ['accent', 'surface'], ['bot', 'surface'], ['you', 'surface'], ['bad', 'surface'], ['ok', 'surface'], ['warn', 'surface'],
];

it('keeps the dark tokens of the media query and of data-theme="dark" the same', () => {
  expect(Object.keys(dark).length).toBeGreaterThan(15);
  expect(darkMedia).toEqual(dark);
});

for (const [name, theme] of [['light', light], ['dark', dark]] as const) {
  it(`meets 4.5:1 for text in the ${name} theme`, () => {
    const low = PAIRS.map(([f, b]) => [`${f} on ${b}`, ratio(theme[f], theme[b])] as const).filter(([, r]) => r < 4.5);
    expect(low).toEqual([]);
  });
}
