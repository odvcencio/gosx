// WebGPU Temporal Neural Denoiser & Bilinear-Residual Upscaler (Eos MLL v1).
// Replaces blurry SVGF highlights with albedo-demodulated, variance-clamped
// temporal neural reconstruction for pathtracer-wgpu.ts / gi-wgpu.ts.
// Exposed via window.__gosx_scene3d_neural_denoise_api.

const WGSL_NEURAL_DENOISE_TEMPORAL = [
  "struct NeuralDenoiseParams {",
  "    screenSize: vec4f,",   // width, height, invWidth, invHeight
  "    blendParams: vec4f,",  // fireflyClamp, historyMin, historyMax, temporalReset
  "    offsets0: vec4u,",     // w1Off, b1Off, w2Off, b2Off
  "    offsets1: vec4u,",     // w3Off, b3Off, reserve0, reserve1
  "};",
  "@group(0) @binding(0) var<uniform> params: NeuralDenoiseParams;",
  "@group(0) @binding(1) var noisyHDRTex: texture_2d<f32>;",
  "@group(0) @binding(2) var historyHDRTex: texture_2d<f32>;",
  "@group(0) @binding(3) var albedoTex: texture_2d<f32>;",
  "@group(0) @binding(4) var normalRoughTex: texture_2d<f32>;",
  "@group(0) @binding(5) var depthMotionTex: texture_2d<f32>;",
  "@group(0) @binding(6) var<storage, read> mlpWeights: array<f32>;",
  "@group(0) @binding(7) var outTex: texture_storage_2d<rgba16float, write>;",
  "@group(0) @binding(8) var prevAlbedoTex: texture_2d<f32>;",
  "@group(0) @binding(9) var prevNormalRoughTex: texture_2d<f32>;",
  "fn dnGeluTanh(x: f32) -> f32 {",
  "    let xc = clamp(x, -10.0, 10.0);",
  "    let x3 = xc * xc * xc;",
  "    return 0.5 * xc * (1.0 + tanh(0.7978845608028654 * (xc + 0.044715 * x3)));",
  "}",
  "fn dnSigmoid(x: f32) -> f32 {",
  "    return 1.0 / (1.0 + exp(-clamp(x, -20.0, 20.0)));",
  "}",
  "fn dnLuma(c: vec3f) -> f32 {",
  "    return dot(c, vec3f(0.2126, 0.7152, 0.0722));",
  "}",
  "var<workgroup> dnNoisyTile: array<vec4f, 144>;",
  "var<workgroup> dnAlbedoTile: array<vec4f, 144>;",
  "var<workgroup> dnNormalTile: array<vec4f, 144>;",
  "var<workgroup> dnDepthTile: array<vec4f, 144>;",
  "@compute @workgroup_size(8, 8, 1)",
  "fn neuralDenoiseTemporal(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {",
  "    let w = u32(params.screenSize.x);",
  "    let h = u32(params.screenSize.y);",
  "    let coord = vec2i(i32(gid.x), i32(gid.y));",
  "    let dims = vec2i(i32(w) - 1, i32(h) - 1);",
  "    for (var tileIndex = lid.y * 8u + lid.x; tileIndex < 144u; tileIndex += 64u) {",
  "        let tx = i32(tileIndex % 12u) - 2;",
  "        let ty = i32(tileIndex / 12u) - 2;",
  "        let sampleCoord = clamp(vec2i(i32(wid.x * 8u) + tx, i32(wid.y * 8u) + ty), vec2i(0), dims);",
  "        dnNoisyTile[tileIndex] = textureLoad(noisyHDRTex, sampleCoord, 0);",
  "        dnAlbedoTile[tileIndex] = textureLoad(albedoTex, sampleCoord, 0);",
  "        dnNormalTile[tileIndex] = textureLoad(normalRoughTex, sampleCoord, 0);",
  "        dnDepthTile[tileIndex] = textureLoad(depthMotionTex, sampleCoord, 0);",
  "    }",
  "    workgroupBarrier();",
  "    if (gid.x >= w || gid.y >= h) { return; }",
  "    let tileCenter = vec2i(i32(lid.x) + 2, i32(lid.y) + 2);",
  "    let albedo = max(textureLoad(albedoTex, coord, 0).rgb, vec3f(0.03));",
  "    let nr = textureLoad(normalRoughTex, coord, 0);",
  "    let dm = textureLoad(depthMotionTex, coord, 0);",
  "    let rawDepth = dm.z;",
  "    if (rawDepth >= 0.9999) {",
  "        textureStore(outTex, coord, textureLoad(noisyHDRTex, coord, 0));",
  "        return;",
  "    }",
  "    let centerNoisy = max(textureLoad(noisyHDRTex, coord, 0).rgb, vec3f(0.0)) / albedo;",
  "",
  "    var m1 = vec3f(0.0);",
  "    var m2 = vec3f(0.0);",
  "    var sMax = vec3f(0.0);",
  "    for (var dy: i32 = -1; dy <= 1; dy++) {",
  "        for (var dx: i32 = -1; dx <= 1; dx++) {",
  "            let tileIdx = u32(tileCenter.y + dy) * 12u + u32(tileCenter.x + dx);",
  "            let sa = max(dnAlbedoTile[tileIdx].rgb, vec3f(0.03));",
  "            let sr = max(dnNoisyTile[tileIdx].rgb, vec3f(0.0)) / sa;",
  "            m1 += sr;",
  "            m2 += sr * sr;",
  "            sMax = max(sMax, sr);",
  "        }",
  "    }",
  "    let mean = max((m1 - sMax) / 8.0, vec3f(0.0));",
  "    let variance = max((m2 - sMax * sMax) / 8.0 - mean * mean, vec3f(0.0));",
  "    let stddev = sqrt(variance);",
  "    let kClamp = max(params.blendParams.x, 1.0);",
  "    let clipLo = max(mean - kClamp * stddev, vec3f(0.0));",
  "    let clipHi = mean + kClamp * stddev;",
  "    let clampedNoisy = clamp(centerNoisy, clipLo, clipHi);",
  "",
  "    var bilatSum = vec3f(0.0);",
  "    var bilatW = 0.0;",
  "    let curNSafe = normalize(nr.xyz + vec3f(1e-6));",
  "    let curDepth = dm.z;",
  "    for (var dy: i32 = -2; dy <= 2; dy++) {",
  "        for (var dx: i32 = -2; dx <= 2; dx++) {",
  "            let tileIdx = u32(tileCenter.y + dy) * 12u + u32(tileCenter.x + dx);",
  "            let sa = max(dnAlbedoTile[tileIdx].rgb, vec3f(0.03));",
  "            let sn = normalize(dnNormalTile[tileIdx].xyz + vec3f(1e-6));",
  "            let sd = dnDepthTile[tileIdx].z;",
  "            let srRaw = max(dnNoisyTile[tileIdx].rgb, vec3f(0.0)) / sa;",
  "            let sr = clamp(srRaw, clipLo, clipHi);",
  "            let d2 = f32(dx * dx + dy * dy);",
  "            let wEdge = exp(-d2 * 0.18 - 8.0 * (1.0 - max(dot(curNSafe, sn), 0.0)) - 28.0 * abs(curDepth - sd));",
  "            bilatSum += sr * wEdge;",
  "            bilatW += wEdge;",
  "        }",
  "    }",
  "    let spatialBase = clamp(bilatSum / max(bilatW, 1e-4), clipLo, clipHi);",
  "",
  "    let motion = dm.xy;",
  "    let prevF = vec2f(f32(gid.x), f32(gid.y)) - motion * params.screenSize.xy;",
  "    let inBounds = prevF.x >= 0.0 && prevF.y >= 0.0 && prevF.x < params.screenSize.x && prevF.y < params.screenSize.y;",
  "    let prevC = clamp(vec2i(i32(round(prevF.x)), i32(round(prevF.y))), vec2i(0), dims);",
  "    let histAlbedo = max(textureLoad(prevAlbedoTex, prevC, 0).rgb, vec3f(0.03));",
  "    var histDemod = max(textureLoad(historyHDRTex, prevC, 0).rgb, vec3f(0.0)) / histAlbedo;",
  "    histDemod = clamp(histDemod, max(mean - (kClamp + 0.5) * stddev, vec3f(0.0)), mean + (kClamp + 0.5) * stddev);",
  "    let prevN = normalize(textureLoad(prevNormalRoughTex, prevC, 0).xyz + vec3f(1e-6));",
  "    let prevDepth = textureLoad(depthMotionTex, prevC, 0).z;",
  "    let depthTolerance = max(0.01, abs(curDepth) * 0.02);",
  "    let depthMatch = abs(curDepth - prevDepth) <= depthTolerance;",
  "    let curN = curNSafe;",
  "    let disocc = select(1.0, 0.0, inBounds && depthMatch && dot(curN, prevN) > 0.75 && params.blendParams.w < 0.5);",
  "",
  "    let spatAlpha = clamp(dnLuma(variance) * 2.5 + 0.45, 0.45, 0.94);",
  "    let curFiltered = mix(clampedNoisy, spatialBase, spatAlpha);",
  "    let nl = dnLuma(curFiltered);",
  "    let hl = dnLuma(histDemod);",
  "    var feat: array<f32, 16>;",
  "    feat[0] = curFiltered.x;  feat[1] = curFiltered.y;  feat[2] = curFiltered.z;",
  "    feat[3] = histDemod.x;    feat[4] = histDemod.y;    feat[5] = histDemod.z;",
  "    feat[6] = curN.x;         feat[7] = curN.y;         feat[8] = curN.z;",
  "    feat[9] = clamp(dm.z, 0.0, 1.0);",
  "    feat[10] = clamp(dnLuma(variance), 0.0, 4.0);",
  "    feat[11] = clamp(nr.w, 0.0, 1.0);",
  "    feat[12] = abs(nl - hl) / (nl + 0.1);",
  "    feat[13] = disocc;",
  "    feat[14] = dnLuma(albedo);",
  "    feat[15] = length(motion);",
  "",
  "    var h1: array<f32, 32>;",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets0.y + o];",
  "        let row = params.offsets0.x + o * 16u;",
  "        for (var i: u32 = 0u; i < 16u; i++) { acc += mlpWeights[row + i] * feat[i]; }",
  "        h1[o] = dnGeluTanh(acc);",
  "    }",
  "    var h2: array<f32, 16>;",
  "    for (var o: u32 = 0u; o < 16u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets0.w + o];",
  "        let row = params.offsets0.z + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) { acc += mlpWeights[row + i] * h1[i]; }",
  "        h2[o] = dnGeluTanh(acc);",
  "    }",
  "    var out4: array<f32, 4>;",
  "    for (var o: u32 = 0u; o < 4u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets1.y + o];",
  "        let row = params.offsets1.x + o * 16u;",
  "        for (var i: u32 = 0u; i < 16u; i++) { acc += mlpWeights[row + i] * h2[i]; }",
  "        out4[o] = acc;",
  "    }",
  "    let wHist = select(clamp(dnSigmoid(out4[3]), params.blendParams.y, params.blendParams.z), 0.0, disocc > 0.5);",
  "    let blended = mix(curFiltered, histDemod, wHist);",
  "    let residual = clamp(vec3f(out4[0], out4[1], out4[2]), vec3f(-0.25), vec3f(0.25)) * (1.0 - disocc * 0.8);",
  "    let resolved = max(blended + residual, vec3f(0.0)) * albedo;",
  "    textureStore(outTex, coord, vec4f(resolved, 1.0));",
  "}",
].join("\n");

