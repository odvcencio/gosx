import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const source = (name: string) => fs.readFileSync(path.join(here, "../runtime/scene3d", name), "utf8");
const compile = (text: string) => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test("overlay HDR policy keeps SDR unchanged and scales paper white", () => {
  const context: any = vm.createContext({ window: {} });
  vm.runInContext(compile(source("overlay-dom.ts") + "\nglobalThis.policy = sceneOverlayHDRPolicy;"), context);
  const sdr = context.policy({ enabled: false });
  assert.equal(sdr.brightness, 1);
  assert.equal(sdr.filter, "");
  assert.equal(sdr.blendMode, "normal");
  const hdr = context.policy({ enabled: true, paperWhiteNits: 160 });
  assert.equal(hdr.brightness, 2);
  assert.equal(hdr.filter, "brightness(2)");
  assert.equal(hdr.isolation, "isolate");
  assert.equal(context.policy({ enabled: true, paperWhiteNits: 5000 }).brightness, 4);
});

test("terrain patch budget defaults compatibly and clamps to bounded storage", () => {
  const context: any = vm.createContext({});
  vm.runInContext(compile(source("terrain.ts") + "\nglobalThis.patchBudget = sceneTerrainPatchBudget;"), context);
  assert.equal(context.patchBudget({ ir: {} }), 4096);
  assert.equal(context.patchBudget({ ir: { patchBudget: 128 } }), 128);
  assert.equal(context.patchBudget({ ir: { patchBudget: 0 } }), 1);
  assert.equal(context.patchBudget({ ir: { patchBudget: 1000000 } }), 65536);
  assert.equal(context.patchBudget({ ir: { patchBudget: "invalid" } }), 4096);
});

test("IK maps world rotation axes through non-uniform parents and skips singular scales", () => {
  const context: any = vm.createContext({
    agQuatMul(out: Float64Array, offset: number, a: Float64Array, ao: number, b: Float64Array, bo: number) {
      const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3];
      const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
      out[offset] = aw * bx + ax * bw + ay * bz - az * by;
      out[offset + 1] = aw * by - ax * bz + ay * bw + az * bx;
      out[offset + 2] = aw * bz + ax * by - ay * bx + az * bw;
      out[offset + 3] = aw * bw - ax * bx - ay * by - az * bz;
    },
    agNormalizeQuat() {},
  });
  vm.runInContext(compile(source("ik.ts") + "\nglobalThis.rotateNode = ikRotateNode;"), context);
  const world = new Float64Array(16);
  world[0] = 2; world[5] = 1; world[10] = 1; world[15] = 1;
  const model: any = {
    parent: new Int32Array([0]), reached: new Uint8Array([1]), world,
    r: new Float64Array([0, 0, 0, 1]), flags: new Uint8Array([0]),
  };
  const axis = Math.SQRT1_2 * Math.sin(Math.PI / 4);
  const rotation = new Float64Array([axis, axis, 0, Math.cos(Math.PI / 4)]);
  context.rotateNode(model, 0, rotation, 0);
  assert.ok(Math.abs(model.r[0] / model.r[1] - 0.5) < 1e-6);
  assert.equal(model.flags[0] & 2, 2);

  world[0] = 0;
  model.flags[0] = 0;
  model.r.set([0, 0, 0, 1]);
  context.rotateNode(model, 0, rotation, 0);
  assert.equal(model.flags[0], 0);
  assert.deepEqual(Array.from(model.r), [0, 0, 0, 1]);
});
