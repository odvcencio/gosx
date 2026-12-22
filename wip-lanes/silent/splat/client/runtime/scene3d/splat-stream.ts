import type { ParsedSplatCloud } from './splat-ply.js';

export const STREAM_SPLAT_BYTES = 256;
export interface SplatTimeWindow {
  start: number;
  end: number;
}
export interface SplatStreamFrame {
  index: number;
  time: number;
  duration?: number;
  rootPageId: number;
  pageCount: number;
  pointCount: number;
}
export interface SplatStreamPage {
  id: number; offset: number; count: number; min: [number, number, number]; max: [number, number, number];
  shScale: number; children: number[];
  frameIndex?: number;
  timeWindow?: SplatTimeWindow;
}
export interface SplatStreamManifest {
  version: number; count: number; pages: SplatStreamPage[];
  timeWindow?: SplatTimeWindow;
  fps?: number;
  loop?: boolean;
  frames?: SplatStreamFrame[];
}

export interface SplatWorkloadProfile {
  webgpu?: boolean;
  relight?: boolean;
  shBands?: number;
  sortMode?: 'radix' | 'bitonic' | 'none';
  shadowCasting?: boolean;
  bytesPerPoint?: number;
  uploadBytesPerPoint?: number;
}

export interface SplatByteCosts {
  recordBytes: number;
  shBytes: number;
  sortBytes: number;
  relightBytes: number;
  shadowBytes: number;
  residentBytesPerPoint: number;
  uploadBytesPerPoint: number;
}

export interface SplatViewHysteresis {
  /** Minimum view-space camera translation before reselecting pages. Default: 0. */
  positionEpsilon?: number;
  /** Minimum rotation cosine delta (1 - dot) before reselecting pages. Default: 0. */
  rotationEpsilon?: number;
  /** Minimum relative focal-length delta |df| / max(|f|, 1e-6) before reselecting. Default: 0. */
  focalEpsilon?: number;
}

export interface SplatPageSelectionOptions {
  /** Resident byte cost per splat. Defaults to STREAM_SPLAT_BYTES (256). */
  bytesPerPoint?: number;
  /** Root page ID to traverse (defaults to 0; dynamic frames supply their rootPageId). */
  rootPageId?: number;
  /** Previously selected page IDs used for exit-threshold and retention hysteresis. */
  previousIds?: readonly number[];
  /** Exit threshold multiplier in [0, 1] applied to minPixelRadius for previousIds. Default: 1. */
  hysteresisFactor?: number;
  /** Non-negative score bonus added to previousIds to reduce boundary churn. Default: 0. */
  retentionBonus?: number;
  /** Camera velocity in world units/second, used to prefetch pages in the travel direction. */
  velocity?: ArrayLike<number>;
  /** Prediction horizon for velocity prefetch. Defaults to 0.75 seconds. */
  prefetchSeconds?: number;
  /** Shared world/splat VRAM allocator. */
  sharedBudget?: UnifiedResidencyBudget;
  /** Unique namespace for this splat stream's claims. Defaults to splat-pages. */
  budgetOwner?: string;
  /** Called when another stream evicts one of this stream's resident pages. */
  onSharedEvict?: (pageId: number) => void;
}

export interface UnifiedResidencyBudget {
  readonly capacityBytes: number;
  readonly usedBytes: number;
  readonly availableBytes: number;
  reserve(owner: string, key: string, bytes: number, screenError: number, onEvict?: () => void): boolean;
  release(owner: string, key: string): boolean;
  releaseOwner(owner: string): number;
}

interface ResidencyLease {
  owner: string;
  key: string;
  bytes: number;
  screenError: number;
  onEvict?: () => void;
}

