// Capture input in the worklet (GX-08): the processor attaches a dedicated
// port, streams header+PCM chunks from a bounded pool, and never echoes
// input to its output. The page side here mirrors the Go host: it copies
// each chunk, then returns the slot by sequence.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../game/audio/worklet/processor.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const backend = {prefix: 'test_', maxFrames: 512, channels: 1, commandBytes: 16,
  messageBytes: 4, messageCapacity: 8, supportedCapabilities: 3};
const transport = {play: 1, stop: 2, seek: 3, target: 255, ticksPerBeat: 1, ticksPerBar: 1,
  seekBarOffset: 4, seekTickOffset: 8, boundaryTickOffset: 8};
const ramp = (n, at = 0, step = 1) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = at + i * step; return a; };
const u32 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);
const i64 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigInt64(at, true);
const u64 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(at, true);

async function fixture({captureOnly = false, b = backend, rate = 48000} = {}) {
  const messages = [], reactors = [], commits = [], counts = {ab: 0, f32: 0, dv: 0};
  class CountingArrayBuffer extends ArrayBuffer { constructor(n) { super(n); counts.ab++; } }
  class CountingFloat32 extends Float32Array { constructor(...a) { super(...a); counts.f32++; } }
  class CountingDataView extends DataView { constructor(...a) { super(...a); counts.dv++; } }
  let Processor, closed = false;
  const port = {
    onmessage: null,
    postMessage(message) { messages.push({...message}); },
    close() { closed = true; },
  };
  const wasm = {Memory: WebAssembly.Memory, instantiate: async () => {
    const memory = new WebAssembly.Memory({initial: 1});
    const x = {
      memory, _initialize() {}, test_capabilities() { return 0; },
      test_init(r, frames, channels) { assert.equal(frames, b.maxFrames); assert.equal(channels, b.channels); return 0; },
      test_project_alloc() { return 2048; },
      test_out_ptr() { return 4096; }, test_cmd_ptr() { return 1024; }, test_cmd_cap() { return 8; },
      test_msg_ptr() { return 3072; }, test_msg_drain() { return 0; },
      test_cmd_commit(n) { commits.push(n); return 0; },
      test_render(n) { const out = new Float32Array(memory.buffer, 4096, b.channels * b.maxFrames);
        for (let c = 0; c < b.channels; c++) out.fill(.25, c * b.maxFrames, c * b.maxFrames + n); },
    };
    reactors.push({x});
    return {exports: x};
  }};
  const context = {sampleRate: rate, currentFrame: 0, performance, WebAssembly: wasm,
    Uint8Array, Uint32Array, Float32Array: CountingFloat32, ArrayBuffer: CountingArrayBuffer,
    DataView: CountingDataView, Date, Math, Number, Error, Promise, String,
    AudioWorkletProcessor: class { constructor() { this.port = port; } },
    registerProcessor(name, cls) { assert.equal(name, 'gosx-wasm-audio'); Processor = cls; }};
  vm.runInNewContext(source, context);
  const options = captureOnly ? {captureOnly: true} : {m: {}, backend: b, info: {tempoMilli: 120000, requiredCapabilities: 0}};
  const p = new Processor({processorOptions: options});
  for (let i = 0; i < 10 && !messages.some(m => m.t === 'r' || m.t === 'e'); i++) await tick();
  const send = data => port.onmessage?.({data});
  // One quantum: ins is an array of input channels (or null for disconnected).
  const render = (ins, frames, outChannels = 1) => {
    const outputs = Array.from({length: outChannels}, () => new Float32Array(frames));
    const alive = p.process(ins ? [ins] : [], [outputs]);
    context.currentFrame += frames;
    return {outputs, alive};
  };
  return {p, port, messages, reactors, commits, send, render, context, counts, isClosed: () => closed};
}

function capPortFake() {
  const rec = [];
  const port = {
    onmessage: null, closed: false, starts: 0,
    postMessage(message, transfer = []) {
      // Emulate a transferable: a transferred PCM buffer detaches in the
      // sender and the page holds the live copy it received.
      let livePcm = message.pcm ?? null, detached = false;
      const transferPcm = transfer?.length ? transfer[0] : null;
      if (message.pcm && transfer?.includes(message.pcm)) {
        livePcm = message.pcm.transfer();
        detached = message.pcm.byteLength === 0;
      }
      rec.push({t: message.t, id: message.id, seq: message.seq, reason: message.reason,
        trailingGap: message.trailingGap, incomplete: message.incomplete, message: message.message,
        header: message.header ? new Uint8Array(message.header).slice() : null,
        pcm: livePcm ? new Float32Array(livePcm).slice() : null,
        livePcm, transferPcm, detached, returned: false,
        transfers: transfer ? transfer.length : 0});
    },
    start() { this.starts++; },
    close() { this.closed = true; },
  };
  return {port, rec};
}

