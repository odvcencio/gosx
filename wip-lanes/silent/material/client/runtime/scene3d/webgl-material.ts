const GLSL_RELIEF_INPUT = `
    vec2 uvDx = dFdx(v_uv), uvDy = dFdy(v_uv);
    int reliefSource = int(u_relief.x);
    bool packedORM = u_relief.z > 0.0;
    vec3 reliefHit = vec3(v_uv, 0.0);
    if (reliefSource != 0) {
        vec3 eye = gosxToSurface(normalize(u_cameraPosition - v_worldPosition));
        reliefHit = gosxParallax(v_uv, uvDx, uvDy, eye, reliefSource, u_relief.y);
    }
    vec2 materialUV = reliefHit.xy;
    bool reliefPending = reliefHit.z > 0.0;
`;
const GLSL_RELIEF_SHADOW = `
        if (reliefPending && lightType == 1) {
            attenuation *= gosxReliefShadow(reliefHit, uvDx, uvDy, gosxToSurface(L), reliefSource, u_relief.y);
            reliefPending = false;
        }
`;

const SCENE_WEBGL_PBR_LOBE_SLOTS = [
  { prop: "clearcoatRoughnessMap", descriptor: "clearcoatRoughness", role: "data", strength: ["clearcoatMap", "clearcoat"] },
  { prop: "clearcoatNormalMap", descriptor: "clearcoatNormal", role: "normal" },
  { prop: "sheenColorMap", descriptor: "sheenColor", role: "sheen-color" },
  { prop: "sheenRoughnessMap", descriptor: "sheenRoughness", role: "data" },
  { prop: "iridescenceThicknessMap", descriptor: "iridescenceThickness", role: "data", strength: ["iridescenceMap", "iridescence"] },
  { prop: "anisotropyMap", descriptor: "anisotropy", role: "data" },
  { prop: "transmissionMap", descriptor: "transmission", role: "data" },
  { prop: "heightMap", descriptor: "height", role: "data" },
  { prop: "diffuseTransmissionMap", descriptor: "diffuseTransmission", role: "data" },
  { prop: "diffuseTransmissionColorMap", descriptor: "diffuseTransmissionColor", role: "sheen-color" },
];

