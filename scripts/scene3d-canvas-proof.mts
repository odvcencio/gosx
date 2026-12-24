// Use the same GLBs as the hosted loader tests. Measure the browser's
// presented canvas, including the swap chain.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cubic = require("../client/js/testdata/cubic-spline-fixture.cts");
const textured = require("../client/js/testdata/textured-glb-fixture.cts");

export type ImportMode = "textured" | "cubic";
export function importFixture(mode: ImportMode) {
  const animated = mode === "cubic";
  const src = "/models/" + mode + ".glb";
  return {
    bytes: animated ? cubic.buildCubicSplineGLB() : textured.buildTexturedGLB(),
    src,
    props: {
      camera: { x: animated ? 0.5 : 0, y: animated ? 0.5 : 0, z: 3, fov: 50 },
      lights: [{ id: "key", kind: "directional", intensity: 1.2, directionX: 0, directionY: 0, directionZ: -1 }],
      objects: [], models: [{ id: mode, src, ...(animated ? { clipSampled: true, rootMotion: true } : {}) }],
    },
  };
}

async function canvasPixels(page: any, out: string | undefined, name: string) {
  const shot = await page.locator("#scene canvas").first().screenshot();
  if (out) fs.writeFileSync(path.join(out, name + ".png"), shot);
  const rgba = await page.evaluate(async (data: string) => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const bytes = ctx.getImageData(0, 0, image.width, image.height).data;
    let raw = "";
    for (let i = 0; i < bytes.length; i += 16384) {
      raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
    }
    return btoa(raw);
  }, shot.toString("base64"));
  const pixels = Buffer.from(rgba, "base64");
  assert.equal(pixels.length, 640 * 360 * 4);
  return pixels;
}

// Compare the silhouette with the fixture's analytic Hermite TRS and morph
// pose. Pixel movement alone would miss dropped morphs or a wrong clock.
function triangleCoverage(pixels: Uint8Array, time: number) {
  const world = cubic.expectedWorldPositions(time);
  const focal = 180 / Math.tan(25 * Math.PI / 180);
  const points = [0, 3, 6].map(i => ({
    x: 320 + (world[i] - 0.5) * focal / (3 - world[i+2]),
    y: 180 - (world[i+1] - 0.5) * focal / (3 - world[i+2]),
  }));
  const edges = points.map((a, i) => {
    const b = points[(i + 1) % 3]!;
    return (x: number, y: number) => (x - a.x) * (b.y - a.y) >= (y - a.y) * (b.x - a.x);
  });
  let actual = 0, expected = 0, both = 0;
  for (let y = 0; y < 360; y++) for (let x = 0; x < 640; x++) {
    const i = (y * 640 + x) * 4;
    const visible = pixels[i]! > 45 && pixels[i]! > 1.2 * Math.max(pixels[i+1]!, pixels[i+2]!);
    const inside = edges.every(edge => edge(x + 0.5, y + 0.5));
    if (visible) ++actual;
    if (inside) ++expected;
    if (visible && inside) ++both;
  }
  return { time, actual, expected, iou: both / (actual + expected - both) };
}

export async function checkPresentedModel(page: any, evidence: any, out?: string) {
  const prefix = evidence.backend + "-" + evidence.mode;
  assert.ok(evidence.model, "The imported GLB was not requested");
  if (evidence.mode === "textured") {
    const pixels = await canvasPixels(page, out, prefix);
    const counts = textured.textureColorCounts(pixels);
    evidence.colors = counts;
    for (const key of ["red", "green", "blue", "yellow"] as const) assert.ok(counts[key] > 100, key + " quadrant");
    return;
  }
  evidence.poses = [];
  for (const time of [0, 1.25, 0.5, 0]) {
    await page.evaluate(async (time: number) => {
      const h = (window as any).probe.h;
      // One GSP4 layer referencing animation zero by its glTF index.
      const bytes = new Uint8Array(27), view = new DataView(bytes.buffer);
      bytes.set(new TextEncoder().encode("GSP4"));
      view.setUint16(6, 1, true);
      view.setUint16(8, 5, true);
      bytes.set(new TextEncoder().encode("cubic"), 10);
      bytes[15] = 1;
      view.setUint16(16, 0x8000, true);
      view.setFloat32(18, time, true);
      view.setFloat32(22, 1, true);
      const result = await (window as any).__gosx.scene3d.dispatchClipFrame("scene", bytes);
      if (!result?.applied || result.pending) throw new Error(JSON.stringify(result));
      h.setAnimationClock({ timeSeconds: time, paused: true });
    }, time);
    await page.waitForFunction(() => !(window as any).probe.h.getAnimationClock().pending);
    const pixels = await canvasPixels(page, out, prefix + "-" + evidence.poses.length);
    const coverage = triangleCoverage(pixels, time);
    evidence.poses.push({ ...coverage, rgba: createHash("sha256").update(pixels).digest("hex") });
    assert.ok(coverage.iou > 0.95, "Projected GLB pose " + JSON.stringify(coverage));
  }
  assert.equal(evidence.poses[3].rgba, evidence.poses[0].rgba, "Seeking back restores the first pose");
}

