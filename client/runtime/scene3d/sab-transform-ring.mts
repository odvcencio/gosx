export const TRANSFORM_STRIDE_BYTES = 64;
export const TRANSFORM_STRIDE_FLOATS = 16;
export const RING_SLOT_COUNT = 3;

const HEADER_BYTES = 128;
const HEADER_WORDS = HEADER_BYTES / Int32Array.BYTES_PER_ELEMENT;
const MAGIC = 0x54524e47;
const VERSION = 2;

const H = {
  MAGIC: 0,
  VERSION: 1,
  CAPACITY: 2,
  ACTIVE_SLOT: 3,
  PUBLISHED_SEQUENCE: 4,
  SLOT_STATE: 5,
  DIRTY_MIN: 8,
  DIRTY_MAX: 11,
  WRITES: 14,
  READS: 15,
  BYTES_UPLOADED_LOW: 16,
  BYTES_UPLOADED_HIGH: 17,
  BYTES_SKIPPED_LOW: 18,
  BYTES_SKIPPED_HIGH: 19,
  LAST_UPLOADED_SEQUENCE: 20,
  SLOT_SEQUENCE: 21,
  // What a slot misses because it was written while other slots were published.
  STALE_MIN: 24,
  STALE_MAX: 27,
} as const;

const SLOT_FREE = 0;
const SLOT_WRITING = 1;
const SLOT_READY = 2;
const SLOT_READING = 3;

type RingBuffer = ArrayBufferLike;

type TransformQueue = {
  writeBuffer(buf: any, dstOffset: number, data: ArrayBufferView, dataOffset?: number, size?: number): void;
};

export interface SABTransformReadSlot {
  slot: number;
  sequence: number;
  floats: Float32Array;
  dirtyMin: number;
  dirtyMax: number;
  dirtyCount: number;
  isDirty: boolean;
  byteOffset: number;
  byteLength: number;
}

export interface SABTransformWriteSlot {
  slot: number;
  floats: Float32Array;
  markDirty(index: number): void;
  markDirtyRange(start: number, count: number): void;
  writeMat4(index: number, mat: ArrayLike<number>): void;
  publish(): number;
}

export interface SABTransformRing {
  readonly buffer: RingBuffer;
  readonly capacity: number;
  readonly shared: boolean;
  acquireWriteSlot(): SABTransformWriteSlot;
  acquireReadSlot(): SABTransformReadSlot;
  /**
   * Hand the latest published matrices to apply and mark them consumed. The
   * range covers every change published since the last consume. apply is not
   * called when nothing is new, unless full asks for the whole current state.
   * The floats are only valid inside apply.
   */
  consume(apply: (floats: Float32Array, start: number, count: number) => void, full?: boolean): {
    consumed: boolean;
    start: number;
    count: number;
    sequence: number;
  };
  uploadDirtyToGPU(queue: TransformQueue, gpuBuffer: any): {
    uploaded: boolean;
    byteOffset: number;
    byteLength: number;
    instanceCount: number;
    sequence: number;
  };
  stats(): {
    capacity: number;
    shared: boolean;
    writes: number;
    reads: number;
    bytesUploaded: number;
    bytesSkipped: number;
  };
}

function isSharedBuffer(buffer: RingBuffer): boolean {
  return typeof SharedArrayBuffer === "function" &&
    (buffer instanceof SharedArrayBuffer || Object.prototype.toString.call(buffer) === "[object SharedArrayBuffer]");
}

