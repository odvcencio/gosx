// Dynamic N-Light Shadow Atlas & Alpha-Cutout Depth-Discard Shadow Support for WebGPU.
const SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE = 4096, SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE = 128, SCENE_WEBGPU_SHADOW_ATLAS_MAX_TILES = 64, SCENE_WEBGPU_SHADOW_ATLAS_LIGHT_CAP = 16;
const WGSL_SHADOW_ATLAS_STRUCTS = `struct ShadowAtlasTile { matrix: mat4x4f, uvRect: vec4f, params: vec4f, };
struct ShadowAtlasLight { tileStart: u32, tileCount: u32, lightIndex: i32, kind: u32, posRange: vec4f, };
struct ShadowAtlasUniforms { lightCount: u32, tileCount: u32, atlasTexel: f32, atlasSize: f32, lights: array<ShadowAtlasLight, 16>, tiles: array<ShadowAtlasTile, 64>, };`;

const WGSL_SHADOW_ATLAS_FNS = `const kAtlasHard4 = array<vec2f, 4>(vec2f(0.85, 0.35), vec2f(-0.85, -0.35), vec2f(-0.35, 0.85), vec2f(0.35, -0.85));
fn shadowAtlasPCF4(atlas: texture_depth_2d_array, samp: sampler_comparison, bUV: vec2f, tile: ShadowAtlasTile, atlasTexel: f32, rd: f32, receiver: f32) -> f32 {
let h = vec2f(atlasTexel * 0.5); let uMn = tile.uvRect.xy + h; let uMx = tile.uvRect.xy + tile.uvRect.zw - h;
var lit = 0.0;
for (var i = 0u; i < 4u; i++) { let suv = clamp(bUV + kAtlasHard4[i] * atlasTexel * rd, uMn, uMx); lit += textureSampleCompareLevel(atlas, samp, suv, 0, receiver); }
return lit * 0.25;
}
fn shadowAtlasSampleTile(atlas: texture_depth_2d_array, samp: sampler_comparison, tile: ShadowAtlasTile, worldPos: vec3f, atlasTexel: f32) -> f32 {
let p = tile.matrix * vec4f(worldPos, 1.0);
if (p.w <= 0.0) { return 1.0; }
let ndc = p.xyz / p.w; let lUV = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
if (lUV.x < 0.0 || lUV.x > 1.0 || lUV.y < 0.0 || lUV.y > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) { return 1.0; }
return shadowAtlasPCF4(atlas, samp, tile.uvRect.xy + lUV * tile.uvRect.zw, tile, atlasTexel, max(1.0, 1.0 + tile.params.y * 3.0), clamp(ndc.z - tile.params.x, 0.0, 1.0));
}
fn shadowAtlasPointCubeFace(d: vec3f) -> u32 {
let a = abs(d);
if (a.x >= a.y && a.x >= a.z) { return select(1u, 0u, d.x >= 0.0); }
if (a.y >= a.x && a.y >= a.z) { return select(3u, 2u, d.y >= 0.0); }
return select(5u, 4u, d.z >= 0.0);
}
fn shadowAtlasParaboloid(atlas: texture_depth_2d_array, samp: sampler_comparison, light: ShadowAtlasLight, tileBase: u32, tiles: array<ShadowAtlasTile, 64>, worldPos: vec3f, atlasTexel: f32) -> f32 {
let rel = worldPos - light.posRange.xyz; let dist = length(rel); let rng = max(light.posRange.w, 0.001);
if (dist <= 0.0001 || dist >= rng) { return 1.0; }
let dir = rel / dist; let tile = tiles[tileBase + select(1u, 0u, dir.z >= 0.0)];
let dn = abs(dir.z) + 1.0; let pUV = vec2f(dir.x / dn * 0.5 + 0.5, 0.5 - dir.y / dn * 0.5);
return shadowAtlasPCF4(atlas, samp, tile.uvRect.xy + pUV * tile.uvRect.zw, tile, atlasTexel, 1.0, clamp(dist / rng - tile.params.x, 0.0, 1.0));
}
fn shadowAtlasFactor(atlas: texture_depth_2d_array, samp: sampler_comparison, light: ShadowAtlasLight, tiles: array<ShadowAtlasTile, 64>, worldPos: vec3f, viewDepth: f32, atlasTexel: f32) -> f32 {
if (light.tileCount == 0u) { return 1.0; }
if (light.kind == 2u) { return shadowAtlasSampleTile(atlas, samp, tiles[light.tileStart + min(shadowAtlasPointCubeFace(worldPos - light.posRange.xyz), light.tileCount - 1u)], worldPos, atlasTexel); }
if (light.kind == 3u) { return shadowAtlasParaboloid(atlas, samp, light, light.tileStart, tiles, worldPos, atlasTexel); }
var c = 0u;
if (light.kind == 0u && light.tileCount > 1u) { for (var k = 0u; k + 1u < light.tileCount; k++) { if (viewDepth >= tiles[light.tileStart + k].params.z) { c = k + 1u; } } }
var factor = shadowAtlasSampleTile(atlas, samp, tiles[light.tileStart + c], worldPos, atlasTexel);
if (light.kind == 0u && c + 1u < light.tileCount) {
    let split = tiles[light.tileStart + c].params.z;
    let blendStart = split * 0.88;
    if (viewDepth > blendStart && split > blendStart) {
        let nextF = shadowAtlasSampleTile(atlas, samp, tiles[light.tileStart + c + 1u], worldPos, atlasTexel);
        factor = mix(factor, nextF, clamp((viewDepth - blendStart) / (split - blendStart), 0.0, 1.0));
    }
}
return factor;
}`;

