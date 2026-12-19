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
  "@group(0) @binding(1) var<storage, read> mlpWeights: array<u32>;", // 16->32->32->4 = 1732 floats
  "@group(0) @binding(2) var cubeOut: texture_storage_2d_array<rgba16float, write>;",
  mlShaderWGSL([16, 32, 32, 4]),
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
  "    let rgb = max(exp(clamp(mlEvaluate(x, params.offsets1.w != 0u).rgb, vec3f(-2.0), vec3f(2.5))) - vec3f(1.0), vec3f(0.0));",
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

    const weights = createMLShaderWeights(device, "neural-ibl-weights", IBL_DIMS, "sky_ibl", 0.04, () => { radBindGroups.length = 0; irrBindGroup = null; });

    const radUniformBufs = Array.from({ length: mipLevels }, (_, mip) =>
      device.createBuffer({ label: `neural-ibl-rad-params-${mip}`, size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    );
    const irrUniformBuf = device.createBuffer({ label: "neural-ibl-irr-params", size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });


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
    const radBindGroups: any[] = [];
    let irrBindGroup: any = null;
    const buf = new ArrayBuffer(80);
    const f = new Float32Array(buf);
    const u = new Uint32Array(buf);
    function ensureBindGroups() {
      const weightsBuf = weights.gpu();
      if (irrBindGroup) return;
      for (let mip = 0; mip < mipLevels; mip++) {
        radBindGroups.push(device.createBindGroup({
          label: "neural-ibl-rad-bg-" + mip,
          layout: radPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: radUniformBufs[mip]! } },
            { binding: 1, resource: { buffer: weightsBuf } },
            { binding: 2, resource: radViews[mip]! },
          ],
        }));
      }
      irrBindGroup = device.createBindGroup({
        label: "neural-ibl-irr-bg",
        layout: irrPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: irrUniformBuf } },
          { binding: 1, resource: { buffer: weightsBuf } },
          { binding: 2, resource: irrView },
        ],
      });
    }

    const loadWeights = (bytes: ArrayBuffer | ArrayBufferView) => {
      return disposed ? weights.current() : weights.load(bytes);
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
      ensureBindGroups();
      const sd = sky.sunDirection || [0.4, 0.55, 0.72];
      const sdLen = Math.hypot(sd[0] ?? 0, sd[1] ?? 1, sd[2] ?? 0);
      const snx = sdLen > 1e-6 ? (sd[0] ?? 0) / sdLen : 0;
      const sny = sdLen > 1e-6 ? (sd[1] ?? 1) / sdLen : 1;
      const snz = sdLen > 1e-6 ? (sd[2] ?? 0) / sdLen : 0;
      const ga = sky.groundAlbedo || [0.22, 0.24, 0.2];

      for (let mip = 0; mip < mipLevels; mip++) {
        const mSize = Math.max(1, radSize >> mip);
        const rough = mipLevels > 1 ? mip / (mipLevels - 1) : 0.0;

        f[0] = snx; f[1] = sny; f[2] = snz; f[3] = sny;
        f[4] = sky.turbidity ?? 0.35; f[5] = rough; f[6] = sky.cloudCover ?? 0.1; f[7] = mSize;
        f[8] = ga[0] ?? 0.22; f[9] = ga[1] ?? 0.24; f[10] = ga[2] ?? 0.2; f[11] = sky.exposureScale ?? 1.0;
        // 16->32->32->4 exact offsets: w1=0 (512), b1=512 (32), w2=544 (1024), b2=1568 (32), w3=1600 (128), b3=1728 (4)
        u[12] = 0; u[13] = 512; u[14] = 544; u[15] = 1568;
        u[16] = 1600; u[17] = 1728; u[18] = mSize >>> 0; u[19] = weights.packed();
        device.queue.writeBuffer(radUniformBufs[mip]!, 0, buf);

        const bg = radBindGroups[mip]!;
        const pass = encoder.beginComputePass({ label: `neural-ibl-rad-pass-${mip}` });
        pass.setPipeline(radPipe);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(Math.ceil(mSize / 8), Math.ceil(mSize / 8), 6);
        pass.end();
      }

      f[5] = 0.98; f[7] = irrSize;
      u[18] = irrSize >>> 0;
      device.queue.writeBuffer(irrUniformBuf, 0, buf);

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
      weights.dispose();
      radTex?.destroy?.();
      irrTex?.destroy?.();
    };

    return {
      loadWeights,
      encode,
      getRadianceTexture: () => radTex,
      getIrradianceTexture: () => irrTex,
      dispose,
      getStats: () => ({ radSize, irrSize, mipLevels, ...weights.stats(), disposed }),
    };
  }

  // Keep both cube views alive across sun changes. Local probe arrays
  // compare record identity, so publish a new record after a fresh bake.
  function createSkyLighting(device: any, bytes: ArrayBufferView) {
    const predictor = createNeuralIBLPredictor(device, { mipLevels: 5 });
    try { predictor.loadWeights(bytes); } catch (error) { predictor.dispose(); throw error; }
    function cube(texture: any, levels: number) {
      return { texture, view: texture.createView({ dimension: "cube" }),
        width: texture.width, height: texture.height, levels, layers: 1, loaded: true, ready: true };
    }
    const radiance = cube(predictor.getRadianceTexture(), 5);
    const irradiance = cube(predictor.getIrradianceTexture(), 1);
    const sun: [number, number, number] = [0, 0, 0];
    const ground: [number, number, number] = [0.22, 0.24, 0.2];
    const input = { sunDirection: sun, groundAlbedo: ground, turbidity: 0, cloudCover: 0, exposureScale: 0 };
    const diagnostics = { requested: true, active: true, state: "active", reason: "", source: "neural-sky",
      radianceMipLevels: 5, bakes: 0 };
    let result: any = null;
    function update(encoder: any, sky: any, color: ArrayLike<number> | null) {
      let x = sky.sunDirection?.x || 0, y = sky.sunDirection?.y || 0, z = sky.sunDirection?.z || 0;
      if (Math.hypot(x, y, z) <= 1e-9) { x = 0; y = Math.sin(Math.PI / 30); z = -Math.cos(Math.PI / 30); }
      const turbidity = Math.max(0, Math.min(1, ((sky.turbidity || 10) - 1) / 19));
      const clouds = Math.max(0, Math.min(1, sky.clouds?.coverage || 0)), scale = sky.intensity || 1;
      const r = color?.[0] ?? 0.22, g = color?.[1] ?? 0.24, b = color?.[2] ?? 0.2;
      if (result && sun[0] === x && sun[1] === y && sun[2] === z && ground[0] === r &&
          ground[1] === g && ground[2] === b && input.turbidity === turbidity &&
          input.cloudCover === clouds && input.exposureScale === scale) return result;
      sun[0] = x; sun[1] = y; sun[2] = z;
      ground[0] = r; ground[1] = g; ground[2] = b;
      input.turbidity = turbidity; input.cloudCover = clouds; input.exposureScale = scale;
      result = null;
      predictor.encode(encoder, input);
      diagnostics.bakes++;
      return result = { key: "", active: true, diagnostics, radiance: { ...radiance },
        irradiance: { ...irradiance }, brdfLUT: null };
    }
    return { update, dispose: predictor.dispose };
  }

  const api = {
    WGSL_NEURAL_IBL_RADIANCE,
    WGSL_NEURAL_IBL_IRRADIANCE,
    createNeuralIBLPredictor, createSkyLighting,
  };
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_neural_ibl_api = api;
  (globalThis as any).__gosx_scene3d_neural_ibl_api = api;
})();
