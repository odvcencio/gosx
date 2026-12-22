import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STREAM_SPLAT_BYTES,
  computeSplatByteCosts,
  resolveSplatFrameAtTime,
  resolveSplatFramesInWindow,
  selectSplatPages,
  shouldReselectSplatView,
  validateSplatManifest,
  type SplatStreamManifest,
} from '../runtime/scene3d/splat-stream.ts';
import { calculateSplatStreamBudget, splatStreamLimits } from '../runtime/scene3d/splat-slots.ts';
import { createResidentSplats } from '../runtime/scene3d/splat-resident.ts';
import {
  SPLAT_RENDER_SHADOW_RECEIVE_SPECULAR_WGSL,
  SPLAT_RENDER_SHADOW_RECEIVE_WGSL,
  SPLAT_RENDER_SPECULAR_WGSL,
  SPLAT_RENDER_WGSL,
  SPLAT_SHADOW_CAST_WGSL,
  selectSplatWGSL,
} from '../runtime/scene3d/splat-wgsl.ts';
import { createWebGPUSplatPass } from '../runtime/scene3d/splat-wgpu.ts';
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const identityMatrix = (): Float32Array => new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

const translatedView = (x: number, y: number, z: number): Float32Array => new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  x, y, z, 1,
]);

const rotatedYView = (angleRad: number): Float32Array => {
  const c = Math.cos(angleRad), s = Math.sin(angleRad);
  return new Float32Array([
    c, 0, -s, 0,
    0, 1, 0, 0,
    s, 0, c, 0,
    0, 0, 0, 1,
  ]);
};

const makePageBytes = (count = 1): ArrayBuffer => {
  const bytes = new ArrayBuffer(count * 48);
  const view = new DataView(bytes);
  for (let i = 0; i < count; i++) {
    const o = i * 48;
    view.setFloat32(o + 12, 0.1, true);
    view.setFloat32(o + 16, 0.1, true);
    view.setFloat32(o + 20, 0.1, true);
    view.setInt8(o + 27, 127);
    view.setUint8(o + 31, 255);
  }
  return bytes;
};

const rangedResponse = (offset: number, count = 1, totalCount = 4): Response => {
  const body = makePageBytes(count);
  return new Response(body, {
    status: 206,
    headers: { 'Content-Range': `bytes ${offset}-${offset + body.byteLength - 1}/${totalCount * 48}` },
  });
};

