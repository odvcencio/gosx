import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "bootstrap-src");
const ktx2Source = fs.readFileSync(path.join(srcDir, "19a-scene-ktx2.ts"), "utf8");
const envSource = fs.readFileSync(path.join(srcDir, "05-document-env.ts"), "utf8");
const mixerSource = fs.readFileSync(path.join(srcDir, "05a-audio-mixer.ts"), "utf8");

function loadKTX2() {
  const window = {};
  const factory = new Function("window", ktx2Source + "\nreturn window.__gosx_scene3d_ktx2;");
  return factory(window);
}

interface KTX2Source { vkFormat: number; width: number; height: number; supercompressionScheme: number; payload: Uint8Array }
// Build a valid single-level KTX2 v2.0 container matching Khronos header + level index layout.
function buildKTX2Container({ vkFormat, width, height, supercompressionScheme, payload }: KTX2Source) {
  const compressed = supercompressionScheme === 3 ? zlib.deflateSync(payload) : payload;
  const headerSize = 80;
  const levelIndexSize = 24;
  const dfdOffset = headerSize + levelIndexSize;
  const dfdSize = 4 + 24; // totalSize + minimal basic DFD descriptor
  const dataOffset = dfdOffset + dfdSize;
  const totalSize = dataOffset + compressed.byteLength;

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  const magic = [0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A];
  out.set(magic, 0);
  view.setUint32(12, vkFormat, true);
  view.setUint32(16, 1, true); // typeSize
  view.setUint32(20, width, true);
  view.setUint32(24, height, true);
  view.setUint32(28, 0, true); // pixelDepth
  view.setUint32(32, 0, true); // layerCount (normalizes to 1)
  view.setUint32(36, 1, true); // faceCount
  view.setUint32(40, 1, true); // levelCount
  view.setUint32(44, supercompressionScheme, true);
  view.setUint32(48, dfdOffset, true);
  view.setUint32(52, dfdSize, true);
  view.setUint32(56, 0, true); // kvdByteOffset
  view.setUint32(60, 0, true); // kvdByteLength
  view.setBigUint64(64, 0n, true); // sgdByteOffset
  view.setBigUint64(72, 0n, true); // sgdByteLength

  // Level 0 index
  view.setBigUint64(80, BigInt(dataOffset), true);
  view.setBigUint64(88, BigInt(compressed.byteLength), true);
  view.setBigUint64(96, BigInt(payload.byteLength), true);

  // Minimal DFD
  view.setUint32(dfdOffset, dfdSize, true);
  out.set(compressed, dataOffset);
  return out;
}

const MOBILE_FORMATS = [
  { vkFormat: 147, webgpu: "etc2-rgb8unorm", webgl: 0x9274, ext: "WEBGL_compressed_texture_etc", blockBytes: 8 },
  { vkFormat: 148, webgpu: "etc2-rgb8unorm-srgb", webgl: 0x9275, ext: "WEBGL_compressed_texture_etc", blockBytes: 8 },
  { vkFormat: 151, webgpu: "etc2-rgba8unorm", webgl: 0x9278, ext: "WEBGL_compressed_texture_etc", blockBytes: 16 },
  { vkFormat: 152, webgpu: "etc2-rgba8unorm-srgb", webgl: 0x9279, ext: "WEBGL_compressed_texture_etc", blockBytes: 16 },
  { vkFormat: 157, webgpu: "astc-4x4-unorm", webgl: 0x93B0, ext: "WEBGL_compressed_texture_astc", blockBytes: 16 },
  { vkFormat: 158, webgpu: "astc-4x4-unorm-srgb", webgl: 0x93D0, ext: "WEBGL_compressed_texture_astc", blockBytes: 16 },
];

test("19a-scene-ktx2 maps ETC2 and ASTC 4x4 VkFormats to WebGPU and WebGL2", () => {
  const ktx2 = loadKTX2();
  for (const spec of MOBILE_FORMATS) {
    const info = ktx2.formatInfo(spec.vkFormat);
    assert.ok(info, `missing formatInfo for VkFormat ${spec.vkFormat}`);
    assert.equal(info.webgpuFormat, spec.webgpu);
    assert.equal(info.webglInternalFormat, spec.webgl);
    assert.equal(info.webglExtension, spec.ext);
    assert.equal(info.blockWidth, 4);
    assert.equal(info.blockHeight, 4);
    assert.equal(info.bytesPerBlock, spec.blockBytes);
    assert.equal(info.compressed, true);
  }
});

