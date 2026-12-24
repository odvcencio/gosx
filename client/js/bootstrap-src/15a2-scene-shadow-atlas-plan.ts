// Shadow atlas planning, shared by both backends: which lights the atlas holds,
// their tiles, and the uniform block the shaders read. Each backend fits the
// light matrices and draws the casters.

const SCENE_SHADOW_ATLAS_DEFAULT_SIZE = 4096, SCENE_SHADOW_ATLAS_MIN_TILE = 128, SCENE_SHADOW_ATLAS_MAX_TILES = 64, SCENE_SHADOW_ATLAS_LIGHT_CAP = 16;
const SCENE_SHADOW_ATLAS_BYTES = 6672;

function sceneShadowAtlasSize(size: number): number {
  const s = Math.max(SCENE_SHADOW_ATLAS_MIN_TILE, Math.min(8192, Math.floor(sceneNumber(size, SCENE_SHADOW_ATLAS_DEFAULT_SIZE))));
  return 1 << Math.floor(Math.log2(s));
}

// The lights of the volumetric fog, in one shape for both backends: the fog's
// own list, else the scene's lights. caster names the shadow atlas entry that
// shadows a light (0 for none). The fog's own lights get entries behind the
// scene's lights.
function sceneFogLights(fog: any, lights: any): any[] {
  const scene = Array.isArray(lights) ? lights : [];
  if (Array.isArray(fog?.lights) && fog.lights.length) {
    let next = scene.length;
    return fog.lights.slice(0, 64).map((light: any) => Object.assign({}, light, { caster: light?.castShadow ? ++next : 0 }));
  }
  const out: any[] = [];
  for (let i = 0; i < scene.length && out.length < 64; i++) {
    const l = scene[i];
    const kind = typeof l?.kind === "string" ? l.kind.toLowerCase() : "point";
    if (!l || (kind !== "point" && kind !== "spot" && kind !== "directional")) continue;
    const color = typeof sceneColorRGBA === "function" ? sceneColorRGBA(l.color, [1, 1, 1, 1]) : [1, 1, 1];
    out.push({ kind, position: [sceneNumber(l.x, 0), sceneNumber(l.y, 0), sceneNumber(l.z, 0)],
      direction: [sceneNumber(l.directionX, 0), sceneNumber(l.directionY, -1), sceneNumber(l.directionZ, 0)],
      // Authored colours are sRGB; the fog is lit in linear light.
      color: [0, 1, 2].map((c) => { const v = Math.max(0, Number(color[c]) || 0); return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }),
      intensity: Math.min(1000, Math.max(0, sceneNumber(l.intensity, 1))), range: Math.min(2000, Math.max(0.1, sceneNumber(l.range, 0) || 2000)),
      spotAngle: Math.min(Math.PI, Math.max(0.05, sceneNumber(l.angle, Math.PI * 0.25))), caster: l.castShadow ? i + 1 : 0 });
  }
  return out;
}

// The scene's lights followed by the fog's own casting lights, and whether the
// fog needs atlas tiles for any of its local lights.
function sceneShadowAtlasFogLights(bundle: any): { lights: any[]; local: boolean } {
  const lights = Array.isArray(bundle?.lights) ? bundle.lights : [], fog = bundle?.environment?.volumetricFog;
  if (!fog || fog.enabled === false) return { lights, local: false };
  const cast = sceneFogLights(fog, lights).filter((light) => light.caster && light.kind !== "directional");
  const own = (Array.isArray(fog.lights) ? fog.lights : []).filter((light: any) => light?.castShadow).map((light: any) => {
    const at = light.position || [], to = light.direction || [0, -1, 0];
    return { kind: light.kind || "point", x: at[0] || 0, y: at[1] || 0, z: at[2] || 0, directionX: to[0] || 0, directionY: to[1] || 0, directionZ: to[2] || 0,
      range: light.range || 25, angle: light.spotAngle || Math.PI / 4, castShadow: true };
  });
  return { lights: own.length ? lights.concat(own) : lights, local: cast.length > 0 };
}

