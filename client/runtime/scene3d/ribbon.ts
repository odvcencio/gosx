// ribbon.ts -- camera-facing trails whose points a command replaces each frame.
//
// This module ships in the lazy bootstrap-feature-scene3d-ribbon.js chunk, which
// a page advertises only for a scene that declares ribbons (scene/ribbon.go).
// The renderers call webgl or webgpu once per frame and dispose when they
// release their context.
//
// Geometry. A ribbon holds up to `capacity` points, head first. For each point
// the CPU emits two vertices, one on each side of the path, offset along
// cross(tangent, toCamera) so the strip faces the camera. Width runs linearly
// from headWidth to tailWidth and alpha from headAlpha to tailAlpha. A vertex
// is x, y, z, alpha (16 bytes). Width is in world units, or in CSS pixels when
// widthMode is "screen" (the strip then keeps its pixel width at any depth).
//
// Buffers. Each ribbon owns one vertex buffer sized for capacity * 2 vertices
// and one index buffer for the whole capacity. A frame rewrites only the first
// count * 2 vertices of the vertex buffer in place. A buffer is created again
// only when the ribbon's capacity grows.
(function() {
const SCENE_RIBBON_VERTEX_FLOATS = 4;
const SCENE_RIBBON_VERTEX_BYTES = SCENE_RIBBON_VERTEX_FLOATS * 4;
const SCENE_RIBBON_MAX_CAPACITY = 256;

const sceneRibbonStats: any = { builds: 0, uploads: 0, uploadBytes: 0, bufferCreates: 0, draws: 0, skippedBuilds: 0 };

// Overlay ribbons (scene.Ribbon.Overlay) draw after ordinary ribbons, sorted by
// overlayOrder. The list is returned unchanged when no ribbon overlays.
function sceneRibbonOrdered(ribbons: any[]): any[] {
  if (!ribbons.some(function(r: any) { return r && r.overlay; })) return ribbons;
  const key = function(r: any): number { return r && r.overlay ? 1 : 0; };
  return ribbons.map(function(r: any, i: number) { return [r, i]; }).sort(function(a: any, b: any) {
    return key(a[0]) - key(b[0]) || (key(a[0]) ? (a[0].overlayOrder | 0) - (b[0].overlayOrder | 0) : 0) || a[1] - b[1];
  }).map(function(pair: any) { return pair[0]; });
}

// The overlay depth bias is shared with the mesh renderers.
function sceneRibbonBias(ribbon?: any): any {
  const api: any = (window as any).__gosx_scene3d_api;
  if (api && api.sceneOverlayBias) return api.sceneOverlayBias(ribbon);
  if (ribbon && ribbon.overlayBias && typeof ribbon.overlayBias === "object") {
    let slope = Number(ribbon.overlayBias.slope);
    if (!Number.isFinite(slope) || slope === 0) slope = -2;
    else if (slope < -64) slope = -64;
    else if (slope > 64) slope = 64;
    let units = Number(ribbon.overlayBias.units);
    units = Number.isFinite(units) && units !== 0 ? Math.trunc(units) : -2000;
    if (units === 0) units = -2000;
    else if (units < -65536) units = -65536;
    else if (units > 65536) units = 65536;
    return { slope, units };
  }
  return { slope: -2, units: -2000 };
}

// WebGPU depth state for a ribbon: it never writes depth.
function sceneRibbonDepthState(mode: string, bias?: any): any {
  const state: any = { format: "depth24plus", depthWriteEnabled: false, depthCompare: mode === "always" ? "always" : "less-equal" };
  if (mode === "bias") { const b = bias || sceneRibbonBias(); state.depthBias = b.units; state.depthBiasSlopeScale = b.slope; }
  return state;
}

function sceneRibbonClamp01(value: number): number { return value < 0 ? 0 : value > 1 ? 1 : value; }

const sceneRibbonColorCache = new Map<string, number[]>();

// sceneRibbonColor reads "#rgb", "#rrggbb", "#rrggbbaa", rgb() and rgba(). Any
// other text, including a color name, gives white.
function sceneRibbonColor(text: any, out: number[]): number[] {
  out[0] = out[1] = out[2] = out[3] = 1;
  if (typeof text !== "string") return out;
  const s = text.trim();
  const cached = sceneRibbonColorCache.get(s);
  if (cached) { out[0] = cached[0]; out[1] = cached[1]; out[2] = cached[2]; out[3] = cached[3]; return out; }
  if (s.charCodeAt(0) === 35) {
    const hex = s.slice(1);
    const full = hex.length === 3 || hex.length === 4 ? hex.split("").map(function(c: string) { return c + c; }).join("") : hex;
    if ((full.length === 6 || full.length === 8) && /^[0-9a-fA-F]+$/.test(full)) {
      for (let i = 0; i < full.length / 2; i++) out[i] = parseInt(full.substr(i * 2, 2), 16) / 255;
    }
    sceneRibbonColorCache.set(s, out.slice());
    return out;
  }
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(s);
  if (m) {
    for (let i = 0; i < 3; i++) out[i] = sceneRibbonClamp01(Number(m[i + 1]) / 255);
    if (m[4] !== undefined) out[3] = sceneRibbonClamp01(m[4].endsWith("%") ? parseFloat(m[4]) / 100 : Number(m[4]));
  }
  sceneRibbonColorCache.set(s, out.slice());
  return out;
}

// sceneRibbonDecodePoints fills out with x,y,z triples and returns the point
// count. raw is the wire value: base64 of little-endian float32 triples, a
// flat numeric array, or a Float32Array. It never reads more than capacity
// points or `count` points.
function sceneRibbonDecodePoints(raw: any, count: number, capacity: number, out: Float32Array, bytes: Uint8Array): number {
  const limit = Math.min(capacity, SCENE_RIBBON_MAX_CAPACITY, out.length / 3 | 0);
  if (typeof raw === "string") {
    if (!raw) return 0;
    const bin = atob(raw);
    const n = Math.min(limit, count > 0 ? count : Infinity, Math.floor(bin.length / 12));
    const len = n * 12;
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    const view = new DataView(bytes.buffer, bytes.byteOffset, len);
    for (let i = 0; i < n * 3; i++) out[i] = view.getFloat32(i * 4, true);
    return n;
  }
  if (raw && typeof raw.length === "number") {
    const n = Math.min(limit, count > 0 ? count : Infinity, Math.floor(raw.length / 3));
    for (let i = 0; i < n * 3; i++) out[i] = +raw[i];
    return n;
  }
  return 0;
}

// sceneRibbonBuildStrip writes the strip's vertices (x, y, z, alpha; two per
// point) into out and returns the vertex count: 2 * n, or 0 when n < 2.
// view and proj are column-major 4x4 matrices; height is the render height in
// CSS pixels, used only for screen-space widths.
function sceneRibbonBuildStrip(points: ArrayLike<number>, n: number, spec: any, view: ArrayLike<number>, proj: ArrayLike<number>, height: number, out: Float32Array): number {
  if (n < 2) return 0;
  const headW = +spec.headWidth || 0, tailW = +spec.tailWidth || 0;
  const headA = +spec.headAlpha, tailA = +spec.tailAlpha;
  const screen = spec.widthMode === "screen";
  const ortho = proj[15] === 1;
  // pixelScale is proj[5] * height: pixels per world unit at depth 1 is half of it.
  const pixelScale = Math.abs(proj[5]) * Math.max(1, height);
  // View matrix is rigid: camera position is -R^T t, and the camera's right
  // axis is the first row of R.
  const cx = -(view[0] * view[12] + view[1] * view[13] + view[2] * view[14]);
  const cy = -(view[4] * view[12] + view[5] * view[13] + view[6] * view[14]);
  const cz = -(view[8] * view[12] + view[9] * view[13] + view[10] * view[14]);
  const rx = view[0], ry = view[4], rz = view[8];
  const last = n - 1;
  for (let i = 0; i < n; i++) {
    const b = i * 3;
    const x = points[b], y = points[b + 1], z = points[b + 2];
    const a = i > 0 ? i - 1 : 0, c = i < last ? i + 1 : last;
    const tx = points[c * 3] - points[a * 3], ty = points[c * 3 + 1] - points[a * 3 + 1], tz = points[c * 3 + 2] - points[a * 3 + 2];
    // Orthographic view rays are parallel, so use the constant camera-backward
    // axis (the view matrix's third row) instead of the per-point direction.
    const vx = ortho ? view[2] : cx - x, vy = ortho ? view[6] : cy - y, vz = ortho ? view[10] : cz - z;
    let sx = ty * vz - tz * vy, sy = tz * vx - tx * vz, sz = tx * vy - ty * vx;
    let sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
    // Tangent zero, or parallel to the view ray: fall back to camera right.
    if (sl <= 1e-5 * Math.sqrt(tx * tx + ty * ty + tz * tz) * Math.sqrt(vx * vx + vy * vy + vz * vz)) {
      sx = rx; sy = ry; sz = rz; sl = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
    }
    const t = i / last;
    const width = headW + (tailW - headW) * t;
    let half = width * 0.5;
    if (screen) {
      // A world length L spans L * proj[5] * (height / 2) / depth pixels, so a
      // strip of `width` pixels has half-width width * depth / (proj[5] * height).
      const depth = ortho ? 1 : Math.max(1e-4, -(view[2] * x + view[6] * y + view[10] * z + view[14]));
      half = pixelScale > 0 ? width * depth / pixelScale : 0;
    }
    const k = half / sl;
    const o = i * 8;
    const alpha = headA + (tailA - headA) * t;
    out[o] = x + sx * k; out[o + 1] = y + sy * k; out[o + 2] = z + sz * k; out[o + 3] = alpha;
    out[o + 4] = x - sx * k; out[o + 5] = y - sy * k; out[o + 6] = z - sz * k; out[o + 7] = alpha;
  }
  return n * 2;
}

// sceneRibbonIndices writes the triangle list for a strip of `capacity` points.
function sceneRibbonIndices(capacity: number): Uint16Array {
  const out = new Uint16Array((capacity - 1) * 6);
  for (let i = 0; i < capacity - 1; i++) {
    const a = i * 2, o = i * 6;
    out[o] = a; out[o + 1] = a + 1; out[o + 2] = a + 2;
    out[o + 3] = a + 1; out[o + 4] = a + 3; out[o + 5] = a + 2;
  }
  return out;
}

function sceneRibbonMul(out: Float32Array, a: ArrayLike<number>, b: ArrayLike<number>): void {
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
}

function sceneRibbonCapacity(ribbon: any): number {
  return Math.max(2, Math.min(SCENE_RIBBON_MAX_CAPACITY, Math.floor(+ribbon.capacity || 8)));
}

// sceneRibbonPrepare decodes and builds one ribbon's strip when its points or
// the camera changed, and returns the CPU state. st.dirty says the vertices need
// an upload.
function sceneRibbonPrepare(st: any, ribbon: any, view: ArrayLike<number>, proj: ArrayLike<number>, height: number): any {
  if (String(st.offset) !== String(ribbon.offset)) { st.offset = ribbon.offset; st.rev = -1; }
  let moved = st.rev !== ribbon.rev || st.height !== height || st.widthMode !== ribbon.widthMode ||
    st.headWidth !== ribbon.headWidth || st.tailWidth !== ribbon.tailWidth || st.headAlpha !== ribbon.headAlpha || st.tailAlpha !== ribbon.tailAlpha;
  if (!moved) {
    for (let i = 0; i < 16; i++) if (st.view[i] !== view[i] || st.proj[i] !== proj[i]) { moved = true; break; }
  }
  if (!moved) { sceneRibbonStats.skippedBuilds++; st.dirty = false; return st; }
  if (st.rev !== ribbon.rev) {
    st.n = sceneRibbonDecodePoints(ribbon.points, ribbon.count, st.capacity, st.points, st.bytes);
    // A floating origin moves the scene; a new one decodes the points again.
    if (ribbon.offset) for (let i = 0; i < st.n * 3; i++) st.points[i] += ribbon.offset[i % 3];
  }
  st.rev = ribbon.rev; st.height = height; st.widthMode = ribbon.widthMode;
  st.headWidth = ribbon.headWidth; st.tailWidth = ribbon.tailWidth; st.headAlpha = ribbon.headAlpha; st.tailAlpha = ribbon.tailAlpha;
  for (let i = 0; i < 16; i++) { st.view[i] = view[i]; st.proj[i] = proj[i]; }
  st.vertexCount = sceneRibbonBuildStrip(st.points, st.n, ribbon, view, proj, height, st.vertices);
  st.dirty = true;
  sceneRibbonStats.builds++;
  return st;
}

function sceneRibbonNewState(capacity: number): any {
  return {
    capacity, n: 0, vertexCount: 0, rev: -1, height: 0, widthMode: "", dirty: true,
    points: new Float32Array(capacity * 3), bytes: new Uint8Array(capacity * 12),
    vertices: new Float32Array(capacity * 2 * SCENE_RIBBON_VERTEX_FLOATS),
    view: new Float32Array(16), proj: new Float32Array(16), color: [1, 1, 1, 1],
  };
}

// ---- WebGL ----------------------------------------------------------------

const SCENE_RIBBON_GL_VS = [
  "#version 300 es", "precision highp float;",
  "layout(location = 0) in vec4 a_pos;",
  "uniform mat4 u_viewProj;",
  "out float v_alpha;",
  "void main() { v_alpha = a_pos.w; gl_Position = u_viewProj * vec4(a_pos.xyz, 1.0); }",
].join("\n");
const SCENE_RIBBON_GL_FS = [
  "#version 300 es", "precision mediump float;",
  "in float v_alpha;",
  "uniform vec4 u_color;",
  "out vec4 fragColor;",
  "void main() { fragColor = vec4(u_color.rgb, u_color.a * v_alpha); }",
].join("\n");

const sceneRibbonGLResources = new WeakMap<object, any>();

function sceneRibbonGLCompile(gl: any, type: number, source: string): any {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) { gl.deleteShader(shader); return null; }
  return shader;
}

function sceneRibbonGLProgram(gl: any, res: any): boolean {
  if (res.program && gl.isProgram(res.program)) return true;
  res.program = null; res.items.clear();
  if (res.failed) return false;
  const vs = sceneRibbonGLCompile(gl, gl.VERTEX_SHADER, SCENE_RIBBON_GL_VS), fs = sceneRibbonGLCompile(gl, gl.FRAGMENT_SHADER, SCENE_RIBBON_GL_FS);
  if (!vs || !fs) { res.failed = true; return false; }
  const program = gl.createProgram();
  gl.attachShader(program, vs); gl.attachShader(program, fs); gl.linkProgram(program);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { gl.deleteProgram(program); res.failed = true; return false; }
  res.program = program;
  res.uViewProj = gl.getUniformLocation(program, "u_viewProj");
  res.uColor = gl.getUniformLocation(program, "u_color");
  return true;
}

// sceneRibbonGLItem returns the ribbon's GPU state, creating the vertex buffer,
// index buffer and VAO only when the ribbon is new or its capacity grew.
function sceneRibbonGLItem(gl: any, res: any, ribbon: any): any {
  const capacity = sceneRibbonCapacity(ribbon);
  let item = res.items.get(ribbon.id);
  if (item && item.cpu.capacity >= capacity) return item;
  if (item) { gl.deleteBuffer(item.vbo); gl.deleteBuffer(item.ibo); gl.deleteVertexArray(item.vao); }
  item = { cpu: sceneRibbonNewState(capacity), vbo: gl.createBuffer(), ibo: gl.createBuffer(), vao: gl.createVertexArray() };
  gl.bindVertexArray(item.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, item.vbo);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 2 * SCENE_RIBBON_VERTEX_BYTES, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, SCENE_RIBBON_VERTEX_BYTES, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, sceneRibbonIndices(capacity), gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  sceneRibbonStats.bufferCreates += 3;
  res.items.set(ribbon.id, item);
  return item;
}

function sceneRibbonGLDepth(gl: any, mode: string, bias?: any): void {
  gl.depthFunc(mode === "always" ? gl.ALWAYS : gl.LEQUAL);
  if (mode === "bias") { const b = bias || sceneRibbonBias(); gl.polygonOffset(b.slope, b.units); gl.enable(gl.POLYGON_OFFSET_FILL); } else gl.disable(gl.POLYGON_OFFSET_FILL);
}

function sceneRibbonGLDraw(gl: any, ctx: any): void {
  if (!gl || !ctx || !Array.isArray(ctx.ribbons) || ctx.ribbons.length === 0 || (gl.isContextLost && gl.isContextLost())) return;
  const ribbons = sceneRibbonOrdered(ctx.ribbons);
  let res = sceneRibbonGLResources.get(gl);
  if (!res) { res = { program: null, items: new Map(), failed: false, vp: new Float32Array(16) }; sceneRibbonGLResources.set(gl, res); }
  if (!sceneRibbonGLProgram(gl, res)) return;
  sceneRibbonMul(res.vp, ctx.proj, ctx.view);
  const culled = gl.isEnabled(gl.CULL_FACE);
  gl.useProgram(res.program);
  gl.uniformMatrix4fv(res.uViewProj, false, res.vp);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(false);
  gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND);
  let blend = "", depthMode = "", biasKey = "";
  const live = new Set<string>();
  for (let r = 0; r < ribbons.length; r++) {
    const ribbon = ribbons[r];
    if (!ribbon || typeof ribbon.id !== "string") continue;
    live.add(ribbon.id);
    const item = sceneRibbonGLItem(gl, res, ribbon);
    const st = sceneRibbonPrepare(item.cpu, ribbon, ctx.view, ctx.proj, +ctx.height || 0);
    if (st.vertexCount === 0) continue;
    if (st.dirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, item.vbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, st.vertices, 0, st.vertexCount * SCENE_RIBBON_VERTEX_FLOATS);
      sceneRibbonStats.uploads++; sceneRibbonStats.uploadBytes += st.vertexCount * SCENE_RIBBON_VERTEX_BYTES;
    }
    const mode = ribbon.overlay === "always" || ribbon.overlay === "bias" ? ribbon.overlay : "";
    const bias = mode === "bias" ? sceneRibbonBias(ribbon) : null;
    const nextBiasKey = bias ? bias.slope + ":" + bias.units : "";
    if (mode !== depthMode || nextBiasKey !== biasKey) { depthMode = mode; biasKey = nextBiasKey; sceneRibbonGLDepth(gl, mode, bias); }
    if (blend !== ribbon.blend) { blend = ribbon.blend; gl.blendFunc(gl.SRC_ALPHA, blend === "additive" ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA); }
    sceneRibbonColor(ribbon.color, st.color);
    gl.uniform4f(res.uColor, st.color[0], st.color[1], st.color[2], st.color[3]);
    gl.bindVertexArray(item.vao);
    gl.drawElements(gl.TRIANGLES, (st.n - 1) * 6, gl.UNSIGNED_SHORT, 0);
    sceneRibbonStats.draws++;
  }
  gl.bindVertexArray(null);
  gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.POLYGON_OFFSET_FILL); gl.depthFunc(gl.LEQUAL);
  if (culled) gl.enable(gl.CULL_FACE);
  if (ctx.program) gl.useProgram(ctx.program); // hand the caller's program back
  if (res.items.size > live.size) {
    res.items.forEach(function(item: any, id: string) {
      if (live.has(id)) return;
      gl.deleteBuffer(item.vbo); gl.deleteBuffer(item.ibo); gl.deleteVertexArray(item.vao); res.items.delete(id);
    });
  }
}

