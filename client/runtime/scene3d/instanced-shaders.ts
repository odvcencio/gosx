// Rewrites authored shaders so that one draw call covers every instance of a
// batch: a full Selena mesh shader reads its model matrix from the instance
// stream, and a CustomMaterial GLSL hook runs inside the instanced PBR vertex
// shader. The instanced draw code of both renderers calls it.
//
// It is a chunk of its own, bootstrap-feature-scene3d-instanced-shaders.js,
// because only a scene with such a material on an instanced mesh needs it. The
// mount loads it before the first frame. Until it is there the renderers leave
// those batches out, and if it cannot be loaded they draw the standard shader.
(function() {
"use strict";

const warned = new Set<string>();
const floatStreams = new WeakMap<object, Float32Array>();
const WGSL_COMPONENTS: Record<string, number> = { float: 1, vec2: 2, vec3: 3, vec4: 4 };

function warn(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn("[gosx] Scene3D instanced mesh: " + message);
}

// selenaWGSL computes the matrices vertexMain reads from four instance
// attributes at location; "" for a shader without that entry point.
function selenaWGSL(source: string, location: number): string {
  const entry = /fn\s+vertexMain\s*\(\s*(\w+\s*:\s*\w+)\s*\)([^{]*)\{/.exec(source);
  const uniform = /var<uniform>\s*(\w+)\s*:/.exec(source)?.[1];
  if (!entry || !uniform) return "";
  let end = entry.index + entry[0].length;
  for (let depth = 1; depth > 0 && end < source.length; end++) depth += source[end] === "{" ? 1 : source[end] === "}" ? -1 : 0;
  let body = source.slice(entry.index + entry[0].length, end);
  const columns = [0, 1, 2, 3].map(function(i) { return "gosxI" + i; });
  let prelude = "\n  let gosxInstance = mat4x4<f32>(" + columns.join(", ") + ");\n";
  const replace = function(name: string, local: string, value: string): void {
    const use = new RegExp("\\b" + uniform + "\\." + name + "\\b", "g");
    if (use.test(body)) prelude += "  let " + local + " = " + value + ";\n";
    body = body.replace(use, local);
  };
  replace("mvp", "gosxMVP", uniform + ".mvp * gosxInstance");
  replace("modelMatrix", "gosxModel", "gosxInstance");
  replace("normalMatrix", "gosxNormalMatrix", "mat3x3<f32>(cross(gosxI1.xyz, gosxI2.xyz), cross(gosxI2.xyz, gosxI0.xyz), cross(gosxI0.xyz, gosxI1.xyz)) * (1.0 / dot(gosxI0.xyz, cross(gosxI1.xyz, gosxI2.xyz)))");
  const inputs = columns.map(function(name, i) { return "@location(" + (location + i) + ") " + name + " : vec4<f32>"; });
  return source.slice(0, entry.index) + "fn vertexMain(" + entry[1] + ", " + inputs.join(", ") + ")" + entry[2] + "{" + prelude + body + source.slice(end);
}

function selenaStreams(layout: any): any[] {
  return [[layout.attributes, "vertex"], [layout.instanceAttributes, "instance"]].flatMap(([list, step]: any[]) => (list || []).map((a: any) => ({ name: a.name, location: a.location, size: WGSL_COMPONENTS[a.type], step }))).filter((stream: any) => stream.size);
}

// selenaStages is the shader of a batch with its vertex buffer layouts; null for
// one that WebGPU cannot draw.
function selenaStages(source: string, layout: any): any {
  const streams = selenaStreams(layout);
  const matrixLocation = streams.reduce((next: number, stream: any) => Math.max(next, stream.location + 1), 0);
  const shader = selenaWGSL(source, matrixLocation);
  if (!shader || streams.length + 1 > 8 || matrixLocation + 4 > 16) {
    warn("the Selena shader " + (shader ? "declares more attributes than WebGPU binds" : "has no vertexMain to instance"));
    return null;
  }
  const buffers = streams.map((stream: any) => ({ arrayStride: stream.size * 4, stepMode: stream.step, attributes: [{ format: stream.size === 1 ? "float32" : "float32x" + stream.size, offset: 0, shaderLocation: stream.location }] }));
  buffers.push({ arrayStride: 64, stepMode: "instance", attributes: [0, 1, 2, 3].map(function(i) { return { format: "float32x4", offset: i * 16, shaderLocation: matrixLocation + i }; }) });
  return { streams, shader, buffers };
}

// selenaBuffers uploads the streams of one batch, in the order of its layouts.
// null when the mesh or its geometry lacks one that the shader declares. owner
// keeps the per-instance buffers; colorBuffer makes the one for Colors.
function selenaBuffers(streams: any[], owner: any, mesh: any, geom: any, count: number, upload: any, colorBuffer: any): any[] | null {
  const builtin: Record<string, any> = { position: geom.positions, normal: geom.normals, uv: geom.uvs, tangent: geom.tangents };
  const colors = mesh.colors && mesh.colors.length > 0, buffers: any[] = [];
  let coloured = false;
  for (const { name, size, step } of streams) {
    let buffer: any = null;
    if (step === "vertex") {
      const custom = geom.attributes && geom.attributes[name];
      const data = builtin[name] || (custom && custom.itemSize === size ? custom.data : null);
      if (data) buffer = upload(geom, "_gosxWGPUInstancedAuthored_" + name, data);
    } else if (name === "instanceColor" && size === 4 && colors) {
      coloured = true;
      buffer = colorBuffer();
    } else {
      const stream = floatStream(mesh.attributes && mesh.attributes[name], count);
      if (stream && stream.size === size) buffer = upload(owner, "_gosxWGPUInstancedAttribute_" + name, stream.data);
    }
    if (!buffer) {
      warn("no " + step + " stream of " + size + " components for shader attribute " + name);
      return null;
    }
    buffers.push(buffer);
  }
  if (colors && !coloured) warn("Colors are set but the shader declares no instanceColor instance attribute");
  return buffers;
}

// selenaGLSL turns the per-object matrices of a Selena vertex shader into
// globals computed from the instance matrix; "" for a shader without them.
function selenaGLSL(source: string): string {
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
  if (assignments && main.test(out)) return out.replace(main, "$& " + assignments);
  warn("the Selena vertex shader has no mvp or modelMatrix to instance");
  return "";
}

// selenaProgramGL describes a linked Selena program the way the instanced draw
// reads the standard one.
function selenaProgramGL(gl: any, info: any): any {
  const at = (name: string): number => info.attributes[name] ? info.attributes[name].loc : -1;
  return {
    program: info.program,
    selena: info,
    attributes: {
      position: at("position"), normal: at("normal"), uv: at("uv"), tangent: at("tangent"),
      instanceMatrix: gl.getAttribLocation(info.program, "gosxInstance"),
      instanceColor: gl.getAttribLocation(info.program, "instanceColor"),
    },
    uniforms: { hasInstanceColor: null, receiveShadow: null, viewProjection: gl.getUniformLocation(info.program, "u_gosxViewProjection") },
  };
}

// hookGLSL is the instanced PBR vertex shader with the material's uniform
// declarations, and its vertex hook running on the local position, normal and UV.
function hookGLSL(base: string, declarations: string, hook: string): string {
  // The shipped shader is packed, so every search allows both spellings.
  const main = /void\s+main\s*\(\s*\)\s*\{/;
  if (!hook) return base.replace(main, declarations + "\n$&");
  // The instanced shader declares the wind itself.
  hook = hook.replace(/\buniform\s+(?:(?:highp|mediump|lowp)\s+)?vec4\s+u_wind\s*\[\s*3\s*\]\s*;/g, "");
  return base
    .replace(main, declarations + "\n" + hook + "\n$&\nvec3 gosxPosition = a_position; vec3 gosxNormal = a_normal; vec2 gosxUV = a_uv;\ngosxApplyCustomVertex(gosxPosition, gosxNormal, gosxUV);")
    .replace(/vec4\(a_position,\s*1(?:\.0*)?\);(\s*worldPos\.xyz\s*\+=\s*gosxWindOffset\(a_instanceMatrix,\s*)a_position\)/, "vec4(gosxPosition, 1.0);$1gosxPosition)")
    .replace(/(gosxAffineNormal\(m,\s*)a_normal\)/, "$1gosxNormal)")
    .replace(/(v_uv\s*=\s*)a_uv;/, "$1gosxUV;");
}

// floatStream is one authored stream as floats, with its width.
function floatStream(values: any, count: number): { data: Float32Array, size: number } | null {
  const size = values && count > 0 ? Math.floor(values.length / count) : 0;
  if (size < 1 || size > 4) return null;
  let data = floatStreams.get(values);
  if (!data) floatStreams.set(values, data = values instanceof Float32Array ? values : new Float32Array(values));
  return { data, size };
}

// bindGL binds the custom vertex streams of the geometry and the per-instance
// streams of the mesh for an authored WebGL program. It returns the locations it
// bound, or null when a Selena shader declares a stream that the mesh does not
// carry.
function bindGL(gl: any, ip: any, mesh: any, geom: any, count: number, bind: any, bindings: any[] | undefined): number[] | null {
  const bound: number[] = [];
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
    const stream = floatStream(streams[name], count);
    if (stream) attach(name, stream.data, stream.size, 1);
  }
  if (declared && mesh.colors && mesh.colors.length && ip.attributes.instanceColor < 0) {
    warn("Colors are set but the shader declares no instanceColor instance attribute");
  }
  for (const attribute of (declared && declared.instanceAttributes) || []) {
    const name = attribute.name;
    if (name === "instanceColor" && ip.attributes.instanceColor >= 0 && mesh.colors && mesh.colors.length) continue;
    const location = gl.getAttribLocation(ip.program, name);
    if (location >= 0 && bound.indexOf(location) < 0) {
      warn("the shader declares instance attribute " + name + " but the mesh carries no such stream");
      releaseGL(gl, bound);
      return null;
    }
  }
  return bound;
}

function releaseGL(gl: any, bound: number[]): void {
  for (const location of bound) {
    gl.vertexAttribDivisor(location, 0);
    gl.disableVertexAttribArray(location);
  }
}

window.__gosx_scene3d_instanced_shaders_api = { selenaStages, selenaBuffers, selenaGLSL, selenaProgramGL, hookGLSL, bindGL, releaseGL };
})();
