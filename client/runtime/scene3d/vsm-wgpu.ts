// vsm-wgpu.ts — Virtual Shadow Maps (VSM) with physical page pool LRU allocator,
// GPU/CPU virtual-to-physical address translation, and static-page cache invalidation.
// Exposed via window.__gosx_scene3d_vsm_wgpu_api.

interface VSMAABB {
  min: [number, number, number];
  max: [number, number, number];
}

interface VSMVirtualLight {
  lightId: number;
  kind?: "directional" | "spot" | "point";
  mipLevel?: number;
  // The bundle light this record shadows, and whether it is the sun.
  lightIndex?: number;
  sun?: boolean;
  // Wider clipmap levels go first, so the whole scene has a page before any
  // part of it has a fine one.
  priority?: number;
  // The light's matrix over the whole scene, how many times it was halved for
  // this level, and the page of the level's first corner.
  whole?: ArrayLike<number>;
  octave?: number;
  corner?: [number, number];
  viewProj: ArrayLike<number>;
  bias?: number;
  softness?: number;
  splitFar?: number;
}

interface VSMShadowLODInput {
  light: VSMVirtualLight;
  pageSize?: number;
  virtualPagesPerAxis?: number;
  pixelError?: number;
}

interface VSMDynamicCasterDescriptor {
  isDynamic?: boolean;
  skin?: unknown;
  computedMorph?: unknown;
  dynamic?: boolean;
  _crowdBatch?: boolean;
  _crowdSkin?: unknown;
}

interface VSMResidencyPolicy {
  recencyWeight?: number;
  screenWeight?: number;
  distanceWeight?: number;
  clipmapWeight?: number;
  directionalBonus?: number;
  recencyHalfLifeFrames?: number;
  minResidencyFrames?: number;
  churnWindowFrames?: number;
}

interface VSMPageRequestMeta {
  screenCoverage?: number;
  distance?: number;
  priority?: number;
  isDirectional?: boolean;
  clipmapLevel?: number;
}

interface VSMPageRequest extends VSMPageRequestMeta {
  lightId: number;
  mip?: number;
  vx: number;
  vy: number;
}

interface VSMPhysicalSlot {
  physIndex: number;
  physX: number;
  physY: number;
  allocated: boolean;
  key: number;
  lightId: number;
  mip: number;
  vx: number;
  vy: number;
  lastUsedFrame: number;
  dirty: boolean;
  staticDirty: boolean;
  dynamicDirty: boolean;
  staticCached: boolean;
  screenCoverage: number;
  distance: number;
  clipmapLevel: number;
  isDirectional: boolean;
  explicitPriority: number;
  hasPriorityMeta: boolean;
  evictionCount: number;
}

interface VSMCreateOptions {
  physicalPoolSize?: number;
  depthFormat?: "depth24plus" | "depth32float";
  virtualPagesPerAxis?: number;
  pageSize?: number;
  maxLights?: number;
  labelPrefix?: string;
  residencyPolicy?: VSMResidencyPolicy;
}

interface VSMBindings {
  vsmPageTableView: { buffer: any; offset: number; size: number } | null;
  vsmPageTableBuffer: any;
  vsmPhysicalPoolView: any;
  vsmPhysicalPoolTexture: any;
  vsmUniformBuffer: any;
  vsmComparisonSampler: any;
  wgslSnippet: string;
}

type VSMDrawCasters = (pass: any, slot: VSMPhysicalSlot, light: VSMVirtualLight,
  tile: { index: number; count: number; axis: number; deferFlush?: boolean; staticDirty: boolean; dynamicDirty: boolean; staticCached: boolean }) => boolean | void;

interface VSMController {
  prepare: () => boolean;
  allocator: () => any;
  markPages: (encoder: any, depthView: any, invViewProj: ArrayLike<number>, lights: VSMVirtualLight[], width: number, height: number, inlineTiming?: boolean) => boolean;
  allocateAndInvalidate: (requests: VSMPageRequest[], movedAABBs: VSMAABB[], lights: VSMVirtualLight[], frameNumber: number, deferPageTableUpload?: boolean) => {
    dirtyPages: VSMPhysicalSlot[];
    cacheHits: number;
    allocations: number;
    evictions: number;
    priorityEvictions: number;
    churnEvictions: number;
    reallocations: number;
    invalidatedCount: number;
  };
  renderDirtyPages: (
    encoder: any,
    dirtyPages: VSMPhysicalSlot[],
    lights: VSMVirtualLight[],
    drawTileCasters?: VSMDrawCasters
  ) => number;
  translateVirtualToPhysical: (lightId: number, virtualU: number, virtualV: number, mip?: number) => {
    valid: boolean;
    physX: number;
    physY: number;
    poolU: number;
    poolV: number;
    dirty: boolean;
    staticCached: boolean;
  };
  writeFrameUniforms: (invViewProj: ArrayLike<number>, lights: VSMVirtualLight[]) => void;
  feedbackRequests: () => { requests: VSMPageRequest[]; ready: boolean };
  getBindings: () => VSMBindings;
  forwardData: () => any;
  pageTableBuffer: () => any;
  physicalPoolView: () => any;
  uniformBuffer: () => any;
  stats: () => Record<string, unknown>;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const VSM_PAGE_SIZE = 128;
  const VSM_VIRTUAL_PAGES_PER_AXIS = 128; // 128 * 128 = 16384 virtual pages per light (16k x 16k virtual)
  const VSM_DEFAULT_POOL_SIZE = 4096; // 32 x 32 = 1024 physical 128x128 pages
  const VSM_MAX_LIGHTS = 16;

  const PAGE_VALID_BIT = 0x80000000;
  const PAGE_DIRTY_BIT = 0x40000000;
  const PAGE_STATIC_CACHED_BIT = 0x20000000;

  // VSMConfig.PageSize: a power of two from 32 to 1024, else the next one below.
  function vsmPageSize(value?: number): number {
    const size = Math.floor(Number(value) || 0);
    return size > 0 ? Math.max(32, Math.min(1024, 2 ** Math.floor(Math.log2(size)))) : VSM_PAGE_SIZE;
  }

  function normalizePoolSize(poolSize?: number, pageSize: number = VSM_PAGE_SIZE): number {
    let s = Math.floor(poolSize || VSM_DEFAULT_POOL_SIZE);
    if (s < pageSize * 4) s = pageSize * 4;
    if (s > 8192) s = 8192;
    return Math.floor(s / pageSize) * pageSize;
  }

  const VSM_MAX_VIRTUAL_PAGES = 1 << 20; // CPU budget: virtual pages across all lights

  // Fractional counts give the shader and the page table different strides.
  function vsmLightCount(value: number): number {
    return Math.min(VSM_MAX_LIGHTS, Math.max(0, Math.floor(value) || 0));
  }

  function clampVSMVirtualAxis(requested: number, maxLights: number, device?: any): number {
    const axis = Math.max(4, Math.floor(Number(requested) || VSM_VIRTUAL_PAGES_PER_AXIS));
    const lights = Math.max(1, maxLights | 0);
    const storageLimit = Number(device?.limits?.maxStorageBufferBindingSize) || Number(device?.limits?.maxBufferSize) || 128 * 1024 * 1024;
    const pagesPerLightBudget = Math.min(storageLimit / 4, VSM_MAX_VIRTUAL_PAGES) / lights;
    let low = 4;
    let high = Math.max(4, Math.min(axis, Math.floor(Math.sqrt(pagesPerLightBudget))));
    while (low < high) {
      const candidate = Math.ceil((low + high) / 2);
      const levels = Math.floor(Math.log2(candidate)) + 1;
      if (candidate * candidate * levels <= pagesPerLightBudget) low = candidate;
      else high = candidate - 1;
    }
    return low;
  }

  function vsmMipCount(axis: number): number {
    return Math.floor(Math.log2(Math.max(1, axis))) + 1;
  }

  function pageKey(lightId: number, mip: number, vx: number, vy: number): number {
    return ((lightId & 0x1f) << 25) | ((mip & 0x1f) << 20) | ((vy & 0x3ff) << 10) | (vx & 0x3ff);
  }

  function projectWorldPoint(m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number, number] {
    const cx = (m[0] || 0) * x + (m[4] || 0) * y + (m[8] || 0) * z + (m[12] || 0);
    const cy = (m[1] || 0) * x + (m[5] || 0) * y + (m[9] || 0) * z + (m[13] || 0);
    const cz = (m[2] || 0) * x + (m[6] || 0) * y + (m[10] || 0) * z + (m[14] || 0);
    const cw = (m[3] || 0) * x + (m[7] || 0) * y + (m[11] || 0) * z + (m[15] || 0);
    return [cx, cy, cz, cw];
  }

  function resolveVSMShadowLODThreshold(input: VSMShadowLODInput): number {
    const matrix = input.light.viewProj;
    const scaleX = Math.hypot(matrix[0] || 0, matrix[4] || 0, matrix[8] || 0);
    const scaleY = Math.hypot(matrix[1] || 0, matrix[5] || 0, matrix[9] || 0);
    const scale = Math.max(scaleX, scaleY);
    const axis = Math.max(1, input.virtualPagesPerAxis || VSM_VIRTUAL_PAGES_PER_AXIS);
    const pageSize = Math.max(1, input.pageSize || VSM_PAGE_SIZE);
    const pixelError = Number.isFinite(input.pixelError) ? Math.max(0, input.pixelError!) : 1;
    return scale > 1e-8 ? (2 * pixelError) / (scale * axis * pageSize) : pixelError;
  }

  const DEFAULT_VSM_RESIDENCY_POLICY: Required<VSMResidencyPolicy> = {
    recencyWeight: 2.0,
    screenWeight: 2.5,
    distanceWeight: 1.5,
    clipmapWeight: 1.2,
    directionalBonus: 0.75,
    recencyHalfLifeFrames: 8,
    minResidencyFrames: 0,
    churnWindowFrames: 4,
  };

  function resolveResidencyPolicy(policy?: VSMResidencyPolicy): Required<VSMResidencyPolicy> {
    const num = (v: unknown, fb: number, min = 0): number =>
      typeof v === "number" && Number.isFinite(v) ? Math.max(min, v) : fb;
    return {
      recencyWeight: num(policy?.recencyWeight, DEFAULT_VSM_RESIDENCY_POLICY.recencyWeight),
      screenWeight: num(policy?.screenWeight, DEFAULT_VSM_RESIDENCY_POLICY.screenWeight),
      distanceWeight: num(policy?.distanceWeight, DEFAULT_VSM_RESIDENCY_POLICY.distanceWeight),
      clipmapWeight: num(policy?.clipmapWeight, DEFAULT_VSM_RESIDENCY_POLICY.clipmapWeight),
      directionalBonus: num(policy?.directionalBonus, DEFAULT_VSM_RESIDENCY_POLICY.directionalBonus),
      recencyHalfLifeFrames: num(policy?.recencyHalfLifeFrames, DEFAULT_VSM_RESIDENCY_POLICY.recencyHalfLifeFrames, 0.25),
      minResidencyFrames: num(policy?.minResidencyFrames, DEFAULT_VSM_RESIDENCY_POLICY.minResidencyFrames),
      churnWindowFrames: num(policy?.churnWindowFrames, DEFAULT_VSM_RESIDENCY_POLICY.churnWindowFrames),
    };
  }

  function hasExplicitPriorityMeta(meta?: VSMPageRequestMeta): boolean {
    if (!meta) return false;
    return (
      typeof meta.screenCoverage === "number" ||
      typeof meta.distance === "number" ||
      typeof meta.priority === "number" ||
      typeof meta.isDirectional === "boolean" ||
      typeof meta.clipmapLevel === "number"
    );
  }

  function computeVSMPagePriority(
    input: {
      screenCoverage?: number;
      distance?: number;
      clipmapLevel?: number;
      isDirectional?: boolean;
      explicitPriority?: number;
      lastUsedFrame: number;
      currentFrame: number;
    },
    policy?: VSMResidencyPolicy
  ): number {
    const p = resolveResidencyPolicy(policy);
    const cov = typeof input.screenCoverage === "number" && Number.isFinite(input.screenCoverage)
      ? Math.max(0, Math.min(1, input.screenCoverage))
      : 0;
    const dist = typeof input.distance === "number" && Number.isFinite(input.distance)
      ? Math.max(0, input.distance)
      : 1;
    const clip = typeof input.clipmapLevel === "number" && Number.isFinite(input.clipmapLevel)
      ? Math.max(0, input.clipmapLevel)
      : 0;
    const age = Math.max(0, input.currentFrame - input.lastUsedFrame);
    const explicit = typeof input.explicitPriority === "number" && Number.isFinite(input.explicitPriority)
      ? Math.max(0, input.explicitPriority)
      : 0;
    const screenTerm = cov * p.screenWeight;
    const distTerm = (1 / (1 + dist)) * p.distanceWeight;
    const clipTerm = (1 / (1 + clip)) * p.clipmapWeight;
    const dirTerm = input.isDirectional ? p.directionalBonus : 0;
    const recencyTerm = (1 / (1 + age / p.recencyHalfLifeFrames)) * p.recencyWeight;
    return screenTerm + distTerm + clipTerm + dirTerm + recencyTerm + explicit;
  }

