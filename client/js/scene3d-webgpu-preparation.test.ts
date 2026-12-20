"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");

test("renderer frame telemetry bridge exposes backpressure but no capacity wake hook", () => {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
  const source = readSceneRendererBackendSrc("webgpu");
  const timingAt = source.indexOf("getGPUPassTiming: function()");
  assert.ok(timingAt >= 0, "WebGPU renderer timing hook is present");
  const objectSource = source.slice(timingAt);
  const objectMethod = (name: string) => {
    const at = objectSource.indexOf(`${name}: function(`);
    assert.ok(at >= 0, `renderer object exposes ${name}`);
    const start = objectSource.lastIndexOf("\n", at) + 1;
    const open = objectSource.indexOf("{", at);
    assert.ok(open > at, `${name} has a function body`);
    let depth = 0;
    for (let i = open; i < objectSource.length; i++) {
      if (objectSource[i] === "{") depth++;
      else if (objectSource[i] === "}" && --depth === 0) return objectSource.slice(start, i + 1).trim();
    }
    assert.fail(`${name} function body is incomplete`);
  };
  assert.equal(objectSource.includes("onFrameCapacity: function("), false, "renderer object does not advertise a capacity wake hook");
  const state = {};
  const forwarded: unknown[][] = [];
  const objectCode = ts.transpileModule(`({${objectMethod("recordBackpressure")}})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const renderer = vm.runInNewContext(objectCode, {
    telemetryState: state,
    wgpuRecordBackpressure: (actualState: unknown) => forwarded.push(["backpressure", actualState]),
  });
  assert.equal("onFrameCapacity" in renderer, false, "renderer has no advertised wake hook");
  renderer.recordBackpressure();
  assert.deepEqual(forwarded, [["backpressure", state]]);
});

function loadSection(start: string, end: string, globals: Record<string, unknown> = {}) {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
  const source = readSceneRendererBackendSrc("webgpu");
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  const layouts = source.slice(source.indexOf("function wgpuHasLobeMaps("), source.indexOf("function wgpuLobeResources(")) +
    source.slice(source.indexOf("  function wgpuBundleNeedsFullLayouts("), source.indexOf("  function wgpuBGL("));
  const sidedness = source.slice(source.indexOf("  function wgpuObjectIsDoubleSided("), source.indexOf("  function wgpuPBRUsesLean("));
  const solidInstance = source.slice(source.indexOf("function wgpuSolidInstance("), source.indexOf("function wgpuSolidInstancePipeline("));
  const code = ts.transpileModule(layouts + sidedness + solidInstance + source.slice(first, last), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({ window: { __gosx_scene3d_asset_ext: { uv1: { gpuWanted: () => "" } } }, ...globals });
  vm.runInContext(code, context);
  return context;
}

function loadFunctions(names: string[], globals: Record<string, unknown> = {}) {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
  const source = readSceneRendererBackendSrc("webgpu");
  const functions = names.map((name) => {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} source is present`);
    const open = source.indexOf("{", start);
    assert.ok(open > start, `${name} has a body`);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
    }
    assert.fail(`${name} function body is incomplete`);
  }).join("\n");
  const code = ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({ window: { __gosx_scene3d_asset_ext: { uv1: { gpuWanted: () => "" } } }, ...globals });
  vm.runInContext(code, context);
  return context;
}

test("WebGPU mesh frame counts classify geometry and inspect skinning once per row", () => {
  const checked: unknown[] = [];
  const skinnedRows = new Set<unknown>();
  const api = loadFunctions(["webGPUMeshFrameCounts"], {
    webGPUObjectIsSkinned: (row: unknown) => {
      checked.push(row);
      return skinnedRows.has(row);
    },
  });

  assert.deepEqual({ ...api.webGPUMeshFrameCounts(null) }, {
    meshViewCulled: 0, meshUndrawable: 0, skinnedMeshObjects: 0,
  });
  assert.deepEqual({ ...api.webGPUMeshFrameCounts({ meshObjects: [] }) }, {
    meshViewCulled: 0, meshUndrawable: 0, skinnedMeshObjects: 0,
  });
  assert.deepEqual(checked, [], "empty inputs have no rows to inspect");

  const culledA = { viewCulled: "outside", vertexOffset: 0, vertexCount: 3 };
  const culledB = { viewCulled: true, vertexOffset: NaN, vertexCount: 0 };
  const badOffset = { vertexOffset: NaN, vertexCount: 3 };
  const badCount = { vertexOffset: 0, vertexCount: Infinity };
  const zeroCount = { vertexOffset: 0, vertexCount: 0 };
  const drawable = { vertexOffset: 3, vertexCount: 6 };
  const rows = [culledA, culledB, badOffset, badCount, zeroCount, drawable, null];
  skinnedRows.add(culledA);
  skinnedRows.add(drawable);

  assert.deepEqual({ ...api.webGPUMeshFrameCounts({ meshObjects: rows }) }, {
    meshViewCulled: 2, meshUndrawable: 3, skinnedMeshObjects: 2,
  });
  assert.equal(checked.length, rows.length, "skinning is checked once for every row, including null");
  assert.deepEqual(checked, rows, "skinning checks preserve row order and include culled entries");
});

test("prepared material residency invalidates on in-place material mutations", () => {
  const api: any = loadFunctions(["wgpuPreparedMaterialUsable", "wgpuMaterialPrepSignature"]);
  const residency = [{}];
  const material = { roughness: 0.5, textureDescriptors: { baseColor: { uri: "base.png" } } };
  const key: any = {
    device: {}, owner: {}, material, layout: {}, receiveShadow: true, modelBuffer: {},
    textureRevision: 1, uniformRevision: 2, mutation: api.wgpuMaterialPrepSignature(material), count: 1, cache: {},
  };
  const prepared = { ...key, residency: residency.slice() };
  assert.equal(api.wgpuMaterialPrepSignature(material), key.mutation, "identical material snapshot has a stable signature");
  assert.equal(api.wgpuPreparedMaterialUsable(prepared, residency, key), true, "matching key and residency hit");

  material.roughness = 0.75;
  key.mutation = api.wgpuMaterialPrepSignature(material);
  assert.notEqual(key.mutation, prepared.mutation, "in-place roughness changes the real material signature");
  assert.equal(api.wgpuPreparedMaterialUsable(prepared, residency, key), false, "roughness mutation misses prepared material");

  material.roughness = 0.5;
  key.mutation = api.wgpuMaterialPrepSignature(material);
  material.textureDescriptors.baseColor.uri = "updated.png";
  key.mutation = api.wgpuMaterialPrepSignature(material);
  assert.notEqual(key.mutation, prepared.mutation, "in-place nested descriptor URI changes the real signature");
  assert.equal(api.wgpuPreparedMaterialUsable(prepared, residency, key), false, "descriptor mutation misses prepared material");

  key.mutation = prepared.mutation;
  residency[0] = {};
  assert.equal(api.wgpuPreparedMaterialUsable(prepared, residency, key), false, "replaced texture view misses residency");
  residency[0] = prepared.residency[0];
  key.receiveShadow = false;
  assert.equal(api.wgpuPreparedMaterialUsable(prepared, residency, key), false, "receiveShadow variant misses prepared material");
});

