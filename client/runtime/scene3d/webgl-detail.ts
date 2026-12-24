// Opt-in WebGL detail programs and packed texture arrays. Plain JS for harnesses.
function sceneWebGLDetailFragment(source = "", detail = false) {
  if (!detail) return source;
  return source.replace("void main() {", sceneDetailShaderSource("glsl") + "\nvoid main() {\n    vec3 detailDx = dFdx(v_worldPosition);\n    vec3 detailDy = dFdy(v_worldPosition);")
    .replace("    vec3 V = normalize(u_cameraPosition - v_worldPosition);", `    DetailResult detailResult = detailApply(v_worldPosition, normalize(v_normal), detailDx, detailDy, u_cameraPosition, albedo, N, roughness);
    albedo = detailResult.albedo; N = detailResult.normal; roughness = detailResult.roughness;
    vec3 V = normalize(u_cameraPosition - v_worldPosition);`);
}
function sceneWebGLDetailProgram(gl = Object.create(null), resources = Object.create(null), kind = "base") {
  const key = sceneDetailVariantKey(kind, true);
  if (resources.programs.has(key)) return resources.programs.get(key);
  const factories: Record<string, () => any> = {
    base: function() { return createScenePBRProgram(gl, true); },
    skinned: function() { return createScenePBRSkinnedProgram(gl, true); },
    instanced: function() { return createScenePBRInstancedProgram(gl, false, true); },
    crowd: function() { return createScenePBRInstancedProgram(gl, true, true); },
    motion: function() { return createScenePBRCrowdMotionProgram(gl, true); },
  };
  const program = factories[kind]();
  if (program) Object.assign(program.uniforms, { detail: gl.getUniformLocation(program.program, "u_detail[0]"), detailAtlas: gl.getUniformLocation(program.program, "u_detailAtlas") });
  resources.programs.set(key, program);
  return program;
}
function sceneWebGLDetailBakeResources(gl = Object.create(null), resources = Object.create(null)) {
  if (resources.bake) return resources.bake;
  const vertex = "#version 300 es\nprecision highp float;\nout vec2 uv;\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));uv=p;gl_Position=vec4(p*2.0-1.0,0,1);}";
  const fragment = "#version 300 es\nprecision highp float;\nin vec2 uv;\nout vec4 color;\nuniform sampler2D src;\nuniform sampler2D rough;\nuniform vec3 flags;\nuniform bool normalPass;\nvoid main(){color=vec4(0.5);if(normalPass){color=vec4(0.5,0.5,1,1);if(flags.y>0.5)color=texture(src,uv);}else{if(flags.x>0.5)color.rgb=texture(src,uv).rgb;if(flags.z>0.5)color.a=texture(rough,uv).r;}}";
  const vs = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vertex);
  const fs = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, fragment);
  const linked = scenePBRLinkProgram(gl, vs, fs, "detail atlas");
  const placeholder = gl.createTexture();
  scenePBRBindTexture(gl, 14, placeholder, gl.TEXTURE_2D);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([128, 128, 255, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  resources.bake = { placeholder: placeholder, program: linked, vs: vs, fs: fs, vao: gl.createVertexArray(), fbo: gl.createFramebuffer() };
  return resources.bake;
}
function sceneWebGLBakeDetailAtlas(gl = Object.create(null), resources = Object.create(null), atlas = Object.create(null), records = Object.create(null), masks = Object.create(null)) {
  const bake = sceneWebGLDetailBakeResources(gl, resources);
  const previous = {
    program: gl.getParameter(gl.CURRENT_PROGRAM), vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    draw: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), viewport: gl.getParameter(gl.VIEWPORT),
    active: gl.getParameter(gl.ACTIVE_TEXTURE), depth: gl.isEnabled(gl.DEPTH_TEST), blend: gl.isEnabled(gl.BLEND),
  };
  gl.useProgram(bake.program); gl.bindVertexArray(bake.vao); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bake.fbo);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.viewport(0, 0, 512, 512);
  for (let layer = 0; layer < 4; layer++) {
    const offset = Math.floor(layer / 2) * 3, normalPass = layer % 2 === 1;
    gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, atlas.texture, 0, layer);
    const first = records[offset + (normalPass ? 1 : 0)], rough = records[offset + 2];
    scenePBRBindTexture(gl, 14, first && first.loaded ? first.texture : bake.placeholder, gl.TEXTURE_2D);
    scenePBRBindTexture(gl, 15, rough && rough.loaded ? rough.texture : bake.placeholder, gl.TEXTURE_2D);
    gl.uniform1i(gl.getUniformLocation(bake.program, "src"), 14);
    gl.uniform1i(gl.getUniformLocation(bake.program, "rough"), 15);
    gl.uniform3fv(gl.getUniformLocation(bake.program, "flags"), masks.slice(offset, offset + 3));
    gl.uniform1i(gl.getUniformLocation(bake.program, "normalPass"), normalPass ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  scenePBRBindTexture(gl, 14, atlas.texture, gl.TEXTURE_2D_ARRAY); gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previous.draw); gl.bindVertexArray(previous.vao); gl.useProgram(previous.program);
  gl.viewport(previous.viewport[0], previous.viewport[1], previous.viewport[2], previous.viewport[3]);
  if (previous.depth) gl.enable(gl.DEPTH_TEST); if (previous.blend) gl.enable(gl.BLEND);
  gl.activeTexture(previous.active);
}
function sceneWebGLPrepareDetail(gl = Object.create(null), resources = Object.create(null), material = Object.create(null), textureCache = Object.create(null)) {
  const detail = material.detail;
  const key = JSON.stringify([detail.ground, detail.steep].map(layer => layer ? [layer.albedo || "", layer.normal || "", layer.roughness || ""] : null));
  let atlas = resources.atlases.get(key);
  if (!atlas) {
    atlas = { texture: gl.createTexture(), signature: "", masks: [], sources: [] };
    scenePBRBindTexture(gl, 14, atlas.texture, gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 10, gl.RGBA8, 512, 512, 4);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    resources.atlases.set(key, atlas);
  }
  const inputs = sceneDetailTextureRecords(detail, function(url = "", role = "") {
    return scenePBRLoadTexture(gl, url, textureCache, null, role === "albedo" ? "base-color" : role, "linear");
  });
  const signature = inputs.masks.join("");
  const sources = inputs.records.map(function(record = Object.create(null)) { return record && record.loaded ? record.texture : null; });
  if (signature !== atlas.signature || sources.some(function(texture = Object.create(null), i = 0) { return !atlas.sources || atlas.sources[i] !== texture; })) {
    if (sceneWebGLDetailBakeResources(gl, resources).program) sceneWebGLBakeDetailAtlas(gl, resources, atlas, inputs.records, inputs.masks); else inputs.masks.fill(0); // no atlas, so the layers keep their plain look
    atlas.signature = signature; atlas.masks = inputs.masks;
    atlas.sources = sources;
  }
  resources.materials.set(material, atlas);
}
// Prepare the complete frame before retiring atlases shared by its materials.
function sceneWebGLPrepareDetailFrame(gl: any, resources: any, materials: any[], textureCache: any) {
  resources.materials.clear();
  for (const material of materials || []) if (material && material.detail) sceneWebGLPrepareDetail(gl, resources, material, textureCache);
  const active = new Set(resources.materials.values());
  for (const [key, atlas] of resources.atlases) {
    if (!active.has(atlas)) { gl.deleteTexture(atlas.texture); resources.atlases.delete(key); }
  }
}
// Arbitrate WebGL2's 16-sampler fragment texture unit budget when Detail + IBL + Shadows coexist.
// Keeps sampler2D, sampler2DArray, and samplerCube on distinct units so WebGL2 never raises
// INVALID_OPERATION from mixed sampler types sharing one unit.
function sceneWebGLArbitrateSamplerBudget(opts: any = Object.create(null)) {
  const maxUnits = Math.max(8, Math.floor(sceneNumber(opts && opts.maxUnits, 16)));
  const hasDetail = Boolean(opts && opts.detail);
  const hasIBL = Boolean(opts && opts.ibl);
  const hasTransmission = Boolean(opts && opts.transmission);
  const requestedShadows = Math.max(0, Math.min(2, Math.floor(sceneNumber(opts && opts.shadowCount, 2))));
  const warnings: string[] = [];
  const degraded: string[] = [];

  // Core 0..7 material sampler2D units + unit 8 thickness/fallback.
  // Remaining units 9..maxUnits-1 are shared among shadows (sampler2DArray),
  // IBL (2x samplerCube + 1x sampler2D), detail (1x sampler2DArray), and transmission.
  const material = {
    albedo: 0, normal: 1, roughness: 2, metalness: 3,
    emissive: 4, occlusion: 5, specularIntensity: 6, specularColor: 7, thickness: 8,
  };
  let nextUnit = 9;
  const available = Math.max(0, maxUnits - nextUnit);

  // Reserve minimum units needed for coexisting systems:
  // Detail (1) + IBL (3) + Shadows (up to 2) + Transmission (1)
  let detailUnit = -1;
  let iblUnits: any = null;
  const shadowUnits: number[] = [];
  let transmissionUnit = -1;

  // Allocate shadows first (1 mandatory when requested; 2nd if budget permits with Detail+IBL).
  const reserveAfterShadows = (hasIBL ? 3 : 0) + (hasDetail ? 1 : 0);
  let shadowSlots = requestedShadows;
  if (shadowSlots > 1 && nextUnit + shadowSlots + reserveAfterShadows > maxUnits) {
    shadowSlots = Math.max(1, maxUnits - nextUnit - reserveAfterShadows);
    if (shadowSlots < requestedShadows) {
      warnings.push("shadows collapsed from " + requestedShadows + " to " + shadowSlots + " slot(s) within " + maxUnits + " units");
      degraded.push("shadows-collapsed");
    }
  }
  for (let s = 0; s < shadowSlots && nextUnit < maxUnits; s++) {
    shadowUnits.push(nextUnit++);
  }

  // Allocate IBL (2 samplerCubes + 1 sampler2D = 3 units; note envMap shares brdfLUT unit when IBL active).
  if (hasIBL) {
    if (nextUnit + 2 < maxUnits) {
      iblUnits = { irradiance: nextUnit, radiance: nextUnit + 1, brdfLUT: nextUnit + 2 };
      nextUnit += 3;
    } else {
      warnings.push("IBL disabled under " + maxUnits + "-sampler budget (available=" + available + ")");
      degraded.push("ibl");
    }
  }

  // Allocate Detail atlas (sampler2DArray, 1 unit). In a 16-unit budget:
  // 0..8 (9 mat) + 9..10 (2 shadows) + 11..13 (3 IBL) + 14 (detail) = 15 units used (< 16)!
  if (hasDetail) {
    if (nextUnit < maxUnits) {
      detailUnit = nextUnit++;
    } else {
      warnings.push("Detail disabled under " + maxUnits + "-sampler budget");
      degraded.push("detail");
    }
  }

  if (hasTransmission) {
    if (nextUnit < maxUnits) {
      transmissionUnit = nextUnit++;
    } else {
      warnings.push("Transmission backdrop disabled under " + maxUnits + "-sampler budget");
      degraded.push("transmission");
    }
  }

  return {
    maxUnits: maxUnits,
    usedUnits: nextUnit,
    fitsIn16: nextUnit <= 16,
    material: material,
    shadows: shadowUnits,
    ibl: iblUnits,
    detailAtlas: detailUnit,
    transmission: transmissionUnit,
    warnings: warnings,
    degraded: degraded,
  };
}

