// Authored shaders on WebGL2 instanced meshes: CustomMaterial GLSL hooks run
// inside the instanced PBR vertex shader, and a full Selena mesh shader reads
// its model matrix from the instance stream. Both bind the geometry's custom
// streams and the mesh's per-instance Attributes by name.

const sceneWebGLInstancedWarned = new Set<string>();
const sceneWebGLInstancedStreams = new WeakMap<object, Float32Array>();

function sceneWebGLInstancedWarn(message: string): void {
  if (sceneWebGLInstancedWarned.has(message)) return;
  sceneWebGLInstancedWarned.add(message);
  console.warn("[gosx] " + message);
}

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

// sceneWebGLInstancedSelenaVertex turns the per-object matrices of a Selena
// vertex shader into globals computed from the instance matrix. It returns ""
// for a shader without the expected declarations.
function sceneWebGLInstancedSelenaVertex(source: string): string {
  const matrices: [string, string, string][] = [
    ["mat4", "mvp", "u_gosxViewProjection * gosxInstance"],
    ["mat4", "modelMatrix", "gosxInstance"],
    ["mat3", "normalMatrix", "transpose(inverse(mat3(gosxInstance)))"],
  ];
  let out = source, assignments = "", inputs = "uniform mat4 u_gosxViewProjection;\nin mat4 gosxInstance;\n";
  for (const [type, name, value] of matrices) {
    const declaration = new RegExp("uniform\\s+(?:(?:highp|mediump|lowp)\\s+)?" + type + "\\s+" + name + "\\s*;");
    if (!declaration.test(out)) continue;
    out = out.replace(declaration, inputs + type + " " + name + ";");
    assignments += name + " = " + value + "; ";
    inputs = "";
  }
  const main = /void\s+main\s*\(\s*(?:void)?\s*\)\s*\{/;
  return assignments && main.test(out) ? out.replace(main, "$& " + assignments) : "";
}

function sceneWebGLInstancedSelenaProgram(gl: any, cache: Map<string, any>, material: any, selective: boolean): any {
  const vertex = sceneWebGLInstancedSelenaVertex(sceneWebGLNormalizeCustomShaderSource(material.customVertex));
  if (!vertex) {
    sceneWebGLInstancedWarn("Scene3D instanced mesh: the Selena vertex shader has no mvp or modelMatrix to instance");
    return null;
  }
  const info = scenePBREnsureSelenaProgram(gl, cache, Object.assign({}, material, { customVertex: vertex }), false, selective);
  // A program still linking has no layout yet.
  if (!info || !info.layout) return info ? false : null;
  return info.instanced || (info.instanced = {
    program: info.program,
    selena: info,
    attributes: {
      position: info.attributes.position ? info.attributes.position.loc : -1,
      normal: info.attributes.normal ? info.attributes.normal.loc : -1,
      uv: info.attributes.uv ? info.attributes.uv.loc : -1,
      tangent: info.attributes.tangent ? info.attributes.tangent.loc : -1,
      instanceMatrix: gl.getAttribLocation(info.program, "gosxInstance"),
      instanceColor: gl.getAttribLocation(info.program, "instanceColor"),
    },
    uniforms: { hasInstanceColor: null, receiveShadow: null, viewProjection: gl.getUniformLocation(info.program, "u_gosxViewProjection") },
  });
}

// sceneWebGLInstancedHookVertex is the instanced PBR vertex shader with the
// material's vertex hook running on the local position, normal and UV.
function sceneWebGLInstancedHookVertex(material: any): string {
  const declarations = scenePBRCustomUniformDeclarations(material.customUniforms);
  // The instanced shader declares the wind itself.
  const hook = scenePBRCustomHookSource(material.customVertex, "gosxApplyCustomVertex", "(inout vec3 position, inout vec3 normal, inout vec2 uv)")
    .replace(/\buniform\s+(?:(?:highp|mediump|lowp)\s+)?vec4\s+u_wind\s*\[\s*3\s*\]\s*;/g, "");
  // The shipped shader is packed, so every search allows both spellings.
  const main = /void\s+main\s*\(\s*\)\s*\{/;
  if (!hook) return SCENE_PBR_INSTANCED_VERTEX_SOURCE.replace(main, declarations + "\n$&");
  return SCENE_PBR_INSTANCED_VERTEX_SOURCE
    .replace(main, declarations + "\n" + hook + "\n$&\nvec3 gosxPosition = a_position; vec3 gosxNormal = a_normal; vec2 gosxUV = a_uv;\ngosxApplyCustomVertex(gosxPosition, gosxNormal, gosxUV);")
    .replace(/vec4\(a_position,\s*1(?:\.0*)?\);(\s*worldPos\.xyz\s*\+=\s*gosxWindOffset\(a_instanceMatrix,\s*)a_position\)/, "vec4(gosxPosition, 1.0);$1gosxPosition)")
    .replace(/(gosxAffineNormal\(m,\s*)a_normal\)/, "$1gosxNormal)")
    .replace(/(v_uv\s*=\s*)a_uv;/, "$1gosxUV;");
}

function sceneWebGLInstancedHookProgram(gl: any, cache: Map<string, any>, material: any): any {
  const vertex = sceneWebGLInstancedHookVertex(material);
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
// one that does not compile); false skips the batch while a program links.
function sceneWebGLInstancedAuthoredProgram(gl: any, cache: Map<string, any>, material: any, selective: boolean): any {
  if (sceneSelenaIsMaterial(material)) return sceneWebGLInstancedSelenaProgram(gl, cache, material, selective);
  return scenePBRHasCustomHooks(material) ? sceneWebGLInstancedHookProgram(gl, cache, material) : null;
}

// sceneWebGLInstancedStream is one authored stream as floats, with its width.
function sceneWebGLInstancedStream(values: any, count: number): { data: Float32Array, size: number } | null {
  const size = values && count > 0 ? Math.floor(values.length / count) : 0;
  if (size < 1 || size > 4) return null;
  let data = sceneWebGLInstancedStreams.get(values);
  if (!data) sceneWebGLInstancedStreams.set(values, data = values instanceof Float32Array ? values : new Float32Array(values));
  return { data, size };
}

// sceneWebGLBindInstancedStreams binds the custom vertex streams of the geometry
// and the per-instance streams of the mesh for an authored program. It returns
// the locations it bound, or null when a Selena shader declares a stream that
// the mesh does not carry.
function sceneWebGLBindInstancedStreams(gl: any, ip: any, mesh: any, geom: any, count: number, bind: any, bindings: any[] | undefined): number[] | null {
  const bound: number[] = [];
  if (!ip) return bound;
  const declared = ip.selena ? ip.selena.layout : null;
  const attach = function(name: string, data: any, size: number, divisor: number): void {
    const location = gl.getAttribLocation(ip.program, name);
    if (location < 0 || !bind(location, data, size, [0, 0, 0, 1], bindings)) return;
    gl.vertexAttribDivisor(location, divisor);
    if (bindings) bindings[bindings.length - 1].divisor = divisor;
    bound.push(location);
  };
  for (const name of Object.keys(geom.attributes || {})) {
    attach(name, geom.attributes[name].data, geom.attributes[name].itemSize, 0);
  }
  const streams = mesh.attributes || {};
  for (const name of Object.keys(streams)) {
    const stream = sceneWebGLInstancedStream(streams[name], count);
    if (stream) attach(name, stream.data, stream.size, 1);
  }
  if (declared && mesh.colors && mesh.colors.length && ip.attributes.instanceColor < 0) {
    sceneWebGLInstancedWarn("Scene3D instanced mesh: Colors are set but the shader declares no instanceColor instance attribute");
  }
  for (const attribute of (declared && declared.instanceAttributes) || []) {
    const name = attribute.name;
    if (name === "instanceColor" && ip.attributes.instanceColor >= 0 && mesh.colors && mesh.colors.length) continue;
    const location = gl.getAttribLocation(ip.program, name);
    if (location >= 0 && bound.indexOf(location) < 0) {
      sceneWebGLInstancedWarn("Scene3D instanced mesh: the shader declares instance attribute " + name + " but the mesh carries no such stream");
      sceneWebGLReleaseInstancedStreams(gl, bound);
      return null;
    }
  }
  return bound;
}

function sceneWebGLReleaseInstancedStreams(gl: any, bound: number[]): void {
  for (const location of bound) {
    gl.vertexAttribDivisor(location, 0);
    gl.disableVertexAttribArray(location);
  }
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
