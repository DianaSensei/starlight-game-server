import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { encode, PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { act, advance, newVillage, type Action, type VillageState } from '@starlight/sim/village';
import { buildVillage, findPath, walkable } from '@starlight/sim/world/world';
import { CHAT_BURST, CHAT_MIN_GAP_MS, COMBAT_PACE, MAX_MOVE_WINDOW_MS, MemoryStore, Room, encodedText, STRIKES_TO_KICK, WORK_MIN_GAP_MS, type Outbound } from './index';

const NODES = buildVillage().nodes;
const PARCELS = [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }];
const fresh = () => newVillage(CONTENT, PARCELS, 11, 0, NODES);

function setup(maxPlayers = 1, extra: Partial<ConstructorParameters<typeof Room>[0]> = {}) {
  const clock = { t: 0 };
  const room = new Room({ content: CONTENT, newState: fresh, now: () => clock.t, maxPlayers, ...extra });
  const send = (id: string, m: unknown) => room.receive(id, JSON.stringify(m));
  const of = <T extends ServerMessage['t']>(out: Outbound[], t: T) => out.filter((o) => o.msg.t === t).map((o) => o.msg as Extract<ServerMessage, { t: T }>);
  const hello = (id = 'c1') => send(id, { t: 'hello', v: PROTOCOL_VERSION, name: 'Tester' });
  /** A whole timed gather: start the job, let its time pass (and the world tick), complete it. Returns the completion's output (or the refused start's). */
  const gather = (id: string, seq: number, node: string, wait = 4500): Outbound[] => {
    const start = send(id, { t: 'cmd', seq, action: { kind: 'gatherStart', node } });
    if (!of(start, 'result')[0].ok) return start;
    clock.t += wait;
    room.tick();
    return send(id, { t: 'cmd', seq, action: { kind: 'gather', node } });
  };
  return { room, clock, send, of, hello, gather };
}

describe('Room', () => {
  it('welcomes a player with a full snapshot', () => {
    const { hello, of, gather } = setup();
    const out = hello();
    expect(of(out, 'welcome')[0].playerId).toBe('c1');
    expect(of(out, 'snapshot')[0].state.seed).toBe(11);
  });

  it('refuses commands before hello, wrong protocol version, junk and a second player', () => {
    const { send, hello, of, gather } = setup();
    expect(of(send('c1', { t: 'cmd', seq: 1, action: { kind: 'till', x: 0, y: 0 } }), 'error')[0].code).toBe('not-joined');
    expect(of(send('c1', { t: 'hello', v: 999, name: 'A' }), 'error')[0].code).toBe('version');
    expect(of(send('c1', { t: 'bogus' }), 'error')[0].code).toBe('bad-message');
    hello('c1');
    expect(of(hello('c2'), 'error')[0].code).toBe('room-full');
    expect(of(hello('c1'), 'error')[0].code).toBe('bad-message');
  });

  it('answers ping', () => {
    const { send, of, gather } = setup();
    expect(of(send('x', { t: 'ping', n: 7 }), 'pong')[0].n).toBe(7);
  });

  it('a bad action fails the command, not the room', () => {
    const { send, hello, of, gather } = setup();
    hello();
    const r = of(send('c1', { t: 'cmd', seq: 5, action: { kind: 'plant', x: 999, y: 999, crop: 'nope' } }), 'result')[0];
    expect(r.ok).toBe(false);
    expect(r.seq).toBe(5);
    expect(of(send('c1', { t: 'ping', n: 1 }), 'pong')).toHaveLength(1);
  });

  it('plays a farm loop over the protocol and ends in the same state as the offline engine', () => {
    // Spawn on the plot: farming needs the player within reach of the tile. The seed comes with the character (buying is checked elsewhere).
    const seeded = (): VillageState => {
      const v = fresh();
      return { ...v, items: { ...v.items, 'seed:turnip': 1 } };
    };
    const { room, clock, send, hello, of, gather } = setup(1, { spawn: { x: 1, y: 1 }, newState: seeded });
    hello();
    // Offline reference: same actions at the same times through act/advance.
    let ref = seeded();
    const steps: [number, Action][] = [
      [1_000, { kind: 'till', x: 0, y: 0 }],
      [3_000, { kind: 'plant', x: 0, y: 0, crop: 'turnip' }],
      [4_000, { kind: 'water', x: 0, y: 0 }],
    ];
    let last = 0;
    let seq = 0;
    for (const [at, action] of steps) {
      clock.t = at;
      room.tick();
      const out = send('c1', { t: 'cmd', seq: ++seq, action });
      ref = advance(ref, at - last, CONTENT).state;
      last = at;
      const r = act(ref, action, CONTENT);
      expect(of(out, 'result')[0].ok, action.kind).toBe(r.ok);
      if (r.ok) ref = r.state;
    }
    // An hour passes with only ticks, then harvest.
    for (let t = 5_000; t <= 3_600_000; t += 60_000) {
      clock.t = t;
      room.tick();
      ref = advance(ref, t - last, CONTENT).state;
      last = t;
    }
    expect(room.stateOf('c1')).toEqual(ref);
    expect(room.tickCount).toBeGreaterThan(50);
  });

  it('tick sends a snapshot only when state changed', () => {
    const { room, clock, hello, of, gather } = setup();
    hello();
    clock.t = 5_000;
    expect(of(room.tick(), 'snapshot').length).toBeLessThanOrEqual(1);
    const again = room.tick(); // no time passed
    expect(of(again, 'snapshot')).toHaveLength(0);
  });

  it('leave frees the seat', () => {
    const { room, hello, of, gather } = setup();
    hello('c1');
    room.leave('c1');
    expect(of(hello('c2'), 'welcome')).toHaveLength(1);
  });
});


