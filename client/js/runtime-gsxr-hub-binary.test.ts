"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { bootstrapSource, createContext, runScript, flushAsyncWork } = require("./runtime-test-harness.ts");

type HubSocket = import("./runtime-test-harness.ts").FakeSocket;
interface GSXRCodec {
  TARGET_DOM: number; TARGET_GPU: number;
  encodeFrame(entries: { name: string; targets: number; value: unknown }[], options?: { sequence?: number }): Uint8Array;
}
const makeSocket = (url: string): HubSocket => ({ url, readyState: 1, onmessage: null, onclose: null, onopen: null, onerror: null, close() { this.readyState = 3; } });

async function page(options: { goExport?: boolean | string } = {}) {
  const env = createContext({ createWebSocket: makeSocket, fetchRoutes: { "/runtime.wasm": { bytes: [0, 97, 115, 109] } }, manifest: { hubs: [{ id: "gosx-hub-0", name: "scores", path: "/scores", bindings: [] }] } });
  const applied: number[][] = [];
  if (options.goExport) {
    env.context.__gosx_apply_gsxr_frame = (bytes: Uint8Array) => { applied.push(Array.from(bytes)); return options.goExport === "error" ? "bad frame" : null; };
  }
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  return { env, applied, socket: env.sockets[0], gsxr: env.context.__gosx.gsxr };
}

// A GSXR v2 frame with one DOM signal, built by the page's own encoder.
function frame(gsxr: GSXRCodec, name: string, value: number) {
  return gsxr.encodeFrame([{ name, targets: gsxr.TARGET_DOM | gsxr.TARGET_GPU, value }], { sequence: 1 });
}

test("a binary hub frame reaches the Go runtime and the GPU sinks, and DOM subscribers hear it once", async () => {
  const { env, applied, socket, gsxr } = await page({ goExport: true });
  assert.ok(socket && typeof socket.onmessage === "function");
  const domHits: unknown[] = [];
  env.context.__gosx.sharedSignals.subscribers.set("$hud.score", new Map([["s", (v: unknown) => domHits.push(v)]]));
  const gpuHits: unknown[] = [];
  gsxr.bindGPUSink("$hud.score", (v: unknown) => gpuHits.push(v));

  const bytes = frame(gsxr, "$hud.score", 41);
  const wire = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  socket.onmessage!({ data: wire });

  assert.equal(applied.length, 1, "the Go export got the frame");
  assert.deepEqual(applied[0], Array.from(bytes), "the Go export got the bytes unchanged");
  assert.equal(gpuHits.length, 1, "the GPU sink ran");
  assert.equal(domHits.length, 0, "the Go runtime owns DOM delivery, so the JavaScript codec skips it");
});

test("without a Go export, a binary hub frame still reaches DOM subscribers", async () => {
  const { env, socket, gsxr } = await page();
  const domHits: unknown[] = [];
  env.context.__gosx.sharedSignals.subscribers.set("$hud.score", new Map([["s", (v: unknown) => domHits.push(v)]]));
  const bytes = frame(gsxr, "$hud.score", 7);
  socket.onmessage!({ data: bytes });
  assert.deepEqual(domHits.map(Number), [7]);
});

test("when the Go export rejects a frame, the JavaScript codec delivers it to the DOM", async () => {
  const { env, applied, socket, gsxr } = await page({ goExport: "error" });
  env.context.console.error = () => {};
  const domHits: unknown[] = [];
  env.context.__gosx.sharedSignals.subscribers.set("$hud.score", new Map([["s", (v: unknown) => domHits.push(v)]]));
  socket.onmessage!({ data: frame(gsxr, "$hud.score", 3) });
  assert.equal(applied.length, 1);
  assert.deepEqual(domHits.map(Number), [3]);
});

test("a binary frame that is not GSXR is ignored and JSON frames still dispatch", async () => {
  const { env, applied, socket } = await page({ goExport: true });
  const events: string[] = [];
  env.document.addEventListener("gosx:hub:event", (e: { detail: { event: string } }) => events.push(e.detail.event));
  socket.onmessage!({ data: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8]).buffer });
  assert.equal(applied.length, 0);
  socket.onmessage!({ data: JSON.stringify({ event: "tick", data: {} }) });
  await flushAsyncWork();
  assert.deepEqual(events, ["tick"]);
});
