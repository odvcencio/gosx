// WebGL2 VAO cache, std140 Frame/Material UBO pool, and indexed/multi-draw batching.
// Uses global script scope (no ES module import/export) to match scene3d chunk bundling.

const SCENE_WEBGL_INVALID_BLOCK_INDEX = 0xffffffff;
const SCENE_WEBGL_FRAME_UBO_BINDING = 0;
const SCENE_WEBGL_MATERIAL_UBO_BINDING = 1;
const SCENE_WEBGL_LIGHTS_UBO_BINDING = 2;
const SCENE_WEBGL_FRAME_UBO_BYTES = 320;
const SCENE_WEBGL_MATERIAL_UBO_BYTES = 192;
const SCENE_WEBGL_LIGHTS_UBO_BYTES = 656;
const SCENE_WEBGL_DEFAULT_VAO_LIMIT = 1024;
const SCENE_WEBGL_IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

interface SceneWebGLVAOAttributeSpec {
  location: number;
  buffer: object | null;
  size: number;
  type?: number;
  normalized?: boolean;
  stride?: number;
  offset?: number;
  divisor?: number;
  integer?: boolean;
  byteLength?: number;
}

interface SceneWebGLVAOBufferMeta {
  id: number;
  generation: number;
  byteLength: number;
}

interface SceneWebGLVAORecord {
  key: string;
  vao: object;
  buffers: object[];
  generations: number[];
}

interface SceneWebGLVAOCache {
  maxEntries: number;
  nextBufferId: number;
  nextProgramId: number;
  disposed: boolean;
  contextEpoch: number;
  boundVAO: object | null;
  bufferMeta: WeakMap<object, SceneWebGLVAOBufferMeta>;
  programIds: WeakMap<object, number>;
  bufferToKeys: Map<object, Set<string>>;
  entries: Map<string, SceneWebGLVAORecord>;
  stats: {
    hits: number;
    misses: number;
    invalidations: number;
    evictions: number;
    disposals: number;
  };
}

interface SceneWebGLUBOSlot {
  name: string;
  bindingPoint: number;
  buffer: object;
  byteLength: number;
  hash: number;
  initialized: boolean;
  snapshot: Uint32Array;
}

interface SceneWebGLUBOPool {
  slots: Map<string, SceneWebGLUBOSlot>;
  boundRanges: Map<number, { buffer: object; offset: number; size: number }>;
  programBlockCache: WeakMap<object, Record<string, number>>;
  programBindings: WeakMap<object, Record<string, number>>;
  uboFrame?: SceneWebGLUBOSlot | null;
  uboMaterial?: SceneWebGLUBOSlot | null;
  uboLights?: SceneWebGLUBOSlot | null;
  stats: {
    uploads: number;
    skippedUploads: number;
    bytesUploaded: number;
    bindRangeCalls: number;
    skippedBindRanges: number;
    blockBindings: number;
  };
}

interface SceneWebGLStd140Scratch {
  buffer: ArrayBuffer;
  f32: Float32Array;
  u32: Uint32Array;
}

interface SceneWebGLMultiDrawScratch {
  counts: Int32Array;
  offsets: Int32Array;
  instanceCounts: Int32Array;
  capacity: number;
}

interface SceneWebGLTurboState {
  gl: any;
  vaoCache: SceneWebGLVAOCache;
  uboPool: SceneWebGLUBOPool;
  activeProgram: object | null;
  multiDrawChecked: boolean;
  multiDrawExt: any;
  multiDrawScratch: SceneWebGLMultiDrawScratch;
  frameScratch: SceneWebGLStd140Scratch;
  materialScratch: SceneWebGLStd140Scratch;
  lightsScratch: SceneWebGLStd140Scratch;
  viewProjScratch: Float32Array;
  stats: {
    multiDrawCalls: number;
    multiDrawBatchedItems: number;
    fallbackDrawCalls: number;
    indexedDraws: number;
    instancedDraws: number;
  };
}

const sceneWebGLTurboStates: WeakMap<object, SceneWebGLTurboState> = new WeakMap();

