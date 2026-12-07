/**
 * `npm run host`: a one-room game server for LAN play (online M5 adds the web
 * client, room codes and QR). For now it is the protocol endpoint only.
 *
 *   PORT=8788 HOST=0.0.0.0 npm run host
 *
 * Players and the world are saved under DATA_DIR (default ./data) and come back after a restart.
 * Listens on loopback unless HOST says otherwise, so it is never opened to the
 * network by accident.
 */
import { createServer } from 'node:http';
import { CONTENT } from '@starlight/content/content';
import { Room } from '@starlight/server-core';
import { newVillage } from '@starlight/sim/village';
import { buildVillage, walkable } from '@starlight/sim/world/world';
import { pickNodeSpot } from '@starlight/sim/world/nodeSpots';
import { attachGameSocket } from './gameSocket';
import { FileStore } from './fileStore';

const port = Number(process.env.PORT ?? 8788);
const host = process.env.HOST ?? '127.0.0.1';
const world = buildVillage();

const room = new Room({
  content: CONTENT,
  now: () => Date.now(),
  newState: () => newVillage(CONTENT, world.parcels, Date.now() % 1_000_000, Date.now(), world.nodes),
  maxPlayers: Number(process.env.MAX_PLAYERS ?? 8),
  nodes: world.nodes,
  walkable: (x, y) => walkable(world, x, y),
  spawn: world.spawn,
  parcels: world.parcels,
  placeNode: (state, id, occupied) => {
    // The picker is random: ask again a few times if it lands on someone's farm.
    for (let i = 0; i < 30; i++) {
      const at = pickNodeSpot(world, state, id, world.spawn, Math.random);
      if (!at || !occupied.has(`${at.x},${at.y}`)) return at;
    }
    return null;
  },
  store: new FileStore(process.env.DATA_DIR ?? './data'),
});

const http = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('Starlight World host. Connect a game client to /ws\n');
});
// The host (a connection from this machine, not through a proxy) can reset the world from the in-game menu. ALLOW_RESET=0 turns that off.
attachGameSocket(http, { room, ...(process.env.ALLOW_RESET === '0' ? { isHost: () => false } : {}) });
http.listen(port, host, () => console.log(`Starlight host on ws://${host}:${port}/ws (protocol 2, ${room.maxPlayers} player max)`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    room.flush();
    process.exit(0);
  });
}
