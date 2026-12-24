// Draws a GSD3 asset with the texture maps of its material.
//
// All of an asset has one material, so its maps can be bound as they are, at
// any size and format. The renderer loads and samples them as it does for an
// ordinary mesh. A map shows from the frame after it has loaded.

// A row of the renderer's list of maps. index is the word that says whether the
// map has loaded.
interface MapSlot { prop: string; descriptor: string; role: string; colorSpace: string; index: number }

// What the renderer hands over: its first maps are color, normal, roughness,
// metalness, glow and occlusion.
export interface MapSource {
  slots: MapSlot[];
  // fill loads the maps of a material and lists their views and samplers.
  fill(material: any, loaded: Uint32Array, slots: Array<MapSlot | null>, count: number, views: any[], samplers: any[]): void;
}

export interface MaterialMaps { views: any[]; samplers: any[]; values: Uint32Array }

interface MapDevice {
  queue: { writeBuffer(buffer: any, offset: number, data: Uint32Array): void };
  createBuffer(descriptor: { label: string; size: number; usage: number }): any;
  createBindGroupLayout(descriptor: object): any;
  createPipelineLayout(descriptor: object): any;
  createShaderModule(descriptor: { label: string; code: string }): any;
  createComputePipeline(descriptor: object): any;
  createBindGroup(descriptor: object): any;
}

const MAP_COUNT = 6, MAP_BYTES = 32;
const MAP_NAMES = ["color", "normal", "roughness", "metalness", "glow", "occlusion"];
// Flags beside the bit for each map: one texture holds occlusion, roughness and
// metalness; the glow has a color of its own.
const MAPS_PACKED = 64, MAPS_GLOW_COLOR = 128;
const MAP_UNIFORM_USAGE = 0x40 | 0x08; // GPUBufferUsage: uniform and copies to it

// materialMaps returns the maps of the material at index in the palette, or null
// if there is none to show yet.
export function materialMaps(source: MapSource | undefined, materials: any[] | undefined, index: number): MaterialMaps | null {
  const material = materials?.[index];
  if (!source || !material) return null;
  const slots: Array<MapSlot | null> = source.slots.slice(0, MAP_COUNT);
  const packed = Boolean(material.ormMap || material.textureDescriptors?.orm?.uri);
  if (packed) {
    slots[2] = { ...source.slots[2]!, prop: "ormMap", descriptor: "orm", role: "data", colorSpace: "linear" };
    slots[3] = slots[5] = null;
  }
  const named = (slot: MapSlot | null) => slot && (material[slot.prop] || material.textureDescriptors?.[slot.descriptor]?.uri);
  if (!slots.some(named)) return null;
  const loaded = new Uint32Array(128), views: any[] = [], samplers: any[] = [];
  source.fill(material, loaded, slots, MAP_COUNT, views, samplers);
  let flags = 0;
  slots.forEach((slot, i) => { if (slot && loaded[slot.index]) flags |= 1 << i; });
  if (!flags) return null;
  if (packed) flags |= MAPS_PACKED;
  if (Array.isArray(material.emissive) || material.emissiveColor) flags |= MAPS_GLOW_COLOR;
  const number = (value: unknown, otherwise: number) => typeof value === "number" && Number.isFinite(value) ? value : otherwise;
  const values = new Uint32Array(MAP_BYTES / 4), floats = new Float32Array(values.buffer);
  values[0] = flags;
  values[1] = index;
  floats[2] = number(material.normalScale, 1);
  floats[3] = Math.min(1, Math.max(0, number(material.occlusionStrength, 1)));
  floats[4] = number(material.normalUVScale?.[0], 1);
  floats[5] = number(material.normalUVScale?.[1], 1);
  floats[6] = number(material.emissive, 0);
  return { views, samplers, values };
}

const sampleMap = (name: string, uv = "uv", dx = "duvdx", dy = "duvdy") => `textureSampleGrad(${name}Map, ${name}Sampler, ${uv}, ${dx}, ${dy})`;

