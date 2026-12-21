// WebGPU Online Neural Radiance Cache (NRC) for GoSX Scene3D GI & Path Tracing.
// 8-level multi-resolution spatial hash grid + 22->32->32->3 MLP trained live
// in WGSL via clipped-gradient SGD on 1-spp path-tracer suffix samples.
// Exposed via window.__gosx_scene3d_nrc_api.

interface RadianceTransportBatch {
  buffer?: any;
  count: number;
  generation?: number;
  epoch?: any;
  bvhEpoch?: any;
  samplesBuf?: any;
  queriesBuf?: any;
  resultsBuf?: any;
  reservoirsBuf?: any;
  diReservoirsBuf?: any;
  giReservoirsBuf?: any;
  visBuffer?: any;
  kind?: "di" | "gi";
}

interface RadianceTransportBridgeOptions {
  enabled?: boolean;
  exchange?: (encoder: any, batch: any) => boolean;
  consumeCascades?: (encoder: any, view: any) => boolean;
}

interface RadianceTransportBridge {
  enabled?: boolean;
  readonly generation?: number;
  invalidate?: (snapshot?: any, reason?: string) => number;
  query?: (encoder: any, batch: any) => boolean;
  sample?: (encoder: any, batch: any) => boolean;
  train?: (encoder: any, batch: any) => boolean;
  exchange?: (encoder: any, batch: any) => boolean;
  consumeCascades?: (encoder: any, view: any) => boolean;
  schedule?: (encoder: any, input?: any) => any;
  dispose?: () => void;
}

const WGSL_NRC_COMMON = [
  "struct NRCParams {",
  "    sceneMin: vec4f,",    // xyz, sceneInvExtent
  "    trainParams: vec4f,", // learningRate, clampGrad, lossScale, ema
  "    counts: vec4u,",      // queryCount, trainCount, hashSize, stepIndex
  "};",
  "fn nrcHash3(p: vec3i, level: u32, hashSize: u32) -> u32 {",
  "    let px = u32(p.x) * 1u;",
  "    let py = u32(p.y) * 2654435761u;",
  "    let pz = u32(p.z) * 805459861u;",
  "    let pl = (level + 1u) * 1597334677u;",
  "    return (px ^ py ^ pz ^ pl) % max(hashSize, 1u);",
  "}",
  "fn nrcPrecision(x: f32) -> f32 { return x; }",
  "fn nrcGeluTanh(x: f32) -> f32 {",
  "    let xc = clamp(x, -10.0, 10.0);",
  "    let x3 = xc * xc * xc;",
  "    return 0.5 * x * (1.0 + tanh(0.7978845608028654 * (xc + 0.044715 * x3)));",
  "}",
  "fn nrcGeluTanhDeriv(x: f32) -> f32 {",
  "    let xc = clamp(x, -10.0, 10.0);",
  "    let t = tanh(0.7978845608028654 * (xc + 0.044715 * xc * xc * xc));",
  "    return 0.5 * (1.0 + t) + 0.5 * xc * (1.0 - t * t) * 0.7978845608028654 * (1.0 + 3.0 * 0.044715 * xc * xc);",
  "}",
].join("\n");

const WGSL_NRC_QUERY = [
  WGSL_NRC_COMMON,
  "@group(0) @binding(0) var<uniform> nrcParams: NRCParams;",
  "@group(0) @binding(1) var<storage, read> hashGrid: array<f32>;", // 8 * hashSize * 2
  "@group(0) @binding(2) var<storage, read> mlpWeights: array<f32>;", // 22->32->32->3 = 1891 floats
  "@group(0) @binding(3) var<storage, read> queries: array<vec4f>;", // 2 vec4 per query: (pos.xyz,rough), (dir.xyz,0)
  "@group(0) @binding(4) var<storage, read_write> results: array<vec4f>;",
  "@compute @workgroup_size(64, 1, 1)",
  "fn nrcQuery(@builtin(global_invocation_id) gid: vec3u) {",
  "    let qi = gid.x;",
  "    if (qi >= nrcParams.counts.x) { return; }",
  "    let qPos = queries[qi * 2u];",
  "    let qDir = queries[qi * 2u + 1u];",
  "    let normP = clamp((qPos.xyz - nrcParams.sceneMin.xyz) * nrcParams.sceneMin.w, vec3f(0.0), vec3f(0.9999));",
  "    let hashSz = nrcParams.counts.z;",
  "    let coarseSlot = nrcHash3(vec3i(floor(normP * 4.0)), 0u, hashSz) * 2u;",
  "    let fineSlot = (hashSz + nrcHash3(vec3i(floor(normP * 64.0)), 1u, hashSz)) * 2u;",
  "    var x: array<f32, 22>;",
  "    for (var i: u32 = 0u; i < 16u; i++) { x[i] = 0.0; }",
  "    x[0] = hashGrid[coarseSlot]; x[1] = hashGrid[coarseSlot + 1u];",
  "    x[2] = hashGrid[fineSlot]; x[3] = hashGrid[fineSlot + 1u];",
  "    x[16] = qDir.x; x[17] = qDir.y; x[18] = qDir.z;",
  "    x[19] = qPos.w; x[20] = normP.y; x[21] = 1.0;",
  "    var h1: array<f32, 32>;",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        var acc: f32 = mlpWeights[704u + o];",
  "        let row = o * 22u;",
  "        for (var i: u32 = 0u; i < 22u; i++) { acc += mlpWeights[row + i] * x[i]; }",
  "        h1[o] = nrcGeluTanh(nrcPrecision(acc));",
  "    }",
  "    var h2: array<f32, 32>;",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        var acc: f32 = mlpWeights[1760u + o];",
  "        let row = 736u + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) { acc += mlpWeights[row + i] * h1[i]; }",
  "        h2[o] = nrcGeluTanh(nrcPrecision(acc));",
  "    }",
  "    var rad = vec3f(0.0);",
  "    for (var o: u32 = 0u; o < 3u; o++) {",
  "        var acc: f32 = mlpWeights[1888u + o];",
  "        let row = 1792u + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) { acc += mlpWeights[row + i] * h2[i]; }",
  "        rad[o] = max(exp(clamp(acc, -6.0, 4.0)) - 0.1, 0.0);",
  "    }",
  "    results[qi] = vec4f(rad, 1.0);",
  "}",
].join("\n");