function encoderFixture() {
  const calls: unknown[][] = [];
  const pass = { setPipeline(...args: unknown[]) { calls.push(["pipeline", ...args]); }, draw(...args: unknown[]) { calls.push(["draw", ...args]); }, end() { calls.push(["end"]); } };
  const encoder = { beginRenderPass() { return pass; }, finish() { return calls; } };
  const guard = { pending: 0, framePipelinesReady: false };
  return { calls, pass, encoder, guard };
}

test("ready frame pipelines use the native encoder and pass without recording", () => {
  const api = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice");
  const h = encoderFixture(); h.guard.framePipelinesReady = true;
  const encoder = api.wgpuTrackFrameEncoder(h.encoder, h.guard);
  assert.equal(encoder, h.encoder);
  assert.equal(encoder.beginRenderPass({ colorAttachments: [] }), h.pass);
});

test("lazy validation ends the active pass before resolving timers and submitting", () => {
  const api = loadSection("  function wgpuSubmitPendingFrame", "  function wgpuGuardDevice");
  for (const begin of ["beginRenderPass", "beginComputePass"]) {
    const calls: string[] = [];
    let open = false;
    const pass = { end() { assert.equal(open, true, `${begin} end with no active pass`); open = false; calls.push("end"); } };
    const encoder = {
      [begin]() { open = true; return pass; },
      finish() { assert.equal(open, false, `${begin} still open at finish`); calls.push("finish"); return calls; },
    };
    const guard = {
      framePipelinesReady: true,
      _lazyNext: 1,
      frameCleanup() { assert.equal(open, false, `${begin} still open at frameCleanup`); calls.push("resolve"); },
      submit(commands: unknown[]) { assert.equal(commands.length, 1); calls.push("submit"); },
      fail(scope: string, message: string) { throw new Error(`${scope}: ${message}`); },
    };
    const tracked = api.wgpuTrackFrameEncoder(encoder, guard);
    tracked[begin]({});
    assert.equal(open, true, `${begin} should be open before late validation`);
    api.wgpuSubmitPendingFrame(guard, { pipelineValidation: true });
    assert.deepEqual(calls, ["end", "resolve", "finish", "submit"], `${begin} cleanup order`);
  }
});

test("pass wrappers are cached and preserve missing optional methods", () => {
  const api = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice");
  const h = encoderFixture();
  const pass = api.wgpuTrackFrameEncoder(h.encoder, h.guard).beginRenderPass({ colorAttachments: [] });
  assert.equal(pass.draw, pass.draw);
  assert.equal(pass.executeBundles, undefined);
  assert.equal(pass.setScissorRect, undefined);
});

test("lazy native render and compute pass methods preserve receivers, results, and errors", () => {
  const api = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice");
  for (const [begin, method] of [["beginRenderPass", "draw"], ["beginComputePass", "dispatchWorkgroups"]]) {
    const calls: unknown[][] = [];
    const result = {};
    const failure = new Error(`${begin} failure`);
    const nativePass = {
      setPipeline(value: unknown) { assert.equal(this, nativePass); calls.push(["pipeline", value]); return result; },
      [method](...args: unknown[]) { assert.equal(this, nativePass); calls.push([method, ...args]); return result; },
      setBindGroup(...args: unknown[]) { assert.equal(this, nativePass); calls.push(["group", ...args]); throw failure; },
      end() { assert.equal(this, nativePass); calls.push(["end"]); return result; },
    };
    const encoder = {
      [begin](descriptor: unknown) { assert.equal(this, encoder); calls.push([begin, descriptor]); return nativePass; },
      finish() { assert.equal(this, encoder); return calls; },
    };
    const guard = { _lazyNext: 1, framePipelinesReady: true };
    const tracked = api.wgpuTrackFrameEncoder(encoder, guard);
    const pass = tracked[begin]({});
    assert.equal(pass.setPipeline, pass.setPipeline);
    assert.equal(pass[method], pass[method]);
    assert.equal(pass.executeBundles, undefined);
    assert.equal(pass.setScissorRect, undefined);
    assert.equal(pass.setPipeline("pipeline"), result);
    assert.equal(pass[method](1, 2, 3), result);
    assert.throws(() => pass.setBindGroup(0, {}), (error: unknown) => error === failure);
    assert.deepEqual(calls.slice(1, 4), [["pipeline", "pipeline"], [method, 1, 2, 3], ["group", 0, {}]]);
  }
});

test("lazy pass cleanup does not end a pass twice after a late pipeline abort", () => {
  const api = loadSection("  function wgpuSubmitPendingFrame", "  function wgpuGuardDevice");
  for (const begin of ["beginRenderPass", "beginComputePass"]) {
    const calls: string[] = [];
    let open = false;
    const pass = { end() { assert.equal(open, true, `${begin} ended twice`); open = false; calls.push("end"); } };
    const encoder = {
      [begin]() { open = true; return pass; },
      finish() { assert.equal(open, false); calls.push("finish"); return calls; },
    };
    const guard = {
      _lazyNext: 1,
      framePipelinesReady: true,
      frameCleanup() { assert.equal(open, false); calls.push("resolve"); },
      submit(commands: unknown[]) { assert.equal(commands.length, 1); calls.push("submit"); },
      fail(scope: string, message: string) { throw new Error(`${scope}: ${message}`); },
    };
    const tracked = api.wgpuTrackFrameEncoder(encoder, guard);
    tracked[begin]({}).end();
    api.wgpuSubmitPendingFrame(guard, { pipelineValidation: true });
    assert.deepEqual(calls, ["end", "resolve", "finish", "submit"], `${begin} cleanup`);
  }
});

test("pipeline preparation hits across orbit and resize and invalidates material variants", () => {
  let pbrCalls = 0;
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline: () => null,
    getObjectSelenaPipeline: () => null, getPBRPipeline: () => { pbrCalls++; return {}; }, getShadowPipeline: () => ({}),
    pbrVariant: (_ps, _gr, _dev, material) => Boolean(material && material.detail),
    sceneAffineDeterminant: () => 1, sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: (_object, _material, depth) => depth, sceneOverlayDepthState: (_object: any, depth: any) => depth, scenePBRObjectBlendPass: () => "opaque",
    webGPUObjectIsSkinned: () => false, webGPUCutawayHasSlot: object => Boolean(object && (object.retainedGeometry || object.cut)), pipelineGuard: { pending: 0 },
  });
  const s = { initialPipelinesPrepared: false, preparedPipelineKey: "", pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: false }, gpuRes: {}, meshState: {}, telemetryState: {} }, device = {};
  const bundle = { materials: [{}], lights: [], instancedMeshes: [], waterSystems: [] };
  const prepared = { signature: "camera-one", materialsHash: "material-one", shadowPassHash: "shadow-one", pipelineVariantHash: "opaque-ccw", pbrPasses: { opaque: [{ materialIndex: 0 }], alpha: [], additive: [] } };
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  const first = pbrCalls;
  api.prepareBundlePipelines(s, device, bundle, { ...prepared, signature: "orbit-and-resize" }, [], false);
  assert.equal(pbrCalls, first, "camera and viewport changes must not walk every draw again");
  api.prepareBundlePipelines(s, device, bundle, { ...prepared, materialsHash: "material-two" }, [], false);
  assert.ok(pbrCalls > first);
});


