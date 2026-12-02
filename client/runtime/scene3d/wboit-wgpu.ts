// Opt-in McGuire-Bavoil Weighted-Blended Order-Independent Transparency (WBOIT) for WebGPU.
// Designed for the lazy bootstrap-feature-scene3d-postfx-webgpu.js chunk.
//
// Targets:
//   - accumTex  (rgba16float): premultiplied weighted RGB + weighted alpha
//   - revealTex (r8unorm):     transmittance product prod(1 - alpha_i)

const WGSL_WBOIT_WEIGHT_FNS = [
  "// McGuire-Bavoil 2013 depth-weighted WBOIT weight, clamped to f16-safe range.",
  "fn gosxWBOITWeight(viewZ: f32, alpha: f32, weightPower: f32, depthScale: f32) -> f32 {",
  "    let a = clamp(alpha, 0.0, 1.0);",
  "    let z = clamp(abs(viewZ) * max(depthScale, 0.001) * 0.01, 0.0, 1.0);",
  "    let w = pow(min(1.0, a * 10.0) + 0.01, 3.0) * 1e4 * pow(max(0.05, 1.0 - z * 0.9), clamp(weightPower, 0.5, 8.0));",
  "    return clamp(a * w, 0.01, 3000.0);",
  "}",
].join("\n");

const WGSL_WBOIT_ACCUM_FRAGMENT = [
  "struct WBOITAccumOutput { @location(0) accum: vec4f, @location(1) reveal: vec4f };",
  WGSL_WBOIT_WEIGHT_FNS,
  "fn gosxWBOITOutputs(premulColor: vec3f, alpha: f32, viewZ: f32, weightPower: f32, depthScale: f32) -> WBOITAccumOutput {",
  "    let a = clamp(alpha, 0.0, 1.0);",
  "    let w = gosxWBOITWeight(viewZ, a, weightPower, depthScale);",
  "    return WBOITAccumOutput(vec4f(premulColor * w, a * w), vec4f(a, 0.0, 0.0, 1.0));",
  "}",
].join("\n");

const WGSL_WBOIT_FULLSCREEN_VERTEX = [
  "struct WBOITVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };",
  "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> WBOITVertexOut {",
  "    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));",
  "    var out: WBOITVertexOut;",
  "    out.position = vec4f(p[i], 0.0, 1.0);",
  "    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);",
  "    return out;",
  "}",
].join("\n");

const WGSL_WBOIT_RESOLVE_FRAGMENT = [
  "struct WBOITParams { opacity: f32, weightPower: f32, depthScale: f32, _pad: f32 };",
  "@group(0) @binding(0) var accumTex: texture_2d<f32>;",
  "@group(0) @binding(1) var revealTex: texture_2d<f32>;",
  "@group(0) @binding(2) var opaqueTex: texture_2d<f32>;",
  "@group(0) @binding(3) var linearSamp: sampler;",
  "@group(0) @binding(4) var<uniform> params: WBOITParams;",
  "",
  "fn wboitMax3(v: vec3f) -> f32 { return max(v.x, max(v.y, v.z)); }",
  "",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let opaque = textureSampleLevel(opaqueTex, linearSamp, uv, 0.0);",
  "    let accum = textureSampleLevel(accumTex, linearSamp, uv, 0.0);",
  "    let revealage = textureSampleLevel(revealTex, linearSamp, uv, 0.0).r;",
  "    if (revealage >= 0.9999 || accum.a <= 1e-5) { return opaque; }",
  "    let safeAccum = clamp(accum, vec4f(0.0), vec4f(65000.0));",
  "    let avgColor = safeAccum.rgb / max(safeAccum.a, 1e-5);",
  "    let coverage = clamp((1.0 - revealage) * clamp(params.opacity, 0.0, 1.0), 0.0, 1.0);",
  "    return vec4f(mix(opaque.rgb, avgColor, coverage), opaque.a);",
  "}",
].join("\n");

function wgpuWBOITBlendTargets(revealFormat: string = "r8unorm") {
  const safeRevealFormat = revealFormat === "r16float" || revealFormat === "rgba8unorm" ? revealFormat : "r8unorm";
  return [
    {
      format: "rgba16float",
      blend: {
        color: { operation: "add", srcFactor: "one", dstFactor: "one" },
        alpha: { operation: "add", srcFactor: "one", dstFactor: "one" },
      },
    },
    {
      format: safeRevealFormat,
      blend: {
        color: { operation: "add", srcFactor: "zero", dstFactor: "one-minus-src" },
        alpha: { operation: "add", srcFactor: "zero", dstFactor: "one-minus-src" },
      },
    },
  ];
}

