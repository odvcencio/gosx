// WebGPU temporal anti-aliasing with motion vectors.
//
// The resolve runs on the linear HDR scene color before the post chain, then copies its result back into the scene target, so tone mapping,
// bloom and the rest of the chain see the anti-aliased image. While no history exists (the first frame, or after a reset) the "taa" effect
// stays in the chain and the post processor draws its FXAA fallback.
//
// Motion: static geometry reprojects through the scene depth and the previous unjittered view-projection. Moving retained meshes and skinned
// meshes render a velocity pass (rgba16float: rg = unjittered UV offset, b = current clip w, a = negative previous clip w);
// the resolve uses a mover's offset only where that mover is the visible surface. Blended compute particles write a = 2 into the same target
// (a reactive mask), and pixels near an ocean or pool surface count as water; both keep less history, because their surfaces move without depth.
// A spare scene depth target keeps last frame's depth paired with its history color. The resolve rejects history whose projected surface
// disagrees with that depth, including the background a mover just uncovered.
// At moving edges it can borrow a same-surface neighbor's velocity to recover a depth-matched history sample at reduced weight.
// Each color history slot has a confidence attachment. Verified history builds trust, dilated history loses trust, and a rejected
// sample starts with zero confidence. Upscaling also stores the position and depth of an observed thin foreground sample. This lets
// slow camera motion carry its coverage through a missed raster sample while keeping the background's separate reprojection.
// Temporal upsampling keeps scene color, depth and velocity at render resolution. History and confidence live on the unjittered output grid.
//
// Motion blur ("motionBlur" in the chain) shares the velocity pass: with no "taa" effect only that pass runs, with no jitter, history or
// resolve, and velocityView() hands the mover velocities to the blur.
//
// History resets on resize, sample-count or post-chain change, a projection change, a camera cut (more than 2 units or 60 degrees in one
// frame), a gap over 250 ms, and renderer replacement (a new renderer owns new history).

const WGSL_TAA_VELOCITY = `
struct MoverUniforms { current: mat4x4f, previous: mat4x4f, jitter: vec4f };
@group(0) @binding(0) var<uniform> mover: MoverUniforms;
struct VelocityOut { @builtin(position) clip: vec4f, @location(0) current: vec4f, @location(1) previous: vec4f };
@vertex fn vertexMain(@location(0) position: vec3f, @location(1) previousPosition: vec3f) -> VelocityOut {
    var out: VelocityOut;
    out.current = mover.current * vec4f(position, 1.0);
    out.clip = out.current + vec4f(mover.jitter.xy * out.current.w, 0.0, 0.0);
    out.previous = mover.previous * vec4f(previousPosition, 1.0);
    return out;
}
fn uvOf(clip: vec4f) -> vec2f { let n = clip.xy / clip.w; return vec2f(n.x * 0.5 + 0.5, 0.5 - n.y * 0.5); }
@fragment fn fragmentMain(in: VelocityOut) -> @location(0) vec4f {
    if (in.previous.w <= 0.0) { return vec4f(0.0, 0.0, in.current.w, -0.0001); }
    return vec4f(uvOf(in.previous) - uvOf(in.current), in.current.w, -min(in.previous.w, 65504.0));
}`;

