"use strict";

// A stricter WebGPU fake for the GPU-driven tests. On top of the binding check it
// rejects what a real queue rejects at submit time: a pipeline that does not fit
// its pass, and a destroyed buffer or texture that a pass still uses.

const vm = require("node:vm");
const H = require("./runtime-test-harness.ts");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");
const { readBuilt } = require("./built-runtime.ts");

// judge applies two WebGPU rules to a fake device. A render pipeline must match
// the formats and the sample count of its pass, and a submit must not use a
// destroyed buffer or texture. Either fault rejects the whole submit.
function judge(device: any, options: any = {}) {
  const textureOf = new WeakMap<object, any>();
  const submits: any[] = [], waiting: Array<() => void> = [];
  const createTexture = device.createTexture;
  device.createTexture = function (desc: any) {
    const texture = createTexture.call(this, desc), createView = texture.createView;
    texture.createView = function (...a: any[]) { const view = createView.apply(this, a); textureOf.set(view, texture); return view; };
    return texture;
  };
  const createBuffer = device.createBuffer;
  let serial = 0;
  device.createBuffer = function (desc: any) { const b = createBuffer.call(this, desc); b.label = desc?.label; b.serial = serial++; return b; };
  // A real queue reports finished work later, so buffers retire later as well.
  if (options.deferDone !== false) device.queue.onSubmittedWorkDone = () => new Promise<void>((done) => waiting.push(done));
  const create = device.createCommandEncoder;
  device.createCommandEncoder = function (desc: any) {
    const encoder = create.call(this, desc), used = new Set<any>(), problems = new Set<string>(), passes: string[] = [];
    const useGroup = (group: any) => {
      for (const entry of group?.desc?.entries || []) {
        if (entry.resource?.buffer) used.add(entry.resource.buffer);
        else if (entry.resource && textureOf.has(entry.resource)) used.add(textureOf.get(entry.resource));
      }
    };
    const watch = (pass: any, label: string, target: any) => {
      passes.push(label);
      const on = (name: string, see: (...a: any[]) => void) => {
        const fn = pass[name];
        if (typeof fn === "function") pass[name] = function (...a: any[]) { see(...a); return fn.apply(this, a); };
      };
      on("setBindGroup", (_slot, group) => useGroup(group));
      on("setVertexBuffer", (_slot, buffer) => { if (buffer) used.add(buffer); });
      for (const name of ["setIndexBuffer", "drawIndirect", "drawIndexedIndirect", "dispatchWorkgroupsIndirect"]) on(name, (buffer) => used.add(buffer));
      if (!target) return;
      const color = (target.colorAttachments || []).filter(Boolean).map((a: any) => textureOf.get(a.view));
      const depth = textureOf.get(target.depthStencilAttachment?.view);
      for (const t of [...color, depth]) if (t) used.add(t);
      const formats = color.map((t: any) => t?.desc.format || "canvas");
      const samples = color.concat(depth ? [depth] : []).map((t: any) => t?.desc.sampleCount || 1)[0] || 1;
      const fits = (p: any) => {
        const want = (p?.desc?.fragment?.targets || []).map((t: any) => t && t.format), count = p?.desc?.multisample?.count || 1;
        const same = want.length === formats.length && want.every((f: any, i: number) => formats[i] === "canvas" || f === formats[i]);
        if (!same || count !== samples) problems.add(`pass "${label}" (${formats.join("+") || "depth only"}, ${samples} sample) cannot run pipeline "${p?.desc?.label}" (${want.join("+") || "depth only"}, ${count} sample)`);
      };
      on("setPipeline", fits);
      on("executeBundles", (list) => {
        for (const bundle of Array.isArray(list) ? list : [list]) {
          for (const p of bundle?.recorded?.pipelines || []) fits(p);
          for (const g of bundle?.recorded?.bindGroups || []) useGroup(g.group);
        }
      });
    };
    const beginRender = encoder.beginRenderPass, beginCompute = encoder.beginComputePass, finish = encoder.finish;
    encoder.beginRenderPass = function (d: any) { const pass = beginRender.call(this, d); watch(pass, d?.label || "render", d); return pass; };
    encoder.beginComputePass = function (d: any) { const pass = beginCompute.call(this, d); watch(pass, d?.label || "compute", null); return pass; };
    encoder.finish = function (...a: any[]) { const out = finish.apply(this, a); out.judged = { used, problems, passes }; return out; };
    return encoder;
  };
  const submit = device.queue.submit;
  device.queue.submit = function (list: any) {
    const passes: string[] = [], problems: string[] = [];
    for (const { judged } of Array.from(list || []) as any[]) {
      if (!judged) continue;
      passes.push(...judged.passes); problems.push(...judged.problems);
      for (const r of judged.used) if (r.destroyed) problems.push(`uses destroyed ${r.__kind} "${r.label || r.desc?.label || r.desc?.format}" (${r.size ?? "?"} bytes)`);
    }
    submits.push({ passes, problems });
    return submit.apply(this, arguments as any);
  };
  return {
    submits, textureOf,
    finishWork() { for (const done of waiting.splice(0)) done(); },
    take() { return submits.splice(0); },
  };
}

