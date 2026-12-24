// The texture maps on a GSD3 asset. e2e/scene3d_cluster_maps checks the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { checkGPUBindings } from "./webgpu-binding-check.mts";
import { MapShading, mapSnippets, materialMaps } from "../runtime/scene3d/cluster-material-wgpu.mts";
import type { MapSource } from "../runtime/scene3d/cluster-material-wgpu.mts";

const COLOR = 1, NORMAL = 2, ROUGHNESS = 4, METALNESS = 8, GLOW = 16, OCCLUSION = 32, PACKED = 64, GLOW_COLOR = 128;

// The renderer's list, and a loader that has every map but those in missing.
function maps(missing: string[] = []) {
  const props = ["texture", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "occlusionMap", "specularColorMap"];
  const source: MapSource = {
    slots: props.map((prop, i) => ({ prop, descriptor: prop, role: prop, colorSpace: "linear", index: 13 + i })),
    fill(material, loaded, slots, count, views, samplers) {
      for (const slot of slots.slice(0, count)) {
        const url = slot && (material.textureDescriptors?.[slot.descriptor]?.uri || material[slot.prop]);
        if (slot) loaded[slot.index] = url && !missing.includes(url) ? 1 : 0;
        views.push(url || "none");
        samplers.push("linear");
      }
    },
  };
  return source;
}
const look = (material: object, missing?: string[]) => {
  const got = materialMaps(maps(missing), [{}, material], 1);
  return got && { flags: got.values[0], material: got.values[1], floats: [...new Float32Array(got.values.buffer, 8)], views: got.views };
};

test("a material's maps are bound once they have loaded", () => {
  assert.equal(look({}), null);
  assert.equal(look({ specularColorMap: "s" }), null, "not one of the maps that are drawn");
  assert.equal(look({ texture: "c" }, ["c"]), null);
  assert.equal(materialMaps(maps(), [], 1), null);
  assert.equal(materialMaps(undefined, [{ texture: "c" }], 0), null);
  const all = { texture: "c", normalMap: "n", roughnessMap: "r", metalnessMap: "m", emissiveMap: "e", occlusionMap: "o" };
  assert.deepEqual(look(all), {
    flags: COLOR | NORMAL | ROUGHNESS | METALNESS | GLOW | OCCLUSION, material: 1, floats: [1, 1, 1, 1, 0, 0], views: ["c", "n", "r", "m", "e", "o"],
  });
  assert.equal(look(all, ["n", "o"])?.flags, COLOR | ROUGHNESS | METALNESS | GLOW);
  assert.equal(look({ textureDescriptors: { texture: { uri: "c" } } })?.flags, COLOR);
});

test("the strength of the maps comes from the material", () => {
  const floats = (material: object) => look({ texture: "c", ...material })?.floats;
  assert.deepEqual(floats({ normalScale: -0.5, occlusionStrength: 0.25, normalUVScale: [4, 2], emissive: 3 }), [-0.5, 0.25, 4, 2, 3, 0]);
  assert.deepEqual(floats({ normalScale: 0, occlusionStrength: 7 }), [0, 1, 1, 1, 0, 0]);
  assert.equal(look({ texture: "c", emissiveColor: [1, 0, 0] })?.flags, COLOR | GLOW_COLOR);
});

test("a packed map stands for roughness, metalness and occlusion", () => {
  assert.deepEqual(look({ ormMap: "orm", roughnessMap: "r", metalnessMap: "m", occlusionMap: "o" })?.views, ["none", "none", "orm", "none", "none", "none"]);
  assert.equal(look({ ormMap: "orm" })?.flags, ROUGHNESS | PACKED);
  assert.equal(look({ ormMap: "orm", texture: "c" }, ["orm"])?.flags, COLOR | PACKED);
});

test("maps that stay the same are sent and bound once", () => {
  let writes = 0, groups = 0, freed = 0;
  const device = checkGPUBindings({
    queue: { writeBuffer: () => { writes++; } },
    createBuffer: () => ({ destroy: () => { freed++; } }),
    createBindGroupLayout: (d: object) => d, createPipelineLayout: (d: object) => d,
    createShaderModule: (d: object) => d, createComputePipeline: (d: object) => d,
    createBindGroup: (d: object) => { groups++; return d; },
  });
  const names = ["color", "normal", "roughness", "metalness", "glow", "occlusion"];
  const samples = names.map((name) => `sum += textureSampleLevel(${name}Map, ${name}Sampler, vec2f(0.0), 0.0);`);
  const code = [...mapSnippets().texBindings, "@compute @workgroup_size(1) fn shadeVisBuffer() {", "var sum = vec4f(maps.glow);", ...samples, "}"].join("\n");
  const shading = new MapShading(device, "test-", device.createBindGroupLayout({ entries: [] }), code);
  const group = (material: object, missing?: string[]) => shading.group(materialMaps(maps(missing), [material], 0)!);
  const first = group({ texture: "c", normalMap: "n" });
  assert.equal(group({ texture: "c", normalMap: "n" }), first);
  assert.deepEqual([writes, groups], [1, 1]);
  assert.equal(group({ texture: "c", normalMap: "n", normalScale: 2 }), first);
  assert.deepEqual([writes, groups], [2, 1], "a strength needs no new bind group");
  assert.notEqual(group({ texture: "d", normalMap: "n", normalScale: 2 }), first);
  assert.deepEqual([writes, groups], [2, 2]);
  shading.destroy();
  assert.equal(freed, 1);
});
