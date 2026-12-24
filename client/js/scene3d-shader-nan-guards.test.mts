import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const {
  createWebGLRendererForPost,
  createBoardWebGPUHarness,
  runScript,
  bootstrapFeatureScene3DPostFXWebGLSource,
} = require("./runtime-test-harness.ts");

test("BRDF, gtCurve, DOF, PathTracer, and VisBuffer shaders guard NaN/+Inf/opposite-vector singularities", async () => {
  const wgslAll = readSceneRendererBackendSrc("webgpu");
  const glslAll = readSceneRendererBackendSrc("webgl");

  assert.match(wgslAll, /fn gosxHalfVector\(N: vec3f, V: vec3f, L: vec3f\)/);
  assert.match(wgslAll, /let VdotH = clamp\(dot\(H, V\), 0\.0, 1\.0\);/);
  assert.match(wgslAll, /let coatWeight = min\(select\(0\.0, NcDotL \/ max\(NdotL, 0\.01\), NdotL > 0\.0001\), 4\.0\);/);
  assert.match(wgslAll, /let coatR = max\(layer\.coatRoughness, 0\.06\);/);
  assert.match(wgslAll, /vec3f\(64\.0\)/);
  // Selena emits the NaN guard per channel before clamping to its GT limit.
  for (const channel of ["r", "g", "b"]) {
    assert.match(wgslAll, new RegExp(`select\\(0\\.0,\\s*(\\w+)\\.${channel},\\s*\\(\\1\\.${channel}\\s*==\\s*\\1\\.${channel}\\)\\)`));
  }
  assert.match(wgslAll, /(?:let \w+\s*=\s*1024\.0;|vec3f\(1024\.0,\s*1024\.0,\s*1024\.0\))/);

  assert.match(glslAll, /vec3 gosxHalfVector\(vec3 N, vec3 V, vec3 L\)/);
  assert.match(glslAll, /float VdotH = clamp\(dot\(H, V\), 0\.0, 1\.0\);/);
  assert.match(glslAll, /min\(NcDotL \/ max\(NdotL, 0\.01\), 4\.0\)/);
  assert.match(glslAll, /float coatR = max\(layer\.coatRoughness, 0\.06\);/);
  assert.match(glslAll, /vec3\(64\.0\)/);
  assert.match(glslAll, /vec3 cx = clamp\(mix\(x, vec3\(0\.0\), isnan\(x\)\), vec3\(0\.0\), vec3\(1024\.0\)\);/);

  const wgpuHarness = await createBoardWebGPUHarness({ fresh: true });
  const dofWGPU = wgpuHarness.env.context.__gosx_scene3d_postfx_webgpu_api.dofFragment;
  assert.match(dofWGPU, /clamp\(select\(vec3f\(0\.0\), rawCenter, rawCenter == rawCenter\), vec3f\(0\.0\), vec3f\(64\.0\)\)/);
  assert.match(dofWGPU, /clamp\(select\(vec3f\(0\.0\), rawSample, rawSample == rawSample\), vec3f\(0\.0\), vec3f\(64\.0\)\)/);
  wgpuHarness.renderer.dispose();

  const glHarness = createWebGLRendererForPost({ fresh: true });
  runScript(bootstrapFeatureScene3DPostFXWebGLSource, glHarness.env.context, "bootstrap-feature-scene3d-postfx-webgl.js");
  const dofGL = glHarness.env.context.__gosx_scene3d_postfx_webgl_api.dofSource;
  // The build renames the locals: the centre pixel, then each sample, is guarded as soon as it is read.
  assert.match(dofGL, /vec3 (\w+)=\w+\.rgb;\s*vec3 \w+=clamp\(mix\(\1,vec3\(0\.0\),isnan\(\1\)\),vec3\(0\.0\),vec3\(64\.0\)\)/);
  assert.match(dofGL, /vec3 (\w+)=texture\(u_texture,\w+\)\.rgb;\s*vec3 \w+=clamp\(mix\(\1,vec3\(0\.0\),isnan\(\1\)\),vec3\(0\.0\),vec3\(64\.0\)\)/);
  glHarness.renderer.dispose();

  const ptSrc = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../runtime/scene3d/pathtracer-wgpu.ts"), "utf8");
  assert.match(ptSrc, /fn ptHalfVector\(N: vec3f, V: vec3f, L: vec3f\) -> vec3f/);
  assert.match(ptSrc, /let VoH = clamp\(dot\(V, H\), 0\.0, 1\.0\);/);
  assert.doesNotMatch(ptSrc, /normalize\(V \+ L\)/);

  const vbSrc = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../runtime/scene3d/visbuffer-wgpu.ts"), "utf8");
  assert.match(vbSrc, /fn vbHalfVector\(N: vec3f, V: vec3f, L: vec3f\) -> vec3f/);
  assert.match(vbSrc, /let VdotH = clamp\(dot\(V, H\), 0\.0, 1\.0\);/);
  assert.match(vbSrc, /clamp\(mat2\.w, 0\.06, 1\.0\)/);
  // The clearcoat lobe stays bounded.
  assert.match(vbSrc, /min\(vec3f\(lobe\), vec3f\(64\.0\)\)/);
  assert.doesNotMatch(vbSrc, /normalize\(V \+ L\)/);
});