// Alpha-cutout depth-discard shaders (WGSL_SHADOW_ALPHA_CUTOUT_VERTEX /
// WGSL_SHADOW_ALPHA_CUTOUT_FRAGMENT) live in the shadow module so
// renderShadowPass can share them for both CSM slots and atlas tiles.

function wgpuNormalizeShadowAtlasSize(size: number): number {
  const s = Math.max(SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE, Math.min(8192, Math.floor(sceneNumber(size, SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE))));
  return 1 << Math.floor(Math.log2(s));
}

function wgpuCreateShadowAtlasAllocator(atlasSize: number = SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE) {
  const size = wgpuNormalizeShadowAtlasSize(atlasSize);
  function makeNode(x: number, y: number, s: number): any {
    return { x, y, size: s, occupied: false, children: null };
  }
  let root = makeNode(0, 0, size);
  let usedArea = 0;

  function allocNode(node: any, want: number): any {
    if (!node || node.occupied || node.size < want) return null;
    if (node.size === want) {
      if (node.children) return null;
      node.occupied = true;
      return node;
    }
    if (!node.children) {
      const half = node.size / 2;
      if (half < SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE) return null;
      node.children = [
        makeNode(node.x, node.y, half),
        makeNode(node.x + half, node.y, half),
        makeNode(node.x, node.y + half, half),
        makeNode(node.x + half, node.y + half, half),
      ];
    }
    for (let i = 0; i < 4; i++) {
      const hit = allocNode(node.children[i], want);
      if (hit) return hit;
    }
    return null;
  }

  return {
    atlasSize: size,
    reset: function() { root = makeNode(0, 0, size); usedArea = 0; },
    tryAllocateGroup: function(count: number, tileSize: number) {
      const want = Math.max(SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE, Math.min(size, wgpuNormalizeShadowAtlasSize(tileSize)));
      const nodes: any[] = [];
      const coords: Array<{ x: number; y: number; size: number }> = [];
      for (let i = 0; i < count; i++) {
        const hit = allocNode(root, want);
        if (!hit) {
          for (let j = 0; j < nodes.length; j++) nodes[j].occupied = false;
          return null;
        }
        nodes.push(hit);
        coords.push({ x: hit.x, y: hit.y, size: want });
      }
      usedArea += count * want * want;
      return coords;
    },
    utilization: function() { return usedArea / (size * size); },
  };
}

