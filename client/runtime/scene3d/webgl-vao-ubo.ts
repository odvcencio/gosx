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
  attributeKeys?: { generation: number; bytes: number; size: number; type: number;
    normalized: boolean; stride: number; offset: number; divisor: number; integer: boolean; key: string }[];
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
  rectReady?: boolean;
}

interface SceneWebGLUBOPool {
  slots: Map<string, SceneWebGLUBOSlot>;
  boundRanges: Map<number, { buffer: object; offset: number; size: number }>;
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
  instancedDrawInfo?: any;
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
  const mk = (b: number) => sceneWebGLCreateStd140Scratch(b);
  return {
    gl, vaoCache: sceneWebGLCreateVAOCache(SCENE_WEBGL_DEFAULT_VAO_LIMIT), uboPool: sceneWebGLCreateUBOPool(),
    activeProgram: null, multiDrawChecked: false, multiDrawExt: null,
    multiDrawScratch: { counts: new Int32Array(0), offsets: new Int32Array(0), instanceCounts: new Int32Array(0), capacity: 0 },
    frameScratch: mk(SCENE_WEBGL_FRAME_UBO_BYTES), materialScratch: mk(SCENE_WEBGL_MATERIAL_UBO_BYTES),
    lightsScratch: mk(SCENE_WEBGL_LIGHTS_UBO_BYTES), viewProjScratch: new Float32Array(16),
    stats: { multiDrawCalls: 0, multiDrawBatchedItems: 0, fallbackDrawCalls: 0, indexedDraws: 0, instancedDraws: 0 },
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
    maxEntries: Math.max(1, Math.floor(maxEntries)), nextBufferId: 1, nextProgramId: 1, disposed: false, contextEpoch: 1, boundVAO: null,
    bufferMeta: new WeakMap(), programIds: new WeakMap(), bufferToKeys: new Map(), entries: new Map(),
    stats: { hits: 0, misses: 0, invalidations: 0, evictions: 0, disposals: 0 },
  };
}

function sceneWebGLBuildVAOKey(cache: SceneWebGLVAOCache, sortedAttrs: SceneWebGLVAOAttributeSpec[], indexBuffer: object | null, indexByteLength?: number, program?: object | null): { key: string; buffers: object[]; generations: number[] } {
  const parts: string[] = program ? ["P:" + (typeof program === "object" ? (cache.programIds.get(program) || (cache.programIds.set(program, cache.nextProgramId), cache.nextProgramId++)) : 0)] : [], buffers: object[] = [], generations: number[] = [];
  const pushBuf = (b: object, len?: number) => {
    let m = cache.bufferMeta.get(b);
    const sz = typeof len === "number" && len >= 0 ? len : -1;
    if (!m) cache.bufferMeta.set(b, m = { id: cache.nextBufferId++, generation: 1, byteLength: sz });
    else if (sz >= 0 && m.byteLength !== sz) { if (m.byteLength >= 0) m.generation++; m.byteLength = sz; }
    buffers.push(b); generations.push(m.generation); return m;
  };
  for (const a of sortedAttrs) {
    const m = pushBuf(a.buffer as object, a.byteLength);
    // Instancing repeats the same interleaved buffer at several locations.
    // Snapshot values per location. Callers may mutate a layout in place.
    const loc = a.location, type = a.type ?? 5126, normalized = !!a.normalized;
    const stride = a.stride || 0, offset = a.offset || 0, divisor = a.divisor || 0, integer = !!a.integer;
    const prev = m.attributeKeys?.[loc];
    if (prev && prev.generation === m.generation && prev.bytes === m.byteLength &&
        prev.size === a.size && prev.type === type && prev.normalized === normalized &&
        prev.stride === stride && prev.offset === offset && prev.divisor === divisor && prev.integer === integer) {
      parts.push(prev.key);
      continue;
    }
    const key = [loc, m.id, m.generation, m.byteLength, a.size, type, +normalized, stride, offset, divisor, +integer].join(":");
    if (Number.isInteger(loc) && loc >= 0 && loc < 32) {
      (m.attributeKeys ??= [])[loc] = { generation: m.generation, bytes: m.byteLength, size: a.size,
        type, normalized, stride, offset, divisor, integer, key };
    }
    parts.push(key);
  }
  const im = indexBuffer ? pushBuf(indexBuffer, indexByteLength) : null;
  parts.push(im ? `I:${im.id}:${im.generation}:${im.byteLength}` : "I:0");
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
  gl?.deleteVertexArray?.(record.vao);
}

function sceneWebGLCheckBufferResizes(gl: any, cache: SceneWebGLVAOCache, attrs: SceneWebGLVAOAttributeSpec[], indexBuffer: object | null, indexByteLength?: number): void {
  const chk = (buf: any, len: any) => {
    const m = buf && typeof len === "number" && len >= 0 ? cache.bufferMeta.get(buf) : null;
    if (m && m.byteLength >= 0 && m.byteLength !== len) sceneWebGLInvalidateVAOBuffer(gl, cache, buf, len);
  };
  for (const a of attrs) chk(a?.buffer, a?.byteLength);
  chk(indexBuffer, indexByteLength);
}

