# Starlight game server

Authoritative multiplayer server for [Starlight World](https://github.com/DianaSensei/starlight-world): rooms, tick loop, command checks, WebSocket front door and a bot load test. The plan and milestones are in starlight-world (`docs/online`).

## Layout

| Path | What |
| --- | --- |
| `packages/server-core` | `Room`: world + players, tick, move and command validation, snapshots, presence. No sockets, no timers. |
| `apps/server/src/gameSocket.ts` | WebSocket server around a `Room` (rate limit, origin allow-list, connection cap). |
| `apps/server/src/host.ts` | One-room host: `npm run host` (LAN). Listens on `127.0.0.1` unless `HOST` is set. |
| `apps/server/src/bots.ts` | Load test: `npm run bots -- 100 20` (100 bots, 20 seconds). |
| `vendor/starlight-world` | Git submodule, pinned. Provides `@starlight/sim`, `@starlight/content`, `@starlight/net-protocol`. |

Coding conventions (shared with starlight-world, partly checked by `apps/server/src/conventions.test.ts`): [`CONVENTIONS.md`](CONVENTIONS.md).

The wire protocol (`net-protocol`) stays in starlight-world because the game client uses it too. Bumping the submodule is how the server picks up rule or protocol changes.

## Run

```
git clone --recurse-submodules https://github.com/DianaSensei/starlight-game-server
cd starlight-game-server
npm install
npm test
PORT=8788 npm run host       # ws://127.0.0.1:8788/ws
```

Settings (environment variables, checked at start; a bad value stops the server with a message):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8788` | Listening port. |
| `HOST` | `127.0.0.1` | Bind address. Anything beyond loopback needs `ALLOWED_ORIGINS`. |
| `ALLOWED_ORIGINS` | any (loopback only) | Comma-separated web origins allowed to connect, e.g. `http://192.168.1.20:5173`. `*` accepts any page on purpose. |
| `MAX_PLAYERS` | `8` | Players in the room (1 to 5000). Open sockets are capped at twice this (at least 16); a socket that sends no `hello` within 10 s is closed. |
| `ALLOW_RESET` | on | `0` turns the host reset off. |
| `DATA_DIR` | `./data` | Saves and backups. |

The host (who may reset the room) is a connection from this machine, not through a proxy, and whose `Origin` is absent or a loopback address: a web page from another site cannot become the host.

Movement is checked against speed (credited at most 3 s since the last accepted move) and terrain; a jump longer than 3 tiles is also checked tile by tile so it cannot cross a wall.

Updating the rules: `git -C vendor/starlight-world fetch && git -C vendor/starlight-world checkout <commit>`, run the tests, commit the new pointer. Large GLB models in the submodule are Git LFS pointers; the server does not need them, so clone with `GIT_LFS_SKIP_SMUDGE=1` to skip the download.

## Status

Online milestones M0 to M3 (server side) are done: one or more players per room, movement checks, shared resource nodes, presence, and a 100-bot test. Persistence exists (`data/` JSON store, backups, host reset, tuning; see below). Not done: server-side combat results (M4), accounts and authentication (the `resume` key is a client-generated secret), public deployment. Load results: see `docs/online/BOT_RESULTS.md` in starlight-world.

License: MIT (see `LICENSE`).

## Resetting the server (host)

The player who opens the game on the same machine as the server is the host (a connection from `127.0.0.1`/`::1` without proxy headers; set `ALLOW_RESET=0` to turn this off). The pause menu then shows "Chủ phòng: đặt lại máy chủ…":

| Scope | Deleted | Kept |
| --- | --- | --- |
| `world` | Shared world: resource nodes, market, beacon, built/removed set dressing, game clock | Every character (farm, bag, level, story), player names/keys, settings |
| `all` | The above, plus every character, online and saved | Settings, the backup |

The host types `RESET`; every player sees a 15 s countdown (the host can cancel); then the server copies `players/` and `world.json` to `DATA_DIR/backups/<timestamp>/` (newest 10 kept) and wipes. If the backup fails nothing is wiped and the host is told. A reset is dropped if the room empties during the countdown. To restore, stop the server and copy a backup folder's contents back into `DATA_DIR`.


## Party game (`npm run party`)

A server for the party game "Sàn sụp" (branch `party-game`). Rules and netcode live in the world repo
(`packages/party-net`); `apps/server/src/partySocket.ts` only owns sockets, the tick clock and abuse limits.
Each room code is its own party (`/party/<CODE>`); a room exists while someone is in it (up to 32 rooms, 128 sockets).

    PORT=8789 HOST=0.0.0.0 ALLOWED_ORIGINS=http://192.168.1.20:5199 npm run party

Open the web client's address (no parameters): type a name, then "Tạo phòng mới" or enter a friend's code. The page
finds the server at port 8789 of its own host (`?server=ws://host:port/party` overrides). A shared link carries `?room=CODE`.
