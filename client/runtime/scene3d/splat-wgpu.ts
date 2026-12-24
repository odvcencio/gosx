import type { ParsedSplatCloud } from './splat-ply.ts';
import type { SplatCameraUniforms } from './splat-gl.ts';
import {
  selectSplatWGSL,
  cullSplatSortKeysWGSL,
  type SplatShadowMode,
  type SplatShadowOptions,
  type SplatSurfaceMode,
} from './splat-wgsl.ts';
import { checkedSplatRange, packSplatRecords, type SplatPageRange } from './splat-records.ts';
import { SPLAT_SORT_KEYS_WGSL, SPLAT_STREAM_KEYS_WGSL, SPLAT_SORT_KEYS_F16_WGSL, SPLAT_STREAM_KEYS_F16_WGSL, SPLAT_BITONIC_SORT_WGSL, SPLAT_RADIX_HISTOGRAM_WGSL, SPLAT_RADIX_PREFIX_WGSL, SPLAT_RADIX_SCATTER_WGSL, SPLAT_RADIX_SCATTER_SUBGROUP_WGSL } from './splat-sort-wgsl.ts';

export type { SplatShadowMode, SplatShadowOptions };

/** The camera position in the space the view matrix starts from, also when that space is scaled. */
function splatEye(view: ArrayLike<number>): [number, number, number] {
  const [a, b, c, , d, e, f, , g, h, i, , x, y, z] = Array.from(view) as number[];
  const A = e! * i! - f! * h!, B = f! * g! - d! * i!, C = d! * h! - e! * g!;
  const det = a! * A + b! * B + c! * C || 1;
  return [
    -(A * x! + B * y! + C * z!) / det,
    -((c! * h! - b! * i!) * x! + (a! * i! - c! * g!) * y! + (b! * g! - a! * h!) * z!) / det,
    -((b! * f! - c! * e!) * x! + (c! * d! - a! * f!) * y! + (a! * e! - b! * d!) * z!) / det,
  ];
}

export interface SplatShadowResources {
  /** Depth texture view bound at @group(1) @binding(1) for shadow receiving. */
  shadowMapView: any;
  /** Comparison sampler bound at @group(1) @binding(2) for shadow receiving. */
  shadowSampler: any;
  /** 16-float column-major light view-projection matrix. */
  lightViewProj: ArrayLike<number>;
  /** Depth bias applied when comparing shadow map depth (default: 0.002). */
  bias?: number;
  /** Minimum lit multiplier in shadow [0, 1] (default: 0.35). */
  strength?: number;
  /** Alpha cutoff for shadow casting [0, 1] (default: 0.25). */
  alphaCutoff?: number;
  /** Shadow map edge size in texels (default: 1024). */
  mapSize?: number;
}

const usage = (name: string, fallback: number) => (globalThis as any).GPUBufferUsage?.[name] ?? fallback;
const shaderStage = () => (globalThis as any).GPUShaderStage ?? { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };

const groupsCount = (count: number) => Math.ceil(count / 256);


export function supportsSplatFeature(features: { has?: (feature: string) => boolean } | undefined, feature: 'shader-f16' | 'subgroups'): boolean {
  return features?.has?.(feature) === true;
}

export function packSplatRecordsF16(values: Float32Array): Uint32Array {
  const packed = new Uint32Array(Math.ceil(values.length / 2));
  const scratch = new ArrayBuffer(4);
  const float = new Float32Array(scratch);
  const bits = new Uint32Array(scratch);
  const toHalf = (value: number): number => {
    float[0] = value;
    const word = bits[0]!;
    const sign = (word >>> 16) & 0x8000;
    const exponent = (word >>> 23) & 0xff;
    const mantissa = word & 0x7fffff;
    if (exponent === 0xff) return sign | (mantissa ? 0x7e00 : 0x7c00);
    const halfExponent = exponent - 127 + 15;
    if (halfExponent >= 31) return sign | 0x7c00;
    if (halfExponent <= 0) {
      if (halfExponent < -10) return sign;
      const shifted = (mantissa | 0x800000) >>> (1 - halfExponent + 13);
      return sign | (shifted + (((mantissa | 0x800000) >>> (1 - halfExponent + 12)) & 1));
    }
    let rounded = mantissa + 0xfff + ((mantissa >>> 13) & 1);
    let adjustedExponent = halfExponent;
    if (rounded & 0x800000) { rounded = 0; adjustedExponent++; }
    if (adjustedExponent >= 31) return sign | 0x7c00;
    return sign | (adjustedExponent << 10) | (rounded >>> 13);
  };
  for (let i = 0; i < values.length; i += 2) {
    const low = toHalf(values[i]!);
    const high = i + 1 < values.length ? toHalf(values[i + 1]!) : 0;
    packed[i >>> 1] = low | (high << 16);
  }
  return packed;
}

export function packSplatSHDense(src: Float32Array, count: number, available: number, stride: number): Float32Array {
  const packed = new Float32Array(count * stride * 3);
  for (let i = 0; i < count; i++) {
    const source = i * available * 3;
    for (let coefficient = 0; coefficient < stride; coefficient++) {
      const target = (i * stride + coefficient) * 3;
      packed[target] = src[source + coefficient]!;
      packed[target + 1] = src[source + available + coefficient]!;
      packed[target + 2] = src[source + available * 2 + coefficient]!;
    }
  }
  return packed;
}