describe('Room with several players', () => {
  const tree = NODES.find((n) => CONTENT.nodeTypes[n.type]?.item === 'res:log')!;
  const at = { spawn: { x: tree.x, y: tree.y }, nodes: NODES };
  const cmd = (seq: number, action: Action) => ({ t: 'cmd', seq, action });

  it('players have their own gold and plots but share one world clock', () => {
    const { room, clock, send, hello, gather } = setup(2, { ...at, spawn: { x: 1, y: 1 } });
    hello('a');
    hello('b');
    clock.t = 10_000;
    send('a', cmd(1, { kind: 'till', x: 0, y: 0 }));
    room.tick();
    expect(room.stateOf('a')!.plots[0].tiles[0].soil).toBe('tilled');
    expect(room.stateOf('b')!.plots[0].tiles[0].soil).toBe('wild');
    expect(room.stateOf('a')!.gameMs).toBe(room.stateOf('b')!.gameMs);
  });

  it('two players cannot both take the last of a shared node: the second finds it gone', () => {
    const { room, clock, send, hello, of, gather } = setup(2, at);
    hello('a');
    hello('b');
    const stockOf = () => room.stateOf('a')!.nodes[tree.id]?.stock ?? CONTENT.nodeTypes[tree.type].stock;
    const total = stockOf();
    expect(total).toBeGreaterThan(1);
    // Player a takes all but one unit.
    let seq = 0;
    while (stockOf() > 1) {
      clock.t += 300; // gathers closer together than this are refused as too fast
      expect(of(gather('a', ++seq, tree.id), 'result')[0].ok).toBe(true);
    }
    clock.t += 300;
    // b takes the last unit, so a's next attempt must fail.
    expect(of(gather('b', 1, tree.id), 'result')[0].ok).toBe(true);
    expect(of(gather('a', ++seq, tree.id), 'result')[0].ok).toBe(false);
    // The totals match what left the node (a bonus can add one extra item per gather).
    const logs = (id: string) => room.stateOf(id)!.items['res:log'] ?? 0;
    expect(logs('a') + logs('b')).toBeGreaterThanOrEqual(total);
    expect(room.stateOf('b')!.nodes[tree.id]?.stock).toBe(0);
  });

  it('a felled tree comes back at a spot the server picks, for every player, with one nodeBack event', () => {
    const picked: Array<{ x: number; y: number }> = [];
    const placeNode = (_s: unknown, _id: string) => {
      const at = { x: tree.x + 1, y: tree.y + 1 };
      picked.push(at);
      return at;
    };
    const { room, clock, send, hello, of, gather } = setup(2, { ...at, placeNode });
    hello('a');
    hello('b');
    let seq = 0;
    while (!room.stateOf('a')!.nodes[tree.id]?.gone) {
      clock.t += 300;
      expect(of(gather('a', ++seq, tree.id), 'result')[0].ok).toBe(true);
    }
    // Not yet due: nothing is placed.
    clock.t += 1000;
    room.tick();
    expect(picked).toHaveLength(0);
    // Past its respawn time the server places it once and tells everyone.
    clock.t += (CONTENT.nodeTypes[tree.type].respawnMinutes! + 2) * 60_000;
    const out = room.tick();
    expect(picked).toHaveLength(1);
    for (const id of ['a', 'b']) {
      const n = room.stateOf(id)!.nodes[tree.id];
      expect(n).toMatchObject({ x: tree.x + 1, y: tree.y + 1, gone: false, place: false });
      expect(out.filter((o) => o.to === id && o.msg.t === 'events').flatMap((o) => (o.msg as { events: Array<{ type: string }> }).events).filter((e) => e.type === 'nodeBack')).toHaveLength(1);
    }
    room.tick();
    expect(picked).toHaveLength(1);
  });

  it('a node is never placed on a land parcel or on a building of a player in the room', () => {
    const kind = Object.keys(CONTENT.building.buildables).find((k) => !CONTENT.building.buildables[k].water)!;
    const free = { x: tree.x + 1, y: tree.y + 1 };
    // Land first: the picker keeps answering with a tile inside a parcel.
    let answer = { x: free.x, y: free.y };
    const parcels = [{ id: 'p', x0: free.x, y0: free.y, w: 2, h: 2 }];
    const store = new MemoryStore();
    const state = fresh();
    store.savePlayer('secretkey10000000000000000000000', { name: 'Farmer', x: tree.x, y: tree.y, savedAtMs: 0, state: { ...state, structures: [{ id: 'struct:1', kind, x: free.x + 5, y: free.y + 5 }] } as never });
    const { room, clock, send, hello, of, gather } = setup(1, { ...at, store, parcels, placeNode: () => answer });
    send('c1', { t: 'hello', v: PROTOCOL_VERSION, name: 'Farmer', resume: 'secretkey10000000000000000000000' });
    let seq = 0;
    while (!room.stateOf('c1')!.nodes[tree.id]?.gone) {
      clock.t += 300;
      expect(of(gather('c1', ++seq, tree.id), 'result')[0].ok).toBe(true);
    }
    clock.t += (CONTENT.nodeTypes[tree.type].respawnMinutes! + 2) * 60_000;
    room.tick();
    expect(room.stateOf('c1')!.nodes[tree.id]).toMatchObject({ gone: true, place: true }); // refused: on a parcel
    answer = { x: free.x + 5, y: free.y + 5 }; // the player's building
    clock.t += 1000;
    room.tick();
    expect(room.stateOf('c1')!.nodes[tree.id]).toMatchObject({ gone: true, place: true });
    answer = { x: free.x + 10, y: free.y + 10 }; // open ground
    clock.t += 1000;
    room.tick();
    expect(room.stateOf('c1')!.nodes[tree.id]).toMatchObject({ gone: false, place: false, x: free.x + 10, y: free.y + 10 });
    void hello;
  });

  it('gathers closer together than the pace limit are refused, and a player who keeps doing it is kicked', () => {
    const { room, clock, send, hello, of, gather } = setup(1, at);
    hello('a');
    clock.t += 1000;
    expect(of(gather('a', 1, tree.id), 'result')[0].ok).toBe(true);
    let seq = 1;
    let kicked: string[] = [];
    for (let i = 0; i < STRIKES_TO_KICK + 2 && !kicked.length; i++) {
      clock.t += 10;
      const r = of(send('a', cmd(++seq, { kind: 'gather', node: tree.id })), 'result')[0];
      expect(r.ok).toBe(false);
      expect((r as { reason?: string }).reason).toBe('Quá nhanh.');
      kicked = room.takeKicked();
    }
    expect(kicked).toEqual(['a']);
  });

  it('a gather after the pace limit is fine again', () => {
    const { clock, send, hello, of, gather } = setup(1, at);
    hello('a');
    clock.t += 1000;
    expect(of(gather('a', 1, tree.id), 'result')[0].ok).toBe(true);
    clock.t += WORK_MIN_GAP_MS.gather;
    expect(of(gather('a', 2, tree.id), 'result')[0].ok).toBe(true); // a fresh job each time
  });

  it('the world is saved at the next tick after a shared change, not only every 30 ticks, and when the last player leaves', () => {
    class CountingStore extends MemoryStore {
      worldSaves = 0;
      override saveWorld(w: Parameters<MemoryStore['saveWorld']>[0]): void {
        this.worldSaves++;
        super.saveWorld(w);
      }
    }
    const store = new CountingStore();
    const { room, clock, send, hello, of, gather } = setup(1, { ...at, store, autosaveEveryTicks: 1000 });
    hello('a');
    clock.t += 1000;
    room.tick();
    const base = store.worldSaves;
    clock.t += 1000;
    expect(of(gather('a', 1, tree.id), 'result')[0].ok).toBe(true);
    expect(store.worldSaves).toBe(base); // not written inside the command
    room.tick();
    expect(store.worldSaves).toBe(base + 1);
    expect(store.world?.nodes[tree.id]?.stock).toBe(CONTENT.nodeTypes[tree.type].stock - 1);
    clock.t += 1000;
    room.tick();
    expect(store.worldSaves).toBe(base + 1); // nothing changed since: nothing written
  });

  it('a gather needs a job and its time: too early, without a start, or on another node is refused', () => {
    const { room, clock, send, hello, of } = setup(1, at);
    hello('a');
    const reason = (out: Outbound[]) => (of(out, 'result')[0] as { reason?: string }).reason;
    clock.t += 1000;
    expect(reason(send('a', cmd(1, { kind: 'gather', node: tree.id })))).toContain('bắt đầu');
    expect(of(send('a', cmd(2, { kind: 'gatherStart', node: tree.id })), 'result')[0].ok).toBe(true);
    clock.t += 500;
    room.tick();
    expect(reason(send('a', cmd(3, { kind: 'gather', node: tree.id })))).toContain('Chưa xong');
    // The refusal did not end the job: it completes once the time has passed.
    clock.t += 4000;
    room.tick();
    expect(of(send('a', cmd(4, { kind: 'gather', node: tree.id })), 'result')[0].ok).toBe(true);
    // One job, one completion.
    clock.t += 1000;
    expect(reason(send('a', cmd(5, { kind: 'gather', node: tree.id })))).toContain('bắt đầu');
  });

  it('cancelling drops the job and nothing is spent or given; walking away does the same', () => {
    const { room, clock, send, hello, of } = setup(1, at);
    hello('a');
    clock.t += 1000;
    const before = room.stateOf('a')!;
    expect(of(send('a', cmd(1, { kind: 'gatherStart', node: tree.id })), 'result')[0].ok).toBe(true);
    expect(of(send('a', cmd(2, { kind: 'gatherCancel' })), 'result')[0].ok).toBe(true);
    clock.t += 5000;
    room.tick();
    expect(of(send('a', cmd(3, { kind: 'gather', node: tree.id })), 'result')[0].ok).toBe(false);
    expect(room.stateOf('a')!.items).toEqual(before.items);
    expect(room.stateOf('a')!.stamina).toBe(before.stamina);
    // Walk away (a step the speed limit allows, far from the node) after starting again.
    clock.t += 1000;
    expect(of(send('a', cmd(4, { kind: 'gatherStart', node: tree.id })), 'result')[0].ok).toBe(true);
    for (let i = 1; i <= 4; i++) {
      clock.t += 1000;
      send('a', { t: 'move', seq: 10 + i, x: tree.x + 2 * i, y: tree.y });
    }
    clock.t += 5000;
    room.tick();
    expect(of(send('a', cmd(20, { kind: 'gather', node: tree.id })), 'result')[0].ok).toBe(false);
  });

  it('someone else finishing first: the slower player is told so and nothing is spent', () => {
    const { room, clock, send, hello, of, gather } = setup(2, at);
    hello('a');
    hello('b');
    // Leave one unit on the node.
    const stockOf = () => room.stateOf('a')!.nodes[tree.id]?.stock ?? CONTENT.nodeTypes[tree.type].stock;
    let seq = 0;
    while (stockOf() > 1) {
      clock.t += 300;
      expect(of(gather('a', ++seq, tree.id), 'result')[0].ok).toBe(true);
    }
    clock.t += 300;
    expect(of(send('a', cmd(100, { kind: 'gatherStart', node: tree.id })), 'result')[0].ok).toBe(true);
    expect(of(send('b', cmd(101, { kind: 'gatherStart', node: tree.id })), 'result')[0].ok).toBe(true);
    clock.t += 4500;
    room.tick();
    const staminaA = room.stateOf('a')!.stamina;
    // b completes first.
    expect(of(send('b', cmd(102, { kind: 'gather', node: tree.id })), 'result')[0].ok).toBe(true);
    const late = of(send('a', cmd(103, { kind: 'gather', node: tree.id })), 'result')[0] as { ok: boolean; reason?: string };
    expect(late.ok).toBe(false);
    expect(late.reason).toBe('Người khác đã lấy trước rồi.');
    expect(room.stateOf('a')!.stamina).toBe(staminaA);
  });

  it('gathering from far away is refused', () => {
    const { send, hello, of, gather } = setup(1, { ...at, spawn: { x: tree.x + 20, y: tree.y } });
    hello('a');
    const r = of(gather('a', 1, tree.id), 'result')[0];
    expect(r.ok).toBe(false);
  });

  it('presenceTick sends positions between world ticks, only when something changed', () => {
    const { clock, send, hello, of, room, gather } = setup(2, { spawn: { x: 10, y: 10 } });
    hello('a');
    hello('b');
    room.presenceTick(); // first view of each other
    expect(room.presenceTick()).toEqual([]);
    clock.t = 200;
    send('b', { t: 'move', seq: 1, x: 11, y: 10 });
    const out = room.presenceTick();
    expect(out.map((o) => o.to)).toEqual(['a']);
    expect(of(out, 'presence')[0].others[0]).toMatchObject({ id: expect.any(String), x: 11, y: 10 });
  });

  it('snapshots and presence carry their wire text, the same as encoding them', () => {
    const { clock, send, hello, room } = setup(2, { spawn: { x: 10, y: 10 } });
    const out = [...hello('a'), ...hello('b')];
    clock.t = 200;
    send('b', { t: 'move', seq: 1, x: 11, y: 10 });
    clock.t = 1200;
    out.push(...room.tick(), ...room.presenceTick());
    const built = out.filter((o) => o.msg.t === 'snapshot' || o.msg.t === 'presence');
    expect(built.some((o) => o.msg.t === 'snapshot')).toBe(true);
    expect(built.some((o) => o.msg.t === 'presence')).toBe(true);
    for (const o of built) expect(encodedText(o.msg)).toBe(encode(o.msg));
    expect(encodedText({ t: 'pong', n: 1 })).toBeUndefined();
  });

  it('talking to a resident needs standing near them', () => {
    const far = setup(1, { spawn: { x: 60, y: 120 } });
    far.hello('a');
    const refused = far.of(far.send('a', cmd(1, { kind: 'talk', npc: 'smith' })), 'result')[0];
    expect(refused.ok).toBe(false);
    const near = setup(1, { spawn: { x: 7, y: 8 } });
    near.hello('a');
    expect(near.of(near.send('a', cmd(1, { kind: 'talk', npc: 'smith' })), 'result')[0].ok).toBe(true);
  });

  it("a resident on their way round what this player built is close enough to talk to", () => {
    // A long wall across the middle of Pell's walk to work: their game sends Pell round it, well off the shared route.
    const open = { ...buildVillage(), openStage: Infinity };
    const pell = CONTENT.residents.find((r) => r.id === 'farmer')!;
    const [home, work] = [pell.places.home, pell.places.work];
    const route = findPath(open, { x: home[0], y: home[1] }, { x: work[0], y: work[1] })!;
    const mid = route[Math.floor(route.length / 2)];
    const [mx, my] = [Math.round(mid.x), Math.round(mid.y)];
    const walk = (x: number, y: number) => walkable(open, x, y) && !(y === my && Math.abs(x - mx) <= 6);
    const blocked = open.blocked.map((row, y) => row.map((_, x) => !walk(x, y)));
    const detour = findPath({ ...open, blocked, gates: [], openStage: Infinity }, { x: home[0], y: home[1] }, { x: work[0], y: work[1] })!;
    const off = (x: number, y: number) => Math.min(...route.map((q) => Math.hypot(q.x - x, q.y - y)));
    const spawn = detour.reduce((a, b) => (off(b.x, b.y) > off(a.x, a.y) ? b : a));
    const talk = (extra: Partial<ConstructorParameters<typeof Room>[0]>) => {
      const r = setup(1, { spawn, ...extra });
      r.hello('a');
      return r.of(r.send('a', cmd(1, { kind: 'talk', npc: 'farmer' })), 'result')[0].ok;
    };
    expect(talk({ mapFor: () => () => walk })).toBe(true);
    // Without the wall on this player's map, Pell never walks there.
    expect(talk({ mapFor: () => () => (x, y) => walkable(open, x, y) })).toBe(false);
    expect(talk({})).toBe(false);
  });

  it('moves are limited by speed and terrain', () => {
    const { clock, send, hello, of, room, gather } = setup(1, { spawn: { x: 10, y: 10 }, walkable: (x, y) => !(x === 12 && y === 10) });
    hello('a');
    clock.t = 1000;
    expect(send('a', { t: 'move', seq: 1, x: 12.4, y: 10 })).toHaveLength(1); // 12.4 rounds to the blocked tile 12
    clock.t = 1000;
    expect(of(send('a', { t: 'move', seq: 2, x: 40, y: 10 }), 'correct')[0]).toMatchObject({ seq: 2, x: 10, y: 10 }); // teleport
    clock.t = 2000;
    expect(send('a', { t: 'move', seq: 3, x: 10, y: 14 })).toHaveLength(0); // 4 tiles in 2 s along open ground, allowed
    expect(room.positionOf('a')).toEqual({ x: 10, y: 14 });
  });

  it('a long silence does not buy a teleport', () => {
    const { clock, send, hello, of, room } = setup(1, { spawn: { x: 10, y: 10 } });
    hello('a');
    clock.t = 60_000; // a minute without a single move
    expect(of(send('a', { t: 'move', seq: 1, x: 100, y: 10 }), 'correct')[0]).toMatchObject({ x: 10, y: 10 });
    expect(room.positionOf('a')).toEqual({ x: 10, y: 10 });
    // What the speed limit allows for the capped window still goes through.
    expect(send('a', { t: 'move', seq: 2, x: 10 + 5.4 * MAX_MOVE_WINDOW_MS / 1000, y: 10 })).toHaveLength(0);
  });

  it('"unstuck" puts a player back at the spawn, and the next step from there is accepted', () => {
    const { clock, send, hello, of, room } = setup(1, { spawn: { x: 10, y: 10 } });
    hello('a');
    clock.t = 3000;
    send('a', { t: 'move', seq: 1, x: 24, y: 10 });
    expect(send('a', { t: 'unstuck' })).toHaveLength(0);
    expect(room.positionOf('a')).toEqual({ x: 10, y: 10 });
    clock.t += 100;
    expect(of(send('a', { t: 'move', seq: 2, x: 10.4, y: 10 }), 'correct')).toHaveLength(0);
  });

  it('follows each player\'s own map, and lets them step out of what was built over them', () => {
    let wall = -1;
    const { clock, send, hello, of, room } = setup(1, { spawn: { x: 10, y: 10 }, mapFor: () => () => (x) => x !== wall });
    hello('a');
    clock.t = 100;
    wall = 10; // the tile they stand on is now solid
    expect(of(send('a', { t: 'move', seq: 1, x: 13, y: 10 }), 'correct')).toHaveLength(0);
    expect(room.positionOf('a')).toEqual({ x: 13, y: 10 });
  });

  it('a roll or a lunge goes through, but a run of them soon runs past what a player can do', () => {
    const { clock, send, hello, of, room } = setup(1, { spawn: { x: 10, y: 10 } });
    hello('a');
    // The first tenth of a second of a 5-tile lunge while walking: about 3.7 tiles, past the walking limit of about 2.
    const refused: number[] = [];
    for (let i = 1; i <= 4; i++) {
      clock.t = i * 100;
      const at = room.positionOf('a')!;
      if (of(send('a', { t: 'move', seq: i, x: at.x + 3.7, y: 10 }), 'correct').length) refused.push(i);
    }
    expect(refused).toEqual([4]);
  });

  it('a short move cannot slip through a wall that a long one could not', () => {
    const { clock, send, hello, of } = setup(1, { spawn: { x: 10, y: 10 }, walkable: (x) => x !== 11 });
    hello('a');
    clock.t = 1000;
    // 1.6 tiles: both ends are open, the tile in between is a wall.
    expect(of(send('a', { t: 'move', seq: 1, x: 11.6, y: 10 }), 'correct')).toHaveLength(1);
  });

  it('a jump cannot skip over a wall, but a normal step along it is fine', () => {
    const { clock, send, hello, of, room } = setup(1, { spawn: { x: 10, y: 10 }, walkable: (x) => x !== 13 });
    hello('a');
    clock.t = 3000;
    expect(of(send('a', { t: 'move', seq: 1, x: 16, y: 10 }), 'correct')).toHaveLength(1); // 6 tiles, wall at x = 13 in between
    expect(send('a', { t: 'move', seq: 2, x: 12, y: 10 })).toHaveLength(0);
    clock.t = 3200;
    expect(send('a', { t: 'move', seq: 3, x: 12.4, y: 10 })).toHaveLength(0);
    expect(room.positionOf('a')).toEqual({ x: 12.4, y: 10 });
  });

  it('players see each other nearby, not far away, and only when it changes', () => {
    const { room, clock, send, hello, of, gather } = setup(3, { spawn: { x: 10, y: 10 } });
    hello('a');
    hello('b');
    hello('c');
    clock.t = 60_000;
    send('c', { t: 'move', seq: 1, x: 10, y: 10 }); // no-op, just refreshes its clock
    let out = room.tick();
    const seen = (to: string) => of(out.filter((o) => o.to === to), 'presence')[0]?.others.map((o) => o.id).sort();
    expect(seen('a')).toEqual(['b', 'c']);
    out = room.tick();
    expect(of(out, 'presence')).toHaveLength(0);
    // c walks far away (in steps the speed limit allows) and drops out of a's view.
    for (let i = 1; i <= 8; i++) {
      clock.t += 10_000;
      send('c', { t: 'move', seq: 1 + i, x: 10 + i * 8, y: 10 });
    }
    out = room.tick();
    expect(seen('a')).toEqual(['b']);
  });

  it('the world keeps its clock running with an empty room', () => {
    const { room, clock, hello, send, gather } = setup(2);
    const before = room.worldState.gameMs;
    clock.t = 30_000;
    room.tick();
    expect(room.worldState.gameMs).toBeGreaterThan(before);
    hello('a');
    void send;
  });

  describe('resume', () => {
    const rig = (maxPlayers = 2) => {
      const store = new MemoryStore();
      const s = setup(maxPlayers, { store });
      const hi = (id: string, key = 'secretkey00000000000000000000000') => s.send(id, { t: 'hello', v: PROTOCOL_VERSION, name: 'Mai', resume: key });
      return { ...s, store, hi };
    };

    it('a returning key gets its field and position back; a new key starts fresh', () => {
      const { hi, send, room, of } = rig();
      expect(of(hi('c1'), 'welcome')[0].resumed).toBeFalsy();
      send('c1', { t: 'move', seq: 1, x: 12.5, y: 14 });
      send('c1', { t: 'cmd', seq: 2, action: { kind: 'till', x: 0, y: 0 } });
      room.leave('c1');
      const out = hi('c2');
      expect(of(out, 'welcome')[0]).toMatchObject({ resumed: true, x: 12.5, y: 14 });
      expect(of(hi('c3', 'otherkey000000000000000000000000'), 'welcome')[0].resumed).toBeFalsy();
    });

    it('keeps the player settings with the character and hands them back on return', () => {
      const { hi, send, room, of } = rig();
      expect(of(hi('c1'), 'welcome')[0].prefs).toBeUndefined();
      send('c1', { t: 'prefs', prefs: { 'starlight-world:hud:goals': '{"x":3,"y":4}' } });
      room.leave('c1');
      expect(of(hi('c2'), 'welcome')[0].prefs).toEqual({ 'starlight-world:hud:goals': '{"x":3,"y":4}' });
      expect(of(hi('c3', 'otherkey000000000000000000000000'), 'welcome')[0].prefs).toBeUndefined();
    });

    it('the same key joining twice takes over from the old connection', () => {
      const { hi, of, room } = rig();
      hi('c1');
      const out = hi('c2');
      expect(of(out, 'welcome')[0].playerId).toBe('c2');
      expect(room.playerCount).toBe(1);
    });

    it('flush persists the world, and autosave keeps players while connected', () => {
      const { hi, room, store } = rig();
      hi('c1');
      room.flush();
      expect(store.world).not.toBeNull();
      expect(store.players.get('secretkey00000000000000000000000')).toBeTruthy();
    });
  });

  describe('combat claims', () => {
    it('refuses a kill claimed from far away, takes a sweep that kills a pack at once, and refuses kills past the pace', () => {
      const { hello, send, room, clock, of } = setup();
      hello();
      // A zone with a big pack, so the spawn stock is not what runs out first.
      const z = CONTENT.combat.zones.reduce((a, q) => (q.max > a.max && !CONTENT.combat.monsters[q.monster].boss ? q : a));
      const [x0, y0] = z.area;
      let seq = 1;
      const kill = () => of(send('c1', { t: 'cmd', seq: seq++, action: { kind: 'defeat', monster: z.monster } }), 'result')[0];
      // At the spawn (far from any zone): refused.
      expect(kill().ok).toBe(false);
      const p = (room as unknown as { players: Map<string, { x: number; y: number }> }).players.get('c1')!;
      p.x = x0;
      p.y = y0;
      // Only 100 ms after the far attempt: it did not use up the pace limit. A sweep kills the whole pack in one frame.
      clock.t += 100;
      const pack = Math.min(z.max, COMBAT_PACE.defeat.burst);
      for (let i = 0; i < pack; i++) expect(kill().ok, `kill ${i + 1} of the sweep`).toBe(true);
      // A script that keeps claiming at once runs dry.
      let refused = 0;
      for (let i = 0; i < 10; i++) if (!kill().ok) refused++;
      expect(refused).toBeGreaterThan(0);
      // After a pause the pace allows kills again.
      clock.t += 1000;
      expect(kill().ok).toBe(true);
    });

    it('refuses chests beyond what the wilds could have offered until more come up', () => {
      const { hello, send, room, clock, of } = setup();
      hello();
      const { max, everySeconds, areas } = CONTENT.combat.chests;
      const a = areas.find((q) => q.weights.wood)!.area;
      // Wood chests come up once the beacon has opened the wilds.
      const r = room as unknown as { world: { beacon: { stage: number } } };
      r.world = { ...r.world, beacon: { ...r.world.beacon, stage: CONTENT.combat.chests.tiers.wood.stage } };
      const p = (room as unknown as { players: Map<string, { x: number; y: number }> }).players.get('c1')!;
      p.x = a[0];
      p.y = a[1];
      let seq = 1;
      const open = () => of(send('c1', { t: 'cmd', seq: seq++, action: { kind: 'openChest', tier: 'wood' } }), 'result')[0];
      const gap = (1000 / COMBAT_PACE.openChest.perSec) + 1;
      for (let i = 0; i < max; i++) {
        clock.t += gap;
        expect(open().ok, `chest ${i + 1}`).toBe(true);
      }
      clock.t += gap;
      expect(open()).toMatchObject({ ok: false });
      // The next chest comes up after the fastest spawn wait.
      clock.t += everySeconds * 0.6 * 1000;
      expect(open().ok).toBe(true);
    });

    it('a volley that lands many bolts in one frame is taken whole', () => {
      const { hello, send, room, clock, of } = setup();
      hello();
      const z = CONTENT.combat.zones.find((q) => !CONTENT.combat.monsters[q.monster].boss)!;
      const p = (room as unknown as { players: Map<string, { x: number; y: number }> }).players.get('c1')!;
      p.x = z.area[0];
      p.y = z.area[1];
      clock.t += 100;
      let seq = 1;
      const hit = () => of(send('c1', { t: 'cmd', seq: seq++, action: { kind: 'hurt', monster: z.monster, guard: 0, mult: 0.01 } }), 'result')[0];
      const results = Array.from({ length: 11 }, hit);
      expect(results.filter((r) => !r.ok)).toEqual([]);
      expect(room.takeKicked()).toEqual([]);
    });

    it('refuses kills beyond what the zone could have spawned until it refills', () => {
      const { hello, send, room, clock, of, gather } = setup();
      hello();
      const z = CONTENT.combat.zones.find((q) => !CONTENT.combat.monsters[q.monster].boss)!;
      const cap = CONTENT.combat.zones.filter((q) => q.monster === z.monster).reduce((a, q) => a + q.max, 0);
      const p = (room as unknown as { players: Map<string, { x: number; y: number }> }).players.get('c1')!;
      p.x = z.area[0];
      p.y = z.area[1];
      let seq = 10;
      const kill = () => {
        clock.t += 900;
        return of(send('c1', { t: 'cmd', seq: seq++, action: { kind: 'defeat', monster: z.monster } }), 'result')[0].ok;
      };
      let won = 0;
      while (kill() && won < cap * 3) won++;
      // The zone starts full, then kills are held to the refill pace, so the run ends.
      expect(won).toBeGreaterThanOrEqual(cap);
      expect(won).toBeLessThan(cap * 3);
      clock.t += z.every * 1000 * 2;
      expect(of(send('c1', { t: 'cmd', seq: seq++, action: { kind: 'defeat', monster: z.monster } }), 'result')[0].ok).toBe(true);
    });
  });
});

