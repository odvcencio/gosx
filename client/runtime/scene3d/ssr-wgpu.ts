// Ray-Marched Screen-Space Reflections (SSR) for WebGPU.
// Designed for the lazy bootstrap-feature-scene3d-postfx-webgpu.js chunk.
//
// Features:
//   - Hi-Z min-depth pyramid generation (compute mip reduction)
//   - Linear ray march in view space with binary refinement; the pyramid skips empty stretches
//   - Screen-edge fade + roughness cone blur
//   - Automatic IBL fallback (preserves underlying PBR/IBL reflection where ray misses)

const WGSL_SSR_FULLSCREEN_VERTEX = "struct SSRVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };\n@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> SSRVertexOut { let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); return SSRVertexOut(vec4f(p[i], 0.0, 1.0), vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5)); }";

const WGSL_SSR_HIZ_INIT_COMPUTE = [
  "@group(0) @binding(0) var depthTex: texture_depth_2d;",
  "@group(0) @binding(1) var hizOut: texture_storage_2d<r32float, write>;",
  "@compute @workgroup_size(8, 8) fn initHiZ(@builtin(global_invocation_id) gid: vec3u) {",
  "    let dstDims = textureDimensions(hizOut);",
  "    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }",
  "    let srcDims = vec2i(textureDimensions(depthTex));",
  "    let p = clamp(vec2i(gid.xy * vec2u(srcDims) / dstDims), vec2i(0), srcDims - vec2i(1));",
  "    let d = textureLoad(depthTex, p, 0);",
  "    textureStore(hizOut, vec2i(gid.xy), vec4f(d, 0.0, 0.0, 0.0));",
  "}",
].join("\n");

const WGSL_SSR_HIZ_MIP_COMPUTE = [
  "@group(0) @binding(0) var prevMip: texture_2d<f32>;",
  "@group(0) @binding(1) var nextMip: texture_storage_2d<r32float, write>;",
  "@compute @workgroup_size(8, 8) fn mipHiZ(@builtin(global_invocation_id) gid: vec3u) {",
  "    let dstDims = textureDimensions(nextMip);",
  "    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }",
  "    let srcDims = vec2i(textureDimensions(prevMip));",
  "    let dstDimsI = vec2i(dstDims);",
  "    let srcX0 = i32(gid.x * u32(srcDims.x) / u32(dstDimsI.x));",
  "    let srcX1 = i32(((gid.x + 1u) * u32(srcDims.x) + u32(dstDimsI.x) - 1u) / u32(dstDimsI.x));",
  "    let srcY0 = i32(gid.y * u32(srcDims.y) / u32(dstDimsI.y));",
  "    let srcY1 = i32(((gid.y + 1u) * u32(srcDims.y) + u32(dstDimsI.y) - 1u) / u32(dstDimsI.y));",
  "    var m = textureLoad(prevMip, clamp(vec2i(srcX0, srcY0), vec2i(0), srcDims - vec2i(1)), 0).r;",
  "    for (var sy = srcY0; sy < min(srcY1, srcDims.y); sy++) {",
  "        for (var sx = srcX0; sx < min(srcX1, srcDims.x); sx++) {",
  "            m = min(m, textureLoad(prevMip, vec2i(sx, sy), 0).r);",
  "        }",
  "    }",
  "    textureStore(nextMip, vec2i(gid.xy), vec4f(m, 0.0, 0.0, 0.0));",
  "}",
].join("\n");

