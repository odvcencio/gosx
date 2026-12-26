import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test, { before } from "node:test";
import sizeBudgetPolicy from "./size-budget-policy.ts";

const { evaluateSizeBudget } = sizeBudgetPolicy as any;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..", "..");
const runFile = promisify(execFile);
let runtimeRoot = "";
let runtimeFiles: Record<string, string> = {};
before(async () => {
  runtimeRoot = (await runFile("nice", ["-n", "15", "go", "run", "-p", "4", "./runtimetest/cmd/root"], {
    cwd: repoRoot,
    env: { ...process.env, GOWORK: "off" },
    encoding: "utf8",
  })).stdout.trim();
  runtimeFiles = JSON.parse(fs.readFileSync(path.join(runtimeRoot, "runtime-test-files.json"), "utf8"));
});

// Check the generated files and the first-load combinations independently.
// Git history records measurements for previous revisions. Keep changes
// to the targets here so reviews can compare each number directly.
const budgets = [
  { file: "bootstrap-feature-scene3d-clustered-lights.js", raw: 16198, gzip: 5319, brotli: 4867 },
  { file: "bootstrap-feature-scene3d-environment-probes.js", raw: 4456, gzip: 1852, brotli: 1705 },
  { file: "bootstrap-feature-hub-document.js", raw: 7330, gzip: 3074, brotli: 2801 },
  { file: "bootstrap-feature-netplay.js", raw: 4400, gzip: 1800, brotli: 1650 },
  { file: "bootstrap-feature-engine-worker.js", raw: 41266, gzip: 13013, brotli: 12116 },
  { file: "bootstrap-feature-arcade-audio.js", raw: 8400, gzip: 2800, brotli: 2570 },
  { file: "bootstrap-feature-motion-track.js", raw: 3674, gzip: 1500, brotli: 1350 },
  { file: "bootstrap-feature-motion-transport.js", raw: 7000, gzip: 2500, brotli: 2200 },
  { file: "bootstrap-feature-motion-scene.js", raw: 7500, gzip: 3100, brotli: 2800 },
  { file: "bootstrap-feature-motion-svg.js", raw: 4000, gzip: 1800, brotli: 1600 },
  { file: "bootstrap-feature-scene3d-experience.js", raw: 10701, gzip: 4578, brotli: 4115 },
  { file: "bootstrap-feature-scene3d-hierarchy.js", raw: 5_630, gzip: 2_360, brotli: 2_148 },
  { file: "bootstrap-feature-scene3d-selena-lighting.js", raw: 4_184, gzip: 1_798, brotli: 1_650 },
  { file: "bootstrap-feature-scene3d-data-texture.js", raw: 7_165, gzip: 2_977, brotli: 2_705 },
  { file: "bootstrap-feature-scene3d-warmup.js", raw: 4962, gzip: 1895, brotli: 1706 },
  { file: "bootstrap-feature-scene3d-text-atlas.js", raw: 1_676, gzip: 872, brotli: 784 },
  { file: "bootstrap-feature-scene3d-timeline.js", raw: 5_400, gzip: 2_400, brotli: 2_200 },
  { file: "bootstrap-feature-scene3d-zoom.js", raw: 6287, gzip: 2480, brotli: 2196 },
  { file: "bootstrap-feature-scene3d-crowd.js", raw: 59483, gzip: 18312, brotli: 16800 },
  { file: "bootstrap-feature-scene3d-particle-burst.js", raw: 5_600, gzip: 2_400, brotli: 2_200 },
  { file: "bootstrap-feature-scene3d-ribbon.js", raw: 11_000, gzip: 4_700, brotli: 4_200 },
  { file: "bootstrap-feature-scene3d-depthfx.js", raw: 50312, gzip: 15786, brotli: 14457 },
  { file: "bootstrap-feature-scene3d-smaa.js", raw: 15_000, gzip: 5_300, brotli: 4_900 },
  // Waves 20–36: HDR calibration, optics/DOF/dual-Kawase bloom, TAA/TAAU validation, and Wave 34 frontier modules.
  { file: "bootstrap-feature-scene3d-postfx-webgpu.js", raw: 142741, gzip: 43118, brotli: 38733 },
  { file: "bootstrap-feature-scene3d-postfx-webgl.js", raw: 28557, gzip: 9964, brotli: 9292 },
  { file: "bootstrap-feature-scene3d-vessel.js", raw: 42345, gzip: 15604, brotli: 14230 },
  // Wave 38: live NRC reservoir/cascade exchange WGSL, VSM feedback/mip, cloud transmittance, splat GPU counter & worker codecs.
  { file: "bootstrap.js", raw: 2592000, gzip: 768000, brotli: 619000 },
  { file: "bootstrap-runtime.js", raw: 195094, gzip: 55702, brotli: 49864 },
  { file: "bootstrap-lite.js", raw: 155214, gzip: 43907, brotli: 39858 },
  { file: "bootstrap-feature-scene3d-webgl.js", raw: 386429, gzip: 123477, brotli: 106719 },
  { file: "bootstrap-feature-scene3d.js", raw: 678900, gzip: 201175, brotli: 171628 },
  { file: "bootstrap-feature-scene3d-walk.js", raw: 11659, gzip: 4600, brotli: 4200 },
  { file: "bootstrap-feature-scene3d-terrain.js", raw: 41983, gzip: 12859, brotli: 11976 },
  { file: "bootstrap-feature-scene3d-terrain-tiles.js", raw: 15449, gzip: 5249, brotli: 4804 },
  { file: "bootstrap-feature-scene3d-neural-ml.js", raw: 68500, gzip: 19600, brotli: 17900 },
  { file: "bootstrap-feature-scene3d-xr.js", raw: 2201, gzip: 1032, brotli: 929 },
  { file: "bootstrap-feature-scene3d-xr-session.js", raw: 11_200, gzip: 4_450, brotli: 4_100 },
  { file: "bootstrap-feature-scene3d-compute.js", raw: 33305, gzip: 10551, brotli: 9745 },
  // Loaded only by scenes that turn GPU-driven drawing on: the host, then the
  // controller for environment.gpuDriven.
  { file: "bootstrap-feature-scene3d-gpu-driven-host.js", raw: 38765, gzip: 12896, brotli: 12101 },
  { file: "bootstrap-feature-scene3d-gpu-driven.js", raw: 28017, gzip: 9438, brotli: 8770 },
  // Loaded only by scenes with an authored shader on an instanced mesh.
  { file: "bootstrap-feature-scene3d-instanced-shaders.js", raw: 5700, gzip: 2450, brotli: 2300 },
  { file: "bootstrap-feature-scene3d-decompress.js", raw: 9500, gzip: 3800, brotli: 3300 },
  { file: "bootstrap-feature-scene3d-command.js", raw: 19505, gzip: 8196, brotli: 7493 },
  { file: "bootstrap-feature-scene3d-pose-interp.js", raw: 3185, gzip: 1449, brotli: 1348 },
  { file: "bootstrap-feature-scene3d-hydrate.js", raw: 2200, gzip: 1000, brotli: 900 },
  { file: "bootstrap-feature-scene3d-ocean-fft.js", raw: 266149, gzip: 41106, brotli: 35000 },
  { file: "bootstrap-feature-textlayout.js", raw: 44000, gzip: 11200, brotli: 10000 },
  { file: "bootstrap-feature-scene3d-webgpu.js", raw: 549432, gzip: 171353, brotli: 145322 },
  { file: "bootstrap-feature-scene3d-gltf.js", raw: 99154, gzip: 34300, brotli: 31445 },
  { file: "bootstrap-feature-scene3d-animation.js", raw: 27155, gzip: 9787, brotli: 8937 },
  { file: "bootstrap-feature-scene3d-animation-graph.js", raw: 65907, gzip: 22720, brotli: 20799 },
  { file: "bootstrap-feature-engines.js", raw: 38264, gzip: 11292, brotli: 10408 },
  { file: "bootstrap-feature-engine-surfaces.js", raw: 23480, gzip: 7420, brotli: 6678 },
  { file: "bootstrap-feature-lit2d.js", raw: 88100, gzip: 23200, brotli: 21000 },
  { file: "bootstrap-feature-video.js", raw: 51053, gzip: 15724, brotli: 14674 },
  { file: "../runtime/host/host-compat.js", raw: 5707, gzip: 1014, brotli: 895 },
  { file: "bootstrap-feature-deferred-engines.js", raw: 2948, gzip: 1245, brotli: 1106 },
  { file: "bootstrap-feature-controllers.js", raw: 6973, gzip: 2239, brotli: 1922 },
  { file: "bootstrap-controller-input.js", raw: 8230, gzip: 3230, brotli: 2960 },
  { file: "bootstrap-feature-hubs.js", raw: 60455, gzip: 19936, brotli: 18139 },
  { file: "bootstrap-feature-islands.js", raw: 21351, gzip: 7087, brotli: 6446 },
  { file: "bootstrap-feature-workbench.js", raw: 13500, gzip: 5200, brotli: 4800 },
];

