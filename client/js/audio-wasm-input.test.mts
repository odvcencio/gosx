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
      test_render(n) { new Float32Array(memory.buffer, 4096, b.maxFrames).fill(.25, 0, n); },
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
  begin(cp, {lead: 256});
  assert.equal(cp.rec.filter(m => m.t === 'started').length, 1);
  for (let q = 0; q < 3; q++) {
    const {outputs, alive} = f.render([ramp(128, q * 128)], 128);
    assert.equal(alive, true);
    assert.ok(outputs[0].every(v => v === .25), 'playback is the reactor output, never the input');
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
  f.render([ramp(128, 128)], 128); returnAll(cp); // playing: splits at engine 0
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
  f.render([ramp(128)], 128); returnAll(cp);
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
