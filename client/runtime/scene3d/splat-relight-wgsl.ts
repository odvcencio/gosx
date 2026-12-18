// Relightable & Shadow-Receiving Deformable 3DGS Shader Pass (Eos MLL v1).
// Extracts per-splat shortest-axis geometric normals (preserving NeDO polar
// quaternion rotation), predicts intrinsic albedo & roughness via a 12->24->24->4
// neural MLP, and modulates each splat under live directional sun + sky + shadows.
// Exposed via window.__gosx_scene3d_splat_relight_api.

const WGSL_SPLAT_RELIGHT_COMPUTE = [
  "struct SplatRecord {",
  "    positionOpacity: vec4f,",
  "    scale: vec4f,",
  "    rotation: vec4f,",
  "    color: vec4f,",
  "};",
  "struct SplatRelightParams {",
  "    cameraPos: vec4f,",     // xyz, splatCount (bitcast u32 in w)
  "    sunDirShadow: vec4f,",  // xyz normalized, shadowAttenuation [0..1]
  "    sunColorInt: vec4f,",   // rgb, intensity
  "    skyGroundTint: vec4f,", // skyRGB or ambientStrength in w
  "    offsets0: vec4u,",      // w1, b1, w2, b2
  "    offsets1: vec4u,",      // w3, b3, splatCount, ambientMixBits
  "};",
  "@group(0) @binding(0) var<uniform> params: SplatRelightParams;",
  "@group(0) @binding(1) var<storage, read> splatsIn: array<SplatRecord>;",
  "@group(0) @binding(2) var<storage, read> mlpWeights: array<f32>;",
  "@group(0) @binding(3) var<storage, read_write> splatsOut: array<SplatRecord>;",
  "fn srQuatRotate(q: vec4f, v: vec3f) -> vec3f {",
  "    let u = q.yzw;",
  "    return v + 2.0 * cross(u, cross(u, v) + q.x * v);",
  "}",
  "fn srSafeNormalize(v: vec3f, fallback: vec3f) -> vec3f {",
  "    let len2 = dot(v, v);",
  "    if (all(v == v) && all(abs(v) < vec3f(1e20)) && len2 > 1e-12 && len2 < 1e20) { return v * inverseSqrt(len2); }",
  "    return fallback;",
  "}",
  "fn srGeluTanh(x: f32) -> f32 {",
  "    let xClamped = clamp(x, -10.0, 10.0);",
  "    let x3 = xClamped * xClamped * xClamped;",
  "    return 0.5 * xClamped * (1.0 + tanh(0.7978845608028654 * (xClamped + 0.044715 * x3)));",
  "}",
  "fn srSigmoid(x: f32) -> f32 {",
  "    return 1.0 / (1.0 + exp(-clamp(x, -16.0, 16.0)));",
  "}",
  "fn srExtractNormal(scale: vec3f, rot: vec4f, viewDir: vec3f) -> vec3f {",
  "    let s = abs(scale);",
  "    var localAxis = vec3f(0.0, 0.0, 1.0);",
  "    if (s.x <= s.y && s.x <= s.z) {",
  "        localAxis = vec3f(1.0, 0.0, 0.0);",
  "    } else if (s.y <= s.x && s.y <= s.z) {",
  "        localAxis = vec3f(0.0, 1.0, 0.0);",
  "    }",
  "    var n = normalize(srQuatRotate(normalize(rot), localAxis));",
  "    if (dot(n, viewDir) < 0.0) { n = -n; }",
  "    return n;",
  "}",
  "@compute @workgroup_size(64, 1, 1)",
  "fn splatRelight(@builtin(global_invocation_id) gid: vec3u) {",
  "    let idx = gid.x;",
  "    if (idx >= params.offsets1.z) { return; }",
  "    let sp = splatsIn[idx];",
  "    let viewDir = srSafeNormalize(params.cameraPos.xyz - sp.positionOpacity.xyz, vec3f(0.0, 0.0, 1.0));",
  "    let lightDir = srSafeNormalize(params.sunDirShadow.xyz, vec3f(0.0, 1.0, 0.0));",
  "    let n = srExtractNormal(sp.scale.xyz, sp.rotation, viewDir);",
  "",
  "    var feat: array<f32, 12>;",
  "    feat[0] = sp.color.r; feat[1] = sp.color.g; feat[2] = sp.color.b;",
  "    feat[3] = n.x;        feat[4] = n.y;        feat[5] = n.z;",
  "    feat[6] = viewDir.x;  feat[7] = viewDir.y;  feat[8] = viewDir.z;",
  "    feat[9] = lightDir.x; feat[10] = lightDir.y; feat[11] = lightDir.z;",
  "",
  "    var h1: array<f32, 24>;",
  "    for (var o: u32 = 0u; o < 24u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets0.y + o];",
  "        let row = params.offsets0.x + o * 12u;",
  "        for (var i: u32 = 0u; i < 12u; i++) { acc += mlpWeights[row + i] * feat[i]; }",
  "        h1[o] = srGeluTanh(acc);",
  "    }",
  "    var h2: array<f32, 24>;",
  "    for (var o: u32 = 0u; o < 24u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets0.w + o];",
  "        let row = params.offsets0.z + o * 24u;",
  "        for (var i: u32 = 0u; i < 24u; i++) { acc += mlpWeights[row + i] * h1[i]; }",
  "        h2[o] = srGeluTanh(acc);",
  "    }",
  "    var out4: array<f32, 4>;",
  "    for (var o: u32 = 0u; o < 4u; o++) {",
  "        var acc: f32 = mlpWeights[params.offsets1.y + o];",
  "        let row = params.offsets1.x + o * 24u;",
  "        for (var i: u32 = 0u; i < 24u; i++) { acc += mlpWeights[row + i] * h2[i]; }",
  "        out4[o] = acc;",
  "    }",
  "",
  "    let predAlbedo = clamp(vec3f(out4[0], out4[1], out4[2]), vec3f(0.02), vec3f(1.2));",
  "    let blendRaw = params.skyGroundTint.w;",
  "    let intrinsic = mix(max(sp.color.rgb, vec3f(0.0)), predAlbedo, clamp(blendRaw, 0.0, 1.0));",
  "    let rough = clamp(srSigmoid(out4[3]), 0.08, 0.96);",
  "",
  "    let ndotl = max(dot(n, lightDir), 0.0);",
  "    let ndotv = max(dot(n, viewDir), 1e-4);",
  "    let halfVec = srSafeNormalize(lightDir + viewDir, n);",
  "    let ndoth = max(dot(n, halfVec), 0.0);",
  "    let vdoth = clamp(dot(viewDir, halfVec), 0.0, 1.0);",
  "    let alphaR = rough * rough;",
  "    let alpha2 = alphaR * alphaR;",
  "    let denom = max(ndoth * ndoth * (alpha2 - 1.0) + 1.0, 1e-4);",
  "    let D = alpha2 / max(3.14159265 * denom * denom, 1e-5);",
  "    let lambdaV = ndotl * sqrt(max(ndotv * ndotv * (1.0 - alpha2) + alpha2, 1e-5));",
  "    let lambdaL = ndotv * sqrt(max(ndotl * ndotl * (1.0 - alpha2) + alpha2, 1e-5));",
  "    let V = 0.5 / max(lambdaV + lambdaL, 1e-5);",
  "    let fresnel = vec3f(0.04) + (vec3f(1.0) - vec3f(0.04)) * pow(1.0 - vdoth, 5.0);",
  "    let spec = D * V * fresnel * ndotl * params.sunColorInt.w;",
  "    let sky = max(params.skyGroundTint.xyz, vec3f(0.0));",
  "    let skyBounce = sky * (0.5 + 0.5 * max(n.y, 0.0));",
  "    let groundBounce = vec3f(0.12, 0.10, 0.08) * (0.5 + 0.5 * max(-n.y, 0.0));",
  "    let hemi = skyBounce + groundBounce;",
  "    let grazing = pow(1.0 - ndotv, 5.0) * 0.025;",
  "    let shadow = clamp(params.sunDirShadow.w, 0.0, 1.0);",
  "    let litRGB = intrinsic * (hemi + params.sunColorInt.rgb * params.sunColorInt.w * ndotl * shadow) + params.sunColorInt.rgb * spec * shadow + intrinsic * grazing;",
  "",
  "    var outSplat = sp;",
  "    outSplat.color = vec4f(max(litRGB, vec3f(0.0)), sp.color.a);",
  "    splatsOut[idx] = outSplat;",
  "}",
].join("\n");

