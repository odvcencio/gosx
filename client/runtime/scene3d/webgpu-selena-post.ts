// Binding and draw setup for the two complete Selena post emissions.
// The unused scene-depth slots stay reserved by Selena's binding contract.
function wgpuCreateBuiltinSelenaPost(host: any) {
  const layouts: any[] = [];
  const uploads = new Map<string, { buffer: any; values: number[] }>();
  const groups = new Map<string, { bgl: any; input: any; buffer: any; group: any }>(); // one bind group per pass name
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
  function run(encoder: any, name: string, src: string, data: number[], inV: any, outV: any, format?: string) {
    const compose = name === "toneMapping", bgl = layout(compose);
    const buf = host.getParamBuffer(name, data.length * 4);
    const previous = uploads.get(name);
    if (!previous || previous.buffer !== buf || data.some((value, i) => !Object.is(value, previous.values[i]))) {
      host.device.queue.writeBuffer(buf, 0, new Float32Array(data));
      uploads.set(name, { buffer: buf, values: data });
    }
    const entries: any[] = [{ binding: 0, resource: inV }, { binding: 1, resource: host.sampler }, { binding: 4, resource: { buffer: buf } }];
    // Browser bloom is already composed. Bind a valid sampled input to
    // Selena's bloom slots with intensity zero; no dummy texture needed.
    if (compose) entries.push({ binding: 5, resource: inV }, { binding: 6, resource: host.sampler });
    let cached = groups.get(name);
    if (!cached || cached.bgl !== bgl || cached.input !== inV || cached.buffer !== buf) groups.set(name, cached = { bgl, input: inV, buffer: buf, group: host.device.createBindGroup({ layout: bgl, entries }) });
    host.fullscreenPass(encoder, host.getPipeline(name, src, bgl, format), cached.group, outV, { vertexCount: 3 });
  }
  return { layout, run };
}
