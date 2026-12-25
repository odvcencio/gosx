import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const root = new URL("../../", import.meta.url);
const { readSceneRendererBackendSrc } = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts");
const producer = readSceneRendererBackendSrc("webgpu");
// The prefix takes the tuple, and webgpu-water.ts starts the water with those values.
const contract = JSON.parse(readFileSync(new URL("client/js/testdata/scene3d-renderer-architecture.json", root), "utf8")) as { rendererLeaves: Record<string, { sources: string[] }> };
const leaf = contract.rendererLeaves["webgpu-water"].sources
  .map((file) => readFileSync(new URL(file, new URL("client/js/", root)), "utf8")).join("\n");

function identifiers(text: string): string[] {
  return text.split(",").map((s) => s.trim()).filter(Boolean);
}

// The actual producer is sceneWebGPUWaterAPI; earlier api.create(...) calls
// in the WebGPU backend source belong to other leaves and must not be read as the water tuple.
// Extract symbols between that call's `api.create(` and its closing `);`.
// All offsets must stay relative to the sliced segment: mixing the absolute
// index of `(` in `producer` with a slice starting at `createAt` yields [].
function producedSymbols(): string[] {
  const apiStart = producer.indexOf("function sceneWebGPUWaterAPI");
  assert.ok(apiStart >= 0, "producer marker function sceneWebGPUWaterAPI not found");
  const createAt = producer.indexOf("api.create(", apiStart);
  assert.ok(createAt > apiStart, "sceneWebGPUWaterAPI must call api.create(...)");
  const endAt = producer.indexOf(");", createAt);
  assert.ok(endAt > createAt, "sceneWebGPUWaterAPI api.create(...) must close with );");
  const segment = producer.slice(createAt, endAt);
  assert.ok(!segment.includes("{"), "producer must pass a positional tuple, not a host object literal");
  return identifiers(segment.slice(segment.indexOf("(") + 1));
}

test("webgpu water host tuple order matches producer and leaf", () => {
  const produced = producedSymbols();

  const leafStart = leaf.indexOf("const [\n    sceneMat4MultiplyInto");
  const leafSegment = leaf.slice(leafStart, leaf.indexOf("] = vals;", leafStart));
  const consumed = identifiers(leafSegment.replace("const [", ""));

  assert.equal(produced.length, 45);
  assert.deepEqual(consumed, produced);
});

test("webgpu water leaf maps legacy named host explicitly by name, partial-safe", () => {
  assert.ok(!leaf.includes("Object.values("), "leaf must not use Object.values(host) (order-dependent, breaks partial hosts)");
  assert.ok(leaf.includes("sceneWebGPUWaterShaders(shaderHost)"));
  const apiSection = producer.slice(producer.indexOf("function sceneWebGPUWaterAPI"), producer.indexOf("sceneIdleWater", producer.indexOf("function sceneWebGPUWaterAPI")));
  assert.ok(!apiSection.includes("Object.values("));

  // Legacy path: extract the actual explicit `legacyHost.<name>` mapping and
  // its order must match the producer tuple.
  const mapStart = leaf.indexOf("legacyHost ? [");
  assert.ok(mapStart >= 0);
  const mapEnd = leaf.indexOf("] : args.length", mapStart);
  const mapping = leaf.slice(mapStart, mapEnd);
  const mappedNames = [...mapping.matchAll(/legacyHost\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  const produced = producedSymbols();
  assert.equal(mappedNames.length, 45);
  assert.deepEqual(mappedNames, produced);

  // Correctness with an arbitrary-order partial named host: evaluate the
  // leaf's own mapping expression against such an object. Only the keys
  // present land in their named slots; missing keys are undefined.
  const expr = mapping.slice(mapping.indexOf("[") + 1);
  const partial: Record<string, unknown> = {};
  partial.sceneNumber = "N";
  partial.WGSL_PBR_VOUT = "VOUT";
  partial.sceneMat4MultiplyInto = "MUL";
  const legacyHost = partial;
  const vals = new Function("legacyHost", `return [${expr}];`)(legacyHost) as unknown[];
  assert.equal(vals.length, 45);
  assert.equal(vals[produced.indexOf("sceneMat4MultiplyInto")], "MUL");
  assert.equal(vals[produced.indexOf("sceneNumber")], "N");
  assert.equal(vals[produced.indexOf("WGSL_PBR_VOUT")], "VOUT");
  assert.equal(vals[produced.indexOf("wgpuBGL")], undefined);

  // Shader host passed to sceneWebGPUWaterShaders carries only the five
  // values that function needs.
  const shaderHostAt = leaf.indexOf("const shaderHost = {");
  assert.ok(shaderHostAt >= 0);
  const shaderHostSegment = leaf.slice(shaderHostAt, leaf.indexOf("}", shaderHostAt));
  assert.deepEqual(identifiers(shaderHostSegment.slice(shaderHostSegment.indexOf("{") + 1)), [
    "WGSL_COMMON_CONSTANTS", "WGSL_FRAME_STRUCTS", "WGSL_MATERIAL_STRUCT", "WGSL_PBR_VOUT", "sceneNumber",
  ]);
});
