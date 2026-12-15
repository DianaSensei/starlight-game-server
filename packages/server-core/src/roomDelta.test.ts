import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { applyPresenceDelta, applyStateDelta, encode, PROTOCOL_VERSION, type PlayerView, type ServerMessage } from '@starlight/net-protocol';
import { newVillage, type VillageState } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { encodedText, Room, type Outbound } from './index';

const NODES = buildVillage().nodes;
const PARCELS = [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }];

/** A client that takes deltas, keeping the state and the players in view the way GameClient does. */
class DeltaClient {
  state: VillageState | null = null;
  n: number | null = null;
  seen = new Map<string, PlayerView>();
  resyncs = 0;
  bytes = 0;
  constructor(readonly id: string) {}
  take(out: Outbound[], room: Room): void {
    for (const o of out) {
      if (o.to !== this.id) continue;
      const text = encodedText(o.msg) ?? encode(o.msg);
      expect(text).toBe(encode(o.msg));
      this.bytes += text.length;
      const m = JSON.parse(text) as ServerMessage;
      if (m.t === 'snapshot') {
        this.state = m.state;
        this.n = m.n ?? null;
      } else if (m.t === 'stateDelta') {
        const next = this.state && this.n === m.base ? applyStateDelta(this.state, m.set, m.del) : null;
        if (!next) {
          this.resyncs++;
          this.take(room.receive(this.id, JSON.stringify({ t: 'resync' })), room);
          continue;
        }
        this.state = next;
        this.n = m.n;
      } else if (m.t === 'presenceDelta') {
        applyPresenceDelta(this.seen, m.upsert, m.gone);
      }
    }
  }
}

function setup(maxPlayers: number, spawn = { x: 10, y: 10 }) {
  const clock = { t: 0 };
  const room = new Room({ content: CONTENT, newState: () => newVillage(CONTENT, PARCELS, 11, 0, NODES), now: () => clock.t, maxPlayers, spawn });
  const hello = (id: string, delta: boolean) => room.receive(id, JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: id, ...(delta ? { caps: ['delta'] } : {}) }));
  return { room, clock, hello };
}

describe('Room with delta clients', () => {
  it('rebuilds the exact server state from deltas over ticks and commands, and a tick that only moves the clock is tiny', () => {
    const { room, clock, hello } = setup(1);
    const c = new DeltaClient('a');
    c.take(hello('a', true), room);
    expect(c.n).toBe(1);
    for (let i = 1; i <= 30; i++) {
      clock.t += 1000;
      const out = room.tick();
      c.take(out, room);
      if (i === 5) {
        const delta = out.find((o) => o.msg.t === 'stateDelta');
        expect(delta).toBeDefined();
        expect(encodedText(delta!.msg)!.length).toBeLessThan(200);
      }
      if (i % 7 === 0) c.take(room.receive('a', JSON.stringify({ t: 'cmd', seq: i, action: { kind: 'till', x: 1, y: 1 } })), room);
      // Same content; a field that first appears in a delta sits at the end of the client's object, so key order may differ.
      expect(c.state).toEqual(JSON.parse(JSON.stringify(room.stateOf('a'))));
    }
    expect(c.resyncs).toBe(0);
  });

  it('answers resync with the whole numbered state', () => {
    const { room, clock, hello } = setup(1);
    hello('a', true);
    clock.t += 1000;
    room.tick();
    const out = room.receive('a', JSON.stringify({ t: 'resync' }));
    expect(out).toHaveLength(1);
    expect(out[0].msg).toMatchObject({ t: 'snapshot', n: 3 });
  });

  it('a client without the capability still gets whole snapshots and presence lists', () => {
    const { room, clock, hello } = setup(2);
    hello('old', false);
    hello('new', true);
    clock.t += 1000;
    const out = room.tick();
    const to = (id: string) => out.filter((o) => o.to === id).map((o) => o.msg.t);
    expect(to('old')).toEqual(['snapshot', 'presence']);
    expect(to('new')).toEqual(['stateDelta', 'presenceDelta']);
  });

  it('sees the same players as a brute-force distance check, in a crowded room, with players moving about', () => {
    const { room, clock, hello } = setup(60, { x: 100, y: 100 });
    const ids = Array.from({ length: 60 }, (_, i) => `p${i}`);
    const clients = ids.map((id) => new DeltaClient(id));
    for (const c of clients) c.take(hello(c.id, true), room);
    const pos = new Map(ids.map((id) => [id, { x: 100, y: 100 }]));
    for (let step = 1; step <= 40; step++) {
      clock.t += 1000;
      ids.forEach((id, i) => {
        const p = pos.get(id)!;
        // Every player walks its own way at walking pace, so groups form and split.
        const ang = (i * 2.4) + step * 0.05;
        const x = Math.round((p.x + Math.cos(ang) * 4) * 100) / 100;
        const y = Math.round((p.y + Math.sin(ang) * 4) * 100) / 100;
        if (room.receive(id, JSON.stringify({ t: 'move', seq: step, x, y })).length === 0) pos.set(id, { x, y });
      });
      const out = room.presenceTick();
      for (const c of clients) c.take(out, room);
    }
    for (const a of ids) {
      const me = room.positionOf(a)!;
      const shown = clients.find((c) => c.id === a)!.seen;
      for (const b of ids) {
        if (a === b) continue;
        const them = room.positionOf(b)!;
        const d = Math.hypot(them.x - me.x, them.y - me.y);
        // Inside the view radius: always shown, where the server has them. Beyond the leave radius: never.
        if (d <= 30) expect(shown.get(b)).toMatchObject({ x: Math.round(them.x * 100) / 100, y: Math.round(them.y * 100) / 100 });
        if (d > 34) expect(shown.has(b)).toBe(false);
      }
    }
  });
});
