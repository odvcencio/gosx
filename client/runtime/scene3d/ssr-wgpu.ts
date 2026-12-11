// Ray-Marched Screen-Space Reflections (SSR) for WebGPU.
// Designed for the lazy bootstrap-feature-scene3d-postfx-webgpu.js chunk.
//
// Features:
//   - Hi-Z min-depth pyramid generation (compute mip reduction)
//   - Linear + binary screen-space ray march in view space
//   - Screen-edge fade + roughness cone blur
//   - Automatic IBL fallback (preserves underlying PBR/IBL reflection where ray misses)

const WGSL_SSR_FULLSCREEN_VERTEX = [
  "struct SSRVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };",
  "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> SSRVertexOut {",
  "    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));",
  "    var out: SSRVertexOut;",
  "    out.position = vec4f(p[i], 0.0, 1.0);",
  "    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);",
  "    return out;",
  "}",
].join("\n");

const WGSL_SSR_HIZ_INIT_COMPUTE = [
  "@group(0) @binding(0) var depthTex: texture_depth_2d;",
  "@group(0) @binding(1) var hizOut: texture_storage_2d<r32float, write>;",
  "@compute @workgroup_size(8, 8) fn initHiZ(@builtin(global_invocation_id) gid: vec3u) {",
  "    let dstDims = textureDimensions(hizOut);",
  "    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }",
  "    let srcDims = vec2i(textureDimensions(depthTex));",
  "    let p = clamp(vec2i(gid.xy), vec2i(0), srcDims - vec2i(1));",
  "    let d = textureLoad(depthTex, p, 0);",
  "    textureStore(hizOut, vec2i(gid.xy), vec4f(d, 0.0, 0.0, 0.0));",
  "}",
].join("\n");

const WGSL_SSR_HIZ_MIP_COMPUTE = [
  "@group(0) @binding(0) var prevMip: texture_2d<f32>;",
  "@group(0) @binding(1) var nextMip: texture_storage_2d<r32float, write>;",
  "@compute @workgroup_size(8, 8) fn mipHiZ(@builtin(global_invocation_id) gid: vec3u) {",
  "    let dstDims = textureDimensions(nextMip);",
  "    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }",
  "    let srcDims = vec2i(textureDimensions(prevMip));",
  "    let dstDimsI = vec2i(dstDims);",
  "    let srcX0 = i32(gid.x * u32(srcDims.x) / u32(dstDimsI.x));",
  "    let srcX1 = i32(((gid.x + 1u) * u32(srcDims.x) + u32(dstDimsI.x) - 1u) / u32(dstDimsI.x));",
  "    let srcY0 = i32(gid.y * u32(srcDims.y) / u32(dstDimsI.y));",
  "    let srcY1 = i32(((gid.y + 1u) * u32(srcDims.y) + u32(dstDimsI.y) - 1u) / u32(dstDimsI.y));",
  "    var m = textureLoad(prevMip, clamp(vec2i(srcX0, srcY0), vec2i(0), srcDims - vec2i(1)), 0).r;",
  "    for (var sy = srcY0; sy < min(srcY1, srcDims.y); sy++) {",
  "        for (var sx = srcX0; sx < min(srcX1, srcDims.x); sx++) {",
  "            m = min(m, textureLoad(prevMip, vec2i(sx, sy), 0).r);",
  "        }",
  "    }",
  "    textureStore(nextMip, vec2i(gid.xy), vec4f(m, 0.0, 0.0, 0.0));",
  "}",
].join("\n");