function attach(f, cp, id, channels) {
  f.send({t: 'input.attach', v: 1, id, channels, port: cp.port});
}
function begin(cp, {id = 1, seq = 1, lead = 0, maxFrames = 0, freeRun = false, clicks = [], commands = new Uint8Array(0)} = {}) {
  cp.port.onmessage({data: {t: 'begin', v: 1, id, seq, maxFrames, leadFrames: lead, freeRun,
    clicks, commands}});
}
function stop(cp, id = 1) { cp.port.onmessage({data: {t: 'stop', id, seq: 900}}); }
function detach(cp, id = 1) { cp.port.onmessage({data: {t: 'detach', id, seq: 900}}); }
const chunks = cp => cp.rec.filter(m => m.t === 'chunk');
const ends = cp => cp.rec.filter(m => m.t === 'end');
const errors = cp => cp.rec.filter(m => m.t === 'error');
function returnAll(cp, id = 1) {
  for (const c of chunks(cp)) {
    if (c.returned) continue;
    c.returned = true;
    cp.port.onmessage({data: {t: 'return', id, seq: c.seq, pcm: c.livePcm}});
  }
}
function headerOf(c) {
  const v = new DataView(c.header.buffer, c.header.byteOffset, c.header.byteLength);
  return {seq: v.getBigUint64(0, true), engineEpoch: v.getBigUint64(8, true), deviceEpoch: v.getBigUint64(16, true),
    engine: v.getBigInt64(24, true), device: v.getBigUint64(32, true), gap: v.getBigUint64(40, true),
    rate: v.getUint32(48, true), period: v.getUint32(52, true), frames: v.getUint32(56, true),
    channels: v.getUint32(60, true), flags: v.getUint32(64, true), reserved: v.getUint32(68, true)};
}
// Encode one header the way CaptureChunk.MarshalHeader does, independently
// of the processor's own writer (BigInt DataView here, u32 pairs there).
function fixtureHeader({seq, engineEpoch, deviceEpoch, engine, device, gap, rate, period, frames, channels, flags}) {
  const bytes = new Uint8Array(72), v = new DataView(bytes.buffer);
  v.setBigUint64(0, BigInt(seq), true); v.setBigUint64(8, BigInt(engineEpoch), true);
  v.setBigUint64(16, BigInt(deviceEpoch), true); v.setBigInt64(24, BigInt(engine), true);
  v.setBigUint64(32, BigInt(device), true); v.setBigUint64(40, BigInt(gap), true);
  v.setUint32(48, rate, true); v.setUint32(52, period, true); v.setUint32(56, frames, true);
  v.setUint32(60, channels, true); v.setUint32(64, flags, true);
  return bytes;
}

test('mono ramp in rendering mode: stamped slices, header fixture, no echo', async () => {
  const f = await fixture({});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {lead: 256}); // no clicks, and no transport: the begin is free-run, backing renders through the lead
  assert.equal(cp.rec.filter(m => m.t === 'started').length, 1);
  for (let q = 0; q < 3; q++) {
    const {outputs, alive} = f.render([ramp(128, q * 128)], 128);
    assert.equal(alive, true);
    assert.ok(outputs[0].every(v => v === .25),
      'playback is the reactor output, never the input, and a node without a transport is not withheld');
    returnAll(cp);
  }
  const cs = chunks(cp);
  assert.equal(cs.length, 3);
  assert.deepEqual(cs.map(c => Number(u64(c.header, 0))), [1, 2, 3]);
  assert.deepEqual(cs.map(c => Number(i64(c.header, 24))), [-256, -128, 0]);
  assert.deepEqual(cs.map(c => Number(u64(c.header, 32))), [0, 128, 256]);
  assert.deepEqual(cs.map(c => u32(c.header, 64)), [4, 4, 0]); // lead-in, lead-in, onset
  assert.deepEqual([...cs[0].pcm.slice(0, 4)], [0, 1, 2, 3]);
  assert.deepEqual([...cs[2].pcm.slice(0, 3)], [256, 257, 258]);
  assert.equal(cs[0].transfers, 1, 'the PCM buffer is transferred, not cloned');
  assert.equal(cs[0].detached, true, 'transfer detaches the sender buffer');
  const want = fixtureHeader({seq: 1, engineEpoch: 0, deviceEpoch: 0, engine: -256, device: 0, gap: 0,
    rate: 48000, period: 128, frames: 128, channels: 1, flags: 4});
  assert.deepEqual([...cs[0].header], [...want]);
  stop(cp);
  assert.deepEqual(ends(cp).map(e => [e.seq, e.trailingGap, e.incomplete, e.reason]), [[3, 0, false, 'stop']]);
});

test('stereo ramp and silent input on a capture-only node stay silent', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 2);
  begin(cp, {lead: 128});
  const silent = f.render([new Float32Array(128), new Float32Array(128)], 128);
  assert.equal(silent.alive, true);
  assert.ok(silent.outputs[0].every(v => v === 0));
  returnAll(cp);
  const loud = f.render([ramp(128), ramp(128, 1000)], 128);
  assert.ok(loud.outputs[0].every(v => v === 0), 'capture-only output is never the input');
  returnAll(cp);
  const cs = chunks(cp);
  assert.equal(cs.length, 2);
  assert.ok(cs[0].pcm.every(v => v === 0));
  assert.deepEqual([...cs[1].pcm.slice(0, 4)], [0, 1000, 1, 1001]);
  const h = headerOf(cs[1]);
  assert.equal(h.channels, 2); assert.equal(h.period, 128); assert.equal(h.frames, 128);
  assert.equal(h.engine, 0n); assert.equal(h.flags, 0);
  stop(cp);
  assert.equal(ends(cp)[0].seq, 2);
});

test('separate sessions at 64, 128, 256 and an irregular period, then repeated sessions', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  for (const [session, size] of [[1, 64], [2, 128], [3, 256], [4, 100]]) {
    begin(cp, {seq: session * 10});
    for (let q = 0; q < 2; q++) { f.render([ramp(size, q * size)], size); returnAll(cp); }
    stop(cp);
    const cs = chunks(cp).slice(-2);
    assert.deepEqual(cs.map(c => u32(c.header, 52)), [size, size], `period ${size}`);
    assert.deepEqual(cs.map(c => u32(c.header, 56)), [size, size]);
    assert.deepEqual(cs.map(c => Number(u64(c.header, 0))), [1, 2], 'sequence restarts per session');
    const e = ends(cp).at(-1);
    assert.equal(e.seq, 2); assert.equal(e.incomplete, false);
  }
});

test('a mid-session period change and an oversized first period end incomplete', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {});
  f.render([ramp(128)], 128); returnAll(cp);
  f.render([ramp(256)], 256); // period change: sealed, no chunk for this quantum
  f.render([ramp(128)], 128); // session is over: ignored
  assert.equal(chunks(cp).length, 1);
  assert.deepEqual(ends(cp).map(e => [e.seq, e.incomplete]), [[1, true]]);
  begin(cp, {seq: 5});
  f.render([ramp(4096)], 4096); // oversized period (>2048): incomplete with no chunk
  assert.equal(chunks(cp).length, 1);
  assert.deepEqual(ends(cp).at(-1), {...ends(cp).at(-1), seq: 0, incomplete: true});
  assert.equal(ends(cp).at(-1).seq, 0);
});