describe('chat', () => {
  const join = (h: ReturnType<typeof setup>, id: string, name: string) => h.send(id, { t: 'hello', v: PROTOCOL_VERSION, name });

  it('goes to everyone in the room with the sender named, and is cleaned', () => {
    const h = setup(3);
    join(h, 'a', 'Mai');
    join(h, 'b', 'Lan');
    const out = h.send('a', { t: 'chat', text: '  xin   chào ' });
    const lines = h.of(out, 'chat');
    expect(out.map((o) => o.to).sort()).toEqual(['a', 'b']);
    expect(lines.every((m) => m.id === 'a' && m.name === 'Mai' && m.text === 'xin chào')).toBe(true);
  });

  it('is refused before hello and for empty text', () => {
    const h = setup(2);
    expect(h.of(h.send('x', { t: 'chat', text: 'hi' }), 'error')[0].code).toBe('not-joined');
    join(h, 'a', 'Mai');
    expect(h.of(h.send('a', { t: 'chat', text: '   ' }), 'error')[0].code).toBe('bad-message');
  });

  it('limits the pace: a too-fast line only tells the sender, after the gap it works again', () => {
    const h = setup(2);
    join(h, 'a', 'Mai');
    join(h, 'b', 'Lan');
    expect(h.send('a', { t: 'chat', text: 'một' })).toHaveLength(2);
    const fast = h.send('a', { t: 'chat', text: 'hai' });
    expect(fast).toHaveLength(1);
    expect(fast[0].to).toBe('a');
    expect(h.of(fast, 'chat')[0].id).toBe('');
    h.clock.t += CHAT_MIN_GAP_MS;
    expect(h.send('a', { t: 'chat', text: 'ba' })).toHaveLength(2);
  });

  it('allows at most CHAT_BURST lines in a window', () => {
    const h = setup(2);
    join(h, 'a', 'Mai');
    let said = 0;
    for (let i = 0; i < CHAT_BURST + 3; i++) {
      h.clock.t += CHAT_MIN_GAP_MS;
      const out = h.send('a', { t: 'chat', text: `dòng ${i}` });
      if (h.of(out, 'chat')[0].id === 'a') said++;
    }
    expect(said).toBe(CHAT_BURST);
  });

  it('every village resident can be talked to from each of their places (reach follows where they stand)', () => {
    const failures: string[] = [];
    for (const r of CONTENT.residents.filter((x) => x.places.home[0] < 26)) {
      for (const [place, [px, py]] of Object.entries(r.places)) {
        const { send, hello, of, gather } = setup(1, { spawn: { x: px, y: py + 1 } });
        hello();
        const res = of(send('c1', { t: 'cmd', seq: 1, action: { kind: 'talk', npc: r.id } }), 'result')[0];
        if (!res.ok) failures.push(`${r.id}.${place} (${px},${py}): ${res.reason}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('and is refused from far away', () => {
    const { send, hello, of, gather } = setup(1, { spawn: { x: 12, y: 14 } });
    hello();
    const sera = CONTENT.residents.find((x) => x.id === 'hunter')!;
    expect(sera.places.home[1]).toBeGreaterThan(26);
    expect(of(send('c1', { t: 'cmd', seq: 1, action: { kind: 'talk', npc: 'hunter' } }), 'result')[0].ok).toBe(false);
  });
});

describe('work reach', () => {
  it('farming, fishing and workshop actions are refused from far away and accepted next to the thing', () => {
    const near = setup(1, { spawn: { x: 1, y: 1 } });
    near.hello();
    expect(near.of(near.send('c1', { t: 'cmd', seq: 1, action: { kind: 'till', x: 0, y: 0 } }), 'result')[0].ok).toBe(true);
    const far = setup(1, { spawn: { x: 30, y: 30 } });
    far.hello();
    const till = far.of(far.send('c1', { t: 'cmd', seq: 1, action: { kind: 'till', x: 0, y: 0 } }), 'result')[0];
    expect(till.ok).toBe(false);
    expect(till).toMatchObject({ reason: 'Đứng gần ô đất hơn.' });
    const fish = far.of(far.send('c1', { t: 'cmd', seq: 2, action: { kind: 'fish', pond: 'pond-1', perfect: false } }), 'result')[0];
    expect(fish).toMatchObject({ ok: false, reason: 'Đứng gần ao hơn để câu.' });
    const forge = far.of(far.send('c1', { t: 'cmd', seq: 3, action: { kind: 'collect', station: 'forge' } }), 'result')[0];
    expect(forge).toMatchObject({ ok: false, reason: 'Đứng gần xưởng hơn.' });
  });
});
