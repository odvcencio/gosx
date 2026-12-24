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
  /** The sequence of the latest publish, or zero before the first. */
  published(): number;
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
  const ring = ringMemory(buffer, capacity, shared);
  const { load } = ring;
  let writerCursor = 0;
  let activeWrite: { slot: number; handle: SABTransformWriteSlot } | null = null;
  let activeReadSlot = -1;

  const releaseReadSlot = (): void => {
    if (activeReadSlot < 0) return;
    ring.store(stateIndex(activeReadSlot), SLOT_READY);
    activeReadSlot = -1;
  };

  const acquireWriteSlot = (): SABTransformWriteSlot => {
    if (activeWrite) return activeWrite.handle;
    const slot = claimWriteSlot(ring, writerCursor);
    writerCursor = slot;
    const handle = createWriteSlot(ring, slot, () => {
      if (activeWrite?.slot === slot) activeWrite = null;
    });
    activeWrite = { slot, handle };
    return handle;
  };

  const acquireReadSlot = (): SABTransformReadSlot => {
    releaseReadSlot();
    activeReadSlot = claimReadSlot(ring);
    return describeReadSlot(ring, activeReadSlot);
  };

  const consume: SABTransformRing["consume"] = (apply, full = false) => {
    const read = acquireReadSlot();
    try {
      const fresh = read.sequence !== (load(H.LAST_UPLOADED_SEQUENCE) >>> 0);
      const start = full ? 0 : read.isDirty ? read.dirtyMin : 0;
      const count = full ? capacity : fresh ? read.dirtyCount : 0;
      if (count > 0) apply(read.floats, start, count);
      ring.store(H.LAST_UPLOADED_SEQUENCE, read.sequence | 0);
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
    published: () => load(H.PUBLISHED_SEQUENCE) >>> 0,
    uploadDirtyToGPU: (queue, gpuBuffer) => uploadDirtyRange(ring, consume, queue, gpuBuffer),
    stats() {
      return {
        capacity,
        shared,
        writes: load(H.WRITES) >>> 0,
        reads: load(H.READS) >>> 0,
        bytesUploaded: readByteCounter(ring, H.BYTES_UPLOADED_LOW, H.BYTES_UPLOADED_HIGH),
        bytesSkipped: readByteCounter(ring, H.BYTES_SKIPPED_LOW, H.BYTES_SKIPPED_HIGH),
      };
    },
  };
}

// The ring's header, read and written atomically when threads share it, and one
// view of each slot's matrices.
interface RingMemory {
  capacity: number;
  views: Float32Array[];
  load(index: number): number;
  store(index: number, value: number): void;
  compareExchange(index: number, expected: number, replacement: number): number;
  add(index: number, amount: number): number;
}

function ringMemory(buffer: RingBuffer, capacity: number, shared: boolean): RingMemory {
  const header = new Int32Array(buffer, 0, HEADER_WORDS);
  const slotBytes = capacity * TRANSFORM_STRIDE_BYTES;
  const views = Array.from({ length: RING_SLOT_COUNT }, (_, slot) =>
    new Float32Array(buffer, HEADER_BYTES + slot * slotBytes, capacity * TRANSFORM_STRIDE_FLOATS),
  );
  if (shared) {
    return {
      capacity, views,
      load: (index) => Atomics.load(header, index),
      store: (index, value) => { Atomics.store(header, index, value); },
      compareExchange: (index, expected, replacement) => Atomics.compareExchange(header, index, expected, replacement),
      add: (index, amount) => Atomics.add(header, index, amount),
    };
  }
  return {
    capacity, views,
    load: (index) => header[index]!,
    store: (index, value) => { header[index] = value; },
    compareExchange(index, expected, replacement) {
      const old = header[index]!;
      if (old === expected) header[index] = replacement;
      return old;
    },
    add(index, amount) {
      const old = header[index]!;
      header[index] = old + amount;
      return old;
    },
  };
}

function stateIndex(slot: number): number { return H.SLOT_STATE + slot; }
function dirtyMinIndex(slot: number): number { return H.DIRTY_MIN + slot; }
function dirtyMaxIndex(slot: number): number { return H.DIRTY_MAX + slot; }
function slotSequenceIndex(slot: number): number { return H.SLOT_SEQUENCE + slot; }

