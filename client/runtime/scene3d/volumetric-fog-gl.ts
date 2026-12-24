// Environment.VolumetricFog on WebGL2: the same medium and lights as the froxel
// grid of WebGPU, marched per pixel. u_fog holds the view (0-6), the medium and
// the sun (7-10), the sun's shadow map (11-15) and four vec4 per light.
const SCENE_FOG_LIGHTS = 16;
const SCENE_VOLUMETRIC_FOG_GLSL = `#version 300 es
precision highp float; precision highp sampler2D; precision highp sampler2DArray;
in vec2 v_uv; out vec4 fragColor;
uniform sampler2D u_texture, u_depth;
uniform sampler2DArray u_sunMap, u_atlasMap;
uniform vec4 u_fog[${16 + SCENE_FOG_LIGHTS * 4}];
layout(std140) uniform SceneShadowAtlasUBO { uvec4 u_atlasHeader; uvec4 u_atlasLights[32]; vec4 u_atlasTiles[384]; };
float phaseHG(float c, float g) { float d = max(1e-5, 1.0 + g * g - 2.0 * g * clamp(c, -1.0, 1.0)); return (1.0 - g * g) / (12.5663706 * d * sqrt(d)); }
float sunShadow(vec3 at) {
    if (u_fog[11].x < 0.5) return 1.0; vec4 p = mat4(u_fog[12], u_fog[13], u_fog[14], u_fog[15]) * vec4(at, 1.0); vec3 c = p.xyz / p.w * 0.5 + 0.5;
    if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0; ivec2 size = textureSize(u_sunMap, 0).xy;
    return texelFetch(u_sunMap, ivec3(min(ivec2(c.xy * vec2(size)), size - 1), int(u_fog[11].y)), 0).r < c.z - u_fog[11].z ? 0.0 : 1.0;
}
float casterShadow(int caster, vec3 at) {
    for (int a = 0; a < 16; a++) {
        if (a >= int(u_atlasHeader.x)) break; uvec4 meta = u_atlasLights[a * 2]; if (int(meta.z) != caster) continue; int tile = int(meta.x);
        float bias = u_atlasTiles[tile * 6 + 5].x; vec3 position = at;
        if (meta.w != 0u) {
            // A perspective map's depth crowds toward its far plane, so a lamp's bias is a part of the distance to it.
            vec3 from = uintBitsToFloat(u_atlasLights[a * 2 + 1].xyz), d = at - from, m = abs(d);
            if (meta.w == 2u) tile += m.x >= m.y && m.x >= m.z ? (d.x >= 0.0 ? 0 : 1) : m.y >= m.z ? (d.y >= 0.0 ? 2 : 3) : (d.z >= 0.0 ? 4 : 5);
            position = mix(from, at, 1.0 - bias); bias = 0.0;
        }
        int b = tile * 6; vec4 p = mat4(u_atlasTiles[b], u_atlasTiles[b + 1], u_atlasTiles[b + 2], u_atlasTiles[b + 3]) * vec4(position, 1.0); if (p.w <= 0.0) return 1.0;
        vec3 c = p.xyz / p.w * 0.5 + 0.5; if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0;
        vec4 rect = u_atlasTiles[b + 4] * uintBitsToFloat(u_atlasHeader.w); ivec2 texel = ivec2(rect.xy + min(c.xy * rect.zw, rect.zw - 1.0));
        return texelFetch(u_atlasMap, ivec3(texel, 0), 0).r < c.z - bias ? 0.0 : 1.0;
    }
    return 1.0;
}
void main() {
    vec4 scene = texture(u_texture, v_uv); float depth = texture(u_depth, v_uv).r; vec4 h = mat4(u_fog[0], u_fog[1], u_fog[2], u_fog[3]) * vec4(vec3(v_uv, depth) * 2.0 - 1.0, 1.0);
    vec3 eye = u_fog[4].xyz, ray = h.xyz / h.w - eye; float near = u_fog[5].x, far = u_fog[5].y, reach = depth < 0.99999 ? min(length(ray), far) : far; ray = normalize(ray);
    vec3 sun = normalize(u_fog[8].xyz), light = vec3(0.0); float clear = 1.0, start = 0.0;
    float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * u_fog[5].w;
    float phase = mix(phaseHG(dot(ray, sun), 0.82), phaseHG(dot(ray, sun), -0.22), 0.25);
    for (int step = 1; step <= 48; step++) {
        float end = min(reach, near * pow(far / near, pow(float(step) / 48.0, u_fog[5].z))); float length_ = end - start; if (length_ <= 0.0) continue;
        vec3 at = eye + ray * (start + length_ * (0.25 + 0.5 * jitter)); start = end; float density = u_fog[6].x * exp(-clamp(u_fog[6].y * max(0.0, at.y - u_fog[6].z), 0.0, 40.0));
        vec3 in_ = u_fog[9].rgb * phase * sunShadow(at) + u_fog[10].rgb * 0.07957747;
        for (int i = 0; i < ${SCENE_FOG_LIGHTS}; i++) {
            if (i >= int(u_fog[10].w)) break; vec4 posRange = u_fog[16 + i * 4], color = u_fog[17 + i * 4], spot = u_fog[18 + i * 4]; vec3 toward = -normalize(spot.xyz);
            float atten = 1.0;
            if (spot.w < 2.5) {
                vec3 to = posRange.xyz - at; float d = length(to), fade = max(0.0, 1.0 - pow(clamp(d / posRange.w, 0.0, 1.0), 4.0)); toward = to / max(d, 1e-4);
                atten = fade * fade / (1.0 + d * d); if (spot.w <= 1.0) atten *= smoothstep(spot.w - 0.08, spot.w + 0.08, dot(-toward, normalize(spot.xyz)));
            }
            int caster = int(u_fog[19 + i * 4].x) - 1; if (caster >= 0) atten *= casterShadow(caster, at);
            in_ += color.rgb * color.w * atten * phaseHG(dot(ray, toward), u_fog[9].w);
        }
        float extinction = density * u_fog[6].w, kept = exp(-extinction * length_);
        light += clear * in_ * u_fog[7].rgb * density * (extinction > 1e-5 ? (1.0 - kept) / extinction : length_); clear *= kept;
    }
    fragColor = vec4(scene.rgb * clear + light, scene.a);
}`;

