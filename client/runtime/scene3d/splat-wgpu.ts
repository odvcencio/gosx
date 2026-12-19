import type { ParsedSplatCloud } from './splat-ply.ts';
import type { SplatCameraUniforms } from './splat-gl.ts';
import { SPLAT_RENDER_WGSL, SPLAT_RENDER_SPECULAR_WGSL } from './splat-wgsl.ts';
import { checkedSplatRange, packSplatRecords, type SplatPageRange } from './splat-records.ts';
import { SPLAT_SORT_KEYS_WGSL, SPLAT_STREAM_KEYS_WGSL, SPLAT_BITONIC_SORT_WGSL, SPLAT_RADIX_HISTOGRAM_WGSL, SPLAT_RADIX_PREFIX_WGSL, SPLAT_RADIX_SCATTER_WGSL } from './splat-sort-wgsl.ts';

const usage = (name: string, fallback: number) => (globalThis as any).GPUBufferUsage?.[name] ?? fallback;
const shaderStage = () => (globalThis as any).GPUShaderStage ?? { VERTEX: 1, COMPUTE: 4 };

const groupsCount = (count: number) => Math.ceil(count / 256);


export interface SplatRelightOptions {
  intrinsicMix?: number;
  sunDirection?: [number, number, number];
  sunColor?: [number, number, number];
  skyTint?: [number, number, number];
  sunIntensity?: number;
  shadowFactor?: number;
}

