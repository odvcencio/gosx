// Recheck a saved hardware run without Chrome or a GPU. Use the exact
// checkout under test so the budget, bundle lock and neural model agree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importFixture } from "./scene3d-canvas-proof.mts";

const root = fileURLToPath(new URL("../", import.meta.url));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const budgetFile = path.join(root, "perf/budgets/default.json");
const rules: string[] = JSON.parse(fs.readFileSync(budgetFile, "utf8")).profiles.scene3d.assertions;

export function frameBudget(key: string) {
  const rule = rules.find(s => s.startsWith(key + " <= "));
  const value = Number(rule?.split(" <= ")[1]);
  if (!(value > 0 && Number.isFinite(value))) throw new Error("Missing " + key + " budget");
  return value;
}

export function framePercentiles(intervals: number[]) {
  assert.ok(Array.isArray(intervals) && intervals.length > 0 &&
    intervals.every(n => Number.isFinite(n) && n > 0), "Missing or invalid frame interval");
  const sorted = intervals.slice().sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
  return { p50: pct(0.50), p95: pct(0.95), p99: pct(0.99), max: sorted.at(-1)! };
}

export function checkFrameWindow(timing: any, intervals: number[], backend: string) {
  assert.ok(Array.isArray(intervals) && intervals.length >= 360 && intervals.length <= 36000);
  assert.equal(timing.frames, intervals.length);
  assert.equal(timing.completed, intervals.length);
  const { stats } = timing;
  assert.equal(stats.backend, backend);
  assert.ok(!stats.fallbackReason);
  assert.deepEqual([stats.width, stats.height, stats.pixelRatio], [640, 360, 1]);
  assert.deepEqual([stats.pendingResources, stats.failedResources], [0, 0]);
  const percentiles = framePercentiles(intervals);
  for (const [name, ms] of Object.entries(percentiles)) assert.equal(timing[name], ms, name);
  for (const name of ["p95", "p99"] as const) {
    const budget = frameBudget("scene_" + name);
    assert.equal(timing[name + "Budget"], budget, name + " budget changed");
    assert.ok(percentiles[name] <= budget, backend + " exceeds " + name + " budget");
  }
}

export const softwareAdapter = /swiftshader|llvmpipe|softpipe|lavapipe|software|microsoft basic|warp\b|fallback/i;

// Bind the receipt to all diagnostic outputs. This detects mixed or truncated
// artifacts before comparing their measurements against the checked-out code.
export function sceneFrameArtifacts(out: string) {
  const files: Record<string, string> = {};
  for (const backend of ["webgpu", "webgl"]) {
    for (const suffix of ["flat.png", "relief.png", "inspector.png", "intervals.json",
      "textured.png", "cubic-0.png", "cubic-1.png", "cubic-2.png", "cubic-3.png"]) {
      const name = backend + "-" + suffix;
      const bytes = fs.readFileSync(path.join(out, name));
      assert.ok(bytes.length, name);
      files[name] = sha256(bytes);
    }
    assert.notEqual(files[backend + "-flat.png"], files[backend + "-relief.png"]);
  }
  return files;
}

export function verifySceneFrameEvidence(out: string) {
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(out, name), "utf8"));
  const report = read("scene3d-browser-proof.json");
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  assert.equal(report.release, revision);
  assert.equal(report.revision, revision);
  assert.equal(report.ok, true);
  assert.equal(report.dirty, false);
  assert.equal(report.software, false);
  assert.equal(report.passes, false);
  assert.equal(report.surfaceObjects, 49);
  assert.deepEqual(report.viewport, [640, 360]);
  assert.deepEqual(report.artifacts, sceneFrameArtifacts(out));
  const lock = fs.readFileSync(path.join(root, "client/runtime/bundle.lock.json"));
  assert.equal(report.lock, sha256(lock));
  const hashes = new Map(JSON.parse(lock.toString()).outputs.map((o: any) => [o.path, o.sha256]));
  const model = path.join(root, "examples/gosx-docs/public/models/scene3d-ml/scene3d-brdf-velvet-q8.mll");
  assert.equal(report.cases.length, 10);
  for (const backend of ["webgpu", "webgl"]) {
    for (const mode of ["fly", "drag", "surface", "textured", "cubic"]) {
      const c = report.cases.find((entry: any) => entry.backend === backend && entry.mode === mode);
      assert.equal(c?.ok, true, backend + " " + mode);
      assert.deepEqual(c.errors, []);
      assert.deepEqual(c.unpinned, []);
      assert.equal(c.adapter.renderer, backend);
      assert.ok(c.adapter.name && !c.adapter.fallback);
      assert.doesNotMatch(c.adapter.name, softwareAdapter);
      assert.ok(c.scripts["bootstrap.js"]);
      for (const [name, actual] of Object.entries(c.scripts)) {
        const expected = hashes.get((name === "host-compat.js" ? "client/runtime/host/" : "client/js/") + name);
        assert.ok(expected && expected === actual, "Unpinned script " + name);
      }
      if (mode === "surface") {
        assert.deepEqual(c.pixels, report.viewport);
        assert.equal(c.lightModel, "physical");
        assert.ok(c.delta.pixels > 0 && c.delta.changed > c.delta.pixels * 0.02);
        assert.equal(c.restored.pixels, c.delta.pixels);
        assert.equal(c.restored.changed, 0, "Parallax did not restore the initial surface");
        if (backend === "webgpu") assert.equal(c.neuralBRDF, sha256(fs.readFileSync(model)));
        checkFrameWindow(c.timing, read(backend + "-intervals.json"), backend);
      } else if (mode === "textured") {
        assert.equal(c.model, sha256(importFixture(mode).bytes));
        for (const key of ["red", "green", "blue", "yellow"]) assert.ok(c.colors[key] > 100);
      } else if (mode === "cubic") {
        assert.equal(c.model, sha256(importFixture(mode).bytes));
        assert.deepEqual(c.poses.map((p: any) => p.time), [0, 1.25, 0.5, 0]);
        for (const pose of c.poses) {
          assert.ok(pose.actual > 0 && pose.expected > 0 && pose.iou > 0.95 && pose.iou <= 1);
          assert.match(pose.rgba, /^[0-9a-f]{64}$/);
        }
        assert.notEqual(c.poses[1].rgba, c.poses[0].rgba);
        assert.equal(c.poses[3].rgba, c.poses[0].rgba);
      } else if (mode === "fly") {
        assert.equal(c.input.pointerLock, true);
        assert.equal(c.input.commit.phase, "end");
        assert.equal(c.input.commit.target, "target");
      } else {
        assert.equal(c.input["$drag.targetIndex"], 0);
        assert.ok(Math.hypot(c.input["$drag.x"], c.input["$drag.y"]) > 0.001);
      }
    }
  }
  console.log("Verified Scene3D hardware frame evidence for", revision);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) throw new Error("Pass the Scene3D hardware artifact directory");
  verifySceneFrameEvidence(out);
}
