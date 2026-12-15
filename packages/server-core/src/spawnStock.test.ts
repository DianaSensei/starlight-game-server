import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { available, chestsAvailable, takeChest, takeOne, type ChestStock, type Stock } from './spawnStock';

const content = CONTENT;
const zone = content.combat.zones.find((z) => !content.combat.monsters[z.monster].boss)!;
const cap = content.combat.zones.filter((z) => z.monster === zone.monster).reduce((a, z) => a + z.max, 0);

describe('spawn stock', () => {
  it('starts full, runs out, and refills over time', () => {
    const st: Stock = { have: {}, at: 0 };
    for (let i = 0; i < cap; i++) expect(takeOne(st, zone.monster, content, 0)).toBe(true);
    expect(takeOne(st, zone.monster, content, 0)).toBe(false);
    expect(takeOne(st, zone.monster, content, zone.every * 1000)).toBe(true);
  });
  it('never refills past the cap and ignores monsters with no zone', () => {
    const st: Stock = { have: {}, at: 0 };
    expect(available(st, zone.monster, content, 1e9)).toBe(cap);
    expect(takeOne(st, 'no_such_zone_monster', content, 0)).toBe(true);
  });
});

describe('chest stock', () => {
  const { max, everySeconds } = content.combat.chests;
  it('starts with the most the wilds hold, runs out, and refills at the fastest spawn pace', () => {
    const st: ChestStock = { at: 0 };
    for (let i = 0; i < max; i++) expect(takeChest(st, content, 0)).toBe(true);
    expect(takeChest(st, content, 0)).toBe(false);
    expect(takeChest(st, content, everySeconds * 0.5 * 1000)).toBe(false);
    expect(takeChest(st, content, everySeconds * 0.6 * 1000)).toBe(true);
    expect(chestsAvailable({ at: 0 }, content, 1e12)).toBe(max);
  });
});
