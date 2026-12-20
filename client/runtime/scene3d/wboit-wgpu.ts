// Opt-in McGuire-Bavoil Weighted-Blended Order-Independent Transparency (WBOIT) for WebGPU.
// Designed for the lazy bootstrap-feature-scene3d-postfx-webgpu.js chunk.
//
// Targets:
//   - accumTex  (rgba16float): premultiplied weighted RGB + weighted alpha
//   - revealTex (r8unorm):     transmittance product prod(1 - alpha_i)

const WGSL_WBOIT_WEIGHT_FNS = [
  "fn gosxWBOITWeight(viewZ: f32, alpha: f32, weightPower: f32, depthScale: f32) -> f32 {",
  "    let a = clamp(alpha, 0.0, 1.0);",
  "    let z = clamp(abs(viewZ) * max(depthScale, 0.001) * 0.01, 0.0, 1.0);",
  "    let d = clamp(1.0 - z, 0.05, 1.0);",
  "    let w = clamp(a * max(0.01, 3000.0 * pow(d, clamp(weightPower, 0.5, 8.0)) * (0.1 + 0.9 * a * a)), 0.01, 3000.0);",
  "    return w;",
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

const WGSL_WBOIT_FULLSCREEN_VERTEX = "struct WBOITVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };\n@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> WBOITVertexOut { let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); return WBOITVertexOut(vec4f(p[i], 0.0, 1.0), vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5)); }";

const WGSL_WBOIT_RESOLVE_FRAGMENT = [
  "struct WBOITParams { opacity: f32, weightPower: f32, depthScale: f32, absorptionDistance: f32, absorptionColor: vec3f, dispersion: f32, dispersionTint: vec3f, _pad: f32 };",
  "@group(0) @binding(0) var accumTex: texture_2d<f32>;",
  "@group(0) @binding(1) var revealTex: texture_2d<f32>;",
  "@group(0) @binding(2) var opaqueTex: texture_2d<f32>;",
  "@group(0) @binding(3) var linearSamp: sampler;",
  "@group(0) @binding(4) var<uniform> params: WBOITParams;",
  "",
  "@fragment fn fragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {",
  "    let px = min(vec2i(pos.xy), vec2i(textureDimensions(accumTex)) - vec2i(1));",
  "    let opaque = textureLoad(opaqueTex, px, 0);",
  "    let accum = textureLoad(accumTex, px, 0);",
  "    let revealage = textureLoad(revealTex, px, 0).r;",
  "    let safeAccum = select(vec4f(0.0), clamp(accum, vec4f(0.0), vec4f(65000.0)), all(accum == accum) && all(abs(accum) < vec4f(1e30)));",
  "    let safeRevealage = select(1.0, clamp(revealage, 0.0, 1.0), revealage == revealage && abs(revealage) < 1e30);",
  "    if (safeRevealage >= 0.9999 || safeAccum.a <= 1e-5) { return opaque; }",
  "    let avgColor = safeAccum.rgb / max(safeAccum.a, 1e-5);",
  "    let coverage = clamp((1.0 - safeRevealage) * clamp(params.opacity, 0.0, 1.0), 0.0, 1.0);",
  "    var transparentColor = avgColor;",
  "    if (params.absorptionDistance > 0.0 || params.dispersion > 0.0) {",
  "        let absorption = exp(-max(params.absorptionColor, vec3f(0.0)) * max(params.absorptionDistance, 0.0));",
  "        let dispersionTint = max(params.dispersionTint, vec3f(0.0));",
  "        transparentColor = avgColor * absorption * mix(vec3f(1.0), dispersionTint, clamp(params.dispersion, 0.0, 1.0));",
  "    }",
  "    return vec4f(mix(opaque.rgb, transparentColor, coverage), clamp(coverage + opaque.a * (1.0 - coverage), 0.0, 1.0));",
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
      st.paramBuffer = device.createBuffer({ label: st.labelPrefix + "params", size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    const mod = device.createShaderModule({ label: st.labelPrefix + "resolve", code: WGSL_WBOIT_FULLSCREEN_VERTEX + "\n" + WGSL_WBOIT_RESOLVE_FRAGMENT });
    const desc = {
      label: st.labelPrefix + "resolve",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.resolveLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: outputFormat }] },
      primitive: { topology: "triangle-list" },
    };
    const mkP = (st.helpers && st.helpers.wgpuCreateValidatedPipeline) || (typeof wgpuCreateValidatedPipeline === "function" ? wgpuCreateValidatedPipeline : null);
    st.resolvePipeline = mkP ? mkP(device, "render", desc) : device.createRenderPipeline(desc);
    if (st.resolvePipeline) st.resolvePipeline._format = outputFormat;
  }
}