function wgpuTAAResolveWGSL(multisampled: boolean, upscale: boolean): string {
  return `
const TAA_UPSCALE = ${upscale ? "true" : "false"};
struct TAAParams {
    inverseViewProjection: mat4x4f,
    viewProjection: mat4x4f,
    previousViewProjection: mat4x4f,
    settings: vec4f,
    jitter: vec4f,
    ocean: vec4f,
    pools: array<vec4f, 4>,
    depthProjection: vec4f,
    previousToCurrentClip: mat4x4f,
};
@group(0) @binding(0) var currentTex: texture_2d<f32>;
@group(0) @binding(1) var historyTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: ${multisampled ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
@group(0) @binding(3) var velocityTex: texture_2d<f32>;
@group(0) @binding(4) var linearSamp: sampler;
@group(0) @binding(5) var<uniform> taa: TAAParams;
@group(0) @binding(6) var previousDepthTex: ${multisampled ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
@group(0) @binding(7) var previousConfidenceTex: texture_2d<f32>;
struct FullscreenOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };
struct ResolveOut { @location(0) color: vec4f, @location(1) confidence: vec4f };
struct CurrentFootprint { color: vec4f, mixedDepth: bool, nearDepth: f32, farDepth: f32, nearPixel: vec2i };
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> FullscreenOut {
    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    var out: FullscreenOut;
    out.position = vec4f(p[i], 0.0, 1.0);
    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
    return out;
}
fn toYCoCg(c: vec3f) -> vec3f { return vec3f(dot(c, vec3f(0.25, 0.5, 0.25)), c.r * 0.5 - c.b * 0.5, -c.r * 0.25 + c.g * 0.5 - c.b * 0.25); }
fn fromYCoCg(c: vec3f) -> vec3f { return vec3f(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }
fn sampleHistory(uv: vec2f, size: vec2f) -> vec4f {
    let pixel = uv * size - 0.5;
    let base = floor(pixel);
    let f = pixel - base;
    let f2 = f * f;
    let w0 = 0.5 * f * (-1.0 + f * (2.0 - f));
    let w1 = 1.0 + f2 * (-2.5 + 1.5 * f);
    let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    let w3 = 0.5 * f2 * (f - 1.0);
    let middle = w1 + w2;
    let lo = (base - 0.5) / size;
    let hi = (base + 2.5) / size;
    let center = (base + 0.5 + w2 / middle) / size;
    let coreWeight = middle.x * middle.y;
    let sides = vec4f(w0.x * middle.y, w3.x * middle.y, middle.x * w0.y, middle.x * w3.y);
    let sum = textureSampleLevel(historyTex, linearSamp, center, 0.0) * coreWeight
        + textureSampleLevel(historyTex, linearSamp, vec2f(lo.x, center.y), 0.0) * sides.x
        + textureSampleLevel(historyTex, linearSamp, vec2f(hi.x, center.y), 0.0) * sides.y
        + textureSampleLevel(historyTex, linearSamp, vec2f(center.x, lo.y), 0.0) * sides.z
        + textureSampleLevel(historyTex, linearSamp, vec2f(center.x, hi.y), 0.0) * sides.w;
    return sum / (coreWeight + dot(sides, vec4f(1.0)));
}
fn waterAt(world: vec3f) -> bool {
    if (taa.ocean.z > 0.5 && abs(world.y - taa.ocean.x) <= taa.ocean.y) { return true; }
    for (var k = 0u; k < 4u; k = k + 1u) {
        let pool = taa.pools[k];
        if (pool.w > 0.5 && abs(world.x) <= pool.x && abs(world.z) <= pool.y && abs(world.y) <= pool.z) { return true; }
    }
    return false;
}
fn depthMatches(depth: f32, expectedW: f32, tolerance: f32) -> bool {
    let scaled = expectedW * (depth + taa.depthProjection.x);
    return depth < 1.0 && abs(taa.depthProjection.y - scaled) <= tolerance * abs(scaled);
}
fn insideHistory(uv: vec2f) -> bool {
    return all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0));
}
fn historyPixel(uv: vec2f, size: vec2i) -> vec2i {
    return min(vec2i(uv * vec2f(size)), size - vec2i(1));
}
fn sameDepthLayer(a: f32, b: f32, tolerance: f32) -> bool {
    return select(b < 1.0 && abs(b - a) <= tolerance * abs(b + taa.depthProjection.x), b == 1.0, a == 1.0);
}
fn reconstructCurrent(position: vec2f, size: vec2i, px: vec2i, depth: f32) -> CurrentFootprint {
    let base = vec2i(floor(position));
    let fraction = fract(position);
    let farWeight = fraction * fraction;
    let nearWeight = (1.0 - fraction) * (1.0 - fraction);
    let right = farWeight / (nearWeight + farWeight);
    let left = 1.0 - right;
    let tolerance = min(0.03, 2.0 * taa.depthProjection.z);
    var color = vec4f(0.0);
    var sum = 0.0;
    var mixedDepth = false;
    var nearDepth = depth;
    var farDepth = depth;
    var nearPixel = px;
    for (var y = 0; y < 2; y++) {
        for (var x = 0; x < 2; x++) {
            let p = clamp(base + vec2i(x, y), vec2i(0), size - vec2i(1));
            let neighbor = textureLoad(depthTex, p, 0);
            if (neighbor < nearDepth) { nearDepth = neighbor; nearPixel = p; }
            farDepth = max(farDepth, neighbor);
            let compatible = sameDepthLayer(depth, neighbor, tolerance);
            mixedDepth = mixedDepth || !compatible;
            if (compatible) {
                let weight = select(left.x, right.x, x == 1) * select(left.y, right.y, y == 1);
                color += textureLoad(currentTex, p, 0) * weight;
                sum += weight;
            }
        }
    }
    return CurrentFootprint(color / max(sum, 1e-6), mixedDepth, nearDepth, farDepth, nearPixel);
}
fn stationaryFootprint(position: vec2f, size: vec2i, hasVelocity: bool) -> bool {
    if (!hasVelocity) { return true; }
    let base = vec2i(floor(position));
    for (var y = 0; y < 2; y++) {
        for (var x = 0; x < 2; x++) {
            let p = clamp(base + vec2i(x, y), vec2i(0), size - vec2i(1));
            if (textureLoad(velocityTex, p, 0).a != 0.0) { return false; }
        }
    }
    return true;
}
fn sharesDepthLayer(position: vec2f, previousPosition: vec2f, size: vec2i, depth: f32, previousDepth: f32) -> bool {
    let currentBase = vec2i(floor(position));
    let previousBase = vec2i(floor(previousPosition));
    let tolerance = taa.depthProjection.z;
    for (var y = 0; y < 2; y++) {
        for (var x = 0; x < 2; x++) {
            let offset = vec2i(x, y);
            let p = clamp(previousBase + offset, vec2i(0), size - vec2i(1));
            if (sameDepthLayer(depth, textureLoad(previousDepthTex, p, 0), tolerance)) { return true; }
            let q = clamp(currentBase + offset, vec2i(0), size - vec2i(1));
            if (sameDepthLayer(previousDepth, textureLoad(depthTex, q, 0), tolerance)) { return true; }
        }
    }
    return false;
}
fn packConfidence(confidence: f32, coverageAge: u32) -> vec4f {
    let trust = select(confidence, (round(confidence * 63.0) + f32(coverageAge << 6u)) / 255.0, TAA_UPSCALE);
    return vec4f(trust, 0.0, 0.0, 0.0);
}
fn unpackConfidence(value: f32) -> f32 {
    return select(value, f32(u32(round(value * 255.0)) & 63u) / 63.0, TAA_UPSCALE);
}
fn projectCoverageDepth(ndc: vec2f, depth: f32) -> vec3f {
    let previous = taa.previousViewProjection * (taa.inverseViewProjection * vec4f(ndc, depth, 1.0));
    if (previous.w <= 0.0) { return vec3f(-1.0); }
    let clip = previous.xyz / previous.w;
    return vec3f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5, select(clip.z, 1.0, depth == 1.0));
}
fn previousFootprintContains(uv: vec2f, size: vec2i, depth: f32) -> bool {
    if (!insideHistory(uv)) { return false; }
    let base = vec2i(floor(uv * vec2f(size) - vec2f(0.5)));
    for (var y = 0; y < 2; y++) {
        for (var x = 0; x < 2; x++) {
            let p = clamp(base + vec2i(x, y), vec2i(0), size - vec2i(1));
            if (sameDepthLayer(depth, textureLoad(previousDepthTex, p, 0), taa.depthProjection.z)) { return true; }
        }
    }
    return false;
}
fn coverageMotionWeight(uv: vec2f, nearUV: vec2f, farUV: vec2f, outputSize: vec2f) -> f32 {
    let nearMotion = length((nearUV - uv) * outputSize);
    let farMotion = length((farUV - uv) * outputSize);
    let parallax = length((nearUV - farUV) * outputSize);
    return (1.0 - smoothstep(0.9, 1.25, max(nearMotion, farMotion))) * (1.0 - smoothstep(0.5, 0.75, parallax));
}
fn packCoverage(confidence: f32, age: u32, depth: f32, offset: vec2f) -> vec4f {
    let eye = taa.depthProjection.y / (depth + taa.depthProjection.x);
    let code = 1u + u32(round((clamp(log2(eye), -16.0, 16.0) + 16.0) * (4094.0 / 32.0)));
    let xy = vec2u(round((clamp(offset, vec2f(-1.0), vec2f(1.0)) * 0.5 + 0.5) * 63.0));
    let trust = u32(round(confidence * 63.0)) | (age << 6u);
    return unpack4x8unorm(trust | (code << 8u) | (xy.x << 20u) | (xy.y << 26u));
}
fn observedCoverage(footprint: CurrentFootprint, size: vec2i, uv: vec2f, outputSize: vec2f, confidence: f32) -> vec4f {
    let p = footprint.nearPixel;
    let sampleUV = (vec2f(p) + 0.5) / vec2f(size) - taa.jitter.xy;
    let offset = (sampleUV - uv) * outputSize;
    if (dot(offset, offset) < 0.81) {
        let tolerance = taa.depthProjection.z;
        let far = footprint.farDepth;
        for (var axis = 0; axis < 2; axis++) {
            let delta = select(vec2i(1, 0), vec2i(0, 1), axis == 1);
            if (all(p - delta >= vec2i(0)) && all(p + delta < size) &&
                sameDepthLayer(far, textureLoad(depthTex, p - delta, 0), tolerance) &&
                sameDepthLayer(far, textureLoad(depthTex, p + delta, 0), tolerance)) {
                return packCoverage(confidence, 2u, footprint.nearDepth, offset);
            }
        }
    }
    return packConfidence(confidence, 3u);
}
fn missedCoverage(metadata: vec4f, historyPx: vec2i, uv: vec2f, historyUV: vec2f, depth: f32,
        expectedW: f32, matched: bool, size: vec2i, outputSize: vec2f, current: vec4f, hasVelocity: bool) -> ResolveOut {
    let bits = pack4x8unorm(metadata);
    let code = (bits >> 8u) & 4095u;
    let age = (bits >> 6u) & 3u;
    if (code == 0u || age == 0u) { return ResolveOut(current, vec4f(0.0)); }
    let oldOffset = vec2f(f32((bits >> 20u) & 63u), f32(bits >> 26u)) * (2.0 / 63.0) - 1.0;
    let oldUV = (vec2f(historyPx) + 0.5 + oldOffset) / outputSize;
    let eye = exp2(f32(code - 1u) * (32.0 / 4094.0) - 16.0);
    let oldDepth = taa.depthProjection.y / eye - taa.depthProjection.x;
    let clip = taa.previousToCurrentClip * vec4f(oldUV.x * 2.0 - 1.0, 1.0 - oldUV.y * 2.0, oldDepth, 1.0);
    if (clip.w <= 0.0) { return ResolveOut(current, vec4f(0.0)); }
    let ndc = clip.xyz / clip.w;
    let projectedUV = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let offset = (projectedUV - uv) * outputSize;
    let distance = length(offset);
    if (distance >= 0.9 || ndc.z < 0.0 || ndc.z >= depth || sameDepthLayer(depth, ndc.z, taa.depthProjection.z)) {
        return ResolveOut(current, vec4f(0.0));
    }
    let strength = coverageMotionWeight(uv, uv + (oldUV - projectedUV), historyUV, outputSize);
    if (strength <= 0.0) { return ResolveOut(current, vec4f(0.0)); }
    let projectedSample = (projectedUV + taa.jitter.xy) * vec2f(size);
    let sampleOffset = fract(projectedSample) - 0.5;
    let backDepth = select(taa.depthProjection.y / expectedW - taa.depthProjection.x, 1.0, depth == 1.0);
    if (dot(sampleOffset, sampleOffset) <= 0.0225 ||
        (!matched && !previousFootprintContains(historyUV + taa.jitter.zw, size, backDepth)) ||
        !stationaryFootprint(projectedSample - 0.5, size, hasVelocity)) {
        return ResolveOut(current, vec4f(0.0));
    }
    let weight = min(taa.settings.x, 0.55) * strength * (1.0 - smoothstep(0.25, 0.9, distance));
    let old = textureLoad(historyTex, historyPx, 0);
    return ResolveOut(mix(current, old, weight), packCoverage(unpackConfidence(metadata.r), age - 1u, ndc.z, offset));
}
fn sampleMovingCoverage(position: vec2f, size: vec2i) -> vec4f {
    let fraction = fract(position);
    let left = max(vec2f(0.0), 0.75 - fraction);
    let right = max(vec2f(0.0), fraction - 0.25);
    let weight = right * right / (left * left + right * right);
    return textureSampleLevel(currentTex, linearSamp, (floor(position) + 0.5 + weight) / vec2f(size), 0.0);
}
fn dilateHistory(px: vec2i, size: vec2i, baseUV: vec2f, surfaceW: f32, centerMotion: vec2f, visibleMover: bool) -> vec2f {
    let offsets = array<vec2i, 8>(vec2i(-1,0), vec2i(1,0), vec2i(0,-1), vec2i(0,1),
        vec2i(-1,-1), vec2i(1,-1), vec2i(-1,1), vec2i(1,1));
    let tolerance = min(0.01, taa.depthProjection.z);
    for (var i = 0u; i < 8u; i++) {
        let offset = offsets[i];
        let neighbor = px + offset;
        if (any(neighbor < vec2i(0)) || any(neighbor >= size)) { continue; }
        let v = textureLoad(velocityTex, neighbor, 0);
        if (v.a >= 0.0 || abs(v.b - surfaceW) > tolerance * surfaceW) { continue; }
        let neighborDepth = textureLoad(depthTex, neighbor, 0);
        if (!depthMatches(neighborDepth, v.b, tolerance)) { continue; }
        let delta = (v.xy - centerMotion) * vec2f(size);
        if (visibleMover && dot(delta, delta) > 1.0) { continue; }

        let uv = baseUV + v.xy;
        if (insideHistory(uv)) {
            let samplePixel = historyPixel(uv, size);
            if (depthMatches(textureLoad(previousDepthTex, samplePixel, 0), -v.a, taa.depthProjection.z)) { return uv; }
        }
        let donorUV = uv + vec2f(offset) / vec2f(size);
        if (insideHistory(donorUV)) {
            let samplePixel = historyPixel(donorUV, size);
            if (depthMatches(textureLoad(previousDepthTex, samplePixel, 0), -v.a, taa.depthProjection.z)) { return donorUV; }
        }
    }
    return vec2f(-1.0);
}
@fragment fn fragmentMain(in: FullscreenOut) -> ResolveOut {
    let size = vec2i(textureDimensions(currentTex));
    let outputSize = select(size, vec2i(textureDimensions(historyTex)), TAA_UPSCALE);
    let outputPx = clamp(vec2i(in.position.xy), vec2i(0), outputSize - vec2i(1));
    let uv = (vec2f(outputPx) + vec2f(0.5)) / vec2f(outputSize);
    let renderUV = uv + select(vec2f(0.0), taa.jitter.xy, TAA_UPSCALE);
    let renderPosition = renderUV * vec2f(size) - vec2f(0.5);
    let px = select(outputPx, clamp(vec2i(floor(renderPosition + vec2f(0.5))), vec2i(0), size - vec2i(1)), TAA_UPSCALE);
    let depth = textureLoad(depthTex, px, 0);
    var footprint: CurrentFootprint;
    if (TAA_UPSCALE) { footprint = reconstructCurrent(renderPosition, size, px, depth); }
    else { footprint = CurrentFootprint(textureLoad(currentTex, px, 0), false, depth, depth, px); }
    let current = footprint.color;
    if (taa.settings.z < 0.5) { return ResolveOut(current, vec4f(0.0)); }
    let worldUV = uv - select(taa.jitter.xy, vec2f(0.0), TAA_UPSCALE);
    let ndc = vec4f(worldUV.x * 2.0 - 1.0, 1.0 - worldUV.y * 2.0, depth, 1.0);
    var world = taa.inverseViewProjection * ndc;
    world = world / world.w;
    let previous = taa.previousViewProjection * vec4f(world.xyz, 1.0);
    if (previous.w <= 0.0) { return ResolveOut(current, vec4f(0.0)); }
    var historyUV = vec2f(previous.x / previous.w * 0.5 + 0.5, 0.5 - previous.y / previous.w * 0.5);
    var expectedW = previous.w;
    var reactive = 0.0;
    var surfaceW = 0.0;
    var centerMotion = vec2f(0.0);
    var visibleMover = false;
    let frameFlags = u32(taa.settings.w);
    let hasVelocity = (frameFlags & 1u) != 0u;
    if (hasVelocity) {
        let v = textureLoad(velocityTex, px, 0);
        surfaceW = (taa.viewProjection * vec4f(world.xyz, 1.0)).w;
        if (v.a < 0.0 && abs(v.b - surfaceW) <= 0.02 * abs(surfaceW) + 0.02) {
            historyUV = worldUV + v.xy;
            expectedW = -v.a;
            centerMotion = v.xy;
            visibleMover = true;
        }
        if (v.a > 1.5) { reactive = 1.0; }
    }
    if (depth < 0.99999 && waterAt(world.xyz)) { reactive = max(reactive, 0.75); }
    let previousDepthUV = historyUV + taa.jitter.zw;
    historyUV = select(previousDepthUV, historyUV, TAA_UPSCALE);
    if (!insideHistory(historyUV) || !insideHistory(previousDepthUV)) { return ResolveOut(current, vec4f(0.0)); }
    var dilated = false;
    var previousTrust = 0.0;
    if (reactive == 0.0) {
        let oldDepth = textureLoad(previousDepthTex, historyPixel(previousDepthUV, size), 0);
        let matched = select(depthMatches(oldDepth, expectedW, taa.depthProjection.z), oldDepth == 1.0, depth == 1.0);
        let historyPx = historyPixel(historyUV, outputSize);
        let metadata = textureLoad(previousConfidenceTex, historyPx, 0);
        previousTrust = metadata.r;
        if (TAA_UPSCALE && (frameFlags & 2u) != 0u && !visibleMover) {
            let trust = textureLoad(previousConfidenceTex, outputPx, 0).r;
            let age = u32(round(trust * 255.0)) >> 6u;
            if ((footprint.mixedDepth || age > 0u) && stationaryFootprint(renderPosition, size, hasVelocity)) {
                let previousPosition = previousDepthUV * vec2f(size) - vec2f(0.5);
                let retain = age > 0u && (matched || sharesDepthLayer(renderPosition, previousPosition, size, depth, oldDepth));
                if (footprint.mixedDepth || retain) {
                    let remaining = select(age - min(age, 1u), 3u, footprint.mixedDepth);
                    let covered = textureSampleLevel(currentTex, linearSamp, renderUV, 0.0);
                    let old = textureLoad(historyTex, outputPx, 0);
                    let weight = select(0.0, taa.settings.x, retain);
                    let confidence = min(select(0.0, unpackConfidence(trust), retain) + 0.25, 1.0);
                    return ResolveOut(mix(covered, old, weight), packConfidence(confidence, remaining));
                }
            }
        }
        if (TAA_UPSCALE && (frameFlags & 2u) == 0u && !visibleMover) {
            let outputScale = vec2f(outputSize);
            let cameraMotion = (historyUV - uv) * outputScale;
            let slow = dot(cameraMotion, cameraMotion) < 1.5625;
            if (slow && footprint.mixedDepth && stationaryFootprint(renderPosition, size, hasVelocity)) {
                let front = projectCoverageDepth(ndc.xy, footprint.nearDepth);
                let back = projectCoverageDepth(ndc.xy, footprint.farDepth);
                let strength = coverageMotionWeight(uv, front.xy, back.xy, outputScale);
                if (strength > 0.0 && insideHistory(front.xy)) {
                    let trust = textureLoad(previousConfidenceTex, historyPixel(front.xy, outputSize), 0).r;
                    let age = u32(round(trust * 255.0)) >> 6u;
                    let backgroundReceiver = sameDepthLayer(footprint.farDepth, depth, taa.depthProjection.z);
                    let retain = age > 0u && (!backgroundReceiver || matched) &&
                        previousFootprintContains(back.xy + taa.jitter.zw, size, back.z);
                    let covered = sampleMovingCoverage(renderPosition, size);
                    if (!retain) { return ResolveOut(covered, observedCoverage(footprint, size, uv, outputScale, 0.25)); }
                    let old = sampleHistory(front.xy, outputScale);
                    let weight = min(taa.settings.x, 0.65) * strength;
                    let confidence = min(unpackConfidence(trust) + 0.25, 1.0);
                    let color = vec4f(max(old.rgb, vec3f(0.0)), clamp(old.a, 0.0, 1.0));
                    return ResolveOut(mix(covered, color, weight), observedCoverage(footprint, size, uv, outputScale, confidence));
                }
            }
            if (slow && !footprint.mixedDepth && metadata.r >= 0.25) {
                let locked = missedCoverage(metadata, historyPx, uv, historyUV, depth, expectedW, matched, size, outputScale, current, hasVelocity);
                if (locked.confidence.r > 0.0) { return locked; }
            }
        }
        if (!matched) {
            if (taa.depthProjection.w < 0.5 || depth == 1.0) { return ResolveOut(current, vec4f(0.0)); }
            let donorUV = dilateHistory(px, size, worldUV + taa.jitter.zw, surfaceW, centerMotion, visibleMover);
            if (donorUV.x < 0.0) { return ResolveOut(current, vec4f(0.0)); }
            historyUV = select((vec2f(historyPixel(donorUV, size)) + vec2f(0.5)) / vec2f(size),
                donorUV - taa.jitter.zw, TAA_UPSCALE);
            if (!insideHistory(historyUV)) { return ResolveOut(current, vec4f(0.0)); }
            previousTrust = textureLoad(previousConfidenceTex, historyPixel(historyUV, outputSize), 0).r;
            dilated = true;
        }
    }
    var low = vec4f(1e20);
    var high = vec4f(-1e20);
    var mean = vec4f(0.0);
    var square = vec4f(0.0);
    for (var y = -1; y <= 1; y = y + 1) {
        for (var x = -1; x <= 1; x = x + 1) {
            let s = textureLoad(currentTex, clamp(px + vec2i(x, y), vec2i(0), size - vec2i(1)), 0);
            let c = vec4f(toYCoCg(s.rgb), s.a);
            low = min(low, c); high = max(high, c); mean = mean + c / 9.0; square = square + c * c / 9.0;
        }
    }
    let sigma = sqrt(max(vec4f(0.0), square - mean * mean));
    low = max(low, mean - sigma * taa.settings.y);
    high = min(high, mean + sigma * taa.settings.y);
    let historyTexel = historyPixel(historyUV, outputSize);
    var historySample: vec4f;
    if (dilated) {
        historySample = textureLoad(historyTex, historyTexel, 0);
    } else if (reactive > 0.0) {
        historySample = textureSampleLevel(historyTex, linearSamp, historyUV, 0.0);
    } else {
        historySample = sampleHistory(historyUV, vec2f(outputSize));
    }
    let historySignal = vec4f(toYCoCg(historySample.rgb), historySample.a);
    let bounded = clamp(historySignal, low, high);
    var confidence = 0.0;
    var historyTrust = 1.0;
    var changeScale = 8.0;
    if (reactive == 0.0) {
        let previousConfidence = unpackConfidence(previousTrust);
        let clipped = abs(historySignal - bounded);
        let luminance = max(0.25, max(abs(historySignal.x), abs(bounded.x)));
        let colorChange = max(clipped.x, max(clipped.y, clipped.z)) / luminance;
        let agreement = 1.0 - smoothstep(0.08, 0.32, max(colorChange, clipped.a));
        let trust = previousConfidence * agreement;
        confidence = agreement * select(min(previousConfidence + 0.25, 1.0), previousConfidence * 0.75, dilated);
        historyTrust = mix(0.35, 1.0, previousConfidence) * agreement;
        changeScale = mix(8.0, 4.0, select(0.0, trust, visibleMover || dilated));
    }
    let motion = length((historyUV - uv) * vec2f(outputSize));
    let change = abs(bounded.x - toYCoCg(current.rgb).x);
    var weight = taa.settings.x * historyTrust * exp(-motion * 0.05) / (1.0 + change * changeScale) *
        (1.0 - reactive * 0.85) * select(1.0, 0.5, dilated);
    if (TAA_UPSCALE && reactive == 0.0 && !dilated) {
        let offset = renderPosition - vec2f(px);
        let support = max(0.25, 1.0 - 1.5 * dot(offset, offset));
        let supportedHistory = weight / (weight + (1.0 - weight) * support);
        weight = mix(weight, min(taa.settings.x, supportedHistory), confidence);
    }
    let color = vec4f(mix(current.rgb, fromYCoCg(bounded.rgb), weight), mix(current.a, bounded.a, weight));
    return ResolveOut(color, packConfidence(confidence, 0u));
}`;
}

