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
  viewProj: ArrayLike<number>;
  bias?: number;
  softness?: number;
  splitFar?: number;
}

interface VSMPageRequest {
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
  key: string;
  lightId: number;
  mip: number;
  vx: number;
  vy: number;
  lastUsedFrame: number;
  dirty: boolean;
  staticCached: boolean;
}

interface VSMCreateOptions {
  physicalPoolSize?: number;
  virtualPagesPerAxis?: number;
  pageSize?: number;
  maxLights?: number;
  labelPrefix?: string;
}

interface VSMController {
  prepare: () => boolean;
  allocator: () => any;
  markPages: (encoder: any, depthView: any, invViewProj: ArrayLike<number>, lights: VSMVirtualLight[], width: number, height: number, inlineTiming?: boolean) => boolean;
  allocateAndInvalidate: (requests: VSMPageRequest[], movedAABBs: VSMAABB[], lights: VSMVirtualLight[], frameNumber: number) => {
    dirtyPages: VSMPhysicalSlot[];
    cacheHits: number;
    allocations: number;
    evictions: number;
    invalidatedCount: number;
  };
  renderDirtyPages: (
    encoder: any,
    dirtyPages: VSMPhysicalSlot[],
    lights: VSMVirtualLight[],
    drawTileCasters?: (pass: any, slot: VSMPhysicalSlot, light: VSMVirtualLight) => void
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

  function normalizePoolSize(poolSize?: number): number {
    let s = Math.floor(poolSize || VSM_DEFAULT_POOL_SIZE);
    if (s < VSM_PAGE_SIZE * 4) s = VSM_PAGE_SIZE * 4;
    if (s > 8192) s = 8192;
    return Math.floor(s / VSM_PAGE_SIZE) * VSM_PAGE_SIZE;
  }

  function pageKey(lightId: number, mip: number, vx: number, vy: number): string {
    return lightId + ":" + mip + ":" + vx + ":" + vy;
  }

  function projectWorldPoint(m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number, number] {
    const cx = (m[0] || 0) * x + (m[4] || 0) * y + (m[8] || 0) * z + (m[12] || 0);
    const cy = (m[1] || 0) * x + (m[5] || 0) * y + (m[9] || 0) * z + (m[13] || 0);
    const cz = (m[2] || 0) * x + (m[6] || 0) * y + (m[10] || 0) * z + (m[14] || 0);
    const cw = (m[3] || 0) * x + (m[7] || 0) * y + (m[11] || 0) * z + (m[15] || 0);
    return [cx, cy, cz, cw];
  }

  function createVSMPageAllocator(poolSize = VSM_DEFAULT_POOL_SIZE, virtualPagesPerAxis = VSM_VIRTUAL_PAGES_PER_AXIS) {
    const normPool = normalizePoolSize(poolSize);
    const poolPagesPerAxis = Math.max(1, Math.floor(normPool / VSM_PAGE_SIZE));
    const totalPhysicalPages = poolPagesPerAxis * poolPagesPerAxis;
    const vPagesAxis = Math.max(4, virtualPagesPerAxis | 0);

    const slots: VSMPhysicalSlot[] = [];
    for (let i = 0; i < totalPhysicalPages; i++) {
      slots.push({
        physIndex: i,
        physX: i % poolPagesPerAxis,
        physY: Math.floor(i / poolPagesPerAxis),
        allocated: false,
        key: "",
        lightId: -1,
        mip: 0,
        vx: 0,
        vy: 0,
        lastUsedFrame: -1,
        dirty: false,
        staticCached: false,
      });
    }

    const virtualMap = new Map<string, number>();
    let totalHits = 0;
    let totalAllocations = 0;
    let totalEvictions = 0;
    let totalInvalidations = 0;

    function findVictimSlot(): VSMPhysicalSlot {
      let oldest: VSMPhysicalSlot | null = null;
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (!s.allocated) return s;
        if (!oldest || s.lastUsedFrame < oldest.lastUsedFrame) {
          oldest = s;
        }
      }
      return oldest!;
    }

    function requestPage(lightId: number, mip: number, vx: number, vy: number, frameNumber: number): { slot: VSMPhysicalSlot; hit: boolean; evicted: boolean } {
      const cx = Math.max(0, Math.min(vPagesAxis - 1, vx | 0));
      const cy = Math.max(0, Math.min(vPagesAxis - 1, vy | 0));
      const key = pageKey(lightId, mip, cx, cy);
      const existingIdx = virtualMap.get(key);
      if (existingIdx !== undefined) {
        const slot = slots[existingIdx]!;
        slot.lastUsedFrame = frameNumber;
        const hit = !slot.dirty && slot.staticCached;
        if (hit) totalHits++;
        return { slot, hit, evicted: false };
      }

      const victim = findVictimSlot();
      const evicted = victim.allocated;
      if (evicted) {
        virtualMap.delete(victim.key);
        totalEvictions++;
      }
      victim.allocated = true;
      victim.key = key;
      victim.lightId = lightId;
      victim.mip = mip;
      victim.vx = cx;
      victim.vy = cy;
      victim.lastUsedFrame = frameNumber;
      victim.dirty = true;
      victim.staticCached = false;
      virtualMap.set(key, victim.physIndex);
      totalAllocations++;
      return { slot: victim, hit: false, evicted };
    }

    function invalidateAABB(aabb: VSMAABB, lights: VSMVirtualLight[]): number {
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

        for (let ix = 0; ix < 2; ix++) {
          for (let iy = 0; iy < 2; iy++) {
            for (let iz = 0; iz < 2; iz++) {
              const clip = projectWorldPoint(light.viewProj, xs[ix]!, ys[iy]!, zs[iz]!);
              if (clip[3] <= 1e-5) continue;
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
              if (!s.dirty) {
                s.dirty = true;
                s.staticCached = false;
                invalidated++;
                totalInvalidations++;
              }
            }
          }
        }
      }
      return invalidated;
    }

