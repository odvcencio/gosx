import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeFrame} from './profiler.mjs';

test('normalizes nested live mount snapshots and pass durations', () => {
  const f = normalizeFrame({snapshot:{id:'s1',backend:'WebGL2',rendererStats:{frameTiming:{frameSeq:7,frameIntervalMS:16.7,cpuSubmitMS:2,gpuMS:3,passes:[{name:'shadow',startMS:900,durationMS:1.25},{kind:'main',gpuMS:4}]},counts:{drawCalls:12,triangles:400},gpuResources:{htmlTextures:{count:2,bytes:2048},bufferBytes:8192}}}});
  assert.equal(f.backend,'WebGL2'); assert.equal(f.frameMS,16.7); assert.equal(f.identity,7);
  assert.deepEqual(f.passes,[{name:'shadow',ms:1.25},{name:'main',ms:4}]);
  assert.equal(f.textureBytes,2048); assert.equal(f.bufferBytes,8192); assert.equal(f.drawCalls,12);
});

test('normalizes bridge envelope and local no-timing stage honestly', () => {
  const bridged = normalizeFrame({snapshot:{backend:'WebGPU'},telemetry:{frameTiming:{frameIntervalMS:0}},stats:{counts:{triangles:9}}});
  assert.equal(bridged.frameMS,0); assert.equal(bridged.triangles,9);
  const local = normalizeFrame({backend:'WebGL2',counts:{triangles:3,drawCalls:2},gpuResources:{bufferBytes:0}});
  assert.equal(local.frameMS,null); assert.equal(local.cpuMS,null); assert.equal(local.gpuMS,null);
  assert.equal(local.bufferBytes,0); assert.equal(local.textureBytes,null); assert.equal(local.passes.length,0);
});

test('snapshot id is not frame history identity; sequence and timestamp are', () => {
  assert.equal(normalizeFrame({snapshot:{id:'scene-constant',frameTiming:{frameIntervalMS:16}}}).identity,null);
  assert.equal(normalizeFrame({frameTiming:{frameSeq:0,cpuSubmitMS:0}}).identity,0);
  assert.equal(normalizeFrame({frameTiming:{timestamp:123}}).identity,123);
});

test('history trace retains chronological frame timestamps and sequence identities', () => {
  const frames = [
    normalizeFrame({frameTiming:{frameSeq:21,timestamp:1000,frameIntervalMS:16}}),
    normalizeFrame({frameTiming:{frameSeq:22,timestamp:1016,frameIntervalMS:0}}),
  ];
  assert.deepEqual(frames.map(frame => frame.identity), [21, 22]);
  assert.deepEqual(frames.map(frame => frame.frameMS), [16, 0]);
});

test('resource byte zero is distinct from absent resource bytes', () => {
  const f = normalizeFrame({gpuResources:{textureBytes:0,bufferBytes:0}});
  assert.equal(f.textureBytes, 0);
  assert.equal(f.bufferBytes, 0);
  const absent = normalizeFrame({gpuResources:{}});
  assert.equal(absent.textureBytes, null);
  assert.equal(absent.bufferBytes, null);
});

test('pass order is retained when normalized', () => {
  const f = normalizeFrame({frameTiming:{passes:[{name:'first',durationMS:2},{name:'second',durationMS:1}]}});
  assert.deepEqual(f.passes.map(pass => pass.name), ['first', 'second']);
});
