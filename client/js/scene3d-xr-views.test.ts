"use strict";
// WebGL2 multi-view rendering (frameMeta.views): each eye draws with its own
// matrices into its own viewport of the given framebuffer, while shadows and
// particle simulation run once per frame. Uses a fake GL; no headset.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { createWebGLRendererForPost, makeWebGLBundleWithCustomPost } = require("./runtime-test-harness.ts");

type FakeWebGLContext = import("./runtime-test-harness.ts").FakeWebGLContext;
type VertexData = import("./runtime-test-harness.ts").VertexData;
// The harness replaces these calls with ones that also record.
type WrappedCall = "bindFramebuffer" | "viewport" | "scissor" | "uniformMatrix4fv" | "bufferData" | "bufferSubData"
  | "drawArrays" | "drawElements" | "drawArraysInstanced" | "drawElementsInstanced";
// A method's parameters also accept narrower types than unknown.
type Method = { call(...args: unknown[]): unknown }["call"];
type RecordingGL = Omit<FakeWebGLContext, WrappedCall> & Record<Exclude<WrappedCall, "scissor">, Method> & { scissor?: Method };
interface TargetState { framebuffer: object | null; viewport: number[]; scissor: number[] }
interface TargetDraw { framebuffer: object | null; viewport: string }
interface EyeRect { x: number; y: number; width: number; height: number }

function harness() {
  const h = createWebGLRendererForPost({ fresh: true });
  const gl: RecordingGL = h.canvas.getContext("webgl2");
  gl.TEXTURE1 = gl.TEXTURE0 + 1; gl.FRAMEBUFFER_COMPLETE = 0x8cd5;
  gl.checkFramebufferStatus = () => gl.FRAMEBUFFER_COMPLETE; gl.deleteRenderbuffer = () => {};
  gl.blendEquationSeparate = gl.blendEquationSeparate || (() => {}); gl.blendFuncSeparate = gl.blendFuncSeparate || (() => {});
  gl.FRAMEBUFFER_BINDING = 0x8ca6; gl.VIEWPORT = 0x0ba2; gl.SCISSOR_BOX = 0x0c10; gl.SCISSOR_TEST = 0x0c11;
  const state: TargetState = { framebuffer: null, viewport: [0, 0, 320, 180], scissor: [0, 0, 320, 180] };
  const log: { draws: TargetDraw[]; matrices: (TargetDraw & { value: string })[]; uploads: number } = { draws: [], matrices: [], uploads: 0 };
  const wrap = (name: WrappedCall, fn: Method) => {
    const original = gl[name] ? gl[name].bind(gl) : () => {};
    gl[name] = function (...args) { fn(...args); return original(...args); };
  };
  wrap("bindFramebuffer", (target: GLenum, fb: object | null) => { state.framebuffer = fb; });
  wrap("viewport", (...box: number[]) => { state.viewport = box; });
  wrap("scissor", (...box: number[]) => { state.scissor = box; });
  const getParameter = gl.getParameter.bind(gl);
  gl.getParameter = (name: number) => name === gl.FRAMEBUFFER_BINDING ? state.framebuffer
    : name === gl.VIEWPORT ? state.viewport.slice() : name === gl.SCISSOR_BOX ? state.scissor.slice() : getParameter(name);
  for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"] as const) {
    wrap(name, () => log.draws.push({ framebuffer: state.framebuffer, viewport: state.viewport.join(",") }));
  }
  wrap("uniformMatrix4fv", (location: object | null, transpose: boolean, value: ArrayLike<number>) =>
    log.matrices.push({ framebuffer: state.framebuffer, viewport: state.viewport.join(","), value: Array.from(value).join(",") }));
  wrap("bufferData", () => log.uploads++);
  wrap("bufferSubData", () => log.uploads++);
  const F32: Float32ArrayConstructor = vm.runInContext("Float32Array", h.env.context);
  const mount = h.env.document.createElement("div"); mount.appendChild(h.canvas);
  const bundle = makeWebGLBundleWithCustomPost();
  bundle.postEffects = [];
  bundle.materials = [{ id: "m", color: "#ffffff" }];
  bundle.lights = [{ id: "sun", kind: "directional", directionX: -0.4, directionY: -1, directionZ: -0.2, intensity: 1, castShadow: true, shadowSize: 256 }];
  bundle.instancedMeshes = [{ id: "balls", kind: "box", width: 1, height: 1, depth: 1, count: 2, instanceCount: 2, materialIndex: 0,
    castShadow: true, receiveShadow: true, transforms: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1]) }];
  bundle.computeParticles = [{ id: "sparks", count: 8, emitter: { kind: "point", rate: 4, lifetime: 2 }, material: { color: "#ff0000", size: 2 } }];
  const view = (x: number, viewport: EyeRect, target: object) => ({
    viewMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, -5, 1]),
    projectionMatrix: new F32([1.2 + x, 0, 0, 0, 0, 1.6, 0, 0, x, 0, -1.001, -1, 0, 0, -0.1, 0]),
    viewport, target,
  });
  const draw = (frameMeta: object, time: number) => {
    log.draws.length = 0; log.matrices.length = 0; log.uploads = 0;
    h.renderer.render(bundle, { width: 320, height: 180 }, Object.assign({ timeSeconds: time, nowMS: time * 1000 }, frameMeta));
  };
  return { ...h, gl, state, log, draw, view, mount, bundle };
}

