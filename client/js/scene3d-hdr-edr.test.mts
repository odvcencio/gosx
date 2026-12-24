"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ts = require("../runtime/node_modules/typescript");

const helpersPath = path.join(__dirname, "../runtime/scene3d/webgpu-helpers.ts");
const postShadersPath = path.join(__dirname, "../runtime/scene3d/webgpu-post-shaders.ts");
const postfxPath = path.join(__dirname, "../runtime/scene3d/webgpu-postfx.ts");
const presentPath = path.join(__dirname, "../runtime/scene3d/webgpu-present.ts");
const selPath = path.join(__dirname, "../runtime/scene3d/post/compose-present.sel");

const helpersSource = fs.readFileSync(helpersPath, "utf8");
// The colour-space matrices are shared with WebGL2 in the backend shim.
const sharedSource = fs.readFileSync(path.join(__dirname, "bootstrap-src/16c3-scene-data-texture-shims.ts"), "utf8");
const postShadersSource = fs.readFileSync(postShadersPath, "utf8");
const postfxSource = fs.readFileSync(postfxPath, "utf8");
const presentSource = fs.readFileSync(presentPath, "utf8");
const selSource = fs.readFileSync(selPath, "utf8");

function transpileAndCheck(source: string, fileName: string, strictNoImplicitAny: boolean): string {
  const result = ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      strict: strictNoImplicitAny,
      noImplicitAny: strictNoImplicitAny,
    },
    reportDiagnostics: true,
  });
  const errors = (result.diagnostics || []).filter(
    (diagnostic: { category: number }) => diagnostic.category === ts.DiagnosticCategory.Error,
  );
  assert.deepEqual(
    errors.map((diagnostic: { messageText: unknown }) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    ),
    [],
    `${fileName} should transpile without errors`,
  );
  return result.outputText;
}

