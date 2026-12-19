// WebGPU Neural Material BRDF Baker & Lookup (Eos MLL v1).
// Bakes measured/iridescent/velvet 6->32->32->3 neural BRDF MLPs into a fast
// 64x64x4 rgba16float LUT texture array for Selena / native-lit.wgsl sampling.
// Exposed via window.__gosx_scene3d_neural_brdf_api.

const WGSL_NEURAL_BRDF_BAKE = [
  "struct NeuralBRDFParams {",
  "    gridDims: vec4u,",   // width(64), height(64), layers(4), tintParamBits
  "    offsets0: vec4u,",   // w1, b1, w2, b2
  "    offsets1: vec4u,",   // w3, b3, res0, res1
  "    tintParams: vec4f,", // tintParam, hDotLScale, res0, res1
  "};",
  "@group(0) @binding(0) var<uniform> params: NeuralBRDFParams;",
  "@group(0) @binding(1) var<storage, read> mlpWeights: array<u32>;", // 6->32->32->3 = 1379 floats
  "@group(0) @binding(2) var lutOut: texture_storage_2d_array<rgba16float, write>;",
  mlShaderWGSL([6, 32, 32, 3]),
  "@compute @workgroup_size(8, 8, 1)",
  "fn bakeNeuralBRDF(@builtin(global_invocation_id) gid: vec3u) {",
  "    if (gid.x >= params.gridDims.x || gid.y >= params.gridDims.y || gid.z >= params.gridDims.z) { return; }",
  "    let ndoth = (f32(gid.x) + 0.5) / max(f32(params.gridDims.x), 1.0);",
  "    let ndotv = max(0.02, (f32(gid.y) + 0.5) / max(f32(params.gridDims.y), 1.0));",
  "    let rough = mix(0.06, 0.96, (f32(gid.z) + 0.5) / max(f32(params.gridDims.z), 1.0));",
  "    let ndotl = max(0.02, mix(ndotv, ndoth, 0.45));",
  "    let hdotl = clamp(0.5 + 0.5 * ndoth * params.tintParams.y, 0.02, 1.0);",
  "    let tint = params.tintParams.x;",
  "    var x: array<f32, 6>;",
  "    x[0] = ndoth; x[1] = ndotv; x[2] = ndotl; x[3] = hdotl; x[4] = rough; x[5] = tint;",
  "",
  "    let rgb = clamp(mlEvaluate(x, params.offsets1.w != 0u).rgb, vec3f(0.0), vec3f(2.5));",
  "    textureStore(lutOut, vec2i(i32(gid.x), i32(gid.y)), i32(gid.z), vec4f(rgb, 1.0));",
  "}",
].join("\n");

const WGSL_SAMPLE_NEURAL_BRDF = [
  "fn gosxSampleNeuralBRDF(",
  "    lut: texture_2d_array<f32>,",
  "    lutSamp: sampler,",
  "    nDotH: f32,",
  "    nDotV: f32,",
  "    roughness: f32",
  ") -> vec3f {",
  "    let uv = vec2f(clamp(nDotH, 0.01, 0.99), clamp(nDotV, 0.02, 0.99));",
  "    let sliceCount = textureNumLayers(lut);",
  "    let fSlice = clamp((roughness - 0.06) / 0.90, 0.0, 1.0) * f32(max(sliceCount - 1u, 1u));",
  "    let i0 = i32(floor(fSlice));",
  "    let i1 = min(i0 + 1, i32(sliceCount) - 1);",
  "    let t = fSlice - f32(i0);",
  "    let dims = vec2f(textureDimensions(lut, 0));",
  "    let sampleUv = (uv * (dims - vec2f(1.0)) + vec2f(0.5)) / dims;",
  "    let c0 = textureSampleLevel(lut, lutSamp, sampleUv, i0, 0.0).rgb;",
  "    let c1 = textureSampleLevel(lut, lutSamp, sampleUv, i1, 0.0).rgb;",
  "    return max(mix(c0, c1, t), vec3f(0.0));",
  "}",
].join("\n");

