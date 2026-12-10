import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { act, newVillage, type VillageState } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { MemoryStore, Room, WORK_MIN_GAP_MS, type Outbound } from './index';

const NODES = buildVillage().nodes;
const PARCELS = [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }];
const tree = NODES.find((n) => CONTENT.nodeTypes[n.type]?.item === 'res:log')!;

describe('several players racing for the same node', () => {
  it('every unit is taken exactly once, the node ends gone for everyone, nobody goes negative', () => {
    const N = 6;
    const clock = { t: 0 };
    const room = new Room({ content: CONTENT, newState: () => newVillage(CONTENT, PARCELS, 11, 0, NODES), now: () => clock.t, maxPlayers: N, nodes: NODES, spawn: { x: tree.x, y: tree.y } });
    const ids = Array.from({ length: N }, (_, i) => `p${i}`);
    for (const id of ids) room.receive(id, JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: `Bot${id}` }));
    const stock = CONTENT.nodeTypes[tree.type].stock;
    let seq = 0;
    let wins = 0;
    let losses = 0;
    let goneEvents = 0;
    const send = (id: string, action: unknown): Outbound[] => room.receive(id, JSON.stringify({ t: 'cmd', seq: ++seq, action }));
    const result = (out: Outbound[]) => out.map((o) => o.msg).find((m): m is Extract<ServerMessage, { t: 'result' }> => m.t === 'result')!;
    // Every round everyone starts the same job, the time passes, and they complete it in a rotating order (the node's stock is taken on completion).
    for (let round = 0; round < stock + 5; round++) {
      clock.t += WORK_MIN_GAP_MS.gather;
      const working = ids.filter((id) => result(send(id, { kind: 'gatherStart', node: tree.id })).ok);
      clock.t += 4500;
      room.tick();
      for (let k = 0; k < working.length; k++) {
        const res = result(send(working[(round + k) % working.length], { kind: 'gather', node: tree.id }));
        if (res.ok) {
          wins++;
          goneEvents += res.events.filter((e) => e.type === 'nodeGone').length;
        } else {
          losses++;
          expect(res).toMatchObject({ reason: 'Người khác đã lấy trước rồi.' });
        }
      }
    }
    expect(wins).toBe(stock);
    expect(goneEvents).toBe(1);
    const logs = ids.map((id) => room.stateOf(id)!.items['res:log'] ?? 0);
    const total = logs.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(stock);
    expect(total).toBeLessThanOrEqual(stock * 2); // a lucky swing yields a second log, never more
    for (const id of ids) {
      const s = room.stateOf(id)!;
      expect(s.nodes[tree.id]).toMatchObject({ gone: true });
      expect(s.nodes[tree.id].stock).toBe(0);
      expect(s.gold).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('several players selling to the same market', () => {
  it('the shared price falls exactly as if the sales had come one after another, nobody gets paid twice for a unit', () => {
    const N = 5;
    const PER = 8;
    const ITEM = 'res:log';
    const merchant = CONTENT.residents.find((r) => r.id === 'merchant')!;
    const [mx, my] = merchant.places.market;
    const clock = { t: 0 };
    const store = new MemoryStore();
    const base = newVillage(CONTENT, PARCELS, 11, 0, NODES);
    const ids = Array.from({ length: N }, (_, i) => `p${i}`);
    // The saves carry world keys on purpose (as an old save might): the room must take only the player's part.
    for (const id of ids) store.savePlayer(`resumekey-${id}`.padEnd(32, '0'), { name: id, x: mx, y: my, savedAtMs: 0, state: { ...base, items: { [ITEM]: PER }, gold: 0 } as never });
    const room = new Room({ content: CONTENT, newState: () => newVillage(CONTENT, PARCELS, 11, 0, NODES), now: () => clock.t, maxPlayers: N, nodes: NODES, spawn: { x: mx, y: my }, store });
    for (const id of ids) room.receive(id, JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: id, resume: `resumekey-${id}`.padEnd(32, '0') }));
    // The same sales, one after another, on a plain state: what the market should end up as.
    let ref: VillageState = { ...newVillage(CONTENT, PARCELS, 11, 0, NODES), items: { [ITEM]: N * PER }, gold: 0 };
    let refGold = 0;
    let seq = 0;
    for (let round = 0; round < PER; round++) {
      for (let k = 0; k < N; k++) {
        const id = ids[(round + k) % N];
        const out = room.receive(id, JSON.stringify({ t: 'cmd', seq: ++seq, action: { kind: 'sell', key: ITEM, qty: 1 } }));
        const res = out.map((o) => o.msg).find((m) => m.t === 'result') as { ok: boolean };
        expect(res.ok).toBe(true);
        const r = act(ref, { kind: 'sell', key: ITEM, qty: 1 }, CONTENT);
        expect(r.ok).toBe(true);
        if (r.ok) {
          refGold += r.state.gold - ref.gold;
          ref = r.state;
        }
      }
    }
    const gold = ids.map((id) => room.stateOf(id)!.gold);
    expect(gold.reduce((a, b) => a + b, 0)).toBe(refGold);
    for (const id of ids) {
      const st = room.stateOf(id)!;
      expect(st.items[ITEM] ?? 0).toBe(0);
      expect(st.market).toEqual(ref.market); // one shared market, every player sees the same price
    }
  });
});
