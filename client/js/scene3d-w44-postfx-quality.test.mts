import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

interface SourceChunk {
  name: string;
  sources: string[];
}

const rendererSourceSet = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts") as {
  rendererBackendSources(backend: string): string[];
};
const chunkManifest = JSON.parse(readFileSync(new URL("./bootstrap-src/chunks.json", import.meta.url), "utf8")) as {
  chunks: SourceChunk[];
};
const postfxChunk = chunkManifest.chunks.find((chunk) => chunk.name === "bootstrap-feature-scene3d-postfx-webgpu.js");
if (!postfxChunk) throw new Error("registered WebGPU postfx chunk is missing");
const sourcePaths = [...new Set([...rendererSourceSet.rendererBackendSources("webgpu"), ...postfxChunk.sources])];
const source = sourcePaths.map((sourcePath) => readFileSync(new URL(sourcePath, import.meta.url), "utf8")).join("\n");

test("GTAO bent normals follow the unoccluded horizon bisector in the slice tangent", () => {
  assert.ok(source.includes("let hb = (h1 + h2) * 0.5; bent = bent + normalize(V * cos(hb) + normalize(cross(V, av)) * sin(hb)) * accessibility;"));
  assert.ok(!source.includes("normalize(vn + av)"));
});

test("GTAO denoise applies Lagarde specular occlusion to glossy ambient crevices", () => {
  assert.ok(source.includes("pow(NoV + ao, exp2(-16.0 * rough - 1.0)) - 1.0 + ao"));
  assert.ok(source.includes("min(1.0, specAO / max(ao, 0.04))"));
});

test("SSR fades back-facing rays smoothly and skips only fully back-facing reflections", () => {
  assert.ok(source.includes("if (R.z >= 0.45) { return vec4f(0.0, 0.0, 0.0, 0.0); }"));
  assert.ok(source.includes("rFade * smoothstep(0.45, 0.15, R.z)"));
  assert.ok(!source.includes("if (R.z > 0.35)"));
});

test("DOF reduces sharp-region taps while retaining full sampling for blur", () => {
  assert.ok(source.includes("let tapCount = select(16, 48, centerCoC >= maxBlur * 0.15)"));
  assert.ok(source.includes("i < tapCount"));
  assert.ok(source.includes("f32(tapCount)"));
});

test("physical DOF adds subtle depth-relative warm and cool bokeh weighting", () => {
  assert.ok(source.includes("params.physicalCoC > 0.5"));
  assert.ok(source.includes("(sampleDepth - params.focusDistance) * 0.01"));
  assert.ok(source.includes("vec3f(1.0 + shift, 1.0, 1.0 - shift)"));
});
