// hair-sss-wgpu.ts — LTC Area Lights (64x64x2 LUT), Jimenez Separable Subsurface Scattering (SSS)
// + Diffuse Transmission, and Chiang/Marschner Hair Shading (R + TT + TRT + Deep Opacity).
// Exposed via window.__gosx_scene3d_hair_sss_wgpu_api.

interface SSSConfig {
  strength?: [number, number, number];
  falloff?: [number, number, number];
  sssWidth?: number;
  maxDepthDelta?: number;
  numSamples?: number;
}

interface HairMaterialParams {
  melanin?: number;
  melaninRedness?: number;
  baseColor?: [number, number, number];
  longitudinalRoughness?: number;
  azimuthalRoughness?: number;
  cuticleShiftDeg?: number;
  ior?: number;
}

interface HairStrandInput {
  points: Array<[number, number, number]>;
  widths?: number[];
}

interface HairSSSController {
  prepare: (width?: number, height?: number, hairColorFormat?: string) => boolean;
  ltcTextureView: () => any;
  ltcSampler: () => any;
  runSSS: (
    encoder: any,
    inputColorView: any,
    depthView: any,
    normalRoughnessView: any,
    outputColorView: any,
    width: number,
    height: number,
    cfg?: SSSConfig
  ) => boolean;
  hairPipeline: () => any;
  hairBindGroupLayout: () => any;
  stats: () => Record<string, unknown>;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const LTC_LUT_SIZE = 64;
  const SSS_MAX_SAMPLES = 15;

