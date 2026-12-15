import { describe, expect, it } from 'vitest';
import { encode } from '@starlight/net-protocol';
import { InterestGrid, presenceDeltaFor, presenceListFor, PresenceView, VIEW_LEAVE_RADIUS, VIEW_RADIUS, type Member } from './presence';

const member = (id: string, x: number, y: number, delta = true): Member => ({ id, name: id.toUpperCase(), x, y, view: new PresenceView(delta) });

describe('InterestGrid', () => {
  it('finds everything within the cell size, whatever cell it falls in', () => {
    const grid = new InterestGrid<Member>(VIEW_LEAVE_RADIUS);
    const all: Member[] = [];
    for (let i = 0; i < 400; i++) all.push(member(`p${i}`, ((i * 37) % 300) - 150, ((i * 91) % 300) - 150));
    grid.fill(all);
    const buf: Member[] = [];
    for (const p of all.slice(0, 40)) {
      const near = new Set(grid.near(p.x, p.y, buf));
      for (const q of all) if (Math.hypot(q.x - p.x, q.y - p.y) <= VIEW_LEAVE_RADIUS) expect(near.has(q)).toBe(true);
    }
  });
});

describe('presenceDeltaFor and presenceListFor', () => {
  it('tells a delta client about a player once with the name, then only their moves, then that they left', () => {
    const a = member('a', 0, 0);
    const b = member('b', 5, 0);
    let pass = 0;
    const first = presenceDeltaFor(a, [a, b], 1, ++pass)!;
    expect(first.msg).toEqual({ t: 'presenceDelta', tick: 1, upsert: [['b', 5, 0, 'B']] });
    expect(first.text).toBe(encode(first.msg));
    expect(presenceDeltaFor(a, [a, b], 1, ++pass)).toBeNull();
    b.x = 6.004;
    const moved = presenceDeltaFor(a, [a, b], 2, ++pass)!;
    expect(moved.msg).toEqual({ t: 'presenceDelta', tick: 2, upsert: [['b', 6, 0]] });
    expect(moved.text).toBe(encode(moved.msg));
    const left = presenceDeltaFor(a, [a], 3, ++pass)!;
    expect(left.msg).toEqual({ t: 'presenceDelta', tick: 3, upsert: [], gone: ['b'] });
    expect(left.text).toBe(encode(left.msg));
  });

  it('keeps a player in view a little past the view radius, so walking along the edge does not flicker', () => {
    const a = member('a', 0, 0);
    const b = member('b', VIEW_RADIUS + 1, 0);
    let pass = 0;
    expect(presenceDeltaFor(a, [a, b], 1, ++pass)).toBeNull(); // not in view yet
    b.x = VIEW_RADIUS - 1;
    expect(presenceDeltaFor(a, [a, b], 1, ++pass)!.msg).toMatchObject({ upsert: [['b', VIEW_RADIUS - 1, 0, 'B']] });
    b.x = VIEW_LEAVE_RADIUS - 0.5;
    expect(presenceDeltaFor(a, [a, b], 1, ++pass)!.msg).toMatchObject({ upsert: [['b', VIEW_LEAVE_RADIUS - 0.5, 0]] });
    b.x = VIEW_LEAVE_RADIUS + 0.5;
    expect(presenceDeltaFor(a, [a, b], 1, ++pass)!.msg).toMatchObject({ gone: ['b'] });
  });

  it('gives a client without deltas the whole list, only when it changes, with the plain view radius', () => {
    const a = member('a', 0, 0, false);
    const b = member('b', 1, 0, false);
    const c = member('c', 2, 0, false);
    const out = presenceListFor(a, [a, b, c], 1)!;
    expect(out.msg).toEqual({ t: 'presence', tick: 1, others: [{ id: 'b', name: 'B', x: 1, y: 0 }, { id: 'c', name: 'C', x: 2, y: 0 }] });
    expect(out.text).toBe(encode(out.msg));
    expect(presenceListFor(a, [a, b, c], 1)).toBeNull();
    c.x = VIEW_RADIUS + 1;
    expect(presenceListFor(a, [a, b, c], 1)!.msg).toEqual({ t: 'presence', tick: 1, others: [{ id: 'b', name: 'B', x: 1, y: 0 }] });
  });
});