function sceneRibbonGLDispose(gl: any): void {
  const res = sceneRibbonGLResources.get(gl);
  if (!res) return;
  res.items.forEach(function(item: any) { gl.deleteBuffer(item.vbo); gl.deleteBuffer(item.ibo); gl.deleteVertexArray(item.vao); });
  if (res.program) gl.deleteProgram(res.program);
  sceneRibbonGLResources.delete(gl);
}

// ---- WebGPU ---------------------------------------------------------------

const SCENE_RIBBON_WGSL = [
  "struct U { viewProj : mat4x4<f32>, color : vec4<f32> };",
  "@group(0) @binding(0) var<uniform> u : U;",
  "struct VOut { @builtin(position) position : vec4<f32>, @location(0) alpha : f32 };",
  "@vertex fn vertexMain(@location(0) pos : vec4<f32>) -> VOut {",
  "  var o : VOut; o.position = u.viewProj * vec4<f32>(pos.xyz, 1.0); o.alpha = pos.w; return o;",
  "}",
  "@fragment fn fragmentMain(i : VOut) -> @location(0) vec4<f32> { return vec4<f32>(u.color.rgb, u.color.a * i.alpha); }",
  "struct FOutS { @location(0) color : vec4<f32>, @location(1) specular : vec4<f32> };",
  "@fragment fn fragmentMainSpecular(i : VOut) -> FOutS {",
  "  var o : FOutS; o.color = vec4<f32>(u.color.rgb, u.color.a * i.alpha); o.specular = vec4<f32>(0.0); return o;",
  "}",
].join("\n");