test("deferred canvas replay preserves optional methods and snapshots dynamic offsets", () => {
  const h = encoderFixture(), sentinel = {}, view = {}, offsets = new Uint32Array([16]);
  h.pass.setBindGroup = (...args) => h.calls.push(["group", ...args]);
  let acquired = 0, descriptor;
  h.encoder.beginRenderPass = desc => { descriptor = desc; return h.pass; };
  h.guard.canvasView = sentinel;
  h.guard.canvasContext = { getCurrentTexture: () => { acquired++; return { createView: () => view }; } };
  const api = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice", { GPURenderPassEncoder: { prototype: h.pass } });
  const encoder = api.wgpuTrackFrameEncoder(h.encoder, h.guard);
  const pass = encoder.beginRenderPass({ colorAttachments: [{ view: sentinel }] });
  assert.equal(pass.executeBundles, undefined);
  assert.equal(pass.setScissorRect, undefined);
  assert.equal(pass.draw, pass.draw);
  pass.setBindGroup(0, {}, offsets); offsets[0] = 32;
  pass.draw(3); pass.end();
  assert.equal(acquired, 0); assert.equal(h.calls.length, 0);
  encoder.finish();
  assert.equal(acquired, 1); assert.equal(descriptor.colorAttachments[0].view, view);
  assert.equal(h.calls[0][3][0], 16);
  assert.deepEqual(h.calls.slice(1), [["draw", 3], ["end"]]);
});

test("preparation selects drawn reflection, Selena, skin+morph and instanced cull variants", () => {
  const calls: unknown[][] = [];
  const pipeState = { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: false }, gpuRes = {}, device = {}, getSelenaPipeline = () => null;
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline,
    getObjectSelenaPipeline: (_getSelena, _object, material) => material.selena ? {} : null,
    getPBRPipeline: (_ps, _dev, ...args) => calls.push(["pbr", ...args]), getShadowPipeline: (...args) => calls.push(["shadow", ...args]),
    pbrVariant: (_ps, _gr, _dev, material) => Boolean(material && material.detail),
    sceneWebGPUObjectReflected: object => !!object.directVertices && object.negative,
    sceneTransmissionDepthWrite: (object, _material, depth) => object.depthWrite ?? depth, sceneOverlayDepthState: (_object: any, depth: any) => depth, scenePBRObjectBlendPass: () => "alpha",
    webGPUObjectIsSkinned: object => !!object.skin,
    webGPUCutawayHasSlot: object => Boolean(object && (object.retainedGeometry || object.cut)),
    ensureElioSkinPipeline: () => calls.push(["skin"]), ensureComputedMorphPipeline: () => calls.push(["morph"]),
    instancedMeshMaterial: (mesh, materials) => materials[mesh.materialIndex], scenePBRObjectRenderPass: () => "alpha",
    getPBRInstancedPipeline: (_ps, _dev, ...args) => calls.push(["instanced", ...args]), getPBRInstancedCullPipeline: (_ps, _dev, ...args) => calls.push(["cull", ...args]),
    getShadowInstancedPipeline: () => calls.push(["shadow-instanced"]), pipelineGuard: { pending: 0 },
    wgpuShadowCaster: light => !!light.castShadow,
  });
  const s = { initialPipelinesPrepared: false, preparedPipelineKey: "", pipeState, gpuRes, meshState: {}, telemetryState: {} };
  const bundle = { materials: [{}, { selena: true }], lights: [{ castShadow: true }], instancedMeshes: [{ materialIndex: 0, cull: true, depthWrite: true }] };
  const prepared = { pipelineVariantHash: "variants", materialsHash: "materials", shadowPassHash: "shadow", pbrPasses: {
    opaque: [{ materialIndex: 0, negative: true, castShadow: true }, { materialIndex: 1, skin: {}, computedMorph: {} }],
    alpha: [{ materialIndex: 0, negative: true, directVertices: true }], additive: [],
  } };
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  assert.deepEqual(calls.filter(c => c[0] === "pbr"), [["pbr", "opaque", true, "ccw", false, "", false], ["pbr", "alpha", false, "cw", false, "", false]]);
  assert.ok(calls.some(c => c[0] === "skin")); assert.ok(calls.some(c => c[0] === "morph"));
  assert.ok(calls.some(c => c[0] === "instanced" && c[2] === true));
  assert.equal(calls.filter(c => c[0] === "cull").length, 0, "matrix compaction shares the direct draw layout");
  Object.assign(bundle.instancedMeshes[0], { cullKernelWGSL: "custom" });
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  assert.ok(calls.some(c => c[0] === "cull" && c[2] === true), "authored kernels need the pick-data layout");
  const first = calls.length;
  bundle.instancedMeshes[0].depthWrite = false;
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  assert.ok(calls.length > first, "instanced variant changes invalidate preparation at the same mesh count");
});

test("preparation specializes zero slots only for unretained uncut meshes", () => {
  const zeroSlots: unknown[] = [];
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline: () => null,
    getObjectSelenaPipeline: () => null,
    getPBRPipeline: () => ({}),
    getShadowPipeline: () => ({}),
    pbrVariant: (_ps: unknown, _gr: unknown, _dev: unknown, _material: unknown, zeroSlot: unknown) => { zeroSlots.push(zeroSlot); return false; },
    sceneAffineDeterminant: () => 1,
    sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: (_object: unknown, _material: unknown, depth: unknown) => depth,
    sceneOverlayDepthState: (_object: unknown, depth: unknown) => depth,
    scenePBRObjectBlendPass: () => "opaque",
    webGPUObjectIsSkinned: () => false,
    webGPUCutawayHasSlot: object => Boolean(object && (object.retainedGeometry || object.cut)),
    pipelineGuard: { pending: 0 },
  });
  const state = { initialPipelinesPrepared: false, preparedPipelineKey: "", pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: false }, gpuRes: {}, meshState: {}, telemetryState: {} };
  const bundle = { materials: [{}], lights: [], instancedMeshes: [], waterSystems: [] };
  const prepared = { signature: "slots", materialsHash: "materials", shadowPassHash: "shadow", pipelineVariantHash: "opaque-ccw", pbrPasses: { opaque: [
    { materialIndex: 0 },
    { materialIndex: 0, retainedGeometry: {} },
    { materialIndex: 0, cut: true },
  ], alpha: [], additive: [] } };
  api.prepareBundlePipelines(state, {}, bundle, prepared, [], false);
  assert.deepEqual(zeroSlots, [true, false, false]);
});

