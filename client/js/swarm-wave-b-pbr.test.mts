import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const {
  createBoardWebGPUHarness,
  createWebGLRendererForPost,
  flushAsyncWork,
} = require("./runtime-test-harness.ts");

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function runTSInNewContext(code: string, globals: Record<string, unknown> = {}) {
  const js = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const ctx = vm.createContext({
    Math, Number, Array, Object, String, Boolean, JSON, Map, Set, WeakMap, Float32Array, Uint32Array, Uint8Array, ArrayBuffer,
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 8, RENDER_ATTACHMENT: 16 },
    sceneNumber(v: unknown, d: number) { return typeof v === "number" && Number.isFinite(v) ? v : d; },
    clamp01(v: unknown) { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0; },
    ...globals,
  });
  vm.runInContext(js, ctx);
  return ctx;
}

function compileGLSLWithValidator(source: string, label: string) {
  const validator = "/usr/bin/glslangValidator";
  if (!fs.existsSync(validator)) return;
  const res = spawnSync(validator, ["--stdin", "-S", "frag"], {
    input: source,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `${label} glslangValidator failed:\n${res.stdout}\n${res.stderr}`);
}

function buildMeshObj(api: { normalizeSceneObject(input: object): any }, id: string, mat: Record<string, unknown>) {
  return api.normalizeSceneObject({
    id,
    kind: "mesh",
    width: 1,
    height: 1,
    depth: 1,
    wireframe: false,
    vertices: {
      positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0],
      normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
      uvs: [0, 0, 1, 0, 0.5, 1],
      count: 3,
    },
    materialKind: "standard",
    ...mat,
  }, 0, null);
}

test("WebGPU and WebGL2 shaders eliminate all PBR lobe stand-ins and carry physical lobe implementations", () => {
  const gpu = readSceneRendererBackendSrc("webgpu");
  const gl = readSceneRendererBackendSrc("webgl");

  for (const standIn of [
    "surfaceClearcoatRoughness = 0.04",
    "pow(1.0 - NoV, 3.0) * sheen",
    "cos(vec3f(0.0, 2.1, 4.2)",
    "cos(vec3(0.0, 2.1, 4.2)",
    "abs(material.anisotropy) * 0.28",
    "abs(u_anisotropy) * 0.28",
  ]) {
    assert.ok(!gpu.includes(standIn), `WebGPU backend still contains stand-in: ${standIn}`);
    assert.ok(!gl.includes(standIn), `WebGL2 backend still contains stand-in: ${standIn}`);
  }

  for (const sym of [
    "gosxSheenLobe",
    "gosxSheenAlbedo",
    "gosxThinFilm",
    "gosxAnisotropicGGX",
    "gosxSetupLobes",
    "gosxCoatNormal",
    "volumeThicknessScale",
    "dispersion",
    "clearcoatRoughnessMap",
    "clearcoatNormalMap",
    "sheenColorMap",
    "sheenRoughnessMap",
    "iridescenceThicknessMap",
    "anisotropyMap",
    "transmissionMap",
  ]) {
    assert.ok(gpu.includes(sym), `WebGPU backend missing ${sym}`);
    assert.ok(gl.includes(sym), `WebGL2 backend missing ${sym}`);
  }

  assert.match(gpu, /_materialUniformBuf\s*=\s*new ArrayBuffer\(336\)/);
  assert.ok(gpu.includes("volumeThicknessScale(gosxObject.model)"), "WebGPU uses object transform scale in thickness");
});

const brdfSrc = fs.readFileSync(path.join(REPO_ROOT, "client/runtime/scene3d/webgpu-brdf.ts"), "utf8");