const SCENE_RIBBON_GPU_BUFFER = { UNIFORM: 0x40, VERTEX: 0x20, INDEX: 0x10, COPY_DST: 0x08 };
const sceneRibbonGPUResources = new WeakMap<object, any>();
const sceneRibbonGPUByDevice = new WeakMap<object, any>();

function sceneRibbonGPUPipeline(res: any, o: any, blend: string, mode: string, bias?: any): any {
  const b = mode === "bias" ? (bias || sceneRibbonBias()) : null;
  const key = o.format + "|" + o.samples + "|" + (o.specular ? 1 : 0) + "|" + blend + "|" + mode + (b ? "|" + b.slope + ":" + b.units : "");
  let pipeline = res.pipelines.get(key);
  if (pipeline) return pipeline;
  const device = o.device;
  if (!res.module) {
    res.module = device.createShaderModule({ label: "gosx-ribbon", code: SCENE_RIBBON_WGSL });
    res.layout = device.createBindGroupLayout({ label: "gosx-ribbon", entries: [{ binding: 0, visibility: 1 | 2, buffer: { type: "uniform" } }] });
    res.pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [res.layout] });
  }
  const blendState = blend === "additive"
    ? { color: { srcFactor: "src-alpha", dstFactor: "one", operation: "add" }, alpha: { srcFactor: "one", dstFactor: "one", operation: "add" } }
    : { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" } };
  const targets: any[] = [{ format: o.format, blend: blendState }];
  if (o.specular) targets.push({ format: "rgba16float", writeMask: 0 });
  const descriptor: any = {
    label: "gosx-ribbon-" + blend,
    layout: res.pipelineLayout,
    vertex: { module: res.module, entryPoint: "vertexMain", buffers: [{ arrayStride: SCENE_RIBBON_VERTEX_BYTES, stepMode: "vertex", attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }] }] },
    fragment: { module: res.module, entryPoint: o.specular ? "fragmentMainSpecular" : "fragmentMain", targets },
    primitive: { topology: "triangle-list", cullMode: "none" },
    multisample: { count: Math.max(1, o.samples | 0) },
    depthStencil: sceneRibbonDepthState(mode, b),
  };
  pipeline = typeof o.create === "function" ? o.create(device, "render", descriptor) : device.createRenderPipeline(descriptor);
  res.pipelines.set(key, pipeline);
  return pipeline;
}

