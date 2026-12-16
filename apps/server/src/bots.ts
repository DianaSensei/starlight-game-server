/**
 * Load test: N bots over real WebSockets against an in-process host.
 *
 *   npm run bots -- 100 20      # 100 bots, 20 seconds
 *
 * Reports server tick cost, bytes per client and command outcomes. Numbers
 * depend on the machine; run it on the hardware you plan to host on.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { Room } from '@starlight/server-core';
import { newVillage } from '@starlight/sim/village';
import { buildVillage, walkable } from '@starlight/sim/world/world';
import { pickNodeSpot } from '@starlight/sim/world/nodeSpots';
import { attachGameSocket } from './gameSocket';

export interface BotReport {
  bots: number;
  seconds: number;
  joined: number;
  refused: number;
  tickMsP50: number;
  tickMsP99: number;
  tickMsMax: number;
  ticks: number;
  bytesPerClientPerSec: number;
  messagesPerClientPerSec: number;
  commandsOk: number;
  commandsFailed: number;
  maxPresenceSeen: number;
  /** Share of received bytes by message type (percent). */
  bytesShare: Record<string, number>;
}

const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : 0);

export async function runBots(bots: number, seconds: number, tickMs = 1000): Promise<BotReport> {
  const world = buildVillage();
  const room = new Room({
    content: CONTENT,
    now: () => Date.now(),
    tickMs,
    maxPlayers: bots,
    nodes: world.nodes,
    walkable: (x, y) => walkable(world, x, y),
    spawn: { x: world.parcels[0].x0 + 1.5, y: world.parcels[0].y0 + 1.5 }, // on the home plot: farming needs the player within reach of the tile
    parcels: world.parcels,
    placeNode: (state, id, occupied) => {
      for (let i = 0; i < 30; i++) {
        const at = pickNodeSpot(world, state, id, world.spawn, Math.random);
        if (!at || !occupied.has(`${at.x},${at.y}`)) return at;
      }
      return null;
    },
    newState: () => newVillage(CONTENT, world.parcels, 7, Date.now(), world.nodes),
  });
  const tickTimes: number[] = [];
  const realTick = room.tick.bind(room);
  room.tick = () => {
    const t0 = performance.now();
    const out = realTick();
    tickTimes.push(performance.now() - t0);
    return out;
  };
  const http = createServer();
  const gs = attachGameSocket(http, { room, maxConnections: bots + 8, maxMessagesPerSecond: 60 });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws`;

  const byType: Record<string, number> = {};
  let joined = 0, refused = 0, bytes = 0, msgs = 0, ok = 0, failed = 0, maxPresence = 0;
  const sockets: WebSocket[] = [];
  const timers: NodeJS.Timeout[] = [];

  const spawnBot = (i: number) =>
    new Promise<void>((resolve) => {
      const ws = new WebSocket(url);
      sockets.push(ws);
      let seq = 0;
      let x = world.parcels[0].x0 + 1.5, y = world.parcels[0].y0 + 1.5;
      let rng = (i + 1) * 2654435761;
      const rand = () => ((rng = (rng * 1664525 + 1013904223) >>> 0) / 4294967296);
      ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: `bot${i}` })));
      ws.on('message', (d) => {
        const raw = d.toString();
        bytes += raw.length;
        msgs++;
        const m = JSON.parse(raw) as ServerMessage;
        byType[m.t] = (byType[m.t] ?? 0) + raw.length;
        if (m.t === 'welcome') {
          joined++;
          resolve();
          // Walk a step 5 times a second, farm a command every 2 seconds.
          timers.push(setInterval(() => {
            const nx = x + (rand() - 0.5) * 1.6, ny = y + (rand() - 0.5) * 1.6;
            if (walkable(world, Math.round(nx), Math.round(ny))) { x = nx; y = ny; }
            ws.send(JSON.stringify({ t: 'move', seq: ++seq, x, y }));
          }, 200));
          timers.push(setInterval(() => {
            // The home plot is where the map puts it (not at 0,0).
            const home = world.parcels[0];
            const fx = home.x0 + Math.floor(rand() * 4);
            const fy = home.y0;
            const action = [{ kind: 'till', x: fx, y: fy }, { kind: 'buy', crop: 'turnip', qty: 1 }, { kind: 'plant', x: fx, y: fy, crop: 'turnip' }, { kind: 'water', x: fx, y: fy }][Math.floor(rand() * 4)];
            ws.send(JSON.stringify({ t: 'cmd', seq: ++seq, action }));
          }, 2000));
        } else if (m.t === 'error') {
          if (m.code === 'room-full') refused++;
          resolve();
        } else if (m.t === 'result') {
          if (m.ok) ok++; else failed++;
        } else if (m.t === 'correct') {
          x = m.x; y = m.y;
        } else if (m.t === 'presence') {
          maxPresence = Math.max(maxPresence, m.others.length);
        }
      });
      ws.on('error', () => resolve());
    });

  await Promise.all(Array.from({ length: bots }, (_, i) => spawnBot(i)));
  tickTimes.length = 0;
  bytes = msgs = 0;
  for (const k of Object.keys(byType)) delete byType[k];
  await new Promise((r) => setTimeout(r, seconds * 1000));
  const measured = { bytes, msgs, ticks: tickTimes.slice(), byType: { ...byType } };

  timers.forEach(clearInterval);
  sockets.forEach((s) => s.terminate());
  await gs.close();
  await new Promise((r) => http.close(r));

  const n = Math.max(1, joined);
  return {
    bots, seconds, joined, refused,
    tickMsP50: round(pct(measured.ticks, 0.5)), tickMsP99: round(pct(measured.ticks, 0.99)), tickMsMax: round(Math.max(0, ...measured.ticks)), ticks: measured.ticks.length,
    bytesPerClientPerSec: Math.round(measured.bytes / n / seconds), messagesPerClientPerSec: round(measured.msgs / n / seconds),
    commandsOk: ok, commandsFailed: failed, maxPresenceSeen: maxPresence,
    bytesShare: Object.fromEntries(Object.entries(measured.byType).map(([k, v]) => [k, Math.round((v / Math.max(1, measured.bytes)) * 100)])),
  };
}

const round = (v: number) => Math.round(v * 100) / 100;

if (process.argv[1]?.endsWith('bots.mjs')) {
  const bots = Number(process.argv[2] ?? 100);
  const seconds = Number(process.argv[3] ?? 20);
  runBots(bots, seconds).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  });
}