const session = { id: "session-framebuffer" };
const stereo = (h: ReturnType<typeof harness>) => [
  h.view(0.03, { x: 0, y: 0, width: 400, height: 400 }, session),
  h.view(-0.03, { x: 400, y: 0, width: 400, height: 400 }, session),
];
// The asymmetric projections widen the GL viewport; the scissor keeps each eye
// in its half, so a draw belongs to the eye whose half holds its center.
const eyeOf = (draw: TargetDraw) => { const [x = 0, , w = 0] = draw.viewport.split(",").map(Number); return x + w / 2 < 400 ? 0 : 1; };

test("each eye draws with its own matrices into the session framebuffer", () => {
  const h = harness();
  try {
    h.draw({}, 1);
    h.state.framebuffer = null; h.state.viewport = [0, 0, 320, 180];
    const views = stereo(h);
    h.draw({ views }, 1.1);
    const eyes = h.log.draws.filter((d) => d.framebuffer === session);
    const counts = [0, 1].map((eye) => eyes.filter((d) => eyeOf(d) === eye).length);
    assert.ok(counts[0] > 0, "the left eye draws");
    assert.equal(counts[0], counts[1]);
    views.forEach((view, eye) => {
      const own = Array.from(view.viewMatrix).join(","), other = Array.from(views[1 - eye]!.viewMatrix).join(",");
      const seen = h.log.matrices.filter((m) => m.framebuffer === session && eyeOf(m) === eye).map((m) => m.value);
      assert.ok(seen.includes(own), "eye " + eye + " uploads its view matrix");
      assert.ok(seen.includes(Array.from(view.projectionMatrix).join(",")), "eye " + eye + " uploads its projection");
      assert.ok(!seen.includes(other), "eye " + eye + " never uses the other view matrix");
    });
    assert.equal(h.state.framebuffer, null, "the framebuffer binding is restored");
    assert.deepEqual(h.state.viewport, [0, 0, 320, 180]);
    assert.equal(h.gl.isEnabled(h.gl.SCISSOR_TEST!), false);
  } finally { h.renderer.dispose(); }
});

