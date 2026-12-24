import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const DEFORMABLE_TS = path.join(REPO_ROOT, "client/runtime/scene3d/deformable-wgpu.ts");
const HOST_TS = path.join(REPO_ROOT, "client/runtime/scene3d/deformable-host-wgpu.ts");

const GPU_BUFFER_USAGE = {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
};

type Descriptor = {
  label?: string;
  code?: string;
  timestampWrites?: unknown;
  compute?: { entryPoint: string };
  vertex?: { entryPoint: string };
  fragment?: { entryPoint: string; targets: { format: string }[] };
  [key: string]: unknown;
};
type BufferDescriptor = Descriptor & { size: number; usage: number };
type MockObject = { id: number; desc: Descriptor };
type MockBuffer = MockObject & { label?: string; size: number; usage: number; destroyed: boolean };
type MockComputePipeline = MockObject & { entryPoint?: string };
type MockRenderPipeline = MockObject & { vertexEntry?: string; fragmentEntry?: string };
type BufferCopy = { src: MockBuffer; srcOff: number; dst: MockBuffer; dstOff: number; size: number };
type BufferWrite = { buf: MockBuffer; offset: number; byteLength: number; bytes: Uint8Array };
type GPUCommandBuffer = { encoderId: number };
type Dispatch = [number, number, number];

type ComputeRecord = { label?: string; hasTimestampWrites: boolean; passDesc: Descriptor; pipeline: MockComputePipeline | null; bindGroups: {idx: number; bg: MockObject}[]; dispatches: Dispatch[]; ended: boolean };
type RenderRecord = { label?: string; hasTimestampWrites: boolean; passDesc: Descriptor; pipeline: MockRenderPipeline | null; bindGroups: {idx: number; bg: MockObject}[]; vertexBuffers: {slot: number; buf: MockBuffer}[]; indexBuffer: {buf: MockBuffer; format: string} | null; draws: {kind: string; indexCount: number; instanceCount: number}[]; ended: boolean };

