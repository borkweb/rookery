import { expect, it } from 'vitest';
import { groupChannels } from '../src/screens/Board';

it('groupChannels collapses hundreds of prefixed channels into top-level prefix groups', () => {
  const groups = groupChannels([
    { channel: 'backlog/bork-crew', count: 19 },
    { channel: 'backlog/bork-guild', count: 26 },
    { channel: 'runs/2026-11-10-a', count: 1 },
    { channel: 'runs/2026-11-10-b', count: 1 },
    { channel: 'cards/skills', count: 2 },
    { channel: 'general', count: 3 },
  ]);
  expect(groups.map((g) => [g.prefix, g.count, g.items.length])).toEqual([
    ['backlog/', 45, 2],
    ['cards/', 2, 1],
    ['general', 3, 1],
    ['runs/', 2, 2],
  ]);
});
