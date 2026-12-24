// A WebGL program reads its material from plain uniforms or from
// SceneMaterialUBO. Which one depends on how the program was built, so the two
// upload paths must send the same values. These tests compare them by name,
// through the "#define" lines the uniform block injects.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");
const { createContext } = require("./runtime-test-harness.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

type Values = Record<string, number[]>;

function rendererContext(): any {
  const env = createContext({});
  const bootstrap = path.join(__dirname, "bootstrap-src");
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "13-scene-material.ts", "16c1-scene-detail.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(bootstrap, file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(bootstrap, "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(ts.transpileModule(readSceneRendererBackendSrc("webgl"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText, env.context);
  return env.context;
}

const context = rendererContext();

// blockFields maps each uniform name to the expression that replaces it.
function blockFields(): Map<string, string> {
  const vertex = vm.runInContext("SCENE_PBR_VERTEX_SOURCE", context);
  const fragment = vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", context);
  const injected = context.sceneWebGLInjectUBOSources({ bindBufferRange() {} }, vertex, fragment);
  const fields = new Map<string, string>();
  for (const line of injected.fragmentSource.matchAll(/^#define u_(\w+) (.*(?:gosxMaterialRows|mf\.).*)$/gm)) fields.set(line[1], line[2]);
  return fields;
}

function packedValues(fields: Map<string, string>, material: unknown): Values {
  const bytes = new ArrayBuffer(192);
  const f32 = new Float32Array(bytes), u32 = new Uint32Array(bytes);
  context.sceneWebGLPackStd140MaterialUBO({ f32, u32 }, material, 0, 0, 0);
  const out: Values = {};
  for (const [name, expression] of fields) {
    const row = expression.match(/gosxMaterialRows\[(\d+)\]\.([xyzw]+)/);
    const flag = expression.match(/\(mf\.x&(\d+)u\)/);
    if (row) out[name] = [...row[2]].map((axis) => f32[Number(row[1]) * 4 + "xyzw".indexOf(axis)]);
    else if (flag) out[name] = [u32[44] & Number(flag[1]) ? 1 : 0];
    else if (expression === "int(mf.y)") out[name] = [u32[45]];
    else assert.fail(`unreadable block field ${name}: ${expression}`);
  }
  return out;
}

function plainValues(fields: Map<string, string>, material: unknown): Values {
  const out: Values = {};
  const record = (name: string, ...values: number[]): void => { out[name] = values.map(Math.fround); };
  const gl = { uniform1f: record, uniform2f: record, uniform3f: record, uniform4f: record, uniform1i: record };
  const uniforms = Object.fromEntries([...fields.keys()].map((name) => [name, name]));
  context.scenePBRUploadLegacyMaterial(gl, uniforms, material);
  context.sceneWebGLUploadPBRLobeUniforms(gl, uniforms, material, null, { ready: true });
  return out;
}

const materials: Record<string, Record<string, unknown>> = {
  "no options": {},
  "every factor": {
    color: "#c86432", roughness: 0.35, metalness: 0.8, ior: 1.7, specularIntensity: 0.6, specularColor: [0.9, 0.7, 0.5],
    emissive: 0.4, emissiveColor: [0.2, 0.5, 0.9], clearcoat: 0.7, clearcoatRoughness: 0.2, clearcoatNormalScale: 0.5,
    sheen: 0.6, sheenColor: [0.3, 0.6, 0.9], sheenRoughness: 0.45, transmission: 0.25, iridescence: 0.5, iridescenceIOR: 1.6,
    iridescenceThicknessMin: 150, iridescenceThicknessMax: 500, anisotropy: -0.4, anisotropyRotation: 0.8, normalScale: 0.75,
    normalUVScale: [2, 3], occlusionStrength: 0.3, rimColor: "#40a0ff", rimPower: 3, rimStrength: 0.9, opacity: 0.8,
    specularAA: { variance: 0.2, threshold: 0.1 },
  },
  "sheen amount without a colour": { sheen: 0.4 },
  "sheen colour without an amount": { sheenColor: [0.2, 0.4, 0.6] },
  "smooth sheen": { sheen: 1, sheenRoughness: 0 },
  "sheen maps only": { sheenColorMap: "/sheen.png", sheenRoughnessMap: "/sheen-roughness.png" },
  "alpha cutoff at zero": { alphaCutoff: 0 },
  "alpha blended": { blendMode: "alpha", opacity: 0.5 },
  additive: { blendMode: "additive" },
  unlit: { unlit: true },
};

test("the uniform block and the plain uniforms carry the same material", () => {
  const fields = blockFields();
  // Texture flags depend on loaded images. scenePBRBindMaterialTextures sets them on both paths.
  for (const name of [...fields.keys()]) if (/^has\w+Map$/.test(name)) fields.delete(name);
  assert.ok(fields.size >= 30, `the block names ${fields.size} material uniforms`);
  for (const [label, options] of Object.entries(materials)) {
    const material = context.sceneObjectMaterialProfile({ kind: "box", materialKind: "standard", ...options });
    const packed = packedValues(fields, material), plain = plainValues(fields, material);
    for (const name of fields.keys()) {
      assert.ok(plain[name], `${label}: the plain path never sends u_${name}`);
      assert.deepEqual(packed[name], plain[name], `${label}: u_${name}`);
    }
  }
});

test("a material without sheen sends a black sheen colour on both paths", () => {
  const fields = blockFields();
  const material = context.sceneObjectMaterialProfile({ kind: "box", materialKind: "standard" });
  assert.deepEqual(packedValues(fields, material).sheenColor, [0, 0, 0]);
  assert.deepEqual(plainValues(fields, material).sheenColor, [0, 0, 0]);
});
