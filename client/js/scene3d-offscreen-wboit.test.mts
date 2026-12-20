import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const mountBackendSource = stripTypeScriptTypes(fs.readFileSync(new URL("../runtime/scene3d/mount-backend.ts", import.meta.url), "utf8"), { mode: "strip" });
const wboitSource = stripTypeScriptTypes(fs.readFileSync(new URL("../runtime/scene3d/wboit-wgpu.ts", import.meta.url), "utf8"), { mode: "strip" });

function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unclosed function ${name}`);
}

function chooser(workerAvailable: boolean): (...args: any[]) => any {
  class TestWorker {}
  class TestCanvas {}
  if (workerAvailable) Object.assign(TestCanvas.prototype, { transferControlToOffscreen() {} });
  const makeChooser = new Function(
    "Worker",
    "HTMLCanvasElement",
    `${extractFunction(mountBackendSource, "chooseSceneBackend")}\nreturn chooseSceneBackend;`,
  ) as (worker: unknown, canvas: unknown) => (...args: any[]) => any;
  return makeChooser(TestWorker, TestCanvas);
}

const backendCaps = { capable: ["webgpu", "webgl"] };

test("offscreen worker selection is opt-in and keeps normal main-thread choices by default", () => {
  const choose = chooser(true);
  assert.deepEqual(choose(backendCaps, {}, { webgpu: true, webgl: true }), {
    backend: "webgpu", fallbackReason: "", degraded: [],
  });
  assert.deepEqual(choose(backendCaps, { offscreenWorker: true }, { webgpu: true, webgl: true }), {
    backend: "webgpu-worker", fallbackReason: "", degraded: [],
  });
  assert.deepEqual(choose(backendCaps, { offscreenWorker: true, forceWebGL: true }, { webgpu: true, webgl: true }), {
    backend: "webgl2-worker", fallbackReason: "", degraded: [],
  });
});

test("worker request falls back to main-thread backend with an explicit degraded feature", () => {
  const choose = chooser(false);
  assert.deepEqual(choose(backendCaps, { offscreenWorker: true }, { webgpu: true, webgl: true }), {
    backend: "webgpu", fallbackReason: "", degraded: ["offscreen-worker-unavailable"],
  });
  assert.deepEqual(choose(backendCaps, { offscreenWorker: true }, { webgpu: false, webgl: true }), {
    backend: "webgl", fallbackReason: "webgpu-unavailable", degraded: ["offscreen-worker-unavailable"],
  });
});

function resolveShader(): string {
  const start = wboitSource.indexOf("const WGSL_WBOIT_RESOLVE_FRAGMENT = [");
  assert.ok(start >= 0, "missing WBOIT resolve shader");
  const end = wboitSource.indexOf("].join(\"\\n\");", start);
  assert.ok(end > start, "WBOIT resolve shader declaration is unterminated");
  const declaration = wboitSource.slice(start, end + "].join(\"\\n\");".length);
  return (new Function(`${declaration}\nreturn WGSL_WBOIT_RESOLVE_FRAGMENT;`) as () => string)();
}

test("WBOIT resolve shader supports optional Beer-Lambert absorption and dispersion tint", () => {
  const shader = resolveShader();
  assert.match(shader, /absorptionDistance: f32/);
  assert.match(shader, /absorptionColor: vec3f/);
  assert.match(shader, /exp\(-max\(params\.absorptionColor, vec3f\(0\.0\)\) \* max\(params\.absorptionDistance, 0\.0\)\)/);
  assert.match(shader, /dispersionTint: vec3f/);
  assert.match(shader, /mix\(vec3f\(1\.0\), dispersionTint, clamp\(params\.dispersion, 0\.0, 1\.0\)\)/);
  assert.match(shader, /if \(params\.absorptionDistance > 0\.0 \|\| params\.dispersion > 0\.0\)/);
});

// Keep the runtime binding layout's padding in lockstep with WGSL's 48-byte uniform struct.
test("WBOIT resolve uniform buffer carries absorption and dispersion parameters", () => {
  assert.match(wboitSource, /size: 48, usage: GPUBufferUsage\.UNIFORM/);
  assert.match(wboitSource, /resolveFloats: new Float32Array\(12\)/);
  assert.match(wboitSource, /effect\.absorptionDistance/);
  assert.match(wboitSource, /effect\.dispersionTint/);
});
  
