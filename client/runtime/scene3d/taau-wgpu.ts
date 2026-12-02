// taau-wgpu.ts — Compute FSR2-class Temporal Anti-Aliasing & Upsampling (TAAU)
// with reactive masks, luma-instability locking, closest-depth 3x3 velocity dilation,
// 10x10 workgroup shared-memory YCoCg variance clipping, Catmull-Rom history, and compute RCAS.
// Exposed via window.__gosx_scene3d_taau_wgpu_api.

interface TAAUConfig {
  sharpness?: number;
  clampGamma?: number;
  historyWeight?: number;
  reactiveWeight?: number;
  depthThreshold?: number;
  rcasClampLimit?: number;
  enableRCAS?: boolean;
}

interface TAAUFrameInput {
  renderWidth: number;
  renderHeight: number;
  outputWidth: number;
  outputHeight: number;
  colorView: any;
  depthView: any;
  velocityView?: any;
  reactiveView?: any;
  viewProjection: ArrayLike<number>;
  projection: ArrayLike<number>;
  projectionOffset?: number;
  applyJitter?: boolean;
  view: ArrayLike<number>;
  nowMs?: number;
  config?: TAAUConfig;
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
}

interface TAAUController {
  prepare: (renderW: number, renderH: number, outputW: number, outputH: number) => boolean;
  beginFrame: (frame: TAAUFrameInput) => {
    jitter: [number, number];
    mipBias: number;
    jitterPhases: number;
    historyValid: boolean;
    upscaled: boolean;
  };
  resolve: (encoder: any, frame: TAAUFrameInput) => boolean;
  outputView: () => any;
  reactiveView: () => any;
  dilatedVelocityView: () => any;
  stats: () => Record<string, unknown>;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  function halton(index: number, base: number): number {
    let f = 1;
    let r = 0;
    let i = index;
    while (i > 0) {
      f /= base;
      r += f * (i % base);
      i = Math.floor(i / base);
    }
    return r;
  }

  function computeJitterPhases(renderW: number, renderH: number, outputW: number, outputH: number): number {
    const rw = Math.max(1, renderW);
    const rh = Math.max(1, renderH);
    const ow = Math.max(rw, outputW);
    const oh = Math.max(rh, outputH);
    const ratio = (ow * oh) / (rw * rh);
    return Math.max(8, Math.min(32, Math.ceil(8 * ratio)));
  }

  function computeMipBias(renderWidth: number, outputWidth: number): number {
    const rw = Math.max(1, renderWidth);
    const ow = Math.max(rw, outputWidth);
    return -Math.log2(ow / rw);
  }

  function haltonJitter(frameIndex: number, phases: number, renderWidth: number, renderHeight: number): [number, number] {
    const idx = (frameIndex % Math.max(1, phases)) + 1;
    const jx = halton(idx, 2) - 0.5;
    const jy = halton(idx, 3) - 0.5;
    // NDC offset: x in [-1/w, 1/w], y flipped for WebGPU top-down UVs.
    return [(jx * 2.0) / Math.max(1, renderWidth), (-jy * 2.0) / Math.max(1, renderHeight)];
  }

  function computeScaledDimensions(
    outputWidth: number,
    outputHeight: number,
    renderScale?: number
  ): {
    renderWidth: number;
    renderHeight: number;
    outputWidth: number;
    outputHeight: number;
    renderScale: number;
    upscaled: boolean;
  } {
    const ow = Math.max(1, outputWidth | 0);
    const oh = Math.max(1, outputHeight | 0);
    const rawScale = typeof renderScale === "number" && Number.isFinite(renderScale) && renderScale > 0 ? renderScale : 1.0;
    const scale = Math.max(0.5, Math.min(1.0, rawScale));
    const rw = Math.max(1, Math.min(ow, Math.round(ow * scale)));
    const rh = Math.max(1, Math.min(oh, Math.round(oh * scale)));
    return {
      renderWidth: rw,
      renderHeight: rh,
      outputWidth: ow,
      outputHeight: oh,
      renderScale: scale,
      upscaled: ow > rw || oh > rh,
    };
  }

  function applyProjectionJitter(
    projection: Float32Array | number[] | null | undefined,
    offset: number,
    frameIndex: number,
    phases: number,
    renderWidth: number,
    renderHeight: number
  ): { jitter: [number, number]; uvOffset: [number, number] } {
    const jitter = haltonJitter(frameIndex, phases, renderWidth, renderHeight);
    if (projection && projection.length >= offset + 16) {
      for (let col = 0; col < 4; col++) {
        const w = projection[offset + col * 4 + 3] || 0;
        (projection as number[])[offset + col * 4 + 0] = (projection[offset + col * 4 + 0] || 0) + jitter[0] * w;
        (projection as number[])[offset + col * 4 + 1] = (projection[offset + col * 4 + 1] || 0) + jitter[1] * w;
      }
    }
    return { jitter, uvOffset: [jitter[0] * 0.5, -jitter[1] * 0.5] };
  }

  const WGSL_TAAU_PARAMS = [
    "struct TAAUParams {",
    "    invViewProj: mat4x4f,",
    "    prevViewProj: mat4x4f,",
    "    renderSize: vec4f,", // x: rw, y: rh, z: 1/rw, w: 1/rh
    "    outputSize: vec4f,", // x: ow, y: oh, z: 1/ow, w: 1/oh
    "    jitter: vec4f,",     // xy: currJitter, zw: prevJitter
    "    settings: vec4f,",   // x: historyWeight, y: clampGamma, z: reactiveWeight, w: depthThresh
    "    flags: vec4u,",      // x: historyValid, y: upscaled, z: hasAuthoredReactive, w: frameIndex
    "    rcasParams: vec4f,", // x: sharpness, y: clampLimit, z: mipBias, w: pad
    "};",
  ].join("\n");