function makeMockWebGPUDevice(opts: { timestampQuery?: boolean } = {}) {
  const state = {
    shaderModules: [] as MockObject[],
    pipelines: [] as MockComputePipeline[],
    renderPipelines: [] as MockRenderPipeline[],
    buffers: [] as MockBuffer[],
    bindGroups: [] as MockObject[],
    computePasses: [] as ComputeRecord[],
    renderPasses: [] as RenderRecord[],
    copies: [] as BufferCopy[],
    encoders: [] as MockObject[],
    submits: [] as GPUCommandBuffer[][],
    writeBufferCalls: [] as BufferWrite[],
    destroyed: [] as MockBuffer[],
    mapAsyncCalls: 0,
  };
  let nextId = 1;
  const features = new Set(opts.timestampQuery ? ["timestamp-query"] : []);

  const device = checkGPUBindings({
    features,
    limits: {
      minStorageBufferOffsetAlignment: 256,
      maxStorageBuffersPerShaderStage: 8,
    },
    queue: {
      writeBuffer(buf: MockBuffer, offset: number, data: ArrayBuffer | ArrayBufferView) {
        let bytes;
        if (data instanceof ArrayBuffer) {
          bytes = new Uint8Array(data.slice(0));
        } else {
          bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        }
        state.writeBufferCalls.push({ buf, offset, byteLength: bytes.byteLength, bytes });
      },
      submit(cbs: GPUCommandBuffer[]) {
        state.submits.push(cbs);
      },
    },
    createShaderModule(desc: Descriptor) {
      const m = { id: nextId++, desc };
      state.shaderModules.push(m);
      return m;
    },
    createComputePipeline(desc: Descriptor) {
      const p = {
        id: nextId++,
        desc,
        entryPoint: desc.compute?.entryPoint,
        getBindGroupLayout(idx: number) {
          return { pipelineId: p.id, group: idx };
        },
      };
      state.pipelines.push(p);
      return p;
    },
    createRenderPipeline(desc: Descriptor) {
      const p = {
        id: nextId++,
        desc,
        vertexEntry: desc.vertex?.entryPoint,
        fragmentEntry: desc.fragment?.entryPoint,
        getBindGroupLayout(idx: number) {
          return { pipelineId: p.id, group: idx };
        },
      };
      state.renderPipelines.push(p);
      return p;
    },
    createBuffer(desc: BufferDescriptor) {
      const b = {
        id: nextId++,
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        desc,
        destroyed: false,
        mapAsync() {
          state.mapAsyncCalls++;
          throw new Error("zero CPU readback violated: mapAsync must never be called");
        },
        destroy() {
          this.destroyed = true;
          state.destroyed.push(this);
        },
      };
      state.buffers.push(b);
      return b;
    },
    createBindGroup(desc: Descriptor) {
      const bg = { id: nextId++, desc };
      state.bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder(desc: Descriptor = {}) {
      const enc = {
        id: nextId++,
        desc,
        passes: [] as ComputeRecord[],
        renderPasses: [] as RenderRecord[],
        copies: [] as BufferCopy[],
        finished: false,
        copyBufferToBuffer(src: MockBuffer, srcOff: number, dst: MockBuffer, dstOff: number, size: number) {
          const rec = { src, srcOff, dst, dstOff, size };
          enc.copies.push(rec);
          state.copies.push(rec);
        },
        beginComputePass(passDesc: Descriptor = {}) {
          const rec: ComputeRecord = {
            label: passDesc.label,
            hasTimestampWrites:
              Object.prototype.hasOwnProperty.call(passDesc, "timestampWrites") &&
              passDesc.timestampWrites != null,
            passDesc,
            pipeline: null,
            bindGroups: [],
            dispatches: [],
            ended: false,
          };
          enc.passes.push(rec);
          state.computePasses.push(rec);
          return {
            setPipeline(p: MockComputePipeline) {
              rec.pipeline = p;
            },
            setBindGroup(idx: number, bg: MockObject) {
              rec.bindGroups.push({ idx, bg });
            },
            dispatchWorkgroups(x: number, y = 1, z = 1) {
              rec.dispatches.push([x, y, z]);
            },
            end() {
              rec.ended = true;
            },
          };
        },
        beginRenderPass(passDesc: Descriptor = {}) {
          const rec: RenderRecord = {
            label: passDesc.label,
            hasTimestampWrites:
              Object.prototype.hasOwnProperty.call(passDesc, "timestampWrites") &&
              passDesc.timestampWrites != null,
            passDesc,
            pipeline: null,
            bindGroups: [],
            vertexBuffers: [],
            indexBuffer: null,
            draws: [],
            ended: false,
          };
          enc.renderPasses.push(rec);
          state.renderPasses.push(rec);
          return {
            setPipeline(p: MockRenderPipeline) {
              rec.pipeline = p;
            },
            setBindGroup(idx: number, bg: MockObject) {
              rec.bindGroups.push({ idx, bg });
            },
            setVertexBuffer(slot: number, buf: MockBuffer) {
              rec.vertexBuffers.push({ slot, buf });
            },
            setIndexBuffer(buf: MockBuffer, format: string) {
              rec.indexBuffer = { buf, format };
            },
            drawIndexed(indexCount: number, instanceCount = 1) {
              rec.draws.push({ kind: "indexed", indexCount, instanceCount });
            },
            end() {
              rec.ended = true;
            },
          };
        },
        finish() {
          enc.finished = true;
          return { encoderId: enc.id, desc: enc.desc, passCount: enc.passes.length };
        },
      };
      state.encoders.push(enc);
      return enc;
    },
  });
  return { device, state };
}

function loadDeformableChunk(deviceOpts?: Parameters<typeof makeMockWebGPUDevice>[0]) {
  const defCode = ts.transpileModule(fs.readFileSync(DEFORMABLE_TS, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const hostCode = ts.transpileModule(fs.readFileSync(HOST_TS, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const mock = makeMockWebGPUDevice(deviceOpts);
  const ctx = vm.createContext({
    window: {},
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Map,
    Set,
    JSON,
    Error,
    ArrayBuffer,
    DataView,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Uint32Array,
    Float32Array,
    TextDecoder,
    TextEncoder,
    GPUBufferUsage: GPU_BUFFER_USAGE,
    console,
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.runInContext(defCode, ctx, { filename: DEFORMABLE_TS });
  vm.runInContext(hostCode, ctx, { filename: HOST_TS });
  return { ctx, mock, api: ctx.window.__gosx_scene3d_deformable_api };
}

function float32ToHalf(value: number) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  const bits = new Uint32Array(buf)[0];
  const sign = (bits >>> 16) & 0x8000;
  const exp = ((bits >>> 23) & 0xff) - 127 + 15;
  let mant = bits & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - exp;
    let half = mant >>> shift;
    if (((mant >>> (shift - 1)) & 1) !== 0) half++;
    return (sign | half) & 0xffff;
  }
  if (exp >= 0x1f) {
    if (mant === 0) return sign | 0x7c00;
    return sign | 0x7c00 | (mant >>> 13);
  }
  let halfExp = exp << 10;
  let halfMant = mant >>> 13;
  if ((mant & 0x00001000) !== 0) {
    halfMant++;
    if ((halfMant & 0x0400) !== 0) {
      halfMant = 0;
      halfExp += 0x0400;
      if (halfExp >= 0x7c00) halfExp = 0x7c00;
    }
  }
  return (sign | halfExp | halfMant) & 0xffff;
}

function float32ToBF16(value: number) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  const bits = new Uint32Array(buf)[0];
  const roundingBias = 0x7fff + ((bits >>> 16) & 1);
  return ((bits + roundingBias) >>> 16) & 0xffff;
}

type TensorSpec = [name: string, shape: number[]];
type ModelEncoding = "fp32" | "fp16" | "q8";

function encodeMLL<T extends object>(config: T, specs: TensorSpec[], dtype: ModelEncoding) {
  const expected: Record<string, Float32Array> = {};
  specs.forEach(([name, shape], sIdx) => {
    const count = shape.reduce((a, b) => a * b, 1);
    const vals = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const raw = ((i + 1) * (sIdx + 3)) % 29 - 14;
      vals[i] = raw * 0.0625;
    }
    expected[name] = vals;
  });

  const sorted = specs.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const enc = new TextEncoder();
  const strings = [""];
  const strIndex = new Map([["", 0]]);
  const intern = (s: string) => {
    const existing = strIndex.get(s);
    if (existing !== undefined) return existing;
    const idx = strings.length;
    strings.push(s);
    strIndex.set(s, idx);
    return idx;
  };
  const tensorMeta = [];
  const tensorScales: Record<string, number> = {};
  const tensorRowScales: Record<string, number[]> = {};
  const logicalDTypes: Record<string, string> = {};

  for (const [name, shape] of sorted) {
    const nameIdx = intern(name);
    const vals = expected[name];
    let mllDType;
    let body;
    if (dtype === "fp32") {
      mllDType = 10;
      body = new Uint8Array(vals.length * 4);
      const dv = new DataView(body.buffer);
      for (let i = 0; i < vals.length; i++) dv.setFloat32(i * 4, vals[i], true);
    } else if (dtype === "fp16") {
      mllDType = 9;
      body = new Uint8Array(vals.length * 2);
      const dv = new DataView(body.buffer);
      for (let i = 0; i < vals.length; i++) dv.setUint16(i * 2, float32ToHalf(vals[i]), true);
    } else {
      if (shape.length === 2 && shape[0] > 1) {
        mllDType = 13;
        logicalDTypes[name] = "q8";
        const rows = shape[0];
        const cols = shape[1];
        body = new Uint8Array(rows * cols);
        const rScales = [];
        for (let r = 0; r < rows; r++) {
          let maxAbs = 0;
          for (let c = 0; c < cols; c++) maxAbs = Math.max(maxAbs, Math.abs(vals[r * cols + c]));
          const sc = maxAbs > 0 ? maxAbs / 127.0 : 0;
          rScales.push(sc);
          for (let c = 0; c < cols; c++) {
            const q = sc > 0 ? Math.max(-127, Math.min(127, Math.round(vals[r * cols + c] / sc))) : 0;
            body[r * cols + c] = q & 0xff;
          }
        }
        tensorRowScales[name] = rScales;
      } else if (shape.length === 2) {
        mllDType = 13;
        logicalDTypes[name] = "q8";
        body = new Uint8Array(vals.length);
        let maxAbs = 0;
        for (let i = 0; i < vals.length; i++) maxAbs = Math.max(maxAbs, Math.abs(vals[i]));
        const sc = maxAbs > 0 ? maxAbs / 127.0 : 0;
        tensorScales[name] = sc;
        for (let i = 0; i < vals.length; i++) {
          const q = sc > 0 ? Math.max(-127, Math.min(127, Math.round(vals[i] / sc))) : 0;
          body[i] = q & 0xff;
        }
      } else {
        mllDType = 10;
        body = new Uint8Array(vals.length * 4);
        const dv = new DataView(body.buffer);
        for (let i = 0; i < vals.length; i++) dv.setFloat32(i * 4, vals[i], true);
      }
    }
    tensorMeta.push({ nameIdx, dtype: mllDType, shape, body });
  }

  const strgLenTotal = strings.reduce((acc, s) => acc + 4 + enc.encode(s).length, 4);
  const strgBody = new Uint8Array(strgLenTotal);
  const strgDV = new DataView(strgBody.buffer);
  strgDV.setUint32(0, strings.length, true);
  let sp = 4;
  for (const s of strings) {
    const sb = enc.encode(s);
    strgDV.setUint32(sp, sb.length, true);
    sp += 4;
    strgBody.set(sb, sp);
    sp += sb.length;
  }

  let headerSize = 4;
  for (const t of tensorMeta) headerSize += 4 + 1 + 4 + 8 * t.shape.length + 8 + 8 + 4;
  const headerEnd = Math.ceil(headerSize / 64) * 64;
  let cursor = headerEnd;
  const bodyOffsets: number[] = [];
  for (const t of tensorMeta) {
    bodyOffsets.push(cursor);
    cursor += Math.ceil(t.body.byteLength / 64) * 64;
  }
  const tnsrBody = new Uint8Array(cursor);
  const tnsrDV = new DataView(tnsrBody.buffer);
  tnsrDV.setUint32(0, tensorMeta.length, true);
  let tp = 4;
  const putU64 = (dv: DataView, off: number, val: number) => {
    dv.setUint32(off, val >>> 0, true);
    dv.setUint32(off + 4, Math.floor(val / 4294967296) >>> 0, true);
  };
  tensorMeta.forEach((t, idx) => {
    tnsrDV.setUint32(tp, t.nameIdx, true); tp += 4;
    tnsrBody[tp++] = t.dtype;
    tnsrDV.setUint32(tp, t.shape.length, true); tp += 4;
    for (const d of t.shape) { putU64(tnsrDV, tp, d); tp += 8; }
    putU64(tnsrDV, tp, bodyOffsets[idx]); tp += 8;
    putU64(tnsrDV, tp, t.body.byteLength); tp += 8;
    tp += 4;
    tnsrBody.set(t.body, bodyOffsets[idx]);
  });

  const xwgtBody = enc.encode(JSON.stringify({
    version: "manta/weights/v0alpha1",
    logical_tensor_dtypes: logicalDTypes,
    tensor_scales: tensorScales,
    tensor_row_scales: tensorRowScales,
  }));
  const xndoBody = enc.encode(JSON.stringify(config));

  const sections = [
    { tag: "STRG", body: strgBody, flags: 1 },
    { tag: "TNSR", body: tnsrBody, flags: 1 | 16 },
    { tag: "XWGT", body: xwgtBody, flags: 2 | 32 },
    { tag: "XNDO", body: xndoBody, flags: 2 | 32 },
  ];

  const dirEnd = 24 + sections.length * 64;
  let secCursor = dirEnd;
  const secOffsets: number[] = [];
  for (const s of sections) {
    secOffsets.push(secCursor);
    secCursor += s.body.byteLength;
  }

  const file = new Uint8Array(secCursor);
  const fdv = new DataView(file.buffer);
  file[0] = 0x4d; file[1] = 0x4c; file[2] = 0x4c; file[3] = 0x00;
  fdv.setUint16(4, (1 << 8) | 0, true);
  file[6] = 0x03;
  file[7] = 0;
  putU64(fdv, 8, file.byteLength);
  fdv.setUint32(16, sections.length, true);
  file[20] = 0;

  sections.forEach((s, idx) => {
    const base = 24 + idx * 64;
    for (let k = 0; k < 4; k++) file[base + k] = s.tag.charCodeAt(k);
    putU64(fdv, base + 4, secOffsets[idx]);
    putU64(fdv, base + 12, s.body.byteLength);
    fdv.setUint16(base + 52, s.flags, true);
    fdv.setUint16(base + 54, 1, true);
    file.set(s.body, secOffsets[idx]);
  });

  return { bytes: file, config, expected, specs };
}

function buildSyntheticNeDOV4MLL(latentDim: number, dtype: ModelEncoding = "q8") {
  const h = latentDim;
  const h4 = 4 * h;
  const config = {
    arch: "nedo_v4",
    latent_dim: h,
    k_his: 4,
    input_dim: 31,
    activation: "gelu_tanh",
    layer_norm_eps: 1e-5,
    scale_init: 0.25,
    rms_eps: 1e-8,
    max_log_scale_delta: 0.5,
    scale_min: 1e-4,
    scale_max: 2.0,
    num_agg_layers: 4,
    laplacian_agg: true,
    global_context: true,
    local_scale: true,
    local_scale_max: 2.0,
    curvature_precond: true,
    edge_weight_agg: true,
    residual_skip: true,
  };
  const specs: TensorSpec[] = [
    ["enc.w1", [h, 31]], ["enc.b1", [h]],
    ["enc.w2", [h, h]], ["enc.b2", [h]],
  ];
  for (let l = 0; l < 4; l++) {
    const prefix = l === 0 ? "agg." : "agg." + l + ".";
    specs.push(
      [prefix + "ln.weight", [3 * h]], [prefix + "ln.bias", [3 * h]],
      [prefix + "w1", [h4, 3 * h]], [prefix + "b1", [h4]],
      [prefix + "w2", [h, h4]], [prefix + "b2", [h]],
    );
  }
  specs.push(
    ["dir.ln.weight", [h]], ["dir.ln.bias", [h]],
    ["dir.w1", [h, h]], ["dir.b1", [h]],
    ["dir.w2", [5, h]], ["dir.b2", [5]],
    ["scale.ln.weight", [h]], ["scale.ln.bias", [h]],
    ["scale.w1", [h, h]], ["scale.b1", [h]],
    ["scale.w2", [1, h]], ["scale.b2", [1]],
  );
  return encodeMLL(config, specs, dtype);
}

function buildSyntheticSafetensors(latentDim: number, dtype = "BF16") {
  const { config, expected, specs } = buildSyntheticNeDOV4MLL(latentDim, "fp32");
  const headerObj: Record<string, object> = {
    __metadata__: {
      arch: config.arch,
      activation: config.activation,
      scale_init: String(config.scale_init),
    },
  };
  const chunks = [];
  let off = 0;
  for (const [name, shape] of specs) {
    const vals = expected[name];
    let raw;
    if (dtype === "F32") {
      raw = new Uint8Array(vals.length * 4);
      const dv = new DataView(raw.buffer);
      for (let i = 0; i < vals.length; i++) dv.setFloat32(i * 4, vals[i], true);
    } else if (dtype === "F16") {
      raw = new Uint8Array(vals.length * 2);
      const dv = new DataView(raw.buffer);
      for (let i = 0; i < vals.length; i++) dv.setUint16(i * 2, float32ToHalf(vals[i]), true);
    } else {
      raw = new Uint8Array(vals.length * 2);
      const dv = new DataView(raw.buffer);
      for (let i = 0; i < vals.length; i++) dv.setUint16(i * 2, float32ToBF16(vals[i]), true);
    }
    headerObj[name] = { dtype, shape, data_offsets: [off, off + raw.byteLength] };
    chunks.push(raw);
    off += raw.byteLength;
  }
  const enc = new TextEncoder();
  const hBytes = enc.encode(JSON.stringify(headerObj));
  const out = new Uint8Array(8 + hBytes.byteLength + off);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, hBytes.byteLength >>> 0, true);
  dv.setUint32(4, 0, true);
  out.set(hBytes, 8);
  let p = 8 + hBytes.byteLength;
  for (const c of chunks) {
    out.set(c, p);
    p += c.byteLength;
  }
  return { bytes: out, config, expected };
}

function makeClothGrid3x3() {
  const positions = new Float32Array(9 * 3);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const idx = (r * 3 + c) * 3;
      positions[idx + 0] = c - 1.0;
      positions[idx + 1] = 1.0;
      positions[idx + 2] = r - 1.0;
    }
  }
  const tris = [];
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 2; c++) {
      const a = r * 3 + c;
      const b = a + 1;
      const d = a + 3;
      const e = d + 1;
      tris.push(a, d, b, b, d, e);
    }
  }
  return { positions, triangles: new Uint32Array(tris), pinned: new Uint32Array([0, 1, 2]) };
}

function makeBipyramidTetMesh() {
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 0, 1,
    0, 1, 0,
    0, -1, 0,
  ]);
  const tets = new Uint32Array([
    0, 1, 3, 2,
    0, 2, 4, 1,
  ]);
  return { positions, tets, pinned: new Uint32Array([3]) };
}

test("deformable runtime modules register __gosx_scene3d_deformable_api", () => {
  const { api } = loadDeformableChunk();
  assert.ok(api, "window.__gosx_scene3d_deformable_api must be defined");
  assert.equal(api.METAL_MAX_COMPUTE_PASSES_PER_CB, 48);
  assert.equal(api.COLLIDER_RECORD_BYTES, 48);
  assert.equal(api.NEDO_UNIFORM_BYTES, 144);
  for (const fn of [
    "parseNeDOMLL",
    "buildDefaultNeDOWeights",
    "buildClothMeshData",
    "buildTetMeshData",
    "createDeformableSystem",
    "createDeformableHost",
    "_packDeformableColliders",
  ]) {
    assert.equal(typeof api[fn], "function", `api.${fn} must be a function`);
  }

  const def32 = api.buildDefaultNeDOWeights(32);
  assert.equal(def32.config.arch, "nedo_v4");
  assert.equal(def32.config.latent_dim, 32);
  assert.equal(def32.config.input_dim, 31);
  assert.equal(def32.paramCount, 71462);
  assert.equal(def32.packedWeights.length, 71462);
  assert.equal(def32.offsets.totalElements, 71462);
});

