import { describe, expect, it } from 'vitest';
import { applyStateDelta, encode } from '@starlight/net-protocol';
import type { VillageState } from '@starlight/sim/village';
import { joinParts, partsOf, StateStream } from './stateStream';

const asState = (o: object) => o as unknown as VillageState;

describe('partsOf / joinParts', () => {
  it('give the same text as JSON.stringify, also with undefined fields, arrays, nesting and numeric keys', () => {
    const cases: object[] = [
      {},
      { a: 1, b: 'x', c: null, d: undefined, e: [1, undefined, { f: 2 }] },
      { npcs: { mira: { h: 1, gone: undefined }, tam: undefined, 2: 'two', 1: 'one' }, empty: {} },
      { when: new Date(0), deep: { a: { b: { c: [1, 2] } } } },
    ];
    for (const c of cases) expect(joinParts(partsOf(c))).toBe(JSON.stringify(c));
  });
});

describe('StateStream', () => {
  const step = (s: StateStream, o: object, tick = 1) => {
    const parts = partsOf(o);
    return s.next(asState(o), parts, joinParts(parts), tick);
  };

  it('a client without deltas always gets the plain snapshot it got before', () => {
    const s = new StateStream(false);
    const a = step(s, { gameMs: 1 });
    const b = step(s, { gameMs: 2 });
    expect(a.msg).toEqual({ t: 'snapshot', tick: 1, state: { gameMs: 1 } });
    expect(b.msg.t).toBe('snapshot');
    expect(b.text).toBe(encode(b.msg));
  });

  it('a delta client gets a numbered snapshot, then only what changed, and the deltas rebuild the state', () => {
    const s = new StateStream(true);
    const states = [
      { v: 1, gameMs: 0, gold: 5, npcs: { mira: { h: 1 }, tam: { h: 2 } }, plots: [{ id: 'a', crop: null }], big: 'x'.repeat(500) },
      { v: 1, gameMs: 1000, gold: 5, npcs: { mira: { h: 1 }, tam: { h: 2 } }, plots: [{ id: 'a', crop: null }], big: 'x'.repeat(500) },
      { v: 1, gameMs: 2000, gold: 7, npcs: { mira: { h: 3 }, tam: { h: 2 }, lan: { h: 0 } }, plots: [{ id: 'a', crop: 'wheat' }], big: 'x'.repeat(500) },
      { v: 1, gameMs: 3000, npcs: { mira: { h: 3 } }, plots: [{ id: 'a', crop: 'wheat' }], big: 'x'.repeat(500), work: { node: 'tree' } },
    ];
    let client: VillageState | null = null;
    let n: number | undefined;
    states.forEach((st, i) => {
      const out = step(s, st, i);
      expect(out.text).toBe(encode(out.msg));
      if (i === 0) {
        expect(out.msg).toMatchObject({ t: 'snapshot', n: 1 });
      } else {
        expect(out.msg.t).toBe('stateDelta');
        expect(out.text.length).toBeLessThan(JSON.stringify(st).length);
      }
      if (out.msg.t === 'snapshot') {
        client = out.msg.state;
        n = out.msg.n;
      } else if (out.msg.t === 'stateDelta') {
        expect(out.msg.base).toBe(n);
        client = applyStateDelta(client!, out.msg.set, out.msg.del);
        n = out.msg.n;
      }
      expect(client).toEqual(JSON.parse(JSON.stringify(st)));
    });
  });

  it('only the clock moving makes a delta of one field', () => {
    const s = new StateStream(true);
    const base = { gameMs: 0, npcs: { mira: { h: 1 } }, big: 'x'.repeat(2000) };
    step(s, base);
    const out = step(s, { ...base, gameMs: 1000 }, 2);
    expect(out.msg).toEqual({ t: 'stateDelta', n: 2, base: 1, tick: 2, set: [[['gameMs'], 1000]] });
  });

  it('sends the whole state when that is shorter than the delta, and again after a restart', () => {
    const s = new StateStream(true);
    step(s, { a: 1, b: 2 });
    expect(step(s, { c: 3 }).msg).toMatchObject({ t: 'snapshot', n: 2 });
    expect(s.same(JSON.stringify({ c: 3 }))).toBe(true);
    s.restart();
    expect(s.same(JSON.stringify({ c: 3 }))).toBe(false);
    expect(step(s, { c: 3, d: 'y'.repeat(100) }).msg).toMatchObject({ t: 'snapshot', n: 3 });
  });
});
