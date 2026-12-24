import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { transpileRuntimeSource } from "./runtime-source.ts";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const bridgePath = path.join(here, "../runtime/host/audio-worklet-bridge.ts");
const bridgeSourceTS = fs.readFileSync(bridgePath, "utf8");
const bridgeSourceJS = transpileRuntimeSource("../runtime/host/audio-worklet-bridge.ts", bridgeSourceTS);

interface PortMessage { type: string; [field: string]: unknown }
interface FakePort {
  onmessage: ((event: { data: PortMessage }) => void) | null;
  closed: boolean;
  sent: { msg: PortMessage; transferCount: number }[];
  postMessage(msg: PortMessage, transfer?: Transferable[]): void;
  close(): void;
}
interface GeneratedProcessor { port: FakePort; process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean }
type GeneratedProcessorCtor = new (options: { processorOptions: object }) => GeneratedProcessor;

function loadBridge(envOverrides: Context = {}) {
  const windowObj = envOverrides.window || {};
  const moduleObj = { exports: {} };
  const context: Context = {
    window: windowObj,
    module: moduleObj,
    SharedArrayBuffer,
    ArrayBuffer,
    Int32Array,
    Float32Array,
    Uint8Array,
    Atomics,
    Blob,
    URL,
    btoa,
    unescape,
    encodeURIComponent,
    JSON,
    Math,
    Number,
    Error,
    Promise,
    RegExp,
    crossOriginIsolated: envOverrides.crossOriginIsolated ?? true,
    ...envOverrides,
  };
  context.globalThis = context;
  vm.runInNewContext(bridgeSourceJS, context, { filename: "audio-worklet-bridge.js" });
  return {
    api: context.goSXAudioWorklet,
    exported: moduleObj.exports,
    windowObj,
  };
}

function makeMessagePortPair() {
  const hostPort: FakePort = {
    onmessage: null,
    closed: false,
    sent: [],
    postMessage(msg, transfer = []) {
      const cloned = structuredClone(msg, { transfer });
      this.sent.push({ msg: cloned, transferCount: transfer.length });
      if (workletPort.onmessage && !workletPort.closed) {
        workletPort.onmessage({ data: cloned });
      }
    },
    close() {
      this.closed = true;
    },
  };
  const workletPort: FakePort = {
    onmessage: null,
    closed: false,
    sent: [],
    postMessage(msg, transfer = []) {
      const cloned = structuredClone(msg, { transfer });
      this.sent.push({ msg: cloned, transferCount: transfer.length });
      if (hostPort.onmessage && !hostPort.closed) {
        hostPort.onmessage({ data: cloned });
      }
    },
    close() {
      this.closed = true;
    },
  };
  return { hostPort, workletPort };
}

function instantiateGeneratedProcessor(source: string, processorName: string, options: object = {}) {
  const { hostPort, workletPort } = makeMessagePortPair();
  let RegisteredCtor = null as GeneratedProcessorCtor | null;
  let registeredName = null;
  const realm = {
    SharedArrayBuffer,
    ArrayBuffer,
    Int32Array,
    Float32Array,
    Atomics,
    Math,
    Number,
    JSON,
    AudioWorkletProcessor: class {
      declare port: FakePort;
      constructor() {
        this.port = workletPort;
      }
    },
    registerProcessor(name: string, ctor: GeneratedProcessorCtor) {
      registeredName = name;
      RegisteredCtor = ctor;
    },
  };
  vm.runInNewContext(source, realm, { filename: `${processorName}.js` });
  assert.equal(registeredName, processorName);
  assert.equal(typeof RegisteredCtor, "function");
  const instance = new RegisteredCtor!({ processorOptions: options });
  return { instance, hostPort, workletPort };
}

test("audio-worklet-bridge registers globalThis/module export without touching window.__gosx*", () => {
  assert.doesNotMatch(bridgeSourceTS, /window\.__gosx/);
  const { api, exported, windowObj } = loadBridge();
  assert.ok(api, "expected globalThis.goSXAudioWorklet");
  assert.equal(api, exported, "expected module.exports to match globalThis.goSXAudioWorklet");
  assert.equal(Object.keys(windowObj).length, 0);
  assert.equal(api.QUANTUM_FRAMES, 128);
});

