import { ResidentPages } from './residency.ts';
import { fetchSplatPage } from './splat-fetch.ts';
import { splatStreamView } from './splat-frustum.ts';
import { SplatSegments, type SplatSegmentsSnapshot } from './splat-segments.ts';
import { splatStreamLimits, type StreamBudget } from './splat-slots.ts';
import { decodeSplatPage, selectSplatPages, type SplatStreamManifest } from './splat-stream.ts';
import type { SplatCameraUniforms } from './splat-gl.ts';
import type { ParsedSplatCloud } from './splat-ply.ts';
import type { SplatPageRange } from './splat-records.ts';
import type { SplatRenderPass, SplatUpAxis } from './splat-runtime.ts';

export interface SplatStreamConfig {
  manifest: string;
  budget?: StreamBudget;
  minPixelRadius?: number;
  segments?: SplatSegmentsSnapshot;
}

interface StreamTarget {
  binary: string;
  fetchFn: typeof fetch;
  adapterLimit: number;
  webgpu: boolean;
  relight: boolean;
  model: Float32Array;
  upAxis: SplatUpAxis;
  transform: (cloud: ParsedSplatCloud) => ParsedSplatCloud;
  create: (cloud: ParsedSplatCloud, slotSize: number) => SplatRenderPass;
  invalidate: () => void;
  onError: (err: unknown) => void;
}

// Point storage and sort buffers are allocated once for a bounded working
// set. The pass sorts visible records from every slot together. Changing
// the camera never needs to copy records between slots.
export function createResidentSplats(manifest: SplatStreamManifest, config: SplatStreamConfig, target: StreamTarget) {
  const limits = splatStreamLimits(manifest, config.budget, target.adapterLimit, target.webgpu, target.relight);
  const { capacity, slots, bytesPerSlot, slotSize, uploadBytesPerPoint } = limits;
  const radius = config.minPixelRadius ?? 1;
  if (!Number.isFinite(radius) || radius < 0) throw new RangeError('Invalid splat screen radius');
  const segments = new SplatSegments();
  if (config.segments) segments.restore(config.segments);
  if (!capacity) return;
  const empty = new Float32Array();
  const pass = target.create({ count: capacity, positions: empty, quats: empty, colors: empty,
    opacities: empty, scales: empty, shRest: null, shBands: 0, center:[0,0,0], radius:0 }, slotSize);
  if (!pass.uploadPage || !pass.selectPages) {
    pass.dispose?.();
    throw new Error('Renderer does not support streamed splat pages');
  }

  const free: number[] = [];
  let next = 0, count = 0, changed = true, rootFailed = false;
  const index = manifest.pages;
  const records = new ResidentPages<SplatPageRange>({
    ...limits,
    maxResidentBytes: slots * bytesPerSlot,
    load: (id, signal) => fetchSplatPage(target.fetchFn, target.binary, index[id]!, manifest.count, signal),
    upload(id, bytes) {
      const decoded = decodeSplatPage(index[id]!, bytes);
      const cloud = target.transform(segments.apply(decoded, decoded.segments));
      const start = free.pop() ?? next++ * slotSize;
      try { pass.uploadPage!(start, cloud); }
      catch (e) { free.push(start); throw e; }
      changed = true;
      return { start, count: cloud.count };
    },
    dispose(range) { free.push(range.start); changed = true; },
    onChange: target.invalidate,
    onError(id, error) {
      if (id === 0) rootFailed = true;
      target.onError(error);
      target.invalidate();
    },
  });

  let wanted: number[] = [];
  const lastView = new Float64Array(16), lastVP = new Float64Array(16);
  const visible: SplatPageRange[] = [];
  const root = [0];
  const size = () => bytesPerSlot;
  const charge = (id: number) => index[id]!.count * uploadBytesPerPoint;
  let lastFocal = NaN, pending = true;
  function frame(camera: SplatCameraUniforms) {
    if (rootFailed) return;
    const focal = camera.focal[1]!;
    let moved = lastFocal !== focal;
    for (let i = 0; i < 16 && !moved; i++)
      moved = lastVP[i] !== camera.viewProj[i] || lastView[i] !== camera.view[i];
    if (!moved && !pending) return;
    if (moved) {
      lastFocal = focal;
      lastView.set(camera.view);
      lastVP.set(camera.viewProj);
      const view = splatStreamView(target.model, target.upAxis, camera.view, camera.viewProj, focal);
      const ids = selectSplatPages(manifest, view.eye, slots * bytesPerSlot, view.pixelsPerRadian, radius, view.visible, slots);
      if (ids.length !== wanted.length || ids.some((id, i) => id !== wanted[i])) {
        wanted = ids;
        changed = true;
      }
    }
    // Validate a representative page before requesting descendants. If
    // byte ranges are unsupported this avoids downloading the same asset
    // through several simultaneous requests.
    const loadingRoot = wanted.length > 0 && !records.get(0);
    records.frame(loadingRoot ? root : wanted, size, charge);
    if (changed) {
      count = 0;
      visible.length = 0;
      for (const id of wanted) {
        const range = records.get(id);
        if (!range) continue;
        visible.push(range);
        count += range.count;
      }
      pass.selectPages!(visible);
      changed = false;
    }
    pending = visible.length < wanted.length;
  }
  return { pass, frame, get count() { return count; },
    stats: () => ({ ...records.stats(), selected: visible.length, wanted: wanted.length, capacity, count }),
    destroy: () => records.destroy() };
}