const WGSL_SSR_TRACE_FRAGMENT = [
  "struct SSRParams {",
  "    proj: mat4x4f,",
  "    invProj: mat4x4f,",
  "    settings0: vec4f,", // x: maxDistance, y: thickness, z: roughnessLimit, w: intensity
  "    settings1: vec4f,", // x: maxSteps, y: binarySteps, z: edgeFade, w: texelX
  "    settings2: vec4f,", // x: texelY, y: hizMipCount, z: frameIndex, w: defaultRoughness
  "    settings3: vec4f,", // x: GGX cone bias, y: firefly luminance limit, z: variance clip sigma, w: reserved
  "    view: mat4x4f,", // the normal target holds world normals
  "};",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(1) var linearSamp: sampler;",
  "@group(0) @binding(2) var depthTex: texture_depth_2d;",
  "@group(0) @binding(3) var hizTex: texture_2d<f32>;", "@group(0) @binding(4) var<uniform> params: SSRParams;", "@group(0) @binding(5) var normalRoughTex: texture_2d<f32>;",
  "fn ssrViewPos(uv: vec2f, depth: f32) -> vec3f {",
  "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
  "    let vp = params.invProj * ndc;",
  "    return vp.xyz / max(abs(vp.w), 1e-6) * sign(vp.w);",
  "}",
  "fn ssrProjectUVDepth(viewPos: vec3f) -> vec3f {",
  "    let clip = params.proj * vec4f(viewPos, 1.0);",
  "    if (clip.w <= 0.0001) { return vec3f(-1.0); }",
  "    let ndc = clip.xyz / clip.w;",
  "    return vec3f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, ndc.z);",
  "}",
  "fn ssrViewNormal(uv: vec2f, px: vec2i, dims: vec2i, p: vec3f) -> vec3f {",
  "    let t = vec2f(params.settings1.w, params.settings2.x);",
  "    let pl = ssrViewPos(uv - vec2f(t.x, 0.0), textureLoad(depthTex, clamp(px + vec2i(-1, 0), vec2i(0), dims - vec2i(1)), 0));",
  "    let pr = ssrViewPos(uv + vec2f(t.x, 0.0), textureLoad(depthTex, clamp(px + vec2i(1, 0), vec2i(0), dims - vec2i(1)), 0));",
  "    let pb = ssrViewPos(uv + vec2f(0.0, t.y), textureLoad(depthTex, clamp(px + vec2i(0, 1), vec2i(0), dims - vec2i(1)), 0));",
  "    let pt = ssrViewPos(uv - vec2f(0.0, t.y), textureLoad(depthTex, clamp(px + vec2i(0, -1), vec2i(0), dims - vec2i(1)), 0));",
  "    let dx = select(p - pl, pr - p, abs(pr.z - p.z) < abs(p.z - pl.z));",
  "    let dy = select(p - pb, pt - p, abs(pt.z - p.z) < abs(p.z - pb.z));",
  "    let n = cross(dx, dy);",
  "    let len = length(n);",
  "    if (len < 1e-6) { return vec3f(0.0, 0.0, 1.0); }",
  "    var nn = n / len;",
  "    if (dot(nn, p) > 0.0) { nn = -nn; }",
  "    return nn;",
  "}",
  "fn ssrReadHiZ(uv: vec2f, mip: i32) -> f32 {",
  "    let maxMip = max(0, i32(params.settings2.y) - 1);",
  "    let m = clamp(mip, 0, maxMip);",
  "    let dims = vec2i(textureDimensions(hizTex, m));",
  "    let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "    return textureLoad(hizTex, px, m).r;",
  "}",
  "fn ssrInside(s: vec3f) -> bool { return all(s >= vec3f(0.0)) && all(s <= vec3f(1.0)); }",
  // How far the ray point lies behind the surface seen at its pixel.
  "fn ssrBehind(ray: vec3f, s: vec3f, dims: vec2i) -> f32 {",
  "    let depth = textureLoad(depthTex, clamp(vec2i(s.xy * vec2f(dims)), vec2i(0), dims - vec2i(1)), 0);",
  "    if (depth >= 0.99999) { return -1.0; }",
  "    return ssrViewPos(s.xy, depth).z - ray.z;",
  "}",
  // Whether the pyramid proves that nothing lies in front of a piece of the ray:
  // at this mip its two ends share at most two cells per axis.
  "fn ssrClear(a: vec3f, b: vec3f, dims: vec2f) -> bool {",
  "    if (!ssrInside(b)) { return false; }",
  "    let size = abs(a.xy - b.xy) * dims;",
  "    let mip = i32(ceil(log2(max(max(size.x, size.y), 1.0))));",
  "    if (mip >= i32(params.settings2.y)) { return false; }",
  "    let nearest = min(min(ssrReadHiZ(a.xy, mip), ssrReadHiZ(b.xy, mip)), min(ssrReadHiZ(vec2f(a.x, b.y), mip), ssrReadHiZ(vec2f(b.x, a.y), mip)));",
  "    return max(a.z, b.z) < nearest;",
  "}",
  "fn ssrEdgeFade(uv: vec2f, fade: f32) -> f32 {",
  "    let f = max(fade, 0.01);",
  "    let d = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));",
  "    return clamp(smoothstep(0.0, f, d), 0.0, 1.0);",
  "}",
  "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let dims = vec2i(textureDimensions(depthTex)); let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));", "    let centerDepth = textureLoad(depthTex, px, 0); if (centerDepth >= 0.99999) { return vec4f(0.0); }",
  "    let nrD = vec2i(textureDimensions(normalRoughTex)); let nr = textureLoad(normalRoughTex, clamp(vec2i(uv * vec2f(nrD)), vec2i(0), nrD - vec2i(1)), 0); let surfRough = select(0.2, nr.a, params.settings2.w > 0.5); if (surfRough >= params.settings0.z) { return vec4f(0.0); }",
  "    let viewPos = ssrViewPos(uv, centerDepth);",
  "    let depthNormal = ssrViewNormal(uv, px, dims, viewPos); let encodedNormal = (params.view * vec4f(nr.xyz * 2.0 - 1.0, 0.0)).xyz; let viewNormal = normalize(select(depthNormal, encodedNormal, params.settings2.w > 0.5 && length(nr.xyz) > 1e-4));",
  "    let V = select(normalize(viewPos), vec3f(0.0, 0.0, -1.0), params.proj[2][3] == 0.0);", // orthographic rays are parallel
  "    let R = normalize(reflect(V, viewNormal));",
  "    if (R.z >= 0.45) { return vec4f(0.0, 0.0, 0.0, 0.0); }",
  "    let maxDist = clamp(params.settings0.x, 0.5, 256.0);",
  "    let thickness = max(params.settings0.y, 0.005);",
  "    let maxSteps = i32(clamp(params.settings1.x, 4.0, 64.0));",
  "    let binarySteps = i32(clamp(params.settings1.y, 0.0, 12.0));",
  "    let jitter = fract(52.9829189 * fract(dot(pos.xy + vec2f(params.settings2.z * 7.0), vec2f(0.06711056, 0.00583715))));",
  "    let angle = 0.22 * surfRough * surfRough * sqrt(jitter);",
  "    let phi = 6.2831853 * fract(jitter + 0.6180339);",
  "    let tangent = normalize(cross(R, select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(R.z) > 0.9)));",
  "    let bitangent = cross(R, tangent);",
  "    let rayDirLegacy = normalize(R + angle * (cos(phi) * tangent + sin(phi) * bitangent));",
  "    let ggxXi = fract(jitter * 0.754877666 + 0.569840296); let alpha = max(surfRough * surfRough, 0.001); let alpha2 = alpha * alpha;",
  "    let cosTheta = sqrt((1.0 - ggxXi) / max(1.0 + (alpha2 - 1.0) * ggxXi, 1e-5)); let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));",
  "    let ggxTangent = normalize(cross(viewNormal, select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(viewNormal.z) > 0.9))); let ggxBitangent = cross(viewNormal, ggxTangent);",
  "    let halfVec = normalize(viewNormal + sinTheta * cos(phi) * ggxTangent + sinTheta * sin(phi) * ggxBitangent);",
  "    let ggxDir = normalize(reflect(-V, halfVec)); let rayDir = normalize(mix(rayDirLegacy, ggxDir, clamp(params.settings3.x, 0.0, 1.0)));",
  "    let rayStart = viewPos + viewNormal * 0.03;",
  "    let stride = maxDist / f32(maxSteps);",
  "    var prevT = 0.0;",
  "    var hitT = 0.0;",
  "    var hitUV = vec2f(0.0);",
  "    var hit = false;",
  "    var front = true;", // the last sample lay in front of the picture
  "    for (var i = 0; i < maxSteps; i = i + 1) {",
  "        let t = stride * (f32(i) + 0.5 + 0.5 * jitter);",
  "        let ray = rayStart + rayDir * t;",
  "        let proj = ssrProjectUVDepth(ray);",
  "        if (!ssrInside(proj)) { break; }",
  "        if (front && i % 8 == 0 && i + 7 < maxSteps) {",
  "            let endT = t + 7.0 * stride;",
  "            if (ssrClear(proj, ssrProjectUVDepth(rayStart + rayDir * endT), vec2f(dims))) { prevT = endT; i = i + 7; continue; }",
  "        }",
  "        let behind = ssrBehind(ray, proj, dims);",
  "        if (behind > 0.0 && front) {",
  // The entry point is refined before its depth is compared with the thickness:
  // one step can be longer than the surface is thick.
  "            var lo = prevT;",
  "            var hi = t;",
  "            var at = proj;",
  "            for (var b = 0; b < binarySteps; b = b + 1) {",
  "                let mid = 0.5 * (lo + hi);",
  "                let midView = rayStart + rayDir * mid;",
  "                let midProj = ssrProjectUVDepth(midView);",
  "                if (ssrBehind(midView, midProj, dims) >= 0.0) { hi = mid; at = midProj; } else { lo = mid; }",
  "            }",
  "            if (ssrBehind(rayStart + rayDir * hi, at, dims) < thickness) { hit = true; hitT = hi; hitUV = at.xy; break; }",
  "        }",
  "        front = behind <= 0.0;",
  "        prevT = t;",
  "    }",
  "    if (!hit) { return vec4f(0.0, 0.0, 0.0, 0.0); }",
  "    let edgeW = ssrEdgeFade(hitUV, params.settings1.z);",
  "    let distW = 1.0 - smoothstep(maxDist * 0.65, maxDist, hitT);",
  "    let NoV = clamp(dot(viewNormal, -V), 0.0, 1.0);",
  "    let fresnel = 0.04 + 0.96 * pow(1.0 - NoV, 5.0);",
  "    let rFade = 1.0 - smoothstep(params.settings0.z * 0.7, max(params.settings0.z, 0.05), surfRough); let confidence = clamp(edgeW * distW * fresnel * rFade * smoothstep(0.45, 0.15, R.z), 0.0, 1.0);",
  "    return vec4f(hitUV.x, hitUV.y, surfRough, confidence);",
  "}",
].join("\n");