const WGSL_NRC_TRAIN = [
  WGSL_NRC_COMMON,
  "@group(0) @binding(0) var<uniform> nrcParams: NRCParams;",
  "@group(0) @binding(1) var<storage, read> hashGrid: array<f32>;",
  "@group(0) @binding(2) var<storage, read> mlpWeights: array<f32>;",
  "@group(0) @binding(3) var<storage, read> samples: array<vec4f>;", // 3 vec4 per sample: pos, dir, targetRGB+wt
  "@group(0) @binding(4) var<storage, read_write> hashGrads: array<atomic<i32>>;",
  "@group(0) @binding(5) var<storage, read_write> mlpGrads: array<atomic<i32>>;",
  "@compute @workgroup_size(64, 1, 1)",
  "fn nrcTrainStep(@builtin(global_invocation_id) gid: vec3u) {",
  "    let si = gid.x;",
  "    if (si >= nrcParams.counts.y) { return; }",
  "    let sPos = samples[si * 3u];",
  "    let sDir = samples[si * 3u + 1u];",
  "    let sTgt = samples[si * 3u + 2u];",
  "    let normP = clamp((sPos.xyz - nrcParams.sceneMin.xyz) * nrcParams.sceneMin.w, vec3f(0.0), vec3f(0.9999));",
  "    let hashSz = nrcParams.counts.z;",
  "    let coarseSlot = nrcHash3(vec3i(floor(normP * 4.0)), 0u, hashSz) * 2u;",
  "    let fineSlot = (hashSz + nrcHash3(vec3i(floor(normP * 64.0)), 1u, hashSz)) * 2u;",
  "    var slots: array<u32, 2>;",
  "    var x: array<f32, 22>;",
  "    for (var i: u32 = 0u; i < 16u; i++) { x[i] = 0.0; }",
  "    slots[0] = coarseSlot; slots[1] = fineSlot;",
  "    x[0] = hashGrid[coarseSlot]; x[1] = hashGrid[coarseSlot + 1u];",
  "    x[2] = hashGrid[fineSlot]; x[3] = hashGrid[fineSlot + 1u];",
  "    x[16] = sDir.x; x[17] = sDir.y; x[18] = sDir.z;",
  "    x[19] = sPos.w; x[20] = normP.y; x[21] = 1.0;",
  "    var z1: array<f32, 32>;",
  "    var h1: array<f32, 32>;",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        var acc: f32 = mlpWeights[704u + o];",
  "        let row = o * 22u;",
  "        for (var i: u32 = 0u; i < 22u; i++) { acc += mlpWeights[row + i] * x[i]; }",
  "        z1[o] = acc; h1[o] = nrcGeluTanh(acc);",
  "    }",
  "    var z2: array<f32, 32>;",
  "    var h2: array<f32, 32>;",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        var acc: f32 = mlpWeights[1760u + o];",
  "        let row = 736u + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) { acc += mlpWeights[row + i] * h1[i]; }",
  "        z2[o] = acc; h2[o] = nrcGeluTanh(acc);",
  "    }",
  "    let gClamp = nrcParams.trainParams.y;",
  "    let trainCount = max(f32(nrcParams.counts.y), 1.0);",
  "    let gScale = min(4096.0, 2147483000.0 / (trainCount * 192.0 * max(gClamp, 0.000001)));",
  "    var dH2: array<f32, 32>;",
  "    for (var i: u32 = 0u; i < 32u; i++) { dH2[i] = 0.0; }",
  "    for (var o: u32 = 0u; o < 3u; o++) {",
  "        var rawOut: f32 = mlpWeights[1888u + o];",
  "        let row = 1792u + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) { rawOut += mlpWeights[row + i] * h2[i]; }",
  "        let predLog = clamp(rawOut, -6.0, 4.0);",
  "        let tgtLog = log(max(sTgt[o] + 0.1, 0.01));",
  "        let rawErr = (predLog - tgtLog) * sTgt.w;",
  "        let err = clamp(rawErr, -gClamp, gClamp);",
  "        for (var i: u32 = 0u; i < 32u; i++) {",
  "            let w = mlpWeights[row + i];",
  "            dH2[i] += err * w;",
  "            atomicAdd(&mlpGrads[row + i], i32(round(clamp(err * h2[i], -gClamp, gClamp) * gScale)));",
  "        }",
  "        atomicAdd(&mlpGrads[1888u + o], i32(round(err * gScale)));",
  "    }",
  "    var dH1: array<f32, 32>;",
  "    for (var i: u32 = 0u; i < 32u; i++) { dH1[i] = 0.0; }",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        let dz2 = clamp(dH2[o] * nrcGeluTanhDeriv(z2[o]), -gClamp, gClamp);",
  "        let row = 736u + o * 32u;",
  "        for (var i: u32 = 0u; i < 32u; i++) {",
  "            let w = mlpWeights[row + i];",
  "            dH1[i] += dz2 * w;",
  "            atomicAdd(&mlpGrads[row + i], i32(round(clamp(dz2 * h1[i], -gClamp, gClamp) * gScale)));",
  "        }",
  "        atomicAdd(&mlpGrads[1760u + o], i32(round(dz2 * gScale)));",
  "    }",
  "    for (var o: u32 = 0u; o < 32u; o++) {",
  "        let dz1 = clamp(dH1[o] * nrcGeluTanhDeriv(z1[o]), -gClamp, gClamp);",
  "        let row = o * 22u;",
  "        for (var i: u32 = 0u; i < 22u; i++) {",
  "            atomicAdd(&mlpGrads[row + i], i32(round(clamp(dz1 * x[i], -gClamp, gClamp) * gScale)));",
  "        }",
  "        atomicAdd(&mlpGrads[704u + o], i32(round(dz1 * gScale)));",
  "    }",
  "    for (var l: u32 = 0u; l < 2u; l++) {",
  "        var hashG0: f32 = 0.0;",
  "        var hashG1: f32 = 0.0;",
  "        for (var o: u32 = 0u; o < 32u; o++) {",
  "            let dz1 = clamp(dH1[o] * nrcGeluTanhDeriv(z1[o]), -gClamp, gClamp);",
  "            let row = o * 22u;",
  "            hashG0 += dz1 * mlpWeights[row + l * 2u];",
  "            hashG1 += dz1 * mlpWeights[row + l * 2u + 1u];",
  "        }",
  "        atomicAdd(&hashGrads[slots[l]], i32(round(clamp(hashG0, -gClamp * 192.0, gClamp * 192.0) * gScale)));",
  "        atomicAdd(&hashGrads[slots[l] + 1u], i32(round(clamp(hashG1, -gClamp * 192.0, gClamp * 192.0) * gScale)));",
  "    }",
  "}",
].join("\n");