test("generic PBR guarded shaders specialize and cache Selena surface variants", () => {
  const modules: { code: string }[] = [];
  const api = loadSection("  function wgpuPBRHardPair(", "  function wgpuActivePBRTarget(", {
    WGSL_PBR_FRAGMENT: "PBR_BASE const gosxHardCascadePair: bool = false; const gosxUseRectArea: bool = true;",
  });
  const genericFragment = {};
  const detailFragment = {};
  const pipeState: any = {
    pbrShadowsActive: true,
    selenaSurfaces: { hardCascadePair: true, noRectLights: true },
    _nrP: false,
    _lpS: "LEAN_SENTINEL const gosxHardCascadePair: bool = false; const gosxUseRectArea: bool = true;",
    detailResources: { fragment: detailFragment },
    pbrFragmentModule: genericFragment,
  };
  const device = { createShaderModule: ({ code }: { code: string }) => { const module = { code }; modules.push(module); return module; } };
  const fullKey = api.pbrKeyPrefix(pipeState, false);
  const leanKey = api.pbrKeyPrefix(pipeState, false, true);
  const full = api.pbrFragment(pipeState, device, false);
  const lean = api.pbrFragment(pipeState, device, false, true);
  assert.notEqual(fullKey, leanKey);
  assert.notEqual(full, lean);
  assert.match(full.code, /gosxHardCascadePair: bool = true;/);
  assert.match(full.code, /gosxUseRectArea: bool = false;/);
  assert.match(lean.code, /LEAN_SENTINEL/);
  assert.match(lean.code, /gosxHardCascadePair: bool = true;/);
  assert.match(lean.code, /gosxUseRectArea: bool = false;/);
  assert.equal(api.pbrFragment(pipeState, device, false), full);
  assert.equal(api.pbrFragment(pipeState, device, false, true), lean);
  assert.equal(modules.length, 2);

  const genericKey = api.pbrKeyPrefix({ pbrShadowsActive: true, _nrP: false }, false);
  for (const surfaces of [
    { hardCascadePair: true, noRectLights: false },
    { hardCascadePair: false, noRectLights: true },
  ]) {
    pipeState.selenaSurfaces = surfaces;
    assert.equal(api.pbrFragment(pipeState, device, false), genericFragment);
    assert.equal(api.pbrKeyPrefix(pipeState, false), genericKey);
  }

  pipeState.selenaSurfaces = { hardCascadePair: true, noRectLights: true };
  pipeState._nrP = true;
  assert.equal(api.pbrFragment(pipeState, device, false), lean);
  const noRectKey = api.pbrKeyPrefix(pipeState, false);
  const genericNoRectKey = api.pbrKeyPrefix({ pbrShadowsActive: true, _nrP: true }, false);
  assert.notEqual(noRectKey, genericNoRectKey);
  assert.equal(api.pbrFragment(pipeState, device, true), detailFragment);
  assert.equal(api.pbrFragment(pipeState, device, true, true), detailFragment);

  pipeState._nrP = false;
  assert.equal(api.pbrFragment(pipeState, device, false), full);
  assert.equal(api.pbrFragment(pipeState, device, false, true), lean);
  assert.equal(api.pbrKeyPrefix(pipeState, false), fullKey);
  assert.equal(api.pbrKeyPrefix(pipeState, false, true), leanKey);
  assert.equal(modules.length, 2);
});

test("fake async pipeline compilation settles and rejects in a microtask", async () => {
  const { makeFakeGPUDevice, makeFakeGPUDeviceForPoints } = require("./runtime-test-harness.ts");
  const fake = makeFakeGPUDevice();
  let compiled = false;
  fake.device.createComputePipeline = () => { compiled = true; return {}; };
  const pending = fake.device.createComputePipelineAsync({});
  assert.ok(pending instanceof Promise); assert.equal(compiled, false);
  await pending; assert.equal(compiled, true);
  fake.device.createComputePipeline = () => { throw new Error("invalid compute"); };
  await assert.rejects(fake.device.createComputePipelineAsync({}), /invalid compute/);
  const points = makeFakeGPUDeviceForPoints();
  points.device.createRenderPipeline = () => { throw new Error("invalid render"); };
  await assert.rejects(points.device.createRenderPipelineAsync({ label: "gosx-pbr-opaque" }), /invalid render/);
});

