import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function loadModule(relativePath: string): Promise<Record<string, any>> {
  const source = stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, relativePath), "utf8"), { mode: "strip" });
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

class FakeWorkerPort {
  messages: any[] = [];
  listeners = new Set<(event: { data: unknown }) => void>();
  postMessage(message: unknown): void { this.messages.push(message); }
  addEventListener(_type: "message", listener: (event: { data: unknown }) => void): void { this.listeners.add(listener); }
  removeEventListener(_type: "message", listener: (event: { data: unknown }) => void): void { this.listeners.delete(listener); }
  send(data: unknown): void { for (const listener of this.listeners) listener({ data }); }
}

test("worker runner initializes, processes resize/input/control and disposes once", async () => {
  const { createOffscreenWorkerRunner } = await loadModule("../runtime/scene3d/offscreen-worker-runner.mts");
  const port = new FakeWorkerPort();
  const calls: unknown[][] = [];
  const canvas = { width: 1, height: 1 };
  const renderer = { dispose() { calls.push(["renderer-dispose"]); } };
  const runner = createOffscreenWorkerRunner(port, {
    createRenderer(value: unknown, options: unknown) { calls.push(["init", value, options]); return renderer; },
    resize(value: unknown, target: unknown, size: unknown) { calls.push(["resize", value, target, size]); },
    input(value: unknown, event: string, payload: unknown) { calls.push(["input", value, event, payload]); },
    control(value: unknown, command: string, payload: unknown) { calls.push(["control", value, command, payload]); },
    dispose(value: unknown, target: unknown) { calls.push(["dispose", value, target]); },
  });

  await runner.handleMessage({ type: "init", canvas, options: { backend: "webgl2-worker" } });
  await runner.handleMessage({ type: "resize", width: 640, height: 360, pixelRatio: 2 });
  await runner.handleMessage({ type: "input", event: "pointermove", payload: { x: 4 } });
  await runner.handleMessage({ type: "control", command: "pause", payload: true });
  await runner.handleMessage({ type: "control", command: "dispose" });
  await runner.handleMessage({ type: "control", command: "dispose" });

  assert.equal(runner.isInitialized(), true);
  assert.equal(runner.isDisposed(), true);
  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 720);
  assert.deepEqual(port.messages.map((message) => message.type), ["ready", "disposed"]);
  assert.deepEqual(calls.map((call) => call[0]), ["init", "resize", "input", "control", "dispose"]);
  assert.equal(calls[4][1], renderer);
  assert.equal(calls[4][2], canvas);
});

test("worker runner serializes frames and acknowledges their sequence numbers", async () => {
  const { createOffscreenWorkerRunner } = await loadModule("../runtime/scene3d/offscreen-worker-runner.mts");
  const port = new FakeWorkerPort();
  let releaseFirst!: () => void;
  const firstFrame = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const rendered: number[] = [];
  const runner = createOffscreenWorkerRunner(port, {
    renderFrame: async (_renderer: unknown, _canvas: unknown, frame: { sequence: number }) => {
      rendered.push(frame.sequence);
      if (frame.sequence === 1) await firstFrame;
    },
  });
  await runner.handleMessage({ type: "init", canvas: {} });
  const first = runner.handleMessage({ type: "frame", sequence: 1, timestamp: 10, payload: "first" });
  const second = runner.handleMessage({ type: "frame", sequence: 2, timestamp: 20, payload: "second" });
  await Promise.resolve();
  assert.deepEqual(rendered, [1]);
  assert.equal(port.messages.some((message) => message.type === "frame-ack"), false);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(rendered, [1, 2]);
  assert.deepEqual(port.messages.filter((message) => message.type === "frame-ack").map((message) => message.sequence), [1, 2]);
});

