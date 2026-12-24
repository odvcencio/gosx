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
  fluidGridSize?: [number, number, number];
  fluidAdvect?: boolean;
  workgroupSize?: number;
  maxPassesPerCB?: number;
  targetFormat?: string;
  sampleCount?: number;
  labelPrefix?: string;
  host?: ElioVFXHost;
  depthView?: any;
  sdfTextureView?: any;
  velocityFieldView?: any;
  cloth?: any;
}

interface ElioVFXFrameInput {
  rate?: number;
  depthCollision?: boolean;
  floor?: number | null;
  color?: [number, number, number, number];
  indirectCulling?: boolean;
  bundle?: any;
  sdfCollision?: boolean;
  dt?: number;
  time?: number;
  emitCount?: number;
  gravity?: [number, number, number];
  restitution?: number;
  friction?: number;
  viewProj?: Float32Array | number[];
  invViewProj?: Float32Array | number[];
  cameraPos?: [number, number, number];
  emitterPos?: [number, number, number];
  emitterRadius?: number;
  fluidAdvect?: boolean;
  fluidBuoyancy?: number;
  fluidDissipation?: number;
  inlineTiming?: boolean;
  host?: ElioVFXHost;
  depthView?: any;
  sdfTextureView?: any;
  velocityFieldView?: any;
  renderPass?: any;
  colorView?: any;
  renderTargetView?: any;
  outputView?: any;
  targetView?: any;
  postTarget?: { colorView?: any };
  depthAttachmentView?: any;
  depthTargetView?: any;
  targetFormat?: string;
  colorFormat?: string;
  depthFormat?: string;
  sampleCount?: number;
  width?: number;
  height?: number;
  timestampWrites?: Record<string, unknown>;
}

interface ElioVFXStats {
  maxParticles: number;
  ribbonSegments: number;
  clothVertices: number;
  clothSubsteps: number;
  fluidGridSize: [number, number, number];
  pingPongParity: number;
  indirectDispatches: number;
  fluidAdvectPasses: number;
  renderDrawCalls: number;
  lastPassesEncoded: number;
  chunkCount: number;
  submittedCommandBuffers: number;
  inlineTimingGuarded: boolean;
  disposed: boolean;
}

interface ElioVFXSystem {
  step: (encoder: any, frame?: ElioVFXFrameInput) => boolean;
  render: (passOrEncoder: any, frame?: ElioVFXFrameInput) => boolean;
  // updateDistanceField rebuilds the collision volume when the meshes change,
  // a few milliseconds of it in each call.
  updateDistanceField: (bundle: any, time: number) => void;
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
    fluidDensityA: any;
    fluidDensityB: any;
    fluidVelocityA: any;
    fluidVelocityB: any;
  };
  stats: () => ElioVFXStats;
  dispose: () => void;
}

interface ElioVFXLiveContext extends ElioVFXFrameInput {
  device?: any;
  encoder?: any;
  owner?: object;
  environment?: any;
  camera?: { x?: number; y?: number; z?: number } | [number, number, number];
  maxParticles?: number;
  ribbonSegments?: number;
  clothVertices?: number;
  clothConstraints?: number;
  clothSubsteps?: number;
  fluidGridSize?: [number, number, number];
  enabled?: boolean;
  dispose?: boolean;
}

interface ElioVFXLiveStepResult {
  active: boolean;
  stepped: boolean;
  rendered: boolean;
  fluidAdvected: boolean;
  clothSimulated: boolean;
  ribbonRendered: boolean;
  indirectDraws: number;
  stats: ElioVFXStats | null;
  system: ElioVFXSystem | null;
}

