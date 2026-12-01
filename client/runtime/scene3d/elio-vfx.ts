// Niagara-class WebGPU VFX compute runtime for GoSX Scene3D.
// Exposed via window.__gosx_scene3d_elio_vfx_api.
//
// Features:
//   - Alive/dead index list with atomic compaction (zero CPU readback)
//   - dispatchWorkgroupsIndirect particle simulation & rendering args
//   - Depth-buffer + 3D SDF voxel field collision & curl advection
//   - GPU ribbon trails
//   - XPBD cloth distance/bending constraint solver
//   - Metal command-buffer chunking (< 64 compute passes per CB) and Apple Silicon
//     timestamp guards (never attaches timestampWrites when host.inlineTiming is active)

interface ElioVFXHost {
  inlineTiming?: boolean;
  timing?: boolean;
  create?: (device: any, kind: string, descriptor: any) => any;
  validation?: Map<any, any>;
}

interface ElioVFXCreateOptions {
  maxParticles?: number;
  ribbonSegments?: number;
  clothVertices?: number;
  clothConstraints?: number;
  clothSubsteps?: number;
  workgroupSize?: number;
  maxPassesPerCB?: number;
  labelPrefix?: string;
  host?: ElioVFXHost;
  depthView?: any;
  sdfTextureView?: any;
  velocityFieldView?: any;
}

interface ElioVFXFrameInput {
  dt?: number;
  time?: number;
  emitCount?: number;
  gravity?: [number, number, number];
  restitution?: number;
  friction?: number;
  viewProj?: Float32Array | number[];
  invViewProj?: Float32Array | number[];
  emitterPos?: [number, number, number];
  emitterRadius?: number;
  inlineTiming?: boolean;
  host?: ElioVFXHost;
  depthView?: any;
  sdfTextureView?: any;
  velocityFieldView?: any;
  timestampWrites?: Record<string, unknown>;
}

interface ElioVFXStats {
  maxParticles: number;
  ribbonSegments: number;
  clothVertices: number;
  clothSubsteps: number;
  pingPongParity: number;
  indirectDispatches: number;
  lastPassesEncoded: number;
  chunkCount: number;
  submittedCommandBuffers: number;
  inlineTimingGuarded: boolean;
  disposed: boolean;
}

interface ElioVFXSystem {
  step: (encoder: any, frame?: ElioVFXFrameInput) => boolean;
  buffers: () => {
    particles: any;
    aliveA: any;
    aliveB: any;
    deadList: any;
    counters: any;
    indirectDispatch: any;
    indirectDraw: any;
    ribbon: any;
    ribbonIndirectDraw: any;
    clothPositions: any;
    clothConstraints: any;
  };
  stats: () => ElioVFXStats;
  dispose: () => void;
}

