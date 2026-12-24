// Horizon-Based GTAO (Jimenez et al. 2016) + ambient/IBL-only modulation for WebGPU.
const WGSL_GTAO_FULLSCREEN_VERTEX = "struct GTAOVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f }; @vertex fn vertexMain(@builtin(vertex_index) i: u32) -> GTAOVertexOut { let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); return GTAOVertexOut(vec4f(p[i], 0.0, 1.0), vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5)); }";

const WGSL_GTAO_OCT_ENCODE = "fn gtaoEncodeOct(n0: vec3f) -> vec2f { let n = n0 / max(abs(n0.x) + abs(n0.y) + abs(n0.z), 1e-5); var p = n.xy; if (n.z < 0.0) { p = (1.0 - abs(p.yx)) * sign(p); } return p * 0.5 + vec2f(0.5); }";
const WGSL_GTAO_OCT_DECODE = "fn gtaoDecodeOct(e: vec2f) -> vec3f { let f = e * 2.0 - vec2f(1.0); var n = vec3f(f, 1.0 - abs(f.x) - abs(f.y)); if (n.z < 0.0) { n = vec3f((1.0 - abs(n.yx)) * sign(n.xy), n.z); } return normalize(n); }";

const WGSL_POST_GTAO_FRAGMENT = [
  "struct GTAOParams { invProj: mat4x4f, proj: mat4x4f, viewMat: mat4x4f, settings0: vec4f, settings1: vec4f, settings2: vec4f, };",
  "@group(0) @binding(0) var depthTex: texture_depth_2d; @group(0) @binding(1) var<uniform> params: GTAOParams; @group(0) @binding(2) var normalTex: texture_2d<f32>;",
  "const PI: f32 = 3.14159265; const HP: f32 = 1.57079633;",
  "fn gtaoDepthAt(px: vec2i, dims: vec2i) -> f32 { return textureLoad(depthTex, clamp(px, vec2i(0), dims - vec2i(1)), 0); }",
  "fn gtaoViewPos(uv: vec2f, depth: f32) -> vec3f { let vp = params.invProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0); return vp.xyz / max(abs(vp.w), 1e-6) * sign(vp.w); }",
  "fn gtaoViewNormal(uv: vec2f, px: vec2i, dims: vec2i, p: vec3f) -> vec3f {",
  "let t = 1.0 / vec2f(dims); let pl = gtaoViewPos(uv - vec2f(t.x, 0.0), gtaoDepthAt(px + vec2i(-1, 0), dims)); let pr = gtaoViewPos(uv + vec2f(t.x, 0.0), gtaoDepthAt(px + vec2i(1, 0), dims)); let pt = gtaoViewPos(uv - vec2f(0.0, t.y), gtaoDepthAt(px + vec2i(0, -1), dims)); let pb = gtaoViewPos(uv + vec2f(0.0, t.y), gtaoDepthAt(px + vec2i(0, 1), dims));",
  "let n = cross(select(p - pl, pr - p, abs(pr.z - p.z) < abs(p.z - pl.z)), select(p - pb, pt - p, abs(pt.z - p.z) < abs(p.z - pb.z))); let len = length(n); if (len < 1e-6) { return vec3f(0.0, 0.0, 1.0); }",
  "var nn = n / len; if (dot(nn, select(p, vec3f(0.0, 0.0, -1.0), params.proj[2][3] == 0.0)) > 0.0) { nn = -nn; } return nn; }",
  WGSL_GTAO_OCT_ENCODE,
  "fn gtaoIGN(px: vec2f, frame: f32) -> f32 { return fract(52.9829189 * fract(dot(px + vec2f(5.588238 * frame, 5.588238 * frame), vec2f(0.06711056, 0.00583715)))); }",
  "fn gtaoIntegrateArc(h: f32, n: f32) -> f32 { return 0.25 * (-cos(2.0 * h - n) + cos(n) + 2.0 * h * sin(n)); }",
  // Only a sample that stands above the surface hides it. Its depth belongs to the middle
  // of its pixel; taken anywhere else, a floor at a flat angle rises above itself.
  "fn gtaoTap(uv: vec2f, off: vec2f, dims: vec2i, vp: vec3f, vn: vec3f, V: vec3f, bias: f32, vr: f32, fo: f32, cur: f32) -> f32 {",
  "let u = uv + off; if (!all(u >= vec2f(0.0)) || !all(u <= vec2f(1.0))) { return cur; }",
  "let tpx = clamp(vec2i(u * vec2f(dims)), vec2i(0), dims - vec2i(1)); let d = gtaoDepthAt(tpx, dims); if (d >= 0.99999) { return cur; }",
  "let dl = gtaoViewPos((vec2f(tpx) + 0.5) / vec2f(dims), d) - vp; let ds = length(dl); if (dot(dl, vn) <= bias * ds) { return cur; } return max(cur, mix(cur, dot(dl / max(ds, 1e-5), V) - bias, smoothstep(0.0, 1.0, 1.0 - ds / (vr * fo)))); }",
  "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
  "let dims = vec2i(textureDimensions(depthTex)); let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1)); let cd = gtaoDepthAt(px, dims);",
  "if (cd >= 0.99999) { return vec4f(1.0, 1.0, 0.0, 1.0); } let vp = gtaoViewPos((vec2f(px) + 0.5) / vec2f(dims), cd);",
  "let nd = vec2i(textureDimensions(normalTex)); let nw = textureLoad(normalTex, clamp(vec2i(uv * vec2f(nd)), vec2i(0), nd - vec2i(1)), 0).xyz * 2.0 - 1.0;",
  "let mn = normalize((params.viewMat * vec4f(nw, 0.0)).xyz + vec3f(0.0, 0.0, 1e-5));",
  "let vn = select(gtaoViewNormal(uv, px, dims, vp), mn, params.settings2.w > 0.5 && dot(nw, nw) > 1e-4);",
  "let V = normalize(-vp); let slices = i32(clamp(params.settings1.x, 1.0, 8.0)); let steps = i32(clamp(params.settings1.y, 2.0, 12.0));",
  "let fo = max(params.settings0.w, 0.05); let bs = max(params.settings0.z, 0.0001); let sr = clamp(clamp(params.settings0.x, 1.0, 64.0) * 4.0, 4.0, 96.0);",
  "let vr = max(0.15, abs(vp.z) * sr * params.settings1.w / max(abs(params.proj[1][1]), 0.1));",
  "let p0 = gtaoIGN(pos.xy, params.settings2.z) * PI; let sj = gtaoIGN(pos.xy + vec2f(17.0, 31.0), params.settings2.z); var vs = 0.0; var vw = 0.0; var bent = vn; var horizonConfidence = 0.0;",
  "for (var s = 0; s < slices; s = s + 1) { let phi = p0 + (f32(s) / f32(slices)) * PI; let om = vec2f(cos(phi), sin(phi));",
  "let ar = cross(vec3f(om.x, -om.y, 0.0), V); let al = length(ar); let av = select(vec3f(0.0, 1.0, 0.0), ar / max(al, 1e-5), al > 1e-5);",
  "let projNorm = vn - av * dot(vn, av); let pl = length(projNorm);",
  "let na = sign(dot(projNorm, cross(V, av))) * acos(clamp(dot(projNorm, V) / max(pl, 1e-5), -1.0, 1.0));",
  "var m1 = -1.0; var m2 = -1.0;",
  "for (var k = 0; k < steps; k = k + 1) { let frac = (f32(k) + sj) / f32(steps); let stepDist = mix(frac, frac * frac, 0.55); let so = om * (stepDist * sr) * params.settings1.zw;",
  "m1 = gtaoTap(uv, so, dims, vp, vn, V, bs, vr, fo, m1); m2 = gtaoTap(uv, -so, dims, vp, vn, V, bs, vr, fo, m2); }",
  "let h1 = na + max(-acos(clamp(m2, -1.0, 1.0)) - na, -HP); let h2 = na + min(acos(clamp(m1, -1.0, 1.0)) - na, HP);",
  "let uo = gtaoIntegrateArc(na - HP, na) + gtaoIntegrateArc(na + HP, na);",
  "let accessibility = clamp((gtaoIntegrateArc(h1, na) + gtaoIntegrateArc(h2, na)) / max(uo, 1e-4), 0.0, 1.0); vs = vs + accessibility * pl; vw = vw + pl; horizonConfidence = horizonConfidence + accessibility; let hb = (h1 + h2) * 0.5; bent = bent + normalize(V * cos(hb) + normalize(cross(V, av)) * sin(hb)) * accessibility; }",
  "let ao = clamp(1.0 - (1.0 - clamp(vs / max(vw, 1e-4), 0.0, 1.0)) * clamp(params.settings0.y, 0.0, 2.0), 0.04, 1.0); let horizonWeight = clamp(horizonConfidence / f32(slices), 0.0, 1.0); let bentOct = gtaoEncodeOct(normalize(mix(vn, normalize(bent), horizonWeight))); return vec4f(ao, bentOct, -vp.z); }",
].join("\n");

