/**
 * `npm run party`: a server for the party game, for LAN play with friends. Each room code is its own party.
 *
 *   PORT=8789 HOST=0.0.0.0 ALLOWED_ORIGINS=http://192.168.1.20:5199 npm run party
 *
 * The web client opens its menu, where a name and a room code are typed (the server is found at port 8789 of the page's host). Same rules as `npm run host`: it listens on
 * loopback unless HOST says otherwise, and a HOST beyond loopback must come with ALLOWED_ORIGINS.
 */
import { createServer } from 'node:http';
import { readConfig } from './config';
import { attachPartySocket } from './partySocket';

let cfg;
try {
  cfg = readConfig(process.env);
} catch (e) {
  console.error('Party host: ' + (e as Error).message);
  process.exit(1);
}

const http = createServer((_req, res) => {
  if (res.headersSent) return; // /rooms is answered by the socket layer
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('Party game host. Connect a game client to /party\n');
});
const party = attachPartySocket(http, cfg.allowedOrigins ? { allowedOrigins: cfg.allowedOrigins } : {});
http.listen(cfg.port, cfg.host, () => console.log(`Party host on ws://${cfg.host}:${cfg.port}/party`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void party.close().then(() => process.exit(0));
  });
}