// The shadow maps the fog reads: the sun's widest cascade and the atlas.
function sceneWebGLFogShadows(slots: any[], lightIndices: number[], bundle: any): any {
  const atlas = slots[1]?.external ? slots[1].depthTexture : null;
  return { sunShadow: sceneWebGLFogSun(slots[0], bundle.lights?.[lightIndices[0]!]), atlas };
}

function sceneWebGLFogSun(slot: any, light: any): any {
  const last = slot?.depthTexture && String(light?.kind || "").toLowerCase() === "directional" ? slot.numCascades - 1 : -1;
  const matrix = last >= 0 ? slot.cascades[last]?.lightMatrix : null;
  return matrix ? { texture: slot.depthTexture, matrix, layer: last, bias: sceneNumber(light.shadowBias, 0.005) } : null;
}

// context carries { viewProj, camera, environment, lights, sunShadow }.
function sceneVolumetricFogUniforms(config: any, context: any, out: Float32Array, atmosphereUniforms: any): void {
  const num = (value: any, fallback: number, low: number, high: number) => Math.max(low, Math.min(high, sceneNumber(value, fallback)));
  const triple = (value: any, fallback: number[]) => [0, 1, 2].map((i) => num(value?.[i], fallback[i]!, -1e6, 1e6));
  const camera = context.camera || {}, lights = sceneFogLights(config, context.lights).slice(0, SCENE_FOG_LIGHTS);
  // Zero leaves a setting at its default, as in the Go API.
  const near = num(config.near || 0.1, 0.1, 0.01, 100), far = num(config.far || 120, 120, near + 1, 1e4);
  out.fill(0);
  const atmosphere = new Float32Array(64);
  atmosphereUniforms({}, context, false, atmosphere); // vec4 0 to 3 hold the inverse view.
  out.set(atmosphere.subarray(0, 16), 0);
  out.set([camera.x || 0, camera.y || 0, camera.z || 0, 0], 16);
  out.set([near, far, num(config.depthDistribution || 2, 2, 0.5, 4), config.jitter === false ? 0 : 1], 20);
  out.set([num(config.baseDensity || 0.015, 0.015, 0, 2), num(config.heightFalloff, 0.08, 0, 4), num(config.baseHeight, 0, -1e4, 1e4), num(config.extinctionScale || 1, 1, 0, 8)], 24);
  out.set(triple(config.albedo, [0.85, 0.9, 0.98]), 28);
  out.set(triple(config.sunDirection || context.environment?.sky?.sunDirection, [0.42, 0.56, -0.71]), 32);
  const sunPower = num(config.sunIntensity || 2.5, 2.5, 0, 100) * num(config.godRaysIntensity || 1, 1, 0, 8);
  out.set(triple(config.sunColor, [1, 0.95, 0.85]).map((c) => c * sunPower), 36);
  out[39] = num(config.anisotropy, 0.62, -0.95, 0.95);
  const ambient = num(config.ambientIntensity || 0.35, 0.35, 0, 10);
  out.set(triple(config.ambientColor, [0.18, 0.22, 0.28]).map((c) => c * ambient), 40);
  out[43] = lights.length;
  const shadow = context.sunShadow;
  if (shadow?.matrix) {
    out.set([1, shadow.layer, shadow.bias, 0], 44); out.set(shadow.matrix, 48);
  }
  lights.forEach((light: any, i: number) => {
    const at = 64 + i * 16, kind = String(light.kind || "point").toLowerCase(); out.set([...triple(light.position, [0, 0, 0]), num(light.range || 25, 25, 0.1, 2000)], at);
    out.set([...triple(light.color, [1, 1, 1]), num(light.intensity, 1, 0, 1000)], at + 4);
    out.set([...triple(light.direction, [0, -1, 0]), kind === "directional" ? 3 : kind === "spot" ? Math.cos(num(light.spotAngle, Math.PI / 4, 0.05, Math.PI)) : 2], at + 8);
    out[at + 12] = light.caster;
  });
}

