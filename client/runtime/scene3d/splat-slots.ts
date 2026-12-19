import { STREAM_SPLAT_BYTES, type SplatStreamManifest } from './splat-stream.ts';

export type StreamBudget = {
  maxResidentBytes?: number;
  maxUploadBytesPerFrame?: number;
  maxConcurrentLoads?: number;
  maxRequestsPerFrame?: number;
};

const DEFAULT_RESIDENT = 128 << 20;
const DEFAULT_UPLOAD = 4 << 20;
const MAX_LOADS = 64;
const MAX_REQUESTS = 256;

export function splatStreamLimits(
  manifest: SplatStreamManifest,
  budget: StreamBudget | undefined,
  maxBufferBytes: number,
  webgpu: boolean,
  relight: boolean,
): {
  capacity: number; slotSize: number; slots: number; bytesPerSlot: number;
  maxResidentBytes: number; maxUploadBytesPerFrame: number;
  maxConcurrentLoads: number; maxRequestsPerFrame: number; uploadBytesPerPoint: number;
} {
  const invalid = (): never => { throw new Error('invalid splat stream limits'); };
  if (!manifest || !Array.isArray(manifest.pages) || !Number.isSafeInteger(manifest.count) || manifest.count < 0 ||
      manifest.pages.length > 65536 || manifest.count > 65536 * 65536 ||
      (manifest.count === 0) !== (manifest.pages.length === 0) ||
      !Number.isSafeInteger(maxBufferBytes) || maxBufferBytes < 0) return invalid();
  for (const value of [budget?.maxResidentBytes, budget?.maxUploadBytesPerFrame, budget?.maxConcurrentLoads, budget?.maxRequestsPerFrame]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) return invalid();
  }
  let slotSize = 0;
  for (const page of manifest.pages) {
    if (!page || !Number.isSafeInteger(page.count) || page.count <= 0 || page.count > 65536) return invalid();
    slotSize = Math.max(slotSize, page.count);
  }
  const uploadBytesPerPoint = webgpu ? 112 : 64;
  const bytesPerSlot = slotSize * (STREAM_SPLAT_BYTES + (webgpu && relight ? 64 : 0));
  const maxResidentBytes = budget?.maxResidentBytes || DEFAULT_RESIDENT;
  const maxUploadBytesPerFrame = Math.min(budget?.maxUploadBytesPerFrame || DEFAULT_UPLOAD, maxResidentBytes);
  const maxConcurrentLoads = Math.min(budget?.maxConcurrentLoads || 4, MAX_LOADS);
  const maxRequestsPerFrame = Math.min(budget?.maxRequestsPerFrame || 8, MAX_REQUESTS);
  if (!manifest.pages.length) return { capacity: 0, slotSize: 0, slots: 0, bytesPerSlot: 0, maxResidentBytes, maxUploadBytesPerFrame, maxConcurrentLoads, maxRequestsPerFrame, uploadBytesPerPoint };

  // One slot is the largest page and must fit both the resident and per-frame upload budgets.
  if (bytesPerSlot > maxResidentBytes || slotSize * uploadBytesPerPoint > maxUploadBytesPerFrame) return invalid();
  const slots = Math.min(manifest.pages.length, Math.floor(maxResidentBytes / bytesPerSlot),
    Math.floor(maxBufferBytes / 64 / slotSize), Math.floor((65535 * 256) / slotSize));
  if (slots < 1) return invalid();
  return { capacity: slotSize * slots, slotSize, slots, bytesPerSlot, maxResidentBytes, maxUploadBytesPerFrame, maxConcurrentLoads, maxRequestsPerFrame, uploadBytesPerPoint };
}
