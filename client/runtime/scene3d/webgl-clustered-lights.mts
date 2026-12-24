export type WebGLClusterGridSize = readonly [number, number, number];
export type WebGLClusterVector3 = readonly [number, number, number];
export type WebGLClusterLightType = "point" | "spot" | "directional";

export interface WebGLClusterLight {
  position: WebGLClusterVector3;
  color: WebGLClusterVector3;
  range?: number;
  intensity?: number;
  direction?: WebGLClusterVector3;
  type?: WebGLClusterLightType;
  innerCone?: number;
  outerCone?: number;
  castsShadow?: boolean;
  shadowPriority?: number;
}

export interface WebGLClusterBounds {
  min: WebGLClusterVector3;
  max: WebGLClusterVector3;
}

export interface WebGLClusterOptions {
  grid?: WebGLClusterGridSize;
  bounds?: WebGLClusterBounds;
  maxLights?: number;
  maxLightsPerCluster?: number;
  maxShadowLights?: number;
  maxClusterReferences?: number;
}

export interface WebGLClusteredLights {
  grid: WebGLClusterGridSize;
  bounds: WebGLClusterBounds;
  lights: WebGLClusterLight[];
  sourceIndices: number[];
  shadowSlots: number[];
  clusters: number[][];
  overflowCount: number;
  overflowClusters: number[];
  droppedLightCount: number;
}

export interface WebGLPackedClusterLights {
  /** Four RGBA32F texels per light: position/range, color/intensity, direction/type, cone/shadow/source. */
  lightData: Float32Array;
  /** One header texel per cluster, followed by tightly packed RGBA32F index texels. */
  clusterData: Float32Array;
  lightTextureWidth: 4;
  lightTextureHeight: number;
  clusterTextureWidth: 1;
  clusterTextureHeight: number;
  grid: WebGLClusterGridSize;
  lightCount: number;
  clusterCount: number;
  shadowCount: number;
}

export interface WebGLLightCapabilities {
  webgl2?: boolean;
  rgba32f?: boolean;
  maxTextureSize?: number;
}

const DEFAULT_GRID: WebGLClusterGridSize = [16, 9, 24];
const MAX_CLUSTER_CELLS = 262144;
const MAX_LIGHTS = 65536;
const MAX_CLUSTER_REFERENCES = 262144;
const TYPE_CODE: Record<WebGLClusterLightType, number> = { point: 0, spot: 1, directional: 2 };
const CODE_TYPE: WebGLClusterLightType[] = ["point", "spot", "directional"];

interface IndexedLight {
  light: WebGLClusterLight;
  sourceIndex: number;
  shadowPriority: number;
}

function validVector(value: WebGLClusterVector3 | undefined): value is WebGLClusterVector3 {
  return !!value && value.length >= 3 && Number.isFinite(value[0]) && Number.isFinite(value[1]) && Number.isFinite(value[2]);
}

function positiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}

function validLight(light: WebGLClusterLight): boolean {
  return validVector(light.position) && validVector(light.color) &&
    (light.range === undefined || (Number.isFinite(light.range) && light.range >= 0)) &&
    (light.intensity === undefined || Number.isFinite(light.intensity)) &&
    (light.direction === undefined || validVector(light.direction));
}

function normalizedLight(light: WebGLClusterLight): WebGLClusterLight {
  return {
    position: [light.position[0], light.position[1], light.position[2]],
    color: [light.color[0], light.color[1], light.color[2]],
    range: light.range ?? 0,
    intensity: light.intensity ?? 1,
    direction: light.direction ? [light.direction[0], light.direction[1], light.direction[2]] : [0, -1, 0],
    type: light.type ?? "point",
    innerCone: light.innerCone ?? 0,
    outerCone: light.outerCone ?? 0,
    castsShadow: light.castsShadow ?? false,
    shadowPriority: light.shadowPriority ?? 0,
  };
}

