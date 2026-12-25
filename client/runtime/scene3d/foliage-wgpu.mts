// Colours are linear RGB. scene.FoliageConfig converts authored sRGB hex.
export type FoliageColor = readonly [number, number, number];

export interface FoliageConfig {
  bladeCount: number;
  fieldSize: number;
  bladeHeight: number;
  bladeWidth: number;
  windStrength: number;
  windSpeed: number;
  density: number;
  trampleRadius: number;
  trampleEnabled: boolean;
  trampleNodes: readonly string[];
  lodDistance: number;
  baseColor: FoliageColor;
  tipColor: FoliageColor;
  subsurfaceStrength: number;
  followCamera: boolean;
}

export interface FoliageFrameParams {
  deltaTime?: number;
  time?: number;
  cameraPosition?: ArrayLike<number>;
  frustumPlanes?: ArrayLike<number> | ReadonlyArray<ArrayLike<number>>;
  worldOrigin?: ArrayLike<number> | { x?: number; y?: number; z?: number } | null;
}

// The terrain renderer's CPU model: heights are samples in [0, 1].
export interface FoliageTerrain {
  columns: number;
  rows: number;
  minX: number;
  minZ: number;
  sizeX: number;
  sizeZ: number;
  baseY: number;
  scale: number;
  heights: Float32Array;
}

// The main scene pass, and the renderer's buffers that light the grass.
export interface FoliageDrawTarget {
  colorFormats: readonly string[];
  depthFormat?: string;
  sampleCount?: number;
}
export interface FoliageSceneBuffers {
  frame: object;
  lights: object;
  fog: object;
  environment: object;
  // The forward pass's directional shadow maps and the WGSL that reads them.
  shadows?: { wgsl: string; uniforms: object; views: readonly (object | null)[]; sampler: object } | null;
  // The scene's image-based light: the irradiance cube array, or the environment map.
  imageLight?: { kind: "ibl" | "map"; view: object; sampler: object } | null;
}

export interface FoliageRenderFeatures { shadowWGSL?: string; imageLight?: "ibl" | "map" | "" }

export interface FoliageStats {
  requestedBladeCount: number;
  bladeCount: number;
  instanceCapacity: number;
  visibleInstances: null;
  frameCount: number;
  trampleStamps: number;
  trampleWriteIndex: number;
  disposed: boolean;
}

export interface FoliageController {
  stampTrample(x: number, z: number, radius?: number, strength?: number): void;
  // A presser keeps one mark while it stands and leaves a trail when it moves.
  pressTrample(key: string, x: number, z: number, radius: number): void;
  releaseTrample(pressing: ReadonlySet<string>): void;
  shiftTrample(dx: number, dz: number): void;
  clearTrample(): void;
  setTrampleClock(time: number): void;
  // Applies new settings. False means the blade count changed: build anew.
  update(config: Partial<FoliageConfig>): boolean;
  setTerrain(terrain: FoliageTerrain | null): void;
  recordSim(encoder: object, frameParams?: FoliageFrameParams): void;
  recordDraw(renderPass: object, target: FoliageDrawTarget, scene: FoliageSceneBuffers): void;
  stats(): FoliageStats;
  dispose(): void;
}

const DEFAULT_CONFIG: FoliageConfig = {
  bladeCount: 1_000_000,
  fieldSize: 100,
  bladeHeight: 0.8,
  bladeWidth: 0.06,
  windStrength: 0.35,
  windSpeed: 1.2,
  density: 1,
  trampleRadius: 1.5,
  trampleEnabled: true,
  trampleNodes: [],
  lodDistance: 100,
  baseColor: [0.006995, 0.046665, 0.003035],
  tipColor: [0.09759, 0.30054, 0.01370],
  subsurfaceStrength: 0.5,
  followCamera: false,
};

export function defaultFoliageConfig(): FoliageConfig {
  return { ...DEFAULT_CONFIG };
}

function normalizedColor(value: FoliageColor | undefined, fallback: FoliageColor, name: string): [number, number, number] {
  const color = value ?? fallback;
  if (!Array.isArray(color) || color.length !== 3) throw new TypeError(`${name} must contain exactly three color channels`);
  const channels = color.map((channel) => {
    if (!Number.isFinite(channel) || channel < 0 || channel > 1) throw new RangeError(`${name} channels must be finite values in [0, 1]`);
    return channel;
  });
  return channels as [number, number, number];
}

