"use strict";
// Shared test doubles and loaders for the Elio graph runner tests (not a test file).
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { createRequire } = require("node:module");
const ts = createRequire(path.join(__dirname, "..", "runtime", "package.json"))("typescript");

const scene3d = path.join(__dirname, "..", "runtime", "scene3d");
const transpile = (file: string) => ts.transpileModule(fs.readFileSync(path.join(scene3d, file), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
type VMContext = import("node:vm").Context;
type FakeGPUCommandEncoder = import("./runtime-test-harness.ts").FakeGPUCommandEncoder;
type FakeGPUDevice = import("./runtime-test-harness.ts").FakeGPUDevice;
type Vector3 = import("./runtime-test-harness.ts").Vector3;
function loadSources(context: VMContext, files: string[]) {
  context.window ||= context;
  for (const file of files) vm.runInContext(transpile(file), context, { filename: file });
}
const RUNNER_FILES = ["elio-graph.ts", "elio-graph-gather.ts", "elio-graph-compute.ts"];
function runnerContext(extra?: object): VMContext {
  const context = vm.createContext(Object.assign({ Math, Number, Object, Array, Float32Array, Uint32Array, Uint8Array, ArrayBuffer, DataView, Error, Set, Map, JSON, Promise, console }, extra));
  context.window = context;
  loadSources(context, ["ocean-fft-kernels.ts", ...RUNNER_FILES]);
  return context;
}

// Numeric values of the WebGL2 constants the scheduler uses.
const GLC = {
  TEXTURE0: 0x84C0, TEXTURE_2D: 0x0DE1, FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, DRAW_FRAMEBUFFER_BINDING: 0x8CA6,
  READ_FRAMEBUFFER_BINDING: 0x8CAA, COLOR_ATTACHMENT0: 0x8CE0, NONE: 0, FRAMEBUFFER_COMPLETE: 0x8CD5, FRAMEBUFFER_INCOMPLETE: 0x8CD6, VIEWPORT: 0x0BA2,
  CURRENT_PROGRAM: 0x8B8D, VERTEX_ARRAY_BINDING: 0x85B5, ACTIVE_TEXTURE: 0x84E0, BLEND: 0x0BE2, DEPTH_TEST: 0x0B71, CULL_FACE: 0x0B44, SCISSOR_TEST: 0x0C11,
  COLOR_WRITEMASK: 0x0C23, DEPTH_WRITEMASK: 0x0B72, UNIFORM_BUFFER: 0x8A11, PIXEL_PACK_BUFFER: 0x88EB, PIXEL_UNPACK_BUFFER: 0x88EC, ARRAY_BUFFER: 0x8892,
  DYNAMIC_DRAW: 0x88E8, STREAM_COPY: 0x88E2, TRIANGLES: 4, VERTEX_SHADER: 0x8B31, FRAGMENT_SHADER: 0x8B30, COMPILE_STATUS: 0x8B81, LINK_STATUS: 0x8B82,
  RGBA32F: 0x8814, R32F: 0x822E, RGBA16F: 0x881A, RGBA: 0x1908, FLOAT: 0x1406, NEAREST: 0x2600, LINEAR: 0x2601, LINEAR_MIPMAP_LINEAR: 0x2703, REPEAT: 0x2901,
  CLAMP_TO_EDGE: 0x812F, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8B4C, MAX_TEXTURE_IMAGE_UNITS: 0x8872, MAX_DRAW_BUFFERS: 0x8824, UNIFORM_BUFFER_OFFSET_ALIGNMENT: 0x8A34,
  UNIFORM_BUFFER_BINDING: 0x8A28, UNIFORM_BUFFER_START: 0x8A29, UNIFORM_BUFFER_SIZE: 0x8A2A, MAX_UNIFORM_BUFFER_BINDINGS: 0x8A2F,
  PIXEL_PACK_BUFFER_BINDING: 0x88ED, PIXEL_UNPACK_BUFFER_BINDING: 0x88EF,
};
const FORMAT: Record<GLenum, string> = { [GLC.RGBA32F]: "RGBA32F", [GLC.R32F]: "R32F", [GLC.RGBA16F]: "RGBA16F" };

type GLConstants = typeof GLC;

interface RecordedObject { id: string; deleted: boolean; }
interface RecordedTexture extends RecordedObject { params: Record<GLenum, GLint>; levels?: number; internal?: GLenum; format?: string; w?: number; h?: number; }
interface RecordedFramebuffer extends RecordedObject { attachments: Record<number, RecordedTexture | null>; drawBuffers: GLenum[]; }
interface RecordedShader extends RecordedObject { type: GLenum; source?: string; }
interface RecordedProgram extends RecordedObject {
  // A test may add a shader that has only a source.
  shaders: Partial<RecordedShader>[]; uniforms: Map<string, UniformValue>; blocks: Map<number, number>;
}
interface RecordedBuffer extends RecordedObject { data: Uint8Array; target?: GLenum; }
interface RecordedObjects {
  texture: RecordedTexture;
  framebuffer: RecordedFramebuffer;
  program: RecordedProgram;
  shader: RecordedShader;
  buffer: RecordedBuffer;
  vao: RecordedObject;
}
// A caller that goes through Object.keys(gl.created) has a plain string for the kind.
type CreatedObjects = { [Kind in keyof RecordedObjects]: RecordedObjects[Kind][] } & { [kind: string]: RecordedObject[] };

type UniformValue = number | Float32Array;
interface UniformLocation { program: RecordedProgram; name: string; }
interface UniformRange { buffer: RecordedBuffer; offset: number; size: number; }

type RecordedOp =
  | [name: "enable" | "disable", capability: GLenum]
  | [name: "uniform4fv", uniform: string]
  | [name: "texSubImage2D", texture: RecordedTexture | null, width: number, height: number, offset: number, from: RecordedBuffer | null]
  | [name: "readPixels", framebuffer: RecordedFramebuffer | null, width: number, height: number, offset: number, to: RecordedBuffer | null];

interface RecordedDraw {
  kind: "draw";
  mode: GLenum;
  count: number;
  program: RecordedProgram | null;
  // The short name of the Elio kernel the program was built from, or null for another program.
  kernel: string | null;
  viewport: number[];
  // The target and its attachments are null when the draw goes to the default framebuffer.
  fbo: RecordedFramebuffer | null;
  attachments: RecordedFramebuffer["attachments"] | null;
  drawBuffers: GLenum[] | null;
  enabled: Set<GLenum>;
  // The texture on unit 4, then those on units 4 to 8.
  input: RecordedTexture | null;
  inputs: Array<RecordedTexture | null>;
  elioWidth: UniformValue | null | undefined;
  vao: RecordedObject | null;
  widths: Record<string, UniformValue>;
  // The first words and floats of the kernel's uniform block.
  u32?: number[];
  f32?: number[];
}
interface RecordedMipmap { kind: "mipmap"; texture: RecordedTexture; }

interface RecordingGLOptions { extensions?: string[]; limits?: Record<GLenum, number>; incompleteMultiTarget?: boolean; }
// An ArrayBuffer has neither member, which is how bufferSubData tells it from a view.
type BufferBytes = ArrayBufferView | (ArrayBufferLike & { buffer?: undefined; byteOffset?: undefined });

interface RecordingGL extends GLConstants {}
class RecordingGL {
  declare extensions: Set<string>;
  declare limits: Record<GLenum, number>;
  declare incompleteMultiTarget: boolean;
  declare ops: RecordedOp[];
  declare draws: Array<RecordedDraw | RecordedMipmap>;
  declare calls: number;
  declare created: CreatedObjects;
  declare enabled: Set<GLenum>;
  declare drawFB: RecordedFramebuffer | null;
  declare readFB: RecordedFramebuffer | null;
  declare currentProgram: RecordedProgram | null;
  declare vao: RecordedObject | null;
  declare unit: number;
  declare viewportRect: number[];
  declare colorMaskValue: boolean[];
  declare depthMaskValue: boolean;
  declare buffers: Record<GLenum, RecordedBuffer | null>;
  declare uboBase: UniformRange | null;
  declare uboBindings: Array<UniformRange | null>;
  declare textureUnits: Map<number, RecordedTexture | null>;
  declare boundTexture: RecordedTexture | null;
  declare mipmaps: RecordedTexture[];
  // A test sets these to lose the context or to make a shader fail to compile.
  declare contextLost?: boolean;
  declare rejectShader?: (source: string) => boolean;
  // The mip level of each attachment that framebufferTexture2D last set.
  declare attachmentLevels?: Record<number, number>;
  constructor(options: RecordingGLOptions = {}) {
    Object.assign(this, GLC);
    this.extensions = new Set(options.extensions || ["EXT_color_buffer_float"]);
    this.limits = Object.assign({ [GLC.MAX_VERTEX_TEXTURE_IMAGE_UNITS]: 16, [GLC.MAX_TEXTURE_IMAGE_UNITS]: 16, [GLC.MAX_DRAW_BUFFERS]: 8, [GLC.UNIFORM_BUFFER_OFFSET_ALIGNMENT]: 256, [GLC.MAX_UNIFORM_BUFFER_BINDINGS]: 4 }, options.limits);
    this.incompleteMultiTarget = Boolean(options.incompleteMultiTarget);
    this.ops = []; this.draws = []; this.calls = 0;
    this.created = { texture: [], framebuffer: [], program: [], shader: [], buffer: [], vao: [] };
    this.enabled = new Set([GLC.BLEND, GLC.DEPTH_TEST, GLC.CULL_FACE, GLC.SCISSOR_TEST]);
    this.drawFB = null; this.readFB = null; this.currentProgram = null; this.vao = null; this.unit = 0; this.viewportRect = [0, 0, 640, 360];
    this.colorMaskValue = [true, true, true, true]; this.depthMaskValue = true;
    this.buffers = { [GLC.UNIFORM_BUFFER]: null, [GLC.PIXEL_PACK_BUFFER]: null, [GLC.PIXEL_UNPACK_BUFFER]: null, [GLC.ARRAY_BUFFER]: null };
    this.uboBase = null; this.uboBindings = []; this.textureUnits = new Map(); this.boundTexture = null;
    this.mipmaps = [];
  }
  get lost() { return Boolean(this.contextLost); }
  isContextLost() { return Boolean(this.contextLost); }
  getExtension(name: string) { return this.extensions.has(name) ? {} : null; }
  getParameter(p: number) {
    switch (p) {
      case GLC.DRAW_FRAMEBUFFER_BINDING: return this.drawFB;
      case GLC.READ_FRAMEBUFFER_BINDING: return this.readFB;
      case GLC.VIEWPORT: return this.viewportRect.slice();
      case GLC.CURRENT_PROGRAM: return this.currentProgram;
      case GLC.VERTEX_ARRAY_BINDING: return this.vao;
      case GLC.ACTIVE_TEXTURE: return GLC.TEXTURE0 + this.unit;
      case GLC.COLOR_WRITEMASK: return this.colorMaskValue.slice();
      case GLC.DEPTH_WRITEMASK: return this.depthMaskValue;
      case GLC.UNIFORM_BUFFER_BINDING: return this.buffers[GLC.UNIFORM_BUFFER];
      case GLC.PIXEL_PACK_BUFFER_BINDING: return this.buffers[GLC.PIXEL_PACK_BUFFER];
      case GLC.PIXEL_UNPACK_BUFFER_BINDING: return this.buffers[GLC.PIXEL_UNPACK_BUFFER];
      default: return p in this.limits ? this.limits[p] : null;
    }
  }
  isEnabled(c: GLenum) { return this.enabled.has(c); }
  enable(c: GLenum) { this.enabled.add(c); this.ops.push(["enable", c]); }
  disable(c: GLenum) { this.enabled.delete(c); this.ops.push(["disable", c]); }
  colorMask(r: boolean, g: boolean, b: boolean, a: boolean) { this.colorMaskValue = [r, g, b, a]; }
  depthMask(v: boolean) { this.depthMaskValue = v; }
  viewport(x: number, y: number, w: number, h: number) { this.viewportRect = [x, y, w, h]; }
  make<Kind extends keyof RecordedObjects>(kind: Kind, extra: Omit<RecordedObjects[Kind], keyof RecordedObject>): RecordedObjects[Kind];
  make(kind: "vao"): RecordedObject;
  make(kind: string, extra?: object) { const o = Object.assign({ id: kind + this.created[kind].length, deleted: false }, extra); this.created[kind].push(o); return o; }
  del(o: RecordedObject | null) { if (o) o.deleted = true; }
  createShader(type: GLenum) { return this.make("shader", { type }); }
  shaderSource(s: RecordedShader, src: string) { s.source = src; }
  compileShader() {}
  getShaderParameter(s: RecordedShader, p: GLenum) { return p === GLC.COMPILE_STATUS ? !(this.rejectShader && this.rejectShader(s.source!)) : null; }
  getShaderInfoLog() { return "rejected by the test"; }
  deleteShader(s: RecordedShader | null) { this.del(s); }
  createProgram() { return this.make("program", { shaders: [], uniforms: new Map(), blocks: new Map() }); }
  attachShader(p: RecordedProgram, s: RecordedShader) { p.shaders.push(s); }
  linkProgram() {}
  getProgramParameter(p: RecordedProgram, name: GLenum) { return name === GLC.LINK_STATUS ? true : null; }
  getProgramInfoLog() { return ""; }
  deleteProgram(p: RecordedProgram | null) { this.del(p); }
  useProgram(p: RecordedProgram | null) { this.currentProgram = p; }
  fragmentSource(p: RecordedProgram | null) { const s = p && p.shaders.find((x) => x.type === GLC.FRAGMENT_SHADER); return s ? s.source! : ""; }
  getUniformLocation(p: RecordedProgram, name: string): UniformLocation | null {
    const base = name.replace(/\[0\]$/, "");
    return new RegExp("\\b" + base + "\\b").test(p.shaders.map((s) => s.source).join("\n")) ? { program: p, name } : null;
  }
  getUniformBlockIndex(p: RecordedProgram, name: string) { return this.fragmentSource(p).includes(name) ? 0 : 0xFFFFFFFF; }
  uniformBlockBinding(p: RecordedProgram, index: number, binding: number) { p.blocks.set(index, binding); }
  uniform1i(loc: UniformLocation | null, v: number) { if (loc) loc.program.uniforms.set(loc.name, v); }
  uniform1ui(loc: UniformLocation | null, v: number) { if (loc) loc.program.uniforms.set(loc.name, v); }
  uniform4fv(loc: UniformLocation | null, v: ArrayLike<number>) { if (loc) { loc.program.uniforms.set(loc.name, Float32Array.from(v)); this.ops.push(["uniform4fv", loc.name]); } }
  createBuffer() { return this.make("buffer", { data: new Uint8Array(0) }); }
  bindBuffer(target: GLenum, b: RecordedBuffer | null) { this.buffers[target] = b; }
  bindBufferBase(target: number, index: number, b: RecordedBuffer | null) {
    if (target !== GLC.UNIFORM_BUFFER) return;
    this.uboBindings[index] = b ? { buffer: b, offset: 0, size: b.data.length } : null;
    this.uboBase = this.uboBindings[0] || null;
  }
  bindBufferRange(target: number, index: number, b: RecordedBuffer, offset: number, size: number) {
    if (target !== GLC.UNIFORM_BUFFER) return;
    this.uboBindings[index] = { buffer: b, offset, size };
    this.uboBase = this.uboBindings[0] || null;
  }
  getIndexedParameter(p: number, index: number) {
    const b = this.uboBindings[index];
    if (p === GLC.UNIFORM_BUFFER_BINDING) return b ? b.buffer : null;
    if (p === GLC.UNIFORM_BUFFER_START) return b ? b.offset : 0;
    if (p === GLC.UNIFORM_BUFFER_SIZE) return b ? b.size : 0;
    throw new Error(`unsupported indexed WebGL parameter ${p}`);
  }
  bufferData(target: GLenum, size: number | { byteLength: number }) { const b = this.buffers[target]!; b.data = new Uint8Array(typeof size === "number" ? size : size.byteLength); b.target = target; }
  bufferSubData(target: GLenum, offset: number, data: BufferBytes) { this.buffers[target]!.data.set(new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength), offset); }
  deleteBuffer(b: RecordedBuffer | null) { this.del(b); }
  createVertexArray() { return this.make("vao"); }
  bindVertexArray(v: RecordedObject | null) { this.vao = v; }
  deleteVertexArray(v: RecordedObject | null) { this.del(v); }
  activeTexture(u: GLenum) { this.unit = u - GLC.TEXTURE0; }
  createTexture() { return this.make("texture", { params: {} }); }
  bindTexture(target: GLenum, t: RecordedTexture | null) { this.boundTexture = t; this.textureUnits.set(this.unit, t); }
  texStorage2D(target: GLenum, levels: number, internal: GLenum, w: number, h: number) { Object.assign(this.boundTexture!, { levels, internal, format: FORMAT[internal], w, h }); }
  texParameteri(target: GLenum, name: GLenum, v: GLint) { this.boundTexture!.params[name] = v; }
  texSubImage2D(target: GLenum, level: number, x: number, y: number, w: number, h: number, format: GLenum, type: GLenum, offset: number) {
    this.ops.push(["texSubImage2D", this.boundTexture, w, h, offset, this.buffers[GLC.PIXEL_UNPACK_BUFFER]]);
  }
  readPixels(x: number, y: number, w: number, h: number, format: GLenum, type: GLenum, offset: number) {
    this.ops.push(["readPixels", this.readFB, w, h, offset, this.buffers[GLC.PIXEL_PACK_BUFFER]]);
  }
  generateMipmap() { this.mipmaps.push(this.boundTexture!); this.draws.push({ kind: "mipmap", texture: this.boundTexture! }); }
  deleteTexture(t: RecordedTexture | null) { this.del(t); }
  createFramebuffer() { return this.make("framebuffer", { attachments: {}, drawBuffers: [GLC.COLOR_ATTACHMENT0] }); }
  bindFramebuffer(target: GLenum, f: RecordedFramebuffer | null) {
    if (target === GLC.FRAMEBUFFER || target === GLC.DRAW_FRAMEBUFFER) this.drawFB = f;
    if (target === GLC.FRAMEBUFFER || target === GLC.READ_FRAMEBUFFER) this.readFB = f;
  }
  framebufferTexture2D(target: GLenum, attachment: GLenum, texTarget: GLenum, t: RecordedTexture | null, level: number) {
    this.drawFB!.attachments[attachment - GLC.COLOR_ATTACHMENT0] = t;
    (this.attachmentLevels ||= {})[attachment - GLC.COLOR_ATTACHMENT0] = level;
  }
  drawBuffers(list: GLenum[]) { this.drawFB!.drawBuffers = list.slice(); }
  checkFramebufferStatus() {
    const f = this.drawFB!;
    return this.incompleteMultiTarget && Object.keys(f.attachments).length > 1 ? GLC.FRAMEBUFFER_INCOMPLETE : GLC.FRAMEBUFFER_COMPLETE;
  }
  deleteFramebuffer(f: RecordedFramebuffer | null) { this.del(f); }
  drawArrays(mode: GLenum, first: number, count: number) {
    const p = this.currentProgram, source = this.fragmentSource(p), ubo = this.uboBase;
    const kernel = (/uniform (\w+)_ubo/.exec(source) || [])[1];
    const names: Record<string, string> = { OceanSpectrumParams: "spectrum", OceanEvolveParams: "evolve", OceanAssembleParams: "assemble", OceanFoamParams: "foam", FFTStage: "fft" };
    const record: RecordedDraw = { kind: "draw", mode, count, program: p, kernel: names[kernel] || null, viewport: this.viewportRect.slice(), fbo: this.drawFB,
      attachments: this.drawFB ? Object.assign({}, this.drawFB.attachments) : null, drawBuffers: this.drawFB ? this.drawFB.drawBuffers.slice() : null,
      enabled: new Set(this.enabled), input: this.textureUnits.get(4) || null, inputs: [4, 5, 6, 7, 8].map((u) => this.textureUnits.get(u) || null),
      elioWidth: p && p.uniforms.get("elio_width"), vao: this.vao,
      widths: p ? Object.fromEntries([...p.uniforms].filter(([k]) => /_w$/.test(k))) : {} };
    if (kernel && ubo) { const v = new DataView(ubo.buffer.data.buffer, ubo.offset); record.u32 = [v.getUint32(0, true), v.getUint32(4, true), v.getUint32(8, true), v.getUint32(12, true)]; if (ubo.size >= 24) record.f32 = [v.getFloat32(16, true), v.getFloat32(20, true)]; }
    this.draws.push(record);
  }
  live<Kind extends keyof RecordedObjects>(kind: Kind): RecordedObjects[Kind][];
  live(kind: string): RecordedObject[];
  live(kind: string) { return this.created[kind].filter((o) => !o.deleted); }
}



const floatCaps = (gl: { getExtension(name: string): unknown }) => ({ colorBufferFloat: Boolean(gl.getExtension("EXT_color_buffer_float")) });

type ElioSource =
  | { kind: "value"; value: number | number[] }
  | { kind: "frame"; name: string }
  | { kind: "expr"; op: string; args: Array<string | number> }
  | { kind: "delta" | "accumulate"; of: string }
  | { kind: "node"; node: string; field: string };
interface ElioParam { name: string; type: string; count?: number; tween?: number; source: ElioSource; }
interface ElioResource {
  name: string; kind: "buffer" | "texture"; usage?: string; feed?: string; width?: number;
  elementType?: string; stride?: number; count?: number; // of a buffer
  format?: string; height?: number; mipLevels?: number; // of a texture
}
interface ElioTarget { width: number; height: number; elioWidth: number; }
interface ElioBinding { name: string; resource: string; level?: number; }
interface ElioPass {
  name: string; type: "kernel" | "mipmap" | "copy" | "repeat"; when?: string;
  kernel?: string; entry?: string; bindings?: ElioBinding[]; uniforms?: Array<{ name: string; values: Record<string, number | string> }>; // of a kernel pass
  target?: ElioTarget; dispatch?: number[]; // of a kernel pass on WebGL2 and on WebGPU
  resource?: string; // of a mipmap pass
  from?: string; to?: string; width?: number; // of a copy pass
  count?: number; index?: string; swap?: Array<[string, string]>; body?: ElioPass[]; // of a repeat pass
}
interface ElioGraph {
  name: string; backend: "webgl2" | "webgpu"; tier: string; version: number;
  params: ElioParam[]; resources: ElioResource[]; passes: ElioPass[];
  frameSwaps: Array<[string, string]>; exports: Record<string, string>; exportParams?: string[];
}

// The frame that a graph runs in. A parameter with a "frame" source reads the time or the camera from it.
interface GraphFrame {
  time: number; dt: number; cameraX?: number; cameraY?: number; cameraZ?: number;
  encoder?: FakeGPUCommandEncoder; // on WebGPU
}
// Export is what the backend gives for a name in the graph's exports.
interface GraphRunner<Export = object> {
  readonly graph: ElioGraph | null;
  // The reason, once the graph is off.
  failed: string | null; error?: { message: string; stack?: string };
  run(frame: GraphFrame): boolean;
  hasParam(name: string): boolean;
  value(name: string): number;
  setValue(name: string, value: number | ArrayLike<number>): void;
  setNodes(ids: Record<string, string>): void;
  setTween(seconds: number): void;
  export(name: string): Export | null;
  exportParams(): Record<string, number>;
  fail(reason: string): void;
  dispose(): void;
}

// The scene's ocean, as far as the graph's glue (ocean-fft.ts) reads it. Without a spectrum there is no graph.
interface Ocean {
  level: number; spectrum?: { windSpeed: number };
  graphParams?: Record<string, number>; graphNodes?: Record<string, string>; graphTween?: number;
  wake?: { debug?: boolean };
  windDirection?: number; waveHeight?: number; waveLength?: number; choppiness?: number; speed?: number; surf?: number;
}
// What the glue returns while the graph draws the ocean. The rest depends on the backend.
interface OceanEngine {
  readonly runner: GraphRunner; disposed: boolean;
  fail(reason: string): void; dispose(): void;
}
interface WebGPUOceanEngine extends OceanEngine { ready: boolean; group: object | null; }
interface WebGLOceanEngine extends OceanEngine { bind(gl: object, program: object | null): void; }
// The glue keeps the engine on the renderer's own record.
interface OceanResources<Engine extends OceanEngine> {
  fft?: Engine | null;
  fftDisabled?: string; // on WebGL2: why the graph is off for good
}
interface PassFailure { label: string; message: string; }
interface PipelineState { ready: boolean; label: string; }
// What the WebGPU renderer hands the glue. The members of the last line change with each frame.
interface OceanHost {
  device: FakeGPUDevice; validation: Map<object, PipelineState>; tier: string; now?(): number;
  guard: { disabled: Set<string>; failures: PassFailure[]; fail(label: string, message: string): void };
  create(device: FakeGPUDevice, kind: string, descriptor: { label: string }): object;
  camera: Vector3; time?: number; environment?: { ocean: Ocean } | null; encoder?: FakeGPUCommandEncoder;
}
// What the WebGL2 renderer hands it. mount shows why the graph is off.
interface OceanGLHost {
  ocean: Ocean; tier?: string; time?: number; camera?: Vector3;
  caps(gl: RecordingGL): object; textureCache: { _sceneTextureEpoch: number }; mount?: AttributeMount;
}
interface AttributeMount { attrs: Record<string, string>; setAttribute(name: string, value: string): void; }

// Where the graph's water is: its origin, its wave time, and the rates that both move at.
interface OceanWater { x: number; z: number; time: number; scale: number; driftX: number; driftZ: number; gen: number; }
interface GraphInfo {
  cascades: Array<{ tile: number; kMin: number; kMax: number; n: number }>;
  foam: { cell: number; width: number };
}
interface NodePose { x: number; z: number; heading: number; speed: number; }
interface OceanProbePoint extends Vector3 { normal: Vector3; velocity: Vector3; }
interface OceanQuery<Quality, Point> { sample(quality: Quality, x: number, z: number, seconds: number): Point; }
// window.__gosx_scene3d_ocean_fft_api
interface OceanAPI {
  frame(resources: OceanResources<WebGPUOceanEngine>, host: OceanHost): WebGPUOceanEngine | null;
  // null while no graph runs.
  water(): OceanWater | null;
  timing(): { ms: number | null; samples: number[] } | null;
  probe: { begin(): void; sample(x: number, z: number, level: number, nowMs?: number): OceanProbePoint | null };
  sampler<Quality, Point extends Vector3>(query: OceanQuery<Quality, Point>, quality: Quality, seconds: number): {
    begin(): void; sample(x: number, z: number): Point; probed(x: number, z: number): Point | OceanProbePoint;
  };
  nodePose(id: string): NodePose | null;
  waterRelative(pose: NodePose | null, runner: () => Pick<GraphRunner, "value">): NodePose | null;
  describe(graph: ElioGraph): GraphInfo;
  feed(runner: GraphRunner, ocean: Partial<Ocean>): void;
  surfaceData(
    runner: Pick<GraphRunner<{ width: number }>, "value" | "export" | "exportParams">, info: GraphInfo, out: Float32Array,
    ocean?: Partial<Ocean> | null, camera?: { x: number; z: number },
  ): void;
  WAKE_DEBUG_RANGE: number;
}
// window.__gosx_scene3d_ocean_fft_gl_api
interface OceanGLAPI {
  run(resources: OceanResources<WebGLOceanEngine>, gl: object, host: OceanGLHost): WebGLOceanEngine | null;
  fail(resources: OceanResources<WebGLOceanEngine>, host: Pick<OceanGLHost, "mount">, reason: string): void;
}

// Hand-built graphs that follow the contract exactly, over kernels in the generated module. Sizes are for n = 64.
const PARAMS: ElioParam[] = [
  { name: "windSpeed", type: "f32", source: { kind: "value", value: 9 }, tween: 2 },
  { name: "lambda", type: "f32", source: { kind: "value", value: 0.6 } },
  { name: "mips", type: "bool", source: { kind: "value", value: 1 } },
  { name: "t", type: "f32", source: { kind: "frame", name: "time" } },
  { name: "dt", type: "f32", source: { kind: "frame", name: "dt" } },
  { name: "tmod", type: "f32", source: { kind: "expr", op: "mod", args: ["param:t", 1000] } },
];
function testGraph(backend: ElioGraph["backend"]): ElioGraph {
  const gl = backend === "webgl2";
  const buffer = (name: string, elementType: string): ElioResource => gl ? { name, kind: "buffer", elementType, count: 4096, width: 64 } : { name, kind: "buffer", elementType, count: 4096 };
  const tex = (name: string): ElioResource => ({ name, kind: "texture", format: "rgba16float", width: 64, height: 64, mipLevels: 5 });
  const target = { width: 64, height: 64, elioWidth: 64 };
  const where = gl ? { target } : { dispatch: [64, 1, 1] };
  const evolve: ElioPass = { name: "evolve", type: "kernel", kernel: "ocean_evolve", entry: "ocean_evolve", when: "changed:windSpeed", ...where,
    bindings: [{ name: "h0", resource: "h0" }, { name: "omega", resource: "omega" }, { name: "outA", resource: "a0" }, { name: "outB", resource: "b0" }],
    uniforms: [{ name: "ev", values: { n: 64, t: "param:tmod", tile: 250, loopPeriod: 1000 } }] };
  const assemble: ElioPass = { name: "assemble", type: "kernel", kernel: "ocean_assemble", entry: "ocean_assemble", when: "always", ...where,
    bindings: [{ name: "fieldA", resource: "a0" }, { name: "fieldB", resource: "b0" }, { name: "disp", resource: "disp", level: 0 }, { name: "slope", resource: "slope", level: 0 }],
    uniforms: [{ name: "assem", values: { n: 64, lambda: "param:lambda" } }] };
  const passes = [evolve];
  if (gl) {
    passes.push({ name: "fft-a", type: "kernel", kernel: "fft_gather_64", entry: "fft_stage", when: "always", target,
      bindings: [{ name: "src", resource: "a0" }, { name: "dst", resource: "a1" }], uniforms: [{ name: "fft", values: { n: 64, stage: 0, axis: 0 } }] });
    passes.push({ name: "fft-b", type: "kernel", kernel: "fft_gather_64", entry: "fft_stage", when: "always", target,
      bindings: [{ name: "src", resource: "a1" }, { name: "dst", resource: "a0" }], uniforms: [{ name: "fft", values: { n: 64, stage: 0, axis: 1 } }] });
  } else {
    passes.push({ name: "fft-rows", type: "kernel", kernel: "fft_compute_64", entry: "fft_rows", when: "always", dispatch: [64, 1, 1], bindings: [{ name: "data", resource: "a0" }], uniforms: [] });
    passes.push({ name: "fft-cols", type: "kernel", kernel: "fft_compute_64", entry: "fft_cols", when: "always", dispatch: [64, 1, 1], bindings: [{ name: "data", resource: "a0" }], uniforms: [] });
  }
  passes.push(assemble);
  if (gl) passes.push({ name: "mip-disp", type: "mipmap", resource: "disp", when: "param:mips" }, { name: "mip-slope", type: "mipmap", resource: "slope", when: "param:mips" });
  return { name: "test", backend, tier: "high", version: 1, params: structuredClone(PARAMS),
    resources: [buffer("h0", "vec4<f32>"), buffer("omega", "f32"), buffer("a0", "vec4<f32>"), buffer("a1", "vec4<f32>"), buffer("b0", "vec4<f32>"), tex("disp"), tex("slope")],
    passes, frameSwaps: [], exports: { disp0: "disp", slope0: "slope" } };
}
const shared = module.exports = { testGraph, PARAMS, RecordingGL, GLC, FORMAT, transpile, loadSources, runnerContext, floatCaps, RUNNER_FILES };
export type Exports = typeof shared;
export type { RecordedOp, RecordedDraw, RecordedMipmap, RecordedObject, RecordedTexture, RecordedFramebuffer, RecordedShader, RecordedProgram, RecordedBuffer, UniformLocation, RecordingGLOptions };
export type { GraphFrame, GraphInfo, GraphRunner, NodePose, Ocean, OceanAPI, OceanEngine, OceanGLAPI, OceanGLHost, OceanHost };
export type { OceanProbePoint, OceanQuery, OceanResources, OceanWater, WebGLOceanEngine, WebGPUOceanEngine };
export type { AttributeMount, PassFailure, PipelineState };
export type { RecordingGL, VMContext, ElioGraph, ElioParam, ElioSource, ElioResource, ElioPass, ElioBinding, ElioTarget };