test('a stalled consumer drops into a gap and playback is uninterrupted', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {});
  for (let q = 0; q < 33; q++) {
    const {alive} = f.render([ramp(128, q * 128)], 128);
    assert.equal(alive, true);
  }
  assert.equal(chunks(cp).length, 32, 'pool holds 32 slots; the 33rd quantum is dropped');
  returnAll(cp);
  f.render([ramp(128, 33 * 128)], 128);
  const cs = chunks(cp);
  assert.equal(cs.length, 33);
  const h = headerOf(cs.at(-1));
  assert.equal(h.gap, 128n); assert.equal(h.flags, 1);
  assert.equal(h.engine, 33n * 128n); assert.equal(h.device, 33n * 128n);
  stop(cp);
  assert.deepEqual([ends(cp).at(-1).seq, ends(cp).at(-1).trailingGap, ends(cp).at(-1).incomplete], [33, 0, false]);
});

test('a cap one frame inside a quantum splits the block and ends at the limit', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {maxFrames: 127});
  f.render([ramp(128)], 128); returnAll(cp);
  f.render([ramp(128)], 128);
  const cs = chunks(cp);
  assert.equal(cs.length, 1);
  assert.equal(u32(cs[0].header, 56), 127);
  assert.deepEqual(ends(cp).map(e => [e.seq, e.reason, e.trailingGap]), [[1, 'limit', 0]]);
});

test('a gap that exhausts the cap ends at the limit during loss', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {maxFrames: 128});
  f.render(null, 128); // disconnected: 128 raw frames, all gap
  f.render([ramp(128)], 128);
  assert.equal(chunks(cp).length, 0);
  assert.deepEqual(ends(cp).map(e => [e.seq, e.reason, e.trailingGap, e.incomplete]), [[0, 'limit', 128, true]]);
});

test('stop flushes a trailing gap; malformed input counts as gap, never emitted', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {});
  f.render([ramp(128)], 128); returnAll(cp);
  f.render([ramp(128), ramp(128)], 128); // two channels against a mono attach: malformed
  f.render([ramp(128, 256)], 128); returnAll(cp);
  const cs = chunks(cp);
  assert.equal(cs.length, 2, 'the NaN quantum is a gap, not a chunk');
  const h = headerOf(cs[1]);
  assert.equal(h.gap, 128n); assert.equal(h.flags, 1);
  assert.equal(h.engine, 256n); assert.equal(h.device, 256n);
  assert.deepEqual([...cs[1].pcm.slice(0, 2)], [256, 257]);
  f.render(null, 128); // disconnected tail
  stop(cp);
  assert.deepEqual(ends(cp).map(e => [e.seq, e.trailingGap, e.incomplete]), [[2, 128, true]]);
});

test('preroll before play splits at playback onset; a seek flags discontinuity', async () => {
  const b = {...backend, transport};
  const f = await fixture({b});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {lead: 192});
  f.render([ramp(128)], 128); returnAll(cp); // preroll while stopped: engine -192..-65
  const play = new Uint8Array(16); play[0] = transport.play;
  f.send({t: 'c', bytes: play});
  const split = f.render([ramp(128, 128)], 128); returnAll(cp); // playing: splits at engine 0
  assert.ok(split.outputs[0].slice(0, 64).every(v => v === 0), 'lead frames of the onset quantum stay silent');
  assert.ok(split.outputs[0].slice(64).every(v => v === .25), 'first backing sample is exactly at frame zero');
  const cs = chunks(cp);
  assert.deepEqual(cs.map(c => Number(i64(c.header, 24))), [-192, -64, 0]);
  assert.deepEqual(cs.map(c => u32(c.header, 56)), [128, 64, 64]);
  assert.deepEqual(cs.map(c => u32(c.header, 64)), [4, 4, 0]);
  const seek = new Uint8Array(16); seek[0] = transport.seek;
  new DataView(seek.buffer).setUint32(4, 2, true);
  f.send({t: 'c', bytes: seek});
  f.render([ramp(128, 256)], 128); returnAll(cp);
  const after = headerOf(chunks(cp).at(-1));
  assert.ok(after.flags & 2, 'seek chunk is flagged discontinuity');
  stop(cp);
});

test('no new buffers or views are allocated during process', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 2);
  begin(cp, {});
  f.render([ramp(128), ramp(128)], 128); returnAll(cp); // warm-up: slot recycled at return
  f.counts.ab = f.counts.f32 = f.counts.dv = 0;
  for (let q = 0; q < 3; q++) {
    f.render([ramp(128), ramp(128)], 128);
    assert.deepEqual({...f.counts}, {ab: 0, f32: 0, dv: 0}, 'process allocated a buffer or view');
    returnAll(cp);
    f.counts.ab = f.counts.f32 = f.counts.dv = 0;
  }
  stop(cp);
});

test('detach, stale ids and re-attach: a fresh port starts a fresh session', async () => {
  const f = await fixture({captureOnly: true});
  const a = capPortFake(); attach(f, a, 1, 1);
  begin(a, {});
  f.render([ramp(128)], 128); returnAll(a);
  detach(a, 1);
  assert.equal(a.port.closed, true);
  f.render([ramp(128)], 128);
  assert.equal(chunks(a).length, 1, 'no capture after detach');
  // A begin for the old id on the new port is ignored; the live id works.
  const b = capPortFake(); attach(f, b, 2, 1);
  begin(b, {id: 1, seq: 7});
  assert.equal(b.rec.filter(m => m.t === 'started').length, 0);
  begin(b, {id: 2, seq: 8});
  assert.equal(b.rec.filter(m => m.t === 'started').length, 1);
  f.render([ramp(128, 500)], 128); returnAll(b, 2);
  assert.equal(chunks(b).length, 1);
  assert.equal(Number(u64(chunks(b)[0].header, 0)), 1);
  // Returning a slot twice must not free it twice.
  const before = chunks(b).length;
  b.port.onmessage({data: {t: 'return', id: 2, seq: 1}});
  b.port.onmessage({data: {t: 'return', id: 2, seq: 1}});
  f.render([ramp(128, 628)], 128);
  assert.equal(chunks(b).length, before + 1);
  stop(b, 2);
});