const WGSL_POST_GTAO_TEMPORAL_FRAGMENT = [
  "struct GTAOTemporalParams { invProj: mat4x4f, previousVP: mat4x4f, valid: vec4f, };",
  "@group(0) @binding(0) var currentTex: texture_2d<f32>; @group(0) @binding(1) var historyTex: texture_2d<f32>; @group(0) @binding(2) var linearSamp: sampler; @group(0) @binding(3) var<uniform> params: GTAOTemporalParams;",
  WGSL_GTAO_OCT_DECODE,
  WGSL_GTAO_OCT_ENCODE,
  "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f { let cdims = vec2i(textureDimensions(currentTex)); let cpx = clamp(vec2i(pos.xy), vec2i(0), cdims - vec2i(1)); let cur = textureLoad(currentTex, cpx, 0); let clip = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 1.0, 1.0); let ray4 = params.invProj * clip; let ray = ray4.xyz / max(abs(ray4.w), 1e-6) * sign(ray4.w); let viewPos = ray * (cur.a / max(-ray.z, 1e-5)); let oldClip = params.previousVP * vec4f(viewPos, 1.0); let oldUv = vec2f(oldClip.x / max(abs(oldClip.w), 1e-6) * sign(oldClip.w) * 0.5 + 0.5, 0.5 - oldClip.y / max(abs(oldClip.w), 1e-6) * sign(oldClip.w) * 0.5);",
  "var result = cur; if (params.valid.x > 0.5 && oldClip.w > 0.0 && all(oldUv >= vec2f(0.0)) && all(oldUv <= vec2f(1.0))) { let hdims = vec2i(textureDimensions(historyTex)); let hpx = clamp(vec2i(oldUv * vec2f(hdims)), vec2i(0), hdims - vec2i(1)); let hist = textureLoad(historyTex, hpx, 0); let depthDelta = abs(hist.a - cur.a); let depthExpansion = clamp(depthDelta / max(cur.a, 0.1), 0.0, 1.0); let depthOk = depthDelta <= max(0.03, cur.a * max(params.valid.w, 0.025)); let normalConfidence = clamp((dot(gtaoDecodeOct(hist.gb), gtaoDecodeOct(cur.gb)) - 0.5) * 2.0, 0.0, 1.0); if (depthOk && normalConfidence > 0.0) { var localMin = cur.r; var localMax = cur.r; for (var y = -1; y <= 1; y = y + 1) { for (var x = -1; x <= 1; x = x + 1) { let neighbor = textureLoad(currentTex, clamp(cpx + vec2i(x, y), vec2i(0), cdims - vec2i(1)), 0).r; localMin = min(localMin, neighbor); localMax = max(localMax, neighbor); } } let clipRadius = max(params.valid.z, 0.0) * (1.0 + depthExpansion); let clippedHistory = clamp(hist.r, max(0.04, localMin - clipRadius), min(1.0, localMax + clipRadius)); let blend = clamp(params.valid.y, 0.0, 0.99) * normalConfidence * (1.0 - depthExpansion * 0.75); result = vec4f(mix(cur.r, clippedHistory, blend), gtaoEncodeOct(normalize(mix(gtaoDecodeOct(cur.gb), gtaoDecodeOct(hist.gb), blend))), cur.a); } } return result; }",
].join("\n");

