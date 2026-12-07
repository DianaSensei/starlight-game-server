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

The wire protocol (`net-protocol`) stays in starlight-world because the game client uses it too. Bumping the submodule is how the server picks up rule or protocol changes.

## Run

```
git clone --recurse-submodules https://github.com/DianaSensei/starlight-game-server
cd starlight-game-server
npm install
npm test
PORT=8788 npm run host       # ws://127.0.0.1:8788/ws
```

Updating the rules: `git -C vendor/starlight-world fetch && git -C vendor/starlight-world checkout <commit>`, run the tests, commit the new pointer. Large GLB models in the submodule are Git LFS pointers; the server does not need them, so clone with `GIT_LFS_SKIP_SMUDGE=1` to skip the download.

## Status

Online milestones M0 to M3 (server side) are done: one or more players per room, movement checks, shared resource nodes, presence, and a 100-bot test. Not done: combat (M4), persistence, accounts, deployment. Load results: see `docs/online/BOT_RESULTS.md` in starlight-world.

License: MIT (see `LICENSE`).

## Resetting the server (host)

The player who opens the game on the same machine as the server is the host (a connection from `127.0.0.1`/`::1` without proxy headers; set `ALLOW_RESET=0` to turn this off). The pause menu then shows "Chủ phòng: đặt lại máy chủ…":

| Scope | Deleted | Kept |
| --- | --- | --- |
| `world` | Shared world: resource nodes, market, beacon, built/removed set dressing, game clock | Every character (farm, bag, level, story), player names/keys, settings |
| `all` | The above, plus every character, online and saved | Settings, the backup |

The host types `RESET`; every player sees a 15 s countdown (the host can cancel); then the server copies `players/` and `world.json` to `DATA_DIR/backups/<timestamp>/` (newest 10 kept) and wipes. If the backup fails nothing is wiped and the host is told. A reset is dropped if the room empties during the countdown. To restore, stop the server and copy a backup folder's contents back into `DATA_DIR`.
