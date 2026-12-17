// WebGPU Dynamic Neural Sky-to-IBL Probe Predictor (Eos MLL v1).
// Synthesizes 6-face rgba16float prefiltered radiance + irradiance cubemaps
// compatible with wgpuProbeCubeArray in environment-probes.ts from continuous
// sun elevation, turbidity, ground albedo, and cloud parameters.
// Exposed via window.__gosx_scene3d_neural_ibl_api.

const WGSL_NEURAL_IBL_COMMON = [
  "struct NeuralIBLParams {",
  "    sunDirElev: vec4f,",    // xyz normalized sun dir, sunElevSin
  "    atmParams: vec4f,",     // turbidity, roughness, cloudCover, faceSize
  "    groundAlbedo: vec4f,",  // rgb, exposureScale
  "    offsets0: vec4u,",      // w1, b1, w2, b2
  "    offsets1: vec4u,",      // w3, b3, faceSize, res1
  "};",
  "@group(0) @binding(0) var<uniform> params: NeuralIBLParams;",
  "@group(0) @binding(1) var<storage, read> mlpWeights: array<f32>;", // 16->32->32->4 = 1732 floats
  "@group(0) @binding(2) var cubeOut: texture_storage_2d_array<rgba16float, write>;",
  "fn iblGeluTanh(x: f32) -> f32 {",
  "    let xc = clamp(x, -10.0, 10.0);",
  "    let x3 = xc * xc * xc;",
  "    return 0.5 * xc * (1.0 + tanh(0.7978845608028654 * (xc + 0.044715 * x3)));",
  "}",
  "fn iblCubeDir(face: u32, uv: vec2f) -> vec3f {",
  "    let u = uv.x * 2.0 - 1.0;",
  "    let v = 1.0 - uv.y * 2.0;",
  "    if (face == 0u) { return normalize(vec3f( 1.0,  v, -u)); }",
  "    if (face == 1u) { return normalize(vec3f(-1.0,  v,  u)); }",
  "    if (face == 2u) { return normalize(vec3f(   u,  1.0, -v)); }",
  "    if (face == 3u) { return normalize(vec3f(   u, -1.0,  v)); }",
  "    if (face == 4u) { return normalize(vec3f(   u,  v,  1.0)); }",
  "    return normalize(vec3f(-u, v, -1.0));",
  "}",
  "fn iblPredictSky(dir: vec3f, rough: f32) -> vec4f {",
  "    let sunLen = length(params.sunDirElev.xyz);",
  "    var sunDir = vec3f(0.0, 1.0, 0.0);",
  "    if (sunLen > 0.000001) { sunDir = params.sunDirElev.xyz / sunLen; }",
  "    let rayY = clamp(dir.y, -1.0, 1.0);",
  "    let zenith = clamp(rayY, 0.02, 1.0);",
  "    let horizonF = exp(-4.0 * zenith);",
  "    let sunDot = clamp(dot(dir, sunDir), -1.0, 1.0);",
  "    var x: array<f32, 16>;",
  "    x[0] = dir.x;  x[1] = dir.y;  x[2] = dir.z;",
  "    x[3] = sunDir.x; x[4] = sunDir.y; x[5] = sunDir.z;",
  "    x[6] = params.sunDirElev.w;",
  "    x[7] = params.atmParams.x;",
  "    x[8] = rough;",
  "    x[9] = params.groundAlbedo.x; x[10] = params.groundAlbedo.y; x[11] = params.groundAlbedo.z;",
  "    x[12] = params.atmParams.z;",
  "    x[13] = rayY;",
  "    x[14] = sunDot;",
  "    x[15] = horizonF;",
  "",
  "    var h1: array<f32, 32>;",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets0.y + o];",
  "        let row = params.offsets0.x + o * 16u;",
  "        for (var i: u32 = 0u; i < 16u; i++) { acc += mlpWeights[row + i] * x[i]; }",
  "        h1[o] = iblGeluTanh(acc);",
  "    }",
  "    var h2: array<f32, 32>;",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets0.w + o];",
  "        let row = params.offsets0.z + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) { acc += mlpWeights[row + i] * h1[i]; }",
  "        h2[o] = iblGeluTanh(acc);",
  "    }",
  "    var rgb = vec3f(0.0);",
  "    for (var o: u32 = 0u; o < 3u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets1.y + o];",
  "        let row = params.offsets1.x + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) { acc += mlpWeights[row + i] * h2[i]; }",
  "        rgb[o] = max(exp(clamp(acc, -2.0, 2.5)) - 1.0, 0.0);",
  "    }",
  "    return vec4f(rgb * params.groundAlbedo.w, 1.0);",
  "}",
].join("\n");