function sceneWebGLUploadDetail(gl = Object.create(null), resources = Object.create(null), uniforms = Object.create(null), material = Object.create(null), enabled = true, unit = 15) {
  if (!uniforms.detail || !material || !material.detail) return;
  const atlas = resources.materials.get(material);
  const atlasUnit = Math.max(0, Math.floor(sceneNumber(unit, 15)));
  gl.uniform4fv(uniforms.detail, sceneDetailUniformData(material.detail, atlas.masks, enabled));
  scenePBRBindTexture(gl, atlasUnit, atlas.texture, gl.TEXTURE_2D_ARRAY);
  gl.uniform1i(uniforms.detailAtlas, atlasUnit);
}
function sceneWebGLDisposeDetail(gl = Object.create(null), resources = Object.create(null)) {
  for (const atlas of resources.atlases.values()) gl.deleteTexture(atlas.texture);
  for (const program of resources.programs.values()) {
    if (program) { gl.deleteProgram(program.program); gl.deleteShader(program.vertexShader); gl.deleteShader(program.fragmentShader); }
  }
  resources.atlases.clear(); resources.materials.clear(); resources.programs.clear(); const bake = resources.bake; resources.bake = null;
  if (bake) { gl.deleteTexture(bake.placeholder); gl.deleteProgram(bake.program); gl.deleteShader(bake.vs); gl.deleteShader(bake.fs); gl.deleteVertexArray(bake.vao); gl.deleteFramebuffer(bake.fbo); }
}