function sceneWebGLTurboNum(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function sceneWebGLTurboClamp01(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function sceneWebGLTurboSRGBToLinear(value: number): number {
  if (typeof scenePBRSRGBChannelToLinear === "function") return scenePBRSRGBChannelToLinear(value);
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

function sceneWebGLTurboColorRGBA(color: unknown, fallback: number[]): number[] {
  if (typeof sceneColorRGBA === "function") return sceneColorRGBA(color, fallback);
  if (Array.isArray(color) && color.length >= 3) {
    return [
      sceneWebGLTurboNum(color[0], fallback[0]),
      sceneWebGLTurboNum(color[1], fallback[1]),
      sceneWebGLTurboNum(color[2], fallback[2]),
      sceneWebGLTurboNum(color[3], fallback[3] ?? 1),
    ];
  }
  return fallback;
}

function sceneWebGLCreateStd140Scratch(byteLength: number): SceneWebGLStd140Scratch {
  const aligned = sceneWebGLStd140Align(Math.max(16, byteLength), 16);
  const buffer = new ArrayBuffer(aligned);
  return {
    buffer,
    f32: new Float32Array(buffer),
    u32: new Uint32Array(buffer),
  };
}

function sceneWebGLCreateTurboState(gl: any): SceneWebGLTurboState {
  return {
    gl,
    vaoCache: sceneWebGLCreateVAOCache(SCENE_WEBGL_DEFAULT_VAO_LIMIT),
    uboPool: sceneWebGLCreateUBOPool(),
    activeProgram: null,
    multiDrawChecked: false,
    multiDrawExt: null,
    multiDrawScratch: {
      counts: new Int32Array(16),
      offsets: new Int32Array(16),
      instanceCounts: new Int32Array(16),
      capacity: 16,
    },
    frameScratch: sceneWebGLCreateStd140Scratch(SCENE_WEBGL_FRAME_UBO_BYTES),
    materialScratch: sceneWebGLCreateStd140Scratch(SCENE_WEBGL_MATERIAL_UBO_BYTES),
    lightsScratch: sceneWebGLCreateStd140Scratch(SCENE_WEBGL_LIGHTS_UBO_BYTES),
    viewProjScratch: new Float32Array(16),
    stats: {
      multiDrawCalls: 0,
      multiDrawBatchedItems: 0,
      fallbackDrawCalls: 0,
      indexedDraws: 0,
      instancedDraws: 0,
    },
  };
}

function sceneWebGLGetTurboState(gl: any): SceneWebGLTurboState | null {
  if (!gl || typeof gl !== "object") return null;
  let state = sceneWebGLTurboStates.get(gl);
  if (!state) {
    state = sceneWebGLCreateTurboState(gl);
    sceneWebGLTurboStates.set(gl, state);
  }
  return state;
}

function sceneWebGLDisposeTurboState(gl: any): void {
  if (!gl || typeof gl !== "object") return;
  const state = sceneWebGLTurboStates.get(gl);
  if (!state) return;
  sceneWebGLDisposeVAOCache(gl, state.vaoCache);
  sceneWebGLDisposeUBOPool(gl, state.uboPool);
  sceneWebGLTurboStates.delete(gl);
}

// --- VAO Cache ---

function sceneWebGLCreateVAOCache(maxEntries = SCENE_WEBGL_DEFAULT_VAO_LIMIT): SceneWebGLVAOCache {
  return {
    maxEntries: Math.max(1, Math.floor(maxEntries)),
    nextBufferId: 1,
    nextProgramId: 1,
    disposed: false,
    contextEpoch: 1,
    boundVAO: null,
    bufferMeta: new WeakMap(),
    programIds: new WeakMap(),
    bufferToKeys: new Map(),
    entries: new Map(),
    stats: {
      hits: 0,
      misses: 0,
      invalidations: 0,
      evictions: 0,
      disposals: 0,
    },
  };
}

function sceneWebGLVAOProgramId(cache: SceneWebGLVAOCache, program: object | null | undefined): number {
  if (!program || typeof program !== "object") return 0;
  let id = cache.programIds.get(program);
  if (!id) {
    id = cache.nextProgramId++;
    cache.programIds.set(program, id);
  }
  return id;
}

function sceneWebGLVAOBufferMeta(
  cache: SceneWebGLVAOCache,
  buffer: object,
  byteLength?: number
): SceneWebGLVAOBufferMeta {
  let meta = cache.bufferMeta.get(buffer);
  const size = typeof byteLength === "number" && byteLength >= 0 ? byteLength : -1;
  if (!meta) {
    meta = { id: cache.nextBufferId++, generation: 1, byteLength: size };
    cache.bufferMeta.set(buffer, meta);
  } else if (size >= 0 && meta.byteLength >= 0 && meta.byteLength !== size) {
    meta.byteLength = size;
    meta.generation += 1;
  } else if (size >= 0 && meta.byteLength < 0) {
    meta.byteLength = size;
  }
  return meta;
}

function sceneWebGLSortAttributes(attrs: SceneWebGLVAOAttributeSpec[]): SceneWebGLVAOAttributeSpec[] {
  const valid: SceneWebGLVAOAttributeSpec[] = [];
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (attr && attr.buffer && Number.isFinite(attr.location) && attr.location >= 0) {
      valid.push(attr);
    }
  }
  valid.sort((a: SceneWebGLVAOAttributeSpec, b: SceneWebGLVAOAttributeSpec) => a.location - b.location);
  return valid;
}

function sceneWebGLBuildVAOKey(
  cache: SceneWebGLVAOCache,
  sortedAttrs: SceneWebGLVAOAttributeSpec[],
  indexBuffer: object | null,
  indexByteLength?: number,
  program?: object | null
): { key: string; buffers: object[]; generations: number[] } {
  const parts: string[] = [];
  const buffers: object[] = [];
  const generations: number[] = [];
  if (program) {
    parts.push("P:" + sceneWebGLVAOProgramId(cache, program));
  }
  for (let i = 0; i < sortedAttrs.length; i++) {
    const attr = sortedAttrs[i];
    const buf = attr.buffer as object;
    const meta = sceneWebGLVAOBufferMeta(cache, buf, attr.byteLength);
    buffers.push(buf);
    generations.push(meta.generation);
    const type = attr.type !== undefined ? attr.type : 5126;
    const norm = attr.normalized ? 1 : 0;
    const stride = attr.stride || 0;
    const offset = attr.offset || 0;
    const divisor = attr.divisor || 0;
    const isInt = attr.integer ? 1 : 0;
    parts.push(
      attr.location + ":" + meta.id + ":" + meta.generation + ":" + meta.byteLength +
      ":" + attr.size + ":" + type + ":" + norm + ":" + stride + ":" + offset + ":" + divisor + ":" + isInt
    );
  }
  if (indexBuffer) {
    const idxMeta = sceneWebGLVAOBufferMeta(cache, indexBuffer, indexByteLength);
    buffers.push(indexBuffer);
    generations.push(idxMeta.generation);
    parts.push("I:" + idxMeta.id + ":" + idxMeta.generation + ":" + idxMeta.byteLength);
  } else {
    parts.push("I:0");
  }
  return { key: parts.join("|"), buffers, generations };
}

function sceneWebGLDetachVAORecord(gl: any, cache: SceneWebGLVAOCache, key: string, record: SceneWebGLVAORecord): void {
  cache.entries.delete(key);
  for (let i = 0; i < record.buffers.length; i++) {
    const set = cache.bufferToKeys.get(record.buffers[i]);
    if (set) {
      set.delete(key);
      if (set.size === 0) cache.bufferToKeys.delete(record.buffers[i]);
    }
  }
  if (cache.boundVAO === record.vao) cache.boundVAO = null;
  if (gl && typeof gl.deleteVertexArray === "function") {
    gl.deleteVertexArray(record.vao);
  }
}

function sceneWebGLCheckBufferResizes(
  gl: any,
  cache: SceneWebGLVAOCache,
  attrs: SceneWebGLVAOAttributeSpec[],
  indexBuffer: object | null,
  indexByteLength?: number
): void {
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (!attr || !attr.buffer || typeof attr.byteLength !== "number" || attr.byteLength < 0) continue;
    const meta = cache.bufferMeta.get(attr.buffer);
    if (meta && meta.byteLength >= 0 && meta.byteLength !== attr.byteLength) {
      sceneWebGLInvalidateVAOBuffer(gl, cache, attr.buffer, attr.byteLength);
    }
  }
  if (indexBuffer && typeof indexByteLength === "number" && indexByteLength >= 0) {
    const idxMeta = cache.bufferMeta.get(indexBuffer);
    if (idxMeta && idxMeta.byteLength >= 0 && idxMeta.byteLength !== indexByteLength) {
      sceneWebGLInvalidateVAOBuffer(gl, cache, indexBuffer, indexByteLength);
    }
  }
}

function sceneWebGLHandleVAOContextLost(cache: SceneWebGLVAOCache): void {
  cache.entries.clear();
  cache.bufferToKeys.clear();
  cache.boundVAO = null;
  cache.contextEpoch += 1;
}

function sceneWebGLConfigureVAOAttributes(
  gl: any,
  sortedAttrs: SceneWebGLVAOAttributeSpec[],
  indexBuffer: object | null
): void {
  if (indexBuffer) {
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  }
  for (let i = 0; i < sortedAttrs.length; i++) {
    const attr = sortedAttrs[i];
    gl.bindBuffer(gl.ARRAY_BUFFER, attr.buffer);
    gl.enableVertexAttribArray(attr.location);
    const type = attr.type !== undefined ? attr.type : gl.FLOAT;
    const stride = attr.stride || 0;
    const offset = attr.offset || 0;
    if (attr.integer && typeof gl.vertexAttribIPointer === "function") {
      gl.vertexAttribIPointer(attr.location, attr.size, type, stride, offset);
    } else {
      gl.vertexAttribPointer(attr.location, attr.size, type, Boolean(attr.normalized), stride, offset);
    }
    if (typeof gl.vertexAttribDivisor === "function") {
      gl.vertexAttribDivisor(attr.location, attr.divisor || 0);
    }
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

function sceneWebGLAcquireVAO(
  gl: any,
  cache: SceneWebGLVAOCache,
  attributes: SceneWebGLVAOAttributeSpec[],
  indexBuffer: object | null = null,
  indexByteLength?: number,
  forceBind = false,
  program: object | null = null
): { vao: object; key: string; hit: boolean } | null {
  if (!gl || !cache || cache.disposed || typeof gl.createVertexArray !== "function") return null;
  if (typeof gl.isContextLost === "function" && gl.isContextLost()) {
    sceneWebGLHandleVAOContextLost(cache);
    return null;
  }
  const sorted = sceneWebGLSortAttributes(attributes || []);
  sceneWebGLCheckBufferResizes(gl, cache, sorted, indexBuffer, indexByteLength);
  const built = sceneWebGLBuildVAOKey(cache, sorted, indexBuffer, indexByteLength, program);
  const existing = cache.entries.get(built.key);
  if (existing) {
    cache.entries.delete(built.key);
    cache.entries.set(built.key, existing);
    cache.stats.hits += 1;
    if (forceBind || cache.boundVAO !== existing.vao) {
      gl.bindVertexArray(existing.vao);
      cache.boundVAO = existing.vao;
    }
    return { vao: existing.vao, key: built.key, hit: true };
  }
  if (cache.entries.size >= cache.maxEntries) {
    const oldest = cache.entries.entries().next().value as [string, SceneWebGLVAORecord] | undefined;
    if (oldest) {
      sceneWebGLDetachVAORecord(gl, cache, oldest[0], oldest[1]);
      cache.stats.evictions += 1;
    }
  }
  const vao = gl.createVertexArray();
  if (!vao) return null;
  gl.bindVertexArray(vao);
  cache.boundVAO = vao;
  sceneWebGLConfigureVAOAttributes(gl, sorted, indexBuffer);
  const record: SceneWebGLVAORecord = {
    key: built.key,
    vao,
    buffers: built.buffers,
    generations: built.generations,
  };
  cache.entries.set(built.key, record);
  for (let i = 0; i < built.buffers.length; i++) {
    const buf = built.buffers[i];
    let set = cache.bufferToKeys.get(buf);
    if (!set) {
      set = new Set();
      cache.bufferToKeys.set(buf, set);
    }
    set.add(built.key);
  }
  cache.stats.misses += 1;
  return { vao, key: built.key, hit: false };
}

function sceneWebGLInvalidateVAOBuffer(
  gl: any,
  cache: SceneWebGLVAOCache,
  buffer: object | null,
  newByteLength?: number
): number {
  if (!cache || !buffer) return 0;
  const meta = cache.bufferMeta.get(buffer);
  if (meta) {
    meta.generation += 1;
    if (typeof newByteLength === "number" && newByteLength >= 0) {
      meta.byteLength = newByteLength;
    }
  }
  const keys = cache.bufferToKeys.get(buffer);
  if (!keys || keys.size === 0) return 0;
  const list = Array.from(keys);
  let removed = 0;
  for (let i = 0; i < list.length; i++) {
    const record = cache.entries.get(list[i]);
    if (!record) continue;
    sceneWebGLDetachVAORecord(gl, cache, list[i], record);
    cache.stats.invalidations += 1;
    removed += 1;
  }
  return removed;
}

function sceneWebGLResetVAOBinding(gl: any, cache: SceneWebGLVAOCache): void {
  if (!cache) return;
  if (gl && typeof gl.bindVertexArray === "function" && cache.boundVAO !== null) {
    gl.bindVertexArray(null);
  }
  cache.boundVAO = null;
}

function sceneWebGLDisposeVAOCache(gl: any, cache: SceneWebGLVAOCache): void {
  if (!cache || cache.disposed) return;
  for (const [key, record] of Array.from(cache.entries.entries())) {
    sceneWebGLDetachVAORecord(gl, cache, key, record);
  }
  cache.entries.clear();
  cache.bufferToKeys.clear();
  sceneWebGLResetVAOBinding(gl, cache);
  cache.disposed = true;
  cache.stats.disposals += 1;
}

function sceneWebGLInvalidateContextVAOBuffer(gl: any, buffer: object | null, byteLength?: number): number {
  if (!gl || !buffer) return 0;
  const state = sceneWebGLTurboStates.get(gl);
  if (!state) return 0;
  return sceneWebGLInvalidateVAOBuffer(gl, state.vaoCache, buffer, byteLength);
}

// --- std140 Layout & Packing ---

function sceneWebGLStd140Align(offset: number, alignment: number): number {
  const align = Math.max(1, alignment);
  const rem = offset % align;
  return rem === 0 ? offset : offset + (align - rem);
}

function sceneWebGLStd140TypeMetrics(kind: string): { size: number; align: number; components: number; isUint: boolean } {
  switch (kind) {
    case "float": return { size: 4, align: 4, components: 1, isUint: false };
    case "int":
    case "uint":
    case "bool": return { size: 4, align: 4, components: 1, isUint: true };
    case "vec2": return { size: 8, align: 8, components: 2, isUint: false };
    case "ivec2":
    case "uvec2": return { size: 8, align: 8, components: 2, isUint: true };
    case "vec3": return { size: 12, align: 16, components: 3, isUint: false };
    case "ivec3":
    case "uvec3": return { size: 12, align: 16, components: 3, isUint: true };
    case "vec4": return { size: 16, align: 16, components: 4, isUint: false };
    case "ivec4":
    case "uvec4": return { size: 16, align: 16, components: 4, isUint: true };
    case "mat3": return { size: 48, align: 16, components: 9, isUint: false };
    case "mat4": return { size: 64, align: 16, components: 16, isUint: false };
    default: return { size: 16, align: 16, components: 4, isUint: false };
  }
}

interface SceneWebGLStd140Field {
  name: string;
  type: string;
  count?: number;
}

interface SceneWebGLStd140FieldLayout {
  name: string;
  type: string;
  offset: number;
  size: number;
  stride: number;
  count: number;
  components: number;
  isUint: boolean;
}

interface SceneWebGLStd140BlockLayout {
  byteLength: number;
  fields: SceneWebGLStd140FieldLayout[];
  offsets: Record<string, SceneWebGLStd140FieldLayout>;
}

function sceneWebGLComputeStd140Layout(fields: SceneWebGLStd140Field[]): SceneWebGLStd140BlockLayout {
  const entries: SceneWebGLStd140FieldLayout[] = [];
  const offsets: Record<string, SceneWebGLStd140FieldLayout> = Object.create(null);
  let cursor = 0;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const metrics = sceneWebGLStd140TypeMetrics(field.type);
    const count = field.count && field.count > 1 ? Math.floor(field.count) : 1;
    const isArray = field.count !== undefined && field.count > 0;
    const align = isArray ? Math.max(16, metrics.align) : metrics.align;
    const stride = isArray ? sceneWebGLStd140Align(metrics.size, 16) : metrics.size;
    cursor = sceneWebGLStd140Align(cursor, align);
    const entry: SceneWebGLStd140FieldLayout = {
      name: field.name,
      type: field.type,
      offset: cursor,
      size: metrics.size,
      stride,
      count,
      components: metrics.components,
      isUint: metrics.isUint,
    };
    entries.push(entry);
    offsets[field.name] = entry;
    cursor += count * stride;
    if (isArray) {
      cursor = sceneWebGLStd140Align(cursor, 16);
    }
  }
  return {
    byteLength: sceneWebGLStd140Align(cursor, 16),
    fields: entries,
    offsets,
  };
}

function sceneWebGLWriteStd140Mat3(f32: Float32Array, word: number, val: any): void {
  for (let col = 0; col < 3; col++) {
    const colWord = word + col * 4;
    for (let row = 0; row < 3; row++) {
      const def = col === row ? 1 : 0;
      f32[colWord + row] = val ? sceneWebGLTurboNum(val[col * 3 + row], def) : def;
    }
    f32[colWord + 3] = 0;
  }
}

function sceneWebGLWriteStd140Element(
  f32: Float32Array,
  u32: Uint32Array,
  entry: SceneWebGLStd140FieldLayout,
  byteOffset: number,
  val: any
): void {
  const word = byteOffset >>> 2;
  if (entry.type === "mat3") {
    sceneWebGLWriteStd140Mat3(f32, word, val);
    return;
  }
  if (entry.components === 1) {
    if (entry.isUint) u32[word] = typeof val === "boolean" ? (val ? 1 : 0) : (Number(val) >>> 0);
    else f32[word] = sceneWebGLTurboNum(val, 0);
    return;
  }
  for (let c = 0; c < entry.components; c++) {
    const elem = val && val[c] !== undefined ? val[c] : 0;
    if (entry.isUint) u32[word + c] = typeof elem === "boolean" ? (elem ? 1 : 0) : (Number(elem) >>> 0);
    else f32[word + c] = sceneWebGLTurboNum(elem, 0);
  }
}

function sceneWebGLPackStd140Block(
  layout: SceneWebGLStd140BlockLayout,
  values: Record<string, any>,
  scratch?: SceneWebGLStd140Scratch
): SceneWebGLStd140Scratch {
  const target = scratch && scratch.buffer.byteLength >= layout.byteLength
    ? scratch
    : sceneWebGLCreateStd140Scratch(layout.byteLength);
  target.u32.fill(0, 0, layout.byteLength >>> 2);
  for (let i = 0; i < layout.fields.length; i++) {
    const entry = layout.fields[i];
    const raw = values ? values[entry.name] : undefined;
    if (entry.count === 1) {
      sceneWebGLWriteStd140Element(target.f32, target.u32, entry, entry.offset, raw);
    } else {
      for (let k = 0; k < entry.count; k++) {
        const item = Array.isArray(raw) ? raw[k] : undefined;
        sceneWebGLWriteStd140Element(target.f32, target.u32, entry, entry.offset + k * entry.stride, item);
      }
    }
  }
  return target;
}

function sceneWebGLPackVec3Scalar(f32: Float32Array, word: number, rgba: number[], scalar: number): void {
  f32[word] = sceneWebGLTurboNum(rgba[0], 0);
  f32[word + 1] = sceneWebGLTurboNum(rgba[1], 0);
  f32[word + 2] = sceneWebGLTurboNum(rgba[2], 0);
  f32[word + 3] = sceneWebGLTurboNum(scalar, 0);
}

function sceneWebGLPackMat4Into(f32: Float32Array, word: number, mat: Float32Array | number[] | null | undefined): void {
  const src = mat && mat.length >= 16 ? mat : SCENE_WEBGL_IDENTITY_MAT4;
  for (let i = 0; i < 16; i++) {
    f32[word + i] = sceneWebGLTurboNum(src[i], SCENE_WEBGL_IDENTITY_MAT4[i]);
  }
}

function sceneWebGLMultiplyMat4(out: Float32Array, a: Float32Array | number[], b: Float32Array | number[]): Float32Array {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

interface SceneWebGLFrameUBOInput {
  viewMatrix?: Float32Array | number[] | null;
  projectionMatrix?: Float32Array | number[] | null;
  viewProjectionMatrix?: Float32Array | number[] | null;
  cameraPosition?: { x?: number; y?: number; z?: number } | number[] | null;
  environment?: any;
  linear?: boolean;
  lightCount?: number;
  hasEnvMap?: boolean;
  hasIBL?: boolean;
  envMapMaxLod?: number;
  iblRadianceMaxLod?: number;
  frameFlags?: number;
}

function sceneWebGLWriteFrameCamera(f32: Float32Array, cam: any, exposure: number): void {
  if (Array.isArray(cam)) {
    f32[48] = sceneWebGLTurboNum(cam[0], 0);
    f32[49] = sceneWebGLTurboNum(cam[1], 0);
    f32[50] = sceneWebGLTurboNum(cam[2], 0);
  } else if (cam && typeof cam === "object") {
    f32[48] = sceneWebGLTurboNum(cam.x, 0);
    f32[49] = sceneWebGLTurboNum(cam.y, 0);
    f32[50] = sceneWebGLTurboNum(cam.z, 0);
  } else {
    f32[48] = 0; f32[49] = 0; f32[50] = 0;
  }
  f32[51] = Math.max(0, exposure);
}

function sceneWebGLWriteFrameFlags(
  u32: Uint32Array,
  input: SceneWebGLFrameUBOInput,
  env: any,
  fogDensity: number
): void {
  const lightModel = String(env.lightModel || "").trim().toLowerCase() === "physical" ? 1 : 0;
  const toneStr = String(env.toneMapping || "").trim().toLowerCase();
  const toneMode = toneStr === "aces" ? 1 : toneStr === "reinhard" ? 2 : toneStr === "hejl" ? 3 : 0;
  u32[72] = Math.max(0, Math.min(8, Math.floor(sceneWebGLTurboNum(input.lightCount, 0)))) >>> 0;
  u32[73] = lightModel >>> 0;
  u32[74] = toneMode >>> 0;
  u32[75] = input.linear ? 1 : 0;
  u32[76] = fogDensity > 0 ? 1 : 0;
  u32[77] = input.hasEnvMap ? 1 : 0;
  u32[78] = input.hasIBL ? 1 : 0;
  u32[79] = (input.frameFlags ? input.frameFlags : 0) >>> 0;
}

function sceneWebGLPackStd140FrameUBO(
  scratch: SceneWebGLStd140Scratch,
  input: SceneWebGLFrameUBOInput,
  vpScratch?: Float32Array
): SceneWebGLStd140Scratch {
  const f32 = scratch.f32;
  const u32 = scratch.u32;
  const opts = input || {};
  const env = opts.environment || {};
  const view = opts.viewMatrix && opts.viewMatrix.length >= 16 ? opts.viewMatrix : SCENE_WEBGL_IDENTITY_MAT4;
  const proj = opts.projectionMatrix && opts.projectionMatrix.length >= 16 ? opts.projectionMatrix : SCENE_WEBGL_IDENTITY_MAT4;
  const vp = opts.viewProjectionMatrix && opts.viewProjectionMatrix.length >= 16
    ? opts.viewProjectionMatrix
    : sceneWebGLMultiplyMat4(vpScratch || new Float32Array(16), proj, view);
  sceneWebGLPackMat4Into(f32, 0, view);
  sceneWebGLPackMat4Into(f32, 16, proj);
  sceneWebGLPackMat4Into(f32, 32, vp);
  sceneWebGLWriteFrameCamera(f32, opts.cameraPosition, sceneWebGLTurboNum(env.exposure, 1));
  sceneWebGLPackVec3Scalar(f32, 52, sceneWebGLTurboColorRGBA(env.ambientColor, [1, 1, 1, 1]), sceneWebGLTurboNum(env.ambientIntensity, 0));
  sceneWebGLPackVec3Scalar(f32, 56, sceneWebGLTurboColorRGBA(env.skyColor, [0.88, 0.94, 1, 1]), sceneWebGLTurboNum(env.skyIntensity, 0));
  sceneWebGLPackVec3Scalar(f32, 60, sceneWebGLTurboColorRGBA(env.groundColor, [0.12, 0.16, 0.22, 1]), sceneWebGLTurboNum(env.groundIntensity, 0));
  const fogDensity = Math.max(0, sceneWebGLTurboNum(env.fogDensity, 0));
  sceneWebGLPackVec3Scalar(f32, 64, sceneWebGLTurboColorRGBA(env.fogColor, [0.5, 0.5, 0.5, 1]), fogDensity);
  f32[68] = Math.max(0, sceneWebGLTurboNum(env.envIntensity, 1));
  f32[69] = sceneWebGLTurboNum(env.envRotation, 0);
  f32[70] = Math.max(0, sceneWebGLTurboNum(opts.envMapMaxLod, 0));
  f32[71] = Math.max(0, sceneWebGLTurboNum(opts.iblRadianceMaxLod, 0));
  sceneWebGLWriteFrameFlags(u32, opts, env, fogDensity);
  return scratch;
}

function sceneWebGLResolveMaterialAlphaCutoff(mat: any): number {
  const raw = typeof sceneNormalizeMaterialAlphaCutoff === "function"
    ? sceneNormalizeMaterialAlphaCutoff(mat.alphaCutoff, null)
    : (typeof mat.alphaCutoff === "number" && Number.isFinite(mat.alphaCutoff) && mat.alphaCutoff >= 0 ? mat.alphaCutoff : null);
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw <= 1 ? Math.fround(raw) : 2;
  }
  const pass = mat.renderPass || mat.blendMode;
  return pass === "alpha" || pass === "additive" ? -2 : -1;
}

function sceneWebGLMaterialTextureMask(mat: any): number {
  let mask = 0;
  const keys = ["texture", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "occlusionMap", "specularIntensityMap", "specularColorMap"];
  for (let i = 0; i < keys.length; i++) {
    if (mat[keys[i]]) mask |= 1 << i;
  }
  return mask >>> 0;
}

function sceneWebGLPackStd140MaterialUBO(
  scratch: SceneWebGLStd140Scratch,
  material: any,
  materialIndex = 0,
  textureMask?: number
): SceneWebGLStd140Scratch {
  const f32 = scratch.f32;
  const u32 = scratch.u32;
  const mat = material || {};
  const albedoRGBA = sceneWebGLTurboColorRGBA(mat.color, [0.8, 0.8, 0.8, 1]);
  f32[0] = sceneWebGLTurboSRGBToLinear(albedoRGBA[0]);
  f32[1] = sceneWebGLTurboSRGBToLinear(albedoRGBA[1]);
  f32[2] = sceneWebGLTurboSRGBToLinear(albedoRGBA[2]);
  f32[3] = sceneWebGLTurboNum(mat.roughness, 0.5);

  const emissive = typeof scenePBREmissiveColor === "function" ? scenePBREmissiveColor(mat) : [0, 0, 0];
  sceneWebGLPackVec3Scalar(f32, 4, emissive, sceneWebGLTurboNum(mat.metalness, 0));

  const specFactors = typeof scenePBRSpecularFactors === "function"
    ? scenePBRSpecularFactors(mat)
    : { f0: [0.04, 0.04, 0.04], f90: 1 };
  sceneWebGLPackVec3Scalar(f32, 8, specFactors.f0, sceneWebGLTurboNum(specFactors.f90, 1));

  const specLogs = typeof scenePBRSpecularColorLogs === "function"
    ? scenePBRSpecularColorLogs(mat)
    : [-4.643856, -4.643856, -4.643856];
  sceneWebGLPackVec3Scalar(f32, 12, specLogs, sceneWebGLTurboNum(mat.emissive, 0));

  const sheenColor = sceneWebGLTurboColorRGBA(mat.sheenColor, [1, 1, 1, 1]);
  sceneWebGLPackVec3Scalar(f32, 16, sheenColor, sceneWebGLTurboClamp01(mat.sheen));

  const rimColor = typeof scenePBRRimColor === "function" ? scenePBRRimColor(mat) : [1, 1, 1];
  sceneWebGLPackVec3Scalar(f32, 20, rimColor, Math.max(0.0001, sceneWebGLTurboNum(mat.rimPower, 2)));

  f32[24] = sceneWebGLTurboClamp01(mat.clearcoat);
  f32[25] = sceneWebGLTurboClamp01(mat.clearcoatRoughness);
  f32[26] = sceneWebGLTurboNum(mat.clearcoatNormalScale, 1);
  f32[27] = sceneWebGLTurboClamp01(mat.sheenRoughness);

  f32[28] = sceneWebGLTurboClamp01(mat.transmission);
  f32[29] = sceneWebGLTurboClamp01(mat.iridescence);
  f32[30] = Math.max(1, sceneWebGLTurboNum(mat.iridescenceIOR, 1.3));
  f32[31] = sceneWebGLTurboNum(mat.iridescenceThicknessMin, 100);

  f32[32] = sceneWebGLTurboNum(mat.iridescenceThicknessMax, 400);
  f32[33] = Math.max(-1, Math.min(1, sceneWebGLTurboNum(mat.anisotropy, 0)));
  f32[34] = sceneWebGLTurboNum(mat.anisotropyRotation, 0);
  f32[35] = sceneWebGLTurboNum(mat.normalScale, 1);

  const uvScale = mat.normalUVScale;
  const specAA = mat.specularAA || {};
  f32[36] = uvScale ? sceneWebGLTurboNum(uvScale[0], 1) : 1;
  f32[37] = uvScale ? sceneWebGLTurboNum(uvScale[1], 1) : 1;
  f32[38] = sceneWebGLTurboClamp01(specAA.variance);
  f32[39] = sceneWebGLTurboClamp01(specAA.threshold);

  f32[40] = sceneWebGLTurboClamp01(mat.occlusionStrength !== undefined ? mat.occlusionStrength : 1);
  f32[41] = Math.max(0, sceneWebGLTurboNum(mat.rimStrength, 0));
  f32[42] = sceneWebGLTurboClamp01(mat.opacity !== undefined ? mat.opacity : 1);
  f32[43] = sceneWebGLResolveMaterialAlphaCutoff(mat);

  const hasEmissive = typeof scenePBRHasEmissiveColor === "function" ? scenePBRHasEmissiveColor(mat) : Boolean(mat.emissiveColor);
  const resolvedTexMask = typeof textureMask === "number" ? (textureMask >>> 0) : sceneWebGLMaterialTextureMask(mat);
  const flags = (mat.unlit ? 1 : 0) | (hasEmissive ? 2 : 0) | ((resolvedTexMask & 0xff) << 3);
  u32[44] = flags >>> 0;
  u32[45] = (sceneWebGLTurboNum(mat.lobeMapMask, 0) >>> 0);
  u32[46] = Math.max(0, Math.floor(sceneWebGLTurboNum(materialIndex, 0))) >>> 0;
  u32[47] = 0;
  return scratch;
}

// --- Dirty-Hash / Change-Skip UBO Pool ---

function sceneWebGLHashU32Words(words: Uint32Array, count: number): number {
  let h = 2166136261;
  for (let i = 0; i < count; i++) {
    h = Math.imul((h ^ words[i]) >>> 0, 16777619) >>> 0;
  }
  return h >>> 0;
}

function sceneWebGLWordsEqual(a: Uint32Array, b: Uint32Array, count: number): boolean {
  for (let i = 0; i < count; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sceneWebGLCreateUBOPool(): SceneWebGLUBOPool {
  return {
    slots: new Map(),
    boundRanges: new Map(),
    programBlockCache: new WeakMap(),
    programBindings: new WeakMap(),
    uboFrame: null,
    uboMaterial: null,
    uboLights: null,
    stats: {
      uploads: 0,
      skippedUploads: 0,
      bytesUploaded: 0,
      bindRangeCalls: 0,
      skippedBindRanges: 0,
      blockBindings: 0,
    },
  };
}

function sceneWebGLBindUBORange(
  gl: any,
  pool: SceneWebGLUBOPool,
  bindingPoint: number,
  buffer: object,
  offset: number,
  size: number
): void {
  const prev = pool.boundRanges.get(bindingPoint);
  if (prev && prev.buffer === buffer && prev.offset === offset && prev.size === size) {
    pool.stats.skippedBindRanges += 1;
    return;
  }
  if (typeof gl.bindBufferRange === "function") {
    gl.bindBufferRange(gl.UNIFORM_BUFFER, bindingPoint, buffer, offset, size);
    pool.boundRanges.set(bindingPoint, { buffer, offset, size });
    pool.stats.bindRangeCalls += 1;
  }
}

function sceneWebGLBindProgramUBO(
  gl: any,
  pool: SceneWebGLUBOPool,
  program: object | null,
  blockName: string,
  bindingPoint: number
): boolean {
  if (!gl || !pool || !program || typeof gl.getUniformBlockIndex !== "function" || typeof gl.uniformBlockBinding !== "function") {
    return false;
  }
  let indices = pool.programBlockCache.get(program);
  if (!indices) {
    indices = Object.create(null) as Record<string, number>;
    pool.programBlockCache.set(program, indices);
  }
  let blockIndex = indices[blockName];
  if (blockIndex === undefined) {
    blockIndex = gl.getUniformBlockIndex(program, blockName);
    indices[blockName] = blockIndex;
  }
  if (typeof blockIndex !== "number" || blockIndex < 0 || blockIndex === SCENE_WEBGL_INVALID_BLOCK_INDEX) {
    return false;
  }
  let bindings = pool.programBindings.get(program);
  if (!bindings) {
    bindings = Object.create(null) as Record<string, number>;
    pool.programBindings.set(program, bindings);
  }
  if (bindings[blockName] !== bindingPoint) {
    gl.uniformBlockBinding(program, blockIndex, bindingPoint);
    bindings[blockName] = bindingPoint;
    pool.stats.blockBindings += 1;
  }
  return true;
}

function sceneWebGLUploadUBO(
  gl: any,
  pool: SceneWebGLUBOPool,
  name: string,
  bindingPoint: number,
  dataView: ArrayBufferView,
  byteLength?: number
): { buffer: object; uploaded: boolean; bindingPoint: number } | null {
  if (!gl || !pool || !dataView || typeof gl.createBuffer !== "function") return null;
  const totalBytes = sceneWebGLStd140Align(
    typeof byteLength === "number" && byteLength > 0 ? byteLength : dataView.byteLength,
    16
  );
  const wordCount = totalBytes >>> 2;
  const words = new Uint32Array(dataView.buffer, dataView.byteOffset, Math.min(wordCount, dataView.byteLength >>> 2));
  const hash = sceneWebGLHashU32Words(words, words.length);

  let slot = pool.slots.get(name);
  if (!slot) {
    const buffer = gl.createBuffer();
    if (!buffer) return null;
    slot = {
      name,
      bindingPoint,
      buffer,
      byteLength: totalBytes,
      hash: 0,
      initialized: false,
      snapshot: new Uint32Array(wordCount),
    };
    pool.slots.set(name, slot);
    gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, totalBytes, gl.DYNAMIC_DRAW);
  } else if (slot.byteLength < totalBytes) {
    slot.byteLength = totalBytes;
    slot.snapshot = new Uint32Array(wordCount);
    slot.initialized = false;
    gl.bindBuffer(gl.UNIFORM_BUFFER, slot.buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, totalBytes, gl.DYNAMIC_DRAW);
    pool.boundRanges.delete(bindingPoint);
  }

  let uploaded = false;
  if (slot.initialized && slot.hash === hash && sceneWebGLWordsEqual(slot.snapshot, words, words.length)) {
    pool.stats.skippedUploads += 1;
  } else {
    slot.snapshot.set(words);
    slot.hash = hash;
    slot.initialized = true;
    gl.bindBuffer(gl.UNIFORM_BUFFER, slot.buffer);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, dataView);
    pool.stats.uploads += 1;
    pool.stats.bytesUploaded += words.byteLength;
    uploaded = true;
  }
  sceneWebGLBindUBORange(gl, pool, bindingPoint, slot.buffer, 0, totalBytes);
  if (name === "SceneFrameUBO" || name === "uboFrame") pool.uboFrame = slot;
  else if (name === "SceneMaterialUBO") pool.uboMaterial = slot;
  else if (name === "SceneLightsUBO" || name === "uboLights") pool.uboLights = slot;
  return { buffer: slot.buffer, uploaded, bindingPoint };
}

function sceneWebGLDisposeUBOPool(gl: any, pool: SceneWebGLUBOPool): void {
  if (!pool) return;
  for (const slot of pool.slots.values()) {
    if (gl && typeof gl.deleteBuffer === "function" && slot.buffer) {
      gl.deleteBuffer(slot.buffer);
    }
  }
  pool.slots.clear();
  pool.boundRanges.clear();
  pool.uboFrame = null;
  pool.uboMaterial = null;
  pool.uboLights = null;
}

function sceneWebGLLightTypeCode(kind: unknown): number {
  const k = typeof kind === "string" ? kind.toLowerCase() : "";
  if (k === "ambient" || k === "light-probe") return 0;
  if (k === "directional") return 1;
  if (k === "spot") return 3;
  if (k === "hemisphere") return 4;
  return 2;
}

function sceneWebGLPackSingleLight(
  f32: Float32Array,
  idx: number,
  light: any,
  physical: boolean
): void {
  const posWord = 4 + idx * 4;
  const dirWord = 36 + idx * 4;
  const colWord = 68 + idx * 4;
  const decWord = 100 + idx * 4;
  const gndWord = 132 + idx * 4;
  if (!light) {
    f32[posWord] = 0; f32[posWord + 1] = 0; f32[posWord + 2] = 0; f32[posWord + 3] = 0;
    f32[dirWord] = 0; f32[dirWord + 1] = -1; f32[dirWord + 2] = 0; f32[dirWord + 3] = 0;
    f32[colWord] = 0; f32[colWord + 1] = 0; f32[colWord + 2] = 0; f32[colWord + 3] = 0;
    f32[decWord] = 2; f32[decWord + 1] = 0; f32[decWord + 2] = 0; f32[decWord + 3] = 0;
    f32[gndWord] = 0; f32[gndWord + 1] = 0; f32[gndWord + 2] = 0; f32[gndWord + 3] = 0;
    return;
  }
  const c = sceneWebGLTurboColorRGBA(light.color, [1, 1, 1, 1]);
  const g = sceneWebGLTurboColorRGBA(light.groundColor, [0, 0, 0, 1]);
  f32[posWord] = sceneWebGLTurboNum(light.x, 0);
  f32[posWord + 1] = sceneWebGLTurboNum(light.y, 0);
  f32[posWord + 2] = sceneWebGLTurboNum(light.z, 0);
  f32[posWord + 3] = sceneWebGLLightTypeCode(light.kind);
  f32[dirWord] = sceneWebGLTurboNum(light.directionX, 0);
  f32[dirWord + 1] = sceneWebGLTurboNum(light.directionY, -1);
  f32[dirWord + 2] = sceneWebGLTurboNum(light.directionZ, 0);
  f32[dirWord + 3] = sceneWebGLTurboNum(light.range, 0);
  f32[colWord] = physical ? sceneWebGLTurboSRGBToLinear(c[0]) : c[0];
  f32[colWord + 1] = physical ? sceneWebGLTurboSRGBToLinear(c[1]) : c[1];
  f32[colWord + 2] = physical ? sceneWebGLTurboSRGBToLinear(c[2]) : c[2];
  f32[colWord + 3] = sceneWebGLTurboNum(light.intensity, 1);
  f32[decWord] = sceneWebGLTurboNum(light.decay, 2);
  f32[decWord + 1] = sceneWebGLTurboNum(light.angle, 0);
  f32[decWord + 2] = sceneWebGLTurboNum(light.penumbra, 0);
  f32[decWord + 3] = 0;
  f32[gndWord] = physical ? sceneWebGLTurboSRGBToLinear(g[0]) : g[0];
  f32[gndWord + 1] = physical ? sceneWebGLTurboSRGBToLinear(g[1]) : g[1];
  f32[gndWord + 2] = physical ? sceneWebGLTurboSRGBToLinear(g[2]) : g[2];
  f32[gndWord + 3] = 0;
}

function sceneWebGLPackStd140LightsUBO(
  scratch: SceneWebGLStd140Scratch,
  lights: any,
  environment: any
): SceneWebGLStd140Scratch {
  const arr = Array.isArray(lights) ? lights : [];
  const count = Math.min(arr.length, 8);
  const env = environment || {};
  const physical = String(env.lightModel || "").trim().toLowerCase() === "physical";
  scratch.u32[0] = count >>> 0;
  scratch.u32[1] = physical ? 1 : 0;
  scratch.u32[2] = 0;
  scratch.u32[3] = 0;
  for (let i = 0; i < 8; i++) {
    sceneWebGLPackSingleLight(scratch.f32, i, i < count ? arr[i] : null, physical);
  }
  return scratch;
}

function sceneWebGLBindAliasUBO(
  gl: any,
  pool: SceneWebGLUBOPool,
  program: object | null,
  primary: string,
  alias: string,
  bindingPoint: number
): boolean {
  if (sceneWebGLBindProgramUBO(gl, pool, program, primary, bindingPoint)) return true;
  return sceneWebGLBindProgramUBO(gl, pool, program, alias, bindingPoint);
}

function sceneWebGLSyncFrameUBO(
  gl: any,
  program: object | null,
  viewMatrix: Float32Array | number[],
  projectionMatrix: Float32Array | number[],
  cameraPosition: any,
  bundle: any,
  linear: boolean
): boolean {
  const state = sceneWebGLGetTurboState(gl);
  if (!state || typeof gl.createBuffer !== "function" || typeof gl.bindBufferRange !== "function") return false;
  if (program) state.activeProgram = program;
  const env = bundle && bundle.environment ? bundle.environment : null;
  const lights = bundle && Array.isArray(bundle.lights) ? bundle.lights : [];
  sceneWebGLPackStd140FrameUBO(state.frameScratch, {
    viewMatrix,
    projectionMatrix,
    cameraPosition,
    environment: env,
    linear,
    lightCount: lights.length,
    hasEnvMap: Boolean(env && env.envMap),
    hasIBL: Boolean(env && env.ibl),
  }, state.viewProjScratch);
  const res = sceneWebGLUploadUBO(
    gl,
    state.uboPool,
    "SceneFrameUBO",
    SCENE_WEBGL_FRAME_UBO_BINDING,
    state.frameScratch.f32,
    SCENE_WEBGL_FRAME_UBO_BYTES
  );
  if (!res) return false;
  sceneWebGLBindAliasUBO(gl, state.uboPool, program, "SceneFrameUBO", "uboFrame", SCENE_WEBGL_FRAME_UBO_BINDING);
  return true;
}

function sceneWebGLSyncLightsUBO(
  gl: any,
  program: object | null,
  lights: any,
  environment: any
): boolean {
  const state = sceneWebGLGetTurboState(gl);
  if (!state || typeof gl.createBuffer !== "function" || typeof gl.bindBufferRange !== "function") return false;
  if (program) state.activeProgram = program;
  sceneWebGLPackStd140LightsUBO(state.lightsScratch, lights, environment);
  const res = sceneWebGLUploadUBO(
    gl,
    state.uboPool,
    "SceneLightsUBO",
    SCENE_WEBGL_LIGHTS_UBO_BINDING,
    state.lightsScratch.f32,
    SCENE_WEBGL_LIGHTS_UBO_BYTES
  );
  if (!res) return false;
  sceneWebGLBindAliasUBO(gl, state.uboPool, program, "SceneLightsUBO", "uboLights", SCENE_WEBGL_LIGHTS_UBO_BINDING);
  return true;
}

function sceneWebGLSyncMaterialUBO(
  gl: any,
  program: object | null,
  material: any,
  materialIndex: number,
  textureCache: any
): boolean {
  const state = sceneWebGLGetTurboState(gl);
  if (!state || typeof gl.createBuffer !== "function" || typeof gl.bindBufferRange !== "function") return false;
  if (program) state.activeProgram = program;
  const texEpoch = textureCache && typeof textureCache._sceneTextureEpoch === "number" ? textureCache._sceneTextureEpoch : 0;
  const mask = sceneWebGLMaterialTextureMask(material || {}) | ((texEpoch & 0xff) << 24);
  sceneWebGLPackStd140MaterialUBO(state.materialScratch, material, materialIndex, mask);
  const res = sceneWebGLUploadUBO(
    gl,
    state.uboPool,
    "SceneMaterialUBO",
    SCENE_WEBGL_MATERIAL_UBO_BINDING,
    state.materialScratch.f32,
    SCENE_WEBGL_MATERIAL_UBO_BYTES
  );
  if (!res) return false;
  sceneWebGLBindProgramUBO(gl, state.uboPool, program, "SceneMaterialUBO", SCENE_WEBGL_MATERIAL_UBO_BINDING);
  return true;
}

function sceneWebGLBindProgramUBOs(gl: any, program: object | null): void {
  const state = sceneWebGLGetTurboState(gl);
  if (!state || !program) return;
  state.activeProgram = program;
  if (state.uboPool.uboFrame) {
    sceneWebGLBindAliasUBO(gl, state.uboPool, program, "SceneFrameUBO", "uboFrame", SCENE_WEBGL_FRAME_UBO_BINDING);
  }
  if (state.uboPool.uboMaterial) {
    sceneWebGLBindProgramUBO(gl, state.uboPool, program, "SceneMaterialUBO", SCENE_WEBGL_MATERIAL_UBO_BINDING);
  }
  if (state.uboPool.uboLights) {
    sceneWebGLBindAliasUBO(gl, state.uboPool, program, "SceneLightsUBO", "uboLights", SCENE_WEBGL_LIGHTS_UBO_BINDING);
  }
}

function sceneWebGLBindDirectVAO(
  gl: any,
  program: object | null,
  obj: any,
  attribs: any,
  directMeshCache: WeakMap<object, any> | null
): boolean {
  const state = sceneWebGLGetTurboState(gl);
  if (!state || !obj || !obj.vertices || !directMeshCache || !attribs) return false;
  if (program) state.activeProgram = program;
  const entry = directMeshCache.get(obj.vertices);
  const map = entry && entry.attributes ? entry.attributes : null;
  if (!map) return false;
  const attrs: SceneWebGLVAOAttributeSpec[] = [];
  const pairs: Array<[string, number, number]> = [
    ["positions", attribs.position, 3],
    ["normals", attribs.normal, 3],
    ["uvs", attribs.uv, 2],
    ["tangents", attribs.tangent, 4],
    ["joints", attribs.joints, 4],
    ["weights", attribs.weights, 4],
  ];
  for (let i = 0; i < pairs.length; i++) {
    const rec = map[pairs[i][0]];
    const loc = pairs[i][1];
    if (rec && rec.buffer && Number.isFinite(loc) && loc >= 0) {
      attrs.push({ location: loc, buffer: rec.buffer, size: pairs[i][2], byteLength: rec.byteLength });
    }
  }
  if (attrs.length === 0) return false;
  const idxRec = map.indices;
  const acquired = sceneWebGLAcquireVAO(
    gl,
    state.vaoCache,
    attrs,
    idxRec ? idxRec.buffer : null,
    idxRec ? idxRec.byteLength : undefined,
    false,
    program || state.activeProgram
  );
  return Boolean(acquired);
}

function sceneWebGLResetVAO(gl: any): void {
  const state = sceneWebGLGetTurboState(gl);
  if (!state) return;
  sceneWebGLResetVAOBinding(gl, state.vaoCache);
}

// --- Indexed & Multi-Draw Batching ---

interface SceneWebGLMultiDrawItem {
  count: number;
  offsetBytes?: number;
  instanceCount?: number;
}

function sceneWebGLGetMultiDrawExtension(gl: any, state?: SceneWebGLTurboState | null): any {
  if (!gl) return null;
  if (state) {
    if (!state.multiDrawChecked) {
      state.multiDrawChecked = true;
      state.multiDrawExt = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_multi_draw") : null;
    }
    return state.multiDrawExt;
  }
  return typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_multi_draw") : null;
}

function sceneWebGLEnsureMultiDrawScratch(scratch: SceneWebGLMultiDrawScratch, drawCount: number): void {
  if (scratch.capacity >= drawCount) return;
  let nextCap = Math.max(16, scratch.capacity);
  while (nextCap < drawCount) nextCap *= 2;
  scratch.counts = new Int32Array(nextCap);
  scratch.offsets = new Int32Array(nextCap);
  scratch.instanceCounts = new Int32Array(nextCap);
  scratch.capacity = nextCap;
}

function sceneWebGLDrawInstancedBatch(
  gl: any,
  indexCount: number,
  vertexCount: number,
  instanceCount: number,
  batch?: any
): void {
  if (!gl || instanceCount <= 0) return;
  const state = sceneWebGLGetTurboState(gl);
  const multiItems = batch && Array.isArray(batch.multiDrawItems) ? batch.multiDrawItems : null;
  if (indexCount > 0 && multiItems && multiItems.length > 0) {
    sceneWebGLMultiDrawElements(gl, multiItems, { instanced: instanceCount > 1 });
    return;
  }
  if (indexCount > 0) {
    gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0, instanceCount);
    if (state) {
      state.stats.indexedDraws += 1;
      state.stats.instancedDraws += 1;
    }
  } else if (vertexCount > 0) {
    gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
    if (state) state.stats.instancedDraws += 1;
  }
}

function sceneWebGLValidInstancedIndices(indices: any, count: number, vertexCount: number): boolean {
  if (!indices || !(count > 0) || !(vertexCount > 0) || indices.length < count) return false;
  for (let i = 0; i < count; i++) {
    const idx = indices[i];
    if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) return false;
  }
  return true;
}

