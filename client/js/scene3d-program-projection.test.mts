// The client runtime places the labels, sprites and lines of an engine program
// and leaves out what the camera cannot see, while the page draws its meshes.
// Both read the numbers in client/vm/testdata/scene_projection.json, here the
// page and in client/vm/scene_camera_frame_test.go the runtime.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const FIXTURE = new URL("../vm/testdata/scene_projection.json", import.meta.url);

function page(): any {
  const context: any = vm.createContext({ window: {}, console, Float32Array, Map, Set, WeakMap });
  for (const name of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "12-scene-geometry.ts", "13-scene-material.ts", "10-runtime-scene-core.ts"]) {
    let text = fs.readFileSync(new URL("bootstrap-src/" + name, import.meta.url), "utf8");
    if (name === "10-runtime-scene-core.ts") text = text.slice(0, text.indexOf("// Scene3D shared API"));
    vm.runInContext(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context, { filename: name });
  }
  return context;
}

test("the page projects as the client runtime does", () => {
  const scene = page(), fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const [scale, width, height] = fixture.sprite;
  let compared = 0;
  for (const { name, camera, viewport, want } of fixture.views) {
    fixture.points.forEach(([x, y, z]: number[], i: number) => {
      const point = scene.sceneProjectPoint({ x, y, z }, camera, ...viewport);
      const size = point && scene.sceneProjectedSpriteSize(camera, ...viewport, { scale, width, height }, point.depth);
      const got = point && [point.x, point.y, point.depth, size.width, size.height];
      assert.equal(got === null, want[i] === null, `${name}, point ${i}: ${got}, want ${want[i]}`);
      got?.forEach((value: number, part: number) => {
        assert.ok(Math.abs(value - want[i][part]) < 1e-6, `${name}, point ${i}: ${got}, want ${want[i]}`);
        compared++;
      });
    });
  }
  assert.ok(compared > 100, `only ${compared} numbers were compared`);
});