function finiteInRange(value: number, name: string, minimum: number, maximum = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be finite and in [${minimum}, ${maximum}]`);
  }
  return value;
}

export function validateFoliageConfig(config: Partial<FoliageConfig> = {}): FoliageConfig & { baseColor: [number, number, number]; tipColor: [number, number, number] } {
  const defaults = defaultFoliageConfig();
  const bladeCount = config.bladeCount ?? defaults.bladeCount;
  if (!Number.isSafeInteger(bladeCount) || bladeCount <= 0 || bladeCount > 0xffff_ffff) {
    throw new RangeError("bladeCount must be a positive uint32 safe integer");
  }
  return {
    bladeCount,
    fieldSize: finiteInRange(config.fieldSize ?? defaults.fieldSize, "fieldSize", Number.MIN_VALUE),
    bladeHeight: finiteInRange(config.bladeHeight ?? defaults.bladeHeight, "bladeHeight", Number.MIN_VALUE),
    bladeWidth: finiteInRange(config.bladeWidth ?? defaults.bladeWidth, "bladeWidth", Number.MIN_VALUE),
    windStrength: finiteInRange(config.windStrength ?? defaults.windStrength, "windStrength", 0),
    windSpeed: finiteInRange(config.windSpeed ?? defaults.windSpeed, "windSpeed", 0),
    density: finiteInRange(config.density ?? defaults.density, "density", 0, 1),
    trampleEnabled: config.trampleEnabled ?? defaults.trampleEnabled,
    trampleNodes: Array.isArray(config.trampleNodes) ? config.trampleNodes.filter((id) => typeof id === "string" && id !== "") : [],
    trampleRadius: finiteInRange(config.trampleRadius ?? defaults.trampleRadius, "trampleRadius", Number.MIN_VALUE),
    lodDistance: finiteInRange(config.lodDistance ?? defaults.lodDistance, "lodDistance", Number.MIN_VALUE),
    baseColor: normalizedColor(config.baseColor, defaults.baseColor, "baseColor"),
    tipColor: normalizedColor(config.tipColor, defaults.tipColor, "tipColor"),
    subsurfaceStrength: finiteInRange(config.subsurfaceStrength ?? defaults.subsurfaceStrength, "subsurfaceStrength", 0, 1),
    followCamera: config.followCamera === true,
  };
}

const WGSL_FOLIAGE_STRUCTS = /* wgsl */ `
struct FoliageUniforms {
  frustumPlanes: array<vec4<f32>, 6>,
  cameraTime: vec4<f32>,
  frame: vec4<f32>,
  field: vec4<f32>,
  wind: vec4<f32>,
  baseColor: vec4<f32>,
  tipColor: vec4<f32>,
  optics: vec4<f32>,
  terrainArea: vec4<f32>,
  terrainGrid: vec4<f32>,
  windowOrigin: vec4<f32>,
  windowCell: vec4<i32>,
};
struct BladeInstance {
  rootAndHeight: vec4<f32>,
  shapeAndBend: vec4<f32>,
};
`;

export const WGSL_FOLIAGE_SIM_COMPUTE = /* wgsl */ `
${WGSL_FOLIAGE_STRUCTS}struct TrampleStamp {
  footprint: vec4<f32>,
  timing: vec4<f32>,
};
struct DrawArguments {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
};
@group(0) @binding(0) var<storage, read_write> foliageInstances: array<BladeInstance>;
@group(0) @binding(1) var<storage, read_write> drawArguments: DrawArguments;
@group(0) @binding(2) var<uniform> uniforms: FoliageUniforms;
@group(0) @binding(3) var<storage, read> trampleField: array<TrampleStamp>;
@group(0) @binding(4) var<storage, read> terrainHeights: array<f32>;

fn terrainSample(column: u32, row: u32) -> f32 {
  return terrainHeights[row * u32(uniforms.terrainGrid.z) + column];
}

// The same diagonal split as scene.Terrain.HeightAt and the terrain renderer.
fn groundHeight(xz: vec2<f32>) -> f32 {
  let columns = uniforms.terrainGrid.z;
  let rows = uniforms.terrainGrid.w;
  if (columns < 2.0 || rows < 2.0) { return 0.0; }
  let cell = clamp((xz - uniforms.terrainArea.xy) / uniforms.terrainArea.zw, vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(columns - 1.0, rows - 1.0);
  let base = min(floor(cell), vec2<f32>(columns - 2.0, rows - 2.0));
  let f = cell - base;
  let i = u32(base.x);
  let j = u32(base.y);
  let h00 = terrainSample(i, j);
  let h11 = terrainSample(i + 1u, j + 1u);
  var h = 0.0;
  if (f.x >= f.y) {
    let h10 = terrainSample(i + 1u, j);
    h = h00 + f.x * (h10 - h00) + f.y * (h11 - h10);
  } else {
    let h01 = terrainSample(i, j + 1u);
    h = h00 + f.y * (h01 - h00) + f.x * (h11 - h01);
  }
  return uniforms.terrainGrid.x + h * uniforms.terrainGrid.y;
}

fn hash1(seed: u32) -> f32 {
  var value = seed;
  value = value ^ (value >> 16u);
  value = value * 0x7feb352du;
  value = value ^ (value >> 15u);
  value = value * 0x846ca68bu;
  value = value ^ (value >> 16u);
  return f32(value) * (1.0 / 4294967295.0);
}

fn hashCell(cx: u32, cz: u32) -> u32 {
  var h = (cx * 0x8da6b343u) ^ (cz * 0xd8163841u);
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return h ^ (h >> 16u);
}

fn visibleInFrustum(position: vec3<f32>, radius: f32) -> bool {
  for (var planeIndex = 0u; planeIndex < 6u; planeIndex += 1u) {
    let plane = uniforms.frustumPlanes[planeIndex];
    if (dot(plane.xyz, position) + plane.w < -radius) { return false; }
  }
  return true;
}

@compute @workgroup_size(64)
fn simulateFoliage(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let bladeIndex = invocation.x;
  let bladeCount = u32(uniforms.frame.y);
  if (bladeIndex >= bladeCount) { return; }

  // A jittered grid stays well distributed even for millions of deterministic instances.
  let columns = max(1u, u32(ceil(sqrt(f32(bladeCount)))));
  let column = bladeIndex % columns;
  let row = bladeIndex / columns;
  var seed = bladeIndex * 747796405u + 2891336453u;
  var rootXZ = vec2<f32>(0.0);
  if (uniforms.windowCell.z != 0) {
    let cellX = uniforms.windowCell.x + i32(column);
    let cellZ = uniforms.windowCell.y + i32(row);
    seed = hashCell(u32(cellX), u32(cellZ));
    let jitterX = hash1(seed);
    let jitterZ = hash1(seed ^ 0x9e3779b9u);
    rootXZ = uniforms.windowOrigin.xy + vec2<f32>(f32(column) + jitterX, f32(row) + jitterZ) * uniforms.windowOrigin.zw;
    if (uniforms.terrainGrid.z >= 2.0) {
      let areaMin = uniforms.terrainArea.xy;
      let areaMax = areaMin + uniforms.terrainArea.zw;
      if (rootXZ.x < areaMin.x || rootXZ.x > areaMax.x || rootXZ.y < areaMin.y || rootXZ.y > areaMax.y) { return; }
    }
  } else {
    let jitterX = hash1(seed);
    let jitterZ = hash1(seed ^ 0x9e3779b9u);
    let gridWidth = f32(columns);
    // With terrain, the field is centred on it and never larger than it.
    var extent = vec2<f32>(uniforms.field.x);
    var center = vec2<f32>(0.0);
    if (uniforms.terrainGrid.z >= 2.0) {
      extent = min(extent, uniforms.terrainArea.zw);
      center = uniforms.terrainArea.xy + uniforms.terrainArea.zw * 0.5;
    }
    rootXZ = center + (vec2<f32>(f32(column) + jitterX, f32(row) + jitterZ) / gridWidth - vec2<f32>(0.5)) * extent;
  }
  let root = vec3<f32>(rootXZ.x, groundHeight(rootXZ), rootXZ.y);
  var height = uniforms.field.y * mix(0.72, 1.28, hash1(seed ^ 0x68bc21ebu));
  let width = uniforms.field.z * mix(0.72, 1.3, hash1(seed ^ 0x02e5be93u));

  let toCamera = root - uniforms.cameraTime.xyz;
  let distanceToCamera = length(toCamera);
  let lodDistance = uniforms.field.w;
  if (distanceToCamera > lodDistance || !visibleInFrustum(root + vec3<f32>(0.0, height * 0.5, 0.0), height * max(0.6, length(vec2<f32>(0.5, 1.07 * uniforms.wind.x))) + width)) { return; }
  let distanceDensity = clamp(1.0 - distanceToCamera / lodDistance * 0.78, 0.12, 1.0);
  if (hash1(seed ^ 0x85ebca6bu) > distanceDensity) { return; }
  if (hash1(seed ^ 0x27d4eb2fu) >= uniforms.frame.z) { return; }

  let time = uniforms.cameraTime.w;
  let phase = dot(rootXZ, vec2<f32>(0.071, 0.113)) + uniforms.optics.y;
  // Three incommensurate octaves make gusts roll through the field rather than sway uniformly.
  let gust0 = sin(time * uniforms.wind.y + phase) * 0.58;
  let gust1 = sin(time * uniforms.wind.y * 1.91 + phase * 2.17 + 1.7) * 0.28;
  let gust2 = sin(time * uniforms.wind.y * 3.73 - phase * 3.11 + 0.4) * 0.14;
  let gustEnvelope = 0.72 + 0.28 * sin(time * uniforms.wind.y * 0.37 + phase * 0.31);
  let windGust = (gust0 + gust1 + gust2) * gustEnvelope * uniforms.wind.x;
  var bend = vec2<f32>(windGust, windGust * 0.37);

  // Trample stamps live in a bounded GPU ring and relax back through exponential
  // spring recovery. Only the strongest stamp presses a blade, so a node that
  // stands still does not pile up bend.
  var press = 0.0;
  var away = vec2<f32>(0.0);
  for (var stampIndex = 0u; stampIndex < u32(uniforms.frame.w); stampIndex += 1u) {
    let stamp = trampleField[stampIndex];
    if (stamp.footprint.w <= 0.0) { continue; }
    let delta = rootXZ - stamp.footprint.xy;
    let distanceToStamp = length(delta);
    let radius = max(stamp.footprint.z, 0.0001);
    let influence = 1.0 - smoothstep(radius * 0.5, radius, distanceToStamp);
    let age = max(0.0, uniforms.frame.x - stamp.timing.x); // the trample clock
    let springRecovery = exp(-age * max(stamp.timing.y, 0.01));
    let strength = influence * stamp.footprint.w * springRecovery;
    if (strength > press) {
      press = strength;
      away = select(delta / max(distanceToStamp, 0.0001), vec2<f32>(cos(f32(bladeIndex)), sin(f32(bladeIndex))), distanceToStamp < 0.0001);
    }
  }
  bend = bend * (1.0 - press) + away * press * 0.9;
  height *= 1.0 - 0.75 * press;

  let yaw = hash1(seed ^ 0xc2b2ae35u) * 6.28318530718;
  let compactIndex = atomicAdd(&drawArguments.instanceCount, 1u);
  foliageInstances[compactIndex].rootAndHeight = vec4<f32>(root, height);
  foliageInstances[compactIndex].shapeAndBend = vec4<f32>(width, yaw, bend.x, bend.y);
}
`;

// Grass lit by the scene's lights, ambient and fog, in linear light. The tone
// map matches the renderer's forward program: mode 4 leaves linear HDR.
export function foliageRenderWGSL(colorTargets = 1, features: FoliageRenderFeatures = {}): string {
  const { shadowWGSL = "", imageLight = "" } = features;
  const extra = Array.from({ length: Math.max(0, colorTargets - 1) }, (_, index) => index + 1);
  return /* wgsl */ `
${WGSL_FOLIAGE_STRUCTS}
struct SceneFrame {
  viewMatrix: mat4x4<f32>,
  projMatrix: mat4x4<f32>,
  cameraPos: vec3<f32>,
  lightCount: u32,
  viewportWidth: f32,
  viewportHeight: f32,
  toneMap: u32,
  clusteredLighting: u32,
};
struct SceneLight {
  position: vec4<f32>,
  direction: vec4<f32>,
  color: vec4<f32>,
  params: vec4<f32>,
  groundPenumbra: vec4<f32>,
  areaHalfWidth: vec4<f32>,
  areaHalfHeight: vec4<f32>,
};
struct SceneFog { fogColor: vec3<f32>, fogDensity: f32, hasFog: u32 };
struct SceneEnvironment {
  ambientColor: vec3<f32>,
  ambientIntensity: f32,
  skyColor: vec3<f32>,
  skyIntensity: f32,
  groundColor: vec3<f32>,
  groundIntensity: f32,
  envIntensity: f32,
  envRotation: f32,
  hasIBL: u32,
  radianceMipLevels: u32,
  hasEnvMap: u32,
  envMapMaxLod: f32,
};
@group(0) @binding(0) var<storage, read> foliageInstances: array<BladeInstance>;
@group(0) @binding(1) var<uniform> uniforms: FoliageUniforms;
@group(0) @binding(2) var<uniform> frame: SceneFrame;
@group(0) @binding(3) var<storage, read> sceneLights: array<SceneLight>;
@group(0) @binding(4) var<uniform> sceneFog: SceneFog;
@group(0) @binding(5) var<uniform> sceneEnvironment: SceneEnvironment;
const PI: f32 = 3.14159265359;
${shadowWGSL ? `${shadowWGSL}
@group(0) @binding(6) var<uniform> shadow: ShadowUniforms;
@group(0) @binding(7) var shadowMap0: texture_depth_2d_array;
@group(0) @binding(8) var shadowMap1: texture_depth_2d_array;
@group(0) @binding(9) var shadowSampler: sampler_comparison;
fn foliageShadow(light: i32, position: vec3<f32>) -> f32 {
  if (light == shadow.lightIndex.x) { return shadowSlotFactor(shadowMap0, shadowSampler, shadow.slot0, position); }
  if (light == shadow.lightIndex.y) { return shadowSlotFactor(shadowMap1, shadowSampler, shadow.slot1, position); }
  return 1.0;
}` : ""}
${imageLight ? `@group(0) @binding(10) var imageLight: ${imageLight === "ibl" ? "texture_cube_array<f32>" : "texture_2d<f32>"};
@group(0) @binding(11) var imageLightSampler: sampler;
fn foliageImageLight(normal: vec3<f32>) -> vec3<f32> {
  let c = cos(sceneEnvironment.envRotation);
  let s = sin(sceneEnvironment.envRotation);
  let n = vec3<f32>(normal.x * c + normal.z * s, normal.y, -normal.x * s + normal.z * c);
  ${imageLight === "ibl" ? "return textureSampleLevel(imageLight, imageLightSampler, n, 0, 0.0).rgb * sceneEnvironment.envIntensity;" : `let uv = vec2<f32>(atan2(n.z, n.x) / (2.0 * PI) + 0.5, 0.5 - asin(clamp(n.y, -1.0, 1.0)) / PI);
  return textureSampleLevel(imageLight, imageLightSampler, uv, sceneEnvironment.envMapMaxLod).rgb * sceneEnvironment.envIntensity;`}
}` : ""}

struct VertexOutput {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) along: f32,
  @location(1) worldPosition: vec3<f32>,
  @location(2) worldNormal: vec3<f32>,
};
struct FragmentOutput {
  @location(0) color: vec4<f32>,
${extra.map((index) => `  @location(${index}) extra${index}: vec4<f32>,`).join("\n")}
};

@vertex
fn foliageVertex(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) instanceIndex: u32) -> VertexOutput {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(-0.18, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(0.18, 1.0), vec2<f32>(-0.18, 1.0)
  );
  let corner = corners[vertexIndex];
  let blade = foliageInstances[instanceIndex];
  let root = blade.rootAndHeight.xyz;
  let height = blade.rootAndHeight.w;
  let width = blade.shapeAndBend.x;
  let yaw = blade.shapeAndBend.y;
  let bend = blade.shapeAndBend.zw;
  let t = corner.y;
  let tip = vec3<f32>(bend.x * height, height, bend.y * height);
  let widthDirection = vec3<f32>(cos(yaw), 0.0, sin(yaw));
  let taperedWidth = width * corner.x * (1.0 - 0.82 * t);
  let worldPosition = root + tip * t + widthDirection * taperedWidth;
  let windNormalTilt = normalize(cross(widthDirection, tip));
  var output: VertexOutput;
  output.clipPosition = frame.projMatrix * frame.viewMatrix * vec4<f32>(worldPosition, 1.0);
  output.along = t;
  output.worldPosition = worldPosition;
  output.worldNormal = windNormalTilt;
  return output;
}

