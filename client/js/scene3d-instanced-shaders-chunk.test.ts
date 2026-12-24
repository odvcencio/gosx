"use strict";

// The code that rewrites authored shaders for instanced meshes is its own
// chunk: only a scene that has one downloads it, before its first frame.

const test = require("node:test");
const assert = require("node:assert/strict");
const { H, readBuilt } = require("./gpu-driven-strict-harness.ts");
type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeGPUState = import("./runtime-test-harness.ts").FakeGPUState;
type FetchRoute = import("./runtime-test-harness.ts").FetchRoute;
type RecordedDraw = import("./runtime-test-harness.ts").RecordedDraw;
interface AuthoredMesh {
  customVertex?: string; customVertexWGSL?: string; customFragmentWGSL?: string; shaderLayout?: object; [setting: string]: unknown;
}

const CHUNK = "/gosx/bootstrap-feature-scene3d-instanced-shaders.js";
const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
const plain = { id: "crates", kind: "box", width: 0.5, height: 0.5, depth: 0.5, count: 2, transforms: at(-1).concat(at(1)), color: "#c04040" };
// Selena gives a material one module that holds both stages.
const selenaModule = "struct U { mvp: mat4x4<f32>, };\n@group(0) @binding(0) var<uniform> u : U;\nstruct In { @location(0) position : vec3<f32>, };\n@vertex fn vertexMain(input : In) -> @builtin(position) vec4<f32> { return u.mvp * vec4<f32>(input.position, 1.0); }\n@fragment fn fragmentMain() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }";
// A WebGL2 hook and a WebGPU Selena shader: the two kinds the chunk rewrites.
const authored: Record<string, AuthoredMesh> = {
  webgl: Object.assign({}, plain, { id: "authored", materialKind: "custom",
    customVertex: "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) { position.y += 1.0; }" }),
  webgpu: Object.assign({}, plain, { id: "authored", materialKind: "custom", shaderBackend: "selena",
    customVertexWGSL: selenaModule, customFragmentWGSL: selenaModule,
    shaderLayout: { material: "Flat", attributes: [{ name: "position", type: "vec3", location: 0 }], wgsl: { group: 0, binding: 0 },
      uniformBlock: { size: 64, fields: [{ name: "mvp", type: "mat4", offset: 0 }] } } }),
};

// Passes and render bundles, by the calls that both record.
type DrawnMesh = Pick<RecordedDraw, "instanceCount" | "pipeline">;
interface DrawList { draws: DrawnMesh[]; drawIndexeds: DrawnMesh[] }
interface DrawnState extends Pick<FakeGPUState, "renderPipelines"> { renderPasses: DrawList[]; renderBundleEncoders: DrawList[] }