test("parseNeDOMLL decodes sealed MLL payloads in FP32, FP16, Q8, and safetensors", () => {
  const { api } = loadDeformableChunk();

  const mllF32 = buildSyntheticNeDOV4MLL(8, "fp32");
  const pF32 = api.parseNeDOMLL(mllF32.bytes.buffer);
  assert.equal(pF32.format, "mll");
  assert.equal(pF32.config.arch, "nedo_v4");
  assert.equal(pF32.config.latent_dim, 8);
  assert.equal(pF32.config.scale_init, 0.25);
  assert.equal(pF32.paramCount, 5006);
  assert.equal(pF32.byteLength, mllF32.bytes.byteLength);
  for (let i = 0; i < mllF32.expected["enc.w1"].length; i++) {
    assert.equal(pF32.packedWeights[pF32.offsets.encW1 + i], mllF32.expected["enc.w1"][i]);
  }
  for (let i = 0; i < mllF32.expected["dir.w2"].length; i++) {
    assert.equal(pF32.packedWeights[pF32.offsets.dirW2 + i], mllF32.expected["dir.w2"][i]);
  }

  const mllF16 = buildSyntheticNeDOV4MLL(8, "fp16");
  const pF16 = api.parseNeDOMLL(mllF16.bytes);
  assert.equal(pF16.format, "mll");
  assert.equal(pF16.storageDTypes["enc.w1"], "f16");
  for (let i = 0; i < pF32.packedWeights.length; i++) {
    assert.ok(Math.abs(pF16.packedWeights[i] - pF32.packedWeights[i]) < 1e-4);
  }

  const mllQ8 = buildSyntheticNeDOV4MLL(8, "q8");
  const pQ8 = api.parseNeDOMLL(mllQ8.bytes);
  assert.equal(pQ8.format, "mll");
  assert.equal(pQ8.storageDTypes["agg.w1"], "q8");
  assert.equal(pQ8.storageDTypes["scale.w2"], "q8");
  assert.equal(pQ8.storageDTypes["enc.b1"], "f32");
  for (let i = 0; i < pF32.packedWeights.length; i++) {
    assert.ok(Math.abs(pQ8.packedWeights[i] - pF32.packedWeights[i]) < 0.02);
  }

  const st = buildSyntheticSafetensors(8, "BF16");
  const pST = api.parseNeDOMLL(st.bytes, JSON.stringify({ latent_dim: 8, k_his: 4, input_dim: 31, scale_init: 0.5 }));
  assert.equal(pST.format, "safetensors");
  assert.equal(pST.config.k_his, 4);
  assert.equal(pST.config.input_dim, 31);
  assert.equal(pST.config.scale_init, 0.5);
  for (let i = 0; i < pF32.packedWeights.length; i++) {
    assert.ok(Math.abs(pST.packedWeights[i] - pF32.packedWeights[i]) < 0.02);
  }

  for (const legacySuffix of ["v1", "v2", "v3", "v2_newton"]) {
    const legacyArch = ["nedo", legacySuffix].join("_");
    const legacy = encodeMLL({ ...mllF32.config, arch: legacyArch }, mllF32.specs, "fp32");
    assert.throws(() => api.parseNeDOMLL(legacy.bytes), /unsupported NeDO arch/);
  }
});

test("the served EOS assets are canonical NeDO v4 checkpoints", () => {
  const { api } = loadDeformableChunk();
  const parseReal = (name: string) => {
    const bytes = fs.readFileSync(path.join(REPO_ROOT, "examples/gosx-docs/public/models", name));
    return api.parseNeDOMLL(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  };

  const v4_96 = parseReal("eos-nedo-v4-96-q8.mll");
  assert.equal(v4_96.format, "mll");
  assert.equal(v4_96.config.arch, "nedo_v4");
  assert.equal(v4_96.config.latent_dim, 96);
  assert.equal(v4_96.config.k_his, 4);
  assert.equal(v4_96.config.input_dim, 31);
  assert.equal(v4_96.config.num_agg_layers, 4);
  assert.equal(v4_96.config.laplacian_agg, true);
  assert.equal(v4_96.config.global_context, true);
  assert.equal(v4_96.config.local_scale, true);
  assert.equal(v4_96.config.curvature_precond, true);
  assert.equal(v4_96.config.edge_weight_agg, true);
  assert.equal(v4_96.config.residual_skip, true);
  assert.equal(v4_96.paramCount, 626022);
  for (let i = 0; i < v4_96.packedWeights.length; i++) {
    assert.ok(Number.isFinite(v4_96.packedWeights[i]!), `eos-nedo-v4-96 packedWeights[${i}] must be finite`);
  }

  const v4_32 = parseReal("eos-nedo-v4-32-q8.mll");
  assert.equal(v4_32.format, "mll");
  assert.equal(v4_32.config.arch, "nedo_v4");
  assert.equal(v4_32.config.latent_dim, 32);
  assert.equal(v4_32.config.k_his, 4);
  assert.equal(v4_32.config.input_dim, 31);
  assert.equal(v4_32.config.num_agg_layers, 4);
  assert.equal(v4_32.config.laplacian_agg, true);
  assert.equal(v4_32.config.global_context, true);
  assert.equal(v4_32.config.local_scale, true);
  assert.equal(v4_32.config.curvature_precond, true);
  assert.equal(v4_32.config.edge_weight_agg, true);
  assert.equal(v4_32.config.residual_skip, true);
  assert.equal(v4_32.paramCount, 71462);
  for (let i = 0; i < v4_32.packedWeights.length; i++) {
    assert.ok(Number.isFinite(v4_32.packedWeights[i]!), `eos-nedo-v4-32 packedWeights[${i}] must be finite`);
  }
});

test("buildClothMeshData and buildTetMeshData build exact CSR, rest geometry, and hinge/tet counts", () => {
  const { api } = loadDeformableChunk();

  const { positions: cPos, triangles: cTri, pinned: cPin } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(cPos, cTri, cPin);
  assert.equal(cloth.kind, "cloth");
  assert.equal(cloth.numVerts, 9);
  assert.equal(cloth.numTris, 8);
  assert.equal(cloth.numHinges, 8);
  assert.equal(cloth.triRowPtr.length, 10);
  assert.equal(cloth.triRowPtr[9], 24);
  assert.equal(cloth.hingeRowPtr[9], 32);
  assert.equal(cloth.csrRowPtr[5] - cloth.csrRowPtr[4], 6);
  const totalArea = (cloth.triArea as Float32Array).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(totalArea - 4.0) < 1e-5);
  assert.equal(cloth.invMass[0], 0);
  assert.equal(cloth.invMass[1], 0);
  assert.equal(cloth.invMass[2], 0);
  for (let i = 3; i < 9; i++) assert.ok(cloth.invMass[i] > 0);
  for (let h = 0; h < cloth.numHinges; h++) {
    assert.ok(Math.abs(cloth.hingeState[h * 4]) < 1e-5);
    assert.ok(cloth.hingeWeight[h] > 0);
  }

  const { positions: tPos, tets: tIdx, pinned: tPin } = makeBipyramidTetMesh();
  const tet = api.buildTetMeshData(tPos, tIdx, tPin);
  assert.equal(tet.kind, "softbody");
  assert.equal(tet.numVerts, 5);
  assert.equal(tet.numTets, 2);
  assert.equal(tet.numTris, 6);
  assert.equal(tet.tetRowPtr.length, 6);
  assert.equal(tet.tetRowPtr[5], 8);
  const totalVol = (tet.tetVol as Float32Array).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(totalVol - 1 / 3) < 1e-5);
  assert.equal(tet.invMass[3], 0);
  assert.ok(tet.invMass[0] > 0 && tet.invMass[4] > 0);
});

test("nedo_global_mean uses bounded ordered 32-read blocks with scalar f32 tails", () => {
  const { api, mock } = loadDeformableChunk();
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);
  api.createDeformableSystem(mock.device, cloth, {
    substeps: 1,
    iterations: 1,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim: 32,
  });
  const module = mock.state.shaderModules.find(
    (m) => typeof m.desc.code === "string" && m.desc.code.includes("fn nedo_global_mean"),
  );
  if (!module) throw new Error("missing nedo_global_mean shader module");
  const code = module.desc.code as string;
  assert.ok(code.includes('@workgroup_size(32, 1, 1)\nfn nedo_global_mean'));
  const body = code.match(/fn nedo_global_mean\([\s\S]*?\n\}/)?.[0];
  assert.ok(body, "expected the actual compiled nedo_global_mean WGSL source");
  assert.match(body, /if \(c >= u\.latent_dim \|\| u\.num_verts == 0u\) \{ return; \}/);
  assert.match(body, /if \(u\.num_verts - i >= 32u\) \{/);
  assert.match(body, /if \(i >= u\.num_verts\) \{ break; \}/);

  const loads = [...body.matchAll(/let x(\d+) = v_in\[([^\]]+)\];/g)];
  assert.equal(loads.length, 32, "full blocks must load exactly 32 scalar values");
  const loopGuard = body.indexOf("if (i >= u.num_verts)");
  const blockGuard = body.indexOf("if (u.num_verts - i >= 32u)");
  assert.ok(loopGuard >= 0 && loopGuard < blockGuard && blockGuard < loads[0]!.index!, "bounds guards precede every block load");
  const offsets = Array.from({ length: 32 }, (_, i) =>
    i === 0 ? "base" : `base + ${i}u * u.latent_dim`,
  );
  assert.deepEqual(loads.map((m) => [Number(m[1]), m[2]]), offsets.map((offset, i) => [i, offset]));
  assert.ok(loads.some((m) => m[1] === "10"), "multi-digit load indices are included");
  const loadEnd = Math.max(...loads.map((m) => m.index! + m[0].length));
  let consumeAt = loadEnd;
  for (let i = 0; i < 32; i++) {
    const consume = `sum = sum + x${i};`;
    const next = body.indexOf(consume, consumeAt);
    assert.ok(next >= consumeAt, `expected ordered f32 addition for x${i}`);
    consumeAt = next + consume.length;
  }
  assert.match(body, /else \{\s*sum = sum \+ v_in\[base\];\s*i = i \+ 1u;/);
  assert.match(body, /i = i \+ 32u;\s*base = base \+ 32u \* u\.latent_dim;/);
  assert.ok(body.includes("base = base + u.latent_dim;"), "scalar tail advances by one interleaved row");

  const scalarMean = (data: Float32Array, verts: number, dim: number, channel: number) => {
    let sum = Math.fround(0);
    for (let v = 0; v < verts; v++) sum = Math.fround(sum + data[v * dim + channel]!);
    return Math.fround(sum / verts);
  };
  const blockedMean = (data: Float32Array, verts: number, dim: number, channel: number, blockSize: number) => {
    let sum = Math.fround(0);
    let base = channel;
    let i = 0;
    while (i < verts) {
      if (verts - i >= blockSize) {
        const block = Array.from({ length: blockSize }, (_, lane) => data[base + lane * dim]!);
        for (const value of block) sum = Math.fround(sum + value);
        i += blockSize;
        base += blockSize * dim;
      } else {
        sum = Math.fround(sum + data[base]!);
        i++;
        base += dim;
      }
    }
    return Math.fround(sum / verts);
  };
  const pattern = [16777216, 1, -16777216, 0.25, -0.125, 3, -2, 0.5, 1e-8];
  for (const verts of [1, 3, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65]) {
    const data = new Float32Array(verts * 3);
    for (let v = 0; v < verts; v++) data[v * 3 + 1] = pattern[v % pattern.length]!;
    assert.equal(blockedMean(data, verts, 3, 1, 32), scalarMean(data, verts, 3, 1), `32-read vertex boundary ${verts}`);
  }
  for (const verts of [1, 3, 7, 8, 9, 15, 16, 17, 31]) {
    const data = new Float32Array(verts * 3);
    for (let v = 0; v < verts; v++) data[v * 3 + 1] = pattern[v % pattern.length]!;
    assert.equal(blockedMean(data, verts, 3, 1, 8), scalarMean(data, verts, 3, 1), `8-read vertex boundary ${verts}`);
  }
  const cancel = new Float32Array([16777216, 1, -16777216]);
  assert.equal(scalarMean(cancel, 3, 1, 0), 0, "ascending f32 accumulation must preserve cancellation order");
  assert.equal(blockedMean(cancel, 3, 1, 0, 32), 0);
  const cancelBlock8 = new Float32Array([16777216, 1, -16777216, 0, 0, 0, 0, 0]);
  assert.equal(scalarMean(cancelBlock8, 8, 1, 0), 0);
  assert.equal(blockedMean(cancelBlock8, 8, 1, 0, 8), 0, "8-read block retains ascending cancellation order");
  const cancelBlock32 = new Float32Array(32);
  cancelBlock32.set([16777216, 1, -16777216]);
  assert.equal(scalarMean(cancelBlock32, 32, 1, 0), 0);
  assert.equal(blockedMean(cancelBlock32, 32, 1, 0, 32), 0, "32-read block retains ascending cancellation order");
  const cancelMulti = new Float32Array(65);
  cancelMulti.set([16777216, 1, -16777216]);
  cancelMulti.set([16777216, 1, -16777216], 32);
  cancelMulti[64] = 0.5;
  assert.equal(scalarMean(cancelMulti, 65, 1, 0), Math.fround(0.5 / 65));
  assert.equal(blockedMean(cancelMulti, 65, 1, 0, 32), Math.fround(0.5 / 65), "multiple full blocks and a scalar tail preserve f32 order");
});