test("skin cache keys absent optional streams by null and only materializes defaults on misses", () => {
  const packed: any[][] = [];
  const writes: unknown[][] = [];
  const defaults: string[] = [];
  const makeState = () => ({ pointsEntryGPUBuffers: new Set() });
  const api = loadSection("  function webGPUElioSkinVertexBuffer", "  function webGPUElioEnsureOutputBuffer", {
    GPUBufferUsage: { STORAGE: 1, COPY_DST: 2 },
    webGPUDirectAttribute: (obj: any, key: string, count: number, tuple: number) => {
      const data = obj.vertices[key];
      return data && data.length === count * tuple ? data : null;
    },
    webGPUDefaultAttributeData: (_state: unknown, _obj: unknown, key: string, count: number, tuple: number, values: number[]) => {
      defaults.push(key);
      const data = new Float32Array(count * tuple);
      for (let i = 0; i < count; i++) data.set(values, i * tuple);
      return data.subarray(0);
    },
    wgpuSameItems: (a: unknown[], b: unknown[]) => a.length === b.length && a.every((item, i) => item === b[i]),
    wgpuPackElioSkinVertices: (key: any[]) => { packed.push(key); return new Uint8Array(64 * 72); },
    wgpuTrackedBufferSize: (buffer: { size: number }) => buffer.size,
    wgpuCreateTrackedBuffer: (state: ReturnType<typeof makeState>, _device: unknown, _usage: number, size: number) => {
      const buffer = { size, destroy() {} };
      state.pointsEntryGPUBuffers.add(buffer);
      return buffer;
    },
  });
  const device = { queue: { writeBuffer: (buffer: unknown, _at: number, bytes: Uint8Array) => writes.push([buffer, bytes.byteLength]) } };
  const object: any = { geometryRevision: 1, vertices: {
    positions: new Float32Array(12), joints: new Float32Array(16), weights: new Float32Array(16), uvs: new Float32Array(8),
  } };
  const state = makeState();
  const first = api.webGPUElioSkinVertexBuffer(state, device, object, 4, 64, 3);
  assert.deepEqual(Array.from(packed[0][3]), [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(packed[0][4]), [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);
  assert.equal(object.vertices._gosxWGPUElioSkinVertexData.key[3], null);
  assert.equal(object.vertices._gosxWGPUElioSkinVertexData.key[4], null);
  assert.equal(api.webGPUElioSkinVertexBuffer(state, device, object, 4, 64, 3), first);
  assert.deepEqual(defaults, ["normals", "tangents"], "a hit does not refill missing streams");
  assert.equal(packed.length, 1, "a hit does not repack");
  assert.equal(writes.length, 1, "a hit does not reupload");

  object.vertices.normals = new Float32Array(12);
  api.webGPUElioSkinVertexBuffer(state, device, object, 4, 64, 3);
  assert.deepEqual(defaults, ["normals", "tangents", "tangents"], "adding a stream only defaults the still-missing stream");
  assert.equal(packed.length, 2);
  object.vertices.normals = undefined;
  api.webGPUElioSkinVertexBuffer(state, device, object, 4, 64, 3);
  assert.deepEqual(defaults, ["normals", "tangents", "tangents", "normals", "tangents"]);
  assert.equal(packed.length, 3, "removing a stream invalidates the cache key");

  object.vertices.revision = 2;
  api.webGPUElioSkinVertexBuffer(state, device, object, 4, 64, 3);
  object.geometryRevision = 2;
  api.webGPUElioSkinVertexBuffer(state, device, object, 4, 64, 3);
  assert.equal(packed.length, 5, "vertex and geometry revisions remain part of the key");
  const secondDeviceState = makeState();
  const secondDeviceBuffer = api.webGPUElioSkinVertexBuffer(secondDeviceState, { queue: device.queue }, object, 4, 64, 3);
  assert.notEqual(secondDeviceBuffer, first, "buffers not owned by the current device state are rebuilt");
  assert.equal(packed.length, 6);
  assert.equal(writes.length, 6);
});

test("the skin input buffer is exactly the packed size, so a player whose gear shrinks does not read his normals from the wrong region", () => {
  // The skin kernel takes its vertex count from arrayLength(&verts) and puts the
  // normal and tangent regions at count and 2 * count; the draw reads them at the
  // padded count it packed. A buffer left larger after the count shrank (gear
  // taken off in a substitution) made the two disagree: flat, blocky shading.
  const written = [];
  const packed = [];
  const tracked = new Set();
  const meshState = { pointsEntryGPUBuffers: tracked };
  const stream = (count, tuple) => new Float32Array(count * tuple);
  const vertices = (count) => ({ count, positions: stream(count, 3), joints: stream(count, 4), weights: stream(count, 4), normals: stream(count, 3), tangents: stream(count, 4) });
  const api = loadSection("  function webGPUElioSkinVertexBuffer", "  function webGPUElioEnsureOutputBuffer", {
    GPUBufferUsage: { STORAGE: 1, COPY_DST: 2 },
    webGPUDirectAttribute: (obj, key) => obj.vertices[key],
    webGPUDefaultAttributeData: (_state, obj, key) => obj.vertices[key],
    wgpuSameItems: (a: unknown[], b: unknown[]) => a.length === b.length && a.every((item, i) => item === b[i]),
    wgpuPackElioSkinVertices: (_key, _count, padded, _jointCount, state) => { packed.push([state, written.length]); return new Uint8Array(padded * 72); },
    wgpuTrackedBufferSize: (buffer) => buffer.size,
    wgpuCreateTrackedBuffer: (state, _device, _usage, size) => { const buffer = { size, destroyed: false, destroy() { this.destroyed = true; } }; state.pointsEntryGPUBuffers.add(buffer); return buffer; },
  });
  const device = { queue: { writeBuffer: (buffer, _at, bytes) => written.push([buffer.size, bytes.byteLength]) } };
  const object = { vertices: vertices(100) };
  const first = api.webGPUElioSkinVertexBuffer(meshState, device, object, 100, 128, 5);
  assert.equal(first.size, 128 * 72);
  assert.equal(packed.length, 1);
  assert.equal(packed[0][0], meshState, "meshState is passed as the fifth packer argument");
  assert.equal(packed[0][1], 0, "packing receives meshState before the first queue upload");
  const cached = api.webGPUElioSkinVertexBuffer(meshState, device, object, 100, 128, 5);
  assert.equal(cached, first, "identical inputs reuse the cached buffer");
  assert.equal(packed.length, 1, "cached inputs are not repacked");
  assert.equal(written.length, 1, "cached inputs do not cause a duplicate queue upload");
  const cachedSkinData = object.vertices._gosxWGPUElioSkinVertexData;
  object.vertices.positions[0] = 1;
  object.vertices.revision = ((object.vertices as any).revision ?? 0) + 1;
  const revised = api.webGPUElioSkinVertexBuffer(meshState, device, object, 100, 128, 5);
  assert.equal(revised, first, "in-place vertex edits reuse the buffer when its dimensions are unchanged");
  assert.equal(written.length, 2, "a revision change triggers one full queue upload");
  assert.deepEqual(written.at(-1), [first.size, first.size]);
  assert.notEqual(object.vertices._gosxWGPUElioSkinVertexData, cachedSkinData, "a revision change replaces the cached skin data record");
  const sameRevision = api.webGPUElioSkinVertexBuffer(meshState, device, object, 100, 128, 5);
  assert.equal(sameRevision, first);
  assert.equal(written.length, 2, "the same revision does not upload again");
  object.vertices = Object.assign(vertices(60), { _gosxWGPUElioSkinVertexData: object.vertices._gosxWGPUElioSkinVertexData });
  const smaller = api.webGPUElioSkinVertexBuffer(meshState, device, object, 60, 64, 5);
  assert.equal(smaller.size, 64 * 72, "the buffer is the new packed size, not the old larger one");
  assert.equal(first.destroyed, true, "the larger buffer is released");
  assert.ok(!tracked.has(first));
  assert.deepEqual(written.at(-1), [64 * 72, 64 * 72]);
});

test("prepareBundlePipelines pre-warms points and compute-particle variants and clears warmPipelineKey", () => {
  const calls: Array<unknown[]> = [];
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline: () => null,
    getObjectSelenaPipeline: () => null,
    getPBRPipeline: () => ({}),
    getShadowPipeline: () => ({}),
    getPointsVertexPipeline: (_ps: unknown, _dev: unknown, blend: unknown, dw: unknown) => { calls.push(["points-builtin", blend, dw]); return {}; },
    getPointsPipeline: (_ps: unknown, _dev: unknown, blend: unknown, dw: unknown) => { calls.push(["cp-builtin", blend, dw]); return {}; },
    buildAuthoredParticleOrPointsPipelineAsync: (_ds: unknown, _dev: unknown, _entry: unknown, blend: unknown, dw: unknown, id: unknown, isCP: unknown) => { calls.push([isCP ? "cp-authored" : "points-authored", id, blend, dw]); return null; },
    pbrVariant: () => false,
    sceneNumber: (v: unknown, d: number) => (typeof v === "number" ? v : d),
    sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: (_o: unknown, _m: unknown, depth: unknown) => depth,
    sceneOverlayDepthState: (_o: unknown, depth: unknown) => depth,
    scenePBRObjectBlendPass: () => "opaque",
    webGPUObjectIsSkinned: () => false,
    webGPUCutawayHasSlot: object => Boolean(object && (object.retainedGeometry || object.cut)),
    wgpuShadowCaster: () => false,
  });
  const s = {
    initialPipelinesPrepared: false,
    preparedPipelineKey: "",
    warmPipelineKey: "stale",
    pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: false },
    drawState: { pointsAuthoredLayerFailed: new Map<string, boolean>() },
    gpuRes: {},
    meshState: {},
    telemetryState: {},
  };
  const bundle = {
    materials: [],
    lights: [],
    instancedMeshes: [],
    waterSystems: [],
    points: [
      { id: "stars", count: 100, blendMode: "additive", depthWrite: false, customVertexWGSL: "v", customFragmentWGSL: "f" },
      { id: "dust", count: 50, blendMode: "alpha", depthWrite: false },
    ],
    computeParticles: [
      { id: "cp-0", count: 64, material: { blendMode: "additive" }, renderVertexWGSL: "rv", renderFragmentWGSL: "rf" },
    ],
  };
  const prepared = { signature: "s1", materialsHash: "m1", shadowPassHash: "sh1", pipelineVariantHash: "v1", pbrPasses: { opaque: [], alpha: [], additive: [], overlay: [] } };
  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.equal(s.warmPipelineKey, "");
  assert.deepEqual(calls, [
    ["points-authored", "stars", "additive", false],
    ["points-builtin", "additive", false],
    ["points-builtin", "alpha", false],
    ["cp-authored", "cp-0", "additive", false],
    ["cp-builtin", "additive", false],
  ]);
  const countAfterFirst = calls.length;
  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.equal(calls.length, countAfterFirst, "repeat calls hit preparedPipelineKey cache");
});

