async function litCreateWebGPU(canvas: HTMLCanvasElement, clearColor: readonly [number, number, number, number] = [0, 0, 0, 0]): Promise<LitDriver | null> {
  const host = window as LitRuntimeWindow;
  const gpu = (navigator as Navigator & { gpu?: LitGPU }).gpu;
  if (!gpu) return null;
  const g: LitGPU = gpu;
  // Scene3D negotiates and caches a device before touching a canvas. Reuse
  // that exact device when its probe is installed; never destroy its device.
  let device: LitGPUDevice | null = null, owned = false;
  if (host.__gosx_scene3d_webgpu_probe_ready && host.__gosx_scene3d_webgpu_probe) {
    await host.__gosx_scene3d_webgpu_probe_ready();
    const probe = host.__gosx_scene3d_webgpu_probe();
    if (probe.ready && probe.device) device = probe.device;
  } else {
    const adapter = await gpu.requestAdapter();
    if (adapter) { device = await adapter.requestDevice(); owned = true; }
  }
  if (!device) return null;
  const d = device;
  const context = canvas.getContext("webgpu") as LitGPUCanvas | null;
  if (!context) { if (owned) d.destroy(); return null; }
  const format = gpu.getPreferredCanvasFormat();
  try { context.configure({ device: d, format, alphaMode: "premultiplied", usage: 16 | 1 }); }
  catch (error) { if (owned) d.destroy(); throw error; }
  let liveRenderer: LitLiveRendererHandle | null = null;
  let liveRendererPromise: Promise<LitLiveRendererHandle | null> | null = null;
  async function ensureLiveRenderer(): Promise<LitLiveRendererHandle | null> {
    if (liveRenderer) return liveRenderer;
    if (liveRendererPromise) return liveRendererPromise;
    const Ctor = (typeof __gosxLit2DRendererWGPU !== "undefined" ? __gosxLit2DRendererWGPU?.Lit2DWebGPURenderer : undefined) ?? host.__gosx_lit2d_webgpu_renderer;
    if (!Ctor) return null;
    liveRendererPromise = (async () => {
      const renderer = new Ctor({ width: canvas.width, height: canvas.height, canvas, gpu: g, device: d, format, clearColor });
      try {
        const state = await renderer.init();
        if (closed || state.status !== "ready") {
          renderer.dispose();
          liveRendererPromise = null;
          return null;
        }
        liveRenderer = renderer;
        return renderer;
      } catch (error) {
        renderer.dispose();
        liveRendererPromise = null;
        throw error;
      }
    })();
    return liveRendererPromise;
  }
  const facts: LitFacts = { backend: "webgpu", floatTargets: true, maxTextureSize: d.limits.maxTextureDimension2D,
    maxTextures: d.limits.maxSampledTexturesPerShaderStage, rg11b10Renderable: d.features.has("rg11b10ufloat-renderable") };
  interface Pipeline { pipeline: LitGPUPipeline; buffer: LitGPUBuffer | null; samplers: readonly object[] }
  const pipelines = new Map<LitScreenMaterial, Map<string, Promise<Pipeline>>>();
  const buffers = new Set<LitGPUBuffer>();
  let textureViews = new WeakMap<LitTexture, object>();
  let textureBindings = new WeakMap<LitTexture, Set<{ pipeline: LitGPUPipeline; key: string; textures: LitTexture[] }>>();
  let viewIDs = new WeakMap<object, number>();
  const bindGroups = new Map<LitGPUPipeline, Map<string, object>>();
  let nextViewID = 1;
  function textureView(texture: LitTexture): object {
    let view = textureViews.get(texture);
    if (!view) { view = texture.createView(); textureViews.set(texture, view); }
    return view;
  }
  function viewID(view: object): number {
    let id = viewIDs.get(view);
    if (!id) { id = nextViewID++; viewIDs.set(view, id); }
    return id;
  }
  function invalidateTexture(texture: LitTexture): void {
    textureViews.delete(texture);
    const uses = textureBindings.get(texture);
    if (uses) for (const use of uses) {
      bindGroups.get(use.pipeline)?.delete(use.key);
      for (const other of use.textures) textureBindings.get(other)?.delete(use);
    }
    textureBindings.delete(texture);
  }
  let closed = false;
  d.lost.then(info => {
    if (!closed) canvas.dispatchEvent(new CustomEvent("gosx:lit2d:lost", { detail: { message: info.message } }));
  });
  function pipeline(material: LitScreenMaterial, output: string, depth: boolean): Promise<Pipeline> {
    let variants = pipelines.get(material);
    if (!variants) { variants = new Map(); pipelines.set(material, variants); }
    const key = output + ":" + depth;
    const previous = variants.get(key); if (previous) return previous;
    const pending = (async () => {
      const layout = material.layout, entries: object[] = [];
      let buffer: LitGPUBuffer | null = null;
      if (layout.uniformBlock.fields.length) {
        buffer = d.createBuffer({ size: Math.max(16, layout.uniformBlock.size), usage: 64 | 8 }); // UNIFORM | COPY_DST
        buffers.add(buffer);
        entries.push({ binding: layout.wgsl.binding, visibility: 2, buffer: { type: "uniform" } });
      }
      const samplers: object[] = [];
      for (const t of layout.textures) {
        if (t.wgsl.group !== 0) throw new Error("lit2d: screen bindings must use group 0");
        const nearest = t.sampleMode === "load";
        if (!nearest && (t.format === "rgba32float" || t.format === "r32float") && !d.features.has("float32-filterable")) throw new Error("lit2d: float32 texture filtering unavailable");
        entries.push({ binding: t.wgsl.textureBinding, visibility: 2, texture: { sampleType: nearest ? "unfilterable-float" : "float" } });
        entries.push({ binding: t.wgsl.samplerBinding, visibility: 2, sampler: { type: nearest ? "non-filtering" : "filtering" } });
        samplers.push(d.createSampler({ minFilter: nearest ? "nearest" : "linear", magFilter: nearest ? "nearest" : "linear" }));
      }
      const bgl = d.createBindGroupLayout({ entries }), module = d.createShaderModule({ code: material.wgsl });
      const blend = layout.pipeline?.blend ?? "alpha";
      const state = blend === "opaque" ? {} : { blend: {
        color: { operation: "add", srcFactor: blend === "premultiplied" ? "one" : "src-alpha", dstFactor: blend === "additive" ? "one" : "one-minus-src-alpha" },
        alpha: { operation: "add", srcFactor: "one", dstFactor: blend === "additive" ? "one" : "one-minus-src-alpha" },
      } };
      const p = await d.createRenderPipelineAsync({
        layout: d.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        vertex: { module, entryPoint: layout.entryPoints.vertex },
        fragment: { module, entryPoint: layout.entryPoints.fragment, targets: [{ format: output, ...state }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        ...(depth ? { depthStencil: { format: "depth24plus", depthWriteEnabled: !!layout.pipeline?.depthWrite, depthCompare: layout.pipeline?.depthTest ? "less-equal" : "always" } } : {}),
      });
      return { pipeline: p, buffer, samplers };
    })();
    variants.set(key, pending);
    return pending;
  }
  return {
    facts,
    async submitLitFrame(bytes) {
      const renderer = await ensureLiveRenderer();
      if (!renderer) throw new Error("lit2d: live textured renderer unavailable");
      if (!renderer.renderFrame(bytes).rendered) throw new Error("lit2d: live textured renderer unavailable");
    },
    createTarget(name, spec) {
      // COPY_SRC | COPY_DST | TEXTURE_BINDING | RENDER_ATTACHMENT. Depth
      // textures cannot receive queue.writeTexture; R1 never uploads them.
      const usage = spec.format === "depth24plus" ? 4 | 16 : 1 | 2 | 4 | (spec.sampledOnly ? 0 : 16);
      const texture = d.createTexture({ label: "lit2d/" + name, size: [spec.width, spec.height, 1], format: spec.format, usage });
      return { ...spec, name, texture, bytes: spec.width * spec.height * LIT_FORMAT_BYTES[spec.format], destroy() { invalidateTexture(texture); texture.destroy(); } };
    },
    upload(target, bytes) {
      if (!target.texture || bytes.byteLength !== target.bytes || target.format === "depth24plus") throw new Error("lit2d: invalid upload");
      d.queue.writeTexture({ texture: target.texture }, bytes, { bytesPerRow: target.width * LIT_FORMAT_BYTES[target.format], rowsPerImage: target.height }, { width: target.width, height: target.height });
    },
    uploadRect(target, bytes, x, y, width, height) {
      if (!target.texture || target.format === "depth24plus" || x < 0 || y < 0 || width < 1 || height < 1 || x + width > target.width || y + height > target.height
        || bytes.byteLength !== width * height * LIT_FORMAT_BYTES[target.format]) throw new Error("lit2d: invalid rectangle upload");
      d.queue.writeTexture({ texture: target.texture, origin: { x, y } }, bytes, { bytesPerRow: width * LIT_FORMAT_BYTES[target.format], rowsPerImage: height }, { width, height });
    },
    async run(material, target, inputs, uniforms = {}, depth) {
      litValidateScreen(material, facts);
      if (closed) throw new Error("lit2d: device disposed");
      litValidatePass(target, inputs, depth);
      const state = material.layout.pipeline;
      if ((state?.depthTest || state?.depthWrite) && !depth?.texture) throw new Error("lit2d: screen pass requires a depth target");
      const p = await pipeline(material, target?.format ?? format, !!depth);
      if (closed) throw new Error("lit2d: device disposed");
      const width = target?.width ?? canvas.width, height = target?.height ?? canvas.height;
      const entries: object[] = [];
      const inputTextures: LitTexture[] = [];
      const inputViews: object[] = [];
      if (p.buffer) {
        d.queue.writeBuffer(p.buffer, 0, litScreenUniforms(material.layout, uniforms, width, height));
        entries.push({ binding: material.layout.wgsl.binding, resource: { buffer: p.buffer } });
      }
      material.layout.textures.forEach((t, i) => {
        const input = inputs[t.name]; if (!input?.texture) throw new Error("lit2d: missing texture " + t.name);
        const view = textureView(input.texture);
        inputTextures.push(input.texture); inputViews.push(view);
        entries.push({ binding: t.wgsl.textureBinding, resource: view });
        entries.push({ binding: t.wgsl.samplerBinding, resource: p.samplers[i] });
      });
      const encoder = d.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: textureView(target?.texture ?? context.getCurrentTexture()), loadOp: "load", storeOp: "store" }],
        ...(depth?.texture ? { depthStencilAttachment: { view: textureView(depth.texture), depthLoadOp: depth.depthInitialized ? "load" : "clear", depthClearValue: 1, depthStoreOp: "store" } } : {}) });
      pass.setPipeline(p.pipeline);
      let groups = bindGroups.get(p.pipeline);
      if (!groups) { groups = new Map(); bindGroups.set(p.pipeline, groups); }
      const groupKey = inputViews.map(viewID).join(",");
      let group = groups.get(groupKey);
      if (!group) {
        group = d.createBindGroup({ layout: p.pipeline.getBindGroupLayout(0), entries });
        groups.set(groupKey, group);
        const use = { pipeline: p.pipeline, key: groupKey, textures: Array.from(new Set(inputTextures)) };
        for (const texture of use.textures) {
          let uses = textureBindings.get(texture);
          if (!uses) { uses = new Set(); textureBindings.set(texture, uses); }
          uses.add(use);
        }
      }
      pass.setBindGroup(0, group);
      pass.draw(3); pass.end(); d.queue.submit([encoder.finish()]);
      if (depth) depth.depthInitialized = true;
    },
    async capture(target) {
      if (target?.format === "depth24plus") throw new Error("lit2d: depth24plus has no portable byte representation");
      const width = target?.width ?? canvas.width, height = target?.height ?? canvas.height;
      const stride = width * (target ? LIT_FORMAT_BYTES[target.format] : 4);
      const pitch = Math.ceil(stride / 256) * 256;
      const buffer = d.createBuffer({ size: pitch * height, usage: 1 | 8 }); // MAP_READ | COPY_DST
      try {
        const encoder = d.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: target?.texture ?? context.getCurrentTexture() }, { buffer, bytesPerRow: pitch, rowsPerImage: height }, { width, height });
        d.queue.submit([encoder.finish()]); await buffer.mapAsync(1);
        const mapped = new Uint8Array(buffer.getMappedRange()), bytes = new Uint8Array(stride * height);
        const bgra = !target && format.startsWith("bgra");
        for (let y = 0; y < height; y++) {
          const row = mapped.subarray(y * pitch, y * pitch + stride);
          bytes.set(row, y * stride);
          if (bgra) for (let x = y * width * 4; x < (y + 1) * width * 4; x += 4) { const r = bytes[x]!; bytes[x] = bytes[x + 2]!; bytes[x + 2] = r; }
        }
        buffer.unmap(); return bytes;
      } finally { buffer.destroy(); }
    },
    dispose() { closed = true; liveRenderer?.dispose(); liveRenderer = null; liveRendererPromise = null; for (const buffer of buffers) buffer.destroy(); buffers.clear(); pipelines.clear(); bindGroups.clear(); textureViews = new WeakMap(); textureBindings = new WeakMap(); viewIDs = new WeakMap(); context.unconfigure(); if (owned) d.destroy(); },
  };
}