// A lazy chunk counts on the routes that load it.
const routeBudgets = [
  {
    name: "video selective runtime",
    files: ["bootstrap-runtime.js", "bootstrap-feature-engines.js", "bootstrap-feature-video.js"],
    raw: 294416,
    gzip: 84204,
    brotli: 76012,
    maxMonolithFraction: 0.25,
  },
  {
    name: "Scene3D Chromium route (WebGPU, with labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-engines.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgpu.js",
      "bootstrap-feature-textlayout.js",
      "bootstrap-feature-scene3d-overlay-dom.js",
    ],
    raw: 1512682,
    gzip: 450382,
    brotli: 387464,
  },
  {
    name: "Scene3D Safari and Firefox route (WebGL, with labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-engines.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgl.js",
      "bootstrap-feature-textlayout.js",
      "bootstrap-feature-scene3d-overlay-dom.js",
    ],
    raw: 1378708,
    gzip: 411143,
    brotli: 355965,
  },
  {
    name: "Scene3D Chromium route after a WebGPU device loss (both backends, with labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-engines.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgpu.js",
      "bootstrap-feature-scene3d-webgl.js",
      "bootstrap-feature-textlayout.js",
      "bootstrap-feature-scene3d-overlay-dom.js",
    ],
    raw: 1899111,
    gzip: 574962,
    brotli: 494183,
  },
  {
    name: "Scene3D minimal route (WebGPU, no islands, no hub, no labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgpu.js",
    ],
    raw: 1399717,
    gzip: 419462,
    brotli: 359182,
  },
  {
    name: "Scene3D minimal route (WebGL, no islands, no hub, no labels)",
    files: ["bootstrap-runtime.js", "bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgl.js"],
    raw: 1265743,
    gzip: 380223,
    brotli: 327683,
  },
];

