// Shared MLL v1 container parser & compact MLP packer for GoSX Scene3D ML shaders.
// Byte-compatible with Eos MLL v1 (STRG, TNSR, XWGT, XSHD) and deformable-wgpu.ts.
// Exposed via window.__gosx_scene3d_neural_mll_api.

interface ShaderMLPConfig {
  arch: string;
  kind: string;
  dims: number[];
  activation: string;
  metrics?: Record<string, number>;
}

interface ParsedShaderMLP {
  format: "mll" | "default";
  config: ShaderMLPConfig;
  packedWeights: Float32Array;
  q8Weights?: Uint32Array;
  paramCount: number;
  byteLength: number;
  storageDTypes: Record<string, string>;
}

const WGSL_GELU_TANH = [
  "fn gosxGeluTanh(x: f32) -> f32 {",
  // Bound the cubic argument only. The positive tail of GELU is linear.
  "    let xc = clamp(x, -10.0, 10.0);",
  "    let x3 = xc * xc * xc;",
  "    return 0.5 * x * (1.0 + tanh(0.7978845608028654 * (xc + 0.044715 * x3)));",
  "}",
  "fn gosxSigmoid(x: f32) -> f32 {",
  "    return 1.0 / (1.0 + exp(-clamp(x, -20.0, 20.0)));",
  "}",
  "fn gosxSoftplus(x: f32) -> f32 {",
  "    return log(1.0 + exp(clamp(x, -20.0, 20.0)));",
  "}",
].join("\n");

const WGSL_MLP_HELPERS = [
  WGSL_GELU_TANH,
  "// Evaluates a dense layer y = act(W*x + b) from packed weights buffer.",
  "fn gosxLinearLayer32(",
  "    wBase: u32,",
  "    bBase: u32,",
  "    inDim: u32,",
  "    outDim: u32,",
  "    useAct: bool,",
  "    weights: ptr<storage, array<f32>, read>,",
  "    inVec: ptr<function, array<f32, 32>>,",
  "    outVec: ptr<function, array<f32, 32>>",
  ") {",
  "    for (var o: u32 = 0u; o < outDim; o++) {",
  "        var acc: f32 = (*weights)[bBase + o];",
  "        let rowOff = wBase + o * inDim;",
  "        for (var i: u32 = 0u; i < inDim; i++) {",
  "            acc += (*weights)[rowOff + i] * (*inVec)[i];",
  "        }",
  "        (*outVec)[o] = select(acc, gosxGeluTanh(acc), useAct);",
  "    }",
  "}",
].join("\n");