test("cloth system dispatches NeDO v4 + Elio cloth/DAT/collider passes, exports VERTEX|STORAGE buffers, and chunks > 48 passes", () => {
  const { api, mock } = loadDeformableChunk({ timestampQuery: true });
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);

  const sys = api.createDeformableSystem(mock.device, cloth, {
    substeps: 1,
    iterations: 4,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim: 32,
    host: { inlineTiming: true },
  });

  const bufs = sys.buffers();
  assert.ok(bufs.positions && bufs.normals && bufs.prevPositions && bufs.strainAO && bufs.indices && bufs.scaleState && bufs.colliders);
  const wantUsage = GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST;
  assert.equal(bufs.positions.usage & wantUsage, wantUsage);
  assert.equal(bufs.normals.usage & wantUsage, wantUsage);
  assert.equal(bufs.prevPositions.usage & wantUsage, wantUsage);
  assert.equal(bufs.strainAO.usage & wantUsage, wantUsage);
  assert.equal(bufs.strainAO.size, 9 * 16);
  assert.equal(bufs.indices.usage & (GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.INDEX), GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.INDEX);

  const initStrainWrite = mock.state.writeBufferCalls.find((w) => w.buf === bufs.strainAO);
  if (!initStrainWrite) throw new Error("missing initial strain upload");
  const initStrainF32 = new Float32Array(initStrainWrite.bytes.buffer);
  for (let v = 0; v < 9; v++) {
    assert.equal(initStrainF32[v * 4 + 0], 0);
    assert.equal(initStrainF32[v * 4 + 1], 0);
    assert.equal(initStrainF32[v * 4 + 2], 1.0);
    assert.equal(initStrainF32[v * 4 + 3], 0);
  }

  assert.ok(mock.state.writeBufferCalls.some((w) => w.byteLength === 144));

  const entries = new Set(mock.state.pipelines.map((p) => p.entryPoint));
  for (const ep of [
    "diag_h_cloth", "nedo_v4_stats_part", "nedo_v4_stats_finalize", "nedo_v4_encode_mlp",
    "nedo_global_mean", "nedo_v4_csr_agg_ffn", "nedo_v4_dir_head",
    "nedo_scale_pool_part", "nedo_scale_finalize", "nedo_v4_apply_scale",
    "inertial_predict", "grad_inertial_external", "grad_triangle_membrane",
    "grad_hinge_bending_plastic", "grad_analytical_contact", "dat_truncate_and_update",
    "velocity_normal_update", "strain_wrinkle",
  ]) {
    assert.ok(entries.has(ep), `missing compiled pipeline entryPoint ${ep}`);
  }
  assert.ok(!entries.has("grad_tetra_neohookean"));

  const colliders = new Float32Array([
    0, 1, 0, 0, 0, 0, 0, 0, 1000, 0.5, 0.01, 0,
    0, 0.4, 0, 1, 0, 0, 0, 0.35, 2000, 0.4, 0.01, 1,
  ]);
  sys.setColliders(colliders, 2);

  const enc = mock.device.createCommandEncoder({ label: "cloth-frame-0" });
  const ok = sys.step(enc, {
    dt: 1 / 60,
    gravity: [0, -9.81, 0],
    wind: [1.5, 0, 0.5],
    dragCoeff: 0.2,
    planes: new Float32Array([0, 1, 0, 0]),
    timestampWrites: { querySet: {}, beginningOfPassWriteIndex: 0 },
  });
  assert.equal(ok, true);
  assert.equal(mock.state.mapAsyncCalls, 0);

  const st = sys.stats();
  assert.equal(st.numVerts, 9);
  assert.equal(st.kind, "cloth");
  assert.equal(st.substeps, 1);
  assert.equal(st.iterations, 4);
  assert.equal(st.solverMode, "nedo");
  assert.equal(st.collisionMode, "dat");
  assert.equal(st.modelArch, "nedo_v4");
  assert.equal(st.latentDim, 32);
  assert.equal(st.colliderCount, 2);
  assert.equal(st.lastPassesEncoded, 89);
  assert.equal(st.chunkCount, 2);
  assert.equal(st.submittedCommandBuffers, 2);
  assert.equal(st.inlineTimingGuarded, true);
  assert.equal(mock.state.submits.length, 2);
  assert.ok(mock.state.computePasses.every((p) => p.hasTimestampWrites === false));
  assert.equal(mock.state.computePasses[mock.state.computePasses.length - 1].pipeline?.entryPoint, "strain_wrinkle");

  const tierRes = sys.applyQualityTier("low");
  assert.deepEqual({ ...tierRes }, { iterations: 1, matched: true });
  assert.equal(sys.stats().iterations, 1);

  sys.setIterations(2);
  sys.setSolverMode("gd");
  sys.setCollisionMode("analytical");
  const prevPasses = mock.state.computePasses.length;
  const encGD = mock.device.createCommandEncoder({ label: "cloth-gd" });
  assert.equal(sys.step(encGD, { dt: 1 / 60 }), true);
  const gdStats = sys.stats();
  assert.equal(gdStats.solverMode, "gd");
  assert.equal(gdStats.collisionMode, "analytical");
  assert.equal(gdStats.lastPassesEncoded, 15);
  assert.equal(gdStats.chunkCount, 1);
  const newPasses = mock.state.computePasses.slice(prevPasses);
  assert.equal(newPasses.length, 15);
  assert.ok(!newPasses.some((p) => String(p.pipeline?.entryPoint).startsWith("nedo_")));

  const mll64 = buildSyntheticNeDOV4MLL(64, "q8");
  const loaded = sys.loadWeights(mll64.bytes);
  assert.equal(loaded.config.latent_dim, 64);
  assert.equal(sys.stats().latentDim, 64);
  assert.equal(sys.stats().weightBytes, mll64.bytes.byteLength);

  const manyColliders = new Uint8Array(20 * 48);
  sys.setColliders(manyColliders, 20);
  assert.equal(sys.stats().colliderCount, 20);
  assert.ok(sys.buffers().colliders.size >= 20 * 48);

  // dt <= 0 or empty step returns false cleanly without advancing
  assert.equal(sys.step(mock.device.createCommandEncoder(), { dt: 0 }), false);

  sys.dispose();
  assert.equal(sys.stats().disposed, true);
  assert.equal(sys.step(mock.device.createCommandEncoder(), {}), false);
  assert.ok(mock.state.buffers.every((b) => b.destroyed));
});

test("3D tetrahedral soft-body system compiles and steps grad_tetra_neohookean + NeDO + DAT + surface normals", () => {
  const { api, mock } = loadDeformableChunk();
  const { positions, tets, pinned } = makeBipyramidTetMesh();
  const tetMesh = api.buildTetMeshData(positions, tets, pinned);

  const sys = api.createDeformableSystem(mock.device, tetMesh, {
    substeps: 2,
    iterations: 2,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim: 16,
    material: { mu: 4000, lambda: 8000 },
  });

  const entries = new Set(mock.state.pipelines.map((p) => p.entryPoint));
  assert.ok(entries.has("grad_tetra_neohookean"));
  assert.ok(!entries.has("grad_triangle_membrane"));
  assert.ok(!entries.has("grad_hinge_bending_plastic"));

  const bufs = sys.buffers();
  assert.equal(bufs.positions.usage & (GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE), GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE);
  assert.equal(bufs.normals.usage & (GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE), GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE);

  const enc = mock.device.createCommandEncoder({ label: "tet-frame-0" });
  assert.equal(sys.step(enc, { dt: 1 / 60 }), true);
  const st = sys.stats();
  assert.equal(st.kind, "softbody");
  assert.equal(st.numVerts, 5);
  assert.equal(st.lastPassesEncoded, 81);
  assert.equal(st.chunkCount, 2);
  assert.equal(mock.state.submits.length, 2);
  assert.ok(mock.state.copies.length >= 1);
  assert.equal(mock.state.copies[0].src, bufs.positions);
  assert.equal(mock.state.copies[0].dst, bufs.prevPositions);
  assert.ok(mock.state.computePasses.some((p) => p.pipeline?.entryPoint === "grad_tetra_neohookean"));
  assert.ok(mock.state.computePasses.some((p) => p.pipeline?.entryPoint === "velocity_normal_update"));
  assert.ok(mock.state.computePasses.some((p) => p.pipeline?.entryPoint === "strain_wrinkle"));

  sys.dispose();
  assert.ok(mock.state.buffers.every((b) => b.destroyed));
});

