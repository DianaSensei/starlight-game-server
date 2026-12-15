/**
 * WebSocket front door for a `Room` (online M2b). Owns sockets, timers and
 * abuse limits; all game rules stay in `@starlight/server-core`.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { encode, MAX_MESSAGE_CHARS, type ServerMessage } from '@starlight/net-protocol';
import { encodedText, Room, type Outbound } from '@starlight/server-core';

export interface GameSocketOptions {
  room: Room;
  /** URL path that upgrades to a game socket. */
  path?: string;
  /** Allowed `Origin` header values. Omit to accept any (LAN host); set it for a public server. */
  allowedOrigins?: string[];
  /** Messages per second one connection may send before it is closed. */
  maxMessagesPerSecond?: number;
  /** Total simultaneous sockets (joined or not). Default: twice the room's players, at least 16. */
  maxConnections?: number;
  /** A socket that has not said hello by then is closed, so idle connections cannot fill the slots (ms, default 10 000). */
  helloTimeoutMs?: number;
  /** How often positions of other players are sent, in ms (default 100). */
  presenceMs?: number;
  /** How often to check that connections still answer (ms). A connection that missed one check is dropped at the next. */
  heartbeatMs?: number;
  /** Which connections count as the host (may reset the room). Default: from this machine, not through a proxy. `() => false` turns it off. */
  isHost?: (req: IncomingMessage) => boolean;
}

const isLoopbackName = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';

/** The host is whoever connects from the machine the server runs on. A request that carries proxy headers is never the host: behind a reverse proxy every client would look local.
 * A browser page from another site can also open a socket to 127.0.0.1, so a request whose `Origin` is not a loopback address is never the host either (no `Origin` means a native client). */
export function isLocalHost(req: IncomingMessage): boolean {
  const a = req.socket.remoteAddress;
  if (a !== '127.0.0.1' && a !== '::1' && a !== '::ffff:127.0.0.1') return false;
  const h = req.headers;
  if (h['x-forwarded-for'] || h['forwarded'] || h['x-real-ip']) return false;
  if (h.origin !== undefined) {
    try {
      if (!isLoopbackName(new URL(h.origin).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export interface GameSocket {
  close(): Promise<void>;
  readonly connections: number;
}

export function attachGameSocket(http: Server, opts: GameSocketOptions): GameSocket {
  const { room, path = '/ws', allowedOrigins, maxMessagesPerSecond = 30, maxConnections = Math.max(16, room.maxPlayers * 2), helloTimeoutMs = 10_000 } = opts;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_CHARS * 4 });
  const sockets = new Map<string, WebSocket>();

  const deliver = (out: Outbound[]) => {
    // A message sent to many players (a broadcast) is the same object for each: it is turned into text once.
    const texts = new Map<ServerMessage, string>();
    for (const { to, msg } of out) {
      const ws = sockets.get(to);
      if (!ws || ws.readyState !== ws.OPEN) continue;
      let text = texts.get(msg);
      if (text === undefined) texts.set(msg, (text = encodedText(msg) ?? encode(msg)));
      ws.send(text);
    }
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const refuse = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== path) return refuse(404, 'Not Found');
    if (allowedOrigins && !allowedOrigins.includes(req.headers.origin ?? '')) return refuse(403, 'Forbidden');
    if (sockets.size >= maxConnections) return refuse(503, 'Service Unavailable');
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, (opts.isHost ?? isLocalHost)(req)));
  };
  http.on('upgrade', onUpgrade);

  function onConnection(ws: WebSocket, host: boolean) {
    const id = randomBytes(8).toString('hex');
    sockets.set(id, ws);
    if (host) room.markHost(id);
    // Connecting and saying nothing holds a slot; give the client a moment to join, then let go.
    const helloTimer = setTimeout(() => {
      if (room.positionOf(id) === null) ws.close(1008, 'no hello');
    }, helloTimeoutMs);
    helloTimer.unref();
    let windowStart = Date.now();
    let count = 0;
    ws.on('message', (data, isBinary) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        count = 0;
      }
      if (++count > maxMessagesPerSecond) return ws.close(1008, 'rate limit');
      if (isBinary) return ws.close(1003, 'text only');
      deliver(room.receive(id, data.toString('utf8')));
      for (const k of room.takeKicked()) sockets.get(k)?.close(1008, 'too many requests');
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      sockets.delete(id);
      room.leave(id);
    });
    ws.on('error', () => ws.terminate());
    // A device that sleeps or drops off wifi never closes its socket; without this it would hold its slot until TCP gives up.
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
  }

  const alive = new WeakMap<WebSocket, boolean>();
  const heartbeat = setInterval(() => {
    for (const ws of sockets.values()) {
      if (alive.get(ws) === false) {
        ws.terminate(); // fires 'close', which frees the player's slot
        continue;
      }
      alive.set(ws, false);
      try { ws.ping(); } catch { ws.terminate(); }
    }
  }, opts.heartbeatMs ?? 15_000);
  heartbeat.unref();

  const timer = setInterval(() => deliver(room.tick()), room.tickMs);
  timer.unref();
  // Positions go out faster than the world ticks, so other players glide instead of stepping once a second.
  const presenceTimer = setInterval(() => deliver(room.presenceTick()), opts.presenceMs ?? 100);
  presenceTimer.unref();

  return {
    get connections() {
      return sockets.size;
    },
    async close() {
      clearInterval(timer);
      clearInterval(presenceTimer);
      clearInterval(heartbeat);
      http.off('upgrade', onUpgrade);
      for (const ws of sockets.values()) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}