function wgpuPointFaceMatrices(px: number, py: number, pz: number, range: number): Float32Array[] {
  const far = Math.max(0.5, sceneNumber(range, 25)), near = Math.min(0.1, far * 0.05), nf = 1 / (near - far);
  const dirs = [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, 1, 0], [0, 1, 0, 0, 0, -1], [0, -1, 0, 0, 0, 1], [0, 0, 1, 0, 1, 0], [0, 0, -1, 0, 1, 0]];
  // 90-degree perspective projection in WebGPU [0, 1] depth range.
  const proj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, far * nf, -1, 0, 0, far * near * nf, 0]);
  return dirs.map(([fx, fy, fz, ux0, uy0, uz0]) => {
    const rx = fy * uz0 - fz * uy0, ry = fz * ux0 - fx * uz0, rz = fx * uy0 - fy * ux0;
    const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
    const m = new Float32Array(16);
    sceneMat4MultiplyInto(m, proj, new Float32Array([rx, ux, -fx, 0, ry, uy, -fy, 0, rz, uz, -fz, 0, -(rx * px + ry * py + rz * pz), -(ux * px + uy * py + uz * pz), fx * px + fy * py + fz * pz, 1]));
    return m;
  });
}

function wgpuCollectShadowRequests(lights: any[], camera: any, maxPixels: number, effectiveAtlas: number) {
  const lightArray = Array.isArray(lights) ? lights : [], cam = camera || {}, sn = sceneNumber;
  const camX = sn(cam.x, 0), camY = sn(cam.y, 0), camZ = sn(cam.z, 0), requests: any[] = [];
  for (let li = 0; li < lightArray.length; li++) {
    const l = lightArray[li];
    if (!l || !l.castShadow) continue;
    const kind = typeof l.kind === "string" ? l.kind.toLowerCase() : "";
    if (kind !== "directional" && kind !== "spot" && kind !== "point") continue;
    const isDir = kind === "directional";
    // No paraboloid caster shader exists yet: requesting paraboloid falls
    // back to the six-face cube path on both the render and sampling sides.
    const tileCount = isDir ? sceneWebGPUShadowCascadeCount(l, cam) : (kind === "point" ? 6 : 1);
    const d = isDir ? 1 : Math.hypot(sn(l.x, 0) - camX, sn(l.y, 0) - camY, sn(l.z, 0) - camZ);
    const priority = isDir ? 1e6 + Math.max(0, sn(l.intensity, 1)) : 1e3 * Math.max(0.1, sn(l.intensity, 1)) / Math.max(1, d);
    const defSize = isDir ? 1024 : (kind === "point" ? 256 : 512);
    requests.push({ light: l, lightIndex: li, kind, tileCount, tileSize: wgpuNormalizeShadowAtlasSize(Math.max(SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE, sn(l.shadowSize, defSize))), priority });
  }
  requests.sort((a: any, b: any) => b.priority - a.priority || a.lightIndex - b.lightIndex);
  const capped = requests.slice(0, SCENE_WEBGPU_SHADOW_ATLAS_LIGHT_CAP);
  const budget = maxPixels > 0 ? Math.min(maxPixels, effectiveAtlas * effectiveAtlas) : effectiveAtlas * effectiveAtlas;
  const tileArea = (r: any) => r.tileCount * r.tileSize * r.tileSize;
  for (let attempt = 0; attempt < 8; attempt++) {
    let area = capped.reduce((s, r) => s + tileArea(r), 0), shrunk = false;
    if (area <= budget) break;
    for (let i = capped.length - 1; i >= 0 && area > budget; i--) {
      if (capped[i].tileSize > SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE) {
        const prev = tileArea(capped[i]);
        capped[i].tileSize = Math.max(SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE, capped[i].tileSize / 2);
        area -= prev - tileArea(capped[i]); shrunk = true;
      }
    }
    if (!shrunk) break;
  }
  // Minimum tile sizes can still exceed the budget. The budget is a hard
  // ceiling, not a target: drop the lowest-priority requests (the tail
  // after the priority sort) until the aggregate area fits.
  while (capped.length > 0 && capped.reduce((s: number, r: any) => s + tileArea(r), 0) > budget) {
    capped.pop();
  }
  return capped;
}

