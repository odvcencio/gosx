// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { freshFeatureBundleSource } = require("./runtime-test-harness.ts");
const webglChunk = freshFeatureBundleSource("scene3d-webgl");
const basisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");

function makeWindow() {
  const win = {
    __gosx_scene3d_api: {},
    __gosx_scene3d_webgpu_probe() { return { adapter: false, device: null, ready: true }; },
    console: { warn() {}, error() {}, log() {} },
    navigator: {},
    document: { querySelector() { return null; }, createElement() { return { style: {}, dataset: {} }; }, head: null },
  };
  win.window = win;
  win.globalThis = win;
  return win;
}

function loadTextureLoader() {
  const win = makeWindow();
  const context = vm.createContext(win);
  const marker = "})();";
  const end = webglChunk.lastIndexOf(marker);
  assert.ok(end >= 0);
  const instrumented = webglChunk.slice(0, end) +
    "window.__gosx_test_texture_loader = scenePBRLoadTexture;\n" + webglChunk.slice(end);
  vm.runInContext(instrumented, context, { filename: "scene3d-webgl-basis-test.js" });
  return { win, context, loader: win.__gosx_test_texture_loader };
}

function makeBasisSource(id = 1, width = 8, height = 8, mipCount = 4, options = {}) {
  const blockCalls = [];
  return {
    id,
    width,
    height,
    mipCount,
    blockCalls,
    blocks(target) {
      blockCalls.push(target);
      if (options.failTarget === target) throw new Error("transcode failed for " + target);
      const levels = Array.from({ length: mipCount }, (_unused, index) => {
        const levelWidth = Math.max(1, Math.floor(width / Math.pow(2, index)));
        const levelHeight = Math.max(1, Math.floor(height / Math.pow(2, index)));
        const blockColumns = Math.ceil(levelWidth / 4);
        const blockRows = Math.ceil(levelHeight / 4);
        return {
          width: levelWidth,
          height: levelHeight,
          blockColumns,
          blockRows,
          bytes: new Uint8Array(blockColumns * blockRows * 16),
        };
      });
      return { width, height, levels };
    },
    fallbackPNG() {
      options.fallbackCalls = (options.fallbackCalls || 0) + 1;
      return Promise.resolve(new ArrayBuffer(4));
    },
    options,
  };
}

function makeGL(supported = ["EXT_texture_compression_bptc", "WEBGL_compressed_texture_astc", "WEBGL_compressed_texture_etc"]) {
  let nextTexture = 1;
  let bound2D = null;
  const calls = { extensions: [], deleted: [], compressed: [], parameters: [], image: [] };
  const gl = {
    TEXTURE_2D: 0x0DE1,
    TEXTURE_CUBE_MAP: 0x8513,
    TEXTURE_BINDING_2D: 0x8069,
    TEXTURE_BINDING_CUBE_MAP: 0x8514,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MAX_LEVEL: 0x813D,
    TEXTURE0: 0x84C0,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    RGBA8: 0x8058,
    SRGB8_ALPHA8: 0x8C43,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812F,
    REPEAT: 0x2901,
    createTexture() { return { textureID: nextTexture++ }; },
    deleteTexture(texture) { calls.deleted.push(texture); },
    getExtension(name) {
      calls.extensions.push(name);
      return supported.includes(name) ? { name } : null;
    },
    getParameter(name) {
      if (name === this.TEXTURE_BINDING_2D) return bound2D;
      if (name === this.TEXTURE_BINDING_CUBE_MAP) return null;
      return null;
    },
    bindTexture(target, texture) { if (target === this.TEXTURE_2D) bound2D = texture; },
    texImage2D(...args) { calls.image.push(args); },
    compressedTexImage2D(target, level, internalFormat, width, height, border, bytes) {
      calls.compressed.push({ target, level, internalFormat, width, height, bytes });
    },
    texParameteri(target, name, value) { calls.parameters.push({ target, name, value }); },
    generateMipmap() { throw new Error("compressed texture must not generate mipmaps"); },
  };
  calls.bound = () => bound2D;
  return { gl, calls };
}

function installKTX2(win, options = {}) {
  const uploads = [];
  win.__gosx_scene3d_ktx2 = {
    formatInfo(vkFormat) {
      return { webglInternalFormat: vkFormat, webglExtension: "", compressed: true };
    },
    uploadWebGL2(gl, image, uploadOptions) {
      uploads.push({ image, texture: uploadOptions.texture });
      gl.bindTexture(gl.TEXTURE_2D, uploadOptions.texture);
      if (options.upload) return options.upload(gl, image, uploadOptions);
      for (let index = 0; index < image.levels.length; index += 1) {
        const level = image.levels[index];
        gl.compressedTexImage2D(gl.TEXTURE_2D, index, image.layout.webglInternalFormat,
          level.width, level.height, 0, level.bytes);
      }
      return uploadOptions.texture;
    },
  };
  return uploads;
}

