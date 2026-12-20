import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

async function loadModule(path: string): Promise<Record<string, any>> {
  const source = stripTypeScriptTypes(fs.readFileSync(new URL(path, import.meta.url), "utf8"), { mode: "strip" });
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

class FakeWorker {
  messages: Array<{ message: any; transfer?: Transferable[] }> = [];
  listeners = new Set<(event: MessageEvent<unknown>) => void>();
  terminated = false;
  postMessage(message: any, transfer?: Transferable[]): void { this.messages.push({ message, transfer }); }
  addEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void { this.listeners.add(listener); }
  removeEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void { this.listeners.delete(listener); }
  terminate(): void { this.terminated = true; }
  reply(data: unknown): void { for (const listener of this.listeners) listener({ data } as MessageEvent<unknown>); }
}

test("offscreen transport keeps only the newest frame and transfers ownership", async () => {
  const { OffscreenWorkerTransport } = await loadModule("../runtime/scene3d/offscreen-worker-transport.mts");
  const worker = new FakeWorker();
  const transport = new OffscreenWorkerTransport(worker);
  const firstBuffer = new ArrayBuffer(8), secondBuffer = new ArrayBuffer(8), newestBuffer = new ArrayBuffer(8);
  assert.equal(transport.sendFrame({ buffer: firstBuffer }, 1, [firstBuffer]), 1);
  assert.equal(transport.sendFrame({ buffer: secondBuffer }, 2, [secondBuffer]), 2);
  assert.equal(transport.sendFrame({ buffer: newestBuffer }, 3, [newestBuffer]), 3);
  assert.deepEqual(worker.messages.map(({ message }) => message.sequence), [1]);
  assert.equal(worker.messages[0]?.transfer?.[0], firstBuffer);
  worker.reply({ type: "frame-ack", sequence: 1 });
  assert.deepEqual(worker.messages.map(({ message }) => message.sequence), [1, 3]);
  assert.equal(worker.messages[1]?.transfer?.[0], newestBuffer);
  worker.reply({ type: "frame-ack", sequence: 2 });
  assert.equal(worker.messages.length, 2, "stale acknowledgements are ignored");
  transport.dispose();
  transport.dispose();
  assert.equal(worker.messages.at(-1)?.message.command, "dispose");
  assert.equal(worker.listeners.size, 0);
  assert.equal(transport.sendFrame({}), null);
});

test("offscreen transport sends resize, input and control envelopes and can terminate", async () => {
  const { OffscreenWorkerTransport } = await loadModule("../runtime/scene3d/offscreen-worker-transport.mts");
  const worker = new FakeWorker();
  const transport = new OffscreenWorkerTransport(worker, { terminateOnDispose: true });
  assert.equal(transport.sendResize(640, 480, 2), true);
  assert.equal(transport.sendInput("pointermove", { x: 3, y: 4 }), true);
  assert.equal(transport.sendControl("pause", { paused: true }), true);
  assert.deepEqual(worker.messages.map(({ message }) => message.type), ["resize", "input", "control"]);
  transport.dispose();
  assert.equal(worker.terminated, true);
  assert.equal(transport.sendResize(0, 0), false);
});

function fakeGL() {
  const calls: unknown[][] = [];
  const gl: any = {
    FRAMEBUFFER: 1, FRAMEBUFFER_BINDING: 2, VIEWPORT: 3, SCISSOR_BOX: 4, SCISSOR_TEST: 5,
    getParameter(param: number) { return param === 2 ? "old-fb" : param === 3 ? [0, 0, 800, 600] : [1, 2, 3, 4]; },
    isEnabled() { return false; }, bindFramebuffer(...args: unknown[]) { calls.push(["bindFramebuffer", ...args]); },
    enable(...args: unknown[]) { calls.push(["enable", ...args]); }, disable(...args: unknown[]) { calls.push(["disable", ...args]); },
    viewport(...args: unknown[]) { calls.push(["viewport", ...args]); }, scissor(...args: unknown[]) { calls.push(["scissor", ...args]); },
    makeXRCompatible: async () => {},
  };
  return { gl, calls };
}

function fakeSession() {
  const events = new Map<string, Function>();
  const session: any = {
    addEventListener(name: string, fn: Function) { events.set(name, fn); },
    removeEventListener(name: string) { events.delete(name); },
    async requestReferenceSpace(name: string) { return { name }; },
    updateRenderState(state: unknown) { session.renderState = state; },
    requestAnimationFrame(fn: Function) { session.draw = fn; return 7; },
    cancelAnimationFrame() {}, async end() { events.get("end")?.(); },
  };
  return session;
}

function fakeFrame() {
  const transform = { inverse: { matrix: new Float32Array(16) }, matrix: new Float32Array(16) };
  const view = { eye: "left", transform, projectionMatrix: new Float32Array(16) };
  return { getViewerPose: () => ({ views: [view] }) };
}

test("XR adapter preserves WebGL2 framebuffer behavior", async () => {
  const xrModule = await loadModule("../runtime/scene3d/xr-session.ts");
  const { gl, calls } = fakeGL(), session = fakeSession(), rendered: any[] = [];
  const layer = { framebuffer: "xr-fb", getViewport: () => ({ x: 0, y: 0, width: 400, height: 600 }) };
  await xrModule.startSceneXR({ gl, xr: { requestSession: async () => session }, layerFactory: () => layer, renderView: (view: any) => rendered.push(view) });
  session.draw(12, fakeFrame());
  assert.equal(rendered[0].backend, "webgl2");
  assert.equal(rendered[0].framebuffer, "xr-fb");
  assert.equal(calls.some(([name, , target]) => name === "bindFramebuffer" && target === "xr-fb"), true);
  assert.deepEqual(calls.at(-3), ["viewport", 0, 0, 800, 600]);
  await session.end();
});

test("XR adapter projects WebGPU subimages without requiring a GL context", async () => {
  const xrModule = await loadModule("../runtime/scene3d/xr-session.ts");
  const session = fakeSession(), rendered: any[] = [], device = {};
  const subImage = { viewport: { x: 0, y: 0, width: 512, height: 512 }, colorTexture: "color", depthStencilTexture: "depth" };
  let received: unknown;
  const binding = { createProjectionLayer: () => ({ kind: "projection" }), getViewSubImage: () => subImage };
  await xrModule.startSceneXR({ backend: "webgpu", device, xr: { requestSession: async () => session }, gpuBindingFactory: (_session: unknown, passed: unknown) => { received = passed; return binding; }, renderView: (view: any) => rendered.push(view) });
  assert.equal(received, device);
  assert.deepEqual(session.renderState, { layers: [{ kind: "projection" }] });
  session.draw(24, fakeFrame());
  assert.equal(rendered[0].backend, "webgpu");
  assert.equal(rendered[0].colorTexture, "color");
  assert.equal(rendered[0].depthStencilTexture, "depth");
  await session.end();
});
