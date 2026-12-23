// GTAO on WebGPU (scene.GTAO), registered on window.__gosx_scene3d_gtao_api.webgpu.
//
// The renderer owns the depth pass (it reuses the shadow casters' pipelines and
// buffers, with the camera's unjittered matrix; see renderShadowPass in
// webgpu-passes.ts). This file holds what the frame does with that depth:
//
//   depth (half resolution, depth24plus)
//     -> gtao pass   -> raw   (rg16float: R occlusion, G view depth)
//     -> blur pass   -> blurred (rg16float, the same two channels)
//     -> the main pass reads it in the equirect environment slot (binding 13).
//
// That slot is free whenever screen occlusion runs: it needs an image light, and
// an image light clears the equirect environment (syncEnvironmentMap), so the
// texture type already matches and no second bind group layout is needed. The
// irradiance cube stays bound and diffuse image light reads it as before.
//
// wgsl.helpers is spliced into the PBR fragment by wgpuScreenAOSource (in
// webgpu-passes.ts, which holds the edit literals the bundler needs to see): the
// occlusion read and the two visibility terms. A scene without GTAO keeps its
// shader text as it was.
(() => {
  const api = (window as any).__gosx_scene3d_gtao_api;
  if (!api || api.webgpu) return;

  // ---- The GTAO pass: the WGSL form of referenceVisibility in gtao.ts. ----
  const GTAO_WGSL = `
struct Params {
  proj: vec4f,   // P[0], P[5], P[10], P[14] of the unjittered projection (WebGPU depth range)
  dims: vec4f,   // width, height, 1 / width, 1 / height of this target
  cfg: vec4f,    // radius, intensity, far, unused
  counts: vec4u, // slices, steps, frame, unused
};
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var depthTex: texture_depth_2d;

fn viewDepth(ndc: f32) -> f32 { return p.proj.w / (ndc + p.proj.z); }
fn invDepthAt(c: vec2i) -> f32 {
  let q = clamp(c, vec2i(0), vec2i(i32(p.dims.x) - 1, i32(p.dims.y) - 1));
  return 1.0 / viewDepth(textureLoad(depthTex, q, 0));
}
fn viewPos(pix: vec2f, d: f32) -> vec3f {
  let ndc = vec2f((pix.x + 0.5) * p.dims.z * 2.0 - 1.0, 1.0 - (pix.y + 0.5) * p.dims.w * 2.0);
  return vec3f(ndc.x * d / p.proj.x, ndc.y * d / p.proj.y, -d);
}
fn posAt(c: vec2i) -> vec3f {
  let q = clamp(c, vec2i(0), vec2i(i32(p.dims.x) - 1, i32(p.dims.y) - 1));
  return viewPos(vec2f(q), viewDepth(textureLoad(depthTex, q, 0)));
}
// A sample between pixels: the reciprocal depth is linear in screen space on any plane, and the position is on the camera
// ray through the exact point, so a sample stays in its slice plane.
fn samplePos(pix: vec2f) -> vec3f {
  let c = clamp(pix, vec2f(0.0), p.dims.xy - vec2f(1.0));
  let f = floor(c);
  let t = c - f;
  let i = vec2i(f);
  let a = mix(invDepthAt(i), invDepthAt(i + vec2i(1, 0)), t.x);
  let b = mix(invDepthAt(i + vec2i(0, 1)), invDepthAt(i + vec2i(1, 1)), t.x);
  return viewPos(c, 1.0 / mix(a, b, t.y));
}
fn toPixel(q: vec3f) -> vec2f {
  let nx = (q.x / -q.z) * p.proj.x;
  let ny = (q.y / -q.z) * p.proj.y;
  return vec2f((nx + 1.0) * 0.5 * p.dims.x - 0.5, (1.0 - ny) * 0.5 * p.dims.y - 0.5);
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(q * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) frag: vec4f) -> @location(0) vec2f {
  let pix = vec2i(frag.xy);
  let centre = viewDepth(textureLoad(depthTex, pix, 0));
  if (centre >= p.cfg.z) { return vec2f(1.0, centre); }
  let P = viewPos(vec2f(pix), centre);
  // The normal comes from the neighbour whose depth differs less on each axis, so an edge does not bend it.
  let A = posAt(pix + vec2i(1, 0));
  let B = posAt(pix - vec2i(1, 0));
  let dx = select(P - B, A - P, abs(A.z - P.z) < abs(B.z - P.z));
  let C = posAt(pix + vec2i(0, -1));
  let E = posAt(pix - vec2i(0, -1));
  let dy = select(P - E, C - P, abs(C.z - P.z) < abs(E.z - P.z));
  var N = normalize(cross(dx, dy));
  let V = normalize(-P);
  if (dot(N, V) < 0.0) { N = -N; }
  let slices = i32(p.counts.x);
  let steps = i32(p.counts.y);
  let radius = p.cfg.x;
  let radiusPx = radius * (p.dims.y * 0.5) * p.proj.y / abs(centre);
  let falloffRange = 0.615 * radius;
  let falloffFrom = radius * (1.0 - 0.615);
  // One noise value per pixel and frame turns the slices and slides where the steps start, so the gaps in the search
  // move every frame and the temporal filter averages them out.
  let ign = fract(52.9829189 * fract(dot(frag.xy, vec2f(0.06711056, 0.00583715))));
  let noise = fract(ign + 0.7548776662 * f32(p.counts.z % 8u));
  let jitter = fract(noise * 5.83);
  let up = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(V.y) > 0.99);
  let e1 = normalize(cross(V, up));
  let e2 = cross(V, e1);
  let p0 = toPixel(P);
  var total = 0.0;
  for (var s = 0; s < slices; s++) {
    let phi = (f32(s) + 0.5 + noise) / f32(slices) * 3.14159265359;
    let D = cos(phi) * e1 + sin(phi) * e2;
    let eps = 1e-3 * centre;
    let dp = toPixel(P + eps * D) - p0;
    let sdir = dp / max(length(dp), 1e-6);
    let axis = cross(D, V);
    let na = dot(N, axis);
    let projected = N - na * axis;
    let projectedLength = length(projected);
    if (projectedLength < 1e-6) { total += 1.0; continue; }
    let sgn = select(1.0, -1.0, dot(D, projected) < 0.0);
    let cosN = clamp(dot(projected, V) / projectedLength, -1.0, 1.0);
    let n = sgn * acos(cosN);
    var low = vec2f(cos(n + 1.57079632679), cos(n - 1.57079632679));
    var best = vec2f(-1.0, -1.0);
    for (var side = 0; side < 2; side++) {
      let dir = select(-1.0, 1.0, side == 0);
      var b = -1.0;
      for (var t = 1; t <= steps; t++) {
        let u = (f32(t) - 1.0 + jitter) / f32(steps);
        let offset = max(1.0, u * u * radiusPx);
        let S = samplePos(p0 + dir * sdir * offset);
        let delta = S - P;
        let dist = length(delta);
        if (dist < 1e-6) { continue; }
        var shc = dot(delta, V) / dist;
        let weight = clamp((dist - falloffFrom) / -falloffRange + 1.0, 0.0, 1.0);
        let lc = select(low.y, low.x, side == 0);
        shc = mix(lc, shc, weight);
        b = max(b, shc);
      }
      if (side == 0) { best.x = b; } else { best.y = b; }
    }
    var h0 = -acos(clamp(best.y, -1.0, 1.0));
    var h1 = acos(clamp(best.x, -1.0, 1.0));
    h0 = n + clamp(h0 - n, -1.57079632679, 1.57079632679);
    h1 = n + clamp(h1 - n, -1.57079632679, 1.57079632679);
    let sinN = sin(n);
    let arc0 = (cosN + 2.0 * h0 * sinN - cos(2.0 * h0 - n)) * 0.25;
    let arc1 = (cosN + 2.0 * h1 * sinN - cos(2.0 * h1 - n)) * 0.25;
    total += projectedLength * (arc0 + arc1);
  }
  let visibility = clamp(total / f32(slices), 0.0, 1.0);
  return vec2f(mix(1.0, visibility, p.cfg.y), centre);
}
`;

  // ---- One depth-aware blur: each texel takes the 4 x 4 texels at -1..+2 around it. ----
  // The window is not centred on the texel, so a blurred texel stands for the point half a texel right and down of its
  // own centre; the main pass's lookup accounts for it.
  const BLUR_WGSL = `
struct Params {
  proj: vec4f,
  dims: vec4f,
  cfg: vec4f,
  counts: vec4u,
};
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var rawTex: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(q * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) frag: vec4f) -> @location(0) vec2f {
  let c = vec2i(frag.xy);
  let centre = textureLoad(rawTex, c, 0);
  let hi = vec2i(i32(p.dims.x) - 1, i32(p.dims.y) - 1);
  var sum = 0.0;
  var weights = 0.0;
  for (var y = -1; y <= 2; y++) {
    for (var x = -1; x <= 2; x++) {
      let v = textureLoad(rawTex, clamp(c + vec2i(x, y), vec2i(0), hi), 0);
      let w = max(0.0, 1.0 - abs(v.y - centre.y) / (0.04 * centre.y + 0.001));
      sum += v.x * w;
      weights += w;
    }
  }
  return vec2f(sum / max(weights, 0.0001), centre.y);
}
`;

  // ---- What the PBR fragment gains. ----
  const FRAGMENT_HELPERS = `
fn gosxScreenAOSample(frag: vec2f, worldPos: vec3f) -> f32 {
    if (env.screenAO <= 0.0 || env.hasIBL == 0u) { return 1.0; }
    let viewZ = -(frame.viewMatrix * vec4f(worldPos, 1.0)).z;
    let dims = vec2i(textureDimensions(envMapTex));
    let hi = dims - vec2i(1);
    let j = frag * 0.5 - vec2f(0.75);
    let base = vec2i(floor(j));
    let t = j - floor(j);
    var sum = 0.0;
    var weights = 0.0;
    var dsum = 0.0;
    for (var k = 0; k < 4; k++) {
        let o = vec2i(k & 1, k >> 1);
        let v = textureLoad(envMapTex, clamp(base + o, vec2i(0), hi), 0).rg;
        dsum += v.y;
        let bw = select(1.0 - t.x, t.x, o.x == 1) * select(1.0 - t.y, t.y, o.y == 1);
        let dw = max(0.0, 1.0 - abs(v.y - viewZ) / (0.05 * viewZ + 0.001));
        sum += v.x * bw * dw;
        weights += bw * dw;
    }
    if (env.screenAO > 1.5 && env.screenAO < 2.5) { return clamp(dsum * 0.025, 0.0, 1.0); }
    if (env.screenAO > 3.5) { return clamp(abs(dsum * 0.25 - viewZ) * 2.0, 0.0, 1.0); }
    if (env.screenAO > 2.5) { return clamp(1.0 - (1.0 - textureLoad(envMapTex, clamp(vec2i(frag * 0.5), vec2i(0), hi), 0).r) * 4.0, 0.0, 1.0); }
    if (weights < 0.0001) { return textureLoad(envMapTex, clamp(vec2i(frag * 0.5), vec2i(0), hi), 0).r; }
    return sum / weights;
}
fn gosxAmbientVisibility(ao: f32, albedo: vec3f) -> vec3f {
    let a = 2.0404 * albedo - vec3f(0.3324);
    let b = -4.7951 * albedo + vec3f(0.6417);
    let c = 2.7552 * albedo + vec3f(0.6903);
    return min(vec3f(1.0), max(vec3f(ao), ((vec3f(ao) * a + b) * ao + c) * ao));
}
fn gosxSpecularVisibility(NoV: f32, ao: f32, roughness: f32) -> f32 {
    return clamp(pow(NoV + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao, 0.0, 1.0);
}
`;

  // ---- The per-renderer resources and the frame. ----
  function create(device: any): any {
    const usage = (GPUTextureUsage as any).RENDER_ATTACHMENT | (GPUTextureUsage as any).TEXTURE_BINDING | ((window as any).__gosx_gtao_debug_readback ? (GPUTextureUsage as any).COPY_SRC : 0);
    const state: any = { device, width: 0, height: 0, depth: null, raw: null, blurred: null, frame: 0, pipelines: null, uniform: null };
    state.uniform = device.createBuffer({ size: 64, usage: (GPUBufferUsage as any).UNIFORM | (GPUBufferUsage as any).COPY_DST });
    state.data = new ArrayBuffer(64);
    state.f = new Float32Array(state.data);
    state.u = new Uint32Array(state.data);
    state.ensure = (width: number, height: number) => {
      if (state.depth && state.width === width && state.height === height) return;
      for (const key of ["depth", "raw", "blurred"]) if (state[key]) state[key].texture.destroy();
      const make = (format: string) => { const texture = device.createTexture({ size: [width, height], format, usage }); return { texture, view: texture.createView() }; };
      state.depth = make("depth24plus");
      state.raw = make("rg16float");
      state.blurred = make("rg16float");
      state.width = width; state.height = height;
      state.groups = null;
    };
    state.pipeline = (code: string, label: string) => device.createRenderPipeline({
      label, layout: "auto",
      vertex: { module: device.createShaderModule({ label, code }), entryPoint: "vs" },
      fragment: { module: device.createShaderModule({ label: label + "-fs", code }), entryPoint: "fs", targets: [{ format: "rg16float" }] },
      primitive: { topology: "triangle-list" },
    });
    state.dispose = () => {
      for (const key of ["depth", "raw", "blurred"]) if (state[key]) state[key].texture.destroy();
      state.depth = state.raw = state.blurred = null;
      if (state.uniform) state.uniform.destroy();
      state.uniform = null; state.pipelines = null; state.groups = null;
    };
    return state;
  }

  // prepare sizes the half-resolution targets, publishes the occlusion view the
  // frame bind group reads, and says whether screen occlusion can run for this
  // camera. It records the strength the environment uniform carries.
  function prepare(device: any, uniformState: any, effect: any, args: any): boolean {
    const projection = args && args.projection;
    // A perspective projection has -1 in element 11; an orthographic one has 0 there and 1 in element 15.
    if (!projection || projection[11] !== -1 || !(args.width > 0) || !(args.height > 0)) { uniformState.screenAORequest = null; uniformState.screenAOView = null; return false; }
    const state = uniformState.gtaoState || (uniformState.gtaoState = create(device));
    state.ensure(Math.max(1, Math.ceil(args.width / 2)), Math.max(1, Math.ceil(args.height / 2)));
    state.settings = api.settings(effect);
    uniformState.screenAORequest = { strength: (window as any).__gosx_gtao_debug_depth ? (window as any).__gosx_gtao_debug_depth : 1 };
    uniformState.screenAOView = (window as any).__gosx_gtao_debug_raw ? state.raw.view : state.blurred.view;
    return true;
  }

  // encode draws the depth pass through the renderer's callback and runs the two
  // fullscreen passes. It runs only when the frame bound an image light.
  function encode(device: any, encoder: any, uniformState: any, args: any): boolean {
    const state = uniformState.gtaoState;
    if (state && state.readback && state.readbackBusy && !state.readback.mapping) {
      const rb = state.readback; rb.mapping = true;
      rb.buffer.mapAsync((GPUMapMode as any).READ).then(() => {
        const raw = new Uint16Array(rb.buffer.getMappedRange()), half = (v: number) => { const s = v & 0x8000 ? -1 : 1, e = (v >> 10) & 31, f = v & 1023; return e === 0 ? s * Math.pow(2, -14) * (f / 1024) : e === 31 ? NaN : s * Math.pow(2, e - 15) * (1 + f / 1024); };
        const out = new Float32Array(rb.width * rb.height * 2);
        for (let y = 0; y < rb.height; y++) for (let x = 0; x < rb.width; x++) { out[(y * rb.width + x) * 2] = half(raw[y * (rb.row / 2) + x * 2]); out[(y * rb.width + x) * 2 + 1] = half(raw[y * (rb.row / 2) + x * 2 + 1]); }
        api.stats.rawAO = { width: rb.width, height: rb.height, data: out };
        rb.buffer.unmap(); rb.buffer.destroy(); state.readbackBusy = false; state.readback = null;
      }).catch(() => { state.readbackBusy = false; state.readback = null; });
    }
    if (!state || !state.depth || typeof args.drawDepth !== "function") return false;
    if (!state.pipelines) {
      state.pipelines = { gtao: state.pipeline(GTAO_WGSL, "gtao"), blur: state.pipeline(BLUR_WGSL, "gtao-blur") };
    }
    const settings = state.settings, projection = args.projection, f = state.f, u = state.u;
    f[0] = projection[0]; f[1] = projection[5]; f[2] = projection[10]; f[3] = projection[14];
    f[4] = state.width; f[5] = state.height; f[6] = 1 / state.width; f[7] = 1 / state.height;
    f[8] = settings.radius; f[9] = settings.intensity; f[10] = (args.far > 0 ? args.far : 1000) * 0.999; f[11] = 0;
    u[12] = settings.slices; u[13] = settings.steps; u[14] = state.frame++ >>> 0; u[15] = 0;
    api.stats.last = { proj: [f[0], f[1], f[2], f[3]], dims: [f[4], f[5]], radius: f[8], intensity: f[9], far: f[10], slices: u[12], steps: u[13], frame: u[14] };
    device.queue.writeBuffer(state.uniform, 0, state.data);
    args.drawDepth(state.depth.view);
    if (!state.groups) {
      state.groups = {
        gtao: device.createBindGroup({ layout: state.pipelines.gtao.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: state.uniform } }, { binding: 1, resource: state.depth.view }] }),
        blur: device.createBindGroup({ layout: state.pipelines.blur.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: state.uniform } }, { binding: 1, resource: state.raw.view }] }),
      };
    }
    const run = (pipeline: any, group: any, target: any) => {
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.view, loadOp: "clear", storeOp: "store", clearValue: { r: 1, g: 1, b: 0, a: 0 } }] });
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end();
    };
    run(state.pipelines.gtao, state.groups.gtao, state.raw);
    if ((window as any).__gosx_gtao_debug_readback && !state.readbackBusy) {
      const row = Math.ceil(state.width * 4 / 256) * 256;
      const buffer = device.createBuffer({ size: row * state.height, usage: (GPUBufferUsage as any).COPY_DST | (GPUBufferUsage as any).MAP_READ });
      encoder.copyTextureToBuffer({ texture: state.raw.texture }, { buffer, bytesPerRow: row }, [state.width, state.height]);
      state.readbackBusy = true;
      state.readback = { buffer, row, width: state.width, height: state.height };
    }
    run(state.pipelines.blur, state.groups.blur, state.blurred);
    api.stats.frames++;
    return true;
  }

  function dispose(uniformState: any): void {
    if (uniformState && uniformState.gtaoState) { uniformState.gtaoState.dispose(); uniformState.gtaoState = null; }
    if (uniformState) { uniformState.screenAORequest = null; uniformState.screenAOView = null; uniformState.screenAOLive = false; }
  }

  api.webgpu = { prepare, encode, dispose, wgsl: { gtao: GTAO_WGSL, blur: BLUR_WGSL, helpers: FRAGMENT_HELPERS } };
})();
