// Opt-in HDR mip bloom. Each upsample writes a distinct scratch texture.
const WGSL_BLOOM_PREFILTER = [
  "struct MipParams { value: f32, _pad0: f32, _pad1: f32, _pad2: f32 };",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: MipParams;",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "  let h = 0.5 / vec2f(textureDimensions(inputTex)); var cs = vec3f(0.0); var ws = 0.0;",
  "  let peakCap = select(64.0, params._pad0, params._pad0 > 0.0 && params._pad0 < 65504.0);",
  "  for (var i = 0u; i < 4u; i++) { let o = vec2f(select(-h.x, h.x, (i & 1u) != 0u), select(-h.y, h.y, i >= 2u));",
  "    let raw = textureSample(inputTex, inputSamp, uv + o).rgb; let safe = vec3f(select(0.0, raw.r, raw.r == raw.r && abs(raw.r) < 65504.0), select(0.0, raw.g, raw.g == raw.g && abs(raw.g) < 65504.0), select(0.0, raw.b, raw.b == raw.b && abs(raw.b) < 65504.0)); let t = clamp(safe, vec3f(0.0), vec3f(peakCap)); let w = 1.0 / (1.0 + max(t.r, max(t.g, t.b))); cs += t * w; ws += w; } let color = cs / max(ws, 1e-4);",
  "  let br = max(color.r, max(color.g, color.b)); let knee = params.value * 0.5;",
  "  let soft = clamp(br - params.value + knee, 0.0, 2.0 * knee); let curved = soft * soft / (4.0 * knee + 1e-4);",
  "  let contribution = max(curved, br - params.value) / max(br, 1e-4);",
  "  let dampStart = select(4.0, params._pad1, params._pad1 > 0.0 && params._pad1 < 65504.0);",
  "  let dampStrength = select(0.125, params._pad2, params._pad2 >= 0.0 && params._pad2 <= 1.0);",
  "  let bounded = min(color, vec3f(peakCap)); let damp = 1.0 / (1.0 + max(br - dampStart, 0.0) * dampStrength); return vec4f(bounded * contribution * damp, 1.0);",
  "}",
].join("\n");
const WGSL_BLOOM_DOWNSAMPLE = [
  "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;",
  "fn tap(uv: vec2f, offset: vec2f) -> vec3f { return textureSample(inputTex, inputSamp, uv + offset / vec2f(textureDimensions(inputTex))).rgb; }",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "  let a = tap(uv, vec2f(-1.0, -1.0)); let b = tap(uv, vec2f(1.0, -1.0)); let c = tap(uv, vec2f(-1.0, 1.0)); let d = tap(uv, vec2f(1.0, 1.0));",
  "  let wa = vec3f(1.0) / (vec3f(1.0) + vec3f(max(dot(a, vec3f(0.2126, 0.7152, 0.0722)), 0.0))); let wb = vec3f(1.0) / (vec3f(1.0) + vec3f(max(dot(b, vec3f(0.2126, 0.7152, 0.0722)), 0.0))); let wc = vec3f(1.0) / (vec3f(1.0) + vec3f(max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0))); let wd = vec3f(1.0) / (vec3f(1.0) + vec3f(max(dot(d, vec3f(0.2126, 0.7152, 0.0722)), 0.0)));",
  "  let color = (a * wa + b * wb + c * wc + d * wd) / max(wa + wb + wc + wd, vec3f(1e-4)); return vec4f(color, 1.0);",
  "}",
].join("\n");
const WGSL_BLOOM_UPSAMPLE = [
  "struct MipParams { value: f32, _pad0: f32, _pad1: f32, _pad2: f32 };",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;",
  "@group(0) @binding(2) var bloomTex: texture_2d<f32>; @group(0) @binding(3) var bloomSamp: sampler; @group(0) @binding(4) var<uniform> params: MipParams;",
  "fn tap(uv: vec2f, offset: vec2f) -> vec3f { let step = params.value / vec2f(textureDimensions(bloomTex)); return textureSample(bloomTex, bloomSamp, uv + offset * step).rgb; }",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "  var color = tap(uv, vec2f(0.0)) * 4.0;",
  "  color += (tap(uv, vec2f(-1.0, 0.0)) + tap(uv, vec2f(1.0, 0.0)) + tap(uv, vec2f(0.0, -1.0)) + tap(uv, vec2f(0.0, 1.0))) * 2.0;",
  "  color += tap(uv, vec2f(-1.0, -1.0)) + tap(uv, vec2f(1.0, -1.0)) + tap(uv, vec2f(-1.0, 1.0)) + tap(uv, vec2f(1.0, 1.0));",
  "  let glow = color / 16.0; let energy = max(glow.r, max(glow.g, glow.b)); let halation = smoothstep(2.0, 12.0, energy) * 0.08; let tint = glow * vec3f(1.0 + halation, 1.0, 1.0 - halation * 0.45);",
  "  return vec4f(textureSample(inputTex, inputSamp, uv).rgb + tint, 1.0);",
  "}",
].join("\n");
const WGSL_BLOOM_KAWASE_PREFILTER = [
  "struct MipParams { value: f32, _pad0: f32, _pad1: f32, _pad2: f32 };",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: MipParams;",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "  let h = 0.5 / vec2f(textureDimensions(inputTex)); var color = vec3f(0.0);",
  "  for (var i = 0u; i < 4u; i++) { let o = vec2f(select(-h.x, h.x, (i & 1u) != 0u), select(-h.y, h.y, i >= 2u)); let s = textureSample(inputTex, inputSamp, uv + o).rgb; let cap = select(64.0, params._pad0, params._pad0 > 0.0 && params._pad0 < 65504.0); color += min(max(s, vec3f(0.0)), vec3f(cap)) * 0.25; }",
  "  let peak = max(color.r, max(color.g, color.b)); let knee = max(params.value * 0.5, 1e-4);",
  "  let soft = clamp(peak - params.value + knee, 0.0, 2.0 * knee); let curved = soft * soft / (4.0 * knee + 1e-4);",
  "  let contribution = max(curved, peak - params.value) / max(peak, 1e-4);",
  "  let cap = select(64.0, params._pad0, params._pad0 > 0.0 && params._pad0 < 65504.0); let dampStart = select(4.0, params._pad1, params._pad1 > 0.0 && params._pad1 < 65504.0); let dampStrength = select(0.125, params._pad2, params._pad2 >= 0.0 && params._pad2 <= 1.0); let damp = 1.0 / (1.0 + max(peak - dampStart, 0.0) * dampStrength); return vec4f(min(color, vec3f(cap)) * contribution * damp, 1.0);",
  "}",
].join("\n");
const WGSL_BLOOM_KAWASE_DOWNSAMPLE = [
  "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "  let h = 1.0 / vec2f(textureDimensions(inputTex));",
  "  let a = textureSample(inputTex, inputSamp, uv + h * vec2f(-0.5, -0.5)).rgb; let b = textureSample(inputTex, inputSamp, uv + h * vec2f(0.5, -0.5)).rgb;",
  "  let c = textureSample(inputTex, inputSamp, uv + h * vec2f(-0.5, 0.5)).rgb; let d = textureSample(inputTex, inputSamp, uv + h * vec2f(0.5, 0.5)).rgb;",
  "  return vec4f(max(a + b + c + d, vec3f(0.0)) * 0.25, 1.0);",
  "}",
].join("\n");
const WGSL_BLOOM_KAWASE_UPSAMPLE = [
  "struct MipParams { value: f32, _pad0: f32, _pad1: f32, _pad2: f32 };",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;",
  "@group(0) @binding(2) var bloomTex: texture_2d<f32>; @group(0) @binding(3) var bloomSamp: sampler; @group(0) @binding(4) var<uniform> params: MipParams;",
  "fn tap(uv: vec2f, offset: vec2f) -> vec3f { let h = 1.0 / vec2f(textureDimensions(bloomTex)); return textureSample(bloomTex, bloomSamp, uv + offset * h).rgb; }",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "  let filtered = tap(uv, vec2f(0.0)) * 4.0 + (tap(uv, vec2f(-1.0, 0.0)) + tap(uv, vec2f(1.0, 0.0)) + tap(uv, vec2f(0.0, -1.0)) + tap(uv, vec2f(0.0, 1.0))) * 2.0 + tap(uv, vec2f(-1.0, -1.0)) + tap(uv, vec2f(1.0, -1.0)) + tap(uv, vec2f(-1.0, 1.0)) + tap(uv, vec2f(1.0, 1.0));",
  "  return vec4f(max(filtered, vec3f(0.0)) / 16.0, 1.0);",
  "}",
].join("\n");

