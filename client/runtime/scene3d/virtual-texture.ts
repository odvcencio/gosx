import { ResidentPages } from "./residency.ts";

export interface VirtualTextureOptions {
  /** Width in texels, equal to tileSize times a power of two. */
  size: number;
  tileSize: number;
  /** Total GPU allocation, including every page-table mip. */
  cacheBytes: number;
  load: (mip: number, x: number, y: number, signal: AbortSignal) => Promise<Uint8Array>;
  maxInFlight?: number;
  onReady?: () => void;
  onError?: (id: number, error: unknown) => void;
}

export const virtualTextureWGSL = `
fn virtualTextureFeedbackId(mip: u32, tile: vec2u) -> u32 {
  return ((mip & 255u) << 24u) | ((tile.y & 4095u) << 12u) | (tile.x & 4095u);
}
fn virtualTextureSample(pageTable: texture_2d<u32>, tiles: texture_2d_array<f32>, samp: sampler, uv: vec2f, mip: u32) -> vec4f {
  var level = min(mip, textureNumLevels(pageTable) - 1u);
  let dims0 = textureDimensions(pageTable, level);
  var tile = vec2u(clamp(uv, vec2f(0.0), vec2f(0.999999)) * vec2f(dims0));
  var slot = 0u;
  loop {
    let dims = textureDimensions(pageTable, level);
    tile = min(tile, dims - vec2u(1u));
    slot = textureLoad(pageTable, vec2i(tile), i32(level)).x;
    if (slot != 0u || level == textureNumLevels(pageTable) - 1u) { break; }
    level = level + 1u;
    tile = tile / 2u;
  }
  let dims = textureDimensions(pageTable, level);
  if (slot == 0u) { return vec4f(0.0); }
  let local = fract(clamp(uv, vec2f(0.0), vec2f(0.999999)) * vec2f(dims));
  let td = vec2f(textureDimensions(tiles).xy);
  let pixel = clamp(local * td, vec2f(0.5), td - vec2f(0.5));
  return textureSampleLevel(tiles, samp, pixel / td, i32(slot - 1u), 0.0);
}`;
type Tile = { id: number; layer: number };
const tileMip = (key: number) => key >>> 24;
const tileX = (key: number) => key & 4095;
const tileY = (key: number) => (key >>> 12) & 4095;

function virtualTextureLayout(device: any, options: VirtualTextureOptions) {
  const { size, tileSize, cacheBytes, load, maxInFlight = 4 } = options;
  const side = size / tileSize;
  const limit = device.limits?.maxTextureDimension2D ?? 8192;
  if (![size, tileSize, cacheBytes, maxInFlight, side].every(n => Number.isSafeInteger(n) && n > 0) ||
      side > Math.min(4096, limit) || tileSize > limit || (side & (side - 1)) !== 0) {
    throw new RangeError("Expected a square power-of-two tile grid within the device limits");
  }
  const lastMip = Math.log2(side);
  const root = lastMip << 24;
  const tileBytes = 4 * tileSize * tileSize;
  const pages = (4 * side * side - 1) / 3;
  const tableBytes = pages * 4;
  const layers = Math.min(device.limits?.maxTextureArrayLayers ?? 256, pages,
    Math.floor((cacheBytes - tableBytes) / tileBytes));
  if (layers < 1) throw new RangeError("Budget cannot fit the page table and root tile");
  if (typeof load !== "function") throw new TypeError("Expected a virtual tile loader");
  return { side, lastMip, root, tileBytes, tableBytes, layers, tileSize, load, maxInFlight };
}