  // Pass 1: Reactive mask + temporal luma-instability generation.
  const WGSL_TAAU_REACTIVE_MASK_CS = [
    WGSL_TAAU_PARAMS,
    "@group(0) @binding(0) var<uniform> params: TAAUParams;",
    "@group(0) @binding(1) var colorTex: texture_2d<f32>;",
    "@group(0) @binding(2) var velocityTex: texture_2d<f32>;",
    "@group(0) @binding(3) var authoredReactiveTex: texture_2d<f32>;",
    "@group(0) @binding(4) var prevLumaTex: texture_2d<f32>;",
    "@group(0) @binding(5) var outReactiveTex: texture_storage_2d<rgba8unorm, write>;",
    "@group(0) @binding(6) var linearSamp: sampler;",
    "",
    "fn taauLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn buildReactiveMask(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = textureDimensions(colorTex);",
    "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let col = textureLoad(colorTex, px, 0).rgb;",
    "    let velDim = vec2i(textureDimensions(velocityTex));",
    "    let vel = textureLoad(velocityTex, clamp(px, vec2i(0), velDim - vec2i(1)), 0);",
    "    let luma = taauLuma(col);",
    "    let logLuma = log2(max(luma, 1e-4));",
    "    let uv = (vec2f(gid.xy) + vec2f(0.5)) * params.renderSize.zw;",
    "    let prevUV = uv + vel.xy;",
    "    var instability = 0.0;",
    "    if (params.flags.x != 0u && all(prevUV >= vec2f(0.0)) && all(prevUV <= vec2f(1.0))) {",
    "        let prevLuma = textureSampleLevel(prevLumaTex, linearSamp, prevUV, 0.0).r;",
    "        instability = clamp(abs(logLuma - prevLuma) * 0.5, 0.0, 1.0);",
    "    }",
    "    var authored = select(0.0, clamp((vel.a - 1.5) * 2.0, 0.0, 1.0), vel.a > 1.5);",
    "    if (params.flags.z != 0u) {",
    "        let rDim = vec2i(textureDimensions(authoredReactiveTex));",
    "        authored = max(authored, textureLoad(authoredReactiveTex, clamp(px, vec2i(0), rDim - vec2i(1)), 0).r);",
    "    }",
    "    let reactive = clamp(max(authored, instability * 0.65) * params.settings.z, 0.0, 1.0);",
    "    textureStore(outReactiveTex, px, vec4f(reactive, authored, instability, 1.0));",
    "}",
  ].join("\n");

