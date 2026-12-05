// The sample pool of the WASM audio processor: recordings cross from the page once, every node of one audio
// context reads the same pool, and a reactor receives its recordings in bounded steps before it starts.
// The processor source is the generated game/audio/worklet/processor.js, run in a fake worklet scope.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../game/audio/worklet/processor.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const STEP = 1 << 18;
const backend = {prefix: 'test_', maxFrames: 64, channels: 1, commandBytes: 16, messageBytes: 4, messageCapacity: 8,
  supportedCapabilities: 3, samplePool: true};
type Need = {id: string; rate: number; frames: number; stereo: boolean};
type Message = Record<string, any>;
const key = (n: number) => n.toString(16).padStart(16, '0');
const recording = (frames: number, seed: number, stereo = false) => {
  const pcm = new Float32Array(frames * (stereo ? 2 : 1));
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.fround(((i * 7 + seed) % 1000) / 1000 - .5);
  return pcm;
};
const need = (id: number, pcm: Float32Array, stereo = false): Need => ({id: key(id), rate: 48000, frames: pcm.length / (stereo ? 2 : 1), stereo});

// One audio worklet scope. nodes() makes processors in it, as an AudioWorkletNode would.
function scope({b = backend, growOnAlloc = false} = {}) {
  let Processor: any;
  const reactors: any[] = [];
  const wasm = {Memory: WebAssembly.Memory, instantiate: async () => {
    const memory = new WebAssembly.Memory({initial: 32});
    let bump = 1 << 20;
    const x: any = {
      memory, allocs: [] as any[], inits: 0, refuse: false, copiedAtInit: [] as Float32Array[], _initialize() {},
      test_capabilities() { return 0; },
      test_init() { x.inits++; x.copiedAtInit = x.allocs.map((a: any) => new Float32Array(memory.buffer, a.ptr, a.length).slice()); return 0; },
      test_project_alloc() { return 2048; }, test_out_ptr() { return 4096; }, test_cmd_ptr() { return 1024; },
      test_cmd_cap() { return 8; }, test_msg_ptr() { return 3072; }, test_msg_drain() { return 0; },
      test_cmd_commit() {}, test_render() {},
      test_pcm_alloc(lo: number, hi: number, rate: number, frames: number, stereo: number) {
        const length = frames * (stereo ? 2 : 1), bytes = length * 4;
        if (x.refuse) return 0;
        const ptr = bump;
        bump += bytes;
        while (bump > memory.buffer.byteLength) memory.grow(8);
        if (growOnAlloc) memory.grow(1);
        x.allocs.push({id: (BigInt(hi) << 32n | BigInt(lo)).toString(16).padStart(16, '0'), ptr, length, rate, stereo});
        return ptr;
      },
    };
    reactors.push(x);
    return {exports: x};
  }};
  const context: any = {sampleRate: 48000, performance, WebAssembly: wasm, Uint8Array, Uint32Array, Float32Array,
    ArrayBuffer, DataView, Date, Math, Number, Error, Promise, String,
    AudioWorkletProcessor: class {port: any; constructor() {this.port = context.nextPort;}},
    registerProcessor(name: string, cls: unknown) {assert.equal(name, 'gosx-wasm-audio'); Processor = cls;}};
  vm.runInNewContext(source, context);
  async function node(needs: Need[] = [], {image = true, bk = b} = {}) {
    const messages: Message[] = [];
    const port: any = {onmessage: null, postMessage(m: Message, transfer: Transferable[] = []) { messages.push(structuredClone(m, {transfer})); }, close() {}};
    context.nextPort = port;
    const p = new Processor({processorOptions: {m: {}, backend: bk, i: image ? new ArrayBuffer(8) : undefined,
      info: {tempoMilli: 0, requiredCapabilities: 0, needs}}});
    const send = (data: Message) => port.onmessage({data});
    const render = () => p.process([], [[new Float32Array(128)]]);
    // Render until the node says ready or fails; each render is one audio callback.
    const settle = async (limit = 2000) => {
      let calls = 0;
      for (; calls < limit && !messages.some(m => m.t === 'r' || m.t === 'e'); calls++) { render(); await tick(); }
      return calls;
    };
    return {p, messages, send, render, settle, port};
  }
  // A node that holds no reactor, as the page makes before any score starts.
  async function poolNode() {
    const messages: Message[] = [];
    const port: any = {onmessage: null, postMessage(m: Message, transfer: Transferable[] = []) { messages.push(structuredClone(m, {transfer})); }, close() {}};
    context.nextPort = port;
    const p = new Processor({processorOptions: {pool: true, m: undefined, backend: b, r: 'pool', info: {requiredCapabilities: 0}}});
    return {p, messages, send: (data: Message) => port.onmessage({data})};
  }
  return {node, poolNode, reactors};
}