test("buildAuthoredParticleOrPointsPipelineAsync reuses one shader module when vertex and fragment WGSL match", async () => {
  const createdModules: Array<{ label: string }> = [];
  const modHelper = loadSection("  function wgpuAuthoredShaderModules", "  function wgpuPointBlendMode", {
    renderTruth: () => ({ captureShaderInfo() {} }),
  });
  const api = loadSection("  function wgpuAuthoredSource", "  function ensurePointsAuthoredUserUniformBuffer", {
    renderTruth: () => ({ captureShaderInfo() {} }),
    wgpuAuthoredShaderModules: modHelper.wgpuAuthoredShaderModules,
    sceneReportPipelineFailure: () => {},
    sceneShaderModuleError: async () => null,
    wgpuBlendState: () => undefined,
    WGPU_POINTS_INSTANCE_VERTEX_LAYOUT: [],
  });
  const drawState = {
    pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1 },
    pointsAuthoredPipelineCache: new Map<string, unknown>(),
    pointsAuthoredLayerFailed: new Map<string, boolean>(),
    pointsAuthoredVertexPipelineLayout: {},
    pointsAuthoredStoragePipelineLayout: {},
    deviceStillActive: () => true,
  };
  const pipelineDescs: Array<{ vertex: { module: unknown }; fragment: { module: unknown } }> = [];
  const device = {
    createShaderModule: (desc: { label: string }) => { const m = { label: desc.label }; createdModules.push(m); return m; },
    createRenderPipelineAsync: async (desc: { vertex: { module: unknown }; fragment: { module: unknown } }) => {
      pipelineDescs.push(desc);
      return {};
    },
  };
  const combined = "@vertex fn vertexMain() {} @fragment fn fragmentMain() {}";
  api.buildAuthoredPointsVertexPipelineAsync(drawState, device, { customVertexWGSL: combined, customFragmentWGSL: combined }, "additive", false, "layer-a");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(createdModules.length, 1, "identical WGSL creates one shader module instead of two");
  assert.equal(pipelineDescs.length, 1, "authored pipeline compilation runs once");
  assert.equal(pipelineDescs[0].vertex.module, createdModules[0], "vertex stage references the single shared shader module");
  assert.equal(pipelineDescs[0].fragment.module, createdModules[0], "fragment stage references the exact same shared shader module");
  assert.equal(drawState.pointsAuthoredLayerFailed.get("layer-a"), undefined, "pipeline build succeeds without fallback");
});

test("empty-to-populated point layer invalidates warmPipelineKey and uses guarded encoder", () => {
  const builtinCalls: Array<[string, boolean]> = [];
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline: () => null,
    getObjectSelenaPipeline: () => null, getPBRPipeline: () => ({}), getShadowPipeline: () => ({}),
    pbrVariant: () => false, sceneAffineDeterminant: () => 1, sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: (_o: unknown, _m: unknown, d: boolean) => d,
    sceneOverlayDepthState: () => ({ depthWrite: false }),
    scenePBRObjectRenderPass: () => "opaque", scenePBRObjectBlendPass: () => "opaque",
    webGPUCutawayHasSlot: object => Boolean(object && (object.retainedGeometry || object.cut)),
    instancedMeshMaterial: () => null, instancedMeshUsesCull: () => false,
    getPBRInstancedPipeline: () => ({}), getPBRInstancedCullPipeline: () => ({}), getShadowInstancedPipeline: () => ({}),
    buildDrawList: () => ({ opaque: [], alpha: [], additive: [], overlay: [] }),
    sceneNumber: (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) ? v : fb),
    buildAuthoredParticleOrPointsPipelineAsync: () => null,
    getPointsVertexPipeline: (_ps: unknown, _dev: unknown, blend: string, dw: boolean) => { builtinCalls.push([blend, dw]); return {}; },
    getPointsPipeline: () => ({}),
    syncComputeParticleSystems: () => {},
    sceneWebGPUWaterAPI: () => null,
    wgpuCreatePostProcessor: () => ({ prepare: () => {} }),
    reportWebGPUFrameError: () => {},
  });
  const encApi = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice");
  const s = {
    pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, _lp: false },
    drawState: { pointsAuthoredLayerFailed: new Map(), computeParticleSystems: new Map() },
    preparedPipelineKey: "",
    warmPipelineKey: "",
    telemetryState: { presentationFormat: "bgra8unorm" },
  };
  const prepared = { pipelineVariantHash: "pv", materialsHash: "mh", shadowPassHash: "sh", pbrPasses: { opaque: [], alpha: [], additive: [], overlay: [] } };
  const layer = { id: "stars", count: 0, blendMode: "additive", depthWrite: false };
  const bundle = { objects: [], materials: [], lights: [], points: [layer], computeParticles: [] };

  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.deepEqual(builtinCalls, [], "zero-count point layer skips pipeline preparation");
  const emptyKey = s.preparedPipelineKey;
  s.warmPipelineKey = emptyKey;

  layer.count = 1;
  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.notEqual(s.preparedPipelineKey, emptyKey, "populating a zero-count point layer changes preparedPipelineKey");
  assert.equal(s.warmPipelineKey, "", "populating a zero-count point layer clears warmPipelineKey");
  assert.deepEqual(builtinCalls, [["additive", false]], "populated point layer triggers pipeline preparation");

  const h = encoderFixture();
  h.guard.framePipelinesReady = Boolean(s.warmPipelineKey && s.warmPipelineKey === s.preparedPipelineKey);
  const tracked = encApi.wgpuTrackFrameEncoder(h.encoder, h.guard);
  assert.notEqual(tracked, h.encoder, "unwarmed transition uses guarded encoder rather than raw native encoder");
});