function sceneWebGLConfigureVAOAttributes(gl: any, sortedAttrs: SceneWebGLVAOAttributeSpec[], indexBuffer: object | null): void {
  if (indexBuffer) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  for (const a of sortedAttrs) {
    gl.bindBuffer(gl.ARRAY_BUFFER, a.buffer); gl.enableVertexAttribArray(a.location);
    const ty = a.type ?? gl.FLOAT, st = a.stride || 0, off = a.offset || 0;
    if (a.integer && gl.vertexAttribIPointer) gl.vertexAttribIPointer(a.location, a.size, ty, st, off);
    else gl.vertexAttribPointer(a.location, a.size, ty, !!a.normalized, st, off);
    gl.vertexAttribDivisor?.(a.location, a.divisor || 0);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

function sceneWebGLAcquireVAO(gl: any, cache: SceneWebGLVAOCache, attributes: SceneWebGLVAOAttributeSpec[], indexBuffer: object | null = null, indexByteLength?: number, forceBind = false, program: object | null = null): { vao: object; key: string; hit: boolean } | null {
  if (!gl || !cache || cache.disposed || !gl.createVertexArray) return null;
  if (gl.isContextLost?.()) { cache.entries.clear(); cache.bufferToKeys.clear(); cache.boundVAO = null; cache.contextEpoch += 1; return null; }
  const sorted = (attributes || []).filter(a => a && a.buffer && Number.isFinite(a.location) && a.location >= 0).sort((a, b) => a.location - b.location);
  sceneWebGLCheckBufferResizes(gl, cache, sorted, indexBuffer, indexByteLength);
  const built = sceneWebGLBuildVAOKey(cache, sorted, indexBuffer, indexByteLength, program), existing = cache.entries.get(built.key);
  if (existing) {
    cache.entries.delete(built.key); cache.entries.set(built.key, existing); cache.stats.hits++;
    if (forceBind || cache.boundVAO !== existing.vao) { gl.bindVertexArray(existing.vao); cache.boundVAO = existing.vao; }
    return { vao: existing.vao, key: built.key, hit: true };
  }
  if (cache.entries.size >= cache.maxEntries) {
    const oldest = cache.entries.entries().next().value as [string, SceneWebGLVAOCache["entries"] extends Map<string, infer V> ? V : never] | undefined;
    if (oldest) { sceneWebGLDetachVAORecord(gl, cache, oldest[0], oldest[1]); cache.stats.evictions++; }
  }
  const vao = gl.createVertexArray();
  if (!vao) return null;
  gl.bindVertexArray(vao); cache.boundVAO = vao;
  sceneWebGLConfigureVAOAttributes(gl, sorted, indexBuffer);
  cache.entries.set(built.key, { key: built.key, vao, buffers: built.buffers, generations: built.generations });
  for (const buf of built.buffers) {
    let set = cache.bufferToKeys.get(buf);
    if (!set) cache.bufferToKeys.set(buf, set = new Set());
    set.add(built.key);
  }
  cache.stats.misses++;
  return { vao, key: built.key, hit: false };
}

function sceneWebGLInvalidateVAOBuffer(gl: any, cache: SceneWebGLVAOCache, buffer: object | null, newByteLength?: number): number {
  if (!cache || !buffer) return 0;
  const meta = cache.bufferMeta.get(buffer);
  if (meta) { meta.generation++; if (typeof newByteLength === "number" && newByteLength >= 0) meta.byteLength = newByteLength; }
  const keys = cache.bufferToKeys.get(buffer);
  if (!keys?.size) return 0;
  let removed = 0;
  for (const k of Array.from(keys)) {
    const rec = cache.entries.get(k);
    if (rec) { sceneWebGLDetachVAORecord(gl, cache, k, rec); cache.stats.invalidations++; removed++; }
  }
  return removed;
}

function sceneWebGLResetVAOBinding(gl: any, cache: SceneWebGLVAOCache): void {
  if (!cache) return;
  if (cache.boundVAO !== null) gl?.bindVertexArray?.(null);
  cache.boundVAO = null;
}

function sceneWebGLDisposeVAOCache(gl: any, cache: SceneWebGLVAOCache): void {
  if (!cache || cache.disposed) return;
  for (const [key, record] of Array.from(cache.entries.entries())) sceneWebGLDetachVAORecord(gl, cache, key, record);
  cache.entries.clear(); cache.bufferToKeys.clear(); sceneWebGLResetVAOBinding(gl, cache);
  cache.disposed = true; cache.stats.disposals++;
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
  const entries: SceneWebGLStd140FieldLayout[] = [], offsets: Record<string, SceneWebGLStd140FieldLayout> = Object.create(null);
  let cursor = 0;
  for (const f of fields) {
    const isU = /^[iu]|bool/.test(f.type), mr = /[234]$/.exec(f.type), dn = mr ? +mr[0] : 1, comp = f.type[0] === "m" ? dn * dn : dn;
    const m = { size: f.type === "mat3" ? 48 : f.type === "mat4" ? 64 : comp * 4, align: f.type[0] === "m" || comp >= 3 ? 16 : comp * 4, components: comp, isUint: isU };
    const count = f.count && f.count > 1 ? Math.floor(f.count) : 1, arr = f.count !== undefined && f.count > 0;
    const stride = arr ? sceneWebGLStd140Align(m.size, 16) : m.size;
    cursor = sceneWebGLStd140Align(cursor, arr ? Math.max(16, m.align) : m.align);
    const e: SceneWebGLStd140FieldLayout = { name: f.name, type: f.type, offset: cursor, size: m.size, stride, count, components: m.components, isUint: m.isUint };
    entries.push(e); offsets[f.name] = e; cursor += count * stride;
    if (arr) cursor = sceneWebGLStd140Align(cursor, 16);
  }
  return { byteLength: sceneWebGLStd140Align(cursor, 16), fields: entries, offsets };
}

function sceneWebGLWriteStd140Val(target: SceneWebGLStd140Scratch, e: SceneWebGLStd140FieldLayout, w: number, v: any): void {
  const n = sceneWebGLTurboNum;
  if (e.type === "mat3") {
    for (let i = 0; i < 9; i++) {
      const c = (i / 3) | 0, r = i % 3;
      target.f32[w + c * 4 + r] = v ? n(v[i], c === r ? 1 : 0) : +(c === r);
      if (r === 2) target.f32[w + c * 4 + 3] = 0;
    }
    return;
  }
  for (let c = 0; c < e.components; c++) {
    const el = e.components === 1 ? v : v?.[c];
    if (e.isUint) target.u32[w + c] = typeof el === "boolean" ? +el : Number(el) >>> 0;
    else target.f32[w + c] = n(el, 0);
  }
}

function sceneWebGLPackStd140Block(layout: SceneWebGLStd140BlockLayout, values: Record<string, any>, scratch?: SceneWebGLStd140Scratch): SceneWebGLStd140Scratch {
  const target = scratch && scratch.buffer.byteLength >= layout.byteLength ? scratch : sceneWebGLCreateStd140Scratch(layout.byteLength);
  target.u32.fill(0, 0, layout.byteLength >>> 2);
  for (const e of layout.fields) {
    const raw = values?.[e.name];
    for (let k = 0; k < e.count; k++) sceneWebGLWriteStd140Val(target, e, (e.offset + k * e.stride) >>> 2, e.count === 1 ? raw : Array.isArray(raw) ? raw[k] : undefined);
  }
  return target;
}

function sceneWebGLPackVec3Scalar(f32: Float32Array, word: number, rgba: number[], scalar: number): void {
  for (let i = 0; i < 3; i++) f32[word + i] = sceneWebGLTurboNum(rgba[i], 0);
  f32[word + 3] = sceneWebGLTurboNum(scalar, 0);
}

function sceneWebGLPackMat4Into(f32: Float32Array, word: number, mat: Float32Array | number[] | null | undefined): void {
  const src = mat && mat.length >= 16 ? mat : SCENE_WEBGL_IDENTITY_MAT4;
  for (let i = 0; i < 16; i++) f32[word + i] = sceneWebGLTurboNum(src[i], SCENE_WEBGL_IDENTITY_MAT4[i]);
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

function sceneWebGLPackStd140FrameUBO(scratch: SceneWebGLStd140Scratch, input: SceneWebGLFrameUBOInput, vpScratch?: Float32Array): SceneWebGLStd140Scratch {
  const f32 = scratch.f32, u32 = scratch.u32, opts: any = input || {}, env = opts.environment || {}, n = sceneWebGLTurboNum, id = SCENE_WEBGL_IDENTITY_MAT4;
  const view = opts.viewMatrix?.length >= 16 ? opts.viewMatrix : id, proj = opts.projectionMatrix?.length >= 16 ? opts.projectionMatrix : id;
  const vp = opts.viewProjectionMatrix?.length >= 16 ? opts.viewProjectionMatrix : (typeof sceneMat4Multiply === "function" ? sceneMat4Multiply(proj, view) : (() => { const o = vpScratch || new Float32Array(16); for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[c * 4 + r] = proj[r] * view[c * 4] + proj[4 + r] * view[c * 4 + 1] + proj[8 + r] * view[c * 4 + 2] + proj[12 + r] * view[c * 4 + 3]; return o; })());
  sceneWebGLPackMat4Into(f32, 0, view); sceneWebGLPackMat4Into(f32, 16, proj); sceneWebGLPackMat4Into(f32, 32, vp);
  const cam = opts.cameraPosition, rawExp = typeof opts.exposure === "number" ? opts.exposure : n(env.exposure, 0);
  sceneWebGLPackVec3Scalar(f32, 48, Array.isArray(cam) ? cam : cam ? [cam.x, cam.y, cam.z] : [0, 0, 0], Math.max(0, rawExp > 0 ? rawExp : 1));
  const physical = String(env.lightModel || "").trim().toLowerCase() === "physical", srgb = sceneWebGLTurboSRGBToLinear;
  const fogDensity = Math.max(0, n(env.fogDensity, 0));
  const envCol = (c: any, def: number[]) => { const rgba = sceneWebGLTurboColorRGBA(c, def); return physical ? [srgb(rgba[0]), srgb(rgba[1]), srgb(rgba[2]), rgba[3]] : rgba; };
  sceneWebGLPackVec3Scalar(f32, 52, envCol(env.ambientColor, [1, 1, 1, 1]), n(env.ambientIntensity, 0));
  sceneWebGLPackVec3Scalar(f32, 56, envCol(env.skyColor, [0.88, 0.94, 1, 1]), n(env.skyIntensity, 0));
  sceneWebGLPackVec3Scalar(f32, 60, envCol(env.groundColor, [0.12, 0.16, 0.22, 1]), n(env.groundIntensity, 0));
  sceneWebGLPackVec3Scalar(f32, 64, envCol(env.fogColor, [0.5, 0.5, 0.5, 1]), fogDensity);
  f32[68] = Math.max(0, n(opts.envIntensity ?? env.envIntensity, 1));
  f32[69] = n(opts.envRotation ?? env.envRotation, 0);
  f32[70] = Math.max(0, n(opts.envMapMaxLod, 0));
  f32[71] = Math.max(0, n(opts.iblRadianceMaxLod, 0));
  const t = String(env.toneMapping || "").trim().toLowerCase(), tm = typeof opts.toneMapMode === "number" ? (opts.toneMapMode | 0) : ((t === "linear" || t === "none") ? 0 : t === "reinhard" ? 2 : (t === "filmic" || t === "hejl") ? 3 : 1);
  u32[72] = Math.max(0, Math.min(8, Math.floor(n(opts.lightCount, 0)))) >>> 0;
  u32[73] = physical ? 1 : 0; u32[74] = tm >>> 0; u32[75] = opts.linear ? 1 : 0;
  u32[76] = fogDensity > 0 ? 1 : 0; u32[77] = opts.hasEnvMap ? 1 : 0; u32[78] = opts.hasIBL ? 1 : 0; u32[79] = (opts.frameFlags || 0) >>> 0;
  return scratch;
}

function sceneWebGLResolveMaterialAlphaCutoff(mat: any): number {
  const raw = typeof sceneNormalizeMaterialAlphaCutoff === "function" ? sceneNormalizeMaterialAlphaCutoff(mat.alphaCutoff, null) : (typeof mat.alphaCutoff === "number" && Number.isFinite(mat.alphaCutoff) && mat.alphaCutoff >= 0 ? mat.alphaCutoff : null);
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw <= 1 ? Math.fround(raw) : 2;
  const pass = mat.renderPass || mat.blendMode;
  return pass === "alpha" || pass === "additive" ? -2 : -1;
}

function sceneWebGLMaterialTextureMask(mat: any): number {
  let mask = 0;
  "texture normalMap roughnessMap metalnessMap emissiveMap occlusionMap specularIntensityMap specularColorMap".split(" ").forEach((k, i) => { if (mat[k]) mask |= 1 << i; });
  return mask >>> 0;
}

function sceneWebGLPackStd140MaterialUBO(scratch: SceneWebGLStd140Scratch, material: any, materialIndex = 0, textureMask?: number, lobeMapMask = 0): SceneWebGLStd140Scratch {
  const f = scratch.f32, u = scratch.u32, m = material || {}, n = sceneWebGLTurboNum, c = (v: unknown) => Math.max(0, Math.min(1, n(v, 0))), s = sceneWebGLTurboSRGBToLinear;
  const a = sceneWebGLTurboColorRGBA(m.color, [0.8, 0.8, 0.8, 1]), sf = typeof scenePBRSpecularFactors === "function" ? scenePBRSpecularFactors(m) : { f0: [0.04, 0.04, 0.04], f90: 1 };
  const sl = typeof scenePBRSpecularColorLogs === "function" ? scenePBRSpecularColorLogs(m) : [-4.643856, -4.643856, -4.643856];
  const em = typeof scenePBREmissiveColor === "function" ? scenePBREmissiveColor(m) : [0, 0, 0], rm = typeof scenePBRRimColor === "function" ? scenePBRRimColor(m) : [1, 1, 1], uv = m.normalUVScale, aa = m.specularAA || {};
  f[0] = n(s(a[0]), 0); f[1] = n(s(a[1]), 0); f[2] = n(s(a[2]), 0); f[3] = n(m.roughness, 0.5);
  f[4] = n(em[0], 0); f[5] = n(em[1], 0); f[6] = n(em[2], 0); f[7] = n(m.metalness, 0);
  f[8] = n(sf.f0[0], 0); f[9] = n(sf.f0[1], 0); f[10] = n(sf.f0[2], 0); f[11] = n(sf.f90, 1);
  f[12] = n(sl[0], 0); f[13] = n(sl[1], 0); f[14] = n(sl[2], 0); f[15] = n(m.emissive, 0);
  const sheen = typeof sceneWebGLSheenFactors === "function" ? sceneWebGLSheenFactors(m) : [0, 0, 0, 0.5];
  f[16] = n(sheen[0], 0); f[17] = n(sheen[1], 0); f[18] = n(sheen[2], 0); f[19] = c(m.sheen);
  f[20] = n(rm[0], 0); f[21] = n(rm[1], 0); f[22] = n(rm[2], 0); f[23] = Math.max(1e-4, n(m.rimPower, 2));
  f[24] = c(m.clearcoat); f[25] = c(m.clearcoatRoughness); f[26] = n(m.clearcoatNormalScale, 1); f[27] = n(sheen[3], 0.5);
  f[28] = c(m.transmission); f[29] = c(m.iridescence); f[30] = Math.max(1, n(m.iridescenceIOR, 1.3)); f[31] = Math.max(0, n(m.iridescenceThicknessMin, 100));
  f[32] = Math.max(0, n(m.iridescenceThicknessMax, 400)); f[33] = Math.max(-1, Math.min(1, n(m.anisotropy, 0))); f[34] = n(m.anisotropyRotation, 0); f[35] = n(m.normalScale, 1);
  f[36] = uv ? n(uv[0], 1) : 1; f[37] = uv ? n(uv[1], 1) : 1; f[38] = c(aa.variance); f[39] = c(aa.threshold);
  f[40] = c(m.occlusionStrength ?? 1); f[41] = Math.max(0, n(m.rimStrength, 0)); f[42] = c(m.opacity ?? 1); f[43] = n(sceneWebGLResolveMaterialAlphaCutoff(m), 0);
  const hasE = typeof scenePBRHasEmissiveColor === "function" ? scenePBRHasEmissiveColor(m) : Boolean(m.emissiveColor), tm = typeof textureMask === "number" ? textureMask : sceneWebGLMaterialTextureMask(m);
  u[44] = ((m.unlit ? 1 : 0) | (hasE ? 2 : 0) | ((tm & 255) << 3)) >>> 0; u[45] = lobeMapMask >>> 0; u[46] = Math.max(0, Math.floor(n(materialIndex, 0))) >>> 0; u[47] = 0;
  return scratch;
}

// --- Dirty-Hash / Change-Skip UBO Pool ---

function sceneWebGLCreateUBOPool(): SceneWebGLUBOPool {
  return {
    slots: new Map(), boundRanges: new Map(), programBindings: new WeakMap(),
    uboFrame: null, uboMaterial: null, uboLights: null,
    stats: { uploads: 0, skippedUploads: 0, bytesUploaded: 0, bindRangeCalls: 0, skippedBindRanges: 0, blockBindings: 0 },
  };
}

function sceneWebGLBindProgramUBO(gl: any, pool: SceneWebGLUBOPool, program: object | null, blockName: string, bindingPoint: number, alias?: string): boolean {
  if (!gl || !pool || !program || !gl.getUniformBlockIndex || !gl.uniformBlockBinding) return false;
  let bindings: any = pool.programBindings.get(program);
  if (!bindings) pool.programBindings.set(program, bindings = Object.create(null));
  const key = alias && bindings[alias] !== undefined ? alias : blockName, cached = bindings[key];
  if (cached === bindingPoint) return true;
  if (cached === -1) return false;
  let name = blockName, idx = gl.getUniformBlockIndex(program, name);
  if ((typeof idx !== "number" || idx < 0 || idx === SCENE_WEBGL_INVALID_BLOCK_INDEX) && alias) { idx = gl.getUniformBlockIndex(program, alias); name = alias; }
  if (typeof idx !== "number" || idx < 0 || idx === SCENE_WEBGL_INVALID_BLOCK_INDEX) { bindings[blockName] = -1; return false; }
  gl.uniformBlockBinding(program, idx, bindingPoint);
  bindings[name] = bindingPoint; pool.stats.blockBindings++;
  return true;
}

function sceneWebGLUploadUBO(gl: any, pool: SceneWebGLUBOPool, name: string, bindingPoint: number, dataView: ArrayBufferView, byteLength?: number): { buffer: object; uploaded: boolean; bindingPoint: number } | null {
  if (!gl || !pool || !dataView || !gl.createBuffer) return null;
  const bytes = sceneWebGLStd140Align(typeof byteLength === "number" && byteLength > 0 ? byteLength : dataView.byteLength, 16), wc = bytes >>> 2;
  const words = new Uint32Array(dataView.buffer, dataView.byteOffset, Math.min(wc, dataView.byteLength >>> 2));
  let hash = 2166136261; for (let i = 0; i < words.length; i++) hash = Math.imul((hash ^ words[i]) >>> 0, 16777619) >>> 0;
  let slot = pool.slots.get(name), uploaded = false;
  if (!slot || slot.byteLength < bytes) {
    const buffer = slot ? slot.buffer : gl.createBuffer();
    if (!buffer) return null;
    slot = Object.assign(slot || { name, bindingPoint, buffer }, { byteLength: bytes, hash: 0, initialized: false, snapshot: new Uint32Array(wc) });
    pool.slots.set(name, slot); pool.boundRanges.delete(bindingPoint);
    gl.bindBuffer(gl.UNIFORM_BUFFER, buffer); gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.DYNAMIC_DRAW);
  }
  let eq = slot.initialized && slot.hash === hash; if (eq) for (let i = 0; i < words.length; i++) if (slot.snapshot[i] !== words[i]) { eq = false; break; }
  if (eq) pool.stats.skippedUploads++;
  else { slot.snapshot.set(words); slot.hash = hash; slot.initialized = true; gl.bindBuffer(gl.UNIFORM_BUFFER, slot.buffer); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, dataView); pool.stats.uploads++; pool.stats.bytesUploaded += words.byteLength; uploaded = true; }
  const prev = pool.boundRanges.get(bindingPoint);
  if (prev && prev.buffer === slot.buffer && !prev.offset && prev.size === bytes) pool.stats.skippedBindRanges++;
  else if (gl.bindBufferRange) { gl.bindBufferRange(gl.UNIFORM_BUFFER, bindingPoint, slot.buffer, 0, bytes); pool.boundRanges.set(bindingPoint, { buffer: slot.buffer, offset: 0, size: bytes }); pool.stats.bindRangeCalls++; }
  if (name === "SceneFrameUBO" || name === "uboFrame") pool.uboFrame = slot;
  else if (name === "SceneMaterialUBO") pool.uboMaterial = slot;
  else if (name === "SceneLightsUBO" || name === "uboLights") pool.uboLights = slot;
  return { buffer: slot.buffer, uploaded, bindingPoint };
}

function sceneWebGLDisposeUBOPool(gl: any, pool: SceneWebGLUBOPool): void {
  if (!pool) return;
  for (const slot of pool.slots.values()) if (slot.buffer) gl?.deleteBuffer?.(slot.buffer);
  pool.slots.clear(); pool.boundRanges.clear(); pool.uboFrame = pool.uboMaterial = pool.uboLights = null;
}

function sceneWebGLPackSingleLight(f32: Float32Array, idx: number, light: any, physical: boolean): void {
  const o = idx * 4, n = sceneWebGLTurboNum, s = sceneWebGLTurboSRGBToLinear, l = light || {}, k = typeof l.kind === "string" ? l.kind.toLowerCase() : "";
  const localType = k === "spot" ? 3 : k === "rect-area" ? 5 : 2;
  const tc = k === "ambient" || k === "light-probe" ? 0 : k === "directional" ? 1 : k === "hemisphere" ? 4 : localType;
  const col = (raw: any, def: number[], w: number) => {
    const c = light ? sceneWebGLTurboColorRGBA(raw, def) : [0, 0, 0, 0];
    return [physical ? s(c[0]) : c[0], physical ? s(c[1]) : c[1], physical ? s(c[2]) : c[2], w];
  };
  [n(l.x, 0), n(l.y, 0), n(l.z, 0), light ? tc : 0, n(l.directionX, 0), light ? n(l.directionY, -1) : -1, n(l.directionZ, 0), n(l.range, 0),
    ...col(l.color, [1, 1, 1, 1], light ? n(l.intensity, 1) : 0), n(l.decay, 2),
    tc === 5 ? n(l.width, 1) : n(l.angle, 0), tc === 5 ? n(l.height, 1) : n(l.penumbra, 0), 0, ...col(l.groundColor, [0, 0, 0, 1], 0),
  ].forEach((v, i) => f32[4 + o + (i >> 2) * 32 + (i & 3)] = v);
}

function sceneWebGLPackStd140LightsUBO(scratch: SceneWebGLStd140Scratch, lights: any, environment: any): SceneWebGLStd140Scratch {
  const arr = Array.isArray(lights) ? lights : [], count = Math.min(arr.length, 8);
  const physical = String(environment?.lightModel || "").trim().toLowerCase() === "physical";
  scratch.u32[0] = count >>> 0; scratch.u32[1] = physical ? 1 : 0; scratch.u32[2] = scratch.u32[3] = 0;
  for (let i = 0; i < 8; i++) sceneWebGLPackSingleLight(scratch.f32, i, i < count ? arr[i] : null, physical);
  return scratch;
}

function sceneWebGLSyncUBO(gl: any, program: object | null, name: string, bp: number, pack: (st: SceneWebGLTurboState) => ArrayBufferView, bytes: number, alias?: string): boolean {
  const st = sceneWebGLGetTurboState(gl);
  if (!st || !gl.createBuffer || !gl.bindBufferRange) return false;
  if (program) st.activeProgram = program;
  return sceneWebGLUploadUBO(gl, st.uboPool, name, bp, pack(st), bytes) ? (sceneWebGLBindProgramUBO(gl, st.uboPool, program, name, bp, alias), true) : false;
}
function sceneWebGLSyncFrameUBO(gl: any, program: object | null, viewMatrix: Float32Array | number[], projectionMatrix: Float32Array | number[], cameraPosition: any, bundle: any, linear: boolean): boolean {
  return sceneWebGLSyncUBO(gl, program, "SceneFrameUBO", 0, (st) => {
    const env = bundle?.environment || null, lights = Array.isArray(bundle?.lights) ? bundle.lights : [];
    return sceneWebGLPackStd140FrameUBO(st.frameScratch, Object.assign({ viewMatrix, projectionMatrix, cameraPosition, environment: env, linear, lightCount: lights.length, hasEnvMap: Boolean(env?.envMap), hasIBL: Boolean(env?.ibl) }, bundle?._gosxUBOFrameMeta), st.viewProjScratch).f32;
  }, 320, "uboFrame");
}
// Preserve the 656-byte std140 layout for live light updates. The immutable
// 31 by 31 half-float table fits in the same WebGL2 16 KiB block.
const SCENE_WEBGL_RECT_TEXELS = 31 * 31;
const SCENE_WEBGL_LIGHT_BLOCK_BYTES = SCENE_WEBGL_LIGHTS_UBO_BYTES + SCENE_WEBGL_RECT_TEXELS * 16;
function sceneWebGLRectTable(): Uint16Array | null {
  const api = typeof window !== "undefined" && (window as any).__gosx_scene3d_hair_sss_wgpu_api;
  const data = api?.generateLTCLUTData?.(31);
  const count = SCENE_WEBGL_RECT_TEXELS;
  if (data?.ltc1Half?.length !== count * 4 || data?.ltc2Half?.length !== count * 4) return null;
  const out = new Uint16Array(count * 8);
  for (let i = 0; i < count; ++i) {
    for (let j = 0; j < 4; ++j) out[i * 8 + j] = data.ltc1Half[i * 4 + j];
    out[i * 8 + 4] = data.ltc2Half[i * 4];
    out[i * 8 + 5] = data.ltc2Half[i * 4 + 1];
  }
  return out;
}

function sceneWebGLSyncLightsUBO(gl: any, program: object | null, lights: any, environment: any): boolean {
  const st = sceneWebGLGetTurboState(gl);
  if (!st || !gl.createBuffer || !gl.bindBufferRange) return false;
  const pool = st.uboPool;
  const scratch = sceneWebGLPackStd140LightsUBO(st.lightsScratch, lights, environment);
  const prior = pool.uboLights;
  const ready = prior?.rectReady && prior.byteLength === SCENE_WEBGL_LIGHT_BLOCK_BYTES;
  let table: Uint16Array | null = null;
  if (!ready) {
    for (let i = 0; i < scratch.u32[0]; ++i) {
      if (scratch.f32[7 + i * 4] === 5) { table = sceneWebGLRectTable(); break; }
    }
  }
  scratch.u32[2] = ready || table ? 1 : 0;
  const slot = sceneWebGLUploadUBO(gl, pool, "SceneLightsUBO", 2, scratch.f32, SCENE_WEBGL_LIGHT_BLOCK_BYTES);
  if (!slot) return false;
  if (table) {
    gl.bindBuffer(gl.UNIFORM_BUFFER, slot.buffer);
    gl.bufferSubData(gl.UNIFORM_BUFFER, SCENE_WEBGL_LIGHTS_UBO_BYTES, table);
    pool.uboLights!.rectReady = true;
    pool.stats.uploads++;
    pool.stats.bytesUploaded += table.byteLength;
  }
  sceneWebGLBindProgramUBO(gl, pool, program, "SceneLightsUBO", 2, "uboLights");
  return true;
}
function sceneWebGLSyncMaterialUBO(gl: any, program: object | null, material: any, materialIndex: number, textureCache: any, lobeMapMask: number): boolean {
  return sceneWebGLSyncUBO(gl, program, "SceneMaterialUBO", 1, st => sceneWebGLPackStd140MaterialUBO(st.materialScratch, material, materialIndex, ((textureCache?._gosxLoadedMask ?? sceneWebGLMaterialTextureMask(material || {})) & 255) | ((+(textureCache?._sceneTextureEpoch || 0) & 255) << 24), lobeMapMask).f32, 192);
}

function sceneWebGLProgramHasUBO(gl: any, program: object | null, blockName: string): boolean {
  const idx = gl && program && gl.getUniformBlockIndex ? gl.getUniformBlockIndex(program, blockName) : -1;
  return typeof idx === "number" && idx >= 0 && idx !== SCENE_WEBGL_INVALID_BLOCK_INDEX;
}

function sceneWebGLInjectUBOSources(gl: any, vertexSource: string, fragmentSource: string): { vertexSource: string; fragmentSource: string } | null {
  if (!gl?.bindBufferRange || typeof vertexSource !== "string" || typeof fragmentSource !== "string") return null;
  if (!vertexSource.startsWith("#version 300 es") || !fragmentSource.startsWith("#version 300 es") || vertexSource.includes("SceneFrameUBO") || fragmentSource.includes("SceneFrameUBO")) return null;
  if (!/\buniform\s+mat4\s+u_viewMatrix\b/.test(vertexSource) || !/\buniform\s+vec3\s+u_albedo\b/.test(fragmentSource)) return null;
  const rm = ["viewMatrix", "projectionMatrix"], c = "xyzw", lm: Record<string, string> = {};
  let defs = "";
  const add = (k: string, v: string) => { rm.push(k); defs += "#define u_" + k + " " + v + "\n"; };
  const rows = (s: string, fn: (i: number) => string) => s.split(" ").forEach((k, i) => add(k, fn(i)));
  rows("cameraPosition exposure ambientColor ambientIntensity skyColor skyIntensity groundColor groundIntensity fogColor fogDensity", i => "f" + "casgf"[i >> 1] + (i & 1 ? ".w" : ".xyz"));
  rows("envIntensity envRotation envMapMaxLod iblRadianceMaxLod", i => "fe." + c[i]);
  rows("lightCount lightModel toneMapMode outputLinear", i => "int(f0." + c[i] + ")");
  rows("hasFog hasEnvMap hasIBL", i => i ? "(f1." + c[i] + "!=0u)" : "int(f1.x)");
  const fMap = defs; defs = "";
  // Packed GLSL can name a local vector m. Keep injected array references out of its scope.
  rows("albedo roughness emissiveColor metalness specularF0 specularF90 specularColorLog emissive sheenColor sheen rimColor rimPower", i => "gosxMaterialRows[" + (i >> 1) + "]." + (i & 1 ? "w" : "xyz"));
  rows("clearcoat clearcoatRoughness clearcoatNormalScale sheenRoughness transmission iridescence iridescenceIOR iridescenceThicknessMin iridescenceThicknessMax anisotropy anisotropyRotation normalScale", i => "gosxMaterialRows[" + (6 + (i >> 2)) + "]." + c[i & 3]);
  rows("normalUVScale specularAA occlusionStrength rimStrength opacity alphaCutoff", i => i < 2 ? "gosxMaterialRows[9]." + (i ? "zw" : "xy") : "gosxMaterialRows[10]." + c[i - 2]);
  rows("unlit hasEmissiveColor pbrLobeMapMask", i => i > 1 ? "int(mf.y)" : "((mf.x&" + (i + 1) + "u)!=0u)");
  "Albedo Normal Roughness Metalness Emissive Occlusion SpecularIntensity SpecularColor".split(" ").forEach((s, i) => add("has" + s + "Map", "((mf.x&" + (8 << i) + "u)!=0u)"));
  "Types:int(lp#.w+0.5) Positions:lp#.xyz Directions:ld#.xyz Ranges:ld#.w Colors:lc#.rgb Intensities:lc#.w Decays:la#.x Angles:la#.y Penumbras:la#.z GroundColors:lg#.rgb".split(" ").forEach(p => {
    const [k, v] = p.split(":"); lm[k] = v; rm.push("light" + k);
  });
  const fH = "layout(std140) uniform SceneFrameUBO{mat4 u_viewMatrix,u_projectionMatrix,fVP;vec4 fc,fa,fs,fg,ff,fe;uvec4 f0,f1;};\n";
  const ins = (s: string, blk: string) => s.replace(/^(#version 300 es[^\n]*(?:\nprecision[^;]+;)*)/, "$1\n" + blk);
  const fOut = fragmentSource.replace(new RegExp("\\buniform\\s+(?:\\w+\\s+)?\\w+\\s+u_(?:" + rm.join("|") + ")(?:\\s*\\[\\s*\\d+\\s*\\])?\\s*;", "g"), "").replace(/\bu_light([A-Za-z]+)\[([^\]]+)\]/g, (m, k, idx) => lm[k] ? lm[k].replace("#", "[" + idx + "]") : m);
  return {
    vertexSource: ins(vertexSource.replace(/\buniform\s+(?:\w+\s+)?mat4\s+u_(?:view|projection)Matrix\s*;\n?/g, ""), fH),
    fragmentSource: ins(fOut, fH + fMap + "layout(std140) uniform SceneMaterialUBO{vec4 gosxMaterialRows[11];uvec4 mf;};\n" + defs + "layout(std140) uniform SceneLightsUBO{uvec4 lm;vec4 lp[8],ld[8],lc[8],la[8],lg[8];highp uvec4 gosxRectLTC[961];};\n#define GOSX_RECT_LTC 1\n"),
  };
}

function sceneWebGLUseProgramCached(gl: any, program: object | null): void { if (!gl || !program) return; const s = sceneWebGLGetTurboState(gl); if (s && s.activeProgram === program) return; gl.useProgram(program); if (s) s.activeProgram = program; }

function sceneWebGLBindProgramUBOs(gl: any, program: object | null): void {
  const st = sceneWebGLGetTurboState(gl);
  if (!st || !program) return;
  st.activeProgram = program;
  if (st.uboPool.uboFrame) sceneWebGLBindProgramUBO(gl, st.uboPool, program, "SceneFrameUBO", SCENE_WEBGL_FRAME_UBO_BINDING, "uboFrame");
  if (st.uboPool.uboMaterial) sceneWebGLBindProgramUBO(gl, st.uboPool, program, "SceneMaterialUBO", SCENE_WEBGL_MATERIAL_UBO_BINDING);
  if (st.uboPool.uboLights) sceneWebGLBindProgramUBO(gl, st.uboPool, program, "SceneLightsUBO", SCENE_WEBGL_LIGHTS_UBO_BINDING, "uboLights");
}

function sceneWebGLBindDirectVAO(gl: any, program: object | null, obj: any, attribs: any, directMeshCache: WeakMap<object, any> | null): boolean {
  const state: any = sceneWebGLGetTurboState(gl), map = state && obj?.vertices && directMeshCache && attribs ? directMeshCache.get(obj.vertices)?.attributes : null;
  if (!map || !state) return false;
  if (program) state.activeProgram = program;
  if (!(Number.isFinite(attribs.uv1) && attribs.uv1 >= 0) && map.uvs1 && program && gl.getAttribLocation) attribs.uv1 = gl.getAttribLocation(program, "a_uv1");
  const attrs: SceneWebGLVAOAttributeSpec[] = [];
  for (const row of "positions:position:3 normals:normal:3 uvs:uv:2 uvs1:uv1:2 tangents:tangent:4 joints:joints:4 weights:weights:4".split(" ")) {
    const [k, ak, sz] = row.split(":"), rec = map[k], loc = attribs[ak];
    if (!Number.isFinite(loc) || loc < 0) continue;
    // A shadow pass can seed the cache with just positions and indices.
    // Let the draw path upload missing streams before acquiring a color VAO.
    if (!rec?.buffer) {
      if (obj.vertices[k]?.length) return false;
      continue;
    }
    attrs.push({ location: loc, buffer: rec.buffer, size: +sz, byteLength: rec.byteLength });
  }
  if (!attrs.length) return false;
  return Boolean(sceneWebGLAcquireVAO(gl, state.vaoCache, attrs, map.indices?.buffer || null, map.indices?.byteLength, false, program || state.activeProgram));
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

function sceneWebGLDrawIndexedBatch(gl: any, indexCount: number, vertexCount: number, instanceCount = 1, indexType?: number, offsetBytes = 0, mode?: number, forceInstanced?: boolean): void {
  if (!gl || instanceCount <= 0) return;
  const st = sceneWebGLGetTurboState(gl), m = mode ?? gl.TRIANGLES, ty = indexType ?? gl.UNSIGNED_INT, inst = forceInstanced || instanceCount > 1;
  if (indexCount > 0) {
    if (inst && gl.drawElementsInstanced) { gl.drawElementsInstanced(m, indexCount, ty, offsetBytes, instanceCount); if (st) st.stats.instancedDraws++; }
    else gl.drawElements(m, indexCount, ty, offsetBytes);
    if (st) st.stats.indexedDraws++;
  } else if (vertexCount > 0) {
    if (inst && gl.drawArraysInstanced) { gl.drawArraysInstanced(m, 0, vertexCount, instanceCount); if (st) st.stats.instancedDraws++; }
    else gl.drawArrays(m, 0, vertexCount);
  }
}

function sceneWebGLDrawInstancedBatch(gl: any, indexCount: number, vertexCount: number, instanceCount: number, batch?: any): void {
  const multi = batch?.multiDrawItems;
  if (indexCount > 0 && Array.isArray(multi) && multi.length) { if (gl && instanceCount > 0) sceneWebGLMultiDrawElements(gl, multi, { instanced: true }); return; }
  sceneWebGLDrawIndexedBatch(gl, indexCount, vertexCount, instanceCount, undefined, 0, undefined, true);
}

function sceneWebGLTurboDrawInstancedMesh(gl: any, cacheOwner: WeakMap<object, any>, ownedBuffers: Set<any>, geom: any, vertexCount: number, instanceCount: number, cachedBufferFn: any): boolean {
  const st = gl && vertexCount > 0 && instanceCount > 0 ? sceneWebGLGetTurboState(gl) : null;
  if (!st) return false;
  const multi = Array.isArray(geom?.multiDrawItems) && geom.multiDrawItems.length ? geom.multiDrawItems : null;
  const attrs: SceneWebGLVAOAttributeSpec[] = st.instancedDrawInfo?.bindings ?? (Array.isArray(geom?._vaoAttributes) ? geom._vaoAttributes : []);
  if (!attrs.length && gl.getVertexAttrib) for (let l = 0, n = Number(gl.getParameter?.(gl.MAX_VERTEX_ATTRIBS)) || 0; l < n; l++) { const b = gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_ENABLED) ? gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) : null; if (b) attrs.push({ location: l, buffer: b, size: gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_SIZE), type: gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_TYPE), normalized: gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), stride: gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_STRIDE), offset: gl.getVertexAttribOffset(l, gl.VERTEX_ATTRIB_ARRAY_POINTER), divisor: gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_DIVISOR) }); }
  if (geom?.indices && geom.indexCount > 0) {
    if (vertexCount < geom.vertexCount || (typeof sceneWebGLInstancedIndicesValid === "function" && !sceneWebGLInstancedIndicesValid(geom.indices, geom.indexCount, vertexCount))) return true;
    const o: any = cacheOwner, ec = o._elem || (o._elem = new WeakMap()), eb = cachedBufferFn(ec, geom.indices, () => { const b = gl.createBuffer(); ownedBuffers.add(b); return b; }, (b: any, d: Uint32Array) => { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, d, gl.STATIC_DRAW); }), acq = attrs.length ? sceneWebGLAcquireVAO(gl, st.vaoCache, attrs, eb, geom.indices.byteLength, false, st.activeProgram) : null;
    if (!acq) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, eb);
    if (multi) sceneWebGLMultiDrawElements(gl, multi, { instanced: true }); else sceneWebGLDrawIndexedBatch(gl, geom.indexCount, vertexCount, instanceCount, undefined, 0, undefined, true);
    return true;
  }
  const acq = attrs.length ? sceneWebGLAcquireVAO(gl, st.vaoCache, attrs, null, undefined, false, st.activeProgram) : null; if (multi) sceneWebGLMultiDrawElements(gl, multi, { instanced: true }); else sceneWebGLDrawIndexedBatch(gl, 0, vertexCount, instanceCount, undefined, 0, undefined, true); return Boolean(acq) || vertexCount > 0;
}