const WGSL_SSR_TRACE_FRAGMENT = [
  "struct SSRParams {",
  "    proj: mat4x4f,",
  "    invProj: mat4x4f,",
  "    settings0: vec4f,", // x: maxDistance, y: thickness, z: roughnessLimit, w: intensity
  "    settings1: vec4f,", // x: maxSteps, y: binarySteps, z: edgeFade, w: texelX
  "    settings2: vec4f,", // x: texelY, y: hizMipCount, z: frameIndex, w: defaultRoughness
  "};",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(1) var linearSamp: sampler;",
  "@group(0) @binding(2) var depthTex: texture_depth_2d;",
  "@group(0) @binding(3) var hizTex: texture_2d<f32>;",
  "@group(0) @binding(4) var<uniform> params: SSRParams;",
  "",
  "fn ssrViewPos(uv: vec2f, depth: f32) -> vec3f {",
  "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
  "    let vp = params.invProj * ndc;",
  "    return vp.xyz / max(abs(vp.w), 1e-6) * sign(vp.w);",
  "}",
  "",
  "fn ssrProjectUVDepth(viewPos: vec3f) -> vec3f {",
  "    let clip = params.proj * vec4f(viewPos, 1.0);",
  "    if (clip.w <= 0.0001) { return vec3f(-1.0); }",
  "    let ndc = clip.xyz / clip.w;",
  "    return vec3f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, ndc.z);",
  "}",
  "",
  "fn ssrViewNormal(uv: vec2f, px: vec2i, dims: vec2i, p: vec3f) -> vec3f {",
  "    let t = vec2f(params.settings1.w, params.settings2.x);",
  "    let pl = ssrViewPos(uv - vec2f(t.x, 0.0), textureLoad(depthTex, clamp(px + vec2i(-1, 0), vec2i(0), dims - vec2i(1)), 0));",
  "    let pr = ssrViewPos(uv + vec2f(t.x, 0.0), textureLoad(depthTex, clamp(px + vec2i(1, 0), vec2i(0), dims - vec2i(1)), 0));",
  "    let pb = ssrViewPos(uv + vec2f(0.0, t.y), textureLoad(depthTex, clamp(px + vec2i(0, 1), vec2i(0), dims - vec2i(1)), 0));",
  "    let pt = ssrViewPos(uv - vec2f(0.0, t.y), textureLoad(depthTex, clamp(px + vec2i(0, -1), vec2i(0), dims - vec2i(1)), 0));",
  "    let dx = select(p - pl, pr - p, abs(pr.z - p.z) < abs(p.z - pl.z));",
  "    let dy = select(p - pb, pt - p, abs(pt.z - p.z) < abs(p.z - pb.z));",
  "    let n = cross(dx, dy);",
  "    let len = length(n);",
  "    if (len < 1e-6) { return vec3f(0.0, 0.0, 1.0); }",
  "    var nn = n / len;",
  "    if (dot(nn, p) > 0.0) { nn = -nn; }",
  "    return nn;",
  "}",
  "",
  "fn ssrReadHiZ(uv: vec2f, mip: i32) -> f32 {",
  "    let maxMip = max(0, i32(params.settings2.y) - 1);",
  "    let m = clamp(mip, 0, maxMip);",
  "    let dims = vec2i(textureDimensions(hizTex, m));",
  "    let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "    return textureLoad(hizTex, px, m).r;",
  "}",
  "",
  "fn ssrEdgeFade(uv: vec2f, fade: f32) -> f32 {",
  "    let f = max(fade, 0.01);",
  "    let d = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));",
  "    return clamp(smoothstep(0.0, f, d), 0.0, 1.0);",
  "}",
  "",
  "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let dims = vec2i(textureDimensions(depthTex));",
  "    let px = clamp(vec2i(pos.xy), vec2i(0), dims - vec2i(1));",
  "    let centerDepth = textureLoad(depthTex, px, 0);",
  "    if (centerDepth >= 0.99999) { return vec4f(0.0, 0.0, 0.0, 0.0); }",
  "    let viewPos = ssrViewPos(uv, centerDepth);",
  "    let viewNormal = ssrViewNormal(uv, px, dims, viewPos);",
  "    let V = normalize(viewPos);",
  "    let R = normalize(reflect(V, viewNormal));",
  "    if (R.z > 0.35) { return vec4f(0.0, 0.0, 0.0, 0.0); }",
  "    let maxDist = clamp(params.settings0.x, 0.5, 256.0);",
  "    let thickness = max(params.settings0.y, 0.005);",
  "    let maxSteps = i32(clamp(params.settings1.x, 4.0, 64.0));",
  "    let binarySteps = i32(clamp(params.settings1.y, 0.0, 12.0));",
  "    let jitter = fract(52.9829189 * fract(dot(pos.xy + vec2f(params.settings2.z * 7.0), vec2f(0.06711056, 0.00583715))));",
  "    let rayStart = viewPos + viewNormal * 0.03;",
  "    var prevT = 0.0;",
  "    var hitT = 0.0;",
  "    var hitUV = vec2f(0.0);",
  "    var hit = false;",
  "    let hizMip = select(0, 1, params.settings2.y > 1.5);",
  "    for (var i = 1; i <= maxSteps; i = i + 1) {",
  "        let frac = (f32(i) - 0.5 + jitter * 0.5) / f32(maxSteps);",
  "        let curT = frac * maxDist;",
  "        let sampleView = rayStart + R * curT;",
  "        if (sampleView.z >= -0.05) { break; }",
  "        let proj = ssrProjectUVDepth(sampleView);",
  "        if (proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0 || proj.z < 0.0 || proj.z > 1.0) { break; }",
  "        let hizDepth = ssrReadHiZ(proj.xy, hizMip);",
  "        if (proj.z > hizDepth) {",
  "            let finePx = clamp(vec2i(proj.xy * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "            let fineDepth = textureLoad(depthTex, finePx, 0);",
  "            let sceneViewZ = ssrViewPos(proj.xy, fineDepth).z;",
  "            let deltaZ = sceneViewZ - sampleView.z;",
  "            if (deltaZ >= 0.0 && deltaZ < thickness && fineDepth < 0.99999) {",
  "                hit = true;",
  "                hitT = curT;",
  "                hitUV = proj.xy;",
  "                break;",
  "            }",
  "        }",
  "        prevT = curT;",
  "    }",
  "    if (hit && binarySteps > 0) {",
  "        var lo = prevT;",
  "        var hi = hitT;",
  "        for (var b = 0; b < binarySteps; b = b + 1) {",
  "            let mid = 0.5 * (lo + hi);",
  "            let midView = rayStart + R * mid;",
  "            let midProj = ssrProjectUVDepth(midView);",
  "            if (midProj.x < 0.0 || midProj.x > 1.0 || midProj.y < 0.0 || midProj.y > 1.0) { break; }",
  "            let finePx = clamp(vec2i(midProj.xy * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "            let fineDepth = textureLoad(depthTex, finePx, 0);",
  "            let sceneViewZ = ssrViewPos(midProj.xy, fineDepth).z;",
  "            if (sceneViewZ >= midView.z && fineDepth < 0.99999) {",
  "                hi = mid;",
  "                hitUV = midProj.xy;",
  "                hitT = mid;",
  "            } else {",
  "                lo = mid;",
  "            }",
  "        }",
  "    }",
  "    if (!hit) { return vec4f(0.0, 0.0, 0.0, 0.0); }",
  "    let edgeW = ssrEdgeFade(hitUV, params.settings1.z);",
  "    let distW = 1.0 - smoothstep(maxDist * 0.65, maxDist, hitT);",
  "    let NoV = clamp(dot(viewNormal, -V), 0.0, 1.0);",
  "    let fresnel = 0.04 + 0.96 * pow(1.0 - NoV, 5.0);",
  "    let confidence = clamp(edgeW * distW * fresnel, 0.0, 1.0);",
  "    return vec4f(hitUV.x, hitUV.y, hitT / maxDist, confidence);",
  "}",
].join("\n");