// sceneShadowAtlasLights returns the lights the atlas holds, each at its own
// index, or null when no atlas is needed. A casting point light needs one.
// Unless the scene asked for the atlas, the first directional or spot caster
// keeps its own map, which has the cascades and the static layer.
function sceneShadowAtlasLights(bundle: any): any[] | null {
  const { lights, local } = sceneShadowAtlasFogLights(bundle);
  let points = 0, others = 0, primary = -1;
  for (let i = 0; i < lights.length; i++) {
    const light = lights[i];
    if (!light?.castShadow) continue;
    const kind = String(light.kind || "").toLowerCase();
    if (kind === "point") points++;
    else if (kind === "directional" || kind === "spot") { others++; if (primary < 0 && !(local && kind === "spot")) primary = i; }
  }
  if (!points && !local && !(bundle.shadowAtlas && others > 2)) return null;
  return bundle.shadowAtlas ? lights : lights.map((light: any, i: number) => i === primary ? null : light);
}

function sceneShadowAtlasAllocator(atlasSize: number) {
  const size = sceneShadowAtlasSize(atlasSize);
  const node = (x: number, y: number, s: number): any => ({ x, y, size: s, occupied: false, children: null });
  let root = node(0, 0, size), usedArea = 0;
  function take(at: any, want: number): any {
    if (!at || at.occupied || at.size < want) return null;
    if (at.size === want) {
      if (at.children) return null;
      at.occupied = true;
      return at;
    }
    if (!at.children) {
      const half = at.size / 2;
      if (half < SCENE_SHADOW_ATLAS_MIN_TILE) return null;
      at.children = [node(at.x, at.y, half), node(at.x + half, at.y, half), node(at.x, at.y + half, half), node(at.x + half, at.y + half, half)];
    }
    for (let i = 0; i < 4; i++) {
      const hit = take(at.children[i], want);
      if (hit) return hit;
    }
    return null;
  }
  return {
    atlasSize: size,
    reset: function() { root = node(0, 0, size); usedArea = 0; },
    tryAllocateGroup: function(count: number, tileSize: number) {
      const want = Math.max(SCENE_SHADOW_ATLAS_MIN_TILE, Math.min(size, sceneShadowAtlasSize(tileSize)));
      const nodes: any[] = [];
      for (let i = 0; i < count; i++) {
        const hit = take(root, want);
        if (!hit) {
          for (const taken of nodes) taken.occupied = false;
          return null;
        }
        nodes.push(hit);
      }
      usedArea += count * want * want;
      return nodes.map((taken) => ({ x: taken.x, y: taken.y, size: want }));
    },
    utilization: function() { return usedArea / (size * size); },
  };
}

// sceneShadowAtlasPointRange is how far a point light's faces reach: its range,
// or for a light without one, far enough to hold every corner of the scene.
function sceneShadowAtlasPointRange(light: any, bounds: any): number {
  const range = sceneNumber(light.range, 0);
  if (range > 0) return Math.max(0.5, range);
  if (!bounds) return 25;
  const far = (axis: string, at: number) => Math.max(Math.abs(bounds["min" + axis] - at), Math.abs(bounds["max" + axis] - at));
  return Math.max(0.5, Math.hypot(far("X", sceneNumber(light.x, 0)), far("Y", sceneNumber(light.y, 0)), far("Z", sceneNumber(light.z, 0))) * 1.05);
}

const SCENE_SHADOW_ATLAS_FACE_VIEW = new Float32Array(16);
// sceneShadowAtlasPointMatrices are the six 90 degree views of a point light in
// the order +X, -X, +Y, -Y, +Z, -Z. gl selects clip depth -1..1 instead of 0..1.
function sceneShadowAtlasPointMatrices(px: number, py: number, pz: number, range: number, gl?: boolean): Float32Array[] {
  const far = Math.max(0.5, sceneNumber(range, 25)), near = Math.min(0.1, far * 0.05), nf = 1 / (near - far);
  const dirs = [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, 1, 0], [0, 1, 0, 0, 0, -1], [0, -1, 0, 0, 0, 1], [0, 0, 1, 0, 1, 0], [0, 0, -1, 0, 1, 0]];
  const proj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, (gl ? far + near : far) * nf, -1, 0, 0, (gl ? 2 : 1) * far * near * nf, 0]);
  return dirs.map(([fx, fy, fz, ux0, uy0, uz0]) => {
    const rx = fy * uz0 - fz * uy0, ry = fz * ux0 - fx * uz0, rz = fx * uy0 - fy * ux0;
    const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
    const m = new Float32Array(16), v = SCENE_SHADOW_ATLAS_FACE_VIEW;
    v[0] = rx; v[1] = ux; v[2] = -fx; v[3] = 0;
    v[4] = ry; v[5] = uy; v[6] = -fy; v[7] = 0;
    v[8] = rz; v[9] = uz; v[10] = -fz; v[11] = 0;
    v[12] = -(rx * px + ry * py + rz * pz); v[13] = -(ux * px + uy * py + uz * pz); v[14] = fx * px + fy * py + fz * pz; v[15] = 1;
    sceneMat4MultiplyInto(m, proj, v);
    return m;
  });
}

