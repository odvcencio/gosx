// Renderer-side tests for the KTX2 upload gate.
//
// 19a-scene-ktx2.test.mts proves the reader agrees with the Khronos reference
// files. This file proves the two renderers use it, and — the part that
// matters — that every failure is visible.
//
// A blank texture that reports success is the defect this file guards. The
// 1x1 white placeholder both renderers bind first looks like a working texture
// on screen, so a failure that leaves `loaded` true and `failed` false hides
// itself. Each test below drives one real failure and asserts the record ends
// failed, never loaded.
//
// The tests load the BUILT chunks, not the sources, because the gate global is
// what a browser really sees. Both renderers publish their uploader on
// window.__gosx_scene3d_ktx2_texture_loader with the same (context, url,
// record) signature, and sceneKTX2UploadPathReady in 19a-scene-ktx2.ts reads
// that global before 19-scene-gltf.js swaps an image URI for a block variant.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readBuilt } from "./built-runtime.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { freshFeatureBundleSource, makeFakeGPUDevice } = require("./runtime-test-harness.ts");
const webglChunk = freshFeatureBundleSource("scene3d-webgl");
const webgpuChunk = freshFeatureBundleSource("scene3d-webgpu");
const gltfChunk = readBuilt("bootstrap-feature-scene3d-gltf.js");
const ktx2Source = fs.readFileSync(path.join(__dirname, "bootstrap-src", "19a-scene-ktx2.ts"), "utf8");

interface KTX2Error extends Error { code?: string; }
interface TextureRecord {
  loaded: boolean; failed: boolean; pending?: boolean; disposed?: boolean;
  texture: object; generation?: object;
  error?: unknown; ktx2?: boolean;
}
// The page's Image, which the test finishes by calling onload.
interface PendingImage { onload(): void; }
type ImageCopy = { destination: GPUCopyExternalImageDestInfo; size: GPUExtent3D };

