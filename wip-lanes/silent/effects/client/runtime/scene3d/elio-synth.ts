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

interface ElioSynthCompiled {
  recipe: ElioSynthRecipe;
  recipeBytes: number;
  key: string;
  opBuffer: ArrayBuffer;
  heightSlot: number;
  albedoSlot: number;
  metalSlot: number;
  normalSlot: number;
  roughSlot: number;
  aoSlot: number;
  // Bit 1: the normal node gives the normal itself; 2 roughness; 4 occlusion.
  derived: number;
  normalStrength: number;
  roughness: [number, number];
  aoStrength: number;
  aoTexels: number;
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
  // Scene-wide defaults from environment.elioSynth.
  config?: any;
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
  normalSrc?: any;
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
  release: () => void;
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
  config?: any;
  // textureKey names a descriptor the way the renderer's texture cache does.
  textureKey?: (uri: string, descriptor: any, role: string, colorSpace: string) => { key: string; descriptor: any };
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

  // One op is 56 words: 12 scalars, p0, eight stop positions and eight colours.
  // p0 holds the voronoi metric (x), the blend mode (x) and whether it has a mask
  // (y), the levels range (xyzw) or the number of colour stops (x).
  const OP_WORDS = 56;
  const MAX_STOPS = 8;

  const WGSL_SYNTH_UNIFORMS = [
    "struct SynthUniforms {",
    "    dims: vec4u,",       // x=w, y=h, z=opCount, w=tileable
    "    slots: vec4u,",      // x=height, y=albedo, z=metal, w=seed
    "    derived: vec4u,",    // x=normal, y=roughness, z=AO slot, w=which of them are read as they are
    "    derivation: vec4f,", // x=normalStrength, y=rMin, z=rMax, w=AO radius in texels
    "    metalnessValue: f32,",
    "    aoStrength: f32,",
    "    linearAlbedo: f32,",
    "};",
    "@group(0) @binding(0) var<uniform> u: SynthUniforms;",
  ].join("\n");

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
    "    positions: array<vec4f, 2>,",
    "    colors: array<vec4f, 8>,",
    "};",
    WGSL_SYNTH_UNIFORMS,
    "@group(0) @binding(1) var<storage, read> ops: array<SynthOp>;",
    "@group(0) @binding(2) var outHeight: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(3) var outAlbedo: texture_storage_2d<rgba8unorm, write>;",
    "@group(0) @binding(4) var outNormalSrc: texture_storage_2d<rgba16float, write>;",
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
    "fn blend2(a: vec3f, b: vec3f, mode: f32, w: f32, h: f32) -> vec3f {",
    "    if (mode > 3.5) { return mix(a, b, smoothstep(0.9 - w, 1.1 - w, h)); }",
    "    if (mode > 2.5) { return mix(a, select(2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b), a >= vec3f(0.5)), w); }",
    "    if (mode > 1.5) { return a * mix(vec3f(1.0), b, w); }",
    "    if (mode > 0.5) { return a + b * w; }",
    "    return mix(a, b, w);",
    "}",
    "fn linearFromSRGB(c: vec3f) -> vec3f {",
    "    return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));",
    "}",
    "@compute @workgroup_size(8, 8, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    if (gid.x >= u.dims.x || gid.y >= u.dims.y) { return; }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(u.dims.xy);",
    "    var regs: array<vec4f, 64>;",
    "    let count = min(u.dims.z, 64u);",
    "    for (var i = 0u; i < count; i++) {",
    "        let code = ops[i].opCode; let a = regs[ops[i].in0]; let b = regs[ops[i].in1]; let p0 = ops[i].p0;",
    "        var res = a;",
    "        if (code == 1u) {",
    "            res = vec4f(vec3f(perlin2(uv, ops[i].scale, ops[i].seed)), 1.0);",
    "        } else if (code == 2u) {",
    "            res = vec4f(vec3f(fbm2(uv, ops[i].scale, ops[i].octaves, ops[i].lacunarity, ops[i].gain, ops[i].seed)), 1.0);",
    "        } else if (code == 3u) {",
    "            res = vec4f(vec3f(voronoi2(uv, ops[i].scale, ops[i].jitter, p0.x, ops[i].seed)), 1.0);",
    "        } else if (code == 4u) {",
    "            let disp = perlin2(uv + (b.xy - 0.5) * ops[i].strength, 4.0, ops[i].seed);",
    "            res = vec4f(vec3f(mix(a.x, disp, 0.35)), 1.0);",
    "        } else if (code == 5u) {",
    "            var w = clamp(ops[i].weight, 0.0, 1.0); var h = b.x;",
    "            if (p0.y > 0.5) { h = regs[ops[i].in2].x; if (p0.x < 3.5) { w = w * clamp(h, 0.0, 1.0); } }",
    "            res = vec4f(blend2(a.rgb, b.rgb, p0.x, w, h), 1.0);",
    "        } else if (code == 6u) {",
    "            let t = clamp(a.x, 0.0, 1.0);",
    "            res = ops[i].colors[0];",
    "            var prev = ops[i].positions[0][0];",
    "            for (var s = 1u; s < u32(p0.x); s++) {",
    "                let next = ops[i].positions[s / 4u][s % 4u];",
    "                res = mix(res, ops[i].colors[s], clamp((t - prev) / max(next - prev, 1e-5), 0.0, 1.0));",
    "                prev = next;",
    "            }",
    "        } else if (code == 7u) {",
    "            let t = clamp((a.rgb - vec3f(p0.x)) / max(p0.y - p0.x, 1e-5), vec3f(0.0), vec3f(1.0));",
    "            res = vec4f(mix(vec3f(p0.z), vec3f(p0.w), t), a.a);",
    "        } else if (code == 11u) {",
    "            let h = clamp(a.x, 0.0, 1.0); let m = clamp(b.x, 0.0, 1.0);",
    "            let rock = vec4f(0.38, 0.36, 0.34, 1.0); let grass = vec4f(0.22, 0.42, 0.18, 1.0);",
    "            let snow = vec4f(0.90, 0.92, 0.95, 1.0);",
    "            res = mix(mix(rock, grass, clamp(m * (1.2 - h), 0.0, 1.0)), snow, smoothstep(0.65, 0.85, h));",
    "        }",
    "        regs[i] = res;",
    "    }",
    "    let hVal = regs[u.slots.x].x;",
    "    var metal = u.metalnessValue;",
    "    if (u.slots.z < 64u) { metal = regs[u.slots.z].x; }",
    "    textureStore(outHeight, vec2i(gid.xy), vec4f(hVal, metal, regs[u.derived.y].x, regs[u.derived.z].x));",
    "    textureStore(outNormalSrc, vec2i(gid.xy), regs[u.derived.x]);",
    "    var albedo = clamp(regs[u.slots.y], vec4f(0.0), vec4f(1.0));",
    "    if (u.linearAlbedo > 0.5) { albedo = vec4f(linearFromSRGB(albedo.rgb), albedo.a); }",
    "    textureStore(outAlbedo, vec2i(gid.xy), albedo);",
    "}",
  ].join("\n");

  const WGSL_SYNTH_NORMAL_ORM = [
    WGSL_SYNTH_UNIFORMS,
    "@group(0) @binding(1) var inHeight: texture_2d<f32>;",
    "@group(0) @binding(2) var outNormal: texture_storage_2d<rgba8unorm, write>;",
    "@group(0) @binding(3) var outORM: texture_storage_2d<rgba8unorm, write>;",
    "@group(0) @binding(4) var inNormalSrc: texture_2d<f32>;",
    "fn wrapP(p: vec2i) -> vec2i {",
    "    let d = vec2i(u.dims.xy);",
    "    return ((p % d) + d) % d;",
    "}",
    "fn source(p: vec2i) -> f32 { return textureLoad(inNormalSrc, wrapP(p), 0).x; }",
    "@compute @workgroup_size(8, 8, 1)",
    "fn main(@builtin(global_invocation_id) gid: vec3u) {",
    "    if (gid.x >= u.dims.x || gid.y >= u.dims.y) { return; }",
    "    let p = vec2i(gid.xy);",
    "    let c = textureLoad(inHeight, p, 0);",
    "    var n: vec3f;",
    "    if ((u.derived.w & 1u) != 0u) {",
    "        n = normalize(textureLoad(inNormalSrc, p, 0).xyz * 2.0 - 1.0);",
    "    } else {",
    "        let dx = source(p + vec2i(-1, 0)) - source(p + vec2i(1, 0));",
    "        let dy = source(p + vec2i(0, -1)) - source(p + vec2i(0, 1));",
    "        n = normalize(vec3f(dx * u.derivation.x, dy * u.derivation.x, 1.0));",
    "    }",
    "    textureStore(outNormal, p, vec4f(n * 0.5 + 0.5, 1.0));",
    "    var ao = c.a;",
    "    if ((u.derived.w & 4u) == 0u) {",
    "        let r = i32(u.derivation.w);",
    "        let around = 0.25 * (textureLoad(inHeight, wrapP(p + vec2i(r, 0)), 0).a + textureLoad(inHeight, wrapP(p + vec2i(-r, 0)), 0).a",
    "            + textureLoad(inHeight, wrapP(p + vec2i(0, r)), 0).a + textureLoad(inHeight, wrapP(p + vec2i(0, -r)), 0).a);",
    "        ao = 1.0 - max(0.0, around - c.a) * u.aoStrength * 4.0;",
    "    }",
    "    var rough = c.b;",
    "    if ((u.derived.w & 2u) == 0u) {",
    "        rough = u.derivation.y + (1.0 - c.b) * (u.derivation.z - u.derivation.y) * 0.75 + clamp(1.0 - n.z, 0.0, 1.0) * 0.25;",
    "    }",
    "    textureStore(outORM, p, clamp(vec4f(ao, rough, c.g, 1.0), vec4f(0.0), vec4f(1.0)));",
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

  const warned: Record<string, boolean> = Object.create(null);
  function warnOnce(message: string): void {
    if (warned[message]) return;
    warned[message] = true;
    console.warn("[gosx] elioSynth: " + message);
  }

  // recipeFrom takes every form a recipe reaches the browser in: an object,
  // compact bytes, or those bytes as base64 text, which is how Go sends []byte.
  function recipeFrom(input: any): { recipe: ElioSynthRecipe; bytes: number } {
    if (typeof input === "string") {
      const binary = atob(input), data = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
      input = data;
    }
    if (input instanceof Uint8Array) return { recipe: decodeBinaryRecipe(input), bytes: input.byteLength };
    return { recipe: input, bytes: JSON.stringify(input).length };
  }

  // withDefaults fills what a recipe left out, as assetpipe/synth does. Go sends
  // [0, 0] for a resolution or a roughness range that was not set.
  function withDefaults(recipe: ElioSynthRecipe, config: any): ElioSynthRecipe {
    const out: any = recipe.outputs, range = out.roughnessRange;
    const size = Number(config?.resolution) || 512;
    return Object.assign({}, recipe, {
      resolution: recipe.resolution && recipe.resolution[0] > 0 ? recipe.resolution : [size, size],
      outputs: Object.assign({}, out, {
        normalStrength: out.normalStrength > 0 ? out.normalStrength : 2,
        roughnessRange: range && (range[0] || range[1]) ? range : [0.35, 0.85],
        aoRadius: out.aoRadius > 0 ? out.aoRadius : 0.02,
        aoStrength: out.aoStrength > 0 ? out.aoStrength : 0.75,
      }),
    });
  }

  function compileRecipe(input: any, config?: any): ElioSynthCompiled {
    const source = recipeFrom(input);
    if (!source.recipe || !Array.isArray(source.recipe.nodes) || source.recipe.nodes.length === 0 || source.recipe.nodes.length > MAX_NODES) {
      throw new Error("elio-synth: recipe must contain 1.." + MAX_NODES + " nodes");
    }
    const recipe = withDefaults(source.recipe, config);
    const [w, h] = recipe.resolution;
    if (w < 16 || h < 16 || (w & (w - 1)) !== 0 || (h & (h - 1)) !== 0) {
      throw new Error("elio-synth: resolution must be power-of-two >= 16");
    }
    const slotById = new Map<string, number>();
    recipe.nodes.forEach((n, i) => slotById.set(n.id, i));
    const out = recipe.outputs;
    const heightSlot = slotById.get(out.heightNode);
    const albedoSlot = slotById.get(out.albedoNode);
    if (heightSlot === undefined || albedoSlot === undefined) {
      throw new Error("elio-synth: outputs.heightNode and outputs.albedoNode must exist");
    }
    const metalSlot = out.metalnessNode ? (slotById.get(out.metalnessNode) ?? 64) : 64;
    // A normal, roughness or AO node gives its own value. A *_from_height node
    // asks for the value to be derived from its input instead of the height.
    let derived = 0;
    const channel = (name: string | undefined, op: string, bit: number): { slot: number; node: ElioSynthNode | null } => {
      const index = name ? slotById.get(name) : undefined;
      if (index === undefined) {
        if (name) warnOnce("recipe " + recipe.name + " has no node " + name);
        return { slot: heightSlot, node: null };
      }
      const node = recipe.nodes[index]!;
      if (node.op === op) return { slot: slotById.get(node.inputs?.[0] || "") ?? heightSlot, node };
      derived |= bit;
      return { slot: index, node: null };
    };
    const normal = channel(out.normalNode, "normal_from_height", 1);
    const rough = channel(out.roughnessNode, "roughness_from_height", 2);
    const ao = channel(out.aoNode, "ao_from_height", 4);
    const range = rough.node?.params && (rough.node.params[0] || rough.node.params[1]) ? rough.node.params : out.roughnessRange!;
    const radius = ao.node?.params?.[0] || out.aoRadius!;
    return {
      recipe, recipeBytes: source.bytes, key: hashRecipeKey(recipe), opBuffer: compileOpBuffer(recipe, slotById),
      heightSlot, albedoSlot, metalSlot, normalSlot: normal.slot, roughSlot: rough.slot, aoSlot: ao.slot, derived,
      normalStrength: normal.node?.strength || out.normalStrength!, roughness: [range[0]!, range[1]!],
      aoStrength: ao.node?.strength || out.aoStrength!, aoTexels: Math.max(1, Math.round(radius * w)),
    };
  }

  const BLEND_MODES: Record<string, number> = { "": 0, mix: 0, add: 1, mul: 2, overlay: 3, height_lerp: 4 };

  function compileOpBuffer(recipe: ElioSynthRecipe, slotById: Map<string, number>): ArrayBuffer {
    const buf = new ArrayBuffer(MAX_NODES * OP_WORDS * 4);
    const u32 = new Uint32Array(buf);
    const f32 = new Float32Array(buf);
    const baseSeed = (recipe.seed ?? 1) >>> 0;
    recipe.nodes.forEach((n, idx) => {
      const b = idx * OP_WORDS;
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
      f32[b + 10] = n.weight || 0.5;
      u32[b + 11] = (baseSeed ^ (n.seedOffset || 0)) >>> 0;
      if (n.op === "voronoi") {
        f32[b + 12] = n.metric === "f2_f1" || n.metric === "edge" ? 2 : n.metric === "f2" ? 1 : 0;
      } else if (n.op === "blend") {
        const mode = BLEND_MODES[n.mode || ""];
        if (mode === undefined) warnOnce("unknown blend mode " + n.mode + " acts as mix");
        f32[b + 12] = mode || 0;
        f32[b + 13] = ins.length > 2 ? 1 : 0;
      } else if (n.op === "levels") {
        const p = n.params && n.params.some((v) => v !== 0) ? n.params : [0, 1, 0, 1];
        for (let c = 0; c < 4; c++) f32[b + 12 + c] = p[c] || 0;
      } else if (n.op === "color_ramp") {
        let stops = (n.stops || []).slice().sort((x, y) => (x.pos || 0) - (y.pos || 0));
        if (stops.length > MAX_STOPS) {
          warnOnce("a colour ramp keeps " + MAX_STOPS + " of its " + stops.length + " stops");
          stops = stops.slice(0, MAX_STOPS - 1).concat(stops.slice(-1));
        }
        if (stops.length === 0) stops = [{ pos: 0, color: [0, 0, 0, 1] }, { pos: 1, color: [1, 1, 1, 1] }];
        f32[b + 12] = stops.length;
        stops.forEach((stop, s) => {
          f32[b + 16 + s] = stop.pos || 0;
          for (let c = 0; c < 4; c++) f32[b + 24 + s * 4 + c] = stop.color?.[c] ?? 1;
        });
      }
    });
    return buf;
  }

  // synthUniforms packs the block that both passes of both backends read.
  function synthUniforms(compiled: ElioSynthCompiled, linearAlbedo: boolean): ArrayBuffer {
    const r = compiled.recipe, data = new ArrayBuffer(80);
    const u32 = new Uint32Array(data), f32 = new Float32Array(data);
    u32.set([r.resolution[0], r.resolution[1], r.nodes.length, r.tileable !== false ? 1 : 0,
      compiled.heightSlot, compiled.albedoSlot, compiled.metalSlot, (r.seed ?? 1) >>> 0,
      compiled.normalSlot, compiled.roughSlot, compiled.aoSlot, compiled.derived]);
    f32.set([compiled.normalStrength, compiled.roughness[0]!, compiled.roughness[1]!, compiled.aoTexels,
      r.outputs.metalnessValue ?? 0, compiled.aoStrength, linearAlbedo ? 1 : 0, 0], 12);
    return data;
  }

  // synthOptions reads environment.elioSynth. A setting that was not sent keeps
  // the default: 8-bit textures with mips, a normal map and an ORM map.
  function synthOptions(config: any, generateMipmaps: boolean): { format: string; mips: boolean; normalMap: boolean; ormMap: boolean } {
    let format = String(config?.format || "rgba8unorm").toLowerCase();
    if (format !== "rgba8unorm" && format !== "rgba16float") {
      warnOnce("unknown format " + format + "; rgba8unorm is used");
      format = "rgba8unorm";
    }
    return { format, mips: generateMipmaps && config?.generateMips !== false, normalMap: config?.normalMap !== false, ormMap: config?.ormMap !== false };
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

    const pipelines = new Map<string, any>();
    function pipeline(name: string, code: string, format: string): any {
      let found = pipelines.get(name + format);
      if (!found) {
        found = device.createComputePipeline({
          label: prefix + name,
          layout: "auto",
          compute: {
            module: device.createShaderModule({ label: prefix + name + "-mod", code: code.split("rgba8unorm,").join(format + ",") }),
            entryPoint: "main",
          },
        });
        pipelines.set(name + format, found);
      }
      return found;
    }
    pipeline("height-albedo", WGSL_SYNTH_HEIGHT_ALBEDO, "rgba8unorm");
    pipeline("normal-orm", WGSL_SYNTH_NORMAL_ORM, "rgba8unorm");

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
      destroyTex((entry as any).normalSrc);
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

    function encodeMipChain(encoder: any, tex: any, width: number, height: number, mipCount: number, isNormal: boolean, tag: string, format: string): void {
      if (mipCount <= 1) return;
      const pDownsampleMip = pipeline("downsample-mip", WGSL_DOWNSAMPLE_MIP, format);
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
      const compiled = compileRecipe(recipeOrBinary, opts.config);
      const options = synthOptions(opts.config, Boolean(opts.generateMipmaps ?? defaultOpts.generateMipmaps));
      const key = options.format === "rgba8unorm" && options.mips ? compiled.key : compiled.key + "-" + options.format + "-" + Number(options.mips);
      const existing = cache.get(key);
      if (existing) {
        existing.lastUsedTick = ++useTick;
        cacheHits++;
        return Object.assign({}, existing, { cached: true });
      }

      const r = compiled.recipe;
      const [width, height] = r.resolution;
      const format = options.format;
      const mipLevelCount = options.mips ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
      const uniformBuf = device.createBuffer({ label: prefix + key + "-uniforms", size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const opStorageBuf = device.createBuffer({ label: prefix + key + "-ops", size: compiled.opBuffer.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      owned.add(uniformBuf);
      owned.add(opStorageBuf);
      device.queue.writeBuffer(opStorageBuf, 0, compiled.opBuffer);
      // A float texture is sampled as stored, so its base colour is made linear here.
      device.queue.writeBuffer(uniformBuf, 0, synthUniforms(compiled, format !== "rgba8unorm"));

      const STORAGE_TEX = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
      const heightTex = device.createTexture({ label: prefix + compiled.key + "-height", size: [width, height, 1], format: "rgba16float", usage: STORAGE_TEX });
      const albedo = device.createTexture({ label: prefix + compiled.key + "-albedo", size: [width, height, 1], mipLevelCount, format, usage: STORAGE_TEX | GPUTextureUsage.RENDER_ATTACHMENT });
      const normal = device.createTexture({ label: prefix + compiled.key + "-normal", size: [width, height, 1], mipLevelCount, format, usage: STORAGE_TEX });
      const orm = device.createTexture({ label: prefix + compiled.key + "-orm", size: [width, height, 1], mipLevelCount, format, usage: STORAGE_TEX });
      const normalSrc = device.createTexture({ label: prefix + compiled.key + "-normal-source", size: [width, height, 1], format: "rgba16float", usage: STORAGE_TEX });
      owned.add(normalSrc);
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

      const normalSrcView = normalSrc.createView({ dimension: "2d" });
      const pHeightAlbedo = pipeline("height-albedo", WGSL_SYNTH_HEIGHT_ALBEDO, format);
      const pNormalORM = pipeline("normal-orm", WGSL_SYNTH_NORMAL_ORM, format);
      const bg0 = device.createBindGroup({
        label: prefix + "bg-ha-" + compiled.key,
        layout: pHeightAlbedo.getBindGroupLayout ? pHeightAlbedo.getBindGroupLayout(0) : undefined,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: { buffer: opStorageBuf } },
          { binding: 2, resource: views.height },
          { binding: 3, resource: storageViews.albedo },
          { binding: 4, resource: normalSrcView },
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
          { binding: 4, resource: normalSrcView },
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
        encodeMipChain(encoder, albedo, width, height, mipLevelCount, false, compiled.key + "-albedo", format);
        encodeMipChain(encoder, normal, width, height, mipLevelCount, true, compiled.key + "-normal", format);
        encodeMipChain(encoder, orm, width, height, mipLevelCount, false, compiled.key + "-orm", format);
      }

      if (ownEncoder) {
        device.queue.submit([encoder.finish()]);
      }

      const estimatedRawBytes = width * height * 12; // albedo(4) + normal(4) + orm(4)
      synthesizedCount++;
      totalRecipeBytes += compiled.recipeBytes;
      totalEstimatedRawBytes += estimatedRawBytes;

      const result: ElioSynthTextureSet = {
        key,
        name: r.name,
        width,
        height,
        mipLevelCount,
        albedo,
        normal,
        orm,
        heightTex,
        normalSrc,
        views,
        recipeBytes: compiled.recipeBytes,
        estimatedRawBytes,
        lastUsedTick: ++useTick,
        cached: false,
      };
      cache.set(key, result);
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

    // release frees every texture and buffer and keeps the pipelines. Call it
    // only when the work that uses them has been submitted.
    function release(): void {
      cache.clear();
      for (const res of Array.from(owned)) destroyTex(res);
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      release();
    }

    return { synthesize, getCached, evict, prune, stats, release, dispose };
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
    // The environment's recipes are built for the textures that name them.
    fillTextures(ctx.device, ctx.textureCache, ctx.config);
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
      let texSet: ElioSynthTextureSet;
      try { texSet = synth.synthesize(entry.payload, {
        encoder: ctx.encoder,
        host: ctx.host,
        inlineTiming: ctx.inlineTiming,
        generateMipmaps: ctx.generateMipmaps !== false,
        timestampWrites: ctx.timestampWrites,
        config: ctx.config,
      }); } catch (error) {
        // One bad recipe must not stop the frame.
        warnOnce(String((error as Error)?.message || error));
        continue;
      }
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

  const GLSL_SYNTH_VERTEX = [
    "#version 300 es",
    "void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0); }",
  ].join("\n");

  const GLSL_SYNTH_COMMON = [
    "#version 300 es",
    "precision highp float; precision highp int; precision highp usampler2D; precision highp sampler2D;",
    "uniform uvec4 uDims; uniform uvec4 uSlots; uniform uvec4 uDerived; uniform vec4 uDerivation; uniform vec3 uMisc;",
  ].join("\n");

  // The same graph evaluation as WGSL_SYNTH_HEIGHT_ALBEDO, for WebGL2.
  const GLSL_SYNTH_GRAPH = [
    GLSL_SYNTH_COMMON,
    "uniform usampler2D uOps;",
    "layout(location = 0) out vec4 outHeight; layout(location = 1) out vec4 outAlbedo; layout(location = 2) out vec4 outNormalSrc;",
    "uint word(int op, int k) { return texelFetch(uOps, ivec2(k >> 2, op), 0)[k & 3]; }",
    "float real(int op, int k) { return uintBitsToFloat(word(op, k)); }",
    "vec4 real4(int op, int k) { return uintBitsToFloat(texelFetch(uOps, ivec2(k >> 2, op), 0)); }",
    "float hash2(ivec2 p, uint seed) {",
    "  uint h = uint(p.x) * 374761393u + uint(p.y) * 668265263u + seed * 1442695041u;",
    "  uint m = (h ^ (h >> 13u)) * 1274126177u;",
    "  return float((m ^ (m >> 16u)) & 0x00ffffffu) / 16777216.0;",
    "}",
    "int wrapI(int v, int period) { if (uDims.w == 0u || period <= 0) return v; int r = v - period * (v / period); return r < 0 ? r + period : r; }",
    "float perlin2(vec2 uv, float scale, uint seed) {",
    "  vec2 p = uv * scale; ivec2 i = ivec2(floor(p)); vec2 f = fract(p);",
    "  vec2 t = f * f * f * (f * (f * 6.0 - 15.0) + 10.0); int per = max(int(round(scale)), 1);",
    "  float a = hash2(ivec2(wrapI(i.x, per), wrapI(i.y, per)), seed);",
    "  float b = hash2(ivec2(wrapI(i.x + 1, per), wrapI(i.y, per)), seed);",
    "  float c = hash2(ivec2(wrapI(i.x, per), wrapI(i.y + 1, per)), seed);",
    "  float d = hash2(ivec2(wrapI(i.x + 1, per), wrapI(i.y + 1, per)), seed);",
    "  return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);",
    "}",
    "float fbm2(vec2 uv, float scale, uint octaves, float lac, float gain, uint seed) {",
    "  float amp = 0.5; float freq = scale; float sum = 0.0; float norm = 0.0;",
    "  for (uint o = 0u; o < min(octaves, 12u); o++) { sum += amp * perlin2(uv, freq, seed + o * 97u); norm += amp; amp *= gain; freq *= lac; }",
    "  return clamp(sum / max(norm, 1e-5), 0.0, 1.0);",
    "}",
    "float voronoi2(vec2 uv, float scale, float jitter, float mode, uint seed) {",
    "  vec2 p = uv * scale; ivec2 i = ivec2(floor(p)); int per = max(int(round(scale)), 1);",
    "  float f1 = 1e6; float f2 = 1e6;",
    "  for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {",
    "    ivec2 cell = i + ivec2(dx, dy); ivec2 wc = ivec2(wrapI(cell.x, per), wrapI(cell.y, per));",
    "    vec2 o = vec2(0.5) + (vec2(hash2(wc, seed), hash2(wc, seed + 17u)) - 0.5) * jitter;",
    "    float d = length(vec2(cell) + o - p);",
    "    if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }",
    "  }",
    "  return clamp(mode > 1.5 ? f2 - f1 : mode > 0.5 ? f2 : f1, 0.0, 1.0);",
    "}",
    "vec3 blend2(vec3 a, vec3 b, float mode, float w, float h) {",
    "  if (mode > 3.5) return mix(a, b, smoothstep(0.9 - w, 1.1 - w, h));",
    "  if (mode > 2.5) return mix(a, mix(2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b), step(0.5, a)), w);",
    "  if (mode > 1.5) return a * mix(vec3(1.0), b, w);",
    "  if (mode > 0.5) return a + b * w;",
    "  return mix(a, b, w);",
    "}",
    "void main() {",
    "  vec2 uv = gl_FragCoord.xy / vec2(uDims.xy);",
    "  vec4 regs[64];",
    "  int count = int(min(uDims.z, 64u));",
    "  for (int i = 0; i < count; i++) {",
    "    uint code = word(i, 0); vec4 a = regs[int(word(i, 1))]; vec4 b = regs[int(word(i, 2))]; vec4 p0 = real4(i, 12);",
    "    float scale = real(i, 4); uint seed = word(i, 11); vec4 res = a;",
    "    if (code == 1u) res = vec4(vec3(perlin2(uv, scale, seed)), 1.0);",
    "    else if (code == 2u) res = vec4(vec3(fbm2(uv, scale, word(i, 5), real(i, 6), real(i, 7), seed)), 1.0);",
    "    else if (code == 3u) res = vec4(vec3(voronoi2(uv, scale, real(i, 8), p0.x, seed)), 1.0);",
    "    else if (code == 4u) res = vec4(vec3(mix(a.x, perlin2(uv + (b.xy - 0.5) * real(i, 9), 4.0, seed), 0.35)), 1.0);",
    "    else if (code == 5u) {",
    "      float w = clamp(real(i, 10), 0.0, 1.0); float h = b.x;",
    "      if (p0.y > 0.5) { h = regs[int(word(i, 3))].x; if (p0.x < 3.5) w *= clamp(h, 0.0, 1.0); }",
    "      res = vec4(blend2(a.rgb, b.rgb, p0.x, w, h), 1.0);",
    "    } else if (code == 6u) {",
    "      float t = clamp(a.x, 0.0, 1.0); res = real4(i, 24); float prev = real(i, 16);",
    "      for (int s = 1; s < int(p0.x); s++) {",
    "        float next = real(i, 16 + s);",
    "        res = mix(res, real4(i, 24 + s * 4), clamp((t - prev) / max(next - prev, 1e-5), 0.0, 1.0));",
    "        prev = next;",
    "      }",
    "    } else if (code == 7u) {",
    "      vec3 t = clamp((a.rgb - vec3(p0.x)) / max(p0.y - p0.x, 1e-5), 0.0, 1.0);",
    "      res = vec4(mix(vec3(p0.z), vec3(p0.w), t), a.a);",
    "    } else if (code == 11u) {",
    "      float h = clamp(a.x, 0.0, 1.0); float m = clamp(b.x, 0.0, 1.0);",
    "      vec4 rock = vec4(0.38, 0.36, 0.34, 1.0); vec4 grass = vec4(0.22, 0.42, 0.18, 1.0); vec4 snow = vec4(0.90, 0.92, 0.95, 1.0);",
    "      res = mix(mix(rock, grass, clamp(m * (1.2 - h), 0.0, 1.0)), snow, smoothstep(0.65, 0.85, h));",
    "    }",
    "    regs[i] = res;",
    "  }",
    "  float metal = uSlots.z < 64u ? regs[int(uSlots.z)].x : uMisc.x;",
    "  outHeight = vec4(regs[int(uSlots.x)].x, metal, regs[int(uDerived.y)].x, regs[int(uDerived.z)].x);",
    "  outAlbedo = clamp(regs[int(uSlots.y)], 0.0, 1.0);",
    "  outNormalSrc = regs[int(uDerived.x)];",
    "}",
  ].join("\n");

  // One map per draw: 0 normal, 1 ORM, 2 base colour in linear light.
  const GLSL_SYNTH_MAP = [
    GLSL_SYNTH_COMMON,
    "uniform sampler2D uHeight; uniform sampler2D uAlbedo; uniform sampler2D uNormalSrc; uniform int uMap;",
    "out vec4 outColor;",
    "ivec2 wrapP(ivec2 p) { ivec2 d = ivec2(uDims.xy); return (p + d * 2) % d; }",
    "float source(ivec2 p) { return texelFetch(uNormalSrc, wrapP(p), 0).x; }",
    "float height(ivec2 p) { return texelFetch(uHeight, wrapP(p), 0).a; }",
    "void main() {",
    "  ivec2 p = ivec2(gl_FragCoord.xy);",
    "  if (uMap == 2) {",
    "    vec4 c = texelFetch(uAlbedo, p, 0);",
    "    outColor = vec4(mix(pow((c.rgb + 0.055) / 1.055, vec3(2.4)), c.rgb / 12.92, step(c.rgb, vec3(0.04045))), c.a);",
    "    return;",
    "  }",
    "  vec4 c = texelFetch(uHeight, p, 0); vec3 n;",
    "  if ((uDerived.w & 1u) != 0u) n = normalize(texelFetch(uNormalSrc, p, 0).xyz * 2.0 - 1.0);",
    "  else n = normalize(vec3((source(p + ivec2(-1, 0)) - source(p + ivec2(1, 0))) * uDerivation.x, (source(p + ivec2(0, -1)) - source(p + ivec2(0, 1))) * uDerivation.x, 1.0));",
    "  if (uMap == 0) { outColor = vec4(n * 0.5 + 0.5, 1.0); return; }",
    "  float ao = c.a;",
    "  if ((uDerived.w & 4u) == 0u) {",
    "    int r = int(uDerivation.w);",
    "    float around = 0.25 * (height(p + ivec2(r, 0)) + height(p + ivec2(-r, 0)) + height(p + ivec2(0, r)) + height(p + ivec2(0, -r)));",
    "    ao = 1.0 - max(0.0, around - c.a) * uMisc.y * 4.0;",
    "  }",
    "  float rough = c.b;",
    "  if ((uDerived.w & 2u) == 0u) rough = uDerivation.y + (1.0 - c.b) * (uDerivation.z - uDerivation.y) * 0.75 + clamp(1.0 - n.z, 0.0, 1.0) * 0.25;",
    "  outColor = clamp(vec4(ao, rough, c.g, 1.0), 0.0, 1.0);",
    "}",
  ].join("\n");

  function webGLFiller(gl: any): any {
    const floats = Boolean(gl.getExtension("EXT_color_buffer_float"));
    const compile = (fragment: string): any => {
      const program = gl.createProgram();
      for (const [kind, source] of [[gl.VERTEX_SHADER, GLSL_SYNTH_VERTEX], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(kind);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("the WebGL2 program failed to link: " + gl.getProgramInfoLog(program));
      return program;
    };
    let graph: any = null, map: any = null;
    const texture = (internal: number, format: number, type: number, width: number, height: number, data: any): any => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, data);
      return t;
    };
    const uniforms = (program: any, compiled: ElioSynthCompiled): void => {
      const data = synthUniforms(compiled, false), u32 = new Uint32Array(data), f32 = new Float32Array(data);
      gl.useProgram(program);
      gl.uniform4uiv(gl.getUniformLocation(program, "uDims"), u32.subarray(0, 4));
      gl.uniform4uiv(gl.getUniformLocation(program, "uSlots"), u32.subarray(4, 8));
      gl.uniform4uiv(gl.getUniformLocation(program, "uDerived"), u32.subarray(8, 12));
      gl.uniform4fv(gl.getUniformLocation(program, "uDerivation"), f32.subarray(12, 16));
      gl.uniform3fv(gl.getUniformLocation(program, "uMisc"), f32.subarray(16, 19));
    };

    // draw renders one map of a compiled recipe into the record's texture.
    function draw(record: any, compiled: ElioSynthCompiled, format: string, mips: boolean): void {
      const [width, height] = compiled.recipe.resolution;
      graph = graph || compile(GLSL_SYNTH_GRAPH);
      map = map || compile(GLSL_SYNTH_MAP);
      const temps: any[] = [];
      const framebuffer = gl.createFramebuffer(), vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(0, 0, width, height);
      gl.activeTexture(gl.TEXTURE0);
      temps.push(texture(gl.RGBA32UI, gl.RGBA_INTEGER, gl.UNSIGNED_INT, OP_WORDS / 4, MAX_NODES, new Uint32Array(compiled.opBuffer)));
      const wide = floats ? gl.RGBA16F : gl.RGBA8, wideType = floats ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
      const targets = [
        texture(wide, gl.RGBA, wideType, width, height, null),
        texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, width, height, null),
        texture(wide, gl.RGBA, wideType, width, height, null),
      ];
      temps.push(...targets);
      targets.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      uniforms(graph, compiled);
      gl.bindTexture(gl.TEXTURE_2D, temps[0]);
      gl.uniform1i(gl.getUniformLocation(graph, "uOps"), 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const role = synthRole(record);
      const float = floats && format === "rgba16float";
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, null, 0);
      gl.bindTexture(gl.TEXTURE_2D, record.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, float ? gl.RGBA16F : role === 2 ? gl.SRGB8_ALPHA8 : gl.RGBA8, width, height, 0, gl.RGBA, float ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, record.texture, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
      uniforms(map, compiled);
      ["uHeight", "uAlbedo", "uNormalSrc"].forEach((name, i) => {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, targets[i]);
        gl.uniform1i(gl.getUniformLocation(map, name), i);
      });
      gl.uniform1i(gl.getUniformLocation(map, "uMap"), role);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      for (let i = 0; i < 3; i++) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, null); }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, record.texture);
      if (mips) gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      Object.assign(record, { width, height, levels: mips ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1, colorSpace: role === 2 ? "srgb" : "linear" });
      temps.forEach((t) => gl.deleteTexture(t));
      gl.deleteFramebuffer(framebuffer);
      gl.deleteVertexArray(vao);
    }

    return {
      // The renderer keeps its own record of GL state, so put back what a draw changes.
      fill(record: any, recipe: any, config: any): void {
        const options = synthOptions(config, true);
        const compiled = compileRecipe(recipe, config);
        const saved = [gl.DRAW_FRAMEBUFFER_BINDING, gl.READ_FRAMEBUFFER_BINDING, gl.VIEWPORT, gl.CURRENT_PROGRAM, gl.VERTEX_ARRAY_BINDING, gl.ACTIVE_TEXTURE].map((name) => gl.getParameter(name));
        const units = [0, 1, 2].map((i) => {
          gl.activeTexture(gl.TEXTURE0 + i);
          const unit = [gl.getParameter(gl.TEXTURE_BINDING_2D), gl.getParameter(gl.SAMPLER_BINDING)];
          gl.bindSampler(i, null);
          return unit;
        });
        const flags = [gl.BLEND, gl.DEPTH_TEST, gl.SCISSOR_TEST, gl.CULL_FACE, gl.STENCIL_TEST].filter((flag) => gl.isEnabled(flag));
        const mask = gl.getParameter(gl.COLOR_WRITEMASK);
        flags.forEach((flag) => gl.disable(flag));
        gl.colorMask(true, true, true, true);
        try {
          draw(record, compiled, options.format, options.mips);
        } finally {
          const [drawTo, readFrom, viewport, program, vao, active] = saved;
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawTo);
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFrom);
          gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
          gl.useProgram(program);
          gl.bindVertexArray(vao);
          units.forEach(([bound, sampler], i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, bound); gl.bindSampler(i, sampler); });
          gl.activeTexture(active);
          flags.forEach((flag) => gl.enable(flag));
          gl.colorMask(mask[0], mask[1], mask[2], mask[3]);
        }
      },
      dispose(): void {
        gl.deleteProgram(graph);
        gl.deleteProgram(map);
      },
    };
  }

  // A material names a recipe with "elio-synth://<recipe name>" in a texture
  // slot. The renderer's loader leaves such a record pending, and this fills it
  // with the map its role asks for.
  const SYNTH_SCHEME = "elio-synth://";
  const filled = new WeakMap<object, string>();
  const fillers = new WeakMap<object, any>();

  function synthRole(record: any): number { // 0 normal, 1 ORM, 2 albedo
    const role = record.descriptor?.role;
    return role === "normal" ? 0 : role === "base-color" ? 2 : 1;
  }

  function configRecipes(config: any): Record<string, any> {
    const byName: Record<string, any> = Object.create(null);
    for (const item of Array.isArray(config?.recipes) ? config.recipes : []) {
      if (!item) continue;
      try {
        const recipe: any = recipeFrom(item.recipe || item).recipe;
        byName[String(recipe.name)] = item.recipe || item;
      } catch (error) {
        warnOnce("a recipe cannot be read: " + String((error as Error)?.message || error));
      }
    }
    return byName;
  }

  function fillTextures(target: any, cache: Map<string, any> | undefined, config: any): void {
    if (!target || !cache || !config?.enabled) return;
    let signature = "";
    let recipes: Record<string, any> | null = null;
    let filler = fillers.get(target);
    for (const record of cache.values()) {
      if (!record || record.disposed || typeof record.src !== "string" || record.src.indexOf(SYNTH_SCHEME) !== 0) continue;
      signature = signature || JSON.stringify(config);
      if (record.syntheticElio || filled.get(record) === signature) continue;
      filled.set(record, signature);
      const name = record.src.slice(SYNTH_SCHEME.length);
      recipes = recipes || configRecipes(config);
      try {
        if (!recipes[name]) throw new Error("no recipe is named " + name);
        if (!filler) fillers.set(target, filler = typeof target.createTexture === "function" && target.queue ? webGPUFiller(target) : webGLFiller(target));
        filler.fill(record, recipes[name], config);
        Object.assign(record, { loaded: true, pending: false, failed: false });
        (cache as any)._completeSize = -1;
        record.generation?.onResourceReady?.();
      } catch (error) {
        warnOnce(String((error as Error)?.message || error));
        Object.assign(record, { loaded: false, pending: false, failed: true });
      }
    }
    if (recipes) filler?.release?.(); // only after a pass that built something
    if (config.recipes === undefined || !config.recipes.length) warnOnce("enabled with no recipes, so there is nothing to build");
  }

  function webGPUFiller(device: any): any {
    // The synthesizer's own textures serve one pass: the maps of one recipe are
    // copied out of one build.
    const synth = createSynthesizer(device);
    const replaced: any[] = [];
    return {
      fill(record: any, recipe: any, config: any): void {
        const options = synthOptions(config, true);
        const encoder = device.createCommandEncoder({ label: "gosx-elio-synth-fill" });
        const set = synth.synthesize(recipe, { encoder, config, generateMipmaps: options.mips });
        const role = synthRole(record);
        const source = role === 0 ? set.normal : role === 2 ? set.albedo : set.orm;
        // Base colour is sampled as sRGB, which a storage texture cannot be.
        const format = role === 2 && options.format === "rgba8unorm" ? "rgba8unorm-srgb" : options.format;
        const texture = device.createTexture({
          label: "gosx-elio-synth-material", size: [set.width, set.height, 1], mipLevelCount: set.mipLevelCount, format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        for (let level = 0; level < set.mipLevelCount; level++) {
          encoder.copyTextureToTexture({ texture: source, mipLevel: level }, { texture, mipLevel: level },
            [Math.max(1, set.width >> level), Math.max(1, set.height >> level), 1]);
        }
        device.queue.submit([encoder.finish()]);
        // Bind groups of this frame can still hold the old texture.
        if (record.texture) replaced.push(record.texture);
        Object.assign(record, { texture, view: texture.createView(), levels: set.mipLevelCount, colorSpace: role === 2 ? "srgb" : "linear" });
      },
      release(): void {
        synth.release();
        // The frame that may use a replaced texture is submitted before this
        // task ends.
        const old = replaced.splice(0);
        if (old.length) void Promise.resolve().then(() => old.forEach((texture) => texture.destroy()));
      },
      dispose(): void { for (const texture of replaced.splice(0)) texture.destroy(); synth.dispose(); },
    };
  }

  function disposeDevice(ownerOrDevice: any): void {
    // The renderer passes its state for a WebGPU device, or its GL context.
    const target = ownerOrDevice?.device || ownerOrDevice;
    if (target && typeof target === "object") {
      fillers.get(target)?.dispose?.();
      fillers.delete(target);
    }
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
    fillTextures,
    resolveMaterialTexture,
    resolveMaterialTextures,
    disposeDevice,
  };
})();