test("renderVelocity preserves required contracts and removes bespoke cloth surface WGSL", () => {
  const { api, mock } = loadDeformableChunk({ timestampQuery: true });
  assert.equal(typeof api.WGSL_STRAIN_WRINKLE, "string");
  assert.equal(typeof api.WGSL_DEFORMABLE_VELOCITY_RENDER, "string");
  assert.equal(api.WGSL_DEFORMABLE_CLOTH_SURFACE, undefined);

  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);
  const sys = api.createDeformableSystem(mock.device, cloth, { substeps: 1, iterations: 1, host: { inlineTiming: true } });

  const viewProj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const prevViewProj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.05, 0, 0, 1]);
  const enc = mock.device.createCommandEncoder({ label: "vel-pass" });
  assert.equal(sys.renderVelocity(enc, { kind: "vel" }, { kind: "depth" }, viewProj, prevViewProj), true);
  assert.equal(mock.state.renderPipelines.length, 1);
  assert.equal(mock.state.renderPipelines[0].desc.fragment?.targets[0].format, "rgba16float");
  assert.equal(enc.renderPasses[0].draws[0].indexCount, 24);
  assert.ok(mock.state.writeBufferCalls.some((w) => w.byteLength === 160));
  sys.dispose();
});

test("parseNeDOMLL and createDeformableSystem hot-swap real NeDO v4 MLL widths", () => {
  const { api, mock } = loadDeformableChunk({ timestampQuery: true });
  const readReal = (name: string) => {
    const bytes = fs.readFileSync(path.join(REPO_ROOT, "examples/gosx-docs/public/models", name));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  };
  const parsed32 = api.parseNeDOMLL(readReal("eos-nedo-v4-32-q8.mll"));
  assert.equal(parsed32.config.arch, "nedo_v4");
  assert.equal(parsed32.config.latent_dim, 32);
  assert.equal(parsed32.paramCount, 71462);
  const parsed96 = api.parseNeDOMLL(readReal("eos-nedo-v4-96-q8.mll"));
  assert.equal(parsed96.config.arch, "nedo_v4");
  assert.equal(parsed96.config.latent_dim, 96);
  assert.equal(parsed96.paramCount, 626022);

  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);
  const sys = api.createDeformableSystem(mock.device, cloth, {
    substeps: 1,
    iterations: 6,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim: 32,
    batchComputePass: true,
    fusedFastPath: true,
  });
  assert.equal(sys.stats().modelArch, "nedo_v4");
  assert.equal(sys.stats().latentDim, 32);

  const swapped = sys.loadWeights(readReal("eos-nedo-v4-96-q8.mll"));
  assert.equal(swapped.config.arch, "nedo_v4");
  assert.equal(swapped.config.latent_dim, 96);
  assert.equal(sys.stats().modelArch, "nedo_v4");
  assert.equal(sys.stats().latentDim, 96);

  const enc = mock.device.createCommandEncoder({ label: "v4-96-frame" });
  assert.equal(sys.step(enc, { dt: 1 / 60 }), true);
  assert.equal(enc.passes.length, 1);
  assert.ok(enc.passes[0].dispatches.length > 0);
  assert.equal(sys.stats().lastDispatchesEncoded, enc.passes[0].dispatches.length);
  sys.dispose();
});

test("device-level compute pipeline cache reuses pipelines across systems without recompilation", () => {
  const { api, mock } = loadDeformableChunk({ timestampQuery: true });
  const mll = buildSyntheticNeDOV4MLL(96, "q8");
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);

  const sys1 = api.createDeformableSystem(mock.device, cloth, {
    weights: mll.bytes,
    substeps: 1,
    iterations: 2,
    solverMode: "nedo",
    collisionMode: "dat",
    batchComputePass: true,
    fusedFastPath: true,
  });
  const afterFirst = api.getPipelineCacheStats();
  assert.ok(afterFirst.compiles > 0, "first nedo_v4 system must compile required compute pipelines");

  const sys2 = api.createDeformableSystem(mock.device, cloth, {
    weights: mll.bytes,
    substeps: 1,
    iterations: 2,
    solverMode: "nedo",
    collisionMode: "dat",
    batchComputePass: true,
    fusedFastPath: true,
  });
  const afterSecond = api.getPipelineCacheStats();
  assert.equal(afterSecond.compiles, afterFirst.compiles, "second system on same device must compile 0 new compute pipelines");
  assert.ok(afterSecond.hits > afterFirst.hits, "second system must record pipeline cache hits");

  sys1.dispose();
  sys2.dispose();
});

test("canonical Go/schema solver enums map identically to internal policy aliases", () => {
  const { api, mock } = loadDeformableChunk();
  const mllCanonical = buildSyntheticNeDOV4MLL(16, "fp16");
  // Verify canonical Go/schema enum spellings normalize to their equivalent internal policy states
  const canonicalTests = [
    {
      ov: { history_at_step_start: "carry", initialization: "inertia-adaptive", scale_response: "legacy" },
      want: { history_at_step_start: "preserve", initialization: "adaptive-gravity", scale_response: "original" },
    },
    {
      ov: { history_at_step_start: "keep_scale", initialization: "inertia-full", scale_response: "log_reciprocal" },
      want: { history_at_step_start: "preserve", initialization: "inertia", scale_response: "log_reciprocal" },
    },
    {
      ov: { history_at_step_start: "reset_scale", initialization: "inertia-velocity-only", scale_response: "original" },
      want: { history_at_step_start: "clear", initialization: "inertia-velocity-only", scale_response: "original" },
    },
  ];
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);

  for (const { ov, want } of canonicalTests) {
    const parsed = api.parseNeDOMLL(mllCanonical.bytes, JSON.stringify(ov));
    assert.equal(parsed.config.history_at_step_start, want.history_at_step_start);
    assert.equal(parsed.config.initialization, want.initialization);
    assert.equal(parsed.config.scale_response, want.scale_response);

    const sys = api.createDeformableSystem(mock.device, cloth, {
      weights: parsed,
      substeps: 1,
      iterations: 2,
      batchComputePass: true,
      fusedFastPath: true,
    });
    const enc = mock.device.createCommandEncoder();
    assert.equal(sys.step(enc, { dt: 1 / 60 }), true);
    sys.dispose();
  }
});

test("batchComputePass + fusedFastPath encodes one compute pass with dirty-tracked uniforms", () => {
  const { api, mock } = loadDeformableChunk({ timestampQuery: true });
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);

  const sys = api.createDeformableSystem(mock.device, cloth, {
    substeps: 1,
    iterations: 10,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim: 32,
    batchComputePass: true,
    fusedFastPath: true,
    host: { inlineTiming: true },
  });

  const enc1 = mock.device.createCommandEncoder({ label: "batched-1" });
  assert.equal(sys.step(enc1, { dt: 1 / 60, wind: [1.0, 0, 0.2], dragCoeff: 0.002 }), true);
  assert.equal(mock.state.submits.length, 0);
  assert.equal(enc1.passes.length, 1);
  assert.equal(enc1.passes[0].dispatches.length, 174);

  const writesBefore = mock.state.writeBufferCalls.length;
  const enc2 = mock.device.createCommandEncoder({ label: "batched-2" });
  assert.equal(sys.step(enc2, { dt: 1 / 60, wind: [1.0, 0, 0.2], dragCoeff: 0.002 }), true);
  assert.equal(mock.state.writeBufferCalls.length, writesBefore);

  sys.dispose();
});

test("dispatch plan cache: 3 tick slots across catch-up rounds, finalTick strain gating, quality change, invalidation", () => {
  const { api, mock } = loadDeformableChunk({ timestampQuery: true });
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);
  const sys = api.createDeformableSystem(mock.device, cloth, {
    substeps: 1,
    iterations: 10,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim: 32,
    batchComputePass: true,
    fusedFastPath: true,
    host: { inlineTiming: true },
  });

  const runTick = (frame: Record<string, unknown>) => {
    const enc = mock.device.createCommandEncoder();
    assert.equal(sys.step(enc, { dt: 1 / 60, wind: [1.0, 0, 0.2], dragCoeff: 0.002, ...frame }), true);
    assert.equal(enc.passes.length, 1);
    const pass = enc.passes[0];
    const labels = pass.bindGroups.map((b) => String(b.bg.desc.label ?? ""));
    return {
      dispatches: pass.dispatches.length,
      strain: labels.filter((l) => l.includes("strain-wrinkle")).length,
      velNormal: labels.filter((l) => l.includes("vel-normal")).length,
    };
  };

  // Round 1: intermediate catch-up ticks omit strain-wrinkle only; vel/normals run every tick.
  const r1t0 = runTick({ tickIndex: 0, finalTick: false });
  assert.equal(r1t0.strain, 0);
  assert.equal(r1t0.velNormal, 1);
  assert.equal(sys.stats().lastDispatchesEncoded, r1t0.dispatches);
  const r1t1 = runTick({ tickIndex: 1, finalTick: false });
  assert.equal(r1t1.strain, 0);
  assert.equal(r1t1.velNormal, 1);
  assert.equal(r1t1.dispatches, r1t0.dispatches);
  const r1t2 = runTick({ tickIndex: 2 }); // finalTick defaults to true
  assert.equal(r1t2.strain, 1);
  assert.equal(r1t2.velNormal, 1);
  assert.equal(r1t2.dispatches, r1t0.dispatches + 1);
  assert.equal(sys.stats().lastDispatchesEncoded, r1t2.dispatches);

  // Round 2: all three slots hit — no bind-group (re)creation from plan rebuilds.
  const bindGroupsAfterRound1 = mock.state.bindGroups.length;
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(runTick({ tickIndex: 0, finalTick: false }), r1t0);
    assert.deepEqual(runTick({ tickIndex: 1, finalTick: false }), r1t1);
    assert.deepEqual(runTick({ tickIndex: 2 }), r1t2);
    assert.deepEqual(runTick({ tickIndex: 2, finalTick: true }), r1t2);
  }
  assert.equal(mock.state.bindGroups.length, bindGroupsAfterRound1);

  // tickIndex >= 3 is uncached: correct counts, and it must not evict slots 0-2.
  // Each extra tick creates its own grad-inertial-N bind group (+2 total), but
  // returning to a cached slot (0) creates none.
  assert.deepEqual(runTick({ tickIndex: 3, finalTick: false }), r1t0);
  assert.deepEqual(runTick({ tickIndex: 7, finalTick: true }), r1t2);
  assert.deepEqual(runTick({ tickIndex: 0, finalTick: false }), r1t0);
  const bindGroupsAfterExtraTicks = bindGroupsAfterRound1 + 2;
  assert.equal(mock.state.bindGroups.length, bindGroupsAfterExtraTicks);

  // Changed quality (iterations) rebuilds plans with the new dispatch count.
  sys.setIterations(2);
  const lowQ = runTick({ tickIndex: 2 });
  assert.equal(lowQ.strain, 1);
  assert.equal(lowQ.velNormal, 1);
  assert.ok(lowQ.dispatches < r1t2.dispatches, "fewer iterations must encode fewer dispatches");
  const lowQIntermediate = runTick({ tickIndex: 0, finalTick: false });
  assert.equal(lowQIntermediate.strain, 0);
  assert.equal(lowQIntermediate.dispatches, lowQ.dispatches - 1);
  sys.setIterations(10);
  assert.deepEqual(runTick({ tickIndex: 2 }), r1t2);
  assert.equal(mock.state.bindGroups.length, bindGroupsAfterExtraTicks);

  // Cached slots 0/1/2 also create no bind groups after the quality change.
  assert.deepEqual(runTick({ tickIndex: 0, finalTick: false }), r1t0);
  assert.deepEqual(runTick({ tickIndex: 1, finalTick: false }), r1t1);
  assert.deepEqual(runTick({ tickIndex: 2 }), r1t2);
  assert.equal(mock.state.bindGroups.length, bindGroupsAfterExtraTicks);

  // Invalidation event (plane-cap growth clears the dat bind groups and all
  // dispatch slots): plans rebuild against fresh bind groups. With 17 planes
  // the dispatch count is unchanged, since NeDO v4 always runs
  // nedo_v4_apply_scale + dat_truncate_and_update; strain-wrinkle still
  // runs on the final tick.
  const planes = new Float32Array(17 * 4);
  const afterInvalidation = runTick({ tickIndex: 2, planes, planeCount: 17 });
  assert.equal(afterInvalidation.strain, 1);
  assert.equal(afterInvalidation.velNormal, 1);
  assert.equal(afterInvalidation.dispatches, r1t2.dispatches);
  assert.ok(mock.state.bindGroups.length > bindGroupsAfterExtraTicks, "invalidation must force bind-group recreation");
  // Clearing the planes on the next step re-enables the fused path: fused
  // dispatch counts are back for final and intermediate ticks alike.
  assert.deepEqual(runTick({ tickIndex: 0, finalTick: false, planes: new Float32Array(0), planeCount: 0 }), r1t0);
  assert.deepEqual(runTick({ tickIndex: 1, finalTick: false }), r1t1);
  assert.deepEqual(runTick({ tickIndex: 2 }), r1t2);

  sys.dispose();
});

