/**
 * Who sees whom. For clients that take deltas, players are put in a grid of
 * square cells once per pass and each viewer only looks at the cells around
 * them, so a crowded room does not compare every player with every other; the
 * viewer remembers what it was last told, so it only hears about players who
 * came into view, moved or left. Clients without deltas get the whole list as
 * before.
 */
import type { PlayerView, PresenceEntry, ServerMessage } from '@starlight/net-protocol';

/** Other players farther away than this are not sent, in tiles. */
export const VIEW_RADIUS = 30;
/**
 * A player already in view stays in view until this far, in tiles. Without the gap a player walking along the
 * edge of the view would leave and come back every few steps, and each return resends their name.
 */
export const VIEW_LEAVE_RADIUS = VIEW_RADIUS + 4;

/** What one delta viewer was last told about another player. `pass`: the last presence pass that found them in view. */
interface Seen {
  x: number;
  y: number;
  name: string;
  pass: number;
}

/** One viewer's side of presence: what its client already knows. */
export class PresenceView {
  readonly seen = new Map<string, Seen>();
  /** JSON of the last whole list sent (clients without deltas). */
  last = '';
  /** `delta`: the client takes presenceDelta messages. */
  constructor(readonly delta: boolean) {}
}

/** A player as presence sees them. */
export interface Member {
  id: string;
  name: string;
  x: number;
  y: number;
  view: PresenceView;
  /** This member's position as sent this pass (rounded) and its wire text, worked out once for all viewers. */
  wire?: { pass: number; x: number; y: number; text: string };
}

export interface PresenceOut {
  msg: ServerMessage;
  /** The message's wire text, equal to `encode(msg)`. */
  text: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Square cells of `size` tiles holding the members inside them. Arrays are kept between passes and only emptied. */
export class InterestGrid<T extends { x: number; y: number }> {
  private cells = new Map<number, T[]>();

  /** `size` must be at least the largest radius asked for in `near`, so the 3 by 3 cells around a spot cover it. */
  constructor(readonly size: number) {}

  private key(cx: number, cy: number): number {
    // Positions stay within ±10 000 tiles (the protocol refuses more), so 2^16 cells per side is plenty.
    return (cx + 32768) * 65536 + (cy + 32768);
  }

  fill(items: Iterable<T>): void {
    for (const a of this.cells.values()) a.length = 0;
    for (const it of items) {
      const k = this.key(Math.floor(it.x / this.size), Math.floor(it.y / this.size));
      const cell = this.cells.get(k);
      if (cell) cell.push(it);
      else this.cells.set(k, [it]);
    }
  }

  /** Everything in the 3 by 3 cells around (x, y), into `out` (emptied first). */
  near(x: number, y: number, out: T[]): T[] {
    out.length = 0;
    const cx = Math.floor(x / this.size);
    const cy = Math.floor(y / this.size);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cell = this.cells.get(this.key(cx + dx, cy + dy));
        if (cell) for (const it of cell) out.push(it);
      }
    }
    return out;
  }
}

function wire(m: Member, pass: number): NonNullable<Member['wire']> {
  if (m.wire?.pass === pass) return m.wire;
  const x = round2(m.x);
  const y = round2(m.y);
  m.wire = { pass, x, y, text: `${JSON.stringify(m.id)},${x},${y}` };
  return m.wire;
}

/**
 * What a delta `viewer` should be told now about the members in `near` (any superset of the players within
 * VIEW_LEAVE_RADIUS, such as the grid's cells around the viewer), or null when nothing changed for them.
 * `pass` must grow with each presence pass.
 */
export function presenceDeltaFor(viewer: Member, near: readonly Member[], tick: number, pass: number): PresenceOut | null {
  const seen = viewer.view.seen;
  const r2 = VIEW_RADIUS * VIEW_RADIUS;
  const leave2 = VIEW_LEAVE_RADIUS * VIEW_LEAVE_RADIUS;
  const upsert: PresenceEntry[] = [];
  let upsertText = '';
  for (const q of near) {
    if (q === viewer) continue;
    const dx = q.x - viewer.x;
    const dy = q.y - viewer.y;
    const d2 = dx * dx + dy * dy;
    const had = seen.get(q.id);
    if (d2 > (had ? leave2 : r2)) continue;
    const w = wire(q, pass);
    if (!had) {
      seen.set(q.id, { x: w.x, y: w.y, name: q.name, pass });
      upsert.push([q.id, w.x, w.y, q.name]);
      upsertText += (upsertText ? ',' : '') + `[${w.text},${JSON.stringify(q.name)}]`;
      continue;
    }
    had.pass = pass;
    if (had.x === w.x && had.y === w.y && had.name === q.name) continue;
    const renamed = had.name !== q.name;
    had.x = w.x;
    had.y = w.y;
    had.name = q.name;
    upsert.push(renamed ? [q.id, w.x, w.y, q.name] : [q.id, w.x, w.y]);
    upsertText += (upsertText ? ',' : '') + (renamed ? `[${w.text},${JSON.stringify(q.name)}]` : `[${w.text}]`);
  }
  let gone: string[] | null = null;
  for (const [id, s] of seen) {
    if (s.pass === pass) continue;
    seen.delete(id);
    (gone ??= []).push(id);
  }
  if (!upsert.length && !gone) return null;
  const msg: ServerMessage = { t: 'presenceDelta', tick, upsert, ...(gone ? { gone } : {}) };
  return { msg, text: `{"t":"presenceDelta","tick":${tick},"upsert":[${upsertText}]${gone ? `,"gone":${JSON.stringify(gone)}` : ''}}` };
}

/**
 * The whole list of players within VIEW_RADIUS for a client without deltas, or null when it is the same as last
 * time. `all` is every player in join order, as before deltas: the list keeps that order, so an unchanged view is
 * never resent.
 */
export function presenceListFor(viewer: Member, all: Iterable<Member>, tick: number): PresenceOut | null {
  const r2 = VIEW_RADIUS * VIEW_RADIUS;
  const others: PlayerView[] = [];
  for (const q of all) {
    if (q === viewer) continue;
    const dx = q.x - viewer.x;
    const dy = q.y - viewer.y;
    if (dx * dx + dy * dy <= r2) others.push({ id: q.id, name: q.name, x: round2(q.x), y: round2(q.y) });
  }
  const json = JSON.stringify(others);
  if (json === viewer.view.last) return null;
  viewer.view.last = json;
  return { msg: { t: 'presence', tick, others }, text: `{"t":"presence","tick":${tick},"others":${json}}` };
}