function wboitToNum(val: any, def: number): number {
  if (typeof sceneNumber === "function") return sceneNumber(val, def);
  const n = Number(val);
  return Number.isFinite(n) ? n : def;
}

function wboitCreatePipeline(helpers: any, device: any, kind: "render" | "compute", desc: any) {
  const fn = (helpers && helpers.wgpuCreateValidatedPipeline) || (typeof wgpuCreateValidatedPipeline === "function" ? wgpuCreateValidatedPipeline : null);
  return fn ? fn(device, kind, desc) : device.createRenderPipeline(desc);
}

function wboitRequirePipeline(helpers: any, p: any) {
  const fn = (helpers && helpers.wgpuRequirePipeline) || (typeof wgpuRequirePipeline === "function" ? wgpuRequirePipeline : null);
  return fn ? fn(p) : p;
}

function wboitEnsurePipelines(st: any, r: any, outputFormat: string): void {
  const device = r.device;
  if (!st.linearSampler) {
    st.linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  }
  if (!st.resolveLayout || st.resolvePipeline?._format !== outputFormat) {
    if (!st.resolveLayout) {
      st.resolveLayout = device.createBindGroupLayout({
        label: st.labelPrefix + "resolve",
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        ],
      });
      st.paramBuffer = device.createBuffer({ label: st.labelPrefix + "params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    const mod = device.createShaderModule({ label: st.labelPrefix + "resolve", code: WGSL_WBOIT_FULLSCREEN_VERTEX + "\n" + WGSL_WBOIT_RESOLVE_FRAGMENT });
    st.resolvePipeline = wboitCreatePipeline(st.helpers, device, "render", {
      label: st.labelPrefix + "resolve",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.resolveLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: outputFormat }] },
      primitive: { topology: "triangle-list" },
    });
    if (st.resolvePipeline) st.resolvePipeline._format = outputFormat;
  }
}

function wboitDestroyTargets(st: any): void {
  if (st.accumTex && typeof st.accumTex.destroy === "function") st.accumTex.destroy();
  if (st.revealTex && typeof st.revealTex.destroy === "function") st.revealTex.destroy();
  if (st.compositeTex && typeof st.compositeTex.destroy === "function") st.compositeTex.destroy();
  st.accumTex = st.accumView = st.revealTex = st.revealView = st.compositeTex = st.compositeView = null;
  st.compositeFormat = "";
  st.curW = st.curH = 0;
}