export function createUnifiedResidencyBudget(capacityBytes: number): UnifiedResidencyBudget {
  if (!Number.isSafeInteger(capacityBytes) || capacityBytes < 0) throw new RangeError('invalid shared residency budget');
  const leases = new Map<string, ResidencyLease>();
  let usedBytes = 0;
  const leaseId = (owner: string, key: string): string => JSON.stringify([owner, key]);
  const release = (owner: string, key: string): boolean => {
    const id = leaseId(owner, key);
    const lease = leases.get(id);
    if (!lease) return false;
    leases.delete(id);
    usedBytes -= lease.bytes;
    return true;
  };
  const releaseOwner = (owner: string): number => {
    let released = 0;
    for (const lease of leases.values()) {
      if (lease.owner === owner) {
        usedBytes -= lease.bytes;
        leases.delete(leaseId(owner, lease.key));
        released++;
      }
    }
    return released;
  };
  const reserve = (owner: string, key: string, bytes: number, screenError: number, onEvict?: () => void): boolean => {
    if (!owner || !key || !Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isFinite(screenError) || screenError < 0) return false;
    const id = leaseId(owner, key);
    const current = leases.get(id);
    const extra = bytes - (current?.bytes ?? 0);
    const victims = Array.from(leases.entries())
      .filter(([candidateId, lease]) => candidateId !== id && lease.screenError < screenError)
      .sort((a, b) => a[1].screenError - b[1].screenError || a[0].localeCompare(b[0]));
    let reclaimable = 0;
    let victimCount = 0;
    while (usedBytes + extra - reclaimable > capacityBytes && victimCount < victims.length) {
      reclaimable += victims[victimCount]![1].bytes;
      victimCount++;
    }
    if (usedBytes + extra - reclaimable > capacityBytes) return false;
    const evicted: ResidencyLease[] = [];
    for (let i = 0; i < victimCount; i++) {
      const [victimId, victim] = victims[i]!;
      leases.delete(victimId);
      usedBytes -= victim.bytes;
      evicted.push(victim);
    }
    if (current) usedBytes -= current.bytes;
    const lease: ResidencyLease = { owner, key, bytes, screenError, onEvict };
    leases.set(id, lease);
    usedBytes += bytes;
    for (const victim of evicted) {
      try { victim.onEvict?.(); } catch { /* A stale renderer callback cannot corrupt accounting. */ }
    }
    return true;
  };
  return {
    capacityBytes,
    get usedBytes() { return usedBytes; },
    get availableBytes() { return Math.max(0, capacityBytes - usedBytes); },
    reserve,
    release,
    releaseOwner,
  };
}

export function computeSplatByteCosts(profile: SplatWorkloadProfile = {}): SplatByteCosts {
  const webgpu = profile.webgpu ?? true;
  const rawBands = profile.shBands ?? (webgpu ? 1 : 0);
  if (!Number.isFinite(rawBands)) throw new RangeError('invalid splat SH band count');
  const shBands = Math.min(3, Math.max(0, Math.trunc(rawBands)));
  const recordBytes = 64;
  const shBytes = webgpu ? shBands * (shBands + 2) * 16 : 0;
  const sortMode = profile.sortMode ?? (webgpu ? 'radix' : 'none');
  const sortBytes = sortMode === 'radix' ? 24 : sortMode === 'bitonic' ? 8 : (webgpu ? 8 : 4);
  const relightBytes = webgpu && profile.relight ? 64 : 0;
  const shadowBytes = webgpu && profile.shadowCasting ? 16 : 0;
  const explicitResident = profile.bytesPerPoint;
  const explicitUpload = profile.uploadBytesPerPoint;
  if (explicitResident !== undefined && (!Number.isSafeInteger(explicitResident) || explicitResident <= 0)) {
    throw new RangeError('invalid bytesPerPoint');
  }
  if (explicitUpload !== undefined && (!Number.isSafeInteger(explicitUpload) || explicitUpload <= 0)) {
    throw new RangeError('invalid uploadBytesPerPoint');
  }
  const uploadBytesPerPoint = explicitUpload ?? (recordBytes + shBytes);
  const residentBytesPerPoint = explicitResident ?? (recordBytes + shBytes + sortBytes + relightBytes + shadowBytes);
  return { recordBytes, shBytes, sortBytes, relightBytes, shadowBytes, residentBytesPerPoint, uploadBytesPerPoint };
}