test('a stored recording is acknowledged once and answers a query', async () => {
  const s = scope(), a = await s.node([], {image: false});
  await a.settle();
  const pcm = recording(1000, 1);
  a.send({t: 's', id: key(1), rate: 48000, frames: 1000, stereo: false, pcm: pcm.buffer.slice(0)});
  a.send({t: 's', id: key(1), rate: 48000, frames: 1000, stereo: false, pcm: recording(1000, 2).buffer});
  assert.deepEqual(a.messages.filter(m => m.t === 'k').map(m => m.id), [key(1), key(1)]);
  a.send({t: 'h', ids: [key(1), key(2)], r: 'q1'});
  const have = a.messages.find(m => m.t === 'h')!;
  assert.deepEqual([have.r, have.have, have.bytes], ['q1', [key(1)], 4000]);
  a.send({t: 'd', ids: [key(1)]});
  a.send({t: 'h', r: 'q2'});
  assert.deepEqual(a.messages.filter(m => m.t === 'h')[1]!.have, []);
});

test('invalid recordings are refused and never stored', async () => {
  const s = scope(), a = await s.node([], {image: false});
  await a.settle();
  const good = {t: 's', id: key(3), rate: 48000, frames: 10, stereo: false, pcm: new ArrayBuffer(40)};
  for (const change of [{id: 'XYZ'}, {id: 'ABCDEF0123456789'}, {rate: 100}, {frames: 0}, {frames: 11}, {stereo: true}, {pcm: new Uint8Array(40)}]) {
    a.send({...good, pcm: new ArrayBuffer(40), ...change});
  }
  assert.equal(a.messages.filter(m => m.t === 'x').length, 7);
  assert.equal(a.messages.filter(m => m.t === 'k').length, 0);
  a.send({...good, pcm: new ArrayBuffer(40)});
  a.send({...good, frames: 5, pcm: new ArrayBuffer(20)});
  assert.match(a.messages.filter(m => m.t === 'x').at(-1)!.e, /other dimensions/);
});

test('two nodes in one scope read one pool, and each reactor gets the bytes', async () => {
  const s = scope(), feeder = await s.node([], {image: false});
  await feeder.settle();
  const horn = recording(5000, 3), snare = recording(1500, 4, true);
  feeder.send({t: 's', id: key(10), rate: 48000, frames: 5000, stereo: false, pcm: horn.buffer.slice(0)});
  feeder.send({t: 's', id: key(11), rate: 48000, frames: 1500, stereo: true, pcm: snare.buffer.slice(0)});
  const needs = [need(10, horn), need(11, snare, true)];
  const one = await s.node(needs), two = await s.node([needs[0]]);
  await one.settle(); await two.settle();
  assert.ok(one.messages.some(m => m.t === 'r'), JSON.stringify(one.messages));
  assert.ok(two.messages.some(m => m.t === 'r'), JSON.stringify(two.messages));
  const [first, second] = [s.reactors[1], s.reactors[2]];
  assert.deepEqual(first.allocs.map((a: any) => [a.id, a.length, a.stereo]), [[key(10), 5000, 0], [key(11), 3000, 1]]);
  assert.deepEqual(first.copiedAtInit[0], horn);
  assert.deepEqual(first.copiedAtInit[1], snare);
  assert.deepEqual(second.copiedAtInit[0], horn);
  assert.equal(first.inits, 1);
});

test('a reactor does not start until its recordings are copied, and a callback copies one step', async () => {
  const s = scope(), a = await s.node([], {image: false});
  await a.settle();
  const frames = Math.ceil(STEP * 2.5 / 4), big = recording(frames, 5);
  a.send({t: 's', id: key(20), rate: 48000, frames, stereo: false, pcm: big.buffer.slice(0)});
  const b = await s.node([need(20, big)]);
  await tick(); await tick();
  const x = s.reactors[1];
  assert.equal(x.allocs.length, 1);
  const view = () => new Uint8Array(x.memory.buffer, x.allocs[0].ptr, big.byteLength);
  const filled = () => view().findLastIndex(v => v !== 0) + 1;
  assert.equal(x.inits, 0);
  b.render(); await tick();
  assert.ok(filled() > 0 && filled() <= STEP, 'first callback copied ' + filled());
  assert.equal(x.inits, 0);
  b.render(); await tick();
  assert.ok(filled() <= 2 * STEP && x.inits === 0, 'second callback copied ' + filled());
  b.render(); await tick(); await tick();
  assert.equal(x.inits, 1);
  assert.deepEqual(x.copiedAtInit[0], big);
});