function wgpuBuildShadowTileData(req: any, size: number, cam: any, viewMatrix: Float32Array, bounds: any, aspect: number) {
  const matrices: Float32Array[] = [], splitFars: number[] = [], biasScales: number[] = [];
  if (req.kind === "directional") {
    const raw = typeof sceneShadowLightSpaceMatrix === "function" ? sceneShadowLightSpaceMatrix(req.light, bounds) : null;
    if (req.tileCount === 1 && raw) {
      matrices.push(sceneWebGPUShadowDepthMatrix(raw));
      splitFars.push(sceneNumber(cam.far, 100));
      biasScales.push(1);
    } else {
      const fakeSlot: any = {
        size, numCascades: req.tileCount,
        cascades: Array.from({ length: req.tileCount }, function() { return { lightMatrix: null as Float32Array | null, splitFar: 0, biasScale: 1 }; }),
      };
      if (raw) wgpuFitShadowSlot(fakeSlot, req.light, raw, { view: viewMatrix, camera: cam, aspect, bounds });
      for (let c = 0; c < req.tileCount; c++) {
        matrices.push(fakeSlot.cascades[c].lightMatrix || new Float32Array(16));
        splitFars.push(fakeSlot.cascades[c].splitFar || sceneNumber(cam.far, 100));
        biasScales.push(fakeSlot.cascades[c].biasScale || 1);
      }
    }
  } else if (req.kind === "point") {
    const px = sceneNumber(req.light.x, 0), py = sceneNumber(req.light.y, 0), pz = sceneNumber(req.light.z, 0);
    const range = Math.max(0.5, sceneNumber(req.light.range, 25));
    const faceMats = req.tileCount === 6 ? wgpuPointFaceMatrices(px, py, pz, range) : [new Float32Array(16), new Float32Array(16)];
    for (let f = 0; f < req.tileCount; f++) {
      matrices.push(faceMats[f]);
      splitFars.push(range);
      biasScales.push(1);
    }
  } else {
    const rawSpot = typeof sceneShadowLightSpaceMatrix === "function" ? sceneShadowLightSpaceMatrix(req.light, bounds) : null;
    matrices.push(rawSpot ? sceneWebGPUShadowDepthMatrix(rawSpot) : new Float32Array(16));
    splitFars.push(sceneNumber(req.light.range, 50));
    biasScales.push(1);
  }
  return { matrices, splitFars, biasScales };
}

function wgpuPlanShadowAtlas(lights: any[], camera: any, viewMatrix: Float32Array, bounds: any, aspect: number, atlasSize: number = SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE, maxPixels: number = 0) {
  const allocator = wgpuCreateShadowAtlasAllocator(atlasSize);
  const effectiveAtlas = allocator.atlasSize;
  const cam = camera || {};
  const cappedRequests = wgpuCollectShadowRequests(lights, cam, maxPixels, effectiveAtlas);

  const invAtlas = 1 / effectiveAtlas;
  const allocatedLights: any[] = [];
  const tiles: any[] = [];

  for (let i = 0; i < cappedRequests.length; i++) {
    const req = cappedRequests[i];
    if (tiles.length + req.tileCount > SCENE_WEBGPU_SHADOW_ATLAS_MAX_TILES) continue;
    let size = req.tileSize;
    let coords: any = null;
    while (size >= SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE) {
      coords = allocator.tryAllocateGroup(req.tileCount, size);
      if (coords) break;
      size /= 2;
    }
    if (!coords) continue;

    const tileStart = tiles.length;
    const data = wgpuBuildShadowTileData(req, size, cam, viewMatrix, bounds, aspect);

    for (let layer = 0; layer < coords.length; layer++) {
      const c = coords[layer];
      tiles.push({
        lightIndex: req.lightIndex,
        kind: req.kind,
        layerIndex: layer,
        x: c.x,
        y: c.y,
        size: c.size,
        uvRect: [c.x * invAtlas, c.y * invAtlas, c.size * invAtlas, c.size * invAtlas],
        matrix: data.matrices[layer],
        bias: sceneNumber(req.light.shadowBias, 0.005) * (data.biasScales[layer] || 1),
        softness: Math.max(0, sceneNumber(req.light.shadowSoftness, 0)),
        splitFar: data.splitFars[layer] || 100,
      });
    }

    allocatedLights.push({
      lightIndex: req.lightIndex,
      kind: req.kind,
      kindCode: req.kind === "directional" ? 0 : (req.kind === "point" ? (req.tileCount === 2 ? 3 : 2) : 1),
      tileStart,
      tileCount: coords.length,
      x: sceneNumber(req.light.x, 0),
      y: sceneNumber(req.light.y, 0),
      z: sceneNumber(req.light.z, 0),
      range: Math.max(0.5, sceneNumber(req.light.range, 25)),
    });
  }

  return {
    atlasSize: effectiveAtlas,
    utilization: allocator.utilization(),
    lights: allocatedLights,
    tiles: tiles,
  };
}