test('workload-aware byte/upload budget calculator replaces fixed 256B assumption', () => {
  const sh0 = computeSplatByteCosts({ webgpu: true, shBands: 0, sortMode: 'radix' });
  const sh1 = computeSplatByteCosts({ webgpu: true, shBands: 1, sortMode: 'radix' });
  const sh1Relight = computeSplatByteCosts({ webgpu: true, shBands: 1, sortMode: 'radix', relight: true });
  const sh3 = computeSplatByteCosts({ webgpu: true, shBands: 3, sortMode: 'radix' });
  const gl = computeSplatByteCosts({ webgpu: false });
  const shadowCast = computeSplatByteCosts({ webgpu: true, shBands: 1, sortMode: 'radix', shadowCasting: true });

  assert.equal(sh0.residentBytesPerPoint, 88);
  assert.equal(sh0.uploadBytesPerPoint, 64);
  assert.equal(sh1.residentBytesPerPoint, 136);
  assert.equal(sh1.uploadBytesPerPoint, 112);
  assert.equal(sh1Relight.residentBytesPerPoint, 200);
  assert.equal(sh3.residentBytesPerPoint, 328);
  assert.equal(sh3.uploadBytesPerPoint, 304);
  assert.ok(sh1.residentBytesPerPoint < STREAM_SPLAT_BYTES, 'SH1 radix uses less than legacy 256B/splat');
  assert.ok(sh3.residentBytesPerPoint > STREAM_SPLAT_BYTES, 'SH3 radix exceeds legacy 256B/splat');
  assert.equal(gl.residentBytesPerPoint, 68);
  assert.equal(gl.uploadBytesPerPoint, 64);
  assert.equal(shadowCast.residentBytesPerPoint, sh1.residentBytesPerPoint + 16);

  const manifest: SplatStreamManifest = {
    version: 1,
    count: 40,
    pages: Array.from({ length: 4 }, (_, id) => ({
      id, offset: id * 10 * 48, count: 10, min: [0, 0, 0], max: [1, 1, 1], shScale: 0, children: [],
    })),
  };

  // Legacy path remains unchanged.
  const legacy = splatStreamLimits(manifest, { maxResidentBytes: 4096 }, 1 << 20, true, false);
  assert.equal(legacy.bytesPerSlot, 10 * STREAM_SPLAT_BYTES);
  assert.equal(legacy.slots, 1);

  // Workload-aware path fits more SH1 pages in the same resident budget.
  const aware = calculateSplatStreamBudget(manifest, { maxResidentBytes: 4096 }, 1 << 20, true, false, { shBands: 1, sortMode: 'radix' });
  assert.equal(aware.bytesPerSlot, 10 * 136);
  assert.equal(aware.slots, 3);
  assert.equal(aware.costs.residentBytesPerPoint, 136);

  // SH3 binding limit enforces the larger 240B/splat SH buffer.
  const sh3Tight = splatStreamLimits(
    manifest,
    { maxResidentBytes: 1 << 20, shBands: 3, sortMode: 'radix' },
    10 * 240,
    true,
    false,
  );
  assert.equal(sh3Tight.slots, 1);
  assert.equal(sh3Tight.uploadBytesPerPoint, 304);
  assert.throws(() => splatStreamLimits(manifest, { bytesPerPoint: 0 }, 1 << 20, true, false));
});

test('view-change and page-retention hysteresis prevent streaming churn', () => {
  const base = identityMatrix();
  assert.equal(shouldReselectSplatView(base, translatedView(0.01, 0, 0), 500, 500, { positionEpsilon: 0.05 }), false);
  assert.equal(shouldReselectSplatView(base, translatedView(0.2, 0, 0), 500, 500, { positionEpsilon: 0.05 }), true);
  assert.equal(shouldReselectSplatView(base, rotatedYView(0.01), 500, 500, { rotationEpsilon: 0.01 }), false);
  assert.equal(shouldReselectSplatView(base, rotatedYView(0.5), 500, 500, { rotationEpsilon: 0.01 }), true);
  assert.equal(shouldReselectSplatView(base, base, 500, 504, { focalEpsilon: 0.02 }), false);
  assert.equal(shouldReselectSplatView(base, base, 500, 520, { focalEpsilon: 0.02 }), true);

  const manifest: SplatStreamManifest = validateSplatManifest({
    version: 1,
    count: 2,
    pages: [
      { id: 0, offset: 0, count: 1, min: [-2, -2, -2], max: [2, 2, 2], shScale: 0, children: [1] },
      { id: 1, offset: 48, count: 1, min: [-1, -1, -1], max: [1, 1, 1], shScale: 0, children: [] },
    ],
  });
  // Child radius score at camera [0, 0, 10] with focal 50 is:
  // hypot(2,2,2)*0.5 / 10 * 50 = 8.660254...
  const cam: [number, number, number] = [0, 0, 10];
  const withoutHyst = selectSplatPages(manifest, cam, 512, 50, 9, undefined, Infinity, {
    bytesPerPoint: 136,
    previousIds: [0, 1],
    hysteresisFactor: 1,
  });
  assert.deepEqual(withoutHyst, [0]);

  const withHyst = selectSplatPages(manifest, cam, 512, 50, 9, undefined, Infinity, {
    bytesPerPoint: 136,
    previousIds: [0, 1],
    hysteresisFactor: 0.8,
  });
  assert.deepEqual(withHyst, [0, 1]);

  // A newcomer (not in previousIds) must still clear the full entry threshold.
  const newcomer = selectSplatPages(manifest, cam, 512, 50, 9, undefined, Infinity, {
    bytesPerPoint: 136,
    previousIds: [0],
    hysteresisFactor: 0.8,
  });
  assert.deepEqual(newcomer, [0]);

  // Retention bonus breaks near-ties in favor of previously resident page.
  const tieManifest: SplatStreamManifest = validateSplatManifest({
    version: 1,
    count: 3,
    pages: [
      { id: 0, offset: 0, count: 1, min: [-4, -4, -4], max: [4, 4, 4], shScale: 0, children: [1, 2] },
      { id: 1, offset: 48, count: 1, min: [-1, -1, -1], max: [1, 1, 1], shScale: 0, children: [] },
      { id: 2, offset: 96, count: 1, min: [-1.05, -1.05, -1.05], max: [1.05, 1.05, 1.05], shScale: 0, children: [] },
    ],
  });
  const keepOld = selectSplatPages(tieManifest, cam, 2 * 136, 50, 1, undefined, Infinity, {
    bytesPerPoint: 136,
    previousIds: [0, 1],
    retentionBonus: 2,
  });
  assert.deepEqual(keepOld, [0, 1]);
});

