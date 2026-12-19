export interface ResidentPagesOptions<T> {
  maxResidentBytes: number;
  maxUploadBytesPerFrame: number;
  maxConcurrentLoads: number;
  maxRequestsPerFrame: number;
  load: (id: number, signal: AbortSignal) => Promise<ArrayBuffer>;
  upload: (id: number, bytes: ArrayBuffer) => T;
  dispose: (value: T) => void;
  onChange?: () => void;
  onError?: (id: number, err: unknown) => void;
}

type Live<T> = { value: T; size: number; used: number };
type Loaded = { bytes: ArrayBuffer; size: number; uploadSize: number; used: number };
type Flight = { controller: AbortController; size: number; uploadSize: number };

export class ResidentPages<T> {
  private readonly opts: ResidentPagesOptions<T>;
  private live = new Map<number, Live<T>>();
  private pending = new Map<number, Loaded>();
  private flights = new Map<number, Flight>();
  private wanted = new Set<number>();
  private failedIds = new Set<number>();
  private clock = 0;
  private bytes = 0;
  private reserved = 0;
  private pendingTotal = 0;
  private uploaded = 0;
  private evictionCount = 0;
  private failureCount = 0;
  private dead = false;

  constructor(opts: ResidentPagesOptions<T>) {
    for (const [name, value] of Object.entries({ maxResidentBytes: opts.maxResidentBytes, maxUploadBytesPerFrame: opts.maxUploadBytesPerFrame, maxConcurrentLoads: opts.maxConcurrentLoads, maxRequestsPerFrame: opts.maxRequestsPerFrame })) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
    }
    this.opts = opts;
  }

  frame(wanted: readonly number[], byteSize: (id: number) => number, uploadSize: (id: number) => number = byteSize): void {
    if (this.dead) return;
    this.wanted = new Set(wanted);
    for (const id of this.failedIds) if (!this.wanted.has(id)) this.failedIds.delete(id);
    for (const [id, flight] of this.flights) if (!this.wanted.has(id)) {
      flight.controller.abort(); this.flights.delete(id); this.reserved -= flight.size;
    }
    for (const [id, item] of this.pending) if (!this.wanted.has(id)) {
      this.pending.delete(id); this.pendingTotal -= item.size; this.reserved -= item.size;
    }
    for (const id of wanted) { const item = this.live.get(id); if (item) item.used = ++this.clock; }
    this.evictToFit(0);

    let uploadBudget = this.opts.maxUploadBytesPerFrame;
    for (const id of wanted) {
      const item = this.pending.get(id); if (!item || item.uploadSize > uploadBudget) continue;
      this.pending.delete(id); this.pendingTotal -= item.size;
      try {
        const value = this.opts.upload(id, item.bytes);
        this.reserved -= item.size;
        this.live.set(id, { value, size: item.size, used: ++this.clock });
        this.bytes += item.size; this.uploaded += item.uploadSize; uploadBudget -= item.uploadSize;
      } catch (err) { this.reserved -= item.size; this.fail(id, err); continue; }
      this.opts.onChange?.();
    }

    let requests = 0;
    for (const id of wanted) {
      if (requests >= this.opts.maxRequestsPerFrame || this.flights.size >= this.opts.maxConcurrentLoads) break;
      if (this.live.has(id) || this.pending.has(id) || this.flights.has(id) || this.failedIds.has(id)) continue;
      let size: number, up: number;
      try { size = byteSize(id); up = uploadSize(id); }
      catch (err) { this.fail(id, err); continue; }
      if (!Number.isSafeInteger(size) || size <= 0 || size > this.opts.maxResidentBytes || !Number.isSafeInteger(up) || up <= 0 || up > this.opts.maxUploadBytesPerFrame) {
        this.fail(id, new RangeError(`Page ${id} exceeds byte limits`)); continue;
      }
      this.evictToFit(size);
      if (this.bytes + this.reserved + size > this.opts.maxResidentBytes) continue;
      const controller = new AbortController(), flight: Flight = { controller, size, uploadSize: up };
      this.flights.set(id, flight); this.reserved += size; requests++;
      let loading: Promise<ArrayBuffer>;
      try { loading = this.opts.load(id, controller.signal); }
      catch (err) { this.flights.delete(id); this.reserved -= size; this.fail(id, err); continue; }
      Promise.resolve(loading).then(data => {
        if (this.dead || this.flights.get(id) !== flight || controller.signal.aborted) return;
        this.flights.delete(id);
        if (data.byteLength > size) { this.reserved -= size; this.fail(id, new RangeError(`Loaded page ${id} exceeds resident byte budget`)); return; }
        this.pending.set(id, { bytes: data, size, uploadSize: up, used: ++this.clock });
        this.pendingTotal += size;
        this.opts.onChange?.();
      }, err => {
        if (this.flights.get(id) !== flight || controller.signal.aborted || this.dead) return;
        this.flights.delete(id); this.reserved -= size; this.fail(id, err);
      });
    }
  }

  get(id: number): T | undefined { const item = this.live.get(id); if (item) item.used = ++this.clock; return item?.value; }
  retry(id: number): void { this.failedIds.delete(id); }
  destroy(): void {
    if (this.dead) return;
    this.dead = true;
    for (const flight of this.flights.values()) flight.controller.abort();
    this.flights.clear(); this.pending.clear(); this.reserved = 0; this.pendingTotal = 0;
    for (const item of this.live.values()) this.opts.dispose(item.value);
    this.live.clear(); this.wanted.clear(); this.failedIds.clear(); this.bytes = 0;
  }
  stats() { return { residentBytes: this.bytes, pendingBytes: this.pendingTotal, reservedBytes: this.reserved, uploadedBytes: this.uploaded, evictions: this.evictionCount, failed: this.failureCount, active: this.flights.size }; }

  private fail(id: number, err: unknown): void { if (!this.wanted.has(id)) return; this.failedIds.add(id); this.failureCount++; this.opts.onError?.(id, err); }
  private evictToFit(extra: number): void {
    while (this.bytes + this.reserved + extra > this.opts.maxResidentBytes) {
      let oldestId: number | undefined, oldest = Infinity;
      for (const [id, item] of this.live) if (!this.wanted.has(id) && item.used < oldest) { oldest = item.used; oldestId = id; }
      if (oldestId === undefined) break;
      const item = this.live.get(oldestId)!; this.live.delete(oldestId); this.bytes -= item.size; this.evictionCount++;
      this.opts.dispose(item.value); this.opts.onChange?.();
    }
  }
}