const WGSL_SSR_RESOLVE_FRAGMENT = [
  "struct SSRResolveParams {",
  "    settings0: vec4f,", // x: texelX, y: texelY, z: intensity, w: roughnessLimit
  "};",
  "@group(0) @binding(0) var ssrHitTex: texture_2d<f32>;",
  "@group(0) @binding(1) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(2) var linearSamp: sampler;",
  "@group(0) @binding(3) var<uniform> params: SSRResolveParams;",
  "const SSR_DISK = array<vec2f, 5>(",
  "    vec2f(0.0, 0.0), vec2f(0.7, 0.7), vec2f(-0.7, 0.7), vec2f(0.7, -0.7), vec2f(-0.7, -0.7)",
  ");",
  "",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let baseColor = textureSampleLevel(inputTex, linearSamp, uv, 0.0);",
  "    let hit = textureSampleLevel(ssrHitTex, linearSamp, uv, 0.0);",
  "    let confidence = hit.a;",
  "    if (confidence <= 0.001) {",
  "        // IBL fallback: miss or off-screen rays preserve existing scene/IBL lighting.",
  "        return baseColor;",
  "    }",
  "    // Roughness cone blur scales sampling radius with hit distance and roughness limit.",
  "    let coneRadius = clamp(params.settings0.w * hit.b * 12.0, 0.0, 8.0);",
  "    let texel = params.settings0.xy;",
  "    var reflSum = vec3f(0.0);",
  "    for (var i = 0u; i < 5u; i = i + 1u) {",
  "        let suv = clamp(hit.xy + SSR_DISK[i] * texel * coneRadius, vec2f(0.0), vec2f(1.0));",
  "        reflSum = reflSum + textureSampleLevel(inputTex, linearSamp, suv, 0.0).rgb;",
  "    }",
  "    let reflColor = reflSum / 5.0;",
  "    let roughnessFade = 1.0 - smoothstep(params.settings0.w * 0.7, max(params.settings0.w, 0.05), params.settings0.w * 0.5);",
  "    let blendW = clamp(confidence * params.settings0.z * roughnessFade, 0.0, 0.95);",
  "    // Blend SSR radiance with existing IBL/scene radiance proportionally to hit confidence.",
  "    return vec4f(mix(baseColor.rgb, reflColor, blendW), baseColor.a);",
  "}",
].join("\n");