test('close detaches the capture port and stops rendering', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {});
  f.render([ramp(128)], 128); returnAll(cp);
  f.send({t: 'close'});
  assert.equal(f.isClosed(), true);
  assert.equal(cp.port.closed, true);
  assert.deepEqual(cp.rec.filter(m => m.t === 'detach').map(m => m.id), [1], 'close posts detach before closing the port');
  const alive = f.render([ramp(128)], 128).alive;
  assert.equal(alive, false);
  assert.equal(chunks(cp).length, 1);
});

test('an invalid begin is refused with an error and starts nothing', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  cp.port.onmessage({data: {t: 'begin', v: 1, id: 1, seq: 1, maxFrames: -1, leadFrames: 0,
    freeRun: false, clicks: [], commands: new Uint8Array(0)}});
  const errs = cp.rec.filter(m => m.t === 'error');
  assert.equal(errs.length, 1);
  f.render([ramp(128)], 128);
  assert.equal(chunks(cp).length, 0);
});

test('chunk PCM is transferred and the returned buffer is the recycled slot', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {});
  f.render([ramp(128)], 128);
  const first = chunks(cp)[0];
  assert.equal(first.transfers, 1);
  assert.equal(first.detached, true, 'the sender buffer was detached by the transfer');
  assert.equal(first.transferPcm.byteLength, 0, 'the processor slot buffer really detached');
  returnAll(cp); // hands the live transferred buffer back
  f.render([ramp(128, 128)], 128);
  const second = chunks(cp)[1];
  assert.equal(second.transferPcm, first.livePcm, 'the returned buffer is reused, not a fresh allocation');
  assert.equal(second.detached, true);
  assert.deepEqual([...second.pcm.slice(0, 3)], [128, 129, 130]);
  stop(cp);
});

test('attach posts armed and a new attach posts detach on the old port', async () => {
  const f = await fixture({captureOnly: true});
  const a = capPortFake(); attach(f, a, 1, 1);
  assert.deepEqual(a.rec.filter(m => m.t === 'armed').map(m => m.id), [1]);
  const b = capPortFake(); attach(f, b, 2, 1);
  assert.deepEqual(a.rec.filter(m => m.t === 'detach').map(m => m.id), [1]);
  assert.equal(a.port.closed, true);
  assert.deepEqual(b.rec.filter(m => m.t === 'armed').map(m => m.id), [2]);
  f.send({t: 'close'});
  assert.deepEqual(b.rec.filter(m => m.t === 'detach').map(m => m.id), [2]);
  assert.equal(b.port.closed, true);
});

test('begin commands go through the checked path and start playback', async () => {
  const b = {...backend, transport};
  const f = await fixture({b});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {commands: play});
  assert.equal(cp.rec.filter(m => m.t === 'started').length, 1);
  assert.deepEqual(f.commits, [1], 'the batch was committed to the reactor once');
  assert.ok(f.messages.some(m => m.t === 's' && m.p === true), 'play took effect at the capture start');
  const {outputs} = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(outputs[0].every(v => v === .25), 'playback renders the reactor, never the input');
  assert.equal(chunks(cp).length, 1);
  stop(cp);
});

test('a begin batch the reactor refuses fails the begin and starts nothing', async () => {
  const b = {...backend, transport};
  const f = await fixture({b});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  // Nine 16-byte records against a capacity-eight reactor: invalid batch.
  begin(cp, {commands: new Uint8Array(16 * 9)});
  assert.equal(cp.rec.filter(m => m.t === 'started').length, 0);
  assert.deepEqual(errors(cp).map(m => m.message), ['audio: capture begin commands refused: audio: invalid command batch']);
  assert.deepEqual(f.commits, []);
  const {outputs} = f.render([ramp(128)], 128);
  assert.equal(chunks(cp).length, 0);
  assert.ok(outputs[0].every(v => v === 0), 'nothing started playing');
  // A capture-only node has no reactor to take a batch either.
  const g = await fixture({captureOnly: true});
  const gp = capPortFake(); attach(g, gp, 1, 1);
  const play = new Uint8Array(16); play[0] = 1;
  begin(gp, {commands: play});
  assert.equal(gp.rec.filter(m => m.t === 'started').length, 0);
  assert.equal(errors(gp).length, 1);
});

test('clicks are validated in the processor and refused by name', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const click = (frame, pulseFrames = 16, amplitude = .5) => ({frame, amplitude, pulseFrames});
  const refused = (opts, message) => {
    const before = errors(cp).length;
    begin(cp, opts);
    assert.equal(errors(cp).length, before + 1, message);
    assert.equal(errors(cp).at(-1).message, message);
    assert.equal(cp.rec.filter(m => m.t === 'started').length, 0);
  };
  refused({lead: 128, clicks: [click(-32), click(-128)]}, 'audio: capture clicks out of order or overlapping');
  refused({lead: 128, clicks: [click(-128, 32), click(-112)]}, 'audio: capture clicks out of order or overlapping');
  refused({lead: 128, clicks: [click(-129)]}, 'audio: capture click outside preroll');
  refused({lead: 128, clicks: [click(-8)]}, 'audio: capture click outside preroll');
  refused({lead: 128, clicks: [click(-128, 0)]}, 'audio: capture click pulse frames out of range');
  refused({lead: 128, clicks: [click(-128, 16, 0)]}, 'audio: capture click amplitude out of range');
  refused({lead: 4096, clicks: Array.from({length: 257}, (_, i) => click(-4096 + i * 16))},
    'audio: capture begin has too many clicks');
  f.render([ramp(128)], 128);
  assert.equal(chunks(cp).length, 0, 'no refused begin started a session');
  // Adjacent clicks (the next starts where the previous ends) are accepted.
  begin(cp, {lead: 128, clicks: [click(-128, 32), click(-96)]});
  assert.equal(cp.rec.filter(m => m.t === 'started').length, 1);
  const clicked = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(clicked.outputs[0].slice(0, 48).every(v => v === .5), 'both pulses sound on a stopped capture-only node');
  assert.ok(clicked.outputs[0].slice(48).every(v => v === 0), 'silence between the last click and onset');
  assert.equal(chunks(cp).length, 1);
  stop(cp);
});