function sceneWebGLTurboDrawInstancedMesh(
  gl: any,
  cacheOwner: WeakMap<object, any>,
  ownedBuffers: Set<any>,
  geom: any,
  vertexCount: number,
  instanceCount: number,
  cachedBufferFn: any
): boolean {
  if (!gl || !(vertexCount > 0) || !(instanceCount > 0)) return false;
  const state = sceneWebGLGetTurboState(gl);
  if (!state) return false;
  const multiItems = geom && Array.isArray(geom.multiDrawItems) && geom.multiDrawItems.length > 0 ? geom.multiDrawItems : null;
  if (geom && geom.indices && geom.indexCount > 0) {
    if (vertexCount < geom.vertexCount || !sceneWebGLValidInstancedIndices(geom.indices, geom.indexCount, vertexCount)) {
      return true;
    }
    const ownerObj: any = cacheOwner;
    const elemCache = ownerObj._elem || (ownerObj._elem = new WeakMap());
    const elemBuf = cachedBufferFn(
      elemCache,
      geom.indices,
      function() { const buf = gl.createBuffer(); ownedBuffers.add(buf); return buf; },
      function(buf: any, data: Uint32Array) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data, gl.STATIC_DRAW); }
    );
    const vaoAttrs = Array.isArray(geom._vaoAttributes) ? geom._vaoAttributes : null;
    const acquired = vaoAttrs ? sceneWebGLAcquireVAO(gl, state.vaoCache, vaoAttrs, elemBuf, geom.indices.byteLength, false, state.activeProgram) : null;
    if (!acquired) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemBuf);
    if (multiItems) {
      sceneWebGLMultiDrawElements(gl, multiItems, { instanced: instanceCount > 1 });
    } else {
      sceneWebGLDrawInstancedBatch(gl, geom.indexCount, vertexCount, instanceCount);
    }
    if (acquired) sceneWebGLResetVAOBinding(gl, state.vaoCache);
    else gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    return true;
  }
  sceneWebGLDrawInstancedBatch(gl, 0, vertexCount, instanceCount);
  return true;
}