test('memory that grows while buffers are reserved still receives every recording', async () => {
  const s = scope({growOnAlloc: true}), a = await s.node([], {image: false});
  await a.settle();
  const one = recording(70000, 6), two = recording(900, 7);
  a.send({t: 's', id: key(30), rate: 48000, frames: 70000, stereo: false, pcm: one.buffer.slice(0)});
  a.send({t: 's', id: key(31), rate: 48000, frames: 900, stereo: false, pcm: two.buffer.slice(0)});
  const b = await s.node([need(30, one), need(31, two)]);
  await b.settle();
  assert.ok(b.messages.some(m => m.t === 'r'), JSON.stringify(b.messages));
  assert.deepEqual(s.reactors[1].copiedAtInit, [one, two]);
});

test('an image that names a missing or mismatched recording fails without starting', async () => {
  const s = scope(), a = await s.node([], {image: false});
  await a.settle();
  const pcm = recording(100, 8);
  a.send({t: 's', id: key(40), rate: 48000, frames: 100, stereo: false, pcm: pcm.buffer.slice(0)});
  const missing = await s.node([need(41, pcm)]);
  await missing.settle();
  assert.match(missing.messages.find(m => m.t === 'e')!.e, /sample missing from the pool: 0000000000000029/);
  const wrong = await s.node([{...need(40, pcm), frames: 99}]);
  await wrong.settle();
  assert.match(wrong.messages.find(m => m.t === 'e')!.e, /sample missing/);
  assert.equal(s.reactors.slice(1).every(r => r.inits === 0), true);
});

test('a replacement image with missing samples is refused and the old image keeps playing', async () => {
  const s = scope(), a = await s.node([]);
  await a.settle();
  assert.ok(a.messages.some(m => m.t === 'r'));
  a.send({t: 'i', i: new ArrayBuffer(8), r: 'next', info: {tempoMilli: 0, requiredCapabilities: 0, needs: [need(50, recording(10, 9))]}});
  await tick(); await tick();
  const refused = a.messages.find(m => m.t === 'x')!;
  assert.equal(refused.r, 'next');
  assert.match(refused.e, /sample missing/);
  assert.equal(a.render(), true);
});

test('a backend without a pool refuses an image that needs recordings', async () => {
  const s = scope({b: {...backend, samplePool: false}});
  const a = await s.node([need(60, recording(10, 1))], {bk: {...backend, samplePool: false}});
  await a.settle();
  assert.match(a.messages.find(m => m.t === 'e')!.e, /pool unsupported/);
});

test('the pool refuses what would pass its size limit', async () => {
  const s = scope(), a = await s.node([], {image: false});
  await a.settle();
  const frames = 8 << 20; // 32 MiB of mono float32
  for (let i = 0; i < 6; i++) a.send({t: 's', id: key(70 + i), rate: 48000, frames, stereo: false, pcm: new ArrayBuffer(frames * 4)});
  assert.equal(a.messages.filter(m => m.t === 'k').length, 6);
  a.send({t: 's', id: key(80), rate: 48000, frames, stereo: false, pcm: new ArrayBuffer(frames * 4)});
  assert.match(a.messages.filter(m => m.t === 'x').at(-1)!.e, /pool full/);
});

test('a pool node holds no reactor, fills the scope\'s pool and refuses an image', async () => {
  const s = scope();
  const feeder = await s.node([], {image: false});
  await feeder.settle();
  const pool = await s.poolNode();
  assert.ok(pool.messages.some(m => m.t === 'r'));
  assert.equal(s.reactors.length, 1, 'the pool node instantiated a reactor');
  const pcm = recording(64, 11);
  pool.send({t: 's', id: key(90), rate: 48000, frames: 64, stereo: false, pcm: pcm.buffer.slice(0)});
  assert.deepEqual(pool.messages.filter(m => m.t === 'k').map(m => m.id), [key(90)]);
  pool.send({t: 'i', i: new ArrayBuffer(8), r: 'x1', info: {tempoMilli: 0, requiredCapabilities: 0}});
  assert.match(pool.messages.find(m => m.t === 'x')!.e, /pool node takes no image/);
  // A reactor node of the same scope reads what the pool node stored.
  const reader = await s.node([need(90, pcm)]);
  await reader.settle();
  assert.ok(reader.messages.some(m => m.t === 'r'), JSON.stringify(reader.messages));
  assert.deepEqual(s.reactors[1].copiedAtInit[0], pcm);
});
