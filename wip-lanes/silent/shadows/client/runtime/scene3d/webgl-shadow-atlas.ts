// The WebGL2 shadow atlas: every light it holds draws into its own tiles of one
// depth texture, which the surface shader reads through the second shadow
// sampler. The planner and the uniform block are shared with WebGPU
// (15a2-scene-shadow-atlas-plan.ts).

// The size of the block and the atlas the planner (15a2) defaults to.
const SCENE_WEBGL_SHADOW_ATLAS_BYTES = 6672, SCENE_WEBGL_SHADOW_ATLAS_SIZE = 4096;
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
float gosxAtlasTile(int tile, vec3 position, float bias) {
    int b = tile * 6; vec4 p = mat4(u_atlasTiles[b], u_atlasTiles[b + 1], u_atlasTiles[b + 2], u_atlasTiles[b + 3]) * vec4(position, 1.0); if (p.w <= 0.0) return 1.0;
    vec3 c = p.xyz / p.w * 0.5 + 0.5; if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return 1.0; float size = uintBitsToFloat(u_atlasHeader.w);
    vec4 rect = u_atlasTiles[b + 4] * size; float softness = u_atlasTiles[b + 5].y; ivec2 lo = ivec2(rect.xy + 0.5), hi = lo + ivec2(rect.zw + 0.5) - 1;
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
        vec3 position = v_worldPosition; float blend = 0.0, bias = u_atlasTiles[first * 6 + 5].x;
        if (meta.w == 2u) {
            vec3 from = uintBitsToFloat(u_atlasLights[a * 2 + 1].xyz); vec3 d = position - from, m = abs(d);
            c = m.x >= m.y && m.x >= m.z ? (d.x >= 0.0 ? 0 : 1) : m.y >= m.z ? (d.y >= 0.0 ? 2 : 3) : (d.z >= 0.0 ? 4 : 5); position = mix(from, position, 1.0 - bias); bias = 0.0;
        } else if (meta.w == 0u && tiles > 1) {
            for (int k = 0; k < 3; k++) { if (k + 1 < tiles && viewDepth >= u_atlasTiles[(first + k) * 6 + 5].z) c = k + 1; }
            float split = u_atlasTiles[(first + c) * 6 + 5].z; if (c + 1 < tiles) blend = clamp((viewDepth - split * 0.88) / (split * 0.12), 0.0, 1.0);
        }
        float lit = 1.0;
        for (int s = 0; s < 2; s++) {
            if (s == 1 && blend <= 0.0) break; float v = gosxAtlasTile(first + c + s, position, meta.w == 0u ? u_atlasTiles[(first + c + s) * 6 + 5].x : bias);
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

// sceneWebGLPlanShadowAtlas places the lights' tiles and fits their matrices.
// frame carries { camera, view, aspect, bounds }.
function sceneWebGLPlanShadowAtlas(lights: any[], atlasSize: number = SCENE_WEBGL_SHADOW_ATLAS_SIZE, maxPixels: number = 0, maxMapPixels?: number, frame: any = {}) {
  const planner = window.__gosx_scene3d_shadow_atlas_api, cam = frame.camera || {}, size = planner.sceneShadowAtlasSize(atlasSize), bounds = frame.bounds;
  const cascades = (light: any) => cam.kind === "orthographic" || cam.mode === "ortho2d" ? 1 : Math.max(1, Math.min(4, Math.floor(sceneNumber(light.shadowCascades, 1))));
  const requests = planner.sceneShadowAtlasRequests(lights, cam, maxPixels, size, maxMapPixels, cascades);
  return planner.sceneShadowAtlasPlan(requests, size, bounds, (req: any, tileSize: number) => {
    const light = req.light;
    if (req.kind === "point") {
      return { matrices: planner.sceneShadowAtlasPointMatrices(sceneNumber(light.x, 0), sceneNumber(light.y, 0), sceneNumber(light.z, 0), planner.sceneShadowAtlasPointRange(light, bounds), true), splitFars: [] as number[], biasScales: [] as number[] };
    }
    if (!bounds) return { matrices: [], splitFars: [] as number[], biasScales: [] as number[] };
    if (req.tileCount === 1) return { matrices: [sceneShadowLightSpaceMatrix(light, bounds)], splitFars: [sceneNumber(cam.far, 100)], biasScales: [1] };
    const slot = { size: tileSize, numCascades: req.tileCount, cascades: Array.from({ length: req.tileCount }, (): any => ({})) };
    computeShadowSlotCascadeMatrices(light, slot, bounds, frame.view, cam.fov, frame.aspect, cam.near, cam.far);
    return { matrices: slot.cascades.map((c) => c.lightMatrix), splitFars: slot.cascades.map((c) => c.splitFar), biasScales: slot.cascades.map((c) => c.biasScale) };
  });
}

// createSceneWebGLShadowAtlasHelper owns the atlas texture. Its slot binds like
// a shadow slot without cascades of its own. Each tile keeps the hash of what
// it last drew, so an unchanged tile is not drawn again.
function createSceneWebGLShadowAtlasHelper(gl: any, atlasSize: number = SCENE_WEBGL_SHADOW_ATLAS_SIZE) {
  let framebuffer: any = null, texture: any = null, size = 0;
  const tiles = new Map(), block = new ArrayBuffer(SCENE_WEBGL_SHADOW_ATLAS_BYTES);
  const slot: any = { external: true, numCascades: 0, cascades: [], depthTexture: null };
  let layout = "";
  function release() {
    if (framebuffer) gl.deleteFramebuffer(framebuffer); if (texture) gl.deleteTexture(texture); framebuffer = texture = slot.depthTexture = null; size = 0; tiles.clear();
  }
  // The next renderer of this context makes its own buffer: a restored context
  // has lost this one.
  function dispose() {
    release(); const buffer = sceneWebGLShadowAtlasBuffers.get(gl); if (buffer) gl.deleteBuffer(buffer); sceneWebGLShadowAtlasBuffers.delete(gl);
  }
  function ensure(wanted: number) {
    const limit = gl.getParameter ? gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096 : 4096; const want = window.__gosx_scene3d_shadow_atlas_api.sceneShadowAtlasSize(Math.min(limit, sceneNumber(wanted, atlasSize)));
    if (size === want) return slot; release(); texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH_COMPONENT24, want, want, 1, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, key, value);
    }
    framebuffer = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer); gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, 0, 0);
    gl.drawBuffers([gl.NONE]); gl.readBuffer(gl.NONE); gl.bindFramebuffer(gl.FRAMEBUFFER, null); slot.depthTexture = texture; size = want; return slot;
  }
  function beginTile(tile: any) {
    gl.enable(gl.SCISSOR_TEST); gl.scissor(tile.x, tile.y, tile.size, tile.size); const key = tile.x + ":" + tile.y + ":" + tile.size; let record = tiles.get(key);
    if (!record) tiles.set(key, record = { framebuffer, size: tile.size, x: tile.x, y: tile.y, cascadeIndex: 0, _lastPassHash: null }); return record;
  }
  // render draws the plan's tiles through draw(record, matrix) and uploads the block.
  function render(plan: any, draw: (record: any, matrix: any) => void) {
    ensure(plan.atlasSize);
    // Tiles that move draw over other tiles' places, so no hash holds after it.
    const next = plan.tiles.map((tile: any) => tile.x + ":" + tile.y + ":" + tile.size).join(); if (next !== layout) tiles.clear(); layout = next;
    for (const tile of plan.tiles) {
      if (tile.matrix) draw(beginTile(tile), tile.matrix);
    }
    gl.disable(gl.SCISSOR_TEST); window.__gosx_scene3d_shadow_atlas_api.sceneShadowAtlasPack(plan, block); upload(); return slot;
  }
  function upload() {
    gl.bindBuffer(gl.UNIFORM_BUFFER, sceneWebGLShadowAtlasBuffer(gl)); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, new Uint8Array(block));
  }
  // clear empties the block, so no light reads a texture that is gone.
  function clear() {
    if (!size) return; release(); new Uint8Array(block).fill(0); upload();
  }
  return { ensure, beginTile, render, clear, dispose };
}

// Draws the frame's atlas into the second shadow slot, or frees it. draw draws
// the casters of one tile. frame carries { camera, view, aspect, bounds }.
function sceneWebGLShadowAtlasPass(atlas: any, lights: any[] | null, slots: any[], bundle: any, maxMapPixels: number, frame: any, draw: (record: any, matrix: any) => void) {
  if (!lights) {
    atlas.clear(); return;
  }
  frame.bounds ||= sceneShadowComputeBounds(bundle);
  slots[1] = atlas.render(sceneWebGLPlanShadowAtlas(lights, bundle.shadowAtlasSize || SCENE_WEBGL_SHADOW_ATLAS_SIZE, bundle.shadowAtlasMaxPixels || 0, maxMapPixels, frame), draw);
}

// The atlas takes the second sampler, and the lights it holds.
function sceneWebGLShadowSlotCount(atlasLights: any[] | null): number {
  return atlasLights ? 1 : 2;
}

function sceneWebGLOwnsShadowSlot(light: any, atlasLights: any[] | null, index: number): boolean {
  return Boolean(light?.castShadow && !atlasLights?.[index]);
}
