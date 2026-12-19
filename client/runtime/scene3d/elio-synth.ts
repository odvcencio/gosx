// WebGPU Procedural Substance-class .elio Texture Synthesizer for GoSX Scene3D.
// Exposed via window.__gosx_scene3d_elio_synth_api.
//
// Consumes compact (~2 KB) procedural .elio recipes (either JSON Recipe or binary
// "ELSY" v1 bytes produced by assetpipe/synth) and synthesizes PBR albedo,
// tangent-space normal, and packed ORM (R=AO, G=Roughness, B=Metalness)
// textures directly on the GPU without downloading multi-MB bitmaps.

interface ElioSynthColorStop {
  pos: number;
  color: [number, number, number, number];
}

interface ElioSynthNode {
  id: string;
  op: string;
  inputs?: string[];
  scale?: number;
  octaves?: number;
  lacunarity?: number;
  gain?: number;
  jitter?: number;
  metric?: string;
  strength?: number;
  weight?: number;
  mode?: string;
  seedOffset?: number;
  params?: number[];
  stops?: ElioSynthColorStop[];
}

interface ElioSynthOutputsSpec {
  heightNode: string;
  albedoNode: string;
  normalNode?: string;
  roughnessNode?: string;
  aoNode?: string;
  metalnessNode?: string;
  normalStrength?: number;
  roughnessRange?: [number, number];
  aoRadius?: number;
  aoStrength?: number;
  metalnessValue?: number;
}

interface ElioSynthRecipe {
  version?: number;
  name: string;
  kind?: string;
  resolution: [number, number];
  seed?: number;
  tileable?: boolean;
  nodes: ElioSynthNode[];
  outputs: ElioSynthOutputsSpec;
}

interface ElioSynthHost {
  inlineTiming?: boolean;
}

interface ElioSynthRunOptions {
  encoder?: any;
  host?: ElioSynthHost;
  inlineTiming?: boolean;
  generateMipmaps?: boolean;
  timestampWrites?: Record<string, unknown>;
}

interface ElioSynthTextureSet {
  key: string;
  name: string;
  width: number;
  height: number;
  mipLevelCount: number;
  albedo: any;
  normal: any;
  orm: any;
  heightTex: any;
  views: {
    albedo: any;
    normal: any;
    orm: any;
    height: any;
  };
  recipeBytes: number;
  estimatedRawBytes: number;
  lastUsedTick?: number;
  cached: boolean;
}

interface ElioSynthStats {
  synthesizedCount: number;
  cacheHits: number;
  evictions: number;
  cacheEntries: number;
  cacheEstimatedBytes: number;
  passesEncoded: number;
  totalRecipeBytes: number;
  totalEstimatedRawBytes: number;
  bandwidthSavingsRatio: number;
  disposed: boolean;
}

interface ElioSynthesizer {
  synthesize: (recipeOrBinary: ElioSynthRecipe | Uint8Array, opts?: ElioSynthRunOptions) => ElioSynthTextureSet;
  getCached: (key: string) => ElioSynthTextureSet | null;
  evict: (key: string) => boolean;
  prune: (maxEntries?: number, maxBytes?: number) => number;
  stats: () => ElioSynthStats;
  dispose: () => void;
}

interface ElioSynthMaterialsContext {
  device: any;
  encoder?: any;
  owner?: any;
  resources?: any;
  textureCache?: Map<string, any>;
  materials?: any[];
  recipes?: Array<ElioSynthRecipe | Uint8Array | { key?: string; recipe: ElioSynthRecipe | Uint8Array }>;
  bundle?: any;
  environment?: any;
  host?: ElioSynthHost;
  inlineTiming?: boolean;
  generateMipmaps?: boolean;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  timestampWrites?: Record<string, unknown>;
  dispose?: boolean;
}

interface ElioSynthMaterialsResult {
  active: boolean;
  synthesized: number;
  cacheHits: number;
  evicted: number;
  texturesByKey: Record<string, ElioSynthTextureSet>;
  stats: ElioSynthStats | null;
  synthesizer: ElioSynthesizer | null;
}

