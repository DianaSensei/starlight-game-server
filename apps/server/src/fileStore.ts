import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RoomStore, StoredPlayer } from '@starlight/server-core';
import type { WorldState } from '@starlight/sim/stateSplit';

/** Keeps players and the world as JSON files; the player's secret is hashed in the file name. */
export class FileStore implements RoomStore {
  constructor(private dir: string) {
    mkdirSync(join(dir, 'players'), { recursive: true });
  }
  private playerFile(key: string): string {
    return join(this.dir, 'players', createHash('sha256').update(key).digest('hex') + '.json');
  }
  private read<T>(file: string): T | null {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as T;
    } catch {
      return null;
    }
  }
  /** Write to a temp file then rename, so a crash never leaves half a file. */
  private write(file: string, data: unknown): void {
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, file);
  }
  loadPlayer(key: string): StoredPlayer | null {
    return this.read<StoredPlayer>(this.playerFile(key));
  }
  savePlayer(key: string, p: StoredPlayer): void {
    this.write(this.playerFile(key), p);
  }
  loadWorld(): WorldState | null {
    return this.read<WorldState>(join(this.dir, 'world.json'));
  }
  saveWorld(w: WorldState): void {
    this.write(join(this.dir, 'world.json'), w);
  }
}