test("WebGPU BRDF reuses its half-vector and cached base Smith view term without changing coat visibility", () => {
  const wgsl = brdfSrc.slice(brdfSrc.indexOf("const WGSL_BRDF = `"), brdfSrc.indexOf("`;\n\n// WebGPU PBR lobe"));

  assert.match(wgsl, /fn gosxAnisotropicGGX\([^)]*H: vec3f\) -> f32/);
  assert.equal((wgsl.match(/gosxAnisotropicGGX\(N, V, L, gosxAnisoT, gosxAnisoB, roughness, gosxAnisoStrength, H\)/g) || []).length, 2);
  assert.doesNotMatch(wgsl.slice(wgsl.indexOf("fn gosxAnisotropicGGX"), wgsl.indexOf("fn gosxAnisoBentNormal")), /gosxHalfVector\(/);
  const sheenLobe = wgsl.slice(wgsl.indexOf("fn gosxSheenLobe"), wgsl.indexOf("fn gosxSheenAlbedo"));
  assert.match(sheenLobe, /fn gosxSheenLobe\(N: vec3f, V: vec3f, L: vec3f, H: vec3f,/);
  assert.doesNotMatch(sheenLobe, /gosxHalfVector\(/, "sheen reuses the direct BRDF half-vector");
  assert.match(sheenLobe, /let NdotH = clamp\(dot\(N, H\), 0\.0, 1\.0\);/, "sheen evaluates NdotH from supplied H");
  assert.match(sheenLobe, /if \(invR == 4\.0\)\s*\{[^}]*sin2h\s*\*\s*sin2h[^}]*\}\s*else\s*\{[^}]*pow\(sin2h,\s*invR\s*\*\s*0\.5\)/, "sheen specializes the invR=4 fit and uses pow for other roughnesses");
  assert.ok(wgsl.includes("const gosxUseAnisotropy: bool = true;"), "anisotropy is enabled by default");
  assert.equal((wgsl.match(/if \(gosxUseAnisotropy && gosxAnisoStrength > 0\.0001\)/g) || []).length, 2, "direct and rect anisotropy branches are gated by the enabled-and-strength check");
  const directBRDF = wgsl.slice(wgsl.indexOf("fn gosxDirectBRDF"), wgsl.indexOf("fn gosxCoatOver"));
  assert.match(directBRDF, /let H = gosxHalfVector\(N, V, L\);/);
  assert.match(directBRDF, /gosxSheenLobe\(N, V, L, H, gosxSheenColor,/);
  assert.match(wgsl, /let a = roughness \* roughness; let a2 = a \* a;\n    let smithViewSqrt = sqrt\(NoV \* NoV \* \(1\.0 - a2\) \+ a2\);/);
  assert.match(wgsl, /let lv = NdotL \* layer\.smithViewSqrt;\n        let ll = NdotV \* sqrt\(NdotL \* NdotL \* \(1\.0 - layer\.smithA2\) \+ layer\.smithA2\);\n        ndfVis = distributionGGX\(N, H, roughness\) \* \(0\.5 \/ max\(lv \+ ll, 0\.00001\)\);/);
  assert.ok(wgsl.includes("vSmithGGXCorrelated(NcDotV, NcDotL, coatR)"), "coat retains correlated Smith visibility");
  assert.ok(wgsl.includes("vSmithGGXCorrelated(NoV, NdotL, roughness)"), "area light retains correlated Smith visibility");
});

test("WebGPU sheen direct light reuses cached sheen fit and selects albedo symmetrically", () => {
  const wgsl = brdfSrc;
  const layerSetupStart = wgsl.indexOf("fn gosxLayerSetup");
  const directBRDFStart = wgsl.indexOf("fn gosxDirectBRDF");
  assert.ok(layerSetupStart >= 0, "WGSL defines gosxLayerSetup");
  assert.ok(directBRDFStart > layerSetupStart, "gosxLayerSetup precedes gosxDirectBRDF");
  const layerSetup = wgsl.slice(layerSetupStart, directBRDFStart);
  const directBRDF = wgsl.slice(directBRDFStart, wgsl.indexOf("fn gosxCoatOver", directBRDFStart));

  assert.ok(layerSetup.includes("gosxSheenAlbedoFit("), "gosxLayerSetup computes the sheen fit");
  assert.match(layerSetup, /sheenFit/, "gosxLayerSetup stores the fit in its sheenFit member");
  const sheenBranchStart = directBRDF.indexOf("if (NdotL < NdotV)");
  const lowerAlbedoCall = directBRDF.indexOf("gosxSheenAlbedoAt(NdotL, layer.sheenFit)");
  assert.ok(sheenBranchStart >= 0, "direct sheen branches on NdotL < NdotV");
  assert.ok(lowerAlbedoCall > sheenBranchStart, "lower-angle branch uses cached layer.sheenFit");
  assert.ok(layerSetup.includes("sheenViewAlbedo = gosxSheenAlbedoAt(NoV, sheenFit)"), "the view albedo is evaluated during layer setup");
  assert.ok(directBRDF.includes("var sheenBound = layer.sheenViewAlbedo;"), "the other branch uses the cached view albedo");
  assert.ok(!directBRDF.includes("gosxSheenAlbedoFit("), "gosxDirectBRDF does not recompute the sheen fit");

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  for (const roughness of [-0.5, 0.07, 0.15, 0.3, 0.5, 0.75, 1, 1.5]) {
    const r = clamp(roughness, 0.07, 1);
    const a = 0.008 + (0.32 - 0.008) * r * r;
    const b = 0.92 + (0.56 - 0.92) * Math.sqrt(r);
    const exponent = 5 + (1.6 - 5) * r;
    const albedo = (x) => clamp(a + (b - a) * Math.pow(1 - clamp(x, 0, 1), exponent), 0, 1);

    for (let viewStep = 0; viewStep <= 10; viewStep++) {
      const NoV = viewStep / 10;
      for (let lightStep = 0; lightStep <= 10; lightStep++) {
        const NoL = lightStep / 10;
        assert.equal(
          Math.max(albedo(NoV), albedo(NoL)),
          NoL < NoV ? albedo(NoL) : albedo(NoV),
          `sheen albedo max identity for r=${r}, NoV=${NoV}, NoL=${NoL}`,
        );
      }
    }
  }
});

test("SCENE_PBR_FRAGMENT_SOURCE compiles cleanly in glslangValidator across default, HDR_IBL, lobeMap, and detail variants", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  try {
    const gl = h.canvas.getContext("webgl2");
    const shaders: string[] = [];
    const origShaderSource = gl.shaderSource;
    gl.shaderSource = function(shader: unknown, src: string) {
      if (typeof src === "string" && src.includes("gosxSetupLobes")) shaders.push(src);
      return origShaderSource.call(this, shader, src);
    };

    const api = h.env.context.__gosx_scene3d_api;
    const lobeOnlyMat = { clearcoat: 0.8, clearcoatRoughnessMap: "/coat.png" };
    const detailLobeMat = { clearcoat: 0.8, clearcoatRoughnessMap: "/coat.png", detail: { ground: { albedo: "/g.png" } } };
    const lobeObj = buildMeshObj(api, "lobe", lobeOnlyMat);
    const detailObj = buildMeshObj(api, "detail-lobe", detailLobeMat);
    const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 5, fov: 60, near: 0.1, far: 100 }, [lobeObj, detailObj], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
    Object.assign(bundle.materials[0], lobeOnlyMat);
    Object.assign(bundle.materials[1], detailLobeMat);

    h.renderer.render(bundle, { width: 64, height: 64 });
    assert.ok(shaders.length >= 2, `expected lobe and detail+lobe fragment shaders, got ${shaders.length}`);

    for (const s of shaders) {
      compileGLSLWithValidator(s, "captured WebGL2 PBR shader");
    }
    const baseSrc = shaders.find((s) => !s.includes("u_detailAtlas"));
    assert.ok(baseSrc, "captured non-detail PBR fragment shader");
    compileGLSLWithValidator(
      baseSrc.replace(/#define GOSX_HDR_IBL \d/, "#define GOSX_HDR_IBL 1")
        .replace(/#define GOSX_PBR_LOBE_MAPS \d/, "#define GOSX_PBR_LOBE_MAPS 0"),
      "forced HDR_IBL=1 LOBE_MAPS=0",
    );
    compileGLSLWithValidator(
      baseSrc.replace(/#define GOSX_HDR_IBL \d/, "#define GOSX_HDR_IBL 1")
        .replace(/#define GOSX_PBR_LOBE_MAPS \d/, "#define GOSX_PBR_LOBE_MAPS 1"),
      "forced HDR_IBL=1 LOBE_MAPS=1",
    );
    compileGLSLWithValidator(
      baseSrc.replace(/#define GOSX_HDR_IBL \d/, "#define GOSX_HDR_IBL 0")
        .replace(/#define GOSX_PBR_LOBE_MAPS \d/, "#define GOSX_PBR_LOBE_MAPS 1"),
      "forced HDR_IBL=0 LOBE_MAPS=1",
    );
  } finally {
    h.renderer.dispose();
  }
});

test("WebGL2 texture unit budget drops GOSX_HDR_IBL cleanly on 16-unit context when GOSX_PBR_LOBE_MAPS is active", () => {
  const glSrc = readSceneRendererBackendSrc("webgl");
  const cacheStart = glSrc.indexOf("var sceneGLConstantCache");
  const cacheEnd = glSrc.indexOf("function sceneInvalidateGLConstantCache", cacheStart);
  const gateStart = glSrc.indexOf("function scenePBRHDRIBLTextureMinimum(");
  const gateEnd = glSrc.indexOf("function createScenePBRProgram", gateStart);
  const ctx = runTSInNewContext([
    glSrc.slice(cacheStart, cacheEnd),
    "var SCENE_TEXTURE_UNIT_DEFAULT_MAX = 16;",
    glSrc.slice(glSrc.indexOf("function scenePBRMaxTextureUnits"), glSrc.indexOf("function scenePBRTextureLayoutForFrame")),
    glSrc.slice(gateStart, gateEnd),
  ].join("\n"), {
    SCENE_PBR_FRAGMENT_SOURCE: "#version 300 es\n#define GOSX_HDR_IBL 1\n#define GOSX_PBR_LOBE_MAPS 0\n",
    sceneWebGLPBRLobeFragment(s, on) { return on ? s.replace("#define GOSX_PBR_LOBE_MAPS 0", "#define GOSX_PBR_LOBE_MAPS 1") : s; },
  });

  const makeGL = (maxUnits) => ({
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    getParameter(p) { return p === 0x8872 ? maxUnits : 0; },
  });
  const gl16 = makeGL(16);
  const gl17 = makeGL(17);

  assert.equal(ctx.scenePBRHDRIBLTextureMinimum(false), 16);
  assert.equal(ctx.scenePBRHDRIBLTextureMinimum(true), 17);
  assert.equal(ctx.scenePBRHDRIBLTextureMinimumWithLobes(false, true), 17);
  assert.equal(ctx.scenePBRHDRIBLTextureMinimumWithLobes(true, true), 18);

  const lobe16 = ctx.scenePBRFragmentSourceForContext(gl16, ctx.sceneWebGLPBRLobeFragment(ctx.SCENE_PBR_FRAGMENT_SOURCE, true));
  assert.ok(lobe16.includes("#define GOSX_PBR_LOBE_MAPS 1"), "16-unit context keeps GOSX_PBR_LOBE_MAPS 1");
  assert.ok(lobe16.includes("#define GOSX_HDR_IBL 0"), "16-unit context disabled HDR IBL when lobe maps requested");

  const lobe17 = ctx.scenePBRFragmentSourceForContext(gl17, ctx.sceneWebGLPBRLobeFragment(ctx.SCENE_PBR_FRAGMENT_SOURCE, true));
  assert.ok(lobe17.includes("#define GOSX_PBR_LOBE_MAPS 1"), "17-unit context keeps GOSX_PBR_LOBE_MAPS 1");
  assert.ok(lobe17.includes("#define GOSX_HDR_IBL 1"), "17-unit context kept HDR IBL alongside lobe maps");
});

test("13-scene-material profile preserves and caches all PBR lobe inputs and leaves volume ABI untouched", () => {
  const mat13 = fs.readFileSync(path.join(REPO_ROOT, "client/js/bootstrap-src/13-scene-material.ts"), "utf8");
  const math11 = fs.readFileSync(path.join(REPO_ROOT, "client/js/bootstrap-src/11-scene-math.ts"), "utf8");
  const core10 = fs.readFileSync(path.join(REPO_ROOT, "client/js/bootstrap-src/10-runtime-primitives.ts"), "utf8");
  const sceneCore = fs.readFileSync(path.join(REPO_ROOT, "client/js/bootstrap-src/10-runtime-scene-core.ts"), "utf8");
  const clampStart = sceneCore.indexOf("function sceneClampNumberOrCSSVar(");
  const clampEnd = sceneCore.indexOf("\n  }", clampStart);
  assert.ok(clampStart >= 0 && clampEnd > clampStart);
  const ctx = runTSInNewContext([
    sceneCore.slice(clampStart, clampEnd + 4),
    core10.slice(0, core10.indexOf("// --- Geometry") > 0 ? core10.indexOf("// --- Geometry") : core10.length),
    math11,
    mat13,
  ].join("\n"), {
    WeakMap, WeakRef,
    window: { __gosx_scene3d_counters: null },
    sceneObjectTextureDescriptors(m) { return m && m.textureDescriptors ? m.textureDescriptors : null; },
    sceneMaterialTextureMapKeys() { return []; },
    sceneColorHex(c) { return typeof c === "string" ? c : "#cccccc"; },
    sceneColorRGBA() { return [0.8, 0.8, 0.8, 1]; },
    sceneVec3Array(v) { return Array.isArray(v) && v.length >= 3 ? [v[0], v[1], v[2]] : null; },
    sceneCSSVarReference() { return false; },
    sceneNonnegativeNumberOrCSSVar(v, d) { return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : d; },
    sceneNumberOrCSSVar(v, d) { return typeof v === "number" && Number.isFinite(v) ? v : d; },
    sceneNormalizeMaterialAlphaCutoff() { return null; },
    sceneMaterialUVSets() { return {}; },
    sceneBool(v, d) { return typeof v === "boolean" ? v : d; },
    sceneFiniteNonnegative(v, d) { return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d; },
    sceneNormalUVScale() { return null; },
    sceneNormalizeSpecularAA(v) { return v || null; },
    sceneCloneData(v) { return v ? JSON.parse(JSON.stringify(v)) : v; },
    sceneObjectMaterialSource() { return null; },
    sceneObjectMaterialValue() { return undefined; },
    sceneContentHashString(_h, s) { return String(s); },
    normalizeSceneMaterialKind(k) { return k || "standard"; },
    normalizeSceneMaterialBlendMode(b) { return b || "opaque"; },
    normalizeSceneMaterialRenderPass(r) { return r || "opaque"; },
    sceneSpecularAA(v) { return v || null; },
    sceneDetailValue(v) { return v || null; },
    sceneDetailProfileKey() { return ""; },
  });

  const baseMat = {
    clearcoat: 0.9,
    clearcoatRoughness: 0.2,
    clearcoatRoughnessMap: "/c-rough.png",
    clearcoatNormalMap: "/c-norm.png",
    clearcoatNormalScale: 0.7,
    sheen: 0.8,
    sheenColor: [0.9, 0.2, 0.4],
    sheenRoughness: 0.35,
    sheenColorMap: "/s-col.png",
    sheenRoughnessMap: "/s-rough.png",
    transmission: 0.75,
    transmissionMap: "/trans.png",
    dispersion: 0.6,
    thickness: 2.0,
    iridescence: 0.9,
    iridescenceIOR: 1.45,
    iridescenceThicknessMin: 110,
    iridescenceThicknessMax: 480,
    iridescenceThicknessMap: "/iri.png",
    anisotropy: 0.65,
    anisotropyRotation: 0.8,
    anisotropyMap: "/aniso.png",
  };
  const matA = ctx.sceneObjectMaterialProfile(baseMat);
  assert.equal(matA.clearcoatRoughness, 0.2);
  assert.equal(matA.dispersion, 0.6);
  assert.equal(matA.transmissionMap, "/trans.png");
  assert.equal(matA.anisotropyRotation, 0.8);
  assert.equal(matA.iridescenceIOR, 1.45);
  assert.deepEqual(Array.from(matA.sheenColor), [0.9, 0.2, 0.4]);

  const matB = ctx.sceneObjectMaterialProfile({ ...baseMat, dispersion: 0.1 });
  assert.notEqual(ctx.sceneMaterialProfileKey(matA), ctx.sceneMaterialProfileKey(matB), "material cache key reflects dispersion changes");

  const vol = ctx.sceneTransmissionVolume(matA);
  assert.equal(vol.length, 8, "sceneTransmissionVolume 8-float ABI preserved");
  assert.equal(vol[0], 2.0);
});

test("WebGPU packs 336-byte uniform words 72..83 accurately and resets to neutral on null", () => {
  const materialSrc = fs.readFileSync(path.join(REPO_ROOT, "client/runtime/scene3d/webgpu-material.ts"), "utf8");
  const packSlice = materialSrc.slice(materialSrc.indexOf("const SCENE_WEBGPU_PBR_LOBE_SLOTS"));
  const ctx = runTSInNewContext(packSlice, {
    wgpuCreateValidatedPipeline() { return {}; },
    wgpuRequirePipeline(p) { return p; },
  });

  const buf = new ArrayBuffer(336);
  const u = { _materialUniformF: new Float32Array(buf), _materialUniformU: new Uint32Array(buf) };
  const words = ctx.wgpuPackPBRMaterialExtra(u, {
    clearcoatRoughness: 0.25,
    clearcoatNormalScale: 0.6,
    sheen: 0.5,
    sheenColor: [0.8, 0.4, 0.2],
    sheenRoughness: 0.35,
    iridescenceIOR: 1.55,
    iridescenceThicknessMin: 120,
    iridescenceThicknessMax: 520,
    anisotropyRotation: 1.1,
    dispersion: 0.75,
  });
  const f = Array.from(u._materialUniformF.slice(72, 83));
  assert.equal(words, 84);
  assert.ok(Math.abs(f[0] - 0.25) < 1e-6, "clearcoatRoughness");
  assert.ok(Math.abs(f[1] - 0.6) < 1e-6, "clearcoatNormalScale");
  assert.ok(Math.abs(f[2] - 0.35) < 1e-6, "sheenRoughness");
  assert.ok(Math.abs(f[3] - 1.55) < 1e-6, "iridescenceIOR");
  assert.ok(Math.abs(f[4] - 0.4) < 1e-6, "sheenColor.r * sheen");
  assert.ok(Math.abs(f[5] - 0.2) < 1e-6, "sheenColor.g * sheen");
  assert.ok(Math.abs(f[6] - 0.1) < 1e-6, "sheenColor.b * sheen");
  assert.ok(Math.abs(f[7] - 120) < 1e-4, "iridescenceThicknessMin");
  assert.ok(Math.abs(f[8] - 520) < 1e-4, "iridescenceThicknessMax");
  assert.ok(Math.abs(f[9] - 1.1) < 1e-6, "anisotropyRotation");
  assert.ok(Math.abs(f[10] - 0.75) < 1e-6, "dispersion");
  assert.equal(u._materialUniformU[83], 0);

  ctx.wgpuPackPBRMaterialExtra(u, null);
  assert.equal(u._materialUniformF[72], 0);
  assert.equal(u._materialUniformF[82], 0);
});

test("WebGL2 renders material with PBR lobe uniforms, dispersion, and 7-layer lobe map atlas", async () => {
  const h = createWebGLRendererForPost({ fresh: true });
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const mat = {
      color: "#ffffff",
      roughness: 0.3,
      metalness: 0,
      clearcoat: 0.9,
      clearcoatRoughness: 0.22,
      clearcoatNormalScale: 0.85,
      clearcoatRoughnessMap: "/coat-r.png",
      sheen: 0.8,
      sheenColor: [0.9, 0.3, 0.5],
      sheenRoughness: 0.4,
      transmission: 0.7,
      transmissionMap: "/trans.png",
      dispersion: 0.55,
      thickness: 1.5,
      iridescence: 0.85,
      iridescenceIOR: 1.4,
      iridescenceThicknessMin: 150,
      iridescenceThicknessMax: 450,
      anisotropy: 0.6,
      anisotropyRotation: 0.7,
    };
    const obj = buildMeshObj(api, "lobe-obj", mat);
    const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 5, fov: 60, near: 0.1, far: 100 }, [obj], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
    Object.assign(bundle.materials[0], mat);

    const gl = h.canvas.getContext("webgl2");
    h.renderer.render(bundle, { width: 64, height: 64 });
    await flushAsyncWork();
    h.renderer.render(bundle, { width: 64, height: 64 });

    assert.ok(gl.ops.some((o) => o[0] === "uniform1f" && o[1] === "u_clearcoatRoughness" && Math.abs(o[2] - 0.22) < 1e-6), "uploads u_clearcoatRoughness");
    assert.ok(gl.ops.some((o) => o[0] === "uniform1f" && o[1] === "u_dispersion" && Math.abs(o[2] - 0.55) < 1e-6), "uploads u_dispersion");
    assert.ok(gl.ops.some((o) => o[0] === "uniform1f" && o[1] === "u_anisotropyRotation" && Math.abs(o[2] - 0.7) < 1e-6), "uploads u_anisotropyRotation");
    assert.ok(gl.ops.some((o) => o[0] === "uniform1f" && o[1] === "u_iridescenceIOR" && Math.abs(o[2] - 1.4) < 1e-6), "uploads u_iridescenceIOR");
    assert.ok(gl.ops.some((o) => o[0] === "uniform1i" && o[1] === "u_pbrLobeMapMask" && (o[2] & ((1 << 0) | (1 << 6))) === ((1 << 0) | (1 << 6))), "sets lobe atlas bitmask for clearcoatRoughnessMap (0) + transmissionMap (6)");
  } finally {
    h.renderer.dispose();
  }
});

test("WebGPU render pass uploads 84-word PBR lobe uniforms to GPU buffer", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const mat = {
      color: "#ffffff",
      roughness: 0.3,
      metalness: 0,
      clearcoat: 0.9,
      clearcoatRoughness: 0.22,
      clearcoatNormalScale: 0.85,
      sheen: 0.8,
      sheenColor: [0.9, 0.3, 0.5],
      sheenRoughness: 0.4,
      transmission: 0.7,
      dispersion: 0.55,
      thickness: 1.5,
      iridescence: 0.85,
      iridescenceIOR: 1.4,
      iridescenceThicknessMin: 150,
      iridescenceThicknessMax: 450,
      anisotropy: 0.6,
      anisotropyRotation: 0.7,
    };
    const obj = buildMeshObj(api, "gpu-lobe-obj", mat);
    const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 5, fov: 60, near: 0.1, far: 100 }, [obj], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
    Object.assign(bundle.materials[0], mat);

    h.renderer.render(bundle, { width: 64, height: 64 });
    const matWrites = h.fake.state.writeBufferCalls.filter((w) => w.data && w.data.length === 84);
    assert.ok(matWrites.length > 0, "writes 84-word (336-byte) material uniform buffer");
    const uploaded = matWrites.at(-1).data;
    assert.ok(Math.abs(uploaded[72] - 0.22) < 1e-6, "uploaded clearcoatRoughness");
    assert.ok(Math.abs(uploaded[73] - 0.85) < 1e-6, "uploaded clearcoatNormalScale");
    assert.ok(Math.abs(uploaded[74] - 0.4) < 1e-6, "uploaded sheenRoughness");
    assert.ok(Math.abs(uploaded[75] - 1.4) < 1e-6, "uploaded iridescenceIOR");
    assert.ok(Math.abs(uploaded[81] - 0.7) < 1e-6, "uploaded anisotropyRotation");
    assert.ok(Math.abs(uploaded[82] - 0.55) < 1e-6, "uploaded dispersion");
  } finally {
    h.renderer.dispose();
  }
});
