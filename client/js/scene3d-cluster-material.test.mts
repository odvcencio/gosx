// The texture maps on a GSD3 asset. e2e/scene3d_cluster_maps checks the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { checkGPUBindings } from "./webgpu-binding-check.mts";
import { MapShading, assetMaps, mapSnippets, materialMaps } from "../runtime/scene3d/cluster-material-wgpu.mts";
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
  const got = materialMaps(maps(missing), material, 1);
  return got && { flags: got.values[0], material: got.values[1], floats: [...new Float32Array(got.values.buffer, 8)], views: got.views };
};

test("a material's maps are bound once they have loaded", () => {
  assert.equal(look({}), null);
  assert.equal(look({ specularColorMap: "s" }), null, "not one of the maps that are drawn");
  assert.equal(look({ texture: "c", ormMap: "o", emissiveColor: [1, 0, 0] }, ["c", "o"])?.flags, 0);
  assert.equal(materialMaps(maps(), undefined, 1), null);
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

// A table of clusters that name these materials.
function clusters(...materials: number[]): Uint8Array {
  const table = new DataView(new ArrayBuffer(materials.length * 48));
  materials.forEach((material, i) => table.setUint32(i * 48 + 40, material, true));
  return new Uint8Array(table.buffer);
}

test("the maps of the materials that the clusters name are found", () => {
  const palette = [{ texture: "c" }, {}, { normalMap: "n" }, { roughnessMap: "r" }, { texture: "unused" }];
  const found = (table: Uint8Array, missing?: string[], materials: object[] | undefined = palette) => {
    const got = assetMaps(maps(missing), materials, table);
    return got && [got.named, ...got.list.map(({ values }) => values[1])];
  };
  const table = clusters(3, 0, 1, 3, 2, 0, 9);
  assert.deepEqual(found(table), [3, 0, 2, 3]);
  assert.deepEqual(found(table, ["n"]), [3, 0, 3], "one is still loading");
  assert.equal(found(table, ["c", "n", "r"]), null);
  assert.equal(found(clusters(1, 9)), null);
  assert.deepEqual(found(table.subarray(48, 96)), [1, 0]);
  assert.equal(assetMaps(undefined, palette, table), null);
  assert.equal(assetMaps(maps(), undefined, table), null);
});

test("an asset with more textured materials than there are passes says so", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const numbers = Array.from({ length: 70 }, (_, i) => i), palette = numbers.map((i) => ({ texture: "c" + i }));
  const source = maps(), fill = t.mock.method(source, "fill");
  for (let i = 0; i < 2; i++) {
    const got = assetMaps(source, palette, clusters(...numbers))!;
    assert.deepEqual([got.named, got.list.length, got.list[62]!.values[1]], [63, 63, 62]);
  }
  assert.equal(fill.mock.callCount(), 2 * 63, "the textures of the others must not load");
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /70 of its materials have textures, and only the first 63/);
});

// A device that writes down what it is asked for, and a pass that writes down
// what it draws.
function fakeDevice() {
  const log = { writes: [] as [string, number[]][], groups: [] as any[], made: [] as { label: string; size: number; gone?: boolean }[], drawn: [] as unknown[] };
  const device = checkGPUBindings({
    limits: { maxStorageBufferBindingSize: 134217728, maxBufferSize: 268435456 },
    queue: { writeBuffer: (buffer: { label: string }, _: number, data: Uint32Array) => { log.writes.push([buffer.label, [...data]]); } },
    createBuffer: (d: { label: string; size: number }) => {
      const buffer = { label: d.label, size: d.size, gone: false, destroy() { buffer.gone = true; } };
      log.made.push(buffer);
      return buffer;
    },
    createBindGroupLayout: (d: object) => ({ ...d }), createPipelineLayout: (d: object) => ({ ...d }),
    createShaderModule: (d: object) => ({ ...d }), createComputePipeline: (d: { label: string }) => ({ ...d }),
    createBindGroup: (d: object) => { log.groups.push(d); return d; },
  });
  let material: any = null;
  const pass = {
    setPipeline(pipeline: { label: string }) { log.drawn.push(pipeline.label); },
    setBindGroup(index: number, group: object) { if (index === 1) material = group; },
    dispatchWorkgroups(x: number, y: number) { log.drawn.push([x, y]); },
    dispatchWorkgroupsIndirect(buffer: { label: string }, offset: number) { log.drawn.push([buffer.label, offset, material.entries[1].resource]); },
  };
  const encoder = { clearBuffer: (buffer: { label: string }) => { log.drawn.push("clear " + buffer.label); } };
  const names = ["color", "normal", "roughness", "metalness", "glow", "occlusion"];
  const samples = names.map((name) => `sum += textureSampleLevel(${name}Map, ${name}Sampler, vec2f(0.0), 0.0);`);
  const shade = (tiles: boolean) => {
    const parts = mapSnippets(tiles);
    return [...parts.texBindings, "fn shadePixel(pixel: vec3u) {", "var sum = vec4f(maps.glow);", ...samples, "}",
      parts.entry ?? "@compute @workgroup_size(8, 8) fn shadeVisBuffer() { shadePixel(vec3u(0u)); }"].join("\n");
  };
  const structs = "struct GPUSceneViewUniforms { offsets: vec4u };\nstruct GPUMeshletDesc { materialId: u32 };";
  const frameLayout = device.createBindGroupLayout({ entries: [] });
  const make = (tiles: boolean) => new MapShading(device, "", frameLayout, shade(tiles), tiles ? { structs, samples: 1 } : undefined);
  const picture = (width: number, height: number) => ({ viewUniforms: "view", meshlets: "meshlets", instancesMaterials: "instances", visView: "vis", width, height });
  const draw = (shading: MapShading, palette: object[], table: Uint8Array, width = 100, height = 20, missing?: string[]) => {
    const asset = assetMaps(maps(missing), palette, table)!, frame = picture(width, height);
    log.writes = []; log.groups = []; log.drawn = [];
    shading.prepare(encoder, asset, frame);
    return shading.shade(pass, "frame", asset, frame);
  };
  return { log, make, draw };
}

