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

function wgpuCreateWBOIT(resources: () => any, helpers?: any, opts?: { revealFormat?: string; labelPrefix?: string }) {
  let resolvePipeline: any = null;
  let resolveLayout: any = null;
  let paramBuffer: any = null;
  let accumTex: any = null;
  let accumView: any = null;
  let revealTex: any = null;
  let revealView: any = null;
  let compositeTex: any = null;
  let compositeView: any = null;
  let compositeFormat: string = "";
  let linearSampler: any = null;
  let curW = 0;
  let curH = 0;
  let curRevealFormat: string = (opts && (opts.revealFormat === "r16float" || opts.revealFormat === "rgba8unorm")) ? opts.revealFormat : "r8unorm";
  let disposed = false;
  let accumPassesRun = 0;
  let resolvePassesRun = 0;
  const labelPrefix = (opts && opts.labelPrefix) || "gosx-wboit-";

  const resolveFloats = new Float32Array(4);

  function toNum(val: any, def: number): number {
    if (typeof sceneNumber === "function") return sceneNumber(val, def);
    const n = Number(val);
    return Number.isFinite(n) ? n : def;
  }

  function createPipeline(device: any, kind: "render" | "compute", desc: any) {
    const fn = (helpers && helpers.wgpuCreateValidatedPipeline) || (typeof wgpuCreateValidatedPipeline === "function" ? wgpuCreateValidatedPipeline : null);
    return fn ? fn(device, kind, desc) : device.createRenderPipeline(desc);
  }
  function requirePipeline(p: any) {
    const fn = (helpers && helpers.wgpuRequirePipeline) || (typeof wgpuRequirePipeline === "function" ? wgpuRequirePipeline : null);
    return fn ? fn(p) : p;
  }

  function ensurePipelines(r: any, outputFormat: string) {
    const device = r.device;
    if (!linearSampler) {
      linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    }
    if (!resolveLayout || resolvePipeline?._format !== outputFormat) {
      if (!resolveLayout) {
        resolveLayout = device.createBindGroupLayout({
          label: labelPrefix + "resolve",
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
          ],
        });
        paramBuffer = device.createBuffer({ label: labelPrefix + "params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      }
      const mod = device.createShaderModule({ label: labelPrefix + "resolve", code: WGSL_WBOIT_FULLSCREEN_VERTEX + "\n" + WGSL_WBOIT_RESOLVE_FRAGMENT });
      resolvePipeline = createPipeline(device, "render", {
        label: labelPrefix + "resolve",
        layout: device.createPipelineLayout({ bindGroupLayouts: [resolveLayout] }),
        vertex: { module: mod, entryPoint: "vertexMain" },
        fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: outputFormat }] },
        primitive: { topology: "triangle-list" },
      });
      if (resolvePipeline) resolvePipeline._format = outputFormat;
    }
  }

  function destroyTargets() {
    if (accumTex && typeof accumTex.destroy === "function") accumTex.destroy();
    if (revealTex && typeof revealTex.destroy === "function") revealTex.destroy();
    if (compositeTex && typeof compositeTex.destroy === "function") compositeTex.destroy();
    accumTex = accumView = revealTex = revealView = compositeTex = compositeView = null;
    compositeFormat = "";
    curW = curH = 0;
  }

  function ensureTargets(device: any, width: number, height: number, revealFormatOverride?: string) {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    const targetReveal = (revealFormatOverride === "r16float" || revealFormatOverride === "rgba8unorm" || revealFormatOverride === "r8unorm")
      ? revealFormatOverride
      : curRevealFormat;
    if (accumTex && revealTex && curW === w && curH === h && curRevealFormat === targetReveal) return;
    destroyTargets();
    curRevealFormat = targetReveal;
    accumTex = device.createTexture({
      label: labelPrefix + "accum",
      size: [w, h, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    accumView = accumTex.createView();
    revealTex = device.createTexture({
      label: labelPrefix + "reveal",
      size: [w, h, 1],
      format: curRevealFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    revealView = revealTex.createView();
    curW = w;
    curH = h;
  }

  function ensureCompositeView(device: any, width: number, height: number, outputFormat: string) {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (compositeTex && curW === w && curH === h && compositeFormat === outputFormat) return compositeView;
    if (compositeTex && typeof compositeTex.destroy === "function") compositeTex.destroy();
    compositeTex = device.createTexture({
      label: labelPrefix + "composite",
      size: [w, h, 1],
      format: outputFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    compositeView = compositeTex.createView();
    compositeFormat = outputFormat;
    return compositeView;
  }

  return {
    prepare: function(width: number, height: number, outputFormat: string = "rgba16float", revealFormat?: string) {
      if (disposed) return;
      const r = resources();
      ensurePipelines(r, outputFormat);
      if (width > 0 && height > 0) ensureTargets(r.device, width, height, revealFormat);
    },
    pipelineTargets: function(revealFormat?: string) {
      return wgpuWBOITBlendTargets(revealFormat || curRevealFormat);
    },
    beginAccumulationPass: function(encoder: any, depthView: any, width: number, height: number, allowNoDepth: boolean = false, revealFormat?: string) {
      if (disposed || !encoder || (!depthView && !allowNoDepth)) return null;
      const r = resources();
      ensureTargets(r.device, width, height, revealFormat);
      const passDesc: Record<string, any> = {
        label: labelPrefix + "accum",
        colorAttachments: [
          { view: accumView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } },
          { view: revealView, loadOp: "clear", storeOp: "store", clearValue: { r: 1, g: 1, b: 1, a: 1 } },
        ],
      };
      if (depthView) {
        passDesc.depthStencilAttachment = {
          view: depthView,
          depthReadOnly: true,
        };
      }
      accumPassesRun++;
      return encoder.beginRenderPass(passDesc);
    },
    resolve: function(encoder: any, opaqueView: any, outputView: any, effect: any, width: number, height: number, outputFormat: string = "rgba16float") {
      if (disposed || !encoder || !opaqueView || !outputView) return false;
      const r = resources();
      const device = r.device;
      ensurePipelines(r, outputFormat);
      ensureTargets(device, width, height);

      resolveFloats[0] = toNum(effect && effect.opacity, 1.0);
      resolveFloats[1] = toNum(effect && effect.weightPower, 3.0);
      resolveFloats[2] = toNum(effect && effect.depthScale, 1.0);
      resolveFloats[3] = 0;
      device.queue.writeBuffer(paramBuffer, 0, resolveFloats);

      const pass = encoder.beginRenderPass({
        label: labelPrefix + "resolve",
        colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      pass.setPipeline(requirePipeline(resolvePipeline));
      pass.setBindGroup(0, device.createBindGroup({
        layout: resolveLayout,
        entries: [
          { binding: 0, resource: accumView },
          { binding: 1, resource: revealView },
          { binding: 2, resource: opaqueView },
          { binding: 3, resource: linearSampler },
          { binding: 4, resource: { buffer: paramBuffer } },
        ],
      }));
      pass.draw(3);
      pass.end();
      resolvePassesRun++;
      return true;
    },
    ensureCompositeView: function(width: number, height: number, outputFormat: string = "rgba16float") {
      if (disposed) return null;
      const r = resources();
      return ensureCompositeView(r.device, width, height, outputFormat);
    },
    views: function() { return { accumView, revealView, compositeView }; },
    stats: function() {
      return { width: curW, height: curH, revealFormat: curRevealFormat, accumPassesRun, resolvePassesRun, disposed };
    },
    isDisposed: function() { return disposed; },
    dispose: function() {
      if (disposed) return;
      disposed = true;
      destroyTargets();
      if (paramBuffer && typeof paramBuffer.destroy === "function") { paramBuffer.destroy(); paramBuffer = null; }
      linearSampler = null;
      resolveLayout = null;
      resolvePipeline = null;
    },
  };
}

(function () {
  const controllersByDevice = new WeakMap<object, ReturnType<typeof wgpuCreateWBOIT>>();
  const activeControllers = new Set<ReturnType<typeof wgpuCreateWBOIT>>();

  function getController(device: any, opts?: { revealFormat?: string; labelPrefix?: string }) {
    if (!device || typeof device !== "object") return null;
    let ctrl = controllersByDevice.get(device);
    if (!ctrl || ctrl.isDisposed()) {
      ctrl = wgpuCreateWBOIT(() => ({ device }), undefined, opts);
      controllersByDevice.set(device, ctrl);
      activeControllers.add(ctrl);
    }
    return ctrl;
  }

  function dispose(device?: any): void {
    if (device && typeof device === "object") {
      const ctrl = controllersByDevice.get(device);
      if (ctrl) {
        ctrl.dispose();
        activeControllers.delete(ctrl);
        controllersByDevice.delete(device);
      }
      return;
    }
    for (const ctrl of Array.from(activeControllers)) {
      ctrl.dispose();
    }
    activeControllers.clear();
  }

  function renderTransparentPass(ctx: any): Record<string, unknown> {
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

    const ctrl = ctx.controller || getController(device, revealFormat ? { revealFormat } : undefined);
    if (!ctrl) return { ok: false, rendered: false, reason: "missing-controller" };

    ctrl.prepare(width, height, outputFormat, revealFormat);
    const accumPass = ctrl.beginAccumulationPass(encoder, ctx.depthView || null, width, height, !ctx.depthView, revealFormat);
    if (!accumPass) return { ok: false, rendered: false, reason: "accum-pass-failed" };

    const views = ctrl.views();
    const blendTargets = ctrl.pipelineTargets(revealFormat);
    const targets = {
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
    };

    if (typeof ctx.drawTransparent === "function") {
      ctx.drawTransparent(accumPass, targets);
    }
    accumPass.end();

    const opaqueView = ctx.opaqueView || ctx.colorView || null;
    let outputView = ctx.outputView || ctx.targetView || null;
    if (opaqueView && (!outputView || outputView === opaqueView)) {
      outputView = ctrl.ensureCompositeView(width, height, outputFormat);
    }

    let resolved = false;
    if (opaqueView && outputView) {
      const effect = ctx.effect || {
        opacity: ctx.opacity !== undefined ? ctx.opacity : 1.0,
        weightPower: ctx.weightPower !== undefined ? ctx.weightPower : 3.0,
        depthScale: ctx.depthScale !== undefined ? ctx.depthScale : 1.0,
      };
      resolved = ctrl.resolve(encoder, opaqueView, outputView, effect, width, height, outputFormat);
    }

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
      getController,
      renderTransparentPass,
      dispose,
    };
  }
})();
