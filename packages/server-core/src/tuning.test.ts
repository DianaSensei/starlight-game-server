import { afterEach, describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { dayMs } from '@starlight/sim/clock';
import { applyWaitScales, DEFAULT_TUNING } from '@starlight/sim/tuning';
import { newVillage } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { MemoryStore, Room, type Outbound } from './index';

const NODES = buildVillage().nodes;
const PARCELS = [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }];
const fresh = () => newVillage(CONTENT, PARCELS, 11, 0, NODES);

afterEach(() => applyWaitScales(CONTENT, DEFAULT_TUNING));

function setup() {
  const clock = { t: 0 };
  const room = new Room({ content: CONTENT, newState: fresh, now: () => clock.t, maxPlayers: 4, store: new MemoryStore(), nodes: NODES, spawn: { x: 12, y: 14 } });
  const send = (id: string, m: unknown) => room.receive(id, JSON.stringify(m));
  const of = <T extends ServerMessage['t']>(out: Outbound[], t: T) => out.filter((o) => o.msg.t === t).map((o) => ({ to: o.to, msg: o.msg as Extract<ServerMessage, { t: T }> }));
  const join = (id: string, host = false) => {
    if (host) room.markHost(id);
    return send(id, { t: 'hello', v: PROTOCOL_VERSION, name: id, resume: `key${id}`.padEnd(32, '0') });
  };
  const gameMs = (id: string) => room.stateOf(id)!.gameMs;
  return { room, clock, send, of, join, gameMs };
}

const FAST = { ...DEFAULT_TUNING, timeScale: 10, grow: 5, gather: 2 };

describe('host playtest speeds', () => {
  it('only the host may change them', () => {
    const { join, send, of } = setup();
    join('g');
    expect(of(send('g', { t: 'admin', op: 'tuning', tuning: FAST }), 'error')[0].msg.code).toBe('forbidden');
    expect(of(send('g', { t: 'admin', op: 'skip', hours: 24 }), 'error')[0].msg.code).toBe('forbidden');
  });

  it('speeds the clock, shortens waits, and tells everyone, late joiners too', () => {
    const { join, send, of, room, clock, gameMs } = setup();
    join('h', true);
    join('g');
    const grow = CONTENT.crops[0].growMinutes;
    const told = of(send('h', { t: 'admin', op: 'tuning', tuning: FAST }), 'tuning');
    expect(told.map((o) => o.to).sort()).toEqual(['g', 'h']);
    expect(CONTENT.crops[0].growMinutes).toBeCloseTo(grow / 5);
    const before = gameMs('g');
    clock.t += 1000;
    room.tick();
    expect(gameMs('g') - before).toBe(10_000);
    expect(of(join('late'), 'welcome')[0].msg.tuning).toEqual(FAST);
  });

  it('jumps ahead and sends the new state at once', () => {
    const { join, send, of, gameMs } = setup();
    join('h', true);
    const before = gameMs('h');
    const out = send('h', { t: 'admin', op: 'skip', hours: 24 });
    expect(gameMs('h') - before).toBe(dayMs(CONTENT.rules));
    expect(of(out, 'snapshot')).toHaveLength(1);
  });
});