export function shouldReselectSplatView(
  prevView: ArrayLike<number>,
  nextView: ArrayLike<number>,
  prevFocal: number,
  nextFocal: number,
  hysteresis: SplatViewHysteresis = {},
): boolean {
  if (!Number.isFinite(prevFocal) || !Number.isFinite(nextFocal)) return true;
  const posEps = Math.max(0, hysteresis.positionEpsilon ?? 0);
  const rotEps = Math.max(0, hysteresis.rotationEpsilon ?? 0);
  const focalEps = Math.max(0, hysteresis.focalEpsilon ?? 0);
  if (posEps === 0 && rotEps === 0 && focalEps === 0) {
    if (prevFocal !== nextFocal) return true;
    for (let i = 0; i < 16; i++) if (prevView[i] !== nextView[i]) return true;
    return false;
  }
  if (Math.abs(nextFocal - prevFocal) / Math.max(Math.abs(prevFocal), 1e-6) > focalEps) return true;
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(prevView[i]) || !Number.isFinite(nextView[i])) return true;
  }
  const dx = (nextView[12] ?? 0) - (prevView[12] ?? 0);
  const dy = (nextView[13] ?? 0) - (prevView[13] ?? 0);
  const dz = (nextView[14] ?? 0) - (prevView[14] ?? 0);
  if (Math.hypot(dx, dy, dz) > posEps) return true;
  const axisDot = (o0: number, o1: number, o2: number): number => {
    const ax = prevView[o0] ?? 0, ay = prevView[o1] ?? 0, az = prevView[o2] ?? 0;
    const bx = nextView[o0] ?? 0, by = nextView[o1] ?? 0, bz = nextView[o2] ?? 0;
    const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz);
    if (la < 1e-12 || lb < 1e-12) return -1;
    return (ax * bx + ay * by + az * bz) / (la * lb);
  };
  const fwdDot = axisDot(2, 6, 10);
  const rightDot = axisDot(0, 4, 8);
  return Math.min(fwdDot, rightDot) < 1 - rotEps;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const f32 = (n: unknown): n is number => finite(n) && Math.abs(n) <= 3.4028234663852886e38;