(function () {
  const MAX_NODES = 64;
  const OP_CODE: Record<string, number> = {
    perlin: 1,
    fbm: 2,
    voronoi: 3,
    warp: 4,
    blend: 5,
    color_ramp: 6,
    levels: 7,
    normal_from_height: 8,
    roughness_from_height: 9,
    ao_from_height: 10,
    terrain_splat: 11,
  };
  const CODE_TO_OP: Record<number, string> = {
    1: "perlin",
    2: "fbm",
    3: "voronoi",
    4: "warp",
    5: "blend",
    6: "color_ramp",
    7: "levels",
    8: "normal_from_height",
    9: "roughness_from_height",
    10: "ao_from_height",
    11: "terrain_splat",
  };

  const WGSL_SYNTH_HEIGHT_ALBEDO = [
    "struct SynthOp {",
    "    opCode: u32,",
    "    in0: u32,",
    "    in1: u32,",
    "    in2: u32,",
    "    scale: f32,",
    "    octaves: u32,",
    "    lacunarity: f32,",
    "    gain: f32,",
    "    jitter: f32,",
    "    strength: f32,",
    "    weight: f32,",
    "    seed: u32,",
    "    p0: vec4f,",
    "    c0: vec4f,",
    "    c1: vec4f,",
    "    c2: vec4f,",
    "};",
    "struct SynthUniforms {",
    "    dims: vec4u,",       // x=w, y=h, z=opCount, w=tileable
    "    slots: vec4u,",      // x=heightSlot, y=albedoSlot, z=metalSlot, w=seed
    "    derivation: vec4f,", // x=normalStrength, y=rMin, z=rMax
    "    metalnessValue: f32,",
    "    aoStrength: f32,",
    "};",
    "@group(0) @binding(0) var<uniform> u: SynthUniforms;",
    "@group(0) @binding(1) var<storage, read> ops: array<SynthOp>;",
    "@group(0) @binding(2) var outHeight: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(3) var outAlbedo: texture_storage_2d<rgba8unorm, write>;",
    "fn hash2(p: vec2i, seed: u32) -> f32 {",
    "    let h = u32(p.x) * 374761393u + u32(p.y) * 668265263u + seed * 1442695041u;",
    "    let m = (h ^ (h >> 13u)) * 1274126177u;",
    "    return f32((m ^ (m >> 16u)) & 0x00ffffffu) / 16777216.0;",
    "}",
    "fn wrapI(v: i32, period: i32) -> i32 {",
    "    if (u.dims.w == 0u || period <= 0) { return v; }",
    "    return ((v % period) + period) % period;",
    "}",
    "fn perlin2(uv: vec2f, scale: f32, seed: u32) -> f32 {",
    "    let p = uv * scale;",
    "    let i = vec2i(floor(p));",
    "    let f = fract(p);",
    "    let t = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);",
    "    let per = max(i32(round(scale)), 1);",
    "    let a = hash2(vec2i(wrapI(i.x, per), wrapI(i.y, per)), seed);",
    "    let b = hash2(vec2i(wrapI(i.x + 1, per), wrapI(i.y, per)), seed);",
    "    let c = hash2(vec2i(wrapI(i.x, per), wrapI(i.y + 1, per)), seed);",
    "    let d = hash2(vec2i(wrapI(i.x + 1, per), wrapI(i.y + 1, per)), seed);",
    "    return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);",
    "}",
    "fn fbm2(uv: vec2f, scale: f32, octaves: u32, lac: f32, gain: f32, seed: u32) -> f32 {",
    "    var amp = 0.5; var freq = scale; var sum = 0.0; var norm = 0.0;",
    "    for (var o = 0u; o < min(octaves, 12u); o++) {",
    "        sum += amp * perlin2(uv, freq, seed + o * 97u);",
    "        norm += amp; amp *= gain; freq *= lac;",
    "    }",
    "    return clamp(sum / max(norm, 1e-5), 0.0, 1.0);",
    "}",
    "fn voronoi2(uv: vec2f, scale: f32, jitter: f32, mode: f32, seed: u32) -> f32 {",
    "    let p = uv * scale; let i = vec2i(floor(p)); let per = max(i32(round(scale)), 1);",
    "    var f1 = 1e6; var f2 = 1e6;",
    "    for (var dy = -1; dy <= 1; dy++) {",
    "        for (var dx = -1; dx <= 1; dx++) {",
    "            let cell = i + vec2i(dx, dy);",
    "            let wc = vec2i(wrapI(cell.x, per), wrapI(cell.y, per));",
    "            let o = vec2f(0.5) + (vec2f(hash2(wc, seed), hash2(wc, seed + 17u)) - 0.5) * jitter;",
    "            let d = length(vec2f(cell) + o - p);",
    "            if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }",
    "        }",
    "    }",
    "    if (mode > 1.5) { return clamp(f2 - f1, 0.0, 1.0); }",
    "    if (mode > 0.5) { return clamp(f2, 0.0, 1.0); }",
    "    return clamp(f1, 0.0, 1.0);",
    "}",
    "@compute @workgroup_size(8, 8, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    if (gid.x >= u.dims.x || gid.y >= u.dims.y) { return; }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(u.dims.xy);",
    "    var regs: array<vec4f, 64>;",
    "    let count = min(u.dims.z, 64u);",
    "    for (var i = 0u; i < count; i++) {",
    "        let op = ops[i];",
    "        var res = vec4f(0.0, 0.0, 0.0, 1.0);",
    "        if (op.opCode == 1u) {",
    "            let v = perlin2(uv, op.scale, op.seed);",
    "            res = vec4f(v, v, v, 1.0);",
    "        } else if (op.opCode == 2u) {",
    "            let v = fbm2(uv, op.scale, op.octaves, op.lacunarity, op.gain, op.seed);",
    "            res = vec4f(v, v, v, 1.0);",
    "        } else if (op.opCode == 3u) {",
    "            let v = voronoi2(uv, op.scale, op.jitter, op.p0.x, op.seed);",
    "            res = vec4f(v, v, v, 1.0);",
    "        } else if (op.opCode == 4u) {",
    "            let src = regs[op.in0]; let w = regs[op.in1];",
    "            let disp = perlin2(uv + (w.xy - 0.5) * op.strength, 4.0, op.seed);",
    "            let m = mix(src.x, disp, 0.35);",
    "            res = vec4f(m, m, m, 1.0);",
    "        } else if (op.opCode == 5u) {",
    "            res = mix(regs[op.in0], regs[op.in1], clamp(op.weight, 0.0, 1.0));",
    "        } else if (op.opCode == 6u) {",
    "            let t = clamp(regs[op.in0].x, 0.0, 1.0);",
    "            res = select(mix(op.c0, op.c1, t * 2.0), mix(op.c1, op.c2, (t - 0.5) * 2.0), t >= 0.5);",
    "        } else if (op.opCode == 11u) {",
    "            let h = clamp(regs[op.in0].x, 0.0, 1.0); let m = clamp(regs[op.in1].x, 0.0, 1.0);",
    "            let rock = vec4f(0.38, 0.36, 0.34, 1.0); let grass = vec4f(0.22, 0.42, 0.18, 1.0);",
    "            let snow = vec4f(0.90, 0.92, 0.95, 1.0);",
    "            res = mix(mix(rock, grass, clamp(m * (1.2 - h), 0.0, 1.0)), snow, smoothstep(0.65, 0.85, h));",
    "        } else {",
    "            res = regs[op.in0];",
    "        }",
    "        regs[i] = res;",
    "    }",
    "    let hVal = regs[u.slots.x].x;",
    "    let metal = select(u.metalnessValue, regs[u.slots.z].x, u.slots.z < 64u);",
    "    textureStore(outHeight, vec2i(gid.xy), vec4f(hVal, metal, 0.0, 1.0));",
    "    textureStore(outAlbedo, vec2i(gid.xy), clamp(regs[u.slots.y], vec4f(0.0), vec4f(1.0)));",
    "}",
  ].join("\n");

  const WGSL_SYNTH_NORMAL_ORM = [
    "struct SynthUniforms {",
    "    dims: vec4u,",
    "    slots: vec4u,",
    "    derivation: vec4f,",
    "    metalnessValue: f32,",
    "    aoStrength: f32,",
    "};",
    "@group(0) @binding(0) var<uniform> u: SynthUniforms;",
    "@group(0) @binding(1) var inHeight: texture_2d<f32>;",
    "@group(0) @binding(2) var outNormal: texture_storage_2d<rgba8unorm, write>;",
    "@group(0) @binding(3) var outORM: texture_storage_2d<rgba8unorm, write>;",
    "fn loadH(p: vec2i) -> vec2f {",
    "    let w = i32(u.dims.x); let h = i32(u.dims.y);",
    "    let wp = vec2i(((p.x % w) + w) % w, ((p.y % h) + h) % h);",
    "    return textureLoad(inHeight, wp, 0).xy;",
    "}",
    "@compute @workgroup_size(8, 8, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    if (gid.x >= u.dims.x || gid.y >= u.dims.y) { return; }",
    "    let p = vec2i(gid.xy);",
    "    let c = loadH(p);",
    "    let hL = loadH(p + vec2i(-1, 0)).x; let hR = loadH(p + vec2i(1, 0)).x;",
    "    let hD = loadH(p + vec2i(0, -1)).x; let hU = loadH(p + vec2i(0, 1)).x;",
    "    let n = normalize(vec3f((hL - hR) * u.derivation.x, (hD - hU) * u.derivation.x, 1.0));",
    "    textureStore(outNormal, p, vec4f(n * 0.5 + 0.5, 1.0));",
    "    let hAvg = 0.25 * (loadH(p + vec2i(4, 0)).x + loadH(p + vec2i(-4, 0)).x + loadH(p + vec2i(0, 4)).x + loadH(p + vec2i(0, -4)).x);",
    "    let ao = clamp(1.0 - max(0.0, hAvg - c.x) * u.aoStrength * 4.0, 0.0, 1.0);",
    "    let slope = clamp(1.0 - n.z, 0.0, 1.0);",
    "    let rough = clamp(u.derivation.y + (1.0 - c.x) * (u.derivation.z - u.derivation.y) * 0.75 + slope * 0.25, 0.0, 1.0);",
    "    textureStore(outORM, p, vec4f(ao, rough, clamp(c.y, 0.0, 1.0), 1.0));",
    "}",
  ].join("\n");

  const WGSL_DOWNSAMPLE_MIP = [
    "struct MipUniforms { dimsAndMode: vec4u };", // x=dstW, y=dstH, z=isNormal, w=pad
    "@group(0) @binding(0) var<uniform> m: MipUniforms;",
    "@group(0) @binding(1) var srcMip: texture_2d<f32>;",
    "@group(0) @binding(2) var dstMip: texture_storage_2d<rgba8unorm, write>;",
    "@compute @workgroup_size(8, 8, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    if (gid.x >= m.dimsAndMode.x || gid.y >= m.dimsAndMode.y) { return; }",
    "    let base = vec2i(gid.xy) * 2;",
    "    let srcMax = vec2i(textureDimensions(srcMip, 0)) - vec2i(1);",
    "    let c00 = textureLoad(srcMip, clamp(base, vec2i(0), srcMax), 0);",
    "    let c10 = textureLoad(srcMip, clamp(base + vec2i(1, 0), vec2i(0), srcMax), 0);",
    "    let c01 = textureLoad(srcMip, clamp(base + vec2i(0, 1), vec2i(0), srcMax), 0);",
    "    let c11 = textureLoad(srcMip, clamp(base + vec2i(1, 1), vec2i(0), srcMax), 0);",
    "    var avg = (c00 + c10 + c01 + c11) * 0.25;",
    "    if (m.dimsAndMode.z != 0u) {",
    "        let n = normalize((avg.xyz * 2.0 - 1.0) + vec3f(0.0, 0.0, 1e-4));",
    "        avg = vec4f(n * 0.5 + 0.5, 1.0);",
    "    }",
    "    textureStore(dstMip, vec2i(gid.xy), clamp(avg, vec4f(0.0), vec4f(1.0)));",
    "}",
  ].join("\n");

  function decodeBinaryRecipe(data: Uint8Array): ElioSynthRecipe {
    if (!(data instanceof Uint8Array) || data.byteLength < 8) {
      throw new Error("elio-synth: invalid binary recipe payload");
    }
    if (data[0] !== 0x45 || data[1] !== 0x4c || data[2] !== 0x53 || data[3] !== 0x59) {
      throw new Error("elio-synth: invalid binary magic (expected ELSY)");
    }
    if (data[4] !== 1) throw new Error("elio-synth: unsupported binary version " + data[4]);
    let pos = 5;
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const dec = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;
    const u8 = (): number => { if (pos >= data.length) throw new Error("elio-synth: truncated payload"); return data[pos++]; };
    const uvar = (): number => {
      let res = 0, shift = 0;
      while (true) {
        const b = u8();
        res += (b & 0x7f) * Math.pow(2, shift);
        if ((b & 0x80) === 0) return res;
        shift += 7;
      }
    };
    const u32 = (): number => { const v = dv.getUint32(pos, true); pos += 4; return v; };
    const f32 = (): number => { const v = dv.getFloat32(pos, true); pos += 4; return v; };
    const str = (): string => {
      const len = uvar();
      const slice = data.subarray(pos, pos + len);
      pos += len;
      if (dec) return dec.decode(slice);
      let out = "";
      for (let i = 0; i < slice.length; i++) out += String.fromCharCode(slice[i]);
      return out;
    };

    const kindByte = u8();
    const kind = (kindByte & 1) !== 0 ? "terrain" : "material";
    const tileable = (kindByte & 0x80) !== 0;
    const name = str();
    const rx = uvar(), ry = uvar();
    const seed = u32();
    const nodeCount = uvar();
    const nodes: ElioSynthNode[] = [];
    const rawInputs: number[][] = [];
    for (let i = 0; i < nodeCount; i++) {
      const id = str();
      const op = CODE_TO_OP[u8()];
      if (!op) throw new Error("elio-synth: unknown op code in binary recipe");
      const inCount = uvar();
      const inArr: number[] = [];
      for (let j = 0; j < inCount; j++) inArr.push(uvar());
      rawInputs.push(inArr);
      const scale = f32();
      const octaves = u8();
      const lacunarity = f32();
      const gain = f32();
      const jitter = f32();
      const metric = str();
      const strength = f32();
      const weight = f32();
      const mode = str();
      const seedOffset = u32();
      const params = [f32(), f32(), f32(), f32()];
      const stopCount = uvar();
      const stops: ElioSynthColorStop[] = [];
      for (let s = 0; s < stopCount; s++) {
        stops.push({ pos: f32(), color: [f32(), f32(), f32(), f32()] });
      }
      nodes.push({ id, op, scale, octaves, lacunarity, gain, jitter, metric, strength, weight, mode, seedOffset, params, stops });
    }
    for (let i = 0; i < nodes.length; i++) {
      if (rawInputs[i].length > 0) nodes[i].inputs = rawInputs[i].map((idx) => nodes[idx].id);
    }
    const heightNode = nodes[uvar()].id;
    const albedoNode = nodes[uvar()].id;
    const optNode = (): string | undefined => { const v = uvar(); return v === 0 ? undefined : nodes[v - 1].id; };
    const normalNode = optNode();
    const roughnessNode = optNode();
    const aoNode = optNode();
    const metalnessNode = optNode();
    const normalStrength = f32();
    const rMin = f32(), rMax = f32();
    const aoRadius = f32(), aoStrength = f32(), metalnessValue = f32();
    return {
      version: 1,
      name,
      kind,
      resolution: [rx, ry],
      seed,
      tileable,
      nodes,
      outputs: { heightNode, albedoNode, normalNode, roughnessNode, aoNode, metalnessNode, normalStrength, roughnessRange: [rMin, rMax], aoRadius, aoStrength, metalnessValue },
    };
  }

  function hashRecipeKey(r: ElioSynthRecipe): string {
    const raw = JSON.stringify(r);
    let h = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return r.name + "-" + r.resolution[0] + "x" + r.resolution[1] + "-" + (h >>> 0).toString(16);
  }

  function compileRecipe(input: ElioSynthRecipe | Uint8Array): { recipe: ElioSynthRecipe; recipeBytes: number; key: string; opBuffer: ArrayBuffer; heightSlot: number; albedoSlot: number; metalSlot: number } {
    let recipeBytes = 0;
    let recipe: ElioSynthRecipe;
    if (input instanceof Uint8Array) {
      recipeBytes = input.byteLength;
      recipe = decodeBinaryRecipe(input);
    } else {
      recipe = input;
      recipeBytes = JSON.stringify(recipe).length;
    }
    if (!recipe || !Array.isArray(recipe.nodes) || recipe.nodes.length === 0 || recipe.nodes.length > MAX_NODES) {
      throw new Error("elio-synth: recipe must contain 1.." + MAX_NODES + " nodes");
    }
    const [w, h] = recipe.resolution || [512, 512];
    if (w < 16 || h < 16 || (w & (w - 1)) !== 0 || (h & (h - 1)) !== 0) {
      throw new Error("elio-synth: resolution must be power-of-two >= 16");
    }
    const slotById = new Map<string, number>();
    recipe.nodes.forEach((n, i) => slotById.set(n.id, i));
    const heightSlot = slotById.get(recipe.outputs.heightNode);
    const albedoSlot = slotById.get(recipe.outputs.albedoNode);
    if (heightSlot === undefined || albedoSlot === undefined) {
      throw new Error("elio-synth: outputs.heightNode and outputs.albedoNode must exist");
    }
    const metalSlot = recipe.outputs.metalnessNode ? (slotById.get(recipe.outputs.metalnessNode) ?? 64) : 64;
    const opBuffer = compileOpBuffer(recipe, slotById);
    return { recipe, recipeBytes, key: hashRecipeKey(recipe), opBuffer, heightSlot, albedoSlot, metalSlot };
  }

  function compileOpBuffer(recipe: ElioSynthRecipe, slotById: Map<string, number>): ArrayBuffer {
    // 28 words = 112 bytes per SynthOp (matches WGSL struct SynthOp alignment: 12 scalars + 4 vec4f = 48 + 64 = 112 bytes).
    const strideWords = 28;
    const buf = new ArrayBuffer(MAX_NODES * strideWords * 4);
    const u32 = new Uint32Array(buf);
    const f32 = new Float32Array(buf);
    const baseSeed = (recipe.seed ?? 1) >>> 0;
    recipe.nodes.forEach((n, idx) => {
      const b = idx * strideWords;
      const code = OP_CODE[n.op] || 0;
      if (!code) throw new Error("elio-synth: unsupported op " + n.op);
      const ins = n.inputs || [];
      u32[b + 0] = code;
      u32[b + 1] = ins[0] ? (slotById.get(ins[0]) ?? 0) : 0;
      u32[b + 2] = ins[1] ? (slotById.get(ins[1]) ?? 0) : 0;
      u32[b + 3] = ins[2] ? (slotById.get(ins[2]) ?? 0) : 0;
      f32[b + 4] = n.scale || 4;
      u32[b + 5] = (n.octaves || 4) >>> 0;
      f32[b + 6] = n.lacunarity || 2;
      f32[b + 7] = n.gain || 0.5;
      f32[b + 8] = n.jitter ?? 1;
      f32[b + 9] = n.strength || 0.2;
      f32[b + 10] = n.weight ?? 0.5;
      u32[b + 11] = (baseSeed ^ (n.seedOffset || 0)) >>> 0;
      f32[b + 12] = n.metric === "f2_f1" || n.metric === "edge" ? 2 : n.metric === "f2" ? 1 : 0;
      const stops = n.stops || [];
      const c0 = stops[0]?.color || [0, 0, 0, 1];
      const c1 = stops[Math.floor(stops.length / 2)]?.color || [0.5, 0.5, 0.5, 1];
      const c2 = stops[stops.length - 1]?.color || [1, 1, 1, 1];
      for (let c = 0; c < 4; c++) {
        f32[b + 16 + c] = c0[c] ?? 1;
        f32[b + 20 + c] = c1[c] ?? 1;
        f32[b + 24 + c] = c2[c] ?? 1;
      }
    });
    return buf;
  }

  function createSynthesizer(
    device: any,
    defaultOpts: { labelPrefix?: string; host?: ElioSynthHost; generateMipmaps?: boolean; maxCacheEntries?: number; maxCacheBytes?: number } = {}
  ): ElioSynthesizer {
    if (!device) throw new Error("elio-synth: WebGPU device is required");
    const prefix = defaultOpts.labelPrefix || "gosx-elio-synth-";
    const cache = new Map<string, ElioSynthTextureSet>();
    const owned = new Set<any>();
    let disposed = false;
    let synthesizedCount = 0;
    let cacheHits = 0;
    let evictions = 0;
    let passesEncoded = 0;
    let totalRecipeBytes = 0;
    let totalEstimatedRawBytes = 0;
    let useTick = 0;
    const defaultMaxEntries = typeof defaultOpts.maxCacheEntries === "number" && defaultOpts.maxCacheEntries > 0 ? Math.floor(defaultOpts.maxCacheEntries) : 64;
    const defaultMaxBytes = typeof defaultOpts.maxCacheBytes === "number" && defaultOpts.maxCacheBytes > 0 ? Math.floor(defaultOpts.maxCacheBytes) : 256 * 1024 * 1024;

    const pHeightAlbedo = device.createComputePipeline({
      label: prefix + "height-albedo",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ label: prefix + "height-albedo-mod", code: WGSL_SYNTH_HEIGHT_ALBEDO }),
        entryPoint: "main",
      },
    });
    const pNormalORM = device.createComputePipeline({
      label: prefix + "normal-orm",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ label: prefix + "normal-orm-mod", code: WGSL_SYNTH_NORMAL_ORM }),
        entryPoint: "main",
      },
    });
    let pDownsampleMip: any = null;

    function destroyTex(tex: any): void {
      if (!tex) return;
      owned.delete(tex);
      if (typeof tex.destroy === "function") tex.destroy();
    }

    function evict(key: string): boolean {
      const entry = cache.get(key);
      if (!entry) return false;
      cache.delete(key);
      destroyTex(entry.albedo);
      destroyTex(entry.normal);
      destroyTex(entry.orm);
      destroyTex(entry.heightTex);
      evictions++;
      return true;
    }

    function prune(maxEntries = defaultMaxEntries, maxBytes = defaultMaxBytes): number {
      const eCap = Math.max(0, Math.floor(maxEntries));
      const bCap = Math.max(0, Math.floor(maxBytes));
      let totalBytes = 0;
      for (const entry of cache.values()) totalBytes += entry.estimatedRawBytes;
      if (cache.size <= eCap && totalBytes <= bCap) return 0;
      const ordered = Array.from(cache.values()).sort((a, b) => (a.lastUsedTick || 0) - (b.lastUsedTick || 0));
      let count = 0;
      for (let i = 0; i < ordered.length; i++) {
        if (cache.size <= eCap && totalBytes <= bCap) break;
        const victim = ordered[i]!;
        if (evict(victim.key)) {
          totalBytes -= victim.estimatedRawBytes;
          count++;
        }
      }
      return count;
    }

    function encodeMipChain(encoder: any, tex: any, width: number, height: number, mipCount: number, isNormal: boolean, tag: string): void {
      if (mipCount <= 1) return;
      if (!pDownsampleMip) {
        pDownsampleMip = device.createComputePipeline({
          label: prefix + "downsample-mip",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ label: prefix + "downsample-mip-mod", code: WGSL_DOWNSAMPLE_MIP }),
            entryPoint: "main",
          },
        });
      }
      // Allocate 256-byte aligned per-mip uniform slots so queue.writeBuffer across levels/chains never clobbers prior dispatches.
      const slotStride = 256;
      const slotCount = mipCount - 1;
      const chainUniformBuf = device.createBuffer({
        label: prefix + "mip-uniforms-" + tag,
        size: slotCount * slotStride,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      owned.add(chainUniformBuf);
      let mw = width;
      let mh = height;
      const uData = new Uint32Array(4);
      for (let level = 1; level < mipCount; level++) {
        mw = Math.max(1, mw >> 1);
        mh = Math.max(1, mh >> 1);
        uData[0] = mw >>> 0;
        uData[1] = mh >>> 0;
        uData[2] = isNormal ? 1 : 0;
        uData[3] = 0;
        const offset = (level - 1) * slotStride;
        device.queue.writeBuffer(chainUniformBuf, offset, uData);
        const srcView = tex.createView({ dimension: "2d", baseMipLevel: level - 1, mipLevelCount: 1 });
        const dstView = tex.createView({ dimension: "2d", baseMipLevel: level, mipLevelCount: 1 });
        const bgMip = device.createBindGroup({
          label: prefix + "bg-mip-" + tag + "-" + level,
          layout: pDownsampleMip.getBindGroupLayout ? pDownsampleMip.getBindGroupLayout(0) : undefined,
          entries: [
            { binding: 0, resource: { buffer: chainUniformBuf, offset, size: 16 } },
            { binding: 1, resource: srcView },
            { binding: 2, resource: dstView },
          ],
        });
        const cp = encoder.beginComputePass({ label: prefix + "mip-" + tag + "-" + level });
        cp.setPipeline(pDownsampleMip);
        cp.setBindGroup(0, bgMip);
        cp.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8), 1);
        cp.end();
        passesEncoded++;
      }
    }

    function synthesize(recipeOrBinary: ElioSynthRecipe | Uint8Array, opts: ElioSynthRunOptions = {}): ElioSynthTextureSet {
      if (disposed) throw new Error("elio-synth: synthesizer is disposed");
      const compiled = compileRecipe(recipeOrBinary);
      const existing = cache.get(compiled.key);
      if (existing) {
        existing.lastUsedTick = ++useTick;
        cacheHits++;
        return Object.assign({}, existing, { cached: true });
      }

      const r = compiled.recipe;
      const [width, height] = r.resolution;
      const wantMips = Boolean(opts.generateMipmaps ?? defaultOpts.generateMipmaps);
      const mipLevelCount = wantMips ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
      const uniformBuf = device.createBuffer({ label: prefix + compiled.key + "-uniforms", size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const opStorageBuf = device.createBuffer({ label: prefix + compiled.key + "-ops", size: compiled.opBuffer.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      owned.add(uniformBuf);
      owned.add(opStorageBuf);
      device.queue.writeBuffer(opStorageBuf, 0, compiled.opBuffer);

      const uArr = new ArrayBuffer(64);
      const u32 = new Uint32Array(uArr);
      const f32 = new Float32Array(uArr);
      u32[0] = width >>> 0;
      u32[1] = height >>> 0;
      u32[2] = r.nodes.length >>> 0;
      u32[3] = r.tileable !== false ? 1 : 0;
      u32[4] = compiled.heightSlot >>> 0;
      u32[5] = compiled.albedoSlot >>> 0;
      u32[6] = compiled.metalSlot >>> 0;
      u32[7] = (r.seed ?? 1) >>> 0;
      f32[8] = r.outputs.normalStrength ?? 2.0;
      f32[9] = r.outputs.roughnessRange?.[0] ?? 0.35;
      f32[10] = r.outputs.roughnessRange?.[1] ?? 0.85;
      f32[11] = r.outputs.aoStrength ?? 0.75;
      f32[12] = r.outputs.metalnessValue ?? 0.0;
      f32[13] = r.outputs.aoStrength ?? 0.75;
      device.queue.writeBuffer(uniformBuf, 0, uArr);

      const STORAGE_TEX = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
      const heightTex = device.createTexture({ label: prefix + compiled.key + "-height", size: [width, height, 1], format: "rgba16float", usage: STORAGE_TEX });
      const albedo = device.createTexture({ label: prefix + compiled.key + "-albedo", size: [width, height, 1], mipLevelCount, format: "rgba8unorm", usage: STORAGE_TEX | GPUTextureUsage.RENDER_ATTACHMENT });
      const normal = device.createTexture({ label: prefix + compiled.key + "-normal", size: [width, height, 1], mipLevelCount, format: "rgba8unorm", usage: STORAGE_TEX });
      const orm = device.createTexture({ label: prefix + compiled.key + "-orm", size: [width, height, 1], mipLevelCount, format: "rgba8unorm", usage: STORAGE_TEX });
      owned.add(heightTex);
      owned.add(albedo);
      owned.add(normal);
      owned.add(orm);

      const mip0ViewDesc = mipLevelCount > 1 ? { dimension: "2d", baseMipLevel: 0, mipLevelCount: 1 } : { dimension: "2d" };
      const fullViewDesc = mipLevelCount > 1 ? { dimension: "2d", baseMipLevel: 0, mipLevelCount } : { dimension: "2d" };
      const views = {
        height: heightTex.createView({ dimension: "2d" }),
        albedo: albedo.createView(fullViewDesc),
        normal: normal.createView(fullViewDesc),
        orm: orm.createView(fullViewDesc),
      };
      const storageViews = {
        albedo: mipLevelCount > 1 ? albedo.createView(mip0ViewDesc) : views.albedo,
        normal: mipLevelCount > 1 ? normal.createView(mip0ViewDesc) : views.normal,
        orm: mipLevelCount > 1 ? orm.createView(mip0ViewDesc) : views.orm,
      };

      const bg0 = device.createBindGroup({
        label: prefix + "bg-ha-" + compiled.key,
        layout: pHeightAlbedo.getBindGroupLayout ? pHeightAlbedo.getBindGroupLayout(0) : undefined,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: { buffer: opStorageBuf } },
          { binding: 2, resource: views.height },
          { binding: 3, resource: storageViews.albedo },
        ],
      });
      const bg1 = device.createBindGroup({
        label: prefix + "bg-norm-" + compiled.key,
        layout: pNormalORM.getBindGroupLayout ? pNormalORM.getBindGroupLayout(0) : undefined,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: views.height },
          { binding: 2, resource: storageViews.normal },
          { binding: 3, resource: storageViews.orm },
        ],
      });

      const ownEncoder = !opts.encoder;
      const encoder = opts.encoder || device.createCommandEncoder({ label: prefix + compiled.key });
      const inlineTiming = Boolean(opts.inlineTiming ?? opts.host?.inlineTiming ?? defaultOpts.host?.inlineTiming);

      const passDesc1: Record<string, unknown> = { label: prefix + "pass-height-albedo" };
      const passDesc2: Record<string, unknown> = { label: prefix + "pass-normal-orm" };
      if (opts.timestampWrites && !inlineTiming) {
        passDesc1.timestampWrites = opts.timestampWrites;
      }

      const gx = Math.ceil(width / 8);
      const gy = Math.ceil(height / 8);

      const cp1 = encoder.beginComputePass(passDesc1);
      cp1.setPipeline(pHeightAlbedo);
      cp1.setBindGroup(0, bg0);
      cp1.dispatchWorkgroups(gx, gy, 1);
      cp1.end();

      const cp2 = encoder.beginComputePass(passDesc2);
      cp2.setPipeline(pNormalORM);
      cp2.setBindGroup(0, bg1);
      cp2.dispatchWorkgroups(gx, gy, 1);
      cp2.end();
      passesEncoded += 2;

      if (mipLevelCount > 1) {
        encodeMipChain(encoder, albedo, width, height, mipLevelCount, false, compiled.key + "-albedo");
        encodeMipChain(encoder, normal, width, height, mipLevelCount, true, compiled.key + "-normal");
        encodeMipChain(encoder, orm, width, height, mipLevelCount, false, compiled.key + "-orm");
      }

      if (ownEncoder) {
        device.queue.submit([encoder.finish()]);
      }

      const estimatedRawBytes = width * height * 12; // albedo(4) + normal(4) + orm(4)
      synthesizedCount++;
      totalRecipeBytes += compiled.recipeBytes;
      totalEstimatedRawBytes += estimatedRawBytes;

      const result: ElioSynthTextureSet = {
        key: compiled.key,
        name: r.name,
        width,
        height,
        mipLevelCount,
        albedo,
        normal,
        orm,
        heightTex,
        views,
        recipeBytes: compiled.recipeBytes,
        estimatedRawBytes,
        lastUsedTick: ++useTick,
        cached: false,
      };
      cache.set(compiled.key, result);
      prune(defaultMaxEntries, defaultMaxBytes);
      return result;
    }

    function getCached(key: string): ElioSynthTextureSet | null {
      const found = cache.get(key) || null;
      if (found) found.lastUsedTick = ++useTick;
      return found;
    }

    function stats(): ElioSynthStats {
      let cacheEstimatedBytes = 0;
      for (const entry of cache.values()) cacheEstimatedBytes += entry.estimatedRawBytes;
      return {
        synthesizedCount,
        cacheHits,
        evictions,
        cacheEntries: cache.size,
        cacheEstimatedBytes,
        passesEncoded,
        totalRecipeBytes,
        totalEstimatedRawBytes,
        bandwidthSavingsRatio: totalRecipeBytes > 0 ? totalEstimatedRawBytes / totalRecipeBytes : 0,
        disposed,
      };
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      cache.clear();
      for (const res of Array.from(owned)) {
        if (res && typeof res.destroy === "function") res.destroy();
      }
      owned.clear();
    }

    return { synthesize, getCached, evict, prune, stats, dispose };
  }

  const deviceSynthesizers = new WeakMap<object, ElioSynthesizer>();
  const ownerSynthTexCaches = new WeakMap<object, { cache: Map<string, any>; keys: Set<string> }>();

  function resolveSynthOwnerKey(ownerOrCtx: any, device?: any): object | null {
    if (ownerOrCtx && typeof ownerOrCtx === "object") {
      if (ownerOrCtx.owner && typeof ownerOrCtx.owner === "object") return ownerOrCtx.owner;
      if (ownerOrCtx.resources && typeof ownerOrCtx.resources === "object") {
        return ownerOrCtx.resources.owner || ownerOrCtx.resources;
      }
      if (!device) return ownerOrCtx;
    }
    return (device && typeof device === "object") ? device : null;
  }

  function synthTextureCacheKey(descriptor: Record<string, any>): string {
    return [
      descriptor.uri,
      descriptor.role,
      descriptor.colorSpace,
      descriptor.view,
      descriptor.format,
      descriptor.width,
      descriptor.height,
      descriptor.faces,
      descriptor.mipLevels,
      descriptor.previewURI,
      descriptor.refinementURI,
      descriptor.wrapS,
      descriptor.wrapT,
    ].join("\u0000");
  }

  function wireMaterialSynthTextures(mat: any, texSet: ElioSynthTextureSet, texCache?: Map<string, any>, ownerKey?: object): void {
    if (!mat || typeof mat !== "object") return;
    mat._elioSynthTextures = texSet;
    const descriptors: Record<string, any> = Object.assign({}, mat.textureDescriptors || null);
    const wrapMode = 10497;
    const slots = [
      { prop: "texture", descKey: "baseColor", role: "base-color", colorSpace: "srgb", texture: texSet.albedo, view: texSet.views.albedo },
      { prop: "normalMap", descKey: "normal", role: "normal", colorSpace: "linear", texture: texSet.normal, view: texSet.views.normal },
      { prop: "roughnessMap", descKey: "roughness", role: "roughness", colorSpace: "linear", texture: texSet.orm, view: texSet.views.orm },
      { prop: "metalnessMap", descKey: "metalness", role: "metalness", colorSpace: "linear", texture: texSet.orm, view: texSet.views.orm },
      { prop: "occlusionMap", descKey: "occlusion", role: "ambient-occlusion", colorSpace: "linear", texture: texSet.orm, view: texSet.views.orm },
    ];
    let inserted = false;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!;
      const uri = "elio-synth://" + texSet.key + "/" + slot.descKey;
      if (!mat[slot.prop] || (typeof mat[slot.prop] === "string" && mat[slot.prop].startsWith("elio-synth://"))) {
        mat[slot.prop] = uri;
      }
      const desc = {
        uri,
        role: slot.role,
        colorSpace: slot.colorSpace,
        view: "2d",
        format: "rgba8unorm",
        width: texSet.width,
        height: texSet.height,
        faces: 0,
        mipLevels: texSet.mipLevelCount,
        previewURI: "",
        refinementURI: "",
        wrapS: wrapMode,
        wrapT: wrapMode,
      };
      if (!descriptors[slot.descKey] || (typeof descriptors[slot.descKey].uri === "string" && descriptors[slot.descKey].uri.startsWith("elio-synth://"))) {
        descriptors[slot.descKey] = desc;
      }
      if (texCache && typeof texCache.set === "function") {
        const cKey = synthTextureCacheKey(descriptors[slot.descKey]);
        texCache.set(cKey, {
          texture: slot.texture,
          view: slot.view,
          src: uri,
          descriptor: descriptors[slot.descKey],
          colorSpace: slot.colorSpace,
          levels: texSet.mipLevelCount,
          loaded: true,
          pending: false,
          failed: false,
          generation: (texCache as any)._gosxGeneration || null,
          disposed: false,
          syntheticElio: true,
        });
        if (ownerKey) {
          let tracked = ownerSynthTexCaches.get(ownerKey);
          if (!tracked) {
            tracked = { cache: texCache, keys: new Set<string>() };
            ownerSynthTexCaches.set(ownerKey, tracked);
          }
          tracked.keys.add(cKey);
        }
        inserted = true;
      }
    }
    mat.textureDescriptors = descriptors;
    if (inserted && texCache && (texCache as any)._gosxGeneration && typeof (texCache as any)._gosxGeneration.onResourceReady === "function") {
      (texCache as any)._gosxGeneration.onResourceReady();
    }
  }

  function resolveMaterialTexture(mat: any, slot = "baseColor"): { texture: any; view: any; descriptor: any } | null {
    const texSet: ElioSynthTextureSet | undefined = mat && mat._elioSynthTextures;
    if (!texSet) return null;
    const s = String(slot || "baseColor").toLowerCase();
    if (s === "basecolor" || s === "albedo" || s === "texture") {
      return { texture: texSet.albedo, view: texSet.views.albedo, descriptor: mat.textureDescriptors?.baseColor || null };
    }
    if (s === "normal" || s === "normalmap") {
      return { texture: texSet.normal, view: texSet.views.normal, descriptor: mat.textureDescriptors?.normal || null };
    }
    if (s === "roughness" || s === "roughnessmap" || s === "metalness" || s === "metalnessmap" || s === "occlusion" || s === "occlusionmap" || s === "orm") {
      return { texture: texSet.orm, view: texSet.views.orm, descriptor: mat.textureDescriptors?.[s.replace("map", "")] || mat.textureDescriptors?.roughness || null };
    }
    if (s === "height" || s === "heightmap") {
      return { texture: texSet.heightTex, view: texSet.views.height, descriptor: null };
    }
    return null;
  }

  function resolveMaterialTextures(mat: any): Record<string, { texture: any; view: any; descriptor: any }> | null {
    if (!mat || !mat._elioSynthTextures) return null;
    return {
      baseColor: resolveMaterialTexture(mat, "baseColor")!,
      normal: resolveMaterialTexture(mat, "normal")!,
      roughness: resolveMaterialTexture(mat, "roughness")!,
      metalness: resolveMaterialTexture(mat, "metalness")!,
      occlusion: resolveMaterialTexture(mat, "occlusion")!,
      height: resolveMaterialTexture(mat, "height")!,
    };
  }

  function ensureSynthesizedMaterials(ctx: ElioSynthMaterialsContext): ElioSynthMaterialsResult {
    const empty: ElioSynthMaterialsResult = {
      active: false,
      synthesized: 0,
      cacheHits: 0,
      evicted: 0,
      texturesByKey: Object.create(null),
      stats: null,
      synthesizer: null,
    };
    if (!ctx || !ctx.device) return empty;
    const ownerKey: object = resolveSynthOwnerKey(ctx, ctx.device) || ctx.device;
    if (ctx.dispose === true) {
      disposeDevice(ownerKey);
      return empty;
    }

    const recipes: Array<{ payload: ElioSynthRecipe | Uint8Array; mat?: any }> = [];
    if (Array.isArray(ctx.recipes)) {
      for (let i = 0; i < ctx.recipes.length; i++) {
        const item = ctx.recipes[i];
        if (!item) continue;
        if (item instanceof Uint8Array || ("nodes" in item && "outputs" in item)) {
          recipes.push({ payload: item as ElioSynthRecipe | Uint8Array });
        } else if ((item as { recipe?: ElioSynthRecipe | Uint8Array }).recipe) {
          recipes.push({ payload: (item as { recipe: ElioSynthRecipe | Uint8Array }).recipe });
        }
      }
    }
    const mats = Array.isArray(ctx.materials)
      ? ctx.materials
      : (ctx.bundle && Array.isArray(ctx.bundle.materials) ? ctx.bundle.materials : []);
    for (let i = 0; i < mats.length; i++) {
      const mat = mats[i];
      if (!mat) continue;
      const payload = mat.elioBinary || mat.elioRecipe || mat.synthRecipe || mat.elioGraph || (mat.elioSynth && (mat.elioSynth.recipe || (mat.elioSynth.nodes ? mat.elioSynth : null)));
      if (payload) recipes.push({ payload, mat });
    }
    const envRecipes = ctx.environment && ctx.environment.elioSynth && Array.isArray(ctx.environment.elioSynth.recipes)
      ? ctx.environment.elioSynth.recipes
      : [];
    for (let i = 0; i < envRecipes.length; i++) {
      if (envRecipes[i]) recipes.push({ payload: envRecipes[i] });
    }

    if (recipes.length === 0) return empty;

    let synth = deviceSynthesizers.get(ownerKey);
    if (!synth || synth.stats().disposed) {
      synth = createSynthesizer(ctx.device, {
        host: ctx.host,
        generateMipmaps: ctx.generateMipmaps !== false,
        maxCacheEntries: ctx.maxCacheEntries,
        maxCacheBytes: ctx.maxCacheBytes,
      });
      deviceSynthesizers.set(ownerKey, synth);
    }

    const texturesByKey: Record<string, ElioSynthTextureSet> = Object.create(null);
    const texCache: Map<string, any> | undefined = ctx.textureCache
      || (ctx.owner && ctx.owner.textureCache)
      || (ctx.resources && ctx.resources.textureCache)
      || undefined;
    let synthesized = 0;
    let cacheHits = 0;
    for (let i = 0; i < recipes.length; i++) {
      const entry = recipes[i]!;
      const texSet = synth.synthesize(entry.payload, {
        encoder: ctx.encoder,
        host: ctx.host,
        inlineTiming: ctx.inlineTiming,
        generateMipmaps: ctx.generateMipmaps !== false,
        timestampWrites: ctx.timestampWrites,
      });
      texturesByKey[texSet.key] = texSet;
      if (texSet.cached) cacheHits++;
      else synthesized++;
      if (entry.mat) {
        wireMaterialSynthTextures(entry.mat, texSet, texCache, ownerKey);
      }
    }

    let evicted = 0;
    if (ctx.maxCacheEntries !== undefined || ctx.maxCacheBytes !== undefined) {
      evicted = synth.prune(ctx.maxCacheEntries, ctx.maxCacheBytes);
    }

    return {
      active: true,
      synthesized,
      cacheHits,
      evicted,
      texturesByKey,
      stats: synth.stats(),
      synthesizer: synth,
    };
  }

  function disposeDevice(ownerOrDevice: any): void {
    const key = resolveSynthOwnerKey(ownerOrDevice);
    if (!key) return;
    const trackedTex = ownerSynthTexCaches.get(key);
    if (trackedTex) {
      for (const ck of trackedTex.keys) {
        const rec = trackedTex.cache.get(ck);
        if (rec) rec.disposed = true;
        trackedTex.cache.delete(ck);
      }
      ownerSynthTexCaches.delete(key);
    }
    const synth = deviceSynthesizers.get(key);
    if (synth) {
      synth.dispose();
      deviceSynthesizers.delete(key);
    }
  }

  window.__gosx_scene3d_elio_synth_api = {
    WGSL_DOWNSAMPLE_MIP,
    decodeBinaryRecipe,
    compileRecipe,
    createSynthesizer,
    ensureSynthesizedMaterials,
    resolveMaterialTexture,
    resolveMaterialTextures,
    disposeDevice,
  };
})();