test('header carries device epoch, sequence high word and a zero reserved word', async () => {
  const f = await fixture({captureOnly: true});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  begin(cp, {});
  f.render([ramp(128)], 128); returnAll(cp);
  const h0 = headerOf(chunks(cp)[0]);
  assert.equal(h0.seq, 1n); assert.equal(h0.deviceEpoch, 0n); assert.equal(h0.engineEpoch, 0n);
  const raw = new DataView(chunks(cp)[0].header.buffer, chunks(cp)[0].header.byteOffset, chunks(cp)[0].header.byteLength);
  assert.equal(raw.getUint32(4, true), 0, 'sequence high word');
  assert.equal(raw.getUint32(12, true), 0, 'engine epoch high word');
  assert.equal(raw.getUint32(20, true), 0, 'device epoch high word');
  assert.equal(raw.getUint32(68, true), 0, 'reserved word');
  // A device clock that goes backwards starts a new device epoch, flagged.
  f.context.currentFrame = 0;
  f.render([ramp(128, 128)], 128); returnAll(cp);
  const h1 = headerOf(chunks(cp)[1]);
  assert.equal(h1.deviceEpoch, 1n);
  assert.equal(h1.device, 0n);
  assert.ok(h1.flags & 2, 'device epoch change is a discontinuity');
  stop(cp);
});

function assertFrames(actual, want, label) {
  assert.equal(actual.length, want.length, label + ': length');
  for (let i = 0; i < want.length; i++) assert.equal(actual[i], want[i], `${label}: frame ${i}`);
}

test('leads 0, 1, 127, 128 and 129: clicks only before onset, first backing sample exactly at the lead', async () => {
  for (const lead of [0, 1, 127, 128, 129]) {
    const f = await fixture({b: {...backend, transport}});
    const cp = capPortFake(); attach(f, cp, 1, 1);
    const clicks = [];
    if (lead === 1) clicks.push({frame: -1, amplitude: -.5, pulseFrames: 1});
    if (lead > 1) {
      clicks.push({frame: -lead, amplitude: -.5, pulseFrames: 2});
      clicks.push({frame: -1, amplitude: .75, pulseFrames: 1}); // impulse one frame before onset
    }
    const play = new Uint8Array(16); play[0] = transport.play;
    begin(cp, {lead, clicks, commands: play}); // begin and its play are consumed atomically
    assert.equal(cp.rec.filter(m => m.t === 'started').length, 1, `lead ${lead} started`);
    const quanta = Math.ceil((lead + 300) / 128), total = quanta * 128, outs = [];
    for (let q = 0; q < quanta; q++) {
      const {outputs} = f.render([ramp(128, q * 128)], 128);
      outs.push(...outputs[0]);
      returnAll(cp);
    }
    const want = new Float32Array(total);
    for (const c of clicks) for (let i = 0; i < c.pulseFrames; i++) want[c.frame + lead + i] = c.amplitude;
    want.fill(.25, lead);
    assertFrames(outs, want, `lead ${lead} output`);
    assert.ok(outs.every(v => v === 0 || v === -.5 || v === .75 || v === .25), `lead ${lead}: no input echo`);
    const cs = chunks(cp), hs = cs.map(headerOf);
    assert.equal(hs.reduce((n, h) => n + h.frames, 0), total, `lead ${lead}: exact frame count`);
    assert.equal(hs[0].engine, BigInt(-lead), `lead ${lead}: first stamp is -remaining`);
    let device = 0n;
    for (const h of hs) {
      assert.equal(h.device, device, `lead ${lead}: device time consecutive, never backwards`);
      device += BigInt(h.frames);
      assert.ok(!(h.engine < 0n && h.engine + BigInt(h.frames) > 0n), `lead ${lead}: no packet spans the onset`);
      if (h.engine < 0n) assert.ok(h.flags & 4, `lead ${lead}: preroll flagged`);
    }
    assert.ok(hs.some(h => h.engine === 0n), `lead ${lead}: an onset chunk starts at frame zero`);
    const pcm = cs.flatMap(c => [...c.pcm.slice(0, u32(c.header, 56))]); // mono: frames only, not the whole slot
    assert.deepEqual(pcm, [...ramp(total)], `lead ${lead}: captured impulses at lead-1/lead/lead+1 are the input`);
    stop(cp);
    assert.deepEqual(ends(cp).map(e => [e.seq, e.trailingGap, e.incomplete, e.reason]),
      [[cs.length, 0, false, 'stop']], `lead ${lead}: exact final count`);
  }
});

test('a full 3/4 bar of preroll sounds only its clicks before frame zero', async () => {
  const lead = 72000; // 3 beats at 120 BPM and 48 kHz: 3 * 24000 frames
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const clicks = [
    {frame: -72000, amplitude: .5, pulseFrames: 16},
    {frame: -48000, amplitude: -.25, pulseFrames: 16},
    {frame: -24000, amplitude: .75, pulseFrames: 16},
    {frame: -16, amplitude: -.75, pulseFrames: 16}, // ends exactly at onset
  ];
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead, clicks, commands: play});
  const quanta = Math.ceil((lead + 64) / 128), total = quanta * 128, outs = [];
  for (let q = 0; q < quanta; q++) {
    const {outputs} = f.render([ramp(128, q * 128)], 128);
    outs.push(...outputs[0]);
    returnAll(cp);
  }
  const want = new Float32Array(total);
  for (const c of clicks) for (let i = 0; i < c.pulseFrames; i++) want[c.frame + lead + i] = c.amplitude;
  want.fill(.25, lead);
  assertFrames(outs, want, '3/4 bar preroll output');
  const hs = chunks(cp).map(headerOf);
  assert.equal(hs.reduce((n, h) => n + h.frames, 0), total);
  const leadLast = hs.find(h => h.engine === -64n), onset = hs.find(h => h.engine === 0n);
  assert.deepEqual([leadLast.frames, leadLast.flags], [64, 4], 'last preroll chunk ends at onset');
  assert.deepEqual([onset.frames, onset.flags], [64, 0], 'onset chunk starts at frame zero');
  stop(cp);
  assert.equal(ends(cp).at(-1).seq, hs.length);
});

