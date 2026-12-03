// Horizon-Based Ground-Truth Ambient Occlusion (Jimenez et al. 2016) for WebGPU.
// Designed for the lazy bootstrap-feature-scene3d-postfx-webgpu.js chunk.
//
// Pipeline:
//   1. Multi-slice horizon integration in view space (WGSL_POST_GTAO_FRAGMENT)
//   2. Depth-aware bilateral spatial denoise (WGSL_POST_GTAO_DENOISE_FRAGMENT)
//   3. Indirect-only ambient attenuation composite (WGSL_POST_GTAO_COMPOSITE_FRAGMENT)

const WGSL_GTAO_FULLSCREEN_VERTEX = [
  "struct GTAOVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };",
  "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> GTAOVertexOut {",
  "    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));",
  "    var out: GTAOVertexOut;",
  "    out.position = vec4f(p[i], 0.0, 1.0);",
  "    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);",
  "    return out;",
  "}",
].join("\n");

const WGSL_POST_GTAO_FRAGMENT = [
  "struct GTAOParams {",
  "    invProj: mat4x4f,",
  "    proj: mat4x4f,",
  "    settings0: vec4f,", // x: radiusPx, y: intensity, z: bias, w: falloff
  "    settings1: vec4f,", // x: slices, y: steps, z: texelX, w: texelY
  "    settings2: vec4f,", // x: near, y: far, z: indirectStrength, w: frameIndex
  "};",
  "@group(0) @binding(0) var depthTex: texture_depth_2d;",
  "@group(0) @binding(1) var<uniform> params: GTAOParams;",
  "const GTAO_PI: f32 = 3.14159265;",
  "const GTAO_HALF_PI: f32 = 1.57079633;",
  "",
  "fn gtaoDepthAt(px: vec2i, dims: vec2i) -> f32 {",
  "    let c = clamp(px, vec2i(0), dims - vec2i(1));",
  "    return textureLoad(depthTex, c, 0);",
  "}",
  "",
  "fn gtaoViewPos(uv: vec2f, depth: f32) -> vec3f {",
  "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
  "    let vp = params.invProj * ndc;",
  "    return vp.xyz / max(abs(vp.w), 1e-6) * sign(vp.w);",
  "}",
  "",
  "fn gtaoViewNormal(uv: vec2f, px: vec2i, dims: vec2i, p: vec3f) -> vec3f {",
  "    let t = params.settings1.zw;",
  "    let dl = gtaoDepthAt(px + vec2i(-1, 0), dims);",
  "    let dr = gtaoDepthAt(px + vec2i(1, 0), dims);",
  "    let dt = gtaoDepthAt(px + vec2i(0, -1), dims);",
  "    let db = gtaoDepthAt(px + vec2i(0, 1), dims);",
  "    let pl = gtaoViewPos(uv - vec2f(t.x, 0.0), dl);",
  "    let pr = gtaoViewPos(uv + vec2f(t.x, 0.0), dr);",
  "    let pt = gtaoViewPos(uv + vec2f(0.0, t.y), dt);",
  "    let pb = gtaoViewPos(uv - vec2f(0.0, t.y), db);",
  "    let dx = select(p - pl, pr - p, abs(pr.z - p.z) < abs(p.z - pl.z));",
  "    let dy = select(p - pb, pt - p, abs(pt.z - p.z) < abs(p.z - pb.z));",
  "    let n = cross(dx, dy);",
  "    let len = length(n);",
  "    if (len < 1e-6) { return vec3f(0.0, 0.0, 1.0); }",
  "    var nn = n / len;",
  "    let viewRay = select(p, vec3f(0.0, 0.0, -1.0), params.proj[2][3] == 0.0);",
  "    if (dot(nn, viewRay) > 0.0) { nn = -nn; }",
  "    return nn;",
  "}",
  "",
  "fn gtaoIGN(px: vec2f, frame: f32) -> f32 {",
  "    let p = px + vec2f(5.588238 * frame, 5.588238 * frame);",
  "    return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));",
  "}",
  "",
  "fn gtaoIntegrateArc(h: f32, n: f32) -> f32 {",
  "    return 0.25 * (-cos(2.0 * h - n) + cos(n) + 2.0 * h * sin(n));",
  "}",
  "",
  "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let dims = vec2i(textureDimensions(depthTex));",
  "    let px = clamp(vec2i(pos.xy), vec2i(0), dims - vec2i(1));",
  "    let centerDepth = gtaoDepthAt(px, dims);",
  "    if (centerDepth >= 0.99999) { return vec4f(1.0, 1.0, 0.0, 1.0); }",
  "    let viewPos = gtaoViewPos(uv, centerDepth);",
  "    let viewNormal = gtaoViewNormal(uv, px, dims, viewPos);",
  "    let V = normalize(-viewPos);",
  "    let slices = i32(clamp(params.settings1.x, 1.0, 8.0));",
  "    let steps = i32(clamp(params.settings1.y, 2.0, 12.0));",
  "    let radiusPx = clamp(params.settings0.x, 1.0, 64.0);",
  "    let falloff = max(params.settings0.w, 0.05);",
  "    let bias = max(params.settings0.z, 0.0001);",
  "    let screenRadius = clamp(radiusPx * 4.0, 4.0, 96.0);",
  "    let viewRadius = max(0.15, abs(viewPos.z) * screenRadius * params.settings1.w / max(abs(params.proj[1][1]), 0.1));",
  "    let phi0 = gtaoIGN(pos.xy, params.settings2.w) * GTAO_PI;",
  "    let stepJitter = gtaoIGN(pos.xy + vec2f(17.0, 31.0), params.settings2.w);",
  "    var visibilitySum = 0.0;",
  "    for (var s = 0; s < slices; s = s + 1) {",
  "        let phi = phi0 + (f32(s) / f32(slices)) * GTAO_PI;",
  "        let omega = vec2f(cos(phi), sin(phi));",
  "        let dirVec = vec3f(omega.x, -omega.y, 0.0);",
  "        let axisRaw = cross(dirVec, V);",
  "        let axisLen = length(axisRaw);",
  "        let axisVec = select(vec3f(0.0, 1.0, 0.0), axisRaw / max(axisLen, 1e-5), axisLen > 1e-5);",
  "        let orthoDir = cross(V, axisVec);",
  "        let projNorm = viewNormal - axisVec * dot(viewNormal, axisVec);",
  "        let projLen = length(projNorm);",
  "        let cosNorm = clamp(dot(projNorm, V) / max(projLen, 1e-5), -1.0, 1.0);",
  "        let nAngle = sign(dot(projNorm, orthoDir)) * acos(cosNorm);",
  "        var maxCos1 = cos(clamp(nAngle - GTAO_HALF_PI, -GTAO_HALF_PI, 0.0));",
  "        var maxCos2 = cos(clamp(nAngle + GTAO_HALF_PI, 0.0, GTAO_HALF_PI));",
  "        for (var k = 0; k < steps; k = k + 1) {",
  "            let t = (f32(k) + 0.15 + stepJitter * 0.7) / f32(steps);",
  "            let sampleOffset = omega * (t * t * screenRadius) * params.settings1.zw;",
  "            let uv1 = uv + sampleOffset;",
  "            if (all(uv1 >= vec2f(0.0)) && all(uv1 <= vec2f(1.0))) {",
  "                let px1 = clamp(vec2i(uv1 * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "                let d1 = gtaoDepthAt(px1, dims);",
  "                if (d1 < 0.99999) {",
  "                    let delta1 = gtaoViewPos(uv1, d1) - viewPos;",
  "                    let dist1 = length(delta1);",
  "                    let fw1 = clamp(1.0 - (dist1 / (viewRadius * falloff)), 0.0, 1.0);",
  "                    let sh1 = dot(delta1 / max(dist1, 1e-5), V) - bias;",
  "                    maxCos1 = max(maxCos1, mix(maxCos1, sh1, fw1));",
  "                }",
  "            }",
  "            let uv2 = uv - sampleOffset;",
  "            if (all(uv2 >= vec2f(0.0)) && all(uv2 <= vec2f(1.0))) {",
  "                let px2 = clamp(vec2i(uv2 * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "                let d2 = gtaoDepthAt(px2, dims);",
  "                if (d2 < 0.99999) {",
  "                    let delta2 = gtaoViewPos(uv2, d2) - viewPos;",
  "                    let dist2 = length(delta2);",
  "                    let fw2 = clamp(1.0 - (dist2 / (viewRadius * falloff)), 0.0, 1.0);",
  "                    let sh2 = dot(delta2 / max(dist2, 1e-5), V) - bias;",
  "                    maxCos2 = max(maxCos2, mix(maxCos2, sh2, fw2));",
  "                }",
  "            }",
  "        }",
  "        let h1 = clamp(-acos(clamp(maxCos1, -1.0, 1.0)), nAngle - GTAO_HALF_PI, 0.0);",
  "        let h2 = clamp( acos(clamp(maxCos2, -1.0, 1.0)), 0.0, nAngle + GTAO_HALF_PI);",
  "        let unoccluded = gtaoIntegrateArc(nAngle - GTAO_HALF_PI, nAngle) + gtaoIntegrateArc(nAngle + GTAO_HALF_PI, nAngle);",
  "        let sliceVis = (gtaoIntegrateArc(h1, nAngle) + gtaoIntegrateArc(h2, nAngle)) / max(unoccluded, 1e-4);",
  "        visibilitySum = visibilitySum + clamp(sliceVis, 0.0, 1.0) * projLen;",
  "    }",
  "    let rawAO = clamp(visibilitySum / f32(slices), 0.0, 1.0);",
  "    let ao = clamp(1.0 - (1.0 - rawAO) * clamp(params.settings0.y, 0.0, 2.0), 0.04, 1.0);",
  "    return vec4f(ao, -viewPos.z, 0.0, 1.0);",
  "}",
].join("\n");