test("wgpuTrackInFlight and wgpuTrimTransientTargets pace GPU submits and free idle VRAM", async () => {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts") as { readSceneRendererBackendSrc: (b: string) => string };
  const webgpuSrc = readSceneRendererBackendSrc("webgpu");
  const start = webgpuSrc.indexOf("  function wgpuTrackInFlight");
  const endMarker = webgpuSrc.indexOf("  function wgpuSetLifecycle", start);
  const end = webgpuSrc.indexOf("\n", endMarker);
  assert.ok(start >= 0 && end > start, "expected WebGPU pacing helpers in renderer source");
  const destroyed: string[] = [];
  let postTrimmed = 0, specDisposed = 0;
  const code = ts.transpileModule(webgpuSrc.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let now = 1_000;
  class FakeDate extends Date {
    static now(): number { return now; }
  }
  const ctx = vm.createContext({
    Date: FakeDate,
    Math,
    Promise,
    wgpuSafeDispose: (fn: () => void) => { try { fn(); } catch (_e) {} },
    destroyRendererGPUResource: (r: { destroy?: () => void } | null) => { if (r && r.destroy) r.destroy(); },
    sceneWebGPUWaterAPI: () => ({ setLifecycle: () => "water-ok" }),
  });
  vm.runInContext(code, ctx);
  const api = ctx as unknown as {
    wgpuTrackInFlight: (t: Record<string, unknown>, d: Record<string, unknown>) => void;
    wgpuSetLifecycle: (s: Record<string, unknown>, st: Record<string, unknown>) => unknown;
  };
  const telemetry = { webGPUFrameProof: {} as {
    inFlight?: number;
    inFlightAt?: number;
    queueCompletionMS?: number;
    queueCompletions?: number;
    queueTotalMS?: number;
    slowCompletions?: number;
    submissionGaps?: number;
  } };
  const queued: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const queue = { onSubmittedWorkDone: () => new Promise<void>((resolve, reject) => { queued.push({ resolve, reject }); }) };
  api.wgpuTrackInFlight(telemetry, { queue });
  assert.equal(telemetry.webGPUFrameProof.inFlight, 1);
  assert.equal(telemetry.webGPUFrameProof.submissionGaps, undefined, "the first submission has no previous timestamp to gap against");
  now += 26;
  queued[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(telemetry.webGPUFrameProof.inFlight, 0);
  assert.equal(typeof telemetry.webGPUFrameProof.queueCompletionMS, "number");
  assert.ok(Number.isFinite(telemetry.webGPUFrameProof.queueCompletionMS) && telemetry.webGPUFrameProof.queueCompletionMS! >= 0);
  assert.equal(telemetry.webGPUFrameProof.queueCompletions, 1, "a successful queue completion is counted once");
  assert.equal(telemetry.webGPUFrameProof.queueTotalMS, telemetry.webGPUFrameProof.queueCompletionMS);
  assert.equal(telemetry.webGPUFrameProof.slowCompletions, 1, "completion times over 25 ms are slow");

  telemetry.webGPUFrameProof.inFlightAt = now - 26;
  api.wgpuTrackInFlight(telemetry, { queue });
  assert.equal(telemetry.webGPUFrameProof.submissionGaps, 1, "a later submission records a gap over 25 ms");
  queued[1].reject(new Error("queue work failed"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(telemetry.webGPUFrameProof.inFlight, 0, "rejected queue work still releases in-flight accounting");
  assert.equal(telemetry.webGPUFrameProof.queueCompletions, 1, "rejected queue work is not a completion");
  assert.equal(telemetry.webGPUFrameProof.slowCompletions, 1, "rejected queue work is not a slow completion");

  now += 10;
  api.wgpuTrackInFlight(telemetry, { queue });
  now += 10;
  queued[2].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(telemetry.webGPUFrameProof.inFlight, 0);
  assert.equal(telemetry.webGPUFrameProof.queueCompletions, 2, "successful completions accumulate");
  assert.equal(telemetry.webGPUFrameProof.slowCompletions, 1, "completions of 25 ms or less are not slow");
  assert.equal(telemetry.webGPUFrameProof.queueCompletionMS, 10);
  assert.equal(telemetry.webGPUFrameProof.queueTotalMS, 36);
  assert.equal(telemetry.webGPUFrameProof.submissionGaps, 1, "a gap of 25 ms or less is not counted");

  api.wgpuTrackInFlight(telemetry, { queue });
  now += 25;
  queued[3].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(telemetry.webGPUFrameProof.inFlight, 0);
  assert.equal(telemetry.webGPUFrameProof.queueCompletions, 3);
  assert.equal(telemetry.webGPUFrameProof.slowCompletions, 1, "a completion of exactly 25 ms is not slow");
  assert.equal(telemetry.webGPUFrameProof.queueCompletionMS, 25);
  assert.equal(telemetry.webGPUFrameProof.queueTotalMS, 61);

  const resumeQueueCallbacks: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const resumeQueue = { onSubmittedWorkDone: () => new Promise<void>((resolve, reject) => { resumeQueueCallbacks.push({ resolve, reject }); }) };
  let resumeCalls = 0;
  let observedFlight: number | undefined;
  let observedCleared: unknown;
  const resumeTelemetry: any = { webGPUFrameProof: {}, capacityResume: () => {
    resumeCalls++;
    observedFlight = resumeTelemetry.webGPUFrameProof.inFlight;
    observedCleared = resumeTelemetry.capacityResume;
  } };
  api.wgpuTrackInFlight(resumeTelemetry, { queue: resumeQueue });
  api.wgpuTrackInFlight(resumeTelemetry, { queue: resumeQueue });
  resumeQueueCallbacks[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(resumeCalls, 1, "a successful release invokes the one-shot resume exactly once");
  assert.equal(observedFlight, 1, "resume runs after in-flight accounting is decremented");
  assert.equal(observedCleared, null, "the one-shot resume is cleared before it runs");
  assert.equal(resumeTelemetry.webGPUFrameProof.inFlight, 1);
  resumeQueueCallbacks[1].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(resumeCalls, 1, "a second completion does not invoke the one-shot resume again");

  let rejectedResumeCalls = 0;
  const rejectedTelemetry: any = { webGPUFrameProof: {}, capacityResume: () => { rejectedResumeCalls++; } };
  api.wgpuTrackInFlight(rejectedTelemetry, { queue: resumeQueue });
  resumeQueueCallbacks[2].reject(new Error("queue rejected"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(rejectedResumeCalls, 0, "a rejected completion never resumes frame production");

  let disposedResumeCalls = 0;
  const disposedTelemetry: any = { webGPUFrameProof: {}, rendererResourcesDisposed: false, capacityResume: () => { disposedResumeCalls++; } };
  api.wgpuTrackInFlight(disposedTelemetry, { queue: resumeQueue });
  disposedTelemetry.rendererResourcesDisposed = true;
  resumeQueueCallbacks[3].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(disposedResumeCalls, 0, "a disposed continuation is not invoked");

  const mkTex = (name: string) => ({ destroy: () => { destroyed.push(name); } });
  const ps: Record<string, unknown> = {
    mainDepthTexture: mkTex("depth"), mainDepthView: {}, mainDepthWidth: 800, mainDepthHeight: 600,
    mainMSAATexture: mkTex("msaa"), mainMSAAView: {}, mainMSAAWidth: 800, mainMSAAHeight: 600,
    nrT: mkTex("nrT"), nrV: {}, nrD: mkTex("nrD"), nrDV: {}, nrW: 800, nrH: 600, sssT: mkTex("sssT"), sssV: {},
  };
  const state = {
    telemetryState: { rendererResourcesDisposed: false },
    pipeState: ps,
    postProcessor: { trimTargets: () => { postTrimmed++; } },
    specularTarget: { dispose: () => { specDisposed++; } },
    waterState: {},
  };
  assert.equal(api.wgpuSetLifecycle(state, { active: false, trim: true }), "water-ok");
  assert.equal(postTrimmed, 1);
  assert.equal(specDisposed, 1);
  assert.deepEqual(destroyed, ["depth", "msaa", "nrT", "nrD", "sssT"]);
  assert.equal(ps.mainDepthWidth, 0);
  assert.equal(ps.mainMSAATexture, null);
  assert.equal(ps.nrW, 0);
});

test("mount.ts keeps paused scenes silent on hub-event/css and paces passive renders under maxFrameRate", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const mountSrc = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/mount.ts"), "utf8");
  assert.match(mountSrc, /const passiveScheduled = scheduledRender && animation\.wants && \(lastRenderReason === "hub-event" \|\| lastRenderReason === "hub-motion" \|\| lastRenderReason === "css"\);/);
  assert.match(mountSrc, /if \(scheduledRender && !passiveScheduled\) \{ if \(typeof now === "number"\) lastAnimationFrameAt = now; renderFrame\(now, lastRenderReason \|\| "refresh"\); return; \}/);
  assert.match(mountSrc, /if \(!animationPaused\) scheduleRender\(reason \|\| "css"\);/);
  assert.match(mountSrc, /if \(\(cameraChanged \|\| modelChanged \|\| liveChanged\) && !animationPaused\) \{/);
});

test("sceneWebGPUInFlightBusy throttles proven WebGPU submissions and recovers stale work", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  let now = 2_000;
  const mountSrc = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/mount.ts"), "utf8");
  assert.ok(mountSrc.includes('animation.reason === "frame-hook" && sceneWebGPUInFlightBusy(renderer)) { renderHandle = -1; scheduleNextAnimationFrame(); return; }'), "the eager frame hook should preserve the pending retry at the normal queue bound");
  const start = mountSrc.indexOf("function sceneWebGPUInFlightBusy(");
  assert.notEqual(start, -1, "mount.ts should define sceneWebGPUInFlightBusy");
  const section = mountSrc.slice(start);
  const compiled = ts.transpileModule(section, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
  }).outputText;
  class FakeDate extends Date {
    static now(): number { return now; }
  }
  const context: Record<string, unknown> = { Date: FakeDate };
  vm.runInNewContext(compiled, context);
  const isBusy = context.sceneWebGPUInFlightBusy as (renderer: unknown, limit?: number) => boolean;
  assert.equal(typeof isBusy, "function");

  const renderer = (inFlight: number, age: number, recordBackpressure?: () => void) => ({ getFrameProgress: () => ({ inFlight, inFlightAt: now - age }), recordBackpressure });

  let backpressureTicks = 0;
  const busyProof = renderer(2, 1_499, () => { backpressureTicks++; });
  assert.equal(isBusy(busyProof), true, "two in-flight submissions are blocked before 1,500 ms");
  assert.equal(backpressureTicks, 1, "a busy proof records one backpressure tick");
  assert.equal(isBusy(busyProof), true);
  assert.equal(backpressureTicks, 2, "each busy tick records exactly once");
  assert.equal(isBusy(renderer(1, 0, () => { backpressureTicks++; })), false, "one in-flight submission is allowed");
  assert.equal(isBusy({}), false, "an absent in-flight proof is allowed");
  assert.equal(isBusy(renderer(2, 1_500, () => { backpressureTicks++; })), false, "stale work allows recovery at 1,500 ms");
  assert.equal(backpressureTicks, 2, "stale and non-busy proofs do not record backpressure");
  assert.equal(isBusy(renderer(2, 10), 3), false, "two submissions are allowed with a limit of three");
  assert.equal(isBusy(renderer(3, 10), 3), true, "three submissions are blocked with a limit of three");
  assert.equal(isBusy(renderer(6, 10), 3), true, "work above the limit is blocked");
  assert.equal(isBusy(renderer(3, 1_500), 3), false, "stale work allows recovery with a limit of three");
  assert.equal(backpressureTicks, 2, "non-callback proofs leave backpressure unchanged");

  const capacity = context.sceneRequestFrameCapacity as (r: unknown, clock: () => number, current: () => boolean, render: () => void, budgetMS?: number) => void;
  const capacityBudget = context.sceneCapacityBudgetMS as (deltaMS: number) => number;
  assert.equal(typeof capacity, "function", "mount.ts exposes the bounded frame-capacity resume");
  assert.equal(typeof capacityBudget, "function", "mount.ts exposes a refresh-rate-aware frame budget");
  assert.equal(capacityBudget(1000 / 60), 2, "60Hz retains the inclusive two-millisecond budget");
  assert.ok(Math.abs(capacityBudget(1000 / 100) - 1.8) < 1e-12, "100Hz uses a 1.8ms budget");
  assert.ok(Math.abs(capacityBudget(1000 / 120) - 1.5) < 1e-12, "120Hz uses a 1.5ms budget");
  assert.ok(Math.abs(capacityBudget(1000 / 144) - (1000 / 144) * 0.18) < 1e-12, "144Hz scales its budget");
  assert.ok(Math.abs(capacityBudget(6) - 1.08) < 1e-12, "the six-millisecond interval is eligible");
  assert.equal(capacityBudget(20), 2, "the twenty-millisecond interval is eligible");
  for (const deltaMS of [NaN, Infinity, -Infinity, -1, 0, 5.99, 20.01]) {
    assert.equal(capacityBudget(deltaMS), 0, `invalid or unsupported frame interval ${deltaMS} gets no budget`);
  }
  const capacityCase = (age: number, inFlight: number, current = true, budgetMS = 2) => {
    let release: (() => void) | undefined;
    let rendered = 0;
    let clockMS = now;
    const r = {
      onFrameCapacity: (cb: () => void) => { release = cb; },
      getFrameProgress: () => ({ inFlight, inFlightAt: now }),
    };
    capacity(r, () => clockMS, () => current, () => { rendered++; }, budgetMS);
    assert.equal(typeof release, "function", "capacity wait registers a deterministic release callback");
    clockMS += age;
    release!();
    release!();
    return rendered;
  };
  assert.equal(capacityCase(0, 1), 1, "a fresh release renders once");
  assert.equal(capacityCase(2, 1), 1, "the inclusive two-millisecond bound renders");
  assert.equal(capacityCase(2.01, 1), 0, "a late release is ignored");
  assert.equal(capacityCase(1.79, 1, true, 1.8), 1, "a release under the 1.8ms budget renders");
  assert.equal(capacityCase(1.81, 1, true, 1.8), 0, "a release over the 1.8ms budget is ignored");
  assert.equal(capacityCase(2.01, 1, true, 3), 0, "a budget above two milliseconds cannot extend the hard release bound");
  assert.equal(capacityCase(-1, 1), 0, "a negative age is ignored");
  assert.equal(capacityCase(0, 1, false), 0, "a stale current predicate is ignored");
  assert.equal(capacityCase(0, 2), 0, "remaining at the in-flight limit is ignored");
  let missingRender = 0;
  capacity({}, () => now, () => true, () => { missingRender++; });
  assert.equal(missingRender, 0, "missing frame-capacity API does not render");
});

test("enabling the point atlas prepares the shadowed variant before the first draw", () => {
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    wgpuShadowCaster: (light: { kind: string; castShadow: boolean }) => light.kind !== "point" && light.castShadow,
    wgpuShadowCasterIncludesPoint: (light: { castShadow: boolean }) => light.castShadow,
    getShadowPipeline: () => ({}),
  });
  const pipeState: { targetFormat: string; activeSampleCount: number; pbrShadowsActive?: boolean } =
    { targetFormat: "rgba8unorm", activeSampleCount: 1 };
  const s = { pipeState, warmPipelineKey: "", preparedPipelineKey: "" };
  const bundle = { lights: [{ kind: "point", castShadow: true }], shadowAtlas: false, shadowAtlasMaxPixels: 0 };
  const prepared = { shadowPassHash: "fixed-lights", pbrPasses: {} };
  const prepare = () => api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  prepare();
  assert.equal(s.pipeState.pbrShadowsActive, false);
  s.warmPipelineKey = s.preparedPipelineKey;
  bundle.shadowAtlas = true;
  prepare();
  assert.equal(s.pipeState.pbrShadowsActive, true);
  assert.equal(s.warmPipelineKey, "");
  s.warmPipelineKey = s.preparedPipelineKey;
  bundle.shadowAtlasMaxPixels = 1;
  prepare();
  assert.equal(s.warmPipelineKey, "", "dropping tiles can select an unshadowed pipeline");
});
