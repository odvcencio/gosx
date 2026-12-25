// Bridge for optional WebGPU water-wake simulation and caustics.
//
// Each frame it turns environment.waterWakes.emitters into moving bodies (from the
// scene nodes they name, or their authored values), keeps the simulation window
// over them, steps the simulation, and publishes the result for the water
// renderers: field(device).
import { createWaterWakeController } from "./water-wakes-wgpu.mts";

declare const GPUBufferUsage: Record<"COPY_SRC" | "COPY_DST" | "UNIFORM" | "STORAGE", number>; // a browser global; the DOM library has no WebGPU types

const MIN_SPEED = 0.05; // m/s; slower bodies leave no wake
const MAX_SPEED = 200; // m/s; a faster jump is a teleport
const HOLD_SECONDS = 0.1; // a node updated slower than the frame rate keeps its velocity this long
const IDLE_SECONDS = 20; // the field is kept at least this long after the last emitter
const MAX_STEP_SECONDS = 0.1;

type Pose = { x: number; z: number; heading?: number; speed?: number };
type Track = { x: number; z: number; idle: number; directionX: number; directionZ: number; speed: number };
type WakeField = { surfaceView: unknown; causticsView: unknown; originX: number; originZ: number; worldSize: number; active: boolean };
type WaterWakesBridgeState = {
  device: any; controller: any; key: string; field: WakeField | null; lastOrigin: { x: number; z: number } | null;
  tracks: Map<string, Track>; phases: Map<number, number>; time: number | null; idle: number; idleLimit: number; placed: boolean; failed: boolean;
};

const fields = new WeakMap<object, WakeField>();

const finite = (value: unknown, fallback: number): number => typeof value === "number" && Number.isFinite(value) ? value : fallback;
const positive = (value: unknown, fallback: number): number => finite(value, 0) > 0 ? value as number : fallback;

function translation(matrix: any, offset: number): Pose | null {
  if (!matrix || matrix.length < offset + 16) return null;
  return { x: Number(matrix[offset + 12]), z: Number(matrix[offset + 14]) };
}

// A skinned part is placed by the root of its skin. A part with an identity
// matrix has its position in its vertices, so its bounds say where it is.
function recordPose(record: any): Pose | null {
  const root = translation(record.skin?.rootTransform, 0);
  if (root) return root;
  const matrix = record.modelMatrix, b = record.bounds;
  const placed = matrix && matrix.length >= 16 && (!b || Array.prototype.some.call(matrix, (v: number, i: number) => v !== (i % 5 === 0 ? 1 : 0)));
  if (placed) return translation(matrix, 0);
  return b ? { x: (b.minX + b.maxX) / 2, z: (b.minZ + b.maxZ) / 2 } : null;
}

/** Where the scene node is this frame, or null when the scene has no such node. */
export function wakeNodePose(bundle: any, id: string): Pose | null {
  const registry = typeof window !== "undefined" ? (window as any).__gosx_scene3d_node_poses : null;
  if (registry && registry[id]) {
    const pose = registry[id];
    const origin = bundle?.worldOrigin;
    if (origin && Number.isFinite(origin.x) && Number.isFinite(origin.z)) {
      return { ...pose, x: pose.x - origin.x, z: pose.z - origin.z };
    }
    return pose;
  }
  let x = 0, z = 0, count = 0;
  const add = (pose: Pose | null): void => {
    if (pose && Number.isFinite(pose.x) && Number.isFinite(pose.z)) { x += pose.x; z += pose.z; count++; }
  };
  const prefix = id + "/"; // the parts of an imported model
  for (const record of bundle?.meshObjects || []) {
    const name = record && record.id;
    if (name === id || (typeof name === "string" && name.startsWith(prefix))) add(recordPose(record));
  }
  if (!count) {
    for (const entry of bundle?.instancedMeshes || []) {
      if (!entry) continue;
      const ids = entry.sourceObjectIds;
      const whole = entry.id === id;
      const total = Math.floor(finite(entry.count, 0));
      for (let i = 0; i < total; i++) if (whole || (ids && ids[i] === id)) add(translation(entry.transforms, i * 16));
    }
  }
  return count ? { x: x / count, z: z / count } : null;
}