const WGSL_NEURAL_IBL_RADIANCE = [
  WGSL_NEURAL_IBL_COMMON,
  "@compute @workgroup_size(8, 8, 1)",
  "fn predictSkyRadianceCube(@builtin(global_invocation_id) gid: vec3u) {",
  "    let sz = params.offsets1.z;",
  "    if (gid.x >= sz || gid.y >= sz || gid.z >= 6u) { return; }",
  "    let uv = (vec2f(f32(gid.x), f32(gid.y)) + 0.5) / max(f32(sz), 1.0);",
  "    let dir = iblCubeDir(gid.z, uv);",
  "    let col = iblPredictSky(dir, params.atmParams.y);",
  "    textureStore(cubeOut, vec2i(i32(gid.x), i32(gid.y)), i32(gid.z), col);",
  "}",
].join("\n");

const WGSL_NEURAL_IBL_IRRADIANCE = [
  WGSL_NEURAL_IBL_COMMON,
  "@compute @workgroup_size(8, 8, 1)",
  "fn predictSkyIrradianceCube(@builtin(global_invocation_id) gid: vec3u) {",
  "    let sz = params.offsets1.z;",
  "    if (gid.x >= sz || gid.y >= sz || gid.z >= 6u) { return; }",
  "    let uv = (vec2f(f32(gid.x), f32(gid.y)) + 0.5) / max(f32(sz), 1.0);",
  "    let n = iblCubeDir(gid.z, uv);",
  "    // Smooth diffuse irradiance estimate via roughness=0.98 + cosine hemisphere bias",
  "    let col = iblPredictSky(normalize(vec3f(n.x, max(n.y, -0.35), n.z)), 0.98);",
  "    textureStore(cubeOut, vec2i(i32(gid.x), i32(gid.y)), i32(gid.z), col);",
  "}",
].join("\n");

