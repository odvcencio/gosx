// Shadows of materials that author their vertices: a Selena surface that
// displaces or cuts out, a CustomMaterial vertex hook, and a full Selena vertex
// shader. Each casts through the same vertex source that the colour pass draws,
// with the light as the camera and no colour output.

// kit is what the WebGL2 renderer chunk lends, in the order of
// sceneWebGLAuthoredShadowKit, its atlas source.
function sceneWebGLAuthoredShadows(kit: any[]) {
const [SCENE_WEBGL_SELENA_SURFACE_SLOTS, sceneWebGLSelenaSurfaceHook, sceneWebGLSelenaSurfaceVertexHook, sceneWebGLSelenaEmitOverrides, sceneWebGLSelenaSurfaceVertex, sceneWebGLSelenaSurfaceTextures, SCENE_SHADOW_FRAGMENT_SOURCE, SCENE_PBR_VERTEX_SOURCE, SCENE_PBR_INSTANCED_VERTEX_SOURCE, SCENE_PBR_SKINNED_VERTEX_SOURCE, scenePBRCreateShaderProgram, scenePBRPassReady, scenePBRProgramFailed, scenePBRLoadTexture, scenePBRBindTexture, sceneSelenaUploadUniform, sceneUploadSkinJoints, objectIsSkinned, sceneAffineDeterminant, clamp01] = kit;

// The uniforms, textures and streams of one Selena caster. The light is the
// camera of this pass.
function sceneWebGLShadowSelenaBind(gl: any, host: any, info: any, material: any, obj: any, bundle: any, light: any) {
  const [viewProjection, uniforms, textures, placeholder, skinUniforms, stream, skinStreams, customStreams] = host.selena();
  const camera = viewProjection.slice(), skinned = info.skinned && obj.skin;
  viewProjection.set(light); uniforms(gl, info, material, obj); viewProjection.set(camera);
  textures(gl, info, material, host.textures, placeholder); if (skinned) skinUniforms(gl, info, obj);
  for (const name of ["position", "normal", "uv", "tangent"]) stream(gl, info, name, obj, bundle, obj.vertexOffset, obj.vertexCount, Boolean(obj.directVertices && obj.vertices));
  if (skinned) skinStreams(gl, info, obj); return customStreams(gl, info, obj);
}

const SCENE_WEBGL_SHADOW_IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const SCENE_WEBGL_SHADOW_STREAMS: Array<[string, string, number, string]> = [
  ["a_position", "positions", 3, "worldMeshPositions"], ["a_normal", "normals", 3, "worldMeshNormals"],
  ["a_uv", "uvs", 2, "worldMeshUVs"], ["a_tangent", "tangents", 4, "worldMeshTangents"],
  ["a_joints", "joints", 4, ""], ["a_weights", "weights", 4, ""],
];

// The cutout of a surface material is the alpha its own hook returns.
function sceneWebGLSelenaShadowCutout(material: any): string {
  const names = (material.shaderLayout.surface.textureNames || []).slice(0, SCENE_WEBGL_SELENA_SURFACE_SLOTS.length);
  const slots = names.map((name: string, i: number) => "uniform sampler2D " + SCENE_WEBGL_SELENA_SURFACE_SLOTS[i][1] + ";\n#define " + name + " " + SCENE_WEBGL_SELENA_SURFACE_SLOTS[i][1] + "\n").join("");
  const hook = sceneWebGLSelenaSurfaceHook(material);
  const time = /\bu_time\b/.test(hook) && !/uniform\s+float\s+u_time\b/.test(hook) ? "uniform float u_time;\n" : "";
  return "#version 300 es\nprecision highp float;\nprecision highp int;\n" +
    "in vec3 v_worldPosition; in vec3 v_normal; in vec2 v_uv; in vec3 v_tangent; in vec3 v_bitangent; flat in vec4 v_instanceColor;\n" +
    "uniform float u_opacity; uniform float u_alphaCutoff;\n" + time + slots + sceneWebGLSelenaEmitOverrides(material, "fragment", hook) + hook + "\n" +
    "void main() {\n" +
    "SelenaSurface s = selenaSurface(SelenaSurfaceGeo(v_worldPosition, normalize(v_normal), v_uv, v_tangent, v_bitangent, normalize(v_normal), v_instanceColor));\n" +
    "if (u_opacity * clamp(v_instanceColor.a, 0.0, 1.0) * s.alpha < u_alphaCutoff) discard;\n}";
}

function sceneWebGLShadowKind(host: any, material: any, skinned: boolean, instanced: boolean): string {
  if (!material) return "";
  if (sceneWebGLSelenaSurfaceHook(material)) {
    return sceneWebGLSelenaSurfaceVertexHook(material) || material.alphaCutoff > 0 ? "surface" : "";
  }
  if (instanced) return "";
  if (host.isSelena(material)) return "selena";
  return !skinned && host.hasHooks(material) && String(material.customVertex || "").trim() ? "custom" : "";
}

function sceneWebGLShadowBuild(gl: any, host: any, material: any, kind: string, variant: "static" | "skinned" | "instanced"): any {
  if (kind === "selena") return host.selenaProgram(Object.assign({}, material, { customFragment: SCENE_SHADOW_FRAGMENT_SOURCE, shadowVertex: sceneWebGLShadowPancake }), variant === "skinned");
  const base = variant === "instanced" ? SCENE_PBR_INSTANCED_VERTEX_SOURCE : variant === "skinned" ? SCENE_PBR_SKINNED_VERTEX_SOURCE : SCENE_PBR_VERTEX_SOURCE;
  const vertex = kind === "custom" ? host.customVertex(material) : sceneWebGLSelenaSurfaceVertex(base, material);
  const cutout = kind === "surface" && material.alphaCutoff > 0;
  return scenePBRCreateShaderProgram(gl, sceneWebGLShadowPancake(vertex), cutout ? sceneWebGLSelenaShadowCutout(material) : SCENE_SHADOW_FRAGMENT_SOURCE, "Authored shadow shader",
    (program: any, vertexShader: any, fragmentShader: any) => ({ program, vertexShader, fragmentShader, cutout }));
}

// The ready program of a caster, or null while it has no authored one.
function sceneWebGLShadowProgramFor(ctx: any, material: any, variant: "static" | "skinned" | "instanced"): any {
  const { gl, host, programs } = ctx;
  const kind = sceneWebGLShadowKind(host, material, variant === "skinned", variant === "instanced");
  if (!kind) return null;
  const key = kind + variant + JSON.stringify([material.shaderLayout, material.customVertex, material.alphaCutoff > 0 && material.customFragment, material.shaderOverrides]);
  let info = programs.get(key);
  if (info === undefined) programs.set(key, info = sceneWebGLShadowBuild(gl, host, material, kind, variant) || null);
  if (!info || !scenePBRPassReady(gl, info)) {
    // A program that is still linking must not leave a cached map behind.
    if (info && !scenePBRProgramFailed(info.program)) host.pending(); return null;
  }
  info.kind = kind;
  return info;
}

function sceneWebGLShadowMatrix(gl: any, info: any, name: string, value: any) {
  const location = gl.getUniformLocation(info.program, name);
  if (location) gl.uniformMatrix4fv(location, false, value);
}

function sceneWebGLShadowNumber(gl: any, info: any, name: string, value: number) {
  const location = gl.getUniformLocation(info.program, name);
  if (location) gl.uniform1f(location, value);
}

// Binds the program with the light as its camera and the material's values.
function sceneWebGLShadowUse(ctx: any, info: any, material: any, light: any) {
  const { gl, host } = ctx;
  // A cutout may be a single sheet. The caller turns culling back on.
  if (info.cutout) gl.disable(gl.CULL_FACE);
  gl.useProgram(info.program);
  sceneWebGLShadowMatrix(gl, info, "u_viewMatrix", SCENE_WEBGL_SHADOW_IDENTITY);
  sceneWebGLShadowMatrix(gl, info, "u_projectionMatrix", light);
  if (info.kind === "custom") {
    host.customUniforms(info, material); return;
  }
  const layout = material.shaderLayout, block = layout.uniformBlock;
  const prefix = String(layout.surface.glUniformPrefix || "");
  for (const field of (block && block.fields) || []) {
    const location = field && gl.getUniformLocation(info.program, prefix + field.name);
    if (location) sceneSelenaUploadUniform(gl, location, field.type, host.surfaceValue(material, layout, field, material), Math.floor(sceneNumber(field.count, 0)));
  }
  sceneWebGLShadowNumber(gl, info, "u_time", sceneNumber(host.surfaceValue(material, layout, { name: "time", type: "float", class: "context" }, material), 0));
  if (info.cutout) sceneWebGLShadowCutoutValues(ctx, info, material);
}

function sceneWebGLShadowCutoutValues(ctx: any, info: any, material: any) {
  const { gl, host } = ctx;
  sceneWebGLShadowNumber(gl, info, "u_opacity", clamp01(sceneNumber(material.opacity, 1)));
  sceneWebGLShadowNumber(gl, info, "u_alphaCutoff", material.alphaCutoff);
  sceneWebGLSelenaSurfaceTextures(material);
  SCENE_WEBGL_SELENA_SURFACE_SLOTS.forEach(function(slot: string[], unit: number) {
    const desc = material.textureDescriptors?.[slot[0]]; const record = desc && scenePBRLoadTexture(gl, desc.uri, host.textures, desc, desc.role, desc.colorSpace);
    const location = record?.loaded && gl.getUniformLocation(info.program, slot[1]); if (!location) return; scenePBRBindTexture(gl, unit, record.texture, gl.TEXTURE_2D);
    gl.uniform1i(location, unit);
  });
  host.textures._sceneTextureEpoch++;
}

// The streams of a surface or hook caster: its retained buffers, or its slice
// of the baked world arrays.
function sceneWebGLShadowStreams(ctx: any, info: any, obj: any, bundle: any, used: number[]): boolean {
  const { gl, host, buffers } = ctx;
  const retained = obj.directVertices || obj._worldBakedUpload?.resident;
  for (const [attribute, key, size, world] of SCENE_WEBGL_SHADOW_STREAMS) {
    const location = gl.getAttribLocation(info.program, attribute); if (location < 0) continue; used.push(location);
    if (retained) {
      if (host.attribute(obj, key, location, size, host.data(obj.vertices, key, obj.vertexCount, size))) continue;
    } else if (world && bundle[world]) {
      const start = obj.vertexOffset * size; gl.bindBuffer(gl.ARRAY_BUFFER, buffers[key] ||= gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(Array.prototype.slice.call(bundle[world], start, start + obj.vertexCount * size)), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(location); gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0); continue;
    }
    if (key === "positions") return false; gl.disableVertexAttribArray(location); gl.vertexAttrib4f(location, 0, key === "normals" ? 1 : 0, 0, 0);
  }
  return true;
}

function sceneWebGLShadowObject(ctx: any, obj: any, bundle: any, light: any): boolean {
  const { gl, host } = ctx;
  const material = bundle.materials?.[obj.materialIndex || 0];
  const skinned = objectIsSkinned(obj);
  const info = sceneWebGLShadowProgramFor(ctx, material, skinned ? "skinned" : "static");
  if (!info || !(obj.vertexCount > 0)) return false;
  const retained = Boolean(obj.directVertices || obj._worldBakedUpload?.resident);
  const model = obj.directVertices && obj.modelMatrix ? obj.modelMatrix : SCENE_WEBGL_SHADOW_IDENTITY;
  const used: number[] = [];
  if (info.kind === "selena") {
    gl.useProgram(info.program); if (!sceneWebGLShadowSelenaBind(gl, host, info, material, obj, bundle, light)) return false;
  } else {
    sceneWebGLShadowUse(ctx, info, material, light); sceneWebGLShadowMatrix(gl, info, "u_modelMatrix", model); if (skinned) sceneWebGLShadowSkin(gl, info, obj.skin);
    if (!sceneWebGLShadowStreams(ctx, info, obj, bundle, used)) return false;
  }
  sceneWebGLShadowDraw(ctx, info, obj, retained);
  for (const location of used) gl.disableVertexAttribArray(location);
  return true;
}

function sceneWebGLShadowSkin(gl: any, info: any, skin: any) {
  const at = (name: string) => gl.getUniformLocation(info.program, name);
  const hasSkin = at("u_hasSkin");
  if (hasSkin) gl.uniform1i(hasSkin, 1);
  sceneUploadSkinJoints(gl, { jointMatrices: at("u_jointMatrices[0]"), jointTexture: at("u_jointTexture"), jointTexCount: at("u_jointTexCount") }, skin);
}

function sceneWebGLShadowDraw(ctx: any, info: any, obj: any, retained: boolean) {
  const { gl, host } = ctx;
  const mirrored = obj.directVertices && sceneAffineDeterminant(obj.modelMatrix, 0) * (sceneAffineDeterminant(obj.skin?.jointMatrices, 0) || 1) < 0;
  gl.frontFace(mirrored ? gl.CW : gl.CCW);
  const indexCount = retained ? host.indices(obj) : 0;
  if (indexCount > 0) gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
  else gl.drawArrays(gl.TRIANGLES, 0, obj.vertexCount);
  gl.frontFace(gl.CCW);
  if (info.cutout) gl.enable(gl.CULL_FACE);
}

// The instanced program of a surface material, shaped like the plain
// instanced depth program, or null.
function sceneWebGLShadowInstanced(ctx: any, material: any): any {
  const { gl } = ctx;
  const info = sceneWebGLShadowProgramFor(ctx, material, "instanced");
  if (!info) return null;
  const attribute = (name: string) => gl.getAttribLocation(info.program, name);
  // A program that linked in the background starts with an empty record.
  if (info.attributes?.instanceMatrix === undefined) info.attributes = { position: attribute("a_position"), instanceMatrix: attribute("a_instanceMatrix"), instanceColor: attribute("a_instanceColor"),
    uv: attribute("a_uv"), normal: attribute("a_normal"), tangent: attribute("a_tangent") };
  return info.attributes.instanceMatrix < 0 ? null : info;
}

// A vertex stage may move a caster toward a sun, past the depth that was fitted
// to the meshes where they stand. An orthographic map (clip w is 1) keeps it at
// the near plane.
function sceneWebGLShadowPancake(vertex: string): string {
  return vertex.replace(/void\s+main\s*\(/, "void gosxShapedMain(") + "\nvoid main() { gosxShapedMain(); if (gl_Position.w == 1.0) gl_Position.z = max(gl_Position.z, -1.0); }";
}

// host: textures (the renderer's cache), attribute/data/indices (retained
// buffers), view (camera and height), dispose (a program), surfaceValue, selenaProgram/selenaUpload/selenaStreams (full Selena
// shaders), customVertex/customUniforms (CustomMaterial hooks), pending (draw
// this pass again).
function createSceneWebGLAuthoredShadows(gl: any, host: any) {
  const ctx = { gl, host, programs: new Map(), buffers: {} as Record<string, any> };
  return {
    // Draws one object. False leaves it to the plain depth programs.
    object: (obj: any, bundle: any, light: any) => sceneWebGLShadowObject(ctx, obj, bundle, light),
    instanced: (material: any) => sceneWebGLShadowInstanced(ctx, material),
    // Binds an instanced caster's program and the vertex streams it reads
    // beside its transforms. bind returns whether the geometry has the stream.
    use(info: any, material: any, light: any, geometry: any, bind: (location: number, data: any, size: number, fallback: number[]) => boolean, bound: Record<number, boolean>) {
      for (const [name, size] of [["uv", 2], ["normal", 3], ["tangent", 4]] as Array<[string, number]>) {
        const location = info.attributes[name]; if (location >= 0 && bind(location, geometry[name + "s"], size, [0, 1, 0, 0])) bound[location] = true;
      }
      sceneWebGLShadowUse(ctx, info, material, light);
    },
    // Environment.Terrain casts too.
    ground: (environment: any) => environment?.terrain ? window.__gosx_scene3d_shadows_api.terrainShadowGL(host.terrain, gl, Object.assign({ environment }, host.view())) || null : null,
    dispose() {
      for (const info of ctx.programs.values()) if (info) host.dispose(info);
      for (const buffer of Object.values(ctx.buffers)) gl.deleteBuffer(buffer);
      ctx.programs.clear(); ctx.buffers = {};
    },
  };
}
return createSceneWebGLAuthoredShadows;
}

// The WebGL2 renderer draws authored casters through this.
if (typeof window !== "undefined") {
  window.__gosx_scene3d_shadows_api.createSceneWebGLAuthoredShadows = (gl: any, host: any, kit: any[]) => sceneWebGLAuthoredShadows(kit)(gl, host);
}