function wgpuTAABlitWGSL(): string {
  return `
@group(0) @binding(0) var source: texture_2d<f32>;
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
    return textureLoad(source, vec2i(position.xy), 0);
}`;
}

// AMD FidelityFX RCAS pass for sharpening TAA's resolved output.
function wgpuTAARCASWGSL(): string {
  return `
struct TAARCASParams { strength: f32, clampLimit: f32, _p0: f32, _p1: f32 };
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> rcas: TAARCASParams;
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let dims = vec2i(textureDimensions(source));
    let px = clamp(vec2i(position.xy), vec2i(0), dims - vec2i(1));
    let cRaw = textureLoad(source, px, 0);
    let c = clamp(cRaw.rgb, vec3f(0.0), vec3f(1.0));
    let n = clamp(textureLoad(source, clamp(px + vec2i(0, -1), vec2i(0), dims - vec2i(1)), 0).rgb, vec3f(0.0), vec3f(1.0));
    let s = clamp(textureLoad(source, clamp(px + vec2i(0,  1), vec2i(0), dims - vec2i(1)), 0).rgb, vec3f(0.0), vec3f(1.0));
    let w = clamp(textureLoad(source, clamp(px + vec2i(-1, 0), vec2i(0), dims - vec2i(1)), 0).rgb, vec3f(0.0), vec3f(1.0));
    let e = clamp(textureLoad(source, clamp(px + vec2i( 1, 0), vec2i(0), dims - vec2i(1)), 0).rgb, vec3f(0.0), vec3f(1.0));
    let min4 = min(min(n, s), min(w, e));
    let max4 = max(max(n, s), max(w, e));
    let hitMin = min(min4, c) / max(4.0 * max4, vec3f(1e-4));
    let hitMax = (vec3f(1.0) - max(max4, c)) / max(4.0 * (vec3f(1.0) - min4), vec3f(1e-4));
    let lobe3 = min(hitMin, hitMax);
    let limit = clamp(0.25 - 0.18 * clamp(rcas.clampLimit, 0.0, 1.0), 0.04, 0.25);
    let lobe = max(-limit, -min(lobe3.r, min(lobe3.g, lobe3.b)));
    let weight = clamp(lobe * clamp(rcas.strength, 0.0, 1.0), -0.24, 0.0);
    let outRGB = (c + weight * (n + s + w + e)) / (1.0 + 4.0 * weight);
    return vec4f(max(outRGB, vec3f(0.0)), cRaw.a);
}`;
}