function fileSize(relativePath: any) {
  const name = path.basename(relativePath);
  assert.ok(runtimeFiles[name], "missing built runtime output " + name);
  const absolute = path.join(runtimeRoot, runtimeFiles[name]);
  return fs.statSync(absolute).size;
}

// Navigation entry points use raw ceilings. buildbootstrap checks their sidecars.
const navigationBudgets = [
  { file: "../runtime/host/navigation-runtime.min.js", raw: 95000 },
  { file: "../runtime/host/navigation-managed.js", raw: 89069 },
];

function assertGovernedSize(t: any, actual: any, target: any, metric: any, label: any, hardLimitErrors?: string[]) {
  const result = evaluateSizeBudget(actual, target, metric);
  if (result.warningExceeded && !result.hardLimitExceeded) {
    t.diagnostic(
      `${label} ${metric} size ${result.actual} is above warning limit ${result.warningLimit} ` +
      `(reviewed target ${result.target}); hard limit ${result.hardLimit}`,
    );
  }
  const hardLimitMessage: string =
    `${label} ${metric} size ${result.actual} exceeds hard limit ${result.hardLimit} ` +
      `(reviewed target ${result.target} + ${result.errorAllowance} governed allowance)`;
  if (hardLimitErrors !== undefined) {
    if (result.hardLimitExceeded) {
      hardLimitErrors.push(hardLimitMessage);
    }
  } else {
    assert.ok(!result.hardLimitExceeded, hardLimitMessage);
  }
}

test("both navigation entry points stay within their governed raw size budgets", (t: any) => {
  for (const budget of navigationBudgets) {
    assertGovernedSize(t, fileSize(budget.file), budget.raw, "raw", budget.file);
  }
});

test("generated bootstrap bundles stay within governed runtime size budgets", (t: any) => {
  const hardLimitErrors: string[] = [];
  assert.equal(new Set(budgets.map(b => b.file)).size, budgets.length, "Each generated file has one size target");
  for (const budget of budgets) {
    const raw = fileSize(budget.file);
    const gzip = fileSize(`${budget.file}.gz`);
    const brotli = fileSize(`${budget.file}.br`);

    assertGovernedSize(t, raw, budget.raw, "raw", budget.file, hardLimitErrors);
    assertGovernedSize(t, gzip, budget.gzip, "gzip", `${budget.file}.gz`, hardLimitErrors);
    assertGovernedSize(t, brotli, budget.brotli, "brotli", `${budget.file}.br`, hardLimitErrors);
    assert.ok(gzip < raw, `${budget.file}.gz should be smaller than raw JS`);
    assert.ok(brotli <= gzip, `${budget.file}.br should be no larger than gzip`);
  }
  assert.ok(hardLimitErrors.length === 0, hardLimitErrors.join("\n"));
});

