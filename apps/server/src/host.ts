/**
 * `npm run host`: a one-room game server for LAN play (online M5 adds the web
 * client, room codes and QR). For now it is the protocol endpoint only.
 *
 *   PORT=8788 HOST=0.0.0.0 ALLOWED_ORIGINS=http://192.168.1.20:5173 npm run host
 *
 * Players and the world are saved under DATA_DIR (default ./data) and come back after a restart.
 * Listens on loopback unless HOST says otherwise, so it is never opened to the
 * network by accident. A HOST beyond loopback must come with ALLOWED_ORIGINS
 * (or ALLOWED_ORIGINS=* to accept any page on purpose).
 */
import { createServer } from 'node:http';
import { CONTENT } from '@starlight/content/content';
import { Room } from '@starlight/server-core';
import { newVillage } from '@starlight/sim/village';
import { walkMap } from '@starlight/sim/world/building';
import { buildVillage } from '@starlight/sim/world/world';
import { pickNodeSpot } from '@starlight/sim/world/nodeSpots';
import { attachGameSocket } from './gameSocket';
import { FileStore } from './fileStore';
import { readConfig } from './config';

let cfg;
try {
  cfg = readConfig(process.env);
} catch (e) {
  console.error('Starlight host: ' + (e as Error).message);
  process.exit(1);
}
const { port, host } = cfg;
const world = buildVillage();

const room = new Room({
  content: CONTENT,
  now: () => Date.now(),
  newState: () => newVillage(CONTENT, world.parcels, Date.now() % 1_000_000, Date.now(), world.nodes),
  maxPlayers: cfg.maxPlayers,
  nodes: world.nodes,
  mapFor: walkMap,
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
  store: new FileStore(cfg.dataDir),
});

const http = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('Starlight World host. Connect a game client to /ws\n');
});
// The host (a connection from this machine, not through a proxy) can reset the world from the in-game menu. ALLOW_RESET=0 turns that off.
attachGameSocket(http, { room, ...(cfg.allowedOrigins ? { allowedOrigins: cfg.allowedOrigins } : {}), ...(cfg.allowReset ? {} : { isHost: () => false }) });
http.listen(port, host, () => console.log(`Starlight host on ws://${host}:${port}/ws (protocol 2, ${room.maxPlayers} player max)`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    room.flush();
    process.exit(0);
  });
}
