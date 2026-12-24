// shader-f16 tests for the WebGPU post chain (16a-scene-webgpu.js).
//
// The renderer negotiates shader-f16 through 16z and, until now, used it
// nowhere. Half precision cuts register pressure and lets a GPU issue two lanes
// per cycle, which matters most on the integrated and mobile parts.
//
// The claim these tests defend is narrow and checkable: f16 is applied only
// where the value range is bounded by the render target, and every f16 shader
// has an f32 twin for a device that never negotiated the feature.
//
// What runs here and what does not:
//   - The variant selection and the preamble run for real in a node:vm context.
//   - Every shader variant is compiled by naga when naga is on PATH, and also
//     lowered to SPIR-V and MSL, which catches a construct one backend rejects.
//   - No WebGPU adapter exists here, so nothing below reads a pixel. Whether
//     half precision is FASTER is not measured; only that it is valid, bounded
//     and reversible.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import rendererSourceSet from "./scene3d-renderer-source-set.ts";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";

const { readSceneRendererBackendSrc } = rendererSourceSet;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "bootstrap-src");
const webgpuSource = readSceneRendererBackendSrc("webgpu");

type Context = import("node:vm").Context;
interface PrecisionFixture {
  api: { mode(device: object | null): string };
  win: { __gosx_scene3d_webgpu_post_f16?: boolean };
}

// loadShaderVariants evaluates the preamble helper and the two shader bodies out
// of the shipped source, then builds all four variants exactly as the renderer
// does. It lifts real text, not a copy.
function loadShaderVariants(): Record<string, string> {
  function grab(name: string) {
    const start = webgpuSource.indexOf("var " + name + " = [");
    assert.notEqual(start, -1, `${name} moved; update this loader`);
    const end = webgpuSource.indexOf("\n  ];", start);
    assert.notEqual(end, -1);
    return webgpuSource.slice(start, end + 5);
  }
  const preambleStart = webgpuSource.indexOf("function sceneWebGPUPostPrecisionPreamble");
  assert.notEqual(preambleStart, -1);
  const preamble = webgpuSource.slice(preambleStart, webgpuSource.indexOf("var WGSL_POST_BLUR_BODY"));
  const sandbox: Context = {};
  vm.runInNewContext(
    [
      preamble,
      grab("WGSL_POST_BLUR_BODY"),
      grab("WGSL_POST_FXAA_BODY"),
      "out = {",
      "  blurF32: sceneWebGPUPostShaderSource(WGSL_POST_BLUR_BODY, false),",
      "  blurF16: sceneWebGPUPostShaderSource(WGSL_POST_BLUR_BODY, true),",
      "  fxaaF32: sceneWebGPUPostShaderSource(WGSL_POST_FXAA_BODY, false),",
      "  fxaaF16: sceneWebGPUPostShaderSource(WGSL_POST_FXAA_BODY, true),",
      "};",
    ].join("\n"),
    sandbox,
  );
  return sandbox.out;
}

const variants = loadShaderVariants();

// --- The variant is a preamble, not a second copy ----------------------------

test("the f32 and f16 variants differ only in the preamble", () => {
  for (const [f32Name, f16Name] of [["blurF32", "blurF16"], ["fxaaF32", "fxaaF16"]]) {
    const f32Body = variants[f32Name].split("\n").slice(3).join("\n");
    const f16Body = variants[f16Name].split("\n").slice(4).join("\n");
    assert.equal(f32Body, f16Body, `${f16Name} must reuse the ${f32Name} body verbatim`);
  }
});

test("the f16 variant enables the extension before anything else", () => {
  for (const name of ["blurF16", "fxaaF16"]) {
    const lines = variants[name].split("\n");
    assert.equal(lines[0], "enable f16;", "WGSL requires enable directives first");
    assert.equal(lines[1], "alias pf = f16;");
    assert.equal(lines[2], "alias pf3 = vec3h;");
  }
});

test("the f32 variant carries no f16 type anywhere", () => {
  for (const name of ["blurF32", "fxaaF32"]) {
    assert.ok(!variants[name].includes("f16"), `${name} must be free of f16`);
    assert.ok(!variants[name].includes("vec3h"), `${name} must be free of vec3h`);
    assert.match(variants[name], /alias pf = f32;/);
  }
});

// --- The bounded-range argument ----------------------------------------------