function chooseLights(lights: readonly WebGLClusterLight[], maxLights: number, maxShadowLights: number) {
  const valid: IndexedLight[] = [];
  for (let i = 0; i < lights.length; i++) {
    const light = lights[i];
    if (validLight(light)) {
      valid.push({ light: normalizedLight(light), sourceIndex: i,
        shadowPriority: Number.isFinite(light.shadowPriority) ? light.shadowPriority! : 0 });
    }
  }
  const shadowed = valid.filter(({ light }) => light.castsShadow)
    .sort((a, b) => b.shadowPriority - a.shadowPriority || a.sourceIndex - b.sourceIndex);
  const nonShadowed = valid.filter(({ light }) => !light.castsShadow);
  const selected = [...shadowed.slice(0, maxLights)];
  for (const candidate of nonShadowed) {
    if (selected.length >= maxLights) break;
    selected.push(candidate);
  }
  const shadowSlots = selected.map(({ light }, index) => light.castsShadow && index < maxShadowLights ? index : -1);
  return { selected, shadowSlots, droppedLightCount: Math.max(0, valid.length - selected.length) };
}

function resolveBounds(lights: readonly WebGLClusterLight[], bounds?: WebGLClusterBounds): WebGLClusterBounds {
  if (bounds) {
    if (!validVector(bounds.min) || !validVector(bounds.max) ||
      bounds.min.some((value, axis) => value >= bounds.max[axis])) {
      throw new RangeError("cluster bounds must have finite, increasing min/max coordinates");
    }
    return { min: [...bounds.min], max: [...bounds.max] };
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const light of lights) {
    const radius = light.type === "directional" ? 0 : Math.max(0, light.range ?? 0);
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], light.position[axis] - radius);
      max[axis] = Math.max(max[axis], light.position[axis] + radius);
    }
  }
  for (let axis = 0; axis < 3; axis++) {
    if (!Number.isFinite(min[axis])) { min[axis] = -1; max[axis] = 1; }
    else if (min[axis] === max[axis]) { min[axis] -= 0.5; max[axis] += 0.5; }
  }
  return { min: min as [number, number, number], max: max as [number, number, number] };
}

function axisCell(value: number, min: number, max: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.floor((value - min) / (max - min) * count)));
}

function flattenCell(x: number, y: number, z: number, grid: WebGLClusterGridSize): number {
  return x + grid[0] * (y + grid[1] * z);
}

