// Foliage behaviour through the bridge: pass targets, device limits, terrain
// and trample.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const issues: any[] = [];
const globals = globalThis as any;
globals.window = { __gosx: { reportIssue: (issue: any) => issues.push(issue) }, __gosx_scene3d_node_poses: {} };
await import("../runtime/scene3d/foliage-bridge.ts");
const { WGSL_FOLIAGE_SIM_COMPUTE } = await import("../runtime/scene3d/foliage-wgpu.mts");
const api = globals.window.__gosx_scene3d_foliage_api;

function harness(limits?: Record<string, number>) {
  const problems: string[] = [];
  const buffers: any[] = [], renders: any[] = [], writes: { label: string; data: any }[] = [];
  let draws = 0;
  const device = checkGPUBindings({
    limits,
    queue: { writeBuffer(buffer: any, _offset: number, data: any) { writes.push({ label: buffer.label, data: data.slice() }); } },
    createBuffer(descriptor: any) { const buffer = { ...descriptor, destroy() {} }; buffers.push(buffer); return buffer; },
    createShaderModule: (descriptor: any) => descriptor,
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipeline(descriptor: any) { renders.push(descriptor); return { getBindGroupLayout: () => ({}) }; },
    createBindGroup: (descriptor: any) => descriptor,
  }, (problem) => problems.push(problem));
  const encoder = { clearBuffer() {}, beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }) };
  const owner: any = {};
  const lighting = { frameUniforms: {}, fogUniforms: {}, envUniforms: {} };
  const frame = (environment: any, extra: any = {}) => {
    const ctx = { owner, device, encoder, environment, bundle: extra.bundle || { meshObjects: extra.meshObjects || [], objects: extra.objects || [] }, time: extra.time ?? 1, deltaSeconds: extra.deltaSeconds ?? 1 / 60 };
    api.renderFoliageFrame(ctx);
    api.drawFoliageMainPass({ ...ctx, lighting: { ...lighting, ...extra.lighting }, imageLight: extra.imageLight, lightBuffer: {}, pass: { setPipeline() {}, setBindGroup() {}, drawIndirect() { draws++; } }, target: extra.target || { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 1 } });
  };
  const stamps = () => writes.filter((w) => w.label === "procedural-foliage-trample-ring" && w.data.length === 8).map((w) => [w.data[0], w.data[1]]);
  return { frame, owner, buffers, renders, writes, problems, stamps, draws: () => draws };
}

test("the render pipeline follows the pass it draws into and writes depth", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64 } };
  h.frame(environment, { target: { colorFormats: ["bgra8unorm", "rgba16float"], depthFormat: "depth24plus", sampleCount: 4 } });
  h.frame(environment, { target: { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 1 } });
  assert.deepEqual(h.renders.map((r) => [r.fragment.targets.map((t: any) => t.format), r.depthStencil, r.multisample.count]), [
    [["bgra8unorm", "rgba16float"], { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" }, 4],
    [["rgba16float"], { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" }, 1],
  ]);
  assert.deepEqual(h.problems, []);
});

test("a blade count over the device limits is reduced and reported", () => {
  issues.length = 0;
  const h = harness({ maxStorageBufferBindingSize: 32_000, maxBufferSize: 1 << 28, maxComputeWorkgroupsPerDimension: 65_535 });
  h.frame({ foliage: { enabled: true, bladeCount: 5_000 } });
  assert.equal(h.buffers[0].size, 32_000);
  assert.equal(h.owner._gosxFoliageState.controller.stats().bladeCount, 1_000);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "foliage-blade-count");
  assert.match(issues[0].message, /1000 of the 5000/);
});

test("grass on terrain waits for the heights, then uploads them", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64 }, terrain: { id: "ground" } };
  h.frame(environment);
  assert.equal(h.draws(), 0);
  h.owner.terrainResources = { model: { columns: 2, rows: 2, minX: -5, minZ: -5, sizeX: 10, sizeZ: 10, baseY: 1, scale: 2, heights: new Float32Array([0, 0.5, 0.5, 1]) } };
  h.frame(environment);
  assert.equal(h.draws(), 1);
  assert.deepEqual([...h.writes.find((w) => w.label === "procedural-foliage-terrain-heights")!.data], [0, 0.5, 0.5, 1]);
  assert.deepEqual(h.problems, []);
});

