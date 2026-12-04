// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { runBots } from './bots';

describe('bot load smoke test', () => {
  it('20 bots join over real sockets, move, farm and see each other; ticks stay cheap', async () => {
    const r = await runBots(20, 3, 500);
    expect(r.joined).toBe(20);
    expect(r.refused).toBe(0);
    expect(r.commandsOk).toBeGreaterThan(0);
    expect(r.maxPresenceSeen).toBeGreaterThan(0);
    expect(r.ticks).toBeGreaterThan(2);
    expect(r.tickMsP99).toBeLessThan(250); // loose: CI machines vary; real limits are measured with npm run bots
  }, 30_000);
});
