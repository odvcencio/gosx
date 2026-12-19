import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDevice, hardwareMatrix } from './check-device.mts';

test('classifies WebGPU adapter metadata and ANGLE renderers', () => {
  const chromium = classifyDevice({ backend: 'webgpu', vendor: '0x10de', architecture: 'NVIDIA GeForce RTX 4090', description: '', fallback: false, renderer: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36' });
  assert.deepEqual(chromium, { software: false, hardware: true, id: 'webgpu:NVIDIA:NVIDIA GeForce RTX 4090:0x10de', platform: 'Windows', browser: 'Chromium', family: 'NVIDIA' });
  const angle = classifyDevice({ backend: 'webgl2', vendor: 'Google Inc. (Apple)', architecture: '', description: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', fallback: false, renderer: 'ANGLE (Apple, Apple M2, OpenGL 4.1)', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 13_5) Version/17.0 Safari/605.1.15' });
  assert.equal(angle.family, 'Apple');
  assert.equal(angle.platform, 'macOS');
  assert.equal(angle.browser, 'Safari');
  assert.equal(angle.hardware, true);
});

test('software adapters and explicit fallback can never be hardware', () => {
  for (const renderer of ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))', 'llvmpipe (LLVM 15.0)', 'Microsoft Basic Render Driver (WARP)', 'lavapipe']) {
    const result = classifyDevice({ backend: 'webgl2', vendor: '', architecture: '', description: '', fallback: false, renderer, userAgent: 'X11 Linux' });
    assert.equal(result.software, true);
    assert.equal(result.hardware, false);
  }
  assert.equal(classifyDevice({ backend: 'webgpu', vendor: 'NVIDIA', architecture: 'RTX', fallback: true, renderer: '', userAgent: '' }).hardware, false);
  assert.equal(classifyDevice({ backend: 'webgpu', vendor: '', architecture: '', renderer: '', userAgent: 'Mozilla/5.0 Chrome/124.0' }).hardware, false);
});

test('does not expose user agent and recognizes mobile platforms/families', () => {
  const result = classifyDevice({ backend: 'webgl2', vendor: 'Qualcomm', architecture: 'Adreno 740', renderer: 'Adreno', userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/123.0 Mobile' });
  assert.equal(result.platform, 'Android');
  assert.equal(result.family, 'Adreno');
  assert.equal(result.browser, 'Chromium');
  assert.equal(Object.hasOwn(result, 'userAgent'), false);
});

test('hardware matrix excludes software and lists explicit missing targets', () => {
  const trials = [
    { platform: 'Windows', family: 'NVIDIA', backend: 'webgpu', browser: 'Chromium', status: 'ok', software: false, hardware: true },
    { platform: 'Windows', family: 'AMD', backend: 'webgl2', browser: 'Firefox', status: 'ok', software: true, hardware: false },
    { platform: 'macOS', family: 'Apple', backend: 'webgpu', browser: 'Safari', status: 'ok', software: false, hardware: true },
  ];
  const matrix = hardwareMatrix(trials);
  assert.equal(matrix.observed.length, 2);
  assert.ok(matrix.missing.some((target) => target.platform === 'Windows' && target.family === 'AMD'));
  assert.ok(matrix.missing.some((target) => target.platform === 'macOS' && target.family === 'Apple' && target.browser === 'Chromium'));
  assert.ok(matrix.missing.some((target) => target.platform === 'Android' && target.family === 'Mali'));
});
