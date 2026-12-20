/**
 * WebSocket front door for a `PartyRoom` (the party game). Owns sockets and timers; all rules stay in
 * `@starlight/party-net`. Many rooms: the code in the URL picks the party, and a room exists while someone is in it.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_CLIENT_MESSAGE_CHARS, normalizeRoomCode, PartyRoom, type PublicRoomInfo, type RoomOptions } from '@starlight/party-net';
import { TICK_HZ } from '@starlight/party-sim';

export interface PartySocketOptions {
  /** URL prefix that upgrades to a party socket: `/party/<CODE>` joins (or opens) the room with that code. */
  path?: string;
  /** Allowed `Origin` values. Omit to accept any page (LAN host); set it for a public server. */
  allowedOrigins?: string[];
  /** Total simultaneous sockets, joined or not, over all rooms. */
  maxConnections?: number;
  /** Rooms open at once. */
  maxRooms?: number;
  /** A socket that has not been welcomed by then is closed, so idle connections cannot fill the slots (ms). */
  helloTimeoutMs?: number;
  /** How often to check that connections still answer (ms). One missed check is forgiven, two drop the connection. */
  heartbeatMs?: number;
  /** How often empty rooms are cleared away (ms). */
  sweepMs?: number;
  /** Overrides for every room (tests shorten the countdown). */
  room?: Partial<Pick<RoomOptions, 'countdownTicks' | 'resultsTicks' | 'graceTicks' | 'lagComp'>>;
  /** Wall clock in ms, for the tick loop. */
  now?: () => number;
}

export interface PartySocket {
  /** The room with this code, if it is open. */
  roomOf(code: string): PartyRoom | undefined;
  readonly roomCount: number;
  readonly connections: number;
  /** Rooms that asked to be listed, newest activity not tracked: at most 50. */
  publicRooms(): PublicRoomInfo[];
  close(): Promise<void>;
}

export function attachPartySocket(http: Server, opts: PartySocketOptions = {}): PartySocket {
  const { path = '/party', allowedOrigins, maxConnections = 128, maxRooms = 32, helloTimeoutMs = 10_000 } = opts;
  const now = opts.now ?? (() => Date.now());
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_CHARS * 4 });
  const sockets = new Map<string, { ws: WebSocket; code: string }>();
  const welcomed = new Set<string>();
  const rooms = new Map<string, PartyRoom>();

  const makeRoom = (): PartyRoom =>
    new PartyRoom({
      ...opts.room,
      send: (connId, raw) => {
        if (raw.startsWith('{"t":"welcome"')) welcomed.add(connId);
        const ws = sockets.get(connId)?.ws;
        if (ws && ws.readyState === ws.OPEN) ws.send(raw);
      },
      close: (connId, reason) => sockets.get(connId)?.ws.close(1008, reason.slice(0, 100)),
      newSeed: () => randomBytes(4).readUInt32BE(0),
      newToken: () => randomBytes(16).toString('hex'),
    });

  /** `/party/ABC12` gives "ABC12" (any case); `/party` alone is the room "MAIN"; anything else is null. */
  const codeOf = (pathname: string): string | null => {
    if (pathname === path) return 'MAIN';
    if (!pathname.startsWith(path + '/')) return null;
    return normalizeRoomCode(decodeURIComponent(pathname.slice(path.length + 1)));
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const refuse = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    let code: string | null;
    try {
      code = codeOf(new URL(req.url ?? '/', 'http://x').pathname);
    } catch {
      code = null;
    }
    if (!code) return refuse(404, 'Not Found');
    if (allowedOrigins && !allowedOrigins.includes(req.headers.origin ?? '')) return refuse(403, 'Forbidden');
    if (sockets.size >= maxConnections) return refuse(503, 'Service Unavailable');
    if (!rooms.has(code) && rooms.size >= maxRooms) return refuse(503, 'Service Unavailable');
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, code));
  };
  http.on('upgrade', onUpgrade);

  const publicRooms = (): PublicRoomInfo[] => {
    const out: PublicRoomInfo[] = [];
    for (const [code, r] of rooms) {
      const info = r.publicInfo(code);
      if (info) out.push(info);
      if (out.length >= 50) break;
    }
    return out;
  };
  // GET /rooms: the public list, for the launcher. Another page may read it only if its origin may also connect.
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://x').pathname;
    } catch {
      return;
    }
    if (pathname !== '/rooms') return;
    const origin = req.headers.origin;
    const mayRead = !allowedOrigins || (origin !== undefined && allowedOrigins.includes(origin));
    if (!mayRead) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': allowedOrigins ? (origin as string) : '*', vary: 'Origin' });
    res.end(JSON.stringify(req.method === 'GET' ? publicRooms() : []));
  };
  http.prependListener('request', onRequest);

  const alive = new WeakMap<WebSocket, boolean>();
  function onConnection(ws: WebSocket, code: string) {
    let room = rooms.get(code);
    if (!room) rooms.set(code, (room = makeRoom()));
    const id = randomBytes(8).toString('hex');
    sockets.set(id, { ws, code });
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

  // The tick clock: rooms count ticks, this decides when they happen. After a stall it catches up, but never by more than a few.
  const tickMs = 1000 / TICK_HZ;
  let next = now() + tickMs;
  const clock = setInterval(() => {
    const t = now();
    if (t - next > tickMs * 5) next = t - tickMs * 5;
    while (t >= next) {
      for (const r of rooms.values()) r.tick();
      next += tickMs;
    }
  }, Math.floor(tickMs / 3));
  clock.unref();

  // A room with nobody connected and nobody waiting to come back is forgotten.
  const sweep = setInterval(() => {
    for (const [code, r] of rooms) if (r.connectionCount === 0 && r.players.size === 0) rooms.delete(code);
  }, opts.sweepMs ?? 5_000);
  sweep.unref();

  const heartbeat = setInterval(() => {
    for (const { ws } of sockets.values()) {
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
    roomOf: (code) => rooms.get(code),
    get roomCount() {
      return rooms.size;
    },
    publicRooms,
    get connections() {
      return sockets.size;
    },
    async close() {
      clearInterval(clock);
      clearInterval(sweep);
      clearInterval(heartbeat);
      http.off('upgrade', onUpgrade);
      http.off('request', onRequest);
      for (const { ws } of sockets.values()) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}
