import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSplatPLY, parseSplatPLYAsync, sortSplatsBackToFront } from '../runtime/scene3d/splat-ply.ts';
import { SPLAT_RENDER_WGSL, SPLAT_RENDER_SPECULAR_WGSL } from '../runtime/scene3d/splat-wgsl.ts';
import { SPLAT_GL_VERT, SPLAT_GL_FRAG } from '../runtime/scene3d/splat-gl.ts';
import { SPLAT_SORT_KEYS_WGSL, SPLAT_BITONIC_SORT_WGSL } from '../runtime/scene3d/splat-sort-wgsl.ts';
import { createWebGPUSplatPass } from '../runtime/scene3d/splat-wgpu.ts';
import { checkGPUBindings } from "./webgpu-binding-check.mts";

function plyBuffer(header: string, rows: number[][]): ArrayBuffer {
  const body = rows.map((row) => row.join(' ')).join('\n');
  return new TextEncoder().encode(`${header}\n${body}\n`).buffer;
}

test('parses binary little-endian 3DGS PLY properties in declared order', () => {
  const properties = [
    ['float', 'f_dc_1'], ['float', 'z'], ['float', 'scale_0'], ['float', 'x'], ['float', 'rot_0'],
    ['float', 'opacity'], ['float', 'f_dc_0'], ['float', 'y'], ['float', 'scale_1'], ['float', 'scale_2'],
    ['float', 'rot_1'], ['float', 'rot_2'], ['float', 'rot_3'], ['float', 'f_dc_2'], ['float', 'f_rest_0'],
  ];
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex 2\n${properties.map(([t, n]) => `property ${t} ${n}`).join('\n')}\nend_header\n`;
  const values = [
    [2, 3, 0, 1, 1, 0, 0, 2, Math.log(2), Math.log(3), 0, 0, 0, -2, 0.25],
    [0, -1, Math.log(4), -1, 2, 1, 1, 0, 0, 0, 0, 0, 0, 2, -0.5],
  ];
  const head = new TextEncoder().encode(header);
  const data = new ArrayBuffer(head.length + values.length * properties.length * 4);
  new Uint8Array(data).set(head);
  const view = new DataView(data);
  let offset = head.length;
  for (const row of values) for (const value of row) { view.setFloat32(offset, value, true); offset += 4; }
  const cloud = parseSplatPLY(data);
  assert.equal(cloud.count, 2);
  assert.deepEqual(Array.from(cloud.positions), [1, 2, 3, -1, 0, -1]);
  assert.deepEqual(Array.from(cloud.scales), [1, 2, 3, 4, 1, 1]);
  assert.deepEqual(Array.from(cloud.quats.slice(0, 4)), [1, 0, 0, 0]);
  assert.equal(cloud.colors[0], 0.5);
  assert.ok(Math.abs(cloud.colors[1] - (0.5 + 0.28209479177387814 * 2)) < 1e-6);
  assert.equal(cloud.opacities[0], 0.5);
  assert.equal(cloud.shRest?.[0], 0.25);
  assert.deepEqual(cloud.center, [0, 1, 1]);
  assert.ok(cloud.radius > 0);
});

test('parses ASCII PLY and decodes SH0, scales, opacity, and normalized quaternion', () => {
  const header = `ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty float rot_0\nproperty float rot_1\nproperty float rot_2\nproperty float rot_3\nproperty float scale_0\nproperty float scale_1\nproperty float scale_2\nproperty float opacity\nproperty float f_dc_0\nproperty float f_dc_1\nproperty float f_dc_2\nend_header`;
  const cloud = parseSplatPLY(plyBuffer(header, [[4, 5, 6, 2, 0, 0, 0, 0, 0, 0, Math.log(3), 1, 0, -1]]));
  assert.deepEqual(Array.from(cloud.quats), [1, 0, 0, 0]);
  assert.deepEqual(Array.from(cloud.scales), [1, 1, 1]);
  assert.ok(Math.abs(cloud.opacities[0] - 0.75) < 1e-6);
  assert.ok(Math.abs(cloud.colors[2] - (0.5 - 0.28209479177387814)) < 1e-6);
});

test('reorients z-up positions and orientations', () => {
  const header = `ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty float rot_0\nproperty float rot_1\nproperty float rot_2\nproperty float rot_3\nend_header`;
  const cloud = parseSplatPLY(plyBuffer(header, [[1, 2, 3, 1, 0, 0, 0]]), { upAxis: 'z' });
  assert.deepEqual(Array.from(cloud.positions), [1, 3, -2]);
  assert.ok(Math.abs(cloud.quats[0] - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(cloud.quats[1] + Math.SQRT1_2) < 1e-6);
});

test('sorts splats back-to-front by camera distance using column-major matrices', () => {
  const positions = new Float32Array([0, 0, -1, 0, 0, -5, 3, 0, 0]);
  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(sortSplatsBackToFront(positions, 3, view)), [1, 2, 0]);
});

test('exports Gaussian splat WGSL and WebGL2 shader sources', () => {
  assert.match(SPLAT_RENDER_WGSL, /@vertex fn vs/);
  assert.match(SPLAT_RENDER_WGSL, /@fragment fn fs/);
  assert.match(SPLAT_RENDER_WGSL, /discard/);
  assert.match(SPLAT_GL_VERT, /#version 300 es/);
  assert.match(SPLAT_GL_VERT, /vConic/);
  assert.match(SPLAT_GL_FRAG, /exp\(-0\.5\*q\)/);
  assert.match(SPLAT_RENDER_WGSL, /var<storage, read> order: array<u32>/);
  assert.match(SPLAT_RENDER_WGSL, /shRest: array<f32>/);
  assert.match(SPLAT_RENDER_WGSL, /camera.shBands/);
  assert.match(SPLAT_RENDER_SPECULAR_WGSL, /@location\(1\) specular: vec4f/);
  assert.match(SPLAT_RENDER_SPECULAR_WGSL, /out.specular = vec4f\(0\.0\)/);
  assert.match(SPLAT_GL_VERT, /r2.y\*r2\*scale.z\*scale.z/);
  assert.ok(SPLAT_GL_VERT.includes('r2.z*r2*scale.z*scale.z'));
  assert.match(SPLAT_SORT_KEYS_WGSL, /bitcast<u32>/);
  assert.match(SPLAT_BITONIC_SORT_WGSL, /params.j/);
});

test('async parser accepts byte arrays in headless runtimes', async () => {
  const bytes = new TextEncoder().encode(`ply\nformat ascii 1.0\nelement vertex 0\nend_header\n`);
  assert.equal((await parseSplatPLYAsync(bytes)).count, 0);
});

test('WebGPU pass supports shared depth, external storage, and compute-sort dispatch', () => {
  const buffers: any[] = [], descriptors: any[] = [];
  const device: any = checkGPUBindings({
    queue: { writeBuffer() {} },
    createBuffer: (descriptor: any) => { const buffer = { descriptor, destroyed: false, destroy() { this.destroyed = true; } }; buffers.push(buffer); return buffer; },
    createShaderModule: (descriptor: any) => descriptor, createBindGroupLayout: (descriptor: any) => descriptor,
    createPipelineLayout: (descriptor: any) => descriptor, createRenderPipeline: (descriptor: any) => { descriptors.push(descriptor); return descriptor; },
    createBindGroup: (descriptor: any) => descriptor, createComputePipeline: (descriptor: any) => descriptor,
  });
  const cloud = { count: 1, positions: new Float32Array([0,0,0]), scales: new Float32Array([1,1,1]), quats: new Float32Array([1,0,0,0]), colors: new Float32Array([1,1,1]), opacities: new Float32Array([1]), shRest: null, shBands: 0, center: [0,0,0] as [number,number,number], radius: 0 };
  const pass = createWebGPUSplatPass(device, 'bgra8unorm', cloud, 'depth24plus');
  const external = { destroy() {}, destroyed: false };
  const camera = { view: new Float32Array(16), viewProj: new Float32Array(16), focal: [10,10] as [number,number], viewport: [20,20] as [number,number] };
  pass.render({setPipeline(){},setBindGroup(){},draw(){}},camera,1,{format:'rgba8unorm',samples:4,depthFormat:'depth24plus',specular:true});
  assert.deepEqual(descriptors[0].depthStencil, { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' });
  assert.equal(descriptors[0].multisample.count, 4);
  const pipelineCount=descriptors.length;
  pass.render({setPipeline(){},setBindGroup(){},draw(){}},camera,1,{format:'rgba8unorm',sampleCount:4,depthFormat:'depth24plus',specular:true});
  assert.equal(descriptors.length,pipelineCount,'render pipelines are cached by target configuration');
  pass.render({setPipeline(){},setBindGroup(){},draw(){}},camera,1,{format:'rgba16float'});
  assert.ok(descriptors.some(descriptor=>descriptor.fragment.targets[0].format==='rgba16float'));
  pass.setExternalSplatBuffer(external as any);
  assert.equal(buffers[0].destroyed, true);
  let dispatches = 0;
  const encoder = { beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() { dispatches++; }, end() {} }; } };
  pass.prepareFrame(encoder, camera, camera.viewProj, camera.view, 1);
  assert.ok(dispatches > 0);
  pass.dispose();
  assert.equal(external.destroyed, false);
});

test('allocates and disposes radix buffers only above the count threshold', () => {
  for (const count of [4096, 4097]) {
    const data = new Float32Array(count * 4);
    const cloud = {
      count,
      positions: data,
      scales: data,
      quats: data,
      colors: data,
      opacities: data,
      shRest: null,
      shBands: 0,
      center: [0, 0, 0] as [number, number, number],
      radius: 0,
    };
    const buffers: { label: string; destroyCount: number; destroy(): void }[] = [];
    const device = checkGPUBindings({
      queue: { writeBuffer: () => {} },
      createBuffer: (descriptor: any) => {
        const buffer = {
          label: descriptor.label as string,
          destroyCount: 0,
          destroy() { this.destroyCount++; },
        };
        buffers.push(buffer);
        return buffer;
      },
      createShaderModule: (descriptor: any) => descriptor,
      createBindGroup: (descriptor: any) => descriptor,
      createBindGroupLayout: (descriptor: any) => descriptor,
      createPipelineLayout: (descriptor: any) => descriptor,
      createRenderPipeline: (descriptor: any) => descriptor,
      createComputePipeline: (descriptor: any) => descriptor,
    });

    const pass = createWebGPUSplatPass(device, 'bgra8unorm', cloud);
    assert.equal(buffers.filter((b) => b.label.includes('radix')).length, count > 4096 ? 8 : 0);

    pass.dispose();
    pass.dispose();
    for (const buffer of buffers) {
      assert.equal(buffer.destroyCount, 1, `buffer ${buffer.label} should be destroyed exactly once`);
    }
  }
});

// Naga cannot read `enable subgroups;`, so the shader checks skip such a shader.
// This looks for names that WGSL does not have, which no browser compiles.
test('a device with subgroups sorts a large cloud with shaders that use only names WGSL has', () => {
  const wgslFunctions = new Set(['Add', 'ExclusiveAdd', 'InclusiveAdd', 'All', 'And', 'Any', 'Ballot', 'Broadcast', 'BroadcastFirst', 'Elect',
    'Max', 'Min', 'Mul', 'ExclusiveMul', 'InclusiveMul', 'Or', 'Shuffle', 'ShuffleDown', 'ShuffleUp', 'ShuffleXor', 'Xor'].map((name) => `subgroup${name}`));
  const count = 4097, data = new Float32Array(count * 4), sorts: string[] = [];
  const create = (descriptor: any) => descriptor;
  const device = checkGPUBindings({
    features: new Set(['subgroups']),
    queue: { writeBuffer() {} },
    createBuffer: (descriptor: any) => ({ ...descriptor, destroy() {} }),
    createShaderModule(descriptor: any) { if (descriptor.label.includes('sort')) sorts.push(descriptor.code); return descriptor; },
    createBindGroup: create, createBindGroupLayout: create, createPipelineLayout: create, createRenderPipeline: create, createComputePipeline: create,
  });
  createWebGPUSplatPass(device, 'bgra8unorm', { count, positions: data, scales: data, quats: data, colors: data, opacities: data,
    shRest: null, shBands: 0, center: [0, 0, 0], radius: 0 }).dispose();
  assert.ok(sorts.length >= 2, 'the key shader and the sort were built');
  for (const code of sorts) {
    const unknown = (code.match(/\bsubgroup[A-Z]\w*(?=\s*\()/g) ?? []).filter((name) => !wgslFunctions.has(name));
    assert.deepEqual(unknown, [], 'calls to functions that WGSL does not have');
    for (const name of ['subgroup_invocation_id', 'subgroup_size']) {
      // The name of a built-in value is not a variable. A shader declares one: @builtin(subgroup_size) size: u32.
      const uses = code.replaceAll(`@builtin(${name})`, '').match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
      const declared = new RegExp(`\\b${name}\\s*:`).test(code);
      assert.ok(uses.length === 0 || declared, `${name} is used and not declared`);
    }
  }
});

test('splat buffer reuse, non-power-of-two radix capacity and lower SH bands', () => {
  const n = 4097, data = new Float32Array(n * 4), groups: any[] = [], buffers: any[] = [];
  const writes = new Map<string, any>();
  const create = (descriptor: any) => descriptor;
  const device = checkGPUBindings({
    createBuffer(descriptor: any) { buffers.push(descriptor); return { ...descriptor, destroy() {} }; },
    createBindGroup(descriptor: any) { assert.ok(descriptor.layout); groups.push(descriptor); return {}; },
    createBindGroupLayout: create, createPipelineLayout: create, createShaderModule: create, createComputePipeline: create,
    queue: { writeBuffer(buf: any, _: number, source: any) { writes.set(buf.label, source); } },
  });
  const cloud = { count: n, positions: data, scales: data, quats: data, opacities: data, colors: data,
    center: [0,0,0] as [number,number,number], radius: 1, shBands: 0, shRest: null };
  const pass = createWebGPUSplatPass(device, 'rgba8unorm', cloud);
  assert.equal(buffers.find(b => b.label === 'gaussian-splat-radix-scratch-keys').size, n * 4);
  assert.ok(!buffers.some(b => b.label === 'gaussian-splat-sort-stage-params'));
  assert.ok(!writes.has('gaussian-splat-sh-rest'));
  const a = {}, b = {};
  pass.setExternalSplatBuffer(a);
  pass.setExternalSplatBuffer(b);
  const firstPair = groups.length;
  pass.setExternalSplatBuffer(a);
  pass.setExternalSplatBuffer(b);
  assert.equal(groups.length, firstPair);
  for (let i = 0; i < 3; i++) pass.setExternalSplatBuffer({});
  pass.setExternalSplatBuffer(a);
  assert.equal(groups.length, firstPair + 8);
  const shRest = new Float32Array(n * 9);
  shRest.set([1,2,3,4,5,6,7,8,9]);
  pass.updateCloud({ ...cloud, shRest, shBands: 1 });
  assert.equal(pass.getSHBands(), 1);
  assert.deepEqual(Array.from(writes.get('gaussian-splat-sh-rest').slice(0, 9)), [1,4,7,2,5,8,3,6,9]);
  pass.dispose();
});