const WGSL_SSR_RESOLVE_FRAGMENT = [
  "struct SSRResolveParams {",
  "    settings0: vec4f,", // x: texelX, y: texelY, z: intensity, w: roughnessLimit
  "    settings1: vec4f,", // x: firefly luminance limit, y: variance clip sigma, z,w reserved
  "};",
  "@group(0) @binding(0) var ssrHitTex: texture_2d<f32>;",
  "@group(0) @binding(1) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(2) var linearSamp: sampler;",
  "@group(0) @binding(3) var<uniform> params: SSRResolveParams;",
  "const SSR_DISK = array<vec2f, 5>(",
  "    vec2f(0.0, 0.0), vec2f(0.7, 0.7), vec2f(-0.7, 0.7), vec2f(0.7, -0.7), vec2f(-0.7, -0.7)",
  ");",
  "",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let baseColor = textureSampleLevel(inputTex, linearSamp, uv, 0.0);",
  "    let hitDims = vec2i(textureDimensions(ssrHitTex)); let hitPx = clamp(vec2i(uv * vec2f(hitDims)), vec2i(0), hitDims - vec2i(1));",
  "    let hit = textureLoad(ssrHitTex, hitPx, 0);",
  "    let confidence = hit.a;",
  "    if (confidence <= 0.001) {",
  "        // IBL fallback: miss or off-screen rays preserve existing scene/IBL lighting.",
  "        return baseColor;",
  "    }",
  "    let coneRadius = clamp(params.settings0.w * hit.b * 16.0, 0.0, 12.0);",
  "    let radius = clamp(hit.b * hit.b * params.settings0.w * 22.0, 0.0, 12.0);",
  "    let mipLevel = clamp(hit.b * hit.b * 4.0, 0.0, 4.0);",
  "    let texel = params.settings0.xy; let fireflyLimit = max(params.settings1.x, 0.0);",
  "    var reflSum = vec3f(0.0); var wSum = 0.0; var lumaSum = 0.0; var lumaSqSum = 0.0;",
  "    for (var i = 0u; i < 5u; i = i + 1u) {",
  "        let suv = clamp(hit.xy + SSR_DISK[i] * texel * radius, vec2f(0.0), vec2f(1.0));",
  "        var tap = max(textureSampleLevel(inputTex, linearSamp, suv, mipLevel).rgb, vec3f(0.0));",
  "        let rawLuma = dot(tap, vec3f(0.2126, 0.7152, 0.0722)); if (fireflyLimit > 0.0 && rawLuma > fireflyLimit) { tap *= fireflyLimit / max(rawLuma, 1e-5); }",
  "        let spatial = select(1.0, 2.0, i == 0u);",
  "        let luma = dot(tap, vec3f(0.2126, 0.7152, 0.0722));",
  "        let tw = spatial / (1.0 + luma); reflSum += tap * tw; wSum += tw; lumaSum += luma * spatial; lumaSqSum += luma * luma * spatial;",
  "    }",
  "    var reflColor = reflSum / max(wSum, 1e-4);",
  "    let sampleMean = lumaSum / 6.0; let sampleVariance = max(0.0, lumaSqSum / 6.0 - sampleMean * sampleMean);",
  "    let clipSigma = max(params.settings1.y, 0.0); let reflLuma = dot(reflColor, vec3f(0.2126, 0.7152, 0.0722));",
  "    if (clipSigma > 0.0 && sampleVariance > 0.0) { let clippedLuma = clamp(reflLuma, max(0.0, sampleMean - clipSigma * sqrt(sampleVariance)), sampleMean + clipSigma * sqrt(sampleVariance)); reflColor *= clippedLuma / max(reflLuma, 1e-5); }",
  "    let blendW = clamp(confidence * params.settings0.z, 0.0, 0.95);",
  "    return vec4f(mix(baseColor.rgb, reflColor, blendW), baseColor.a);",
  "}",
].join("\n");

