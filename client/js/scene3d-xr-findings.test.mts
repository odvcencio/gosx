// Regressions for the WebXR and multi-view review. Fake devices; no headset.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { stripTypeScriptTypes } from 'node:module';

const require = createRequire(import.meta.url);
const { createBoardWebGPUHarness, makeWebGLBundleWithCustomPost } = require('./runtime-test-harness.ts');
const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
// One function declaration of a source file, as plain JavaScript.
function functionSource(file: string, name: string) {
  const source = read(file);
  const start = source.search(new RegExp('^ *(export )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0, name + ' in ' + file);
  const indent = source.slice(start).match(/^ */)![0];
  const end = source.indexOf('\n' + indent + '}\n', start);
  return stripTypeScriptTypes(source.slice(start, end) + '\n}\n');
}
const num = (value: any, fallback: number) => Number.isFinite(Number(value)) ? Number(value) : fallback;
// An eye that sees further one way than the other, looking down -Z.
const offCenter = [0.9, 0, 0, 0, 0, 0.8, 0, 0, -0.25, -0.2, -1.001, -1, 0, 0, -0.1, 0];
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const near = (got: number, want: number, what: string) => assert.ok(Math.abs(got - want) < 1e-5, `${what}: ${got}, want ${want}`);

test('the water object pass puts the eye back, not the culling camera', () => {
  const water = read('../runtime/scene3d/webgpu-water.ts');
  const block = water.slice(water.indexOf('    if (restoredFrame) {'), water.indexOf('  function updateWaterSystems('));
  const uploads: any[][] = [];
  const view = { eye: 'left' };
  new Function('restoredFrame', 'uploadFrameUniforms', 'uploadLights', 'wgpuBundlePhysicalLights', 'waterState', 'device', 'bundle', 'width', 'height', 'toneMap', 'stats',
    block.slice(0, block.indexOf('    return stats;')))(
    true, (...args: any[]) => uploads.push(args), () => {}, () => null, { view }, {}, { camera: {} }, 64, 64, false, {});
  assert.equal(uploads[0]![7].view, view);
  assert.match(require("./scene3d-renderer-source-set.ts").readSceneRendererBackendSrc("webgpu"), /waterState\.view = s\.viewTarget\?\.view;\n\s*var wots = renderWaterObjectSceneTexturePasses/);
});

test('sky and cloud rays follow an off-center eye', () => {
  const sky = new Function('sceneNumber', 'sceneColorRGBA', 'sceneDecodeSRGB', 'sceneSkyPhysicalParams', 'sceneSkyNightParams',
    functionSource('bootstrap-src/16c-scene-shared-pbr.ts', 'sceneSkyUniformData') + 'return sceneSkyUniformData;')(
    num, () => [0, 0, 0, 1], (c: number) => c, () => {}, () => {});
  const out = sky(new Float32Array(24), { sky: {} }, identity, { fov: 110, projection: offCenter }, 1, true);
  // The ray at (x, y) in clip space is forward + right * x * out[3] + up * y * out[7].
  for (const [x, y] of [[0, 0], [1, 1], [-1, -1]]) {
    const ray = [0, 1, 2].map((i) => out[8 + i] + out[i] * x! * out[3] + out[4 + i] * y! * out[7]);
    near(ray[0]! / -ray[2]!, (x! + offCenter[8]!) / offCenter[0]!, `ray x at ${x},${y}`);
    near(ray[1]! / -ray[2]!, (y! + offCenter[9]!) / offCenter[5]!, `ray y at ${x},${y}`);
  }
});

test('ambient occlusion and contact shadows use the eye\'s own projection', () => {
  const file = '../runtime/scene3d/webgpu-contact-shadows.ts';
  const make = new Function('sceneNumber', 'scenePBRViewMatrix', 'scenePBRProjectionMatrixForCamera', '_contactScratch', '_ssaoScratch',
    functionSource(file, 'sceneWebGPUContactUniforms') + functionSource(file, 'sceneWebGPUSSAOUniforms') +
    'return [sceneWebGPUContactUniforms, sceneWebGPUSSAOUniforms];')(
    num, () => identity, (_c: any, _a: number, out?: any) => { (out || []).fill?.(7); return out || identity.map(() => 7); }, new Float32Array(24), new Float32Array(24));
  const camera = { projection: new Float32Array(offCenter), viewMatrix: identity };
  for (const data of [make[0]({}, camera, 64, 64, []), make[1]({}, camera, 64, 64)]) {
    for (let i = 0; i < 16; i++) near(data[i], offCenter[i]!, 'element ' + i);
  }
});

test('a camera that covers several views culls batches with its own aspect', () => {
  const aspects: number[] = [];
  const frustum = new Function('scenePBRViewMatrix', 'scenePBRProjectionMatrixForCamera', 'extractFrustumPlanesJS',
    functionSource('bootstrap-src/10-runtime-scene-core.ts', 'sceneObjectBatchFrustum') + 'return sceneObjectBatchFrustum;')(
    () => identity, (_camera: any, aspect: number) => { aspects.push(aspect); return identity; }, () => []);
  frustum({ objectBatchViewCullingEnabled: true }, { aspect: 1.4 }, 480, 640);
  frustum({ objectBatchViewCullingEnabled: true }, {}, 480, 640);
  assert.deepEqual(aspects, [1.4, 0.75]);
});

test('each eye draws its own normal and roughness pass at a lowered pass cadence', async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const F32 = vm.runInContext('Float32Array', h.env.context);
  const passes = [0, 0];
  let eye = -1;
  const views = [0.25, -0.25].map((x, i) => ({
    viewMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, -5, 1]),
    projectionMatrix: new F32(offCenter),
    viewport: { x: i * 64, y: 0, width: 64, height: 64 },
    target: { get colorView() { eye = i; return { eye: i }; }, format: 'bgra8unorm' },
  }));
  const device = h.fake.device;
  const createEncoder = device.createCommandEncoder.bind(device);
  const seen: string[] = [];
  device.createCommandEncoder = (descriptor: any) => {
    const encoder = createEncoder(descriptor), begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (pass: any) => {
      seen.push(pass.label === 'gosx-normal-roughness' ? 'nr' : pass.colorAttachments?.[0]?.view?.eye !== undefined ? 'eye' + pass.colorAttachments[0].view.eye : '-');
      return Object.assign(begin(pass), { setViewport() {} });
    };
    return encoder;
  };
  const bundle = makeWebGLBundleWithCustomPost();
  bundle.postEffects = [{ kind: 'gtao' }];
  bundle.expensivePassCadence = 2;
  bundle.instancedMeshes = [{ id: 'box', kind: 'box', count: 1, instanceCount: 1, width: 1, height: 1, depth: 1,
    transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }];
  try {
    for (let frame = 0; frame < 40; frame++) {
      h.renderer.render(bundle, { width: 320, height: 180 }, { views });
      await new Promise((resolve) => setImmediate(resolve));
      if (frame === 27) seen.length = 0; // pipelines compile first
    }
  } finally { h.renderer.dispose(); }
  // A normal pass belongs to the eye whose target is filled next.
  let pending = 0;
  for (const label of seen) {
    if (label === 'nr') pending++;
    else if (label.startsWith('eye')) { passes[Number(label.slice(3))] += pending; pending = 0; }
  }
  assert.ok(passes[0]! > 0, 'the left eye draws the pass: ' + passes);
  assert.equal(passes[0], passes[1]);
});
