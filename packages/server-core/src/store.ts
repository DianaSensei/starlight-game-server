import type { Prefs } from '@starlight/net-protocol';
import type { PlayerState, WorldState } from '@starlight/sim/stateSplit';

/** A player as kept between connections. */
export interface StoredPlayer {
  name: string;
  x: number;
  y: number;
  /** Server clock (ms) when this was saved, to catch the player up on return. */
  savedAtMs: number;
  state: PlayerState;
  /** Settings the client keeps with the character (older saves have none). */
  prefs?: Prefs;
}

/**
 * Where the room keeps players and the shared world between connections and
 * restarts. The room never touches disk itself: the host passes a store.
 * `key` is the player's secret (from the client's `hello.resume`); a store
 * must not leak it (the file store hashes it).
 */
export interface RoomStore {
  loadPlayer(key: string): StoredPlayer | null;
  savePlayer(key: string, p: StoredPlayer): void;
  loadWorld(): WorldState | null;
  saveWorld(w: WorldState): void;
}

/** In memory only: for tests and for hosts that do not need to survive a restart. */
export class MemoryStore implements RoomStore {
  players = new Map<string, StoredPlayer>();
  world: WorldState | null = null;
  loadPlayer(key: string): StoredPlayer | null {
    const p = this.players.get(key);
    return p ? (JSON.parse(JSON.stringify(p)) as StoredPlayer) : null;
  }
  savePlayer(key: string, p: StoredPlayer): void {
    this.players.set(key, JSON.parse(JSON.stringify(p)) as StoredPlayer);
  }
  loadWorld(): WorldState | null {
    return this.world ? (JSON.parse(JSON.stringify(this.world)) as WorldState) : null;
  }
  saveWorld(w: WorldState): void {
    this.world = JSON.parse(JSON.stringify(w)) as WorldState;
  }
}