  // Pass 2: Closest-depth 3x3 velocity dilation at render resolution.
  const WGSL_TAAU_DILATE_VELOCITY_CS = [
    WGSL_TAAU_PARAMS,
    "@group(0) @binding(0) var<uniform> params: TAAUParams;",
    "@group(0) @binding(1) var depthTex: texture_depth_2d;",
    "@group(0) @binding(2) var velocityTex: texture_2d<f32>;",
    "@group(0) @binding(3) var outDilatedVel: texture_storage_2d<rgba16float, write>;",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn dilateVelocity(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = textureDimensions(depthTex);",
    "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    var bestDepth = 1.0;",
    "    var bestOffset = vec2i(0, 0);",
    "    for (var dy = -1; dy <= 1; dy = dy + 1) {",
    "        for (var dx = -1; dx <= 1; dx = dx + 1) {",
    "            let sp = clamp(px + vec2i(dx, dy), vec2i(0), vec2i(dim) - vec2i(1));",
    "            let d = textureLoad(depthTex, sp, 0);",
    "            if (d < bestDepth) {",
    "                bestDepth = d;",
    "                bestOffset = vec2i(dx, dy);",
    "            }",
    "        }",
    "    }",
    "    let nearPx = clamp(px + bestOffset, vec2i(0), vec2i(dim) - vec2i(1));",
    "    let velDim = vec2i(textureDimensions(velocityTex));",
    "    let mover = textureLoad(velocityTex, clamp(nearPx, vec2i(0), velDim - vec2i(1)), 0);",
    "    var mv = mover.xy;",
    "    if (abs(mover.z) <= 1e-5 && bestDepth < 0.99999) {",
    "        let uv = (vec2f(nearPx) + vec2f(0.5)) * params.renderSize.zw;",
    "        let ndc = vec4f(uv.x * 2.0 - 1.0 - params.jitter.x, 1.0 - uv.y * 2.0 - params.jitter.y, bestDepth, 1.0);",
    "        let wp = params.invViewProj * ndc;",
    "        let prevClip = params.prevViewProj * (wp / max(abs(wp.w), 1e-5));",
    "        if (prevClip.w > 1e-5) {",
    "            let pNdc = prevClip.xy / prevClip.w;",
    "            let prevUV = vec2f(pNdc.x * 0.5 + 0.5, 0.5 - pNdc.y * 0.5);",
    "            mv = prevUV - uv;",
    "        }",
    "    }",
    "    textureStore(outDilatedVel, px, vec4f(mv, bestDepth, mover.a));",
    "}",
  ].join("\n");

  // Pass 3: FSR2-class compute accumulate & upscale with 10x10 workgroup shared tile + YCoCg variance clip.
  const WGSL_TAAU_ACCUMULATE_CS = [
    WGSL_TAAU_PARAMS,
    "@group(0) @binding(0) var<uniform> params: TAAUParams;",
    "@group(0) @binding(1) var colorTex: texture_2d<f32>;",
    "@group(0) @binding(2) var historyTex: texture_2d<f32>;",
    "@group(0) @binding(3) var dilatedVelTex: texture_2d<f32>;",
    "@group(0) @binding(4) var reactiveTex: texture_2d<f32>;",
    "@group(0) @binding(5) var linearSamp: sampler;",
    "@group(0) @binding(6) var outHistoryTex: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(7) var outLumaTex: texture_storage_2d<rg16float, write>;",
    "",
    "var<workgroup> tileYCoCg: array<vec4f, 100>;",
    "",
    "fn toYCoCg(c: vec3f) -> vec3f {",
    "    return vec3f(",
    "        dot(c, vec3f(0.25, 0.5, 0.25)),",
    "        c.r * 0.5 - c.b * 0.5,",
    "        -c.r * 0.25 + c.g * 0.5 - c.b * 0.25",
    "    );",
    "}",
    "fn fromYCoCg(c: vec3f) -> vec3f {",
    "    return vec3f(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z);",
    "}",
    "",
    "fn sampleHistoryCatmullRom(uv: vec2f, size: vec2f) -> vec4f {",
    "    let pixel = uv * size - 0.5;",
    "    let base = floor(pixel);",
    "    let f = pixel - base;",
    "    let f2 = f * f;",
    "    let w0 = 0.5 * f * (-1.0 + f * (2.0 - f));",
    "    let w1 = 1.0 + f2 * (-2.5 + 1.5 * f);",
    "    let w2 = f * (0.5 + f * (2.0 - 1.5 * f));",
    "    let w3 = 0.5 * f2 * (f - 1.0);",
    "    let middle = w1 + w2;",
    "    let lo = (base - 0.5) / size;",
    "    let hi = (base + 2.5) / size;",
    "    let center = (base + 0.5 + w2 / max(middle, vec2f(1e-5))) / size;",
    "    let coreW = middle.x * middle.y;",
    "    let sides = vec4f(w0.x * middle.y, w3.x * middle.y, middle.x * w0.y, middle.x * w3.y);",
    "    let sum = textureSampleLevel(historyTex, linearSamp, center, 0.0) * coreW",
    "        + textureSampleLevel(historyTex, linearSamp, vec2f(lo.x, center.y), 0.0) * sides.x",
    "        + textureSampleLevel(historyTex, linearSamp, vec2f(hi.x, center.y), 0.0) * sides.y",
    "        + textureSampleLevel(historyTex, linearSamp, vec2f(center.x, lo.y), 0.0) * sides.z",
    "        + textureSampleLevel(historyTex, linearSamp, vec2f(center.x, hi.y), 0.0) * sides.w;",
    "    return sum / max(coreW + dot(sides, vec4f(1.0)), 1e-5);",
    "}",
    "",
    "fn clipAABB(aabbMin: vec3f, aabbMax: vec3f, prevSample: vec3f) -> vec3f {",
    "    let center = 0.5 * (aabbMax + aabbMin);",
    "    let extents = 0.5 * (aabbMax - aabbMin) + vec3f(1e-5);",
    "    let vClip = prevSample - center;",
    "    let vUnit = vClip / extents;",
    "    let aUnit = abs(vUnit);",
    "    let maUnit = max(aUnit.x, max(aUnit.y, aUnit.z));",
    "    if (maUnit > 1.0) { return center + vClip / maUnit; }",
    "    return prevSample;",
    "}",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn accumulateTAAU(",
    "    @builtin(global_invocation_id) gid: vec3u,",
    "    @builtin(local_invocation_id) lid: vec3u,",
    "    @builtin(local_invocation_index) lidx: u32,",
    "    @builtin(workgroup_id) wgid: vec3u",
    ") {",
    "    // Cooperative load of 10x10 render-aligned YCoCg neighborhood into shared tile.",
    "    let rDim = vec2i(textureDimensions(colorTex));",
    "    let outDim = vec2i(i32(params.outputSize.x), i32(params.outputSize.y));",
    "    let wgOriginOut = vec2i(wgid.xy) * 8;",
    "    let wgOriginRender = vec2i((vec2f(wgOriginOut) * params.outputSize.zw) * params.renderSize.xy) - vec2i(1);",
    "    for (var k = lidx; k < 100u; k = k + 64u) {",
    "        let tx = i32(k % 10u);",
    "        let ty = i32(k / 10u);",
    "        let rp = clamp(wgOriginRender + vec2i(tx, ty), vec2i(0), rDim - vec2i(1));",
    "        let c = max(textureLoad(colorTex, rp, 0).rgb, vec3f(0.0));",
    "        tileYCoCg[k] = vec4f(toYCoCg(c), 1.0);",
    "    }",
    "    workgroupBarrier();",
    "    if (i32(gid.x) >= outDim.x || i32(gid.y) >= outDim.y) { return; }",
    "    let outPx = vec2i(gid.xy);",
    "    let uv = (vec2f(outPx) + vec2f(0.5)) * params.outputSize.zw;",
    "    let renderUV = clamp(uv + params.jitter.xy * vec2f(0.5, -0.5), vec2f(0.0), vec2f(1.0));",
    "    let currSample = max(textureSampleLevel(colorTex, linearSamp, renderUV, 0.0).rgb, vec3f(0.0));",
    "    let currYCoCg = toYCoCg(currSample);",
    "",
    "    // Compute 3x3 neighborhood YCoCg moments from shared tile.",
    "    let rCoord = clamp(vec2i(uv * params.renderSize.xy), vec2i(0), rDim - vec2i(1));",
    "    let localCenter = clamp(rCoord - wgOriginRender, vec2i(1), vec2i(8));",
    "    var m1 = vec3f(0.0);",
    "    var m2 = vec3f(0.0);",
    "    for (var dy = -1; dy <= 1; dy = dy + 1) {",
    "        for (var dx = -1; dx <= 1; dx = dx + 1) {",
    "            let idx = u32((localCenter.y + dy) * 10 + (localCenter.x + dx));",
    "            let s = tileYCoCg[idx].rgb;",
    "            m1 = m1 + s;",
    "            m2 = m2 + s * s;",
    "        }",
    "    }",
    "    let mu = m1 / 9.0;",
    "    let sigma = sqrt(max(m2 / 9.0 - mu * mu, vec3f(0.0)));",
    "    let gamma = params.settings.y;",
    "    let aabbMin = min(currYCoCg, mu - gamma * sigma);",
    "    let aabbMax = max(currYCoCg, mu + gamma * sigma);",
    "",
    "    let dilated = textureLoad(dilatedVelTex, rCoord, 0);",
    "    let reactiveData = textureLoad(reactiveTex, rCoord, 0);",
    "    let prevUV = uv + dilated.xy;",
    "    let validHist = (params.flags.x != 0u) && all(prevUV >= vec2f(0.0)) && all(prevUV <= vec2f(1.0));",
    "    var resolved = currSample;",
    "    var confidence = 0.0;",
    "    if (validHist) {",
    "        let histSample = max(sampleHistoryCatmullRom(prevUV, params.outputSize.xy).rgb, vec3f(0.0));",
    "        let histClipped = fromYCoCg(clipAABB(aabbMin, aabbMax, toYCoCg(histSample)));",
    "        let reactive = reactiveData.r;",
    "        let instability = reactiveData.b;",
    "        let baseW = params.settings.x * (1.0 - reactive * 0.85) * (1.0 - instability * 0.45);",
    "        resolved = mix(currSample, max(histClipped, vec3f(0.0)), clamp(baseW, 0.05, 0.96));",
    "        confidence = clamp(1.0 - reactive, 0.0, 1.0);",
    "    }",
    "    let luma = dot(resolved, vec3f(0.2126, 0.7152, 0.0722));",
    "    let logLuma = log2(max(luma, 1e-4));",
    "    textureStore(outHistoryTex, outPx, vec4f(resolved, 1.0));",
    "    textureStore(outLumaTex, outPx, vec4f(logLuma, confidence, 0.0, 1.0));",
    "}",
  ].join("\n");

  // Pass 4: Compute RCAS sharpening pass at output resolution.
  const WGSL_TAAU_RCAS_CS = [
    WGSL_TAAU_PARAMS,
    "@group(0) @binding(0) var<uniform> params: TAAUParams;",
    "@group(0) @binding(1) var inputTex: texture_2d<f32>;",
    "@group(0) @binding(2) var outputTex: texture_storage_2d<rgba16float, write>;",
    "",
    "fn rcasLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn sharpenRCAS(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = vec2i(textureDimensions(inputTex));",
    "    if (i32(gid.x) >= dim.x || i32(gid.y) >= dim.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let c = textureLoad(inputTex, px, 0).rgb;",
    "    let n = textureLoad(inputTex, clamp(px + vec2i(0, -1), vec2i(0), dim - vec2i(1)), 0).rgb;",
    "    let s = textureLoad(inputTex, clamp(px + vec2i(0, 1), vec2i(0), dim - vec2i(1)), 0).rgb;",
    "    let w = textureLoad(inputTex, clamp(px + vec2i(-1, 0), vec2i(0), dim - vec2i(1)), 0).rgb;",
    "    let e = textureLoad(inputTex, clamp(px + vec2i(1, 0), vec2i(0), dim - vec2i(1)), 0).rgb;",
    "    let lC = rcasLuma(c);",
    "    let lMin = min(lC, min(min(rcasLuma(n), rcasLuma(s)), min(rcasLuma(w), rcasLuma(e))));",
    "    let lMax = max(lC, max(max(rcasLuma(n), rcasLuma(s)), max(rcasLuma(w), rcasLuma(e))));",
    "    let peak = clamp(params.rcasParams.x, 0.0, 1.0) * 0.25;",
    "    let amp = sqrt(clamp(min(lMin, 2.0 - lMax) / max(lMax, 1e-4), 0.0, 1.0));",
    "    let weight = -amp * peak;",
    "    let sharpened = (c + (n + s + w + e) * weight) / max(1.0 + 4.0 * weight, 1e-4);",
    "    let limit = clamp(params.rcasParams.y, 0.01, 1.0);",
    "    let diff = clamp(sharpened - c, vec3f(-limit), vec3f(limit));",
    "    textureStore(outputTex, px, vec4f(max(c + diff, vec3f(0.0)), 1.0));",
    "}",
  ].join("\n");

  function invertMat4(m: ArrayLike<number>): Float32Array {
    const out = new Float32Array(16);
    const a00 = m[0] || 0, a01 = m[1] || 0, a02 = m[2] || 0, a03 = m[3] || 0;
    const a10 = m[4] || 0, a11 = m[5] || 0, a12 = m[6] || 0, a13 = m[7] || 0;
    const a20 = m[8] || 0, a21 = m[9] || 0, a22 = m[10] || 0, a23 = m[11] || 0;
    const a30 = m[12] || 0, a31 = m[13] || 0, a32 = m[14] || 0, a33 = m[15] || 0;
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
    const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
    const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if (Math.abs(det) < 1e-12) {
      out[0] = out[5] = out[10] = out[15] = 1;
      return out;
    }
    det = 1.0 / det;
    out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
    out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
    out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
    out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
    out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
    out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
    out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
    out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
    out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
    out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
    out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
    out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
    out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
    return out;
  }

  function createTAAUController(resources: any, opts?: { labelPrefix?: string }): TAAUController {
    const resolveDevice = (): any =>
      typeof resources === "function" ? resources().device : (resources && resources.device) || resources;
    const labelPrefix = (opts && opts.labelPrefix) || "gosx-taau-";

    let disposed = false;
    let renderW = 0;
    let renderH = 0;
    let outputW = 0;
    let outputH = 0;
    let historyValid = false;
    let historyIdx = 0;
    let frameIndex = 0;
    let resets = 0;
    let lastNow = -Infinity;
    let prevEye = [0, 0, 0];
    let prevForward = [0, 0, -1];
    let prevProj = new Float32Array(16);
    let prevVP = new Float32Array(16);
    let currJitter: [number, number] = [0, 0];
    let prevJitter: [number, number] = [0, 0];

    let linearSampler: any = null;
    let paramBuf: any = null;
    let reactiveTex: any = null;
    let reactiveViewObj: any = null;
    let fallbackReactiveTex: any = null;
    let fallbackReactiveViewObj: any = null;
    let fallbackVelTex: any = null;
    let fallbackVelViewObj: any = null;
    let dilatedVelTex: any = null;
    let dilatedVelViewObj: any = null;
    let historyTexs: any[] = [];
    let historyViews: any[] = [];
    let lumaTexs: any[] = [];
    let lumaViews: any[] = [];
    let rcasTex: any = null;
    let rcasViewObj: any = null;
    let finalOutputView: any = null;

    let reactiveLayout: any = null;
    let reactivePipeline: any = null;
    let dilateLayout: any = null;
    let dilatePipeline: any = null;
    let accumLayout: any = null;
    let accumPipeline: any = null;
    let rcasLayout: any = null;
    let rcasPipeline: any = null;

    function destroyTargets(): void {
      const kill = (t: any): void => {
        if (t && typeof t.destroy === "function") {
          try {
            t.destroy();
          } catch (_e) {}
        }
      };
      kill(reactiveTex);
      kill(fallbackReactiveTex);
      kill(fallbackVelTex);
      kill(dilatedVelTex);
      kill(rcasTex);
      for (const t of historyTexs) kill(t);
      for (const t of lumaTexs) kill(t);
      reactiveTex = reactiveViewObj = fallbackReactiveTex = fallbackReactiveViewObj = fallbackVelTex = fallbackVelViewObj = null;
      dilatedVelTex = dilatedVelViewObj = rcasTex = rcasViewObj = finalOutputView = null;
      historyTexs = [];
      historyViews = [];
      lumaTexs = [];
      lumaViews = [];
      renderW = renderH = outputW = outputH = 0;
    }

    function prepare(rw: number, rh: number, ow: number, oh: number): boolean {
      if (disposed) return false;
      const device = resolveDevice();
      if (!device || typeof device.createComputePipeline !== "function") return false;

      const nrw = Math.max(1, rw | 0);
      const nrh = Math.max(1, rh | 0);
      const now = Math.max(nrw, ow | 0);
      const noh = Math.max(nrh, oh | 0);

      if (!linearSampler) {
        linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
      }
      if (!paramBuf) {
        paramBuf = device.createBuffer({
          label: labelPrefix + "params",
          size: 256,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }

      if (!reactiveLayout) {
        reactiveLayout = device.createBindGroupLayout({
          label: labelPrefix + "reactive-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba8unorm" } },
            { binding: 6, visibility: GPUShaderStage.COMPUTE, sampler: {} },
          ],
        });
        const mod = device.createShaderModule({ label: labelPrefix + "reactive-wgsl", code: WGSL_TAAU_REACTIVE_MASK_CS });
        reactivePipeline = device.createComputePipeline({
          label: labelPrefix + "reactive-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [reactiveLayout] }),
          compute: { module: mod, entryPoint: "buildReactiveMask" },
        });
      }

      if (!dilateLayout) {
        dilateLayout = device.createBindGroupLayout({
          label: labelPrefix + "dilate-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
          ],
        });
        const mod = device.createShaderModule({ label: labelPrefix + "dilate-wgsl", code: WGSL_TAAU_DILATE_VELOCITY_CS });
        dilatePipeline = device.createComputePipeline({
          label: labelPrefix + "dilate-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [dilateLayout] }),
          compute: { module: mod, entryPoint: "dilateVelocity" },
        });
      }

      if (!accumLayout) {
        accumLayout = device.createBindGroupLayout({
          label: labelPrefix + "accum-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 5, visibility: GPUShaderStage.COMPUTE, sampler: {} },
            { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
            { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rg16float" } },
          ],
        });
        const mod = device.createShaderModule({ label: labelPrefix + "accum-wgsl", code: WGSL_TAAU_ACCUMULATE_CS });
        accumPipeline = device.createComputePipeline({
          label: labelPrefix + "accum-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [accumLayout] }),
          compute: { module: mod, entryPoint: "accumulateTAAU" },
        });
      }

      if (!rcasLayout) {
        rcasLayout = device.createBindGroupLayout({
          label: labelPrefix + "rcas-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
          ],
        });
        const mod = device.createShaderModule({ label: labelPrefix + "rcas-wgsl", code: WGSL_TAAU_RCAS_CS });
        rcasPipeline = device.createComputePipeline({
          label: labelPrefix + "rcas-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [rcasLayout] }),
          compute: { module: mod, entryPoint: "sharpenRCAS" },
        });
      }

      if (renderW !== nrw || renderH !== nrh || outputW !== now || outputH !== noh) {
        if (historyValid) resets++;
        historyValid = false;
        destroyTargets();
        renderW = nrw;
        renderH = nrh;
        outputW = now;
        outputH = noh;

        reactiveTex = device.createTexture({
          label: labelPrefix + "reactive",
          size: { width: nrw, height: nrh, depthOrArrayLayers: 1 },
          format: "rgba8unorm",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });
        reactiveViewObj = reactiveTex.createView();

        fallbackReactiveTex = device.createTexture({
          label: labelPrefix + "reactive-empty",
          size: { width: 1, height: 1, depthOrArrayLayers: 1 },
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING,
        });
        fallbackReactiveViewObj = fallbackReactiveTex.createView();

        fallbackVelTex = device.createTexture({
          label: labelPrefix + "vel-empty",
          size: { width: 1, height: 1, depthOrArrayLayers: 1 },
          format: "rgba16float",
          usage: GPUTextureUsage.TEXTURE_BINDING,
        });
        fallbackVelViewObj = fallbackVelTex.createView();

        dilatedVelTex = device.createTexture({
          label: labelPrefix + "dilated-vel",
          size: { width: nrw, height: nrh, depthOrArrayLayers: 1 },
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });
        dilatedVelViewObj = dilatedVelTex.createView();

        for (let i = 0; i < 2; i++) {
          const ht = device.createTexture({
            label: labelPrefix + "history-" + i,
            size: { width: now, height: noh, depthOrArrayLayers: 1 },
            format: "rgba16float",
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
          });
          historyTexs.push(ht);
          historyViews.push(ht.createView());

          const lt = device.createTexture({
            label: labelPrefix + "luma-" + i,
            size: { width: now, height: noh, depthOrArrayLayers: 1 },
            format: "rg16float",
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
          });
          lumaTexs.push(lt);
          lumaViews.push(lt.createView());
        }

        rcasTex = device.createTexture({
          label: labelPrefix + "rcas-out",
          size: { width: now, height: noh, depthOrArrayLayers: 1 },
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });
        rcasViewObj = rcasTex.createView();
      }
      return true;
    }

    function beginFrame(frame: TAAUFrameInput) {
      const rw = Math.max(1, frame.renderWidth | 0);
      const rh = Math.max(1, frame.renderHeight | 0);
      const ow = Math.max(rw, frame.outputWidth | 0);
      const oh = Math.max(rh, frame.outputHeight | 0);
      prepare(rw, rh, ow, oh);

      const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      const v = frame.view && frame.view.length >= 16 ? frame.view : idMat;
      const proj = frame.projection && frame.projection.length >= 16 ? frame.projection : idMat;
      const eye = [
        -(v[0]! * v[12]! + v[1]! * v[13]! + v[2]! * v[14]!),
        -(v[4]! * v[12]! + v[5]! * v[13]! + v[6]! * v[14]!),
        -(v[8]! * v[12]! + v[9]! * v[13]! + v[10]! * v[14]!),
      ];
      const forward = [-v[2]!, -v[6]!, -v[10]!];
      const cut =
        Math.hypot(eye[0]! - prevEye[0]!, eye[1]! - prevEye[1]!, eye[2]! - prevEye[2]!) > 2.0 ||
        forward[0]! * prevForward[0]! + forward[1]! * prevForward[1]! + forward[2]! * prevForward[2]! < 0.5;
      const projChanged = [0, 5, 10, 11, 14].some((k) => Math.abs((proj[k] || 0) - (prevProj[k] || 0)) > 1e-5);
      const gapReset = frame.nowMs !== undefined && frame.nowMs - lastNow > 250;
      if (cut || projChanged || gapReset) {
        if (historyValid) resets++;
        historyValid = false;
      }
      if (frame.nowMs !== undefined) lastNow = frame.nowMs;
      prevEye = eye;
      prevForward = forward;
      for (let i = 0; i < 16; i++) prevProj[i] = proj[i] || 0;

      const phases = computeJitterPhases(rw, rh, ow, oh);
      prevJitter = currJitter;
      if (frame.applyJitter === true && frame.projection) {
        currJitter = applyProjectionJitter(frame.projection as any, frame.projectionOffset || 0, frameIndex, phases, rw, rh).jitter;
      } else {
        currJitter = haltonJitter(frameIndex, phases, rw, rh);
      }
      return {
        jitter: currJitter,
        mipBias: computeMipBias(rw, ow),
        jitterPhases: phases,
        historyValid,
        upscaled: ow > rw || oh > rh,
      };
    }

    function beginCompute(encoder: any, name: string, frame: TAAUFrameInput): any {
      const desc: Record<string, unknown> = { label: labelPrefix + name };
      const tsWrites = frame.timestampWrites && frame.timestampWrites[name];
      if (tsWrites && !frame.inlineTiming) desc.timestampWrites = tsWrites;
      return encoder.beginComputePass(desc);
    }

    function resolve(encoder: any, frame: TAAUFrameInput): boolean {
      if (disposed || !encoder || !frame) return false;
      const rw = Math.max(1, frame.renderWidth | 0);
      const rh = Math.max(1, frame.renderHeight | 0);
      const ow = Math.max(rw, frame.outputWidth | 0);
      const oh = Math.max(rh, frame.outputHeight | 0);
      if (!prepare(rw, rh, ow, oh)) return false;

      const device = resolveDevice();
      const cfg = frame.config || {};
      const buf = new ArrayBuffer(256);
      const f32 = new Float32Array(buf);
      const u32 = new Uint32Array(buf);
      f32.set(invertMat4(frame.viewProjection), 0);
      f32.set(prevVP, 16);
      f32[32] = rw;
      f32[33] = rh;
      f32[34] = 1 / rw;
      f32[35] = 1 / rh;
      f32[36] = ow;
      f32[37] = oh;
      f32[38] = 1 / ow;
      f32[39] = 1 / oh;
      f32[40] = currJitter[0];
      f32[41] = currJitter[1];
      f32[42] = prevJitter[0];
      f32[43] = prevJitter[1];
      f32[44] = cfg.historyWeight !== undefined ? cfg.historyWeight : 0.92;
      f32[45] = cfg.clampGamma !== undefined ? cfg.clampGamma : 1.0;
      f32[46] = cfg.reactiveWeight !== undefined ? cfg.reactiveWeight : 1.0;
      f32[47] = cfg.depthThreshold !== undefined ? cfg.depthThreshold : 0.01;
      u32[48] = historyValid ? 1 : 0;
      u32[49] = ow > rw || oh > rh ? 1 : 0;
      u32[50] = frame.reactiveView ? 1 : 0;
      u32[51] = frameIndex >>> 0;
      f32[52] = cfg.sharpness !== undefined ? cfg.sharpness : 0.6;
      f32[53] = cfg.rcasClampLimit !== undefined ? cfg.rcasClampLimit : 0.25;
      f32[54] = computeMipBias(rw, ow);
      f32[55] = 0;
      device.queue.writeBuffer(paramBuf, 0, buf);

      const dstIdx = historyIdx % 2;
      const prevIdx = (historyIdx + 1) % 2;
      const velView = frame.velocityView || fallbackVelViewObj;

      // 1. Reactive mask
      const p1 = beginCompute(encoder, "reactive", frame);
      p1.setPipeline(reactivePipeline);
      p1.setBindGroup(
        0,
        device.createBindGroup({
          layout: reactiveLayout,
          entries: [
            { binding: 0, resource: { buffer: paramBuf } },
            { binding: 1, resource: frame.colorView },
            { binding: 2, resource: velView },
            { binding: 3, resource: frame.reactiveView || fallbackReactiveViewObj },
            { binding: 4, resource: lumaViews[prevIdx] },
            { binding: 5, resource: reactiveViewObj },
            { binding: 6, resource: linearSampler },
          ],
        })
      );
      p1.dispatchWorkgroups(Math.ceil(rw / 8), Math.ceil(rh / 8), 1);
      p1.end();

      // 2. Closest-depth 3x3 velocity dilation
      const p2 = beginCompute(encoder, "dilate", frame);
      p2.setPipeline(dilatePipeline);
      p2.setBindGroup(
        0,
        device.createBindGroup({
          layout: dilateLayout,
          entries: [
            { binding: 0, resource: { buffer: paramBuf } },
            { binding: 1, resource: frame.depthView },
            { binding: 2, resource: velView },
            { binding: 3, resource: dilatedVelViewObj },
          ],
        })
      );
      p2.dispatchWorkgroups(Math.ceil(rw / 8), Math.ceil(rh / 8), 1);
      p2.end();

      // 3. FSR2-class compute accumulate + upscale
      const p3 = beginCompute(encoder, "accumulate", frame);
      p3.setPipeline(accumPipeline);
      p3.setBindGroup(
        0,
        device.createBindGroup({
          layout: accumLayout,
          entries: [
            { binding: 0, resource: { buffer: paramBuf } },
            { binding: 1, resource: frame.colorView },
            { binding: 2, resource: historyViews[prevIdx] },
            { binding: 3, resource: dilatedVelViewObj },
            { binding: 4, resource: reactiveViewObj },
            { binding: 5, resource: linearSampler },
            { binding: 6, resource: historyViews[dstIdx] },
            { binding: 7, resource: lumaViews[dstIdx] },
          ],
        })
      );
      p3.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1);
      p3.end();

      // 4. Compute RCAS sharpening pass
      if (cfg.enableRCAS !== false) {
        const p4 = beginCompute(encoder, "rcas", frame);
        p4.setPipeline(rcasPipeline);
        p4.setBindGroup(
          0,
          device.createBindGroup({
            layout: rcasLayout,
            entries: [
              { binding: 0, resource: { buffer: paramBuf } },
              { binding: 1, resource: historyViews[dstIdx] },
              { binding: 2, resource: rcasViewObj },
            ],
          })
        );
        p4.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1);
        p4.end();
        finalOutputView = rcasViewObj;
      } else {
        finalOutputView = historyViews[dstIdx];
      }

