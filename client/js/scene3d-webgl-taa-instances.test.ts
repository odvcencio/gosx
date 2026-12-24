"use strict";
// WebGL2 TAA with scene.TAA.TrackInstances: an instanced mesh whose instance matrices change draws motion vectors from last frame's
// matrices, an unchanged one draws none, a blended mover writes the reactive mask where the scene depth shows it, and with the option
// off the velocity pass is never used for an instanced mesh.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { createWebGLRendererForPost, makeWebGLBundleWithCustomPost } = require("./runtime-test-harness.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeBuffer = import("./runtime-test-harness.ts").FakeBuffer;
interface InstancedDraw { kind: "mask" | "velocity"; count: number; instances: number; previous: number[] | null }

function harness(trackInstances: boolean, blend?: string) {
  const h = createWebGLRendererForPost({ fresh: true });
  const gl = h.canvas.getContext("webgl2");
  gl.TEXTURE1 = gl.TEXTURE0 + 1; gl.FRAMEBUFFER_COMPLETE = 0x8cd5; gl.MAX_VERTEX_UNIFORM_VECTORS = 0x8dfb;
  gl.checkFramebufferStatus = () => gl.FRAMEBUFFER_COMPLETE; gl.deleteRenderbuffer = () => {};
  gl.MAX = gl.MAX || 0x8008; gl.blendEquationSeparate = gl.blendEquationSeparate || (() => {}); gl.blendFuncSeparate = gl.blendFuncSeparate || (() => {});
  const ext = gl.getExtension.bind(gl);
  gl.getExtension = (name) => name === "EXT_color_buffer_float" ? {} : ext(name);
  const draws: InstancedDraw[] = [], previousAt = [];
  let arrayBuffer: FakeBuffer | null = null, matrixLocations: Record<number, FakeBuffer | null> = {};
  const bindBuffer = gl.bindBuffer.bind(gl), pointer = gl.vertexAttribPointer.bind(gl), drawInstanced = gl.drawArraysInstanced.bind(gl);
  gl.bindBuffer = (target, buffer) => { if (target === gl.ARRAY_BUFFER) arrayBuffer = buffer; return bindBuffer(target, buffer); };
  gl.vertexAttribPointer = (location, ...rest) => { matrixLocations[location] = arrayBuffer; return pointer(location, ...rest); };
  gl.drawArraysInstanced = function (mode, first, count, instances) {
    const source = this._activeProgram ? this.programShaderSources(this._activeProgram) : "";
    if (source.includes("a_p0") || source.includes("u_sceneDepth")) {
      const buffer = matrixLocations[5];
      draws.push({ kind: source.includes("u_sceneDepth") ? "mask" : "velocity", count, instances, previous: buffer && this.bufferUploads.get(buffer.id) ? Array.from(this.bufferUploads.get(buffer.id)!) : null });
    }
    return drawInstanced(mode, first, count, instances);
  };
  const F32 = vm.runInContext("Float32Array", h.env.context);
  const mount = h.env.document.createElement("div"); mount.appendChild(h.canvas);
  const bundle = makeWebGLBundleWithCustomPost();
  bundle.postEffects = [{ kind: "toneMapping" }, { kind: "taa", trackInstances }];
  bundle.materials = [{ id: "m", color: "#ffffff", blendMode: blend }];
  let x = 0;
  const set = (matrices: ArrayLike<number>) => {
    // The engine hands the renderer a new record each frame.
    bundle.instancedMeshes = [{ id: "ball", kind: "box", width: 1, height: 1, depth: 1, count: matrices.length / 16, instanceCount: matrices.length / 16, materialIndex: 0, castShadow: false, receiveShadow: false, transforms: Array.from(matrices) }];
  };
  const matrices = (...xs: number[]) => { const m = new F32(xs.length * 16); xs.forEach((v, i) => { m.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, v, 0, 0, 1], i * 16); }); return m; };
  const frame = (xs: number[], ids?: string[]) => {
    draws.length = 0; set(matrices(...xs));
    if (ids) Object.assign(bundle.instancedMeshes[0], { _gosxObjectBatch: true, sourceObjectIds: ids });
    h.renderer.render(bundle, { width: h.canvas.width, height: h.canvas.height }); return draws.slice();
  };
  const frameBatch = (ids: string[], xs: number[]) => frame(xs, ids);
  return { ...h, gl, frame, frameBatch, matrices, draws };
}

