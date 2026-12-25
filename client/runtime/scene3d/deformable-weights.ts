  // Reads NeDO weights from MLL and safetensors files.
  // MLL binary format constants matching m31labs.dev/mll v0.1.0 & eos/runtime/nedo/weights.go.
  const MLL_HEADER_SIZE = 24;
  const MLL_DIR_ENTRY_SIZE = 64;
  const MLL_FLAG_EXTERNAL = 1 << 2;
  const MLL_FLAG_COMPRESSED = 1 << 3;
  const MLL_DTYPE_F16 = 9;
  const MLL_DTYPE_F32 = 10;
  const MLL_DTYPE_Q8 = 13;

  // Canonical NeDO v4 defaults.
  const NEDO_ARCH_V4 = "nedo_v4";
  const NEDO_V4_AGG_LAYERS = 4;
  const NEDO_MAX_AGG_LAYERS = 4;
  const DEFAULT_LOCAL_SCALE_MAX = 2.0;
  const NEDO_ACTIVATION_GELU_TANH = "gelu_tanh";
  const NEDO_MAX_LATENT_DIM = 128;
  const NEDO_MAX_K_HIS = 4;
  const DEFAULT_K_HIS = 4;
  const DEFAULT_LN_EPS = 1e-5;
  const DEFAULT_SCALE_INIT = 0.25;
  const DEFAULT_RMS_EPS = 1e-8;
  const DEFAULT_MAX_LOG_SCALE_DELTA = 0.5;
  const DEFAULT_SCALE_MIN = 1e-4;
  const DEFAULT_SCALE_MAX = 2.0;

  // =========================================================================
  // Part 3: Low-level Binary, Half/BF16, NeDO Config & Weight Packing Helpers
  // =========================================================================

  const _f32ScratchBuf = new ArrayBuffer(4);
  const _u32Scratch = new Uint32Array(_f32ScratchBuf);
  const _f32Scratch = new Float32Array(_f32ScratchBuf);

  function uint32BitsToFloat32(bits: number): number {
    _u32Scratch[0] = bits >>> 0;
    return _f32Scratch[0];
  }

  // Exact IEEE-754 binary16 -> float32 matching eos/runtime/nedo/weights.go.
  function halfToFloat32(bits: number): number {
    const sign = ((bits & 0x8000) << 16) >>> 0;
    const exp = (bits >>> 10) & 0x1f;
    let mant = bits & 0x03ff;
    if (exp === 0) {
      if (mant === 0) return uint32BitsToFloat32(sign);
      let exp32 = 127 - 15 + 1;
      while ((mant & 0x0400) === 0) {
        mant <<= 1;
        exp32--;
      }
      mant &= 0x03ff;
      return uint32BitsToFloat32((sign | (exp32 << 23) | (mant << 13)) >>> 0);
    }
    if (exp === 0x1f) {
      return uint32BitsToFloat32((sign | 0x7f800000 | (mant << 13)) >>> 0);
    }
    const exp32 = exp + (127 - 15);
    return uint32BitsToFloat32((sign | (exp32 << 23) | (mant << 13)) >>> 0);
  }

  function bfloat16ToFloat32(bits: number): number {
    return uint32BitsToFloat32(((bits & 0xffff) << 16) >>> 0);
  }

  function readU64LE(dv: DataView, offset: number): number {
    const lo = dv.getUint32(offset, true);
    const hi = dv.getUint32(offset + 4, true);
    return hi * 4294967296 + lo;
  }

  function decodeUTF8(bytes: Uint8Array): string {
    if (typeof TextDecoder !== "undefined") {
      return new TextDecoder().decode(bytes);
    }
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function toUint8View(input: ArrayBuffer | ArrayBufferView): Uint8Array {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && input.buffer instanceof ArrayBuffer) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new Error("deformable: expected ArrayBuffer or TypedArray");
  }

  function clampInt(val: number | undefined, def: number, min: number, max: number): number {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  }

  function clampNum(val: number | undefined, def: number, min: number, max: number): number {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
  }

  function effectiveLocalScaleMax(cfg: NeDOConfig): number {
    return cfg.local_scale_max && cfg.local_scale_max > 0 ? cfg.local_scale_max : DEFAULT_LOCAL_SCALE_MAX;
  }

  function defaultNeDOConfig(latentDim = 32): NeDOConfig {
    return {
      arch: NEDO_ARCH_V4,
      latent_dim: clampInt(latentDim, 32, 1, NEDO_MAX_LATENT_DIM),
      k_his: 4,
      input_dim: 31,
      activation: NEDO_ACTIVATION_GELU_TANH,
      layer_norm_eps: DEFAULT_LN_EPS,
      scale_init: DEFAULT_SCALE_INIT,
      rms_eps: DEFAULT_RMS_EPS,
      max_log_scale_delta: DEFAULT_MAX_LOG_SCALE_DELTA,
      scale_min: DEFAULT_SCALE_MIN,
      scale_max: DEFAULT_SCALE_MAX,
      num_agg_layers: 4,
      laplacian_agg: true,
      global_context: true,
      local_scale: true,
      local_scale_max: DEFAULT_LOCAL_SCALE_MAX,
      curvature_precond: true,
      edge_weight_agg: true,
      residual_skip: true,
    };
  }

  function normalizeNeDOConfig(raw: Partial<NeDOConfig> | null | undefined, fallbackLatent = 96): NeDOConfig {
    const base = defaultNeDOConfig(raw && raw.latent_dim ? raw.latent_dim : fallbackLatent);
    if (raw) {
      if (typeof raw.arch === "string" && raw.arch) base.arch = raw.arch;
      if (Number.isFinite(raw.latent_dim)) base.latent_dim = Math.trunc(Number(raw.latent_dim));
      if (Number.isFinite(raw.k_his)) base.k_his = Math.trunc(Number(raw.k_his));
      if (Number.isFinite(raw.num_agg_layers)) base.num_agg_layers = Math.trunc(Number(raw.num_agg_layers));
      if (typeof raw.laplacian_agg === "boolean") base.laplacian_agg = raw.laplacian_agg;
      if (typeof raw.local_scale === "boolean") base.local_scale = raw.local_scale;
      if (typeof raw.global_context === "boolean") base.global_context = raw.global_context;
      if (Number.isFinite(raw.local_scale_max)) base.local_scale_max = Number(raw.local_scale_max);
      if (typeof raw.curvature_precond === "boolean") base.curvature_precond = raw.curvature_precond;
      if (typeof raw.edge_weight_agg === "boolean") base.edge_weight_agg = raw.edge_weight_agg;
      if (typeof raw.residual_skip === "boolean") base.residual_skip = raw.residual_skip;
      if (Number.isFinite(raw.input_dim)) {
        base.input_dim = Math.trunc(Number(raw.input_dim));
      } else {
        base.input_dim = 3 + 6 * base.k_his + 4;
      }
      if (typeof raw.activation === "string" && raw.activation) base.activation = raw.activation;
      if (Number.isFinite(raw.layer_norm_eps) && Number(raw.layer_norm_eps) > 0) base.layer_norm_eps = Number(raw.layer_norm_eps);
      if (Number.isFinite(raw.scale_init) && Number(raw.scale_init) > 0) base.scale_init = Number(raw.scale_init);
      if (Number.isFinite(raw.rms_eps) && Number(raw.rms_eps) > 0) base.rms_eps = Number(raw.rms_eps);
      if (Number.isFinite(raw.max_log_scale_delta) && Number(raw.max_log_scale_delta) > 0) base.max_log_scale_delta = Number(raw.max_log_scale_delta);
      if (Number.isFinite(raw.scale_min) && Number(raw.scale_min) > 0) base.scale_min = Number(raw.scale_min);
      if (Number.isFinite(raw.scale_max) && Number(raw.scale_max) > 0) base.scale_max = Number(raw.scale_max);
      const rawHistory = typeof raw.history_at_step_start === "string" ? raw.history_at_step_start.trim().toLowerCase() : "";
      if (rawHistory === "clear" || rawHistory === "reset_scale") base.history_at_step_start = "clear";
      else if (rawHistory === "carry" || rawHistory === "keep_scale" || rawHistory === "preserve") base.history_at_step_start = "preserve";
      const rawInit = typeof raw.initialization === "string" ? raw.initialization.trim().toLowerCase() : "";
      if (rawInit === "inertia-velocity-only") base.initialization = "inertia-velocity-only";
      else if (rawInit === "adaptive-gravity" || rawInit === "inertia-adaptive") base.initialization = "adaptive-gravity";
      else if (rawInit === "inertia" || rawInit === "inertia-full") base.initialization = "inertia";
      else if (rawInit === "default") base.initialization = "default";
      const rawScaleResp = typeof raw.scale_response === "string" ? raw.scale_response.trim().toLowerCase() : "";
      if (rawScaleResp === "log_reciprocal") base.scale_response = "log_reciprocal";
      else if (rawScaleResp === "legacy" || rawScaleResp === "original") base.scale_response = "original";
    }
    validateNeDOConfig(base);
    return base;
  }

  function validateNeDOConfig(cfg: NeDOConfig): void {
    if (cfg.arch !== NEDO_ARCH_V4) {
      throw new Error("deformable: unsupported NeDO arch " + JSON.stringify(cfg.arch));
    }
    if (cfg.latent_dim <= 0 || cfg.latent_dim > NEDO_MAX_LATENT_DIM) {
      throw new Error("deformable: latent_dim " + cfg.latent_dim + " out of [1, " + NEDO_MAX_LATENT_DIM + "]");
    }
    if ((cfg.num_agg_layers ?? 0) !== NEDO_V4_AGG_LAYERS) {
      throw new Error("deformable: nedo_v4 requires num_agg_layers=4");
    }
    if (cfg.laplacian_agg !== true || cfg.global_context !== true || cfg.local_scale !== true || cfg.curvature_precond !== true || cfg.edge_weight_agg !== true || cfg.residual_skip !== true) {
      throw new Error("deformable: nedo_v4 requires laplacian_agg, global_context, local_scale, curvature_precond, edge_weight_agg and residual_skip");
    }
    if (cfg.k_his < 0 || cfg.k_his > NEDO_MAX_K_HIS) {
      throw new Error("deformable: k_his " + cfg.k_his + " out of [0, " + NEDO_MAX_K_HIS + "]");
    }
    const wantIn = 3 + 6 * cfg.k_his + 4;
    if (cfg.input_dim !== wantIn) {
      throw new Error("deformable: input_dim " + cfg.input_dim + " != 3 + 6*k_his + 4 (" + wantIn + ")");
    }
    if (cfg.activation !== NEDO_ACTIVATION_GELU_TANH) {
      throw new Error("deformable: unsupported activation " + JSON.stringify(cfg.activation));
    }
    const localScaleMax = cfg.local_scale_max ?? 0;
    if (!(localScaleMax > 0 && localScaleMax <= 8)) {
      throw new Error("deformable: local_scale_max " + localScaleMax + " out of (0, 8]");
    }
    if (!(cfg.scale_min > 0 && cfg.scale_max > cfg.scale_min)) {
      throw new Error("deformable: invalid scale bounds [" + cfg.scale_min + ", " + cfg.scale_max + "]");
    }
  }

  interface TensorSpec {
    name: string;
    field: keyof Omit<NeDOWeightOffsets, "totalElements">;
    shape: number[];
    elements: number;
    layerIndex?: number;
    key?: "lnWeight" | "lnBias" | "w1" | "b1" | "w2" | "b2";
  }

  function nedoTensorSpecs(cfg: NeDOConfig): TensorSpec[] {
    const h = cfg.latent_dim;
    const f = cfg.input_dim;
    const h4 = 4 * h;
    const mk = (name: string, field: keyof Omit<NeDOWeightOffsets, "totalElements">, shape: number[], layerIndex?: number, key?: TensorSpec["key"]): TensorSpec => {
      let el = 1;
      for (let i = 0; i < shape.length; i++) el *= shape[i];
      return { name, field, shape, elements: el, layerIndex, key };
    };
    const aggIn = 3 * h;
    const dirOut = 5;
    const specs: TensorSpec[] = [
      mk("enc.w1", "encW1", [h, f]),
      mk("enc.b1", "encB1", [h]),
      mk("enc.w2", "encW2", [h, h]),
      mk("enc.b2", "encB2", [h]),
    ];
    const aggLayersCount = NEDO_V4_AGG_LAYERS;
    for (let l = 0; l < aggLayersCount; l++) {
      const prefix = l === 0 ? "agg." : "agg." + l + ".";
      specs.push(mk(prefix + "ln.weight", "aggLNWeight", [aggIn], l, "lnWeight"));
      specs.push(mk(prefix + "ln.bias", "aggLNBias", [aggIn], l, "lnBias"));
      specs.push(mk(prefix + "w1", "aggW1", [h4, aggIn], l, "w1"));
      specs.push(mk(prefix + "b1", "aggB1", [h4], l, "b1"));
      specs.push(mk(prefix + "w2", "aggW2", [h, h4], l, "w2"));
      specs.push(mk(prefix + "b2", "aggB2", [h], l, "b2"));
    }
    specs.push(
      mk("dir.ln.weight", "dirLNWeight", [h]),
      mk("dir.ln.bias", "dirLNBias", [h]),
      mk("dir.w1", "dirW1", [h, h]),
      mk("dir.b1", "dirB1", [h]),
      mk("dir.w2", "dirW2", [dirOut, h]),
      mk("dir.b2", "dirB2", [dirOut]),
      mk("scale.ln.weight", "scaleLNWeight", [h]),
      mk("scale.ln.bias", "scaleLNBias", [h]),
      mk("scale.w1", "scaleW1", [h, h]),
      mk("scale.b1", "scaleB1", [h]),
      mk("scale.w2", "scaleW2", [1, h]),
      mk("scale.b2", "scaleB2", [1]),
    );
    return specs;
  }

  function shapesEqual(a: number[], b: number[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function inferConfigFromShapes(
    override: Partial<NeDOConfig> | null,
    xndo: Partial<NeDOConfig> | null,
    shapeOf: (name: string) => number[] | undefined,
    meta?: Record<string, string>,
  ): NeDOConfig {
    if (override && xndo) return normalizeNeDOConfig({ ...xndo, ...override });
    if (override) return normalizeNeDOConfig(override);
    if (xndo) return normalizeNeDOConfig(xndo);
    const encShape = shapeOf("enc.w1");
    if (!encShape || encShape.length !== 2) {
      throw new Error("deformable: cannot infer NeDO config without 2D enc.w1 tensor");
    }
    const h = encShape[0];
    const inputDim = encShape[1];
    if (!(inputDim >= 7 && (inputDim - 7) % 6 === 0)) {
      throw new Error("deformable: enc.w1 input_dim " + inputDim + " is not 3 + 6*k_his + 4");
    }
    const kHis = (inputDim - 7) / 6;
    const cfg = defaultNeDOConfig(h);
    cfg.k_his = kHis;
    cfg.input_dim = inputDim;
    if (meta) {
      if (meta.arch) cfg.arch = meta.arch;
      if (meta.activation) cfg.activation = meta.activation;
      const pf = (k: string): number | undefined => {
        const v = Number(meta[k]);
        return Number.isFinite(v) && v > 0 ? v : undefined;
      };
      cfg.layer_norm_eps = pf("layer_norm_eps") ?? cfg.layer_norm_eps;
      cfg.scale_init = pf("scale_init") ?? cfg.scale_init;
      cfg.rms_eps = pf("rms_eps") ?? cfg.rms_eps;
      cfg.max_log_scale_delta = pf("max_log_scale_delta") ?? cfg.max_log_scale_delta;
      cfg.local_scale_max = pf("local_scale_max") ?? cfg.local_scale_max;
    }
    validateNeDOConfig(cfg);
    return cfg;
  }

  function packTensors(
    format: "mll" | "safetensors" | "default",
    cfg: NeDOConfig,
    tensors: Record<string, Float32Array>,
    byteLength: number,
    storageDTypes?: Record<string, string>,
  ): ParsedNeDOWeights {
    const specs = nedoTensorSpecs(cfg);
    let total = 0;
    for (let i = 0; i < specs.length; i++) total += specs[i].elements;
    const packedWeights = new Float32Array(total);
    const offsets: any = {
      encW1: 0, encB1: 0, encW2: 0, encB2: 0,
      aggLNWeight: 0, aggLNBias: 0, aggW1: 0, aggB1: 0, aggW2: 0, aggB2: 0,
      dirLNWeight: 0, dirLNBias: 0, dirW1: 0, dirB1: 0, dirW2: 0, dirB2: 0,
      scaleLNWeight: 0, scaleLNBias: 0, scaleW1: 0, scaleB1: 0, scaleW2: 0, scaleB2: 0,
      totalElements: total,
    };
    let cursor = 0;
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      const vals = tensors[sp.name];
      if (!vals || vals.length !== sp.elements) {
        throw new Error("deformable: tensor " + sp.name + " length mismatch (got " + (vals ? vals.length : 0) + ", want " + sp.elements + ")");
      }
      for (let j = 0; j < vals.length; j++) {
        if (!Number.isFinite(vals[j])) {
          throw new Error("deformable: tensor " + sp.name + "[" + j + "] is non-finite");
        }
      }
      if (sp.layerIndex !== undefined && sp.layerIndex > 0 && sp.key) {
        if (!offsets.extraAgg) offsets.extraAgg = [];
        while (offsets.extraAgg.length < sp.layerIndex) {
          offsets.extraAgg.push({ lnWeight: 0, lnBias: 0, w1: 0, b1: 0, w2: 0, b2: 0 });
        }
        offsets.extraAgg[sp.layerIndex - 1][sp.key] = cursor;
      } else {
        offsets[sp.field] = cursor;
      }
      packedWeights.set(vals, cursor);
      cursor += sp.elements;
    }
    return {
      format,
      config: cfg,
      packedWeights,
      offsets: offsets as NeDOWeightOffsets,
      paramCount: total,
      byteLength,
      storageDTypes,
    };
  }

  function parseMLLContainer(data: Uint8Array, cfgOverride: Partial<NeDOConfig> | null): ParsedNeDOWeights {
    if (data.byteLength < MLL_HEADER_SIZE) {
      throw new Error("deformable: MLL file too small (" + data.byteLength + " bytes)");
    }
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const ver16 = dv.getUint16(4, true);
    const major = (ver16 >>> 8) & 0xff;
    const minReaderMinor = data[20];
    if (major !== 1) throw new Error("deformable: unsupported MLL major version " + major);
    if (minReaderMinor > 0) throw new Error("deformable: MLL requires reader >= v1." + minReaderMinor);
    const sectionCount = dv.getUint32(16, true);
    const dirEnd = MLL_HEADER_SIZE + sectionCount * MLL_DIR_ENTRY_SIZE;
    if (dirEnd > data.byteLength) {
      throw new Error("deformable: MLL section directory truncated");
    }

    const sections: Record<string, Uint8Array> = {};
    for (let s = 0; s < sectionCount; s++) {
      const base = MLL_HEADER_SIZE + s * MLL_DIR_ENTRY_SIZE;
      const tag = String.fromCharCode(data[base], data[base + 1], data[base + 2], data[base + 3]);
      const offset = readU64LE(dv, base + 4);
      const size = readU64LE(dv, base + 12);
      const flags = dv.getUint16(base + 52, true);
      if (offset + size > data.byteLength) {
        throw new Error("deformable: MLL section " + tag + " out of bounds");
      }
      if ((flags & MLL_FLAG_EXTERNAL) !== 0 || (flags & MLL_FLAG_COMPRESSED) !== 0) {
        throw new Error("deformable: MLL section " + tag + " uses unsupported external/compressed flag");
      }
      sections[tag] = data.subarray(offset, offset + size);
    }

    let xwgt: {
      tensor_scales?: Record<string, number>;
      tensor_row_scales?: Record<string, number[]>;
    } = {};
    if (sections.XWGT) {
      xwgt = JSON.parse(decodeUTF8(sections.XWGT));
    }
    let xndo: Partial<NeDOConfig> | null = null;
    if (sections.XNDO) {
      xndo = JSON.parse(decodeUTF8(sections.XNDO));
    }

    const strgBytes = sections.STRG;
    if (!strgBytes || strgBytes.byteLength < 4) {
      throw new Error("deformable: MLL container missing STRG section");
    }
    const strgDV = new DataView(strgBytes.buffer, strgBytes.byteOffset, strgBytes.byteLength);
    const strCount = strgDV.getUint32(0, true);
    const strings: string[] = [];
    let sp = 4;
    for (let i = 0; i < strCount; i++) {
      if (sp + 4 > strgBytes.byteLength) throw new Error("deformable: MLL STRG truncated");
      const len = strgDV.getUint32(sp, true);
      sp += 4;
      if (sp + len > strgBytes.byteLength) throw new Error("deformable: MLL STRG string body truncated");
      strings.push(decodeUTF8(strgBytes.subarray(sp, sp + len)));
      sp += len;
    }

    const tnsrBytes = sections.TNSR;
    if (!tnsrBytes || tnsrBytes.byteLength < 4) {
      throw new Error("deformable: MLL container missing TNSR section");
    }
    const tnsrDV = new DataView(tnsrBytes.buffer, tnsrBytes.byteOffset, tnsrBytes.byteLength);
    const tensorCount = tnsrDV.getUint32(0, true);
    let tp = 4;
    const rawEntries: Record<string, { dtype: number; shape: number[]; body: Uint8Array }> = {};
    const storageDTypes: Record<string, string> = {};
    for (let i = 0; i < tensorCount; i++) {
      if (tp + 9 > tnsrBytes.byteLength) throw new Error("deformable: MLL TNSR header truncated");
      const nameIdx = tnsrDV.getUint32(tp, true);
      tp += 4;
      const dtype = tnsrBytes[tp++];
      const rank = tnsrDV.getUint32(tp, true);
      tp += 4;
      if (tp + rank * 8 + 20 > tnsrBytes.byteLength) throw new Error("deformable: MLL TNSR shape/meta truncated");
      const shape: number[] = [];
      for (let r = 0; r < rank; r++) {
        shape.push(readU64LE(tnsrDV, tp));
        tp += 8;
      }
      const bodyOffset = readU64LE(tnsrDV, tp);
      tp += 8;
      const bodySize = readU64LE(tnsrDV, tp);
      tp += 8;
      tp += 4; // flags + pad[3]
      if (bodyOffset + bodySize > tnsrBytes.byteLength) {
        throw new Error("deformable: MLL tensor body out of bounds");
      }
      const name = strings[nameIdx];
      if (!name) throw new Error("deformable: MLL tensor missing STRG name for index " + nameIdx);
      rawEntries[name] = { dtype, shape, body: tnsrBytes.subarray(bodyOffset, bodyOffset + bodySize) };
      storageDTypes[name] = dtype === MLL_DTYPE_F32 ? "f32" : dtype === MLL_DTYPE_F16 ? "f16" : dtype === MLL_DTYPE_Q8 ? "q8" : "dtype(" + dtype + ")";
    }

    const cfg = inferConfigFromShapes(cfgOverride, xndo, (n) => rawEntries[n]?.shape);
    const tensors: Record<string, Float32Array> = {};
    const specs = nedoTensorSpecs(cfg);

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const entry = rawEntries[spec.name];
      if (!entry) throw new Error("deformable: MLL missing required tensor " + spec.name);
      if (!shapesEqual(entry.shape, spec.shape)) {
        throw new Error("deformable: MLL tensor " + spec.name + " shape mismatch");
      }
      const out = new Float32Array(spec.elements);
      const edv = new DataView(entry.body.buffer, entry.body.byteOffset, entry.body.byteLength);
      if (entry.dtype === MLL_DTYPE_F32) {
        if (entry.body.byteLength !== spec.elements * 4) {
          throw new Error("deformable: MLL f32 tensor " + spec.name + " byte size mismatch");
        }
        for (let k = 0; k < spec.elements; k++) out[k] = edv.getFloat32(k * 4, true);
      } else if (entry.dtype === MLL_DTYPE_F16) {
        if (entry.body.byteLength !== spec.elements * 2) {
          throw new Error("deformable: MLL f16 tensor " + spec.name + " byte size mismatch");
        }
        for (let k = 0; k < spec.elements; k++) out[k] = halfToFloat32(edv.getUint16(k * 2, true));
      } else if (entry.dtype === MLL_DTYPE_Q8) {
        if (entry.body.byteLength !== spec.elements) {
          throw new Error("deformable: MLL q8 tensor " + spec.name + " byte size mismatch");
        }
        const rowScales = xwgt.tensor_row_scales ? xwgt.tensor_row_scales[spec.name] : undefined;
        if (rowScales && rowScales.length > 0) {
          if (spec.shape.length !== 2 || rowScales.length !== spec.shape[0]) {
            throw new Error("deformable: MLL q8 row_scales length mismatch for " + spec.name);
          }
          const rows = spec.shape[0];
          const cols = spec.shape[1];
          for (let r = 0; r < rows; r++) {
            const rs = Number(rowScales[r]);
            if (!Number.isFinite(rs) || rs < 0) {
              throw new Error("deformable: MLL q8 invalid row scale for " + spec.name);
            }
            const base = r * cols;
            if (rs === 0) continue;
            for (let c = 0; c < cols; c++) {
              const raw = entry.body[base + c];
              const q = raw > 127 ? raw - 256 : raw;
              out[base + c] = q * rs;
            }
          }
        } else {
          const scale = xwgt.tensor_scales ? Number(xwgt.tensor_scales[spec.name] ?? 0) : 0;
          if (!Number.isFinite(scale) || scale < 0) {
            throw new Error("deformable: MLL q8 invalid tensor scale for " + spec.name);
          }
          if (scale !== 0) {
            for (let k = 0; k < spec.elements; k++) {
              const raw = entry.body[k];
              const q = raw > 127 ? raw - 256 : raw;
              out[k] = q * scale;
            }
          }
        }
      } else {
        throw new Error("deformable: unsupported MLL dtype " + entry.dtype + " for " + spec.name);
      }
      tensors[spec.name] = out;
    }

    return packTensors("mll", cfg, tensors, data.byteLength, storageDTypes);
  }

  function parseSafetensorsContainer(data: Uint8Array, cfgOverride: Partial<NeDOConfig> | null): ParsedNeDOWeights {
    if (data.byteLength < 8) {
      throw new Error("deformable: safetensors payload too small");
    }
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const headerLen = readU64LE(dv, 0);
    if (headerLen <= 0 || 8 + headerLen > data.byteLength) {
      throw new Error("deformable: safetensors header length out of bounds");
    }
    const header = JSON.parse(decodeUTF8(data.subarray(8, 8 + headerLen)));
    const payload = data.subarray(8 + headerLen);
    const meta: Record<string, string> | undefined = header.__metadata__;
    const cfg = inferConfigFromShapes(cfgOverride, null, (n) => header[n]?.shape, meta);
    const specs = nedoTensorSpecs(cfg);
    const tensors: Record<string, Float32Array> = {};
    const storageDTypes: Record<string, string> = {};

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const ent = header[spec.name];
      if (!ent) throw new Error("deformable: safetensors missing required tensor " + spec.name);
      if (!Array.isArray(ent.shape) || !shapesEqual(ent.shape, spec.shape)) {
        throw new Error("deformable: safetensors tensor " + spec.name + " shape mismatch");
      }
      const offs = ent.data_offsets;
      if (!Array.isArray(offs) || offs.length !== 2 || offs[0] < 0 || offs[1] < offs[0] || offs[1] > payload.byteLength) {
        throw new Error("deformable: safetensors invalid data_offsets for " + spec.name);
      }
      const slice = payload.subarray(offs[0], offs[1]);
      const sdv = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
      const dtype = String(ent.dtype || "").toUpperCase();
      storageDTypes[spec.name] = dtype.toLowerCase();
      const out = new Float32Array(spec.elements);
      if (dtype === "F32") {
        if (slice.byteLength !== spec.elements * 4) throw new Error("deformable: safetensors F32 byte size mismatch");
        for (let k = 0; k < spec.elements; k++) out[k] = sdv.getFloat32(k * 4, true);
      } else if (dtype === "F16") {
        if (slice.byteLength !== spec.elements * 2) throw new Error("deformable: safetensors F16 byte size mismatch");
        for (let k = 0; k < spec.elements; k++) out[k] = halfToFloat32(sdv.getUint16(k * 2, true));
      } else if (dtype === "BF16") {
        if (slice.byteLength !== spec.elements * 2) throw new Error("deformable: safetensors BF16 byte size mismatch");
        for (let k = 0; k < spec.elements; k++) out[k] = bfloat16ToFloat32(sdv.getUint16(k * 2, true));
      } else {
        throw new Error("deformable: unsupported safetensors dtype " + dtype + " for " + spec.name);
      }
      tensors[spec.name] = out;
    }

    return packTensors("safetensors", cfg, tensors, data.byteLength, storageDTypes);
  }

  function parseNeDOMLL(
    bytes: ArrayBuffer | Uint8Array,
    configOverride?: Partial<NeDOConfig> | string,
  ): ParsedNeDOWeights {
    const data = toUint8View(bytes);
    let parsedOverride: Partial<NeDOConfig> | null = null;
    if (typeof configOverride === "string" && configOverride.trim().length > 0) {
      parsedOverride = JSON.parse(configOverride);
    } else if (configOverride && typeof configOverride === "object") {
      parsedOverride = configOverride;
    }
    if (
      data.byteLength >= 4 &&
      data[0] === 0x4d && // 'M'
      data[1] === 0x4c && // 'L'
      data[2] === 0x4c && // 'L'
      data[3] === 0x00
    ) {
      return parseMLLContainer(data, parsedOverride);
    }
    return parseSafetensorsContainer(data, parsedOverride);
  }

  // Builds a well-conditioned deterministic NeDO v4 fallback weight pack so demos
  // boot instantaneously before fetching a trained .mll checkpoint. Using the exact
  // odd identity gelu_tanh(x) - gelu_tanh(-x) == x, channels 0..5 route normalized
  // gradients cleanly to a stable descent direction while scale head stays neutral.
  function buildDefaultNeDOWeights(latentDim = 32): ParsedNeDOWeights {
    const cfg = defaultNeDOConfig(latentDim);
    const h = cfg.latent_dim;
    const f = cfg.input_dim;
    const h4 = 4 * h;

    let rng = 0x243f6a88 >>> 0;
    const nextSigned = (): number => {
      rng = (Math.imul(rng ^ 0x9e3779b9, 1664525) + 1013904223) >>> 0;
      return (rng / 2147483648.0) - 1.0;
    };
    const fill = (n: number, scale: number, offset = 0): Float32Array => {
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) a[i] = offset + scale * nextSigned();
      return a;
    };

    const encW1 = fill(h * f, 0.01);
    const encB1 = new Float32Array(h);
    const encW2 = fill(h * h, 0.01);
    const encB2 = new Float32Array(h);

    // Odd-symmetric descent skip for 3D gradient when H >= 6.
    if (h >= 6) {
      for (let d = 0; d < 3; d++) {
        encW1[d * f + d] = 1.0;
        encW1[(d + 3) * f + d] = -1.0;
        encW2[d * h + d] = 1.0;
        encW2[d * h + (d + 3)] = -1.0;
      }
    }

    const aggIn = 3 * h;
    const dirOut = 5;
    const tensors: Record<string, Float32Array> = {
      "enc.w1": encW1,
      "enc.b1": encB1,
      "enc.w2": encW2,
      "enc.b2": encB2,
    };
    const aggLayersCount = NEDO_V4_AGG_LAYERS;
    for (let l = 0; l < aggLayersCount; l++) {
      const prefix = l === 0 ? "agg." : "agg." + l + ".";
      const aggLNWeight = new Float32Array(aggIn).fill(1.0);
      const aggLNBias = new Float32Array(aggIn);
      const aggW1 = fill(h4 * aggIn, 0.02 / Math.sqrt(aggIn));
      const aggB1 = new Float32Array(h4);
      const aggW2 = fill(h * h4, 0.02 / Math.sqrt(h4));
      const aggB2 = new Float32Array(h);
      tensors[prefix + "ln.weight"] = aggLNWeight;
      tensors[prefix + "ln.bias"] = aggLNBias;
      tensors[prefix + "w1"] = aggW1;
      tensors[prefix + "b1"] = aggB1;
      tensors[prefix + "w2"] = aggW2;
      tensors[prefix + "b2"] = aggB2;
    }

    const dirLNWeight = new Float32Array(h).fill(1.0);
    const dirLNBias = new Float32Array(h);
    const dirW1 = fill(h * h, 0.01);
    const dirB1 = new Float32Array(h);
    const dirW2 = fill(dirOut * h, 0.01);
    const dirB2 = new Float32Array(dirOut);

    if (h >= 6) {
      for (let d = 0; d < 3; d++) {
        dirW1[d * h + d] = 1.0;
        dirW1[(d + 3) * h + d] = -1.0;
        dirW2[d * h + d] = -1.0;
        dirW2[d * h + (d + 3)] = 1.0;
      }
    }

    const scaleLNWeight = new Float32Array(h).fill(1.0);
    const scaleLNBias = new Float32Array(h);
    const scaleW1 = fill(h * h, 0.005 / Math.sqrt(h));
    const scaleB1 = new Float32Array(h);
    const scaleW2 = new Float32Array(h);
    const scaleB2 = new Float32Array(1);

    tensors["dir.ln.weight"] = dirLNWeight;
    tensors["dir.ln.bias"] = dirLNBias;
    tensors["dir.w1"] = dirW1;
    tensors["dir.b1"] = dirB1;
    tensors["dir.w2"] = dirW2;
    tensors["dir.b2"] = dirB2;
    tensors["scale.ln.weight"] = scaleLNWeight;
    tensors["scale.ln.bias"] = scaleLNBias;
    tensors["scale.w1"] = scaleW1;
    tensors["scale.b1"] = scaleB1;
    tensors["scale.w2"] = scaleW2;
    tensors["scale.b2"] = scaleB2;

    const packed = packTensors("default", cfg, tensors, 0);
    packed.byteLength = packed.packedWeights.byteLength;
    return packed;
  }