test("grass follows terrain that a floating origin moves, in the same frame and without a new upload", () => {
  // The terrain sources are one script in the browser.
  const read = (name: string) => fs.readFileSync(new URL("../runtime/scene3d/" + name, import.meta.url), "utf8");
  vm.runInThisContext("(() => {" + ["terrain.ts", "terrain-wgsl.ts", "terrain-glsl.ts"].map((name) => stripTypeScriptTypes(read(name))).join("\n") + "})()");
  const terrain = globals.window.__gosx_scene3d_terrain_api;
  const ground = (minX: number, minZ: number, baseY: number) => ({ id: "ground", columns: 2, rows: 2, sizeX: 10, sizeZ: 10, heightScale: 2, minX, minZ, baseY });
  const h = harness();
  h.owner.terrainResources = { model: terrain.build(ground(-5, -5, 1), new Uint16Array([0, 1, 2, 3])) };
  const environment = { foliage: { enabled: true, bladeCount: 64 }, terrain: ground(-5, -5, 1) };
  const place = () => { h.frame(environment); const data = h.writes.filter((w) => /uniform/.test(w.label)).at(-1)!.data; return [data[52], data[53], data[56]]; };
  assert.deepEqual(place(), [-5, -5, 1]);
  environment.terrain = ground(-1029, 507, -3);
  assert.deepEqual(place(), [-1029, 507, -3]);
  assert.equal(h.writes.filter((w) => w.label === "procedural-foliage-terrain-heights").length, 1);
});

test("named nodes press the grass as they move", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64, trampleNodes: ["ball", "boat", "bird"] } };
  const at = (x: number, y = 0.5) => ({ minX: x - 0.5, maxX: x + 0.5, minY: y - 0.5, maxY: y + 0.5, minZ: 1.5, maxZ: 2.5 });
  const meshes = (x: number) => [{ id: "ball", bounds: at(x) }, { id: "ballast", bounds: at(40) }, { id: "bird", bounds: at(0, 30) }];
  globals.window.__gosx_scene3d_node_poses.boat = { x: -3, z: 4 };
  h.frame(environment, { meshObjects: meshes(1), time: 1 });
  h.frame(environment, { meshObjects: meshes(1), time: 1.02 });
  assert.deepEqual(h.stamps().sort(), [[-3, 4], [1, 2]], "one stamp each; the high node does not press");
  h.frame(environment, { objects: meshes(3), time: 1.04 });
  assert.deepEqual(h.stamps().slice(2), [[3, 2]]);
});

test("trample can be turned off", () => {
  const h = harness();
  h.frame({ foliage: { enabled: true, bladeCount: 64, trampleEnabled: false, trampleNodes: ["ball"] } }, { meshObjects: [{ id: "ball", bounds: { minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 } }] });
  assert.deepEqual(h.stamps(), []);
});

test("shadows and image light are bound only when the scene has them", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64 } };
  const shadows = { shadowUniforms: {}, shadowViews: [{}, null], sampler: {}, shadowWGSL: "struct ShadowCascades { a: f32 }; struct ShadowUniforms { slot0: ShadowCascades, slot1: ShadowCascades, lightIndex: vec4i }; fn shadowSlotFactor(map: texture_depth_2d_array, samp: sampler_comparison, slot: ShadowCascades, p: vec3f) -> f32 { return textureSampleCompareLevel(map, samp, p.xy, 0, p.z); }" };
  h.frame(environment);
  h.frame(environment, { lighting: shadows, imageLight: { kind: "ibl", view: {}, sampler: {} } });
  h.frame(environment, { imageLight: { kind: "map", view: {}, sampler: {} } });
  const code = h.renders.map((render) => render.vertex.module.code);
  assert.deepEqual(code.map((source) => [/texture_depth_2d_array/.test(source), /textureSample/.test(source), /texture_cube_array/.test(source)]),
    [[false, false, false], [true, true, true], [false, true, false]]);
  assert.deepEqual(h.problems, []);
});

