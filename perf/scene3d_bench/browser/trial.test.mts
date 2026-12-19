import assert from 'node:assert/strict';
import test from 'node:test';
import { specFor } from './fixture.mts';
import { trial } from './trial.mts';

// Exercise the actual trial entry point with a two-pixel canvas. This catches
// missing driver imports before a long reservation on a hardware runner.
test('fixed and duration trials both report memory, samples and cleanup', async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'document', saved);
    else delete globalThis.document;
  });
  const gl = { finish() {}, getParameter() { return 'test'; }, getExtension() { return null; } };
  const ctx = { drawImage() {}, getImageData() {
    return { data: Uint8Array.of(0, 0, 0, 255, 255, 255, 255, 255) };
  } };
  globalThis.document = {
    querySelector: () => ({ getContext: () => gl }),
    createElement: () => ({ getContext: () => ctx }),
  };
  let released = 0;
  const load = async () => ({ create: () => ({
    backend: 'webgl2', frame() {}, dispose() { released++; },
  }) });
  const spec = specFor('cold-start-first-frame', 2, 1, 'webgl2');
  for (const durationMs of [0, 2]) {
    const result = await trial({ spec, engine: 'test', scripts: [], warmup: 1, frames: 3,
      mode: 'uncapped', durationMs, timing: false }, load);
    assert.equal(result.status, 'ok');
    assert.equal(result.soak.frames, result.frames);
    assert.equal(result.timingSamples, Math.min(result.frames, 8192));
    assert.equal(result.captures.length, 1);
    if (durationMs) {
      assert.equal(result.soakWindows.targetDurationMs, durationMs);
      assert.ok(result.soakWindows.durationMs >= durationMs);
    } else {
      assert.equal(result.frames, 3);
      assert.equal(result.soakWindows, undefined);
    }
  }
  assert.equal(released, 2);
});