const WGSL_NEURAL_UPSCALE_2X = [
  "struct NeuralUpscaleParams { outSize: vec4f, inSize: vec4f };",
  "@group(0) @binding(0) var<uniform> uParams: NeuralUpscaleParams;",
  "@group(0) @binding(1) var lowResTex: texture_2d<f32>;",
  "@group(0) @binding(2) var depthTex: texture_2d<f32>;",
  "@group(0) @binding(3) var highOutTex: texture_storage_2d<rgba16float, write>;",
  "@compute @workgroup_size(8, 8, 1)",
  "fn neuralUpscale2x(@builtin(global_invocation_id) gid: vec3u) {",
  "    let ow = u32(uParams.outSize.x);",
  "    let oh = u32(uParams.outSize.y);",
  "    if (gid.x >= ow || gid.y >= oh) { return; }",
  "    let inDims = vec2i(i32(uParams.inSize.x) - 1, i32(uParams.inSize.y) - 1);",
  "    let uv = (vec2f(f32(gid.x), f32(gid.y)) + 0.5) * uParams.outSize.zw * uParams.inSize.xy - 0.5;",
  "    let base = vec2i(floor(uv));",
  "    let f = uv - vec2f(base);",
  "    let c00 = clamp(base, vec2i(0), inDims);",
  "    let c10 = clamp(base + vec2i(1, 0), vec2i(0), inDims);",
  "    let c01 = clamp(base + vec2i(0, 1), vec2i(0), inDims);",
  "    let c11 = clamp(base + vec2i(1, 1), vec2i(0), inDims);",
  "    let hiCoord = vec2i(i32(gid.x), i32(gid.y));",
  "    let hiDims = vec2i(i32(ow) - 1, i32(oh) - 1);",
  "    let hiD = textureLoad(depthTex, hiCoord, 0).x;",
  "    let scale = uParams.outSize.xy * uParams.inSize.zw;",
  "    let d00 = textureLoad(depthTex, clamp(vec2i(round(vec2f(c00) * scale)), vec2i(0), hiDims), 0).x;",
  "    let d10 = textureLoad(depthTex, clamp(vec2i(round(vec2f(c10) * scale)), vec2i(0), hiDims), 0).x;",
  "    let d01 = textureLoad(depthTex, clamp(vec2i(round(vec2f(c01) * scale)), vec2i(0), hiDims), 0).x;",
  "    let d11 = textureLoad(depthTex, clamp(vec2i(round(vec2f(c11) * scale)), vec2i(0), hiDims), 0).x;",
  "    let w00 = (1.0 - f.x) * (1.0 - f.y) / (1.0 + 32.0 * abs(hiD - d00));",
  "    let w10 = f.x * (1.0 - f.y) / (1.0 + 32.0 * abs(hiD - d10));",
  "    let w01 = (1.0 - f.x) * f.y / (1.0 + 32.0 * abs(hiD - d01));",
  "    let w11 = f.x * f.y / (1.0 + 32.0 * abs(hiD - d11));",
  "    let wSum = max(w00 + w10 + w01 + w11, 1e-6);",
  "    let s00 = textureLoad(lowResTex, c00, 0).rgb;",
  "    let s10 = textureLoad(lowResTex, c10, 0).rgb;",
  "    let s01 = textureLoad(lowResTex, c01, 0).rgb;",
  "    let s11 = textureLoad(lowResTex, c11, 0).rgb;",
  "    let col = (s00 * w00 + s10 * w10 + s01 * w01 + s11 * w11) / wSum;",
  "    textureStore(highOutTex, vec2i(i32(gid.x), i32(gid.y)), vec4f(max(col, vec3f(0.0)), 1.0));",
  "}",
].join("\n");

