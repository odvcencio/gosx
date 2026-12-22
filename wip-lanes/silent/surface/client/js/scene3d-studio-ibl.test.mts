import test from "node:test";
import assert from "node:assert/strict";
import {
  STUDIO_IBL_GENERATE_WGSL,
  STUDIO_IBL_PREFILTER_WGSL,
  STUDIO_IBL_PRESETS,
  createStudioIBLController,
  type StudioIBLEncoder,
  type StudioIBLTextureView,
} from "../runtime/scene3d/studio-ibl-wgpu.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

interface MockTextureDescriptor {
  label: string;
  size: { width: number; height: number; depthOrArrayLayers: number };
  mipLevelCount?: number;
  format: string;
  usage: number;
}

interface MockPassRecord {
  label: string;
  dispatches: Array<[number, number | undefined, number | undefined]>;
  pipelines: number;
  groups: number;
}

function makeMockDevice() {
  const textures: Array<{ descriptor: MockTextureDescriptor; destroyed: number }> = [];
  const buffers: Array<{ label: string; destroyed: number }> = [];
  const bindGroups: Array<{ label?: string }> = [];
  const modules: Array<{ label: string; code: string }> = [];
  const pipelines: Array<{ entryPoint: string }> = [];
  const device = checkGPUBindings({
    queue: {
      writeBuffer(_buffer: unknown, _offset: number, _data: ArrayBufferView): void {},
    },
    createTexture(descriptor: MockTextureDescriptor) {
      const state = { descriptor, destroyed: 0 };
      textures.push(state);
      return {
        createView(_viewDescriptor?: Record<string, unknown>): StudioIBLTextureView {
          return {};
        },
        destroy(): void {
          state.destroyed++;
        },
      };
    },
    createBuffer(descriptor: { label: string; size: number; usage: number }) {
      const state = { label: descriptor.label, destroyed: 0 };
      buffers.push(state);
      return { destroy(): void { state.destroyed++; } };
    },
    createShaderModule(descriptor: { label: string; code: string }) {
      modules.push(descriptor);
      return descriptor;
    },
    createComputePipeline(descriptor: { compute: { entryPoint: string } }) {
      pipelines.push(descriptor.compute);
      return { getBindGroupLayout(_index: number): object { return {}; } };
    },
    createBindGroup(descriptor: { label?: string }) {
      bindGroups.push(descriptor);
      return descriptor;
    },
  });
  return { device, textures, buffers, bindGroups, modules, pipelines };
}

function makeEncoder(): { encoder: StudioIBLEncoder; passes: MockPassRecord[] } {
  const passes: MockPassRecord[] = [];
  const encoder: StudioIBLEncoder = {
    beginComputePass(descriptor = {}) {
      const record: MockPassRecord = {
        label: descriptor.label ?? "",
        dispatches: [],
        pipelines: 0,
        groups: 0,
      };
      passes.push(record);
      return {
        setPipeline(_pipeline: unknown): void { record.pipelines++; },
        setBindGroup(_index: number, _group: unknown): void { record.groups++; },
        dispatchWorkgroups(x: number, y?: number, z?: number): void {
          record.dispatches.push([x, y, z]);
        },
        end(): void {},
      };
    },
  };
  return { encoder, passes };
}

test("studio IBL exposes all eleven named environment presets", () => {
  assert.deepEqual(Object.keys(STUDIO_IBL_PRESETS), [
    "studio", "sunset", "dawn", "midnight", "cyber-neon", "gallery", "product-softbox", "showroom", "dramatic-rim", "golden-hour", "ocean-horizon",
  ]);
  for (const preset of Object.values(STUDIO_IBL_PRESETS)) {
    assert.equal(preset.sky.length, 3);
    assert.equal(preset.horizon.length, 3);
    assert.equal(preset.ground.length, 3);
    assert.ok(preset.intensity > 0);
  }
});

