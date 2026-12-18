import test from "node:test";
import assert from "node:assert/strict";
import { startSceneXR } from "../runtime/scene3d/xr-session.ts";

function fixture({ localOnly = false } = {}) {
  const calls: any[] = [], listeners = new Map<string, Function>();
  let next = 0, cancelled: number[] = [], ended = false;
  const session: any = {
    updateRenderState: (state: any) => calls.push(["state", state]),
    requestReferenceSpace: async (type: string) => { calls.push(["space", type]); if (localOnly && type === "local-floor") throw Error("unsupported"); return { type }; },
    addEventListener: (name: string, fn: Function) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
    requestAnimationFrame: (fn: Function) => { session.callback = fn; return ++next; },
    cancelAnimationFrame: (id: number) => cancelled.push(id),
    end: async () => { ended = true; listeners.get("end")?.(); },
    get ended() { return ended; },
  };
  const gl: any = { FRAMEBUFFER: 1, FRAMEBUFFER_BINDING: 2, VIEWPORT: 3, SCISSOR_BOX: 4, SCISSOR_TEST: 5,
    current: "old-fb", viewportState: [1, 2, 3, 4], scissorState: [5, 6, 7, 8], enabled: false,
    makeXRCompatible: async () => calls.push(["compatible"]), getParameter(p: number) { return p === 2 ? this.current : p === 3 ? this.viewportState : this.scissorState; },
    bindFramebuffer(_t: number, v: any) { this.current = v; }, viewport(...v: number[]) { this.viewportState = v; }, scissor(...v: number[]) { this.scissorState = v; },
    isEnabled() { return this.enabled; }, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
  const layer = { framebuffer: "xr-fb", getViewport: (v: any) => v.rect };
  return { calls, session, gl, layer, cancelled, listeners, xr: { requestSession: async (mode: string) => { calls.push(["request", mode]); return session; } }, pose(views: any[]) { return { views }; } };
}

test("renders both stereo views with XR framebuffer and restores GL state", async () => {
  const f = fixture(), rendered: any[] = [];
  const h = await startSceneXR({ gl: f.gl, xr: f.xr, layerFactory: () => f.layer, renderView: v => { rendered.push(v); } });
  const views = ["left", "right"].map((eye, i) => ({ eye, transform: { inverse: { matrix: new Float32Array(16) }, marker: eye }, projectionMatrix: new Float32Array(16), rect: { x: i * 50, y: 0, width: 50, height: 80 } }));
  f.session.callback(12, { getViewerPose: () => f.pose(views) });
  assert.deepEqual(rendered.map(v => v.eye), ["left", "right"]);
  assert.equal(rendered[0].framebuffer, "xr-fb"); assert.deepEqual(f.gl.viewportState, [1, 2, 3, 4]); assert.equal(f.gl.current, "old-fb");
  await h.end(); assert.equal(f.session.ended, true);
});

test("no pose schedules one next frame without rendering", async () => {
  const f = fixture(); let renders = 0;
  const h = await startSceneXR({ gl: f.gl, xr: f.xr, layerFactory: () => f.layer, renderView: () => renders++ });
  const cb = f.session.callback; cb(1, { getViewerPose: () => null });
  assert.equal(renders, 0); await h.end(); assert.deepEqual(f.cancelled, [2]);
});

test("falls back from local-floor to local", async () => {
  const f = fixture({ localOnly: true });
  const h = await startSceneXR({ gl: f.gl, xr: f.xr, layerFactory: () => f.layer, renderView: () => {} });
  assert.deepEqual(f.calls.filter(x => x[0] === "space").map(x => x[1]), ["local-floor", "local"]); await h.end();
});

test("render errors restore GL state and end the session", async () => {
  const f = fixture(); let errors = 0;
  const h = await startSceneXR({ gl: f.gl, xr: f.xr, layerFactory: () => f.layer, onError: () => errors++, renderView: () => { throw Error("draw"); } });
  f.session.callback(1, { getViewerPose: () => f.pose([{ eye: "left", transform: { inverse: { matrix: [] } }, projectionMatrix: [], rect: { x: 0, y: 0, width: 10, height: 10 } }]) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors, 1); assert.equal(f.gl.current, "old-fb"); assert.deepEqual(f.gl.viewportState, [1, 2, 3, 4]); assert.equal(f.session.ended, true); await h.end();
});

test("external end invokes cleanup once and failed initialization ends session", async () => {
  const f = fixture(); let ends = 0;
  const h = await startSceneXR({ gl: f.gl, xr: f.xr, layerFactory: () => f.layer, onEnd: () => ends++, renderView: () => {} });
  f.listeners.get("end")?.(); f.listeners.get("end")?.(); await h.end(); assert.equal(ends, 1);
  const broken = fixture(); broken.session.requestReferenceSpace = async () => { throw Error("space"); };
  await assert.rejects(startSceneXR({ gl: broken.gl, xr: broken.xr, layerFactory: () => broken.layer, renderView: () => {} })); assert.equal(broken.session.ended, true);
});
