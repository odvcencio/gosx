// What require() returns for the shared test helpers in client/js. Apart from node.d.ts,
// because tsconfig.lit2d.json reads that file too and checks with stricter rules than the helpers meet.
// The fixtures in testdata have no types of their own, so their exports are described here.
interface TexturedGLBFixture {
  buildTexturedGLB(options?: { white?: boolean }): Buffer;
  quadrantPNG(white: boolean): Buffer;
  textureColorCounts(pixels: ArrayLike<number>): Record<"red" | "green" | "blue" | "yellow", number>;
}
type CubicSplineCurve = "evalTranslation" | "translationDerivative" | "evalScale" | "scaleDerivative" | "evalRotationRaw"
  | "rotationDerivative" | "evalRotation" | "evalWeights" | "weightsDerivative" | "linearEndpointTranslation"
  | "linearEndpointWeights" | "expectedWorldPositions";
interface CubicSplineFixture extends Record<CubicSplineCurve, (seconds: number) => number[]> {
  GLB_MAGIC: number; CHUNK_TYPE_JSON: number; CHUNK_TYPE_BIN: number;
  CLIP_NAME: string; CURVE_NODE_INDEX: number; CLOCK_NODE_INDEX: number; CLIP_DURATION: number; MORPH_TARGET_COUNT: number;
  BASE_POSITIONS: number[]; BASE_NORMALS: number[]; INDICES: number[]; MORPH_DELTA_0: number[]; MORPH_DELTA_1: number[];
  evalClock(seconds: number): number;
  buildCubicSplineGLB(): Buffer;
}
interface StderrRange { name: string; startByte: number; beforeTargetCloseByte: number }
interface StderrFinding { needle: string; count: number }
interface ChromeDiagnostics {
  ownedStderrBytes: number; ownedStderrRanges: StderrRange[];
  swapFindings: StderrFinding[]; preTeardownLifecycleFindings: StderrFinding[];
}
interface BrowserDiagnosticsFixture {
  buildOwnedChromeStderrRanges(capability: { startByte: number; afterTargetCloseByte: number }, cases: StderrRange[]): StderrRange[];
  chromeDiagnosticFailures(diagnostics: ChromeDiagnostics & { scanError?: string }): string[];
  normalizeOwnedRanges(rawLength: number, ranges: StderrRange[]): StderrRange[];
  scanOwnedChromeDiagnostics(raw: Buffer, ranges: StderrRange[], swap: string[], lifecycle: string[]): ChromeDiagnostics;
}
interface RequiredModules {
  "./built-runtime.ts": import("../../js/built-runtime.ts").Exports;
  "./built-runtime.mts": typeof import("../../js/built-runtime.mts");
  "./elio-graph-test-support.ts": import("../../js/elio-graph-test-support.ts").Exports;
  "./gpu-driven-strict-harness.ts": import("../../js/gpu-driven-strict-harness.ts").Exports;
  "./host-test-source.ts": import("../../js/host-test-source.ts").Exports;
  "./runtime-camera-test-helpers.ts": import("../../js/runtime-camera-test-helpers.ts").Exports;
  "./runtime-source.ts": import("../../js/runtime-source.ts").Exports;
  "./runtime-test-harness.ts": import("../../js/runtime-test-harness.ts").Exports;
  "./scene3d-lazy-dispatch-source.ts": import("../../js/scene3d-lazy-dispatch-source.ts").Exports;
  "./scene3d-material-override-fixture.ts": import("../../js/scene3d-material-override-fixture.ts").Exports;
  "./scene3d-offscreen-rig.ts": import("../../js/scene3d-offscreen-rig.ts").Exports;
  "./scene3d-renderer-source-set.ts": import("../../js/scene3d-renderer-source-set.ts").Exports;
  "./scene3d-shader-constants.ts": import("../../js/scene3d-shader-constants.ts").Exports;
  "./scene3d-test-source.ts": import("../../js/scene3d-test-source.ts").Exports;
  "./scene3d-uniform-test-helper.ts": import("../../js/scene3d-uniform-test-helper.ts").Exports;
  "./scene3d-webgl-stream-source.ts": import("../../js/scene3d-webgl-stream-source.ts").Exports;
  "./scene3d-work-measure.ts": import("../../js/scene3d-work-measure.ts").Exports;
  "./size-budget-policy.ts": import("../../js/size-budget-policy.ts").Exports;
  "./webgpu-binding-check.mts": typeof import("../../js/webgpu-binding-check.mts");
  "./bootstrap-src/chunks.json": { chunks: { name: string; sources: string[] }[] };
  "./testdata/scene3d-browser-diagnostics.cts": BrowserDiagnosticsFixture;
  "./testdata/textured-glb-fixture.cts": TexturedGLBFixture;
  "../../js/host-test-source.ts": import("../../js/host-test-source.ts").Exports;
  "../../js/runtime-source.ts": import("../../js/runtime-source.ts").Exports;
  "../../js/runtime-test-harness.ts": import("../../js/runtime-test-harness.ts").Exports;
  "../client/js/built-runtime.ts": import("../../js/built-runtime.ts").Exports;
  "../client/js/scene3d-renderer-source-set.ts": import("../../js/scene3d-renderer-source-set.ts").Exports;
  "../client/js/testdata/cubic-spline-fixture.cts": CubicSplineFixture;
  "../client/js/testdata/textured-glb-fixture.cts": TexturedGLBFixture;
}
