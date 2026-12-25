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
const math = fs.readFileSync(path.join(here, "bootstrap-src", "11-scene-math.ts"), "utf8");
const { readSceneGLTFSource } = require("./scene3d-test-source.ts");
const loaderSource = ts.transpileModule(readSceneGLTFSource(), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const codecsSource = fs.readFileSync(path.join(here, "../runtime/scene3d/gltf-codecs.ts"), "utf8");
const codecs = ts.transpileModule(codecsSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function environment() {
  const scripts: Array<{ src: string; nonce: string; crossOrigin: string; referrerPolicy: string; remove(): void; onload: (() => void) | null; onerror: (() => void) | null }> = [];
  const baseURI = "https://example.test/app/";
  const doc = {
    baseURI,
    head: { appendChild(script: any) { scripts.push(script); queueMicrotask(() => script.onload?.()); },
      removeChild(script: { remove(): void }) { script.remove(); } },
    createElement(tag: string) {
      if (tag === "script") return { src: "", nonce: "", onload: null, onerror: null,
        parentNode: doc.head, setAttribute() {}, remove() { removed++; } };
      return { width: 1, height: 1, getContext: () => null };
    },
  };
  let removed = 0;
  const sandbox: any = {
    console: { warn() {}, error() {}, log() {} }, Math, JSON, Number, Object, Array, String, Boolean, isFinite,
    Float32Array, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, ArrayBuffer, DataView, TextDecoder,
    Error, URL, Blob: class {}, document: doc, location: { origin: "https://example.test", href: baseURI },
    fetch: async () => { throw new Error("unexpected fetch"); }, setTimeout, clearTimeout, queueMicrotask,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.URL = URL;
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(here, "../runtime/host/host-compat.js"), "utf8"), context);
  vm.runInContext(math, context);
  vm.runInContext(loaderSource, context);
  vm.runInContext(codecs, context);
  return { context, scripts, removed: () => removed };
}

function plainDoc(): {
  extensionsRequired?: string[];
  meshes: { primitives: { attributes: { POSITION: number }; extensions?: Record<string, unknown> }[] }[];
  buffers: { byteLength: number; uri?: string }[];
  [key: string]: unknown;
} {
  return { asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }], bufferViews: [{ buffer: 0, byteLength: 36 }], buffers: [{ byteLength: 36 }] };
}

function parsed(document: any) {
  return { json: document, binaryBuffer: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer };
}

test("codec-free optional compressed inputs degrade while required inputs explain configuration", async () => {
  const { context } = environment();
  const optional = plainDoc();
  optional.meshes[0].primitives[0].extensions = { KHR_draco_mesh_compression: { bufferView: 0, attributes: {} } };
  await vm.runInContext(`gltfPrepareCodecs(__doc, 'https://example.test/model.gltf', undefined, null)`, Object.assign(context, { __doc: parsed(optional) }));
  assert.equal(optional.meshes[0].primitives[0].extensions.KHR_draco_mesh_compression, undefined);
  const required = plainDoc();
  required.extensionsRequired = ["KHR_draco_mesh_compression"];
  required.meshes[0].primitives[0].extensions = { KHR_draco_mesh_compression: { bufferView: 0, attributes: {} } };
  await assert.rejects(vm.runInContext(`gltfPrepareCodecs(__doc, 'https://example.test/model.gltf', undefined, null)`, Object.assign(context, { __doc: parsed(required) })), /Configure a Draco decoder.*asynchronous loader/);
});

test("missing required Basis codec is actionable; optional Basis texture is retained", async () => {
  const { context } = environment();
  const doc: any = { asset: { version: "2.0" }, images: [{ uri: "texture.ktx2" }], textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }] };
  await vm.runInContext(`gltfPrepareCodecs(__doc, 'https://example.test/model.gltf', undefined, null)`, Object.assign(context, { __doc: parsed(doc) }));
  assert.ok(doc.textures[0].extensions.KHR_texture_basisu);
  doc.extensionsRequired = ["KHR_texture_basisu"];
  await assert.rejects(vm.runInContext(`gltfPrepareCodecs(__doc, 'https://example.test/model.gltf', undefined, null)`, Object.assign(context, { __doc: parsed(doc) })), /KHR_texture_basisu requires a configured Basis decoder/);
});

