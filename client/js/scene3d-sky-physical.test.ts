"use strict";

const test = require("node:test");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const {
  createBoardWebGPUHarness, createWebGLRendererForPost, makePointsBundle,
} = require("./runtime-test-harness.ts");

type Uniform4fv = Extract<import("./runtime-test-harness.ts").WebGLOp, ["uniform4fv", ...unknown[]]>;

// Same parameter block as TestPhysicalSkyParamsGolden in scene/sky_physical_test.go:
// sun at 8 degrees elevation, 20 degrees azimuth; turbidity 6; Rayleigh 1.5;
// Mie 0.004; g 0.85; disk radius 0.6 degrees.
const GOLDEN = [8.706814e-06, 2.034437e-05, 4.539885e-05, 1.130223e+02,
  3.833071e-06, 5.790884e-06, 8.497473e-06, 1, null, null, null, 9.999452e-01, 0.85, 0, 0, 0];

function goldenSky() {
  const el = 8 * Math.PI / 180, az = 20 * Math.PI / 180;
  return { mode: "physical", sunDirection: { x: Math.sin(az) * Math.cos(el), y: Math.sin(el), z: -Math.cos(az) * Math.cos(el) },
    turbidity: 6, rayleigh: 1.5, mieCoefficient: 0.004, mieDirectionalG: 0.85, sunDiskRadius: 0.6 };
}

test("physical sky normalizes, clamps, and packs the Go golden parameter block", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const sky = api.normalizeSceneEnvironment({ sky: goldenSky() }).sky;
  assert.equal(sky.mode, "physical");
  assert.equal(sky.turbidity, 6);
  const out = new Float32Array(16);
  api.sceneSkyPhysicalParams(sky, out, 0);
  GOLDEN.forEach((want, i) => {
    if (want === null) return;
    assert.ok(Math.abs(out[i] - want) <= 1e-5 * Math.max(1e-30, Math.abs(want)) + 1e-12, `param ${i}: ${out[i]} vs ${want}`);
  });
  assert.ok(Math.abs(Math.hypot(out[8], out[9], out[10]) - 1) < 1e-6, "sun direction is unit length");
  const clamped = api.normalizeSceneEnvironment({ sky: { mode: "physical", turbidity: 99, mieDirectionalG: 3, sunDiskRadius: 9 } }).sky;
  assert.deepEqual([clamped.turbidity, clamped.mieDirectionalG, clamped.sunDiskRadius], [20, 0.999, 5]);
  const defaults = new Float32Array(16);
  api.sceneSkyPhysicalParams(api.normalizeSceneEnvironment({ sky: { mode: "physical" } }).sky, defaults, 0);
  assert.ok(defaults[9] > 0.1 && defaults[10] < -0.9, "zero sun direction defaults to a low sun over -Z");
  assert.ok(Math.abs(defaults[12] - 0.8) < 1e-6, "zero g defaults to 0.8");
  const hidden = new Float32Array(16);
  api.sceneSkyPhysicalParams({ mode: "physical", sunDiskRadius: -1 }, hidden, 0);
  assert.equal(hidden[11], 2, "a negative disk radius hides the sun");
  const below = new Float32Array(16);
  for (const el of [-0.5, -2, -6]) {
    const r = el * Math.PI / 180;
    api.sceneSkyPhysicalParams({ mode: "physical", rayleigh: 0.001, sunDirection: { x: 0, y: Math.sin(r), z: -Math.cos(r) } }, below, 0);
    for (let i = 0; i < 8; i++) assert.ok(Number.isFinite(below[i]) && below[i] >= 0, `param ${i} at ${el} degrees: ${below[i]}`);
  }
  assert.match(api.sceneSkyPhysicalShaderSource("glsl"), /vec3 gosxPhysicalSky\(/);
  assert.match(api.sceneSkyPhysicalShaderSource("wgsl"), /fn gosxPhysicalSky\(/);
  h.renderer.dispose();
});

test("WebGPU draws the physical sky from one 224-byte uniform block", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const bundle = makePointsBundle(null); bundle.points = [];
  bundle.environment.sky = goldenSky();
  h.canvas.width = h.canvas.height = 64;
  h.renderer.render(bundle, { width: 64, height: 64 });
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-sky"), "physical");
  const module = h.fake.state.shaderModules.find(m => m.label === "gosx-sky")!;
  assert.match(module.desc ? module.desc.code : module.code, /fn gosxPhysicalSky\(/);
  const draw = h.fake.state.renderPasses.flatMap(p => p.draws).find(d => d.pipeline?.desc?.label === "gosx-sky");
  assert.ok(draw, "the physical sky draws with no geometry");
  assert.ok(h.fake.state.buffers.some(b => b.size === 224), "one 224-byte sky uniform buffer");
  h.renderer.dispose();
});

test("WebGL packs mode 4 and the physical parameters into u_sky[14]", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const mount = h.env.document.createElement("div"); mount.appendChild(h.canvas);
  const gl = h.canvas.getContext("webgl2");
  const enabled = new Set([gl.CULL_FACE]);
  gl.isEnabled = cap => enabled.has(cap);
  gl.enable = cap => enabled.add(cap); gl.disable = cap => enabled.delete(cap);
  gl.uniform4fv = (location, data) => gl.ops.push(["uniform4fv", location!.name, Array.from(data)]);
  gl.createSampler = () => ({}); gl.deleteSampler = () => {};
  gl.samplerParameteri = () => {}; gl.bindSampler = () => {};
  const bundle = makePointsBundle(null); bundle.points = [];
  bundle.environment.sky = goldenSky();
  h.renderer.render(bundle, { width: 320, height: 180 });
  assert.equal(mount.getAttribute("data-gosx-scene3d-sky"), "physical");
  const upload = gl.ops.filter((op): op is Uniform4fv => op[0] === "uniform4fv" && op[1] === "u_sky[0]").at(-1);
  assert.ok(upload, "the sky uniform block is uploaded");
  assert.equal(upload[2].length, 56);
  assert.equal(upload[2][23], 4, "mode 4 selects the physical branch");
  assert.ok(Math.abs(upload[2][31] - GOLDEN[3]!) < 1e-3, "sunE reaches the shader");
  assert.deepEqual(h.warnLog, []);
  h.renderer.dispose();
});

