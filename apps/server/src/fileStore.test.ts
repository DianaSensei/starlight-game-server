import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION } from '@starlight/net-protocol';
import { Room } from '@starlight/server-core';
import { newVillage } from '@starlight/sim/village';
import { splitState } from '@starlight/sim/stateSplit';
import { FileStore } from './fileStore';

describe('FileStore', () => {
  it('round trips a player and hides the key in the file name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-'));
    const s = new FileStore(dir);
    const state = splitState(newVillage(CONTENT, [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }], 1, 0, [])).player;
    s.savePlayer('secretkey00000000000000000000000', { name: 'Mai', x: 3, y: 4, savedAtMs: 5, state });
    expect(s.loadPlayer('secretkey00000000000000000000000')).toMatchObject({ name: 'Mai', x: 3, y: 4 });
    expect(s.loadPlayer('other')).toBeNull();
    expect(readdirSync(join(dir, 'players')).join()).not.toContain('secretkey');
    expect(s.loadWorld()).toBeNull();
  });

  it('a Room with a FileStore brings the player back where they were, after a new Room starts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-'));
    let t = 1000;
    const mk = () => new Room({
      content: CONTENT, now: () => t, store: new FileStore(dir), maxPlayers: 4,
      newState: () => newVillage(CONTENT, [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }], 1, 0, []),
    } as never);
    const a = mk();
    a.receive('c1', JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai', resume: 'secretkey00000000000000000000000' }));
    a.receive('c1', JSON.stringify({ t: 'move', seq: 1, x: 12.5, y: 14 }));
    a.leave('c1');
    a.flush();
    t += 5000;
    const b = mk();
    const out = b.receive('c2', JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai', resume: 'secretkey00000000000000000000000' }));
    expect(out.find((o) => o.msg.t === 'welcome')?.msg).toMatchObject({ resumed: true, x: 12.5, y: 14 });
  });
});

describe('FileStore backup', () => {
  it('copies players and the world, keeps the newest ten, and can clear the players', async () => {
    const { existsSync, readdirSync: ls, mkdtempSync: mk } = await import('node:fs');
    const dir = mk(join(tmpdir(), 'fs-'));
    const s = new FileStore(dir);
    expect(s.backup()).toBeNull(); // nothing to copy yet
    const state = splitState(newVillage(CONTENT, [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }], 1, 0, [])).player;
    s.savePlayer('secretkey00000000000000000000000', { name: 'Mai', x: 3, y: 4, savedAtMs: 5, state });
    s.saveWorld(splitState(newVillage(CONTENT, [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }], 1, 0, [])).world);
    const name = s.backup()!;
    expect(existsSync(join(dir, 'backups', name, 'world.json'))).toBe(true);
    expect(ls(join(dir, 'backups', name, 'players'))).toHaveLength(1);
    for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 2)); s.backup(); }
    expect(ls(join(dir, 'backups'))).toHaveLength(10);
    s.clearPlayers();
    expect(s.loadPlayer('secretkey00000000000000000000000')).toBeNull();
    expect(s.loadWorld()).not.toBeNull();
  });
});