async function settle(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

// makeWindow builds the smallest window a renderer chunk needs to reach its
// tail. Both chunks bail out early without window.__gosx_scene3d_api, and the
// tail is where the gate global is assigned.
function makeWindow() {
  const warnings: string[] = [];
  const win: Context = {
    __gosx_scene3d_api: {},
    __gosx_scene3d_webgpu_probe() {
      return { adapter: false, device: null, ready: true };
    },
  };
  win.window = win;
  win.globalThis = win;
  win.console = {
    warn(...args: unknown[]) { warnings.push(args.join(" ")); },
    error() {},
    log() {},
  };
  win.navigator = {};
  win.document = { querySelector: () => null, createElement: () => ({ style: {}, dataset: {} }), head: null };
  win.warnings = warnings;
  return win;
}

function loadGateGlobal(chunkSource: string) {
  const win = makeWindow();
  const context = vm.createContext(win);
  vm.runInContext(chunkSource, context, { filename: "chunk.js" });
  return win;
}

function loadInternalTextureLoader(chunkSource: string, functionName: string) {
  const win = makeWindow();
  const context = vm.createContext(win);
  const marker = "})();";
  const end = chunkSource.lastIndexOf(marker);
  assert.ok(end >= 0, "fresh feature bundle must end in an IIFE");
  const instrumented = chunkSource.slice(0, end) +
    "window.__gosx_test_texture_loader = " + functionName + ";\n" +
    chunkSource.slice(end);
  vm.runInContext(instrumented, context, { filename: "instrumented-chunk.js" });
  return { win, context, loader: win.__gosx_test_texture_loader };
}

// A fake KTX2 API that fails the way the real reader fails. The reader raises a
// named Error for each of these, so the renderer path is the only thing under
// test here.
function failingKTX2(code: string, message: string) {
  return {
    load() {
      const error: KTX2Error = new Error("ktx2: " + message);
      error.code = code;
      return Promise.reject(error);
    },
    uploadWebGPU() { throw new Error("uploadWebGPU must not run after a failed load"); },
    uploadWebGL2() { throw new Error("uploadWebGL2 must not run after a failed load"); },
  };
}

test("both renderer chunks open the KTX2 upload gate", () => {
  for (const [name, source] of [["webgl", webglChunk], ["webgpu", webgpuChunk]]) {
    const win = loadGateGlobal(source);
    assert.equal(typeof win.__gosx_scene3d_ktx2_texture_loader, "function",
      `the ${name} chunk must publish an uploader, or 19-scene-gltf.js keeps serving the PNG variant`);
  }
});

test("the KTX2 reader ships in the glTF chunk only", () => {
  assert.match(gltfChunk, /__gosx_scene3d_ktx2/,
    "the glTF chunk must carry the reader: only 19-scene-gltf.js reads it lexically");
  for (const [name, source] of [["webgl", webglChunk], ["webgpu", webgpuChunk]]) {
    assert.doesNotMatch(source, /__gosx_scene3d_ktx2\s*=\s*\{/,
      `the ${name} chunk must not carry a second copy of the reader; a page that loads both would download it twice`);
  }
});

// The gate must stay shut when the reader chunk never lands. A .ktx2 URI is
// only ever produced by the glTF variant swap, and that swap is what the gate
// controls, so a renderer alone must resolve the reader as absent.
test("a renderer without the glTF chunk resolves no reader", () => {
  const win = loadGateGlobal(webgpuChunk);
  assert.equal(win.__gosx_scene3d_ktx2, undefined,
    "the renderer chunk must not define the reader; it belongs to the glTF chunk");
});

test("a KTX2 fetch that 404s marks the record failed and never loaded", async () => {
  for (const [name, source] of [["webgl", webglChunk], ["webgpu", webgpuChunk]]) {
    const win = loadGateGlobal(source);
    win.__gosx_scene3d_ktx2 = failingKTX2("fetch", "GET /t.ktx2 gave HTTP 404");
    const record: TextureRecord = { loaded: false, failed: false, pending: true, texture: {} };
    await win.__gosx_scene3d_ktx2_texture_loader({}, "/t.ktx2", record);
    await settle();
    assert.equal(record.failed, true, `${name}: a 404 must set failed`);
    assert.equal(record.loaded, false, `${name}: a 404 must never set loaded`);
    assert.match(String(record.error), /404/, `${name}: the record must carry the reason`);
    assert.ok(win.warnings.some((line: string) => line.includes("/t.ktx2")),
      `${name}: a failed texture must warn with its URL`);
  }
});

test("a format the device cannot sample marks the record failed and never loaded", async () => {
  for (const [name, source] of [["webgl", webglChunk], ["webgpu", webgpuChunk]]) {
    const win = loadGateGlobal(source);
    win.__gosx_scene3d_ktx2 = failingKTX2("format", "vkFormat 23 has no block upload path");
    const record: TextureRecord = { loaded: false, failed: false, pending: true, texture: {} };
    await win.__gosx_scene3d_ktx2_texture_loader({}, "/t.ktx2", record);
    await settle();
    assert.equal(record.failed, true, `${name}: an unsupported format must set failed`);
    assert.equal(record.loaded, false, `${name}: an unsupported format must never set loaded`);
  }
});

test("a level whose byte length disagrees with its block arithmetic fails loudly", async () => {
  for (const [name, source] of [["webgl", webglChunk], ["webgpu", webgpuChunk]]) {
    const win = loadGateGlobal(source);
    win.__gosx_scene3d_ktx2 = failingKTX2("level-size", "level 0 holds 8 bytes, want 16");
    const record: TextureRecord = { loaded: false, failed: false, pending: true, texture: {} };
    await win.__gosx_scene3d_ktx2_texture_loader({}, "/t.ktx2", record);
    await settle();
    assert.equal(record.failed, true, `${name}: a short level must set failed`);
    assert.equal(record.loaded, false, `${name}: a short level must never set loaded`);
    assert.match(String(record.error), /want 16/, `${name}: the record must carry the block arithmetic`);
  }
});

test("an upload that throws leaves the placeholder bound and the record failed", async () => {
  // The WebGL2 uploader raises when the context lacks the compressed-format
  // extension. Prove the renderer does not mark the record loaded on that path:
  // the upload runs AFTER the fetch succeeds, so this is the one failure that
  // could still slip through a fetch-only guard.
  const win = loadGateGlobal(webglChunk);
  win.__gosx_scene3d_ktx2 = {
    load() {
      return Promise.resolve({ width: 4, height: 4, levels: [{ bytes: new Uint8Array(8) }] });
    },
    uploadWebGL2() {
      const error: KTX2Error = new Error("ktx2: this context has no EXT_texture_compression_bptc");
      error.code = "extension";
      throw error;
    },
  };
  const record: TextureRecord = { loaded: false, failed: false, texture: {} };
  await win.__gosx_scene3d_ktx2_texture_loader({}, "/t.ktx2", record);
  await settle();
  assert.equal(record.failed, true, "a throwing upload must set failed");
  assert.equal(record.loaded, false, "a throwing upload must never set loaded");
  assert.equal(record.ktx2, undefined, "a throwing upload must not claim the block path");
});

test("a successful upload swaps the texture and clears pending", async () => {
  const win = loadGateGlobal(webgpuChunk);
  const uploaded = { createView: () => ({ __kind: "view" }) };
  win.__gosx_scene3d_ktx2 = {
    load() {
      return Promise.resolve({ width: 8, height: 8, levels: [{ bytes: new Uint8Array(16) }] });
    },
    uploadWebGPU() { return uploaded; },
  };
  let destroyed = false;
  const record: TextureRecord = {
    loaded: false,
    failed: false,
    pending: true,
    texture: { destroy() { destroyed = true; } },
  };
  await win.__gosx_scene3d_ktx2_texture_loader({}, "/t.ktx2", record);
  await settle();
  assert.equal(record.failed, false, "a good container must not set failed");
  assert.equal(record.loaded, true, "a good container must set loaded");
  assert.equal(record.pending, false, "a good container must clear pending");
  assert.equal(record.ktx2, true, "a good container must record the block path");
  assert.equal(record.texture, uploaded, "the block texture must replace the placeholder");
  assert.equal(destroyed, true, "the placeholder texture must be released");
});

test("late KTX2 completion after renderer generation disposal destroys WebGPU resources and never republishes", async () => {
  const win = loadGateGlobal(webgpuChunk);
  let resolveLoad!: (image: object) => void;
  let replacementDestroyed = false;
  const replacement = {
    createView: () => ({ __kind: "late-view" }),
    destroy() { replacementDestroyed = true; },
  };
  win.__gosx_scene3d_ktx2 = {
    load() {
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
    uploadWebGPU() { return replacement; },
  };
  const placeholder = { destroy() {} };
  const generation = { disposed: false };
  const record: TextureRecord = { loaded: false, failed: false, pending: true, texture: placeholder, generation };
  const pending = win.__gosx_scene3d_ktx2_texture_loader({}, "/late.ktx2", record);
  generation.disposed = true;
  record.disposed = true;
  resolveLoad({ width: 8, height: 8, faces: 1, vkFormat: 83, levels: [{ bytes: new Uint8Array(4) }] });
  await pending;
  assert.equal(replacementDestroyed, true);
  assert.equal(record.texture, placeholder);
  assert.equal(record.loaded, false);
});

test("late KTX2 completion after WebGL disposal never calls the deleted-context uploader", async () => {
  const win = loadGateGlobal(webglChunk);
  let resolveLoad!: (image: object) => void;
  let uploads = 0;
  win.__gosx_scene3d_ktx2 = {
    load() {
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
    uploadWebGL2() { uploads += 1; },
  };
  const generation = { disposed: false };
  const record: TextureRecord = { loaded: false, failed: false, texture: {}, generation };
  const pending = win.__gosx_scene3d_ktx2_texture_loader({}, "/late.ktx2", record);
  generation.disposed = true;
  record.disposed = true;
  resolveLoad({ width: 8, height: 8, faces: 1, levels: [{ bytes: new Uint8Array(4) }] });
  await pending;
  assert.equal(uploads, 0);
  assert.equal(record.loaded, false);
});

test("late ordinary WebGL image completion is fenced before touching a disposed context", () => {
  const { win, context, loader } = loadInternalTextureLoader(webglChunk, "scenePBRLoadTexture");
  const images: PendingImage[] = [];
  win.Image = class {
    declare onload: () => void; declare _src: string;
    constructor() { images.push(this); }
    set src(value: string) { this._src = value; }
  };
  let uploads = 0;
  const gl = {
    TEXTURE_2D: 0x0DE1, TEXTURE_CUBE_MAP: 0x8513, RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401, LINEAR: 0x2601, CLAMP_TO_EDGE: 0x812F,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    RGBA8: 0x8058, SRGB8_ALPHA8: 0x8C43,
    createTexture() { return {}; },
    bindTexture() {},
    getParameter() { return null; }, activeTexture() {},
    texImage2D() { uploads += 1; },
    texParameteri() {},
    generateMipmap() {},
  };
  const cache = vm.runInContext("new Map()", context);
  let notifications = 0;
  cache._gosxGeneration = {
    disposed: false,
    onResourceReady() { notifications += 1; },
  };
  const record = loader(gl, "/late.png", cache, { uri: "/late.png", colorSpace: "srgb", view: "2d" });
  assert.equal(images.length, 1);
  const lateCallback = images[0].onload;
  cache._gosxGeneration.disposed = true;
  record.disposed = true;
  lateCallback();
  assert.equal(uploads, 1, "only the placeholder upload may touch GL");
  assert.equal(record.loaded, false);
  assert.equal(notifications, 0, "a disposed WebGL texture completion must not request another frame");
});

test("ordinary WebGL image completion notifies a live renderer generation", () => {
  const { win, context, loader } = loadInternalTextureLoader(webglChunk, "scenePBRLoadTexture");
  const images: PendingImage[] = [];
  win.Image = class {
    declare onload: () => void; declare _src: string;
    constructor() { images.push(this); }
    set src(value: string) { this._src = value; }
  };
  const gl = {
    TEXTURE_2D: 0x0DE1, TEXTURE_CUBE_MAP: 0x8513, RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401, LINEAR: 0x2601, CLAMP_TO_EDGE: 0x812F,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    RGBA8: 0x8058, SRGB8_ALPHA8: 0x8C43,
    createTexture() { return {}; },
    bindTexture() {},
    getParameter() { return null; }, activeTexture() {},
    texImage2D() {},
    texParameteri() {},
    generateMipmap() {},
  };
  let notifications = 0;
  const cache = vm.runInContext("new Map()", context);
  cache._gosxGeneration = {
    disposed: false,
    onResourceReady() { notifications += 1; },
  };
  const record = loader(gl, "/ready.png", cache, { uri: "/ready.png", colorSpace: "srgb", view: "2d" });
  images[0].onload();
  assert.equal(record.loaded, true);
  assert.equal(notifications, 1);
});

test("late ordinary WebGPU bitmap completion destroys its replacement texture", async () => {
  const { win, context, loader } = loadInternalTextureLoader(webgpuChunk, "wgpuLoadTexture");
  win.GPUTextureUsage = {
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    RENDER_ATTACHMENT: 0x10,
  };
  const images: PendingImage[] = [];
  win.Image = class {
    declare onload: () => void; declare _src: string;
    declare width: number; declare height: number;
    constructor() { images.push(this); this.width = 4; this.height = 4; }
    set src(value: string) { this._src = value; }
  };
  let resolveBitmap!: (bitmap: { close(): void }) => void;
  win.createImageBitmap = () => new Promise((resolve) => { resolveBitmap = resolve; });
  let copyCalls = 0;
  const textures: { destroyed: boolean }[] = [];
  const device = {
    queue: {
      writeTexture() {},
      copyExternalImageToTexture() { copyCalls += 1; },
    },
    createTexture() {
      const texture = {
        destroyed: false,
        createView() { return {}; },
        destroy() { texture.destroyed = true; },
      };
      textures.push(texture);
      return texture;
    },
  };
  const cache = vm.runInContext("new Map()", context);
  let notifications = 0;
  cache._gosxGeneration = {
    disposed: false,
    onResourceReady() { notifications += 1; },
  };
  const record = loader(device, "/late.png", cache, { uri: "/late.png", colorSpace: "srgb", view: "2d" });
  images[0].onload();
  assert.equal(textures.length, 2, "placeholder plus replacement");
  cache._gosxGeneration.disposed = true;
  record.disposed = true;
  resolveBitmap({ close() {} });
  await settle();
  assert.equal(textures[1].destroyed, true);
  assert.equal(copyCalls, 0);
  assert.equal(record.loaded, false);
  assert.equal(notifications, 0, "a disposed WebGPU bitmap completion must not request another frame");
});

test("specular-color and base-color WebGPU uploads decode unpremultiplied; other roles keep prior decode", async () => {
  const { win, context, loader } = loadInternalTextureLoader(webgpuChunk, "wgpuLoadTexture");
  win.GPUTextureUsage = {
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    RENDER_ATTACHMENT: 0x10,
  };
  const images: PendingImage[] = [];
  win.Image = class {
    declare onload: () => void; declare _src: string;
    declare width: number; declare height: number;
    constructor() { images.push(this); this.width = 4; this.height = 4; }
    set src(value: string) { this._src = value; }
  };
  const bitmapOptionCalls: (ImageBitmapOptions | undefined)[] = [];
  win.createImageBitmap = (image: PendingImage, options?: ImageBitmapOptions) => {
    bitmapOptionCalls.push(options);
    return Promise.resolve({ close() {} });
  };
  const copies: ImageCopy[] = [];
  const formats: GPUTextureFormat[] = [];
  win.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  const device = {
    ...makeFakeGPUDevice({}).device,
    queue: {
      submit() {},
      writeTexture() {},
      copyExternalImageToTexture(source: object, destination: GPUCopyExternalImageDestInfo, size: GPUExtent3D) {
        copies.push({ destination, size });
      },
    },
    createTexture(descriptor: GPUTextureDescriptor) {
      formats.push(descriptor.format);
      return {
        createView() { return {}; },
        destroy() {},
      };
    },
  };
  const cache = vm.runInContext("new Map()", context);
  const specRecord = loader(device, "/spec.png", cache, {
    uri: "/spec.png", role: "specular-color", colorSpace: "srgb", view: "2d",
  });
  images[0].onload();
  await settle();
  assert.equal(specRecord.loaded, true, "the specular-color texture must still load");
  // The options object is built inside the loader's vm realm, so deepEqual
  // against a host-realm literal fails on prototype mismatch. Assert the
  // primitive property instead; the exact option value is still pinned.
  assert.equal(bitmapOptionCalls[0]?.premultiplyAlpha, "none",
    "specular-color decode must request unpremultiplied pixels so RGB survives alpha=0");
  assert.equal(copies[0].destination.premultipliedAlpha, false,
    "specular-color copy must not premultiply at upload time");
  assert.equal(formats[0], "rgba8unorm",
    "the placeholder texture is still created with the unswapped format");
  assert.equal(formats[1], "rgba8unorm-srgb",
    "the uploaded replacement texture must use the srgb format");

  const baseOptionCalls: (ImageBitmapOptions | undefined)[] = [];
  win.createImageBitmap = (image: PendingImage, options?: ImageBitmapOptions) => {
    baseOptionCalls.push(options);
    return Promise.resolve({ close() {} });
  };
  const baseCopies: ImageCopy[] = [];
  device.queue.copyExternalImageToTexture = (source, destination, size) => {
    baseCopies.push({ destination, size });
  };
  const baseFormats: GPUTextureFormat[] = [];
  device.createTexture = (descriptor) => {
    baseFormats.push(descriptor.format);
    return { createView() { return {}; }, destroy() {} };
  };
  const baseRecord = loader(device, "/base.png", cache, {
    uri: "/base.png", role: "base-color", colorSpace: "linear", view: "2d",
  });
  images[1].onload();
  await settle();
  assert.equal(baseRecord.loaded, true, "the base-color texture must still load");
  assert.equal(baseOptionCalls[0]?.premultiplyAlpha, "none",
    "base-color decode must request unpremultiplied pixels so RGB survives alpha=0");
  assert.equal(baseCopies[0].destination.premultipliedAlpha, false,
    "base-color copy must not premultiply at upload time");
  assert.equal(baseFormats[0], "rgba8unorm",
    "the base-color placeholder texture keeps the linear format");
  assert.equal(baseFormats[1], "rgba8unorm",
    "the base-color uploaded replacement texture keeps the linear format");

  const intensityCopies: ImageCopy[] = [];
  device.queue.copyExternalImageToTexture = (source, destination, size) => {
    intensityCopies.push({ destination, size });
  };
  const intensityFormats: GPUTextureFormat[] = [];
  device.createTexture = (descriptor) => {
    intensityFormats.push(descriptor.format);
    return { createView() { return {}; }, destroy() {} };
  };
  const intensityRecord = loader(device, "/spec-int.png", cache, {
    uri: "/spec-int.png", role: "specular-intensity", colorSpace: "linear", view: "2d",
  });
  images[2].onload();
  await settle();
  assert.equal(intensityRecord.loaded, true, "the specular-intensity texture must still load");
  assert.equal(baseOptionCalls[1], undefined,
    "specular-intensity must keep the default decode, not the specular-color override");
  assert.equal(intensityCopies[0].destination.premultipliedAlpha, undefined,
    "specular-intensity copy must keep prior destination options");
  assert.equal(intensityFormats[1], "rgba8unorm",
    "specular-intensity linear format must be unchanged");
});

interface RendererGeneration {
  textureRefinements: Set<object>; retiredTextures: object[];
  onResourceReady(): void;
  disposed?: boolean;
}

function mipStreamHarness({ bc = true, chainMatches = true, fallbackFails = false } = {}) {
  const { win, loader } = loadInternalTextureLoader(webgpuChunk,
    "({ load: wgpuLoadTexture, refine: wgpuStartTextureRefinements, retire: wgpuReleaseRetiredTextures })");
  win.AbortController = AbortController;
  win.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  const chain = "a".repeat(64);
  const part = (width: number, levels: number, format: string, id: string | null) => ({
    width, height: width, depth: 1, layers: 1, faces: 1,
    levels: Array.from({length: levels}), layout: { webgpuFormat: format }, keyValues: { GoSXMipChain: id },
  });
  const requests: string[] = [], uploads: { label: string; levels: number }[] = [], destroyed: string[] = [];
  const cache: Map<string, object> & { _gosxGeneration?: RendererGeneration } = new Map();
  const generation: RendererGeneration = cache._gosxGeneration = {
    textureRefinements: new Set(), retiredTextures: [], onResourceReady() {},
  };
  win.__gosx_scene3d_ktx2 = {
    async load(url: string) {
      requests.push(url);
      if (url === "/tail.ktx2") return part(64, 7, "bc7-rgba-unorm", chain);
      if (url === "/head.ktx2") return part(256, 2, "bc7-rgba-unorm", chainMatches ? chain : "b".repeat(64));
      if (fallbackFails) throw new Error("fallback unavailable");
      return part(256, 9, "rgba8unorm", null);
    },
    uploadWebGPU(device: { createTexture(descriptor: { label: string }): object }, image: { levels: unknown[] }, {label}: { label: string }) {
      uploads.push({label, levels: image.levels.length});
      return device.createTexture({label});
    },
  };
  const device = {
    features: new Set(bc ? ["texture-compression-bc"] : []),
    createTexture({label}: { label: string }) { return { createView() { return {}; }, destroy() { destroyed.push(label); } }; },
    queue: { writeTexture() {} },
    pushErrorScope() {},
    popErrorScope() { return Promise.resolve(null); },
  };
  const descriptor = { uri: "/fallback.ktx2", previewURI: "/tail.ktx2", refinementURI: "/head.ktx2", colorSpace: "linear" };
  const load = () => loader.load(device, descriptor.uri, cache, descriptor);
  return { generation, requests, uploads, destroyed, load, refine: () => loader.refine(generation), retire: () => loader.retire(generation) };
}

test("WebGPU publishes one BC7 preview and replaces it with a full chain at refinement", async () => {
  const h = mipStreamHarness();
  const record = h.load();
  assert.equal(h.load(), record, "material slots share the same texture load");
  await settle(16);
  assert.deepEqual(h.requests, ["/tail.ktx2"]);
  assert.equal(record.loaded, true);
  assert.equal(record.pending, true);
  assert.equal(record.levels, 7);
  h.refine();
  await settle(16);
  assert.deepEqual(h.requests, ["/tail.ktx2", "/head.ktx2"]);
  assert.equal(record.pending, false);
  assert.deepEqual(h.uploads, [{label: "gosx.ktx2:/tail.ktx2", levels: 7}, {label: "gosx.ktx2:/head.ktx2", levels: 9}]);
  assert.ok(!h.destroyed.includes("gosx.ktx2:/tail.ktx2"), "keep the old texture through the next submit");
  h.retire();
  assert.ok(h.destroyed.includes("gosx.ktx2:/tail.ktx2"));
});

test("WebGPU rejects a mismatched refinement, retaining the preview if fallback fails", async () => {
  const h = mipStreamHarness({chainMatches: false, fallbackFails: true});
  const record = h.load();
  await settle(16);
  const coarseView = record.view;
  h.refine();
  await settle(16);
  assert.deepEqual(h.requests, ["/tail.ktx2", "/head.ktx2", "/fallback.ktx2"]);
  assert.equal(record.view, coarseView);
  assert.equal(record.pending, false);
  assert.equal(record.failed, false);
  assert.equal(record.refinementFailed, true);
});

test("WebGPU without BC only fetches the lossless texture", async () => {
  const h = mipStreamHarness({bc: false});
  assert.ok(h.load());
  await settle(16);
  assert.deepEqual(h.requests, ["/fallback.ktx2"]);
});

test("WebGPU disposal prevents a queued mip refinement from starting", async () => {
  const h = mipStreamHarness();
  const record = h.load();
  await settle(16);
  h.generation.disposed = true;
  record.mipStreamRequest.abort();
  h.refine();
  await settle(16);
  assert.deepEqual(h.requests, ["/tail.ktx2"]);
  assert.equal(h.uploads.length, 1);
});

interface GateWindow { window: GateWindow | null; __gosx_scene3d_ktx2_texture_loader?: () => void; }

test("the gate global is what sceneKTX2UploadPathReady reads", () => {
  // Pin the contract between the reader and the renderers. The reader tests
  // the global for null; the renderers assign it. Break either side and the
  // glTF variant swap silently keeps serving the PNG, with no test to see it.
  const win: GateWindow = { window: null };
  win.window = win;
  const factory = new Function("window", ktx2Source + "\nreturn window.__gosx_scene3d_ktx2;");
  const api = factory(win);
  assert.equal(api.uploadPathReady(), false, "the gate starts shut");
  win.__gosx_scene3d_ktx2_texture_loader = function () {};
  assert.equal(api.uploadPathReady(), true, "assigning the global opens the gate");
});
