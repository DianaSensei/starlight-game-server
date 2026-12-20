// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { PartyClient } from '@starlight/party-net';
import { attachPartySocket, type PartySocket } from './partySocket';

let http: Server;
let ps: PartySocket;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function start(opts: Parameters<typeof attachPartySocket>[1] = {}) {
  http = createServer();
  ps = attachPartySocket(http, { room: { countdownTicks: 6, resultsTicks: 20 }, ...opts });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  return `ws://127.0.0.1:${(http.address() as AddressInfo).port}/party/ROOM1`;
}

const stoppers: (() => void)[] = [];
afterEach(async () => {
  for (const s of stoppers.splice(0)) s();
  await ps?.close();
  await new Promise((r) => http?.close(r));
});

/** A real PartyClient on a real socket, updated 60 times a second. */
function player(url: string, name: string, keys = () => ({ mx: 0, mz: 0, shove: false, dash: false })) {
  let ws!: WebSocket;
  const client = new PartyClient({ name, now: () => performance.now(), send: (raw) => ws?.readyState === WebSocket.OPEN && ws.send(raw) });
  const connect = () => {
    ws = new WebSocket(url);
    ws.on('open', () => client.onOpen());
    ws.on('message', (d) => client.receive(d.toString('utf8')));
    ws.on('close', () => client.onClose());
    ws.on('error', () => {});
  };
  connect();
  const timer = setInterval(() => client.update(keys), 1000 / 60);
  stoppers.push(() => {
    clearInterval(timer);
    ws.terminate();
  });
  return { client, drop: () => ws.terminate(), reconnect: connect, get ws() { return ws; } };
}

async function until(fn: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(20);
  }
  throw new Error('timeout');
}

describe('party socket (real WebSocket)', () => {
  it('two clients join, ready up, play a round and see each other', async () => {
    const url = await start();
    const a = player(url, 'An', () => ({ mx: 1, mz: 0, shove: false, dash: false }));
    const b = player(url, 'Binh');
    await until(() => a.client.status === 'online' && b.client.status === 'online');
    await until(() => a.client.view().roster.length === 2 && b.client.view().roster.length === 2);
    expect(a.client.view().roster.map((r) => r.name)).toEqual(['An', 'Binh']);
    a.client.setReady(true);
    b.client.setReady(true);
    await until(() => a.client.view().phase === 'playing');
    await until(() => a.client.view().bodies.length === 2 && b.client.view().bodies.length === 2);
    const startX = a.client.view().bodies.find((x) => x.mine)!.x;
    await sleep(500);
    expect(a.client.view().bodies.find((x) => x.mine)!.x).toBeGreaterThan(startX + 0.5);
    // B sees A on the move too, not frozen.
    const aOnB = () => b.client.view().bodies.find((x) => x.id === a.client.me)!.x;
    const before = aOnB();
    await sleep(500);
    expect(Math.abs(aOnB() - before)).toBeGreaterThan(0.3);
    await until(() => a.client.view().phase === 'results', 40_000);
  }, 60_000);

  it('gives a dropped player their seat back', async () => {
    const url = await start({ room: { graceTicks: 150 } });
    const a = player(url, 'An');
    player(url, 'Binh');
    await until(() => a.client.status === 'online');
    const id = a.client.me;
    a.drop();
    await until(() => a.client.status === 'reconnecting');
    a.reconnect();
    await until(() => a.client.status === 'online');
    expect(a.client.me).toBe(id);
    expect(ps.roomOf('ROOM1')!.players.size).toBe(2);
  });

  it('refuses a page that is not allowed, and a wrong path', async () => {
    const url = await start({ allowedOrigins: ['http://good.example'] });
    const code = (u: string, origin?: string) =>
      new Promise<number>((res) => {
        const ws = new WebSocket(u, { headers: origin ? { origin } : {} });
        ws.on('unexpected-response', (_r, r) => res(r.statusCode ?? 0));
        ws.on('open', () => res(101));
        ws.on('error', () => {});
      });
    expect(await code(url, 'http://evil.example')).toBe(403);
    expect(await code(url.replace('/party/ROOM1', '/other'), 'http://good.example')).toBe(404);
    expect(await code(url, 'http://good.example')).toBe(101);
  });

  it('survives garbage, closes binary frames, and drops a socket that never says hello', async () => {
    const url = await start({ helloTimeoutMs: 200 });
    const ws = new WebSocket(url);
    await new Promise((r) => ws.on('open', r));
    for (const junk of ['', '{', 'null', '{"t":"nope"}', 'x'.repeat(5000)]) ws.send(junk);
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    expect(await closed).toBeLessThanOrEqual(1009); // closed: no hello (1008) or too big (1009)
    const bin = new WebSocket(url);
    await new Promise((r) => bin.on('open', r));
    const binClosed = new Promise<number>((r) => bin.on('close', (c) => r(c)));
    bin.send(Buffer.from([1, 2, 3]));
    expect(await binClosed).toBe(1003);
    // The server still works afterwards.
    const a = player(url, 'An');
    await until(() => a.client.status === 'online');
    expect(ps.connections).toBeGreaterThanOrEqual(1);
  });

  it('keeps rooms apart, clears empty ones, and refuses bad codes and too many rooms', async () => {
    const base = (await start({ maxRooms: 2, sweepMs: 50, room: { graceTicks: 1, countdownTicks: 6, resultsTicks: 20 } })).replace('/ROOM1', '');
    const a = player(`${base}/abc12`, 'An'); // any case
    const b = player(`${base}/ABC12`, 'Binh');
    const c = player(`${base}/XYZ99`, 'Chi');
    await until(() => a.client.status === 'online' && b.client.status === 'online' && c.client.status === 'online');
    await until(() => a.client.view().roster.length === 2);
    expect(a.client.view().roster.map((r) => r.name)).toEqual(['An', 'Binh']);
    expect(c.client.view().roster.map((r) => r.name)).toEqual(['Chi']);
    expect(ps.roomCount).toBe(2);
    // A third room is refused while two are open; a bad code is not found.
    const status = (u: string) =>
      new Promise<number>((res) => {
        const ws = new WebSocket(u);
        ws.on('unexpected-response', (_r, r) => res(r.statusCode ?? 0));
        ws.on('open', () => {
          ws.terminate();
          res(101);
        });
        ws.on('error', () => {});
      });
    expect(await status(`${base}/NEW77`)).toBe(503);
    expect(await status(`${base}/ab`)).toBe(404);
    expect(await status(`${base}/ABC12`)).toBe(101); // joining an open room is still fine
    // Everyone leaves: the room goes away once its grace is over.
    c.drop();
    await until(() => ps.roomCount === 1, 8000);
    expect(ps.roomOf('XYZ99')).toBeUndefined();
    expect(ps.roomOf('ABC12')).toBeDefined();
  });

  it('the host chooses the game and the other player sees it', async () => {
    const url = await start();
    const a = player(url, 'An');
    const b = player(url, 'Binh');
    await until(() => a.client.status === 'online' && b.client.status === 'online');
    await until(() => a.client.view().roster.length === 2 && b.client.view().roster.length === 2);
    const host = a.client.view().host ? a : b;
    const guest = host === a ? b : a;
    expect(guest.client.view().host).toBe(false);
    host.client.pickGame('sweep');
    await until(() => guest.client.view().game === 'sweep');
    host.client.setReady(true);
    guest.client.setReady(true);
    await until(() => guest.client.view().phase === 'playing');
    expect(host.client.view().game).toBe('sweep');
  });
});