export function createVirtualTexture(device: any, options: VirtualTextureOptions) {
  const { side, lastMip, root, tileBytes, tableBytes, layers, tileSize, load, maxInFlight } =
    virtualTextureLayout(device, options);

  // TEXTURE_BINDING | COPY_DST. The R32 table stores layer+1, leaving zero for a miss.
  const table = device.createTexture({ label: "gosx-vt-pages", size: [side, side, 1],
    mipLevelCount: lastMip + 1, format: "r32uint", usage: 6 });
  let atlas: any, pageTable: any, tiles: any;
  try {
    atlas = device.createTexture({ label: "gosx-vt-tiles", size: [tileSize, tileSize, layers],
      format: "rgba8unorm", usage: 6 });
    pageTable = table.createView({ dimension: "2d" });
    tiles = atlas.createView({ dimension: "2d-array" });
  } catch (error) {
    atlas?.destroy(); table.destroy(); throw error;
  }

  let dead = false, scheduled = false, wanted = [root];
  const free = Array.from({ length: layers }, (_, i) => layers - i - 1);
  const waiting = new Set<() => void>();
  const entry = new Uint32Array(1);
  const write = (id: number, value: number) => {
    entry[0] = value;
    device.queue.writeTexture({ texture: table, mipLevel: tileMip(id), origin: [tileX(id),tileY(id),0] },
      entry, {}, [1,1,1]);
  };
  const settle = () => { for (const done of waiting) done(); waiting.clear(); };
  function pump() {
    scheduled = false;
    if (dead) return;
    cache.frame(wanted, () => tileBytes);
    const s = cache.stats();
    if (!scheduled && !s.active && !s.pendingBytes) settle();
  }
  function ready() {
    if (dead || scheduled) return;
    scheduled = true;
    queueMicrotask(pump);
  }
  const cache = new ResidentPages<Tile>({
    maxResidentBytes: layers * tileBytes, maxUploadBytesPerFrame: layers * tileBytes,
    maxConcurrentLoads: maxInFlight, maxRequestsPerFrame: maxInFlight,
    async load(id, signal) {
      const bytes = await load(tileMip(id), tileX(id), tileY(id), signal);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== tileBytes) throw new RangeError("Expected one RGBA8 tile");
      return bytes.buffer instanceof ArrayBuffer && !bytes.byteOffset && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer : new Uint8Array(bytes).buffer;
    },
    upload(id, data) {
      const layer = free.pop();
      if (layer === undefined) throw new Error("Missing physical tile slot");
      try {
        device.queue.writeTexture({ texture: atlas, origin: [0, 0, layer] }, data,
          { bytesPerRow: tileSize * 4 }, [tileSize, tileSize, 1]);
        write(id, layer + 1);
      } catch (error) { free.push(layer); throw error; }
      if (options.onReady) queueMicrotask(() => { if (!dead) options.onReady?.(); });
      return { id, layer };
    },
    dispose(tile) {
      // Invalidate first, before queue writes can overwrite any visible layer.
      if (!dead) write(tile.id, 0);
      free.push(tile.layer);
    },
    onChange: ready,
    onError(id, error) { ready(); options.onError?.(id, error); },
  });
  pump();
  return {
    pageTable, tiles,
    /** Ordered by importance. Feedback is a complete snapshot of visible pages. */
    feedback(ids: Uint32Array) {
      if (dead) return;
      const request = new Set<number>([root]);
      for (const id of ids) {
        if (request.size === layers) break;
        const mip = tileMip(id);
        if (mip <= lastMip && tileX(id) < (side >>> mip) && tileY(id) < (side >>> mip)) request.add(id);
      }
      // Spend spare capacity on coarser substitutes. The root can never be evicted.
      for (const id of request) {
        if (request.size === layers) break;
        if (id !== root) request.add(((tileMip(id) + 1) << 24) | ((tileY(id) >>> 1) << 12) | (tileX(id) >>> 1));
      }
      wanted = Array.from(request);
      for (const id of wanted) cache.retry(id);
      pump();
    },
    async idle() {
      if (dead) return;
      const s = cache.stats();
      if (scheduled || s.active || s.pendingBytes) await new Promise<void>(done => waiting.add(done));
    },
    stats() {
      const s = cache.stats();
      return { resident: layers - free.length, capacity: layers, inFlight: s.active,
        bytes: tableBytes + layers * tileBytes, tableBytes, evictions: s.evictions,
        uploaded: s.uploadedBytes, failed: s.failed };
    },
    destroy() {
      if (dead) return;
      dead = true; cache.destroy(); table.destroy(); atlas.destroy(); settle();
    },
  };
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_virtual_texture_api = { create: createVirtualTexture, wgsl: virtualTextureWGSL };
}
