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
import { COMMAND_KINDS, PROTOCOL_VERSION, RESET_CONFIRM_WORD, RESET_WARNING_MS, parseClientMessage, type ResetScope, type ClientMessage, type PlayerView, type Prefs, type ServerMessage } from '@starlight/net-protocol';
import { dayMs } from '@starlight/sim/clock';
import { applyWaitScales, DEFAULT_TUNING, isTuned, type Tuning } from '@starlight/sim/tuning';
import { mergeState, splitState, type PlayerState, type WorldState } from '@starlight/sim/stateSplit';
import { footprint } from '@starlight/sim/building';
import { act, advance, placePlots, type NodeSpot, type ParcelSpot, type VillageEvent, type VillageState } from '@starlight/sim/village';
import type { RoomStore } from './store';
import { available, chestsAvailable, takeChest, takeOne, type ChestStock, type Stock } from './spawnStock';
import { InterestGrid, presenceDeltaFor, presenceListFor, PresenceView, VIEW_LEAVE_RADIUS, type Member } from './presence';
import { joinParts, partsOf, StateStream, type Part } from './stateStream';

export { VIEW_LEAVE_RADIUS, VIEW_RADIUS } from './presence';

/** Fastest a player may travel, tiles per second (the client's MAX_SPEED is 5.4). */
export const MAX_MOVE_SPEED = 5.4;
/** Slack for network jitter and timer granularity, in tiles. */
const MOVE_SLACK = 1.5;
/** The most time a move may be credited with since the last accepted one, in ms. Without a cap a player who stays silent for a minute could jump 300 tiles. */
export const MAX_MOVE_WINDOW_MS = 3000;
/**
 * A move longer than this (tiles) is checked tile by tile along the way, so a wall cannot be skipped.
 * A move of at most one tile cannot get past a whole tile, so only its end tile is checked; that also spares
 * a normal step that cuts a corner.
 */
export const PATH_CHECK_FROM = 1;
/**
 * Extra tiles a player may cover beyond the walking limit, for a roll, a lunge or a dash (the longest, a
 * 5-tile lunge, runs about 1.7 tiles past the limit in its first tenth of a second). Spent on such moves and
 * refilled at MOVE_BURST_REFILL tiles per second, so a burst goes through but a script cannot keep running fast.
 */
export const MOVE_BURST_TILES = 6;
/** Tiles per second the burst allowance refills: about one roll every two seconds. */
export const MOVE_BURST_REFILL = 1.5;
/** Distance between the tiles sampled along a long jump, in tiles. */
const PATH_STEP = 0.5;
/** How close to a node a player must be to gather from it, in tiles. */
export const GATHER_RANGE = 2.5;

/** What a refused reach says: the action decides whether it is a person, a plot, a pond or a workshop that is too far. */
function reachMessage(kind: string): string {
  if (kind === 'till' || kind === 'plant' || kind === 'fertilize' || kind === 'water' || kind === 'harvest') return 'Đứng gần ô đất hơn.';
  if (kind === 'fish' || kind === 'autoFishStart') return 'Đứng gần ao hơn để câu.';
  if (kind === 'queue' || kind === 'collect' || kind === 'upgradeStation') return 'Đứng gần xưởng hơn.';
  return 'Đứng gần hơn để nói chuyện hoặc giao dịch.';
}
/**
 * How fast one player may claim each combat result: `burst` claims at once, then `perSec` more each second.
 * A sweep kills several monsters in one frame and a volley lands several bolts together, so a fixed gap between two
 * claims refused real play; the long-run pace is what tells a script from a hand. Defeat keeps its old pace of one per
 * 800 ms (and the spawn stock still caps kills per zone); a burst of 6 covers the biggest pack a sweep can catch.
 * Hurt allows a whole volley (up to 11 bolts) to land. A chest stays at one per 1.5 s.
 */
