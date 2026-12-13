// GoSX AudioWorklet codegen and SAB / MessagePort frame bridge.
//
// Registers via CommonJS/module export (when available) and
// globalThis.goSXAudioWorklet; does not add ambient keys on window.

interface GoSXAudioRingOptions {
  capacityFrames?: number;
  channels?: number;
  useSharedArrayBuffer?: boolean;
}

interface GoSXAudioRingAllocation {
  buffer: ArrayBufferLike;
  capacityFrames: number;
  channels: number;
  shared: boolean;
}

interface GoSXWorkletCodegenOptions {
  processorName?: string;
  channels?: number;
  quantumFrames?: number;
  messageQueueCapacityFrames?: number;
}

interface GoSXSpatialParams {
  azimuthRad: number;
  elevationRad: number;
  occlusion?: number;
  cutoffHz?: number;
  gain?: number;
}

interface GoSXWorkletBridgeStats {
  transport: "sab" | "messageport";
  channels: number;
  capacityFrames: number;
  framesPushed: number;
  droppedFrames: number;
  availableFrames: number;
  underruns: number;
  closed: boolean;
}

interface GoSXWorkletProcessorStats {
  type: "stats";
  transport: "sab" | "messageport";
  underruns: number;
  framesRendered: number;
  bufferedFrames: number;
  gain: number;
  muted: boolean;
  hrtf: GoSXSpatialParams | null;
}

interface GoSXAudioContextLike {
  sampleRate?: number;
  destination: AudioNode;
  audioWorklet?: {
    addModule(moduleURL: string): Promise<void>;
  };
}

interface GoSXAudioWorkletNodeCtor {
  new (
    context: GoSXAudioContextLike,
    name: string,
    options?: AudioWorkletNodeOptions
  ): AudioWorkletNode;
}

interface GoSXAudioWorkletBridgeOptions {
  context: GoSXAudioContextLike;
  destination?: AudioNode | null;
  autoConnect?: boolean;
  processorName?: string;
  moduleUrl?: string;
  channels?: number;
  capacityFrames?: number;
  transport?: "auto" | "sab" | "messageport";
  recyclePoolSize?: number;
  AudioWorkletNodeCtor?: GoSXAudioWorkletNodeCtor;
}

interface GoSXAudioRingWriter {
  readonly capacityFrames: number;
  readonly channels: number;
  readonly shared: boolean;
  availableRead(): number;
  availableWrite(): number;
  pushPlanar(channels: ReadonlyArray<Float32Array>, frameCount?: number): number;
  pushQuantum(left: Float32Array, right?: Float32Array): boolean;
  underruns(): number;
  reset(): void;
}

interface GoSXAudioRingReader {
  readonly capacityFrames: number;
  readonly channels: number;
  readonly shared: boolean;
  availableRead(): number;
  readQuantum(outputs: ReadonlyArray<Float32Array>): boolean;
  underruns(): number;
}

interface GoSXAudioWorkletBridgeHandle {
  readonly transport: "sab" | "messageport";
  readonly processorName: string;
  readonly node: AudioWorkletNode;
  readonly ringBuffer: ArrayBufferLike | null;
  pushQuantum(left: Float32Array, right?: Float32Array): boolean;
  pushPlanar(channels: ReadonlyArray<Float32Array>, frameCount?: number): number;
  setGain(value: number): void;
  setMuted(muted: boolean): void;
  setSpatialParams(params: GoSXSpatialParams): void;
  requestStats(): Promise<GoSXWorkletProcessorStats>;
  getStats(): GoSXWorkletBridgeStats;
  close(): void;
}

interface GoSXAudioWorkletBridgeAPI {
  readonly QUANTUM_FRAMES: number;
  readonly DEFAULT_RING_FRAMES: number;
  readonly DEFAULT_PROCESSOR_NAME: string;
  readonly RING_MAGIC: number;
  readonly RING_VERSION: number;
  readonly RING_HEADER_WORDS: number;
  isSABSupported(): boolean;
  createAudioRingBuffer(options?: GoSXAudioRingOptions): GoSXAudioRingAllocation;
  createAudioRingWriter(buffer: ArrayBufferLike): GoSXAudioRingWriter;
  createAudioRingReader(buffer: ArrayBufferLike): GoSXAudioRingReader;
  generateAudioWorkletProcessorSource(options?: GoSXWorkletCodegenOptions): string;
  createProcessorModuleURL(source: string): { url: string; revoke: () => void };
  createAudioWorkletBridge(options: GoSXAudioWorkletBridgeOptions): Promise<GoSXAudioWorkletBridgeHandle>;
}