test('a seek and a pause during the lead: exactly one discontinuity, clicks stay in the lead', async () => {
  // The seek and the pause/resume both land inside the 384-frame lead:
  // quantum 1 leads, the seek flags quantum 2, the stop pauses quantum 3
  // (still leading, still capturing, its click at -16 sounds), and play
  // resumes exactly at frame zero in quantum 4.
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const clicks = [{frame: -384, amplitude: .5, pulseFrames: 16}, {frame: -256, amplitude: -.5, pulseFrames: 16},
    {frame: -16, amplitude: -.5, pulseFrames: 16}];
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 384, clicks, commands: play});
  const first = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(first.outputs[0].slice(0, 16).every(v => v === .5));
  assert.ok(first.outputs[0].slice(16).every(v => v === 0), 'no backing in the first lead quantum');
  const seek = new Uint8Array(16); seek[0] = transport.seek;
  new DataView(seek.buffer).setUint32(4, 2, true);
  f.send({t: 'c', bytes: seek});
  const second = f.render([ramp(128, 128)], 128); returnAll(cp);
  assert.ok(second.outputs[0].slice(0, 16).every(v => v === -.5), 'second click sounds after the seek, still in the lead');
  assert.ok(second.outputs[0].slice(16).every(v => v === 0), 'no backing in the second lead quantum');
  // Pause inside the lead: the count-in keeps running, captures and clicks on.
  const stopCmd = new Uint8Array(16); stopCmd[0] = transport.stop;
  f.send({t: 'c', bytes: stopCmd});
  const paused = f.render([ramp(128, 256)], 128); returnAll(cp);
  assert.ok(paused.outputs[0].slice(0, 112).every(v => v === 0), 'paused lead quantum has no backing');
  assert.ok(paused.outputs[0].slice(112).every(v => v === -.5), 'click ending at onset sounds while paused');
  // Resume: the backing lands exactly at frame zero, the pause adds no flag.
  f.send({t: 'c', bytes: play});
  const onset = f.render([ramp(128, 384)], 128); returnAll(cp);
  assert.ok(onset.outputs[0].every(v => v === .25), 'backing starts exactly at frame zero after the resume');
  const resumed = f.render([ramp(128, 512)], 128); returnAll(cp);
  assert.ok(resumed.outputs[0].every(v => v === .25), 'play keeps rendering past the onset');
  const all = chunks(cp).map(headerOf);
  assert.deepEqual(all.map(h => [Number(h.engine), h.frames, h.flags]),
    [[-384, 128, 4], [-256, 128, 6], [-128, 128, 4], [0, 128, 0], [128, 128, 0]]);
  assert.equal(all.filter(h => h.flags & 2).length, 1, 'exactly one discontinuity, for the seek; pause and resume add none');
  stop(cp); // stop in the middle of the session seals exact final counts
  assert.deepEqual(ends(cp).map(e => [e.seq, e.trailingGap, e.incomplete]), [[5, 0, false]]);
});

test('a promotion during the lead re-anchors at frame zero with one discontinuity', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 256, clicks: [{frame: -256, amplitude: .5, pulseFrames: 16}], commands: play});
  const first = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(first.outputs[0].every(v => v === 0 || v === .5), 'only the click before promotion');
  f.send({t: 'i', i: new Uint8Array([75]).buffer, info: {tempoMilli: 120000, requiredCapabilities: 0}, r: 'next'});
  for (let i = 0; i < 20 && !(f.p.pending && f.p.pending !== true); i++) await tick();
  assert.ok(f.p.pending && f.p.pending !== true, 'replacement staged while playing');
  const stopCmd = new Uint8Array(16); stopCmd[0] = transport.stop;
  f.send({t: 'c', bytes: stopCmd}); // a stop promotes the staged image at once
  f.render([ramp(128, 128)], 128); returnAll(cp);
  f.render([ramp(128, 256)], 128); returnAll(cp);
  const hs = chunks(cp).map(headerOf);
  assert.deepEqual(hs.map(h => [Number(h.engine), h.frames]), [[-256, 128], [0, 128], [128, 128]]);
  assert.equal(hs.filter(h => h.flags & 2).length, 1, 'exactly one discontinuity for the promotion');
  assert.ok(hs[1].flags & 2, 'the re-anchored chunk carries it');
  stop(cp);
  assert.deepEqual(ends(cp).map(e => [e.seq, e.trailingGap, e.incomplete]), [[3, 0, false]]);
});

test('a stalled bank copy still advances during the lead, without rendering the reactor', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 128, clicks: [{frame: -128, amplitude: .5, pulseFrames: 16}], commands: play});
  const srcs = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];
  const dsts = [new Uint8Array(3), new Uint8Array(3)];
  let resolved = false;
  f.p.bankCopy = {chunks: [[srcs[0], dsts[0]], [srcs[1], dsts[1]]], offset: 0,
    resolve() { resolved = true; }, reject() { assert.fail('bank copy rejected'); }};
  const leadQ = f.render([ramp(128)], 128); returnAll(cp);
  assert.deepEqual([...dsts[0]], [1, 2, 3], 'one bank chunk copied during the lead quantum');
  assert.equal(resolved, false, 'the copy is stalled, not finished');
  assert.ok(leadQ.outputs[0].slice(0, 16).every(v => v === .5));
  assert.ok(leadQ.outputs[0].slice(16).every(v => v === 0), 'no backing while the bank copy stalls');
  const onsetQ = f.render([ramp(128, 128)], 128); returnAll(cp);
  assert.equal(resolved, true, 'the second quantum finishes the copy');
  assert.deepEqual([...dsts[1]], [4, 5, 6]);
  assert.ok(onsetQ.outputs[0].every(v => v === .25), 'backing from frame zero on');
  stop(cp);
});