test("maps that stay the same are sent and bound once", () => {
  const { log, make, draw } = fakeDevice(), shading = make(false), table = clusters(0);
  const counts = (material: object) => { assert.equal(draw(shading, [material], table), 0); return [log.writes.length, log.groups.length]; };
  assert.deepEqual(counts({ texture: "c", normalMap: "n" }), [1, 1]);
  assert.deepEqual(log.drawn, ["shade-maps-pipe", [13, 3]]);
  assert.deepEqual(counts({ texture: "c", normalMap: "n" }), [0, 0]);
  assert.deepEqual(counts({ texture: "c", normalMap: "n", normalScale: 2 }), [1, 0], "a strength needs no new bind group");
  assert.deepEqual(counts({ texture: "d", normalMap: "n", normalScale: 2 }), [0, 1]);
  shading.destroy();
  assert.deepEqual(log.made.map(({ label, gone }) => [label, gone]), [["maps", true]]);
});

test("each material with maps is drawn over the tiles that show it", () => {
  const { log, make, draw } = fakeDevice(), shading = make(true), table = clusters(5, 2, 0);
  const palette = [{}, {}, { texture: "a" }, {}, {}, { texture: "b", normalScale: 3 }];
  const lists = () => log.made.filter(({ label, gone }) => label !== "maps" && !gone).map(({ label, size }) => [label, size]);
  // Textures load in any order, and the table grows with the last of them.
  assert.equal(draw(shading, palette, table, 100, 20, ["b"]), 2);
  assert.deepEqual(lists()[2], ["material-slots", 12]);
  assert.deepEqual(log.writes[0], ["material-slots", [0, 0, 1]]);
  assert.equal(draw(shading, palette, table), 3);
  assert.deepEqual(log.drawn, [
    "clear material-tile-draws", "material-tiles-pipe", [13, 3], "shade-maps-pipe",
    ["material-tile-draws", 0, "a"], ["material-tile-draws", 16, "a"], ["material-tile-draws", 32, "b"],
  ]);
  assert.deepEqual(lists(), [["material-tiles", 3 * 39 * 4], ["material-tile-draws", 48], ["material-slots", 24]]);
  assert.deepEqual(log.writes[0], ["material-slots", [0, 0, 1, 0, 0, 2]]);
  assert.deepEqual(log.writes.slice(1).map(([, words]) => words.slice(0, 2)), [[COLOR, 2]]);

  draw(shading, palette, table);
  assert.deepEqual([log.writes.length, log.groups.length], [0, 0], "a still picture needs nothing new");
  draw(shading, palette, table, 100, 200);
  assert.deepEqual(lists()[0], ["material-slots", 24]);
  assert.deepEqual(lists()[1], ["material-tiles", 3 * 325 * 4]);
  assert.deepEqual([log.writes.length, log.groups.length], [0, 4], "the lists are new");

  // The texture of one goes. Its tiles are shaded with all the others.
  assert.equal(draw(shading, palette, table, 100, 200, ["a"]), 2);
  assert.deepEqual(log.writes[0], ["material-slots", [0, 0, 0, 0, 0, 1]]);
  assert.equal(lists().length, 3);
  shading.destroy();
  assert.deepEqual(log.made.filter(({ gone }) => !gone), []);
});

// The lists of a picture must fit into one buffer.
test("a very large picture has lists for as many materials as fit", () => {
  const { log, make, draw } = fakeDevice(), shading = make(true);
  const numbers = Array.from({ length: 63 }, (_, i) => i), palette = numbers.map(() => ({ texture: "c" }));
  const list = () => log.made.filter(({ label, gone }) => label === "material-tiles" && !gone).map(({ size }) => size);
  assert.equal(draw(shading, palette, clusters(...numbers), 3840, 2160), 64);
  assert.deepEqual(list(), [64 * 480 * 270 * 4]);
  assert.equal(draw(shading, palette, clusters(...numbers), 8192, 4320), 60);
  assert.deepEqual(list(), [60 * 1024 * 540 * 4]);
  const table = log.writes.find(([label]) => label === "material-slots")![1];
  assert.deepEqual(table.slice(57), [58, 59, 0, 0, 0, 0], "the others are drawn with those without textures");
});