export const COMBAT_PACE: Record<string, { burst: number; perSec: number }> = {
  defeat: { burst: 6, perSec: 1.25 },
  hurt: { burst: 12, perSec: 4 },
  openChest: { burst: 1, perSec: 1 / 1.5 },
};
/** Fewest ms between two gathers or two casts from one player: faster is a script, not a hand. */
export const WORK_MIN_GAP_MS: Record<string, number> = { gather: 250, gatherStart: 250, fish: 1000 };
/** A gather completes only after this share of the job's length has passed on the server's own clock (the rest is network slack). */
export const GATHER_TIME_SHARE = 0.9;
/** ...minus this many ms, for timer granularity. */
export const GATHER_TIME_SLACK_MS = 150;
/** A fish catch only counts as `perfect` when this long has passed since the last cast (a real minigame takes longer). */
export const PERFECT_FISH_MIN_MS = 2500;
/** A player refused as too fast this many times within STRIKE_WINDOW_MS is disconnected. */
export const STRIKES_TO_KICK = 12;
export const STRIKE_WINDOW_MS = 30_000;
/** Commands that change the shared world (nodes, market, buildings): it is saved at the next tick after one of them. */
const SHARED_KINDS = new Set(['gather', 'buy', 'sell', 'build', 'demolish', 'fillPond', 'deliver', 'turnin']);
/** Chat pace per player: at least this many ms between lines, and at most CHAT_BURST lines in CHAT_WINDOW_MS. */
export const CHAT_MIN_GAP_MS = 500;
export const CHAT_BURST = 8;
export const CHAT_WINDOW_MS = 10_000;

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
  /** A terrain check that follows one player's village (gates, bridges, pens, felled trees). Made once per player; wins over `walkable`. */
  mapFor?: () => (state: VillageState) => (tx: number, ty: number) => boolean;
  /** Where a node that is due back (`place: true`) comes back: the server places it, clients never do. Null when there is no free spot yet. */
  placeNode?: (state: VillageState, id: string, occupied: ReadonlySet<string>) => { x: number; y: number } | null;
  /** Every land parcel on the map: a node never comes back on one, whoever rents it (also players who are not online). */
  parcels?: ParcelSpot[];
  /** Where a new player appears. */
  spawn?: { x: number; y: number };
  /** Keeps players and the world between connections and restarts. Without it a dropped player is gone. */
  store?: RoomStore;
  /** Save changed players and the world every this many ticks (default 30). */
  autosaveEveryTicks?: number;
  /** Warning before a host reset happens, in ms (default RESET_WARNING_MS). */
  resetWarningMs?: number;
}

export type Outbound = { to: string; msg: ServerMessage };

/** Messages whose JSON text the room already built while checking for changes (snapshots, presence). */
const preEncoded = new WeakMap<ServerMessage, string>();
/** The wire text of `msg` when the room already built it, so the transport does not stringify the same state twice. Equal to `encode(msg)`. */
export const encodedText = (msg: ServerMessage): string | undefined => preEncoded.get(msg);

/** How far a hero steps to get out of something built over them (matches `escapeSpot` in the game). */
const ESCAPE_REACH = 8;