interface PageOptions { hold?: boolean; missing?: boolean; objects?: object[]; props?: { shaderWarmup?: object } }
// mounted opens a hand-written page, which lists none of its chunks. hold
// keeps the chunk back until release; missing answers 404 for it.
async function mounted(backend: string, meshes: object[], options: PageOptions = {}) {
  const mount = new H.FakeElement("div", null);
  mount.id = "scene-instanced";
  const fake: { device: object; state: DrawnState } = H.makeFakeGPUDevice({});
  const routes: Record<string, FetchRoute> = { [CHUNK]: options.missing ? { status: 404, ok: false, text: "" } : { text: readBuilt("bootstrap-feature-scene3d-instanced-shaders.js") } };
  for (const name of ["engines", "scene3d-webgpu", "scene3d-postfx-webgpu", "scene3d-compute", "scene3d-webgl", "scene3d-postfx-webgl"]) {
    routes[`/gosx/bootstrap-feature-${name}.js`] = { text: readBuilt(`bootstrap-feature-${name}.js`) };
  }
  const env = H.createContext({ elements: [mount], enableWebGPU: backend === "webgpu", enableWebGL2: true,
    navigatorGPU: { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => fake.device }), getPreferredCanvasFormat: () => "rgba8unorm" },
    createWebGPUContext: () => ({ configure() {}, unconfigure() {}, getCurrentTexture: () => ({ createView: () => ({ __kind: "canvasTextureView" }) }) }),
    fetchRoutes: routes,
    manifest: H.scene3dWebGLSplitManifest("scene-instanced", { preferWebGPU: backend === "webgpu", forceWebGL: backend === "webgl", autoRotate: false, ...options.props,
      camera: { x: 0, y: 1.5, z: 6, fov: 60, near: 0.05, far: 200 }, scene: { backendCaps: { capable: ["webgpu", "webgl"], degraded: {}, reasons: [] },
        objects: [{ id: "box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", materialKind: "standard", roughness: 0.5 }, ...(options.objects || [])], instancedMeshes: meshes } }) });
  if (backend === "webgl") env.context.WebGL2RenderingContext = H.FakeWebGLContext;
  env.context.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  env.context.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const raf = H.installManualRAF(env.context), document = env.context.document, load = document.scriptLoader, held: Array<() => void> = [];
  if (options.hold) document.scriptLoader = (src: string, node: FakeElement) => src.includes(CHUNK) ? held.push(() => load(src, node)) : load(src, node);

  const issues: { ref: string }[] = [];
  // seen lists the instanced draws so far, "authored" or "standard".
  const seen = (): string[] => {
    if (backend === "webgpu") return fake.state.renderPasses.concat(fake.state.renderBundleEncoders || []).flatMap((pass) => pass.draws.concat(pass.drawIndexeds)).filter((d) => d.instanceCount > 1)
      .map((d) => /^gosx-selena-instanced-/.test(d.pipeline?.desc?.label!) ? "authored" : "standard");
    const gl = mount.children.find((node) => node.tagName === "CANVAS")?.getContext("webgl2"), list: string[] = [];
    let program: number | null = 0;
    for (const [op, id] of gl?.ops || []) {
      if (op === "useProgram") program = id;
      if (op !== "drawArraysInstanced" && op !== "drawElementsInstanced") continue;
      const source = gl!.programShaderSources(gl!.programs.find((p) => p.id === program)!);
      list.push(source.includes("gosxApplyCustomVertex(gosxPosition") ? "authored" : "standard");
    }
    return list;
  };
  const tag = document.createElement("script");
  tag.setAttribute("data-gosx-script", "feature-scene3d");
  tag.setAttribute("data-gosx-scene3d-compute-url", "/gosx/bootstrap-feature-scene3d-compute.js");
  document.head.appendChild(tag);
  H.runScript(H.bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx.reportIssue = (issue: { ref: string }) => { if (String(issue.ref).includes("instanced-shaders")) issues.push(issue); };
  H.runScript(H.bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  if (options.props?.shaderWarmup) H.runScript(readBuilt("bootstrap-feature-scene3d-warmup.js"), env.context, "warmup.js");
  let now = 0;
  const spin = async (n: number) => { for (let i = 0; i < n; i++) { raf.flush(now += 16); await H.flushAsyncWork(); } };
  await H.flushAsyncWork(); await H.flushSceneInitialFrameBoundary(raf); await H.flushAsyncWork(); await spin(40);
  return { seen, issues,
    compiled: () => (fake.state.renderPipelines || []).map((p) => String(p.desc?.label)),
    drew: () => Boolean(mount.getAttribute("data-gosx-scene3d-first-frame")),
    requests: () => env.fetchCalls.filter((call) => String(call.url ?? call).includes(CHUNK)).length + held.length,
    release: async () => { held.splice(0).forEach((deliver) => deliver()); await H.flushAsyncWork(); await spin(40); },
    set: async (list: object[]) => {
      env.context.__gosx.engines.get("gosx-engine-scene-instanced").handle.applyCommands([{ kind: 8 /* set instanced meshes */, data: { instancedMeshes: list } }]);
      await spin(40);
    } };
}

for (const backend of ["webgl", "webgpu"]) {
  test(`${backend}: plain instances never download the chunk`, async () => {
    const m = await mounted(backend, [plain]);
    assert.equal(m.requests(), 0);
    assert.ok(m.seen().length > 0, "the instances are drawn");
  });

  test(`${backend}: the first frame waits for the chunk`, async () => {
    const m = await mounted(backend, [authored[backend]], { hold: true });
    assert.equal(m.requests(), 1);
    assert.equal(m.drew(), false, "no frame without the authored shader");
    assert.deepEqual(m.seen(), []);
    await m.release();
    assert.equal(m.drew(), true);
    assert.deepEqual([...new Set(m.seen())], ["authored"]);
    assert.deepEqual(m.issues, []);
  });

  test(`${backend}: a batch added later stays out until the chunk is there`, async () => {
    const m = await mounted(backend, [], { hold: true });
    assert.equal(m.requests(), 0);
    await m.set([authored[backend]]);
    assert.equal(m.requests(), 1);
    assert.deepEqual(m.seen(), [], "not drawn with the wrong shader");
    await m.release();
    assert.deepEqual([...new Set(m.seen())], ["authored"], "a still scene draws again when the file lands");
  });

  test(`${backend}: a chunk that fails to load is reported once and the standard shader draws`, async () => {
    const m = await mounted(backend, [authored[backend]], { missing: true });
    await m.set([authored[backend], plain]);
    assert.equal(m.requests(), 1);
    assert.equal(m.issues.length, 1);
    assert.deepEqual([...new Set(m.seen())], ["standard"]);
  });
}

// Equal objects share one instanced draw although the scene has no instanced
// mesh. Uniforms without shader code change nothing, so no file is needed.
test("webgl: equal objects whose custom material has only uniforms are drawn", async () => {
  const objects = [-1, 1].map((x) => ({ id: "u" + x, kind: "box", width: 0.5, height: 0.5, depth: 0.5, x, color: "#c04040", materialKind: "custom", wireframe: false, customUniforms: { u_glow: 1 } }));
  const m = await mounted("webgl", [], { objects });
  assert.equal(m.requests(), 0);
  assert.deepEqual([...new Set(m.seen())], ["standard"]);
});

test("webgpu: a warm-up that lists an authored shader on instances loads the chunk", async () => {
  const { customVertexWGSL, customFragmentWGSL, shaderLayout } = authored.webgpu;
  const material = { kind: "custom", materialKind: "custom", shaderBackend: "selena", customVertexWGSL, customFragmentWGSL, shaderLayout };
  const m = await mounted("webgpu", [], { props: { shaderWarmup: { materials: [{ material, instances: 4 }] } } });
  assert.equal(m.requests(), 1);
  assert.ok(m.compiled().some((label) => /^gosx-selena-instanced-/.test(label)), "the instanced pipeline is ready before the mesh arrives");
});
