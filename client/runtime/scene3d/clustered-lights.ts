// CPU binning for the built-in WebGPU PBR view. The chunk owns scratch arrays;
// renderer-private resources and device handles stay in the renderer.
const SCENE_CLUSTER_SLICES = 24;
const SCENE_CLUSTER_HEADER = 8;
const SCENE_CLUSTER_MAX_REFERENCES = 262144;
const SCENE_CLUSTER_INDEX_BITS = 16;
const SCENE_CLUSTER_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const SCENE_CLUSTER_VOLUME_FLOATS = 7;

type SceneClusterGrid = {
  width: number; height: number; tile: number; columns: number; rows: number;
  cells: number; near: number; far: number; scale: number; orthographic: boolean;
};

type SceneClusterResult = {
  reason: string;
  data?: Uint32Array; words?: number; cells?: number; references?: number; max?: number;
  fallback?: Uint16Array;
  buildMS?: number;
};

type SceneClusterLight = {
  x: number; y: number; depth: number; radiusSquared: number; padding: number;
  axis: Float64Array; cosineSquared: number; sine: number;
};

function sceneClusterSlice(depth: number, grid: SceneClusterGrid) {
  const distance = Math.max(depth, grid.near);
  const step = grid.orthographic ? distance - grid.near : Math.log2(distance / grid.near);
  return Math.min(SCENE_CLUSTER_SLICES - 1, Math.max(0, Math.floor(step * grid.scale)));
}

function sceneClusterSpotOffsets(out: Float64Array, view: Float32Array, lights: Float32Array, offset: number,
    range: number, padding: number, local: SceneClusterLight) {
  const angle = lights[offset + 15];
  if (!(angle > 0 && angle < Math.PI / 2)) return false;
  // WGSL permits a cosine error of 2^-11 in this interval. Leave additional
  // room for the float32 normalizations and dot product in spotConeAttenuation.
  const cosine = Math.cos(angle) - .001;
  if (!(cosine > 0)) return false;
  const dx = lights[offset + 4], dy = lights[offset + 5], dz = lights[offset + 6];
  const lengthSquared = dx * dx + dy * dy + dz * dz;
  if (!(lengthSquared > 1e-8 && lengthSquared < 1e8)) return false;
  const inverseLength = 1 / Math.sqrt(lengthSquared);
  const sine = Math.sqrt(1 - cosine * cosine);
  const radius = range + padding;

  // Project the spherical sector onto each view axis, using -Z for depth.
  // The extremum is either the range sphere on that axis, the cone rim at
  // full range, or the apex when every ray points away from the axis.
  for (let i = 0; i < 3; i++) {
    const x = view[i], y = view[i + 4], z = view[i + 8];
    const axisSquared = x * x + y * y + z * z;
    const axis = Math.sqrt(axisSquared);
    const dot = (x * dx + y * dy + z * dz) * inverseLength * (i === 2 ? -1 : 1);
    local.axis[i] = dot;
    const rim = sine * Math.sqrt(Math.max(0, axisSquared - dot * dot));
    const front = dot >= cosine * axis ? axis : Math.max(0, dot * cosine + rim);
    const back = -dot >= cosine * axis ? axis : Math.max(0, -dot * cosine + rim);
    out[i * 2] = Math.min(radius, range * back + padding);
    out[i * 2 + 1] = Math.min(radius, range * front + padding);
  }
  const viewLength = Math.hypot(local.axis[0], local.axis[1], local.axis[2]);
  if (viewLength > 0) {
    for (let i = 0; i < 3; i++) local.axis[i] /= viewLength;
    local.cosineSquared = cosine * cosine;
    local.sine = sine;
  }
  return true;
}