const WGSL_POST_GTAO_DENOISE_FRAGMENT = [
  "struct GTAODenoiseParams { settings: vec4f, ambientColor: vec4f, };",
  "@group(0) @binding(0) var aoTex: texture_2d<f32>; @group(0) @binding(1) var inputTex: texture_2d<f32>; @group(0) @binding(2) var linearSamp: sampler; @group(0) @binding(3) var<uniform> params: GTAODenoiseParams; @group(0) @binding(4) var nrTex: texture_2d<f32>;",
  WGSL_GTAO_OCT_DECODE,
  "fn gosxGTAOMultiBounce(ao: f32, albedo: vec3f) -> vec3f { let a = 2.0404 * albedo - 0.3324; let b = -4.7951 * albedo + 0.6417; let c = 2.7552 * albedo + 0.6903; return clamp(((ao * a + b) * ao + c) * ao, vec3f(0.04), vec3f(1.0)); }",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "let ca = textureSampleLevel(aoTex, linearSamp, uv, 0.0); let sc = textureSampleLevel(inputTex, linearSamp, uv, 0.0); let nr = textureSampleLevel(nrTex, linearSamp, uv, 0.0);",
  "let cd = ca.a; let centerBent = gtaoDecodeOct(ca.gb); let blur = clamp(params.settings.z, 0.0, 2.0); var os = ca.r; var bs = ca.gb; var ws = 1.0;",
  "if (blur > 0.01) { let su = params.settings.xy * blur; for (var y = -1; y <= 1; y = y + 1) { for (var x = -1; x <= 1; x = x + 1) { if (x == 0 && y == 0) { continue; } let s = textureSampleLevel(aoTex, linearSamp, clamp(uv + vec2f(f32(x), f32(y)) * su, vec2f(0.0), vec2f(1.0)), 0.0); let depthDiff = abs(s.a - cd) / max(cd, 0.25); let w = exp(-0.5 * f32(x * x + y * y)) * exp(-depthDiff * 24.0) * pow(max(dot(gtaoDecodeOct(s.gb), centerBent), 0.0), 4.0); os += s.r * w; bs += s.gb * w; ws += w; } } }",
  "let ao = clamp(os / max(ws, 1e-4), 0.04, 1.0); let bent = gtaoDecodeOct(bs / max(ws, 1e-4)); let ac = max(params.ambientColor.rgb, vec3f(0.0)); let ae = min(sc.rgb, ac); let direct = max(sc.rgb - ae, vec3f(0.0)); let directProtection = clamp(params.ambientColor.w, 0.0, 1.0);",
  "let directional = clamp(0.5 + 0.5 * bent, vec3f(0.0), vec3f(1.0)); let alb = clamp(ae * directional, vec3f(0.0), vec3f(0.95)); let mb = gosxGTAOMultiBounce(ao, alb); let NoV = clamp(centerBent.z, 0.0, 1.0); let rough = select(1.0, nr.a, params.ambientColor.w > 1.5); let specAO = clamp(pow(NoV + ao, exp2(-16.0 * rough - 1.0)) - 1.0 + ao, 0.0, 1.0); let specProtect = min(1.0, specAO / max(ao, 0.04)); let occludedAmbient = mix(ae, ae * mb, clamp(params.settings.w, 0.0, 1.0) * directProtection); return vec4f(direct + occludedAmbient * specProtect, sc.a); }",
].join("\n");

