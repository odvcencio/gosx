interface Window {
  __gosxCheckHiZ: () => Promise<unknown>;
}
// Check the complete output of the shipped shaders against CPU max filters.
window.__gosxCheckHiZ = async function() {
  const api = window.__gosx_scene3d_api;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw Error("WebGPU adapter unavailable");
  const device = await adapter.requestDevice();
  const shader = device.createShaderModule({ code: `
    @vertex fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
      let p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
      return vec4f(p[index], 0, 1);
    }
    @fragment fn depthMain(@builtin(position) p: vec4f, @builtin(sample_index) sampleIndex: u32)
        -> @builtin(frag_depth) f32 {
      let x = u32(p.x);
      let y = u32(p.y);
      if (sampleIndex == 3u && x % 37u == 0u && y % 19u == 0u) { discard; }
      return f32((x * 13u + y * 17u + sampleIndex * 29u + (x ^ y) % 23u) % 4093u + 1u) / 4096.0;
    }
  ` });
  function pipelineFor(code: string) {
    const module = device.createShaderModule({ code });
    return device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "build" } });
  }
  const reduce = await pipelineFor(api.SCENE_GPU_DRIVEN_HIZ_DOWNSAMPLE_WGSL);
  const checks = [];
  for (const samples of [1, 4]) {
    const seed = await pipelineFor(samples === 4 ? api.SCENE_GPU_DRIVEN_HIZ_SEED_MS_WGSL : api.SCENE_GPU_DRIVEN_HIZ_SEED_WGSL);
    const fill = await device.createRenderPipelineAsync({
      layout: "auto", vertex: { module: shader, entryPoint: "vertexMain" },
      fragment: { module: shader, entryPoint: "depthMain", targets: [] },
      depthStencil: { format: "depth32float", depthCompare: "always", depthWriteEnabled: true },
      multisample: { count: samples },
    });
    for (const [width, height] of [[1,1], [1,273], [17,19], [33,27], [3073,73], [1921,1081]]) {
      const pyramid = api.sceneGPUDrivenHiZLevels(width, height);
      const table = api.sceneGPUDrivenPackHiZ(width, height, pyramid.levels);
      const target = device.createTexture({ size: [width, height], sampleCount: samples, format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      const view = target.createView();
      const uniforms = device.createBuffer({ size: table.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(uniforms, 0, table);
      const bytes = pyramid.total * 4;
      const result = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = device.createCommandEncoder();
      const render = encoder.beginRenderPass({ colorAttachments: [],
        depthStencilAttachment: { view, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "store" } });
      render.setPipeline(fill);
      render.draw(3);
      render.end();
      const compute = encoder.beginComputePass();
      let dispatches = 0;
      for (let first = 0; first < pyramid.levels.length; first += 4) {
        const pipeline = first === 0 ? seed : reduce;
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: uniforms, offset: dispatches * 256, size: 80 } },
          { binding: 1, resource: { buffer: result } },
        ];
        if (first === 0) entries.push({ binding: 2, resource: view });
        compute.setPipeline(pipeline);
        compute.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
        const level = pyramid.levels[first];
        compute.dispatchWorkgroups(Math.ceil(level.width / 8), Math.ceil(level.height / 8));
        dispatches++;
      }
      compute.end();
      encoder.copyBufferToBuffer(result, 0, readback, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const actual = new Float32Array(readback.getMappedRange());
      let sourceWidth = width, sourceHeight = height;
      let source = new Float32Array(width * height);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          let farthest = 0;
          for (let sample = 0; sample < samples; sample++) {
            const depth = sample === 3 && x % 37 === 0 && y % 19 === 0 ?
              1 : ((x * 13 + y * 17 + sample * 29 + (x ^ y) % 23) % 4093 + 1) / 4096;
            farthest = Math.max(farthest, depth);
          }
          source[y * width + x] = farthest;
        }
      }
      let offset = 0;
      for (const level of pyramid.levels) {
        const outputWidth = Math.ceil(sourceWidth / 2);
        const outputHeight = Math.ceil(sourceHeight / 2);
        if (level.width !== outputWidth || level.height !== outputHeight || level.offset !== offset) {
          throw Error("depth pyramid layout mismatch");
        }
        const output = new Float32Array(outputWidth * outputHeight);
        for (let y = 0; y < outputHeight; y++) {
          const firstRow = (2 * y) * sourceWidth;
          const secondRow = Math.min(2 * y + 1, sourceHeight - 1) * sourceWidth;
          for (let x = 0; x < outputWidth; x++) {
            const left = 2 * x, right = Math.min(2 * x + 1, sourceWidth - 1);
            const farthest = Math.max(source[firstRow + left], source[firstRow + right],
              source[secondRow + left], source[secondRow + right]);
            if (actual[offset] !== farthest) {
              throw Error(`depth mismatch ${width}x${height} ${samples}x sample, word ${offset}: ${actual[offset]} != ${farthest}`);
            }
            output[y * outputWidth + x] = farthest;
            offset++;
          }
        }
        source = output;
        sourceWidth = outputWidth;
        sourceHeight = outputHeight;
      }
      checks.push({ width, height, samples, levels: pyramid.levels.length, checkedFloats: offset, dispatches });
      readback.destroy();
      uniforms.destroy();
      result.destroy();
      target.destroy();
    }
  }
  device.destroy();
  return { adapter: adapter.info.vendor, checks };
};
