import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const globals: any = vm.createContext({
  GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { COMPUTE: 4, FRAGMENT: 2, VERTEX: 1 },
  Float32Array, Uint32Array, Uint16Array, Uint8Array, Int32Array, ArrayBuffer, DataView, Math, Map, Set, Object, Array, Number, Boolean, String, Promise, Error, RangeError, WeakMap, WeakSet,
});
globals.window = globals;
globals.globalThis = globals;
for (const rel of [
  "client/runtime/scene3d/neural-radiance-cache-wgpu.ts",
  "client/runtime/scene3d/gi-wgpu.ts",
  "client/runtime/scene3d/volumetrics-wgpu.ts",
]) {
  vm.runInContext(stripTypeScriptTypes(fs.readFileSync(path.join(repoRoot, rel), "utf8"), { mode: "strip" }), globals, { filename: rel });
}
const cascadesModule = await import("../runtime/scene3d/radiance-cascades-wgpu.mts");

function mockGPU() {
  const state: any = { buffers: [], textures: [], samplers: [], bindGroups: [], passes: [], shaders: [], textureWrites: [] };
  const device: any = checkGPUBindings({
    features: { has: () => false },
    limits: { maxTextureDimension3D: 64 },
    queue: { writeBuffer: () => {}, writeTexture: (...args: any[]) => { state.textureWrites.push(args); }, submit: () => {} },
    createBuffer: (descriptor: any) => {
      const buffer: any = { descriptor, size: descriptor.size, destroyed: false, destroy() { this.destroyed = true; } };
      state.buffers.push(buffer);
      return buffer;
    },
    createTexture: (descriptor: any) => {
      const texture: any = {
        descriptor,
        width: Array.isArray(descriptor.size) ? descriptor.size[0] : descriptor.size.width,
        height: Array.isArray(descriptor.size) ? descriptor.size[1] : descriptor.size.height,
        destroyed: false,
        destroy() { this.destroyed = true; },
        createView: (viewDescriptor: any = {}) => ({ texture, descriptor: viewDescriptor }),
      };
      state.textures.push(texture);
      return texture;
    },
    createSampler: (descriptor: any) => {
      const sampler: any = { descriptor, destroyed: false, destroy() { this.destroyed = true; } };
      state.samplers.push(sampler);
      return sampler;
    },
    createShaderModule: (descriptor: any) => { state.shaders.push(descriptor); return { descriptor }; },
    createBindGroupLayout: (descriptor: any) => ({ descriptor }),
    createPipelineLayout: (descriptor: any) => ({ descriptor }),
    createComputePipeline: (descriptor: any) => ({ descriptor, getBindGroupLayout: () => ({ pipeline: descriptor.label }) }),
    createRenderPipeline: (descriptor: any) => ({ descriptor, getBindGroupLayout: () => ({ pipeline: descriptor.label }) }),
    createBindGroup: (descriptor: any) => {
      const group: any = { descriptor, destroyed: false, destroy() { this.destroyed = true; } };
      state.bindGroups.push(group);
      return group;
    },
  });
  const encoder: any = {
    beginComputePass: (descriptor: any) => {
      const record: any = { descriptor, label: descriptor.label, pipeline: null, bindGroup: null, dispatches: [] };
      state.passes.push(record);
      return {
        setPipeline: (pipeline: any) => { record.pipeline = pipeline; },
        setBindGroup: (_index: number, bindGroup: any) => { record.bindGroup = bindGroup; },
        dispatchWorkgroups: (...groups: number[]) => { record.dispatches.push(groups); },
        end: () => { record.ended = true; },
      };
    },
    beginRenderPass: (descriptor: any) => {
      const record: any = { descriptor, label: descriptor.label };
      state.passes.push(record);
      return { setPipeline: () => {}, setBindGroup: () => {}, draw: () => {}, end: () => { record.ended = true; } };
    },
    finish: () => ({}),
  };
  return { device, encoder, state };
}

test("NRC encodes reservoir and cascade inputs and rejects stale epochs", () => {
  const api = globals.__gosx_scene3d_nrc_api;
  const { device, encoder, state } = mockGPU();
  const nrc = api.createNeuralRadianceCache(device, { hashSize: 256 });
  const reservoirs = device.createBuffer({ label: "reservoirs", size: 4 * 64, usage: globals.GPUBufferUsage.STORAGE });

  assert.equal(nrc.encodeReservoirExchange(encoder, reservoirs, 4, { generation: 1, dirtyEpoch: 7 }), true);
  assert.equal(nrc.encodeReservoirExchange(encoder, reservoirs, 4, { generation: 1, dirtyEpoch: 6 }), false);
  assert.equal(nrc.encodeCascadeInput(encoder, { label: "cascade-view" }, { generation: 1, dirtyEpoch: 8 }), true);
  assert.ok(state.passes.some((pass: any) => pass.label === "nrc-reservoir-exchange-pass"));
  assert.ok(state.passes.some((pass: any) => pass.label === "nrc-cascade-input-pass"));
  assert.equal(nrc.getStats().telemetry.exchangeCount, 4);
  assert.equal(nrc.getStats().telemetry.cascadeInputCount, 1);

  const ownedBuffers = state.buffers.filter((buffer: any) => buffer !== reservoirs);
  nrc.dispose();
  nrc.dispose();
  assert.ok(ownedBuffers.every((buffer: any) => buffer.destroyed));
  assert.equal(nrc.encodeCascadeInput(encoder, {}, { generation: 1, dirtyEpoch: 9 }), false);
});