test("fused tet+contact, zero-alloc buffers(), live UV tangents, and drawVelocity into open pass", () => {
  const { api, mock } = loadDeformableChunk({ timestampQuery: true });
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
    0, 0, 1,
    1, 1, 1,
  ]);
  const tets = new Uint32Array([0, 1, 2, 3, 1, 2, 3, 4]);
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1, 0.5, 0.5]);
  const tetData = api.buildTetMeshData(positions, tets, [0]);
  const sys = api.createDeformableSystem(mock.device, tetData, {
    substeps: 1,
    iterations: 6,
    solverMode: "nedo",
    collisionMode: "dat",
    uvs,
    batchComputePass: true,
    fusedFastPath: true,
    deferNeDOPipelines: true,
  });

  const bufsA = sys.buffers();
  const bufsB = sys.buffers();
  assert.equal(bufsA, bufsB, "buffers() must return a zero-alloc retained view");
  assert.equal(bufsA.uvs.usage & (GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE), GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE);
  assert.equal(bufsA.tangents.usage & (GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE), GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.STORAGE);

  const enc = mock.device.createCommandEncoder({ label: "tet-fused-step" });
  assert.equal(sys.step(enc, { dt: 1 / 60, simTime: 0.5, wind: [2, 0, 0], dragCoeff: 0.002 }), true);
  assert.equal(enc.passes.length, 1);
  assert.ok(mock.state.pipelines.some((p) => p?.entryPoint === "grad_tet_internal_contact"));
  assert.ok(!enc.passes[0].bindGroups.some((b) => String(b.bg?.desc?.label || "").includes("grad-tet:")));

  const passEnc = mock.device.createCommandEncoder({ label: "shared-vel-enc" });
  const openPass = passEnc.beginRenderPass({ label: "gosx-taa-velocity" });
  const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.equal(sys.drawVelocity(openPass, vp, vp, { hasDepth: true, depthWriteEnabled: true, depthCompare: "less", encoding: "clipW" }), true);
  assert.equal(passEnc.renderPasses.length, 1, "drawVelocity must draw into caller-owned render pass without opening a second pass");
  assert.equal(passEnc.renderPasses[0].draws.length, 1);
  openPass.end();

  sys.dispose();
});

test("swept warm start follows stable collider IDs across reordering and runs once", () => {
  const { api, mock } = loadDeformableChunk();
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);
  const system = api.createDeformableSystem(mock.device, cloth, { substeps: 2, iterations: 0 });
  const plane = [0, 1, 0, 0, 0, 0, 0, 0, 1000, 0.3, 0, 0];
  const capsule = (x: number) => [x, 0.2, 0, 2, x, 1.6, 0, 0.2, 1000, 0.3, 0, 0];
  system.setColliders(new Float32Array([...plane, ...capsule(-1)]), 2, ["floor", "actor"]);
  system.step(mock.device.createCommandEncoder(), { dt: 1 / 60 });
  assert.ok(!mock.state.computePasses.some((pass) => pass.pipeline?.entryPoint === "contact_swept_warm_start"));

  system.setColliders(new Float32Array([...capsule(1), ...plane]), 2, ["actor", "floor"]);
  const upload = mock.state.writeBufferCalls.find((write) => write.buf.label?.endsWith("collider-motion"));
  if (!upload) throw new Error("expected the collider motion upload");
  assert.deepEqual([...new Float32Array(upload.bytes.buffer)], [
    ...new Float32Array([...capsule(-1).slice(0, 11), 1]), ...new Float32Array(12),
  ]);
  const start = mock.state.computePasses.length;
  system.step(mock.device.createCommandEncoder(), { dt: 1 / 60 });
  system.step(mock.device.createCommandEncoder(), { dt: 1 / 60 });
  const passes = mock.state.computePasses.slice(start).map((pass) => pass.pipeline?.entryPoint);
  assert.deepEqual(passes.filter((entry) => entry?.includes("warm_start")), [
    "contact_swept_warm_start", "contact_warm_start", "contact_warm_start", "contact_warm_start",
  ]);
});


test("rotated capsule records keep their local radius and transformed axis", () => {
  const { api } = loadDeformableChunk();
  const objects = [{
    id: "arm", kind: "cylinder",
    modelMatrix: new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 2, 1, 0, 1]),
    vertices: { positions: new Float32Array([-.2, -1, -.2, .2, 1, .2]) },
    bounds: { minX: 1, maxX: 3, minY: .8, maxY: 1.2, minZ: -.2, maxZ: .2 },
  }];
  const records = new Float32Array(12);
  assert.equal(api._packDeformableColliders({ meshObjects: objects }, new Set(), records, [], 1, .2, .01, [0, 0, 0]), 1);
  const capsule = [...new Float32Array([2.8, 1, 0, 2, 1.2, 1, 0, .2])];
  assert.deepEqual([...records.subarray(0, 8)], capsule);
  const arm = objects[0]!;
  const localPoints = [[-.2, -1, -.2], [.2, -1, -.2], [-.2, 1, -.2], [-.2, -1, .2], [.2, 1, .2]];
  const indices = new Uint32Array([0, 1, 2, 1, 2, 3, 2, 1, 4, 3, 2, 4]);
  const bakedPositions = [
    0, 0, 0,
    ...[...indices].flatMap((index) => {
      const [x, y, z] = localPoints[index]!;
      return [2 - y!, 1 + x!, z!];
    }),
  ];
  const baked = {
    id: arm.id, kind: arm.kind, bounds: arm.bounds,
    vertexCount: indices.length, vertexOffset: 1, _worldBakedBounds: true,
    vertices: { positions: new Float32Array(localPoints.flat()), indices },
  };
  assert.equal(api._packDeformableColliders({ meshObjects: [baked], worldMeshPositions: bakedPositions }, new Set(), records, [], 1, .2, .01, [0, 0, 0]), 1);
  assert.deepEqual([...records.subarray(0, 8)], capsule, "recover the authored transform from the baked triangles");
});

test("enabled cloth contact runs refit, gather and apply before velocity reconstruction", () => {
  const { api, mock } = loadDeformableChunk();
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const mesh = api.buildClothMeshData(positions, triangles, pinned);
  const system = api.createDeformableSystem(mock.device, mesh, { solverMode: "gd", selfContactRadius: .045 });
  assert.equal(system.step(mock.device.createCommandEncoder(), { dt: 1 / 60 }), true);
  const entries = mock.state.computePasses.map((pass) => pass.pipeline?.entryPoint);
  assert.deepEqual(entries.filter((name) => name?.startsWith("cloth_")), Array.from({ length: 4 }, () => [
    "cloth_refit", "cloth_gather", "cloth_apply",
  ]).flat());
  assert.ok(entries.lastIndexOf("cloth_apply") < entries.indexOf("velocity_normal_update"));
});

function nedoWeightUploads(mock: ReturnType<typeof makeMockWebGPUDevice>["state"]) {
  return mock.writeBufferCalls.filter((w: BufferWrite) => String(w.buf.label ?? "").includes("nedo-weights"));
}