const boxAt = (id: string, x: number, z = 0) => ({ id, bounds: { minX: x - 0.3, maxX: x + 0.3, minY: 0, maxY: 0.6, minZ: z - 0.3, maxZ: z + 0.3 } });
const stampCount = (h: any) => h.owner._gosxFoliageState.controller.stats().trampleStamps;
const ring = (h: any) => h.writes.filter((w: any) => w.label === "procedural-foliage-trample-ring");
const uniforms = (h: any) => h.writes.filter((w: any) => w.label === "procedural-foliage-uniforms").at(-1).data as Float32Array;
function matrices(...at: [number, number][]) {
  const out = new Float32Array(at.length * 16);
  at.forEach(([x, z], i) => out.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0.3, z, 1], i * 16));
  return out;
}

test("batched and instanced meshes press the grass", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64, trampleNodes: ["left", "right", "away", "herd"] } };
  const instancedMeshes = [
    { id: "gosx-object-batch-1", count: 2, localRadius: 0.4, sourceObjectIds: ["left", "right"], transforms: matrices([-3, 0], [3, 0]) },
    // Out of view: it draws none, but still lists its source.
    { id: "gosx-object-batch-1-hidden", count: 0, localRadius: 0.4, sourceObjectIds: ["away"], transforms: matrices([0, 9]) },
    { id: "herd", count: 2, width: 0.5, height: 0.5, transforms: matrices([5, 5], [-5, 5]) },
  ];
  const bundle = { instancedMeshes };
  h.frame(environment, { bundle });
  assert.deepEqual(h.stamps().sort(), [[-3, 0], [-5, 5], [0, 9], [3, 0], [5, 5]].sort());
});

test("standing nodes keep one mark each, and nodes past 128 still press", () => {
  const h = harness();
  const ids = Array.from({ length: 200 }, (_, i) => "n" + i);
  const environment = { foliage: { enabled: true, bladeCount: 64, trampleRadius: 0.5, trampleNodes: [...ids, "walker", "far"] } };
  const standing = ids.map((id, i) => boxAt(id, -20 + (i % 20) * 2, -10 + Math.floor(i / 20) * 2));
  const spots = new Set<string>();
  for (let step = 0; step < 90; step++) {
    h.frame(environment, { objects: [...standing, boxAt("walker", step * 0.1, 30), boxAt("far", 5000)], time: 1 + step / 30, deltaSeconds: 1 / 30 });
  }
  for (const w of ring(h)) for (let i = 0; i < w.data.length; i += 8) if (w.data[i + 3] > 0) spots.add(w.data[i].toFixed(2) + "," + w.data[i + 1].toFixed(2));
  assert.ok(!spots.has("5000.00,0.00"), "a node outside the field takes no slot");
  assert.equal([...spots].filter((s) => !s.endsWith(",30.00")).length, 200, "every standing node has a mark");
  const live = uniforms(h)[31];
  assert.ok(live >= 200 + 20 && live <= 256, `one slot per standing node and the walker's trail, got ${live}`);
});

test("faded marks leave the count", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64, trampleNodes: ["ball"] } };
  h.frame(environment, { objects: [boxAt("ball", 1)], time: 1 });
  assert.equal(uniforms(h)[31], 1);
  for (let step = 1; step <= 40; step++) h.frame(environment, { time: 1 + step / 10, deltaSeconds: 0.1 });
  assert.equal(uniforms(h)[31], 0);
});

