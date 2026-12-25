"use strict";
// Shared harness for the runtime-NN-*.test.js files.
//
// client/js/runtime.test.js used to hold 562 tests in one 33,000-line file.
// Nobody could run a subset, and a diff against it showed no subsystem. The
// tests now live in runtime-NN-*.test.js files, and every piece of setup they
// share lives here exactly once. Copies of a fake DOM or a sandbox builder
// drift apart, so this module is the single definition of each one.
//
// The module holds four kinds of setup:
//   1. Bundle and source readers, so bundle paths are resolved in one place.
//   2. Fake DOM, canvas, WebGL and WebGPU classes.
//   3. createContext(), the sandbox builder every runtime test mounts into.
//   4. Subsystem fixture factories for scenes, water, boards and video.
//
// Requiring this module registers a root afterEach hook that disposes every
// sandbox a test opened. Each test file runs in its own process, so the hook
// is registered once per process.

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const { readBuilt } = require("./built-runtime.ts");
const path = require("node:path");
const vm = require("node:vm");
const nodeCrypto = require("node:crypto");
const { transpileRuntimeSource } = require("./runtime-source.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { createRequire } = require("node:module");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");
const runtimeTypescript = createRequire(path.join(__dirname, "..", "runtime", "package.json"))("typescript");

// Code in a sandbox adds globals to it, so a sandbox has open members.
type SandboxContext = import("node:vm").Context;

// ": string" breaks a cycle: the types of require() include this file's own exports.
const bootstrapSource: string = readBuilt("bootstrap.js");
const bootstrapLiteSource: string = readBuilt("bootstrap-lite.js");
const bootstrapRuntimeSource: string = readBuilt("bootstrap-runtime.js");
const bootstrapFeatureTextLayoutSource: string = readBuilt("bootstrap-feature-textlayout.js");
const bootstrapFeatureIslandsSource: string = readBuilt("bootstrap-feature-islands.js");
const bootstrapFeatureVideoSource: string = readBuilt("bootstrap-feature-video.js");
const bootstrapFeatureEnginesSource: string = readBuilt("bootstrap-feature-engines.js");
const bootstrapFeatureHubsSource: string = readBuilt("bootstrap-feature-hubs.js");
const bootstrapFeatureScene3DSource: string = readBuilt("bootstrap-feature-scene3d.js");
const bootstrapFeatureScene3DCommandSource: string = readBuilt("bootstrap-feature-scene3d-command.js");
const bootstrapFeatureScene3DHydrateSource: string = readBuilt("bootstrap-feature-scene3d-hydrate.js");
const bootstrapFeatureScene3DComputeSource: string = readBuilt("bootstrap-feature-scene3d-compute.js");
const bootstrapFeatureScene3DDecompressSource: string = readBuilt("bootstrap-feature-scene3d-decompress.js");
const bootstrapFeatureScene3DWebGLSource: string = readBuilt("bootstrap-feature-scene3d-webgl.js");
const bootstrapFeatureScene3DWebGPUSource: string = readBuilt("bootstrap-feature-scene3d-webgpu.js");
// TAA, depth of field and auto exposure ship per backend in on-demand chunks
// (bootstrap-feature-scene3d-postfx-<backend>.js). The board harnesses load the
// WebGPU one with the renderer, as a page that declares those effects would.
const bootstrapFeatureScene3DPostFXWebGPUSource: string = readBuilt("bootstrap-feature-scene3d-postfx-webgpu.js");
const bootstrapFeatureScene3DPostFXWebGLSource: string = readBuilt("bootstrap-feature-scene3d-postfx-webgl.js");
const scene3DWebGPUBackendSource: string = readSceneRendererBackendSrc("webgpu");
const bootstrapScene3DInputSourceFile = fs.readFileSync(path.join(__dirname, "bootstrap-src", "17-scene-input.ts"), "utf8");
// Erasing the types takes about a second, and many tests read the same text.
const erasedMountSources = new Map<string, string>();
const bootstrapScene3DMountSourceFile = readSceneMountSrc();
const runtimeContractSource = fs.readFileSync(path.join(__dirname, "..", "runtime", "generated", "runtime-abi.ts"), "utf8");
const runtimeManifestHashMatch = runtimeContractSource.match(/manifestHash:\s*"([a-f0-9]{64})"/);
assert.ok(runtimeManifestHashMatch, "generated runtime ABI must publish a manifest hash");
const runtimeManifestHash = runtimeManifestHashMatch[1];
const hostCompatibilitySource: string = transpileRuntimeSource("../runtime/host/compatibility.ts");
const patchSource: string = [
  hostCompatibilitySource,
  transpileRuntimeSource("../runtime/host/patch.ts"),
].join("\n");
const stripeBridgeSource: string = [
  hostCompatibilitySource,
  transpileRuntimeSource("../runtime/host/stripe-bridge.ts"),
].join("\n");
const hostDir = path.join(__dirname, "..", "runtime", "host");
const hostCompatibilityBundle = fs.readFileSync(path.join(hostDir, "host-compat.js"), "utf8");
const navigationSource: string = transpileRuntimeSource("../runtime/host/navigation.ts",
  ["compatibility.ts", "disclosure.ts", "navigation.ts", "navigation-page-services.ts"]
    .map((name) => fs.readFileSync(path.join(hostDir, name), "utf8")).join("\n"));
const navigationManagedSource = fs.readFileSync(path.join(hostDir, "navigation-managed.js"), "utf8");
const navigationRuntimeMinifiedSource = fs.readFileSync(path.join(hostDir, "navigation-runtime.min.js"), "utf8");
type CompanionMode = "readable" | "emitted";
const navigationCompanionSources: Record<string, Record<CompanionMode, string>> = Object.fromEntries(["countdown", "cues", "reorder", "transfer"].map((name) => [
  name, {
    readable: transpileRuntimeSource("../runtime/host/navigation-" + name + ".ts"),
    emitted: fs.readFileSync(path.join(hostDir, "navigation-" + name + ".js"), "utf8"),
  },
]));

function bootstrapSourceMapSource(mapName: string, sourceName: string) {
  const sourceMap: { sources: string[]; sourcesContent: string[] } = JSON.parse(readBuilt(mapName));
  const index = sourceMap.sources.indexOf(sourceName);
  assert.notEqual(index, -1, `${sourceName} missing from ${mapName}`);
  return String(sourceMap.sourcesContent[index] || "");
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_FRAGMENT_NODE = 11;

// The nodes of the fake tree. nodeType tells the classes apart. A fragment
// never sits inside a parent, because appendChild moves its children instead.
type FakeChildNode = FakeElement | FakeTextNode;
type FakeNode = FakeChildNode | FakeDocumentFragment;
type FakeParentNode = FakeElement | FakeDocumentFragment;

const activeTestContexts = new Set<RuntimeTestEnv>();

function scene3DCommandFetchRoutes(extra: Record<string, FetchRoute> = {}): Record<string, FetchRoute> {
  return Object.assign({
    "/gosx/bootstrap-feature-scene3d-command.js": { text: bootstrapFeatureScene3DCommandSource },
  }, extra);
}

test.afterEach(async () => {
  const contexts = Array.from(activeTestContexts);
  activeTestContexts.clear();
  for (const env of contexts) {
    await disposeRuntimeTestContext(env);
  }
});

async function disposeRuntimeTestContext(env: { context?: SandboxContext } | null | undefined) {
  const context = env && env.context;
  if (!context) {
    return;
  }
  if (typeof context.__gosx_dispose_page === "function") {
    await context.__gosx_dispose_page();
    return;
  }
  if (context.__gosx && context.__gosx.engines && typeof context.__gosx_dispose_engine === "function") {
    for (const engineID of Array.from(context.__gosx.engines.keys())) {
      context.__gosx_dispose_engine(engineID);
    }
  }
}

// createContext adopts the elements that a test makes without a document.
type OwnerDocument = FakeDocument | null | undefined;

class FakeTextNode {
  declare readonly nodeType: typeof TEXT_NODE;
  // Only an element has these, so a test can tell a child by them.
  declare readonly tagName?: undefined; declare readonly getAttribute?: undefined;
  declare parentNode: FakeParentNode | null;
  declare ownerDocument: OwnerDocument;
  declare _text: string;

  constructor(text: string | null | undefined, ownerDocument: OwnerDocument) {
    this.nodeType = TEXT_NODE;
    this.parentNode = null;
    this.ownerDocument = ownerDocument;
    this._text = String(text == null ? "" : text);
  }

  get textContent(): string {
    return this._text;
  }

  set textContent(value: string | null | undefined) {
    this._text = String(value == null ? "" : value);
  }

  cloneNode() {
    return new FakeTextNode(this._text, this.ownerDocument);
  }
}

class FakeDocumentFragment {
  declare readonly nodeType: typeof DOCUMENT_FRAGMENT_NODE;
  declare ownerDocument: OwnerDocument;
  declare parentNode: FakeParentNode | null;
  declare childNodes: FakeChildNode[];

  constructor(ownerDocument: OwnerDocument) {
    this.nodeType = DOCUMENT_FRAGMENT_NODE;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  appendChild<T extends FakeChildNode>(node: T): T {
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  removeChild<T extends FakeChildNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  cloneNode(deep?: boolean) {
    const clone = new FakeDocumentFragment(this.ownerDocument);
    if (deep) {
      for (const child of this.childNodes) {
        clone.appendChild(child.cloneNode(true));
      }
    }
    return clone;
  }
}

function fakeHTMLText(value: string | null | undefined) {
  return String(value == null ? "" : value)
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, "\u00a0")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

// A recorded call is a tuple: the call's name, then what the harness kept of its
// arguments. entry[0] === "clear" narrows an entry to that call. Reading past
// the end of an entry gives undefined.
type RecordedCall<Calls extends Record<keyof Calls, unknown[]>> = {
  [Name in keyof Calls]: [name: Name, ...args: Calls[Name], ...past: undefined[]];
}[keyof Calls];

interface Canvas2DCalls {
  arc: [x: number, y: number, radius: number, startAngle: number, endAngle: number];
  beginPath: [];
  clearRect: [x: number, y: number, width: number, height: number];
  closePath: [];
  createImageData: [width: number, height: number];
  fill: [];
  fillRect: [x: number, y: number, width: number, height: number];
  lineTo: [x: number, y: number];
  measureText: [font: string, text: string];
  moveTo: [x: number, y: number];
  putImageData: [x: number, y: number, width: number, height: number];
  restore: [];
  save: [];
  scale: [x: number, y: number];
  stroke: [];
  translate: [x: number, y: number];
}
type Canvas2DOp = RecordedCall<Canvas2DCalls>;

// A method of a fake, called with the arguments that its replacement received.
interface Forward<Method extends (...args: never[]) => unknown> {
  apply(self: unknown, args: ArrayLike<unknown>): ReturnType<Method>;
}

interface FakeImageData { width: number; height: number; data: Uint8ClampedArray }

class FakeCanvasContext2D {
  declare ownerDocument: OwnerDocument;
  declare font: string;
  declare fillStyle: string;
  declare strokeStyle: string;
  declare lineWidth: number;
  declare imageSmoothingEnabled: boolean;
  declare lastImageData: FakeImageData & { x: number; y: number } | null;
  declare ops: Canvas2DOp[];

  constructor(ownerDocument: OwnerDocument) {
    this.ownerDocument = ownerDocument;
    this.font = "10px sans-serif";
    this.fillStyle = "";
    this.strokeStyle = "";
    this.lineWidth = 1;
    this.imageSmoothingEnabled = true;
    this.lastImageData = null;
    this.ops = [];
  }

  beginPath() { this.ops.push(["beginPath"]); }
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number) {
    this.ops.push(["arc", x, y, radius, startAngle, endAngle]);
  }
  clearRect(x: number, y: number, width: number, height: number) { this.ops.push(["clearRect", x, y, width, height]); }
  closePath() { this.ops.push(["closePath"]); }
  fill() { this.ops.push(["fill"]); }
  fillRect(x: number, y: number, width: number, height: number) { this.ops.push(["fillRect", x, y, width, height]); }
  lineTo(x: number, y: number) { this.ops.push(["lineTo", x, y]); }
  moveTo(x: number, y: number) { this.ops.push(["moveTo", x, y]); }
  restore() { this.ops.push(["restore"]); }
  save() { this.ops.push(["save"]); }
  scale(x: number, y: number) { this.ops.push(["scale", x, y]); }
  stroke() { this.ops.push(["stroke"]); }
  translate(x: number, y: number) { this.ops.push(["translate", x, y]); }
  createImageData(width: number, height: number) {
    const data = new Uint8ClampedArray(Math.max(0, width * height * 4));
    const imageData = { width, height, data };
    this.ops.push(["createImageData", width, height]);
    return imageData;
  }
  putImageData(imageData: FakeImageData, x: number, y: number) {
    this.lastImageData = {
      width: imageData && imageData.width,
      height: imageData && imageData.height,
      data: Uint8ClampedArray.from(imageData && imageData.data ? imageData.data : []),
      x,
      y,
    };
    this.ops.push(["putImageData", x, y, this.lastImageData.width, this.lastImageData.height]);
  }
  measureText(text: string) {
    const value = String(text == null ? "" : text);
    this.ops.push(["measureText", this.font, value]);
    if (this.ownerDocument && typeof this.ownerDocument.measureText === "function") {
      return { width: this.ownerDocument.measureText(value, this.font) };
    }
    return { width: value.length * 8 };
  }
}

interface FakeShader { type: GLenum; source?: string; compiled?: boolean }
interface FakeProgram {
  id: number; attached: FakeShader[]; linked?: boolean;
  // The last value of each uniform, kept by a test's own context.
  _uniformValues?: Record<string, number | Float32Array>;
}
interface FakeBuffer { id: number }
interface FakeTexture { id: number }
interface FakeFramebuffer { id: string }
interface FakeRenderbuffer { id: string }
interface FakeVertexArray { id: string }
interface FakeUniformLocation { name: string }

// Marks that tests put between the calls.
interface TestMarks {
  atmosphereUniform: [uniform: string, values: number[]];
  cloudUniform: [uniform: string, values: number[]];
  composite: [];
  "water-composite": [];
}
// An object is recorded as its id, and a uniform location as its name.
interface WebGLCalls {
  activeTexture: [unit: GLenum];
  attachShader: [type: GLenum];
  beginQuery: [target: GLenum, query: number];
  bindBuffer: [target: GLenum, buffer: number | null];
  bindFramebuffer: [target: GLenum, framebuffer: string | null];
  bindRenderbuffer: [target: GLenum, renderbuffer: string | null];
  bindSampler: [unit: GLuint, sampler: object | null];
  bindTexture: [target: GLenum, texture: number | null];
  bindVertexArray: [vertexArray: string | null];
  blendFunc: [src: GLenum, dst: GLenum];
  blendFuncSeparate: [srcRGB: GLenum, dstRGB: GLenum, srcAlpha: GLenum, dstAlpha: GLenum];
  blitFramebuffer: [mask: GLbitfield];
  bufferData: [target: GLenum, buffer: number | null, length: number, usage: GLenum];
  bufferSubData: [target: GLenum, buffer: number | null, offset: GLintptr, length: number];
  checkFramebufferStatus: [target: GLenum];
  clear: [mask: GLbitfield];
  clearBufferfv: [buffer: GLenum, drawBuffer: GLint, values: ArrayLike<number>];
  clearColor: [r: GLclampf, g: GLclampf, b: GLclampf, a: GLclampf];
  clearDepth: [value: GLclampf];
  compileShader: [type: GLenum];
  createBuffer: [buffer: number];
  createFramebuffer: [framebuffer: string];
  createProgram: [program: number];
  createRenderbuffer: [renderbuffer: string];
  createShader: [type: GLenum];
  createTexture: [texture: number];
  createVertexArray: [vertexArray: string];
  cullFace: [face: GLenum];
  deleteBuffer: [buffer: number | null];
  deleteFramebuffer: [framebuffer: string | null];
  deleteProgram: [];
  deleteQuery: [query: number | null];
  deleteRenderbuffer: [renderbuffer: unknown];
  deleteShader: [type: GLenum | null];
  deleteTexture: [texture: number | null];
  deleteVertexArray: [vertexArray: string | null];
  depthFunc: [func: GLenum];
  depthMask: [flag: GLboolean];
  disable: [capability: GLenum];
  disableVertexAttribArray: [location: GLint];
  drawArrays: [mode: GLenum, first: GLint, count: GLsizei, program: number | null];
  drawArraysInstanced: [mode: GLenum, first: GLint, count: GLsizei, instances: GLsizei];
  drawBuffers: [count: number];
  drawElements: [mode: GLenum, count: GLsizei, type: GLenum, offset: GLintptr, program?: number | null];
  drawElementsInstanced: [mode: GLenum, count: GLsizei, type: GLenum, offset: GLintptr, instances: GLsizei];
  enable: [capability: GLenum];
  enableVertexAttribArray: [location: GLint];
  endQuery: [target: GLenum];
  framebufferRenderbuffer: [target: GLenum, attachment: GLenum, renderbufferTarget: GLenum, renderbuffer: string | null];
  framebufferTexture2D: [target: GLenum, attachment: GLenum, textureTarget: GLenum, texture: number | null, level: GLint];
  framebufferTextureLayer: [target: GLenum, attachment: GLenum, texture: number | null, level: GLint, layer: GLint];
  frontFace: [mode: GLenum];
  generateMipmap: [target: GLenum];
  getAttribLocation: [name: string];
  getProgramInfoLog: [];
  getShaderInfoLog: [];
  getUniformLocation: [name: string];
  linkProgram: [shaders: number];
  loseContext: [];
  pixelStorei: [name: GLenum, param: GLint | boolean];
  polygonOffset: [factor: GLfloat, units: GLfloat];
  readBuffer: [source: GLenum];
  readPixels: [];
  renderbufferStorage: [target: GLenum, internalFormat: GLenum, width: GLsizei, height: GLsizei];
  renderbufferStorageMultisample: [target: GLenum, samples: GLsizei, internalFormat: GLenum, width: GLsizei, height: GLsizei];
  samplerParameteri: [sampler: object, name: GLenum, param: GLint];
  shaderSource: [type: GLenum, length: number];
  texImage2D: [texture: number | null, argumentCount: number];
  texImage3D: [target: GLenum, level: GLint, internalFormat: GLint, width: GLsizei, height: GLsizei, depth: GLsizei];
  texParameteri: [target: GLenum, name: GLenum, param: GLint];
  texSubImage2D: [width: GLsizei, height: GLsizei];
  texStorage2D: [target: GLenum, levels: GLsizei, internalFormat: GLenum, width: GLsizei, height: GLsizei];
  texStorage3D: [target: GLenum, levels: GLsizei, internalFormat: GLenum, width: GLsizei, height: GLsizei, depth: GLsizei];
  uniform1f: [uniform: string | null, value: GLfloat];
  uniform1fv: [uniform: string | null, length: number, firstFour: number[]];
  uniform1i: [uniform: string | null, value: GLint];
  uniform2f: [uniform: string | null, x: GLfloat, y: GLfloat];
  uniform3f: [uniform: string | null, x: GLfloat, y: GLfloat, z: GLfloat];
  uniform3fv: [uniform: string | null, values: number[]];
  uniform4f: [uniform: string | null, x: GLfloat, y: GLfloat, z: GLfloat, w: GLfloat];
  uniform4fv: [uniform: string | null, values: number[]];
  uniformMatrix3fv: [uniform: string | null, transpose: boolean, length: number];
  uniformMatrix4fv: [uniform: string | null, transpose: boolean, length: number];
  useProgram: [program: number | null];
  vertexAttrib1f: [location: GLint, x: GLfloat];
  vertexAttrib2f: [location: GLint, x: GLfloat, y: GLfloat];
  vertexAttrib4f: [location: GLint, x: GLfloat, y: GLfloat, z: GLfloat, w: GLfloat];
  vertexAttribDivisor: [location: GLint, divisor: GLuint];
  vertexAttribIPointer: [location: GLint, size: GLint, type: GLenum, stride: GLsizei, offset: GLintptr];
  vertexAttribPointer: [location: GLint, size: GLint, type: GLenum, normalized: GLboolean, stride: GLsizei, offset: GLintptr];
  viewport: [x: GLint, y: GLint, width: GLsizei, height: GLsizei];
}
type WebGLOp = RecordedCall<WebGLCalls & TestMarks>;

// What the renderer uploads: typed arrays of numbers.
type VertexData = ArrayBufferView & ArrayLike<number>;

interface FakeWebGLOptions {
  debugRendererInfo?: boolean;
  rejectShaderSources?: string[];
  renderer?: string;
  unmaskedRenderer?: string;
  unmaskedVendor?: string;
  vendor?: string;
}

// An extension's constants and calls. The renderer asks only whether most exist.
interface FakeWebGLExtension { loseContext?(): void; [member: string]: unknown }

type TexImageArgs = [target: GLenum, level: GLint, internalFormat: GLint, format: GLenum, type: GLenum, source: object]
  | [target: GLenum, level: GLint, internalFormat: GLint, width: GLsizei, height: GLsizei, border: GLint, format: GLenum,
    type: GLenum, pixels: ArrayBufferView | null];

type AddedGLConstant = "ACTIVE_TEXTURE" | "ELEMENT_ARRAY_BUFFER" | "FRAMEBUFFER_BINDING" | "HALF_FLOAT" | "LINEAR_MIPMAP_LINEAR" | "MAX"
  | "MAX_COMBINED_TEXTURE_IMAGE_UNITS" | "MAX_TEXTURE_IMAGE_UNITS" | "MAX_TEXTURE_SIZE" | "MAX_VERTEX_TEXTURE_IMAGE_UNITS"
  | "MAX_VERTEX_UNIFORM_VECTORS" | "NO_ERROR" | "QUERY_RESULT" | "QUERY_RESULT_AVAILABLE" | "R16F" | "SCISSOR_BOX"
  | "SCISSOR_TEST" | "SRC_COLOR" | "TEXTURE1" | "UNPACK_FLIP_Y_WEBGL"
  | "ZERO";

// The fake leaves these out. A test whose scene needs one adds it.
interface FakeWebGLContext extends Partial<Record<AddedGLConstant, GLenum>> {
  canvas?: object;
  beginQuery?(target: GLenum, query: { id: number }): void;
  bindSampler?(unit: GLuint, sampler: object | null): void;
  blendEquationSeparate?(modeRGB: GLenum, modeAlpha: GLenum): void;
  clearBufferfv?(buffer: GLenum, drawBuffer: GLint, values: ArrayLike<number>): void;
  createQuery?(): { id: number };
  createSampler?(): object;
  deleteQuery?(query: { id: number } | null): void;
  deleteRenderbuffer?(renderbuffer: FakeRenderbuffer): void;
  deleteSampler?(sampler: object | null): void;
  endQuery?(target: GLenum): void;
  getError?(): GLenum | undefined;
  getQueryParameter?(query: { id: number }, name: GLenum): unknown;
  isContextLost?(): boolean;
  makeXRCompatible?(): Promise<unknown>;
  pixelStorei?(name: GLenum, param: GLint | boolean): void;
  readPixels?(x: GLint, y: GLint, width: GLsizei, height: GLsizei, format: GLenum, type: GLenum, pixels: ArrayBufferView | GLintptr | null): void;
  samplerParameteri?(sampler: object, name: GLenum, param: GLint): void;
  scissor?(x: GLint, y: GLint, width: GLsizei, height: GLsizei): void;

  // Records that a test's own context keeps.
  textureSizes?: number[][];
  paletteUploads?: { width: number; floats: number }[];
  depthTargets?: Map<string, string>;
}

class FakeWebGLContext {
  declare ops: WebGLOp[];
  declare programs: FakeProgram[];
  declare bufferUploads: Map<number, number[]>;
  declare bufferByteSizes: Map<number, number>;
  declare textureUploads: Map<number | null, number>;
  declare _nextBufferID: number; declare _nextTextureID: number; declare _nextProgramID: number;
  declare _boundArrayBuffer: FakeBuffer | null;
  declare _boundTexture: FakeTexture | null;
  declare _activeProgram: FakeProgram | null;
  declare _enabledCapabilities: Set<GLenum>;
  declare _rejectShaderSources: string[];
  declare _vendor: string; declare _renderer: string;
  declare _unmaskedVendor: string; declare _unmaskedRenderer: string;
  declare _disableDebugRendererInfo: boolean;
  declare debugRendererInfoRequests: number;
  declare _viewport: number[];
  declare POINTS: GLenum; declare ARRAY_BUFFER: GLenum; declare STATIC_DRAW: GLenum;
  declare DYNAMIC_DRAW: GLenum; declare FLOAT: GLenum; declare LINES: GLenum; declare TRIANGLES: GLenum;
  declare COLOR_BUFFER_BIT: GLenum; declare DEPTH_BUFFER_BIT: GLenum; declare BLEND: GLenum;
  declare DEPTH_TEST: GLenum; declare CULL_FACE: GLenum; declare LEQUAL: GLenum; declare FRONT: GLenum;
  declare BACK: GLenum; declare CW: GLenum; declare CCW: GLenum; declare ONE: GLenum; declare SRC_ALPHA: GLenum;
  declare ONE_MINUS_SRC_ALPHA: GLenum; declare VIEWPORT: GLenum; declare TEXTURE_2D: GLenum;
  declare TEXTURE_2D_ARRAY: GLenum; declare NONE: GLenum; declare TEXTURE0: GLenum;
  declare TEXTURE_MIN_FILTER: GLenum; declare TEXTURE_MAG_FILTER: GLenum; declare TEXTURE_MAX_LEVEL: GLenum;
  declare TEXTURE_WRAP_S: GLenum; declare TEXTURE_WRAP_T: GLenum; declare CLAMP_TO_EDGE: GLenum;
  declare LINEAR: GLenum; declare RGBA: GLenum; declare UNSIGNED_BYTE: GLenum; declare UNSIGNED_INT: GLenum;
  declare FRAMEBUFFER: GLenum; declare FRAMEBUFFER_COMPLETE: GLenum; declare DEPTH_ATTACHMENT: GLenum;
  declare DEPTH_COMPONENT: GLenum; declare DEPTH_COMPONENT24: GLenum; declare VERTEX_SHADER: GLenum;
  declare FRAGMENT_SHADER: GLenum; declare COMPILE_STATUS: GLenum; declare LINK_STATUS: GLenum;
  declare VENDOR: GLenum; declare RENDERER: GLenum; declare RENDERBUFFER: GLenum;
  declare COLOR_ATTACHMENT0: GLenum; declare RGBA16F: GLenum; declare RGBA8: GLenum; declare NEAREST: GLenum;
  declare TRIANGLE_STRIP: GLenum; declare RED: GLenum; declare R32F: GLenum; declare RGBA32F: GLenum;
  declare TEXTURE_CUBE_MAP: GLenum; declare DEPTH_COMPONENT16: GLenum; declare UNSIGNED_SHORT: GLenum;
  declare INT: GLenum; declare COLOR_ATTACHMENT1: GLenum; declare DRAW_FRAMEBUFFER: GLenum;
  declare READ_FRAMEBUFFER: GLenum; declare COLOR: GLenum; declare BUFFER_SIZE: GLenum;

  constructor(options: FakeWebGLOptions = {}) {
    this.ops = [];
    this.programs = [];
    this.bufferUploads = new Map();
    this.bufferByteSizes = new Map();
    this.textureUploads = new Map();
    this._nextBufferID = 1;
    this._nextTextureID = 1;
    this._nextProgramID = 1;
    this._boundArrayBuffer = null;
    this._boundTexture = null;
    this._activeProgram = null;
    this._enabledCapabilities = new Set();
    this._rejectShaderSources = Array.isArray(options.rejectShaderSources) ? options.rejectShaderSources : [];
    this._vendor = typeof options.vendor === "string" ? options.vendor : "FakeGPU Inc.";
    this._renderer = typeof options.renderer === "string" ? options.renderer : "FakeGPU Renderer";
    // unmaskedVendor/unmaskedRenderer let a test simulate a browser that
    // masks the PLAIN gl.VENDOR/gl.RENDERER query (vendor/renderer above)
    // but reveals the real string through WEBGL_debug_renderer_info's
    // UNMASKED_* parameters — distinct from vendor/renderer so a test can
    // assert which path a caller actually used. Default to the same value
    // (no masking) when not given.
    this._unmaskedVendor = typeof options.unmaskedVendor === "string" ? options.unmaskedVendor : this._vendor;
    this._unmaskedRenderer = typeof options.unmaskedRenderer === "string" ? options.unmaskedRenderer : this._renderer;
    this._disableDebugRendererInfo = options.debugRendererInfo === false;
    this.debugRendererInfoRequests = 0;
    this.POINTS = 0x0000;
    this.ARRAY_BUFFER = 0x8892;
    this.STATIC_DRAW = 0x88E4;
    this.DYNAMIC_DRAW = 0x88E8;
    this.FLOAT = 0x1406;
    this.LINES = 0x0001;
    this.TRIANGLES = 0x0004;
    this.COLOR_BUFFER_BIT = 0x4000;
    this.DEPTH_BUFFER_BIT = 0x0100;
    this.BLEND = 0x0BE2;
    this.DEPTH_TEST = 0x0B71;
    this.CULL_FACE = 0x0B44;
    this.LEQUAL = 0x0203;
    this.FRONT = 0x0404;
    this.BACK = 0x0405;
    this.CW = 0x0900;
    this.CCW = 0x0901;
    this.ONE = 1;
    this.SRC_ALPHA = 0x0302;
    this.ONE_MINUS_SRC_ALPHA = 0x0303;
    this.VIEWPORT = 0x0BA2;
    this._viewport = [0,0,0,0];
    this.TEXTURE_2D = 0x0DE1;
    this.TEXTURE_2D_ARRAY = 0x8C1A;
    this.NONE = 0;
    this.TEXTURE0 = 0x84C0;
    this.TEXTURE_MIN_FILTER = 0x2801;
    this.TEXTURE_MAG_FILTER = 0x2800;
    this.TEXTURE_MAX_LEVEL = 0x813D;
    this.TEXTURE_WRAP_S = 0x2802;
    this.TEXTURE_WRAP_T = 0x2803;
    this.CLAMP_TO_EDGE = 0x812F;
    this.LINEAR = 0x2601;
    this.RGBA = 0x1908;
    this.UNSIGNED_BYTE = 0x1401;
    this.UNSIGNED_INT = 0x1405;
    this.FRAMEBUFFER = 0x8D40;
    this.FRAMEBUFFER_COMPLETE = 0x8CD5;
    this.DEPTH_ATTACHMENT = 0x8D00;
    this.DEPTH_COMPONENT = 0x1902;
    this.DEPTH_COMPONENT24 = 0x81A6;
    this.VERTEX_SHADER = 0x8B31;
    this.FRAGMENT_SHADER = 0x8B30;
    this.COMPILE_STATUS = 0x8B81;
    this.LINK_STATUS = 0x8B82;
    this.VENDOR = 0x1F00;
    this.RENDERER = 0x1F01;
    // WebGL2 additional constants
    this.RENDERBUFFER = 0x8D41;
    this.COLOR_ATTACHMENT0 = 0x8CE0;
    this.RGBA16F = 0x881A;
    this.RGBA8 = 0x8058;
    this.NEAREST = 0x2600;
    this.TRIANGLE_STRIP = 0x0005;
    this.RED = 0x1903;
    this.R32F = 0x822E;
    this.RGBA32F = 0x8814;
    this.TEXTURE_CUBE_MAP = 0x8513;
    this.DEPTH_COMPONENT16 = 0x81A5;
    this.UNSIGNED_SHORT = 0x1403;
    this.INT = 0x1404;
    this.COLOR_ATTACHMENT1 = 0x8CE1;
    this.DRAW_FRAMEBUFFER = 0x8CA9;
    this.READ_FRAMEBUFFER = 0x8CA8;
    this.COLOR = 0x1800;
    this.BUFFER_SIZE = 0x8764;
  }

  createShader(type: GLenum) {
    const shader: FakeShader = { type };
    this.ops.push(["createShader", type]);
    return shader;
  }

  shaderSource(shader: FakeShader, source: string) {
    shader.source = source;
    this.ops.push(["shaderSource", shader.type, source.length]);
  }

  compileShader(shader: FakeShader) {
    shader.compiled = true;
    this.ops.push(["compileShader", shader.type]);
  }

  // rejectShaderSources lets a test drive the REAL compile-failure path: any
  // shader whose source contains one of the listed substrings reports a failed
  // compile, exactly as a driver that rejects the GLSL would.
  getShaderParameter(shader: FakeShader | null, param: GLenum) {
    if (param !== this.COMPILE_STATUS) {
      return false;
    }
    const source = String(shader && shader.source || "");
    for (const needle of this._rejectShaderSources) {
      if (needle && source.includes(needle)) {
        return false;
      }
    }
    return true;
  }

  createProgram() {
    const program: FakeProgram = { id: this._nextProgramID++, attached: [] };
    this.programs.push(program);
    this.ops.push(["createProgram", program.id]);
    return program;
  }

  // programShaderSources returns the concatenated GLSL of every shader ever
  // attached to `program`. Tests use it to name a program by what it draws
  // ("the one carrying the Selena fragment body") rather than by creation
  // order, which shifts whenever the renderer gains another built-in program.
  programShaderSources(program: FakeProgram | null) {
    if (!program || !Array.isArray(program.attached)) {
      return "";
    }
    return program.attached.map((shader) => String(shader && shader.source || "")).join("\n");
  }

  // programMatching finds the single created program whose attached shader
  // sources contain `needle`.
  programMatching(needle: string) {
    return this.programs.find((program) => this.programShaderSources(program).includes(needle)) || null;
  }

  attachShader(program: FakeProgram, shader: FakeShader) {
    program.attached.push(shader);
    this.ops.push(["attachShader", shader.type]);
  }

  linkProgram(program: FakeProgram) {
    program.linked = true;
    this.ops.push(["linkProgram", program.attached.length]);
  }

  getProgramParameter(_program: FakeProgram | null, param: GLenum) {
    return param === this.LINK_STATUS;
  }

  getProgramInfoLog(_program: FakeProgram | null) {
    this.ops.push(["getProgramInfoLog"]);
    return "";
  }

  getShaderInfoLog(_shader: FakeShader | null) {
    this.ops.push(["getShaderInfoLog"]);
    return "";
  }

  createBuffer() {
    const buffer = { id: this._nextBufferID++ };
    this.ops.push(["createBuffer", buffer.id]);
    return buffer;
  }

  createTexture() {
    const texture = { id: this._nextTextureID++ };
    this.ops.push(["createTexture", texture.id]);
    return texture;
  }

  createFramebuffer() {
    const framebuffer = { id: "fb-" + this.ops.length };
    this.ops.push(["createFramebuffer", framebuffer.id]);
    return framebuffer;
  }

  getAttribLocation(_program: FakeProgram | null, name: string): GLint {
    this.ops.push(["getAttribLocation", name]);
    if (name === "a_position") return 0;
    if (name === "a_color") return 1;
    if (name === "a_material") return 2;
    if (name === "a_uv") return 3;
    if (name === "a_instanceMatrix") return 4;
    if (name === "a_joints") return 7;
    if (name === "a_weights") return 8;
    if (name === "a_normal") return 5;
    if (name === "a_instanceColor") return 9;
    if (name === "a_size") return 10;
    return -1;
  }

  getUniformLocation(_program: FakeProgram | null, name: string): FakeUniformLocation | null {
    this.ops.push(["getUniformLocation", name]);
    return { name };
  }

  viewport(x: GLint, y: GLint, width: GLsizei, height: GLsizei) {
    this._viewport = [x,y,width,height];
    this.ops.push(["viewport", x, y, width, height]);
  }

  clearColor(r: GLclampf, g: GLclampf, b: GLclampf, a: GLclampf) {
    this.ops.push(["clearColor", r, g, b, a]);
  }

  clear(mask: GLbitfield) {
    this.ops.push(["clear", mask]);
  }

  clearDepth(value: GLclampf) {
    this.ops.push(["clearDepth", value]);
  }

  useProgram(program: FakeProgram | null) {
    this._activeProgram = program || null;
    this.ops.push(["useProgram", program && program.id]);
  }

  bindBuffer(target: GLenum, buffer: FakeBuffer | null) {
    if (target === this.ARRAY_BUFFER) {
      this._boundArrayBuffer = buffer || null;
    }
    this.ops.push(["bindBuffer", target, buffer && buffer.id]);
  }

  bindTexture(target: GLenum, texture: FakeTexture | null) {
    if (target === this.TEXTURE_2D) {
      this._boundTexture = texture || null;
    }
    this.ops.push(["bindTexture", target, texture && texture.id]);
  }

  bindFramebuffer(target: GLenum, framebuffer: FakeFramebuffer | null) {
    this.ops.push(["bindFramebuffer", target, framebuffer && framebuffer.id]);
  }

  framebufferTexture2D(target: GLenum, attachment: GLenum, textarget: GLenum, texture: FakeTexture | null, level: GLint) {
    this.ops.push(["framebufferTexture2D", target, attachment, textarget, texture && texture.id, level]);
  }

  framebufferTextureLayer(target: GLenum, attachment: GLenum, texture: FakeTexture | null, level: GLint, layer: GLint) {
    this.ops.push(["framebufferTextureLayer", target, attachment, texture && texture.id, level, layer]);
  }

  texImage3D(target: GLenum, level: GLint, format: GLint, width: GLsizei, height: GLsizei, layers: GLsizei) {
    this.ops.push(["texImage3D", target, level, format, width, height, layers]);
  }

  readBuffer(value: GLenum) { this.ops.push(["readBuffer", value]); }

  activeTexture(unit: GLenum) {
    this.ops.push(["activeTexture", unit]);
  }

  bufferData(target: GLenum, data: VertexData, usage: GLenum) {
    const bufferID = this._boundArrayBuffer && this._boundArrayBuffer.id;
    if (bufferID != null) {
      this.bufferUploads.set(bufferID, Array.from(data || []));
      this.bufferByteSizes.set(bufferID, data && Number.isFinite(data.byteLength) ? data.byteLength : 0);
    }
    this.ops.push(["bufferData", target, bufferID, data.length, usage]);
  }

  getBufferParameter(target: GLenum, param: GLenum) {
    if (target === this.ARRAY_BUFFER && param === this.BUFFER_SIZE) {
      const bufferID = this._boundArrayBuffer && this._boundArrayBuffer.id;
      return bufferID == null ? 0 : this.bufferByteSizes.get(bufferID) || 0;
    }
    return 0;
  }

  bufferSubData(target: GLenum, offset: GLintptr, data: VertexData) {
    const bufferID = this._boundArrayBuffer && this._boundArrayBuffer.id;
    this.ops.push(["bufferSubData", target, bufferID, offset, data && data.length]);
  }

  texParameteri(target: GLenum, pname: GLenum, param: GLint) {
    this.ops.push(["texParameteri", target, pname, param]);
  }

  generateMipmap(target: GLenum) {
    this.ops.push(["generateMipmap", target]);
  }

  texImage2D(...args: TexImageArgs) {
    const textureID = this._boundTexture && this._boundTexture.id;
    this.textureUploads.set(textureID, args.length);
    this.ops.push(["texImage2D", textureID, args.length]);
  }

  enableVertexAttribArray(location: GLint) {
    this.ops.push(["enableVertexAttribArray", location]);
  }

  vertexAttribPointer(location: GLint, size: GLint, type: GLenum, normalized: GLboolean, stride: GLsizei, offset: GLintptr) {
    this.ops.push(["vertexAttribPointer", location, size, type, normalized, stride, offset]);
  }

  disableVertexAttribArray(location: GLint) {
    this.ops.push(["disableVertexAttribArray", location]);
  }

  vertexAttrib2f(location: GLint, x: GLfloat, y: GLfloat) {
    this.ops.push(["vertexAttrib2f", location, x, y]);
  }

  vertexAttrib1f(location: GLint, x: GLfloat) {
    this.ops.push(["vertexAttrib1f", location, x]);
  }

  vertexAttrib4f(location: GLint, x: GLfloat, y: GLfloat, z: GLfloat, w: GLfloat) {
    this.ops.push(["vertexAttrib4f", location, x, y, z, w]);
  }

  drawArrays(mode: GLenum, first: GLint, count: GLsizei) {
    // Element 4 records WHICH program was bound at draw time. Without it a
    // test can only prove that a draw happened, not that the intended shader
    // ran -- the exact blind spot that let a Selena mesh draw through the
    // built-in PBR program undetected.
    this.ops.push(["drawArrays", mode, first, count, this._activeProgram && this._activeProgram.id]);
  }

  // The thick-line world pass (10-runtime-scene-core.js
  // renderSceneWebGLWorldBundle) issues indexed draws. Without this method any
  // scene carrying a LinesGeometry with an explicit width > 1 threw here
  // instead of rendering, so no test could cover a mixed lines+mesh frame.
  drawElements(mode: GLenum, count: GLsizei, type: GLenum, offset: GLintptr) {
    this.ops.push(["drawElements", mode, count, type, offset, this._activeProgram && this._activeProgram.id]);
  }

  uniform4f(location: FakeUniformLocation | null, x: GLfloat, y: GLfloat, z: GLfloat, w: GLfloat) {
    this.ops.push(["uniform4f", location && location.name, x, y, z, w]);
  }

  uniform3f(location: FakeUniformLocation | null, x: GLfloat, y: GLfloat, z: GLfloat) {
    this.ops.push(["uniform3f", location && location.name, x, y, z]);
  }

  uniform1f(location: FakeUniformLocation | null, value: GLfloat) {
    this.ops.push(["uniform1f", location && location.name, value]);
  }

  uniform1i(location: FakeUniformLocation | null, value: GLint) {
    this.ops.push(["uniform1i", location && location.name, value]);
  }

  uniform3fv(location: FakeUniformLocation | null, values: ArrayLike<number>) { this.ops.push(["uniform3fv", location && location.name, Array.from(values)]); }
  uniform4fv(location: FakeUniformLocation | null, values: ArrayLike<number>) { this.ops.push(["uniform4fv", location && location.name, Array.from(values)]); }

  uniform2f(location: FakeUniformLocation | null, x: GLfloat, y: GLfloat) {
    this.ops.push(["uniform2f", location && location.name, x, y]);
  }

  uniform1fv(location: FakeUniformLocation | null, value: ArrayLike<number>) {
    this.ops.push(["uniform1fv", location && location.name, value && value.length, value && Array.from(value).slice(0, 4)]);
  }

  uniformMatrix4fv(location: FakeUniformLocation | null, transpose: GLboolean, value: ArrayLike<number>) {
    this.ops.push(["uniformMatrix4fv", location && location.name, Boolean(transpose), value && value.length]);
  }

  uniformMatrix3fv(location: FakeUniformLocation | null, transpose: GLboolean, value: ArrayLike<number>) {
    this.ops.push(["uniformMatrix3fv", location && location.name, Boolean(transpose), value && value.length]);
  }

  enable(capability: GLenum) {
    this._enabledCapabilities.add(capability);
    this.ops.push(["enable", capability]);
  }

  disable(capability: GLenum) {
    this._enabledCapabilities.delete(capability);
    this.ops.push(["disable", capability]);
  }

  isEnabled(capability: GLenum) {
    return this._enabledCapabilities.has(capability);
  }

  blendFunc(src: GLenum, dst: GLenum) {
    this.ops.push(["blendFunc", src, dst]);
  }
  blendFuncSeparate(srcRGB: GLenum, dstRGB: GLenum, srcAlpha: GLenum, dstAlpha: GLenum) {
    this.ops.push(["blendFuncSeparate", srcRGB, dstRGB, srcAlpha, dstAlpha]);
  }

  depthFunc(mode: GLenum) {
    this.ops.push(["depthFunc", mode]);
  }

  depthMask(flag: GLboolean) {
    this.ops.push(["depthMask", flag]);
  }

  cullFace(face: GLenum) {
    this.ops.push(["cullFace", face]);
  }

  frontFace(mode: GLenum) {
    this.ops.push(["frontFace", mode]);
  }

  deleteBuffer(buffer: FakeBuffer | null) {
    if (buffer && buffer.id != null) {
      this.bufferUploads.delete(buffer.id);
    }
    this.ops.push(["deleteBuffer", buffer && buffer.id]);
  }

  deleteProgram(_program: FakeProgram | null) {
    this.ops.push(["deleteProgram"]);
  }

  deleteShader(shader: FakeShader | null) {
    this.ops.push(["deleteShader", shader && shader.type]);
  }

  deleteFramebuffer(framebuffer: FakeFramebuffer | null) {
    this.ops.push(["deleteFramebuffer", framebuffer && framebuffer.id]);
  }

  deleteTexture(texture: FakeTexture | null) {
    this.ops.push(["deleteTexture", texture && texture.id]);
  }

  getExtension(name: string): FakeWebGLExtension | null {
    if (name === "WEBGL_debug_renderer_info") {
      // Track every request regardless of availability — real browsers
      // (Firefox) log the deprecation warning on the mere getExtension()
      // call, so tests assert on this counter to prove callers only reach
      // for the extension when the plain gl.VENDOR/gl.RENDERER query came
      // back masked/empty.
      this.debugRendererInfoRequests += 1;
      if (!this._disableDebugRendererInfo) {
        return {
          UNMASKED_VENDOR_WEBGL: 0x9245,
          UNMASKED_RENDERER_WEBGL: 0x9246,
        };
      }
      return null;
    }
    if (name === "WEBGL_lose_context") {
      return {
        loseContext: () => {
          this.ops.push(["loseContext"]);
        },
      };
    }
    return null;
  }

  getParameter(param: GLenum): unknown {
    if (param === this.VIEWPORT) return this._viewport.slice();
    if (param === 0x9245) {
      return this._unmaskedVendor;
    }
    if (param === 0x9246) {
      return this._unmaskedRenderer;
    }
    if (param === this.VENDOR) {
      return this._vendor;
    }
    if (param === this.RENDERER) {
      return this._renderer;
    }
    return null;
  }

  // WebGL2 VAO methods (used by PBR post-processing fullscreen quad setup)
  createVertexArray() {
    const vao = { id: "vao-" + this.ops.length };
    this.ops.push(["createVertexArray", vao.id]);
    return vao;
  }
  bindVertexArray(vao: FakeVertexArray | null) {
    this.ops.push(["bindVertexArray", vao && vao.id]);
  }
  deleteVertexArray(vao: FakeVertexArray | null) {
    this.ops.push(["deleteVertexArray", vao && vao.id]);
  }

  // WebGL2 renderbuffer methods (used by post-processing FBO setup)
  createRenderbuffer() {
    const rb = { id: "rb-" + this.ops.length };
    this.ops.push(["createRenderbuffer", rb.id]);
    return rb;
  }
  bindRenderbuffer(target: GLenum, rb: FakeRenderbuffer | null) {
    this.ops.push(["bindRenderbuffer", target, rb && rb.id]);
  }
  renderbufferStorage(target: GLenum, internalFormat: GLenum, width: GLsizei, height: GLsizei) {
    this.ops.push(["renderbufferStorage", target, internalFormat, width, height]);
  }
  framebufferRenderbuffer(target: GLenum, attachment: GLenum, rbTarget: GLenum, rb: FakeRenderbuffer | null) {
    this.ops.push(["framebufferRenderbuffer", target, attachment, rbTarget, rb && rb.id]);
  }

  // WebGL2 instancing (used by instanced mesh path)
  vertexAttribDivisor(location: GLint, divisor: GLuint) {
    this.ops.push(["vertexAttribDivisor", location, divisor]);
  }
  drawArraysInstanced(mode: GLenum, first: GLint, count: GLsizei, instances: GLsizei) {
    this.ops.push(["drawArraysInstanced", mode, first, count, instances]);
  }
  drawElementsInstanced(mode: GLenum, count: GLsizei, type: GLenum, offset: GLintptr, instances: GLsizei) {
    this.ops.push(["drawElementsInstanced", mode, count, type, offset, instances]);
  }

  // WebGL2 draw buffers
  drawBuffers(buffers: GLenum[]) {
    this.ops.push(["drawBuffers", buffers && buffers.length]);
  }

  // WebGL2 additional methods
  renderbufferStorageMultisample(target: GLenum, samples: GLsizei, internalFormat: GLenum, width: GLsizei, height: GLsizei) {
    this.ops.push(["renderbufferStorageMultisample", target, samples, internalFormat, width, height]);
  }
  blitFramebuffer(sx0: GLint, sy0: GLint, sx1: GLint, sy1: GLint, dx0: GLint, dy0: GLint, dx1: GLint, dy1: GLint, mask: GLbitfield, filter: GLenum) {
    this.ops.push(["blitFramebuffer", mask]);
  }
  checkFramebufferStatus(target: GLenum) {
    this.ops.push(["checkFramebufferStatus", target]);
    return this.FRAMEBUFFER_COMPLETE;
  }
  vertexAttribIPointer(location: GLint, size: GLint, type: GLenum, stride: GLsizei, offset: GLintptr) {
    this.ops.push(["vertexAttribIPointer", location, size, type, stride, offset]);
  }
  texStorage3D(target: GLenum, levels: GLsizei, internalFormat: GLenum, width: GLsizei, height: GLsizei, depth: GLsizei) {
    this.ops.push(["texStorage3D", target, levels, internalFormat, width, height, depth]);
  }

  texStorage2D(target: GLenum, levels: GLsizei, internalFormat: GLenum, width: GLsizei, height: GLsizei) {
    this.ops.push(["texStorage2D", target, levels, internalFormat, width, height]);
  }
}

// FakeWebGPUCanvasContext is a minimal double for the GPUCanvasContext
// returned by canvas.getContext("webgpu"). It covers exactly what
// sceneWebGPUProbeCanvasContext (16z-scene-webgpu-probe.ts) and the real
// WebGPU renderer (16a-scene-webgpu.js) call on a canvas context: configure(),
// getCurrentTexture()/createView(), and unconfigure().
class FakeWebGPUCanvasContext {
  declare ops: RecordedCall<{ configure: [descriptor: GPUCanvasConfiguration | null]; unconfigure: []; getCurrentTexture: [] }>[];
  declare configured: GPUCanvasConfiguration | null;

  constructor() {
    this.ops = [];
    this.configured = null;
  }

  configure(descriptor?: GPUCanvasConfiguration | null) {
    this.configured = descriptor || null;
    this.ops.push(["configure", descriptor || null]);
  }

  unconfigure() {
    this.configured = null;
    this.ops.push(["unconfigure"]);
  }

  getCurrentTexture(): { createView(): object } {
    this.ops.push(["getCurrentTexture"]);
    return {
      createView() {
        return { __kind: "canvasTextureView" };
      },
    };
  }
}

function fakeElementMatchesSelector(element: FakeNode | null | undefined, selector: string): boolean {
  if (!element || element.nodeType !== ELEMENT_NODE) {
    return false;
  }
  const groups = String(selector || "").split(",").map((part) => part.trim()).filter(Boolean);
  return groups.some((group) => fakeElementMatchesSelectorGroup(element, group));
}

function fakeElementMatchesSelectorGroup(element: FakeElement, selector: string): boolean {
  let source = String(selector || "").trim();
  if (!source) {
    return false;
  }
  let rejectedByNot = false;
  source = source.replace(/:not\(([^()]*)\)/g, (_match, inner: string) => {
    if (fakeElementMatchesSelectorGroup(element, inner)) {
      rejectedByNot = true;
    }
    return "";
  }).trim();
  if (rejectedByNot || !source) {
    return false;
  }

  const tagMatch = source.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch && element.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) {
    return false;
  }
  for (const idMatch of source.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
    if (element.id !== idMatch[1]) {
      return false;
    }
  }
  const classAttr = element.getAttribute("class") || "";
  const classes = classAttr.split(/\s+/).filter(Boolean);
  for (const classMatch of source.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!classes.includes(classMatch[1])) {
      return false;
    }
  }
  for (const attrMatch of source.matchAll(/\[\s*([^\]\s=]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]/g)) {
    const name = attrMatch[1];
    const expected = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4];
    if (!element.hasAttribute(name)) {
      return false;
    }
    if (expected != null && element.getAttribute(name) !== expected) {
      return false;
    }
  }
  return true;
}

function fakeElementQuerySelectorAll(root: FakeNode | null | undefined, selector: string, includeSelf = false) {
  const matches: FakeElement[] = [];
  const visit = (node: FakeNode | null | undefined, includeNode: boolean) => {
    if (!node || node.nodeType !== ELEMENT_NODE) {
      return;
    }
    if (includeNode && fakeElementMatchesSelector(node, selector)) {
      matches.push(node);
    }
    for (const child of node.childNodes || []) {
      visit(child, true);
    }
  };
  visit(root, includeSelf);
  return matches;
}

type ListenerOptions = boolean | AddEventListenerOptions | null;

// DOM semantics: an options object contributes only its capture flag.
function listenerCaptureFlag(options: ListenerOptions | undefined) {
  return options !== null && typeof options === "object" ? Boolean(options.capture) : Boolean(options);
}

// What a listener receives. Tests and the runtime dispatch plain objects, so
// only the type is sure. A listener that reads more says what it expects:
// (event: { detail: { reason: string } }) => ...
interface FakeEvent { type: string; detail?: Record<string, unknown>; [field: string]: unknown }
// A method's parameter also accepts a narrower type, as the DOM's listeners do.
type FakeListener<Expected = FakeEvent> = { handle(event: Expected & FakeEvent): unknown }["handle"];
interface FakeListenerEntry { listener: FakeListener; capture: boolean; once: boolean }

interface FakeContextCall { kind: string; options: WebGLContextAttributes | null; blockedByWebGPU?: boolean }

interface FakeAnimation {
  keyframes: Keyframe[] | PropertyIndexedKeyframes | null;
  options: number | KeyframeAnimationOptions | undefined;
  cancelled: boolean;
  cancel(): void;
  finished: Promise<void>;
}

// What the runtime's Scene3D code leaves on a mount. The runtime declares no
// types for these records, so each one lists the fields that tests read.
interface SceneObjectRecord {
  id: string;
  kind: string;
  materialKind?: string; texture?: string; renderPass?: string;
  wireframe?: boolean; depthWrite?: boolean;
  opacity?: number; roughness?: number; metalness?: number;
  vertices?: { positions: ArrayLike<number>; indices?: Uint16Array | Uint32Array | null };
  points?: { x: number; y: number; z: number }[];
  parentMatrix?: ArrayLike<number>;
  cutaway?: Float32Array | null; cutawayCrowd?: Float32Array | null;
  customUniforms?: Record<string, unknown>;
  [field: string]: unknown;
}
interface SceneLightRecord {
  id: string;
  kind: string;
  castShadow?: boolean; shadowCascades?: number;
  [field: string]: unknown;
}
interface ScenePointsRecord { id: string; positions: ArrayLike<number>; [field: string]: unknown }
interface ScenePostEffect { kind: string; name?: string; uniforms?: Record<string, unknown>; [field: string]: unknown }
interface SceneModelRecord { id: string; animation: string; mixer?: object | null }

interface SceneState {
  objects: Map<string, SceneObjectRecord>;
  lights: Map<string, SceneLightRecord>;
  points: ScenePointsRecord[];
  postEffects: ScenePostEffect[];
  postFXMaxPixels: number;
  computeGraphs: { module?: { sha256?: string }; params?: Record<string, number> }[];
  waterSystems: object[];
  models: { id: string; src: string; x?: number }[];
  _transitions: { startTime: number; duration: number; entry: object; delta: object; target: object }[];
  _hydratedModelRecords?: { objects: string[] } | null;
  _modelAnimations?: SceneModelRecord[]; _modelSkins?: SceneModelRecord[];
  _modelHydrationGeneration?: number; _modelHydrationPromise?: Promise<unknown> | null;
  _modelHydrationFailed?: boolean; _modelHydrationUncommitted?: boolean;
  _gosxMotionController?: { active: boolean };
}

interface Vector3 { x: number; y: number; z: number }
interface Pose extends Vector3 { heading: number; pitch: number; roll: number }
// The camera that the page reports.
interface SceneCamera extends Vector3 {
  kind: string;
  rotationX: number; rotationY: number; rotationZ: number;
  fov: number; near: number; far: number; zoom: number;
  left: number; right: number; top: number; bottom: number;
}
interface SceneOrbitRequest {
  target?: Vector3;
  minDistance?: number; maxDistance?: number;
  pitchLimit?: number; minPitch?: number; maxPitch?: number;
  minHeight?: number;
}
// The page keeps each field that a request leaves out.
interface SceneCameraRequest extends Partial<SceneCamera> { transitionMS?: number; orbit?: SceneOrbitRequest }
interface SceneCommand { kind: number; objectId?: string | number; data?: object }

// Called before each draw. It returns how far the frame is between two steps.
type SceneFrameHook = (nowMS: number, deltaMS: number, detached?: boolean) => number | void;
interface SceneFrameDriver {
  requestFrame(callback: (nowMS: number, info?: { views: unknown[] }) => void): number;
  cancelFrame(handle: number): void;
  onEnd?(listener: () => void): () => void;
  released?(reason: string): void;
}

interface SceneHandle {
  __gosxScene3DCommandReady: boolean;
  __gosxMotionFrameStats?: { rejected: Record<string, number> };
  applyCommands(commands: SceneCommand[]): Promise<{ applied: boolean }>;
  applyLive(event: string, data: object): Promise<{ applied: boolean }>;
  applyMotionFrame(batches: object[]): unknown;
  updateSceneProps(props: Record<string, unknown>): void;
  getAnimationClock(): { timeSeconds: number; paused: boolean; pending: boolean };
  setAnimationClock(clock: { timeSeconds: unknown; paused?: unknown }): void;
  setFrameHook(hook: SceneFrameHook | null): () => void;
  setFrameDriver(driver: SceneFrameDriver | null): () => void;
  getCamera(): SceneCamera;
  setCamera(camera: SceneCameraRequest): boolean;
  resetCamera(): boolean;
  setOrbit(orbit: SceneOrbitRequest): boolean;
  getFrameStats(): { frames: number; completeFrames: number; tier: string; governed: boolean; [reading: string]: unknown };
  getFrameDiagnostics(): { computeBudgetScale: number; expensivePassCadence: number; executedPasses: string[] };
  getTelemetry(): SceneTelemetry;
  useWebGL(reason: string): Promise<boolean>;
  dispose(): Promise<void>;
}
// A test that needs no scene uses a handle with only the calls it expects.
// The command queue waits for applyCommands and ignores the result.
type StubSceneHandle = Partial<Omit<SceneHandle, "applyCommands">> & { applyCommands?(commands: SceneCommand[]): Promise<unknown> };
interface SceneTelemetry {
  camera: SceneCamera;
  // null when the scene has no orbit controls.
  orbit: { target: Vector3; radius: number; yaw: number; pitch: number } | null;
  selectionID: string;
  lastPick: object | null;
  rendererStats: object | null;
  frameHook: { alpha: number } | null;
  bundle: { builds: number; reuses: number };
}

interface SceneQualityState {
  enabled: boolean;
  mode?: "ladder";
  reason: string;
  validSamples: number;
  measurement: string;
  profile?: object;
}

interface SceneBackendTruth {
  backend: string;
  adapter?: string;
  adapterInfo?: { vendor?: string; architecture?: string; device?: string; description?: string };
}

type WaterFrameCount = "ActiveCausticsResolution" | "ActiveObjectShadowResolution" | "CausticsResolution" | "DrawVertices"
  | "DropDispatches" | "DroppedTicksThisFrame" | "LastDropEventID" | "LastObjectDisplacementEventID"
  | "ManifestShaderSystems" | "NormalDispatches" | "ObjectShadowResolution" | "QualityRevision" | "SampledStateCopies"
  | "SampledStateSyncSeq" | "SimulationCatchUpCap" | "SimulationTickSeq" | "SimulationTicks" | "SolverSubsteps"
  | "SurfaceAboveDrawCalls" | "SurfaceBelowDrawCalls" | "SurfaceResolution" | "Vertices";
// The renderer clears the readings before each frame, and sets those that apply.
interface WebGPUFrameStats extends Partial<Record<`water${WaterFrameCount}`, number>> {
  frameSeq: number;
  bundleState?: string;
  computeParticleDrawCalls?: number; computeParticleSoftDrawCalls?: number;
  crowdAgents?: number; crowdBatches?: number; crowdCulling?: boolean; crowdOcclusion?: boolean;
  meshDrawCalls?: number; shadowCasterDraws?: number;
  postChain?: string; postEffects?: number;
  sampleCount?: number;
  taaActive?: number; taaHistoryValid?: number;
  waterQualityTier?: string;
}

interface FluidObjectState {
  pointerMode: string;
  objects: Record<string, { velocity: { x: number; y: number; z: number } }>;
}

// The DOM that lies over a canvas board. An item keeps what it last wrote, so
// that a frame without a change writes nothing.
interface FakeBoardItem extends FakeElement {
  _gosxText?: string; _gosxMarkup?: string;
  _gosxColor?: string; _gosxFont?: string; _gosxTransform?: string;
}
interface FakeBoardLayer extends FakeElement { childNodes: FakeBoardItem[] }

interface FakeElement {
  __gosxScene3DState?: SceneState;
  get __gosxScene3DHandle(): SceneHandle | undefined;
  set __gosxScene3DHandle(handle: StubSceneHandle | undefined);
  __gosxScene3DOwner?: object;
  __gosxScene3DSentinels?: Map<string, FakeElement>;
  __gosxScene3DCSSRevision?: number;
  __gosxScene3DScheduleCounts?: Record<string, number>;
  __gosxScene3DQualityState?: SceneQualityState;
  __gosxScene3DRenderBackendTruth?: SceneBackendTruth;
  __gosxScene3DWebGPUStats?: WebGPUFrameStats;
  __gosxScene3DWebGPUProof?: { frameSeq: number };
  __gosxScene3DWebGLStats?: { softDrawCalls: number };
  __gosxScene3DRetainedGeometryStats?: { hits: number; misses: number; uploadCalls: number; cacheEntries: number };
  __gosxScene3DWebGLTAAReadback?: { read: string; format: string; channels: Record<"r" | "g" | "b" | "a", string> };
  __gosxScene3DFluidObjectState?: FluidObjectState;
  __gosxScene3DFluidObjectControls?: object;
  __gosxBoardLabelLayer?: FakeBoardLayer;
  __gosxBoardHTMLLayer?: FakeBoardLayer;
  __gosxResizeObserver?: FakeResizeObserver;
  __gosxOceanWater?: Float64Array;
  __gosxOceanWaterSinks?: Set<(water: Float64Array) => void>;
  // On a form while the navigation script submits it.
  __gosxSubmitPromise?: Promise<unknown>;
  // The fake tree does not compute it. A test sets it for code that reads it.
  isConnected?: boolean;
}

// A plain object. A test of the setProperty calls gives an element a style that has them.
type StyleName = { [Name in keyof CSSStyleDeclaration]: CSSStyleDeclaration[Name] extends string ? Name : never }[keyof CSSStyleDeclaration];
interface FakeStyle extends Partial<Record<Extract<StyleName, string>, string>> {
  [customProperty: `--${string}`]: string;
  setProperty?(name: string, value: string, priority?: string): unknown;
  removeProperty?(name: string): unknown;
}

class FakeElement {
  declare readonly nodeType: typeof ELEMENT_NODE;
  declare tagName: string;
  declare ownerDocument: OwnerDocument;
  declare parentNode: FakeParentNode | null;
  declare childNodes: FakeChildNode[];
  declare attributes: Map<string, string>;
  declare dataset: DOMStringMap;
  declare listeners: Map<string, FakeListenerEntry[]>;
  declare value: string;
  declare selectionStart: number; declare selectionEnd: number; declare selectionDirection?: string;
  declare setSelectionRange?: (start: number, end: number, direction?: string) => void;
  declare width: number; declare height: number;
  declare style: FakeStyle;
  declare _canvasContext: FakeCanvasContext2D | null;
  declare _webglContext: FakeWebGLContext | null;
  declare _webgpuContext?: Partial<FakeWebGPUCanvasContext> | null;
  declare _capturedPointerID: number | null;
  declare focusCalls: [options?: FocusOptions][];
  declare scrollIntoViewCalls: [options: ScrollIntoViewOptions][];
  declare requestSubmitCalls: [submitter: FakeElement | null][];
  declare pointerLockCalls: [options: PointerLockOptions | null][];
  declare clickCalls: [][]; declare submitCalls: [][]; declare loadCalls: [][]; declare playCalls: [][];
  declare pauseCalls: [][]; declare fullscreenCalls: [][];
  declare animateCalls: FakeAnimation[];
  declare _innerHTML: string | null;
  // Media elements only.
  declare paused: boolean; declare ended: boolean; declare muted: boolean;
  declare volume: number; declare playbackRate: number; declare currentTime: number; declare duration: number;
  declare readyState: number;
  declare error: { code?: number; message?: string } | null;
  declare buffered: TimeRanges;
  declare _canPlayTypes: Record<string, string>;
  // Set by getContext.
  declare lastContextKind?: string;
  declare lastContextOptions?: WebGLContextAttributes | null;
  declare contextCalls?: FakeContextCall[];
  // Set by the tests and the runtime on the tags that use them.
  declare src?: string; declare type?: string; declare nonce?: string;
  declare content?: string | FakeDocumentFragment;
  declare form?: FakeElement | null; declare formAction?: string; declare formMethod?: string;
  declare checked?: boolean; declare disabled?: boolean; declare readOnly?: boolean; declare selectedIndex?: number;
  declare files?: FakeFile[];
  declare open?: boolean; declare hidden?: boolean;
  declare clientWidth?: number; declare clientHeight?: number;
  declare scrollTop?: number; declare scrollLeft?: number; declare scrollWidth?: number; declare scrollHeight?: number;
  declare sheet?: object | null;
  declare computedStyle?: ComputedStyleFixture;
  declare classList?: { add(name: string): void; remove(name: string): void; contains(name: string): boolean };
  declare showPopover?: () => void;
  declare seekable?: TimeRanges;
  declare requestPictureInPicture?: () => Promise<unknown>; declare requestPictureInPictureCalls?: number;
  // The runtime's own handlers read no event, so a test may fire them without one.
  declare onload?: { handle(event?: object): void }["handle"] | null;
  declare onerror?: ((error?: unknown) => void) | null;
  declare append?: (...nodes: FakeNode[]) => void;
  declare transferControlToOffscreen?: () => object;
  // Notes that the tests keep on an element.
  declare __corpusKey?: string; declare __handle?: FakeElement; declare __webgpuClaimed?: boolean;
  declare properties?: Map<string, string>;

  constructor(tagName: string, ownerDocument?: OwnerDocument) {
    this.nodeType = ELEMENT_NODE;
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.value = "";
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.width = 0;
    this.height = 0;
    this.style = {};
    this._canvasContext = null;
    this._webglContext = null;
    this._capturedPointerID = null;
    this.focusCalls = [];
    this.scrollIntoViewCalls = [];
    this.clickCalls = [];
    this.requestSubmitCalls = [];
    this.submitCalls = [];
    this.loadCalls = [];
    this.playCalls = [];
    this.pauseCalls = [];
    this.fullscreenCalls = [];
    this.pointerLockCalls = [];
    this.animateCalls = [];
    this._innerHTML = null;
    this.paused = true;
    this.ended = false;
    this.muted = false;
    this.volume = 1;
    this.playbackRate = 1;
    this.currentTime = 0;
    this.duration = 0;
    this.readyState = 0;
    this.error = null;
    this.buffered = {
      length: 0,
      start() {
        return 0;
      },
      end() {
        return 0;
      },
    };
    this._canPlayTypes = Object.create(null);
  }

  get id(): string {
    return this.getAttribute("id") || "";
  }

  set id(value: string) {
    this.setAttribute("id", value);
  }

  get parentElement(): FakeElement | null {
    return this.parentNode && this.parentNode.nodeType === ELEMENT_NODE ? this.parentNode : null;
  }

  closest(selector: string): FakeElement | null {
    for (let element: FakeElement | null = this; element; element = element.parentElement) {
      if (fakeElementMatchesSelector(element, selector)) return element;
    }
    return null;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get children() {
    return this.childNodes.filter((child) => child.nodeType === ELEMENT_NODE);
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string | null | undefined) {
    this._innerHTML = null;
    this.childNodes = [];
    const textNode = new FakeTextNode(value, this.ownerDocument);
    textNode.parentNode = this;
    this.childNodes.push(textNode);
  }

  get innerHTML(): string {
    if (this._innerHTML != null) {
      return this._innerHTML;
    }
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set innerHTML(value: string | null | undefined) {
    this._innerHTML = String(value == null ? "" : value);
    this.childNodes = [];
    const text = fakeHTMLText(this._innerHTML);
    if (text !== "") {
      const textNode = new FakeTextNode(text, this.ownerDocument);
      textNode.parentNode = this;
      this.childNodes.push(textNode);
    }
  }

  appendChild<T extends FakeNode>(node: T): T {
    if (node.nodeType === DOCUMENT_FRAGMENT_NODE) {
      while (node.firstChild) {
        this.appendChild(node.firstChild);
      }
      return node;
    }

    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }

    node.parentNode = this;
    this._innerHTML = null;
    if (this.ownerDocument) {
      adoptNode(node, this.ownerDocument);
    }
    this.childNodes.push(node);

    if (node.nodeType === ELEMENT_NODE && this.ownerDocument) {
      this.ownerDocument.indexNode(node);
    }

    if (
      node.nodeType === ELEMENT_NODE &&
      node.tagName === "SCRIPT" &&
      (this.tagName === "HEAD" || this.tagName === "HTML") &&
      this.ownerDocument &&
      typeof this.ownerDocument.scriptLoader === "function"
    ) {
      const src = node.src || node.getAttribute("src");
      if (src) {
        this.ownerDocument.scriptLoader(src, node);
      }
    }

    if (
      node.nodeType === ELEMENT_NODE &&
      node.tagName === "SCRIPT" &&
      this.ownerDocument &&
      typeof this.ownerDocument.inlineScriptLoader === "function" &&
      !node.getAttribute("src") &&
      node.getAttribute("data-gosx-navigation-replayed") === "true"
    ) {
      this.ownerDocument.inlineScriptLoader(node);
    }

    return node;
  }

  removeChild<T extends FakeChildNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
      this._innerHTML = null;
    }
    return node;
  }

  insertBefore<T extends FakeNode>(node: T, before?: FakeChildNode | null): T {
    if (!before) {
      return this.appendChild(node);
    }
    if (node.nodeType === DOCUMENT_FRAGMENT_NODE) {
      while (node.firstChild) {
        this.insertBefore(node.firstChild, before);
      }
      return node;
    }
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    const idx = this.childNodes.indexOf(before);
    if (idx < 0) {
      return this.appendChild(node);
    }
    node.parentNode = this;
    this._innerHTML = null;
    if (this.ownerDocument) {
      adoptNode(node, this.ownerDocument);
    }
    this.childNodes.splice(idx, 0, node);
    if (node.nodeType === ELEMENT_NODE && this.ownerDocument) {
      this.ownerDocument.indexNode(node);
    }
    if (
      node.nodeType === ELEMENT_NODE &&
      node.tagName === "SCRIPT" &&
      this.ownerDocument &&
      typeof this.ownerDocument.inlineScriptLoader === "function" &&
      !node.getAttribute("src") &&
      node.getAttribute("data-gosx-navigation-replayed") === "true"
    ) {
      this.ownerDocument.inlineScriptLoader(node);
    }
    return node;
  }

  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
    if (String(name).startsWith("data-")) {
      const datasetKey = String(name)
        .slice(5)
        .replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      this.dataset[datasetKey] = String(value);
    }
    if (name === "id" && this.ownerDocument) {
      this.ownerDocument.indexNode(this);
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  hasAttribute(name: string) {
    return this.attributes.has(name);
  }

  matches(selector: string) {
    return fakeElementMatchesSelector(this, selector);
  }

  querySelectorAll(selector: string) {
    return fakeElementQuerySelectorAll(this, selector, false);
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] || null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener<E = FakeEvent>(type: string, listener: FakeListener<E>, capture?: ListenerOptions) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type)!.push({
      listener,
      capture: listenerCaptureFlag(capture),
      once: Boolean(capture !== null && typeof capture === "object" && capture.once),
    });
  }

  removeEventListener<E = FakeEvent>(type: string, listener: FakeListener<E>, capture?: ListenerOptions) {
    const current = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      current.filter((entry) => entry.listener !== listener || entry.capture !== listenerCaptureFlag(capture)),
    );
  }

  listenerCount(type: string) {
    return (this.listeners.get(type) || []).length;
  }

  contains(node: FakeNode | null | undefined) {
    let current = node;
    while (current) {
      if (current === this) {
        return true;
      }
      current = current.parentNode;
    }
    return false;
  }

  focus(...args: [options?: FocusOptions]) {
    this.focusCalls.push(args);
    this.ownerDocument!.activeElement = this;
  }

  scrollIntoView(...args: [options: ScrollIntoViewOptions]) {
    this.scrollIntoViewCalls.push(args);
  }

  getBoundingClientRect(): FakeRect {
    return {
      left: 0,
      top: 0,
      width: this.width,
      height: this.height,
      right: this.width,
      bottom: this.height,
    };
  }

  getContext(kind: "2d", options?: object | null): FakeCanvasContext2D | null;
  getContext(kind: "webgl" | "experimental-webgl" | "webgl2", options?: WebGLContextAttributes | null): FakeWebGLContext | null;
  getContext(kind: "webgpu", options?: object | null): Partial<FakeWebGPUCanvasContext> | null;
  getContext(kind: string, options?: WebGLContextAttributes | null): FakeCanvasContext2D | FakeWebGLContext | Partial<FakeWebGPUCanvasContext> | null;
  getContext(kind: string, options?: WebGLContextAttributes | null) {
    if (this.tagName !== "CANVAS") {
      return null;
    }
    this.lastContextKind = kind;
    this.lastContextOptions = options || null;
    this.contextCalls = this.contextCalls || [];
    this.contextCalls.push({ kind, options: options || null });
    if (kind === "2d") {
      if (this.ownerDocument && this.ownerDocument.disableCanvas2D) {
        return null;
      }
      if (!this._canvasContext) {
        this._canvasContext = new FakeCanvasContext2D(this.ownerDocument);
      }
      return this._canvasContext;
    }
    if ((kind === "webgl" || kind === "experimental-webgl") && this.ownerDocument && typeof this.ownerDocument.createWebGLContext === "function") {
      if (!this._webglContext) {
        this._webglContext = this.ownerDocument.createWebGLContext();
      }
      return this._webglContext;
    }
    if (kind === "webgl2" && this.ownerDocument && typeof this.ownerDocument.createWebGL2Context === "function") {
      if (!this._webglContext) {
        this._webglContext = this.ownerDocument.createWebGL2Context();
      }
      return this._webglContext;
    }
    if (kind === "webgpu" && this.ownerDocument && typeof this.ownerDocument.createWebGPUContext === "function") {
      if (!this._webgpuContext) {
        this._webgpuContext = this.ownerDocument.createWebGPUContext();
      }
      return this._webgpuContext;
    }
    return null;
  }

  setPointerCapture(pointerID: number) {
    this._capturedPointerID = pointerID;
  }

  hasPointerCapture(pointerID: number) {
    return this._capturedPointerID === pointerID;
  }

  releasePointerCapture(pointerID: number) {
    if (this._capturedPointerID === pointerID) {
      this._capturedPointerID = null;
    }
  }

  dispatchEvent<E extends FakeEvent>(event: E) {
    const listeners = (this.listeners.get(event.type) || []).slice();
    for (const entry of listeners) {
      if (entry.once) this.removeEventListener(event.type, entry.listener, entry.capture);
      entry.listener(event);
    }
    return true;
  }

  click() {
    this.clickCalls.push([]);
  }

  requestSubmit(submitter?: FakeElement | null) {
    this.requestSubmitCalls.push([submitter || null]);
  }

  submit() {
    this.submitCalls.push([]);
  }

  load() {
    this.loadCalls.push([]);
  }

  play() {
    this.playCalls.push([]);
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.pauseCalls.push([]);
    this.paused = true;
  }

  animate(keyframes: FakeAnimation["keyframes"], options?: FakeAnimation["options"]) {
    const animation: FakeAnimation = {
      keyframes,
      options,
      cancelled: false,
      cancel() {
        this.cancelled = true;
      },
      finished: Promise.resolve(),
    };
    this.animateCalls.push(animation);
    return animation;
  }

  canPlayType(type: string) {
    return this._canPlayTypes[String(type)] || "";
  }

  setCanPlayType(type: string, value: string | null) {
    this._canPlayTypes[String(type)] = String(value == null ? "" : value);
  }

  requestFullscreen() {
    this.fullscreenCalls.push([]);
    if (this.ownerDocument) {
      this.ownerDocument.fullscreenElement = this;
      this.ownerDocument.dispatchEvent({ type: "fullscreenchange", target: this });
    }
    return Promise.resolve();
  }

  requestPointerLock(options?: PointerLockOptions | null): Promise<void> | undefined {
    this.pointerLockCalls.push([options || null]);
    if (this.ownerDocument) {
      this.ownerDocument.pointerLockElement = this;
      this.ownerDocument.dispatchEvent({ type: "pointerlockchange", target: this });
    }
    return undefined;
  }

  cloneNode(deep?: boolean): FakeElement {
    const clone = new FakeElement(this.tagName.toLowerCase(), this.ownerDocument);
    for (const [name, value] of this.attributes.entries()) {
      clone.setAttribute(name, value);
    }
    clone.value = this.value;
    clone.selectionStart = this.selectionStart;
    clone.selectionEnd = this.selectionEnd;
    clone.paused = this.paused;
    clone.ended = this.ended;
    clone.muted = this.muted;
    clone.volume = this.volume;
    clone.playbackRate = this.playbackRate;
    clone.currentTime = this.currentTime;
    clone.duration = this.duration;
    clone.readyState = this.readyState;
    clone.error = this.error;
    clone.buffered = this.buffered;
    clone._canPlayTypes = Object.assign(Object.create(null), this._canPlayTypes);
    if (deep) {
      for (const child of this.childNodes) {
        clone.appendChild(child.cloneNode(true));
      }
    }
    return clone;
  }
}

function adoptNode(node: FakeNode, ownerDocument: FakeDocument) {
  node.ownerDocument = ownerDocument;
  if (node.nodeType === ELEMENT_NODE) {
    for (const child of node.childNodes) {
      adoptNode(child, ownerDocument);
    }
  }
}

class FakeDocument {
  declare readyState: string;
  declare visibilityState: string;
  declare byID: Map<string, FakeElement>;
  declare eventListeners: Map<string, FakeListener[]>;
  declare dispatchedEvents: FakeEvent[];
  declare documentElement: FakeElement;
  declare head: FakeElement;
  declare body: FakeElement;
  declare activeElement: FakeElement | null;
  declare fullscreenElement: FakeElement | null;
  declare pointerLockElement: FakeElement | null;
  declare title: string;
  declare disableCanvas2D: boolean;
  declare createWebGLContext: (() => FakeWebGLContext | null) | null;
  declare createWebGL2Context?: () => FakeWebGLContext | null;
  declare createWebGPUContext?: () => Partial<FakeWebGPUCanvasContext> | null;
  declare scriptLoader: ((src: string, script: FakeElement) => void) | null;
  declare inlineScriptLoader?: (script: FakeElement) => void;
  declare measureText?: (text: string, font: string) => number;
  declare fonts?: FakeFontSet;
  // Set by the tests that need them.
  declare hidden?: boolean; declare baseURI?: string;
  declare currentScript?: FakeElement | null; declare scripts?: FakeElement[];
  declare styleSheets?: object[];
  declare pictureInPictureElement?: FakeElement | null; declare pictureInPictureEnabled?: boolean;
  declare exitPictureInPicture?: () => Promise<unknown>;
  declare startViewTransition?: (commit: () => unknown) => object;

  constructor() {
    this.readyState = "complete";
    this.visibilityState = "visible";
    this.byID = new Map();
    this.eventListeners = new Map();
    this.dispatchedEvents = [];
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    this.fullscreenElement = null;
    this.pointerLockElement = null;
    this.title = "";
    this.disableCanvas2D = false;
    this.createWebGLContext = null;
    // Set by createContext to simulate <script src> loading from fetchRoutes.
    this.scriptLoader = null;
  }

  createElement(tagName: string) {
    return new FakeElement(tagName, this);
  }

  createTextNode(text: string) {
    return new FakeTextNode(text, this);
  }

  createDocumentFragment() {
    return new FakeDocumentFragment(this);
  }

  getElementById(id: string) {
    return this.byID.get(id) || null;
  }

  querySelectorAll(selector: string) {
    return fakeElementQuerySelectorAll(this.documentElement, selector, true);
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener<E = FakeEvent>(type: string, listener: FakeListener<E>) {
    if (!this.eventListeners.has(type)) {
      this.eventListeners.set(type, []);
    }
    this.eventListeners.get(type)!.push(listener);
  }

  removeEventListener<E = FakeEvent>(type: string, listener: FakeListener<E>) {
    const current = this.eventListeners.get(type) || [];
    this.eventListeners.set(
      type,
      current.filter((entry) => entry !== listener),
    );
  }

  dispatchEvent<E extends FakeEvent>(event: E) {
    this.dispatchedEvents.push(event);
    const listeners = this.eventListeners.get(event.type) || [];
    for (const listener of listeners) {
      listener(event);
    }
    return true;
  }

  exitFullscreen() {
    this.fullscreenElement = null;
    this.dispatchEvent({ type: "fullscreenchange", target: this });
    return Promise.resolve();
  }

  exitPointerLock() {
    this.pointerLockElement = null;
    this.dispatchEvent({ type: "pointerlockchange", target: this });
  }

  indexNode(node: FakeNode) {
    if (node.nodeType !== ELEMENT_NODE) {
      return;
    }
    if (node.id) {
      this.byID.set(node.id, node);
    }
    for (const child of node.children) {
      this.indexNode(child);
    }
  }
}

class FakeFontSet {
  declare listeners: Map<string, FakeListener[]>;
  declare ready: Promise<unknown> | null;

  constructor() {
    this.listeners = new Map();
    this.ready = null;
  }

  addEventListener<E = FakeEvent>(type: string, listener: FakeListener<E>) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type)!.push(listener);
  }

  dispatch(type: string) {
    const listeners = this.listeners.get(type) || [];
    for (const listener of listeners) {
      listener({ type });
    }
  }
}

interface FakeRect { left?: number; top?: number; width?: number; height?: number; right?: number; bottom?: number }
interface FakeResizeEntry { target: FakeElement; contentRect: FakeRect }

class FakeResizeObserver {
  declare callback: (entries: FakeResizeEntry[]) => void;
  declare targets: Set<FakeElement>;

  constructor(callback: (entries: FakeResizeEntry[]) => void) {
    this.callback = callback;
    this.targets = new Set();
  }

  observe(target: FakeElement) {
    this.targets.add(target);
  }

  unobserve(target: FakeElement) {
    this.targets.delete(target);
  }

  disconnect() {
    this.targets.clear();
  }

  trigger(targets?: FakeElement[]) {
    const list = Array.isArray(targets) && targets.length > 0 ? targets : Array.from(this.targets);
    this.callback(list.map((target) => ({
      target,
      contentRect: target && typeof target.getBoundingClientRect === "function"
        ? target.getBoundingClientRect()
        : { width: 0, height: 0 },
    })));
  }
}

interface FakeIntersectionEntry { target: object; isIntersecting: boolean; intersectionRatio?: number }

class FakeIntersectionObserver {
  declare callback: (entries: FakeIntersectionEntry[]) => void;
  declare options: IntersectionObserverInit;
  declare targets: Set<FakeElement>;

  constructor(callback: (entries: FakeIntersectionEntry[]) => void, options: IntersectionObserverInit = {}) {
    this.callback = callback;
    this.options = options;
    this.targets = new Set();
  }

  observe(target: FakeElement) {
    this.targets.add(target);
  }

  disconnect() {
    this.targets.clear();
  }

  trigger(entries?: FakeIntersectionEntry[]) {
    let list = entries;
    if (!Array.isArray(list) || list.length === 0) {
      list = Array.from(this.targets).map((target) => ({
        target,
        isIntersecting: true,
        intersectionRatio: 1,
      }));
    } else if (list[0] && !Object.prototype.hasOwnProperty.call(list[0], "target")) {
      list = list.map((target) => ({
        target,
        isIntersecting: true,
        intersectionRatio: 1,
      }));
    }
    this.callback(list);
  }
}

interface FakeMutationRecord { target?: FakeNode; type: string; attributeName?: string; removedNodes?: FakeNode[] }

class FakeMutationObserver {
  declare callback: (records: FakeMutationRecord[]) => void;
  declare targets: Set<FakeNode>;
  declare options: { target: FakeNode; options: MutationObserverInit }[];

  constructor(callback: (records: FakeMutationRecord[]) => void) {
    this.callback = callback;
    this.targets = new Set();
    this.options = [];
  }

  observe(target: FakeNode, options: MutationObserverInit = {}) {
    this.targets.add(target);
    this.options.push({ target, options });
  }

  disconnect() {
    this.targets.clear();
    this.options = [];
  }

  trigger(records?: FakeMutationRecord[]) {
    const list = Array.isArray(records) && records.length > 0 ? records : Array.from(this.targets).map((target) => ({
      target,
      type: "attributes",
      attributeName: "class",
    }));
    this.callback(list);
  }
}

class FakeListenerTarget {
  declare listeners: Map<string, FakeListener[]>;

  constructor() {
    this.listeners = new Map();
  }

  addEventListener<E = FakeEvent>(type: string, listener: FakeListener<E>) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type)!.push(listener);
  }

  removeEventListener<E = FakeEvent>(type: string, listener: FakeListener<E>) {
    const current = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      current.filter((entry) => entry !== listener),
    );
  }

  dispatchEvent<E extends FakeEvent>(event: E) {
    const current = this.listeners.get(event.type) || [];
    for (const listener of current) {
      listener(event);
    }
    return true;
  }

  listenerCount(type: string) {
    return (this.listeners.get(type) || []).length;
  }
}

class FakeMediaQueryList extends FakeListenerTarget {
  declare media: string;
  declare matches: boolean;

  constructor(query: string, matches: boolean) {
    super();
    this.media = String(query);
    this.matches = Boolean(matches);
  }

  addListener<E = FakeEvent>(listener: FakeListener<E>) {
    this.addEventListener("change", listener);
  }

  removeListener<E = FakeEvent>(listener: FakeListener<E>) {
    this.removeEventListener("change", listener);
  }

  dispatch(matches?: boolean) {
    if (typeof matches === "boolean") {
      this.matches = matches;
    }
    this.dispatchEvent({
      type: "change",
      media: this.media,
      matches: this.matches,
    });
  }
}

interface FakeResponseInit {
  ok?: boolean;
  status?: number;
  text?: string;
  bytes?: number[] | Uint8Array;
  url?: string;
  headers?: Record<string, string>;
}

// What a route answers a fetch or a <script src> with. A handler computes its
// answer. Being a function, it has no text or status of its own.
interface FetchReply extends FakeResponseInit { delayMs?: number }
type FetchAnswer = FetchReply | null | undefined;
type FetchHandler = { answer(url: string, init: FakeFetchInit, callCount: number): FetchAnswer | Promise<FetchAnswer> }["answer"]
  & { text?: undefined; status?: undefined; delayMs?: undefined };
type FetchRoute = FetchReply | FetchHandler;

// A test that reads the bodies names the kind that its page sends:
// createContext<unknown, FakeFormData>({ ... }).
type FetchBody = string | FakeFormData | URLSearchParams | null;
interface FakeFetchInit<Body extends FetchBody = FetchBody> extends Omit<RequestInit, "body" | "headers"> {
  headers?: Record<string, string>;
  body?: Body;
}

class FakeResponse {
  declare ok: boolean;
  declare status: number;
  declare url: string;
  declare headers: { get(name: string): string | null };
  declare _text: string;
  declare _bytes: number[] | Uint8Array;
  declare _headers: Record<string, string>;

  constructor(options: FakeResponseInit) {
    this.ok = options.ok !== false;
    this.status = options.status || 200;
    this._text = options.text || "";
    this._bytes = options.bytes || [];
    this.url = options.url || "";
    const headerEntries = Object.entries(options.headers || {}).map(([key, value]): [string, string] => [String(key).toLowerCase(), String(value)]);
    const headerMap = new Map(headerEntries);
    this._headers = Object.fromEntries(headerEntries);
    this.headers = {
      get(name: string) {
        return headerMap.get(String(name || "").toLowerCase()) || null;
      },
    };
  }

  clone() {
    return new FakeResponse({
      ok: this.ok,
      status: this.status,
      text: this._text,
      bytes: this._bytes.slice(),
      url: this.url,
      headers: this._headers,
    });
  }

  async text() {
    return this._text;
  }

  async json() {
    return JSON.parse(this._text || "null");
  }

  async arrayBuffer() {
    return Uint8Array.from(this._bytes).buffer;
  }
}

// Derives the WASM runtime asset hash a manifest fixture should carry from the
// actual bytes its fetch route serves, mirroring what verifyAssetHash() in
// client/runtime/wasm/loader.ts computes from the real fetched artifact. This
// keeps the fixture hash honest instead of pinning it to a constant that
// would pass regardless of which bytes the route serves.
function runtimeAssetHashForRoute(route: FetchRoute | undefined) {
  const bytes = typeof route === "function" ? [] : route?.bytes || [];
  return nodeCrypto.createHash("sha256").update(Buffer.from(Uint8Array.from(bytes))).digest("hex").slice(0, 16);
}

function buildMinimalGLBBytes() {
  const positions = new Float32Array([
    0, 0.75, 0,
    -0.65, -0.45, 0.3,
    0.7, -0.35, -0.2,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.alloc(80);
  Buffer.from(positions.buffer).copy(bin, 0);
  Buffer.from(normals.buffer).copy(bin, 36);
  Buffer.from(indices.buffer).copy(bin, 72);

  const gltf = {
    asset: { version: "2.0", generator: "runtime-test" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{
      name: "runner",
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1 },
        indices: 2,
        material: 0,
      }],
    }],
    materials: [{
      pbrMetallicRoughness: {
        baseColorFactor: [0.49, 0.78, 1, 1],
        metallicFactor: 0.08,
        roughnessFactor: 0.72,
      },
    }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-0.65, -0.45, -0.2],
        max: [0.7, 0.75, 0.3],
      },
      {
        bufferView: 1,
        componentType: 5126,
        count: 3,
        type: "VEC3",
      },
      {
        bufferView: 2,
        componentType: 5123,
        count: 3,
        type: "SCALAR",
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 72, byteLength: 8, target: 34963 },
    ],
    buffers: [{ byteLength: 80 }],
  };

  let json = Buffer.from(JSON.stringify(gltf), "utf8");
  while (json.length % 4 !== 0) {
    json = Buffer.concat([json, Buffer.from(" ")]);
  }

  const totalLength = 12 + 8 + json.length + 8 + bin.length;
  const glb = Buffer.alloc(totalLength);
  let offset = 0;
  glb.writeUInt32LE(0x46546c67, offset); offset += 4;
  glb.writeUInt32LE(2, offset); offset += 4;
  glb.writeUInt32LE(totalLength, offset); offset += 4;
  glb.writeUInt32LE(json.length, offset); offset += 4;
  glb.writeUInt32LE(0x4E4F534A, offset); offset += 4;
  json.copy(glb, offset); offset += json.length;
  glb.writeUInt32LE(bin.length, offset); offset += 4;
  glb.writeUInt32LE(0x004E4942, offset); offset += 4;
  bin.copy(glb, offset);
  return Array.from(glb);
}

interface GLTFBufferView { buffer: number; byteOffset: number; byteLength: number; target?: number }

function buildPointLineGLBBytes() {
  const chunks: Buffer[] = [];
  const bufferViews: GLTFBufferView[] = [];
  let byteOffset = 0;

  function alignBuffer() {
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad));
      byteOffset += pad;
    }
  }

  function appendTypedArray(typed: ArrayBufferView, target?: number) {
    alignBuffer();
    const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    const view: GLTFBufferView = { buffer: 0, byteOffset, byteLength: bytes.length };
    if (target) {
      view.target = target;
    }
    const viewIndex = bufferViews.length;
    bufferViews.push(view);
    chunks.push(bytes);
    byteOffset += bytes.length;
    return viewIndex;
  }

  const pointPositions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]);
  const pointColors = new Uint8Array([
    255, 0, 0, 255,
    0, 255, 0, 192,
    0, 0, 255, 128,
  ]);
  const pointSizes = new Float32Array([2, 3, 4]);
  const linePositions = new Float32Array([
    -1, -1, 0,
    0, 1, 0,
    1, -1, 0,
  ]);
  const lineIndices = new Uint16Array([0, 1, 1, 2]);

  const pointPositionView = appendTypedArray(pointPositions, 34962);
  const pointColorView = appendTypedArray(pointColors, 34962);
  const pointSizeView = appendTypedArray(pointSizes, 34962);
  const linePositionView = appendTypedArray(linePositions, 34962);
  const lineIndexView = appendTypedArray(lineIndices, 34963);
  alignBuffer();

  const bin = Buffer.concat(chunks);
  const gltf = {
    asset: { version: "2.0", generator: "runtime-test-points-lines" },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: "point-node", mesh: 0, translation: [1, 0.5, 0] },
      { name: "line-node", mesh: 1 },
    ],
    meshes: [
      {
        name: "spark-field",
        primitives: [{
          mode: 0,
          attributes: { POSITION: 0, COLOR_0: 1, _POINT_SIZE: 2 },
          material: 0,
          extras: {
            gosx: {
              id: "sparks",
              style: "glow",
              opacity: 0.75,
              blendMode: "additive",
              live: ["palette"],
            },
          },
        }],
      },
      {
        name: "filament",
        primitives: [{
          mode: 1,
          attributes: { POSITION: 3 },
          indices: 4,
          material: 0,
          extras: { gosx: { id: "filament-lines" } },
        }],
      },
    ],
    materials: [{
      pbrMetallicRoughness: {
        baseColorFactor: [0.5, 0.75, 1, 0.8],
        metallicFactor: 0,
        roughnessFactor: 0.6,
      },
      alphaMode: "BLEND",
    }],
    accessors: [
      { bufferView: pointPositionView, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: pointColorView, componentType: 5121, count: 3, type: "VEC4", normalized: true },
      { bufferView: pointSizeView, componentType: 5126, count: 3, type: "SCALAR" },
      { bufferView: linePositionView, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: lineIndexView, componentType: 5123, count: 4, type: "SCALAR" },
    ],
    bufferViews,
    buffers: [{ byteLength: bin.length }],
  };

  let json = Buffer.from(JSON.stringify(gltf), "utf8");
  while (json.length % 4 !== 0) {
    json = Buffer.concat([json, Buffer.from(" ")]);
  }

  const totalLength = 12 + 8 + json.length + 8 + bin.length;
  const glb = Buffer.alloc(totalLength);
  let offset = 0;
  glb.writeUInt32LE(0x46546c67, offset); offset += 4;
  glb.writeUInt32LE(2, offset); offset += 4;
  glb.writeUInt32LE(totalLength, offset); offset += 4;
  glb.writeUInt32LE(json.length, offset); offset += 4;
  glb.writeUInt32LE(0x4E4F534A, offset); offset += 4;
  json.copy(glb, offset); offset += json.length;
  glb.writeUInt32LE(bin.length, offset); offset += 4;
  glb.writeUInt32LE(0x004E4942, offset); offset += 4;
  bin.copy(glb, offset);

  return Array.from(glb);
}

function buildSkinnedGLBBytes(options: { jointCount?: number } = {}) {
  const jointCount = Math.max(2, Math.floor(options.jointCount || 2));
  const chunks: Buffer[] = [];
  const bufferViews: GLTFBufferView[] = [];
  let byteOffset = 0;

  function alignBuffer() {
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad));
      byteOffset += pad;
    }
  }

  function appendTypedArray(typed: ArrayBufferView, target?: number) {
    alignBuffer();
    const viewIndex = bufferViews.length;
    const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    const view: GLTFBufferView = { buffer: 0, byteOffset, byteLength: bytes.length };
    if (target) {
      view.target = target;
    }
    bufferViews.push(view);
    chunks.push(bytes);
    byteOffset += bytes.length;
    return viewIndex;
  }

  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const lastJoint = jointCount - 1;
  const joints = new Uint8Array([
    0, lastJoint, 0, 0,
    0, lastJoint, 0, 0,
    0, lastJoint, 0, 0,
  ]);
  const weights = new Float32Array([
    0.75, 0.25, 0, 0,
    0.5, 0.5, 0, 0,
    1, 0, 0, 0,
  ]);
  const indices = new Uint16Array([2, 0, 1]);
  const inverseBindMatrices = new Float32Array(jointCount * 16);
  for (let j = 0; j < jointCount; j++) {
    inverseBindMatrices[j * 16] = 1;
    inverseBindMatrices[j * 16 + 5] = 1;
    inverseBindMatrices[j * 16 + 10] = 1;
    inverseBindMatrices[j * 16 + 15] = 1;
  }
  const times = new Float32Array([0, 1]);
  const translations = new Float32Array([
    0, 0, 0,
    0, 0.5, 0,
  ]);

  const positionView = appendTypedArray(positions, 34962);
  const normalView = appendTypedArray(normals, 34962);
  const jointView = appendTypedArray(joints, 34962);
  const weightView = appendTypedArray(weights, 34962);
  const indexView = appendTypedArray(indices, 34963);
  const inverseBindView = appendTypedArray(inverseBindMatrices);
  const timeView = appendTypedArray(times);
  const translationView = appendTypedArray(translations);
  alignBuffer();

  const bin = Buffer.concat(chunks);
  const gltf = {
    asset: { version: "2.0", generator: "runtime-test-skinned" },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: "skinned-mesh", mesh: 0, skin: 0, translation: [2, 0, 0] },
      ...Array.from({ length: jointCount }, (_, k) => k === 0
        ? { name: "root-joint", children: [2] }
        : (k === jointCount - 1 ? { name: "tip-joint" } : { name: "joint-" + k, children: [k + 2] })),
    ],
    meshes: [{
      name: "rig",
      primitives: [{
        attributes: {
          POSITION: 0,
          NORMAL: 1,
          JOINTS_0: 2,
          WEIGHTS_0: 3,
        },
        indices: 4,
        material: 0,
      }],
    }],
    skins: [{
      name: "rig-skin",
      joints: Array.from({ length: jointCount }, (_, k) => k + 1),
      inverseBindMatrices: 5,
      skeleton: 1,
    }],
    animations: [{
      name: "bend",
      samplers: [{
        input: 6,
        output: 7,
        interpolation: "LINEAR",
      }],
      channels: [{
        sampler: 0,
        target: { node: 2, path: "translation" },
      }],
    }],
    materials: [{
      pbrMetallicRoughness: {
        baseColorFactor: [0.8, 0.4, 0.2, 1],
        metallicFactor: 0,
        roughnessFactor: 0.9,
      },
    }],
    accessors: [
      { bufferView: positionView, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: normalView, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: jointView, componentType: 5121, count: 3, type: "VEC4" },
      { bufferView: weightView, componentType: 5126, count: 3, type: "VEC4" },
      { bufferView: indexView, componentType: 5123, count: 3, type: "SCALAR" },
      { bufferView: inverseBindView, componentType: 5126, count: jointCount, type: "MAT4" },
      { bufferView: timeView, componentType: 5126, count: 2, type: "SCALAR" },
      { bufferView: translationView, componentType: 5126, count: 2, type: "VEC3" },
    ],
    bufferViews,
    buffers: [{ byteLength: bin.length }],
  };

  let json = Buffer.from(JSON.stringify(gltf), "utf8");
  while (json.length % 4 !== 0) {
    json = Buffer.concat([json, Buffer.from(" ")]);
  }

  const totalLength = 12 + 8 + json.length + 8 + bin.length;
  const glb = Buffer.alloc(totalLength);
  let offset = 0;
  glb.writeUInt32LE(0x46546c67, offset); offset += 4;
  glb.writeUInt32LE(2, offset); offset += 4;
  glb.writeUInt32LE(totalLength, offset); offset += 4;
  glb.writeUInt32LE(json.length, offset); offset += 4;
  glb.writeUInt32LE(0x4E4F534A, offset); offset += 4;
  json.copy(glb, offset); offset += json.length;
  glb.writeUInt32LE(bin.length, offset); offset += 4;
  glb.writeUInt32LE(0x004E4942, offset); offset += 4;
  bin.copy(glb, offset);

  return Array.from(glb);
}

// FakeFile stands in for a browser File (a Blob subclass) inside the sandbox
// DOM. It carries only the fields the runtime and its tests inspect — name,
// MIME type, and byte size — never real bytes, since the fake fetch layer
// never reads a request body.
class FakeFile {
  declare name: string;
  declare type: string;
  declare size: number;
  declare lastModified: number;
  declare readonly __isFakeFile: true;

  constructor(name: string, type: string, size: number) {
    this.name = String(name || "");
    this.type = String(type || "");
    this.size = Number.isFinite(size) ? size : 0;
    this.lastModified = Date.now();
    this.__isFakeFile = true;
  }
}

type FakeFormSubmitter = {
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  value?: string;
};

class FakeFormData {
  values: [name: string, value: string | FakeFile][];

  constructor(form: FakeElement | null | undefined, submitter?: FakeFormSubmitter | null) {
    this.values = [];
    if (form) {
      this._collect(form);
    }
    // Mirrors the FormData(form, submitter) constructor: the submitter is
    // included even when another control shares its name.
    if (submitter && typeof submitter.getAttribute === "function" && submitter.hasAttribute("name")) {
      const submitterName = submitter.getAttribute("name");
      const submitterValue = submitter.value || submitter.getAttribute("value") || "";
      const alreadyCollected = this.values.some(([name, value]) => name === submitterName && String(value) === String(submitterValue));
      if (!alreadyCollected) this.append(submitterName, submitterValue);
    }
  }

  getAll(name: string) {
    return this.values.filter((entry) => entry[0] === name).map((entry) => entry[1]);
  }

  append(name: string | null, value: string | FakeFile | null) {
    if (value && typeof value === "object" && value.__isFakeFile) {
      this.values.push([String(name), value]);
      return;
    }
    this.values.push([String(name), String(value == null ? "" : value)]);
  }

  has(name: string) {
    return this.values.some((entry) => entry[0] === name);
  }

  get(name: string) {
    const found = this.values.find((entry) => entry[0] === name);
    return found ? found[1] : null;
  }

  forEach(callback: (value: string | FakeFile, name: string, form: FakeFormData) => void, thisArg?: unknown) {
    for (const [name, value] of this.values) {
      callback.call(thisArg, value, name, this);
    }
  }

  _collect(node: FakeElement) {
    if (!node || node.nodeType !== ELEMENT_NODE) {
      return;
    }
    const tag = node.tagName;
    if (tag === "INPUT" && node.getAttribute("type") === "file" && node.hasAttribute("name")) {
      const files = Array.isArray(node.files) ? node.files : [];
      for (const file of files) {
        this.append(node.getAttribute("name"), file);
      }
    } else if ((tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") && node.hasAttribute("name")) {
      this.append(node.getAttribute("name"), node.value || node.getAttribute("value") || "");
    }
    for (const child of node.children) {
      this._collect(child);
    }
  }
}

function createConsoleSpy() {
  const logs: Record<"error" | "warn" | "log", string[]> = { error: [], warn: [], log: [] };
  return {
    logs,
    console: {
      error: (...args: unknown[]) => logs.error.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logs.warn.push(args.map(String).join(" ")),
      log: (...args: unknown[]) => logs.log.push(args.map(String).join(" ")),
    },
  };
}

function numberOr(value: unknown, fallback: number) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

// A property of the style by its name, in camel case or as CSS spells it.
interface ComputedStyleFixture { getPropertyValue?(name: string): unknown; [property: string]: unknown }

function createComputedStyleSnapshot(
  element: FakeElement | null,
  options: Pick<RuntimeTestOptions, "getComputedStyle">,
) {
  const fromOption = typeof options.getComputedStyle === "function" ? options.getComputedStyle(element) : null;
  const source: ComputedStyleFixture = Object.assign({}, element && element.computedStyle ? element.computedStyle : {}, fromOption || {});
  if (typeof source.getPropertyValue !== "function") {
    source.getPropertyValue = function getPropertyValue(name: string) {
      if (Object.prototype.hasOwnProperty.call(source, name)) {
        return source[name];
      }
      const camel = String(name || "").replace(/-([a-z])/g, (_match, letter: string) => String(letter || "").toUpperCase());
      return Object.prototype.hasOwnProperty.call(source, camel) ? source[camel] : "";
    };
  }
  return source;
}

// How the page hydrates an island: __gosx_hydrate(id, component, props, program,
// format). A shared engine puts the surface kind in front of the same values.
type HydrateArgs = [id: string, component: string, propsJSON: string, program: string | Uint8Array, format: string];
type HydrateCall = HydrateArgs | [surface: "scene3d", ...engine: HydrateArgs];
type EngineHydrateCall = (string | Uint8Array)[];
type RenderEngineArgs = [id: string, timeSeconds: number, width: number, height: number];

// The pixels that a "pixel-surface" engine draws into.
interface EnginePixelSurface {
  id: string;
  width: number;
  height: number;
  stride: number;
  scaling: string;
  clearColor: number[];
  vsync: boolean;
  pixels: Uint8ClampedArray;
  readonly mount: FakeElement;
  readonly canvas: FakeElement | null;
  readonly context: FakeCanvasContext2D | null;
  clear(): EnginePixelSurface;
  layout(): unknown;
  present(): EnginePixelSurface;
  toPixel(windowX: number, windowY: number): { x: number; y: number; inside: boolean };
  dispose(): void;
}

interface SceneRenderBundle {
  camera: Record<string, unknown>;
  labels: Record<string, unknown>[];
  html: Record<string, unknown>[];
  surfaces?: Record<string, unknown>[];
}

interface EngineRuntime {
  mode: string;
  available(): boolean;
  hydrateFromProgramRef(): Promise<unknown>;
  tick(): unknown;
  renderFrame(timeSeconds: number, width: number, height: number): SceneRenderBundle | null;
  frame(): EnginePixelSurface | null;
  pixelSurface(): EnginePixelSurface | null;
  dispose(): void;
}

interface CapabilityStatus { ok: boolean; requested: string[]; required: string[]; supported: string[]; missing: string[] }

// What the runtime passes to an engine factory.
interface EngineFactoryContext {
  id: string;
  kind: string;
  component: string;
  mount: FakeElement;
  props: Record<string, unknown>;
  capabilities: string[];
  requiredCapabilities: string[];
  capabilityStatus: CapabilityStatus;
  programRef: string;
  runtimeMode: string;
  runtime: EngineRuntime;
  // The runtime leaves these out: an engine gets no access to the page.
  window?: undefined; document?: undefined;
}
type EngineFactory = { create(context: EngineFactoryContext): unknown }["create"];

interface PageManifest {
  runtime?: { path?: string; hash?: string; manifestHash?: string; variant?: string; featureMask?: number };
  [section: string]: unknown;
}

interface FakeVisualViewport extends FakeListenerTarget { offsetLeft?: number; offsetTop?: number; width?: number; height?: number }

// What a test chooses about the page. The on... functions stand for the shared
// WASM runtime's exports, and what they return goes back to the page.
interface RuntimeTestOptions<Socket = unknown> extends FakeWebGLOptions {
  elements?: FakeNode[];
  manifest?: PageManifest;
  fetchRoutes?: Record<string, FetchRoute>;
  parseHTML?: (html: string) => unknown;
  engineFactories?: Record<string, EngineFactory>;
  hostCompatibility?: boolean;
  navigationCompanionMode?: CompanionMode;
  scene3DLazyChunks?: boolean;

  disableCanvas2D?: boolean;
  enableWebGL?: boolean;
  enableWebGL2?: boolean;
  enableWebGPU?: boolean;
  createWebGLContext?: () => FakeWebGLContext | null;
  createWebGL2Context?: () => FakeWebGLContext | null;
  // A test may give a double that has only the calls its scene makes.
  createWebGPUContext?: () => Partial<FakeWebGPUCanvasContext> | null;
  navigatorGPU?: { requestAdapter(options?: GPURequestAdapterOptions): Promise<object | null>; getPreferredCanvasFormat?(): string };
  webgpuAdapter?: object;
  webgpuDevice?: object;

  devicePixelRatio?: number;
  deviceMemory?: number;
  hardwareConcurrency?: number;
  maxTouchPoints?: number;
  userAgent?: string;
  visibilityState?: string;
  prefersReducedMotion?: boolean;
  matchMedia?: Record<string, boolean>;
  visualViewport?: false;
  visualViewportOffsetLeft?: number;
  visualViewportOffsetTop?: number;
  visualViewportWidth?: number;
  visualViewportHeight?: number;
  fonts?: FakeFontSet;
  measureText?: (text: string, font: string) => number;
  getComputedStyle?: (element: FakeElement | null) => ComputedStyleFixture | null | undefined;
  getGamepads?: () => (object | null)[];
  performanceNow?: () => number;
  createWebSocket?: (url: string) => Socket;
  AudioContext?: new (options?: AudioContextOptions) => object;
  webkitAudioContext?: new (options?: AudioContextOptions) => object;

  onHydrate?: (...args: HydrateCall) => unknown;
  onHydrateCompute?: (...args: HydrateArgs) => unknown;
  onHydrateEngine?: (...args: EngineHydrateCall) => unknown;
  onAction?: (id: string, handler: string, eventJSON: string) => unknown;
  onDispose?: (id: string) => unknown;
  onTickEngine?: (id: string) => unknown;
  onRenderEngine?: (...args: RenderEngineArgs) => unknown;
  onDisposeEngine?: (id: string) => unknown;
  onSetSharedSignal?: (name: string, valueJSON: string) => unknown;
  onSetInputBatch?: (batchJSON: string) => unknown;
}

// The page under test, and a record of what it did.
interface RuntimeTestEnv<Socket = unknown, Body extends FetchBody = FetchBody> {
  context: SandboxContext;
  document: FakeDocument;
  consoleLogs: ReturnType<typeof createConsoleSpy>["logs"];
  fetchCalls: { url: string; init: FakeFetchInit<Body> }[];
  imageLoads: string[];
  scrollCalls: [options: ScrollToOptions][];
  sockets: Socket[];
  windowListeners: Map<string, FakeListener[]>;
  visualViewport: FakeVisualViewport | null;
  mediaQueries: Map<string, FakeMediaQueryList>;
  matchMedia(query: string): FakeMediaQueryList;
  resizeObservers: FakeResizeObserver[];
  intersectionObservers: FakeIntersectionObserver[];
  mutationObservers: FakeMutationObserver[];

  hydrateCalls: HydrateCall[];
  computeHydrateCalls: HydrateArgs[];
  actionCalls: [id: string, handler: string, eventJSON: string][];
  disposeCalls: [id: string][];
  engineHydrateCalls: EngineHydrateCall[];
  engineTickCalls: [id: string][];
  engineRenderCalls: RenderEngineArgs[];
  engineDisposeCalls: [id: string][];
  sharedSignalCalls: [name: string, valueJSON: string][];
  inputBatchCalls: [batchJSON: string][];
  // For a test's own engine factories to fill.
  engineMounts: unknown[];
  engineDisposals: unknown[];
}

// What createWebSocket gives the page, for a hub or a synced video. The page sets
// binaryType and the handlers, and it sets the handlers to null when it lets go of the socket.
interface FakeSocket {
  url: string; readyState?: number; binaryType?: string;
  send?(payload: string | ArrayBuffer): void;
  close(): void;
  onopen?: (() => void) | null; onclose?: (() => void) | null;
  onerror?: ((error?: Error) => void) | null; onmessage?: ((event: { data: unknown }) => void) | null;
}

// With enableWebGL2, each canvas that the page makes has a WebGL 2 context.
interface WebGL2Canvas extends FakeElement {
  getContext: ((kind: "webgl2", options?: WebGLContextAttributes | null) => FakeWebGLContext) & FakeElement["getContext"];
}
interface WebGL2Document extends FakeDocument {
  createElement: ((tagName: "canvas") => WebGL2Canvas) & FakeDocument["createElement"];
}
interface WebGL2TestEnv<Socket = unknown, Body extends FetchBody = FetchBody> extends RuntimeTestEnv<Socket, Body> {
  document: WebGL2Document;
}

interface FakeAbortSignal {
  aborted: boolean;
  addEventListener(type: string, listener: FakeListener): void;
  removeEventListener(type: string, listener: FakeListener): void;
  _listeners: Set<FakeListener>;
}

function createContext<Socket = unknown, Body extends FetchBody = FetchBody>(
  options: RuntimeTestOptions<Socket> & { enableWebGL2: true; createWebGL2Context?: undefined },
): WebGL2TestEnv<Socket, Body>;
function createContext<Socket = unknown, Body extends FetchBody = FetchBody>(
  options: RuntimeTestOptions<Socket>,
): RuntimeTestEnv<Socket, Body>;
function createContext<Socket = unknown, Body extends FetchBody = FetchBody>(
  options: RuntimeTestOptions<Socket>,
): RuntimeTestEnv<Socket, Body> {
  const document = new FakeDocument();
  if (options.visibilityState) {
    document.visibilityState = String(options.visibilityState);
  }
  document.disableCanvas2D = Boolean(options.disableCanvas2D);
  if (typeof options.measureText === "function") {
    document.measureText = options.measureText;
  }
  if (options.fonts) {
    document.fonts = options.fonts;
  }
  if (typeof options.createWebGLContext === "function") {
    document.createWebGLContext = options.createWebGLContext;
  } else if (options.enableWebGL) {
    document.createWebGLContext = () => new FakeWebGLContext(options);
  }
  if (typeof options.createWebGL2Context === "function") {
    document.createWebGL2Context = options.createWebGL2Context;
  } else if (options.enableWebGL2) {
    document.createWebGL2Context = () => new FakeWebGLContext(options);
  }
  if (typeof options.createWebGPUContext === "function") {
    document.createWebGPUContext = options.createWebGPUContext;
  } else if (options.enableWebGPU) {
    document.createWebGPUContext = () => new FakeWebGPUCanvasContext();
  }
  const consoleSpy = createConsoleSpy();
  const hydrateCalls: RuntimeTestEnv<Socket>["hydrateCalls"] = [];
  const computeHydrateCalls: RuntimeTestEnv<Socket>["computeHydrateCalls"] = [];
  const actionCalls: RuntimeTestEnv<Socket>["actionCalls"] = [];
  const disposeCalls: RuntimeTestEnv<Socket>["disposeCalls"] = [];
  const engineHydrateCalls: RuntimeTestEnv<Socket>["engineHydrateCalls"] = [];
  const engineRenderCalls: RuntimeTestEnv<Socket>["engineRenderCalls"] = [];
  const engineTickCalls: RuntimeTestEnv<Socket>["engineTickCalls"] = [];
  const engineDisposeCalls: RuntimeTestEnv<Socket>["engineDisposeCalls"] = [];
  const engineMounts: RuntimeTestEnv<Socket>["engineMounts"] = [];
  const engineDisposals: RuntimeTestEnv<Socket>["engineDisposals"] = [];
  const sharedSignalCalls: RuntimeTestEnv<Socket>["sharedSignalCalls"] = [];
  const inputBatchCalls: RuntimeTestEnv<Socket>["inputBatchCalls"] = [];
  const sockets: RuntimeTestEnv<Socket>["sockets"] = [];
  const fetchCalls: RuntimeTestEnv<Socket, Body>["fetchCalls"] = [];
  const imageLoads: RuntimeTestEnv<Socket>["imageLoads"] = [];
  const scrollCalls: RuntimeTestEnv<Socket>["scrollCalls"] = [];
  const windowListeners = new Map<string, FakeListener[]>();
  const resizeObservers: RuntimeTestEnv<Socket>["resizeObservers"] = [];
  const intersectionObservers: RuntimeTestEnv<Socket>["intersectionObservers"] = [];
  const mutationObservers: RuntimeTestEnv<Socket>["mutationObservers"] = [];
  const mediaQueries = new Map<string, FakeMediaQueryList>();
  let cryptoWord = 1;
  const visualViewport: FakeVisualViewport | null = options.visualViewport === false ? null : new FakeListenerTarget();
  if (visualViewport) {
    visualViewport.offsetLeft = numberOr(options.visualViewportOffsetLeft, 0);
    visualViewport.offsetTop = numberOr(options.visualViewportOffsetTop, 0);
    visualViewport.width = numberOr(options.visualViewportWidth, 0);
    visualViewport.height = numberOr(options.visualViewportHeight, 0);
  }

  const routes = new Map<string, FetchRoute>();
  if (options.scene3DLazyChunks) {
    const tag = document.createElement("script");
    tag.setAttribute("data-gosx-script", "feature-scene3d");
    for (const key of ["webgpu-water", "webgpu-crowd", "webgpu-post", "webgl-ocean", "webgpu-ocean", "model-hydration", "control-forms", "overlay-dom", "dom-regions"]) {
      const file = "bootstrap-feature-scene3d-" + key + ".js";
      tag.setAttribute("data-gosx-scene3d-" + key + "-url", "/gosx/" + file);
      routes.set("/gosx/" + file, { text: readBuilt(file) });
    }
    document.head.appendChild(tag);
  }
  // The text-layout engine now ships as a lazily fetched chunk instead of
  // riding in every bundle (see bootstrap-src/00-textlayout.ts). Serve it by
  // default: any page with a data-gosx-text-layout element, and any page whose
  // manifest mounts a Scene3D engine, asks for it. A test can still override
  // the route through options.fetchRoutes.
  routes.set("/gosx/bootstrap-feature-textlayout.js", { text: bootstrapFeatureTextLayoutSource });
  // The WebGL2 renderer ships as a lazily fetched chunk too, so a WebGPU-capable
  // browser never downloads it (see bootstrap-src/16-scene-webgl.js). Serve it
  // by default: every Scene3D page that draws with WebGL asks for it, and so
  // does a WebGPU page whose device is lost. A test can still override the
  // route through options.fetchRoutes, or drop it to prove the chunk is absent.
  routes.set("/gosx/bootstrap-feature-scene3d-webgl.js", { text: bootstrapFeatureScene3DWebGLSource });
  routes.set("/gosx/bootstrap-feature-scene3d-postfx-webgl.js", { text: bootstrapFeatureScene3DPostFXWebGLSource });
  // Controls and canvas interactions load for the scenes that use them.
  for (const part of ["controls", "input"]) {
    routes.set("/gosx/bootstrap-feature-scene3d-" + part + ".js", { text: readBuilt("bootstrap-feature-scene3d-" + part + ".js") });
  }
  for (const [url, response] of Object.entries(options.fetchRoutes || {})) {
    routes.set(url, response);
  }

  const context: SandboxContext = {
    Array,
    ArrayBuffer,
    DataView,
    Intl,
    JSON,
    Map,
    Promise,
    Set,
    Uint8Array,
    Uint8ClampedArray,
    Uint32Array,
    AbortController: class AbortController {
      declare signal: FakeAbortSignal;

      constructor() {
        const listeners = new Set<FakeListener>();
        this.signal = {
          aborted: false,
          addEventListener(type, listener) {
            if (type === "abort" && typeof listener === "function") listeners.add(listener);
          },
          removeEventListener(type, listener) {
            if (type === "abort") listeners.delete(listener);
          },
          _listeners: listeners,
        };
      }

      abort() {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        for (const listener of Array.from(this.signal._listeners)) listener({ type: "abort", target: this.signal });
        this.signal._listeners.clear();
      }
    },
    clearTimeout,
    clearInterval,
    console: consoleSpy.console,
    crypto: {
      getRandomValues(words: Uint8Array | Uint32Array) {
        for (let i = 0; i < words.length; i += 1) {
          words[i] = cryptoWord++;
        }
        return words;
      },
      subtle: {
        async digest(algorithm: string | { name: string }, bytes: BufferSource) {
          const algoName = typeof algorithm === "string" ? algorithm : algorithm && algorithm.name;
          const nodeAlgo = { "SHA-1": "sha1", "SHA-256": "sha256", "SHA-384": "sha384", "SHA-512": "sha512" }[algoName] || "sha256";
          const view = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
          const digest = nodeCrypto.createHash(nodeAlgo).update(Buffer.from(view)).digest();
          return Uint8Array.from(digest).buffer;
        },
      },
    },
    CustomEvent: class CustomEvent {
      declare type: string;
      declare detail: unknown;

      constructor(type: string, init: { detail?: unknown } = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    document,
    FormData: FakeFormData,
    Image: class FakeImage {
      declare onload: ((event: { type: string; target: object }) => void) | null;
      declare onerror: ((event: { type: string; target: object }) => void) | null;
      declare complete: boolean;
      declare width: number; declare height: number;
      declare naturalWidth: number; declare naturalHeight: number;
      declare _src: string;

      constructor() {
        this.onload = null;
        this.onerror = null;
        this.complete = false;
        this.width = this.naturalWidth = 1;
        this.height = this.naturalHeight = 1;
        this._src = "";
      }

      set src(value: string | null | undefined) {
        this._src = String(value == null ? "" : value);
        this.complete = true;
        imageLoads.push(this._src);
        setTimeout(() => {
          if (typeof this.onload === "function") {
            this.onload({ type: "load", target: this });
          }
        }, 0);
      }

      get src(): string {
        return this._src;
      }
    },
    fetch: async (url: string, init: FakeFetchInit<Body> = {}) => {
      fetchCalls.push({ url, init });
      // Match same-origin normalized requests to their server route path.
      const resolved = new URL(url, context.location.href);
      const routeKey = routes.has(url) ? url : resolved.origin === context.location.origin ? resolved.pathname + resolved.search : url;
      if (!routes.has(routeKey)) {
        throw new Error("unexpected fetch: " + url);
      }
      const route = routes.get(routeKey);
      const response = typeof route === "function" ? await route(url, init, fetchCalls.length) : route;
      return new FakeResponse(Object.assign({ url }, response || {}));
    },
    getComputedStyle(element: FakeElement | null) {
      return createComputedStyleSnapshot(element, options);
    },
    location: {
      protocol: "http:",
      host: "localhost:3000",
      href: "http://localhost:3000/",
      origin: "http://localhost:3000",
    },
    navigator: {
      deviceMemory: numberOr(options.deviceMemory, 8),
      hardwareConcurrency: Math.max(1, Math.floor(numberOr(options.hardwareConcurrency, 8))),
      maxTouchPoints: Math.max(0, Math.floor(numberOr(options.maxTouchPoints, 0))),
      userAgent: String(options.userAgent || "FakeBrowser/1.0"),
      getGamepads: typeof options.getGamepads === "function" ? options.getGamepads : () => [],
    },
    performance: {
      now: typeof options.performanceNow === "function" ? options.performanceNow : () => Date.now(),
      mark() {},
      measure() {},
      clearMarks() {},
    },
    matchMedia(query: string) {
      const key = String(query);
      if (!mediaQueries.has(key)) {
        const matches = key === "(prefers-reduced-motion: reduce)"
          ? Boolean(options.prefersReducedMotion)
          : Boolean(options.matchMedia && options.matchMedia[key]);
        mediaQueries.set(key, new FakeMediaQueryList(key, matches));
      }
      return mediaQueries.get(key);
    },
    devicePixelRatio: numberOr(options.devicePixelRatio, 1),
    history: {
      pushState(_state: unknown, _title: string, url: string | URL) {
        context.location.href = String(url);
      },
      replaceState(_state: unknown, _title: string, url: string | URL) {
        context.location.href = String(url);
      },
    },
    requestAnimationFrame(callback: FrameRequestCallback) {
      return setTimeout(() => callback(Date.now()), 0);
    },
    cancelAnimationFrame(handle: number) {
      clearTimeout(handle);
    },
    ResizeObserver: class ResizeObserver extends FakeResizeObserver {
      constructor(callback: FakeResizeObserver["callback"]) {
        super(callback);
        resizeObservers.push(this);
      }
    },
    MutationObserver: class MutationObserver extends FakeMutationObserver {
      constructor(callback: FakeMutationObserver["callback"]) {
        super(callback);
        mutationObservers.push(this);
      }
    },
    IntersectionObserver: class IntersectionObserver extends FakeIntersectionObserver {
      constructor(callback: FakeIntersectionObserver["callback"], observerOptions?: IntersectionObserverInit) {
        super(callback, observerOptions);
        intersectionObservers.push(this);
      }
    },
    Go: function Go(this: { importObject: object; run: () => void }) {
      this.importObject = {};
      this.run = () => {
        context.__gosx_hydrate = (...args: HydrateCall) => {
          hydrateCalls.push(args);
          if (typeof options.onHydrate === "function") {
            return options.onHydrate(...args);
          }
          if (args[0] === "scene3d") {
            const legacyArgs = args.slice(1);
            engineHydrateCalls.push(legacyArgs);
            const raw = typeof options.onHydrateEngine === "function"
              ? options.onHydrateEngine(...legacyArgs)
              : "[]";
            const commands = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
            return {
              version: 1,
              surfaceKind: "scene3d",
              outputKind: "scene3d.commands",
              targetId: args[1],
              mode: "initial",
              commands,
            };
          }
          return null;
        };
        context.__gosx_hydrate_compute = (...args: HydrateArgs) => {
          computeHydrateCalls.push(args);
          if (typeof options.onHydrateCompute === "function") {
            return options.onHydrateCompute(...args);
          }
          return null;
        };
        context.__gosx_action = (...args: [id: string, handler: string, eventJSON: string]) => {
          actionCalls.push(args);
          if (typeof options.onAction === "function") {
            return options.onAction(...args);
          }
          return 0;
        };
        context.__gosx_dispose = (...args: [id: string]) => {
          disposeCalls.push(args);
          if (typeof options.onDispose === "function") {
            return options.onDispose(...args);
          }
          return null;
        };
        context.__gosx_hydrate_engine = (...args: EngineHydrateCall) => {
          engineHydrateCalls.push(args);
          if (typeof options.onHydrateEngine === "function") {
            return options.onHydrateEngine(...args);
          }
          return "[]";
        };
        context.__gosx_tick_engine = (...args: [id: string]) => {
          engineTickCalls.push(args);
          if (typeof options.onTickEngine === "function") {
            return options.onTickEngine(...args);
          }
          return "[]";
        };
        context.__gosx_render_engine = (...args: RenderEngineArgs) => {
          engineRenderCalls.push(args);
          if (typeof options.onRenderEngine === "function") {
            return options.onRenderEngine(...args);
          }
          return "";
        };
        context.__gosx_engine_dispose = (...args: [id: string]) => {
          engineDisposeCalls.push(args);
          if (typeof options.onDisposeEngine === "function") {
            return options.onDisposeEngine(...args);
          }
          return null;
        };
        context.__gosx_set_shared_signal = (...args: [name: string, valueJSON: string]) => {
          sharedSignalCalls.push(args);
          if (typeof options.onSetSharedSignal === "function") {
            return options.onSetSharedSignal(...args);
          }
          return null;
        };
        context.__gosx_set_input_batch = (...args: [batchJSON: string]) => {
          inputBatchCalls.push(args);
          if (typeof options.onSetInputBatch === "function") {
            return options.onSetInputBatch(...args);
          }
          return null;
        };
        if (typeof context.__gosx_runtime_ready === "function") {
          context.__gosx_runtime_ready();
        }
      };
    },
    Node: {
      ELEMENT_NODE,
      TEXT_NODE,
    },
    URL,
    URLSearchParams,
    addEventListener(type: string, listener: FakeListener) {
      if (!windowListeners.has(type)) {
        windowListeners.set(type, []);
      }
      windowListeners.get(type)!.push(listener);
    },
    removeEventListener(type: string, listener: FakeListener) {
      const current = windowListeners.get(type) || [];
      windowListeners.set(
        type,
        current.filter((entry) => entry !== listener),
      );
    },
    dispatchEvent(event: FakeEvent) {
      const listeners = windowListeners.get(event.type) || [];
      for (const listener of listeners) {
        listener(event);
      }
      return true;
    },
    scrollTo(...args: [options: ScrollToOptions]) {
      scrollCalls.push(args);
    },
    queueMicrotask,
    setInterval,
    // The page's long guard timers must not keep a finished test file open. A
    // test that waits for one fails, because nothing else keeps Node running.
    setTimeout(callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) {
      const timer = setTimeout(callback, delay, ...args) as unknown as { unref(): void };
      if (Number(delay) >= 10000) timer.unref();
      return timer;
    },
    WebAssembly: {
      compile: async () => ({}),
      instantiate: async () => ({ instance: {} }),
      instantiateStreaming: async () => ({ instance: {} }),
    },
  };
  if (options.enableWebGPU) {
    const webgpuDevice = options.webgpuDevice || {
      lost: new Promise(() => {}),
    };
    const webgpuAdapter = options.webgpuAdapter || {
      requestDevice: async () => webgpuDevice,
    };
    context.navigator.gpu = options.navigatorGPU || {
      requestAdapter: async () => webgpuAdapter,
      getPreferredCanvasFormat: () => "rgba8unorm",
    };
  }
  if (visualViewport) {
    context.visualViewport = visualViewport;
  }
  if (typeof options.AudioContext === "function") {
    context.AudioContext = options.AudioContext;
  }
  if (typeof options.webkitAudioContext === "function") {
    context.webkitAudioContext = options.webkitAudioContext;
  }

  if (typeof options.parseHTML === "function") {
    context.DOMParser = class DOMParser {
      parseFromString(html: string) {
        return options.parseHTML!(html);
      }
    };
  }

  if (typeof options.createWebSocket === "function") {
    context.WebSocket = function WebSocket(url: string) {
      const socket = options.createWebSocket!(url);
      sockets.push(socket);
      return socket;
    };
  }

  context.window = context;
  const runtimeABI = {
    handshake() {
      const contract = context.__gosx_runtime_contract;
      return contract ? {
        abiVersion: contract.abiVersion,
        mailboxVersion: contract.mailboxVersion,
        manifestHash: contract.manifestHash,
        variant: "core",
        featureMask: contract.variants.core,
      } : null;
    },
  };
  context.__gosx = { runtime: { abi: runtimeABI } };
  context.__gosx_engine_factories = Object.assign({}, options.engineFactories || {});
  context.__engineMounts = engineMounts;
  context.__engineDisposals = engineDisposals;
  context.TextDecoder = TextDecoder;
  context.TextEncoder = TextEncoder;
  vm.createContext(context);

  if (options.hostCompatibility !== false) {
    vm.runInContext(hostCompatibilityBundle, context, { filename: "host-compat.js" });
  }

  document.scriptLoader = function(src: string, scriptElement: FakeElement) {
    fetchCalls.push({ url: src, init: {} });
    const pathname = new URL(src, context.location.href).pathname;
    const companionName = /\/navigation-(countdown|cues|reorder|transfer)(?:\.[0-9a-f]+)?\.js$/.exec(pathname)?.[1];
    const route = routes.get(src);
    const companion = companionName && navigationCompanionSources[companionName];
    const testSource = companion && companion[options.navigationCompanionMode || "readable"];
    const deliver = function(answer: FetchAnswer) {
      try {
        const source = answer?.text ?? (pathname.endsWith("/bootstrap-feature-video.js") ? bootstrapFeatureVideoSource : testSource);
        if ((answer?.status ?? 0) >= 400 || source == null) {
          scriptElement.onerror?.(new Error("script not found: " + src));
          return;
        }
        runScript(source, context, src, scriptElement);
      } catch (error) {
        if (typeof scriptElement.onerror === "function") {
          scriptElement.onerror(error);
          return;
        }
        throw error;
      }
      if (typeof scriptElement.onload === "function") scriptElement.onload({});
    };
    if (typeof route === "function") {
      new Promise<FetchAnswer>((resolve) => resolve(route(src, {}, fetchCalls.length)))
        .then((answer) => setTimeout(deliver, answer?.delayMs || 0, answer), (error) => scriptElement.onerror?.(error));
    } else if (companion && !route) deliver(route);
    else setTimeout(deliver, route?.delayMs || 0, route);
  };

  if (options.manifest) {
    const runtime = options.manifest.runtime;
    if (runtime && runtime.path && !runtime.hash) {
      runtime.hash = runtimeAssetHashForRoute(routes.get(runtime.path));
      runtime.manifestHash = runtimeManifestHash;
      runtime.variant = "core";
      runtime.featureMask = 17;
    }
    const manifestScript = document.createElement("script");
    manifestScript.id = "gosx-manifest";
    manifestScript.textContent = JSON.stringify(options.manifest);
    document.body.appendChild(manifestScript);
  }

  for (const element of options.elements || []) {
    document.body.appendChild(element);
  }

  const env = {
    actionCalls,
    computeHydrateCalls,
    consoleLogs: consoleSpy.logs,
    context,
    disposeCalls,
    document,
    engineDisposeCalls,
    engineDisposals,
    engineHydrateCalls,
    engineRenderCalls,
    engineMounts,
    engineTickCalls,
    fetchCalls,
    hydrateCalls,
    imageLoads,
    inputBatchCalls,
    intersectionObservers,
    matchMedia(query: string) {
      return context.matchMedia(query);
    },
    mediaQueries,
    mutationObservers,
    resizeObservers,
    sharedSignalCalls,
    scrollCalls,
    sockets,
    visualViewport,
    windowListeners,
  };
  activeTestContexts.add(env);
  return env;
}

function installManualRAF(context: SandboxContext) {
  let nextHandle = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  context.requestAnimationFrame = (callback: FrameRequestCallback) => {
    const handle = nextHandle++;
    callbacks.set(handle, callback);
    return handle;
  };
  context.cancelAnimationFrame = (handle: number) => {
    callbacks.delete(handle);
  };
  return {
    count() {
      return callbacks.size;
    },
    flush(time?: number) {
      const entries = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, callback] of entries) {
        callback(typeof time === "number" ? time : 16);
      }
    },
  };
}

async function flushSceneInitialFrameBoundary(raf: { flush(time?: number): void }, firstTime = 16, secondTime = 32) {
  raf.flush(firstTime);
  await flushAsyncWork();
  raf.flush(secondTime);
  await flushAsyncWork();
}

interface ManualTimer { callback: (...args: unknown[]) => void; delay: number; args: unknown[] }

function installManualTimers(context: SandboxContext) {
  let nextHandle = 1;
  const timers = new Map<number, ManualTimer>();
  const intervals = new Map<number, ManualTimer>();
  context.setTimeout = (callback: ManualTimer["callback"], delay?: number, ...args: unknown[]) => {
    const handle = nextHandle++;
    timers.set(handle, {
      callback,
      delay: Number(delay || 0),
      args,
    });
    return handle;
  };
  context.clearTimeout = (handle: number) => {
    timers.delete(handle);
  };
  context.setInterval = (callback: ManualTimer["callback"], delay?: number, ...args: unknown[]) => {
    const handle = nextHandle++;
    intervals.set(handle, {
      callback,
      delay: Number(delay || 0),
      args,
    });
    return handle;
  };
  context.clearInterval = (handle: number) => {
    intervals.delete(handle);
  };
  return {
    count() {
      return timers.size + intervals.size;
    },
    runDelay(delay?: number) {
      const targetDelay = Number(delay || 0);
      const entries = Array.from(timers.entries())
        .filter(([, timer]) => timer.delay === targetDelay);
      for (const [handle, timer] of entries) {
        if (!timers.has(handle)) {
          continue;
        }
        timers.delete(handle);
        timer.callback(...timer.args);
      }
      return entries.length;
    },
    runInterval(delay?: number) {
      const targetDelay = Number(delay || 0);
      const entries = Array.from(intervals.entries())
        .filter(([, timer]) => timer.delay === targetDelay);
      for (const [handle, timer] of entries) {
        if (!intervals.has(handle)) {
          continue;
        }
        timer.callback(...timer.args);
      }
      return entries.length;
    },
  };
}

// installManualClock replaces context.Date with a minimal double exposing
// only Date.now() — the one clock entry point server/navigation_runtime.js
// reads (see PAGE_CACHE_TTL_MS). A test advances it explicitly instead of
// waiting on the real clock.
function installManualClock(context: SandboxContext, startAt?: number) {
  let current = typeof startAt === "number" ? startAt : Date.now();
  context.Date = {
    now() {
      return current;
    },
  };
  return {
    now() {
      return current;
    },
    advance(ms: number) {
      current += Number(ms) || 0;
      return current;
    },
  };
}

// createFakeAudioContextHarness builds a minimal WebAudio double for the
// shared cue engine navigation.ts's data-gosx-countdown-cue and
// data-gosx-watch "cue" effect both use (gosx#213 / gosx#214). It tracks
// every constructed instance (a test passes the returned .AudioContext
// class through createContext's `AudioContext` option) and every
// oscillator each one creates, so a test can assert not just that a cue
// call happened but which tone actually played: its type, its frequency,
// and how many oscillators one playNamedCue call scheduled.
//
// state defaults to "running" — a context constructed synchronously
// inside a real user-gesture handler, which is the only place
// primeAudioCueContext ever constructs one, starts running in every
// browser gosx targets. Pass { state: "suspended" } to model the rarer
// case (for example a backgrounded tab) a test wants to exercise
// resumeAudioCueContextIfSuspended against.
function createFakeAudioContextHarness(options?: { state?: AudioContextState }) {
  const opts = options || {};
  const instances: FakeCueAudioContext[] = [];

  class FakeCueAudioParam {
    declare value: number;
    declare calls: { method: string; value: number; time: number }[];

    constructor(initial: number) {
      this.value = initial;
      this.calls = [];
    }

    setValueAtTime(value: number, time: number) {
      this.value = value;
      this.calls.push({ method: "setValueAtTime", value, time });
    }

    linearRampToValueAtTime(value: number, time: number) {
      this.value = value;
      this.calls.push({ method: "linearRampToValueAtTime", value, time });
    }
  }

  class FakeCueAudioNode {
    declare kind: string;
    declare connections: object[];

    constructor(kind: string) {
      this.kind = kind;
      this.connections = [];
    }

    connect<Target extends object>(target: Target) {
      this.connections.push(target);
      return target;
    }
  }

  class FakeCueOscillator extends FakeCueAudioNode {
    declare type: string;
    declare frequency: FakeCueAudioParam;
    declare startCalls: number[]; declare stopCalls: number[];

    constructor() {
      super("oscillator");
      this.type = "";
      this.frequency = new FakeCueAudioParam(440);
      this.startCalls = [];
      this.stopCalls = [];
    }

    start(at: number) {
      this.startCalls.push(at);
    }

    stop(at: number) {
      this.stopCalls.push(at);
    }
  }

  class FakeCueGain extends FakeCueAudioNode {
    declare gain: FakeCueAudioParam;

    constructor() {
      super("gain");
      this.gain = new FakeCueAudioParam(1);
    }
  }

  class FakeCueAudioContext {
    declare state: AudioContextState;
    declare currentTime: number;
    declare destination: FakeCueAudioNode;
    declare oscillators: FakeCueOscillator[];
    declare resumeCalls: number;

    constructor() {
      this.state = opts.state || "running";
      this.currentTime = 0;
      this.destination = new FakeCueAudioNode("destination");
      this.oscillators = [];
      this.resumeCalls = 0;
      instances.push(this);
    }

    createOscillator() {
      const oscillator = new FakeCueOscillator();
      this.oscillators.push(oscillator);
      return oscillator;
    }

    createGain() {
      return new FakeCueGain();
    }

    resume() {
      this.resumeCalls += 1;
      this.state = "running";
      return Promise.resolve();
    }
  }

  return { AudioContext: FakeCueAudioContext, instances: instances };
}

function runScript(source: string, context: SandboxContext, filename?: string, scriptElement?: FakeElement | null) {
  if (!scriptElement) return vm.runInContext(source, context, { filename });
  const previous = context.document.currentScript;
  context.document.currentScript = scriptElement;
  try {
    return vm.runInContext(source, context, { filename });
  } finally {
    context.document.currentScript = previous;
  }
}

async function flushAsyncWork() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function sharedSignalValue(env: { context: SandboxContext }, name: string) {
  const store = env && env.context && env.context.__gosx && env.context.__gosx.sharedSignals;
  if (!store || !store.values || typeof store.values.get !== "function") {
    return undefined;
  }
  return store.values.get(name);
}

function appendManagedHead(document: FakeDocument, nodes: FakeNode[]) {
  const start = document.createElement("meta");
  start.setAttribute("name", "gosx-head-start");
  start.setAttribute("content", "");
  const end = document.createElement("meta");
  end.setAttribute("name", "gosx-head-end");
  end.setAttribute("content", "");
  document.head.appendChild(start);
  for (const node of nodes) {
    document.head.appendChild(node);
  }
  document.head.appendChild(end);
}

function theatreSyncHeartbeat({ serverTime = 0, position = 0, playing = false, viewerCount = 0 } = {}) {
  const buffer = new ArrayBuffer(16);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const timestamp = Math.max(0, Math.floor(Number(serverTime) || 0));
  bytes[0] = 0x01;
  view.setUint32(1, Math.floor(timestamp / 4294967296), false);
  view.setUint32(5, timestamp % 4294967296, false);
  view.setFloat32(9, Number(position) || 0, false);
  bytes[13] = playing ? 1 : 0;
  view.setUint16(14, Math.max(0, Math.min(65535, Math.floor(Number(viewerCount) || 0))), false);
  return buffer;
}

function theatrePing(timestamp = 0) {
  const buffer = new ArrayBuffer(9);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const value = Math.max(0, Math.floor(Number(timestamp) || 0));
  bytes[0] = 0x05;
  view.setUint32(1, Math.floor(value / 4294967296), false);
  view.setUint32(5, value % 4294967296, false);
  return buffer;
}

function buildNavigatedDocument(options: { title?: string; headNodes?: FakeNode[]; bodyNodes?: FakeNode[] }) {
  const doc = new FakeDocument();
  doc.title = options.title || "";
  appendManagedHead(doc, options.headNodes || []);
  for (const node of options.bodyNodes || []) {
    doc.body.appendChild(node);
  }
  return doc;
}

// The motion runtime writes its packed records into out and returns how many
// numbers it wrote.
type MotionTick = (handle: number, timeSeconds: number, reduced: boolean, out: Uint8Array) => number;

// Mounts a shared-runtime Scene3D whose program creates a long box ("cube") and
// drives one frame. The scene IR carries a motionProgram so the WASM motion
// seam (mount-wasm-motion.ts) can lazy-load + tick + decode. Returns the
// FakeWebGLContext so the caller can read uploaded world-mesh positions.
async function mountMotionSeamScene(motionFlag: boolean, tickFn: MotionTick) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-motion-seam-root";
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    disableCanvas2D: true,
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "/scene-motion.json": { text: '{"name":"MotionSeam"}' },
    },
    manifest: {
      runtime: { path: "/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-motion",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-motion-seam-root",
          runtime: "shared",
          programRef: "/scene-motion.json",
          // The scene IR rides under props.scene and carries motionProgram as
          // base64; the load stub ignores the bytes, so any non-empty string works.
          props: {
            width: 640,
            height: 360,
            background: "#08151f",
            scene: { motionProgram: "AAEC" },
          },
        },
      ],
    },
    // Camera + a single long box keyed "1" (width 3, depth 0.4) so a 90°
    // rotation about Y swaps the X/Z extents — a deterministic, camera-
    // independent world-space signal.
    onHydrateEngine: () => JSON.stringify([
      { kind: 5, objectId: 0, data: { x: 0, y: 0, z: 8, fov: 75 } },
      {
        kind: 0,
        objectId: 1,
        data: {
          kind: "box",
          geometry: "box",
          material: "flat",
          props: { x: 0, y: 0, z: 0, width: 3, height: 0.4, depth: 0.4, color: "#8de1ff" },
          children: [],
          static: false,
        },
      },
    ]),
    // Empty render bundle forces renderFrame to fall through to the tick branch
    // (where the motion seam runs).
    onRenderEngine: () => "",
  });

  if (motionFlag) {
    env.context.__gosx_motion_wasm = true;
    env.context.__gosx_motion_load = () => 1;
    env.context.__gosx_motion_refs = () => ({ target: ["1"], prop: ["rotation"] });
    env.context.__gosx_motion_tick = tickFn;
    env.context.__gosx_motion_unload = () => {};
  }

  const raf = installManualRAF(env.context);
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  raf.flush(16);
  await flushAsyncWork();
  raf.flush(32);
  await flushAsyncWork();

  const gl = mount.children[0] && typeof mount.children[0].getContext === "function"
    ? mount.children[0].getContext("webgl")
    : null;
  return { env, mount, gl };
}

// Locates the box position buffer among all uploads and returns its world-space
// |x| / |z| extents. The box (width 3, height/depth 0.4) is the only mesh whose
// vertices are exactly the 8 corners at {±1.5, ±0.2, ±0.2}: every triple's
// components fall in {0.2, 1.5} (up to rotation, which only permutes the axes),
// and the peak extent is 1.5. That signature uniquely identifies the position
// buffer and excludes normals (unit), colors (0..1), and the lit-mesh buffer
// (which carries view-space / non-axis-aligned values).
function motionMeshExtents(gl: FakeWebGLContext | null) {
  let best = null;
  if (!gl || !gl.bufferUploads) return { maxAbsX: 0, maxAbsZ: 0 };
  for (const data of gl.bufferUploads.values()) {
    if (!Array.isArray(data) || data.length < 9 || data.length % 3 !== 0) continue;
    let maxAbsX = 0, maxAbsZ = 0, isBox = true;
    for (let i = 0; i + 2 < data.length && isBox; i += 3) {
      const comps = [Math.abs(data[i]), Math.abs(data[i + 1]), Math.abs(data[i + 2])];
      for (const c of comps) {
        // Box corner magnitudes are 0.2 or 1.5 (within fp tolerance).
        if (Math.abs(c - 0.2) > 0.02 && Math.abs(c - 1.5) > 0.02) { isBox = false; break; }
      }
      if (comps[0] > maxAbsX) maxAbsX = comps[0];
      if (comps[2] > maxAbsZ) maxAbsZ = comps[2];
    }
    if (isBox && Math.max(maxAbsX, maxAbsZ) > 1.4) {
      best = { maxAbsX, maxAbsZ };
      break;
    }
  }
  return best || { maxAbsX: 0, maxAbsZ: 0 };
}

// C3: mounts a JS-sceneState scene whose IR carries
// props.scene.materialMotionProgram (base64). A stubbed motion handle reports a
// single TargetMaterial track (mesh "glow-cube", uniform "emissive"); the tick
// stub writes one packed Color record. The seam must decode it and write the
// color into the mesh's customUniforms so selena's per-frame re-pack sees it.
// The legacy transform flag is optional; declared material programs run
// independently. Counters expose program ownership for lifecycle assertions.
async function mountMaterialMotionScene(
  motionFlag: boolean, options: { refs?: { target: string[]; prop: string[] } | null } = {}) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-material-motion-root";
  let tickCalls = 0;
  let loadCalls = 0;
  const unloadCalls: number[] = [];
  // The decoded color the stub emits (r,g,b,a). arity 5 (Color) → width 4.
  const color = [0.2, 0.6, 0.9, 1.0];
  const tick: MotionTick = (handle, t, reduced, outU8) => {
    tickCalls += 1;
    const f = new Float64Array(outU8.buffer, outU8.byteOffset, outU8.byteLength / 8);
    // packed: [targetID 0, propID 0, arity 5 (Color), r, g, b, a]
    f[0] = 0; f[1] = 0; f[2] = 5;
    f[3] = color[0]; f[4] = color[1]; f[5] = color[2]; f[6] = color[3];
    return 7;
  };
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    disableCanvas2D: true,
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "/scene-mat-motion.json": { text: '{"name":"MatMotion"}' },
    },
    manifest: {
      runtime: { path: "/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-mat-motion",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-material-motion-root",
          runtime: "shared",
          programRef: "/scene-mat-motion.json",
          // materialMotionProgram rides under props.scene as base64; the load
          // stub ignores the bytes, so any non-empty string works.
          props: {
            width: 640,
            height: 360,
            background: "#08151f",
            scene: { materialMotionProgram: "AAEC" },
          },
        },
      ],
    },
    // A selena/custom box keyed "1" carrying an inline customUniforms
    // bag — so the resolved write target is the object record itself (no named
    // material lookup), which the seam mutates in place.
    onHydrateEngine: () => JSON.stringify([
      { kind: 5, objectId: 0, data: { x: 0, y: 0, z: 8, fov: 75 } },
      {
        kind: 0,
        objectId: 1,
        data: {
          kind: "box",
          geometry: "box",
          material: "",
          props: {
            x: 0, y: 0, z: 0, size: 1, color: "#8de1ff",
            materialKind: "custom",
            shaderBackend: "selena",
            customFragmentWGSL: "fn gosx_fragment() -> vec4f { return vec4f(1.0); }",
            customUniforms: { emissive: [0, 0, 0, 0] },
          },
          children: [],
          static: false,
        },
      },
    ]),
    onRenderEngine: () => "",
  });

  if (motionFlag) env.context.__gosx_motion_wasm = true;
  env.context.__gosx_motion_load = () => ++loadCalls;
  env.context.__gosx_motion_refs = () => options.refs === undefined ? { target: ["1"], prop: ["emissive"] } : options.refs;
  env.context.__gosx_motion_tick = tick;
  env.context.__gosx_motion_unload = (handle: number) => unloadCalls.push(handle);

  const raf = installManualRAF(env.context);
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  raf.flush(16);
  await flushAsyncWork();
  raf.flush(32);
  await flushAsyncWork();

  const state = mount.__gosxScene3DState;
  return { env, mount, state, color, raf, tickCalls: () => tickCalls, loadCalls: () => loadCalls, unloadCalls };
}

// Fixture: byte-identical to the GLSL m31labs.dev/selena emits for a default
// (no vertex()) mesh material with a `worldNormal`-reading surface() — the
// same shape as the game's FighterLit material (fight/materials/fighter.sel).
// mvp is model-free (view*proj only) and normalMatrix is hardcoded identity
// by the WebGL renderer's selenaUniformValue; both conventions assume
// `position`/`normal` arrive already in world space.
const SELENA_SKINNABLE_VERTEX_GLSL_FIXTURE = [
  "attribute vec3 position;",
  "attribute vec3 normal;",
  "uniform mat4 mvp;",
  "uniform mat3 normalMatrix;",
  "uniform vec3 baseColor;",
  "uniform vec3 rimColor;",
  "uniform float rimGain;",
  "uniform float gain;",
  "uniform float light_ambient;",
  "uniform vec3 light_dir;",
  "varying vec3 vWorldNormal;",
  "",
  "void main() {",
  "  vWorldNormal = normalize((normalMatrix * normal));",
  "  gl_Position = (mvp * vec4(position, 1.0));",
  "}",
].join("\n");

const SELENA_SKINNABLE_FRAGMENT_GLSL_FIXTURE = [
  "precision mediump float;",
  "uniform mat4 mvp;",
  "uniform mat3 normalMatrix;",
  "uniform vec3 baseColor;",
  "uniform vec3 rimColor;",
  "uniform float rimGain;",
  "uniform float gain;",
  "uniform float light_ambient;",
  "uniform vec3 light_dir;",
  "varying vec3 vWorldNormal;",
  "",
  "void main() {",
  "  vec3 n = normalize(vWorldNormal);",
  "  float ndl = max(dot(n, light_dir), 0.0);",
  "  float lit = (light_ambient + (ndl * gain));",
  "  float rim = pow((1.0 - ndl), 3.0);",
  "  gl_FragColor = vec4(((baseColor * lit) + (rimColor * (rim * rimGain))), 1.0);",
  "}",
].join("\n");

const SELENA_SKINNABLE_SHADER_LAYOUT_FIXTURE = {
  schemaVersion: "selena.descriptor.v1",
  languageVersion: "selena.lang.v1",
  material: "FighterLit",
  kind: "mesh",
  entryPoints: { vertex: "vertexMain", fragment: "fragmentMain" },
  attributes: [
    { location: 0, name: "position", type: "vec3" },
    { location: 1, name: "normal", type: "vec3" },
  ],
  textures: [],
  uniformBlock: {
    size: 176,
    fields: [
      { name: "mvp", type: "mat4", offset: 0, size: 64 },
      { name: "normalMatrix", type: "mat3", offset: 64, size: 48 },
      { name: "baseColor", type: "vec3", offset: 112, size: 12 },
      { name: "rimColor", type: "vec3", offset: 128, size: 12 },
      { name: "rimGain", type: "float", offset: 140, size: 4 },
      { name: "gain", type: "float", offset: 144, size: 4 },
      { name: "light_ambient", type: "float", offset: 148, size: 4 },
      { name: "light_dir", type: "vec3", offset: 160, size: 12 },
    ],
    defaults: [
      { name: "baseColor", type: "vec3", values: [0.62, 0.66, 0.74] },
      { name: "rimColor", type: "vec3", values: [0.4, 0.85, 1] },
      { name: "rimGain", type: "float", values: [1.1] },
      { name: "gain", type: "float", values: [1] },
    ],
  },
  wgsl: { group: 0, binding: 0 },
  metal: { buffer: 0 },
};

// The counters of a water clock. A clock that never ran is an empty object.
interface SceneWaterClock {
  lastNowMS?: number; accumulatorMS?: number; anchored?: boolean; active?: boolean; paused?: boolean; reset?: boolean;
  ticks?: number; substeps?: number; dropped?: number; deltaSeconds?: number;
  tickSeq?: number; solverSubstepSeq?: number; droppedTicks?: number;
  simulationHz?: number; maxCatchUpTicks?: number; solverSubstepsPerTick?: number; tickMS?: number; tickSeconds?: number;
}
// Only an advance sets these. A reset leaves them as they were.
type SceneWaterClockRate = "simulationHz" | "maxCatchUpTicks" | "solverSubstepsPerTick" | "tickMS" | "tickSeconds";
interface SceneWaterClockAPI {
  sceneWaterAdvanceClock(clock: SceneWaterClock, nowMS: number, active: boolean, paused: boolean,
    options?: { simulationHz?: number; maxCatchUpTicks?: number; solverSubsteps?: number }): Required<SceneWaterClock>;
  sceneWaterResetClock(clock: SceneWaterClock, nowMS: number, active: boolean, paused: boolean):
    SceneWaterClock & Required<Omit<SceneWaterClock, SceneWaterClockRate>>;
}

function loadSceneWaterClockAPI(): SceneWaterClockAPI {
  // sceneNumber sits in the runtime-utils file and the water clock sits in the
  // scene core file. The bundles load them next to each other, so join them.
  const core = readBootstrapSrc("10-runtime-scene-utils.ts", "10-runtime-scene-core.ts");
  const start = core.indexOf("function sceneNumber(value, fallback)");
  const end = core.indexOf("function sceneNumberOrCSSVar", start);
  assert.notEqual(start, -1, "sceneNumber anchor missing from scene core");
  assert.notEqual(end, -1, "sceneNumberOrCSSVar anchor missing from scene core");
  const context: SandboxContext = {};
  vm.runInNewContext(
    '"use strict";\n' + core.slice(start, end) +
      "\nglobalThis.clockAPI = { sceneWaterAdvanceClock, sceneWaterResetClock };",
    context,
    { filename: "scene-water-clock.js" },
  );
  return context.clockAPI;
}

// --- WebGL chunk split (bootstrap-feature-scene3d-webgl.js) ------------------
//
// 16-scene-webgl.js left the base scene3d chunk. These tests pin the three
// behaviours the split must not break:
//   1. A WebGL page fetches the chunk and draws with WebGL.
//   2. A WebGPU page does NOT fetch the chunk at mount.
//   3. A page that cannot reach the chunk keeps walking the ladder to canvas2d
//      instead of stalling on a dead renderer.

function scene3dWebGLSplitManifest(mountID: string, props?: Record<string, unknown>) {
  return {
    runtime: { path: "/gosx/runtime.wasm" },
    engines: [
      {
        id: "gosx-engine-" + mountID,
        component: "GoSXScene3D",
        kind: "surface",
        mountId: mountID,
        jsExport: "GoSXScene3D",
        props: Object.assign({
          width: 320,
          height: 180,
          scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
        }, props || {}),
      },
    ],
  };
}

// --- WebGL customPost reserved auto-uniforms ---
//
// v0.35.9 repaired customPost DISPATCH: post effect kinds were lowercased, so
// "customPost" matched no backend case and the pass never ran. Once the pass
// started to run, a second defect became reachable. applyCustomPost read ONLY
// effect.uniforms, so RESERVED auto-uniforms — time above all — were never
// resolved. Any time-driven WebGL post effect therefore read time == 0 on
// every frame and stayed inert.
//
// The WebGPU post path (ensureCustomPostUniformBuffer -> sceneSelenaUniformData
// -> sceneSelenaUniformValue) and the WebGL mesh path (uploadSelenaUniforms ->
// selenaUniformValue) both resolve reserved uniforms. Only WebGL customPost did
// not. The bug class survived because every earlier test asserted that the pass
// DISPATCHED and none asserted what the pass RECEIVED. This test asserts
// uniform CONTENT.
const CUSTOM_POST_TIME_LAYOUT_FIXTURE = {
  schemaVersion: "selena.descriptor.v1",
  languageVersion: "selena.lang.v1",
  material: "TimedLens",
  kind: "post",
  entryPoints: { vertex: "vertexMain", fragment: "fragmentMain" },
  attributes: [{ location: 0, name: "a_position", type: "vec2" }],
  textures: [],
  uniformBlock: {
    size: 32,
    fields: [
      { name: "time", type: "float", offset: 0, size: 4 },
      { name: "amount", type: "float", offset: 4, size: 4 },
      { name: "tint", type: "vec3", offset: 16, size: 12 },
    ],
    defaults: [
      // A compiled `param time` ships its default of 0 inside customUniforms.
      // It must NOT shadow the engine clock — same precedence the mesh path
      // and the WebGPU post path apply (reserved names resolve first).
      { name: "time", type: "float", values: [0] },
      { name: "tint", type: "vec3", values: [0.25, 0.5, 0.75] },
    ],
  },
  wgsl: { group: 0, binding: 0 },
};

// sceneCoreSourceRange extracts a [startAnchor, endAnchor) slice from
// 10-runtime-scene-core.js — used to pull the REAL G2 QualityLadder
// normalizer (sceneQualityLadder et al.) and its two small dependencies
// into the adaptive-quality VM harness below, instead of stubbing them out,
// so ladder-driven harness tests exercise the exact same normalization the
// full bootstrap bundle runs.
function sceneCoreSourceRange(startAnchor: string, endAnchor: string) {
  const source = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  const start = source.indexOf(startAnchor);
  const end = source.indexOf(endAnchor, start);
  assert.notEqual(start, -1, "10-runtime-scene-core.js anchor missing: " + startAnchor);
  assert.notEqual(end, -1, "10-runtime-scene-core.js anchor missing: " + endAnchor);
  return source.slice(start, end);
}

// The device tier that the runtime found, and the tiers that it may run.
interface SceneCapability { tier?: string; lowPower?: boolean; reducedData?: boolean }
interface SceneQualityProfile {
  tier: string; detail: boolean; dprCap: number; expensivePassCadence: number;
  surfaceResolution: number; causticsResolution: number; objectShadowResolution: number;
  objectTextureMaxSide: number; objectTexturePixelBudget: number;
}
interface SceneQualityRung {
  name?: string;
  postEffects?: string[]; layerGroups?: string[];
  pointBudgetScale?: number; computeBudgetScale?: number; auxiliaryScale?: number;
  msaaSampleCap?: number; selectiveSpecular?: boolean; expensivePassCadence?: number; detail?: boolean;
}
type SceneQualityLadder = [SceneQualityRung, ...SceneQualityRung[]];
interface SceneLadderState { mode?: string; ladder?: SceneQualityRung[]; rungIndex?: number }
interface SceneAdaptiveQualityState extends SceneLadderState {
  enabled: boolean; mode: string;
  requestedTier: string; activeTier: string; tier: string;
  activeProfile: SceneQualityProfile; profiles: Record<string, SceneQualityProfile>;
  adaptivePostFX: boolean; postFXMobile: boolean; postFXSuppressed: boolean;
  gpuBudget: boolean; targetFrameMS: number; defaultTargetFrameMS: number; frameCapMS: number; severeFrameMS: number;
  cpuRAFBudgetMS: number; vsyncIntervalMS: number; rafTickIntervalMS: number; lastRAFNowMS: number | null; lastTickNowMS: number | null;
  warmupFrames: number; frameCount: number; validSamples: number; missingRendererSamples: number;
  badFrames: number; goodFrames: number; severeFrames: number;
  badFramesNeeded: number; severeFramesNeeded: number; tierPromoteFrames: number; rungPromoteFrames: number;
  promoteThreshold: number; rungPromoteThreshold: number; promotionBackoff: number;
  ewmaFrameMS: number; p95FrameMS: number; lastFrameMS: number;
  measurement: string; lastMeasurement: (SceneFrameSample & { durationMS: number }) | null; rendererSample?: SceneFrameSample | null;
  sampleWindow: number[]; sampleCursor: number; resumePending: boolean;
  cooldownMS: number; severeCooldownMS: number; cooldownUntilMS: number; severeCooldownUntilMS: number;
  transitionReason: string; qualityRevision: number;
  minDevicePixelRatio: number; currentMaxDevicePixelRatio: number; renderDevicePixelRatio: number;
}
// A ladder with at least one rung puts the controller in mode "ladder".
interface SceneLadderQualityState extends SceneAdaptiveQualityState {
  ladder: SceneQualityRung[]; rungIndex: number; rungRevision: number; rungReason: string; rungPromoteRule: string;
}
// The part of a scene state that the quality controller changes.
interface SceneEffectState {
  _adaptiveSourcePostEffects: ScenePostEffect[]; postEffects: ScenePostEffect[];
  environment?: object; _scrollCamera?: { start?: number; end?: number; _activeInputUntil?: number };
  _settling?: boolean; postToneMappingDenied?: boolean;
}
interface SceneFrameSample {
  source: string; scope?: string; gpuMS?: number; durationMS?: number; atMS?: number; frameSeq?: number;
  rendererDurationMS?: number; cpuDurationMS?: number;
}
// What the controller asks a renderer. Each backend answers what it can.
interface SceneMeasuredRenderer {
  pollPerformanceSample?(): SceneFrameSample | null;
  getPerformanceTimingStatus?(): { available: boolean; active: boolean; pending: boolean; source: string };
  suppressedPostFXAddsFXAA?(kept: boolean): boolean;
  drawnPostEffects?(): ScenePostEffect[] | null;
  iblStatus?(): { state: string; reason: string; active: boolean; requested?: boolean; radianceMipLevels?: number };
}
interface SceneGraphicsRecovery { resets: number; active: boolean; lossReason: string; returns: number[]; reprobeSince: number }
interface SceneQualityTagged { id: string; qualityGroup?: string; material?: string }
interface SceneSampledPoints extends SceneQualityTagged {
  count: number; positions: Float32Array; sizes?: Float32Array; colors?: Float32Array;
}
interface SceneAdaptiveQualityAPI {
  createSceneAdaptiveQualityState(
    props: Record<string, unknown> & ({ qualityLadder: SceneQualityLadder } | { scene: { qualityLadder: SceneQualityLadder } }),
    base: { explicitMaxDevicePixelRatio?: number }, capability: SceneCapability): SceneLadderQualityState;
  createSceneAdaptiveQualityState(props: Record<string, unknown>, base: { explicitMaxDevicePixelRatio?: number },
    capability: SceneCapability): SceneAdaptiveQualityState;
  applySceneAdaptiveQualityState(mount: FakeElement, state: SceneAdaptiveQualityState, nowMS: number, force?: boolean): void;
  scenePrimeAdaptiveQuality(state: SceneAdaptiveQualityState, viewport: object, mount: FakeElement, sceneState: SceneEffectState): void;
  sceneUpdateAdaptiveQuality(state: SceneAdaptiveQualityState, mount: FakeElement, sceneState: SceneEffectState, viewport: object,
    frameStart: number, frameNowMS: number, renderer: SceneMeasuredRenderer | null, onDemand?: boolean): boolean;
  sceneObserveAdaptiveQualityRAF(state: SceneAdaptiveQualityState, nowMS: number): void;
  sceneAdaptiveResumeSampling(state: SceneAdaptiveQualityState): void;
  createSceneGraphicsRecovery(): SceneGraphicsRecovery;
  sceneWebGPULossReturnAllowed(recovery: SceneGraphicsRecovery, nowMS: number, reason?: string): boolean;
  sceneDispatchGraphicsReset(mount: { dispatchEvent(event: FakeEvent): unknown }, recovery: SceneGraphicsRecovery,
    phase: string, backend: string, reason: string, lossReason?: string): void;
  sceneGraphicsResetSwap(mount: { dispatchEvent(event: FakeEvent): unknown }, recovery: SceneGraphicsRecovery,
    kind: string, reason: string): void;
  sceneApplyQualityLadderRung(sceneState: SceneEffectState, ladderState: SceneLadderState): boolean;
  sceneQualityLadderAdmittedGroups(state: SceneLadderState): string[] | null;
  sceneQualityLadderPointBudgetScale(state: SceneLadderState | null): number;
  sceneFilterObjectsByQualityGroups<Tagged extends SceneQualityTagged>(objects: Tagged[], admitted: string[] | null): Tagged[];
  sceneEffectivePointQualityGroup(point: SceneQualityTagged, pointQualityGroups: Map<string, string>): string;
  sceneFilterPointsByQualityGroups<Tagged extends SceneQualityTagged>(points: Tagged[], admitted: string[] | null,
    pointQualityGroups: Map<string, string>): Tagged[] & { qualitySkippedCount: number };
  sceneApplyPointBudgetScale(points: SceneSampledPoints[], scale: number): SceneSampledPoints[] & {
    qualityPointBudgetScale: number; qualityPointAuthoredInstances: number;
    qualityPointDrawInstances: number; qualityPointBudgetScaledEntries: number;
  };
  sceneSyncStatusBindings(mount: FakeElement): void;
  sceneAdaptivePostFXKept(source: ScenePostEffect[]): ScenePostEffect[];
  sceneAdaptivePostFXSheds(sceneState: SceneEffectState, renderer?: SceneMeasuredRenderer | null): boolean;
}

function loadSceneAdaptiveQualityAPI(): { api: SceneAdaptiveQualityAPI; clock: { now: number }; context: SandboxContext } {
  const source = readSceneMountSrc();
  const start = source.indexOf("function sceneStatusBindingLabel");
  const end = source.indexOf("function applyScenePostFXState", start);
  assert.notEqual(start, -1, "adaptive controller start anchor missing");
  assert.notEqual(end, -1, "adaptive controller end anchor missing");
  const dprStart = source.indexOf("function defaultSceneMaxDevicePixelRatio(");
  const dprEnd = source.indexOf("\n  }", dprStart) + 4;
  const capabilityDPR = source.slice(dprStart, dprEnd);
  const sceneProps = sceneCoreSourceRange("function sceneProps(props)", "function sceneCloneData");
  const sceneIsPlainObject = sceneCoreSourceRange("function sceneIsPlainObject(value)", "function normalizeSceneMaterialCapabilityTier");
  const qualityLadderCore = sceneCoreSourceRange(
    "// G2 QualityLadder — bidirectional work-based ABR",
    "function sceneCamera(props)",
  );
  const clock = { now: 0 };
  const context: SandboxContext = { __clock: clock };
  // The mount sources carry TypeScript annotations; run only their JavaScript.
  vm.runInNewContext(runtimeTypescript.transpileModule(`
    function sceneNumber(value, fallback) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }
    function sceneBool(value, fallback) { return value == null ? fallback : (value === false || value === "false" ? false : Boolean(value)); }
    function setAttrValue(mount, name, value) { const next = String(value == null ? "" : value); if (mount.getAttribute(name) !== next) mount.setAttribute(name, next); }
    function applyScenePostFXState() {}
    function gosxSceneEmit() {}
    const performance = { now: () => __clock.now };
  ` + capabilityDPR + sceneProps + sceneIsPlainObject + qualityLadderCore + source.slice(start, end) + `
    globalThis.adaptiveAPI = {
      createSceneAdaptiveQualityState, applySceneAdaptiveQualityState, sceneUpdateAdaptiveQuality,
      sceneObserveAdaptiveQualityRAF, sceneAdaptiveResumeSampling,
      createSceneGraphicsRecovery, sceneWebGPULossReturnAllowed, sceneDispatchGraphicsReset, sceneGraphicsResetSwap,
      sceneApplyQualityLadderRung, sceneQualityLadderAdmittedGroups, sceneFilterObjectsByQualityGroups,
      sceneEffectivePointQualityGroup, sceneFilterPointsByQualityGroups,
      sceneQualityLadderPointBudgetScale, sceneApplyPointBudgetScale,
      scenePrimeAdaptiveQuality,
      sceneSyncStatusBindings,
      sceneAdaptivePostFXKept, sceneAdaptivePostFXSheds,
    };
  `, { compilerOptions: { target: runtimeTypescript.ScriptTarget.ES2022 } }).outputText, context, { filename: "scene-adaptive-quality.js" });
  return { api: context.adaptiveAPI, clock, context };
}

interface SceneFramePacingPending { pendingK: number; pendingStreak: number }
interface SceneFramePacingAPI {
  sceneFramePacingMedianOf3(a?: number, b?: number, c?: number): number;
  sceneFramePacingBlendVsync(estimateMS?: number, sampleMS?: number): number;
  sceneFramePacingBlendCost(estimateMS?: number, sampleMS?: number): number;
  sceneFramePacingCandidateK(vsyncEstimateMS?: number, costEstimateMS?: number): number;
  sceneFramePacingMinKForInterval(vsyncEstimateMS?: number, minIntervalMS?: number): number;
  sceneFramePacingObserveCandidate(pendingK?: number, pendingStreak?: number, candidateK?: number): SceneFramePacingPending;
  sceneFramePacingCommitK(activeK?: number, pendingK?: number, pendingStreak?: number, commitStreak?: number): number;
  sceneFramePacingObserveTickGate(ticksSinceRender?: number, activeK?: number): { ticksSinceRender: number; shouldRender: boolean };
  sceneFramePacingAdvanceOnTick(vsyncSampleMS?: number, vsyncEstimateMS?: number, costEstimateMS?: number, activeK?: number,
    pendingK?: number, pendingStreak?: number, ticksSinceRender?: number, minIntervalMS?: number, commitStreak?: number):
    SceneFramePacingPending & { vsyncEstimateMS: number; activeK: number; ticksSinceRender: number; shouldRender: boolean };
}

// loadSceneFramePacingAPI exposes mount-frame-pacing.ts's pure decision
// helpers (the "vsync-divisor" adaptive frame pacing governor) for direct,
// no-DOM unit testing. Every helper is a pure function of primitive
// arguments with no external dependency (no sceneNumber/setAttrValue/
// performance), so the loader needs no stub preamble -- it just evaluates
// the file and republishes them by name, exactly like loadSceneAdaptiveQualityAPI does for the quality
// ladder governor above.
function loadSceneFramePacingAPI(): { api: SceneFramePacingAPI } {
  const source = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "mount-frame-pacing.ts"), "utf8");
  const context: SandboxContext = {};
  vm.runInNewContext(runtimeTypescript.transpileModule(source, { compilerOptions: { target: runtimeTypescript.ScriptTarget.ES2022 } }).outputText + `
    globalThis.framePacingAPI = {
      sceneFramePacingMedianOf3, sceneFramePacingBlendVsync, sceneFramePacingBlendCost,
      sceneFramePacingCandidateK, sceneFramePacingMinKForInterval,
      sceneFramePacingObserveCandidate, sceneFramePacingCommitK,
      sceneFramePacingObserveTickGate, sceneFramePacingAdvanceOnTick,
    };
  `, context, { filename: "scene-frame-pacing.js" });
  return { api: context.framePacingAPI };
}

interface SceneViewportBase {
  baseWidth: number; baseHeight: number; aspectRatio: number; responsive: boolean; explicitMaxDevicePixelRatio: number;
}
interface SceneViewport { cssWidth: number; cssHeight: number; devicePixelRatio: number; pixelWidth: number; pixelHeight: number }
// What the layout code reads from an element. A test gives what its case needs.
interface SceneViewportElement {
  getBoundingClientRect?(): { width: number; height: number; left: number; top: number };
  clientWidth?: number; clientHeight?: number; width?: number; height?: number;
  offsetParent?: object | null; offsetLeft?: number; offsetTop?: number;
  style?: Record<string, string>; computedStyle?: Record<string, string>;
  setAttribute?(name: string, value: string): void;
}
interface SceneViewportAPI {
  sceneViewportBase(props: Record<string, unknown>): SceneViewportBase;
  sceneViewportDevicePixelRatio(props: Record<string, unknown>, maximum: number, minimum?: number): number;
  sceneViewportFromMount(mount: SceneViewportElement, props: Record<string, unknown>, base: SceneViewportBase,
    canvas: SceneViewportElement | null, capability: SceneCapability, adaptiveQuality: object | null): SceneViewport;
  applySceneViewport(mount: SceneViewportElement, canvas: SceneViewportElement, labelLayer: SceneViewportElement | null,
    viewport: SceneViewport, base: SceneViewportBase): SceneViewport;
}
interface SceneViewportOptions { devicePixelRatio?: number; environment?: Record<string, unknown> }
interface SceneViewportCase extends SceneViewportOptions {
  measuredWidth?: number; measuredHeight?: number; canvasMeasuredWidth?: number; canvasMeasuredHeight?: number;
  base?: Partial<SceneViewportBase>; capability?: SceneCapability; adaptiveQuality?: object;
}

function loadSceneViewportAPI(options: SceneViewportOptions = {}): SceneViewportAPI {
  const mountSource = readSceneMountSrc();
  const start = mountSource.indexOf("function scenePhoneDevicePixelRatioCap");
  const end = mountSource.indexOf("function observeSceneViewport", start);
  assert.notEqual(start, -1, "viewport start anchor missing");
  assert.notEqual(end, -1, "viewport end anchor missing");
  const baseStart = mountSource.indexOf("function sceneViewportBase");
  const baseEnd = mountSource.indexOf("function scheduleSceneIdleTask", baseStart);
  assert.notEqual(baseStart, -1, "viewport base start anchor missing");
  assert.notEqual(baseEnd, -1, "viewport base end anchor missing");
  const devicePixelRatio = Number.isFinite(Number(options.devicePixelRatio))
    ? Number(options.devicePixelRatio)
    : 1;
  const environment = Object.assign({ devicePixelRatio }, options.environment || {});
  const context: SandboxContext = {
    window: {
      devicePixelRatio,
      getComputedStyle(element: SceneViewportElement | null) {
        return element && element.computedStyle || { paddingTop: "0px", paddingBottom: "0px" };
      },
    },
    __environment: environment,
  };
  vm.runInNewContext(`
    function sceneNumber(value, fallback) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }
    function sceneBool(value, fallback) { return value == null ? fallback : (value === false || value === "false" ? false : Boolean(value)); }
    function sceneEnvironmentState() { return __environment; }
    function sceneMediaQueryMatches() { return false; }
    function setAttrValue(element, name, value) { if (element && typeof element.setAttribute === "function") element.setAttribute(name, String(value)); }
    function setStyleValue(style, name, value) { if (style) { if (typeof style.setProperty === "function") style.setProperty(name, value); else style[name] = value; } }
    function defaultSceneMaxDevicePixelRatio(capability) {
      if (capability && (capability.reducedData || capability.lowPower)) {
        switch (capability.tier) {
          case "constrained": return 1.25;
          case "balanced": return 1.5;
          default: return 1.75;
        }
      }
      switch (capability && capability.tier) {
        case "constrained": return 1.5;
        case "balanced": return 1.75;
        default: return 2;
      }
    }
  ` + runtimeTypescript.transpileModule(mountSource.slice(baseStart, baseEnd) + mountSource.slice(start, end), { compilerOptions: { target: runtimeTypescript.ScriptTarget.ES2022 } }).outputText + `
    globalThis.viewportAPI = {
      sceneViewportBase,
      sceneViewportDevicePixelRatio,
      sceneViewportFromMount,
      applySceneViewport,
    };
  `, context, { filename: "scene-viewport.js" });
  return context.viewportAPI;
}

function resolveSceneViewportForTest(props: Record<string, unknown>, options: SceneViewportCase = {}) {
  const api = loadSceneViewportAPI(options);
  const width = Number.isFinite(Number(options.measuredWidth))
    ? Number(options.measuredWidth)
    : sceneNumberForTest(props && props.width, 390);
  const height = Number.isFinite(Number(options.measuredHeight))
    ? Number(options.measuredHeight)
    : sceneNumberForTest(props && props.height, 844);
  const base = api.sceneViewportBase(Object.assign({ responsive: false }, props || {}));
  if (options.base) Object.assign(base, options.base);
  const canvasWidth = Number.isFinite(Number(options.canvasMeasuredWidth))
    ? Number(options.canvasMeasuredWidth)
    : width;
  const canvasHeight = Number.isFinite(Number(options.canvasMeasuredHeight))
    ? Number(options.canvasMeasuredHeight)
    : height;
  const mountRect = { width, height, left: 0, top: 0 };
  const canvasRect = { width: canvasWidth, height: canvasHeight, left: 0, top: 0 };
  const mount = { getBoundingClientRect() { return mountRect; } };
  const canvas = { getBoundingClientRect() { return canvasRect; } };
  return api.sceneViewportFromMount(
    mount,
    Object.assign({ responsive: false }, props || {}),
    base,
    canvas,
    options.capability || { tier: "full" },
    options.adaptiveQuality || null,
  );
}

function sceneNumberForTest(value: unknown, fallback: number) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// The renderer hands out the sample that the test put in, once.
type FakeMeasuredRenderer = SceneMeasuredRenderer & { sample: SceneFrameSample | null };

function createAdaptiveQualityHarness(extraProps?: Record<string, unknown>) {
  const loaded = loadSceneAdaptiveQualityAPI();
  const props = Object.assign({
    adaptiveQuality: true,
    qualityTier: "balanced",
    adaptiveTargetFrameMS: 16,
    adaptiveWarmupFrames: 0,
    adaptiveCooldownMS: 1500,
    adaptiveSevereCooldownMS: 750,
    adaptivePostFX: true,
  }, extraProps || {});
  const state = loaded.api.createSceneAdaptiveQualityState(props, { explicitMaxDevicePixelRatio: 1.6 }, { tier: "full" });
  const mount = new FakeElement("div", null);
  const bloom = { kind: "bloom" };
  const sceneState: SceneEffectState = { _adaptiveSourcePostEffects: [bloom], postEffects: [bloom] };
  const renderer: FakeMeasuredRenderer = {
    sample: null,
    pollPerformanceSample() { const sample = this.sample; this.sample = null; return sample; },
  };
  let frameNowMS = 0;
  function sample(durationMS: number, advanceMS?: number | null) {
    const advance = advanceMS == null ? 16 : advanceMS;
    loaded.clock.now += advance;
    frameNowMS += advance;
    renderer.sample = { source: "gpu-test", gpuMS: durationMS, atMS: loaded.clock.now };
    return loaded.api.sceneUpdateAdaptiveQuality(state, mount, sceneState, {}, loaded.clock.now - 1, frameNowMS, renderer);
  }
  loaded.api.applySceneAdaptiveQualityState(mount, state, 0, true);
  sample(1); // resume/initial anchor is deliberately excluded
  return { ...loaded, state, mount, sceneState, renderer, sample };
}

// --- G2 QualityLadder governor (bidirectional work-based ABR) ---
//
// Same fake-clock/renderer-sample harness pattern as createAdaptiveQualityHarness
// above, but authors a scene.qualityLadder prop (the Go-lowered wire shape —
// see scene/quality_ladder.go) so createSceneAdaptiveQualityState takes the
// mode: "ladder" branch. loadSceneAdaptiveQualityAPI splices in the REAL
// sceneQualityLadder normalizer from 10-runtime-scene-core.js (not a stub),
// so this exercises the exact same rung normalization the full bootstrap
// bundle runs.
function createQualityLadderHarness(qualityLadder: SceneQualityLadder, extraProps?: Record<string, unknown>) {
  const loaded = loadSceneAdaptiveQualityAPI();
  const props = Object.assign({
    scene: { qualityLadder },
    adaptiveTargetFrameMS: 16,
    adaptiveWarmupFrames: 0,
    adaptiveCooldownMS: 1500,
    adaptiveSevereCooldownMS: 750,
  }, extraProps || {});
  const state = loaded.api.createSceneAdaptiveQualityState(props, { explicitMaxDevicePixelRatio: 1.6 }, { tier: "full" });
  const mount = new FakeElement("div", null);
  const bloom = { kind: "bloom" };
  const tonemap = { kind: "toneMapping" };
  const customLens = { kind: "customPost", name: "test-lens", vertexGLSL: "attribute vec2 a;", fragmentGLSL: "void main(){}" };
  const sourceEffects = [bloom, tonemap, customLens];
  const sceneState: SceneEffectState = { _adaptiveSourcePostEffects: sourceEffects, postEffects: sourceEffects.slice() };
  const renderer: FakeMeasuredRenderer = {
    sample: null,
    pollPerformanceSample() { const sample = this.sample; this.sample = null; return sample; },
  };
  let frameNowMS = 0;
  function sample(durationMS: number, advanceMS?: number | null) {
    const advance = advanceMS == null ? 16 : advanceMS;
    loaded.clock.now += advance;
    frameNowMS += advance;
    renderer.sample = { source: "gpu-test", gpuMS: durationMS, atMS: loaded.clock.now };
    return loaded.api.sceneUpdateAdaptiveQuality(state, mount, sceneState, {}, loaded.clock.now - 1, frameNowMS, renderer);
  }
  loaded.api.scenePrimeAdaptiveQuality(state, {}, mount, sceneState);
  sample(1); // resume/initial anchor is deliberately excluded, mirrors createAdaptiveQualityHarness
  return { ...loaded, state, mount, sceneState, renderer, sample, bloom, tonemap, customLens, sourceEffects };
}

const THREE_RUNG_LADDER: SceneQualityLadder = [
  { name: "raw" },
  { name: "glow", postEffects: ["bloom"], layerGroups: ["particles"], pointBudgetScale: 0.5 },
  { name: "full", postEffects: ["bloom", "toneMapping", "test-lens"], layerGroups: ["particles", "far-decor"] },
];

// createQualityLadderRAFHarness is createQualityLadderHarness's cpu-raf
// counterpart: renderer.pollPerformanceSample() always returns null (no
// GPU timestamp-query support — the common case on regular Chrome stable)
// and there is no getPerformanceTimingStatus, so sceneUpdateQualityLadder
// falls through to the cpu-raf sample built from the rAF interval, exactly
// like a real un-timed browser session. sample(intervalMS) drives both the
// wall clock and the rAF timestamp by the same amount, so a constant
// intervalMS simulates a steady vsync-locked frame cadence.
function createQualityLadderRAFHarness(qualityLadder: SceneQualityLadder, extraProps?: Record<string, unknown>) {
  const loaded = loadSceneAdaptiveQualityAPI();
  const props = Object.assign({
    scene: { qualityLadder },
    adaptiveTargetFrameMS: 16,
    adaptiveWarmupFrames: 0,
    adaptiveCooldownMS: 1500,
    adaptiveSevereCooldownMS: 750,
  }, extraProps || {});
  const state = loaded.api.createSceneAdaptiveQualityState(props, { explicitMaxDevicePixelRatio: 1.6 }, { tier: "full" });
  const mount = new FakeElement("div", null);
  const sceneState: SceneEffectState = { _adaptiveSourcePostEffects: [], postEffects: [] };
  const renderer: SceneMeasuredRenderer = {
    pollPerformanceSample() { return null; }, // no GPU timing available
  };
  let frameNowMS = 0;
  function sample(intervalMS?: number | null) {
    const advance = intervalMS == null ? 16.7 : intervalMS;
    loaded.clock.now += advance;
    frameNowMS += advance;
    return loaded.api.sceneUpdateAdaptiveQuality(state, mount, sceneState, {}, loaded.clock.now - 1, frameNowMS, renderer);
  }
  loaded.api.scenePrimeAdaptiveQuality(state, {}, mount, sceneState);
  sample(1); // resume/initial anchor is deliberately excluded, mirrors createQualityLadderHarness
  return { ...loaded, state, mount, sceneState, renderer, sample };
}

// --- v0.33.1: empty/absent LayerGroups at the QualityStartRung must admit
// everything from frame one, exactly like it does when the same empty-
// LayerGroups rung is reached later via promotion/demotion ---
//
// Bug: sceneQualityLadderAdmittedGroups returned the active rung's
// normalized `layerGroups` array verbatim. normalizeSceneQualityRung always
// materializes that field as an array — `[]` for a rung with none authored,
// never undefined — and `[]` is truthy in JS. The filter functions'
// `!admittedGroups` back-compat check therefore saw "filtering is active"
// instead of "no filtering", and since `[].indexOf(anything)` is always -1,
// every TAGGED (non-empty qualityGroup) entry was rejected while untagged
// entries still passed — so a scene whose QualityStartRung pointed straight
// at an empty-LayerGroups rung lost every tagged mesh/points entry from the
// very first frame, before any promotion/demotion had a chance to run.
const RAW_TO_GLOW_LADDER: SceneQualityLadder = [
  { name: "raw" }, // no LayerGroups authored -> must admit everything
  { name: "glow", layerGroups: ["particles"] },
];

interface TelemetryEvent {
  cat: string; msg: string; lvl?: string; ts?: number; fields?: Record<string, unknown>; [field: string]: unknown;
}
interface TelemetryBatch { sid?: string; events?: TelemetryEvent[]; [field: string]: unknown }
// What a test's own __gosx_emit records of a call.
interface EmittedEvent<Fields extends object = Record<string, unknown>> {
  level: string; cat: string; msg: string; fields: Fields;
}
// The same call, in the tests that write the names out.
interface TelemetryRecord<Fields = unknown> { level: string; category: string; message: string; fields: Fields }

function telemetryPostBodies(env: Pick<RuntimeTestEnv, "context" | "fetchCalls">): TelemetryBatch[] {
  return env.fetchCalls
    .filter((call) => (call.url === "/_gosx/client-events" || call.url === env.context.location.origin + "/_gosx/client-events")
      && call.init && call.init.method === "POST")
    .map((call) => JSON.parse(call.init.body as string));
}

function telemetryEvents(env: Pick<RuntimeTestEnv, "context" | "fetchCalls">) {
  const bodies = telemetryPostBodies(env);
  const events: TelemetryEvent[] = [];
  for (const body of bodies) {
    if (body && Array.isArray(body.events)) {
      for (const event of body.events) {
        events.push(event);
      }
    }
  }
  return events;
}

const VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT = `window.__hlsInstances = [];
window.Hls = function FakeHls(config) {
  const self = this;
  self.config = config;
  self.handlers = {};
  self.audioTracks = [];
  self.levels = [];
  self.audioTrackSets = [];
  self.nextLevelSets = [];
  self._audioTrack = -1;
  self._currentLevel = -1;
  self._nextLevel = -1;
  self.attachMedia = function(video) { self.video = video; };
  self.loadSource = function(src) { self.src = src; };
  self.on = function(event, handler) { self.handlers[event] = handler; };
  self.destroy = function() {};
  Object.defineProperty(self, "audioTrack", {
    get: function() { return self._audioTrack; },
    set: function(value) { self._audioTrack = value; self.audioTrackSets.push(value); },
  });
  Object.defineProperty(self, "currentLevel", {
    get: function() { return self._currentLevel; },
    set: function(value) { self._currentLevel = value; },
  });
  Object.defineProperty(self, "nextLevel", {
    get: function() { return self._nextLevel; },
    set: function(value) { self._nextLevel = value; self.nextLevelSets.push(value); },
  });
  window.__hlsInstances.push(self);
};
window.Hls.isSupported = function() { return true; };
window.Hls.Events = {
  MANIFEST_PARSED: "hlsManifestParsed",
  SUBTITLE_TRACKS_UPDATED: "hlsSubtitleTracksUpdated",
  ERROR: "hlsError",
  AUDIO_TRACKS_UPDATED: "hlsAudioTracksUpdated",
  AUDIO_TRACK_SWITCHED: "hlsAudioTrackSwitched",
  LEVELS_UPDATED: "hlsLevelsUpdated",
  LEVEL_SWITCHED: "hlsLevelSwitched",
  LEVEL_LOADED: "hlsLevelLoaded",
};`;

interface VideoSyncDecision {
  kind: string; reason: string; rate: number; seekTo: number; actualRate: number; resetRate: boolean;
  preloadPhase: string; ready: boolean; stalled: boolean;
}
interface VideoSyncEngine {
  ingest(serverTimeMs: number, position: number, playing: boolean, receivedPerfMs: number): void;
  rtt(rttMs: number): void;
  tick(currentTime: number, perfNowMs: number, bufferedAhead: number, paused: boolean): VideoSyncDecision;
  onPlaybackStart(perfNowMs: number): void;
}

// ---------------------------------------------------------------------------
// Video drift engine: JS fallback ↔ Go golden parity.
//
// 28-video-sync-fallback.ts is a pure-JS port of the Go videosync engine
// (client/videosync). The committed golden vector — produced by the Go
// Engine — is replayed through a fresh JS engine; the decision stream MUST
// match. kind/preloadPhase/ready/stalled/resetRate are exact; rate/seekTo/
// actualRate within 1e-3. If this diverges, the JS port is wrong (the Go side
// is the source of truth) — do NOT edit the golden to fit the JS.
// ---------------------------------------------------------------------------
function loadVideoSyncJSEngineFactory(): (config: Record<string, unknown>) => VideoSyncEngine {
  // Extract the factory from the UNMINIFIED 28- source (mirrors how the other
  // source-extraction tests read bootstrap-src/*.js directly), eval it in an
  // isolated context whose only global is `window`, and pull the factory off.
  const source = fs.readFileSync(
    path.join(__dirname, "bootstrap-src", "28-video-sync-fallback.ts"),
    "utf8",
  );
  const sandbox: SandboxContext = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "28-video-sync-fallback.ts" });
  const factory = sandbox.window.__gosx_video_sync_js_create;
  assert.equal(
    typeof factory,
    "function",
    "28-video-sync-fallback.ts must install window.__gosx_video_sync_js_create",
  );
  return factory;
}

// -----------------------------------------------------------------------------
// Canvas2D painter — paintCanvasBundle(ctx, bundle, cssWidth, cssHeight, dpr)
//
// The painter is the JS half of the canvas2d paint loop: it takes a
// RenderBundle (as emitted by __gosx_render_canvas), computes the screen
// transform from the OrthoCamera2D contract (mode "ortho2d"; camera.x = panX,
// camera.y = panY, camera.z = zoom), and replays the bundle's objects/lines/
// labels onto a 2D context. The transform it must replicate is:
//
//     screenX = (worldX - panX) * zoom + cssWidth / 2
//     screenY = (cssHeight / 2) - (worldY - panY) * zoom   (NDC +Y up → canvas +Y down)
//
// These tests feed a hand-built bundle to a FAKE 2D context that records every
// draw call and assert the resulting screen coordinates.
// -----------------------------------------------------------------------------

interface CanvasPaintOps {
  clearRect: { x: number; y: number; w: number; h: number };
  fillRect: { x: number; y: number; w: number; h: number; fillStyle: string };
  moveTo: { x: number; y: number };
  lineTo: { x: number; y: number };
  stroke: { strokeStyle: string; lineWidth: number };
  fillText: { text: string; x: number; y: number; fillStyle: string; font: string };
  setTransform: { a: number; b: number; c: number; d: number; e: number; f: number };
  scale: { x: number; y: number };
  beginPath: {}; save: {}; restore: {};
}
type CanvasPaintOp = { [Op in keyof CanvasPaintOps]: { op: Op } & CanvasPaintOps[Op] }[keyof CanvasPaintOps];
interface FakePaintContext {
  fillStyle: string; strokeStyle: string; lineWidth: number; font: string; textBaseline: string; textAlign: string;
  calls: CanvasPaintOp[];
  clearRect?(x: number, y: number, w: number, h: number): void;
  fillRect?(x: number, y: number, w: number, h: number): void;
  beginPath?(): void;
  moveTo?(x: number, y: number): void;
  lineTo?(x: number, y: number): void;
  stroke?(): void;
  fillText?(text: string, x: number, y: number): void;
  save?(): void;
  restore?(): void;
  setTransform?(a: number, b: number, c: number, d: number, e: number, f: number): void;
  scale?(x: number, y: number): void;
}
type CanvasPainter = (ctx: FakePaintContext, bundle: object, cssWidth: number, cssHeight: number, dpr: number) => void;

// loadCanvasPainter evaluates the standalone painter fragment in an isolated
// sandbox and returns the exposed window.__gosx_paint_canvas_bundle function.
function loadCanvasPainter(): CanvasPainter {
  const source = fs.readFileSync(
    path.join(__dirname, "bootstrap-src", "26b1-canvas2d-painter.ts"),
    "utf8",
  );
  const sandbox: SandboxContext = {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "26b1-canvas2d-painter.ts" });
  const fn = sandbox.window.__gosx_paint_canvas_bundle;
  assert.equal(typeof fn, "function", "painter must expose window.__gosx_paint_canvas_bundle");
  return fn;
}

// makeFakeContext2D returns a CanvasRenderingContext2D-like recorder. It tracks
// fillStyle/strokeStyle/lineWidth/font assignments and records each draw call
// (with the style in effect at call time) into a flat `calls` array.
function makeFakeContext2D() {
  const ctx: FakePaintContext = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textBaseline: "",
    textAlign: "",
    calls: [],
  };
  ctx.clearRect = (x, y, w, h) => ctx.calls.push({ op: "clearRect", x, y, w, h });
  ctx.fillRect = (x, y, w, h) =>
    ctx.calls.push({ op: "fillRect", x, y, w, h, fillStyle: ctx.fillStyle });
  ctx.beginPath = () => ctx.calls.push({ op: "beginPath" });
  ctx.moveTo = (x, y) => ctx.calls.push({ op: "moveTo", x, y });
  ctx.lineTo = (x, y) => ctx.calls.push({ op: "lineTo", x, y });
  ctx.stroke = () =>
    ctx.calls.push({ op: "stroke", strokeStyle: ctx.strokeStyle, lineWidth: ctx.lineWidth });
  ctx.fillText = (text, x, y) =>
    ctx.calls.push({ op: "fillText", text, x, y, fillStyle: ctx.fillStyle, font: ctx.font });
  ctx.save = () => ctx.calls.push({ op: "save" });
  ctx.restore = () => ctx.calls.push({ op: "restore" });
  ctx.setTransform = (a, b, c, d, e, f) =>
    ctx.calls.push({ op: "setTransform", a, b, c, d, e, f });
  ctx.scale = (x, y) => ctx.calls.push({ op: "scale", x, y });
  return ctx;
}

function callsOfType<Op extends keyof CanvasPaintOps>(ctx: FakePaintContext, op: Op) {
  return ctx.calls.filter((c): c is Extract<CanvasPaintOp, { op: Op }> => c.op === op);
}

// nodeFillRects returns fillRect calls that are NOT the full-viewport background
// fill (which the painter emits at the origin in CSS-logical pixels; the caller
// pre-scales the context for the device pixel ratio, so dpr does not change the
// logical fill region).
function nodeFillRects(ctx: FakePaintContext, cssWidth: number, cssHeight: number) {
  return callsOfType(ctx, "fillRect").filter(
    (c) => !(c.x === 0 && c.y === 0 && c.w === cssWidth && c.h === cssHeight),
  );
}

// -----------------------------------------------------------------------------
// Ortho-2D WebGPU camera math — sceneMat4Ortho2DView/Proj/ViewProj
// (bootstrap-src/11-scene-math.ts, exported through window.__gosx_scene3d_api).
//
// sceneMat4Ortho2DViewProj is the JS half of the pinned cross-language golden
// contract with the native 2D board camera: render/bundle/math.go
// computeOrthoCamera2DMVP, guarded by TestComputeOrthoCamera2DMVP_Golden
// (render/bundle/ortho_camera_2d_golden_test.go). The values asserted below are
// copied verbatim from that Go test — if either side drifts, both suites fail.
//
// The helpers read the RAW engine.RenderCamera wire fields (mode, x/y = pan,
// z = zoom, near/far) and are deliberately NOT routed through sceneRenderCamera,
// whose 3D defaults (z→6, near→0.05, far→128) would silently mangle them.
// -----------------------------------------------------------------------------

// loadScene3DApiContext boots the full monolithic bundle in a fake DOM and
// returns window.__gosx_scene3d_api — the same object the chunked
// bootstrap-feature-scene3d-webgpu.js prefix destructures at load time.
async function loadScene3DApiContext() {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  assert.ok(api, "bootstrap must publish window.__gosx_scene3d_api");
  return api;
}

function assertMat4Approx(out: ArrayLike<number>, expectations: Iterable<[index: number, want: number]>, label: string) {
  for (const [index, want] of expectations) {
    const got = out[index];
    assert.ok(
      Math.abs(got - want) <= 1e-5,
      `${label} m[${index}] = ${got}, want ${want}`,
    );
  }
}

// -----------------------------------------------------------------------------
// Ortho-2D board bundle → 16a WebGPU renderer (adaptOrtho2DBoardBundle seam)
//
// The Go board pipeline (render/bundle2d.ComputeCanvasGPUBundle) marshals an
// engine.RenderBundle in the NATIVE renderer vocabulary: rect quads live in
// bundle.objects (vertexOffset/vertexCount/materialIndex) sliced into
// bundle.worldPositions/worldNormals/worldUVs. 16a draws from the JS
// scene-core vocabulary instead (meshObjects + worldMeshPositions/...). The
// adaptOrtho2DBoardBundle seam at the top of 16a's render() bridges the two by
// ZERO-COPY aliasing — these tests drive the REAL chunked renderer
// (bootstrap-feature-scene3d.js + bootstrap-feature-scene3d-webgpu.js) against
// a fake GPUDevice and assert observable draw behavior, not source shape.
//
// Fixtures are the SHARED Go↔JS goldens in render/bundle2d/testdata/ —
// bundle2d's TestBoardGPUBundleGolden asserts
// MarshalCanvasBundle(ComputeCanvasGPUBundleWithBackground(nodes, "#102030",
// 640, 480, 0.5, 0, 0)) equals these bytes byte-for-byte (the node lists live
// next to that test), so what renders here is EXACTLY what Go emits.
// Regenerate with GOSX_UPDATE_BOARD_FIXTURES=1 go test ./render/bundle2d/.
// Zoom 0.5 is deliberate: at zoom < 1 the board objects are NOT bounds-culled
// by sceneBoundsViewCulled, so the fixtures also pin the regression where
// scene-core's buildSceneWorldDrawPlan misread native board objects (which
// have worldPositions but no worldColors) as world-line records and threw.
// -----------------------------------------------------------------------------

function readBoardFixture(name: string) {
  return fs.readFileSync(
    path.join(__dirname, "..", "..", "render", "bundle2d", "testdata", name),
    "utf8",
  );
}

// Two-rect board ({ID:"card-a",Kind:"rect",X:16,Y:24,Width:200,Height:120,
// Color:"#3a86ff"}, {ID:"card-b",Kind:"rect",X:280,Y:60,Width:160,Height:90,
// Color:"#ffbe0b"}). NOTE: the first object's vertexOffset/materialIndex are
// ABSENT — Go's `omitempty` elides zero values on the wire; the seam restores
// both. Materials carry the Selena BoardFill attach (customVertexWGSL/
// customFragmentWGSL/shaderBackend/shaderLayout + customUniforms.baseColor).
const goBoardBundleRectsJSON = readBoardFixture("board_fixture_rects.json");

// Mixed board (1 rect + 2 lines + 1 label + 1 sprite). Since M1 slice 2A the
// Go attach (AttachBoardGPUGeometry) expands lines and sprites into z=0
// quads appended to objects/worldPositions in painter z-order (rect → lines
// → sprite), so the fixture carries FOUR drawable objects: the rect and the
// two lines on flat+Selena BoardFill materials, the sprite on a bare
// {kind:"sprite", color:"#ffffff", texture, unlit} material that draws
// unlit-textured through 16a's default PBR object path (no Selena attach). The
// lines/labels/sprites wire arrays still ride unchanged
// ({from:{x,y},to:{x,y},color,lineWidth} etc.); labels stay undrawn here
// (slice 2C renders them as a DOM overlay).
const goBoardBundleMixedJSON = readBoardFixture("board_fixture_mixed.json");
const goBoardBundleMixedWithHTMLJSON = JSON.stringify(Object.assign(
  {},
  JSON.parse(goBoardBundleMixedJSON),
  {
    html: [{
      id: "page:home",
      markup: '<h1 contenteditable data-studio-field="home.hero.headline">Hi</h1>',
      x: 20,
      y: 20,
      width: 240,
      height: 80,
      pointerEvents: "auto",
    }],
  },
));

type BindingKind = "uniform" | "storage-read" | "storage-read_write" | "texture" | "sampler";

// parseWGSLBindingKinds extracts every `@group(G) @binding(B) var ...`
// declaration from a WGSL source string into a Map keyed "G:B" -> kind, where
// kind is one of "uniform", "storage-read", "storage-read_write", "texture",
// or "sampler". This is a lightweight scan (mirroring the same small set of
// regexes the Go host-binding-descriptor test uses --
// examples/gosx-docs/.../water/selena_wgsl_binding_test.go -- not a full WGSL
// parser), used ONLY by makeFakeGPUDevice's opt-in `validateBindings` mode.
function parseWGSLBindingKinds(source?: string) {
  const kinds = new Map<string, BindingKind>();
  const src = typeof source === "string" ? source : "";
  const textureOrSamplerRE = /@group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\)\s*var\s+\w+\s*:\s*(texture_\w+(?:<[^>]*>)?|sampler)\s*;/g;
  const storageRE = /@group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\)\s*var<storage,\s*(read_write|read)>\s*\w+\s*:/g;
  const uniformRE = /@group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\)\s*var<uniform>\s*\w+\s*:/g;
  let m;
  while ((m = textureOrSamplerRE.exec(src))) {
    kinds.set(m[1] + ":" + m[2], m[3] === "sampler" ? "sampler" : "texture");
  }
  while ((m = storageRE.exec(src))) {
    kinds.set(m[1] + ":" + m[2], m[3] === "read_write" ? "storage-read_write" : "storage-read");
  }
  while ((m = uniformRE.exec(src))) {
    kinds.set(m[1] + ":" + m[2], "uniform");
  }
  return kinds;
}

// gpuBindGroupLayoutEntryKind classifies one GPUBindGroupLayoutEntry the same
// way parseWGSLBindingKinds classifies a WGSL declaration, so the two can be
// compared directly by makeFakeGPUDevice's validator.
function gpuBindGroupLayoutEntryKind(entry?: GPUBindGroupLayoutEntry | null): BindingKind | null {
  if (!entry) return null;
  if (entry.texture) return "texture";
  if (entry.sampler) return "sampler";
  if (entry.buffer) {
    if (entry.buffer.type === "uniform") return "uniform";
    if (entry.buffer.type === "storage") return "storage-read_write";
    if (entry.buffer.type === "read-only-storage") return "storage-read";
  }
  return null;
}

interface FakeGPUDeviceOptions {
  validateBindings?: boolean;
  timestampQuery?: boolean; timestampEncoder?: boolean; writeTimestamp?: boolean;
  zeroFrameStamps?: boolean; passStampsMS?: number[] | null;
  renderBundles?: boolean;
  lost?: Promise<FakeGPUDeviceLoss>;
}
interface FakeGPUDeviceLoss { reason?: string; message?: string }

// The objects of the recording device. Each keeps the descriptor that it was
// made from, so that a test can walk from a draw to its pipeline and layouts.
interface FakeGPUBuffer {
  __kind: "buffer"; size: number; usage: number; destroyed?: boolean;
  destroy(): void;
  // The fake keeps no record of the destroy calls. A test that wants one wraps createBuffer.
  label?: string; destroyCalls?: number; _destroyed?: boolean;
  _backing?: ArrayBuffer;
  mapAsync?(): Promise<void>;
  getMappedRange?(): ArrayBuffer | undefined;
  unmap?(): void;
}
// Most passes give an array, and a few give the named form.
interface FakeGPUExtent extends Array<number> { width?: number; height?: number; depthOrArrayLayers?: number }
interface FakeGPUTextureDescriptor extends Omit<GPUTextureDescriptor, "size"> { size: FakeGPUExtent }
interface FakeGPUTexture {
  __kind: "texture"; id: number; desc: FakeGPUTextureDescriptor; destroyed?: boolean;
  createView(desc?: GPUTextureViewDescriptor): FakeGPUTextureView;
  destroy(): void;
}
// What a bind group entry can hold. The fake views give only the id of their
// texture, so a test that needs more replaces createView and gives a view of its own.
interface FakeGPUTextureView {
  __kind?: "textureView" | "canvasTextureView"; textureId?: number;
  texture?: FakeGPUTexture; desc?: GPUTextureViewDescriptor;
  buffer?: undefined; offset?: undefined; size?: undefined;
}
interface FakeGPUSampler {
  __kind: "sampler"; desc?: GPUSamplerDescriptor;
  textureId?: undefined; texture?: undefined; buffer?: undefined; offset?: undefined; size?: undefined;
}
interface FakeGPUBufferBinding {
  buffer: FakeGPUBuffer; offset?: number; size?: number;
  __kind?: undefined; textureId?: undefined; texture?: undefined; desc?: undefined;
}
type FakeGPUBindingResource = FakeGPUBufferBinding | FakeGPUTextureView | FakeGPUSampler;
interface FakeGPUBindGroupEntry { binding: number; resource: FakeGPUBindingResource }

interface FakeGPUBindGroupLayoutDescriptor { label?: string; entries: GPUBindGroupLayoutEntry[] }
interface FakeGPUBindGroupLayout { __kind: "bindGroupLayout"; desc: FakeGPUBindGroupLayoutDescriptor }
interface FakeGPUBindGroupDescriptor { label?: string; layout: FakeGPUBindGroupLayout; entries: FakeGPUBindGroupEntry[] }
interface FakeGPUBindGroup { __kind: "bindGroup"; desc: FakeGPUBindGroupDescriptor }
interface FakeGPUPipelineLayoutDescriptor { label?: string; bindGroupLayouts: FakeGPUBindGroupLayout[] }
interface FakeGPUPipelineLayout { __kind: "pipelineLayout"; desc: FakeGPUPipelineLayoutDescriptor }
type FakeGPUAutoLayout = "auto" & { desc?: undefined };

interface FakeGPUCompilationMessage { type: string; message: string; lineNum?: number; linePos?: number }
interface FakeGPUShaderModule {
  __kind: "shaderModule"; label?: string; code: string;
  getCompilationInfo?(): Promise<{ messages: FakeGPUCompilationMessage[] }>;
}
interface FakeGPUShaderStage { module: FakeGPUShaderModule; entryPoint?: string; constants?: Record<string, number> }
interface FakeGPUComputePipelineDescriptor {
  label?: string; layout: FakeGPUPipelineLayout | FakeGPUAutoLayout; compute: FakeGPUShaderStage;
}
interface FakeGPUComputePipeline { __kind: "computePipeline"; label?: string; desc: FakeGPUComputePipelineDescriptor }
interface FakeGPUVertexLayout extends Omit<GPUVertexBufferLayout, "attributes"> { attributes: GPUVertexAttribute[] }
interface FakeGPURenderPipelineDescriptor {
  label?: string; layout: FakeGPUPipelineLayout | FakeGPUAutoLayout;
  vertex: FakeGPUShaderStage & { buffers?: FakeGPUVertexLayout[] };
  fragment?: FakeGPUShaderStage & { targets: GPUColorTargetState[] };
  primitive?: GPUPrimitiveState; depthStencil?: GPUDepthStencilState; multisample?: GPUMultisampleState;
}
interface FakeGPURenderPipeline {
  __kind: "renderPipeline"; label?: string; desc: FakeGPURenderPipelineDescriptor;
  getBindGroupLayout(index: number): FakeGPUBindGroupLayout;
}

interface FakeGPUTimestampWrites { querySet: object; beginningOfPassWriteIndex?: number; endOfPassWriteIndex?: number }
interface FakeGPUColorAttachment extends Partial<Omit<GPURenderPassColorAttachment, "view" | "resolveTarget" | "clearValue">> {
  view: FakeGPUTextureView; resolveTarget?: FakeGPUTextureView; clearValue?: GPUColorDict;
}
interface FakeGPUDepthAttachment extends Omit<GPURenderPassDepthStencilAttachment, "view"> { view: FakeGPUTextureView }
interface FakeGPURenderPassDescriptor {
  label?: string;
  colorAttachments: FakeGPUColorAttachment[]; depthStencilAttachment?: FakeGPUDepthAttachment;
  timestampWrites?: FakeGPUTimestampWrites;
}
interface FakeGPUComputePassDescriptor { label?: string; timestampWrites?: FakeGPUTimestampWrites }

interface RecordedBindGroup { slot: number; group: FakeGPUBindGroup; dynamicOffsets?: number[] }
interface RecordedVertexBuffer { slot: number; buffer: FakeGPUBuffer; offset?: number; size?: number }
interface RecordedIndexBuffer { buffer: FakeGPUBuffer; format: GPUIndexFormat; offset?: number; size?: number }
interface RecordedDraw<Pipeline = FakeGPURenderPipeline> { vertexCount: number; instanceCount: number; pipeline: Pipeline | null }
interface RecordedIndexedDraw<Pipeline = FakeGPURenderPipeline> {
  indexCount: number; instanceCount: number; firstIndex: number; baseVertex: number; firstInstance: number;
  pipeline: Pipeline | null;
}
interface RecordedIndirectDraw<Pipeline = FakeGPURenderPipeline> {
  buffer: FakeGPUBuffer; offset: number; pipeline: Pipeline | null; materialBinding?: RecordedBindGroup;
}
interface RecordedIndexedIndirectDraw<Pipeline = FakeGPURenderPipeline> extends RecordedIndirectDraw<Pipeline> {
  indexBuffer: RecordedIndexBuffer | null;
}
type RecordedDispatch<Pipeline = FakeGPUComputePipeline> = {
  workgroupCountX: number; workgroupCountY: number; workgroupCountZ: number; pipeline: Pipeline | null;
  indirect?: undefined; offset?: undefined;
} | {
  indirect: FakeGPUBuffer; offset: number; pipeline: Pipeline | null;
  workgroupCountX?: undefined; workgroupCountY?: undefined; workgroupCountZ?: undefined;
};

// One pass, or one render bundle, with the calls that it received.
interface FakeGPUPass<Descriptor = FakeGPURenderPassDescriptor, Pipeline = FakeGPURenderPipeline> {
  kind: "render" | "compute" | "bundle";
  descriptor: Descriptor;
  draws: RecordedDraw<Pipeline>[]; drawIndexeds: RecordedIndexedDraw<Pipeline>[];
  drawIndirects: RecordedIndirectDraw<Pipeline>[]; drawIndexedIndirects: RecordedIndexedIndirectDraw<Pipeline>[];
  dispatches: RecordedDispatch<Pipeline>[];
  pipelines: Pipeline[]; bindGroups: RecordedBindGroup[];
  vertexBuffers: RecordedVertexBuffer[]; indexBuffers: RecordedIndexBuffer[];
  executedBundles?: FakeGPURenderBundle[];
  ended: boolean;
  setPipeline(pipeline: Pipeline): void;
  setBindGroup(slot: number, group: FakeGPUBindGroup, dynamicOffsets?: ArrayLike<number>): void;
  setVertexBuffer(slot: number, buffer: FakeGPUBuffer, offset?: number, size?: number): void;
  setIndexBuffer(buffer: FakeGPUBuffer, format: GPUIndexFormat, offset?: number, size?: number): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  drawIndexed(indexCount: number, instanceCount?: number, firstIndex?: number, baseVertex?: number, firstInstance?: number): void;
  drawIndirect(buffer: FakeGPUBuffer, offset?: number): void;
  drawIndexedIndirect(buffer: FakeGPUBuffer, offset?: number): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  dispatchWorkgroupsIndirect(buffer: FakeGPUBuffer, offset?: number): void;
  executeBundles(bundles: FakeGPURenderBundle | FakeGPURenderBundle[]): void;
  end(): void;
  finish?(desc?: GPURenderBundleDescriptor): FakeGPURenderBundle;
}
type FakeGPUComputePass = FakeGPUPass<FakeGPUComputePassDescriptor, FakeGPUComputePipeline>;
type FakeGPURenderBundleEncoder = FakeGPUPass<GPURenderBundleEncoderDescriptor>;
interface FakeGPURenderBundle {
  __kind: "renderBundle"; label: string; descriptor: GPURenderBundleEncoderDescriptor; recorded: FakeGPURenderBundleEncoder;
}

// The numbers of an upload, in a copy of the array that the renderer gave.
interface GPUUpload extends ArrayBufferView, ArrayLike<number> {
  readonly BYTES_PER_ELEMENT: number;
  every(test: (value: number, index: number) => unknown): boolean;
  slice(start?: number, end?: number): GPUUpload;
  subarray(start?: number, end?: number): GPUUpload;
}
// The instance cull path uploads a plain ArrayBuffer, which has none of a view's own members.
interface PlainUpload extends ArrayBuffer, Partial<Record<Exclude<keyof GPUUpload, keyof ArrayBuffer>, undefined>> {
  slice(start?: number, end?: number): PlainUpload;
}
type UploadedData = GPUUpload | PlainUpload;
interface RecordedBufferWrite { buffer: FakeGPUBuffer; offset: number; data: UploadedData }
interface RecordedTextureWrite { texture: FakeGPUTexture; data: GPUUpload; size: FakeGPUExtent }
interface RecordedImageCopy { source: object; texture: FakeGPUTexture; copySize: FakeGPUExtent }
interface FakeGPUImageDestination { texture: FakeGPUTexture; mipLevel?: number; origin?: number[] }
interface RecordedTextureCopy { source: { buffer: FakeGPUBuffer; offset?: number }; destination: FakeGPUImageDestination; size: FakeGPUExtent }

interface FakeGPUQueue {
  writeBuffer(buffer: FakeGPUBuffer, offset: number, data: UploadedData, dataOffset?: number, size?: number): void;
  writeTexture(destination: FakeGPUImageDestination, data: GPUUpload, layout: GPUTexelCopyBufferLayout, size: FakeGPUExtent): void;
  copyExternalImageToTexture(source: { source: object }, destination: FakeGPUImageDestination, copySize: FakeGPUExtent): void;
  submit(commands: FakeGPUCommandBuffer[]): void;
  onSubmittedWorkDone?(): Promise<void>;
}
// The fake's encoder and command buffer keep no record. A test wraps createCommandEncoder to add one.
interface FakeGPUCommandBuffer { __kind?: "commandBuffer"; encoder?: { label?: string } }
interface FakeGPUCommandEncoder {
  label?: string; passes?: FakeGPUComputePass[]; cPasses?: FakeGPUComputePass[];
  writeTimestamp?(querySet: object, index: number): void;
  resolveQuerySet?(querySet: object, first: number, count: number, destination: FakeGPUBuffer, offset: number): void;
  copyBufferToBuffer?(source: FakeGPUBuffer, sourceOffset: number, destination: FakeGPUBuffer, destinationOffset?: number, size?: number): void;
  copyBufferToTexture(source: RecordedTextureCopy["source"], destination: FakeGPUImageDestination, size: FakeGPUExtent): void;
  beginRenderPass(descriptor: FakeGPURenderPassDescriptor): FakeGPUPass;
  beginComputePass(descriptor: FakeGPUComputePassDescriptor): FakeGPUComputePass;
  finish(): FakeGPUCommandBuffer;
}
interface FakeGPUErrorScope {
  then(resolve: (error: object | null) => unknown): Promise<unknown>;
  catch(): Promise<unknown>;
}
type FakeGPULimits = Partial<Record<keyof GPUSupportedLimits | "timestampPeriod", number>>;

// The members are writable, because tests replace them. The async builders may
// answer with a stand-in pipeline that carries only what the test looks for.
interface FakeGPUDevice {
  lost: Promise<FakeGPUDeviceLoss>;
  features: Set<string>;
  limits: FakeGPULimits;
  queue: FakeGPUQueue;
  createBindGroupLayout(desc: FakeGPUBindGroupLayoutDescriptor): FakeGPUBindGroupLayout;
  createPipelineLayout(desc: FakeGPUPipelineLayoutDescriptor): FakeGPUPipelineLayout;
  createShaderModule(desc: GPUShaderModuleDescriptor): FakeGPUShaderModule;
  createComputePipeline(desc: FakeGPUComputePipelineDescriptor): FakeGPUComputePipeline;
  createComputePipelineAsync?(desc: FakeGPUComputePipelineDescriptor): Promise<object>;
  createRenderPipeline(desc: FakeGPURenderPipelineDescriptor): FakeGPURenderPipeline;
  createRenderPipelineAsync?(desc: FakeGPURenderPipelineDescriptor): Promise<object>;
  createBindGroup(desc: FakeGPUBindGroupDescriptor): FakeGPUBindGroup;
  createSampler(desc?: GPUSamplerDescriptor): FakeGPUSampler;
  createQuerySet(desc: GPUQuerySetDescriptor): object;
  createTexture(desc: FakeGPUTextureDescriptor): FakeGPUTexture;
  createBuffer(desc: GPUBufferDescriptor): FakeGPUBuffer;
  createCommandEncoder(desc?: GPUCommandEncoderDescriptor): FakeGPUCommandEncoder;
  createRenderBundleEncoder?(desc: GPURenderBundleEncoderDescriptor): FakeGPURenderBundleEncoder;
  pushErrorScope(filter?: GPUErrorFilter): void;
  popErrorScope(): FakeGPUErrorScope;
  addEventListener?(type: string, listener: (event: { error: { message: string } }) => void): void;
  removeEventListener?(type: string, listener: (event: { error: { message: string } }) => void): void;
  destroy?(): void;
}
interface FakeGPUState {
  writeBufferCalls: RecordedBufferWrite[];
  submitCount: number;
  renderPasses: FakeGPUPass[]; computePasses: FakeGPUComputePass[];
  renderPipelines: FakeGPURenderPipeline[]; computePipelines: FakeGPUComputePipeline[];
  shaderModules: FakeGPUShaderModule[];
  bindGroups: FakeGPUBindGroup[];
  buffers: FakeGPUBuffer[]; textures: FakeGPUTexture[];
  writeTextureCalls: RecordedTextureWrite[]; copyExternalCalls: RecordedImageCopy[]; copyBufferToTextureCalls: RecordedTextureCopy[];
  renderBundleEncoders: FakeGPURenderBundleEncoder[]; renderBundles: FakeGPURenderBundle[];
}
interface FakeGPU { device: FakeGPUDevice; state: FakeGPUState }

// makeFakeGPUDevice builds a recording GPUDevice double that satisfies every
// device call 16a's synchronous init + render() issue on the board path:
// buffers (incl. mappedAtCreation), textures/views, samplers, bind groups,
// pipelines, shader modules, command encoders with render/compute passes, the
// queue, and validation error scopes.
//
// Pass { validateBindings: true } to opt into a structural binding-mismatch
// gate (used by the pool-pass Selena routing test): createShaderModule
// already records the WGSL `code` on the returned module; when validation is
// enabled, createBindGroupLayout rejects malformed entries,
// createRenderPipeline cross-checks every bind group layout entry the
// pipeline references (group index + binding number + resource kind) against
// `@group(G) @binding(B)` declarations actually present in the pipeline's
// vertex/fragment WGSL, and createBindGroup cross-checks the bind group's
// actual entries against its OWN bind group layout's declared entries (catches
// a bind-group builder that drifts from the layout it was built against, the
// exact class of bug a copy-paste error between sceneSelenaBindGroupLayout and
// createSelenaBindGroup would produce). Every check throws loudly on mismatch.
// Defaulting to false/undefined keeps every existing makeFakeGPUDevice() call
// site (there are hundreds across this file) byte-for-byte unaffected.
function makeFakeGPUDevice(options?: FakeGPUDeviceOptions): FakeGPU {
  const validateBindings = Boolean(options && options.validateBindings);
  const timestampQuery = Boolean(options && options.timestampQuery);
  const timestampEncoder = !options || options.timestampEncoder !== false;
  // writeTimestamp is a finer switch than timestampEncoder. Chromium removed
  // encoder.writeTimestamp but kept resolveQuerySet and copyBufferToBuffer, so a
  // test can model that exact implementation.
  const encoderWriteTimestamp = !options || options.writeTimestamp !== false;
  const renderBundles = Boolean(options && options.renderBundles);
  // zeroFrameStamps models Metal: an empty compute pass writes 0 for its stamps.
  const zeroFrameStamps = Boolean(options && options.zeroFrameStamps);
  // passStampsMS replaces the per-pass ramp below: six stamps in ms (shadow
  // begin and end, main begin and end, frame-end marker begin and end).
  const passStampsMS = options && Array.isArray(options.passStampsMS) ? options.passStampsMS : null;
  function validateBindGroupLayoutDesc(desc: FakeGPUBindGroupLayoutDescriptor) {
    if (!validateBindings) return;
    const entries = (desc && desc.entries) || [];
    for (const entry of entries) {
      if (typeof entry.binding !== "number" || entry.binding < 0) {
        throw new Error("[gosx-test fake GPUDevice] createBindGroupLayout entry has an invalid binding: " + JSON.stringify(entry));
      }
      const kindCount = [entry.buffer, entry.texture, entry.sampler].filter(Boolean).length;
      if (kindCount !== 1) {
        throw new Error(
          "[gosx-test fake GPUDevice] createBindGroupLayout @binding(" + entry.binding + ") must declare exactly one of buffer/texture/sampler, got " + kindCount,
        );
      }
    }
  }
  function validateRenderPipelineDesc(desc: FakeGPURenderPipelineDescriptor) {
    if (!validateBindings) return;
    // Scope the strict "every layout entry must be declared in the WGSL"
    // check to the generic Selena material path ONLY (its pipelines are
    // always labeled "gosx-selena-..." by getSelenaPipeline, and its bind
    // group layout is built PER-MATERIAL from the same descriptor that also
    // drove the WGSL, so the two are always meant to match 1:1). Every other
    // pipeline in this renderer (PBR, shadow, points, the hand-written water
    // passes, ...) intentionally shares wide, reusable bind group layouts
    // (e.g. frameBindGroupLayout carries the shadow-map binding used by SOME
    // but not all consumers of group 0) -- checking those against one
    // specific shader's WGSL would be validating the wrong subset direction
    // and produces false positives unrelated to this task's pool-routing
    // change.
    if (typeof desc.label !== "string" || desc.label.indexOf("gosx-selena-") !== 0) return;
    const vertexCode = desc && desc.vertex && desc.vertex.module && desc.vertex.module.code;
    const fragmentCode = desc && desc.fragment && desc.fragment.module && desc.fragment.module.code;
    const combined = [vertexCode, fragmentCode].filter((s) => typeof s === "string" && s).join("\n");
    if (!combined) return; // no shader text recorded for this pipeline -- nothing to check.
    const declared = parseWGSLBindingKinds(combined);
    if (declared.size === 0) return; // shader carries no @group/@binding annotations -- skip.
    const pipelineLayoutDesc = desc && desc.layout && desc.layout.desc;
    const bindGroupLayouts = (pipelineLayoutDesc && pipelineLayoutDesc.bindGroupLayouts) || [];
    for (let g = 0; g < bindGroupLayouts.length; g += 1) {
      const bglEntries = (bindGroupLayouts[g] && bindGroupLayouts[g].desc && bindGroupLayouts[g].desc.entries) || [];
      for (const entry of bglEntries) {
        const key = g + ":" + entry.binding;
        const declaredKind = declared.get(key);
        if (!declaredKind) {
          throw new Error(
            "[gosx-test fake GPUDevice] createRenderPipeline '" + (desc.label || "") + "': bind group layout references @group(" + g + ") @binding(" + entry.binding +
            "), but no such binding is declared in the pipeline's WGSL",
          );
        }
        const entryKind = gpuBindGroupLayoutEntryKind(entry);
        if (entryKind && entryKind !== declaredKind) {
          throw new Error(
            "[gosx-test fake GPUDevice] createRenderPipeline '" + (desc.label || "") + "': @group(" + g + ") @binding(" + entry.binding + ") is declared as \"" +
            declaredKind + "\" in WGSL, but the bind group layout entry is \"" + entryKind + "\"",
          );
        }
      }
    }
  }
  // validateComputePipelineDesc mirrors validateRenderPipelineDesc for the
  // Selena feedback-compute path (getSelenaComputePipeline in
  // 16a-scene-webgpu.js): cross-checks every bind group layout entry the
  // compute pipeline references (group index + binding number + resource
  // kind) against `@group(G) @binding(B)` declarations actually present in
  // the pipeline's compute-stage WGSL. Scoped to "gosx-selena-" labeled
  // pipelines exactly like the render check (every OTHER compute pipeline in
  // this renderer -- elioSkin, computedMorph, the hardcoded water
  // seed/drop/displacement/step/normal kernels -- keeps its wide, reusable
  // bind group layout unchecked here).
  function validateComputePipelineDesc(desc: FakeGPUComputePipelineDescriptor) {
    if (!validateBindings) return;
    if (typeof desc.label !== "string" || desc.label.indexOf("gosx-selena-") !== 0) return;
    const code = desc && desc.compute && desc.compute.module && desc.compute.module.code;
    if (typeof code !== "string" || !code) return; // no shader text recorded -- nothing to check.
    const declared = parseWGSLBindingKinds(code);
    if (declared.size === 0) return; // shader carries no @group/@binding annotations -- skip.
    const pipelineLayoutDesc = desc && desc.layout && desc.layout.desc;
    const bindGroupLayouts = (pipelineLayoutDesc && pipelineLayoutDesc.bindGroupLayouts) || [];
    for (let g = 0; g < bindGroupLayouts.length; g += 1) {
      const bglEntries = (bindGroupLayouts[g] && bindGroupLayouts[g].desc && bindGroupLayouts[g].desc.entries) || [];
      for (const entry of bglEntries) {
        const key = g + ":" + entry.binding;
        const declaredKind = declared.get(key);
        if (!declaredKind) {
          throw new Error(
            "[gosx-test fake GPUDevice] createComputePipeline '" + (desc.label || "") + "': bind group layout references @group(" + g + ") @binding(" + entry.binding +
            "), but no such binding is declared in the pipeline's compute-stage WGSL",
          );
        }
        const entryKind = gpuBindGroupLayoutEntryKind(entry);
        if (entryKind && entryKind !== declaredKind) {
          throw new Error(
            "[gosx-test fake GPUDevice] createComputePipeline '" + (desc.label || "") + "': @group(" + g + ") @binding(" + entry.binding + ") is declared as \"" +
            declaredKind + "\" in WGSL, but the bind group layout entry is \"" + entryKind + "\"",
          );
        }
      }
    }
  }
  function validateBindGroupDesc(desc: FakeGPUBindGroupDescriptor) {
    if (!validateBindings) return;
    const layoutDesc = desc && desc.layout && desc.layout.desc;
    if (!layoutDesc || !Array.isArray(layoutDesc.entries)) return; // nothing to cross-check against.
    const entries = Array.isArray(desc.entries) ? desc.entries : [];
    const byBinding = new Map(entries.map((e) => [e.binding, e]));
    for (const layoutEntry of layoutDesc.entries) {
      const actual = byBinding.get(layoutEntry.binding);
      if (!actual) {
        throw new Error(
          "[gosx-test fake GPUDevice] createBindGroup is missing an entry for @binding(" + layoutEntry.binding + "), which its bind group layout declares",
        );
      }
      const hasBufferResource = !!(actual.resource && typeof actual.resource === "object" && actual.resource.buffer);
      if (layoutEntry.buffer && !hasBufferResource) {
        throw new Error(
          "[gosx-test fake GPUDevice] createBindGroup @binding(" + layoutEntry.binding + ") must supply a {buffer} resource per its layout, got " + JSON.stringify(actual.resource),
        );
      }
      if ((layoutEntry.texture || layoutEntry.sampler) && hasBufferResource) {
        throw new Error(
          "[gosx-test fake GPUDevice] createBindGroup @binding(" + layoutEntry.binding + ") must supply a texture/sampler resource per its layout, got a buffer",
        );
      }
    }
    if (entries.length !== layoutDesc.entries.length) {
      throw new Error(
        "[gosx-test fake GPUDevice] createBindGroup entry count " + entries.length + " does not match its bind group layout's entry count " + layoutDesc.entries.length,
      );
    }
  }
  const state: FakeGPUState = {
    writeBufferCalls: [],
    submitCount: 0,
    renderPasses: [],
    computePasses: [],
    renderPipelines: [],
    computePipelines: [],
    shaderModules: [],
    bindGroups: [],
    buffers: [],
    // Texture lifecycle recording for the sprite path: every createTexture
    // (placeholder + the post-load upload target), writeTexture (placeholder
    // pixel), and copyExternalImageToTexture (the resolved image upload).
    textures: [],
    writeTextureCalls: [],
    copyExternalCalls: [],
    copyBufferToTextureCalls: [],
    // Render-bundle recording. renderBundleEncoders holds every encoder the
    // renderer opened; renderBundles holds every finished bundle.
    renderBundleEncoders: [],
    renderBundles: [],
  };
  var textureSeq = 0;
  function makePass<Descriptor, Pipeline = FakeGPURenderPipeline>(descriptor: Descriptor, kind: FakeGPUPass["kind"]) {
    const pass: FakeGPUPass<Descriptor, Pipeline> = {
      kind,
      descriptor,
      draws: [],
      dispatches: [],
      drawIndirects: [],
      drawIndexedIndirects: [],
      drawIndexeds: [],
      indexBuffers: [],
      pipelines: [],
      bindGroups: [],
      vertexBuffers: [],
      ended: false,
      setPipeline(pipeline) {
        pass.pipelines.push(pipeline);
      },
      setBindGroup(slot, group, dynamicOffsets) {
        const record: RecordedBindGroup = { slot, group };
        if (dynamicOffsets && typeof dynamicOffsets.length === "number") {
          record.dynamicOffsets = Array.from(dynamicOffsets);
        }
        pass.bindGroups.push(record);
      },
      setVertexBuffer(slot, buffer, offset, size) {
        pass.vertexBuffers.push({ slot, buffer, offset, size });
      },
      setIndexBuffer(buffer, format, offset, size) {
        pass.indexBuffers.push({ buffer, format, offset, size });
      },
      drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
        pass.drawIndexeds.push({
          indexCount,
          instanceCount: instanceCount == null ? 1 : instanceCount,
          firstIndex: firstIndex == null ? 0 : firstIndex,
          baseVertex: baseVertex == null ? 0 : baseVertex,
          firstInstance: firstInstance == null ? 0 : firstInstance,
          pipeline: pass.pipelines.length ? pass.pipelines[pass.pipelines.length - 1] : null,
        });
      },
      draw(vertexCount, instanceCount, firstVertex, firstInstance) {
        const values: [name: string, value: number][] = [
          ["vertexCount", vertexCount],
          ["instanceCount", instanceCount == null ? 1 : instanceCount],
          ["firstVertex", firstVertex == null ? 0 : firstVertex],
          ["firstInstance", firstInstance == null ? 0 : firstInstance],
        ];
        for (const [name, value] of values) {
          if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
            throw new TypeError("[gosx-test fake GPURenderPassEncoder] draw " + name + " must be an unsigned long, got " + String(value));
          }
        }
        pass.draws.push({
          vertexCount,
          instanceCount: instanceCount == null ? 1 : instanceCount,
          // The pipeline bound when the draw was issued — lets tests assert
          // WHICH path drew without coupling to setPipeline call ordering.
          pipeline: pass.pipelines.length ? pass.pipelines[pass.pipelines.length - 1] : null,
        });
      },
      // drawIndirect: mirrors draw() recording for the indirect path. Records
      // the buffer + offset + the currently-bound pipeline so tests can assert
      // WHICH path was taken (indirect vs direct) without GPU execution.
      drawIndirect(buffer, offset) {
        pass.drawIndirects.push({
          buffer,
          offset: offset == null ? 0 : offset,
          pipeline: pass.pipelines.length ? pass.pipelines[pass.pipelines.length - 1] : null,
          materialBinding: pass.bindGroups.findLast(binding => binding.slot === 1),
        });
      },
      drawIndexedIndirect(buffer, offset) {
        pass.drawIndexedIndirects.push({
          buffer,
          offset: offset == null ? 0 : offset,
          pipeline: pass.pipelines.length ? pass.pipelines[pass.pipelines.length - 1] : null,
          indexBuffer: pass.indexBuffers.length ? pass.indexBuffers[pass.indexBuffers.length - 1] : null,
          materialBinding: pass.bindGroups.findLast((binding) => binding.slot === 1),
        });
      },
      // dispatchWorkgroups: mirrors draw() recording for the compute path.
      // Records the workgroup counts + the currently-bound pipeline so tests
      // can assert WHICH compute path ran without GPU execution.
      dispatchWorkgroups(workgroupCountX, workgroupCountY, workgroupCountZ) {
        pass.dispatches.push({
          workgroupCountX,
          workgroupCountY: workgroupCountY == null ? 1 : workgroupCountY,
          workgroupCountZ: workgroupCountZ == null ? 1 : workgroupCountZ,
          // The pipeline bound when the dispatch was issued — lets tests
          // assert WHICH path dispatched without coupling to setPipeline
          // call ordering.
          pipeline: pass.pipelines.length ? pass.pipelines[pass.pipelines.length - 1] : null,
        });
      },
      dispatchWorkgroupsIndirect(buffer, offset) {
        pass.dispatches.push({ indirect: buffer, offset: offset || 0, pipeline: pass.pipelines.at(-1) ?? null });
      },
      // executeBundles records a render-bundle replay. Tests assert on
      // executedBundles to prove the renderer replayed rather than re-encoded.
      executeBundles(bundles) {
        const list = Array.isArray(bundles) ? bundles : [bundles];
        for (const item of list) pass.executedBundles!.push(item);
      },
      end() {
        pass.ended = true;
      },
    };
    pass.executedBundles = [];
    return pass;
  }
  const device: FakeGPUDevice = checkGPUBindings({
    lost: options && options.lost ? options.lost : new Promise(() => {}),
    features: new Set(timestampQuery ? ["timestamp-query"] : []),
    limits: timestampQuery ? { timestampPeriod: 1 } : {},
    queue: {
      writeBuffer(buffer, offset, data) {
        state.writeBufferCalls.push({
          buffer,
          offset,
          data: data && typeof data.slice === "function" ? data.slice(0) : data,
        });
      },
      writeTexture(destination, data, layout, size) {
        state.writeTextureCalls.push({
          texture: destination && destination.texture,
          data: data && typeof data.slice === "function" ? data.slice(0) : data,
          size,
        });
      },
      copyExternalImageToTexture(source, destination, copySize) {
        state.copyExternalCalls.push({
          source: source && source.source,
          texture: destination && destination.texture,
          copySize,
        });
      },
      submit() {
        state.submitCount += 1;
      },
    },
    createBindGroupLayout(desc) {
      validateBindGroupLayoutDesc(desc);
      return { __kind: "bindGroupLayout", desc };
    },
    createPipelineLayout(desc) {
      return { __kind: "pipelineLayout", desc };
    },
    createShaderModule(desc) {
      const module: FakeGPUShaderModule = { __kind: "shaderModule", label: desc && desc.label, code: desc && desc.code };
      state.shaderModules.push(module);
      return module;
    },
    createComputePipeline(desc) {
      validateComputePipelineDesc(desc);
      const pipeline: FakeGPUComputePipeline = { __kind: "computePipeline", label: desc && desc.label, desc };
      state.computePipelines.push(pipeline);
      return pipeline;
    },
    createComputePipelineAsync(desc) {
      return Promise.resolve().then(() => device.createComputePipeline(desc));
    },
    createRenderPipeline(desc) {
      validateRenderPipelineDesc(desc);
      const pipeline: FakeGPURenderPipeline = { __kind: "renderPipeline", desc, getBindGroupLayout(index) {
        if (desc.layout !== "auto") return desc.layout.desc.bindGroupLayouts[index];
        const declarations = parseWGSLBindingKinds([desc.vertex?.module?.code, desc.fragment?.module?.code].join("\n"));
        const entries: GPUBindGroupLayoutEntry[] = [];
        for (const [key, kind] of declarations) {
          const [group, binding] = key.split(":").map(Number);
          if (group !== index) continue;
          const entry: GPUBindGroupLayoutEntry = { binding, visibility: 3 };
          if (kind === "texture") entry.texture = {};
          else if (kind === "sampler") entry.sampler = {};
          else entry.buffer = { type: kind === "uniform" ? "uniform" : kind === "storage-read" ? "read-only-storage" : "storage" };
          entries.push(entry);
        }
        return device.createBindGroupLayout({ entries });
      } };
      state.renderPipelines.push(pipeline);
      return pipeline;
    },
    createBindGroup(desc) {
      validateBindGroupDesc(desc);
      const bindGroup: FakeGPUBindGroup = { __kind: "bindGroup", desc };
      state.bindGroups.push(bindGroup);
      return bindGroup;
    },
    createSampler(desc) {
      return { __kind: "sampler", desc };
    },
    createQuerySet(desc) {
      if (!timestampQuery) throw new Error("timestamp-query unsupported");
      return { __kind: "querySet", desc, destroy() {} };
    },
    createTexture(desc) {
      textureSeq += 1;
      const texture: FakeGPUTexture = {
        __kind: "texture",
        id: textureSeq,
        desc,
        createView() {
          return { __kind: "textureView", textureId: texture.id };
        },
        destroy() { texture.destroyed = true; },
      };
      state.textures.push(texture);
      return texture;
    },
    createBuffer(desc) {
      const buffer: FakeGPUBuffer = {
        __kind: "buffer",
        label: desc && desc.label,
        size: desc && desc.size || 0,
        usage: desc && desc.usage,
        destroy() { buffer.destroyed = true; },
      };
      if (timestampQuery) {
        buffer._backing = new ArrayBuffer(buffer.size);
        buffer.mapAsync = () => Promise.resolve();
        buffer.getMappedRange = () => buffer._backing;
        buffer.unmap = () => {};
      }
      if (desc && desc.mappedAtCreation) {
        const backing = new ArrayBuffer(buffer.size);
        buffer.getMappedRange = () => backing;
        buffer.unmap = () => {};
      }
      state.buffers.push(buffer);
      return buffer;
    },
    createCommandEncoder() {
      const encoder: FakeGPUCommandEncoder = {
        writeTimestamp() {},
        resolveQuerySet() {},
        copyBufferToBuffer(_source, _sourceOffset, destination) {
          if (timestampQuery && destination && destination._backing) {
            const values = new BigUint64Array(destination._backing);
            if (values.length >= 4) {
              // The per-pass ring resolves four stamps: shadow begin/end then
              // main begin/end. Give them a coherent ramp so the renderer's
              // millisecond arithmetic can be asserted: shadow 1 ms, main
              // 2.5 ms, whole scene 4 ms.
              values[0] = 0n;
              values[1] = 1_000_000n;
              values[2] = 1_500_000n;
              values[3] = 4_000_000n;
              // The frame-end marker after post: begins 0.5 ms and ends 1 ms after main; frame 5 ms.
              if (values.length >= 6) { values[4] = 4_500_000n; values[5] = 5_000_000n; }
              // Skinning, before the shadow pass: 0.4 ms.
              if (values.length >= 8) { values[6] = 0n; values[7] = 400_000n; }
              if (passStampsMS) for (let k = 0; k < Math.min(values.length, passStampsMS.length); k++) values[k] = BigInt(Math.round(passStampsMS[k] * 1e6));
            } else {
              values[0] = 0n;
              values[1] = zeroFrameStamps ? 0n : 4_000_000n;
            }
          }
        },
        copyBufferToTexture(source, destination, size) {
          state.copyBufferToTextureCalls.push({ source, destination, size });
        },
        beginRenderPass(descriptor) {
          const pass = makePass(descriptor, "render");
          state.renderPasses.push(pass);
          return pass;
        },
        beginComputePass(descriptor) {
          const pass = makePass<FakeGPUComputePassDescriptor, FakeGPUComputePipeline>(descriptor, "compute");
          state.computePasses.push(pass);
          return pass;
        },
        finish() {
          return { __kind: "commandBuffer" };
        },
      };
      if (!timestampEncoder) {
        delete encoder.writeTimestamp;
        delete encoder.resolveQuerySet;
        delete encoder.copyBufferToBuffer;
      } else if (!encoderWriteTimestamp) {
        delete encoder.writeTimestamp;
      }
      return encoder;
    },
    pushErrorScope() {},
    popErrorScope() {
      return { then(resolve) { return Promise.resolve(resolve(null)); }, catch() { return Promise.resolve(null); } };
    },
  });
  // Render bundles are opt-in. Without createRenderBundleEncoder the renderer
  // takes the direct path, which is what every pre-existing harness test
  // asserts on. options.renderBundles: true turns the bundled path on so a test
  // can prove the encode, the replay and the invalidation.
  if (renderBundles) {
    device.createRenderBundleEncoder = function(descriptor) {
      const bundleEncoder = makePass(descriptor, "bundle");
      state.renderBundleEncoders.push(bundleEncoder);
      bundleEncoder.finish = function(finishDescriptor) {
        const bundle: FakeGPURenderBundle = {
          __kind: "renderBundle",
          label: (finishDescriptor && finishDescriptor.label) || (descriptor && descriptor.label) || "",
          descriptor,
          recorded: bundleEncoder,
        };
        state.renderBundles.push(bundle);
        return bundle;
      };
      return bundleEncoder;
    };
  }
  return { device, state };
}

// bootstrapChunkManifest is the generated chunk manifest that
// cmd/buildbootstrap writes on every build. It is the single source of truth
// for which bootstrap-src files each bundle carries, and in what order. This
// file used to repeat those lists by hand, so a manifest edit silently made
// the fresh-bundle helper below build a different bundle from the one that
// ships. `go run ./cmd/buildbootstrap --check` fails when chunks.json is stale.
const bootstrapChunkManifest: { chunks: { name: string; sources: string[] }[] } = JSON.parse(
  fs.readFileSync(path.join(__dirname, "bootstrap-src", "chunks.json"), "utf8"),
);

// bootstrapChunkSources returns the bootstrap-src paths for one bundle, in
// build order. The paths in chunks.json are relative to client/js.
function bootstrapChunkSources(bundleName: string) {
  const chunk = bootstrapChunkManifest.chunks.find((c) => c.name === bundleName);
  if (!chunk) {
    throw new Error("bootstrapChunkSources: unknown bundle " + bundleName);
  }
  return chunk.sources;
}

// readBootstrapSrc joins the named bootstrap-src files in the given order. Use
// it when a test inspects source text that one file no longer holds alone.
function readBootstrapSrc(...names: string[]) {
  return names
    .map((name) => fs.readFileSync(
      name.startsWith("../") ? path.join(__dirname, name) : path.join(__dirname, "bootstrap-src", name.replace(/^bootstrap-src\//, "")),
      "utf8",
    ))
    .join("\n");
}

// readSceneMountSrc joins the Scene3D mount authorities in build order. The
// old single 20-scene-mount.js was 10_127 lines and 43 percent of the base
// Scene3D chunk; its mount path plus lazy initial-hydrate boundary is split into
// governed sources. A source assertion about that path must read them all.
function readSceneMountSrc(options: { leaves?: string[] } = {}): string {
  const { sceneMountWebGLFiles, sceneMountFiles } = require("./scene3d-test-source.ts");
  const core = [
    "../runtime/scene3d/mount-backend.ts",
    "../runtime/scene3d/mount-model-live.ts",
    ...sceneMountWebGLFiles.map((name) => "../runtime/scene3d/" + name),
    "../runtime/scene3d/mount-quality.ts",
    "../runtime/scene3d/overlays.ts",
    "../runtime/scene3d/mount-viewport.ts",
    "../runtime/scene3d/overlay-dom.ts",
    "../runtime/scene3d/mount-controls.ts",
    "../runtime/scene3d/controls-runtime.ts",
    "../runtime/scene3d/mount-telemetry.ts",
    "../runtime/scene3d/hydrate-input.ts",
    "../runtime/scene3d/mount-lifecycle.ts",
    ...sceneMountFiles.map((name) => "../runtime/scene3d/" + name),
  ];
  const sources: string[] = options.leaves ? require("./scene3d-renderer-source-set.ts").orderedSceneSources(core, options.leaves) : core;
  const source = readBootstrapSrc(...sources);
  if (!erasedMountSources.has(source)) {
    erasedMountSources.set(source, require("./scene3d-renderer-source-set.ts").eraseTypeScriptAnnotations(source));
  }
  return erasedMountSources.get(source)!;
}

// readBootstrapTailSrc joins every 30x-tail-*.js file in build order. The old
// single 30-tail.js is now that file set.
function readBootstrapTailSrc() {
  const srcDir = path.join(__dirname, "bootstrap-src");
  return readBootstrapSrc(
    // bootstrap-src is mixed: standalone-parseable sources are TypeScript,
    // concatenation fragments stay JavaScript. Match both extensions.
    ...fs.readdirSync(srcDir).filter((n) => /^30[a-z]-tail-.*\.(js|ts)$/.test(n)).sort(),
  );
}

// freshFeatureBundleSource concatenates the CURRENT bootstrap-src/*.js files
// for a given feature bundle, using the generated chunk manifest, but WITHOUT
// invoking esbuild/minification or writing anything to disk. The committed
// bootstrap-feature-*.js bundle artifacts (bootstrapFeatureScene3DSource /
// bootstrapFeatureScene3DWebGPUSource above) are prebuilt snapshots that go
// stale the moment a bootstrap-src file changes; most tests intentionally
// exercise that committed snapshot (it's what ships), but a test that needs to
// exercise a bootstrap-src edit BEFORE the bundles are regenerated (for
// example this file's pool-pass Selena-routing test) can opt into a bundle
// built fresh from bootstrap-src via this helper.
const freshFeatureTranspilationCache = new Map<string, { source: string; output: string }>();
function freshFeatureBundleSource(name: string, options?: { exportWaterRendererForTest?: boolean }): string {
  const clientJS = __dirname;
  const opts = options || {};
  function read(rel: string): string {
    const source = fs.readFileSync(path.join(clientJS, rel), "utf8");
    if (!rel.startsWith("../runtime/") || !rel.endsWith(".ts")) return source;
    // The live source path now includes typed post-effect modules. Use the
    // same TypeScript syntax contract as the bundle builder before VM execution.
    return transpileRuntimeSource(rel, source);
  }
  const sourceParts = bootstrapChunkSources("bootstrap-feature-" + name + ".js").map(read);
  let source = sourceParts.join("\n");
  if (name === "scene3d-webgl" && opts.exportWaterRendererForTest) {
    // Inject at the joined chunk's final-source boundary. The final source is
    // the feature suffix that closes the registry factory, so the export stays
    // in lexical scope without depending on which renderer file owns it.
    const finalSourceStart = source.length - sourceParts[sourceParts.length - 1].length;
    source = source.slice(0, finalSourceStart)
      + "window.__gosx_test_create_water_webgl = createSceneWaterRendererWebGL;\n"
      + source.slice(finalSourceStart);
  }
  const cacheKey = name + ":" + Boolean(opts.exportWaterRendererForTest);
  const cached = freshFeatureTranspilationCache.get(cacheKey);
  if (cached && cached.source === source) return cached.output;
  const output: string = transpileRuntimeSource("bootstrap-feature-" + name + ".ts", source);
  freshFeatureTranspilationCache.set(cacheKey, { source, output });
  return output;
}

interface FakeGPUCanvasContext { configure(config: object): void; getCurrentTexture(): { createView(): FakeGPUTextureView } }
// The canvas that the WebGPU renderer draws on. A test may add the optional parts.
interface FakeGPUCanvas {
  width: number; height: number; isConnected: boolean; childNodes: readonly []; parentNode: FakeElement;
  getBoundingClientRect(): { width: number; height: number };
  getContext(kind: string): FakeGPUCanvasContext | null;
  clientWidth?: number; clientHeight?: number;
  dispatchEvent?(event: FakeEvent): unknown;
}
interface BoardHarnessOptions extends Pick<RuntimeTestOptions, "performanceNow" | "fetchRoutes"> {
  fresh?: boolean; fullBootstrap?: boolean; modelChunk?: boolean; rendererLeaves?: string[]; verboseTelemetry?: boolean;
  fakeDeviceOptions?: FakeGPUDeviceOptions;
  configureDevice?(device: FakeGPUDevice, state: FakeGPUState, env: RuntimeTestEnv): void;
}

interface SceneViewportSize {
  width?: number; height?: number; cssWidth?: number; cssHeight?: number;
  pixelWidth?: number; pixelHeight?: number; pixelRatio?: number;
}
interface SceneFrameMeta {
  nowMS?: number; displayDeltaMS?: number; sceneTime?: number;
  active?: boolean; paused?: boolean;
  qualityEnabled?: boolean; qualityTier?: string; qualityRevision?: number; qualityProfile?: Partial<SceneQualityProfile> | null;
  [setting: string]: unknown;
}
interface SceneFrameTiming { status: string; gpuMS: number | null; frameSeq: number | null; [reading: string]: unknown }
interface SceneGeometryUse {
  hits: number; misses: number; retirements: number; uploadCalls: number; liveBytes: number; allocations: number;
  cacheEntries: number; revisionInvalidations: number;
  // WebGL only.
  idleBytes?: number;
  [reading: string]: unknown;
}
interface SceneRendererDiagnostics { retainedGeometry: SceneGeometryUse; [reading: string]: unknown }
interface SceneTextureRecord { loaded: boolean; failed: boolean; promise?: Promise<unknown>; [field: string]: unknown }

// What both renderers give to the mount. A frame may be any part of a bundle,
// because the renderer skips the lists that it lacks.
interface SceneRenderer extends Required<Omit<SceneMeasuredRenderer, "suppressedPostFXAddsFXAA" | "drawnPostEffects" | "iblStatus">> {
  kind: string; type: string;
  supportsRetainedGeometry: boolean; supportsRigidImportedBatches?: boolean;
  render(bundle: object, viewport?: SceneViewportSize, frame?: SceneFrameMeta): string | undefined;
  dispose(): void;
  getFailureReason(): string;
  getFrameTiming(): SceneFrameTiming;
  diagnostics(): SceneRendererDiagnostics;
  iblStatus(): { state: string; reason: string; active: boolean; requested: boolean; radianceMipLevels: number } | null;
  textureReadiness(): { pending: number; failed: number };
  shaderPrograms(): { total: number; pending: number; failed: number; shaders?: number; pipelines?: number };
  prepareCrowdAtlas(atlas: object, ownsRenderer?: () => boolean): unknown;
  prepareCrowdMotionShaders(): unknown;
  texturePreparation: {
    generation: object;
    load(url: string, descriptor: object | null, role: string, colorSpace: string, retryFailed?: boolean): SceneTextureRecord;
  };
}
interface WebGPUSceneRenderer extends SceneRenderer {
  diagnostics(): WebGPURendererDiagnostics;
  supportsBundle(bundle: object): boolean;
  setLifecycle(state: { nowMS: number; active: boolean; paused: boolean }): void;
  getFrameProgress(): { frameSeq: number; frameAt: number; inFlight: number; inFlightAt: number; waterDPRCap: number };
  queuePick(x: number, y: number, width: number, height: number, callback: (pick: object | null) => void): boolean;
  prepareFirstFrame(bundle: object, viewport?: SceneViewportSize, frame?: SceneFrameMeta): string | undefined;
  enablePostProcessing(): void; disablePostProcessing(): void;
}
interface WebGPURendererDiagnostics extends SceneRendererDiagnostics {
  frameSeq: number; lastError: string; pipelineCoreError: string; initialPipelinesReady: boolean;
  pipelineFailures: { label: string; message?: string; [field: string]: unknown }[]; disabledPipelinePasses: string[]; pipelinePending: number;
  requestedFeatures: string[]; deviceLimits: Record<string, number>; deviceLostInfo: FakeGPUDeviceLoss | null;
}
interface WebGLSceneRenderer extends SceneRenderer, Required<Pick<SceneMeasuredRenderer, "suppressedPostFXAddsFXAA" | "drawnPostEffects">> {}

type BoardWebGPUHarness = Awaited<ReturnType<typeof createBoardWebGPUHarness>>;

// createBoardWebGPUHarness boots the runtime + scene3d + scene3d-webgpu chunks
// (the production load order for 16a), points the 16z probe bridge at a ready
// fake device, and constructs the REAL createSceneWebGPURenderer over a fake
// canvas. Returns the renderer plus the recording device state and mount.
//
// options.fresh: when true, the scene3d + scene3d-webgpu chunks are built
// fresh from bootstrap-src/*.js (see freshFeatureBundleSource) instead of
// reading the committed bootstrap-feature-*.js bundle snapshots, so the
// harness exercises the CURRENT bootstrap-src source. Defaults to false
// (every existing call site keeps reading the committed bundles unchanged).
// options.fullBootstrap: when true, bootstrap.js takes the place of the runtime
// and scene3d chunks. A page that uses it skips each chunk whose API it holds.
// options.fakeDeviceOptions is forwarded to makeFakeGPUDevice().
async function createBoardWebGPUHarness(options?: BoardHarnessOptions) {
  const opts = options || {};
  const env = createContext({ enableWebGPU: true, performanceNow: opts.performanceNow, fetchRoutes: opts.fetchRoutes });
  // Most renderer harnesses assert the complete diagnostic attribute surface.
  // Production defaults to throttled telemetry; tests opt out only when they
  // are specifically verifying that production behavior.
  env.context.__gosx_scene3d_webgpu_telemetry = opts.verboseTelemetry !== false;
  // WebGPU usage-flag globals the renderer reads when creating resources.
  env.context.GPUBufferUsage = {
    MAP_READ: 0x1, MAP_WRITE: 0x2, COPY_SRC: 0x4, COPY_DST: 0x8,
    INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80,
    INDIRECT: 0x100, QUERY_RESOLVE: 0x200,
  };
  env.context.GPUTextureUsage = {
    COPY_SRC: 0x1, COPY_DST: 0x2, TEXTURE_BINDING: 0x4,
    STORAGE_BINDING: 0x8, RENDER_ATTACHMENT: 0x10,
  };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  // The sprite texture path resolves images via Image.onload (createContext's
  // FakeImage fires it async) then createImageBitmap →
  // copyExternalImageToTexture. createContext has no createImageBitmap, so add
  // a minimal resolver that hands back a bitmap double carrying the source size
  // (1×1 per FakeImage) — without it wgpuLoadTexture marks the record failed
  // and never uploads.
  env.context.createImageBitmap = function(image: { width?: number; height?: number } | null) {
    return Promise.resolve({ __kind: "imageBitmap", width: image && image.width || 1, height: image && image.height || 1, close() {} });
  };

  const scene3DSource = opts.fresh ? freshFeatureBundleSource("scene3d") : bootstrapFeatureScene3DSource;
  const scene3DWebGPUSource = opts.fresh ? freshFeatureBundleSource("scene3d-webgpu") : bootstrapFeatureScene3DWebGPUSource;

  const missing = (api: string) => !opts.fullBootstrap || !(api in env.context);
  if (opts.fullBootstrap) runScript(bootstrapSource, env.context, "bootstrap.js");
  else {
    runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
    runScript(scene3DSource, env.context, "bootstrap-feature-scene3d.js");
  }
  if (missing("__gosx_scene3d_shadows_api")) runScript(opts.fresh ? freshFeatureBundleSource("scene3d-shadows", undefined) : readBuilt("bootstrap-feature-scene3d-shadows.js"), env.context, "bootstrap-feature-scene3d-shadows.js", undefined);
  if (opts.modelChunk) runScript(opts.fresh ? freshFeatureBundleSource("scene3d-model-hydration", undefined) : readBuilt("bootstrap-feature-scene3d-model-hydration.js"), env.context, "bootstrap-feature-scene3d-model-hydration.js", undefined);
  // The GPU instanced cull moved to bootstrap-feature-scene3d-compute.js. Any
  // board scene here carries instanced meshes, so the mount would fetch the
  // chunk in a browser. Load it the same way.
  if (missing("__gosx_scene3d_compute_api")) runScript(
    opts.fresh ? freshFeatureBundleSource("scene3d-compute") : bootstrapFeatureScene3DComputeSource,
    env.context,
    "bootstrap-feature-scene3d-compute.js",
  );
  // The GPU-driven host is its own chunk; the mount fetches it for a scene that
  // turns GPU-driven drawing on.
  if (missing("__gosx_scene3d_gpu_driven_host_api")) runScript(
    opts.fresh ? freshFeatureBundleSource("scene3d-gpu-driven-host", {}) : readBuilt("bootstrap-feature-scene3d-gpu-driven-host.js"),
    env.context,
    "bootstrap-feature-scene3d-gpu-driven-host.js",
    undefined,
  );
  // The mount fetches this chunk for an authored shader on an instanced mesh.
  if (missing("__gosx_scene3d_instanced_shaders_api")) runScript(
    opts.fresh ? freshFeatureBundleSource("scene3d-instanced-shaders", {}) : readBuilt("bootstrap-feature-scene3d-instanced-shaders.js"),
    env.context,
    "bootstrap-feature-scene3d-instanced-shaders.js",
    undefined,
  );
  await flushAsyncWork();
  assert.ok(env.context.__gosx_scene3d_api, "scene3d chunk must publish __gosx_scene3d_api");

  const fake = makeFakeGPUDevice(opts.fakeDeviceOptions);
  if (opts.configureDevice) opts.configureDevice(fake.device, fake.state, env);
  // The 16a factory consumes the probed adapter+device through the 16z
  // bridge global — point it at the fake before loading the webgpu chunk.
  env.context.__gosx_scene3d_webgpu_probe = function() {
    return { adapter: { __kind: "adapter" }, device: fake.device, ready: true };
  };

  runScript(scene3DWebGPUSource, env.context, "bootstrap-feature-scene3d-webgpu.js");
  if (missing("__gosx_scene3d_postfx_webgpu_api")) runScript(opts.fresh ? freshFeatureBundleSource("scene3d-postfx-webgpu") : bootstrapFeatureScene3DPostFXWebGPUSource, env.context, "bootstrap-feature-scene3d-postfx-webgpu.js");
  // Renderer unit tests supply their leaves up front. Loader tests opt into an empty set.
  for (const leaf of opts.rendererLeaves ?? ["webgpu-water", "webgpu-crowd", "webgpu-post", "webgpu-ocean"]) {
    const name = "scene3d-" + leaf;
    const file = "bootstrap-feature-" + name + ".js";
    if (missing("__gosx_" + name.replaceAll("-", "_") + "_api")) runScript(opts.fresh ? freshFeatureBundleSource(name) : readBuilt(file), env.context, file);
  }
  const api = env.context.__gosx_scene3d_webgpu_api;
  assert.ok(api && typeof api.createRenderer === "function", "webgpu chunk must publish createRenderer");

  const mount = new FakeElement("div", null);
  const configureCalls: GPUCanvasConfiguration[] = [];
  const gpuCtx: FakeGPUCanvasContext = {
    configure(config: GPUCanvasConfiguration) {
      configureCalls.push(config);
    },
    getCurrentTexture() {
      return {
        createView() {
          return { __kind: "canvasTextureView" };
        },
      };
    },
  };
  const canvas: FakeGPUCanvas = {
    width: 640,
    height: 480,
    isConnected: true,
    childNodes: [],
    parentNode: mount,
    getBoundingClientRect() {
      return { width: 640, height: 480 };
    },
    getContext(kind: string) {
      return kind === "webgpu" ? gpuCtx : null;
    },
  };

  const renderer: WebGPUSceneRenderer = api.createRenderer(canvas, {});
  assert.ok(renderer, "createRenderer must succeed against the fake device (got factory failure: " + String(env.context.__gosx_scene3d_webgpu_factory_error || "") + ")");
  return { env, renderer, fake, mount, canvas, configureCalls };
}

// mainRenderPasses filters out the init-time dummy-shadow clear pass (which
// has no color attachments) leaving the frame's main passes.
function mainRenderPasses(fake: { state: Pick<FakeGPUState, "renderPasses"> }) {
  return fake.state.renderPasses.filter(
    (pass) => pass.descriptor && Array.isArray(pass.descriptor.colorAttachments) && pass.descriptor.colorAttachments.length > 0,
  );
}

interface SelenaTextureSlot { name: string; dimension: string; wgsl: { group: number; textureBinding: number; samplerBinding: number } }
interface SelenaStateSlot { name: string; wgsl: { group: number; inBinding: number; outBinding: number; inKind: string } }
interface SelenaLayout {
  schemaVersion: string; languageVersion: string; material: string; kind: string;
  entryPoints: { vertex: string; fragment: string; compute?: string };
  uniformBlock: {
    size: number;
    fields: { name: string; type: string; offset: number; size: number }[];
    defaults?: { name: string; type: string; values: number[] }[];
  };
  attributes: { location: number; name: string; type: string }[];
  textures: SelenaTextureSlot[]; states?: SelenaStateSlot[];
  wgsl: { group: number; binding: number }; grid?: { wgsl: { group: number; binding: number } };
  context?: string[];
}
interface SelenaFixture { wgsl: string; layout: SelenaLayout }

// waterPoolSelenaFixture is the REAL Selena-compiled pool.sel WGSL + host
// binding descriptor (bindings.Layout), generated once via
// `selena.Compile(pool.sel, {Targets:[selena.TargetWGSL]})` -- the exact call
// examples/gosx-docs/.../water/selena_glsl.go's waterPoolSelenaWGSLData makes.
// See client/js/testdata/water-pool-selena.json for regeneration instructions.
const waterPoolSelenaFixture: SelenaFixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, "testdata", "water-pool-selena.json"), "utf8"),
);

// waterSelenaFixture loads the REAL Selena-compiled WGSL + host binding
// descriptor for one of the remaining migrated water render passes
// (surface/surface-below/caustics/object-material/duck-material/object-shadow/
// compound-shadow/object-mesh-shadow), mirroring waterPoolSelenaFixture above.
// Each fixture is generated the same way: `selena.Compile(<file>, {Targets:
// [selena.TargetWGSL]})`, the exact call waterSelenaRenderWGSLData
// (selena_glsl.go) makes for every non-compute entry in waterSelenaShaders.
function waterSelenaFixture(slug: string): SelenaFixture {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "testdata", "water-" + slug + "-selena.json"), "utf8"));
}
const waterSurfaceSelenaFixture = waterSelenaFixture("surface");
const waterSurfaceBelowSelenaFixture = waterSelenaFixture("surface-below");
const waterCausticsSelenaFixture = waterSelenaFixture("caustics");
const waterObjectMaterialSelenaFixture = waterSelenaFixture("object-material");
const waterDuckMaterialSelenaFixture = waterSelenaFixture("duck-material");
const waterObjectShadowSelenaFixture = waterSelenaFixture("object-shadow");
const waterCompoundShadowSelenaFixture = waterSelenaFixture("compound-shadow");
const waterObjectMeshShadowSelenaFixture = waterSelenaFixture("object-mesh-shadow");

// waterSelenaFixture also loads the five feedback-COMPUTE kernel fixtures
// (seed/drop/displacement/simulation/normal), generated the same way via
// `selena.Compile(<file>, {Targets:[selena.TargetWGSL]})` -- the exact call
// waterSelenaComputeWGSLData (selena_glsl.go) makes for each compute entry in
// waterSelenaShaders. Used by the Selena feedback-compute path test below.
const waterSeedSelenaFixture = waterSelenaFixture("seed");
const waterDropSelenaFixture = waterSelenaFixture("drop");
const waterDisplacementSelenaFixture = waterSelenaFixture("displacement");
const waterSimulationSelenaFixture = waterSelenaFixture("simulation");
const waterNormalSelenaFixture = waterSelenaFixture("normal");

interface WaterSystemEntry {
  id: string; resolution: number;
  lightDirectionX: number; lightDirectionY: number; lightDirectionZ: number;
  shaderDescriptors: Record<string, SelenaLayout>;
  seedSelenaWGSL?: string; dropSelenaWGSL?: string; displacementSelenaWGSL?: string;
  simulationSelenaWGSL?: string; normalSelenaWGSL?: string;
  [setting: string]: unknown;
}

// waterSelenaFrameEntry builds a minimal <WaterSystem>-entry-shaped object
// (mirroring the pool test's waterEntry) carrying every additive
// "<pass>SelenaWGSL" slot + shaderDescriptors key this task wires, so any
// combination of the newly-migrated passes can be exercised without repeating
// the whole field list per test.
function waterSelenaFrameEntry(overrides?: Record<string, unknown>): WaterSystemEntry {
  return Object.assign({
    id: "water-main",
    resolution: 4,
    poolShape: "Box",
    poolWidth: 1,
    poolLength: 1,
    poolHeight: 1,
    cornerRadius: 0,
    tileTexture: "",
    cubeMap: "",
    causticsResolution: 4,
    objectShadowResolution: 4,
    lightDirectionX: 2,
    lightDirectionY: 2,
    lightDirectionZ: -1,
    caustics: true,
    reflection: true,
    refraction: true,
    materialBackend: "selena",
    surfaceSelenaWGSL: waterSurfaceSelenaFixture.wgsl,
    surfaceBelowSelenaWGSL: waterSurfaceBelowSelenaFixture.wgsl,
    causticsSelenaWGSL: waterCausticsSelenaFixture.wgsl,
    objectShadowSelenaWGSL: waterObjectShadowSelenaFixture.wgsl,
    compoundShadowSelenaWGSL: waterCompoundShadowSelenaFixture.wgsl,
    objectMeshShadowSelenaWGSL: waterObjectMeshShadowSelenaFixture.wgsl,
    shaderDescriptors: {
      surface: waterSurfaceSelenaFixture.layout,
      surfaceBelow: waterSurfaceBelowSelenaFixture.layout,
      caustics: waterCausticsSelenaFixture.layout,
      objectShadow: waterObjectShadowSelenaFixture.layout,
      compoundShadow: waterCompoundShadowSelenaFixture.layout,
      objectMeshShadow: waterObjectMeshShadowSelenaFixture.layout,
    },
  }, overrides || {});
}

// waterSelenaFieldFloats reads the descriptor's declared byte `offset` for
// `fieldName` (layout.uniformBlock.fields, the SAME field list
// sceneSelenaUniformData/sceneSelenaWriteUniformField walk) and slices `count`
// floats out of an already-captured Float32Array uniform write -- lets value
// assertions below address fields by NAME (matching the .sel source) instead
// of hand-computed/hardcoded byte offsets, so they stay correct if the
// compiled layout ever shifts.
function waterSelenaFieldFloats(
  layout: Pick<SelenaLayout, "uniformBlock">, floats: GPUUpload, fieldName: string, count: number) {
  const field = layout.uniformBlock.fields.find((f) => f.name === fieldName);
  assert.ok(field, "expected a uniformBlock field named " + fieldName);
  const base = field.offset / 4;
  return Array.from(floats.slice(base, base + count));
}

// waterSelenaLastUniformWrite finds the LAST queue.writeBuffer call the fake
// device recorded against the uniform buffer bound at binding 0 of
// `bindGroup` -- the actual bytes the renderer sent the GPU for this
// material's draw this frame.
function waterSelenaLastUniformWrite(fake: { state: FakeGPUState }, bindGroup: FakeGPUBindGroup): GPUUpload {
  const uniformEntry = bindGroup.desc.entries.find((e) => e.binding === 0);
  assert.ok(uniformEntry, "expected a binding-0 (uniform block) entry in the bind group");
  const buffer = uniformEntry.resource.buffer;
  const writes = fake.state.writeBufferCalls.filter((c) => c.buffer === buffer);
  assert.ok(writes.length > 0, "expected at least one writeBuffer call against the uniform buffer");
  return writes[writes.length - 1].data as GPUUpload; // a uniform block is a view
}

// waterPerfShapeEntry builds a full <WaterSystem> entry (every render-pass
// Selena slot from waterSelenaFrameEntry PLUS the 5 feedback-compute kernel
// slots) so a single rendered frame exercises the complete migrated pass set:
// pool/surface/surface-below/caustics/object-shadow/compound-shadow/
// object-mesh-shadow render passes + seed/drop/displacement/simulation/normal
// compute kernels. `duck: true` switches the active object to a kind:3
// (compound) subject matching the water demo's Rubber Duck config (objectKind
// "compound"/objectSubtype "duck"), which is the ONLY water-object kind that
// engages waterSystemHasObjectTextureSubject's object-texture RTT passes
// (refraction/reflection/clipped-reflection) and the projected mesh-shadow
// pass (see waterSystemUsesProjectedObjectTextures, kind===3 gate) -- `duck:
// false` (kind 1, Sphere) exercises the cheaper projected-sphere shadow path
// instead, so diffing the two isolates the passes the task says the duck adds
// from any incidental per-frame churn shared by both.
function waterPerfShapeEntry(duck: boolean) {
  const entry = waterSelenaFrameEntry({
    activeObject: duck ? "Rubber Duck" : "Sphere",
    objectKind: duck ? "compound" : "sphere",
    objectSubtype: duck ? "duck" : undefined,
    objectX: duck ? 0.4 : -0.4,
    objectY: -0.7,
    objectZ: duck ? -0.2 : 0.2,
    objectRadius: duck ? 0.1 : 0.25,
    objectDisplacementScale: 1,
    objectDisplacementSpheres: duck ? [
      { offsetX: 0.2, offsetY: 0.05, offsetZ: -0.1, radius: 0.08 },
      { offsetX: -0.15, offsetY: 0.02, offsetZ: 0.12, radius: 0.05 },
    ] : undefined,
    seedDrops: 0,
    dropEventID: 0,
  });
  entry.seedSelenaWGSL = waterSeedSelenaFixture.wgsl;
  entry.dropSelenaWGSL = waterDropSelenaFixture.wgsl;
  entry.displacementSelenaWGSL = waterDisplacementSelenaFixture.wgsl;
  entry.simulationSelenaWGSL = waterSimulationSelenaFixture.wgsl;
  entry.normalSelenaWGSL = waterNormalSelenaFixture.wgsl;
  entry.shaderDescriptors = Object.assign({}, entry.shaderDescriptors, {
    seed: waterSeedSelenaFixture.layout,
    drop: waterDropSelenaFixture.layout,
    displacement: waterDisplacementSelenaFixture.layout,
    simulation: waterSimulationSelenaFixture.layout,
    normal: waterNormalSelenaFixture.layout,
  });
  return entry;
}

// The calls of window.__gosx_scene3d_api that build a frame.
type SceneBundleArgs = [
  width: number, height: number, background: string | null, camera: SceneBundleCamera,
  objects: SceneObjectRecord[], labels: object[], sprites: object[], html: object[], lights: object[],
  environment: object, timeSeconds: number,
  points: object[], instancedMeshes: object[], computeParticles: object[], waterSystems: object[],
  postEffects: object[], postFXMaxPixels: number, showDebugGrid: boolean,
  rendererCapabilities?: SceneRendererCapabilities, hierarchyState?: object | null, retention?: object | null, splats?: object[],
];
interface SceneRendererCapabilities { retainedGeometry?: boolean; worldBakedAttributeViews?: boolean; [capability: string]: unknown }
interface SceneFrameAPI<State = SceneState> {
  createSceneState(props: { scene: object }, capability?: SceneCapability): State;
  sceneStateObjects(state: State): SceneObjectRecord[];
  sceneStateObjectsWithMaterials(state: State): SceneObjectRecord[];
  sceneStateLights(state: State): SceneLightRecord[];
  sceneStateInstancedMeshesWithMaterials(state: State): SceneInstancedMesh[];
  normalizeSceneObject(raw: object, index: number, previous?: object | null): SceneObjectRecord;
  createSceneRenderBundle(...frame: SceneBundleArgs): SceneBuiltBundle;
}

// A frame for the renderers. The makers below give a nearly empty one, and a
// test adds what its case needs, so its records are open.
interface SceneBundleCamera {
  x: number; y: number; z: number; kind?: string; mode?: string; fov?: number; near?: number; far?: number;
  [setting: string]: unknown;
}
interface SceneBundleRecord { id?: string; kind?: string; [field: string]: unknown }
interface SceneMeshObject extends SceneBundleRecord {
  materialIndex?: number; vertexOffset?: number; vertexCount?: number; castShadow?: boolean; receiveShadow?: boolean;
}
interface SceneInstancedMesh extends SceneBundleRecord { instanceCount?: number; transforms?: ArrayLike<number> }
type SceneBundleStream = "positions" | "colors" | "worldPositions" | "worldColors" | "worldLineWidths"
  | "worldMeshPositions" | "worldMeshColors" | "worldMeshNormals" | "worldMeshUVs" | "worldMeshTangents";
interface SceneSettings { [setting: string]: unknown }
interface SceneEnvironment extends SceneSettings {
  sky?: SceneSettings | null; ocean?: SceneSettings | null; haze?: SceneSettings | null;
  volumetricFog?: SceneSettings | null; optics?: SceneSettings | null;
}
interface SceneDrawBundle<Points extends SceneBundleRecord | null = SceneBundleRecord> extends Record<SceneBundleStream, ArrayLike<number>> {
  bundleVersion?: number; background?: string; timeSeconds?: number;
  camera: SceneBundleCamera; environment: SceneEnvironment;
  objects: SceneBundleRecord[]; meshObjects: SceneMeshObject[]; materials: SceneBundleRecord[];
  points: Points[]; instancedMeshes: SceneInstancedMesh[]; computeParticles: SceneBundleRecord[];
  labels: SceneBundleRecord[]; sprites: SceneBundleRecord[]; lights: SceneBundleRecord[];
  postEffects: ScenePostEffect[]; postFXMaxPixels?: number; msaaSamples?: number;
  computeBudgetScale?: number; expensivePassCadence?: number;
  ribbons?: object[]; waterSystems?: object[]; surfaces?: SceneBundleRecord[]; html?: SceneBundleRecord[]; lines?: SceneBundleRecord[];
  vertexCount: number; worldVertexCount: number;
}

// What the runtime adds to a frame that it builds: the meshes that it left to
// the GPU, and those whose vertices it wrote in world coordinates.
interface SceneMeshCounters {
  worldMeshVertexCount: number;
  retainedMeshObjectCount: number; retainedMeshVertexCount: number;
  worldBakedMeshObjectCount: number; worldBakedMeshVertexCount: number;
}

type Bounds = Record<"minX" | "minY" | "minZ" | "maxX" | "maxY" | "maxZ", number>;
// The vertices of a mesh, as normalizeSceneObject returns them. A test that
// makes its own leaves out the streams that its mesh lacks.
interface SceneMeshVertices extends Record<"positions" | "normals" | "uvs" | "tangents", Float32Array> {
  count: number;
  indices?: Uint32Array | null;
  uvs1?: Float32Array | null; colors?: Float32Array | null; joints?: Float32Array; weights?: Float32Array;
  immutable: boolean; revision: number | null; dynamic: boolean;
}
// A mesh of a frame that the runtime builds, or a batch of equal meshes. Its
// modelMatrix is missing when the frame's streams hold its vertices in world coordinates.
interface SceneMeshRecord extends SceneMeshObject {
  id: string; vertices: SceneMeshVertices; bounds: Bounds; viewCulled: boolean;
  materialIndex: number; vertexOffset: number; vertexCount: number;
  modelMatrix?: Float32Array; directVertices?: boolean; retainedGeometry?: boolean; geometryRevision?: number;
}
interface SceneBuiltBundle<Mesh extends SceneMeshObject = SceneMeshRecord>
  extends Omit<SceneDrawBundle, SceneBundleStream | "meshObjects">, Record<SceneBundleStream, Float32Array>, SceneMeshCounters {
  meshObjects: Mesh[];
}

// The poses of a model, baked into a texture. A test that does not draw them gives only the id.
interface CrowdAtlas {
  id: string; width?: number; height?: number; data?: Float32Array;
  clips?: Map<string, { start: number; segments: number; duration: number }>; missingClips?: Set<unknown>;
}
// What hydration leaves on each object of a crowd's agent.
interface CrowdSkin {
  atlas: CrowdAtlas; bounds: Bounds;
  // Two rows of the atlas, and how far the pose is between them.
  rows: Float32Array;
  // Writes the rows of a pose. A test that never changes a pose gives null.
  poseRows: ((atlas: CrowdAtlas, pose: object, out?: Float32Array) => Float32Array) | null;
  batchID: string; parent?: string; tint?: Float32Array | null;
  rev: number; group: object | null;
  // Set by the hierarchy on the skins that it derives each frame.
  derived?: boolean;
}
// What an agent has too when the GPU moves it.
interface CrowdMotion {
  atlas: CrowdAtlas; clipTable: { count: number; data?: Float32Array };
  record: Float32Array; localRadius?: number; bounds: Bounds; dirty: boolean;
}
// A mesh of an agent. A test that skips hydration adds the skin and the motion to a normalized object.
interface CrowdObject extends SceneObjectRecord {
  vertices?: SceneObjectRecord["vertices"] & Partial<Pick<SceneMeshVertices, "immutable" | "revision">>;
  _crowdSkin?: CrowdSkin; _crowdMotion?: CrowdMotion;
}

interface WaterPerfState { waterSystems: WaterSystemEntry[] }

// waterPerfShapeScene builds the material + object list for one perf-shape
// scenario against a caller-supplied `api` (from a fresh harness), mirroring
// the object-material/duck-material test above but parameterized on `duck`.
function waterPerfShapeScene(api: SceneFrameAPI<WaterPerfState>, duck: boolean, resolution?: number) {
  const materialName = duck ? "water-duck-material" : "water-object-material";
  const fixture = duck ? waterDuckMaterialSelenaFixture : waterObjectMaterialSelenaFixture;
  const objectID = duck ? "float-duck" : "float-sphere";
  const customUniforms: Record<string, number | string | number[]> = {
    poolHeight: 1,
    baseColor: duck ? [1, 1, 1, 1] : [0.5, 0.5, 0.5, 1],
    isTexturePass: 0,
    texturePassMode: 0,
    lightDir: [2, 3, -1],
    grid: 4,
    water: "gosx:water:water-main:state",
  };
  if (duck) customUniforms.modelTexture = "/water/models/duck/DuckCM.png";
  const waterEntry = waterPerfShapeEntry(duck);
  if (resolution) waterEntry.resolution = resolution;
  const state = api.createSceneState({
    scene: {
      materials: [{
        name: materialName,
        kind: "custom",
        shaderBackend: "selena",
        customVertexWGSL: fixture.wgsl,
        customFragmentWGSL: fixture.wgsl,
        shaderLayout: fixture.layout,
        customUniforms,
      }],
      objects: [
        { id: objectID, kind: "sphere", radius: duck ? 0.1 : 0.25, x: duck ? 0.4 : -0.4, y: -0.7, z: duck ? -0.2 : 0.2, material: materialName, castShadow: true, receiveShadow: true, wireframe: false },
      ],
      waterSystems: [waterEntry],
    },
  });
  const objects = api.sceneStateObjectsWithMaterials(state);
  return { state, objects };
}

type DeviceCallCounts = ReturnType<typeof deviceCallSnapshot>;

// deviceCallSnapshot captures the cumulative device-call counters the fake
// GPUDevice records that a steady-state (post-warmup) frame must NOT keep
// growing: pipeline/shader-module compiles (memoized, should be 0 after frame
// 1), bind groups (pooled, should plateau), and queue.writeBuffer call count +
// total byte volume (uniforms only once warm -- no per-frame mesh re-upload).
function deviceCallSnapshot(fake: { state: FakeGPUState }) {
  const bytes = fake.state.writeBufferCalls.reduce((sum, c) => sum + (c.data && c.data.byteLength || 0), 0);
  return {
    renderPipelines: fake.state.renderPipelines.length,
    computePipelines: fake.state.computePipelines.length,
    shaderModules: fake.state.shaderModules.length,
    bindGroups: fake.state.bindGroups.length,
    renderPasses: fake.state.renderPasses.length,
    computePasses: fake.state.computePasses.length,
    writeBufferCalls: fake.state.writeBufferCalls.length,
    writeBufferBytes: bytes,
  };
}

function deviceCallDelta(before: DeviceCallCounts, after: DeviceCallCounts): DeviceCallCounts {
  return {
    renderPipelines: after.renderPipelines - before.renderPipelines,
    computePipelines: after.computePipelines - before.computePipelines,
    shaderModules: after.shaderModules - before.shaderModules,
    bindGroups: after.bindGroups - before.bindGroups,
    renderPasses: after.renderPasses - before.renderPasses,
    computePasses: after.computePasses - before.computePasses,
    writeBufferCalls: after.writeBufferCalls - before.writeBufferCalls,
    writeBufferBytes: after.writeBufferBytes - before.writeBufferBytes,
  };
}

// Retry the same frame after builtin pipeline compilation settles. Authored
// shader fallback/recovery remains visible to tests after the first submission.
// shadowUniformState rebuilds the WebGPU ShadowUniforms buffer (816 bytes)
// from every queue.writeBuffer to it, because a frame uploads only the span
// that changed (wgpuPackShadowUniforms).
function shadowUniformState(fake: { state: Pick<FakeGPUState, "writeBufferCalls"> }) {
  const writes = fake.state.writeBufferCalls.filter((call) => call.buffer && call.buffer.size === 816 && call.data);
  assert.ok(writes.length > 0, "expected a ShadowUniforms upload");
  const target = writes.at(-1)!.buffer;
  const bytes = new Uint8Array(816);
  for (const call of writes) {
    if (call.buffer !== target) continue;
    const data = call.data;
    bytes.set(ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data), call.offset || 0);
  }
  return { f: new Float32Array(bytes.buffer), i32: new Int32Array(bytes.buffer) };
}

async function renderPreparedFrame(renderer: Pick<SceneRenderer, "render">, ...args: Parameters<SceneRenderer["render"]>) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = renderer.render(...args);
    if (result !== "pending") return result;
    await flushAsyncWork();
  }
  assert.fail("frame stayed pending after pipeline preparation");
}

// renderWaterPerfShapeFrames renders N consecutive frames of one scenario
// (`duck` true/false) against a FRESH harness (fresh device + renderer), and
// returns the per-frame device-call delta array. Each frame rebuilds the
// bundle via api.createSceneRenderBundle -- exactly like a real animation
// loop re-marshaling scene state every tick -- so meshObjects/materials
// entries are BRAND-NEW JS objects each frame (see createSceneRenderBundle's
// appendSceneObjectToBundle, which always pushes a fresh object), the same
// identity churn a live Go-driven frame loop produces. Any cache keyed on
// per-frame object identity rather than a stable owner (the WaterSystem
// instance, the material) will show up here as non-zero createBindGroup/
// createBuffer(writeBuffer) growth on every single frame, not just frame 1.
async function renderWaterPerfShapeFrames(duck: boolean, frameCount: number, resolution?: number) {
  const harness = await createBoardWebGPUHarness({
    fresh: true,
    fakeDeviceOptions: { validateBindings: true },
  });
  const api: SceneFrameAPI<WaterPerfState> = harness.env.context.__gosx_scene3d_api;
  const { state, objects } = waterPerfShapeScene(api, duck, resolution);
  harness.canvas.width = 64;
  harness.canvas.height = 64;

  const deltas: DeviceCallCounts[] = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const bundle = api.createSceneRenderBundle(
      64, 64, "#000000",
      { x: 0, y: 0, z: 4, fov: 60, near: 0.05, far: 128 },
      objects, [], [], [], [], {}, frame * 0.016, [], [], [], state.waterSystems, [], 0, false,
    );
    const before = deviceCallSnapshot(harness.fake);
    await renderPreparedFrame(harness.renderer, bundle, { width: 64, height: 64 }, {
      nowMS: frame * 17,
      displayDeltaMS: frame === 0 ? 0 : 17,
      active: true,
      qualityTier: resolution === 128 ? "survival" : (resolution === 192 ? "balanced" : "full"),
      qualityRevision: 0,
    });
    // Image.onload uses a timer turn; finish decode/upload inside warmup so
    // steady-state measurements cover cached targets, not pending retries.
    if (frame === 0) await flushAsyncWork();
    const after = deviceCallSnapshot(harness.fake);
    deltas.push(deviceCallDelta(before, after));
  }
  return { harness, deltas };
}

// waterComputeKernelPipeline finds the compiled gosx-selena-compute-<Material>
// pipeline for one feedback kernel among every createComputePipeline call the
// fake device recorded this test.
function waterComputeKernelPipeline(fake: { state: FakeGPUState }, materialName: string) {
  return fake.state.computePipelines.find(
    (p) => p.label && String(p.label).indexOf("gosx-selena-compute-" + materialName) >= 0,
  );
}

// assertWaterComputeKernelBindings resolves kernel's compiled pipeline (by
// Selena material name), asserts its bind group layout carries exactly
// wantBindings, and that a bind group was actually built against that exact
// layout with the same binding set -- the compute analogue of the render
// tests' pool/caustics/object-material bind-group corroboration above.
function assertWaterComputeKernelBindings(fake: { state: FakeGPUState }, materialName: string, wantBindings: number[]) {
  const pipeline = waterComputeKernelPipeline(fake, materialName);
  assert.ok(pipeline, "expected a compiled gosx-selena-compute-" + materialName + " pipeline");
  const bgl = pipeline.desc.layout.desc!.bindGroupLayouts[0];
  const bindings = Array.from(bgl.desc.entries, (e) => e.binding).sort((a, b) => a - b);
  assert.deepEqual(bindings, wantBindings, materialName + " compute bind group layout bindings");
  const boundGroup = fake.state.bindGroups.find((bg) => bg.desc && bg.desc.layout === bgl);
  assert.ok(boundGroup, "expected a bind group built against the " + materialName + " compute bind group layout");
  const boundBindings = Array.from(boundGroup.desc.entries, (e) => e.binding).sort((a, b) => a - b);
  assert.deepEqual(boundBindings, bindings, materialName + " bind group entries must match its layout's declared bindings exactly");
  return pipeline;
}

// -----------------------------------------------------------------------------
// DOM CanvasBoard overlays — labels/html sync + dispose
//
// 26b2-canvas-board-labels.ts positions real HTML <span> elements over the
// canvas board so text renders in the DOM rather than via GPU fillText. The
// tests below exercise the OrthoCamera2D transform parity, index-keyed label
// reconciliation, keyed HTML reconciliation, culling, defaults, dispose, and
// layer invariants.
//
// The module runs in an isolated VM sandbox with a minimal FakeDocument so
// createElement / appendChild work without a real browser. The offscreen-canvas
// probe finds no canvas support in this environment and falls back to the
// 0.8 * fontSize ascent approximation, which is what the assertions target.
// -----------------------------------------------------------------------------

interface BoardBundleLabel { position: { x: number; y: number }; text: string; font?: string; color?: string }
interface BoardBundleHTML {
  id: string; markup: string; width?: number; height?: number; pointerEvents?: string;
  // The runtime reads x and y first, then the position.
  x?: number; y?: number; position?: { x: number; y: number };
}
type BoardOverlaySync<Item> = (host: FakeElement, items: Item[] | null | undefined, camera: SceneBundleCamera | null | undefined,
  cssWidth: number, cssHeight: number) => void;
interface BoardOverlays {
  sync: BoardOverlaySync<BoardBundleLabel>; dispose(host: FakeElement): void;
  htmlSync: BoardOverlaySync<BoardBundleHTML>; htmlDispose(host: FakeElement): void;
  doc: FakeDocument;
}

// loadBoardLabels evaluates 26b2 in an isolated sandbox and returns the exposed
// globals. The sandbox wires a FakeDocument for createElement so overlay
// elements can be created.
function loadBoardLabels(): BoardOverlays {
  const source = fs.readFileSync(
    path.join(__dirname, "bootstrap-src", "26b2-canvas-board-labels.ts"),
    "utf8",
  );
  const fakeDoc = new FakeDocument();
  const sandbox: SandboxContext = {
    document: fakeDoc,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "26b2-canvas-board-labels.ts" });
  assert.equal(typeof sandbox.window.__gosx_canvas_board_labels_sync, "function",
    "26b2 must expose __gosx_canvas_board_labels_sync");
  assert.equal(typeof sandbox.window.__gosx_canvas_board_labels_dispose, "function",
    "26b2 must expose __gosx_canvas_board_labels_dispose");
  assert.equal(typeof sandbox.window.__gosx_canvas_board_html_sync, "function",
    "26b2 must expose __gosx_canvas_board_html_sync");
  assert.equal(typeof sandbox.window.__gosx_canvas_board_html_dispose, "function",
    "26b2 must expose __gosx_canvas_board_html_dispose");
  return {
    sync: sandbox.window.__gosx_canvas_board_labels_sync,
    dispose: sandbox.window.__gosx_canvas_board_labels_dispose,
    htmlSync: sandbox.window.__gosx_canvas_board_html_sync,
    htmlDispose: sandbox.window.__gosx_canvas_board_html_dispose,
    doc: fakeDoc,
  };
}

// makeBoardHost creates a FakeElement to serve as the canvas's parent (host).
function makeBoardHost(doc = new FakeDocument()) {
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  return host;
}

function layer_childCount(host: FakeElement) {
  return host.__gosxBoardLabelLayer ? host.__gosxBoardLabelLayer.childNodes.length : 0;
}

// -----------------------------------------------------------------------------
// M1 slice 4: canvas2d surface → 16a WebGPU renderer routing (behind the flag).
//
// These drive the REAL routed-mount flow in the engines feature: a canvas2d
// surface-kind placeholder carrying data-gosx-canvas-backend="webgpu", with the
// scene3d-webgpu chunk loaded (16a factory live against the fake GPU device) and
// the WASM canvas globals faked, mounts through mountAllSurfaceKinds →
// mountSurfaceKind → _startCanvasSurfaceWebGPURAF. The RAF loop then drives
// 16a's render() (recorded draws) + the DOM label/html overlays. They also pin the
// skip-frame contract, the painter default (flag absent), and the complete
// fallback (flag on but no navigator.gpu → painter path + one warn).
// -----------------------------------------------------------------------------

interface BoardRenderRequest { id: string; w: number; h: number; t: number }
type BoardRenderSource = string | ((request: BoardRenderRequest) => string);
interface BoardRoutingOptions { flag?: boolean; webgpuUnavailable?: boolean; renderJSON?: BoardRenderSource }
interface BoardFeature { runtimeReady(status: object): Promise<unknown>; disposePage(): void }

// createCanvasBoardRoutingHarness loads runtime + scene3d + scene3d-webgpu +
// engines into one context, wires a fake GPU device + 16z probe so the 16a
// factory is live, fakes the four WASM canvas globals, installs manual RAF, and
// returns handles to mount a canvas2d board and pump frames. The WASM
// __gosx_render_canvas double returns a caller-supplied bundle JSON (so a test
// controls the skip-frame string), records every call, and the set-backend
// double records (id, backend) so a test asserts the routing handshake.
async function createCanvasBoardRoutingHarness(options: BoardRoutingOptions = {}) {
  const env = createContext({ enableWebGPU: true });
  env.context.GPUBufferUsage = {
    MAP_READ: 0x1, MAP_WRITE: 0x2, COPY_SRC: 0x4, COPY_DST: 0x8,
    INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80,
    INDIRECT: 0x100, QUERY_RESOLVE: 0x200,
  };
  env.context.GPUTextureUsage = {
    COPY_SRC: 0x1, COPY_DST: 0x2, TEXTURE_BINDING: 0x4,
    STORAGE_BINDING: 0x8, RENDER_ATTACHMENT: 0x10,
  };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  env.context.createImageBitmap = function(image: { width?: number; height?: number } | null) {
    return Promise.resolve({ __kind: "imageBitmap", width: image && image.width || 1, height: image && image.height || 1, close() {} });
  };

  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();

  const fake = makeFakeGPUDevice();
  // Point the 16z probe bridge at the fake device UNLESS the test wants the
  // GPU path to be unavailable (the no-navigator.gpu fallback case).
  if (options.webgpuUnavailable) {
    // Simulate "no navigator.gpu": the routed path's _canvasSurfaceWebGPUUsable
    // returns false and must fall back to the painter.
    env.context.navigator.gpu = undefined;
  } else {
    env.context.__gosx_scene3d_webgpu_probe = function() {
      return { adapter: { __kind: "adapter" }, device: fake.device, ready: true };
    };
    runScript(bootstrapFeatureScene3DWebGPUSource, env.context, "bootstrap-feature-scene3d-webgpu.js");
    runScript(bootstrapFeatureScene3DPostFXWebGPUSource, env.context, "bootstrap-feature-scene3d-postfx-webgpu.js");
    assert.ok(
      env.context.__gosx_scene3d_webgpu_api && typeof env.context.__gosx_scene3d_webgpu_api.createRenderer === "function",
      "webgpu chunk must publish createRenderer",
    );
  }

  // Register the engines feature factory (it calls __gosx_register_bootstrap_feature).
  runScript(bootstrapFeatureEnginesSource, env.context, "bootstrap-feature-engines.js");
  const enginesFactory = env.context.__gosx_bootstrap_features && env.context.__gosx_bootstrap_features.engines;
  assert.equal(typeof enginesFactory, "function", "engines feature factory must be registered");

  // The canvas2d/webgpu path uses none of the engine-mount api.* helpers, so a
  // minimal stub API suffices to construct the feature (mountEngineSurface etc.
  // are never reached in this flow). engineFactories is the one field read at
  // construction time (assigned to a local), so provide an empty object.
  const feature: BoardFeature = enginesFactory({
    engineFactories: {},
    sceneNumber: (v: unknown, d: number) => (typeof v === "number" ? v : d),
    sceneBool: (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d),
  });
  assert.ok(feature && typeof feature.runtimeReady === "function", "engines feature must expose runtimeReady");

  // Fake the four WASM canvas globals. render returns the controllable bundle
  // JSON; tick/set_backend/dispose record calls.
  const renderCalls: BoardRenderRequest[] = [];
  const setBackendCalls: { id: string; backend: string }[] = [];
  const tickCalls: string[] = [];
  const disposeCalls: string[] = [];
  let renderJSONProvider: BoardRenderSource = options.renderJSON || (() => goBoardBundleMixedWithHTMLJSON);
  env.context.__gosx_render_canvas = function(id: string, w: number, h: number, t: number) {
    renderCalls.push({ id, w, h, t });
    return typeof renderJSONProvider === "function" ? renderJSONProvider({ id, w, h, t }) : renderJSONProvider;
  };
  env.context.__gosx_tick_canvas = function(id: string) { tickCalls.push(id); return null; };
  env.context.__gosx_canvas_set_backend = function(id: string, backend: string) { setBackendCalls.push({ id, backend }); return null; };
  env.context.__gosx_dispose_canvas = function(id: string) { disposeCalls.push(id); return null; };
  // The WASM hydrate global the surface-kind mount calls before the paint loop —
  // a board with no program; return "" (success).
  env.context.__gosx_hydrate = function() { return ""; };

  // A canvas2d surface-kind placeholder (already a <canvas>) carrying the
  // backend opt-in. getContext("webgpu") returns a configurable context double;
  // getContext("2d") returns a painter context double (used only on fallback).
  const mountParent = new FakeElement("div", env.context.document);
  const ctx2dCalls: string[] = [];
  const ctx2d = makeFakeContext2D();
  const gpuCtx = {
    configure() {},
    getCurrentTexture() {
      return { createView() { return { __kind: "canvasTextureView" }; } };
    },
  };
  const canvas = new FakeElement("canvas", env.context.document);
  canvas.setAttribute("data-gosx-surface-kind", "canvas2d");
  if (options.flag !== false) {
    canvas.setAttribute("data-gosx-canvas-backend", "webgpu");
  }
  canvas.width = 640;
  canvas.height = 480;
  canvas.clientWidth = 640;
  canvas.clientHeight = 480;
  canvas.isConnected = true;
  canvas.getBoundingClientRect = () => ({ width: 640, height: 480, left: 0, top: 0 });
  canvas.getContext = ((kind: string) => {
    if (kind === "webgpu") return gpuCtx;
    if (kind === "2d") { ctx2dCalls.push("2d"); return ctx2d; }
    return null;
  }) as FakeElement["getContext"];
  canvas.focus = () => {};
  mountParent.appendChild(canvas);
  env.context.document.body.appendChild(mountParent);

  // mountAllSurfaceKinds discovers placeholders via document.querySelectorAll.
  // FakeDocument has none; install a one-off matcher on THIS document instance
  // (zero risk to other tests) that returns our canvas for the surface-kind
  // query and nothing for the bytecode query.
  env.context.document.querySelectorAll = function(selector: string) {
    if (selector === "[data-gosx-surface-kind]:not([data-gosx-engine-bytecode])") {
      return canvas.hasAttribute("data-gosx-engine-bytecode") ? [] : [canvas];
    }
    return [];
  };

  return {
    env, fake, feature, raf, canvas, mountParent, ctx2d, ctx2dCalls,
    renderCalls, setBackendCalls, tickCalls, disposeCalls,
    setRenderJSON(fn: BoardRenderSource) { renderJSONProvider = fn; },
    async mount() {
      await feature.runtimeReady({});
      await flushAsyncWork();
    },
    labelLayer() {
      return mountParent.__gosxBoardLabelLayer || null;
    },
    htmlLayer() {
      return mountParent.__gosxBoardHTMLLayer || null;
    },
  };
}

// -----------------------------------------------------------------------------
// M1 slice 4 perf: getSelenaPipeline memoizes the resolved pipeline+key on the
// material (_gosxWGPUSelenaResource), so the ~1.2KB content key is built ONCE
// PER MATERIAL per frame instead of once per OBJECT. Board frames are
// fresh-parsed (a material object lives one frame) but a material is shared by
// every object that references it, so this is the difference between a handful
// of key-builds and hundreds.
// -----------------------------------------------------------------------------

interface BoardMaterial {
  kind: string; color: string; shaderBackend: string;
  customVertexWGSL: string; customFragmentWGSL: string; shaderLayout: SelenaLayout;
  customUniforms: { baseColor: number[] };
  // What the renderer resolved for the material, kept between frames.
  _gosxWGPUSelenaResource?: { resource: { pipeline: object } | null; failed: boolean };
}

// boardBundleManyObjectsOneMaterial builds a GPU board bundle where N rect
// objects all reference materials[0] (one BoardFill Selena material) — the
// shape AttachBoardGPUGeometry produces when N same-color rects dedupe onto one
// material. Each object points at its own 6-vertex quad in the shared World*
// streams. Mirrors the fixture wire shape (camera ortho2d, flat+Selena material).
function boardBundleManyObjectsOneMaterial(n: number) {
  const selena: BoardMaterial = JSON.parse(goBoardBundleRectsJSON).materials[0]; // a real BoardFill Selena material (WGSL + layout)
  const objects = [];
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  for (let i = 0; i < n; i++) {
    const x0 = i * 12, y0 = 0, x1 = x0 + 10, y1 = 10;
    objects.push({ kind: "rect", materialIndex: 0, vertexOffset: i * 6, vertexCount: 6, bounds: { minX: x0, minY: y0, maxX: x1, maxY: y1 } });
    positions.push(x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y0, 0, x1, y1, 0, x0, y1, 0);
    normals.push(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
    uvs.push(0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1);
  }
  return {
    camera: { mode: "ortho2d", x: 0, y: 0, z: 1, near: -1, far: 1 },
    background: "#102030",
    objects,
    objectCount: n,
    materials: [selena],
    worldPositions: positions,
    worldNormals: normals,
    worldUVs: uvs,
  };
}

interface FakePipelineDeviceOptions<Descriptor> {
  pipelineAsyncBehavior?(desc: Descriptor): Promise<object>;
  errorScopeBehavior?(): FakeGPUErrorScope;
}
interface FakeComputeDeviceOptions extends FakePipelineDeviceOptions<FakeGPUComputePipelineDescriptor> {
  compilationInfoBehavior?(desc: GPUShaderModuleDescriptor): FakeGPUCompilationMessage[] | null | undefined;
}

// makeFakeGPUDeviceForCompute extends the board fake with controllable async
// pipeline behaviour, per-module compilation info, and error-scope control,
// needed for the payload-kernel validation tests.  pipelineAsyncBehavior is a
// function called with the pipeline descriptor on createComputePipelineAsync;
// it should return either a resolved or rejected Promise.
// compilationInfoBehavior is a function called with the shader-module
// descriptor; it should return an array of GPUCompilationMessage-like objects
// for that module, or nothing for a clean module.
//
// errorScopeBehavior remains only so the older tests keep their shape. The
// renderer no longer validates pipelines through the device error scope: that
// stack is DEVICE-GLOBAL, and popping it from six overlapping async builds
// attributed one build's error to another. Per-pipeline verdicts come from
// create*PipelineAsync and per-module reasons from getCompilationInfo, both of
// which are keyed to the object they describe.
function makeFakeGPUDeviceForCompute(options?: FakeComputeDeviceOptions) {
  const base = makeFakeGPUDevice();
  const device = base.device;
  const opts = options || {};
  const pendingScopes: (GPUErrorFilter | undefined)[] = [];
  const computePipelineAsyncCalls: FakeGPUComputePipelineDescriptor[] = [];
  const innerCreateShaderModule = device.createShaderModule;
  device.createShaderModule = function(desc) {
    const module = innerCreateShaderModule.call(device, desc);
    module.getCompilationInfo = function() {
      const messages = typeof opts.compilationInfoBehavior === "function"
        ? (opts.compilationInfoBehavior(desc) || [])
        : [];
      return Promise.resolve({ messages });
    };
    return module;
  };
  device.pushErrorScope = function(filter) {
    pendingScopes.push(filter);
  };
  device.popErrorScope = function() {
    pendingScopes.pop();
    if (typeof opts.errorScopeBehavior === "function") {
      return opts.errorScopeBehavior();
    }
    return Promise.resolve(null);
  };
  device.createComputePipelineAsync = function(desc) {
    computePipelineAsyncCalls.push(desc);
    if (typeof opts.pipelineAsyncBehavior === "function") {
      return opts.pipelineAsyncBehavior(desc);
    }
    return Promise.resolve({ __kind: "computePipeline", label: desc && desc.label });
  };
  return { device, state: base.state, computePipelineAsyncCalls };
}

// createComputeParticleHarness boots the same chunk stack as
// createBoardWebGPUHarness but injects a caller-supplied fake device instead
// of the default makeFakeGPUDevice(), enabling per-test async pipeline control.
async function createComputeParticleHarness(fakeDevice: FakeGPUDevice, options?: Pick<RuntimeTestOptions, "performanceNow">) {
  // Callers inject authored-shader failures. Builtin parallel preparation has
  // its own coverage in scene3d-webgpu-first-frame.test.ts.
  const authoredRenderAsync = fakeDevice.createRenderPipelineAsync;
  if (typeof authoredRenderAsync === "function") fakeDevice.createRenderPipelineAsync = function(desc) {
    if (/^gosx-(?:points-authored|particle-render-authored|selena-post)/.test(desc.label || "")) return authoredRenderAsync.call(fakeDevice, desc);
    return Promise.resolve().then(() => fakeDevice.createRenderPipeline(desc));
  };
  const opts = options || {};
  const env = createContext({
    enableWebGPU: true,
    performanceNow: opts.performanceNow,
  });
  env.context.GPUBufferUsage = {
    MAP_READ: 0x1, MAP_WRITE: 0x2, COPY_SRC: 0x4, COPY_DST: 0x8,
    INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80,
    INDIRECT: 0x100, QUERY_RESOLVE: 0x200,
  };
  env.context.GPUTextureUsage = {
    COPY_SRC: 0x1, COPY_DST: 0x2, TEXTURE_BINDING: 0x4,
    STORAGE_BINDING: 0x8, RENDER_ATTACHMENT: 0x10,
  };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  env.context.createImageBitmap = function(image: { width?: number; height?: number } | null) {
    return Promise.resolve({ __kind: "imageBitmap", width: image && image.width || 1, height: image && image.height || 1, close() {} });
  };

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  // The particle systems and the GPU instanced cull left the base chunk for
  // bootstrap-feature-scene3d-compute.js. The mount fetches it for a scene
  // that declares particles or instanced meshes, which is exactly what these
  // harnesses build, so load it here the way the browser would.
  runScript(bootstrapFeatureScene3DComputeSource, env.context, "bootstrap-feature-scene3d-compute.js");
  await flushAsyncWork();

  env.context.__gosx_scene3d_webgpu_probe = function() {
    return { adapter: { __kind: "adapter" }, device: fakeDevice, ready: true };
  };
  runScript(bootstrapFeatureScene3DWebGPUSource, env.context, "bootstrap-feature-scene3d-webgpu.js");
  runScript(bootstrapFeatureScene3DPostFXWebGPUSource, env.context, "bootstrap-feature-scene3d-postfx-webgpu.js");
  // The post chain is its own chunk; a page with effects loads it.
  runScript(String(readBuilt("bootstrap-feature-scene3d-webgpu-post.js")), env.context, "bootstrap-feature-scene3d-webgpu-post.js", undefined);

  const api = env.context.__gosx_scene3d_webgpu_api;
  const mount = new FakeElement("div", null);
  const gpuCtx = {
    configure() {},
    getCurrentTexture() {
      return { createView() { return { __kind: "canvasTextureView" }; } };
    },
  };
  const canvas = {
    width: 640, height: 480, isConnected: true, childNodes: [],
    parentNode: mount,
    getBoundingClientRect() { return { width: 640, height: 480 }; },
    getContext(kind: string) { return kind === "webgpu" ? gpuCtx : null; },
  };

  // Capture console.warn calls for assertion.
  const warnLog: string[] = [];
  const origWarn = env.context.console.warn;
  env.context.console.warn = function() {
    warnLog.push(Array.from(arguments).join(" "));
    if (typeof origWarn === "function") origWarn.apply(env.context.console, arguments);
  };

  const renderer: WebGPUSceneRenderer = api.createRenderer(canvas, {});
  return { env, renderer, warnLog };
}

// Minimal valid Scene3D bundle with one compute particle entry.
function makeComputeParticleBundle(particleEntry: SceneBundleRecord): SceneDrawBundle {
  return {
    camera: { x: 0, y: 0, z: 5, fov: 72, near: 0.05, far: 128 },
    environment: {},
    points: [], instancedMeshes: [], objects: [], meshObjects: [],
    materials: [], labels: [], sprites: [], lights: [], postEffects: [],
    computeParticles: [particleEntry],
    positions: new Float32Array(0), colors: new Float32Array(0),
    worldPositions: new Float32Array(0), worldColors: new Float32Array(0),
    worldLineWidths: new Float32Array(0),
    worldMeshPositions: new Float32Array(0), worldMeshColors: new Float32Array(0),
    worldMeshNormals: new Float32Array(0), worldMeshUVs: new Float32Array(0),
    worldMeshTangents: new Float32Array(0),
    vertexCount: 0, worldVertexCount: 0,
  };
}

// -------------------------------------------------------------------------
// Points authored shader: WebGPU async pipeline tests (S2 rungs)
// -------------------------------------------------------------------------

// makeFakeGPUDeviceForPoints extends makeFakeGPUDevice with a controllable
// createRenderPipelineAsync — needed for points authored-pipeline tests.
function makeFakeGPUDeviceForPoints(options?: FakePipelineDeviceOptions<FakeGPURenderPipelineDescriptor>) {
  const base = makeFakeGPUDevice();
  const device = base.device;
  const opts = options || {};
  const pendingScopes: (GPUErrorFilter | undefined)[] = [];
  const renderPipelineAsyncCalls: FakeGPURenderPipelineDescriptor[] = [];
  device.pushErrorScope = function(filter) {
    pendingScopes.push(filter);
  };
  device.popErrorScope = function() {
    pendingScopes.pop();
    if (typeof opts.errorScopeBehavior === "function") {
      return opts.errorScopeBehavior();
    }
    return Promise.resolve(null);
  };
  device.createRenderPipelineAsync = function(desc) {
    if (!/^gosx-(?:points-authored|particle-render-authored|selena-post)/.test(desc.label || "")) {
      return Promise.resolve().then(() => device.createRenderPipeline(desc));
    }
    renderPipelineAsyncCalls.push(desc);
    if (typeof opts.pipelineAsyncBehavior === "function") {
      return opts.pipelineAsyncBehavior(desc);
    }
    return Promise.resolve({ __kind: "renderPipeline", label: desc && desc.label });
  };
  return { device, state: base.state, renderPipelineAsyncCalls };
}

// Minimal valid bundle with one points entry (no positions — count-only path).
function makePointsBundle(pointsEntry: SceneBundleRecord): SceneDrawBundle;
function makePointsBundle(pointsEntry: SceneBundleRecord | null): SceneDrawBundle<SceneBundleRecord | null>;
function makePointsBundle(pointsEntry: SceneBundleRecord | null): SceneDrawBundle<SceneBundleRecord | null> {
  return {
    camera: { x: 0, y: 0, z: 5, fov: 72, near: 0.05, far: 128 },
    environment: {},
    points: [pointsEntry],
    instancedMeshes: [], objects: [], meshObjects: [],
    materials: [], labels: [], sprites: [], lights: [], postEffects: [],
    computeParticles: [],
    positions: new Float32Array(0), colors: new Float32Array(0),
    worldPositions: new Float32Array(0), worldColors: new Float32Array(0),
    worldLineWidths: new Float32Array(0),
    worldMeshPositions: new Float32Array(0), worldMeshColors: new Float32Array(0),
    worldMeshNormals: new Float32Array(0), worldMeshUVs: new Float32Array(0),
    worldMeshTangents: new Float32Array(0),
    vertexCount: 0, worldVertexCount: 0,
  };
}

// -------------------------------------------------------------------------
// ComputeParticles authored render: WebGPU async pipeline tests (S3 rungs)
// -------------------------------------------------------------------------

// Minimal valid bundle with one compute particle entry using an authored render.
function makeComputeParticleBundleWithRender(particleEntry: SceneBundleRecord) {
  return makeComputeParticleBundle(particleEntry);
}

// -------------------------------------------------------------------------
// shaderLib hydrate: inflate refs back to inline fields before WASM hydration
// -------------------------------------------------------------------------

type ShaderLib = Record<string, string>;

// Build a minimal manifest entry with a shaderLib-deduplicated scene.
function makeShaderLibManifestEntry(lib: ShaderLib, computeParticles: object[]) {
  return {
    islands: [
      {
        id: "gosx-island-shader-test",
        component: "Galaxy",
        bundleId: "test-bundle",
        props: {
          scene: {
            computeParticles: computeParticles,
            shaderLib: lib,
          },
        },
        programRef: "/test.json",
        programFormat: "json",
      },
    ],
    bundles: { "test-bundle": { path: "/test.wasm" } },
    runtime: { path: "/test-runtime.wasm" },
  };
}

// -------------------------------------------------------------------------
// shaderLib hydrate: inflate for Points authored WGSL ref fields (S2 rungs)
// -------------------------------------------------------------------------

// Build a minimal manifest entry with a shaderLib containing points entries.
function makeShaderLibManifestEntryForPoints(lib: ShaderLib, points: object[]) {
  return {
    islands: [
      {
        id: "gosx-island-points-shader-test",
        component: "GalaxyPoints",
        bundleId: "test-bundle",
        props: {
          scene: {
            points: points,
            shaderLib: lib,
          },
        },
        programRef: "/test.json",
        programFormat: "json",
      },
    ],
    bundles: { "test-bundle": { path: "/test.wasm" } },
    runtime: { path: "/test-runtime.wasm" },
  };
}

// Build a manifest with computeParticles having renderVertexWGSLRef fields.
function makeShaderLibManifestEntryForParticleRender(lib: ShaderLib, computeParticles: object[]) {
  return {
    islands: [
      {
        id: "gosx-island-cprender-shader-test",
        component: "GalaxyParticleRender",
        bundleId: "test-bundle",
        props: {
          scene: {
            computeParticles: computeParticles,
            shaderLib: lib,
          },
        },
        programRef: "/test.json",
        programFormat: "json",
      },
    ],
    bundles: { "test-bundle": { path: "/test.wasm" } },
    runtime: { path: "/test-runtime.wasm" },
  };
}

// -------------------------------------------------------------------------
// Task 4: shaderLib hydrate for instancedMeshes/cullKernelWGSL
// -------------------------------------------------------------------------

// Build a minimal manifest entry with an instancedMeshes scene using a shaderLib.
function makeShaderLibManifestEntryForInstancedMeshes(lib: ShaderLib, instancedMeshes: object[]) {
  return {
    islands: [
      {
        id: "gosx-island-instanced-cull-test",
        component: "MeteorRing",
        bundleId: "test-bundle",
        props: {
          scene: {
            instancedMeshes: instancedMeshes,
            shaderLib: lib,
          },
        },
        programRef: "/test.json",
        programFormat: "json",
      },
    ],
    bundles: { "test-bundle": { path: "/test.wasm" } },
    runtime: { path: "/test-runtime.wasm" },
  };
}

// -------------------------------------------------------------------------
// Custom post-effect (Selena kind:"post") — WebGPU path (16a)
// -------------------------------------------------------------------------

// makeBundleWithCustomPost returns a minimal Scene3D bundle that carries one
// customPost effect in postEffects. Callers may supply fragmentWGSL/vertexWGSL
// to exercise the authored WGSL path, or omit them for the absent/no-op path.
//
// A minimal compute particle (no authored render WGSL) is included so the
// WebGPU renderer's early-return guard — which short-circuits when there is no
// renderable geometry — does not fire before reaching the post-processing code.
// The particle has no renderVertexWGSL, so it will NOT trigger a second
// createRenderPipelineAsync call; only the custom post effect triggers one.
function makeBundleWithCustomPost(options?: Record<string, unknown>): SceneDrawBundle {
  const effect = Object.assign({ kind: "customPost", name: "test-lens" }, options || {});
  return {
    camera: { x: 0, y: 0, z: 5, fov: 72, near: 0.05, far: 128 },
    environment: {},
    points: [], instancedMeshes: [], objects: [], meshObjects: [],
    materials: [], labels: [], sprites: [], lights: [],
    postEffects: [effect],
    // Minimal compute particle: bypasses the early-return guard without
    // supplying renderVertexWGSL, so no authored render pipeline is built.
    computeParticles: [{ id: "post-test-cp", count: 4, emitter: { kind: "point" }, material: { color: "#fff" } }],
    positions: new Float32Array(0), colors: new Float32Array(0),
    worldPositions: new Float32Array(0), worldColors: new Float32Array(0),
    worldLineWidths: new Float32Array(0),
    worldMeshPositions: new Float32Array(0), worldMeshColors: new Float32Array(0),
    worldMeshNormals: new Float32Array(0), worldMeshUVs: new Float32Array(0),
    worldMeshTangents: new Float32Array(0),
    vertexCount: 0, worldVertexCount: 0,
  };
}

// -------------------------------------------------------------------------
// Custom post-effect — WebGL2 path (16)
// -------------------------------------------------------------------------

interface WebGLHarnessOptions extends Pick<RuntimeTestOptions, "rejectShaderSources" | "fetchRoutes"> {
  fresh?: boolean; modelChunk?: boolean; oceanChunk?: boolean; props?: Record<string, unknown>;
}

type WebGLPostHarness = ReturnType<typeof createWebGLRendererForPost>;
// Either backend. Only the WebGPU harness has a fake device.
type EitherRendererHarness = (WebGLPostHarness & { fake?: undefined }) | BoardWebGPUHarness;

// createWebGLRendererForPost: helper that boots the WebGL2 backend (same
// pattern as other WebGL2 renderer tests in this file).
function createWebGLRendererForPost(options?: WebGLHarnessOptions) {
  const opts = options || {};
  const env = createContext({ enableWebGL2: true, disableCanvas2D: true,
    rejectShaderSources: opts.rejectShaderSources, fetchRoutes: opts.fetchRoutes });
  env.context.WebGL2RenderingContext = FakeWebGLContext;
  if (opts.fresh) {
    runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
    runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
    // Crowd agents come from hydration, which loads this chunk first.
    if (opts.modelChunk) runScript(freshFeatureBundleSource("scene3d-model-hydration", undefined), env.context, "bootstrap-feature-scene3d-model-hydration.js", undefined);
    runScript(freshFeatureBundleSource("scene3d-compute"), env.context, "bootstrap-feature-scene3d-compute.js");
    runScript(freshFeatureBundleSource("scene3d-webgl"), env.context, "bootstrap-feature-scene3d-webgl.js");
    runScript(freshFeatureBundleSource("scene3d-postfx-webgl"), env.context, "bootstrap-feature-scene3d-postfx-webgl.js");
  } else {
    runScript(bootstrapSource, env.context, "bootstrap.js");
    // The monolith keeps the renderers inline but not their post effects.
    runScript(bootstrapFeatureScene3DPostFXWebGLSource, env.context, "bootstrap-feature-scene3d-postfx-webgl.js");
  }
  // Loader tests opt out of the ocean chunk, which the mount fetches for a scene with an ocean.
  if (opts.oceanChunk !== false) runScript(opts.fresh ? freshFeatureBundleSource("scene3d-webgl-ocean", undefined) : readBuilt("bootstrap-feature-scene3d-webgl-ocean.js"), env.context, "bootstrap-feature-scene3d-webgl-ocean.js", undefined);
  // The mount fetches this chunk for an authored shader on an instanced mesh.
  runScript(opts.fresh ? freshFeatureBundleSource("scene3d-instanced-shaders", undefined) : readBuilt("bootstrap-feature-scene3d-instanced-shaders.js"), env.context, "bootstrap-feature-scene3d-instanced-shaders.js", undefined);
  const api = env.context.__gosx_scene3d_api;
  const registry = api.sceneBackendRegistry;
  const backend = registry.select({ webgl: true, webgl2: true, webgpu: false, canvas: false, canvas2d: false });
  const canvas = env.document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 180;
  const renderer: WebGLSceneRenderer = backend.create(canvas, opts.props || { background: "#000000" }, { tier: "full" });
  const warnLog: string[] = [];
  const orig = env.context.console.warn;
  env.context.console.warn = function() {
    warnLog.push(Array.from(arguments).join(" "));
    if (orig) orig.apply(env.context.console, arguments);
  };
  return { env, renderer, canvas, warnLog };
}

function makeWebGLBundleWithCustomPost(overrides?: Record<string, unknown>): SceneDrawBundle {
  const effect = Object.assign({ kind: "customPost", name: "gl-lens" }, overrides || {});
  return {
    bundleVersion: 1,
    camera: { x: 0, y: 0, z: 5, fov: 72, near: 0.05, far: 128 },
    environment: {},
    // A minimal point bypasses the early-return guard in the PBR renderer
    // (which skips rendering when there is no geometry, never reaching the
    // post-processing path). The point has no special material requirements.
    points: [{ id: "gl-post-test-p", count: 1, positions: new Float32Array([0, 0, 0]), color: "#ffffff" }],
    instancedMeshes: [], computeParticles: [],
    objects: [], meshObjects: [], materials: [], labels: [], sprites: [], lights: [],
    postEffects: [effect],
    positions: new Float32Array(0), colors: new Float32Array(0),
    worldPositions: new Float32Array(0), worldColors: new Float32Array(0),
    worldLineWidths: new Float32Array(0),
    worldMeshPositions: new Float32Array(0), worldMeshColors: new Float32Array(0),
    worldMeshNormals: new Float32Array(0), worldMeshUVs: new Float32Array(0),
    worldMeshTangents: new Float32Array(0),
    vertexCount: 0, worldVertexCount: 0,
  };
}

// countDefaultFramebufferDraws counts fullscreen draws issued while the DEFAULT
// framebuffer (id undefined) is bound — i.e. draws that actually land on the
// canvas the user sees.
function countDefaultFramebufferDraws(gl: Pick<FakeWebGLContext, "ops">) {
  let bound: string | null = "initial";
  let count = 0;
  for (const op of gl.ops) {
    if (op[0] === "bindFramebuffer") {
      bound = op[2];
    } else if ((op[0] === "drawArrays" || op[0] === "drawElements") && bound == null && bound !== "initial") {
      count += 1;
    }
  }
  return count;
}

// -------------------------------------------------------------------------
// GLB-style point layer with named material authored profile (S4 rungs)
// -------------------------------------------------------------------------

// makeSceneApiEnv creates a minimal context with bootstrap loaded and returns
// the __gosx_scene3d_api plus helper for createSceneState.
async function makeSceneApiEnv() {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  return env.context.__gosx_scene3d_api;
}

// =============================================================================
// Slice 2: browser GPU cull — Tasks 1-5
// =============================================================================

// Minimal valid cull kernel WGSL (matches native render/bundle/cull.go contract:
// 4 bindings, atomic drawArgs[1], InstanceRecord layout).
const MINIMAL_CULL_WGSL = [
  "struct CullUniforms { planes: array<vec4<f32>,6>, vertexCount: u32, radius: f32, _pad0: vec2<f32>, };",
  "struct InstanceRecord { model: mat4x4<f32>, pickData: vec4<u32>, };",
  "@group(0) @binding(0) var<uniform> cull: CullUniforms;",
  "@group(0) @binding(1) var<storage, read> input: array<InstanceRecord>;",
  "@group(0) @binding(2) var<storage, read_write> output: array<InstanceRecord>;",
  "@group(0) @binding(3) var<storage, read_write> drawArgs: array<atomic<u32>, 4>;",
  "@compute @workgroup_size(64)",
  "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
  "  let i = gid.x;",
  "  if (i >= arrayLength(&input)) { return; }",
  "  let slot = atomicAdd(&drawArgs[1], 1u);",
  "  output[slot] = input[i];",
  "}",
].join("\n");

// Helper: create a compute particle harness (reused from existing helper) but
// return the __gosx_scene3d_api so we can call createSceneInstancedCullSystem.
async function createCullSystemHarness(fakeDevice: FakeGPUDevice) {
  const env = createContext({ enableWebGPU: true });
  env.context.GPUBufferUsage = {
    MAP_READ: 0x1, MAP_WRITE: 0x2, COPY_SRC: 0x4, COPY_DST: 0x8,
    INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80,
    INDIRECT: 0x100, QUERY_RESOLVE: 0x200,
  };
  env.context.GPUTextureUsage = {
    COPY_SRC: 0x1, COPY_DST: 0x2, TEXTURE_BINDING: 0x4,
    STORAGE_BINDING: 0x8, RENDER_ATTACHMENT: 0x10,
  };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  env.context.createImageBitmap = function(image: { width?: number; height?: number } | null) {
    return Promise.resolve({ __kind: "imageBitmap", width: image && image.width || 1, height: image && image.height || 1, close() {} });
  };
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  // The particle systems and the GPU instanced cull left the base chunk for
  // bootstrap-feature-scene3d-compute.js. The mount fetches it for a scene
  // that declares particles or instanced meshes, which is exactly what these
  // harnesses build, so load it here the way the browser would.
  runScript(bootstrapFeatureScene3DComputeSource, env.context, "bootstrap-feature-scene3d-compute.js");
  await flushAsyncWork();

  env.context.__gosx_scene3d_webgpu_probe = function() {
    return { adapter: { __kind: "adapter" }, device: fakeDevice, ready: true };
  };
  runScript(bootstrapFeatureScene3DWebGPUSource, env.context, "bootstrap-feature-scene3d-webgpu.js");
  runScript(bootstrapFeatureScene3DPostFXWebGPUSource, env.context, "bootstrap-feature-scene3d-postfx-webgpu.js");

  const api = env.context.__gosx_scene3d_api;
  return { env, api };
}

// -------------------------------------------------------------------------
// Render bundles, executed end to end against the recording fake device.
//
// The unit tests for the recorder, the token stream and the invalidation live in
// 16a-scene-webgpu-bundle.test.mts. These tests drive the REAL renderer through
// real frames and assert on what the device saw: one bundle encode, then
// replays, then a fresh encode when the draw set moves.
// -------------------------------------------------------------------------

// bundleMeshScene builds a mesh-only scene. Mesh-only matters: water, points,
// labels, screen lines, surfaces and world lines all keep the direct path.
function bundleMeshScene(api: SceneFrameAPI, objects: object[], rendererCapabilities?: SceneRendererCapabilities) {
  const state = api.createSceneState({
    scene: {
      materials: [{ id: "m", color: "#8de1ff", roughness: 0.4, metalness: 0.1 }],
      objects: objects,
    },
  }, { tier: "full" });
  const withMaterials = api.sceneStateObjectsWithMaterials(state);
  return api.createSceneRenderBundle(
    64, 64, "#000000",
    { x: 0, y: 0, z: 4, fov: 60, near: 0.05, far: 128 },
    withMaterials, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, rendererCapabilities,
  );
}

function bundleBoxes(count: number, scale: number) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push({ id: "box-" + i, kind: "box", width: scale, height: scale, depth: scale, x: i * 0.5, y: 0, z: 0, material: "m", wireframe: false });
  }
  return out;
}

// bundleInstancedMesh builds one instanced mesh with `count` identity-scaled
// transforms spread along a grid, and no per-instance colours.
//
// The transforms are a PLAIN Array, not a Float32Array. instancedMeshTransformData
// accepts either, but it tests `instanceof Float32Array`, and a typed array built
// in this host realm is not an instance of the sandbox realm's constructor.
// Array.isArray works across realms, so a plain Array is the correct shape for a
// vm-hosted harness. A real page hands over a Float32Array from its own realm and
// takes the other branch.
function bundleInstancedMesh(count: number, scale: number) {
  const transforms: number[] = new Array(count * 16).fill(0);
  for (let i = 0; i < count; i += 1) {
    const b = i * 16;
    transforms[b + 0] = scale;
    transforms[b + 5] = scale;
    transforms[b + 10] = scale;
    transforms[b + 15] = 1;
    transforms[b + 12] = (i % 32) * 0.5;
    transforms[b + 13] = Math.floor(i / 32) * 0.5;
  }
  return {
    id: "ring",
    kind: "box",
    width: 1,
    height: 1,
    depth: 1,
    count,
    instanceCount: count,
    transforms,
    materialIndex: 0,
    castShadow: false,
    receiveShadow: false,
  };
}

// -------------------------------------------------------------------------
// Task 4: indirect-draw branch in drawInstancedMeshes
// -------------------------------------------------------------------------

// Minimal instanced mesh bundle for render() testing.
function makeInstancedBundle(meshOverrides?: SceneInstancedMesh): SceneDrawBundle {
  const identity16 = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  return {
    camera: { x: 0, y: 0, z: 5, fov: 72, near: 0.05, far: 128 },
    environment: {},
    instancedMeshes: [Object.assign({
      id: "test-meteor",
      kind: "box",
      instanceCount: 1,
      transforms: identity16,
    }, meshOverrides)],
    points: [], objects: [], meshObjects: [],
    materials: [], labels: [], sprites: [], lights: [], postEffects: [],
    computeParticles: [],
    positions: new Float32Array(0), colors: new Float32Array(0),
    worldPositions: new Float32Array(0), worldColors: new Float32Array(0),
    worldLineWidths: new Float32Array(0),
    worldMeshPositions: new Float32Array(0), worldMeshColors: new Float32Array(0),
    worldMeshNormals: new Float32Array(0), worldMeshUVs: new Float32Array(0),
    worldMeshTangents: new Float32Array(0),
    vertexCount: 0, worldVertexCount: 0,
  };
}

// =========================================================================
// Slice 3: WebGL2 CPU-cull fallback tests
// =========================================================================

type FrustumPlane = [x: number, y: number, z: number, distance: number];
type ExtractFrustumPlanes = (viewProjection: ArrayLike<number>, glClipDepth?: boolean) => FrustumPlane[];
type InstancePassesCull = (transforms: ArrayLike<number>, instanceIndex: number, planes: FrustumPlane[], radius?: number) => boolean;

// Helper: extract and compile extractFrustumPlanesJS + instancePassesCullTest
// from 11-scene-math.ts for headless unit testing.
function loadCullFunctions() {
  const mathSrc = fs.readFileSync(
    path.join(__dirname, "bootstrap-src", "11-scene-math.ts"), "utf8");

  // Extract extractFrustumPlanesJS (indented 2 spaces inside the IIFE).
  const extractMatch = mathSrc.match(
    /function extractFrustumPlanesJS\(vp[^)]*\)\s*\{([\s\S]*?)\n  \}/);
  assert.ok(extractMatch, "extractFrustumPlanesJS must be extractable from 11-scene-math.ts");
  const extractFn: ExtractFrustumPlanes = new Function(
    "return (function extractFrustumPlanesJS(vp, glClipDepth) {" + extractMatch[1] + "\n  })")();

  // Extract instancePassesCullTest (indented 2 spaces).
  const passMatch = mathSrc.match(
    /function instancePassesCullTest\(transforms, instanceIndex, planes, radius\)\s*\{([\s\S]*?)\n  \}/);
  assert.ok(passMatch, "instancePassesCullTest must be extractable from 11-scene-math.ts");
  const passFn: InstancePassesCull = new Function(
    "return (function instancePassesCullTest(transforms, instanceIndex, planes, radius) {" +
    passMatch[1] + "\n  })")();

  return { extractFrustumPlanesJS: extractFn, instancePassesCullTest: passFn };
}

// P4-M3: route glTF MODEL animation through the WASM motion mixer
// (behind window.__gosx_motion_wasm; JS mixer stays the default).
// -------------------------------------------------------------------------

interface MotionMixerCalls {
  create: number; update: number; isPlaying: number;
  addClip: { handle: number; name: string; clipJSON: string }[];
  play: { handle: number; name: string; fadeIn: number; loop: boolean; speed: number; weight: number }[];
  stop: { handle: number; name: string; fadeOut: number }[];
  destroy: number[];
}

// Installs a deterministic WASM motion-mixer stub onto the sandbox context and
// records every interaction so a test can assert the bridge wiring. The update
// stub writes one packed rotation TRS for `rotationNode` so the decode →
// animatedTransforms → skinning path can be verified through the renderer.
function installWasmMotionMixerStub(context: SandboxContext, rotationNode: number, quat: number[]) {
  const calls: MotionMixerCalls = { create: 0, addClip: [], play: [], stop: [], update: 0, isPlaying: 0, destroy: [] };
  let nextHandle = 1;
  context.__gosx_motion_wasm = true;
  context.__gosx_motion_mixer_create = () => {
    calls.create += 1;
    return nextHandle++;
  };
  context.__gosx_motion_mixer_add_clip = (handle: number, name: string, clipJSON: string) => {
    calls.addClip.push({ handle, name, clipJSON });
    return true;
  };
  context.__gosx_motion_mixer_play = (
    handle: number, name: string, fadeIn: number, loop: boolean, speed: number, weight: number) => {
    calls.play.push({ handle, name, fadeIn, loop, speed, weight });
  };
  context.__gosx_motion_mixer_stop = (handle: number, name: string, fadeOut: number) => {
    calls.stop.push({ handle, name, fadeOut });
  };
  context.__gosx_motion_mixer_is_playing = () => {
    calls.isPlaying += 1;
    return true;
  };
  context.__gosx_motion_mixer_update = (handle: number, dt: number, reduced: boolean, outU8: Uint8Array) => {
    calls.update += 1;
    // packed: [targetID, propID=1(rotation), arity=4, qx, qy, qz, qw]
    const f = new Float64Array(outU8.buffer, outU8.byteOffset, Math.floor(outU8.byteLength / 8));
    f[0] = rotationNode;
    f[1] = 1;
    f[2] = 4;
    f[3] = quat[0];
    f[4] = quat[1];
    f[5] = quat[2];
    f[6] = quat[3];
    return 7;
  };
  context.__gosx_motion_mixer_destroy = (handle: number) => {
    calls.destroy.push(handle);
  };
  return calls;
}

const shared = module.exports = {
  bootstrapSource,
  bootstrapLiteSource,
  bootstrapRuntimeSource,
  bootstrapFeatureTextLayoutSource,
  bootstrapFeatureIslandsSource,
  bootstrapFeatureEnginesSource,
  bootstrapFeatureHubsSource,
  bootstrapFeatureScene3DSource,
  bootstrapFeatureScene3DCommandSource,
  bootstrapFeatureScene3DHydrateSource,
  bootstrapFeatureScene3DComputeSource,
  bootstrapFeatureScene3DDecompressSource,
  bootstrapFeatureScene3DWebGLSource,
  bootstrapFeatureScene3DPostFXWebGLSource,
  bootstrapFeatureScene3DWebGPUSource,
  scene3DWebGPUBackendSource,
  bootstrapScene3DInputSourceFile,
  bootstrapScene3DMountSourceFile,
  patchSource,
  stripeBridgeSource,
  navigationSource,
  hostCompatibilityBundle,
  navigationManagedSource,
  navigationCompanionSources,
  navigationRuntimeMinifiedSource,
  bootstrapSourceMapSource,
  ELEMENT_NODE,
  TEXT_NODE,
  DOCUMENT_FRAGMENT_NODE,
  activeTestContexts,
  scene3DCommandFetchRoutes,
  disposeRuntimeTestContext,
  FakeTextNode,
  FakeDocumentFragment,
  fakeHTMLText,
  FakeCanvasContext2D,
  FakeWebGLContext,
  FakeWebGPUCanvasContext,
  fakeElementMatchesSelector,
  fakeElementMatchesSelectorGroup,
  fakeElementQuerySelectorAll,
  FakeElement,
  adoptNode,
  FakeDocument,
  FakeFontSet,
  FakeResizeObserver,
  FakeIntersectionObserver,
  FakeMutationObserver,
  FakeListenerTarget,
  FakeMediaQueryList,
  FakeResponse,
  buildMinimalGLBBytes,
  buildPointLineGLBBytes,
  buildSkinnedGLBBytes,
  FakeFormData,
  FakeFile,
  createConsoleSpy,
  numberOr,
  createComputedStyleSnapshot,
  createContext,
  installManualRAF,
  flushSceneInitialFrameBoundary,
  installManualTimers,
  installManualClock,
  createFakeAudioContextHarness,
  runScript,
  flushAsyncWork,
  sharedSignalValue,
  appendManagedHead,
  theatreSyncHeartbeat,
  theatrePing,
  buildNavigatedDocument,
  mountMotionSeamScene,
  motionMeshExtents,
  mountMaterialMotionScene,
  SELENA_SKINNABLE_VERTEX_GLSL_FIXTURE,
  SELENA_SKINNABLE_FRAGMENT_GLSL_FIXTURE,
  SELENA_SKINNABLE_SHADER_LAYOUT_FIXTURE,
  loadSceneWaterClockAPI,
  scene3dWebGLSplitManifest,
  CUSTOM_POST_TIME_LAYOUT_FIXTURE,
  sceneCoreSourceRange,
  loadSceneAdaptiveQualityAPI,
  loadSceneFramePacingAPI,
  loadSceneViewportAPI,
  resolveSceneViewportForTest,
  createAdaptiveQualityHarness,
  createQualityLadderHarness,
  THREE_RUNG_LADDER,
  createQualityLadderRAFHarness,
  RAW_TO_GLOW_LADDER,
  telemetryPostBodies,
  telemetryEvents,
  VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT,
  loadVideoSyncJSEngineFactory,
  loadCanvasPainter,
  makeFakeContext2D,
  callsOfType,
  nodeFillRects,
  loadScene3DApiContext,
  assertMat4Approx,
  readBoardFixture,
  goBoardBundleRectsJSON,
  goBoardBundleMixedJSON,
  goBoardBundleMixedWithHTMLJSON,
  parseWGSLBindingKinds,
  gpuBindGroupLayoutEntryKind,
  makeFakeGPUDevice,
  bootstrapChunkManifest,
  bootstrapChunkSources,
  readBootstrapSrc,
  readSceneMountSrc,
  readBootstrapTailSrc,
  freshFeatureBundleSource,
  createBoardWebGPUHarness,
  mainRenderPasses,
  waterPoolSelenaFixture,
  waterSelenaFixture,
  waterSurfaceSelenaFixture,
  waterSurfaceBelowSelenaFixture,
  waterCausticsSelenaFixture,
  waterObjectMaterialSelenaFixture,
  waterDuckMaterialSelenaFixture,
  waterObjectShadowSelenaFixture,
  waterCompoundShadowSelenaFixture,
  waterObjectMeshShadowSelenaFixture,
  waterSeedSelenaFixture,
  waterDropSelenaFixture,
  waterDisplacementSelenaFixture,
  waterSimulationSelenaFixture,
  waterNormalSelenaFixture,
  waterSelenaFrameEntry,
  waterSelenaFieldFloats,
  waterSelenaLastUniformWrite,
  waterPerfShapeEntry,
  waterPerfShapeScene,
  deviceCallSnapshot,
  deviceCallDelta,
  renderWaterPerfShapeFrames,
  renderPreparedFrame,
  shadowUniformState,
  waterComputeKernelPipeline,
  assertWaterComputeKernelBindings,
  loadBoardLabels,
  makeBoardHost,
  layer_childCount,
  createCanvasBoardRoutingHarness,
  boardBundleManyObjectsOneMaterial,
  makeFakeGPUDeviceForCompute,
  createComputeParticleHarness,
  makeComputeParticleBundle,
  makeFakeGPUDeviceForPoints,
  makePointsBundle,
  makeComputeParticleBundleWithRender,
  makeShaderLibManifestEntry,
  makeShaderLibManifestEntryForPoints,
  makeShaderLibManifestEntryForParticleRender,
  makeShaderLibManifestEntryForInstancedMeshes,
  makeBundleWithCustomPost,
  createWebGLRendererForPost,
  makeWebGLBundleWithCustomPost,
  countDefaultFramebufferDraws,
  makeSceneApiEnv,
  MINIMAL_CULL_WGSL,
  createCullSystemHarness,
  bundleMeshScene,
  bundleBoxes,
  bundleInstancedMesh,
  makeInstancedBundle,
  loadCullFunctions,
  installWasmMotionMixerStub,
};
export type Exports = typeof shared;
export type {
  BindingKind, BoardBundleHTML, BoardBundleLabel, BoardHarnessOptions, BoardMaterial, BoardOverlays, BoardRenderRequest,
  BoardRenderSource, BoardRoutingOptions, BoardWebGPUHarness, Bounds, Canvas2DCalls, Canvas2DOp, CanvasPainter,
  CanvasPaintOp, CapabilityStatus, CompanionMode, ComputedStyleFixture, CrowdAtlas, CrowdMotion, CrowdObject, CrowdSkin,
  DeviceCallCounts, EitherRendererHarness, EmittedEvent, EngineFactory, EngineFactoryContext, EngineHydrateCall,
  EnginePixelSurface, EngineRuntime, FakeAbortSignal, FakeAnimation, FakeBoardItem, FakeBoardLayer, FakeBuffer,
  FakeCanvasContext2D, FakeChildNode, FakeComputeDeviceOptions, FakeContextCall, FakeDocument, FakeDocumentFragment,
  FakeEvent, FakeFetchInit, FakeFile, FakeFontSet, FakeFormData, FakeFormSubmitter, FakeFramebuffer, FakeGPU,
  FakeGPUAutoLayout, FakeGPUBindGroup, FakeGPUBindGroupDescriptor, FakeGPUBindGroupEntry, FakeGPUBindGroupLayout,
  FakeGPUBindGroupLayoutDescriptor, FakeGPUBindingResource, FakeGPUBuffer, FakeGPUBufferBinding, FakeGPUCanvas,
  FakeGPUCanvasContext, FakeGPUColorAttachment, FakeGPUCommandBuffer, FakeGPUCommandEncoder, FakeGPUCompilationMessage,
  FakeGPUComputePass, FakeGPUComputePassDescriptor, FakeGPUComputePipeline, FakeGPUComputePipelineDescriptor,
  FakeGPUDepthAttachment, FakeGPUDevice, FakeGPUDeviceLoss, FakeGPUDeviceOptions, FakeGPUErrorScope, FakeGPUExtent,
  FakeGPUImageDestination, FakeGPULimits, FakeGPUPass, FakeGPUPipelineLayout, FakeGPUPipelineLayoutDescriptor,
  FakeGPUQueue, FakeGPURenderBundle, FakeGPURenderBundleEncoder, FakeGPURenderPassDescriptor, FakeGPURenderPipeline,
  FakeGPURenderPipelineDescriptor, FakeGPUSampler, FakeGPUShaderModule, FakeGPUShaderStage, FakeGPUState,
  FakeGPUTexture, FakeGPUTextureDescriptor, FakeGPUTextureView, FakeGPUTimestampWrites, FakeGPUVertexLayout,
  FakeImageData, FakeIntersectionEntry, FakeIntersectionObserver, FakeListener, FakeListenerEntry, FakeListenerTarget,
  FakeMeasuredRenderer, FakeMediaQueryList, FakeMutationObserver, FakeMutationRecord, FakeNode, FakePaintContext,
  FakeParentNode, FakePipelineDeviceOptions, FakeProgram, FakeRect, FakeRenderbuffer, FakeResizeEntry,
  FakeResizeObserver, FakeResponse, FakeResponseInit, FakeShader, FakeSocket, FakeStyle, FakeTextNode, FakeTexture,
  FakeUniformLocation, FakeVertexArray, FakeVisualViewport, FakeWebGLContext, FakeWebGLExtension, FakeWebGLOptions,
  FakeWebGPUCanvasContext, FetchAnswer, FetchBody, FetchHandler, FetchReply, FetchRoute, FluidObjectState, Forward,
  FrustumPlane, GLTFBufferView, GPUUpload, HydrateArgs, HydrateCall, ListenerOptions, ManualTimer, MotionMixerCalls,
  MotionTick, OwnerDocument, PageManifest, PlainUpload, Pose, RecordedBindGroup, RecordedBufferWrite, RecordedCall,
  RecordedDispatch, RecordedDraw, RecordedImageCopy, RecordedIndexBuffer, RecordedIndexedDraw,
  RecordedIndexedIndirectDraw, RecordedIndirectDraw, RecordedTextureCopy, RecordedTextureWrite, RecordedVertexBuffer,
  RenderEngineArgs, RuntimeTestEnv, RuntimeTestOptions, SandboxContext, SceneAdaptiveQualityAPI,
  SceneAdaptiveQualityState, SceneBackendTruth, SceneBuiltBundle, SceneBundleArgs, SceneBundleCamera, SceneBundleRecord,
  SceneBundleStream, SceneCamera, SceneCameraRequest, SceneCapability, SceneCommand, SceneDrawBundle, SceneEffectState,
  SceneEnvironment, SceneFrameAPI, SceneFrameDriver, SceneFrameHook, SceneFrameMeta, SceneFramePacingAPI,
  SceneFrameSample, SceneFrameTiming, SceneGeometryUse, SceneGraphicsRecovery, SceneHandle, SceneInstancedMesh,
  SceneLadderQualityState, SceneLadderState, SceneLightRecord, SceneMeshCounters, SceneMeshObject, SceneMeshRecord,
  SceneMeshVertices, SceneModelRecord, SceneObjectRecord, SceneOrbitRequest, ScenePointsRecord, ScenePostEffect,
  SceneQualityLadder, SceneQualityProfile, SceneQualityRung, SceneQualityState, SceneQualityTagged, SceneRenderBundle,
  SceneRenderer, SceneRendererCapabilities, SceneRendererDiagnostics, SceneSampledPoints, SceneSettings, SceneState,
  SceneTelemetry, SceneTextureRecord, SceneViewport, SceneViewportAPI, SceneViewportBase, SceneViewportElement,
  SceneViewportOptions, SceneViewportSize, SceneWaterClock, SceneWaterClockAPI, SelenaFixture, SelenaLayout,
  SelenaStateSlot, SelenaTextureSlot, ShaderLib, StubSceneHandle, TelemetryBatch, TelemetryEvent, TelemetryRecord,
  TestMarks, TexImageArgs, UploadedData, Vector3, VertexData, VideoSyncDecision, VideoSyncEngine, WaterFrameCount,
  WaterPerfState, WaterSystemEntry, WebGL2Canvas, WebGL2Document, WebGL2TestEnv, WebGLCalls, WebGLHarnessOptions,
  WebGLOp, WebGLPostHarness, WebGLSceneRenderer, WebGPUFrameStats, WebGPURendererDiagnostics, WebGPUSceneRenderer,
};
// What an ES module can import from this CommonJS file by name.
declare module "./runtime-test-harness.ts" {
  export const FakeElement: Exports["FakeElement"];
  export type FakeElement = InstanceType<Exports["FakeElement"]>;
  export const appendManagedHead: Exports["appendManagedHead"];
  export const bootstrapFeatureEnginesSource: Exports["bootstrapFeatureEnginesSource"];
  export const bootstrapRuntimeSource: Exports["bootstrapRuntimeSource"];
  export const bootstrapSource: Exports["bootstrapSource"];
  export const buildNavigatedDocument: Exports["buildNavigatedDocument"];
  export const createBoardWebGPUHarness: Exports["createBoardWebGPUHarness"];
  export const createContext: Exports["createContext"];
  export const createFakeAudioContextHarness: Exports["createFakeAudioContextHarness"];
  export const flushAsyncWork: Exports["flushAsyncWork"];
  export const freshFeatureBundleSource: Exports["freshFeatureBundleSource"];
  export const hostCompatibilityBundle: Exports["hostCompatibilityBundle"];
  export const installManualClock: Exports["installManualClock"];
  export const installManualTimers: Exports["installManualTimers"];
  export const navigationCompanionSources: Exports["navigationCompanionSources"];
  export const navigationManagedSource: Exports["navigationManagedSource"];
  export const navigationRuntimeMinifiedSource: Exports["navigationRuntimeMinifiedSource"];
  export const navigationSource: Exports["navigationSource"];
  export const runScript: Exports["runScript"];
  export const sharedSignalValue: Exports["sharedSignalValue"];
  export const VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT: Exports["VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT"];
}
