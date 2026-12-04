/**
 * One game room: the authoritative owner of a world and its players.
 * Transport-agnostic: callers feed it parsed messages and a clock, and send
 * whatever it returns. No sockets, timers or Node APIs in here, so the same
 * code runs under a WebSocket server, inside a test, or embedded elsewhere.
 *
 * Time model: the world and every player advance only on `tick()`, all by the
 * same elapsed time, so the state is a function of the tick sequence and the
 * commands in between. A command sees the state as of the last tick.
 *
 * Shared vs own: one `WorldState` (clock, resource nodes, market, beacon) and a
 * `PlayerState` per player. Commands run one at a time, so two players taking
 * the same tree are ordered by arrival: the second finds it empty.
 */
import type { Content } from '@starlight/content/content';
import { anchorFor, isInReach } from '@starlight/sim/anchors';
import { COMMAND_KINDS, PROTOCOL_VERSION, parseClientMessage, type ClientMessage, type PlayerView, type ServerMessage } from '@starlight/net-protocol';
import { mergeState, splitState, type PlayerState, type WorldState } from '@starlight/sim/stateSplit';
import { act, advance, type NodeSpot, type VillageState } from '@starlight/sim/village';

/** Fastest a player may travel, tiles per second (the client's MAX_SPEED is 5.4). */
export const MAX_MOVE_SPEED = 5.4;
/** Slack for network jitter and timer granularity, in tiles. */
const MOVE_SLACK = 1.5;
/** How close to a node a player must be to gather from it, in tiles. */
export const GATHER_RANGE = 2.5;
/** Other players farther away than this are not sent, in tiles. */
export const VIEW_RADIUS = 30;

export interface RoomOptions {
  content: Content;
  /** A fresh state for a new player (the caller owns seed, parcels and nodes). */
  newState: () => VillageState;
  /** Real time in ms (injected so tests and replays control it). */
  now: () => number;
  /** How often `tick` is meant to be called, reported to clients. */
  tickMs?: number;
  /** Players allowed in the room. */
  maxPlayers?: number;
  /** Where gatherable nodes stand, to check that a gatherer is close. */
  nodes?: NodeSpot[];
  /** Terrain check for moves (tile coordinates). Default: everything walkable. */
  walkable?: (tx: number, ty: number) => boolean;
  /** Where a new player appears. */
  spawn?: { x: number; y: number };
}

export type Outbound = { to: string; msg: ServerMessage };

interface Player {
  id: string;
  name: string;
  state: PlayerState;
  x: number;
  y: number;
  lastMoveMs: number;
  /** JSON of the last state / presence sent, to skip identical messages. */
  lastSent: string;
  lastPresence: string;
}

export class Room {
  private world: WorldState;
  /** Player part used to step the world clock when nobody is online. */
  private readonly template: PlayerState;
  private players = new Map<string, Player>();
  private nodeSpots: Map<string, NodeSpot>;
  private lastTickMs: number;
  private tickNo = 0;
  readonly tickMs: number;
  readonly maxPlayers: number;

  constructor(private opts: RoomOptions) {
    this.tickMs = opts.tickMs ?? 1000;
    this.maxPlayers = opts.maxPlayers ?? 4;
    const seed = splitState(opts.newState());
    this.world = seed.world;
    this.template = seed.player;
    this.nodeSpots = new Map((opts.nodes ?? []).map((n) => [n.id, n]));
    this.lastTickMs = opts.now();
  }

  get playerCount(): number {
    return this.players.size;
  }

  get tickCount(): number {
    return this.tickNo;
  }

  /** The player's current full state (for saving and tests). */
  stateOf(id: string): VillageState | null {
    const p = this.players.get(id);
    return p ? mergeState(this.world, p.state) : null;
  }

  positionOf(id: string): { x: number; y: number } | null {
    const p = this.players.get(id);
    return p ? { x: p.x, y: p.y } : null;
  }

  /** The shared world (clock, nodes, market). */
  get worldState(): WorldState {
    return this.world;
  }

  /** A connection id is gone: drop the player. (Persistence hooks in here later.) */
  leave(id: string): void {
    this.players.delete(id);
  }