(function () {
  const DENOISE_DIMS = [16, 32, 16, 4];

  function createNeuralDenoiser(device: any, config: { width?: number; height?: number; fireflyClamp?: number } = {}) {
    let width = Math.max(1, (config.width ?? 640) | 0);
    let height = Math.max(1, (config.height ?? 360) | 0);
    const fireflyClamp = Math.max(1.0, config.fireflyClamp ?? 2.2);
    let disposed = false;

    const mllApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_neural_mll_api)
      || (globalThis as any).__gosx_scene3d_neural_mll_api;
    let activeWeights = mllApi
      ? mllApi.buildDefaultShaderMLP(DENOISE_DIMS, "neural_denoise", 0.02)
      : { packedWeights: new Float32Array(1140), paramCount: 1140, format: "default" };

    const uniformBuf = device.createBuffer({
      label: "neural-denoise-uniforms",
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const weightsBuf = device.createBuffer({
      label: "neural-denoise-weights",
      size: activeWeights.packedWeights.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(weightsBuf, 0, activeWeights.packedWeights);

    const mod = device.createShaderModule({ label: "neural-denoise-temporal", code: WGSL_NEURAL_DENOISE_TEMPORAL });
    const pipeline = device.createComputePipeline({
      label: "neural-denoise-temporal-pipe",
      layout: "auto",
      compute: { module: mod, entryPoint: "neuralDenoiseTemporal" },
    });

    const bindGroupLayout = pipeline.getBindGroupLayout(0);
    let cachedBindGroup: any = null;
    let cachedViews: any[] = [];

    const loadWeights = (bytes: ArrayBuffer | ArrayBufferView) => {
      if (disposed || !mllApi) return activeWeights;
      const parsed = mllApi.parseShaderMLL(bytes, DENOISE_DIMS);
      activeWeights = parsed;
      device.queue.writeBuffer(weightsBuf, 0, parsed.packedWeights);
      return parsed;
    };

    const resize = (w: number, h: number) => {
      width = Math.max(1, w | 0);
      height = Math.max(1, h | 0);
    };

    const encode = (
      encoder: any,
      inputs: {
        noisyView: any;
        historyView: any;
        albedoView: any;
        normalRoughView: any;
        depthMotionView: any;
        prevAlbedoTex?: any;
        prevNormalRoughTex?: any;
        prevAlbedoView?: any;
        prevNormalRoughView?: any;
        outputView: any;
        reset?: boolean;
      },
    ) => {
      if (disposed) return;
      const uData = new ArrayBuffer(64);
      const f32 = new Float32Array(uData);
      const u32 = new Uint32Array(uData);
      f32[0] = width; f32[1] = height; f32[2] = 1 / width; f32[3] = 1 / height;
      f32[4] = fireflyClamp; f32[5] = 0.05; f32[6] = 0.92; f32[7] = inputs.reset ? 1.0 : 0.0;
      u32[8] = 0; u32[9] = 512; u32[10] = 544; u32[11] = 1056;
      u32[12] = 1072; u32[13] = 1136; u32[14] = 0; u32[15] = 0;
      device.queue.writeBuffer(uniformBuf, 0, uData);

      const prevAlbedo = inputs.prevAlbedoTex ?? inputs.prevAlbedoView ?? inputs.albedoView;
      const prevNormalRough = inputs.prevNormalRoughTex ?? inputs.prevNormalRoughView ?? inputs.normalRoughView;
      const views = [inputs.noisyView, inputs.historyView, inputs.albedoView, inputs.normalRoughView, inputs.depthMotionView, inputs.outputView, prevAlbedo, prevNormalRough];
      if (!cachedBindGroup || views.some((view, idx) => view !== cachedViews[idx])) {
        cachedViews = views;
        cachedBindGroup = device.createBindGroup({
          label: "neural-denoise-bg",
          layout: bindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: inputs.noisyView },
            { binding: 2, resource: inputs.historyView },
            { binding: 3, resource: inputs.albedoView },
            { binding: 4, resource: inputs.normalRoughView },
            { binding: 5, resource: inputs.depthMotionView },
            { binding: 6, resource: { buffer: weightsBuf } },
            { binding: 7, resource: inputs.outputView },
            { binding: 8, resource: prevAlbedo },
            { binding: 9, resource: prevNormalRough },
          ],
        });
      }
      const pass = encoder.beginComputePass({ label: "neural-denoise-pass" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, cachedBindGroup);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
      pass.end();
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      uniformBuf?.destroy?.();
      weightsBuf?.destroy?.();
    };

    return {
      loadWeights,
      resize,
      encode,
      denoise: encode,
      dispose,
      getStats: () => ({ width, height, paramCount: activeWeights.paramCount, format: activeWeights.format, disposed }),
    };
  }

  const api = {
    WGSL_NEURAL_DENOISE_TEMPORAL,
    WGSL_NEURAL_UPSCALE_2X,
    createNeuralDenoiser,
  };
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_neural_denoise_api = api;
  (globalThis as any).__gosx_scene3d_neural_denoise_api = api;
})();