(function () {
  const BRDF_DIMS = [6, 32, 32, 3];

  function createNeuralBRDFSystem(device: any, config: { lutSize?: number; layers?: number } = {}) {
    const lutSize = Math.max(16, (config.lutSize ?? 64) | 0);
    const layers = Math.max(2, (config.layers ?? 4) | 0);
    let disposed = false;

    const weights = createMLShaderWeights(device, "neural-brdf-weights", BRDF_DIMS, "brdf_velvet", 0.05, () => { bakeBindGroup = null; });

    const uniformBuf = device.createBuffer({ label: "neural-brdf-params", size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });


    const lutTex = device.createTexture({
      label: "neural-brdf-lut",
      size: { width: lutSize, height: lutSize, depthOrArrayLayers: layers },
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const lutStorageView = lutTex.createView({ dimension: "2d-array" });
    const lutSampleView = lutTex.createView({ dimension: "2d-array" });

    const mod = device.createShaderModule({ label: "neural-brdf-bake", code: WGSL_NEURAL_BRDF_BAKE });
    const pipe = device.createComputePipeline({ label: "neural-brdf-bake-pipe", layout: "auto", compute: { module: mod, entryPoint: "bakeNeuralBRDF" } });

    let bakeBindGroup: any;

    const buf = new ArrayBuffer(64);
    const u = new Uint32Array(buf);
    const f = new Float32Array(buf);
    const encodeBake = (encoder: any, tintParam = 0.5) => {
      if (disposed) return;
      const weightsBuf = weights.gpu();
      u[0] = lutSize >>> 0; u[1] = lutSize >>> 0; u[2] = layers >>> 0; u[3] = 0;
      // 6->32->32->3 exact offsets: w1=0 (192), b1=192 (32), w2=224 (1024), b2=1248 (32), w3=1280 (96), b3=1376 (3)
      u[4] = 0; u[5] = 192; u[6] = 224; u[7] = 1248;
      u[8] = 1280; u[9] = 1376; u[10] = 0; u[11] = weights.packed();
      f[12] = tintParam; f[13] = 1.0; f[14] = 0.0; f[15] = 0.0;
      device.queue.writeBuffer(uniformBuf, 0, buf);

      const bg = bakeBindGroup || (bakeBindGroup = device.createBindGroup({
        label: "neural-brdf-bg",
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: { buffer: weightsBuf } },
          { binding: 2, resource: lutStorageView },
        ],
      }));
      const pass = encoder.beginComputePass({ label: "neural-brdf-bake-pass" });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(lutSize / 8), Math.ceil(lutSize / 8), layers);
      pass.end();
    };

    const bakeFromMLL = (bytes: ArrayBuffer | ArrayBufferView, encoder?: any, tintParam = 0.5) => {
      if (disposed) return weights.current();
      const parsed = weights.load(bytes);
      if (encoder) encodeBake(encoder, tintParam);
      return parsed;
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      uniformBuf?.destroy?.();
      weights.dispose();
      lutTex?.destroy?.();
    };

    return {
      bakeFromMLL,
      encodeBake,
      getLUTTexture: () => lutTex,
      getLUTSampleView: () => lutSampleView,
      dispose,
      getStats: () => ({ lutSize, layers, ...weights.stats(), disposed }),
    };
  }

  // Copy the native half floats into a read-only storage table. No
  // readback, conversion or additional material texture/sampler is needed.
  function bakeMaterialTable(device: any, bytes: ArrayBuffer | ArrayBufferView) {
    const baker = createNeuralBRDFSystem(device);
    let table: any;
    try {
      const encoder = device.createCommandEncoder({ label: "gosx-neural-brdf-bake" });
      const model = baker.bakeFromMLL(bytes, encoder);
      if (!model.config.kind?.startsWith("brdf_")) throw new Error("Expected a BRDF model");
      table = device.createBuffer({ label: "gosx-neural-brdf-table", size: 64 * 64 * 4 * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      encoder.copyTextureToBuffer({ texture: baker.getLUTTexture() },
        { buffer: table, bytesPerRow: 64 * 8, rowsPerImage: 64 }, [64, 64, 4]);
      device.queue.submit([encoder.finish()]);
      return table;
    } catch (err) {
      table?.destroy();
      throw err;
    } finally { baker.dispose(); }
  }

  const api = {
    bakeMaterialTable,
    WGSL_NEURAL_BRDF_BAKE,
    WGSL_SAMPLE_NEURAL_BRDF,
    createNeuralBRDFSystem,
  };
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_neural_brdf_api = api;
  (globalThis as any).__gosx_scene3d_neural_brdf_api = api;
})();
