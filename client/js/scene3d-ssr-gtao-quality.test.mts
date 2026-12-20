import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function loadClassic(relativePath: string, names: string[]): Record<string, any> {
  const sourcePath = path.resolve(here, relativePath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const result = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
  });
  const errors = (result.diagnostics || []).filter((diagnostic: any) => diagnostic.category === ts.DiagnosticCategory.Error);
  assert.equal(errors.length, 0, `${relativePath} should transpile as a classic script`);
  const sandbox: Record<string, any> = {
    sceneNumber: (value: unknown, fallback: number): number => typeof value === "number" && Number.isFinite(value) ? value : fallback,
  };
  vm.runInNewContext(`${result.outputText}\nglobalThis.__qualityExports = { ${names.join(", ")} };`, sandbox, { filename: sourcePath });
  return sandbox.__qualityExports as Record<string, any>;
}

const ssr = loadClassic("../runtime/scene3d/ssr-wgpu.ts", [
  "WGSL_SSR_TRACE_FRAGMENT", "WGSL_SSR_RESOLVE_FRAGMENT", "wgpuCreateSSR", "wgpuSSRPackQualityParams",
]);
const gtao = loadClassic("../runtime/scene3d/gtao-wgpu.ts", [
  "WGSL_POST_GTAO_FRAGMENT", "WGSL_POST_GTAO_TEMPORAL_FRAGMENT", "WGSL_POST_GTAO_DENOISE_FRAGMENT",
  "wgpuGTAOPackIntegrateParams", "wgpuGTAOPackTemporalParams",
]);

test("SSR exposes GGX roughness sampling with a legacy-preserving zero bias", () => {
  assert.match(ssr.WGSL_SSR_TRACE_FRAGMENT, /ggxXi.*alpha2/);
  assert.match(ssr.WGSL_SSR_TRACE_FRAGMENT, /mix\(rayDirLegacy, ggxDir, clamp\(params\.settings3\.x, 0\.0, 1\.0\)\)/);
  assert.match(ssr.wgpuCreateSSR.toString(), /wgpuSSRPackQualityParams\(traceParams, resolveParams, ef\)/);
});

test("SSR resolve bounds fireflies and clips luminance variance only when enabled", () => {
  assert.match(ssr.WGSL_SSR_RESOLVE_FRAGMENT, /fireflyLimit > 0\.0 && rawLuma > fireflyLimit/);
  assert.match(ssr.WGSL_SSR_RESOLVE_FRAGMENT, /sampleVariance = max\(0\.0/);
  assert.match(ssr.WGSL_SSR_RESOLVE_FRAGMENT, /clipSigma > 0\.0 && sampleVariance > 0\.0/);
  const packed = new Float32Array(48);
  const resolve = new Float32Array(8);
  ssr.wgpuSSRPackQualityParams(packed, resolve, {});
  assert.deepEqual(Array.from(resolve.slice(4, 6)), [0, 0]);
  ssr.wgpuSSRPackQualityParams(packed, resolve, { ggxConeBias: 0.4, fireflyLuminanceLimit: 8, resolveVarianceClipSigma: 2 });
  assert.ok(Math.abs(packed[44]! - 0.4) < 1e-6);
  assert.equal(packed[45], 8);
  assert.equal(packed[46], 2);
  assert.deepEqual(Array.from(resolve.slice(4, 6)), [8, 2]);
  assert.match(ssr.WGSL_SSR_RESOLVE_FRAGMENT, /return baseColor/);
});

test("GTAO packs optional temporal controls while retaining the legacy defaults", () => {
  const packed = new Float32Array(60);
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  gtao.wgpuGTAOPackIntegrateParams(packed, identity, identity, identity, {
    effect: { radius: 5 }, camera: {}, w: 640, h: 360, fc: 7, hasNR: false,
  });
  assert.equal(packed[48], 5);
  assert.ok(Math.abs(packed[49]! - 0.55) < 1e-6);
  assert.ok(Math.abs(packed[54]! - 1 / 640) < 1e-8);
  assert.equal(packed[59], 0);
  const temporal = new Float32Array(36);
  gtao.wgpuGTAOPackTemporalParams(temporal, {}, false);
  assert.equal(temporal[32], 0);
  assert.ok(Math.abs(temporal[33]! - 0.88) < 1e-6);
  assert.ok(Math.abs(temporal[34]! - 0.08) < 1e-6);
  assert.ok(Math.abs(temporal[35]! - 0.025) < 1e-6);
  gtao.wgpuGTAOPackTemporalParams(temporal, { temporalBlend: 0.6, temporalClamp: 0.12, temporalDepthThreshold: 0.04 }, true);
  assert.equal(temporal[32], 1);
  assert.ok(Math.abs(temporal[33]! - 0.6) < 1e-6);
  assert.ok(Math.abs(temporal[34]! - 0.12) < 1e-6);
  assert.ok(Math.abs(temporal[35]! - 0.04) < 1e-6);
});

test("GTAO uses cubic multi-bounce, horizon confidence and disocclusion-aware history clipping", () => {
  assert.match(gtao.WGSL_POST_GTAO_DENOISE_FRAGMENT, /fn gosxGTAOMultiBounce\(ao: f32, albedo: vec3f\)/);
  assert.match(gtao.WGSL_POST_GTAO_DENOISE_FRAGMENT, /gosxGTAOMultiBounce\(ao, alb\)/);
  assert.match(gtao.WGSL_POST_GTAO_FRAGMENT, /horizonConfidence = horizonConfidence \+ accessibility/);
  assert.match(gtao.WGSL_POST_GTAO_FRAGMENT, /mix\(vn, normalize\(bent\), horizonWeight\)/);
  assert.match(gtao.WGSL_POST_GTAO_TEMPORAL_FRAGMENT, /localMin = min\(localMin, neighbor\)/);
  assert.match(gtao.WGSL_POST_GTAO_TEMPORAL_FRAGMENT, /depthExpansion/);
  assert.match(gtao.WGSL_POST_GTAO_TEMPORAL_FRAGMENT, /clippedHistory/);
  assert.match(gtao.WGSL_POST_GTAO_TEMPORAL_FRAGMENT, /normalConfidence/);
});

test("Jimenez multi-bounce cubic preserves more energy for bright albedo", () => {
  const ao = 0.5;
  const albedo = 1;
  const a = 2.0404 * albedo - 0.3324;
  const b = -4.7951 * albedo + 0.6417;
  const c = 2.7552 * albedo + 0.6903;
  const multiBounce = ((ao * a + b) * ao + c) * ao;
  assert.ok(Math.abs(multiBounce - 0.8979) < 1e-6);
  assert.ok(multiBounce > ao && multiBounce < 1);
});
