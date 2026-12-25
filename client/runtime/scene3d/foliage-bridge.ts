// Bridge for optional WebGPU foliage simulation and rendering.
import { createFoliageController } from "./foliage-wgpu.mts";

type FoliageBridgeState = {
  device: any; controller: any; setting: any; key: string; ready: boolean;
  clock: number; sceneTime?: number; wall?: number; lastOrigin?: { x: number; z: number };
};

function originXZ(origin: any): { x: number; z: number } | null {
  if (!origin || typeof origin !== "object") return null;
  const x = typeof origin.length === "number" ? Number(origin[0]) : Number(origin.x);
  const z = typeof origin.length === "number" ? Number(origin[2]) : Number(origin.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  return { x, z };
}

// A live event changes the settings object in place, so the text is compared
// every frame. Only a new blade count builds the field anew. A command or a live
// event can carry any value: a rejected one is reported once, and the grass
// keeps the last settings that were accepted.
function foliageState(owner: any, device: any, setting: any): FoliageBridgeState | null {
  let state = owner._gosxFoliageState as FoliageBridgeState | undefined;
  if (state && state.device !== device) { state.controller.dispose(); state = owner._gosxFoliageState = undefined; }
  const key = JSON.stringify(setting);
  if (state?.key === key) return state;
  if (owner._gosxFoliageRejected === key) return state || null;
  let controller: any;
  try {
    if (state?.controller.update(setting)) {
      state.key = key;
      state.setting = JSON.parse(key);
      return state;
    }
    controller = createFoliageController(device, setting);
  } catch (error: any) {
    owner._gosxFoliageRejected = key;
    const message = `Foliage setting rejected: ${error?.message || error}. The grass keeps its last accepted settings.`;
    console.warn("[gosx] " + message);
    (window as any).__gosx?.reportIssue?.({ scope: "scene3d", type: "configuration", source: "webgpu", code: "foliage-setting", message });
    return state || null;
  }
  state?.controller.dispose();
  state = owner._gosxFoliageState = { device, setting: JSON.parse(key), key, ready: false, clock: 0, controller } as FoliageBridgeState;
  const { bladeCount, requestedBladeCount } = state.controller.stats();
  owner.canvas?.parentNode?.setAttribute?.("data-gosx-scene3d-foliage-blades", String(bladeCount));
  if (bladeCount < requestedBladeCount && typeof window !== "undefined") {
    (window as any).__gosx?.reportIssue?.({
      scope: "scene3d", type: "capability", source: "webgpu", code: "foliage-blade-count",
      message: `This device's buffer limits hold ${bladeCount} of the ${requestedBladeCount} requested grass blades.`,
    });
  }
  return state;
}

type Box = { minX: number; minY: number; minZ: number; maxX: number; maxZ: number };
type Footprint = { key: string; x: number; z: number; minY: number };

// foliageFootprints finds where the named nodes stand: a published node pose, or
// the bounds of the meshes that belong to each. A frame bundle lists meshes in
// objects and meshObjects, and in instancedMeshes when they are instanced or
// share a geometry and material. Each instance of a named InstancedMesh presses.
function foliageFootprints(bundle: any, ids: readonly string[]): Footprint[] {
  const poses = typeof window !== "undefined" ? (window as any).__gosx_scene3d_node_poses : null;
  const origin = originXZ(bundle?.worldOrigin);
  const ox = origin ? origin.x : 0, oz = origin ? origin.z : 0;
  const found: Footprint[] = [], wanted = new Set<string>();
  for (const id of ids) {
    const pose = poses?.[id];
    if (pose && Number.isFinite(pose.x) && Number.isFinite(pose.z)) found.push({ key: id, x: pose.x - ox, z: pose.z - oz, minY: Number.NEGATIVE_INFINITY });
    else wanted.add(id);
  }
  if (!wanted.size) return found;
  const boxes = new Map<string, Box>();
  const add = (key: string, minX: number, minY: number, minZ: number, maxX: number, maxZ: number): void => {
    const box = boxes.get(key);
    if (!box) { boxes.set(key, { minX, minY, minZ, maxX, maxZ }); return; }
    box.minX = Math.min(box.minX, minX); box.minY = Math.min(box.minY, minY); box.minZ = Math.min(box.minZ, minZ);
    box.maxX = Math.max(box.maxX, maxX); box.maxZ = Math.max(box.maxZ, maxZ);
  };
  // The named nodes a record belongs to: its id, or a part of an imported model.
  const owners = (name: string): string[] => {
    const out = wanted.has(name) ? [name] : [];
    for (let i = 1; i < name.length; i++) if ((name[i] === ":" || name[i] === "/" || name[i] === "#") && wanted.has(name.slice(0, i))) out.push(name.slice(0, i));
    return out;
  };
  for (const list of [bundle?.objects, bundle?.meshObjects]) {
    for (const object of list || []) {
      const b = object?.bounds;
      if (b) for (const id of owners(String(object.id || ""))) add(id, b.minX, b.minY, b.minZ, b.maxX, b.maxZ);
    }
  }
  for (const entry of bundle?.instancedMeshes || []) {
    const m = entry?.transforms;
    if (!m) continue;
    // A batch lists its sources even while it draws none of them.
    const sources = entry.sourceObjectIds;
    const whole = owners(String(entry.id || ""));
    const total = Math.min(Math.floor(m.length / 16), sources ? sources.length : Math.floor(Number(entry.count) || 0));
    const size = Number(entry.localRadius) || Math.max(Number(entry.radius) || 0, (Number(entry.height) || 0) / 2) || 0.5;
    for (let i = 0; i < total; i++) {
      const names = whole.length ? whole.map((id) => id + "#" + i) : sources ? owners(String(sources[i] || "")) : [];
      if (!names.length) continue;
      const x = m[i * 16 + 12], y = m[i * 16 + 13], z = m[i * 16 + 14];
      const low = y - size * (Math.hypot(m[i * 16 + 4], m[i * 16 + 5], m[i * 16 + 6]) || 1);
      for (const key of names) add(key, x, low, z, x, z);
    }
  }
  for (const [key, box] of boxes) {
    const x = (box.minX + box.maxX) / 2, z = (box.minZ + box.maxZ) / 2;
    if (Number.isFinite(x) && Number.isFinite(z) && Number.isFinite(box.minY)) found.push({ key, x, z, minY: box.minY });
  }
  return found;
}

// Presses the grass under each trample node that reaches it.
function foliageTrample(state: FoliageBridgeState, bundle: any, terrain: any, cameraPosition?: any): void {
  const setting = state.setting;
  if (setting.trampleEnabled === false || !Array.isArray(setting.trampleNodes)) return;
  const radius = Number(setting.trampleRadius) || 1.5, height = Number(setting.bladeHeight) || 0.8;
  const heightAt = (window as any).__gosx_scene3d_terrain_api?.height;
  // The field the shader fills: centred on the terrain (or camera when followCamera is set) and no larger than it.
  const field = Number(setting.fieldSize) || 100;
  const halfX = (terrain ? Math.min(field, terrain.sizeX) : field) / 2 + radius, halfZ = (terrain ? Math.min(field, terrain.sizeZ) : field) / 2 + radius;
  let centerX = terrain ? terrain.minX + terrain.sizeX / 2 : 0, centerZ = terrain ? terrain.minZ + terrain.sizeZ / 2 : 0;
  if (setting.followCamera === true && cameraPosition) {
    const cam = originXZ(cameraPosition);
    if (cam) { centerX = cam.x; centerZ = cam.z; }
  }
  const pressing = new Set<string>();
  for (const at of foliageFootprints(bundle, setting.trampleNodes)) {
    if (Math.abs(at.x - centerX) > halfX || Math.abs(at.z - centerZ) > halfZ) continue;
    const ground = terrain && heightAt ? heightAt(terrain, at.x, at.z) : 0;
    if (at.minY > ground + height * 1.28) continue;
    pressing.add(at.key);
    state.controller.pressTrample(at.key, at.x, at.z, radius);
  }
  state.controller.releaseTrample(pressing);
}

// Marks fade by elapsed frame time, also while the scene clock stands still. A
// clock that is set back replays the scene, so the marks of the last run go.
function foliageClock(state: FoliageBridgeState, ctx: any): void {
  const wall = performance.now() / 1000, sceneTime = Number(ctx.time) || 0;
  if (state.sceneTime !== undefined && sceneTime < state.sceneTime) state.controller.clearTrample();
  state.clock += ctx.deltaSeconds > 0 ? ctx.deltaSeconds : state.wall === undefined ? 0 : Math.min(1, wall - state.wall);
  state.wall = wall;
  state.sceneTime = sceneTime;
  state.controller.setTrampleClock(state.clock);
}

// Simulates before the frame's render passes. drawFoliageMainPass draws.
function renderFoliageFrame(ctx: any): any {
  if (!ctx || typeof ctx !== "object") return undefined;
  const owner = ctx.owner;
  const setting = ctx.environment?.foliage;
  if (!owner || !ctx.device || !ctx.encoder || !setting || setting.enabled !== true) return undefined;

  const state = foliageState(owner, ctx.device, setting);
  if (!state) return { rendered: false };
  // Grass on terrain waits for the heights rather than float at zero.
  const terrain = ctx.environment.terrain ? owner.terrainResources?.model || null : null;
  state.ready = !ctx.environment.terrain || Boolean(terrain);
  if (!state.ready) return { rendered: false, stats: state.controller.stats() };
  // The ground draws later in the frame and moves the model then. The grass must not be one frame late.
  if (terrain) (window as any).__gosx_scene3d_terrain_api?.place?.(terrain, ctx.environment.terrain);
  state.controller.setTerrain(terrain);
  const nextOrigin = originXZ(ctx.bundle?.worldOrigin) || { x: 0, z: 0 };
  if (state.lastOrigin) {
    const dx = nextOrigin.x - state.lastOrigin.x;
    const dz = nextOrigin.z - state.lastOrigin.z;
    if (dx !== 0 || dz !== 0) state.controller.shiftTrample(-dx, -dz);
  }
  state.lastOrigin = nextOrigin;
  foliageClock(state, ctx);
  foliageTrample(state, ctx.bundle, terrain, ctx.cameraPosition);
  state.controller.recordSim(ctx.encoder, {
    deltaTime: ctx.deltaSeconds ?? 0,
    time: ctx.time,
    cameraPosition: ctx.cameraPosition,
    frustumPlanes: ctx.frustumPlanes,
    worldOrigin: ctx.bundle?.worldOrigin,
  });
  return { rendered: true, stats: state.controller.stats() };
}

function drawFoliageMainPass(ctx: any): void {
  const owner = ctx?.owner;
  const state = owner?._gosxFoliageState as FoliageBridgeState | undefined;
  // The renderer hands its buffers over: this chunk cannot read its internals.
  const lighting = ctx?.lighting;
  if (!state?.ready || !ctx.pass || !ctx.target || !lighting || !ctx.lightBuffer) return;
  state.controller.recordDraw(ctx.pass, ctx.target, {
    frame: lighting.frameUniforms, lights: ctx.lightBuffer,
    fog: lighting.fogUniforms, environment: lighting.envUniforms,
    shadows: lighting.shadowUniforms ? { wgsl: lighting.shadowWGSL, uniforms: lighting.shadowUniforms, views: lighting.shadowViews || [], sampler: lighting.sampler } : null,
    imageLight: ctx.imageLight,
  });
}

function disposeFoliage(owner: any): void {
  const state = owner?._gosxFoliageState as FoliageBridgeState | undefined;
  if (!state) return;
  state.controller?.dispose?.();
  delete owner._gosxFoliageState;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_foliage_api = { renderFoliageFrame, drawFoliageMainPass, disposeFoliage };
}