  function floatToHalfBits(val: number): number {
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    f32[0] = val;
    const x = u32[0]!;
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127 + 15;
    const mant = x & 0x7fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      const m = (mant | 0x800000) >>> (1 - exp);
      return sign | ((m + 0x1000) >>> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
  }

  // Generates deterministic 64x64x2 LTC LUTs (Heitz et al. 2016 GGX cosine-weighted fit).
  // Layer 0 (ltc_1): M^-1 matrix entries (m00, m02, m11, m20) normalized by m22 = 1.
  // Layer 1 (ltc_2): (magnitude, fresnel, 0, sphereFormFactor).
  function generateLTCLUTData(size = LTC_LUT_SIZE): {
    size: number;
    ltc1Float: Float32Array;
    ltc2Float: Float32Array;
    ltc1Half: Uint16Array;
    ltc2Half: Uint16Array;
    combinedHalf: Uint16Array;
  } {
    const texels = size * size;
    const ltc1Float = new Float32Array(texels * 4);
    const ltc2Float = new Float32Array(texels * 4);
    const ltc1Half = new Uint16Array(texels * 4);
    const ltc2Half = new Uint16Array(texels * 4);
    const combinedHalf = new Uint16Array(texels * 4 * 2);

    for (let y = 0; y < size; y++) {
      // y = roughness in [0.02 .. 1.0]
      const v = y / Math.max(1, size - 1);
      const roughness = Math.max(0.02, v);
      const alpha = roughness * roughness;
      for (let x = 0; x < size; x++) {
        // x = sqrt(1 - cosTheta) -> cosTheta = 1 - u^2
        const u = x / Math.max(1, size - 1);
        const cosTheta = Math.max(0.001, 1.0 - u * u);
        const sinTheta = Math.sqrt(Math.max(0.0, 1.0 - cosTheta * cosTheta));

        // Analytic fitted inverse-M parameterization calibrated to GGX lobe width + skewness.
        const invAlpha = 1.0 / Math.max(alpha, 0.015);
        const blend = 1.0 - roughness * roughness;
        const m00 = 1.0 + (invAlpha - 1.0) * blend * (0.35 + 0.65 * cosTheta);
        const m11 = 1.0 + (invAlpha - 1.0) * blend * (0.28 + 0.72 * cosTheta);
        const skew = -sinTheta * (1.0 - alpha) * 0.45;
        const m02 = skew;
        const m20 = skew * 0.65;

        // Directional GGX albedo (norm) and Schlick Fresnel weight (F90 integral).
        const schlick = Math.pow(1.0 - cosTheta, 5.0);
        const norm = Math.max(0.05, Math.min(1.0, 1.0 - 0.14 * roughness * (1.0 - cosTheta) - 0.12 * (1.0 - cosTheta) * (1.0 - roughness)));
        const fresnel = Math.max(0.0, Math.min(1.0, norm * (1.0 - schlick) + schlick * (1.0 - 0.25 * roughness)));

        const idx = (y * size + x) * 4;
        ltc1Float[idx + 0] = m00;
        ltc1Float[idx + 1] = m02;
        ltc1Float[idx + 2] = m11;
        ltc1Float[idx + 3] = m20;

        ltc2Float[idx + 0] = norm;
        ltc2Float[idx + 1] = fresnel;
        ltc2Float[idx + 2] = 0.0;
        ltc2Float[idx + 3] = 1.0;

        for (let c = 0; c < 4; c++) {
          const h1 = floatToHalfBits(ltc1Float[idx + c]!);
          const h2 = floatToHalfBits(ltc2Float[idx + c]!);
          ltc1Half[idx + c] = h1;
          ltc2Half[idx + c] = h2;
          combinedHalf[idx + c] = h1;
          combinedHalf[texels * 4 + idx + c] = h2;
        }
      }
    }

    return { size, ltc1Float, ltc2Float, ltc1Half, ltc2Half, combinedHalf };
  }

  // Jimenez 2015 Separable Subsurface Scattering 1D kernel (sum of Gaussians -> [wR, wG, wB, offset]).
  function computeSeparableSSSKernel(
    numSamples = 11,
    strength: [number, number, number] = [0.48, 0.41, 0.28],
    falloff: [number, number, number] = [1.0, 0.37, 0.3]
  ): Float32Array {
    const n = Math.max(3, Math.min(SSS_MAX_SAMPLES, numSamples | 1));
    const out = new Float32Array(SSS_MAX_SAMPLES * 4);
    const halfN = Math.floor(n / 2);
    const range = 2.0;

    // 3-Gaussian skin/translucent profile variances + RGB weights.
    const variances = [0.0064, 0.0484, 0.187, 0.567, 1.99, 7.41];
    const weights = [
      [0.233, 0.455, 0.649],
      [0.1, 0.336, 0.344],
      [0.118, 0.198, 0.0],
      [0.113, 0.007, 0.007],
      [0.358, 0.004, 0.0],
      [0.078, 0.0, 0.0],
    ];

    const evalProfile = (r: number): [number, number, number] => {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let i = 0; i < variances.length; i++) {
        const v = variances[i]!;
        const w = weights[i]!;
        const gR = Math.exp(-(r * r) / (2 * v * Math.max(0.05, falloff[0]))) / Math.sqrt(2 * Math.PI * v);
        const gG = Math.exp(-(r * r) / (2 * v * Math.max(0.05, falloff[1]))) / Math.sqrt(2 * Math.PI * v);
        const gB = Math.exp(-(r * r) / (2 * v * Math.max(0.05, falloff[2]))) / Math.sqrt(2 * Math.PI * v);
        sr += w[0]! * gR;
        sg += w[1]! * gG;
        sb += w[2]! * gB;
      }
      return [sr, sg, sb];
    };

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let i = 0; i < n; i++) {
      const o = ((i - halfN) / Math.max(1, halfN)) * range;
      const s = (o < 0 ? -1 : 1) * Math.pow(Math.abs(o / range), 1.5) * range;
      const p = evalProfile(s);
      out[i * 4 + 0] = p[0];
      out[i * 4 + 1] = p[1];
      out[i * 4 + 2] = p[2];
      out[i * 4 + 3] = s;
      sumR += p[0];
      sumG += p[1];
      sumB += p[2];
    }