      for (let i = 0; i < 16; i++) prevVP[i] = frame.viewProjection[i] || 0;
      historyValid = true;
      historyIdx++;
      frameIndex++;
      return true;
    }

    return {
      prepare,
      beginFrame,
      resolve,
      outputView: () => finalOutputView,
      reactiveView: () => reactiveViewObj,
      dilatedVelocityView: () => dilatedVelViewObj,
      stats: () => ({
        renderWidth: renderW,
        renderHeight: renderH,
        outputWidth: outputW,
        outputHeight: outputH,
        upscaled: outputW > renderW || outputH > renderH,
        mipBias: computeMipBias(renderW || 1, outputW || 1),
        historyValid,
        frameIndex,
        resets,
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        destroyTargets();
        if (paramBuf && typeof paramBuf.destroy === "function") paramBuf.destroy();
        paramBuf = linearSampler = null;
      },
      isDisposed: () => disposed,
    };
  }

  const deviceTAAUState = new WeakMap<object, TAAUController>();

  function disposeTAAUResources(device?: any): void {
    if (!device || typeof device !== "object") return;
    const ctrl = deviceTAAUState.get(device);
    if (ctrl) {
      ctrl.dispose();
      deviceTAAUState.delete(device);
    }
  }

  function renderTAAUFrame(ctx: any): Record<string, any> {
    if (!ctx || typeof ctx !== "object") return { rendered: false, reason: "missing-ctx" };
    const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
    if (!device) return { rendered: false, reason: "missing-device" };
    const taauCfg = ctx.config || ctx.taau || (ctx.bundle && ctx.bundle.environment && ctx.bundle.environment.taau) || {};
    if (taauCfg.enabled === false) return { rendered: false, reason: "disabled" };

    const outW = Math.max(1, (ctx.outputWidth ?? ctx.width ?? 1280) | 0);
    const outH = Math.max(1, (ctx.outputHeight ?? ctx.height ?? 720) | 0);
    const dims = computeScaledDimensions(outW, outH, ctx.renderScale ?? taauCfg.renderScale);
    const rw = ctx.renderWidth ? Math.max(1, ctx.renderWidth | 0) : dims.renderWidth;
    const rh = ctx.renderHeight ? Math.max(1, ctx.renderHeight | 0) : dims.renderHeight;

    let ctrl = deviceTAAUState.get(device);
    if (!ctrl || ctrl.isDisposed()) {
      ctrl = createTAAUController({ device });
      deviceTAAUState.set(device, ctrl);
    }

    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const begin = ctrl.beginFrame({
      renderWidth: rw,
      renderHeight: rh,
      outputWidth: outW,
      outputHeight: outH,
      colorView: ctx.colorView,
      depthView: ctx.depthView,
      velocityView: ctx.velocityView,
      reactiveView: ctx.reactiveView,
      viewProjection: ctx.viewProjection || identity,
      projection: ctx.projection || identity,
      projectionOffset: ctx.projectionOffset || 0,
      applyJitter: ctx.applyJitter === true,
      view: ctx.view || identity,
      nowMs: ctx.nowMs,
      inlineTiming: Boolean(ctx.inlineTiming),
    });

    let resolved = false;
    if (ctx.encoder && ctx.colorView && ctx.depthView) {
      resolved = ctrl.resolve(ctx.encoder, {
        renderWidth: rw,
        renderHeight: rh,
        outputWidth: outW,
        outputHeight: outH,
        colorView: ctx.colorView,
        depthView: ctx.depthView,
        velocityView: ctx.velocityView,
        reactiveView: ctx.reactiveView,
        viewProjection: ctx.viewProjection || identity,
        projection: ctx.projection || identity,
        view: ctx.view || identity,
        nowMs: ctx.nowMs,
        config: {
          sharpness: taauCfg.sharpness,
          historyWeight: taauCfg.historyWeight,
          clampGamma: taauCfg.clampGamma,
          reactiveWeight: taauCfg.reactiveWeight,
          depthThreshold: taauCfg.depthThreshold,
          rcasClampLimit: taauCfg.rcasClampLimit,
          enableRCAS: taauCfg.enableRCAS,
        },
        inlineTiming: Boolean(ctx.inlineTiming),
        timestampWrites: ctx.timestampWrites,
      });
    }

    return {
      rendered: resolved,
      ...begin,
      renderWidth: rw,
      renderHeight: rh,
      outputWidth: outW,
      outputHeight: outH,
      renderScale: dims.renderScale,
      outputView: ctrl.outputView(),
      reactiveView: ctrl.reactiveView(),
      dilatedVelocityView: ctrl.dilatedVelocityView(),
      controller: ctrl,
      stats: ctrl.stats(),
    };
  }

  (window as any).__gosx_scene3d_taau_wgpu_api = {
    WGSL_TAAU_REACTIVE_MASK_CS,
    WGSL_TAAU_DILATE_VELOCITY_CS,
    WGSL_TAAU_ACCUMULATE_CS,
    WGSL_TAAU_RCAS_CS,
    computeJitterPhases,
    computeMipBias,
    computeScaledDimensions,
    haltonJitter,
    applyProjectionJitter,
    createTAAUController,
    renderTAAUFrame,
    disposeTAAUResources,
  };
})();