test("19a-scene-ktx2 decodes and uploads ETC2 and ASTC 4x4 on WebGPU and WebGL2", async () => {
  const ktx2 = loadKTX2();
  for (const spec of MOBILE_FORMATS) {
    // 8x8 => 2x2 blocks
    const rawBlocks = new Uint8Array(4 * spec.blockBytes);
    rawBlocks.fill(spec.vkFormat & 0xff);
    for (const scheme of [0, 3]) {
      const bytes = buildKTX2Container({
        vkFormat: spec.vkFormat,
        width: 8,
        height: 8,
        supercompressionScheme: scheme,
        payload: rawBlocks,
      });
      const img = await ktx2.decode(bytes);
      assert.equal(img.vkFormat, spec.vkFormat);
      assert.equal(img.levels[0].blockColumns, 2);
      assert.equal(img.levels[0].blockRows, 2);
      assert.deepEqual(Array.from(img.levels[0].bytes), Array.from(rawBlocks));

      // WebGPU upload
      const gpuWrites: { dst: object; byteLength: number; layout: GPUTexelCopyBufferLayout; size: GPUExtent3DDict }[] = [];
      let createdDesc = null as GPUTextureDescriptor | null;
      const fakeGPUDevice = {
        createTexture(desc: GPUTextureDescriptor) {
          createdDesc = desc;
          return { label: desc.label };
        },
        queue: {
          writeTexture(dst: object, data: ArrayBufferView, layout: GPUTexelCopyBufferLayout, size: GPUExtent3DDict) {
            gpuWrites.push({ dst, byteLength: data.byteLength, layout, size });
          },
        },
      };
      ktx2.uploadWebGPU(fakeGPUDevice, img, { label: "mobile-tex" });
      assert.equal(createdDesc!.format, spec.webgpu);
      assert.equal(gpuWrites.length, 1);
      assert.equal(gpuWrites[0].layout.bytesPerRow, 2 * spec.blockBytes);
      assert.equal(gpuWrites[0].size.width, 8);
      assert.equal(gpuWrites[0].size.height, 8);

      // WebGL2 upload with required extension enabled
      const glCalls: { target: GLenum; level: GLint; internalFmt: GLenum; w: GLsizei; h: GLsizei; border: GLint; byteLength: number }[] = [];
      const extRequests: string[] = [];
      const fakeGL = {
        TEXTURE_2D: 0x0DE1,
        TEXTURE_MAX_LEVEL: 0x813D,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        CLAMP_TO_EDGE: 0x812F,
        createTexture: () => ({ id: 1 }),
        bindTexture: () => {},
        texParameteri: () => {},
        getExtension(name: string) {
          extRequests.push(name);
          return name === spec.ext ? {} : null;
        },
        compressedTexImage2D(target: GLenum, level: GLint, internalFmt: GLenum, w: GLsizei, h: GLsizei, border: GLint, data: ArrayBufferView) {
          glCalls.push({ target, level, internalFmt, w, h, border, byteLength: data.byteLength });
        },
      };
      ktx2.uploadWebGL2(fakeGL, img);
      assert.deepEqual(extRequests, [spec.ext]);
      assert.equal(glCalls.length, 1);
      assert.equal(glCalls[0].internalFmt, spec.webgl);
      assert.equal(glCalls[0].byteLength, rawBlocks.byteLength);

      // WebGL2 rejects when extension is unavailable
      const noExtGL = { ...fakeGL, getExtension: () => null };
      assert.throws(() => ktx2.uploadWebGL2(noExtGL, img), new RegExp(spec.ext));
    }
  }
});

// --- 05-document-env + 05a-audio-mixer harness ---

const textLayoutHelpers = `
  function setStyleValue() {}
  function setAttrValue() {}
  function walkElementTree() {}
`;

