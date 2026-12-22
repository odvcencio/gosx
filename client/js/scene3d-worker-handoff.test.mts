import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createOffscreenWorkerRunner } from "../runtime/scene3d/offscreen-worker-runner.mts";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");


class FakeWorkerPort {
  posted: any[] = [];
  listeners: Array<(event: { data: unknown }) => void> = [];
  postMessage(message: unknown): void { this.posted.push(message); }
  addEventListener(_type: "message", listener: (event: { data: unknown }) => void): void { this.listeners.push(listener); }
  send(message: unknown): void { for (const listener of this.listeners) listener({ data: message }); }
}

test("offscreen worker handoff waits for ready, routes frame resize and input, and acknowledges disposal", async () => {
  const calls: any[] = [];
  const port = new FakeWorkerPort();
  const canvas: any = { width: 4, height: 4 };
  const runner = createOffscreenWorkerRunner(port, {
    createRenderer: async () => ({ id: "renderer" }),
    renderFrame: async (_renderer: any, _canvas: any, frame: any) => {
      calls.push(["frame", frame.sequence, frame.timestamp, frame.payload]);
      if (frame.payload?.fail) throw new Error("frame failed");
    },
    resize: (_renderer: any, target: any, size: any) => calls.push(["resize", target, size]),
    input: (_renderer: any, event: string, payload: any) => calls.push(["input", event, payload]),
    dispose: () => calls.push(["dispose"]),
  });

  await runner.handleMessage({ type: "init", canvas, options: { backend: "webgpu-worker" } });
  assert.deepEqual(port.posted.map(message => message.type), ["ready"]);
  assert.equal(runner.isInitialized(), true);

  await runner.handleMessage({ type: "frame", sequence: 1, timestamp: 12, payload: { scene: "frame" } });
  await runner.handleMessage({ type: "resize", width: 80, height: 40, pixelRatio: 2 });
  await runner.handleMessage({ type: "input", event: "pointermove", payload: { x: 5, y: 8 } });
  assert.deepEqual(calls.slice(0, 3).map(call => call[0]), ["frame", "resize", "input"]);
  assert.deepEqual([canvas.width, canvas.height], [160, 80]);
  assert.deepEqual(port.posted.filter(message => message.type === "frame-ack").map(message => message.sequence), [1]);

  await runner.handleMessage({ type: "frame", sequence: 2, timestamp: 14, payload: { fail: true } });
  assert.ok(port.posted.some(message => message.type === "error" && message.phase === "frame"));

  await runner.handleMessage({ type: "control", command: "dispose" });
  assert.equal(runner.isDisposed(), true);
  assert.deepEqual(calls[calls.length - 1], ["dispose"]);
  assert.equal(port.posted[port.posted.length - 1].type, "disposed");
});

test("mount falls back from worker errors and waits for the disposed acknowledgement before termination", () => {
  const source = ["mount-offscreen.ts", "mount.ts"]
    .map((name) => fs.readFileSync(path.join(repoRoot, "client/runtime/scene3d", name), "utf8")).join("\n");
  assert.match(source, /await sceneWorkerRoute\.ready/);
  assert.match(source, /sceneWorkerRoute\.onFailure/);
  assert.match(source, /prepareSceneReplacementCanvas\(\)/);
  assert.match(source, /(?:message|m)\?\.type === "disposed"/);
  assert.match(source, /return sceneDisposeOffscreenWorkerRoute\(sceneWorkerRoute, mount\)/);
  assert.match(source, /await route\.dispose\(\)/);
  assert.match(source, /await sceneDisposeOffscreenWorker\(\)/);
  assert.ok(source.indexOf("await route.dispose()") < source.indexOf("worker.terminate?.()"));
  assert.match(source, /sceneWorkerRoute\.sendFrame/);
  assert.match(source, /sceneWorkerRoute\.sendResize/);
  assert.match(source, /sceneForwardWorkerInput\(canvas, sceneWorkerRoute\)/);
  assert.match(source, /route\.sendInput/);
});

