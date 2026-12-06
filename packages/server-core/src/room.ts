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
import { COMMAND_KINDS, PROTOCOL_VERSION, parseClientMessage, type ClientMessage, type PlayerView, type Prefs, type ServerMessage } from '@starlight/net-protocol';
import { mergeState, splitState, type PlayerState, type WorldState } from '@starlight/sim/stateSplit';
import { footprint } from '@starlight/sim/building';
import { act, advance, type NodeSpot, type ParcelSpot, type VillageEvent, type VillageState } from '@starlight/sim/village';
import type { RoomStore } from './store';
import { available, takeOne, type Stock } from './spawnStock';

/** Fastest a player may travel, tiles per second (the client's MAX_SPEED is 5.4). */
export const MAX_MOVE_SPEED = 5.4;
/** Slack for network jitter and timer granularity, in tiles. */
const MOVE_SLACK = 1.5;
/** How close to a node a player must be to gather from it, in tiles. */
export const GATHER_RANGE = 2.5;
/** Fewest ms between two claims of the same combat result from one player (a kill, a hit taken, a chest). */
export const COMBAT_MIN_GAP_MS: Record<string, number> = { defeat: 800, hurt: 250, openChest: 1500 };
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
  /** The player's secret from `hello.resume`; players without one are never saved. */
  key?: string;
  /** JSON of what was last saved, to skip identical saves. */
  lastSaved: string;
  /** When each combat result was last accepted (ms), for COMBAT_MIN_GAP_MS. */
  lastCombat: Record<string, number>;
  /** The timed gather job in progress, with the server's own start time (never the client's). */
  job?: { node: string; startedAt: number; durMs: number } | null;
  /** Monsters the world could have spawned for this player, see spawnStock. */
  stock: Stock;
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
    if (!this.players.size) this.saveWorld();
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
    if (msg.t === 'hello') return this.join(id, msg.v, msg.name, msg.resume);
    const p = this.players.get(id);
    if (!p) return [this.err(id, 'not-joined', 'send hello first')];
    if (msg.t === 'prefs') {
      p.prefs = msg.prefs;
      return [];
    }
    if (msg.t === 'chat') return this.chat(p, msg.text);
    if (msg.t === 'move') return this.move(p, msg.seq, msg.x, msg.y);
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

  private join(id: string, v: number, name: string, resume?: string): Outbound[] {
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
      const away = Math.min(Math.max(0, now - stored.savedAtMs), 7 * 24 * 3600_000);
      try {
        state = away > 0 ? splitState(advance(mergeState(this.world, stored.state), away, this.opts.content).state).player : stored.state;
      } catch {
        state = stored.state;
      }
      x = stored.x;
      y = stored.y;
      resumed = true;
    }
    const player: Player = { id, name, state, x, y, lastMoveMs: now, lastSent: '', lastPresence: '', key, lastSaved: '', lastCombat: {}, stock: { have: {}, at: now }, prefs: stored?.prefs ?? {} };
    this.players.set(id, player);
    return [...out, { to: id, msg: { t: 'welcome', v: PROTOCOL_VERSION, playerId: id, tickMs: this.tickMs, x, y, resumed, ...(Object.keys(player.prefs).length ? { prefs: player.prefs } : {}) } }, this.snapshot(player)];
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
    // Walking away from the node drops the job: nothing was spent, nothing is given.
    if (p.job) {
      const spot = this.nodeSpots.get(p.job.node);
      if (!spot || Math.hypot(spot.x - x, spot.y - y) > GATHER_RANGE + 1) this.dropJob(p);
    }
    return [];
  }

  private dropJob(p: Player): void {
    p.job = null;
    if (p.state.work) p.state = { ...p.state, work: null };
  }

  private kicked: string[] = [];
  /** Ids of players to disconnect for repeated too-fast claims; the socket layer closes them. */
  takeKicked(): string[] {
    return this.kicked.splice(0);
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
    if (!isInReach(anchorFor(action, this.opts.content), p.x, p.y)) return fail(action.kind === 'defeat' || action.kind === 'hurt' ? 'Quái này không ở gần bạn.' : action.kind === 'openChest' ? 'Rương này không ở gần bạn.' : 'Đứng gần hơn để nói chuyện hoặc giao dịch.');
    if (action.kind === 'defeat' && available(p.stock, action.monster, this.opts.content, this.opts.now()) < 1) return fail('Quái ở đây chưa kịp xuất hiện lại.');
    const gap = COMBAT_MIN_GAP_MS[action.kind] ?? WORK_MIN_GAP_MS[action.kind];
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
      const back = this.placeDueNodes();
      if (back.length) for (const p of players) out.push({ to: p.id, msg: { t: 'events', tick: this.tickNo, events: back } });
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
    for (const [id, n] of Object.entries(this.world.nodes)) {
      if (!n.place) continue;
      const base = mergeState(this.world, this.template);
      const occupied = this.farmTiles();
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