function addByteCounter(ring: RingMemory, lowIndex: number, highIndex: number, amount: number): void {
  if (amount <= 0) return;
  const lowAdd = amount >>> 0;
  const highAdd = Math.floor(amount / 0x1_0000_0000);
  const oldLow = ring.add(lowIndex, lowAdd) >>> 0;
  if (highAdd > 0 || oldLow + lowAdd >= 0x1_0000_0000) {
    ring.add(highIndex, highAdd + (oldLow + lowAdd >= 0x1_0000_0000 ? 1 : 0));
  }
}

function readByteCounter(ring: RingMemory, lowIndex: number, highIndex: number): number {
  return (ring.load(lowIndex) >>> 0) + (ring.load(highIndex) >>> 0) * 0x1_0000_0000;
}

// Takes the next slot after cursor that neither holds the published state nor
// is being read, and brings it up to date.
function claimWriteSlot(ring: RingMemory, cursor: number): number {
  const active = ring.load(H.ACTIVE_SLOT);
  for (let step = 1; step <= RING_SLOT_COUNT; step++) {
    const slot = (cursor + step) % RING_SLOT_COUNT;
    if (slot === active) continue;

    const stateAt = stateIndex(slot);
    const priorState = ring.load(stateAt);
    if (priorState !== SLOT_FREE && priorState !== SLOT_READY) continue;
    if (ring.compareExchange(stateAt, priorState, SLOT_WRITING) !== priorState) continue;
    if (ring.load(H.ACTIVE_SLOT) === slot) {
      ring.store(stateAt, priorState);
      continue;
    }

    copyStaleRange(ring, slot);
    ring.store(dirtyMinIndex(slot), ring.capacity);
    ring.store(dirtyMaxIndex(slot), -1);
    return slot;
  }
  throw new Error("no writable transform ring slot is available");
}

// A writer changes only some matrices, but a reader uploads ranges. Every
// published slot therefore has to hold the whole current state, so copy in what
// was published since this slot was last written.
function copyStaleRange(ring: RingMemory, slot: number): void {
  const staleMin = ring.load(H.STALE_MIN + slot);
  const staleMax = ring.load(H.STALE_MAX + slot);
  if (staleMax < staleMin) return;
  const latest = ring.load(H.ACTIVE_SLOT);
  ring.views[slot]!.set(
    ring.views[latest]!.subarray(staleMin * TRANSFORM_STRIDE_FLOATS, (staleMax + 1) * TRANSFORM_STRIDE_FLOATS),
    staleMin * TRANSFORM_STRIDE_FLOATS,
  );
  ring.store(H.STALE_MIN + slot, ring.capacity);
  ring.store(H.STALE_MAX + slot, -1);
}

function createWriteSlot(ring: RingMemory, slot: number, onPublished: () => void): SABTransformWriteSlot {
  const { capacity } = ring;
  const floats = ring.views[slot]!;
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
    if (start < ring.load(dirtyMinIndex(slot))) ring.store(dirtyMinIndex(slot), start);
    if (end > ring.load(dirtyMaxIndex(slot))) ring.store(dirtyMaxIndex(slot), end);
  };
  return {
    slot,
    floats,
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
        floats[offset + component] = mat[component]!;
      }
      markDirtyRange(index, 1);
    },
    publish(): number {
      ensureWritable();
      const sequence = publishSlot(ring, slot);
      published = true;
      onPublished();
      return sequence;
    },
  };
}

function publishSlot(ring: RingMemory, slot: number): number {
  const previous = ring.load(H.PUBLISHED_SEQUENCE) >>> 0;
  const sequence = ((previous + 1) >>> 0) || 1;
  const writtenMin = ring.load(dirtyMinIndex(slot));
  const writtenMax = ring.load(dirtyMaxIndex(slot));
  if (writtenMax >= writtenMin) markStaleElsewhere(ring, slot, writtenMin, writtenMax);
  keepPendingRange(ring, slot, writtenMin, writtenMax);
  ring.store(slotSequenceIndex(slot), sequence | 0);
  ring.store(stateIndex(slot), SLOT_READY);
  ring.store(H.PUBLISHED_SEQUENCE, sequence | 0);
  ring.store(H.ACTIVE_SLOT, slot);
  ring.add(H.WRITES, 1);
  return sequence;
}

