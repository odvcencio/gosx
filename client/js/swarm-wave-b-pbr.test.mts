import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import type { FakeShader, FakeWebGLContext, GPUUpload, WebGLOp } from "./runtime-test-harness.ts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const {
  createBoardWebGPUHarness,
  createWebGLRendererForPost,
  flushAsyncWork,
} = require("./runtime-test-harness.ts");

type GLCall<Name extends WebGLOp[0]> = Extract<WebGLOp, { 0: Name }>;
// createShader gives null once the context is lost.
type LosableGL = Omit<FakeWebGLContext, "createShader"> & { createShader(type: GLenum): FakeShader | null };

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

function buildMeshObj(api: { normalizeSceneObject(input: object, index: number, fallback: object | null): object }, id: string, mat: Record<string, unknown>) {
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

test("SCENE_PBR_FRAGMENT_SOURCE compiles cleanly in glslangValidator across default, HDR_IBL, lobeMap, and detail variants", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  try {
    const gl = h.canvas.getContext("webgl2");
    const shaders: string[] = [];
    const origShaderSource = gl.shaderSource;
    gl.shaderSource = function(shader: FakeShader, src: string) {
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
    sceneWebGLPBRLobeFragment(s: string, on: boolean) { return on ? s.replace("#define GOSX_PBR_LOBE_MAPS 0", "#define GOSX_PBR_LOBE_MAPS 1") : s; },
  });

  const makeGL = (maxUnits: number) => ({
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    getParameter(p: number) { return p === 0x8872 ? maxUnits : 0; },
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
    sceneObjectTextureDescriptors(m: { textureDescriptors?: object } | null) { return m && m.textureDescriptors ? m.textureDescriptors : null; },
    sceneMaterialTextureMapKeys() { return []; },
    sceneColorHex(c: unknown) { return typeof c === "string" ? c : "#cccccc"; },
    sceneColorRGBA() { return [0.8, 0.8, 0.8, 1]; },
    sceneVec3Array(v: unknown) { return Array.isArray(v) && v.length >= 3 ? [v[0], v[1], v[2]] : null; },
    sceneCSSVarReference() { return false; },
    sceneNonnegativeNumberOrCSSVar(v: unknown, d: number | null) { return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : d; },
    sceneNumberOrCSSVar(v: unknown, d: number | null) { return typeof v === "number" && Number.isFinite(v) ? v : d; },
    sceneNormalizeMaterialAlphaCutoff() { return null; },
    sceneMaterialUVSets() { return {}; },
    sceneBool(v: unknown, d: boolean) { return typeof v === "boolean" ? v : d; },
    sceneFiniteNonnegative(v: unknown, d: number) { return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d; },
    sceneNormalUVScale() { return null; },
    sceneNormalizeSpecularAA(v: unknown) { return v || null; },
    sceneCloneData(v: unknown) { return v ? JSON.parse(JSON.stringify(v)) : v; },
    sceneObjectMaterialSource() { return null; },
    sceneObjectMaterialValue() { return undefined; },
    sceneContentHashString(_h: number, s: string) { return String(s); },
    normalizeSceneMaterialKind(k: string) { return k || "standard"; },
    normalizeSceneMaterialBlendMode(b: string) { return b || "opaque"; },
    normalizeSceneMaterialRenderPass(r: string) { return r || "opaque"; },
    sceneSpecularAA(v: unknown) { return v || null; },
    sceneDetailValue(v: unknown) { return v || null; },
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
  const brdfSrc = fs.readFileSync(path.join(REPO_ROOT, "client/runtime/scene3d/webgpu-material.ts"), "utf8");
  const packSlice = brdfSrc.slice(brdfSrc.indexOf("const SCENE_WEBGPU_PBR_LOBE_SLOTS"));
  const ctx = runTSInNewContext(packSlice, {
    wgpuCreateValidatedPipeline() { return {}; },
    wgpuRequirePipeline(p: object) { return p; },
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

// Firefox has no KHR_parallel_shader_compile, so there a shader that fails to compile comes back as null.
for (const [name, mat, reject] of [
  ["material atlas", { clearcoat: 1, clearcoatRoughnessMap: "/coat-r.png" }, "void main(){color=texture(src,uv);}"],
  ["detail atlas", { detail: { ground: { albedo: "/sand.png", scale: 3 }, fadeStart: 5, fadeEnd: 12 } }, "uniform bool normalPass;"],
] as Array<[string, Record<string, unknown>, string]>) {
  for (const lost of [false, true]) {
    test(lost ? `WebGL2 finishes the frame when the context is lost before the ${name}` : `WebGL2 draws a mesh without its ${name} when the atlas shader fails to compile`, async () => {
      const h = createWebGLRendererForPost({ fresh: true, rejectShaderSources: lost ? [] : [reject] });
      try {
        const api = h.env.context.__gosx_scene3d_api, gl: LosableGL = h.canvas.getContext("webgl2");
        const frame = (material: Record<string, unknown>) => {
          const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 5, fov: 60, near: 0.1, far: 100 }, [buildMeshObj(api, "mesh", material)], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
          Object.assign(bundle.materials[0], material);
          gl.ops.length = 0;
          h.renderer.render(bundle, { width: 64, height: 64 });
        };
        const plain = { color: "#ffffff", roughness: 0.4, metalness: 0 };
        frame(plain);
        if (lost) gl.createShader = () => null;
        frame({ ...plain, ...mat });
        await flushAsyncWork();
        frame({ ...plain, ...mat });
        if (lost) return; // the frame must only not throw, because nothing shows until the context is back
        assert.ok(gl.ops.some((op) => op[0] === "drawArrays" || op[0] === "drawElements"), "the mesh is drawn");
        const masks = mat.detail ? gl.ops.filter((op): op is GLCall<"uniform4fv"> => op[0] === "uniform4fv" && op[1] === "u_detail[0]").map((op) => op[2][16])
          : gl.ops.filter((op): op is GLCall<"uniform1i"> => op[0] === "uniform1i" && op[1] === "u_pbrLobeMapMask").map((op) => op[2]);
        assert.ok(masks.length > 0 && masks.every((mask) => mask === 0), `the shader must not read the empty atlas: ${masks}`);
      } finally { h.renderer.dispose(); }
    });
  }
}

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
    const uploaded = matWrites.at(-1)!.data as GPUUpload;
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
