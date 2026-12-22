// A pool at rest must not simulate, with water wakes running over it or not.
// A pool without wakes must not notice the water-wakes chunk, and must not ask for it.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const { createBoardWebGPUHarness, renderPreparedFrame } = require("./runtime-test-harness.ts");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");

const root: any = (globalThis as any).window = globalThis;
root.GPUBufferUsage = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 };
await import("../runtime/scene3d/water-wakes-bridge.ts");
const chunk = root.__gosx_scene3d_water_wakes_api;

// Heavy damping brings the pool to rest within a few frames.
const POOL = { id: "pool", resolution: 64, damping: 0.5, seedDrops: 0 };

async function pool(options: { chunk: boolean; wakes: boolean }) {
  let now = 1000;
  const h = await createBoardWebGPUHarness({ fresh: true, performanceNow: () => now, fakeDeviceOptions: { validateBindings: true } });
  const api = h.env.context.__gosx_scene3d_api;
  const state = api.createSceneState({ scene: { waterSystems: [POOL] } });
  let crossed = false;
  const composePool = (host: any, device: any, ...rest: any[]) => {
    if (options.wakes && !crossed) { // one body crosses the pool, then the field runs on without it
      crossed = true;
      chunk.renderWaterWakesFrame({ owner: {}, device, encoder: device.createCommandEncoder(), deltaSeconds: 0.1, bundle: {},
        environment: { waterWakes: { enabled: true, worldSize: 3, emitters: [{ x: 0, z: 0, directionX: 1, speed: 2 }] } } });
    }
    return chunk.composePool(host, device, ...rest);
  };
  // Only the pool's side of the chunk: the frame hook would replace the body above with the bundle's (none).
  if (options.chunk) h.env.context.__gosx_scene3d_water_wakes_api = { composePool };
  h.canvas.width = 64;
  h.canvas.height = 64;
  let frame = 0;
  return async function (count: number) {
    const state0 = h.fake.state, compute = state0.computePasses.length, render = state0.renderPasses.length;
    for (let i = 0; i < count; i++, frame++) {
      const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 2, z: 4, fov: 60, near: 0.05, far: 128 },
        [], [], [], [], [], options.wakes ? { waterWakes: { enabled: true } } : {}, frame * 0.1, [], [], [], state.waterSystems, [], 0, false);
      now += 100;
      await renderPreparedFrame(h.renderer, bundle, { width: 64, height: 64 }, { nowMS: now, displayDeltaMS: 100, active: true });
    }
    const passes = state0.computePasses.slice(compute).concat(state0.renderPasses.slice(render))
      .map((p: any) => String((p.descriptor || p.desc)?.label));
    return {
      passes,
      simulation: passes.filter((l: string) => l === "gosx-water-sim-normal-pass").length,
      compose: passes.filter((l: string) => l === "gosx-water-wake-compose").length,
      atRest: h.mount.getAttribute("data-gosx-scene3d-webgpu-water-at-rest-systems"),
      // Everything the frames asked the device for.
      calls: JSON.stringify([passes, state0.writeBuffers?.length, state0.bindGroups?.length, state0.buffers?.length, state0.textures?.length,
        state0.shaderModules?.length, state0.renderPipelines?.length, state0.computePipelines?.length]),
    };
  };
}

for (const wakes of [false, true]) {
  test(`a pool at rest skips its simulation${wakes ? " while wakes run over it" : ""}`, async () => {
    const frames = await pool({ chunk: wakes, wakes });
    const settling = await frames(5);
    assert.ok(settling.simulation > 0, "the pool simulates before it settles");
    await frames(40);
    const rest = await frames(5);
    assert.equal(rest.simulation, 0);
    assert.equal(rest.atRest, "1");
    assert.equal(rest.compose, wakes ? 5 : 0, "wakes are still laid over the resting pool");
  });
}

test("a pool without wakes makes the same GPU calls with or without the water-wakes chunk", async () => {
  const without = await (await pool({ chunk: false, wakes: false }))(8);
  const beside = await (await pool({ chunk: true, wakes: false }))(8);
  assert.ok(without.passes.length > 8, "the pool was drawn");
  assert.equal(beside.calls, without.calls);
  assert.deepEqual(beside.passes.filter((label: string) => label.includes("wake")), []);
});

test("a pool scene without wakes does not ask for the water-wakes chunk", () => {
  const context = vm.createContext({ window: {}, document: { querySelector: () => null }, console, applyScenePostUniformsCommand() {} });
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/optional-chunks.ts") + "\nwindow.detect = sceneDetectLazyChunks;", context);
  const detect = (environment: unknown) => Array.from((context.window as any).detect({ waterSystems: [POOL], environment }));
  assert.ok(!detect({}).includes("water-wakes"));
  assert.ok(!detect({ waterWakes: { enabled: false } }).includes("water-wakes"));
  assert.ok(detect({ waterWakes: { enabled: true } }).includes("water-wakes"));
});