const WGSL_POST_GTAO_DENOISE_FRAGMENT = [
  "struct GTAODenoiseParams {",
  "    texelSize: vec2f,",
  "    blurRadius: f32,",
  "    indirectStrength: f32,",
  "};",
  "@group(0) @binding(0) var aoTex: texture_2d<f32>;",
  "@group(0) @binding(1) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(2) var linearSamp: sampler;",
  "@group(0) @binding(3) var<uniform> params: GTAODenoiseParams;",
  "",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let centerAO = textureSampleLevel(aoTex, linearSamp, uv, 0.0);",
  "    let sceneColor = textureSampleLevel(inputTex, linearSamp, uv, 0.0);",
  "    let centerDepth = centerAO.g;",
  "    let blur = clamp(params.blurRadius, 0.0, 2.0);",
  "    var aoSum = centerAO.r;",
  "    var weightSum = 1.0;",
  "    if (blur > 0.01) {",
  "        let stepUV = params.texelSize * blur;",
  "        for (var y = -1; y <= 1; y = y + 1) {",
  "            for (var x = -1; x <= 1; x = x + 1) {",
  "                if (x == 0 && y == 0) { continue; }",
  "                let s = textureSampleLevel(aoTex, linearSamp, clamp(uv + vec2f(f32(x), f32(y)) * stepUV, vec2f(0.0), vec2f(1.0)), 0.0);",
  "                let depthDiff = abs(s.g - centerDepth) / max(centerDepth, 0.25);",
  "                let spatialW = exp(-0.5 * f32(x * x + y * y));",
  "                let depthW = exp(-depthDiff * 24.0);",
  "                let w = spatialW * depthW;",
  "                aoSum = aoSum + s.r * w;",
  "                weightSum = weightSum + w;",
  "            }",
  "        }",
  "    }",
  "    let ao = clamp(aoSum / max(weightSum, 1e-4), 0.04, 1.0);",
  "    // Indirect-only ambient attenuation: strongly attenuate ambient/shadowed",
  "    // radiance while protecting bright direct lighting and specular highlights.",
  "    let luma = dot(sceneColor.rgb, vec3f(0.2126, 0.7152, 0.0722));",
  "    let directProtection = smoothstep(0.35, 1.85, luma) * clamp(params.indirectStrength, 0.0, 1.0);",
  "    let effectiveAO = mix(ao, 1.0, directProtection * 0.78);",
  "    return vec4f(sceneColor.rgb * effectiveAO, sceneColor.a);",
  "}",
].join("\n");

