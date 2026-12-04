async function bakeDetail(wgsl: string, size: number, seed: number) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("The texture bake needs a WebGPU adapter");
  const device = await adapter.requestDevice();
  try {
    const module = device.createShaderModule({ label: "Elio terrain detail", code: wgsl });
    const levels = [];
    let texels = 0;
    for (let width = size; width > 0; width >>= 1) {
      levels.push({ width, offset: texels });
      texels += width * width;
    }
    const usage = GPUBufferUsage;
    const relief = device.createBuffer({ label: "relief", size: size * size * 4, usage: usage.STORAGE });
    const detail = device.createBuffer({ label: "detail mips", size: texels * 16, usage: usage.STORAGE | usage.COPY_SRC });
    const readback = device.createBuffer({ size: detail.size, usage: usage.COPY_DST | usage.MAP_READ });
    const entries = ["bakeRelief", "bakeDetail", "filterMip"];
    const pipelines = await Promise.all(entries.map(entryPoint =>
      device.createComputePipelineAsync({ label: entryPoint, layout: "auto", compute: { module, entryPoint } })));
    device.pushErrorScope("validation");
    const encoder = device.createCommandEncoder({ label: "Bake terrain detail" });
    function dispatch(pipeline: GPUComputePipeline, width: number, source: number, destination: number, buffers: [number, GPUBuffer][]) {
      const params = device.createBuffer({ size: 16, usage: usage.UNIFORM | usage.COPY_DST });
      device.queue.writeBuffer(params, 0, new Uint32Array([width, source, destination, seed]));
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: ([[0, params], ...buffers] as [number, GPUBuffer][]).map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      });
      const pass = encoder.beginComputePass({ label: pipeline.label });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(width / 8));
      pass.end();
    }
    const start = performance.now();
    dispatch(pipelines[0], size, 0, 0, [[1, relief]]);
    dispatch(pipelines[1], size, 0, 0, [[1, relief], [2, detail]]);
    for (let level = 1; level < levels.length; level++) {
      const { width, offset } = levels[level];
      dispatch(pipelines[2], width, levels[level - 1].offset, offset, [[2, detail]]);
    }
    encoder.copyBufferToBuffer(detail, 0, readback, 0, detail.size);
    device.queue.submit([encoder.finish()]);
    const error = await device.popErrorScope();
    if (error) throw new Error(error.message);
    await readback.mapAsync(GPUMapMode.READ);
    const ms = performance.now() - start;
    const bytes = new Uint8Array(readback.getMappedRange());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    readback.unmap();
    return { encoded: btoa(binary), vendor: adapter.info?.vendor || "", architecture: adapter.info?.architecture || "", ms };
  } finally {
    device.destroy();
  }
}