(function () {
  const MLL_HEADER_SIZE = 24;
  const MLL_DIR_ENTRY_SIZE = 64;
  const MLL_FLAG_EXTERNAL = 1 << 2;
  const MLL_FLAG_COMPRESSED = 1 << 3;
  const MLL_DTYPE_F16 = 9;
  const MLL_DTYPE_F32 = 10;
  const MLL_DTYPE_Q8 = 13;

  const _scratchBuf = new ArrayBuffer(4);
  const _u32View = new Uint32Array(_scratchBuf);
  const _f32View = new Float32Array(_scratchBuf);

  function halfToFloat32(bits: number): number {
    const sign = ((bits & 0x8000) << 16) >>> 0;
    const exp = (bits >>> 10) & 0x1f;
    let mant = bits & 0x03ff;
    if (exp === 0) {
      if (mant === 0) {
        _u32View[0] = sign;
        return _f32View[0];
      }
      let exp32 = 127 - 15 + 1;
      while ((mant & 0x0400) === 0) {
        mant <<= 1;
        exp32--;
      }
      mant &= 0x03ff;
      _u32View[0] = (sign | (exp32 << 23) | (mant << 13)) >>> 0;
      return _f32View[0];
    }
    if (exp === 0x1f) {
      _u32View[0] = (sign | 0x7f800000 | (mant << 13)) >>> 0;
      return _f32View[0];
    }
    _u32View[0] = (sign | ((exp + 112) << 23) | (mant << 13)) >>> 0;
    return _f32View[0];
  }

  function readU64LE(dv: DataView, offset: number): number {
    return dv.getUint32(offset + 4, true) * 4294967296 + dv.getUint32(offset, true);
  }

  function decodeUTF8(bytes: Uint8Array): string {
    if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(bytes);
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
    return out;
  }

  function toUint8View(input: ArrayBuffer | ArrayBufferView): Uint8Array {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && input.buffer instanceof ArrayBuffer) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new Error("neural-mll: expected ArrayBuffer or TypedArray");
  }

  function packShaderMLP(dims: number[], weightsByName: Record<string, Float32Array>, meta: Partial<ShaderMLPConfig> = {}): ParsedShaderMLP {
    if (dims.length !== 4) {
      throw new Error("neural-mll: expected 4 layer dims [in, h1, h2, out], got " + JSON.stringify(dims));
    }
    const order: Array<[string, number]> = [
      ["w1", dims[1]! * dims[0]!],
      ["b1", dims[1]!],
      ["w2", dims[2]! * dims[1]!],
      ["b2", dims[2]!],
      ["w3", dims[3]! * dims[2]!],
      ["b3", dims[3]!],
    ];
    let total = 0;
    for (const [, count] of order) total += count;
    const packed = new Float32Array(total);
    let cursor = 0;
    for (const [name, count] of order) {
      const arr = weightsByName[name];
      if (!arr || arr.length !== count) {
        throw new Error(`neural-mll: tensor ${name} length ${arr ? arr.length : 0} != expected ${count}`);
      }
      for (let i = 0; i < count; i++) {
        if (!Number.isFinite(arr[i]!)) {
          throw new Error(`neural-mll: non-finite weight in ${name}[${i}]`);
        }
      }
      packed.set(arr, cursor);
      cursor += count;
    }
    return {
      format: "default",
      config: {
        arch: meta.arch || "scene3d_mlp_v1",
        kind: meta.kind || "generic",
        dims: dims.slice(),
        activation: meta.activation || "gelu_tanh",
        metrics: meta.metrics,
      },
      packedWeights: packed,
      paramCount: total,
      byteLength: total * 4,
      storageDTypes: {},
    };
  }

  function buildDefaultShaderMLP(dims: number[], kind = "default", gain = 0.05): ParsedShaderMLP {
    const weights: Record<string, Float32Array> = {
      w1: new Float32Array(dims[1]! * dims[0]!),
      b1: new Float32Array(dims[1]!),
      w2: new Float32Array(dims[2]! * dims[1]!),
      b2: new Float32Array(dims[2]!),
      w3: new Float32Array(dims[3]! * dims[2]!),
      b3: new Float32Array(dims[3]!),
    };
    let seed = 0x9e3779b9;
    const fill = (arr: Float32Array, scale: number) => {
      for (let i = 0; i < arr.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        arr[i] = ((seed / 4294967295) * 2 - 1) * scale;
      }
    };
    fill(weights.w1, gain);
    fill(weights.w2, gain);
    fill(weights.w3, gain * 0.5);
    return packShaderMLP(dims, weights, { kind });
  }

  // Each GPU row starts with a floating scale and bias, followed by the
  // original signed Q8 bytes. Keep the full-precision CPU view for reference
  // evaluation, mixed-format models and the existing MLL API.
  function packQ8Rows(dims: number[], matrices: Record<string, { bytes: Uint8Array; scales: number[] }>, tensors: Record<string, Float32Array>): Uint32Array | undefined {
    if (!matrices.w1 || !matrices.w2 || !matrices.w3) return;
    let count = 0;
    for (let l = 1; l <= 3; l++) count += dims[l]! * (2 + Math.ceil(dims[l-1]! / 4));
    const packed = new Uint32Array(count);
    const floats = new Float32Array(packed.buffer);
    let p = 0;
    for (let l = 1; l <= 3; l++) {
      const matrix = matrices["w" + l]!, bias = tensors["b" + l]!, cols = dims[l-1]!;
      for (let row = 0; row < dims[l]!; row++) {
        floats[p++] = matrix.scales[row]!;
        floats[p++] = bias[row]!;
        for (let c = 0; c < cols; c += 4) {
          let word = 0;
          for (let i = 0; i < 4 && c + i < cols; i++) word |= matrix.bytes[row*cols + c + i]! << (8 * i);
          packed[p++] = word;
        }
      }
    }
    return packed;
  }

  function parseShaderMLL(input: ArrayBuffer | ArrayBufferView, expectedDims?: number[]): ParsedShaderMLP {
    const data = toUint8View(input);
    if (data.byteLength < MLL_HEADER_SIZE) {
      throw new Error(`neural-mll: container too small (${data.byteLength} bytes)`);
    }
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const magic = String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!);
    if (magic !== "MLL\x00" && magic !== "MLL1") {
      throw new Error("neural-mll: invalid MLL magic " + JSON.stringify(magic));
    }
    const major = (dv.getUint16(4, true) >>> 8) & 0xff;
    if (major !== 1) throw new Error("neural-mll: unsupported major version " + major);
    const sectionCount = dv.getUint32(16, true);
    if (MLL_HEADER_SIZE + sectionCount * MLL_DIR_ENTRY_SIZE > data.byteLength) {
      throw new Error("neural-mll: section directory truncated");
    }

    const sections: Record<string, Uint8Array> = {};
    for (let s = 0; s < sectionCount; s++) {
      const base = MLL_HEADER_SIZE + s * MLL_DIR_ENTRY_SIZE;
      const tag = String.fromCharCode(data[base]!, data[base + 1]!, data[base + 2]!, data[base + 3]!);
      const offset = readU64LE(dv, base + 4);
      const size = readU64LE(dv, base + 12);
      const flags = dv.getUint16(base + 52, true);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < MLL_HEADER_SIZE + sectionCount * MLL_DIR_ENTRY_SIZE || size > data.byteLength - offset) {
        throw new Error(`neural-mll: section ${tag} out of bounds`);
      }
      if ((flags & MLL_FLAG_EXTERNAL) !== 0 || (flags & MLL_FLAG_COMPRESSED) !== 0) {
        throw new Error(`neural-mll: section ${tag} uses unsupported external/compressed flag`);
      }
      sections[tag] = data.subarray(offset, offset + size);
    }

    const xwgt: { tensor_scales?: Record<string, number>; tensor_row_scales?: Record<string, number[]> } =
      sections.XWGT ? JSON.parse(decodeUTF8(sections.XWGT)) : {};
    const xshd: Partial<ShaderMLPConfig> = sections.XSHD ? JSON.parse(decodeUTF8(sections.XSHD)) : {};

    const strg = sections.STRG;
    if (!strg || strg.byteLength < 4) throw new Error("neural-mll: missing STRG section");
    const strgDV = new DataView(strg.buffer, strg.byteOffset, strg.byteLength);
    const strCount = strgDV.getUint32(0, true);
    const strings: string[] = [];
    let sp = 4;
    for (let i = 0; i < strCount; i++) {
      if (sp > strg.byteLength - 4) throw new Error("neural-mll: STRG cursor out of bounds");
      const len = strgDV.getUint32(sp, true);
      sp += 4;
      if (len > strg.byteLength - sp) throw new Error("neural-mll: STRG string body out of bounds");
      strings.push(decodeUTF8(strg.subarray(sp, sp + len)));
      sp += len;
    }

    const tnsr = sections.TNSR;
    if (!tnsr || tnsr.byteLength < 4) throw new Error("neural-mll: missing TNSR section");
    const tnsrDV = new DataView(tnsr.buffer, tnsr.byteOffset, tnsr.byteLength);
    const tensorCount = tnsrDV.getUint32(0, true);
    let tp = 4;
    const rawTensors: Record<string, Float32Array> = {};
    const shapes: Record<string, number[]> = {};
    const storageDTypes: Record<string, string> = {};
    const q8Matrices: Record<string, { bytes: Uint8Array; scales: number[] }> = {};

    for (let i = 0; i < tensorCount; i++) {
      if (tp > tnsr.byteLength - 9) throw new Error("neural-mll: TNSR tensor header out of bounds");
      const nameIdx = tnsrDV.getUint32(tp, true); tp += 4;
      const dtype = tnsr[tp++]!;
      const rank = tnsrDV.getUint32(tp, true); tp += 4;
      if (rank > Math.floor((tnsr.byteLength - tp - 20) / 8)) throw new Error("neural-mll: TNSR shape cursor out of bounds");
      const shape: number[] = [];
      let elements = 1;
      for (let r = 0; r < rank; r++) {
        if (tp > tnsr.byteLength - 8) throw new Error("neural-mll: TNSR shape out of bounds");
        const d = readU64LE(tnsrDV, tp); tp += 8;
        if (!Number.isSafeInteger(d) || d <= 0 || elements > Number.MAX_SAFE_INTEGER / d) throw new Error("neural-mll: invalid tensor shape");
        shape.push(d);
        elements *= d;
      }
      if (tp > tnsr.byteLength - 20) throw new Error("neural-mll: TNSR body descriptor out of bounds");
      const bodyOffset = readU64LE(tnsrDV, tp); tp += 8;
      const bodySize = readU64LE(tnsrDV, tp); tp += 8;
      tp += 4;
      const name = strings[nameIdx];
      if (!name) throw new Error("neural-mll: missing STRG name for index " + nameIdx);
      if (Object.hasOwn(shapes, name)) throw new Error("neural-mll: duplicate tensor " + name);
      if (!Number.isSafeInteger(bodyOffset) || !Number.isSafeInteger(bodySize) || bodyOffset > tnsr.byteLength || bodySize > tnsr.byteLength - bodyOffset) {
        throw new Error(`neural-mll: tensor body out of bounds for ${name}`);
      }
      const expectedBodySize = elements * (dtype === MLL_DTYPE_F32 ? 4 : dtype === MLL_DTYPE_F16 ? 2 : 1);
      if (!Number.isSafeInteger(expectedBodySize) || bodySize !== expectedBodySize) throw new Error(`neural-mll: invalid body size for ${name}`);
      const body = tnsr.subarray(bodyOffset, bodyOffset + bodySize);
      const edv = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const out = new Float32Array(elements);
      if (dtype === MLL_DTYPE_F32) {
        storageDTypes[name] = "f32";
        for (let k = 0; k < elements; k++) out[k] = edv.getFloat32(k * 4, true);
      } else if (dtype === MLL_DTYPE_F16) {
        storageDTypes[name] = "f16";
        for (let k = 0; k < elements; k++) out[k] = halfToFloat32(edv.getUint16(k * 2, true));
      } else if (dtype === MLL_DTYPE_Q8) {
        storageDTypes[name] = "q8";
        if (shape.length !== 1 && shape.length !== 2) throw new Error(`neural-mll: Q8 tensor ${name} must be a vector or matrix`);
        const rows = shape[0]!;
        const cols = shape.length === 2 ? shape[1]! : 1;
        const rowScales = xwgt.tensor_row_scales ? xwgt.tensor_row_scales[name] : undefined;
        const rowScalesValid = rowScales != null && rowScales.length === rows && Array.from(rowScales as ArrayLike<unknown>).every((scale) => Number.isFinite(Number(scale)) && Number(scale) >= 0);
        const rawTensorScale = xwgt.tensor_scales ? xwgt.tensor_scales[name] : undefined;
        const tensorScale = rawTensorScale == null ? NaN : Number(rawTensorScale);
        const tensorScaleValid = Number.isFinite(tensorScale) && tensorScale >= 0;
        if (!rowScalesValid && !tensorScaleValid) throw new Error(`neural-mll: Q8 tensor ${name} requires valid row scales or tensor scale`);
        if (name === "w1" || name === "w2" || name === "w3") {
          const scales = rowScalesValid ? Array.from(rowScales!, Number) : new Array<number>(rows).fill(tensorScale);
          if (scales.some(scale => !Number.isFinite(Math.fround(scale)))) throw new Error("neural-mll: invalid GPU scale");
          q8Matrices[name] = { bytes: body, scales };
        }
        if (rowScalesValid) {
          for (let r = 0; r < rows; r++) {
            const rs = Number(rowScales[r]);
            const base = r * cols;
            for (let c = 0; c < cols; c++) {
              const raw = body[base + c]!;
              out[base + c] = (raw > 127 ? raw - 256 : raw) * rs;
            }
          }
        } else {
          for (let k = 0; k < elements; k++) {
            const raw = body[k]!;
            out[k] = (raw > 127 ? raw - 256 : raw) * tensorScale;
          }
        }
      } else {
        throw new Error(`neural-mll: unsupported dtype ${dtype} for ${name}`);
      }
      rawTensors[name] = out;
      shapes[name] = shape;
    }

    const w1s = shapes.w1;
    const w3s = shapes.w3;
    const inferredDims = w1s && w3s && w1s.length === 2 && w3s.length === 2
      ? [w1s[1]!, w1s[0]!, w3s[1]!, w3s[0]!]
      : xshd.dims;
    if (!inferredDims || inferredDims.length !== 4 || inferredDims.some((d) => !Number.isSafeInteger(d) || d <= 0)) {
      throw new Error("neural-mll: cannot infer 4-layer MLP dims");
    }
    const [d0, d1, d2, d3] = inferredDims;
    const expectedShapes: Record<string, number[]> = {
      w1: [d1!, d0!], b1: [d1!], w2: [d2!, d1!], b2: [d2!], w3: [d3!, d2!], b3: [d3!],
    };
    for (const [name, expected] of Object.entries(expectedShapes)) {
      if (!shapes[name] || shapes[name]!.length !== expected.length || expected.some((dim, idx) => shapes[name]![idx] !== dim)) {
        throw new Error(`neural-mll: tensor ${name} shape ${JSON.stringify(shapes[name])} != expected ${JSON.stringify(expected)}`);
      }
    }
    if (expectedDims && !expectedDims.every((v, idx) => v === inferredDims[idx])) {
      throw new Error(`neural-mll: dims mismatch got ${JSON.stringify(inferredDims)}, want ${JSON.stringify(expectedDims)}`);
    }
    const packed = packShaderMLP(inferredDims, rawTensors, xshd);
    return {
      ...packed,
      format: "mll",
      byteLength: data.byteLength,
      q8Weights: packQ8Rows(inferredDims, q8Matrices, rawTensors),
      storageDTypes,
    };
  }

  function evalShaderMLPJS(parsed: ParsedShaderMLP, input: number[]): number[] {
    const dims = parsed.config.dims;
    const [d0, d1, d2, d3] = [dims[0]!, dims[1]!, dims[2]!, dims[3]!];
    const w = parsed.packedWeights;
    const geluT = (x: number) => 0.5 * x * (1.0 + Math.tanh(0.7978845608028654 * (x + 0.044715 * x * x * x)));
    const dense = (wOff: number, bOff: number, inD: number, outD: number, x: number[], act: boolean): number[] => {
      const y = new Array<number>(outD);
      for (let o = 0; o < outD; o++) {
        let acc = w[bOff + o]!;
        const r = wOff + o * inD;
        for (let i = 0; i < inD; i++) acc += w[r + i]! * x[i]!;
        y[o] = act ? geluT(acc) : acc;
      }
      return y;
    };
    const b1 = d1 * d0;
    const w2 = b1 + d1;
    const b2 = w2 + d2 * d1;
    const w3 = b2 + d2;
    const b3 = w3 + d3 * d2;
    const h1 = dense(0, b1, d0, d1, input, true);
    const h2 = dense(w2, b2, d1, d2, h1, true);
    return dense(w3, b3, d2, d3, h2, false);
  }

  const api = {
    WGSL_GELU_TANH,
    WGSL_MLP_HELPERS,
    parseShaderMLL,
    packShaderMLP,
    buildDefaultShaderMLP,
    evalShaderMLPJS,
  };
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_neural_mll_api = api;
  (globalThis as any).__gosx_scene3d_neural_mll_api = api;
})();