function checkNoImplicitAnySlice(
  source: string,
  fileName: string,
  startMarker: string,
  endMarker: string | undefined,
  prelude: string,
): void {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `start marker not found in ${fileName}: ${startMarker}`);
  const end = endMarker ? source.indexOf(endMarker, start) : source.length;
  assert.ok(end > start, `end marker not found in ${fileName}: ${endMarker}`);
  const snippet = source.slice(start, end);
  const host = ts.createCompilerHost({
    target: ts.ScriptTarget.ES2020,
    noImplicitAny: true,
    strictNullChecks: true,
    skipLibCheck: true,
    lib: ["lib.es2020.d.ts", "lib.dom.d.ts"],
  });
  const origGetSourceFile = host.getSourceFile.bind(host);
  const virtualName = path.join(__dirname, `__hdr_edr_check_${path.basename(fileName)}`);
  host.getSourceFile = (name: string, languageVersion: number) => {
    if (name === virtualName) {
      return ts.createSourceFile(name, prelude + "\n" + snippet, languageVersion);
    }
    return origGetSourceFile(name, languageVersion);
  };
  const program = ts.createProgram([virtualName], {
    target: ts.ScriptTarget.ES2020,
    noImplicitAny: true,
    strictNullChecks: true,
    skipLibCheck: true,
    noEmit: true,
    lib: ["lib.es2020.d.ts", "lib.dom.d.ts"],
  }, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(
    (d: { file?: { fileName: string } }) => d.file?.fileName === virtualName,
  );
  assert.deepEqual(
    diagnostics.map((d: { messageText: unknown }) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    [],
    `${fileName} new HDR/EDR code must have zero strict TS / implicit-any diagnostics`,
  );
}

const runtime: Record<string, any> = {
  window: {},
  sceneNumber(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  },
};
vm.runInNewContext(transpileAndCheck(sharedSource + "\n" + helpersSource, helpersPath, false), runtime, { filename: helpersPath });
vm.runInNewContext(transpileAndCheck(postShadersSource, postShadersPath, false), runtime, { filename: postShadersPath });
vm.runInNewContext(transpileAndCheck(postfxSource, postfxPath, false), runtime, { filename: postfxPath });
vm.runInNewContext(transpileAndCheck(presentSource, presentPath, false), runtime, { filename: presentPath });

function assertVectorClose(actual: ArrayLike<number>, expected: readonly number[], epsilon = 1e-6): void {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= epsilon,
      `channel ${i}: expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

// Reference evaluator mirroring client/runtime/scene3d/post/compose-present.sel.
type Vec3 = [number, number, number];
const clamp = (x: number, lo: number, hi: number): number => Math.min(Math.max(x, lo), hi);
const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const encodeSRGBRef = (c: Vec3): Vec3 =>
  c.map((v) => {
    const x = Math.max(v, 0);
    return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  }) as Vec3;
const acesRef = (c: Vec3): Vec3 =>
  c.map((x) => (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)) as Vec3;
const filmicRef = (c: Vec3): Vec3 =>
  c.map((x) => {
    const y = Math.max(0, x - 0.004);
    return (y * (6.2 * y + 0.5)) / (y * (6.2 * y + 1.7) + 0.06);
  }) as Vec3;
const gtRef = (c: Vec3, a: number): Vec3 =>
  c.map((x) => {
    const cx = clamp(Number.isNaN(x) ? 0 : x, 0, 1024);
    const l0 = (0.78 * 0.4) / a;
    const s0 = 0.22 + l0;
    const s1 = 0.22 + a * l0;
    const w0 = 1 - smoothstep(0, 0.22, cx);
    const w2 = cx >= s0 ? 1 : 0;
    const w1 = 1 - w0 - w2;
    const toe = 0.22 * Math.pow(cx / 0.22, 1.33);
    const shoulder = 1 - (1 - s1) * Math.exp((-a / (1 - s1)) * (cx - s0));
    return toe * w0 + (0.22 + a * (cx - 0.22)) * w1 + shoulder * w2;
  }) as Vec3;
const agxRef = (c: Vec3): Vec3 => {
  const a: Vec3 = [Math.max(c[0], 0), Math.max(c[1], 0), Math.max(c[2], 0)];
  const inset: Vec3 = [
    dot3([0.8425, 0.0784, 0.0792], a),
    dot3([0.0423, 0.8785, 0.0792], a),
    dot3([0.0424, 0.0784, 0.8791], a),
  ];
  const x = inset.map((v) => clamp((Math.log2(Math.max(v, 1e-4)) + 12.47393) / 16.5, 0, 1)) as Vec3;
  const y = x.map((v) => ((((15.5 * v - 40.14) * v + 31.96) * v - 6.868) * v + 0.4298) * v * v + 0.1191 * v - 0.0023) as Vec3;
  const out: Vec3 = [
    dot3([1.1969, -0.0980, -0.0990], y),
    dot3([-0.0529, 1.1519, -0.0990], y),
    dot3([-0.0530, -0.0980, 1.1511], y),
  ];
  return out.map((v) => Math.pow(Math.max(v, 0), 2.2)) as Vec3;
};
const pbrNeutralRef = (c: Vec3): Vec3 => {
  const x = Math.min(c[0], c[1], c[2]);
  const off = x < 0.08 ? x - 6.25 * x * x : 0.04;
  const s: Vec3 = [c[0] - off, c[1] - off, c[2] - off];
  const p = Math.max(s[0], s[1], s[2]);
  if (p < 0.76) return s;
  const q = Math.max(p, 0.76);
  const np = 1 - 0.0576 / (q - 0.52);
  const g = 1 - 1 / (0.15 * (q - np) + 1);
  return s.map((v) => (v * (np / q)) * (1 - g) + np * g) as Vec3;
};

function applyCurve(mode: number, c: Vec3, contrast: number): Vec3 {
  if (mode === 0) return [c[0], c[1], c[2]];
  if (mode === 2) return c.map((v) => v / (v + 1)) as Vec3;
  if (mode === 3) return filmicRef(c);
  if (mode === 5) return gtRef(c, Math.max(contrast, 0.01));
  if (mode === 6) return agxRef(c);
  if (mode === 7) return pbrNeutralRef(c);
  return acesRef(c);
}

function evalComposePresent(input: Vec3, uniforms: number[]): Vec3 {
  const mode = Math.trunc(uniforms[4]);
  const exposure = uniforms[5];
  const contrast = uniforms[6];
  const rawHeadroom = uniforms[7];
  const encodeSRGB = uniforms[8];
  const clampNeg = uniforms[9];
  const gamutMode = uniforms[11];
  const exposed: Vec3 = [input[0] * exposure, input[1] * exposure, input[2] * exposure];
  const color: Vec3 = clampNeg > 0
    ? [Math.max(exposed[0], 0), Math.max(exposed[1], 0), Math.max(exposed[2], 0)]
    : exposed;
  const edrHeadroom = rawHeadroom > 1 ? Math.min(rawHeadroom, 16) : 1;
  const isEDR = edrHeadroom > 1;
  let mapped = applyCurve(mode, color, contrast);
  // Extended range adds only what lies above 1.
  if (isEDR && mode !== 0) {
    mapped = mapped.map((v, i) => {
      const highlight = Math.max(color[i]! - 1, 0);
      return v + highlight / (highlight + 1) * (edrHeadroom - 1);
    }) as Vec3;
  }
  mapped = mapped.map((v) => clamp(v, 0, isEDR ? edrHeadroom : 1)) as Vec3;
  if (gamutMode > 0.5) {
    mapped = runtime.sceneWebGPUMapLinearDisplayP3Gamut(
      runtime.sceneLinearSRGBToDisplayP3(mapped),
      edrHeadroom,
    );
  }
  if (encodeSRGB > 0 && mode !== 3) {
    mapped = encodeSRGBRef(mapped);
  }
  return mapped;
}

test("new HDR/EDR helpers and uniform packer are strict-TS clean (no implicit any)", () => {
  checkNoImplicitAnySlice(
    helpersSource,
    "webgpu-helpers.ts",
    "function sceneWebGPUNormalizeGamutMode",
    "  // Environment.LightModel",
    [
      "declare function sceneWebGPUCanvasToneMappingMode(value: unknown): string;",
      "declare function sceneLinearSRGBToDisplayP3(rgb: ArrayLike<number>): [number, number, number];",
    ].join("\n"),
  );
  checkNoImplicitAnySlice(
    postfxSource,
    "webgpu-postfx.ts",
    "interface WGPUPostfxComposePresentation",
    undefined,
    [
      "declare function sceneNumber(value: unknown, fallback: number): number;",
      "declare function sceneWebGPUToneMapMode(mode: unknown): number;",
      "declare function sceneWebGPUCanvasColorSpace(value: unknown): string;",
      "declare function sceneWebGPUCanvasToneMappingMode(value: unknown): string;",
      "declare function sceneWebGPUCanvasEDRHeadroom(toneMappingMode: unknown, explicitHeadroom?: unknown): number;",
      "declare function sceneWebGPUNormalizeGamutMode(value: unknown): number;",
    ].join("\n"),
  );
});

test("compose-present.sel encodes edrHeadroom and gamutMode contract cleanly", () => {
  assert.match(selSource, /param presentParams : vec4\s*\/\/[^\n]*edrHeadroom/);
  assert.match(selSource, /param displayParams : vec4\s*\/\/[^\n]*gamutMode/);
  assert.match(selSource, /let edrHeadroom = presentParams\.w > 1\.0 \? min\(presentParams\.w, 16\.0\) : 1\.0/);
  assert.match(selSource, /if \(displayParams\.w > 0\.5\)/);
  assert.match(selSource, /mapDisplayP3Gamut\(linearSRGBToDisplayP3\(mapped\), edrHeadroom\)/);
  assert.match(selSource, /0\.82259287, 0\.17753395, 0\.0\)[^\n]*1\.00012682/);
  assert.match(selSource, /0\.03319951, 0\.96678350, 0\.0\)[^\n]*0\.99998301/);
  assert.match(selSource, /0\.01708535, 0\.07239572, 0\.91030148\)[^\n]*0\.99978255/);
  assert.match(selSource, /vec3f\(0\.22897456, 0\.69173852, 0\.07928691\)/);
});

test("SDR default parity holds across all tone-map modes and helpers", () => {
  const modes = ["linear", "aces", "reinhard", "filmic", "gt", "agx", "pbr_neutral"];
  const sample: Vec3 = [0.25, 0.8, 2.4];

  for (const modeName of modes) {
    const uniforms: number[] = Array.from(runtime.wgpuPostfxComposePresentUniforms({ mode: modeName, exposure: 1.0, contrast: 1.1 }));
    assert.equal(uniforms.length, 12);
    assert.deepEqual(uniforms.slice(0, 4), [0, 0, 0, 0]);
    assert.equal(uniforms[7], 0, `${modeName}: default edrHeadroom must pack as 0`);
    assert.deepEqual(uniforms.slice(8), [1, 0, 0, 0], `${modeName}: default displayParams must stay [1,0,0,0]`);

    // Legacy SDR evaluation without any EDR/P3 branches.
    const modeCode = runtime.sceneWebGPUToneMapMode(modeName);
    const legacyLinear = applyCurve(modeCode, sample, 1.1).map((v) => clamp(v, 0, 1)) as Vec3;
    const legacy = modeCode === 3 ? legacyLinear : encodeSRGBRef(legacyLinear);
    assert.deepEqual(evalComposePresent(sample, uniforms), legacy, `${modeName}: SDR output must be bit-identical`);

    // Any edrHeadroom <= 1.0 (or NaN) must stay bit-identical to SDR default.
    for (const h of [0, 0.5, 1.0, -3.0, NaN]) {
      const clampedUniforms = [...uniforms];
      clampedUniforms[7] = h;
      assert.deepEqual(evalComposePresent(sample, clampedUniforms), legacy);
    }
  }

  assert.deepEqual(Array.from(runtime.sceneWebGPUPostfxColorVector([0.125, 0.5, 0.875])), [0.125, 0.5, 0.875]);
  assert.deepEqual(Array.from(runtime.sceneWebGPUPostfxColorVector([0.125, 0.5, 0.875], 0, 4)), [0.125, 0.5, 0.875]);
});

test("edrHeadroom > 1.0 preserves extended linear range up to headroom", () => {
  const hdr: Vec3 = [2.5, 4.0, 12.0];
  const sdrLinear = evalComposePresent(
    hdr,
    runtime.wgpuPostfxComposePresentUniforms({ mode: "linear", encodeSRGB: false }, { colorSpace: "srgb", toneMappingMode: "standard" }),
  );
  assert.deepEqual(sdrLinear, [1, 1, 1]);

  const edrLinear = evalComposePresent(
    hdr,
    runtime.wgpuPostfxComposePresentUniforms(
      { mode: "linear", encodeSRGB: false },
      { colorSpace: "srgb", toneMappingMode: "extended", edrHeadroom: 4 },
    ),
  );
  assert.deepEqual(edrLinear, [2.5, 4.0, 4.0]);

  // Bounded tone-map modes reach above 1.0 and stay bounded by headroom.
  for (const modeName of ["aces", "reinhard", "filmic", "gt", "agx", "pbr_neutral"]) {
    const out = evalComposePresent(
      [10, 10, 10],
      runtime.wgpuPostfxComposePresentUniforms(
        { mode: modeName, encodeSRGB: false },
        { colorSpace: "srgb", toneMappingMode: "extended", edrHeadroom: 4 },
      ),
    );
    assert.ok(out.every((v) => v > 1.0 && v <= 4.0), `${modeName} EDR highlight should sit in (1, 4], got ${out}`);
  }

  // Headroom is capped at 16.
  const capped = evalComposePresent(
    [20, 20, 20],
    runtime.wgpuPostfxComposePresentUniforms(
      { mode: "linear", encodeSRGB: false },
      { colorSpace: "srgb", toneMappingMode: "extended", edrHeadroom: 64 },
    ),
  );
  assert.deepEqual(capped, [16, 16, 16]);
});

test("Display-P3 matrix math preserves neutrals, round-trips, and gamut-maps safely", () => {
  const convert = runtime.sceneLinearSRGBToDisplayP3;
  assertVectorClose(convert([1, 0, 0]), [0.82259287 / 1.00012682, 0.03319951 / 0.99998301, 0.01708535 / 0.99978255]);
  assertVectorClose(convert([0, 1, 0]), [0.17753395 / 1.00012682, 0.96678350 / 0.99998301, 0.07239572 / 0.99978255]);
  assertVectorClose(convert([0, 0, 1]), [0, 0, 0.91030148 / 0.99978255]);
  assertVectorClose(convert([1, 1, 1]), [1, 1, 1]);
  assertVectorClose(convert([0.25, 0.25, 0.25]), [0.25, 0.25, 0.25]);
  assertVectorClose(runtime.sceneLinearDisplayP3ToSRGB(convert([0.2, 0.4, 0.7])), [0.2, 0.4, 0.7]);

  const source: Vec3 = [1.2, -0.1, 0.4];
  const mapped: Vec3 = runtime.sceneWebGPUMapLinearDisplayP3Gamut(source, 1);
  assert.ok(mapped.every((ch) => Number.isFinite(ch) && ch >= 0 && ch <= 1));
  const weights: Vec3 = [0.22897456, 0.69173852, 0.07928691];
  const wsum = weights[0] + weights[1] + weights[2];
  const luma = (c: Vec3): number => dot3(c, weights) / wsum;
  assert.ok(Math.abs(luma(mapped) - luma(source)) < 1e-6);
  assert.ok(mapped[0] - mapped[1] < source[0] - source[1]);

  const invalid: Vec3 = runtime.sceneWebGPUMapLinearDisplayP3Gamut([NaN, Infinity, -Infinity], 1);
  assert.ok(invalid.every((ch) => Number.isFinite(ch) && ch >= 0 && ch <= 1));

  // Extended HDR neutral in Display-P3 preserves value above 1.0.
  const hdrP3: Vec3 = runtime.sceneWebGPUPostfxColorVector([2.2, 2.2, 2.2], "display-p3", 4);
  assertVectorClose(hdrP3, [2.2, 2.2, 2.2]);

  // Display-P3 ComposePresent pass converts linear sRGB red into P3 coordinates.
  const p3Red = evalComposePresent(
    [1, 0, 0],
    runtime.wgpuPostfxComposePresentUniforms(
      { mode: "linear", encodeSRGB: false },
      { colorSpace: "display-p3", toneMappingMode: "standard" },
    ),
  );
  assertVectorClose(p3Red, convert([1, 0, 0]));
});

test("wgpuPostfxComposePresentUniforms packs colorSpace, toneMappingMode, and display flags", () => {
  // sRGB + standard
  assert.deepEqual(
    Array.from(runtime.wgpuPostfxComposePresentUniforms(
      { mode: "aces", exposure: 1.5, contrast: 1.2 },
      { colorSpace: "srgb", toneMappingMode: "standard" },
    )),
    [0, 0, 0, 0, 1, 1.5, 1.2, 0, 1, 0, 0, 0],
  );

  // display-p3 + standard
  assert.deepEqual(
    Array.from(runtime.wgpuPostfxComposePresentUniforms(
      { mode: "reinhard", exposure: 1.0, contrast: 1.0 },
      { colorSpace: "display-p3", toneMappingMode: "standard" },
    )),
    [0, 0, 0, 0, 2, 1.0, 1.0, 0, 1, 0, 0, 1],
  );

  // sRGB + extended (default headroom 4)
  assert.deepEqual(
    Array.from(runtime.wgpuPostfxComposePresentUniforms(
      { mode: "gt", exposure: 0.8, contrast: 1.1 },
      { colorSpace: "srgb", toneMappingMode: "extended" },
    )),
    [0, 0, 0, 0, 5, 0.8, 1.1, 4, 1, 0, 0, 0],
  );

  // display-p3 + extended + explicit headroom
  assert.deepEqual(
    Array.from(runtime.wgpuPostfxComposePresentUniforms(
      { mode: "linear", encodeSRGB: false, clampNegative: true, forceAlphaOne: true },
      { colorSpace: "display-p3", toneMappingMode: "extended", edrHeadroom: 2.5 },
    )),
    [0, 0, 0, 0, 0, 1.0, 1.0, 2.5, 0, 1, 1, 1],
  );

  // Effect edrHeadroom overrides presentation edrHeadroom; <=1 packs as 0.
  assert.equal(
    runtime.wgpuPostfxComposePresentUniforms(
      { mode: "aces", edrHeadroom: 6 },
      { colorSpace: "display-p3", toneMappingMode: "extended", edrHeadroom: 2 },
    )[7],
    6,
  );
  assert.equal(
    runtime.wgpuPostfxComposePresentUniforms(
      { mode: "aces", edrHeadroom: 1 },
      { colorSpace: "display-p3", toneMappingMode: "extended", edrHeadroom: 4 },
    )[7],
    0,
  );
  // Standard toneMappingMode ignores explicit headroom > 1.
  assert.equal(
    runtime.wgpuPostfxComposePresentUniforms(
      { mode: "aces", edrHeadroom: 4 },
      { colorSpace: "srgb", toneMappingMode: "standard" },
    )[7],
    0,
  );
});

test("the canvas presentation decides what the tone-mapping pass adds", () => {
  const literal = () => [0, 0, 0, 0, 1, 1, 1, 0, 1, 0, 0, 0];
  const cases: Array<[Record<string, unknown> | undefined, number[]]> = [
    [undefined, [0, 1, 0]],
    [{ colorSpace: "srgb", toneMappingMode: "standard" }, [0, 1, 0]],
    [{ colorSpace: "display-p3", toneMappingMode: "" }, [0, 1, 1]],
    [{ colorSpace: "srgb", toneMappingMode: "extended", edrHeadroom: 3 }, [3, 1, 0]],
    [{ colorSpace: "srgb", toneMappingMode: "extended" }, [4, 1, 0]],
  ];
  for (const [presentation, want] of cases) {
    const values = runtime.wgpuPostfxPresent(literal(), { mode: "aces" }, presentation);
    assert.deepEqual([values[7], values[8], values[11]], want, JSON.stringify(presentation));
  }

  // Extended range is used only where the screen can show it.
  for (const [high, want] of [[true, "extended"], [false, "standard"]] as const) {
    runtime.window.matchMedia = () => ({ matches: high });
    assert.equal(runtime.sceneWebGPUDisplayToneMappingMode("extended"), want);
  }
  delete runtime.window.matchMedia;
});

test("the offscreen worker is told whether the screen shows high dynamic range", () => {
  const read = (file: string) => transpileAndCheck(fs.readFileSync(path.join(__dirname, "../runtime/scene3d", file), "utf8"), file, false);
  const page = { document: { baseURI: "https://site.test/" }, window: { devicePixelRatio: 1, matchMedia: (query: string) => ({ matches: query === "(dynamic-range: high)" }) }, JSON, Number, Boolean };
  vm.createContext(page);
  vm.runInContext(read("mount-offscreen.ts").match(/function sceneOffscreenWorkerOptions[\s\S]*?\n\}/)![0], page);
  const options = vm.runInContext("sceneOffscreenWorkerOptions({}, {}, {})", page);
  for (const [highDynamicRange, want] of [[options.highDynamicRange, true], [false, false]]) {
    const scope: any = { location: { href: "https://site.test/" }, fetch() {}, createImageBitmap() {}, URL, options: { highDynamicRange } };
    vm.createContext(scope);
    vm.runInContext(read("offscreen-worker-scene.mts").match(/function installSceneWorkerRealm[\s\S]*?\n\}/)![0] + "\ninstallSceneWorkerRealm(globalThis, options)", scope);
    assert.equal(scope.matchMedia("(dynamic-range: high)").matches, want);
    assert.equal(scope.matchMedia("(prefers-reduced-motion: reduce)").matches, false);
  }
});