/** Build a bounded 3D grid and assign each finite-radius light to intersecting cells. */
export function clusterWebGLLights(lights: readonly WebGLClusterLight[], options: WebGLClusterOptions = {}): WebGLClusteredLights {
  const grid = options.grid ?? DEFAULT_GRID;
  if (grid.length < 3 || grid.some((value) => !Number.isInteger(value) || value < 1)) {
    throw new RangeError("cluster grid dimensions must be positive integers");
  }
  const cellCount = grid[0] * grid[1] * grid[2];
  if (!Number.isSafeInteger(cellCount) || cellCount > MAX_CLUSTER_CELLS) {
    throw new RangeError(`cluster grid exceeds ${MAX_CLUSTER_CELLS} cells`);
  }
  const maxLights = positiveInteger(options.maxLights, MAX_LIGHTS, MAX_LIGHTS);
  const maxLightsPerCluster = positiveInteger(options.maxLightsPerCluster, maxLights, maxLights);
  const maxShadowLights = positiveInteger(options.maxShadowLights, 64, MAX_LIGHTS);
  const maxClusterReferences = positiveInteger(options.maxClusterReferences, MAX_CLUSTER_REFERENCES, MAX_CLUSTER_REFERENCES);
  const chosen = chooseLights(lights, maxLights, maxShadowLights);
  const selectedLights = chosen.selected.map(({ light }) => light);
  const sourceIndices = chosen.selected.map(({ sourceIndex }) => sourceIndex);
  const bounds = resolveBounds(selectedLights, options.bounds);
  const clusters = Array.from({ length: cellCount }, () => [] as number[]);
  const overflowClusters: number[] = [];
  const overflowClusterSet = new Set<number>();
  let overflowCount = 0;
  let referenceCount = 0;
  let processedLights = 0;
  const recordOverflow = (clusterIndex: number) => {
    overflowCount++;
    if (!overflowClusterSet.has(clusterIndex)) { overflowClusterSet.add(clusterIndex); overflowClusters.push(clusterIndex); }
  };

  assignment: for (let lightIndex = 0; lightIndex < selectedLights.length; lightIndex++) {
    if (referenceCount >= maxClusterReferences) { overflowCount++; break; }
    processedLights = lightIndex;
    const light = selectedLights[lightIndex];
    // A light without a range reaches every cluster, like a directional one.
    if (light.type === "directional" || !(light.range! > 0)) {
      for (let clusterIndex = 0; clusterIndex < cellCount; clusterIndex++) {
        if (clusters[clusterIndex].length < maxLightsPerCluster && referenceCount < maxClusterReferences) {
          clusters[clusterIndex].push(lightIndex);
          referenceCount++;
        } else {
          recordOverflow(clusterIndex);
          if (referenceCount >= maxClusterReferences) break assignment;
        }
      }
      processedLights = lightIndex + 1;
      continue;
    }
    const radius = Math.max(0, light.range ?? 0);
    const lo: number[] = [];
    const hi: number[] = [];
    let outside = false;
    for (let axis = 0; axis < 3; axis++) {
      const center = light.position[axis];
      const minimum = bounds.min[axis], maximum = bounds.max[axis];
      if (center + radius < minimum || center - radius > maximum) { outside = true; break; }
      lo[axis] = axisCell(center - radius, minimum, maximum, grid[axis]);
      hi[axis] = axisCell(center + radius, minimum, maximum, grid[axis]);
    }
    if (outside) continue;
    const radiusSquared = radius * radius;
    for (let z = lo[2]; z <= hi[2]; z++) {
      const cellMinZ = bounds.min[2] + (bounds.max[2] - bounds.min[2]) * z / grid[2];
      const cellMaxZ = bounds.min[2] + (bounds.max[2] - bounds.min[2]) * (z + 1) / grid[2];
      for (let y = lo[1]; y <= hi[1]; y++) {
        const cellMinY = bounds.min[1] + (bounds.max[1] - bounds.min[1]) * y / grid[1];
        const cellMaxY = bounds.min[1] + (bounds.max[1] - bounds.min[1]) * (y + 1) / grid[1];
        for (let x = lo[0]; x <= hi[0]; x++) {
          const cellMinX = bounds.min[0] + (bounds.max[0] - bounds.min[0]) * x / grid[0];
          const cellMaxX = bounds.min[0] + (bounds.max[0] - bounds.min[0]) * (x + 1) / grid[0];
          const dx = Math.max(cellMinX - light.position[0], 0, light.position[0] - cellMaxX);
          const dy = Math.max(cellMinY - light.position[1], 0, light.position[1] - cellMaxY);
          const dz = Math.max(cellMinZ - light.position[2], 0, light.position[2] - cellMaxZ);
          if (dx * dx + dy * dy + dz * dz > radiusSquared) continue;
          const clusterIndex = flattenCell(x, y, z, grid);
          if (clusters[clusterIndex].length < maxLightsPerCluster && referenceCount < maxClusterReferences) {
            clusters[clusterIndex].push(lightIndex);
            referenceCount++;
          } else {
            recordOverflow(clusterIndex);
            if (referenceCount >= maxClusterReferences) break assignment;
          }
        }
      }
    }
    processedLights = lightIndex + 1;
  }

  return { grid: [grid[0], grid[1], grid[2]], bounds, lights: selectedLights, sourceIndices,
    shadowSlots: chosen.shadowSlots, clusters, overflowCount, overflowClusters,
    droppedLightCount: chosen.droppedLightCount + Math.max(0, selectedLights.length - processedLights) };
}