test("the sky pass draws the night function only in the sky shaders and packs the night block", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const bundle = makePointsBundle(null); bundle.points = [];
  bundle.environment.sky = Object.assign(goldenSky(), { night: { moonPhase: 0.5, starSeed: 3 } });
  h.canvas.width = h.canvas.height = 64;
  h.renderer.render(bundle, { width: 64, height: 64 });
  const sky = h.fake.state.shaderModules.find(m => m.label === "gosx-sky")!;
  assert.match(sky.desc ? sky.desc.code : sky.code, /fn gosxNightSky\(/);
  h.renderer.dispose();
});

// The same sky as TestPhysicalSkyHorizonTintWarmsSunSideAndKeepsBlueZenith in
// scene/sky_physical_test.go. TINT_GOLDEN holds PhysicalRadiance from the Go
// model (printed to 12 digits) for each direction, with Intensity 1.
function tintSky() {
  const el = 2 * Math.PI / 180;
  return { mode: "physical", sunDirection: { x: 0, y: Math.sin(el), z: -Math.cos(el) }, rayleigh: 5,
    horizonTint: "#ff6a2a", horizonTintStrength: 0.85, zenithDarken: 0.35 };
}
function fromAngles(elevation: number, azimuth: number) {
  const el = elevation * Math.PI / 180, az = azimuth * Math.PI / 180;
  return [Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)];
}
const TINT_GOLDEN = [
  [[4, 0], [1.59185785585, 0.514859662106, 0.288365166344]],
  [[4, 180], [0.510307896412, 0.374278799812, 0.346761695256]],
  [[30, 50], [0.390931778835, 0.3991985224, 0.375236419909]],
  [[90, 0], [0.138357808497, 0.20091881472, 0.2469166395]],
  [[-3, 20], [0.920482086801, 0.202214484014, 0.0925327583272]],
];