function runSceneWebGPUBloomChain(opts: {
  pass: any;
  host: any;
  chain: any[];
  args: any;
  idx: number;
  threshold: number;
  calibration: any;
  radius: number;
  intensity: number;
  dualKawase: boolean;
  prefilterSource: string;
  downsampleSource: string;
  upsampleSource: string;
}) {
  const { pass, host, chain, args, idx, threshold, calibration, radius, intensity, dualKawase } = opts;
  const tag = dualKawase ? "Kawase" : "Mip", keyPrefix = dualKawase ? "k" : "";
  const pfSrc = dualKawase ? WGSL_BLOOM_KAWASE_PREFILTER : opts.prefilterSource;
  const dsSrc = dualKawase ? WGSL_BLOOM_KAWASE_DOWNSAMPLE : opts.downsampleSource;
  const usSrc = dualKawase ? WGSL_BLOOM_KAWASE_UPSAMPLE : opts.upsampleSource;
  const upVal = dualKawase ? 1 : radius;
  pass("bloom" + tag + "Prefilter", pfSrc, args.source || args.input, chain[0].base.view, threshold, null, { bufName: "bloom" + tag + "Prefilter-" + idx, calibration: calibration });
  for (var i = 1; i < chain.length; i++) pass("bloom" + tag + "Downsample", dsSrc, chain[i - 1].base.view, chain[i].base.view, NaN, null, { bufName: "", passKey: keyPrefix + "ds-" + idx + ":" + i });
  var smaller = chain[chain.length - 1].base;
  for (var j = chain.length - 2; j >= 0; j--) {
    var level = chain[j];
    pass("bloom" + tag + "Upsample", usSrc, level.base.view, level.scratch.view, upVal, smaller.view, { bufName: "bloom" + tag + "Upsample-" + idx, passKey: keyPrefix + "us-" + idx + ":" + j });
    smaller = level.scratch;
  }
  pass("bloomComposite", host.compositeSource, args.input, args.output, intensity, smaller.view, { bufName: "bloom" + tag + "Composite-" + idx });
}