/** Pack lights and variable-length cell index lists into RGBA32F-compatible texel rows. */
export function packWebGLClusteredLights(clustered: WebGLClusteredLights): WebGLPackedClusterLights {
  const lightData = new Float32Array(clustered.lights.length * 16);
  let shadowCount = 0;
  for (let i = 0; i < clustered.lights.length; i++) {
    const light = clustered.lights[i];
    const base = i * 16;
    lightData.set([light.position[0], light.position[1], light.position[2], light.range ?? 0], base);
    lightData.set([light.color[0], light.color[1], light.color[2], light.intensity ?? 1], base + 4);
    lightData.set([...(light.direction ?? [0, -1, 0]), TYPE_CODE[light.type ?? "point"]], base + 8);
    const shadowSlot = clustered.shadowSlots[i];
    if (shadowSlot >= 0) shadowCount++;
    lightData.set([light.innerCone ?? 0, light.outerCone ?? 0, shadowSlot, clustered.sourceIndices[i]], base + 12);
  }
  const clusterCount = clustered.clusters.length;
  const offsets = new Uint32Array(clusterCount);
  let indexCount = 0;
  for (let i = 0; i < clusterCount; i++) { offsets[i] = indexCount; indexCount += clustered.clusters[i].length; }
  const indexTexelCount = Math.ceil(indexCount / 4);
  const clusterData = new Float32Array((clusterCount + indexTexelCount) * 4);
  for (let i = 0; i < clusterCount; i++) {
    const list = clustered.clusters[i];
    const header = i * 4;
    clusterData[header] = offsets[i];
    clusterData[header + 1] = list.length;
    for (let j = 0; j < list.length; j++) {
      const scalarIndex = offsets[i] + j;
      clusterData[(clusterCount + Math.floor(scalarIndex / 4)) * 4 + scalarIndex % 4] = list[j];
    }
  }
  return { lightData, clusterData, lightTextureWidth: 4, lightTextureHeight: clustered.lights.length,
    clusterTextureWidth: 1, clusterTextureHeight: clusterCount + indexTexelCount, grid: clustered.grid,
    lightCount: clustered.lights.length, clusterCount, shadowCount };
}

/** Decode the four-texel light records; useful for validation and CPU-side round trips. */
export function unpackWebGLLights(packed: WebGLPackedClusterLights): WebGLClusterLight[] {
  const result: WebGLClusterLight[] = [];
  for (let i = 0; i < packed.lightCount; i++) {
    const base = i * 16;
    const typeCode = Math.round(packed.lightData[base + 11]);
    const light: WebGLClusterLight = {
      position: [packed.lightData[base], packed.lightData[base + 1], packed.lightData[base + 2]],
      range: packed.lightData[base + 3],
      color: [packed.lightData[base + 4], packed.lightData[base + 5], packed.lightData[base + 6]],
      intensity: packed.lightData[base + 7],
      direction: [packed.lightData[base + 8], packed.lightData[base + 9], packed.lightData[base + 10]],
      type: CODE_TYPE[typeCode] ?? "point",
      innerCone: packed.lightData[base + 12],
      outerCone: packed.lightData[base + 13],
      castsShadow: packed.lightData[base + 14] >= 0,
      shadowPriority: 0,
    };
    result.push(light);
  }
  return result;
}

/** Read one cluster's packed indices without exposing the RGBA32F storage details. */
export function unpackWebGLClusterIndices(packed: WebGLPackedClusterLights, clusterIndex: number): number[] {
  if (!Number.isInteger(clusterIndex) || clusterIndex < 0 || clusterIndex >= packed.clusterCount) return [];
  const header = clusterIndex * 4;
  const offset = Math.max(0, Math.floor(packed.clusterData[header]));
  const count = Math.max(0, Math.floor(packed.clusterData[header + 1]));
  const available = Math.max(0, (packed.clusterTextureHeight - packed.clusterCount) * 4 - offset);
  const safeCount = Math.min(count, available);
  const indices: number[] = [];
  for (let i = 0; i < safeCount; i++) {
    const scalarIndex = offset + i;
    const row = packed.clusterCount + Math.floor(scalarIndex / 4);
    const component = scalarIndex % 4;
    const lightIndex = packed.clusterData[row * 4 + component];
    if (Number.isInteger(lightIndex) && lightIndex >= 0 && lightIndex < packed.lightCount) indices.push(lightIndex);
  }
  return indices;
}