export interface SplatRelightOptions {
  intrinsicMix?: number;
  sunDirection?: [number, number, number];
  sunColor?: [number, number, number];
  skyTint?: [number, number, number];
  sunIntensity?: number;
  shadowFactor?: number;
}

function computeCullTelemetry(
  cloud: ParsedSplatCloud,
  viewProj: ArrayLike<number>,
  view: ArrayLike<number>,
  focal: ArrayLike<number>,
  viewport: ArrayLike<number>,
  count: number,
  ranges?: readonly SplatPageRange[],
): { visible: number; culled: number; total: number } {
  let visible = 0;
  const test = (index: number) => {
    const p = index * 3;
    const x = cloud.positions[p]!, y = cloud.positions[p + 1]!, z = cloud.positions[p + 2]!;
    const viewZ = Number(view[2]) * x + Number(view[6]) * y + Number(view[10]) * z + Number(view[14]);
    const clipX = Number(viewProj[0]) * x + Number(viewProj[4]) * y + Number(viewProj[8]) * z + Number(viewProj[12]);
    const clipY = Number(viewProj[1]) * x + Number(viewProj[5]) * y + Number(viewProj[9]) * z + Number(viewProj[13]);
    const clipZ = Number(viewProj[2]) * x + Number(viewProj[6]) * y + Number(viewProj[10]) * z + Number(viewProj[14]);
    const clipW = Number(viewProj[3]) * x + Number(viewProj[7]) * y + Number(viewProj[11]) * z + Number(viewProj[15]);
    const s = index * 3;
    const radius = 3 * Math.max(Math.abs(cloud.scales[s]!), Math.abs(cloud.scales[s + 1]!), Math.abs(cloud.scales[s + 2]!));
    const screenRadius = radius * Math.max(focal[0], focal[1]) / Math.max(-viewZ, 1e-5);
    const vp = (row: number) => radius * Math.hypot(Number(viewProj[row]) , Number(viewProj[row + 4]), Number(viewProj[row + 8]));
    const clipRadiusW = vp(3);
    const clipRadiusX = vp(0), clipRadiusY = vp(1), clipRadiusZ = vp(2);
    const extentX = 2 * screenRadius / Math.max(viewport[0], 1);
    const extentY = 2 * screenRadius / Math.max(viewport[1], 1);
    const culled = viewZ - radius >= -0.05 || clipW + clipRadiusW <= 0 ||
      clipZ + clipRadiusZ < 0 || clipZ - clipRadiusZ > clipW + clipRadiusW ||
      Math.abs(clipX) > clipW + clipRadiusX + clipRadiusW + extentX * clipW ||
      Math.abs(clipY) > clipW + clipRadiusY + clipRadiusW + extentY * clipW || screenRadius < 0.5;
    if (!culled) visible++;
  };
  if (ranges) {
    for (const range of ranges) for (let i = range.start; i < range.start + range.count; i++) test(i);
  } else {
    for (let i = 0; i < count; i++) test(i);
  }
  const total = ranges ? ranges.reduce((sum, range) => sum + range.count, 0) : count;
  return { visible, culled: total - visible, total };
}

function clampUnit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