interface BrowserFakes { navigator?: Partial<Navigator> & { deviceMemory?: number }; coarsePointer?: boolean; audioContextCtor?: (new () => object) | null }
function loadEnvAndMixer({ navigator = {}, coarsePointer = false, audioContextCtor = null }: BrowserFakes = {}) {
  const document = {
    visibilityState: "visible",
    title: "",
    createDocumentFragment: (): { nodeType: number; childNodes: object[]; appendChild(n: object): object } => ({ nodeType: 11, childNodes: [], appendChild(n) { this.childNodes.push(n); return n; } }),
    createElement: () => ({ nodeType: 1, childNodes: [], style: {}, setAttribute() {}, removeAttribute() {} }),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    getElementById: () => null,
  };
  const window: Context = {
    __gosx: {},
    document,
    navigator,
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 3,
    addEventListener() {},
    matchMedia(query: string) {
      if (query === "(pointer: coarse)" || query === "(any-pointer: coarse)") {
        return { matches: coarsePointer, addEventListener() {}, removeEventListener() {} };
      }
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
  };
  if (audioContextCtor) {
    window.AudioContext = audioContextCtor;
  }
  const ctx = {
    console,
    document,
    window,
    AudioContext: audioContextCtor || undefined,
    CustomEvent: class CustomEvent {
      declare type: string; declare detail: unknown;
      constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; }
    },
  };
  vm.createContext(ctx);
  vm.runInContext(textLayoutHelpers, ctx);
  vm.runInContext(envSource, ctx);
  vm.runInContext(mixerSource, ctx);
  vm.runInContext("window.__test_hooks = { gosxLowEndHardware };", ctx);
  return {
    env: ctx.window.__gosx.environment.get(),
    mixer: ctx.window.__gosx.audioMixer,
    hooks: ctx.window.__test_hooks,
  };
}

test("05-document-env classifies iOS / mobile WebKit with missing deviceMemory conservatively", () => {
  // iPhone Safari: deviceMemory is undefined, 6 cores, coarse touch.
  const iphone = loadEnvAndMixer({
    navigator: {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
      hardwareConcurrency: 6,
      maxTouchPoints: 5,
    },
    coarsePointer: true,
  });
  assert.equal(iphone.env.deviceMemory, 0);
  assert.equal(iphone.env.lowEndHardware, true);
  assert.equal(iphone.env.lowPower, true);

  // iPadOS Safari reporting MacIntel + touch points, deviceMemory omitted.
  const ipad = loadEnvAndMixer({
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
      platform: "MacIntel",
      hardwareConcurrency: 8,
      maxTouchPoints: 5,
    },
    coarsePointer: true,
  });
  assert.equal(ipad.env.lowEndHardware, true);
  assert.equal(ipad.env.lowPower, true);

  // Midrange Android Chrome: reports deviceMemory=4, 8 cores => NOT lowEndHardware.
  const androidMid = loadEnvAndMixer({
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36",
      deviceMemory: 4,
      hardwareConcurrency: 8,
      maxTouchPoints: 5,
    },
    coarsePointer: true,
  });
  assert.equal(androidMid.env.lowEndHardware, false);
  assert.equal(androidMid.env.lowPower, false);

  // Desktop Safari: deviceMemory omitted, non-touch fine pointer => NOT lowEndHardware.
  const desktopSafari = loadEnvAndMixer({
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
      platform: "MacIntel",
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
    },
    coarsePointer: false,
  });
  assert.equal(desktopSafari.env.lowEndHardware, false);
  assert.equal(desktopSafari.env.lowPower, false);
});

interface FakeAudioNode {
  kind: string; outputs: FakeAudioNode[];
  connect(target: FakeAudioNode): FakeAudioNode; disconnect(target?: FakeAudioNode): void;
}
interface FakeAudioBuffer { numberOfChannels: number; length: number; sampleRate: number; getChannelData(ch: number): Float32Array }

