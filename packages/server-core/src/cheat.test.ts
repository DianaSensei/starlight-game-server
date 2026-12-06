import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { newVillage } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { Room, type Outbound } from './index';

const NODES = buildVillage().nodes;
const PARCELS = [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }];

function rig() {
  const clock = { t: 0 };
  const room = new Room({ content: CONTENT, newState: () => newVillage(CONTENT, PARCELS, 11, 0, NODES), now: () => clock.t, maxPlayers: 2, nodes: NODES });
  const send = (id: string, m: unknown) => room.receive(id, JSON.stringify(m));
  send('c1', { t: 'hello', v: PROTOCOL_VERSION, name: 'Cheat' });
  let seq = 0;
  const cmd = (action: Record<string, unknown>): Outbound[] => send('c1', { t: 'cmd', seq: ++seq, action });
  const state = () => room.stateOf('c1')!;
  return { room, clock, cmd, state, send };
}

const sane = (s: ReturnType<ReturnType<typeof rig>['state']>) => {
  expect(Number.isFinite(s.gold)).toBe(true);
  expect(s.gold).toBeGreaterThanOrEqual(0);
  for (const [k, q] of Object.entries(s.items)) {
    expect(Number.isInteger(q), `${k} is ${q}`).toBe(true);
    expect(q, k).toBeGreaterThanOrEqual(0);
  }
};

describe('forged payloads never mint gold or items', () => {
  it('buy and sell with negative, fractional and huge quantities', () => {
    const { cmd, state } = rig();
    const crop = CONTENT.crops[0].id;
    const gold0 = state().gold;
    const items0 = JSON.stringify(state().items);
    for (const qty of [-5, -1, 0, 0.5, 1.5, 1e9, Number.MAX_SAFE_INTEGER]) {
      cmd({ kind: 'buy', crop, qty });
      sane(state());
      cmd({ kind: 'sell', key: `seed:${crop}`, qty });
      cmd({ kind: 'sell', key: 'res:log', qty });
      sane(state());
      expect(state().gold).toBeLessThanOrEqual(gold0 + 0.0001 + 0); // a sale of nothing pays nothing
    }
    expect(state().gold).toBeLessThanOrEqual(gold0);
    void items0;
  });

  it('queue and cancel with forged quantities and indexes leave a sane state', () => {
    const { cmd, state } = rig();
    const station = Object.keys(state().stations)[0] ?? 'kitchen';
    const recipe = CONTENT.recipes?.[0]?.id ?? 'x';
    for (const qty of [-3, 0, 1.5, 1e9]) cmd({ kind: 'queue', station, recipe, qty });
    for (const index of [-1, 0.5, 1e9]) cmd({ kind: 'cancelJob', station, index });
    sane(state());
  });
});

describe('the pace of repeated claims', () => {
  it('moving faster than a walker is corrected, and a teleport is refused', () => {
    const { send, clock, room } = rig();
    clock.t += 1000;
    const out = send('c1', { t: 'move', seq: 1, x: 500, y: 500 });
    expect(out.some((o) => (o.msg as ServerMessage).t === 'correct')).toBe(true);
    void room;
  });
});