  /** Handle one raw message from connection `id`. */
  receive(id: string, raw: unknown): Outbound[] {
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) return [this.err(id, 'bad-message', parsed.message)];
    return this.handle(id, parsed.msg);
  }

  private handle(id: string, msg: ClientMessage): Outbound[] {
    if (msg.t === 'ping') return [{ to: id, msg: { t: 'pong', n: msg.n } }];
    if (msg.t === 'hello') return this.join(id, msg.v, msg.name);
    const p = this.players.get(id);
    if (!p) return [this.err(id, 'not-joined', 'send hello first')];
    if (msg.t === 'move') return this.move(p, msg.seq, msg.x, msg.y);
    return this.command(p, msg.seq, msg.action);
  }

  private join(id: string, v: number, name: string): Outbound[] {
    if (this.players.has(id)) return [this.err(id, 'bad-message', 'already joined')];
    if (v !== PROTOCOL_VERSION) return [this.err(id, 'version', `server speaks protocol ${PROTOCOL_VERSION}, client sent ${v}`)];
    if (this.players.size >= this.maxPlayers) return [this.err(id, 'room-full', 'room is full')];
    const spawn = this.opts.spawn ?? { x: 12, y: 14 };
    const player: Player = {
      id, name, state: splitState(this.opts.newState()).player, x: spawn.x, y: spawn.y, lastMoveMs: this.opts.now(), lastSent: '', lastPresence: '',
    };
    this.players.set(id, player);
    return [{ to: id, msg: { t: 'welcome', v: PROTOCOL_VERSION, playerId: id, tickMs: this.tickMs } }, this.snapshot(player)];
  }

  private move(p: Player, seq: number, x: number, y: number): Outbound[] {
    const now = this.opts.now();
    const dt = Math.max(0, now - p.lastMoveMs) / 1000;
    const reach = MAX_MOVE_SPEED * dt + MOVE_SLACK;
    const walk = this.opts.walkable;
    if (Math.hypot(x - p.x, y - p.y) > reach || (walk && !walk(Math.round(x), Math.round(y)))) {
      return [{ to: p.id, msg: { t: 'correct', seq, x: p.x, y: p.y } }];
    }
    p.x = x;
    p.y = y;
    p.lastMoveMs = now;
    return [];
  }

  private command(p: Player, seq: number, action: Parameters<typeof act>[1]): Outbound[] {
    if (!(COMMAND_KINDS as readonly string[]).includes(action.kind)) return [this.err(p.id, 'forbidden', 'command not allowed')];
    const fail = (reason: string): Outbound[] => [{ to: p.id, msg: { t: 'result', seq, ok: false, reason } }];
    if (action.kind === 'gather') {
      const spot = this.nodeSpots.get(action.node);
      if (!spot) return fail('Không có gì để khai thác ở đây.');
      if (Math.hypot(spot.x - p.x, spot.y - p.y) > GATHER_RANGE) return fail('Đứng gần hơn để khai thác.');
    }
    if (!isInReach(anchorFor(action, this.opts.content), p.x, p.y)) return fail('Đứng gần hơn để nói chuyện hoặc giao dịch.');
    let r: ReturnType<typeof act>;
    try {
      r = act(mergeState(this.world, p.state), action, this.opts.content);
    } catch {
      // A malformed action must never take the room down.
      return fail('invalid action');
    }
    if (!r.ok) return fail(r.reason);
    this.store(p, r.state);
    return [{ to: p.id, msg: { t: 'result', seq, ok: true, events: r.events } }, this.snapshot(p)];
  }

  /**
   * Advance time for the world and every player to `now`. Every player is
   * stepped from the same world snapshot; the world itself is stepped once,
   * from a template player, so it keeps moving with an empty room and does not
   * depend on who is online.
   */
  tick(): Outbound[] {
    this.tickNo++;
    const now = this.opts.now();
    const dt = now - this.lastTickMs;
    const out: Outbound[] = [];
    if (dt > 0) {
      this.lastTickMs = now;
      const { content } = this.opts;
      const w0 = this.world;
      const players = [...this.players.values()];
      for (const p of players) {
        const r = advance(mergeState(w0, p.state), dt, content);
        p.state = splitState(r.state).player;
        if (r.events.length) out.push({ to: p.id, msg: { t: 'events', tick: this.tickNo, events: r.events } });
      }
      this.world = splitState(advance(mergeState(w0, this.template), dt, content).state).world;
    }
    for (const p of this.players.values()) {
      const snap = this.snapshot(p, true);
      if (snap) out.push(snap);
      const pres = this.presence(p);
      if (pres) out.push(pres);
    }
    return out;
  }

  /**
   * Who is where, between ticks. The world ticks about once a second, but
   * players need to see each other move smoothly, so the host calls this a
   * few times a second. Sends only to players whose view changed.
   */
  presenceTick(): Outbound[] {
    const out: Outbound[] = [];
    for (const p of this.players.values()) {
      const pres = this.presence(p);
      if (pres) out.push(pres);
    }
    return out;
  }

  private store(p: Player, s: VillageState): void {
    const { world, player } = splitState(s);
    this.world = world;
    p.state = player;
  }

  private presence(p: Player): Outbound | null {
    const others: PlayerView[] = [];
    for (const q of this.players.values()) {
      if (q === p) continue;
      if (Math.hypot(q.x - p.x, q.y - p.y) <= VIEW_RADIUS) others.push({ id: q.id, name: q.name, x: round2(q.x), y: round2(q.y) });
    }
    const json = JSON.stringify(others);
    if (json === p.lastPresence) return null;
    p.lastPresence = json;
    return { to: p.id, msg: { t: 'presence', tick: this.tickNo, others } };
  }

  private snapshot(p: Player): Outbound;
  private snapshot(p: Player, onlyIfChanged: true): Outbound | null;
  private snapshot(p: Player, onlyIfChanged = false): Outbound | null {
    const state = mergeState(this.world, p.state);
    const json = JSON.stringify(state);
    if (onlyIfChanged && json === p.lastSent) return null;
    p.lastSent = json;
    return { to: p.id, msg: { t: 'snapshot', tick: this.tickNo, state } };
  }

  private err(to: string, code: Extract<ServerMessage, { t: 'error' }>['code'], message: string): Outbound {
    return { to, msg: { t: 'error', code, message } };
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
