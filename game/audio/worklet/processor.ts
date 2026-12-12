"use strict";

interface AudioTransport {
  play: number; stop: number; seek: number; target: number;
  ticksPerBeat: number; ticksPerBar: number;
  seekBarOffset: number; seekTickOffset: number; boundaryTickOffset: number;
  quantizedOpcodes?: number[];
  clock?: 'exports-v1'; seekUnit?: number; barMatch?: {offset: number; value: number};
}
interface AudioBackend {
  prefix?: string; maxFrames: number; channels: number; commandBytes: number;
  messageBytes: number; messageCapacity: number; supportedCapabilities: number;
  sharedBank?: boolean; samplePool?: boolean; faultOpcode?: number; faultArgumentOffset?: number;
  opcodeCapabilities?: { opcode: number; mask: number }[];
  transport?: AudioTransport;
}
interface SampleNeed { id: string; rate: number; frames: number; stereo: boolean; }
interface AudioImageInfo { tempoMilli: number; requiredCapabilities: number; needs?: SampleNeed[]; }
// One recording in the sample pool: planar float32, the left channel and then the right one when stereo.
interface PoolEntry { rate: number; frames: number; stereo: boolean; pcm: Float32Array; }
interface ReactorOptions {
  backend: AudioBackend; m: WebAssembly.Module; i?: ArrayBuffer;
  info: AudioImageInfo; l?: number; r?: string; pool?: boolean; captureOnly?: boolean;
}
type ReactorFunction = (...args: number[]) => number;
type ReactorExportName = 'init' | 'render' | 'out_ptr' | 'cmd_ptr' | 'cmd_cap' |
  'cmd_commit' | 'msg_ptr' | 'msg_drain' | 'msg_fault' | 'capabilities' |
  'project_alloc' | 'pcm_alloc' | 'bank_alloc' | 'bank_install' | 'bank_image_ptr' | 'bank_image_len' |
  'next_bar' | 'tick_frames';
// Required exports are checked in create; bank exports are checked when sharedBank is enabled.
type ReactorExports = Record<Exclude<ReactorExportName, 'msg_fault' | 'capabilities' | 'next_bar' | 'tick_frames'>, ReactorFunction> & {
  memory: WebAssembly.Memory; msg_fault?: ReactorFunction; capabilities?: ReactorFunction;
  next_bar?: ReactorFunction; tick_frames?: ReactorFunction;
};
interface AudioReactor {
  x: ReactorExports; capabilities: number; tempo: number; capacity: number;
  buffer: ArrayBufferLike | null; channels: Float32Array[];
  commands: Uint8Array; messages: Uint8Array;
}
interface BankCopy {
  chunks: [Uint8Array, Uint8Array][];
  offset: number; resolve(): void; reject(error: Error): void;
}
// One preallocated capture transfer slot: its PCM view, header view, the
// packet object and transfer list sent with them. The PCM buffer is
// transferred to the page and the slot's views are rebuilt from the buffer
// the page returns, never in process().
interface CaptureSlot {
  a: Float32Array; v: Uint32Array; t: ArrayBuffer[];
  m: {t: string; id: number; seq: number; header: ArrayBuffer; pcm: ArrayBuffer};
}
// One capture session's cursors: a = live, s = next chunk sequence,
// m = frame cap (0 = unlimited), r = raw frames counted (gaps included),
// p = period, e = next engine frame, g = pending gap, d = discontinuity
// pending, df = device frame just after the last chunk (-1 before the first),
// k = validated count-in clicks, f = free-run (no withheld playback onset).
interface Capture {
  a: boolean; s: number; m: number; r: number; p: number;
  e: number; g: number; d: boolean; df: number;
  k: {frame: number; amplitude: number; pulseFrames: number}[]; f: boolean;
}

// The sample pool belongs to the audio worklet's global scope, so every node of one audio context shares it and
// a recording crosses from the page once, however many scores play it. Entries are never changed after they are
// stored; a reactor copies what its image needs into its own memory before it starts.
const samplePool = new Map<string, PoolEntry>();
let samplePoolBytes = 0;
const SAMPLE_POOL_LIMIT = 192 << 20;
// Bytes copied into a reactor in one render callback. A 20 MiB band then takes 80 callbacks (0.2 s at 128 frames)
// instead of 320 at the 64 KiB step of the oscillator bank. In a Node microbenchmark with a warm cache, a copy of
// this size took 4.5 us at p50 and 14 us at p99; a cold copy in a browser has not been measured.
const SAMPLE_COPY_STEP = 1 << 18;
const SAMPLE_ID = /^[0-9a-f]{16}$/;
// Bar lines a single render slice may catch up past. A clock that keeps
// reporting a boundary at or behind the playhead stops the node instead.
const MAX_BAR_CATCH_UP = 32;
type AudioRequest =
  | { t: 'close' | 'p' }
  | { t: 'b'; bytes: ArrayBuffer }
  | { t: 'c'; bytes: Uint8Array }
  | { t: 'i'; i: ArrayBuffer; info: AudioImageInfo; r?: string }
  | { t: 's'; id: string; rate: number; frames: number; stereo: boolean; pcm: ArrayBuffer }
  | { t: 'h'; ids?: string[]; r?: string }
  | { t: 'd'; ids: string[] }
  | { t: 'input.attach'; v: number; id: number; channels: number; port: MessagePort }
  | { t: 'q'; l: number };

// GoSX WASM audio reactor host. Backend data defines record/transport layouts;
// project formats, instruments and synthesis remain inside the backend.
class WASMAudioProcessor extends AudioWorkletProcessor {
  declare o: ReactorOptions;
  declare b: AudioBackend;
  declare t: AudioTransport | undefined;
  declare active: AudioReactor | null;
  declare previous: AudioReactor | null;
  declare pending: AudioReactor | true | null;
  declare bankCopy: BankCopy | null;
  declare copies: BankCopy[];
  declare bank: ArrayBuffer | null;
  declare closed: boolean;
  declare playing: boolean;
  declare stranded: boolean;
  declare deferredCount: number;
  declare engineSample: number;
  declare anchorSample: number;
  declare anchorTick: number;
  declare nextBarTick: number;
  declare fadeTotal: number;
  declare fadeLeft: number;
  declare callbacks: number;
  declare underruns: number;
  declare lastStart: number;
  declare histogram: Uint32Array;
  declare preciseClock: boolean;
  declare clock: () => number;
  declare durationLimit: number;
  declare latencyMS: number;
  declare gapLimit: number;
  declare messageBuffer: ArrayBuffer;
  declare messageView: Uint8Array;
  declare message: { t: string; bytes: ArrayBuffer; n: number; f: number };
  declare transfer: ArrayBuffer[];
  declare messageReady: boolean;
  declare parked: Uint8Array;
  declare parkedBytes: number;
  declare faultMessage: { t: string; a: number };
  declare exportsClock: boolean;
  declare epoch: number;
  declare pendingRequest: string | undefined;
  declare activeMessage: { t: string; r: string | undefined; tick: number; epoch: number; contextFrame: number };
  declare quantized: Uint8Array;
  declare required: Uint32Array;
  // These views are prepared before the first command/render callback that uses them.
  declare swap: Uint8Array<ArrayBuffer>;
  declare swapView: DataView;
  declare deferred: Uint8Array;
  declare bpm: number;
  declare co: boolean;
  declare cp: MessagePort | null;
  declare ci: number;
  declare cc: number;
  declare cfs: CaptureSlot[];
  declare cs: Capture | null;
  declare ce: {t?: string; id: number; seq?: number; reason?: string; trailingGap?: number; incomplete?: boolean; message?: string};
  declare csq: {[k: number]: CaptureSlot};
  declare cde: number;