export function createWebGPUSplatPass(device: any, format: string, cloud: ParsedSplatCloud, depthFormat?: string, slotSize = 0) {
  const storageLimit = Math.min(device.limits?.maxStorageBufferBindingSize ?? 134217728, device.limits?.maxBufferSize ?? 268435456);
  if (!Number.isSafeInteger(cloud.count) || cloud.count < 0 || cloud.count * 64 > storageLimit) {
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
  const splatBuffer = makeBuffer('gaussian-splats', cloud.count * 64, storage | copyDst);
  const pageBuffer = slots ? makeBuffer('gaussian-splat-pages', slots * 8, storage | copyDst) : null;
  const pageTable = new Uint32Array(slots * 2);
  let visible = slots ? 0 : cloud.count, highWater = visible;
  const pageSH = slots ? new Float32Array(slotSize * 12) : null;
  // Pack only the authored SH bands, in bounded batches. An SH0 cloud
  // never allocates coefficient staging data.
  let shBuffer: any, shBands = 0;
  function uploadSH(next: ParsedSplatCloud) {
    const src = next.shRest, n = next.count;
    const available = src && n ? Math.floor(src.length / n / 3) : 0;
    let bands = Math.min(3, Math.max(0, next.shBands | 0));
    while (bands && (bands * (bands + 2) > available || n * bands * (bands + 2) * 16 > storageLimit)) bands--;
    const stride = bands * (bands + 2);
    const resized = !shBuffer || bands !== shBands;
    if (resized) {
      shBuffer?.destroy();
      shBuffer = makeBuffer('gaussian-splat-sh-rest', n * stride * 16, storage | copyDst);
    }
    shBands = bands;
    if (src && stride) {
      const chunk = Math.min(n, 16384);
      const staging = new Float32Array(chunk * stride * 4);
      for (let start = 0; start < n; start += chunk) {
        const count = Math.min(n - start, chunk);
        for (let i = 0; i < count; i++) {
          const p = (start + i) * available * 3;
          for (let c = 0; c < stride; c++) {
            const dst = (i * stride + c) * 4;
            staging[dst] = src[p + c]!;
            staging[dst+1] = src[p + available + c]!;
            staging[dst+2] = src[p + available * 2 + c]!;
          }
        }
        device.queue.writeBuffer(shBuffer, start * stride * 16, staging, 0, count * stride * 4);
      }
    }
    return resized;
  }
  if (slots) {
    shBands = 1;
    shBuffer = makeBuffer('gaussian-splat-sh-rest', cloud.count * 48, storage | copyDst);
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
    device.queue.writeBuffer(splatBuffer, 0, splatData);
  }

  const blend = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } };
  const pipelines = new Map<string, any>();
  const getPipeline = (targetFormat: string, targetDepth: string | undefined, sampleCount: number, specular: boolean) => {
    const key = `${targetFormat}|${targetDepth ?? 'none'}|${sampleCount}|${specular ? 1 : 0}`;
    let pipeline = pipelines.get(key);
    if (!pipeline) {
      const module = device.createShaderModule({ label: specular ? 'gaussian-splat-specular-shader' : 'gaussian-splat-shader', code: specular ? SPLAT_RENDER_SPECULAR_WGSL : SPLAT_RENDER_WGSL });
      const targets = [{ format: targetFormat, blend }, ...(specular ? [{ format: 'rgba16float', blend }] : [])];
      pipeline = device.createRenderPipeline({
        label: 'gaussian-splat-pipeline', layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets },
        primitive: { topology: 'triangle-strip' }, multisample: { count: sampleCount },
        ...(targetDepth ? { depthStencil: { format: targetDepth, depthWriteEnabled: false, depthCompare: 'less' } } : {}),
      });
      pipelines.set(key, pipeline);
    }
    return pipeline;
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
  let lastFwdX = NaN, lastFwdY = 0, lastFwdZ = 0, lastPosX = NaN, lastPosY = NaN, lastPosZ = NaN;

  const keyParams = new Float32Array(20);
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
      code: slots ? SPLAT_STREAM_KEYS_WGSL : SPLAT_SORT_KEYS_WGSL });
    keyLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      ...(slots ? [{ binding: 4, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }] : []),
    ] });
    keyPipeline = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [keyLayout] }), compute: { module: keyModule, entryPoint: 'main' } });
    keyParamsBuffer = makeBuffer('gaussian-splat-sort-key-params', 80, uniform | copyDst);
    keyGroup = device.createBindGroup({ layout: keyLayout, entries: [
      { binding: 0, resource: { buffer: keyParamsBuffer } }, { binding: 1, resource: { buffer: activeSplats } },
      { binding: 2, resource: { buffer: keyBuffer } }, { binding: 3, resource: { buffer: orderBuffer } },
      ...(slots ? [{ binding: 4, resource: { buffer: pageBuffer } }] : []),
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
      const stages = [
        { code: SPLAT_RADIX_HISTOGRAM_WGSL, bindings: [{ binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } }, { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }] },
        { code: SPLAT_RADIX_PREFIX_WGSL, bindings: [{ binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } }, { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }] },
        { code: SPLAT_RADIX_SCATTER_WGSL, bindings: [{ binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } }, { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }, { binding: 3, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }, { binding: 4, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } }, { binding: 5, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } }] },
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
    const next = api.createSplatRelighter(device, options);
    try {
      const parsed = next.loadWeights(bytes);
      if (parsed.config.kind !== 'splat_relight') throw new Error('Expected a splat_relight model');
      if (!litSplats) {
        litSplats = makeBuffer('gaussian-splats-relit', cloud.count * 64, storage);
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
    const tx = Number(view[12] ?? 0), ty = Number(view[13] ?? 0), tz = Number(view[14] ?? 0);
    cameraData[36] = -(view[0]! * tx + view[1]! * ty + view[2]! * tz);
    cameraData[37] = -(view[4]! * tx + view[5]! * ty + view[6]! * tz);
    cameraData[38] = -(view[8]! * tx + view[9]! * ty + view[10]! * tz);
    cameraDataU32[40] = useRelit ? 0 : shBands;
    device.queue.writeBuffer(cameraBuffer, 0, cameraData);
  }

  return {
    setRelighting,
    uploadPage(start: number, page: ParsedSplatCloud) {
      if (disposed || !pageSH) throw new Error('No resident splat slots');
      checkedSplatRange(start, page.count, cloud.count);
      if (start % slotSize || page.count > slotSize || page.shBands !== 1 || page.shRest?.length !== page.count * 9)
        throw new RangeError('Incompatible splat page');
      packSplatRecords(splatData, page);
      const sh = page.shRest;
      for (let i = 0; i < page.count; i++) {
        for (let c = 0; c < 3; c++) {
          const out = i * 12 + c * 4, offset = i * 9 + c;
          pageSH[out] = sh[offset]!;
          pageSH[out+1] = sh[offset+3]!;
          pageSH[out+2] = sh[offset+6]!;
        }
      }
      device.queue.writeBuffer(splatBuffer, start * 64, splatData, 0, page.count * 16);
      device.queue.writeBuffer(shBuffer, start * 48, pageSH, 0, page.count * 12);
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
      sortDirty = true;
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
      const fx = Number(view[2] ?? 0), fy = Number(view[6] ?? 0), fz = Number(view[10] ?? 1);
      const viewTx = Number(view[12] ?? 0), viewTy = Number(view[13] ?? 0), viewTz = Number(view[14] ?? 0);
      const sameView = !sortDirty && n === lastSortedCount && (fx * lastFwdX + fy * lastFwdY + fz * lastFwdZ) > 0.9999 &&
        Math.abs(viewTx - lastPosX) < 1e-3 && Math.abs(viewTy - lastPosY) < 1e-3 && Math.abs(viewTz - lastPosZ) < 1e-3;
      if (sameView) return;
      if (slots && n !== lastSortedCount) {
        const params = new Uint32Array([n, groupsCount(n), 0, 0]);
        for (let i = 0; i < radixGroups.length; i++) {
          params[2] = 8 * i;
          device.queue.writeBuffer(radixGroups[i].paramsBuffer, 0, params);
        }
      }
      sortDirty = false; lastSortedCount = n; lastFwdX = fx; lastFwdY = fy; lastFwdZ = fz; lastPosX = viewTx; lastPosY = viewTy; lastPosZ = viewTz;
      keyWords[0] = n;
      keyParams.set(view as ArrayLike<number>, 4);
      device.queue.writeBuffer(keyParamsBuffer, 0, keyParams);
      let pass = encoder.beginComputePass({ label: 'gaussian-splat-sort-keys' });
      const dispatchCount = groupsCount(slots ? n : paddedCount);
      pass.setPipeline(keyPipeline); pass.setBindGroup(0, keyGroup); pass.dispatchWorkgroups(dispatchCount); pass.end();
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
    render(pass: any, camera: SplatCameraUniforms, count = visible, opts: { format?: string; depthFormat?: string; sampleCount?: number; samples?: number; specular?: boolean } = {}) {
      if (disposed) return;
      if (!cameraDataValid) { useRelit = false; writeCamera(camera, camera.viewProj, camera.view, false); }
      cameraDataValid = false;
      const samples = opts.sampleCount ?? opts.samples ?? 1;
      pass.setPipeline(getPipeline(opts.format ?? format, opts.depthFormat ?? depthFormat, samples, !!opts.specular));
      pass.setBindGroup(0, useRelit && litGroup ? litGroup : activeGroup); pass.draw(4, Math.max(0, Math.min(count, slots ? visible : cloud.count)));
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
      device.queue.writeBuffer(activeSplats, 0, splatData, 0, n * 16);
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
      device.queue.writeBuffer(activeSplats, 0, splatData);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearRelighting();
      pipelines.clear();
      externalGroups.clear();
      if (!external) splatBuffer.destroy();
      shBuffer.destroy(); cameraBuffer.destroy(); keyBuffer.destroy(); orderBuffer.destroy();
      for (const groups of radixGroups) groups.paramsBuffer?.destroy?.();
      radixScratchKeys?.destroy?.(); radixScratchOrder?.destroy?.();
      radixHistogram?.destroy?.(); radixOffsets?.destroy?.();
      keyParamsBuffer?.destroy();
      pageBuffer?.destroy();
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
