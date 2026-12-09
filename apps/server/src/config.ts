/** Settings read from the environment, checked once at start so a typo fails loudly instead of running with a surprise value. */

export interface HostConfig {
  port: number;
  host: string;
  maxPlayers: number;
  /** Allowed `Origin` values; undefined = any origin (only for a loopback bind or an explicit `ALLOWED_ORIGINS=*`). */
  allowedOrigins?: string[];
  allowReset: boolean;
  dataDir: string;
}

export const DEFAULT_MAX_PLAYERS = 8;

const isLoopbackHost = (h: string) => h === '127.0.0.1' || h === '::1' || h === 'localhost';

function int(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  return n;
}

/** Read and validate the environment. Throws a message fit to print. */
export function readConfig(env: Record<string, string | undefined>): HostConfig {
  const host = env.HOST || '127.0.0.1';
  const port = int('PORT', env.PORT, 8788, 1, 65535);
  const maxPlayers = int('MAX_PLAYERS', env.MAX_PLAYERS, DEFAULT_MAX_PLAYERS, 1, 5000);
  const raw = env.ALLOWED_ORIGINS?.trim();
  let allowedOrigins: string[] | undefined;
  if (raw && raw !== '*') {
    allowedOrigins = raw.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
    for (const o of allowedOrigins) {
      try {
        if (new URL(o).origin !== o) throw new Error();
      } catch {
        throw new Error(`ALLOWED_ORIGINS has "${o}", which is not an origin like https://play.example.com`);
      }
    }
  } else if (!raw && !isLoopbackHost(host)) {
    // Listening beyond this machine without saying which web pages may connect is how a stranger's page ends up driving your server.
    throw new Error(`HOST=${host} opens the server to the network, so set ALLOWED_ORIGINS (comma-separated, e.g. http://192.168.1.20:5173) or ALLOWED_ORIGINS=* to accept any page on purpose`);
  }
  return { port, host, maxPlayers, allowedOrigins, allowReset: env.ALLOW_RESET !== '0', dataDir: env.DATA_DIR || './data' };
}