export function createWebGPUSplatPass(
  device: any,
  format: string,
  cloud: ParsedSplatCloud,
  depthFormat?: string,
  slotSize = 0,
  shadowOptions?: SplatShadowOptions,
) {
  const packedF16 = supportsSplatFeature(device.features, 'shader-f16');
  const recordBytes = packedF16 ? 32 : 64;
  const storageLimit = Math.min(device.limits?.maxStorageBufferBindingSize ?? 134217728, device.limits?.maxBufferSize ?? 268435456);
  if (!Number.isSafeInteger(cloud.count) || cloud.count < 0 || cloud.count * recordBytes > storageLimit) {
    throw new RangeError('Splat records exceed the device storage buffer limit');
  }
  if (!Number.isSafeInteger(slotSize) || slotSize < 0 || slotSize > cloud.count || (slotSize && cloud.count % slotSize)) {
    throw new RangeError('Invalid splat page size');
  }
  const slots = slotSize ? cloud.count / slotSize : 0;
  const splatData = new Float32Array((slotSize || cloud.count) * 16);
  if (!slots) packSplatRecords(splatData, cloud);
  const storage = usage('STORAGE', 128), copyDst = usage('COPY_DST', 8), uniform = usage('UNIFORM', 64);
  const makeBuffer = (label: string, bytes: number, flags: number) => device.createBuffer({ label, size: Math.max(16, bytes), usage: flags });
  const splatBuffer = makeBuffer('gaussian-splats', cloud.count * recordBytes, storage | copyDst);
  const uploadRecords = (target: any, start: number, values: Float32Array, count: number): void => {
    const source = values.subarray(0, count * 16);
    if (packedF16) device.queue.writeBuffer(target, start * recordBytes, packSplatRecordsF16(source));
    else device.queue.writeBuffer(target, start * recordBytes, source);
  };
  const pageBuffer = slots ? makeBuffer('gaussian-splat-pages', slots * 8, storage | copyDst) : null;
  const pageTable = new Uint32Array(slots * 2);
  let visible = slots ? 0 : cloud.count, highWater = visible;
  let selectedRanges: SplatPageRange[] | undefined;
  let cullStats = { visible, culled: 0, total: visible };
  const pageSH = slots ? new Float32Array(slotSize * 9) : null;
  // Pack only the authored SH bands, in bounded batches. An SH0 cloud
  // never allocates coefficient staging data.
  let shBuffer: any, shBands = 0;
  function uploadSH(next: ParsedSplatCloud) {
    const src = next.shRest, n = next.count;
    const available = src && n ? Math.floor(src.length / n / 3) : 0;
    let bands = Math.min(3, Math.max(0, next.shBands | 0));
    while (bands && (bands * (bands + 2) > available || n * bands * (bands + 2) * 12 > storageLimit)) bands--;
    const stride = bands * (bands + 2);
    const resized = !shBuffer || bands !== shBands;
    if (resized) {
      shBuffer?.destroy();
      shBuffer = makeBuffer('gaussian-splat-sh-rest', n * stride * 12, storage | copyDst);
    }
    shBands = bands;
    if (src && stride) {
      const chunk = Math.min(n, 16384);
      for (let start = 0; start < n; start += chunk) {
        const count = Math.min(n - start, chunk);
        const staging = packSplatSHDense(src.subarray(start * available * 3, (start + count) * available * 3), count, available, stride);
        device.queue.writeBuffer(shBuffer, start * stride * 12, staging, 0, count * stride * 3);
      }
    }
    return resized;
  }
  if (slots) {
    shBands = 1;
    shBuffer = makeBuffer('gaussian-splat-sh-rest', cloud.count * 36, storage | copyDst);
  } else uploadSH(cloud);
  const cameraBuffer = makeBuffer('gaussian-splat-camera', 176, uniform | copyDst);
  // Only the bitonic network needs power-of-two padding. Radix masks the tail.
  const useRadix = slots > 0 || cloud.count > 4096;
  const paddedCount = useRadix ? cloud.count : Math.max(1, 2 ** Math.ceil(Math.log2(Math.max(1, cloud.count))));
  const keyBuffer = makeBuffer('gaussian-splat-sort-keys', paddedCount * 4, storage);
  const orderBuffer = makeBuffer('gaussian-splat-order', paddedCount * 4, storage | copyDst);
  if (!slots) {
    const orderInitial = new Uint32Array(paddedCount);
    for (let i = 0; i < cloud.count; i++) orderInitial[i] = i;
    device.queue.writeBuffer(orderBuffer, 0, orderInitial);
    uploadRecords(splatBuffer, 0, splatData, cloud.count);
  }

  let shadowMode: SplatShadowMode = shadowOptions?.mode ?? 'off';
  let shadowBias = shadowOptions?.bias !== undefined && Number.isFinite(shadowOptions.bias) ? shadowOptions.bias : 0.002;
  let shadowStrength = clampUnit(shadowOptions?.strength, 0.35);
  let shadowAlphaCutoff = clampUnit(shadowOptions?.alphaCutoff, 0.25);
  let shadowLayout: any = null;
  let shadowParamsBuffer: any = null;
  let shadowGroup: any = null;
  const shadowParamsData = new Float32Array(20);
  const ensureShadowLayout = () => {
    if (!shadowLayout) {
      shadowLayout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: shaderStage().FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: shaderStage().FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: shaderStage().FRAGMENT, sampler: { type: 'comparison' } },
      ] });
    }
    return shadowLayout;
  };
  const writeShadowParams = (resources: SplatShadowResources) => {
    for (let i = 0; i < 16; i++) shadowParamsData[i] = Number(resources.lightViewProj[i] ?? 0);
    shadowParamsData[16] = resources.bias !== undefined && Number.isFinite(resources.bias) ? resources.bias : shadowBias;
    shadowParamsData[17] = clampUnit(resources.strength, shadowStrength);
    shadowParamsData[18] = clampUnit(resources.alphaCutoff, shadowAlphaCutoff);
    const mapSize = resources.mapSize !== undefined && Number.isFinite(resources.mapSize) && resources.mapSize > 0 ? resources.mapSize : 1024;
    shadowParamsData[19] = 1 / mapSize;
    if (!shadowParamsBuffer) shadowParamsBuffer = makeBuffer('gaussian-splat-shadow-params', 80, uniform | copyDst);
    device.queue.writeBuffer(shadowParamsBuffer, 0, shadowParamsData);
  };
  const blend = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } };
  const pipelines = new Map<string, any>();
  const getPipeline = (
    targetFormat: string,
    targetDepth: string | undefined,
    sampleCount: number,
    specular: boolean,
    requestedShadow: SplatShadowMode = 'off',
    alphaCutoff = shadowAlphaCutoff,
    surfaceMode: SplatSurfaceMode = 'gaussian',
  ) => {
    const isCast = requestedShadow === 'cast';
    const isReceive = (requestedShadow === 'receive' || requestedShadow === 'cast-receive') && !!shadowGroup;
    const effectiveShadow: SplatShadowMode = isCast ? 'cast' : isReceive ? requestedShadow : 'off';
    const cutoffKey = isCast ? `|${alphaCutoff}` : '';
    const key = `${targetFormat}|${targetDepth ?? 'none'}|${sampleCount}|${specular ? 1 : 0}|${packedF16 ? 1 : 0}|${surfaceMode}|${effectiveShadow}${cutoffKey}`;
    let pipeline = pipelines.get(key);
    if (!pipeline) {
      const code = selectSplatWGSL({ specular, shadowMode: effectiveShadow, surfaceMode, packedF16 });
      const label = isCast
        ? 'gaussian-splat-shadow-cast-shader'
        : isReceive
          ? (specular ? 'gaussian-splat-shadow-receive-specular-shader' : 'gaussian-splat-shadow-receive-shader')
          : (specular ? 'gaussian-splat-specular-shader' : 'gaussian-splat-shader');
      const module = device.createShaderModule({ label, code });
      if (isCast) {
        pipeline = device.createRenderPipeline({
          label: 'gaussian-splat-shadow-cast-pipeline',
          layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
          vertex: { module, entryPoint: 'vs_shadow' },
          fragment: { module, entryPoint: 'fs_shadow', targets: [], constants: { shadowAlphaCutoff: alphaCutoff } },
          primitive: { topology: 'triangle-strip' },
          multisample: { count: sampleCount },
          depthStencil: { format: targetDepth ?? 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
        });
      } else {
        const targets = surfaceMode === 'surfel'
          ? [{ format: targetFormat, blend }, { format: 'rgba16float' }, { format: 'rgba16float' }, { format: 'rgba16float' }]
          : [{ format: targetFormat, blend }, ...(specular ? [{ format: 'rgba16float', blend }] : [])];
        const bindGroupLayouts = isReceive ? [layout, ensureShadowLayout()] : [layout];
        pipeline = device.createRenderPipeline({
          label: isReceive ? 'gaussian-splat-shadow-receive-pipeline' : 'gaussian-splat-pipeline',
          layout: device.createPipelineLayout({ bindGroupLayouts }),
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets },
          primitive: { topology: 'triangle-strip' },
          multisample: { count: sampleCount },
          ...(surfaceMode === 'surfel'
            ? { depthStencil: { format: targetDepth ?? 'depth32float', depthWriteEnabled: true, depthCompare: 'less' } }
            : targetDepth ? { depthStencil: { format: targetDepth, depthWriteEnabled: false, depthCompare: 'less' } } : {}),
        });
      }
      pipelines.set(key, pipeline);
    }
    return { pipeline, effectiveShadow };
  };
  const layout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: shaderStage().VERTEX, buffer: { type: 'uniform' } },
    { binding: 1, visibility: shaderStage().VERTEX, buffer: { type: 'read-only-storage' } },
    { binding: 2, visibility: shaderStage().VERTEX, buffer: { type: 'read-only-storage' } },
    { binding: 3, visibility: shaderStage().VERTEX, buffer: { type: 'read-only-storage' } },
  ] });
  const bindGroup = (order: any, source = activeSplats) => device.createBindGroup({ layout, entries: [
    { binding: 0, resource: { buffer: cameraBuffer } }, { binding: 1, resource: { buffer: source } },
    { binding: 2, resource: { buffer: order } }, { binding: 3, resource: { buffer: shBuffer } },
  ] });
  let activeSplats = splatBuffer;
  let activeGroup = bindGroup(orderBuffer);
  let external = false;
  let disposed = false;
  const cameraData = new Float32Array(44);
  const cameraDataU32 = new Uint32Array(cameraData.buffer);
  let cameraDataValid = false;
  let sortDirty = true, lastSortedCount = -1, useRelit = false;
  const lastSortKey = new Float32Array(36);
  lastSortKey.fill(Number.NaN);
  const latestCullViewProj = new Float64Array(16);
  const latestCullView = new Float64Array(16);
  const latestCullFocal = new Float64Array(2);
  const latestCullViewport = new Float64Array(2);
  let latestCullInput: { viewProj: Float64Array; view: Float64Array; focal: Float64Array; viewport: Float64Array; count: number; ranges?: SplatPageRange[] } | null = null;

  const visibleCountBuffer = makeBuffer('gaussian-splat-visible-count', 4, storage | copyDst | usage('COPY_SRC', 4));
  let visibleReadbackCursor = 0;
  const visibleReadbacks = Array.from({ length: 2 }, (_, index) => ({
    buffer: makeBuffer(`gaussian-splat-visible-readback-${index}`, 4, usage('MAP_READ', 1) | copyDst),
    pending: false,
    mapping: false,
    total: 0,
  }));
  function pollVisibleReadbacks() {
    for (const slot of visibleReadbacks) {
      if (!slot.pending || slot.mapping || typeof slot.buffer.mapAsync !== 'function') continue;
      slot.mapping = true;
      Promise.resolve(slot.buffer.mapAsync((globalThis as any).GPUMapMode?.READ ?? 1)).then(() => {
        const count = new Uint32Array(slot.buffer.getMappedRange())[0] ?? 0;
        slot.buffer.unmap();
        const visibleCount = Math.min(count, slot.total);
        cullStats = { visible: visibleCount, culled: slot.total - visibleCount, total: slot.total };
      }).catch(() => {}).finally(() => {
        slot.pending = false;
        slot.mapping = false;
      });
    }
  }

  const keyParams = new Float32Array(40);
  const keyWords = new Uint32Array(keyParams.buffer);
  let keyLayout: any;
  let keyParamsBuffer: any, keyPipeline: any, keyGroup: any, sortParamsBuffer: any, sortPipeline: any, sortGroup: any;
  let sortOffsets = new Uint32Array(0);
  // Deformation alternates between a few external buffers. Keep their
  // render and sort groups together and bound retention across replacements.
  const externalGroups = new Map<any, { render: any; keys: any }>();
  let radixScratchKeys: any, radixScratchOrder: any, radixHistogram: any, radixOffsets: any;
  let radixPipelines: any, radixGroups: any[] = [];
  if (device.createComputePipeline && device.createBindGroupLayout) {
    const keyModule = device.createShaderModule({ label: 'gaussian-splat-sort-keys',
      code: cullSplatSortKeysWGSL(slots ? (packedF16 ? SPLAT_STREAM_KEYS_F16_WGSL : SPLAT_STREAM_KEYS_WGSL) : (packedF16 ? SPLAT_SORT_KEYS_F16_WGSL : SPLAT_SORT_KEYS_WGSL)) });
    keyLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      ...(slots ? [{ binding: 4, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }] : []),
      { binding: 5, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
    ] });
    keyPipeline = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [keyLayout] }), compute: { module: keyModule, entryPoint: 'main' } });
    keyParamsBuffer = makeBuffer('gaussian-splat-sort-key-params', 160, uniform | copyDst);
    keyGroup = device.createBindGroup({ layout: keyLayout, entries: [
      { binding: 0, resource: { buffer: keyParamsBuffer } }, { binding: 1, resource: { buffer: activeSplats } },
      { binding: 2, resource: { buffer: keyBuffer } }, { binding: 3, resource: { buffer: orderBuffer } },
      ...(slots ? [{ binding: 4, resource: { buffer: pageBuffer } }] : []),
      { binding: 5, resource: { buffer: visibleCountBuffer } },
    ] });
    if (!useRadix) {
      const sortModule = device.createShaderModule({ label: 'gaussian-splat-bitonic-sort', code: SPLAT_BITONIC_SORT_WGSL });
      const sortLayout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 } },
        { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      ] });
      sortPipeline = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [sortLayout] }), compute: { module: sortModule, entryPoint: 'main' } });
      const steps = Math.log2(paddedCount);
      const stages = steps * (steps + 1) / 2;
      const stride = Math.max(device.limits?.minUniformBufferOffsetAlignment ?? 256, 16);
      const params = new Uint32Array(Math.max(1, stages) * stride / 4);
      sortOffsets = new Uint32Array(stages);
      let index = 0;
      for (let k = 2; k <= paddedCount; k <<= 1) {
        for (let j = k >> 1; j > 0; j >>= 1) {
          const offset = index * stride / 4;
          params[offset] = paddedCount; params[offset+1] = j; params[offset+2] = k;
          sortOffsets[index] = index * stride;
          index++;
        }
      }
      sortParamsBuffer = makeBuffer('gaussian-splat-sort-stage-params', params.byteLength, uniform | copyDst);
      device.queue.writeBuffer(sortParamsBuffer, 0, params);
      sortGroup = device.createBindGroup({ layout: sortLayout, entries: [
        { binding: 0, resource: { buffer: sortParamsBuffer, offset: 0, size: 16 } },
        { binding: 1, resource: { buffer: keyBuffer } }, { binding: 2, resource: { buffer: orderBuffer } },
      ] });
    } else {
      const radixCount = paddedCount;
      const groups = Math.ceil(radixCount / 256);
      radixScratchKeys = makeBuffer('gaussian-splat-radix-scratch-keys', radixCount * 4, storage);
      radixScratchOrder = makeBuffer('gaussian-splat-radix-scratch-order', radixCount * 4, storage);
      radixHistogram = makeBuffer('gaussian-splat-radix-histogram', groups * 256 * 4, storage);
      radixOffsets = makeBuffer('gaussian-splat-radix-offsets', groups * 256 * 4, storage);
      const subgroupScatter = supportsSplatFeature(device.features, 'subgroups') ? SPLAT_RADIX_SCATTER_SUBGROUP_WGSL : SPLAT_RADIX_SCATTER_WGSL;
      const stages = [
        { code: SPLAT_RADIX_HISTOGRAM_WGSL, bindings: [{ binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } }, { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }] },
        { code: SPLAT_RADIX_PREFIX_WGSL, bindings: [{ binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } }, { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }] },
        { code: subgroupScatter, bindings: [{ binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } }, { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 3, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }, { binding: 4, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }, { binding: 5, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }] },
      ];
      radixPipelines = stages.map((stage: { code: string; bindings: any[] }) => {
        const stageLayout = device.createBindGroupLayout({ entries: stage.bindings });
        const module = device.createShaderModule({ label: 'gaussian-splat-radix-sort', code: stage.code });
        return { layout: stageLayout, pipeline: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [stageLayout] }), compute: { module, entryPoint: 'main' } }) };
      });
      for (let shift = 0; shift < 32; shift += 8) {
        const paramsBuffer = makeBuffer('gaussian-splat-radix-params', 16, uniform | copyDst);
        if (!slots) device.queue.writeBuffer(paramsBuffer, 0, new Uint32Array([radixCount, groups, shift, 0]));
        const common = { binding: 0, resource: { buffer: paramsBuffer } };
        const sourceKeys = shift % 16 === 0 ? keyBuffer : radixScratchKeys;
        const sourceOrder = shift % 16 === 0 ? orderBuffer : radixScratchOrder;
        const destinationKeys = shift % 16 === 0 ? radixScratchKeys : keyBuffer;
        const destinationOrder = shift % 16 === 0 ? radixScratchOrder : orderBuffer;
        const histGroup = device.createBindGroup({ layout: radixPipelines[0].layout, entries: [common, { binding: 1, resource: { buffer: sourceKeys } }, { binding: 2, resource: { buffer: radixHistogram } }] });
        const prefixGroup = device.createBindGroup({ layout: radixPipelines[1].layout, entries: [common, { binding: 1, resource: { buffer: radixHistogram } }, { binding: 2, resource: { buffer: radixOffsets } }] });
        const scatterGroup = device.createBindGroup({ layout: radixPipelines[2].layout, entries: [common, { binding: 1, resource: { buffer: sourceKeys } }, { binding: 2, resource: { buffer: sourceOrder } }, { binding: 3, resource: { buffer: destinationKeys } }, { binding: 4, resource: { buffer: destinationOrder } }, { binding: 5, resource: { buffer: radixOffsets } }] });
        radixGroups.push({ histGroup, prefixGroup, scatterGroup, paramsBuffer });
      }
    }
  }

  let relighter: any = null, litSplats: any = null, litGroup: any = null;
  const eye: [number, number, number] = [0, 0, 0];
  let light: SplatRelightOptions & { cameraPos: typeof eye } = { cameraPos: eye };
  let lastLitCount = -1;
  function clearRelighting() {
    relighter?.dispose();
    litSplats?.destroy();
    litSplats = litGroup = relighter = null;
    lastLitCount = -1;
  }
  function setRelighting(bytes: ArrayBuffer | ArrayBufferView | null, options: SplatRelightOptions = {}): boolean {
    if (disposed) return false;
    if (!bytes) { clearRelighting(); return true; }
    const api = (globalThis as any).__gosx_scene3d_splat_relight_api;
    if (!api?.createSplatRelighter || !device.createComputePipeline) return false;
    const next = api.createSplatRelighter(device, { ...options, packedF16 });
    try {
      const parsed = next.loadWeights(bytes);
      if (parsed.config.kind !== 'splat_relight') throw new Error('Expected a splat_relight model');
      if (!litSplats) {
        litSplats = makeBuffer('gaussian-splats-relit', cloud.count * recordBytes, storage);
        litGroup = bindGroup(orderBuffer, litSplats);
      }
    } catch (error) { next.dispose(); throw error; }
    relighter?.dispose();
    relighter = next;
    light = { ...options, cameraPos: eye };
    lastLitCount = -1;
    return true;
  }

  function writeCamera(camera: SplatCameraUniforms, viewProj: ArrayLike<number>, view: ArrayLike<number>, useRelit: boolean) {
    for (let i = 0; i < 16; i++) { cameraData[i] = viewProj[i]!; cameraData[i + 16] = view[i]!; }
    cameraData.set(camera.focal, 32); cameraData.set(camera.viewport, 34);
    cameraData.set(splatEye(view), 36);
    cameraDataU32[40] = useRelit ? 0 : shBands;
    device.queue.writeBuffer(cameraBuffer, 0, cameraData);
  }

  function setShadow(options: SplatShadowOptions | null): void {
    if (disposed) return;
    if (!options) {
      shadowMode = 'off';
      return;
    }
    if (options.mode !== undefined) shadowMode = options.mode;
    if (options.bias !== undefined && Number.isFinite(options.bias)) shadowBias = options.bias;
    if (options.strength !== undefined) shadowStrength = clampUnit(options.strength, shadowStrength);
    if (options.alphaCutoff !== undefined) shadowAlphaCutoff = clampUnit(options.alphaCutoff, shadowAlphaCutoff);
  }
  function setShadowResources(resources: SplatShadowResources | null): void {
    if (disposed) return;
    if (!resources) {
      shadowGroup = null;
      return;
    }
    writeShadowParams(resources);
    shadowGroup = device.createBindGroup({
      layout: ensureShadowLayout(),
      entries: [
        { binding: 0, resource: { buffer: shadowParamsBuffer } },
        { binding: 1, resource: resources.shadowMapView },
        { binding: 2, resource: resources.shadowSampler },
      ],
    });
  }

  return {
    setRelighting,
    setShadow,
    setShadowResources,
    getShadowMode() { return shadowMode; },
    uploadPage(start: number, page: ParsedSplatCloud) {
      if (disposed || !pageSH) throw new Error('No resident splat slots');
      checkedSplatRange(start, page.count, cloud.count);
      if (start % slotSize || page.count > slotSize || page.shBands !== 1 || page.shRest?.length !== page.count * 9)
        throw new RangeError('Incompatible splat page');
      packSplatRecords(splatData, page);
      const sh = page.shRest;
      for (let i = 0; i < page.count; i++) {
        for (let c = 0; c < 3; c++) {
          const out = i * 9 + c * 3, offset = i * 9 + c;
          pageSH[out] = sh[offset]!;
          pageSH[out+1] = sh[offset+3]!;
          pageSH[out+2] = sh[offset+6]!;
        }
      }
      uploadRecords(splatBuffer, start, splatData, page.count);
      device.queue.writeBuffer(shBuffer, start * 36, pageSH, 0, page.count * 9);
      sortDirty = true;
    },
    selectPages(ranges: readonly SplatPageRange[]) {
      if (disposed || !slots || ranges.length > slots) throw new RangeError('Invalid visible splat pages');
      let total = 0, end = 0, stride = slotSize;
      for (let i = 0; i < ranges.length; i++) {
        const { start, count } = ranges[i]!;
        checkedSplatRange(start, count, cloud.count);
        if (start % slotSize || count > slotSize) throw new RangeError('Invalid splat page slot');
        if (count !== slotSize && i + 1 < ranges.length) stride = 0;
        total += count;
        pageTable[i*2] = total;
        pageTable[i*2+1] = start;
        end = Math.max(end, start + count);
      }
      if (ranges.length) device.queue.writeBuffer(pageBuffer, 0, pageTable, 0, ranges.length * 2);
      keyWords[1] = ranges.length;
      keyWords[2] = stride;
      highWater = end;
      visible = total;
      selectedRanges = ranges.map(({ start, count }) => ({ start, count }));
      sortDirty = true;
    },
    getCullStats(options: { synchronous?: boolean } = {}) {
      pollVisibleReadbacks();
      if (options.synchronous && latestCullInput) {
        const input = latestCullInput;
        return computeCullTelemetry(cloud, input.viewProj, input.view, input.focal, input.viewport, input.count, input.ranges);
      }
      return { ...cullStats };
    },
    getSHBands() { return shBands; },
    setExternalSplatBuffer(buf: any) {
      if (slots) throw new Error('Streamed splats own their record buffer');
      if (disposed || !buf || buf === activeSplats) return;
      sortDirty = true;
      if (!external) splatBuffer.destroy();
      activeSplats = buf;
      external = true;
      let groups = externalGroups.get(buf);
      if (groups) externalGroups.delete(buf);
      else {
        const keys = keyPipeline && device.createBindGroup({ layout: keyLayout, entries: [
          { binding: 0, resource: { buffer: keyParamsBuffer } }, { binding: 1, resource: { buffer: buf } },
          { binding: 2, resource: { buffer: keyBuffer } }, { binding: 3, resource: { buffer: orderBuffer } },
          { binding: 5, resource: { buffer: visibleCountBuffer } },
        ] });
        groups = { render: bindGroup(orderBuffer, buf), keys };
        if (externalGroups.size >= 3) externalGroups.delete(externalGroups.keys().next().value);
      }
      externalGroups.set(buf, groups);
      activeGroup = groups.render;
      keyGroup = groups.keys;
    },
    markSortDirty() { sortDirty = true; },
    prepareFrame(encoder: any, camera: SplatCameraUniforms, viewProj: ArrayLike<number>, view: ArrayLike<number>, count = visible) {
      if (disposed) return;
      pollVisibleReadbacks();
      const n = Math.max(0, Math.min(count, slots ? visible : cloud.count)) | 0;
      useRelit = !!(encoder && relighter && n);
      writeCamera(camera, viewProj, view, useRelit);
      cameraDataValid = true;
      if (useRelit && (sortDirty || lastLitCount !== n ||
          eye[0] !== cameraData[36] || eye[1] !== cameraData[37] || eye[2] !== cameraData[38])) {
        eye[0] = cameraData[36]!; eye[1] = cameraData[37]!; eye[2] = cameraData[38]!;
        relighter.encode(encoder, activeSplats, litSplats, slots ? highWater : n, light);
        lastLitCount = n;
      }
      if (!encoder || !keyPipeline || !n) return;
      keyWords[0] = n;
      keyParams.set(view as ArrayLike<number>, 4);
      keyParams.set(viewProj as ArrayLike<number>, 20);
      keyParams[36] = Number(camera.focal[0]); keyParams[37] = Number(camera.focal[1]);
      keyParams[38] = Number(camera.viewport[0]); keyParams[39] = Number(camera.viewport[1]);
      let sameView = !sortDirty && n === lastSortedCount;
      if (sameView) {
        for (let i = 0; i < lastSortKey.length; i++) {
          if (keyParams[i + 4] !== lastSortKey[i]) { sameView = false; break; }
        }
      }
      if (sameView) return;
      if (slots && n !== lastSortedCount) {
        const params = new Uint32Array([n, groupsCount(n), 0, 0]);
        for (let i = 0; i < radixGroups.length; i++) {
          params[2] = 8 * i;
          device.queue.writeBuffer(radixGroups[i].paramsBuffer, 0, params);
        }
      }
      sortDirty = false; lastSortedCount = n;
      for (let i = 0; i < lastSortKey.length; i++) lastSortKey[i] = keyParams[i + 4]!;
      for (let i = 0; i < 16; i++) {
        latestCullViewProj[i] = Number(viewProj[i] ?? 0);
        latestCullView[i] = Number(view[i] ?? 0);
      }
      for (let i = 0; i < 2; i++) {
        latestCullFocal[i] = Number(camera.focal[i] ?? 0);
        latestCullViewport[i] = Number(camera.viewport[i] ?? 0);
      }
      latestCullInput = {
        viewProj: latestCullViewProj,
        view: latestCullView,
        focal: latestCullFocal,
        viewport: latestCullViewport,
        count: n,
        ...(slots && selectedRanges ? { ranges: selectedRanges.map(({ start, count }) => ({ start, count })) } : {}),
      };
      device.queue.writeBuffer(keyParamsBuffer, 0, keyParams);
      if (typeof encoder.clearBuffer === 'function') encoder.clearBuffer(visibleCountBuffer, 0, 4);
      else device.queue.writeBuffer(visibleCountBuffer, 0, new Uint32Array([0]));
      let pass = encoder.beginComputePass({ label: 'gaussian-splat-sort-keys' });
      const dispatchCount = groupsCount(slots ? n : paddedCount);
      pass.setPipeline(keyPipeline); pass.setBindGroup(0, keyGroup); pass.dispatchWorkgroups(dispatchCount); pass.end();
      const readback = visibleReadbacks[visibleReadbackCursor]!;
      if (!readback.pending && !readback.mapping && typeof encoder.copyBufferToBuffer === 'function') {
        encoder.copyBufferToBuffer(visibleCountBuffer, 0, readback.buffer, 0, 4);
        readback.pending = true;
        readback.total = n;
        visibleReadbackCursor = (visibleReadbackCursor + 1) % visibleReadbacks.length;
      }
      if (radixPipelines) {
        const radixDispatch = encoder.beginComputePass({ label: 'gaussian-splat-radix-sort' });
        for (const groups of radixGroups) {
          radixDispatch.setPipeline(radixPipelines[0].pipeline); radixDispatch.setBindGroup(0, groups.histGroup); radixDispatch.dispatchWorkgroups(dispatchCount);
          radixDispatch.setPipeline(radixPipelines[1].pipeline); radixDispatch.setBindGroup(0, groups.prefixGroup); radixDispatch.dispatchWorkgroups(1);
          radixDispatch.setPipeline(radixPipelines[2].pipeline); radixDispatch.setBindGroup(0, groups.scatterGroup); radixDispatch.dispatchWorkgroups(dispatchCount);
        }
        radixDispatch.end();
      } else {
        const sortPass = encoder.beginComputePass({ label: 'gaussian-splat-bitonic-sort' });
        sortPass.setPipeline(sortPipeline);
        for (let stageIndex = 0; stageIndex < sortOffsets.length; stageIndex++) {
          sortPass.setBindGroup(0, sortGroup, sortOffsets, stageIndex, 1);
          sortPass.dispatchWorkgroups(dispatchCount);
        }
        sortPass.end();
      }
    },
    render(pass: any, camera: SplatCameraUniforms, count = visible, opts: { format?: string; depthFormat?: string; sampleCount?: number; samples?: number; specular?: boolean; shadowMode?: SplatShadowMode; alphaCutoff?: number; surfaceMode?: SplatSurfaceMode } = {}) {
      if (disposed) return;
      if (!cameraDataValid) { useRelit = false; writeCamera(camera, camera.viewProj, camera.view, false); }
      cameraDataValid = false;
      const samples = opts.sampleCount ?? opts.samples ?? 1;
      const requested = opts.shadowMode ?? shadowMode;
      const cutoff = opts.alphaCutoff !== undefined ? clampUnit(opts.alphaCutoff, shadowAlphaCutoff) : shadowAlphaCutoff;
      const { pipeline, effectiveShadow } = getPipeline(opts.format ?? format, opts.depthFormat ?? depthFormat, samples, !!opts.specular, requested, cutoff, opts.surfaceMode);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, useRelit && litGroup ? litGroup : activeGroup);
      if ((effectiveShadow === 'receive' || effectiveShadow === 'cast-receive') && shadowGroup) {
        pass.setBindGroup(1, shadowGroup);
      }
      pass.draw(4, Math.max(0, Math.min(count, slots ? visible : cloud.count)));
    },
    renderShadowPass(pass: any, lightCamera: SplatCameraUniforms, count = visible, opts: { depthFormat?: string; sampleCount?: number; alphaCutoff?: number } = {}) {
      if (disposed) return;
      writeCamera(lightCamera, lightCamera.viewProj, lightCamera.view, false);
      cameraDataValid = false;
      const cutoff = opts.alphaCutoff !== undefined ? clampUnit(opts.alphaCutoff, shadowAlphaCutoff) : shadowAlphaCutoff;
      const { pipeline } = getPipeline(format, opts.depthFormat ?? depthFormat ?? 'depth32float', opts.sampleCount ?? 1, false, 'cast', cutoff);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, activeGroup);
      pass.draw(4, Math.max(0, Math.min(count, slots ? visible : cloud.count)));
    },
    getSplatsBuffer() { return activeSplats; },
    getCloud() { return cloud; },
    updateSortPositionsFromSplats() { sortDirty = true; },
    updatePositions(next: Float32Array) {
      if (disposed || slots) return;
      const n = Math.min(cloud.count, Math.floor(next.length / 3));
      if (!n) return;
      sortDirty = true;
      for (let i = 0; i < n; i++) {
        splatData[i*16] = next[i*3]!; splatData[i*16+1] = next[i*3+1]!; splatData[i*16+2] = next[i*3+2]!;
      }
      uploadRecords(activeSplats, 0, splatData, n);
    },
    updateCloud(next: ParsedSplatCloud) {
      if (disposed || slots) return;
      if (next.count !== cloud.count) throw new Error('WebGPU splat cloud count cannot change');
      sortDirty = true;
      packSplatRecords(splatData, next);
      if (uploadSH(next)) {
        externalGroups.clear();
        activeGroup = bindGroup(orderBuffer);
        if (litSplats) litGroup = bindGroup(orderBuffer, litSplats);
      }
      cloud = next;
      uploadRecords(activeSplats, 0, splatData, cloud.count);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearRelighting();
      pipelines.clear();
      externalGroups.clear();
      if (!external) splatBuffer.destroy();
      shBuffer.destroy(); cameraBuffer.destroy(); keyBuffer.destroy(); orderBuffer.destroy();
      visibleCountBuffer.destroy();
      for (const slot of visibleReadbacks) slot.buffer.destroy();
      keyParamsBuffer?.destroy();
      pageBuffer?.destroy();
      shadowParamsBuffer?.destroy();
      shadowParamsBuffer = null;
      shadowGroup = null;
      shadowLayout = null;
      sortParamsBuffer?.destroy();
      radixScratchKeys?.destroy();
      radixScratchOrder?.destroy();
      radixHistogram?.destroy();
      radixOffsets?.destroy();
      for (const group of radixGroups) group.paramsBuffer?.destroy();
      radixGroups.length = 0;
    },
  };
}