test("analytical generation and GGX WGSL use valid compute entry-point conventions", () => {
  assert.match(STUDIO_IBL_GENERATE_WGSL, /fn studioSoftbox/);
  assert.match(STUDIO_IBL_GENERATE_WGSL, /smoothstep\(halfExtent/);
  assert.match(STUDIO_IBL_GENERATE_WGSL, /cyclorama/);
  assert.match(STUDIO_IBL_GENERATE_WGSL, /case 7u/);
  assert.match(STUDIO_IBL_GENERATE_WGSL, /case 8u/);
  assert.match(STUDIO_IBL_GENERATE_WGSL, /case 9u/);
  assert.match(STUDIO_IBL_PREFILTER_WGSL, /@compute\s+@workgroup_size\(8, 8, 1\)/);
  assert.match(STUDIO_IBL_GENERATE_WGSL, /texture_storage_2d_array<rgba16float, write>/);
  assert.match(STUDIO_IBL_PREFILTER_WGSL, /fn ggxDirection/);
  assert.match(STUDIO_IBL_PREFILTER_WGSL, /fn diffuseColor/);
  for (const shader of [STUDIO_IBL_GENERATE_WGSL, STUDIO_IBL_PREFILTER_WGSL]) {
    assert.doesNotMatch(shader, /\b(?:target|meta|ref|filter|sample)\b/);
  }
});

test("compute encoding records the radiance pass and every prefilter mip dispatch", () => {
  const { device } = makeMockDevice();
  const { encoder, passes } = makeEncoder();
  const controller = createStudioIBLController(device, { size: 32, mipLevels: 4, sampleCount: 8 });

  controller.generate(encoder);

  assert.equal(passes.length, 5);
  assert.equal(passes[0]?.label, "studio-ibl-generate-pass");
  assert.equal(passes[0]?.dispatches[0]?.[2], 6);
  assert.deepEqual(passes.slice(1).map((pass) => pass.label), [
    "studio-ibl-prefilter-mip-0",
    "studio-ibl-prefilter-mip-1",
    "studio-ibl-prefilter-mip-2",
    "studio-ibl-prefilter-mip-3",
  ]);
  assert.deepEqual(passes.slice(1).map((pass) => pass.dispatches[0]?.[0]), [4, 2, 1, 1]);
  assert.ok(passes.every((pass) => pass.pipelines === 1 && pass.groups === 1));
  controller.dispose();
});

test("every preset can be selected and encoded without rebuilding the controller", () => {
  const { device, modules, pipelines, bindGroups } = makeMockDevice();
  const { encoder, passes } = makeEncoder();
  const controller = createStudioIBLController(device, { size: 16, mipLevels: 2 });
  const names = ["studio", "sunset", "dawn", "midnight", "cyber-neon", "gallery", "product-softbox", "showroom", "dramatic-rim", "golden-hour"] as const;

  for (const name of names) {
    controller.generate(encoder, name);
    assert.equal(controller.preset(), name);
  }

  assert.equal(passes.length, names.length * 3);
  assert.equal(modules.length, 2);
  assert.deepEqual(pipelines.map((pipeline) => pipeline.entryPoint), ["generateStudioCube", "prefilterStudioCube"]);
  assert.equal(bindGroups.length, names.length * 3);
  assert.notEqual(controller.cubemapView(), controller.prefilteredView());
  assert.notEqual(controller.irradianceView(), controller.prefilteredView());
  controller.dispose();
});

test("controller disposal is idempotent and releases generated GPU resources once", () => {
  const { device, textures, buffers } = makeMockDevice();
  const { encoder } = makeEncoder();
  const controller = createStudioIBLController(device, { size: 8, mipLevels: 2 });

  controller.generate(encoder, "sunset");
  controller.dispose();
  controller.dispose();

  assert.equal(textures.length, 3);
  assert.ok(textures.every((texture) => texture.destroyed === 1));
  assert.equal(buffers.length, 3);
  assert.ok(buffers.every((buffer) => buffer.destroyed === 1));
  assert.throws(() => controller.generate(encoder), /disposed/);
});
