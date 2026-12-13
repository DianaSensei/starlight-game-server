import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { newVillage } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { Room, type Outbound } from './index';

const NODES = buildVillage().nodes;
const PARCELS = [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }];
const fresh = () => ({ ...newVillage(CONTENT, PARCELS, 11, 0, NODES), gold: 1000 });

function buyBreadAt(x: number, y: number) {
  const room = new Room({ content: CONTENT, newState: fresh, now: () => 0, maxPlayers: 4, nodes: NODES, spawn: { x, y } });
  const send = (m: unknown) => room.receive('a', JSON.stringify(m));
  send({ t: 'hello', v: PROTOCOL_VERSION, name: 'A' });
  const out: Outbound[] = send({ t: 'cmd', seq: 1, action: { kind: 'shopBuy', shop: 'mira', item: 'food:bread', qty: 1 } });
  const result = out.find((o) => o.msg.t === 'result')!.msg as Extract<ServerMessage, { t: 'result' }>;
  return { result, gold: room.stateOf('a')!.gold };
}

describe('village shops on the server', () => {
  const [x, y] = CONTENT.residents.find((r) => r.id === 'merchant')!.places.work;

  it('sells to a player at the stall', () => {
    const { result, gold } = buyBreadAt(x, y);
    expect(result.ok).toBe(true);
    expect(gold).toBeLessThan(1000);
  });

  it('refuses one who is far away', () => {
    const { result, gold } = buyBreadAt(x + 60, y + 60);
    expect(result.ok).toBe(false);
    expect(gold).toBe(1000);
  });
});