function ssrCreateHelperFns(helpers: any) {
  return {
    create: (helpers && helpers.wgpuCreateValidatedPipeline) || (typeof wgpuCreateValidatedPipeline === "function" ? wgpuCreateValidatedPipeline : null),
    require: (helpers && helpers.wgpuRequirePipeline) || (typeof wgpuRequirePipeline === "function" ? wgpuRequirePipeline : null),
  };
}

function wgpuSSRPackQualityParams(traceParams: Float32Array, resolveParams: Float32Array, effect: any): void {
  traceParams[44] = sceneNumber(effect?.ggxConeBias, 0.0);
  traceParams[45] = sceneNumber(effect?.fireflyLuminanceLimit, 0.0);
  traceParams[46] = sceneNumber(effect?.resolveVarianceClipSigma, 0.0);
  traceParams[47] = 0.0;
  resolveParams[4] = traceParams[45]!;
  resolveParams[5] = traceParams[46]!;
  resolveParams[6] = 0.0;
  resolveParams[7] = 0.0;
}

function ssrEnsurePipelines(st: any, device: any, outputFormat: string, helpers: any) {
  const fns = ssrCreateHelperFns(helpers), C = GPUShaderStage.COMPUTE, F = GPUShaderStage.FRAGMENT, UB = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
  const createPipe = (kind: "render" | "compute", desc: any) => fns.create ? fns.create(device, kind, desc) : (kind === "compute" ? device.createComputePipeline(desc) : device.createRenderPipeline(desc));
  const mkBGL = (label: string, visibility: number, defs: any[]) => device.createBindGroupLayout({ label, entries: defs.map((d, binding) => ({ binding, visibility, ...d })) });
  const mkPipe = (kind: "render" | "compute", label: string, bgl: any, code: string, extra: any) => {
    const mod = device.createShaderModule({ label, code }), layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    return createPipe(kind, kind === "compute" ? { label, layout, compute: { module: mod, entryPoint: extra } }
      : { label, layout, vertex: { module: mod, entryPoint: "vertexMain" }, fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: extra }] }, primitive: { topology: "triangle-list" } });
  };
  if (!st.linearSampler) st.linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  if (!st.hizInitLayout) {
    st.hizInitLayout = mkBGL("gosx-ssr-hiz-init", C, [{ texture: { sampleType: "depth" } }, { storageTexture: { access: "write-only", format: "r32float" } }]);
    st.hizInitPipeline = mkPipe("compute", "gosx-ssr-hiz-init", st.hizInitLayout, WGSL_SSR_HIZ_INIT_COMPUTE, "initHiZ");
  }
  if (!st.hizMipLayout) {
    st.hizMipLayout = mkBGL("gosx-ssr-hiz-mip", C, [{ texture: { sampleType: "unfilterable-float" } }, { storageTexture: { access: "write-only", format: "r32float" } }]);
    st.hizMipPipeline = mkPipe("compute", "gosx-ssr-hiz-mip", st.hizMipLayout, WGSL_SSR_HIZ_MIP_COMPUTE, "mipHiZ");
  }
  if (!st.traceLayout) {
    st.traceLayout = mkBGL("gosx-ssr-trace", F, [{ texture: { sampleType: "float" } }, { sampler: {} }, { texture: { sampleType: "depth" } }, { texture: { sampleType: "unfilterable-float" } }, { buffer: { type: "uniform" } }, { texture: { sampleType: "float" } }]);
    st.tracePipeline = mkPipe("render", "gosx-ssr-trace", st.traceLayout, WGSL_SSR_FULLSCREEN_VERTEX + "\n" + WGSL_SSR_TRACE_FRAGMENT, "rgba16float");
    st.paramBuffer = device.createBuffer({ label: "gosx-ssr-params", size: 256, usage: UB });
    st.fallbackNRTex = device.createTexture({ label: "gosx-ssr-fb-nr", size: [1, 1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    st.fallbackNRView = st.fallbackNRTex.createView();
  }
  if (!st.resolveLayout || st.resolvePipeline?._format !== outputFormat) {
    if (!st.resolveLayout) {
      st.resolveLayout = mkBGL("gosx-ssr-resolve", F, [{ texture: { sampleType: "float" } }, { texture: { sampleType: "float" } }, { sampler: {} }, { buffer: { type: "uniform" } }]);
      st.resolveParamBuffer = device.createBuffer({ label: "gosx-ssr-resolve-params", size: 32, usage: UB });
    }
    st.resolvePipeline = mkPipe("render", "gosx-ssr-resolve", st.resolveLayout, WGSL_SSR_FULLSCREEN_VERTEX + "\n" + WGSL_SSR_RESOLVE_FRAGMENT, outputFormat);
    if (st.resolvePipeline) st.resolvePipeline._format = outputFormat;
  }
}

function ssrRunHiZ(st: any, device: any, encoder: any, depthView: any, w: number, h: number, requirePipeline: (p: any) => any) {
  const initPassPipeline = requirePipeline(st.hizInitPipeline);
  const initPass = encoder.beginComputePass({ label: "gosx-ssr-hiz-init" });
  initPass.setPipeline(initPassPipeline);
  initPass.setBindGroup(0, wgpuPostCachedBG(st.bgs, "hi", device, st.hizInitLayout, [depthView, st.hizViews[0]]));
  initPass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
  initPass.end();
  for (let m = 1; m < st.hizMipCount; m++) {
    const mw = Math.max(1, w >> m), mh = Math.max(1, h >> m);
    const mipPassPipeline = requirePipeline(st.hizMipPipeline);
    const mipPass = encoder.beginComputePass({ label: "gosx-ssr-hiz-mip-" + m });
    mipPass.setPipeline(mipPassPipeline);
    mipPass.setBindGroup(0, wgpuPostCachedBG(st.bgs, "hm" + m, device, st.hizMipLayout, [st.hizViews[m - 1], st.hizViews[m]]));
    mipPass.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8));
    mipPass.end();
  }
}

