(function(){"use strict";var F=window.__gosx_scene3d_api;if(!F){console.warn("[gosx] scene3d-postfx-webgpu chunk loaded without main scene3d bundle");return}var x=F.sceneNumber||function(t,r){var e=Number(t);return Number.isFinite(e)?e:r},j=F.sceneMat4MultiplyInto,z,L,H,q,Y;function C(t){t&&(z=t.wgpuCreateValidatedPipeline,L=t.wgpuRequirePipeline,H=t.WGSL_FRAME_STRUCTS,q=t.WGSL_POINTS_SHADE,Y=t.WGSL_POINTS_UNIFORM_FIELDS)}const ue=`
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
}`;function ce(t,r){return`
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
}`}function pe(){return`
@group(0) @binding(0) var source: texture_2d<f32>;
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
    return textureLoad(source, vec2i(position.xy), 0);
}`}function fe(){return`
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
}`}const ve=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);function Z(t,r){for(var e=0,i=1;t>0;)i/=r,e+=i*(t%r),t=Math.floor(t/r);return e}function de(t,r,e,i,a,o=8){for(var l=(Z(a%o+1,2)-.5)*2/Math.max(1,e),n=(Z(a%o+1,3)-.5)*2/Math.max(1,i),u=0;u<4;u++)t[r+u*4]+=l*t[r+u*4+3],t[r+u*4+1]+=n*t[r+u*4+3];return[l*.5,-n*.5]}function X(t,r){var e=t,i=r;i[0]=e[5]*e[10]*e[15]-e[5]*e[11]*e[14]-e[9]*e[6]*e[15]+e[9]*e[7]*e[14]+e[13]*e[6]*e[11]-e[13]*e[7]*e[10],i[4]=-e[4]*e[10]*e[15]+e[4]*e[11]*e[14]+e[8]*e[6]*e[15]-e[8]*e[7]*e[14]-e[12]*e[6]*e[11]+e[12]*e[7]*e[10],i[8]=e[4]*e[9]*e[15]-e[4]*e[11]*e[13]-e[8]*e[5]*e[15]+e[8]*e[7]*e[13]+e[12]*e[5]*e[11]-e[12]*e[7]*e[9],i[12]=-e[4]*e[9]*e[14]+e[4]*e[10]*e[13]+e[8]*e[5]*e[14]-e[8]*e[6]*e[13]-e[12]*e[5]*e[10]+e[12]*e[6]*e[9],i[1]=-e[1]*e[10]*e[15]+e[1]*e[11]*e[14]+e[9]*e[2]*e[15]-e[9]*e[3]*e[14]-e[13]*e[2]*e[11]+e[13]*e[3]*e[10],i[5]=e[0]*e[10]*e[15]-e[0]*e[11]*e[14]-e[8]*e[2]*e[15]+e[8]*e[3]*e[14]+e[12]*e[2]*e[11]-e[12]*e[3]*e[10],i[9]=-e[0]*e[9]*e[15]+e[0]*e[11]*e[13]+e[8]*e[1]*e[15]-e[8]*e[3]*e[13]-e[12]*e[1]*e[11]+e[12]*e[3]*e[9],i[13]=e[0]*e[9]*e[14]-e[0]*e[10]*e[13]-e[8]*e[1]*e[14]+e[8]*e[2]*e[13]+e[12]*e[1]*e[10]-e[12]*e[2]*e[9],i[2]=e[1]*e[6]*e[15]-e[1]*e[7]*e[14]-e[5]*e[2]*e[15]+e[5]*e[3]*e[14]+e[13]*e[2]*e[7]-e[13]*e[3]*e[6],i[6]=-e[0]*e[6]*e[15]+e[0]*e[7]*e[14]+e[4]*e[2]*e[15]-e[4]*e[3]*e[14]-e[12]*e[2]*e[7]+e[12]*e[3]*e[6],i[10]=e[0]*e[5]*e[15]-e[0]*e[7]*e[13]-e[4]*e[1]*e[15]+e[4]*e[3]*e[13]+e[12]*e[1]*e[7]-e[12]*e[3]*e[5],i[14]=-e[0]*e[5]*e[14]+e[0]*e[6]*e[13]+e[4]*e[1]*e[14]-e[4]*e[2]*e[13]-e[12]*e[1]*e[6]+e[12]*e[2]*e[5],i[3]=-e[1]*e[6]*e[11]+e[1]*e[7]*e[10]+e[5]*e[2]*e[11]-e[5]*e[3]*e[10]-e[9]*e[2]*e[7]+e[9]*e[3]*e[6],i[7]=e[0]*e[6]*e[11]-e[0]*e[7]*e[10]-e[4]*e[2]*e[11]+e[4]*e[3]*e[10]+e[8]*e[2]*e[7]-e[8]*e[3]*e[6],i[11]=-e[0]*e[5]*e[11]+e[0]*e[7]*e[9]+e[4]*e[1]*e[11]-e[4]*e[3]*e[9]-e[8]*e[1]*e[7]+e[8]*e[3]*e[5],i[15]=e[0]*e[5]*e[10]-e[0]*e[6]*e[9]-e[4]*e[1]*e[10]+e[4]*e[2]*e[9]+e[8]*e[1]*e[6]-e[8]*e[2]*e[5];var a=e[0]*i[0]+e[1]*i[4]+e[2]*i[8]+e[3]*i[12];if(!a||!isFinite(a))return!1;for(var o=0;o<16;o++)i[o]/=a;return!0}function me(t,r,e){var i=t&&t.environment&&t.environment.ocean;r[e]=i?x(i.level,0):0,r[e+1]=i?Math.max(.05,x(i.waveHeight,.8)*.75):0,r[e+2]=i?1:0,r[e+3]=0;for(var a=Array.isArray(t&&t.waterSystems)?t.waterSystems:[],o=0;o<4;o++){var l=a[o],n=e+4+o*4;r[n]=l?Math.max(.001,x(l.poolWidth,1)):0,r[n+1]=l?Math.max(.001,x(l.poolLength,1)):0,r[n+2]=l?.2*Math.max(.001,x(l.poolHeight,1))+.02:0,r[n+3]=l?1:0}}function N(t){for(var r=0;r<t.history.length;r++)t.history[r].texture.destroy(),t.history[r].confidenceTexture.destroy();t.velocity&&t.velocity.destroy(),t.velocityDepth&&t.velocityDepth.destroy(),t.history=[],t.reconstructed=t.velocity=t.velocityDepth=t.velocityView=null,t.valid=!1,J(t)}function J(t){t.spareDepth?.destroy(),t.spareDepth=t.spareDepthView=t.previousDepthView=null}function ge(t,r){return!t.active||!t.taa||!t.valid||r!==t.previousDepthView?r:(t.spareDepth||(t.spareDepth=t.resources().device.createTexture({label:"gosx-taa-depth-history",size:[t.width,t.height,1],sampleCount:t.samples,format:"depth24plus",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),t.spareDepthView=t.spareDepth.createView()),t.spareDepthView)}function xe(t,r,e,i,a,o){if(!(t.velocity&&t.taa===t.history.length>0&&e===t.width&&i===t.height&&a===t.outputWidth&&o===t.outputHeight)){N(t);for(var l=0;t.taa&&l<2;l++){var n=r.device.createTexture({label:"gosx-taa-history",size:[a,o,1],format:"rgba16float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),u=r.device.createTexture({label:"gosx-taa-confidence",size:[a,o,1],format:t.upscale?"rgba8unorm":"r8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});t.history.push({texture:n,view:n.createView(),confidenceTexture:u,confidenceView:u.createView()})}t.velocity=r.device.createTexture({label:"gosx-taa-velocity",size:[e,i,1],format:"rgba16float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),t.velocityDepth=r.device.createTexture({label:"gosx-taa-velocity-depth",size:[e,i,1],format:"depth24plus",usage:GPUTextureUsage.RENDER_ATTACHMENT}),t.velocityView=t.velocity.createView(),t.width=e,t.height=i,t.outputWidth=a,t.outputHeight=o}}function O(t,r,e,i){return t.pipelines[e]||(t.pipelines[e]=i())}function I(t,r,e,i){return O(t,r,(i?"upscale":"resolve")+(e?"ms":""),function(){var a=r.device.createShaderModule({label:i?"taa-upscale-resolve":"taa-resolve",code:ce(e,i)}),o=r.device.createBindGroupLayout({label:"gosx-taa-resolve",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth",multisampled:e}},{binding:3,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}},{binding:4,visibility:GPUShaderStage.FRAGMENT,sampler:{type:"filtering"}},{binding:5,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}},{binding:6,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth",multisampled:e}},{binding:7,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}}]});return{layout:o,pipeline:z(r.device,"render",{label:"gosx-taa-resolve",layout:r.device.createPipelineLayout({bindGroupLayouts:[o]}),vertex:{module:a,entryPoint:"vertexMain"},fragment:{module:a,entryPoint:"fragmentMain",targets:[{format:"rgba16float"},{format:i?"rgba8unorm":"r8unorm"}]},primitive:{topology:"triangle-list"}})}})}function W(t,r,e){return O(t,r,"blit|"+e,function(){var i=r.device.createShaderModule({label:"taa-blit",code:pe()}),a=r.device.createBindGroupLayout({label:"gosx-taa-blit",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}}]});return{layout:a,pipeline:z(r.device,"render",{label:"gosx-taa-blit",layout:r.device.createPipelineLayout({bindGroupLayouts:[a]}),vertex:{module:i,entryPoint:"vertexMain"},fragment:{module:i,entryPoint:"fragmentMain",targets:[{format:e}]},primitive:{topology:"triangle-list"}})}})}function k(t,r){return O(t,r,"velocity",function(){var e=r.device.createShaderModule({label:"taa-velocity",code:ue}),i=r.device.createBindGroupLayout({label:"gosx-taa-mover",entries:[{binding:0,visibility:GPUShaderStage.VERTEX,buffer:{type:"uniform",hasDynamicOffset:!0,minBindingSize:144}}]}),a=function(o){return{arrayStride:12,attributes:[{shaderLocation:o,offset:0,format:"float32x3"}]}};return{layout:i,pipeline:z(r.device,"render",{label:"gosx-taa-velocity",layout:r.device.createPipelineLayout({bindGroupLayouts:[i]}),vertex:{module:e,entryPoint:"vertexMain",buffers:[a(0),a(1)]},fragment:{module:e,entryPoint:"fragmentMain",targets:[{format:"rgba16float"}]},primitive:{topology:"triangle-list"},depthStencil:{format:"depth24plus",depthWriteEnabled:!0,depthCompare:"less"}})}})}function $(t,r,e){return O(t,r,"mask"+(e?"ms":""),function(){var i=[H,"@group(0) @binding(0) var<uniform> frame: FrameUniforms;","struct PointsUniforms {",Y,"};","@group(3) @binding(0) var sceneDepth: "+(e?"texture_depth_multisampled_2d":"texture_depth_2d")+";",q,"@fragment fn fragmentMain(in: PointsInput, @builtin(position) fragCoord: vec4f) -> @location(0) vec4f {","    if (pointsShade(in).a < 0.05 || fragCoord.z > textureLoad(sceneDepth, vec2i(fragCoord.xy), 0)) { discard; }","    return vec4f(0.0, 0.0, 0.0, 2.0);","}"].join(`
`),a=r.device.createBindGroupLayout({label:"gosx-taa-mask-depth",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth",multisampled:e}}]}),o=r.device.createShaderModule({label:"taa-particle-mask",code:i});return{depthLayout:a,pipeline:z(r.device,"render",{label:"gosx-taa-particle-mask",layout:r.device.createPipelineLayout({bindGroupLayouts:[r.frameLayout,r.materialLayout,r.pointsLayout,a]}),vertex:{module:r.pointsVertex,entryPoint:"vertexMain",buffers:[]},fragment:{module:o,entryPoint:"fragmentMain",targets:[{format:"rgba16float",blend:{color:{operation:"add",srcFactor:"zero",dstFactor:"one"},alpha:{operation:"max",srcFactor:"one",dstFactor:"one"}}}]},primitive:{topology:"triangle-list"},depthStencil:{format:"depth24plus",depthWriteEnabled:!1,depthCompare:"always"}})}})}function he(t,r,e){t.moverBuffer&&t.moverCapacity>=e||(t.moverBuffer&&t.moverBuffer.destroy(),t.moverCapacity=Math.max(16,e*2),t.moverBuffer=r.device.createBuffer({label:"gosx-taa-movers",size:t.moverCapacity*256,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}))}function ye(t,r,e,i){for(var a=[],o=new Float32Array(16),l=new Set,n=0;n<i.length;n++){var u=i[n];if(!(!u||u.viewCulled||!u.id)){var s=r.skinRecord(u),f=s?ve:u.modelMatrix&&u.modelMatrix.length>=16?u.modelMatrix:null;if(!(!f||!u.retainedGeometry&&!s)){l.add(u.id);var v=t.movers.get(u.id),g=!v||s||v.model.some(function(P,c){return P!==f[c]});t.valid&&v&&g&&a.push({obj:u,skin:s,model:f,previous:v.model.slice()}),v||t.movers.set(u.id,v={model:new Float32Array(16),previousSkin:null}),v.model.set(f)}}}if(t.movers.forEach(function(P,c){l.has(c)||t.movers.delete(c)}),!a.length)return 0;he(t,r,a.length);var p=k(t,r),y=new Float32Array(64);y[32]=2*t.jitter[0],y[33]=-2*t.jitter[1];var b=r.device.createBindGroup({layout:p.layout,entries:[{binding:0,resource:{buffer:t.moverBuffer,size:144}}]});e.setPipeline(L(p.pipeline));for(var T=0,w=0;w<a.length;w++){var d=a[w];if(j(o,t.viewProjection,d.model),y.set(o,0),j(o,t.previousViewProjection,d.previous),y.set(o,16),r.device.queue.writeBuffer(t.moverBuffer,w*256,y,0,36),e.setBindGroup(0,b,[w*256]),d.skin){const P=d.skin.count*12,c=d.skin.outputBuffer,h=r.previousSkin(d.obj);e.setVertexBuffer(0,c,0,P),e.setVertexBuffer(1,h?.size===P?h:c,0,P)}else if(!r.bindPositions(e,0,d.obj)||!r.bindPositions(e,1,d.obj))continue;var m=r.bindIndices(e,d.obj);m>0?e.drawIndexed(m):e.draw(d.obj.vertexCount),T+=1}return T}function be(t,r,e,i,a,o,l){for(var n=null,u=0,s=0;s<(i||[]).length;s++){var f=i[s]&&i[s].system,v=f&&(f._gosxWGPUCPPointsBG||f._gosxWGPUCPSoftPointsBG),g=f&&f.entry&&f.entry.material&&String(f.entry.material.blendMode||"").toLowerCase();!v||!v.bg||f.count<=0||g!=="alpha"&&g!=="additive"||(n||(n=$(t,r,o),e.setPipeline(L(n.pipeline)),e.setBindGroup(0,l),e.setBindGroup(1,r.materialGroup(),[0]),e.setBindGroup(3,r.device.createBindGroup({layout:n.depthLayout,entries:[{binding:0,resource:a}]}))),e.setBindGroup(2,v.bg),e.draw(6,f.count),u+=1)}return u}function Pe(t,r,e){var i=Array.isArray(r)?r.find(function(y){return y&&y.kind==="taa"}):null,a=Array.isArray(r)&&r.some(function(y){return y&&y.kind==="motionBlur"});if(t.taa=!!i,t.active=(!!i||a)&&e.postProcessing&&e.perspective,t.reconstructed=null,t.upscale=!1,!t.active)return(t.history.length||t.velocity)&&N(t),!1;var o=t.resources(),l=i?.upscale===!0?Math.max(e.width,e.outputWidth||e.width):e.width,n=i?.upscale===!0?Math.max(e.height,e.outputHeight||e.height):e.height;t.upscale=l>e.width||n>e.height,t.jitterPhases=Math.min(32,Math.ceil(8*l*n/(e.width*e.height)));var u=JSON.stringify([r,e.width,e.height,l,n,e.samples]),s=e.view,f=[-(s[0]*s[12]+s[1]*s[13]+s[2]*s[14]),-(s[4]*s[12]+s[5]*s[13]+s[6]*s[14]),-(s[8]*s[12]+s[9]*s[13]+s[10]*s[14])],v=[-s[2],-s[6],-s[10]],g=Math.hypot(f[0]-t.previousEye[0],f[1]-t.previousEye[1],f[2]-t.previousEye[2])>2||v[0]*t.previousForward[0]+v[1]*t.previousForward[1]+v[2]*t.previousForward[2]<.5,p=[0,5,10,11,14].some(function(y){return Math.abs(e.projection[e.projectionOffset+y]-t.previousProjection[y])>1e-5});return(t.stamp!==u||e.now-t.lastAt>250||g||p||t.samples!==e.samples)&&(t.valid&&(t.resets+=1),t.valid=!1),(t.samples!==e.samples||!t.taa)&&J(t),t.stamp=u,t.lastAt=e.now,t.samples=e.samples,t.previousEye=f,t.previousForward=v,t.params[76]=t.valid?t.previousProjection[10]:e.projection[e.projectionOffset+10],t.params[77]=t.valid?t.previousProjection[14]:e.projection[e.projectionOffset+14],t.previousProjection.set(e.projection.subarray(e.projectionOffset,e.projectionOffset+16)),xe(t,o,e.width,e.height,l,n),t.stationary=t.upscale&&t.valid&&t.viewProjection.every((y,b)=>y===e.viewProjection[b]),t.previousViewProjection.set(t.viewProjection),t.viewProjection.set(e.viewProjection),t.previousJitter=t.jitter,t.jitter=t.valid&&t.taa?de(e.projection,e.projectionOffset,e.width,e.height,t.frameIndex,t.jitterPhases):[0,0],t.valid&&t.taa}function we(t,r,e,i){if(!t.active||!t.velocity||t.taa&&!t.history.length)return e;var a=t.resources(),o=i.samples>1;t.taa&&(I(t,a,o,t.upscale),t.upscale||W(t,a,i.colorFormat)),k(t,a),Array.isArray(i.particles)&&i.particles.length&&$(t,a,o);var l=e.find(function(d){return d&&d.kind==="taa"})||{},n=r.beginRenderPass({label:"gosx-taa-velocity",colorAttachments:[{view:t.velocity.createView(),loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}}],depthStencilAttachment:{view:t.velocityDepth.createView(),depthLoadOp:"clear",depthClearValue:1,depthStoreOp:"discard"}});t.moverCount=ye(t,a,n,i.objects||[]);var u=t.valid?be(t,a,n,i.particles,i.depthView,o,i.frameGroup):0;if(n.end(),!t.taa)return t.valid=!0,e;X(t.viewProjection,t.inverse)||(t.valid=!1),t.valid&&t.upscale&&!t.stationary&&(X(t.previousViewProjection,t.previousInverse)?(j(t.previousToCurrent,t.viewProjection,t.previousInverse),t.params.set(t.previousToCurrent,80)):t.valid=!1),t.params.set(t.inverse,0),t.params.set(t.viewProjection,16),t.params.set(t.previousViewProjection,32),t.params[48]=Math.max(0,Math.min(.95,x(l.historyWeight,.9))),t.params[49]=Math.max(.5,Math.min(3,x(l.clampGamma,1))),t.params[50]=t.valid?1:0,t.params[51]=(t.moverCount+u>0?1:0)|(t.stationary?2:0);var s=x(l.depthThreshold,.01);t.params[78]=s>0?s:.01,t.params[79]=t.moverCount>0?1:0,t.params[52]=t.jitter[0],t.params[53]=t.jitter[1],t.params[54]=t.previousJitter[0],t.params[55]=t.previousJitter[1],me(i.bundle,t.params,56),t.paramBuffer||(t.paramBuffer=a.device.createBuffer({label:"gosx-taa-params",size:t.params.byteLength,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})),a.device.queue.writeBuffer(t.paramBuffer,0,t.params);var f=t.history[t.historyIndex%2],v=t.history[(t.historyIndex+1)%2],g=I(t,a,o,t.upscale),p=a.device.createBindGroup({layout:g.layout,entries:[{binding:0,resource:i.colorView},{binding:1,resource:v.view},{binding:2,resource:i.depthView},{binding:3,resource:t.velocity.createView()},{binding:4,resource:a.linearSampler},{binding:5,resource:{buffer:t.paramBuffer}},{binding:6,resource:t.valid&&t.previousDepthView?t.previousDepthView:i.depthView},{binding:7,resource:v.confidenceView}]}),y=r.beginRenderPass({label:"gosx-taa-resolve",colorAttachments:[{view:f.view,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}},{view:f.confidenceView,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}}]});if(y.setPipeline(L(g.pipeline)),y.setBindGroup(0,p),y.draw(3),y.end(),t.upscale)t.reconstructed=f.view;else{var b=W(t,a,i.colorFormat),T=r.beginRenderPass({label:"gosx-taa-copy",colorAttachments:[{view:i.colorView,loadOp:"load",storeOp:"store"}]});T.setPipeline(L(b.pipeline)),T.setBindGroup(0,a.device.createBindGroup({layout:b.layout,entries:[{binding:0,resource:f.view}]})),T.draw(3),T.end()}var w=t.valid;return t.previousDepthView=i.depthView,t.valid=!0,t.historyIndex+=1,t.frameIndex+=1,w||t.upscale?e.filter(function(d){return!d||d.kind!=="taa"}):e}function Te(t,r,e){if(!(!t.active||!t.valid))for(var i=t.resources(),a=0;a<(e||[]).length;a++){const o=e[a],l=o&&!o.viewCulled&&i.skinRecord(o);if(!l)continue;const n=l.count*12,u=o.resourceOwner||o;let s=u._gosxTAAPreviousSkin;(!s||s.size!==n||u._gosxTAAPreviousSkinDevice!==i.device)&&(s?.destroy(),s=u._gosxTAAPreviousSkin=i.device.createBuffer({label:"gosx-taa-previous-skin",size:n,usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST}),u._gosxTAAPreviousSkinDevice=i.device),t.previousSkinOwners&&t.previousSkinOwners.add(u),r.copyBufferToBuffer(l.outputBuffer,0,s,0,n)}}function Se(t){var r={resources:t,history:[],historyIndex:0,width:0,height:0,samples:0,valid:!1,taa:!1,upscale:!1,reconstructed:null,outputWidth:0,outputHeight:0,jitterPhases:8,velocityView:null,stamp:"",lastAt:-1/0,frameIndex:0,active:!1,resets:0,jitter:[0,0],previousJitter:[0,0],viewProjection:new Float32Array(16),previousViewProjection:new Float32Array(16),inverse:new Float32Array(16),previousInverse:new Float32Array(16),previousToCurrent:new Float32Array(16),previousEye:[0,0,0],previousForward:[0,0,-1],previousProjection:new Float32Array(16),params:new Float32Array(96),paramBuffer:null,moverBuffer:null,moverCapacity:0,spareDepth:null,spareDepthView:null,previousDepthView:null,velocity:null,velocityDepth:null,movers:new Map,moverCount:0,previousSkinOwners:new Set,pipelines:{}};return{prepare:function(e,i,a,o=!1){if(!(!i||!Array.isArray(e)||!e.some(function(n){return n&&(n.kind==="taa"||n.kind==="motionBlur")}))){var l=r.resources();k(r,l),e.some(function(n){return n&&n.kind==="taa"})&&(I(r,l,a>1,o),o||W(r,l,"rgba16float"))}},beginFrame:function(e,i){return Pe(r,e,i)},selectDepthView:function(e){return ge(r,e)},resolve:function(e,i,a){return we(r,e,i,a)},reconstructedView:function(){return r.reconstructed},applyRCAS:function(e,i,a,o=.5,l=.25,n="rgba16float"){if(!e||!i||!a)return!1;var u=r.resources(),s="rcas:"+n;if(!r.pipelines[s]){var f=u.device.createBindGroupLayout({label:"gosx-taa-rcas",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]}),v=u.device.createShaderModule({label:"taa-rcas",code:fe()});r.pipelines[s]={layout:f,pipeline:z(u.device,"render",{label:"gosx-taa-rcas-"+n,layout:u.device.createPipelineLayout({bindGroupLayouts:[f]}),vertex:{module:v,entryPoint:"vertexMain"},fragment:{module:v,entryPoint:"fragmentMain",targets:[{format:n}]},primitive:{topology:"triangle-list"}})}}r.rcasBuffer||(r.rcasBuffer=u.device.createBuffer({label:"gosx-taa-rcas-params",size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})),u.device.queue.writeBuffer(r.rcasBuffer,0,new Float32Array([Math.max(0,Math.min(1,x(o,.5))),Math.max(0,Math.min(1,x(l,.25))),0,0]));var g=r.pipelines[s],p=e.beginRenderPass({label:"gosx-taa-rcas",colorAttachments:[{view:a,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:1}}]});return p.setPipeline(L(g.pipeline)),p.setBindGroup(0,u.device.createBindGroup({layout:g.layout,entries:[{binding:0,resource:i},{binding:1,resource:{buffer:r.rcasBuffer}}]})),p.draw(3),p.end(),!0},capturePreviousSkins:function(e,i){Te(r,e,i)},velocityView:function(){return r.active&&r.valid?r.velocityView:null},stats:function(){return{taaActive:r.active?1:0,taaHistoryValid:r.valid?1:0,taaMovers:r.moverCount,taaResets:r.resets,taaUpscaled:r.upscale?1:0,taaRenderWidth:r.width,taaRenderHeight:r.height,taaOutputWidth:r.outputWidth,taaOutputHeight:r.outputHeight,taaJitterPhases:r.jitterPhases}},dispose:function(){N(r),r.paramBuffer&&r.paramBuffer.destroy(),r.moverBuffer&&r.moverBuffer.destroy(),r.rcasBuffer&&r.rcasBuffer.destroy(),r.paramBuffer=r.moverBuffer=r.rcasBuffer=null,r.movers.clear(),r.previousSkinOwners&&(r.previousSkinOwners.forEach(function(e){if(e&&e._gosxTAAPreviousSkin){try{e._gosxTAAPreviousSkin.destroy()}catch{}e._gosxTAAPreviousSkin=null,e._gosxTAAPreviousSkinDevice=null}}),r.previousSkinOwners.clear())}}}var Ae=["struct DOFParams {","    focusDistance: f32,","    aperture: f32,","    maxBlur: f32,","    near: f32,","    texelSize: vec2f,","    far: f32,","    _pad: f32,","};","@group(0) @binding(0) var inputTex: texture_2d<f32>;","@group(0) @binding(1) var inputSamp: sampler;","@group(0) @binding(2) var depthTex: texture_depth_2d;","@group(0) @binding(3) var<uniform> params: DOFParams;","const GOLDEN_ANGLE: f32 = 2.39996323;","const DOF_TAPS: i32 = 48;","fn linearDepthAt(uv: vec2f) -> f32 {","    let dims = vec2f(textureDimensions(depthTex));","    let d = textureLoad(depthTex, vec2i(clamp(uv * dims, vec2f(0.0), dims - vec2f(1.0))), 0);","    let z = d * 2.0 - 1.0;","    return (2.0 * params.near * params.far) / max(0.0001, params.far + params.near - z * (params.far - params.near));","}","fn cocOf(depth: f32, maxBlur: f32) -> f32 {","    return clamp(abs(depth - params.focusDistance) * params.aperture * maxBlur, 0.0, maxBlur);","}","@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {","    let maxBlur = clamp(params.maxBlur, 0.0, 64.0);","    let centerDepth = linearDepthAt(uv);","    let centerCoC = cocOf(centerDepth, maxBlur);","    var color = textureSampleLevel(inputTex, inputSamp, uv, 0.0).rgb;","    var total = 1.0;","    let stride = maxBlur * maxBlur / f32(2 * DOF_TAPS);","    var radius = stride;","    var angle = 0.0;","    for (var i = 0; i < DOF_TAPS; i = i + 1) {","        if (radius >= maxBlur || maxBlur < 0.5) { break; }","        let tapUV = uv + vec2f(cos(angle), sin(angle)) * params.texelSize * radius;","        let sampleColor = textureSampleLevel(inputTex, inputSamp, tapUV, 0.0).rgb;","        let sampleDepth = linearDepthAt(tapUV);","        var sampleCoC = cocOf(sampleDepth, maxBlur);","        if (sampleDepth > centerDepth) { sampleCoC = min(sampleCoC, centerCoC * 2.0); }","        color = color + mix(color / total, sampleColor, smoothstep(radius - 0.5, radius + 0.5, sampleCoC));","        total = total + 1.0;","        radius = radius + stride / radius;","        angle = angle + GOLDEN_ANGLE;","    }","    return vec4f(color / total, 1.0);","}"].join(`
`);function Me(t,r,e,i){var a=r||{};return new Float32Array([Math.max(0,x(t.focusDistance,8)),x(t.aperture,.04),x(t.maxBlur,8),Math.max(1e-4,x(a.near,.1)),1/Math.max(1,e),1/Math.max(1,i),Math.max(.1,x(a.far,1e3)),0])}const Ge=`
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
}`;function K(t){return`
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
}`}function Q(t){if(!t||typeof t!="object")return null;var r=function(o,l){var n=Number(o);return isFinite(n)&&n>0?n:l},e=r(t.minExposure,.1),i=r(t.maxExposure,8),a=Number(t.compensation);return{minExposure:Math.min(e,i),maxExposure:Math.max(e,i),key:r(t.key,.18),speedUp:r(t.speedUp,3),speedDown:r(t.speedDown,1),compensation:isFinite(a)?Math.max(-8,Math.min(8,a)):0}}function Ue(t){var r=null,e=null,i=null,a=null,o=null,l=null,n=null,u=null,s=null,f=!1,v=!1,g=new Float32Array(8),p=-1,y=0,b={exposure:0,averageLuminance:0},T=null,w=!1;function d(c){if(!(v||r)){i=c.device.createBindGroupLayout({label:"gosx-exposure-measure",entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:"unfilterable-float"}},{binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"uniform"}},{binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}}]}),a=c.device.createBindGroupLayout({label:"gosx-exposure-apply",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"read-only-storage"}}]}),r=z(c.device,"compute",{label:"gosx-exposure-measure",layout:c.device.createPipelineLayout({bindGroupLayouts:[i]}),compute:{module:c.device.createShaderModule({label:"exposure-measure",code:Ge}),entryPoint:"measure"}});var h=c.device.createShaderModule({label:"exposure-apply",code:K(!1)});e=z(c.device,"render",{label:"gosx-exposure-apply",layout:c.device.createPipelineLayout({bindGroupLayouts:[a]}),vertex:{module:h,entryPoint:"vertexMain"},fragment:{module:h,entryPoint:"fragmentMain",targets:[{format:"rgba16float",blend:{color:{operation:"add",srcFactor:"zero",dstFactor:"src"},alpha:{operation:"add",srcFactor:"zero",dstFactor:"one"}}}]},primitive:{topology:"triangle-list"}}),n=c.device.createBuffer({label:"gosx-exposure-state",size:16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST}),u=c.device.createBuffer({label:"gosx-exposure-params",size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),s=c.device.createBuffer({label:"gosx-exposure-readback",size:16,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})}}function m(c){if(!o){l=c.device.createBindGroupLayout({label:"gosx-exposure-apply-separate",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"read-only-storage"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}}]});var h=c.device.createShaderModule({label:"exposure-apply-separate",code:K(!0)});o=z(c.device,"render",{label:"gosx-exposure-apply-separate",layout:c.device.createPipelineLayout({bindGroupLayouts:[l]}),vertex:{module:h,entryPoint:"vertexMain"},fragment:{module:h,entryPoint:"fragmentMain",targets:[{format:"rgba16float"}]},primitive:{topology:"triangle-list"}})}}function P(c){var h=[x(c&&c.x,0),x(c&&c.y,0),x(c&&c.z,0)],S=!T||Math.hypot(h[0]-T[0],h[1]-T[1],h[2]-T[2])>2;return T=h,S}return{prepare:function(c,h,S=!1){if(h&&Q(c&&c.autoExposure)){var M=t();d(M),S&&m(M)}},apply:function(c,h,S,M,V){var G=Q(h&&h.autoExposure);if(v||!G||!S||!S.colorView)return w=!1,p=-1,!1;var U=t();d(U);var _=!!S.outputColorView;_&&m(U);var D=p<0||V-p>250?0:(V-p)/1e3,R=P(M)||!w;w=!0,p=V,g[0]=D,g[1]=G.minExposure,g[2]=G.maxExposure,g[3]=G.key,g[4]=G.speedUp,g[5]=G.speedDown,g[6]=G.compensation,g[7]=R?1:0,U.device.queue.writeBuffer(u,0,g);var A=c.beginComputePass({label:"gosx-exposure-measure"});A.setPipeline(L(r)),A.setBindGroup(0,U.device.createBindGroup({layout:i,entries:[{binding:0,resource:S.colorView},{binding:1,resource:{buffer:u}},{binding:2,resource:{buffer:n}}]})),A.dispatchWorkgroups(1),A.end();var E=c.beginRenderPass({label:"gosx-exposure-apply",colorAttachments:[{view:S.outputColorView||S.colorView,loadOp:_?"clear":"load",storeOp:"store"}]}),se=[{binding:0,resource:{buffer:n}}];return _&&se.push({binding:1,resource:S.colorView}),E.setPipeline(L(_?o:e)),E.setBindGroup(0,U.device.createBindGroup({layout:_?l:a,entries:se})),E.draw(3),E.end(),y+=1,!v&&!f&&y%30===1&&s&&(f=ze(U,n,s,c,function(){return v},function(We,ke){b={exposure:We,averageLuminance:ke}},function(){f=!1})),!0},stats:function(){return{autoExposure:w?Math.round(b.exposure*1e3)/1e3:0,autoExposureLuminance:w?b.averageLuminance:0}},dispose:function(){v=!0,w=!1,B(n),B(u),n=u=null,f||B(s),s=null,r=e=i=a=o=l=null}}}function B(t){if(t)try{t.destroy()}catch{}}function ze(t,r,e,i,a,o,l){return typeof e.mapAsync!="function"?!1:(i.copyBufferToBuffer(r,0,e,0,16),(t.device.queue.onSubmittedWorkDone?t.device.queue.onSubmittedWorkDone():Promise.resolve()).then(function(){if(a()){B(e),l();return}return e.mapAsync(typeof GPUMapMode<"u"?GPUMapMode.READ:1).then(function(){if(a()){try{e.unmap()}catch{}B(e),l();return}var n=new Float32Array(e.getMappedRange().slice(0));e.unmap(),o(n[0],n[1]),l()})}).catch(function(){a()&&B(e),l()}),!0)}const ee=["struct GTAOVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };","@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> GTAOVertexOut {","    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));","    var out: GTAOVertexOut;","    out.position = vec4f(p[i], 0.0, 1.0);","    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);","    return out;","}"].join(`
`),Le=["struct GTAOParams {","    invProj: mat4x4f,","    proj: mat4x4f,","    settings0: vec4f,","    settings1: vec4f,","    settings2: vec4f,","};","@group(0) @binding(0) var depthTex: texture_depth_2d;","@group(0) @binding(1) var<uniform> params: GTAOParams;","const GTAO_PI: f32 = 3.14159265;","const GTAO_HALF_PI: f32 = 1.57079633;","","fn gtaoDepthAt(px: vec2i, dims: vec2i) -> f32 {","    let c = clamp(px, vec2i(0), dims - vec2i(1));","    return textureLoad(depthTex, c, 0);","}","","fn gtaoViewPos(uv: vec2f, depth: f32) -> vec3f {","    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);","    let vp = params.invProj * ndc;","    return vp.xyz / max(abs(vp.w), 1e-6) * sign(vp.w);","}","","fn gtaoViewNormal(uv: vec2f, px: vec2i, dims: vec2i, p: vec3f) -> vec3f {","    let t = params.settings1.zw;","    let dl = gtaoDepthAt(px + vec2i(-1, 0), dims);","    let dr = gtaoDepthAt(px + vec2i(1, 0), dims);","    let dt = gtaoDepthAt(px + vec2i(0, -1), dims);","    let db = gtaoDepthAt(px + vec2i(0, 1), dims);","    let pl = gtaoViewPos(uv - vec2f(t.x, 0.0), dl);","    let pr = gtaoViewPos(uv + vec2f(t.x, 0.0), dr);","    let pt = gtaoViewPos(uv + vec2f(0.0, t.y), dt);","    let pb = gtaoViewPos(uv - vec2f(0.0, t.y), db);","    let dx = select(p - pl, pr - p, abs(pr.z - p.z) < abs(p.z - pl.z));","    let dy = select(p - pb, pt - p, abs(pt.z - p.z) < abs(p.z - pb.z));","    let n = cross(dx, dy);","    let len = length(n);","    if (len < 1e-6) { return vec3f(0.0, 0.0, 1.0); }","    var nn = n / len;","    let viewRay = select(p, vec3f(0.0, 0.0, -1.0), params.proj[2][3] == 0.0);","    if (dot(nn, viewRay) > 0.0) { nn = -nn; }","    return nn;","}","","fn gtaoIGN(px: vec2f, frame: f32) -> f32 {","    let p = px + vec2f(5.588238 * frame, 5.588238 * frame);","    return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));","}","","fn gtaoIntegrateArc(h: f32, n: f32) -> f32 {","    return 0.25 * (-cos(2.0 * h - n) + cos(n) + 2.0 * h * sin(n));","}","","@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {","    let dims = vec2i(textureDimensions(depthTex));","    let px = clamp(vec2i(pos.xy), vec2i(0), dims - vec2i(1));","    let centerDepth = gtaoDepthAt(px, dims);","    if (centerDepth >= 0.99999) { return vec4f(1.0, 1.0, 0.0, 1.0); }","    let viewPos = gtaoViewPos(uv, centerDepth);","    let viewNormal = gtaoViewNormal(uv, px, dims, viewPos);","    let V = normalize(-viewPos);","    let slices = i32(clamp(params.settings1.x, 1.0, 8.0));","    let steps = i32(clamp(params.settings1.y, 2.0, 12.0));","    let radiusPx = clamp(params.settings0.x, 1.0, 64.0);","    let falloff = max(params.settings0.w, 0.05);","    let bias = max(params.settings0.z, 0.0001);","    let screenRadius = clamp(radiusPx * 4.0, 4.0, 96.0);","    let viewRadius = max(0.15, abs(viewPos.z) * screenRadius * params.settings1.w / max(abs(params.proj[1][1]), 0.1));","    let phi0 = gtaoIGN(pos.xy, params.settings2.w) * GTAO_PI;","    let stepJitter = gtaoIGN(pos.xy + vec2f(17.0, 31.0), params.settings2.w);","    var visibilitySum = 0.0;","    for (var s = 0; s < slices; s = s + 1) {","        let phi = phi0 + (f32(s) / f32(slices)) * GTAO_PI;","        let omega = vec2f(cos(phi), sin(phi));","        let dirVec = vec3f(omega.x, -omega.y, 0.0);","        let axisRaw = cross(dirVec, V);","        let axisLen = length(axisRaw);","        let axisVec = select(vec3f(0.0, 1.0, 0.0), axisRaw / max(axisLen, 1e-5), axisLen > 1e-5);","        let orthoDir = cross(V, axisVec);","        let projNorm = viewNormal - axisVec * dot(viewNormal, axisVec);","        let projLen = length(projNorm);","        let cosNorm = clamp(dot(projNorm, V) / max(projLen, 1e-5), -1.0, 1.0);","        let nAngle = sign(dot(projNorm, orthoDir)) * acos(cosNorm);","        var maxCos1 = cos(clamp(nAngle - GTAO_HALF_PI, -GTAO_HALF_PI, 0.0));","        var maxCos2 = cos(clamp(nAngle + GTAO_HALF_PI, 0.0, GTAO_HALF_PI));","        for (var k = 0; k < steps; k = k + 1) {","            let t = (f32(k) + 0.15 + stepJitter * 0.7) / f32(steps);","            let sampleOffset = omega * (t * t * screenRadius) * params.settings1.zw;","            let uv1 = uv + sampleOffset;","            if (all(uv1 >= vec2f(0.0)) && all(uv1 <= vec2f(1.0))) {","                let px1 = clamp(vec2i(uv1 * vec2f(dims)), vec2i(0), dims - vec2i(1));","                let d1 = gtaoDepthAt(px1, dims);","                if (d1 < 0.99999) {","                    let delta1 = gtaoViewPos(uv1, d1) - viewPos;","                    let dist1 = length(delta1);","                    let fw1 = clamp(1.0 - (dist1 / (viewRadius * falloff)), 0.0, 1.0);","                    let sh1 = dot(delta1 / max(dist1, 1e-5), V) - bias;","                    maxCos1 = max(maxCos1, mix(maxCos1, sh1, fw1));","                }","            }","            let uv2 = uv - sampleOffset;","            if (all(uv2 >= vec2f(0.0)) && all(uv2 <= vec2f(1.0))) {","                let px2 = clamp(vec2i(uv2 * vec2f(dims)), vec2i(0), dims - vec2i(1));","                let d2 = gtaoDepthAt(px2, dims);","                if (d2 < 0.99999) {","                    let delta2 = gtaoViewPos(uv2, d2) - viewPos;","                    let dist2 = length(delta2);","                    let fw2 = clamp(1.0 - (dist2 / (viewRadius * falloff)), 0.0, 1.0);","                    let sh2 = dot(delta2 / max(dist2, 1e-5), V) - bias;","                    maxCos2 = max(maxCos2, mix(maxCos2, sh2, fw2));","                }","            }","        }","        let h1 = clamp(-acos(clamp(maxCos1, -1.0, 1.0)), nAngle - GTAO_HALF_PI, 0.0);","        let h2 = clamp( acos(clamp(maxCos2, -1.0, 1.0)), 0.0, nAngle + GTAO_HALF_PI);","        let unoccluded = gtaoIntegrateArc(nAngle - GTAO_HALF_PI, nAngle) + gtaoIntegrateArc(nAngle + GTAO_HALF_PI, nAngle);","        let sliceVis = (gtaoIntegrateArc(h1, nAngle) + gtaoIntegrateArc(h2, nAngle)) / max(unoccluded, 1e-4);","        visibilitySum = visibilitySum + clamp(sliceVis, 0.0, 1.0) * projLen;","    }","    let rawAO = clamp(visibilitySum / f32(slices), 0.0, 1.0);","    let ao = clamp(1.0 - (1.0 - rawAO) * clamp(params.settings0.y, 0.0, 2.0), 0.04, 1.0);","    return vec4f(ao, -viewPos.z, 0.0, 1.0);","}"].join(`
`),Ve=["struct GTAODenoiseParams {","    texelSize: vec2f,","    blurRadius: f32,","    indirectStrength: f32,","};","@group(0) @binding(0) var aoTex: texture_2d<f32>;","@group(0) @binding(1) var inputTex: texture_2d<f32>;","@group(0) @binding(2) var linearSamp: sampler;","@group(0) @binding(3) var<uniform> params: GTAODenoiseParams;","","@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {","    let centerAO = textureSampleLevel(aoTex, linearSamp, uv, 0.0);","    let sceneColor = textureSampleLevel(inputTex, linearSamp, uv, 0.0);","    let centerDepth = centerAO.g;","    let blur = clamp(params.blurRadius, 0.0, 2.0);","    var aoSum = centerAO.r;","    var weightSum = 1.0;","    if (blur > 0.01) {","        let stepUV = params.texelSize * blur;","        for (var y = -1; y <= 1; y = y + 1) {","            for (var x = -1; x <= 1; x = x + 1) {","                if (x == 0 && y == 0) { continue; }","                let s = textureSampleLevel(aoTex, linearSamp, clamp(uv + vec2f(f32(x), f32(y)) * stepUV, vec2f(0.0), vec2f(1.0)), 0.0);","                let depthDiff = abs(s.g - centerDepth) / max(centerDepth, 0.25);","                let spatialW = exp(-0.5 * f32(x * x + y * y));","                let depthW = exp(-depthDiff * 24.0);","                let w = spatialW * depthW;","                aoSum = aoSum + s.r * w;","                weightSum = weightSum + w;","            }","        }","    }","    let ao = clamp(aoSum / max(weightSum, 1e-4), 0.04, 1.0);","    // Indirect-only ambient attenuation: strongly attenuate ambient/shadowed","    // radiance while protecting bright direct lighting and specular highlights.","    let luma = dot(sceneColor.rgb, vec3f(0.2126, 0.7152, 0.0722));","    let directProtection = smoothstep(0.35, 1.85, luma) * clamp(params.indirectStrength, 0.0, 1.0);","    let effectiveAO = mix(ao, 1.0, directProtection * 0.78);","    return vec4f(sceneColor.rgb * effectiveAO, sceneColor.a);","}"].join(`
`);function te(t){return{create:t&&t.wgpuCreateValidatedPipeline||(typeof z=="function"?z:null),require:t&&t.wgpuRequirePipeline||(typeof L=="function"?L:null)}}function re(t,r,e,i){const a=te(i),o=(l,n)=>a.create?a.create(r,l,n):r.createRenderPipeline(n);if(t.linearSampler||(t.linearSampler=r.createSampler({magFilter:"linear",minFilter:"linear"})),!t.integrateLayout){t.integrateLayout=r.createBindGroupLayout({label:"gosx-gtao-integrate",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]});const l=r.createShaderModule({label:"gosx-gtao-integrate",code:ee+`
`+Le});t.integratePipeline=o("render",{label:"gosx-gtao-integrate",layout:r.createPipelineLayout({bindGroupLayouts:[t.integrateLayout]}),vertex:{module:l,entryPoint:"vertexMain"},fragment:{module:l,entryPoint:"fragmentMain",targets:[{format:"rg16float"}]},primitive:{topology:"triangle-list"}}),t.paramBuffer=r.createBuffer({label:"gosx-gtao-params",size:176,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})}if(!t.denoiseLayout||t.denoisePipeline?._format!==e){t.denoiseLayout||(t.denoiseLayout=r.createBindGroupLayout({label:"gosx-gtao-denoise",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:GPUShaderStage.FRAGMENT,sampler:{}},{binding:3,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]}),t.denoiseParamBuffer=r.createBuffer({label:"gosx-gtao-denoise-params",size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}));const l=r.createShaderModule({label:"gosx-gtao-denoise",code:ee+`
`+Ve});t.denoisePipeline=o("render",{label:"gosx-gtao-denoise",layout:r.createPipelineLayout({bindGroupLayouts:[t.denoiseLayout]}),vertex:{module:l,entryPoint:"vertexMain"},fragment:{module:l,entryPoint:"fragmentMain",targets:[{format:e}]},primitive:{topology:"triangle-list"}}),t.denoisePipeline&&(t.denoisePipeline._format=e)}}function _e(t,r){const e={integratePipeline:null,integrateLayout:null,denoisePipeline:null,denoiseLayout:null,paramBuffer:null,denoiseParamBuffer:null,aoTexture:null,aoView:null,linearSampler:null,aoW:0,aoH:0,frameCounter:0,disposed:!1},i=new Float32Array(16),a=new Float32Array(44),o=new Float32Array(4),l=te(r),n=s=>l.require?l.require(s):s;function u(s,f,v){e.aoTexture&&e.aoW===f&&e.aoH===v||(e.aoTexture&&e.aoTexture.destroy(),e.aoTexture=s.createTexture({label:"gosx-gtao-raw",size:[f,v,1],format:"rg16float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),e.aoView=e.aoTexture.createView(),e.aoW=f,e.aoH=v)}return{prepare:function(s="rgba16float"){e.disposed||re(e,t().device,s,r)},aoView:function(){return e.aoView},apply:function(s,f,v,g,p,y,b){if(e.disposed||!s||!f||!v||!g)return!1;const T=Math.max(1,(b&&b.width)|0||1),w=Math.max(1,(b&&b.height)|0||1),d=b&&b.outputFormat||"rgba16float",m=t().device;re(e,m,d,r),u(m,T,w),e.frameCounter=e.frameCounter+1&1023;const P=b&&b.projMatrix&&b.projMatrix.length>=16?b.projMatrix:ie(y,T/Math.max(1,w));ae(P,i),a.set(i.subarray(0,16),0),a.set(P.subarray(0,16),16),a[32]=x(p&&p.radius,4),a[33]=x(p&&p.intensity,.55),a[34]=x(p&&p.bias,.01),a[35]=x(p&&p.falloff,1),a[36]=x(p&&p.slices,3),a[37]=x(p&&p.steps,6),a[38]=1/T,a[39]=1/w,a[40]=Math.max(.001,x(y&&y.near,.1)),a[41]=Math.max(1,x(y&&y.far,1e3)),a[42]=x(p&&p.indirectStrength,1),a[43]=e.frameCounter,m.queue.writeBuffer(e.paramBuffer,0,a),o[0]=1/T,o[1]=1/w,o[2]=x(p&&p.bilateralBlur,1),o[3]=x(p&&p.indirectStrength,1),m.queue.writeBuffer(e.denoiseParamBuffer,0,o);const c=m.createBindGroup({layout:e.integrateLayout,entries:[{binding:0,resource:g},{binding:1,resource:{buffer:e.paramBuffer}}]}),h=s.beginRenderPass({label:"gosx-gtao-integrate",colorAttachments:[{view:e.aoView,loadOp:"clear",storeOp:"store",clearValue:{r:1,g:1,b:0,a:1}}]});h.setPipeline(n(e.integratePipeline)),h.setBindGroup(0,c),h.draw(3),h.end();const S=m.createBindGroup({layout:e.denoiseLayout,entries:[{binding:0,resource:e.aoView},{binding:1,resource:f},{binding:2,resource:e.linearSampler},{binding:3,resource:{buffer:e.denoiseParamBuffer}}]}),M=s.beginRenderPass({label:"gosx-gtao-denoise",colorAttachments:[{view:v,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:1}}]});return M.setPipeline(n(e.denoisePipeline)),M.setBindGroup(0,S),M.draw(3),M.end(),!0},dispose:function(){e.disposed=!0,e.aoTexture&&(e.aoTexture.destroy(),e.aoTexture=null,e.aoView=null),e.paramBuffer&&(e.paramBuffer.destroy(),e.paramBuffer=null),e.denoiseParamBuffer&&(e.denoiseParamBuffer.destroy(),e.denoiseParamBuffer=null),e.integratePipeline=null,e.denoisePipeline=null}}}function ie(t,r){const e=x(t&&t.fov,60)*Math.PI/180,i=Math.max(.01,x(t&&t.near,.1)),a=Math.max(i+1,x(t&&t.far,1e3)),o=1/Math.tan(e*.5),l=1/(i-a);return new Float32Array([o/Math.max(.01,r),0,0,0,0,o,0,0,0,0,a*l,-1,0,0,a*i*l,0])}function ae(t,r){const e=t[0],i=t[1],a=t[2],o=t[3],l=t[4],n=t[5],u=t[6],s=t[7],f=t[8],v=t[9],g=t[10],p=t[11],y=t[12],b=t[13],T=t[14],w=t[15],d=e*n-i*l,m=e*u-a*l,P=e*s-o*l,c=i*u-a*n,h=i*s-o*n,S=a*s-o*u,M=f*b-v*y,V=f*T-g*y,G=f*w-p*y,U=v*T-g*b,_=v*w-p*b,D=g*w-p*T,R=d*D-m*_+P*U+c*G-h*V+S*M;if(!R)return r.set(t),!1;const A=1/R;return r[0]=(n*D-u*_+s*U)*A,r[1]=(a*_-i*D-o*U)*A,r[2]=(b*S-T*h+w*c)*A,r[3]=(g*h-v*S-p*c)*A,r[4]=(u*G-l*D-s*V)*A,r[5]=(e*D-a*G+o*V)*A,r[6]=(T*P-y*S-w*m)*A,r[7]=(f*S-g*P+p*m)*A,r[8]=(l*_-n*G+s*M)*A,r[9]=(i*G-e*_-o*M)*A,r[10]=(y*h-b*P+w*d)*A,r[11]=(v*P-f*h-p*d)*A,r[12]=(n*V-l*U-u*M)*A,r[13]=(e*U-i*V+a*M)*A,r[14]=(b*m-y*c-T*d)*A,r[15]=(f*c-v*m+g*d)*A,!0}const oe=["struct SSRVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };","@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> SSRVertexOut {","    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));","    var out: SSRVertexOut;","    out.position = vec4f(p[i], 0.0, 1.0);","    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);","    return out;","}"].join(`
`),De=["@group(0) @binding(0) var depthTex: texture_depth_2d;","@group(0) @binding(1) var hizOut: texture_storage_2d<r32float, write>;","@compute @workgroup_size(8, 8) fn initHiZ(@builtin(global_invocation_id) gid: vec3u) {","    let dstDims = textureDimensions(hizOut);","    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }","    let srcDims = vec2i(textureDimensions(depthTex));","    let p = clamp(vec2i(gid.xy), vec2i(0), srcDims - vec2i(1));","    let d = textureLoad(depthTex, p, 0);","    textureStore(hizOut, vec2i(gid.xy), vec4f(d, 0.0, 0.0, 0.0));","}"].join(`
`),Be=["@group(0) @binding(0) var prevMip: texture_2d<f32>;","@group(0) @binding(1) var nextMip: texture_storage_2d<r32float, write>;","@compute @workgroup_size(8, 8) fn mipHiZ(@builtin(global_invocation_id) gid: vec3u) {","    let dstDims = textureDimensions(nextMip);","    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }","    let srcDims = vec2i(textureDimensions(prevMip));","    let base = vec2i(gid.xy) * 2;","    let d00 = textureLoad(prevMip, clamp(base, vec2i(0), srcDims - vec2i(1)), 0).r;","    let d10 = textureLoad(prevMip, clamp(base + vec2i(1, 0), vec2i(0), srcDims - vec2i(1)), 0).r;","    let d01 = textureLoad(prevMip, clamp(base + vec2i(0, 1), vec2i(0), srcDims - vec2i(1)), 0).r;","    let d11 = textureLoad(prevMip, clamp(base + vec2i(1, 1), vec2i(0), srcDims - vec2i(1)), 0).r;","    textureStore(nextMip, vec2i(gid.xy), vec4f(min(min(d00, d10), min(d01, d11)), 0.0, 0.0, 0.0));","}"].join(`
`),Ce=["struct SSRParams {","    proj: mat4x4f,","    invProj: mat4x4f,","    settings0: vec4f,","    settings1: vec4f,","    settings2: vec4f,","};","@group(0) @binding(0) var inputTex: texture_2d<f32>;","@group(0) @binding(1) var linearSamp: sampler;","@group(0) @binding(2) var depthTex: texture_depth_2d;","@group(0) @binding(3) var hizTex: texture_2d<f32>;","@group(0) @binding(4) var<uniform> params: SSRParams;","","fn ssrViewPos(uv: vec2f, depth: f32) -> vec3f {","    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);","    let vp = params.invProj * ndc;","    return vp.xyz / max(abs(vp.w), 1e-6) * sign(vp.w);","}","","fn ssrProjectUVDepth(viewPos: vec3f) -> vec3f {","    let clip = params.proj * vec4f(viewPos, 1.0);","    if (clip.w <= 0.0001) { return vec3f(-1.0); }","    let ndc = clip.xyz / clip.w;","    return vec3f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, ndc.z);","}","","fn ssrViewNormal(uv: vec2f, px: vec2i, dims: vec2i, p: vec3f) -> vec3f {","    let t = vec2f(params.settings1.w, params.settings2.x);","    let pl = ssrViewPos(uv - vec2f(t.x, 0.0), textureLoad(depthTex, clamp(px + vec2i(-1, 0), vec2i(0), dims - vec2i(1)), 0));","    let pr = ssrViewPos(uv + vec2f(t.x, 0.0), textureLoad(depthTex, clamp(px + vec2i(1, 0), vec2i(0), dims - vec2i(1)), 0));","    let pb = ssrViewPos(uv - vec2f(0.0, t.y), textureLoad(depthTex, clamp(px + vec2i(0, 1), vec2i(0), dims - vec2i(1)), 0));","    let pt = ssrViewPos(uv + vec2f(0.0, t.y), textureLoad(depthTex, clamp(px + vec2i(0, -1), vec2i(0), dims - vec2i(1)), 0));","    let dx = select(p - pl, pr - p, abs(pr.z - p.z) < abs(p.z - pl.z));","    let dy = select(p - pb, pt - p, abs(pt.z - p.z) < abs(p.z - pb.z));","    let n = cross(dx, dy);","    let len = length(n);","    if (len < 1e-6) { return vec3f(0.0, 0.0, 1.0); }","    var nn = n / len;","    if (dot(nn, p) > 0.0) { nn = -nn; }","    return nn;","}","","fn ssrReadHiZ(uv: vec2f, mip: i32) -> f32 {","    let maxMip = max(0, i32(params.settings2.y) - 1);","    let m = clamp(mip, 0, maxMip);","    let dims = vec2i(textureDimensions(hizTex, m));","    let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));","    return textureLoad(hizTex, px, m).r;","}","","fn ssrEdgeFade(uv: vec2f, fade: f32) -> f32 {","    let f = max(fade, 0.01);","    let d = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));","    return clamp(smoothstep(0.0, f, d), 0.0, 1.0);","}","","@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {","    let dims = vec2i(textureDimensions(depthTex));","    let px = clamp(vec2i(pos.xy), vec2i(0), dims - vec2i(1));","    let centerDepth = textureLoad(depthTex, px, 0);","    if (centerDepth >= 0.99999) { return vec4f(0.0, 0.0, 0.0, 0.0); }","    let viewPos = ssrViewPos(uv, centerDepth);","    let viewNormal = ssrViewNormal(uv, px, dims, viewPos);","    let V = normalize(viewPos);","    let R = normalize(reflect(V, viewNormal));","    if (R.z > 0.35) { return vec4f(0.0, 0.0, 0.0, 0.0); }","    let maxDist = clamp(params.settings0.x, 0.5, 256.0);","    let thickness = max(params.settings0.y, 0.005);","    let maxSteps = i32(clamp(params.settings1.x, 4.0, 64.0));","    let binarySteps = i32(clamp(params.settings1.y, 0.0, 12.0));","    let jitter = fract(52.9829189 * fract(dot(pos.xy + vec2f(params.settings2.z * 7.0), vec2f(0.06711056, 0.00583715))));","    let rayStart = viewPos + viewNormal * 0.03;","    var prevT = 0.0;","    var hitT = 0.0;","    var hitUV = vec2f(0.0);","    var hit = false;","    let hizMip = select(0, 1, params.settings2.y > 1.5);","    for (var i = 1; i <= maxSteps; i = i + 1) {","        let frac = (f32(i) - 0.5 + jitter * 0.5) / f32(maxSteps);","        let curT = frac * maxDist;","        let sampleView = rayStart + R * curT;","        if (sampleView.z >= -0.05) { break; }","        let proj = ssrProjectUVDepth(sampleView);","        if (proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0 || proj.z < 0.0 || proj.z > 1.0) { break; }","        let hizDepth = ssrReadHiZ(proj.xy, hizMip);","        if (proj.z > hizDepth) {","            let finePx = clamp(vec2i(proj.xy * vec2f(dims)), vec2i(0), dims - vec2i(1));","            let fineDepth = textureLoad(depthTex, finePx, 0);","            let sceneViewZ = ssrViewPos(proj.xy, fineDepth).z;","            let deltaZ = sceneViewZ - sampleView.z;","            if (deltaZ >= 0.0 && deltaZ < thickness && fineDepth < 0.99999) {","                hit = true;","                hitT = curT;","                hitUV = proj.xy;","                break;","            }","        }","        prevT = curT;","    }","    if (hit && binarySteps > 0) {","        var lo = prevT;","        var hi = hitT;","        for (var b = 0; b < binarySteps; b = b + 1) {","            let mid = 0.5 * (lo + hi);","            let midView = rayStart + R * mid;","            let midProj = ssrProjectUVDepth(midView);","            if (midProj.x < 0.0 || midProj.x > 1.0 || midProj.y < 0.0 || midProj.y > 1.0) { break; }","            let finePx = clamp(vec2i(midProj.xy * vec2f(dims)), vec2i(0), dims - vec2i(1));","            let fineDepth = textureLoad(depthTex, finePx, 0);","            let sceneViewZ = ssrViewPos(midProj.xy, fineDepth).z;","            if (sceneViewZ >= midView.z && fineDepth < 0.99999) {","                hi = mid;","                hitUV = midProj.xy;","                hitT = mid;","            } else {","                lo = mid;","            }","        }","    }","    if (!hit) { return vec4f(0.0, 0.0, 0.0, 0.0); }","    let edgeW = ssrEdgeFade(hitUV, params.settings1.z);","    let distW = 1.0 - smoothstep(maxDist * 0.65, maxDist, hitT);","    let NoV = clamp(dot(viewNormal, -V), 0.0, 1.0);","    let fresnel = 0.04 + 0.96 * pow(1.0 - NoV, 5.0);","    let confidence = clamp(edgeW * distW * fresnel, 0.0, 1.0);","    return vec4f(hitUV.x, hitUV.y, hitT / maxDist, confidence);","}"].join(`
`),Oe=["struct SSRResolveParams {","    settings0: vec4f,","};","@group(0) @binding(0) var ssrHitTex: texture_2d<f32>;","@group(0) @binding(1) var inputTex: texture_2d<f32>;","@group(0) @binding(2) var linearSamp: sampler;","@group(0) @binding(3) var<uniform> params: SSRResolveParams;","const SSR_DISK = array<vec2f, 5>(","    vec2f(0.0, 0.0), vec2f(0.7, 0.7), vec2f(-0.7, 0.7), vec2f(0.7, -0.7), vec2f(-0.7, -0.7)",");","","@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {","    let baseColor = textureSampleLevel(inputTex, linearSamp, uv, 0.0);","    let hit = textureSampleLevel(ssrHitTex, linearSamp, uv, 0.0);","    let confidence = hit.a;","    if (confidence <= 0.001) {","        // IBL fallback: miss or off-screen rays preserve existing scene/IBL lighting.","        return baseColor;","    }","    // Roughness cone blur scales sampling radius with hit distance and roughness limit.","    let coneRadius = clamp(params.settings0.w * hit.b * 12.0, 0.0, 8.0);","    let texel = params.settings0.xy;","    var reflSum = vec3f(0.0);","    for (var i = 0u; i < 5u; i = i + 1u) {","        let suv = clamp(hit.xy + SSR_DISK[i] * texel * coneRadius, vec2f(0.0), vec2f(1.0));","        reflSum = reflSum + textureSampleLevel(inputTex, linearSamp, suv, 0.0).rgb;","    }","    let reflColor = reflSum / 5.0;","    let roughnessFade = 1.0 - smoothstep(params.settings0.w * 0.7, max(params.settings0.w, 0.05), params.settings0.w * 0.5);","    let blendW = clamp(confidence * params.settings0.z * roughnessFade, 0.0, 0.95);","    // Blend SSR radiance with existing IBL/scene radiance proportionally to hit confidence.","    return vec4f(mix(baseColor.rgb, reflColor, blendW), baseColor.a);","}"].join(`
`);function ne(t){return{create:t&&t.wgpuCreateValidatedPipeline||(typeof z=="function"?z:null),require:t&&t.wgpuRequirePipeline||(typeof L=="function"?L:null)}}function le(t,r,e,i){const a=ne(i),o=(l,n)=>a.create?a.create(r,l,n):l==="compute"?r.createComputePipeline(n):r.createRenderPipeline(n);if(t.linearSampler||(t.linearSampler=r.createSampler({magFilter:"linear",minFilter:"linear"})),t.hizInitLayout||(t.hizInitLayout=r.createBindGroupLayout({label:"gosx-ssr-hiz-init",entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:"depth"}},{binding:1,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:"write-only",format:"r32float"}}]}),t.hizInitPipeline=o("compute",{label:"gosx-ssr-hiz-init",layout:r.createPipelineLayout({bindGroupLayouts:[t.hizInitLayout]}),compute:{module:r.createShaderModule({label:"gosx-ssr-hiz-init",code:De}),entryPoint:"initHiZ"}})),t.hizMipLayout||(t.hizMipLayout=r.createBindGroupLayout({label:"gosx-ssr-hiz-mip",entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:"unfilterable-float"}},{binding:1,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:"write-only",format:"r32float"}}]}),t.hizMipPipeline=o("compute",{label:"gosx-ssr-hiz-mip",layout:r.createPipelineLayout({bindGroupLayouts:[t.hizMipLayout]}),compute:{module:r.createShaderModule({label:"gosx-ssr-hiz-mip",code:Be}),entryPoint:"mipHiZ"}})),!t.traceLayout){t.traceLayout=r.createBindGroupLayout({label:"gosx-ssr-trace",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,sampler:{}},{binding:2,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"depth"}},{binding:3,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"unfilterable-float"}},{binding:4,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]});const l=r.createShaderModule({label:"gosx-ssr-trace",code:oe+`
`+Ce});t.tracePipeline=o("render",{label:"gosx-ssr-trace",layout:r.createPipelineLayout({bindGroupLayouts:[t.traceLayout]}),vertex:{module:l,entryPoint:"vertexMain"},fragment:{module:l,entryPoint:"fragmentMain",targets:[{format:"rgba16float"}]},primitive:{topology:"triangle-list"}}),t.paramBuffer=r.createBuffer({label:"gosx-ssr-params",size:176,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})}if(!t.resolveLayout||t.resolvePipeline?._format!==e){t.resolveLayout||(t.resolveLayout=r.createBindGroupLayout({label:"gosx-ssr-resolve",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:GPUShaderStage.FRAGMENT,sampler:{}},{binding:3,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]}),t.resolveParamBuffer=r.createBuffer({label:"gosx-ssr-resolve-params",size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}));const l=r.createShaderModule({label:"gosx-ssr-resolve",code:oe+`
`+Oe});t.resolvePipeline=o("render",{label:"gosx-ssr-resolve",layout:r.createPipelineLayout({bindGroupLayouts:[t.resolveLayout]}),vertex:{module:l,entryPoint:"vertexMain"},fragment:{module:l,entryPoint:"fragmentMain",targets:[{format:e}]},primitive:{topology:"triangle-list"}}),t.resolvePipeline&&(t.resolvePipeline._format=e)}}function Re(t,r,e,i,a,o,l){const n=e.beginComputePass({label:"gosx-ssr-hiz-init"});n.setPipeline(l(t.hizInitPipeline)),n.setBindGroup(0,r.createBindGroup({layout:t.hizInitLayout,entries:[{binding:0,resource:i},{binding:1,resource:t.hizViews[0]}]})),n.dispatchWorkgroups(Math.ceil(a/8),Math.ceil(o/8)),n.end();for(let u=1;u<t.hizMipCount;u++){const s=Math.max(1,a>>u),f=Math.max(1,o>>u),v=e.beginComputePass({label:"gosx-ssr-hiz-mip-"+u});v.setPipeline(l(t.hizMipPipeline)),v.setBindGroup(0,r.createBindGroup({layout:t.hizMipLayout,entries:[{binding:0,resource:t.hizViews[u-1]},{binding:1,resource:t.hizViews[u]}]})),v.dispatchWorkgroups(Math.ceil(s/8),Math.ceil(f/8)),v.end()}}function Ee(t,r){const e={hizInitPipeline:null,hizMipPipeline:null,hizInitLayout:null,hizMipLayout:null,tracePipeline:null,traceLayout:null,resolvePipeline:null,resolveLayout:null,paramBuffer:null,resolveParamBuffer:null,hizTexture:null,hizViews:[],hizAllView:null,hitTexture:null,hitView:null,linearSampler:null,curW:0,curH:0,hizMipCount:1,frameCounter:0,disposed:!1},i=new Float32Array(16),a=new Float32Array(44),o=new Float32Array(4),l=ne(r),n=s=>l.require?l.require(s):s;function u(s,f,v){if(!(e.hizTexture&&e.hitTexture&&e.curW===f&&e.curH===v)){e.hizTexture&&e.hizTexture.destroy(),e.hitTexture&&e.hitTexture.destroy(),e.hizMipCount=Math.max(1,Math.min(5,Math.floor(Math.log2(Math.max(2,f,v))))),e.hizTexture=s.createTexture({label:"gosx-ssr-hiz",size:[f,v,1],mipLevelCount:e.hizMipCount,format:"r32float",usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING}),e.hizViews=[];for(let g=0;g<e.hizMipCount;g++)e.hizViews.push(e.hizTexture.createView({baseMipLevel:g,mipLevelCount:1}));e.hizAllView=e.hizTexture.createView(),e.hitTexture=s.createTexture({label:"gosx-ssr-hit",size:[f,v,1],format:"rgba16float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),e.hitView=e.hitTexture.createView(),e.curW=f,e.curH=v}}return{prepare:function(s="rgba16float"){e.disposed||le(e,t().device,s,r)},apply:function(s,f,v,g,p,y,b){if(e.disposed||!s||!f||!v||!g)return!1;const T=Math.max(1,(b&&b.width)|0||1),w=Math.max(1,(b&&b.height)|0||1),d=b&&b.outputFormat||"rgba16float",m=t().device;le(e,m,d,r),u(m,T,w),e.frameCounter=e.frameCounter+1&1023,Re(e,m,s,g,T,w,n);const P=b&&b.projMatrix&&b.projMatrix.length>=16?b.projMatrix:ie(y,T/Math.max(1,w));ae(P,i),a.set(P.subarray(0,16),0),a.set(i.subarray(0,16),16),a[32]=x(p&&p.maxDistance,24),a[33]=x(p&&p.thickness,.25),a[34]=x(p&&p.roughnessLimit,.65),a[35]=x(p&&p.intensity,1),a[36]=x(p&&p.maxSteps,32),a[37]=x(p&&p.binarySteps,6),a[38]=x(p&&p.edgeFade,.15),a[39]=1/T,a[40]=1/w,a[41]=e.hizMipCount,a[42]=e.frameCounter,a[43]=.2,m.queue.writeBuffer(e.paramBuffer,0,a);const c=s.beginRenderPass({label:"gosx-ssr-trace",colorAttachments:[{view:e.hitView,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}}]});c.setPipeline(n(e.tracePipeline)),c.setBindGroup(0,m.createBindGroup({layout:e.traceLayout,entries:[{binding:0,resource:f},{binding:1,resource:e.linearSampler},{binding:2,resource:g},{binding:3,resource:e.hizAllView},{binding:4,resource:{buffer:e.paramBuffer}}]})),c.draw(3),c.end(),o[0]=1/T,o[1]=1/w,o[2]=x(p&&p.intensity,1),o[3]=x(p&&p.roughnessLimit,.65),m.queue.writeBuffer(e.resolveParamBuffer,0,o);const h=s.beginRenderPass({label:"gosx-ssr-resolve",colorAttachments:[{view:v,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:1}}]});return h.setPipeline(n(e.resolvePipeline)),h.setBindGroup(0,m.createBindGroup({layout:e.resolveLayout,entries:[{binding:0,resource:e.hitView},{binding:1,resource:f},{binding:2,resource:e.linearSampler},{binding:3,resource:{buffer:e.resolveParamBuffer}}]})),h.draw(3),h.end(),!0},dispose:function(){e.disposed=!0,e.hizTexture&&(e.hizTexture.destroy(),e.hizTexture=null,e.hizViews=[],e.hizAllView=null),e.hitTexture&&(e.hitTexture.destroy(),e.hitTexture=null,e.hitView=null),e.paramBuffer&&(e.paramBuffer.destroy(),e.paramBuffer=null),e.resolveParamBuffer&&(e.resolveParamBuffer.destroy(),e.resolveParamBuffer=null),e.hizInitPipeline=e.hizMipPipeline=e.tracePipeline=e.resolvePipeline=null}}}const qe=["struct WBOITAccumOutput { @location(0) accum: vec4f, @location(1) reveal: vec4f };",["// McGuire-Bavoil 2013 depth-weighted WBOIT weight, clamped to f16-safe range.","fn gosxWBOITWeight(viewZ: f32, alpha: f32, weightPower: f32, depthScale: f32) -> f32 {","    let a = clamp(alpha, 0.0, 1.0);","    let z = clamp(abs(viewZ) * max(depthScale, 0.001) * 0.01, 0.0, 1.0);","    let w = pow(min(1.0, a * 10.0) + 0.01, 3.0) * 1e4 * pow(max(0.05, 1.0 - z * 0.9), clamp(weightPower, 0.5, 8.0));","    return clamp(a * w, 0.01, 3000.0);","}"].join(`
`),"fn gosxWBOITOutputs(premulColor: vec3f, alpha: f32, viewZ: f32, weightPower: f32, depthScale: f32) -> WBOITAccumOutput {","    let a = clamp(alpha, 0.0, 1.0);","    let w = gosxWBOITWeight(viewZ, a, weightPower, depthScale);","    return WBOITAccumOutput(vec4f(premulColor * w, a * w), vec4f(a, 0.0, 0.0, 1.0));","}"].join(`
`),Fe=["struct WBOITVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };","@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> WBOITVertexOut {","    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));","    var out: WBOITVertexOut;","    out.position = vec4f(p[i], 0.0, 1.0);","    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);","    return out;","}"].join(`
`),je=["struct WBOITParams { opacity: f32, weightPower: f32, depthScale: f32, _pad: f32 };","@group(0) @binding(0) var accumTex: texture_2d<f32>;","@group(0) @binding(1) var revealTex: texture_2d<f32>;","@group(0) @binding(2) var opaqueTex: texture_2d<f32>;","@group(0) @binding(3) var linearSamp: sampler;","@group(0) @binding(4) var<uniform> params: WBOITParams;","","fn wboitMax3(v: vec3f) -> f32 { return max(v.x, max(v.y, v.z)); }","","@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {","    let opaque = textureSampleLevel(opaqueTex, linearSamp, uv, 0.0);","    let accum = textureSampleLevel(accumTex, linearSamp, uv, 0.0);","    let revealage = textureSampleLevel(revealTex, linearSamp, uv, 0.0).r;","    if (revealage >= 0.9999 || accum.a <= 1e-5) { return opaque; }","    let safeAccum = clamp(accum, vec4f(0.0), vec4f(65000.0));","    let avgColor = safeAccum.rgb / max(safeAccum.a, 1e-5);","    let coverage = clamp((1.0 - revealage) * clamp(params.opacity, 0.0, 1.0), 0.0, 1.0);","    return vec4f(mix(opaque.rgb, avgColor, coverage), opaque.a);","}"].join(`
`);function Ne(){return[{format:"rgba16float",blend:{color:{operation:"add",srcFactor:"one",dstFactor:"one"},alpha:{operation:"add",srcFactor:"one",dstFactor:"one"}}},{format:"r8unorm",blend:{color:{operation:"add",srcFactor:"zero",dstFactor:"one-minus-src"},alpha:{operation:"add",srcFactor:"zero",dstFactor:"one-minus-src"}}}]}function Ie(t,r){let e=null,i=null,a=null,o=null,l=null,n=null,u=null,s=null,f=0,v=0,g=!1;const p=new Float32Array(4);function y(d,m,P){const c=r&&r.wgpuCreateValidatedPipeline||(typeof z=="function"?z:null);return c?c(d,m,P):d.createRenderPipeline(P)}function b(d){const m=r&&r.wgpuRequirePipeline||(typeof L=="function"?L:null);return m?m(d):d}function T(d,m){const P=d.device;if(s||(s=P.createSampler({magFilter:"linear",minFilter:"linear"})),!i||e?._format!==m){i||(i=P.createBindGroupLayout({label:"gosx-wboit-resolve",entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:2,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:"float"}},{binding:3,visibility:GPUShaderStage.FRAGMENT,sampler:{}},{binding:4,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]}),a=P.createBuffer({label:"gosx-wboit-params",size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}));const c=P.createShaderModule({label:"gosx-wboit-resolve",code:Fe+`
`+je});e=y(P,"render",{label:"gosx-wboit-resolve",layout:P.createPipelineLayout({bindGroupLayouts:[i]}),vertex:{module:c,entryPoint:"vertexMain"},fragment:{module:c,entryPoint:"fragmentMain",targets:[{format:m}]},primitive:{topology:"triangle-list"}}),e&&(e._format=m)}}function w(d,m,P){const c=Math.max(1,m|0),h=Math.max(1,P|0);o&&n&&f===c&&v===h||(o&&o.destroy(),n&&n.destroy(),o=d.createTexture({label:"gosx-wboit-accum",size:[c,h,1],format:"rgba16float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),l=o.createView(),n=d.createTexture({label:"gosx-wboit-reveal",size:[c,h,1],format:"r8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),u=n.createView(),f=c,v=h)}return{prepare:function(d,m,P="rgba16float"){if(g)return;const c=t();T(c,P),d>0&&m>0&&w(c.device,d,m)},pipelineTargets:Ne,beginAccumulationPass:function(d,m,P,c){if(g||!d||!m)return null;const h=t();return w(h.device,P,c),d.beginRenderPass({label:"gosx-wboit-accum",colorAttachments:[{view:l,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:0}},{view:u,loadOp:"clear",storeOp:"store",clearValue:{r:1,g:1,b:1,a:1}}],depthStencilAttachment:{view:m,depthReadOnly:!0}})},resolve:function(d,m,P,c,h,S,M="rgba16float"){if(g||!d||!m||!P)return!1;const V=t(),G=V.device;T(V,M),w(G,h,S),p[0]=x(c&&c.opacity,1),p[1]=x(c&&c.weightPower,3),p[2]=x(c&&c.depthScale,1),p[3]=0,G.queue.writeBuffer(a,0,p);const U=d.beginRenderPass({label:"gosx-wboit-resolve",colorAttachments:[{view:P,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:1}}]});return U.setPipeline(b(e)),U.setBindGroup(0,G.createBindGroup({layout:i,entries:[{binding:0,resource:l},{binding:1,resource:u},{binding:2,resource:m},{binding:3,resource:s},{binding:4,resource:{buffer:a}}]})),U.draw(3),U.end(),!0},views:function(){return{accumView:l,revealView:u}},dispose:function(){g=!0,o&&(o.destroy(),o=null,l=null),n&&(n.destroy(),n=null,u=null),a&&(a.destroy(),a=null),e=null}}}window.__gosx_scene3d_postfx_webgpu_api={temporalAA:function(t,r){return C(r),Se(t)},autoExposure:function(t,r){return C(r),Ue(t)},gtao:function(t,r){return C(r),_e(t,r)},ssr:function(t,r){return C(r),Ee(t,r)},wboit:function(t,r){return C(r),Ie(t,r)},dofFragment:Ae,dofParams:Me}})();
