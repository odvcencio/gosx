// Dynamic N-Light Shadow Atlas & Alpha-Cutout Depth-Discard Shadow Support for WebGPU.
// Designed for bootstrap-feature-scene3d-webgpu.js.
//
// Supports arbitrary N shadow-casting lights in one 2D depth atlas:
//   - Directional cascades (1..4)
//   - Multiple spot lights (1 tile each)
//   - Omnidirectional point lights (6-face cube tiles or 2-tile dual-paraboloid)
//   - Priority-based dynamic tile resolution scaling

const SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE = 4096;
const SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE = 128;
const SCENE_WEBGPU_SHADOW_ATLAS_MAX_TILES = 64;
const SCENE_WEBGPU_SHADOW_ATLAS_LIGHT_CAP = 16;

const WGSL_SHADOW_ATLAS_STRUCTS = [
  "struct ShadowAtlasTile {",
  "    matrix: mat4x4f,",
  "    uvRect: vec4f,", // x: uMin, y: vMin, z: uScale, w: vScale
  "    params: vec4f,", // x: bias, y: softness, z: splitFar, w: texelSize
  "};",
  "struct ShadowAtlasLight {",
  "    tileStart: u32,",
  "    tileCount: u32,",
  "    lightIndex: i32,",
  "    kind: u32,", // 0: directional, 1: spot, 2: point-cube6, 3: point-paraboloid
  "    posRange: vec4f,", // xyz: world position, w: range
  "};",
  "struct ShadowAtlasUniforms {",
  "    lightCount: u32,",
  "    tileCount: u32,",
  "    atlasTexel: f32,",
  "    atlasSize: f32,",
  "    lights: array<ShadowAtlasLight, 16>,",
  "    tiles: array<ShadowAtlasTile, 64>,",
  "};",
].join("\n");