function markStaleElsewhere(ring: RingMemory, slot: number, min: number, max: number): void {
  for (let other = 0; other < RING_SLOT_COUNT; other++) {
    if (other === slot) continue;
    if (min < ring.load(H.STALE_MIN + other)) ring.store(H.STALE_MIN + other, min);
    if (max > ring.load(H.STALE_MAX + other)) ring.store(H.STALE_MAX + other, max);
  }
}

// A publish nothing consumed is about to be replaced: keep its range.
function keepPendingRange(ring: RingMemory, slot: number, writtenMin: number, writtenMax: number): void {
  const active = ring.load(H.ACTIVE_SLOT);
  const activeSequence = ring.load(slotSequenceIndex(active)) >>> 0;
  if (activeSequence === 0 || activeSequence === (ring.load(H.LAST_UPLOADED_SEQUENCE) >>> 0)) return;
  const pendingMin = ring.load(dirtyMinIndex(active));
  const pendingMax = ring.load(dirtyMaxIndex(active));
  if (pendingMax < pendingMin) return;
  if (pendingMin < writtenMin) ring.store(dirtyMinIndex(slot), pendingMin);
  if (pendingMax > writtenMax) ring.store(dirtyMaxIndex(slot), pendingMax);
}

// Marks the published slot as being read and returns it.
function claimReadSlot(ring: RingMemory): number {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const slot = ring.load(H.ACTIVE_SLOT);
    if (slot < 0 || slot >= RING_SLOT_COUNT) throw new Error("transform ring has no active slot");
    const stateAt = stateIndex(slot);
    if (ring.compareExchange(stateAt, SLOT_READY, SLOT_READING) !== SLOT_READY) continue;
    if (ring.load(H.ACTIVE_SLOT) !== slot) {
      ring.store(stateAt, SLOT_READY);
      continue;
    }
    return slot;
  }
  throw new Error("could not acquire a stable transform read slot");
}

function describeReadSlot(ring: RingMemory, slot: number): SABTransformReadSlot {
  ring.add(H.READS, 1);
  const dirtyMin = ring.load(dirtyMinIndex(slot));
  const dirtyMax = ring.load(dirtyMaxIndex(slot));
  const dirtyCount = dirtyMax >= dirtyMin ? dirtyMax - dirtyMin + 1 : 0;
  return {
    slot,
    sequence: ring.load(slotSequenceIndex(slot)) >>> 0,
    floats: ring.views[slot]!,
    dirtyMin,
    dirtyMax,
    dirtyCount,
    isDirty: dirtyCount > 0,
    byteOffset: dirtyCount > 0 ? dirtyMin * TRANSFORM_STRIDE_BYTES : 0,
    byteLength: dirtyCount * TRANSFORM_STRIDE_BYTES,
  };
}

function uploadDirtyRange(ring: RingMemory, consume: SABTransformRing["consume"], queue: TransformQueue, gpuBuffer: any) {
  const totalBytes = ring.capacity * TRANSFORM_STRIDE_BYTES;
  const fresh = (ring.load(H.PUBLISHED_SEQUENCE) >>> 0) !== (ring.load(H.LAST_UPLOADED_SEQUENCE) >>> 0);
  const done = consume((floats, start, count) => {
    // Typed array data: WebGPU counts its offset and size in elements.
    queue.writeBuffer(gpuBuffer, start * TRANSFORM_STRIDE_BYTES, floats,
      start * TRANSFORM_STRIDE_FLOATS, count * TRANSFORM_STRIDE_FLOATS);
  });
  const byteLength = done.count * TRANSFORM_STRIDE_BYTES;
  if (done.consumed) addByteCounter(ring, H.BYTES_UPLOADED_LOW, H.BYTES_UPLOADED_HIGH, byteLength);
  if (fresh) addByteCounter(ring, H.BYTES_SKIPPED_LOW, H.BYTES_SKIPPED_HIGH, totalBytes - byteLength);
  return {
    uploaded: done.consumed,
    byteOffset: done.start * TRANSFORM_STRIDE_BYTES,
    byteLength,
    instanceCount: done.count,
    sequence: done.sequence,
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

