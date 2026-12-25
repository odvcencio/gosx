// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const here = path.dirname(fileURLToPath(import.meta.url));
const sceneMathSource = fs.readFileSync(path.join(here, "bootstrap-src", "11-scene-math.ts"), "utf8");
const { readSceneGLTFSource } = require("./scene3d-test-source.ts");
const gltfSource = readSceneGLTFSource();
const gltf = ts.transpileModule(gltfSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

class FakeBlob {
  parts: unknown[];
  type: string;
  constructor(parts: unknown[], options?: { type?: string }) {
    this.parts = parts;
    this.type = options?.type || "";
  }
}

function materialExtractor() {
  const urls: string[] = [];
  const urlAPI = new Proxy(URL, {});
  urlAPI.createObjectURL = (blob: Blob) => {
    assert.equal(blob.type, "image/png");
    const url = "blob:basis-fallback-" + urls.length;
    urls.push(url);
    return url;
  };
  const window = { location: { href: "https://example.test/" } };
  const console = { warn: () => {}, error: () => {}, log: () => {} };
  const factory = new Function("window", "loadManifest", "console", "URL", "fetch", "Blob",
    sceneMathSource + "\n" + gltf + "\nreturn { gltfExtractMaterial };");
  return { extract: factory(window, () => null, console, urlAPI, async () => {}, FakeBlob).gltfExtractMaterial, urls };
}

function basisSource(id: string) {
  return {
    id,
    width: 4,
    height: 4,
    mipCount: 1,
    blocks: () => ({ width: 4, height: 4, levels: [] }),
    fallbackPNG: async () => new ArrayBuffer(8),
  };
}

function textureInfo(index: number, transform?: unknown) {
  return transform ? { index, extensions: { KHR_texture_transform: transform } } : { index };
}

const descriptorExpectations = {
  baseColor: ["rgba", "base-color", "srgb", 0],
  normal: ["rgb", "normal", "linear", 2],
  roughness: ["g", "roughness", "linear", 1],
  metalness: ["b", "metalness", "linear", 1],
  occlusion: ["r", "ambient-occlusion", "linear", 3],
  emissive: ["rgb", "emissive", "srgb", 4],
  diffuseTransmission: ["a", "diffuse-transmission", "linear", 7],
  diffuseTransmissionColor: ["rgb", "diffuse-transmission-color", "srgb", 8],
  specularIntensity: ["a", "specular-intensity", "linear", 5],
  specularColor: ["rgb", "specular-color", "srgb", 6],
  thickness: ["g", "data", "linear", 15],
  clearcoat: ["r", "data", "linear", 9],
  clearcoatRoughness: ["g", "data", "linear", 10],
  clearcoatNormal: ["rgb", "normal", "linear", 11],
  sheenColor: ["rgb", "albedo", "srgb", 12],
  sheenRoughness: ["a", "data", "linear", 13],
  transmission: ["r", "data", "linear", 14],
  iridescence: ["r", "data", "linear", 16],
  iridescenceThickness: ["g", "data", "linear", 17],
  anisotropy: ["rg", "data", "linear", 18],
} as const;

function allSlotsMaterial() {
  const transform = { offset: [0.2, 0.4], scale: [2, 3], rotation: 0.5, texCoord: 1 };
  const material = {
    pbrMetallicRoughness: {
      baseColorTexture: textureInfo(0, transform),
      metallicRoughnessTexture: textureInfo(1),
    },
    normalTexture: textureInfo(2),
    occlusionTexture: textureInfo(3),
    emissiveTexture: textureInfo(4),
    extensions: {
      KHR_materials_specular: { specularTexture: textureInfo(5), specularColorTexture: textureInfo(6) },
      KHR_materials_diffuse_transmission: {
        diffuseTransmissionTexture: textureInfo(7), diffuseTransmissionColorTexture: textureInfo(8),
      },
      KHR_materials_clearcoat: {
        clearcoatTexture: textureInfo(9), clearcoatRoughnessTexture: textureInfo(10), clearcoatNormalTexture: textureInfo(11),
      },
      KHR_materials_sheen: { sheenColorTexture: textureInfo(12), sheenRoughnessTexture: textureInfo(13) },
      KHR_materials_transmission: { transmissionTexture: textureInfo(14) },
      KHR_materials_volume: { thicknessTexture: textureInfo(15) },
      KHR_materials_iridescence: { iridescenceTexture: textureInfo(16), iridescenceThicknessTexture: textureInfo(17) },
      KHR_materials_anisotropy: { anisotropyTexture: textureInfo(18) },
    },
  };
  const sources = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [i, basisSource("prepared-basis-" + i)]));
  const gltf = {
    materials: [material],
    images: Object.values(sources).map((source, i) => {
      const image = { uri: "https://assets.example.test/texture-" + i + ".ktx2" };
      Object.defineProperty(image, Symbol.for("gosx.scene3d.gltf.basis.v1"), { value: source });
      return image;
    }),
    textures: Array.from({ length: 19 }, (_, i) => ({ extensions: { KHR_texture_basisu: { source: i } } })),
    samplers: [],
  };
  return { gltf, sources };
}