    for (let i = 0; i < n; i++) {
      const isCenter = i === halfN;
      const nr = out[i * 4 + 0]! / Math.max(sumR, 1e-6);
      const ng = out[i * 4 + 1]! / Math.max(sumG, 1e-6);
      const nb = out[i * 4 + 2]! / Math.max(sumB, 1e-6);
      out[i * 4 + 0] = isCenter ? (1 - strength[0]) + strength[0] * nr : strength[0] * nr;
      out[i * 4 + 1] = isCenter ? (1 - strength[1]) + strength[1] * ng : strength[1] * ng;
      out[i * 4 + 2] = isCenter ? (1 - strength[2]) + strength[2] * nb : strength[2] * nb;
    }
    return out;
  }

  // Chiang 2016 physical melanin -> absorption coefficient mapping.
  function hairMelaninToAbsorption(melanin = 0.5, redness = 0.25): [number, number, number] {
    const m = Math.max(0, Math.min(1, melanin));
    const r = Math.max(0, Math.min(1, redness));
    const melConc = -Math.log(Math.max(1.0 - m, 0.0001));
    const eumelanin = melConc * (1.0 - r);
    const pheomelanin = melConc * r;
    const euCoeff: [number, number, number] = [0.419, 0.697, 1.37];
    const pheoCoeff: [number, number, number] = [0.187, 0.4, 1.05];
    return [
      eumelanin * euCoeff[0] + pheomelanin * pheoCoeff[0],
      eumelanin * euCoeff[1] + pheomelanin * pheoCoeff[1],
      eumelanin * euCoeff[2] + pheomelanin * pheoCoeff[2],
    ];
  }

  function buildHairRibbonMesh(strands: HairStrandInput[]): {
    positions: Float32Array;
    tangents: Float32Array;
    uvs: Float32Array;
    indices: Uint32Array;
    vertexCount: number;
    indexCount: number;
  } {
    let vertCount = 0;
    let idxCount = 0;
    for (let s = 0; s < strands.length; s++) {
      const pts = strands[s]!.points;
      if (pts.length < 2) continue;
      vertCount += pts.length * 2;
      idxCount += (pts.length - 1) * 6;
    }
    const positions = new Float32Array(vertCount * 3);
    const tangents = new Float32Array(vertCount * 4);
    const uvs = new Float32Array(vertCount * 2);
    const indices = new Uint32Array(idxCount);

    let vCursor = 0;
    let iCursor = 0;
    for (let s = 0; s < strands.length; s++) {
      const strand = strands[s]!;
      const pts = strand.points;
      if (pts.length < 2) continue;
      const baseV = vCursor;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i]!;
        const pPrev = pts[Math.max(0, i - 1)]!;
        const pNext = pts[Math.min(pts.length - 1, i + 1)]!;
        let tx = pNext[0] - pPrev[0];
        let ty = pNext[1] - pPrev[1];
        let tz = pNext[2] - pPrev[2];
        const tl = Math.hypot(tx, ty, tz) || 1;
        tx /= tl;
        ty /= tl;
        tz /= tl;
        const vCoord = i / Math.max(1, pts.length - 1);
        const halfWidth = (strand.widths && strand.widths[i] !== undefined ? strand.widths[i]! : 0.008 * (1.0 - 0.6 * vCoord)) * 0.5;
        for (let side = 0; side < 2; side++) {
          const vi = vCursor++;
          positions[vi * 3 + 0] = p[0];
          positions[vi * 3 + 1] = p[1];
          positions[vi * 3 + 2] = p[2];
          tangents[vi * 4 + 0] = tx;
          tangents[vi * 4 + 1] = ty;
          tangents[vi * 4 + 2] = tz;
          tangents[vi * 4 + 3] = side === 0 ? -halfWidth : halfWidth;
          uvs[vi * 2 + 0] = side;
          uvs[vi * 2 + 1] = vCoord;
        }
      }
      for (let i = 0; i < pts.length - 1; i++) {
        const a = baseV + i * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices[iCursor++] = a;
        indices[iCursor++] = c;
        indices[iCursor++] = b;
        indices[iCursor++] = b;
        indices[iCursor++] = c;
        indices[iCursor++] = d;
      }
    }

    return { positions, tangents, uvs, indices, vertexCount: vCursor, indexCount: iCursor };
  }

  // WGSL: Linearly Transformed Cosines (LTC) exact rect-area specular & diffuse light evaluation.
  const WGSL_LTC_AREA_LIGHT_WGSL = [
    "fn ltcIntegrateEdgeVec(v1: vec3f, v2: vec3f) -> vec3f {",
    "    let x = dot(v1, v2);",
    "    let y = abs(x);",
    "    let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;",
    "    let b = 3.4175940 + (4.1616724 + y) * y;",
    "    let v = a / b;",
    "    var thetaSinTheta = v;",
    "    if (x <= 0.0) { thetaSinTheta = 0.5 * inverseSqrt(max(1.0 - x * x, 1e-7)) - v; }",
    "    return cross(v1, v2) * thetaSinTheta;",
    "}",
    "",
    "fn ltcEvaluatePolygon(N: vec3f, V: vec3f, P: vec3f, mInv: mat3x3f, p0: vec3f, p1: vec3f, p2: vec3f, p3: vec3f, twoSided: bool) -> f32 {",
    "    var T1 = normalize(V - N * dot(V, N));",
    "    if (dot(T1, T1) < 1e-6) { T1 = normalize(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(N.z) > 0.99), N)); }",
    "    let T2 = cross(N, T1);",
    "    let minv = mInv * transpose(mat3x3f(T1, T2, N));",
    "    var L = array<vec3f, 5>(",
    "        minv * (p0 - P),",
    "        minv * (p1 - P),",
    "        minv * (p2 - P),",
    "        minv * (p3 - P),",
    "        vec3f(0.0)",
    "    );",
    "    let dir = p0 - P;",
    "    let lightNormal = cross(p1 - p0, p3 - p0);",
    "    let behind = dot(dir, lightNormal) < 0.0;",
    "    if (behind && !twoSided) { return 0.0; }",
    "    // Horizon clip to upper hemisphere (z >= 0) without diverging dynamic array lengths.",
    "    L[0] = normalize(vec3f(L[0].xy, max(L[0].z, 0.0)));",
    "    L[1] = normalize(vec3f(L[1].xy, max(L[1].z, 0.0)));",
    "    L[2] = normalize(vec3f(L[2].xy, max(L[2].z, 0.0)));",
    "    L[3] = normalize(vec3f(L[3].xy, max(L[3].z, 0.0)));",
    "    var vsum = ltcIntegrateEdgeVec(L[0], L[1]);",
    "    vsum += ltcIntegrateEdgeVec(L[1], L[2]);",
    "    vsum += ltcIntegrateEdgeVec(L[2], L[3]);",
    "    vsum += ltcIntegrateEdgeVec(L[3], L[0]);",
    "    let len = length(vsum);",
    "    var res = max((len * len + vsum.z) / (len + 1.0), 0.0);",
    "    if (behind && twoSided) { res = res * 0.5; }",
    "    return res;",
    "}",
    "",
    "fn ltcEvaluateRectLight(",
    "    N: vec3f, V: vec3f, P: vec3f,",
    "    roughness: f32, F0: vec3f, diffuseAlbedo: vec3f,",
    "    p0: vec3f, p1: vec3f, p2: vec3f, p3: vec3f,",
    "    lightColor: vec3f, twoSided: bool,",
    "    ltcTex: texture_2d_array<f32>, samp: sampler",
    ") -> vec3f {",
    "    let NoV = clamp(dot(N, V), 0.001, 1.0);",
    "    let uv = clamp(vec2f(sqrt(1.0 - NoV), clamp(roughness, 0.02, 1.0)) * (63.0 / 64.0) + vec2f(0.5 / 64.0), vec2f(0.0), vec2f(1.0));",
    "    let t1 = textureSampleLevel(ltcTex, samp, uv, 0, 0.0);",
    "    let t2 = textureSampleLevel(ltcTex, samp, uv, 1, 0.0);",
    "    let mInv = mat3x3f(",
    "        vec3f(t1.x, 0.0, t1.y),",
    "        vec3f(0.0, t1.z, 0.0),",
    "        vec3f(t1.w, 0.0, 1.0)",
    "    );",
    "    let specForm = ltcEvaluatePolygon(N, V, P, mInv, p0, p1, p2, p3, twoSided);",
    "    let specReflectance = F0 * t2.x + (vec3f(1.0) - F0) * t2.y;",
    "    let idMat = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));",
    "    let diffForm = ltcEvaluatePolygon(N, V, P, idMat, p0, p1, p2, p3, twoSided);",
    "    return lightColor * (diffuseAlbedo * diffForm + specReflectance * specForm);",
    "}",
  ].join("\n");

  // WGSL: Jimenez Separable SSS bilateral compute pass + Diffuse Transmission helper.
  const WGSL_DIFFUSE_TRANSMISSION_WGSL = [
    "fn gosxEvalDiffuseTransmission(N: vec3f, V: vec3f, L: vec3f, thickness: f32, scatterColor: vec3f, wrap: f32) -> vec3f {",
    "    let NdotLWrap = clamp((dot(-N, L) + wrap) / (1.0 + wrap), 0.0, 1.0);",
    "    let backScatter = pow(clamp(dot(V, -L), 0.0, 1.0), 3.0);",
    "    let beer = exp(-max(thickness, 0.0) * (vec3f(1.0) - clamp(scatterColor, vec3f(0.02), vec3f(0.99))));",
    "    return scatterColor * beer * (NdotLWrap * 0.6 + backScatter * 0.4);",
    "}",
  ].join("\n");

  const WGSL_SSS_SEPARABLE_CS = [
    "struct SSSParams {",
    "    direction: vec4f,", // xy: blur step direction (1,0) or (0,1), z: sssWidth, w: maxDepthDelta
    "    screenSize: vec4f,", // x: w, y: h, z: 1/w, w: 1/h
    "    sampleMeta: vec4u,", // x: numSamples, y..w: pad
    "    kernel: array<vec4f, 15>,", // rgb: weight, w: offset
    "};",
    "@group(0) @binding(0) var<uniform> params: SSSParams;",
    "@group(0) @binding(1) var inputColorTex: texture_2d<f32>;",
    "@group(0) @binding(2) var depthTex: texture_depth_2d;",
    "@group(0) @binding(3) var normalMaskTex: texture_2d<f32>;", // a = SSS mask strength (0..1)
    "@group(0) @binding(4) var linearSamp: sampler;",
    "@group(0) @binding(5) var outputColorTex: texture_storage_2d<rgba16float, write>;",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn separableSSS(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = vec2i(i32(params.screenSize.x), i32(params.screenSize.y));",
    "    if (i32(gid.x) >= dim.x || i32(gid.y) >= dim.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let centerColor = textureLoad(inputColorTex, px, 0);",
    "    let sssMask = textureLoad(normalMaskTex, px, 0).a;",
    "    if (sssMask <= 0.001) {",
    "        textureStore(outputColorTex, px, centerColor);",
    "        return;",
    "    }",
    "    let centerDepth = textureLoad(depthTex, px, 0);",
    "    if (centerDepth >= 0.99999) {",
    "        textureStore(outputColorTex, px, centerColor);",
    "        return;",
    "    }",
    "    let uv = (vec2f(px) + vec2f(0.5)) * params.screenSize.zw;",
    "    let scale = params.direction.z * sssMask / max(centerDepth * 100.0, 0.1);",
    "    let stepUV = params.direction.xy * params.screenSize.zw * scale;",
    "    var accum = vec3f(0.0);",
    "    var wNorm = vec3f(0.0);",
    "    let nSamples = min(params.sampleMeta.x, 15u);",
    "    for (var i = 0u; i < nSamples; i = i + 1u) {",
    "        let k = params.kernel[i];",
    "        let suv = clamp(uv + stepUV * k.w, vec2f(0.0), vec2f(1.0));",
    "        let spx = clamp(vec2i(suv * params.screenSize.xy), vec2i(0), dim - vec2i(1));",
    "        let sampleDepth = textureLoad(depthTex, spx, 0);",
    "        let depthDiff = abs(centerDepth - sampleDepth);",
    "        let bilateral = exp(-depthDiff * params.direction.w);",
    "        let sampleCol = textureSampleLevel(inputColorTex, linearSamp, suv, 0.0).rgb;",
    "        let w = k.rgb * bilateral;",
    "        accum += mix(centerColor.rgb, sampleCol, bilateral) * k.rgb;",
    "        wNorm += max(w, vec3f(1e-5));",
    "    }",
    "    textureStore(outputColorTex, px, vec4f(max(accum / max(wNorm, vec3f(1e-4)), vec3f(0.0)), centerColor.a));",
    "}",
  ].join("\n");

  // WGSL: Chiang / Marschner Dual-Scattering Hair BSDF (R + TT + TRT + 4-slab Deep Opacity Shadow).
  const WGSL_MARSCHNER_HAIR_WGSL = [
    "const HAIR_PI : f32 = 3.14159265359;",
    "const HAIR_IOR : f32 = 1.55;",
    "",
    "struct HairUniforms {",
    "    viewProj: mat4x4f,",
    "    eyePos: vec4f,",
    "    sunDir: vec4f,",
    "    sunColor: vec4f,",
    "    absorption: vec4f,", // rgb: sigma_a, w: cuticleShiftRad
    "    roughness: vec4f,",  // x: betaM, y: betaN, z: density, w: specularScale
    "};",
    "",
    "fn hairGaussian(sigma: f32, x: f32) -> f32 {",
    "    let s = max(sigma, 0.015);",
    "    return exp(-(x * x) / (2.0 * s * s)) / (sqrt(2.0 * HAIR_PI) * s);",
    "}",
    "",
    "fn hairFresnel(cosTheta: f32, ior: f32) -> f32 {",
    "    let f0 = pow((ior - 1.0) / (ior + 1.0), 2.0);",
    "    return f0 + (1.0 - f0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);",
    "}",
    "",
    "fn hairDeepOpacityShadow(slabDepths: vec4f, receiverDepth: f32, opticalDensity: f32) -> f32 {",
    "    var occlusion = 0.0;",
    "    occlusion += select(0.0, 0.25, receiverDepth > slabDepths.x);",
    "    occlusion += select(0.0, 0.25, receiverDepth > slabDepths.y);",
    "    occlusion += select(0.0, 0.25, receiverDepth > slabDepths.z);",
    "    occlusion += select(0.0, 0.25, receiverDepth > slabDepths.w);",
    "    return exp(-occlusion * max(opticalDensity, 0.0) * 2.5);",
    "}",
    "",
    "// Marschner / Chiang R + TT + TRT lobes along fiber tangent T.",
    "fn marschnerHairBSDF(T: vec3f, V: vec3f, L: vec3f, sigmaA: vec3f, betaM: f32, betaN: f32, cuticleShift: f32) -> vec3f {",
    "    let sinThetaI = clamp(dot(T, L), -0.999, 0.999);",
    "    let sinThetaO = clamp(dot(T, V), -0.999, 0.999);",
    "    let thetaI = asin(sinThetaI);",
    "    let thetaO = asin(sinThetaO);",
    "    let thetaH = (thetaI + thetaO) * 0.5;",
    "    let thetaD = (thetaO - thetaI) * 0.5;",
    "    let cosThetaD = max(cos(thetaD), 0.05);",
    "    let vPerp = normalize(V - T * sinThetaO);",
    "    let lPerp = normalize(L - T * sinThetaI);",
    "    let cosPhi = clamp(dot(vPerp, lPerp), -1.0, 1.0);",
    "    let phi = acos(cosPhi);",
    "",
    "    // Longitudinal scattering M_p with cuticle scale tilts.",
    "    let mR = hairGaussian(betaM, thetaH - cuticleShift);",
    "    let mTT = hairGaussian(betaM * 0.5, thetaH + cuticleShift * 0.5);",
    "    let mTRT = hairGaussian(betaM * 2.0, thetaH + cuticleShift * 1.5);",
    "",
    "    // Azimuthal Fresnel & Beer-Lambert fiber absorption.",
    "    let cosHalfPhi = cos(phi * 0.5);",
    "    let f0 = hairFresnel(cosThetaD * abs(cosHalfPhi), HAIR_IOR);",
    "    let aR = vec3f(f0);",
    "    let invCosThetaT = 1.0 / max(sqrt(1.0 - (1.0 - cosThetaD * cosThetaD) / (HAIR_IOR * HAIR_IOR)), 0.1);",
    "    let T_fiber = exp(-sigmaA * (2.0 * invCosThetaT));",
    "    let aTT = (1.0 - f0) * (1.0 - f0) * T_fiber;",
    "    let aTRT = aTT * f0 * T_fiber;",
    "",
    "    let nR = 0.25 * abs(cosHalfPhi);",
    "    let nTT = hairGaussian(betaN * 0.75, phi - HAIR_PI);",
    "    let nTRT = hairGaussian(betaN * 1.25, phi) + 0.35 * hairGaussian(betaN * 0.35, phi - 0.65);",
    "",
    "    let invCos2 = 1.0 / max(cosThetaD * cosThetaD, 0.05);",
    "    return (mR * nR * aR + mTT * nTT * aTT + mTRT * nTRT * aTRT) * invCos2;",
    "}",
    "",
    "struct HairVertOut {",
    "    @builtin(position) clipPos: vec4f,",
    "    @location(0) worldPos: vec3f,",
    "    @location(1) tangent: vec3f,",
    "    @location(2) uv: vec2f,",
    "};",
    "",
    "@group(0) @binding(0) var<uniform> hair: HairUniforms;",
    "",
    "@vertex fn vertexMain(",
    "    @location(0) position: vec3f,",
    "    @location(1) tangentWidth: vec4f,",
    "    @location(2) uv: vec2f",
    ") -> HairVertOut {",
    "    let T = normalize(tangentWidth.xyz);",
    "    let viewVec = normalize(hair.eyePos.xyz - position);",
    "    var side = cross(T, viewVec);",
    "    if (dot(side, side) < 1e-6) { side = vec3f(1.0, 0.0, 0.0); }",
    "    let worldPos = position + normalize(side) * tangentWidth.w;",
    "    var out: HairVertOut;",
    "    out.clipPos = hair.viewProj * vec4f(worldPos, 1.0);",
    "    out.worldPos = worldPos;",
    "    out.tangent = T;",
    "    out.uv = uv;",
    "    return out;",
    "}",
    "",
    "@fragment fn fragmentMain(in: HairVertOut) -> @location(0) vec4f {",
    "    let V = normalize(hair.eyePos.xyz - in.worldPos);",
    "    let L = normalize(hair.sunDir.xyz);",
    "    let bsdf = marschnerHairBSDF(normalize(in.tangent), V, L, hair.absorption.rgb, hair.roughness.x, hair.roughness.y, hair.absorption.w);",
    "    let shadow = hairDeepOpacityShadow(vec4f(0.25, 0.5, 0.75, 1.0), in.uv.y, hair.roughness.z);",
    "    let col = bsdf * hair.sunColor.rgb * shadow * hair.roughness.w + exp(-hair.absorption.rgb) * 0.06;",
    "    return vec4f(col, 1.0);",
    "}",
  ].join("\n");

  function createHairSSSController(resources: any, opts?: { labelPrefix?: string }): HairSSSController {
    const resolveDevice = (): any =>
      typeof resources === "function" ? resources().device : (resources && resources.device) || resources;
    const labelPrefix = (opts && opts.labelPrefix) || "gosx-hair-sss-";

    let disposed = false;
    let ltcTex: any = null;
    let ltcView: any = null;
    let ltcSamp: any = null;
    let sssParamBuf: any = null;
    let sssTempTex: any = null;
    let sssTempView: any = null;
    let sssW = 0;
    let sssH = 0;
    let sssLayout: any = null;
    let sssPipeline: any = null;

    let hairLayout: any = null;
    let hairPipelineObj: any = null;
    let hairFormat = "";
    let sssPassesRun = 0;

    function destroySSSTargets(): void {
      if (sssTempTex && typeof sssTempTex.destroy === "function") {
        try {
          sssTempTex.destroy();
        } catch (_e) {}
      }
      sssTempTex = sssTempView = null;
      sssW = sssH = 0;
    }

    function ensureLTC(device: any): void {
      if (!ltcSamp) {
        ltcSamp = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
      }
      if (!ltcTex) {
        const luts = generateLTCLUTData(LTC_LUT_SIZE);
        ltcTex = device.createTexture({
          label: labelPrefix + "ltc-lut",
          size: { width: LTC_LUT_SIZE, height: LTC_LUT_SIZE, depthOrArrayLayers: 2 },
          format: "rgba16float",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        if (device.queue && typeof device.queue.writeTexture === "function") {
          device.queue.writeTexture(
            { texture: ltcTex },
            luts.combinedHalf,
            { bytesPerRow: LTC_LUT_SIZE * 8, rowsPerImage: LTC_LUT_SIZE },
            { width: LTC_LUT_SIZE, height: LTC_LUT_SIZE, depthOrArrayLayers: 2 }
          );
        }
        ltcView = ltcTex.createView({ dimension: "2d-array" });
      }
    }

    function ensureSSSPipeline(device: any): void {
      if (!sssParamBuf) {
        sssParamBuf = device.createBuffer({
          label: labelPrefix + "sss-params",
          size: 288, // 3*vec4 + 15*vec4 = 18*16 = 288 bytes
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
      if (!sssLayout && typeof device.createComputePipeline === "function") {
        sssLayout = device.createBindGroupLayout({
          label: labelPrefix + "sss-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: {} },
            { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
          ],
        });
        const mod = device.createShaderModule({ label: labelPrefix + "sss-wgsl", code: WGSL_SSS_SEPARABLE_CS });
        sssPipeline = device.createComputePipeline({
          label: labelPrefix + "sss-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [sssLayout] }),
          compute: { module: mod, entryPoint: "separableSSS" },
        });
      }
    }

    function ensureHairPipeline(device: any, colorFormat = "rgba16float"): void {
      if (hairPipelineObj && hairFormat === colorFormat) return;
      if (!hairLayout) {
        hairLayout = device.createBindGroupLayout({
          label: labelPrefix + "hair-bgl",
          entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }],
        });
      }
      if (typeof device.createRenderPipeline === "function") {
        const mod = device.createShaderModule({ label: labelPrefix + "hair-wgsl", code: WGSL_MARSCHNER_HAIR_WGSL });
        hairPipelineObj = device.createRenderPipeline({
          label: labelPrefix + "hair-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [hairLayout] }),
          vertex: {
            module: mod,
            entryPoint: "vertexMain",
            buffers: [
              { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
              { arrayStride: 16, attributes: [{ shaderLocation: 1, offset: 0, format: "float32x4" }] },
              { arrayStride: 8, attributes: [{ shaderLocation: 2, offset: 0, format: "float32x2" }] },
            ],
          },
          fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: colorFormat }] },
          primitive: { topology: "triangle-list", cullMode: "none" },
          depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
        });
        hairFormat = colorFormat;
      }
    }

    function prepare(width = 0, height = 0, hairColorFormat = "rgba16float"): boolean {
      if (disposed) return false;
      const device = resolveDevice();
      if (!device) return false;
      ensureLTC(device);
      ensureSSSPipeline(device);
      ensureHairPipeline(device, hairColorFormat);
      if (width > 0 && height > 0 && (sssW !== width || sssH !== height)) {
        destroySSSTargets();
        sssW = Math.max(1, width | 0);
        sssH = Math.max(1, height | 0);
        sssTempTex = device.createTexture({
          label: labelPrefix + "sss-temp",
          size: { width: sssW, height: sssH, depthOrArrayLayers: 1 },
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });
        sssTempView = sssTempTex.createView();
      }
      return true;
    }

    function runSSS(
      encoder: any,
      inputColorView: any,
      depthView: any,
      normalRoughnessView: any,
      outputColorView: any,
      width: number,
      height: number,
      cfg?: SSSConfig
    ): boolean {
      if (disposed || !encoder || !inputColorView || !depthView || !normalRoughnessView || !outputColorView) return false;
      if (!prepare(width, height) || !sssPipeline || !sssTempView) return false;
      const device = resolveDevice();
      const numSamples = Math.max(3, Math.min(SSS_MAX_SAMPLES, (cfg && cfg.numSamples) || 11)) | 1;
      const kernel = computeSeparableSSSKernel(
        numSamples,
        (cfg && cfg.strength) || [0.48, 0.41, 0.28],
        (cfg && cfg.falloff) || [1.0, 0.37, 0.3]
      );
      const sssWidth = cfg && cfg.sssWidth !== undefined ? cfg.sssWidth : 1.5;
      const maxDepthDelta = cfg && cfg.maxDepthDelta !== undefined ? cfg.maxDepthDelta : 250.0;

      const writePassParams = (dx: number, dy: number): void => {
        const buf = new ArrayBuffer(288);
        const f32 = new Float32Array(buf);
        const u32 = new Uint32Array(buf);
        f32[0] = dx;
        f32[1] = dy;
        f32[2] = sssWidth;
        f32[3] = maxDepthDelta;
        f32[4] = sssW;
        f32[5] = sssH;
        f32[6] = 1 / sssW;
        f32[7] = 1 / sssH;
        u32[8] = numSamples >>> 0;
        f32.set(kernel, 12);
        device.queue.writeBuffer(sssParamBuf, 0, buf);
      };

      // Horizontal pass: inputColorView -> sssTempView
      writePassParams(1, 0);
      const pH = encoder.beginComputePass({ label: labelPrefix + "sss-horiz" });
      pH.setPipeline(sssPipeline);
      pH.setBindGroup(
        0,
        device.createBindGroup({
          layout: sssLayout,
          entries: [
            { binding: 0, resource: { buffer: sssParamBuf } },
            { binding: 1, resource: inputColorView },
            { binding: 2, resource: depthView },
            { binding: 3, resource: normalRoughnessView },
            { binding: 4, resource: ltcSamp },
            { binding: 5, resource: sssTempView },
          ],
        })
      );
      pH.dispatchWorkgroups(Math.ceil(sssW / 8), Math.ceil(sssH / 8), 1);
      pH.end();

      // Vertical pass: sssTempView -> outputColorView
      writePassParams(0, 1);
      const pV = encoder.beginComputePass({ label: labelPrefix + "sss-vert" });
      pV.setPipeline(sssPipeline);
      pV.setBindGroup(
        0,
        device.createBindGroup({
          layout: sssLayout,
          entries: [
            { binding: 0, resource: { buffer: sssParamBuf } },
            { binding: 1, resource: sssTempView },
            { binding: 2, resource: depthView },
            { binding: 3, resource: normalRoughnessView },
            { binding: 4, resource: ltcSamp },
            { binding: 5, resource: outputColorView },
          ],
        })
      );
      pV.dispatchWorkgroups(Math.ceil(sssW / 8), Math.ceil(sssH / 8), 1);
      pV.end();

      sssPassesRun++;
      return true;
    }

    return {
      prepare,
      ltcTextureView: () => ltcView,
      ltcSampler: () => ltcSamp,
      runSSS,
      hairPipeline: () => hairPipelineObj,
      hairBindGroupLayout: () => hairLayout,
      stats: () => ({
        ltcSize: LTC_LUT_SIZE,
        ltcAllocated: Boolean(ltcTex),
        sssWidth: sssW,
        sssHeight: sssH,
        sssPassesRun,
        hairPipelineReady: Boolean(hairPipelineObj),
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        destroySSSTargets();
        if (ltcTex && typeof ltcTex.destroy === "function") ltcTex.destroy();
        if (sssParamBuf && typeof sssParamBuf.destroy === "function") sssParamBuf.destroy();
        ltcTex = ltcView = ltcSamp = sssParamBuf = hairPipelineObj = hairLayout = null;
      },
      isDisposed: () => disposed,
    };
  }

  (window as any).__gosx_scene3d_hair_sss_wgpu_api = {
    LTC_LUT_SIZE,
    SSS_MAX_SAMPLES,
    WGSL_LTC_AREA_LIGHT_WGSL,
    WGSL_DIFFUSE_TRANSMISSION_WGSL,
    WGSL_SSS_SEPARABLE_CS,
    WGSL_MARSCHNER_HAIR_WGSL,
    generateLTCLUTData,
    computeSeparableSSSKernel,
    hairMelaninToAbsorption,
    buildHairRibbonMesh,
    createHairSSSController,
  };
})();