function wgpuPostCachedBG(c: any, k: string, dev: any, l: any, res: any[]) {
  const e = c[k];
  if (e && e.l === l && e.r.length === res.length && e.r.every((v: any, i: number) => v === res[i] || (v?.buffer && v.buffer === res[i]?.buffer))) return e.g;
  return (c[k] = { l, r: res, g: dev.createBindGroup({ layout: l, entries: res.map((resource, binding) => ({ binding, resource })) }) }).g;
}

function wgpuCreateGTAO(resources: () => any, helpers?: any) {
  let h = helpers || {}, cf = h.wgpuCreateValidatedPipeline || (typeof wgpuCreateValidatedPipeline === "function" ? wgpuCreateValidatedPipeline : null);
  const rf = h.wgpuRequirePipeline || (typeof wgpuRequirePipeline === "function" ? wgpuRequirePipeline : null);
  const createPipe = (kind: "render" | "compute", desc: any) => cf ? cf(resources().device, kind, desc) : resources().device.createRenderPipeline(desc);
  const reqPipe = (p: any) => rf ? rf(p) : p;
  let ip: any = null, il: any = null, tp: any = null, tl: any = null, dp: any = null, dl: any = null, pb: any = null, tb: any = null, db: any = null, bgs: any = {};
  let at: any = null, av: any = null, ht: any[] = [], hv: any[] = [], hi = 0, fn: any = null, fnv: any = null, ls: any = null;
  let aw = 0, ah = 0, fc = 0, disposed = false, dFmt = "", historyValid = false;
  const previousProj = new Float32Array(16), previousView = new Float32Array(16);
  const invView = new Float32Array(16), inverseWork = new Float32Array(16);
  const previousVP = new Float32Array(16), reproject = new Float32Array(16);
  const defaultProjection = new Float32Array(16);
  const identity = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  const invProj = new Float32Array(16), temporalFloats = new Float32Array(36), paramFloats = new Float32Array(60), denoiseFloats = new Float32Array(8);

  function ensurePipes(device: any, fmt: string) {
    if (!ls) ls = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    if (!fn) {
      fn = device.createTexture({ label: "gosx-gtao-fb-nr", size: [1, 1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
      fnv = fn.createView();
    }
    const F = GPUShaderStage.FRAGMENT;
    const bgl = (label: string, t: string[]) => device.createBindGroupLayout({ label, entries: t.map((k, binding) => ({ binding, visibility: F, ...(k === "u" ? { buffer: { type: "uniform" } } : k === "s" ? { sampler: {} } : { texture: { sampleType: k } }) })) });
    const mk = (label: string, bgl: any, code: string, tfmt: string) => {
      const mod = device.createShaderModule({ label, code: WGSL_GTAO_FULLSCREEN_VERTEX + "\n" + code });
      return createPipe("render", { label, layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }), vertex: { module: mod, entryPoint: "vertexMain" }, fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: tfmt }] }, primitive: { topology: "triangle-list" } });
    };
    if (!il) {
      il = bgl("gosx-gtao-integrate", ["depth", "u", "float"]);
      ip = mk("gosx-gtao-integrate", il, WGSL_POST_GTAO_FRAGMENT, "rgba16float");
      pb = device.createBuffer({ label: "gosx-gtao-params", size: 240, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      tl = bgl("gosx-gtao-temporal", ["float", "float", "s", "u"]);
      tp = mk("gosx-gtao-temporal", tl, WGSL_POST_GTAO_TEMPORAL_FRAGMENT, "rgba16float");
      tb = device.createBuffer({ label: "gosx-gtao-temporal-params", size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    if (!dl || dFmt !== fmt) {
      if (!dl) {
        dl = bgl("gosx-gtao-denoise", ["float", "float", "s", "u", "float"]);
        db = device.createBuffer({ label: "gosx-gtao-denoise-params", size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      }
      dp = mk("gosx-gtao-denoise", dl, WGSL_POST_GTAO_DENOISE_FRAGMENT, fmt);
      dFmt = fmt;
    }
  }
  function ensureTargets(device: any, w: number, h: number) {
    if (at && aw === w && ah === h) return;
    if (at) at.destroy();
    for (const t of ht) t.destroy();
    at = device.createTexture({ label: "gosx-gtao-raw", size: [w, h, 1], format: "rgba16float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    av = at.createView(); ht = [0, 1].map((i) => device.createTexture({ label: `gosx-gtao-history-${i}`, size: [w, h, 1], format: "rgba16float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }));
    hv = ht.map((t) => t.createView()); hi = 0; historyValid = false; aw = w; ah = h; bgs = {};
  }

  return {
    prepare: function(outputFormat: string = "rgba16float") {
      if (!disposed) ensurePipes(resources().device, outputFormat);
    },
    aoView: function() { return av; },
    apply: function(encoder: any, inputView: any, outputView: any, depthView: any, effect: any, camera: any, opts: any) {
      if (disposed || !encoder || !inputView || !outputView || !depthView) return false;
      const w = Math.max(1, opts?.width | 0 || 1), h = Math.max(1, opts?.height | 0 || 1);
      const outputFormat = opts?.outputFormat || "rgba16float", device = resources().device;
      ensurePipes(device, outputFormat); ensureTargets(device, w, h);
      fc = (fc + 1) & 1023;
      const proj = opts?.projMatrix?.length >= 16 ? opts.projMatrix : wgpuGTAODefaultProjection(camera, w / Math.max(1, h), defaultProjection);
      wgpuGTAOInvertMat4(proj, invProj, inverseWork);
      const vm = opts?.viewMatrix?.length >= 16 ? opts.viewMatrix : identity;
      wgpuGTAOPackIntegrateParams(paramFloats, invProj, proj, vm, { effect, camera, w, h, fc, hasNR: Boolean(opts?.normalRoughnessView) });
      device.queue.writeBuffer(pb, 0, paramFloats);
      wgpuGTAOInvertMat4(vm, invView, inverseWork);
      wgpuGTAOMulMat4(historyValid ? previousProj : proj, historyValid ? previousView : vm, previousVP);
      const prevVP = wgpuGTAOMulMat4(previousVP, invView, reproject);
      temporalFloats.set(invProj, 0); temporalFloats.set(prevVP, 16);
      wgpuGTAOPackTemporalParams(temporalFloats, opts, historyValid);
      device.queue.writeBuffer(tb, 0, temporalFloats);
      for (let i = 0; i < 16; i++) { previousProj[i] = proj[i]!; previousView[i] = vm[i]!; }
      historyValid = true;

      wgpuGTAOPackDenoiseParams(denoiseFloats, effect, opts, w, h);
      device.queue.writeBuffer(db, 0, denoiseFloats);
      const nr = opts?.normalRoughnessView || fnv;
      const historyOut = 1 - hi;
      const ibg = wgpuPostCachedBG(bgs, "i", device, il, [depthView, { buffer: pb }, nr]);
      const tbg = wgpuPostCachedBG(bgs, "t", device, tl, [av, hv[hi], ls, { buffer: tb }]);
      const dbg = wgpuPostCachedBG(bgs, "d", device, dl, [hv[historyOut], inputView, ls, { buffer: db }, nr]);
      const runPass = (label: string, pipe: any, bg: any, view: any) => {
        const ready = reqPipe(pipe); // may throw, which an open pass would not survive
        const pass = encoder.beginRenderPass({ label, colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }] });
        pass.setPipeline(ready); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
      };
      runPass("gosx-gtao-integrate", ip, ibg, av);
      runPass("gosx-gtao-temporal", tp, tbg, hv[historyOut]);
      hi = historyOut;
      runPass("gosx-gtao-denoise", dp, dbg, outputView);
      return true;
    },
    dispose: function() {
      disposed = true;
      for (const r of [at, ...ht, fn, pb, tb, db]) r?.destroy?.();
      at = av = fn = fnv = pb = tb = db = ip = tp = dp = null; ht = []; hv = []; bgs = {}; historyValid = false;
    },
  };
}

function wgpuGTAOPackIntegrateParams(paramFloats: Float32Array, invProj: Float32Array, proj: ArrayLike<number>, vm: ArrayLike<number>, cfg: { effect: any; camera: any; w: number; h: number; fc: number; hasNR: boolean }): void {
  const sn = sceneNumber;
  paramFloats.set(invProj, 0);
  for (let i = 0; i < 16; i++) { paramFloats[16 + i] = proj[i]!; paramFloats[32 + i] = vm[i]!; }
  paramFloats[48] = sn(cfg.effect?.radius, 4.0); paramFloats[49] = sn(cfg.effect?.intensity, 0.55);
  paramFloats[50] = sn(cfg.effect?.bias, 0.01); paramFloats[51] = sn(cfg.effect?.falloff, 1.0);
  paramFloats[52] = sn(cfg.effect?.slices, 3); paramFloats[53] = sn(cfg.effect?.steps, 6);
  paramFloats[54] = 1 / cfg.w; paramFloats[55] = 1 / cfg.h;
  paramFloats[56] = Math.max(0.001, sn(cfg.camera?.near, 0.1)); paramFloats[57] = Math.max(1.0, sn(cfg.camera?.far, 1000));
  paramFloats[58] = cfg.fc; paramFloats[59] = cfg.hasNR ? 1.0 : 0.0;
}

function wgpuGTAOPackDenoiseParams(denoiseFloats: Float32Array, effect: any, opts: any, w: number, h: number): void {
  const sn = sceneNumber, env = opts?.environment || {}, defAmb = [0.22, 0.25, 0.30];
  const rgb = typeof env.ambientColor === "string" && env.ambientColor ? sceneColorRGBA(env.ambientColor, [1, 1, 1, 1]) : null;
  // The light model decides whether the mesh shaders read the colour as sRGB.
  const physical = String(env.lightModel || "").trim().toLowerCase() === "physical";
  const ambRgb = rgb ? rgb.map((v: number) => physical ? (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)) : v) : defAmb;
  const ambScale = Math.max(0.05, sn(env.ambientIntensity, 0.35) + sn(env.envIntensity, sn(env.iblIntensity, 0.35)) * 0.5);
  denoiseFloats[0] = 1 / w; denoiseFloats[1] = 1 / h;
  denoiseFloats[2] = sn(effect?.bilateralBlur, 1.0); denoiseFloats[3] = sn(effect?.indirectStrength, 1.0);
  for (let i = 0; i < 3; i++) denoiseFloats[4 + i] = Math.max(0, sn(ambRgb[i], defAmb[i]!)) * ambScale;
  denoiseFloats[7] = opts?.normalRoughnessView ? 2.0 : 1.0;
}

function wgpuGTAOPackTemporalParams(temporalFloats: Float32Array, opts: any, historyValid: boolean): void {
  temporalFloats[32] = historyValid ? 1 : 0;
  temporalFloats[33] = sceneNumber(opts?.temporalBlend, 0.88);
  temporalFloats[34] = sceneNumber(opts?.temporalClamp, 0.08);
  temporalFloats[35] = sceneNumber(opts?.temporalDepthThreshold, 0.025);
}

function wgpuGTAOMulMat4(a: ArrayLike<number>, b: ArrayLike<number>, out: Float32Array): Float32Array {
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    out[c * 4 + r] = a[r]! * b[c * 4]! + a[4 + r]! * b[c * 4 + 1]! + a[8 + r]! * b[c * 4 + 2]! + a[12 + r]! * b[c * 4 + 3]!;
  }
  return out;
}