test("a moved instanced mesh issues one instanced velocity draw whose previous stream holds last frame's matrices", () => {
  const h = harness(true);
  try {
    for (let i = 0; i < 3; i++) h.frame([0, 3]);
    const draws = h.frame([0.25, 3.5]);
    assert.equal(draws.filter((d) => d.kind === "velocity").length, 1);
    assert.equal(draws[0].instances, 2);
    assert.deepEqual([draws[0].previous![12], draws[0].previous![28]], [0, 3], "last frame's matrices, not this frame's");
  } finally { h.renderer.dispose(); }
});

test("an unchanged instanced mesh issues no velocity draw", () => {
  const h = harness(true);
  try {
    for (let i = 0; i < 3; i++) h.frame([0, 3]);
    assert.deepEqual(h.frame([0, 3]), []);
  } finally { h.renderer.dispose(); }
});

test("a slot a count change added is its own previous matrix", () => {
  const h = harness(true);
  try {
    for (let i = 0; i < 3; i++) h.frame([0, 3]);
    const draws = h.frame([0, 3, 9]);
    assert.equal(draws.length, 1);
    assert.deepEqual([draws[0].previous![12], draws[0].previous![28], draws[0].previous![44]], [0, 3, 9]);
  } finally { h.renderer.dispose(); }
});

test("a blended mover writes the reactive mask and no vector", () => {
  const h = harness(true, "alpha");
  try {
    for (let i = 0; i < 3; i++) h.frame([0]);
    const draws = h.frame([0.5]);
    assert.deepEqual(draws.map((d) => d.kind), ["mask"]);
  } finally { h.renderer.dispose(); }
});

test("with TrackInstances off no instanced mesh draws into the velocity pass", () => {
  const h = harness(false);
  try {
    for (let i = 0; i < 3; i++) h.frame([0, 3]);
    assert.deepEqual(h.frame([0.25, 3.5]), []);
  } finally { h.renderer.dispose(); }
});

test("the velocity readback is absent while its switch is off and one float read when a page asks with render truth on", () => {
  const h = harness(true);
  const reads: unknown[][] = [];
  h.gl.canvas = h.canvas; // the fake context has no canvas back-reference; a real one does
  h.gl.readPixels = (...args) => { reads.push(args.slice(4, 6)); };
  h.gl.getError = () => h.gl.NO_ERROR;
  const win = h.env.context;
  try {
    for (let i = 0; i < 3; i++) h.frame([0, 3]);
    h.frame([0.25, 3.5]);
    assert.deepEqual(reads, [], "no read without the switch");
    win.__gosx_scene3d_webgl_taa_readback = true;
    h.frame([0.5, 4]);
    assert.deepEqual(reads, [], "the switch alone is not enough: render truth is off");
    win.__gosx_scene3d_render_truth = true;
    win.__gosx_scene3d_webgl_taa_readback = true;
    h.frame([0.75, 4.5]);
    assert.equal(reads.length, 1);
    assert.equal(reads[0][1], h.gl.FLOAT);
    const result = (h.canvas.parentNode as FakeElement).__gosxScene3DWebGLTAAReadback!;
    assert.equal(result.read, "float read");
    assert.equal(result.format, "rgba16float");
    assert.match(result.channels.a, /reactive mask/);
    h.frame([1, 5]);
    assert.equal(reads.length, 1, "one frame only");
  } finally { h.renderer.dispose(); }
});

test("a batch of ordinary meshes is tracked by object id with TrackInstances off", () => {
  const h = harness(false, undefined);
  try {
    const frame = h.frameBatch;
    for (let i = 0; i < 3; i++) frame(["a", "b", "c"], [0, 3, 6]);
    assert.deepEqual(frame(["c", "b"], [6, 3]), [], "the same objects in other slots have not moved");
    const draws = frame(["b", "c"], [3, 7]);
    assert.deepEqual(draws.map((d) => [d.kind, d.instances]), [["velocity", 2]]);
    assert.deepEqual([draws[0].previous![12], draws[0].previous![28]], [3, 6], "each object's own last place");
  } finally { h.renderer.dispose(); }
});