function sceneClusterExtent(out: Int32Array, grid: SceneClusterGrid, view: Float32Array, projection: Float32Array,
    lights: Float32Array, offset: number, spot: Float64Array, local: SceneClusterLight) {
  const type = lights[offset + 3], range = lights[offset + 11];
  out[0] = out[2] = out[4] = 0;
  out[1] = grid.columns - 1; out[3] = grid.rows - 1; out[5] = SCENE_CLUSTER_SLICES - 1;
  local.radiusSquared = local.cosineSquared = 0;
  const px = lights[offset], py = lights[offset + 1], pz = lights[offset + 2];
  if ((type !== 2 && type !== 3) || !(range > 0) || !Number.isFinite(range + px + py + pz)) {
    return;
  }

  const x = view[0] * px + view[4] * py + view[8] * pz + view[12];
  const y = view[1] * px + view[5] * py + view[9] * pz + view[13];
  const depth = -(view[2] * px + view[6] * py + view[10] * pz + view[14]);
  // Include a margin for the float32 transforms and slice boundaries on GPU.
  const margin = Math.abs(px) + Math.abs(py) + Math.abs(pz) + Math.abs(x) + Math.abs(y) + Math.abs(depth);
  const padding = 1e-5 * (1 + range + margin);
  const radius = range + padding;
  local.x = x; local.y = y; local.depth = depth;
  local.radiusSquared = radius * radius;
  local.padding = padding;
  const tightSpot = type === 3 && sceneClusterSpotOffsets(spot, view, lights, offset, range, padding, local);
  const minDepth = depth - (tightSpot ? spot[4] : radius);
  const maxDepth = depth + (tightSpot ? spot[5] : radius);
  const near = Math.max(grid.near, minDepth), far = Math.min(grid.far, maxDepth);
  if (far < near) { out[0] = -1; return; }
  out[4] = sceneClusterSlice(near, grid);
  out[5] = sceneClusterSlice(far, grid);

  if (grid.orthographic || tightSpot || minDepth > grid.near) {
    const loX = (x - (tightSpot ? spot[0] : radius)) * projection[0];
    const hiX = (x + (tightSpot ? spot[1] : radius)) * projection[0];
    const loY = (y - (tightSpot ? spot[2] : radius)) * projection[5];
    const hiY = (y + (tightSpot ? spot[3] : radius)) * projection[5];
    // Project the view-space bounding box. Its independent depth interval
    // overestimates coverage. Even when the box crosses the camera plane,
    // the clipped positive depth interval bounds all visible fragments.
    const x0 = grid.orthographic ? loX + projection[12] : loX / (loX < 0 ? near : far) - projection[8];
    const x1 = grid.orthographic ? hiX + projection[12] : hiX / (hiX > 0 ? near : far) - projection[8];
    const y0 = grid.orthographic ? loY + projection[13] : loY / (loY < 0 ? near : far) - projection[9];
    const y1 = grid.orthographic ? hiY + projection[13] : hiY / (hiY > 0 ? near : far) - projection[9];
    // The renderer applies a subpixel TAA jitter after binning.
    const tile = grid.tile;
    const left = Math.floor(((x0 * .5 + .5) * grid.width - 2) / tile);
    const right = Math.floor(((x1 * .5 + .5) * grid.width + 2) / tile);
    const top = Math.floor(((.5 - y1 * .5) * grid.height - 2) / tile);
    const bottom = Math.floor(((.5 - y0 * .5) * grid.height + 2) / tile);
    if (right < 0 || left >= grid.columns || bottom < 0 || top >= grid.rows) { out[0] = -1; return; }
    out[0] = Math.max(0, left); out[1] = Math.min(grid.columns - 1, right);
    out[2] = Math.max(0, top); out[3] = Math.min(grid.rows - 1, bottom);
  }
}

function sceneClusterDepth(grid: SceneClusterGrid, slice: number) {
  if (grid.orthographic) return grid.near + slice / grid.scale;
  return grid.near * 2 ** (slice / grid.scale);
}