function createRingView(buffer: RingBuffer, capacity: number): SABTransformRing {
  const shared = isSharedBuffer(buffer);
  const header = new Int32Array(buffer, 0, HEADER_WORDS);
  const slotBytes = capacity * TRANSFORM_STRIDE_BYTES;
  const slotFloats = capacity * TRANSFORM_STRIDE_FLOATS;
  const views = Array.from({ length: RING_SLOT_COUNT }, (_, slot) =>
    new Float32Array(buffer, HEADER_BYTES + slot * slotBytes, slotFloats),
  );

  const load = (index: number): number => shared ? Atomics.load(header, index) : header[index]!;
  const store = (index: number, value: number): void => {
    if (shared) Atomics.store(header, index, value);
    else header[index] = value;
  };
  const compareExchange = (index: number, expected: number, replacement: number): number => {
    if (shared) return Atomics.compareExchange(header, index, expected, replacement);
    const old = header[index]!;
    if (old === expected) header[index] = replacement;
    return old;
  };
  const add = (index: number, amount: number): number => {
    if (shared) return Atomics.add(header, index, amount);
    const old = header[index]!;
    header[index] = old + amount;
    return old;
  };
  const incrementCounter = (index: number): void => {
    add(index, 1);
  };
  const addByteCounter = (lowIndex: number, highIndex: number, amount: number): void => {
    if (amount <= 0) return;
    const lowAdd = amount >>> 0;
    const highAdd = Math.floor(amount / 0x1_0000_0000);
    const oldLow = add(lowIndex, lowAdd) >>> 0;
    if (highAdd > 0 || oldLow + lowAdd >= 0x1_0000_0000) {
      add(highIndex, highAdd + (oldLow + lowAdd >= 0x1_0000_0000 ? 1 : 0));
    }
  };
  const readByteCounter = (lowIndex: number, highIndex: number): number =>
    (load(lowIndex) >>> 0) + (load(highIndex) >>> 0) * 0x1_0000_0000;
  const stateIndex = (slot: number): number => H.SLOT_STATE + slot;
  const dirtyMinIndex = (slot: number): number => H.DIRTY_MIN + slot;
  const dirtyMaxIndex = (slot: number): number => H.DIRTY_MAX + slot;
  const slotSequenceIndex = (slot: number): number => H.SLOT_SEQUENCE + slot;

  let writerCursor = 0;
  let activeWrite: { slot: number; handle: SABTransformWriteSlot } | null = null;
  let activeReadSlot = -1;

  const releaseReadSlot = (): void => {
    if (activeReadSlot < 0) return;
    store(stateIndex(activeReadSlot), SLOT_READY);
    activeReadSlot = -1;
  };

  const acquireWriteSlot = (): SABTransformWriteSlot => {
    if (activeWrite) return activeWrite.handle;

    const active = load(H.ACTIVE_SLOT);
    for (let step = 1; step <= RING_SLOT_COUNT; step++) {
      const slot = (writerCursor + step) % RING_SLOT_COUNT;
      if (slot === active) continue;

      const stateAt = stateIndex(slot);
      const priorState = load(stateAt);
      if (priorState !== SLOT_FREE && priorState !== SLOT_READY) continue;
      if (compareExchange(stateAt, priorState, SLOT_WRITING) !== priorState) continue;
      if (load(H.ACTIVE_SLOT) === slot) {
        store(stateAt, priorState);
        continue;
      }

      writerCursor = slot;
      // A writer changes only some matrices, but a reader uploads ranges. Every
      // published slot therefore has to hold the whole current state, so copy
      // in what was published since this slot was last written.
      const staleMin = load(H.STALE_MIN + slot);
      const staleMax = load(H.STALE_MAX + slot);
      if (staleMax >= staleMin) {
        const latest = load(H.ACTIVE_SLOT);
        views[slot]!.set(
          views[latest]!.subarray(staleMin * TRANSFORM_STRIDE_FLOATS, (staleMax + 1) * TRANSFORM_STRIDE_FLOATS),
          staleMin * TRANSFORM_STRIDE_FLOATS,
        );
        store(H.STALE_MIN + slot, capacity);
        store(H.STALE_MAX + slot, -1);
      }
      store(dirtyMinIndex(slot), capacity);
      store(dirtyMaxIndex(slot), -1);
      let published = false;
      const ensureWritable = (): void => {
        if (published) throw new Error("transform write slot has already been published");
      };
      const validateIndex = (index: number): void => {
        if (!Number.isSafeInteger(index) || index < 0 || index >= capacity) {
          throw new RangeError(`transform instance index ${index} is outside capacity ${capacity}`);
        }
      };
      const markDirtyRange = (start: number, count: number): void => {
        ensureWritable();
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count < 0 ||
            start < 0 || start > capacity || start + count > capacity) {
          throw new RangeError(`transform dirty range [${start}, ${start + count}) is outside capacity ${capacity}`);
        }
        if (count === 0) return;
        const end = start + count - 1;
        if (start < load(dirtyMinIndex(slot))) store(dirtyMinIndex(slot), start);
        if (end > load(dirtyMaxIndex(slot))) store(dirtyMaxIndex(slot), end);
      };
      const handle: SABTransformWriteSlot = {
        slot,
        floats: views[slot]!,
        markDirty(index: number): void {
          validateIndex(index);
          markDirtyRange(index, 1);
        },
        markDirtyRange,
        writeMat4(index: number, mat: ArrayLike<number>): void {
          ensureWritable();
          validateIndex(index);
          if (mat == null || mat.length < TRANSFORM_STRIDE_FLOATS) {
            throw new RangeError(`a transform matrix must contain ${TRANSFORM_STRIDE_FLOATS} values`);
          }
          const offset = index * TRANSFORM_STRIDE_FLOATS;
          for (let component = 0; component < TRANSFORM_STRIDE_FLOATS; component++) {
            views[slot]![offset + component] = mat[component]!;
          }
          markDirtyRange(index, 1);
        },
        publish(): number {
          ensureWritable();
          const previous = load(H.PUBLISHED_SEQUENCE) >>> 0;
          const sequence = ((previous + 1) >>> 0) || 1;
          const writtenMin = load(dirtyMinIndex(slot));
          const writtenMax = load(dirtyMaxIndex(slot));
          if (writtenMax >= writtenMin) {
            for (let other = 0; other < RING_SLOT_COUNT; other++) {
              if (other === slot) continue;
              if (writtenMin < load(H.STALE_MIN + other)) store(H.STALE_MIN + other, writtenMin);
              if (writtenMax > load(H.STALE_MAX + other)) store(H.STALE_MAX + other, writtenMax);
            }
          }
          // A publish nothing consumed is about to be replaced: keep its range.
          const active = load(H.ACTIVE_SLOT);
          const activeSequence = load(slotSequenceIndex(active)) >>> 0;
          if (activeSequence !== 0 && activeSequence !== (load(H.LAST_UPLOADED_SEQUENCE) >>> 0)) {
            const pendingMin = load(dirtyMinIndex(active));
            const pendingMax = load(dirtyMaxIndex(active));
            if (pendingMax >= pendingMin) {
              if (pendingMin < writtenMin) store(dirtyMinIndex(slot), pendingMin);
              if (pendingMax > writtenMax) store(dirtyMaxIndex(slot), pendingMax);
            }
          }
          store(slotSequenceIndex(slot), sequence | 0);
          store(stateAt, SLOT_READY);
          store(H.PUBLISHED_SEQUENCE, sequence | 0);
          store(H.ACTIVE_SLOT, slot);
          incrementCounter(H.WRITES);
          published = true;
          if (activeWrite?.slot === slot) activeWrite = null;
          return sequence;
        },
      };
      activeWrite = { slot, handle };
      return handle;
    }

    throw new Error("no writable transform ring slot is available");
  };

  const acquireReadSlot = (): SABTransformReadSlot => {
    releaseReadSlot();
    for (let attempt = 0; attempt < 1000; attempt++) {
      const slot = load(H.ACTIVE_SLOT);
      if (slot < 0 || slot >= RING_SLOT_COUNT) throw new Error("transform ring has no active slot");
      const stateAt = stateIndex(slot);
      if (compareExchange(stateAt, SLOT_READY, SLOT_READING) !== SLOT_READY) continue;
      if (load(H.ACTIVE_SLOT) !== slot) {
        store(stateAt, SLOT_READY);
        continue;
      }

      activeReadSlot = slot;
      incrementCounter(H.READS);
      const dirtyMin = load(dirtyMinIndex(slot));
      const dirtyMax = load(dirtyMaxIndex(slot));
      const dirtyCount = dirtyMax >= dirtyMin ? dirtyMax - dirtyMin + 1 : 0;
      const byteOffset = dirtyCount > 0 ? dirtyMin * TRANSFORM_STRIDE_BYTES : 0;
      const byteLength = dirtyCount * TRANSFORM_STRIDE_BYTES;
      return {
        slot,
        sequence: load(slotSequenceIndex(slot)) >>> 0,
        floats: views[slot]!,
        dirtyMin,
        dirtyMax,
        dirtyCount,
        isDirty: dirtyCount > 0,
        byteOffset,
        byteLength,
      };
    }
    throw new Error("could not acquire a stable transform read slot");
  };

  const consume: SABTransformRing["consume"] = (apply, full = false) => {
    const read = acquireReadSlot();
    try {
      const fresh = read.sequence !== (load(H.LAST_UPLOADED_SEQUENCE) >>> 0);
      const start = full ? 0 : read.isDirty ? read.dirtyMin : 0;
      const count = full ? capacity : fresh ? read.dirtyCount : 0;
      if (count > 0) apply(read.floats, start, count);
      store(H.LAST_UPLOADED_SEQUENCE, read.sequence | 0);
      return { consumed: count > 0, start: count > 0 ? start : 0, count, sequence: read.sequence };
    } finally {
      releaseReadSlot();
    }
  };

  return {
    buffer,
    capacity,
    shared,
    acquireWriteSlot,
    acquireReadSlot,
    consume,
    uploadDirtyToGPU(queue, gpuBuffer) {
      const totalBytes = capacity * TRANSFORM_STRIDE_BYTES;
      const fresh = (load(H.PUBLISHED_SEQUENCE) >>> 0) !== (load(H.LAST_UPLOADED_SEQUENCE) >>> 0);
      const done = consume((floats, start, count) => {
        // Typed array data: WebGPU counts its offset and size in elements.
        queue.writeBuffer(gpuBuffer, start * TRANSFORM_STRIDE_BYTES, floats,
          start * TRANSFORM_STRIDE_FLOATS, count * TRANSFORM_STRIDE_FLOATS);
      });
      const byteLength = done.count * TRANSFORM_STRIDE_BYTES;
      if (done.consumed) addByteCounter(H.BYTES_UPLOADED_LOW, H.BYTES_UPLOADED_HIGH, byteLength);
      if (fresh) addByteCounter(H.BYTES_SKIPPED_LOW, H.BYTES_SKIPPED_HIGH, totalBytes - byteLength);
      return {
        uploaded: done.consumed,
        byteOffset: done.start * TRANSFORM_STRIDE_BYTES,
        byteLength,
        instanceCount: done.count,
        sequence: done.sequence,
      };
    },
    stats() {
      return {
        capacity,
        shared,
        writes: load(H.WRITES) >>> 0,
        reads: load(H.READS) >>> 0,
        bytesUploaded: readByteCounter(H.BYTES_UPLOADED_LOW, H.BYTES_UPLOADED_HIGH),
        bytesSkipped: readByteCounter(H.BYTES_SKIPPED_LOW, H.BYTES_SKIPPED_HIGH),
      };
    },
  };
}