const wboitDrop = (t: any) => t?.destroy?.();

function wboitDestroyTargets(st: any): void {
  wboitDrop(st.accumTex); wboitDrop(st.revealTex); wboitDrop(st.compositeTex);
  st.accumTex = st.accumView = st.revealTex = st.revealView = st.compositeTex = st.compositeView = null;
  st.compositeFormat = ""; st.compW = st.compH = 0; st.curW = st.curH = 0;
  st._rbg = null;
}

function wboitEnsureTargets(st: any, device: any, width: number, height: number, revealFormatOverride?: string): void {
  const w = Math.max(1, width | 0), h = Math.max(1, height | 0);
  const targetReveal = (revealFormatOverride === "r16float" || revealFormatOverride === "rgba8unorm" || revealFormatOverride === "r8unorm") ? revealFormatOverride : st.curRevealFormat;
  if (st.accumTex && st.revealTex && st.curW === w && st.curH === h && st.curRevealFormat === targetReveal) return;
  wboitDestroyTargets(st);
  st.curRevealFormat = targetReveal;
  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
  st.accumTex = device.createTexture({ label: st.labelPrefix + "accum", size: [w, h, 1], format: "rgba16float", usage });
  st.accumView = st.accumTex.createView();
  st.revealTex = device.createTexture({ label: st.labelPrefix + "reveal", size: [w, h, 1], format: targetReveal, usage });
  st.revealView = st.revealTex.createView();
  st.curW = w; st.curH = h;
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

function wboitRunResolve(st: any, encoder: any, opaqueView: any, outputView: any, effect: any, width: number, height: number, outputFormat: string): boolean {
  if (st.disposed || !encoder || !opaqueView || !outputView) return false;
  const r = st.resources(), device = r.device;
  wboitEnsurePipelines(st, r, outputFormat);
  wboitEnsureTargets(st, device, width, height);

  const num = (v: any, d: number) => typeof sceneNumber === "function" ? sceneNumber(v, d) : (Number.isFinite(+v) ? +v : d);
  st.resolveFloats[0] = num(effect && effect.opacity, 1.0);
  st.resolveFloats[1] = num(effect && effect.weightPower, 3.0);
  st.resolveFloats[2] = num(effect && effect.depthScale, 1.0);
    st.resolveFloats[3] = Math.max(0, num(effect && (effect.absorptionDistance ?? effect.absorptionThickness), 0));
  st.resolveFloats[4] = Math.max(0, num(effect && (effect.absorptionColor?.[0] ?? effect.absorptionRed ?? effect.absorptionCoefficient), 0));
  st.resolveFloats[5] = Math.max(0, num(effect && (effect.absorptionColor?.[1] ?? effect.absorptionGreen ?? effect.absorptionCoefficient), 0));
  st.resolveFloats[6] = Math.max(0, num(effect && (effect.absorptionColor?.[2] ?? effect.absorptionBlue ?? effect.absorptionCoefficient), 0));
  st.resolveFloats[7] = Math.max(0, Math.min(1, num(effect && effect.dispersion, 0)));
  st.resolveFloats[8] = Math.max(0, num(effect && (effect.dispersionTint?.[0] ?? effect.dispersionRed ?? 1), 1));
  st.resolveFloats[9] = Math.max(0, num(effect && (effect.dispersionTint?.[1] ?? effect.dispersionGreen ?? 1), 1));
  st.resolveFloats[10] = Math.max(0, num(effect && (effect.dispersionTint?.[2] ?? effect.dispersionBlue ?? 1), 1));
  st.resolveFloats[11] = 0;
  device.queue.writeBuffer(st.paramBuffer, 0, st.resolveFloats);

  const pass = encoder.beginRenderPass({
    label: st.labelPrefix + "resolve",
    colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
  });
  const reqP = (st.helpers && st.helpers.wgpuRequirePipeline) || (typeof wgpuRequirePipeline === "function" ? wgpuRequirePipeline : null);
  pass.setPipeline(reqP ? reqP(st.resolvePipeline) : st.resolvePipeline);
  let c = st._rbg;
  if (!c || c[1] !== st.resolveLayout || c[2] !== st.accumView || c[3] !== st.revealView || c[4] !== opaqueView || c[5] !== st.linearSampler || c[6] !== st.paramBuffer) {
    c = st._rbg = [device.createBindGroup({
      layout: st.resolveLayout,
      entries: [
        { binding: 0, resource: st.accumView },
        { binding: 1, resource: st.revealView },
        { binding: 2, resource: opaqueView },
        { binding: 3, resource: st.linearSampler },
        { binding: 4, resource: { buffer: st.paramBuffer } },
      ],
    }), st.resolveLayout, st.accumView, st.revealView, opaqueView, st.linearSampler, st.paramBuffer];
  }
  pass.setBindGroup(0, c[0]);
  pass.draw(3);
  pass.end();
  st.resolvePassesRun++;
  return true;
}

function wgpuCreateWBOIT(resources: () => any, helpers?: any, opts?: { revealFormat?: string; labelPrefix?: string }) {
  const explicitReveal = opts && (opts.revealFormat === "r16float" || opts.revealFormat === "rgba8unorm" || opts.revealFormat === "r8unorm") ? opts.revealFormat : "";
  const device = resources && resources().device;
  const float16Reveal = Boolean(device && device.features && device.features.has("float16-filterable"));
  const initReveal = explicitReveal || (float16Reveal ? "r16float" : "r8unorm");
  const st: any = {
    resources, helpers, resolvePipeline: null, resolveLayout: null, paramBuffer: null,
    accumTex: null, accumView: null, revealTex: null, revealView: null, compositeTex: null, compositeView: null,
    compositeFormat: "", compW: 0, compH: 0, linearSampler: null, curW: 0, curH: 0, curRevealFormat: initReveal,
    disposed: false, accumPassesRun: 0, resolvePassesRun: 0,
    labelPrefix: (opts && opts.labelPrefix) || "gosx-wboit-", _rbg: null, resolveFloats: new Float32Array(12),
  };
  return {
    prepare(width: number, height: number, outputFormat = "rgba16float", revealFormat?: string) {
      if (st.disposed) return;
      const r = resources();
      wboitEnsurePipelines(st, r, outputFormat);
      if (width > 0 && height > 0) wboitEnsureTargets(st, r.device, width, height, revealFormat);
    },
    pipelineTargets(revealFormat?: string) { return wgpuWBOITBlendTargets(revealFormat || st.curRevealFormat); },
    beginAccumulationPass(encoder: any, depthView: any, width: number, height: number, allowNoDepth = false, revealFormat?: string) {
      return wboitBeginAccumPass(st, encoder, depthView, width, height, allowNoDepth, revealFormat);
    },
    resolve(encoder: any, opaqueView: any, outputView: any, effect: any, width: number, height: number, outputFormat = "rgba16float") {
      return wboitRunResolve(st, encoder, opaqueView, outputView, effect, width, height, outputFormat);
    },
    ensureCompositeView(width: number, height: number, outputFormat = "rgba16float") {
      if (st.disposed) return null;
      const w = Math.max(1, width | 0), h = Math.max(1, height | 0);
      if (st.compositeTex && st.compW === w && st.compH === h && st.compositeFormat === outputFormat) return st.compositeView;
      wboitDrop(st.compositeTex);
      st.compositeTex = resources().device.createTexture({ label: st.labelPrefix + "composite", size: [w, h, 1], format: outputFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
      st.compositeView = st.compositeTex.createView();
      st.compositeFormat = outputFormat;
      st.compW = w; st.compH = h;
      return st.compositeView;
    },
    views() { return { accumView: st.accumView, revealView: st.revealView, compositeView: st.compositeView }; },
    stats() { return { width: st.curW, height: st.curH, revealFormat: st.curRevealFormat, accumPassesRun: st.accumPassesRun, resolvePassesRun: st.resolvePassesRun, disposed: st.disposed }; },
    isDisposed() { return st.disposed; },
    dispose() {
      if (st.disposed) return;
      st.disposed = true;
      wboitDestroyTargets(st);
      wboitDrop(st.paramBuffer);
      st.paramBuffer = st.linearSampler = st.resolveLayout = st.resolvePipeline = null;
    },
  };
}

const wboitControllersByOwner = new WeakMap<object, ReturnType<typeof wgpuCreateWBOIT>>();
const wboitActiveControllers = new Set<ReturnType<typeof wgpuCreateWBOIT>>();

function wboitKey(o: any): object | null {
  const r = o?.resources;
  return o && typeof o === "object" ? o.owner || r?.owner || r?.device || r || o : null;
}

function wboitGetController(ownerOrDevice: any, opts?: { revealFormat?: string; labelPrefix?: string }, deviceHint?: any) {
  const key = wboitKey(ownerOrDevice), device = deviceHint || ownerOrDevice?.device || ownerOrDevice?.resources?.device || ownerOrDevice;
  if (!key || !device || typeof device !== "object") return null;
  let ctrl = wboitControllersByOwner.get(key);
  if (!ctrl || ctrl.isDisposed()) {
    ctrl = wgpuCreateWBOIT(() => ({ device, owner: key }), undefined, opts);
    wboitControllersByOwner.set(key, ctrl); wboitActiveControllers.add(ctrl);
  }
  return ctrl;
}

function wboitDispose(ownerOrDevice?: any): void {
  const key = wboitKey(ownerOrDevice);
  if (key) {
    const ctrl = wboitControllersByOwner.get(key);
    if (ctrl) { ctrl.dispose(); wboitActiveControllers.delete(ctrl); wboitControllersByOwner.delete(key); }
    return;
  }
  if (arguments.length !== 0) return;
  for (const ctrl of wboitActiveControllers) ctrl.dispose();
  wboitActiveControllers.clear();
}

function wboitRenderTransparentPass(ctx: any): Record<string, unknown> {
  if (!ctx) return { ok: false, rendered: false, reason: "missing-context" };
  const device = ctx.device || ctx.resources?.device || null, encoder = ctx.encoder || null;
  if (!device || !encoder) return { ok: false, rendered: false, reason: !device ? "missing-device" : "missing-encoder" };
  const width = Math.max(1, (ctx.width || ctx.scaledW || ctx.viewportWidth || 1280) | 0);
  const height = Math.max(1, (ctx.height || ctx.scaledH || ctx.viewportHeight || 720) | 0);
  const outFmt = typeof ctx.outputFormat === "string" ? ctx.outputFormat : "rgba16float", revFmt = typeof ctx.revealFormat === "string" ? ctx.revealFormat : undefined;
  const ctrl = ctx.controller || wboitGetController(ctx.owner || device, revFmt ? { revealFormat: revFmt } : undefined, device);
  if (!ctrl) return { ok: false, rendered: false, reason: "missing-controller" };
  ctrl.prepare(width, height, outFmt, revFmt);
  const accumPass = ctrl.beginAccumulationPass(encoder, ctx.depthView || null, width, height, !ctx.depthView, revFmt);
  if (!accumPass) return { ok: false, rendered: false, reason: "accum-pass-failed" };
  const { accumView, revealView } = ctrl.views(), blendTargets = ctrl.pipelineTargets(revFmt);
  const targets = { wboit: true, fragmentEntryPoint: "fragmentMainWBOIT", doubleSidedEntryPoint: "fragmentMainWBOITDoubleSided", targets: blendTargets, accumView, revealView, accumFormat: "rgba16float", revealFormat: blendTargets[1]?.format || "r8unorm", width, height };
  ctx.drawTransparent?.(accumPass, targets);
  accumPass.end();
  const opaqueView = ctx.opaqueView || ctx.colorView || null;
  let outputView = ctx.outputView || ctx.targetView || null;
  if (opaqueView && (!outputView || outputView === opaqueView)) outputView = ctrl.ensureCompositeView(width, height, outFmt);
  const effect = ctx.effect || { opacity: ctx.opacity ?? 1, weightPower: ctx.weightPower ?? 3, depthScale: ctx.depthScale ?? 1 };
  const resolved = Boolean(opaqueView && outputView && ctrl.resolve(encoder, opaqueView, outputView, effect, width, height, outFmt));
  return { ok: true, rendered: true, resolved, accumView, revealView, outputView: outputView || opaqueView, targets, width, height, stats: ctrl.stats(), controller: ctrl };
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
