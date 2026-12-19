// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { freshFeatureBundleSource } = require("./runtime-test-harness.ts");
const webgpuChunk = freshFeatureBundleSource("scene3d-webgpu");
const ktx2Source = fs.readFileSync(path.join(__dirname, "bootstrap-src", "19a-scene-ktx2.ts"), "utf8");
const basisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");

function loadKTX2() {
  const window = {};
  const factory = new Function("window", ktx2Source + "\nreturn window.__gosx_scene3d_ktx2;");
  return factory(window);
}

function loadTextureLoader() {
  const win = {
    __gosx_scene3d_api: {},
    console: { warn() {}, error() {}, log() {} },
    navigator: {},
    document: { querySelector() { return null; }, createElement() { return {}; } },
  };
  win.window = win;
  win.globalThis = win;
  const context = vm.createContext(win);
  const end = webgpuChunk.lastIndexOf("})();");
  assert.ok(end >= 0, "feature chunk must end in an IIFE");
  const instrumented = webgpuChunk.slice(0, end) +
    "window.__gosx_test_texture_loader = wgpuLoadTexture;\n" + webgpuChunk.slice(end);
  vm.runInContext(instrumented, context, { filename: "scene3d-webgpu.js" });
  return { win, context, WebGPUUint8Array: vm.runInContext("Uint8Array", context), load: win.__gosx_test_texture_loader };
}

function basisSource(id = 7, mipCount = 4, ByteArray = Uint8Array) {
  const calls = [];
  return {
    calls,
    id,
    width: 8,
    height: 8,
    mipCount,
    blocks(target) {
      calls.push(target);
      const levels = [];
      for (let i = 0; i < mipCount; i += 1) {
        const width = Math.max(1, 8 >> i);
        const height = Math.max(1, 8 >> i);
        const blockColumns = Math.ceil(width / 4);
        const blockRows = Math.ceil(height / 4);
        levels.push({ width, height, blockColumns, blockRows, bytes: new ByteArray(blockColumns * blockRows * 16) });
      }
      return { width: 8, height: 8, levels };
    },
    fallbackPNG() { throw new Error("unexpected PNG fallback"); },
  };
}

function textureDevice(features, options = {}) {
  const writes = [];
  const textures = [];
  let scope = 0;
  return {
    writes,
    textures,
    features: new Set(features),
    queue: {
      writeTexture(destination, data, layout, size) { writes.push({ destination, byteLength: data.byteLength, layout, size }); },
      copyExternalImageToTexture() {},
    },
    createTexture(descriptor) {
      const texture = {
        descriptor,
        destroyed: false,
        createView() { return { texture }; },
        destroy() { texture.destroyed = true; },
      };
      textures.push(texture);
      return texture;
    },
    pushErrorScope() {},
    popErrorScope() {
      const current = scope++;
      return Promise.resolve(options.scopeError && current === options.errorScopeIndex ? new Error("validation error") : null);
    },
  };
}

async function settle(turns = 20) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function loadBasis(load, device, source, descriptor = {}) {
  const cache = new Map();
  const raw = {
    uri: "/basis-source",
    colorSpace: "linear",
    [basisKey]: source,
    ...descriptor,
  };
  return { cache, record: load(device, raw.uri, cache, raw) };
}

test("Basis 8x8 four-mip upload uses the KTX2 uploader's physical block extents", async () => {
  const ktx2 = loadKTX2();
  const { win, load, WebGPUUint8Array } = loadTextureLoader();
  win.__gosx_scene3d_ktx2 = ktx2;
  win.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  const source = basisSource(7, 4, WebGPUUint8Array);
  const device = textureDevice(["texture-compression-bc"]);
  const { record } = loadBasis(load, device, source);
  await settle();

  assert.equal(record.loaded, true);
  assert.equal(record.basisTarget, "bc7");
  assert.equal(record.vkFormat, 145);
  assert.deepEqual(JSON.parse(JSON.stringify(device.writes.slice(1).map((write) => write.size))), [
    { width: 8, height: 8, depthOrArrayLayers: 1 },
    { width: 4, height: 4, depthOrArrayLayers: 1 },
    { width: 4, height: 4, depthOrArrayLayers: 1 },
    { width: 4, height: 4, depthOrArrayLayers: 1 },
  ]);
  assert.deepEqual(device.writes.slice(1).map((write) => write.layout.bytesPerRow), [32, 16, 16, 16]);
  assert.deepEqual(source.calls, ["bc7"]);
});

