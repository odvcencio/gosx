import assert from 'node:assert/strict';
import test from 'node:test';
import {FrameSeries, normalizeTelemetry} from './telemetry.mts';

test('normalizes mount telemetry and inspector frame/resource fields', () => {
  const result = normalizeTelemetry({
    backend: 'webgpu', rendererStats: {gpuMS: 4.5},
    frameTiming: {
      frameIntervalMS: 16, cpuSubmitMS: 2, gpuMS: 4.5,
      passes: [
        {name: 'shadow', durationMS: 1.25},
        {label: 'main', gpuMS: 3.25},
        {name: 'unknown', startMS: 12},
      ],
    },
    counts: {drawCalls: 8, worldTriangleCount: 120},
    gpuResources: {htmlTextures: {ready: 2, count: 3, bytes: 4096}},
  });
  assert.deepEqual(result, {
    backend: 'webgpu', frameMS: 16, cpuMS: 2, gpuMS: 4.5, drawCalls: 8,
    triangles: 120, textureBytes: 4096, bufferBytes: null,
    passes: [{name: 'shadow', ms: 1.25}, {name: 'main', ms: 3.25}, {name: 'unknown', ms: null}],
    resources: [{name: 'HTML textures', type: 'texture', bytes: 4096}], textureCount: 3, bufferCount: null,
  });
});

test('normalizes absent, invalid, and inspector replay style fields without fabricated timing', () => {
  assert.deepEqual(normalizeTelemetry(null), {
    backend: '', frameMS: null, cpuMS: null, gpuMS: null, drawCalls: null,
    triangles: null, textureBytes: null, bufferBytes: null, passes: [], resources: [], textureCount: null, bufferCount: null,
  });
  const result = normalizeTelemetry({renderer: 'webgl', frameTiming: {passes: [{kind: 'compute', durationMS: '3'}]}});
  assert.equal(result.backend, 'webgl');
  assert.equal(result.frameMS, null);
  assert.deepEqual(result.passes, [{name: 'compute', ms: null}]);
});

test('normalizes direct mount telemetry byte sizes, counts, and identity without snapshot ids', () => {
  const direct = normalizeTelemetry({backend:'WebGL2',counts:{triangles:0,drawCalls:0},gpuResources:{textureBytes:0,bufferBytes:512,textureCount:0,bufferCount:4},frameTiming:{frameSeq:9,cpuSubmitMS:0}});
  assert.equal(direct.backend,'WebGL2');
  assert.equal(direct.triangles,0); assert.equal(direct.drawCalls,0);
  assert.equal(direct.textureBytes,0); assert.equal(direct.bufferBytes,512);
  assert.equal(direct.textureCount,0); assert.equal(direct.bufferCount,4);
  assert.equal(direct.cpuMS,0);
});

test('frame history keeps only the newest samples', () => {
  const series = new FrameSeries(4);
  assert.deepEqual(series.summary(), {p50: null, p95: null, p99: null, max: null, count: 0});
  for (const value of [1, 2, 3, 4, 5]) assert.equal(series.push(value), true);
  assert.deepEqual(series.values(), [2, 3, 4, 5]);
  assert.deepEqual(series.summary(), {p50: 3, p95: 5, p99: 5, max: 5, count: 4});
  assert.equal(series.push(-1), false);
  assert.equal(series.push(Infinity), false);
  assert.equal(series.push(NaN), false);
  assert.equal(series.push('6'), false);
  assert.deepEqual(series.values(), [2, 3, 4, 5]);
});

test('FrameSeries handles capacity one, zero samples, and normalized invalid capacities', () => {
  const series = new FrameSeries(1.8);
  assert.equal(series.push(0), true);
  assert.equal(series.push(2), true);
  assert.deepEqual(series.values(), [2]);
  assert.deepEqual(series.summary(), {p50: 2, p95: 2, p99: 2, max: 2, count: 1});
  assert.equal(new FrameSeries(0).size, 1);
  assert.equal(new FrameSeries(Infinity).size, 120);
});