function ssrCreateHelperFns(helpers: any) {
  return {
    create: (helpers && helpers.wgpuCreateValidatedPipeline) || (typeof wgpuCreateValidatedPipeline === "function" ? wgpuCreateValidatedPipeline : null),
    require: (helpers && helpers.wgpuRequirePipeline) || (typeof wgpuRequirePipeline === "function" ? wgpuRequirePipeline : null),
  };
}

function ssrEnsurePipelines(st: any, device: any, outputFormat: string, helpers: any) {
  const fns = ssrCreateHelperFns(helpers);
  const createPipe = (kind: "render" | "compute", desc: any) => fns.create ? fns.create(device, kind, desc) : (kind === "compute" ? device.createComputePipeline(desc) : device.createRenderPipeline(desc));
  if (!st.linearSampler) st.linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  if (!st.hizInitLayout) {
    st.hizInitLayout = device.createBindGroupLayout({
      label: "gosx-ssr-hiz-init",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
      ],
    });
    st.hizInitPipeline = createPipe("compute", {
      label: "gosx-ssr-hiz-init",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.hizInitLayout] }),
      compute: { module: device.createShaderModule({ label: "gosx-ssr-hiz-init", code: WGSL_SSR_HIZ_INIT_COMPUTE }), entryPoint: "initHiZ" },
    });
  }
  if (!st.hizMipLayout) {
    st.hizMipLayout = device.createBindGroupLayout({
      label: "gosx-ssr-hiz-mip",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
      ],
    });
    st.hizMipPipeline = createPipe("compute", {
      label: "gosx-ssr-hiz-mip",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.hizMipLayout] }),
      compute: { module: device.createShaderModule({ label: "gosx-ssr-hiz-mip", code: WGSL_SSR_HIZ_MIP_COMPUTE }), entryPoint: "mipHiZ" },
    });
  }
  if (!st.traceLayout) {
    st.traceLayout = device.createBindGroupLayout({
      label: "gosx-ssr-trace",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ],
    });
    const mod = device.createShaderModule({ label: "gosx-ssr-trace", code: WGSL_SSR_FULLSCREEN_VERTEX + "\n" + WGSL_SSR_TRACE_FRAGMENT });
    st.tracePipeline = createPipe("render", {
      label: "gosx-ssr-trace",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.traceLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list" },
    });
    st.paramBuffer = device.createBuffer({ label: "gosx-ssr-params", size: 176, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }
  if (!st.resolveLayout || st.resolvePipeline?._format !== outputFormat) {
    if (!st.resolveLayout) {
      st.resolveLayout = device.createBindGroupLayout({
        label: "gosx-ssr-resolve",
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        ],
      });
      st.resolveParamBuffer = device.createBuffer({ label: "gosx-ssr-resolve-params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    const mod = device.createShaderModule({ label: "gosx-ssr-resolve", code: WGSL_SSR_FULLSCREEN_VERTEX + "\n" + WGSL_SSR_RESOLVE_FRAGMENT });
    st.resolvePipeline = createPipe("render", {
      label: "gosx-ssr-resolve",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.resolveLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: outputFormat }] },
      primitive: { topology: "triangle-list" },
    });
    if (st.resolvePipeline) st.resolvePipeline._format = outputFormat;
  }
}

