// Authored shaders on WebGL2 instanced meshes: CustomMaterial GLSL hooks run
// inside the instanced PBR vertex shader, and a full Selena mesh shader reads
// its model matrix from the instance stream. Both bind the geometry's custom
// streams and the mesh's per-instance Attributes by name. The shader rewriting
// and those streams are in instanced-shaders.ts, which loads on demand.

// sceneWebGLInstancedCullRadius bounds one instance: CullRadius, or the
// geometry's farthest vertex with a small margin.
function sceneWebGLInstancedCullRadius(mesh: any, geom: any): number {
  if (mesh.cullRadius > 0) return mesh.cullRadius;
  if (!(geom._gosxCullRadius > 0)) {
    let farthest = 0;
    for (let i = 0; i + 2 < geom.positions.length; i += 3) farthest = Math.max(farthest, Math.hypot(geom.positions[i], geom.positions[i + 1], geom.positions[i + 2]));
    geom._gosxCullRadius = farthest * 1.05 || 2;
  }
  return geom._gosxCullRadius;
}

function sceneWebGLInstancedSelenaProgram(gl: any, cache: Map<string, any>, material: any, selective: boolean): any {
  const vertex = window.__gosx_scene3d_instanced_shaders_api.selenaGLSL(sceneWebGLNormalizeCustomShaderSource(material.customVertex));
  if (!vertex) return null;
  const info = scenePBREnsureSelenaProgram(gl, cache, Object.assign({}, material, { customVertex: vertex }), false, selective);
  // A program still linking has no layout yet.
  if (!info || !info.layout) return info ? false : null;
  return info.instanced || (info.instanced = window.__gosx_scene3d_instanced_shaders_api.selenaProgramGL(gl, info));
}

function sceneWebGLInstancedHookProgram(gl: any, cache: Map<string, any>, material: any): any {
  const vertex = window.__gosx_scene3d_instanced_shaders_api.hookGLSL(SCENE_PBR_INSTANCED_VERTEX_SOURCE, scenePBRCustomUniformDeclarations(material.customUniforms),
    scenePBRCustomHookSource(material.customVertex, "gosxApplyCustomVertex", "(inout vec3 position, inout vec3 normal, inout vec2 uv)"));
  const fragment = scenePBRFragmentSourceForContext(gl, scenePBRBuildCustomFragmentSource(material));
  const key = scenePBRAuthoredProgramKey(cache, vertex, fragment, "instanced");
  let held = cache.get(key);
  if (!held) {
    const info = scenePBRCreateShaderProgram(gl, vertex, fragment, "Custom instanced PBR shader", function(program: any, vertexShader: any, fragmentShader: any) {
      const out: any = scenePBRFinalizeInstancedProgram(gl, { program, vertexShader, fragmentShader }, false);
      out.uniforms.customUniforms = scenePBRCustomUniformLocations(gl, program, material.customUniforms);
      out.hooks = true;
      return out;
    });
    cache.set(key, held = info ? { program: info } : { failed: true });
  }
  if (held.failed || scenePBRProgramFailed(held.program.program)) return null;
  return held.program.hooks ? held.program : false;
}

// sceneWebGLInstancedAuthoredProgram returns the program that draws an authored
// material on instances. null draws the standard shader (no authored shader, or
// one that does not compile); false skips the batch while a program links or
// instanced-shaders.ts loads.
function sceneWebGLInstancedAuthoredProgram(gl: any, cache: Map<string, any>, material: any, selective: boolean): any {
  const selena = sceneSelenaIsMaterial(material), shaders = window.__gosx_scene3d_instanced_shaders_api;
  // Uniforms without shader code change nothing, and equal objects that carry
  // them share a batch although the mount saw no instanced mesh.
  const hooked = scenePBRHasCustomHooks(material) && (material.customVertex || material.customFragment);
  if (!selena && !hooked || shaders?.failed) return null;
  if (!shaders) return false;
  return selena ? sceneWebGLInstancedSelenaProgram(gl, cache, material, selective) : sceneWebGLInstancedHookProgram(gl, cache, material);
}

