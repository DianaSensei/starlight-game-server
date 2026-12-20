/**
 * `npm run party`: a one-room server for the party game, for LAN play with friends.
 *
 *   PORT=8789 HOST=0.0.0.0 ALLOWED_ORIGINS=http://192.168.1.20:5199 npm run party
 *
 * The web client connects with `?online=ws://<host>:<port>/party`. Same rules as `npm run host`: it listens on
 * loopback unless HOST says otherwise, and a HOST beyond loopback must come with ALLOWED_ORIGINS.
 */
import { createServer } from 'node:http';
import { readConfig } from './config';
import { attachPartySocket } from './partySocket';

let cfg;
try {
  cfg = readConfig({ ...process.env, PORT: process.env.PORT ?? '8789' });
} catch (e) {
  console.error('Party host: ' + (e as Error).message);
  process.exit(1);
}

const http = createServer((_req, res) => {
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
