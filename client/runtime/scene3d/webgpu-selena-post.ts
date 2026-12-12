// Binding and draw setup for the two complete Selena post emissions.
// The unused scene-depth slots stay reserved by Selena's binding contract.
function wgpuCreateBuiltinSelenaPost(host: any) {
  const layouts: any[] = [];
  const uploads = new Map<string, { buffer: any; values: number[] }>();
  function layout(compose: boolean) {
    const index = compose ? 1 : 0;
    return layouts[index] || (layouts[index] = host.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform", minBindingSize: compose ? 48 : 16 } },
        ...(compose ? [
          { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        ] : []),
      ],
    }));
  }
  function run(encoder: any, name: string, src: string, data: number[], inV: any, outV: any, format?: string, key?: string) {
    const compose = name === "toneMapping", bgl = layout(compose);
    // Repeated occurrences in one chain need distinct parameter buffers:
    // every write lands before submission, so a shared buffer would make
    // all passes read the last occurrence's values.
    const slot = key || name;
    const buf = host.getParamBuffer(slot, data.length * 4);
    const previous = uploads.get(slot);
    if (!previous || previous.buffer !== buf || data.some((value, i) => !Object.is(value, previous.values[i]))) {
      host.device.queue.writeBuffer(buf, 0, new Float32Array(data));
      uploads.set(slot, { buffer: buf, values: data });
    }
    const entries: any[] = [{ binding: 0, resource: inV }, { binding: 1, resource: host.sampler }, { binding: 4, resource: { buffer: buf } }];
    // Browser bloom is already composed. Bind a valid sampled input to
    // Selena's bloom slots with intensity zero; no dummy texture needed.
    if (compose) entries.push({ binding: 5, resource: inV }, { binding: 6, resource: host.sampler });
    host.fullscreenPass(encoder, host.getPipeline(name, src, bgl, format), host.device.createBindGroup({ layout: bgl, entries }), outV, { vertexCount: 3 });
  }
  return { layout, run };
}
