// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { CONTENT } from '@starlight/content/content';
import { PROTOCOL_VERSION, type ServerMessage } from '@starlight/net-protocol';
import { Room } from '@starlight/server-core';
import { newVillage } from '@starlight/sim/village';
import { buildVillage } from '@starlight/sim/world/world';
import { attachGameSocket, type GameSocket } from './gameSocket';

const NODES = buildVillage().nodes;
let http: Server;
let gs: GameSocket;

async function start(opts: { maxMessagesPerSecond?: number; allowedOrigins?: string[]; tickMs?: number; heartbeatMs?: number; helloTimeoutMs?: number; isHost?: () => boolean } = {}) {
  const room = new Room({
    content: CONTENT,
    now: () => Date.now(),
    tickMs: opts.tickMs ?? 1000,
    maxPlayers: 1,
    spawn: { x: 1, y: 1 },
    newState: () => newVillage(CONTENT, [{ id: 'home', x0: 0, y0: 0, w: 4, h: 4, starter: true }], 5, Date.now(), NODES),
  });
  http = createServer();
  gs = attachGameSocket(http, { room, ...opts });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  return `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await gs?.close();
  await new Promise((r) => http?.close(r));
});

/** A tiny client: collects messages and lets a test wait for the next one of a type. */
function client(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  const got: ServerMessage[] = [];
  const waiters: { t: string; res: (m: ServerMessage) => void }[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    got.push(m);
    for (const w of [...waiters]) if (w.t === m.t) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
  });
  const next = <T extends ServerMessage['t']>(t: T) =>
    new Promise<Extract<ServerMessage, { t: T }>>((res, rej) => {
      const hit = got.find((m) => m.t === t);
      if (hit) { got.splice(got.indexOf(hit), 1); return res(hit as never); }
      const to = setTimeout(() => rej(new Error(`timeout waiting for ${t}`)), 3000);
      waiters.push({ t, res: (m) => { clearTimeout(to); got.splice(got.indexOf(m), 1); res(m as never); } });
    });
  const open = new Promise<void>((r, j) => { ws.on('open', () => r()); ws.on('error', j); });
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  return { ws, next, open, closed, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

describe('game socket (real WebSocket)', () => {
  it('drops a connection that stops answering pings and frees its slot', async () => {
    const url = await start({ heartbeatMs: 40 });
    const dead = new WebSocket(`${url}/ws`, { autoPong: false });
    const closed = new Promise<void>((r) => dead.on('close', () => r()));
    await new Promise<void>((r) => dead.on('open', () => r()));
    dead.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Ghost' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(gs.connections).toBe(1);
    await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('never dropped')), 1500))]);
    await new Promise((r) => setTimeout(r, 50));
    expect(gs.connections).toBe(0);
    // maxPlayers is 1 here: the next player gets the slot the ghost held
    const live = client(`${url}/ws`);
    await live.open;
    live.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai' });
    await live.next('welcome');
    live.ws.close();
  });

  it('hello, snapshot, a farm command and its result', async () => {
    const url = await start();
    const c = client(`${url}/ws`);
    await c.open;
    c.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai' });
    expect((await c.next('welcome')).v).toBe(PROTOCOL_VERSION);
    const snap = await c.next('snapshot');
    expect(snap.state.seed).toBe(5);
    c.send({ t: 'cmd', seq: 1, action: { kind: 'till', x: 0, y: 0 } });
    const r = await c.next('result');
    expect(r).toMatchObject({ seq: 1, ok: true });
    const after = await c.next('snapshot');
    expect(after.state.plots[0].tiles[0].soil).toBe('tilled');
    c.ws.close();
  });

  it('a connection from this machine is the host; one behind a proxy header, or with the check off, is not', async () => {
    const url = await start();
    const local = client(`${url}/ws`);
    await local.open;
    local.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai' });
    expect((await local.next('welcome')).host).toBe(true);
    local.ws.close();
    await gs.close();
    await new Promise((r) => http.close(r));
    const url2 = await start();
    const proxied = client(`${url2}/ws`, { 'x-forwarded-for': '10.0.0.7' });
    await proxied.open;
    proxied.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai' });
    expect((await proxied.next('welcome')).host).toBeUndefined();
    proxied.send({ t: 'admin', op: 'reset', scope: 'all', confirm: 'RESET' });
    expect((await proxied.next('error')).code).toBe('forbidden');
    proxied.ws.close();
    await gs.close();
    await new Promise((r) => http.close(r));
    const url3 = await start({ isHost: () => false });
    const off = client(`${url3}/ws`);
    await off.open;
    off.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai' });
    expect((await off.next('welcome')).host).toBeUndefined();
    off.ws.close();
  });

  it('answers garbage with an error and keeps the connection', async () => {
    const url = await start();
    const c = client(`${url}/ws`);
    await c.open;
    c.ws.send('not json');
    expect((await c.next('error')).code).toBe('bad-message');
    c.send({ t: 'ping', n: 9 });
    expect((await c.next('pong')).n).toBe(9);
    c.ws.close();
  });

  it('second player is refused (room of one) and the seat frees when the first leaves', async () => {
    const url = await start();
    const a = client(`${url}/ws`);
    await a.open;
    a.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'A' });
    await a.next('welcome');
    const b = client(`${url}/ws`);
    await b.open;
    b.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'B' });
    expect((await b.next('error')).code).toBe('room-full');
    a.ws.close();
    await a.closed;
    await new Promise((r) => setTimeout(r, 50));
    b.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'B' });
    await b.next('welcome');
    b.ws.close();
  });

  it('rate limit closes a flooding connection', async () => {
    const url = await start({ maxMessagesPerSecond: 5 });
    const c = client(`${url}/ws`);
    await c.open;
    for (let i = 0; i < 20; i++) c.send({ t: 'ping', n: i });
    expect(await c.closed).toBe(1008);
  });

  it('wrong path and disallowed origin are refused at the upgrade', async () => {
    const url = await start({ allowedOrigins: ['http://good.example'] });
    const bad = client(`${url}/other`);
    await expect(bad.open).rejects.toBeDefined();
    const evil = client(`${url}/ws`, { Origin: 'http://evil.example' });
    await expect(evil.open).rejects.toBeDefined();
    const good = client(`${url}/ws`, { Origin: 'http://good.example' });
    await good.open;
    good.ws.close();
  });

  it('ticks push events to the client', async () => {
    const url = await start({ tickMs: 100 });
    const c = client(`${url}/ws`);
    await c.open;
    c.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'T' });
    await c.next('welcome');
    // Time passes on the server clock; the next snapshot after a tick reflects advance().
    const first = await c.next('snapshot');
    const later = await c.next('snapshot');
    expect(later.state.gameMs).toBeGreaterThan(first.state.gameMs);
    c.ws.close();
  });

  it('a page from another site is not the host even when it connects over loopback', async () => {
    const url = await start();
    const evil = client(`${url}/ws`, { origin: 'https://evil.example' });
    await evil.open;
    evil.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mallory' });
    expect((await evil.next('welcome')).host).toBeUndefined();
    evil.send({ t: 'admin', op: 'reset', scope: 'all', confirm: 'RESET' });
    expect((await evil.next('error')).code).toBe('forbidden');
    evil.ws.close();
    await gs.close();
    await new Promise((r) => http.close(r));
    const url2 = await start();
    const page = client(`${url2}/ws`, { origin: 'http://localhost:5173' });
    await page.open;
    page.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Mai' });
    expect((await page.next('welcome')).host).toBe(true);
    page.ws.close();
  });

  it('closes a connection that never says hello, and frees its slot', async () => {
    const url = await start({ helloTimeoutMs: 60 });
    const idle = client(`${url}/ws`);
    await idle.open;
    expect(gs.connections).toBe(1);
    expect(await idle.closed).toBe(1008);
    await new Promise((r) => setTimeout(r, 20));
    expect(gs.connections).toBe(0);
  });
});
