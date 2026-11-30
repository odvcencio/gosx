(function(){"use strict";var _=window.__gosx_scene3d_api;if(!_){console.warn("[gosx] scene3d-postfx-webgpu chunk loaded without main scene3d bundle");return}var g=_.sceneNumber||function(t,r){var e=Number(t);return Number.isFinite(e)?e:r},B=_.sceneMat4MultiplyInto,S,U,W,N,I;function H(t){t&&(S=t.wgpuCreateValidatedPipeline,U=t.wgpuRequirePipeline,W=t.WGSL_FRAME_STRUCTS,N=t.WGSL_POINTS_SHADE,I=t.WGSL_POINTS_UNIFORM_FIELDS)}const Z=`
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
}`;function ee(t,r){return`
const TAA_UPSCALE = ${r?"true":"false"};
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
@group(0) @binding(2) var depthTex: ${t?"texture_depth_multisampled_2d":"texture_depth_2d"};
@group(0) @binding(3) var velocityTex: texture_2d<f32>;
@group(0) @binding(4) var linearSamp: sampler;
@group(0) @binding(5) var<uniform> taa: TAAParams;
@group(0) @binding(6) var previousDepthTex: ${t?"texture_depth_multisampled_2d":"texture_depth_2d"};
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
}`}function te(){return`
@group(0) @binding(0) var source: texture_2d<f32>;
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
    return textureLoad(source, vec2i(position.xy), 0);
}`}const re=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);function Y(t,r){for(var e=0,i=1;t>0;)i/=r,e+=i*(t%r),t=Math.floor(t/r);return e}function ie(t,r,e,i,a,o=8){for(var u=(Y(a%o+1,2)-.5)*2/Math.max(1,e),n=(Y(a%o+1,3)-.5)*2/Math.max(1,i),c=0;c<4;c++)t[r+c*4]+=u*t[r+c*4+3],t[r+c*4+1]+=n*t[r+c*4+3];return[u*.5,-n*.5]}function q(t,r){var e=t,i=r;i[0]=e[5]*e[10]*e[15]-e[5]*e[11]*e[14]-e[9]*e[6]*e[15]+e[9]*e[7]*e[14]+e[13]*e[6]*e[11]-e[13]*e[7]*e[10],i[4]=-e[4]*e[10]*e[15]+e[4]*e[11]*e[14]+e[8]*e[6]*e[15]-e[8]*e[7]*e[14]-e[12]*e[6]*e[11]+e[12]*e[7]*e[10],i[8]=e[4]*e[9]*e[15]-e[4]*e[11]*e[13]-e[8]*e[5]*e[15]+e[8]*e[7]*e[13]+e[12]*e[5]*e[11]-e[12]*e[7]*e[9],i[12]=-e[4]*e[9]*e[14]+e[4]*e[10]*e[13]+e[8]*e[5]*e[14]-e[8]*e[6]*e[13]-e[12]*e[5]*e[10]+e[12]*e[6]*e[9],i[1]=-e[1]*e[10]*e[15]+e[1]*e[11]*e[14]+e[9]*e[2]*e[15]-e[9]*e[3]*e[14]-e[13]*e[2]*e[11]+e[13]*e[3]*e[10],i[5]=e[0]*e[10]*e[15]-e[0]*e[11]*e[14]-e[8]*e[2]*e[15]+e[8]*e[3]*e[14]+e[12]*e[2]*e[11]-e[12]*e[3]*e[10],i[9]=-e[0]*e[9]*e[15]+e[0]*e[11]*e[13]+e[8]*e[1]*e[15]-e[8]*e[3]*e[13]-e[12]*e[1]*e[11]+e[12]*e[3]*e[9],i[13]=e[0]*e[9]*e[14]-e[0]*e[10]*e[13]-e[8]*e[1]*e[14]+e[8]*e[2]*e[13]+e[12]*e[1]*e[10]-e[12]*e[2]*e[9],i[2]=e[1]*e[6]*e[15]-e[1]*e[7]*e[14]-e[5]*e[2]*e[15]+e[5]*e[3]*e[14]+e[13]*e[2]*e[7]-e[13]*e[3]*e[6],i[6]=-e[0]*e[6]*e[15]+e[0]*e[7]*e[14]+e[4]*e[2]*e[15]-e[4]*e[3]*e[14]-e[12]*e[2]*e[7]+e[12]*e[3]*e[6],i[10]=e[0]*e[5]*e[15]-e[0]*e[7]*e[13]-e[4]*e[1]*e[15]+e[4]*e[3]*e[13]+e[12]*e[1]*e[7]-e[12]*e[3]*e[5],i[14]=-e[0]*e[5]*e[14]+e[0]*e[6]*e[13]+e[4]*e[1]*e[14]-e[4]*e[2]*e[13]-e[12]*e[1]*e[6]+e[12]*e[2]*e[5],i[3]=-e[1]*e[6]*e[11]+e[1]*e[7]*e[10]+e[5]*e[2]*e[11]-e[5]*e[3]*e[10]-e[9]*e[2]*e[7]+e[9]*e[3]*e[6],i[7]=e[0]*e[6]*e[11]-e[0]*e[7]*e[10]-e[4]*e[2]*e[11]+e[4]*e[3]*e[10]+e[8]*e[2]*e[7]-e[8]*e[3]*e[6],i[11]=-e[0]*e[5]*e[11]+e[0]*e[7]*e[9]+e[4]*e[1]*e[11]-e[4]*e[3]*e[9]-e[8]*e[1]*e[7]+e[8]*e[3]*e[5],i[15]=e[0]*e[5]*e[10]-e[0]*e[6]*e[9]-e[4]*e[1]*e[10]+e[4]*e[2]*e[9]+e[8]*e[1]*e[6]-e[8]*e[2]*e[5];var a=e[0]*i[0]+e[1]*i[4]+e[2]*i[8]+e[3]*i[12];if(!a||!isFinite(a))return!1;for(var o=0;o<16;o++)i[o]/=a;return!0}function ae(t,r,e){var i=t&&t.environment&&t.environment.ocean;r[e]=i?g(i.level,0):0,r[e+1]=i?Math.max(.05,g(i.waveHeight,.8)*.75):0,r[e+2]=i?1:0,r[e+3]=0;for(var a=Array.isArray(t&&t.waterSystems)?t.waterSystems:[],o=0;o<4;o++){var u=a[o],n=e+4+o*4;r[n]=u?Math.max(.001,g(u.poolWidth,1)):0,r[n+1]=u?Math.max(.001,g(u.poolLength,1)):0,r[n+2]=u?.2*Math.max(.001,g(u.poolHeight,1))+.02:0,r[n+3]=u?1:0}}function O(t){for(var r=0;r<t.history.length;r++)t.history[r].texture.destroy(),t.history[r].confidenceTexture.destroy();t.velocity&&t.velocity.destroy(),t.velocityDepth&&t.velocityDepth.destroy(),t.history=[],t.reconstructed=t.velocity=t.velocityDepth=t.velocityView=null,t.valid=!1,J(t)}function J(t){t.spareDepth?.destroy(),t.spareDepth=t.spareDepthView=t.previousDepthView=null}function oe(t,r){return!t.active||!t.taa||!t.valid||r!==t.previousDepthView?r:(t.spareDepth||(t.spareDepth=t.resources().device.createTexture({label:"gosx-taa-depth-history",size:[t.width,t.height,1],sampleCount:t.samples,format:"depth24plus",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),t.spareDepthView=t.spareDepth.createView()),t.spareDepthView)}function ne(t,r,e,i,a,o){if(!(t.velocity&&t.taa===t.history.length>0&&e===t.width&&i===t.height&&a===t.outputWidth&&o===t.outputHeight)){O(t);for(var u=0;t.taa&&u<2;u++){var n=r.device.createTexture({label:"gosx-taa-history",size:[a,o,1],format:"rgba16float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),c=r.device.createTexture({label:"gosx-taa-confidence",size:[a,o,1],format:t.upscale?"rgba8unorm":"r8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});t.history.push({texture:n,view:n.createView(),confidenceTexture:c,confidenceView:c.createView()})}t.velocity=r.device.createTexture({label:"gosx-taa-velocity",size:[e,i,1],format:"rgba16float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),t.velocityDepth=r.device.createTexture({label:"gosx-taa-velocity-depth",size:[e,i,1],format:"depth24plus",usage:GPUTextureUsage.RENDER_ATTACHMENT}),t.velocityView=t.velocity.createView(),t.width=e,t.height=i,t.outputWidth=a,t.outputHeight=o}}function z(t,r,e,i){return t.pipelines[e]||(t.pipelines[e]=i())}function j(t,r,e,i){return z(t,r,(i?"upscale":"resolve")+(e?"ms":""),function(){var a=r.device.createShaderModule({label:i?"taa-upscale-resolve":"taa-resolve",code:ee(e,i)}),o=r.device.createBindGroupLayout({label:"gosx-taa-resolve",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth",multisampled:e}},{binding:3,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}},{binding:4,visibility:GPUShaderStage.FRAGMENT,sampler:{type:"filtering"}},{binding:5,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}},{binding:6,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth",multisampled:e}},{binding:7,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}}]});return{layout:o,pipeline:S(r.device,"render",{label:"gosx-taa-resolve",layout:r.device.createPipelineLayout({bindGroupLayouts:[o]}),vertex:{module:a,entryPoint:"vertexMain"},fragment:{module:a,entryPoint:"fragmentMain",targets:[{format:"rgba16float"},{format:i?"rgba8unorm":"r8unorm"}]},primitive:{topology:"triangle-list"}})}})}function F(t,r,e){return z(t,r,"blit|"+e,function(){var i=r.device.createShaderModule({label:"taa-blit",code:te()}),a=r.device.createBindGroupLayout({label:"gosx-taa-blit",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}}]});return{layout:a,pipeline:S(r.device,"render",{label:"gosx-taa-blit",layout:r.device.createPipelineLayout({bindGroupLayouts:[a]}),vertex:{module:i,entryPoint:"vertexMain"},fragment:{module:i,entryPoint:"fragmentMain",targets:[{format:e}]},primitive:{topology:"triangle-list"}})}})}function R(t,r){return z(t,r,"velocity",function(){var e=r.device.createShaderModule({label:"taa-velocity",code:Z}),i=r.device.createBindGroupLayout({label:"gosx-taa-mover",entries:[{binding:0,visibility:GPUShaderStage.VERTEX,buffer:{type:"uniform",hasDynamicOffset:!0,minBindingSize:144}}]}),a=function(o){return{arrayStride:12,attributes:[{shaderLocation:o,offset:0,format:"float32x3"}]}};return{layout:i,pipeline:S(r.device,"render",{label:"gosx-taa-velocity",layout:r.device.createPipelineLayout({bindGroupLayouts:[i]}),vertex:{module:e,entryPoint:"vertexMain",buffers:[a(0),a(1)]},fragment:{module:e,entryPoint:"fragmentMain",targets:[{format:"rgba16float"}]},primitive:{topology:"triangle-list"},depthStencil:{format:"depth24plus",depthWriteEnabled:!0,depthCompare:"less"}})}})}function X(t,r,e){return z(t,r,"mask"+(e?"ms":""),function(){var i=[W,"@group(0) @binding(0) var<uniform> frame: FrameUniforms;","struct PointsUniforms {",I,"};","@group(3) @binding(0) var sceneDepth: "+(e?"texture_depth_multisampled_2d":"texture_depth_2d")+";",N,"@fragment fn fragmentMain(in: PointsInput, @builtin(position) fragCoord: vec4f) -> @location(0) vec4f {","    if (pointsShade(in).a < 0.05 || fragCoord.z > textureLoad(sceneDepth, vec2i(fragCoord.xy), 0)) { discard; }","    return vec4f(0.0, 0.0, 0.0, 2.0);","}"].join(`
`),a=r.device.createBindGroupLayout({label:"gosx-taa-mask-depth",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth",multisampled:e}}]}),o=r.device.createShaderModule({label:"taa-particle-mask",code:i});return{depthLayout:a,pipeline:S(r.device,"render",{label:"gosx-taa-particle-mask",layout:r.device.createPipelineLayout({bindGroupLayouts:[r.frameLayout,r.materialLayout,r.pointsLayout,a]}),vertex:{module:r.pointsVertex,entryPoint:"vertexMain",buffers:[]},fragment:{module:o,entryPoint:"fragmentMain",targets:[{format:"rgba16float",blend:{color:{operation:"add",srcFactor:"zero",dstFactor:"one"},alpha:{operation:"max",srcFactor:"one",dstFactor:"one"}}}]},primitive:{topology:"triangle-list"},depthStencil:{format:"depth24plus",depthWriteEnabled:!1,depthCompare:"always"}})}})}function ue(t,r,e){t.moverBuffer&&t.moverCapacity>=e||(t.moverBuffer&&t.moverBuffer.destroy(),t.moverCapacity=Math.max(16,e*2),t.moverBuffer=r.device.createBuffer({label:"gosx-taa-movers",size:t.moverCapacity*256,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}))}function le(t,r,e,i){for(var a=[],o=new Float32Array(16),u=new Set,n=0;n<i.length;n++){var c=i[n];if(!(!c||c.viewCulled||!c.id)){var l=r.skinRecord(c),p=l?re:c.modelMatrix&&c.modelMatrix.length>=16?c.modelMatrix:null;if(!(!p||!c.retainedGeometry&&!l)){u.add(c.id);var v=t.movers.get(c.id),d=!v||l||v.model.some(function(T,s){return T!==p[s]});t.valid&&v&&d&&a.push({obj:c,skin:l,model:p,previous:v.model.slice()}),v||t.movers.set(c.id,v={model:new Float32Array(16),previousSkin:null}),v.model.set(p)}}}if(t.movers.forEach(function(T,s){u.has(s)||t.movers.delete(s)}),!a.length)return 0;ue(t,r,a.length);var b=R(t,r),f=new Float32Array(64);f[32]=2*t.jitter[0],f[33]=-2*t.jitter[1];var w=r.device.createBindGroup({layout:b.layout,entries:[{binding:0,resource:{buffer:t.moverBuffer,size:144}}]});e.setPipeline(U(b.pipeline));for(var y=0,m=0;m<a.length;m++){var h=a[m];if(B(o,t.viewProjection,h.model),f.set(o,0),B(o,t.previousViewProjection,h.previous),f.set(o,16),r.device.queue.writeBuffer(t.moverBuffer,m*256,f,0,36),e.setBindGroup(0,w,[m*256]),h.skin){const T=h.skin.count*12,s=h.skin.outputBuffer,x=r.previousSkin(h.obj);e.setVertexBuffer(0,s,0,T),e.setVertexBuffer(1,x?.size===T?x:s,0,T)}else if(!r.bindPositions(e,0,h.obj)||!r.bindPositions(e,1,h.obj))continue;var M=r.bindIndices(e,h.obj);M>0?e.drawIndexed(M):e.draw(h.obj.vertexCount),y+=1}return y}function ce(t,r,e,i,a,o,u){for(var n=null,c=0,l=0;l<(i||[]).length;l++){var p=i[l]&&i[l].system,v=p&&(p._gosxWGPUCPPointsBG||p._gosxWGPUCPSoftPointsBG),d=p&&p.entry&&p.entry.material&&String(p.entry.material.blendMode||"").toLowerCase();!v||!v.bg||p.count<=0||d!=="alpha"&&d!=="additive"||(n||(n=X(t,r,o),e.setPipeline(U(n.pipeline)),e.setBindGroup(0,u),e.setBindGroup(1,r.materialGroup(),[0]),e.setBindGroup(3,r.device.createBindGroup({layout:n.depthLayout,entries:[{binding:0,resource:a}]}))),e.setBindGroup(2,v.bg),e.draw(6,p.count),c+=1)}return c}function se(t,r,e){var i=Array.isArray(r)?r.find(function(f){return f&&f.kind==="taa"}):null,a=Array.isArray(r)&&r.some(function(f){return f&&f.kind==="motionBlur"});if(t.taa=!!i,t.active=(!!i||a)&&e.postProcessing&&e.perspective,t.reconstructed=null,t.upscale=!1,!t.active)return(t.history.length||t.velocity)&&O(t),!1;var o=t.resources(),u=i?.upscale===!0?Math.max(e.width,e.outputWidth||e.width):e.width,n=i?.upscale===!0?Math.max(e.height,e.outputHeight||e.height):e.height;t.upscale=u>e.width||n>e.height,t.jitterPhases=Math.min(32,Math.ceil(8*u*n/(e.width*e.height)));var c=JSON.stringify([r,e.width,e.height,u,n,e.samples]),l=e.view,p=[-(l[0]*l[12]+l[1]*l[13]+l[2]*l[14]),-(l[4]*l[12]+l[5]*l[13]+l[6]*l[14]),-(l[8]*l[12]+l[9]*l[13]+l[10]*l[14])],v=[-l[2],-l[6],-l[10]],d=Math.hypot(p[0]-t.previousEye[0],p[1]-t.previousEye[1],p[2]-t.previousEye[2])>2||v[0]*t.previousForward[0]+v[1]*t.previousForward[1]+v[2]*t.previousForward[2]<.5,b=[0,5,10,11,14].some(function(f){return Math.abs(e.projection[e.projectionOffset+f]-t.previousProjection[f])>1e-5});return(t.stamp!==c||e.now-t.lastAt>250||d||b||t.samples!==e.samples)&&(t.valid&&(t.resets+=1),t.valid=!1),(t.samples!==e.samples||!t.taa)&&J(t),t.stamp=c,t.lastAt=e.now,t.samples=e.samples,t.previousEye=p,t.previousForward=v,t.params[76]=t.valid?t.previousProjection[10]:e.projection[e.projectionOffset+10],t.params[77]=t.valid?t.previousProjection[14]:e.projection[e.projectionOffset+14],t.previousProjection.set(e.projection.subarray(e.projectionOffset,e.projectionOffset+16)),ne(t,o,e.width,e.height,u,n),t.stationary=t.upscale&&t.valid&&t.viewProjection.every((f,w)=>f===e.viewProjection[w]),t.previousViewProjection.set(t.viewProjection),t.viewProjection.set(e.viewProjection),t.previousJitter=t.jitter,t.jitter=t.valid&&t.taa?ie(e.projection,e.projectionOffset,e.width,e.height,t.frameIndex,t.jitterPhases):[0,0],t.valid&&t.taa}function pe(t,r,e,i){if(!t.active||!t.velocity||t.taa&&!t.history.length)return e;var a=t.resources(),o=i.samples>1;t.taa&&(j(t,a,o,t.upscale),t.upscale||F(t,a,i.colorFormat)),R(t,a),Array.isArray(i.particles)&&i.particles.length&&X(t,a,o);var u=e.find(function(h){return h&&h.kind==="taa"})||{},n=r.beginRenderPass({label:"gosx-taa-velocity",colorAttachments:[{view:t.velocity.createView(),loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}}],depthStencilAttachment:{view:t.velocityDepth.createView(),depthLoadOp:"clear",depthClearValue:1,depthStoreOp:"discard"}});t.moverCount=le(t,a,n,i.objects||[]);var c=t.valid?ce(t,a,n,i.particles,i.depthView,o,i.frameGroup):0;if(n.end(),!t.taa)return t.valid=!0,e;q(t.viewProjection,t.inverse)||(t.valid=!1),t.valid&&t.upscale&&!t.stationary&&(q(t.previousViewProjection,t.previousInverse)?(B(t.previousToCurrent,t.viewProjection,t.previousInverse),t.params.set(t.previousToCurrent,80)):t.valid=!1),t.params.set(t.inverse,0),t.params.set(t.viewProjection,16),t.params.set(t.previousViewProjection,32),t.params[48]=Math.max(0,Math.min(.95,g(u.historyWeight,.9))),t.params[49]=Math.max(.5,Math.min(3,g(u.clampGamma,1))),t.params[50]=t.valid?1:0,t.params[51]=(t.moverCount+c>0?1:0)|(t.stationary?2:0);var l=g(u.depthThreshold,.01);t.params[78]=l>0?l:.01,t.params[79]=t.moverCount>0?1:0,t.params[52]=t.jitter[0],t.params[53]=t.jitter[1],t.params[54]=t.previousJitter[0],t.params[55]=t.previousJitter[1],ae(i.bundle,t.params,56),t.paramBuffer||(t.paramBuffer=a.device.createBuffer({label:"gosx-taa-params",size:t.params.byteLength,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})),a.device.queue.writeBuffer(t.paramBuffer,0,t.params);var p=t.history[t.historyIndex%2],v=t.history[(t.historyIndex+1)%2],d=j(t,a,o,t.upscale),b=a.device.createBindGroup({layout:d.layout,entries:[{binding:0,resource:i.colorView},{binding:1,resource:v.view},{binding:2,resource:i.depthView},{binding:3,resource:t.velocity.createView()},{binding:4,resource:a.linearSampler},{binding:5,resource:{buffer:t.paramBuffer}},{binding:6,resource:t.valid&&t.previousDepthView?t.previousDepthView:i.depthView},{binding:7,resource:v.confidenceView}]}),f=r.beginRenderPass({label:"gosx-taa-resolve",colorAttachments:[{view:p.view,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}},{view:p.confidenceView,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}}]});if(f.setPipeline(U(d.pipeline)),f.setBindGroup(0,b),f.draw(3),f.end(),t.upscale)t.reconstructed=p.view;else{var w=F(t,a,i.colorFormat),y=r.beginRenderPass({label:"gosx-taa-copy",colorAttachments:[{view:i.colorView,loadOp:"load",storeOp:"store"}]});y.setPipeline(U(w.pipeline)),y.setBindGroup(0,a.device.createBindGroup({layout:w.layout,entries:[{binding:0,resource:p.view}]})),y.draw(3),y.end()}var m=t.valid;return t.previousDepthView=i.depthView,t.valid=!0,t.historyIndex+=1,t.frameIndex+=1,m||t.upscale?e.filter(function(h){return!h||h.kind!=="taa"}):e}function ve(t,r,e){if(!(!t.active||!t.valid))for(var i=t.resources(),a=0;a<(e||[]).length;a++){const o=e[a],u=o&&!o.viewCulled&&i.skinRecord(o);if(!u)continue;const n=u.count*12,c=o.resourceOwner||o;let l=c._gosxTAAPreviousSkin;(!l||l.size!==n||c._gosxTAAPreviousSkinDevice!==i.device)&&(l?.destroy(),l=c._gosxTAAPreviousSkin=i.device.createBuffer({label:"gosx-taa-previous-skin",size:n,usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST}),c._gosxTAAPreviousSkinDevice=i.device),t.previousSkinOwners&&t.previousSkinOwners.add(c),r.copyBufferToBuffer(u.outputBuffer,0,l,0,n)}}function fe(t){var r={resources:t,history:[],historyIndex:0,width:0,height:0,samples:0,valid:!1,taa:!1,upscale:!1,reconstructed:null,outputWidth:0,outputHeight:0,jitterPhases:8,velocityView:null,stamp:"",lastAt:-1/0,frameIndex:0,active:!1,resets:0,jitter:[0,0],previousJitter:[0,0],viewProjection:new Float32Array(16),previousViewProjection:new Float32Array(16),inverse:new Float32Array(16),previousInverse:new Float32Array(16),previousToCurrent:new Float32Array(16),previousEye:[0,0,0],previousForward:[0,0,-1],previousProjection:new Float32Array(16),params:new Float32Array(96),paramBuffer:null,moverBuffer:null,moverCapacity:0,spareDepth:null,spareDepthView:null,previousDepthView:null,velocity:null,velocityDepth:null,movers:new Map,moverCount:0,previousSkinOwners:new Set,pipelines:{}};return{prepare:function(e,i,a,o=!1){if(!(!i||!Array.isArray(e)||!e.some(function(n){return n&&(n.kind==="taa"||n.kind==="motionBlur")}))){var u=r.resources();R(r,u),e.some(function(n){return n&&n.kind==="taa"})&&(j(r,u,a>1,o),o||F(r,u,"rgba16float"))}},beginFrame:function(e,i){return se(r,e,i)},selectDepthView:function(e){return oe(r,e)},resolve:function(e,i,a){return pe(r,e,i,a)},reconstructedView:function(){return r.reconstructed},capturePreviousSkins:function(e,i){ve(r,e,i)},velocityView:function(){return r.active&&r.valid?r.velocityView:null},stats:function(){return{taaActive:r.active?1:0,taaHistoryValid:r.valid?1:0,taaMovers:r.moverCount,taaResets:r.resets,taaUpscaled:r.upscale?1:0,taaRenderWidth:r.width,taaRenderHeight:r.height,taaOutputWidth:r.outputWidth,taaOutputHeight:r.outputHeight,taaJitterPhases:r.jitterPhases}},dispose:function(){O(r),r.paramBuffer&&r.paramBuffer.destroy(),r.moverBuffer&&r.moverBuffer.destroy(),r.paramBuffer=r.moverBuffer=null,r.movers.clear(),r.previousSkinOwners&&(r.previousSkinOwners.forEach(function(e){if(e&&e._gosxTAAPreviousSkin){try{e._gosxTAAPreviousSkin.destroy()}catch{}e._gosxTAAPreviousSkin=null,e._gosxTAAPreviousSkinDevice=null}}),r.previousSkinOwners.clear())}}}var de=["struct DOFParams {","    focusDistance: f32,","    aperture: f32,","    maxBlur: f32,","    near: f32,","    texelSize: vec2f,","    far: f32,","    _pad: f32,","};","@group(0) @binding(0) var inputTex: texture_2d<f32>;","@group(0) @binding(1) var inputSamp: sampler;","@group(0) @binding(2) var depthTex: texture_depth_2d;","@group(0) @binding(3) var<uniform> params: DOFParams;","const GOLDEN_ANGLE: f32 = 2.39996323;","const DOF_TAPS: i32 = 48;","fn linearDepthAt(uv: vec2f) -> f32 {","    let dims = vec2f(textureDimensions(depthTex));","    let d = textureLoad(depthTex, vec2i(clamp(uv * dims, vec2f(0.0), dims - vec2f(1.0))), 0);","    let z = d * 2.0 - 1.0;","    return (2.0 * params.near * params.far) / max(0.0001, params.far + params.near - z * (params.far - params.near));","}","fn cocOf(depth: f32, maxBlur: f32) -> f32 {","    return clamp(abs(depth - params.focusDistance) * params.aperture * maxBlur, 0.0, maxBlur);","}","@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {","    let maxBlur = clamp(params.maxBlur, 0.0, 64.0);","    let centerDepth = linearDepthAt(uv);","    let centerCoC = cocOf(centerDepth, maxBlur);","    var color = textureSampleLevel(inputTex, inputSamp, uv, 0.0).rgb;","    var total = 1.0;","    let stride = maxBlur * maxBlur / f32(2 * DOF_TAPS);","    var radius = stride;","    var angle = 0.0;","    for (var i = 0; i < DOF_TAPS; i = i + 1) {","        if (radius >= maxBlur || maxBlur < 0.5) { break; }","        let tapUV = uv + vec2f(cos(angle), sin(angle)) * params.texelSize * radius;","        let sampleColor = textureSampleLevel(inputTex, inputSamp, tapUV, 0.0).rgb;","        let sampleDepth = linearDepthAt(tapUV);","        var sampleCoC = cocOf(sampleDepth, maxBlur);","        if (sampleDepth > centerDepth) { sampleCoC = min(sampleCoC, centerCoC * 2.0); }","        color = color + mix(color / total, sampleColor, smoothstep(radius - 0.5, radius + 0.5, sampleCoC));","        total = total + 1.0;","        radius = radius + stride / radius;","        angle = angle + GOLDEN_ANGLE;","    }","    return vec4f(color / total, 1.0);","}"].join(`
`);function he(t,r,e,i){var a=r||{};return new Float32Array([Math.max(0,g(t.focusDistance,8)),g(t.aperture,.04),g(t.maxBlur,8),Math.max(1e-4,g(a.near,.1)),1/Math.max(1,e),1/Math.max(1,i),Math.max(.1,g(a.far,1e3)),0])}const xe=`
struct ExposureParams { dt: f32, minExposure: f32, maxExposure: f32, key: f32, speedUp: f32, speedDown: f32, compensation: f32, reset: f32 };
struct ExposureState { exposure: f32, averageLuminance: f32, valid: f32, pad: f32 };
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: ExposureParams;
@group(0) @binding(2) var<storage, read_write> state: ExposureState;
var<workgroup> sums: array<f32, 256>;
@compute @workgroup_size(256) fn measure(@builtin(local_invocation_index) index: u32) {
    let size = vec2f(textureDimensions(scene));
    var sum = 0.0;
    for (var k = 0u; k < 16u; k = k + 1u) {
        let cell = index * 16u + k;
        let grid = vec2f(f32(cell % 64u), f32(cell / 64u));
        let px = vec2i(min((grid + vec2f(0.5)) / 64.0 * size, size - vec2f(1.0)));
        let c = textureLoad(scene, px, 0).rgb;
        sum = sum + log2(max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0001));
    }
    sums[index] = sum;
    workgroupBarrier();
    for (var stride = 128u; stride > 0u; stride = stride / 2u) {
        if (index < stride) { sums[index] = sums[index] + sums[index + stride]; }
        workgroupBarrier();
    }
    if (index == 0u) {
        let average = exp2(sums[0] / 4096.0);
        let best = clamp(params.key / max(average, 0.0001) * exp2(params.compensation), params.minExposure, params.maxExposure);
        var current = state.exposure;
        if (params.reset > 0.5 || state.valid < 0.5 || !(current > 0.0)) { current = best; }
        let rate = select(params.speedDown, params.speedUp, best > current);
        state.exposure = current + (best - current) * (1.0 - exp(-max(params.dt, 0.0) * rate));
        state.averageLuminance = average;
        state.valid = 1.0;
    }
}`;function $(t){return`
struct ExposureState { exposure: f32, averageLuminance: f32, valid: f32, pad: f32 };
@group(0) @binding(0) var<storage, read> state: ExposureState;
${t?"@group(0) @binding(1) var source: texture_2d<f32>;":""}
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let e = state.exposure;
    ${t?"let color = textureLoad(source, vec2i(position.xy), 0); return vec4f(color.rgb * e, color.a);":"return vec4f(e, e, e, 1.0);"}
}`}function K(t){if(!t||typeof t!="object")return null;var r=function(o,u){var n=Number(o);return isFinite(n)&&n>0?n:u},e=r(t.minExposure,.1),i=r(t.maxExposure,8),a=Number(t.compensation);return{minExposure:Math.min(e,i),maxExposure:Math.max(e,i),key:r(t.key,.18),speedUp:r(t.speedUp,3),speedDown:r(t.speedDown,1),compensation:isFinite(a)?Math.max(-8,Math.min(8,a)):0}}function ge(t){var r=null,e=null,i=null,a=null,o=null,u=null,n=null,c=null,l=null,p=!1,v=!1,d=new Float32Array(8),b=-1,f=0,w={exposure:0,averageLuminance:0},y=null,m=!1;function h(s){if(!(v||r)){i=s.device.createBindGroupLayout({label:"gosx-exposure-measure",entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:"unfilterable-float"}},{binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"uniform"}},{binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}}]}),a=s.device.createBindGroupLayout({label:"gosx-exposure-apply",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"read-only-storage"}}]}),r=S(s.device,"compute",{label:"gosx-exposure-measure",layout:s.device.createPipelineLayout({bindGroupLayouts:[i]}),compute:{module:s.device.createShaderModule({label:"exposure-measure",code:xe}),entryPoint:"measure"}});var x=s.device.createShaderModule({label:"exposure-apply",code:$(!1)});e=S(s.device,"render",{label:"gosx-exposure-apply",layout:s.device.createPipelineLayout({bindGroupLayouts:[a]}),vertex:{module:x,entryPoint:"vertexMain"},fragment:{module:x,entryPoint:"fragmentMain",targets:[{format:"rgba16float",blend:{color:{operation:"add",srcFactor:"zero",dstFactor:"src"},alpha:{operation:"add",srcFactor:"zero",dstFactor:"one"}}}]},primitive:{topology:"triangle-list"}}),n=s.device.createBuffer({label:"gosx-exposure-state",size:16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST}),c=s.device.createBuffer({label:"gosx-exposure-params",size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),l=s.device.createBuffer({label:"gosx-exposure-readback",size:16,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})}}function M(s){if(!o){u=s.device.createBindGroupLayout({label:"gosx-exposure-apply-separate",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"read-only-storage"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}}]});var x=s.device.createShaderModule({label:"exposure-apply-separate",code:$(!0)});o=S(s.device,"render",{label:"gosx-exposure-apply-separate",layout:s.device.createPipelineLayout({bindGroupLayouts:[u]}),vertex:{module:x,entryPoint:"vertexMain"},fragment:{module:x,entryPoint:"fragmentMain",targets:[{format:"rgba16float"}]},primitive:{topology:"triangle-list"}})}}function T(s){var x=[g(s&&s.x,0),g(s&&s.y,0),g(s&&s.z,0)],P=!y||Math.hypot(x[0]-y[0],x[1]-y[1],x[2]-y[2])>2;return y=x,P}return{prepare:function(s,x,P=!1){if(x&&K(s&&s.autoExposure)){var L=t();h(L),P&&M(L)}},apply:function(s,x,P,L,k){var A=K(x&&x.autoExposure);if(v||!A||!P||!P.colorView)return m=!1,b=-1,!1;var C=t();h(C);var V=!!P.outputColorView;V&&M(C);var ye=b<0||k-b>250?0:(k-b)/1e3,be=T(L)||!m;m=!0,b=k,d[0]=ye,d[1]=A.minExposure,d[2]=A.maxExposure,d[3]=A.key,d[4]=A.speedUp,d[5]=A.speedDown,d[6]=A.compensation,d[7]=be?1:0,C.device.queue.writeBuffer(c,0,d);var G=s.beginComputePass({label:"gosx-exposure-measure"});G.setPipeline(U(r)),G.setBindGroup(0,C.device.createBindGroup({layout:i,entries:[{binding:0,resource:P.colorView},{binding:1,resource:{buffer:c}},{binding:2,resource:{buffer:n}}]})),G.dispatchWorkgroups(1),G.end();var E=s.beginRenderPass({label:"gosx-exposure-apply",colorAttachments:[{view:P.outputColorView||P.colorView,loadOp:V?"clear":"load",storeOp:"store"}]}),Q=[{binding:0,resource:{buffer:n}}];return V&&Q.push({binding:1,resource:P.colorView}),E.setPipeline(U(V?o:e)),E.setBindGroup(0,C.device.createBindGroup({layout:V?u:a,entries:Q})),E.draw(3),E.end(),f+=1,!v&&!p&&f%30===1&&l&&(p=me(C,n,l,s,function(){return v},function(Pe,we){w={exposure:Pe,averageLuminance:we}},function(){p=!1})),!0},stats:function(){return{autoExposure:m?Math.round(w.exposure*1e3)/1e3:0,autoExposureLuminance:m?w.averageLuminance:0}},dispose:function(){v=!0,m=!1,D(n),D(c),n=c=null,p||D(l),l=null,r=e=i=a=o=u=null}}}function D(t){if(t)try{t.destroy()}catch{}}function me(t,r,e,i,a,o,u){return typeof e.mapAsync!="function"?!1:(i.copyBufferToBuffer(r,0,e,0,16),(t.device.queue.onSubmittedWorkDone?t.device.queue.onSubmittedWorkDone():Promise.resolve()).then(function(){if(a()){D(e),u();return}return e.mapAsync(typeof GPUMapMode<"u"?GPUMapMode.READ:1).then(function(){if(a()){try{e.unmap()}catch{}D(e),u();return}var n=new Float32Array(e.getMappedRange().slice(0));e.unmap(),o(n[0],n[1]),u()})}).catch(function(){a()&&D(e),u()}),!0)}window.__gosx_scene3d_postfx_webgpu_api={temporalAA:function(t,r){return H(r),fe(t)},autoExposure:function(t,r){return H(r),ge(t)},dofFragment:de,dofParams:he}})();