test("work counts: a second view repeats only the per-eye draws", () => {
  const count = (viewCount: number) => {
    const h = harness();
    try {
      const views = stereo(h).slice(0, viewCount);
      // Moving the light invalidates the cached shadow map, so each frame
      // shows what it redraws.
      for (let i = 0; i < 3; i++) { h.bundle.lights[0].directionX = -0.4 - i * 0.05; h.draw({ views }, 1 + i * 0.1); }
      const eye = h.log.draws.filter((d) => d.framebuffer === session).length;
      const offscreen = h.log.draws.filter((d) => d.framebuffer !== session).length;
      return { eye, offscreen, uploads: h.log.uploads };
    } finally { h.renderer.dispose(); }
  };
  const one = count(1), two = count(2);
  // Per view: the instanced boxes and the two point layers.
  assert.equal(one.eye, 3);
  assert.equal(two.eye, 6);
  assert.equal(one.offscreen, 1, "one shadow draw for the casting batch");
  assert.equal(two.offscreen, one.offscreen, "shadows render once per frame, not once per eye");
});

test("particle simulation advances once per frame with two views", () => {
  const positions = (viewCount: number) => {
    const h = harness();
    try {
      const views = stereo(h).slice(0, viewCount);
      const system: number[][] = [];
      const bufferData = h.gl.bufferData.bind(h.gl);
      h.gl.bufferData = function (target: GLenum, data: VertexData, usage: GLenum) { if (data && data.length === 24) system.push(Array.from(data)); return bufferData(target, data, usage); };
      const bufferSubData = h.gl.bufferSubData.bind(h.gl);
      h.gl.bufferSubData = function (target: GLenum, offset: GLintptr, data: VertexData) { if (data && data.length === 24) system.push(Array.from(data)); return bufferSubData(target, offset, data); };
      for (let i = 0; i < 4; i++) h.draw({ views }, 1 + i * 0.1);
      return system;
    } finally { h.renderer.dispose(); }
  };
  const one = positions(1), two = positions(2);
  assert.ok(one.length > 0, "particle positions are uploaded");
  assert.equal(two.length, one.length, "the same number of particle uploads");
});

test("the culling camera sees what either eye sees", () => {
  const h = harness();
  try {
    const api = h.env.context.__gosx_scene3d_views;
    const views = stereo(h);
    const camera: { x: number; z: number; fov: number; aspect: number } = api.cullCamera(views, { near: 0.1, far: 100 });
    assert.ok(camera.z >= 5, "the apex sits at or behind both eyes");
    const half = Math.tan(camera.fov * Math.PI / 360);
    for (const view of views) {
      const p = view.projectionMatrix;
      for (const ndc of [-1, 1]) {
        // A point on this eye's side plane, 10 units ahead of it.
        const x = -view.viewMatrix[12] + 10 * (ndc + p[8]) / p[0];
        const depth = camera.z - (5 - 10);
        assert.ok(Math.abs(x - camera.x) <= half * camera.aspect * depth + 1e-4, "inside the culling frustum");
      }
    }
  } finally { h.renderer.dispose(); }
});

test("screen-width ribbons keep their apparent width in an eye", () => {
  const h = harness();
  try {
    const heights: number[] = [];
    h.env.context.__gosx_scene3d_ribbon_api = { webgl: (_gl: object, opts: { height: number }) => heights.push(opts.height), dispose() {} };
    h.canvas.clientHeight = 600;
    h.draw({}, 1);
    assert.deepEqual(heights, [600], "a page uses the displayed height");
    heights.length = 0;
    const views = stereo(h);
    h.draw({ views }, 1.1);
    // The page camera's fov is 72; each eye's projection scales y by 1.6. A
    // ribbon w pixels wide must span the same angle: w / height * 2 / 1.6 in the
    // eye equals w / 600 * 2 tan(36 deg) on the page.
    const expected = 600 / (Math.tan(36 * Math.PI / 180) * views[0]!.projectionMatrix[5]!);
    assert.equal(heights.length, 2);
    for (const height of heights) assert.ok(Math.abs(height - expected) < 1e-2, height + " vs " + expected);
  } finally { h.renderer.dispose(); }
});
