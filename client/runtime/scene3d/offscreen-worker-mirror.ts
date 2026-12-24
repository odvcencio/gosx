// Incremental mirror of a render bundle for the offscreen worker.
//
// The renderers cache GPU resources on object identity and revision numbers, so
// posting the bundle every frame would re-upload everything. The encoder gives
// each object and typed array a stable id and sends only what is new or changed;
// the decoder keeps one copy per id and updates it in place. An object the page
// keeps stays the same object in the worker, one it replaces is replaced, and
// one it mutates is mutated. Functions and DOM nodes are left out.
//
// Frames must be decoded in the order they were encoded.

interface SceneMirrorFrame {
  root: unknown;
  ops: unknown[];
  drop: number[];
}

const SCENE_MIRROR_SYMBOL_PREFIX = "@@gosx-symbol:";

function sceneMirrorKind(value: any): string {
  if (Array.isArray(value)) return "a";
  if (ArrayBuffer.isView(value)) return value instanceof DataView ? "" : "t";
  if (value instanceof Map) return "m";
  if (value instanceof Set) return "s";
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return "o";
  const tag = Object.prototype.toString.call(value);
  // Class instances mirror their own fields; host objects cannot be rebuilt.
  if (tag === "[object Object]") return "o";
  if (tag === "[object ArrayBuffer]" || tag === "[object ImageBitmap]" || tag === "[object ImageData]") return "c";
  return "";
}

function sceneMirrorSame(a: any, b: any): boolean {
  if (Object.is(a, b)) return true;
  return Boolean(a && b && typeof a === "object" && typeof b === "object" && a.$ === b.$);
}

function createSceneMirrorEncoder() {
  const ids = new WeakMap<object, number>();
  let shadows = new Map<number, any>();
  let nextID = 1;

  function encode(value: unknown): SceneMirrorFrame {
    const ops: unknown[] = [];
    const seen = new Map<number, any>();
    const queue: Array<[number, any, string]> = [];

    function reference(item: any): any {
      if (item === null || typeof item !== "object") {
        return typeof item === "function" || typeof item === "symbol" ? undefined : item;
      }
      const kind = sceneMirrorKind(item);
      if (!kind) return undefined;
      let id = ids.get(item);
      if (id === undefined) ids.set(item, id = nextID++);
      if (!seen.has(id)) {
        seen.set(id, shadows.get(id));
        queue.push([id, item, kind]);
      }
      return { $: id };
    }

    const root = reference(value);
    for (let index = 0; index < queue.length; index++) {
      const [id, item, kind] = queue[index];
      const previous = seen.get(id);
      if (kind === "t") {
        let changed = !previous || previous.length !== item.length;
        for (let i = 0; !changed && i < item.length; i++) changed = !Object.is(previous[i], item[i]);
        if (changed) {
          const copy = item.slice();
          seen.set(id, copy);
          ops.push([kind, id, item.constructor.name, copy.slice()]);
        }
        continue;
      }
      if (kind === "c") {
        if (!previous) { seen.set(id, true); ops.push([kind, id, item]); }
        continue;
      }
      const keys: any[] = [], values: any[] = [];
      if (kind === "m") {
        for (const [key, entry] of item) { keys.push(reference(key)); values.push(reference(entry)); }
      } else if (kind === "s") {
        for (const entry of item) values.push(reference(entry));
      } else {
        for (const key of Object.keys(item)) {
          const entry = item[key];
          if (typeof entry === "function") continue;
          keys.push(key);
          values.push(reference(entry));
        }
        // Registered symbols carry renderer data (Basis texture sources).
        for (const symbol of Object.getOwnPropertySymbols(item)) {
          const name = Symbol.keyFor(symbol);
          if (name === undefined) continue;
          keys.push(SCENE_MIRROR_SYMBOL_PREFIX + name);
          values.push(reference(item[symbol]));
        }
      }
      let changed = !previous || previous.keys.length !== keys.length || previous.values.length !== values.length ||
        (kind === "a" && previous.length !== item.length);
      for (let i = 0; !changed && i < values.length; i++) {
        changed = !sceneMirrorSame(previous.values[i], values[i]) || !sceneMirrorSame(previous.keys[i], keys[i]);
      }
      if (changed) {
        const next = { keys, values, length: kind === "a" ? item.length : 0 };
        seen.set(id, next);
        ops.push([kind, id, keys, values, next.length]);
      }
    }
    const drop: number[] = [];
    for (const id of shadows.keys()) if (!seen.has(id)) drop.push(id);
    shadows = seen;
    return { root, ops, drop };
  }

  return { encode, size: () => shadows.size };
}

function createSceneMirrorDecoder() {
  const objects = new Map<number, any>();

  function read(value: any): any {
    return value && typeof value === "object" ? objects.get(value.$) : value;
  }

  function write(target: any, key: string, value: any): void {
    if (key.startsWith(SCENE_MIRROR_SYMBOL_PREFIX)) target[Symbol.for(key.slice(SCENE_MIRROR_SYMBOL_PREFIX.length))] = value;
    else target[key] = value;
  }

  function decode(frame: SceneMirrorFrame): any {
    const ops = frame.ops as any[];
    // Allocate first: references may point forward or form a cycle.
    for (const [kind, id, a, b] of ops) {
      if (kind === "t") {
        const previous = objects.get(id);
        if (previous && previous.length === b.length) previous.set(b);
        else objects.set(id, b);
      } else if (kind === "c") {
        objects.set(id, a);
      } else if (!objects.has(id)) {
        objects.set(id, kind === "a" ? [] : kind === "m" ? new Map() : kind === "s" ? new Set() : {});
      }
    }
    for (const [kind, id, keys, values, length] of ops) {
      if (kind === "t" || kind === "c") continue;
      const target = objects.get(id);
      if (kind === "m") {
        target.clear();
        for (let i = 0; i < keys.length; i++) target.set(read(keys[i]), read(values[i]));
      } else if (kind === "s") {
        target.clear();
        for (const value of values) target.add(read(value));
      } else {
        const kept = new Set(keys);
        for (const key of Object.keys(target)) if (!kept.has(key)) delete target[key];
        if (kind === "a") target.length = length;
        for (let i = 0; i < keys.length; i++) write(target, keys[i], read(values[i]));
      }
    }
    const root = read(frame.root);
    for (const id of frame.drop) objects.delete(id);
    return root;
  }

  return { decode, size: () => objects.size };
}
