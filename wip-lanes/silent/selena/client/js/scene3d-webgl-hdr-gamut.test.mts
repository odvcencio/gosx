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

const postfxPath = path.join(__dirname, "../runtime/scene3d/webgl-postfx.ts");
// The colour-space matrices are shared with WebGPU in the backend shim.
const sharedPath = path.join(__dirname, "bootstrap-src/16c3-scene-data-texture-shims.ts");
const postfxSource = fs.readFileSync(sharedPath, "utf8") + "\n" + fs.readFileSync(postfxPath, "utf8");
const transpiled = ts.transpileModule(postfxSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
  reportDiagnostics: true,
});
const syntaxErrors = (transpiled.diagnostics || []).filter((diagnostic: any) => diagnostic.category === ts.DiagnosticCategory.Error);
assert.deepEqual(syntaxErrors.map((diagnostic: any) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
type PostfxRuntime = {
  window: Record<string, unknown>;
  sceneWebGLPostfxColorVector: (rgb: ArrayLike<number>, gamutMode?: unknown, edrHeadroom?: number) => [number, number, number];
  sceneLinearSRGBToDisplayP3: (rgb: ArrayLike<number>) => [number, number, number];
  sceneLinearDisplayP3ToSRGB: (rgb: ArrayLike<number>) => [number, number, number];
  sceneWebGLMapLinearDisplayP3Gamut: (rgb: ArrayLike<number>, edrHeadroom?: number) => [number, number, number];
  sceneWebGLPostfxRCASSource: () => string;
};
const runtime = { window: {} } as PostfxRuntime;
vm.runInNewContext(transpiled.outputText, runtime, { filename: postfxPath });

function assertVectorClose(actual: ArrayLike<number>, expected: ArrayLike<number>, epsilon = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= epsilon,
      `channel ${i}: expected ${expected[i]}, got ${actual[i]}`);
  }
}

test("default postfx color vector preserves SDR sRGB values", () => {
  const color = [0.125, 0.5, 0.875];
  assert.deepEqual(Array.from(runtime.sceneWebGLPostfxColorVector(color)), color);
  assert.deepEqual(Array.from(runtime.sceneWebGLPostfxColorVector(color, 0, 4)), color);
});

test("linear sRGB primaries, white and gray convert to normalized linear Display-P3", () => {
  const convert = runtime.sceneLinearSRGBToDisplayP3;
  assertVectorClose(convert([1, 0, 0]), [0.82259287 / 1.00012682, 0.03319951 / 0.99998301, 0.01708535 / 0.99978255]);
  assertVectorClose(convert([0, 1, 0]), [0.17753395 / 1.00012682, 0.96678350 / 0.99998301, 0.07239572 / 0.99978255]);
  assertVectorClose(convert([0, 0, 1]), [0, 0, 0.91030148 / 0.99978255]);
  assertVectorClose(convert([1, 1, 1]), [1, 1, 1]);
  assertVectorClose(convert([0.25, 0.25, 0.25]), [0.25, 0.25, 0.25]);
  assertVectorClose(runtime.sceneLinearDisplayP3ToSRGB(convert([0.2, 0.4, 0.7])), [0.2, 0.4, 0.7]);
});

test("Display-P3 gamut mapping reduces out-of-gamut chroma without negative or non-finite channels", () => {
  const source = [1.2, -0.1, 0.4];
  const mapped = runtime.sceneWebGLMapLinearDisplayP3Gamut(source);
  assert.ok(mapped.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1));

  const weights = [0.22897456, 0.69173852, 0.07928691];
  const luminance = (rgb: number[]) => rgb.reduce((sum, channel, index) => sum + channel * weights[index], 0) / weights.reduce((sum, weight) => sum + weight, 0);
  assert.ok(Math.abs(luminance(mapped) - luminance(source)) < 1e-6, "mapping should preserve in-range luminance");
  assert.ok(mapped[0] - mapped[1] < source[0] - source[1], "mapping should gracefully reduce chroma");

  const invalid = runtime.sceneWebGLMapLinearDisplayP3Gamut([NaN, Infinity, -Infinity]);
  assert.ok(invalid.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1));
});

test("opt-in Display-P3 output preserves extended headroom while SDR remains unchanged", () => {
  const hdrSrgb = [2.2, 2.2, 2.2];
  assert.deepEqual(Array.from(runtime.sceneWebGLPostfxColorVector(hdrSrgb)), hdrSrgb);
  const hdrP3 = runtime.sceneWebGLPostfxColorVector(hdrSrgb, "display-p3", 4);
  assertVectorClose(hdrP3, hdrSrgb);
  assert.ok(hdrP3.some((channel) => channel > 1));

  const shader = runtime.sceneWebGLPostfxRCASSource();
  assert.match(shader, /uniform float u_gamutMode;/);
  assert.match(shader, /uniform float u_edrHeadroom;/);
  assert.match(shader, /mapDisplayP3Gamut\(linearSRGBToDisplayP3\(color\), clamp\(u_edrHeadroom/);
});
