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

function wgpuWBOITBlendTargets() {
  return [
    {
      format: "rgba16float",
      blend: {
        color: { operation: "add", srcFactor: "one", dstFactor: "one" },
        alpha: { operation: "add", srcFactor: "one", dstFactor: "one" },
      },
    },
    {
      format: "r8unorm",
      blend: {
        color: { operation: "add", srcFactor: "zero", dstFactor: "one-minus-src" },
        alpha: { operation: "add", srcFactor: "zero", dstFactor: "one-minus-src" },
      },
    },
  ];
}

function wgpuCreateWBOIT(resources: () => any, helpers?: any) {
  let resolvePipeline: any = null;
  let resolveLayout: any = null;
  let paramBuffer: any = null;
  let accumTex: any = null;
  let accumView: any = null;
  let revealTex: any = null;
  let revealView: any = null;
  let linearSampler: any = null;
  let curW = 0;
  let curH = 0;
  let disposed = false;

  const resolveFloats = new Float32Array(4);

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
          label: "gosx-wboit-resolve",
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
          ],
        });
        paramBuffer = device.createBuffer({ label: "gosx-wboit-params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      }
      const mod = device.createShaderModule({ label: "gosx-wboit-resolve", code: WGSL_WBOIT_FULLSCREEN_VERTEX + "\n" + WGSL_WBOIT_RESOLVE_FRAGMENT });
      resolvePipeline = createPipeline(device, "render", {
        label: "gosx-wboit-resolve",
        layout: device.createPipelineLayout({ bindGroupLayouts: [resolveLayout] }),
        vertex: { module: mod, entryPoint: "vertexMain" },
        fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: outputFormat }] },
        primitive: { topology: "triangle-list" },
      });
      if (resolvePipeline) resolvePipeline._format = outputFormat;
    }
  }

  function ensureTargets(device: any, width: number, height: number) {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (accumTex && revealTex && curW === w && curH === h) return;
    if (accumTex) accumTex.destroy();
    if (revealTex) revealTex.destroy();
    accumTex = device.createTexture({
      label: "gosx-wboit-accum",
      size: [w, h, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    accumView = accumTex.createView();
    revealTex = device.createTexture({
      label: "gosx-wboit-reveal",
      size: [w, h, 1],
      format: "r8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    revealView = revealTex.createView();
    curW = w;
    curH = h;
  }

  return {
    prepare: function(width: number, height: number, outputFormat: string = "rgba16float") {
      if (disposed) return;
      const r = resources();
      ensurePipelines(r, outputFormat);
      if (width > 0 && height > 0) ensureTargets(r.device, width, height);
    },
    pipelineTargets: wgpuWBOITBlendTargets,
    beginAccumulationPass: function(encoder: any, depthView: any, width: number, height: number) {
      if (disposed || !encoder || !depthView) return null;
      const r = resources();
      ensureTargets(r.device, width, height);
      return encoder.beginRenderPass({
        label: "gosx-wboit-accum",
        colorAttachments: [
          { view: accumView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } },
          { view: revealView, loadOp: "clear", storeOp: "store", clearValue: { r: 1, g: 1, b: 1, a: 1 } },
        ],
        depthStencilAttachment: {
          view: depthView,
          depthReadOnly: true,
        },
      });
    },
    resolve: function(encoder: any, opaqueView: any, outputView: any, effect: any, width: number, height: number, outputFormat: string = "rgba16float") {
      if (disposed || !encoder || !opaqueView || !outputView) return false;
      const r = resources();
      const device = r.device;
      ensurePipelines(r, outputFormat);
      ensureTargets(device, width, height);

      resolveFloats[0] = sceneNumber(effect && effect.opacity, 1.0);
      resolveFloats[1] = sceneNumber(effect && effect.weightPower, 3.0);
      resolveFloats[2] = sceneNumber(effect && effect.depthScale, 1.0);
      resolveFloats[3] = 0;
      device.queue.writeBuffer(paramBuffer, 0, resolveFloats);

      const pass = encoder.beginRenderPass({
        label: "gosx-wboit-resolve",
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
      return true;
    },
    views: function() { return { accumView, revealView }; },
    dispose: function() {
      disposed = true;
      if (accumTex) { accumTex.destroy(); accumTex = null; accumView = null; }
      if (revealTex) { revealTex.destroy(); revealTex = null; revealView = null; }
      if (paramBuffer) { paramBuffer.destroy(); paramBuffer = null; }
      resolvePipeline = null;
    },
  };
}