function ssrRunHiZ(st: any, device: any, encoder: any, depthView: any, w: number, h: number, requirePipeline: (p: any) => any) {
  const initPass = encoder.beginComputePass({ label: "gosx-ssr-hiz-init" });
  initPass.setPipeline(requirePipeline(st.hizInitPipeline));
  initPass.setBindGroup(0, device.createBindGroup({
    layout: st.hizInitLayout,
    entries: [{ binding: 0, resource: depthView }, { binding: 1, resource: st.hizViews[0] }],
  }));
  initPass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
  initPass.end();
  for (let m = 1; m < st.hizMipCount; m++) {
    const mw = Math.max(1, w >> m), mh = Math.max(1, h >> m);
    const mipPass = encoder.beginComputePass({ label: "gosx-ssr-hiz-mip-" + m });
    mipPass.setPipeline(requirePipeline(st.hizMipPipeline));
    mipPass.setBindGroup(0, device.createBindGroup({
      layout: st.hizMipLayout,
      entries: [{ binding: 0, resource: st.hizViews[m - 1] }, { binding: 1, resource: st.hizViews[m] }],
    }));
    mipPass.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8));
    mipPass.end();
  }
}

function wgpuCreateSSR(resources: () => any, helpers?: any) {
  const st: any = {
    hizInitPipeline: null, hizMipPipeline: null, hizInitLayout: null, hizMipLayout: null,
    tracePipeline: null, traceLayout: null, resolvePipeline: null, resolveLayout: null,
    paramBuffer: null, resolveParamBuffer: null, hizTexture: null, hizViews: [],
    hizAllView: null, hitTexture: null, hitView: null, linearSampler: null,
    curW: 0, curH: 0, hizMipCount: 1, frameCounter: 0, disposed: false,
  };
  const invProj = new Float32Array(16), traceParams = new Float32Array(44), resolveParams = new Float32Array(4);
  const fns = ssrCreateHelperFns(helpers);
  const requirePipeline = (p: any) => fns.require ? fns.require(p) : p;

  function ensureTargets(device: any, width: number, height: number) {
    if (st.hizTexture && st.hitTexture && st.curW === width && st.curH === height) return;
    if (st.hizTexture) st.hizTexture.destroy();
    if (st.hitTexture) st.hitTexture.destroy();
    st.hizMipCount = Math.max(1, Math.min(5, Math.floor(Math.log2(Math.max(2, width, height)))));
    st.hizTexture = device.createTexture({
      label: "gosx-ssr-hiz", size: [width, height, 1], mipLevelCount: st.hizMipCount,
      format: "r32float", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    st.hizViews = [];
    for (let m = 0; m < st.hizMipCount; m++) st.hizViews.push(st.hizTexture.createView({ baseMipLevel: m, mipLevelCount: 1 }));
    st.hizAllView = st.hizTexture.createView();
    st.hitTexture = device.createTexture({
      label: "gosx-ssr-hit", size: [width, height, 1], format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    st.hitView = st.hitTexture.createView();
    st.curW = width; st.curH = height;
  }

  return {
    prepare: function(outputFormat: string = "rgba16float") {
      if (!st.disposed) ssrEnsurePipelines(st, resources().device, outputFormat, helpers);
    },
    apply: function(encoder: any, inputView: any, outputView: any, depthView: any, effect: any, camera: any, opts: any) {
      if (st.disposed || !encoder || !inputView || !outputView || !depthView) return false;
      const w = Math.max(1, (opts && opts.width) | 0 || 1);
      const h = Math.max(1, (opts && opts.height) | 0 || 1);
      const outputFormat = (opts && opts.outputFormat) || "rgba16float";
      const device = resources().device;
      ssrEnsurePipelines(st, device, outputFormat, helpers);
      ensureTargets(device, w, h);
      st.frameCounter = (st.frameCounter + 1) & 1023;
      ssrRunHiZ(st, device, encoder, depthView, w, h, requirePipeline);

      const proj = opts && opts.projMatrix && opts.projMatrix.length >= 16 ? opts.projMatrix : wgpuGTAODefaultProjection(camera, w / Math.max(1, h));
      wgpuGTAOInvertMat4(proj, invProj);
      traceParams.set(proj.subarray(0, 16), 0);
      traceParams.set(invProj.subarray(0, 16), 16);
      traceParams[32] = sceneNumber(effect && effect.maxDistance, 24.0);
      traceParams[33] = sceneNumber(effect && effect.thickness, 0.25);
      traceParams[34] = sceneNumber(effect && effect.roughnessLimit, 0.65);
      traceParams[35] = sceneNumber(effect && effect.intensity, 1.0);
      traceParams[36] = sceneNumber(effect && effect.maxSteps, 32);
      traceParams[37] = sceneNumber(effect && effect.binarySteps, 6);
      traceParams[38] = sceneNumber(effect && effect.edgeFade, 0.15);
      traceParams[39] = 1 / w;
      traceParams[40] = 1 / h;
      traceParams[41] = st.hizMipCount;
      traceParams[42] = st.frameCounter;
      traceParams[43] = 0.2;
      device.queue.writeBuffer(st.paramBuffer, 0, traceParams);

      const tracePass = encoder.beginRenderPass({
        label: "gosx-ssr-trace",
        colorAttachments: [{ view: st.hitView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
      });
      tracePass.setPipeline(requirePipeline(st.tracePipeline));
      tracePass.setBindGroup(0, device.createBindGroup({
        layout: st.traceLayout,
        entries: [
          { binding: 0, resource: inputView }, { binding: 1, resource: st.linearSampler },
          { binding: 2, resource: depthView }, { binding: 3, resource: st.hizAllView },
          { binding: 4, resource: { buffer: st.paramBuffer } },
        ],
      }));
      tracePass.draw(3);
      tracePass.end();

      resolveParams[0] = 1 / w;
      resolveParams[1] = 1 / h;
      resolveParams[2] = sceneNumber(effect && effect.intensity, 1.0);
      resolveParams[3] = sceneNumber(effect && effect.roughnessLimit, 0.65);
      device.queue.writeBuffer(st.resolveParamBuffer, 0, resolveParams);

      const resolvePass = encoder.beginRenderPass({
        label: "gosx-ssr-resolve",
        colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      resolvePass.setPipeline(requirePipeline(st.resolvePipeline));
      resolvePass.setBindGroup(0, device.createBindGroup({
        layout: st.resolveLayout,
        entries: [
          { binding: 0, resource: st.hitView }, { binding: 1, resource: inputView },
          { binding: 2, resource: st.linearSampler }, { binding: 3, resource: { buffer: st.resolveParamBuffer } },
        ],
      }));
      resolvePass.draw(3);
      resolvePass.end();
      return true;
    },
    dispose: function() {
      st.disposed = true;
      if (st.hizTexture) { st.hizTexture.destroy(); st.hizTexture = null; st.hizViews = []; st.hizAllView = null; }
      if (st.hitTexture) { st.hitTexture.destroy(); st.hitTexture = null; st.hitView = null; }
      if (st.paramBuffer) { st.paramBuffer.destroy(); st.paramBuffer = null; }
      if (st.resolveParamBuffer) { st.resolveParamBuffer.destroy(); st.resolveParamBuffer = null; }
      st.hizInitPipeline = st.hizMipPipeline = st.tracePipeline = st.resolvePipeline = null;
    },
  };
}