function wgpuGTAOInvertMat4(m: ArrayLike<number>, out: Float32Array, a: Float32Array): boolean {
  for (let i = 0; i < 16; i++) a[i] = m[i]!;
  out.fill(0); for (let i = 0; i < 4; i++) out[i * 5] = 1;
  for (let i = 0; i < 4; i++) {
    let p = i; for (let r = i + 1; r < 4; r++) if (Math.abs(a[r * 4 + i]!) > Math.abs(a[p * 4 + i]!)) p = r;
    const d = a[p * 4 + i]!; if (!d) { for (let j = 0; j < 16; j++) out[j] = m[j]!; return false; }
    for (let c = 0; c < 4; c++) { let t = a[i * 4 + c]!; a[i * 4 + c] = a[p * 4 + c]! / d; if (p !== i) a[p * 4 + c] = t; t = out[i * 4 + c]!; out[i * 4 + c] = out[p * 4 + c]! / d; if (p !== i) out[p * 4 + c] = t; }
    for (let r = 0; r < 4; r++) if (r !== i) { const f = a[r * 4 + i]!; for (let c = 0; c < 4; c++) { a[r * 4 + c] -= f * a[i * 4 + c]!; out[r * 4 + c] -= f * out[i * 4 + c]!; } }
  }
  return true;
}
function wgpuGTAODefaultProjection(camera: any, aspect: number, out: Float32Array): Float32Array {
  const fov = (sceneNumber(camera?.fov, 60) * Math.PI) / 180;
  const near = Math.max(0.01, sceneNumber(camera?.near, 0.1));
  const far = Math.max(near + 1, sceneNumber(camera?.far, 1000));
  const f = 1 / Math.tan(fov * 0.5), nf = 1 / (near - far);
  out[0] = f / Math.max(0.01, aspect); out[5] = f; out[10] = far * nf;
  out[11] = -1; out[14] = far * near * nf;
  return out;
}