function sceneRibbonGPUItem(res: any, device: any, ribbon: any): any {
  const capacity = sceneRibbonCapacity(ribbon);
  let item = res.items.get(ribbon.id);
  if (item && item.cpu.capacity >= capacity) return item;
  if (item) { item.vbuf.destroy(); item.ibuf.destroy(); item.ubuf.destroy(); }
  const usage = (typeof GPUBufferUsage !== "undefined" ? GPUBufferUsage : SCENE_RIBBON_GPU_BUFFER) as any;
  const indices = sceneRibbonIndices(capacity);
  item = {
    cpu: sceneRibbonNewState(capacity),
    vbuf: device.createBuffer({ label: "gosx-ribbon-vertices", size: capacity * 2 * SCENE_RIBBON_VERTEX_BYTES, usage: usage.VERTEX | usage.COPY_DST }),
    ibuf: device.createBuffer({ label: "gosx-ribbon-indices", size: indices.byteLength, usage: usage.INDEX | usage.COPY_DST }),
    ubuf: device.createBuffer({ label: "gosx-ribbon-uniform", size: 80, usage: usage.UNIFORM | usage.COPY_DST }),
    uniform: new Float32Array(20), bindGroup: null,
  };
  device.queue.writeBuffer(item.ibuf, 0, indices);
  sceneRibbonStats.bufferCreates += 3;
  res.items.set(ribbon.id, item);
  return item;
}