test("every standard and material-extension texture descriptor carries its prepared Basis source", () => {
  const { extract } = materialExtractor();
  const { gltf, sources } = allSlotsMaterial();
  const record = extract(gltf, 0, null);
  const descriptors = record.textureDescriptors;
  const key = Symbol.for("gosx.scene3d.gltf.basis.v1");

  assert.deepEqual(Object.keys(descriptors).sort(), Object.keys(descriptorExpectations).sort());
  for (const [slot, [channels, role, colorSpace, sourceIndex]] of Object.entries(descriptorExpectations)) {
    const descriptor = descriptors[slot];
    assert.equal(descriptor[key], sources[sourceIndex], slot + " preserves its BasisSource");
    assert.equal(Object.getOwnPropertyDescriptor(descriptor, key)?.enumerable, false, slot + " symbol stays non-enumerable");
    assert.equal(descriptor.channels, channels, slot + " channel selection");
    assert.equal(descriptor.role, role, slot + " channel role");
    assert.equal(descriptor.colorSpace, colorSpace, slot + " color space");
  }

  const base = descriptors.baseColor;
  assert.deepEqual(base.uvTransform.offset, [0.2, 0.4]);
  assert.deepEqual(base.uvTransform.scale, [2, 3]);
  assert.equal(base.uvTransform.rotation, 0.5);
  assert.equal(base.uvTransform.texCoord, 1);
  assert.equal(record.uvSet, 1);
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes("prepared-basis-"), false, "JSON material hashes omit BasisSource metadata");
  assert.equal(Object.keys(base).some((name) => name === String(key)), false);
});

test("ordinary URI textures keep their resolved variant URI and do not gain Basis metadata", () => {
  const { extract } = materialExtractor();
  const uri = "https://assets.example.test/variants/albedo.high.png";
  const gltf = {
    materials: [{ pbrMetallicRoughness: { baseColorTexture: textureInfo(0) } }],
    images: [{ uri }],
    textures: [{ source: 0 }],
    samplers: [],
  };
  const record = extract(gltf, 0, null);
  const descriptor = record.textureDescriptors.baseColor;
  assert.equal(record.texture, uri);
  assert.equal(descriptor.uri, uri);
  assert.equal(descriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")], undefined);
  assert.equal(JSON.stringify(record).includes(uri), true);
});

test("portable raster fallback wins, while KTX2-only images expose a lazy level-zero PNG fallback", async () => {
  const { extract, urls } = materialExtractor();
  const portable = basisSource("portable-test-source");
  const rasterDoc = {
    materials: [{ pbrMetallicRoughness: { baseColorTexture: textureInfo(0) } }],
    images: [
      { uri: "https://assets.example.test/albedo.png" },
      { uri: "https://assets.example.test/albedo.ktx2", [Symbol.for("gosx.scene3d.gltf.basis.v1")]: portable },
    ],
    textures: [{ source: 0, extensions: { KHR_texture_basisu: { source: 1 } } }],
    samplers: [],
  };
  const raster = extract(rasterDoc, 0, null).textureDescriptors.baseColor;
  assert.equal(raster.uri, "https://assets.example.test/albedo.png");
  assert.equal(Object.prototype.hasOwnProperty.call(raster, "fallbackURI"), false);
  assert.equal(raster[Symbol.for("gosx.scene3d.gltf.basis.v1")], portable);

  let fallbackCalls = 0;
  const compressedOnly = basisSource("compressed-only-source");
  compressedOnly.fallbackPNG = async () => {
    fallbackCalls++;
    return new ArrayBuffer(8);
  };
  const compressedDoc = {
    materials: [{ pbrMetallicRoughness: { baseColorTexture: textureInfo(0) } }],
    images: [
      { uri: "https://assets.example.test/albedo.ktx2" },
      { uri: "https://assets.example.test/albedo-basis.ktx2", [Symbol.for("gosx.scene3d.gltf.basis.v1")]: compressedOnly },
    ],
    textures: [{ source: 0, extensions: { KHR_texture_basisu: { source: 1 } } }],
    samplers: [],
  };
  const compressed = extract(compressedDoc, 0, null).textureDescriptors.baseColor;
  assert.equal(compressed.uri, "");
  assert.equal(fallbackCalls, 0, "PNG creation stays lazy until a URI consumer requests it");
  const fallbackURI = Object.getOwnPropertyDescriptor(compressed, "fallbackURI");
  assert.equal(fallbackURI?.enumerable, false);
  assert.equal(typeof fallbackURI?.value, "function");
  assert.equal(await fallbackURI.value(), "blob:basis-fallback-0");
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(urls, ["blob:basis-fallback-0"]);
});

assert.ok(gltfSource.length > 0);