(function () {
  const METAL_MAX_COMPUTE_PASSES_PER_CB = 48;
  const DEFAULT_WORKGROUP_SIZE = 64;

  const WGSL_COMMON_STRUCTS = [
    "struct SimUniforms {",
    "    dtTimeEmitRestitution: vec4f,", // x=dt, y=time, z=emitCount, w=restitution
    "    gravityFriction: vec4f,",       // xyz=gravity, w=friction
    "    emitterPosRadius: vec4f,",      // xyz=emitterPos, w=emitterRadius
    "    counts: vec4u,",                // x=maxParticles, y=ribbon trails, z=clothVertices, w=clothConstraints
    "    viewProj: mat4x4f,",
    "    invViewProj: mat4x4f,",
    "    cameraPos: vec4f,",             // xyz=cameraPos, w=fluidDissipation
    "    fluidParams: vec4f,",           // xyz=fluidBoundsScale, w=fluidBuoyancy
    "    color: vec4f,",
    "    flags: vec4f,",                 // x=depthCollision, y=floor height, z=hasFloor, w=indirectCulling
    "    sdfMin: vec4f,",                // xyz=corner of the distance volume, w=its band; 0 = none
    "    sdfScale: vec4f,",              // xyz=1/size of the distance volume
    "    clothColor: vec4f,",
    "    extra: vec4f,",                 // x=cloth columns, y=cloth rows, z=keep a ribbon sample, w=cloth row spacing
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
    "    visibleCount: atomic<u32>,",
    "};",
    "struct DispatchIndirectArgs {",
    "    x: atomic<u32>,",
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
    "        atomicStore(&counters.visibleCount, 0u);",
    "        atomicStore(&dispatchArgs.x, 0u);",
    "        dispatchArgs.y = 1u; dispatchArgs.z = 1u; dispatchArgs.pad = 0u;",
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
    "    particles[pid] = Particle(vec4f(pos, 0.0), vec4f(vel, 2.0 + hashU32(seed + 5u) * 2.0), u.color, vec4f(0.15, f32(seed), 1.0, 0.0));",
    "    let aliveSlot = atomicAdd(&counters.aliveCount, 1u);",
    "    if (aliveSlot < u.counts.x) { aliveIn[aliveSlot] = pid; }",
    "    let newAlive = min(aliveSlot + 1u, u.counts.x);",
    "    atomicMax(&dispatchArgs.x, (newAlive + 63u) / 64u);",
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
    "@group(0) @binding(7) var depthTex: texture_depth_2d;",
    "@group(0) @binding(8) var velocityField: texture_3d<f32>;",
    "@group(0) @binding(9) var<storage, read_write> history: array<vec4f>;",
    "@group(0) @binding(10) var<storage, read_write> visible: array<u32>;",
    // The point of the scene's surface that the depth picture shows at a pixel.
    "fn surfaceAt(px: vec2i) -> vec3f {",
    "    let dims = vec2i(textureDimensions(depthTex, 0));",
    "    let at = clamp(px, vec2i(0), dims - vec2i(1));",
    "    let uv = (vec2f(at) + 0.5) / vec2f(dims);",
    "    let world = u.invViewProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, textureLoad(depthTex, at, 0), 1.0);",
    "    return world.xyz / world.w;",
    "}",
    "fn bounce(vel: vec3f, n: vec3f) -> vec3f {",
    "    let vn = dot(vel, n);",
    "    if (vn >= 0.0) { return vel; }",
    "    return (vel - (1.0 + u.dtTimeEmitRestitution.w) * vn * n) * max(0.0, 1.0 - u.gravityFriction.w);",
    "}",
    "@compute @workgroup_size(64, 1, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    let aliveN = atomicLoad(&counters.aliveCount);",
    "    if (gid.x >= aliveN) { return; }",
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
    "    let velDims = vec3f(textureDimensions(velocityField, 0));",
    "    let velUvw = clamp((p.posAge.xyz - u.emitterPosRadius.xyz) * u.fluidParams.xyz + vec3f(0.5), vec3f(0.0), vec3f(0.999));",
    "    let gridVel = textureLoad(velocityField, vec3i(velUvw * velDims), 0).xyz;",
    "    var vel = p.velLife.xyz + (u.gravityFriction.xyz + gridVel) * dt;",
    "    var pos = p.posAge.xyz + vel * dt;",
    "    // Distance to the scene's meshes: negative just behind a face.",
    "    if (u.sdfMin.w > 0.0) {",
    "        let uvw = (pos - u.sdfMin.xyz) * u.sdfScale.xyz;",
    "        if (all(uvw >= vec3f(0.0)) && all(uvw < vec3f(1.0))) {",
    "            let cell = textureLoad(sdfField, vec3i(uvw * vec3f(textureDimensions(sdfField, 0))), 0);",
    "            if (cell.a < 0.0) {",
    "                let n = normalize(cell.xyz + vec3f(0.0, 1e-5, 0.0));",
    "                pos -= n * cell.a * u.sdfMin.w;",
    "                vel = bounce(vel, n);",
    "            }",
    "        }",
    "    }",
    "    if (u.flags.z > 0.5 && pos.y < u.flags.y) {",
    "        pos.y = u.flags.y;",
    "        vel = bounce(vel, vec3f(0.0, 1.0, 0.0));",
    "    }",
    "    // A particle that went behind the visible surface, within 0.5 units of it,",
    "    // is put back on the surface and bounces off it.",
    "    if (u.flags.x > 0.5) {",
    "        let clip = u.viewProj * vec4f(pos, 1.0);",
    "        let ndc = clip.xyz / max(clip.w, 1e-4);",
    "        if (clip.w > 1e-4 && all(abs(ndc.xy) < vec2f(1.0))) {",
    "            let px = vec2i(vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) * vec2f(textureDimensions(depthTex, 0)));",
    "            if (textureLoad(depthTex, px, 0) < 1.0) {",
    "                let at = surfaceAt(px);",
    "                var n = normalize(cross(surfaceAt(px + vec2i(1, 0)) - at, surfaceAt(px + vec2i(0, 1)) - at));",
    "                if (dot(n, u.cameraPos.xyz - at) < 0.0) { n = -n; }",
    "                let behind = dot(at - pos, n);",
    "                if (behind > 0.0 && behind < 0.5) {",
    "                    pos = at + n * 0.01;",
    "                    vel = bounce(vel, n);",
    "                }",
    "            }",
    "        }",
    "    }",
    // Eight samples of each particle's path, newest first.
    "    if (pid < u.counts.y) {",
    "        let first = pid * 8u;",
    "        if (p.posAge.w <= 0.0) {",
    "            for (var k = 0u; k < 8u; k++) { history[first + k] = vec4f(pos, 1.0); }",
    "        } else if (u.extra.z > 0.5) {",
    "            for (var k = 7u; k > 0u; k--) { history[first + k] = history[first + k - 1u]; }",
    "        }",
    "        history[first] = vec4f(pos, 1.0);",
    "    }",
    "    p.posAge = vec4f(pos, age);",
    "    p.velLife = vec4f(vel, life);",
    "    particles[pid] = p;",
    "    let outIdx = atomicAdd(&counters.postSimAliveCount, 1u);",
    "    if (outIdx < u.counts.x) { aliveOut[outIdx] = pid; }",
    "    if (u.flags.w > 0.5) {",
    "        let clip = u.viewProj * vec4f(pos, 1.0);",
    "        let margin = clip.w + p.sizeSeedFlags.x * 4.0;",
    "        if (clip.w > 0.0 && abs(clip.x) <= margin && abs(clip.y) <= margin) {",
    "            let slot = atomicAdd(&counters.visibleCount, 1u);",
    "            if (slot < u.counts.x) { visible[slot] = pid; }",
    "        }",
    "    }",
    "}",
  ].join("\n");

  const WGSL_FINALIZE_ARGS = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<storage, read_write> counters: Counters;",
    "@group(0) @binding(1) var<storage, read_write> dispatchArgs: DispatchIndirectArgs;",
    "@group(0) @binding(2) var<storage, read_write> drawArgs: DrawIndirectArgs;",
    "@group(0) @binding(3) var<storage, read_write> ribbonDrawArgs: DrawIndirectArgs;",
    "@group(0) @binding(4) var<uniform> u: SimUniforms;",
    "@compute @workgroup_size(1, 1, 1)",
    "fn main() {",
    "    let alive = atomicExchange(&counters.postSimAliveCount, 0u);",
    "    atomicStore(&counters.aliveCount, alive);",
    "    atomicStore(&dispatchArgs.x, (alive + 63u) / 64u);",
    "    dispatchArgs.y = 1u; dispatchArgs.z = 1u; dispatchArgs.pad = 0u;",
    "    let visibleN = atomicExchange(&counters.visibleCount, 0u);",
    "    let drawn = select(alive, visibleN, u.flags.w > 0.5);",
    "    drawArgs = DrawIndirectArgs(6u, drawn, 0u, 0u);",
    "    ribbonDrawArgs = DrawIndirectArgs(16u, select(0u, drawn, u.counts.y > 0u), 0u, 0u);",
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
    "    let vel = (cur - prev) / dt * 0.99 + u.gravityFriction.xyz * dt;",
    "    prevPos[gid.x] = vec4f(cur, 1.0);",
    "    var next = cur + vel * dt;",
    "    if (u.flags.z > 0.5) { next.y = max(next.y, u.flags.y); }",
    "    pos[gid.x] = vec4f(next, 1.0);",
    "}",
    "@compute @workgroup_size(64, 1, 1)",
    "fn solve(@builtin(global_invocation_id) gid: vec3u) {",
    "    let vertex = gid.x;",
    "    if (vertex >= u.counts.z) { return; }",
    "    let ownWeight = invMass[vertex];",
    "    if (ownWeight <= 0.0) { return; }",
    "    var totalCorrection = vec3f(0.0);",
    "    var linked = 0.0;",
    "    let dt = max(u.dtTimeEmitRestitution.x, 1e-4);",
    "    for (var i = 0u; i < u.counts.w; i++) {",
    "        let c = constraints[i];",
    "        let isFirst = c.indices.x == vertex;",
    "        let isSecond = c.indices.y == vertex;",
    "        if (isFirst || isSecond) {",
    "            let w0 = invMass[c.indices.x]; let w1 = invMass[c.indices.y];",
    "            let wSum = w0 + w1;",
    "            if (wSum > 0.0) {",
    "                let p0 = pos[c.indices.x].xyz; let p1 = pos[c.indices.y].xyz;",
    "                let delta = p0 - p1;",
    "                let len = max(length(delta), 1e-6);",
    "                let alpha = c.compliance / (dt * dt);",
    "                let lambda = -(len - c.restLen) / (wSum + alpha);",
    "                let corr = (delta / len) * lambda;",
    "                linked += 1.0;",
    "                if (isFirst) { totalCorrection += corr * ownWeight; }",
    "                else { totalCorrection -= corr * ownWeight; }",
    "            }",
    "        }",
    "    }",
    // Each constraint is solved alone, so a share of each keeps the sum stable.
    "    var next = pos[vertex].xyz + totalCorrection * (1.5 / max(linked, 1.5));",
    // A few link passes stretch a tall sheet like rubber, so no point of a
    // sheet may hang farther from the top of its column than the cloth reaches.
    "    let cols = u32(u.extra.x);",
    "    if (cols > 0u) {",
    "        let top = pos[vertex % cols].xyz;",
    "        let reach = f32(vertex / cols) * u.extra.w;",
    "        let far = length(next - top);",
    "        if (far > reach) { next = top + (next - top) * (reach / far); }",
    "    }",
    "    pos[vertex] = vec4f(next, 1.0);",
    "}",
  ].join("\n");

  const WGSL_FLUID_ADVECT = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var srcDensity: texture_3d<f32>;",
    "@group(0) @binding(2) var srcVelocity: texture_3d<f32>;",
    "@group(0) @binding(3) var dstDensity: texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(4) var dstVelocity: texture_storage_3d<rgba16float, write>;",
    "fn sampleGrid3D(tex: texture_3d<f32>, pos: vec3f, dims: vec3i) -> vec4f {",
    "    let p = clamp(pos, vec3f(0.0), vec3f(dims) - vec3f(1.001));",
    "    let i0 = vec3i(floor(p));",
    "    let i1 = min(i0 + vec3i(1), dims - vec3i(1));",
    "    let f = fract(p);",
    "    let c000 = textureLoad(tex, i0, 0);",
    "    let c100 = textureLoad(tex, vec3i(i1.x, i0.y, i0.z), 0);",
    "    let c010 = textureLoad(tex, vec3i(i0.x, i1.y, i0.z), 0);",
    "    let c110 = textureLoad(tex, vec3i(i1.x, i1.y, i0.z), 0);",
    "    let c001 = textureLoad(tex, vec3i(i0.x, i0.y, i1.z), 0);",
    "    let c101 = textureLoad(tex, vec3i(i1.x, i0.y, i1.z), 0);",
    "    let c011 = textureLoad(tex, vec3i(i0.x, i1.y, i1.z), 0);",
    "    let c111 = textureLoad(tex, i1, 0);",
    "    let x00 = mix(c000, c100, f.x); let x10 = mix(c010, c110, f.x);",
    "    let x01 = mix(c001, c101, f.x); let x11 = mix(c011, c111, f.x);",
    "    return mix(mix(x00, x10, f.y), mix(x01, x11, f.y), f.z);",
    "}",
    "@compute @workgroup_size(4, 4, 4)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dims = vec3i(textureDimensions(srcDensity, 0));",
    "    let coord = vec3i(gid.xyz);",
    "    if (any(coord >= dims)) { return; }",
    "    let dt = max(u.dtTimeEmitRestitution.x, 1e-4);",
    "    let vel = textureLoad(srcVelocity, coord, 0).xyz;",
    "    let backPos = vec3f(coord) - vel * dt * vec3f(dims) * u.fluidParams.xyz;",
    "    let diss = clamp(u.cameraPos.w, 0.85, 0.999);",
    "    var dens = sampleGrid3D(srcDensity, backPos, dims) * diss;",
    "    var advVel = sampleGrid3D(srcVelocity, backPos, dims).xyz * diss;",
    "    let uvw = (vec3f(coord) + 0.5) / vec3f(dims);",
    "    let dist = length(uvw - vec3f(0.5, 0.25, 0.5));",
    "    if (dist < 0.2 && u.dtTimeEmitRestitution.z > 0.0) {",
    "        let inject = (1.0 - dist / 0.2) * clamp(u.dtTimeEmitRestitution.z * 0.02, 0.05, 1.0);",
    "        dens.x = min(dens.x + inject, 4.0);",
    "        advVel.y += u.fluidParams.w * dt;",
    "    }",
    "    advVel.y += dens.x * u.fluidParams.w * dt * 0.25;",
    "    textureStore(dstDensity, coord, dens);",
    "    textureStore(dstVelocity, coord, vec4f(advVel, 0.0));",
    "}",
  ].join("\n");

  const WGSL_BILLBOARD_RENDER = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read> particles: array<Particle>;",
    "@group(0) @binding(2) var<storage, read> aliveOut: array<u32>;",
    "struct BillboardVSOut {",
    "    @builtin(position) clipPos: vec4f,",
    "    @location(0) uv: vec2f,",
    "    @location(1) color: vec4f,",
    "};",
    "@vertex",
    "fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> BillboardVSOut {",
    "    var corners = array<vec2f, 6>(",
    "        vec2f(-0.5, -0.5), vec2f(0.5, -0.5), vec2f(0.5, 0.5),",
    "        vec2f(-0.5, -0.5), vec2f(0.5, 0.5), vec2f(-0.5, 0.5)",
    "    );",
    "    let pid = aliveOut[iid];",
    "    let p = particles[pid];",
    "    let c = corners[vid % 6u];",
    "    let right = normalize(vec3f(u.viewProj[0][0], u.viewProj[1][0], u.viewProj[2][0]) + vec3f(1e-5, 0.0, 0.0));",
    "    let up = normalize(vec3f(u.viewProj[0][1], u.viewProj[1][1], u.viewProj[2][1]) + vec3f(0.0, 1e-5, 0.0));",
    "    let size = max(p.sizeSeedFlags.x, 0.01);",
    "    let worldPos = p.posAge.xyz + (right * c.x + up * c.y) * size;",
    "    let ageFrac = clamp(p.posAge.w / max(p.velLife.w, 1e-3), 0.0, 1.0);",
    "    var out: BillboardVSOut;",
    "    out.clipPos = u.viewProj * vec4f(worldPos, 1.0);",
    "    out.uv = c + 0.5;",
    "    out.color = vec4f(p.color.rgb, p.color.a * (1.0 - ageFrac));",
    "    return out;",
    "}",
    "@fragment",
    "fn fs_main(in: BillboardVSOut) -> @location(0) vec4f {",
    "    let d = length(in.uv - vec2f(0.5)) * 2.0;",
    "    let soft = clamp(1.0 - d * d, 0.0, 1.0);",
    "    return vec4f(in.color.rgb * soft, in.color.a * soft);",
    "}",
  ].join("\n");

  const WGSL_RIBBON_RENDER = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read> history: array<vec4f>;",
    "@group(0) @binding(2) var<storage, read> drawn: array<u32>;",
    "@group(0) @binding(3) var<storage, read> particles: array<Particle>;",
    "struct RibbonVSOut {",
    "    @builtin(position) clipPos: vec4f,",
    "    @location(0) color: vec4f,",
    "};",
    "@vertex",
    "fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> RibbonVSOut {",
    "    let pid = drawn[iid];",
    "    var out: RibbonVSOut;",
    "    if (pid >= u.counts.y) { out.clipPos = vec4f(0.0, 0.0, 2.0, 1.0); return out; }",
    "    let p = particles[pid];",
    "    let k = vid / 2u;",
    "    let side = select(-1.0, 1.0, (vid & 1u) != 0u);",
    "    let here = history[pid * 8u + k].xyz;",
    "    let along = history[pid * 8u + max(k, 1u) - 1u].xyz - history[pid * 8u + min(k + 1u, 7u)].xyz;",
    "    let toCam = normalize(u.cameraPos.xyz - here + vec3f(0.0, 0.0, 1e-4));",
    "    let tangent = normalize(along + vec3f(1e-5, 0.0, 0.0));",
    "    let perp = normalize(cross(toCam, tangent) + vec3f(1e-5, 0.0, 0.0));",
    "    let taper = 1.0 - f32(k) / 7.0;",
    "    out.clipPos = u.viewProj * vec4f(here + perp * (side * p.sizeSeedFlags.x * 0.35 * taper), 1.0);",
    "    let ageFrac = clamp(p.posAge.w / max(p.velLife.w, 1e-3), 0.0, 1.0);",
    "    out.color = vec4f(p.color.rgb, p.color.a * taper * (1.0 - ageFrac));",
    "    return out;",
    "}",
    "@fragment",
    "fn fs_main(in: RibbonVSOut) -> @location(0) vec4f {",
    "    return in.color;",
    "}",
  ].join("\n");

  const WGSL_CLOTH_RENDER = [
    WGSL_COMMON_STRUCTS,
    "@group(0) @binding(0) var<uniform> u: SimUniforms;",
    "@group(0) @binding(1) var<storage, read> pos: array<vec4f>;",
    "struct ClothVSOut {",
    "    @builtin(position) clipPos: vec4f,",
    "    @location(0) normal: vec3f,",
    "    @location(1) world: vec3f,",
    "};",
    "@vertex",
    "fn vs_main(@builtin(vertex_index) vid: u32) -> ClothVSOut {",
    "    var corners = array<vec2u, 6>(vec2u(0u, 0u), vec2u(0u, 1u), vec2u(1u, 0u), vec2u(1u, 0u), vec2u(0u, 1u), vec2u(1u, 1u));",
    "    let cols = u32(u.extra.x); let rows = u32(u.extra.y);",
    "    let quad = vid / 6u;",
    "    let at = vec2u(quad % (cols - 1u), quad / (cols - 1u)) + corners[vid % 6u];",
    "    let x0 = max(at.x, 1u) - 1u; let x1 = min(at.x + 1u, cols - 1u);",
    "    let y0 = max(at.y, 1u) - 1u; let y1 = min(at.y + 1u, rows - 1u);",
    "    var out: ClothVSOut;",
    "    out.world = pos[at.y * cols + at.x].xyz;",
    "    out.normal = cross(pos[y1 * cols + at.x].xyz - pos[y0 * cols + at.x].xyz, pos[at.y * cols + x1].xyz - pos[at.y * cols + x0].xyz);",
    "    out.clipPos = u.viewProj * vec4f(out.world, 1.0);",
    "    return out;",
    "}",
    "@fragment",
    "fn fs_main(in: ClothVSOut) -> @location(0) vec4f {",
    "    var n = normalize(in.normal + vec3f(0.0, 0.0, 1e-6));",
    "    if (dot(n, u.cameraPos.xyz - in.world) < 0.0) { n = -n; }",
    "    let light = 0.35 + 0.65 * max(dot(n, normalize(vec3f(0.3, 0.8, 0.5))), 0.0);",
    "    return vec4f(u.clothColor.rgb * light, 1.0);",
    "}",
  ].join("\n");

  // particleColor reads any CSS color the rest of the scene accepts.
  function particleColor(value: any, fallback: [number, number, number, number]): [number, number, number, number] {
    const parse = (window as any).__gosx_scene3d_api?.sceneColorRGBA;
    return value && parse ? parse(value, fallback) : fallback;
  }

  // clothSheet lays out a sheet that hangs from its top edge: columns by rows
  // points, with structural and shear links.
  function clothSheet(config: any): { columns: number; rows: number; positions: Float32Array; invMass: Float32Array; links: ArrayBuffer; linkCount: number; spacing: number } {
    const columns = clampInt(config.columns || 16, 16, 2, 32), rows = clampInt(config.rows || 16, 16, 2, 32);
    const width = Number(config.width) || 2, height = Number(config.height) || 2;
    const at = config.position || {}, top = [Number(at.x) || 0, Number(at.y) || 0, Number(at.z) || 0];
    const positions = new Float32Array(columns * rows * 4), invMass = new Float32Array(columns * rows);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        const i = y * columns + x, fall = y / (rows - 1);
        // A slight lean lets gravity swing the sheet instead of hanging rigid.
        positions.set([top[0]! + (x / (columns - 1) - 0.5) * width, top[1]! - fall * height * 0.9, top[2]! + fall * height * 0.4, 1], i * 4);
        invMass[i] = y === 0 ? 0 : 1;
      }
    }
    const pairs: number[] = [], dx = width / (columns - 1), dy = height / (rows - 1), diagonal = Math.hypot(dx, dy);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        const i = y * columns + x;
        if (x + 1 < columns) pairs.push(i, i + 1, dx);
        if (y + 1 < rows) pairs.push(i, i + columns, dy);
        if (x + 1 < columns && y + 1 < rows) pairs.push(i, i + columns + 1, diagonal, i + 1, i + columns, diagonal);
      }
    }
    const linkCount = pairs.length / 3, links = new ArrayBuffer(linkCount * 16);
    const ints = new Uint32Array(links), floats = new Float32Array(links);
    for (let i = 0; i < linkCount; i++) {
      ints[i * 4] = pairs[i * 3]!;
      ints[i * 4 + 1] = pairs[i * 3 + 1]!;
      floats[i * 4 + 2] = pairs[i * 3 + 2]!;
      floats[i * 4 + 3] = 1e-7;
    }
    return { columns, rows, positions, invMass, links, linkCount, spacing: dy };
  }

  // meshCorners lists the world-space corners of the scene's triangles. A mesh
  // that keeps its geometry on the GPU carries it with a model matrix; the rest
  // share the world-space buffer. Instanced copies are left out.
  function meshCorners(bundle: any): number[] {
    const corners: number[] = [], shared = bundle?.worldMeshPositions || [];
    for (const object of bundle?.meshObjects || []) {
      if (!object || object.instanceMatrices) continue;
      const own = object.directVertices ? object.vertices : null;
      const source = own ? own.positions : shared, indices = own?.indices, m = own ? object.modelMatrix : null;
      const first = own ? 0 : object.vertexOffset || 0, count = indices ? indices.length : object.vertexCount || 0;
      for (let v = 0; v < count - count % 3; v++) {
        const i = (indices ? indices[v] : first + v) * 3, x = source[i], y = source[i + 1], z = source[i + 2];
        if (m) corners.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        else corners.push(x, y, z);
      }
    }
    return corners;
  }

  interface ElioVFXDistanceField { min: number[]; scale: number[]; band: number; data: Int8Array }

  // distanceFieldSteps voxelizes triangles into a narrow band of signed
  // distances: each texel holds the nearest face's normal and, in alpha, the
  // distance over the band, negative behind the face. It pauses every few
  // thousand cells, so that a frame can spend only a few milliseconds on it.
  function* distanceFieldSteps(positions: number[], size: number): Generator<void, ElioVFXDistanceField | null> {
    let count = Math.floor(positions.length / 9);
    if (count === 0) return null;
    if (count > 100000) {
      console.warn("[gosx] elioVFX: SDF collision uses the first 100000 of " + count + " triangles");
      count = 100000;
    }
    const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < count * 3; v += 3) {
      for (let i = 0; i < 9; i++) {
        const value = positions[v * 3 + i];
        low[i % 3] = Math.min(low[i % 3]!, value);
        high[i % 3] = Math.max(high[i % 3]!, value);
      }
    }
    const longest = Math.max(high[0]! - low[0]!, high[1]! - low[1]!, high[2]! - low[2]!, 1e-3);
    const band = longest / size * 3;
    const min = low.map((value) => value - band);
    const step = high.map((value, axis) => (value + band - min[axis]!) / size);
    const data = new Int8Array(size * size * size * 4), nearest = new Float32Array(size * size * size).fill(band);
    const stride = [1, size, size * size];
    let visited = 0;
    for (let v = 0; v < count * 3; v += 3) {
      const a = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
      const ab = [positions[v * 3 + 3] - a[0], positions[v * 3 + 4] - a[1], positions[v * 3 + 5] - a[2]];
      const ac = [positions[v * 3 + 6] - a[0], positions[v * 3 + 7] - a[1], positions[v * 3 + 8] - a[2]];
      const n = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
      const length = Math.hypot(n[0]!, n[1]!, n[2]!);
      if (!(length > 0)) continue;
      for (let i = 0; i < 3; i++) n[i]! /= length;
      const d00 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2], d11 = ac[0] * ac[0] + ac[1] * ac[1] + ac[2] * ac[2];
      const d01 = ab[0] * ac[0] + ab[1] * ac[1] + ab[2] * ac[2], denominator = d00 * d11 - d01 * d01;
      const from = [0, 0, 0], to = [0, 0, 0];
      for (let axis = 0; axis < 3; axis++) {
        const lo = Math.min(a[axis], a[axis] + ab[axis], a[axis] + ac[axis]) - band;
        const hi = Math.max(a[axis], a[axis] + ab[axis], a[axis] + ac[axis]) + band;
        from[axis] = Math.max(0, Math.floor((lo - min[axis]!) / step[axis]!));
        to[axis] = Math.min(size - 1, Math.floor((hi - min[axis]!) / step[axis]!));
      }
      // Only cells within the band of the triangle's plane can be in reach, so
      // walk the two flatter axes and, along the third, that slab alone. A large
      // slanted triangle would otherwise visit the whole volume.
      const k = Math.abs(n[0]!) > Math.abs(n[1]!) ? (Math.abs(n[0]!) > Math.abs(n[2]!) ? 0 : 2) : (Math.abs(n[1]!) > Math.abs(n[2]!) ? 1 : 2);
      const i = (k + 1) % 3, j = (k + 2) % 3, half = band / Math.abs(n[k]!), p = [0, 0, 0];
      for (let cj = from[j]!; cj <= to[j]!; cj++) {
        p[j] = min[j]! + (cj + 0.5) * step[j]! - a[j]!;
        for (let ci = from[i]!; ci <= to[i]!; ci++) {
          p[i] = min[i]! + (ci + 0.5) * step[i]! - a[i]!;
          const onPlane = a[k]! - (n[i]! * p[i]! + n[j]! * p[j]!) / n[k]! - min[k]!;
          const end = Math.min(to[k]!, Math.ceil((onPlane + half) / step[k]! - 0.5));
          for (let ck = Math.max(from[k]!, Math.floor((onPlane - half) / step[k]! - 0.5)); ck <= end; ck++) {
            if (++visited % 2048 === 0) yield;
            p[k] = min[k]! + (ck + 0.5) * step[k]! - a[k]!;
            // The nearest point of the triangle, from barycentric coordinates.
            const d20 = p[0]! * ab[0] + p[1]! * ab[1] + p[2]! * ab[2], d21 = p[0]! * ac[0] + p[1]! * ac[1] + p[2]! * ac[2];
            let s = Math.max(0, (d11 * d20 - d01 * d21) / denominator), t = Math.max(0, (d00 * d21 - d01 * d20) / denominator);
            if (s + t > 1) { const sum = s + t; s /= sum; t /= sum; }
            const distance = Math.hypot(p[0]! - ab[0] * s - ac[0] * t, p[1]! - ab[1] * s - ac[1] * t, p[2]! - ab[2] * s - ac[2] * t);
            const cell = ci * stride[i]! + cj * stride[j]! + ck * stride[k]!;
            if (distance >= nearest[cell]!) continue;
            nearest[cell] = distance;
            const signed = p[0]! * n[0]! + p[1]! * n[1]! + p[2]! * n[2]! < 0 ? -distance : distance;
            data.set([Math.round(n[0]! * 127), Math.round(n[1]! * 127), Math.round(n[2]! * 127), Math.round(signed / band * 127)], cell * 4);
          }
        }
      }
    }
    return { min, scale: step.map((value) => 1 / (value * size)), band, data };
  }

  function meshDistanceField(bundle: any, size: number): ElioVFXDistanceField | null {
    const steps = distanceFieldSteps(meshCorners(bundle), size);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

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

  function createRenderPipeline(device: any, host: ElioVFXHost | undefined, label: string, wgsl: string, format: string, sampleCount: number, topology: string, depthFormat = "", opaque = false): any {
    if (!device || typeof device.createRenderPipeline !== "function") return null;
    const module = device.createShaderModule({ label: label + "-mod", code: wgsl });
    const desc: Record<string, unknown> = {
      label,
      layout: "auto",
      vertex: { module, entryPoint: "vs_main" },
      fragment: {
        module,
        entryPoint: "fs_main",
        targets: [{
          format,
          blend: opaque ? undefined : {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        }],
      },
      primitive: { topology, cullMode: "none" },
      multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
    };
    if (depthFormat) {
      desc.depthStencil = { format: depthFormat, depthWriteEnabled: opaque, depthCompare: "less-equal" };
    }
    if (host && typeof host.create === "function") {
      return host.create(device, "render", desc);
    }
    return device.createRenderPipeline(desc);
  }

  function createSystem(device: any, opts: ElioVFXCreateOptions = {}): ElioVFXSystem {
    if (!device) throw new Error("elio-vfx: WebGPU device is required");
    const prefix = opts.labelPrefix || "gosx-elio-vfx-";
    const maxParticles = clampInt(opts.maxParticles, 4096, 64, 1048576);
    const ribbonSegments = Math.min(maxParticles, clampInt(opts.ribbonSegments, 256, 0, 16384));
    const cloth = opts.cloth || null;
    const clothVertices = cloth ? cloth.columns * cloth.rows : clampInt(opts.clothVertices, 0, 0, 65536);
    const clothConstraints = cloth ? cloth.linkCount : clampInt(opts.clothConstraints, clothVertices > 0 ? clothVertices * 2 : 0, 0, 262144);
    const clothSubsteps = clampInt(opts.clothSubsteps, 4, 1, 256);
    const wgSize = clampInt(opts.workgroupSize, DEFAULT_WORKGROUP_SIZE, 1, 256);
    const maxPassesPerCB = clampInt(opts.maxPassesPerCB, METAL_MAX_COMPUTE_PASSES_PER_CB, 1, 63);
    const fluidEnabled = Boolean(opts.fluidAdvect || opts.fluidGridSize);
    const rawFluid = opts.fluidGridSize || (fluidEnabled ? [16, 16, 16] : [0, 0, 0]);
    const fluidGridSize: [number, number, number] = [
      fluidEnabled ? clampInt(rawFluid[0], 16, 4, 128) : 0,
      fluidEnabled ? clampInt(rawFluid[1], 16, 4, 128) : 0,
      fluidEnabled ? clampInt(rawFluid[2], 16, 4, 128) : 0,
    ];
    const targetFormat = opts.targetFormat || "bgra8unorm";
    const sampleCount = clampInt(opts.sampleCount, 1, 1, 8);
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
    const uniforms = device.createBuffer({ label: prefix + "uniforms", size: 320, usage: UNIFORM_USAGE });
    owned.push(particles, aliveA, aliveB, deadList, counters, indirectDispatch, indirectDraw, uniforms);

    // Fallback 1x1x1 SDF, 1x1x1 velocity, and 1x1 depth textures when caller supplies none.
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
      format: "depth24plus",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const fallbackVel = device.createTexture({
      label: prefix + "fallback-velocity",
      dimension: "3d",
      size: [1, 1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    owned.push(fallbackSDF, fallbackDepth, fallbackVel);
    const fallbackSDFView = fallbackSDF.createView({ dimension: "3d" });
    const fallbackDepthView = fallbackDepth.createView({ dimension: "2d" });
    const fallbackVelView = fallbackVel.createView({ dimension: "3d" });

    let fluidDensityA: any = null;
    let fluidDensityB: any = null;
    let fluidVelocityA: any = null;
    let fluidVelocityB: any = null;
    let fluidDensityViews: [any, any] = [null, null];
    let fluidVelocityViews: [any, any] = [null, null];
    if (fluidGridSize[0] > 0 && fluidGridSize[1] > 0 && fluidGridSize[2] > 0) {
      const GRID_3D_USAGE = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST;
      fluidDensityA = device.createTexture({ label: prefix + "fluid-density-a", dimension: "3d", size: fluidGridSize, format: "rgba16float", usage: GRID_3D_USAGE });
      fluidDensityB = device.createTexture({ label: prefix + "fluid-density-b", dimension: "3d", size: fluidGridSize, format: "rgba16float", usage: GRID_3D_USAGE });
      fluidVelocityA = device.createTexture({ label: prefix + "fluid-vel-a", dimension: "3d", size: fluidGridSize, format: "rgba16float", usage: GRID_3D_USAGE });
      fluidVelocityB = device.createTexture({ label: prefix + "fluid-vel-b", dimension: "3d", size: fluidGridSize, format: "rgba16float", usage: GRID_3D_USAGE });
      owned.push(fluidDensityA, fluidDensityB, fluidVelocityA, fluidVelocityB);
      fluidDensityViews = [fluidDensityA.createView({ dimension: "3d" }), fluidDensityB.createView({ dimension: "3d" })];
      fluidVelocityViews = [fluidVelocityA.createView({ dimension: "3d" }), fluidVelocityB.createView({ dimension: "3d" })];
    }

    // Eight positions for each particle that trails a ribbon.
    const history = device.createBuffer({ label: prefix + "ribbon", size: Math.max(1, ribbonSegments) * 128, usage: STORAGE_RW });
    const ribbonIndirectDraw = device.createBuffer({ label: prefix + "ribbon-indirect", size: 16, usage: INDIRECT_RW });
    const visible = device.createBuffer({ label: prefix + "visible", size: maxParticles * 4, usage: STORAGE_RW });
    owned.push(history, ribbonIndirectDraw, visible);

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
      if (cloth) {
        device.queue.writeBuffer(clothPos, 0, cloth.positions);
        device.queue.writeBuffer(clothPrev, 0, cloth.positions);
        device.queue.writeBuffer(clothInvMass, 0, cloth.invMass);
        device.queue.writeBuffer(clothConstraintBuf, 0, cloth.links);
      }
    }

    const pInit = createComputePipeline(device, host, prefix + "init", WGSL_INIT, "main");
    const pSpawn = createComputePipeline(device, host, prefix + "spawn", WGSL_SPAWN, "main");
    const pSim = createComputePipeline(device, host, prefix + "sim-compact", WGSL_SIM_COMPACT, "main");
    const pFinalize = createComputePipeline(device, host, prefix + "finalize-args", WGSL_FINALIZE_ARGS, "main");
    const pFluid = fluidDensityA ? createComputePipeline(device, host, prefix + "fluid-advect", WGSL_FLUID_ADVECT, "main") : null;
    const pClothPredict = clothVertices > 0 ? createComputePipeline(device, host, prefix + "cloth-predict", WGSL_XPBD_CLOTH, "predict") : null;
    const pClothSolve = clothVertices > 0 ? createComputePipeline(device, host, prefix + "cloth-solve", WGSL_XPBD_CLOTH, "solve") : null;

    let pBillboardRender: any = null;
    let pRibbonRender: any = null;
    let pClothRender: any = null;
    let culling = false;
    let sinceSample = 0;
    let owed = 0;
    let distanceTex: any = null;
    let distanceView: any = null;
    let distanceBox: { min: number[]; scale: number[]; band: number } | null = null;
    let distanceKey = "";
    let distanceTime = -Infinity;

    // A build runs on over later frames from its own copy of the corners, so a
    // mesh that keeps moving cannot restart it. The last volume serves meanwhile.
    let distanceBuild: Generator<void, ElioVFXDistanceField | null> | null = null;

    function updateDistanceField(bundle: any, time: number): void {
      if (!distanceBuild) startDistanceField(bundle, time);
      if (!distanceBuild) return;
      const until = performance.now() + 3;
      let step = distanceBuild.next();
      while (!step.done && performance.now() < until) step = distanceBuild.next();
      if (!step.done) return;
      distanceBuild = null;
      uploadDistanceField(step.value);
    }

    function startDistanceField(bundle: any, time: number): void {
      const positions = bundle?.worldMeshPositions || [], objects = bundle?.meshObjects;
      if (!objects || time - distanceTime < 0.25) return;
      let sum = 0;
      for (let i = 0; i < positions.length; i += 97) sum += positions[i];
      for (const object of objects) {
        const m = object?.modelMatrix;
        sum += (object?.vertexCount || 0) + (m ? m[0] + m[5] * 3 + m[10] * 5 + m[12] * 7 + m[13] * 11 + m[14] * 13 : 0);
      }
      const key = positions.length + ":" + objects.length + ":" + sum;
      if (key === distanceKey) return;
      distanceKey = key;
      distanceTime = time;
      distanceBuild = distanceFieldSteps(meshCorners(bundle), 64);
    }

    function uploadDistanceField(field: ElioVFXDistanceField | null): void {
      const size = 64;
      distanceBox = field;
      if (!field) return;
      if (!distanceTex) {
        distanceTex = device.createTexture({ label: prefix + "distance-field", dimension: "3d", size: [size, size, size], format: "rgba8snorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        distanceView = distanceTex.createView({ dimension: "3d" });
        owned.push(distanceTex);
      }
      device.queue.writeTexture({ texture: distanceTex }, field.data, { bytesPerRow: size * 4, rowsPerImage: size }, [size, size, size]);
    }
    let renderFormat = targetFormat;
    let renderSamples = sampleCount;
    let renderDepthFormat = "";

    const uniformBytes = new ArrayBuffer(320);
    const uniformF32 = new Float32Array(uniformBytes);
    const uniformU32 = new Uint32Array(uniformBytes);
    // Identity viewProj & invViewProj defaults.
    for (let i = 0; i < 4; i++) {
      uniformF32[16 + i * 5] = 1;
      uniformF32[32 + i * 5] = 1;
    }
    uniformF32[51] = 0.985;
    uniformF32[52] = 0.05;
    uniformF32[53] = 0.05;
    uniformF32[54] = 0.05;
    uniformF32[55] = 1.5;

    let initialized = false;
    let disposed = false;
    let parity = 0;
    let indirectDispatches = 0;
    let fluidAdvectPasses = 0;
    let renderDrawCalls = 0;
    let lastPassesEncoded = 0;
    let chunkCount = 0;
    let submittedCommandBuffers = 0;
    let inlineTimingGuarded = false;

    const bgCache = new Map<string, { pipeline: any; views: any[]; group: any }>();
    function cachedBindGroup(key: string, pipeline: any, entries: any[], views: any[] = []): any {
      const cached = bgCache.get(key);
      if (cached?.pipeline === pipeline && views.every((view, index) => view === cached!.views[index])) return cached!.group;
      const layout = pipeline.getBindGroupLayout ? pipeline.getBindGroupLayout(0) : undefined;
      const group = device.createBindGroup({ label: prefix + key, layout, entries });
      bgCache.set(key, { pipeline, views, group });
      return group;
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
      // A rate is spread over frames; fractions carry to the next one.
      owed = frame.emitCount === undefined ? Math.min(owed + Math.max(0, Number(frame.rate) || 0) * Math.min(dt, 0.1), maxParticles) : 0;
      const emitCount = frame.emitCount === undefined ? Math.floor(owed) : clampInt(frame.emitCount, 0, 0, maxParticles);
      if (frame.emitCount === undefined) owed -= emitCount;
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
      const camPos = frame.cameraPos || [0, 0, 10];
      uniformF32[48] = Number(camPos[0]) || 0;
      uniformF32[49] = Number(camPos[1]) || 0;
      uniformF32[50] = Number(camPos[2]) || 0;
      uniformF32[51] = Number.isFinite(frame.fluidDissipation) ? Number(frame.fluidDissipation) : 0.985;
      uniformF32[52] = 0.05;
      uniformF32[53] = 0.05;
      uniformF32[54] = 0.05;
      uniformF32[55] = Number.isFinite(frame.fluidBuoyancy) ? Number(frame.fluidBuoyancy) : 1.5;
      culling = frame.indirectCulling === true;
      sinceSample += dt;
      const sample = sinceSample >= 1 / 30;
      if (sample) sinceSample %= 1 / 30;
      const floor = Number.isFinite(frame.floor) ? Number(frame.floor) : null;
      uniformF32.set(frame.color || [1.0, 0.7, 0.3, 1.0], 56);
      uniformF32.set([frame.depthCollision === true && (frame.depthView || opts.depthView) ? 1 : 0, floor || 0, floor === null ? 0 : 1, culling ? 1 : 0], 60);
      const box = frame.sdfCollision === true ? distanceBox : null;
      uniformF32.set(box ? [...box.min, box.band, ...box.scale, 0] : [0, 0, 0, 0, 0, 0, 0, 0], 64);
      uniformF32.set(cloth?.color || [0.8, 0.3, 0.25, 1], 72);
      uniformF32.set([cloth?.columns || 0, cloth?.rows || 0, sample ? 1 : 0, cloth?.spacing || 0], 76);
      device.queue.writeBuffer(uniforms, 0, uniformBytes);

      const aliveIn = parity % 2 === 0 ? aliveA : aliveB;
      const aliveOut = parity % 2 === 0 ? aliveB : aliveA;
      const sdfView = distanceView || frame.sdfTextureView || opts.sdfTextureView || fallbackSDFView;
      const depthView = frame.depthView || opts.depthView || fallbackDepthView;
      const velSrcIdx = parity % 2;
      const velDstIdx = (parity + 1) % 2;
      const velView = frame.velocityFieldView || opts.velocityFieldView || (fluidVelocityViews[velSrcIdx] || fallbackVelView);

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

      if (pFluid && fluidDensityA && fluidVelocityA && frame.fluidAdvect !== false) {
        const pipeFluid = resolvePipeline(host, pFluid);
        if (pipeFluid) {
          const bgFluid = cachedBindGroup("fluid-" + velSrcIdx, pipeFluid, [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: fluidDensityViews[velSrcIdx] },
            { binding: 2, resource: fluidVelocityViews[velSrcIdx] },
            { binding: 3, resource: fluidDensityViews[velDstIdx] },
            { binding: 4, resource: fluidVelocityViews[velDstIdx] },
          ]);
          ops.push((enc, allowTS) => {
            const cp = enc.beginComputePass(makePassDesc(prefix + "fluid-advect", !allowTS, frame.timestampWrites));
            cp.setPipeline(pipeFluid);
            cp.setBindGroup(0, bgFluid);
            cp.dispatchWorkgroups(
              Math.ceil(fluidGridSize[0] / 4),
              Math.ceil(fluidGridSize[1] / 4),
              Math.ceil(fluidGridSize[2] / 4)
            );
            fluidAdvectPasses++;
            cp.end();
          });
        }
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

      const simKey = "sim-" + (parity % 2);
      const bgSim = cachedBindGroup(simKey, pipeSim, [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 1, resource: { buffer: particles } },
        { binding: 2, resource: { buffer: aliveIn } },
        { binding: 3, resource: { buffer: aliveOut } },
        { binding: 4, resource: { buffer: deadList } },
        { binding: 5, resource: { buffer: counters } },
        { binding: 6, resource: sdfView },
        { binding: 7, resource: depthView },
        { binding: 8, resource: velView },
        { binding: 9, resource: { buffer: history } },
        { binding: 10, resource: { buffer: visible } },
      ], [sdfView, depthView, velView]);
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
        { binding: 3, resource: { buffer: ribbonIndirectDraw } },
        { binding: 4, resource: { buffer: uniforms } },
      ]);
      ops.push((enc, allowTS) => {
        const cp = enc.beginComputePass(makePassDesc(prefix + "finalize-args", !allowTS, frame.timestampWrites));
        cp.setPipeline(pipeFin);
        cp.setBindGroup(0, bgFin);
        cp.dispatchWorkgroups(1, 1, 1);
        cp.end();
      });

      if (pClothPredict && pClothSolve && clothVertices > 0 && clothPos && clothPrev && clothInvMass && clothConstraintBuf) {
        const pipeCP = resolvePipeline(host, pClothPredict);
        const pipeCS = resolvePipeline(host, pClothSolve);
        if (pipeCP && pipeCS) {
          const bgClothPredict = cachedBindGroup("cloth-predict", pipeCP, [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: { buffer: clothPos } },
            { binding: 2, resource: { buffer: clothPrev } },
            { binding: 3, resource: { buffer: clothInvMass } },
          ]);
          const bgClothSolve = cachedBindGroup("cloth-solve", pipeCS, [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: { buffer: clothPos } },
            { binding: 3, resource: { buffer: clothInvMass } },
            { binding: 4, resource: { buffer: clothConstraintBuf } },
          ]);
          ops.push((enc, allowTS) => {
            const cp = enc.beginComputePass(makePassDesc(prefix + "cloth-predict", !allowTS, frame.timestampWrites));
            cp.setPipeline(pipeCP);
            cp.setBindGroup(0, bgClothPredict);
            cp.dispatchWorkgroups(Math.ceil(clothVertices / wgSize), 1, 1);
            cp.end();
          });
          for (let sub = 0; sub < clothSubsteps; sub++) {
            ops.push((enc, allowTS) => {
              const cp = enc.beginComputePass(makePassDesc(prefix + "cloth-solve-" + sub, !allowTS, frame.timestampWrites));
              cp.setPipeline(pipeCS);
              cp.setBindGroup(0, bgClothSolve);
              cp.dispatchWorkgroups(Math.ceil(clothVertices / wgSize), 1, 1);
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

    function ensureRenderPipelines(fmt: string, samples: number, depthFmt: string): void {
      if (pBillboardRender && renderFormat === fmt && renderSamples === samples && renderDepthFormat === depthFmt) return;
      renderFormat = fmt;
      renderSamples = samples;
      renderDepthFormat = depthFmt;
      pBillboardRender = createRenderPipeline(device, host, prefix + "billboard-render", WGSL_BILLBOARD_RENDER, fmt, samples, "triangle-list", depthFmt);
      if (ribbonSegments > 0) {
        pRibbonRender = createRenderPipeline(device, host, prefix + "ribbon-render", WGSL_RIBBON_RENDER, fmt, samples, "triangle-strip", depthFmt);
      }
      if (cloth) {
        pClothRender = createRenderPipeline(device, host, prefix + "cloth-render", WGSL_CLOTH_RENDER, fmt, samples, "triangle-list", depthFmt, true);
      }
    }

    function render(passOrEncoder: any, frame: ElioVFXFrameInput = {}): boolean {
      if (disposed || !passOrEncoder) return false;
      const fmt = frame.targetFormat || frame.colorFormat || renderFormat;
      const samples = clampInt(frame.sampleCount, renderSamples, 1, 8);
      const colorView = frame.colorView || frame.renderTargetView || frame.outputView || frame.targetView || (frame.postTarget && frame.postTarget.colorView) || null;
      const depthAttView = frame.depthAttachmentView || frame.depthTargetView || null;
      const depthFmt = depthAttView ? (frame.depthFormat || "depth24plus") : "";
      ensureRenderPipelines(fmt, samples, depthFmt);
      const pipeBill = resolvePipeline(host, pBillboardRender);
      if (!pipeBill) return false;

      let pass = frame.renderPass || (typeof passOrEncoder.draw === "function" ? passOrEncoder : null);
      let ownPass = false;
      if (!pass && typeof passOrEncoder.beginRenderPass === "function" && colorView) {
        const rpDesc: Record<string, unknown> = {
          label: prefix + "render-pass",
          colorAttachments: [{ view: colorView, loadOp: "load", storeOp: "store" }],
        };
        if (depthAttView) {
          rpDesc.depthStencilAttachment = { view: depthAttView, depthLoadOp: "load", depthStoreOp: "store" };
        }
        pass = passOrEncoder.beginRenderPass(rpDesc);
        ownPass = true;
      }
      if (!pass) return false;

      const pipeCloth = pClothRender && resolvePipeline(host, pClothRender);
      if (pipeCloth) {
        pass.setPipeline(pipeCloth);
        pass.setBindGroup(0, cachedBindGroup("cloth-render", pipeCloth, [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: { buffer: clothPos } },
        ]));
        pass.draw((cloth.columns - 1) * (cloth.rows - 1) * 6, 1, 0, 0);
      }

      const lastParity = parity > 0 ? (parity - 1) % 2 : 0;
      const drawList = culling ? visible : lastParity === 0 ? aliveB : aliveA;
      const listKey = culling ? "visible" : lastParity;
      const bgBill = cachedBindGroup("billboard-render-" + listKey, pipeBill, [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 1, resource: { buffer: particles } },
        { binding: 2, resource: { buffer: drawList } },
      ]);
      pass.setPipeline(pipeBill);
      pass.setBindGroup(0, bgBill);
      if (typeof pass.drawIndirect === "function") {
        pass.drawIndirect(indirectDraw, 0);
      } else {
        pass.draw(6, maxParticles, 0, 0);
      }
      renderDrawCalls++;

      const pipeRibR = pRibbonRender && resolvePipeline(host, pRibbonRender);
      if (pipeRibR) {
        const bgRibR = cachedBindGroup("ribbon-render-" + listKey, pipeRibR, [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: { buffer: history } },
          { binding: 2, resource: { buffer: drawList } },
          { binding: 3, resource: { buffer: particles } },
        ]);
        pass.setPipeline(pipeRibR);
        pass.setBindGroup(0, bgRibR);
        if (typeof pass.drawIndirect === "function") {
          pass.drawIndirect(ribbonIndirectDraw, 0);
        } else {
          pass.draw(16, ribbonSegments, 0, 0);
        }
        renderDrawCalls++;
      }

      if (ownPass && typeof pass.end === "function") {
        pass.end();
      }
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
      render,
      updateDistanceField,
      buffers: () => ({
        particles,
        aliveA,
        aliveB,
        deadList,
        counters,
        indirectDispatch,
        indirectDraw,
        ribbon: ribbonSegments > 0 ? history : null,
        ribbonIndirectDraw,
        clothPositions: clothPos,
        clothConstraints: clothConstraintBuf,
        fluidDensityA,
        fluidDensityB,
        fluidVelocityA,
        fluidVelocityB,
      }),
      stats: (): ElioVFXStats => ({
        maxParticles,
        ribbonSegments,
        clothVertices,
        clothSubsteps,
        fluidGridSize,
        pingPongParity: parity,
        indirectDispatches,
        fluidAdvectPasses,
        renderDrawCalls,
        lastPassesEncoded,
        chunkCount,
        submittedCommandBuffers,
        inlineTimingGuarded,
        disposed,
      }),
      dispose,
    };
  }

  const deviceSystems = new WeakMap<object, ElioVFXSystem>();
  // A changed setting needs new buffers, so each system remembers what made it.
  const systemKeys = new WeakMap<ElioVFXSystem, string>();

  function resolveCamPos(cam: ElioVFXLiveContext["camera"], fallback?: [number, number, number]): [number, number, number] {
    if (fallback) return fallback;
    if (Array.isArray(cam)) return [Number(cam[0]) || 0, Number(cam[1]) || 0, Number(cam[2]) || 0];
    if (cam && typeof cam === "object") return [Number(cam.x) || 0, Number(cam.y) || 0, Number(cam.z) || 0];
    return [0, 0, 10];
  }

  function computeCameraViewProj(cam: any, eye: [number, number, number], w?: number, h?: number): number[] {
    const tgt: [number, number, number] = (cam && Array.isArray(cam.target))
      ? [Number(cam.target[0]) || 0, Number(cam.target[1]) || 0, Number(cam.target[2]) || 0]
      : [Number(cam && cam.targetX) || 0, Number(cam && cam.targetY) || 0, Number(cam && cam.targetZ) || 0];
    let fx = tgt[0] - eye[0], fy = tgt[1] - eye[1], fz = tgt[2] - eye[2];
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    let rx = fy * 0 - fz * 1, ry = fz * 0 - fx * 0, rz = fx * 1 - fy * 0;
    const rl = Math.hypot(rx, ry, rz);
    if (rl < 1e-5) { rx = 1; ry = 0; rz = 0; } else { rx /= rl; ry /= rl; rz /= rl; }
    const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
    const tx = -(rx * eye[0] + ry * eye[1] + rz * eye[2]);
    const ty = -(ux * eye[0] + uy * eye[1] + uz * eye[2]);
    const tz = fx * eye[0] + fy * eye[1] + fz * eye[2];
    const fovRad = ((Number(cam && (cam.fov ?? cam.fovDeg)) || 50) * Math.PI) / 180;
    const aspect = (w && h && h > 0) ? w / h : 16 / 9;
    const f = 1 / Math.tan(fovRad * 0.5);
    const near = Number(cam && cam.near) > 0 ? Number(cam.near) : 0.1;
    const far = Number(cam && cam.far) > near ? Number(cam.far) : 500;
    const nf = 1 / (near - far);
    // Column-major WebGPU perspective (z in [0, 1]) * view matrix
    const p00 = f / aspect, p11 = f, p22 = far * nf, p32 = far * near * nf;
    return [
      p00 * rx, p11 * ux, -p22 * fx, -fx,
      p00 * ry, p11 * uy, -p22 * fy, -fy,
      p00 * rz, p11 * uz, -p22 * fz, -fz,
      p00 * tx, p11 * ty, p22 * tz + p32, tz,
    ];
  }

  function stepAndRenderVFX(ctx: ElioVFXLiveContext): ElioVFXLiveStepResult {
    const empty: ElioVFXLiveStepResult = {
      active: false,
      stepped: false,
      rendered: false,
      fluidAdvected: false,
      clothSimulated: false,
      ribbonRendered: false,
      indirectDraws: 0,
      stats: null,
      system: null,
    };
    if (!ctx || !ctx.device) return empty;
    const ownerKey: object = ctx.owner || ctx.device;
    if (ctx.dispose === true) {
      const prev = deviceSystems.get(ownerKey);
      if (prev) {
        prev.dispose();
        deviceSystems.delete(ownerKey);
      }
      return empty;
    }

    const envCfg = ctx.environment && (ctx.environment.elioVFX || ctx.environment.vfx);
    if (ctx.enabled === false || (!envCfg && ctx.enabled !== true && !(Number(ctx.emitCount) > 0))) {
      return empty;
    }

    const resolvedColorFormat = ctx.targetFormat ?? ctx.colorFormat ?? "bgra8unorm";
    const cfg: any = typeof envCfg === "object" && envCfg ? envCfg : {};
    const maxParticles = ctx.maxParticles ?? cfg.maxParticles ?? 4096;
    const settings = {
      maxParticles,
      ribbonSegments: ctx.ribbonSegments ?? cfg.ribbonSegments ?? (cfg.ribbonTrails ? maxParticles : 0),
      clothVertices: ctx.clothVertices ?? cfg.clothVertices ?? 0,
      clothConstraints: ctx.clothConstraints ?? cfg.clothConstraints,
      clothSubsteps: ctx.clothSubsteps ?? cfg.clothSubsteps ?? (cfg.xpbdCloth ? 8 : 4),
      sheet: cfg.xpbdCloth ? cfg.cloth || {} : null,
      fluidAdvect: ctx.fluidAdvect ?? cfg.fluidAdvect ?? true,
      fluidGridSize: ctx.fluidGridSize ?? cfg.fluidGridSize ?? [16, 16, 16],
      sdfCollision: cfg.sdfCollision === true,
    };
    const key = JSON.stringify(settings);
    let sys = deviceSystems.get(ownerKey);
    if (sys && systemKeys.get(sys) !== key) sys.dispose();
    if (!sys || sys.stats().disposed) {
      const sheet = settings.sheet ? Object.assign(clothSheet(settings.sheet), { color: particleColor(settings.sheet.color, [0.8, 0.3, 0.25, 1]) }) : null;
      sys = createSystem(ctx.device, {
        ...settings,
        cloth: sheet,
        targetFormat: resolvedColorFormat,
        sampleCount: ctx.sampleCount ?? 1,
        host: ctx.host,
        depthView: ctx.depthView,
        sdfTextureView: ctx.sdfTextureView,
        velocityFieldView: ctx.velocityFieldView,
      });
      deviceSystems.set(ownerKey, sys);
      systemKeys.set(sys, key);
    }
    if (settings.sdfCollision) sys.updateDistanceField(ctx.bundle, Number(ctx.time) || 0);

    const camPos = resolveCamPos(ctx.camera, ctx.cameraPos);
    const resolvedViewProj = (ctx.viewProj && ctx.viewProj.length >= 16)
      ? ctx.viewProj
      : (ctx.camera ? computeCameraViewProj(ctx.camera, camPos, ctx.width, ctx.height) : undefined);
    const resolvedColorView = ctx.colorView || ctx.renderTargetView || ctx.outputView || ctx.targetView || (ctx.postTarget && ctx.postTarget.colorView) || undefined;
    const resolvedDepthAtt = ctx.depthAttachmentView || ctx.depthTargetView || undefined;
    const frameInput: ElioVFXFrameInput = {
      dt: ctx.dt,
      time: ctx.time,
      emitCount: ctx.emitCount ?? cfg.emitCount,
      rate: cfg.rate ?? 3840,
      color: particleColor(cfg.color, [1.0, 0.7, 0.3, 1.0]),
      depthCollision: cfg.depthCollision === true,
      sdfCollision: settings.sdfCollision,
      indirectCulling: cfg.indirectCulling === true,
      floor: cfg.floor,
      gravity: ctx.gravity ?? (cfg.gravity && (cfg.gravity.x || cfg.gravity.y || cfg.gravity.z) ? [cfg.gravity.x || 0, cfg.gravity.y || 0, cfg.gravity.z || 0] : undefined),
      restitution: ctx.restitution,
      friction: ctx.friction,
      viewProj: resolvedViewProj,
      invViewProj: ctx.invViewProj,
      cameraPos: camPos,
      emitterPos: ctx.emitterPos ?? (cfg.position ? [cfg.position.x || 0, cfg.position.y || 0, cfg.position.z || 0] : undefined),
      emitterRadius: ctx.emitterRadius ?? cfg.radius,
      fluidAdvect: ctx.fluidAdvect ?? true,
      fluidBuoyancy: ctx.fluidBuoyancy,
      fluidDissipation: ctx.fluidDissipation,
      inlineTiming: ctx.inlineTiming,
      host: ctx.host,
      depthView: ctx.depthView,
      sdfTextureView: ctx.sdfTextureView,
      velocityFieldView: ctx.velocityFieldView,
      renderPass: ctx.renderPass,
      colorView: resolvedColorView,
      depthAttachmentView: resolvedDepthAtt,
      targetFormat: resolvedColorFormat,
      colorFormat: resolvedColorFormat,
      depthFormat: ctx.depthFormat,
      sampleCount: ctx.sampleCount,
      timestampWrites: ctx.timestampWrites,
    };

    const ownEncoder = !ctx.encoder;
    const encoder = ctx.encoder || ctx.device.createCommandEncoder({ label: "gosx-elio-vfx-frame" });
    const stepped = Boolean(encoder && sys.step(encoder, frameInput));
    const canRender = Boolean(ctx.renderPass || (encoder && resolvedColorView));
    const rendered = canRender ? sys.render(ctx.renderPass || encoder, frameInput) : false;
    if (ownEncoder && (stepped || rendered) && ctx.device.queue && typeof ctx.device.queue.submit === "function") {
      ctx.device.queue.submit([encoder.finish()]);
    }
    const st = sys.stats();
    return {
      active: true,
      stepped,
      rendered,
      fluidAdvected: stepped && st.fluidAdvectPasses > 0,
      clothSimulated: stepped && st.clothVertices > 0,
      ribbonRendered: rendered && st.ribbonSegments > 0,
      indirectDraws: st.renderDrawCalls,
      stats: st,
      system: sys,
    };
  }

  function disposeDevice(ownerOrDevice: object): void {
    if (!ownerOrDevice) return;
    const sys = deviceSystems.get(ownerOrDevice);
    if (sys) {
      sys.dispose();
      deviceSystems.delete(ownerOrDevice);
    }
  }

  window.__gosx_scene3d_elio_vfx_api = {
    METAL_MAX_COMPUTE_PASSES_PER_CB,
    WGSL_FLUID_ADVECT,
    WGSL_BILLBOARD_RENDER,
    WGSL_RIBBON_RENDER,
    meshDistanceField,
    createSystem,
    stepAndRenderVFX,
    disposeDevice,
  };
})();
