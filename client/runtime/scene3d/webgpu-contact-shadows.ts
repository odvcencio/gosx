// Contact shadow and SSAO depth/view helpers share the WebGL2 view-space contract. WebGPU UVs point down.
const WGSL_POST_CONTACT_SHADOWS_FRAGMENT = "struct ContactParams { projection: mat4x4f, light: vec4f, settings: vec4f };\n@group(0) @binding(3) var<uniform> params: ContactParams;" + POST_DEPTH_VIEW_WGSL + `
@fragment fn fragmentMain(@location(0) uv: vec2f, @builtin(position) pos: vec4f) -> @location(0) vec4f {
    let color = textureSample(inputTex, inputSamp, uv);
    let depth = depthAt(uv);
    if (depth >= 0.999999) { return color; }
    let p = viewAt(uv, depth);
    let n = normalAt(uv, p);
    let light = normalize(params.light.xyz);
    let facing = max(0.0, dot(n, light));
    if (facing <= 0.0) { return color; }
    let distanceLimit = params.settings.x;
    let noise = fract(52.9829189 * fract(dot(pos.xy, vec2f(0.06711056, 0.00583715))));
    let thickness = params.settings.y;
    let bias = params.settings.z;
    var shadow = 0.0;
    for (var i = 0; i < 16; i++) {
        let t = (f32(i) + noise) / 16.0;
        let distance = distanceLimit * (0.35 * t + 0.65 * t * t);
        let q = p + n * bias + light * distance;
        let clip = params.projection * vec4f(q, 1);
        if (clip.w <= 0.0) { break; }
        let sampleUV = vec2f(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
        if (any(sampleUV < vec2f(0)) || any(sampleUV > vec2f(1))) { break; }
        let edgeFade = smoothstep(0.0, 0.05, min(min(sampleUV.x, 1.0 - sampleUV.x), min(sampleUV.y, 1.0 - sampleUV.y)));
        let d = depthAt(sampleUV);
        if (d >= 0.999999) { continue; }
        let delta = viewAt(sampleUV, d).z - q.z;
        let hit = smoothstep(bias, bias * 3.0, delta) * (1.0 - smoothstep(thickness * 0.5, thickness, delta));
        shadow = max(shadow, hit * edgeFade * (1.0 - smoothstep(0.0, distanceLimit, distance)));
    }
    return vec4f(color.rgb * (1.0 - shadow * params.settings.w * facing), color.a);
}`;

var _contactScratch = new Float32Array(24);
var _ssaoScratch = new Float32Array(24);
function sceneWebGPUContactUniforms(effect: any, camera: any, width: number, height: number, lights: any[]) {
    var view = camera?.viewMatrix || scenePBRViewMatrix(camera);
    var projection = camera?.projection || scenePBRProjectionMatrixForCamera(camera, width / Math.max(1, height));
    var sun = (lights || []).find(function(light) { return light.kind === "directional"; });
    var direction = effect.direction || (sun ? { x: sun.directionX, y: sun.directionY, z: sun.directionZ } : { x: 0.5, y: -1, z: 0.3 });
    var x = -sceneNumber(direction.x, 0), y = -sceneNumber(direction.y, 0), z = -sceneNumber(direction.z, 0);
    var length = Math.max(0.000001, Math.hypot(x, y, z));
    var data = _contactScratch; data.set(projection);
    data.set([(view[0] * x + view[4] * y + view[8] * z) / length,
        (view[1] * x + view[5] * y + view[9] * z) / length,
        (view[2] * x + view[6] * y + view[10] * z) / length, 0], 16);
    data.set([Math.max(0.01, Math.min(10, sceneNumber(effect.distance, 1))),
        Math.max(0.001, Math.min(2, sceneNumber(effect.thickness, 0.15))),
        Math.max(0.0001, Math.min(0.1, sceneNumber(effect.bias, 0.01))),
        Math.max(0, Math.min(1, sceneNumber(effect.intensity, 0.45)))], 20);
    return data;
}
function sceneWebGPUSSAOUniforms(effect: any, camera: any, width: number, height: number) {
    var aspect = width / Math.max(1, height);
    if (camera?.projection) _ssaoScratch.set(camera.projection);
    else if (typeof scenePBRProjectionMatrixForCamera === "function") scenePBRProjectionMatrixForCamera(camera, aspect, _ssaoScratch);
    else { _ssaoScratch.fill(0); _ssaoScratch[0] = 1.732 / aspect; _ssaoScratch[5] = 1.732; _ssaoScratch[10] = -1.002; _ssaoScratch[11] = -1; _ssaoScratch[14] = -0.2; }
    _ssaoScratch[16] = sceneNumber(effect?.radius, 4.0); _ssaoScratch[17] = sceneNumber(effect?.intensity, 0.55); _ssaoScratch[18] = sceneNumber(effect?.bias, 0.01); _ssaoScratch[19] = 0;
    _ssaoScratch[20] = 1 / Math.max(1, width); _ssaoScratch[21] = 1 / Math.max(1, height); _ssaoScratch[22] = 0; _ssaoScratch[23] = 0;
    return _ssaoScratch;
}