function sceneClusterSlab(volumes: Float64Array, base: number, grid: SceneClusterGrid, projection: Float32Array, z0: number, z1: number) {
  const p0 = grid.orthographic ? 1 : z0, p1 = grid.orthographic ? 1 : z1;
  const xShift = grid.orthographic ? -projection[12] : projection[8];
  const yShift = grid.orthographic ? -projection[13] : projection[9];
  const centerZ = (z0 + z1) * .5, halfZ = (z1 - z0) * .5;
  for (let row = 0; row < grid.rows; row++) {
    const top = row * grid.tile - 2, bottom = Math.min((row + 1) * grid.tile, grid.height) + 2;
    const sy0 = (1 - 2 * bottom / grid.height + yShift) / projection[5];
    const sy1 = (1 - 2 * top / grid.height + yShift) / projection[5];
    const y0 = Math.min(sy0 * p0, sy0 * p1), y1 = Math.max(sy1 * p0, sy1 * p1);
    const centerY = (y0 + y1) * .5, halfY = (y1 - y0) * .5;
    for (let col = 0; col < grid.columns; col++) {
      const left = col * grid.tile - 2, right = Math.min((col + 1) * grid.tile, grid.width) + 2;
      const sx0 = (2 * left / grid.width - 1 + xShift) / projection[0];
      const sx1 = (2 * right / grid.width - 1 + xShift) / projection[0];
      const x0 = Math.min(sx0 * p0, sx0 * p1), x1 = Math.max(sx1 * p0, sx1 * p1);
      const halfX = (x1 - x0) * .5;
      volumes[base] = (x0 + x1) * .5; volumes[base + 1] = centerY; volumes[base + 2] = centerZ;
      volumes[base + 3] = halfX; volumes[base + 4] = halfY; volumes[base + 5] = halfZ;
      volumes[base + 6] = Math.sqrt(halfX * halfX + halfY * halfY + halfZ * halfZ);
      base += SCENE_CLUSTER_VOLUME_FLOATS;
    }
  }
}

function sceneClusterVolumes(volumes: Float64Array, grid: SceneClusterGrid, projection: Float32Array) {
  const slabStride = grid.columns * grid.rows * SCENE_CLUSTER_VOLUME_FLOATS;
  for (let z = 0; z < SCENE_CLUSTER_SLICES; z++) {
    const near = z === 0 ? grid.near : sceneClusterDepth(grid, z);
    const far = z + 1 === SCENE_CLUSTER_SLICES ? grid.far : sceneClusterDepth(grid, z + 1);
    // Expand boundaries to cover float32 depth transforms and log2 in WGSL.
    const z0 = Math.max(0, near - 1e-4 * (1 + near));
    const z1 = far + 1e-4 * (1 + far);
    sceneClusterSlab(volumes, z * slabStride, grid, projection, z0, z1);
  }
}

function sceneClusterOutsideCone(light: SceneClusterLight, radius: number, x: number, axialYZ: number, squaredYZ: number) {
  // A widened cone is inside every tangent half-space. The one facing the
  // cell center can exclude the whole sphere enclosing the cell. Test the
  // nonnegative radial term squared to avoid a square root per candidate.
  const axis = x * light.axis[0] + axialYZ;
  const reach = radius + light.padding + light.sine * axis;
  const radialSquared = Math.max(0, x * x + squaredYZ - axis * axis);
  return reach < 0 || light.cosineSquared * radialSquared > reach * reach;
}

function sceneClusterLocalRow(cursors: Uint32Array, accepted: Uint16Array, refs: number, first: number, last: number,
    volumes: Float64Array, light: SceneClusterLight) {
  let base = first * SCENE_CLUSTER_VOLUME_FLOATS;
  // Every cell in this row shares its Y and depth intervals.
  const y = volumes[base + 1] - light.y, z = volumes[base + 2] - light.depth;
  const dy = Math.max(0, Math.abs(y) - volumes[base + 4]);
  const dz = Math.max(0, Math.abs(z) - volumes[base + 5]);
  const remaining = light.radiusSquared - dy * dy - dz * dz;
  if (remaining < 0) return refs;
  const axialYZ = y * light.axis[1] + z * light.axis[2], squaredYZ = y * y + z * z;
  const spot = light.cosineSquared > 0;
  for (let cell = first; cell <= last; cell++, base += SCENE_CLUSTER_VOLUME_FLOATS) {
    const x = volumes[base] - light.x;
    const dx = Math.max(0, Math.abs(x) - volumes[base + 3]);
    if (dx * dx > remaining || (spot && sceneClusterOutsideCone(light, volumes[base + 6], x, axialYZ, squaredYZ))) continue;
    accepted[refs++] = cell;
    cursors[cell]++;
  }
  return refs;
}