// mapSnippets are the parts of the shading shader that differ with maps.
export function mapSnippets(): { texBindings: string[]; texHelpers: string[]; normalLine: string; tbnLines: string[]; materialLines: string[] } {
  return {
    texBindings: [
      "struct VBMaps { flags: u32, material: u32, normalScale: f32, occlusion: f32, normalUV: vec2f, glow: f32, pad: f32 };",
      "@group(1) @binding(0) var<uniform> maps: VBMaps;",
      ...MAP_NAMES.flatMap((name, i) => [
        `@group(1) @binding(${1 + i}) var ${name}Map: texture_2d<f32>;`,
        `@group(1) @binding(${1 + MAP_COUNT + i}) var ${name}Sampler: sampler;`,
      ]),
    ],
    texHelpers: [
      // e1, e2, d1 and d2 are the triangle's edges in the world and in the map.
      "fn vbMapNormal(texel: vec3f, N: vec3f, vertexT: vec3f, side: f32, e1: vec3f, e2: vec3f, d1: vec2f, d2: vec2f) -> vec3f {",
      "    var T = vertexT; var across = side;",
      "    if (side == 0.0) {", // the mesh has no tangents
      "        let turn = select(-1.0, 1.0, d1.x * d2.y >= d1.y * d2.x);",
      "        T = (e1 * d2.y - e2 * d1.y) * turn;",
      "        across = dot(cross(N, T), (e2 * d1.x - e1 * d2.x) * turn);",
      "    }",
      "    T = T - N * dot(N, T);",
      "    if (dot(T, T) < 1e-24) { return N; }",
      "    T = normalize(T);",
      "    let B = cross(N, T) * select(-1.0, 1.0, across >= 0.0);",
      "    return normalize(T * texel.x + B * texel.y + N * texel.z);",
      "}",
    ],
    normalLine: "    let geomN = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);",
    tbnLines: [],
    materialLines: [
      "    let shown = select(0u, maps.flags, matId == maps.material);",
      "    var baseColor = mat0.rgb;",
      `    if ((shown & 1u) != 0u) { baseColor *= ${sampleMap("color")}.rgb; }`,
      "    var N = geomN;",
      "    if ((shown & 2u) != 0u) {",
      `        let texel = ${sampleMap("normal", "uv * maps.normalUV", "duvdx * maps.normalUV", "duvdy * maps.normalUV")}.rgb * 2.0 - 1.0;`,
      "        N = vbMapNormal(vec3f(texel.xy * maps.normalScale, texel.z), geomN, tRaw, t0.w, wp1 - wp0, wp2 - wp0, uv1 - uv0, uv2 - uv0);",
      "    }",
      "    var orm = vec3f(1.0);",
      `    if ((shown & 4u) != 0u) { orm = ${sampleMap("roughness")}.rgb; }`,
      `    let packedORM = (shown & ${MAPS_PACKED}u) != 0u;`,
      "    if (!packedORM) {",
      "        orm.r = 1.0; orm.b = 1.0;",
      `        if ((shown & 8u) != 0u) { orm.b = ${sampleMap("metalness")}.b; }`,
      `        if ((shown & 32u) != 0u) { orm.r = ${sampleMap("occlusion")}.r; }`,
      "    }",
      "    vbOcclusion = mix(1.0, clamp(orm.r, 0.0, 1.0), maps.occlusion);",
      "    let metallic = clamp(mat2.x * orm.b, 0.0, 1.0); let ior = max(mat2.y, 1.0);",
      "    let rough = clamp(mat1.w * orm.g, 0.04, 1.0);",
      "    let roughness = clamp(sqrt(rough * rough + normalVariance * 0.5), 0.04, 1.0);",
      "    var emissive = mat1.rgb;",
      `    if (shown != 0u && (shown & ${MAPS_GLOW_COLOR}u) == 0u) { emissive = vec3f(maps.glow); if ((shown & 16u) == 0u) { emissive *= baseColor; } }`,
      `    if ((shown & 16u) != 0u) { emissive *= ${sampleMap("glow")}.rgb; }`,
    ],
  };
}

// MapShading is the shading pipeline of an asset with maps. frameLayout is the
// layout that every shading pipeline shares, and code the shader made with
// mapSnippets.
export class MapShading {
  readonly frameLayout: any;
  readonly pipeline: any;
  #device: MapDevice;
  #layout: any;
  #uniform: any;
  #sent: Uint32Array | null = null;
  #bound: { views: any[]; samplers: any[]; group: any } | null = null;

  constructor(device: MapDevice, label: string, frameLayout: any, code: string) {
    const visibility = 4; // GPUShaderStage.COMPUTE
    this.#device = device;
    this.frameLayout = frameLayout;
    this.#layout = device.createBindGroupLayout({ label: label + "maps-bgl", entries: [
      { binding: 0, visibility, buffer: { type: "uniform" } },
      ...MAP_NAMES.flatMap((_, i) => [
        { binding: 1 + i, visibility, texture: { sampleType: "float" } },
        { binding: 1 + MAP_COUNT + i, visibility, sampler: { type: "filtering" } },
      ]),
    ] });
    this.#uniform = device.createBuffer({ label: label + "maps", size: MAP_BYTES, usage: MAP_UNIFORM_USAGE });
    this.pipeline = device.createComputePipeline({ label: label + "shade-maps-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [frameLayout, this.#layout] }),
      compute: { module: device.createShaderModule({ label: label + "shade-maps-wgsl", code }), entryPoint: "shadeVisBuffer" } });
  }

  // group is the bind group for this frame's maps.
  group(maps: MaterialMaps): any {
    if (!this.#sent || maps.values.some((value, i) => value !== this.#sent![i])) {
      this.#device.queue.writeBuffer(this.#uniform, 0, maps.values);
      this.#sent = maps.values;
    }
    const same = (a: any[], b: any[]) => a.every((value, i) => value === b[i]);
    if (!this.#bound || !same(maps.views, this.#bound.views) || !same(maps.samplers, this.#bound.samplers)) {
      this.#bound = { views: maps.views, samplers: maps.samplers, group: this.#device.createBindGroup({ layout: this.#layout, entries: [
        { binding: 0, resource: { buffer: this.#uniform } },
        ...maps.views.flatMap((view, i) => [
          { binding: 1 + i, resource: view },
          { binding: 1 + MAP_COUNT + i, resource: maps.samplers[i] },
        ]),
      ] }) };
    }
    return this.#bound.group;
  }

  destroy(): void { this.#uniform.destroy?.(); }
}
