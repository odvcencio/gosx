import {
  STREAM_SPLAT_BYTES,
  computeSplatByteCosts,
  type SplatByteCosts,
  type SplatStreamManifest,
  type SplatWorkloadProfile,
} from './splat-stream.ts';

export type StreamBudget = {
  maxResidentBytes?: number;
  maxUploadBytesPerFrame?: number;
  maxConcurrentLoads?: number;
  maxRequestsPerFrame?: number;
  bytesPerPoint?: number;
  uploadBytesPerPoint?: number;
  shBands?: number;
  sortMode?: 'radix' | 'bitonic' | 'none';
  shadowCasting?: boolean;
  workload?: SplatWorkloadProfile;
};

const DEFAULT_RESIDENT = 128 << 20;
const DEFAULT_UPLOAD = 4 << 20;
const MAX_LOADS = 64;
const MAX_REQUESTS = 256;

function hasWorkloadOverrides(budget: StreamBudget | undefined, workload: SplatWorkloadProfile | undefined): boolean {
  if (workload !== undefined) return true;
  if (!budget) return false;
  return budget.workload !== undefined ||
    budget.bytesPerPoint !== undefined ||
    budget.uploadBytesPerPoint !== undefined ||
    budget.shBands !== undefined ||
    budget.sortMode !== undefined ||
    budget.shadowCasting !== undefined;
}

function mergeWorkload(
  budget: StreamBudget | undefined,
  workload: SplatWorkloadProfile | undefined,
  webgpu: boolean,
  relight: boolean,
): SplatWorkloadProfile {
  return {
    webgpu,
    relight,
    ...(budget?.shBands !== undefined ? { shBands: budget.shBands } : {}),
    ...(budget?.sortMode !== undefined ? { sortMode: budget.sortMode } : {}),
    ...(budget?.shadowCasting !== undefined ? { shadowCasting: budget.shadowCasting } : {}),
    ...(budget?.bytesPerPoint !== undefined ? { bytesPerPoint: budget.bytesPerPoint } : {}),
    ...(budget?.uploadBytesPerPoint !== undefined ? { uploadBytesPerPoint: budget.uploadBytesPerPoint } : {}),
    ...budget?.workload,
    ...workload,
  };
}

export function splatStreamLimits(
  manifest: SplatStreamManifest,
  budget: StreamBudget | undefined,
  maxBufferBytes: number,
  webgpu: boolean,
  relight: boolean,
  workload?: SplatWorkloadProfile,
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
  const useWorkload = hasWorkloadOverrides(budget, workload);
  let costs: SplatByteCosts | undefined;
  if (useWorkload) {
    try { costs = computeSplatByteCosts(mergeWorkload(budget, workload, webgpu, relight)); }
    catch { return invalid(); }
  }
  const uploadBytesPerPoint = costs ? costs.uploadBytesPerPoint : (webgpu ? 112 : 64);
  const perPointResident = costs ? costs.residentBytesPerPoint : (STREAM_SPLAT_BYTES + (webgpu && relight ? 64 : 0));
  const bytesPerSlot = slotSize * perPointResident;
  const maxBindingBytesPerPoint = costs ? Math.max(64, costs.shBytes) : 64;
  const maxResidentBytes = budget?.maxResidentBytes || DEFAULT_RESIDENT;
  const maxUploadBytesPerFrame = Math.min(budget?.maxUploadBytesPerFrame || DEFAULT_UPLOAD, maxResidentBytes);
  const maxConcurrentLoads = Math.min(budget?.maxConcurrentLoads || 4, MAX_LOADS);
  const maxRequestsPerFrame = Math.min(budget?.maxRequestsPerFrame || 8, MAX_REQUESTS);
  if (!manifest.pages.length) return { capacity: 0, slotSize: 0, slots: 0, bytesPerSlot: 0, maxResidentBytes, maxUploadBytesPerFrame, maxConcurrentLoads, maxRequestsPerFrame, uploadBytesPerPoint };

  // One slot is the largest page and must fit both the resident and per-frame upload budgets.
  if (bytesPerSlot > maxResidentBytes || slotSize * uploadBytesPerPoint > maxUploadBytesPerFrame) return invalid();
  const slots = Math.min(manifest.pages.length, Math.floor(maxResidentBytes / bytesPerSlot),
    Math.floor(maxBufferBytes / maxBindingBytesPerPoint / slotSize), Math.floor((65535 * 256) / slotSize));
  if (slots < 1) return invalid();
  return { capacity: slotSize * slots, slotSize, slots, bytesPerSlot, maxResidentBytes, maxUploadBytesPerFrame, maxConcurrentLoads, maxRequestsPerFrame, uploadBytesPerPoint };
}

/**
 * Compute workload-aware streaming limits along with the per-point byte breakdown.
 * Unlike the legacy default path on splatStreamLimits, this always derives resident
 * and upload budgets from the active backend, SH bands, sort mode, relighting, and
 * shadow-casting configuration.
 */
export function calculateSplatStreamBudget(
  manifest: SplatStreamManifest,
  budget: StreamBudget | undefined,
  maxBufferBytes: number,
  webgpu: boolean,
  relight: boolean,
  workload?: SplatWorkloadProfile,
): ReturnType<typeof splatStreamLimits> & { costs: SplatByteCosts } {
  const merged = mergeWorkload(budget, workload, webgpu, relight);
  const costs = computeSplatByteCosts(merged);
  const limits = splatStreamLimits(manifest, budget, maxBufferBytes, webgpu, relight, merged);
  return { ...limits, costs };
}