function number(value: any, fallback: any) {
  return typeof value === "number" && isFinite(value) ? value : fallback;
}

function bloomCalibration(paperWhite: any, edrHeadroom: any) {
  var white = Number(paperWhite), headroom = Number(edrHeadroom);
  white = isFinite(white) && white > 0 ? Math.min(65504, Math.max(0.0001, white)) : 1;
  headroom = isFinite(headroom) && headroom > 0 ? Math.min(1024, Math.max(1, headroom)) : 1;
  return {
    paperWhite: white,
    peakCap: Math.min(65503, 64 * white * headroom),
    dampStart: Math.min(65503, 4 * white),
    dampStrength: Math.min(1, 0.125 / headroom),
  };
}

function disposeKawaseBloomChain(chain: any[]) {
  for (var i = 0; i < chain.length; i++) { chain[i].base.texture.destroy(); chain[i].scratch.texture.destroy(); }
}

function ensureKawaseBloomChain(kawaseChains: Map<number, any[]>, target: (w: any, h: any, label: string) => any, w: number, h: number, index: number) {
  var chain: any[] = kawaseChains.get(index) || [];
  if (chain.length && chain[0].base.width === Math.max(1, Math.floor(w / 2)) && chain[0].base.height === Math.max(1, Math.floor(h / 2))) {
    return chain;
  }
  if (chain.length) disposeKawaseBloomChain(chain);
  chain = []; kawaseChains.set(index, chain);
  for (var i = 0; i < 6; i++) {
    w = Math.max(1, Math.floor(w / 2)); h = Math.max(1, Math.floor(h / 2));
    chain.push({ base: target(w, h, "gosx-bloom-kawase-down-" + i), scratch: target(w, h, "gosx-bloom-kawase-up-" + i) });
    if (Math.min(w, h) <= 8) break;
  }
  return chain;
}

