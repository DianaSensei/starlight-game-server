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