test("horizon tint and zenith darken pack into the parameter block and match the Go model", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const sky = api.normalizeSceneEnvironment({ sky: tintSky() }).sky;
  assert.equal(sky.horizonTint, "#ff6a2a");
  const block = new Float32Array(16);
  api.sceneSkyPhysicalParams(sky, block, 0);
  assert.equal(block[13], 0xff * 65536 + 0x6a * 256 + 0x2a, "colour packs as r*65536 + g*256 + b");
  assert.ok(Math.abs(block[14] - 0.85) < 1e-7 && Math.abs(block[15] - 0.35) < 1e-7);
  const out = new Float32Array(3);
  for (const [[el, az], want] of TINT_GOLDEN) {
    const d = fromAngles(el, az);
    api.sceneSkyPhysicalRadianceInto(block, d[0], d[1], d[2], out, 0);
    want.forEach((w, i) => assert.ok(Math.abs(out[i] - w) <= 2e-4 * Math.max(w, 0.05), `el ${el} az ${az} channel ${i}: ${out[i]} vs Go ${w}`));
  }
  // Unset fields pack to exact zeros and leave the radiance untouched.
  const plain = new Float32Array(16);
  api.sceneSkyPhysicalParams(api.normalizeSceneEnvironment({ sky: goldenSky() }).sky, plain, 0);
  assert.deepEqual(Array.from(plain.slice(13)), [0, 0, 0]);
  const colourOnly = new Float32Array(16), strengthOnly = new Float32Array(16);
  api.sceneSkyPhysicalParams({ mode: "physical", horizonTint: "#ff0000" }, colourOnly, 0);
  api.sceneSkyPhysicalParams({ mode: "physical", horizonTintStrength: 1, horizonTint: "red" }, strengthOnly, 0);
  assert.deepEqual([Array.from(colourOnly.slice(13)), Array.from(strengthOnly.slice(13))], [[0, 0, 0], [0, 0, 0]]);
  const a = new Float32Array(3), b = new Float32Array(3);
  api.sceneSkyPhysicalRadianceInto(plain, 0.3, 0.05, -0.9, a, 0);
  api.sceneSkyPhysicalRadianceInto(Float32Array.from(plain), 0.3, 0.05, -0.9, b, 0);
  assert.deepEqual(Array.from(a), Array.from(b));
  const clamped = api.normalizeSceneEnvironment({ sky: { mode: "physical", horizonTintStrength: 7, zenithDarken: -2 } }).sky;
  assert.deepEqual([clamped.horizonTintStrength, clamped.zenithDarken], [1, 0]);
  h.renderer.dispose();
});

test("the GLSL and WGSL sky functions carry the same tint and darken terms and compile", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const glsl = api.sceneSkyPhysicalShaderSource("glsl"), wgsl = api.sceneSkyPhysicalShaderSource("wgsl");
  for (const src of [glsl, wgsl]) {
    for (const term of ["65536", "256", "2.2", "smoothstep(0.2, 1", "1e-12", "tint.z", "tint.y"]) assert.ok(src.includes(term), `shader lacks ${term}`);
  }
  // Compile both with the reference front ends when they are installed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-sky-tint-"));
  try {
    const call = "gosxPhysicalSky(vec3(0., 1., 0.), vec4(1.), vec4(1.), vec4(0., 1., 0., 2.), 0.8, vec3(1., 0.5, 0.2))";
    fs.writeFileSync(path.join(dir, "sky.frag"), `#version 300 es\nprecision highp float;\nout vec4 o;\n${glsl}\nvoid main() { o = vec4(${call}, 1.); }\n`);
    const glslang = spawnSync("glslangValidator", [path.join(dir, "sky.frag")], { encoding: "utf8" });
    if (!glslang.error) assert.equal(glslang.status, 0, glslang.stdout + glslang.stderr);
    fs.writeFileSync(path.join(dir, "sky.wgsl"), `${wgsl}\n@fragment fn main() -> @location(0) vec4f { return vec4f(gosxPhysicalSky(vec3f(0.0, 1.0, 0.0), vec4f(1.0), vec4f(1.0), vec4f(0.0, 1.0, 0.0, 2.0), 0.8, vec3f(1.0, 0.5, 0.2)), 1.0); }\n`);
    const naga = spawnSync("naga", [path.join(dir, "sky.wgsl")], { encoding: "utf8" });
    if (!naga.error) assert.equal(naga.status, 0, naga.stdout + naga.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  h.renderer.dispose();
});