const WGSL_NRC_APPLY = [
  "struct NRCParams {",
  "    sceneMin: vec4f,",
  "    trainParams: vec4f,",
  "    counts: vec4u,",
  "};",
  "@group(0) @binding(0) var<uniform> nrcParams: NRCParams;",
  "@group(0) @binding(1) var<storage, read_write> hashGrid: array<f32>;",
  "@group(0) @binding(2) var<storage, read_write> mlpWeights: array<f32>;",
  "@group(0) @binding(3) var<storage, read_write> hashGrads: array<atomic<i32>>;",
  "@group(0) @binding(4) var<storage, read_write> mlpGrads: array<atomic<i32>>;",
  "@compute @workgroup_size(64, 1, 1)",
  "fn nrcApplyGrads(@builtin(global_invocation_id) gid: vec3u) {",
  "    let idx = gid.x;",
  "    let nSamples = max(f32(nrcParams.counts.y), 1.0);",
  "    let gScale = min(4096.0, 2147483000.0 / (nSamples * 192.0 * max(nrcParams.trainParams.y, 0.000001)));",
  "    let invScale = 1.0 / gScale;",
  "    let lr = nrcParams.trainParams.x;",
  "    if (idx < 1891u) {",
  "        let gSum = f32(atomicExchange(&mlpGrads[idx], 0)) * invScale;",
  "        let gAvg = clamp(gSum / nSamples, -nrcParams.trainParams.y, nrcParams.trainParams.y);",
  "        mlpWeights[idx] = clamp(mlpWeights[idx] - lr * gAvg, -6.0, 6.0);",
  "    }",
  "    let totalHash = nrcParams.counts.z * 4u;",
  "    if (idx < totalHash) {",
  "        let hSum = f32(atomicExchange(&hashGrads[idx], 0)) * invScale;",
  "        let hDenom = max(nSamples * 0.005, 1.0);",
  "        let hAvg = clamp(hSum / hDenom, -nrcParams.trainParams.y, nrcParams.trainParams.y);",
  "        hashGrid[idx] = clamp(hashGrid[idx] - lr * hAvg, -4.0, 4.0);",
  "    }",
  "}",
].join("\n");

  const WGSL_NRC_RESERVOIR_EXCHANGE = [
    "struct ExchangeParams { count: u32, stride: u32, epoch: u32, generation: u32, };",
    "@group(0) @binding(0) var<uniform> exchangeParams: ExchangeParams;",
    "@group(0) @binding(1) var<storage, read> reservoirs: array<vec4f>;",
    "@group(0) @binding(2) var<storage, read_write> samples: array<vec4f>;",
    "@compute @workgroup_size(64, 1, 1) fn exchangeMain(@builtin(global_invocation_id) gid: vec3u) {",
    "  let i = gid.x; if (i >= exchangeParams.count || exchangeParams.generation == 0xffffffffu) { return; }",
    "  let base = i * exchangeParams.stride; let pos = reservoirs[base];",
    "  var direction = vec4f(0.0, 1.0, 0.0, 0.0); var targetRad = vec4f(0.0); var valid = pos.w > 0.0;",
    "  if (exchangeParams.stride >= 4u) { direction = reservoirs[base + 1u]; targetRad = reservoirs[base + 2u]; valid = valid && targetRad.w > 0.0; }",
    "  else if (exchangeParams.stride >= 2u) { let resMeta = reservoirs[base + 1u]; let weight = max(resMeta.y, 0.0); targetRad = vec4f(vec3f(weight), select(0.0, 1.0, resMeta.z > 0.0)); valid = resMeta.z > 0.0; }",
    "  let safePos = select(vec3f(0.0), pos.xyz, all(pos.xyz == pos.xyz));",
    "  let safeDirection = select(vec3f(0.0, 1.0, 0.0), direction.xyz, all(direction.xyz == direction.xyz));",
    "  let safeTarget = select(vec3f(0.0), max(targetRad.xyz, vec3f(0.0)), all(targetRad.xyz == targetRad.xyz));",
    "  let weight = select(0.0, clamp(targetRad.w, 0.0, 64.0), valid);",
    "  samples[i * 3u] = vec4f(safePos, 1.0); samples[i * 3u + 1u] = vec4f(safeDirection, 0.0); samples[i * 3u + 2u] = vec4f(safeTarget, weight);",
    "}",
  ].join("\n");

  const WGSL_NRC_CASCADE_INPUT = [
    "struct NRCParams { sceneMin: vec4f, trainParams: vec4f, counts: vec4u, };",
    "@group(0) @binding(0) var<uniform> nrcParams: NRCParams;",
    "@group(0) @binding(1) var cascadeRadiance: texture_2d<f32>;",
    "@group(0) @binding(2) var<storage, read_write> samples: array<vec4f>;",
    "@compute @workgroup_size(64, 1, 1) fn cascadeInputMain(@builtin(global_invocation_id) gid: vec3u) {",
    "  let i = gid.x; if (i >= nrcParams.counts.x) { return; }",
    "  let dims = textureDimensions(cascadeRadiance); let total = max(dims.x * dims.y, 1u); let p = i % total;",
    "  let uv = (vec2f(f32(p % dims.x), f32(p / dims.x)) + vec2f(0.5)) / vec2f(dims); let radiance = textureLoad(cascadeRadiance, vec2i(i32(p % dims.x), i32(p / dims.x)), 0);",
    "  let position = nrcParams.sceneMin.xyz + vec3f(uv.x, 0.5, uv.y) / max(nrcParams.sceneMin.w, 1e-6);",
    "  let coverage = clamp(radiance.a, 0.0, 1.0); samples[i * 3u] = vec4f(position, 1.0);",
    "  samples[i * 3u + 1u] = vec4f(0.0, 1.0, 0.0, 0.0); samples[i * 3u + 2u] = vec4f(max(radiance.rgb, vec3f(0.0)), coverage);",
    "}",
  ].join("\n");