function loadBasis(loader, gl, cache, source, colorSpace = "linear", uri = "/basis-image.bin") {
  return loader(gl, uri, cache, {
    uri,
    role: "base-color",
    colorSpace,
    view: "2d",
    [basisKey]: source,
  });
}

test("WebGL2 Basis upload retains 8x8 four-mip logical dimensions and sampler state", () => {
  const { win, context, loader } = loadTextureLoader();
  const uploads = installKTX2(win);
  const { gl, calls } = makeGL();
  const previousBinding = { materialTexture: true };
  gl.bindTexture(gl.TEXTURE_2D, previousBinding);
  const cache = vm.runInContext("new Map()", context);
  const source = makeBasisSource();
  const record = loadBasis(loader, gl, cache, source, "srgb");

  assert.equal(record.loaded, true);
  assert.equal(record.failed, false);
  assert.equal(record.basis, true);
  assert.equal(record.basisTarget, "bc7");
  assert.equal(record.vkFormat, 146);
  assert.equal(record.width, 8);
  assert.equal(record.height, 8);
  assert.deepEqual(Array.from(uploads[0].image.levels, level => [level.width, level.height]), [[8, 8], [4, 4], [2, 2], [1, 1]]);
  assert.deepEqual(calls.compressed.map(level => [level.width, level.height]), [[8, 8], [4, 4], [2, 2], [1, 1]]);
  assert.equal(calls.bound(), previousBinding, "the material's GL binding must be restored after placeholder and block uploads");
  assert.ok(calls.parameters.some(parameter => parameter.name === gl.TEXTURE_WRAP_S && parameter.value === record.descriptor.wrapS));
  assert.ok(calls.parameters.some(parameter => parameter.name === gl.TEXTURE_WRAP_T && parameter.value === record.descriptor.wrapT));
  assert.equal(calls.parameters.filter(parameter => parameter.name === gl.TEXTURE_MIN_FILTER).at(-1)?.value, gl.LINEAR_MIPMAP_LINEAR);
  assert.equal(calls.compressed.length, 4);
  assert.equal(source.blockCalls[0], "bc7");
  assert.equal(calls.deleted.length, 1, "the placeholder texture is retired only after a successful upload");
});

test("Basis extension negotiation is cached per context and contexts keep their own target identity", () => {
  const { win, context, loader } = loadTextureLoader();
  const uploads = installKTX2(win);
  const { gl: firstGL, calls: firstCalls } = makeGL(["EXT_texture_compression_bptc"]);
  const { gl: secondGL, calls: secondCalls } = makeGL(["WEBGL_compressed_texture_astc", "WEBGL_compressed_texture_etc"]);
  const cache = vm.runInContext("new Map()", context);
  const source = makeBasisSource(77);
  const first = loadBasis(loader, firstGL, cache, source, "linear", "/same.bin");
  const second = loadBasis(loader, secondGL, cache, source, "linear", "/same.bin");

  assert.notEqual(first, second, "a context with a different supported target set must not reuse another context's record");
  assert.equal(first.basisTarget, "bc7");
  assert.equal(first.vkFormat, 145);
  assert.equal(second.basisTarget, "astc4x4");
  assert.equal(second.vkFormat, 157);
  assert.deepEqual(firstCalls.extensions, ["EXT_texture_compression_bptc", "WEBGL_compressed_texture_astc", "WEBGL_compressed_texture_etc"]);
  assert.deepEqual(secondCalls.extensions, ["EXT_texture_compression_bptc", "WEBGL_compressed_texture_astc", "WEBGL_compressed_texture_etc"]);
  assert.deepEqual(uploads.map(upload => upload.image.vkFormat), [145, 157]);
});

test("Basis linear and sRGB data from one source use distinct cache entries and Vulkan formats", () => {
  const { win, context, loader } = loadTextureLoader();
  const uploads = installKTX2(win);
  const { gl } = makeGL(["EXT_texture_compression_bptc"]);
  const cache = vm.runInContext("new Map()", context);
  const source = makeBasisSource(88);
  const linear = loadBasis(loader, gl, cache, source, "linear", "/same.bin");
  const srgb = loadBasis(loader, gl, cache, source, "srgb", "/same.bin");

  assert.notEqual(linear, srgb);
  assert.equal(linear.vkFormat, 145);
  assert.equal(srgb.vkFormat, 146);
  assert.equal(linear.descriptor.colorSpace, "linear");
  assert.equal(srgb.descriptor.colorSpace, "srgb");
  assert.equal(uploads.length, 2);
});