function createFakeAudioContextClass() {
  return class FakeAudioContext {
    declare currentTime: number; declare sampleRate: number; declare state: AudioContextState;
    declare destination: { id: string; kind: string; inputs: object[] };
    declare gains: FakeAudioNode[]; declare filters: FakeAudioNode[]; declare convolvers: FakeAudioNode[];
    declare buffers: FakeAudioBuffer[]; declare mediaSources: FakeAudioNode[];
    constructor() {
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.state = "running";
      this.destination = { id: "destination", kind: "destination", inputs: [] };
      this.gains = [];
      this.filters = [];
      this.convolvers = [];
      this.buffers = [];
      this.mediaSources = [];
    }
    _makeNode(kind: string, extra: object = {}) {
      const node: FakeAudioNode = {
        kind,
        outputs: [],
        connect(target) {
          if (!this.outputs.includes(target)) this.outputs.push(target);
          return target;
        },
        disconnect(target) {
          if (target) {
            this.outputs = this.outputs.filter((n) => n !== target);
          } else {
            this.outputs = [];
          }
        },
        ...extra,
      };
      return node;
    }
    createGain() {
      const g = this._makeNode("gain", {
        gain: { value: 1, setValueAtTime(v: number) { this.value = v; }, setTargetAtTime(v: number) { this.value = v; } },
      });
      this.gains.push(g);
      return g;
    }
    createDynamicsCompressor() {
      return this._makeNode("compressor", {
        threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 },
      });
    }
    createBiquadFilter() {
      const f = this._makeNode("biquad", {
        type: "lowpass",
        frequency: { value: 350 },
        Q: { value: 1 },
        gain: { value: 0 },
      });
      this.filters.push(f);
      return f;
    }
    createConvolver() {
      const c = this._makeNode("convolver", { buffer: null, normalize: true });
      this.convolvers.push(c);
      return c;
    }
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      const buf = {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData(ch: number) { return data[ch]; },
      };
      this.buffers.push(buf);
      return buf;
    }
    createMediaElementSource(element: object) {
      const s = this._makeNode("mediaElement", { element });
      this.mediaSources.push(s);
      return s;
    }
  };
}

test("05a-audio-mixer supports per-bus BiquadFilterNode, procedural ConvolverNode reverb, and element routing", () => {
  const FakeAudioContext = createFakeAudioContextClass();
  const { mixer } = loadEnvAndMixer({ audioContextCtor: FakeAudioContext });

  // Pre-context filter and reverb settings persist until AudioContext initializes.
  assert.equal(mixer.setBusFilter("sfx", { type: "bandpass", frequency: 1200, Q: 2.0 }), true);
  assert.equal(mixer.configureReverb({ duration: 1.2, decay: 2.0, wet: 0.4 }), true);
  assert.equal(mixer.setBusReverbSend("sfx", 0.5), 0.5);
  // Master cannot send to reverb (guards against feedback loop).
  assert.equal(mixer.setBusReverbSend("master", 0.5), 0);

  const ctx = mixer.context();
  assert.ok(ctx);
  assert.equal(ctx.filters.length, 1);
  assert.equal(ctx.filters[0].type, "bandpass");
  assert.equal(ctx.filters[0].frequency.value, 1200);
  assert.equal(ctx.filters[0].Q.value, 2.0);

  // sfxGain -> filter -> masterGain AND sfxGain -> sendGain -> reverbIn -> convolver -> wetGain -> masterGain
  const sfxInput = mixer.input("sfx");
  const masterInput = mixer.input("master");
  assert.ok(sfxInput.outputs.includes(ctx.filters[0]));
  assert.ok(ctx.filters[0].outputs.includes(masterInput));
  assert.equal(ctx.convolvers.length, 1);
  assert.ok(ctx.convolvers[0].buffer);
  assert.equal(ctx.convolvers[0].buffer.numberOfChannels, 2);
  assert.equal(ctx.convolvers[0].buffer.length, Math.round(48000 * 1.2));
  const wetGain = ctx.convolvers[0].outputs[0];
  assert.equal(wetGain.gain.value, 0.4);
  assert.ok(wetGain.outputs.includes(masterInput));

  // Clearing bus filter restores direct sfxInput -> masterInput while keeping reverb aux send.
  assert.equal(mixer.clearBusFilter("sfx"), true);
  assert.ok(sfxInput.outputs.includes(masterInput));
  assert.ok(!sfxInput.outputs.includes(ctx.filters[0]));
  assert.ok(sfxInput.outputs.some((n: { kind: string; gain: { value: number } }) => n.kind === "gain" && Math.abs(n.gain.value - 0.5) < 1e-6));

  // HTMLMediaElement streaming routes through music bus idempotently.
  const mediaEl = {};
  assert.equal(mixer.routeElement(mediaEl, "music"), true);
  assert.equal(mixer.routeElement(mediaEl, "music"), true);
  assert.equal(ctx.mediaSources.length, 1);
  assert.ok(ctx.mediaSources[0].outputs.includes(mixer.input("music")));
});
