// Binding and draw setup for the two complete Selena post emissions.
// The unused scene-depth slots stay reserved by Selena's binding contract.
function wgpuPostCachedBindGroup(device: any, owner: any, layout: any, entries: any) {
  var cache = owner.bgCache;
  if (cache && cache.layout === layout && cache.ids.length === entries.length) { var match = true; for (var ci = 0; ci < entries.length && match; ci++) { var res = entries[ci].resource; if (cache.ids[ci] !== (res && res.buffer ? res.buffer : res)) match = false; } if (match) return cache.bg; }
  var ids: any[] = []; for (var ii = 0; ii < entries.length; ii++) { var r = entries[ii].resource; ids.push(r && r.buffer ? r.buffer : r); }
  var bg = device.createBindGroup({ layout: layout, entries: entries }); owner.bgCache = { layout: layout, ids: ids, bg: bg }; return bg;
}
function wgpuPostKeyOwner(map: Map<string, any>, key: string) { var owner = map.get(key); if (!owner) { owner = {}; map.set(key, owner); } return owner; }
function wgpuPostParamScratch(bufs: Record<string, Float32Array>, key: string, data: any): Float32Array {
  if (data instanceof Float32Array) return data; var n = data.length, scratch = bufs[key]; if (!scratch || scratch.length !== n) scratch = bufs[key] = new Float32Array(n); for (var pi = 0; pi < n; pi++) scratch[pi] = data[pi]; return scratch;
}
function wgpuPostBlitBindGroup(device: any, cache: WeakMap<object, any>, fallbackOwner: any, layout: any, sampler: any, inputView: any) {
  var owner = fallbackOwner;
  if (inputView && typeof inputView === "object") { owner = cache.get(inputView); if (!owner) { owner = {}; cache.set(inputView, owner); } }
  return wgpuPostCachedBindGroup(device, owner, layout, [{ binding: 0, resource: inputView }, { binding: 1, resource: sampler }]);
}
function wgpuCreateBuiltinSelenaPost(host: any) {
  const layouts: any[] = [];
  const uploads = new Map<string, { buffer: any; values: number[] }>();
  const bgOwners = new Map<string, any>();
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
    host.fullscreenPass(encoder, host.getPipeline(name, src, bgl, format), wgpuPostCachedBindGroup(host.device, wgpuPostKeyOwner(bgOwners, slot), bgl, entries), outV, { vertexCount: 3 });
  }
  return { layout, run };
}
function wgpuCreateSelenaPostBridge(selenaState: any) { var fn: any = (m: any, o: any, ctx: any) => sceneSelenaUniformData(m, o, ctx, selenaState.frame); fn._selenaState = selenaState; return fn; }
function wgpuResolveSelenaPostBGL(device: any, baseBGL: any, effect: any) {
  var textures: any = effect?.shaderLayout?.textures;
  if (!Array.isArray(textures) || !textures.length) return baseBGL;
  var sig: string = textures.map((t: any) => [t.wgsl?.textureBinding, t.wgsl?.samplerBinding, t.sampleMode, t.format, t.dimension].join(":")).join("|");
  var cache: any = (baseBGL._ext ??= new Map());
  if (cache.has(sig)) return cache.get(sig);
  var V: number = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
  var entries: any[] = [
    { binding: 0, visibility: V, texture: { sampleType: "float" } }, { binding: 1, visibility: V, sampler: {} },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } }, { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
    { binding: 4, visibility: V, buffer: { type: "uniform" } },
  ];
  textures.forEach((t: any, i: number) => {
    entries.push({ binding: t.wgsl?.textureBinding ?? (5 + i * 2), visibility: V, texture: sceneSelenaWGPUTextureLayout(t) });
    entries.push({ binding: t.wgsl?.samplerBinding ?? (6 + i * 2), visibility: V, sampler: (t.sampleMode === "load" || t.format === "r32float" || t.format === "rgba32float") ? { type: "non-filtering" } : {} });
  });
  var bgl: any = device.createBindGroupLayout({ label: "gosx-selena-post-ext", entries });
  cache.set(sig, bgl); return bgl;
}
function wgpuBuildSelenaPostEntries(entries: any[], effect: any, packFn: any) {
  if (!effect?.shaderLayout?.textures?.length || !packFn?._selenaState?.textureContext) return entries;
  sceneWebGPUAppendSelenaTextures(packFn._selenaState.textureContext, { customUniforms: effect.uniforms || {} }, effect.shaderLayout.textures, entries, []);
  return entries;
}