const WGSL_SHADOW_ATLAS_FNS = [
  "const kAtlasHard4 = array<vec2f, 4>(vec2f(0.85, 0.35), vec2f(-0.85, -0.35), vec2f(-0.35, 0.85), vec2f(0.35, -0.85));",
  "",
  "fn shadowAtlasSampleTile(atlas: texture_depth_2d_array, samp: sampler_comparison, tile: ShadowAtlasTile, worldPos: vec3f, atlasTexel: f32) -> f32 {",
  "    let p = tile.matrix * vec4f(worldPos, 1.0);",
  "    if (p.w <= 0.0) { return 1.0; }",
  "    let ndc = p.xyz / p.w;",
  "    let localUV = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);",
  "    if (localUV.x < 0.0 || localUV.x > 1.0 || localUV.y < 0.0 || localUV.y > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) { return 1.0; }",
  "    let uvMin = tile.uvRect.xy + vec2f(atlasTexel * 0.5);",
  "    let uvMax = tile.uvRect.xy + tile.uvRect.zw - vec2f(atlasTexel * 0.5);",
  "    let baseUV = tile.uvRect.xy + localUV * tile.uvRect.zw;",
  "    let receiver = clamp(ndc.z - tile.params.x, 0.0, 1.0);",
  "    let radius = max(1.0, 1.0 + tile.params.y * 3.0);",
  "    var lit = 0.0;",
  "    for (var i = 0u; i < 4u; i = i + 1u) {",
  "        let suv = clamp(baseUV + kAtlasHard4[i] * atlasTexel * radius, uvMin, uvMax);",
  "        lit = lit + textureSampleCompareLevel(atlas, samp, suv, 0, receiver);",
  "    }",
  "    return lit * 0.25;",
  "}",
  "",
  "fn shadowAtlasPointCubeFace(d: vec3f) -> u32 {",
  "    let a = abs(d);",
  "    if (a.x >= a.y && a.x >= a.z) { return select(1u, 0u, d.x >= 0.0); }",
  "    if (a.y >= a.x && a.y >= a.z) { return select(3u, 2u, d.y >= 0.0); }",
  "    return select(5u, 4u, d.z >= 0.0);",
  "}",
  "",
  "fn shadowAtlasParaboloid(atlas: texture_depth_2d_array, samp: sampler_comparison, light: ShadowAtlasLight, tileBase: u32, tiles: array<ShadowAtlasTile, 64>, worldPos: vec3f, atlasTexel: f32) -> f32 {",
  "    let rel = worldPos - light.posRange.xyz;",
  "    let dist = length(rel);",
  "    let range = max(light.posRange.w, 0.001);",
  "    if (dist <= 0.0001 || dist >= range) { return 1.0; }",
  "    let dir = rel / dist;",
  "    let hemi = select(1u, 0u, dir.z >= 0.0);",
  "    let tile = tiles[tileBase + hemi];",
  "    let denom = abs(dir.z) + 1.0;",
  "    let pUV = vec2f(dir.x / denom * 0.5 + 0.5, 0.5 - dir.y / denom * 0.5);",
  "    let uvMin = tile.uvRect.xy + vec2f(atlasTexel * 0.5);",
  "    let uvMax = tile.uvRect.xy + tile.uvRect.zw - vec2f(atlasTexel * 0.5);",
  "    let baseUV = clamp(tile.uvRect.xy + pUV * tile.uvRect.zw, uvMin, uvMax);",
  "    let receiver = clamp(dist / range - tile.params.x, 0.0, 1.0);",
  "    var lit = 0.0;",
  "    for (var i = 0u; i < 4u; i = i + 1u) {",
  "        let suv = clamp(baseUV + kAtlasHard4[i] * atlasTexel, uvMin, uvMax);",
  "        lit = lit + textureSampleCompareLevel(atlas, samp, suv, 0, receiver);",
  "    }",
  "    return lit * 0.25;",
  "}",
  "",
  "fn shadowAtlasFactor(atlas: texture_depth_2d_array, samp: sampler_comparison, light: ShadowAtlasLight, tiles: array<ShadowAtlasTile, 64>, worldPos: vec3f, viewDepth: f32, atlasTexel: f32) -> f32 {",
  "    if (light.tileCount == 0u) { return 1.0; }",
  "    if (light.kind == 2u) {",
  "        let face = min(shadowAtlasPointCubeFace(worldPos - light.posRange.xyz), light.tileCount - 1u);",
  "        return shadowAtlasSampleTile(atlas, samp, tiles[light.tileStart + face], worldPos, atlasTexel);",
  "    }",
  "    if (light.kind == 3u) {",
  "        return shadowAtlasParaboloid(atlas, samp, light, light.tileStart, tiles, worldPos, atlasTexel);",
  "    }",
  "    if (light.kind == 0u && light.tileCount > 1u) {",
  "        var c = 0u;",
  "        for (var k = 0u; k + 1u < light.tileCount; k = k + 1u) {",
  "            if (viewDepth >= tiles[light.tileStart + k].params.z) { c = k + 1u; }",
  "        }",
  "        return shadowAtlasSampleTile(atlas, samp, tiles[light.tileStart + c], worldPos, atlasTexel);",
  "    }",
  "    return shadowAtlasSampleTile(atlas, samp, tiles[light.tileStart], worldPos, atlasTexel);",
  "}",
].join("\n");

// Alpha-cutout depth-discard shaders (WGSL_SHADOW_ALPHA_CUTOUT_VERTEX /
// WGSL_SHADOW_ALPHA_CUTOUT_FRAGMENT) live in the shadow module so
// renderShadowPass can share them for both CSM slots and atlas tiles.

function wgpuNormalizeShadowAtlasSize(size: number): number {
  let s = Math.floor(sceneNumber(size, SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE));
  if (s < SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE) s = SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE;
  if (s > 8192) s = 8192;
  let p = SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE;
  while (p * 2 <= s) p *= 2;
  return p;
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
  const far = Math.max(0.5, sceneNumber(range, 25));
  const near = Math.min(0.1, far * 0.05);
  const dirs = [
    { f: [1, 0, 0], u: [0, 1, 0] },
    { f: [-1, 0, 0], u: [0, 1, 0] },
    { f: [0, 1, 0], u: [0, 0, -1] },
    { f: [0, -1, 0], u: [0, 0, 1] },
    { f: [0, 0, 1], u: [0, 1, 0] },
    { f: [0, 0, -1], u: [0, 1, 0] },
  ];
  const nf = 1 / (near - far);
  // 90-degree perspective projection in WebGPU [0, 1] depth range.
  const proj = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, far * nf, -1,
    0, 0, far * near * nf, 0,
  ]);
  const out: Float32Array[] = [];
  for (let i = 0; i < 6; i++) {
    const f = dirs[i].f, up = dirs[i].u;
    const rx = f[1] * up[2] - f[2] * up[1];
    const ry = f[2] * up[0] - f[0] * up[2];
    const rz = f[0] * up[1] - f[1] * up[0];
    const ux = ry * f[2] - rz * f[1];
    const uy = rz * f[0] - rx * f[2];
    const uz = rx * f[1] - ry * f[0];
    const view = new Float32Array([
      rx, ux, -f[0], 0,
      ry, uy, -f[1], 0,
      rz, uz, -f[2], 0,
      -(rx * px + ry * py + rz * pz), -(ux * px + uy * py + uz * pz), f[0] * px + f[1] * py + f[2] * pz, 1,
    ]);
    const m = new Float32Array(16);
    sceneMat4MultiplyInto(m, proj, view);
    out.push(m);
  }
  return out;
}