declare const module: { exports?: unknown } | undefined;

(function(): void {
  "use strict";

  const QUANTUM_FRAMES = 128;
  const DEFAULT_RING_FRAMES = 2048;
  const DEFAULT_PROCESSOR_NAME = "gosx-hrtf-worklet";
  // Generated-module registrations shared per AudioContext: a processor
  // definition stays registered for the context's lifetime (closing a
  // bridge cannot unregister it), so re-adding it would fail.
  const workletModuleRegistrations = new WeakMap<object, Map<string, { source: string; promise: Promise<void> }>>();
  const RING_MAGIC = 0x47535841; // "GSXA"
  const RING_VERSION = 1;
  const RING_HEADER_WORDS = 8;

  const HDR_MAGIC = 0;
  const HDR_VERSION = 1;
  const HDR_CAPACITY = 2;
  const HDR_CHANNELS = 3;
  const HDR_WRITE = 4;
  const HDR_READ = 5;
  const HDR_UNDERRUNS = 6;
  const HDR_FLAGS = 7;

  function isPowerOfTwo(n: number): boolean {
    return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
  }

  function isSharedBuffer(buf: ArrayBufferLike): boolean {
    return typeof SharedArrayBuffer === "function" && buf instanceof SharedArrayBuffer;
  }

  function isSABSupported(): boolean {
    const g = globalThis as unknown as { crossOriginIsolated?: boolean };
    return (
      g.crossOriginIsolated === true &&
      typeof SharedArrayBuffer === "function" &&
      typeof Atomics === "object" &&
      Atomics !== null
    );
  }

  function createAudioRingBuffer(options?: GoSXAudioRingOptions): GoSXAudioRingAllocation {
    const opts = options || {};
    const capacityFrames = opts.capacityFrames === undefined ? DEFAULT_RING_FRAMES : opts.capacityFrames;
    const channels = opts.channels === undefined ? 2 : opts.channels;

    if (!isPowerOfTwo(capacityFrames) || capacityFrames < QUANTUM_FRAMES) {
      throw new Error("audio-worklet-bridge: capacityFrames must be a power of 2 >= 128");
    }
    if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
      throw new Error("audio-worklet-bridge: channels must be in [1, 8]");
    }

    const wantSAB = opts.useSharedArrayBuffer !== false && typeof SharedArrayBuffer === "function";
    const byteLength = RING_HEADER_WORDS * 4 + capacityFrames * channels * 4;
    const buffer: ArrayBufferLike = wantSAB ? new SharedArrayBuffer(byteLength) : new ArrayBuffer(byteLength);
    const hdr = new Int32Array(buffer, 0, RING_HEADER_WORDS);
    hdr[HDR_MAGIC] = RING_MAGIC;
    hdr[HDR_VERSION] = RING_VERSION;
    hdr[HDR_CAPACITY] = capacityFrames;
    hdr[HDR_CHANNELS] = channels;
    hdr[HDR_WRITE] = 0;
    hdr[HDR_READ] = 0;
    hdr[HDR_UNDERRUNS] = 0;
    hdr[HDR_FLAGS] = wantSAB ? 1 : 0;

    return {
      buffer,
      capacityFrames,
      channels,
      shared: wantSAB,
    };
  }

  function parseRingViews(buffer: ArrayBufferLike): {
    hdr: Int32Array;
    samples: Float32Array;
    capacityFrames: number;
    channels: number;
    mask: number;
    shared: boolean;
  } {
    if (!buffer || buffer.byteLength < RING_HEADER_WORDS * 4) {
      throw new Error("audio-worklet-bridge: invalid ring buffer");
    }
    const hdr = new Int32Array(buffer, 0, RING_HEADER_WORDS);
    if (hdr[HDR_MAGIC] !== RING_MAGIC || hdr[HDR_VERSION] !== RING_VERSION) {
      throw new Error("audio-worklet-bridge: invalid ring header magic/version");
    }
    const capacityFrames = hdr[HDR_CAPACITY] || 0;
    const channels = hdr[HDR_CHANNELS] || 0;
    if (!isPowerOfTwo(capacityFrames) || capacityFrames < QUANTUM_FRAMES || channels < 1 || channels > 8) {
      throw new Error("audio-worklet-bridge: invalid ring geometry");
    }
    const expectedBytes = RING_HEADER_WORDS * 4 + capacityFrames * channels * 4;
    if (buffer.byteLength < expectedBytes) {
      throw new Error("audio-worklet-bridge: ring buffer truncated");
    }
    const samples = new Float32Array(buffer, RING_HEADER_WORDS * 4, capacityFrames * channels);
    return {
      hdr,
      samples,
      capacityFrames,
      channels,
      mask: capacityFrames - 1,
      shared: isSharedBuffer(buffer),
    };
  }

  function loadIndex(hdr: Int32Array, slot: number, shared: boolean): number {
    return (shared ? Atomics.load(hdr, slot) : hdr[slot] || 0) >>> 0;
  }

  function storeIndex(hdr: Int32Array, slot: number, value: number, shared: boolean): void {
    const v = value | 0;
    if (shared) {
      Atomics.store(hdr, slot, v);
    } else {
      hdr[slot] = v;
    }
  }

  function createAudioRingWriter(buffer: ArrayBufferLike): GoSXAudioRingWriter {
    const { hdr, samples, capacityFrames, channels, mask, shared } = parseRingViews(buffer);

    function availableRead(): number {
      const w = loadIndex(hdr, HDR_WRITE, shared);
      const r = loadIndex(hdr, HDR_READ, shared);
      return (w - r) >>> 0;
    }

    function availableWrite(): number {
      return capacityFrames - availableRead();
    }

    function pushPlanar(channelData: ReadonlyArray<Float32Array>, frameCount?: number): number {
      if (channelData.length === 0) {
        return 0;
      }
      let n = frameCount === undefined ? (channelData[0]?.length || 0) : frameCount;
      if (n <= 0) {
        return 0;
      }
      const w = loadIndex(hdr, HDR_WRITE, shared);
      const r = loadIndex(hdr, HDR_READ, shared);
      const free = capacityFrames - ((w - r) >>> 0);
      if (n > free) {
        n = free;
      }
      if (n <= 0) {
        return 0;
      }
      for (let c = 0; c < channels; c++) {
        const src = channelData[c < channelData.length ? c : channelData.length - 1];
        const chBase = c * capacityFrames;
        if (!src) {
          for (let i = 0; i < n; i++) {
            samples[chBase + ((w + i) & mask)] = 0;
          }
          continue;
        }
        const limit = src.length < n ? src.length : n;
        for (let i = 0; i < limit; i++) {
          samples[chBase + ((w + i) & mask)] = src[i] || 0;
        }
        for (let i = limit; i < n; i++) {
          samples[chBase + ((w + i) & mask)] = 0;
        }
      }
      storeIndex(hdr, HDR_WRITE, w + n, shared);
      return n;
    }

    function pushQuantum(left: Float32Array, right?: Float32Array): boolean {
      const w = loadIndex(hdr, HDR_WRITE, shared);
      const r = loadIndex(hdr, HDR_READ, shared);
      const free = capacityFrames - ((w - r) >>> 0);
      if (free < QUANTUM_FRAMES) {
        return false;
      }
      if (left.length < QUANTUM_FRAMES || (channels > 1 && right !== undefined && right.length < QUANTUM_FRAMES)) {
        return false;
      }
      for (let i = 0; i < QUANTUM_FRAMES; i++) {
        samples[(w + i) & mask] = left[i] || 0;
      }
      if (channels > 1) {
        const srcR = right || left;
        for (let c = 1; c < channels; c++) {
          const chBase = c * capacityFrames;
          for (let i = 0; i < QUANTUM_FRAMES; i++) {
            samples[chBase + ((w + i) & mask)] = srcR[i] || 0;
          }
        }
      }
      storeIndex(hdr, HDR_WRITE, w + QUANTUM_FRAMES, shared);
      return true;
    }

    function underruns(): number {
      return loadIndex(hdr, HDR_UNDERRUNS, shared);
    }

    function reset(): void {
      storeIndex(hdr, HDR_WRITE, 0, shared);
      storeIndex(hdr, HDR_READ, 0, shared);
      storeIndex(hdr, HDR_UNDERRUNS, 0, shared);
    }

    return {
      capacityFrames,
      channels,
      shared,
      availableRead,
      availableWrite,
      pushPlanar,
      pushQuantum,
      underruns,
      reset,
    };
  }

  function createAudioRingReader(buffer: ArrayBufferLike): GoSXAudioRingReader {
    const { hdr, samples, capacityFrames, channels, mask, shared } = parseRingViews(buffer);

    function availableRead(): number {
      const w = loadIndex(hdr, HDR_WRITE, shared);
      const r = loadIndex(hdr, HDR_READ, shared);
      return (w - r) >>> 0;
    }

    function readQuantum(outputs: ReadonlyArray<Float32Array>): boolean {
      const w = loadIndex(hdr, HDR_WRITE, shared);
      const r = loadIndex(hdr, HDR_READ, shared);
      const avail = (w - r) >>> 0;
      if (avail < QUANTUM_FRAMES) {
        for (let c = 0; c < outputs.length; c++) {
          const out = outputs[c];
          if (out) {
            out.fill(0, 0, QUANTUM_FRAMES);
          }
        }
        if (shared) {
          Atomics.add(hdr, HDR_UNDERRUNS, 1);
        } else {
          hdr[HDR_UNDERRUNS] = ((hdr[HDR_UNDERRUNS] || 0) + 1) | 0;
        }
        return false;
      }
      for (let c = 0; c < outputs.length; c++) {
        const out = outputs[c];
        if (!out) {
          continue;
        }
        const srcCh = c < channels ? c : channels - 1;
        const chBase = srcCh * capacityFrames;
        for (let i = 0; i < QUANTUM_FRAMES; i++) {
          out[i] = samples[chBase + ((r + i) & mask)] || 0;
        }
      }
      storeIndex(hdr, HDR_READ, r + QUANTUM_FRAMES, shared);
      return true;
    }

    function underruns(): number {
      return loadIndex(hdr, HDR_UNDERRUNS, shared);
    }

    return {
      capacityFrames,
      channels,
      shared,
      availableRead,
      readQuantum,
      underruns,
    };
  }

  function sanitizeProcessorName(name: string): string {
    const trimmed = name.trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trimmed)) {
      throw new Error("audio-worklet-bridge: invalid processorName");
    }
    return trimmed;
  }

  function generateAudioWorkletProcessorSource(options?: GoSXWorkletCodegenOptions): string {
    const opts = options || {};
    const processorName = sanitizeProcessorName(
      opts.processorName === undefined ? DEFAULT_PROCESSOR_NAME : opts.processorName
    );
    const channels = opts.channels === undefined ? 2 : opts.channels;
    const quantumFrames = opts.quantumFrames === undefined ? QUANTUM_FRAMES : opts.quantumFrames;
    const queueCap = opts.messageQueueCapacityFrames === undefined ? 4096 : opts.messageQueueCapacityFrames;

    if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
      throw new Error("audio-worklet-bridge: channels must be in [1, 8]");
    }
    if (!Number.isInteger(quantumFrames) || quantumFrames !== QUANTUM_FRAMES) {
      throw new Error("audio-worklet-bridge: quantumFrames must be 128");
    }
    if (!isPowerOfTwo(queueCap) || queueCap < QUANTUM_FRAMES) {
      throw new Error("audio-worklet-bridge: messageQueueCapacityFrames must be a power of 2 >= 128");
    }

    return `// Generated by GoSX audio-worklet-bridge
class GoSXAudioWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const po = (options && options.processorOptions) || {};
    this.channels = ${channels};
    this.quantumFrames = ${quantumFrames};
    this.queueCap = ${queueCap};
    this.queueMask = ${queueCap - 1};
    this.portRing = new Float32Array(this.channels * this.queueCap);
    this.portWrite = 0;
    this.portRead = 0;
    this.portUnderruns = 0;
    this.framesRendered = 0;
    this.gain = 1;
    this.muted = false;
    this.closed = false;
    this.hrtf = null;
    this.sabHdr = null;
    this.sabSamples = null;
    this.sabCap = 0;
    this.sabMask = 0;
    this.sabChannels = 0;
    this.sabShared = false;
    if (po.sab) {
      this._attachSAB(po.sab);
    }
    this.port.onmessage = (ev) => {
      this._onMessage(ev && ev.data);
    };
  }

  _attachSAB(buf) {
    if (!buf || buf.byteLength < ${RING_HEADER_WORDS * 4}) return;
    const hdr = new Int32Array(buf, 0, ${RING_HEADER_WORDS});
    if (hdr[${HDR_MAGIC}] !== ${RING_MAGIC} || hdr[${HDR_VERSION}] !== ${RING_VERSION}) return;
    const cap = hdr[${HDR_CAPACITY}] | 0;
    const ch = hdr[${HDR_CHANNELS}] | 0;
    if (cap < ${quantumFrames} || (cap & (cap - 1)) !== 0 || ch < 1 || ch > 8) return;
    if (buf.byteLength < ${RING_HEADER_WORDS * 4} + cap * ch * 4) return;
    this.sabHdr = hdr;
    this.sabCap = cap;
    this.sabMask = cap - 1;
    this.sabChannels = ch;
    this.sabSamples = new Float32Array(buf, ${RING_HEADER_WORDS * 4}, cap * ch);
    this.sabShared = typeof SharedArrayBuffer === "function" && buf instanceof SharedArrayBuffer;
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "close") {
      this.closed = true;
      this.port.onmessage = null;
      if (typeof this.port.close === "function") this.port.close();
      return;
    }
    if (msg.type === "sab" && msg.buffer) {
      this._attachSAB(msg.buffer);
      return;
    }
    if (msg.type === "gain" && Number.isFinite(msg.value)) {
      const g = msg.value;
      this.gain = g < 0 ? 0 : (g > 4 ? 4 : g);
      return;
    }
    if (msg.type === "mute") {
      this.muted = !!msg.muted;
      return;
    }
    if (msg.type === "hrtf") {
      this.hrtf = {
        azimuthRad: Number(msg.azimuthRad) || 0,
        elevationRad: Number(msg.elevationRad) || 0,
        occlusion: Number(msg.occlusion) || 0,
        cutoffHz: Number(msg.cutoffHz) || 20000,
        gain: msg.gain === undefined ? 1 : Number(msg.gain),
      };
      return;
    }
    if (msg.type === "stats") {
      const isSAB = !!this.sabHdr;
      let buffered = 0;
      let underruns = this.portUnderruns;
      if (isSAB) {
        const w = (this.sabShared ? Atomics.load(this.sabHdr, ${HDR_WRITE}) : this.sabHdr[${HDR_WRITE}]) >>> 0;
        const r = (this.sabShared ? Atomics.load(this.sabHdr, ${HDR_READ}) : this.sabHdr[${HDR_READ}]) >>> 0;
        buffered = (w - r) >>> 0;
        underruns = (this.sabShared ? Atomics.load(this.sabHdr, ${HDR_UNDERRUNS}) : this.sabHdr[${HDR_UNDERRUNS}]) >>> 0;
      } else {
        buffered = (this.portWrite - this.portRead) >>> 0;
      }
      this.port.postMessage({
        type: "stats",
        transport: isSAB ? "sab" : "messageport",
        underruns,
        framesRendered: this.framesRendered,
        bufferedFrames: buffered,
        gain: this.gain,
        muted: this.muted,
        hrtf: this.hrtf,
      });
      return;
    }
    if (msg.type === "frame" && msg.buffer) {
      const frames = msg.frames | 0;
      const srcChannels = msg.channels | 0 || this.channels;
      if (frames > 0) {
        const src = new Float32Array(msg.buffer);
        const free = this.queueCap - ((this.portWrite - this.portRead) >>> 0);
        const n = frames < free ? frames : free;
        const w = this.portWrite >>> 0;
        for (let c = 0; c < this.channels; c++) {
          const sc = c < srcChannels ? c : srcChannels - 1;
          const srcBase = sc * frames;
          const dstBase = c * this.queueCap;
          for (let i = 0; i < n; i++) {
            this.portRing[dstBase + ((w + i) & this.queueMask)] = src[srcBase + i];
          }
        }
        this.portWrite = (w + n) >>> 0;
      }
      if (msg.recycle !== false) {
        this.port.postMessage({ type: "recycle", buffer: msg.buffer }, [msg.buffer]);
      }
    }
  }

  process(_inputs, outputs) {
    const outBlock = outputs && outputs[0];
    if (this.closed) {
      if (outBlock) {
        for (let c = 0; c < outBlock.length; c++) outBlock[c].fill(0);
      }
      return false;
    }
    if (!outBlock || outBlock.length === 0) {
      return true;
    }
    const qf = this.quantumFrames;
    const scale = this.muted ? 0 : this.gain;
    if (this.sabHdr && this.sabSamples) {
      const hdr = this.sabHdr;
      const samples = this.sabSamples;
      const w = (this.sabShared ? Atomics.load(hdr, ${HDR_WRITE}) : hdr[${HDR_WRITE}]) >>> 0;
      const r = (this.sabShared ? Atomics.load(hdr, ${HDR_READ}) : hdr[${HDR_READ}]) >>> 0;
      if (((w - r) >>> 0) < qf) {
        for (let c = 0; c < outBlock.length; c++) outBlock[c].fill(0, 0, qf);
        if (this.sabShared) Atomics.add(hdr, ${HDR_UNDERRUNS}, 1);
        else hdr[${HDR_UNDERRUNS}] = (hdr[${HDR_UNDERRUNS}] + 1) | 0;
        return true;
      }
      const cap = this.sabCap;
      const mask = this.sabMask;
      const chCount = this.sabChannels;
      for (let c = 0; c < outBlock.length; c++) {
        const dst = outBlock[c];
        const sc = c < chCount ? c : chCount - 1;
        const base = sc * cap;
        for (let i = 0; i < qf; i++) {
          dst[i] = samples[base + ((r + i) & mask)] * scale;
        }
      }
      if (this.sabShared) Atomics.store(hdr, ${HDR_READ}, (r + qf) | 0);
      else hdr[${HDR_READ}] = (r + qf) | 0;
      this.framesRendered += qf;
      return true;
    }

    const r = this.portRead >>> 0;
    const avail = (this.portWrite - r) >>> 0;
    if (avail < qf) {
      for (let c = 0; c < outBlock.length; c++) outBlock[c].fill(0, 0, qf);
      this.portUnderruns++;
      return true;
    }
    const cap = this.queueCap;
    const mask = this.queueMask;
    for (let c = 0; c < outBlock.length; c++) {
      const dst = outBlock[c];
      const sc = c < this.channels ? c : this.channels - 1;
      const base = sc * cap;
      for (let i = 0; i < qf; i++) {
        dst[i] = this.portRing[base + ((r + i) & mask)] * scale;
      }
    }
    this.portRead = (r + qf) >>> 0;
    this.framesRendered += qf;
    return true;
  }
}

registerProcessor(${JSON.stringify(processorName)}, GoSXAudioWorkletProcessor);
`;
  }

  function createProcessorModuleURL(source: string): { url: string; revoke: () => void } {
    if (typeof Blob === "function" && typeof URL !== "undefined" && URL && typeof URL.createObjectURL === "function") {
      const blob = new Blob([source], { type: "text/javascript" });
      const url = URL.createObjectURL(blob);
      return {
        url,
        revoke: function(): void {
          if (typeof URL.revokeObjectURL === "function") {
            URL.revokeObjectURL(url);
          }
        },
      };
    }
    const g = globalThis as unknown as { btoa?: (s: string) => string };
    if (typeof g.btoa === "function") {
      const encoded = g.btoa(unescape(encodeURIComponent(source)));
      return {
        url: "data:text/javascript;base64," + encoded,
        revoke: function(): void {},
      };
    }
    throw new Error("audio-worklet-bridge: neither Blob URL nor base64 data URL is supported");
  }

  async function createAudioWorkletBridge(
    options: GoSXAudioWorkletBridgeOptions
  ): Promise<GoSXAudioWorkletBridgeHandle> {
    if (!options || !options.context) {
      throw new Error("audio-worklet-bridge: AudioContext is required");
    }
    const ctx = options.context;
    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== "function") {
      throw new Error("audio-worklet-bridge: AudioWorklet is not supported on AudioContext");
    }

    let processorName = sanitizeProcessorName(
      options.processorName === undefined ? DEFAULT_PROCESSOR_NAME : options.processorName
    );
    const channels = options.channels === undefined ? 2 : options.channels;
    const capacityFrames = options.capacityFrames === undefined ? DEFAULT_RING_FRAMES : options.capacityFrames;
    const requestedTransport = options.transport || "auto";
    const useSAB =
      requestedTransport === "sab"
        ? typeof SharedArrayBuffer === "function"
        : requestedTransport === "messageport"
          ? false
          : isSABSupported();
    const transport: "sab" | "messageport" = useSAB ? "sab" : "messageport";

    if (options.moduleUrl) {
      await ctx.audioWorklet.addModule(options.moduleUrl);
    } else {
      let source = generateAudioWorkletProcessorSource({ processorName, channels });
      let registrations = workletModuleRegistrations.get(ctx);
      if (!registrations) {
        registrations = new Map();
        workletModuleRegistrations.set(ctx, registrations);
      }
      // A different generated definition under the same name needs its own
      // internal registration name on this context.
      for (let suffix = 0; ; suffix++) {
        const existing = registrations.get(processorName);
        if (!existing || existing.source === source) {
          break;
        }
        const candidate = (sanitizeProcessorName(options.processorName === undefined ? DEFAULT_PROCESSOR_NAME : options.processorName) + "-c" + channels + (suffix > 0 ? "-" + suffix : "")).slice(0, 64);
        processorName = candidate;
        source = generateAudioWorkletProcessorSource({ processorName, channels });
      }
      let registration = registrations.get(processorName);
      if (!registration) {
        const moduleHandle = createProcessorModuleURL(source);
        const promise = (async (): Promise<void> => {
          try {
            await ctx.audioWorklet!.addModule(moduleHandle.url);
          } finally {
            moduleHandle.revoke();
          }
        })();
        registration = { source, promise };
        registrations.set(processorName, registration);
        promise.catch(() => {
          if (registrations.get(processorName) === registration) {
            registrations.delete(processorName);
          }
        });
      }
      await registration.promise;
    }

    const NodeCtor: GoSXAudioWorkletNodeCtor | undefined =
      options.AudioWorkletNodeCtor ||
      (globalThis as unknown as { AudioWorkletNode?: GoSXAudioWorkletNodeCtor }).AudioWorkletNode;
    if (typeof NodeCtor !== "function") {
      throw new Error("audio-worklet-bridge: AudioWorkletNode constructor is unavailable");
    }

    const alloc = transport === "sab"
      ? createAudioRingBuffer({ capacityFrames, channels, useSharedArrayBuffer: true })
      : null;
    const writer = alloc ? createAudioRingWriter(alloc.buffer) : null;

    const node = new NodeCtor(ctx as unknown as GoSXAudioContextLike, processorName, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
      channelCount: channels,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
      processorOptions: {
        sab: alloc ? alloc.buffer : null,
        channels,
        capacityFrames,
        transport,
      },
    });

    if (options.autoConnect !== false) {
      const dest = options.destination === undefined ? ctx.destination : options.destination;
      if (dest) {
        node.connect(dest);
      }
    }

    const poolLimit = options.recyclePoolSize === undefined ? 16 : options.recyclePoolSize;
    const recyclePool: ArrayBuffer[] = [];
    const pendingStatsResolvers: Array<{ resolve: (s: GoSXWorkletProcessorStats) => void; reject: (e: Error) => void }> = [];
    let closed = false;
    let framesPushed = 0;
    let droppedFrames = 0;
    let lastPortUnderruns = 0;

    node.port.onmessage = function(ev: MessageEvent<unknown>): void {
      const data = ev ? ev.data : null;
      if (!data || typeof data !== "object") {
        return;
      }
      const msg = data as { type?: string; buffer?: ArrayBuffer; underruns?: number };
      if (msg.type === "recycle" && msg.buffer instanceof ArrayBuffer) {
        if (!closed && recyclePool.length < poolLimit) {
          recyclePool.push(msg.buffer);
        }
        return;
      }
      if (msg.type === "stats") {
        const statsMsg = data as GoSXWorkletProcessorStats;
        if (typeof statsMsg.underruns === "number") {
          lastPortUnderruns = statsMsg.underruns;
        }
        const pending = pendingStatsResolvers.shift();
        if (pending) {
          pending.resolve(statsMsg);
        }
      }
    };

    function acquireTransferBuffer(byteLength: number): ArrayBuffer {
      for (let i = recyclePool.length - 1; i >= 0; i--) {
        const candidate = recyclePool[i];
        if (candidate && candidate.byteLength === byteLength) {
          recyclePool.splice(i, 1);
          return candidate;
        }
      }
      return new ArrayBuffer(byteLength);
    }

    function pushPlanar(channelData: ReadonlyArray<Float32Array>, frameCount?: number): number {
      if (closed || channelData.length === 0) {
        return 0;
      }
      const requested = frameCount === undefined ? (channelData[0]?.length || 0) : frameCount;
      if (requested <= 0) {
        return 0;
      }
      if (writer) {
        const written = writer.pushPlanar(channelData, requested);
        framesPushed += written;
        if (written < requested) {
          droppedFrames += requested - written;
        }
        return written;
      }
      const byteLength = channels * requested * 4;
      const buf = acquireTransferBuffer(byteLength);
      const view = new Float32Array(buf, 0, channels * requested);
      for (let c = 0; c < channels; c++) {
        const src = channelData[c < channelData.length ? c : channelData.length - 1];
        const dstBase = c * requested;
        if (!src) {
          view.fill(0, dstBase, dstBase + requested);
          continue;
        }
        const copyLen = src.length < requested ? src.length : requested;
        for (let i = 0; i < copyLen; i++) {
          view[dstBase + i] = src[i] || 0;
        }
        if (copyLen < requested) {
          view.fill(0, dstBase + copyLen, dstBase + requested);
        }
      }
      node.port.postMessage(
        { type: "frame", buffer: buf, frames: requested, channels, recycle: true },
        [buf]
      );
      framesPushed += requested;
      return requested;
    }

    function pushQuantum(left: Float32Array, right?: Float32Array): boolean {
      if (closed) {
        return false;
      }
      if (writer) {
        const ok = writer.pushQuantum(left, right);
        if (ok) {
          framesPushed += QUANTUM_FRAMES;
        } else {
          droppedFrames += QUANTUM_FRAMES;
        }
        return ok;
      }
      if (left.length < QUANTUM_FRAMES || (channels > 1 && right !== undefined && right.length < QUANTUM_FRAMES)) {
        return false;
      }
      const chans: Float32Array[] = channels === 1 ? [left] : [left, right || left];
      return pushPlanar(chans, QUANTUM_FRAMES) === QUANTUM_FRAMES;
    }

    function setGain(value: number): void {
      if (!closed) {
        node.port.postMessage({ type: "gain", value });
      }
    }

    function setMuted(muted: boolean): void {
      if (!closed) {
        node.port.postMessage({ type: "mute", muted: !!muted });
      }
    }

    function setSpatialParams(params: GoSXSpatialParams): void {
      if (!closed) {
        node.port.postMessage({
          type: "hrtf",
          azimuthRad: params.azimuthRad,
          elevationRad: params.elevationRad,
          occlusion: params.occlusion ?? 0,
          cutoffHz: params.cutoffHz ?? 20000,
          gain: params.gain ?? 1,
        });
      }
    }

    function requestStats(): Promise<GoSXWorkletProcessorStats> {
      if (closed) {
        return Promise.reject(new Error("audio-worklet-bridge: bridge closed"));
      }
      return new Promise<GoSXWorkletProcessorStats>((resolve, reject) => {
        pendingStatsResolvers.push({ resolve, reject });
        node.port.postMessage({ type: "stats" });
      });
    }

    function getStats(): GoSXWorkletBridgeStats {
      return {
        transport,
        channels,
        capacityFrames,
        framesPushed,
        droppedFrames,
        availableFrames: writer ? writer.availableRead() : 0,
        underruns: writer ? writer.underruns() : lastPortUnderruns,
        closed,
      };
    }

    function close(): void {
      if (closed) {
        return;
      }
      closed = true;
      const closedError = new Error("audio-worklet-bridge: bridge closed");
      for (const pending of pendingStatsResolvers.splice(0)) {
        pending.reject(closedError);
      }
      recyclePool.length = 0;
      try {
        node.port.postMessage({ type: "close" });
      } catch (_err) {
        // Ignore already-closed port.
      }
      try {
        node.port.onmessage = null;
        if (typeof node.port.close === "function") {
          node.port.close();
        }
      } catch (_err) {
        // Ignore.
      }
      try {
        node.disconnect();
      } catch (_err) {
        // Ignore.
      }
    }

    return {
      transport,
      processorName,
      node,
      ringBuffer: alloc ? alloc.buffer : null,
      pushQuantum,
      pushPlanar,
      setGain,
      setMuted,
      setSpatialParams,
      requestStats,
      getStats,
      close,
    };
  }

  const api: GoSXAudioWorkletBridgeAPI = {
    QUANTUM_FRAMES,
    DEFAULT_RING_FRAMES,
    DEFAULT_PROCESSOR_NAME,
    RING_MAGIC,
    RING_VERSION,
    RING_HEADER_WORDS,
    isSABSupported,
    createAudioRingBuffer,
    createAudioRingWriter,
    createAudioRingReader,
    generateAudioWorkletProcessorSource,
    createProcessorModuleURL,
    createAudioWorkletBridge,
  };

  const globalRef = globalThis as unknown as { goSXAudioWorklet?: GoSXAudioWorkletBridgeAPI };
  globalRef.goSXAudioWorklet = api;

  if (typeof module !== "undefined" && module && typeof module.exports === "object") {
    module.exports = api;
  }
})();