test("scene, bloom, and reconstructed post color use the HDR intermediate format", () => {
  assert.match(webgpuSource, /function wgpuCreatePostProcessor\([^)]*\) \{\s*var targetFormat = "rgba16float"/);
  assert.match(webgpuSource, /sceneTex = device\.createTexture\(\{ size: \[width, height, 1\], format: targetFormat/);
  assert.match(webgpuSource, /label: "gosx-post-color", size: \[width, height, 1\], format: targetFormat/);
  const bloomStart = webgpuSource.indexOf("function ensureBloomPingPong(");
  const bloomBody = webgpuSource.slice(bloomStart, bloomStart + 900);
  assert.match(bloomBody, /pingPongA = device\.createTexture\(\{ size: \[w, h, 1\], format: targetFormat/);
  assert.match(bloomBody, /pingPongB = device\.createTexture\(\{ size: \[w, h, 1\], format: targetFormat/);
});

test("the blur weights sum to one, so the half-precision accumulator cannot overflow", () => {
  assert.match(variants.blurF32, /pf\(weight \* params\.weight\)/, "each read is scaled before it is added");
  const from = webgpuSource.indexOf("function sceneBloomBlur(");
  assert.notEqual(from, -1);
  const blur: (radius?: number) => number[] = vm.runInNewContext(ts.transpile(webgpuSource.slice(from, webgpuSource.indexOf("\n}\n", from) + 2))
    + "\nsceneBloomBlur", { sceneNumber: (value: unknown, fallback: number) => Number.isFinite(value) ? value : fallback });
  let widest = 0;
  assert.deepEqual(blur(), blur(5), "the default radius");
  for (const radius of [0, 1, 2.5, 5, 12, 24, 38, 60, 200]) {
    const [step, sigma, weight] = blur(radius);
    const pairs = Math.ceil(Math.fround(sigma * 1.25));
    let total = 1;
    for (let i = 1; i <= 2 * pairs; i++) total += 2 * Math.exp(-i * i / (2 * sigma * sigma));
    assert.ok(Math.abs(total * weight - 1) < 1e-6, `radius ${radius}: the reads add up to ${total * weight}`);
    assert.ok(pairs >= 1 && pairs <= 30, `radius ${radius} reads ${pairs} pairs`);
    assert.equal(step > 1, radius > 38.1, `radius ${radius} has step ${step}`);
    if (radius > 0) {
      assert.ok(step * sigma > widest, `radius ${radius} must blur more than the one before`);
      widest = step * sigma;
    }
    if (radius === 5) assert.ok(Math.abs(step * sigma - 3.15) < 1e-5);
  }
});

test("the stages where half precision bites are still f32", () => {
  // Tone mapping multiplies by exposure before clamping, so it handles values
  // above 1 by design. SSAO and DOF reconstruct view-space depth. None of the
  // three may carry the f16 aliases.
  // DOF ships in the on-demand WebGPU post-effects chunk (dof-wgpu.ts).
  const dofSource = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "runtime", "scene3d", "dof-wgpu.ts"), "utf8");
  for (const [name, source] of [["WGSL_POST_SSAO_FRAGMENT", webgpuSource], ["WGSL_POST_DOF_FRAGMENT", dofSource]]) {
    const start = source.indexOf("var " + name + " = [");
    assert.notEqual(start, -1, `${name} must still exist`);
    const body = source.slice(start, source.indexOf("].join(\"\\n\");", start));
    assert.ok(!body.includes("pf3("), `${name} must stay f32`);
    assert.ok(!body.includes("enable f16"), `${name} must stay f32`);
  }
  const toneMap = loadBuiltinPostShaders().WGSL_POST_TONEMAPPING_FRAGMENT;
  assert.ok(toneMap.includes("f32"), "generated tone mapping uses f32");
  assert.ok(!toneMap.includes("enable f16"), "generated tone mapping must stay f32");
  // And the PBR fragment, where a GGX alpha squared at low roughness underflows
  // the smallest normal f16.
  assert.ok(!webgpuSource.includes("enable f16;\",\n    \"alias"), "the PBR shader must not enable f16");
});

// --- Variant selection ------------------------------------------------------

function loadPrecisionMode(): PrecisionFixture {
  const startMark = "  function sceneWebGPUDeviceHasF16(";
  const endMark = "  function sceneWebGPUPostFrameContext(";
  const start = webgpuSource.indexOf(startMark);
  assert.notEqual(start, -1, "the precision helpers moved; update this loader");
  const body = webgpuSource.slice(start, webgpuSource.indexOf(endMark, start));
  const sandbox: Context = { window: {} };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(body + "\nout = { hasF16: sceneWebGPUDeviceHasF16, mode: sceneWebGPUPostPrecisionMode };", sandbox);
  return { api: sandbox.out, win: sandbox.window };
}

function deviceWith(features: string[]) {
  return { features: { has: (name: string) => features.includes(name) } };
}

test("a device that negotiated shader-f16 gets the half-precision chain", () => {
  const { api } = loadPrecisionMode();
  assert.equal(api.mode(deviceWith(["shader-f16"])), "f16");
});

test("a device without shader-f16 falls back honestly", () => {
  const { api } = loadPrecisionMode();
  assert.equal(api.mode(deviceWith(["timestamp-query"])), "f32");
  assert.equal(api.mode(deviceWith([])), "f32");
  assert.equal(api.mode(null), "f32");
  assert.equal(api.mode({}), "f32");
  // A device whose features set has no has() method must not be guessed at.
  assert.equal(api.mode({ features: ["shader-f16"] }), "f32");
});

test("a page can force f32 even on a device that supports f16", () => {
  const { api, win } = loadPrecisionMode();
  win.__gosx_scene3d_webgpu_post_f16 = false;
  assert.equal(api.mode(deviceWith(["shader-f16"])), "f32-forced");
});

test("the post processor resolves the variant once, not per frame", () => {
  const start = webgpuSource.indexOf("function wgpuCreatePostProcessor(");
  assert.notEqual(start, -1);
  const head = webgpuSource.slice(start, start + 500);
  assert.match(head, /var postPrecisionMode = sceneWebGPUPostPrecisionMode\(device\);/,
    "resolving per frame would call into the device features set every frame");
  assert.match(head, /var postUsesF16 = postPrecisionMode === "f16";/);
});

test("the precision mode reaches the diagnostics attributes", () => {
  assert.ok(webgpuSource.includes("data-gosx-scene3d-webgpu-post-precision"));
  assert.match(webgpuSource, /postPrecision: postPrecisionMode/);
});

// --- Compilation (skipped when naga is absent) -------------------------------

function nagaAvailable() {
  try {
    execFileSync("naga", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const hasNaga = nagaAvailable();

test(
  "all four post variants validate, and lower to SPIR-V and MSL",
  { skip: hasNaga ? false : "naga is not on PATH" },
  () => {
    // Validation alone misses constructs a backend rejects. The light agent
    // found real issues by lowering; do the same for both precisions.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-f16-wgsl-"));
    try {
      for (const [name, code] of Object.entries(variants)) {
        const file = path.join(dir, name + ".wgsl");
        fs.writeFileSync(file, code);
        execFileSync("naga", [file], { stdio: ["ignore", "pipe", "pipe"] });
        execFileSync("naga", [file, path.join(dir, name + ".spv")], { stdio: ["ignore", "pipe", "pipe"] });
        execFileSync("naga", [file, path.join(dir, name + ".metal")], { stdio: ["ignore", "pipe", "pipe"] });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

// Inspect the HLSL output too: valid WGSL can still lower to duplicate array
// constructor definitions, which DXC rejects when Firefox uses the DX12 path.
function loadBuiltinPostShaders(): Record<string, string> {
  const statements = [];
  const names = [];
  const tree = ts.createSourceFile("webgpu.js", webgpuSource, ts.ScriptTarget.Latest, true);
  for (const node of tree.statements) {
    if (ts.isFunctionDeclaration(node) &&
        (["sceneWebGPUPostPrecisionPreamble", "sceneWebGPUPostShaderSource"] as Array<string | undefined>).includes(node.name?.text)) {
      statements.push(node.getText(tree));
    }
    if (!ts.isVariableStatement(node)) continue;
    for (const declaration of node.declarationList.declarations) {
      const name = declaration.name.getText(tree);
      if (!name.startsWith("WGSL_POST_") && name !== "WGSL_ENCODE_SRGB" && name !== "POST_DEPTH_VIEW_WGSL" && !name.startsWith("SCENE_SELENA_")) continue;
      statements.push(`var ${name} = ${declaration.initializer!.getText(tree)};`);
      if (name.startsWith("WGSL_POST_") && !name.endsWith("_BODY")) names.push(name);
    }
  }
  const context: Context = {};
  vm.runInNewContext(statements.join("\n") + `\nshaders = { ${names.join(", ")} };`, context);
  return context.shaders;
}

test("all built-in post shaders lower to HLSL without duplicate constructors", {
  skip: !hasNaga && process.env.GOSX_REQUIRE_NAGA_HLSL !== "1" ? "naga is not on PATH" : false,
}, () => {
  const shaders = loadBuiltinPostShaders();
  assert.ok(Object.keys(shaders).length >= 13, "cover every built-in post shader and both precisions");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-post-hlsl-"));
  try {
    for (const [name, code] of Object.entries(shaders)) {
      const input = path.join(directory, name + ".wgsl");
      const output = path.join(directory, name + ".hlsl");
      fs.writeFileSync(input, code);
      execFileSync("naga", [input, output], { stdio: ["ignore", "pipe", "pipe"] });
      const hlsl = fs.readFileSync(output, "utf8");
      const constructors = [...hlsl.matchAll(/^\s*[\w<>]+(?:\s*\[[^\]]+\])?\s+(Construct\w+)\s*\([^;{}]*\)\s*\{/gm)]
        .map(match => match[1]);
      assert.equal(new Set(constructors).size, constructors.length,
        `${name}: HLSL must not redefine an array constructor`);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