  constructor({processorOptions: o}: { processorOptions: ReactorOptions }) {
    super();
    o = o || ({} as ReactorOptions);
    this.co = !o.backend || o.captureOnly === true;
    this.o = o;
    this.b = o.backend || ({} as AudioBackend);
    this.t = this.b.transport;
    this.exportsClock = this.t?.clock === 'exports-v1';
    this.active = this.previous = this.pending = this.bankCopy = null;
    this.copies = [];
    this.bank = null;
    this.closed = this.playing = this.stranded = false;
    this.deferredCount = this.engineSample = this.anchorSample = this.anchorTick = 0;
    this.epoch = 0;
    this.cde = 0;
    this.pendingRequest = undefined;
    this.nextBarTick = this.t?.ticksPerBar || 0;
    this.fadeTotal = Math.max(1, Math.floor(sampleRate / 200));
    this.fadeLeft = 0;
    this.callbacks = this.underruns = this.lastStart = 0;
    this.histogram = new Uint32Array(256);
    this.preciseClock = !!globalThis.performance?.now;
    this.clock = this.preciseClock ? performance.now.bind(performance) : Date.now;
    this.durationLimit = 128000 / sampleRate + (this.preciseClock ? .1 : 1);
    this.latencyMS = o.l || 0;
    this.gapLimit = this.latencyMS + this.durationLimit;
    this.messageBuffer = new ArrayBuffer(this.b.messageBytes * this.b.messageCapacity);
    this.messageView = new Uint8Array(this.messageBuffer);
    this.message = {t: 'm', bytes: this.messageBuffer, n: 0, f: 0};
    this.transfer = [this.messageBuffer];
    this.messageReady = true;
    // While the page holds the buffer one drained batch waits here, so a fault is still seen at once.
    this.parked = new Uint8Array(this.messageBuffer.byteLength);
    this.parkedBytes = 0;
    this.faultMessage = {t: 'f', a: 0};
    this.activeMessage = {t: 'a', r: undefined, tick: 0, epoch: 0, contextFrame: 0};
    this.quantized = new Uint8Array(256);
    this.required = new Uint32Array(256);
    for (const rule of this.b.opcodeCapabilities || []) this.required[rule.opcode] = rule.mask;
    if (this.t) {
      for (const op of this.t!.quantizedOpcodes || []) this.quantized[op] = 1;
      this.swap = new Uint8Array(this.b.commandBytes * 2);
      // Seek precedes play, including for reactors that start with a seek fade.
      this.swap[0] = this.t!.seek;
      this.swap[this.b.commandBytes] = this.t!.play;
      this.swap[1] = this.swap[this.b.commandBytes + 1] = this.t!.target;
      this.swapView = new DataView(this.swap.buffer);
    }
    this.port.onmessage = (event: MessageEvent<AudioRequest>) => {
      if (!this.closed) {
        try { this.receive(event.data); }
        catch (error) { this.fail(error); }
      }
    };
    if (o.pool || this.co) {
      // A pool or capture-only node holds no reactor: the page fills the sample pool through a pool
      // node's port before any score starts, and attaches capture input to a capture-only node's.
      this.post({t: 'r', r: o.r, mem: 0, c: this.preciseClock, p: 0});
      return;
    }
    this.create(o.i, o.info).then(next => {
      if (this.closed) return;
      this.active = next;
      this.bpm = next.tempo;
      this.playing = !this.t;
      this.post({t: 'r', r: o.r, mem: next.x.memory.buffer.byteLength, c: this.preciseClock, p: next.capabilities,
        ...(this.exportsClock ? {clock: 'exports-v1' as const} : {})});
    }, error => this.fail(error));
  }

  post(message: object, transfer?: Transferable[]) { if (!this.closed) this.port.postMessage(message, transfer!); }
  reject(e: string, r?: string) { this.post({t: 'x', e, r}); }
  fail(error: unknown) {
    if (this.closed) return;
    this.post({t: 'e', e: String(error)});
    this.shutdown();
  }
  shutdown() {
    this.closed = true;
    this.playing = false;
    this.active = this.previous = this.pending = null;
    this.pendingRequest = undefined;
    if (this.bankCopy) { this.bankCopy.reject(new Error('audio: processor closed')); this.bankCopy = null; }
    for (const copy of this.copies.splice(0)) copy.reject(new Error('audio: processor closed'));
    this.dt();
    this.port.onmessage = null;
    this.port.close();
  }

