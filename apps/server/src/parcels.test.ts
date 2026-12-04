import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { act, newVillage } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';

// The host builds players from the map's own parcels; a hard-coded plot once put the field at (0,0),
// where the map has none, so nobody could farm.
describe('the home plot', () => {
  it('is where the map puts it, and can be tilled there', () => {
    const world = buildVillage();
    const s = newVillage(CONTENT, world.parcels, 1, 0, world.nodes);
    const home = world.parcels.find((p) => p.starter)!;
    expect(home.x0 === 0 && home.y0 === 0).toBe(false);
    const r = act(s, { kind: 'till', x: home.x0, y: home.y0 }, CONTENT);
    expect(r.ok).toBe(true);
  });
});
