import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { splitState } from '@starlight/sim/stateSplit';
import { newVillage } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { MemoryStore, Room, type Outbound } from './index';

const NODES = buildVillage().nodes;
const PARCELS = [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }];
const fresh = () => newVillage(CONTENT, PARCELS, 11, 0, NODES);

function setup(extra: Partial<ConstructorParameters<typeof Room>[0]> = {}) {
  const clock = { t: 0 };
  const store = new MemoryStore();
  const room = new Room({ content: CONTENT, newState: fresh, now: () => clock.t, maxPlayers: 4, store, resetWarningMs: 10_000, nodes: NODES, spawn: { x: 12, y: 14 }, ...extra });
  const send = (id: string, m: unknown) => room.receive(id, JSON.stringify(m));
  const of = <T extends ServerMessage['t']>(out: Outbound[], t: T) => out.filter((o) => o.msg.t === t).map((o) => ({ to: o.to, msg: o.msg as Extract<ServerMessage, { t: T }> }));
  const join = (id: string, name: string, key: string, host = false) => {
    if (host) room.markHost(id);
    return send(id, { t: 'hello', v: PROTOCOL_VERSION, name, resume: key });
  };
  const reset = (id: string, scope: 'world' | 'all' = 'world', confirm = 'RESET') => send(id, { t: 'admin', op: 'reset', scope, confirm });
  /** Dig a tile on the player's own farm so their character differs from a new one. */
  const till = (id: string) => send(id, { t: 'cmd', seq: 1, action: { kind: 'till', x: 1, y: 1 } });
  const mine = (id: string) => JSON.stringify(splitState(room.stateOf(id)!).player.plots);
  return { room, clock, store, send, of, join, reset, till, mine };
}