// Shape and energy are independent checks. A representative-point highlight
// can follow the source orientation even if the fitted table is never sampled.
function stripMoments(pixels: Uint8Array) {
  let xx = 0, yy = 0, mass = 0;
  for (let y = -80; y < 80; ++y) for (let x = -80; x < 80; ++x) {
    const i = ((180 + y) * 640 + (320 + x)) * 4;
    const power = ((pixels[i] + pixels[i + 1] + pixels[i + 2]) / 765) ** 4;
    mass += power;
    xx += power * (x + 0.5) ** 2;
    yy += power * (y + 0.5) ** 2;
  }
  return { mass, xx, yy };
}

export async function checkAreaLight(page: any, evidence: any, out: string | undefined,
  present: (page: any, change: () => Promise<void>) => Promise<void>) {
  await page.waitForFunction(() => (window as any).ltc?.bindings > 0);
  const info = await page.evaluate(() => {
    const w = window as any;
    return { sizes: w.ltc.sizes, limit: w.sampledLimit };
  });
  evidence.textureLimit = info.limit;
  assert.equal(info.limit, 16);
  assert.deepEqual(info.sizes, [65536]);
  assert.ok(evidence.scripts["bootstrap-feature-scene3d-hair-sss.js"]);
  const change = (tall: boolean, mute = false, back = false) => present(page, () => page.evaluate(async (opts: any) => {
    const w = window as any;
    if (opts.mute) {
      // Zero only the reflected amplitude. Identity transforms avoid normalizing a zero vector.
      const table = new Uint16Array(w.ltc.buffer.size / 2);
      for (let i = 0; i < table.length; i += 8) table[i] = table[i + 2] = 0x3c00;
      w.ltc.queue.writeBuffer(w.ltc.buffer, 0, table);
    }
    const shape = opts.tall ? { width: 0.38, height: 3.8 } : { width: 3.8, height: 0.38 };
    await w.probe.h.applyCommands([{ kind: 4, objectId: "strip", data: { ...shape, directionZ: opts.back ? 1 : -1 } }]);
  }, { tall, mute, back }));
  await change(false);
  const first = stripMoments(await canvasPixels(page, out, "webgpu-area-wide"));
  await change(true);
  const second = stripMoments(await canvasPixels(page, out, "webgpu-area-tall"));
  await change(false, false, true);
  const back = stripMoments(await canvasPixels(page, out, "webgpu-area-back"));
  await change(false, true);
  const muted = stripMoments(await canvasPixels(page, out, "webgpu-area-muted"));
  evidence.delta = { first, second, back: back.mass, muted: muted.mass, sizes: await page.evaluate(() => (window as any).ltc.sizes) };
  assert.deepEqual(evidence.delta.sizes, [65536], "Light edits must reuse the fitted table");
  assert.ok(first.mass > 10 && second.mass > 10, "Missing specular reflection");
  // For a -Z emitter the packed width axis is +Y, and the height axis is -X.
  assert.ok(first.yy > first.xx * 2 && second.xx > second.yy * 2, "Reflection must rotate with the source");
  assert.ok(back.mass < first.mass * 0.05, "A one-sided rectangle must not emit through its back");
  assert.ok(Math.abs(second.mass - first.mass) < first.mass * 0.1, "Rotation changed reflected energy");
  assert.ok(muted.mass < first.mass * 0.05, "Specular response must use the fitted LTC data");
}

// A white sphere has opposite red and blue lobes when L11 is nonzero.
// Reversing that coefficient flips the lobes without touching the geometry.
export async function checkProbeLight(page: any, evidence: any, out: string | undefined,
  present: (page: any, change: () => Promise<void>) => Promise<void>) {
  if (evidence.backend === "webgpu") evidence.textureLimit = await page.evaluate(() => (window as any).sampledLimit);
  const measure = async (direction: number) => {
    await present(page, () => page.evaluate(async (d: number) => {
      const coefficients = d ? [
        { x: 1, y: 1, z: 1 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: d, y: 0, z: -d },
      ] : [];
      await (window as any).probe.h.applyCommands([{ kind: 4, objectId: "probe-light", data: { coefficients } }]);
    }, direction));
    const rgba = await canvasPixels(page, out, evidence.backend + "-sh-" + direction);
    let contrast = 0;
    for (let y = 160; y < 200; y++) for (let x = 38; x < 78; x++) {
      const left = (y * 640 + 319 - x) * 4, right = (y * 640 + 320 + x) * 4;
      contrast += rgba[right] - rgba[right+2] - rgba[left] + rgba[left+2];
    }
    return contrast / 1600;
  };
  const forward = await measure(1), reverse = await measure(-1), flat = await measure(0);
  evidence.delta = { forward, reverse, flat };
  assert.ok(forward > 35 && reverse < -35 && Math.abs(flat) < 5,
    "SH lobes must reverse and clear on " + evidence.backend + " " + JSON.stringify(evidence.delta));
}