function gtaoCreateHelperFns(helpers: any) {
  return {
    create: (helpers && helpers.wgpuCreateValidatedPipeline) || (typeof wgpuCreateValidatedPipeline === "function" ? wgpuCreateValidatedPipeline : null),
    require: (helpers && helpers.wgpuRequirePipeline) || (typeof wgpuRequirePipeline === "function" ? wgpuRequirePipeline : null),
  };
}

function gtaoEnsurePipelines(state: any, device: any, outputFormat: string, helpers: any) {
  const fns = gtaoCreateHelperFns(helpers);
  const createPipe = (kind: "render" | "compute", desc: any) => fns.create ? fns.create(device, kind, desc) : device.createRenderPipeline(desc);
  if (!state.linearSampler) {
    state.linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  }
  if (!state.integrateLayout) {
    state.integrateLayout = device.createBindGroupLayout({
      label: "gosx-gtao-integrate",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ],
    });
    const mod = device.createShaderModule({ label: "gosx-gtao-integrate", code: WGSL_GTAO_FULLSCREEN_VERTEX + "\n" + WGSL_POST_GTAO_FRAGMENT });
    state.integratePipeline = createPipe("render", {
      label: "gosx-gtao-integrate",
      layout: device.createPipelineLayout({ bindGroupLayouts: [state.integrateLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: "rg16float" }] },
      primitive: { topology: "triangle-list" },
    });
    state.paramBuffer = device.createBuffer({ label: "gosx-gtao-params", size: 176, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }
  if (!state.denoiseLayout || state.denoisePipeline?._format !== outputFormat) {
    if (!state.denoiseLayout) {
      state.denoiseLayout = device.createBindGroupLayout({
        label: "gosx-gtao-denoise",
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        ],
      });
      state.denoiseParamBuffer = device.createBuffer({ label: "gosx-gtao-denoise-params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    const mod = device.createShaderModule({ label: "gosx-gtao-denoise", code: WGSL_GTAO_FULLSCREEN_VERTEX + "\n" + WGSL_POST_GTAO_DENOISE_FRAGMENT });
    state.denoisePipeline = createPipe("render", {
      label: "gosx-gtao-denoise",
      layout: device.createPipelineLayout({ bindGroupLayouts: [state.denoiseLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: outputFormat }] },
      primitive: { topology: "triangle-list" },
    });
    if (state.denoisePipeline) state.denoisePipeline._format = outputFormat;
  }
}

function wgpuCreateGTAO(resources: () => any, helpers?: any) {
  const st: any = {
    integratePipeline: null, integrateLayout: null, denoisePipeline: null, denoiseLayout: null,
    paramBuffer: null, denoiseParamBuffer: null, aoTexture: null, aoView: null,
    linearSampler: null, aoW: 0, aoH: 0, frameCounter: 0, disposed: false,
  };
  const invProj = new Float32Array(16), paramFloats = new Float32Array(44), denoiseFloats = new Float32Array(4);
  const fns = gtaoCreateHelperFns(helpers);
  const requirePipeline = (p: any) => fns.require ? fns.require(p) : p;

  function ensureTargets(device: any, width: number, height: number) {
    if (st.aoTexture && st.aoW === width && st.aoH === height) return;
    if (st.aoTexture) st.aoTexture.destroy();
    st.aoTexture = device.createTexture({
      label: "gosx-gtao-raw",
      size: [width, height, 1],
      format: "rg16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    st.aoView = st.aoTexture.createView();
    st.aoW = width;
    st.aoH = height;
  }

  return {
    prepare: function(outputFormat: string = "rgba16float") {
      if (!st.disposed) gtaoEnsurePipelines(st, resources().device, outputFormat, helpers);
    },
    aoView: function() { return st.aoView; },
    apply: function(encoder: any, inputView: any, outputView: any, depthView: any, effect: any, camera: any, opts: any) {
      if (st.disposed || !encoder || !inputView || !outputView || !depthView) return false;
      const width = Math.max(1, (opts && opts.width) | 0 || 1);
      const height = Math.max(1, (opts && opts.height) | 0 || 1);
      const outputFormat = (opts && opts.outputFormat) || "rgba16float";
      const device = resources().device;
      gtaoEnsurePipelines(st, device, outputFormat, helpers);
      ensureTargets(device, width, height);
      st.frameCounter = (st.frameCounter + 1) & 1023;

      const proj = opts && opts.projMatrix && opts.projMatrix.length >= 16 ? opts.projMatrix : wgpuGTAODefaultProjection(camera, width / Math.max(1, height));
      wgpuGTAOInvertMat4(proj, invProj);
      paramFloats.set(invProj.subarray(0, 16), 0);
      paramFloats.set(proj.subarray(0, 16), 16);
      paramFloats[32] = sceneNumber(effect && effect.radius, 4.0);
      paramFloats[33] = sceneNumber(effect && effect.intensity, 0.55);
      paramFloats[34] = sceneNumber(effect && effect.bias, 0.01);
      paramFloats[35] = sceneNumber(effect && effect.falloff, 1.0);
      paramFloats[36] = sceneNumber(effect && effect.slices, 3);
      paramFloats[37] = sceneNumber(effect && effect.steps, 6);
      paramFloats[38] = 1 / width;
      paramFloats[39] = 1 / height;
      paramFloats[40] = Math.max(0.001, sceneNumber(camera && camera.near, 0.1));
      paramFloats[41] = Math.max(1.0, sceneNumber(camera && camera.far, 1000));
      paramFloats[42] = sceneNumber(effect && effect.indirectStrength, 1.0);
      paramFloats[43] = st.frameCounter;
      device.queue.writeBuffer(st.paramBuffer, 0, paramFloats);

      denoiseFloats[0] = 1 / width;
      denoiseFloats[1] = 1 / height;
      denoiseFloats[2] = sceneNumber(effect && effect.bilateralBlur, 1.0);
      denoiseFloats[3] = sceneNumber(effect && effect.indirectStrength, 1.0);
      device.queue.writeBuffer(st.denoiseParamBuffer, 0, denoiseFloats);

      const integrateBG = device.createBindGroup({
        layout: st.integrateLayout,
        entries: [{ binding: 0, resource: depthView }, { binding: 1, resource: { buffer: st.paramBuffer } }],
      });
      const pass1 = encoder.beginRenderPass({
        label: "gosx-gtao-integrate",
        colorAttachments: [{ view: st.aoView, loadOp: "clear", storeOp: "store", clearValue: { r: 1, g: 1, b: 0, a: 1 } }],
      });
      pass1.setPipeline(requirePipeline(st.integratePipeline));
      pass1.setBindGroup(0, integrateBG);
      pass1.draw(3);
      pass1.end();

      const denoiseBG = device.createBindGroup({
        layout: st.denoiseLayout,
        entries: [{ binding: 0, resource: st.aoView }, { binding: 1, resource: inputView }, { binding: 2, resource: st.linearSampler }, { binding: 3, resource: { buffer: st.denoiseParamBuffer } }],
      });
      const pass2 = encoder.beginRenderPass({
        label: "gosx-gtao-denoise",
        colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      pass2.setPipeline(requirePipeline(st.denoisePipeline));
      pass2.setBindGroup(0, denoiseBG);
      pass2.draw(3);
      pass2.end();
      return true;
    },
    dispose: function() {
      st.disposed = true;
      if (st.aoTexture) { st.aoTexture.destroy(); st.aoTexture = null; st.aoView = null; }
      if (st.paramBuffer) { st.paramBuffer.destroy(); st.paramBuffer = null; }
      if (st.denoiseParamBuffer) { st.denoiseParamBuffer.destroy(); st.denoiseParamBuffer = null; }
      st.integratePipeline = null;
      st.denoisePipeline = null;
    },
  };
}

function wgpuGTAODefaultProjection(camera: any, aspect: number): Float32Array {
  const fov = (sceneNumber(camera && camera.fov, 60) * Math.PI) / 180;
  const near = Math.max(0.01, sceneNumber(camera && camera.near, 0.1));
  const far = Math.max(near + 1, sceneNumber(camera && camera.far, 1000));
  const f = 1 / Math.tan(fov * 0.5);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / Math.max(0.01, aspect), 0, 0, 0,
    0, f, 0, 0,
    0, 0, far * nf, -1,
    0, 0, far * near * nf, 0,
  ]);
}

function wgpuGTAOInvertMat4(m: Float32Array, out: Float32Array): boolean {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) { out.set(m); return false; }
  const invDet = 1 / det;
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * invDet;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * invDet;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * invDet;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * invDet;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * invDet;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * invDet;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * invDet;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * invDet;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * invDet;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * invDet;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * invDet;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * invDet;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * invDet;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * invDet;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * invDet;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * invDet;
  return true;
}