test('lead frames count toward the caller limit', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 128, maxFrames: 192, commands: play});
  f.render([ramp(128)], 128); returnAll(cp);
  const second = f.render([ramp(128, 128)], 128); returnAll(cp);
  assert.ok(second.outputs[0].slice(0, 64).every(v => v === .25), 'onset renders after the lead');
  const cs = chunks(cp);
  assert.equal(cs.reduce((n, c) => n + u32(c.header, 56), 0), 192, '128 lead + 64 played frames');
  assert.deepEqual(ends(cp).map(e => [e.seq, e.reason, e.trailingGap]), [[2, 'limit', 0]]);
  f.render([ramp(128, 256)], 128);
  assert.equal(chunks(cp).length, 2, 'nothing captured past the limit');
});

test('free-run does not withhold the reactor, but a stopped free-run still sounds its clicks', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 128, freeRun: true, clicks: [{frame: -128, amplitude: .9, pulseFrames: 16}], commands: play});
  const r = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(r.outputs[0].slice(0, 16).every(v => Math.abs(v - 1.15) < 1e-6),
    'free-run click mixes into the playing backing');
  assert.ok(r.outputs[0].slice(16).every(v => v === .25), 'free-run renders through the lead region');
  assert.deepEqual(chunks(cp).map(c => Number(i64(c.header, 24))), [-128], 'session frames still stamp the lead');
  stop(cp);
  const g = await fixture({captureOnly: true});
  const gp = capPortFake(); attach(g, gp, 1, 1);
  begin(gp, {lead: 128, freeRun: true, clicks: [{frame: -128, amplitude: .5, pulseFrames: 16}]});
  const s = g.render([ramp(128)], 128); returnAll(gp);
  assert.ok(s.outputs[0].slice(0, 16).every(v => v === .5), 'stopped free-run clicks sound');
  assert.ok(s.outputs[0].slice(16).every(v => v === 0));
  stop(gp);
});

test('a session ending during the lead holds the onset silent until the transport stops', async () => {
  for (const endIt of [stop, detach]) {
    const f = await fixture({b: {...backend, transport}});
    const cp = capPortFake(); attach(f, cp, 1, 1);
    const clicks = [{frame: -512, amplitude: .5, pulseFrames: 16}, {frame: -256, amplitude: .75, pulseFrames: 16}];
    const play = new Uint8Array(16); play[0] = transport.play;
    begin(cp, {lead: 512, clicks, commands: play});
    const first = f.render([ramp(128)], 128); returnAll(cp);
    assert.ok(first.outputs[0].slice(0, 16).every(v => v === .5), 'first click sounds while live');
    assert.ok(first.outputs[0].slice(16).every(v => v === 0));
    endIt(cp); // the session ends at cursor -384, the transport is still playing
    const held = f.render([ramp(128, 128)], 128); returnAll(cp);
    assert.ok(held.outputs[0].every(v => v === 0), 'no backing and no click after the session ended');
    const stopCmd = new Uint8Array(16); stopCmd[0] = transport.stop;
    f.send({t: 'c', bytes: stopCmd}); // the transport stop drops the leftover lead
    const stopped = f.render([ramp(128, 256)], 128); returnAll(cp);
    assert.ok(stopped.outputs[0].every(v => v === 0), 'silent once the transport stopped');
    f.send({t: 'c', bytes: play});
    const resumed = f.render([ramp(128, 384)], 128); returnAll(cp);
    assert.ok(resumed.outputs[0].every(v => v === .25), 'a later play is not delayed by the leftover lead');
    assert.equal(chunks(cp).length, 1, 'nothing is captured after the session ended');
  }
});

test('a session ending while stopped leaves no lead behind for a later play', async () => {
  for (const endIt of [stop, detach]) {
    const f = await fixture({b: {...backend, transport}});
    const cp = capPortFake(); attach(f, cp, 1, 1);
    begin(cp, {lead: 256, clicks: [{frame: -256, amplitude: .5, pulseFrames: 16}]});
    const first = f.render([ramp(128)], 128); returnAll(cp);
    assert.ok(first.outputs[0].slice(0, 16).every(v => v === .5), 'stopped count-in click sounds');
    endIt(cp); // ends at cursor -128 while the transport is stopped
    const play = new Uint8Array(16); play[0] = transport.play;
    f.send({t: 'c', bytes: play});
    const played = f.render([ramp(128, 128)], 128); returnAll(cp);
    assert.ok(played.outputs[0].every(v => v === .25), 'the later play starts at once, no withheld lead');
  }
});

test('begin refuses a frame limit below the lead', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 512, maxFrames: 100, clicks: [{frame: -512, amplitude: .5, pulseFrames: 16}], commands: play});
  assert.equal(cp.rec.filter(m => m.t === 'started').length, 0, 'no session started');
  assert.ok(errors(cp).some(m => /frame limit below lead/.test(m.message)), 'a named refusal is posted');
  const r = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(r.outputs[0].every(v => v === 0), 'the refused begin starts no playback or count-in');
});

test('a free-run count-in keeps its clicks when play arrives mid-lead', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const clicks = [{frame: -256, amplitude: .5, pulseFrames: 16}, {frame: -128, amplitude: .75, pulseFrames: 16}];
  begin(cp, {lead: 256, freeRun: true, clicks});
  const first = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(first.outputs[0].slice(0, 16).every(v => v === .5), 'first click sounds on the stopped node');
  assert.ok(first.outputs[0].slice(16).every(v => v === 0));
  const play = new Uint8Array(16); play[0] = transport.play;
  f.send({t: 'c', bytes: play});
  const second = f.render([ramp(128, 128)], 128); returnAll(cp);
  assert.ok(second.outputs[0].slice(0, 16).every(v => v === 1), 'second click mixes into the playing free-run backing');
  assert.ok(second.outputs[0].slice(16).every(v => v === .25), 'backing renders through the free-run lead');
  stop(cp);
});