test("a failed target is rolled back before trying the next format", () => {
  const { win, context, loader } = loadTextureLoader();
  const uploads = installKTX2(win, {
    upload(_gl, image, _options) {
      if (image.vkFormat === 145) throw new Error("simulated BC7 upload failure");
    },
  });
  const { gl, calls } = makeGL(["EXT_texture_compression_bptc", "WEBGL_compressed_texture_astc"]);
  const cache = vm.runInContext("new Map()", context);
  const source = makeBasisSource(99);
  const record = loadBasis(loader, gl, cache, source);

  assert.equal(record.loaded, true);
  assert.equal(record.failed, false);
  assert.equal(record.basisTarget, "astc4x4");
  assert.equal(record.vkFormat, 157);
  assert.equal(uploads.length, 2);
  assert.notEqual(uploads[0].texture, record.texture, "the failed candidate must never become the published record texture");
  assert.equal(uploads[1].texture, record.texture, "only the fully uploaded fallback target is published");
  assert.equal(calls.deleted.length, 2, "failed candidate and old placeholder are both deleted after replacement succeeds");
  assert.deepEqual(source.blockCalls, ["bc7", "astc4x4"]);
});

test("an incomplete Basis mip chain uses a non-mipmapped sampler", () => {
  const { win, context, loader } = loadTextureLoader();
  installKTX2(win);
  const { gl, calls } = makeGL(["EXT_texture_compression_bptc"]);
  const cache = vm.runInContext("new Map()", context);
  const record = loadBasis(loader, gl, cache, makeBasisSource(90, 8, 8, 2));

  assert.equal(record.loaded, true);
  assert.equal(record.levels, 2);
  assert.equal(calls.parameters.filter(parameter => parameter.name === gl.TEXTURE_MIN_FILTER).at(-1)?.value, gl.LINEAR);
  assert.equal(calls.compressed.length, 2);
});

test("unsupported Basis targets use exactly one PNG fallback", async () => {
  const { win, context, loader } = loadTextureLoader();
  const uploads = installKTX2(win);
  const { gl, calls } = makeGL([]);
  gl.generateMipmap = function() {};
  const images = [];
  win.Image = class {
    constructor() { images.push(this); }
    set src(value) { this._src = value; }
  };
  win.Blob = Blob;
  let objectURL = 0;
  win.URL = {
    createObjectURL() { objectURL += 1; return "blob:basis-" + objectURL; },
    revokeObjectURL() {},
  };
  const cache = vm.runInContext("new Map()", context);
  const source = makeBasisSource(101, 8, 8, 4);
  const record = loadBasis(loader, gl, cache, source);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(images.length, 1, "fallback bytes should create one PNG image");
  images[0].width = 8;
  images[0].height = 8;
  images[0].onload();
  assert.equal(record.loaded, true);
  assert.equal(record.basisFallback, true);
  assert.equal(source.options.fallbackCalls, 1);
  assert.equal(uploads.length, 0, "no unsupported compressed target should reach the uploader");
  assert.equal(calls.image.filter(args => args.length === 6 && args[5] === images[0]).length, 1, "the PNG path uploads once after decode");
  assert.equal(record.failed, false);
});

test("retrying a failed WebGL2 Basis texture allows one new PNG fallback", async () => {
  const { win, context, loader } = loadTextureLoader();
  installKTX2(win);
  const { gl } = makeGL([]);
  gl.generateMipmap = function() {};
  const cache = vm.runInContext("new Map()", context);
  const source = makeBasisSource(102);
  const images = [];
  win.Image = class { constructor() { images.push(this); } };
  win.Blob = Blob;
  win.URL = { createObjectURL() { return "blob:basis"; }, revokeObjectURL() {} };
  const record = loadBasis(loader, gl, cache, source);
  await new Promise(resolve => setImmediate(resolve));
  images[0].onerror();
  assert.equal(record.failed, true);
  assert.equal(loadBasis(loader, gl, cache, source), record);
  assert.equal(source.options.fallbackCalls, 1);
  const retry = () => loader(gl, record.src, cache, record.descriptor, "base-color", "linear", true);
  assert.equal(retry(), record);
  assert.equal(retry(), record);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(source.options.fallbackCalls, 2);
  assert.equal(images.length, 2);
  images[1].width = images[1].height = 8;
  images[1].onload();
  assert.equal(record.loaded, true);
  assert.equal(record.failed, false);
});