describe('host reset', () => {
  it('only the host may reset or cancel; the welcome says who the host is', () => {
    const { join, reset, of, send } = setup();
    expect(of(join('h', 'Host', 'hostkey0000000000000000000000000', true), 'welcome')[0].msg.host).toBe(true);
    expect(of(join('g', 'Guest', 'guestkey000000000000000000000000'), 'welcome')[0].msg.host).toBeUndefined();
    expect(of(reset('g'), 'error')[0].msg.code).toBe('forbidden');
    expect(of(send('g', { t: 'admin', op: 'cancelReset' }), 'error')[0].msg.code).toBe('forbidden');
  });

  it('needs the confirm word and refuses a second reset while one is pending', () => {
    const { join, reset, of, room } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    expect(of(reset('h', 'world', 'yes'), 'error')[0].msg.code).toBe('bad-message');
    expect(room.pendingReset).toBeNull();
    expect(of(reset('h'), 'reset')).toHaveLength(1);
    expect(of(reset('h'), 'error')[0].msg.message).toContain('chờ');
  });

  it('warns everyone, waits, and does nothing before the time is up', () => {
    const { join, reset, of, room, clock } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    join('g', 'Guest', 'guestkey000000000000000000000000');
    const warn = of(reset('h', 'all'), 'reset');
    expect(warn.map((w) => w.to).sort()).toEqual(['g', 'h']);
    expect(warn[0].msg).toMatchObject({ phase: 'countdown', scope: 'all', inMs: 10_000, by: 'Host' });
    clock.t = 9_000;
    expect(of(room.tick(), 'reset')).toHaveLength(0);
    clock.t = 10_000;
    const done = of(room.tick(), 'reset');
    expect(done.map((d) => d.msg.phase)).toEqual(['done', 'done']);
    expect(room.pendingReset).toBeNull();
  });

  it('the host can cancel during the countdown and nothing is wiped', () => {
    const { join, reset, of, room, clock, send, till, mine } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    till('h');
    const before = mine('h');
    reset('h', 'all');
    const c = of(send('h', { t: 'admin', op: 'cancelReset' }), 'reset');
    expect(c[0].msg.phase).toBe('cancelled');
    clock.t = 60_000;
    expect(of(room.tick(), 'reset')).toHaveLength(0);
    expect(mine('h')).toBe(before);
  });

  it('a late joiner is told about the countdown', () => {
    const { join, reset, of, clock } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    reset('h');
    clock.t = 4_000;
    const r = of(join('g', 'Guest', 'guestkey000000000000000000000000'), 'reset');
    expect(r[0].msg).toMatchObject({ phase: 'countdown', inMs: 6_000 });
  });

  it('scope world: backs up, restarts the shared clock, keeps every character', () => {
    const { join, reset, till, mine, room, clock, store, of } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    join('g', 'Guest', 'guestkey000000000000000000000000');
    till('g');
    const kept = mine('g');
    expect(kept).not.toBe(JSON.stringify(splitState(fresh()).player.plots));
    clock.t = 5_000;
    room.tick();
    expect(room.worldState.gameMs).toBeGreaterThan(0);
    reset('h', 'world');
    clock.t = 20_000;
    const out = of(room.tick(), 'reset');
    expect(store.backups).toHaveLength(1);
    expect(store.backups[0].players.size).toBe(2);
    expect(room.worldState.gameMs).toBeLessThan(10_000);
    expect(mine('g')).toBe(kept);
    expect(store.loadPlayer('guestkey000000000000000000000000')).not.toBeNull();
    // Only the host is told the backup's name.
    expect(out.find((o) => o.to === 'h')!.msg).toMatchObject({ phase: 'done', backup: 'backup-1' });
    expect((out.find((o) => o.to === 'g')!.msg as { backup?: string }).backup).toBeUndefined();
  });

  it('scope all: online and saved characters start over, everyone goes to the spawn', () => {
    const { join, reset, till, mine, room, clock, store, send, of } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    join('g', 'Guest', 'guestkey000000000000000000000000');
    till('g');
    send('g', { t: 'move', seq: 2, x: 12.5, y: 14 });
    room.leave('g'); // a saved player who is offline
    join('g2', 'Guest', 'guestkey000000000000000000000000');
    till('g2');
    reset('h', 'all');
    clock.t = 20_000;
    const out = room.tick();
    expect(store.backups[0].players.get('guestkey000000000000000000000000')).toBeDefined(); // the old data is in the backup
    expect(mine('g2')).toBe(JSON.stringify(splitState(fresh()).player.plots));
    expect(room.positionOf('g2')).toEqual({ x: 12, y: 14 });
    expect(of(out, 'correct').map((c) => c.to).sort()).toEqual(['g2', 'h']);
    expect(of(out, 'snapshot').length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(store.loadPlayer('guestkey000000000000000000000000')!.state.plots)).toBe(JSON.stringify(splitState(fresh()).player.plots)); // what is saved now is the new character
    // A character saved while offline is gone too.
    const { room: r2, store: s2, join: j2, reset: rs2, clock: c2 } = setup();
    j2('h', 'Host', 'hostkey0000000000000000000000000', true);
    s2.savePlayer('offlinekey1234', { name: 'Off', x: 1, y: 1, savedAtMs: 0, state: splitState(fresh()).player });
    rs2('h', 'all');
    c2.t = 20_000;
    r2.tick();
    expect(s2.loadPlayer('offlinekey1234')).toBeNull();
  });

  it('a failed backup calls the reset off and wipes nothing', () => {
    const { join, reset, till, mine, room, clock, store, of } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    till('h');
    const before = mine('h');
    store.backup = () => { throw new Error('disk full'); };
    reset('h', 'all');
    clock.t = 20_000;
    const out = room.tick();
    expect(of(out, 'error')[0]).toMatchObject({ to: 'h', msg: { code: 'internal' } });
    expect(of(out, 'reset')[0].msg.phase).toBe('cancelled');
    expect(mine('h')).toBe(before);
    expect(room.pendingReset).toBeNull();
  });

  it('a reset nobody can be warned about is dropped when the room empties', () => {
    const { join, reset, room } = setup();
    join('h', 'Host', 'hostkey0000000000000000000000000', true);
    reset('h');
    room.leave('h');
    expect(room.pendingReset).toBeNull();
  });
});