function wgpuCreateSSR(resources: () => any, helpers?: any) {
  const st: any = {
    hizInitPipeline: null, hizMipPipeline: null, hizInitLayout: null, hizMipLayout: null,
    tracePipeline: null, traceLayout: null, resolvePipeline: null, resolveLayout: null,
    paramBuffer: null, resolveParamBuffer: null, hizTexture: null, hizViews: [],
    hizAllView: null, hitTexture: null, hitView: null, linearSampler: null,
    curW: 0, curH: 0, hizMipCount: 1, frameCounter: 0, latestHiZFrame: null, disposed: false, bgs: {},
  };
  const projection = new Float32Array(16), inverseWork = new Float32Array(16);
  const invProj = new Float32Array(16), traceParams = new Float32Array(64), resolveParams = new Float32Array(8);
  const fns = ssrCreateHelperFns(helpers);
  const requirePipeline = (p: any) => fns.require ? fns.require(p) : p;

  function ensureTargets(device: any, width: number, height: number) {
    if (st.hizTexture && st.hitTexture && st.curW === width && st.curH === height) return;
    if (st.hizTexture) st.hizTexture.destroy();
    if (st.hitTexture) st.hitTexture.destroy();
    st.bgs = {};
    st.hizMipCount = Math.max(1, Math.min(6, Math.floor(Math.log2(Math.max(2, width, height)))));
    st.hizTexture = device.createTexture({
      label: "gosx-ssr-hiz", size: [width, height, 1], mipLevelCount: st.hizMipCount,
      format: "r32float", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    st.hizViews = [];
    for (let m = 0; m < st.hizMipCount; m++) st.hizViews.push(st.hizTexture.createView({ baseMipLevel: m, mipLevelCount: 1 }));
    st.hizAllView = st.hizTexture.createView();
    st.hitTexture = device.createTexture({
      label: "gosx-ssr-hit", size: [width, height, 1], format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    st.hitView = st.hitTexture.createView();
    st.curW = width; st.curH = height;
  }

  return {
    prepare: function(outputFormat: string = "rgba16float") {
      if (!st.disposed) ssrEnsurePipelines(st, resources().device, outputFormat, helpers);
    },
    hizView: function() { return st.hizAllView; },
    hizMipCount: function() { return st.hizMipCount; },
    hizDims: function() { return [st.curW, st.curH]; },
    hizInfo: function() { return st.latestHiZFrame; },
    apply: function(encoder: any, inputView: any, outputView: any, depthView: any, effect: any, camera: any, opts: any) {
      if (st.disposed || !encoder || !inputView || !outputView || !depthView) return false;
      const o = opts || {}, ef = effect || {}, nr = o.normalRoughnessView || st.fallbackNRView;
      const w = Math.max(1, o.width | 0 || 1), h = Math.max(1, o.height | 0 || 1);
      const outputFormat = o.outputFormat || "rgba16float", device = resources().device;
      ssrEnsurePipelines(st, device, outputFormat, helpers);
      ensureTargets(device, w, h);
      st.frameCounter = (st.frameCounter + 1) & 1023;
      ssrRunHiZ(st, device, encoder, depthView, w, h, requirePipeline);
      st.latestHiZFrame = { frame: o.frameIndex ?? st.frameCounter, width: w, height: h, view: st.hizAllView, mipCount: st.hizMipCount };

      const proj = o.projMatrix?.length >= 16 ? o.projMatrix : wgpuGTAODefaultProjection(camera, w / Math.max(1, h), projection);
      wgpuGTAOInvertMat4(proj, invProj, inverseWork);
      for (let i = 0; i < 16; i++) traceParams[i] = proj[i]!;
      traceParams.set(invProj, 16);
      traceParams[32] = sceneNumber(ef.maxDistance, 24.0);
      traceParams[33] = sceneNumber(ef.thickness, 0.25);
      traceParams[34] = sceneNumber(ef.roughnessLimit, 0.65);
      traceParams[35] = sceneNumber(ef.intensity, 1.0);
      traceParams[36] = sceneNumber(ef.maxSteps, 32);
      traceParams[37] = sceneNumber(ef.binarySteps, 6);
      traceParams[38] = sceneNumber(ef.edgeFade, 0.15);
      traceParams[39] = 1 / w; traceParams[40] = 1 / h;
      traceParams[41] = st.hizMipCount; traceParams[42] = st.frameCounter;
      traceParams[43] = o.normalRoughnessView ? 1.0 : 0.0;
      wgpuSSRPackQualityParams(traceParams, resolveParams, ef);
      traceParams.set(o.viewMatrix || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 48);
      device.queue.writeBuffer(st.paramBuffer, 0, traceParams);

      const tracePassPipeline = requirePipeline(st.tracePipeline);
      const tracePass = encoder.beginRenderPass({ label: "gosx-ssr-trace", colorAttachments: [{ view: st.hitView, loadOp: "clear", storeOp: "store" }] });
      tracePass.setPipeline(tracePassPipeline);
      tracePass.setBindGroup(0, wgpuPostCachedBG(st.bgs, "t", device, st.traceLayout, [inputView, st.linearSampler, depthView, st.hizAllView, { buffer: st.paramBuffer }, nr]));
      tracePass.draw(3); tracePass.end();

      resolveParams[0] = 1 / w; resolveParams[1] = 1 / h;
      resolveParams[2] = sceneNumber(ef.intensity, 1.0);
      resolveParams[3] = sceneNumber(ef.roughnessLimit, 0.65);
      device.queue.writeBuffer(st.resolveParamBuffer, 0, resolveParams);

      const resolvePassPipeline = requirePipeline(st.resolvePipeline);
      const resolvePass = encoder.beginRenderPass({ label: "gosx-ssr-resolve", colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store" }] });
      resolvePass.setPipeline(resolvePassPipeline);
      resolvePass.setBindGroup(0, wgpuPostCachedBG(st.bgs, "r", device, st.resolveLayout, [st.hitView, inputView, st.linearSampler, { buffer: st.resolveParamBuffer }]));
      resolvePass.draw(3); resolvePass.end();
      return true;
    },
    dispose: function() {
      st.disposed = true;
      for (const r of [st.fallbackNRTex, st.hizTexture, st.hitTexture, st.paramBuffer, st.resolveParamBuffer]) r?.destroy?.();
      st.fallbackNRTex = st.fallbackNRView = st.hizTexture = st.hizAllView = st.hitTexture = st.hitView = st.paramBuffer = st.resolveParamBuffer = null;
      st.hizViews = []; st.bgs = {}; st.latestHiZFrame = null;
      st.hizInitPipeline = st.hizMipPipeline = st.tracePipeline = st.resolvePipeline = null;
    },
  };
}