function wgpuPackShadowAtlasUniforms(plan: any, buffer?: ArrayBuffer): ArrayBuffer {
  // Layout: 16 bytes header + 16 * 32 bytes lights + 64 * 96 bytes tiles = 16 + 512 + 6144 = 6672 bytes.
  const out = buffer && buffer.byteLength >= 6672 ? buffer : new ArrayBuffer(6672);
  const u32 = new Uint32Array(out), i32 = new Int32Array(out), f32 = new Float32Array(out), sn = sceneNumber;
  f32.fill(0);
  if (!plan) return out;
  const lights = Array.isArray(plan.lights) ? plan.lights : [], tiles = Array.isArray(plan.tiles) ? plan.tiles : [];
  const lCount = Math.min(SCENE_WEBGPU_SHADOW_ATLAS_LIGHT_CAP, lights.length), tCount = Math.min(SCENE_WEBGPU_SHADOW_ATLAS_MAX_TILES, tiles.length);
  const as = plan.atlasSize || SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE;
  u32[0] = lCount; u32[1] = tCount; f32[2] = 1 / Math.max(1, as); f32[3] = as;
  for (let i = 0; i < lCount; i++) {
    const b = 4 + i * 8, l = lights[i];
    u32[b] = l.tileStart >>> 0; u32[b + 1] = l.tileCount >>> 0; i32[b + 2] = l.lightIndex | 0; u32[b + 3] = l.kindCode >>> 0;
    f32[b + 4] = sn(l.x, 0); f32[b + 5] = sn(l.y, 0); f32[b + 6] = sn(l.z, 0); f32[b + 7] = sn(l.range, 25);
  }
  for (let t = 0; t < tCount; t++) {
    const b = 4 + 128 + t * 24, tile = tiles[t];
    if (tile.matrix) f32.set(tile.matrix, b);
    f32.set(tile.uvRect, b + 16);
    f32[b + 20] = sn(tile.bias, 0.005); f32[b + 21] = sn(tile.softness, 0); f32[b + 22] = sn(tile.splitFar, 100); f32[b + 23] = 1 / Math.max(1, tile.size || 256);
  }
  return out;
}