function sceneWebGLMultiDrawElements(gl: any, items: SceneWebGLMultiDrawItem[], options?: { mode?: number; indexType?: number; instanced?: boolean }): { usedMultiDraw: boolean; drawCalls: number; items: number } {
  if (!gl || !Array.isArray(items) || !items.length) return { usedMultiDraw: false, drawCalls: 0, items: 0 };
  const st = sceneWebGLGetTurboState(gl), mode = options?.mode ?? gl.TRIANGLES, ty = options?.indexType ?? gl.UNSIGNED_INT;
  const sc = st ? st.multiDrawScratch : { counts: new Int32Array(0), offsets: new Int32Array(0), instanceCounts: new Int32Array(0), capacity: 0 };
  if (sc.capacity < items.length) { let nc = Math.max(16, sc.capacity); while (nc < items.length) nc *= 2; sc.counts = new Int32Array(nc); sc.offsets = new Int32Array(nc); sc.instanceCounts = new Int32Array(nc); sc.capacity = nc; }
  let valid = 0, anyInst = Boolean(options?.instanced);
  for (const item of items) {
    if (!item || !(item.count > 0)) continue;
    const inst = item.instanceCount !== undefined ? Math.floor(item.instanceCount) : 1;
    if (inst <= 0) continue;
    if (inst !== 1) anyInst = true;
    sc.counts[valid] = Math.floor(item.count); sc.offsets[valid] = Math.max(0, Math.floor(item.offsetBytes || 0)); sc.instanceCounts[valid++] = inst;
  }
  if (!valid) return { usedMultiDraw: false, drawCalls: 0, items: 0 };
  const ext = !gl ? null : !st ? (gl.getExtension?.("WEBGL_multi_draw") || null) : (st.multiDrawChecked ? st.multiDrawExt : (st.multiDrawChecked = true, st.multiDrawExt = gl.getExtension?.("WEBGL_multi_draw") || null)), fn = anyInst ? ext?.multiDrawElementsInstancedWEBGL : ext?.multiDrawElementsWEBGL;
  if (typeof fn === "function") {
    fn.call(ext, mode, sc.counts, 0, ty, sc.offsets, 0, ...(anyInst ? [sc.instanceCounts, 0, valid] : [valid]));
    if (st) { st.stats.multiDrawCalls++; st.stats.multiDrawBatchedItems += valid; st.stats.indexedDraws += valid; if (anyInst) st.stats.instancedDraws += valid; }
    return { usedMultiDraw: true, drawCalls: 1, items: valid };
  }
  for (let i = 0; i < valid; i++) { sceneWebGLDrawIndexedBatch(gl, sc.counts[i], 0, anyInst ? sc.instanceCounts[i] : 1, ty, sc.offsets[i], mode); if (st) st.stats.fallbackDrawCalls++; }
  return { usedMultiDraw: false, drawCalls: valid, items: valid };
}