// sceneShadowAtlasRequests gives each casting light a tile size, shrinking and
// then dropping the least important lights until all fit. maxPixels caps the
// sum of all tiles (0: the whole atlas); maxMapPixels caps one light's maps, as
// it caps a map of a light outside the atlas.
function sceneShadowAtlasRequests(lights: any[], camera: any, maxPixels: number, atlasSize: number, maxMapPixels: number | undefined, cascades: (light: any, camera: any) => number) {
  const list = Array.isArray(lights) ? lights : [], cam = camera || {}, requests: any[] = [];
  for (let li = 0; li < list.length; li++) {
    const l = list[li];
    if (!l || !l.castShadow) continue;
    const kind = typeof l.kind === "string" ? l.kind.toLowerCase() : "";
    if (kind !== "directional" && kind !== "spot" && kind !== "point") continue;
    const isDir = kind === "directional";
    const tileCount = isDir ? cascades(l, cam) : (kind === "point" ? 6 : 1);
    const d = isDir ? 1 : Math.hypot(sceneNumber(l.x, 0) - sceneNumber(cam.x, 0), sceneNumber(l.y, 0) - sceneNumber(cam.y, 0), sceneNumber(l.z, 0) - sceneNumber(cam.z, 0));
    const priority = isDir ? 1e6 + Math.max(0, sceneNumber(l.intensity, 1)) : 1e3 * Math.max(0.1, sceneNumber(l.intensity, 1)) / Math.max(1, d);
    const asked = sceneNumber(l.shadowSize, 0) > 0 ? sceneNumber(l.shadowSize, 0) : (isDir ? 1024 : (kind === "point" ? 256 : 512));
    let tileSize = sceneShadowAtlasSize(Math.max(SCENE_SHADOW_ATLAS_MIN_TILE, asked));
    if (typeof maxMapPixels === "number") {
      tileSize = sceneShadowAtlasSize(Math.min(tileSize, resolveShadowSize(tileSize, maxMapPixels, isDir ? tileCount : 1)));
    }
    requests.push({ light: l, lightIndex: li, kind, tileCount, tileSize, priority });
  }
  requests.sort((a: any, b: any) => b.priority - a.priority || a.lightIndex - b.lightIndex);
  const capped = requests.slice(0, SCENE_SHADOW_ATLAS_LIGHT_CAP);
  const budget = maxPixels > 0 ? Math.min(maxPixels, atlasSize * atlasSize) : atlasSize * atlasSize;
  const tileArea = (r: any) => r.tileCount * r.tileSize * r.tileSize;
  const total = () => capped.reduce((s: number, r: any) => s + tileArea(r), 0);
  for (let attempt = 0; attempt < 8; attempt++) {
    let area = total(), shrunk = false;
    if (area <= budget) break;
    for (let i = capped.length - 1; i >= 0 && area > budget; i--) {
      if (capped[i].tileSize > SCENE_SHADOW_ATLAS_MIN_TILE) {
        const prev = tileArea(capped[i]);
        capped[i].tileSize = Math.max(SCENE_SHADOW_ATLAS_MIN_TILE, capped[i].tileSize / 2);
        area -= prev - tileArea(capped[i]); shrunk = true;
      }
    }
    if (!shrunk) break;
  }
  // Minimum tile sizes can still exceed the budget, which is a hard ceiling.
  while (capped.length > 0 && total() > budget) capped.pop();
  return capped;
}