function wgpuSameAtlasUniforms(a: Uint32Array, b: Uint32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function wgpuCreateShadowAtlasRenderer(device: any, maxSize: number = SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE) {
  let tex: any = null, view: any = null, rView: any = null, allocSize = 0, uBuf: any = null, init = false, clearPipe: any = null;
  const scratchU = new ArrayBuffer(6672), scratchU32 = new Uint32Array(scratchU), uploadedU32 = new Uint32Array(scratchU32.length);
  let uniformUploadDirty = true;
  let tileCache: Record<string, string> = {}, lastStats = { totalTiles: 0, renderedTiles: 0, cachedTiles: 0 };
  const resetCache = () => { init = false; tileCache = {}; uniformUploadDirty = true; };
  function ensureAtlas(size: number) {
    const limit = (device.limits && device.limits.maxTextureDimension2D) || 8192;
    const want = wgpuNormalizeShadowAtlasSize(Math.min(limit, maxSize, size));
    if (tex && allocSize === want) return { texture: tex, view, size: want };
    if (tex) tex.destroy();
    tex = device.createTexture({ label: "gosx-shadow-atlas", size: [want, want, 1], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    rView = tex.createView({ dimension: "2d", baseArrayLayer: 0, arrayLayerCount: 1 });
    view = tex.createView({ dimension: "2d-array" });
    allocSize = want; resetCache();
    return { texture: tex, view, size: want };
  }
  function ensureClearPipe() {
    if (clearPipe || typeof device.createRenderPipeline !== "function") return clearPipe;
    const m = device.createShaderModule({ code: "@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position)vec4f{return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],1,1);}" });
    return (clearPipe = device.createRenderPipeline({ layout: "auto", vertex: { module: m, entryPoint: "vs" }, primitive: { topology: "triangle-list" }, depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "always" } }));
  }
  return {
    ensureAtlas,
    renderView: () => rView, atlasView: () => view, atlasSize: () => allocSize,
    uniformBuffer: () => uBuf || (uBuf = device.createBuffer({ label: "gosx-shadow-atlas-uniforms", size: 6672, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })),
    uploadPlan: function(plan: any) {
      wgpuPackShadowAtlasUniforms(plan, scratchU);
      if (!uniformUploadDirty && wgpuSameAtlasUniforms(scratchU32, uploadedU32)) return;
      device.queue.writeBuffer(this.uniformBuffer(), 0, scratchU);
      uploadedU32.set(scratchU32);
      uniformUploadDirty = false;
    },
    renderTiles: function(encoder: any, plan: any, renderTileFn: (tile: any, atlasView: any, index: number) => void, opts?: { staticHash?: string; dynamicHash?: string; hasDynamicCasters?: boolean }) {
      const tiles = plan && plan.tiles;
      if (!encoder || !tiles || !tiles.length) return 0;
      ensureAtlas(plan.atlasSize);
      const o = opts || {}, sHash = o.staticHash || "0", dHash = o.dynamicHash || (o.hasDynamicCasters ? "dyn" : "0");
      const dirty: number[] = [], next: Record<string, string> = {};
      for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i], rk = t.x + ":" + t.y + ":" + t.size, m = t.matrix;
        let sig = t.lightIndex + ":" + t.layerIndex + ":" + (t.casterHash || sHash) + ":" + (t.dynamic ? dHash : "s");
        if (m && m.length >= 16) for (let j = 0; j < 16; j++) sig += ":" + ((m[j] * 1e4) | 0);
        next[rk] = sig;
        if (!init || o.hasDynamicCasters || t.dynamic || tileCache[rk] !== sig) dirty.push(i);
      }
      const rp = (depthLoadOp: string, label: string) => encoder.beginRenderPass({ label, colorAttachments: [], depthStencilAttachment: { view: rView, depthLoadOp, depthClearValue: 1.0, depthStoreOp: "store" } });
      if (!init || dirty.length === tiles.length) {
        rp("clear", "gosx-shadow-atlas-clear").end(); init = true;
      } else if (dirty.length) {
        const cp = ensureClearPipe(), cpPass = rp("load", "gosx-shadow-atlas-tile-clear");
        if (cp && cpPass.setPipeline) {
          cpPass.setPipeline(cp);
          for (const idx of dirty) { const t = tiles[idx]; cpPass.setViewport?.(t.x, t.y, t.size, t.size, 0, 1); cpPass.setScissorRect?.(t.x, t.y, t.size, t.size); cpPass.draw(3); }
        }
        cpPass.end();
      }
      for (const idx of dirty) renderTileFn(tiles[idx], rView, idx);
      tileCache = next;
      lastStats = { totalTiles: tiles.length, renderedTiles: dirty.length, cachedTiles: tiles.length - dirty.length };
      this.uploadPlan(plan);
      return dirty.length;
    },
    stats: () => lastStats,
    dispose: () => { tex?.destroy(); uBuf?.destroy(); tex = view = rView = uBuf = clearPipe = null; resetCache(); allocSize = 0; },
  };
}
