import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  analyzeFrameMetrics,
  createFlagshipReceipt,
  createFlagshipStageManifest,
  encodePNG,
  parseFlagshipProofArgs,
} from "./scene3d-flagship-pipeline-proof.mts";

test("flagship proof CLI parses output, backend, look, and display dimensions", () => {
  assert.deepEqual(parseFlagshipProofArgs([]), {
    software: false,
    out: null,
    receipt: null,
    look: "default",
    width: 640,
    height: 360,
  });
  assert.deepEqual(parseFlagshipProofArgs([
    "--software",
    "--out", "artifacts/flagship.png",
    "--receipt", "artifacts/flagship.json",
    "--look", "golden",
    "--width", "1280",
    "--height", "720",
  ]), {
    software: true,
    out: "artifacts/flagship.png",
    receipt: "artifacts/flagship.json",
    look: "golden",
    width: 1280,
    height: 720,
  });
  assert.equal(parseFlagshipProofArgs(["--look", "noir"]).look, "noir");
  assert.equal(parseFlagshipProofArgs(["--look", "punchy"]).look, "punchy");
  assert.throws(() => parseFlagshipProofArgs(["--look", "sepia"]), /--look must be one of/);
  assert.throws(() => parseFlagshipProofArgs(["--out"]), /--out requires a value/);
  assert.throws(() => parseFlagshipProofArgs(["--out", ""]), /--out requires a value/);
  assert.throws(() => parseFlagshipProofArgs(["--receipt", "--software"]), /--receipt requires a value/);
  assert.throws(() => parseFlagshipProofArgs(["--unknown"]), /unknown flagship proof argument/);
});

test("flagship proof dimensions enforce explicit bounds and integer input", () => {
  assert.equal(parseFlagshipProofArgs(["--width", "16", "--height", "4096"]).width, 16);
  assert.equal(parseFlagshipProofArgs(["--width", "16", "--height", "4096"]).height, 4096);
  for (const value of ["0", "15", "4097", "1.5", "-1", "NaN"]) {
    assert.throws(() => parseFlagshipProofArgs(["--width", value]), /--width must be an integer/);
  }
  assert.throws(() => parseFlagshipProofArgs(["--height", "720px"]), /--height must be an integer/);
});

test("stage manifest contains the complete flagship pipeline and usable WGSL entry points", () => {
  const stages = createFlagshipStageManifest("golden");
  const labels = stages.map((stage) => stage.label);
  for (const required of [
    "studio-ibl-generate",
    "studio-ibl-prefilter",
    "flagship-showcase-scene",
    "selena-curl-particles-compute",
    "selena-curl-particles-render",
    "planar-reflector-blur",
    "planar-reflector-composite",
    "transmission-dispersion",
    "optics-agx-edr-tonemap",
    "selena-post-cinematic",
  ]) assert.ok(labels.includes(required), `missing flagship stage ${required}`);

  for (const stage of stages) {
    assert.ok(stage.code.trim().length > 0, `${stage.label} must include WGSL`);
    assert.ok(stage.code.includes(`fn ${stage.entryPoint}`), `${stage.label} must include ${stage.entryPoint}`);
    assert.ok(stage.code.includes(stage.kind === "compute" ? "@compute" : "@fragment"), `${stage.label} must be the declared shader kind`);
    if (stage.kind === "render") {
      assert.ok(stage.vertexEntryPoint, `${stage.label} needs a vertex entry point`);
      assert.ok((stage.vertexCode ?? stage.code).includes(`fn ${stage.vertexEntryPoint}`), `${stage.label} vertex shader is missing`);
    }
  }
  assert.ok(stages.find((stage) => stage.label === "optics-agx-edr-tonemap")?.code.includes("opticsAgxGolden"));
  assert.throws(() => createFlagshipStageManifest("sepia" as "default"), /unsupported flagship look/);
});

test("frame metrics report coverage, luma, range, and highlight energy", () => {
  const frame = new Uint8Array([
    0, 0, 0, 255,
    255, 255, 255, 255,
    255, 0, 0, 255,
    0, 255, 0, 255,
  ]);
  const metrics = analyzeFrameMetrics(frame, 2, 2);
  assert.equal(metrics.nonZeroPixels, 3);
  assert.equal(metrics.nonZeroCoverage, 0.75);
  assert.ok(metrics.meanLuma > 0.25 && metrics.meanLuma < 0.5);
  assert.equal(metrics.maxLuma, 1);
  assert.ok(metrics.dynamicRange > 0.7);
  assert.ok(metrics.highlightEnergy > 0);
  assert.equal(metrics.minLuma, 0);
});

test("frame metrics reject empty, black, malformed, and non-finite frames", () => {
  assert.throws(() => analyzeFrameMetrics(new Uint8Array(0), 0, 0), /dimensions must be positive/);
  assert.throws(() => analyzeFrameMetrics(new Uint8Array(0), 1, 1), /byte count/);
  assert.throws(() => analyzeFrameMetrics(new Uint8Array(4), 1, 1), /empty or black/);
  assert.throws(() => analyzeFrameMetrics(new Float64Array([Number.NaN, 0, 0, 255]), 1, 1), /non-finite/);
});

test("receipt JSON includes a deterministic SHA-256 of dependency-free PNG bytes", () => {
  const frame = new Uint8Array([
    0, 0, 0, 255,
    255, 220, 160, 255,
    16, 42, 90, 255,
    64, 180, 230, 255,
  ]);
  const metrics = analyzeFrameMetrics(frame, 2, 2);
  const pngBytes = encodePNG(2, 2, frame);
  const receiptInput = {
    backend: "swiftshader",
    adapter: "SwiftShader WebGPU",
    frameMs: 12.34567,
    width: 2,
    height: 2,
    look: "default" as const,
    passesExecuted: ["studio-ibl-generate", "optics-agx-edr-tonemap"],
    metrics,
    pngBytes,
    pngPath: "proof.png",
  };
  const receipt = createFlagshipReceipt(receiptInput);
  const repeated = createFlagshipReceipt(receiptInput);
  assert.deepEqual(receipt, repeated);
  assert.equal(receipt.sha256, createHash("sha256").update(pngBytes).digest("hex"));
  assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.backend, "swiftshader");
  assert.deepEqual(receipt.passesExecuted, receiptInput.passesExecuted);
  assert.deepEqual(JSON.parse(JSON.stringify(receipt)), receipt);
});
