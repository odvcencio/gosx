// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const here = path.dirname(fileURLToPath(import.meta.url));
const basisSource = fs.readFileSync(path.join(here, "../runtime/scene3d/gltf-basis.ts"), "utf8");
const codecsSource = fs.readFileSync(path.join(here, "../runtime/scene3d/gltf-codecs.ts"), "utf8");
const transpile = (source: string) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function environment() {
  const state = { allocations: 0, opened: 0, closed: 0, deleted: 0, transcodes: 0, badSizeLevel: -1, badDimensionLevel: -1, formats: [] as number[] };
  const Uint8ArraySpy = new Proxy(Uint8Array, {
    construct(target, args: ConstructorParameters<typeof Uint8Array>) {
      state.allocations++;
      return Reflect.construct(target, args);
    },
  });
  class MockKTX2File {
    constructor(_input: Uint8Array) { state.opened++; }
    isValid() { return true; }
    getWidth() { return 8; }
    getHeight() { return 8; }
    getLayers() { return 1; }
    getFaces() { return 1; }
    getLevels() { return 4; }
    getImageLevelInfo(level: number) {
      const size = Math.max(1, 8 >> level);
      return { width: level === state.badDimensionLevel ? size + 1 : size, height: size };
    }
    startTranscoding() { return true; }
    getImageTranscodedSizeInBytes(level: number, _layer: number, _face: number, format: number) {
      if (format === 13) return (8 >> level) * (8 >> level) * 4;
      const width = Math.max(1, 8 >> level), height = Math.max(1, 8 >> level);
      const size = Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
      return level === state.badSizeLevel ? size - 16 : size;
    }
    transcodeImage(output: Uint8Array, _level: number, _layer: number, _face: number, _format: number) {
      state.transcodes++;
      state.formats.push(_format);
      output.fill(0xa5);
      return true;
    }
    close() { state.closed++; }
    delete() { state.deleted++; }
  }
  class FakeCanvas {
    width: number;
    height: number;
    constructor(width: number, height: number) { this.width = width; this.height = height; }
    getContext() {
      return {
        createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
        putImageData() {},
      };
    }
    async convertToBlob() { return { arrayBuffer: async () => new ArrayBuffer(8) }; }
  }
  const sandbox: any = {
    Uint8Array: Uint8ArraySpy, Uint8ClampedArray, ArrayBuffer, Number, Math, Object, Array, String, Boolean, Error,
    Map, Symbol, Promise, OffscreenCanvas: FakeCanvas,
    gltfBasisTestState: state,
    BASIS: undefined,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(`const state = globalThis.gltfBasisTestState; globalThis.__module = { KTX2File: ${MockKTX2File.toString()}, cTFBC7: 6, cTFASTC_4x4: 10, cTFETC2_RGBA: 1, cTFRGBA32: 13 }`, context);
  vm.runInContext(`globalThis.gltfExtension = (owner, name) => owner?.extensions?.[name];
    globalThis.gltfThrowIfAborted = () => {};
    globalThis.gltfAwaitVariant = (promise) => promise;
    globalThis.gltfFetchModelResource = async () => { throw new Error('unexpected fetch'); };
    globalThis.gltfResolveBufferView = (doc, binaryBuffer, index) => {
      const view = doc.bufferViews[index];
      if (!view) throw new Error('missing buffer view');
      const source = Array.isArray(binaryBuffer) ? binaryBuffer[view.buffer] : binaryBuffer;
      const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
      const offset = view.byteOffset || 0;
      return { bytes, offset, byteLength: view.byteLength };
    };`, context);
  vm.runInContext(transpile(basisSource), context);
  vm.runInContext(transpile(codecsSource), context);
  return { context, state };
}

function input(context: vm.Context) {
  (context as any).__input = new Uint8Array([1, 2, 3, 4]);
}

test("Basis source transcodes all 8x8 mip payloads as 16-byte alpha-preserving blocks", () => {
  const { context, state } = environment();
  input(context);
  vm.runInContext(`globalThis.__source = gltfCreateBasisSource(__module, __input, 7)`, context);
  const result = vm.runInContext(`__source.blocks('bc7')`, context);
  assert.deepEqual(Array.from(result.levels, (level: any) => level.bytes.byteLength), [64, 16, 16, 16]);
  assert.deepEqual(Array.from(result.levels, (level: any) => [level.width, level.height, level.blockColumns, level.blockRows]), [
    [8, 8, 2, 2], [4, 4, 1, 1], [2, 2, 1, 1], [1, 1, 1, 1],
  ]);
  assert.ok(result.levels.every((level: any) => level.bytes[15] === 0xa5 && level.bytes[level.bytes.length - 1] === 0xa5));
  assert.deepEqual(Array.from(state.formats), [6, 6, 6, 6]);
  assert.equal(result.width, 8);
  assert.equal(result.height, 8);
  assert.equal(result.levels, vm.runInContext(`__source.blocks('bc7').levels`, context));
  assert.equal(state.transcodes, 4);
  vm.runInContext(`__source.blocks('astc4x4'); __source.blocks('etc2rgba')`, context);
  assert.deepEqual(Array.from(state.formats.slice(4)), [10, 10, 10, 10, 1, 1, 1, 1]);
});

test("Basis validates every mip size before allocation, evicts failures, and cleans native files", () => {
  const { context, state } = environment();
  input(context);
  vm.runInContext(`globalThis.__source = gltfCreateBasisSource(__module, __input, 3)`, context);
  state.badSizeLevel = 2;
  state.allocations = 0;
  assert.throws(() => vm.runInContext(`__source.blocks('astc4x4')`, context), /compressed mip size/);
  assert.equal(state.allocations, 0, "malformed mip sizes must fail before allocating output levels");
  assert.equal(state.transcodes, 0);
  assert.equal(state.opened, state.closed);
  assert.equal(state.opened, state.deleted);
  state.badSizeLevel = -1;
  state.badDimensionLevel = 1;
  assert.throws(() => vm.runInContext(`__source.blocks('astc4x4')`, context), /mip dimensions/);
  assert.equal(state.allocations, 0, "malformed mip dimensions must fail before allocating output levels");
  assert.equal(state.opened, state.closed);
  assert.equal(state.opened, state.deleted);
  state.badDimensionLevel = -1;
  const first = vm.runInContext(`__source.blocks('astc4x4')`, context);
  const second = vm.runInContext(`__source.blocks('astc4x4')`, context);
  assert.equal(first, second, "successful chains are cached lazily per target");
  assert.equal(state.opened, state.closed);
  assert.equal(state.opened, state.deleted);
});

test("Basis rejects unsupported targets and incompatible transcoder constants", () => {
  const { context } = environment();
  input(context);
  vm.runInContext(`globalThis.__source = gltfCreateBasisSource(__module, __input, 0)`, context);
  assert.throws(() => vm.runInContext(`__source.blocks('rgba32')`, context), /Unsupported Basis target/);
  (context as any).__badModule = { KTX2File: (context as any).__module.KTX2File, cTFBC7: 5 };
  assert.throws(() => vm.runInContext(`gltfDecodeBasisBlocks(__badModule, __input, 'bc7')`, context), /Incompatible Basis transcoder format/);
});

test("duplicate Basis texture references reuse one source and retain the legacy RGBA decoder", async () => {
  const { context, state } = environment();
  input(context);
  const doc = {
    asset: { version: "2.0" },
    images: [{ bufferView: 0 }],
    bufferViews: [{ buffer: 0, byteLength: 4 }],
    buffers: [{ byteLength: 4 }],
    textures: [
      { extensions: { KHR_texture_basisu: { source: 0 } } },
      { extensions: { KHR_texture_basisu: { source: 0 } } },
    ],
  };
  (context as any).__doc = { json: doc, binaryBuffer: new Uint8Array([1, 2, 3, 4]).buffer };
  await vm.runInContext(`gltfPrepareCodecs(__doc, 'https://example.test/model.gltf', { basis: () => __module }, null)`, context);
  assert.equal(doc.textures[0].source, doc.textures[1].source);
  assert.equal(doc.images.length, 2);
  const key = Symbol.for("gosx.scene3d.gltf.basis.v1");
  assert.equal(typeof (doc.images[0] as any)[key].blocks, "function");
  const rgba = vm.runInContext(`gltfDecodeBasisImage(__module, __input)`, context);
  assert.equal(rgba.width, 8);
  assert.equal(rgba.height, 8);
  assert.equal(rgba.rgba.byteLength, 8 * 8 * 4);
  assert.equal(state.formats[state.formats.length - 1], 13);
  assert.equal(state.opened, state.closed);
  assert.equal(state.opened, state.deleted);
});

// This test also exercises helper integration without requiring a real WASM
// download; the production KTX2File lifecycle is observed by the mock above.
assert.ok(basisSource.length > 0 && codecsSource.length > 0);