describe('public room list', () => {
  const get = async (url: string, origin?: string) => {
    const r = await fetch(url, origin ? { headers: { origin } } : {});
    return { status: r.status, cors: r.headers.get('access-control-allow-origin'), body: r.status === 200 ? await r.json() : null };
  };

  it('lists only rooms that asked for it, with who hosts and how many play', async () => {
    const url = await start();
    const base = url.replace('ws://', 'http://').replace('/party/ROOM1', '');
    const pub = new PartyClient({ name: 'An', now: () => performance.now(), send: (raw) => wsA.send(raw), isPublic: true });
    const wsA = new WebSocket(url.replace('ROOM1', 'PUB12'));
    wsA.on('open', () => pub.onOpen());
    wsA.on('message', (d) => pub.receive(d.toString('utf8')));
    stoppers.push(() => wsA.terminate());
    const priv = player(url.replace('ROOM1', 'PRIV1'), 'Bo');
    await until(() => ps.publicRooms().length === 1 && priv.client.status === 'online');
    const res = await get(`${base}/rooms`);
    expect(res.status).toBe(200);
    expect(res.cors).toBe('*');
    expect(res.body).toEqual([{ code: 'PUB12', game: 'collapse', players: 1, max: 8, inRound: false, host: 'An' }]);
  });

  it('only answers pages whose origin may connect when origins are restricted', async () => {
    const url = await start({ allowedOrigins: ['http://good.example'] });
    const base = url.replace('ws://', 'http://').replace('/party/ROOM1', '');
    expect((await get(`${base}/rooms`, 'http://good.example')).cors).toBe('http://good.example');
    expect((await get(`${base}/rooms`, 'http://evil.example')).status).toBe(403);
    expect((await get(`${base}/rooms`)).status).toBe(403);
  });
});