test("deferred synthetic NeDO weights: 2->1 uploads vs eager on real eos-nedo models", (t: { diagnostic(message: string): void }) => {
  for (const dim of [32, 96] as const) {
    const file = path.join(REPO_ROOT, `examples/gosx-docs/public/models/eos-nedo-v4-${dim}-q8.mll`);
    const bytes = fs.readFileSync(file);
    const runScenario = (deferred: boolean) => {
      const { api, mock } = loadDeformableChunk();
      const { positions, triangles, pinned } = makeClothGrid3x3();
      const cloth = api.buildClothMeshData(positions, triangles, pinned);
      const parsed = api.parseNeDOMLL(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      const sys = api.createDeformableSystem(mock.device, cloth, {
        latentDim: parsed.config.latent_dim,
        deferNeDOPipelines: deferred,
        substeps: 1, iterations: 2, solverMode: "nedo", collisionMode: "dat",
        batchComputePass: true, fusedFastPath: true,
      });
      const defaultPackedBytes = nedoWeightUploads(mock.state)[0]?.byteLength ?? -1;
      sys.loadWeights(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      const enc = mock.device.createCommandEncoder();
      assert.equal(sys.step(enc, { dt: 1 / 60 }), true, `step dim=${dim} deferred=${deferred}`);
      const uploads = nedoWeightUploads(mock.state);
      const trained = uploads[uploads.length - 1];
      const expected = new Float32Array(parsed.packedWeights);
      const h = parsed.config.latent_dim;
      for (let layer = 0; layer < 4; layer++) {
        const w1Offset = layer === 0 ? parsed.offsets.aggW1 : parsed.offsets.extraAgg[layer - 1].w1;
        const w1Rows = 4 * h;
        const w1Cols = 3 * h;
        for (let row = 0; row < w1Rows; row++) {
          for (let col = 0; col < w1Cols; col++) {
            expected[w1Offset + col * w1Rows + row] = parsed.packedWeights[w1Offset + row * w1Cols + col];
          }
        }
        const w2Offset = layer === 0 ? parsed.offsets.aggW2 : parsed.offsets.extraAgg[layer - 1].w2;
        const w2Rows = h;
        const w2Cols = 4 * h;
        for (let row = 0; row < w2Rows; row++) {
          for (let col = 0; col < w2Cols; col++) {
            expected[w2Offset + col * w2Rows + row] = parsed.packedWeights[w2Offset + row * w2Cols + col];
          }
        }
      }
      assert.deepEqual(trained.bytes, new Uint8Array(expected.buffer), `trained weights have expected transposed layout dim=${dim} deferred=${deferred}`);
      const trainedBytes: Uint8Array = trained?.bytes ?? new Uint8Array();
      const dispatches = enc.passes.reduce((n: number, p: ComputeRecord) => n + p.dispatches.length, 0);
      const result = {
        count: uploads.length,
        bytes: uploads.reduce((n: number, w: BufferWrite) => n + w.byteLength, 0),
        defaultPackedBytes,
        trainedBytes,
        trainedByteLength: trained?.byteLength ?? -1,
        dispatches,
      };
      sys.dispose();
      return result;
    };
    const eager = runScenario(false);
    const deferred = runScenario(true);
    t.diagnostic(`eos-nedo-v4-${dim}-q8.mll eager uploads=${eager.count} bytes=${eager.bytes} (defaultPacked=${eager.defaultPackedBytes}, trained=${eager.trainedByteLength}) dispatches=${eager.dispatches}; deferred uploads=${deferred.count} bytes=${deferred.bytes} (trained=${deferred.trainedByteLength}) dispatches=${deferred.dispatches}; savedBytes=${eager.bytes - deferred.bytes}`);
    assert.equal(eager.count, 2, `eager dim=${dim}`);
    assert.equal(deferred.count, 1, `deferred dim=${dim}`);
    assert.equal(eager.bytes - deferred.bytes, eager.defaultPackedBytes, `saved bytes = default.packedWeights.byteLength dim=${dim}`);
    assert.ok(eager.defaultPackedBytes > 0);
    assert.deepEqual(deferred.trainedBytes, eager.trainedBytes, `identical trained buffer dim=${dim}`);
    assert.equal(deferred.trainedByteLength, eager.trainedByteLength);
    assert.equal(deferred.dispatches, eager.dispatches, `identical dispatch count dim=${dim}`);
  }
});

test("deferred synthetic NeDO weights fallback (no loadWeights): nedo-weights uploads 0->1->1 across two steps", (t: { diagnostic(message: string): void }) => {
  const { api, mock } = loadDeformableChunk();
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);
  const sys = api.createDeformableSystem(mock.device, cloth, {
    latentDim: 32, deferNeDOPipelines: true, substeps: 1, iterations: 2,
    solverMode: "nedo", collisionMode: "dat", batchComputePass: true, fusedFastPath: true,
  });
  const counts: number[] = [];
  const bytesSeen: number[] = [];
  counts.push(nedoWeightUploads(mock.state).length);
  bytesSeen.push(nedoWeightUploads(mock.state).reduce((n, w) => n + w.byteLength, 0));
  t.diagnostic(`fallback after create uploads=${counts[0]} bytes=${bytesSeen[0]}`);
  assert.equal(counts[0], 0);
  assert.equal(sys.step(mock.device.createCommandEncoder(), { dt: 1 / 60 }), true);
  counts.push(nedoWeightUploads(mock.state).length);
  bytesSeen.push(nedoWeightUploads(mock.state).reduce((n, w) => n + w.byteLength, 0));
  t.diagnostic(`fallback after step1 uploads=${counts[1]} bytes=${bytesSeen[1]}`);
  assert.equal(sys.step(mock.device.createCommandEncoder(), { dt: 1 / 60 }), true);
  counts.push(nedoWeightUploads(mock.state).length);
  bytesSeen.push(nedoWeightUploads(mock.state).reduce((n, w) => n + w.byteLength, 0));
  t.diagnostic(`fallback after step2 uploads=${counts[2]} bytes=${bytesSeen[2]}`);
  assert.deepEqual(counts, [0, 1, 1]);
  assert.ok(bytesSeen[1]! > 0 && bytesSeen[2] === bytesSeen[1]);
  sys.dispose();
});

// ---------------------------------------------------------------------------
// NeDO v4 coverage: real checkpoint parsing, synthetic-weight dispatch
// shapes on cloth + tet (fusedFastPath on/off), ping-pong final latent
// binding, and v4 width hot-swap.
// ---------------------------------------------------------------------------

const NEDO_V4_AGG_LAYERS = 4;
const NEDO_V4_FINAL_LATENT = "nedo-v0";

type CapturedDispatch = {
  entryPoint: string | undefined;
  bindGroupLabels: string[];
  x: number;
  bufferLabels: string[];
  buffersByBinding: Record<number, string | undefined>;
};

// Records every compute dispatch (entry point + the buffers bound at that
// moment) even when batchComputePass folds the whole step into one mock
// pass, where pass.pipeline only retains the last pipeline.
function recordComputeDispatches(mock: ReturnType<typeof makeMockWebGPUDevice>) {
  const captured: CapturedDispatch[] = [];
  const deviceAny = mock.device as any;
  const originalCreateCommandEncoder = deviceAny.createCommandEncoder.bind(mock.device);
  deviceAny.createCommandEncoder = (desc?: unknown) => {
    const enc: any = originalCreateCommandEncoder(desc);
    const originalBeginComputePass = enc.beginComputePass.bind(enc);
    enc.beginComputePass = (passDesc: unknown = {}) => {
      const pass: any = originalBeginComputePass(passDesc);
      let pipeline: any = null;
      const boundByIndex = new Map<number, any>();
      return {
        setPipeline(p: any) {
          pipeline = p;
          pass.setPipeline(p);
        },
        setBindGroup(idx: number, bg: any) {
          boundByIndex.set(idx, bg);
          pass.setBindGroup(idx, bg);
        },
        dispatchWorkgroups(x: number, y = 1, z = 1) {
          const boundGroups = [...boundByIndex.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, bg]) => bg);
          const bufferLabels: string[] = [];
          const buffersByBinding: Record<number, string | undefined> = {};
          for (const bg of boundGroups) {
            const entries: any[] = Array.isArray(bg?.desc?.entries) ? bg.desc.entries : [];
            for (const entry of entries) {
              const label = entry?.resource?.buffer?.label as string | undefined;
              bufferLabels.push(label ?? "");
              if (typeof entry?.binding === "number") buffersByBinding[entry.binding] = label;
            }
          }
          captured.push({
            entryPoint: pipeline?.entryPoint,
            x,
            bindGroupLabels: boundGroups.map((bg) => String(bg?.desc?.label ?? "")),
            bufferLabels,
            buffersByBinding,
          });
          pass.dispatchWorkgroups(x, y, z);
        },
        end() {
          pass.end();
        },
      };
    };
    return enc;
  };
  return captured;
}

function findScaleHeadDispatch(caps: CapturedDispatch[]) {
  return (
    caps.find((c) => c.entryPoint === "nedo_scale_fused") ??
    caps.find((c) => c.entryPoint === "nedo_scale_pool_part") ??
    caps.find((c) => c.entryPoint === "nedo_scale_finalize")
  );
}

function hasBufferLabel(labels: readonly string[], suffix: string): boolean {
  return labels.some((l) => l === suffix || l.endsWith(`-${suffix}`));
}

function extractNedoUniformSuffix(labels: readonly string[], fallback: string): string {
  for (const label of labels) {
    const match = label.match(/(?:^|-)(u-nedo(?:-l\d+)?)$/);
    if (match) return match[1];
  }
  return fallback;
}

function assertFinalLatentBinding(caps: CapturedDispatch[], ctx: string) {
  const expected = NEDO_V4_FINAL_LATENT;
  const other = "nedo-v1";
  const dirHead = caps.find((c) => c.entryPoint === "nedo_v4_dir_head");
  assert.ok(dirHead, `${ctx}: missing nedo_v4_dir_head dispatch`);
  assert.ok(
    hasBufferLabel(dirHead!.bufferLabels, expected),
    `${ctx}: nedo_v4_dir_head must bind final latent ${expected}, got [${dirHead!.bufferLabels.join(",")}]`,
  );
  assert.ok(
    !hasBufferLabel(dirHead!.bufferLabels, other),
    `${ctx}: nedo_v4_dir_head must not bind stale latent ${other}, got [${dirHead!.bufferLabels.join(",")}]`,
  );
  const scaleHead = findScaleHeadDispatch(caps);
  assert.ok(scaleHead, `${ctx}: missing scale head dispatch (nedo_scale_fused / nedo_scale_pool_part)`);
  assert.ok(
    hasBufferLabel(scaleHead!.bufferLabels, expected),
    `${ctx}: scale head must bind final latent ${expected}, got [${scaleHead!.bufferLabels.join(",")}]`,
  );
}

function makeNeDOV4Mesh(api: any, meshKind: "cloth" | "tet") {
  if (meshKind === "cloth") {
    const { positions, triangles, pinned } = makeClothGrid3x3();
    return api.buildClothMeshData(positions, triangles, pinned);
  }
  const { positions, tets, pinned } = makeBipyramidTetMesh();
  return api.buildTetMeshData(positions, tets, pinned);
}

function runNeDOV4Scenario(
  api: any,
  mock: ReturnType<typeof makeMockWebGPUDevice>,
  captured: CapturedDispatch[],
  meshKind: "cloth" | "tet",
  fusedFastPath: boolean,
  latentDim = 32,
) {
  const ctx = `nedo_v4/${meshKind}/fusedFastPath=${fusedFastPath}`;
  const weights = api.buildDefaultNeDOWeights(latentDim);
  assert.equal(weights.config.arch, "nedo_v4", `${ctx}: synthetic weights must be nedo_v4`);
  assert.equal(weights.config.latent_dim, latentDim, `${ctx}: synthetic weights latent_dim`);
  assert.equal(
    weights.offsets.extraAgg?.length,
    NEDO_V4_AGG_LAYERS - 1,
    `${ctx}: synthetic weights must carry ${NEDO_V4_AGG_LAYERS - 1} extra agg layer(s)`,
  );
  const mesh = makeNeDOV4Mesh(api, meshKind);
  const sys = api.createDeformableSystem(mock.device, mesh, {
    substeps: 1,
    iterations: 1,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim,
    weights,
    batchComputePass: true,
    fusedFastPath,
  });
  assert.equal(sys.stats().modelArch, "nedo_v4", `${ctx}: stats().modelArch after create`);
  const dispatchStart = captured.length;
  const writeStart = mock.state.writeBufferCalls.length;
  assert.equal(
    sys.step(mock.device.createCommandEncoder({ label: `nedo-v4-${ctx}` }), { dt: 1 / 60 }),
    true,
    `${ctx}: step must succeed`,
  );
  const caps = captured.slice(dispatchStart);
  const writes = mock.state.writeBufferCalls.slice(writeStart);
  sys.dispose();
  return { caps, writes, entries: caps.map((c) => c.entryPoint), ctx };
}

test("nedo_global_mean dispatch workgroups scale with latent dimension", () => {
  const { api, mock } = loadDeformableChunk();
  const captured = recordComputeDispatches(mock);
  const latent32 = runNeDOV4Scenario(api, mock, captured, "cloth", true, 32);
  const latent96 = runNeDOV4Scenario(api, mock, captured, "cloth", true, 96);
  assert.deepEqual(
    latent32.caps.filter((c) => c.entryPoint === "nedo_global_mean").map((c) => c.x),
    [1, 1, 1, 1],
  );
  assert.deepEqual(
    latent96.caps.filter((c) => c.entryPoint === "nedo_global_mean").map((c) => c.x),
    [3, 3, 3, 3],
  );
});