function requiredBufferBytes(capacity: number): number {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new RangeError("transform ring capacity must be a positive safe integer");
  }
  const bytes = HEADER_BYTES + capacity * TRANSFORM_STRIDE_BYTES * RING_SLOT_COUNT;
  if (!Number.isSafeInteger(bytes)) throw new RangeError("transform ring capacity is too large");
  return bytes;
}

export function createSABTransformRing(capacity: number, opts: { shared?: boolean } = {}): SABTransformRing {
  const byteLength = requiredBufferBytes(capacity);
  let buffer: RingBuffer;
  let shared = opts.shared !== false && typeof SharedArrayBuffer === "function";
  if (shared) {
    try {
      buffer = new SharedArrayBuffer(byteLength);
    } catch {
      shared = false;
      buffer = new ArrayBuffer(byteLength);
    }
  } else {
    buffer = new ArrayBuffer(byteLength);
  }

  const header = new Int32Array(buffer, 0, HEADER_WORDS);
  header[H.MAGIC] = MAGIC;
  header[H.VERSION] = VERSION;
  header[H.CAPACITY] = capacity;
  header[H.ACTIVE_SLOT] = 0;
  header[H.PUBLISHED_SEQUENCE] = 0;
  header[H.SLOT_STATE] = SLOT_READY;
  for (let slot = 0; slot < RING_SLOT_COUNT; slot++) {
    header[H.DIRTY_MIN + slot] = capacity;
    header[H.DIRTY_MAX + slot] = -1;
    header[H.SLOT_SEQUENCE + slot] = 0;
    header[H.STALE_MIN + slot] = capacity;
    header[H.STALE_MAX + slot] = -1;
  }
  return createRingView(buffer, capacity);
}

export function attachFromBuffer(buffer: ArrayBufferLike): SABTransformRing {
  if (buffer.byteLength < HEADER_BYTES) throw new RangeError("transform ring buffer is smaller than its control header");
  const header = new Int32Array(buffer, 0, HEADER_WORDS);
  const capacity = header[H.CAPACITY]!;
  if (header[H.MAGIC] !== MAGIC || header[H.VERSION] !== VERSION) {
    throw new TypeError("buffer does not contain a compatible transform ring");
  }
  const requiredBytes = requiredBufferBytes(capacity);
  if (buffer.byteLength < requiredBytes) throw new RangeError("transform ring buffer is truncated");
  return createRingView(buffer, capacity);
}

export { attachFromBuffer as attachSABTransformRing };
export const TRANSFORM_RING_HEADER_BYTES = HEADER_BYTES;