test("the KTX2 WebGPU uploader destroys textures after a synchronous copy failure", () => {
  const ktx2 = loadKTX2();
  let destroyed = false;
  const image = {
    vkFormat: 145,
    layout: ktx2.formatInfo(145),
    width: 8,
    height: 8,
    depth: 1,
    layers: 1,
    faces: 1,
    levels: [{
      width: 8,
      height: 8,
      blockColumns: 2,
      blockRows: 2,
      bytes: new Uint8Array(64),
    }],
    keyValues: {},
  };
  const device = {
    createTexture() { return { destroy() { destroyed = true; } }; },
    queue: { writeTexture() { throw new Error("copy rejected"); } },
  };
  assert.throws(() => ktx2.uploadWebGPU(device, image), /copy rejected/);
  assert.equal(destroyed, true);
});

test("Basis selects only actually enabled features and uses ASTC when BC is absent", async () => {
  const { win, load, WebGPUUint8Array } = loadTextureLoader();
  win.__gosx_scene3d_ktx2 = loadKTX2();
  win.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  const source = basisSource(7, 4, WebGPUUint8Array);
  const device = textureDevice(["texture-compression-astc"]);
  const { record } = loadBasis(load, device, source, { requestedFeatures: ["texture-compression-bc"] });
  await settle();

  assert.equal(record.loaded, true);
  assert.equal(record.basisTarget, "astc4x4");
  assert.equal(record.vkFormat, 157);
  assert.deepEqual(source.calls, ["astc4x4"]);
});

test("Basis cache identity separates color space and enabled target", async () => {
  const { win, load, WebGPUUint8Array } = loadTextureLoader();
  win.__gosx_scene3d_ktx2 = loadKTX2();
  win.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  const source = basisSource(42, 1, WebGPUUint8Array);
  const cache = new Map();
  const device = textureDevice(["texture-compression-bc"]);
  const make = (colorSpace) => load(device, "/same-basis", cache, {
    uri: "/same-basis", colorSpace, [basisKey]: source,
  });
  const linear = make("linear");
  const srgb = make("srgb");
  assert.notEqual(linear, srgb, "linear and sRGB representations must not alias in one context cache");
  await settle();
  assert.equal(linear.vkFormat, 145);
  assert.equal(srgb.vkFormat, 146);
  assert.equal(linear.colorSpace, "linear");
  assert.equal(srgb.colorSpace, "srgb");

  const astc = load(textureDevice(["texture-compression-astc"]), "/same-basis", cache, {
    uri: "/same-basis", colorSpace: "linear", [basisKey]: source,
  });
  assert.notEqual(astc, linear, "the selected target is part of the cache identity");
});

test("validation-scope upload failure destroys the partial texture and calls PNG fallback once", async () => {
  const { win, load, WebGPUUint8Array } = loadTextureLoader();
  win.__gosx_scene3d_ktx2 = loadKTX2();
  win.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  win.Blob = Blob;
  const objectURLs = [];
  win.URL = { createObjectURL() { objectURLs.push("blob:basis-fallback"); return "blob:basis-fallback"; } };
  const images = [];
  win.Image = class {
    constructor() { this.width = 1; this.height = 1; images.push(this); }
    set src(value) { this._src = value; }
  };
  win.createImageBitmap = () => Promise.resolve({ close() {} });

  const source = basisSource(91, 1, WebGPUUint8Array);
  let fallbackCalls = 0;
  source.blocks = function(target) {
    this.calls.push(target);
    return { width: 8, height: 8, levels: [{ width: 8, height: 8, blockColumns: 2, blockRows: 2, bytes: new WebGPUUint8Array(64) }] };
  };
  source.fallbackPNG = async () => { fallbackCalls += 1; return new ArrayBuffer(8); };
  const device = textureDevice(["texture-compression-bc"], { scopeError: true, errorScopeIndex: 0 });
  const { record } = loadBasis(load, device, source);
  await settle();

  assert.equal(device.textures[1].destroyed, true, "the validation-error texture is rolled back");
  assert.equal(fallbackCalls, 1, "fallbackPNG is evaluated exactly once");
  assert.equal(objectURLs.length, 1);
  assert.equal(images.length, 1, "the generated PNG takes the regular Image upload path");
  assert.equal(images[0]._src, "blob:basis-fallback");
  images[0].onload();
  await settle();
  assert.equal(record.loaded, true, "the PNG fallback can publish the texture");
  assert.equal(record.basisFallbackAttempted, true);
});

// Cache key source and color separation are covered above; an unsupported device
// must still call the portable fallback once without trying a compressed target.
test("an unsupported Basis device uses a single fallbackPNG attempt", async () => {
  const { win, load, WebGPUUint8Array } = loadTextureLoader();
  win.__gosx_scene3d_ktx2 = loadKTX2();
  win.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  const source = basisSource(92, 1, WebGPUUint8Array);
  let fallbackCalls = 0;
  source.fallbackPNG = async () => { fallbackCalls += 1; throw new Error("no png bytes"); };
  const device = textureDevice([]);
  const { record } = loadBasis(load, device, source);
  await settle();
  assert.deepEqual(source.calls, []);
  assert.equal(fallbackCalls, 1);
  assert.equal(record.failed, true);
  assert.equal(record.loaded, false);
});