test("worker runner reports structured errors without stopping later messages", async () => {
  const { createOffscreenWorkerRunner } = await loadModule("../runtime/scene3d/offscreen-worker-runner.mts");
  const port = new FakeWorkerPort();
  const frames: number[] = [];
  const runner = createOffscreenWorkerRunner(port, {
    renderFrame(_renderer: unknown, _canvas: unknown, frame: { sequence: number }) {
      if (frame.sequence === 7) throw new TypeError("bad frame");
      frames.push(frame.sequence);
    },
  });
  await runner.handleMessage({ type: "frame", sequence: 0 });
  await runner.handleMessage({ type: "init", canvas: {} });
  await runner.handleMessage({ type: "frame", sequence: 7 });
  await runner.handleMessage({ type: "frame", sequence: 8 });
  await runner.handleMessage({ type: "mystery" });

  const errors = port.messages.filter((message) => message.type === "error");
  assert.equal(errors.length, 3);
  assert.deepEqual(errors.map((message) => message.phase), ["frame", "frame", "message"]);
  assert.deepEqual(errors[1], {
    type: "error", phase: "frame", sequence: 7,
    error: { name: "TypeError", message: "bad frame", stack: errors[1].error.stack },
  });
  assert.equal(typeof errors[1].error.stack, "string");
  assert.deepEqual(frames, [8]);
  assert.equal(port.messages.some((message) => message.type === "frame-ack" && message.sequence === 8), true);
  assert.equal(runner.isDisposed(), false);
});

test("transport keeps only the newest queued frame under backpressure", async () => {
  const { OffscreenWorkerTransport } = await loadModule("../runtime/scene3d/offscreen-worker-transport.mts");
  const worker = new FakeWorkerPort();
  const transport = new OffscreenWorkerTransport(worker);
  assert.equal(transport.sendFrame("first", 1), 1);
  assert.equal(transport.sendFrame("stale", 2), 2);
  assert.equal(transport.sendFrame("newest", 3), 3);
  assert.deepEqual(worker.messages.filter((message) => message.type === "frame").map((message) => message.sequence), [1]);
  worker.send({ type: "frame-ack", sequence: 1 });
  assert.deepEqual(worker.messages.filter((message) => message.type === "frame").map((message) => message.payload), ["first", "newest"]);
  worker.send({ type: "frame-ack", sequence: 2 });
  assert.equal(worker.messages.filter((message) => message.type === "frame").length, 2, "stale acknowledgements do not release another frame");
  transport.dispose();
});

test("transport supports init, error callbacks and releases its one-frame window", async () => {
  const { OffscreenWorkerTransport } = await loadModule("../runtime/scene3d/offscreen-worker-transport.mts");
  const worker = new FakeWorkerPort();
  const errors: unknown[] = [];
  const transport = new OffscreenWorkerTransport(worker, { onError: (error: unknown) => errors.push(error) });
  const canvas = { width: 10, height: 10 };
  assert.equal(transport.sendInit(canvas, { backend: "webgpu-worker" }), true);
  assert.deepEqual(worker.messages[0], { type: "init", canvas, options: { backend: "webgpu-worker" } });
  assert.equal(transport.sendFrame({ frame: 1 }, 1), 1);
  assert.equal(transport.sendFrame({ frame: 2 }, 2), 2);
  worker.send({ type: "error", phase: "frame", sequence: 1, error: { name: "Error", message: "draw failed" } });
  assert.equal(errors.length, 1);
  assert.deepEqual(worker.messages.filter((message) => message.type === "frame").map((message) => message.sequence), [1, 2]);
  worker.send({ type: "frame-ack", sequence: 2 });
  transport.dispose();
  assert.equal(worker.listeners.size, 0);
  assert.equal(transport.sendInit(canvas), false);
});

test("mount worker routing retains main-thread fallback for unavailable and throwing offscreen APIs", () => {
  const source = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/mount.ts"), "utf8");
  assert.match(source, /function sceneCreateOffscreenWorkerRoute\(canvas: any, selectedBackend: any\)/);
  assert.match(source, /typeof Worker === "undefined"/);
  assert.match(source, /typeof transferCanvas !== "function"/);
  assert.match(source, /transferCanvas\.call\(canvas\)/);
  assert.match(source, /catch \(error\) \{[\s\S]*worker\?\.terminate\(\)[\s\S]*backend: mainThreadBackend/);
  assert.match(source, /const fallbackCanvas = transferred \? createSceneMountCanvas\(\) : canvas/);
});