function wboitEnsureTargets(st: any, device: any, width: number, height: number, revealFormatOverride?: string): void {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  const targetReveal = (revealFormatOverride === "r16float" || revealFormatOverride === "rgba8unorm" || revealFormatOverride === "r8unorm")
    ? revealFormatOverride
    : st.curRevealFormat;
  if (st.accumTex && st.revealTex && st.curW === w && st.curH === h && st.curRevealFormat === targetReveal) return;
  wboitDestroyTargets(st);
  st.curRevealFormat = targetReveal;
  st.accumTex = device.createTexture({
    label: st.labelPrefix + "accum",
    size: [w, h, 1],
    format: "rgba16float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.accumView = st.accumTex.createView();
  st.revealTex = device.createTexture({
    label: st.labelPrefix + "reveal",
    size: [w, h, 1],
    format: st.curRevealFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.revealView = st.revealTex.createView();
  st.curW = w;
  st.curH = h;
}

function wboitEnsureCompositeView(st: any, device: any, width: number, height: number, outputFormat: string) {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  if (st.compositeTex && st.curW === w && st.curH === h && st.compositeFormat === outputFormat) return st.compositeView;
  if (st.compositeTex && typeof st.compositeTex.destroy === "function") st.compositeTex.destroy();
  st.compositeTex = device.createTexture({
    label: st.labelPrefix + "composite",
    size: [w, h, 1],
    format: outputFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  st.compositeView = st.compositeTex.createView();
  st.compositeFormat = outputFormat;
  return st.compositeView;
}

function wboitBeginAccumPass(st: any, encoder: any, depthView: any, width: number, height: number, allowNoDepth: boolean, revealFormat?: string) {
  if (st.disposed || !encoder || (!depthView && !allowNoDepth)) return null;
  const r = st.resources();
  wboitEnsureTargets(st, r.device, width, height, revealFormat);
  const passDesc: Record<string, any> = {
    label: st.labelPrefix + "accum",
    colorAttachments: [
      { view: st.accumView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } },
      { view: st.revealView, loadOp: "clear", storeOp: "store", clearValue: { r: 1, g: 1, b: 1, a: 1 } },
    ],
  };
  if (depthView) passDesc.depthStencilAttachment = { view: depthView, depthReadOnly: true };
  st.accumPassesRun++;
  return encoder.beginRenderPass(passDesc);
}

function wboitRunResolve(st: any, encoder: any, opaqueView: any, outputView: any, effect: any, opts: { width: number; height: number; outputFormat: string }): boolean {
  if (st.disposed || !encoder || !opaqueView || !outputView) return false;
  const r = st.resources();
  const device = r.device;
  wboitEnsurePipelines(st, r, opts.outputFormat);
  wboitEnsureTargets(st, device, opts.width, opts.height);

  st.resolveFloats[0] = wboitToNum(effect && effect.opacity, 1.0);
  st.resolveFloats[1] = wboitToNum(effect && effect.weightPower, 3.0);
  st.resolveFloats[2] = wboitToNum(effect && effect.depthScale, 1.0);
  st.resolveFloats[3] = 0;
  device.queue.writeBuffer(st.paramBuffer, 0, st.resolveFloats);

  const pass = encoder.beginRenderPass({
    label: st.labelPrefix + "resolve",
    colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
  });
  pass.setPipeline(wboitRequirePipeline(st.helpers, st.resolvePipeline));
  pass.setBindGroup(0, device.createBindGroup({
    layout: st.resolveLayout,
    entries: [
      { binding: 0, resource: st.accumView },
      { binding: 1, resource: st.revealView },
      { binding: 2, resource: opaqueView },
      { binding: 3, resource: st.linearSampler },
      { binding: 4, resource: { buffer: st.paramBuffer } },
    ],
  }));
  pass.draw(3);
  pass.end();
  st.resolvePassesRun++;
  return true;
}

function wgpuCreateWBOIT(resources: () => any, helpers?: any, opts?: { revealFormat?: string; labelPrefix?: string }) {
  const initReveal = (opts && (opts.revealFormat === "r16float" || opts.revealFormat === "rgba8unorm")) ? opts.revealFormat : "r8unorm";
  const st: any = {
    resources,
    helpers,
    resolvePipeline: null,
    resolveLayout: null,
    paramBuffer: null,
    accumTex: null,
    accumView: null,
    revealTex: null,
    revealView: null,
    compositeTex: null,
    compositeView: null,
    compositeFormat: "",
    linearSampler: null,
    curW: 0,
    curH: 0,
    curRevealFormat: initReveal,
    disposed: false,
    accumPassesRun: 0,
    resolvePassesRun: 0,
    labelPrefix: (opts && opts.labelPrefix) || "gosx-wboit-",
    resolveFloats: new Float32Array(4),
  };

  return {
    prepare: function(width: number, height: number, outputFormat: string = "rgba16float", revealFormat?: string) {
      if (st.disposed) return;
      const r = resources();
      wboitEnsurePipelines(st, r, outputFormat);
      if (width > 0 && height > 0) wboitEnsureTargets(st, r.device, width, height, revealFormat);
    },
    pipelineTargets: function(revealFormat?: string) {
      return wgpuWBOITBlendTargets(revealFormat || st.curRevealFormat);
    },
    beginAccumulationPass: function(encoder: any, depthView: any, width: number, height: number, allowNoDepth: boolean = false, revealFormat?: string) {
      return wboitBeginAccumPass(st, encoder, depthView, width, height, allowNoDepth, revealFormat);
    },
    resolve: function(encoder: any, opaqueView: any, outputView: any, effect: any, width: number, height: number, outputFormat: string = "rgba16float") {
      return wboitRunResolve(st, encoder, opaqueView, outputView, effect, { width, height, outputFormat });
    },
    ensureCompositeView: function(width: number, height: number, outputFormat: string = "rgba16float") {
      if (st.disposed) return null;
      return wboitEnsureCompositeView(st, resources().device, width, height, outputFormat);
    },
    views: function() { return { accumView: st.accumView, revealView: st.revealView, compositeView: st.compositeView }; },
    stats: function() {
      return { width: st.curW, height: st.curH, revealFormat: st.curRevealFormat, accumPassesRun: st.accumPassesRun, resolvePassesRun: st.resolvePassesRun, disposed: st.disposed };
    },
    isDisposed: function() { return st.disposed; },
    dispose: function() {
      if (st.disposed) return;
      st.disposed = true;
      wboitDestroyTargets(st);
      if (st.paramBuffer && typeof st.paramBuffer.destroy === "function") { st.paramBuffer.destroy(); st.paramBuffer = null; }
      st.linearSampler = st.resolveLayout = st.resolvePipeline = null;
    },
  };
}

const wboitControllersByDevice = new WeakMap<object, ReturnType<typeof wgpuCreateWBOIT>>();
const wboitActiveControllers = new Set<ReturnType<typeof wgpuCreateWBOIT>>();

function wboitGetController(device: any, opts?: { revealFormat?: string; labelPrefix?: string }) {
  if (!device || typeof device !== "object") return null;
  let ctrl = wboitControllersByDevice.get(device);
  if (!ctrl || ctrl.isDisposed()) {
    ctrl = wgpuCreateWBOIT(() => ({ device }), undefined, opts);
    wboitControllersByDevice.set(device, ctrl);
    wboitActiveControllers.add(ctrl);
  }
  return ctrl;
}

function wboitDispose(device?: any): void {
  if (device && typeof device === "object") {
    const ctrl = wboitControllersByDevice.get(device);
    if (ctrl) {
      ctrl.dispose();
      wboitActiveControllers.delete(ctrl);
      wboitControllersByDevice.delete(device);
    }
    return;
  }
  for (const ctrl of Array.from(wboitActiveControllers)) {
    ctrl.dispose();
  }
  wboitActiveControllers.clear();
}

function wboitResolvePassEffect(ctx: any) {
  return ctx.effect || {
    opacity: ctx.opacity !== undefined ? ctx.opacity : 1.0,
    weightPower: ctx.weightPower !== undefined ? ctx.weightPower : 3.0,
    depthScale: ctx.depthScale !== undefined ? ctx.depthScale : 1.0,
  };
}

function wboitBuildPassTargets(ctrl: any, revealFormat: string | undefined, width: number, height: number) {
  const views = ctrl.views();
  const blendTargets = ctrl.pipelineTargets(revealFormat);
  return {
    views,
    targets: {
      wboit: true,
      fragmentEntryPoint: "fragmentMainWBOIT",
      doubleSidedEntryPoint: "fragmentMainWBOITDoubleSided",
      targets: blendTargets,
      accumView: views.accumView,
      revealView: views.revealView,
      accumFormat: "rgba16float",
      revealFormat: blendTargets[1]?.format || "r8unorm",
      width,
      height,
    },
  };
}

function wboitRenderTransparentPass(ctx: any): Record<string, unknown> {
  if (!ctx) return { ok: false, rendered: false, reason: "missing-context" };
  const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
  const encoder = ctx.encoder || null;
  if (!device || !encoder) {
    return { ok: false, rendered: false, reason: !device ? "missing-device" : "missing-encoder" };
  }
  const width = Math.max(1, (ctx.width || ctx.scaledW || ctx.viewportWidth || 1280) | 0);
  const height = Math.max(1, (ctx.height || ctx.scaledH || ctx.viewportHeight || 720) | 0);
  const outputFormat = typeof ctx.outputFormat === "string" ? ctx.outputFormat : "rgba16float";
  const revealFormat = typeof ctx.revealFormat === "string" ? ctx.revealFormat : undefined;

  const ctrl = ctx.controller || wboitGetController(device, revealFormat ? { revealFormat } : undefined);
  if (!ctrl) return { ok: false, rendered: false, reason: "missing-controller" };

  ctrl.prepare(width, height, outputFormat, revealFormat);
  const accumPass = ctrl.beginAccumulationPass(encoder, ctx.depthView || null, width, height, !ctx.depthView, revealFormat);
  if (!accumPass) return { ok: false, rendered: false, reason: "accum-pass-failed" };

  const { views, targets } = wboitBuildPassTargets(ctrl, revealFormat, width, height);
  if (typeof ctx.drawTransparent === "function") ctx.drawTransparent(accumPass, targets);
  accumPass.end();

  const opaqueView = ctx.opaqueView || ctx.colorView || null;
  let outputView = ctx.outputView || ctx.targetView || null;
  if (opaqueView && (!outputView || outputView === opaqueView)) {
    outputView = ctrl.ensureCompositeView(width, height, outputFormat);
  }
  const resolved = Boolean(opaqueView && outputView && ctrl.resolve(encoder, opaqueView, outputView, wboitResolvePassEffect(ctx), width, height, outputFormat));

  return {
    ok: true,
    rendered: true,
    resolved,
    accumView: views.accumView,
    revealView: views.revealView,
    outputView: outputView || opaqueView,
    targets,
    width,
    height,
    stats: ctrl.stats(),
    controller: ctrl,
  };
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_wboit_wgpu_api = {
    WGSL_WBOIT_WEIGHT_FNS,
    WGSL_WBOIT_ACCUM_FRAGMENT,
    WGSL_WBOIT_FULLSCREEN_VERTEX,
    WGSL_WBOIT_RESOLVE_FRAGMENT,
    wgpuWBOITBlendTargets,
    wgpuCreateWBOIT,
    getController: wboitGetController,
    renderTransparentPass: wboitRenderTransparentPass,
    dispose: wboitDispose,
  };
}