// sceneShadowAtlasPlan places the requests. build returns the light matrices,
// split distances and bias scales of one request at its final tile size.
function sceneShadowAtlasPlan(requests: any[], atlasSize: number, bounds: any, build: (req: any, size: number) => any) {
  const allocator = sceneShadowAtlasAllocator(atlasSize), invAtlas = 1 / allocator.atlasSize;
  const lights: any[] = [], tiles: any[] = [];
  for (const req of requests) {
    if (tiles.length + req.tileCount > SCENE_SHADOW_ATLAS_MAX_TILES) continue;
    let size = req.tileSize, coords: any = null;
    while (size >= SCENE_SHADOW_ATLAS_MIN_TILE) {
      coords = allocator.tryAllocateGroup(req.tileCount, size);
      if (coords) break;
      size /= 2;
    }
    if (!coords) continue;
    const tileStart = tiles.length, data = build(req, size), point = req.kind === "point";
    const bias = sceneNumber(req.light.shadowBias, 0.005);
    for (let layer = 0; layer < coords.length; layer++) {
      const c = coords[layer];
      tiles.push({
        lightIndex: req.lightIndex, kind: req.kind, layerIndex: layer, x: c.x, y: c.y, size: c.size,
        uvRect: [c.x * invAtlas, c.y * invAtlas, c.size * invAtlas, c.size * invAtlas],
        matrix: data.matrices[layer],
        // Perspective depth crowds toward the far plane, so the shaders take a
        // point light's bias as a part of the distance to the light.
        bias: bias * (data.biasScales[layer] || 1),
        softness: Math.max(0, sceneNumber(req.light.shadowSoftness, 0)),
        splitFar: data.splitFars[layer] || sceneShadowAtlasPointRange(req.light, bounds),
      });
    }
    lights.push({
      lightIndex: req.lightIndex, kind: req.kind,
      kindCode: req.kind === "directional" ? 0 : (point ? 2 : 1),
      tileStart, tileCount: coords.length,
      x: sceneNumber(req.light.x, 0), y: sceneNumber(req.light.y, 0), z: sceneNumber(req.light.z, 0),
      range: point ? sceneShadowAtlasPointRange(req.light, bounds) : Math.max(0.5, sceneNumber(req.light.range, 0) || 25),
    });
  }
  return { atlasSize: allocator.atlasSize, utilization: allocator.utilization(), lights, tiles };
}

// sceneShadowAtlasPack writes the uniform block: a 16 byte header, 16 lights of
// 32 bytes and 64 tiles of 96 bytes (matrix, rectangle, parameters).
function sceneShadowAtlasPack(plan: any, buffer?: ArrayBuffer): ArrayBuffer {
  const out = buffer && buffer.byteLength >= SCENE_SHADOW_ATLAS_BYTES ? buffer : new ArrayBuffer(SCENE_SHADOW_ATLAS_BYTES);
  const u32 = new Uint32Array(out), i32 = new Int32Array(out), f32 = new Float32Array(out);
  f32.fill(0);
  if (!plan) return out;
  const lights = Array.isArray(plan.lights) ? plan.lights : [], tiles = Array.isArray(plan.tiles) ? plan.tiles : [];
  const lCount = Math.min(SCENE_SHADOW_ATLAS_LIGHT_CAP, lights.length), tCount = Math.min(SCENE_SHADOW_ATLAS_MAX_TILES, tiles.length);
  const size = plan.atlasSize || SCENE_SHADOW_ATLAS_DEFAULT_SIZE;
  u32[0] = lCount; u32[1] = tCount; f32[2] = 1 / Math.max(1, size); f32[3] = size;
  for (let i = 0; i < lCount; i++) {
    const b = 4 + i * 8, l = lights[i];
    u32[b] = l.tileStart >>> 0; u32[b + 1] = l.tileCount >>> 0; i32[b + 2] = l.lightIndex | 0; u32[b + 3] = l.kindCode >>> 0;
    f32[b + 4] = sceneNumber(l.x, 0); f32[b + 5] = sceneNumber(l.y, 0); f32[b + 6] = sceneNumber(l.z, 0); f32[b + 7] = sceneNumber(l.range, 25);
  }
  for (let t = 0; t < tCount; t++) {
    const b = 4 + 128 + t * 24, tile = tiles[t];
    if (tile.matrix) f32.set(tile.matrix, b);
    f32.set(tile.uvRect, b + 16);
    f32[b + 20] = sceneNumber(tile.bias, 0.005); f32[b + 21] = sceneNumber(tile.softness, 0); f32[b + 22] = sceneNumber(tile.splitFar, 100); f32[b + 23] = 1 / Math.max(1, tile.size || 256);
  }
  return out;
}

// The renderers call the planner through this, from their own chunks.
if (typeof window !== "undefined") {
  window.__gosx_scene3d_shadows_api = {
    sceneFogLights, sceneShadowAtlasLights, sceneShadowAtlasSize, sceneShadowAtlasRequests,
    sceneShadowAtlasPlan, sceneShadowAtlasPack, sceneShadowAtlasPointRange, sceneShadowAtlasPointMatrices,
  };
}