// Keep this ES 3 helper in sync with generateWebGLClusteredLightingGLSL in
// webgl-clustered-lights.mts. With no argument it returns the canonical source;
// with a shader it inserts everything but the #version line after #version.
function gosxWebGLClusteredLightingGLSL(source: string = ""): string {
  const helpers = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_sceneLightData;
uniform highp sampler2D u_sceneClusterData;
uniform ivec3 u_sceneClusterGrid;

int sceneClusterId(ivec3 cell) {
  ivec3 c = clamp(cell, ivec3(0), u_sceneClusterGrid - ivec3(1));
  return c.x + u_sceneClusterGrid.x * (c.y + u_sceneClusterGrid.y * c.z);
}
vec4 sceneLightTexel(int lightIndex, int field) {
  return texelFetch(u_sceneLightData, ivec2(field, lightIndex), 0);
}
vec4 sceneClusterHeader(int clusterId) {
  return texelFetch(u_sceneClusterData, ivec2(0, clusterId), 0);
}
int sceneClusterLightCount(int clusterId) {
  return int(sceneClusterHeader(clusterId).y + 0.5);
}
int sceneClusterLightIndex(int clusterId, int ordinal) {
  vec4 header = sceneClusterHeader(clusterId);
  int count = int(header.y + 0.5);
  if (ordinal < 0 || ordinal >= count) return -1;
  int scalarIndex = int(header.x + 0.5) + ordinal;
  int row = u_sceneClusterGrid.x * u_sceneClusterGrid.y * u_sceneClusterGrid.z + scalarIndex / 4;
  vec4 packedIndices = texelFetch(u_sceneClusterData, ivec2(0, row), 0);
  return int(packedIndices[scalarIndex - (scalarIndex / 4) * 4] + 0.5);
}
vec4 sceneLightPositionRange(int lightIndex) { return sceneLightTexel(lightIndex, 0); }
vec4 sceneLightColorIntensity(int lightIndex) { return sceneLightTexel(lightIndex, 1); }
vec4 sceneLightDirectionType(int lightIndex) { return sceneLightTexel(lightIndex, 2); }
vec4 sceneLightShadowParams(int lightIndex) { return sceneLightTexel(lightIndex, 3); }
`;
  if (!source) return helpers;
  const body = helpers.slice(helpers.indexOf("precision"));
  const version = source.match(/^\s*#version[^\n]*(?:\n|$)/);
  if (!version) return helpers + source;
  return source.slice(0, version[0].length) + body + source.slice(version[0].length);
}

// Select the same eight-light compatibility boundary used by the clustered
// light packer. <=8 lights are passed through untouched to preserve the legacy
// uniform upload order; larger scenes opt in only when WebGL2 float textures
// are available (unless the caller explicitly forces legacy mode).
function gosxSelectWebGLLightingMode(lights: readonly any[], capabilities: any = {}, forceLegacy: boolean = false): any {
  const gl = capabilities.gl || capabilities;
  const webgl2 = capabilities.webgl2 !== undefined ? capabilities.webgl2 === true :
    !!(gl && typeof gl.texStorage2D === "function" && typeof gl.createVertexArray === "function");
  const rgba32f = capabilities.rgba32f !== undefined ? capabilities.rgba32f === true :
    !!(webgl2 && gl.RGBA32F !== undefined);
  const maxTextureSize = capabilities.maxTextureSize !== undefined ? capabilities.maxTextureSize :
    (gl && typeof gl.getParameter === "function" && gl.MAX_TEXTURE_SIZE !== undefined ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : Infinity);
  // Keep small scenes byte-for-byte on the original uniform path: no filtering,
  // normalization, or reordering is applied to their light records.
  if (lights.length <= 8) return { mode: "legacy", lights: Array.from(lights) };
  const shadowed = lights.map(function(light: any, sourceIndex: number) { return { light, sourceIndex }; })
    .filter(function(entry: any) { return !!entry.light?.castsShadow; })
    .sort(function(a: any, b: any) {
      const ap = Number.isFinite(a.light.shadowPriority) ? a.light.shadowPriority : 0;
      const bp = Number.isFinite(b.light.shadowPriority) ? b.light.shadowPriority : 0;
      return bp - ap || a.sourceIndex - b.sourceIndex;
    });
  const nonShadowed = lights.map(function(light: any, sourceIndex: number) { return { light, sourceIndex }; })
    .filter(function(entry: any) { return !entry.light?.castsShadow; });
  const selected = shadowed.concat(nonShadowed);
  if (!forceLegacy && webgl2 && rgba32f && maxTextureSize >= 4) {
    const clusterShadowSlots = selected.map(function(entry: any, index: number) {
      return entry.light?.castsShadow && index < 64 ? index : -1;
    });
    return { mode: "clustered", lights: selected.map(function(entry: any) { return entry.light; }),
      lightTextureFormat: "RGBA32F", clusterShadowSlots };
  }
  return { mode: "legacy", lights: selected.slice(0, 8).map(function(entry: any) { return entry.light; }) };
}

function sceneWebGLMaterialHasPBRLobeMaps(mat: any): boolean {
  if (!mat || typeof mat !== "object") return false;
  const d = mat.textureDescriptors;
  if (mat.parallaxScale > 0 && (mat.heightMap || d?.height) && !(mat.ormMap || d?.orm) &&
      (mat.metalnessMap || d?.metalness) && (mat.roughnessMap || d?.roughness) &&
      (mat.emissiveMap || d?.emissive) && (mat.normalMap || d?.normal)) return true;
  for (let i = 0; i < SCENE_WEBGL_PBR_LOBE_SLOTS.length; i++) {
    if (i === 7) continue;
    const s = SCENE_WEBGL_PBR_LOBE_SLOTS[i];
    const desc = mat.textureDescriptors && mat.textureDescriptors[s.descriptor];
    const url = desc && typeof desc.uri === "string" && desc.uri.trim() ? desc.uri.trim() : mat[s.prop];
    if (typeof url === "string" && url.trim() !== "" || s.strength && (mat[s.strength[0]] || mat.textureDescriptors?.[s.strength[1]])) return true;
  }
  return false;
}

function sceneWebGLPBRLobeBakeResources(gl: any, res: any): any {
  if (res.bake) return res.bake;
  const vsSrc = "#version 300 es\nprecision highp float;\nout vec2 uv;\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));uv=p;gl_Position=vec4(p*2.0-1.0,0,1);}";
  const fsSrc = "#version 300 es\nprecision highp float;\nin vec2 uv;\nout vec4 color;\nuniform sampler2D src;\nvoid main(){color=texture(src,uv);}";
  const vs = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const program = scenePBRLinkProgram(gl, vs, fs, "pbr lobe atlas");
  res.bake = { program, vs, fs, vao: gl.createVertexArray(), fbo: gl.createFramebuffer(), srcLoc: gl.getUniformLocation(program, "src") };
  return res.bake;
}

function sceneWebGLCreatePBRLobeResources(): any {
  return { atlases: new Map(), bake: null, placeholder: null, programs: new Map() };
}

function sceneWebGLPBRLobePlaceholder(gl: any, res: any): any {
  if (res.placeholder) return res.placeholder;
  const tex = gl.createTexture();
  scenePBRBindTexture(gl, 15, tex, gl.TEXTURE_2D_ARRAY);
  if (typeof gl.texStorage3D === "function") gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, SCENE_WEBGL_PBR_LOBE_SLOTS.length);
  if (typeof gl.texSubImage3D === "function") {
    const pixel = new Uint8Array([255, 255, 255, 255]);
    for (let layer = 0; layer < SCENE_WEBGL_PBR_LOBE_SLOTS.length; layer++) {
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }
  }
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  res.placeholder = tex;
  return tex;
}

function sceneWebGLPBRLobeFragment(source: string = "", lobeMaps: boolean = false): string {
  if (!lobeMaps) return source;
  return String(source || "").replace("#define GOSX_PBR_LOBE_MAPS 0", "#define GOSX_PBR_LOBE_MAPS 1\nuniform highp sampler2DArray u_pbrLobeMaps;");
}

function sceneWebGLPBRLobeProgram(gl: any, resources: any, kind: string, builder: () => any): any {
  if (resources.programs.has(kind)) return resources.programs.get(kind);
  const program = builder();
  resources.programs.set(kind, program);
  return program;
}

function sceneWebGLDisposePBRLobeResources(gl: any, resources: any): void {
  if (!resources) return;
  if (resources.placeholder) { gl.deleteTexture(resources.placeholder); resources.placeholder = null; }
  if (resources.atlases) {
    for (const atlas of resources.atlases.values()) {
      if (atlas && atlas.texture) gl.deleteTexture(atlas.texture);
    }
    resources.atlases.clear();
  }
  if (resources.programs) {
    for (const p of resources.programs.values()) {
      if (p) {
        if (p.program) gl.deleteProgram(p.program);
        if (p.vertexShader) gl.deleteShader(p.vertexShader);
        if (p.fragmentShader) gl.deleteShader(p.fragmentShader);
      }
    }
    resources.programs.clear();
  }
  const bake = resources.bake;
  resources.bake = null;
  if (bake) {
    if (bake.program) gl.deleteProgram(bake.program);
    if (bake.vs) gl.deleteShader(bake.vs);
    if (bake.fs) gl.deleteShader(bake.fs);
    if (bake.vao) gl.deleteVertexArray(bake.vao);
    if (bake.fbo) gl.deleteFramebuffer(bake.fbo);
  }
}

function sceneWebGLPreparePBRLobeAtlas(gl: any, res: any, mat: any, textureCache: any, readyOut: { ready: boolean; height?: boolean }): { texture: any; mask: number } {
  if (!res) res = sceneWebGLCreatePBRLobeResources();
  let mask = 0;
  const urls: string[] = [];
  const records: any[] = [], strengths: any[] = [];
  const descriptors = mat.textureDescriptors;
  const layers = mat.diffuseTransmissionMap || descriptors?.diffuseTransmission ||
    mat.diffuseTransmissionColorMap || descriptors?.diffuseTransmissionColor ? 10 : readyOut.height ? 8 : 7;
  const load = function(layer: number, prop: string, name: string, role: string): any {
    const desc = mat.textureDescriptors && mat.textureDescriptors[name], url = desc && typeof desc.uri === "string" && desc.uri.trim() ? desc.uri.trim() : (typeof mat[prop] === "string" ? mat[prop].trim() : "");  urls.push(url);
    const rec = url ? scenePBRLoadTexture(gl, url, textureCache, desc, role, "linear") : null, ready = Boolean(rec && rec.texture && rec.loaded && !rec.failed);
    if (rec && !rec.loaded && !rec.failed) readyOut.ready = false;  if (ready) mask |= (1 << layer);
    return ready ? rec.texture : null;
  };
  for (let i = 0; i < layers; i++) {
    if (i === 7 && !readyOut.height) { urls.push(""); records.push(null); continue; }
    const s: any = SCENE_WEBGL_PBR_LOBE_SLOTS[i];  records.push(load(i, s.prop, s.descriptor, s.role)); if (s.strength) strengths[i] = load(i, s.strength[0], s.strength[1], "data");
  }
  if (mask === 0) return { texture: sceneWebGLPBRLobePlaceholder(gl, res), mask: 0 };
  const key = JSON.stringify(urls);
  let atlas = res.atlases.get(key);
  if (!atlas) {
    atlas = { texture: gl.createTexture(), mask: -1, textures: [] };
    scenePBRBindTexture(gl, 15, atlas.texture, gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 512, 512, layers);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    res.atlases.set(key, atlas);
  }
  const textures = records.concat(Array.from({ length: layers }, function(_, i) { return strengths[i] || null; }));
  if (atlas.mask !== mask || textures.some(function(t: any, idx: number) { return atlas.textures[idx] !== t; })) {
    const bake = sceneWebGLPBRLobeBakeResources(gl, res);
    const prev = {
      program: gl.getParameter(gl.CURRENT_PROGRAM), vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
      draw: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), viewport: gl.getParameter(gl.VIEWPORT),
      active: gl.getParameter(gl.ACTIVE_TEXTURE), depth: gl.isEnabled(gl.DEPTH_TEST), blend: gl.isEnabled(gl.BLEND),
    };
    gl.useProgram(bake.program); gl.bindVertexArray(bake.vao); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bake.fbo);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.viewport(0, 0, 512, 512);
    const draw = function(texture: any) { scenePBRBindTexture(gl, 15, texture, gl.TEXTURE_2D); gl.uniform1i(bake.srcLoc, 15); gl.drawArrays(gl.TRIANGLES, 0, 3); };
    for (let layer = 0; layer < layers; layer++) {
      const main = textures[layer], strength = textures[layers + layer]; if ((!main && !strength) || (atlas.textures[layer] === main && atlas.textures[layers + layer] === strength)) continue;
      gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, atlas.texture, 0, layer);
      if (!(SCENE_WEBGL_PBR_LOBE_SLOTS[layer] as any).strength) { draw(main); continue; }
      gl.clearBufferfv?.(gl.COLOR, 0, [1, 1, 1, 1]); // one layer, two maps: strength in red, the other in green
      if (main) { gl.colorMask?.(false, true, false, false); draw(main); }  if (strength) { gl.colorMask?.(true, false, false, false); draw(strength); }  gl.colorMask?.(true, true, true, true);
    }
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prev.draw); gl.bindVertexArray(prev.vao); gl.useProgram(prev.program);
    gl.viewport(prev.viewport[0], prev.viewport[1], prev.viewport[2], prev.viewport[3]);
    if (prev.depth) gl.enable(gl.DEPTH_TEST); if (prev.blend) gl.enable(gl.BLEND);
    gl.activeTexture(prev.active);
    atlas.mask = mask;
    atlas.textures = textures;
  }
  return { texture: atlas.texture, mask };
}

// The sheen colour scaled by the sheen amount, then the sheen roughness, for the plain uniforms and SceneMaterialUBO.
// The shader adds a sheen lobe for any colour that is not black, so a material without sheen must send black.
function sceneWebGLSheenFactors(mat: any): number[] {
  const amount = clamp01(sceneNumber(mat.sheen, 0)), rgb = Array.isArray(mat.sheenColor) && mat.sheenColor.length >= 3 ? mat.sheenColor : null;
  const scale = amount > 0 ? amount : (rgb || mat.sheenColorMap ? 1 : 0);
  const channel = (i: number) => (rgb ? Math.max(0, sceneNumber(rgb[i], 1)) : 1) * scale;
  return [channel(0), channel(1), channel(2), mat.sheenRoughness != null ? clamp01(sceneNumber(mat.sheenRoughness, 0.5)) : (mat.sheenRoughnessMap ? 1 : 0.5)];
}

function sceneWebGLUploadPBRLobeUniforms(gl: any, uniforms: any, mat: any, textureCache: any, readyOut: { ready: boolean; height?: boolean }): number {
  if (!uniforms) return 0;
  if (uniforms.diffuseTransmission != null && (mat.diffuseTransmission || uniforms._thinActive)) {
    const rgb = mat.diffuseTransmissionColor, factor = clamp01(sceneNumber(mat.diffuseTransmission, 0));
    gl.uniform4f(uniforms.diffuseTransmission, clamp01(sceneNumber(rgb?.[0], 1)),
      clamp01(sceneNumber(rgb?.[1], 1)), clamp01(sceneNumber(rgb?.[2], 1)), factor);
    uniforms._thinActive = factor > 0;
  }
  if (uniforms.clearcoatRoughness) gl.uniform1f(uniforms.clearcoatRoughness, clamp01(sceneNumber(mat.clearcoatRoughness, 0)));
  if (uniforms.clearcoatNormalScale) gl.uniform1f(uniforms.clearcoatNormalScale, sceneNumber(mat.clearcoatNormalScale, 1));
  if (uniforms.sheenColor || uniforms.sheenRoughness) {
    const sheen = sceneWebGLSheenFactors(mat);
    if (uniforms.sheenColor) gl.uniform3f(uniforms.sheenColor, sheen[0], sheen[1], sheen[2]);
    if (uniforms.sheenRoughness) gl.uniform1f(uniforms.sheenRoughness, sheen[3]);
  }
  if (uniforms.iridescenceIOR) gl.uniform1f(uniforms.iridescenceIOR, mat.iridescenceIOR != null ? Math.max(1, sceneNumber(mat.iridescenceIOR, 1.3)) : 1.3);
  if (uniforms.iridescenceThicknessMin) gl.uniform1f(uniforms.iridescenceThicknessMin, mat.iridescenceThicknessMin != null ? Math.max(0, sceneNumber(mat.iridescenceThicknessMin, 100)) : 100);
  if (uniforms.iridescenceThicknessMax) gl.uniform1f(uniforms.iridescenceThicknessMax, mat.iridescenceThicknessMax != null ? Math.max(0, sceneNumber(mat.iridescenceThicknessMax, 400)) : 400);
  if (uniforms.anisotropyRotation) gl.uniform1f(uniforms.anisotropyRotation, sceneNumber(mat.anisotropyRotation, 0));
  if (uniforms.dispersion) gl.uniform1f(uniforms.dispersion, Math.max(0, sceneNumber(mat.dispersion, 0)));
  if (uniforms.pbrLobeMaps) {
    const res = textureCache ? (textureCache._gosxPBRLobeAtlasRes || (textureCache._gosxPBRLobeAtlasRes = { atlases: new Map(), bake: null })) : null;
    const baked = res ? sceneWebGLPreparePBRLobeAtlas(gl, res, mat, textureCache, readyOut) : { texture: null, mask: 0 };
    if (uniforms.pbrLobeMapMask) gl.uniform1i(uniforms.pbrLobeMapMask, baked.mask);
    if (baked.texture) {
      const unit = uniforms.detail ? (scenePBRMaxTextureUnits(gl) >= 17 ? 16 : 11) : 15;
      scenePBRBindTexture(gl, unit, baked.texture, gl.TEXTURE_2D_ARRAY);
      gl.uniform1i(uniforms.pbrLobeMaps, unit);
    }
    return baked.mask;
  } else if (uniforms.pbrLobeMapMask) gl.uniform1i(uniforms.pbrLobeMapMask, 0);
  return 0;
}

// A height source borrowed from an idle material slot must never enable
// that slot's normal shading path, in either the UBO or legacy layout.
function sceneFinishRelief(gl: WebGL2RenderingContext, uniforms: any, plan: any, mask: number) {
  const packed = plan && plan.packed && (mask & 4) !== 0;
  let source = plan ? plan.source : 0;
  if (source === 7) {
    if (!(uniforms._uboLobeMapMask & 128)) source = 0;
  } else if (source > 1) {
    const slot = source === 6 ? 1 : source, bit = 1 << slot;
    if (!uniforms._hasMaterialUBO) gl.uniform1i(uniforms[plan.maps[slot].has], 0);
    if (!(mask & bit)) source = 0;
    mask &= ~bit;
  } else if (!packed) source = 0;
  if (uniforms.relief != null && (plan || uniforms._reliefActive)) {
    gl.uniform3f(uniforms.relief, source, source ? plan.scale : 0, packed ? 1 : 0);
    uniforms._reliefActive = !!plan;
  }
  return mask;
}

// Return zero for an ordinary image, a positive value for a ready data
// texture and a negative value for a managed but pending texture.
function scenePBRBindMaterialTextures(gl: any, uniforms: any, mat: any, textureCache: any, selenaPlaceholderTexture: any) {
  // Bind texture maps. Each map uses a dedicated texture unit.
  var textureMaps = textureCache && textureCache._pbrTextureMaps;
  if (!textureMaps) {
    textureMaps = [
      ["texture", { unit: 0 }], ["normalMap", { unit: 1 }],
      ["roughnessMap", { unit: 2 }], ["metalnessMap", { unit: 3 }],
      ["emissiveMap", { unit: 4 }], ["occlusionMap", { unit: 5, hdrOnly: true }],
      ["specularIntensityMap", { descriptor: "specularIntensity", role: "specular-intensity", unit: SCENE_TEXTURE_UNIT_MATERIALS.specularIntensity }],
      ["specularColorMap", { descriptor: "specularColor", role: "specular-color", unit: SCENE_TEXTURE_UNIT_MATERIALS.specularColor }],
      ["thicknessMap", { descriptor: "thickness", role: "data", colorSpace: "linear", unit: SCENE_TEXTURE_UNIT_MATERIALS.thickness }],
    ].map(scenePBRTextureMap);
    if (textureCache) textureCache._pbrTextureMaps = textureMaps;
  }
  var loadedMask = 0, relief = (mat.ormMap || mat.heightMap || mat.textureDescriptors?.orm || mat.textureDescriptors?.height)
    ? sceneReliefBindings(mat, textureMaps, scenePBRHDRIBLAvailable(gl)) : null;
  for (var ti = 0; ti < textureMaps.length; ti++) {
    var tm = relief ? relief.maps[ti] : textureMaps[ti];
    if (!tm) { if (!uniforms._hasMaterialUBO) gl.uniform1i(uniforms[textureMaps[ti].has], 0); continue; }
    if (tm.hdrOnly && !scenePBRHDRIBLAvailable(gl)) continue;
    var descriptor = mat.textureDescriptors && mat.textureDescriptors[tm.descriptor];
    var url = descriptor && typeof descriptor.uri === "string" && descriptor.uri.trim()
      ? descriptor.uri.trim()
      : mat[tm.prop];
    var managed = sceneWebGLBindDataTextureSlot(gl, mat, tm, descriptor, url, uniforms, selenaPlaceholderTexture, textureCache);
    if (managed) {
      if (managed === -1) uniforms._lastMaterialTexturesReady = false;
      else if (ti < 8) loadedMask |= 1 << ti;
      continue;
    }
    var record = url ? scenePBRLoadTexture(gl, url, textureCache, descriptor, tm.role, tm.colorSpace) : null;
    var loaded = Boolean(record && record.texture && record.loaded);
    if (record && !record.loaded && !record.failed) {
      uniforms._lastMaterialTexturesReady = false;
    }
    if (ti < 8 && loaded) loadedMask |= 1 << ti;
    if (!uniforms._hasMaterialUBO || ti >= 8) gl.uniform1i(uniforms[tm.has], loaded ? 1 : 0);
    if (loaded) {
      scenePBRBindTexture(gl, tm.unit, record.texture, record.target);
      gl.uniform1i(uniforms[tm.sampler], tm.unit);
    }
  }
  const lobeReady = { ready: true, height: relief?.source === 7 };
  uniforms._uboLobeMapMask = sceneWebGLSafeUploadPBRLobeUniforms(gl, uniforms, mat, textureCache, lobeReady);
  if (relief || uniforms._reliefActive) loadedMask = sceneFinishRelief(gl, uniforms, relief, loadedMask);
  uniforms._uboLoadedMask = loadedMask; if (textureCache) textureCache._gosxLoadedMask = loadedMask;
  if (!lobeReady.ready) uniforms._lastMaterialTexturesReady = false;
}

function sceneWebGLBindDataTextureSlot(gl: any, mat: any, tm: any, desc: any, url: any, uniforms: any, ph: any, tc: any) {
  if (!url || typeof url !== "string") return 0;
  if (url.indexOf("gosx:data:") === 0) {
    const loaded = typeof sceneDataTextureBind === "function" &&
      sceneDataTextureBind(gl, null, tm.unit, uniforms[tm.sampler], mat, Object.assign({ name: tm.descriptor }, desc, { uri: url }), ph);
    if (uniforms[tm.has] != null) gl.uniform1i(uniforms[tm.has], loaded ? 1 : 0);
    return loaded ? 1 : -1;
  }
  return sceneWebGLBindElioUrl(gl, tm.unit, uniforms[tm.sampler], uniforms[tm.has], url, tc, ph, true) || 0;
}

function sceneWebGLUploadCustomPost(gl: WebGL2RenderingContext, p: any, effect: any, resolveSelenaUniform: any) {
  var material = { customUniforms: effect.uniforms || {} }, layout = effect.shaderLayout;
  var fields = (layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields)) ? layout.uniformBlock.fields : [];
  for (var fi = 0; fi < fields.length; fi++) {
    var field = fields[fi]; if (!field || typeof field.name !== "string") continue;
    var loc = sceneWaterUniformLocation(gl, p.program, field.name); if (!loc) continue;
    var val = typeof resolveSelenaUniform === "function" ? resolveSelenaUniform(material, layout, field, null) : selenaPostFallbackUniformValue(material, layout, field);
    if (val == null) continue; sceneSelenaUploadUniform(gl, loc, field.type, val, field.count);
  }
  if (typeof resolveSelenaUniform === "function") resolveSelenaUniform._bindPostTextures?.(p, layout, material);
}

// Opaque casters keep their depth-only program. Compile the UV and alpha
// variant only for the geometry kinds used by a cutout material.
function sceneCreateCutoutShadowProgram(gl: any, kind: string) {
  const instanced = kind === "instanced", skinned = kind === "skinned";
  let source = skinned ? sceneSkinnedShadowVertexSource() : SCENE_SHADOW_VERTEX_SOURCE;
  if (instanced) source = source.replace("uniform mat4 u_modelMatrix;", "in mat4 a_instanceMatrix; in vec4 a_instanceColor;")
    .replace("u_modelMatrix *", "a_instanceMatrix *");
  source = source.replace("void main() {", "in vec2 a_uv; out vec2 v_uv; flat out float v_alpha;\nvoid main() {\nv_uv = a_uv; v_alpha = " +
    (instanced ? "clamp(a_instanceColor.a, 0.0, 1.0);" : "1.0;"));
  const fragment = `#version 300 es
precision highp float;
in vec2 v_uv;
flat in float v_alpha;
uniform sampler2D u_cutoutMap;
uniform float u_cutout;
uniform float u_coverage;
void main() {
  if (texture(u_cutoutMap, v_uv).a * u_coverage * v_alpha < u_cutout) discard;
}`;
  return scenePBRCreateShaderProgram(gl, source, fragment, "Masked shadow", (program: any, vertexShader: any, fragmentShader: any) => {
    const attributes = scenePBRProgramLocations(gl, program, "position uv" +
      (instanced ? " instanceMatrix instanceColor" : skinned ? " joints weights" : ""), true);
    const uniforms = scenePBRProgramLocations(gl, program, "lightViewProjection modelMatrix cutoutMap coverage cutout" +
      (skinned ? " jointTexture jointTexCount" : ""));
    if (skinned) uniforms.jointMatrices = gl.getUniformLocation(program, "u_jointMatrices[0]");
    return { program, vertexShader, fragmentShader, attributes, uniforms };
  });
}

function sceneShadowCutout(gl: any, state: any, mat: any, kind: string) {
  if (!(mat?.alphaCutoff > 0)) return null;
  const opacity = Math.fround(clamp01(sceneNumber(mat.opacity, 1))), cutoff = Math.fround(mat.alphaCutoff);
  if (opacity < cutoff) return false; // No texel can reach the threshold.
  const desc = mat.textureDescriptors?.baseColor;
  const url = desc?.uri?.trim() || mat.texture;
  if (!url || typeof url !== "string") return null;
  const record = scenePBRLoadTexture(gl, url, state.textures, desc, "base-color", "srgb");
  if (!record?.loaded || !record.texture || record.target !== gl.TEXTURE_2D) return null;
  const programs = state.masks ||= {};
  if (programs[kind] === undefined) programs[kind] = sceneCreateCutoutShadowProgram(gl, kind) || null;
  const shader = programs[kind];
  if (!scenePBRPassReady(gl, shader)) {
    if (shader && !scenePBRProgramFailed(shader.program)) state.pendingMask = true;
    return null;
  }
  const mask = state.mask ||= {};
  mask.shader = shader; mask.texture = record.texture; mask.opacity = opacity; mask.cutoff = cutoff;
  return mask;
}

function sceneBindShadowCutout(gl: any, state: any, mask: any, light: any) {
  const p = mask.shader, u = p.uniforms;
  gl.useProgram(p.program);
  gl.uniformMatrix4fv(u.lightViewProjection, false, light);
  gl.uniform1f(u.cutout, mask.cutoff);
  gl.uniform1f(u.coverage, mask.opacity);
  scenePBRBindTexture(gl, 0, mask.texture, gl.TEXTURE_2D);
  gl.uniform1i(u.cutoutMap, 0);
  state.textures._sceneTextureEpoch++;
  // A two-sided cutout may be a single sheet with no back wall.
  gl.disable(gl.CULL_FACE);
}

// Expanded world-space geometry has no retained UV stream. Grow one
// scratch upload per renderer and reuse it for every light and cascade.
function sceneShadowCutoutStream(gl: any, state: any, attr: number, size: number, data: any, obj: any) {
  const start = obj.vertexOffset * size, total = obj.vertexCount * size;
  if (!(total > 0) || !data || start < 0 || start + total > data.length) return false;
  if (!state.scratch || state.scratch.length < total) state.scratch = new Float32Array(total);
  for (let i = 0; i < total; i++) state.scratch[i] = data[start + i];
  gl.bindBuffer(gl.ARRAY_BUFFER, size === 2 ? (state.maskUV ||= gl.createBuffer()) : state.buffer);
  gl.bufferData(gl.ARRAY_BUFFER, state.scratch.subarray(0, total), gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(attr);
  gl.vertexAttribPointer(attr, size, gl.FLOAT, false, 0, 0);
  return true;
}

function sceneDrawShadowCutout(gl: any, state: any, obj: any, bundle: any, light: any, base: any, bindDirect: any) {
  const mat = bundle.materials?.[obj.materialIndex || 0];
  if (!(mat?.alphaCutoff > 0) || obj._crowdBatch || obj._crowdSkin || obj._crowdMotion) return false;
  const batch = state.batches.get(obj), instanced = batch && batch.count > 1 && !batch.atlas;
  const skinned = objectIsSkinned(obj);
  const mask = sceneShadowCutout(gl, state, mat, skinned ? "skinned" : instanced ? "instanced" : "static");
  if (!mask) return mask === false;
  if (instanced && obj !== batch.objects[0]) return true;
  const shader = mask.shader, a = shader.attributes, count = obj.vertexCount;
  const retained = obj.directVertices || obj._worldBakedUpload?.resident;
  const uv = retained ? state.attribute(obj, "uvs", a.uv, 2, state.data(obj.vertices, "uvs", count, 2)) :
    sceneShadowCutoutStream(gl, state, a.uv, 2, bundle.worldMeshUVs, obj);
  if (!uv) return false;
  sceneBindShadowCutout(gl, state, mask, light);
  try {
    if (!retained) {
      gl.uniformMatrix4fv(shader.uniforms.modelMatrix, false, SHADOW_IDENTITY_MODEL_MATRIX);
      if (!sceneShadowCutoutStream(gl, state, a.position, 3, bundle.worldMeshPositions, obj)) return false;
      gl.drawArrays(gl.TRIANGLES, 0, count);
      return true;
    }
    if (instanced) {
      if (!state.attribute(obj, "positions", a.position, 3, state.data(obj.vertices, "positions", count, 3))) return false;
      gl.disableVertexAttribArray(a.instanceColor);
      gl.vertexAttrib4f(a.instanceColor, 1, 1, 1, 1);
      state.drawBatch(batch, shader, { [a.position]: true, [a.uv]: true });
      return true;
    }
    if (skinned) {
      sceneUploadSkinJoints(gl, shader.uniforms, obj.skin);
      for (const key of ["joints", "weights"]) {
        if (!state.attribute(obj, key, a[key], 4, state.data(obj.vertices, key, count, 4))) return false;
      }
    }
    const draw = bindDirect(obj, shader);
    if (!draw || !draw.count) return false;
    if (draw.indexed) gl.drawElements(gl.TRIANGLES, draw.count, gl.UNSIGNED_INT, 0);
    else gl.drawArrays(gl.TRIANGLES, 0, draw.count);
    return true;
  } finally {
    gl.disableVertexAttribArray(a.uv);
    if (skinned) { gl.disableVertexAttribArray(a.joints); gl.disableVertexAttribArray(a.weights); }
    gl.enable(gl.CULL_FACE);
    gl.useProgram(base.program);
  }
}
