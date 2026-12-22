// Shadows of materials that author their vertices: a Selena surface that
// displaces or cuts out, a CustomMaterial vertex hook, and a full Selena vertex
// shader. Each casts through the same vertex source that the colour pass draws,
// with the light as the camera and no colour output.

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
    "in vec3 v_worldPosition; in vec3 v_normal; in vec2 v_uv; in vec3 v_tangent; in vec3 v_bitangent; in vec4 v_instanceColor;\n" +
    "uniform float u_opacity; uniform float u_alphaCutoff;\n" + time + slots + sceneWebGLSelenaEmitOverrides(material, "fragment", hook) + hook + "\n" +
    "void main() {\n" +
    "SelenaSurface s = selenaSurface(SelenaSurfaceGeo(v_worldPosition, normalize(v_normal), v_uv, v_tangent, v_bitangent, normalize(v_normal), v_instanceColor));\n" +
    "if (u_opacity * clamp(v_instanceColor.a, 0.0, 1.0) * s.alpha < u_alphaCutoff) discard;\n}";
}

// host: textures (the renderer's cache), attribute/data/indices (retained
// buffers), surfaceValue, selenaProgram/selenaUpload/selenaStreams (full Selena
// shaders), customVertex/customUniforms (CustomMaterial hooks).
function createSceneWebGLAuthoredShadows(gl: any, host: any) {
  const programs = new Map<string, any>();
  const buffers: Record<string, any> = {};

  function kindOf(material: any, skinned: boolean, instanced: boolean): string {
    if (!material) return "";
    if (sceneWebGLSelenaSurfaceHook(material)) {
      return sceneWebGLSelenaSurfaceVertexHook(material) || material.alphaCutoff > 0 ? "surface" : "";
    }
    if (instanced) return "";
    if (host.isSelena(material)) return "selena";
    return !skinned && host.hasHooks(material) && String(material.customVertex || "").trim() ? "custom" : "";
  }

  function build(material: any, kind: string, variant: "static" | "skinned" | "instanced"): any {
    if (kind === "selena") return host.selenaProgram(Object.assign({}, material, { customFragment: SCENE_SHADOW_FRAGMENT_SOURCE }), variant === "skinned");
    const base = variant === "instanced" ? SCENE_PBR_INSTANCED_VERTEX_SOURCE : variant === "skinned" ? SCENE_PBR_SKINNED_VERTEX_SOURCE : SCENE_PBR_VERTEX_SOURCE;
    const vertex = kind === "custom" ? host.customVertex(material) : sceneWebGLSelenaSurfaceVertex(base, material);
    const cutout = kind === "surface" && material.alphaCutoff > 0;
    return scenePBRCreateShaderProgram(gl, vertex, cutout ? sceneWebGLSelenaShadowCutout(material) : SCENE_SHADOW_FRAGMENT_SOURCE, "Authored shadow shader",
      (program: any, vertexShader: any, fragmentShader: any) => ({ program, vertexShader, fragmentShader, cutout }));
  }

  // The ready program of a caster, or null while it has no authored one.
  function programFor(material: any, variant: "static" | "skinned" | "instanced"): any {
    const kind = kindOf(material, variant === "skinned", variant === "instanced");
    if (!kind) return null;
    const key = kind + variant + JSON.stringify([material.shaderLayout, material.customVertex, material.alphaCutoff > 0 && material.customFragment, material.shaderOverrides]);
    let info = programs.get(key);
    if (info === undefined) programs.set(key, info = build(material, kind, variant) || null);
    if (!info || !scenePBRPassReady(gl, info)) return null;
    info.kind = kind;
    return info;
  }

  function matrix(info: any, name: string, value: any) {
    const location = gl.getUniformLocation(info.program, name);
    if (location) gl.uniformMatrix4fv(location, false, value);
  }

  function number(info: any, name: string, value: number) {
    const location = gl.getUniformLocation(info.program, name);
    if (location) gl.uniform1f(location, value);
  }

  // Binds the program with the light as its camera and the material's values.
  function use(info: any, material: any, light: any) {
    gl.useProgram(info.program);
    matrix(info, "u_viewMatrix", SCENE_WEBGL_SHADOW_IDENTITY);
    matrix(info, "u_projectionMatrix", light);
    if (info.kind === "custom") {
      host.customUniforms(info, material);
      return;
    }
    const layout = material.shaderLayout, block = layout.uniformBlock;
    const prefix = String(layout.surface.glUniformPrefix || "");
    for (const field of (block && block.fields) || []) {
      const location = field && gl.getUniformLocation(info.program, prefix + field.name);
      if (location) sceneSelenaUploadUniform(gl, location, field.type, host.surfaceValue(material, layout, field, material), Math.floor(sceneNumber(field.count, 0)));
    }
    number(info, "u_time", sceneNumber(host.surfaceValue(material, layout, { name: "time", type: "float", class: "context" }, material), 0));
    if (!info.cutout) return;
    number(info, "u_opacity", clamp01(sceneNumber(material.opacity, 1)));
    number(info, "u_alphaCutoff", material.alphaCutoff);
    sceneWebGLSelenaSurfaceTextures(material);
    SCENE_WEBGL_SELENA_SURFACE_SLOTS.forEach(function(slot: string[], unit: number) {
      const desc = material.textureDescriptors?.[slot[0]];
      const record = desc && scenePBRLoadTexture(gl, desc.uri, host.textures, desc, desc.role, desc.colorSpace);
      const location = record?.loaded && gl.getUniformLocation(info.program, slot[1]);
      if (!location) return;
      scenePBRBindTexture(gl, unit, record.texture, gl.TEXTURE_2D);
      gl.uniform1i(location, unit);
    });
    host.textures._sceneTextureEpoch++;
  }

  // The streams of a surface or hook caster: its retained buffers, or its slice
  // of the baked world arrays.
  function streams(info: any, obj: any, bundle: any, used: number[]): boolean {
    const retained = obj.directVertices || obj._worldBakedUpload?.resident;
    for (const [attribute, key, size, world] of SCENE_WEBGL_SHADOW_STREAMS) {
      const location = gl.getAttribLocation(info.program, attribute);
      if (location < 0) continue;
      used.push(location);
      if (retained) {
        if (host.attribute(obj, key, location, size, host.data(obj.vertices, key, obj.vertexCount, size))) continue;
      } else if (world && bundle[world]) {
        const start = obj.vertexOffset * size;
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers[key] ||= gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(Array.prototype.slice.call(bundle[world], start, start + obj.vertexCount * size)), gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
        continue;
      }
      if (key === "positions") return false;
      gl.disableVertexAttribArray(location);
      gl.vertexAttrib4f(location, 0, key === "normals" ? 1 : 0, 0, 0);
    }
    return true;
  }

  // Draws one object. False leaves it to the plain depth programs.
  function object(obj: any, bundle: any, light: any): boolean {
    const material = bundle.materials?.[obj.materialIndex || 0];
    const skinned = objectIsSkinned(obj);
    const info = programFor(material, skinned ? "skinned" : "static");
    if (!info || !(obj.vertexCount > 0)) return false;
    const retained = Boolean(obj.directVertices || obj._worldBakedUpload?.resident);
    const model = obj.directVertices && obj.modelMatrix ? obj.modelMatrix : SCENE_WEBGL_SHADOW_IDENTITY;
    const used: number[] = [];
    if (info.kind === "selena") {
      gl.useProgram(info.program);
      host.selenaUpload(info, material, obj, light);
      if (!host.selenaStreams(info, obj, bundle)) return false;
    } else {
      use(info, material, light);
      matrix(info, "u_modelMatrix", model);
      if (skinned) {
        const skin: any = { jointMatrices: gl.getUniformLocation(info.program, "u_jointMatrices[0]"), jointTexture: gl.getUniformLocation(info.program, "u_jointTexture"), jointTexCount: gl.getUniformLocation(info.program, "u_jointTexCount") };
        const hasSkin = gl.getUniformLocation(info.program, "u_hasSkin");
        if (hasSkin) gl.uniform1i(hasSkin, 1);
        sceneUploadSkinJoints(gl, skin, obj.skin);
      }
      if (!streams(info, obj, bundle, used)) return false;
    }
    if (info.cutout) gl.disable(gl.CULL_FACE);
    gl.frontFace(obj.directVertices && sceneAffineDeterminant(obj.modelMatrix, 0) < 0 ? gl.CW : gl.CCW);
    const indexCount = retained ? host.indices(obj) : 0;
    if (indexCount > 0) gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
    else gl.drawArrays(gl.TRIANGLES, 0, obj.vertexCount);
    gl.frontFace(gl.CCW);
    if (info.cutout) gl.enable(gl.CULL_FACE);
    for (const location of used) gl.disableVertexAttribArray(location);
    return true;
  }

  // The instanced program of a surface material, shaped like the plain
  // instanced depth program, or null.
  function instanced(material: any): any {
    const info = programFor(material, "instanced");
    if (!info) return null;
    const attribute = (name: string) => gl.getAttribLocation(info.program, name);
    info.attributes ||= { position: attribute("a_position"), instanceMatrix: attribute("a_instanceMatrix"), instanceColor: attribute("a_instanceColor"),
      uv: attribute("a_uv"), normal: attribute("a_normal"), tangent: attribute("a_tangent") };
    return info.attributes.instanceMatrix < 0 ? null : info;
  }

  // Environment.Terrain casts too. Its mesh is in world space.
  function ground(environment: any): any {
    const ir = environment && environment.terrain;
    return ir ? window.__gosx_scene3d_terrain_api?.shadowMesh(host.terrain, ir) || null : null;
  }

  let groundBuffers: any = null;
  function drawGround(mesh: any, program: any) {
    if (!mesh) return;
    if (groundBuffers?.mesh !== mesh) {
      if (groundBuffers) { gl.deleteBuffer(groundBuffers.position); gl.deleteBuffer(groundBuffers.index); }
      groundBuffers = { mesh, position: gl.createBuffer(), index: gl.createBuffer() };
      gl.bindBuffer(gl.ARRAY_BUFFER, groundBuffers.position);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, groundBuffers.index);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    }
    gl.uniformMatrix4fv(program.uniforms.modelMatrix, false, SCENE_WEBGL_SHADOW_IDENTITY);
    gl.bindBuffer(gl.ARRAY_BUFFER, groundBuffers.position);
    gl.enableVertexAttribArray(program.attributes.position);
    gl.vertexAttribPointer(program.attributes.position, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, groundBuffers.index);
    gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0);
  }

  return { object, instanced, use, ground, drawGround };
}