(function () {
  const RELIGHT_DIMS = [12, 24, 24, 4];

  function extractSplatGeometricNormalJS(
    scale: [number, number, number],
    quat: [number, number, number, number],
    viewDir: [number, number, number],
  ): [number, number, number] {
    const sx = Math.abs(scale[0]!), sy = Math.abs(scale[1]!), sz = Math.abs(scale[2]!);
    let ax = 0, ay = 0, az = 1;
    if (sx <= sy && sx <= sz) { ax = 1; ay = 0; az = 0; }
    else if (sy <= sx && sy <= sz) { ax = 0; ay = 1; az = 0; }
    const qLen = Math.hypot(quat[0]!, quat[1]!, quat[2]!, quat[3]!) || 1.0;
    const qw = quat[0]! / qLen, qx = quat[1]! / qLen, qy = quat[2]! / qLen, qz = quat[3]! / qLen;
    // Rotate (ax, ay, az) by (qw, u=(qx,qy,qz)) matching splat-wgsl.ts quatRotate
    const uvx = qy * az - qz * ay + qw * ax;
    const uvy = qz * ax - qx * az + qw * ay;
    const uvz = qx * ay - qy * ax + qw * az;
    let nx = ax + 2.0 * (qy * uvz - qz * uvy);
    let ny = ay + 2.0 * (qz * uvx - qx * uvz);
    let nz = az + 2.0 * (qx * uvy - qy * uvx);
    const nLen = Math.hypot(nx, ny, nz) || 1.0;
    nx /= nLen; ny /= nLen; nz /= nLen;
    if (nx * viewDir[0]! + ny * viewDir[1]! + nz * viewDir[2]! < 0) {
      nx = -nx; ny = -ny; nz = -nz;
    }
    return [nx, ny, nz];
  }

  function createSplatRelighter(device: any, config: { intrinsicMix?: number } = {}) {
    const intrinsicMix = Math.max(0, Math.min(1, config.intrinsicMix ?? 0.65));
    let disposed = false;

    const mllApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_neural_mll_api)
      || (globalThis as any).__gosx_scene3d_neural_mll_api;
    let activeWeights = mllApi
      ? mllApi.buildDefaultShaderMLP(RELIGHT_DIMS, "splat_relight", 0.04)
      : { packedWeights: new Float32Array(1012), paramCount: 1012, format: "default" };

    const uniformBuf = device.createBuffer({ label: "splat-relight-params", size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const weightsBuf = device.createBuffer({ label: "splat-relight-weights", size: activeWeights.packedWeights.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(weightsBuf, 0, activeWeights.packedWeights);

    const mod = device.createShaderModule({ label: "splat-relight", code: WGSL_SPLAT_RELIGHT_COMPUTE });
    const pipe = device.createComputePipeline({ label: "splat-relight-pipe", layout: "auto", compute: { module: mod, entryPoint: "splatRelight" } });
    let cachedInBuf: any = null, cachedOutBuf: any = null, cachedBindGroup: any = null;

    const loadWeights = (bytes: ArrayBuffer | ArrayBufferView) => {
      if (disposed || !mllApi) return activeWeights;
      const parsed = mllApi.parseShaderMLL(bytes, RELIGHT_DIMS);
      activeWeights = parsed;
      device.queue.writeBuffer(weightsBuf, 0, parsed.packedWeights);
      return parsed;
    };

    const encode = (
      encoder: any,
      splatsInBuf: any,
      splatsOutBuf: any,
      splatCount: number,
      light: {
        cameraPos?: [number, number, number];
        sunDirection?: [number, number, number];
        sunColor?: [number, number, number];
        sunIntensity?: number;
        skyTint?: [number, number, number];
        shadowFactor?: number;
      } = {},
    ) => {
      if (disposed || splatCount <= 0) return;
      const buf = new ArrayBuffer(96);
      const f = new Float32Array(buf);
      const u = new Uint32Array(buf);
      const cam = light.cameraPos || [0, 1.5, 4];
      const sunD = light.sunDirection || [0.4, 0.85, 0.35];
      const sunC = light.sunColor || [1.0, 0.96, 0.9];
      const sky = light.skyTint || [0.35, 0.55, 0.9];
      f[0] = cam[0] ?? 0; f[1] = cam[1] ?? 1.5; f[2] = cam[2] ?? 4; f[3] = splatCount;
      f[4] = sunD[0] ?? 0.4; f[5] = sunD[1] ?? 0.85; f[6] = sunD[2] ?? 0.35; f[7] = light.shadowFactor ?? 1.0;
      f[8] = sunC[0] ?? 1.0; f[9] = sunC[1] ?? 0.96; f[10] = sunC[2] ?? 0.9; f[11] = light.sunIntensity ?? 1.25;
      f[12] = sky[0] ?? 0.35; f[13] = sky[1] ?? 0.55; f[14] = sky[2] ?? 0.9; f[15] = intrinsicMix;
      // 12->24->24->4 exact offsets: w1=0 (288), b1=288 (24), w2=312 (576), b2=888 (24), w3=912 (96), b3=1008 (4)
      u[16] = 0; u[17] = 288; u[18] = 312; u[19] = 888;
      u[20] = 912; u[21] = 1008; u[22] = splatCount >>> 0; u[23] = 0;
      device.queue.writeBuffer(uniformBuf, 0, buf);

      let bg = cachedBindGroup;
      if (!bg || cachedInBuf !== splatsInBuf || cachedOutBuf !== splatsOutBuf) {
        bg = device.createBindGroup({
          label: "splat-relight-bg",
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: { buffer: splatsInBuf } },
            { binding: 2, resource: { buffer: weightsBuf } },
            { binding: 3, resource: { buffer: splatsOutBuf } },
          ],
        });
        cachedInBuf = splatsInBuf; cachedOutBuf = splatsOutBuf; cachedBindGroup = bg;
      }
      const pass = encoder.beginComputePass({ label: "splat-relight-pass" });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(splatCount / 64), 1, 1);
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
      encode,
      dispose,
      getStats: () => ({ paramCount: activeWeights.paramCount, format: activeWeights.format, intrinsicMix, disposed }),
    };
  }

  const api = {
    WGSL_SPLAT_RELIGHT_COMPUTE,
    extractSplatGeometricNormalJS,
    createSplatRelighter,
  };
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_splat_relight_api = api;
  (globalThis as any).__gosx_scene3d_splat_relight_api = api;
})();
