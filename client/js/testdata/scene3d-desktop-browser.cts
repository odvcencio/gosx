// CI exercises browser input and pixels under SwiftShader. Hardware timing
// is collected separately, on a clean checkout pinned to a release SHA.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [root, out] = process.argv.slice(2);
assert.ok(root && out, "Expected a GoSX checkout and a fresh output directory");
const reportPath = path.join(out, "scene3d-browser-proof.json");
assert.ok(!fs.existsSync(reportPath), "Output already contains a report");
execFileSync(process.execPath, ["scripts/scene3d-browser-proof.mts", "--software", "--out=" + out],
  { cwd: root, stdio: "inherit", timeout: 300000 });
const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
assert.equal(report.software, true);
assert.equal(report.ok, true);
assert.equal(report.cases.length, 10);
if (process.env.GOSX_EXPECTED_CHROME_VERSION)
  assert.equal(report.browser, process.env.GOSX_EXPECTED_CHROME_VERSION);
for (const backend of ["webgpu", "webgl"]) {
  function read(mode: string) {
    const run = report.cases.find((c: any) => c.backend === backend && c.mode === mode);
    assert.ok(run?.ok && !run.adapter.fallback);
    assert.equal(run.adapter.renderer, backend);
    assert.deepEqual(run.errors, []);
    return run;
  }
  const fly = read("fly").input;
  assert.equal(fly.pointerLock, true);
  assert.notDeepEqual(fly.before, fly.after);
  assert.equal(fly.commit.phase, "end");
  assert.equal(fly.commit.target, "target");
  assert.ok(fly.commit.position.x > 0.3);
  const drag = read("drag").input;
  assert.equal(drag["$drag.targetIndex"], 0);
  assert.ok(Math.hypot(drag["$drag.x"], drag["$drag.y"]) > 0.001);
  const colors = read("textured").colors;
  for (const key of ["red", "green", "blue", "yellow"]) assert.ok(colors[key] > 100);
  const poses = read("cubic").poses;
  assert.deepEqual(poses.map((p: any) => p.time), [0, 1.25, 0.5, 0]);
  assert.ok(poses.every((p: any) => p.iou > 0.95));
  assert.equal(poses[0].rgba, poses[3].rgba);
  const surface = read("surface");
  assert.ok(surface.delta.changed > surface.delta.pixels * 0.02);
  assert.equal(surface.timing, undefined);
  console.log("desktop-flight-drag-and-gizmo", backend, report.browser);
}

const postOut = path.join(out, "effects");
execFileSync(process.execPath, ["scripts/scene3d-browser-proof.mts", "--software", "--passes", "--out=" + postOut],
  { cwd: root, stdio: "inherit", timeout: 300000 });
const effects = JSON.parse(fs.readFileSync(path.join(postOut, "scene3d-browser-proof.json"), "utf8"));
assert.ok(effects.ok && effects.software && effects.browser === report.browser);
assert.equal(effects.cases.length, 2);
for (const run of effects.cases) {
  assert.ok(run.ok && run.adapter.renderer === run.backend && !run.adapter.fallback);
  assert.deepEqual(run.errors, []);
}
const maskOut = path.join(out, "cutouts");
execFileSync(process.execPath, ["scripts/scene3d-browser-proof.mts", "--software", "--cutouts", "--out=" + maskOut],
  { cwd: root, stdio: "inherit", timeout: 180000 });
const masks = JSON.parse(fs.readFileSync(path.join(maskOut, "scene3d-browser-proof.json"), "utf8"));
assert.ok(masks.ok && masks.software && masks.browser === report.browser);
assert.equal(masks.cases.length, 4);
for (const run of masks.cases) {
  assert.ok(run.ok && run.delta.cut.changed > 0 && run.delta.remain.changed > 0);
  assert.ok(run.delta.clear.changed < 20 && run.delta.restored.changed < 20);
}
const skyOut = path.join(out, "sky");
execFileSync(process.execPath, ["scripts/scene3d-browser-proof.mts", "--software", "--sky", "--out=" + skyOut],
  { cwd: root, stdio: "inherit", timeout: 180000 });
const lighting = JSON.parse(fs.readFileSync(path.join(skyOut, "scene3d-browser-proof.json"), "utf8"));
assert.ok(lighting.ok && lighting.software && lighting.browser === report.browser);
assert.deepEqual(lighting.cases.map((r: any) => r.delta.bakes), [2, 0]);
const motionOut = path.join(out, "motion");
execFileSync(process.execPath, ["scripts/scene3d-browser-proof.mts", "--software", "--motion", "--out=" + motionOut],
  { cwd: root, stdio: "inherit", timeout: 180000 });
const motion = JSON.parse(fs.readFileSync(path.join(motionOut, "scene3d-browser-proof.json"), "utf8"));
assert.ok(motion.ok && motion.software && motion.browser === report.browser);
assert.equal(motion.cases.length, 2);
for (const run of motion.cases) {
  assert.ok(run.ok && run.motion.cameraFixed && run.motion.stats.moverFrames > 0);
  assert.deepEqual(run.motion.samples.map((s: any) => s.direction), [1, -1]);
  assert.deepEqual(run.errors, []);
}
const materialsOut = path.join(out, "materials");
execFileSync(process.execPath, ["scripts/scene3d-browser-proof.mts", "--software", "--optics", "--out=" + materialsOut],
  { cwd: root, stdio: "inherit", timeout: 300000 });
const materials = JSON.parse(fs.readFileSync(path.join(materialsOut, "scene3d-browser-proof.json"), "utf8"));
assert.ok(materials.ok && materials.software && materials.browser === report.browser);
assert.equal(materials.cases.length, 11);
assert.deepEqual(materials.cases.filter((run: any) => run.mode === "sh").map((run: any) => run.backend), ["webgpu", "webgl"]);
assert.deepEqual(materials.cases.filter((run: any) => run.mode === "area").map((run: any) => run.backend), ["webgpu"]);
for (const run of materials.cases) {
  assert.ok(run.ok && run.adapter.renderer === run.backend && !run.adapter.fallback);
  if (run.backend === "webgpu") assert.equal(run.textureLimit, 16);
  assert.deepEqual(run.errors, []);
}
execFileSync(process.execPath, ["scripts/scene3d-ml-gpu.mts", "--software"],
  { cwd: root, stdio: "inherit", timeout: 300000 });

execFileSync(process.execPath, ["--test", "client/js/scene3d-webgpu-post-pixels.test.ts"],
  { cwd: root, stdio: "inherit", env: { ...process.env, GOSX_VERIFY_POST_PIXELS: "software" }, timeout: 180000 });
