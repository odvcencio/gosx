import assert from "node:assert/strict";
import { test } from "node:test";
import { ResidentPages } from "../runtime/scene3d/residency.ts";

const bytes = (n: number) => new Uint8Array(n).buffer;
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const options = (overrides: Partial<ConstructorParameters<typeof ResidentPages<number>>[0]> = {}) => ({
  maxResidentBytes: 20, maxUploadBytesPerFrame: 20, maxConcurrentLoads: 2, maxRequestsPerFrame: 2,
  load: async () => bytes(2), upload: (id: number) => id, dispose: (_value: number) => {}, ...overrides,
});

test("simultaneous loads reserve resident capacity and upload by upload cost", async () => {
  const resolves = new Map<number, (data: ArrayBuffer) => void>();
  const cache = new ResidentPages(options({ maxResidentBytes: 6,
    load: id => new Promise(resolve => resolves.set(id, resolve)) }));
  cache.frame([1, 2], () => 3, () => 2);
  assert.equal(cache.stats().reservedBytes, 6);
  assert.equal(cache.stats().active, 2);
  resolves.get(1)!(bytes(2)); resolves.get(2)!(bytes(2)); await tick();
  assert.equal(cache.stats().pendingBytes, 6);
  cache.frame([1, 2], () => 3, () => 2);
  assert.equal(cache.stats().residentBytes, 6);
  assert.equal(cache.stats().uploadedBytes, 4);
  assert.equal(cache.stats().reservedBytes, 0);
  cache.destroy();
});

test("cancellation releases reservations and ignores late resolution", async () => {
  let resolve!: (data: ArrayBuffer) => void, aborted = false;
  const cache = new ResidentPages(options({ maxResidentBytes: 2,
    load: (_id, signal) => { signal.addEventListener("abort", () => { aborted = true; }); return new Promise(r => { resolve = r; }); } }));
  cache.frame([1], () => 2); cache.frame([], () => 2);
  assert.equal(aborted, true); assert.equal(cache.stats().reservedBytes, 0);
  resolve(bytes(2)); await tick();
  assert.equal(cache.stats().pendingBytes, 0); assert.equal(cache.stats().active, 0);
  cache.destroy();
});

test("loaded bytes may be smaller than resident accounting size", async () => {
  const cache = new ResidentPages(options({ maxResidentBytes: 8, load: async () => bytes(1) }));
  cache.frame([1], () => 5); await tick();
  assert.equal(cache.stats().pendingBytes, 5);
  cache.frame([1], () => 5);
  assert.equal(cache.stats().residentBytes, 5);
  cache.destroy();
});

test("oversized upload declarations fail before load and retries remain possible", async () => {
  let calls = 0, errors = 0;
  const cache = new ResidentPages(options({ maxUploadBytesPerFrame: 2,
    load: async () => { calls++; return bytes(1); }, onError: () => errors++ }));
  cache.frame([1], () => 1, () => 3); assert.equal(calls, 0); assert.equal(errors, 1);
  cache.retry(1); cache.frame([1], () => 1, () => 2); await tick(); cache.frame([1], () => 1, () => 2);
  assert.equal(calls, 1); assert.equal(cache.get(1), 1); cache.destroy();
});

test("upload failures release budget and can be retried", async () => {
  let uploads = 0, errors = 0;
  const cache = new ResidentPages(options({ maxResidentBytes: 2,
    load: async () => bytes(2), upload: () => { if (!uploads++) throw Error("upload"); return 7; }, onError: () => errors++ }));
  cache.frame([1], () => 2); await tick(); cache.frame([1], () => 2);
  assert.equal(cache.stats().reservedBytes, 0); assert.equal(errors, 1);
  cache.retry(1); cache.frame([1], () => 2); await tick(); cache.frame([1], () => 2);
  assert.equal(cache.get(1), 7); cache.destroy();
});

test("resident budget and dispose release all accounted bytes", async () => {
  let disposed = 0, loads = 0;
  const cache = new ResidentPages(options({ maxResidentBytes: 2, maxConcurrentLoads: 2,
    load: async () => { loads++; return bytes(2); }, dispose: () => { disposed++; } }));
  cache.frame([1, 2], () => 2); await tick(); cache.frame([1, 2], () => 2);
  assert.equal(loads, 1); assert.equal(cache.stats().residentBytes, 2);
  cache.destroy(); assert.equal(disposed, 1); assert.equal(cache.stats().reservedBytes, 0);
  assert.equal(cache.stats().residentBytes, 0);
});

test("failed pages do not retry until explicit retry or demand ends", async () => {
  let calls = 0;
  const cache = new ResidentPages(options({ maxConcurrentLoads: 1,
    load: async () => { calls++; throw Error("no"); } }));
  cache.frame([1], () => 1); await tick(); cache.frame([1], () => 1); assert.equal(calls, 1);
  cache.frame([], () => 1); cache.frame([1], () => 1); await tick(); assert.equal(calls, 2); cache.destroy();
});

 test("synchronous load throws are accounted", () => {
  let errors = 0;
  const cache = new ResidentPages(options({ load: () => { throw Error("sync"); }, onError: () => errors++ }));
  cache.frame([1], () => 2); assert.equal(cache.stats().reservedBytes, 0); assert.equal(errors, 1); cache.destroy();
});