test("plain model takes the real asynchronous loader path without a codec", async () => {
  const { context } = environment();
  const doc = plainDoc();
  Object.assign(doc.buffers[0]!, { uri: 'points.bin' });
  context.fetch = async (url: string) => ({ ok: true, status: 200, json: async () => doc,
    arrayBuffer: async () => {
      assert.equal(url, 'https://example.test/points.bin');
      return parsed(doc).binaryBuffer;
    } });
  const result = await vm.runInContext(`sceneLoadGLTFModel('https://example.test/model.gltf', null)`, context);
  assert.equal(result.objects.length, 1);
});

test("same configured factory initializes lazily once and concurrent codec requests share it", async () => {
  const { context } = environment();
  context.__gate = null;
  context.__config = { draco: () => { context.__calls = (context.__calls || 0) + 1; return new Promise(resolve => { context.__gate = resolve; }); } };
  const first = vm.runInContext(`gltfCodec(__config, 'draco', null)`, context);
  const second = vm.runInContext(`gltfCodec(__config, 'draco', null)`, context);
  assert.equal(context.__calls, 1);
  context.__gate({ ready: true });
  assert.equal((await first).ready, true);
  assert.equal((await second).ready, true);
});

test("script codec setup cleans up after success, factory failure, and load failure", async () => {
  const { context, scripts, removed } = environment();
  context.DracoDecoderModule = async ({ locateFile }: { locateFile: (file: string) => string }) => {
    assert.equal(locateFile("draco_decoder_gltf.wasm"), "https://example.test/codecs/draco_decoder.wasm");
    assert.equal(locateFile("draco_decoder.wasm"), "https://example.test/codecs/draco_decoder.wasm");
    return { ready: true };
  };
  context.__config = { baseURL: "https://example.test/codecs", nonce: "codec-test" };
  assert.equal((await vm.runInContext(`gltfInstantiateCodec(__config, 'draco')`, context)).ready, true);
  assert.equal(scripts[0].src, "https://example.test/codecs/draco_wasm_wrapper.js");
  assert.equal(scripts[0].nonce, "codec-test");
  assert.equal(scripts[0].crossOrigin, "anonymous");
  assert.equal(scripts[0].referrerPolicy, "no-referrer");
  assert.equal(scripts[0].onload, null);
  assert.equal(scripts[0].onerror, null);
  assert.equal(removed(), 1);
  context.DracoDecoderModule = async () => { throw new Error("factory failed"); };
  await assert.rejects(vm.runInContext(`gltfInstantiateCodec(__config, 'draco')`, context), /factory failed/);
  assert.equal(removed(), 2);
  context.document.head.appendChild = (script: any) => { scripts.push(script); queueMicrotask(() => script.onerror?.()); };
  await assert.rejects(vm.runInContext(`gltfInstantiateCodec(__config, 'draco')`, context), /Could not load draco_wasm_wrapper.js/);
  assert.equal(removed(), 3);
});

test("malformed codec references and invalid document types fail through production APIs", async () => {
  const { context } = environment();
  const doc: any = { asset: { version: "2.0" }, images: [], textures: [{ extensions: { KHR_texture_basisu: { source: "0" } } }] };
  await assert.rejects(vm.runInContext(`gltfPrepareCodecs(__doc, 'https://example.test/model.gltf', { basis: () => ({}) }, null)`, Object.assign(context, { __doc: parsed(doc) })), /references a missing image/);
  assert.throws(() => vm.runInContext(`gltfReadAccessor({accessors:[]}, 0, null)`, context), /accessor 0 is unavailable/);
  await assert.rejects(vm.runInContext(`gltfPrepareCodecs(null, 'https://example.test/model.gltf', undefined, null)`, context));
});

test("failed codec factory initialization is evicted so a later call retries", async () => {
  const { context } = environment();
  context.__calls = 0;
  context.__config = { draco: () => { context.__calls++; if (context.__calls === 1) throw new Error("retry me"); return { ok: true }; } };
  await assert.rejects(vm.runInContext(`gltfCodec(__config, 'draco', null)`, context), /retry me/);
  assert.equal((await vm.runInContext(`gltfCodec(__config, 'draco', null)`, context)).ok, true);
  assert.equal(context.__calls, 2);
});

// Keep the sibling codec source explicitly loaded to ensure the production
// codec implementation being exercised is the checked-in runtime module.
assert.ok(codecsSource.length > 0);
