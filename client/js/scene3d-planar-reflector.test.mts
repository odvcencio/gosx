import test from "node:test";
import assert from "node:assert/strict";
import {
  computeObliqueClipMatrix,
  computePlanarReflectionMatrix,
  createPlanarReflectorController,
  PLANAR_REFLECTOR_COMPOSITE_WGSL,
  TRANSMISSION_DISPERSION_WGSL,
} from "../runtime/scene3d/planar-reflector-wgpu.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

function multiply4(left: ArrayLike<number>, right: ArrayLike<number>): number[] {
  const result = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      for (let index = 0; index < 4; index++) {
        result[column * 4 + row] += left[index * 4 + row]! * right[column * 4 + index]!;
      }
    }
  }
  return result;
}

function transform4(matrix: ArrayLike<number>, point: ArrayLike<number>): number[] {
  const result = new Array<number>(4).fill(0);
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      result[row] += matrix[column * 4 + row]! * point[column]!;
    }
  }
  return result;
}

function close(actual: number, expected: number, epsilon = 1e-9): void {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} differs from ${expected}`);
}

test("reflector WGSL adds grazing Fresnel, contact sharpness, micro-roughness, and radial fade", (): void => {
  assert.match(PLANAR_REFLECTOR_COMPOSITE_WGSL, /fn schlickFresnel/);
  assert.match(PLANAR_REFLECTOR_COMPOSITE_WGSL, /contactSharpness/);
  assert.match(PLANAR_REFLECTOR_COMPOSITE_WGSL, /microRoughness/);
  assert.match(PLANAR_REFLECTOR_COMPOSITE_WGSL, /radialEdgeFade/);
});

test("transmission WGSL uses Cauchy RGB dispersion and Beer-Lambert absorption", (): void => {
  assert.match(TRANSMISSION_DISPERSION_WGSL, /lambdaR/);
  assert.match(TRANSMISSION_DISPERSION_WGSL, /cauchyA/);
  assert.match(TRANSMISSION_DISPERSION_WGSL, /inverseLambdaSquared/);
  assert.match(TRANSMISSION_DISPERSION_WGSL, /exp\(-max\(settings\.absorption/);
  assert.match(TRANSMISSION_DISPERSION_WGSL, /opticalThickness/);
});

test("planar reflection matrix is an involution", (): void => {
  const reflection = computePlanarReflectionMatrix([1, 2, -3], -4.5);
  const twice = multiply4(reflection, reflection);
  for (let index = 0; index < 16; index++) close(twice[index]!, index % 5 === 0 ? 1 : 0);
});

test("points on the reflector plane remain invariant", (): void => {
  const reflection = computePlanarReflectionMatrix([0, 1, 0], -3);
  const point = [2, 3, -7, 1];
  const reflected = transform4(reflection, point);
  for (let index = 0; index < 4; index++) close(reflected[index]!, point[index]!);
});

test("oblique clipping maps its view-space plane to WebGPU near depth", (): void => {
  const oblique = computeObliqueClipMatrix(
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [0, 0, 1, -0.25],
  );
  const clipPoint = transform4(oblique, [0.1, -0.2, 0.25, 1]);
  close(clipPoint[2]!, 0);
  assert.ok(clipPoint[2]! >= -1e-9);
  const pointBehindPlane = transform4(oblique, [0, 0, 0.1, 1]);
  assert.ok(pointBehindPlane[2]! < 0);
});

interface MockTexture {
  destroyCount: number;
  createView(): { readonly texture: MockTexture };
  destroy(): void;
}

function mockDevice(): { device: any; textures: MockTexture[]; buffers: any[]; dispatches: number[][]; draws: number[] } {
  const textures: MockTexture[] = [];
  const buffers: any[] = [];
  const dispatches: number[][] = [];
  const draws: number[] = [];
  const device: any = checkGPUBindings({
    createShaderModule(descriptor: any): any { return { descriptor }; },
    createComputePipeline(_descriptor: any): any { return { getBindGroupLayout: (_index: number): object => ({}) }; },
    createRenderPipeline(_descriptor: any): any { return { getBindGroupLayout: (_index: number): object => ({}) }; },
    createTexture(_descriptor: any): MockTexture {
      const texture: MockTexture = {
        destroyCount: 0,
        createView(): { readonly texture: MockTexture } { return { texture }; },
        destroy(): void { texture.destroyCount++; },
      };
      textures.push(texture);
      return texture;
    },
    createBuffer(_descriptor: any): any {
      const buffer: any = { destroyCount: 0, destroy(): void { buffer.destroyCount++; } };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroup(descriptor: any): any { return descriptor; },
    queue: { writeBuffer(_buffer: any, _offset: number, _data: ArrayBuffer | ArrayBufferView): void {} },
  });
  return { device, textures, buffers, dispatches, draws };
}

test("mock WebGPU encoder records separable blur dispatches", (): void => {
  const mock = mockDevice();
  const controller = createPlanarReflectorController(mock.device);
  const prepared = controller.prepare(17, 9);
  const encoder: any = {
    beginComputePass(_descriptor: any): any {
      return {
        setPipeline(_pipeline: any): void {},
        setBindGroup(_index: number, _group: any): void {},
        dispatchWorkgroups(x: number, y: number, z: number): void { mock.dispatches.push([x, y, z]); },
        end(): void {},
      };
    },
    beginRenderPass(_descriptor: any): any {
      return {
        setPipeline(_pipeline: any): void {},
        setBindGroup(_index: number, _group: any): void {},
        draw(vertexCount: number, _instanceCount: number, _firstVertex: number, _firstInstance: number): void { mock.draws.push(vertexCount); },
        end(): void {},
      };
    },
  };
  const finalView = controller.encodeBlurAndComposite(encoder, {
    roughness: 0.7,
    sceneView: {},
    destinationView: {},
  });
  assert.deepEqual(mock.dispatches, [[3, 2, 1], [3, 2, 1]]);
  assert.deepEqual(mock.draws, [3]);
  assert.notEqual(finalView, prepared.reflectionView);
  assert.equal(mock.textures.length, 3);
  controller.dispose();
  controller.dispose();
  assert.deepEqual(mock.textures.map((texture) => texture.destroyCount), [1, 1, 1]);
  assert.deepEqual(mock.buffers.map((buffer) => buffer.destroyCount), [1, 1, 1]);
});
