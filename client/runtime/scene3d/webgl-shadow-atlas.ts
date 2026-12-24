// The WebGL2 shadow atlas: every light it holds draws into its own tiles of one
// depth texture, which the surface shader reads through the second shadow
// sampler. The planner and the uniform block are shared with WebGPU
// (15a2-scene-shadow-atlas-plan.ts).

// The size of the block the planner (15a2) packs.
const SCENE_WEBGL_SHADOW_ATLAS_BYTES = 6672;
// Above the bindings of the frame, material and light blocks.
const SCENE_WEBGL_SHADOW_ATLAS_BINDING = 8;

// Uses gosxHardTap, shadowLit and v_worldPosition of the surface shader.
const SCENE_WEBGL_SHADOW_ATLAS_GLSL = `
layout(std140) uniform SceneShadowAtlasUBO {
    uvec4 u_atlasHeader; uvec4 u_atlasLights[32]; vec4 u_atlasTiles[384];
};
float gosxAtlasTap(vec2 at, ivec2 lo, ivec2 hi, float reference) {
    vec2 p = at - 0.5; ivec2 t = ivec2(floor(p)); vec2 f = p - vec2(t); ivec2 end = textureSize(u_shadowMap1, 0).xy - ivec2(1);
    return mix(mix(shadowLit(u_shadowMap1, clamp(t, lo, hi), 0, end, reference), shadowLit(u_shadowMap1, clamp(t + ivec2(1, 0), lo, hi), 0, end, reference), f.x),
               mix(shadowLit(u_shadowMap1, clamp(t + ivec2(0, 1), lo, hi), 0, end, reference), shadowLit(u_shadowMap1, clamp(t + ivec2(1, 1), lo, hi), 0, end, reference), f.x), f.y);
}
vec4 gosxAtlasInfo(int tile) { return u_atlasTiles[tile * 6 + 5]; }
float gosxAtlasTile(int tile, vec3 position, float bias) {
    int b = tile * 6; vec4 p = mat4(u_atlasTiles[b], u_atlasTiles[b + 1], u_atlasTiles[b + 2], u_atlasTiles[b + 3]) * vec4(position, 1.0); if (p.w <= 0.0) return 1.0;
    vec3 c = p.xyz / p.w * 0.5 + 0.5; if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0; float size = uintBitsToFloat(u_atlasHeader.w);
    vec4 rect = u_atlasTiles[b + 4] * size; float softness = gosxAtlasInfo(tile).y; ivec2 lo = ivec2(rect.xy + 0.5), hi = lo + ivec2(rect.zw + 0.5) - 1;
    vec2 at = rect.xy + c.xy * rect.zw; float reference = clamp(c.z - bias, 0.0, 1.0); float radius = 1.0, turn = 0.0; int taps = 4;
    if (softness > 0.0) {
        float search = 6.0 + softness * 18.0, blockers = 0.0, depth = 0.0;
        for (int i = 0; i < 8; i++) {
            float angle = float(i) * 2.39996323; ivec2 texel = ivec2(floor(at + vec2(cos(angle), sin(angle)) * sqrt((float(i) + 0.5) / 8.0) * search));
            float d = texelFetch(u_shadowMap1, ivec3(clamp(texel, lo, hi), 0), 0).r;
            if (d < reference) { depth += d; blockers += 1.0; }
        }
        if (blockers < 0.5) return 1.0; depth /= blockers; radius = clamp((reference - depth) / max(depth, 0.02) * search, 1.0, 2.5 + softness * 14.0);
        turn = shadowIGN(v_worldPosition.xz * 37.3 + vec2(v_worldPosition.y * 19.7)) * 6.2831853; taps = 12;
    }
    float lit = 0.0;
    for (int i = 0; i < 12; i++) {
        if (i >= taps) break; vec2 offset = gosxHardTap(i);
        if (taps == 12) offset = vec2(cos(float(i) * 2.39996323 + turn), sin(float(i) * 2.39996323 + turn)) * sqrt((float(i) + 0.5) / 12.0);
        lit += gosxAtlasTap(at + offset * radius, lo, hi, reference);
    }
    return lit / float(taps);
}
float gosxShadowAtlas(int lightIndex, float viewDepth) {
    int count = int(u_atlasHeader.x);
    for (int a = 0; a < 16; a++) {
        if (a >= count) break; uvec4 meta = u_atlasLights[a * 2]; if (int(meta.z) != lightIndex) continue; int first = int(meta.x), tiles = int(meta.y), c = 0;
        vec3 position = v_worldPosition; float blend = 0.0, bias = gosxAtlasInfo(first).x;
        if (meta.w == 2u) {
            vec3 from = uintBitsToFloat(u_atlasLights[a * 2 + 1].xyz); vec3 d = position - from, m = abs(d);
            c = m.x >= m.y && m.x >= m.z ? (d.x >= 0.0 ? 0 : 1) : m.y >= m.z ? (d.y >= 0.0 ? 2 : 3) : (d.z >= 0.0 ? 4 : 5); position = mix(from, position, 1.0 - bias); bias = 0.0;
        } else if (meta.w == 0u && tiles > 1) {
            for (int k = 0; k < 3; k++) { if (k + 1 < tiles && viewDepth >= gosxAtlasInfo(first + k).z) c = k + 1; }
            float split = gosxAtlasInfo(first + c).z; if (c + 1 < tiles) blend = clamp((viewDepth - split * 0.88) / (split * 0.12), 0.0, 1.0);
        }
        float lit = 1.0;
        for (int s = 0; s < 2; s++) {
            if (s == 1 && blend <= 0.0) break; float v = gosxAtlasTile(first + c + s, position, meta.w == 0u ? gosxAtlasInfo(first + c + s).x : bias);
            lit = s == 0 ? v : mix(lit, v, blend);
        }
        return lit;
    }
    return 1.0;
}`;

