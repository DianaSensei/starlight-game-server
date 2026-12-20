# Starlight game server

Server for the Starlight party games (Sàn sụp, Tranh sao, Thanh quét): rooms by code over WebSocket. The game rules and netcode live in [starlight-world](https://github.com/DianaSensei/starlight-world) (`packages/party-sim`, `packages/party-net`), pinned here as the submodule `vendor/starlight-world`; this repo only owns sockets, the tick clock and abuse limits. Design: `docs/party/MILESTONE_1.md` in starlight-world.

The earlier village-RPG server is kept on the `archive/mmo-rpg` branch.

## Layout

| Path | What |
| --- | --- |
| `apps/server/src/partySocket.ts` | WebSocket front door: one `PartyRoom` per room code at `/party/<CODE>`, tick clock, origin allow-list, connection and room caps, heartbeat. |
| `apps/server/src/partyHost.ts` | `npm run party`: the host program. |
| `apps/server/src/config.ts` | Environment settings, checked at start. |
| `vendor/starlight-world` | Git submodule, pinned. Provides `@starlight/party-sim` and `@starlight/party-net`. |

Coding conventions (shared with starlight-world, partly checked by `apps/server/src/conventions.test.ts`): [`CONVENTIONS.md`](CONVENTIONS.md).

## Run

```
git clone --recurse-submodules https://github.com/DianaSensei/starlight-game-server
cd starlight-game-server
npm install
npm test
PORT=8789 HOST=0.0.0.0 ALLOWED_ORIGINS=http://192.168.1.20:5199 npm run party
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8789` | Listening port. |
| `HOST` | `127.0.0.1` | Bind address. Anything beyond loopback needs `ALLOWED_ORIGINS`. |
| `ALLOWED_ORIGINS` | any (loopback only) | Comma-separated web origins allowed to connect, e.g. `http://192.168.1.20:5199`. `*` accepts any page on purpose. |

A room exists while someone is in it (up to 32 rooms and 128 sockets); a socket that sends no `hello` within 10 s is closed. Open the web client's address (no parameters), type a name, then "Tạo phòng mới" or enter a friend's code. The page finds the server at port 8789 of its own host (`?server=ws://host:port/party` overrides). A shared link carries `?room=CODE`.

Updating the rules: `git -C vendor/starlight-world fetch && git -C vendor/starlight-world checkout <commit>`, run the tests, commit the new pointer.

License: MIT (see `LICENSE`).
