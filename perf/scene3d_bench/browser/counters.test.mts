import assert from 'node:assert/strict';
import test from 'node:test';
import { installCounters } from './counters.mts';

// Fakes with the WebGPU prototypes the counters wrap.
test('bundle draws count per execution, and indirect ones stay apart', () => {
  class Pass { draw() {} drawIndirect() {} executeBundles() {} }
  class Bundle { draw() {} drawIndirect() {} finish() { return {}; } }
  class Queue { writeBuffer() {} }
  const g = globalThis as any;
  Object.assign(g, { GPURenderPassEncoder: Pass, GPURenderBundleEncoder: Bundle, GPUQueue: Queue });
  installCounters();

  const encoder = new Bundle();
  encoder.draw();
  encoder.drawIndirect();
  const bundle = encoder.finish();
  const pass = new Pass() as any;
  pass.drawIndirect();
  pass.executeBundles([bundle]);
  pass.executeBundles([bundle]);
  // Typed arrays give sizes in elements, not bytes.
  (new Queue() as any).writeBuffer({}, 0, new Float32Array(8), 2, 4);
  const { counts, drew } = g.__bench.snapshot();
  assert.equal(counts.draws, 2);
  assert.equal(counts.indirectDraws, 3);
  assert.equal(counts.bufferUploadBytes, 16);
  assert.ok(drew);
});