function sceneWebGLDrawIndexedBatch(
  gl: any,
  indexCount: number,
  vertexCount: number,
  instanceCount = 1,
  indexType?: number,
  offsetBytes = 0
): void {
  if (!gl || instanceCount <= 0) return;
  const state = sceneWebGLGetTurboState(gl);
  const type = indexType !== undefined ? indexType : gl.UNSIGNED_INT;
  if (indexCount > 0) {
    if (instanceCount > 1 && typeof gl.drawElementsInstanced === "function") {
      gl.drawElementsInstanced(gl.TRIANGLES, indexCount, type, offsetBytes, instanceCount);
      if (state) state.stats.instancedDraws += 1;
    } else {
      gl.drawElements(gl.TRIANGLES, indexCount, type, offsetBytes);
    }
    if (state) state.stats.indexedDraws += 1;
    return;
  }
  if (vertexCount <= 0) return;
  if (instanceCount > 1 && typeof gl.drawArraysInstanced === "function") {
    gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
    if (state) state.stats.instancedDraws += 1;
  } else {
    gl.drawArrays(gl.TRIANGLES, 0, vertexCount);
  }
}

function sceneWebGLMultiDrawElements(
  gl: any,
  items: SceneWebGLMultiDrawItem[],
  options?: { mode?: number; indexType?: number; instanced?: boolean }
): { usedMultiDraw: boolean; drawCalls: number; items: number } {
  if (!gl || !Array.isArray(items) || items.length === 0) {
    return { usedMultiDraw: false, drawCalls: 0, items: 0 };
  }
  const state = sceneWebGLGetTurboState(gl);
  const mode = options && options.mode !== undefined ? options.mode : gl.TRIANGLES;
  const indexType = options && options.indexType !== undefined ? options.indexType : gl.UNSIGNED_INT;
  const scratch = state ? state.multiDrawScratch : {
    counts: new Int32Array(items.length),
    offsets: new Int32Array(items.length),
    instanceCounts: new Int32Array(items.length),
    capacity: items.length,
  };
  sceneWebGLEnsureMultiDrawScratch(scratch, items.length);

  let validCount = 0;
  let anyInstanced = Boolean(options && options.instanced);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !(item.count > 0)) continue;
    const instances = item.instanceCount !== undefined ? Math.floor(item.instanceCount) : 1;
    if (instances <= 0) continue;
    if (instances !== 1) anyInstanced = true;
    scratch.counts[validCount] = Math.floor(item.count);
    scratch.offsets[validCount] = Math.max(0, Math.floor(item.offsetBytes || 0));
    scratch.instanceCounts[validCount] = instances;
    validCount += 1;
  }
  if (validCount === 0) return { usedMultiDraw: false, drawCalls: 0, items: 0 };

  const ext = sceneWebGLGetMultiDrawExtension(gl, state);
  if (anyInstanced && ext && typeof ext.multiDrawElementsInstancedWEBGL === "function") {
    ext.multiDrawElementsInstancedWEBGL(
      mode, scratch.counts, 0, indexType, scratch.offsets, 0, scratch.instanceCounts, 0, validCount
    );
    if (state) {
      state.stats.multiDrawCalls += 1;
      state.stats.multiDrawBatchedItems += validCount;
      state.stats.indexedDraws += validCount;
      state.stats.instancedDraws += validCount;
    }
    return { usedMultiDraw: true, drawCalls: 1, items: validCount };
  }
  if (!anyInstanced && ext && typeof ext.multiDrawElementsWEBGL === "function") {
    ext.multiDrawElementsWEBGL(mode, scratch.counts, 0, indexType, scratch.offsets, 0, validCount);
    if (state) {
      state.stats.multiDrawCalls += 1;
      state.stats.multiDrawBatchedItems += validCount;
      state.stats.indexedDraws += validCount;
    }
    return { usedMultiDraw: true, drawCalls: 1, items: validCount };
  }

  for (let i = 0; i < validCount; i++) {
    const count = scratch.counts[i];
    const offset = scratch.offsets[i];
    const instances = scratch.instanceCounts[i];
    if (anyInstanced && typeof gl.drawElementsInstanced === "function") {
      gl.drawElementsInstanced(mode, count, indexType, offset, instances);
      if (state) state.stats.instancedDraws += 1;
    } else {
      gl.drawElements(mode, count, indexType, offset);
    }
    if (state) {
      state.stats.fallbackDrawCalls += 1;
      state.stats.indexedDraws += 1;
    }
  }
  return { usedMultiDraw: false, drawCalls: validCount, items: validCount };
}