function sceneClusterGlobalRow(cursors: Uint32Array, accepted: Uint16Array, refs: number, first: number, last: number) {
  for (let cell = first; cell <= last; cell++) {
    accepted[refs++] = cell;
    cursors[cell]++;
  }
  return refs;
}

function sceneClusterCount(cursors: Uint32Array, accepted: Uint16Array, refs: number, bounds: Int32Array, grid: SceneClusterGrid,
    volumes: Float64Array, light: SceneClusterLight) {
  if (bounds[0] < 0) return refs;
  const columns = grid.columns, plane = columns * grid.rows, finite = light.radiusSquared > 0;
  for (let z = bounds[4]; z <= bounds[5]; z++) {
    for (let y = bounds[2]; y <= bounds[3]; y++) {
      const row = z * plane + y * columns, first = row + bounds[0], last = row + bounds[1];
      refs = finite ? sceneClusterLocalRow(cursors, accepted, refs, first, last, volumes, light)
        : sceneClusterGlobalRow(cursors, accepted, refs, first, last);
      if (refs > SCENE_CLUSTER_MAX_REFERENCES) return refs;
    }
  }
  return refs;
}

function sceneClusterFill(cursors: Uint32Array, indices: Uint16Array, accepted: Uint16Array, ends: Uint32Array, ranked: { index: number; importance: number }[], count: number) {
  let ref = 0;
  for (let rank = 0; rank < count; rank++) for (; ref < ends[rank]; ref++) indices[cursors[accepted[ref]]++] = ranked[rank].index;
}

