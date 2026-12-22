import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const vsmWindow: any = {};
const vsmContext = vm.createContext({
  window: vsmWindow,
  globalThis: undefined as any,
  GPUBufferUsage: { MAP_READ: 1, COPY_DST: 2, COPY_SRC: 4, STORAGE: 8, UNIFORM: 16 },
  GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x4 },
  GPUShaderStage: { COMPUTE: 1, VERTEX: 2 },
  GPUMapMode: { READ: 1 },
  Float32Array, Uint32Array, Uint8Array, ArrayBuffer, DataView, Math, Map, Set, Object, Array, Number, Boolean, String, Promise, Error, RangeError,
});
vsmContext.globalThis = vsmContext;
vm.runInContext(stripTypeScriptTypes(fs.readFileSync(path.join(repoRoot, 'client/runtime/scene3d/vsm-wgpu.ts'), 'utf8'), { mode: 'strip' }), vsmContext, { filename: 'vsm-wgpu.ts' });
const vsmAPI: any = vsmWindow.__gosx_scene3d_vsm_wgpu_api;

function loadVSM() {
  return vsmAPI;
}

function fakeDevice(): any {
  const buffers: any[] = [];
  const device: any = checkGPUBindings({
    limits: { maxStorageBufferBindingSize: 1024 * 1024, maxBufferSize: 1024 * 1024 },
    features: { has: () => false },
    queue: {
      writeBuffer(buffer: any, offset: number, value: any) {
        const bytes = value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        new Uint8Array(buffer.bytes, offset, bytes.byteLength).set(bytes);
      },
    },
    createBuffer(descriptor: any) {
      const buffer: any = {
        descriptor,
        size: descriptor.size,
        bytes: new ArrayBuffer(descriptor.size),
        destroyed: false,
        mapCalls: 0,
        mapAsync() { this.mapCalls = (this.mapCalls || 0) + 1; return Promise.resolve(); },
        getMappedRange() { return this.bytes; },
        unmap() {},
        destroy() { this.destroyed = true; },
      };
      buffers.push(buffer);
      return buffer;
    },
    createTexture() { return { createView() { return {}; }, destroy() {} }; },
    createSampler() { return {}; },
    createBindGroupLayout(descriptor: any) { return descriptor; },
    createShaderModule(descriptor: any) { return descriptor; },
    createPipelineLayout(descriptor: any) { return descriptor; },
    createComputePipeline(descriptor: any) { return descriptor; },
    createRenderPipeline(descriptor: any) { return descriptor; },
    createBindGroup(descriptor: any) { return descriptor; },
  });
  return { device, buffers };
}

function feedbackEncoder(bitIndex: number): any {
  let markGroup: any = null;
  return {
    clearBuffer(buffer: any, offset: number, size: number) { new Uint8Array(buffer.bytes, offset, size).fill(0); },
    beginComputePass() {
      return {
        setPipeline() {},
        setBindGroup(_index: number, group: any) { markGroup = group; },
        dispatchWorkgroups() {
          const requestBuffer = markGroup.entries.find((entry: any) => entry.binding === 2).resource.buffer;
          const words = new Uint32Array(requestBuffer.bytes);
          words[bitIndex >>> 5] |= 1 << (bitIndex & 31);
        },
        end() {},
      };
    },
    copyBufferToBuffer(source: any, sourceOffset: number, target: any, targetOffset: number, size: number) {
      new Uint8Array(target.bytes, targetOffset, size).set(new Uint8Array(source.bytes, sourceOffset, size));
    },
  };
}

const lights = [{ lightId: 0, mipLevel: 0, viewProj: [
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
] }];
const frameOptions = { physicalPoolSize: 512, virtualPagesPerAxis: 4, maxLights: 1 };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('GPU feedback bit compaction feeds visible pages to the next allocator frame', async () => {
  const api = loadVSM();
  const { device, buffers } = fakeDevice();
  const encoder = feedbackEncoder(15); // page (3, 3), outside the initial center-page fallback
  const first = api.renderVSMFrame({ device, encoder, depthView: {}, width: 8, height: 8, vsmLights: lights, options: frameOptions });
  assert.equal(first.ok, true);
  assert.equal(first.markPagesDispatched, true);
  await tick();
  assert.deepEqual(buffers.filter((buffer: any) => buffer.descriptor.label.includes('request-readback-')).map((buffer: any) => buffer.mapCalls || 0), [1, 0]);
  assert.deepEqual(JSON.parse(JSON.stringify(first.controller.feedbackRequests())), { ready: true, requests: [{ lightId: 0, mip: 0, vx: 3, vy: 3 }] });
  const second = api.renderVSMFrame({ device, encoder, depthView: {}, width: 8, height: 8, vsmLights: lights, options: frameOptions });
  assert.equal(second.ok, true);
  assert.equal(second.allocations, 1);
  assert.equal(second.controller.translateVirtualToPhysical(0, 0.875, 0.875).valid, true);
  api.dispose(device);
});

test('page table uses distinct mip-major planes for identical virtual coordinates', () => {
  const api = loadVSM();
  const allocator = api.createVSMPageAllocator(512, 4);
  allocator.requestPage(0, 0, 1, 2, 1);
  allocator.requestPage(0, 1, 1, 2, 1);
  const packed = allocator.packPageTable(1);
  const perMip = 4 * 4;
  assert.equal(packed.length, 3 * perMip);
  assert.notEqual(packed[2 * 4 + 1], 0);
  assert.notEqual(packed[perMip + 2 * 4 + 1], 0);
  assert.notEqual(packed[2 * 4 + 1], packed[perMip + 2 * 4 + 1]);
});

test('WGSL supports mip-indexed lookup, resident-parent fallback, and overlap blending', () => {
  const api = loadVSM();
  const snippet = api.WGSL_VSM_SAMPLE_SNIPPET || (api.WGSL_VSM_TRANSLATE_WGSL + '\n' + api.WGSL_VSM_FALLBACK_WGSL);
  assert.match(snippet, /vsmComputePageIndexAtMip/);
  assert.match(snippet, /mip \* perMip/);
  assert.match(snippet, /for \(var mip = firstMip; mip < vsm\.pageTableDims\.x/);
  assert.match(snippet, /vsmSampleShadowWithFallback/);
  assert.match(snippet, /smoothstep\(0\.0, 0\.125, edge\)/);
  assert.match(api.getSubgroupMarkShader(), /subgroupBroadcast/);
});

test('dispose(owner) destroys both request readback staging buffers', () => {
  const api = loadVSM();
  const { device, buffers } = fakeDevice();
  const owner = {};
  api.renderVSMFrame({ owner, device, encoder: {}, vsmLights: lights, options: frameOptions, requests: [] });
  const staging = buffers.filter((buffer: any) => buffer.descriptor.label.includes('request-readback-'));
  assert.equal(staging.length, 2);
  api.dispose(owner);
  assert.deepEqual(staging.map((buffer: any) => buffer.destroyed), [true, true]);
});

test('explicit request overrides remain authoritative over GPU feedback', () => {
  const api = loadVSM();
  const { device } = fakeDevice();
  const result = api.renderVSMFrame({
    device,
    encoder: feedbackEncoder(15),
    depthView: {},
    width: 8,
    height: 8,
    vsmLights: lights,
    options: frameOptions,
    requests: [{ lightId: 0, mip: 0, vx: 0, vy: 0 }],
  });
  assert.equal(result.allocations, 1);
  assert.equal(result.controller.allocator().translate(0, 0.875, 0.875).valid, false);
  api.dispose(device);
});
