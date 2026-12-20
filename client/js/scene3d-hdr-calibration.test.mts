import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const bloomSource = readFileSync(new URL("../runtime/scene3d/webgpu-bloom.ts", import.meta.url), "utf8");
const webgpuExposureSource = readFileSync(new URL("../runtime/scene3d/exposure-wgpu.ts", import.meta.url), "utf8");
const webglExposureSource = readFileSync(new URL("../runtime/scene3d/exposure-gl.ts", import.meta.url), "utf8");

function functionSource(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`unterminated function ${name}`);
  throw new Error(`unterminated function ${name}`);
}

function loadFunction(source: string, name: string): Function {
  const js = functionSource(source, name).replace(/(\b[A-Za-z_$][\w$]*)\s*:\s*(?:any|number)/g, "$1");
  return new Function(`return (${js});`)();
}

const bloomCalibration = loadFunction(bloomSource, "bloomCalibration");
const wgpuSettings = loadFunction(webgpuExposureSource, "wgpuAutoExposureSettings");
const webglSettings = loadFunction(webglExposureSource, "sceneWebGLAutoExposureSettings");
const wgpuScale = loadFunction(webgpuExposureSource, "wgpuExposureCalibrationScale");
const webglScale = loadFunction(webglExposureSource, "sceneWebGLExposureCalibrationScale");

test("SDR calibration defaults preserve the existing bloom and exposure settings", () => {
  assert.deepEqual(bloomCalibration(undefined, undefined), {
    paperWhite: 1,
    peakCap: 64,
    dampStart: 4,
    dampStrength: 0.125,
  });
  const expected = {
    minExposure: 0.1,
    maxExposure: 8,
    key: 0.18,
    speedUp: 3,
    speedDown: 1,
    compensation: 0,
  };
  assert.deepEqual(wgpuSettings({}), expected);
  assert.deepEqual(webglSettings({}), expected);
});

test("paper white and EDR headroom scale bloom highlights and exposure targets", () => {
  assert.deepEqual(bloomCalibration(100, 4), {
    paperWhite: 100,
    peakCap: 25600,
    dampStart: 400,
    dampStrength: 0.03125,
  });
  const expected = {
    minExposure: 0.025,
    maxExposure: 8,
    key: 18,
    speedUp: 3,
    speedDown: 1,
    compensation: 0,
  };
  assert.deepEqual(wgpuSettings({ paperWhite: 100, hdrHeadroom: 4 }), expected);
  assert.deepEqual(webglSettings({ paperWhite: 100, hdrHeadroom: 4 }), expected);

  // Small valid paper whites must also use the calibrated shader bounds rather
  // than falling back to the old 64 / 4 SDR constants.
  assert.deepEqual(bloomCalibration(0.5, 1), {
    paperWhite: 0.5,
    peakCap: 32,
    dampStart: 2,
    dampStrength: 0.125,
  });
  assert.match(bloomSource, /params\._pad0 > 0\.0 && params\._pad0 < 65504\.0/);
  assert.match(bloomSource, /params\._pad1 > 0\.0 && params\._pad1 < 65504\.0/);
  assert.match(webgpuExposureSource, /0\.0001, 64\.0\)/);
  assert.match(webglExposureSource, /0\.0001, 64\.0\)/);
  assert.match(bloomSource, /number\(effect\.threshold, 0\.8\)\) \* calibration\.paperWhite/);
});

test("Inf and NaN calibration inputs fall back safely and shader luminance rejects non-finite values", () => {
  assert.deepEqual(bloomCalibration(Infinity, NaN), {
    paperWhite: 1,
    peakCap: 64,
    dampStart: 4,
    dampStrength: 0.125,
  });
  const unsafe = {
    paperWhite: Infinity,
    hdrHeadroom: NaN,
    minExposure: Infinity,
    maxExposure: NaN,
    key: NaN,
    speedUp: Infinity,
    speedDown: NaN,
    compensation: Infinity,
  };
  const expected = {
    minExposure: 0.1,
    maxExposure: 8,
    key: 0.18,
    speedUp: 3,
    speedDown: 1,
    compensation: 0,
  };
  assert.deepEqual(wgpuSettings(unsafe), expected);
  assert.deepEqual(webglSettings(unsafe), expected);
  assert.match(bloomSource, /raw\.r == raw\.r && abs\(raw\.r\) < 65504\.0/);
  assert.match(webgpuExposureSource, /rawLum == rawLum && abs\(rawLum\) < 65504\.0/);
  assert.match(webglExposureSource, /luminance == luminance && abs\(luminance\) < 65504\.0/);
});

test("WebGPU and WebGL2 use identical calibrated exposure settings", () => {
  for (const raw of [
    {},
    { paperWhite: 203, hdrHeadroom: 2.5, key: 0.2, minExposure: 0.05, maxExposure: 6, compensation: 1.25 },
    { paperWhite: -1, hdrHeadroom: 0, key: Infinity, minExposure: NaN, maxExposure: 3 },
  ]) {
    assert.deepEqual(wgpuSettings(raw), webglSettings(raw));
    assert.equal(wgpuScale(raw), webglScale(raw));
  }
});


test("bloom prefilter bounds retain extended-range highlights before HDR headroom", () => {
  const hdr = bloomCalibration(200, 4);
  assert.ok(hdr.peakCap > hdr.paperWhite);
  assert.equal(hdr.peakCap, 51200);
  assert.ok(hdr.dampStart > hdr.paperWhite);
});

// Keep the sources referenced directly so this test catches accidental edits
// that silently disconnect calibration from either rendering backend.
assert.ok(webgpuExposureSource.includes("settings.key"));
assert.ok(webglExposureSource.includes("settings.key"));
assert.ok(bloomSource.includes("calibration.peakCap"));

void test;