/** GLSL ES 3.00 fetch helpers for the packed light and cluster textures. */
export function generateWebGLClusteredLightingGLSL(): string {
  return `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_sceneLightData;
uniform highp sampler2D u_sceneClusterData;
uniform ivec3 u_sceneClusterGrid;

int sceneClusterId(ivec3 cell) {
  ivec3 c = clamp(cell, ivec3(0), u_sceneClusterGrid - ivec3(1));
  return c.x + u_sceneClusterGrid.x * (c.y + u_sceneClusterGrid.y * c.z);
}
vec4 sceneLightTexel(int lightIndex, int field) {
  return texelFetch(u_sceneLightData, ivec2(field, lightIndex), 0);
}
vec4 sceneClusterHeader(int clusterId) {
  return texelFetch(u_sceneClusterData, ivec2(0, clusterId), 0);
}
int sceneClusterLightCount(int clusterId) {
  return int(sceneClusterHeader(clusterId).y + 0.5);
}
int sceneClusterLightIndex(int clusterId, int ordinal) {
  vec4 header = sceneClusterHeader(clusterId);
  int count = int(header.y + 0.5);
  if (ordinal < 0 || ordinal >= count) return -1;
  int scalarIndex = int(header.x + 0.5) + ordinal;
  int row = u_sceneClusterGrid.x * u_sceneClusterGrid.y * u_sceneClusterGrid.z + scalarIndex / 4;
  vec4 packedIndices = texelFetch(u_sceneClusterData, ivec2(0, row), 0);
  return int(packedIndices[scalarIndex - (scalarIndex / 4) * 4] + 0.5);
}
vec4 sceneLightPositionRange(int lightIndex) { return sceneLightTexel(lightIndex, 0); }
vec4 sceneLightColorIntensity(int lightIndex) { return sceneLightTexel(lightIndex, 1); }
vec4 sceneLightDirectionType(int lightIndex) { return sceneLightTexel(lightIndex, 2); }
vec4 sceneLightShadowParams(int lightIndex) { return sceneLightTexel(lightIndex, 3); }
`;
}

/** Return a shadow-prioritized copy of the historical eight-light uniform list. */
export function createLegacyWebGLLightFallback(lights: readonly WebGLClusterLight[], limit = 8): WebGLClusterLight[] {
  const capacity = positiveInteger(limit, 8, MAX_LIGHTS);
  const { selected } = chooseLights(lights, capacity, 0);
  return selected.map(({ light }) => light);
}

export function supportsWebGLClusteredLighting(capabilities: WebGLLightCapabilities = {}): boolean {
  return capabilities.webgl2 !== false && capabilities.rgba32f !== false &&
    (capabilities.maxTextureSize === undefined || capabilities.maxTextureSize >= 4);
}

export type PreparedWebGLLighting =
  | { mode: "clustered"; clustered: WebGLClusteredLights; packed: WebGLPackedClusterLights }
  | { mode: "legacy"; lights: WebGLClusterLight[]; droppedLightCount: number };

/** Select the data-texture path when available, otherwise safely retain the legacy eight-light path. */
export function prepareWebGLLighting(
  lights: readonly WebGLClusterLight[],
  options: WebGLClusterOptions & { capabilities?: WebGLLightCapabilities; forceLegacy?: boolean } = {},
): PreparedWebGLLighting {
  if (options.forceLegacy || !supportsWebGLClusteredLighting(options.capabilities)) {
    const selected = createLegacyWebGLLightFallback(lights);
    const validCount = lights.filter(validLight).length;
    return { mode: "legacy", lights: selected, droppedLightCount: Math.max(0, validCount - selected.length) };
  }
  const clustered = clusterWebGLLights(lights, options);
  return { mode: "clustered", clustered, packed: packWebGLClusteredLights(clustered) };
}