(function () {
  const IBL_DIMS = [16, 32, 32, 4];

  function createNeuralIBLPredictor(device: any, config: { radianceSize?: number; irradianceSize?: number; mipLevels?: number } = {}) {
    const radSize = Math.max(8, (config.radianceSize ?? 32) | 0);
    const irrSize = Math.max(4, (config.irradianceSize ?? 16) | 0);
    const mipLevels = Math.max(1, Math.min(5, Math.floor(Math.log2(radSize)) + 1, (config.mipLevels ?? 4) | 0));
    let disposed = false;

    const mllApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_neural_mll_api)
      || (globalThis as any).__gosx_scene3d_neural_mll_api;
    let activeWeights = mllApi
      ? mllApi.buildDefaultShaderMLP(IBL_DIMS, "sky_ibl", 0.04)
      : { packedWeights: new Float32Array(1732), paramCount: 1732, format: "default" };

    const radUniformBufs = Array.from({ length: mipLevels }, (_, mip) =>
      device.createBuffer({ label: `neural-ibl-rad-params-${mip}`, size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    );
    const irrUniformBuf = device.createBuffer({ label: "neural-ibl-irr-params", size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const weightsBuf = device.createBuffer({ label: "neural-ibl-weights", size: activeWeights.packedWeights.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(weightsBuf, 0, activeWeights.packedWeights);

    const radTex = device.createTexture({
      label: "neural-ibl-radiance",
      size: { width: radSize, height: radSize, depthOrArrayLayers: 6 },
      mipLevelCount: mipLevels,
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const irrTex = device.createTexture({
      label: "neural-ibl-irradiance",
      size: { width: irrSize, height: irrSize, depthOrArrayLayers: 6 },
      mipLevelCount: 1,
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });

    const radMod = device.createShaderModule({ label: "neural-ibl-rad", code: WGSL_NEURAL_IBL_RADIANCE });
    const irrMod = device.createShaderModule({ label: "neural-ibl-irr", code: WGSL_NEURAL_IBL_IRRADIANCE });
    const radPipe = device.createComputePipeline({ label: "neural-ibl-rad-pipe", layout: "auto", compute: { module: radMod, entryPoint: "predictSkyRadianceCube" } });
    const irrPipe = device.createComputePipeline({ label: "neural-ibl-irr-pipe", layout: "auto", compute: { module: irrMod, entryPoint: "predictSkyIrradianceCube" } });

    const radViews = Array.from({ length: mipLevels }, (_, mip) => radTex.createView({ dimension: "2d-array", baseMipLevel: mip, mipLevelCount: 1 }));
    const irrView = irrTex.createView({ dimension: "2d-array", baseMipLevel: 0, mipLevelCount: 1 });
    const radBindGroups = radViews.map((view, mip) => device.createBindGroup({
      label: `neural-ibl-rad-bg-${mip}`,
      layout: radPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: radUniformBufs[mip]! } },
        { binding: 1, resource: { buffer: weightsBuf } },
        { binding: 2, resource: view },
      ],
    }));
    const irrBindGroup = device.createBindGroup({
      label: "neural-ibl-irr-bg",
      layout: irrPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: irrUniformBuf } },
        { binding: 1, resource: { buffer: weightsBuf } },
        { binding: 2, resource: irrView },
      ],
    });

    const loadWeights = (bytes: ArrayBuffer | ArrayBufferView) => {
      if (disposed || !mllApi) return activeWeights;
      const parsed = mllApi.parseShaderMLL(bytes, IBL_DIMS);
      activeWeights = parsed;
      device.queue.writeBuffer(weightsBuf, 0, parsed.packedWeights);
      return parsed;
    };

    const encode = (
      encoder: any,
      sky: {
        sunDirection?: [number, number, number];
        turbidity?: number;
        cloudCover?: number;
        groundAlbedo?: [number, number, number];
        exposureScale?: number;
      } = {},
    ) => {
      if (disposed) return;
      const sd = sky.sunDirection || [0.4, 0.55, 0.72];
      const sdLen = Math.hypot(sd[0] ?? 0, sd[1] ?? 1, sd[2] ?? 0);
      const snx = sdLen > 1e-6 ? (sd[0] ?? 0) / sdLen : 0;
      const sny = sdLen > 1e-6 ? (sd[1] ?? 1) / sdLen : 1;
      const snz = sdLen > 1e-6 ? (sd[2] ?? 0) / sdLen : 0;
      const ga = sky.groundAlbedo || [0.22, 0.24, 0.2];

      for (let mip = 0; mip < mipLevels; mip++) {
        const mSize = Math.max(1, radSize >> mip);
        const rough = mipLevels > 1 ? mip / (mipLevels - 1) : 0.0;
        const buf = new ArrayBuffer(80);
        const f = new Float32Array(buf);
        const u = new Uint32Array(buf);
        f[0] = snx; f[1] = sny; f[2] = snz; f[3] = sny;
        f[4] = sky.turbidity ?? 0.35; f[5] = rough; f[6] = sky.cloudCover ?? 0.1; f[7] = mSize;
        f[8] = ga[0] ?? 0.22; f[9] = ga[1] ?? 0.24; f[10] = ga[2] ?? 0.2; f[11] = sky.exposureScale ?? 1.0;
        // 16->32->32->4 exact offsets: w1=0 (512), b1=512 (32), w2=544 (1024), b2=1568 (32), w3=1600 (128), b3=1728 (4)
        u[12] = 0; u[13] = 512; u[14] = 544; u[15] = 1568;
        u[16] = 1600; u[17] = 1728; u[18] = mSize >>> 0; u[19] = 0;
        device.queue.writeBuffer(radUniformBufs[mip]!, 0, buf);

        const bg = radBindGroups[mip]!;
        const pass = encoder.beginComputePass({ label: `neural-ibl-rad-pass-${mip}` });
        pass.setPipeline(radPipe);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(Math.ceil(mSize / 8), Math.ceil(mSize / 8), 6);
        pass.end();
      }

      const ibuf = new ArrayBuffer(80);
      const if32 = new Float32Array(ibuf);
      const iu32 = new Uint32Array(ibuf);
      if32[0] = snx; if32[1] = sny; if32[2] = snz; if32[3] = sny;
      if32[4] = sky.turbidity ?? 0.35; if32[5] = 0.98; if32[6] = sky.cloudCover ?? 0.1; if32[7] = irrSize;
      if32[8] = ga[0] ?? 0.22; if32[9] = ga[1] ?? 0.24; if32[10] = ga[2] ?? 0.2; if32[11] = sky.exposureScale ?? 1.0;
      iu32[12] = 0; iu32[13] = 512; iu32[14] = 544; iu32[15] = 1568;
      iu32[16] = 1600; iu32[17] = 1728; iu32[18] = irrSize >>> 0; iu32[19] = 0;
      device.queue.writeBuffer(irrUniformBuf, 0, ibuf);

      const pass = encoder.beginComputePass({ label: "neural-ibl-irr-pass" });
      pass.setPipeline(irrPipe);
      pass.setBindGroup(0, irrBindGroup);
      pass.dispatchWorkgroups(Math.ceil(irrSize / 8), Math.ceil(irrSize / 8), 6);
      pass.end();
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      for (const b of radUniformBufs) b?.destroy?.();
      irrUniformBuf?.destroy?.();
      weightsBuf?.destroy?.();
      radTex?.destroy?.();
      irrTex?.destroy?.();
    };

    return {
      loadWeights,
      encode,
      getRadianceTexture: () => radTex,
      getIrradianceTexture: () => irrTex,
      dispose,
      getStats: () => ({ radSize, irrSize, mipLevels, paramCount: activeWeights.paramCount, disposed }),
    };
  }

  const api = {
    WGSL_NEURAL_IBL_RADIANCE,
    WGSL_NEURAL_IBL_IRRADIANCE,
    createNeuralIBLPredictor,
  };
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_neural_ibl_api = api;
  (globalThis as any).__gosx_scene3d_neural_ibl_api = api;
})();