const parseTimeWindow = (w: unknown): SplatTimeWindow | null => {
  if (!w || typeof w !== 'object') return null;
  const tw = w as { start?: unknown; end?: unknown };
  if (!finite(tw.start) || !finite(tw.end) || tw.start > tw.end) return null;
  return { start: tw.start, end: tw.end };
};
export function validateSplatManifest(value: unknown): SplatStreamManifest {
  const bad = (): never => { throw new Error('invalid splat stream manifest'); };
  if (!value || typeof value !== 'object') return bad();
  const m = value as Record<string, unknown>;
  const rawPagesInput = m.pages;
  if (m.version !== 1 || !Number.isSafeInteger(m.count) || (m.count as number) < 0 ||
      (rawPagesInput !== null && rawPagesInput !== undefined && !Array.isArray(rawPagesInput)) ||
      ((rawPagesInput as unknown[] | null | undefined)?.length ?? 0) > 65536 ||
      (m.count as number) > 65536 * 65536) return bad();
  const count = m.count as number;
  const rawPages = (rawPagesInput as unknown[] | null | undefined) ?? [];
  if ((count === 0) !== (rawPages.length === 0)) return bad();
  const hasFrames = m.frames !== undefined && m.frames !== null;
  if (hasFrames && !Array.isArray(m.frames)) return bad();

  let manifestWindow: SplatTimeWindow | undefined;
  if (m.timeWindow !== undefined && m.timeWindow !== null) {
    const parsed = parseTimeWindow(m.timeWindow);
    if (!parsed) return bad();
    manifestWindow = parsed;
  }
  let fps: number | undefined;
  if (m.fps !== undefined && m.fps !== null) {
    if (!finite(m.fps) || m.fps < 0) return bad();
    fps = m.fps;
  }
  let loop: boolean | undefined;
  if (m.loop !== undefined && m.loop !== null) {
    if (typeof m.loop !== 'boolean') return bad();
    loop = m.loop;
  }

  let offset = 0;
  const pages: SplatStreamPage[] = rawPages.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw as SplatStreamPage;
    const r = raw as Record<string, unknown>;
    const base: SplatStreamPage = {
      id: r.id as number,
      offset: r.offset as number,
      count: r.count as number,
      min: r.min as [number, number, number],
      max: r.max as [number, number, number],
      shScale: r.shScale as number,
      children: (r.children ?? []) as number[],
    };
    if (r.frameIndex !== undefined && r.frameIndex !== null) base.frameIndex = r.frameIndex as number;
    if (r.timeWindow !== undefined && r.timeWindow !== null) base.timeWindow = r.timeWindow as SplatTimeWindow;
    return base;
  });

  const seen = new Uint8Array(pages.length);
  const pageOwner = new Int32Array(pages.length).fill(-1);
  const pageRangeEnd = new Int32Array(pages.length).fill(pages.length);
  let frames: SplatStreamFrame[] | undefined;
  if (hasFrames) {
    const rawFrames = m.frames as unknown[];
    frames = [];
    let nextPageID = 0;
    let totalFramePoints = 0;
    for (let fi = 0; fi < rawFrames.length; fi++) {
      const rf = rawFrames[fi];
      if (!rf || typeof rf !== 'object') return bad();
      const f = rf as Record<string, unknown>;
      if (f.index !== fi || !finite(f.time) ||
          (f.duration !== undefined && (!finite(f.duration) || f.duration < 0)) ||
          f.rootPageId !== nextPageID ||
          !Number.isSafeInteger(f.pageCount) || (f.pageCount as number) < 0 ||
          nextPageID + (f.pageCount as number) > pages.length ||
          !Number.isSafeInteger(f.pointCount) || (f.pointCount as number) < 0) return bad();
      const pageCount = f.pageCount as number;
      const pointCount = f.pointCount as number;
      const end = nextPageID + pageCount;
      if (pageCount > 0) {
        seen[nextPageID] = 1;
        for (let pid = nextPageID; pid < end; pid++) {
          pageOwner[pid] = fi;
          pageRangeEnd[pid] = end;
        }
      }
      const frame: SplatStreamFrame = {
        index: fi,
        time: f.time,
        rootPageId: nextPageID,
        pageCount,
        pointCount,
        ...(f.duration !== undefined ? { duration: f.duration as number } : {}),
      };
      frames.push(frame);
      nextPageID = end;
      totalFramePoints += pointCount;
    }
    if (nextPageID !== pages.length || totalFramePoints !== count) return bad();
  }

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!;
    if (!p || p.id !== i || p.offset !== offset || !Number.isSafeInteger(p.count) || p.count <= 0 || p.count > 65536 || !Array.isArray(p.children) || p.children.length > 2 || !Array.isArray(p.min) || !Array.isArray(p.max) || p.min.length !== 3 || p.max.length !== 3 || !f32(p.shScale * 127) || !f32(p.shScale) || p.shScale < 0) return bad();
    for (let a = 0; a < 3; a++) if (!f32(p.min[a]) || !f32(p.max[a]) || p.min[a]! > p.max[a]!) return bad();
    if (p.frameIndex !== undefined) {
      if (!Number.isSafeInteger(p.frameIndex) || p.frameIndex < 0) return bad();
      if (frames && p.frameIndex !== pageOwner[i]) return bad();
    }
    if (p.timeWindow !== undefined) {
      const parsed = parseTimeWindow(p.timeWindow);
      if (!parsed) return bad();
      p.timeWindow = parsed;
    }
    if (!hasFrames && i === 0) seen[0] = 1;
    if (!seen[i]) return bad();
    offset += p.count * 48;
    const maxChild = pageRangeEnd[i]!;
    for (const c of p.children) {
      if (!Number.isInteger(c) || c <= i || c >= maxChild || seen[c]) return bad();
      seen[c] = 1;
      const q = pages[c];
      if (!q || !Array.isArray(q.min) || !Array.isArray(q.max)) return bad();
      for (let a = 0; a < 3; a++) if (p.min[a]! > q.min[a]! || p.max[a]! < q.max[a]!) return bad();
    }
  }
  if (offset !== count * 48) return bad();
  return {
    version: 1,
    count,
    pages,
    ...(manifestWindow ? { timeWindow: manifestWindow } : {}),
    ...(fps !== undefined ? { fps } : {}),
    ...(loop !== undefined ? { loop } : {}),
    ...(frames ? { frames } : {}),
  };
}

