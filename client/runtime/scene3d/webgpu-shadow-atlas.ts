// Dynamic N-Light Shadow Atlas & Alpha-Cutout Depth-Discard Shadow Support for WebGPU.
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
fn shadowAtlasPCSS(atlas: texture_depth_2d_array, samp: sampler_comparison, bUV: vec2f, tile: ShadowAtlasTile, worldPos: vec3f, atlasTexel: f32, receiver: f32) -> f32 {
let h = vec2f(atlasTexel * 0.5); let uMn = tile.uvRect.xy + h; let uMx = tile.uvRect.xy + tile.uvRect.zw - h;
let atlasDims = textureDimensions(atlas, 0);
let tileMinPx = vec2i(floor(tile.uvRect.xy * vec2f(atlasDims)));
let tileMaxPx = vec2i(ceil((tile.uvRect.xy + tile.uvRect.zw) * vec2f(atlasDims))) - vec2i(1, 1);
let searchRadius = atlasTexel * (6.0 + tile.params.y * 18.0);
var blockerSum = 0.0; var blockerCount = 0i;
for (var i = 0u; i < 8u; i++) {
    let fi = f32(i); let radius = sqrt((fi + 0.5) / 8.0); let angle = fi * 2.39996323;
    let offset = vec2f(cos(angle), sin(angle)) * radius * searchRadius;
    let suv = clamp(bUV + offset, uMn, uMx);
    let blockerDepth = textureLoad(atlas, clamp(vec2i(suv * vec2f(atlasDims)), tileMinPx, tileMaxPx), 0, 0);
    if (blockerDepth < receiver) { blockerSum += blockerDepth; blockerCount += 1i; }
}
if (blockerCount == 0i) { return 1.0; }
let avgBlockerDepth = blockerSum / f32(blockerCount);
let penumbra = clamp((receiver - avgBlockerDepth) / max(avgBlockerDepth, 0.02) * (6.0 + tile.params.y * 18.0), 1.0, 2.5 + tile.params.y * 14.0);
let noisePos = worldPos.xz * 37.3 + vec2f(worldPos.y * 19.7);
let rotation = fract(52.9829189 * fract(dot(noisePos, vec2f(0.06711056, 0.00583715)))) * 6.2831853;
var lit = 0.0;
for (var j = 0u; j < 12u; j++) {
    let fj = f32(j); let radius = sqrt((fj + 0.5) / 12.0); let angle = fj * 2.39996323 + rotation;
    let offset = vec2f(cos(angle), sin(angle)) * radius * penumbra * atlasTexel;
    let suv = clamp(bUV + offset, uMn, uMx);
    lit += textureSampleCompareLevel(atlas, samp, suv, 0, receiver);
}
return lit / 12.0;
}
fn shadowAtlasSampleTile(atlas: texture_depth_2d_array, samp: sampler_comparison, tile: ShadowAtlasTile, worldPos: vec3f, atlasTexel: f32) -> f32 {
let p = tile.matrix * vec4f(worldPos, 1.0);
if (p.w <= 0.0) { return 1.0; }
let ndc = p.xyz / p.w; let lUV = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
if (lUV.x < 0.0 || lUV.x > 1.0 || lUV.y < 0.0 || lUV.y > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) { return 1.0; }
let bUV = tile.uvRect.xy + lUV * tile.uvRect.zw;
let receiver = clamp(ndc.z - tile.params.x, 0.0, 1.0);
if (tile.params.y <= 0.0) { return shadowAtlasPCF4(atlas, samp, bUV, tile, atlasTexel, 1.0, receiver); }
return shadowAtlasPCSS(atlas, samp, bUV, tile, worldPos, atlasTexel, receiver);
}
fn shadowAtlasPointCubeFace(d: vec3f) -> u32 {
let a = abs(d);
if (a.x >= a.y && a.x >= a.z) { return select(1u, 0u, d.x >= 0.0); }
if (a.y >= a.x && a.y >= a.z) { return select(3u, 2u, d.y >= 0.0); }
return select(5u, 4u, d.z >= 0.0);
}
fn shadowAtlasFactor(atlas: texture_depth_2d_array, samp: sampler_comparison, light: ShadowAtlasLight, tiles: array<ShadowAtlasTile, 64>, worldPos: vec3f, viewDepth: f32, atlasTexel: f32) -> f32 {
if (light.tileCount == 0u) { return 1.0; }
if (light.kind == 2u) {
    var face = tiles[light.tileStart + min(shadowAtlasPointCubeFace(worldPos - light.posRange.xyz), light.tileCount - 1u)];
    let toward = mix(light.posRange.xyz, worldPos, 1.0 - face.params.x);
    face.params.x = 0.0;
    return shadowAtlasSampleTile(atlas, samp, face, toward, atlasTexel);
}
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

function wgpuCollectShadowRequests(lights: any[], camera: any, maxPixels: number, effectiveAtlas: number, maxMapPixels?: number) {
  return window.__gosx_scene3d_shadows_api.sceneShadowAtlasRequests(lights, camera, maxPixels, effectiveAtlas, maxMapPixels, sceneWebGPUShadowCascadeCount);
}

function wgpuBuildShadowTileData(req: any, size: number, cam: any, viewMatrix: Float32Array, bounds: any, aspect: number) {
  const matrices: Float32Array[] = [], splitFars: number[] = [], biasScales: number[] = [];
  if (req.kind === "directional") {
    const raw = typeof sceneShadowLightSpaceMatrix === "function" ? sceneShadowLightSpaceMatrix(req.light, bounds) : null;
    if (req.tileCount === 1 && raw) {
      matrices.push(sceneWebGPUShadowDepthMatrix(raw)!);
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
    matrices.push(...window.__gosx_scene3d_shadows_api.sceneShadowAtlasPointMatrices(px, py, pz, window.__gosx_scene3d_shadows_api.sceneShadowAtlasPointRange(req.light, bounds)));
  } else {
    const rawSpot = typeof sceneShadowLightSpaceMatrix === "function" ? sceneShadowLightSpaceMatrix(req.light, bounds) : null;
    matrices.push(rawSpot ? sceneWebGPUShadowDepthMatrix(rawSpot)! : new Float32Array(16));
    splitFars.push(sceneNumber(req.light.range, 0) || 50);
    biasScales.push(1);
  }
  return { matrices, splitFars, biasScales };
}

function wgpuPlanShadowAtlas(lights: any[], camera: any, viewMatrix: Float32Array, bounds: any, aspect: number, atlasSize: number = 4096, maxPixels: number = 0, maxMapPixels?: number) {
  const cam = camera || {}, size = window.__gosx_scene3d_shadows_api.sceneShadowAtlasSize(atlasSize);
  const requests = wgpuCollectShadowRequests(lights, cam, maxPixels, size, maxMapPixels);
  return window.__gosx_scene3d_shadows_api.sceneShadowAtlasPlan(requests, size, bounds, (req: any, tileSize: number) => wgpuBuildShadowTileData(req, tileSize, cam, viewMatrix, bounds, aspect));
}

function wgpuCreateShadowAtlasRenderer(device: any, maxSize: number = 4096) {
  let tex: any = null, view: any = null, rView: any = null, allocSize = 0, uBuf: any = null, init = false, clearPipe: any = null;
  const scratchU = new ArrayBuffer(6672);
  const scratchU32 = new Uint32Array(scratchU); let lastUHash: number | null = null;
  let tileCache: Record<string, string> = {}, lastStats = { totalTiles: 0, renderedTiles: 0, cachedTiles: 0 };
  const resetCache = () => { init = false; tileCache = {}; lastUHash = null; };
  function ensureAtlas(size: number) {
    const limit = (device.limits && device.limits.maxTextureDimension2D) || 8192;
    const want = window.__gosx_scene3d_shadows_api.sceneShadowAtlasSize(Math.min(limit, maxSize, size));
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
      window.__gosx_scene3d_shadows_api.sceneShadowAtlasPack(plan, scratchU);
      let h = 2166136261;
      for (let i = 0; i < 1668; i++) h = Math.imul((h << 13 | h >>> 19) ^ scratchU32[i], 16777619); // turned as in sceneShadowHashNumber
      if (lastUHash === h) return;
      lastUHash = h; device.queue.writeBuffer(this.uniformBuffer(), 0, scratchU);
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

// wgpuHoldShadowSlot reports whether a slot keeps its map in this frame: a
// quality rung may redraw shadow maps every Nth frame only. A held map keeps
// the matrices and the static layer it was drawn with, and slot.held tells the
// visibility buffer to add no copies to it. light names the light and the
// floating origin that the map is for. The views of a frame share the slots,
// so each view draws its own maps. The mount draws the last frame of a still
// scene in full, so no map stays behind its casters.
function wgpuHoldShadowSlot(s: any, slot: any, index: number, light: string, frame: any): boolean {
  var owner = s.viewTarget ? "" : light;
  slot.held = owner !== "" && slot.owner === owner && ++slot.frames < wgpuActiveExpensivePassCadence(s.drawState, frame.bundle);
  if (!slot.held) {
    // The map counts as drawn once the frame is submitted: an interrupted frame may leave it cleared.
    slot.owner = "";
    frame.submitted.push(function() { slot.owner = owner; slot.frames = 0; });
    return false;
  }
  frame.matrices[index] = slot.sceneMatrix;
  var telemetry = s.telemetryState;
  telemetry.staticShadowLayers = (index === 0 ? 0 : telemetry.staticShadowLayers || 0) + (slot.staticReady ? 1 : 0);
  if (index === 0) telemetry.shadowCasterDraws = 0;
  return true;
}