  function createVSMPageAllocator(
    poolSize = VSM_DEFAULT_POOL_SIZE,
    virtualPagesPerAxis = VSM_VIRTUAL_PAGES_PER_AXIS,
    policy?: VSMResidencyPolicy,
    pageSize: number = VSM_PAGE_SIZE
  ) {
    const normPool = normalizePoolSize(poolSize, pageSize);
    const poolPagesPerAxis = Math.max(1, Math.floor(normPool / pageSize));
    const totalPhysicalPages = poolPagesPerAxis * poolPagesPerAxis;
    const vPagesAxis = clampVSMVirtualAxis(virtualPagesPerAxis, 1, undefined);
    const residencyPolicy = resolveResidencyPolicy(policy);

    const slots: VSMPhysicalSlot[] = [];
    for (let i = 0; i < totalPhysicalPages; i++) {
      slots.push({
        physIndex: i,
        physX: i % poolPagesPerAxis,
        physY: Math.floor(i / poolPagesPerAxis),
        allocated: false,
        key: 0,
        lightId: -1,
        mip: 0,
        vx: 0,
        vy: 0,
        lastUsedFrame: -1,
        dirty: false,
        staticDirty: false,
        dynamicDirty: false,
        staticCached: false,
        screenCoverage: 0,
        distance: 1,
        clipmapLevel: 0,
        isDirectional: false,
        explicitPriority: 0,
        hasPriorityMeta: false,
        evictionCount: 0,
      });
    }

    const virtualMap = new Map<number, number>();
    // Reuse a table sized to the actual GPU allocation on every frame.
    let pageTableScratch = new Uint32Array(0);
    const freeSlots: number[] = [];
    const lruPrev = new Int32Array(totalPhysicalPages);
    const lruNext = new Int32Array(totalPhysicalPages);
    lruPrev.fill(-1);
    lruNext.fill(-1);
    let lruHead = -1;
    let lruTail = -1;
    for (let i = 0; i < totalPhysicalPages; i++) freeSlots.push(i);
    let totalHits = 0;
    let totalAllocations = 0;
    let totalEvictions = 0;
    let totalPriorityEvictions = 0;
    let totalChurnEvictions = 0;
    let totalReallocations = 0;
    let totalEvictedAgeFrames = 0;
    let totalEvictedPriority = 0;
    let lastFrameEvictions = 0;
    let lastFrameNumber = -1;
    let totalInvalidations = 0;
    let totalStaticInvalidations = 0;
    let totalDynamicInvalidations = 0;
    let totalCacheMisses = 0;
    let priorityMetaSlotCount = 0;
    const evictionsByClipmap: Record<number, number> = {};
    const recentlyEvictedAt = new Map<number, number>();
    const maxRecentEvictions = Math.max(64, totalPhysicalPages * 4);

    function setSlotDirty(slot: VSMPhysicalSlot, caster: "static" | "dynamic" | "both"): boolean {
      if (!slot.allocated) return false;
      let changed = false;
      if ((caster === "static" || caster === "both") && !slot.staticDirty) {
        slot.staticDirty = true;
        slot.staticCached = false;
        totalStaticInvalidations++;
        changed = true;
      }
      if ((caster === "dynamic" || caster === "both") && !slot.dynamicDirty) {
        slot.dynamicDirty = true;
        totalDynamicInvalidations++;
        changed = true;
      }
      if (changed) totalInvalidations++;
      slot.dirty = slot.staticDirty || slot.dynamicDirty;
      return changed;
    }

    function recordEvictionKey(key: number, frameNumber: number): void {
      if (recentlyEvictedAt.has(key)) recentlyEvictedAt.delete(key);
      recentlyEvictedAt.set(key, frameNumber);
      if (recentlyEvictedAt.size > maxRecentEvictions) {
        const oldest = recentlyEvictedAt.keys().next().value;
        if (oldest !== undefined) recentlyEvictedAt.delete(oldest);
      }
    }

    function applySlotMeta(slot: VSMPhysicalSlot, mip: number, meta?: VSMPageRequestMeta): void {
      const hadMeta = slot.hasPriorityMeta;
      const explicitMeta = hasExplicitPriorityMeta(meta);
      slot.screenCoverage = typeof meta?.screenCoverage === "number" && Number.isFinite(meta.screenCoverage)
        ? Math.max(0, Math.min(1, meta.screenCoverage))
        : 0;
      slot.distance = typeof meta?.distance === "number" && Number.isFinite(meta.distance)
        ? Math.max(0, meta.distance)
        : 1;
      slot.clipmapLevel = typeof meta?.clipmapLevel === "number" && Number.isFinite(meta.clipmapLevel)
        ? Math.max(0, meta.clipmapLevel | 0)
        : Math.max(0, mip | 0);
      slot.isDirectional = Boolean(meta?.isDirectional);
      slot.explicitPriority = typeof meta?.priority === "number" && Number.isFinite(meta.priority)
        ? Math.max(0, meta.priority)
        : 0;
      const nextHasMeta = explicitMeta || slot.clipmapLevel > 0 || slot.isDirectional;
      slot.hasPriorityMeta = nextHasMeta;
      if (!hadMeta && nextHasMeta) priorityMetaSlotCount++;
      else if (hadMeta && !nextHasMeta && priorityMetaSlotCount > 0) priorityMetaSlotCount--;
    }

    function removeFromLRU(index: number): void {
      const prev = lruPrev[index]!;
      const next = lruNext[index]!;
      if (prev >= 0) lruNext[prev] = next;
      else lruHead = next;
      if (next >= 0) lruPrev[next] = prev;
      else lruTail = prev;
      lruPrev[index] = -1;
      lruNext[index] = -1;
    }

    function appendToLRU(index: number): void {
      lruPrev[index] = lruTail;
      lruNext[index] = -1;
      if (lruTail >= 0) lruNext[lruTail] = index;
      else lruHead = index;
      lruTail = index;
    }

    function touchLRU(index: number): void {
      if (lruTail === index) return;
      if (lruPrev[index] >= 0 || lruNext[index] >= 0 || lruHead === index) removeFromLRU(index);
      appendToLRU(index);
    }

    function slotResidencyScore(slot: VSMPhysicalSlot, frameNumber: number): number {
      return computeVSMPagePriority({
        screenCoverage: slot.screenCoverage,
        distance: slot.distance,
        clipmapLevel: slot.clipmapLevel,
        isDirectional: slot.isDirectional,
        explicitPriority: slot.explicitPriority,
        lastUsedFrame: slot.lastUsedFrame,
        currentFrame: frameNumber,
      }, residencyPolicy);
    }

    function findVictimSlot(frameNumber: number): { slot: VSMPhysicalSlot; usedPriority: boolean; score: number } {
      const freeIndex = freeSlots.pop();
      if (freeIndex !== undefined) return { slot: slots[freeIndex]!, usedPriority: false, score: 0 };
      if (priorityMetaSlotCount <= 0 && residencyPolicy.minResidencyFrames <= 0) {
        const lruSlot = slots[lruHead]!;
        return { slot: lruSlot, usedPriority: false, score: slotResidencyScore(lruSlot, frameNumber) };
      }
      // Walk LRU order (oldest first) so priority ties deterministically evict the least-recently-used page.
      let bestUnprotected: VSMPhysicalSlot | null = null;
      let bestUnprotectedScore = Infinity;
      let bestAny: VSMPhysicalSlot | null = null;
      let bestAnyScore = Infinity;
      let idx = lruHead;
      while (idx >= 0) {
        const candidate = slots[idx]!;
        idx = lruNext[idx]!;
        // A page that this frame needs would only be missed again in the next.
        if (candidate.lastUsedFrame === frameNumber) continue;
        const score = slotResidencyScore(candidate, frameNumber);
        const age = Math.max(0, frameNumber - candidate.lastUsedFrame);
        if (score < bestAnyScore - 1e-9) {
          bestAnyScore = score;
          bestAny = candidate;
        }
        if (age >= residencyPolicy.minResidencyFrames && score < bestUnprotectedScore - 1e-9) {
          bestUnprotectedScore = score;
          bestUnprotected = candidate;
        }
      }
      if (bestUnprotected) return { slot: bestUnprotected, usedPriority: true, score: bestUnprotectedScore };
      const chosen = bestAny || slots[lruHead]!;
      return { slot: chosen, usedPriority: true, score: bestAny ? bestAnyScore : slotResidencyScore(chosen, frameNumber) };
    }

    function requestPage(
      lightId: number,
      mip: number,
      vx: number,
      vy: number,
      frameNumber: number,
      meta?: VSMPageRequestMeta
    ): { slot: VSMPhysicalSlot; hit: boolean; evicted: boolean; churnEvicted: boolean; reallocated: boolean; evictedKey?: number; evictedPriority?: number } {
      if (frameNumber !== lastFrameNumber) {
        lastFrameNumber = frameNumber;
        lastFrameEvictions = 0;
      }
      const cx = Math.max(0, Math.min(vPagesAxis - 1, vx | 0));
      const cy = Math.max(0, Math.min(vPagesAxis - 1, vy | 0));
      const key = pageKey(lightId, mip, cx, cy);
      const existingIdx = virtualMap.get(key);
      if (existingIdx !== undefined) {
        const slot = slots[existingIdx]!;
        slot.lastUsedFrame = frameNumber;
        if (meta) applySlotMeta(slot, mip, meta);
        touchLRU(slot.physIndex);
        const hit = !slot.dirty && slot.staticCached;
        if (!hit) totalCacheMisses++;
        if (hit) totalHits++;
        return { slot, hit, evicted: false, churnEvicted: false, reallocated: false };
      }

      const victimPick = findVictimSlot(frameNumber);
      const victim = victimPick.slot;
      const evicted = victim.allocated;
      let churnEvicted = false;
      let evictedKey: number | undefined;
      let evictedPriority: number | undefined;
      if (evicted) {
        const evictedAge = Math.max(0, frameNumber - victim.lastUsedFrame);
        evictedKey = victim.key;
        evictedPriority = victimPick.score;
        totalEvictions++;
        lastFrameEvictions++;
        totalEvictedAgeFrames += evictedAge;
        totalEvictedPriority += evictedPriority;
        victim.evictionCount++;
        evictionsByClipmap[victim.clipmapLevel] = (evictionsByClipmap[victim.clipmapLevel] || 0) + 1;
        if (victimPick.usedPriority) totalPriorityEvictions++;
        if (evictedAge <= residencyPolicy.churnWindowFrames) {
          totalChurnEvictions++;
          churnEvicted = true;
        }
        recordEvictionKey(victim.key, frameNumber);
        if (victim.hasPriorityMeta && priorityMetaSlotCount > 0) priorityMetaSlotCount--;
        victim.hasPriorityMeta = false;
        removeFromLRU(victim.physIndex);
        virtualMap.delete(victim.key);
      }

      let reallocated = false;
      const prevEvictedFrame = recentlyEvictedAt.get(key);
      if (prevEvictedFrame !== undefined && Math.max(0, frameNumber - prevEvictedFrame) <= residencyPolicy.churnWindowFrames) {
        totalReallocations++;
        reallocated = true;
      }

      victim.allocated = true;
      victim.key = key;
      victim.lightId = lightId;
      victim.mip = mip;
      victim.vx = cx;
      victim.vy = cy;
      victim.lastUsedFrame = frameNumber;
      victim.dirty = true;
      victim.staticDirty = true;
      victim.dynamicDirty = true;
      victim.staticCached = false;
      victim.hasPriorityMeta = false;
      applySlotMeta(victim, mip, meta);
      virtualMap.set(key, victim.physIndex);
      appendToLRU(victim.physIndex);
      totalAllocations++;
      totalCacheMisses++;
      return { slot: victim, hit: false, evicted, churnEvicted, reallocated, evictedKey, evictedPriority };
    }

    // Marks a page that is there as used, before any page is given up.
    function keepPage(lightId: number, mip: number, vx: number, vy: number, frameNumber: number): void {
      const index = virtualMap.get(pageKey(lightId, mip, vx, vy));
      if (index !== undefined) slots[index]!.lastUsedFrame = frameNumber;
    }

    function invalidateAABB(
      aabb: VSMAABB,
      lights: VSMVirtualLight[],
      caster: "static" | "dynamic" = "dynamic"
    ): number {
      let invalidated = 0;
      const xs = [aabb.min[0], aabb.max[0]];
      const ys = [aabb.min[1], aabb.max[1]];
      const zs = [aabb.min[2], aabb.max[2]];

      for (let li = 0; li < lights.length; li++) {
        const light = lights[li]!;
        const mip = light.mipLevel || 0;
        let minU = 1.0;
        let maxU = 0.0;
        let minV = 1.0;
        let maxV = 0.0;
        let anyFront = false;
        let anyBehind = false;

        for (let ix = 0; ix < 2; ix++) {
          for (let iy = 0; iy < 2; iy++) {
            for (let iz = 0; iz < 2; iz++) {
              const clip = projectWorldPoint(light.viewProj, xs[ix]!, ys[iy]!, zs[iz]!);
              if (clip[3] <= 1e-5) {
                anyBehind = true;
                continue;
              }
              anyFront = true;
              const ndcX = clip[0] / clip[3];
              const ndcY = clip[1] / clip[3];
              const u = ndcX * 0.5 + 0.5;
              const v = 0.5 - ndcY * 0.5;
              if (u < minU) minU = u;
              if (u > maxU) maxU = u;
              if (v < minV) minV = v;
              if (v > maxV) maxV = v;
            }
          }
        }
        if (anyBehind && anyFront) {
          // A box crossing the near plane may cover the full light frustum.
          minU = minV = 0;
          maxU = maxV = 1;
        }
        if (!anyFront || maxU < 0 || minU > 1 || maxV < 0 || minV > 1) continue;
        const vx0 = Math.max(0, Math.min(vPagesAxis - 1, Math.floor(minU * vPagesAxis)));
        const vx1 = Math.max(0, Math.min(vPagesAxis - 1, Math.floor(maxU * vPagesAxis)));
        const vy0 = Math.max(0, Math.min(vPagesAxis - 1, Math.floor(minV * vPagesAxis)));
        const vy1 = Math.max(0, Math.min(vPagesAxis - 1, Math.floor(maxV * vPagesAxis)));

        for (let vy = vy0; vy <= vy1; vy++) {
          for (let vx = vx0; vx <= vx1; vx++) {
            const idx = virtualMap.get(pageKey(light.lightId, mip, vx, vy));
            if (idx !== undefined) {
              const s = slots[idx]!;
              if (setSlotDirty(s, caster)) invalidated++;
            }
          }
        }
      }
      return invalidated;
    }

    function invalidatePage(slot: VSMPhysicalSlot): void { setSlotDirty(slot, "both"); }

    // Whether pages have moved since the table was packed.
    let scrolled = false;

    function invalidateLight(lightId: number): number {
      let count = 0;
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (s.allocated && s.lightId === lightId && setSlotDirty(s, "both")) count++;
      }
      return count;
    }

    // Moves the pages of a light by whole pages. The ones that leave its map are
    // free again, and the others keep what was drawn.
    function scrollLight(lightId: number, dx: number, dy: number): void {
      if (dx === 0 && dy === 0) return;
      scrolled = true;
      const mine = slots.filter((slot) => slot.allocated && slot.lightId === lightId);
      for (const slot of mine) virtualMap.delete(slot.key);
      for (const slot of mine) {
        slot.vx -= dx;
        slot.vy -= dy;
        if (slot.vx >= 0 && slot.vy >= 0 && slot.vx < vPagesAxis && slot.vy < vPagesAxis) {
          slot.key = pageKey(lightId, slot.mip, slot.vx, slot.vy);
          virtualMap.set(slot.key, slot.physIndex);
          continue;
        }
        if (slot.hasPriorityMeta && priorityMetaSlotCount > 0) priorityMetaSlotCount--;
        slot.allocated = slot.dirty = slot.staticDirty = slot.dynamicDirty = slot.staticCached = slot.hasPriorityMeta = false;
        removeFromLRU(slot.physIndex);
        freeSlots.push(slot.physIndex);
      }
    }

    function markClean(physIndices: number[], isStatic = true): void {
      for (let i = 0; i < physIndices.length; i++) {
        const s = slots[physIndices[i]!];
        if (!s || !s.allocated) continue;
        s.dirty = false;
        s.staticDirty = false;
        s.dynamicDirty = false;
        s.staticCached = isStatic;
      }
    }

