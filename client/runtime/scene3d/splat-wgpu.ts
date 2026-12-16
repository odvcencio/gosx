import type { ParsedSplatCloud } from './splat-ply.ts';
import type { SplatCameraUniforms } from './splat-gl.ts';
import { SPLAT_RENDER_WGSL, SPLAT_RENDER_SPECULAR_WGSL } from './splat-wgsl.ts';
import { SPLAT_SORT_KEYS_WGSL, SPLAT_BITONIC_SORT_WGSL } from './splat-sort-wgsl.ts';

const usage = (name: string, fallback: number) => (globalThis as any).GPUBufferUsage?.[name] ?? fallback;
const shaderStage = () => (globalThis as any).GPUShaderStage ?? { VERTEX: 1, COMPUTE: 4 };

export function createWebGPUSplatPass(device: any, format: string, cloud: ParsedSplatCloud, depthFormat?: GPUTextureFormat) {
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
  const positionBuffer = makeBuffer('gaussian-splat-sort-positions', positions.byteLength, storage | copyDst);
  const shBuffer = makeBuffer('gaussian-splat-sh-rest', shPacked.byteLength, storage | copyDst);
  const cameraBuffer = makeBuffer('gaussian-splat-camera', 176, uniform | copyDst);
  const paddedCount = Math.max(1, 2 ** Math.ceil(Math.log2(Math.max(1, cloud.count))));
  const keyBuffer = makeBuffer('gaussian-splat-sort-keys', paddedCount * 4, storage);
  const orderBuffer = makeBuffer('gaussian-splat-order', paddedCount * 4, storage | copyDst);
  const orderInitial = new Uint32Array(paddedCount);
  for (let i = 0; i < cloud.count; i++) orderInitial[i] = i;
  for (let i = cloud.count; i < paddedCount; i++) orderInitial[i] = 0;
  device.queue.writeBuffer(orderBuffer, 0, orderInitial);
  for (const [buffer, data] of [[splatBuffer, splatData], [positionBuffer, positions], [shBuffer, shPacked]] as const) {
    if (data.byteLength) device.queue.writeBuffer(buffer, 0, data);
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
        primitive: { topology: 'triangle-list' }, multisample: { count: sampleCount },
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
  let sortDirty = true;
  let lastFwdX = NaN, lastFwdY = 0, lastFwdZ = 0, lastPosT = NaN;

  let keyParamsBuffer: any, keyPipeline: any, keyGroup: any, sortParamsBuffer: any, sortPipeline: any, sortGroup: any;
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
      { binding: 0, resource: { buffer: keyParamsBuffer } }, { binding: 1, resource: { buffer: positionBuffer } },
      { binding: 2, resource: { buffer: keyBuffer } }, { binding: 3, resource: { buffer: orderBuffer } },
    ] });
    const sortModule = device.createShaderModule({ label: 'gaussian-splat-bitonic-sort', code: SPLAT_BITONIC_SORT_WGSL });
    const sortLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: shaderStage().COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: shaderStage().COMPUTE, buffer: { type: 'storage' } },
    ] });
    sortPipeline = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [sortLayout] }), compute: { module: sortModule, entryPoint: 'main' } });
  const sortStages: Array<{ buffer: any; group: any; j: number; k: number }> = [];
    for (let k = 2; k <= paddedCount; k <<= 1) for (let j = k >> 1; j > 0; j >>= 1) {
      const buffer = makeBuffer('gaussian-splat-sort-stage-params', 16, uniform | copyDst);
      device.queue.writeBuffer(buffer, 0, new Uint32Array([paddedCount, j, k, 0]));
      sortStages.push({ buffer, group: device.createBindGroup({ layout: sortLayout, entries: [
        { binding: 0, resource: { buffer } }, { binding: 1, resource: { buffer: keyBuffer } },
        { binding: 2, resource: { buffer: orderBuffer } },
      ] }), j, k });
    }
    sortParamsBuffer = sortStages.map((stage) => stage.buffer);
    sortGroup = sortStages.map((stage) => stage.group);
  }

  return {
    setExternalSplatBuffer(buf: GPUBuffer) {
      if (!buf || buf === activeSplats) return;
      if (!external) splatBuffer.destroy();
      activeSplats = buf; external = true; activeGroup = bindGroup(orderBuffer, activeSplats);
    },
    prepareFrame(encoder: any, camera: SplatCameraUniforms, viewProj: ArrayLike<number>, view: ArrayLike<number>, count = cloud.count) {
      const n = Math.max(0, Math.min(count, cloud.count));
      cameraData.fill(0); cameraData.set(viewProj as ArrayLike<number>, 0); cameraData.set(view as ArrayLike<number>, 16);
      cameraData.set(camera.focal, 32); cameraData.set(camera.viewport, 34); cameraDataU32[36] = cloud.shBands;
      device.queue.writeBuffer(cameraBuffer, 0, cameraData);
      if (!encoder || !keyPipeline || !sortPipeline || !n) return;
      const fx = Number(view[2] ?? 0), fy = Number(view[6] ?? 0), fz = Number(view[10] ?? 1);
      const tx = Number(view[14] ?? 0);
      const sameView = !sortDirty && (fx * lastFwdX + fy * lastFwdY + fz * lastFwdZ) > 0.9999 && Math.abs(tx - lastPosT) < 1e-3;
      if (sameView) return;
      sortDirty = false; lastFwdX = fx; lastFwdY = fy; lastFwdZ = fz; lastPosT = tx;
      const keyParams = new Float32Array(20); const keyWords = new Uint32Array(keyParams.buffer); keyWords[0] = n; keyParams.set(view as ArrayLike<number>, 4);
      device.queue.writeBuffer(keyParamsBuffer, 0, keyParams);
      let pass = encoder.beginComputePass({ label: 'gaussian-splat-sort-keys' });
      pass.setPipeline(keyPipeline); pass.setBindGroup(0, keyGroup); pass.dispatchWorkgroups(Math.ceil(paddedCount / 256)); pass.end();
      let stageIndex = 0;
      for (let k = 2; k <= paddedCount; k <<= 1) for (let j = k >> 1; j > 0; j >>= 1) {
        pass = encoder.beginComputePass({ label: 'gaussian-splat-bitonic-step' });
        pass.setPipeline(sortPipeline); pass.setBindGroup(0, sortGroup[stageIndex++]); pass.dispatchWorkgroups(Math.ceil(paddedCount / 256)); pass.end();
      }
    },
    render(pass: any, camera: SplatCameraUniforms, count = cloud.count, opts: { format?: string; depthFormat?: string; sampleCount?: number; samples?: number; specular?: boolean } = {}) {
      cameraData.fill(0); cameraData.set(camera.viewProj, 0); cameraData.set(camera.view, 16);
      cameraData.set(camera.focal, 32); cameraData.set(camera.viewport, 34); cameraDataU32[36] = cloud.shBands;
      device.queue.writeBuffer(cameraBuffer, 0, cameraData);
      const samples = opts.sampleCount ?? opts.samples ?? 1;
      pass.setPipeline(getPipeline(opts.format ?? format, opts.depthFormat ?? depthFormat, samples, !!opts.specular));
      pass.setBindGroup(0, activeGroup); pass.draw(6, Math.max(0, Math.min(count, cloud.count)));
    },
    getSplatsBuffer() { return activeSplats; },
    getCloud() { return cloud; },
    updateSortPositionsFromSplats(next?: Float32Array) {
      if (next) positions.set(next.subarray(0, positions.length));
      else for (let i = 0; i < cloud.count; i++) positions.set([splatData[i*16]!, splatData[i*16+1]!, splatData[i*16+2]!, 1], i*4);
      device.queue.writeBuffer(positionBuffer, 0, positions);
    },
    updatePositions(next: Float32Array) {
      sortDirty = true;
      for (let i = 0; i < Math.min(cloud.count, next.length / 3); i++) {
        splatData.set(next.subarray(i*3, i*3+3), i*16);
        positions.set([next[i*3]!, next[i*3+1]!, next[i*3+2]!, 1], i*4);
      }
      device.queue.writeBuffer(activeSplats, 0, splatData);
      device.queue.writeBuffer(positionBuffer, 0, positions);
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
      device.queue.writeBuffer(activeSplats,0,splatData); device.queue.writeBuffer(positionBuffer,0,positions);
    },
    dispose() {
      if (!external) splatBuffer.destroy();
      positionBuffer.destroy(); shBuffer.destroy(); cameraBuffer.destroy(); keyBuffer.destroy(); orderBuffer.destroy();
      keyParamsBuffer?.destroy();
      if (Array.isArray(sortParamsBuffer)) sortParamsBuffer.forEach((buffer) => buffer?.destroy());
      else sortParamsBuffer?.destroy();
    },
  };
}