interface Player extends Member {
  id: string;
  /** This player's own map, see `RoomOptions.mapFor`. */
  map?: ReturnType<NonNullable<RoomOptions['mapFor']>>;
  name: string;
  state: PlayerState;
  x: number;
  y: number;
  lastMoveMs: number;
  /** Burst allowance left (tiles) and when it was last spent (ms), see MOVE_BURST_TILES. Unset: full. */
  burst?: number;
  burstAt?: number;
  /** The state messages sent to this connection so far, to skip identical ones and to send only what changed. */
  stream: StateStream;
  /** The player's secret from `hello.resume`; players without one are never saved. */
  key?: string;
  /** JSON of what was last saved, to skip identical saves. */
  lastSaved: string;
  /** When each gather or cast was last accepted (ms), for WORK_MIN_GAP_MS. */
  lastCombat: Record<string, number>;
  /** Combat claims left in each burst (see COMBAT_PACE) and when it was last counted (ms). Unset: full. */
  pace?: Record<string, { left: number; at: number }>;
  /** The timed gather job in progress, with the server's own start time (never the client's). */
  job?: { node: string; startedAt: number; durMs: number } | null;
  /** Monsters the world could have spawned for this player, see spawnStock. */
  stock: Stock;
  /** Chests the wilds could have offered this player, see spawnStock. */
  chests: ChestStock;
  /** The player's own settings (HUD places, zoom), kept with the character. */
  prefs: Prefs;
  /** When this player's recent chat lines were accepted (ms), for the chat pace limit. */
  chatTimes?: number[];
  /** When this player was last refused as too fast (ms), toward STRIKES_TO_KICK. */
  strikes?: number[];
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
    // A world from an earlier run goes on where it left off (unless the rules changed shape).
    const kept = opts.store?.loadWorld() ?? null;
    this.world = kept && kept.v === seed.world.v ? kept : seed.world;
    this.template = seed.player;
    // A node that came back at a new spot in an earlier run stands there, not at its home.
    this.nodeSpots = new Map((opts.nodes ?? []).map((n) => {
      const at = this.world.nodes[n.id];
      return [n.id, at && at.x !== undefined && at.y !== undefined && !at.gone ? { ...n, x: at.x, y: at.y } : n];
    }));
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
    const p = this.players.get(id);
    if (p) this.save(p);
    this.players.delete(id);
    this.hosts.delete(id);
    if (!this.players.size) {
      this.saveWorld();
      this.reset = null; // nobody left to warn: a reset nobody could have been told about does not happen
    }
  }

  /** Write everyone and the world to the store (call before shutting down). */
  flush(): void {
    for (const p of this.players.values()) this.save(p);
    this.saveWorld();
  }

  /** A command changed something everyone shares: the world is written at the next tick, not 30 ticks later. */
  private worldDirty = false;
  private lastWorldSaved = '';
  private saveWorld(): void {
    const store = this.opts.store;
    if (!store) return;
    const json = JSON.stringify(this.world);
    if (json === this.lastWorldSaved) return;
    this.lastWorldSaved = json;
    try {
      store.saveWorld(this.world);
    } catch (e) {
      console.error('could not save the world:', e);
    }
  }

  private save(p: Player): void {
    const store = this.opts.store;
    if (!store || !p.key) return;
    const stored = { name: p.name, x: p.x, y: p.y, savedAtMs: this.opts.now(), state: p.state, prefs: p.prefs };
    const json = JSON.stringify({ x: p.x, y: p.y, state: p.state, prefs: p.prefs });
    if (json === p.lastSaved) return;
    p.lastSaved = json;
    try {
      store.savePlayer(p.key, stored);
    } catch (e) {
      console.error('could not save a player:', e);
    }
  }

  /** Handle one raw message from connection `id`. */
  receive(id: string, raw: unknown): Outbound[] {
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) return [this.err(id, 'bad-message', parsed.message)];
    return this.handle(id, parsed.msg);
  }

  private handle(id: string, msg: ClientMessage): Outbound[] {
    if (msg.t === 'ping') return [{ to: id, msg: { t: 'pong', n: msg.n } }];
    if (msg.t === 'hello') return this.join(id, msg.v, msg.name, msg.resume, msg.caps?.includes('delta') ?? false);
    const p = this.players.get(id);
    if (!p) return [this.err(id, 'not-joined', 'send hello first')];
    if (msg.t === 'resync') {
      p.stream.restart();
      return [this.snapshot(p)];
    }
    if (msg.t === 'prefs') {
      p.prefs = msg.prefs;
      return [];
    }
    if (msg.t === 'chat') return this.chat(p, msg.text);
    if (msg.t === 'admin') return this.admin(p, msg);
    if (msg.t === 'move') return this.move(p, msg.seq, msg.x, msg.y);
    if (msg.t === 'unstuck') {
      this.sendHome(p);
      return [];
    }
    return this.command(p, msg.seq, msg.action);
  }

  /** A line of chat goes to everyone in the room, the sender included. Too fast and only the sender hears about it (id "" is the game itself). */
  private chat(p: Player, text: string): Outbound[] {
    const now = this.opts.now();
    const recent = (p.chatTimes ?? []).filter((t) => now - t < CHAT_WINDOW_MS);
    const last = recent[recent.length - 1];
    if ((last !== undefined && now - last < CHAT_MIN_GAP_MS) || recent.length >= CHAT_BURST) {
      p.chatTimes = recent;
      return [{ to: p.id, msg: { t: 'chat', id: '', name: '', text: 'Bạn nhắn quá nhanh, chờ một chút nhé.' } }];
    }
    p.chatTimes = [...recent, now];
    return [...this.players.keys()].map((to) => ({ to, msg: { t: 'chat', id: p.id, name: p.name, text } }) satisfies Outbound);
  }

  private join(id: string, v: number, name: string, resume: string | undefined, delta: boolean): Outbound[] {
    if (this.players.has(id)) return [this.err(id, 'bad-message', 'already joined')];
    if (v !== PROTOCOL_VERSION) return [this.err(id, 'version', `server speaks protocol ${PROTOCOL_VERSION}, client sent ${v}`)];
    const out: Outbound[] = [];
    const key = this.opts.store ? resume : undefined;
    // The same player signing in again (a new tab, or a connection we have not noticed is dead) takes over.
    if (key) {
      for (const q of [...this.players.values()]) {
        if (q.key !== key) continue;
        this.save(q);
        this.players.delete(q.id);
        out.push(this.err(q.id, 'forbidden', 'Người chơi này vừa đăng nhập ở nơi khác.'));
      }
    }
    if (this.players.size >= this.maxPlayers) return [...out, this.err(id, 'room-full', 'room is full')];
    const spawn = this.opts.spawn ?? { x: 12, y: 14 };
    const now = this.opts.now();
    const fresh = splitState(this.opts.newState()).player;
    let state = fresh;
    let x = spawn.x;
    let y = spawn.y;
    let resumed = false;
    const loaded = key ? this.opts.store!.loadPlayer(key) : null;
    // Only the player's own part is taken from a save: a save holding world keys (market, nodes…) must never overwrite the shared world.
    const stored = loaded ? { ...loaded, state: splitState(loaded.state as unknown as VillageState).player } : null;
    if (stored && mergeState(this.world, stored.state).v === mergeState(this.world, fresh).v) {
      // Catch the player up on the time they were away, the way offline progress works.
      // Same rules as the offline game: capped, and counted as rest. The clock starts that far back, so it ends at the world's own
      // time: seasons (and rent) are never played into the future.
      const away = Math.min(Math.max(0, now - stored.savedAtMs), this.opts.content.rules.time.offlineCapHours * 3600_000, this.world.gameMs);
      try {
        state = away > 0 ? splitState(advance({ ...mergeState(this.world, stored.state), gameMs: this.world.gameMs - away }, away, this.opts.content, { away: true }).state).player : stored.state;
      } catch {
        state = stored.state;
      }
      // A plot the map has moved since the save stands at its new spot, crops and all.
      state = { ...state, plots: placePlots(state.plots, fresh.plots) };
      x = stored.x;
      y = stored.y;
      resumed = true;
    }
    const player: Player = { id, name, state, x, y, map: this.opts.mapFor?.(), lastMoveMs: now, view: new PresenceView(delta), stream: new StateStream(delta), key, lastSaved: '', lastCombat: {}, stock: { have: {}, at: now }, chests: { at: now }, prefs: stored?.prefs ?? {} };
    this.players.set(id, player);
    return [...out, { to: id, msg: { t: 'welcome', v: PROTOCOL_VERSION, playerId: id, tickMs: this.tickMs, x, y, resumed, ...(Object.keys(player.prefs).length ? { prefs: player.prefs } : {}), ...(this.hosts.has(id) ? { host: true } : {}), ...(isTuned(this.tuning) ? { tuning: this.tuning } : {}) } }, this.snapshot(player), ...(this.reset ? [{ to: id, msg: { t: 'reset', phase: 'countdown', scope: this.reset.scope, inMs: Math.max(0, this.reset.at - now), by: this.reset.by } satisfies ServerMessage }] : [])];
  }

  private move(p: Player, seq: number, x: number, y: number): Outbound[] {
    const now = this.opts.now();
    const dt = Math.min(Math.max(0, now - p.lastMoveMs), MAX_MOVE_WINDOW_MS) / 1000;
    const walk = p.map ? p.map(mergeState(this.world, p.state)) : this.opts.walkable;
    // Something solid stands where the server has them (built over, a tree grown back): the client steps out of it at once.
    const buried = !!walk && !walk(Math.round(p.x), Math.round(p.y));
    const walkReach = MAX_MOVE_SPEED * dt + MOVE_SLACK + (buried ? ESCAPE_REACH : 0);
    const burst = Math.min(MOVE_BURST_TILES, (p.burst ?? MOVE_BURST_TILES) + (Math.max(0, now - (p.burstAt ?? now)) / 1000) * MOVE_BURST_REFILL);
    const dist = Math.hypot(x - p.x, y - p.y);
    if (dist > walkReach + burst || (walk && (!walk(Math.round(x), Math.round(y)) || (!buried && dist > PATH_CHECK_FROM && !pathWalkable(walk, p.x, p.y, x, y))))) {
      return [{ to: p.id, msg: { t: 'correct', seq, x: p.x, y: p.y } }];
    }
    p.burst = burst - Math.max(0, dist - walkReach);
    p.burstAt = now;
    p.x = x;
    p.y = y;
    p.lastMoveMs = now;
    // Walking away from the node drops the job: nothing was spent, nothing is given.
    if (p.job) {
      const spot = this.nodeSpots.get(p.job.node);
      if (!spot || Math.hypot(spot.x - x, spot.y - y) > GATHER_RANGE + 1) this.dropJob(p);
    }
    return [];
  }

  /** Back to the village spawn (asked for with "unstuck", or carried there after fainting). */
  private sendHome(p: Player): void {
    const spawn = this.opts.spawn ?? { x: 12, y: 14 };
    p.x = spawn.x;
    p.y = spawn.y;
    p.lastMoveMs = this.opts.now();
    this.dropJob(p);
  }

  private dropJob(p: Player): void {
    p.job = null;
    if (p.state.work) p.state = { ...p.state, work: null };
  }

  /** Connections the transport says come from the host machine; only these may reset the room. */
  private hosts = new Set<string>();
  markHost(id: string): void {
    this.hosts.add(id);
  }
  private reset: { at: number; scope: ResetScope; by: string } | null = null;
  /** Playtest speeds set by the host; kept in memory, so a restart is back to normal. */
  private tuning: Tuning = DEFAULT_TUNING;
  /** A reset waiting for its countdown, or null. */
  get pendingReset(): { at: number; scope: ResetScope; by: string } | null {
    return this.reset;
  }

  private admin(p: Player, msg: Extract<ClientMessage, { t: 'admin' }>): Outbound[] {
    if (!this.hosts.has(p.id)) return [this.err(p.id, 'forbidden', 'Chỉ chủ phòng mới được làm việc này.')];
    const all = (m: ServerMessage): Outbound[] => [...this.players.keys()].map((to) => ({ to, msg: m }));
    if (msg.op === 'tuning') {
      this.tuning = msg.tuning;
      // Shortened waits are content values: the same ones every client now applies.
      applyWaitScales(this.opts.content, msg.tuning);
      return all({ t: 'tuning', tuning: msg.tuning });
    }
    if (msg.op === 'skip') {
      const out = this.pass((dayMs(this.opts.content.rules) / 24) * msg.hours);
      this.worldDirty = true;
      for (const q of this.players.values()) {
        const snap = this.snapshot(q, true);
        if (snap) out.push(snap);
      }
      return out;
    }
    if (msg.op === 'cancelReset') {
      if (!this.reset) return [];
      this.reset = null;
      return all({ t: 'reset', phase: 'cancelled' });
    }
    if (msg.confirm !== RESET_CONFIRM_WORD) return [this.err(p.id, 'bad-message', 'Chưa xác nhận đúng.')];
    if (this.reset) return [this.err(p.id, 'bad-message', 'Đang chờ đặt lại rồi.')];
    const inMs = this.opts.resetWarningMs ?? RESET_WARNING_MS;
    this.reset = { at: this.opts.now() + inMs, scope: msg.scope, by: p.name };
    return all({ t: 'reset', phase: 'countdown', scope: msg.scope, inMs, by: p.name });
  }

  /** Back everything up, then wipe the shared world (and every character for scope `all`). With no backup possible the reset is called off: nothing is wiped unprotected. */
  private performReset(): Outbound[] {
    const r = this.reset;
    this.reset = null;
    if (!r) return [];
    const players = [...this.players.values()];
    const fail = (why: string): Outbound[] => [...this.hosts].filter((h) => this.players.has(h)).map((to) => this.err(to, 'internal', why)).concat(players.map((q) => ({ to: q.id, msg: { t: 'reset', phase: 'cancelled' } satisfies ServerMessage })));
    let backup: string | null = null;
    try {
      this.flush();
      backup = this.opts.store?.backup?.() ?? null;
    } catch (e) {
      console.error('reset called off, the backup failed:', e);
      return fail('Không sao lưu được dữ liệu nên chưa đặt lại. Không có gì bị xoá.');
    }
    const seed = splitState(this.opts.newState());
    this.world = seed.world;
    this.nodeSpots = new Map((this.opts.nodes ?? []).map((n) => [n.id, n]));
    this.lastWorldSaved = '';
    const out: Outbound[] = [];
    const spawn = this.opts.spawn ?? { x: 12, y: 14 };
    if (r.scope === 'all') {
      try {
        this.opts.store?.clearPlayers?.();
      } catch (e) {
        console.error('could not delete the saved players:', e);
      }
    }
    const now = this.opts.now();
    for (const q of players) {
      q.job = null;
      // A filled pond does not un-fill itself on an old map: start the map again with the world.
      q.map = this.opts.mapFor?.();
      q.stream.restart();
      q.lastSaved = '';
      if (r.scope === 'all') {
        q.state = splitState(this.opts.newState()).player;
        q.x = spawn.x;
        q.y = spawn.y;
        q.lastMoveMs = now;
        q.stock = { have: {}, at: now };
        out.push({ to: q.id, msg: { t: 'correct', seq: 0, x: spawn.x, y: spawn.y } });
      } else if (q.state.work) {
        q.state = { ...q.state, work: null };
      }
    }
    this.flush();
    for (const q of players) {
      // The folder name is only for the host; other players need not know where the data lives.
      out.push({ to: q.id, msg: { t: 'reset', phase: 'done', scope: r.scope, ...(backup && this.hosts.has(q.id) ? { backup } : {}) } });
      out.push(this.snapshot(q));
    }
    return out;
  }

  private kicked: string[] = [];
  /** Ids of players to disconnect for repeated too-fast claims; the socket layer closes them. */
  takeKicked(): string[] {
    return this.kicked.splice(0);
  }
  /**
   * Whether `p` stands close enough for `action`. A resident's reach is worked out on the shared map first; when that
   * says no, again on this player's own map, where their game sends residents round what they built.
   */
  private inReach(p: Player, action: Parameters<typeof act>[1]): boolean {
    const shared = anchorFor(action, this.opts.content);
    if (isInReach(shared, p.x, p.y)) return true;
    if (!shared?.spots.length || !p.map) return false;
    return isInReach(anchorFor(action, this.opts.content, p.map(mergeState(this.world, p.state))), p.x, p.y);
  }

  private tooFast(p: Player, t: number, refusal: Outbound[]): Outbound[] {
    const recent = [...(p.strikes ?? []).filter((x) => t - x < STRIKE_WINDOW_MS), t];
    p.strikes = recent;
    if (recent.length >= STRIKES_TO_KICK) {
      this.kicked.push(p.id);
      return [...refusal, this.err(p.id, 'forbidden', 'Quá nhiều yêu cầu, bạn bị ngắt kết nối.')];
    }
    return refusal;
  }

  private command(p: Player, seq: number, action: Parameters<typeof act>[1]): Outbound[] {
    if (!(COMMAND_KINDS as readonly string[]).includes(action.kind)) return [this.err(p.id, 'forbidden', 'command not allowed')];
    const fail = (reason: string): Outbound[] => [{ to: p.id, msg: { t: 'result', seq, ok: false, reason } }];
    if (action.kind === 'gatherCancel') {
      this.dropJob(p);
      return [{ to: p.id, msg: { t: 'result', seq, ok: true, events: [] } }];
    }
    if (action.kind === 'gather' || action.kind === 'gatherStart') {
      const spot = this.nodeSpots.get(action.node);
      if (!spot) return fail('Không có gì để khai thác ở đây.');
      if (Math.hypot(spot.x - p.x, spot.y - p.y) > GATHER_RANGE) return fail('Đứng gần hơn để khai thác.');
    }
    // Too far comes first: a refused far attempt must not use up the cooldown of the real one.
    if (!this.inReach(p, action)) return fail(action.kind === 'defeat' || action.kind === 'hurt' ? 'Quái này không ở gần bạn.' : action.kind === 'openChest' ? 'Rương này không ở gần bạn.' : reachMessage(action.kind));
    if (action.kind === 'defeat' && available(p.stock, action.monster, this.opts.content, this.opts.now()) < 1) return fail('Quái ở đây chưa kịp xuất hiện lại.');
    if (action.kind === 'openChest' && chestsAvailable(p.chests, this.opts.content, this.opts.now()) < 1) return fail('Chưa có rương nào mới ở quanh đây.');
    const pace = COMBAT_PACE[action.kind];
    if (pace) {
      const t = this.opts.now();
      const was = (p.pace ??= {})[action.kind];
      const left = was ? Math.min(pace.burst, was.left + (Math.max(0, t - was.at) / 1000) * pace.perSec) : pace.burst;
      if (left < 1) return this.tooFast(p, t, fail('Quá nhanh.'));
      p.pace[action.kind] = { left: left - 1, at: t };
    }
    const gap = WORK_MIN_GAP_MS[action.kind];
    if (gap) {
      const t = this.opts.now();
      const last = p.lastCombat[action.kind] ?? -Infinity;
      if (t - last < gap) return this.tooFast(p, t, fail('Quá nhanh.'));
      p.lastCombat[action.kind] = t;
      // The client says how well the cast went; the server only believes a catch that took a plausible time.
      if (action.kind === 'fish' && action.perfect && t - last < PERFECT_FISH_MIN_MS) action = { ...action, perfect: false };
    }
    if (action.kind === 'gather') {
      // The job must have run for (almost) its whole length by the server's own clock.
      const job = p.job;
      if (!job || job.node !== action.node) return fail('Hãy bắt đầu khai thác trước.');
      if (this.opts.now() - job.startedAt < job.durMs * GATHER_TIME_SHARE - GATHER_TIME_SLACK_MS) return fail('Chưa xong, chờ thêm chút nữa.');
    }
    let r: ReturnType<typeof act>;
    try {
      r = act(mergeState(this.world, p.state), action, this.opts.content);
    } catch {
      // A malformed action must never take the room down.
      return fail('invalid action');
    }
    if (action.kind === 'gather') p.job = null; // a finished or refused completion ends the job either way
    if (!r.ok) return fail(r.reason);
    if (action.kind === 'gatherStart') p.job = { node: action.node, startedAt: this.opts.now(), durMs: r.state.work?.durMs ?? 0 };
    if (SHARED_KINDS.has(action.kind)) this.worldDirty = true;
    if (action.kind === 'defeat') takeOne(p.stock, action.monster, this.opts.content, this.opts.now());
    if (action.kind === 'openChest') takeChest(p.chests, this.opts.content, this.opts.now());
    this.store(p, r.state);
    if (r.events.some((e) => e.type === 'fainted')) this.sendHome(p);
    return [{ to: p.id, msg: { t: 'result', seq, ok: true, events: r.events } }, this.snapshot(p)];
  }

  /** Let `ms` of game-driving time go by for the world and everyone in the room. */
  private pass(ms: number): Outbound[] {
    const out: Outbound[] = [];
    const { content } = this.opts;
    const w0 = this.world;
    const players = [...this.players.values()];
    for (const p of players) {
      const r = advance(mergeState(w0, p.state), ms, content);
      p.state = splitState(r.state).player;
      if (r.events.some((e) => e.type === 'fainted')) this.sendHome(p);
      if (r.events.length) out.push({ to: p.id, msg: { t: 'events', tick: this.tickNo, events: r.events } });
    }
    this.world = splitState(advance(mergeState(w0, this.template), ms, content).state).world;
    const back = this.placeDueNodes();
    if (back.length) for (const p of players) out.push({ to: p.id, msg: { t: 'events', tick: this.tickNo, events: back } });
    return out;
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
    const out: Outbound[] = [];
    // A reset starts the new world's clock from this moment: the time that passed during the countdown is not played into it.
    if (this.reset && now >= this.reset.at) {
      out.push(...this.performReset());
      this.lastTickMs = now;
    }
    const dt = now - this.lastTickMs;
    if (dt > 0) {
      this.lastTickMs = now;
      out.push(...this.pass(dt * this.tuning.timeScale));
    }
    if (this.opts.store && this.tickNo % (this.opts.autosaveEveryTicks ?? 30) === 0) {
      for (const p of this.players.values()) this.save(p);
      this.saveWorld();
      this.worldDirty = false;
    } else if (this.opts.store && this.worldDirty) {
      this.saveWorld();
      this.worldDirty = false;
    }
    for (const p of this.players.values()) {
      const snap = this.snapshot(p, true);
      if (snap) out.push(snap);
    }
    this.presenceAll(out);
    return out;
  }

  /**
   * Who is where, between ticks. The world ticks about once a second, but
   * players need to see each other move smoothly, so the host calls this a
   * few times a second. Sends only to players whose view changed.
   */
  presenceTick(): Outbound[] {
    const out: Outbound[] = [];
    this.presenceAll(out);
    return out;
  }

  /** "x,y" of every tile that belongs to someone's farm: all land parcels, plus the buildings of the players in the room. */
  private farmTiles(): Set<string> {
    const out = new Set<string>();
    const rect = (x0: number, y0: number, w: number, h: number) => {
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) out.add(`${x},${y}`);
    };
    for (const q of this.opts.parcels ?? []) rect(q.x0, q.y0, q.w, q.h);
    for (const p of this.players.values()) {
      for (const st of p.state.structures ?? []) {
        const f = footprint(st.kind, this.opts.content, !!st.r);
        rect(st.x, st.y, f?.w ?? 1, f?.h ?? 1);
      }
      for (const pl of p.state.plots ?? []) rect(pl.x0, pl.y0, pl.w, pl.h);
    }
    return out;
  }

  /** Nodes whose respawn time is up come back now, at a spot the server picks (the same for everyone). */
  private placeDueNodes(): VillageEvent[] {
    const pick = this.opts.placeNode;
    const events: VillageEvent[] = [];
    if (!pick) return events;
    // Farm land does not change while nodes are placed (only the world does), so it is worked out once, and only when a node is due.
    let occupied: Set<string> | null = null;
    for (const [id, n] of Object.entries(this.world.nodes)) {
      if (!n.place) continue;
      const base = mergeState(this.world, this.template);
      occupied ??= this.farmTiles();
      const at = pick(base, id, occupied);
      // The picker is told what to avoid, but the room has the last word: a spot on someone's land waits for the next tick.
      if (!at || occupied.has(`${at.x},${at.y}`)) continue;
      const r = act(base, { kind: 'placeNode', node: id, x: at.x, y: at.y }, this.opts.content);
      if (!r.ok) continue;
      this.world = splitState(r.state).world;
      const spot = this.nodeSpots.get(id);
      if (spot) this.nodeSpots.set(id, { ...spot, x: at.x, y: at.y });
      events.push(...r.events);
    }
    return events;
  }

  private store(p: Player, s: VillageState): void {
    const { world, player } = splitState(s);
    this.world = world;
    p.state = player;
  }

  /** Players by grid cell, refilled at each presence pass. */
  private grid = new InterestGrid<Player>(VIEW_LEAVE_RADIUS);
  private nearBuf: Player[] = [];
  private presencePass = 0;

  /** Presence for every player whose view changed. */
  private presenceAll(out: Outbound[]): void {
    const pass = ++this.presencePass;
    let filled = false;
    for (const p of this.players.values()) {
      let r;
      if (p.view.delta) {
        if (!filled) this.grid.fill(this.players.values());
        filled = true;
        r = presenceDeltaFor(p, this.grid.near(p.x, p.y, this.nearBuf), this.tickNo, pass);
      } else {
        r = presenceListFor(p, this.players.values(), this.tickNo);
      }
      if (!r) continue;
      preEncoded.set(r.msg, r.text);
      out.push({ to: p.id, msg: r.msg });
    }
  }

  /** The world's parts (see stateStream), kept while the world object is the same: every player's snapshot starts with them. */
  private worldParts: { of: WorldState; parts: Part[] } | null = null;

  private snapshot(p: Player): Outbound;
  private snapshot(p: Player, onlyIfChanged: true): Outbound | null;
  private snapshot(p: Player, onlyIfChanged = false): Outbound | null {
    const state = mergeState(this.world, p.state);
    let parts: Part[] | null = null;
    let json: string;
    if (p.stream.delta) {
      if (this.worldParts?.of !== this.world) this.worldParts = { of: this.world, parts: partsOf(this.world) };
      // mergeState puts the world's fields first, then the player's (the two never share a field).
      parts = partsOf(p.state, this.worldParts.parts.slice());
      json = joinParts(parts);
    } else {
      json = JSON.stringify(state);
    }
    if (onlyIfChanged && p.stream.same(json)) return null;
    const r = p.stream.next(state, parts, json, this.tickNo);
    preEncoded.set(r.msg, r.text);
    return { to: p.id, msg: r.msg };
  }

  private err(to: string, code: Extract<ServerMessage, { t: 'error' }>['code'], message: string): Outbound {
    return { to, msg: { t: 'error', code, message } };
  }
}


/** True when every tile sampled along the straight line from (x0,y0) to (x1,y1) is walkable. */
function pathWalkable(walk: (tx: number, ty: number) => boolean, x0: number, y0: number, x1: number, y1: number): boolean {
  const steps = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / PATH_STEP);
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (!walk(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t))) return false;
  }
  return true;
}