test("GI hands its live cascade view to NRC without a transport shim", () => {
  const api = globals.__gosx_scene3d_gi_wgpu_api;
  const { device, encoder } = mockGPU();
  const gi = api.createController(device, {
    config: { enabled: true, width: 8, height: 8, ssrEnabled: false, cascades: { enabled: true, cascadeCount: 1 }, ddgi: { enabled: true, gridDims: [1, 1, 1], raysPerProbe: 1 } },
  });
  const handoffs: any[] = [];
  const nrcController = { encodeCascadeInput: (...args: any[]) => { handoffs.push(args); return true; } };
  const externalView = { generation: 12 };
  const bvh = { getBuffers: () => ({}), createBindGroup: () => ({}) };

  assert.equal(gi.update(encoder, { bvh, radianceCascadeView: externalView, radianceGeneration: 12, nrcController }), true);
  assert.equal(handoffs.length, 2);
  assert.equal(handoffs[0][1], gi.rcResolvedView(), "handoff must happen after this frame's RC resolve pass");
  assert.notEqual(handoffs[0][1], externalView);
  assert.equal(handoffs[0][2].generation, 12);
  assert.equal(handoffs[1][1], gi.irradianceAtlasView(), "the frame's DDGI irradiance atlas is handed off too");
  gi.dispose();

  const staleGI = api.createController(device, {
    config: { enabled: true, width: 8, height: 8, ssrEnabled: false, cascades: { enabled: false }, ddgi: { enabled: false } },
  });
  staleGI.update(encoder, { radianceCascadeView: { generation: 11 }, radianceGeneration: 12, nrcController });
  assert.equal(handoffs.length, 2, "a cascade from a stale epoch must not be handed off");
  staleGI.dispose();
});

test("Radiance Cascades disposal destroys textures and sampler idempotently", () => {
  const { device, encoder, state } = mockGPU();
  const controller = cascadesModule.createRadianceCascadesController(device, {
    config: { width: 8, height: 8, cascadeCount: 2 },
  });
  controller.render(encoder, { sourceView: { label: "source" } });
  const textures = [...state.textures];
  const samplers = [...state.samplers];
  const groups = [...state.bindGroups];
  controller.dispose();
  controller.dispose();

  assert.equal(controller.isDisposed(), true);
  assert.ok(textures.every((texture: any) => texture.destroyed));
  assert.ok(samplers.every((sampler: any) => sampler.destroyed));
  assert.ok(groups.every((group: any) => group.destroyed));
});

test("volumetrics generates a cloud transmittance map and uses its white fallback", () => {
  const api = globals.__gosx_scene3d_volumetrics_wgpu_api;
  const { device, encoder, state } = mockGPU();
  const volumetrics = api.createVolumetrics(device, { config: { gridWidth: 8, gridHeight: 8, gridDepth: 8 } });
  const cloudMetadata = {
    enabled: true, coverage: 0.7, shadowStrength: 0.8, density: 0.6,
    uvScale: [0.002, 0.003], uvOffset: [0.1, 0.2], wind: [0.01, -0.02],
  };

  assert.equal(volumetrics.update(encoder, { cloudShadowMetadata: cloudMetadata }), true);
  const generatedView = volumetrics.cloudTransmittanceView();
  assert.deepEqual(Array.from(generatedView.texture.descriptor.size), [256, 256, 1]);
  assert.ok(state.passes.some((pass: any) => pass.label === "gosx-volumetrics-cloud-shadow"));
  const injectionPass = state.passes.find((pass: any) => pass.label === "gosx-volumetrics-inject");
  assert.equal(injectionPass.bindGroup.descriptor.entries[9].resource, generatedView);
  assert.deepEqual(Array.from(volumetrics.aerialPerspectiveLUT()?.cloudShadow?.wind ?? []), cloudMetadata.wind);
  assert.ok(state.textureWrites.some((write: any[]) => write[0].texture.descriptor.label === "gosx-volumetrics-cloud-transmittance-white" && write[1][0] === 0x3c00));

  assert.equal(volumetrics.update(encoder, { cloudShadowMetadata: { ...cloudMetadata, enabled: false } }), true);
  const fallbackView = volumetrics.cloudTransmittanceView();
  assert.notEqual(fallbackView, generatedView);
  assert.deepEqual(Array.from(fallbackView.texture.descriptor.size), [1, 1, 1]);
  const fallbackInjection = state.passes.filter((pass: any) => pass.label === "gosx-volumetrics-inject")[1];
  assert.equal(fallbackInjection.bindGroup.descriptor.entries[9].resource, fallbackView);
  assert.match(api.WGSL_FROXEL_CLOUD_SHADOW_COMPUTE, /textureStore\(cloudOut/);

  const cloudTextures = state.textures.filter((texture: any) => String(texture.descriptor.label).includes("cloud-transmittance"));
  volumetrics.dispose();
  volumetrics.dispose();
  assert.ok(cloudTextures.every((texture: any) => texture.destroyed));
});