const draws = (pass: any) => [...pass.draws, ...pass.drawIndexeds, ...pass.drawIndirects, ...pass.drawIndexedIndirects];

async function harness(options: any = {}) {
  let court: any; const uploads: any[] = [], all: any[] = [];
  const h = await H.createBoardWebGPUHarness({
    fresh: true,
    configureDevice(device: any) {
      checkGPUBindings(device);
      Object.assign(device.limits, options.limits || {});
      court = judge(device, options);
      const createBuffer = device.createBuffer;
      device.createBuffer = function (d: any) { const b = createBuffer.call(this, d); all.push(b); return b; };
      const write = device.queue.writeBuffer;
      device.queue.writeBuffer = function (buffer: any, offset: any, data: any, from = 0, size: any) {
        const unit = data.BYTES_PER_ELEMENT || 1, bytes = (size ?? data.byteLength / unit - from) * unit;
        const src = new Uint8Array(data.buffer || data, (data.byteOffset || 0) + from * unit, bytes).slice();
        // Keep what the GPU would hold, so a test can run a shader's own test on it.
        buffer.shadow ||= new Uint8Array(buffer.size || 0);
        if (offset + bytes <= buffer.shadow.length) buffer.shadow.set(src, offset);
        uploads.push({ label: buffer.label, offset, bytes });
        return write.call(this, buffer, offset, data, from, size);
      };
    },
    fakeDeviceOptions: { timestampQuery: true, ...(options.device || {}) },
  });
  const realm: any = vm.runInContext("({ Float32Array, Uint32Array })", h.env.context);
  const floats = (v: any) => new realm.Float32Array(v), api = h.env.context.__gosx_scene3d_api;
  h.canvas.width = h.canvas.height = options.size || 64;
  const at = (count: number, x = 0, z = 0) => { const t = floats(count * 16); for (let i = 0; i < count; i++) t.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x + i, 0, z, 1], i * 16); return t; };
  const batch = (id: string, count: number, transforms = at(count), extra: any = {}) => ({
    id, count, materialIndex: 0, castShadow: false, receiveShadow: true, pickable: true,
    vertices: { positions: floats([-1, -1, 0, 1, -1, 0, 0, 1, 0]), normals: floats([0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: floats(6), tangents: floats([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), count: 3 },
    transforms, _instanceStreamBuffer: transforms, _instanceStreamRevision: 1, _gosxTransformChange: { revision: 1, baseRevision: 0, full: true, ranges: [] },
    sourceObjectIndices: realm.Uint32Array.from({ length: count }, (_: any, i: any) => i), ...extra,
  });
  const camera = (o: any = {}) => ({ x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200, ...o });
  const bundle = (objects: any[], state: any, cam: any) => {
    const w = h.canvas.width, b = api.createSceneRenderBundle(w, h.canvas.height, "#000", cam, objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true }, state);
    return b;
  };
  let now = 0;
  const show = async (b: any) => {
    h.fake.state.renderPasses.length = 0; h.fake.state.computePasses.length = 0; uploads.length = 0;
    h.renderer.render(b, { width: h.canvas.width, height: h.canvas.height }, { nowMS: (now += 16), active: true });
    await H.flushAsyncWork(); court.finishWork(); await H.flushAsyncWork();
    return court.take();
  };
  // frame draws a list of hand-made batches.
  const frame = (batches: any[], patch: (b: any) => void = () => {}) => {
    const b = bundle([], null, camera());
    b.instancedMeshes = batches.map((x) => Object.assign({}, x)); b.materials = [{ color: "#ff8800", kind: "standard" }];
    b.gpuDriven = { occlusion: Boolean(options.occlusion), shadowCulling: true };
    patch(b);
    return show(b);
  };
  const passNamed = (label: string) => h.fake.state.renderPasses.find((p: any) => p.descriptor?.label === label);
  const attr = (n: string) => h.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-" + n);
  return { h, api, court, uploads, buffers: all, floats, at, batch, bundle, camera, show, frame, passNamed, attr };
}
const rejected = (submits: any[]) => submits.filter((s) => s.problems.length);

module.exports = { harness, judge, rejected, draws, H, readBuilt };