test('a begin on an already playing transport fades the backing in at frame zero', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  f.send({t: 'c', bytes: play});
  const before = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(before.outputs[0].every(v => v === .25), 'backing playing before the begin');
  begin(cp, {lead: 128, clicks: [{frame: -128, amplitude: .5, pulseFrames: 16}], commands: play});
  const leadQ = f.render([ramp(128, 128)], 128); returnAll(cp);
  assert.ok(leadQ.outputs[0].slice(0, 16).every(v => v === .5), 'count-in click sounds in the lead');
  assert.ok(leadQ.outputs[0].slice(16).every(v => v === 0), 'backing is withheld for the whole lead quantum');
  const onset = f.render([ramp(128, 256)], 128); returnAll(cp);
  const total = f.p.fadeTotal;
  const want = new Float32Array(128);
  for (let i = 0; i < 128; i++) want[i] = .25 * (i + 1) / total;
  assertFrames(onset.outputs[0], want, 'onset fades in from silence, no step at frame zero');
  assert.ok(onset.outputs[0][0] < .01, 'first onset sample is near silence');
  assert.ok(onset.outputs[0][127] < .25, 'onset is still fading in at the quantum edge');
  stop(cp);
});

test('a click crossing a quantum edge lands on both stereo outputs', async () => {
  const f = await fixture({b: {...backend, transport, channels: 2}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  // Frame -132 with 8 pulses spans the quantum edge at -128.
  begin(cp, {lead: 256, clicks: [{frame: -132, amplitude: .5, pulseFrames: 8}], commands: play});
  const first = f.render([ramp(128)], 128, 2); returnAll(cp);
  const second = f.render([ramp(128, 128)], 128, 2); returnAll(cp);
  const third = f.render([ramp(128, 256)], 128, 2); returnAll(cp);
  for (let ch = 0; ch < 2; ch++) {
    assert.ok(first.outputs[ch].slice(0, 124).every(v => v === 0), `ch${ch} silent before the crossing click`);
    assert.ok(first.outputs[ch].slice(124).every(v => v === .5), `ch${ch} click starts at output frame 124`);
    assert.ok(second.outputs[ch].slice(0, 4).every(v => v === .5), `ch${ch} click finishes at output frame 3`);
    assert.ok(second.outputs[ch].slice(4).every(v => v === 0), `ch${ch} silent after the click, still in the lead`);
    assert.ok(third.outputs[ch].every(v => v === .25), `ch${ch} backing starts exactly at frame zero`);
  }
  stop(cp);
});

test('a seek and play batch drops an ended session leftover lead at once', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 512, clicks: [{frame: -512, amplitude: .5, pulseFrames: 16}], commands: play});
  const first = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(first.outputs[0].slice(0, 16).every(v => v === .5), 'first click sounds while live');
  assert.ok(first.outputs[0].slice(16).every(v => v === 0));
  stop(cp); // session ends at cursor -384, the transport never stops
  const batch = new Uint8Array(32);
  batch[0] = transport.seek; // seek to bar 0 (both words already zero)
  batch[16] = transport.play;
  f.send({t: 'c', bytes: batch});
  const next = f.render([ramp(128, 128)], 128); returnAll(cp);
  const total = f.p.fadeTotal;
  const want = new Float32Array(128);
  for (let i = 0; i < 128; i++) want[i] = .25 * (i + 1) / total;
  assertFrames(next.outputs[0], want, 'backing fades in from the first sample after the seek and play, no withheld lead');
  assert.ok(next.outputs[0][0] > 0, 'backing sounds in the next quantum, not three quanta later');
});

test('a node without a transport treats a begin as free-run', async () => {
  const f = await fixture({b: backend});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const before = f.render(null, 128);
  assert.ok(before.outputs[0].every(v => v === .25), 'backing plays from load without a transport');
  begin(cp, {lead: 128, clicks: [{frame: -128, amplitude: .5, pulseFrames: 16}]});
  const lead = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(lead.outputs[0].slice(0, 16).every(v => v === .75), 'click mixes into the backing through the begin');
  assert.ok(lead.outputs[0].slice(16).every(v => v === .25), 'backing is not withheld or cut on a node without a transport');
  stop(cp);
});

test('an ended lead releases the backing at frame zero on its first sample', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 512, clicks: [{frame: -512, amplitude: .5, pulseFrames: 16}], commands: play});
  const first = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(first.outputs[0].slice(0, 16).every(v => v === .5), 'first click sounds while live');
  stop(cp); // session ends at cursor -384, the transport keeps playing
  for (let q = 0; q < 3; q++) {
    const held = f.render([ramp(128, 128 * (q + 1))], 128); returnAll(cp);
    assert.ok(held.outputs[0].every(v => v === 0), `silent while the leftover lead runs out (quantum ${q + 1})`);
  }
  const onset = f.render([ramp(128, 512)], 128); returnAll(cp);
  assert.ok(onset.outputs[0].every(v => v === .25), 'backing starts at full level on the first sample at frame zero');
});

test('an input period change ends a playing lead without sounding its pending click', async () => {
  const f = await fixture({b: {...backend, transport}});
  const cp = capPortFake(); attach(f, cp, 1, 1);
  const play = new Uint8Array(16); play[0] = transport.play;
  begin(cp, {lead: 256, clicks: [{frame: -128, amplitude: .75, pulseFrames: 16}], commands: play});
  const first = f.render([ramp(128)], 128); returnAll(cp);
  assert.ok(first.outputs[0].every(v => v === 0), 'no click due in the first slice, no backing in the lead');
  // A 64-frame input quantum changes the period: sl() seals the session
  // without consuming frames, so the click due at -128 must not sound.
  const refused = f.render([ramp(64, 128)], 64); returnAll(cp);
  assert.ok(refused.outputs[0].every(v => v === 0), 'the refused slice sounds no click and no backing');
  assert.ok(ends(cp).some(e => e.reason === 'stop'), 'the period change ended the session');
});
