/**
 * The run of state messages one connection receives. Keeps the JSON of every
 * part of the state it last sent, so the next message can be a `stateDelta`
 * holding only the parts that changed, for a client that asked for deltas.
 *
 * Each top-level field is stringified once per message. Only when an
 * object-valued field (`npcs`, `tasks`, ...) changed are its entries compared
 * one by one, so the delta carries the changed entries rather than the whole
 * field. Arrays are sent whole: their entries have no stable key. The wire
 * text is assembled from the fields' JSON, so nothing is stringified twice.
 */
import type { ServerMessage, StatePath, StateSet } from '@starlight/net-protocol';
import type { VillageState } from '@starlight/sim/village';

/** One top-level field of the state and its JSON. `entries`: the JSON of each entry, once worked out (object fields only). */
export interface Part {
  key: string;
  value: unknown;
  json: string;
  entries?: Map<string, string>;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && typeof (v as { toJSON?: unknown }).toJSON !== 'function';

/** The JSON of each entry of `o`, leaving out entries that stringify to nothing, as `JSON.stringify` does. */
function entriesOf(o: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const k of Object.keys(o)) {
    const j = JSON.stringify(o[k]) as string | undefined;
    if (j !== undefined) out.set(k, j);
  }
  return out;
}

/**
 * The parts of `o` in `JSON.stringify` order, appended to `out`. Fields that stringify to nothing (undefined) are
 * left out, as `JSON.stringify` leaves them out.
 */
export function partsOf(o: object, out: Part[] = []): Part[] {
  const rec = o as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const value = rec[key];
    const json = JSON.stringify(value) as string | undefined;
    if (json !== undefined) out.push({ key, value, json });
  }
  return out;
}

/** JSON of an object whose parts are `parts`, equal to `JSON.stringify` of it. */
export function joinParts(parts: readonly Part[]): string {
  let s = '{';
  for (let i = 0; i < parts.length; i++) s += (i ? ',' : '') + JSON.stringify(parts[i].key) + ':' + parts[i].json;
  return s + '}';
}

export interface StateOut {
  msg: ServerMessage;
  /** The message's wire text, equal to `encode(msg)`. */
  text: string;
}

export class StateStream {
  /** Number of the last state message sent; the next delta names it as its base. */
  private n = 0;
  private sent: Map<string, Part> | null = null;
  private sentJson = '';

  /** `delta`: the client takes stateDelta messages (it said so in its hello). */
  constructor(readonly delta: boolean) {}

  /** Forget what was sent: the next message is a whole snapshot (a reset, or the client asked again). */
  restart(): void {
    this.sent = null;
    this.sentJson = '';
  }

  /** True when `parts` say the same as the last message. */
  same(json: string): boolean {
    return this.sent !== null && json === this.sentJson;
  }

  /**
   * The next state message for `state`, whose JSON is `json` and, for a delta client, whose parts are `parts`
   * (see `partsOf`). A delta client gets a stateDelta when it has a state to build on and the delta is shorter, a
   * whole snapshot otherwise. A client without deltas always gets the plain snapshot, and needs no parts.
   */
  next(state: VillageState, parts: readonly Part[] | null, json: string, tick: number): StateOut {
    this.sentJson = json;
    if (!this.delta || !parts) {
      this.sent = new Map();
      return { msg: { t: 'snapshot', tick, state }, text: `{"t":"snapshot","tick":${tick},"state":${json}}` };
    }
    const base = this.n;
    const prev = this.sent;
    const n = ++this.n;
    const cur = new Map<string, Part>();
    for (const p of parts) cur.set(p.key, p);
    this.sent = cur;
    const whole: StateOut = { msg: { t: 'snapshot', tick, state, n }, text: `{"t":"snapshot","tick":${tick},"state":${json},"n":${n}}` };
    if (!prev) return whole;
    const set: StateSet[] = [];
    const del: StatePath[] = [];
    let setText = '';
    let delText = '';
    const addSet = (path: StatePath, value: unknown, valueJson: string) => {
      set.push([path, value]);
      setText += (setText ? ',' : '') + '[' + JSON.stringify(path) + ',' + valueJson + ']';
    };
    const addDel = (path: StatePath) => {
      del.push(path);
      delText += (delText ? ',' : '') + JSON.stringify(path);
    };
    for (const p of parts) {
      const old = prev.get(p.key);
      if (old && old.json === p.json) continue;
      if (old && isPlainObject(p.value) && old.json.startsWith('{')) {
        // Both are objects: send the entries that changed. The old entries come from the JSON that was sent
        // (parsing and stringifying again gives the same text), so a value changed in place cannot fool the compare.
        const value = p.value;
        const now = (p.entries ??= entriesOf(value));
        const before = (old.entries ??= entriesOf(JSON.parse(old.json) as Record<string, unknown>));
        for (const [k, j] of now) if (before.get(k) !== j) addSet([p.key, k], value[k], j);
        for (const k of before.keys()) if (!now.has(k)) addDel([p.key, k]);
        continue;
      }
      addSet([p.key], p.value, p.json);
    }
    for (const k of prev.keys()) if (!cur.has(k)) addDel([k]);
    const text = `{"t":"stateDelta","n":${n},"base":${base},"tick":${tick},"set":[${setText}]${del.length ? `,"del":[${delText}]` : ''}}`;
    if (text.length >= whole.text.length) return whole;
    return { msg: { t: 'stateDelta', n, base, tick, set, ...(del.length ? { del } : {}) }, text };
  }
}
