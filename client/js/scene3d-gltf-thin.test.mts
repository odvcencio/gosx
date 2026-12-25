import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const here = path.dirname(fileURLToPath(import.meta.url));
const bootstrap = path.join(here, "bootstrap-src");
const runtime = path.join(here, "..", "runtime", "scene3d");
const ctx = vm.createContext({ window: {}, console, GPUBufferUsage: { STORAGE: 128, COPY_DST: 8 } });
function run(file: string, dir = bootstrap, slice?: (source: string) => string): void {
  const source = fs.readFileSync(path.join(dir, `${file}.ts`), "utf8");
  const selected = slice ? slice(source) : source;
  assert.ok(selected.length);
  const output = ts.transpileModule(selected, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  vm.runInContext(output, ctx, { filename: file });
}
for (const file of ["10-runtime-primitives", "10-runtime-scene-utils", "11-scene-math", "12-scene-geometry", "13-scene-material"]) run(file);
run("10-runtime-scene-core", bootstrap, s => s.slice(0, s.indexOf("// Scene3D shared API")));
const { sceneGLTFFiles } = createRequire(import.meta.url)("./scene3d-test-source.ts");
for (const file of sceneGLTFFiles) run(path.basename(file, ".ts"), runtime);

function plain<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function extract(material: Record<string, unknown>, urls = ["factor.png", "color.png"]): Record<string, any> {
  const doc = {
    asset: { version: "2.0" }, images: urls.map(uri => ({ uri })), textures: [{ source: 0 }, { source: 1 }],
    materials: [material],
  };
  return plain(vm.runInContext(`gltfExtractMaterial(${JSON.stringify(doc)}, 0, null)`, ctx) as Record<string, unknown>);
}

const extensionName = "KHR_materials_diffuse_transmission";
test("diffuse transmission is accepted as a required glTF extension", () => {
  const doc = { asset: { version: "2.0" }, extensionsUsed: [extensionName], extensionsRequired: [extensionName], materials: [] };
  assert.doesNotThrow(() => vm.runInContext(`gltfExtractScene(${JSON.stringify(doc)}, new ArrayBuffer(0))`, ctx));
});

test("diffuse transmission defaults tint to white and preserves an explicit black tint", () => {
  const omitted = extract({ extensions: { [extensionName]: { diffuseTransmissionFactor: 0.35 } } });
  const black = extract({ extensions: { [extensionName]: { diffuseTransmissionFactor: 0, diffuseTransmissionColorFactor: [0, 0, 0] } } });
  assert.equal(omitted.diffuseTransmission, 0.35);
  assert.deepEqual(omitted.diffuseTransmissionColor, [1, 1, 1]);
  assert.equal(black.diffuseTransmission, 0);
  assert.deepEqual(black.diffuseTransmissionColor, [0, 0, 0]);
});

test("diffuse transmission texture maps retain URL and linear/color roles", () => {
  const material = extract({ extensions: { [extensionName]: {
    diffuseTransmissionFactor: 0.7,
    diffuseTransmissionTexture: { index: 0 },
    diffuseTransmissionColorFactor: [0.2, 0.4, 0.8],
    diffuseTransmissionColorTexture: { index: 1 },
  } } });
  assert.equal(material.diffuseTransmissionMap, "factor.png");
  assert.equal(material.diffuseTransmissionColorMap, "color.png");
  assert.equal(material.textureDescriptors.diffuseTransmission.uri, "factor.png");
  assert.equal(material.textureDescriptors.diffuseTransmission.role, "diffuse-transmission");
  assert.equal(material.textureDescriptors.diffuseTransmission.colorSpace, "linear");
  assert.equal(material.textureDescriptors.diffuseTransmissionColor.uri, "color.png");
  assert.equal(material.textureDescriptors.diffuseTransmissionColor.role, "diffuse-transmission-color");
  assert.equal(material.textureDescriptors.diffuseTransmissionColor.colorSpace, "srgb");
});

test("diffuse transmission coexists with transmission and specular extensions", () => {
  const material = extract({ extensions: {
    [extensionName]: { diffuseTransmissionFactor: 0.4, diffuseTransmissionColorFactor: [0.8, 0.6, 0.4] },
    KHR_materials_transmission: { transmissionFactor: 0.6 },
    KHR_materials_specular: { specularFactor: 0.3 },
  } });
  assert.equal(material.diffuseTransmission, 0.4);
  assert.deepEqual(material.diffuseTransmissionColor, [0.8, 0.6, 0.4]);
  assert.equal(material.transmission, 0.6);
  assert.equal(material.specularIntensity, 0.3);
});

test("material profiles include diffuse transmission keys and invalidate after in-place edits", () => {
  const obj: Record<string, unknown> = {
    kind: "standard", diffuseTransmission: 0.2, diffuseTransmissionMap: "factor.png",
    diffuseTransmissionColor: [0.8, 0.7, 0.6], diffuseTransmissionColorMap: "color.png",
  };
  const profile = () => ctx.sceneObjectMaterialProfile(obj) as Record<string, unknown>;
  const initial = profile();
  for (const key of ["diffuseTransmission", "diffuseTransmissionMap", "diffuseTransmissionColor", "diffuseTransmissionColorMap"]) {
    assert.ok(key in initial, `profile records ${key}`);
  }
  const changedValue: Record<string, unknown> = { ...obj, diffuseTransmission: 0.9 };
  assert.notEqual(profile().key, (ctx.sceneObjectMaterialProfile(changedValue) as Record<string, unknown>).key);
  (obj.diffuseTransmissionColor as number[]).splice(0, 3, 0.1, 0.2, 0.3);
  assert.notEqual(profile(), initial, "in-place channel edit invalidates cached profile");
  assert.deepEqual(plain(profile().diffuseTransmissionColor), [0.1, 0.2, 0.3]);
  assert.deepEqual(plain(initial.diffuseTransmissionColor), [0.8, 0.7, 0.6]);
});

export {};