/** The moving bodies of this frame, in world space. dt must be positive. */
export function resolveWakeEmitters(specs: any[], bundle: any, tracks: Map<string, Track>, dt: number, worldSize: number): any[] {
  const out: any[] = [];
  const teleport = Math.max(worldSize / 4, 2);
  for (let index = 0; index < specs.length; index++) {
    const spec = specs[index];
    if (!spec) continue;
    let x = finite(spec.x, 0), z = finite(spec.z, 0);
    let directionX = finite(spec.directionX, 0), directionZ = finite(spec.directionZ, 0);
    let speed = Math.max(0, finite(spec.speed, 0));
    let throttle = 1;
    const id = typeof spec.nodeId === "string" ? spec.nodeId : "";
    if (id) {
      const key = index + ":" + id;
      const pose = wakeNodePose(bundle, id);
      if (!pose) { tracks.delete(key); continue; }
      x = pose.x; z = pose.z;
      if (Number.isFinite(pose.speed) && Number.isFinite(pose.heading)) {
        speed = Math.abs(pose.speed as number);
        const sign = (pose.speed as number) < 0 ? -1 : 1;
        directionX = sign * Math.sin(pose.heading as number); directionZ = sign * Math.cos(pose.heading as number);
      } else {
        const last = tracks.get(key);
        if (!last) { tracks.set(key, { x, z, idle: 0, directionX: 0, directionZ: 1, speed: 0 }); continue; }
        const dx = x - last.x, dz = z - last.z, distance = Math.hypot(dx, dz);
        if (distance < 1e-6) {
          last.idle += dt;
          if (last.idle > HOLD_SECONDS) last.speed = 0;
        } else {
          const seconds = last.idle + dt;
          const jumped = distance > teleport || distance / seconds > MAX_SPEED;
          last.speed = jumped ? 0 : distance / seconds;
          if (!jumped) { last.directionX = dx / distance; last.directionZ = dz / distance; }
          last.x = x; last.z = z; last.idle = 0;
        }
        speed = last.speed; directionX = last.directionX; directionZ = last.directionZ;
      }
      throttle = Math.min(1, speed);
    }
    if (speed < MIN_SPEED || Math.hypot(directionX, directionZ) === 0) continue;
    out.push({
      index, x, z, directionX, directionZ, speed,
      strength: finite(spec.strength, 0) !== 0 ? spec.strength * throttle : throttle,
      width: positive(spec.width, 1),
      foam: finite(spec.foam, 0) !== 0 ? Math.max(0, spec.foam) : 1,
    });
  }
  return out;
}

/** The window centre that holds the bodies nearest the camera, snapped to whole cells. */
export function wakeWindowCenter(emitters: any[], camera: { x: number; z: number }, current: { x: number; z: number } | null,
  worldSize: number, cell: number): { x: number; z: number } | null {
  if (!emitters.length) return current;
  let anchor = emitters[0], best = Infinity;
  for (const e of emitters) {
    const d = Math.hypot(e.x - camera.x, e.z - camera.z);
    if (d < best) { best = d; anchor = e; }
  }
  let x = 0, z = 0, count = 0;
  for (const e of emitters) {
    if (Math.abs(e.x - anchor.x) <= worldSize / 2 && Math.abs(e.z - anchor.z) <= worldSize / 2) { x += e.x; z += e.z; count++; }
  }
  x /= count; z /= count;
  if (current && Math.abs(x - current.x) <= worldSize / 8 && Math.abs(z - current.z) <= worldSize / 8) return current;
  return { x: Math.round(x / cell) * cell, z: Math.round(z / cell) * cell };
}

