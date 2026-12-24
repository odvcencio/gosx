import { createRequire } from "node:module";
// A changed radiance cascade setting must rebuild the controller the renderer
// keeps between frames.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as cascadesModule from "../runtime/scene3d/radiance-cascades-wgpu.mts";
const require = createRequire(import.meta.url);
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");

const globals = globalThis as any;
const built: number[] = [];
let disposed = 0;
globals.window = {};
Object.assign(globals, cascadesModule, {
  createRadianceCascadesController(_device: unknown, { config }: any) {
    built.push(config.cascadeCount);
    return { render: () => true, outputView: () => ({}), resize() {}, dispose() { disposed++; } };
  },
});
(0, eval)(stripTypeScriptTypes(readFileSync(new URL("../runtime/scene3d/radiance-cascades-bridge.ts", import.meta.url), "utf8")));
const dispatch = stripTypeScriptTypes(readWebGPULazyDispatchSource());
const cascades = new Function(dispatch + "\nreturn wgpuLazyRadianceCascades;")();

test("a changed cascade count takes effect", () => {
  const owner = { device: {} };
  const frame = (cascadeCount: number) => cascades(owner, { beginComputePass() {} }, { width: 320, height: 240 }, { radianceCascades: { enabled: true, cascadeCount } }, {});
  frame(2);
  frame(2);
  frame(6);
  assert.deepEqual(built, [2, 6]);
  assert.equal(disposed, 1);
});