test("SAB and ArrayBuffer SPSC rings wrap cleanly and count underruns", () => {
  const { api } = loadBridge();
  for (const useSharedArrayBuffer of [true, false]) {
    const alloc = api.createAudioRingBuffer({
      capacityFrames: 512,
      channels: 2,
      useSharedArrayBuffer,
    });
    assert.equal(alloc.shared, useSharedArrayBuffer);
    const writer = api.createAudioRingWriter(alloc.buffer);
    const reader = api.createAudioRingReader(alloc.buffer);

    const inL = new Float32Array(128);
    const inR = new Float32Array(128);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Push 4 quanta = 512 frames (full), 5th must fail.
    for (let q = 0; q < 4; q++) {
      inL.fill(q + 1);
      inR.fill(-(q + 1));
      assert.equal(writer.pushQuantum(inL, inR), true);
    }
    assert.equal(writer.availableWrite(), 0);
    assert.equal(writer.pushQuantum(inL, inR), false);

    // Pop 2 quanta, wrap around by pushing 2 more, then drain all 4.
    for (let q = 0; q < 2; q++) {
      assert.equal(reader.readQuantum([outL, outR]), true);
      assert.equal(outL[0], q + 1);
      assert.equal(outR[127], -(q + 1));
    }
    for (let q = 4; q < 6; q++) {
      inL.fill(q + 1);
      inR.fill(-(q + 1));
      assert.equal(writer.pushQuantum(inL, inR), true);
    }
    for (let q = 2; q < 6; q++) {
      assert.equal(reader.readQuantum([outL, outR]), true);
      assert.equal(outL[64], q + 1);
      assert.equal(outR[64], -(q + 1));
    }

    // Empty read triggers underrun and zeroes outputs.
    outL.fill(99);
    outR.fill(99);
    assert.equal(reader.readQuantum([outL, outR]), false);
    assert.equal(reader.underruns(), 1);
    assert.ok(outL.every((v) => v === 0));
    assert.ok(outR.every((v) => v === 0));
  }
});

test("generated AudioWorkletProcessor handles SAB quanta, gain/mute, underruns, and close", async () => {
  const { api } = loadBridge({ crossOriginIsolated: true });
  const source = api.generateAudioWorkletProcessorSource({
    processorName: "test-sab-hrtf",
    channels: 2,
  });
  const alloc = api.createAudioRingBuffer({ capacityFrames: 512, channels: 2, useSharedArrayBuffer: true });
  const writer = api.createAudioRingWriter(alloc.buffer);
  const { instance, hostPort } = instantiateGeneratedProcessor(source, "test-sab-hrtf", { sab: alloc.buffer });

  const inL = new Float32Array(128);
  const inR = new Float32Array(128);
  for (let i = 0; i < 128; i++) {
    inL[i] = 0.25;
    inR[i] = -0.5;
  }
  assert.equal(writer.pushQuantum(inL, inR), true);

  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  assert.equal(instance.process([], [[outL, outR]]), true);
  assert.ok(outL.every((v) => v === 0.25));
  assert.ok(outR.every((v) => v === -0.5));

  // Gain scaling + mute.
  hostPort.postMessage({ type: "gain", value: 0.5 });
  assert.equal(writer.pushQuantum(inL, inR), true);
  assert.equal(instance.process([], [[outL, outR]]), true);
  assert.ok(outL.every((v) => v === 0.125));
  assert.ok(outR.every((v) => v === -0.25));

  hostPort.postMessage({ type: "mute", muted: true });
  assert.equal(writer.pushQuantum(inL, inR), true);
  assert.equal(instance.process([], [[outL, outR]]), true);
  assert.ok(outL.every((v) => v === 0));
  assert.ok(outR.every((v) => v === 0));

  // Underrun when ring is empty.
  assert.equal(instance.process([], [[outL, outR]]), true);
  assert.equal(writer.underruns(), 1);

  hostPort.postMessage({ type: "stats" });
  const statsMsg = hostPort.onmessage ? null : null;
  void statsMsg;
  const statsReply = instance.port.sent.find((e) => e.msg.type === "stats");
  assert.ok(statsReply);
  assert.equal(statsReply.msg.transport, "sab");
  assert.equal(statsReply.msg.underruns, 1);
  assert.equal(statsReply.msg.framesRendered, 384);

  hostPort.postMessage({ type: "close" });
  assert.equal(instance.process([], [[outL, outR]]), false);
});