function wgpuCollectShadowRequests(lights: any[], camera: any, maxPixels: number, effectiveAtlas: number) {
  const lightArray = Array.isArray(lights) ? lights : [];
  const cam = camera || {};
  const camX = sceneNumber(cam.x, 0), camY = sceneNumber(cam.y, 0), camZ = sceneNumber(cam.z, 0);
  const requests: any[] = [];
  for (let li = 0; li < lightArray.length; li++) {
    const l = lightArray[li];
    if (!l || !l.castShadow) continue;
    const kind = typeof l.kind === "string" ? l.kind.toLowerCase() : "";
    if (kind !== "directional" && kind !== "spot" && kind !== "point") continue;
    let tileCount = 1, priority = 0, defaultSize = 512;
    if (kind === "directional") {
      tileCount = sceneWebGPUShadowCascadeCount(l, cam);
      priority = 1e6 + Math.max(0, sceneNumber(l.intensity, 1));
      defaultSize = 1024;
    } else {
      tileCount = kind === "point" ? (l.shadowPointMode === "paraboloid" ? 2 : 6) : 1;
      const d = Math.hypot(sceneNumber(l.x, 0) - camX, sceneNumber(l.y, 0) - camY, sceneNumber(l.z, 0) - camZ);
      priority = 1e3 * Math.max(0.1, sceneNumber(l.intensity, 1)) / Math.max(1, d);
      defaultSize = kind === "point" ? 256 : 512;
    }
    const reqSize = wgpuNormalizeShadowAtlasSize(Math.max(SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE, sceneNumber(l.shadowSize, defaultSize)));
    requests.push({ light: l, lightIndex: li, kind, tileCount, tileSize: reqSize, priority });
  }
  requests.sort(function(a: any, b: any) { return b.priority - a.priority || a.lightIndex - b.lightIndex; });
  const capped = requests.slice(0, SCENE_WEBGPU_SHADOW_ATLAS_LIGHT_CAP);
  const budget = maxPixels > 0 ? Math.min(maxPixels, effectiveAtlas * effectiveAtlas) : effectiveAtlas * effectiveAtlas;
  for (let attempt = 0; attempt < 8; attempt++) {
    let area = 0;
    for (let i = 0; i < capped.length; i++) area += capped[i].tileCount * capped[i].tileSize * capped[i].tileSize;
    if (area <= budget) break;
    let shrunk = false;
    for (let i = capped.length - 1; i >= 0 && area > budget; i--) {
      if (capped[i].tileSize > SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE) {
        const prev = capped[i].tileCount * capped[i].tileSize * capped[i].tileSize;
        capped[i].tileSize = Math.max(SCENE_WEBGPU_SHADOW_ATLAS_MIN_TILE, capped[i].tileSize / 2);
        area -= prev - capped[i].tileCount * capped[i].tileSize * capped[i].tileSize;
        shrunk = true;
      }
    }
    if (!shrunk) break;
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
  const u32 = new Uint32Array(out);
  const i32 = new Int32Array(out);
  const f32 = new Float32Array(out);
  f32.fill(0);
  if (!plan) return out;
  const lights = Array.isArray(plan.lights) ? plan.lights : [];
  const tiles = Array.isArray(plan.tiles) ? plan.tiles : [];
  const lCount = Math.min(SCENE_WEBGPU_SHADOW_ATLAS_LIGHT_CAP, lights.length);
  const tCount = Math.min(SCENE_WEBGPU_SHADOW_ATLAS_MAX_TILES, tiles.length);
  u32[0] = lCount;
  u32[1] = tCount;
  f32[2] = 1 / Math.max(1, plan.atlasSize || SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE);
  f32[3] = plan.atlasSize || SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE;

  for (let i = 0; i < lCount; i++) {
    const base = 4 + i * 8;
    const l = lights[i];
    u32[base + 0] = l.tileStart >>> 0;
    u32[base + 1] = l.tileCount >>> 0;
    i32[base + 2] = l.lightIndex | 0;
    u32[base + 3] = l.kindCode >>> 0;
    f32[base + 4] = sceneNumber(l.x, 0);
    f32[base + 5] = sceneNumber(l.y, 0);
    f32[base + 6] = sceneNumber(l.z, 0);
    f32[base + 7] = sceneNumber(l.range, 25);
  }
  for (let t = 0; t < tCount; t++) {
    const base = 4 + 128 + t * 24;
    const tile = tiles[t];
    if (tile.matrix) f32.set(tile.matrix, base);
    f32[base + 16] = tile.uvRect[0];
    f32[base + 17] = tile.uvRect[1];
    f32[base + 18] = tile.uvRect[2];
    f32[base + 19] = tile.uvRect[3];
    f32[base + 20] = sceneNumber(tile.bias, 0.005);
    f32[base + 21] = sceneNumber(tile.softness, 0);
    f32[base + 22] = sceneNumber(tile.splitFar, 100);
    f32[base + 23] = 1 / Math.max(1, tile.size || 256);
  }
  return out;
}

function wgpuCreateShadowAtlasRenderer(device: any, maxSize: number = SCENE_WEBGPU_SHADOW_ATLAS_DEFAULT_SIZE) {
  let texture: any = null;
  let view: any = null;
  let attachView: any = null;
  let allocatedSize = 0;
  let uniformBuffer: any = null;
  const scratchUniforms = new ArrayBuffer(6672);

  function ensureAtlas(size: number) {
    const limit = device && device.limits && device.limits.maxTextureDimension2D ? device.limits.maxTextureDimension2D : 8192;
    const want = wgpuNormalizeShadowAtlasSize(Math.min(limit, maxSize, size));
    if (texture && allocatedSize === want) return { texture, view, renderView: attachView, size: want };
    if (texture) texture.destroy();
    texture = device.createTexture({
      label: "gosx-shadow-atlas",
      size: [want, want, 1],
      format: "depth24plus",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    attachView = texture.createView({ dimension: "2d", baseArrayLayer: 0, arrayLayerCount: 1 });
    view = texture.createView({ dimension: "2d-array" });
    allocatedSize = want;
    return { texture, view, renderView: attachView, size: want };
  }

  return {
    ensureAtlas,
    renderView: function() { return attachView; },
    atlasView: function() { return view; },
    atlasSize: function() { return allocatedSize; },
    uniformBuffer: function() {
      if (!uniformBuffer) {
        uniformBuffer = device.createBuffer({ label: "gosx-shadow-atlas-uniforms", size: 6672, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      }
      return uniformBuffer;
    },
    uploadPlan: function(plan: any) {
      wgpuPackShadowAtlasUniforms(plan, scratchUniforms);
      device.queue.writeBuffer(this.uniformBuffer(), 0, scratchUniforms);
    },
    renderTiles: function(encoder: any, plan: any, renderTileFn: (tile: any, atlasView: any, index: number) => void) {
      if (!encoder || !plan || !Array.isArray(plan.tiles) || plan.tiles.length === 0) return 0;
      const atlas = ensureAtlas(plan.atlasSize);
      // Clear the whole atlas once before encoding individual tile passes with loadOp: "load".
      const clearPass = encoder.beginRenderPass({
        label: "gosx-shadow-atlas-clear",
        colorAttachments: [],
        depthStencilAttachment: { view: atlas.renderView, depthLoadOp: "clear", depthClearValue: 1.0, depthStoreOp: "store" },
      });
      clearPass.end();
      for (let i = 0; i < plan.tiles.length; i++) {
        renderTileFn(plan.tiles[i], atlas.renderView, i);
      }
      this.uploadPlan(plan);
      return plan.tiles.length;
    },
    dispose: function() {
      if (texture) { texture.destroy(); texture = null; view = null; attachView = null; }
      if (uniformBuffer) { uniformBuffer.destroy(); uniformBuffer = null; }
      allocatedSize = 0;
    },
  };
}