export function resolveSplatFrameAtTime(manifest: SplatStreamManifest, time: number): SplatStreamFrame | undefined {
  const frames = manifest.frames;
  if (!frames || frames.length === 0 || !Number.isFinite(time)) return undefined;
  const first = frames[0]!;
  const last = frames[frames.length - 1]!;
  const start = manifest.timeWindow?.start ?? first.time;
  const end = manifest.timeWindow?.end ?? (last.time + (last.duration ?? 0));
  const total = end - start;
  let t = time;
  if (manifest.loop && total > 0) {
    t = start + ((((time - start) % total) + total) % total);
  } else {
    t = Math.min(Math.max(time, start), end);
  }
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid]!.time <= t) lo = mid;
    else hi = mid - 1;
  }
  return frames[lo];
}

export function resolveSplatFramesInWindow(
  manifest: SplatStreamManifest,
  windowStart: number,
  windowEnd: number,
): SplatStreamFrame[] {
  const frames = manifest.frames;
  if (!frames || frames.length === 0 || !Number.isFinite(windowStart) || !Number.isFinite(windowEnd) || windowStart > windowEnd) {
    return [];
  }
  const first = frames[0]!;
  const last = frames[frames.length - 1]!;
  const spanStart = manifest.timeWindow?.start ?? first.time;
  const spanEnd = manifest.timeWindow?.end ?? (last.time + (last.duration ?? 0));
  const total = spanEnd - spanStart;
  const overlaps = (a0: number, a1: number, b0: number, b1: number): boolean => a1 > b0 && a0 <= b1 || (a0 === a1 && a0 >= b0 && a0 <= b1);
  if (manifest.loop && total > 0) {
    if (windowEnd - windowStart >= total) return frames.slice();
    const s = spanStart + ((((windowStart - spanStart) % total) + total) % total);
    const e = s + (windowEnd - windowStart);
    return frames.filter(f => {
      const f0 = f.time, f1 = f.time + (f.duration ?? 0);
      return overlaps(f0, f1, s, Math.min(e, spanEnd)) || (e > spanEnd && overlaps(f0, f1, spanStart, spanStart + (e - spanEnd)));
    });
  }
  return frames.filter(f => overlaps(f.time, f.time + (f.duration ?? 0), windowStart, windowEnd));
}

