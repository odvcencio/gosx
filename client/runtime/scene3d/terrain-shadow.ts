// Environment.Terrain as a shadow caster on both backends. It draws with the
// terrain chunk's own vertex stages, which that chunk lends as parts.

function sceneTerrainShadows(parts: any[]) {
const [sceneTerrainGLStatic, sceneTerrainGLModel, sceneTerrainGLShader, SCENE_TERRAIN_VERTEX_GLSL, SCENE_TERRAIN_GL_PIXEL_SCALE,
  sceneTerrainModelFor, sceneTerrainFrame, sceneTerrainUniforms, SCENE_TERRAIN_VEC4S, sceneTerrainNumber,
  sceneTerrainGPUStatic, sceneTerrainGPUModel, sceneTerrainVertexWGSL] = parts;

// The ground casts with the patches the camera's level of detail draws, over the
// whole terrain, so what shades is the surface that shows. res.shadow holds one
// selection; its key tells a cached shadow map that the shape moved.
let sceneTerrainShadowModels = 0;
function sceneTerrainShadowSelection(res: any, model: any, camera: any, height: number, pixelScale: number): any {
  const shadow = res.shadow || (res.shadow = {});
  model.shadowID ||= ++sceneTerrainShadowModels;
  const key = [model.shadowID, model.minX, model.minZ, model.baseY, camera?.x, camera?.y, camera?.z, camera?.fov, height, pixelScale, model.ir.pixelError, model.ir.patchBudget].join(":");
  if (shadow.key !== key) {
    // Without a frustum the selection is several times the camera's.
    sceneTerrainFrame(shadow, model, camera, null, height, pixelScale, 4);
    shadow.key = key;
  }
  return shadow;
}

const SCENE_TERRAIN_IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// The depth program draws the colour pass's vertex shader with the light as its camera.
function sceneTerrainGLDepth(res: any, gl: any): any {
  const vertex = sceneTerrainGLShader(gl, gl.VERTEX_SHADER, SCENE_TERRAIN_VERTEX_GLSL);
  const fragment = sceneTerrainGLShader(gl, gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float;\nvoid main() {}");
  const program = gl.createProgram();
  gl.attachShader(program, vertex); gl.attachShader(program, fragment); gl.bindAttribLocation(program, 0, "a_terrainTile"); gl.linkProgram(program);
  gl.deleteShader(vertex); gl.deleteShader(fragment);
  const at = (name: string) => gl.getUniformLocation(program, name);
  const depth = { dispose() { gl.deleteProgram(depth.program); gl.deleteVertexArray(depth.vao); gl.deleteBuffer(depth.patches); }, program, view: at("u_viewMatrix"), proj: at("u_projectionMatrix"), eye: at("u_cameraPosition"), terrain: at("u_terrain[0]"), heights: at("u_terrainHeights"),
    vao: gl.createVertexArray(), patches: gl.createBuffer(), uniforms: new Float32Array(SCENE_TERRAIN_VEC4S * 4), key: "" };
  gl.bindVertexArray(depth.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, depth.patches);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(0, 1);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, res.indexBuffer);
  gl.bindVertexArray(null);
  return depth;
}

// sceneTerrainGLShadow returns the ground as a shadow caster, { key, draw(lightMatrix) },
// or null while the height map loads and for a terrain that casts no shadow.
function sceneTerrainGLShadow(res: any, gl: any, o: any): any {
  const ir = o.environment && o.environment.terrain;
  if (!ir || ir.castShadow === false) return null;
  sceneTerrainGLStatic(res, gl);
  if (Array.isArray(ir.tiles) && ir.tiles.length > 0) {
    const tiles = (window as any).__gosx_scene3d_terrain_tiles_api;
    return tiles ? tiles.shadowGL(res, gl, o, ir, sceneTerrainShadowSelection, sceneTerrainGLDepth, SCENE_TERRAIN_IDENTITY) : null;
  }
  const model = sceneTerrainModelFor(res, ir);
  if (!model) return null;
  sceneTerrainGLModel(res, gl, model);
  const shadow = sceneTerrainShadowSelection(res, model, o.camera, res.viewHeight || o.height, SCENE_TERRAIN_GL_PIXEL_SCALE);
  const depth = res.depth || (res.depth = sceneTerrainGLDepth(res, gl));
  if (depth.key !== shadow.key) {
    gl.bindBuffer(gl.ARRAY_BUFFER, depth.patches);
    gl.bufferData(gl.ARRAY_BUFFER, shadow.patches.subarray(0, shadow.count * 4), gl.DYNAMIC_DRAW);
    sceneTerrainUniforms(model, shadow.ranges, [0, 0, 0, 0], false, depth.uniforms);
    depth.key = shadow.key;
  }
  const camera = o.camera || {};
  return {
    key: shadow.key,
    draw(light: any) {
      gl.useProgram(depth.program);
      gl.uniformMatrix4fv(depth.view, false, SCENE_TERRAIN_IDENTITY);
      gl.uniformMatrix4fv(depth.proj, false, light);
      gl.uniform3f(depth.eye, sceneTerrainNumber(camera.x, 0), sceneTerrainNumber(camera.y, 0), sceneTerrainNumber(camera.z, 0));
      gl.uniform4fv(depth.terrain, depth.uniforms);
      gl.activeTexture(gl.TEXTURE0 + res.heightUnit);
      gl.bindTexture(gl.TEXTURE_2D, res.heightTex);
      gl.uniform1i(depth.heights, res.heightUnit);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindVertexArray(depth.vao);
      gl.drawElementsInstanced(gl.TRIANGLES, res.indexCount, gl.UNSIGNED_SHORT, 0, shadow.count);
      gl.bindVertexArray(null);
    },
  };
}

// The depth pass draws the colour pass's vertex stage with the light as its camera:
// group 0 is the shadow pass's own matrix.
function sceneTerrainShadowWGSL(): string {
  return sceneTerrainVertexWGSL("struct FrameUniforms { cameraPos: vec3f };")
    .replace("@group(0) @binding(0) var<uniform> frame: FrameUniforms;", "@group(0) @binding(0) var<uniform> light: mat4x4f;\n@group(1) @binding(4) var<uniform> frame: FrameUniforms;")
    .replace("frame.projMatrix * frame.viewMatrix", "light")
    .replace(/@group\(2\)/g, "@group(1)");
}

function sceneTerrainGPUDepth(o: any): any {
  const device = o.device, visibility = GPUShaderStage.VERTEX;
  const layout = device.createBindGroupLayout({ label: "gosx-terrain-shadow", entries: [
    { binding: 0, visibility, buffer: { type: "uniform" } }, { binding: 1, visibility, texture: { sampleType: "unfilterable-float" } }, { binding: 4, visibility, buffer: { type: "uniform" } },
  ] });
  const buffer = (size: number) => device.createBuffer({ label: "gosx-terrain-shadow", size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  return { dispose() { for (const made of [this.uniform, this.eye, this.patches]) made?.destroy(); }, layout, key: "", uniforms: new Float32Array(SCENE_TERRAIN_VEC4S * 4), uniform: buffer(SCENE_TERRAIN_VEC4S * 16), eye: buffer(16), patches: null, group: null,
    pipeline: o.create(device, "render", {
      label: "gosx-terrain-shadow",
      layout: device.createPipelineLayout({ bindGroupLayouts: [o.shadowLayout, layout] }),
      vertex: { module: device.createShaderModule({ label: "gosx-terrain-shadow", code: sceneTerrainShadowWGSL() }), entryPoint: "vertexMain", buffers: [{ arrayStride: 16, stepMode: "instance", attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }] }] },
      primitive: { topology: "triangle-list", cullMode: "front" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
    }) };
}

// sceneTerrainGPUShadow returns the ground as a shadow caster, { key, draw(pass,
// shadowGroup, offset) }, or null while the height map loads and for a terrain
// that casts no shadow.
function sceneTerrainGPUShadow(res: any, o: any): any {
  const ir = o.environment && o.environment.terrain;
  if (!ir || ir.castShadow === false) return null;
  sceneTerrainGPUStatic(res, o.device);
  if (Array.isArray(ir.tiles) && ir.tiles.length > 0) {
    const tiles = (window as any).__gosx_scene3d_terrain_tiles_api;
    return tiles ? tiles.shadowGPU(res, o, ir, sceneTerrainShadowSelection, sceneTerrainGPUDepth) : null;
  }
  const model = sceneTerrainModelFor(res, ir);
  if (!model) return null;
  sceneTerrainGPUModel(res, o.device, model);
  const shadow = sceneTerrainShadowSelection(res, model, o.camera, o.height, 1);
  const depth = res.depth || (res.depth = sceneTerrainGPUDepth(o));
  if (depth.key !== shadow.key) {
    if (!depth.patches || depth.patches.size !== shadow.patches.byteLength) {
      depth.patches?.destroy();
      depth.patches = o.device.createBuffer({ label: "gosx-terrain-shadow", size: shadow.patches.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    if (shadow.count > 0) o.device.queue.writeBuffer(depth.patches, 0, shadow.patches, 0, shadow.count * 4);
    sceneTerrainUniforms(model, shadow.ranges, [0, 0, 0, 0], false, depth.uniforms);
    o.device.queue.writeBuffer(depth.uniform, 0, depth.uniforms);
    const camera = o.camera || {};
    o.device.queue.writeBuffer(depth.eye, 0, new Float32Array([sceneTerrainNumber(camera.x, 0), sceneTerrainNumber(camera.y, 0), sceneTerrainNumber(camera.z, 0), 0]));
    depth.key = shadow.key;
  }
  if (depth.view !== res.heightView) {
    depth.view = res.heightView;
    depth.group = o.device.createBindGroup({ label: "gosx-terrain-shadow", layout: depth.layout, entries: [
      { binding: 0, resource: { buffer: depth.uniform } }, { binding: 1, resource: res.heightView }, { binding: 4, resource: { buffer: depth.eye } },
    ] });
  }
  return {
    key: shadow.key,
    draw(pass: any, shadowGroup: any, offset: number) {
      pass.setPipeline(o.require(depth.pipeline));
      pass.setBindGroup(0, shadowGroup, [offset]);
      pass.setBindGroup(1, depth.group);
      pass.setVertexBuffer(0, depth.patches);
      pass.setIndexBuffer(res.index, "uint16");
      pass.drawIndexed(res.indexCount, shadow.count);
    },
  };
}

return { gl: sceneTerrainGLShadow, gpu: sceneTerrainGPUShadow };
}

// The renderers ask for the ground's caster through this.
if (typeof window !== "undefined") {
  let made: any = null;
  const shadows = () => made || (window.__gosx_scene3d_terrain_api && (made = sceneTerrainShadows(window.__gosx_scene3d_terrain_api.parts)));
  Object.assign(window.__gosx_scene3d_shadows_api, {
    terrainShadowGL: (res: any, gl: any, o: any) => shadows()?.gl(res, gl, o) || null,
    terrainShadowGPU: (res: any, o: any) => shadows()?.gpu(res, o) || null,
  });
}