test("marks fade while the scene clock stands still, and go when it is set back", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64, trampleNodes: ["ball"] } };
  h.frame(environment, { objects: [boxAt("ball", 1)], time: 5 });
  const made = uniforms(h)[28];
  const wall = performance.now();
  while (performance.now() - wall < 30) { /* a frozen scene clock: elapsed time comes from the wall */ }
  h.frame(environment, { time: 5, deltaSeconds: 0 });
  assert.ok(uniforms(h)[28] - made >= 0.025, `the trample clock stood still: ${made} to ${uniforms(h)[28]}`);
  assert.equal(uniforms(h)[31], 1);
  h.frame(environment, { time: 0, deltaSeconds: 0 });
  assert.equal(uniforms(h)[31], 0, "the mark of the last run is still there");
});

test("settings changed in place reach the GPU without a new field", () => {
  const h = harness();
  const foliage: any = { enabled: true, bladeCount: 64, density: 1, windStrength: 0.35, trampleNodes: ["ball"] };
  h.frame({ foliage }, { objects: [boxAt("ball", 1)] });
  foliage.windStrength = 1.5;
  foliage.density = 0.25;
  h.frame({ foliage }, { time: 1.05 });
  assert.equal(uniforms(h)[36], 1.5);
  assert.equal(uniforms(h)[30], 0.25);
  assert.equal(h.buffers.length, 5);
  assert.equal(uniforms(h)[31], 1, "the trample mark survives");
  foliage.bladeCount = 128;
  h.frame({ foliage }, { time: 1.1 });
  assert.equal(h.buffers.length, 10);
});

// The sphere the shader culls with must hold the blade wherever the wind bends it.
test("the culling sphere holds a bent blade", () => {
  const radius = /height \* 0\.5, 0\.0\), (.*)\)\) \{ return; \}/.exec(WGSL_FOLIAGE_SIM_COMPUTE)![1];
  const evaluate = new Function("height", "width", "uniforms", "const max = Math.max, length = Math.hypot, vec2 = (x, y) => [x, y];\nreturn " +
    radius.replace(/vec2<f32>\(([^,]+), ([^)]*)\)/, "$1, $2") + ";");
  for (const wind of [0, 0.35, 1, 1.5, 2]) {
    const bend = wind * Math.hypot(1, 0.37); // the three gusts peak at 1
    const tip = Math.hypot(bend, 0.5);
    assert.ok(evaluate(1, 0.05, { wind: { x: wind } }) >= tip, `wind ${wind}: the tip is ${tip} from the centre`);
  }
});

test("a rejected value is reported once and leaves the grass running", () => {
  issues.length = 0;
  const h = harness();
  const good = { foliage: { enabled: true, bladeCount: 64, windStrength: 0.35 } };
  h.frame(good);
  for (const foliage of [{ ...good.foliage, density: 1.2 }, { ...good.foliage, density: 1.2 }, { ...good.foliage, bladeCount: 128, windStrength: -0.1 }]) h.frame({ foliage });
  assert.equal(h.draws(), 4, "the grass keeps drawing");
  assert.equal(uniforms(h)[30], 1);
  assert.equal(h.buffers.length, 5);
  assert.deepEqual(issues.map((issue) => issue.code), ["foliage-setting", "foliage-setting"]);
  assert.match(issues[0].message, /density/);
  h.frame({ foliage: { ...good.foliage, density: 0.5 } });
  assert.equal(uniforms(h)[30], 0.5, "a good value applies again");
  const first = harness();
  first.frame({ foliage: { enabled: true, density: 1.2 } });
  assert.equal(first.draws(), 0);
});