export function selectSplatPages(
  manifest: SplatStreamManifest,
  camera: ArrayLike<number>,
  budgetBytes: number,
  pixelsPerRadian: number,
  minPixelRadius: number,
  visible?: (p: SplatStreamPage) => boolean,
  maxPages = Infinity,
  options?: SplatPageSelectionOptions,
): number[] {
  const pages = manifest.pages;
  const bytesPerPoint = options?.bytesPerPoint ?? STREAM_SPLAT_BYTES;
  const rootId = options?.rootPageId ?? 0;
  const sharedBudget = options?.sharedBudget;
  const budgetOwner = options?.budgetOwner ?? 'splat-pages';
  if (sharedBudget) sharedBudget.releaseOwner(budgetOwner);
  const effectiveBudget = sharedBudget ? Math.min(budgetBytes, sharedBudget.capacityBytes) : budgetBytes;
  if (!pages.length || !Number.isInteger(rootId) || rootId < 0 || rootId >= pages.length ||
      !(maxPages >= 1) || !Number.isFinite(effectiveBudget) || !Number.isFinite(bytesPerPoint) || bytesPerPoint <= 0 ||
      effectiveBudget < pages[rootId]!.count * bytesPerPoint || (visible && !visible(pages[rootId]!))) return [];
  const rawFactor = options?.hysteresisFactor;
  const hysteresisFactor = rawFactor !== undefined && Number.isFinite(rawFactor) ? Math.min(1, Math.max(0, rawFactor)) : 1;
  const rawBonus = options?.retentionBonus;
  const retentionBonus = rawBonus !== undefined && Number.isFinite(rawBonus) ? Math.max(0, rawBonus) : 0;
  const prevSet = options?.previousIds && options.previousIds.length ? new Set(options.previousIds) : null;
  const minExitRadius = minPixelRadius * hysteresisFactor;
  const velocityX = options?.velocity?.[0] ?? 0;
  const velocityY = options?.velocity?.[1] ?? 0;
  const velocityZ = options?.velocity?.[2] ?? 0;
  const speed = Math.hypot(velocityX, velocityY, velocityZ);
  const horizon = Number.isFinite(options?.prefetchSeconds) ? Math.max(0, options?.prefetchSeconds ?? 0) : 0.75;
  const predictedCamera = speed > 0 ? [
    (camera[0] ?? 0) + velocityX * horizon,
    (camera[1] ?? 0) + velocityY * horizon,
    (camera[2] ?? 0) + velocityZ * horizon,
  ] : null;
  const scoreAt = (p: SplatStreamPage, cx: number, cy: number, cz: number): number => {
    const dx = (p.min[0] + p.max[0]) / 2 - cx, dy = (p.min[1] + p.max[1]) / 2 - cy, dz = (p.min[2] + p.max[2]) / 2 - cz;
    return Math.hypot(p.max[0]-p.min[0], p.max[1]-p.min[1], p.max[2]-p.min[2]) * .5 / Math.max(1e-6, Math.hypot(dx,dy,dz)) * pixelsPerRadian;
  };
  const score = (p: SplatStreamPage): number => {
    const currentScore = scoreAt(p, camera[0] ?? 0, camera[1] ?? 0, camera[2] ?? 0);
    if (!predictedCamera) return currentScore;
    return Math.max(currentScore, scoreAt(p, predictedCamera[0]!, predictedCamera[1]!, predictedCamera[2]!) * 0.85);
  };
  type Candidate = { id: number; rawScore: number; heapScore: number };
  const heap: Candidate[] = [];
  const better = (a: Candidate, b: Candidate): boolean => a.heapScore > b.heapScore || (a.heapScore === b.heapScore && a.id < b.id);
  const push = (v: Candidate): void => { let i=heap.length; heap.push(v); while(i>0){const p=(i-1)>>1;if(!better(v,heap[p]!))break;heap[i]=heap[p]!;i=p;}heap[i]=v; };
  const pop = (): Candidate => { const top=heap[0]!, last=heap.pop()!; if(heap.length){let i=0;while(true){let c=i*2+1;if(c>=heap.length)break;if(c+1<heap.length&&better(heap[c+1]!,heap[c]!))c++;if(!better(heap[c]!,last))break;heap[i]=heap[c]!;i=c;}heap[i]=last;}return top; };
  const enqueue = (id: number): void => {
    const child = pages[id]!;
    if (visible && !visible(child)) return;
    const rawScore = score(child);
    const heapScore = prevSet?.has(id) ? rawScore + retentionBonus : rawScore;
    push({ id, rawScore, heapScore });
  };
  const out = [rootId];
  let used = pages[rootId]!.count * bytesPerPoint;
  for (const id of pages[rootId]!.children) enqueue(id);
  while (heap.length && out.length < maxPages) {
    const c = pop();
    if (c.heapScore < minExitRadius) break;
    const threshold = prevSet?.has(c.id) ? minExitRadius : minPixelRadius;
    if (c.rawScore < threshold) continue;
    const p = pages[c.id]!;
    const cost = p.count * bytesPerPoint;
    if (used + cost > effectiveBudget) continue;
    used += cost;
    out.push(c.id);
    for (const id of p.children) enqueue(id);
  }
  if (!sharedBudget) return out;
  const admitted: number[] = [];
  for (const id of out) {
    const page = pages[id]!;
    const bytes = Math.ceil(page.count * bytesPerPoint);
    const evicted = (): void => {
      const index = admitted.indexOf(id);
      if (index >= 0) admitted.splice(index, 1);
      options?.onSharedEvict?.(id);
    };
    if (sharedBudget.reserve(budgetOwner, String(id), bytes, score(page), evicted)) admitted.push(id);
  }
  if (!admitted.includes(rootId)) {
    sharedBudget.releaseOwner(budgetOwner);
    return [];
  }
  return admitted;
}