test('optional WGSL shadow mode hooks default off and wire cast/receive pipelines', () => {
  assert.equal(selectSplatWGSL(), SPLAT_RENDER_WGSL);
  assert.equal(selectSplatWGSL({ specular: true }), SPLAT_RENDER_SPECULAR_WGSL);
  assert.equal(selectSplatWGSL({ shadowMode: 'off' }), SPLAT_RENDER_WGSL);
  assert.equal(selectSplatWGSL({ shadowMode: 'cast' }), SPLAT_SHADOW_CAST_WGSL);
  assert.equal(selectSplatWGSL({ shadowMode: 'receive' }), SPLAT_RENDER_SHADOW_RECEIVE_WGSL);
  assert.equal(selectSplatWGSL({ shadowMode: 'cast-receive', specular: true }), SPLAT_RENDER_SHADOW_RECEIVE_SPECULAR_WGSL);
  assert.match(SPLAT_SHADOW_CAST_WGSL, /@vertex fn vs_shadow/);
  assert.match(SPLAT_SHADOW_CAST_WGSL, /@fragment fn fs_shadow/);
  assert.match(SPLAT_RENDER_SHADOW_RECEIVE_WGSL, /textureSampleCompareLevel/);
  assert.doesNotMatch(SPLAT_RENDER_WGSL, /shadowParams/);

  const buffers: Array<{ label: string; destroyCount: number; destroy(): void }> = [];
  const pipelines: Array<{ label: string; vertex: any; fragment: any; depthStencil?: any; layout: any }> = [];
  const shaderModules: Array<{ label: string; code: string }> = [];
  const device: any = checkGPUBindings({
    queue: { writeBuffer() {} },
    createBuffer(desc: any) {
      const buf = { label: desc.label as string, destroyCount: 0, destroy() { this.destroyCount++; } };
      buffers.push(buf);
      return buf;
    },
    createShaderModule(desc: any) { shaderModules.push(desc); return desc; },
    createBindGroupLayout: (desc: any) => desc,
    createPipelineLayout: (desc: any) => desc,
    createBindGroup: (desc: any) => desc,
    createRenderPipeline(desc: any) { pipelines.push(desc); return desc; },
    createComputePipeline: (desc: any) => desc,
  });
  const cloud = {
    count: 1,
    positions: new Float32Array([0, 0, -2]),
    scales: new Float32Array([1, 1, 1]),
    quats: new Float32Array([1, 0, 0, 0]),
    colors: new Float32Array([1, 1, 1]),
    opacities: new Float32Array([1]),
    shRest: null,
    shBands: 0,
    center: [0, 0, -2] as [number, number, number],
    radius: 1,
  };
  const pass = createWebGPUSplatPass(device, 'bgra8unorm', cloud, 'depth24plus');
  assert.equal(pass.getShadowMode(), 'off');

  const camera = { view: identityMatrix(), viewProj: identityMatrix(), focal: [10, 10] as [number, number], viewport: [20, 20] as [number, number] };
  const bindCalls: Array<[number, any]> = [];
  const drawCalls: number[][] = [];
  const renderPass = {
    setPipeline() {},
    setBindGroup(index: number, group: any) { bindCalls.push([index, group]); },
    draw(...args: number[]) { drawCalls.push(args); },
  };

  // Default off: exact base shader, no shadow buffer, only @group(0) bound.
  pass.render(renderPass, camera, 1);
  const baseRenderShader = shaderModules.find(m => m.label === 'gaussian-splat-shader');
  assert.ok(baseRenderShader);
  assert.equal(baseRenderShader!.code, SPLAT_RENDER_WGSL);
  assert.equal(buffers.some(b => b.label === 'gaussian-splat-shadow-params'), false);
  assert.deepEqual(bindCalls.map(c => c[0]), [0]);

  // Cast mode: depth-only pipeline with depthWriteEnabled true and custom alpha cutoff.
  bindCalls.length = 0;
  pass.renderShadowPass(renderPass, camera, 1, { depthFormat: 'depth32float', alphaCutoff: 0.4 });
  const castPipeline = pipelines.find(p => p.label === 'gaussian-splat-shadow-cast-pipeline');
  assert.ok(castPipeline);
  assert.deepEqual(castPipeline!.fragment.targets, []);
  assert.equal(castPipeline!.depthStencil.depthWriteEnabled, true);
  assert.equal(castPipeline!.fragment.constants.shadowAlphaCutoff, 0.4);
  assert.deepEqual(bindCalls.map(c => c[0]), [0]);

  // Receive mode: binds @group(1) once shadow resources are provided.
  bindCalls.length = 0;
  pass.setShadow({ mode: 'receive', bias: 0.004, strength: 0.25 });
  assert.equal(pass.getShadowMode(), 'receive');
  pass.setShadowResources({
    shadowMapView: { tag: 'depth-view' },
    shadowSampler: { tag: 'cmp-sampler' },
    lightViewProj: identityMatrix(),
    mapSize: 2048,
  });
  pass.render(renderPass, camera, 1);
  const receivePipeline = pipelines.find(p => p.label === 'gaussian-splat-shadow-receive-pipeline');
  assert.ok(receivePipeline);
  assert.equal(receivePipeline!.layout.bindGroupLayouts.length, 2);
  assert.deepEqual(bindCalls.map(c => c[0]), [0, 1]);
  assert.equal(buffers.filter(b => b.label === 'gaussian-splat-shadow-params').length, 1);

  pass.dispose();
  for (const b of buffers) assert.equal(b.destroyCount, 1, `${b.label} disposed once`);
});