    function invalidateLight(lightId: number): number {
      let count = 0;
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (s.allocated && s.lightId === lightId && !s.dirty) {
          s.dirty = true;
          s.staticCached = false;
          count++;
          totalInvalidations++;
        }
      }
      return count;
    }

    function markClean(physIndices: number[], isStatic = true): void {
      for (let i = 0; i < physIndices.length; i++) {
        const s = slots[physIndices[i]!];
        if (!s || !s.allocated) continue;
        s.dirty = false;
        s.staticCached = isStatic;
      }
    }

    function getDirtySlots(): VSMPhysicalSlot[] {
      const out: VSMPhysicalSlot[] = [];
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (s.allocated && s.dirty) out.push(s);
      }
      return out;
    }

    function packPageTable(maxLights = VSM_MAX_LIGHTS): Uint32Array {
      const perLight = vPagesAxis * vPagesAxis;
      const out = new Uint32Array(maxLights * perLight);
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (!s.allocated || s.lightId < 0 || s.lightId >= maxLights) continue;
        let entry = PAGE_VALID_BIT | ((s.physY & 0xfff) << 12) | (s.physX & 0xfff);
        if (s.dirty) entry |= PAGE_DIRTY_BIT;
        if (s.staticCached) entry |= PAGE_STATIC_CACHED_BIT;
        out[s.lightId * perLight + s.vy * vPagesAxis + s.vx] = entry >>> 0;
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
        staticCached: s.staticCached,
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
      const lookups = totalHits + totalAllocations;
      return {
        poolSize: normPool,
        poolPagesPerAxis,
        totalPhysicalPages,
        virtualPagesPerAxis: vPagesAxis,
        allocatedPages: allocated,
        dirtyPages: dirty,
        cachedStaticPages: cached,
        totalHits,
        totalAllocations,
        totalEvictions,
        totalInvalidations,
        cacheHitRate: lookups > 0 ? totalHits / lookups : 0,
      };
    }

    return {
      requestPage,
      invalidateAABB,
      invalidateLight,
      markClean,
      getDirtySlots,
      packPageTable,
      translate,
      stats,
      clear: () => {
        virtualMap.clear();
        for (let i = 0; i < slots.length; i++) {
          const s = slots[i]!;
          s.allocated = false;
          s.key = "";
          s.dirty = false;
          s.staticCached = false;
          s.lastUsedFrame = -1;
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
    "};",
    "",
    "fn vsmTranslateAddress(pageTable: ptr<storage, array<u32>, read>, vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f) -> VSMTranslation {",
    "    var out: VSMTranslation;",
    "    out.valid = false;",
    "    out.poolUV = vec2f(0.0);",
    "    out.receiverDepth = 1.0;",
    "    out.pageEntry = 0u;",
    "    if (lightIdx >= vsm.dims.x) { return out; }",
    "    let light = vsm.lights[lightIdx];",
    "    let clip = light.viewProj * vec4f(worldPos, 1.0);",
    "    if (clip.w <= 1e-5) { return out; }",
    "    let ndc = clip.xyz / clip.w;",
    "    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);",
    "    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0 || ndc.z < 0.0 || ndc.z > 1.0) { return out; }",
    "    let vPages = vsm.dims.y;",
    "    let fPage = uv * f32(vPages);",
    "    let vCoord = min(vec2u(u32(fPage.x), u32(fPage.y)), vec2u(vPages - 1u));",
    "    let localUV = fract(fPage);",
    "    let tableIdx = lightIdx * vPages * vPages + vCoord.y * vPages + vCoord.x;",
    "    let entry = (*pageTable)[tableIdx];",
    "    out.pageEntry = entry;",
    "    if ((entry & VSM_VALID_BIT) == 0u) { return out; }",
    "    let physX = entry & 0xfffu;",
    "    let physY = (entry >> 12u) & 0xfffu;",
    "    let poolPages = f32(max(vsm.dims.z, 1u));",
    "    out.poolUV = (vec2f(f32(physX), f32(physY)) + localUV) / poolPages;",
    "    out.receiverDepth = clamp(ndc.z - light.params.x, 0.0, 1.0);",
    "    out.valid = true;",
    "    return out;",
    "}",
    "",
    "fn vsmSampleShadow(pageTable: ptr<storage, array<u32>, read>, poolTex: texture_depth_2d, samp: sampler_comparison, vsm: VSMUniforms, lightIdx: u32, worldPos: vec3f) -> f32 {",
    "    let tr = vsmTranslateAddress(pageTable, vsm, lightIdx, worldPos);",
    "    if (!tr.valid) { return 1.0; }",
    "    let poolTexel = 1.0 / f32(max(vsm.dims.z * vsm.dims.w, 1u));",
    "    let r = max(1.0, 1.0 + vsm.lights[lightIdx].params.y * 2.5);",
    "    let offs = array<vec2f, 4>(vec2f(0.85, 0.35), vec2f(-0.85, -0.35), vec2f(-0.35, 0.85), vec2f(0.35, -0.85));",
    "    var lit = 0.0;",
    "    for (var i = 0u; i < 4u; i = i + 1u) {",
    "        let suv = clamp(tr.poolUV + offs[i] * poolTexel * r, vec2f(0.0), vec2f(1.0));",
    "        lit = lit + textureSampleCompareLevel(poolTex, samp, suv, tr.receiverDepth);",
    "    }",
    "    return lit * 0.25;",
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
    "        let bitIdx = l * perLight + vy * vPages + vx;",
    "        atomicOr(&requestMask[bitIdx >> 5u], 1u << (bitIdx & 31u));",
    "    }",
    "}",
  ].join("\n");

  const WGSL_VSM_RASTER_WGSL = [
    "struct VSMTileUniform {",
    "    lightViewProj: mat4x4f,",
    "    tileRect: vec4f,", // x: minX, y: minY, z: scaleX, w: scaleY
    "};",
    "@group(0) @binding(0) var<uniform> tile: VSMTileUniform;",
    "@vertex fn vertexMain(@location(0) position: vec3f) -> @builtin(position) vec4f {",
    "    let clip = tile.lightViewProj * vec4f(position, 1.0);",
    "    return clip;",
    "}",
  ].join("\n");

  function createVSMController(resources: any, opts?: VSMCreateOptions): VSMController {
    const resolveDevice = (): any =>
      typeof resources === "function" ? resources().device : (resources && resources.device) || resources;
    const labelPrefix = (opts && opts.labelPrefix) || "gosx-vsm-";
    const poolSize = normalizePoolSize(opts && opts.physicalPoolSize);
    const virtualPagesPerAxis = Math.max(4, (opts && opts.virtualPagesPerAxis) || VSM_VIRTUAL_PAGES_PER_AXIS);
    const maxLights = Math.min(VSM_MAX_LIGHTS, Math.max(1, (opts && opts.maxLights) || VSM_MAX_LIGHTS));
    const alloc = createVSMPageAllocator(poolSize, virtualPagesPerAxis);

    let disposed = false;
    let poolTex: any = null;
    let poolView: any = null;
    let pageTableBuf: any = null;
    let requestMaskBuf: any = null;
    let uniformBuf: any = null;
    let tileUniformBuf: any = null;
    let markLayout: any = null;
    let markPipeline: any = null;
    let rasterLayout: any = null;
    let rasterPipeline: any = null;
    let dirtyTilesRendered = 0;

    function prepare(): boolean {
      if (disposed) return false;
      const device = resolveDevice();
      if (!device) return false;

      if (!poolTex) {
        poolTex = device.createTexture({
          label: labelPrefix + "physical-pool",
          size: { width: poolSize, height: poolSize, depthOrArrayLayers: 1 },
          format: "depth32float",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        poolView = poolTex.createView();
      }
      const tableBytes = maxLights * virtualPagesPerAxis * virtualPagesPerAxis * 4;
      if (!pageTableBuf) {
        pageTableBuf = device.createBuffer({
          label: labelPrefix + "page-table",
          size: tableBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
      }
      if (!requestMaskBuf) {
        requestMaskBuf = device.createBuffer({
          label: labelPrefix + "request-mask",
          size: Math.max(64, Math.ceil(tableBytes / 32)),
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        });
      }
      if (!uniformBuf) {
        // invViewProj(64) + dims(16) + 16 * VSMLight(80) = 1360 bytes -> 1408 aligned
        uniformBuf = device.createBuffer({
          label: labelPrefix + "uniforms",
          size: 1408,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
      if (!tileUniformBuf) {
        tileUniformBuf = device.createBuffer({
          label: labelPrefix + "tile-uniform",
          size: 80,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }

      if (!markLayout && typeof device.createComputePipeline === "function") {
        markLayout = device.createBindGroupLayout({
          label: labelPrefix + "mark-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          ],
        });
        const mod = device.createShaderModule({ label: labelPrefix + "mark-wgsl", code: WGSL_VSM_MARK_PAGES_CS });
        markPipeline = device.createComputePipeline({
          label: labelPrefix + "mark-pipe",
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
        rasterPipeline = device.createRenderPipeline({
          label: labelPrefix + "raster-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [rasterLayout] }),
          vertex: {
            module: mod,
            entryPoint: "vertexMain",
            buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }],
          },
          primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
          depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
        });
      }

      return true;
    }

    function writeUniforms(invViewProj: ArrayLike<number>, lights: VSMVirtualLight[]): void {
      const device = resolveDevice();
      if (!device || !uniformBuf) return;
      const buf = new ArrayBuffer(1408);
      const f32 = new Float32Array(buf);
      const u32 = new Uint32Array(buf);
      for (let i = 0; i < 16; i++) {
        f32[i] = invViewProj[i] ?? (i % 5 === 0 ? 1 : 0);
      }
      const lCount = Math.min(maxLights, lights.length);
      const poolPagesPerAxis = Math.floor(poolSize / VSM_PAGE_SIZE);
      u32[16] = lCount >>> 0;
      u32[17] = virtualPagesPerAxis >>> 0;
      u32[18] = poolPagesPerAxis >>> 0;
      u32[19] = VSM_PAGE_SIZE >>> 0;
      for (let i = 0; i < lCount; i++) {
        const l = lights[i]!;
        const base = 20 + i * 20;
        for (let k = 0; k < 16; k++) {
          f32[base + k] = l.viewProj[k] ?? (k % 5 === 0 ? 1 : 0);
        }
        f32[base + 16] = l.bias !== undefined ? l.bias : 0.001;
        f32[base + 17] = l.softness !== undefined ? l.softness : 1.0;
        f32[base + 18] = l.splitFar !== undefined ? l.splitFar : 100.0;
        f32[base + 19] = l.lightId;
      }
      device.queue.writeBuffer(uniformBuf, 0, buf);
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
      void inlineTiming;
      const bg = device.createBindGroup({
        label: labelPrefix + "mark-bg",
        layout: markLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: depthView },
          { binding: 2, resource: { buffer: requestMaskBuf } },
        ],
      });
      const pass = encoder.beginComputePass({ label: labelPrefix + "mark-pages" });
      pass.setPipeline(markPipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(Math.max(1, width) / 8), Math.ceil(Math.max(1, height) / 8), 1);
      pass.end();
      return true;
    }

    function allocateAndInvalidate(
      requests: VSMPageRequest[],
      movedAABBs: VSMAABB[],
      lights: VSMVirtualLight[],
      frameNumber: number
    ) {
      let invalidatedCount = 0;
      for (let i = 0; i < movedAABBs.length; i++) {
        invalidatedCount += alloc.invalidateAABB(movedAABBs[i]!, lights);
      }
      let cacheHits = 0;
      let allocations = 0;
      let evictions = 0;
      for (let i = 0; i < requests.length; i++) {
        const req = requests[i]!;
        const res = alloc.requestPage(req.lightId, req.mip || 0, req.vx, req.vy, frameNumber);
        if (res.hit) cacheHits++;
        else allocations++;
        if (res.evicted) evictions++;
      }
      const dirtyPages = alloc.getDirtySlots();
      const device = resolveDevice();
      if (device && pageTableBuf) {
        const packed = alloc.packPageTable(maxLights);
        device.queue.writeBuffer(pageTableBuf, 0, packed);
      }
      return { dirtyPages, cacheHits, allocations, evictions, invalidatedCount };
    }

    function renderDirtyPages(
      encoder: any,
      dirtyPages: VSMPhysicalSlot[],
      lights: VSMVirtualLight[],
      drawTileCasters?: (pass: any, slot: VSMPhysicalSlot, light: VSMVirtualLight) => void
    ): number {
      if (disposed || !encoder || !dirtyPages.length) return 0;
      if (!prepare() || !poolView) return 0;
      const device = resolveDevice();
      const lightById = new Map<number, VSMVirtualLight>();
      for (let i = 0; i < lights.length; i++) lightById.set(lights[i]!.lightId, lights[i]!);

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
      if (rasterPipeline) pass.setPipeline(rasterPipeline);

      for (let i = 0; i < dirtyPages.length; i++) {
        const slot = dirtyPages[i]!;
        const light = lightById.get(slot.lightId);
        if (!light) continue;
        const px = slot.physX * VSM_PAGE_SIZE;
        const py = slot.physY * VSM_PAGE_SIZE;
        if (typeof pass.setViewport === "function") pass.setViewport(px, py, VSM_PAGE_SIZE, VSM_PAGE_SIZE, 0, 1);
        if (typeof pass.setScissorRect === "function") pass.setScissorRect(px, py, VSM_PAGE_SIZE, VSM_PAGE_SIZE);

        const tileData = new Float32Array(20);
        for (let k = 0; k < 16; k++) tileData[k] = light.viewProj[k] ?? (k % 5 === 0 ? 1 : 0);
        tileData[16] = slot.vx / virtualPagesPerAxis;
        tileData[17] = slot.vy / virtualPagesPerAxis;
        tileData[18] = 1 / virtualPagesPerAxis;
        tileData[19] = 1 / virtualPagesPerAxis;
        device.queue.writeBuffer(tileUniformBuf, 0, tileData);

        if (rasterLayout) {
          pass.setBindGroup(
            0,
            device.createBindGroup({
              label: labelPrefix + "tile-bg",
              layout: rasterLayout,
              entries: [{ binding: 0, resource: { buffer: tileUniformBuf } }],
            })
          );
        }
        if (drawTileCasters) drawTileCasters(pass, slot, light);
        renderedIndices.push(slot.physIndex);
        dirtyTilesRendered++;
      }
      pass.end();

      alloc.markClean(renderedIndices, true);
      if (device && pageTableBuf) {
        device.queue.writeBuffer(pageTableBuf, 0, alloc.packPageTable(maxLights));
      }
      return renderedIndices.length;
    }

    return {
      prepare,
      allocator: () => alloc,
      markPages,
      allocateAndInvalidate,
      renderDirtyPages,
      translateVirtualToPhysical: (lightId: number, virtualU: number, virtualV: number, mip = 0) =>
        alloc.translate(lightId, virtualU, virtualV, mip),
      pageTableBuffer: () => pageTableBuf,
      physicalPoolView: () => poolView,
      uniformBuffer: () => uniformBuf,
      stats: () => ({
        ...alloc.stats(),
        dirtyTilesRendered,
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (poolTex && typeof poolTex.destroy === "function") poolTex.destroy();
        if (pageTableBuf && typeof pageTableBuf.destroy === "function") pageTableBuf.destroy();
        if (requestMaskBuf && typeof requestMaskBuf.destroy === "function") requestMaskBuf.destroy();
        if (uniformBuf && typeof uniformBuf.destroy === "function") uniformBuf.destroy();
        if (tileUniformBuf && typeof tileUniformBuf.destroy === "function") tileUniformBuf.destroy();
        poolTex = poolView = pageTableBuf = requestMaskBuf = uniformBuf = tileUniformBuf = null;
        alloc.clear();
      },
      isDisposed: () => disposed,
    };
  }

  (window as any).__gosx_scene3d_vsm_wgpu_api = {
    VSM_PAGE_SIZE,
    VSM_VIRTUAL_PAGES_PER_AXIS,
    VSM_DEFAULT_POOL_SIZE,
    VSM_MAX_LIGHTS,
    PAGE_VALID_BIT,
    PAGE_DIRTY_BIT,
    PAGE_STATIC_CACHED_BIT,
    WGSL_VSM_TRANSLATE_WGSL,
    WGSL_VSM_MARK_PAGES_CS,
    WGSL_VSM_RASTER_WGSL,
    createVSMPageAllocator,
    createVSMController,
  };
})();
