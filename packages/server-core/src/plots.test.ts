import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION } from '@starlight/net-protocol';
import { newVillage } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { MemoryStore, Room } from './index';

const NODES = buildVillage().nodes;
const at = (x0: number) => [{ id: 'home', x0, y0: 14, w: 4, h: 4, starter: true }];

describe('a plot the map moved', () => {
  it('is at its new spot when a saved player comes back', () => {
    const store = new MemoryStore();
    const hello = JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'A', resume: 'key'.padEnd(32, '0') });
    const room = (x0: number) => new Room({ content: CONTENT, newState: () => newVillage(CONTENT, at(x0), 11, 0, NODES), now: () => 0, maxPlayers: 4, store, nodes: NODES });
    const before = room(6);
    before.receive('a', hello);
    before.flush();
    const after = room(2);
    after.receive('a', hello);
    expect(after.stateOf('a')!.plots[0].x0).toBe(2);
  });
});