function sceneClusterSame(a: Float32Array, b: Float32Array, count: number) {
  for (let i = 0; i < count; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sceneClusterLayout(width: number, height: number, camera: { near: number; far: number }, projection: Float32Array): SceneClusterGrid | null {
  const near = Math.fround(camera.near), far = Math.fround(camera.far);
  if (!(near > 0 && far > near) || !Number.isFinite(far) || !(projection[0] > 0 && projection[5] > 0) ||
      (projection[11] !== 0 && projection[11] !== -1)) return null;
  const tile = Math.max(32, Math.ceil(Math.max(width, height) / 16));
  const columns = Math.ceil(width / tile), rows = Math.ceil(height / tile);
  const cells = columns * rows * SCENE_CLUSTER_SLICES, orthographic = projection[11] === 0;
  const scale = Math.fround(SCENE_CLUSTER_SLICES / (orthographic ? far - near : Math.log2(far / near)));
  return { width, height, tile, columns, rows, cells, near, far, scale, orthographic };
}

function createSceneClusteredLights(indexBits: number) {
  // A renderer with a different layout can keep the full forward light loop.
  if (indexBits !== SCENE_CLUSTER_INDEX_BITS || !SCENE_CLUSTER_LITTLE_ENDIAN) return () => ({ reason: "grid-layout" });
  let result: SceneClusterResult = { reason: "empty" };
  let cursors = new Uint32Array(0), words = new Uint32Array(0), ends = new Uint32Array(0);
  let volumes = new Float64Array(0), accepted = new Uint16Array(0);
  let indices = new Uint16Array(words.buffer);
  const bounds = new Int32Array(6), spot = new Float64Array(6);
  const light = { x: 0, y: 0, depth: 0, radiusSquared: 0, padding: 0, axis: new Float64Array(3), cosineSquared: 0, sine: 0 };
  let previousLights = new Float32Array(0), previousView = new Float32Array(16), previousProjection = new Float32Array(16);
  let previousKey = "", previousLayout = "";
  return function build(width: number, height: number, camera: { near: number; far: number },
      view: Float32Array, projection: Float32Array, lights: Float32Array, count: number, stride: number): SceneClusterResult {
    const grid = sceneClusterLayout(width, height, camera, projection);
    if (!grid) return { reason: "camera" };
    if (count < 16) return { reason: "light-count" };
    if (count > 2 ** SCENE_CLUSTER_INDEX_BITS) return { reason: "light-index-limit" };
    const { near, far, columns, rows, cells, tile, scale, orthographic } = grid;
    const layout = width + ":" + height + ":" + near + ":" + far;
    const key = layout + ":" + count + ":" + stride;
    const sameLayout = layout === previousLayout && sceneClusterSame(projection, previousProjection, 16);
    if (key === previousKey && sameLayout && sceneClusterSame(view, previousView, 16) &&
        sceneClusterSame(lights, previousLights, count * stride)) return result;
    const start = performance.now();
    previousKey = key;
    previousView.set(view);
    if (previousLights.length < count * stride) previousLights = new Float32Array(count * stride);
    previousLights.set(lights.subarray(0, count * stride));

    if (!sameLayout) {
      if (volumes.length < cells * SCENE_CLUSTER_VOLUME_FLOATS) volumes = new Float64Array(cells * SCENE_CLUSTER_VOLUME_FLOATS);
      sceneClusterVolumes(volumes, grid, projection);
      previousLayout = layout;
      previousProjection.set(projection);
    }
    if (cursors.length < cells) cursors = new Uint32Array(cells);
    if (ends.length < count) ends = new Uint32Array(count);
    const cellCapacity = Math.min(cells * count, SCENE_CLUSTER_MAX_REFERENCES) + columns;
    if (accepted.length < cellCapacity) accepted = new Uint16Array(cellCapacity);
    const ranked = Array.from({ length: count }, (_, index) => {
      const offset = index * stride, power = Math.max(0, lights[offset + 7]) * Math.max(0, lights[offset + 8], lights[offset + 9], lights[offset + 10]);
      return { index, importance: power * Math.max(0, lights[offset + 11]) ** 2 };
    }).sort((a, b) => b.importance - a.importance || a.index - b.index);
    cursors.fill(0, 0, cells);
    let references = 0, firstFallback = count;
    for (let rank = 0; rank < count; rank++) {
      const i = ranked[rank].index, before = references;
      sceneClusterExtent(bounds, grid, view, projection, lights, i * stride, spot, light);
      references = sceneClusterCount(cursors, accepted, references, bounds, grid, volumes, light);
      if (references > SCENE_CLUSTER_MAX_REFERENCES) {
        // Discard the partial light so no cluster contains a truncated set.
        for (let ref = before; ref < references; ref++) cursors[accepted[ref]]--;
        references = before;
        firstFallback = rank;
        break;
      }
      ends[rank] = references;
    }
    const reason = firstFallback < count ? "reference-budget" : references > cells * count * .75 ? "dense" : "";
    if (reason === "dense") return result = { reason, buildMS: performance.now() - start };
    const fallback = new Uint16Array(count - firstFallback); for (let i = firstFallback; i < count; i++) fallback[i - firstFallback] = ranked[i].index;
    let offset = 2 * (SCENE_CLUSTER_HEADER + cells + 1), max = 0, length = Math.ceil((offset + references) / 2);
    if (words.length < length) { words = new Uint32Array(2 ** Math.ceil(Math.log2(length))); indices = new Uint16Array(words.buffer); }
    words.set([columns, rows, tile, orthographic ? 1 : 0, SCENE_CLUSTER_SLICES]);
    const floats = new Float32Array(words.buffer, 5 * 4, 2);
    floats[0] = near; floats[1] = scale;
    for (let cell = 0; cell < cells; cell++) {
      const size = cursors[cell]; max = Math.max(max, size); words[SCENE_CLUSTER_HEADER + cell] = offset;
      cursors[cell] = offset; offset += size;
    }
    words[SCENE_CLUSTER_HEADER + cells] = offset;
    sceneClusterFill(cursors, indices, accepted, ends, ranked, firstFallback);
    if (offset & 1) indices[offset] = 0;
    return result = { reason, data: words, words: length, cells, references, max, fallback, buildMS: performance.now() - start };
  };
}

window.__gosx_scene3d_clustered_lights_api = { indexBits: SCENE_CLUSTER_INDEX_BITS, create: createSceneClusteredLights };