test("createAudioWorkletBridge selects SAB vs MessagePort fallback and runs end-to-end", async () => {
  // 1. SAB auto-selection when crossOriginIsolated === true.
  const sabEnv = loadBridge({ crossOriginIsolated: true });
  const loadedModules: string[] = [];
  let liveProc = null as ReturnType<typeof instantiateGeneratedProcessor> | null;
  let lastNode = null as FakeWorkletNode | null;

  class FakeWorkletNode {
    declare port: FakePort; declare connectedTo: { kind: string } | null; declare disconnected: boolean;
    constructor(_ctx: object, name: string, opts: { processorOptions: object }) {
      liveProc = instantiateGeneratedProcessor(loadedModules[loadedModules.length - 1], name, opts.processorOptions);
      this.port = liveProc.hostPort;
      this.connectedTo = null;
      this.disconnected = false;
      lastNode = this;
    }
    connect(dest: { kind: string }) {
      this.connectedTo = dest;
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const makeFakeCtx = () => {
    const dest = { kind: "destination" };
    return {
      destination: dest,
      audioWorklet: {
        async addModule(url: string) {
          if (url.startsWith("data:text/javascript;base64,")) {
            const b64 = url.slice("data:text/javascript;base64,".length);
            loadedModules.push(Buffer.from(b64, "base64").toString("utf8"));
          } else {
            // Blob URL in Node: read back from Blob constructor not directly dereferenceable via URL,
            // so test createProcessorModuleURL directly below and pass data-URL fallback here.
            loadedModules.push(sabEnv.api.generateAudioWorkletProcessorSource());
          }
        },
      },
    };
  };

  const sabBridge = await sabEnv.api.createAudioWorkletBridge({
    context: makeFakeCtx(),
    AudioWorkletNodeCtor: FakeWorkletNode,
  });
  assert.equal(sabBridge.transport, "sab");
  assert.ok(sabBridge.ringBuffer instanceof SharedArrayBuffer);
  assert.equal(lastNode!.connectedTo!.kind, "destination");

  const left = new Float32Array(128).fill(0.75);
  const right = new Float32Array(128).fill(-0.25);
  assert.equal(sabBridge.pushQuantum(left, right), true);

  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  assert.equal(liveProc!.instance.process([], [[outL, outR]]), true);
  assert.ok(outL.every((v) => v === 0.75));
  assert.ok(outR.every((v) => v === -0.25));

  sabBridge.setSpatialParams({ azimuthRad: 0.5, elevationRad: 0.1, occlusion: 0.3, cutoffHz: 5600, gain: 0.9 });
  const sabStats = await sabBridge.requestStats();
  assert.equal(sabStats.transport, "sab");
  assert.equal(sabStats.framesRendered, 128);
  assert.equal(sabStats.hrtf.azimuthRad, 0.5);
  assert.equal(sabStats.hrtf.cutoffHz, 5600);
  sabBridge.close();
  assert.equal(lastNode!.disconnected, true);

  // 2. MessagePort fallback when crossOriginIsolated === false (with buffer recycling).
  const portEnv = loadBridge({
    crossOriginIsolated: false,
    Blob: undefined,
  });
  const portBridge = await portEnv.api.createAudioWorkletBridge({
    context: makeFakeCtx(),
    AudioWorkletNodeCtor: FakeWorkletNode,
    channels: 2,
  });
  assert.equal(portBridge.transport, "messageport");
  assert.equal(portBridge.ringBuffer, null);

  // Push two quanta and confirm recycle messages returned transferable buffers.
  assert.equal(portBridge.pushQuantum(left, right), true);
  assert.equal(portBridge.pushQuantum(left, right), true);
  assert.ok(liveProc!.workletPort.sent.some((e) => e.msg.type === "recycle"));

  assert.equal(liveProc!.instance.process([], [[outL, outR]]), true);
  assert.ok(outL.every((v) => v === 0.75));
  assert.ok(outR.every((v) => v === -0.25));

  const portStats = await portBridge.requestStats();
  assert.equal(portStats.transport, "messageport");
  assert.equal(portStats.bufferedFrames, 128);
  assert.equal(portBridge.getStats().framesPushed, 256);
  portBridge.close();

  // 3. createProcessorModuleURL handles Blob URL (with revoke) and base64 data URL fallback.
  let revokedUrl = null;
  const blobEnv = loadBridge({
    URL: {
      createObjectURL: () => "blob:https://app.test/audio-proc-1",
      revokeObjectURL: (u: string) => { revokedUrl = u; },
    },
  });
  const blobMod = blobEnv.api.createProcessorModuleURL("console.log('ok');");
  assert.equal(blobMod.url, "blob:https://app.test/audio-proc-1");
  blobMod.revoke();
  assert.equal(revokedUrl, "blob:https://app.test/audio-proc-1");

  const dataMod = portEnv.api.createProcessorModuleURL("console.log('ok');");
  assert.match(dataMod.url, /^data:text\/javascript;base64,/);
});

test("createAudioWorkletBridge registers a generated module once per context", async () => {
  const env = loadBridge({ crossOriginIsolated: false });
  let addCalls = 0;
  class FakeNode {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(message: unknown): void; close(): void } = { onmessage: null, postMessage() {}, close() {} };
    connect() {}
    disconnect() {}
  }
  const ctx = {
    destination: {},
    audioWorklet: {
      async addModule() {
        addCalls++;
        if (addCalls > 1) throw new Error("duplicate processor registration");
      },
    },
  };
  const first = await env.api.createAudioWorkletBridge({ context: ctx, AudioWorkletNodeCtor: FakeNode });
  first.close();
  const second = await env.api.createAudioWorkletBridge({ context: ctx, AudioWorkletNodeCtor: FakeNode });
  assert.equal(addCalls, 1, "recreating a bridge must reuse the context registration");
  second.close();
});

test("closing an audio bridge rejects pending statistics requests", async () => {
  const env = loadBridge({ crossOriginIsolated: false });
  class FakeNode {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(message: unknown): void; close(): void } = { onmessage: null, postMessage() {}, close() {} };
    connect() {}
    disconnect() {}
  }
  const ctx = {
    destination: {},
    audioWorklet: { async addModule() {} },
  };
  const bridge = await env.api.createAudioWorkletBridge({ context: ctx, AudioWorkletNodeCtor: FakeNode });
  const pending = bridge.requestStats();
  bridge.close();
  await assert.rejects(pending, /bridge closed/);
});