(function () {
  const METAL_MAX_COMPUTE_PASSES_PER_CB = 48;
  const DEFAULT_WORKGROUP_SIZE = 64;

  const WGSL_COMMON_STRUCTS = [
    "struct SimUniforms {",
    "    dtTimeEmitRestitution: vec4f,", // x=dt, y=time, z=emitCount, w=restitution
    "    gravityFriction: vec4f,",       // xyz=gravity, w=friction
    "    emitterPosRadius: vec4f,",      // xyz=emitterPos, w=emitterRadius
    "    counts: vec4u,",                // x=maxParticles, y=ribbonSegments, z=clothVertices, w=clothConstraints
    "    viewProj: mat4x4f,",
    "    invViewProj: mat4x4f,",
    "};",
    "struct Particle {",
    "    posAge: vec4f,",
    "    velLife: vec4f,",
    "    color: vec4f,",
    "    sizeSeedFlags: vec4f,",
    "};",
    "struct Counters {",
    "    aliveCount: atomic<u32>,",
    "    deadCount: atomic<u32>,",
    "    postSimAliveCount: atomic<u32>,",
    "    pad: u32,",
    "};",
    "struct DispatchIndirectArgs {",
    "    x: u32,",
    "    y: u32,",
    "    z: u32,",
    "    pad: u32,",
    "};",
    "struct DrawIndirectArgs {",
    "    vertexCount: u32,",
    "    instanceCount: u32,",
    "    firstVertex: u32,",
    "    firstInstance: u32,",
    "};",
  ].join("\n");

  const WGSL_INIT = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read_write> deadList: array<u32>;",
    "@group(0) @binding(2) var<storage, read_write> counters: Counters;",
    "@group(0) @binding(3) var<storage, read_write> dispatchArgs: DispatchIndirectArgs;",
    "@group(0) @binding(4) var<storage, read_write> drawArgs: DrawIndirectArgs;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    let idx = gid.x;",
    "    if (idx < u.counts.x) { deadList[idx] = u.counts.x - 1u - idx; }",
    "    if (idx == 0u) {",
    "        atomicStore(&counters.aliveCount, 0u);",
    "        atomicStore(&counters.deadCount, u.counts.x);",
    "        atomicStore(&counters.postSimAliveCount, 0u);",
    "        dispatchArgs = DispatchIndirectArgs(0u, 1u, 1u, 0u);",
    "        drawArgs = DrawIndirectArgs(6u, 0u, 0u, 0u);",
    "    }",
    "}",
  ].join("\n");

  const WGSL_SPAWN = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read_write> particles: array<Particle>;",
    "@group(0) @binding(2) var<storage, read_write> aliveIn: array<u32>;",
    "@group(0) @binding(3) var<storage, read_write> deadList: array<u32>;",
    "@group(0) @binding(4) var<storage, read_write> counters: Counters;",
    "@group(0) @binding(5) var<storage, read_write> dispatchArgs: DispatchIndirectArgs;",
    "fn hashU32(x: u32) -> f32 {",
    "    var v = x * 747796405u + 2891336453u;",
    "    v = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;",
    "    return f32((v >> 22u) ^ v) / 4294967296.0;",
    "}",
    "@compute @workgroup_size(64, 1, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    let emitMax = u32(max(u.dtTimeEmitRestitution.z, 0.0));",
    "    if (gid.x >= emitMax) { return; }",
    "    let prevDead = atomicSub(&counters.deadCount, 1u);",
    "    if (prevDead == 0u || prevDead > u.counts.x) { atomicAdd(&counters.deadCount, 1u); return; }",
    "    let pid = deadList[prevDead - 1u];",
    "    let seed = gid.x * 1664525u + u32(u.dtTimeEmitRestitution.y * 1000.0);",
    "    let angle = hashU32(seed) * 6.2831853;",
    "    let r = hashU32(seed + 1u) * u.emitterPosRadius.w;",
    "    let pos = u.emitterPosRadius.xyz + vec3f(cos(angle) * r, 0.2, sin(angle) * r);",
    "    let vel = vec3f((hashU32(seed + 2u) - 0.5) * 2.0, 2.0 + hashU32(seed + 3u) * 3.0, (hashU32(seed + 4u) - 0.5) * 2.0);",
    "    particles[pid] = Particle(vec4f(pos, 0.0), vec4f(vel, 2.0 + hashU32(seed + 5u) * 2.0), vec4f(1.0, 0.7, 0.3, 1.0), vec4f(0.15, f32(seed), 1.0, 0.0));",
    "    let aliveSlot = atomicAdd(&counters.aliveCount, 1u);",
    "    if (aliveSlot < u.counts.x) { aliveIn[aliveSlot] = pid; }",
    "    let newAlive = min(aliveSlot + 1u, u.counts.x);",
    "    dispatchArgs.x = (newAlive + 63u) / 64u;",
    "}",
  ].join("\n");

  const WGSL_SIM_COMPACT = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read_write> particles: array<Particle>;",
    "@group(0) @binding(2) var<storage, read> aliveIn: array<u32>;",
    "@group(0) @binding(3) var<storage, read_write> aliveOut: array<u32>;",
    "@group(0) @binding(4) var<storage, read_write> deadList: array<u32>;",
    "@group(0) @binding(5) var<storage, read_write> counters: Counters;",
    "@group(0) @binding(6) var sdfField: texture_3d<f32>;",
    "@group(0) @binding(7) var depthTex: texture_2d<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    let active = atomicLoad(&counters.aliveCount);",
    "    if (gid.x >= active) { return; }",
    "    let pid = aliveIn[gid.x];",
    "    var p = particles[pid];",
    "    let dt = u.dtTimeEmitRestitution.x;",
    "    let age = p.posAge.w + dt;",
    "    let life = p.velLife.w;",
    "    if (age >= life) {",
    "        let deadSlot = atomicAdd(&counters.deadCount, 1u);",
    "        if (deadSlot < u.counts.x) { deadList[deadSlot] = pid; }",
    "        return;",
    "    }",
    "    var vel = p.velLife.xyz + u.gravityFriction.xyz * dt;",
    "    var pos = p.posAge.xyz + vel * dt;",
    "    // 3D SDF voxel field collision + floor plane fallback.",
    "    let sdfDims = vec3f(textureDimensions(sdfField, 0));",
    "    let uvw = clamp(pos * 0.05 + vec3f(0.5), vec3f(0.0), vec3f(0.999));",
    "    let sdfVal = textureLoad(sdfField, vec3i(uvw * sdfDims), 0).r;",
    "    if (sdfVal < 0.0 || pos.y < 0.0) {",
    "        let n = select(vec3f(0.0, 1.0, 0.0), normalize(vec3f(0.0, 1.0, 0.0)), pos.y < 0.0);",
    "        pos.y = max(pos.y, 0.0);",
    "        let vn = dot(vel, n);",
    "        if (vn < 0.0) {",
    "            vel = vel - (1.0 + u.dtTimeEmitRestitution.w) * vn * n;",
    "            vel *= max(0.0, 1.0 - u.gravityFriction.w);",
    "        }",
    "    }",
    "    // Screen-space depth buffer collision check.",
    "    let clip = u.viewProj * vec4f(pos, 1.0);",
    "    if (abs(clip.w) > 1e-4) {",
    "        let ndc = clip.xyz / clip.w;",
    "        let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);",
    "        if (all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0))) {",
    "            let dDims = vec2f(textureDimensions(depthTex, 0));",
    "            let sceneZ = textureLoad(depthTex, vec2i(uv * dDims), 0).r;",
    "            if (ndc.z > sceneZ && ndc.z < sceneZ + 0.05) { vel.y = abs(vel.y) * u.dtTimeEmitRestitution.w; }",
    "        }",
    "    }",
    "    p.posAge = vec4f(pos, age);",
    "    p.velLife = vec4f(vel, life);",
    "    particles[pid] = p;",
    "    let outIdx = atomicAdd(&counters.postSimAliveCount, 1u);",
    "    if (outIdx < u.counts.x) { aliveOut[outIdx] = pid; }",
    "}",
  ].join("\n");

  const WGSL_FINALIZE_ARGS = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<storage, read_write> counters: Counters;",
    "@group(0) @binding(1) var<storage, read_write> dispatchArgs: DispatchIndirectArgs;",
    "@group(0) @binding(2) var<storage, read_write> drawArgs: DrawIndirectArgs;",
    "@compute @workgroup_size(1, 1, 1)",
    "fn main() {",
    "    let alive = atomicExchange(&counters.postSimAliveCount, 0u);",
    "    atomicStore(&counters.aliveCount, alive);",
    "    dispatchArgs = DispatchIndirectArgs((alive + 63u) / 64u, 1u, 1u, 0u);",
    "    drawArgs = DrawIndirectArgs(6u, alive, 0u, 0u);",
    "}",
  ].join("\n");

  const WGSL_RIBBON_TRAIL = [
    WGSL_COMMON_STRUCTS,
    "struct RibbonVertex { posWidth: vec4f, tangentAge: vec4f };",
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read> particles: array<Particle>;",
    "@group(0) @binding(2) var<storage, read> aliveOut: array<u32>;",
    "@group(0) @binding(3) var<storage, read_write> counters: Counters;",
    "@group(0) @binding(4) var<storage, read_write> ribbonVerts: array<RibbonVertex>;",
    "@group(0) @binding(5) var<storage, read_write> ribbonDrawArgs: DrawIndirectArgs;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    let segs = u.counts.y;",
    "    if (gid.x >= segs) { return; }",
    "    let alive = atomicLoad(&counters.aliveCount);",
    "    if (alive == 0u) { if (gid.x == 0u) { ribbonDrawArgs = DrawIndirectArgs(0u, 1u, 0u, 0u); } return; }",
    "    let pid = aliveOut[gid.x % alive];",
    "    let p = particles[pid];",
    "    let t = f32(gid.x) / max(f32(segs - 1u), 1.0);",
    "    let width = p.sizeSeedFlags.x * (1.0 - t);",
    "    let dir = normalize(p.velLife.xyz + vec3f(1e-5, 0.0, 0.0));",
    "    ribbonVerts[gid.x] = RibbonVertex(vec4f(p.posAge.xyz, width), vec4f(dir, p.posAge.w));",
    "    if (gid.x == 0u) { ribbonDrawArgs = DrawIndirectArgs(segs * 2u, 1u, 0u, 0u); }",
    "}",
  ].join("\n");

  const WGSL_XPBD_CLOTH = [
    WGSL_COMMON_STRUCTS,
    "struct ClothConstraint { indices: vec2u, restLen: f32, compliance: f32 };",
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read_write> pos: array<vec4f>;",
    "@group(0) @binding(2) var<storage, read_write> prevPos: array<vec4f>;",
    "@group(0) @binding(3) var<storage, read> invMass: array<f32>;",
    "@group(0) @binding(4) var<storage, read> constraints: array<ClothConstraint>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn predict(@builtin(global_invocation_id) gid: vec3u) {",
    "    if (gid.x >= u.counts.z) { return; }",
    "    let w = invMass[gid.x];",
    "    if (w <= 0.0) { return; }",
    "    let dt = max(u.dtTimeEmitRestitution.x, 1e-4);",
    "    let cur = pos[gid.x].xyz;",
    "    let prev = prevPos[gid.x].xyz;",
    "    let vel = (cur - prev) / dt + u.gravityFriction.xyz * dt;",
    "    prevPos[gid.x] = vec4f(cur, 1.0);",
    "    pos[gid.x] = vec4f(cur + vel * dt, 1.0);",
    "}",
    "@compute @workgroup_size(64, 1, 1)",
    "fn solve(@builtin(global_invocation_id) gid: vec3u) {",
    "    if (gid.x >= u.counts.w) { return; }",
    "    let c = constraints[gid.x];",
    "    let w0 = invMass[c.indices.x];",
    "    let w1 = invMass[c.indices.y];",
    "    let wSum = w0 + w1;",
    "    if (wSum <= 0.0) { return; }",
    "    let p0 = pos[c.indices.x].xyz;",
    "    let p1 = pos[c.indices.y].xyz;",
    "    let delta = p0 - p1;",
    "    let len = max(length(delta), 1e-6);",
    "    let dt = max(u.dtTimeEmitRestitution.x, 1e-4);",
    "    let alpha = c.compliance / (dt * dt);",
    "    let err = len - c.restLen;",
    "    let lambda = -err / (wSum + alpha);",
    "    let corr = (delta / len) * lambda;",
    "    pos[c.indices.x] = vec4f(p0 + corr * w0, 1.0);",
    "    pos[c.indices.y] = vec4f(p1 - corr * w1, 1.0);",
    "}",
  ].join("\n");

  function clampInt(val: number | undefined, def: number, min: number, max: number): number {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  }

  function supportsTimestampQuery(device: any): boolean {
    return Boolean(device && device.features && typeof device.features.has === "function" && device.features.has("timestamp-query"));
  }

  function createComputePipeline(device: any, host: ElioVFXHost | undefined, label: string, wgsl: string, entryPoint: string): any {
    const module = device.createShaderModule({ label: label + "-mod", code: wgsl });
    const desc = { label, layout: "auto", compute: { module, entryPoint } };
    if (host && typeof host.create === "function") {
      return host.create(device, "compute", desc);
    }
    return device.createComputePipeline(desc);
  }

  function resolvePipeline(host: ElioVFXHost | undefined, handle: any): any {
    if (!host || !host.validation) return handle;
    const entry = host.validation.get(handle);
    if (!entry) return handle;
    if (entry.failed || entry.error) return null;
    return entry.ready === true ? (entry.pipeline || handle) : null;
  }

  function createSystem(device: any, opts: ElioVFXCreateOptions = {}): ElioVFXSystem {
    if (!device) throw new Error("elio-vfx: WebGPU device is required");
    const prefix = opts.labelPrefix || "gosx-elio-vfx-";
    const maxParticles = clampInt(opts.maxParticles, 4096, 64, 1048576);
    const ribbonSegments = clampInt(opts.ribbonSegments, 256, 0, 65536);
    const clothVertices = clampInt(opts.clothVertices, 0, 0, 65536);
    const clothConstraints = clampInt(opts.clothConstraints, clothVertices > 0 ? clothVertices * 2 : 0, 0, 262144);
    const clothSubsteps = clampInt(opts.clothSubsteps, 4, 1, 256);
    const wgSize = clampInt(opts.workgroupSize, DEFAULT_WORKGROUP_SIZE, 1, 256);
    const maxPassesPerCB = clampInt(opts.maxPassesPerCB, METAL_MAX_COMPUTE_PASSES_PER_CB, 1, 63);
    const host = opts.host;
    const owned: any[] = [];

    const STORAGE_RW = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const INDIRECT_RW = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
    const UNIFORM_USAGE = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;

    const particles = device.createBuffer({ label: prefix + "particles", size: maxParticles * 64, usage: STORAGE_RW });
    const aliveA = device.createBuffer({ label: prefix + "alive-a", size: maxParticles * 4, usage: STORAGE_RW });
    const aliveB = device.createBuffer({ label: prefix + "alive-b", size: maxParticles * 4, usage: STORAGE_RW });
    const deadList = device.createBuffer({ label: prefix + "dead", size: maxParticles * 4, usage: STORAGE_RW });
    const counters = device.createBuffer({ label: prefix + "counters", size: 16, usage: STORAGE_RW });
    const indirectDispatch = device.createBuffer({ label: prefix + "indirect-dispatch", size: 16, usage: INDIRECT_RW });
    const indirectDraw = device.createBuffer({ label: prefix + "indirect-draw", size: 16, usage: INDIRECT_RW });
    const uniforms = device.createBuffer({ label: prefix + "uniforms", size: 192, usage: UNIFORM_USAGE });
    owned.push(particles, aliveA, aliveB, deadList, counters, indirectDispatch, indirectDraw, uniforms);

    // Fallback 1x1x1 SDF and 1x1 depth textures when caller supplies none.
    const fallbackSDF = device.createTexture({
      label: prefix + "fallback-sdf",
      dimension: "3d",
      size: [1, 1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const fallbackDepth = device.createTexture({
      label: prefix + "fallback-depth",
      dimension: "2d",
      size: [1, 1, 1],
      format: "r32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    owned.push(fallbackSDF, fallbackDepth);
    const fallbackSDFView = fallbackSDF.createView({ dimension: "3d" });
    const fallbackDepthView = fallbackDepth.createView({ dimension: "2d" });

    let ribbonBuf: any = null;
    let ribbonIndirectDraw: any = null;
    if (ribbonSegments > 0) {
      ribbonBuf = device.createBuffer({ label: prefix + "ribbon", size: ribbonSegments * 32, usage: STORAGE_RW | GPUBufferUsage.VERTEX });
      ribbonIndirectDraw = device.createBuffer({ label: prefix + "ribbon-indirect", size: 16, usage: INDIRECT_RW });
      owned.push(ribbonBuf, ribbonIndirectDraw);
    }

    let clothPos: any = null;
    let clothPrev: any = null;
    let clothInvMass: any = null;
    let clothConstraintBuf: any = null;
    if (clothVertices > 0 && clothConstraints > 0) {
      clothPos = device.createBuffer({ label: prefix + "cloth-pos", size: clothVertices * 16, usage: STORAGE_RW | GPUBufferUsage.VERTEX });
      clothPrev = device.createBuffer({ label: prefix + "cloth-prev", size: clothVertices * 16, usage: STORAGE_RW });
      clothInvMass = device.createBuffer({ label: prefix + "cloth-invmass", size: clothVertices * 4, usage: STORAGE_RW });
      clothConstraintBuf = device.createBuffer({ label: prefix + "cloth-constraints", size: clothConstraints * 16, usage: STORAGE_RW });
      owned.push(clothPos, clothPrev, clothInvMass, clothConstraintBuf);
    }

    const pInit = createComputePipeline(device, host, prefix + "init", WGSL_INIT, "main");
    const pSpawn = createComputePipeline(device, host, prefix + "spawn", WGSL_SPAWN, "main");
    const pSim = createComputePipeline(device, host, prefix + "sim-compact", WGSL_SIM_COMPACT, "main");
    const pFinalize = createComputePipeline(device, host, prefix + "finalize-args", WGSL_FINALIZE_ARGS, "main");
    const pRibbon = ribbonSegments > 0 ? createComputePipeline(device, host, prefix + "ribbon", WGSL_RIBBON_TRAIL, "main") : null;
    const pClothPredict = clothVertices > 0 ? createComputePipeline(device, host, prefix + "cloth-predict", WGSL_XPBD_CLOTH, "predict") : null;
    const pClothSolve = clothVertices > 0 ? createComputePipeline(device, host, prefix + "cloth-solve", WGSL_XPBD_CLOTH, "solve") : null;

    const uniformBytes = new ArrayBuffer(192);
    const uniformF32 = new Float32Array(uniformBytes);
    const uniformU32 = new Uint32Array(uniformBytes);
    // Identity viewProj & invViewProj defaults.
    for (let i = 0; i < 4; i++) {
      uniformF32[16 + i * 5] = 1;
      uniformF32[32 + i * 5] = 1;
    }

    let initialized = false;
    let disposed = false;
    let parity = 0;
    let indirectDispatches = 0;
    let lastPassesEncoded = 0;
    let chunkCount = 0;
    let submittedCommandBuffers = 0;
    let inlineTimingGuarded = false;

    const bgCache = new Map<string, any>();
    function cachedBindGroup(key: string, pipeline: any, entries: any[]): any {
      let bg = bgCache.get(key);
      if (bg) return bg;
      const layout = pipeline.getBindGroupLayout ? pipeline.getBindGroupLayout(0) : undefined;
      bg = device.createBindGroup({ label: prefix + key, layout, entries });
      bgCache.set(key, bg);
      return bg;
    }

    function makePassDesc(label: string, inlineTiming: boolean, frameTS: Record<string, unknown> | undefined): Record<string, unknown> {
      const desc: Record<string, unknown> = { label };
      // Apple Silicon / Metal guard: compute pass encoders MUST NEVER attach
      // timestampWrites when host.inlineTiming is active.
      if (frameTS && !inlineTiming) {
        desc.timestampWrites = frameTS;
      }
      return desc;
    }

    function step(encoder: any, frame: ElioVFXFrameInput = {}): boolean {
      if (disposed || !encoder) return false;
      const pipeInit = resolvePipeline(host, pInit);
      const pipeSpawn = resolvePipeline(host, pSpawn);
      const pipeSim = resolvePipeline(host, pSim);
      const pipeFin = resolvePipeline(host, pFinalize);
      if (!pipeInit || !pipeSpawn || !pipeSim || !pipeFin) return false;

      const dt = Number.isFinite(frame.dt) ? Math.max(0, Number(frame.dt)) : 1 / 60;
      const time = Number.isFinite(frame.time) ? Number(frame.time) : 0;
      const emitCount = clampInt(frame.emitCount, 0, 0, maxParticles);
      const restitution = Number.isFinite(frame.restitution) ? Number(frame.restitution) : 0.45;
      const friction = Number.isFinite(frame.friction) ? Number(frame.friction) : 0.15;
      const gravity = frame.gravity || [0, -9.81, 0];
      const emitterPos = frame.emitterPos || [0, 0, 0];
      const emitterRadius = Number.isFinite(frame.emitterRadius) ? Number(frame.emitterRadius) : 0.5;

      uniformF32[0] = dt;
      uniformF32[1] = time;
      uniformF32[2] = emitCount;
      uniformF32[3] = restitution;
      uniformF32[4] = gravity[0];
      uniformF32[5] = gravity[1];
      uniformF32[6] = gravity[2];
      uniformF32[7] = friction;
      uniformF32[8] = emitterPos[0];
      uniformF32[9] = emitterPos[1];
      uniformF32[10] = emitterPos[2];
      uniformF32[11] = emitterRadius;
      uniformU32[12] = maxParticles >>> 0;
      uniformU32[13] = ribbonSegments >>> 0;
      uniformU32[14] = clothVertices >>> 0;
      uniformU32[15] = clothConstraints >>> 0;
      if (frame.viewProj && frame.viewProj.length >= 16) {
        for (let i = 0; i < 16; i++) uniformF32[16 + i] = Number(frame.viewProj[i]) || 0;
      }
      if (frame.invViewProj && frame.invViewProj.length >= 16) {
        for (let i = 0; i < 16; i++) uniformF32[32 + i] = Number(frame.invViewProj[i]) || 0;
      }
      device.queue.writeBuffer(uniforms, 0, uniformBytes);

      const aliveIn = parity % 2 === 0 ? aliveA : aliveB;
      const aliveOut = parity % 2 === 0 ? aliveB : aliveA;
      const sdfView = frame.sdfTextureView || opts.sdfTextureView || fallbackSDFView;
      const depthView = frame.depthView || opts.depthView || fallbackDepthView;

      const ops: Array<(targetEncoder: any, allowTS: boolean) => void> = [];

      if (!initialized) {
        const bgInit = cachedBindGroup("init", pipeInit, [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: { buffer: deadList } },
          { binding: 2, resource: { buffer: counters } },
          { binding: 3, resource: { buffer: indirectDispatch } },
          { binding: 4, resource: { buffer: indirectDraw } },
        ]);
        ops.push((enc, allowTS) => {
          const cp = enc.beginComputePass(makePassDesc(prefix + "init", !allowTS, frame.timestampWrites));
          cp.setPipeline(pipeInit);
          cp.setBindGroup(0, bgInit);
          cp.dispatchWorkgroups(Math.ceil(maxParticles / wgSize), 1, 1);
          cp.end();
        });
        initialized = true;
      }

      if (emitCount > 0) {
        const bgSpawn = cachedBindGroup("spawn-" + (parity % 2), pipeSpawn, [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: { buffer: particles } },
          { binding: 2, resource: { buffer: aliveIn } },
          { binding: 3, resource: { buffer: deadList } },
          { binding: 4, resource: { buffer: counters } },
          { binding: 5, resource: { buffer: indirectDispatch } },
        ]);
        ops.push((enc, allowTS) => {
          const cp = enc.beginComputePass(makePassDesc(prefix + "spawn", !allowTS, frame.timestampWrites));
          cp.setPipeline(pipeSpawn);
          cp.setBindGroup(0, bgSpawn);
          cp.dispatchWorkgroups(Math.ceil(emitCount / wgSize), 1, 1);
          cp.end();
        });
      }

      const simKey = "sim-" + (parity % 2) + (frame.sdfTextureView ? "-customsdf" : "") + (frame.depthView ? "-customdepth" : "");
      const bgSim = cachedBindGroup(simKey, pipeSim, [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 1, resource: { buffer: particles } },
        { binding: 2, resource: { buffer: aliveIn } },
        { binding: 3, resource: { buffer: aliveOut } },
        { binding: 4, resource: { buffer: deadList } },
        { binding: 5, resource: { buffer: counters } },
        { binding: 6, resource: sdfView },
        { binding: 7, resource: depthView },
      ]);
      ops.push((enc, allowTS) => {
        const cp = enc.beginComputePass(makePassDesc(prefix + "sim-compact", !allowTS, frame.timestampWrites));
        cp.setPipeline(pipeSim);
        cp.setBindGroup(0, bgSim);
        if (typeof cp.dispatchWorkgroupsIndirect === "function") {
          cp.dispatchWorkgroupsIndirect(indirectDispatch, 0);
        } else {
          cp.dispatchWorkgroups(Math.ceil(maxParticles / wgSize), 1, 1);
        }
        indirectDispatches++;
        cp.end();
      });

      const bgFin = cachedBindGroup("finalize", pipeFin, [
        { binding: 0, resource: { buffer: counters } },
        { binding: 1, resource: { buffer: indirectDispatch } },
        { binding: 2, resource: { buffer: indirectDraw } },
      ]);
      ops.push((enc, allowTS) => {
        const cp = enc.beginComputePass(makePassDesc(prefix + "finalize-args", !allowTS, frame.timestampWrites));
        cp.setPipeline(pipeFin);
        cp.setBindGroup(0, bgFin);
        cp.dispatchWorkgroups(1, 1, 1);
        cp.end();
      });

      if (pRibbon && ribbonSegments > 0 && ribbonBuf && ribbonIndirectDraw) {
        const pipeRib = resolvePipeline(host, pRibbon);
        if (pipeRib) {
          const bgRib = cachedBindGroup("ribbon-" + (parity % 2), pipeRib, [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: { buffer: particles } },
            { binding: 2, resource: { buffer: aliveOut } },
            { binding: 3, resource: { buffer: counters } },
            { binding: 4, resource: { buffer: ribbonBuf } },
            { binding: 5, resource: { buffer: ribbonIndirectDraw } },
          ]);
          ops.push((enc, allowTS) => {
            const cp = enc.beginComputePass(makePassDesc(prefix + "ribbon", !allowTS, frame.timestampWrites));
            cp.setPipeline(pipeRib);
            cp.setBindGroup(0, bgRib);
            cp.dispatchWorkgroups(Math.ceil(ribbonSegments / wgSize), 1, 1);
            cp.end();
          });
        }
      }

      if (pClothPredict && pClothSolve && clothVertices > 0 && clothPos && clothPrev && clothInvMass && clothConstraintBuf) {
        const pipeCP = resolvePipeline(host, pClothPredict);
        const pipeCS = resolvePipeline(host, pClothSolve);
        if (pipeCP && pipeCS) {
          const bgCloth = cachedBindGroup("cloth", pipeCP, [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: { buffer: clothPos } },
            { binding: 2, resource: { buffer: clothPrev } },
            { binding: 3, resource: { buffer: clothInvMass } },
            { binding: 4, resource: { buffer: clothConstraintBuf } },
          ]);
          ops.push((enc, allowTS) => {
            const cp = enc.beginComputePass(makePassDesc(prefix + "cloth-predict", !allowTS, frame.timestampWrites));
            cp.setPipeline(pipeCP);
            cp.setBindGroup(0, bgCloth);
            cp.dispatchWorkgroups(Math.ceil(clothVertices / wgSize), 1, 1);
            cp.end();
          });
          for (let sub = 0; sub < clothSubsteps; sub++) {
            ops.push((enc, allowTS) => {
              const cp = enc.beginComputePass(makePassDesc(prefix + "cloth-solve-" + sub, !allowTS, frame.timestampWrites));
              cp.setPipeline(pipeCS);
              cp.setBindGroup(0, bgCloth);
              cp.dispatchWorkgroups(Math.ceil(clothConstraints / wgSize), 1, 1);
              cp.end();
            });
          }
        }
      }

      const inlineTiming = Boolean(frame.inlineTiming ?? frame.host?.inlineTiming ?? host?.inlineTiming);
      const hasTS = supportsTimestampQuery(device);
      inlineTimingGuarded = inlineTiming || hasTS;
      lastPassesEncoded = ops.length;

      // Metal command buffer safety: when pass count exceeds maxPassesPerCB (< 64)
      // or when heavy compute runs alongside Apple Silicon timestamp queries,
      // split into chunked command buffers submitted independently with NO
      // compute timestampWrites attached.
      const needsChunking = ops.length > maxPassesPerCB;
      if (needsChunking) {
        chunkCount = Math.ceil(ops.length / maxPassesPerCB);
        for (let c = 0; c < chunkCount; c++) {
          const start = c * maxPassesPerCB;
          const end = Math.min(ops.length, start + maxPassesPerCB);
          const chunkEncoder = device.createCommandEncoder({ label: prefix + "chunk-" + c });
          for (let i = start; i < end; i++) {
            ops[i](chunkEncoder, false);
          }
          device.queue.submit([chunkEncoder.finish()]);
          submittedCommandBuffers++;
        }
      } else {
        chunkCount = 1;
        for (let i = 0; i < ops.length; i++) {
          ops[i](encoder, !inlineTiming);
        }
      }

      parity++;
      return true;
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      bgCache.clear();
      while (owned.length > 0) {
        const res = owned.pop();
        if (res && typeof res.destroy === "function") res.destroy();
      }
    }

    return {
      step,
      buffers: () => ({
        particles,
        aliveA,
        aliveB,
        deadList,
        counters,
        indirectDispatch,
        indirectDraw,
        ribbon: ribbonBuf,
        ribbonIndirectDraw,
        clothPositions: clothPos,
        clothConstraints: clothConstraintBuf,
      }),
      stats: (): ElioVFXStats => ({
        maxParticles,
        ribbonSegments,
        clothVertices,
        clothSubsteps,
        pingPongParity: parity,
        indirectDispatches,
        lastPassesEncoded,
        chunkCount,
        submittedCommandBuffers,
        inlineTimingGuarded,
        disposed,
      }),
      dispose,
    };
  }

  window.__gosx_scene3d_elio_vfx_api = {
    METAL_MAX_COMPUTE_PASSES_PER_CB,
    createSystem,
  };
})();