test("followCamera bridge centers trample on camera, rebases node poses, and shifts stamps on worldOrigin change", () => {
  const h = harness();
  const environment = { foliage: { enabled: true, bladeCount: 64, fieldSize: 40, followCamera: true, trampleRadius: 2, trampleNodes: ["runner", "distant"] } };
  // First frame at worldOrigin (0, 0, 0) with camera at (200, 0, 200) — followCamera centers box on camera, not (0, 0).
  globals.window.__gosx_scene3d_node_poses.runner = { x: 205, z: 195 };
  globals.window.__gosx_scene3d_node_poses.distant = { x: 0, z: 0 };
  const origRender = api.renderFoliageFrame;
  const savedCamera: any[] = [];
  api.renderFoliageFrame = (ctx: any) => {
    const merged = { ...ctx, cameraPosition: savedCamera[0], bundle: { ...ctx.bundle, worldOrigin: savedCamera[1] } };
    return origRender(merged);
  };
  try {
    savedCamera[0] = [200, 2, 200];
    savedCamera[1] = { x: 0, y: 0, z: 0 };
    h.frame(environment, { time: 1 });
    assert.deepEqual(h.stamps(), [[205, 195]], "camera-centered culling accepts runner near camera and ignores distant at origin");

    // Origin shifts by (+512, 0, -256); world camera stays (200, 2, 200) -> local cam (-312, 2, 456).
    savedCamera[0] = [-312, 2, 456];
    savedCamera[1] = { x: 512, y: 0, z: -256 };
    h.frame(environment, { time: 1.02 });
    const ringWrites = ring(h);
    const fullShift = ringWrites.filter((w: any) => w.data.length > 8).at(-1).data as Float32Array;
    assert.equal(fullShift[0], 205 - 512, "existing trample stamp X shifts by -dx");
    assert.equal(fullShift[1], 195 + 256, "existing trample stamp Z shifts by -dz");
    const u = uniforms(h);
    assert.equal(new Int32Array(u.buffer, u.byteOffset, u.length)[66], 1, "followFlag is active");
  } finally {
    api.renderFoliageFrame = origRender;
    delete globals.window.__gosx_scene3d_node_poses.runner;
    delete globals.window.__gosx_scene3d_node_poses.distant;
  }
});

test("in-place terrain origin shifts refresh foliage uniforms without reallocating terrainBuffer", () => {
  const h = harness();
  const model: any = {
    minX: -10, minZ: -10, sizeX: 20, sizeZ: 20, baseY: 0, scale: 5, columns: 2, rows: 2,
    heights: new Float32Array([0, 0.2, 0.4, 0.6]),
  };
  const environment = { foliage: { enabled: true, bladeCount: 64, trampleEnabled: false }, terrain: { id: "ground", minX: -10, minZ: -10, baseY: 0, sizeX: 20, sizeZ: 20, heightScale: 5 } };
  h.owner.terrainResources = { model };
  h.frame(environment);
  const initialBuffers = h.buffers.length;
  assert.equal(uniforms(h)[52], -10);
  assert.equal(uniforms(h)[53], -10);
  assert.equal(uniforms(h)[56], 0);

  environment.terrain = { ...environment.terrain, minX: -522, minZ: 1014, baseY: 256 };
  model.minX = -522;
  model.minZ = 1014;
  model.baseY = 256;
  h.frame(environment, { time: 1.05 });

  assert.equal(h.buffers.length, initialBuffers, "terrainBuffer must not be reallocated on origin shift");
  assert.equal(uniforms(h)[52], -522, "foliage terrain minX refreshed");
  assert.equal(uniforms(h)[53], 1014, "foliage terrain minZ refreshed");
  assert.equal(uniforms(h)[56], 256, "foliage terrain baseY refreshed");
});

test("WGSL_FOLIAGE_SIM_COMPUTE parenthesizes multiplicative and bitwise-xor operands (WGSL §15.10)", () => {
  const stripParens = (line: string): string => {
    for (;;) {
      const next = line.replace(/\([^()]*\)/g, "");
      if (next === line) return line;
      line = next;
    }
  };
  const bad: string[] = [];
  for (const raw of WGSL_FOLIAGE_SIM_COMPUTE.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "");
    const top = stripParens(line);
    if (top.includes("*") && top.includes("^")) bad.push(raw.trim());
  }
  assert.deepEqual(bad, [], "WGSL forbids mixing '*' and '^' without parentheses (rejected by Tint/Dawn)");
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /\(cx \* 0x8da6b343u\) \^ \(cz \* 0xd8163841u\)/);
});
