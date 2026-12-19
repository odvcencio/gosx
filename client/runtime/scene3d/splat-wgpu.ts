import type { ParsedSplatCloud } from './splat-ply.ts';
import type { SplatCameraUniforms } from './splat-gl.ts';
import { SPLAT_RENDER_WGSL, SPLAT_RENDER_SPECULAR_WGSL } from './splat-wgsl.ts';
import { SPLAT_SORT_KEYS_WGSL, SPLAT_BITONIC_SORT_WGSL, SPLAT_RADIX_HISTOGRAM_WGSL, SPLAT_RADIX_PREFIX_WGSL, SPLAT_RADIX_SCATTER_WGSL } from './splat-sort-wgsl.ts';

const usage = (name: string, fallback: number) => (globalThis as any).GPUBufferUsage?.[name] ?? fallback;
const shaderStage = () => (globalThis as any).GPUShaderStage ?? { VERTEX: 1, COMPUTE: 4 };

const groupsCount = (count: number) => Math.ceil(count / 256);

export function createWebGPUSplatPass(device: any, format: string, cloud: ParsedSplatCloud, depthFormat?: string) {
  const splatData = new Float32Array(cloud.count * 16);
  const positions = new Float32Array(cloud.count * 4);
  const shPacked = new Float32Array(cloud.count * 15 * 4);
  for (let i = 0; i < cloud.count; i++) {
    const dst = i * 16;
    splatData.set([cloud.positions[i*3], cloud.positions[i*3+1], cloud.positions[i*3+2], cloud.opacities[i]], dst);
    splatData.set([cloud.scales[i*3], cloud.scales[i*3+1], cloud.scales[i*3+2], 0], dst+4);
    splatData.set(cloud.quats.subarray(i*4, i*4+4), dst+8);
    splatData.set([cloud.colors[i*3], cloud.colors[i*3+1], cloud.colors[i*3+2], 1], dst+12);
    positions.set([cloud.positions[i*3], cloud.positions[i*3+1], cloud.positions[i*3+2], 1], i * 4);
    if (cloud.shRest) {
      const available = Math.min(45, Math.floor(cloud.shRest.length / cloud.count));
      for (let coefficient = 0; coefficient < 15; coefficient++) for (let channel = 0; channel < 3; channel++) {
        const channelIndex = channel * 15 + coefficient;
        if (channelIndex < available) shPacked[i * 60 + coefficient * 4 + channel] = cloud.shRest[i * available + channelIndex];
      }
    }
  }
  const storage = usage('STORAGE', 128), copyDst = usage('COPY_DST', 8), uniform = usage('UNIFORM', 64);
  const makeBuffer = (label: string, bytes: number, flags: number) => device.createBuffer({ label, size: Math.max(16, bytes), usage: flags });
  const splatBuffer = makeBuffer('gaussian-splats', splatData.byteLength, storage | copyDst);
  const shBufferBytes = cloud.shBands === 0 || !cloud.shRest ? 16 : shPacked.byteLength;
  const shBuffer = makeBuffer('gaussian-splat-sh-rest', shBufferBytes, storage | copyDst);
  const cameraBuffer = makeBuffer('gaussian-splat-camera', 176, uniform | copyDst);
  const paddedCount = Math.max(1, 2 ** Math.ceil(Math.log2(Math.max(1, cloud.count))));
  const keyBuffer = makeBuffer('gaussian-splat-sort-keys', paddedCount * 4, storage);
  const orderBuffer = makeBuffer('gaussian-splat-order', paddedCount * 4, storage | copyDst);
  const orderInitial = new Uint32Array(paddedCount);
  for (let i = 0; i < cloud.count; i++) orderInitial[i] = i;
  for (let i = cloud.count; i < paddedCount; i++) orderInitial[i] = 0;
  device.queue.writeBuffer(orderBuffer, 0, orderInitial);
  device.queue.writeBuffer(splatBuffer, 0, splatData);
  if (shBufferBytes > 16) device.queue.writeBuffer(shBuffer, 0, shPacked);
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
  const cameraData = new Float32Array(44);
  const cameraDataU32 = new Uint32Array(cameraData.buffer);
  let cameraDataValid = false;
  let sortDirty = true;
  let lastFwdX = NaN, lastFwdY = 0, lastFwdZ = 0, lastPosX = NaN, lastPosY = NaN, lastPosZ = NaN;

  let keyParamsBuffer: any, keyPipeline: any, keyGroup: any, sortParamsBuffer: any, sortPipeline: any, sortGroup: any;
  const sortStages: Array<{ j: number; k: number }> = [];
  let radixScratchKeys: any, radixScratchOrder: any, radixHistogram: any, radixOffsets: any;
  let radixPipelines: any, radixGroups: any[] = [];
  if (device.createComputePipeline && device.createBindGroupLayout) {
    const keyModule = device.createShaderModule({ label: 'gaussian-splat-sort-keys', code: SPLAT_SORT_KEYS_WGSL });
    const keyLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
    ] });
    keyPipeline = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [keyLayout] }), compute: { module: keyModule, entryPoint: 'main' } });
    keyParamsBuffer = makeBuffer('gaussian-splat-sort-key-params', 80, uniform | copyDst);
    keyGroup = device.createBindGroup({ layout: keyLayout, entries: [
      { binding: 0, resource: { buffer: keyParamsBuffer } }, { binding: 1, resource: { buffer: activeSplats } },
      { binding: 2, resource: { buffer: keyBuffer } }, { binding: 3, resource: { buffer: orderBuffer } },
    ] });
    const sortModule = device.createShaderModule({ label: 'gaussian-splat-bitonic-sort', code: SPLAT_BITONIC_SORT_WGSL });
    const sortLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 } },
      { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
    ] });
    sortPipeline = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [sortLayout] }), compute: { module: sortModule, entryPoint: 'main' } });
    if (cloud.count <= 4096) {
      for (let k = 2; k <= paddedCount; k <<= 1) for (let j = k >> 1; j > 0; j >>= 1) sortStages.push({ j, k });
    }
    sortParamsBuffer = makeBuffer('gaussian-splat-sort-stage-params', Math.max(256, sortStages.length * 256), uniform | copyDst);
    for (let index = 0; index < sortStages.length; index++) {
      const stage = sortStages[index]!;
      device.queue.writeBuffer(sortParamsBuffer, index * 256, new Uint32Array([paddedCount, stage.j, stage.k, 0]));
    }
    sortGroup = device.createBindGroup({ layout: sortLayout, entries: [
      { binding: 0, resource: { buffer: sortParamsBuffer, offset: 0, size: 16 } },
      { binding: 1, resource: { buffer: keyBuffer } }, { binding: 2, resource: { buffer: orderBuffer } },
    ] });
    if (cloud.count > 4096) {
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
        device.queue.writeBuffer(paramsBuffer, 0, new Uint32Array([radixCount, groups, shift, 0]));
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

  return {
    setExternalSplatBuffer(buf: any) {
      if (!buf || buf === activeSplats) return;
      if (!external) splatBuffer.destroy();
      activeSplats = buf; external = true; activeGroup = bindGroup(orderBuffer, activeSplats);
      if (keyPipeline) keyGroup = device.createBindGroup({ layout: keyGroup.layout, entries: [
        { binding: 0, resource: { buffer: keyParamsBuffer } }, { binding: 1, resource: { buffer: activeSplats } },
        { binding: 2, resource: { buffer: keyBuffer } }, { binding: 3, resource: { buffer: orderBuffer } },
      ] });
    },
    markSortDirty() { sortDirty = true; },
    prepareFrame(encoder: any, camera: SplatCameraUniforms, viewProj: ArrayLike<number>, view: ArrayLike<number>, count = cloud.count) {
      const n = Math.max(0, Math.min(count, cloud.count));
      cameraData.set(viewProj as ArrayLike<number>, 0); cameraData.set(view as ArrayLike<number>, 16);
      cameraData.set(camera.focal, 32); cameraData.set(camera.viewport, 34);
      const tx = Number(view[12] ?? 0), ty = Number(view[13] ?? 0), tz = Number(view[14] ?? 0);
      cameraData[36] = -(Number(view[0] ?? 1) * tx + Number(view[1] ?? 0) * ty + Number(view[2] ?? 0) * tz);
      cameraData[37] = -(Number(view[4] ?? 0) * tx + Number(view[5] ?? 1) * ty + Number(view[6] ?? 0) * tz);
      cameraData[38] = -(Number(view[8] ?? 0) * tx + Number(view[9] ?? 0) * ty + Number(view[10] ?? 1) * tz);
      cameraDataU32[40] = cloud.shBands;
      device.queue.writeBuffer(cameraBuffer, 0, cameraData); cameraDataValid = true;
      if (!encoder || !keyPipeline || !sortPipeline || !n) return;
      const fx = Number(view[2] ?? 0), fy = Number(view[6] ?? 0), fz = Number(view[10] ?? 1);
      const viewTx = Number(view[12] ?? 0), viewTy = Number(view[13] ?? 0), viewTz = Number(view[14] ?? 0);
      const sameView = !sortDirty && (fx * lastFwdX + fy * lastFwdY + fz * lastFwdZ) > 0.9999 &&
        Math.abs(viewTx - lastPosX) < 1e-3 && Math.abs(viewTy - lastPosY) < 1e-3 && Math.abs(viewTz - lastPosZ) < 1e-3;
      if (sameView) return;
      sortDirty = false; lastFwdX = fx; lastFwdY = fy; lastFwdZ = fz; lastPosX = viewTx; lastPosY = viewTy; lastPosZ = viewTz;
      const keyParams = new Float32Array(20); const keyWords = new Uint32Array(keyParams.buffer); keyWords[0] = n; keyParams.set(view as ArrayLike<number>, 4);
      device.queue.writeBuffer(keyParamsBuffer, 0, keyParams);
      let pass = encoder.beginComputePass({ label: 'gaussian-splat-sort-keys' });
      const dispatchCount = Math.min(65535, Math.ceil(paddedCount / 256));
      pass.setPipeline(keyPipeline); pass.setBindGroup(0, keyGroup); pass.dispatchWorkgroups(dispatchCount); pass.end();
      if (radixPipelines) {
        const radixDispatch = encoder.beginComputePass({ label: 'gaussian-splat-radix-sort' });
        for (const groups of radixGroups) {
          radixDispatch.setPipeline(radixPipelines[0].pipeline); radixDispatch.setBindGroup(0, groups.histGroup); radixDispatch.dispatchWorkgroups(groupsCount(paddedCount));
          radixDispatch.setPipeline(radixPipelines[1].pipeline); radixDispatch.setBindGroup(0, groups.prefixGroup); radixDispatch.dispatchWorkgroups(1);
          radixDispatch.setPipeline(radixPipelines[2].pipeline); radixDispatch.setBindGroup(0, groups.scatterGroup); radixDispatch.dispatchWorkgroups(groupsCount(paddedCount));
        }
        radixDispatch.end();
      } else {
        const sortPass = encoder.beginComputePass({ label: 'gaussian-splat-bitonic-sort' });
        sortPass.setPipeline(sortPipeline);
        for (let stageIndex = 0; stageIndex < sortStages.length; stageIndex++) {
          sortPass.setBindGroup(0, sortGroup, [stageIndex * 256]);
          sortPass.dispatchWorkgroups(dispatchCount);
        }
        sortPass.end();
      }
    },
    render(pass: any, camera: SplatCameraUniforms, count = cloud.count, opts: { format?: string; depthFormat?: string; sampleCount?: number; samples?: number; specular?: boolean } = {}) {
      if (!cameraDataValid) {
        cameraData.fill(0); cameraData.set(camera.viewProj, 0); cameraData.set(camera.view, 16);
        cameraData.set(camera.focal, 32); cameraData.set(camera.viewport, 34);
        const tx = Number(camera.view[12] ?? 0), ty = Number(camera.view[13] ?? 0), tz = Number(camera.view[14] ?? 0);
        cameraData[36] = -(Number(camera.view[0] ?? 1) * tx + Number(camera.view[1] ?? 0) * ty + Number(camera.view[2] ?? 0) * tz);
        cameraData[37] = -(Number(camera.view[4] ?? 0) * tx + Number(camera.view[5] ?? 1) * ty + Number(camera.view[6] ?? 0) * tz);
        cameraData[38] = -(Number(camera.view[8] ?? 0) * tx + Number(camera.view[9] ?? 0) * ty + Number(camera.view[10] ?? 1) * tz);
        cameraDataU32[40] = cloud.shBands;
        device.queue.writeBuffer(cameraBuffer, 0, cameraData);
      }
      cameraDataValid = false;
      const samples = opts.sampleCount ?? opts.samples ?? 1;
      pass.setPipeline(getPipeline(opts.format ?? format, opts.depthFormat ?? depthFormat, samples, !!opts.specular));
      pass.setBindGroup(0, activeGroup); pass.draw(4, Math.max(0, Math.min(count, cloud.count)));
    },
    getSplatsBuffer() { return activeSplats; },
    getCloud() { return cloud; },
    updateSortPositionsFromSplats() { sortDirty = true; },
    updatePositions(next: Float32Array) {
      sortDirty = true;
      for (let i = 0; i < Math.min(cloud.count, next.length / 3); i++) {
        splatData.set(next.subarray(i*3, i*3+3), i*16);
        positions.set([next[i*3]!, next[i*3+1]!, next[i*3+2]!, 1], i*4);
      }
      device.queue.writeBuffer(activeSplats, 0, splatData);
    },
    updateCloud(next: ParsedSplatCloud) {
      sortDirty = true;
      if (next.count !== cloud.count) throw new Error('WebGPU splat cloud count cannot change');
      for (let i = 0; i < cloud.count; i++) {
        const at=i*16;
        splatData.set([next.positions[i*3]!,next.positions[i*3+1]!,next.positions[i*3+2]!,next.opacities[i]!],at);
        splatData.set([next.scales[i*3]!,next.scales[i*3+1]!,next.scales[i*3+2]!,0],at+4);
        splatData.set(next.quats.subarray(i*4,i*4+4),at+8);
        splatData.set([next.colors[i*3]!,next.colors[i*3+1]!,next.colors[i*3+2]!,1],at+12);
        positions.set([next.positions[i*3]!,next.positions[i*3+1]!,next.positions[i*3+2]!,1],i*4);
      }
      device.queue.writeBuffer(activeSplats,0,splatData);
    },
    dispose() {
      if (!external) splatBuffer.destroy();
      shBuffer.destroy(); cameraBuffer.destroy(); keyBuffer.destroy(); orderBuffer.destroy();
      for (const groups of radixGroups) groups.paramsBuffer?.destroy?.();
      radixScratchKeys?.destroy?.(); radixScratchOrder?.destroy?.();
      radixHistogram?.destroy?.(); radixOffsets?.destroy?.();
      keyParamsBuffer?.destroy();
      sortParamsBuffer?.destroy();
    },
  };
}