fn pointAttenuation(distance: f32, range: f32, decay: f32) -> f32 {
  if (range > 0.0) {
    let ratio = clamp(1.0 - pow(distance / range, 4.0), 0.0, 1.0);
    return ratio * ratio / max(pow(distance, decay), 0.0001);
  }
  return 1.0 / max(pow(distance, decay), 0.0001);
}

@fragment
fn foliageFragment(input: VertexOutput) -> FragmentOutput {
  let albedo = mix(uniforms.baseColor.rgb, uniforms.tipColor.rgb, smoothstep(0.04, 1.0, input.along));
  let viewDirection = normalize(frame.cameraPos - input.worldPosition);
  let face = select(-input.worldNormal, input.worldNormal, dot(input.worldNormal, viewDirection) >= 0.0);
  let normal = normalize(face * 0.35 + vec3<f32>(0.0, 0.75, 0.0));
  let hemi = normal.y * 0.5 + 0.5;
  let env = sceneEnvironment;
  // 0.96: the diffuse share of a dielectric, as on the ground.
  var color = ${imageLight ? "albedo * foliageImageLight(normal) * 0.96" : "albedo * (env.ambientColor * env.ambientIntensity + mix(env.groundColor * env.groundIntensity, env.skyColor * env.skyIntensity, hemi))"};
  let lightCount = min(frame.lightCount, arrayLength(&sceneLights));
  for (var i = 0u; i < lightCount; i += 1u) {
    let light = sceneLights[i];
    let kind = u32(light.position.w);
    var radiance = light.color.rgb * light.direction.w;
    if (kind == 0u) { if (light.areaHalfWidth.w == 0.0) { color += albedo * radiance; } continue; }
    if (kind == 4u) { color += albedo * mix(light.groundPenumbra.rgb, light.color.rgb, hemi) * light.direction.w; continue; }
    if (kind > 3u) { continue; }
    var toLight = -light.direction.xyz;
    if (kind != 1u) {
      toLight = light.position.xyz - input.worldPosition;
      radiance *= pointAttenuation(length(toLight), light.color.a, light.params.x);
    }
    let L = normalize(toLight);
    if (kind == 3u) {
      let outer = cos(light.params.w);
      let inner = cos(light.params.w * (1.0 - light.groundPenumbra.a));
      radiance *= clamp((dot(L, -normalize(light.direction.xyz)) - outer) / max(inner - outer, 0.001), 0.0, 1.0);
    }
${shadowWGSL ? "    radiance *= foliageShadow(i32(i), input.worldPosition);\n" : ""}    let backlitSubsurface = pow(max(dot(-L, viewDirection), 0.0), 2.0) * uniforms.optics.x * (0.25 + 0.75 * input.along);
    color += (albedo * max(dot(normal, L), 0.0) / PI + uniforms.tipColor.rgb * backlitSubsurface / PI) * radiance;
  }
  let rootAO = mix(0.54, 1.0, smoothstep(0.0, 0.28, input.along));
  color *= rootAO;
  if (sceneFog.hasFog != 0u) {
    let fogDistance = length(input.worldPosition - frame.cameraPos);
    let fogFactor = exp(-sceneFog.fogDensity * sceneFog.fogDensity * fogDistance * fogDistance);
    color = mix(sceneFog.fogColor, color, clamp(fogFactor, 0.0, 1.0));
  }
  if (frame.toneMap != 4u) {
    if (frame.toneMap == 1u) {
      color = (color * (2.51 * color + vec3<f32>(0.03))) / (color * (2.43 * color + vec3<f32>(0.59)) + vec3<f32>(0.14));
    } else if (frame.toneMap == 2u) {
      color = color / (color + vec3<f32>(1.0));
    } else if (frame.toneMap == 3u) {
      let hejl = max(vec3<f32>(0.0), color - vec3<f32>(0.004));
      color = clamp((hejl * (6.2 * hejl + vec3<f32>(0.5))) / (hejl * (6.2 * hejl + vec3<f32>(1.7)) + vec3<f32>(0.06)), vec3<f32>(0.0), vec3<f32>(1.0));
    }
    if (frame.toneMap != 3u) {
      let c = max(color, vec3<f32>(0.0));
      color = select(1.055 * pow(c, vec3<f32>(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3<f32>(0.0031308));
    }
  }
  var output: FragmentOutput;
  output.color = vec4<f32>(min(color, vec3<f32>(65000.0)), 1.0);
${extra.map((index) => `  output.extra${index} = vec4<f32>(0.0);`).join("\n")}
  return output;
}
`;
}

export const WGSL_FOLIAGE_RENDER = foliageRenderWGSL();

interface GPUBufferLike { destroy?: () => void; }
interface GPUPipelineLike { getBindGroupLayout(index: number): unknown; }
interface GPUDeviceLike {
  limits?: { maxBufferSize?: number; maxStorageBufferBindingSize?: number; maxComputeWorkgroupsPerDimension?: number };
  queue: { writeBuffer(buffer: unknown, offset: number, data: ArrayBufferView): void };
  createBuffer(descriptor: { label: string; size: number; usage: number }): GPUBufferLike;
  createShaderModule(descriptor: { label: string; code: string }): unknown;
  createComputePipeline(descriptor: Record<string, unknown>): GPUPipelineLike;
  createRenderPipeline(descriptor: Record<string, unknown>): GPUPipelineLike;
  createBindGroup(descriptor: { label: string; layout: unknown; entries: readonly { binding: number; resource: unknown }[] }): unknown;
}
interface ComputePassLike {
  setPipeline(pipeline: GPUPipelineLike): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}
interface CommandEncoderLike {
  beginComputePass(descriptor?: { label?: string }): ComputePassLike;
  clearBuffer?(buffer: GPUBufferLike, offset?: number, size?: number): void;
}
interface RenderPassLike {
  setPipeline(pipeline: GPUPipelineLike): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  drawIndirect(buffer: GPUBufferLike, offset: number): void;
}

const BUFFER_STORAGE = 0x0080;
const BUFFER_UNIFORM = 0x0040;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_INDIRECT = 0x0100;
const INSTANCE_BYTES = 32;
const UNIFORM_FLOATS = 68;
const WORKGROUP_SIZE = 64;
const TRAMPLE_CAPACITY = 128; // the ring's first size; it doubles when live marks fill it
const TRAMPLE_MAX_CAPACITY = 1024;
const TRAMPLE_RECOVERY = 1.2;
const TRAMPLE_LIFE = Math.log(50) / TRAMPLE_RECOVERY; // seconds until a mark is under 2%
const VERTICES_PER_BLADE = 6;

// The largest blade count the device's buffer and dispatch limits can hold.
export function foliageBladeCapacity(device: object, requested: number): number {
  const limits = asDevice(device).limits || {};
  const bytes = Math.min(limits.maxStorageBufferBindingSize || 134_217_728, limits.maxBufferSize || 268_435_456);
  const dispatch = (limits.maxComputeWorkgroupsPerDimension || 65_535) * WORKGROUP_SIZE;
  return Math.max(1, Math.min(requested, Math.floor(bytes / INSTANCE_BYTES), dispatch));
}

function asDevice(device: object): GPUDeviceLike { return device as unknown as GPUDeviceLike; }

function readVector(values: ArrayLike<number> | undefined, count: number, fallback: readonly number[], name: string): number[] {
  if (values === undefined || values === null) return [...fallback];
  if (values.length !== count) throw new TypeError(`${name} must contain ${count} values`);
  const result = Array.from({ length: count }, (_, index) => values[index] ?? Number.NaN);
  if (result.some((value) => !Number.isFinite(value))) throw new TypeError(`${name} values must be finite`);
  return result;
}

function readOrigin(origin: FoliageFrameParams["worldOrigin"]): [number, number] {
  if (!origin || typeof origin !== "object") return [0, 0];
  if (typeof (origin as ArrayLike<number>).length === "number") {
    const arr = origin as ArrayLike<number>;
    const ox = Number(arr[0]);
    const oz = Number(arr[2]);
    return [Number.isFinite(ox) ? ox : 0, Number.isFinite(oz) ? oz : 0];
  }
  const obj = origin as { x?: number; z?: number };
  const ox = Number(obj.x);
  const oz = Number(obj.z);
  return [Number.isFinite(ox) ? ox : 0, Number.isFinite(oz) ? oz : 0];
}

function flattenFrustum(values: FoliageFrameParams["frustumPlanes"]): number[] {
  if (values === undefined || values === null) return Array.from({ length: 24 }, () => 0);
  if (values.length === 6 && typeof values[0] !== "number") {
    const flat: number[] = [];
    for (let index = 0; index < 6; index++) flat.push(...readVector(values[index] as ArrayLike<number>, 4, [0, 0, 0, 0], `frustumPlanes[${index}]`));
    return flat;
  }
  return readVector(values as ArrayLike<number>, 24, Array.from({ length: 24 }, () => 0), "frustumPlanes");
}

export function createFoliageController(device: object, config: Partial<FoliageConfig> = {}): FoliageController {
  const gpu = asDevice(device);
  let settings = validateFoliageConfig(config);
  const bladeCount = foliageBladeCapacity(device, settings.bladeCount);
  const label = "procedural-foliage";
  const instanceBuffer = gpu.createBuffer({ label: `${label}-instances`, size: bladeCount * INSTANCE_BYTES, usage: BUFFER_STORAGE });
  const indirectBuffer = gpu.createBuffer({ label: `${label}-indirect-draw`, size: 16, usage: BUFFER_STORAGE | BUFFER_INDIRECT | BUFFER_COPY_DST });
  const uniformBuffer = gpu.createBuffer({ label: `${label}-uniforms`, size: UNIFORM_FLOATS * Float32Array.BYTES_PER_ELEMENT, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
  let trampleBuffer = gpu.createBuffer({ label: `${label}-trample-ring`, size: TRAMPLE_CAPACITY * 32, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
  const uniformArray = new ArrayBuffer(UNIFORM_FLOATS * Float32Array.BYTES_PER_ELEMENT);
  const uniformData = new Float32Array(uniformArray);
  const uniformIntData = new Int32Array(uniformArray);
  function writeSettings(): void {
    uniformData.set([settings.fieldSize, settings.bladeHeight, settings.bladeWidth, settings.lodDistance], 32);
    uniformData.set([settings.windStrength, settings.windSpeed, 0, 0], 36);
    uniformData.set([...settings.baseColor, 1], 40);
    uniformData.set([...settings.tipColor, 1], 44);
    uniformData.set([settings.subsurfaceStrength, 0, 0, 0], 48);
  }
  writeSettings();
  let trampleData = new Float32Array(TRAMPLE_CAPACITY * 8);
  const slots: ({ time: number; key: string | null } | undefined)[] = [];
  const holds = new Map<string, { slot: number; x: number; z: number; time: number }>();
  let trampleClock: number | null = null;
  gpu.queue.writeBuffer(trampleBuffer, 0, trampleData);
  gpu.queue.writeBuffer(indirectBuffer, 0, new Uint32Array([VERTICES_PER_BLADE, 0, 0, 0]));

  const computeModule = gpu.createShaderModule({ label: `${label}-simulation-shader`, code: WGSL_FOLIAGE_SIM_COMPUTE });
  const computePipeline = gpu.createComputePipeline({
    label: `${label}-simulation-pipeline`,
    layout: "auto",
    compute: { module: computeModule, entryPoint: "simulateFoliage" },
  });
  let terrain: FoliageTerrain | null = null;
  let terrainHeights: Float32Array | null = null;
  let terrainColumns = 0;
  let terrainRows = 0;
  let terrainUniformKey = "";
  let terrainBuffer = gpu.createBuffer({ label: `${label}-terrain-heights`, size: 16, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
  let computeBindGroup: unknown = null;
  const renderPipelines = new Map<string, { pipeline: GPUPipelineLike; bound: unknown[]; bindGroup: unknown }>();
  let trampleWriteIndex = 0;
  let trampleStamps = 0;
  let frameCount = 0;
  let simulationTime = 0;
  let disposed = false;

  function assertLive(): void {
    if (disposed) throw new Error("foliage controller has been disposed");
  }

  // The pipeline is built from the pass it draws into.
  function renderPipelineFor(target: FoliageDrawTarget, features: FoliageRenderFeatures) {
    const samples = Math.max(1, target.sampleCount || 1);
    const key = `${target.colorFormats.join(",")}|${target.depthFormat || ""}|${samples}|${features.shadowWGSL ? 1 : 0}${features.imageLight}`;
    let entry = renderPipelines.get(key);
    if (entry) return entry;
    const module = gpu.createShaderModule({ label: `${label}-render-shader`, code: foliageRenderWGSL(target.colorFormats.length, features) });
    const pipeline = gpu.createRenderPipeline({
      label: `${label}-render-pipeline`,
      layout: "auto",
      vertex: { module, entryPoint: "foliageVertex" },
      fragment: { module, entryPoint: "foliageFragment", targets: target.colorFormats.map((format) => ({ format })) },
      primitive: { topology: "triangle-list", cullMode: "none" },
      ...(target.depthFormat ? { depthStencil: { format: target.depthFormat, depthWriteEnabled: true, depthCompare: "less-equal" } } : {}),
      multisample: { count: samples },
    });
    entry = { pipeline, bound: [], bindGroup: null };
    renderPipelines.set(key, entry);
    return entry;
  }

  const now = (): number => trampleClock ?? simulationTime;

  // A free or faded slot; else a larger ring; else the oldest trail mark.
  function takeSlot(): number {
    const capacity = trampleData.length / 8;
    let oldest = -1;
    for (let index = 0; index < capacity; index++) {
      const slot = slots[index];
      if (!slot || (!slot.key && now() - slot.time > TRAMPLE_LIFE)) return index;
      if (!slot.key && (oldest < 0 || slot.time < slots[oldest]!.time)) oldest = index;
    }
    if (capacity >= TRAMPLE_MAX_CAPACITY) return oldest;
    const data = new Float32Array(capacity * 16);
    data.set(trampleData);
    trampleData = data;
    trampleBuffer.destroy?.();
    trampleBuffer = gpu.createBuffer({ label: `${label}-trample-ring`, size: data.byteLength, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
    gpu.queue.writeBuffer(trampleBuffer, 0, data);
    computeBindGroup = null;
    return capacity;
  }

  function writeSlot(index: number, x: number, z: number, radius: number, strength: number, key: string | null): void {
    finiteInRange(x, "x", -Number.MAX_VALUE, Number.MAX_VALUE);
    finiteInRange(z, "z", -Number.MAX_VALUE, Number.MAX_VALUE);
    finiteInRange(radius, "radius", Number.MIN_VALUE);
    finiteInRange(strength, "strength", 0, 1);
    slots[index] = { time: now(), key };
    trampleData.set([x, z, radius, strength, now(), TRAMPLE_RECOVERY, 0, 0], index * 8);
    gpu.queue.writeBuffer(trampleBuffer, index * 32, trampleData.subarray(index * 8, index * 8 + 8));
  }

  // How many slots the shader must read: up to the last one still pressing.
  function liveSlots(): number {
    for (let index = slots.length - 1; index >= 0; index--) {
      const slot = slots[index];
      if (slot && (slot.key || now() - slot.time <= TRAMPLE_LIFE)) return index + 1;
    }
    return 0;
  }

  function clearTrample(): void {
    if (!slots.length) return;
    slots.length = 0;
    holds.clear();
    trampleData.fill(0);
    gpu.queue.writeBuffer(trampleBuffer, 0, trampleData);
  }

  return {
    pressTrample(key: string, x: number, z: number, radius: number): void {
      assertLive();
      const held = holds.get(key);
      if (held && Math.hypot(x - held.x, z - held.z) < radius * 0.25) {
        if (now() - held.time < 0.1 && now() >= held.time) return;
        held.time = now();
        writeSlot(held.slot, held.x, held.z, radius, 1, key);
      } else {
        if (held) { slots[held.slot]!.key = null; holds.delete(key); }
        const slot = takeSlot();
        if (slot < 0) return;
        writeSlot(slot, x, z, radius, 1, key);
        holds.set(key, { slot, x, z, time: now() });
      }
      trampleStamps++;
    },
    releaseTrample(pressing: ReadonlySet<string>): void {
      for (const [key, held] of holds) {
        if (pressing.has(key)) continue;
        slots[held.slot]!.key = null;
        holds.delete(key);
      }
    },
    shiftTrample(dx: number, dz: number): void {
      assertLive();
      if (!Number.isFinite(dx) || !Number.isFinite(dz) || (dx === 0 && dz === 0)) return;
      if (!slots.length) return;
      for (let index = 0; index < slots.length; index++) {
        if (!slots[index]) continue;
        trampleData[index * 8] += dx;
        trampleData[index * 8 + 1] += dz;
      }
      for (const held of holds.values()) {
        held.x += dx;
        held.z += dz;
      }
      gpu.queue.writeBuffer(trampleBuffer, 0, trampleData);
    },
    clearTrample,
    setTrampleClock(time: number): void { trampleClock = time; },
    update(config: Partial<FoliageConfig>): boolean {
      assertLive();
      const next = validateFoliageConfig(config);
      if (foliageBladeCapacity(device, next.bladeCount) !== bladeCount) return false;
      settings = next;
      writeSettings();
      if (!settings.trampleEnabled) clearTrample();
      return true;
    },
    stampTrample(x: number, z: number, radius = settings.trampleRadius, strength = 1): void {
      assertLive();
      const slot = takeSlot();
      if (slot < 0) return;
      writeSlot(slot, x, z, radius, strength, null);
      trampleWriteIndex = (slot + 1) % (trampleData.length / 8);
      trampleStamps++;
    },
    setTerrain(next: FoliageTerrain | null): void {
      assertLive();
      if (!next) {
        if (terrain === null) return;
        terrain = null;
        terrainHeights = null;
        terrainColumns = 0;
        terrainRows = 0;
        terrainUniformKey = "";
        uniformData.fill(0, 52, 60);
        return;
      }
      // A floating origin moves the terrain in place, so refresh uniforms without reallocating the storage buffer.
      const uniformKey = [next.minX, next.minZ, next.sizeX, next.sizeZ, next.baseY, next.scale, next.columns, next.rows].join("|");
      if (uniformKey !== terrainUniformKey) {
        terrainUniformKey = uniformKey;
        uniformData.set([next.minX, next.minZ, next.sizeX, next.sizeZ, next.baseY, next.scale, next.columns, next.rows], 52);
      }
      if (next.heights === terrainHeights && next.columns === terrainColumns && next.rows === terrainRows) {
        terrain = next;
        return;
      }
      terrain = next;
      terrainHeights = next.heights;
      terrainColumns = next.columns;
      terrainRows = next.rows;
      terrainBuffer.destroy?.();
      terrainBuffer = gpu.createBuffer({ label: `${label}-terrain-heights`, size: Math.max(16, next.heights.byteLength), usage: BUFFER_STORAGE | BUFFER_COPY_DST });
      gpu.queue.writeBuffer(terrainBuffer, 0, next.heights);
      computeBindGroup = null;
    },
    recordSim(encoder: object, frameParams: FoliageFrameParams = {}): void {
      assertLive();
      const deltaTime = frameParams.deltaTime ?? 1 / 60;
      finiteInRange(deltaTime, "deltaTime", 0);
      simulationTime = frameParams.time ?? simulationTime + deltaTime;
      finiteInRange(simulationTime, "time", 0);
      const camera = readVector(frameParams.cameraPosition, 3, [0, 2, 0], "cameraPosition");
      uniformData.set(flattenFrustum(frameParams.frustumPlanes), 0);
      uniformData.set([...camera, simulationTime], 24);
      uniformData.set([now(), bladeCount, settings.density, liveSlots()], 28);
      if (settings.followCamera) {
        const extentX = terrain ? Math.min(settings.fieldSize, terrain.sizeX) : settings.fieldSize;
        const extentZ = terrain ? Math.min(settings.fieldSize, terrain.sizeZ) : settings.fieldSize;
        const columns = Math.max(1, Math.ceil(Math.sqrt(bladeCount)));
        const stepX = extentX / columns;
        const stepZ = extentZ / columns;
        const [ox, oz] = readOrigin(frameParams.worldOrigin);
        const worldCamX = camera[0] + ox;
        const worldCamZ = camera[2] + oz;
        const baseCellX = Math.floor(worldCamX / stepX) - Math.floor(columns / 2);
        const baseCellZ = Math.floor(worldCamZ / stepZ) - Math.floor(columns / 2);
        const originLocalX = baseCellX * stepX - ox;
        const originLocalZ = baseCellZ * stepZ - oz;
        uniformData[49] = ox * 0.071 + oz * 0.113;
        uniformData.set([originLocalX, originLocalZ, stepX, stepZ], 60);
        uniformIntData.set([baseCellX | 0, baseCellZ | 0, 1, 0], 64);
      } else {
        uniformData[49] = 0;
        uniformData.fill(0, 60, 64);
        uniformIntData.fill(0, 64, 68);
      }
      gpu.queue.writeBuffer(uniformBuffer, 0, uniformData);
      computeBindGroup ||= gpu.createBindGroup({
        label: `${label}-simulation-bind-group`,
        layout: computePipeline.getBindGroupLayout(0),
        entries: [instanceBuffer, indirectBuffer, uniformBuffer, trampleBuffer, terrainBuffer]
          .map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      const commandEncoder = encoder as CommandEncoderLike;
      if (commandEncoder.clearBuffer) commandEncoder.clearBuffer(indirectBuffer, 4, 4);
      else gpu.queue.writeBuffer(indirectBuffer, 4, new Uint32Array([0]));
      const computePass = commandEncoder.beginComputePass({ label: `${label}-simulation` });
      computePass.setPipeline(computePipeline);
      computePass.setBindGroup(0, computeBindGroup);
      computePass.dispatchWorkgroups(Math.ceil(bladeCount / WORKGROUP_SIZE));
      computePass.end();
      frameCount++;
    },
    recordDraw(renderPass: object, target: FoliageDrawTarget, scene: FoliageSceneBuffers): void {
      assertLive();
      const shadows = scene.shadows?.wgsl && (scene.shadows.views[0] || scene.shadows.views[1]) ? scene.shadows : null;
      const image = scene.imageLight?.view ? scene.imageLight : null;
      const entry = renderPipelineFor(target, { shadowWGSL: shadows?.wgsl || "", imageLight: image?.kind || "" });
      const bound: unknown[] = [instanceBuffer, uniformBuffer, scene.frame, scene.lights, scene.fog, scene.environment];
      // An absent second map takes the first: its light index matches no light.
      if (shadows) bound.splice(6, 0, shadows.uniforms, shadows.views[0] || shadows.views[1], shadows.views[1] || shadows.views[0], shadows.sampler);
      if (image) { bound[10] = image.view; bound[11] = image.sampler; }
      if (!entry.bindGroup || bound.some((buffer, index) => buffer !== entry.bound[index])) {
        entry.bound = bound;
        entry.bindGroup = gpu.createBindGroup({
          label: `${label}-render-bind-group`,
          layout: entry.pipeline.getBindGroupLayout(0),
          // Bindings 0 to 6 are buffers; views and samplers follow.
          entries: bound.flatMap((value, binding) => value === undefined ? [] : [{ binding, resource: binding <= 6 ? { buffer: value } : value }]),
        });
      }
      const pass = renderPass as RenderPassLike;
      pass.setPipeline(entry.pipeline);
      pass.setBindGroup(0, entry.bindGroup);
      pass.drawIndirect(indirectBuffer, 0);
    },
    stats(): FoliageStats {
      return {
        requestedBladeCount: settings.bladeCount,
        bladeCount,
        instanceCapacity: bladeCount,
        visibleInstances: null,
        frameCount,
        trampleStamps,
        trampleWriteIndex,
        disposed,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const buffer of [instanceBuffer, indirectBuffer, uniformBuffer, trampleBuffer, terrainBuffer]) buffer.destroy?.();
    },
  };
}