// kit holds what the WebGL2 renderer chunk lends: bindTexture, quad (draws the
// fullscreen quad), atlasBlock, atlasBind and atmosphereUniforms.
// kit is in the order of createSceneVolumetricFogLoaderWebGL.
function createSceneVolumetricFogWebGL(host: any, kit: any[]) {
  const [bindTexture, drawQuad, atlasBlock, atlasBind, atmosphereUniforms] = kit;
  const gl = host.gl;
  let empty: any = null;
  function draw(args: any) {
    const program = host.getProgram("volumetricFog", SCENE_VOLUMETRIC_FOG_GLSL); if (!program) return args.input;
    const data = new Float32Array((16 + SCENE_FOG_LIGHTS * 4) * 4), shadow = args.context.sunShadow, atlas = args.context.atlas;
    sceneVolumetricFogUniforms(args.effect.config || args.effect, args.context, data, atmosphereUniforms);
    host.beginPostPass(program, args.input, args.target ? args.target.fbo : null, args.width, args.height); atlasBlock(gl, program.program);
    atlasBind(gl); gl.uniform4fv(gl.getUniformLocation(program.program, "u_fog[0]"), data);
    if (!empty) {
      // Each sampler needs a texture of its type, also with no map to read.
      empty = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, empty); gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    }
    const bound: any[] = [["u_depth", args.depth, gl.TEXTURE_2D], ["u_sunMap", shadow?.texture || empty, gl.TEXTURE_2D_ARRAY], ["u_atlasMap", atlas || empty, gl.TEXTURE_2D_ARRAY]];
    bound.forEach(function([name, texture, target]: any[], i: number) {
      bindTexture(gl, i + 1, texture, target); gl.uniform1i(gl.getUniformLocation(program.program, name), i + 1);
    }); drawQuad(gl, host.quad.vao); return args.target ? args.target.colorTex : null;
  }
  return {
    draw,
    dispose() {
      if (empty) gl.deleteTexture(empty); empty = null;
    },
  };
}

// The WebGL2 renderer draws its fog through this.
if (typeof window !== "undefined") {
  Object.assign(window.__gosx_scene3d_shadows_api, { createSceneVolumetricFogWebGL, sceneWebGLFogShadows });
}