function createSceneWebGPUMipBloom(host: any) {
  var device = host.device, levels: any[] = [], chains = new Map(), kawaseChains = new Map(), kawaseLevels: any[] = [], paramData = new Float32Array(4), bgs: any = {}, lastParams: any = {};
  var prefilterSource = WGSL_BLOOM_PREFILTER, downsampleSource = WGSL_BLOOM_DOWNSAMPLE, upsampleSource = WGSL_BLOOM_UPSAMPLE;

  function disposeLevels() { bgs = {};
    for (var i = 0; i < levels.length; i++) { levels[i].base.texture.destroy(); if (levels[i].scratch) levels[i].scratch.texture.destroy(); }
    levels = [];
  }
  function dispose() {
    chains.forEach(function(chain) { levels = chain; disposeLevels(); }); chains.clear();
    kawaseChains.forEach(function(chain) { disposeKawaseBloomChain(chain); }); kawaseChains.clear(); kawaseLevels = [];
    bgs = {}; lastParams = {};
  }

  function target(w: any, h: any, label: string) {
    var texture = device.createTexture({ label: label, size: [w, h, 1], format: host.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    return { texture: texture, view: texture.createView(), width: w, height: h };
  }

  function ensureLevels(w: any, h: any, index: number) {
    levels = chains.get(index) || [];
    if (levels.length && levels[0].base.width === w && levels[0].base.height === h) return;
    disposeLevels();
    chains.set(index, levels);
    for (var i = 0; i < 6; i++) {
      var nextW = Math.floor(w / 2), nextH = Math.floor(h / 2);
      var last = i === 5 || Math.min(nextW, nextH) < 8;
      levels.push({ base: target(w, h, "gosx-bloom-mip-base-" + i), scratch: last ? null : target(w, h, "gosx-bloom-mip-scratch-" + i) });
      if (last) break;
      w = nextW; h = nextH;
    }
  }

  var curEnc: any = null;
  function pass(name: string, source: string, input: any, output: any, val: number, bloom?: any, { bufName, passKey, calibration }: { bufName?: string; passKey?: string; calibration?: any } = {}) {
    var dual = !!bloom, layout = dual ? host.compositeLayout() : host.paramsLayout(), pipeline = host.getPipeline(name, source, layout);
    var bk = bufName || name, buffer = host.getParamBuffer(bk, 16);
    var signature = Number.isNaN(val) ? "" : [val, calibration ? calibration.peakCap : 0, calibration ? calibration.dampStart : 0, calibration ? calibration.dampStrength : 0].join(":");
    if (!Number.isNaN(val) && lastParams[bk] !== signature) { paramData[0] = val;
      paramData[1] = calibration ? calibration.peakCap : 0; paramData[2] = calibration ? calibration.dampStart : 0; paramData[3] = calibration ? calibration.dampStrength : 0;
      device.queue.writeBuffer(buffer, 0, paramData); lastParams[bk] = signature; }
    var entries = [{ binding: 0, resource: input }, { binding: 1, resource: host.sampler }];
    if (dual) entries.push({ binding: 2, resource: bloom }, { binding: 3, resource: host.sampler });
    entries.push({ binding: dual ? 4 : 2, resource: { buffer } });
    host.fullscreenPass(curEnc, pipeline, wgpuCachedBindGroup(device, bgs, passKey || bk, layout, entries), output);
  }

  return {
    preparePipelines: function() {
      host.getPipeline("bloomMipPrefilter", prefilterSource, host.paramsLayout());
      host.getPipeline("bloomMipDownsample", downsampleSource, host.paramsLayout());
      host.getPipeline("bloomMipUpsample", upsampleSource, host.compositeLayout());
      host.getPipeline("bloomKawasePrefilter", WGSL_BLOOM_KAWASE_PREFILTER, host.paramsLayout());
      host.getPipeline("bloomKawaseDownsample", WGSL_BLOOM_KAWASE_DOWNSAMPLE, host.paramsLayout());
      host.getPipeline("bloomKawaseUpsample", WGSL_BLOOM_KAWASE_UPSAMPLE, host.compositeLayout());
      host.getPipeline("bloomComposite", host.compositeSource, host.compositeLayout());
    },
    dispose: dispose,
    apply: function(args: any) {
      var effect = args.effect, idx = args.index;
      var scale = effect.scale > 0 && effect.scale <= 1 ? effect.scale : 0.5;
      var width = Math.max(1, Math.floor(args.width * scale)), height = Math.max(1, Math.floor(args.height * scale));
      var dualKawase = effect.mode === "dual-kawase" || effect.bloomMode === "dual-kawase" || effect.dualKawase === true;
      if (dualKawase) kawaseLevels = ensureKawaseBloomChain(kawaseChains, target, width, height, idx); else ensureLevels(width, height, idx);
      var radius = Math.min(2, Math.max(0.25, (effect.radius > 0 ? number(effect.radius, 5) : 5) / 5));
      curEnc = args.encoder;
      var calibration = bloomCalibration(effect.paperWhite !== undefined ? effect.paperWhite : args.paperWhite,
        effect.edrHeadroom !== undefined ? effect.edrHeadroom : args.edrHeadroom);
      var threshold = Math.min(65504, Math.max(0, number(effect.threshold, 0.8)) * calibration.paperWhite);
      runSceneWebGPUBloomChain({
        pass: pass,
        host: host,
        chain: dualKawase ? kawaseLevels : levels,
        args: args,
        idx: idx,
        threshold: threshold,
        calibration: calibration,
        radius: radius,
        intensity: number(effect.intensity, 0.5),
        dualKawase: dualKawase,
        prefilterSource: prefilterSource,
        downsampleSource: downsampleSource,
        upsampleSource: upsampleSource,
      });
      curEnc = null;
      return args.output;
    },
  };
}