// Every program with the block needs a buffer behind it, atlas or not.
const sceneWebGLShadowAtlasBuffers = new WeakMap();

function sceneWebGLShadowAtlasBuffer(gl: any) {
  let buffer = sceneWebGLShadowAtlasBuffers.get(gl);
  if (!buffer) {
    sceneWebGLShadowAtlasBuffers.set(gl, buffer = gl.createBuffer()); gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, SCENE_WEBGL_SHADOW_ATLAS_BYTES, gl.DYNAMIC_DRAW);
  }
  return buffer;
}

function sceneWebGLShadowAtlasBlock(gl: any, program: any) {
  if (!gl.getUniformBlockIndex) return;
  const index = gl.getUniformBlockIndex(program, "SceneShadowAtlasUBO");
  if (index >= 0 && index !== 0xffffffff) gl.uniformBlockBinding(program, index, SCENE_WEBGL_SHADOW_ATLAS_BINDING);
}

function sceneWebGLShadowAtlasBind(gl: any) {
  if (gl.bindBufferBase) gl.bindBufferBase(gl.UNIFORM_BUFFER, SCENE_WEBGL_SHADOW_ATLAS_BINDING, sceneWebGLShadowAtlasBuffer(gl));
}

// What the shadows chunk's authored casters take from this renderer, in the
// order shadow-authored-gl.ts reads it.
function sceneWebGLAuthoredShadowKit(): any[] {
  return [SCENE_WEBGL_SELENA_SURFACE_SLOTS, sceneWebGLSelenaSurfaceHook, sceneWebGLSelenaSurfaceVertexHook, sceneWebGLSelenaEmitOverrides, sceneWebGLSelenaSurfaceVertex, sceneWebGLSelenaSurfaceTextures, SCENE_SHADOW_FRAGMENT_SOURCE, SCENE_PBR_VERTEX_SOURCE, SCENE_PBR_INSTANCED_VERTEX_SOURCE, SCENE_PBR_SKINNED_VERTEX_SOURCE, scenePBRCreateShaderProgram, scenePBRPassReady, scenePBRProgramFailed, scenePBRLoadTexture, scenePBRBindTexture, sceneSelenaUploadUniform, sceneUploadSkinJoints, objectIsSkinned, sceneAffineDeterminant, clamp01];
}

// createSceneWebGLShadowAtlas draws the frame's atlas into the second shadow
// slot, or frees it, through the planner's chunk. draw draws the casters of one
// tile. frame carries { camera, view, aspect, bounds, spotMatrix,
// cascadeMatrices }.
function createSceneWebGLShadowAtlas(gl: any) {
  let helper: any = null;
  return {
    pass(lights: any[] | null, slots: any[], bundle: any, maxMapPixels: number, frame: any, draw: (record: any, matrix: any) => void) {
      if (!lights) {
        helper?.clear(); return;
      }
      // Lights come from the planner, so it is loaded.
      const api = window.__gosx_scene3d_shadows_api;
      helper ||= api.createSceneWebGLShadowAtlasHelper(gl, () => sceneWebGLShadowAtlasBuffer(gl));
      frame.bounds ||= sceneShadowComputeBounds(bundle);
      slots[1] = helper.render(lights, bundle, maxMapPixels, frame, draw);
    },
    // The next renderer of this context makes its own buffer: a restored context
    // has lost this one.
    dispose() {
      helper?.release(); const buffer = sceneWebGLShadowAtlasBuffers.get(gl); if (buffer) gl.deleteBuffer(buffer); sceneWebGLShadowAtlasBuffers.delete(gl);
    },
  };
}

// The atlas takes the second sampler, and the lights it holds.
function sceneWebGLShadowSlotCount(atlasLights: any[] | null): number {
  return atlasLights ? 1 : 2;
}

// An area light is never in the atlas. Its index can be that of a fog light,
// because both stand behind the scene's own lights.
function sceneWebGLOwnsShadowSlot(light: any, atlasLights: any[] | null, index: number): boolean {
  return Boolean(light?.castShadow && (light.areaLight >= 0 || !atlasLights?.[index]));
}
