// What the shadow passes do today with a caster beside the view and one past the far plane.
//
// The CPU cull tests only the near and far planes (sceneBoundsViewCulled), and the shadow loops skip
// a mesh object the cull marked. So today:
//   - a caster beside the view (outside a side plane, between near and far) is not culled and draws into
//     the sun's shadow map exactly as a caster in view does;
//   - a mesh caster past the far plane is culled and does not draw, although its shadow may fall into
//     view (the todo below);
//   - an instanced caster is never view-culled, so one past the far plane draws.
// Each case is run on WebGPU and WebGL with a mesh caster and an instanced caster. This file changes
// nothing in the renderer; when a later landing culls by the side planes, or draws the far casters, the
// expectations here move with it.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { FakeWebGLContext, SceneDrawBundle, SceneFrameAPI } from "./runtime-test-harness.ts";

const require = createRequire(import.meta.url);
const { createWebGLRendererForPost, createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.ts");

type CasterKind = "mesh" | "instanced";
interface Place { x: number; z: number }
interface ShadowDraws { draws: number; culled: (string | undefined)[] }

const CAMERA = { x: 0, y: 0, z: 6, fov: 72, near: 0.05, far: 128 };
// In view; beside the view (about 40 units right of the axis, inside near and far); past the far plane.
const IN_VIEW = { x: 0, z: 0 };
const IN_VIEW_TOO = { x: 1, z: 0 };
const BESIDE = { x: 40, z: 0 };
const PAST_FAR = { x: 0, z: -200 };

function meshCaster(id: string, at: Place) {
  return { id, kind: "box", width: 1, height: 1, depth: 1, x: at.x, y: 0, z: at.z, material: "m", wireframe: false, castShadow: true, receiveShadow: true };
}

function instancedCaster(id: string, at: Place) {
  return {
    id, kind: "box", width: 1, height: 1, depth: 1, count: 1, instanceCount: 1, materialIndex: 0, castShadow: true, receiveShadow: true,
    transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, at.x, 0, at.z, 1],
  };
}

// scene builds the render bundle for casters at the given places: kind "mesh" or "instanced".
function scene(api: SceneFrameAPI, kind: CasterKind, places: Place[], lights: object[]) {
  const meshes = kind === "mesh" ? places.map((at, i) => meshCaster("m" + i, at)) : [];
  const instanced = kind === "instanced" ? places.map((at, i) => instancedCaster("i" + i, at)) : [];
  const state = api.createSceneState({ scene: { materials: [{ id: "m", color: "#8de1ff" }], objects: meshes } }, { tier: "full" });
  const bundle = api.createSceneRenderBundle(320, 180, "#000", CAMERA, api.sceneStateObjectsWithMaterials(state), [], [], [], lights, {}, 0, [], instanced, [], [], [], 0, false, { retainedGeometry: true, objectBatches: false });
  return bundle;
}

// Count casters per shadow pass. Identical primitive meshes can share one
// instanced draw, even when the scene has no explicit InstancedMesh.
function webglShadowDraws(kind: CasterKind, places: Place[]): ShadowDraws {
  const h = createWebGLRendererForPost({ fresh: true });
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const gl = h.canvas.getContext("webgl2");
    let draws = 0;
    for (const fn of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"] as const) {
      const orig: (this: FakeWebGLContext, ...args: number[]) => void = gl[fn];
      gl[fn] = function (...args: number[]) {
        const source = this._activeProgram ? this.programShaderSources(this._activeProgram) : "";
        if (source.includes("u_lightViewProjection *")) {
          const instanced = fn.endsWith("Instanced");
          assert.equal(source.includes("a_instanceMatrix"), instanced, "shadow shader matches its draw");
          if (kind === "instanced") assert.ok(instanced, "authored instances use their depth program");
          draws += instanced ? args.at(-1)! : 1;
        }
        return orig.apply(this, args);
      };
    }
    const light = api.normalizeSceneLight({ id: "sun", kind: "directional", x: 4, y: 6, z: 8, intensity: 1, castShadow: true }, 0, null);
    const bundle = scene(api, kind, places, [light]);
    h.renderer.render(bundle, { cssWidth: 320, cssHeight: 180, pixelWidth: 320, pixelHeight: 180, pixelRatio: 1 });
    return { draws, culled: culledIds(bundle, kind) };
  } finally {
    h.renderer.dispose();
  }
}