// sceneWebGLBindInstancedMaterial uploads one batch's material. A Selena program
// takes its own frame and material uniforms. uploads holds the renderer's own
// upload functions and textures.
function sceneWebGLBindInstancedMaterial(gl: any, ip: any, surfaceIP: any, mesh: any, mat: any, renderPass: any, uploads: any): void {
  gl.depthMask(sceneTransmissionDepthWrite(mesh, mat, renderPass === "opaque"));
  if (ip.selena) {
    gl.uniformMatrix4fv(ip.uniforms.viewProjection, false, uploads.viewProjection);
    uploads.selena(gl, ip.selena, mat, mesh);
    sceneWebGLBindSelenaTextures(gl, ip.selena, mat, uploads.textureCache, uploads.placeholder);
  } else {
    sceneWebGLSafeBindProgramUBOs(gl, ip.program);
    uploads.pbr(ip.program, ip.uniforms, mat, mesh.materialIndex);
  }
  sceneWebGLWindUpload(gl, ip, mesh.wind);
  if (ip.hooks) uploads.custom(gl, ip.uniforms, mat.customUniforms);
  sceneWebGLUploadSelenaSurface(gl, surfaceIP, mat, uploads.value);
  if (mat && mat.detail) sceneWebGLUploadDetail(gl, uploads.detail, ip.uniforms, mat, uploads.detailEnabled);
  gl.uniform1i(ip.uniforms.receiveShadow, mesh.receiveShadow ? 1 : 0);
}

// WebGL2 has no cull compute: it culls on the CPU for cullBackend "cpu" or an authored kernel, never a batch with its own streams.
function sceneWebGLInstancedCpuCulls(mesh: any): boolean { return typeof instancePassesCullTest === "function" && typeof extractFrustumPlanesJS === "function" && !mesh.attributes && mesh.cullBackend !== "none" && (mesh.cullBackend === "cpu" || typeof mesh.cullKernelWGSL === "string" && mesh.cullKernelWGSL.trim().length > 0); }
function sceneWebGLCpuCullSurvivors(mesh: any, transformData: any, instanceColorData: any, instanceCount: number, planes: any, r: number) {
  var nT = instanceCount * 16, nC = instanceCount * 4;
  if (!mesh._cpuCullScratchTransforms || mesh._cpuCullScratchTransforms.length < nT) mesh._cpuCullScratchTransforms = new Float32Array(nT);
  var sT = mesh._cpuCullScratchTransforms, sC = null;
  if (instanceColorData) { if (!mesh._cpuCullScratchColors || mesh._cpuCullScratchColors.length < nC) mesh._cpuCullScratchColors = new Float32Array(nC); sC = mesh._cpuCullScratchColors; }
  var k = 0; for (var ci = 0; ci < instanceCount; ci++) { if (!instancePassesCullTest(transformData, ci, planes, r)) continue; sT.set(transformData.subarray(ci * 16, ci * 16 + 16), k * 16); if (sC) sC.set(instanceColorData.subarray(ci * 4, ci * 4 + 4), k * 4); k++; }
  if (k === 0 && !mesh.castShadow && !mesh._taaTrackInstances) return { skip: true, instanceCount, transformData, instanceColorData };
  return (k > 0 && k < instanceCount) ? { skip: false, instanceCount: k, transformData: sT.subarray(0, k * 16), instanceColorData: sC ? sC.subarray(0, k * 4) : null } : { skip: false, instanceCount, transformData, instanceColorData };
}

// sceneWebGLShadowFit returns a function that gives the box the shadow maps of
// this frame must cover: the ordinary meshes and every instance. It reads the
// matrices as they come. Preparing them here would overwrite the ones that a
// batch with the same ID still has to draw with.
function sceneWebGLShadowFit(bundle: any): () => any {
  let fit: any = null;
  return () => fit ||= sceneShadowComputeBounds(bundle, false, (mesh: any) => {
    const matrices = mesh._cachedTransforms || mesh.transforms;
    if (!matrices || (mesh.shadowCulled ?? mesh.viewCulled)) return null;
    return expandInstancedBounds(null, mesh, matrices, Math.min(Math.floor(matrices.length / 16) || 0, sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0))));
  }) || sceneShadowComputeBounds(bundle);
}
