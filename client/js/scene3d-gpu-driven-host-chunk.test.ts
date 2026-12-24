"use strict";

// The GPU-driven host is its own chunk: only a scene that turns GPU-driven
// drawing on downloads it.

const test = require("node:test");
const assert = require("node:assert/strict");
const { H, readBuilt } = require("./gpu-driven-strict-harness.ts");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");

const URL_HOST = "/gosx/bootstrap-feature-scene3d-gpu-driven-host.js";
const identity = (x = 0) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];

type FetchRoute = import("./runtime-test-harness.ts").FetchRoute;
// Passes and render bundles, by the calls that both record.
type DrawList = Pick<import("./runtime-test-harness.ts").FakeGPUPass, "draws" | "drawIndexeds">;
interface DrawnGPU { device: import("./runtime-test-harness.ts").FakeGPUDevice; state: Record<"renderPasses" | "renderBundleEncoders", DrawList[]> }

type SceneProps = (mesh: object) => object;

// mounted loads a page as the server writes it: the host chunk's URL is on the
// scene script's tag, and nothing runs the chunk but the mount.
async function mounted(scene: SceneProps, route: FetchRoute = { text: readBuilt("bootstrap-feature-scene3d-gpu-driven-host.js") }, listed = true) {
  const mount = new H.FakeElement("div", null);
  mount.id = "scene-host-chunk";
  const fake: DrawnGPU = H.makeFakeGPUDevice({ renderBundles: true }), uploads: (string | undefined)[] = [], issues: { ref: string }[] = [];
  checkGPUBindings(fake.device);
  const createBuffer = fake.device.createBuffer;
  fake.device.createBuffer = function (desc) { const made = createBuffer.call(this, desc); made.label = desc?.label; return made; };
  const write = fake.device.queue.writeBuffer;
  fake.device.queue.writeBuffer = function (buffer, ...rest) { uploads.push(buffer.label); return write.call(this, buffer, ...rest); };
  const chunks: Record<string, FetchRoute> = { [URL_HOST]: route };
  for (const name of ["engines", "scene3d-webgpu", "scene3d-postfx-webgpu", "scene3d-compute", "scene3d-webgl", "scene3d-postfx-webgl"]) {
    chunks[`/gosx/bootstrap-feature-${name}.js`] = { text: readBuilt(`bootstrap-feature-${name}.js`) };
  }
  const transforms: number[] = [];
  for (let i = 0; i < 4; i++) transforms.push(...identity(i - 1.5));
  const env = H.createContext({ elements: [mount], enableWebGPU: true, enableWebGL2: true,
    navigatorGPU: { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => fake.device }), getPreferredCanvasFormat: () => "rgba8unorm" },
    createWebGPUContext: () => ({ configure() {}, unconfigure() {}, getCurrentTexture: () => ({ createView: () => ({ __kind: "canvasTextureView" }) }) }),
    fetchRoutes: chunks,
    manifest: H.scene3dWebGLSplitManifest("scene-host-chunk", { preferWebGPU: true, autoRotate: false, camera: { x: 0, y: 1.5, z: 6, fov: 60, near: 0.05, far: 200 },
      scene: Object.assign({ backendCaps: { capable: ["webgpu", "webgl"], degraded: {}, reasons: [] } },
        scene({ id: "crates", kind: "box", width: 0.5, height: 0.5, depth: 0.5, count: 4, transforms, color: "#c04040" })) }) });
  env.context.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  env.context.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const raf = H.installManualRAF(env.context);
  const tag = env.context.document.createElement("script");
  tag.setAttribute("data-gosx-script", "feature-scene3d");
  tag.setAttribute("data-gosx-scene3d-compute-url", "/gosx/bootstrap-feature-scene3d-compute.js");
  if (listed) tag.setAttribute("data-gosx-scene3d-gpu-driven-host-url", URL_HOST);
  env.context.document.head.appendChild(tag);
  H.runScript(H.bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx.reportIssue = (issue: { ref: string }) => { if (String(issue.ref).includes("gpu-driven-host")) issues.push(issue); };
  H.runScript(H.bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await H.flushAsyncWork(); await H.flushSceneInitialFrameBoundary(raf); await H.flushAsyncWork();
  let now = 0;
  const spin = async (n: number) => { for (let i = 0; i < n; i++) { raf.flush(now += 16); await H.flushAsyncWork(); } };
  await spin(40);
  const requests = () => env.fetchCalls.filter((call) => String(call.url ?? call).includes("gpu-driven-host")).length;
  const hostDraws = () => uploads.includes("gosx.gpu-driven.instances");
  const turnOn = async () => {
    env.context.__gosx.engines.get("gosx-engine-scene-host-chunk").handle.applyCommands([{ kind: 13, data: { environment: { gpuDriven: { enabled: true } } } }]);
    await spin(40);
  };
  return { env, fake, spin, uploads, issues, requests, hostDraws, turnOn };
}

test("a scene with particles never downloads the host", async () => {
  const m = await mounted(() => ({ computeParticles: [{ id: "dust", count: 8, emitter: { kind: "point" }, material: { color: "#ffffff" } }] }));
  assert.equal(m.requests(), 0);
});

test("a scene with instanced meshes never downloads the host", async () => {
  const m = await mounted((mesh) => ({ instancedMeshes: [mesh] }));
  assert.equal(m.requests(), 0);
});

test("Props.GPUDriven loads the host and draws through it", async () => {
  const m = await mounted((mesh) => ({ gpuDriven: { shadowCulling: true }, instancedMeshes: [mesh] }));
  assert.equal(m.requests(), 1);
  assert.ok(m.hostDraws(), "the host uploaded its instance records");
});

// Hand-written pages list only the chunks they know. The host was part of the
// compute chunk, which has a default address.
test("a page that does not list the host loads it from the default path", async () => {
  const m = await mounted((mesh) => ({ gpuDriven: { shadowCulling: true }, instancedMeshes: [mesh] }), undefined, false);
  assert.equal(m.requests(), 1);
  assert.ok(m.hostDraws(), "the host uploaded its instance records");
  assert.deepEqual(m.issues, []);
});

test("turning GPU-driven drawing on later loads the host", async () => {
  const m = await mounted((mesh) => ({ instancedMeshes: [mesh] }));
  assert.equal(m.requests(), 0);
  await m.turnOn();
  assert.equal(m.requests(), 1);
});

test("a host that fails to load is reported once and the scene still draws", async () => {
  const m = await mounted((mesh) => ({ gpuDriven: { shadowCulling: true }, instancedMeshes: [mesh] }), { status: 404, ok: false, text: "" });
  await m.turnOn();
  assert.equal(m.requests(), 1);
  assert.equal(m.issues.length, 1);
  assert.ok(!m.hostDraws());
  const recorded = m.fake.state.renderPasses.concat(m.fake.state.renderBundleEncoders);
  assert.ok(recorded.some((pass) => pass.draws.length + pass.drawIndexeds.length > 0), "the instances are drawn the ordinary way");
});