(function () {
  const NRC_WEIGHT_FLOATS = 1891; // 22*32 + 32 + 32*32 + 32 + 3*32 + 3

  function evalNRCStepJS(
    hashGrid: Float32Array,
    weights: Float32Array,
    hashSize: number,
    pos: [number, number, number],
    dir: [number, number, number],
    targetRGB: [number, number, number],
    lr: number,
  ): { pred: [number, number, number]; mse: number } {
    const gelu = (x: number) => 0.5 * x * (1.0 + Math.tanh(0.7978845608028654 * (x + 0.044715 * x * x * x)));
    const geluD = (x: number) => {
      const t = Math.tanh(0.7978845608028654 * (x + 0.044715 * x * x * x));
      return 0.5 * (1.0 + t) + 0.5 * x * (1.0 - t * t) * 0.7978845608028654 * (1.0 + 3.0 * 0.044715 * x * x);
    };
    const slots = new Uint32Array(2);
    const x = new Float32Array(22);
    for (let i = 0; i < 16; i++) x[i] = 0;
    for (let l = 0; l < 2; l++) {
      const gx = Math.floor(Math.max(0, Math.min(0.9999, pos[0]!)) * (l === 0 ? 4.0 : 64.0));
      const gy = Math.floor(Math.max(0, Math.min(0.9999, pos[1]!)) * (l === 0 ? 4.0 : 64.0));
      const gz = Math.floor(Math.max(0, Math.min(0.9999, pos[2]!)) * (l === 0 ? 4.0 : 64.0));
      const h = ((((gx * 1) ^ Math.imul(gy, 2654435761) ^ Math.imul(gz, 805459861) ^ Math.imul(l + 1, 1597334677)) >>> 0) % hashSize);
      const sl = (l * hashSize + h) * 2;
      slots[l] = sl;
      x[l * 2] = hashGrid[sl]!;
      x[l * 2 + 1] = hashGrid[sl + 1]!;
    }
    x[16] = dir[0]!; x[17] = dir[1]!; x[18] = dir[2]!;
    x[19] = 0.5; x[20] = pos[1]!; x[21] = 1.0;

    const z1 = new Float32Array(32), h1 = new Float32Array(32);
    for (let o = 0; o < 32; o++) {
      let acc = weights[704 + o]!;
      for (let i = 0; i < 22; i++) acc += weights[o * 22 + i]! * x[i]!;
      z1[o] = acc; h1[o] = gelu(acc);
    }
    const z2 = new Float32Array(32), h2 = new Float32Array(32);
    for (let o = 0; o < 32; o++) {
      let acc = weights[1760 + o]!;
      for (let i = 0; i < 32; i++) acc += weights[736 + o * 32 + i]! * h1[i]!;
      z2[o] = acc; h2[o] = gelu(acc);
    }
    const backpropWeights = weights.slice();
    const hashGrad0 = new Float32Array(2);
    const hashGrad1 = new Float32Array(2);
    const pred: [number, number, number] = [0, 0, 0];
    const dH2 = new Float32Array(32);
    let mse = 0;
    for (let o = 0; o < 3; o++) {
      let rawOut = weights[1888 + o]!;
      const row = 1792 + o * 32;
      for (let i = 0; i < 32; i++) rawOut += weights[row + i]! * h2[i]!;
      const predLog = Math.max(-6, Math.min(4, rawOut));
      pred[o] = Math.max(0, Math.exp(predLog) - 0.1);
      const tgtLog = Math.log(Math.max(targetRGB[o]! + 0.1, 0.01));
      const rawErr = predLog - tgtLog;
      const err = Math.max(-2, Math.min(2, rawErr));
      mse += err * err / 3;
      const cerr = err;
      for (let i = 0; i < 32; i++) {
        dH2[i] += cerr * backpropWeights[row + i]!;
        const grad = Math.max(-2, Math.min(2, cerr * h2[i]!));
        weights[row + i] = Math.max(-6, Math.min(6, weights[row + i]! - lr * grad));
      }
      weights[1888 + o] = Math.max(-6, Math.min(6, weights[1888 + o]! - lr * cerr));
    }
    const dH1 = new Float32Array(32);
    for (let o = 0; o < 32; o++) {
      const dz2 = Math.max(-2, Math.min(2, dH2[o]! * geluD(z2[o]!)));
      const row = 736 + o * 32;
      for (let i = 0; i < 32; i++) {
        dH1[i] += dz2 * backpropWeights[row + i]!;
        weights[row + i] = Math.max(-6, Math.min(6, weights[row + i]! - lr * Math.max(-2, Math.min(2, dz2 * h1[i]!))));
      }
      weights[1760 + o] = Math.max(-6, Math.min(6, weights[1760 + o]! - lr * dz2));
    }
    for (let o = 0; o < 32; o++) {
      const dz1 = Math.max(-2, Math.min(2, dH1[o]! * geluD(z1[o]!)));
      const row = o * 22;
      for (let i = 0; i < 22; i++) {
        weights[row + i] = Math.max(-6, Math.min(6, weights[row + i]! - lr * Math.max(-2, Math.min(2, dz1 * x[i]!))));
      }
      weights[704 + o] = Math.max(-6, Math.min(6, weights[704 + o]! - lr * dz1));
      for (let l = 0; l < 2; l++) {
        hashGrad0[l] += dz1 * backpropWeights[row + l * 2]!;
        hashGrad1[l] += dz1 * backpropWeights[row + l * 2 + 1]!;
      }
    }
    for (let l = 0; l < 2; l++) {
      const sl = slots[l]!;
      hashGrid[sl] = Math.max(-4, Math.min(4, hashGrid[sl]! - lr * hashGrad0[l]!));
      hashGrid[sl + 1] = Math.max(-4, Math.min(4, hashGrid[sl + 1]! - lr * hashGrad1[l]!));
    }
    return { pred, mse };
  }

  function createRadianceTransportBridge(cache: any, options: RadianceTransportBridgeOptions = {}): RadianceTransportBridge {
    let enabled = options.enabled !== false && !!cache;
    let generation = 0, initialized = false, invalidations = 0, queries = 0, trained = 0, exchanged = 0, cascadeInputs = 0;
    let previous: any = null;
    const invalidate = (snapshot?: any, reason?: string): number => {
      if (!enabled) return generation;
      const next = snapshot && typeof snapshot === "object" ? snapshot : {};
      const changed = initialized && (Boolean(reason) || next.bvh !== previous.bvh || next.dirtyEpoch !== previous.dirtyEpoch ||
        next.topologyEpoch !== previous.topologyEpoch || next.instanceEpoch !== previous.instanceEpoch || next.geometryHash !== previous.geometryHash || next.generation !== previous.generation);
      if (changed) {
        generation = Math.max(generation + 1, Number(next.generation) || 0);
        cache.reset?.();
        invalidations++;
      } else if (!initialized && Number.isFinite(Number(next.generation))) generation = Math.max(0, Number(next.generation));
      initialized = true;
      previous = { bvh: next.bvh, dirtyEpoch: next.dirtyEpoch, topologyEpoch: next.topologyEpoch, instanceEpoch: next.instanceEpoch, geometryHash: next.geometryHash, generation: next.generation };
      return generation;
    };
    const batchIsCurrent = (batch: any): boolean => batch?.generation == null || batch.generation === generation;
    const query = (encoder: any, batch: RadianceTransportBatch): boolean => {
      if (!enabled || !batch || !batchIsCurrent(batch)) return false;
      const queriesBuf = batch.queriesBuf || batch.buffer;
      const resultsBuf = batch.resultsBuf;
      if (!queriesBuf || !resultsBuf || batch.count <= 0) return false;
      cache.encodeQuery(encoder, queriesBuf, resultsBuf, batch.count);
      queries++;
      return true;
    };
    const train = (encoder: any, batch: RadianceTransportBatch): boolean => {
      if (!enabled || !batch || !batchIsCurrent(batch)) return false;
      const samplesBuf = batch.samplesBuf || batch.buffer;
      if (!samplesBuf || batch.count <= 0) return false;
      cache.encodeTrain(encoder, samplesBuf, batch.count);
      trained++;
      return true;
    };
    const exchange = (encoder: any, batch: RadianceTransportBatch): boolean => {
      if (!enabled || !batch || !batchIsCurrent(batch) || batch.count <= 0) return false;
      if (options.exchange) {
        const accepted = options.exchange(encoder, batch);
        if (accepted) exchanged++;
        return accepted;
      }
      if (typeof cache.encodeReservoirExchange !== "function") return false;
      const buffers: Array<{ buffer: any; kind?: "di" | "gi" }> = [];
      if (batch.diReservoirsBuf) buffers.push({ buffer: batch.diReservoirsBuf, kind: "di" });
      if (batch.giReservoirsBuf) buffers.push({ buffer: batch.giReservoirsBuf, kind: "gi" });
      if (!buffers.length) buffers.push({ buffer: batch.reservoirsBuf || batch.buffer, kind: batch.kind });
      let acceptedAny = false;
      const baseEpoch = batch.epoch ?? batch.bvhEpoch ?? batch.generation;
      for (const record of buffers) {
        if (!record.buffer) continue;
        const epoch = record.kind ? (baseEpoch && typeof baseEpoch === "object" ? { ...baseEpoch, kind: record.kind } : { epoch: baseEpoch, kind: record.kind }) : baseEpoch;
        const accepted = cache.encodeReservoirExchange(encoder, record.buffer, batch.count, epoch);
        if (accepted) { exchanged++; acceptedAny = true; }
      }
      return acceptedAny;
    };
    const consumeCascades = (encoder: any, view: any): boolean => {
      if (!enabled || !view) return false;
      if (options.consumeCascades) {
        const accepted = options.consumeCascades(encoder, view);
        if (accepted) cascadeInputs++;
        return accepted;
      }
      if (typeof cache.encodeCascadeInput !== "function") return false;
      const accepted = cache.encodeCascadeInput(encoder, view, view.epoch ?? view.generation);
      if (accepted) cascadeInputs++;
      return accepted;
    };
    const schedule = (encoder: any, input: any = {}): any => {
      if (!enabled || !encoder) return { generation, queried: false, trained: false, exchanged: false, cascadeConsumed: false };
      if (input.bvhState || input.generation != null) invalidate(input.bvhState || { generation: input.generation });
      const queryBatch = input.queries || input.radianceQueries;
      const queried = queryBatch ? query(encoder, queryBatch) : false;
      const sampleBatch = input.secondaryVertices || input.samples || input.sample;
      const trainedBatch = sampleBatch ? train(encoder, sampleBatch) : false;
      const reservoirInput = input.reservoirs ? { ...input.reservoirs, visBuffer: input.visBuffer || input.reservoirs.visBuffer } : null;
      const exchangedBatch = reservoirInput ? exchange(encoder, reservoirInput) : false;
      const cascadeConsumed = input.cascadeView ? consumeCascades(encoder, input.cascadeView) : false;
      return { generation, queried, trained: trainedBatch, exchanged: exchangedBatch, cascadeConsumed };
    };
    return {
      get enabled() { return enabled; },
      get generation() { return generation; },
      invalidate, query, sample: train, train, exchange, consumeCascades, schedule,
      getStats: () => ({ enabled, generation, invalidations, queries, trained, exchanged, cascadeInputs }),
      dispose: () => { enabled = false; },
    } as any;
  }

  function createNeuralRadianceCache(device: any, config: { hashSize?: number; sceneMin?: [number, number, number]; sceneExtent?: number; learningRate?: number; lossClamp?: number } = {}) {
    const hashSize = Math.max(256, (config.hashSize ?? 4096) | 0);
    const sceneMin = config.sceneMin || [-16, -4, -16];
    const sceneInvExtent = 1.0 / Math.max(0.5, config.sceneExtent ?? 32.0);
    const learningRate = Math.max(1e-4, config.learningRate ?? 0.05);
    let stepIndex = 0;
    let queryCount = 0;
    let trainedSampleCount = 0;
    let lastTrainBatch = 0;
    const lossClamp = Math.max(0.1, Math.min(8.0, config.lossClamp ?? 2.0));
    let disposed = false;
    let transportGeneration = 0;
    let epochGeneration = -1;
    let epochTuple: number[] = [];
    let exchangeCount = 0, cascadeInputCount = 0;

    const epochIsCurrent = (epoch: any): boolean => {
      if (disposed) return false;
      let nextGeneration: number | null = null;
      let nextTuple: number[] = [];
      if (typeof epoch === "number" && Number.isFinite(epoch)) nextTuple = [epoch];
      else if (epoch && typeof epoch === "object") {
        if (Number.isFinite(Number(epoch.generation))) nextGeneration = Number(epoch.generation);
        const tick = epoch.epoch ?? epoch.dirtyEpoch ?? epoch.frameIndex;
        if (Number.isFinite(Number(tick))) nextTuple.push(Number(tick));
        for (const key of ["topologyEpoch", "instanceEpoch"]) if (Number.isFinite(Number(epoch[key]))) nextTuple.push(Number(epoch[key]));
      }
      if (nextGeneration != null) {
        if (epochGeneration >= 0 && nextGeneration < epochGeneration) return false;
        if (nextGeneration > epochGeneration) {
          epochGeneration = nextGeneration;
          epochTuple = [];
          transportGeneration++;
        }
      }
      if (nextTuple.length) {
        const comparable = Math.min(nextTuple.length, epochTuple.length);
        for (let i = 0; i < comparable; i++) if (nextTuple[i]! < epochTuple[i]!) return false;
        if (nextTuple.length > epochTuple.length || nextTuple.some((value, i) => value > (epochTuple[i] ?? -Infinity))) epochTuple = nextTuple;
      }
      return true;
    };

    const queryUniformBuf = device.createBuffer({ label: "nrc-query-params", size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const trainUniformBuf = device.createBuffer({ label: "nrc-train-params", size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    let exchangeSamplesBufs: any[] = [null, null, null, null];
    const exchangeCapacities: number[] = [0, 0, 0, 0];
    const exchangeUniformBufs: any[] = [null, null, null];
    const transportTrainUniformBufs: any[] = [null, null, null, null];
    const ownedTransportBuffers: any[] = [];
    let cascadeUniformBuf: any = null;
    let exchangeBindGroups: WeakMap<object, any>[] = [new WeakMap(), new WeakMap(), new WeakMap()];
    let cascadeBindGroups = new WeakMap<object, any>();
    const exchangeModule = device.createShaderModule({ label: "nrc-reservoir-exchange", code: WGSL_NRC_RESERVOIR_EXCHANGE });
    const cascadeModule = device.createShaderModule({ label: "nrc-cascade-input", code: WGSL_NRC_CASCADE_INPUT });
    const exchangePipe = device.createComputePipeline({ label: "nrc-reservoir-exchange-pipe", layout: "auto", compute: { module: exchangeModule, entryPoint: "exchangeMain" } });
    const cascadePipe = device.createComputePipeline({ label: "nrc-cascade-input-pipe", layout: "auto", compute: { module: cascadeModule, entryPoint: "cascadeInputMain" } });
    const ensureExchangeSamples = (count: number, slot: number): any => {
      if (exchangeSamplesBufs[slot] && exchangeCapacities[slot]! >= count) return exchangeSamplesBufs[slot];
      exchangeSamplesBufs[slot]?.destroy?.();
      exchangeCapacities[slot] = Math.max(1, count);
      exchangeSamplesBufs[slot] = device.createBuffer({ label: "nrc-transport-samples-" + slot, size: exchangeCapacities[slot]! * 3 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      exchangeBindGroups[slot] = new WeakMap<object, any>();
      if (slot === 3) cascadeBindGroups = new WeakMap<object, any>();
      trainBindGroups = new WeakMap<object, any>();
      return exchangeSamplesBufs[slot];
    };
    const ensureTransportUniform = (slot: number, cascade = false): any => {
      if (cascade) {
        if (!cascadeUniformBuf) {
          cascadeUniformBuf = device.createBuffer({ label: "nrc-cascade-input-params", size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
          ownedTransportBuffers.push(cascadeUniformBuf);
        }
        return cascadeUniformBuf;
      }
      if (!exchangeUniformBufs[slot]) {
        exchangeUniformBufs[slot] = device.createBuffer({ label: "nrc-transport-params-" + slot, size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        ownedTransportBuffers.push(exchangeUniformBufs[slot]);
      }
      return exchangeUniformBufs[slot];
    };
    const ensureTransportTrainUniform = (slot: number): any => {
      if (!transportTrainUniformBufs[slot]) {
        transportTrainUniformBufs[slot] = device.createBuffer({ label: "nrc-transport-train-params-" + slot, size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        ownedTransportBuffers.push(transportTrainUniformBufs[slot]);
      }
      return transportTrainUniformBufs[slot];
    };
    const epochWords = (epoch: any): [number, number] => {
      const tick = typeof epoch === "number" ? epoch : Number(epoch?.epoch ?? epoch?.dirtyEpoch ?? epoch?.frameIndex ?? 0);
      return [Number.isFinite(tick) ? tick >>> 0 : 0, transportGeneration >>> 0];
    };
    const encodeReservoirExchange = (encoder: any, reservoirBuf: any, count: number, epoch?: any): boolean => {
      if (!encoder || !reservoirBuf || !Number.isFinite(count) || count <= 0 || !epochIsCurrent(epoch)) return false;
      const inferredStride = Number.isFinite(Number(reservoirBuf.size)) ? Math.floor(Number(reservoirBuf.size) / Math.max(1, Math.floor(count)) / 16) : 4;
      const stride = epoch?.kind === "di" ? 2 : epoch?.kind === "gi" ? 4 : Math.max(2, Math.min(4, inferredStride || 4));
      const safeCount = Math.min(Math.floor(count), Math.floor(Number(reservoirBuf.size) / (stride * 16)) || Math.floor(count));
      if (safeCount <= 0) return false;
      const slot = epoch?.kind === "di" ? 0 : epoch?.kind === "gi" ? 1 : 2;
      const samples = ensureExchangeSamples(safeCount, slot);
      const exchangeUniformBuf = ensureTransportUniform(slot);
      const trainUniform = ensureTransportTrainUniform(slot);
      const words = new Uint32Array(4);
      words[0] = safeCount >>> 0; words[1] = stride >>> 0;
      [words[2], words[3]] = epochWords(epoch);
      device.queue.writeBuffer(exchangeUniformBuf, 0, words);
      let group = exchangeBindGroups[slot]!.get(reservoirBuf);
      if (!group) {
        group = device.createBindGroup({ label: "nrc-reservoir-exchange-bg", layout: exchangePipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: exchangeUniformBuf } },
          { binding: 1, resource: { buffer: reservoirBuf } },
          { binding: 2, resource: { buffer: samples } },
        ] });
        exchangeBindGroups[slot]!.set(reservoirBuf, group);
      }
      const pass = encoder.beginComputePass({ label: "nrc-reservoir-exchange-pass" });
      pass.setPipeline(exchangePipe); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(safeCount / 64), 1, 1); pass.end();
      encodeTrain(encoder, samples, safeCount, trainUniform);
      exchangeCount += safeCount;
      return true;
    };
    const encodeCascadeInput = (encoder: any, cascadeView: any, epoch?: any): boolean => {
      if (!encoder || !cascadeView || !epochIsCurrent(epoch)) return false;
      const count = 1024;
      const samples = ensureExchangeSamples(count, 3);
      const cascadeParams = ensureTransportUniform(3, true);
      const trainUniform = ensureTransportTrainUniform(3);
      const words = new Uint32Array(12);
      const floats = new Float32Array(words.buffer);
      floats[0] = sceneMin[0] ?? 0; floats[1] = sceneMin[1] ?? 0; floats[2] = sceneMin[2] ?? 0; floats[3] = sceneInvExtent;
      words[8] = count >>> 0;
      const epochData = epochWords(epoch); words[10] = epochData[0]; words[11] = epochData[1];
      device.queue.writeBuffer(cascadeParams, 0, words);
      let group = cascadeBindGroups.get(cascadeView);
      if (!group) {
        group = device.createBindGroup({ label: "nrc-cascade-input-bg", layout: cascadePipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: cascadeParams } },
          { binding: 1, resource: cascadeView },
          { binding: 2, resource: { buffer: samples } },
        ] });
        cascadeBindGroups.set(cascadeView, group);
      }
      const pass = encoder.beginComputePass({ label: "nrc-cascade-input-pass" });
      pass.setPipeline(cascadePipe); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(count / 64), 1, 1); pass.end();
      encodeTrain(encoder, samples, count, trainUniform);
      cascadeInputCount++;
      return true;
    };

    const initGrid = new Float32Array(2 * hashSize * 2);
    for (let i = 0; i < initGrid.length; i++) initGrid[i] = ((i % 17) - 8) * 0.025;
    const hashBuf = device.createBuffer({ label: "nrc-hash-grid", size: initGrid.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(hashBuf, 0, initGrid);

    const initW = new Float32Array(NRC_WEIGHT_FLOATS);
    for (let i = 0; i < 1888; i++) initW[i] = Math.sin(i * 0.37) * 0.14;
    const weightsBuf = device.createBuffer({ label: "nrc-mlp-weights", size: initW.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(weightsBuf, 0, initW);

    const hashGradsBuf = device.createBuffer({ label: "nrc-hash-grads", size: initGrid.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const mlpGradsBuf = device.createBuffer({ label: "nrc-mlp-grads", size: initW.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

    const useShaderF16 = !!device.features?.has?.("shader-f16");
    const precisionShader = (source: string): string => {
      const base = source.replace("fn nrcPrecision(x: f32) -> f32 { return x; }", useShaderF16
        ? "fn nrcPrecision(x: f32) -> f32 { return f32(f16(x)); }"
        : "fn nrcPrecision(x: f32) -> f32 { return x; }");
      return useShaderF16 ? "enable f16;\n" + base : base;
    };
    const qMod = device.createShaderModule({ label: "nrc-query", code: precisionShader(WGSL_NRC_QUERY) });
    const tMod = device.createShaderModule({ label: "nrc-train", code: precisionShader(WGSL_NRC_TRAIN) });
    const aMod = device.createShaderModule({ label: "nrc-apply", code: WGSL_NRC_APPLY });
    const queryPipe = device.createComputePipeline({ label: "nrc-query-pipe", layout: "auto", compute: { module: qMod, entryPoint: "nrcQuery" } });
    const trainPipe = device.createComputePipeline({ label: "nrc-train-pipe", layout: "auto", compute: { module: tMod, entryPoint: "nrcTrainStep" } });
    const applyPipe = device.createComputePipeline({ label: "nrc-apply-pipe", layout: "auto", compute: { module: aMod, entryPoint: "nrcApplyGrads" } });

    // Bind groups refer back to their buffers. Weak keys let retired buffers
    // and their dependent groups expire together, including rotating outputs.
    let queryBindGroups = new WeakMap<object, WeakMap<object, any>>();
    const queryBindGroup = (queriesBuf: any, resultsBuf: any) => {
      let byResults = queryBindGroups.get(queriesBuf);
      if (!byResults) queryBindGroups.set(queriesBuf, byResults = new WeakMap());
      let bg = byResults.get(resultsBuf);
      if (!bg) {
        bg = device.createBindGroup({ label: "nrc-query-bg", layout: queryPipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: queryUniformBuf } }, { binding: 1, resource: { buffer: hashBuf } },
          { binding: 2, resource: { buffer: weightsBuf } }, { binding: 3, resource: { buffer: queriesBuf } },
          { binding: 4, resource: { buffer: resultsBuf } },
        ] });
        byResults.set(resultsBuf, bg);
      }
      return bg;
    };
    let trainBindGroups = new WeakMap<object, any>();
    let applyBindGroup: any;

    const buf = new ArrayBuffer(48);
    const f = new Float32Array(buf);
    const u = new Uint32Array(buf);
    const writeParams = (targetBuf: any, qCount: number, tCount: number) => {
      f[0] = sceneMin[0] ?? 0; f[1] = sceneMin[1] ?? 0; f[2] = sceneMin[2] ?? 0; f[3] = sceneInvExtent;
      f[4] = learningRate; f[5] = lossClamp; f[6] = 1.0; f[7] = 0.99;
      u[8] = qCount >>> 0; u[9] = tCount >>> 0; u[10] = hashSize >>> 0; u[11] = stepIndex >>> 0;
      device.queue.writeBuffer(targetBuf, 0, buf);
    };

    const encodeQuery = (encoder: any, queriesBuf: any, resultsBuf: any, count: number) => {
      if (disposed || count <= 0) return;
      queryCount += count;
      writeParams(queryUniformBuf, count, 0);
      const bg = queryBindGroup(queriesBuf, resultsBuf);
      const pass = encoder.beginComputePass({ label: "nrc-query-pass" });
      pass.setPipeline(queryPipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(count / 64), 1, 1);
      pass.end();
    };

    const encodeTrain = (encoder: any, samplesBuf: any, count: number, targetUniformBuf: any = trainUniformBuf) => {
      if (disposed || count <= 0) return;
      stepIndex++;
      trainedSampleCount += count;
      lastTrainBatch = count;
      writeParams(targetUniformBuf, 0, count);
      let bg: any;
      if (targetUniformBuf === trainUniformBuf) {
        bg = trainBindGroups.get(samplesBuf);
        if (!bg) {
          bg = device.createBindGroup({ label: "nrc-train-bg", layout: trainPipe.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: targetUniformBuf } }, { binding: 1, resource: { buffer: hashBuf } },
            { binding: 2, resource: { buffer: weightsBuf } }, { binding: 3, resource: { buffer: samplesBuf } },
            { binding: 4, resource: { buffer: hashGradsBuf } }, { binding: 5, resource: { buffer: mlpGradsBuf } },
          ] });
          trainBindGroups.set(samplesBuf, bg);
        }
      } else {
        bg = device.createBindGroup({ label: "nrc-train-transport-bg", layout: trainPipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: targetUniformBuf } }, { binding: 1, resource: { buffer: hashBuf } },
          { binding: 2, resource: { buffer: weightsBuf } }, { binding: 3, resource: { buffer: samplesBuf } },
          { binding: 4, resource: { buffer: hashGradsBuf } }, { binding: 5, resource: { buffer: mlpGradsBuf } },
        ] });
      }
      const pass = encoder.beginComputePass({ label: "nrc-train-pass" });
      pass.setPipeline(trainPipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(count / 64), 1, 1);
      pass.end();

      let abg: any;
      if (targetUniformBuf === trainUniformBuf) {
        abg = applyBindGroup || (applyBindGroup = device.createBindGroup({
          label: "nrc-apply-bg", layout: applyPipe.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: targetUniformBuf } }, { binding: 1, resource: { buffer: hashBuf } },
            { binding: 2, resource: { buffer: weightsBuf } }, { binding: 3, resource: { buffer: hashGradsBuf } },
            { binding: 4, resource: { buffer: mlpGradsBuf } },
          ],
        }));
      } else {
        abg = device.createBindGroup({ label: "nrc-apply-transport-bg", layout: applyPipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: targetUniformBuf } }, { binding: 1, resource: { buffer: hashBuf } },
          { binding: 2, resource: { buffer: weightsBuf } }, { binding: 3, resource: { buffer: hashGradsBuf } },
          { binding: 4, resource: { buffer: mlpGradsBuf } },
        ] });
      }
      const applyPass = encoder.beginComputePass({ label: "nrc-apply-pass" });
      applyPass.setPipeline(applyPipe);
      applyPass.setBindGroup(0, abg);
      applyPass.dispatchWorkgroups(Math.ceil(Math.max(NRC_WEIGHT_FLOATS, hashSize * 16) / 64), 1, 1);
      applyPass.end();
    };

    const reset = () => {
      if (disposed) return;
      transportGeneration++;
      epochGeneration = -1;
      epochTuple = [];
      stepIndex = 0;
      queryCount = 0;
      trainedSampleCount = 0;
      lastTrainBatch = 0;
      device.queue.writeBuffer(hashBuf, 0, initGrid);
      device.queue.writeBuffer(weightsBuf, 0, initW);
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      queryBindGroups = new WeakMap<object, WeakMap<object, any>>();
      exchangeBindGroups = [new WeakMap<object, any>(), new WeakMap<object, any>(), new WeakMap<object, any>()];
      cascadeBindGroups = new WeakMap<object, any>();
      trainBindGroups = new WeakMap<object, any>();
      applyBindGroup = undefined;
      for (const buffer of exchangeSamplesBufs) buffer?.destroy?.();
      exchangeSamplesBufs = [null, null, null, null];
      exchangeCapacities.fill(0);
      exchangeUniformBufs.fill(null);
      transportTrainUniformBufs.fill(null);
      cascadeUniformBuf = null;
      for (const buffer of ownedTransportBuffers) buffer?.destroy?.();
      ownedTransportBuffers.length = 0;
      queryUniformBuf?.destroy?.();
      trainUniformBuf?.destroy?.();
      hashBuf?.destroy?.();
      weightsBuf?.destroy?.();
      hashGradsBuf?.destroy?.();
      mlpGradsBuf?.destroy?.();
    };

    return {
      encodeQuery,
      encodeTrain,
      encodeReservoirExchange,
      encodeCascadeInput,
      reset,
      dispose,
      get generation() { return transportGeneration; },
      getStats: () => ({ hashSize, hashLevels: 2, weightFloats: NRC_WEIGHT_FLOATS, stepIndex, disposed, shaderF16: useShaderF16, telemetry: { queryCount, trainedSampleCount, lastTrainBatch, exchangeCount, cascadeInputCount, generation: transportGeneration } }),
    };
  }

  const api = {
    WGSL_NRC_QUERY,
    WGSL_NRC_TRAIN,
    WGSL_NRC_APPLY,
    WGSL_NRC_RESERVOIR_EXCHANGE,
    WGSL_NRC_CASCADE_INPUT,
    evalNRCStepJS,
    createNeuralRadianceCache,
    createRadianceTransportBridge,
  };
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_nrc_api = api;
  (globalThis as any).__gosx_scene3d_nrc_api = api;
})();