function assertCommonNeDOV4Dispatch(scenario: ReturnType<typeof runNeDOV4Scenario>) {
  const { caps, entries, ctx } = scenario;
  const layers = NEDO_V4_AGG_LAYERS;
  const aggCaps = caps.filter((c) => c.entryPoint === "nedo_v4_csr_agg_ffn");
  const aggIndices = entries
    .map((entry, idx) => (entry === "nedo_v4_csr_agg_ffn" ? idx : -1))
    .filter((idx) => idx >= 0);
  assert.equal(
    aggCaps.length,
    layers,
    `${ctx}: expected ${layers} nedo_v4_csr_agg_ffn dispatches, got [${entries.join(",")}]`,
  );
  assert.ok(
    !entries.includes("dat_update_fused_nedo"),
    `${ctx}: nedo_v4 must not dispatch dat_update_fused_nedo`,
  );
  const applyIdx = entries.indexOf("nedo_v4_apply_scale");
  const datIdx = entries.indexOf("dat_truncate_and_update");
  assert.ok(applyIdx >= 0, `${ctx}: missing nedo_v4_apply_scale dispatch`);
  assert.ok(datIdx > applyIdx, `${ctx}: nedo_v4_apply_scale must precede dat_truncate_and_update`);
  const dirIdx = entries.indexOf("nedo_v4_dir_head");
  assert.ok(dirIdx > aggIndices[aggIndices.length - 1]!, `${ctx}: dir head must follow the last agg layer`);
  assert.ok(dirIdx < applyIdx, `${ctx}: dir head must precede nedo_v4_apply_scale`);
  const scaleHead = findScaleHeadDispatch(caps);
  assert.ok(scaleHead, `${ctx}: missing scale head dispatch`);
  const scaleHeadIdx = caps.indexOf(scaleHead!);
  assert.ok(scaleHeadIdx > dirIdx, `${ctx}: scale head must follow nedo_v4_dir_head`);
  assert.ok(scaleHeadIdx < applyIdx, `${ctx}: scale head must precede nedo_v4_apply_scale`);
  assertFinalLatentBinding(caps, ctx);
  return { aggCaps, aggIndices };
}

test("parseNeDOMLL decodes real NeDO v4 q8 checkpoint .mll files", () => {
  const { api } = loadDeformableChunk();
  const parseReal = (name: string) => {
    const bytes = fs.readFileSync(
      path.join(REPO_ROOT, "examples/gosx-docs/public/models", name),
    );
    return api.parseNeDOMLL(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  };

  const v4_96 = parseReal("eos-nedo-v4-96-q8.mll");
  assert.equal(v4_96.config.arch, "nedo_v4");
  assert.equal(v4_96.config.latent_dim, 96);
  assert.equal(v4_96.config.k_his, 4);
  assert.equal(v4_96.config.input_dim, 31);
  assert.equal(v4_96.config.num_agg_layers, 4);
  assert.equal(v4_96.config.laplacian_agg, true);
  assert.equal(v4_96.config.global_context, true);
  assert.equal(v4_96.config.edge_weight_agg, true);
  assert.equal(v4_96.config.curvature_precond, true);
  assert.equal(v4_96.config.local_scale, true);
  assert.equal(v4_96.config.residual_skip, true);
  assert.equal(v4_96.paramCount, 626022);
  assert.equal(v4_96.offsets.extraAgg.length, 3);
  assert.ok(v4_96.packedWeights.length > 0, "nedo_v4 96: packedWeights must be non-empty");
  for (let i = 0; i < v4_96.packedWeights.length; i++) {
    assert.ok(
      Number.isFinite(v4_96.packedWeights[i]!),
      `nedo_v4 96: packedWeights[${i}] must be finite`,
    );
  }

  const v4_32 = parseReal("eos-nedo-v4-32-q8.mll");
  assert.equal(v4_32.config.arch, "nedo_v4");
  assert.equal(v4_32.config.latent_dim, 32);
  assert.equal(v4_32.config.num_agg_layers, 4);
  assert.equal(v4_32.offsets.extraAgg.length, 3);

  assert.equal(v4_32.paramCount, 71462);
});

test("nedo_v4 synthetic weights dispatch diag/stats/encode + 4 nedo_global_mean agg layers on cloth and tet", () => {
  const { api, mock } = loadDeformableChunk();
  const captured = recordComputeDispatches(mock);
  for (const meshKind of ["cloth", "tet"] as const) {
    for (const fusedFastPath of [true, false]) {
      const scenario = runNeDOV4Scenario(api, mock, captured, meshKind, fusedFastPath);
      const { aggCaps, aggIndices } = assertCommonNeDOV4Dispatch(scenario);
      const { entries, writes, ctx } = scenario;
      assert.equal(aggIndices.length, 4, `${ctx}: nedo_v4 must dispatch exactly 4 agg layers`);
      assert.equal(
        entries.filter((e) => e === "nedo_global_mean").length,
        4,
        `${ctx}: nedo_v4 must dispatch nedo_global_mean once per agg layer`,
      );
      for (const [layer, aggIdx] of aggIndices.entries()) {
        assert.equal(
          entries[aggIdx - 1],
          "nedo_global_mean",
          `${ctx}: nedo_global_mean must immediately precede agg layer ${layer}`,
        );
      }

      const diagEntry = meshKind === "cloth" ? "diag_h_cloth" : "diag_h_tet";
      const diagIdx = entries.indexOf(diagEntry);
      assert.ok(diagIdx >= 0, `${ctx}: missing ${diagEntry} dispatch, got [${entries.join(",")}]`);
      const encodeIdx = entries.indexOf("nedo_v4_encode_mlp");
      assert.equal(
        entries.filter((e) => e === "nedo_v4_encode_mlp").length,
        1,
        `${ctx}: nedo_v4 must dispatch nedo_v4_encode_mlp exactly once`,
      );
      const statsSingleIdx = entries.indexOf("nedo_v4_stats_single");
      const statsPartIdx = entries.indexOf("nedo_v4_stats_part");
      const statsFinalizeIdx = entries.indexOf("nedo_v4_stats_finalize");
      if (statsSingleIdx >= 0) {
        assert.equal(
          entries.filter((e) => e === "nedo_v4_stats_single").length,
          1,
          `${ctx}: nedo_v4_stats_single must dispatch exactly once`,
        );
        assert.ok(diagIdx < statsSingleIdx, `${ctx}: ${diagEntry} must precede nedo_v4_stats_single`);
        assert.ok(statsSingleIdx < encodeIdx, `${ctx}: nedo_v4_stats_single must precede nedo_v4_encode_mlp`);
      } else {
        assert.ok(statsPartIdx >= 0, `${ctx}: missing nedo_v4_stats_single or nedo_v4_stats_part dispatch`);
        assert.ok(statsFinalizeIdx > statsPartIdx, `${ctx}: nedo_v4_stats_finalize must follow nedo_v4_stats_part`);
        assert.ok(diagIdx < statsPartIdx, `${ctx}: ${diagEntry} must precede nedo_v4_stats_part`);
        assert.ok(statsFinalizeIdx < encodeIdx, `${ctx}: nedo_v4_stats_finalize must precede nedo_v4_encode_mlp`);
      }
      assert.ok(encodeIdx < aggIndices[0]!, `${ctx}: nedo_v4_encode_mlp must precede the first agg layer`);

      const uniformLabels = aggCaps.map(
        (c) => extractNedoUniformSuffix(c.bufferLabels, c.buffersByBinding[0] ?? ""),
      );
      assert.deepEqual(
        uniformLabels,
        ["u-nedo", "u-nedo-l1", "u-nedo-l2", "u-nedo-l3"],
        `${ctx}: nedo_v4 agg layers must use 4 distinct u-nedo* uniform buffers in layer order`,
      );

      const inertialWrites = writes.filter((w: BufferWrite) => w.buf.label === "u-inertial" || (w.buf.label ?? "").endsWith("-u-inertial"));
      assert.ok(inertialWrites.length > 0, `${ctx}: step must write the u-inertial uniform buffer`);
      const lastInertial = inertialWrites[inertialWrites.length - 1]!;
      const scaleCarryMax = new DataView(
        lastInertial.bytes.buffer as ArrayBuffer,
        lastInertial.bytes.byteOffset + lastInertial.offset + 40,
        4,
      ).getFloat32(0, true);
      assert.equal(
        scaleCarryMax,
        2.0,
        `${ctx}: u-inertial scaleCarryMax (float index 10) must be 2.0, not clamped to 1.0`,
      );
    }
  }
});

test("NeDO v4 ping-pong final latent binds nedo-v0 into dir and scale heads", () => {
  const { api, mock } = loadDeformableChunk();
  const captured = recordComputeDispatches(mock);
  for (const fusedFastPath of [true, false]) {
    const scenario = runNeDOV4Scenario(api, mock, captured, "cloth", fusedFastPath);
    const { caps, ctx } = scenario;
    const dirHead = caps.find((c) => c.entryPoint === "nedo_v4_dir_head");
    assert.ok(dirHead, `${ctx}: missing nedo_v4_dir_head dispatch`);
    assert.ok(
      hasBufferLabel(dirHead!.bufferLabels, "nedo-v0"),
      `${ctx}: nedo_v4_dir_head must bind nedo-v0 (L=${NEDO_V4_AGG_LAYERS})`,
    );
    const scaleHead = findScaleHeadDispatch(caps);
    assert.ok(scaleHead, `${ctx}: missing scale head dispatch (nedo_scale_fused / nedo_scale_pool_part)`);
    assert.ok(
      hasBufferLabel(scaleHead!.bufferLabels, "nedo-v0"),
      `${ctx}: scale head must bind nedo-v0 (L=${NEDO_V4_AGG_LAYERS})`,
    );
  }
});

test("createDeformableSystem hot-swaps eos-nedo-v4-32-q8.mll -> eos-nedo-v4-96-q8.mll -> eos-nedo-v4-32-q8.mll via loadWeights", () => {
  const { api, mock } = loadDeformableChunk();
  const { positions, triangles, pinned } = makeClothGrid3x3();
  const cloth = api.buildClothMeshData(positions, triangles, pinned);
  const sys = api.createDeformableSystem(mock.device, cloth, {
    substeps: 1,
    iterations: 1,
    solverMode: "nedo",
    collisionMode: "dat",
    latentDim: 32,
    batchComputePass: true,
    fusedFastPath: true,
  });
  const readReal = (name: string) => {
    const bytes = fs.readFileSync(path.join(REPO_ROOT, "examples/gosx-docs/public/models", name));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  };
  const stepOnce = (latentDim: number) => {
    assert.equal(sys.stats().modelArch, "nedo_v4", "stats().modelArch must be nedo_v4 after loadWeights");
    assert.equal(sys.stats().latentDim, latentDim, `stats().latentDim must be ${latentDim} after loadWeights`);
    assert.equal(
      sys.step(mock.device.createCommandEncoder({ label: `hotswap-v4-${latentDim}` }), { dt: 1 / 60 }),
      true,
      `step must succeed on nedo_v4 latentDim=${latentDim}`,
    );
  };
  stepOnce(32);
  for (const [name, latentDim] of [["eos-nedo-v4-96-q8.mll", 96], ["eos-nedo-v4-32-q8.mll", 32]] as const) {
    const loaded = sys.loadWeights(readReal(name));
    assert.equal(loaded.config.arch, "nedo_v4", `loadWeights must report arch nedo_v4 for ${name}`);
    assert.equal(loaded.config.latent_dim, latentDim, `loadWeights must report latent_dim ${latentDim} for ${name}`);
    stepOnce(latentDim);
  }
  sys.dispose();
});