const SCENE_WEBGPU_TAA_IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function sceneWebGPUTAAHalton(index: number, base: number): number {
  var value = 0, fraction = 1;
  while (index > 0) { fraction /= base; value += fraction * (index % base); index = Math.floor(index / base); }
  return value;
}

// sceneWebGPUTAAJitter offsets a WebGPU projection by a sub-pixel Halton
// sample and returns the uv-space offset that sample moves the image.
function sceneWebGPUTAAJitter(projection: Float32Array, offset: number, width: number, height: number, index: number, phases = 8) {
  var x = (sceneWebGPUTAAHalton(index % phases + 1, 2) - 0.5) * 2 / Math.max(1, width);
  var y = (sceneWebGPUTAAHalton(index % phases + 1, 3) - 0.5) * 2 / Math.max(1, height);
  for (var column = 0; column < 4; column++) {
    projection[offset + column * 4] += x * projection[offset + column * 4 + 3];
    projection[offset + column * 4 + 1] += y * projection[offset + column * 4 + 3];
  }
  // Clip x moves uv x by x / 2; clip y moves uv y by -y / 2.
  return [x * 0.5, -y * 0.5];
}

function sceneWebGPUInvertMat4(m: Float32Array, out: Float32Array): boolean {
  var a = m, inv = out;
  inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10];
  inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10];
  inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9];
  inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9];
  inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10];
  inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10];
  inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9];
  inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9];
  inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6];
  inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6];
  inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5];
  inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5];
  inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6];
  inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6];
  inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5];
  inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5];
  var det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12];
  if (!det || !isFinite(det)) return false;
  for (var i = 0; i < 16; i++) inv[i] /= det;
  return true;
}