export function decodeSplatPage(page: SplatStreamPage, bytes: ArrayBuffer): ParsedSplatCloud & { segments: Uint32Array; sh: Float32Array } {
  if (!Number.isSafeInteger(page.count) || page.count < 0 || page.count * 48 !== bytes.byteLength || !f32(page.shScale) || page.shScale < 0) throw new Error('invalid splat page bytes');
  const n=page.count, view=new DataView(bytes), positions=new Float32Array(n*3), scales=new Float32Array(n*3), quats=new Float32Array(n*4), colors=new Float32Array(n*3), opacities=new Float32Array(n), segments=new Uint32Array(n), sh=new Float32Array(n*9);
  let minX=Infinity,minY=Infinity,minZ=Infinity,maxX=-Infinity,maxY=-Infinity,maxZ=-Infinity;
  for(let i=0;i<n;i++){
    const o=i*48,x=view.getFloat32(o,true),y=view.getFloat32(o+4,true),z=view.getFloat32(o+8,true),sx=view.getFloat32(o+12,true),sy=view.getFloat32(o+16,true),sz=view.getFloat32(o+20,true);
    if(![x,y,z,sx,sy,sz].every(f32)||sx<=0||sy<=0||sz<=0)throw new Error('invalid splat record');
    positions[i*3]=x;positions[i*3+1]=y;positions[i*3+2]=z;scales[i*3]=sx;scales[i*3+1]=sy;scales[i*3+2]=sz;
    minX=Math.min(minX,x);minY=Math.min(minY,y);minZ=Math.min(minZ,z);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);maxZ=Math.max(maxZ,z);
    const qx=view.getInt8(o+24)/127,qy=view.getInt8(o+25)/127,qz=view.getInt8(o+26)/127,qw=view.getInt8(o+27)/127,len=Math.hypot(qx,qy,qz,qw);
    if(!Number.isFinite(len)||len===0)throw new Error('invalid splat rotation');
    quats[i*4]=qw/len;quats[i*4+1]=qx/len;quats[i*4+2]=qy/len;quats[i*4+3]=qz/len;
    colors[i*3]=view.getUint8(o+28)/255;colors[i*3+1]=view.getUint8(o+29)/255;colors[i*3+2]=view.getUint8(o+30)/255;opacities[i]=view.getUint8(o+31)/255;segments[i]=view.getUint32(o+32,true);
    for(let j=0;j<9;j++)sh[i*9+j]=view.getInt8(o+36+j)*page.shScale;
  }
  const center:[number,number,number]=n?[(minX+maxX)/2,(minY+maxY)/2,(minZ+maxZ)/2]:[0,0,0];let radius=0;
  for(let i=0;i<n;i++)radius=Math.max(radius,Math.hypot(positions[i*3]!-center[0],positions[i*3+1]!-center[1],positions[i*3+2]!-center[2]));
  return {count:n,positions,scales,quats,colors,opacities,shRest:sh,shBands:1,center,radius,segments,sh};
}