function sceneRibbonGPUDraw(pass: any, o: any): void {
  if (!pass || !o || !o.device || !Array.isArray(o.ribbons) || o.ribbons.length === 0) return;
  const ribbons = sceneRibbonOrdered(o.ribbons);
  const device = o.device;
  let res = sceneRibbonGPUResources.get(device);
  if (!res) {
    res = { pipelines: new Map(), items: new Map(), module: null, layout: null, pipelineLayout: null, vp: new Float32Array(16) };
    sceneRibbonGPUResources.set(device, res);
  }
  if (o.owner && typeof o.owner === "object") sceneRibbonGPUByDevice.set(o.owner, device);
  sceneRibbonMul(res.vp, o.proj, o.view);
  const live = new Set<string>();
  for (let r = 0; r < ribbons.length; r++) {
    const ribbon = ribbons[r];
    if (!ribbon || typeof ribbon.id !== "string") continue;
    live.add(ribbon.id);
    const item = sceneRibbonGPUItem(res, device, ribbon);
    const st = sceneRibbonPrepare(item.cpu, ribbon, o.view, o.proj, +o.height || 0);
    if (st.vertexCount === 0) continue;
    const blend = ribbon.blend === "additive" ? "additive" : "alpha";
    const mode = ribbon.overlay === "always" || ribbon.overlay === "bias" ? ribbon.overlay : "";
    const pipeline = sceneRibbonGPUPipeline(res, o, blend, mode, mode === "bias" ? sceneRibbonBias(ribbon) : null);
    if (!item.bindGroup) item.bindGroup = device.createBindGroup({ label: "gosx-ribbon", layout: res.layout, entries: [{ binding: 0, resource: { buffer: item.ubuf } }] });
    if (st.dirty) {
      device.queue.writeBuffer(item.vbuf, 0, st.vertices, 0, st.vertexCount * SCENE_RIBBON_VERTEX_FLOATS);
      sceneRibbonStats.uploads++; sceneRibbonStats.uploadBytes += st.vertexCount * SCENE_RIBBON_VERTEX_BYTES;
    }
    sceneRibbonColor(ribbon.color, st.color);
    item.uniform.set(res.vp, 0);
    item.uniform[16] = st.color[0]; item.uniform[17] = st.color[1]; item.uniform[18] = st.color[2]; item.uniform[19] = st.color[3];
    device.queue.writeBuffer(item.ubuf, 0, item.uniform);
    // The renderer creates pipelines through a validator; require() hands back the live pipeline or throws while it is still compiling.
    // That must not leave here: the pass is open, and the renderer draws again when the pipeline is ready.
    let ready = pipeline;
    try { if (typeof o.require === "function") ready = o.require(pipeline); } catch (_pending) { continue; }
    pass.setPipeline(ready);
    pass.setBindGroup(0, item.bindGroup);
    pass.setVertexBuffer(0, item.vbuf, 0, st.vertexCount * SCENE_RIBBON_VERTEX_BYTES);
    pass.setIndexBuffer(item.ibuf, "uint16");
    pass.drawIndexed((st.n - 1) * 6);
    sceneRibbonStats.draws++;
  }
  if (res.items.size > live.size) {
    res.items.forEach(function(item: any, id: string) {
      if (live.has(id)) return;
      item.vbuf.destroy(); item.ibuf.destroy(); item.ubuf.destroy(); res.items.delete(id);
    });
  }
}

function sceneRibbonGPUDispose(owner: any): void {
  if (!owner || typeof owner !== "object") return;
  const device = sceneRibbonGPUByDevice.get(owner) || owner.device || owner;
  const res = sceneRibbonGPUResources.get(device);
  if (!res) return;
  res.items.forEach(function(item: any) { item.vbuf.destroy(); item.ibuf.destroy(); item.ubuf.destroy(); });
  sceneRibbonGPUResources.delete(device);
  sceneRibbonGPUByDevice.delete(owner);
}

function sceneRibbonDispose(context: any): void {
  if (!context) return;
  if (typeof context.createBuffer === "function" && typeof context.drawElements === "function") sceneRibbonGLDispose(context);
  else sceneRibbonGPUDispose(context);
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_ribbon_api = {
    webgl: sceneRibbonGLDraw,
    webgpu: sceneRibbonGPUDraw,
    dispose: sceneRibbonDispose,
    buildStrip: sceneRibbonBuildStrip,
    decodePoints: sceneRibbonDecodePoints,
    indices: sceneRibbonIndices,
    stats: sceneRibbonStats,
  };
}
})();
