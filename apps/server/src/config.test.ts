import { describe, expect, it } from 'vitest';
import { readConfig } from './config';

describe('host config', () => {
  it('defaults to a loopback host, 8 players, any origin', () => {
    expect(readConfig({})).toMatchObject({ host: '127.0.0.1', port: 8788, maxPlayers: 8, allowedOrigins: undefined, allowReset: true, dataDir: './data' });
  });
  it('refuses a network bind without an origin list, unless * is asked for', () => {
    expect(() => readConfig({ HOST: '0.0.0.0' })).toThrow(/ALLOWED_ORIGINS/);
    expect(readConfig({ HOST: '0.0.0.0', ALLOWED_ORIGINS: '*' }).allowedOrigins).toBeUndefined();
    expect(readConfig({ HOST: '0.0.0.0', ALLOWED_ORIGINS: 'http://192.168.1.20:5173/, https://a.example' }).allowedOrigins).toEqual(['http://192.168.1.20:5173', 'https://a.example']);
  });
  it('rejects malformed values instead of falling back silently', () => {
    expect(() => readConfig({ MAX_PLAYERS: 'lots' })).toThrow(/MAX_PLAYERS/);
    expect(() => readConfig({ MAX_PLAYERS: '0' })).toThrow(/MAX_PLAYERS/);
    expect(() => readConfig({ PORT: '99999' })).toThrow(/PORT/);
    expect(() => readConfig({ ALLOWED_ORIGINS: 'play.example.com' })).toThrow(/not an origin/);
    expect(() => readConfig({ ALLOWED_ORIGINS: 'https://a.example/path' })).toThrow(/not an origin/);
  });
  it('ALLOW_RESET=0 turns reset off', () => {
    expect(readConfig({ ALLOW_RESET: '0' }).allowReset).toBe(false);
  });
});
