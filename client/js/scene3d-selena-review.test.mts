// Faults found in review of the Selena particle effect, post chain and frame
// graph, each reproduced on a mounted page: the real renderer on a fake device.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const H = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");

const CHUNKS = ["engines", "scene3d-webgpu", "scene3d-webgl", "scene3d-postfx-webgpu", "scene3d-compute", "scene3d-command", "scene3d-selena-effect", "scene3d-webgpu-water", "scene3d-webgpu-post", "scene3d-webgpu-ocean"];
const on = { enabled: true };
const lit = { ambientIntensity: 0.4, skyIntensity: 0.5 };
const box = { id: "floor", kind: "box", width: 4, height: 0.2, depth: 4, y: -1, color: "#909090", wireframe: false };
const glass = { id: "glass", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", opacity: 0.5, blendMode: "alpha", wireframe: false };
const chain = { selenaPostChain: { enabled: true, passCount: 2 } };

// A real GPU fails the frame when a render pass is used after end(); the fake
// accepts it. Returns the calls that came too late.
function rejectEndedPasses(device: any): string[] {
  const late: string[] = [];
  const createEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (...args: any[]) => {
    const encoder = createEncoder(...args);
    const begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (descriptor: any) => {
      const pass = begin(descriptor);
      let ended = false;
      for (const name of ["setPipeline", "setBindGroup", "setVertexBuffer", "draw", "drawIndexed", "executeBundles", "end"]) {
        const call = pass[name]?.bind(pass);
        if (!call) continue;
        pass[name] = (...callArgs: any[]) => {
          if (ended) late.push(name);
          if (name === "end") ended = true;
          return call(...callArgs);
        };
      }
      return pass;
    };
    return encoder;
  };
  return late;
}

let serial = 0;
async function page(scene: any, opts: any = {}) {
  const mount = new H.FakeElement("div", null);
  mount.id = "selena-review-" + ++serial;
  const clock = { now: 0 };
  const gpu = H.makeFakeGPUDevice(opts.fake);
  const device = checkGPUBindings(gpu.device);
  const late = rejectEndedPasses(device);
  const buffers: string[] = [];
  const createBuffer = device.createBuffer.bind(device);
  device.createBuffer = (descriptor: any) => { buffers.push(String(descriptor?.label)); return createBuffer(descriptor); };
  const webgpu = opts.webgpu !== false;
  const env = H.createContext({
    elements: [mount], enableWebGPU: webgpu, enableWebGL: true, enableWebGL2: true, webgpuDevice: webgpu ? device : undefined, performanceNow: () => clock.now,
    navigatorGPU: webgpu ? { requestAdapter: async () => ({ requestDevice: async () => device, features: gpu.device.features, limits: gpu.device.limits }), getPreferredCanvasFormat: () => "rgba8unorm" } : undefined,
    fetchRoutes: Object.fromEntries(CHUNKS.map((name) => ["/gosx/bootstrap-feature-" + name + ".js", { text: readBuilt("bootstrap-feature-" + name + ".js") }])),
    manifest: { runtime: { path: "/gosx/runtime.wasm" }, engines: [{ id: mount.id, component: "GoSXScene3D", kind: "surface", mountId: mount.id, jsExport: "GoSXScene3D", props: { width: 320, height: 180, preferWebGPU: webgpu, autoRotate: false, scene, ...opts.props } }] },
  });
  const script = env.document.createElement("script");
  script.setAttribute("data-gosx-script", "feature-scene3d");
  for (const name of ["selena-effect", "postfx-webgpu", "webgpu-post", "webgpu-ocean"]) script.setAttribute(`data-gosx-scene3d-${name}-url`, `/gosx/bootstrap-feature-scene3d-${name}.js`);
  env.document.head.appendChild(script);
  env.context.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  env.context.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const timers = H.installManualTimers(env.context), raf = H.installManualRAF(env.context);
  H.runScript(H.bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  H.runScript(H.bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  const settle = async (frames: number, step = 16) => {
    for (let i = 0; i < frames; i++) { clock.now += step; timers.runDelay(0); raf.flush(clock.now); await H.flushAsyncWork(); }
  };
  const get = (name: string) => mount.getAttribute("data-gosx-scene3d-" + name);
  // framePasses returns the passes encoded over the next frames.
  const framePasses = async (frames = 10) => {
    const from = gpu.state.renderPasses.length;
    await settle(frames);
    return gpu.state.renderPasses.slice(from);
  };
  return { mount, gpu, env, clock, timers, settle, get, framePasses, late, buffers };
}

const label = (pipeline: any) => pipeline?.desc?.label || pipeline?.label || "";
const uses = (pass: any, pattern: RegExp) => pass.pipelines.some((p: any) => pattern.test(label(p)));
const passLabel = (pass: any) => String(pass.descriptor?.label || pass.desc?.label || "");
const chainPasses = (passes: any[]) => passes.filter((p) => /selena-cinematic/.test(passLabel(p))).length;
const particlePasses = (passes: any[]) => passes.filter((p) => uses(p, /selena-curl/)).length;

test("an effect setting does not remove the default light of a scene without lights", async () => {
  const p = await page({ objects: [box] });
  await p.settle(5);
  const api = p.env.context.__gosx_scene3d_api;
  const plain = api.sceneResolveLightingEnvironment(api.normalizeSceneEnvironment({}, null), false);
  assert.equal(plain.skyIntensity, 1.15);
  for (const key of ["gi", "pipelineIDBCache", "gpuDriven", "swRaster", "radianceCascades", "foliage", "waterWakes", "optics", "studioIBL", "planarReflector", "selenaEffect", "selenaPostChain", "frameGraph"]) {
    const env = api.sceneResolveLightingEnvironment(api.normalizeSceneEnvironment({ [key]: on }, null), false);
    assert.equal(env.skyIntensity, 1.15, key);
  }
  const area = api.sceneResolveLightingEnvironment(api.normalizeSceneEnvironment({ areaLights: [{ intensity: 2 }] }, null), false);
  assert.equal(area.skyIntensity, 0, "area lights are lights");
});

test("a scene that holds only particles draws them and stays on WebGPU", async () => {
  const p = await page({ objects: [], environment: { selenaEffect: on } });
  await p.settle(20);
  assert.ok(particlePasses(p.gpu.state.renderPasses) > 0, "no particles were drawn");
  assert.deepEqual(p.late, [], "a render pass was used after it ended");
  assert.equal(p.get("renderer"), "webgpu");
  assert.equal(p.get("revealed"), "true");
});

test("particles do not keep a WebGL2 page redrawing", async () => {
  const p = await page({ objects: [box], environment: { selenaEffect: on } }, { webgpu: false });
  await p.settle(40);
  assert.equal(p.get("renderer"), "webgl");
  assert.notEqual(p.get("render-loop-reason"), "selena-effect");
});

async function command(p: any, environment: any) {
  await p.env.context.__gosx.scene3d.dispatchCommands(p.mount, [{ kind: 13, data: { environment: { ...lit, ocean: null, ...environment }, shape: "sceneIR" } }]);
  await p.settle(30);
  return p.framePasses(10);
}

test("a scene update without the settings switches them off, and a later one switches them on", async () => {
  const p = await page({ objects: [box], environment: { ...lit, ...chain, selenaEffect: on } }, { props: { autoRotate: true } });
  await p.settle(30);
  let passes = await p.framePasses();
  assert.ok(chainPasses(passes) > 0 && particlePasses(passes) > 0, "both run at the start");
  passes = await command(p, {});
  assert.equal(chainPasses(passes), 0, "the chain kept running");
  assert.equal(particlePasses(passes), 0, "the particles kept running");
  passes = await command(p, { ...chain, selenaEffect: on });
  assert.ok(chainPasses(passes) > 0 && particlePasses(passes) > 0, "both run again");
});

test("settings that are off at the start load their chunk when a scene update turns them on", async () => {
  const p = await page({ objects: [box], environment: lit }, { props: { autoRotate: true } });
  await p.settle(30);
  assert.equal(p.env.context.__gosx_scene3d_selena_effect_api, undefined);
  const passes = await command(p, { ...chain, selenaEffect: on });
  assert.ok(chainPasses(passes) > 0, "no chain passes");
  assert.ok(particlePasses(passes) > 0, "no particle draws");
});

// drawOrder lists the pipelines of the last main pass that drew particles.
function drawOrder(p: any): string[] {
  const main = p.gpu.state.renderPasses.filter((pass: any) => uses(pass, /selena-curl/)).at(-1);
  assert.ok(main, "no particles were drawn");
  const blend = (q: any) => label(q) + " " + (q?.desc?.fragment?.targets?.[0]?.blend?.color?.dstFactor || "opaque");
  return [...(main.executedBundles || []).flatMap((b: any) => (b.recorded?.pipelines || []).map(blend)), ...main.pipelines.map(blend)];
}

test("particles are drawn after the ocean and after glass, with and without render bundles", async () => {
  const ocean = await page({ objects: [box], environment: { ...lit, selenaEffect: on, ocean: { seaLevel: 0, extent: 100, windSpeed: 5 } } }, { props: { autoRotate: true }, fake: { renderBundles: true } });
  await ocean.settle(40);
  let order = drawOrder(ocean);
  const particle = (list: string[]) => list.findIndex((name) => /selena-curl/.test(name));
  const water = order.findIndex((name) => /ocean/.test(name));
  assert.ok(water >= 0 && particle(order) > water, "ocean order: " + order.join(", "));

  const glassed = await page({ objects: [box, glass], environment: { ...lit, selenaEffect: on } }, { props: { autoRotate: true }, fake: { renderBundles: true } });
  for (const bundles of [true, false]) {
    glassed.env.context.__gosx_scene3d_webgpu_render_bundles = bundles;
    await glassed.settle(40);
    order = drawOrder(glassed);
    const lastGlass = order.map((name, i) => / one-minus-src-alpha$/.test(name) && !/selena/.test(name) ? i : -1).reduce((a, b) => Math.max(a, b), -1);
    assert.ok(lastGlass >= 0 && particle(order) > lastGlass, `bundles ${bundles}: ${order.join(", ")}`);
  }
});

test("transparent surfaces go through the post chain with the WBOIT effect", async () => {
  const p = await page({ objects: [box, glass], environment: { ...lit, ...chain }, postEffects: [{ kind: "wboit" }] }, { props: { autoRotate: true } });
  await p.settle(60);
  const labels = (await p.framePasses(1)).map((pass: any) => passLabel(pass) || pass.pipelines.map(label).join("+"));
  const resolve = labels.findIndex((name: string) => /wboit-resolve/.test(name));
  const first = labels.findIndex((name: string) => /selena-cinematic/.test(name));
  assert.ok(resolve >= 0 && first > resolve, "pass order: " + labels.join(", "));
});

test("an eased particle count jumps to its new value instead of rebuilding on every frame", async () => {
  const transition = { update: { duration: 500 } };
  const p = await page({ objects: [box], environment: { ...lit, transition, selenaEffect: { ...on, particleCount: 200 } } }, { props: { autoRotate: true } });
  await p.settle(30);
  const built = () => p.buffers.filter((name) => /selena-curl.*particles-0/.test(name)).length;
  const before = built();
  assert.ok(before > 0, "no particle buffers were seen");
  await command(p, { transition, selenaEffect: { ...on, particleCount: 1000 } });
  await p.settle(20);
  assert.equal(built(), before + 1);
});