// sceneWebGPUTAAWaterRegions packs the ocean band and up to four pools.
function sceneWebGPUTAAWaterRegions(bundle: any, out: Float32Array, offset: number) {
  var ocean = bundle && bundle.environment && bundle.environment.ocean;
  out[offset] = ocean ? sceneNumber(ocean.level, 0) : 0;
  out[offset + 1] = ocean ? Math.max(0.05, sceneNumber(ocean.waveHeight, 0.8) * 0.75) : 0;
  out[offset + 2] = ocean ? 1 : 0;
  out[offset + 3] = 0;
  var pools = Array.isArray(bundle && bundle.waterSystems) ? bundle.waterSystems : [];
  for (var k = 0; k < 4; k++) {
    var pool = pools[k], base = offset + 4 + k * 4;
    out[base] = pool ? Math.max(0.001, sceneNumber(pool.poolWidth, 1)) : 0;
    out[base + 1] = pool ? Math.max(0.001, sceneNumber(pool.poolLength, 1)) : 0;
    out[base + 2] = pool ? 0.2 * Math.max(0.001, sceneNumber(pool.poolHeight, 1)) + 0.02 : 0;
    out[base + 3] = pool ? 1 : 0;
  }
}

function taaDestroyTargets(st: any) {
  for (var i = 0; i < st.history.length; i++) {
    st.history[i].texture.destroy();
    st.history[i].confidenceTexture.destroy();
  }
  if (st.velocity) st.velocity.destroy();
  if (st.velocityDepth) st.velocityDepth.destroy();
  st.history = []; st.reconstructed = st.velocity = st.velocityDepth = st.velocityView = null; st.valid = false;
  taaReleaseDepthHistory(st);
}
function taaReleaseDepthHistory(st: any) {
  st.spareDepth?.destroy();
  st.spareDepth = st.spareDepthView = st.previousDepthView = null;
}
function taaMainDepthView(st: any, main: any) {
  if (!st.active || !st.taa || !st.valid || main !== st.previousDepthView) return main;
  if (!st.spareDepth) {
    st.spareDepth = st.resources().device.createTexture({ label: "gosx-taa-depth-history",
      size: [st.width, st.height, 1], sampleCount: st.samples, format: "depth24plus",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    st.spareDepthView = st.spareDepth.createView();
  }
  return st.spareDepthView;
}
function taaEnsureTargets(st: any, r: any, w: number, h: number, outputWidth: number, outputHeight: number) {
  if (st.velocity && st.taa === (st.history.length > 0) && w === st.width && h === st.height &&
      outputWidth === st.outputWidth && outputHeight === st.outputHeight) return;
  taaDestroyTargets(st);
  for (var i = 0; st.taa && i < 2; i++) {
    var texture = r.device.createTexture({ label: "gosx-taa-history", size: [outputWidth, outputHeight, 1], format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    var confidence = r.device.createTexture({ label: "gosx-taa-confidence", size: [outputWidth, outputHeight, 1], format: st.upscale ? "rgba8unorm" : "r8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    st.history.push({ texture: texture, view: texture.createView(), confidenceTexture: confidence, confidenceView: confidence.createView() });
  }
  st.velocity = r.device.createTexture({ label: "gosx-taa-velocity", size: [w, h, 1], format: "rgba16float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  st.velocityDepth = r.device.createTexture({ label: "gosx-taa-velocity-depth", size: [w, h, 1], format: "depth24plus",
    usage: GPUTextureUsage.RENDER_ATTACHMENT });
  st.velocityView = st.velocity.createView();
  st.width = w; st.height = h; st.outputWidth = outputWidth; st.outputHeight = outputHeight;
}
function taaPipeline(st: any, r: any, key: string, build: () => any) {
  return st.pipelines[key] || (st.pipelines[key] = build());
}
function taaResolvePipeline(st: any, r: any, ms: boolean, upscale: boolean) {
  return taaPipeline(st, r, (upscale ? "upscale" : "resolve") + (ms ? "ms" : ""), function() {
    var module = r.device.createShaderModule({ label: upscale ? "taa-upscale-resolve" : "taa-resolve", code: wgpuTAAResolveWGSL(ms, upscale) });
    var layout = r.device.createBindGroupLayout({ label: "gosx-taa-resolve", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: ms } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: ms } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
    ] });
    return { layout: layout, pipeline: wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-taa-resolve", layout: r.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module: module, entryPoint: "vertexMain" }, fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: "rgba16float" }, { format: upscale ? "rgba8unorm" : "r8unorm" }] },
      primitive: { topology: "triangle-list" } }) };
  });
}
function taaBlitPipeline(st: any, r: any, format: string) {
  return taaPipeline(st, r, "blit|" + format, function() {
    var module = r.device.createShaderModule({ label: "taa-blit", code: wgpuTAABlitWGSL() });
    var layout = r.device.createBindGroupLayout({ label: "gosx-taa-blit", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
    ] });
    return { layout: layout, pipeline: wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-taa-blit", layout: r.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module: module, entryPoint: "vertexMain" }, fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: format }] },
      primitive: { topology: "triangle-list" } }) };
  });
}
function taaVelocityPipeline(st: any, r: any) {
  return taaPipeline(st, r, "velocity", function() {
    var module = r.device.createShaderModule({ label: "taa-velocity", code: WGSL_TAA_VELOCITY });
    var layout = r.device.createBindGroupLayout({ label: "gosx-taa-mover", entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 144 } },
    ] });
    var position = function(location: number) { return { arrayStride: 12, attributes: [{ shaderLocation: location, offset: 0, format: "float32x3" }] }; };
    return { layout: layout, pipeline: wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-taa-velocity", layout: r.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module: module, entryPoint: "vertexMain", buffers: [position(0), position(1)] },
      fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list" }, depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" } }) };
  });
}
function taaMaskPipeline(st: any, r: any, ms: boolean) {
  return taaPipeline(st, r, "mask" + (ms ? "ms" : ""), function() {
    var code = [WGSL_FRAME_STRUCTS, "@group(0) @binding(0) var<uniform> frame: FrameUniforms;", "struct PointsUniforms {", WGSL_POINTS_UNIFORM_FIELDS, "};",
      "@group(3) @binding(0) var sceneDepth: " + (ms ? "texture_depth_multisampled_2d" : "texture_depth_2d") + ";", WGSL_POINTS_SHADE,
      "@fragment fn fragmentMain(in: PointsInput, @builtin(position) fragCoord: vec4f) -> @location(0) vec4f {",
      "    if (pointsShade(in).a < 0.05 || fragCoord.z > textureLoad(sceneDepth, vec2i(fragCoord.xy), 0)) { discard; }",
      "    return vec4f(0.0, 0.0, 0.0, 2.0);",
      "}"].join("\n");
    var depthLayout = r.device.createBindGroupLayout({ label: "gosx-taa-mask-depth", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: ms } },
    ] });
    var emptyLayout = r.device.createBindGroupLayout({ label: "gosx-taa-mask-empty", entries: [] });
    var emptyGroup = r.device.createBindGroup({ label: "gosx-taa-mask-empty", layout: emptyLayout, entries: [] });
    var module = r.device.createShaderModule({ label: "taa-particle-mask", code: code });
    return { depthLayout: depthLayout, emptyGroup: emptyGroup, pipeline: wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-taa-particle-mask",
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [r.frameLayout, emptyLayout, r.pointsLayout, depthLayout] }),
      vertex: { module: r.pointsVertex, entryPoint: "vertexMain", buffers: [] },
      fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: "rgba16float",
        blend: { color: { operation: "add", srcFactor: "zero", dstFactor: "one" }, alpha: { operation: "max", srcFactor: "one", dstFactor: "one" } } }] },
      primitive: { topology: "triangle-list" }, depthStencil: { format: "depth24plus", depthWriteEnabled: false, depthCompare: "always" } }) };
  });
}
function taaEnsureMoverBuffer(st: any, r: any, count: number) {
  if (st.moverBuffer && st.moverCapacity >= count) return;
  if (st.moverBuffer) st.moverBuffer.destroy();
  st.moverCapacity = Math.max(16, count * 2);
  st.moverBuffer = r.device.createBuffer({ label: "gosx-taa-movers", size: st.moverCapacity * 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
}
// drawMovers renders every retained or skinned mesh that moved since the
// previous frame and returns how many it drew.
function taaDrawMovers(st: any, r: any, pass: any, objects: any[]) {
  var list: any[] = [], scratch = new Float32Array(16), seen = new Set();
  for (var i = 0; i < objects.length; i++) {
    var obj = objects[i];
    if (!obj || obj.viewCulled || !obj.id) continue;
    // Skinned output is already in world space; retained meshes carry a model matrix.
    var skin = r.skinRecord(obj);
    var model = skin ? SCENE_WEBGPU_TAA_IDENTITY : obj.modelMatrix && obj.modelMatrix.length >= 16 ? obj.modelMatrix : null;
    if (!model || (!obj.retainedGeometry && !skin)) continue;
    seen.add(obj.id);
    var record = st.movers.get(obj.id);
    var moved = !record || skin || record.model.some(function(v: number, k: number) { return v !== model[k]; });
    if (st.valid && record && moved) list.push({ obj: obj, skin: skin, model: model, previous: record.model.slice() });
    if (!record) st.movers.set(obj.id, record = { model: new Float32Array(16), previousSkin: null });
    record.model.set(model);
  }
  st.movers.forEach(function(_value: any, id: any) { if (!seen.has(id)) st.movers.delete(id); });
  if (!list.length) return 0;
  taaEnsureMoverBuffer(st, r, list.length);
  var vp = taaVelocityPipeline(st, r), data = new Float32Array(64);
  data[32] = 2 * st.jitter[0]; data[33] = -2 * st.jitter[1];
  var group = r.device.createBindGroup({ layout: vp.layout, entries: [{ binding: 0, resource: { buffer: st.moverBuffer, size: 144 } }] });
  pass.setPipeline(wgpuRequirePipeline(vp.pipeline));
  var drawn = 0;
  for (var m = 0; m < list.length; m++) {
    var item = list[m];
    sceneMat4MultiplyInto(scratch, st.viewProjection, item.model); data.set(scratch, 0);
    sceneMat4MultiplyInto(scratch, st.previousViewProjection, item.previous); data.set(scratch, 16);
    r.device.queue.writeBuffer(st.moverBuffer, m * 256, data, 0, 36);
    pass.setBindGroup(0, group, [m * 256]);
    if (item.skin) {
      const size = item.skin.count * 12, current = item.skin.outputBuffer, previous = r.previousSkin(item.obj);
      pass.setVertexBuffer(0, current, 0, size); pass.setVertexBuffer(1, previous?.size === size ? previous : current, 0, size);
    } else if (!r.bindPositions(pass, 0, item.obj) || !r.bindPositions(pass, 1, item.obj)) continue;
    var indexCount = r.bindIndices(pass, item.obj);
    if (indexCount > 0) pass.drawIndexed(indexCount); else pass.draw(item.obj.vertexCount);
    drawn += 1;
  }
  return drawn;
}
function taaDrawParticleMask(st: any, r: any, pass: any, records: any[], depthView: any, ms: boolean, frameGroup: any) {
  var mp = null, drawn = 0;
  for (var i = 0; i < (records || []).length; i++) {
    var system = records[i] && records[i].system;
    var cached = system && (system._gosxWGPUCPPointsBG || system._gosxWGPUCPSoftPointsBG);
    var blend = system && system.entry && system.entry.material && String(system.entry.material.blendMode || "").toLowerCase();
    if (!cached || !cached.bg || system.count <= 0 || (blend !== "alpha" && blend !== "additive")) continue;
    if (!mp) {
      mp = taaMaskPipeline(st, r, ms);
      pass.setPipeline(wgpuRequirePipeline(mp.pipeline));
      pass.setBindGroup(0, frameGroup);
      pass.setBindGroup(1, mp.emptyGroup);
      pass.setBindGroup(3, r.device.createBindGroup({ layout: mp.depthLayout, entries: [{ binding: 0, resource: depthView }] }));
    }
    pass.setBindGroup(2, cached.bg);
    pass.draw(6, system.count);
    drawn += 1;
  }
  return drawn;
}

// taaBeginFrame decides whether this frame accumulates history and, if so,
// jitters the projection already written to the frame uniforms.
function taaBeginFrame(st: any, effects: any[], frame: any): boolean {
  var effect = Array.isArray(effects) ? effects.find(function(e: any) { return e && e.kind === "taa"; }) : null;
  var blur = Array.isArray(effects) && effects.some(function(e: any) { return e && e.kind === "motionBlur"; });
  st.taa = !!effect; st.active = (!!effect || blur) && frame.postProcessing && frame.perspective;
  st.reconstructed = null; st.upscale = false;
  if (!st.active) { if (st.history.length || st.velocity) taaDestroyTargets(st); return false; }
  var r = st.resources();
  var outputWidth = effect?.upscale === true ? Math.max(frame.width, frame.outputWidth || frame.width) : frame.width;
  var outputHeight = effect?.upscale === true ? Math.max(frame.height, frame.outputHeight || frame.height) : frame.height;
  st.upscale = outputWidth > frame.width || outputHeight > frame.height;
  st.jitterPhases = Math.min(32, Math.ceil(8 * outputWidth * outputHeight / (frame.width * frame.height)));
  var nextStamp = JSON.stringify([effects, frame.width, frame.height, outputWidth, outputHeight, frame.samples]);
  var view = frame.view, eye = [-(view[0] * view[12] + view[1] * view[13] + view[2] * view[14]), -(view[4] * view[12] + view[5] * view[13] + view[6] * view[14]), -(view[8] * view[12] + view[9] * view[13] + view[10] * view[14])];
  var forward = [-view[2], -view[6], -view[10]];
  var cut = Math.hypot(eye[0] - st.previousEye[0], eye[1] - st.previousEye[1], eye[2] - st.previousEye[2]) > 2 ||
    forward[0] * st.previousForward[0] + forward[1] * st.previousForward[1] + forward[2] * st.previousForward[2] < 0.5;
  var projectionChanged = [0, 5, 10, 11, 14].some(function(k) { return Math.abs(frame.projection[frame.projectionOffset + k] - st.previousProjection[k]) > 1e-5; });
  if (st.stamp !== nextStamp || frame.now - st.lastAt > 250 || cut || projectionChanged || st.samples !== frame.samples) { if (st.valid) st.resets += 1; st.valid = false; }
  if (st.samples !== frame.samples || !st.taa) taaReleaseDepthHistory(st);
  st.stamp = nextStamp; st.lastAt = frame.now; st.samples = frame.samples;
  st.previousEye = eye; st.previousForward = forward;
  st.params[76] = st.valid ? st.previousProjection[10] : frame.projection[frame.projectionOffset + 10];
  st.params[77] = st.valid ? st.previousProjection[14] : frame.projection[frame.projectionOffset + 14];
  st.previousProjection.set(frame.projection.subarray(frame.projectionOffset, frame.projectionOffset + 16));
  taaEnsureTargets(st, r, frame.width, frame.height, outputWidth, outputHeight);
  st.stationary = st.upscale && st.valid && st.viewProjection.every((value: number, index: number) => value === frame.viewProjection[index]);
  st.previousViewProjection.set(st.viewProjection);
  st.viewProjection.set(frame.viewProjection);
  st.previousJitter = st.jitter;
  st.jitter = st.valid && st.taa ? sceneWebGPUTAAJitter(frame.projection, frame.projectionOffset, frame.width, frame.height, st.frameIndex, st.jitterPhases) : [0, 0];
  return st.valid && st.taa;
}

// taaResolve writes native history back into the scene target. Temporal
// upsampling hands its read-only, output-sized history view to post effects.
function taaResolve(st: any, encoder: any, effects: any[], frame: any) {
  if (!st.active || !st.velocity || (st.taa && !st.history.length)) return effects;
  var r = st.resources(), ms = frame.samples > 1;
  // Create every pipeline this frame may need at once, so they validate together and cost at most one pending frame.
  if (st.taa) { taaResolvePipeline(st, r, ms, st.upscale); if (!st.upscale) taaBlitPipeline(st, r, frame.colorFormat); }
  taaVelocityPipeline(st, r);
  if (Array.isArray(frame.particles) && frame.particles.length) taaMaskPipeline(st, r, ms);
  var effect = effects.find(function(e: any) { return e && e.kind === "taa"; }) || {};
  var vpass = encoder.beginRenderPass({ label: "gosx-taa-velocity",
    colorAttachments: [{ view: st.velocity.createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    depthStencilAttachment: { view: st.velocityDepth.createView(), depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "discard" } });
  st.moverCount = taaDrawMovers(st, r, vpass, frame.objects || []);
  var masked = st.valid ? taaDrawParticleMask(st, r, vpass, frame.particles, frame.depthView, ms, frame.frameGroup) : 0;
  vpass.end();
  if (!st.taa) { st.valid = true; return effects; } // velocity only, for motion blur
  if (!sceneWebGPUInvertMat4(st.viewProjection, st.inverse)) st.valid = false;
  if (st.valid && st.upscale && !st.stationary) {
    if (sceneWebGPUInvertMat4(st.previousViewProjection, st.previousInverse)) {
      sceneMat4MultiplyInto(st.previousToCurrent, st.viewProjection, st.previousInverse);
      st.params.set(st.previousToCurrent, 80);
    } else st.valid = false;
  }
  st.params.set(st.inverse, 0); st.params.set(st.viewProjection, 16); st.params.set(st.previousViewProjection, 32);
  st.params[48] = Math.max(0, Math.min(0.95, sceneNumber(effect.historyWeight, 0.9)));
  st.params[49] = Math.max(0.5, Math.min(3, sceneNumber(effect.clampGamma, 1)));
  st.params[50] = st.valid ? 1 : 0;
  // The resolve packs velocity presence and stationary unjittered camera into one uniform.
  st.params[51] = (st.moverCount + masked > 0 ? 1 : 0) | (st.stationary ? 2 : 0);
  var tolerance = sceneNumber(effect.depthThreshold, 0.01);
  st.params[78] = tolerance > 0 ? tolerance : 0.01;
  st.params[79] = st.moverCount > 0 ? 1 : 0;
  // Scene depth follows each frame's jitter even when output history does not.
  st.params[52] = st.jitter[0]; st.params[53] = st.jitter[1]; st.params[54] = st.previousJitter[0]; st.params[55] = st.previousJitter[1];
  sceneWebGPUTAAWaterRegions(frame.bundle, st.params, 56);
  if (!st.paramBuffer) st.paramBuffer = r.device.createBuffer({ label: "gosx-taa-params", size: st.params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  r.device.queue.writeBuffer(st.paramBuffer, 0, st.params);
  var target = st.history[st.historyIndex % 2], previous = st.history[(st.historyIndex + 1) % 2];
  var rp = taaResolvePipeline(st, r, ms, st.upscale);
  var group = r.device.createBindGroup({ layout: rp.layout, entries: [
    { binding: 0, resource: frame.colorView }, { binding: 1, resource: previous.view }, { binding: 2, resource: frame.depthView },
    { binding: 3, resource: st.velocity.createView() }, { binding: 4, resource: r.linearSampler }, { binding: 5, resource: { buffer: st.paramBuffer } },
    { binding: 6, resource: st.valid && st.previousDepthView ? st.previousDepthView : frame.depthView },
    { binding: 7, resource: previous.confidenceView },
  ] });
  var pass = encoder.beginRenderPass({ label: "gosx-taa-resolve", colorAttachments: [
    { view: target.view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } },
    { view: target.confidenceView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } },
  ] });
  pass.setPipeline(wgpuRequirePipeline(rp.pipeline)); pass.setBindGroup(0, group); pass.draw(3); pass.end();
  if (st.upscale) {
    st.reconstructed = target.view;
  } else {
    var bp = taaBlitPipeline(st, r, frame.colorFormat);
    var blit = encoder.beginRenderPass({ label: "gosx-taa-copy", colorAttachments: [{ view: frame.colorView, loadOp: "load", storeOp: "store" }] });
    blit.setPipeline(wgpuRequirePipeline(bp.pipeline));
    blit.setBindGroup(0, r.device.createBindGroup({ layout: bp.layout, entries: [{ binding: 0, resource: target.view }] }));
    blit.draw(3); blit.end();
  }
  var resolved = st.valid;
  st.previousDepthView = frame.depthView;
  st.valid = true; st.historyIndex += 1; st.frameIndex += 1;
  return resolved || st.upscale ? effects.filter(function(e: any) { return !e || e.kind !== "taa"; }) : effects;
}

// taaCapturePreviousSkins copies each skinned mesh's positions before this frame's skinning dispatch overwrites them. The copy belongs to the scene object (resourceOwner) on this device, not to the draw record rebuilt every frame.
function taaCapturePreviousSkins(st: any, encoder: any, objects: any[]) {
  if (!st.active || !st.valid) return;
  var r = st.resources();
  for (var i = 0; i < (objects || []).length; i++) {
    const obj = objects[i], skin = obj && !obj.viewCulled && r.skinRecord(obj); if (!skin) continue;
    const size = skin.count * 12, owner = obj.resourceOwner || obj; // The first stream is packed float32x3 positions.
    let previous = owner._gosxTAAPreviousSkin;
    if (!previous || previous.size !== size || owner._gosxTAAPreviousSkinDevice !== r.device) {
      previous?.destroy(); previous = owner._gosxTAAPreviousSkin = r.device.createBuffer({ label: "gosx-taa-previous-skin", size, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }); owner._gosxTAAPreviousSkinDevice = r.device;
    }
    if (st.previousSkinOwners) st.previousSkinOwners.add(owner);
    encoder.copyBufferToBuffer(skin.outputBuffer, 0, previous, 0, size);
  }
}

// wgpuCreateTemporalAA owns one renderer's history, jitter and velocity
// state. resources() returns the device, layouts and closure helpers the
// passes need; nothing is allocated until a frame asks for "taa".
function wgpuCreateTemporalAA(resources: () => any) {
  var st: any = {
    resources: resources, history: [], historyIndex: 0, width: 0, height: 0, samples: 0, valid: false,
    taa: false, upscale: false, reconstructed: null, outputWidth: 0, outputHeight: 0, jitterPhases: 8,
    velocityView: null, stamp: "", lastAt: -Infinity, frameIndex: 0, active: false, resets: 0, jitter: [0, 0], previousJitter: [0, 0],
    viewProjection: new Float32Array(16), previousViewProjection: new Float32Array(16), inverse: new Float32Array(16),
    previousInverse: new Float32Array(16), previousToCurrent: new Float32Array(16),
    previousEye: [0, 0, 0], previousForward: [0, 0, -1], previousProjection: new Float32Array(16),
    params: new Float32Array(96), paramBuffer: null, moverBuffer: null, moverCapacity: 0,
    spareDepth: null, spareDepthView: null, previousDepthView: null,
    velocity: null, velocityDepth: null, movers: new Map(), moverCount: 0, previousSkinOwners: new Set(), pipelines: {},
  };
  return {
    // prepare creates the TAA pipelines with the frame's other pipelines, so
    // a scene that asks for TAA costs no extra pending frame.
    prepare: function(effects: any[], postProcessing: boolean, samples: number, upscale = false, particleMask = false) {
      if (!postProcessing || !Array.isArray(effects) || !effects.some(function(e: any) { return e && (e.kind === "taa" || e.kind === "motionBlur"); })) return;
      var r = st.resources(); taaVelocityPipeline(st, r);
      if (effects.some(function(e: any) { return e && e.kind === "taa"; })) { taaResolvePipeline(st, r, samples > 1, upscale); if (!upscale) taaBlitPipeline(st, r, "rgba16float"); if (particleMask) taaMaskPipeline(st, r, samples > 1); }
    },
    beginFrame: function(effects: any[], frame: any): boolean { return taaBeginFrame(st, effects, frame); },
    selectDepthView: function(main: any) { return taaMainDepthView(st, main); },
    resolve: function(encoder: any, effects: any[], frame: any) { return taaResolve(st, encoder, effects, frame); },
    reconstructedView: function() { return st.reconstructed; },
    applyRCAS: function(encoder: any, inputView: any, outputView: any, strength = 0.5, clampLimit = 0.25, format = "rgba16float") {
      if (!encoder || !inputView || !outputView) return false;
      var r = st.resources();
      var key = "rcas:" + format;
      if (!st.pipelines[key]) {
        var layout = r.device.createBindGroupLayout({ label: "gosx-taa-rcas", entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        ] });
        var module = r.device.createShaderModule({ label: "taa-rcas", code: wgpuTAARCASWGSL() });
        st.pipelines[key] = { layout: layout, pipeline: wgpuCreateValidatedPipeline(r.device, "render", {
          label: "gosx-taa-rcas-" + format, layout: r.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
          vertex: { module: module, entryPoint: "vertexMain" },
          fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: format }] },
          primitive: { topology: "triangle-list" },
        }) };
      }
      if (!st.rcasBuffer) st.rcasBuffer = r.device.createBuffer({ label: "gosx-taa-rcas-params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      r.device.queue.writeBuffer(st.rcasBuffer, 0, new Float32Array([Math.max(0, Math.min(1, sceneNumber(strength, 0.5))), Math.max(0, Math.min(1, sceneNumber(clampLimit, 0.25))), 0, 0]));
      var rp = st.pipelines[key];
      var pass = encoder.beginRenderPass({ label: "gosx-taa-rcas", colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
      pass.setPipeline(wgpuRequirePipeline(rp.pipeline));
      pass.setBindGroup(0, r.device.createBindGroup({ layout: rp.layout, entries: [{ binding: 0, resource: inputView }, { binding: 1, resource: { buffer: st.rcasBuffer } }] }));
      pass.draw(3); pass.end();
      return true;
    },
    capturePreviousSkins: function(encoder: any, objects: any[]) { taaCapturePreviousSkins(st, encoder, objects); },
    velocityView: function() { return st.active && st.valid ? st.velocityView : null; },
    stats: function() { return {
      taaActive: st.active ? 1 : 0, taaHistoryValid: st.valid ? 1 : 0, taaMovers: st.moverCount, taaResets: st.resets,
      taaUpscaled: st.upscale ? 1 : 0, taaRenderWidth: st.width, taaRenderHeight: st.height,
      taaOutputWidth: st.outputWidth, taaOutputHeight: st.outputHeight, taaJitterPhases: st.jitterPhases,
    }; },
    dispose: function() { taaDestroyTargets(st); if (st.paramBuffer) st.paramBuffer.destroy(); if (st.moverBuffer) st.moverBuffer.destroy(); if (st.rcasBuffer) st.rcasBuffer.destroy(); st.paramBuffer = st.moverBuffer = st.rcasBuffer = null; st.movers.clear(); if (st.previousSkinOwners) { st.previousSkinOwners.forEach(function(owner: any) { if (owner && owner._gosxTAAPreviousSkin) { try { owner._gosxTAAPreviousSkin.destroy(); } catch (_err) {} owner._gosxTAAPreviousSkin = null; owner._gosxTAAPreviousSkinDevice = null; } }); st.previousSkinOwners.clear(); } },
  };
}
