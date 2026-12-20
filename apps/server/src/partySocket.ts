/**
 * WebSocket front door for a `PartyRoom` (the party game). Owns sockets and timers; all rules stay in
 * `@starlight/party-net`. One room per server: everyone who connects is in the same party.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_CLIENT_MESSAGE_CHARS, PartyRoom, type RoomOptions } from '@starlight/party-net';
import { TICK_HZ } from '@starlight/party-sim';

export interface PartySocketOptions {
  /** URL path that upgrades to a party socket. */
  path?: string;
  /** Allowed `Origin` values. Omit to accept any page (LAN host); set it for a public server. */
  allowedOrigins?: string[];
  /** Total simultaneous sockets, joined or not. */
  maxConnections?: number;
  /** A socket that has not been welcomed by then is closed, so idle connections cannot fill the slots (ms). */
  helloTimeoutMs?: number;
  /** How often to check that connections still answer (ms). One missed check is forgiven, two drop the connection. */
  heartbeatMs?: number;
  /** Overrides for the room (tests shorten the countdown). */
  room?: Partial<Pick<RoomOptions, 'countdownTicks' | 'resultsTicks' | 'graceTicks' | 'lagComp'>>;
  /** Wall clock in ms, for the tick loop. */
  now?: () => number;
}

export interface PartySocket {
  readonly room: PartyRoom;
  readonly connections: number;
  close(): Promise<void>;
}

export function attachPartySocket(http: Server, opts: PartySocketOptions = {}): PartySocket {
  const { path = '/party', allowedOrigins, maxConnections = 64, helloTimeoutMs = 10_000 } = opts;
  const now = opts.now ?? (() => Date.now());
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_CHARS * 4 });
  const sockets = new Map<string, WebSocket>();
  const welcomed = new Set<string>();

  const room = new PartyRoom({
    ...opts.room,
    send: (connId, raw) => {
      if (raw.startsWith('{"t":"welcome"')) welcomed.add(connId);
      const ws = sockets.get(connId);
      if (ws && ws.readyState === ws.OPEN) ws.send(raw);
    },
    close: (connId, reason) => sockets.get(connId)?.close(1008, reason.slice(0, 100)),
    newSeed: () => randomBytes(4).readUInt32BE(0),
    newToken: () => randomBytes(16).toString('hex'),
  });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const refuse = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== path) return refuse(404, 'Not Found');
    if (allowedOrigins && !allowedOrigins.includes(req.headers.origin ?? '')) return refuse(403, 'Forbidden');
    if (sockets.size >= maxConnections) return refuse(503, 'Service Unavailable');
    wss.handleUpgrade(req, socket, head, onConnection);
  };
  http.on('upgrade', onUpgrade);

  const alive = new WeakMap<WebSocket, boolean>();
  function onConnection(ws: WebSocket) {
    const id = randomBytes(8).toString('hex');
    sockets.set(id, ws);
    room.open(id);
    const helloTimer = setTimeout(() => {
      if (!welcomed.has(id)) ws.close(1008, 'no hello');
    }, helloTimeoutMs);
    helloTimer.unref();
    ws.on('message', (data, isBinary) => {
      if (isBinary) return ws.close(1003, 'text only');
      room.receive(id, data.toString('utf8'));
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      sockets.delete(id);
      welcomed.delete(id);
      room.close(id);
    });
    ws.on('error', () => ws.terminate());
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
  }

  // The tick clock: the room counts ticks, this decides when they happen. After a stall it catches up, but never by more than a few.
  const tickMs = 1000 / TICK_HZ;
  let next = now() + tickMs;
  const clock = setInterval(() => {
    const t = now();
    if (t - next > tickMs * 5) next = t - tickMs * 5;
    while (t >= next) {
      room.tick();
      next += tickMs;
    }
  }, Math.floor(tickMs / 3));
  clock.unref();

  const heartbeat = setInterval(() => {
    for (const ws of sockets.values()) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, opts.heartbeatMs ?? 15_000);
  heartbeat.unref();

  return {
    room,
    get connections() {
      return sockets.size;
    },
    async close() {
      clearInterval(clock);
      clearInterval(heartbeat);
      http.off('upgrade', onUpgrade);
      for (const ws of sockets.values()) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}
