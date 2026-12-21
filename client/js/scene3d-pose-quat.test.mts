import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const source = readFileSync(new URL("../runtime/scene3d/pose-interp.ts", import.meta.url), "utf8");
const quaternionSource = source.slice(
  source.indexOf("  function normalizedQuaternion"),
  source.indexOf("  function nowMS"),
);
const blendSource = source.slice(
  source.indexOf("  function blend("),
  source.indexOf("  // create returns the interpolator"),
);
const stripTypes = (text: string) => ts.transpileModule(text, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const sandbox: { api?: { quaternionSlerp: (...args: any[]) => number[]; blend: (...args: any[]) => any[] } } = {};
vm.runInNewContext(`
  var LINEAR = ["x", "y", "z", "scaleX", "scaleY", "scaleZ"];
  ${stripTypes(quaternionSource)}
  ${stripTypes(blendSource)}
  globalThis.api = { quaternionSlerp: quaternionSlerp, blend: blend };
`, sandbox);
const { quaternionSlerp, blend } = sandbox.api!;

test("quaternion slerp takes the shortest path", () => {
  const angle = 10 * Math.PI / 180;
  const midpoint = quaternionSlerp([0, 0, 0, 1], [0, 0, -Math.sin(angle / 2), -Math.cos(angle / 2)], 0.5);
  assert.ok(Math.abs(midpoint[2] - Math.sin(angle / 4)) < 1e-12);
  assert.ok(Math.abs(midpoint[3] - Math.cos(angle / 4)) < 1e-12);
  assert.ok(Math.abs(Math.hypot(...midpoint) - 1) < 1e-12);
});

test("rotation blending is continuous across the 359-to-1 degree wrap", () => {
  const pose = (rotationZ: number) => ({
    id: "instance", x: 0, y: 0, z: 0, scaleX: 1, scaleY: 1, scaleZ: 1,
    rotationX: 0, rotationY: 0, rotationZ, animation: "", animationTime: 0, animationLoop: false,
  });
  const result = blend(
    [{ id: "batch", instances: [pose(359 * Math.PI / 180)] }],
    [{ id: "batch", instances: [pose(Math.PI / 180)] }],
    0.5,
    [],
  );
  assert.ok(Math.abs(result[0].instances[0].rotationZ) < 1e-12);
});

test("identity rotation remains identity", () => {
  assert.deepEqual(Array.from(quaternionSlerp([0, 0, 0, 1], [0, 0, 0, 1], 0.5)), [0, 0, 0, 1]);
});

test("invalid quaternion and interpolation inputs do not produce NaN", () => {
  const result = quaternionSlerp([Number.NaN, 0, 0, 1], [0, Number.POSITIVE_INFINITY, 0, 1], Number.NaN);
  assert.deepEqual(Array.from(result), [0, 0, 0, 1]);
  assert.ok(result.every(Number.isFinite));
});