test('4D dynamic splat manifest validation, time addressing, and resident switching', async () => {
  const rawDynamic = {
    version: 1,
    count: 4,
    timeWindow: { start: 1.0, end: 2.0 },
    fps: 2,
    loop: true,
    frames: [
      { index: 0, time: 1.0, duration: 0.5, rootPageId: 0, pageCount: 2, pointCount: 2 },
      { index: 1, time: 1.5, duration: 0.5, rootPageId: 2, pageCount: 2, pointCount: 2 },
    ],
    pages: [
      { id: 0, offset: 0, count: 1, min: [-2, -2, -2], max: [2, 2, 2], shScale: 0, children: [1], frameIndex: 0, timeWindow: { start: 1.0, end: 1.5 } },
      { id: 1, offset: 48, count: 1, min: [-1, -1, -1], max: [1, 1, 1], shScale: 0, children: [], frameIndex: 0, timeWindow: { start: 1.0, end: 1.5 } },
      { id: 2, offset: 96, count: 1, min: [-2, -2, -2], max: [2, 2, 2], shScale: 0, children: [3], frameIndex: 1, timeWindow: { start: 1.5, end: 2.0 } },
      { id: 3, offset: 144, count: 1, min: [-1, -1, -1], max: [1, 1, 1], shScale: 0, children: [], frameIndex: 1, timeWindow: { start: 1.5, end: 2.0 } },
    ],
  };
  const manifest = validateSplatManifest(rawDynamic);
  assert.equal(manifest.frames?.length, 2);
  assert.equal(manifest.loop, true);
  assert.equal(resolveSplatFrameAtTime(manifest, 1.1)?.index, 0);
  assert.equal(resolveSplatFrameAtTime(manifest, 1.7)?.index, 1);
  assert.equal(resolveSplatFrameAtTime(manifest, 2.2)?.index, 0); // wrapped
  assert.equal(resolveSplatFramesInWindow(manifest, 1.9, 2.2).map(f => f.index).join(','), '0,1');

  // Cross-frame child link must be rejected.
  const badCrossFrame = structuredClone(rawDynamic);
  badCrossFrame.pages[0]!.children = [2];
  assert.throws(() => validateSplatManifest(badCrossFrame), /invalid splat stream manifest/);

  // Resident splats switch roots when playback time moves to frame 1.
  const requestedRanges: string[] = [];
  const uploaded: number[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    const range = new Headers(init?.headers).get('Range')!;
    requestedRanges.push(range);
    const start = Number(/^bytes=(\d+)-/.exec(range)![1]);
    return rangedResponse(start, 1, 4);
  };
  const resident = createResidentSplats(
    manifest,
    {
      manifest: '/dynamic.json',
      budget: { maxResidentBytes: 1024, maxUploadBytesPerFrame: 256, maxConcurrentLoads: 2, maxRequestsPerFrame: 2, shBands: 1, sortMode: 'radix' },
      minPixelRadius: 0.5,
      hysteresis: { positionEpsilon: 0.05, rotationEpsilon: 0.01, focalEpsilon: 0.02, factor: 0.8 },
      time: 1.0,
    },
    {
      binary: '/dynamic.bin',
      fetchFn,
      adapterLimit: 1 << 20,
      webgpu: true,
      relight: false,
      model: identityMatrix(),
      upAxis: 'y',
      transform: c => c,
      create: () => ({
        uploadPage(start) { uploaded.push(start); },
        selectPages() {},
        render() {},
        dispose() {},
      }),
      invalidate() {},
      onError(err) { throw err; },
    },
  );
  assert.ok(resident);
  const camera = { view: translatedView(0, 0, -5), viewProj: identityMatrix(), focal: [100, 100] as [number, number], viewport: [200, 200] as [number, number] };
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  for (let i = 0; i < 4; i++) { resident!.frame(camera); await flush(); }
  assert.equal(resident!.getActiveFrame()?.index, 0);
  assert.ok(requestedRanges.includes('bytes=0-47'));

  // Small camera jitter within hysteresis does not trigger new selection work.
  const countBeforeJitter = requestedRanges.length;
  resident!.frame({ ...camera, view: translatedView(0.01, 0, -5) });
  await flush();
  assert.equal(requestedRanges.length, countBeforeJitter);

  // Advancing playback time to frame 1 switches root page to 2 (offset 96).
  resident!.setTime(1.6);
  for (let i = 0; i < 4; i++) { resident!.frame(camera); await flush(); }
  assert.equal(resident!.getActiveFrame()?.index, 1);
  assert.ok(requestedRanges.includes('bytes=96-143'));
  assert.ok(uploaded.length >= 2);
  assert.equal(resident!.stats().frameIndex, 1);
  assert.deepEqual(resident!.getWindowFrames(1.0, 2.0).map(f => f.index), [0, 1]);
  resident!.destroy();
});