function renderWaterWakesFrame(ctx: any): any {
  if (!ctx || typeof ctx !== "object") return undefined;
  const owner = ctx.owner;
  const setting = ctx.environment?.waterWakes;
  if (!owner || !ctx.device || !ctx.encoder || !setting || (setting !== true && setting.enabled !== true)) return undefined;

  const { emitters: specs, enabled: _enabled, ...config } = setting === true ? {} as any : setting;
  // Light in a pool travels the pool's own depth.
  const pool = ctx.bundle?.waterSystems?.[0];
  if (pool && !(config.caustics?.depth > 0)) config.caustics = { ...config.caustics, depth: positive(pool.poolHeight, 1) };
  const key = byValue(config);
  let state = owner._gosxWaterWakesState as WaterWakesBridgeState | undefined;
  if (!state || state.device !== ctx.device || state.key !== key) {
    if (state) release(state);
    state = owner._gosxWaterWakesState = {
      device: ctx.device, key, controller: null, field: null, lastOrigin: null, tracks: new Map(), phases: new Map(),
      time: null, idle: Infinity, idleLimit: Math.max(IDLE_SECONDS, 5 / Math.min(positive(config.damping, 0.65), positive(config.foamDecay, 1.2))), placed: false, failed: false,
    } as WaterWakesBridgeState;
    try {
      state.controller = createWaterWakeController(ctx.device, config);
    } catch (error) {
      state.failed = true;
      console.warn("[gosx] water wakes are off:", error);
    }
  }
  if (state.failed) return undefined;
  const controller = state.controller;

  const time = Number.isFinite(ctx.time) ? ctx.time : null;
  const delta = Number.isFinite(ctx.deltaSeconds) ? ctx.deltaSeconds
    : time !== null && state.time !== null ? time - state.time : finite(ctx.dt, 0);
  state.time = time;
  let field = state.field;
  if (!field) {
    field = state.field = { surfaceView: controller.surfaceView(), causticsView: controller.causticsView(), originX: 0, originZ: 0, worldSize: controller.worldSize, active: false };
    fields.set(ctx.device, field);
  }
  const result = { rendered: false, causticsView: field.causticsView };
  const origin = ctx.bundle?.worldOrigin;
  const prevOrigin = state.lastOrigin ?? { x: 0, z: 0 };
  const nextOrigin = origin && Number.isFinite(origin.x) && Number.isFinite(origin.z) ? { x: origin.x, z: origin.z } : { x: 0, z: 0 };
  if (nextOrigin.x !== prevOrigin.x || nextOrigin.z !== prevOrigin.z) {
    const dx = nextOrigin.x - prevOrigin.x, dz = nextOrigin.z - prevOrigin.z;
    for (const track of state.tracks.values()) { track.x -= dx; track.z -= dz; }
    field.originX -= dx;
    field.originZ -= dz;
    controller.rebaseOrigin?.(-dx, -dz);
  }
  state.lastOrigin = nextOrigin;
  if (!(delta > 0)) return result; // paused: the water holds still

  const worldSize = controller.worldSize;
  const bodies = resolveWakeEmitters(Array.isArray(specs) ? specs : [], ctx.bundle, state.tracks, delta, worldSize);
  if (bodies.length === 0 && state.idle >= state.idleLimit) { field.active = false; return result; }

  const camera = ctx.cameraPosition || ctx.cameraPos;
  const eye = camera ? { x: finite(camera[0] ?? camera.x, 0), z: finite(camera[2] ?? camera.z, 0) }
    : { x: finite(ctx.camera?.x, 0), z: finite(ctx.camera?.z, 0) };
  const current = state.placed ? { x: field.originX, z: field.originZ } : null;
  const center = wakeWindowCenter(bodies, eye, current, worldSize, worldSize / controller.resolution)!;
  const reset = state.idle >= state.idleLimit;
  state.idle = bodies.length ? 0 : state.idle + delta;
  state.placed = true;
  field.originX = center.x; field.originZ = center.z; field.active = true;
  const seconds = Math.min(delta, MAX_STEP_SECONDS);
  // Each emitter's waves keep their own phase, which only ever moves forward.
  const phased = bodies.map((b) => {
    const phase = ((state.phases.get(b.index) || 0) + b.speed * seconds * 1.4) % (2 * Math.PI);
    state.phases.set(b.index, phase);
    return { ...b, phase };
  });
  const local = phased.filter((b) => Math.abs(b.x - center.x) <= worldSize / 2 && Math.abs(b.z - center.z) <= worldSize / 2)
    .map((b) => ({ ...b, x: b.x - center.x, z: b.z - center.z }));
  controller.step(ctx.encoder, seconds, local, { x: center.x, z: center.z, reset });
  result.rendered = true;
  return result;
}