// webgpuShadowDraws is how many casters the WebGPU shadow passes of one steady frame draw: the draws made
// with the shadow pipeline (mesh casters) or the instanced shadow pipeline, over every cascade.
async function webgpuShadowDraws(kind: CasterKind, places: Place[]): Promise<ShadowDraws> {
  let now = 0;
  const h = await createBoardWebGPUHarness({ fresh: true, verboseTelemetry: false, performanceNow: () => now });
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const light = { kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 1, castShadow: true, color: "#fff" };
    const bundle = scene(api, kind, places, []);
    bundle.lights = [light];
    const frame = async (time: number) => {
      now = time;
      h.renderer.render(bundle, { width: 640, height: 480 }, { nowMS: time, active: true });
      await flushAsyncWork();
    };
    for (let i = 0; i < 4; i++) await frame(i * 16);
    const before = h.fake.state.renderPasses.length;
    await frame(64);
    const label = kind === "instanced" ? "gosx-shadow-instanced" : "gosx-shadow";
    let draws = 0;
    for (const pass of h.fake.state.renderPasses.slice(before)) {
      for (const draw of pass.draws) {
        if (draw.pipeline?.desc?.label === label) draws += 1;
      }
    }
    return { draws, culled: culledIds(bundle, kind) };
  } finally {
    h.renderer.dispose();
  }
}

// culledIds lists the casters the bundle marks view-culled (instanced casters carry no such mark).
function culledIds(bundle: SceneDrawBundle, kind: CasterKind) {
  const list = kind === "mesh" ? bundle.meshObjects : bundle.instancedMeshes;
  return Array.from(list).filter((o) => o.viewCulled === true).map((o) => o.id);
}

const backends: [name: string, draws: (kind: CasterKind, places: Place[]) => Promise<ShadowDraws>][] = [
  ["WebGL", async (kind, places) => webglShadowDraws(kind, places)],
  ["WebGPU", webgpuShadowDraws],
];

for (const [backend, draws] of backends) {
  for (const kind of ["mesh", "instanced"] as const) {
    test(`${backend}: a ${kind} caster beside the view draws into the shadow map as one in view does`, async () => {
      const reference = await draws(kind, [IN_VIEW, IN_VIEW_TOO]);
      const beside = await draws(kind, [IN_VIEW, BESIDE]);
      assert.ok(reference.draws >= 2, `the reference draws both casters, got ${reference.draws}`);
      assert.deepEqual(beside.culled, [], "the CPU cull does not mark a caster that is only beside the view");
      assert.equal(beside.draws, reference.draws, "the caster beside the view draws like the one in view");
    });
  }
}

for (const [backend, draws] of backends) {
  test(`${backend}: a mesh caster past the far plane is view-culled yet still casts shadows`, async () => {
    const reference = await draws("mesh", [IN_VIEW, IN_VIEW_TOO]);
    const far = await draws("mesh", [IN_VIEW, PAST_FAR]);
    assert.deepEqual(far.culled, ["m1"], "the cull marks the caster past the far plane");
    assert.equal(far.draws, reference.draws, "the camera-culled caster still draws into the shadow map");
  });

  test(`${backend}: an instanced caster past the far plane draws (instanced casters are not view-culled)`, async () => {
    const reference = await draws("instanced", [IN_VIEW, IN_VIEW_TOO]);
    const far = await draws("instanced", [IN_VIEW, PAST_FAR]);
    assert.equal(far.draws, reference.draws);
  });

  // A caster past the far plane can cast a shadow that falls into view (the sun is low, the caster tall).
  // Shadow pass eligibility is separated from camera-far culling, so both backends draw it.
  test(`${backend}: a mesh caster past the far plane whose shadow falls into view draws`, async () => {
    const reference = await draws("mesh", [IN_VIEW, IN_VIEW_TOO]);
    const far = await draws("mesh", [IN_VIEW, PAST_FAR]);
    assert.equal(far.draws, reference.draws);
  });
}