    // The pages to draw. With a frame, only the ones that it asked for.
    function getDirtySlots(frameNumber?: number): VSMPhysicalSlot[] {
      return slots.filter((slot) => slot.allocated && slot.dirty && (frameNumber === undefined || slot.lastUsedFrame === frameNumber));
    }

    function packPageTable(maxLights = VSM_MAX_LIGHTS): Uint32Array {
      maxLights = vsmLightCount(maxLights);
      const perLight = vPagesAxis * vPagesAxis;
      const mipCount = vsmMipCount(vPagesAxis);
      const entries = maxLights * perLight * mipCount;
      if (pageTableScratch.length !== entries) pageTableScratch = new Uint32Array(entries);
      else pageTableScratch.fill(0);
      scrolled = false;
      const out = pageTableScratch;
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (!s.allocated || s.lightId < 0 || s.lightId >= maxLights || s.mip < 0 || s.mip >= mipCount) continue;
        let entry = PAGE_VALID_BIT | ((s.physY & 0xfff) << 12) | (s.physX & 0xfff);
        if (s.dirty) entry |= PAGE_DIRTY_BIT;
        if (s.staticCached) entry |= PAGE_STATIC_CACHED_BIT;
        out[(s.lightId * mipCount + s.mip) * perLight + s.vy * vPagesAxis + s.vx] = entry >>> 0;
      }
      return out;
    }

    function translate(lightId: number, virtualU: number, virtualV: number, mip = 0) {
      const u = Math.max(0, Math.min(0.999999, virtualU));
      const v = Math.max(0, Math.min(0.999999, virtualV));
      const fx = u * vPagesAxis;
      const fy = v * vPagesAxis;
      const vx = Math.floor(fx);
      const vy = Math.floor(fy);
      const localU = fx - vx;
      const localV = fy - vy;
      const idx = virtualMap.get(pageKey(lightId, mip, vx, vy));
      if (idx === undefined) {
        return { valid: false, physX: 0, physY: 0, poolU: 0, poolV: 0, dirty: false, staticCached: false };
      }
      const s = slots[idx]!;
      return {
        valid: true,
        physX: s.physX,
        physY: s.physY,
        poolU: (s.physX + localU) / poolPagesPerAxis,
        poolV: (s.physY + localV) / poolPagesPerAxis,
        dirty: s.dirty,
        staticCached: s.staticCached && !s.dirty,
      };
    }

    function stats() {
      let allocated = 0;
      let dirty = 0;
      let cached = 0;
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (!s.allocated) continue;
        allocated++;
        if (s.dirty) dirty++;
        if (s.staticCached) cached++;
      }
      const lookups = totalHits + totalCacheMisses;
      return {
        poolSize: normPool,
        poolPagesPerAxis,
        totalPhysicalPages,
        virtualPagesPerAxis: vPagesAxis,
        allocatedPages: allocated,
        dirtyPages: dirty,
        cachedStaticPages: cached,
        totalHits,
        cacheHits: totalHits,
        totalAllocations,
        totalEvictions,
        cacheEvictions: totalEvictions,
        priorityEvictions: totalPriorityEvictions,
        churnEvictions: totalChurnEvictions,
        reallocations: totalReallocations,
        churnRate: totalAllocations > 0 ? totalEvictions / totalAllocations : 0,
        reallocationRate: totalEvictions > 0 ? totalReallocations / totalEvictions : 0,
        avgEvictedAgeFrames: totalEvictions > 0 ? totalEvictedAgeFrames / totalEvictions : 0,
        avgEvictedPriority: totalEvictions > 0 ? totalEvictedPriority / totalEvictions : 0,
        lastFrameEvictions,
        evictionsByClipmap: { ...evictionsByClipmap },
        totalInvalidations,
        staticInvalidations: totalStaticInvalidations,
        dynamicInvalidations: totalDynamicInvalidations,
        cacheMisses: totalCacheMisses,
        cacheHitRate: lookups > 0 ? totalHits / lookups : 0,
      };
    }

    return {
      requestPage,
      keepPage,
      invalidateAABB,
      invalidatePage,
      invalidateLight,
      scrollLight,
      hasScrolled: () => scrolled,
      markClean,
      getDirtySlots,
      packPageTable,
      translate,
      stats,
      clear: () => {
        virtualMap.clear();
        recentlyEvictedAt.clear();
        freeSlots.length = 0;
        lruHead = -1;
        lruTail = -1;
        lruPrev.fill(-1);
        lruNext.fill(-1);
        priorityMetaSlotCount = 0;
        for (let i = 0; i < slots.length; i++) {
          const s = slots[i]!;
          freeSlots.push(i);
          s.allocated = false;
          s.key = 0;
          s.dirty = false;
          s.staticDirty = false;
          s.dynamicDirty = false;
          s.staticCached = false;
          s.lastUsedFrame = -1;
          s.screenCoverage = 0;
          s.distance = 1;
          s.clipmapLevel = 0;
          s.isDirectional = false;
          s.explicitPriority = 0;
          s.hasPriorityMeta = false;
          s.evictionCount = 0;
        }
      },
    };
  }

  const WGSL_VSM_TRANSLATE_WGSL = [
    "struct VSMLight {",
    "    viewProj: mat4x4f,",
    "    params: vec4f,", // x: bias, y: softness, z: splitFar, w: lightId
    "};",
    "struct VSMUniforms {",
    "    invViewProj: mat4x4f,",
    "    dims: vec4u,", // x: lightCount, y: virtualPagesPerAxis, z: poolPagesPerAxis, w: pageSize
    "    pageTableDims: vec4u,", // x: mip count
    "    lights: array<VSMLight, 16>,",
    "};",
    "",
    "const VSM_VALID_BIT : u32 = 0x80000000u;",
    "const VSM_DIRTY_BIT : u32 = 0x40000000u;",
    "const VSM_STATIC_BIT : u32 = 0x20000000u;",
    "",
    "struct VSMTranslation {",
    "    valid: bool,",
    "    poolUV: vec2f,",
    "    receiverDepth: f32,",
    "    pageEntry: u32,",
    "    mip: u32,",
    "};",
    "",
    "fn vsmComputePageIndexAtMip(vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f, mip: u32) -> u32 {",
    "    if (lightIdx >= vsm.dims.x) { return 0xffffffffu; }",
    "    let mipCount = max(vsm.pageTableDims.x, 1u);",
    "    if (mip >= mipCount) { return 0xffffffffu; }",
    "    let lightId = u32(vsm.lights[lightIdx].params.w);",
    "    if (lightId >= vsm.pageTableDims.y) { return 0xffffffffu; }",
    "    let light = vsm.lights[lightIdx];",
    "    let clip = light.viewProj * vec4f(worldPos, 1.0);",
    "    if (clip.w <= 1e-5) { return 0xffffffffu; }",
    "    let ndc = clip.xyz / clip.w;",
    "    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);",
    "    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0 || ndc.z < 0.0 || ndc.z > 1.0) { return 0xffffffffu; }",
    "    let vPages = max(vsm.dims.y, 1u);",
    "    let mipPages = max(vPages >> mip, 1u);",
    "    let fPage = uv * f32(mipPages);",
    "    let vCoord = min(vec2u(u32(fPage.x), u32(fPage.y)), vec2u(mipPages - 1u));",
    "    let perMip = vPages * vPages;",
    "    return lightId * mipCount * perMip + mip * perMip + vCoord.y * vPages + vCoord.x;",
    "}",
    "",
    "fn vsmComputePageIndex(vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f) -> u32 {",
    "    return vsmComputePageIndexAtMip(vsm, lightIdx, worldPos, 0u);",
    "}",
    "",
    "fn vsmTranslateAddressAtMip(entry: u32, vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f, mip: u32) -> VSMTranslation {",
    "    var out: VSMTranslation;",
    "    out.valid = false;",
    "    out.poolUV = vec2f(0.0);",
    "    out.receiverDepth = 1.0;",
    "    out.pageEntry = entry;",
    "    out.mip = mip;",
    "    if (lightIdx >= vsm.dims.x || (entry & (VSM_VALID_BIT | VSM_DIRTY_BIT)) != VSM_VALID_BIT) { return out; }",
    "    let light = vsm.lights[lightIdx];",
    "    let clip = light.viewProj * vec4f(worldPos, 1.0);",
    "    if (clip.w <= 1e-5) { return out; }",
    "    let ndc = clip.xyz / clip.w;",
    "    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);",
    "    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0 || ndc.z < 0.0 || ndc.z > 1.0) { return out; }",
    "    let vPages = vsm.dims.y;",
    "    let mipPages = max(vPages >> mip, 1u);",
    "    let fPage = uv * f32(mipPages);",
    "    let localUV = fract(fPage);",
    "    let physX = entry & 0xfffu;",
    "    let physY = (entry >> 12u) & 0xfffu;",
    "    let poolPages = f32(max(vsm.dims.z, 1u));",
    "    out.poolUV = (vec2f(f32(physX), f32(physY)) + localUV) / poolPages;",
    "    out.receiverDepth = clamp(ndc.z - light.params.x, 0.0, 1.0);",
    "    out.valid = true;",
    "    return out;",
    "}",
    "",
    "fn vsmTranslateAddress(entry: u32, vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f) -> VSMTranslation {",
    "    return vsmTranslateAddressAtMip(entry, vsm, lightIdx, worldPos, 0u);",
    "}",
    "",
    "fn vsmSampleShadowAddress(tr: VSMTranslation, poolTex: texture_depth_2d, samp: sampler_comparison, vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f) -> f32 {",
    "    if (!tr.valid) { return 1.0; }",
    "    let poolPages = f32(max(vsm.dims.z, 1u));",
    "    let poolTexel = 1.0 / max(poolPages * f32(max(vsm.dims.w, 1u)), 1.0);",
    "    let physOrigin = vec2f(f32(tr.pageEntry & 0xfffu), f32((tr.pageEntry >> 12u) & 0xfffu));",
    "    let pageMin = physOrigin / poolPages + vec2f(0.5 * poolTexel);",
    "    let pageMax = (physOrigin + vec2f(1.0)) / poolPages - vec2f(0.5 * poolTexel);",
    "    let r = max(1.0, 1.0 + vsm.lights[lightIdx].params.y * 2.5);",
    "    let rotation = fract(52.9829189 * fract(dot(worldPos.xz * 37.3 + vec2f(worldPos.y * 19.7), vec2f(0.06711056, 0.00583715)))) * 6.2831853;",
    "    var lit = 0.0;",
    "    for (var fi = 0u; fi < 8u; fi = fi + 1u) {",
    "        let angle = f32(fi) * 2.39996323 + rotation;",
    "        let radius = sqrt((f32(fi) + 0.5) / 8.0);",
    "        let offs = vec2f(cos(angle), sin(angle)) * radius;",
    "        let suv = clamp(tr.poolUV + offs * poolTexel * r, pageMin, pageMax);",
    "        lit = lit + textureSampleCompareLevel(poolTex, samp, suv, tr.receiverDepth);",
    "    }",
    "    return lit * 0.125;",
    "}",
    "",
    "fn vsmSampleShadow(pageEntry: u32, poolTex: texture_depth_2d, samp: sampler_comparison, vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f) -> f32 {",
    "    let tr = vsmTranslateAddress(pageEntry, vsm, lightIdx, worldPos);",
    "    return vsmSampleShadowAddress(tr, poolTex, samp, vsm, lightIdx, worldPos);",
    "}",
  ].join("\n");

  // Optional parent-mip fallback snippet; callers bind var<storage, read> vsmPageTable: array<u32>;
  // so WGSL stays valid without unrestricted_pointer_parameters.
  const WGSL_VSM_FALLBACK_WGSL = [
    "fn vsmResolvePageAddress(vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f, firstMip: u32) -> VSMTranslation {",
    "    var missing: VSMTranslation;",
    "    missing.valid = false;",
    "    missing.poolUV = vec2f(0.0);",
    "    missing.receiverDepth = 1.0;",
    "    missing.pageEntry = 0u;",
    "    missing.mip = firstMip;",
    "    for (var mip = firstMip; mip < vsm.pageTableDims.x; mip = mip + 1u) {",
    "        let pageIdx = vsmComputePageIndexAtMip(vsm, lightIdx, worldPos, mip);",
    "        if (pageIdx == 0xffffffffu) { break; }",
    "        let entry = vsmPageTable[pageIdx];",
    "        let address = vsmTranslateAddressAtMip(entry, vsm, lightIdx, worldPos, mip);",
    "        if (address.valid) { return address; }",
    "    }",
    "    return missing;",
    "}",
    "",
    "fn vsmSampleShadowWithFallback(poolTex: texture_depth_2d, samp: sampler_comparison, vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f) -> f32 {",
    "    let tr = vsmResolvePageAddress(vsm, lightIdx, worldPos, 0u);",
    "    if (!tr.valid) { return 1.0; }",
    "    let fineLit = vsmSampleShadowAddress(tr, poolTex, samp, vsm, lightIdx, worldPos);",
    "    if (tr.mip != 0u || vsm.pageTableDims.x <= 1u) { return fineLit; }",
    "    let parent = vsmResolvePageAddress(vsm, lightIdx, worldPos, 1u);",
    "    if (!parent.valid) { return fineLit; }",
    "    let uvClip = vsm.lights[lightIdx].viewProj * vec4f(worldPos, 1.0);",
    "    let uvNdc = uvClip.xyz / max(uvClip.w, 1e-5);",
    "    let uv = vec2f(uvNdc.x * 0.5 + 0.5, 0.5 - uvNdc.y * 0.5);",
    "    let pagePos = uv * f32(max(vsm.dims.y, 1u));",
    "    let pageLocal = fract(pagePos);",
    "    let edge = min(min(pageLocal.x, 1.0 - pageLocal.x), min(pageLocal.y, 1.0 - pageLocal.y));",
    "    let overlap = 1.0 - smoothstep(0.0, 0.125, edge);",
    "    let parentLit = vsmSampleShadowAddress(parent, poolTex, samp, vsm, lightIdx, worldPos);",
    "    return mix(fineLit, parentLit, overlap);",
    "}",
  ].join("\n");

  const WGSL_VSM_MARK_PAGES_CS = [
    WGSL_VSM_TRANSLATE_WGSL,
    "@group(0) @binding(0) var<uniform> vsm: VSMUniforms;",
    "@group(0) @binding(1) var depthTex: texture_depth_2d;",
    "@group(0) @binding(2) var<storage, read_write> requestMask: array<atomic<u32>>;",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn markPages(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = textureDimensions(depthTex);",
    "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
    "    let depth = textureLoad(depthTex, vec2i(gid.xy), 0);",
    "    if (depth >= 0.99999) { return; }",
    "    let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(f32(dim.x), f32(dim.y));",
    "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
    "    let wp4 = vsm.invViewProj * ndc;",
    "    let worldPos = wp4.xyz / max(abs(wp4.w), 1e-5);",
    "    let vPages = vsm.dims.y;",
    "    let perLight = vPages * vPages;",
    "    for (var l = 0u; l < vsm.dims.x; l = l + 1u) {",
    "        let clip = vsm.lights[l].viewProj * vec4f(worldPos, 1.0);",
    "        if (clip.w <= 1e-5) { continue; }",
    "        let lndc = clip.xyz / clip.w;",
    "        let luv = vec2f(lndc.x * 0.5 + 0.5, 0.5 - lndc.y * 0.5);",
    "        if (luv.x < 0.0 || luv.x >= 1.0 || luv.y < 0.0 || luv.y >= 1.0 || lndc.z < 0.0 || lndc.z > 1.0) { continue; }",
        "        let vx = min(u32(luv.x * f32(vPages)), vPages - 1u);",
    "        let vy = min(u32(luv.y * f32(vPages)), vPages - 1u);",
    "        for (var oy = -1; oy <= 1; oy = oy + 1) {",
    "            for (var ox = -1; ox <= 1; ox = ox + 1) {",
    "                let nx = i32(vx) + ox;",
    "                let ny = i32(vy) + oy;",
    "                if (nx < 0 || ny < 0 || nx >= i32(vPages) || ny >= i32(vPages)) { continue; }",
    "                let bitIdx = l * perLight + u32(ny) * vPages + u32(nx);",
    "                let wordIdx = bitIdx >> 5u;",
    "                let bitMask = 1u << (bitIdx & 31u);",
    "                atomicOr(&requestMask[wordIdx], bitMask);",
    "            }",
    "        }",
    "    }",
    "}",
  ].join("\n");

  const WGSL_VSM_MARK_PAGES_WORKGROUP_CS = WGSL_VSM_MARK_PAGES_CS;

  const WGSL_VSM_MARK_PAGES_SUBGROUP_CS = [
    "enable subgroups;",
    WGSL_VSM_TRANSLATE_WGSL,
    "@group(0) @binding(0) var<uniform> vsm: VSMUniforms;",
    "@group(0) @binding(1) var depthTex: texture_depth_2d;",
    "@group(0) @binding(2) var<storage, read_write> requestMask: array<atomic<u32>>;",
    "",
    "fn markSubgroupRequest(bitIdx: u32, valid: bool, lane: u32, laneCount: u32) {",
    "    let wordIdx = select(0xffffffffu, bitIdx >> 5u, valid);",
    "    let bitMask = select(0u, 1u << (bitIdx & 31u), valid);",
    "    for (var leader = 0u; leader < laneCount; leader = leader + 1u) {",
    "        let leaderWord = subgroupBroadcast(wordIdx, leader);",
    "        let member = valid && wordIdx == leaderWord;",
    "        let combinedMask = subgroupOr(select(0u, bitMask, member));",
    "        if (lane == leader && member) { atomicOr(&requestMask[leaderWord], combinedMask); }",
    "    }",
    "}",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn markPages(@builtin(global_invocation_id) gid: vec3u, @builtin(subgroup_invocation_id) lane: u32, @builtin(subgroup_size) laneCount: u32) {",
    "    let dim = textureDimensions(depthTex);",
    "    var depthValid = false;",
    "    var worldPos = vec3f(0.0);",
    "    if (gid.x < dim.x && gid.y < dim.y) {",
    "        let depth = textureLoad(depthTex, vec2i(gid.xy), 0);",
    "        depthValid = depth < 0.99999;",
    "        let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(f32(dim.x), f32(dim.y));",
    "        let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
    "        let wp4 = vsm.invViewProj * ndc;",
    "        worldPos = wp4.xyz / max(abs(wp4.w), 1e-5);",
    "    }",
    "    let vPages = vsm.dims.y;",
    "    let perLight = vPages * vPages;",
    "    for (var l = 0u; l < vsm.dims.x; l = l + 1u) {",
    "        let clip = vsm.lights[l].viewProj * vec4f(worldPos, 1.0);",
    "        let lndc = clip.xyz / max(abs(clip.w), 1e-5);",
    "        let luv = vec2f(lndc.x * 0.5 + 0.5, 0.5 - lndc.y * 0.5);",
    "        let inFrustum = depthValid && clip.w > 1e-5 && luv.x >= 0.0 && luv.x < 1.0 && luv.y >= 0.0 && luv.y < 1.0 && lndc.z >= 0.0 && lndc.z <= 1.0;",
    "        let vx = min(u32(clamp(luv.x, 0.0, 0.999999) * f32(vPages)), vPages - 1u);",
    "        let vy = min(u32(clamp(luv.y, 0.0, 0.999999) * f32(vPages)), vPages - 1u);",
    "        for (var oy = -1; oy <= 1; oy = oy + 1) {",
    "            for (var ox = -1; ox <= 1; ox = ox + 1) {",
    "                let nx = i32(vx) + ox;",
    "                let ny = i32(vy) + oy;",
    "                let inPages = nx >= 0 && ny >= 0 && nx < i32(vPages) && ny < i32(vPages);",
    "                let bitIdx = l * perLight + u32(max(ny, 0)) * vPages + u32(max(nx, 0));",
    "                markSubgroupRequest(bitIdx, inFrustum && inPages, lane, laneCount);",
    "            }",
    "        }",
    "    }",
    "}",
  ].join("\n");

  const WGSL_VSM_RASTER_WGSL = [
    "struct VSMTileUniform {",
    "    lightViewProj: mat4x4f,",
    "    tileRect: vec4f,", // x: minU, y: minV, z: scaleU, w: scaleV
    "};",
    "@group(0) @binding(0) var<uniform> tile: VSMTileUniform;",
    "@vertex fn vertexMain(@location(0) position: vec3f) -> @builtin(position) vec4f {",
    "    let clip = tile.lightViewProj * vec4f(position, 1.0);",
    "    let cx = (clip.x + clip.w * (1.0 - 2.0 * tile.tileRect.x - tile.tileRect.z)) / max(tile.tileRect.z, 1e-5);",
    "    let cy = (clip.y + clip.w * (2.0 * tile.tileRect.y + tile.tileRect.w - 1.0)) / max(tile.tileRect.w, 1e-5);",
    "    return vec4f(cx, cy, clip.z, clip.w);",
    "}",
  ].join("\n");

  const activeVSMByOwner = new WeakMap<object, { controller: VSMController; key?: string; staticHash: string | number; lights: Map<number, VSMKnownLight>; newPages: any; frameSeq: number }>();
  const allVSMControllers = new Set<VSMController>();

  function resolveVSMOwnerKey(ownerOrCtx: any, deviceHint?: any): object | null {
    if (ownerOrCtx && typeof ownerOrCtx === "object") {
      if (ownerOrCtx.owner && typeof ownerOrCtx.owner === "object") return ownerOrCtx.owner;
      if (ownerOrCtx.resources && typeof ownerOrCtx.resources === "object") {
        return ownerOrCtx.resources.owner || ownerOrCtx.resources.device || ownerOrCtx.resources;
      }
      if (!deviceHint) return ownerOrCtx;
    }
    return (deviceHint && typeof deviceHint === "object") ? deviceHint : null;
  }

  function createVSMController(resources: any, opts?: VSMCreateOptions): VSMController {
    const resolveDevice = (): any =>
      typeof resources === "function" ? resources().device : (resources && resources.device) || resources;
    const resolveOwner = (): any => {
      const r = typeof resources === "function" ? resources() : resources;
      return resolveVSMOwnerKey(r, resolveDevice()) || resolveDevice();
    };
    const labelPrefix = (opts && opts.labelPrefix) || "gosx-vsm-";
    const pageSize = vsmPageSize(opts?.pageSize);
    const poolSize = normalizePoolSize(opts?.physicalPoolSize, pageSize);
    const depthFormat = opts?.depthFormat || "depth32float";
    const maxLights = Math.max(1, vsmLightCount(opts?.maxLights || VSM_MAX_LIGHTS));
    const virtualPagesPerAxis = clampVSMVirtualAxis((opts && opts.virtualPagesPerAxis) || VSM_VIRTUAL_PAGES_PER_AXIS, maxLights, resolveDevice());
    const alloc = createVSMPageAllocator(poolSize, virtualPagesPerAxis, opts?.residencyPolicy, pageSize);

    let disposed = false;
    let poolTex: any = null;
    let poolView: any = null;
    let compSampler: any = null;
    let pageTableBuf: any = null;
    let requestMaskBuf: any = null;
    let requestMaskBytes = 64;
    let requestReadbackRing: Array<{ buffer: any; busy: boolean }> = [];
    let requestReadbackCursor = 0;
    let completedFeedbackRequests: VSMPageRequest[] = [];
    let hasCompletedFeedback = false;
    let uniformBuf: any = null;
    let tileUniformBuf: any = null;
    let tileUniformPoolCapacity = 0;
    let markLayout: any = null;
    let markPipeline: any = null;
    let markShaderMode: "subgroup" | "workgroup" = "workgroup";
    let markSubgroupDispatches = 0;
    let markWorkgroupDispatches = 0;
    let rasterLayout: any = null;
    let rasterPipeline: any = null;
    let clearPipeline: any = null;
    let dirtyTilesRendered = 0;
    let markPassesRun = 0;
    let cachedFramesSkipped = 0;
    const uniformBufData = new ArrayBuffer(1408);
    const uniformBufF32 = new Float32Array(uniformBufData);
    const uniformBufU32 = new Uint32Array(uniformBufData);
    const tileDataScratch = new Float32Array(20);
    let tileUniformStaging = new Float32Array(16 * 64);
    const lightByIdScratch = new Map<number, VSMVirtualLight>();
    let tileBindGroups: any[] = [];
    let cachedMarkBG: any = null;
    let cachedMarkDepthView: any = null;

    function ensureTileUniformPool(device: any, tileCount: number): void {
      const neededSlots = Math.max(1, tileCount);
      if (tileUniformBuf && tileUniformPoolCapacity >= neededSlots) return;
      if (tileUniformBuf && typeof tileUniformBuf.destroy === "function") tileUniformBuf.destroy();
      tileUniformPoolCapacity = Math.max(16, neededSlots);
      tileUniformStaging = new Float32Array(tileUniformPoolCapacity * 64);
      tileUniformBuf = device.createBuffer({
        label: labelPrefix + "tile-uniform",
        size: tileUniformPoolCapacity * 256,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      tileBindGroups = [];
    }

    function prepare(): boolean {
      if (disposed) return false;
      const device = resolveDevice();
      if (!device) return false;

      if (!poolTex) {
        poolTex = device.createTexture({
          label: labelPrefix + "physical-pool",
          size: { width: poolSize, height: poolSize, depthOrArrayLayers: 1 },
          format: depthFormat,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        poolView = poolTex.createView();
      }
      if (!compSampler && typeof device.createSampler === "function") {
        compSampler = device.createSampler({
          label: labelPrefix + "comp-sampler",
          compare: "less-equal",
          magFilter: "linear",
          minFilter: "linear",
        });
      }
      const tableBytes = maxLights * vsmMipCount(virtualPagesPerAxis) * virtualPagesPerAxis * virtualPagesPerAxis * 4;
      if (!pageTableBuf) {
        pageTableBuf = device.createBuffer({
          label: labelPrefix + "page-table",
          size: tableBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        });
      }
      if (!requestMaskBuf) {
        requestMaskBytes = Math.max(64, 4 * Math.ceil(maxLights * virtualPagesPerAxis * virtualPagesPerAxis / 32));
        requestMaskBuf = device.createBuffer({
          label: labelPrefix + "request-mask",
          size: requestMaskBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        });
      }
      if (requestReadbackRing.length === 0) {
        for (let i = 0; i < 2; i++) {
          requestReadbackRing.push({
            buffer: device.createBuffer({
              label: labelPrefix + "request-readback-" + i,
              size: requestMaskBytes,
              usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
            }),
            busy: false,
          });
        }
      }
      if (!uniformBuf) {
        // invViewProj(64) + dims(16) + page-table dims(16) + 16 * VSMLight(80) = 1376 bytes, aligned to 1408
        uniformBuf = device.createBuffer({
          label: labelPrefix + "uniforms",
          size: 1408,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
      ensureTileUniformPool(device, 16);

      if (!markLayout && typeof device.createComputePipeline === "function") {
        markLayout = device.createBindGroupLayout({
          label: labelPrefix + "mark-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          ],
        });
        const useSubgroups = typeof device.features?.has === "function" && device.features.has("subgroups");
        markShaderMode = useSubgroups ? "subgroup" : "workgroup";
        const markWGSL = useSubgroups ? WGSL_VSM_MARK_PAGES_SUBGROUP_CS : WGSL_VSM_MARK_PAGES_WORKGROUP_CS;
        const mod = device.createShaderModule({ label: labelPrefix + "vsm-mark-wgsl", code: markWGSL });
        markPipeline = device.createComputePipeline({
          label: labelPrefix + "vsm-mark-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [markLayout] }),
          compute: { module: mod, entryPoint: "markPages" },
        });
      }

      if (!rasterLayout && typeof device.createRenderPipeline === "function") {
        rasterLayout = device.createBindGroupLayout({
          label: labelPrefix + "raster-bgl",
          entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } }],
        });
        const mod = device.createShaderModule({ label: labelPrefix + "raster-wgsl", code: WGSL_VSM_RASTER_WGSL });
        const clearModule = device.createShaderModule({ code: `@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          return vec4f(array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3))[i], 1, 1);
        }` });
        clearPipeline = device.createRenderPipeline({ label: labelPrefix + "clear-pipe", layout: "auto",
          vertex: { module: clearModule, entryPoint: "vs" }, primitive: { topology: "triangle-list" },
          depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: "always" } });
        rasterPipeline = device.createRenderPipeline({
          label: labelPrefix + "raster-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [rasterLayout] }),
          vertex: {
            module: mod,
            entryPoint: "vertexMain",
            buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }],
          },
          primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
          depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: "less" },
        });
      }

      return true;
    }

    function scheduleRequestReadback(encoder: any, lights: VSMVirtualLight[]): void {
      if (!encoder || typeof encoder.copyBufferToBuffer !== "function" || requestReadbackRing.length < 2) return;
      let selected: { buffer: any; busy: boolean } | null = null;
      for (let offset = 0; offset < requestReadbackRing.length; offset++) {
        const index = (requestReadbackCursor + offset) % requestReadbackRing.length;
        const candidate = requestReadbackRing[index]!;
        if (!candidate.busy) {
          selected = candidate;
          requestReadbackCursor = (index + 1) % requestReadbackRing.length;
          break;
        }
      }
      if (!selected) return;
      const stage = selected;
      stage.busy = true;
      encoder.copyBufferToBuffer(requestMaskBuf, 0, stage.buffer, 0, requestMaskBytes);
      const capturedLights = lights.map((light) => ({ lightId: light.lightId, mipLevel: light.mipLevel || 0 }));
      // Let the renderer submit this encoded copy before mapping its destination.
      Promise.resolve().then(() => {
        if (disposed || typeof stage.buffer.mapAsync !== "function") {
          stage.busy = false;
          return;
        }
        return stage.buffer.mapAsync((globalThis as any).GPUMapMode?.READ ?? 1).then(() => {
          if (disposed) {
            if (typeof stage.buffer.unmap === "function") stage.buffer.unmap();
            stage.busy = false;
            return;
          }
          const words = new Uint32Array(stage.buffer.getMappedRange().slice(0));
          const axis = virtualPagesPerAxis;
          const perLight = axis * axis;
          const requests: VSMPageRequest[] = [];
          const seen = new Set<string>();
          for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
            let bits = words[wordIndex]!;
            while (bits !== 0) {
              const bit = 31 - Math.clz32(bits & -bits);
              const bitIndex = wordIndex * 32 + bit;
              const lightIndex = Math.floor(bitIndex / perLight);
              if (lightIndex < capturedLights.length) {
                const local = bitIndex - lightIndex * perLight;
                const light = capturedLights[lightIndex]!;
                const mip = Math.max(0, Math.min(vsmMipCount(axis) - 1, light.mipLevel));
                const mipScale = 1 << mip;
                const vx = Math.floor((local % axis) / mipScale);
                const vy = Math.floor(Math.floor(local / axis) / mipScale);
                const key = light.lightId + ":" + mip + ":" + vx + ":" + vy;
                if (!seen.has(key)) {
                  seen.add(key);
                  requests.push({ lightId: light.lightId, mip, vx, vy });
                }
              }
              bits &= bits - 1;
            }
          }
          completedFeedbackRequests = requests;
          hasCompletedFeedback = true;
          if (typeof stage.buffer.unmap === "function") stage.buffer.unmap();
          stage.busy = false;
        }).catch(() => {
          stage.busy = false;
        });
      });
    }

    function writeUniforms(invViewProj: ArrayLike<number>, lights: VSMVirtualLight[]): void {
      const device = resolveDevice();
      if (!device || !uniformBuf) return;
      const f32 = uniformBufF32;
      const u32 = uniformBufU32;
      for (let i = 0; i < 16; i++) {
        f32[i] = invViewProj[i] ?? (i % 5 === 0 ? 1 : 0);
      }
      const lCount = Math.min(maxLights, lights.length);
      const poolPagesPerAxis = Math.floor(poolSize / pageSize);
      u32[16] = lCount >>> 0;
      u32[17] = virtualPagesPerAxis >>> 0;
      u32[18] = poolPagesPerAxis >>> 0;
      u32[19] = pageSize >>> 0;
      u32[20] = vsmMipCount(virtualPagesPerAxis) >>> 0;
      u32[21] = maxLights >>> 0;
      // The records of the sun, finest clipmap level first, for passes that shade it alone.
      u32[22] = Math.max(0, lights.findIndex((light) => light.sun)) >>> 0;
      u32[23] = Math.max(1, lights.filter((light) => light.sun).length) >>> 0;
      for (let i = 0; i < lCount; i++) {
        const l = lights[i]!;
        const base = 24 + i * 20;
        for (let k = 0; k < 16; k++) {
          f32[base + k] = l.viewProj[k] ?? (k % 5 === 0 ? 1 : 0);
        }
        f32[base + 16] = l.bias !== undefined ? l.bias : 0.001;
        f32[base + 17] = l.softness !== undefined ? l.softness : 1.0;
        f32[base + 18] = l.splitFar !== undefined ? l.splitFar : 100.0;
        f32[base + 19] = l.lightId;
      }
      device.queue.writeBuffer(uniformBuf, 0, uniformBufData);
    }

    function markPages(
      encoder: any,
      depthView: any,
      invViewProj: ArrayLike<number>,
      lights: VSMVirtualLight[],
      width: number,
      height: number,
      inlineTiming = false
    ): boolean {
      if (disposed || !encoder || !depthView) return false;
      if (!prepare() || !markPipeline) return false;
      const device = resolveDevice();
      writeUniforms(invViewProj, lights);
      if (typeof encoder.clearBuffer === "function") {
        encoder.clearBuffer(requestMaskBuf, 0, requestMaskBytes);
      } else {
        device.queue.writeBuffer(requestMaskBuf, 0, new Uint8Array(requestMaskBytes));
      }
      void inlineTiming;
      if (!cachedMarkBG || cachedMarkDepthView !== depthView) {
        cachedMarkDepthView = depthView;
        cachedMarkBG = device.createBindGroup({
          label: labelPrefix + "mark-bg",
          layout: markLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: depthView },
            { binding: 2, resource: { buffer: requestMaskBuf } },
          ],
        });
      }
      const pass = encoder.beginComputePass({ label: labelPrefix + "mark-pages" });
      pass.setPipeline(markPipeline);
      pass.setBindGroup(0, cachedMarkBG);
      pass.dispatchWorkgroups(Math.ceil(Math.max(1, width) / 8), Math.ceil(Math.max(1, height) / 8), 1);
      pass.end();
      scheduleRequestReadback(encoder, lights);
      markPassesRun++;
      if (markShaderMode === "subgroup") markSubgroupDispatches++;
      else markWorkgroupDispatches++;
      return true;
    }

    function allocateAndInvalidate(
      requests: VSMPageRequest[],
      movedAABBs: VSMAABB[],
      lights: VSMVirtualLight[],
      frameNumber: number,
      deferPageTableUpload = false
    ) {
      let invalidatedCount = 0;
      for (let i = 0; i < movedAABBs.length; i++) {
        invalidatedCount += alloc.invalidateAABB(movedAABBs[i]!, lights);
      }
      const lightById = lightByIdScratch;
      lightById.clear();
      for (let i = 0; i < lights.length; i++) {
        const l = lights[i]!;
        lightById.set(l.lightId, l);
      }
      let cacheHits = 0;
      let allocations = 0;
      let evictions = 0;
      let priorityEvictions = 0;
      let churnEvictions = 0;
      let reallocations = 0;
      const beforePriorityEvictions = alloc.stats().priorityEvictions;
      for (const req of requests) alloc.keepPage(req.lightId, req.mip || 0, req.vx, req.vy, frameNumber);
      for (let i = 0; i < requests.length; i++) {
        const req = requests[i]!;
        const light = lightById.get(req.lightId);
        const mip = req.mip || 0;
        const meta: VSMPageRequestMeta | undefined = hasExplicitPriorityMeta(req) || light
          ? {
            screenCoverage: req.screenCoverage,
            distance: req.distance,
            priority: req.priority,
            clipmapLevel: req.clipmapLevel ?? req.mip ?? light?.mipLevel ?? 0,
            isDirectional: req.isDirectional ?? (light ? light.kind === "directional" : undefined),
          }
          : undefined;
        const res = alloc.requestPage(req.lightId, mip, req.vx, req.vy, frameNumber, meta);
        if (res.hit) cacheHits++;
        else allocations++;
        if (res.evicted) evictions++;
        if (res.churnEvicted) churnEvictions++;
        if (res.reallocated) reallocations++;
      }
      priorityEvictions = alloc.stats().priorityEvictions - beforePriorityEvictions;
      const dirtyPages = alloc.getDirtySlots(frameNumber);
      const device = resolveDevice();
      if (!deferPageTableUpload && device && pageTableBuf) {
        const packed = alloc.packPageTable(maxLights);
        device.queue.writeBuffer(pageTableBuf, 0, packed);
      }
      return { dirtyPages, cacheHits, allocations, evictions, priorityEvictions, churnEvictions, reallocations, invalidatedCount };
    }

    function uploadPageTable(): void {
      const device = resolveDevice();
      if (device && pageTableBuf) device.queue.writeBuffer(pageTableBuf, 0, alloc.packPageTable(maxLights));
    }

    function renderDirtyPages(
      encoder: any,
      dirtyPages: VSMPhysicalSlot[],
      lights: VSMVirtualLight[],
      drawTileCasters?: VSMDrawCasters
    ): number {
      if (disposed || !encoder) return 0;
      if (!dirtyPages.length) {
        cachedFramesSkipped++;
        if (alloc.hasScrolled()) uploadPageTable();
        return 0;
      }
      if (!drawTileCasters || !prepare() || !poolView || !clearPipeline) {
        uploadPageTable();
        return 0;
      }
      const device = resolveDevice();
      ensureTileUniformPool(device, dirtyPages.length);
      const lightById = lightByIdScratch;
      lightById.clear();
      for (let i = 0; i < lights.length; i++) lightById.set(lights[i]!.lightId, lights[i]!);

      // Stage per-tile uniforms in persistent CPU memory, then upload them in
      // one contiguous write before encoding the tiles that consume them.
      for (let i = 0; i < dirtyPages.length; i++) {
        const slot = dirtyPages[i]!;
        const light = lightById.get(slot.lightId);
        if (!light) continue;
        const tileData = tileDataScratch;
        for (let k = 0; k < 16; k++) tileData[k] = light.viewProj[k] ?? (k % 5 === 0 ? 1 : 0);
        tileData[16] = slot.vx / virtualPagesPerAxis;
        tileData[17] = slot.vy / virtualPagesPerAxis;
        tileData[18] = 1 / virtualPagesPerAxis;
        tileData[19] = 1 / virtualPagesPerAxis;
        tileUniformStaging.set(tileData, i * 64);
      }
      device.queue.writeBuffer(tileUniformBuf, 0, tileUniformStaging.subarray(0, dirtyPages.length * 64));

      const renderedIndices: number[] = [];
      const pass = encoder.beginRenderPass({
        label: labelPrefix + "dirty-pages-raster",
        colorAttachments: [],
        depthStencilAttachment: {
          view: poolView,
          depthLoadOp: "load",
          depthStoreOp: "store",
        },
      });

      for (let i = 0; i < dirtyPages.length; i++) {
        const slot = dirtyPages[i]!;
        const light = lightById.get(slot.lightId);
        if (!light) continue;
        const px = slot.physX * pageSize;
        const py = slot.physY * pageSize;
        if (typeof pass.setViewport === "function") pass.setViewport(px, py, pageSize, pageSize, 0, 1);
        if (typeof pass.setScissorRect === "function") pass.setScissorRect(px, py, pageSize, pageSize);

        pass.setPipeline(clearPipeline);
        pass.draw(3);
        pass.setPipeline(rasterPipeline);
        const tileByteOffset = i * 256;

        if (rasterLayout) {
          let bg = tileBindGroups[i];
          if (!bg) {
            bg = device.createBindGroup({
              label: labelPrefix + "tile-bg-" + i,
              layout: rasterLayout,
              entries: [{ binding: 0, resource: { buffer: tileUniformBuf, offset: tileByteOffset, size: 80 } }],
            });
            tileBindGroups[i] = bg;
          }
          pass.setBindGroup(0, bg);
        }
        if (drawTileCasters(pass, slot, light, {
          index: i,
          count: dirtyPages.length,
          axis: virtualPagesPerAxis,
          deferFlush: true,
          staticDirty: slot.staticDirty,
          dynamicDirty: slot.dynamicDirty,
          staticCached: slot.staticCached,
        }) === false) continue;
        renderedIndices.push(slot.physIndex);
        dirtyTilesRendered++;
      }
      pass.end();
      (drawTileCasters as any).flush?.();

      alloc.markClean(renderedIndices, true);
      uploadPageTable();
      return renderedIndices.length;
    }

    function getBindings(): VSMBindings {
      return {
        vsmPageTableView: pageTableBuf ? { buffer: pageTableBuf, offset: 0, size: pageTableBuf.size || 0 } : null,
        vsmPageTableBuffer: pageTableBuf,
        vsmPhysicalPoolView: poolView,
        vsmPhysicalPoolTexture: poolTex,
        vsmUniformBuffer: uniformBuf,
        vsmComparisonSampler: compSampler,
        wgslSnippet: WGSL_VSM_TRANSLATE_WGSL,
      };
    }

    const ctrl: VSMController = {
      // What the forward pass needs to read the pages.
      forwardData: () => poolView && pageTableBuf ? { view: poolTex.createView({ dimension: "2d-array" }), pool: poolTex, pageTable: pageTableBuf,
        tableBytes: maxLights * vsmMipCount(virtualPagesPerAxis) * virtualPagesPerAxis * virtualPagesPerAxis * 4,
        axis: virtualPagesPerAxis, poolPages: Math.floor(poolSize / pageSize), pageSize, mipCount: vsmMipCount(virtualPagesPerAxis) } : null,
      prepare,
      allocator: () => alloc,
      markPages,
      allocateAndInvalidate,
      renderDirtyPages,
      translateVirtualToPhysical: (lightId: number, virtualU: number, virtualV: number, mip = 0) =>
        alloc.translate(lightId, virtualU, virtualV, mip),
      writeFrameUniforms: writeUniforms,
      feedbackRequests: () => ({ requests: completedFeedbackRequests, ready: hasCompletedFeedback }),
      getBindings,
      pageTableBuffer: () => pageTableBuf,
      physicalPoolView: () => poolView,
      uniformBuffer: () => uniformBuf,
      stats: () => ({
        ...alloc.stats(),
        dirtyTilesRendered,
        markPassesRun,
        markSubgroupDispatches,
        markWorkgroupDispatches,
        markShaderMode,
        cachedFramesSkipped,
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (poolTex && typeof poolTex.destroy === "function") poolTex.destroy();
        if (pageTableBuf && typeof pageTableBuf.destroy === "function") pageTableBuf.destroy();
        if (requestMaskBuf && typeof requestMaskBuf.destroy === "function") requestMaskBuf.destroy();
        for (const stage of requestReadbackRing) {
          if (stage.busy && typeof stage.buffer.unmap === "function") stage.buffer.unmap();
          if (stage.buffer && typeof stage.buffer.destroy === "function") stage.buffer.destroy();
        }
        if (uniformBuf && typeof uniformBuf.destroy === "function") uniformBuf.destroy();
        if (tileUniformBuf && typeof tileUniformBuf.destroy === "function") tileUniformBuf.destroy();
        poolTex = poolView = compSampler = pageTableBuf = requestMaskBuf = uniformBuf = tileUniformBuf = null;
        requestReadbackRing = [];
        completedFeedbackRequests = [];
        hasCompletedFeedback = false;
        markLayout = markPipeline = rasterLayout = rasterPipeline = clearPipeline = null;
        tileBindGroups = [];
        cachedMarkBG = cachedMarkDepthView = null;
        lightByIdScratch.clear();
        alloc.clear();
        allVSMControllers.delete(ctrl);
        const owner = resolveOwner();
        if (owner && typeof owner === "object") {
          const entry = activeVSMByOwner.get(owner);
          if (entry && entry.controller === ctrl) activeVSMByOwner.delete(owner);
        }
      },
      isDisposed: () => disposed,
    };

    allVSMControllers.add(ctrl);
    return ctrl;
  }

  function invertMat4VSM(m: ArrayLike<number>): Float32Array {
    const out = new Float32Array(16);
    const a00 = m[0] || 0, a01 = m[1] || 0, a02 = m[2] || 0, a03 = m[3] || 0;
    const a10 = m[4] || 0, a11 = m[5] || 0, a12 = m[6] || 0, a13 = m[7] || 0;
    const a20 = m[8] || 0, a21 = m[9] || 0, a22 = m[10] || 0, a23 = m[11] || 0;
    const a30 = m[12] || 0, a31 = m[13] || 0, a32 = m[14] || 0, a33 = m[15] || 0;
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
    const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
    const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    // A light that covers a million units each way has a determinant of 1e-19.
    if (Math.abs(det) < 1e-24) {
      out[0] = out[5] = out[10] = out[15] = 1;
      return out;
    }
    det = 1.0 / det;
    out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
    out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
    out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
    out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
    out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
    out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
    out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
    out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
    out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
    out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
    out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
    out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
    out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
    return out;
  }

  function buildDefaultOrthoLightViewProj(dir: [number, number, number], range = 50): Float32Array {
    let fx = dir[0], fy = dir[1], fz = dir[2];
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    let ux = 0, uy = 1, uz = 0;
    if (Math.abs(fy) > 0.99) { uy = 0; uz = 1; }
    let rx = fy * uz - fz * uy, ry = fz * ux - fx * uz, rz = fx * uy - fy * ux;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    ux = ry * fz - rz * fy; uy = rz * fx - rx * fz; uz = rx * fy - ry * fx;
    const eye = [-fx * range, -fy * range, -fz * range];
    const s = 1 / range;
    const zScale = 1 / (range * 2);
    return new Float32Array([
      rx * s, ux * s, -fx * zScale, 0,
      ry * s, uy * s, -fy * zScale, 0,
      rz * s, uz * s, -fz * zScale, 0,
      -(rx * eye[0]! + ry * eye[1]! + rz * eye[2]!) * s,
      -(ux * eye[0]! + uy * eye[1]! + uz * eye[2]!) * s,
      (fx * eye[0]! + fy * eye[1]! + fz * eye[2]!) * zScale + 0.5,
      1,
    ]);
  }

  interface VSMKnownLight { kind: string; whole: ArrayLike<number>; corner: [number, number] }
  function describeVSMLight(l: VSMVirtualLight): VSMKnownLight {
    return { kind: [l.kind || "directional", l.mipLevel || 0, l.octave || 0, l.splitFar || 100].join(":"), whole: l.whole || l.viewProj, corner: l.corner || [0, 0] };
  }

  // Whether pages that were drawn for one light still serve another: nothing in
  // the light's box may be seen more than a quarter of a texel away. A widest
  // level can keep its pages for longer than a finer one.
  function sameVSMLight(old: VSMKnownLight | undefined, now: VSMKnownLight, texels: number): boolean {
    if (!old || old.kind !== now.kind) return false;
    let same = true;
    for (let i = 0; i < 16; i++) same &&= old.whole[i] === now.whole[i];
    if (same) return true;
    const back = invertMat4VSM(old.whole);
    for (let i = 0; i < 8; i++) {
      const at = [i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : 0] as const;
      const p = projectWorldPoint(back, ...at), q = projectWorldPoint(now.whole, p[0] / p[3], p[1] / p[3], p[2] / p[3]);
      const off = Math.max(Math.abs(q[0] / q[3] - at[0]), Math.abs(q[1] / q[3] - at[1]), 2 * Math.abs(q[2] / q[3] - at[2]));
      if (!(off * texels < 0.5)) return false;
    }
    return true;
  }

  function normalizeVSMLights(rawLights: any[]): VSMVirtualLight[] {
    if (!Array.isArray(rawLights) || rawLights.length === 0) {
      return [{
        lightId: 0,
        kind: "directional",
        mipLevel: 0,
        viewProj: buildDefaultOrthoLightViewProj([0.4, -0.8, 0.3], 50),
        bias: 0.001,
        softness: 1.0,
        splitFar: 100.0,
      }];
    }
    const out: VSMVirtualLight[] = [];
    for (let i = 0; i < rawLights.length && out.length < VSM_MAX_LIGHTS; i++) {
      const l = rawLights[i];
      if (!l || typeof l !== "object") continue;
      const lightId = typeof l.lightId === "number" ? l.lightId : out.length;
      const kind = (l.kind || "directional").toLowerCase() as "directional" | "spot" | "point";
      let vp: ArrayLike<number> | null = l.viewProj || l.lightMatrix || null;
      if (!vp) {
        const dx = typeof l.directionX === "number" ? l.directionX : (Array.isArray(l.direction) ? Number(l.direction[0] || 0) : 0.4);
        const dy = typeof l.directionY === "number" ? l.directionY : (Array.isArray(l.direction) ? Number(l.direction[1] || -1) : -0.8);
        const dz = typeof l.directionZ === "number" ? l.directionZ : (Array.isArray(l.direction) ? Number(l.direction[2] || 0) : 0.3);
        vp = buildDefaultOrthoLightViewProj([dx, dy, dz], Number(l.range || 50));
      }
      out.push({
        lightId,
        kind: kind === "spot" || kind === "point" ? kind : "directional",
        mipLevel: l.mipLevel || 0,
        viewProj: vp,
        bias: l.bias,
        softness: l.softness,
        splitFar: l.splitFar,
        lightIndex: l.lightIndex,
        sun: l.sun,
        priority: l.priority,
      });
    }
    return out;
  }

  function vsmProjectedRect(matrix: ArrayLike<number>, points: number[][]): number[] {
    const rect = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y, z] of points) {
      const [cx, cy, , w] = projectWorldPoint(matrix, x!, y!, z!);
      if (w <= 1e-5) return [0, 0, 1, 1];
      const u = cx / w * 0.5 + 0.5, v = 0.5 - cy / w * 0.5;
      rect[0] = Math.min(rect[0]!, u); rect[1] = Math.min(rect[1]!, v);
      rect[2] = Math.max(rect[2]!, u); rect[3] = Math.max(rect[3]!, v);
    }
    return rect;
  }

  function vsmTileMatrix(matrix: ArrayLike<number>, slot: any, axis: number): Float32Array {
    const out = new Float32Array(matrix);
    const tx = axis - 2 * slot.vx - 1, ty = 2 * slot.vy + 1 - axis;
    for (let i = 0; i < 16; i += 4) {
      out[i] = axis * matrix[i]! + tx * matrix[i + 3]!;
      out[i + 1] = axis * matrix[i + 1]! + ty * matrix[i + 3]!;
    }
    return out;
  }

  function isVSMDynamicCaster(object: VSMDynamicCasterDescriptor | null | undefined): boolean {
    return Boolean(object?.isDynamic || object?.skin || object?.computedMorph || object?.dynamic || object?._crowdBatch || object?._crowdSkin);
  }

  const vsmHashNumberView = new DataView(new ArrayBuffer(8));
  function vsmHashWord(hash: number, word: number): number {
    return Math.imul((hash << 13 | hash >>> 19) ^ word, 16777619) >>> 0; // turned as in sceneShadowHashNumber
  }
  function vsmHashNumber(hash: number, value: number): number {
    vsmHashNumberView.setFloat64(0, value === 0 ? 0 : value, true);
    return vsmHashWord(vsmHashWord(hash, vsmHashNumberView.getUint32(0, true)), vsmHashNumberView.getUint32(4, true));
  }
  function vsmHashText(hash: number, value: string): number {
    hash = vsmHashWord(hash, value.length);
    for (let i = 0; i < value.length; i++) hash = vsmHashWord(hash, value.charCodeAt(i));
    return hash;
  }
  function vsmHashScalar(hash: number, value: any): number {
    if (typeof value === "number") return vsmHashNumber(vsmHashWord(hash, 1), value);
    if (typeof value === "string") return vsmHashText(vsmHashWord(hash, 2), value);
    if (value === null) return vsmHashWord(hash, 3);
    if (value === undefined) return vsmHashWord(hash, 4);
    if (typeof value === "boolean") return vsmHashWord(hash, value ? 5 : 6);
    return vsmHashText(vsmHashWord(hash, 7), String(value));
  }
  function vsmCasterHash(bundle: any): number {
    const objects = bundle.meshObjects;
    if (!objects) return vsmHashWord(2166136261, 0);
    let hash = 2166136261, casterCount = 0;
    // As the renderer decides it when it draws a shadow map.
    const casts = (mesh: any) => mesh?.castShadow && !(mesh.shadowCulled ?? mesh.viewCulled);
    for (let i = 0; i < objects.length; i++) {
      const object = objects[i];
      if (!casts(object) || isVSMDynamicCaster(object)) continue;
      casterCount++;
      hash = vsmHashWord(hash, 0x51a7);
      hash = vsmHashScalar(hash, object.id);
      hash = vsmHashScalar(hash, object.geometryRevision);
      hash = vsmHashScalar(hash, object.vertexOffset);
      hash = vsmHashScalar(hash, object.vertexCount);
      const bounds = object.bounds;
      if (bounds) {
        let boundCount = 0;
        hash = vsmHashWord(hash, 8);
        for (const key in bounds) if (Object.prototype.hasOwnProperty.call(bounds, key)) {
          const values = bounds[key];
          if (values && typeof values.length === "number") {
            hash = vsmHashWord(hash, values.length);
            for (let j = 0; j < values.length; j++) hash = vsmHashScalar(hash, values[j]);
          } else hash = vsmHashScalar(hash, values);
          boundCount++;
        }
        hash = vsmHashWord(hash, boundCount);
      } else hash = vsmHashWord(hash, 9);
      const matrix = object.modelMatrix;
      if (matrix) {
        hash = vsmHashWord(hash, matrix.length);
        for (let j = 0; j < matrix.length; j++) hash = vsmHashScalar(hash, matrix[j]);
      } else hash = vsmHashWord(hash, 10);
    }
    for (const mesh of bundle.instancedMeshes || []) {
      if (!casts(mesh)) continue;
      casterCount++;
      hash = vsmHashScalar(hash, mesh.id);
      hash = vsmHashScalar(hash, mesh.instanceCount ?? mesh.count);
      const transforms = mesh.transforms || [];
      for (let j = 0; j < transforms.length; j++) hash = vsmHashScalar(hash, transforms[j]);
    }
    return vsmHashWord(hash, casterCount);
  }

  // The shadow records of a frame. A directional light gets one record per
  // clipmap level: level 0 covers the neighbourhood of the camera most finely,
  // the last one the whole scene. Point lights keep their ordinary maps.
  function vsmRecords(bundle: any, bounds: any, config: any, host: any): VSMVirtualLight[] {
    const casters: any[] = [];
    for (let i = 0; i < (bundle.lights || []).length; i++) {
      const light = bundle.lights[i];
      if (!host.castsShadow(light) || light.kind === "point" || casters.length >= vsmLightCount(config.maxLights || 4)) continue;
      const matrix = host.fitLight(light, bounds);
      if (matrix) casters.push({ light, index: i, matrix: host.depthMatrix(matrix) });
    }
    const wanted = Math.max(1, Math.min(8, Math.floor(config.clipmapLevels) || 1));
    const records: VSMVirtualLight[] = [];
    let sun = -1;
    for (let c = 0; c < casters.length; c++) {
      const { light, index, matrix } = casters[c];
      const directional = light.kind === "directional";
      if (directional && sun < 0) sun = index;
      const room = VSM_MAX_LIGHTS - records.length - (casters.length - c - 1);
      const levels = directional ? Math.min(wanted, room) : 1;
      for (let level = 0; level < levels; level++) {
        records.push({ lightId: records.length, kind: light.kind, viewProj: matrix, whole: matrix, octave: levels - 1 - level,
          bias: light.shadowBias || undefined, softness: light.shadowSoftness || 0, lightIndex: index, sun: index === sun, priority: level * 1000 });
      }
    }
    return records;
  }

  // Zooms a record's matrix 2^octave times about the camera. Depth is left
  // alone, so no caster drops out. The map moves with the camera in steps of
  // one page: what was drawn stays right, and its texels do not crawl.
  function vsmPlaceLevel(record: VSMVirtualLight, eye: ArrayLike<number>, axis: number): void {
    const whole = record.whole!, scale = 2 ** record.octave!, most = (scale - 1) * axis;
    record.corner = [0, 0];
    if (most === 0) return;
    const out = Float32Array.from(whole);
    const at = projectWorldPoint(whole, eye[0]!, eye[1]!, eye[2]!);
    for (const row of [0, 1] as const) {
      const page = Math.max(0, Math.min(most, Math.round((at[row] / (at[3] || 1) * scale + scale - 1) * axis / 2)));
      const centre = (2 * page / axis + 1 - scale) / scale;
      for (let column = 0; column < 4; column++) out[column * 4 + row] = scale * (whole[column * 4 + row]! - centre * whole[column * 4 + 3]!);
      // Pages are counted from the top of the map.
      record.corner[row] = row === 0 ? page : most - page;
    }
    record.viewProj = out;
  }

  // The box around everything that casts, also what the renderer has no mesh
  // for: procedural geometry and the visibility buffer's copies. A mesh out of
  // sight counts, or the box would change with the view and no page be kept.
  function vsmCasterBounds(drawState: any, device: any, bundle: any, host: any): any {
    const extra = [drawState?.proceduralGeometry?.shadowBounds, drawState?.meshletBounds].filter(Boolean);
    const meshObjects = bundle.meshObjects?.map((mesh: any) => mesh?.viewCulled ? Object.assign(Object.create(mesh), { viewCulled: mesh.shadowCulled ?? true }) : mesh);
    const boxes = [host.computeBounds(drawState, device, { ...bundle, meshObjects }, extra.length ? null : undefined), ...extra].filter(Boolean);
    if (boxes.length === 1) return boxes[0];
    const least = (key: string) => Math.min(...boxes.map((box) => box[key])), most = (key: string) => Math.max(...boxes.map((box) => box[key]));
    return { minX: least("minX"), minY: least("minY"), minZ: least("minZ"), maxX: most("maxX"), maxY: most("maxY"), maxZ: most("maxZ") };
  }

  function vsmRendererFrameInputs(ctx: any, buffers: any, host: any): any {
    const { bundle, device, owner } = ctx;
    const config = ctx.environment.vsm;
    const bounds = vsmCasterBounds(owner.drawState, device, bundle, host);
    const pageSize = vsmPageSize(config.pageSize);
    const vsmLights = vsmRecords(bundle, bounds, config, host);
    // Go-authored wire settings arrive as physicalPages/virtualResolution;
    // translate them to the controller's pool-size/axis units. The empty-light
    // path carries the same options so a controller created before the first
    // light exists still uses the renderer's depth24plus format.
    const authoredPoolSize = config.physicalPages > 0
      ? Math.ceil(Math.sqrt(config.physicalPages)) * pageSize
      : (config.physicalPoolSize || VSM_DEFAULT_POOL_SIZE);
    const poolSize = normalizePoolSize(Math.min(device?.limits?.maxTextureDimension2D || 8192, authoredPoolSize), pageSize);
    const authoredAxis = config.virtualPagesPerAxis || (config.virtualResolution > 0 ? Math.floor(config.virtualResolution / pageSize) : 0);
    if (vsmLights.length === 0) return {
      vsmLights, requests: [],
      options: { ...config, pageSize, depthFormat: "depth24plus", physicalPoolSize: poolSize, virtualPagesPerAxis: authoredAxis || Math.max(4, Math.floor(poolSize / pageSize)) },
    };
    const state = owner.vsmCasterState ||= Object.assign(Object.create(owner.drawState), {
      shadowFrameBuffer: null, shadowFrameBufferCapacity: 0, shadowFrameBindGroups: [],
    });
    // Constrain the default virtual grid to the available physical pages.
    const axis = Math.max(4, Math.floor(poolSize / pageSize / Math.sqrt(vsmLights.length)));
    const granted = clampVSMVirtualAxis(authoredAxis || axis, vsmLights.length, device);
    for (const record of vsmLights) vsmPlaceLevel(record, ctx.cameraPos || [0, 0, 0], granted);
    if (authoredAxis > granted && owner.vsmClampedAxis !== granted) {
      owner.vsmClampedAxis = granted;
      console.warn("[gosx] VSM VirtualResolution " + authoredAxis * pageSize + " is over what this device holds for " + vsmLights.length + " shadow records; using " + granted * pageSize);
    }
    const movedAABBs: VSMAABB[] = Array.isArray(bundle.movedAABBs)
      ? bundle.movedAABBs
      : (Array.isArray(bundle.movedShadowAABBs)
        ? bundle.movedShadowAABBs
        : (Array.isArray(bundle.dynamicAABBs) ? bundle.dynamicAABBs : []));
    const inputs = {
      vsmLights, options: { ...config, pageSize, maxLights: vsmLights.length, depthFormat: "depth24plus", physicalPoolSize: poolSize, virtualPagesPerAxis: authoredAxis || axis },
      bounds: { min: [bounds.minX, bounds.minY, bounds.minZ], max: [bounds.maxX, bounds.maxY, bounds.maxZ] },
      staticGeometryHash: vsmCasterHash(bundle) + ":" + (host.casterStamp?.(bundle) || 0),
      // The visibility buffer needs the post-processing chain to be seen.
      copies: (window as any).__gosx_scene3d_visbuffer_wgpu_api?.shadowKey?.(owner, ctx.frame?.usePostProcessing === false ? null : ctx.environment.visBuffer) || "",
      // Pages are kept between frames only with StaticPageCache, and never
      // while a caster changes its shape.
      invalidateCasters: !config.staticPageCache || Boolean(bundle.invalidateShadowCasters) || (bundle.meshObjects || []).some((object: any) => object?.castShadow && isVSMDynamicCaster(object)),
      movedAABBs,
      drawTileCasters: (pass: any, slot: VSMPhysicalSlot, light: VSMVirtualLight, tile: {
        axis: number;
        index: number;
        count: number;
        deferFlush?: boolean;
        staticDirty: boolean;
        dynamicDirty: boolean;
        staticCached: boolean;
      }) => {
        let drawn: any;
        try {
          drawn = host.drawCasters(state, device, pass, vsmTileMatrix(light.viewProj, slot, tile.axis), bundle,
            { arenaSlot: tile.index, arenaSlots: tile.count, lightSlot: -1, staticDirty: tile.staticDirty, dynamicDirty: tile.dynamicDirty, staticCached: tile.staticCached }, buffers);
        } finally {
          if (!tile?.deferFlush) host.flushCasters?.(state, device);
        }
        return drawn !== undefined;
      },
    };
    (inputs.drawTileCasters as any).flush = () => host.flushCasters?.(state, device);
    return inputs;
  }

  interface VSMPageCandidate extends VSMPageRequest { distance: number; priority: number; order: number; poolIndex: number; }
  interface VSMVisibleRequestScratch {
    corners: number[][]; receivers: number[][]; projected: number[]; viewRect: number[]; sceneRect: number[]; rect: number[];
    candidates: VSMPageCandidate[]; heap: VSMPageCandidate[]; capacity: number; count: number; order: number;
    priorityInput: VSMPageRequestMeta & { lastUsedFrame: number; currentFrame: number };
  }
  function vsmCreateVisibleRequestScratch(): VSMVisibleRequestScratch {
    return {
      corners: [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]],
      receivers: [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]],
      projected: [0, 0, 0, 0], viewRect: [0, 0, 0, 0], sceneRect: [0, 0, 0, 0], rect: [0, 0, 0, 0],
      candidates: [], heap: [], capacity: 0, count: 0, order: 0,
      priorityInput: { screenCoverage: 0, distance: 0, clipmapLevel: 0, isDirectional: false, lastUsedFrame: 0, currentFrame: 0 },
    };
  }
  const vsmVisibleRequestScratch = vsmCreateVisibleRequestScratch();
  function vsmEnsureVisibleCandidateCapacity(scratch: VSMVisibleRequestScratch, capacity: number): void {
    if (scratch.capacity >= capacity) return;
    for (let i = scratch.capacity; i <= capacity; i++) {
      scratch.candidates[i] = { lightId: 0, mip: 0, vx: 0, vy: 0, distance: 0, screenCoverage: 0, clipmapLevel: 0, isDirectional: false, priority: 0, order: 0, poolIndex: i };
    }
    scratch.capacity = capacity;
  }
  function vsmProjectPointInto(m: ArrayLike<number>, x: number, y: number, z: number, out: number[]): void {
    out[0] = (m[0] || 0) * x + (m[4] || 0) * y + (m[8] || 0) * z + (m[12] || 0);
    out[1] = (m[1] || 0) * x + (m[5] || 0) * y + (m[9] || 0) * z + (m[13] || 0);
    out[2] = (m[2] || 0) * x + (m[6] || 0) * y + (m[10] || 0) * z + (m[14] || 0);
    out[3] = (m[3] || 0) * x + (m[7] || 0) * y + (m[11] || 0) * z + (m[15] || 0);
  }
  function vsmFillVisiblePoints(scratch: VSMVisibleRequestScratch, matrix: ArrayLike<number>, bounds: VSMAABB): void {
    for (let i = 0; i < 8; i++) {
      vsmProjectPointInto(matrix, i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : 0, scratch.projected);
      const w = scratch.projected[3]!, corner = scratch.corners[i]!, receiver = scratch.receivers[i]!;
      corner[0] = scratch.projected[0]! / w; corner[1] = scratch.projected[1]! / w; corner[2] = scratch.projected[2]! / w;
      receiver[0] = bounds[i & 1 ? "max" : "min"][0]; receiver[1] = bounds[i & 2 ? "max" : "min"][1]; receiver[2] = bounds[i & 4 ? "max" : "min"][2];
    }
  }
  function vsmProjectedRectInto(matrix: ArrayLike<number>, points: number[][], projected: number[], rect: number[]): void {
    rect[0] = Infinity; rect[1] = Infinity; rect[2] = -Infinity; rect[3] = -Infinity;
    for (const point of points) {
      vsmProjectPointInto(matrix, point[0]!, point[1]!, point[2]!, projected);
      const w = projected[3]!;
      if (w <= 1e-5) { rect[0] = 0; rect[1] = 0; rect[2] = 1; rect[3] = 1; return; }
      const u = projected[0]! / w * 0.5 + 0.5, v = 0.5 - projected[1]! / w * 0.5;
      rect[0] = Math.min(rect[0]!, u); rect[1] = Math.min(rect[1]!, v);
      rect[2] = Math.max(rect[2]!, u); rect[3] = Math.max(rect[3]!, v);
    }
  }
  function vsmClampVisibleRect(scratch: VSMVisibleRequestScratch, axis: number, capacity: number): void {
    let minX = Math.max(0, Math.floor(Math.max(scratch.viewRect[0]!, scratch.sceneRect[0]!) * axis));
    let minY = Math.max(0, Math.floor(Math.max(scratch.viewRect[1]!, scratch.sceneRect[1]!) * axis));
    let maxX = Math.min(axis - 1, Math.floor(Math.min(scratch.viewRect[2]!, scratch.sceneRect[2]!) * axis));
    let maxY = Math.min(axis - 1, Math.floor(Math.min(scratch.viewRect[3]!, scratch.sceneRect[3]!) * axis));
    const rectW = maxX - minX + 1, rectH = maxY - minY + 1;
    if (capacity > 0 && rectW > 0 && rectH > 0 && rectW * rectH > 4 * capacity) {
      const scale = Math.sqrt((4 * capacity) / (rectW * rectH));
      const newW = Math.max(1, Math.floor(rectW * scale)), newH = Math.max(1, Math.floor(rectH * scale));
      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
      minX = Math.max(0, Math.round(cx - newW / 2)); maxX = Math.min(axis - 1, minX + newW - 1);
      minY = Math.max(0, Math.round(cy - newH / 2)); maxY = Math.min(axis - 1, minY + newH - 1);
    }
    scratch.rect[0] = minX; scratch.rect[1] = minY; scratch.rect[2] = maxX; scratch.rect[3] = maxY;
  }
  function vsmComparePageCandidate(a: VSMPageCandidate, b: VSMPageCandidate): number {
    return (b.priority - a.priority) || (a.distance - b.distance) || (a.order - b.order);
  }
  function vsmOfferPageCandidate(scratch: VSMVisibleRequestScratch, candidate: VSMPageCandidate, capacity: number): void {
    const heap = scratch.heap, count = scratch.count;
    if (count < capacity) {
      let index = count;
      while (index > 0) {
        const parent = (index - 1) >> 1;
        if (vsmComparePageCandidate(heap[parent]!, candidate) <= 0) break;
        heap[index] = heap[parent]!; index = parent;
      }
      heap[index] = candidate; scratch.count = count + 1; return;
    }
    if (capacity === 0 || vsmComparePageCandidate(candidate, heap[0]!) >= 0) return;
    const evicted = heap[0]!;
    let index = 0;
    while (index * 2 + 1 < count) {
      let child = index * 2 + 1;
      if (child + 1 < count && vsmComparePageCandidate(heap[child + 1]!, heap[child]!) > 0) child++;
      if (vsmComparePageCandidate(candidate, heap[child]!) >= 0) break;
      heap[index] = heap[child]!; index = child;
    }
    const evictedIndex = evicted.poolIndex;
    heap[index] = candidate;
    scratch.candidates[evictedIndex] = candidate;
    scratch.candidates[capacity] = evicted;
    candidate.poolIndex = evictedIndex;
    evicted.poolIndex = capacity;
  }
  function vsmCollectVisibleLight(scratch: VSMVisibleRequestScratch, light: VSMVirtualLight, axis: number, capacity: number): void {
    if (capacity === 0) return;
    vsmProjectedRectInto(light.viewProj, scratch.corners, scratch.projected, scratch.viewRect);
    vsmProjectedRectInto(light.viewProj, scratch.receivers, scratch.projected, scratch.sceneRect);
    vsmClampVisibleRect(scratch, axis, capacity);
    const minX = scratch.rect[0]!, minY = scratch.rect[1]!, maxX = scratch.rect[2]!, maxY = scratch.rect[3]!;
    const isDirectional = light.kind !== "spot" && light.kind !== "point", clipmapLevel = light.mipLevel || 0;
    const spanX = Math.max(1, maxX - minX + 1), spanY = Math.max(1, maxY - minY + 1);
    const pageCoverage = Math.min(1, 1 / Math.max(1, Math.sqrt(spanX * spanY)));
    for (let vy = minY; vy <= maxY; vy++) for (let vx = minX; vx <= maxX; vx++) {
      const distance = Math.hypot((vx - (minX + maxX) / 2) / spanX, (vy - (minY + maxY) / 2) / spanY);
      const screenCoverage = Math.max(0.05, Math.min(1, pageCoverage * (1 - Math.min(0.85, distance))));
      const candidate = scratch.candidates[scratch.count < capacity ? scratch.count : capacity]!;
      candidate.lightId = light.lightId; candidate.mip = light.mipLevel; candidate.vx = vx; candidate.vy = vy;
      candidate.distance = distance; candidate.screenCoverage = screenCoverage; candidate.clipmapLevel = clipmapLevel;
      candidate.isDirectional = isDirectional; candidate.order = scratch.order++;
      scratch.priorityInput.screenCoverage = screenCoverage; scratch.priorityInput.distance = distance;
      scratch.priorityInput.clipmapLevel = clipmapLevel; scratch.priorityInput.isDirectional = isDirectional; (scratch.priorityInput as any).explicitPriority = light.priority || 0;
      candidate.priority = computeVSMPagePriority(scratch.priorityInput);
      vsmOfferPageCandidate(scratch, candidate, capacity);
    }
  }
  function vsmCopyVisibleRequests(scratch: VSMVisibleRequestScratch): VSMPageRequest[] {
    scratch.heap.sort(vsmComparePageCandidate);
    const result: VSMPageRequest[] = [];
    for (const candidate of scratch.heap) result.push({
      lightId: candidate.lightId, mip: candidate.mip, vx: candidate.vx, vy: candidate.vy,
      distance: candidate.distance, screenCoverage: candidate.screenCoverage, clipmapLevel: candidate.clipmapLevel,
      isDirectional: candidate.isDirectional, priority: candidate.priority,
    });
    return result;
  }

  function visiblePageRequests(invViewProj: ArrayLike<number>, bounds: VSMAABB, lights: VSMVirtualLight[], stats: any): VSMPageRequest[] {
    const scratch = vsmVisibleRequestScratch;
    const capacity = stats.totalPhysicalPages > 0 ? stats.totalPhysicalPages : 0;
    vsmEnsureVisibleCandidateCapacity(scratch, capacity);
    scratch.heap.length = 0;
    scratch.count = 0;
    scratch.order = 0;
    vsmFillVisiblePoints(scratch, invViewProj, bounds);
    for (const light of lights) vsmCollectVisibleLight(scratch, light, stats.virtualPagesPerAxis, capacity);
    return vsmCopyVisibleRequests(scratch);
  }

  function computeStaticGeoHash(ctx: any): string | number {
    if (ctx.staticGeometryHash !== undefined) return ctx.staticGeometryHash;
    if (ctx.geometryHash !== undefined) return String(ctx.geometryHash);
    const b = ctx.bundle || ctx.scene || ctx;
    if (b && b.worldMeshPositions) {
      return "mesh:" + b.worldMeshPositions.length + ":" + (Array.isArray(b.meshObjects) ? b.meshObjects.length : 0);
    }
    if (b && Array.isArray(b.meshes)) {
      return "meshes:" + b.meshes.length + ":" + b.meshes.map((m: any) => (m && m.positions ? m.positions.length : 0)).join(",");
    }
    return "static-default";
  }

  function getVSMState(ownerKey: object, device: any, opts?: VSMCreateOptions) {
    if (!ownerKey || !device || typeof device !== "object") return null;
    // A live change of any sizing option needs new textures and tables.
    const key = [opts?.pageSize, opts?.physicalPoolSize, opts?.virtualPagesPerAxis, opts?.maxLights].join(":");
    let state = activeVSMByOwner.get(ownerKey);
    if (state && opts && state.key !== key) {
      state.controller.dispose();
      state = undefined;
    }
    if (!state || state.controller.isDisposed()) {
      state = {
        key,
        controller: createVSMController({ device, owner: ownerKey }, opts),
        staticHash: "",
        lights: new Map(),
        newPages: null,
        frameSeq: 0,
      };
      activeVSMByOwner.set(ownerKey, state);
    }
    return state;
  }

  function getBindings(ownerOrDevice?: any): VSMBindings | null {
    const ownerKey = activeVSMByOwner.has(ownerOrDevice) ? ownerOrDevice : resolveVSMOwnerKey(ownerOrDevice);
    if (ownerKey) {
      const controller = activeVSMByOwner.get(ownerKey)?.controller;
      return controller && !controller.isDisposed() ? controller.getBindings() : null;
    }
    for (const c of allVSMControllers) {
      if (!c.isDisposed()) return c.getBindings();
    }
    return null;
  }

  function disposeVSM(ownerOrDevice?: any): void {
    const ownerKey = activeVSMByOwner.has(ownerOrDevice) ? ownerOrDevice : resolveVSMOwnerKey(ownerOrDevice);
    if (ownerKey) {
      const state = activeVSMByOwner.get(ownerKey);
      if (state) {
        state.controller.dispose();
        activeVSMByOwner.delete(ownerKey);
      }
      return;
    }
    for (const c of Array.from(allVSMControllers)) {
      c.dispose();
    }
    allVSMControllers.clear();
  }

  // What a frame has drawn, for others who add casters of their own.
  function vsmNewPages(ctrl: VSMController, lights: VSMVirtualLight[], slots: VSMPhysicalSlot[], requests: VSMPageRequest[]): any {
    const { virtualPagesPerAxis: axis, poolSize, poolPagesPerAxis } = ctrl.allocator().stats();
    const levels = lights.map(({ lightId, viewProj }) => {
      const pages = slots.filter((slot) => slot.lightId === lightId);
      return { matrix: viewProj, pages, whole: pages.length >= requests.filter((request) => request.lightId === lightId).length };
    });
    return { slots, pool: ctrl.physicalPoolView(), pageSize: poolSize / poolPagesPerAxis, axis, levels, whole: levels.every((level) => level.whole) };
  }
  // Null if there are none, and undefined if the owner has no virtual shadow maps.
  function takeNewPages(owner: object): any {
    const state = activeVSMByOwner.get(owner), taken = state?.newPages;
    if (state) state.newPages = null;
    return taken;
  }

  function renderVSMFrame(ctx: any): Record<string, unknown> {
    if (!ctx) return { ok: false, reason: "missing-context", dirtyPagesRendered: 0, skippedCachedRender: false };
    const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
    if (!device) return { ok: false, reason: "missing-device", dirtyPagesRendered: 0, skippedCachedRender: false };
    const encoder = ctx.encoder;
    if (!encoder) return { ok: false, reason: "missing-encoder", dirtyPagesRendered: 0, skippedCachedRender: false };

    const ownerKey = resolveVSMOwnerKey(ctx, device) || device;
    const state = getVSMState(ownerKey, device, ctx.options);
    if (!state) return { ok: false, reason: "missing-controller", dirtyPagesRendered: 0, skippedCachedRender: false };
    const ctrl = state.controller;
    ctrl.prepare();
    state.frameSeq++;

    const rawLights = ctx.lights || (ctx.bundle && ctx.bundle.lights) || [];
    const lights = ctx.vsmLights || normalizeVSMLights(rawLights);
    const shadowDAGLODThresholds: Record<number, number> = {};
    const dagThresholdHook = ctx.clusterDAGLODThreshold;
    for (let i = 0; i < lights.length; i++) {
      const light = lights[i]!;
      const fallbackThreshold = resolveVSMShadowLODThreshold({
        light,
        pageSize: vsmPageSize(ctx.options?.pageSize),
        virtualPagesPerAxis: ctx.options?.virtualPagesPerAxis || VSM_VIRTUAL_PAGES_PER_AXIS,
      });
      const hookedThreshold = typeof dagThresholdHook === "function"
        ? dagThresholdHook(light, fallbackThreshold, vsmPageSize(ctx.options?.pageSize))
        : dagThresholdHook;
      shadowDAGLODThresholds[light.lightId] = typeof hookedThreshold === "number" && Number.isFinite(hookedThreshold)
        ? Math.max(0, hookedThreshold)
        : fallbackThreshold;
    }
    const width = Math.max(1, (ctx.width || ctx.scaledW || ctx.viewportWidth || 1280) | 0);
    const height = Math.max(1, (ctx.height || ctx.scaledH || ctx.viewportHeight || 720) | 0);
    const invViewProj =
      ctx.invViewProj ||
      (ctx.viewProj ? invertMat4VSM(ctx.viewProj) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    const depthView = ctx.depthView || null;
    let markPagesDispatched = false;
    if (depthView) {
      markPagesDispatched = ctrl.markPages(encoder, depthView, invViewProj, lights, width, height, Boolean(ctx.inlineTiming));
    } else {
      ctrl.writeFrameUniforms(invViewProj, lights);
    }

    // Pages follow a level that moved with the camera. A light that changed, or
    // that the last frame did not have, starts over.
    const alloc = ctrl.allocator();
    let hashInvalidatedCount = 0;
    const known = state.lights, { virtualPagesPerAxis: axis, poolSize, poolPagesPerAxis } = alloc.stats();
    state.lights = new Map();
    for (const light of lights as VSMVirtualLight[]) {
      const now = describeVSMLight(light), last = known.get(light.lightId);
      if (last && sameVSMLight(last, now, 2 ** (light.octave || 0) * axis * poolSize / poolPagesPerAxis)) {
        alloc.scrollLight(light.lightId, now.corner[0] - last.corner[0], now.corner[1] - last.corner[1]);
        now.whole = last.whole;
      } else hashInvalidatedCount += alloc.invalidateLight(light.lightId);
      state.lights.set(light.lightId, now);
    }

    // The visibility buffer draws its copies into the pages that are new. If it
    // did not in the last frame, those pages lack them.
    if (ctx.copies && state.newPages) for (const slot of state.newPages.slots) alloc.invalidatePage(slot);
    state.newPages = null;

    const staticHash = computeStaticGeoHash(ctx) + "|" + (ctx.copies || "");
    if (ctx.invalidateCasters || (state.staticHash !== "" && state.staticHash !== staticHash)) {
      if (Array.isArray(ctx.invalidatedAABBs) && ctx.invalidatedAABBs.length > 0) {
        for (let i = 0; i < ctx.invalidatedAABBs.length; i++) {
          hashInvalidatedCount += alloc.invalidateAABB(ctx.invalidatedAABBs[i]!, lights, "static");
        }
      } else {
        for (let i = 0; i < lights.length; i++) {
          hashInvalidatedCount += alloc.invalidateLight(lights[i]!.lightId);
        }
      }
    }
    state.staticHash = staticHash;

    let requests: VSMPageRequest[] = Array.isArray(ctx.requests) ? ctx.requests : [];
    const feedback = ctrl.feedbackRequests();
    if (!Array.isArray(ctx.requests) && typeof ctx.visiblePages === "function") requests = ctx.visiblePages(lights, alloc.stats());
    else if (!Array.isArray(ctx.requests) && feedback.ready) requests = feedback.requests;
    else if (!Array.isArray(ctx.requests)) {
      const st = alloc.stats();
      const vAxis = st.virtualPagesPerAxis || VSM_VIRTUAL_PAGES_PER_AXIS;
      const mid = Math.floor(vAxis / 2);
      const autoReqs: VSMPageRequest[] = [];
      for (let i = 0; i < lights.length && i < 4; i++) {
        const lid = lights[i]!.lightId;
        const mip = lights[i]!.mipLevel || 0;
        for (let dy = -1; dy <= 0; dy++) {
          for (let dx = -1; dx <= 0; dx++) {
            autoReqs.push({ lightId: lid, mip, vx: Math.max(0, mid + dx), vy: Math.max(0, mid + dy) });
          }
        }
      }
      requests = autoReqs;
    }

    const movedAABBs: VSMAABB[] = Array.isArray(ctx.movedAABBs)
      ? ctx.movedAABBs
      : (Array.isArray(ctx.dynamicAABBs) ? ctx.dynamicAABBs : []);
    const frameNumber = typeof ctx.frameNumber === "number" ? ctx.frameNumber : state.frameSeq;
    const allocRes = ctrl.allocateAndInvalidate(requests, movedAABBs, lights, frameNumber, true);

    const drawCasters = ctx.drawTileCasters || ctx.drawCasters;
    const dirtyPagesRendered = ctrl.renderDirtyPages(encoder, allocRes.dirtyPages, lights, drawCasters);
    if (dirtyPagesRendered) state.newPages = vsmNewPages(ctrl, lights, allocRes.dirtyPages.filter((slot) => !slot.dirty), requests);
    const skippedCachedRender = allocRes.dirtyPages.length === 0;

    return {
      ok: true,
      controller: ctrl,
      markPagesDispatched,
      dirtyPagesRendered,
      skippedCachedRender,
      cacheHits: allocRes.cacheHits,
      allocations: allocRes.allocations,
      evictions: allocRes.evictions,
      priorityEvictions: allocRes.priorityEvictions,
      churnEvictions: allocRes.churnEvictions,
      reallocations: allocRes.reallocations,
      invalidatedCount: allocRes.invalidatedCount + hashInvalidatedCount,
      shadowDAGLODThresholds,
      bindings: ctrl.getBindings(),
      stats: ctrl.stats(),
    };
  }

  // The block that WGSL_VSM_FORWARD reads. Words of the block after the 4096 texels of the LTC table: a header, a record
  // range per scene light, then 16 records and the page table.
  const WGPU_VSM_MAGIC = 0x56534d31;
  const WGPU_VSM_LTC_BYTES = 65536;
  const WGPU_VSM_LIGHTS = 8, WGPU_VSM_RECORDS = 72, WGPU_VSM_TABLE = 584;

  // Publishes this frame's pages to the forward bind groups, or withdraws them.
  function wgpuVSMForward(s: any, encoder: any, data: any, records?: any[]): void {
    const uniforms = s.uniformState;
    if (!uniforms) return;
    if (!data) { uniforms.vsmForward = null; return; }
    const device = s.device, ltc = s.gpuRes?.rectLTCBuffer;
    const size = WGPU_VSM_LTC_BYTES + WGPU_VSM_TABLE * 4 + Math.ceil(data.tableBytes / 16) * 16;
    let state = s.vsmForwardState;
    if (!state || state.device !== device || state.size !== size) {
      state?.buffer.destroy();
      state = s.vsmForwardState = { device, size, ltc: null, words: new Uint32Array(WGPU_VSM_TABLE),
        buffer: device.createBuffer({ label: "gosx-vsm-forward", size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }) };
    }
    const words: Uint32Array = state.words.fill(0), floats = new Float32Array(words.buffer);
    words.set([WGPU_VSM_MAGIC, data.axis, data.poolPages, data.pageSize, data.mipCount]);
    (records || []).forEach(function(record: any, i: number) {
      const light = WGPU_VSM_LIGHTS + record.lightIndex; if (light < WGPU_VSM_RECORDS) words[light] = words[light] ? words[light]! + 256 : 256 + i + 1;
      const at = WGPU_VSM_RECORDS + i * 32; floats.set(record.viewProj, at); floats[at + 16] = record.bias ?? 0.001; floats[at + 17] = record.softness;
    });
    device.queue.writeBuffer(state.buffer, WGPU_VSM_LTC_BYTES, words);
    encoder.copyBufferToBuffer(data.pageTable, 0, state.buffer, WGPU_VSM_LTC_BYTES + WGPU_VSM_TABLE * 4, data.tableBytes);
    if (ltc && state.ltc !== ltc) {
      encoder.copyBufferToBuffer(ltc, 0, state.buffer, 0, WGPU_VSM_LTC_BYTES); state.ltc = ltc;
    }
    if (uniforms.vsmForward?.buffer !== state.buffer || uniforms.vsmForward.pool !== data.pool) {
      uniforms.vsmForward = { buffer: state.buffer, view: data.view, pool: data.pool };
    }
  }

  (window as any).__gosx_scene3d_vsm_wgpu_api = {
    VSM_PAGE_SIZE,
    VSM_VIRTUAL_PAGES_PER_AXIS,
    VSM_DEFAULT_POOL_SIZE,
    VSM_MAX_LIGHTS,
    PAGE_VALID_BIT,
    PAGE_DIRTY_BIT,
    PAGE_STATIC_CACHED_BIT,
    DEFAULT_VSM_RESIDENCY_POLICY,
    computeVSMPagePriority,
    WGSL_VSM_TRANSLATE_WGSL,
    WGSL_VSM_FALLBACK_WGSL,
    WGSL_VSM_SAMPLE_SNIPPET: WGSL_VSM_TRANSLATE_WGSL + "\n" + WGSL_VSM_FALLBACK_WGSL,
    WGSL_VSM_MARK_PAGES_CS,
    WGSL_VSM_MARK_PAGES_WORKGROUP_CS,
    WGSL_VSM_RASTER_WGSL,
    getSubgroupMarkShader: () => WGSL_VSM_MARK_PAGES_SUBGROUP_CS,
    resolveVSMShadowLODThreshold,
    createVSMPageAllocator,
    createVSMController,
    getController: (device: any, opts?: VSMCreateOptions) => getVSMState(device, device, opts)?.controller || null,
    getBindings,
    renderVSMFrame,
    takeNewPages,
    visiblePageRequests,
    rendererFrameInputs: vsmRendererFrameInputs,
    forwardData: (owner: any) => activeVSMByOwner.get(owner)?.controller.forwardData() || null,
    forward: wgpuVSMForward,
    vsmCasterHash,
    dispose: disposeVSM,
  };
})();
