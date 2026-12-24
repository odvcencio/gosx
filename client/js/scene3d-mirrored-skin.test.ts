"use strict";

// A skinned model carries its transform in its joint matrices. A model that a
// negative scale mirrors has its triangles wound the other way round, so both
// renderers must swap the front face, or they light a double-sided model from
// behind and cull the outside of a one-sided one.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const H = require("./runtime-test-harness.ts");

type SceneBuiltBundle = import("./runtime-test-harness.ts").SceneBuiltBundle;
type SceneFrameAPI = import("./runtime-test-harness.ts").SceneFrameAPI;
type SceneLightRecord = import("./runtime-test-harness.ts").SceneLightRecord;
interface SceneAPI extends SceneFrameAPI { normalizeSceneLight(raw: object, index: number, previous: object | null): SceneLightRecord; }

const viewport = { cssWidth: 320, cssHeight: 180, width: 320, height: 180 };

// skinnedBundle holds one skinned triangle whose root scales X by sx.
function skinnedBundle(env: { context: import("node:vm").Context }, sx: number, doubleSided: boolean): SceneBuiltBundle {
  const api: SceneAPI = env.context.__gosx_scene3d_api;
  const F32 = vm.runInContext("Float32Array", env.context);
  const object = api.normalizeSceneObject({ id: "rig", kind: "mesh", materialKind: "standard", color: "#c08040", roughness: 0.8, doubleSided, castShadow: true,
    vertices: { count: 3, positions: new F32([-1, -1, 0, 1, -1, 0, 0, 1, 0]), normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new F32(6),
      tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), joints: new F32(12), weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]) } }, 0);
  object.skin = { jointMatrices: new F32([sx, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
  const light = api.normalizeSceneLight({ id: "sun", kind: "directional", directionX: -0.4, directionY: -1, directionZ: -0.6, intensity: 1, castShadow: true, shadowSize: 256 }, 0, null);
  const bundle = api.createSceneRenderBundle(320, 180, "#000000", { x: 0, y: 0, z: 6, fov: 72, near: 0.05, far: 128 },
    [object], [], [], [], [light], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
  assert.equal(bundle.meshObjects.length, 1);
  assert.ok(bundle.meshObjects[0].skin, "the record is skinned");
  return bundle;
}

for (const doubleSided of [true, false]) {
  const name = doubleSided ? "double-sided" : "one-sided";

  test("WebGL2 swaps the front face of a mirrored skinned model, " + name, () => {
    const h = H.createWebGLRendererForPost({ fresh: true });
    const gl = h.canvas.getContext("webgl2");
    const windings = (sx: number) => {
      const from = gl.ops.length, seen: Record<string, number> = {};
      h.renderer.render(skinnedBundle(h.env, sx, doubleSided), viewport);
      let winding = gl.CCW, program: number | null = 0;
      for (const [op, value, , count] of gl.ops.slice(from)) {
        if (op === "frontFace") winding = value;
        if (op === "useProgram") program = value;
        if (op !== "drawArrays" || count !== 3) continue;
        const source = gl.programShaderSources(gl.programs.find((p) => p.id === program)!);
        if (source.includes("a_joints")) seen[source.includes("u_lightViewProjection *") ? "shadow" : "color"] = winding;
      }
      assert.equal(winding, gl.CCW, "the winding is restored");
      return seen;
    };
    assert.deepEqual(windings(1), { shadow: gl.CCW, color: gl.CCW });
    assert.deepEqual(windings(-1), { shadow: gl.CW, color: gl.CW });
    h.renderer.dispose();
  });

  test("WebGPU swaps the front face of a mirrored skinned model, " + name, async () => {
    const h = await H.createBoardWebGPUHarness({ fresh: true });
    const windings = async (sx: number) => {
      h.fake.state.renderPasses.length = 0;
      const result = await H.renderPreparedFrame(h.renderer, skinnedBundle(h.env, sx, doubleSided), { width: 320, height: 180 }, { nowMS: sx > 0 ? 16 : 32, sceneTime: 0, active: true });
      assert.equal(result, "submitted");
      const seen: Record<string, string> = {};
      for (const pass of h.fake.state.renderPasses) {
        for (const draw of pass.draws) {
          const desc = draw.pipeline?.desc, label = String(desc?.label);
          if (/^gosx-(shadow|pbr-opaque)/.test(label)) seen[label.includes("shadow") ? "shadow" : "color"] = desc!.primitive!.frontFace || "ccw";
        }
      }
      return seen;
    };
    assert.deepEqual(await windings(1), { shadow: "ccw", color: "ccw" });
    assert.deepEqual(await windings(-1), { shadow: "cw", color: "cw" });
    h.renderer.dispose();
  });
}