  async create(image: ArrayBuffer | undefined, info: AudioImageInfo) {
    this.validateClock();
    const b = this.b;
    if (!info || !Number.isInteger(info.requiredCapabilities) || info.requiredCapabilities < 0 || info.requiredCapabilities > 0xffffffff ||
        (info.requiredCapabilities & ~b.supportedCapabilities) || this.t && !(info.tempoMilli > 0)) {
      throw new Error('audio: invalid image metadata');
    }
    const instance = await WebAssembly.instantiate(this.o.m);
    if (this.closed) throw new Error('audio: processor closed');
    const exports = instance.exports, x = {} as ReactorExports;
    if (typeof exports._initialize !== 'function') throw new Error('audio: reactor initializer missing');
    (exports._initialize as () => void)();
    const prefix = b.prefix || 'gosx_audio_';
    x.memory = exports.memory as WebAssembly.Memory;
    for (const name of ['init', 'render', 'out_ptr', 'cmd_ptr', 'cmd_cap', 'cmd_commit', 'msg_ptr', 'msg_drain', 'msg_fault',
      'capabilities', 'project_alloc', 'pcm_alloc', 'bank_alloc', 'bank_install', 'bank_image_ptr', 'bank_image_len',
      'next_bar', 'tick_frames'] as const) {
      x[name] = exports[prefix + name] as ReactorFunction;
    }
    for (const name of ['init', 'render', 'out_ptr', 'cmd_ptr', 'cmd_cap', 'cmd_commit', 'msg_ptr', 'msg_drain'] as const) {
      if (typeof x[name] !== 'function') throw new Error('audio: missing export ' + prefix + name);
    }
    if (!(x.memory instanceof WebAssembly.Memory)) throw new Error('audio: reactor memory missing');
    if (x.capabilities !== undefined && typeof x.capabilities !== 'function') throw new Error('audio: invalid capabilities export');
    if (x.msg_fault !== undefined && typeof x.msg_fault !== 'function') throw new Error('audio: invalid msg_fault export');
    const capabilities = x.capabilities ? x.capabilities() : 0;
    if (!Number.isInteger(capabilities) || capabilities < 0 || capabilities > 0xffffffff ||
        (capabilities & ~b.supportedCapabilities) || ((capabilities & info.requiredCapabilities) >>> 0) !== info.requiredCapabilities) {
      throw new Error('audio: unsupported reactor capabilities');
    }
    if (b.sharedBank) {
      for (const name of ['bank_alloc', 'bank_install', 'bank_image_ptr', 'bank_image_len'] as const) {
        if (typeof x[name] !== 'function') throw new Error('audio: missing bank export ' + name);
      }
      if (this.bank) {
        const ptr = x.bank_alloc(this.bank.byteLength);
        if (!ptr) throw new Error('audio: bank allocation failed');
        const source = new Uint8Array(this.bank);
        const destination = new Uint8Array(x.memory.buffer, ptr, source.byteLength);
        const chunks: BankCopy["chunks"] = [];
        for (let at = 0; at < source.length; at += 65536) {
          const end = Math.min(at + 65536, source.length);
          chunks.push([source.subarray(at, end), destination.subarray(at, end)]);
        }
        await new Promise<void>((resolve, reject) => { this.bankCopy = {chunks, offset: 0, resolve, reject}; });
        if (this.closed) throw new Error('audio: processor closed');
        if (x.bank_install(sampleRate) !== 0) throw new Error('audio: bank installation failed');
      }
    }
    const needs = info.needs || [];
    if (needs.length) {
      if (!b.samplePool || typeof x.pcm_alloc !== 'function') throw new Error('audio: sample pool unsupported');
      const chunks: BankCopy["chunks"] = [], targets: [number, Uint8Array][] = [];
      // Reserve every buffer first: an allocation may grow memory, which detaches earlier views.
      for (const need of needs) {
        const entry = samplePool.get(need.id);
        if (!entry || entry.rate !== need.rate || entry.frames !== need.frames || entry.stereo !== !!need.stereo) {
          throw new Error('audio: sample missing from the pool: ' + need.id);
        }
        const ptr = x.pcm_alloc(parseInt(need.id.slice(8), 16), parseInt(need.id.slice(0, 8), 16), need.rate, need.frames, need.stereo ? 1 : 0);
        if (!ptr) throw new Error('audio: sample allocation failed: ' + need.id);
        targets.push([ptr, new Uint8Array(entry.pcm.buffer, entry.pcm.byteOffset, entry.pcm.byteLength)]);
      }
      for (const [ptr, source] of targets) {
        const destination = new Uint8Array(x.memory.buffer, ptr, source.byteLength);
        for (let at = 0; at < source.length; at += SAMPLE_COPY_STEP) {
          const end = Math.min(at + SAMPLE_COPY_STEP, source.length);
          chunks.push([source.subarray(at, end), destination.subarray(at, end)]);
        }
      }
      await new Promise<void>((resolve, reject) => { this.copies.push({chunks, offset: 0, resolve, reject}); });
      if (this.closed) throw new Error('audio: processor closed');
    }
    if (image) {
      if (typeof x.project_alloc !== 'function') throw new Error('audio: image upload unsupported');
      const bytes = new Uint8Array(image), ptr = x.project_alloc(bytes.length);
      if (!ptr) throw new Error('audio: image allocation failed');
      new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes);
    }
    if (x.init(sampleRate, b.maxFrames, b.channels) !== 0) throw new Error('audio: reactor initialization failed');
    if (this.exportsClock) {
      for (const name of ['next_bar', 'tick_frames'] as const) {
        if (typeof x[name] !== 'function') throw new Error('audio: missing export ' + prefix + name);
      }
      this.framesBetween(x, 0, this.lineAfter(x, 0));
    }
    if (b.sharedBank && !this.bank) {
      const ptr = x.bank_image_ptr(), length = x.bank_image_len();
      if (!ptr || !length) throw new Error('audio: bank export failed');
      this.bank = new Uint8Array(x.memory.buffer, ptr, length).slice().buffer;
    }
    const capacity = x.cmd_cap();
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 4096) throw new Error('audio: invalid command capacity');
    if (this.t && capacity < 2) throw new Error('audio: incompatible command capacity');
    // A later reactor may hold fewer commands than the first: the deferred
    // queue keeps the first reactor's bound, and promotion revalidates it.
    const next = {x, capabilities, tempo: info.tempoMilli, capacity, buffer: null, channels: new Array(b.channels)} as AudioReactor;
    this.refresh(next);
    if (!this.deferred) this.deferred = new Uint8Array(next.commands.length);
    return next;
  }

  refresh(target: AudioReactor) {
    const buffer = target.x.memory.buffer;
    if (target.buffer === buffer) return;
    const b = this.b;
    target.commands = new Uint8Array(buffer, target.x.cmd_ptr(), target.capacity * b.commandBytes);
    target.messages = new Uint8Array(buffer, target.x.msg_ptr(), b.messageCapacity * b.messageBytes);
    const ptr = target.x.out_ptr();
    for (let c = 0; c < b.channels; c++) target.channels[c] = new Float32Array(buffer, ptr + c * b.maxFrames * 4, b.maxFrames);
    target.buffer = buffer;
  }

  frameNow() {
    return typeof currentFrame === 'number' && Number.isSafeInteger(currentFrame) && currentFrame >= 0 ? currentFrame : 0;
  }

  validateClock() {
    // The page supplies the backend as plain data, so recheck the layout
    // rules here before any field offset or opcode list is used.
    if (!Number.isSafeInteger(this.b.commandBytes) || this.b.commandBytes < 1 || this.b.commandBytes > 1024 ||
        !Number.isSafeInteger(this.b.supportedCapabilities) || this.b.supportedCapabilities < 0 || this.b.supportedCapabilities > 0xffffffff) {
      throw new Error('audio: invalid backend layout');
    }
    for (const rule of this.b.opcodeCapabilities || []) {
      if (!rule || !Number.isSafeInteger(rule.opcode) || rule.opcode < 0 || rule.opcode > 255 ||
          !Number.isSafeInteger(rule.mask) || rule.mask < 1 || rule.mask > 0xffffffff ||
          ((rule.mask & ~this.b.supportedCapabilities) >>> 0) !== 0) {
        throw new Error('audio: invalid opcode capability');
      }
    }
    if (!this.t) return;
    const t = this.t;
    if (t.clock && t.clock !== 'exports-v1') throw new Error('audio: unknown transport clock');
    const byteInt = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 255;
    if (!byteInt(t.play) || !byteInt(t.stop) || !byteInt(t.seek) ||
        t.play === t.stop || t.play === t.seek || t.stop === t.seek ||
        !Number.isSafeInteger(t.ticksPerBeat) || t.ticksPerBeat < 1 || this.b.commandBytes < 2) {
      throw new Error('audio: invalid transport layout');
    }
    const field = (offset: number, width: number) =>
      Number.isSafeInteger(offset) && offset >= 2 && offset + width <= this.b.commandBytes;
    if (!field(t.seekBarOffset, 4) || !field(t.seekTickOffset, 4) || !field(t.boundaryTickOffset, 8)) {
      throw new Error('audio: invalid transport layout');
    }
    const overlap = (a: number, aWidth: number, b: number, bWidth: number) => a < b + bWidth && b < a + aWidth;
    if (overlap(t.seekBarOffset, 4, t.seekTickOffset, 4)) {
      throw new Error('audio: invalid transport layout');
    }
    if (t.quantizedOpcodes !== undefined) {
      if (!Array.isArray(t.quantizedOpcodes)) throw new Error('audio: invalid quantized opcodes');
      const seen = new Uint8Array(256);
      for (const op of t.quantizedOpcodes) {
        if (!byteInt(op) || seen[op] || op === t.play || op === t.stop || op === t.seek) {
          throw new Error('audio: invalid quantized opcodes');
        }
        seen[op] = 1;
      }
    }
    if (this.exportsClock) {
      if (!Number.isSafeInteger(t.seekUnit) || t.seekUnit! < 1 || t.seekUnit! > 0xffffffff || t.ticksPerBar !== 0) {
        throw new Error('audio: invalid transport clock');
      }
      const match = t.barMatch;
      if (match && (!field(match.offset, 4) ||
          !Number.isSafeInteger(match.value) || match.value < 0 || match.value > 0xffffffff ||
          overlap(match.offset, 4, t.boundaryTickOffset, 8))) {
        throw new Error('audio: invalid transport bar match');
      }
    } else if (t.ticksPerBar < 1) {
      throw new Error('audio: invalid transport clock');
    } else if (t.barMatch) {
      throw new Error('audio: invalid transport bar match');
    }
  }

  lineAfter(x: ReactorExports, tick: number) {
    if (!this.t) return tick;
    if (!this.exportsClock) return (Math.floor(tick / this.t.ticksPerBar) + 1) * this.t.ticksPerBar;
    const next = x.next_bar!(tick);
    if (!Number.isSafeInteger(next) || next <= tick) throw new Error('audio: invalid next bar tick');
    return next;
  }

  framesBetween(x: ReactorExports, from: number, to: number) {
    const frames = x.tick_frames!(from, to);
    if (!Number.isSafeInteger(frames) || frames < 0) throw new Error('audio: invalid tick frames');
    return frames;
  }

  barRequest(bytes: Uint8Array, at: number, op: number) {
    if (!this.quantized[op]) return false;
    if (!this.exportsClock || !this.t?.barMatch) return true;
    const offset = at + this.t.barMatch.offset;
    const value = (bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16 | bytes[offset + 3] << 24) >>> 0;
    return value === this.t.barMatch.value >>> 0;
  }

  activate(request: string | undefined, tick: number, contextFrame: number) {
    if (!this.exportsClock) return;
    this.epoch++;
    this.activeMessage.r = request;
    this.activeMessage.tick = tick;
    this.activeMessage.epoch = this.epoch;
    this.activeMessage.contextFrame = contextFrame;
    this.post(this.activeMessage);
  }

  receive(data: AudioRequest) {
    switch (data.t) {
      case 'close': this.shutdown(); break;
      case 'b':
        if (!(data.bytes instanceof ArrayBuffer) || data.bytes.byteLength !== this.b.messageBytes * this.b.messageCapacity) return this.reject('audio: invalid message buffer');
        if (this.messageReady) return this.reject('audio: unexpected message buffer');
        this.messageBuffer = data.bytes;
        this.messageView = new Uint8Array(data.bytes);
        this.message.bytes = this.transfer[0] = data.bytes;
        this.messageReady = true;
        if (this.parkedBytes) { this.deliver(this.parked, this.parkedBytes); this.parkedBytes = 0; }
        break;
      case 'c': this.commit(this.active, data.bytes); break;
      case 'i': {
        if (this.o.pool) return this.reject('audio: a pool node takes no image', data.r);
        if (this.co) return this.reject('audio: a capture-only node takes no image', data.r);
        if (this.pending === true) return this.reject('audio: image load in progress', data.r);
        const staged = this.pending, stagedRequest = this.pendingRequest;
        this.pending = true;
        this.pendingRequest = data.r;
        this.create(data.i, data.info).then(next => {
          if (this.closed) return;
          if (this.playing && this.t) {
            this.pending = next;
            this.post({t: 't', r: data.r});
          } else {
            const promoteError = this.promote(next, false);
            if (promoteError === null) {
              this.post({t: 't', r: data.r});
              this.activate(data.r, 0, this.frameNow());
            } else {
              this.pending = staged;
              this.pendingRequest = stagedRequest;
              if (!this.pending) this.flush();
              this.reject(promoteError, data.r);
            }
          }
        }, error => {
          if (this.closed) return;
          this.pending = staged;
          this.pendingRequest = stagedRequest;
          if (!this.pending) this.flush();
          this.reject(String(error), data.r);
        });
        break;
      }
      case 'p': this.histogram.fill(0); break;
      case 's': this.store(data); break;
      case 'h': {
        const ids = Array.isArray(data.ids) ? data.ids : [...samplePool.keys()];
        this.post({t: 'h', r: data.r, have: ids.filter(id => samplePool.has(id)), bytes: samplePoolBytes});
        break;
      }
      case 'd':
        for (const id of Array.isArray(data.ids) ? data.ids : []) {
          const entry = samplePool.get(id);
          if (entry) { samplePoolBytes -= entry.pcm.byteLength; samplePool.delete(id); }
        }
        break;
      case 'q':
        this.latencyMS = Number.isFinite(data.l) && data.l >= 0 ? data.l : 0;
        this.gapLimit = this.latencyMS + this.durationLimit;
        this.post({t: 'q', f: this.engineSample, u: this.underruns, dl: this.durationLimit, gl: this.gapLimit,
          m: this.active?.x.memory.buffer.byteLength || 0, d: this.histogram.slice()});
        break;
      case 'input.attach': this.at(data); break;
    }
  }

  // A page sends each recording once, as a transferred buffer. The pool keeps the first copy of an ID.
  store(data: Extract<AudioRequest, { t: 's' }>) {
    const {id, rate, frames, stereo, pcm} = data;
    if (typeof id !== 'string' || !SAMPLE_ID.test(id) || !Number.isInteger(rate) || rate < 8000 || rate > 192000 ||
        !Number.isInteger(frames) || frames < 1 || frames > 8 << 20 || !(pcm instanceof ArrayBuffer) ||
        pcm.byteLength !== frames * (stereo ? 2 : 1) * 4) {
      return this.reject('audio: invalid sample', String(id));
    }
    const held = samplePool.get(id);
    if (held) {
      if (held.rate !== rate || held.frames !== frames || held.stereo !== !!stereo) return this.reject('audio: sample id reused with other dimensions', id);
    } else {
      if (samplePoolBytes + pcm.byteLength > SAMPLE_POOL_LIMIT) return this.reject('audio: sample pool full', id);
      samplePool.set(id, {rate, frames, stereo: !!stereo, pcm: new Float32Array(pcm)});
      samplePoolBytes += pcm.byteLength;
    }
    this.post({t: 'k', id});
  }

  putTick(bytes: Uint8Array, at: number, tick: number) {
    for (let j = 0; j < 8; j++) { bytes[at + j] = tick; tick = Math.floor(tick / 256); }
  }

  commit(target: AudioReactor | null, bytes: Uint8Array, start = 0, length = bytes?.byteLength) {
    const error = this.commitChecked(target, bytes, start, length);
    if (error !== null) return this.reject(error);
  }

  // The checked path behind commit(): it returns the refusal instead of
  // posting it, so capture begin can fail its own begin with the same checks
  // the main port batches get, and start nothing.
  commitChecked(target: AudioReactor | null, bytes: Uint8Array, start = 0, length = bytes?.byteLength) {
    const size = this.b.commandBytes;
    if (target) this.refresh(target);
    if (!target || !(bytes instanceof Uint8Array) || !Number.isInteger(length) || length < 0 || length % size ||
        length > target.commands.length || start < 0 || start + length > bytes.byteLength) return 'audio: invalid command batch';
    const count = length / size;
    let queued = 0, seekTick: number | null = null, seekLine = 0, stampLine = this.nextBarTick;
    const stamps = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const at = start + i * size, op = bytes[at], mask = this.required[op];
      if (((target.capabilities & mask) >>> 0) !== mask) return 'audio: unsupported command opcode ' + op;
      if (this.t && target === this.active && op === this.t!.seek) {
        const u32 = (offset: number) => (bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16 | bytes[offset + 3] << 24) >>> 0;
        const bar = u32(at + this.t!.seekBarOffset), within = u32(at + this.t!.seekTickOffset);
        if (this.exportsClock) {
          if (within >= this.t!.seekUnit!) return 'audio: invalid seek tick';
          seekTick = bar * this.t!.seekUnit! + within;
        } else seekTick = bar * this.t!.ticksPerBar + within;
        if (!Number.isSafeInteger(seekTick)) return 'audio: invalid seek tick';
        try { seekLine = this.lineAfter(target.x, seekTick); }
        catch { return 'audio: invalid transport clock'; }
        stampLine = seekLine;
      }
      stamps[i] = stampLine;
      if (this.pending && this.barRequest(bytes, at, op)) queued++;
    }
    if (this.deferredCount + queued > this.deferred.byteLength / size) return 'audio: command queue full';
    let starts = false, stops = false, committed = 0;
    for (let i = 0; i < count; i++) {
      const at = start + i * size, op = bytes[at];
      if (this.t && target === this.active) {
        starts ||= op === this.t!.play;
        stops ||= op === this.t!.stop;
      }
      const launch = this.barRequest(bytes, at, op), queue = launch && this.pending;
      const destination = queue ? this.deferred : target.commands;
      const to = (queue ? this.deferredCount++ : committed++) * size;
      for (let j = 0; j < size; j++) destination[to + j] = bytes[at + j];
      if (launch && !queue) this.putTick(destination, to + this.t!.boundaryTickOffset, stamps[i]);
    }
    if (committed) target.x.cmd_commit(committed);
    if (target === this.active && this.t) {
      if (seekTick !== null) {
        this.anchorSample = this.engineSample;
        this.anchorTick = seekTick;
        this.nextBarTick = seekLine;
        if (this.cs?.a) this.cs.d = true;
        if (starts) { this.previous = null; this.fadeLeft = this.fadeTotal; }
      }
      if (starts) { this.playing = true; this.stranded = false; this.post({t: 's', p: true}); }
      // Starting, seeking or stopping the transport also drops an ended
      // session's leftover lead, so a restart on a still-playing transport
      // (seek and play with no stop between) is not held silent until the
      // old lead would have reached frame zero. A live session keeps its lead.
      if ((starts || seekTick !== null || stops) && this.cs && !this.cs.a && !this.cs.f && this.cs.e < 0) this.cs.e = 0;
      if (stops) {
        this.playing = false;
        // A session that ended during its lead keeps withholding the onset
        // until frame zero, but a transport stop drops that leftover lead,
        // so a later unrelated play is not delayed by it.
        if (this.cs && !this.cs.a && !this.cs.f && this.cs.e < 0) this.cs.e = 0;
        this.post({t: 's', p: false});
        if (this.pending && this.pending !== true) {
          const promoteError = this.promote(this.pending);
          if (promoteError !== null) {
            const request = this.pendingRequest;
            this.pending = null;
            this.pendingRequest = undefined;
            this.flush();
            // The failure belongs to the image load that is waiting, not to
            // this batch, which is already committed.
            this.reject(promoteError, request);
          }
        }
      }
    }
    return null;
  }

  // Deferred launches were checked against the reactor that was active when
  // they queued. The incoming reactor must accept them too, and hold them.
  deferredError(next: AudioReactor) {
    if (!this.deferred || !this.deferredCount) return null;
    const size = this.b.commandBytes;
    if (this.deferredCount > next.capacity) return 'audio: command queue full';
    for (let i = 0; i < this.deferredCount; i++) {
      const op = this.deferred[i * size], mask = this.required[op];
      if (((next.capabilities & mask) >>> 0) !== mask) return 'audio: unsupported command opcode ' + op;
    }
    return null;
  }

  flush() {
    for (let i = 0; i < this.deferredCount; i++) this.commit(this.active, this.deferred, i * this.b.commandBytes, this.b.commandBytes);
    this.deferredCount = 0;
  }
  promote(next: AudioReactor, emitActive = true): string | null {
    let line = 0;
    if (this.t) {
      try {
        line = this.lineAfter(next.x, 0);
        if (this.exportsClock) this.framesBetween(next.x, 0, line);
      } catch { return 'audio: invalid transport clock'; }
    }
    const deferredError = this.deferredError(next);
    if (deferredError) return deferredError;
    const request = this.pendingRequest;
    this.pending = null;
    this.pendingRequest = undefined;
    this.stranded = false;
    this.previous = this.playing ? this.active : null;
    this.fadeLeft = this.previous ? this.fadeTotal : 0;
    this.active = next;
    this.bpm = next.tempo;
    this.engineSample = this.anchorSample = this.anchorTick = 0;
    if (this.cs) { this.cs.d = true; this.cs.e = 0; }
    this.nextBarTick = line;
    if (emitActive) this.activate(request, 0, this.frameNow());
    this.flush();
    return null;
  }
  sampleAtTick(tick: number) {
    if (this.exportsClock) return this.anchorSample + this.framesBetween(this.active!.x, this.anchorTick, tick);
    return this.anchorSample + Math.ceil(Math.max(0, tick - this.anchorTick) * 60000 * sampleRate / (this.bpm * this.t!.ticksPerBeat));
  }
  swapAtBoundary(tick: number, contextFrame: number) {
    if (!this.pending || this.pending === true) {
      this.nextBarTick = this.lineAfter(this.active!.x, tick);
      return true;
    }
    const next = this.pending, request = this.pendingRequest;
    const deferredError = this.deferredError(next);
    if (deferredError) {
      this.pending = null;
      this.pendingRequest = undefined;
      this.nextBarTick = this.lineAfter(this.active!.x, tick);
      this.flush();
      this.reject(deferredError, request);
      return false;
    }
    let line = 0, barWord = 0, tickWord = 0;
    try {
      line = this.lineAfter(next.x, tick);
      if (this.exportsClock) {
        this.framesBetween(next.x, tick, line);
        barWord = Math.floor(tick / this.t!.seekUnit!);
        tickWord = tick % this.t!.seekUnit!;
        if (barWord > 0xffffffff || tickWord > 0xffffffff) throw new Error('audio: invalid seek tick');
      } else {
        barWord = Math.floor(tick / this.t!.ticksPerBar);
        tickWord = tick % this.t!.ticksPerBar;
      }
    } catch {
      this.pending = null;
      this.pendingRequest = undefined;
      this.nextBarTick = this.lineAfter(this.active!.x, tick);
      this.flush();
      this.reject('audio: invalid transport clock', request);
      return false;
    }
    this.pending = null;
    this.pendingRequest = undefined;
    this.refresh(next);
    this.swapView.setUint32(this.t!.seekBarOffset, barWord, true);
    this.swapView.setUint32(this.t!.seekTickOffset, tickWord, true);
    next.commands.set(this.swap);
    next.x.cmd_commit(2);
    this.previous = this.active;
    this.active = next;
    this.bpm = next.tempo;
    this.engineSample = this.anchorSample = 0;
    if (this.cs) { this.cs.d = true; this.cs.e = 0; }
    this.anchorTick = tick;
    this.nextBarTick = line;
    this.fadeLeft = this.fadeTotal;
    this.activate(request, tick, contextFrame);
    for (let i = 0; i < this.deferredCount; i++) {
      const at = i * this.b.commandBytes;
      for (let j = 0; j < this.b.commandBytes; j++) next.commands[at + j] = this.deferred[at + j];
      this.putTick(next.commands, at + this.t!.boundaryTickOffset, this.nextBarTick);
    }
    if (this.deferredCount) next.x.cmd_commit(this.deferredCount);
    this.deferredCount = 0;
    return true;
  }

  deliver(from: Uint8Array, length: number) {
    for (let i = 0; i < length; i++) this.messageView[i] = from[i];
    this.message.n = length;
    this.message.f = this.engineSample;
    this.messageReady = false;
    this.post(this.message, this.transfer);
  }

  // The optional msg_fault export reports a fault without draining: 0 while the reactor is healthy, else 0x10000 | argument.
  poll(target: AudioReactor) {
    if (!target.x.msg_fault) return false;
    const state = target.x.msg_fault();
    if (!Number.isInteger(state) || state && (state < 0x10000 || state > 0x1ffff)) throw new Error('audio: invalid fault state');
    if (!state) return false;
    this.faultMessage.a = state & 0xffff;
    this.post(this.faultMessage);
    this.stranded = true; // playback stops, but the ring still holds what was queued before the fault
    return true;
  }

  drain(target: AudioReactor | null, active: boolean) {
    if (!target) return false;
    // The page holds the buffer and a batch is parked. Later messages stay in the reactor's ring; draining them now would lose them.
    if (active && !this.messageReady && this.parkedBytes) return this.poll(target);
    this.refresh(target);
    const count = target.x.msg_drain(), size = this.b.messageBytes;
    if (!Number.isInteger(count) || count < 0 || count > this.b.messageCapacity) throw new Error('audio: invalid message count');
    let fault = false, argument = 0;
    for (let i = 0; i < count; i++) {
      if (this.b.faultOpcode && target.messages[i * size] === this.b.faultOpcode) {
        fault = true;
        const at = i * size + this.b.faultArgumentOffset!;
        argument = target.messages[at] | target.messages[at + 1] << 8;
      }
    }
    if (active && count && !this.messageReady) {
      const length = this.parkedBytes = count * size;
      for (let i = 0; i < length; i++) this.parked[i] = target.messages[i];
    }
    if (active && this.messageReady && count) this.deliver(target.messages, count * size);
    else if (fault) {
      this.faultMessage.a = argument;
      this.post(this.faultMessage);
    }
    return fault;
  }

  // Capture: input.attach on the main port transfers a dedicated port. The
  // pool (32 slots of 2048 stereo frames), packet objects and transfer lists
  // are allocated there. Each chunk's PCM buffer is transferred to the page
  // and the slot is rebuilt from the buffer the page returns by sequence, so
  // process() allocates neither buffers, views nor packets. A missing backend
  // (or explicit captureOnly) makes this node sound only the validated
  // count-in clicks: capture is its only work, and input is never echoed.

  at(data: Extract<AudioRequest, {t: 'input.attach'}>) {
    const port = data.port as MessagePort;
    if (data.v !== 1 || !port) return;
    this.dt();
    this.ci = data.id; this.cc = data.channels;
    this.cp = port; this.cfs = []; this.csq = {};
    this.ce = {id: data.id};
    for (let i = 0; i < 32; i++) {
      const pcm = new ArrayBuffer(16384), h = new ArrayBuffer(72);
      this.cfs.push({a: new Float32Array(pcm), v: new Uint32Array(h), t: [pcm],
        m: {t: 'chunk', id: this.ci, header: h, pcm}} as CaptureSlot);
    }
    port.onmessage = (event: MessageEvent) => this.cm(event.data); // setting onmessage starts the port
    port.postMessage({t: 'armed', id: this.ci, seq: 0});
  }

  // Teardown posts detach on the port being closed, so the page seals any
  // live session as detached: a new attach and shutdown notify, while a
  // detach the page itself sent does not echo back.
  dt(notify = true) {
    const port = this.cp;
    if (this.cs) { this.cs.a = false; if (!this.playing && this.cs.e < 0) this.cs.e = 0; }
    this.cp = null;
    if (!port) return;
    if (notify) port.postMessage({t: 'detach', id: this.ci, seq: this.cs ? this.cs.s - 1 : 0});
    port.onmessage = null;
    port.close();
  }

  ps(kind: string, seq: number) {
    const e = this.ce;
    e.t = kind; e.seq = seq;
    this.cp!.postMessage(e);
  }

  en(reason: string) {
    const s = this.cs;
    if (!s?.a) return;
    s.a = false;
    if (!this.playing && s.e < 0) s.e = 0;
    const e = this.ce;
    e.reason = reason; e.trailingGap = s.g; e.incomplete = s.g > 0 || s.d;
    this.ps('end', s.s - 1);
  }

  cm(d: any) {
    if (d.id !== this.ci || !this.cp) return;
    if (d.t === 'detach') return this.dt(false);
    if (d.t === 'return') {
      const slot = this.csq[d.seq];
      if (!slot) return;
      delete this.csq[d.seq];
      // The page transferred the chunk PCM back: rebuild the slot's view over
      // that buffer. A return without a usable buffer gets a fresh one, so a
      // lost transfer can shrink nothing here; allocation stays off process().
      let pcm = d.pcm;
      if (!(pcm instanceof ArrayBuffer) && pcm?.buffer !== undefined) pcm = pcm.buffer;
      if (!pcm || typeof pcm.slice !== 'function' || pcm.byteLength !== 16384) pcm = new ArrayBuffer(16384);
      slot.a = new Float32Array(pcm);
      slot.t[0] = slot.m.pcm = pcm;
      this.cfs.push(slot);
      return;
    }
    if (d.t === 'stop') return this.en('stop');
    if (d.t !== 'begin') return;
    const refuse = (message: string) => { this.ce.message = message; this.ps('error', this.cs ? this.cs.s - 1 : 0); };
    if (d.v !== 1 || !Number.isSafeInteger(d.maxFrames) || d.maxFrames < 0 ||
        !Number.isSafeInteger(d.leadFrames) || d.leadFrames < 0) {
      return refuse('audio: capture begin invalid');
    }
    if (d.maxFrames > 0 && d.maxFrames < d.leadFrames) {
      return refuse('audio: capture frame limit below lead frames');
    }
    const clicks = d.clicks ?? [];
    if (!Array.isArray(clicks)) return refuse('audio: capture begin clicks invalid');
    if (clicks.length > 256) return refuse('audio: capture begin has too many clicks');
    let prevEnd = 0;
    for (let i = 0; i < clicks.length; i++) {
      const c = clicks[i];
      if (!Number.isInteger(c?.pulseFrames) || c.pulseFrames < 1 || c.pulseFrames > 2048) {
        return refuse('audio: capture click pulse frames out of range');
      }
      if (typeof c.amplitude !== 'number' || !Number.isFinite(c.amplitude) || c.amplitude === 0 ||
          c.amplitude < -1 || c.amplitude > 1) {
        return refuse('audio: capture click amplitude out of range');
      }
      if (!Number.isSafeInteger(c.frame) || c.frame < -d.leadFrames || c.frame + c.pulseFrames > 0) {
        return refuse('audio: capture click outside preroll');
      }
      if (i > 0 && c.frame < prevEnd) return refuse('audio: capture clicks out of order or overlapping');
      prevEnd = c.frame + c.pulseFrames;
    }
    const wasPlaying = this.playing;
    const commands = d.commands ?? new Uint8Array(0);
    if (!(commands instanceof Uint8Array) || commands.byteLength > 65536) {
      return refuse('audio: capture begin commands invalid');
    }
    if (commands.byteLength) {
      // Start commands apply at the frame capture starts, through the same
      // checked path as main-port batches: a refused batch fails this begin
      // and no session (or playback) starts.
      let error: string | null;
      try { error = this.commitChecked(this.active, commands); }
      catch (e) { error = String(e); }
      if (error !== null) return refuse('audio: capture begin commands refused: ' + error);
    }
    this.cs = {a: true, s: 1, m: d.maxFrames, r: 0, p: 0, e: -d.leadFrames,
      g: 0, d: false, df: -1, k: clicks, f: !!d.freeRun};
    // A non-free-run lead beginning on a running transport cuts the backing
    // for the lead; fade it back in at frame zero instead of stepping.
    if (wasPlaying && this.playing && this.t && !d.freeRun && d.leadFrames > 0) {
      this.previous = null; this.fadeLeft = this.fadeTotal;
    }
    this.ps('started', d.seq);
  }

  // Count-in clicks for one slice: only the part of a pulse overlapping
  // [cursor, cursor + n) reaches the output at offset. Pulses were validated
  // non-overlapping inside the preroll at begin, so nothing sounds at or
  // after frame zero, and input is never echoed.
  clicks(channels: Float32Array[], offset: number, cursor: number, n: number) {
    if (cursor >= 0) return;
    const k = this.cs!.k;
    for (let j = 0; j < k.length; j++) {
      const c = k[j];
      if (c.frame >= cursor + n) break;
      const from = Math.max(c.frame, cursor), to = Math.min(c.frame + c.pulseFrames, cursor + n);
      for (let i = from; i < to; i++)
        for (let ch = 0; ch < channels.length; ch++) channels[ch][offset + i - cursor] += c.amplitude;
    }
  }

  // Capture one render slice (or one whole quantum when not playing). The
  // first slice of a quantum validates it: a changed or
  // oversized period seals the session incomplete, disconnected or
  // malformed input (wrong channel count) counts as gap frames, and input
  // is never echoed to output. Sub-slices split at engine frame 0 and at
  // the caller's frame cap; frames beyond the pool count as gap. The
  // engine stamp is the pre-render cursor: on an epoch change or
  // engine-sample reset (swap, promotion, seek) the next chunk is a
  // discontinuity re-anchored at that cursor, and raw frames including
  // gaps count against the cap.
  sl(inputs: Float32Array[][], at: number, frames: number) {
    const s = this.cs;
    try {
      const ins = inputs?.[0]?.length === this.cc ? inputs[0] : null;
      if (ins) {
        const len = ins[0].length;
        if (len > 2048 || (s.p && len !== s.p)) { s.d = true; this.en('stop'); return; }
        s.p = len;
      }
      let done = 0;
      while (done < frames && s.a) {
        let n = frames - done;
        if (s.m) n = Math.min(n, s.m - s.r);
        if (n <= 0) break;
        if (s.e < 0) n = Math.min(n, -s.e);
        const slot = ins ? this.cfs.pop() : undefined;
        s.r += n; done += n; s.e += n;
        if (!slot) { s.g += n; continue; }
        const src = at + done - n, v = slot.v;
        for (let i = 0; i < n; i++) for (let c = 0; c < this.cc; c++) slot.a[i * this.cc + c] = ins![c][src + i];
        const dev = this.frameNow() + src;
        if (dev < s.df) { this.cde++; s.d = true; } // the device clock went backwards: a new epoch
        s.df = dev + n;
        // Every header word is written: a recycled header carries no stale
        // high words, epochs or reserved word into the next chunk.
        v[0] = s.s; v[1] = Math.floor(s.s / 4294967296);
        v[2] = this.epoch; v[3] = Math.floor(this.epoch / 4294967296);
        v[4] = this.cde; v[5] = Math.floor(this.cde / 4294967296);
        v[6] = s.e - n; v[7] = Math.floor((s.e - n) / 4294967296);
        v[8] = dev; v[9] = Math.floor(dev / 4294967296);
        v[10] = s.g; v[11] = Math.floor(s.g / 4294967296);
        v[12] = sampleRate; v[13] = s.p; v[14] = n; v[15] = this.cc;
        v[16] = (s.g ? 1 : 0) | (s.d ? 2 : 0) | (s.e - n < 0 ? 4 : 0);
        v[17] = 0;
        this.csq[slot.m.seq = s.s++] = slot;
        s.g = 0; s.d = false;
        this.cp!.postMessage(slot.m, slot.t);
      }
      if (s.m && s.r >= s.m) this.en('limit');
    } catch {} // a failed post strands its slot; the session ends by stop/limit
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    const channels = outputs[0];
    if (channels) for (let c = 0; c < channels.length; c++) channels[c].fill(0);
    if (this.closed) return false;
    this.durationLimit = (channels?.[0]?.length || 128) * 1000 / sampleRate + (this.preciseClock ? .1 : 1);
    this.gapLimit = this.latencyMS + this.durationLimit;
    const start = this.clock(), gap = this.lastStart ? start - this.lastStart : 0;
    this.lastStart = start;
    this.callbacks++;
    const measuredPlaying = this.playing;
    try {
      if (this.copies.length) {
        const copy = this.copies[0], chunk = copy.chunks[copy.offset++];
        if (chunk) chunk[1].set(chunk[0]);
        if (copy.offset >= copy.chunks.length) { this.copies.shift(); copy.resolve(); }
      } else if (this.bankCopy) {
        const copy = this.bankCopy, chunk = copy.chunks[copy.offset++];
        // Views are prepared during setup; copying is bounded per block.
        chunk[1].set(chunk[0]);
        if (copy.offset === copy.chunks.length) { this.bankCopy = null; copy.resolve(); }
      }
      if (this.playing && channels) {
        if (channels.length !== this.b.channels) throw new Error('audio: output channel count changed');
        let offset = 0;
        while (offset < channels[0].length) {
          // Preroll of a playing capture: capture the input and sound only
          // the count-in clicks. The reactor is neither rendered nor does
          // engineSample advance, so its first sample lands exactly at
          // capture frame zero, whenever the lead ends inside this quantum.
          // A node without a transport has no onset to align, so a begin
          // there is treated as free-run and never withholds playback here.
          if (this.t && this.cs && !this.cs.f && this.cs.e < 0) {
            const n = Math.min(channels[0].length - offset, -this.cs.e);
            const cursor = this.cs.e;
            if (this.cs.a) {
              const counted = this.cs.r;
              this.sl(inputs, offset, n);
              const done = Math.min(n, this.cs.r - counted);
              if (done > 0) this.clicks(channels, offset, cursor, done);
            }
            this.cs.e = cursor + n;
            offset += n;
            continue;
          }
          let boundary = Infinity;
          if (this.t) {
            boundary = this.sampleAtTick(this.nextBarTick);
            for (let caught = 0; this.engineSample >= boundary;) {
              if (++caught > MAX_BAR_CATCH_UP) throw new Error('audio: transport clock did not progress');
              if (this.pending && this.pending !== true) this.swapAtBoundary(this.nextBarTick, this.frameNow() + offset);
              else this.nextBarTick = this.lineAfter(this.active!.x, this.nextBarTick);
              boundary = this.sampleAtTick(this.nextBarTick);
            }
          }
          const frames = Math.min(this.b.maxFrames, channels[0].length - offset,
            this.pending && this.t ? Math.max(1, boundary - this.engineSample) : Infinity);
          let clickCursor = 0, clickFrames = 0;
          if (this.cs?.a) {
            clickCursor = this.cs.e;
            const counted = this.cs.r;
            this.sl(inputs, offset, frames);
            clickFrames = Math.min(frames, this.cs.r - counted);
          }
          this.active!.x.render(frames);
          this.refresh(this.active!);
          if (this.previous && this.fadeLeft > 0) { this.previous.x.render(frames); this.refresh(this.previous); }
          for (let i = 0; i < frames; i++) {
            const gain = this.fadeLeft > 0 ? (this.fadeTotal - this.fadeLeft + 1) / this.fadeTotal : 1;
            for (let c = 0; c < channels.length; c++) {
              let value = this.active!.channels[c][i];
              if (this.fadeLeft > 0) value = this.previous ? this.previous.channels[c][i] * (1 - gain) + value * gain : value * gain;
              channels[c][offset + i] = value;
            }
            if (this.fadeLeft > 0 && !--this.fadeLeft) this.previous = null;
          }
          // Free-run clicks mix into the playing backing (the copy above
          // assigns, so clicks must come after it); a non-free-run cursor
          // here is at or past frame zero, where clicks() returns at once.
          if (clickFrames > 0) this.clicks(channels, offset, clickCursor, clickFrames);
          this.engineSample += frames;
          offset += frames;
        }
        if (!(this.callbacks & 7)) {
          if (this.previous) this.drain(this.previous, false);
          if (this.drain(this.active, true)) {
            this.playing = false;
            for (let c = 0; c < channels.length; c++) channels[c].fill(0);
          }
        }
      } else if (this.cs?.a) {
        const frames = inputs?.[0]?.[0]?.length || channels?.[0]?.length || 0;
        const cursor = this.cs.e, counted = this.cs.r;
        this.sl(inputs, 0, frames);
        const done = Math.min(frames, this.cs.r - counted);
        if (channels && done > 0) this.clicks(channels, 0, cursor, done);
      } else if (this.stranded && this.messageReady && !(this.callbacks & 7)) {
        // A polled fault stopped playback with messages still in the reactor's ring. Send them, one batch for each
        // buffer the page returns; an empty ring ends it.
        this.drain(this.active, true);
        if (this.messageReady) this.stranded = false;
      }
    } catch (error) {
      if (channels) for (let c = 0; c < channels.length; c++) channels[c].fill(0);
      this.fail(error);
      return false;
    }
    const elapsed = this.clock() - start;
    if (measuredPlaying) {
      this.histogram[Math.min(253, Math.max(0, elapsed * 4 | 0))]++;
      if (elapsed > this.durationLimit) this.histogram[254]++;
      if (gap > this.gapLimit) this.histogram[255]++;
    }
    if (elapsed > this.durationLimit || gap > this.gapLimit) this.underruns++;
    return true;
  }
}
registerProcessor('gosx-wasm-audio', WASMAudioProcessor);
