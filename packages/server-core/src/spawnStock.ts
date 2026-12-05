import type { Content } from '@starlight/content/content';

/**
 * How many of a monster a player can plausibly have fought: the zones start
 * full (`max` alive) and refill one monster per `every` seconds, so a client
 * cannot claim kills faster than the world could have spawned them. The
 * server does not simulate the monsters themselves, only this supply.
 */
export interface Stock {
  /** Monsters available per monster id at `at` (ms). */
  have: Record<string, number>;
  at: number;
}

const zonesOf = (content: Content, monster: string) => content.combat.zones.filter((z) => z.monster === monster);

/** Monsters of this kind a player could have in reach right now (Infinity for summoned ones that have no zone). */
export function available(stock: Stock, monster: string, content: Content, now: number): number {
  const zones = zonesOf(content, monster);
  if (!zones.length) return Infinity;
  const cap = zones.reduce((a, z) => a + z.max, 0);
  const rate = zones.reduce((a, z) => a + 1 / z.every, 0); // per second
  const have = stock.have[monster] ?? cap;
  return Math.min(cap, have + (Math.max(0, now - stock.at) / 1000) * rate);
}

/** Takes one monster from the supply. Returns false when none is left. */
export function takeOne(stock: Stock, monster: string, content: Content, now: number): boolean {
  const left = available(stock, monster, content, now);
  if (left === Infinity) return true;
  if (left < 1) return false;
  // Re-base every monster to `now` so one timestamp serves them all.
  for (const m of Object.keys(stock.have)) stock.have[m] = available(stock, m, content, now);
  stock.have[monster] = left - 1;
  stock.at = now;
  return true;
}