// The same settings give the same key, whatever the order of their names.
function byValue(value: any): string {
  return JSON.stringify(value, (_name, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);
}

// The frame being encoded may still read what is retired, so it is freed after
// that frame has been submitted.
function retire(device: any, free: () => void): void {
  const queue = device?.queue;
  if (queue?.onSubmittedWorkDone) queue.onSubmittedWorkDone().then(free, free);
  else free();
}

function release(state: WaterWakesBridgeState): void {
  if (state.field) { state.field.active = false; fields.delete(state.device); }
  const controller = state.controller;
  if (controller) retire(state.device, () => controller.dispose());
}

function disposeWaterWakes(owner: any): void {
  const state = owner?._gosxWaterWakesState as WaterWakesBridgeState | undefined;
  if (!state) return;
  release(state);
  delete owner._gosxWaterWakesState;
}

/** The running simulation of a device, or null. Water renderers read it. */
function field(device: object): WakeField | null { return fields.get(device) || null; }

// --- Pool water ------------------------------------------------------------
// The wake is simulated in world space. Its height is added to a copy of each
// pool's state that only the drawing passes read, so it reaches the surface,
// the normals and the caustics without feeding the pool's own simulation. Foam
// is a pass over the surface; the wake's focusing of light is multiplied into
// the pool caustics. The pool renderer passes its GPU helpers as host.
const WATER_WAKE_COMPOSE_WGSL = `
struct P { pool: vec4f, window: vec4f, };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> inState: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> outState: array<vec4f>;
@group(0) @binding(3) var wake: texture_2d<f32>;
@group(0) @binding(4) var wakeSampler: sampler;
fn height(x: u32, y: u32) -> f32 {
let res = u32(p.pool.w);
let uv = vec2f(f32(x), f32(y)) / max(p.pool.w - 1.0, 1.0);
let t = ((uv - vec2f(0.5)) * 2.0 * p.pool.xz - p.window.xy) / p.window.z;
var add = 0.0;
if (all(t >= vec2f(0.0)) && all(t <= vec2f(1.0))) { add = textureSampleLevel(wake, wakeSampler, t, 0.0).x; }
return inState[y * res + x].x + add / p.pool.y;
}
@compute @workgroup_size(64) fn composeWake(@builtin(global_invocation_id) gid: vec3u) {
let res = u32(p.pool.w); let i = gid.x; if (i >= res * res) { return; }
let x = i % res; let y = i / res; let h = height(x, y);
let dx = vec3f(2.0 * p.pool.x / p.pool.w, height(min(x + 1u, res - 1u), y) - h, 0.0);
let dz = vec3f(0.0, height(x, min(y + 1u, res - 1u)) - h, 2.0 * p.pool.z / p.pool.w);
let n = normalize(cross(dz, dx));
outState[i] = vec4f(h, inState[i].y, n.x, n.z);
}`;
const WATER_WAKE_FOAM_WGSL = `
struct F { viewMatrix: mat4x4f, projMatrix: mat4x4f, };
struct P { pool: vec4f, window: vec4f, corner: vec4f, };
struct V { @builtin(position) clipPos: vec4f, @location(0) t: vec2f, @location(1) xz: vec2f, };
@group(0) @binding(0) var<uniform> frame: F;
@group(1) @binding(0) var<uniform> p: P;
@group(1) @binding(1) var<storage, read> state: array<vec4f>;
@group(1) @binding(2) var wake: texture_2d<f32>;
@group(1) @binding(3) var wakeSampler: sampler;
@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> V {
let res = u32(p.pool.w); let cells = max(res - 1u, 1u); let quad = vi / 6u; let corner = vi % 6u;
let gx = min((quad % cells) + select(0u, 1u, corner == 1u || corner == 2u || corner == 4u), res - 1u);
let gy = min((quad / cells) + select(0u, 1u, corner == 2u || corner == 4u || corner == 5u), res - 1u);
let uv = vec2f(f32(gx), f32(gy)) / max(p.pool.w - 1.0, 1.0);
let xz = (uv - vec2f(0.5)) * 2.0 * p.pool.xz;
var out: V; out.t = (xz - p.window.xy) / p.window.z; out.xz = xz;
out.clipPos = frame.projMatrix * frame.viewMatrix * vec4f(xz.x, (state[gy * res + gx].x + 0.002) * p.pool.y, xz.y, 1.0);
return out;
}
@fragment fn fragmentMain(in: V) -> @location(0) vec4f {
// A rounded pool has no water outside its corners (p.corner.x is their radius).
let edge = abs(in.xz) - (p.pool.xz - vec2f(p.corner.x));
if (p.corner.x > 0.0 && length(max(edge, vec2f(0.0))) + min(max(edge.x, edge.y), 0.0) > p.corner.x) { discard; }
let inside = all(in.t >= vec2f(0.0)) && all(in.t <= vec2f(1.0));
let foam = select(0.0, textureSampleLevel(wake, wakeSampler, in.t, 0.0).w, inside);
return vec4f(0.92, 0.96, 0.98, smoothstep(0.02, 0.6, foam) * 0.85);
}`;
// The pool's caustics texture covers the floor as seen along the light; the
// wake's focus (1 under flat water) scales it. Blended as 2 * source * target.
const WATER_WAKE_CAUSTICS_WGSL = `
struct P { pool: vec4f, window: vec4f, };
struct V { @builtin(position) clipPos: vec4f, @location(0) uv: vec2f, };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var wake: texture_2d<f32>;
@group(0) @binding(2) var wakeSampler: sampler;
@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> V {
let x = f32((vi << 1u) & 2u); let y = f32(vi & 2u);
var out: V; out.uv = vec2f(x, y); out.clipPos = vec4f(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0); return out;
}
@fragment fn fragmentMain(in: V) -> @location(0) vec4f {
let t = ((in.uv - vec2f(0.5)) / 0.75 * 2.0 * p.pool.xz - p.window.xy) / p.window.z;
var light = vec3f(1.0);
if (all(t >= vec2f(0.0)) && all(t <= vec2f(1.0))) { light = textureSampleLevel(wake, wakeSampler, t, 0.0).rgb; }
return vec4f(clamp(light, vec3f(0.0), vec3f(2.0)) * 0.5, 0.5);
}`;

function poolKit(host: any, waterState: any, device: any): any {
  if (waterState.wakeKit && waterState.wakeKit.device === device) return waterState.wakeKit;
  const module = (label: string, code: string) => device.createShaderModule({ label, code });
  const compose = module("gosx-water-wake-compose", WATER_WAKE_COMPOSE_WGSL);
  const foamModule = module("gosx-water-wake-foam", WATER_WAKE_FOAM_WGSL);
  const gain = module("gosx-water-wake-caustic-gain", WATER_WAKE_CAUSTICS_WGSL);
  const uniform = { buffer: { type: "uniform" } }, texture = { texture: { sampleType: "float" } }, sampler = { sampler: { type: "filtering" } };
  const composeLayout = host.wgpuBGL(device, "gosx-water-wake-compose", [[uniform, 4], [{ buffer: { type: "read-only-storage" } }, 4], [{ buffer: { type: "storage" } }, 4], [texture, 4], [sampler, 4]]);
  const foamLayout = host.wgpuBGL(device, "gosx-water-wake-foam", [[uniform, 3], [{ buffer: { type: "read-only-storage" } }, 1], [texture, 2], [sampler, 2]]);
  const gainLayout = host.wgpuBGL(device, "gosx-water-wake-caustic-gain", [[uniform, 2], [texture, 2], [sampler, 2]]);
  // 2 * source * target, so that a source of one half leaves the floor as it is.
  const twice = { operation: "add", srcFactor: "dst", dstFactor: "src" };
  return waterState.wakeKit = {
    device, foamModule, foamLayout, composeLayout, gainLayout, foam: new Map(),
    sampler: device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" }),
    compose: host.wgpuCreateValidatedPipeline(device, "compute", { label: "gosx-water-wake-compose",
      layout: device.createPipelineLayout({ bindGroupLayouts: [composeLayout] }), compute: { module: compose, entryPoint: "composeWake" } }),
    // rgba8unorm is the format of the pool's caustics target.
    gain: host.wgpuCreateValidatedPipeline(device, "render", { label: "gosx-water-wake-caustic-gain",
      layout: device.createPipelineLayout({ bindGroupLayouts: [gainLayout] }),
      vertex: { module: gain, entryPoint: "vertexMain", buffers: [] },
      fragment: { module: gain, entryPoint: "fragmentMain", targets: [{ format: "rgba8unorm", blend: { color: twice, alpha: { operation: "add", srcFactor: "zero", dstFactor: "one" } } }] },
      primitive: { topology: "triangle-list" } }),
  };
}

// readyPipeline is null while a pipeline still compiles. A pass must not be
// opened for it then: a throw would leave the pass open and lock the encoder.
function readyPipeline(host: any, pipeline: any): any {
  try { return host.wgpuRequirePipeline(pipeline); } catch (error: any) {
    if (!error || !error.pipelineValidation) throw error;
    return null;
  }
}

function createPoolWake(host: any, device: any, system: any, waterState: any, surfaceView: any): any {
  const kit = poolKit(host, waterState, device);
  const data = new Float32Array(12), composeGroups = new Map(), cache: Record<string, any> = {};
  const buffer = device.createBuffer({ label: "gosx-water-wake-state", size: system.cellCount * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const uniform = device.createBuffer({ label: "gosx-water-wake-params", size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  let causticsView: any = null, gainGroup: any = null, foamGroup: any = null;
  const textureView = (load: any, url: any) => url ? load(device, url, waterState.gpuRes.textureCache)?.view : null;
  return {
    device, surfaceView, buffer,
    compose(encoder: any, field: WakeField): boolean {
      causticsView = field.causticsView;
      data.set([system.waterPoolWidth || 1, system.waterPoolHeight || 1, system.waterPoolLength || 1, system.resolution,
        field.originX - field.worldSize / 2, field.originZ - field.worldSize / 2, field.worldSize, 1,
        system.waterCornerRadius || 0, 0, 0, 0]);
      device.queue.writeBuffer(uniform, 0, data);
      const source = system.activeIndex === 0 ? system.bufferA : system.bufferB;
      let group = composeGroups.get(source);
      if (!group) {
        group = device.createBindGroup({ label: "gosx-water-wake-compose-bg", layout: kit.composeLayout, entries: [
          { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: source } }, { binding: 2, resource: { buffer } },
          { binding: 3, resource: surfaceView }, { binding: 4, resource: kit.sampler },
        ] });
        composeGroups.set(source, group);
      }
      const pipeline = readyPipeline(host, kit.compose);
      if (!pipeline) return false;
      const pass = encoder.beginComputePass({ label: "gosx-water-wake-compose" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(system.cellCount / 64));
      pass.end();
      return true;
    },
    // A bind group of the pool renderer that reads the composed state. It is
    // rebuilt when a view it samples changes: a sky or a tile that has loaded.
    group(kind: string, create: () => any): any {
      const entry = system.entry || {};
      const views = [system.causticsView, textureView(host.wgpuLoadCubeTexture, entry.cubeMap),
        textureView(host.wgpuLoadTexture, typeof entry.tileTexture === "string" ? entry.tileTexture.trim() : "")];
      let held = cache[kind];
      if (!held || held.views.some((view: any, i: number) => view !== views[i])) held = cache[kind] = { views, group: create() };
      return held.group;
    },
    focus(encoder: any, causticPasses: number): void {
      if (!(causticPasses > 0)) return; // the pool drew no caustics to scale
      const pipeline = readyPipeline(host, kit.gain);
      if (!pipeline) return;
      gainGroup = gainGroup || device.createBindGroup({ label: "gosx-water-wake-caustic-gain-bg", layout: kit.gainLayout, entries: [
        { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: causticsView }, { binding: 2, resource: kit.sampler },
      ] });
      const pass = encoder.beginRenderPass({ label: "gosx-water-wake-caustic-gain", colorAttachments: [{ view: system.causticsView, loadOp: "load", storeOp: "store" }] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, gainGroup);
      pass.draw(3);
      pass.end();
    },
    drawFoam(renderPass: any, frameBindGroup: any): number {
      if (!(system.vertexCount > 0)) return 0;
      const samples = Math.max(1, Math.floor(waterState.pipeState.activeSampleCount || 1));
      const format = waterState.pipeState.targetFormat, key = samples + ":" + format;
      let pipeline = kit.foam.get(key);
      if (!pipeline) {
        pipeline = host.wgpuCreateValidatedPipeline(device, "render", { label: "gosx-water-wake-foam",
          layout: device.createPipelineLayout({ bindGroupLayouts: [waterState._frameBindGroupLayout, kit.foamLayout] }),
          vertex: { module: kit.foamModule, entryPoint: "vertexMain", buffers: [] },
          fragment: { module: kit.foamModule, entryPoint: "fragmentMain", targets: [{ format, blend: host.wgpuBlendState("alpha") }] },
          primitive: { topology: "triangle-list", cullMode: "none" }, multisample: { count: samples },
          depthStencil: { format: "depth24plus", depthWriteEnabled: false, depthCompare: "less-equal" } });
        kit.foam.set(key, pipeline);
      }
      foamGroup = foamGroup || device.createBindGroup({ label: "gosx-water-wake-foam-bg", layout: kit.foamLayout, entries: [
        { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer } },
        { binding: 2, resource: surfaceView }, { binding: 3, resource: kit.sampler },
      ] });
      const ready = readyPipeline(host, pipeline);
      if (!ready) return 0;
      renderPass.setPipeline(ready);
      renderPass.setBindGroup(0, frameBindGroup);
      renderPass.setBindGroup(1, foamGroup);
      renderPass.draw((system.resolution - 1) * (system.resolution - 1) * 6);
      return 1;
    },
    dispose(): void { system.wakePool = null; retire(device, () => { buffer.destroy(); uniform.destroy(); }); },
  };
}

/** Lays this frame's wake over a pool. null when no wake runs: the pool draws as it always did. */
function composePool(host: any, device: any, encoder: any, system: any, bundle: any, waterState: any): any {
  const setting = bundle?.environment?.waterWakes;
  if (!setting || (setting !== true && setting.enabled !== true)) {
    system.wakePool?.dispose(); // turned off
    return null;
  }
  const running = field(device);
  if (!running || !running.active) return null;
  let wake = system.wakePool;
  if (!wake || wake.device !== device || wake.surfaceView !== running.surfaceView) {
    if (wake && wake.device === device) wake.dispose();
    wake = system.wakePool = createPoolWake(host, device, system, waterState, running.surfaceView);
  }
  return wake.compose(encoder, running) ? wake : null;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_water_wakes_api = { renderWaterWakesFrame, disposeWaterWakes, field, composePool };
}