test("selective runtime route surfaces stay within governed first-load budgets", (t: any) => {
  const monolithRaw = fileSize("bootstrap.js");
  const hardLimitErrors: string[] = [];
  for (const budget of routeBudgets) {
    const raw = budget.files.reduce((sum, file) => sum + fileSize(file), 0);
    const gzip = budget.files.reduce((sum, file) => sum + fileSize(`${file}.gz`), 0);
    const brotli = budget.files.reduce((sum, file) => sum + fileSize(`${file}.br`), 0);

    assertGovernedSize(t, raw, budget.raw, "raw", budget.name, hardLimitErrors);
    assertGovernedSize(t, gzip, budget.gzip, "gzip", `${budget.name}.gz`, hardLimitErrors);
    assertGovernedSize(t, brotli, budget.brotli, "brotli", `${budget.name}.br`, hardLimitErrors);
    if (typeof budget.maxMonolithFraction === "number") {
      assert.ok(
        raw < monolithRaw * budget.maxMonolithFraction,
        `${budget.name} should stay below ${budget.maxMonolithFraction * 100}% of legacy monolith raw size`,
      );
    }
  }
  assert.ok(hardLimitErrors.length === 0, hardLimitErrors.join("\n"));
});

// Regression guard for the mobile-GPU throttle bug (spore
// spore.2026-06-24.claude-opus.verify-artifact-and-all-copies): the device-
// capability predicate must stay a single source of truth (gosxLowEndHardware)
// and require BOTH low memory AND few cores. It previously lived inline in two
// files joined by OR; since mobile Chrome reports deviceMemory<=4 near-
// universally, that OR throttled capable phones to the low-power GPU.
test("device-capability gate stays DRY (gosxLowEndHardware, AND-form, no inlined OR drift)", () => {
  const srcDir = path.join(__dirname, "bootstrap-src");
  // The Scene3D consumer of gosxLowEndHardware moved from bootstrap-src to
  // client/runtime/scene3d as a typed source file, so the scan must cover
  // both directories or it undercounts the reference floor below.
  const scene3dDir = path.join(__dirname, "..", "runtime", "scene3d");
  // bootstrap-src is a mixed directory: sources that parse standalone are
  // TypeScript, while the concatenation fragments (prefix/suffix wrapper pairs)
  // must stay JavaScript because each .ts source is transpiled on its own.
  // Scan both extensions or the counts below silently undercount.
  const scanDirs = [
    { dir: srcDir, exts: [".js", ".ts"] },
    { dir: scene3dDir, exts: [".ts"] },
  ];
  let definitions = 0;
  let references = 0;
  for (const { dir, exts } of scanDirs) {
    const files = fs.readdirSync(dir).filter((f: any) => exts.some((ext) => f.endsWith(ext)));
    for (const f of files) {
      const body = fs.readFileSync(path.join(dir, f), "utf8");
      assert.ok(
        !/deviceMemory\s*<=\s*4\s*\)\s*\|\|\s*\(?\s*hardwareConcurrency/.test(body) &&
          !/hardwareConcurrency\s*<=\s*4\s*\)\s*\|\|\s*\(?\s*deviceMemory/.test(body),
        `inlined OR-form device-capability predicate found in ${f}; derive it from gosxLowEndHardware instead`,
      );
      definitions += (body.match(/function\s+gosxLowEndHardware\s*\(/g) || []).length;
      references += (body.match(/gosxLowEndHardware\s*\(/g) || []).length;
    }
  }
  assert.equal(definitions, 1, "gosxLowEndHardware must be defined exactly once (single source of truth)");
  assert.ok(references >= 3, "gosxLowEndHardware should back both lowPower and constrainedHardware");
  const env = fs.readFileSync(path.join(srcDir, "05-document-env.ts"), "utf8");
  assert.ok(
    /function\s+gosxLowEndHardware[\s\S]{0,200}<=\s*4\s*\)\s*&&\s*\(/.test(env),
    "gosxLowEndHardware must AND the memory and core checks (not OR)",
  );
});

// The closure gate. Every chunk is one script, so an identifier that no source
// file in the chunk declares throws ReferenceError the first time the chunk
// reaches it. A size gate cannot see that, and a split that leaves a symbol
// behind ships a latent crash. cmd/buildbootstrap/closure.go parses each chunk
// with a real JavaScript parser, builds real scopes, and reports the free
// identifiers, minus the browser globals and minus the names the chunk guards
// with `typeof X === "function"`.
//
// The check found four latent ReferenceErrors when it first ran:
// sceneSelenaUniformData (WebGPU custom post effects), gosxLowEndHardware (the
// Scene3D device-capability gate), and flyMode plus cancelOrbitInertia (the
// managed control-forms camera). All four are fixed.
//
// cmd/buildbootstrap/freevars.mjs is the acorn cross-check of the same
// analysis. It needs npm, so it is a tool, not the gate.
test("every generated chunk is closed over its own scope plus real globals", async () => {
  await runFile("nice", ["-n", "15", "go", "run", "-p", "4", ".", "-closure"], {
    cwd: path.join(repoRoot, "cmd", "buildbootstrap"),
    env: { ...process.env, GOWORK: "off" },
  });
});
