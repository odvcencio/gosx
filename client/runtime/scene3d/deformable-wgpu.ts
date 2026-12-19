// WebGPU Declarative Deformable Simulation Runtime (Eos NeDO v4 + Elio Physics/DAT)
// for GoSX Scene3D.
// Exposed via window.__gosx_scene3d_deformable_api.
//
// Features:
//   - Zero-dependency browser parser for sealed Eos .mll (MLL0 + XNDO + XWGT:
//     FP32, IEEE-754 FP16, and per-row/per-tensor packed Q8) and .safetensors
//   - Deterministic fallback NeDO v4 initializer with hot-swap loadWeights()
//   - Cloth (1-ring, incident triangles, rest 2D DmInv, interior dihedral hinges)
//     and 3D Tetrahedral (1-ring, incident tets, 3x3 DmInv, boundary surface tris)
//     CSR builders matching elio/kernelsets/deformable.go
//   - All Eos NeDO v4 WGSL compute shaders (exact 144-byte NeDOUniforms)
//   - All 8 Elio-compatible deformable physics, 48-byte analytical collider,
//     DAT truncation (gamma=0.85) + GD fallback, and smooth normal WGSL shaders
//   - Zero CPU readback: positions & normals carry STORAGE | VERTEX | COPY_DST
//     for direct GoSX RoleVertex binding (slots 0 & 2)
//   - Metal < 48 compute pass command-buffer chunking & Apple Silicon inlineTiming
//     timestamp guard

interface NeDOConfig {
  arch: string;
  latent_dim: number;
  k_his: number;
  input_dim: number;
  activation: string;
  layer_norm_eps: number;
  scale_init: number;
  rms_eps: number;
  max_log_scale_delta: number;
  scale_min: number;
  scale_max: number;
  history_at_step_start?: "clear" | "preserve" | "carry" | "keep_scale" | "reset_scale";
  initialization?: "default" | "inertia" | "adaptive-gravity" | "inertia-velocity-only" | "inertia-adaptive" | "inertia-full";
  scale_response?: "original" | "log_reciprocal" | "legacy";
  num_agg_layers?: number;
  laplacian_agg?: boolean;
  local_scale?: boolean;
  global_context?: boolean;
  local_scale_max?: number;
  curvature_precond?: boolean;
  edge_weight_agg?: boolean;
  residual_skip?: boolean;
}

interface NeDOWeightOffsets {
  encW1: number;
  encB1: number;
  encW2: number;
  encB2: number;
  aggLNWeight: number;
  aggLNBias: number;
  aggW1: number;
  aggB1: number;
  aggW2: number;
  aggB2: number;
  dirLNWeight: number;
  dirLNBias: number;
  dirW1: number;
  dirB1: number;
  dirW2: number;
  dirB2: number;
  scaleLNWeight: number;
  scaleLNBias: number;
  scaleW1: number;
  scaleB1: number;
  scaleW2: number;
  scaleB2: number;
  extraAgg?: Array<{ lnWeight: number; lnBias: number; w1: number; b1: number; w2: number; b2: number }>;
  totalElements: number;
}

interface ParsedNeDOWeights {
  format: "mll" | "safetensors" | "default";
  config: NeDOConfig;
  packedWeights: Float32Array;
  offsets: NeDOWeightOffsets;
  paramCount: number;
  byteLength: number;
  storageDTypes?: Record<string, string>;
}

interface ClothMeshData {
  kind: "cloth";
  numVerts: number;
  numTris: number;
  numHinges: number;
  positions: Float32Array;
  normals: Float32Array;
  invMass: Float32Array;
  vertArea: Float32Array;
  csrRowPtr: Uint32Array;
  csrColIdx: Uint32Array;
  triRowPtr: Uint32Array;
  triIncIdx: Uint32Array;
  triLocalSlot: Uint32Array;
  triV: Uint32Array;
  triDmInv: Float32Array;
  triArea: Float32Array;
  hingeRowPtr: Uint32Array;
  hingeIncIdx: Uint32Array;
  hingeLocalSlot: Uint32Array;
  hingeV: Uint32Array;
  hingeWeight: Float32Array;
  hingeState: Float32Array;
  pinnedMask: Uint8Array;
}

interface TetMeshData {
  kind: "softbody";
  numVerts: number;
  numTets: number;
  numTris: number;
  positions: Float32Array;
  normals: Float32Array;
  invMass: Float32Array;
  vertVol: Float32Array;
  csrRowPtr: Uint32Array;
  csrColIdx: Uint32Array;
  tetRowPtr: Uint32Array;
  tetIncIdx: Uint32Array;
  tetLocalSlot: Uint32Array;
  tetV: Uint32Array;
  tetDmInv: Float32Array;
  tetVol: Float32Array;
  triRowPtr: Uint32Array;
  triIncIdx: Uint32Array;
  triV: Uint32Array;
  surfaceTriangles: Uint32Array;
  pinnedMask: Uint8Array;
}

type DeformableMeshData = ClothMeshData | TetMeshData;

interface DeformableHost {
  inlineTiming?: boolean;
  timing?: boolean;
  create?: (device: any, kind: string, descriptor: any) => any;
  require?: (handle: any) => any;
  validation?: Map<any, any>;
}

interface DeformableMaterialOptions {
  density?: number;
  mu?: number;
  lambda?: number;
  thickness?: number;
  bendingStiffness?: number;
  friction?: number;
  plasticYieldAngle?: number;
  plasticHardening?: number;
}

interface DeformableStrainOptions {
  compressionGain?: number;
  stretchGain?: number;
  creaseGain?: number;
  speedScale?: number;
}

interface DeformableVelocityOptions {
  format?: string;
  hasDepth?: boolean;
  depthFormat?: string;
  clear?: boolean;
  loadOp?: "clear" | "load";
  depthLoadOp?: "clear" | "load";
  depthStoreOp?: "store" | "discard";
  depthWriteEnabled?: boolean;
  depthCompare?: string;
  cullMode?: "none" | "back" | "front";
  jitter?: [number, number];
  prevJitter?: [number, number];
  speedWeight?: number;
  compressionWeight?: number;
  minReactive?: number;
  encoding?: "taau" | "clipW";
  timestampWrites?: Record<string, unknown>;
  inlineTiming?: boolean;
}

interface DeformableCreateOptions {
  kind?: "cloth" | "softbody" | "shell";
  substeps?: number;
  iterations?: number;
  tierIterations?: Record<string, number>;
  solverMode?: "nedo" | "gd";
  collisionMode?: "analytical" | "dat";
  material?: DeformableMaterialOptions;
  strain?: DeformableStrainOptions;
  contactRadius?: number;
  selfContactRadius?: number;
  queryRadius?: number;
  datGamma?: number;
  datRelaxation?: number;
  gdStepSize?: number;
  maxStepLen?: number;
  damping?: number;
  useAdaptiveGravity?: boolean;
  useAnchorLimit?: boolean;
  frictionEps?: number;
  historyAtStepStart?: "clear" | "preserve" | "carry" | "keep_scale" | "reset_scale";
  initialization?: "default" | "inertia" | "adaptive-gravity" | "inertia-velocity-only" | "inertia-adaptive" | "inertia-full";
  scaleResponse?: "original" | "log_reciprocal" | "legacy";
  weights?: ParsedNeDOWeights | ArrayBuffer | Uint8Array;
  uvs?: Float32Array;
  deferNeDOPipelines?: boolean;
  latentDim?: number;
  maxPassesPerCB?: number;
  batchComputePass?: boolean;
  fusedFastPath?: boolean;
  labelPrefix?: string;
  host?: DeformableHost;
}

interface DeformableFrameInput {
  dt?: number;
  simTime?: number;
  /** Index within a batch of fixed ticks recorded before one queue submission. */
  tickIndex?: number;
  /**
   * Whether this is the last tick whose render outputs (strain/AO/tangents)
   * will be consumed. Defaults to true. When false, the render-only
   * strain-wrinkle dispatch is omitted; physics dispatches (including
   * velocity/normals) are unaffected. Tween/multi-tick catch-up callers
   * pass false for intermediate ticks and true (or omit) for the final tick.
   */
  finalTick?: boolean;
  gustStrength?: number;
  gustFreq?: number;
  gravity?: [number, number, number];
  wind?: [number, number, number];
  dragCoeff?: number;
  liftCoeff?: number;
  damping?: number;
  targetStiffness?: number;
  hasTargets?: boolean;
  /**
   * Per-vertex xyz target positions for pinned vertices (rest positions for
   * static pins; valid replacements only for bound pins). Full length
   * (numVerts*3) when supplied; uploaded once per frame on tick 0 so the
   * inertial pass reads them on every substep/tick of the frame unchanged.
   */
  pinTargets?: Float32Array;
  colliders?: Float32Array | Uint8Array | ArrayBuffer | null;
  colliderCount?: number;
  planes?: Float32Array | number[];
  planeCount?: number;
  inlineTiming?: boolean;
  host?: DeformableHost;
  timestampWrites?: Record<string, unknown>;
  sharedComputePass?: any;
  skipSubstepCopy?: boolean;
}

interface DeformableStats {
  numVerts: number;
  kind: "cloth" | "softbody" | "shell";
  substeps: number;
  iterations: number;
  solverMode: "nedo" | "gd";
  collisionMode: "analytical" | "dat";
  modelArch: string;
  latentDim: number;
  weightBytes: number;
  colliderCount: number;
  lastPassesEncoded: number;
  lastDispatchesEncoded: number;
  chunkCount: number;
  submittedCommandBuffers: number;
  inlineTimingGuarded: boolean;
  disposed: boolean;
}

interface DeformableSystem {
  step: (encoder: any, frameInput?: DeformableFrameInput) => boolean;
  copyPrevPositions: (encoder: any) => boolean;
  renderVelocity: (
    encoder: any,
    targetView: any,
    depthView: any,
    viewProj: Float32Array | ArrayLike<number>,
    prevViewProj?: Float32Array | ArrayLike<number> | null,
    opts?: DeformableVelocityOptions,
  ) => boolean;
  drawVelocity: (
    pass: any,
    viewProj: Float32Array | ArrayLike<number>,
    prevViewProj?: Float32Array | ArrayLike<number> | null,
    opts?: DeformableVelocityOptions,
  ) => boolean;
  setIterations: (k: number) => void;
  applyQualityTier: (tier: string) => { iterations: number; matched: boolean };
  setSolverMode: (mode: "nedo" | "gd") => void;
  setCollisionMode: (mode: "analytical" | "dat") => void;
  setColliders: (recordsFloat32OrBytes: Float32Array | Uint8Array | ArrayBuffer | null, count?: number, ids?: readonly string[]) => void;
  resetWeights: () => void;
  loadWeights: (
    mllOrSafetensorsBytes: ArrayBuffer | Uint8Array | ParsedNeDOWeights,
    configOverride?: Partial<NeDOConfig> | string,
  ) => { config: NeDOConfig; paramCount: number; byteLength: number };
  buffers: () => {
    positions: any;
    normals: any;
    uvs: any;
    tangents: any;
    prevPositions: any;
    strainAO: any;
    indices: any;
    scaleState: any;
    colliders: any;
  };
  stats: () => DeformableStats;
  dispose: () => void;
}

(function () {
  const METAL_MAX_COMPUTE_PASSES_PER_CB = 48;
  const COLLIDER_RECORD_BYTES = 48;
  const NEDO_UNIFORM_BYTES = 144;
  const NEDO_RMS_MAX_WORKGROUPS = 256;
  const NEDO_POOL_MAX_WORKGROUPS = 64;
  const DEFAULT_WORKGROUP_SIZE = 64;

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

  const DEFAULT_TIER_ITERATIONS: Record<string, number> = {
    ultra: 6,
    high: 4,
    medium: 2,
    low: 1,
    minimal: 1,
  };

  // =========================================================================
  // Part 1: Eos NeDO v4 WGSL Shaders (144-byte NeDOUniforms)
  // =========================================================================

  const WGSL_NEDO_UNIFORMS = [
    "struct NeDOUniforms {",
    "  num_verts: u32,",
    "  latent_dim: u32,",
    "  k_his: u32,",
    "  input_dim: u32,",
    "  rms_num_groups: u32,",
    "  pool_num_groups: u32,",
    "  rms_eps: f32,",
    "  ln_eps: f32,",
    "  max_log_scale_delta: f32,",
    "  scale_min: f32,",
    "  scale_max: f32,",
    "  local_scale_max: f32,",
    "  off_enc_w1: u32,",
    "  off_enc_b1: u32,",
    "  off_enc_w2: u32,",
    "  off_enc_b2: u32,",
    "  off_agg_ln_w: u32,",
    "  off_agg_ln_b: u32,",
    "  off_agg_w1: u32,",
    "  off_agg_b1: u32,",
    "  off_agg_w2: u32,",
    "  off_agg_b2: u32,",
    "  off_dir_ln_w: u32,",
    "  off_dir_ln_b: u32,",
    "  off_dir_w1: u32,",
    "  off_dir_b1: u32,",
    "  off_dir_w2: u32,",
    "  off_dir_b2: u32,",
    "  off_scale_ln_w: u32,",
    "  off_scale_ln_b: u32,",
    "  off_scale_w1: u32,",
    "  off_scale_b1: u32,",
    "  off_scale_w2: u32,",
    "  off_scale_b2: u32,",
    "  agg_flags: u32,",
    "  out_flags: u32,",
    "}",
  ].join("\n");

  const WGSL_NEDO_GELU = [
    "fn gelu_tanh(x: f32) -> f32 {",
    "  let x3 = x * x * x;",
    "  let inner = clamp(0.7978845608 * (x + 0.044715 * x3), -15.0, 15.0);",
    "  return 0.5 * x * (1.0 + tanh(inner));",
    "}",
  ].join("\n");

  const WGSL_NEDO_SCALE_POOL_PART = [
    WGSL_NEDO_UNIFORMS,
    "@group(0) @binding(0) var<uniform> u: NeDOUniforms;",
    "@group(0) @binding(1) var<storage, read> v1: array<f32>;",
    "@group(0) @binding(2) var<storage, read_write> pool_partials: array<f32>;",
    "var<workgroup> smem: array<f32, 256>;",
    "@compute @workgroup_size(256, 1, 1)",
    "fn nedo_scale_pool_part(",
    "  @builtin(local_invocation_id) lid: vec3<u32>,",
    "  @builtin(workgroup_id) wid: vec3<u32>,",
    ") {",
    "  let c = wid.y;",
    "  if (c >= u.latent_dim || wid.x >= u.pool_num_groups) { return; }",
    "  let stride_grid = u.pool_num_groups * 256u;",
    "  var acc: f32 = 0.0;",
    "  var i = wid.x * 256u + lid.x;",
    "  loop {",
    "    if (i >= u.num_verts) { break; }",
    "    acc = acc + v1[i * u.latent_dim + c];",
    "    i = i + stride_grid;",
    "  }",
    "  smem[lid.x] = acc;",
    "  workgroupBarrier();",
    "  var step: u32 = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { smem[lid.x] = smem[lid.x] + smem[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  if (lid.x == 0u) { pool_partials[c * u.pool_num_groups + wid.x] = smem[0]; }",
    "}",
  ].join("\n");

  const WGSL_NEDO_SCALE_FINALIZE = [
    WGSL_NEDO_UNIFORMS,
    WGSL_NEDO_GELU,
    "@group(0) @binding(0) var<uniform> u: NeDOUniforms;",
    "@group(0) @binding(1) var<storage, read> pool_partials: array<f32>;",
    "@group(0) @binding(2) var<storage, read> weights: array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> scale_state: array<f32>;",
    "var<workgroup> v_bar: array<f32, 128>;",
    "var<workgroup> reduce_buf: array<f32, 256>;",
    "@compute @workgroup_size(256, 1, 1)",
    "fn nedo_scale_finalize(@builtin(local_invocation_id) lid: vec3<u32>) {",
    "  if (u.latent_dim == 0u || u.latent_dim > 128u) { return; }",
    "  let h = u.latent_dim;",
    "  let inv_n = 1.0 / max(f32(u.num_verts), 1.0);",
    "  var ch_val: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    let base = lid.x * u.pool_num_groups;",
    "    var s: f32 = 0.0;",
    "    for (var g: u32 = 0u; g < u.pool_num_groups; g = g + 1u) { s = s + pool_partials[base + g]; }",
    "    ch_val = s * inv_n;",
    "    v_bar[lid.x] = ch_val;",
    "  }",
    "  reduce_buf[lid.x] = ch_val;",
    "  workgroupBarrier();",
    "  var step: u32 = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let mean = reduce_buf[0] / f32(h);",
    "  workgroupBarrier();",
    "  var sq_diff: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    let diff = v_bar[lid.x] - mean;",
    "    sq_diff = diff * diff;",
    "  }",
    "  reduce_buf[lid.x] = sq_diff;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let inv_std = 1.0 / sqrt(reduce_buf[0] / f32(h) + u.ln_eps);",
    "  workgroupBarrier();",
    "  if (lid.x < h) {",
    "    v_bar[lid.x] = (v_bar[lid.x] - mean) * inv_std * weights[u.off_scale_ln_w + lid.x] + weights[u.off_scale_ln_b + lid.x];",
    "  }",
    "  workgroupBarrier();",
    "  var contrib: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    var pre = weights[u.off_scale_b1 + lid.x];",
    "    let row = u.off_scale_w1 + lid.x * h;",
    "    for (var k: u32 = 0u; k < h; k = k + 1u) { pre = pre + weights[row + k] * v_bar[k]; }",
    "    contrib = weights[u.off_scale_w2 + lid.x] * gelu_tanh(pre);",
    "  }",
    "  reduce_buf[lid.x] = contrib;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  if (lid.x == 0u) {",
    "    let raw_l = weights[u.off_scale_b2] + reduce_buf[0];",
    "    let finite_l = select(0.0, raw_l, abs(raw_l) < 1e30);",
    "    let l = clamp(finite_l, -u.max_log_scale_delta, u.max_log_scale_delta);",
    "    let s_prev = scale_state[0];",
    "    let s_new = clamp(s_prev * exp(l), u.scale_min, u.scale_max);",
    "    scale_state[0] = s_new;",
    "    scale_state[2] = l;",
    "    scale_state[3] = s_prev;",
    "  }",
    "}",
  ].join("\n");

  // Single-workgroup coalesced channel pool + LayerNorm + Scale MLP (replaces scale_pool_part + scale_finalize).
  const WGSL_NEDO_SCALE_FUSED = [
    WGSL_NEDO_UNIFORMS,
    WGSL_NEDO_GELU,
    "@group(0) @binding(0) var<uniform> u: NeDOUniforms;",
    "@group(0) @binding(1) var<storage, read> v1: array<f32>;",
    "@group(0) @binding(2) var<storage, read> weights: array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> scale_state: array<f32>;",
    "var<workgroup> pool_smem: array<f32, 256>;",
    "var<workgroup> v_bar: array<f32, 128>;",
    "var<workgroup> reduce_buf: array<f32, 256>;",
    "@compute @workgroup_size(256, 1, 1)",
    "fn nedo_scale_fused(@builtin(local_invocation_id) lid: vec3<u32>) {",
    "  let h = u.latent_dim;",
    "  if (h == 0u || h > 128u) { return; }",
    "  let nRows = 256u / h;",
    "  let laneR = lid.x / h;",
    "  let laneC = lid.x - laneR * h;",
    "  var pAcc: f32 = 0.0;",
    "  if (laneR < nRows) {",
    "    var i: u32 = laneR;",
    "    for (; i + 7u * nRows < u.num_verts; i = i + 8u * nRows) {",
    "      let x0 = v1[(i + 0u * nRows) * h + laneC];",
    "      let x1 = v1[(i + 1u * nRows) * h + laneC];",
    "      let x2 = v1[(i + 2u * nRows) * h + laneC];",
    "      let x3 = v1[(i + 3u * nRows) * h + laneC];",
    "      let x4 = v1[(i + 4u * nRows) * h + laneC];",
    "      let x5 = v1[(i + 5u * nRows) * h + laneC];",
    "      let x6 = v1[(i + 6u * nRows) * h + laneC];",
    "      let x7 = v1[(i + 7u * nRows) * h + laneC];",
    "      pAcc = pAcc + x0;",
    "      pAcc = pAcc + x1;",
    "      pAcc = pAcc + x2;",
    "      pAcc = pAcc + x3;",
    "      pAcc = pAcc + x4;",
    "      pAcc = pAcc + x5;",
    "      pAcc = pAcc + x6;",
    "      pAcc = pAcc + x7;",
    "    }",
    "    for (; i < u.num_verts; i = i + nRows) {",
    "      pAcc = pAcc + v1[i * h + laneC];",
    "    }",
    "  }",
    "  pool_smem[lid.x] = pAcc;",
    "  workgroupBarrier();",
    "  let inv_n = 1.0 / max(f32(u.num_verts), 1.0);",
    "  var ch_val: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    var s: f32 = 0.0;",
    "    for (var r: u32 = 0u; r < nRows; r = r + 1u) { s = s + pool_smem[r * h + lid.x]; }",
    "    ch_val = s * inv_n;",
    "    v_bar[lid.x] = ch_val;",
    "  }",
    "  reduce_buf[lid.x] = ch_val;",
    "  workgroupBarrier();",
    "  var step: u32 = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let mean = reduce_buf[0] / f32(h);",
    "  workgroupBarrier();",
    "  var sq_diff: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    let diff = v_bar[lid.x] - mean;",
    "    sq_diff = diff * diff;",
    "  }",
    "  reduce_buf[lid.x] = sq_diff;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let inv_std = 1.0 / sqrt(reduce_buf[0] / f32(h) + u.ln_eps);",
    "  workgroupBarrier();",
    "  if (lid.x < h) {",
    "    v_bar[lid.x] = (v_bar[lid.x] - mean) * inv_std * weights[u.off_scale_ln_w + lid.x] + weights[u.off_scale_ln_b + lid.x];",
    "  }",
    "  workgroupBarrier();",
    "  var contrib: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    var pre = weights[u.off_scale_b1 + lid.x];",
    "    let row = u.off_scale_w1 + lid.x * h;",
    "    let hAligned4 = h & ~3u;",
    "    for (var k: u32 = 0u; k < hAligned4; k = k + 4u) {",
    "      pre = pre + weights[row + k] * v_bar[k] + weights[row + k + 1u] * v_bar[k + 1u] + weights[row + k + 2u] * v_bar[k + 2u] + weights[row + k + 3u] * v_bar[k + 3u];",
    "    }",
    "    for (var k: u32 = hAligned4; k < h; k = k + 1u) { pre = pre + weights[row + k] * v_bar[k]; }",
    "    contrib = weights[u.off_scale_w2 + lid.x] * gelu_tanh(pre);",
    "  }",
    "  reduce_buf[lid.x] = contrib;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  if (lid.x == 0u) {",
    "    let raw_l = weights[u.off_scale_b2] + reduce_buf[0];",
    "    let finite_l = select(0.0, raw_l, abs(raw_l) < 1e30);",
    "    let l = clamp(finite_l, -u.max_log_scale_delta, u.max_log_scale_delta);",
    "    let s_prev = scale_state[0];",
    "    let s_new = clamp(s_prev * exp(l), u.scale_min, u.scale_max);",
    "    scale_state[0] = s_new;",
    "    scale_state[2] = l;",
    "    scale_state[3] = s_prev;",
    "  }",
    "}",
  ].join("\n");

  // =========================================================================
  // Part 1A: Eos NeDO v4 WGSL Compute Shaders (144-byte NeDOUniforms)
  // v4 curvature stats, multi-workgroup partial pass: per-vertex preconditioned
  // gradient p = g / max(diag_h, 1e-8) plus g/p/log-h sums -> rms_partials[3*groups).
  const WGSL_NEDO_V4_STATS_PART = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read_write> grad_curr: array<f32>;
@group(0) @binding(2) var<storage, read> diag_h: array<f32>;
@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(4) var<storage, read_write> rms_partials: array<f32>;
@group(0) @binding(5) var<storage, read_write> precond_stats: array<f32>;
@group(0) @binding(6) var<storage, read_write> p_curr: array<f32>;
@group(0) @binding(7) var<storage, read_write> sqrt_diag: array<f32>;
var<workgroup> smem_g: array<f32, 256>;
var<workgroup> smem_p: array<f32, 256>;
var<workgroup> smem_l: array<f32, 256>;
@compute @workgroup_size(256, 1, 1)
fn nedo_v4_stats_part(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  if (u.rms_num_groups == 0u) { return; }
  var acc_g: f32 = 0.0;
  var acc_p: f32 = 0.0;
  var acc_l: f32 = 0.0;
  for (var i: u32 = gid.x; i < u.num_verts; i = i + u.rms_num_groups * 256u) {
    let base3 = i * 3u;
    var g0 = grad_curr[base3];
    var g1 = grad_curr[base3 + 1u];
    var g2 = grad_curr[base3 + 2u];
    if (inv_mass[i] <= 0.0) {
      g0 = 0.0;
      g1 = 0.0;
      g2 = 0.0;
      grad_curr[base3] = 0.0;
      grad_curr[base3 + 1u] = 0.0;
      grad_curr[base3 + 2u] = 0.0;
    }
    let hi = max(diag_h[i], 1e-8);
    let p0 = g0 / hi;
    let p1 = g1 / hi;
    let p2 = g2 / hi;
    p_curr[base3] = p0;
    p_curr[base3 + 1u] = p1;
    p_curr[base3 + 2u] = p2;
    sqrt_diag[i] = sqrt(hi);
    acc_g = acc_g + g0 * g0 + g1 * g1 + g2 * g2;
    acc_p = acc_p + p0 * p0 + p1 * p1 + p2 * p2;
    acc_l = acc_l + log(hi);
  }
  smem_g[lid.x] = acc_g;
  smem_p[lid.x] = acc_p;
  smem_l[lid.x] = acc_l;
  workgroupBarrier();
  var step: u32 = 128u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_g[lid.x] = smem_g[lid.x] + smem_g[lid.x + step];
      smem_p[lid.x] = smem_p[lid.x] + smem_p[lid.x + step];
      smem_l[lid.x] = smem_l[lid.x] + smem_l[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    rms_partials[wid.x] = smem_g[0];
    precond_stats[wid.x * 2u] = smem_p[0];
    precond_stats[wid.x * 2u + 1u] = smem_l[0];
  }
}
`;

  // v4 curvature stats finalize (single 256-thread workgroup): reduces the
  // per-group partials into scale_state[1] (rms_g), [4] (rms_p), [5] (mean log h).
  const WGSL_NEDO_V4_STATS_FINALIZE = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> rms_partials: array<f32>;
@group(0) @binding(2) var<storage, read> precond_stats: array<f32>;
@group(0) @binding(3) var<storage, read_write> scale_state: array<f32>;
var<workgroup> smem_g: array<f32, 256>;
var<workgroup> smem_p: array<f32, 256>;
var<workgroup> smem_l: array<f32, 256>;
@compute @workgroup_size(256, 1, 1)
fn nedo_v4_stats_finalize(@builtin(local_invocation_id) lid: vec3<u32>) {
  var acc_g: f32 = 0.0;
  var acc_p: f32 = 0.0;
  var acc_l: f32 = 0.0;
  if (lid.x < u.rms_num_groups) {
    acc_g = rms_partials[lid.x];
    acc_p = precond_stats[lid.x * 2u];
    acc_l = precond_stats[lid.x * 2u + 1u];
  }
  smem_g[lid.x] = acc_g;
  smem_p[lid.x] = acc_p;
  smem_l[lid.x] = acc_l;
  workgroupBarrier();
  var step: u32 = 128u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_g[lid.x] = smem_g[lid.x] + smem_g[lid.x + step];
      smem_p[lid.x] = smem_p[lid.x] + smem_p[lid.x + step];
      smem_l[lid.x] = smem_l[lid.x] + smem_l[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    let denom3 = max(f32(3u * u.num_verts), 1.0);
    let denom_n = max(f32(u.num_verts), 1.0);
    scale_state[1] = sqrt(smem_g[0] / denom3) + u.rms_eps;
    scale_state[4] = sqrt(smem_p[0] / denom3) + u.rms_eps;
    scale_state[5] = smem_l[0] / denom_n;
  }
}
`;

  // v4 curvature stats, single-workgroup variant (no partial buffers).
  const WGSL_NEDO_V4_STATS_SINGLE = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read_write> grad_curr: array<f32>;
@group(0) @binding(2) var<storage, read> diag_h: array<f32>;
@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(4) var<storage, read_write> p_curr: array<f32>;
@group(0) @binding(5) var<storage, read_write> sqrt_diag: array<f32>;
@group(0) @binding(6) var<storage, read_write> scale_state: array<f32>;
var<workgroup> smem_g: array<f32, 256>;
var<workgroup> smem_p: array<f32, 256>;
var<workgroup> smem_l: array<f32, 256>;
@compute @workgroup_size(256, 1, 1)
fn nedo_v4_stats_single(@builtin(local_invocation_id) lid: vec3<u32>) {
  var acc_g: f32 = 0.0;
  var acc_p: f32 = 0.0;
  var acc_l: f32 = 0.0;
  for (var i: u32 = lid.x; i < u.num_verts; i = i + 256u) {
    let base3 = i * 3u;
    var g0 = grad_curr[base3];
    var g1 = grad_curr[base3 + 1u];
    var g2 = grad_curr[base3 + 2u];
    if (inv_mass[i] <= 0.0) {
      g0 = 0.0;
      g1 = 0.0;
      g2 = 0.0;
      grad_curr[base3] = 0.0;
      grad_curr[base3 + 1u] = 0.0;
      grad_curr[base3 + 2u] = 0.0;
    }
    let hi = max(diag_h[i], 1e-8);
    let p0 = g0 / hi;
    let p1 = g1 / hi;
    let p2 = g2 / hi;
    p_curr[base3] = p0;
    p_curr[base3 + 1u] = p1;
    p_curr[base3 + 2u] = p2;
    sqrt_diag[i] = sqrt(hi);
    acc_g = acc_g + g0 * g0 + g1 * g1 + g2 * g2;
    acc_p = acc_p + p0 * p0 + p1 * p1 + p2 * p2;
    acc_l = acc_l + log(hi);
  }
  smem_g[lid.x] = acc_g;
  smem_p[lid.x] = acc_p;
  smem_l[lid.x] = acc_l;
  workgroupBarrier();
  var step: u32 = 128u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_g[lid.x] = smem_g[lid.x] + smem_g[lid.x + step];
      smem_p[lid.x] = smem_p[lid.x] + smem_p[lid.x + step];
      smem_l[lid.x] = smem_l[lid.x] + smem_l[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    let denom3 = max(f32(3u * u.num_verts), 1.0);
    let denom_n = max(f32(u.num_verts), 1.0);
    scale_state[1] = sqrt(smem_g[0] / denom3) + u.rms_eps;
    scale_state[4] = sqrt(smem_p[0] / denom3) + u.rms_eps;
    scale_state[5] = smem_l[0] / denom_n;
  }
}
`;

  // Zero-spill 1-vertex-per-warp (32-thread) v4 curvature-aware Encoder MLP:
  // features are preconditioned grads/history plus raw-grad and centered-log-diag
  // channels (eos/runtime/backends/webgpu/nedo_wgsl.go:1370-1430).
  // Workgroup SRAM only, 0 private spill.
  const WGSL_NEDO_V4_ENCODE_MLP = `${WGSL_NEDO_UNIFORMS}
${WGSL_NEDO_GELU}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> grad_curr: array<f32>;
@group(0) @binding(2) var<storage, read> grad_hist: array<f32>;
@group(0) @binding(3) var<storage, read> dx_hist: array<f32>;
@group(0) @binding(4) var<storage, read> sqrt_diag: array<f32>;
@group(0) @binding(5) var<storage, read> scale_state: array<f32>;
@group(0) @binding(6) var<storage, read> weights: array<f32>;
@group(0) @binding(7) var<storage, read_write> v0: array<f32>;
var<workgroup> smem_feat: array<f32, 32>;
var<workgroup> smem_h1: array<f32, 128>;
@compute @workgroup_size(32, 1, 1)
fn nedo_v4_encode_mlp(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let i = wid.y * 65535u + wid.x;
  let h = u.latent_dim;
  let f = u.input_dim;
  if (i >= u.num_verts || h == 0u || h > 128u || f == 0u || f > 32u) { return; }
  let k3 = 3u * u.k_his;
  if (lid.x < f) {
    let hi = max(sqrt_diag[i] * sqrt_diag[i], 1e-8);
    let rms_p = scale_state[4];
    let rms_g = scale_state[1];
    let s_prev = scale_state[0];
    let scale_prev_norm = s_prev * rms_p + u.rms_eps;
    let mean_log_h = scale_state[5];
    if (lid.x < 3u) {
      smem_feat[lid.x] = (grad_curr[i * 3u + lid.x] / hi) / rms_p;
    } else if (lid.x < 3u + k3) {
      let t = lid.x - 3u;
      let slot = t / 3u;
      let ax = t - slot * 3u;
      smem_feat[lid.x] = (grad_hist[(slot * u.num_verts + i) * 3u + ax] / hi) / rms_p;
    } else if (lid.x < 3u + 2u * k3) {
      let t = lid.x - 3u - k3;
      let slot = t / 3u;
      let ax = t - slot * 3u;
      smem_feat[lid.x] = dx_hist[(slot * u.num_verts + i) * 3u + ax] / scale_prev_norm;
    } else if (lid.x < 3u + 2u * k3 + 3u) {
      let ax = lid.x - (3u + 2u * k3);
      smem_feat[lid.x] = grad_curr[i * 3u + ax] / rms_g;
    } else if (lid.x == 3u + 2u * k3 + 3u) {
      smem_feat[lid.x] = clamp(log(hi) - mean_log_h, -8.0, 8.0) / 4.0;
    }
  }
  workgroupBarrier();
  let f4 = f & ~3u;
  for (var o: u32 = lid.x; o < h; o = o + 32u) {
    var acc = weights[u.off_enc_b1 + o];
    let row = u.off_enc_w1 + o;
    for (var k: u32 = 0u; k < f4; k = k + 4u) {
      acc = acc + weights[row + k * h] * smem_feat[k] + weights[row + (k + 1u) * h] * smem_feat[k + 1u] + weights[row + (k + 2u) * h] * smem_feat[k + 2u] + weights[row + (k + 3u) * h] * smem_feat[k + 3u];
    }
    for (var k: u32 = f4; k < f; k = k + 1u) {
      acc = acc + weights[row + k * h] * smem_feat[k];
    }
    smem_h1[o] = gelu_tanh(acc);
  }
  workgroupBarrier();
  let v0_base = i * h;
  let hAligned4 = h & ~3u;
  for (var o: u32 = lid.x; o < h; o = o + 32u) {
    var acc = weights[u.off_enc_b2 + o];
    let row = u.off_enc_w2 + o;
    for (var k: u32 = 0u; k < hAligned4; k = k + 4u) {
      acc = acc + weights[row + k * h] * smem_h1[k] + weights[row + (k + 1u) * h] * smem_h1[k + 1u] + weights[row + (k + 2u) * h] * smem_h1[k + 2u] + weights[row + (k + 3u) * h] * smem_h1[k + 3u];
    }
    for (var k: u32 = hAligned4; k < h; k = k + 1u) {
      acc = acc + weights[row + k * h] * smem_h1[k];
    }
    v0[v0_base + o] = acc;
  }
}
`;

  // Global-mean pooling of the encoded latents (one thread per channel).
  const WGSL_NEDO_GLOBAL_MEAN = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> v_in: array<f32>;
@group(0) @binding(2) var<storage, read_write> g_mean: array<f32>;
@compute @workgroup_size(128, 1, 1)
fn nedo_global_mean(@builtin(global_invocation_id) gid: vec3<u32>) {
  let c = gid.x;
  if (c >= u.latent_dim || u.num_verts == 0u) { return; }
  var sum: f32 = 0.0;
  // Independent reads preserve exact vertex accumulation order.
  var i: u32 = 0u;
  for (; u.num_verts - i >= 32u; i = i + 32u) {
    let base = i * u.latent_dim + c;
    let stride = u.latent_dim;
    let x0 = v_in[base + 0u * stride];
    let x1 = v_in[base + 1u * stride];
    let x2 = v_in[base + 2u * stride];
    let x3 = v_in[base + 3u * stride];
    let x4 = v_in[base + 4u * stride];
    let x5 = v_in[base + 5u * stride];
    let x6 = v_in[base + 6u * stride];
    let x7 = v_in[base + 7u * stride];
    let x8 = v_in[base + 8u * stride];
    let x9 = v_in[base + 9u * stride];
    let x10 = v_in[base + 10u * stride];
    let x11 = v_in[base + 11u * stride];
    let x12 = v_in[base + 12u * stride];
    let x13 = v_in[base + 13u * stride];
    let x14 = v_in[base + 14u * stride];
    let x15 = v_in[base + 15u * stride];
    let x16 = v_in[base + 16u * stride];
    let x17 = v_in[base + 17u * stride];
    let x18 = v_in[base + 18u * stride];
    let x19 = v_in[base + 19u * stride];
    let x20 = v_in[base + 20u * stride];
    let x21 = v_in[base + 21u * stride];
    let x22 = v_in[base + 22u * stride];
    let x23 = v_in[base + 23u * stride];
    let x24 = v_in[base + 24u * stride];
    let x25 = v_in[base + 25u * stride];
    let x26 = v_in[base + 26u * stride];
    let x27 = v_in[base + 27u * stride];
    let x28 = v_in[base + 28u * stride];
    let x29 = v_in[base + 29u * stride];
    let x30 = v_in[base + 30u * stride];
    let x31 = v_in[base + 31u * stride];
    sum = sum + x0;
    sum = sum + x1;
    sum = sum + x2;
    sum = sum + x3;
    sum = sum + x4;
    sum = sum + x5;
    sum = sum + x6;
    sum = sum + x7;
    sum = sum + x8;
    sum = sum + x9;
    sum = sum + x10;
    sum = sum + x11;
    sum = sum + x12;
    sum = sum + x13;
    sum = sum + x14;
    sum = sum + x15;
    sum = sum + x16;
    sum = sum + x17;
    sum = sum + x18;
    sum = sum + x19;
    sum = sum + x20;
    sum = sum + x21;
    sum = sum + x22;
    sum = sum + x23;
    sum = sum + x24;
    sum = sum + x25;
    sum = sum + x26;
    sum = sum + x27;
    sum = sum + x28;
    sum = sum + x29;
    sum = sum + x30;
    sum = sum + x31;
  }
  for (; i < u.num_verts; i = i + 1u) {
    sum = sum + v_in[i * u.latent_dim + c];
  }
  g_mean[c] = sum / f32(u.num_verts);
}
`;

  // Zero-spill 1-vertex-per-workgroup (64-thread) v4 CSR aggregation + FFN:
  // sqrt_diag edge-weighted neighbor mean, laplacian [v0-mean] and
  // global-mean context channels, LayerNorm over agg_in = 3h,
  // agg_in -> 4h -> h FFN in workgroup SRAM, residual add into v1.
  const WGSL_NEDO_V4_CSR_AGG_FFN = `${WGSL_NEDO_UNIFORMS}
${WGSL_NEDO_GELU}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> v0: array<f32>;
@group(0) @binding(2) var<storage, read> csr_row_ptr: array<u32>;
@group(0) @binding(3) var<storage, read> csr_col_idx: array<u32>;
@group(0) @binding(4) var<storage, read> weights: array<f32>;
@group(0) @binding(5) var<storage, read> g_mean: array<f32>;
@group(0) @binding(6) var<storage, read> sqrt_diag: array<f32>;
@group(0) @binding(7) var<storage, read_write> v1: array<f32>;
var<workgroup> smem_m: array<f32, 384>;
var<workgroup> smem_act: array<f32, 512>;
var<workgroup> smem_red: array<f32, 64>;
@compute @workgroup_size(64, 1, 1)
fn nedo_v4_csr_agg_ffn(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let i = wid.y * 65535u + wid.x;
  let h = u.latent_dim;
  let agg_in = 3u * h;
  if (i >= u.num_verts || h == 0u || h > 128u || agg_in > 384u) { return; }
  let start = csr_row_ptr[i];
  let end = csr_row_ptr[i + 1u];
  let deg = end - start;
  let v_base = i * h;
  for (var c: u32 = lid.x; c < h; c = c + 64u) {
    var w_sum: f32 = 0.0;
    var acc: f32 = 0.0;
    for (var e: u32 = start; e < end; e = e + 1u) {
      let nb = csr_col_idx[e];
      let weight = sqrt_diag[nb];
      w_sum = w_sum + weight;
      acc = acc + weight * v0[nb * h + c];
    }
    if (deg == 0u || w_sum <= 0.0) {
      smem_m[c] = v0[v_base + c];
    } else {
      smem_m[c] = acc / w_sum;
    }
  }
  for (var c: u32 = lid.x; c < h; c = c + 64u) {
    smem_m[h + c] = v0[v_base + c] - smem_m[c];
  }
  for (var c: u32 = lid.x; c < h; c = c + 64u) {
    smem_m[2u * h + c] = g_mean[c];
  }
  workgroupBarrier();
  var localSum: f32 = 0.0;
  for (var c: u32 = lid.x; c < agg_in; c = c + 64u) {
    localSum = localSum + smem_m[c];
  }
  smem_red[lid.x] = localSum;
  workgroupBarrier();
  var step: u32 = 32u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_red[lid.x] = smem_red[lid.x] + smem_red[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let mean = smem_red[0] / f32(agg_in);
  workgroupBarrier();
  var localVar: f32 = 0.0;
  for (var c: u32 = lid.x; c < agg_in; c = c + 64u) {
    let diff = smem_m[c] - mean;
    localVar = localVar + diff * diff;
  }
  smem_red[lid.x] = localVar;
  workgroupBarrier();
  step = 32u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_red[lid.x] = smem_red[lid.x] + smem_red[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let inv_std = 1.0 / sqrt(smem_red[0] / f32(agg_in) + u.ln_eps);
  workgroupBarrier();
  for (var c: u32 = lid.x; c < agg_in; c = c + 64u) {
    smem_m[c] = (smem_m[c] - mean) * inv_std * weights[u.off_agg_ln_w + c] + weights[u.off_agg_ln_b + c];
  }
  workgroupBarrier();
  // For h=32, each lane computes two W1 outputs and a 4-way unrolled W2 output.
  if (h == 32u) {
    let j = lid.x;
    var pre0 = weights[u.off_agg_b1 + j];
    var pre1 = weights[u.off_agg_b1 + j + 64u];
    for (var k: u32 = 0u; k < 96u; k = k + 4u) {
      let input0 = smem_m[k];
      let input1 = smem_m[k + 1u];
      let input2 = smem_m[k + 2u];
      let input3 = smem_m[k + 3u];
      let row = u.off_agg_w1 + k * 128u + j;
      let w00 = weights[row];
      let w10 = weights[row + 64u];
      let w01 = weights[row + 128u];
      let w11 = weights[row + 128u + 64u];
      let w02 = weights[row + 256u];
      let w12 = weights[row + 256u + 64u];
      let w03 = weights[row + 384u];
      let w13 = weights[row + 384u + 64u];
      pre0 = pre0 + w00 * input0;
      pre1 = pre1 + w10 * input0;
      pre0 = pre0 + w01 * input1;
      pre1 = pre1 + w11 * input1;
      pre0 = pre0 + w02 * input2;
      pre1 = pre1 + w12 * input2;
      pre0 = pre0 + w03 * input3;
      pre1 = pre1 + w13 * input3;
    }
    smem_act[j] = gelu_tanh(pre0);
    smem_act[j + 64u] = gelu_tanh(pre1);
    workgroupBarrier();
    if (j < 32u) {
      var acc = weights[u.off_agg_b2 + j];
      let row2 = u.off_agg_w2 + j;
      for (var k: u32 = 0u; k < 128u; k = k + 4u) {
        acc = acc + weights[row2 + k * 32u] * smem_act[k];
        acc = acc + weights[row2 + (k + 1u) * 32u] * smem_act[k + 1u];
        acc = acc + weights[row2 + (k + 2u) * 32u] * smem_act[k + 2u];
        acc = acc + weights[row2 + (k + 3u) * 32u] * smem_act[k + 3u];
      }
      v1[v_base + j] = v0[v_base + j] + acc;
    }
    return;
  }
  let h4 = 4u * h;
  for (var j: u32 = lid.x; j < h4; j = j + 64u) {
    var pre = weights[u.off_agg_b1 + j];
    let row1 = u.off_agg_w1 + j;
    for (var k: u32 = 0u; k < agg_in; k = k + 1u) {
      pre = pre + weights[row1 + k * h4] * smem_m[k];
    }
    smem_act[j] = gelu_tanh(pre);
  }
  workgroupBarrier();
  for (var o: u32 = lid.x; o < h; o = o + 64u) {
    var acc = weights[u.off_agg_b2 + o];
    let row2 = u.off_agg_w2 + o;
    for (var k: u32 = 0u; k < h4; k = k + 1u) {
      acc = acc + weights[row2 + k * h] * smem_act[k];
    }
    v1[v_base + o] = v0[v_base + o] + acc;
  }
}
`;

  // Zero-spill 1-vertex-per-warp (32-thread) v4 Direction Head:
  // LayerNorm + MLP h -> h -> 5 (xyz dir, log-scale, residual alpha logit).
  // Output channel 3 (log-scale) is clamped to [-lmax, lmax]; channel 4
  // (residual alpha logit) is stored raw. Workgroup SRAM only.
  const WGSL_NEDO_V4_DIR_HEAD = `${WGSL_NEDO_UNIFORMS}
${WGSL_NEDO_GELU}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> v_in: array<f32>;
@group(0) @binding(2) var<storage, read> weights: array<f32>;
@group(0) @binding(3) var<storage, read_write> dir_out: array<f32>;
var<workgroup> smem_v: array<f32, 128>;
var<workgroup> smem_r0: array<f32, 32>;
var<workgroup> smem_r1: array<f32, 32>;
var<workgroup> smem_r2: array<f32, 32>;
var<workgroup> smem_r3: array<f32, 32>;
var<workgroup> smem_r4: array<f32, 32>;
@compute @workgroup_size(32, 1, 1)
fn nedo_v4_dir_head(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let i = wid.y * 65535u + wid.x;
  let h = u.latent_dim;
  if (i >= u.num_verts || h == 0u || h > 128u) { return; }
  let lmax = select(2.0, u.local_scale_max, u.local_scale_max > 0.0);
  let v_base = i * h;
  var localSum: f32 = 0.0;
  for (var c: u32 = lid.x; c < h; c = c + 32u) {
    let val = v_in[v_base + c];
    smem_v[c] = val;
    localSum = localSum + val;
  }
  smem_r0[lid.x] = localSum;
  workgroupBarrier();
  var step: u32 = 16u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_r0[lid.x] = smem_r0[lid.x] + smem_r0[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let mean = smem_r0[0] / f32(h);
  workgroupBarrier();
  var localVar: f32 = 0.0;
  for (var c: u32 = lid.x; c < h; c = c + 32u) {
    let diff = smem_v[c] - mean;
    localVar = localVar + diff * diff;
  }
  smem_r0[lid.x] = localVar;
  workgroupBarrier();
  step = 16u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_r0[lid.x] = smem_r0[lid.x] + smem_r0[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let inv_std = 1.0 / sqrt(smem_r0[0] / f32(h) + u.ln_eps);
  workgroupBarrier();
  for (var c: u32 = lid.x; c < h; c = c + 32u) {
    smem_v[c] = (smem_v[c] - mean) * inv_std * weights[u.off_dir_ln_w + c] + weights[u.off_dir_ln_b + c];
  }
  workgroupBarrier();
  let hAligned4 = h & ~3u;
  var p0: f32 = 0.0;
  var p1: f32 = 0.0;
  var p2: f32 = 0.0;
  var p3: f32 = 0.0;
  var p4: f32 = 0.0;
  for (var j: u32 = lid.x; j < h; j = j + 32u) {
    var pre = weights[u.off_dir_b1 + j];
    let row1 = u.off_dir_w1 + j;
    for (var k: u32 = 0u; k < hAligned4; k = k + 4u) {
      pre = pre + weights[row1 + k * h] * smem_v[k] + weights[row1 + (k + 1u) * h] * smem_v[k + 1u] + weights[row1 + (k + 2u) * h] * smem_v[k + 2u] + weights[row1 + (k + 3u) * h] * smem_v[k + 3u];
    }
    for (var k: u32 = hAligned4; k < h; k = k + 1u) {
      pre = pre + weights[row1 + k * h] * smem_v[k];
    }
    let act = gelu_tanh(pre);
    p0 = p0 + weights[u.off_dir_w2 + j] * act;
    p1 = p1 + weights[u.off_dir_w2 + h + j] * act;
    p2 = p2 + weights[u.off_dir_w2 + 2u * h + j] * act;
    p3 = p3 + weights[u.off_dir_w2 + 3u * h + j] * act;
    p4 = p4 + weights[u.off_dir_w2 + 4u * h + j] * act;
  }
  smem_r0[lid.x] = p0;
  smem_r1[lid.x] = p1;
  smem_r2[lid.x] = p2;
  smem_r3[lid.x] = p3;
  smem_r4[lid.x] = p4;
  workgroupBarrier();
  step = 16u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_r0[lid.x] = smem_r0[lid.x] + smem_r0[lid.x + step];
      smem_r1[lid.x] = smem_r1[lid.x] + smem_r1[lid.x + step];
      smem_r2[lid.x] = smem_r2[lid.x] + smem_r2[lid.x + step];
      smem_r3[lid.x] = smem_r3[lid.x] + smem_r3[lid.x + step];
      smem_r4[lid.x] = smem_r4[lid.x] + smem_r4[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    let out_base = i * 5u;
    dir_out[out_base + 0u] = weights[u.off_dir_b2 + 0u] + smem_r0[0];
    dir_out[out_base + 1u] = weights[u.off_dir_b2 + 1u] + smem_r1[0];
    dir_out[out_base + 2u] = weights[u.off_dir_b2 + 2u] + smem_r2[0];
    let d3 = weights[u.off_dir_b2 + 3u] + smem_r3[0];
    dir_out[out_base + 3u] = clamp(d3, -lmax, lmax);
    dir_out[out_base + 4u] = weights[u.off_dir_b2 + 4u] + smem_r4[0];
  }
}
`;

  // v4 scale application: residual-skip (stride 5,
  // u_i = s * exp(clamped log-scale),
  // u_i * rms_p * r - alpha * p_curr with alpha = 0.5*sigmoid(r4)).
  const WGSL_NEDO_V4_APPLY_SCALE = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> dir_out: array<f32>;
@group(0) @binding(2) var<storage, read> scale_state: array<f32>;
@group(0) @binding(3) var<storage, read> p_curr: array<f32>;
@group(0) @binding(4) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(5) var<storage, read_write> dx_pred: array<f32>;
@compute @workgroup_size(64, 1, 1)
fn nedo_v4_apply_scale(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= u.num_verts) { return; }
  let base3 = i * 3u;
  if (inv_mass[i] <= 0.0) {
    dx_pred[base3 + 0u] = 0.0;
    dx_pred[base3 + 1u] = 0.0;
    dx_pred[base3 + 2u] = 0.0;
    return;
  }
  let base = i * 5u;
  let r0 = dir_out[base];
  let r1 = dir_out[base + 1u];
  let r2 = dir_out[base + 2u];
  let r3 = dir_out[base + 3u];
  let r4 = dir_out[base + 4u];
  let lmax = select(2.0, u.local_scale_max, u.local_scale_max > 0.0);
  let u_i = scale_state[0] * exp(clamp(r3, -lmax, lmax));
  let rms_p = scale_state[4];
  let alpha = 0.5 / (1.0 + exp(-clamp(r4, -12.0, 12.0)));
  dx_pred[base3 + 0u] = u_i * rms_p * r0 - alpha * p_curr[base3];
  dx_pred[base3 + 1u] = u_i * rms_p * r1 - alpha * p_curr[base3 + 1u];
  dx_pred[base3 + 2u] = u_i * rms_p * r2 - alpha * p_curr[base3 + 2u];
}
`;

  // =========================================================================
  // Part 2: Elio-Compatible Deformable Physics, Collision & DAT WGSL Shaders
  // Every shader stays within baseline WebGPU limits (<= 8 storage buffers).
  // =========================================================================

  const WGSL_COLLIDER_STRUCT = [
    "struct ColliderRecord {",
    "  a: vec4<f32>,",
    "  b: vec4<f32>,",
    "  c: vec4<f32>,",
    "}",
    "struct ColliderEval {",
    "  dist: f32,",
    "  nrm: vec3<f32>,",
    "}",
    "fn eval_collider(col: ColliderRecord, x: vec3<f32>) -> ColliderEval {",
    "  let kind = u32(col.a.w + 0.5);",
    "  var dist: f32 = 1000000.0;",
    "  var nrm = vec3<f32>(0.0, 1.0, 0.0);",
    "  if (kind == 0u) {",
    "    // Plane: a.xyz = normal, b.xyz = point on plane (matches physics.MarshalGPUCollidersBytes).",
    "    let nRaw = col.a.xyz;",
    "    let nLen = length(nRaw);",
    "    if (nLen > 1e-8) {",
    "      nrm = nRaw / nLen;",
    "      dist = dot(nrm, x - col.b.xyz);",
    "    }",
    "  } else if (kind == 1u) {",
    "    // Sphere: a.xyz = center, b.w = radius.",
    "    let diff = x - col.a.xyz;",
    "    let dLen = length(diff);",
    "    if (dLen > 1e-8) { nrm = diff / dLen; dist = dLen - col.b.w; }",
    "    else { nrm = vec3<f32>(0.0, 1.0, 0.0); dist = -col.b.w; }",
    "  } else if (kind == 2u) {",
    "    // Capsule: segment [a.xyz, b.xyz], radius = b.w.",
    "    let p0 = col.a.xyz;",
    "    let ab = col.b.xyz - p0;",
    "    let ab2 = dot(ab, ab);",
    "    var tSeg: f32 = 0.0;",
    "    if (ab2 > 1e-12) { tSeg = clamp(dot(x - p0, ab) / ab2, 0.0, 1.0); }",
    "    let closest = p0 + tSeg * ab;",
    "    let diff = x - closest;",
    "    let dLen = length(diff);",
    "    if (dLen > 1e-8) { nrm = diff / dLen; dist = dLen - col.b.w; }",
    "    else { nrm = vec3<f32>(0.0, 1.0, 0.0); dist = -col.b.w; }",
    "  } else if (kind == 3u) {",
    "    // Box: center = a.xyz, halfExtents = b.xyz, bevel radius = b.w.",
    "    let rel = x - col.a.xyz;",
    "    let he = col.b.xyz;",
    "    let qx = abs(rel.x) - he.x;",
    "    let qy = abs(rel.y) - he.y;",
    "    let qz = abs(rel.z) - he.z;",
    "    let ox = max(qx, 0.0);",
    "    let oy = max(qy, 0.0);",
    "    let oz = max(qz, 0.0);",
    "    let outLen = sqrt(ox * ox + oy * oy + oz * oz);",
    "    let sx = select(-1.0, 1.0, rel.x >= 0.0);",
    "    let sy = select(-1.0, 1.0, rel.y >= 0.0);",
    "    let sz = select(-1.0, 1.0, rel.z >= 0.0);",
    "    if (outLen > 1e-8) {",
    "      dist = outLen - col.b.w;",
    "      nrm = vec3<f32>(sx * ox, sy * oy, sz * oz) / outLen;",
    "    } else {",
    "      var bestQ = qx; var bx = sx; var by = 0.0; var bz = 0.0;",
    "      if (qy > bestQ) { bestQ = qy; bx = 0.0; by = sy; bz = 0.0; }",
    "      if (qz > bestQ) { bestQ = qz; bx = 0.0; by = 0.0; bz = sz; }",
    "      dist = bestQ - col.b.w;",
    "      nrm = vec3<f32>(bx, by, bz);",
    "    }",
    "  }",
    "  return ColliderEval(dist, nrm);",
    "}",
  ].join("\n");

  const WGSL_INERTIAL_PREDICT = [
    "struct InertialPredictParams {",
    "  vertCount: u32,",
    "  useAdaptive: u32,",
    "  initPosToY: u32,",
    "  hasTargets: u32,",
    "  dt: f32,",
    "  damping: f32,",
    "  gravityX: f32,",
    "  gravityY: f32,",
    "  gravityZ: f32,",
    "  scaleCarryMin: f32,",
    "  scaleCarryMax: f32,",
    "  scaleFallback: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: InertialPredictParams;",
    "@group(0) @binding(1) var<storage, read_write> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> vel: array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> pos_prev: array<f32>;",
    "@group(0) @binding(4) var<storage, read_write> pos_y: array<f32>;",
    "@group(0) @binding(5) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(6) var<storage, read> target_pos: array<f32>;",
    "@group(0) @binding(7) var<storage, read> vel_prev: array<f32>;",
    "@group(0) @binding(8) var<storage, read_write> scale_state: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn inertial_predict(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  // Substep scale carry-over guard (NeDO Sec. 3.1.1): clamp carried scale_state[0]",
    "  // into [1e-6, 1.0] at the start of every substep so a quiet converged frame",
    "  // never strands the next timestep at scale_min (1e-8). Runs before pinned return.",
    "  if (i == 0u && params.scaleCarryMax >= params.scaleCarryMin && params.scaleCarryMax > 0.0) {",
    "    let sPrev = scale_state[0];",
    "    let sFinite = select(params.scaleFallback, sPrev, sPrev > 0.0 && sPrev < 1e30);",
    "    let sClamped = clamp(sFinite, params.scaleCarryMin, params.scaleCarryMax);",
    "    scale_state[0] = sClamped;",
    "    scale_state[3] = sClamped;",
    "  }",
    "  let b = i * 3u;",
    "  let px = pos[b];",
    "  let py = pos[b + 1u];",
    "  let pz = pos[b + 2u];",
    "  pos_prev[b] = px;",
    "  pos_prev[b + 1u] = py;",
    "  pos_prev[b + 2u] = pz;",
    "  let im = inv_mass[i];",
    "  if (im <= 0.0) {",
    "    var kx = px; var ky = py; var kz = pz;",
    "    if (params.hasTargets != 0u) {",
    "      kx = target_pos[b]; ky = target_pos[b + 1u]; kz = target_pos[b + 2u];",
    "    }",
    "    pos_y[b] = kx; pos_y[b + 1u] = ky; pos_y[b + 2u] = kz;",
    "    // With targets active, kx/ky/kz already hold target_pos: snap pos to it even in default init mode (initPosToY==0), so bound pins track replacements on every substep. Static pins see kx==px, so pos is unchanged there.",
    "    if (params.initPosToY != 0u || params.hasTargets != 0u) { pos[b] = kx; pos[b + 1u] = ky; pos[b + 2u] = kz; }",
    "    return;",
    "  }",
    "  let dt = params.dt;",
    "  let dampScale = max(1.0 - params.damping * dt, 0.0);",
    "  let vx = vel[b]; let vy = vel[b + 1u]; let vz = vel[b + 2u];",
    "  let vdx = vx * dampScale; let vdy = vy * dampScale; let vdz = vz * dampScale;",
    "  let g = vec3<f32>(params.gravityX, params.gravityY, params.gravityZ);",
    "  let gLen = length(g);",
    "  var sGrav: f32 = 1.0;",
    "  if (params.useAdaptive == 1u && gLen > 1e-6 && dt > 1e-6) {",
    "    let aEst = vec3<f32>((vx - vel_prev[b]) / dt, (vy - vel_prev[b + 1u]) / dt, (vz - vel_prev[b + 2u]) / dt);",
    "    let aProj = dot(aEst, g) / gLen;",
    "    sGrav = clamp(aProj / gLen, 0.0, 1.0);",
    "  }",
    "  let dt2s = dt * dt * sGrav;",
    "  let vxX = px + dt * vdx;",
    "  let vxY = py + dt * vdy;",
    "  let vxZ = pz + dt * vdz;",
    "  let yx = vxX + dt2s * g.x;",
    "  let yy = vxY + dt2s * g.y;",
    "  let yz = vxZ + dt2s * g.z;",
    "  pos_y[b] = yx; pos_y[b + 1u] = yy; pos_y[b + 2u] = yz;",
    "  if (params.initPosToY != 0u) {",
    "    if (params.useAdaptive == 2u) {",
    "      pos[b] = vxX; pos[b + 1u] = vxY; pos[b + 2u] = vxZ;",
    "    } else {",
    "      pos[b] = yx; pos[b + 1u] = yy; pos[b + 2u] = yz;",
    "    }",
    "  }",
    "}",
  ].join("\n");

  const WGSL_CONTACT_WARM_START = [
    WGSL_COLLIDER_STRUCT,
    "struct ContactWarmStartParams {",
    "  vertCount: u32,",
    "  colliderCount: u32,",
    "  _pad0: vec2<u32>,",
    "  _pad1: vec4<u32>,",
    "  gamma: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: ContactWarmStartParams;",
    "@group(0) @binding(1) var<storage, read_write> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;",
    "@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(4) var<storage, read> colliders: array<ColliderRecord>;",
    "@group(0) @binding(5) var<storage, read_write> pos_anchor: array<f32>;",
    "@group(0) @binding(6) var<storage, read> collider_motion: array<ColliderRecord>;",
    `struct SweepArc {
  start: vec3f,
  tangent: vec3f,
  angle: f32,
  oldHalf: f32,
  newHalf: f32,
  oldCenter: vec3f,
  centerDelta: vec3f,
  radius: f32,
  radiusDelta: f32,
}
fn sweep_axis(arc: SweepArc, t: f32) -> vec3f {
  return cos(arc.angle * t) * arc.start + sin(arc.angle * t) * arc.tangent;
}
fn rotating_capsule_contact(old: ColliderRecord, current: ColliderRecord, p: vec3f, delta: vec3f) -> vec4f {
  let a = old.b.xyz - old.a.xyz;
  let b = current.b.xyz - current.a.xyz;
  let oldHalf = 0.5 * length(a);
  let newHalf = 0.5 * length(b);
  let start = select(b / max(length(b), 1e-8), a / max(length(a), 1e-8), oldHalf > 1e-8);
  let end = select(start, b / max(length(b), 1e-8), newHalf > 1e-8);
  let cosine = clamp(dot(start, end), -1.0, 1.0);
  let side = end - cosine * start;
  let sideLen = length(side);
  let radialReference = select(vec3f(1, 0, 0), vec3f(0, 1, 0), abs(start.x) > abs(start.y));
  let tangent = select(normalize(cross(start, radialReference)), side / max(sideLen, 1e-7), sideLen > 1e-7);
  let angle = atan2(sideLen, cosine);
  let oldCenter = 0.5 * (old.a.xyz + old.b.xyz);
  let centerDelta = 0.5 * (current.a.xyz + current.b.xyz) - oldCenter;
  let arc = SweepArc(start, tangent, angle, oldHalf, newHalf, oldCenter, centerDelta, old.b.w, current.b.w - old.b.w);
  let speed = length(delta - centerDelta) + angle * max(oldHalf, newHalf) + abs(newHalf - oldHalf) + abs(arc.radiusDelta);
  if (speed <= 1e-8) { return vec4f(0, 0, 0, 1); }
  // Midpoint swept sphere bounds the entire capsule arc before the narrow phase.
  let relative = delta - centerDelta;
  let offset = p - oldCenter;
  let nearest = offset + clamp(-dot(offset, relative) / max(dot(relative, relative), 1e-20), 0.0, 1.0) * relative;
  if (length(nearest) > max(oldHalf, newHalf) + max(old.b.w, current.b.w) + 1e-5) { return vec4f(0, 0, 0, 1); }
  var t = 0.0;
  for (var i = 0u; i < 48u; i++) {
    let axis = sweep_axis(arc, t);
    let half = mix(oldHalf, newHalf, t);
    let q = p + t * delta - oldCenter - t * centerDelta;
    let along = clamp(dot(q, axis), -half, half);
    let radial = q - along * axis;
    let d = length(radial);
    let gap = d - (arc.radius + t * arc.radiusDelta);
    if (t == 0.0 && gap < -1e-5) { break; }
    if (gap <= 1e-5 && d > 1e-8) {
      let n = radial / d;
      let u = along / max(half, 1e-8);
      let axisVelocity = angle * (-sin(angle * t) * start + cos(angle * t) * tangent);
      let surfaceSpeed = centerDelta + u * (half * axisVelocity + (newHalf - oldHalf) * axis) + arc.radiusDelta * n;
      let inward = dot(surfaceSpeed - delta, n);
      if (inward > 1e-8) {
        let motion = (1.0 - t) * centerDelta + u * newHalf * sweep_axis(arc, 1.0) - along * axis;
        let carry = dot(motion - (1.0 - t) * (delta - arc.radiusDelta * n), n);
        return vec4f((max(carry, 0.0) + 1e-5) * n, t);
      }
      // A resting/separating contact at the start does not consume the sweep.
      t += 1e-4;
    } else {
      t += max(gap, 0.0) / speed;
    }
    if (t >= 1.0) { break; }
  }
  return vec4f(0, 0, 0, 1);
}`,
    // Ray against the Minkowski sphere, also used for the capsule cylinder.
    "fn contact_sweep_root(offset: vec3<f32>, delta: vec3<f32>, radius: f32) -> f32 {",
    "  let a = dot(delta, delta);",
    "  let b = dot(offset, delta);",
    "  let c = dot(offset, offset) - radius * radius;",
    "  let discriminant = b * b - a * c;",
    "  if (a < 1e-16 || b >= 0.0 || discriminant < 0.0 || c < -1e-7) { return 1.0; }",
    "  return clamp(max(c, 0.0) / (-b + sqrt(discriminant)), 0.0, 1.0);",
    "}",
    "fn contact_sweep_fraction(col: ColliderRecord, p: vec3<f32>, delta: vec3<f32>) -> f32 {",
    "  let a = col.a.xyz;",
    "  let m = p - a;",
    "  let radius = col.b.w;",
    "  var hit = contact_sweep_root(m, delta, radius);",
    "  if (u32(col.a.w + 0.5) != 2u) { return hit; }",
    "  let segment = col.b.xyz - a;",
    "  let segmentLen = length(segment);",
    "  if (segmentLen <= 1e-8) { return hit; }",
    "  hit = min(hit, contact_sweep_root(p - col.b.xyz, delta, radius));",
    "  let axis = segment / segmentLen;",
    "  let along = dot(m, axis);",
    "  let speed = dot(delta, axis);",
    "  let band = contact_sweep_root(m - along * axis, delta - speed * axis, radius);",
    "  let y = along + band * speed;",
    "  if (y >= 0.0 && y <= segmentLen) { hit = min(hit, band); }",
    "  return hit;",
    "}",
    "fn contact_warm_start_vertex(i: u32, sweep: bool) {",
    "  if (i >= params.vertCount) { return; }",
    "  let b = i * 3u;",
    "  let predicted = vec3<f32>(pos[b], pos[b + 1u], pos[b + 2u]);",
    "  var anchor = predicted;",
    "  if (inv_mass[i] > 0.0) {",
    "    let carried = vec3<f32>(pos_prev[b], pos_prev[b + 1u], pos_prev[b + 2u]);",
    "    anchor = carried;",
    "    let delta = predicted - carried;",
    "    if (sweep) {",
    "      var hit = 1.0;",
    "      var correction = vec3<f32>(0.0);",
    "      for (var c = 0u; c < params.colliderCount; c++) {",
    "        let previous = collider_motion[c];",
    "        if (previous.c.w == 0.0) { continue; }",
    "        let current = colliders[c];",
    "        let motion = current.a.xyz - previous.a.xyz;",
    "        let kind = u32(current.a.w + 0.5);",
    "        let axisDelta = (current.b.xyz - previous.b.xyz) - motion;",
    "        if (kind == 2u && (dot(axisDelta, axisDelta) > 1e-12 || previous.b.w != current.b.w)) {",
    "          if (max(length(current.b.xyz - current.a.xyz), length(previous.b.xyz - previous.a.xyz)) <= 1e-8) { continue; }",
    "          let candidate = rotating_capsule_contact(previous, current, carried, delta);",
    "          if (candidate.w < hit) { correction = candidate.xyz; hit = candidate.w; }",
    "          continue;",
    "        }",
    "        let relative = delta - motion;",
    "        let fraction = contact_sweep_fraction(previous, carried, relative);",
    "        if (fraction >= hit) { continue; }",
    "        let contact = eval_collider(previous, carried + fraction * relative);",
    "        if (dot(relative, contact.nrm) >= 0.0) { continue; }",
    "        hit = fraction;",
    "        // Carry the point with the inward normal component of the kinematic motion.",
    "        correction = ((1.0 - fraction) * -dot(relative, contact.nrm) + 1e-5) * contact.nrm;",
    "      }",
    "      anchor += correction;",
    "    }",
    "    // Match Eos ContactWarmStart. Repair the deepest end-pose overlap first.",
    "    for (var recovery = 0u; recovery < 12u; recovery++) {",
    "      var depth = 0.0;",
    "      var direction = vec3<f32>(0.0);",
    "      for (var c = 0u; c < params.colliderCount; c++) {",
    "        let col = colliders[c];",
    "        if (col.c.x <= 0.0 || col.c.w < -0.5) { continue; }",
    "        let ev = eval_collider(col, anchor);",
    "        if (-ev.dist <= depth) { continue; }",
    "        depth = -ev.dist;",
    "        direction = ev.nrm;",
    "        if (u32(col.a.w + 0.5) == 2u && ev.dist <= -col.b.w + 1e-8) {",
    "          let axis = col.b.xyz - col.a.xyz;",
    "          let side = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), axis.x * axis.x > axis.y * axis.y);",
    "          let radial = cross(axis, side);",
    "          if (dot(radial, radial) > 0.0) { direction = normalize(radial); }",
    "        }",
    "      }",
    "      if (depth == 0.0) { break; }",
    "      anchor += (depth + 1e-5) * direction;",
    "    }",
    "    var fraction = 1.0;",
    "    let gamma = clamp(params.gamma, 0.01, 0.999);",
    "    for (var c = 0u; c < params.colliderCount; c++) {",
    "      let col = colliders[c];",
    "      if (col.c.x <= 0.0 || col.c.w < -0.5) { continue; }",
    "      let ev = eval_collider(col, anchor);",
    "      let inward = -dot(ev.nrm, delta);",
    "      if (inward > 1e-10) { fraction = min(fraction, gamma * max(ev.dist, 0.0) / inward); }",
    "    }",
    "    let start = anchor + fraction * delta;",
    "    pos[b] = start.x; pos[b + 1u] = start.y; pos[b + 2u] = start.z;",
    "  }",
    "  pos_anchor[b] = anchor.x; pos_anchor[b + 1u] = anchor.y; pos_anchor[b + 2u] = anchor.z;",
    "}",
    "@compute @workgroup_size(64, 1, 1)",
    "fn contact_warm_start(@builtin(global_invocation_id) gid: vec3<u32>) { contact_warm_start_vertex(gid.x, false); }",
    "@compute @workgroup_size(64, 1, 1)",
    "fn contact_swept_warm_start(@builtin(global_invocation_id) gid: vec3<u32>) { contact_warm_start_vertex(gid.x, true); }",
  ].join("\n");

  const WGSL_CLOTH_SELF_CONTACT = `
${WGSL_COLLIDER_STRUCT}
struct ClothContactParams {
  vertices: u32,
  nodeCount: u32,
  radius: f32,
  fixedScale: f32,
}
struct ClothExternalContactParams { vertices: u32, colliderCount: u32, padding: vec2u }
struct ClothContactBounds { low: vec3f, high: vec3f }
struct ClothContactPair { a: vec3f, b: vec3f, distance2: f32 }
alias ClothTri = array<vec3f, 3>;

@group(0) @binding(0) var<uniform> contact: ClothContactParams;
@group(0) @binding(1) var<storage, read_write> clothPosition: array<f32>;
@group(0) @binding(2) var<storage, read> clothPrevious: array<f32>;
@group(0) @binding(3) var<storage, read> clothInvMass: array<f32>;
@group(0) @binding(4) var<storage, read> clothTopology: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> clothBounds: array<ClothContactBounds>;
@group(0) @binding(6) var<storage, read_write> clothCorrection: array<atomic<i32>>;
@group(0) @binding(7) var<uniform> clothExternal: ClothExternalContactParams;
@group(0) @binding(8) var<storage, read> clothColliders: array<ColliderRecord>;

fn cloth_now(index: u32) -> vec3f {
  let i = 3u * index;
  return vec3f(clothPosition[i], clothPosition[i + 1u], clothPosition[i + 2u]);
}
fn cloth_before(index: u32) -> vec3f {
  let i = 3u * index;
  return vec3f(clothPrevious[i], clothPrevious[i + 1u], clothPrevious[i + 2u]);
}
fn cloth_bounds(indices: vec3u) -> ClothContactBounds {
  let a = cloth_now(indices.x);
  let b = cloth_now(indices.y);
  let c = cloth_now(indices.z);
  let d = cloth_before(indices.x);
  let e = cloth_before(indices.y);
  let f = cloth_before(indices.z);
  return ClothContactBounds(min(min(min(a, b), c), min(min(d, e), f)), max(max(max(a, b), c), max(max(d, e), f)));
}

@compute @workgroup_size(64)
fn cloth_refit(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= contact.nodeCount) { return; }
  let span = clothTopology[id.x].xy;
  var bounds = cloth_bounds(clothTopology[contact.nodeCount + span.x].xyz);
  // Nodes own contiguous triangle spans. This refits every level without
  // inter-workgroup synchronization and retains swept bounds for fast folds.
  for (var i = span.x + 1u; i < span.y; i++) {
    let next = cloth_bounds(clothTopology[contact.nodeCount + i].xyz);
    bounds = ClothContactBounds(min(bounds.low, next.low), max(bounds.high, next.high));
  }
  clothBounds[id.x] = bounds;
}

fn cloth_combine(tri: ClothTri, bary: vec3f) -> vec3f {
  return tri[0] * bary.x + tri[1] * bary.y + tri[2] * bary.z;
}

fn cloth_edge_fraction(p: vec3f, a: vec3f, e: vec3f) -> f32 {
  return clamp(dot(p - a, e) / max(dot(e, e), 1e-20), 0.0, 1.0);
}
fn cloth_face_weights(p: vec3f, tri: ClothTri) -> vec3f {
  let u = tri[1] - tri[0];
  let v = tri[2] - tri[0];
  let n = cross(u, v);
  let area2 = dot(n, n);
  if (area2 > 1e-20) {
    let d = p - tri[0];
    let s = dot(cross(d, v), n) / area2;
    let t = dot(cross(u, d), n) / area2;
    if (s >= 0.0 && t >= 0.0 && s + t <= 1.0) { return vec3f(1.0 - s - t, s, t); }
  }
  var best = vec3f(1, 0, 0);
  var distance2 = 1e30;
  for (var i = 0u; i < 3u; i++) {
    let j = (i + 1u) % 3u;
    let e = tri[j] - tri[i];
    let t = cloth_edge_fraction(p, tri[i], e);
    let delta = p - (tri[i] + t * e);
    let d = dot(delta, delta);
    if (d < distance2) {
      distance2 = d;
      best = vec3f(0);
      best[i] = 1.0 - t;
      best[j] = t;
    }
  }
  return best;
}

fn cloth_edge_pair(a: vec3f, b: vec3f, u: vec3f, v: vec3f) -> vec2f {
  let r = a - b;
  let uu = dot(u, u);
  let vv = dot(v, v);
  let uv = dot(u, v);
  let ur = dot(u, r);
  let vr = dot(v, r);
  let denom = dot(cross(u, v), cross(u, v));
  var s = clamp((uv * vr - ur * vv) / max(denom, 1e-20), 0.0, 1.0);
  var t = (uv * s + vr) / max(vv, 1e-20);
  if (t <= 0.0 || t >= 1.0) {
    t = clamp(t, 0.0, 1.0);
    s = clamp((uv * t - ur) / max(uu, 1e-20), 0.0, 1.0);
  }
  return vec2f(s, clamp(t, 0.0, 1.0));
}
fn cloth_feature(a: ClothTri, b: ClothTri, feature: u32) -> ClothContactPair {
  var u = vec3f(0);
  var v = vec3f(0);
  if (feature < 3u) {
    u[feature] = 1.0;
    v = cloth_face_weights(a[feature], b);
  } else if (feature < 6u) {
    v[feature - 3u] = 1.0;
    u = cloth_face_weights(b[feature - 3u], a);
  } else {
    let i = (feature - 6u) / 3u;
    let j = (feature - 6u) % 3u;
    let p = (i + 1u) % 3u;
    let q = (j + 1u) % 3u;
    let st = cloth_edge_pair(a[i], b[j], a[p] - a[i], b[q] - b[j]);
    u[i] = 1.0 - st.x;
    u[p] = st.x;
    v[j] = 1.0 - st.y;
    v[q] = st.y;
  }
  let diff = cloth_combine(a, u) - cloth_combine(b, v);
  return ClothContactPair(u, v, dot(diff, diff));
}

fn cloth_add(index: u32, correction: vec3f) {
  let q = vec3i(round(correction * contact.fixedScale));
  if (all(q == vec3i(0))) { return; }
  let i = 4u * index;
  atomicAdd(&clothCorrection[i], q.x);
  atomicAdd(&clothCorrection[i + 1u], q.y);
  atomicAdd(&clothCorrection[i + 2u], q.z);
  atomicAdd(&clothCorrection[i + 3u], 1);
}
fn cloth_solve_pair(ia: vec3u, ib: vec3u) {
  if (any(ia == vec3u(ib.x)) || any(ia == vec3u(ib.y)) || any(ia == vec3u(ib.z))) { return; }
  let a = ClothTri(cloth_before(ia.x), cloth_before(ia.y), cloth_before(ia.z));
  let b = ClothTri(cloth_before(ib.x), cloth_before(ib.y), cloth_before(ib.z));
  let da = ClothTri(cloth_now(ia.x) - a[0], cloth_now(ia.y) - a[1], cloth_now(ia.z) - a[2]);
  let db = ClothTri(cloth_now(ib.x) - b[0], cloth_now(ib.y) - b[1], cloth_now(ib.z) - b[2]);
  let ma = vec3f(clothInvMass[ia.x], clothInvMass[ia.y], clothInvMass[ia.z]);
  let mb = vec3f(clothInvMass[ib.x], clothInvMass[ib.y], clothInvMass[ib.z]);
  if (all(ma == vec3f(0)) && all(mb == vec3f(0))) { return; }
  var maxSpeed2 = 0.0;
  for (var i = 0u; i < 3u; i++) {
    for (var j = 0u; j < 3u; j++) {
      let rel = da[i] - db[j];
      maxSpeed2 = max(maxSpeed2, dot(rel, rel));
    }
  }
  let speed = sqrt(maxSpeed2);
  for (var feature = 0u; feature < 15u; feature++) {
    cloth_solve_feature(ia, ib, a, b, da, db, ma, mb, speed, feature);
  }
}
fn cloth_solve_feature(ia: vec3u, ib: vec3u, a: ClothTri, b: ClothTri, da: ClothTri, db: ClothTri, ma: vec3f, mb: vec3f, speed: f32, feature: u32) {
  let tolerance = max(1e-6, contact.radius * 0.0001);
  var t = 0.0;
  for (var i = 0u; i < 32u; i++) {
    let at = ClothTri(a[0] + t * da[0], a[1] + t * da[1], a[2] + t * da[2]);
    let bt = ClothTri(b[0] + t * db[0], b[1] + t * db[1], b[2] + t * db[2]);
    let hit = cloth_feature(at, bt, feature);
    let distance = sqrt(hit.distance2);
    let gap = distance - contact.radius;
    if (gap <= tolerance) {
      let relative = cloth_combine(da, hit.a) - cloth_combine(db, hit.b);
      var n = cloth_combine(at, hit.a) - cloth_combine(bt, hit.b);
      if (distance <= 1e-8) {
        n = cross(bt[1] - bt[0], bt[2] - bt[0]);
        if (dot(n, n) <= 1e-20) { n = -relative; }
        if (dot(n, n) <= 1e-20) { return; }
        if (dot(n, relative) > 0.0) { n = -n; }
      }
      n = normalize(n);
      let correctionDepth = contact.radius + tolerance - distance - (1.0 - t) * dot(relative, n);
      let denominator = dot(ma, hit.a * hit.a) + dot(mb, hit.b * hit.b);
      if (correctionDepth > tolerance * 0.5 && denominator > 1e-20) {
        // The bound keeps fixed-point sums within i32 even when every triangle
        // could contribute at the same vertex. Repeated passes settle overlaps.
        let limit = 8.0 * contact.radius;
        for (var j = 0u; j < 3u; j++) {
          cloth_add(ia[j], n * min(limit, correctionDepth * ma[j] * hit.a[j] / denominator));
          cloth_add(ib[j], -n * min(limit, correctionDepth * mb[j] * hit.b[j] / denominator));
        }
        return;
      }
      if (speed <= 1e-8) { return; }
      t += max(tolerance / speed, 1e-4);
    } else {
      if (speed <= 1e-8) { return; }
      t += gap / speed;
    }
    if (t > 1.0) { return; }
  }
}

@compute @workgroup_size(64)
fn cloth_gather(@builtin(global_invocation_id) id: vec3u) {
  let triangle = id.x;
  if (triangle >= arrayLength(&clothTopology) - contact.nodeCount) { return; }
  let ia = clothTopology[contact.nodeCount + triangle].xyz;
  let query = cloth_bounds(ia);
  let radius = vec3f(contact.radius);
  var index = 0u;
  while (index < contact.nodeCount) {
    let node = clothTopology[index];
    let bounds = clothBounds[index];
    if (node.y <= triangle + 1u || any(query.low - radius > bounds.high) || any(query.high + radius < bounds.low)) {
      index = node.z;
      continue;
    }
    if (node.w != 0u) {
      for (var other = max(triangle + 1u, node.x); other < node.y; other++) {
        let ib = clothTopology[contact.nodeCount + other].xyz;
        let candidate = cloth_bounds(ib);
        if (all(query.low - radius <= candidate.high) && all(query.high + radius >= candidate.low)) { cloth_solve_pair(ia, ib); }
      }
    }
    index += 1u;
  }
}

@compute @workgroup_size(64)
fn cloth_apply(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= contact.vertices) { return; }
  let i = 4u * id.x;
  let count = atomicExchange(&clothCorrection[i + 3u], 0);
  if (count == 0) { return; }
  let dx = f32(atomicExchange(&clothCorrection[i], 0));
  let dy = f32(atomicExchange(&clothCorrection[i + 1u], 0));
  let dz = f32(atomicExchange(&clothCorrection[i + 2u], 0));
  let correction = vec3f(dx, dy, dz) / (f32(count) * contact.fixedScale);
  // Self-contact follows DAT. Bound its correction by the active rigid
  // surfaces so resolving a fold cannot push cloth through a collider.
  let current = cloth_now(id.x);
  var fraction = 1.0;
  for (var j = 0u; j < clothExternal.colliderCount; j++) {
    let collider = clothColliders[j];
    if (collider.c.x <= 0.0 || collider.c.w < -0.5) { continue; }
    let surface = eval_collider(collider, current);
    let inward = -dot(surface.nrm, correction);
    if (inward > 1e-10) {
      fraction = min(fraction, 0.999 * max(surface.dist, 0.0) / inward);
    }
  }
  let p = 3u * id.x;
  clothPosition[p] += fraction * correction.x;
  clothPosition[p + 1u] += fraction * correction.y;
  clothPosition[p + 2u] += fraction * correction.z;
}
`;

  // Morton order keeps the refit spatially coherent without changing solver
  // topology, pin indices, or the Eos checkpoint's neighbor graph.
  function buildClothContactTopology(mesh: ClothMeshData): { data: Uint32Array; nodes: number; maxDegree: number } {
    const { triV, positions, numTris, triRowPtr } = mesh;
    const centers = new Float32Array(numTris * 3);
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < numTris; i++) {
      for (let lane = 0; lane < 3; lane++) {
        const c = (positions[3 * triV[3 * i]! + lane]! + positions[3 * triV[3 * i + 1]! + lane]! +
          positions[3 * triV[3 * i + 2]! + lane]!) / 3;
        centers[3 * i + lane] = c;
        low[lane] = Math.min(low[lane]!, c);
        high[lane] = Math.max(high[lane]!, c);
      }
    }
    function spread(value: number): number {
      value = (value | value << 16) & 0x030000ff;
      value = (value | value << 8) & 0x0300f00f;
      value = (value | value << 4) & 0x030c30c3;
      return (value | value << 2) & 0x09249249;
    }
    const order = Array.from({ length: numTris }, (_, index) => {
      let code = 0;
      for (let lane = 0; lane < 3; lane++) {
        const t = (centers[3 * index + lane]! - low[lane]!) / Math.max(1e-8, high[lane]! - low[lane]!);
        code |= spread(Math.floor(1023 * t)) << lane;
      }
      return { index, code };
    });
    order.sort((a, b) => a.code - b.code || a.index - b.index);
    const nodes: number[] = [];
    function addNode(begin: number, end: number): void {
      const offset = nodes.length;
      const leaf = end - begin <= 4;
      nodes.push(begin, end, 0, leaf ? 1 : 0);
      if (!leaf) {
        const middle = begin + Math.floor((end - begin) / 2);
        addNode(begin, middle);
        addNode(middle, end);
      }
      nodes[offset + 2] = nodes.length / 4;
    }
    addNode(0, numTris);
    const data = new Uint32Array(nodes.length + 4 * numTris);
    data.set(nodes);
    for (let t = 0; t < numTris; t++) {
      const src = 3 * order[t]!.index;
      data.set(triV.subarray(src, src + 3), nodes.length + 4 * t);
    }
    let maxDegree = 0;
    for (let v = 0; v < mesh.numVerts; v++) {
      maxDegree = Math.max(maxDegree, triRowPtr[v + 1]! - triRowPtr[v]!);
    }
    return { data, nodes: nodes.length / 4, maxDegree };
  }

  const WGSL_GRAD_INERTIAL_EXTERNAL = [
    "struct GradInertialParams {",
    "  vertCount: u32,",
    "  gustFreq: f32,",
    "  simTime: f32,",
    "  gustStrength: f32,",
    "  invDt2: f32,",
    "  invDt: f32,",
    "  dragCoeff: f32,",
    "  liftCoeff: f32,",
    "  windX: f32,",
    "  windY: f32,",
    "  windZ: f32,",
    "  targetStiffness: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: GradInertialParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;",
    "@group(0) @binding(3) var<storage, read> pos_y: array<f32>;",
    "@group(0) @binding(4) var<storage, read> normals: array<f32>;",
    "@group(0) @binding(5) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(6) var<storage, read> target_pos: array<f32>;",
    "@group(0) @binding(7) var<storage, read> target_weight: array<f32>;",
    "@group(0) @binding(8) var<storage, read_write> grad: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn grad_inertial_external(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let b = i * 3u;",
    "  let im = inv_mass[i];",
    "  if (im <= 0.0) {",
    "    grad[b] = 0.0; grad[b + 1u] = 0.0; grad[b + 2u] = 0.0;",
    "    return;",
    "  }",
    "  let x = vec3<f32>(pos[b], pos[b + 1u], pos[b + 2u]);",
    "  let xPrev = vec3<f32>(pos_prev[b], pos_prev[b + 1u], pos_prev[b + 2u]);",
    "  let y = vec3<f32>(pos_y[b], pos_y[b + 1u], pos_y[b + 2u]);",
    "  let n = vec3<f32>(normals[b], normals[b + 1u], normals[b + 2u]);",
    "  let tgt = vec3<f32>(target_pos[b], target_pos[b + 1u], target_pos[b + 2u]);",
    "  let mass = 1.0 / im;",
    "  let gInertial = (mass * params.invDt2) * (x - y);",
    "  let gTarget = (params.targetStiffness * target_weight[i]) * (x - tgt);",
    "  var fWind = vec3<f32>(0.0, 0.0, 0.0);",
    "  if (params.dragCoeff > 0.0 || params.liftCoeff > 0.0) {",
    "    let vCurr = (x - xPrev) * params.invDt;",
    "    let wVec = vec3<f32>(params.windX, params.windY, params.windZ);",
    "    let wLen = length(wVec);",
    "    var wField = wVec;",
    "    if (params.gustStrength > 0.0 && wLen > 1e-4) {",
    "      let wDir = wVec / wLen;",
    "      let phase1 = dot(x, wDir) * params.gustFreq - params.simTime * 3.1 + x.y * 0.7;",
    "      let phase2 = dot(x, vec3<f32>(-wDir.z, 0.35, wDir.x)) * (params.gustFreq * 1.45) - params.simTime * 4.4;",
    "      let wave = 1.0 + params.gustStrength * (0.55 * sin(phase1) + 0.35 * cos(phase2));",
    "      var crossRaw = cross(wDir, vec3<f32>(0.0, 1.0, 0.0));",
    "      if (dot(crossRaw, crossRaw) < 1e-5) { crossRaw = cross(wDir, vec3<f32>(1.0, 0.0, 0.0)); }",
    "      wField = wVec * max(wave, 0.15) + normalize(crossRaw) * (wLen * params.gustStrength * 0.22 * sin(phase2));",
    "    }",
    "    let vRel = wField - vCurr;",
    "    let vn = dot(vRel, n) * n;",
    "    let vt = vRel - vn;",
    "    // A 10 cm square has weight 0.25. Refined cloth must not inherit a force floor per vertex.",
    "    var areaWeight = clamp(mass * 20.0, 0.25, 2.5);",
    "    if (arrayLength(&target_weight) >= params.vertCount * 2u) {",
    "      areaWeight = min(25.0 * target_weight[params.vertCount + i], 2.5);",
    "    }",
    "    fWind = (params.dragCoeff * vn + params.liftCoeff * vt) * areaWeight;",
    "  }",
    "  let g = gInertial + gTarget - fWind;",
    "  grad[b] = g.x; grad[b + 1u] = g.y; grad[b + 2u] = g.z;",
    "}",
  ].join("\n");

  const WGSL_GRAD_TRIANGLE_MEMBRANE = [
    "struct TriMembraneParams {",
    "  vertCount: u32,",
    "  _pad0: u32,",
    "  _pad1: u32,",
    "  _pad2: u32,",
    "  mu: f32,",
    "  lam: f32,",
    "  thickness: f32,",
    "  _pad3: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: TriMembraneParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> tri_row_ptr: array<u32>;",
    "@group(0) @binding(3) var<storage, read> tri_inc_idx: array<u32>;",
    "@group(0) @binding(4) var<storage, read> tri_local_slot: array<u32>;",
    "@group(0) @binding(5) var<storage, read> tri_v: array<u32>;",
    "@group(0) @binding(6) var<storage, read> tri_dm_inv: array<f32>;",
    "@group(0) @binding(7) var<storage, read> tri_area: array<f32>;",
    "@group(0) @binding(8) var<storage, read_write> grad: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn grad_triangle_membrane(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let start = tri_row_ptr[i];",
    "  let end = tri_row_ptr[i + 1u];",
    "  var acc = vec3<f32>(0.0, 0.0, 0.0);",
    "  for (var k: u32 = start; k < end; k = k + 1u) {",
    "    let t = tri_inc_idx[k];",
    "    let slot = tri_local_slot[k];",
    "    let tb = t * 3u;",
    "    let i0 = tri_v[tb] * 3u;",
    "    let i1 = tri_v[tb + 1u] * 3u;",
    "    let i2 = tri_v[tb + 2u] * 3u;",
    "    let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "    let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "    let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "    let e1 = x1 - x0;",
    "    let e2 = x2 - x0;",
    "    let db = t * 4u;",
    "    let b00 = tri_dm_inv[db];",
    "    let b01 = tri_dm_inv[db + 1u];",
    "    let b10 = tri_dm_inv[db + 2u];",
    "    let b11 = tri_dm_inv[db + 3u];",
    "    let f0 = b00 * e1 + b10 * e2;",
    "    let f1 = b01 * e1 + b11 * e2;",
    "    let cr = cross(f0, f1);",
    "    let jVal = sqrt(dot(cr, cr) + 1e-12);",
    "    let nHat = cr / jVal;",
    "    let dPsiDJ = params.lam * (jVal - 1.0) - params.mu;",
    "    let p0 = params.mu * f0 + dPsiDJ * cross(f1, nHat);",
    "    let p1 = params.mu * f1 + dPsiDJ * cross(nHat, f0);",
    "    let vol = tri_area[t] * params.thickness;",
    "    let g1 = vol * (b00 * p0 + b01 * p1);",
    "    let g2 = vol * (b10 * p0 + b11 * p1);",
    "    if (slot == 0u) { acc = acc - g1 - g2; }",
    "    else if (slot == 1u) { acc = acc + g1; }",
    "    else { acc = acc + g2; }",
    "  }",
    "  let bi = i * 3u;",
    "  grad[bi] = grad[bi] + acc.x;",
    "  grad[bi + 1u] = grad[bi + 1u] + acc.y;",
    "  grad[bi + 2u] = grad[bi + 2u] + acc.z;",
    "}",
  ].join("\n");

  const WGSL_GRAD_HINGE_BENDING_PLASTIC = [
    "struct HingeBendingParams {",
    "  vertCount: u32,",
    "  commitMode: u32,",
    "  _pad0: u32,",
    "  _pad1: u32,",
    "  kb: f32,",
    "  thetaYield: f32,",
    "  hardening: f32,",
    "  _pad2: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: HingeBendingParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> hinge_row_ptr: array<u32>;",
    "@group(0) @binding(3) var<storage, read> hinge_inc_idx: array<u32>;",
    "@group(0) @binding(4) var<storage, read> hinge_local_slot: array<u32>;",
    "@group(0) @binding(5) var<storage, read> hinge_v: array<u32>;",
    "@group(0) @binding(6) var<storage, read> hinge_weight: array<f32>;",
    "@group(0) @binding(7) var<storage, read_write> hinge_state: array<f32>;",
    "@group(0) @binding(8) var<storage, read_write> grad: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn grad_hinge_bending_plastic(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let start = hinge_row_ptr[i];",
    "  let end = hinge_row_ptr[i + 1u];",
    "  if (params.commitMode != 0u) {",
    "    for (var kc: u32 = start; kc < end; kc = kc + 1u) {",
    "      if (hinge_local_slot[kc] == 0u) {",
    "        let hc = hinge_inc_idx[kc];",
    "        let sb = hc * 4u;",
    "        hinge_state[sb] = hinge_state[sb + 2u];",
    "        hinge_state[sb + 1u] = hinge_state[sb + 3u];",
    "      }",
    "    }",
    "    return;",
    "  }",
    "  var acc = vec3<f32>(0.0, 0.0, 0.0);",
    "  for (var k: u32 = start; k < end; k = k + 1u) {",
    "    let h = hinge_inc_idx[k];",
    "    let slot = hinge_local_slot[k];",
    "    let hb = h * 4u;",
    "    let i0 = hinge_v[hb] * 3u;",
    "    let i1 = hinge_v[hb + 1u] * 3u;",
    "    let i2 = hinge_v[hb + 2u] * 3u;",
    "    let i3 = hinge_v[hb + 3u] * 3u;",
    "    let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "    let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "    let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "    let x3 = vec3<f32>(pos[i3], pos[i3 + 1u], pos[i3 + 2u]);",
    "    let e = x1 - x0;",
    "    let e1 = x2 - x0;",
    "    let e2 = x3 - x0;",
    "    let eLen2 = dot(e, e);",
    "    let n1 = cross(e, e1);",
    "    let n2 = cross(e2, e);",
    "    let n1Len2 = dot(n1, n1);",
    "    let n2Len2 = dot(n2, n2);",
    "    if (eLen2 > 1e-10 && n1Len2 > 1e-10 && n2Len2 > 1e-10) {",
    "      let eLen = sqrt(eLen2);",
    "      let n1Len = sqrt(n1Len2);",
    "      let n2Len = sqrt(n2Len2);",
    "      let eHat = e / eLen;",
    "      let n1Hat = n1 / n1Len;",
    "      let n2Hat = n2 / n2Len;",
    "      let cosTheta = clamp(dot(n1Hat, n2Hat), -1.0, 1.0);",
    "      let sinTheta = dot(cross(n1Hat, n2Hat), eHat);",
    "      let theta = atan2(sinTheta, cosTheta);",
    "      let pOld = hinge_state[hb];",
    "      let alphaOld = hinge_state[hb + 1u];",
    "      let trial = theta - pOld;",
    "      var pNew = pOld;",
    "      var alphaNew = alphaOld;",
    "      if (params.thetaYield > 0.0) {",
    "        let absTrial = abs(trial);",
    "        let crit = params.thetaYield + params.hardening * alphaOld;",
    "        if (absTrial > crit) {",
    "          let dGamma = (absTrial - crit) / (1.0 + max(params.hardening, 0.0));",
    "          let dir = select(-1.0, 1.0, trial >= 0.0);",
    "          pNew = pOld + dir * dGamma;",
    "          alphaNew = alphaOld + dGamma;",
    "        }",
    "      }",
    "      if (slot == 0u) {",
    "        hinge_state[hb + 2u] = pNew;",
    "        hinge_state[hb + 3u] = alphaNew;",
    "      }",
    "      let dTheta = theta - pNew;",
    "      let scale = params.kb * hinge_weight[h] * dTheta;",
    "      let g2 = (-eLen / n1Len2) * n1;",
    "      let g3 = (-eLen / n2Len2) * n2;",
    "      let w1 = dot(e1, e) / eLen2;",
    "      let w2 = dot(e2, e) / eLen2;",
    "      let g1 = (-w1) * g2 - w2 * g3;",
    "      let g0 = -g1 - g2 - g3;",
    "      if (slot == 0u) { acc = acc + scale * g0; }",
    "      else if (slot == 1u) { acc = acc + scale * g1; }",
    "      else if (slot == 2u) { acc = acc + scale * g2; }",
    "      else { acc = acc + scale * g3; }",
    "    }",
    "  }",
    "  let bi = i * 3u;",
    "  grad[bi] = grad[bi] + acc.x;",
    "  grad[bi + 1u] = grad[bi + 1u] + acc.y;",
    "  grad[bi + 2u] = grad[bi + 2u] + acc.z;",
    "}",
  ].join("\n");

  const WGSL_GRAD_TETRA_NEOHOOKEAN = [
    "struct TetNeoHookeanParams {",
    "  vertCount: u32,",
    "  _pad0: u32,",
    "  _pad1: u32,",
    "  _pad2: u32,",
    "  mu: f32,",
    "  lam: f32,",
    "  _pad3: f32,",
    "  _pad4: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: TetNeoHookeanParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> tet_row_ptr: array<u32>;",
    "@group(0) @binding(3) var<storage, read> tet_inc_idx: array<u32>;",
    "@group(0) @binding(4) var<storage, read> tet_local_slot: array<u32>;",
    "@group(0) @binding(5) var<storage, read> tet_v: array<u32>;",
    "@group(0) @binding(6) var<storage, read> tet_dm_inv: array<f32>;",
    "@group(0) @binding(7) var<storage, read> tet_vol: array<f32>;",
    "@group(0) @binding(8) var<storage, read_write> grad: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn grad_tetra_neohookean(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let start = tet_row_ptr[i];",
    "  let end = tet_row_ptr[i + 1u];",
    "  var acc = vec3<f32>(0.0, 0.0, 0.0);",
    "  for (var k: u32 = start; k < end; k = k + 1u) {",
    "    let t = tet_inc_idx[k];",
    "    let slot = tet_local_slot[k];",
    "    let tb = t * 4u;",
    "    let i0 = tet_v[tb] * 3u;",
    "    let i1 = tet_v[tb + 1u] * 3u;",
    "    let i2 = tet_v[tb + 2u] * 3u;",
    "    let i3 = tet_v[tb + 3u] * 3u;",
    "    let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "    let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "    let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "    let x3 = vec3<f32>(pos[i3], pos[i3 + 1u], pos[i3 + 2u]);",
    "    let e1 = x1 - x0;",
    "    let e2 = x2 - x0;",
    "    let e3 = x3 - x0;",
    "    let db = t * 9u;",
    "    let b00 = tet_dm_inv[db];",
    "    let b01 = tet_dm_inv[db + 1u];",
    "    let b02 = tet_dm_inv[db + 2u];",
    "    let b10 = tet_dm_inv[db + 3u];",
    "    let b11 = tet_dm_inv[db + 4u];",
    "    let b12 = tet_dm_inv[db + 5u];",
    "    let b20 = tet_dm_inv[db + 6u];",
    "    let b21 = tet_dm_inv[db + 7u];",
    "    let b22 = tet_dm_inv[db + 8u];",
    "    let f0 = b00 * e1 + b10 * e2 + b20 * e3;",
    "    let f1 = b01 * e1 + b11 * e2 + b21 * e3;",
    "    let f2 = b02 * e1 + b12 * e2 + b22 * e3;",
    "    let c0 = cross(f1, f2);",
    "    let c1 = cross(f2, f0);",
    "    let c2 = cross(f0, f1);",
    "    let jVal = dot(f0, c0);",
    "    let dPsiDJ = params.lam * (jVal - 1.0) - params.mu;",
    "    let p0 = params.mu * f0 + dPsiDJ * c0;",
    "    let p1 = params.mu * f1 + dPsiDJ * c1;",
    "    let p2 = params.mu * f2 + dPsiDJ * c2;",
    "    let vol = tet_vol[t];",
    "    let g1 = vol * (b00 * p0 + b01 * p1 + b02 * p2);",
    "    let g2 = vol * (b10 * p0 + b11 * p1 + b12 * p2);",
    "    let g3 = vol * (b20 * p0 + b21 * p1 + b22 * p2);",
    "    if (slot == 0u) { acc = acc - g1 - g2 - g3; }",
    "    else if (slot == 1u) { acc = acc + g1; }",
    "    else if (slot == 2u) { acc = acc + g2; }",
    "    else { acc = acc + g3; }",
    "  }",
    "  let bi = i * 3u;",
    "  grad[bi] = grad[bi] + acc.x;",
    "  grad[bi + 1u] = grad[bi + 1u] + acc.y;",
    "  grad[bi + 2u] = grad[bi + 2u] + acc.z;",
    "}",
  ].join("\n");

  // Fused Tetrahedral Neo-Hookean + Analytical Contact Gradient kernel (7 storage buffers <= 8).
  const WGSL_GRAD_TET_INTERNAL_CONTACT = [
    WGSL_COLLIDER_STRUCT,
    "struct TetInternalContactParams {",
    "  vertCount: u32,",
    "  colliderCount: u32,",
    "  tetRowOff: u32,",
    "  tetIncOff: u32,",
    "  tetSlotOff: u32,",
    "  tetVOff: u32,",
    "  tetDmInvOff: u32,",
    "  tetVolOff: u32,",
    "  mu: f32,",
    "  lam: f32,",
    "  frictionEps: f32,",
    "  _pad0: u32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: TetInternalContactParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;",
    "@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(4) var<storage, read> topo_u32: array<u32>;",
    "@group(0) @binding(5) var<storage, read> rest_f32: array<f32>;",
    "@group(0) @binding(6) var<storage, read> colliders: array<ColliderRecord>;",
    "@group(0) @binding(7) var<storage, read_write> grad: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn grad_tet_internal_contact(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let bi = i * 3u;",
    "  if (inv_mass[i] <= 0.0) {",
    "    grad[bi] = 0.0; grad[bi + 1u] = 0.0; grad[bi + 2u] = 0.0;",
    "    return;",
    "  }",
    "  var acc = vec3<f32>(0.0, 0.0, 0.0);",
    "  let start = topo_u32[params.tetRowOff + i];",
    "  let end = topo_u32[params.tetRowOff + i + 1u];",
    "  for (var k: u32 = start; k < end; k = k + 1u) {",
    "    let t = topo_u32[params.tetIncOff + k];",
    "    let slot = topo_u32[params.tetSlotOff + k];",
    "    let tb = params.tetVOff + t * 4u;",
    "    let i0 = topo_u32[tb] * 3u;",
    "    let i1 = topo_u32[tb + 1u] * 3u;",
    "    let i2 = topo_u32[tb + 2u] * 3u;",
    "    let i3 = topo_u32[tb + 3u] * 3u;",
    "    let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "    let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "    let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "    let x3 = vec3<f32>(pos[i3], pos[i3 + 1u], pos[i3 + 2u]);",
    "    let e1 = x1 - x0;",
    "    let e2 = x2 - x0;",
    "    let e3 = x3 - x0;",
    "    let db = params.tetDmInvOff + t * 9u;",
    "    let b00 = rest_f32[db];",
    "    let b01 = rest_f32[db + 1u];",
    "    let b02 = rest_f32[db + 2u];",
    "    let b10 = rest_f32[db + 3u];",
    "    let b11 = rest_f32[db + 4u];",
    "    let b12 = rest_f32[db + 5u];",
    "    let b20 = rest_f32[db + 6u];",
    "    let b21 = rest_f32[db + 7u];",
    "    let b22 = rest_f32[db + 8u];",
    "    let f0 = b00 * e1 + b10 * e2 + b20 * e3;",
    "    let f1 = b01 * e1 + b11 * e2 + b21 * e3;",
    "    let f2 = b02 * e1 + b12 * e2 + b22 * e3;",
    "    let c0 = cross(f1, f2);",
    "    let c1 = cross(f2, f0);",
    "    let c2 = cross(f0, f1);",
    "    let jVal = dot(f0, c0);",
    "    let dPsiDJ = params.lam * (jVal - 1.0) - params.mu;",
    "    let p0 = params.mu * f0 + dPsiDJ * c0;",
    "    let p1 = params.mu * f1 + dPsiDJ * c1;",
    "    let p2 = params.mu * f2 + dPsiDJ * c2;",
    "    let vol = rest_f32[params.tetVolOff + t];",
    "    let g1 = vol * (b00 * p0 + b01 * p1 + b02 * p2);",
    "    let g2 = vol * (b10 * p0 + b11 * p1 + b12 * p2);",
    "    let g3 = vol * (b20 * p0 + b21 * p1 + b22 * p2);",
    "    if (slot == 0u) { acc = acc - g1 - g2 - g3; }",
    "    else if (slot == 1u) { acc = acc + g1; }",
    "    else if (slot == 2u) { acc = acc + g2; }",
    "    else { acc = acc + g3; }",
    "  }",
    "  let xi = vec3<f32>(pos[bi], pos[bi + 1u], pos[bi + 2u]);",
    "  let xPrev = vec3<f32>(pos_prev[bi], pos_prev[bi + 1u], pos_prev[bi + 2u]);",
    "  let dxStep = xi - xPrev;",
    "  let eps = max(params.frictionEps, 1e-8);",
    "  for (var ci: u32 = 0u; ci < params.colliderCount; ci = ci + 1u) {",
    "    let col = colliders[ci];",
    "    let kc = col.c.x;",
    "    let muF = col.c.y;",
    "    let rc = col.c.z;",
    "    let flags = col.c.w;",
    "    if (kc > 0.0 && flags >= -0.5) {",
    "      let ev = eval_collider(col, xi);",
    "      if (ev.dist < rc) {",
    "        let gap = rc - ev.dist;",
    "        let normalMag = 3.0 * kc * gap * gap;",
    "        acc = acc - normalMag * ev.nrm;",
    "        if (muF > 0.0) {",
    "          let uTan = dxStep - dot(dxStep, ev.nrm) * ev.nrm;",
    "          let slip = length(uTan);",
    "          var fScale: f32 = 0.0;",
    "          if (slip < eps) { fScale = (2.0 - slip / eps) / eps; }",
    "          else { fScale = 1.0 / slip; }",
    "          acc = acc + (muF * normalMag * fScale) * uTan;",
    "        }",
    "      }",
    "    }",
    "  }",
    "  grad[bi] = grad[bi] + acc.x;",
    "  grad[bi + 1u] = grad[bi + 1u] + acc.y;",
    "  grad[bi + 2u] = grad[bi + 2u] + acc.z;",
    "}",
  ].join("\n");

  const WGSL_GRAD_ANALYTICAL_CONTACT = [
    WGSL_COLLIDER_STRUCT,
    "struct AnalyticalContactParams {",
    "  vertCount: u32,",
    "  colliderCount: u32,",
    "  _pad0: u32,",
    "  _pad1: u32,",
    "  frictionEps: f32,",
    "  _pad2: f32,",
    "  _pad3: f32,",
    "  _pad4: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: AnalyticalContactParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;",
    "@group(0) @binding(3) var<storage, read> colliders: array<ColliderRecord>;",
    "@group(0) @binding(4) var<storage, read_write> grad: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn grad_analytical_contact(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let bi = i * 3u;",
    "  let x = vec3<f32>(pos[bi], pos[bi + 1u], pos[bi + 2u]);",
    "  let xPrev = vec3<f32>(pos_prev[bi], pos_prev[bi + 1u], pos_prev[bi + 2u]);",
    "  let dxStep = x - xPrev;",
    "  let eps = max(params.frictionEps, 1e-8);",
    "  var acc = vec3<f32>(0.0, 0.0, 0.0);",
    "  for (var ci: u32 = 0u; ci < params.colliderCount; ci = ci + 1u) {",
    "    let col = colliders[ci];",
    "    let kc = col.c.x;",
    "    let muF = col.c.y;",
    "    let rc = col.c.z;",
    "    let flags = col.c.w;",
    "    if (kc > 0.0 && flags >= -0.5) {",
    "      let ev = eval_collider(col, x);",
    "      if (ev.dist < rc) {",
    "        let gap = rc - ev.dist;",
    "        let normalMag = 3.0 * kc * gap * gap;",
    "        acc = acc - normalMag * ev.nrm;",
    "        if (muF > 0.0) {",
    "          let uTan = dxStep - dot(dxStep, ev.nrm) * ev.nrm;",
    "          let slip = length(uTan);",
    "          var fScale: f32 = 0.0;",
    "          if (slip < eps) { fScale = (2.0 - slip / eps) / eps; }",
    "          else { fScale = 1.0 / slip; }",
    "          acc = acc + (muF * normalMag * fScale) * uTan;",
    "        }",
    "      }",
    "    }",
    "  }",
    "  grad[bi] = grad[bi] + acc.x;",
    "  grad[bi + 1u] = grad[bi + 1u] + acc.y;",
    "  grad[bi + 2u] = grad[bi + 2u] + acc.z;",
    "}",
  ].join("\n");

  // Fused Cloth/Shell Internal + Contact Gradient kernel (triangle membrane + discrete-shell
  // hinge bending/plasticity + analytical collider contact/friction in 1 dispatch, exactly 8 storage buffers).
  const WGSL_GRAD_CLOTH_INTERNAL_CONTACT = [
    WGSL_COLLIDER_STRUCT,
    "struct ClothInternalContactParams {",
    "  vertCount: u32,",
    "  colliderCount: u32,",
    "  hasHinges: u32,",
    "  triRowOff: u32,",
    "  triIncOff: u32,",
    "  triSlotOff: u32,",
    "  triVOff: u32,",
    "  hingeRowOff: u32,",
    "  hingeIncOff: u32,",
    "  hingeSlotOff: u32,",
    "  hingeVOff: u32,",
    "  triDmInvOff: u32,",
    "  triAreaOff: u32,",
    "  hingeWeightOff: u32,",
    "  _pad0: u32,",
    "  _pad1: u32,",
    "  mu: f32,",
    "  lam: f32,",
    "  thickness: f32,",
    "  kb: f32,",
    "  thetaYield: f32,",
    "  hardening: f32,",
    "  frictionEps: f32,",
    "  _pad2: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: ClothInternalContactParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;",
    "@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(4) var<storage, read> topo_u32: array<u32>;",
    "@group(0) @binding(5) var<storage, read> rest_f32: array<f32>;",
    "@group(0) @binding(6) var<storage, read_write> hinge_state: array<f32>;",
    "@group(0) @binding(7) var<storage, read> colliders: array<ColliderRecord>;",
    "@group(0) @binding(8) var<storage, read_write> grad: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn grad_cloth_internal_contact(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let im = inv_mass[i];",
    "  let isPinned = im <= 0.0;",
    "  if (isPinned && (params.hasHinges == 0u || params.thetaYield <= 0.0)) { return; }",
    "  var acc = vec3<f32>(0.0, 0.0, 0.0);",
    "  // 1. Triangle Saint-Venant / Stable Neo-Hookean membrane gradient.",
    "  if (!isPinned) {",
    "    let tStart = topo_u32[params.triRowOff + i];",
    "    let tEnd = topo_u32[params.triRowOff + i + 1u];",
    "    for (var k: u32 = tStart; k < tEnd; k = k + 1u) {",
    "      let t = topo_u32[params.triIncOff + k];",
    "      let slot = topo_u32[params.triSlotOff + k];",
    "      let tb = params.triVOff + t * 3u;",
    "      let i0 = topo_u32[tb] * 3u;",
    "      let i1 = topo_u32[tb + 1u] * 3u;",
    "      let i2 = topo_u32[tb + 2u] * 3u;",
    "      let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "      let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "      let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "      let e1 = x1 - x0;",
    "      let e2 = x2 - x0;",
    "      let db = params.triDmInvOff + t * 4u;",
    "      let b00 = rest_f32[db];",
    "      let b01 = rest_f32[db + 1u];",
    "      let b10 = rest_f32[db + 2u];",
    "      let b11 = rest_f32[db + 3u];",
    "      let f0 = b00 * e1 + b10 * e2;",
    "      let f1 = b01 * e1 + b11 * e2;",
    "      let cr = cross(f0, f1);",
    "      let jVal = sqrt(dot(cr, cr) + 1e-12);",
    "      let nHat = cr / jVal;",
    "      let dPsiDJ = params.lam * (jVal - 1.0) - params.mu;",
    "      let p0 = params.mu * f0 + dPsiDJ * cross(f1, nHat);",
    "      let p1 = params.mu * f1 + dPsiDJ * cross(nHat, f0);",
    "      let vol = rest_f32[params.triAreaOff + t] * params.thickness;",
    "      let g1 = vol * (b00 * p0 + b01 * p1);",
    "      let g2 = vol * (b10 * p0 + b11 * p1);",
    "      if (slot == 0u) { acc = acc - g1 - g2; }",
    "      else if (slot == 1u) { acc = acc + g1; }",
    "      else { acc = acc + g2; }",
    "    }",
    "  }",
    "  // 2. Discrete-Shell dihedral hinge bending + trial plasticity.",
    "  if (params.hasHinges != 0u) {",
    "    let hStart = topo_u32[params.hingeRowOff + i];",
    "    let hEnd = topo_u32[params.hingeRowOff + i + 1u];",
    "    for (var k: u32 = hStart; k < hEnd; k = k + 1u) {",
    "      let h = topo_u32[params.hingeIncOff + k];",
    "      let slot = topo_u32[params.hingeSlotOff + k];",
    "      if (isPinned && slot != 0u) { continue; }",
    "      let hb = h * 4u;",
    "      let hvb = params.hingeVOff + hb;",
    "      let i0 = topo_u32[hvb] * 3u;",
    "      let i1 = topo_u32[hvb + 1u] * 3u;",
    "      let i2 = topo_u32[hvb + 2u] * 3u;",
    "      let i3 = topo_u32[hvb + 3u] * 3u;",
    "      let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "      let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "      let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "      let x3 = vec3<f32>(pos[i3], pos[i3 + 1u], pos[i3 + 2u]);",
    "      let e = x1 - x0;",
    "      let e1 = x2 - x0;",
    "      let e2 = x3 - x0;",
    "      let eLen2 = dot(e, e);",
    "      let n1 = cross(e, e1);",
    "      let n2 = cross(e2, e);",
    "      let n1Len2 = dot(n1, n1);",
    "      let n2Len2 = dot(n2, n2);",
    "      if (eLen2 > 1e-10 && n1Len2 > 1e-10 && n2Len2 > 1e-10) {",
    "        let eLen = sqrt(eLen2);",
    "        let n1Len = sqrt(n1Len2);",
    "        let n2Len = sqrt(n2Len2);",
    "        let eHat = e / eLen;",
    "        let n1Hat = n1 / n1Len;",
    "        let n2Hat = n2 / n2Len;",
    "        let cosTheta = clamp(dot(n1Hat, n2Hat), -1.0, 1.0);",
    "        let sinTheta = dot(cross(n1Hat, n2Hat), eHat);",
    "        let theta = atan2(sinTheta, cosTheta);",
    "        let pOld = hinge_state[hb];",
    "        let alphaOld = hinge_state[hb + 1u];",
    "        let trial = theta - pOld;",
    "        var pNew = pOld;",
    "        var alphaNew = alphaOld;",
    "        if (params.thetaYield > 0.0) {",
    "          let absTrial = abs(trial);",
    "          let crit = params.thetaYield + params.hardening * alphaOld;",
    "          if (absTrial > crit) {",
    "            let dGamma = (absTrial - crit) / (1.0 + max(params.hardening, 0.0));",
    "            let dir = select(-1.0, 1.0, trial >= 0.0);",
    "            pNew = pOld + dir * dGamma;",
    "            alphaNew = alphaOld + dGamma;",
    "          }",
    "        }",
    "        if (slot == 0u) {",
    "          hinge_state[hb + 2u] = pNew;",
    "          hinge_state[hb + 3u] = alphaNew;",
    "        }",
    "        if (!isPinned) {",
    "          let dTheta = theta - pNew;",
    "          let scale = params.kb * rest_f32[params.hingeWeightOff + h] * dTheta;",
    "          let g2 = (-eLen / n1Len2) * n1;",
    "          let g3 = (-eLen / n2Len2) * n2;",
    "          let w1 = dot(e1, e) / eLen2;",
    "          let w2 = dot(e2, e) / eLen2;",
    "          let g1 = (-w1) * g2 - w2 * g3;",
    "          let g0 = -g1 - g2 - g3;",
    "          if (slot == 0u) { acc = acc + scale * g0; }",
    "          else if (slot == 1u) { acc = acc + scale * g1; }",
    "          else if (slot == 2u) { acc = acc + scale * g2; }",
    "          else { acc = acc + scale * g3; }",
    "        }",
    "      }",
    "    }",
    "  }",
    "  if (isPinned) { return; }",
    "  // 3. Analytical collider barrier + smoothed Coulomb friction.",
    "  let bi = i * 3u;",
    "  if (params.colliderCount > 0u) {",
    "    let x = vec3<f32>(pos[bi], pos[bi + 1u], pos[bi + 2u]);",
    "    let xPrev = vec3<f32>(pos_prev[bi], pos_prev[bi + 1u], pos_prev[bi + 2u]);",
    "    let dxStep = x - xPrev;",
    "    let eps = max(params.frictionEps, 1e-8);",
    "    for (var ci: u32 = 0u; ci < params.colliderCount; ci = ci + 1u) {",
    "      let col = colliders[ci];",
    "      let kc = col.c.x;",
    "      let muF = col.c.y;",
    "      let rc = col.c.z;",
    "      let flags = col.c.w;",
    "      if (kc > 0.0 && flags >= -0.5) {",
    "        let ev = eval_collider(col, x);",
    "        if (ev.dist < rc) {",
    "          let gap = rc - ev.dist;",
    "          let normalMag = 3.0 * kc * gap * gap;",
    "          acc = acc - normalMag * ev.nrm;",
    "          if (muF > 0.0) {",
    "            let uTan = dxStep - dot(dxStep, ev.nrm) * ev.nrm;",
    "            let slip = length(uTan);",
    "            var fScale: f32 = 0.0;",
    "            if (slip < eps) { fScale = (2.0 - slip / eps) / eps; }",
    "            else { fScale = 1.0 / slip; }",
    "            acc = acc + (muF * normalMag * fScale) * uTan;",
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "  grad[bi] = grad[bi] + acc.x;",
    "  grad[bi + 1u] = grad[bi + 1u] + acc.y;",
    "  grad[bi + 2u] = grad[bi + 2u] + acc.z;",
    "}",
  ].join("\n");

  // Curvature diagonal Hessian (eos/runtime/nedo/sim.go:1197-1460): per-vertex
  // diag_h = inertial/target (free verts) + membrane/tet + hinge (all verts)
  // + analytical contact/friction (free verts). Feeds the v4 stats shaders.
  const WGSL_DIAG_H_CLOTH = `${WGSL_COLLIDER_STRUCT}
struct DiagHClothParams {
  vertCount: u32,
  colliderCount: u32,
  hasHinges: u32,
  triRowOff: u32,
  triIncOff: u32,
  triSlotOff: u32,
  triVOff: u32,
  hingeRowOff: u32,
  hingeIncOff: u32,
  hingeSlotOff: u32,
  hingeVOff: u32,
  triDmInvOff: u32,
  triAreaOff: u32,
  hingeWeightOff: u32,
  _pad0: u32,
  _pad1: u32,
  invDt2: f32,
  targetStiffness: f32,
  mu: f32,
  lam: f32,
  thickness: f32,
  kb: f32,
  frictionEps: f32,
  _pad2: f32,
}
@group(0) @binding(0) var<uniform> params: DiagHClothParams;
@group(0) @binding(1) var<storage, read> pos: array<f32>;
@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;
@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(4) var<storage, read> target_weight: array<f32>;
@group(0) @binding(5) var<storage, read> topo_u32: array<u32>;
@group(0) @binding(6) var<storage, read> rest_f32: array<f32>;
@group(0) @binding(7) var<storage, read> colliders: array<ColliderRecord>;
@group(0) @binding(8) var<storage, read_write> diag_h: array<f32>;
@compute @workgroup_size(64, 1, 1)
fn diag_h_cloth(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= params.vertCount) { return; }
  let im = inv_mass[i];
  var hAcc: f32 = 0.0;
  if (im > 0.0) {
    hAcc += (1.0 / im) * params.invDt2 + params.targetStiffness * target_weight[i];
  }
  let tStart = topo_u32[params.triRowOff + i];
  let tEnd = topo_u32[params.triRowOff + i + 1u];
  for (var k: u32 = tStart; k < tEnd; k = k + 1u) {
    let t = topo_u32[params.triIncOff + k];
    let slot = topo_u32[params.triSlotOff + k];
    let db = params.triDmInvOff + t * 4u;
    let b00 = rest_f32[db];
    let b01 = rest_f32[db + 1u];
    let b10 = rest_f32[db + 2u];
    let b11 = rest_f32[db + 3u];
    let stiff = rest_f32[params.triAreaOff + t] * params.thickness * (params.mu + params.lam);
    var diagTerm: f32 = 0.0;
    if (slot == 0u) {
      let s0 = b00 + b10;
      let s1 = b01 + b11;
      diagTerm = s0 * s0 + s1 * s1;
    } else if (slot == 1u) {
      diagTerm = b00 * b00 + b01 * b01;
    } else {
      diagTerm = b10 * b10 + b11 * b11;
    }
    hAcc += stiff * diagTerm;
  }
  if (params.hasHinges != 0u) {
    let hStart = topo_u32[params.hingeRowOff + i];
    let hEnd = topo_u32[params.hingeRowOff + i + 1u];
    for (var k: u32 = hStart; k < hEnd; k = k + 1u) {
      let h = topo_u32[params.hingeIncOff + k];
      let slot = topo_u32[params.hingeSlotOff + k];
      let hvb = params.hingeVOff + h * 4u;
      let i0 = topo_u32[hvb] * 3u;
      let i1 = topo_u32[hvb + 1u] * 3u;
      let i2 = topo_u32[hvb + 2u] * 3u;
      let i3 = topo_u32[hvb + 3u] * 3u;
      let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);
      let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);
      let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);
      let x3 = vec3<f32>(pos[i3], pos[i3 + 1u], pos[i3 + 2u]);
      let e = x1 - x0;
      let e1 = x2 - x0;
      let e2 = x3 - x0;
      let eLen2 = dot(e, e);
      let n1 = cross(e, e1);
      let n2 = cross(e2, e);
      let n1Len2 = dot(n1, n1);
      let n2Len2 = dot(n2, n2);
      if (eLen2 > 1e-10 && n1Len2 > 1e-10 && n2Len2 > 1e-10) {
        let eLen = sqrt(eLen2);
        let g2 = (-eLen / n1Len2) * n1;
        let g3 = (-eLen / n2Len2) * n2;
        let w1 = dot(e1, e) / eLen2;
        let w2 = dot(e2, e) / eLen2;
        let g1 = -w1 * g2 - w2 * g3;
        let g0 = -g1 - g2 - g3;
        var gSlot = g0;
        if (slot == 1u) { gSlot = g1; }
        else if (slot == 2u) { gSlot = g2; }
        else if (slot == 3u) { gSlot = g3; }
        hAcc += params.kb * rest_f32[params.hingeWeightOff + h] * dot(gSlot, gSlot);
      }
    }
  }
  if (im > 0.0 && params.colliderCount > 0u) {
    let bi = i * 3u;
    let x = vec3<f32>(pos[bi], pos[bi + 1u], pos[bi + 2u]);
    let xPrev = vec3<f32>(pos_prev[bi], pos_prev[bi + 1u], pos_prev[bi + 2u]);
    let dxStep = x - xPrev;
    let eps = max(params.frictionEps, 1e-8);
    for (var ci: u32 = 0u; ci < params.colliderCount; ci = ci + 1u) {
      let col = colliders[ci];
      let kc = col.c.x;
      let muF = col.c.y;
      let rc = col.c.z;
      let flags = col.c.w;
      if (kc > 0.0 && flags >= -0.5) {
        let ev = eval_collider(col, x);
        if (ev.dist < rc) {
          let gap = rc - ev.dist;
          let normalMag = 3.0 * kc * gap * gap;
          hAcc += 6.0 * kc * gap;
          if (muF > 0.0) {
            let uTan = dxStep - dot(dxStep, ev.nrm) * ev.nrm;
            let slip = length(uTan);
            var fScale: f32 = 0.0;
            if (slip < eps) { fScale = (2.0 - slip / eps) / eps; }
            else { fScale = 1.0 / slip; }
            hAcc += muF * normalMag * fScale;
          }
        }
      }
    }
  }
  diag_h[i] = hAcc;
}
`;

  const WGSL_DIAG_H_TET = `${WGSL_COLLIDER_STRUCT}
struct DiagHTetParams {
  vertCount: u32,
  colliderCount: u32,
  tetRowOff: u32,
  tetIncOff: u32,
  tetSlotOff: u32,
  tetVOff: u32,
  tetDmInvOff: u32,
  tetVolOff: u32,
  invDt2: f32,
  targetStiffness: f32,
  mu: f32,
  lam: f32,
  frictionEps: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
}
@group(0) @binding(0) var<uniform> params: DiagHTetParams;
@group(0) @binding(1) var<storage, read> pos: array<f32>;
@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;
@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(4) var<storage, read> target_weight: array<f32>;
@group(0) @binding(5) var<storage, read> topo_u32: array<u32>;
@group(0) @binding(6) var<storage, read> rest_f32: array<f32>;
@group(0) @binding(7) var<storage, read> colliders: array<ColliderRecord>;
@group(0) @binding(8) var<storage, read_write> diag_h: array<f32>;
@compute @workgroup_size(64, 1, 1)
fn diag_h_tet(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= params.vertCount) { return; }
  let im = inv_mass[i];
  var hAcc: f32 = 0.0;
  if (im > 0.0) {
    hAcc += (1.0 / im) * params.invDt2 + params.targetStiffness * target_weight[i];
  }
  let tStart = topo_u32[params.tetRowOff + i];
  let tEnd = topo_u32[params.tetRowOff + i + 1u];
  for (var k: u32 = tStart; k < tEnd; k = k + 1u) {
    let t = topo_u32[params.tetIncOff + k];
    let slot = topo_u32[params.tetSlotOff + k];
    let db = params.tetDmInvOff + t * 9u;
    let b00 = rest_f32[db];
    let b01 = rest_f32[db + 1u];
    let b02 = rest_f32[db + 2u];
    let b10 = rest_f32[db + 3u];
    let b11 = rest_f32[db + 4u];
    let b12 = rest_f32[db + 5u];
    let b20 = rest_f32[db + 6u];
    let b21 = rest_f32[db + 7u];
    let b22 = rest_f32[db + 8u];
    let stiff = rest_f32[params.tetVolOff + t] * (params.mu + params.lam);
    var diagTerm: f32 = 0.0;
    if (slot == 0u) {
      let s0 = b00 + b10 + b20;
      let s1 = b01 + b11 + b21;
      let s2 = b02 + b12 + b22;
      diagTerm = s0 * s0 + s1 * s1 + s2 * s2;
    } else if (slot == 1u) {
      diagTerm = b00 * b00 + b01 * b01 + b02 * b02;
    } else if (slot == 2u) {
      diagTerm = b10 * b10 + b11 * b11 + b12 * b12;
    } else {
      diagTerm = b20 * b20 + b21 * b21 + b22 * b22;
    }
    hAcc += stiff * diagTerm;
  }
  if (im > 0.0 && params.colliderCount > 0u) {
    let bi = i * 3u;
    let x = vec3<f32>(pos[bi], pos[bi + 1u], pos[bi + 2u]);
    let xPrev = vec3<f32>(pos_prev[bi], pos_prev[bi + 1u], pos_prev[bi + 2u]);
    let dxStep = x - xPrev;
    let eps = max(params.frictionEps, 1e-8);
    for (var ci: u32 = 0u; ci < params.colliderCount; ci = ci + 1u) {
      let col = colliders[ci];
      let kc = col.c.x;
      let muF = col.c.y;
      let rc = col.c.z;
      let flags = col.c.w;
      if (kc > 0.0 && flags >= -0.5) {
        let ev = eval_collider(col, x);
        if (ev.dist < rc) {
          let gap = rc - ev.dist;
          let normalMag = 3.0 * kc * gap * gap;
          hAcc += 6.0 * kc * gap;
          if (muF > 0.0) {
            let uTan = dxStep - dot(dxStep, ev.nrm) * ev.nrm;
            let slip = length(uTan);
            var fScale: f32 = 0.0;
            if (slip < eps) { fScale = (2.0 - slip / eps) / eps; }
            else { fScale = 1.0 / slip; }
            hAcc += muF * normalMag * fScale;
          }
        }
      }
    }
  }
  diag_h[i] = hAcc;
}
`;

  // Uses exactly 8 storage buffers (pos, pos_anchor, dx_pred, grad, inv_mass, colliders, planes, hist)
  // and shifts K_his history in slot-major order (slot * vertCount + i) * 3u to match nedo_v4_encode_mlp!
  const WGSL_DAT_TRUNCATE_AND_UPDATE = [
    WGSL_COLLIDER_STRUCT,
    "struct DATParams {",
    "  vertCount: u32,",
    "  colliderCount: u32,",
    "  planeCount: u32,",
    "  kHis: u32,",
    "  solverMode: u32,",
    "  collisionMode: u32,",
    "  dxHistFloatOffset: u32,",
    "  useAnchorLimit: u32,",
    "  gamma: f32,",
    "  queryRadius: f32,",
    "  stepScale: f32,",
    "  gdStepSize: f32,",
    "  maxStepLen: f32,",
    "  _pad0: f32,",
    "  _pad1: f32,",
    "  _pad2: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: DATParams;",
    "@group(0) @binding(1) var<storage, read_write> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_anchor: array<f32>;",
    "@group(0) @binding(3) var<storage, read> dx_pred: array<f32>;",
    "@group(0) @binding(4) var<storage, read> grad: array<f32>;",
    "@group(0) @binding(5) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(6) var<storage, read> colliders: array<ColliderRecord>;",
    "@group(0) @binding(7) var<storage, read> planes: array<vec4<f32>>;",
    "@group(0) @binding(8) var<storage, read_write> hist: array<f32>;",
    "fn shift_hist_slot_major(vertIdx: u32, n: u32, kHis: u32, baseOff: u32, v: vec3<f32>) {",
    "  if (kHis == 0u) { return; }",
    "  var s: u32 = kHis - 1u;",
    "  loop {",
    "    if (s == 0u) { break; }",
    "    let dst = baseOff + (s * n + vertIdx) * 3u;",
    "    let src = baseOff + ((s - 1u) * n + vertIdx) * 3u;",
    "    hist[dst] = hist[src];",
    "    hist[dst + 1u] = hist[src + 1u];",
    "    hist[dst + 2u] = hist[src + 2u];",
    "    s = s - 1u;",
    "  }",
    "  let slot0 = baseOff + vertIdx * 3u;",
    "  hist[slot0] = v.x;",
    "  hist[slot0 + 1u] = v.y;",
    "  hist[slot0 + 2u] = v.z;",
    "}",
    "@compute @workgroup_size(64, 1, 1)",
    "fn dat_truncate_and_update(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  let n = params.vertCount;",
    "  if (i >= n) { return; }",
    "  let b = i * 3u;",
    "  let im = inv_mass[i];",
    "  if (im <= 0.0) {",
    "    let zero3 = vec3<f32>(0.0, 0.0, 0.0);",
    "    shift_hist_slot_major(i, n, params.kHis, 0u, zero3);",
    "    shift_hist_slot_major(i, n, params.kHis, params.dxHistFloatOffset, zero3);",
    "    return;",
    "  }",
    "  let x = vec3<f32>(pos[b], pos[b + 1u], pos[b + 2u]);",
    "  let xAnchor = vec3<f32>(pos_anchor[b], pos_anchor[b + 1u], pos_anchor[b + 2u]);",
    "  let g = vec3<f32>(grad[b], grad[b + 1u], grad[b + 2u]);",
    "  var dxCand = params.stepScale * vec3<f32>(dx_pred[b], dx_pred[b + 1u], dx_pred[b + 2u]);",
    "  if (params.solverMode != 0u) {",
    "    dxCand = (-params.gdStepSize * im) * g;",
    "  }",
    "  let candNorm = length(dxCand);",
    "  if (params.maxStepLen > 0.0 && candNorm > params.maxStepLen) {",
    "    dxCand = dxCand * (params.maxStepLen / candNorm);",
    "  }",
    "  let gamma = clamp(params.gamma, 0.01, 0.999);",
    "  var alpha: f32 = 1.0;",
    "  if (params.collisionMode != 0u) {",
    "    // 1. Analytical collider separating-tangent DAT truncation.",
    "    for (var ci: u32 = 0u; ci < params.colliderCount; ci = ci + 1u) {",
    "      let col = colliders[ci];",
    "      if (col.c.x > 0.0 && col.c.w >= -0.5) {",
    "        let ev = eval_collider(col, x);",
    "        let rc = col.c.z;",
    "        if (ev.dist < rc + params.queryRadius) {",
    "          let vn = dot(ev.nrm, dxCand);",
    "          if (vn < -1e-10) {",
    "            let d0 = ev.dist - rc;",
    "            if (d0 <= 0.0) { alpha = 0.0; }",
    "            else { alpha = min(alpha, gamma * d0 / (-vn)); }",
    "          }",
    "        }",
    "      }",
    "    }",
    "    // 2. Explicit separating half-space planes (vec4(nx, ny, nz, offset)).",
    "    for (var p: u32 = 0u; p < params.planeCount; p = p + 1u) {",
    "      let pl = planes[p];",
    "      let nrm = pl.xyz;",
    "      if (dot(nrm, nrm) > 1e-12) {",
    "        let vn = dot(nrm, dxCand);",
    "        if (vn < -1e-10) {",
    "          let d0 = dot(nrm, x) - pl.w;",
    "          if (d0 <= 0.0) { alpha = 0.0; }",
    "          else { alpha = min(alpha, gamma * d0 / (-vn)); }",
    "        }",
    "      }",
    "    }",
    "    // 3. Anchor allowance ball clamp: |(x + alpha*dx) - x_anchor| <= 0.5 * gamma * queryRadius.",
    "    if (params.useAnchorLimit != 0u && params.queryRadius > 0.0) {",
    "      let rAllow = 0.5 * gamma * params.queryRadius;",
    "      let dA = x - xAnchor;",
    "      let candOffset = dA + alpha * dxCand;",
    "      let rAllow2 = rAllow * rAllow;",
    "      if (dot(candOffset, candOffset) > rAllow2) {",
    "        let qa = dot(dxCand, dxCand);",
    "        if (qa > 1e-12) {",
    "          let qb = dot(dA, dxCand);",
    "          let qc = dot(dA, dA) - rAllow2;",
    "          if (qc <= 0.0) {",
    "            let disc = max(qb * qb - qa * qc, 0.0);",
    "            let tBall = (-qb + sqrt(disc)) / qa;",
    "            alpha = min(alpha, max(tBall, 0.0));",
    "          } else if (qb < 0.0) {",
    "            alpha = min(alpha, max(-qb / qa, 0.0));",
    "          } else {",
    "            alpha = 0.0;",
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "  alpha = clamp(alpha, 0.0, 1.0);",
    "  var dxActual = alpha * dxCand;",
    "  var xNew = x + dxActual;",
    "  if (params.collisionMode != 0u) {",
    "    for (var ci: u32 = 0u; ci < params.colliderCount; ci = ci + 1u) {",
    "      let col = colliders[ci];",
    "      if (col.c.x > 0.0 && col.c.w >= -0.5) {",
    "        let evNew = eval_collider(col, xNew);",
    "        let rc = col.c.z;",
    "        if (evNew.dist < rc) {",
    "          xNew = xNew + (rc - evNew.dist) * evNew.nrm;",
    "        }",
    "      }",
    "    }",
    "    for (var p: u32 = 0u; p < params.planeCount; p = p + 1u) {",
    "      let pl = planes[p];",
    "      let nrm = pl.xyz;",
    "      if (dot(nrm, nrm) > 1e-12) {",
    "        let dNew = dot(nrm, xNew) - pl.w;",
    "        if (dNew < 0.0) { xNew = xNew - dNew * nrm; }",
    "      }",
    "    }",
    "    dxActual = xNew - x;",
    "  }",
    "  if (params.useAnchorLimit != 0u && arrayLength(&inv_mass) >= 3u * n) {",
    "    let reach = inv_mass[2u * n + i];",
    "    if (reach > 0.0) {",
    "      let anchorIndex = u32(inv_mass[n + i]);",
    "      if (anchorIndex < n && inv_mass[anchorIndex] <= 0.0) {",
    "        // Anchor pins are read-only in this dispatch: pinned threads already returned.",
    "        let ab = anchorIndex * 3u;",
    "        let anchorPos = vec3<f32>(pos[ab], pos[ab + 1u], pos[ab + 2u]);",
    "        let delta = xNew - anchorPos;",
    "        let r2 = dot(delta, delta);",
    "        if (!(r2 < 1e30)) { xNew = anchorPos; } else if (r2 > reach * reach) { xNew = anchorPos + delta * (reach * inverseSqrt(r2)); }",
    "        dxActual = xNew - x;",
    "      }",
    "    }",
    "  }",
    "  pos[b] = xNew.x;",
    "  pos[b + 1u] = xNew.y;",
    "  pos[b + 2u] = xNew.z;",
    "  shift_hist_slot_major(i, n, params.kHis, 0u, g);",
    "  shift_hist_slot_major(i, n, params.kHis, params.dxHistFloatOffset, dxActual);",
    "}",
  ].join("\n");

  const WGSL_VELOCITY_NORMAL_UPDATE = [
    "struct VelNormalParams {",
    "  vertCount: u32,",
    "  hasSurfaceTris: u32,",
    "  _pad0: u32,",
    "  _pad1: u32,",
    "  invDt: f32,",
    "  _pad2: f32,",
    "  _pad3: f32,",
    "  _pad4: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: VelNormalParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;",
    "@group(0) @binding(3) var<storage, read> tri_row_ptr: array<u32>;",
    "@group(0) @binding(4) var<storage, read> tri_inc_idx: array<u32>;",
    "@group(0) @binding(5) var<storage, read> tri_v: array<u32>;",
    "@group(0) @binding(6) var<storage, read_write> vel: array<f32>;",
    "@group(0) @binding(7) var<storage, read_write> vel_prev: array<f32>;",
    "@group(0) @binding(8) var<storage, read_write> normals: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn velocity_normal_update(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let bi = i * 3u;",
    "  vel_prev[bi] = vel[bi];",
    "  vel_prev[bi + 1u] = vel[bi + 1u];",
    "  vel_prev[bi + 2u] = vel[bi + 2u];",
    "  vel[bi] = (pos[bi] - pos_prev[bi]) * params.invDt;",
    "  vel[bi + 1u] = (pos[bi + 1u] - pos_prev[bi + 1u]) * params.invDt;",
    "  vel[bi + 2u] = (pos[bi + 2u] - pos_prev[bi + 2u]) * params.invDt;",
    "  var nUnit = vec3<f32>(0.0, 1.0, 0.0);",
    "  if (params.hasSurfaceTris != 0u) {",
    "    let start = tri_row_ptr[i];",
    "    let end = tri_row_ptr[i + 1u];",
    "    var nAcc = vec3<f32>(0.0, 0.0, 0.0);",
    "    for (var k: u32 = start; k < end; k = k + 1u) {",
    "      let t = tri_inc_idx[k];",
    "      let tb = t * 3u;",
    "      let vi0 = tri_v[tb];",
    "      let vi1 = tri_v[tb + 1u];",
    "      let vi2 = tri_v[tb + 2u];",
    "      let i0 = vi0 * 3u;",
    "      let i1 = vi1 * 3u;",
    "      let i2 = vi2 * 3u;",
    "      let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "      let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "      let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "      let faceCross = cross(x1 - x0, x2 - x0);",
    "      let faceLen = length(faceCross);",
    "      var ea = x1 - x0;",
    "      var eb = x2 - x0;",
    "      if (i == vi1) { ea = x0 - x1; eb = x2 - x1; }",
    "      else if (i == vi2) { ea = x0 - x2; eb = x1 - x2; }",
    "      let lenProd = length(ea) * length(eb);",
    "      if (faceLen > 1e-10 && lenProd > 1e-10) {",
    "        let angle = acos(clamp(dot(ea, eb) / lenProd, -1.0, 1.0));",
    "        nAcc = nAcc + (faceCross / faceLen) * angle;",
    "      }",
    "    }",
    "    let nLen = length(nAcc);",
    "    if (nLen > 1e-8) { nUnit = nAcc / nLen; }",
    "  }",
    "  normals[bi] = nUnit.x;",
    "  normals[bi + 1u] = nUnit.y;",
    "  normals[bi + 2u] = nUnit.z;",
    "}",
  ].join("\n");

  // Vertex-centric CSR strain/wrinkle, crease micro-AO & deformed UV tangent kernel
  // (8 storage buffers <= WebGPU baseline 8). Packs [csrRowPtr | csrColIdx | triRowPtr | triIncIdx | triV]
  // into one read-only topology buffer, writes strain_ao vec4(compression, stretch, creaseAO, speed),
  // and writes area-weighted orthonormal UV tangents vec4(T, handedness) per vertex.
  const WGSL_STRAIN_WRINKLE = [
    "struct StrainWrinkleParams {",
    "  vertCount: u32,",
    "  hasSurfaceTris: u32,",
    "  csrRowOff: u32,",
    "  csrColOff: u32,",
    "  triRowOff: u32,",
    "  triIncOff: u32,",
    "  triVOff: u32,",
    "  _pad0: u32,",
    "  compressionGain: f32,",
    "  stretchGain: f32,",
    "  creaseGain: f32,",
    "  speedScale: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: StrainWrinkleParams;",
    "@group(0) @binding(1) var<storage, read> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> rest_pos: array<f32>;",
    "@group(0) @binding(3) var<storage, read> normals: array<f32>;",
    "@group(0) @binding(4) var<storage, read> vel: array<f32>;",
    "@group(0) @binding(5) var<storage, read> topo: array<u32>;",
    "@group(0) @binding(6) var<storage, read_write> strain_ao: array<vec4<f32>>;",
    "@group(0) @binding(7) var<storage, read> uvs: array<vec2<f32>>;",
    "@group(0) @binding(8) var<storage, read_write> tangents: array<vec4<f32>>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn strain_wrinkle(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  let bi = i * 3u;",
    "  let xi = vec3<f32>(pos[bi], pos[bi + 1u], pos[bi + 2u]);",
    "  let ri = vec3<f32>(rest_pos[bi], rest_pos[bi + 1u], rest_pos[bi + 2u]);",
    "  let nRaw = vec3<f32>(normals[bi], normals[bi + 1u], normals[bi + 2u]);",
    "  let nLen = length(nRaw);",
    "  let ni = select(vec3<f32>(0.0, 1.0, 0.0), nRaw / nLen, nLen > 1e-6);",
    "  let vi = vec3<f32>(vel[bi], vel[bi + 1u], vel[bi + 2u]);",
    "  let speed = length(vi) * params.speedScale;",
    "  var triCompAcc: f32 = 0.0;",
    "  var triStretchAcc: f32 = 0.0;",
    "  var triFoldAcc: f32 = 0.0;",
    "  var triWeightAcc: f32 = 0.0;",
    "  var tAcc = vec3<f32>(0.0, 0.0, 0.0);",
    "  var bAcc = vec3<f32>(0.0, 0.0, 0.0);",
    "  if (params.hasSurfaceTris != 0u) {",
    "    let tStart = topo[params.triRowOff + i];",
    "    let tEnd = topo[params.triRowOff + i + 1u];",
    "    for (var k: u32 = tStart; k < tEnd; k = k + 1u) {",
    "      let t = topo[params.triIncOff + k];",
    "      let tb = params.triVOff + t * 3u;",
    "      let vi0 = topo[tb];",
    "      let vi1 = topo[tb + 1u];",
    "      let vi2 = topo[tb + 2u];",
    "      let i0 = vi0 * 3u;",
    "      let i1 = vi1 * 3u;",
    "      let i2 = vi2 * 3u;",
    "      let x0 = vec3<f32>(pos[i0], pos[i0 + 1u], pos[i0 + 2u]);",
    "      let x1 = vec3<f32>(pos[i1], pos[i1 + 1u], pos[i1 + 2u]);",
    "      let x2 = vec3<f32>(pos[i2], pos[i2 + 1u], pos[i2 + 2u]);",
    "      let r0 = vec3<f32>(rest_pos[i0], rest_pos[i0 + 1u], rest_pos[i0 + 2u]);",
    "      let r1 = vec3<f32>(rest_pos[i1], rest_pos[i1 + 1u], rest_pos[i1 + 2u]);",
    "      let r2 = vec3<f32>(rest_pos[i2], rest_pos[i2 + 1u], rest_pos[i2 + 2u]);",
    "      let curE1 = x1 - x0;",
    "      let curE2 = x2 - x0;",
    "      let curCross = cross(curE1, curE2);",
    "      let restCross = cross(r1 - r0, r2 - r0);",
    "      let curArea = 0.5 * length(curCross);",
    "      let restArea = 0.5 * length(restCross);",
    "      if (restArea > 1e-8) {",
    "        let jArea = curArea / restArea;",
    "        triCompAcc = triCompAcc + max(0.0, 1.0 - jArea) * restArea;",
    "        triStretchAcc = triStretchAcc + max(0.0, jArea - 1.0) * restArea;",
    "        if (curArea > 1e-8) {",
    "          let fnrm = curCross / (2.0 * curArea);",
    "          triFoldAcc = triFoldAcc + max(0.0, 1.0 - dot(ni, fnrm)) * restArea;",
    "        }",
    "        triWeightAcc = triWeightAcc + restArea;",
    "      }",
    "      let uv0 = uvs[vi0];",
    "      let du1 = uvs[vi1] - uv0;",
    "      let du2 = uvs[vi2] - uv0;",
    "      let uvDet = du1.x * du2.y - du1.y * du2.x;",
    "      if (abs(uvDet) > 1e-12 && curArea > 1e-10) {",
    "        let tw = (curArea * 2.0) / uvDet;",
    "        tAcc = tAcc + (curE1 * du2.y - curE2 * du1.y) * tw;",
    "        bAcc = bAcc + (curE2 * du1.x - curE1 * du2.x) * tw;",
    "      }",
    "    }",
    "  }",
    "  var tOrtho = tAcc - ni * dot(ni, tAcc);",
    "  let tOrthoSq = dot(tOrtho, tOrtho);",
    "  var tUnit: vec3<f32>;",
    "  var tHanded: f32 = 1.0;",
    "  if (tOrthoSq > 1e-12) {",
    "    tUnit = tOrtho * inverseSqrt(tOrthoSq);",
    "    if (dot(cross(ni, tUnit), bAcc) < 0.0) { tHanded = -1.0; }",
    "  } else {",
    "    if (abs(ni.x) < 0.8) {",
    "      tUnit = normalize(vec3<f32>(1.0 - ni.x * ni.x, -ni.x * ni.y, -ni.x * ni.z));",
    "    } else {",
    "      tUnit = normalize(vec3<f32>(-ni.y * ni.x, 1.0 - ni.y * ni.y, -ni.y * ni.z));",
    "    }",
    "  }",
    "  tangents[i] = vec4<f32>(tUnit, tHanded);",
    "  let avgTriComp = select(0.0, triCompAcc / triWeightAcc, triWeightAcc > 1e-8);",
    "  let avgTriStretch = select(0.0, triStretchAcc / triWeightAcc, triWeightAcc > 1e-8);",
    "  let avgTriFold = select(0.0, triFoldAcc / triWeightAcc, triWeightAcc > 1e-8);",
    "  let eStart = topo[params.csrRowOff + i];",
    "  let eEnd = topo[params.csrRowOff + i + 1u];",
    "  let deg = eEnd - eStart;",
    "  var edgeCompAcc: f32 = 0.0;",
    "  var edgeStretchAcc: f32 = 0.0;",
    "  var occAcc: f32 = 0.0;",
    "  var nFoldAcc: f32 = 0.0;",
    "  for (var e: u32 = eStart; e < eEnd; e = e + 1u) {",
    "    let j = topo[params.csrColOff + e];",
    "    let bj = j * 3u;",
    "    let xj = vec3<f32>(pos[bj], pos[bj + 1u], pos[bj + 2u]);",
    "    let rj = vec3<f32>(rest_pos[bj], rest_pos[bj + 1u], rest_pos[bj + 2u]);",
    "    let dCur = xj - xi;",
    "    let dRest = rj - ri;",
    "    let lCur = length(dCur);",
    "    let lRest = length(dRest);",
    "    if (lRest > 1e-6) {",
    "      let ratio = lCur / lRest;",
    "      edgeCompAcc = edgeCompAcc + max(0.0, 1.0 - ratio);",
    "      edgeStretchAcc = edgeStretchAcc + max(0.0, ratio - 1.0);",
    "    }",
    "    if (lCur > 1e-6) {",
    "      let dir = dCur / lCur;",
    "      let elev = dot(dir, ni);",
    "      let njRaw = vec3<f32>(normals[bj], normals[bj + 1u], normals[bj + 2u]);",
    "      let njLen = length(njRaw);",
    "      let nj = select(ni, njRaw / njLen, njLen > 1e-6);",
    "      let fold = max(0.0, 1.0 - dot(ni, nj));",
    "      nFoldAcc = nFoldAcc + fold;",
    "      let concave = max(elev, 0.0);",
    "      occAcc = occAcc + clamp(concave * 1.45 + fold * 0.45 * max(elev + 0.15, 0.0), 0.0, 1.0);",
    "    }",
    "  }",
    "  let invDeg = select(0.0, 1.0 / f32(deg), deg > 0u);",
    "  let avgEdgeComp = edgeCompAcc * invDeg;",
    "  let avgEdgeStretch = edgeStretchAcc * invDeg;",
    "  let avgNFold = nFoldAcc * invDeg;",
    "  let avgOcc = occAcc * invDeg;",
    "  let compression = clamp((0.50 * avgEdgeComp + 0.30 * avgTriComp + 0.25 * avgNFold + 0.20 * avgTriFold) * params.compressionGain, 0.0, 1.0);",
    "  let stretch = clamp((0.60 * avgEdgeStretch + 0.40 * avgTriStretch) * params.stretchGain, 0.0, 1.0);",
    "  let creaseAO = clamp(1.0 - avgOcc * params.creaseGain, 0.18, 1.0);",
    "  strain_ao[i] = vec4<f32>(compression, stretch, creaseAO, speed);",
    "}",
  ].join("\n");

  // Per-vertex motion vector render pass matching GoSX taau-wgpu.ts & motion-blur-wgpu.ts:
  //   rg = prevUV - currUV (so prevUV = uv + vel.xy),
  //   b  = reactive mask from vertex speed + compression (or currClip.w in clipW mode),
  //   a  = 1.0 (or -prevClip.w in clipW mode).
  const WGSL_DEFORMABLE_VELOCITY_RENDER = [
    "struct DeformableVelocityUniforms {",
    "  viewProj: mat4x4<f32>,",
    "  prevViewProj: mat4x4<f32>,",
    "  jitter: vec4<f32>,",
    "  settings: vec4<f32>,",
    "}",
    "@group(0) @binding(0) var<uniform> u: DeformableVelocityUniforms;",
    "struct VelocityVOut {",
    "  @builtin(position) clipPos: vec4<f32>,",
    "  @location(0) currClip: vec4<f32>,",
    "  @location(1) prevClip: vec4<f32>,",
    "  @location(2) strainAO: vec4<f32>,",
    "}",
    "@vertex",
    "fn vs_deformable_velocity(",
    "  @location(0) position: vec3<f32>,",
    "  @location(1) prevPosition: vec3<f32>,",
    "  @location(2) strainAO: vec4<f32>,",
    ") -> VelocityVOut {",
    "  var out: VelocityVOut;",
    "  let curr = u.viewProj * vec4<f32>(position, 1.0);",
    "  let prev = u.prevViewProj * vec4<f32>(prevPosition, 1.0);",
    "  out.clipPos = curr + vec4<f32>(u.jitter.xy * curr.w, 0.0, 0.0);",
    "  out.currClip = curr;",
    "  out.prevClip = prev;",
    "  out.strainAO = strainAO;",
    "  return out;",
    "}",
    "fn clip_to_uv(clip: vec4<f32>) -> vec2<f32> {",
    "  let ndc = clip.xy / max(abs(clip.w), 1e-5);",
    "  return vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);",
    "}",
    "@fragment",
    "fn fs_deformable_velocity(in: VelocityVOut) -> @location(0) vec4<f32> {",
    "  var mv = vec2<f32>(0.0, 0.0);",
    "  if (in.currClip.w > 1e-5 && in.prevClip.w > 1e-5) {",
    "    mv = clip_to_uv(in.prevClip) - clip_to_uv(in.currClip);",
    "  }",
    "  if (u.settings.z > 0.5) {",
    "    let prevW = select(0.0001, min(in.prevClip.w, 65504.0), in.prevClip.w > 1e-5);",
    "    return vec4<f32>(mv.x, mv.y, in.currClip.w, -prevW);",
    "  }",
    "  let rawReactive = in.strainAO.w * u.settings.x + in.strainAO.x * u.settings.y;",
    "  let reactive = clamp(max(rawReactive, u.settings.w), 0.0, 1.0);",
    "  return vec4<f32>(mv.x, mv.y, reactive, 1.0);",
    "}",
  ].join("\n");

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

  // Transpose encoder, aggregation, and direction-head matrices into GPU-friendly contiguous reduction lanes.
  function gpuNeDOWeights(parsed: ParsedNeDOWeights): Float32Array {
    const dst = parsed.packedWeights.slice();
    const h = parsed.config.latent_dim;
    const transpose = (base: number, rows: number, cols: number): void => {
      const src = parsed.packedWeights;
      for (let o = 0; o < rows; o++) {
        for (let k = 0; k < cols; k++) {
          dst[base + k * rows + o] = src[base + o * cols + k];
        }
      }
    };
    transpose(parsed.offsets.encW1, h, parsed.config.input_dim);
    transpose(parsed.offsets.encW2, h, h);
    transpose(parsed.offsets.dirW1, h, h);
    const layers = [
      { w1: parsed.offsets.aggW1, w2: parsed.offsets.aggW2 },
      ...(parsed.offsets.extraAgg ?? []).map((layer) => ({ w1: layer.w1, w2: layer.w2 })),
    ];
    for (const layer of layers) {
      transpose(layer.w1, 4 * h, 3 * h);
      transpose(layer.w2, h, 4 * h);
    }
    return dst;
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

  // =========================================================================
  // Part 4: Cloth & Tetrahedral Geometry + CSR Precomputation
  // =========================================================================

  function computeDihedralAngle(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
  ): number {
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const e1x = cx - ax, e1y = cy - ay, e1z = cz - az;
    const e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
    const eLen = Math.hypot(ex, ey, ez);
    const n1x = ey * e1z - ez * e1y, n1y = ez * e1x - ex * e1z, n1z = ex * e1y - ey * e1x;
    const n2x = e2y * ez - e2z * ey, n2y = e2z * ex - e2x * ez, n2z = e2x * ey - e2y * ex;
    const n1Len = Math.hypot(n1x, n1y, n1z);
    const n2Len = Math.hypot(n2x, n2y, n2z);
    if (eLen <= 1e-12 || n1Len <= 1e-12 || n2Len <= 1e-12) return 0;
    const ehx = ex / eLen, ehy = ey / eLen, ehz = ez / eLen;
    const u1x = n1x / n1Len, u1y = n1y / n1Len, u1z = n1z / n1Len;
    const u2x = n2x / n2Len, u2y = n2y / n2Len, u2z = n2z / n2Len;
    const c = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y + u1z * u2z));
    const cxn = u1y * u2z - u1z * u2y;
    const cyn = u1z * u2x - u1x * u2z;
    const czn = u1x * u2y - u1y * u2x;
    const s = cxn * ehx + cyn * ehy + czn * ehz;
    return Math.atan2(s, c);
  }

  function build1RingCSR(numVerts: number, neighborSets: Array<Set<number>>): { rowPtr: Uint32Array; colIdx: Uint32Array } {
    const rowPtr = new Uint32Array(numVerts + 1);
    let total = 0;
    for (let i = 0; i < numVerts; i++) {
      rowPtr[i] = total;
      total += neighborSets[i].size;
    }
    rowPtr[numVerts] = total;
    const colIdx = new Uint32Array(total);
    let cursor = 0;
    for (let i = 0; i < numVerts; i++) {
      const sorted = Array.from(neighborSets[i]).sort((a, b) => a - b);
      for (let j = 0; j < sorted.length; j++) colIdx[cursor++] = sorted[j];
    }
    return { rowPtr, colIdx };
  }

  function computeSmoothNormals(numVerts: number, positions: Float32Array, triangles: Uint32Array): Float32Array {
    const normals = new Float32Array(numVerts * 3);
    const triCount = (triangles.length / 3) | 0;
    for (let t = 0; t < triCount; t++) {
      const i0 = triangles[t * 3] * 3;
      const i1 = triangles[t * 3 + 1] * 3;
      const i2 = triangles[t * 3 + 2] * 3;
      const e1x = positions[i1] - positions[i0];
      const e1y = positions[i1 + 1] - positions[i0 + 1];
      const e1z = positions[i1 + 2] - positions[i0 + 2];
      const e2x = positions[i2] - positions[i0];
      const e2y = positions[i2 + 1] - positions[i0 + 1];
      const e2z = positions[i2 + 2] - positions[i0 + 2];
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
      normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
      normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
    }
    for (let i = 0; i < numVerts; i++) {
      const b = i * 3;
      const len = Math.hypot(normals[b], normals[b + 1], normals[b + 2]);
      if (len > 1e-8) {
        normals[b] /= len; normals[b + 1] /= len; normals[b + 2] /= len;
      } else {
        normals[b] = 0; normals[b + 1] = 1; normals[b + 2] = 0;
      }
    }
    return normals;
  }

  function buildClothMeshData(
    positionsIn: Float32Array | number[],
    trianglesIn: Uint32Array | number[],
    pinnedIndices?: Uint32Array | number[],
    opts?: { density?: number; thickness?: number },
  ): ClothMeshData {
    const positions = positionsIn instanceof Float32Array ? new Float32Array(positionsIn) : new Float32Array(positionsIn);
    const triV = trianglesIn instanceof Uint32Array ? new Uint32Array(trianglesIn) : new Uint32Array(trianglesIn);
    if (positions.length === 0 || positions.length % 3 !== 0) {
      throw new Error("deformable: cloth positions must have non-empty 3*N floats");
    }
    if (triV.length === 0 || triV.length % 3 !== 0) {
      throw new Error("deformable: cloth triangles must have non-empty 3*T indices");
    }
    const numVerts = (positions.length / 3) | 0;
    const numTris = (triV.length / 3) | 0;
    const density = clampNum(opts?.density, 200.0, 1e-4, 1e7);
    const thickness = clampNum(opts?.thickness, 0.002, 1e-5, 1.0);

    const neighborSets: Array<Set<number>> = new Array(numVerts);
    for (let i = 0; i < numVerts; i++) neighborSets[i] = new Set<number>();

    const triCounts = new Uint32Array(numVerts);
    const triDmInv = new Float32Array(numTris * 4);
    const triArea = new Float32Array(numTris);
    const vertArea = new Float32Array(numVerts);

    // Directed half-edges for interior hinge extraction.
    const halfEdges = new Map<string, { opp: number; area: number }>();

    for (let t = 0; t < numTris; t++) {
      const v0 = triV[t * 3];
      const v1 = triV[t * 3 + 1];
      const v2 = triV[t * 3 + 2];
      if (v0 >= numVerts || v1 >= numVerts || v2 >= numVerts) {
        throw new Error("deformable: triangle " + t + " index out of range [0," + numVerts + ")");
      }
      triCounts[v0]++; triCounts[v1]++; triCounts[v2]++;
      neighborSets[v0].add(v1); neighborSets[v0].add(v2);
      neighborSets[v1].add(v0); neighborSets[v1].add(v2);
      neighborSets[v2].add(v0); neighborSets[v2].add(v1);

      const x0x = positions[v0 * 3], x0y = positions[v0 * 3 + 1], x0z = positions[v0 * 3 + 2];
      const x1x = positions[v1 * 3], x1y = positions[v1 * 3 + 1], x1z = positions[v1 * 3 + 2];
      const x2x = positions[v2 * 3], x2y = positions[v2 * 3 + 1], x2z = positions[v2 * 3 + 2];
      const e1x = x1x - x0x, e1y = x1y - x0y, e1z = x1z - x0z;
      const e2x = x2x - x0x, e2y = x2y - x0y, e2z = x2z - x0z;
      const l1 = Math.hypot(e1x, e1y, e1z);
      const crx = e1y * e2z - e1z * e2y;
      const cry = e1z * e2x - e1x * e2z;
      const crz = e1x * e2y - e1y * e2x;
      const crLen = Math.hypot(crx, cry, crz);
      const area = 0.5 * crLen;
      triArea[t] = area;
      vertArea[v0] += area / 3;
      vertArea[v1] += area / 3;
      vertArea[v2] += area / 3;

      if (l1 > 1e-12 && crLen > 1e-12) {
        const uxx = e1x / l1, uxy = e1y / l1, uxz = e1z / l1;
        const n0x = crx / crLen, n0y = cry / crLen, n0z = crz / crLen;
        const uyx = n0y * uxz - n0z * uxy;
        const uyy = n0z * uxx - n0x * uxz;
        const uyz = n0x * uxy - n0y * uxx;
        const m00 = l1;
        const m01 = e2x * uxx + e2y * uxy + e2z * uxz;
        const m11 = e2x * uyx + e2y * uyy + e2z * uyz;
        const det = m00 * m11;
        if (Math.abs(det) > 1e-12) {
          const invDet = 1.0 / det;
          triDmInv[t * 4 + 0] = m11 * invDet;
          triDmInv[t * 4 + 1] = -m01 * invDet;
          triDmInv[t * 4 + 2] = 0;
          triDmInv[t * 4 + 3] = m00 * invDet;
        }
      }

      halfEdges.set(v0 + ":" + v1, { opp: v2, area });
      halfEdges.set(v1 + ":" + v2, { opp: v0, area });
      halfEdges.set(v2 + ":" + v0, { opp: v1, area });
    }

    // Build triangle incident CSR.
    const triRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) triRowPtr[i + 1] = triRowPtr[i] + triCounts[i];
    const triIncIdx = new Uint32Array(numTris * 3);
    const triLocalSlot = new Uint32Array(numTris * 3);
    const triCursor = new Uint32Array(triRowPtr.subarray(0, numVerts));
    for (let t = 0; t < numTris; t++) {
      for (let s = 0; s < 3; s++) {
        const v = triV[t * 3 + s];
        const dst = triCursor[v]++;
        triIncIdx[dst] = t;
        triLocalSlot[dst] = s;
      }
    }

    // Extract interior hinges deterministically (matches elio/kernelsets/deformable.go).
    const hinges: Array<{ v0: number; v1: number; v2: number; v3: number; weight: number; angle: number }> = [];
    halfEdges.forEach((w1, key) => {
      const sep = key.indexOf(":");
      const a = Number(key.slice(0, sep));
      const b = Number(key.slice(sep + 1));
      if (a >= b) return;
      const w2 = halfEdges.get(b + ":" + a);
      if (!w2) return;
      const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
      const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
      const cx = positions[w1.opp * 3], cy = positions[w1.opp * 3 + 1], cz = positions[w1.opp * 3 + 2];
      const dx = positions[w2.opp * 3], dy = positions[w2.opp * 3 + 1], dz = positions[w2.opp * 3 + 2];
      const ex = bx - ax, ey = by - ay, ez = bz - az;
      const eLen2 = ex * ex + ey * ey + ez * ez;
      const areaSum = w1.area + w2.area;
      const weight = areaSum > 1e-12 ? (3.0 * eLen2) / areaSum : 1.0;
      const angle = computeDihedralAngle(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
      hinges.push({ v0: a, v1: b, v2: w1.opp, v3: w2.opp, weight, angle });
    });
    hinges.sort((p, q) => (p.v0 - q.v0) || (p.v1 - q.v1) || (p.v2 - q.v2) || (p.v3 - q.v3));

    const numHinges = hinges.length;
    const hingeV = new Uint32Array(numHinges * 4);
    const hingeWeight = new Float32Array(numHinges);
    const hingeState = new Float32Array(numHinges * 4);
    const hingeCounts = new Uint32Array(numVerts);
    for (let h = 0; h < numHinges; h++) {
      const hr = hinges[h];
      hingeV[h * 4 + 0] = hr.v0;
      hingeV[h * 4 + 1] = hr.v1;
      hingeV[h * 4 + 2] = hr.v2;
      hingeV[h * 4 + 3] = hr.v3;
      hingeWeight[h] = hr.weight;
      hingeState[h * 4 + 0] = hr.angle;
      hingeState[h * 4 + 2] = hr.angle;
      hingeCounts[hr.v0]++; hingeCounts[hr.v1]++; hingeCounts[hr.v2]++; hingeCounts[hr.v3]++;
    }
    const hingeRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) hingeRowPtr[i + 1] = hingeRowPtr[i] + hingeCounts[i];
    const hingeIncIdx = new Uint32Array(numHinges * 4);
    const hingeLocalSlot = new Uint32Array(numHinges * 4);
    const hingeCursor = new Uint32Array(hingeRowPtr.subarray(0, numVerts));
    for (let h = 0; h < numHinges; h++) {
      for (let s = 0; s < 4; s++) {
        const v = hingeV[h * 4 + s];
        const dst = hingeCursor[v]++;
        hingeIncIdx[dst] = h;
        hingeLocalSlot[dst] = s;
      }
    }

    const pinnedMask = new Uint8Array(numVerts);
    if (pinnedIndices) {
      for (let i = 0; i < pinnedIndices.length; i++) {
        const idx = pinnedIndices[i] | 0;
        if (idx >= 0 && idx < numVerts) pinnedMask[idx] = 1;
      }
    }
    const invMass = new Float32Array(numVerts);
    for (let i = 0; i < numVerts; i++) {
      if (pinnedMask[i]) {
        invMass[i] = 0;
      } else {
        const mass = Math.max(vertArea[i] * density * thickness, 1e-6);
        invMass[i] = 1.0 / mass;
      }
    }

    const csr = build1RingCSR(numVerts, neighborSets);
    const normals = computeSmoothNormals(numVerts, positions, triV);

    return {
      kind: "cloth",
      numVerts,
      numTris,
      numHinges,
      positions,
      normals,
      invMass,
      vertArea,
      csrRowPtr: csr.rowPtr,
      csrColIdx: csr.colIdx,
      triRowPtr,
      triIncIdx,
      triLocalSlot,
      triV,
      triDmInv,
      triArea,
      hingeRowPtr,
      hingeIncIdx,
      hingeLocalSlot,
      hingeV,
      hingeWeight,
      hingeState,
      pinnedMask,
    };
  }

  function buildTetMeshData(
    positionsIn: Float32Array | number[],
    tetsIn: Uint32Array | number[],
    pinnedIndices?: Uint32Array | number[],
    opts?: { density?: number; surfaceTriangles?: Uint32Array | number[] },
  ): TetMeshData {
    const positions = positionsIn instanceof Float32Array ? new Float32Array(positionsIn) : new Float32Array(positionsIn);
    const tetV = tetsIn instanceof Uint32Array ? new Uint32Array(tetsIn) : new Uint32Array(tetsIn);
    if (positions.length === 0 || positions.length % 3 !== 0) {
      throw new Error("deformable: tet positions must have non-empty 3*N floats");
    }
    if (tetV.length === 0 || tetV.length % 4 !== 0) {
      throw new Error("deformable: tets must have non-empty 4*M indices");
    }
    const numVerts = (positions.length / 3) | 0;
    const numTets = (tetV.length / 4) | 0;
    const density = clampNum(opts?.density, 1000.0, 1e-4, 1e7);

    const neighborSets: Array<Set<number>> = new Array(numVerts);
    for (let i = 0; i < numVerts; i++) neighborSets[i] = new Set<number>();

    const tetCounts = new Uint32Array(numVerts);
    const tetDmInv = new Float32Array(numTets * 9);
    const tetVol = new Float32Array(numTets);
    const vertVol = new Float32Array(numVerts);

    const faceMap = new Map<string, { count: number; a: number; b: number; c: number; opp: number }>();
    const recordFace = (a: number, b: number, c: number, opp: number) => {
      const sorted = [a, b, c].sort((u, v) => u - v);
      const key = sorted[0] + ":" + sorted[1] + ":" + sorted[2];
      const existing = faceMap.get(key);
      if (existing) existing.count++;
      else faceMap.set(key, { count: 1, a, b, c, opp });
    };

    for (let t = 0; t < numTets; t++) {
      const v0 = tetV[t * 4 + 0];
      const v1 = tetV[t * 4 + 1];
      const v2 = tetV[t * 4 + 2];
      const v3 = tetV[t * 4 + 3];
      if (v0 >= numVerts || v1 >= numVerts || v2 >= numVerts || v3 >= numVerts) {
        throw new Error("deformable: tet " + t + " index out of range [0," + numVerts + ")");
      }
      tetCounts[v0]++; tetCounts[v1]++; tetCounts[v2]++; tetCounts[v3]++;
      const vs = [v0, v1, v2, v3];
      for (let p = 0; p < 4; p++) {
        for (let q = p + 1; q < 4; q++) {
          neighborSets[vs[p]].add(vs[q]);
          neighborSets[vs[q]].add(vs[p]);
        }
      }

      const x0x = positions[v0 * 3], x0y = positions[v0 * 3 + 1], x0z = positions[v0 * 3 + 2];
      const c0x = positions[v1 * 3] - x0x, c0y = positions[v1 * 3 + 1] - x0y, c0z = positions[v1 * 3 + 2] - x0z;
      const c1x = positions[v2 * 3] - x0x, c1y = positions[v2 * 3 + 1] - x0y, c1z = positions[v2 * 3 + 2] - x0z;
      const c2x = positions[v3 * 3] - x0x, c2y = positions[v3 * 3 + 1] - x0y, c2z = positions[v3 * 3 + 2] - x0z;

      const r0x = c1y * c2z - c1z * c2y, r0y = c1z * c2x - c1x * c2z, r0z = c1x * c2y - c1y * c2x;
      const r1x = c2y * c0z - c2z * c0y, r1y = c2z * c0x - c2x * c0z, r1z = c2x * c0y - c2y * c0x;
      const r2x = c0y * c1z - c0z * c1y, r2y = c0z * c1x - c0x * c1z, r2z = c0x * c1y - c0y * c1x;
      const det = c0x * r0x + c0y * r0y + c0z * r0z;
      if (Math.abs(det) > 1e-12) {
        const invDet = 1.0 / det;
        const b = t * 9;
        tetDmInv[b + 0] = r0x * invDet; tetDmInv[b + 1] = r0y * invDet; tetDmInv[b + 2] = r0z * invDet;
        tetDmInv[b + 3] = r1x * invDet; tetDmInv[b + 4] = r1y * invDet; tetDmInv[b + 5] = r1z * invDet;
        tetDmInv[b + 6] = r2x * invDet; tetDmInv[b + 7] = r2y * invDet; tetDmInv[b + 8] = r2z * invDet;
        const vol = Math.abs(det) / 6.0;
        tetVol[t] = vol;
        vertVol[v0] += vol * 0.25;
        vertVol[v1] += vol * 0.25;
        vertVol[v2] += vol * 0.25;
        vertVol[v3] += vol * 0.25;
      }

      if (!opts?.surfaceTriangles) {
        recordFace(v0, v1, v2, v3);
        recordFace(v0, v1, v3, v2);
        recordFace(v0, v2, v3, v1);
        recordFace(v1, v2, v3, v0);
      }
    }

    const tetRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) tetRowPtr[i + 1] = tetRowPtr[i] + tetCounts[i];
    const tetIncIdx = new Uint32Array(numTets * 4);
    const tetLocalSlot = new Uint32Array(numTets * 4);
    const tetCursor = new Uint32Array(tetRowPtr.subarray(0, numVerts));
    for (let t = 0; t < numTets; t++) {
      for (let s = 0; s < 4; s++) {
        const v = tetV[t * 4 + s];
        const dst = tetCursor[v]++;
        tetIncIdx[dst] = t;
        tetLocalSlot[dst] = s;
      }
    }

    // Extract outward-oriented boundary triangles for smooth surface normal recomputation.
    let surfaceTriangles: Uint32Array;
    if (opts?.surfaceTriangles) {
      surfaceTriangles = opts.surfaceTriangles instanceof Uint32Array
        ? new Uint32Array(opts.surfaceTriangles)
        : new Uint32Array(opts.surfaceTriangles);
    } else {
      const bTris: number[] = [];
      faceMap.forEach((f) => {
        if (f.count !== 1) return;
        const ax = positions[f.a * 3], ay = positions[f.a * 3 + 1], az = positions[f.a * 3 + 2];
        const bx = positions[f.b * 3], by = positions[f.b * 3 + 1], bz = positions[f.b * 3 + 2];
        const cx = positions[f.c * 3], cy = positions[f.c * 3 + 1], cz = positions[f.c * 3 + 2];
        const ox = positions[f.opp * 3], oy = positions[f.opp * 3 + 1], oz = positions[f.opp * 3 + 2];
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        const toOpp = nx * (ox - ax) + ny * (oy - ay) + nz * (oz - az);
        if (toOpp > 0) bTris.push(f.a, f.c, f.b);
        else bTris.push(f.a, f.b, f.c);
      });
      surfaceTriangles = new Uint32Array(bTris);
    }

    const numTris = (surfaceTriangles.length / 3) | 0;
    const triCounts = new Uint32Array(numVerts);
    for (let t = 0; t < numTris; t++) {
      triCounts[surfaceTriangles[t * 3]]++;
      triCounts[surfaceTriangles[t * 3 + 1]]++;
      triCounts[surfaceTriangles[t * 3 + 2]]++;
    }
    const triRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) triRowPtr[i + 1] = triRowPtr[i] + triCounts[i];
    const triIncIdx = new Uint32Array(numTris * 3);
    const triCursor = new Uint32Array(triRowPtr.subarray(0, numVerts));
    for (let t = 0; t < numTris; t++) {
      for (let s = 0; s < 3; s++) {
        const v = surfaceTriangles[t * 3 + s];
        triIncIdx[triCursor[v]++] = t;
      }
    }

    const pinnedMask = new Uint8Array(numVerts);
    if (pinnedIndices) {
      for (let i = 0; i < pinnedIndices.length; i++) {
        const idx = pinnedIndices[i] | 0;
        if (idx >= 0 && idx < numVerts) pinnedMask[idx] = 1;
      }
    }
    const invMass = new Float32Array(numVerts);
    for (let i = 0; i < numVerts; i++) {
      if (pinnedMask[i]) {
        invMass[i] = 0;
      } else {
        const mass = Math.max(vertVol[i] * density, 1e-6);
        invMass[i] = 1.0 / mass;
      }
    }

    const csr = build1RingCSR(numVerts, neighborSets);
    const normals = computeSmoothNormals(numVerts, positions, surfaceTriangles);

    return {
      kind: "softbody",
      numVerts,
      numTets,
      numTris,
      positions,
      normals,
      invMass,
      vertVol,
      csrRowPtr: csr.rowPtr,
      csrColIdx: csr.colIdx,
      tetRowPtr,
      tetIncIdx,
      tetLocalSlot,
      tetV,
      tetDmInv,
      tetVol,
      triRowPtr,
      triIncIdx,
      triV: surfaceTriangles,
      surfaceTriangles,
      pinnedMask,
    };
  }

  // =========================================================================
  // Part 5: WebGPU Deformable System (Zero CPU Readback)
  // =========================================================================

  function supportsTimestampQuery(device: any): boolean {
    return Boolean(device && device.features && typeof device.features.has === "function" && device.features.has("timestamp-query"));
  }

  let totalPipelineCompiles = 0;
  let totalPipelineCacheHits = 0;
  const devicePipelineCache = new WeakMap<object, WeakMap<object, Map<string, any>>>();
  const deviceShaderModuleCache = new WeakMap<object, Map<string, any>>();

  function getPipelineCacheStats(): { compiles: number; hits: number } {
    return { compiles: totalPipelineCompiles, hits: totalPipelineCacheHits };
  }

  function createComputePipeline(device: any, host: DeformableHost | undefined, label: string, wgsl: string, entryPoint: string): any {
    const devObj = device as object;
    const creatorKey = (host && typeof host.create === "function" ? host.create : device) as object;
    let byCreator = devicePipelineCache.get(devObj);
    if (!byCreator) {
      byCreator = new WeakMap<object, Map<string, any>>();
      devicePipelineCache.set(devObj, byCreator);
    }
    let cache = byCreator.get(creatorKey);
    if (!cache) {
      cache = new Map<string, any>();
      byCreator.set(creatorKey, cache);
    }
    const existing = cache.get(entryPoint);
    if (existing) {
      totalPipelineCacheHits++;
      return existing;
    }
    let modMap = deviceShaderModuleCache.get(devObj);
    if (!modMap) {
      modMap = new Map<string, any>();
      deviceShaderModuleCache.set(devObj, modMap);
    }
    let module = modMap.get(entryPoint);
    if (!module) {
      module = device.createShaderModule({ label: "gosx-deformable-" + entryPoint + "-mod", code: wgsl });
      modMap.set(entryPoint, module);
    }
    const desc = { label, layout: "auto", compute: { module, entryPoint } };
    const pipe = host && typeof host.create === "function"
      ? host.create(device, "compute", desc)
      : device.createComputePipeline(desc);
    cache.set(entryPoint, pipe);
    totalPipelineCompiles++;
    return pipe;
  }

  function resolvePipeline(host: DeformableHost | undefined, handle: any): any {
    if (!handle) return null;
    if (host && typeof host.require === "function") {
      try {
        return host.require(handle);
      } catch (err: any) {
        if (err && err.pipelineValidation) return null;
        throw err;
      }
    }
    if (!host || !host.validation) return handle;
    const entry = host.validation.get(handle);
    if (!entry) return handle;
    if (entry.failed || entry.error) return null;
    return entry.ready === true ? (entry.pipeline || handle) : null;
  }

  function alignUp(n: number, align: number): number {
    const rem = n % align;
    return rem === 0 ? n : n + (align - rem);
  }

  // Pack [invMass(n) | pinnedRoot(n) | pinnedReach(n)]. Reach is the shortest
  // rest-edge path to the nearest pinned vertex: a triangle-mesh geodesic
  // upper bound (straight-line pin distance can only be shorter, so the ball
  // never cuts valid motion). Islands with no pin stay zero (unreachable), so
  // there is no cross-island coupling; pinned vertices also stay zero.
  function packPinnedReach(mesh: ClothMeshData): Float32Array {
    const n = mesh.numVerts;
    const invMass = mesh.invMass;
    if (n > 16777216) return invMass;
    const positions = mesh.positions;
    const pinnedMask = mesh.pinnedMask;
    const rowPtr = mesh.csrRowPtr;
    const colIdx = mesh.csrColIdx;
    let sourceCount = 0;
    for (let i = 0; i < n; i++) {
      if (pinnedMask[i]! && invMass[i]! === 0) sourceCount++;
    }
    if (sourceCount === 0 || sourceCount === n) return invMass;
    const dist = new Float64Array(n).fill(Infinity);
    const root = new Uint32Array(n);
    const heap = new Int32Array(n);
    const heapSlot = new Int32Array(n).fill(-1);
    let heapSize = 0;
    const heapLess = (a: number, b: number): boolean => {
      const da = dist[a]!;
      const db = dist[b]!;
      return da < db || (da === db && a < b);
    };
    const heapSwap = (a: number, b: number): void => {
      const va = heap[a]!;
      const vb = heap[b]!;
      heap[a] = vb;
      heap[b] = va;
      heapSlot[va] = b;
      heapSlot[vb] = a;
    };
    const siftUp = (start: number): void => {
      let p = start;
      while (p > 0) {
        const parent = (p - 1) >> 1;
        if (!heapLess(heap[p]!, heap[parent]!)) break;
        heapSwap(p, parent);
        p = parent;
      }
    };
    const siftDown = (start: number): void => {
      let p = start;
      for (;;) {
        const left = p * 2 + 1;
        const right = left + 1;
        let smallest = p;
        if (left < heapSize && heapLess(heap[left]!, heap[smallest]!)) smallest = left;
        if (right < heapSize && heapLess(heap[right]!, heap[smallest]!)) smallest = right;
        if (smallest === p) break;
        heapSwap(p, smallest);
        p = smallest;
      }
    };
    const heapPushOrDecrease = (v: number): void => {
      const slot = heapSlot[v]!;
      if (slot >= 0) { siftUp(slot); return; }
      heap[heapSize] = v;
      heapSlot[v] = heapSize;
      heapSize++;
      siftUp(heapSize - 1);
    };
    const heapPop = (): number => {
      const top = heap[0]!;
      heapSlot[top] = -1;
      heapSize--;
      if (heapSize > 0) {
        const last = heap[heapSize]!;
        heap[0] = last;
        heapSlot[last] = 0;
        siftDown(0);
      }
      return top;
    };
    for (let i = 0; i < n; i++) {
      if (pinnedMask[i]! && invMass[i]! === 0) {
        dist[i] = 0;
        root[i] = i;
        heapPushOrDecrease(i);
      }
    }
    while (heapSize > 0) {
      const u = heapPop();
      const du = dist[u]!;
      const ub = u * 3;
      const ux = positions[ub]!;
      const uy = positions[ub + 1]!;
      const uz = positions[ub + 2]!;
      const begin = rowPtr[u]!;
      const end = rowPtr[u + 1]!;
      for (let e = begin; e < end; e++) {
        const v = colIdx[e]!;
        if (v >= n || v === u) continue;
        const vb = v * 3;
        const edgeLen = Math.hypot(ux - positions[vb]!, uy - positions[vb + 1]!, uz - positions[vb + 2]!);
        if (!Number.isFinite(edgeLen)) continue;
        const nd = du + edgeLen;
        if (!Number.isFinite(nd)) continue;
        if (nd < dist[v]!) {
          dist[v] = nd;
          root[v] = root[u]!;
          heapPushOrDecrease(v);
        }
      }
    }
    const out = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) out[i] = invMass[i]!;
    for (let i = 0; i < n; i++) {
      if (pinnedMask[i]! && invMass[i]! === 0) continue;
      const d = dist[i]!;
      if (!Number.isFinite(d)) continue;
      out[n + i] = root[i]!;
      out[2 * n + i] = d * 1.035 + 1e-5;
    }
    return out;
  }

  function createDeformableSystem(
    device: any,
    meshData: DeformableMeshData,
    options: DeformableCreateOptions = {},
  ): DeformableSystem {
    if (!device) throw new Error("deformable: WebGPU device is required");
    if (!meshData || !meshData.numVerts || meshData.numVerts <= 0) {
      throw new Error("deformable: valid meshData from buildClothMeshData or buildTetMeshData is required");
    }

    const prefix = options.labelPrefix || "gosx-deformable-";
    const host = options.host;
    const numVerts = meshData.numVerts;
    const kind: "cloth" | "softbody" | "shell" = options.kind || meshData.kind;
    const isCloth = meshData.kind === "cloth";
    const isTet = meshData.kind === "softbody";
    const hasHinges = isCloth && (meshData as ClothMeshData).numHinges > 0;
    const hasSurfaceTris = meshData.numTris > 0;

    let substeps = clampInt(options.substeps, 1, 1, 32);
    let iterations = clampInt(options.iterations, 4, 0, 64);
    let solverMode: "nedo" | "gd" = options.solverMode === "gd" ? "gd" : "nedo";
    let collisionMode: "analytical" | "dat" = options.collisionMode === "analytical" ? "analytical" : "dat";

    const tierIterations: Record<string, number> = Object.assign({}, DEFAULT_TIER_ITERATIONS);
    if (options.tierIterations) {
      const keys = Object.keys(options.tierIterations);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i].trim().toLowerCase();
        if (k) tierIterations[k] = clampInt(options.tierIterations[keys[i]], iterations, 0, 64);
      }
    }

    const mat = options.material || {};
    const mu = clampNum(mat.mu, isTet ? 5000.0 : 400.0, 0.0, 1e9);
    const lam = clampNum(mat.lambda, isTet ? 10000.0 : 800.0, 0.0, 1e9);
    const thickness = clampNum(mat.thickness, 0.002, 1e-5, 1.0);
    const bendingStiffness = clampNum(mat.bendingStiffness, 0.05, 0.0, 1e7);
    const plasticYieldAngle = clampNum(mat.plasticYieldAngle, 0.0, 0.0, Math.PI);
    const plasticHardening = clampNum(mat.plasticHardening, 0.0, 0.0, 1e4);
    const queryRadius = clampNum(options.queryRadius, 0.05, 0.0, 10.0);
    const datGamma = clampNum(options.datGamma ?? options.datRelaxation, 0.85, 0.05, 0.999);
    const gdStepSize = clampNum(options.gdStepSize, 0.002, 1e-7, 1.0);
    const maxStepLen = clampNum(options.maxStepLen, 0.25, 0.0, 100.0);
    const defaultDamping = clampNum(options.damping, 0.5, 0.0, 100.0);
    const useAdaptiveGravity = options.useAdaptiveGravity !== false;
    const useAnchorLimit = options.useAnchorLimit !== false;
    const frictionEps = clampNum(options.frictionEps, 1e-4, 1e-8, 1.0);
    const maxPassesPerCB = clampInt(options.maxPassesPerCB, METAL_MAX_COMPUTE_PASSES_PER_CB, 1, 63);
    const batchComputePass = Boolean(options.batchComputePass);
    const fusedFastPath = Boolean(options.fusedFastPath);
    const minStorageAlign = clampInt(device.limits?.minStorageBufferOffsetAlignment, 256, 32, 4096);

    const strainOpts = options.strain || {};
    const compressionGain = clampNum(strainOpts.compressionGain, 3.0, 0.0, 100.0);
    const stretchGain = clampNum(strainOpts.stretchGain, 3.0, 0.0, 100.0);
    const creaseGain = clampNum(strainOpts.creaseGain, 1.35, 0.0, 20.0);
    const speedScale = clampNum(strainOpts.speedScale, 1.0, 0.0, 100.0);

    const STORAGE_RW = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const VERTEX_STORAGE_RW = GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const INDEX_STORAGE_RW = GPUBufferUsage.STORAGE | (GPUBufferUsage.INDEX || 0) | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const UNIFORM_USAGE = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;

    const owned = new Set<any>();
    function makeBuffer(label: string, size: number, usage: number, initialData?: ArrayBufferView): any {
      const byteSize = alignUp(Math.max(size, 4), 4);
      const buf = device.createBuffer({ label: prefix + label, size: byteSize, usage });
      owned.add(buf);
      if (initialData && initialData.byteLength > 0) {
        device.queue.writeBuffer(buf, 0, initialData);
      }
      return buf;
    }
    function destroyOwnedBuffer(buf: any): void {
      if (!buf) return;
      owned.delete(buf);
      if (typeof buf.destroy === "function") buf.destroy();
    }

    // Parse or synthesize initial NeDO v1 weights.
    let activeWeights: ParsedNeDOWeights;
    if (options.weights) {
      if (options.weights instanceof ArrayBuffer || options.weights instanceof Uint8Array) {
        activeWeights = parseNeDOMLL(options.weights);
      } else {
        activeWeights = options.weights;
      }
    } else {
      activeWeights = buildDefaultNeDOWeights(options.latentDim ?? 32);
    }

    const vertVecBytes = numVerts * 12;
    const vertScalarBytes = numVerts * 4;

    // GoSX RoleVertex-bindable position (slot 0), normals (slot 1), uvs (slot 2), tangents (slot 3), prevPositions, and strainAO buffers.
    const positionsBuf = makeBuffer("positions", vertVecBytes, VERTEX_STORAGE_RW, meshData.positions);
    const normalsBuf = makeBuffer("normals", vertVecBytes, VERTEX_STORAGE_RW, meshData.normals);
    const initUVs = options.uvs && options.uvs.length >= numVerts * 2 ? options.uvs.subarray(0, numVerts * 2) : undefined;
    const uvBuf = makeBuffer("uvs", numVerts * 8, VERTEX_STORAGE_RW, initUVs);
    const initTangents = new Float32Array(numVerts * 4);
    for (let i = 0; i < numVerts; i++) {
      initTangents[i * 4] = 1.0;
      initTangents[i * 4 + 3] = 1.0;
    }
    const tangentsBuf = makeBuffer("tangents", numVerts * 16, VERTEX_STORAGE_RW, initTangents);
    const posPrevBuf = makeBuffer("pos-prev", vertVecBytes, VERTEX_STORAGE_RW, meshData.positions);
    const posAnchorBuf = makeBuffer("pos-anchor", vertVecBytes, STORAGE_RW);
    const prevPositionsBuf = makeBuffer("prev-positions", vertVecBytes, VERTEX_STORAGE_RW, meshData.positions);
    const restPosBuf = makeBuffer("rest-pos", vertVecBytes, STORAGE_RW, meshData.positions);
    const initStrainAO = new Float32Array(numVerts * 4);
    for (let i = 0; i < numVerts; i++) initStrainAO[i * 4 + 2] = 1.0; // unoccluded creaseAO = 1.0 at rest
    const strainAOBuf = makeBuffer("strain-ao", numVerts * 16, VERTEX_STORAGE_RW, initStrainAO);
    const posYBuf = makeBuffer("pos-y", vertVecBytes, STORAGE_RW, meshData.positions);
    const velBuf = makeBuffer("vel", vertVecBytes, STORAGE_RW);
    const velPrevBuf = makeBuffer("vel-prev", vertVecBytes, STORAGE_RW);
    const massData = useAnchorLimit && meshData.kind === "cloth" ? packPinnedReach(meshData) : meshData.invMass;
    const invMassBuf = makeBuffer("inv-mass", massData.byteLength, STORAGE_RW, massData);
    const selfContactRadius = clampNum(options.selfContactRadius, 0, 0, 1);
    const selfContactTopology = isCloth && meshData.numTris > 1 && selfContactRadius > 0
      ? buildClothContactTopology(meshData as ClothMeshData) : null;
    const clothContact = selfContactTopology ? (() => {
      const { data, nodes, maxDegree } = selfContactTopology;
      const params = new ArrayBuffer(16);
      new Uint32Array(params).set([numVerts, nodes]);
      // At most 15 constraints per triangle pair can add to a given vertex.
      const maxSum = 15 * meshData.numTris * maxDegree;
      const fixedScale = Math.min(65536, 1073741824 / maxSum) / (8 * selfContactRadius);
      new Float32Array(params).set([selfContactRadius, fixedScale], 2);
      return {
        nodes,
        uniform: makeBuffer("u-self-contact", 16, UNIFORM_USAGE, new Uint8Array(params)),
        topology: makeBuffer("self-contact-topology", data.byteLength, STORAGE_RW, data),
        bounds: makeBuffer("self-contact-bounds", nodes * 32, STORAGE_RW),
        correction: makeBuffer("self-contact-correction", numVerts * 16, STORAGE_RW),
        refit: createComputePipeline(device, host, prefix + "cloth-contact-refit", WGSL_CLOTH_SELF_CONTACT, "cloth_refit"),
        gather: createComputePipeline(device, host, prefix + "cloth-contact-gather", WGSL_CLOTH_SELF_CONTACT, "cloth_gather"),
        apply: createComputePipeline(device, host, prefix + "cloth-contact-apply", WGSL_CLOTH_SELF_CONTACT, "cloth_apply"),
      };
    })() : null;

    const targetPosBuf = makeBuffer("target-pos", vertVecBytes, STORAGE_RW, meshData.positions);
    // Append the rest area for each cloth vertex after the target weights.
    // This keeps the external gradient at eight storage bindings.
    const targetData = meshData.kind === "cloth" ? new Float32Array(numVerts * 2) : undefined;
    if (targetData && meshData.kind === "cloth") targetData.set(meshData.vertArea, numVerts);
    const targetWeightBuf = makeBuffer("target-weight", targetData?.byteLength ?? vertScalarBytes, STORAGE_RW, targetData);
    const gradBuf = makeBuffer("grad", vertVecBytes, STORAGE_RW);
    let dirOutBuf = makeBuffer("dir-out", numVerts * 5 * 4, STORAGE_RW);
    const dxPredBuf = makeBuffer("dx-pred", vertVecBytes, STORAGE_RW);

    // Unified slot-major K_his history buffer [grad_hist | dx_hist] (256B-aligned split).
    const maxKHis = Math.max(activeWeights.config.k_his, DEFAULT_K_HIS, NEDO_MAX_K_HIS);
    const histSectionBytes = Math.max(maxKHis * vertVecBytes, 16);
    const dxHistByteOffset = alignUp(histSectionBytes, minStorageAlign);
    const dxHistFloatOffset = (dxHistByteOffset / 4) >>> 0;
    const histBuf = makeBuffer("hist", dxHistByteOffset + histSectionBytes, STORAGE_RW);

    // 1-ring graph CSR for NeDO CSR aggregation.
    const csrRowPtrBuf = makeBuffer("csr-row-ptr", meshData.csrRowPtr.byteLength, STORAGE_RW, meshData.csrRowPtr);
    const csrColIdxBuf = makeBuffer("csr-col-idx", Math.max(meshData.csrColIdx.byteLength, 4), STORAGE_RW, meshData.csrColIdx.byteLength > 0 ? meshData.csrColIdx : undefined);

    // Surface triangle CSR (used by grad_triangle_membrane on cloth, velocity_normal_update on both, and renderVelocity index draw).
    const triRowPtrBuf = makeBuffer("tri-row-ptr", meshData.triRowPtr.byteLength, STORAGE_RW, meshData.triRowPtr);
    const triIncIdxBuf = makeBuffer("tri-inc-idx", Math.max(meshData.triIncIdx.byteLength, 4), STORAGE_RW, meshData.triIncIdx.byteLength > 0 ? meshData.triIncIdx : undefined);
    const triVBuf = makeBuffer("tri-v", Math.max(meshData.triV.byteLength, 4), INDEX_STORAGE_RW, meshData.triV.byteLength > 0 ? meshData.triV : undefined);

    // Packed read-only topology CSR buffer [csrRowPtr | csrColIdx | triRowPtr | triIncIdx | triV] for WGSL_STRAIN_WRINKLE.
    const csrRowOff = 0;
    const csrColOff = csrRowOff + meshData.csrRowPtr.length;
    const triRowOff = csrColOff + meshData.csrColIdx.length;
    const triIncOff = triRowOff + meshData.triRowPtr.length;
    const triVOff = triIncOff + meshData.triIncIdx.length;
    const totalTopoU32 = Math.max(triVOff + meshData.triV.length, 4);
    const strainTopoArr = new Uint32Array(totalTopoU32);
    strainTopoArr.set(meshData.csrRowPtr, csrRowOff);
    if (meshData.csrColIdx.length > 0) strainTopoArr.set(meshData.csrColIdx, csrColOff);
    strainTopoArr.set(meshData.triRowPtr, triRowOff);
    if (meshData.triIncIdx.length > 0) strainTopoArr.set(meshData.triIncIdx, triIncOff);
    if (meshData.triV.length > 0) strainTopoArr.set(meshData.triV, triVOff);
    const strainTopoBuf = makeBuffer("strain-topo", strainTopoArr.byteLength, STORAGE_RW, strainTopoArr);

    // Cloth-specific buffers.
    let triLocalSlotBuf: any = null;
    let triDmInvBuf: any = null;
    let triAreaBuf: any = null;
    let hingeRowPtrBuf: any = null;
    let hingeIncIdxBuf: any = null;
    let hingeLocalSlotBuf: any = null;
    let hingeVBuf: any = null;
    let hingeWeightBuf: any = null;
    let hingeStateBuf: any = null;
    let clothTopoU32Buf: any = null;
    let clothRestF32Buf: any = null;
    let clothTriRowOff = 0;
    let clothTriIncOff = 0;
    let clothTriSlotOff = 0;
    let clothTriVOff = 0;
    let clothHingeRowOff = 0;
    let clothHingeIncOff = 0;
    let clothHingeSlotOff = 0;
    let clothHingeVOff = 0;
    let clothTriDmInvOff = 0;
    let clothTriAreaOff = 0;
    let clothHingeWeightOff = 0;
    if (isCloth) {
      const cm = meshData as ClothMeshData;
      triLocalSlotBuf = makeBuffer("tri-local-slot", Math.max(cm.triLocalSlot.byteLength, 4), STORAGE_RW, cm.triLocalSlot.byteLength > 0 ? cm.triLocalSlot : undefined);
      triDmInvBuf = makeBuffer("tri-dm-inv", Math.max(cm.triDmInv.byteLength, 4), STORAGE_RW, cm.triDmInv.byteLength > 0 ? cm.triDmInv : undefined);
      triAreaBuf = makeBuffer("tri-area", Math.max(cm.triArea.byteLength, 4), STORAGE_RW, cm.triArea.byteLength > 0 ? cm.triArea : undefined);
      if (hasHinges) {
        hingeRowPtrBuf = makeBuffer("hinge-row-ptr", cm.hingeRowPtr.byteLength, STORAGE_RW, cm.hingeRowPtr);
        hingeIncIdxBuf = makeBuffer("hinge-inc-idx", cm.hingeIncIdx.byteLength, STORAGE_RW, cm.hingeIncIdx);
        hingeLocalSlotBuf = makeBuffer("hinge-local-slot", cm.hingeLocalSlot.byteLength, STORAGE_RW, cm.hingeLocalSlot);
        hingeVBuf = makeBuffer("hinge-v", cm.hingeV.byteLength, STORAGE_RW, cm.hingeV);
        hingeWeightBuf = makeBuffer("hinge-weight", cm.hingeWeight.byteLength, STORAGE_RW, cm.hingeWeight);
        hingeStateBuf = makeBuffer("hinge-state", cm.hingeState.byteLength, STORAGE_RW, cm.hingeState);
      }
    }

    // Tetrahedral-specific buffers.
    let tetRowPtrBuf: any = null;
    let tetIncIdxBuf: any = null;
    let tetLocalSlotBuf: any = null;
    let tetVBuf: any = null;
    let tetDmInvBuf: any = null;
    let tetVolBuf: any = null;
    let tetTopoU32Buf: any = null;
    let tetRestF32Buf: any = null;
    let tetRowOff = 0;
    let tetIncOff = 0;
    let tetSlotOff = 0;
    let tetVOff = 0;
    let tetDmInvOff = 0;
    let tetVolOff = 0;
    if (isTet) {
      const tm = meshData as TetMeshData;
      tetRowPtrBuf = makeBuffer("tet-row-ptr", tm.tetRowPtr.byteLength, STORAGE_RW, tm.tetRowPtr);
      tetIncIdxBuf = makeBuffer("tet-inc-idx", tm.tetIncIdx.byteLength, STORAGE_RW, tm.tetIncIdx);
      tetLocalSlotBuf = makeBuffer("tet-local-slot", tm.tetLocalSlot.byteLength, STORAGE_RW, tm.tetLocalSlot);
      tetVBuf = makeBuffer("tet-v", tm.tetV.byteLength, STORAGE_RW, tm.tetV);
      tetDmInvBuf = makeBuffer("tet-dm-inv", tm.tetDmInv.byteLength, STORAGE_RW, tm.tetDmInv);
      tetVolBuf = makeBuffer("tet-vol", tm.tetVol.byteLength, STORAGE_RW, tm.tetVol);
    }

    function ensurePackedTopoBuffers(): void {
      if (isCloth) {
        if (!hingeStateBuf && !hasHinges) {
          hingeStateBuf = makeBuffer("hinge-state-dummy", 16, STORAGE_RW);
        }
        if (clothTopoU32Buf && clothRestF32Buf) return;
        const cm = meshData as ClothMeshData;
        clothTriRowOff = 0;
        clothTriIncOff = clothTriRowOff + cm.triRowPtr.length;
        clothTriSlotOff = clothTriIncOff + cm.triIncIdx.length;
        clothTriVOff = clothTriSlotOff + cm.triLocalSlot.length;
        clothHingeRowOff = clothTriVOff + cm.triV.length;
        clothHingeIncOff = clothHingeRowOff + (hasHinges ? cm.hingeRowPtr.length : 0);
        clothHingeSlotOff = clothHingeIncOff + (hasHinges ? cm.hingeIncIdx.length : 0);
        clothHingeVOff = clothHingeSlotOff + (hasHinges ? cm.hingeLocalSlot.length : 0);
        const totalClothU32 = Math.max(clothHingeVOff + (hasHinges ? cm.hingeV.length : 0), 4);
        const cTopo = new Uint32Array(totalClothU32);
        cTopo.set(cm.triRowPtr, clothTriRowOff);
        if (cm.triIncIdx.length > 0) cTopo.set(cm.triIncIdx, clothTriIncOff);
        if (cm.triLocalSlot.length > 0) cTopo.set(cm.triLocalSlot, clothTriSlotOff);
        if (cm.triV.length > 0) cTopo.set(cm.triV, clothTriVOff);
        if (hasHinges) {
          cTopo.set(cm.hingeRowPtr, clothHingeRowOff);
          cTopo.set(cm.hingeIncIdx, clothHingeIncOff);
          cTopo.set(cm.hingeLocalSlot, clothHingeSlotOff);
          cTopo.set(cm.hingeV, clothHingeVOff);
        }
        clothTopoU32Buf = makeBuffer("cloth-topo-u32", cTopo.byteLength, STORAGE_RW, cTopo);

        clothTriDmInvOff = 0;
        clothTriAreaOff = clothTriDmInvOff + cm.triDmInv.length;
        clothHingeWeightOff = clothTriAreaOff + cm.triArea.length;
        const totalClothF32 = Math.max(clothHingeWeightOff + (hasHinges ? cm.hingeWeight.length : 0), 4);
        const cRest = new Float32Array(totalClothF32);
        if (cm.triDmInv.length > 0) cRest.set(cm.triDmInv, clothTriDmInvOff);
        if (cm.triArea.length > 0) cRest.set(cm.triArea, clothTriAreaOff);
        if (hasHinges) cRest.set(cm.hingeWeight, clothHingeWeightOff);
        clothRestF32Buf = makeBuffer("cloth-rest-f32", cRest.byteLength, STORAGE_RW, cRest);
      } else if (isTet) {
        if (tetTopoU32Buf && tetRestF32Buf) return;
        const tm = meshData as TetMeshData;
        tetRowOff = 0;
        tetIncOff = tetRowOff + tm.tetRowPtr.length;
        tetSlotOff = tetIncOff + tm.tetIncIdx.length;
        tetVOff = tetSlotOff + tm.tetLocalSlot.length;
        const tTopo = new Uint32Array(Math.max(tetVOff + tm.tetV.length, 4));
        tTopo.set(tm.tetRowPtr, tetRowOff);
        if (tm.tetIncIdx.length > 0) tTopo.set(tm.tetIncIdx, tetIncOff);
        if (tm.tetLocalSlot.length > 0) tTopo.set(tm.tetLocalSlot, tetSlotOff);
        if (tm.tetV.length > 0) tTopo.set(tm.tetV, tetVOff);
        tetTopoU32Buf = makeBuffer("tet-topo-u32", tTopo.byteLength, STORAGE_RW, tTopo);

        tetDmInvOff = 0;
        tetVolOff = tetDmInvOff + tm.tetDmInv.length;
        const tRest = new Float32Array(Math.max(tetVolOff + tm.tetVol.length, 4));
        if (tm.tetDmInv.length > 0) tRest.set(tm.tetDmInv, tetDmInvOff);
        if (tm.tetVol.length > 0) tRest.set(tm.tetVol, tetVolOff);
        tetRestF32Buf = makeBuffer("tet-rest-f32", tRest.byteLength, STORAGE_RW, tRest);
      }
    }
    if (fusedFastPath) {
      ensurePackedTopoBuffers();
    }

    // Dynamic analytical colliders (48 B / record) and separating planes (16 B / plane).
    let colliderCap = 16;
    let colliderCount = 0;
    let collidersBuf = makeBuffer("colliders", colliderCap * COLLIDER_RECORD_BYTES, STORAGE_RW);
    let colliderMotionBuf = makeBuffer("collider-motion", colliderCap * COLLIDER_RECORD_BYTES, STORAGE_RW);
    let colliderMotion = new Float32Array(colliderCap * 12);
    let previousColliderPoses = new Map<string, Float32Array>();
    let motionPending = false;
    let planeCap = 16;
    let planeCount = 0;
    let planesBuf = makeBuffer("planes", planeCap * 16, STORAGE_RW);

    // NeDO runtime buffers (weights, latent v0/v1, reduction partials, scale_state[4]).
    const rmsNumGroups = Math.min(NEDO_RMS_MAX_WORKGROUPS, Math.max(1, Math.ceil((3 * numVerts) / 256)));
    const poolNumGroups = Math.min(NEDO_POOL_MAX_WORKGROUPS, Math.max(1, Math.ceil(numVerts / 256)));
    const rmsPartialsBuf = makeBuffer("nedo-rms-partials", rmsNumGroups * 4, STORAGE_RW);
    const initScaleArr = new Float32Array([activeWeights.config.scale_init, 1.0, 0.0, activeWeights.config.scale_init, 1.0, 0.0]);
    const scaleStateBuf = makeBuffer("nedo-scale-state", 24, STORAGE_RW, initScaleArr);

    let allocatedLatentDim = activeWeights.config.latent_dim;
    const deferSyntheticWeights = solverMode === "nedo" && Boolean(options.deferNeDOPipelines) && !options.weights;
    let syntheticWeightsPending = deferSyntheticWeights;
    let weightsBuf = makeBuffer("nedo-weights", activeWeights.packedWeights.byteLength, STORAGE_RW, deferSyntheticWeights ? undefined : gpuNeDOWeights(activeWeights));
    let v0Buf = makeBuffer("nedo-v0", numVerts * allocatedLatentDim * 4, STORAGE_RW);
    let v1Buf = makeBuffer("nedo-v1", numVerts * allocatedLatentDim * 4, STORAGE_RW);
    let poolPartialsBuf = makeBuffer("nedo-pool-partials", allocatedLatentDim * poolNumGroups * 4, STORAGE_RW);

    let globalMeanBuf: any = null;
    let pCurrBuf: any = null;
    let sqrtDiagBuf: any = null;
    let diagHBuf: any = null;
    let precondStatsBuf: any = null;
    let diagHUniformBuf: any = null;
    function ensureNeDOBuffers(): void {
      if (!globalMeanBuf) globalMeanBuf = makeBuffer("nedo-global-mean", Math.max(allocatedLatentDim, 128) * 4, STORAGE_RW);
      if (!pCurrBuf) pCurrBuf = makeBuffer("nedo-p-curr", Math.max(numVerts * 12, 16), STORAGE_RW);
      if (!sqrtDiagBuf) sqrtDiagBuf = makeBuffer("nedo-sqrt-diag", Math.max(numVerts * 4, 16), STORAGE_RW);
      if (!diagHBuf) diagHBuf = makeBuffer("nedo-diag-h", Math.max(numVerts * 4, 16), STORAGE_RW);
      if (!precondStatsBuf) precondStatsBuf = makeBuffer("nedo-precond-stats", Math.max(rmsNumGroups * 8, 16), STORAGE_RW);
      if (!diagHUniformBuf) diagHUniformBuf = makeBuffer("u-diag-h", isCloth ? 96 : 64, UNIFORM_USAGE);
      ensurePackedTopoBuffers();
    }

    // Dedicated uniform buffers (zero write-after-encode aliasing across passes/chunks).
    const nedoUniformBuf = makeBuffer("u-nedo", NEDO_UNIFORM_BYTES, UNIFORM_USAGE);
    const nedoLayerUniformBufs = [nedoUniformBuf, makeBuffer("u-nedo-l1", NEDO_UNIFORM_BYTES, UNIFORM_USAGE), makeBuffer("u-nedo-l2", NEDO_UNIFORM_BYTES, UNIFORM_USAGE), makeBuffer("u-nedo-l3", NEDO_UNIFORM_BYTES, UNIFORM_USAGE)];
    const inertialUniformBuf = makeBuffer("u-inertial", 48, UNIFORM_USAGE);
    const gradInertialUniforms = [makeBuffer("u-grad-inertial", 48, UNIFORM_USAGE)];
    const triUniformBuf = isCloth ? makeBuffer("u-tri", 32, UNIFORM_USAGE) : null;
    const hingeGradUniformBuf = hasHinges ? makeBuffer("u-hinge-grad", 32, UNIFORM_USAGE) : null;
    const hingeCommitUniformBuf = hasHinges ? makeBuffer("u-hinge-commit", 32, UNIFORM_USAGE) : null;
    const tetUniformBuf = isTet ? makeBuffer("u-tet", 32, UNIFORM_USAGE) : null;
    const contactUniformBuf = makeBuffer("u-contact", 32, UNIFORM_USAGE);
    const datUniformBuf = makeBuffer("u-dat", 64, UNIFORM_USAGE);
    const velNormalUniformBuf = makeBuffer("u-vel-normal", 32, UNIFORM_USAGE);
    const strainUniformBuf = makeBuffer("u-strain-wrinkle", 48, UNIFORM_USAGE);
    const velRenderUniformBuf = makeBuffer("u-vel-render", 160, UNIFORM_USAGE);
    const clothFusedUniformBuf = isCloth && fusedFastPath ? makeBuffer("u-cloth-fused", 96, UNIFORM_USAGE) : null;
    const tetFusedUniformBuf = isTet && fusedFastPath ? makeBuffer("u-tet-fused", 48, UNIFORM_USAGE) : null;

    // Lazy NeDO v4 pipeline compilation.
    let pNedoPoolPart: any = null;
    let pNedoScaleFin: any = null;
    let pNedoScaleFused: any = null;
    let pNedoGlobalMean: any = null;
    let pNedoV4Agg: any = null;
    let pNedoV4Dir: any = null;
    let pNedoV4ApplyScale: any = null;
    let pDiagH: any = null;
    let pNedoV4StatsPart: any = null;
    let pNedoV4StatsFin: any = null;
    let pNedoV4StatsSingle: any = null;
    let pNedoV4Enc: any = null;
    function ensureNeDOPipelines(): void {
      if (!pNedoGlobalMean) {
        pNedoGlobalMean = createComputePipeline(device, host, prefix + "nedo-global-mean", WGSL_NEDO_GLOBAL_MEAN, "nedo_global_mean");
        pNedoV4Agg = createComputePipeline(device, host, prefix + "nedo-v4-agg", WGSL_NEDO_V4_CSR_AGG_FFN, "nedo_v4_csr_agg_ffn");
        pNedoV4Dir = createComputePipeline(device, host, prefix + "nedo-v4-dir", WGSL_NEDO_V4_DIR_HEAD, "nedo_v4_dir_head");
        pNedoV4ApplyScale = createComputePipeline(device, host, prefix + "nedo-v4-apply-scale", WGSL_NEDO_V4_APPLY_SCALE, "nedo_v4_apply_scale");
        pNedoPoolPart = createComputePipeline(device, host, prefix + "nedo-pool-part", WGSL_NEDO_SCALE_POOL_PART, "nedo_scale_pool_part");
        pNedoScaleFin = createComputePipeline(device, host, prefix + "nedo-scale-fin", WGSL_NEDO_SCALE_FINALIZE, "nedo_scale_finalize");
        if (fusedFastPath) {
          pNedoScaleFused = createComputePipeline(device, host, prefix + "nedo-scale-fused", WGSL_NEDO_SCALE_FUSED, "nedo_scale_fused");
        }
      }
      if (!pDiagH) {
        pDiagH = createComputePipeline(device, host, prefix + "diag-h", isCloth ? WGSL_DIAG_H_CLOTH : WGSL_DIAG_H_TET, isCloth ? "diag_h_cloth" : "diag_h_tet");
        pNedoV4StatsPart = createComputePipeline(device, host, prefix + "nedo-v4-stats-part", WGSL_NEDO_V4_STATS_PART, "nedo_v4_stats_part");
        pNedoV4StatsFin = createComputePipeline(device, host, prefix + "nedo-v4-stats-fin", WGSL_NEDO_V4_STATS_FINALIZE, "nedo_v4_stats_finalize");
        pNedoV4StatsSingle = createComputePipeline(device, host, prefix + "nedo-v4-stats-single", WGSL_NEDO_V4_STATS_SINGLE, "nedo_v4_stats_single");
        pNedoV4Enc = createComputePipeline(device, host, prefix + "nedo-v4-encode", WGSL_NEDO_V4_ENCODE_MLP, "nedo_v4_encode_mlp");
      }
    }
    if (solverMode === "nedo") {
      ensureNeDOBuffers();
      if (!options.deferNeDOPipelines) {
        ensureNeDOPipelines();
      }
    }

    const pInertial = createComputePipeline(device, host, prefix + "inertial-predict", WGSL_INERTIAL_PREDICT, "inertial_predict");
    const pGradInertial = createComputePipeline(device, host, prefix + "grad-inertial", WGSL_GRAD_INERTIAL_EXTERNAL, "grad_inertial_external");
    const pGradTri = isCloth ? createComputePipeline(device, host, prefix + "grad-tri", WGSL_GRAD_TRIANGLE_MEMBRANE, "grad_triangle_membrane") : null;
    const pGradHinge = hasHinges ? createComputePipeline(device, host, prefix + "grad-hinge", WGSL_GRAD_HINGE_BENDING_PLASTIC, "grad_hinge_bending_plastic") : null;
    const pGradClothFused = isCloth && fusedFastPath ? createComputePipeline(device, host, prefix + "grad-cloth-fused", WGSL_GRAD_CLOTH_INTERNAL_CONTACT, "grad_cloth_internal_contact") : null;
    const pGradTet = isTet ? createComputePipeline(device, host, prefix + "grad-tet", WGSL_GRAD_TETRA_NEOHOOKEAN, "grad_tetra_neohookean") : null;
    const pGradTetFused = isTet && fusedFastPath ? createComputePipeline(device, host, prefix + "grad-tet-fused", WGSL_GRAD_TET_INTERNAL_CONTACT, "grad_tet_internal_contact") : null;
    const pGradContact = createComputePipeline(device, host, prefix + "grad-contact", WGSL_GRAD_ANALYTICAL_CONTACT, "grad_analytical_contact");
    const pContactWarmStart = createComputePipeline(device, host, prefix + "contact-warm-start", WGSL_CONTACT_WARM_START, "contact_warm_start");
    let pSweptContact: any = null;
    const pDAT = createComputePipeline(device, host, prefix + "dat-update", WGSL_DAT_TRUNCATE_AND_UPDATE, "dat_truncate_and_update");
    const pVelNormal = createComputePipeline(device, host, prefix + "vel-normal", WGSL_VELOCITY_NORMAL_UPDATE, "velocity_normal_update");
    const pStrainWrinkle = createComputePipeline(device, host, prefix + "strain-wrinkle", WGSL_STRAIN_WRINKLE, "strain_wrinkle");

    // Pre-allocated uniform scratch views.
    const nedoUBytes = new ArrayBuffer(NEDO_UNIFORM_BYTES);
    const nedoU32 = new Uint32Array(nedoUBytes);
    const nedoF32 = new Float32Array(nedoUBytes);

    const uDiagHArr = new ArrayBuffer(isCloth ? 96 : 64);
    const uDiagHU32 = new Uint32Array(uDiagHArr);
    const uDiagHF32 = new Float32Array(uDiagHArr);

    function effectiveInitialization(): "default" | "inertia" | "adaptive-gravity" | "inertia-velocity-only" {
      const raw = String(options.initialization || activeWeights.config.initialization || "").toLowerCase();
      if (raw === "inertia-velocity-only") return "inertia-velocity-only";
      if (raw === "adaptive-gravity" || raw === "inertia-adaptive") return "adaptive-gravity";
      if (raw === "inertia" || raw === "inertia-full") return "inertia";
      if (raw === "default") return "default";
      return useAdaptiveGravity ? "adaptive-gravity" : "inertia";
    }

    function writeNeDOUniforms(): void {
      const c = activeWeights.config;
      const o = activeWeights.offsets;
      nedoU32[0] = numVerts >>> 0;
      nedoU32[1] = c.latent_dim >>> 0;
      nedoU32[2] = c.k_his >>> 0;
      nedoU32[3] = c.input_dim >>> 0;
      nedoU32[4] = rmsNumGroups >>> 0;
      nedoU32[5] = poolNumGroups >>> 0;
      nedoF32[6] = c.rms_eps;
      nedoF32[7] = c.layer_norm_eps;
      nedoF32[8] = c.max_log_scale_delta;
      nedoF32[9] = c.scale_min;
      nedoF32[10] = c.scale_max;
      nedoF32[11] = effectiveLocalScaleMax(c);
      nedoU32[12] = o.encW1 >>> 0;
      nedoU32[13] = o.encB1 >>> 0;
      nedoU32[14] = o.encW2 >>> 0;
      nedoU32[15] = o.encB2 >>> 0;
      nedoU32[16] = o.aggLNWeight >>> 0;
      nedoU32[17] = o.aggLNBias >>> 0;
      nedoU32[18] = o.aggW1 >>> 0;
      nedoU32[19] = o.aggB1 >>> 0;
      nedoU32[20] = o.aggW2 >>> 0;
      nedoU32[21] = o.aggB2 >>> 0;
      nedoU32[22] = o.dirLNWeight >>> 0;
      nedoU32[23] = o.dirLNBias >>> 0;
      nedoU32[24] = o.dirW1 >>> 0;
      nedoU32[25] = o.dirB1 >>> 0;
      nedoU32[26] = o.dirW2 >>> 0;
      nedoU32[27] = o.dirB2 >>> 0;
      nedoU32[28] = o.scaleLNWeight >>> 0;
      nedoU32[29] = o.scaleLNBias >>> 0;
      nedoU32[30] = o.scaleW1 >>> 0;
      nedoU32[31] = o.scaleB1 >>> 0;
      nedoU32[32] = o.scaleW2 >>> 0;
      nedoU32[33] = o.scaleB2 >>> 0;
      nedoU32[34] = 7;
      nedoU32[35] = 7;
      device.queue.writeBuffer(nedoUniformBuf, 0, nedoUBytes);
      const aggLayers = NEDO_V4_AGG_LAYERS;
      for (let l = 1; l < aggLayers; l++) {
        const extraAgg = o.extraAgg?.[l - 1];
        const layerBuf = nedoLayerUniformBufs[l];
        if (!extraAgg || !layerBuf) continue;
        const scratch = new Uint32Array(36);
        scratch.set(nedoU32);
        scratch[16] = extraAgg.lnWeight >>> 0;
        scratch[17] = extraAgg.lnBias >>> 0;
        scratch[18] = extraAgg.w1 >>> 0;
        scratch[19] = extraAgg.b1 >>> 0;
        scratch[20] = extraAgg.w2 >>> 0;
        scratch[21] = extraAgg.b2 >>> 0;
        device.queue.writeBuffer(layerBuf, 0, scratch.buffer);
      }
    }
    writeNeDOUniforms();

    const uInertialArr = new ArrayBuffer(48);
    const uInertialU32 = new Uint32Array(uInertialArr);
    const uInertialF32 = new Float32Array(uInertialArr);

    const uGradInertialArr = new ArrayBuffer(48);
    const uGradInertialU32 = new Uint32Array(uGradInertialArr);
    const uGradInertialF32 = new Float32Array(uGradInertialArr);

    const uTriArr = new ArrayBuffer(32);
    const uTriU32 = new Uint32Array(uTriArr);
    const uTriF32 = new Float32Array(uTriArr);

    const uHingeGradArr = new ArrayBuffer(32);
    const uHingeGradU32 = new Uint32Array(uHingeGradArr);
    const uHingeGradF32 = new Float32Array(uHingeGradArr);

    const uHingeCommitArr = new ArrayBuffer(32);
    const uHingeCommitU32 = new Uint32Array(uHingeCommitArr);
    const uHingeCommitF32 = new Float32Array(uHingeCommitArr);

    const uTetArr = new ArrayBuffer(32);
    const uTetU32 = new Uint32Array(uTetArr);
    const uTetF32 = new Float32Array(uTetArr);

    const uContactArr = new ArrayBuffer(32);
    const uContactU32 = new Uint32Array(uContactArr);
    const uContactF32 = new Float32Array(uContactArr);

    const uDATArr = new ArrayBuffer(64);
    const uDATU32 = new Uint32Array(uDATArr);
    const uDATF32 = new Float32Array(uDATArr);

    const uVelNormalArr = new ArrayBuffer(32);
    const uVelNormalU32 = new Uint32Array(uVelNormalArr);
    const uVelNormalF32 = new Float32Array(uVelNormalArr);

    const uStrainArr = new ArrayBuffer(48);
    const uStrainU32 = new Uint32Array(uStrainArr);
    const uStrainF32 = new Float32Array(uStrainArr);

    const uClothFusedArr = new ArrayBuffer(96);
    const uClothFusedU32 = new Uint32Array(uClothFusedArr);
    const uClothFusedF32 = new Float32Array(uClothFusedArr);

    const uTetFusedArr = new ArrayBuffer(48);
    const uTetFusedU32 = new Uint32Array(uTetFusedArr);
    const uTetFusedF32 = new Float32Array(uTetFusedArr);

    const buffersView = {
      positions: positionsBuf,
      normals: normalsBuf,
      uvs: uvBuf,
      tangents: tangentsBuf,
      prevPositions: prevPositionsBuf,
      strainAO: strainAOBuf,
      indices: triVBuf,
      scaleState: scaleStateBuf,
      colliders: collidersBuf,
    };

    // Dirty-tracking shadow copies skip redundant queue.writeBuffer calls on steady frames.
    const uniformShadow = new Map<any, Uint32Array>();
    function writeUniformIfChanged(buf: any, arr: ArrayBuffer, u32View: Uint32Array): void {
      const prev = uniformShadow.get(buf);
      if (prev) {
        let same = true;
        for (let i = 0; i < u32View.length; i++) {
          if (prev[i] !== u32View[i]) {
            same = false;
            break;
          }
        }
        if (same) return;
        prev.set(u32View);
      } else {
        uniformShadow.set(buf, new Uint32Array(u32View));
      }
      device.queue.writeBuffer(buf, 0, arr);
    }

    const uVelRenderArr = new ArrayBuffer(160);
    const uVelRenderF32 = new Float32Array(uVelRenderArr);
    let velShaderModule: any = null;
    const velRenderPipelines = new Map<string, any>();
    const velRenderBGs = new Map<string, any>();

    const bgCache = new Map<string, any>();
    function cachedBindGroup(key: string, pipeline: any, entries: any[]): any {
      let bg = bgCache.get(key);
      if (bg) return bg;
      const layout = pipeline.getBindGroupLayout ? pipeline.getBindGroupLayout(0) : undefined;
      bg = device.createBindGroup({ label: prefix + key, layout, entries });
      bgCache.set(key, bg);
      return bg;
    }

    // Bounded dispatch-plan cache: one slot per tickIndex 0/1/2 (the
    // multi-tick catch-up window). Each slot's plan captures the per-tick
    // grad-inertial uniform bind group, so a single shared slot thrashes
    // on every catch-up tick. Ticks >= 3 (or negative/non-integer) are
    // built uncached and never stored. Fixed-size arrays: no allocation
    // on a cache hit or a steady-state rebuild.
    type DispatchPlan = Array<{ label: string; pipe: any; bg: any; gx: number; gy: number; gz: number }>;
    type DispatchKey = { substeps: number; iterations: number; solverMode: string; arch: unknown; latentDim: number; flags: number };
    const cachedDispatchKeys: (DispatchKey | null)[] = [null, null, null];
    const cachedDispatchPlans: (DispatchPlan | null)[] = [null, null, null];

    function invalidateBindGroupsWithPrefix(pfx: string): void {
      bgCache.forEach((_, k) => {
        if (k.startsWith(pfx)) bgCache.delete(k);
      });
      for (let i = 0; i < 3; i++) {
        cachedDispatchKeys[i] = null;
        cachedDispatchPlans[i] = null;
      }
    }

    let disposed = false;
    let lastPassesEncoded = 0;
    let lastDispatchesEncoded = 0;
    let chunkCount = 0;
    let submittedCommandBuffers = 0;
    let inlineTimingGuarded = false;

    function makePassDesc(label: string, allowTS: boolean, frameTS: Record<string, unknown> | undefined): Record<string, unknown> {
      const desc: Record<string, unknown> = { label };
      // Apple Silicon / Metal guard: compute pass encoders MUST NEVER attach
      // timestampWrites when inlineTiming or CB chunking is active.
      if (frameTS && allowTS) {
        desc.timestampWrites = frameTS;
      }
      return desc;
    }

    function setIterations(k: number): void {
      iterations = clampInt(k, iterations, 0, 64);
    }

    function applyQualityTier(tier: string): { iterations: number; matched: boolean } {
      const norm = String(tier || "").trim().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(tierIterations, norm)) {
        iterations = clampInt(tierIterations[norm], iterations, 0, 64);
        return { iterations, matched: true };
      }
      return { iterations, matched: false };
    }

    function setSolverMode(mode: "nedo" | "gd"): void {
      if (mode !== "nedo" && mode !== "gd") {
        throw new Error("deformable: invalid solverMode " + JSON.stringify(mode) + " (want \"nedo\" or \"gd\")");
      }
      solverMode = mode;
    }

    function setCollisionMode(mode: "analytical" | "dat"): void {
      if (mode !== "analytical" && mode !== "dat") {
        throw new Error("deformable: invalid collisionMode " + JSON.stringify(mode) + " (want \"analytical\" or \"dat\")");
      }
      collisionMode = mode;
    }

    let uploadedColliderCount = -1;
    let uploadedColliderShadow: Uint8Array | null = null;
    function setColliders(recordsFloat32OrBytes: Float32Array | Uint8Array | ArrayBuffer | null, count?: number, ids?: readonly string[]): void {
      if (disposed) return;
      motionPending = false;
      if (!ids || !recordsFloat32OrBytes) previousColliderPoses.clear();
      if (!recordsFloat32OrBytes) {
        colliderCount = 0;
        uploadedColliderCount = 0;
        return;
      }
      const bytes = toUint8View(recordsFloat32OrBytes);
      const inferred = Math.floor(bytes.byteLength / COLLIDER_RECORD_BYTES);
      const n = count !== undefined ? clampInt(count, inferred, 0, inferred) : inferred;
      colliderCount = n;
      if (n <= 0) {
        previousColliderPoses.clear();
        uploadedColliderCount = 0;
        return;
      }
      const uploadLen = n * COLLIDER_RECORD_BYTES;
      let resized = false;
      if (n > colliderCap) {
        colliderCap = Math.max(n, colliderCap * 2);
        destroyOwnedBuffer(collidersBuf);
        destroyOwnedBuffer(colliderMotionBuf);
        collidersBuf = makeBuffer("colliders", colliderCap * COLLIDER_RECORD_BYTES, STORAGE_RW);
        colliderMotionBuf = makeBuffer("collider-motion", colliderCap * COLLIDER_RECORD_BYTES, STORAGE_RW);
        colliderMotion = new Float32Array(colliderCap * 12);
        buffersView.colliders = collidersBuf;
        resized = true;
        invalidateBindGroupsWithPrefix("contact");
        invalidateBindGroupsWithPrefix("cloth-contact-apply");
        invalidateBindGroupsWithPrefix("grad-cloth-fused");
        invalidateBindGroupsWithPrefix("grad-tet-fused");
        invalidateBindGroupsWithPrefix("dat");
        invalidateBindGroupsWithPrefix("diag-h");
      }
      if (ids) {
        const nextPoses = new Map<string, Float32Array>();
        const data = new DataView(bytes.buffer, bytes.byteOffset, uploadLen);
        colliderMotion.fill(0, 0, n * 12);
        for (let slot = 0; slot < n; slot++) {
          const id = ids[slot];
          if (!id) continue;
          const offset = slot * COLLIDER_RECORD_BYTES;
          const pose = new Float32Array(12);
          for (let lane = 0; lane < 12; lane++) pose[lane] = data.getFloat32(offset + lane * 4, true);
          nextPoses.set(id, pose);
          const kind = pose[3]!;
          const prev = previousColliderPoses.get(id);
          if (!prev || (kind !== 1 && kind !== 2) || pose[8]! <= 0 || pose[11]! < -0.5 ||
              prev[3] !== kind || (kind === 1 && prev[7] !== pose[7]) || prev[8]! <= 0 || prev[11]! < -0.5) continue;
          if (prev.subarray(0, 8).every((value, lane) => value === pose[lane])) continue;
          colliderMotion.set(prev, slot * 12);
          colliderMotion[slot * 12 + 11] = 1;
          motionPending = true;
        }
        previousColliderPoses = nextPoses;
        if (motionPending) device.queue.writeBuffer(colliderMotionBuf, 0, colliderMotion.subarray(0, n * 12));
      }
      if (!resized && uploadedColliderCount === n && uploadedColliderShadow && uploadedColliderShadow.length >= uploadLen) {
        let same = true;
        for (let bi = 0; bi < uploadLen; bi++) {
          if (uploadedColliderShadow[bi] !== bytes[bi]) {
            same = false;
            break;
          }
        }
        if (same) return;
      }
      if (!uploadedColliderShadow || uploadedColliderShadow.length < uploadLen) {
        uploadedColliderShadow = new Uint8Array(uploadLen);
      }
      uploadedColliderShadow.set(bytes.subarray(0, uploadLen));
      uploadedColliderCount = n;
      device.queue.writeBuffer(collidersBuf, 0, bytes.subarray(0, uploadLen));
    }

    function setPlanes(planesData: Float32Array | number[] | undefined, count?: number): void {
      if (disposed) return;
      if (!planesData || planesData.length === 0) {
        planeCount = 0;
        return;
      }
      const arr = planesData instanceof Float32Array ? planesData : new Float32Array(planesData);
      const inferred = Math.floor(arr.length / 4);
      const n = count !== undefined ? clampInt(count, inferred, 0, inferred) : inferred;
      planeCount = n;
      if (n <= 0) return;
      if (n > planeCap) {
        planeCap = Math.max(n, planeCap * 2);
        destroyOwnedBuffer(planesBuf);
        planesBuf = makeBuffer("planes", planeCap * 16, STORAGE_RW);
        invalidateBindGroupsWithPrefix("dat");
      }
      device.queue.writeBuffer(planesBuf, 0, arr.subarray(0, n * 4));
    }

    function loadWeights(
      mllOrSafetensorsBytes: ArrayBuffer | Uint8Array | ParsedNeDOWeights,
      configOverride?: Partial<NeDOConfig> | string,
    ): { config: NeDOConfig; paramCount: number; byteLength: number } {
      if (disposed) throw new Error("deformable: system is disposed");
      const parsed: ParsedNeDOWeights =
        mllOrSafetensorsBytes instanceof ArrayBuffer || mllOrSafetensorsBytes instanceof Uint8Array
          ? parseNeDOMLL(mllOrSafetensorsBytes, configOverride)
          : mllOrSafetensorsBytes;

      activeWeights = parsed;
      const newLatent = parsed.config.latent_dim;
      const needWeightResize = !weightsBuf || weightsBuf.size < parsed.packedWeights.byteLength;
      if (needWeightResize) {
        destroyOwnedBuffer(weightsBuf);
        weightsBuf = makeBuffer("nedo-weights", parsed.packedWeights.byteLength, STORAGE_RW, gpuNeDOWeights(parsed));
        invalidateBindGroupsWithPrefix("nedo-");
      } else {
        device.queue.writeBuffer(weightsBuf, 0, gpuNeDOWeights(parsed));
      }
      syntheticWeightsPending = false;

      if (newLatent > allocatedLatentDim) {
        allocatedLatentDim = Math.max(allocatedLatentDim, newLatent);
        destroyOwnedBuffer(v0Buf);
        destroyOwnedBuffer(v1Buf);
        destroyOwnedBuffer(poolPartialsBuf);
        v0Buf = makeBuffer("nedo-v0", numVerts * allocatedLatentDim * 4, STORAGE_RW);
        v1Buf = makeBuffer("nedo-v1", numVerts * allocatedLatentDim * 4, STORAGE_RW);
        poolPartialsBuf = makeBuffer("nedo-pool-partials", allocatedLatentDim * poolNumGroups * 4, STORAGE_RW);
        invalidateBindGroupsWithPrefix("nedo-");
      }
      ensureNeDOBuffers();
      ensureNeDOPipelines();
      invalidateBindGroupsWithPrefix("nedo-");
      invalidateBindGroupsWithPrefix("diag-h");
      invalidateBindGroupsWithPrefix("dat");

      const resetScale = new Float32Array([parsed.config.scale_init, 1.0, 0.0, parsed.config.scale_init, 1.0, 0.0]);
      device.queue.writeBuffer(scaleStateBuf, 0, resetScale);
      writeNeDOUniforms();

      return {
        config: parsed.config,
        paramCount: parsed.paramCount,
        byteLength: parsed.byteLength,
      };
    }

    function step(encoder: any, frameInput: DeformableFrameInput = {}): boolean {
      if (disposed || (!encoder && !frameInput.sharedComputePass) || numVerts <= 0) return false;
      if (frameInput.dt !== undefined && (!Number.isFinite(frameInput.dt) || Number(frameInput.dt) <= 0)) return false;

      // Stage any per-frame collider/plane uploads BEFORE compute passes open.
      if (frameInput.colliders !== undefined) {
        setColliders(frameInput.colliders, frameInput.colliderCount);
      }
      if (frameInput.planes !== undefined) {
        setPlanes(frameInput.planes, frameInput.planeCount);
      }
      // Pin targets: validate once (exact full-xyz length, all finite) and
      // upload only on tick 0 / standalone steps into the existing buffer,
      // so every substep and later tick of this frame reads the same values
      // via the existing hasTargets uniform flag (old hasTargets users keep
      // working via the fallback below). Invalid input is ignored.
      const pinTargets = frameInput.pinTargets;
      let pinTargetsValid = false;
      if (pinTargets !== undefined && pinTargets.length === numVerts * 3) {
        pinTargetsValid = true;
        for (let i = 0; i < pinTargets.length; i++) {
          if (!Number.isFinite(pinTargets[i])) { pinTargetsValid = false; break; }
        }
      }
      if (pinTargetsValid && pinTargets !== undefined && (frameInput.tickIndex === undefined || frameInput.tickIndex === 0)) {
        device.queue.writeBuffer(targetPosBuf, 0, pinTargets);
      }

      const pipeInertial = resolvePipeline(host, pInertial);
      const pipeGradInertial = resolvePipeline(host, pGradInertial);
      const pipeGradTri = pGradTri ? resolvePipeline(host, pGradTri) : null;
      const pipeGradHinge = pGradHinge ? resolvePipeline(host, pGradHinge) : null;
      const pipeGradTet = pGradTet ? resolvePipeline(host, pGradTet) : null;
      const pipeGradContact = resolvePipeline(host, pGradContact);
      const pipeContactWarmStart = colliderCount > 0 ? resolvePipeline(host, pContactWarmStart) : null;
      if (colliderCount > 0 && !pipeContactWarmStart) return false;
      if (motionPending && !pSweptContact) {
        pSweptContact = createComputePipeline(device, host, prefix + "contact-swept-warm-start", WGSL_CONTACT_WARM_START, "contact_swept_warm_start");
      }
      const pipeSweptContact = motionPending ? resolvePipeline(host, pSweptContact) : null;
      if (motionPending && !pipeSweptContact) return false;
      const pipeClothRefit = clothContact ? resolvePipeline(host, clothContact.refit) : null;
      const pipeClothGather = clothContact ? resolvePipeline(host, clothContact.gather) : null;
      const pipeClothApply = clothContact ? resolvePipeline(host, clothContact.apply) : null;
      if (clothContact && (!pipeClothRefit || !pipeClothGather || !pipeClothApply)) return false;
      const datAnchor = pipeContactWarmStart ? posAnchorBuf : posPrevBuf;
      const pipeDAT = resolvePipeline(host, pDAT);
      const pipeVelNormal = resolvePipeline(host, pVelNormal);
      const pipeStrainWrinkle = resolvePipeline(host, pStrainWrinkle);

      if (!pipeInertial || !pipeGradInertial || !pipeGradContact || !pipeDAT || !pipeVelNormal || !pipeStrainWrinkle) return false;
      if (isCloth && !pipeGradTri) return false;
      if (hasHinges && !pipeGradHinge) return false;
      if (isTet && !pipeGradTet) return false;

      const pipeGradClothFused = pGradClothFused ? resolvePipeline(host, pGradClothFused) : null;
      const pipeGradTetFused = pGradTetFused ? resolvePipeline(host, pGradTetFused) : null;
      const useFusedClothGrad = Boolean(fusedFastPath && isCloth && pipeGradClothFused && clothTopoU32Buf && clothRestF32Buf && clothFusedUniformBuf);
      const useFusedTetGrad = Boolean(fusedFastPath && isTet && pipeGradTetFused && tetTopoU32Buf && tetRestF32Buf && tetFusedUniformBuf);

      if (solverMode === "nedo") {
        ensureNeDOBuffers();
        ensureNeDOPipelines();
      }

      const pipeNedoPoolPart = pNedoPoolPart ? resolvePipeline(host, pNedoPoolPart) : null;
      const pipeNedoScaleFin = pNedoScaleFin ? resolvePipeline(host, pNedoScaleFin) : null;
      const pipeNedoScaleFused = pNedoScaleFused ? resolvePipeline(host, pNedoScaleFused) : null;
      const pipeNedoGlobalMean = pNedoGlobalMean ? resolvePipeline(host, pNedoGlobalMean) : null;
      const pipeNedoV4Agg = pNedoV4Agg ? resolvePipeline(host, pNedoV4Agg) : null;
      const pipeNedoV4Dir = pNedoV4Dir ? resolvePipeline(host, pNedoV4Dir) : null;
      const pipeNedoV4ApplyScale = pNedoV4ApplyScale ? resolvePipeline(host, pNedoV4ApplyScale) : null;
      const pipeDiagH = pDiagH ? resolvePipeline(host, pDiagH) : null;
      const pipeV4StatsPart = pNedoV4StatsPart ? resolvePipeline(host, pNedoV4StatsPart) : null;
      const pipeV4StatsFin = pNedoV4StatsFin ? resolvePipeline(host, pNedoV4StatsFin) : null;
      const pipeV4StatsSingle = pNedoV4StatsSingle ? resolvePipeline(host, pNedoV4StatsSingle) : null;
      const pipeV4Enc = pNedoV4Enc ? resolvePipeline(host, pNedoV4Enc) : null;
      const useFusedNedoScale = Boolean(fusedFastPath && solverMode === "nedo" && pipeNedoScaleFused && activeWeights.config.latent_dim <= 128);
      const useV4StatsSingle = Boolean(fusedFastPath && solverMode === "nedo" && pipeV4StatsSingle && numVerts <= 8192);

      if (solverMode === "nedo") {
        const coreReady = Boolean(pipeNedoV4Agg && pipeNedoV4Dir && pipeNedoV4ApplyScale && pipeNedoGlobalMean);
        const scaleReady = useFusedNedoScale ? Boolean(pipeNedoScaleFused) : Boolean(pipeNedoPoolPart && pipeNedoScaleFin);
        const statsReady = Boolean(pipeDiagH && pipeV4Enc && (useV4StatsSingle || (pipeV4StatsPart && pipeV4StatsFin)));
        if (!coreReady || !scaleReady || !statsReady) return false;
      }

      if (syntheticWeightsPending && solverMode === "nedo") {
        device.queue.writeBuffer(weightsBuf, 0, gpuNeDOWeights(activeWeights));
        syntheticWeightsPending = false;
      }


      const frameDT = clampNum(frameInput.dt, 1 / 60, 1e-5, 0.25);
      const subDT = frameDT / substeps;
      const invDt = 1.0 / subDT;
      const invDt2 = invDt * invDt;
      const gravity = frameInput.gravity || [0, -9.81, 0];
      const wind = frameInput.wind || [0, 0, 0];
      const dragCoeff = clampNum(frameInput.dragCoeff, 0.0, 0.0, 1e4);
      const liftCoeff = clampNum(frameInput.liftCoeff, 0.0, 0.0, 1e4);
      const damping = clampNum(frameInput.damping, defaultDamping, 0.0, 100.0);
      const targetStiffness = clampNum(frameInput.targetStiffness, 0.0, 0.0, 1e7);

      // Write all uniform buffers up front (dirty-tracked to skip redundant steady-state uploads).
      const carryMax = activeWeights.config.scale_max;
      const carryMin = Math.min(carryMax, activeWeights.config.scale_min);
      const carryFallback = clampNum(activeWeights.config.scale_init, DEFAULT_SCALE_INIT, carryMin, carryMax);
      const initMode = effectiveInitialization();
      uInertialU32[0] = numVerts >>> 0;
      uInertialU32[1] = initMode === "adaptive-gravity" ? 1 : initMode === "inertia-velocity-only" ? 2 : 0;
      uInertialU32[2] = initMode === "default" ? 0 : 1; // initPosToY
      uInertialU32[3] = frameInput.hasTargets || pinTargetsValid ? 1 : 0;
      uInertialF32[4] = subDT;
      uInertialF32[5] = damping;
      uInertialF32[6] = gravity[0];
      uInertialF32[7] = gravity[1];
      uInertialF32[8] = gravity[2];
      uInertialF32[9] = carryMin;
      uInertialF32[10] = carryMax;
      uInertialF32[11] = carryFallback;
      writeUniformIfChanged(inertialUniformBuf, uInertialArr, uInertialU32);

      uGradInertialU32[0] = numVerts >>> 0;
      uGradInertialF32[1] = clampNum(frameInput.gustFreq, 1.35, 0.05, 50.0);
      uGradInertialF32[2] = Number.isFinite(frameInput.simTime) ? Number(frameInput.simTime) : 0.0;
      uGradInertialF32[3] = clampNum(frameInput.gustStrength, 0.45, 0.0, 2.0);
      uGradInertialF32[4] = invDt2;
      uGradInertialF32[5] = invDt;
      uGradInertialF32[6] = dragCoeff;
      uGradInertialF32[7] = liftCoeff;
      uGradInertialF32[8] = wind[0];
      uGradInertialF32[9] = wind[1];
      uGradInertialF32[10] = wind[2];
      uGradInertialF32[11] = targetStiffness;
      // Queue writes precede submission, so each gust phase needs its own binding.
      const tickIndex = frameInput.tickIndex ?? 0;
      const gradInertialUniformBuf = gradInertialUniforms[tickIndex] ??= makeBuffer("u-grad-inertial-" + tickIndex, 48, UNIFORM_USAGE);
      writeUniformIfChanged(gradInertialUniformBuf, uGradInertialArr, uGradInertialU32);

      if (useFusedClothGrad && clothFusedUniformBuf) {
        uClothFusedU32[0] = numVerts >>> 0;
        uClothFusedU32[1] = colliderCount >>> 0;
        uClothFusedU32[2] = hasHinges ? 1 : 0;
        uClothFusedU32[3] = clothTriRowOff >>> 0;
        uClothFusedU32[4] = clothTriIncOff >>> 0;
        uClothFusedU32[5] = clothTriSlotOff >>> 0;
        uClothFusedU32[6] = clothTriVOff >>> 0;
        uClothFusedU32[7] = clothHingeRowOff >>> 0;
        uClothFusedU32[8] = clothHingeIncOff >>> 0;
        uClothFusedU32[9] = clothHingeSlotOff >>> 0;
        uClothFusedU32[10] = clothHingeVOff >>> 0;
        uClothFusedU32[11] = clothTriDmInvOff >>> 0;
        uClothFusedU32[12] = clothTriAreaOff >>> 0;
        uClothFusedU32[13] = clothHingeWeightOff >>> 0;
        uClothFusedU32[14] = 0;
        uClothFusedU32[15] = 0;
        uClothFusedF32[16] = mu;
        uClothFusedF32[17] = lam;
        uClothFusedF32[18] = thickness;
        uClothFusedF32[19] = bendingStiffness;
        uClothFusedF32[20] = plasticYieldAngle;
        uClothFusedF32[21] = plasticHardening;
        uClothFusedF32[22] = frictionEps;
        uClothFusedF32[23] = 0;
        writeUniformIfChanged(clothFusedUniformBuf, uClothFusedArr, uClothFusedU32);
      }

      if (triUniformBuf && !useFusedClothGrad) {
        uTriU32[0] = numVerts >>> 0;
        uTriF32[4] = mu;
        uTriF32[5] = lam;
        uTriF32[6] = thickness;
        writeUniformIfChanged(triUniformBuf, uTriArr, uTriU32);
      }

      if (hingeGradUniformBuf && hingeCommitUniformBuf) {
        if (!useFusedClothGrad) {
          uHingeGradU32[0] = numVerts >>> 0;
          uHingeGradU32[1] = 0; // commitMode = 0 (gradient + trial plasticity)
          uHingeGradF32[4] = bendingStiffness;
          uHingeGradF32[5] = plasticYieldAngle;
          uHingeGradF32[6] = plasticHardening;
          writeUniformIfChanged(hingeGradUniformBuf, uHingeGradArr, uHingeGradU32);
        }

        uHingeCommitU32[0] = numVerts >>> 0;
        uHingeCommitU32[1] = 1; // commitMode = 1 (end-of-substep commit)
        uHingeCommitF32[4] = bendingStiffness;
        uHingeCommitF32[5] = plasticYieldAngle;
        uHingeCommitF32[6] = plasticHardening;
        writeUniformIfChanged(hingeCommitUniformBuf, uHingeCommitArr, uHingeCommitU32);
      }

      if (useFusedTetGrad && tetFusedUniformBuf) {
        uTetFusedU32[0] = numVerts >>> 0;
        uTetFusedU32[1] = colliderCount >>> 0;
        uTetFusedU32[2] = tetRowOff >>> 0;
        uTetFusedU32[3] = tetIncOff >>> 0;
        uTetFusedU32[4] = tetSlotOff >>> 0;
        uTetFusedU32[5] = tetVOff >>> 0;
        uTetFusedU32[6] = tetDmInvOff >>> 0;
        uTetFusedU32[7] = tetVolOff >>> 0;
        uTetFusedF32[8] = mu;
        uTetFusedF32[9] = lam;
        uTetFusedF32[10] = frictionEps;
        uTetFusedU32[11] = 0;
        writeUniformIfChanged(tetFusedUniformBuf, uTetFusedArr, uTetFusedU32);
      }

      if (tetUniformBuf && !useFusedTetGrad) {
        uTetU32[0] = numVerts >>> 0;
        uTetF32[4] = mu;
        uTetF32[5] = lam;
        writeUniformIfChanged(tetUniformBuf, uTetArr, uTetU32);
      }

      if (!useFusedClothGrad && !useFusedTetGrad) {
        uContactU32[0] = numVerts >>> 0;
        uContactU32[1] = colliderCount >>> 0;
        uContactF32[4] = frictionEps;
        writeUniformIfChanged(contactUniformBuf, uContactArr, uContactU32);
      }

      uDATU32[0] = numVerts >>> 0;
      uDATU32[1] = colliderCount >>> 0;
      uDATU32[2] = planeCount >>> 0;
      uDATU32[3] = activeWeights.config.k_his >>> 0;
      uDATU32[4] = solverMode === "gd" ? 1 : 0;
      uDATU32[5] = collisionMode === "dat" ? 1 : 0;
      uDATU32[6] = dxHistFloatOffset >>> 0;
      uDATU32[7] = useAnchorLimit ? 1 : 0;
      uDATF32[8] = datGamma;
      uDATF32[9] = queryRadius;
      uDATF32[10] = 1.0; // stepScale
      uDATF32[11] = gdStepSize;
      uDATF32[12] = maxStepLen;
      writeUniformIfChanged(datUniformBuf, uDATArr, uDATU32);

      uVelNormalU32[0] = numVerts >>> 0;
      uVelNormalU32[1] = hasSurfaceTris ? 1 : 0;
      uVelNormalF32[4] = invDt;
      writeUniformIfChanged(velNormalUniformBuf, uVelNormalArr, uVelNormalU32);

      uStrainU32[0] = numVerts >>> 0;
      uStrainU32[1] = hasSurfaceTris ? 1 : 0;
      uStrainU32[2] = csrRowOff >>> 0;
      uStrainU32[3] = csrColOff >>> 0;
      uStrainU32[4] = triRowOff >>> 0;
      uStrainU32[5] = triIncOff >>> 0;
      uStrainU32[6] = triVOff >>> 0;
      uStrainU32[7] = 0;
      uStrainF32[8] = compressionGain;
      uStrainF32[9] = stretchGain;
      uStrainF32[10] = creaseGain;
      uStrainF32[11] = speedScale;
      writeUniformIfChanged(strainUniformBuf, uStrainArr, uStrainU32);

      if (solverMode === "nedo" && diagHUniformBuf) {
        if (isCloth) {
          uDiagHU32[0] = numVerts >>> 0;
          uDiagHU32[1] = colliderCount >>> 0;
          uDiagHU32[2] = hasHinges ? 1 : 0;
          uDiagHU32[3] = clothTriRowOff >>> 0;
          uDiagHU32[4] = clothTriIncOff >>> 0;
          uDiagHU32[5] = clothTriSlotOff >>> 0;
          uDiagHU32[6] = clothTriVOff >>> 0;
          uDiagHU32[7] = clothHingeRowOff >>> 0;
          uDiagHU32[8] = clothHingeIncOff >>> 0;
          uDiagHU32[9] = clothHingeSlotOff >>> 0;
          uDiagHU32[10] = clothHingeVOff >>> 0;
          uDiagHU32[11] = clothTriDmInvOff >>> 0;
          uDiagHU32[12] = clothTriAreaOff >>> 0;
          uDiagHU32[13] = clothHingeWeightOff >>> 0;
          uDiagHU32[14] = 0;
          uDiagHU32[15] = 0;
          uDiagHF32[16] = invDt2;
          uDiagHF32[17] = targetStiffness;
          uDiagHF32[18] = mu;
          uDiagHF32[19] = lam;
          uDiagHF32[20] = thickness;
          uDiagHF32[21] = bendingStiffness;
          uDiagHF32[22] = frictionEps;
          uDiagHF32[23] = 0;
        } else if (isTet) {
          uDiagHU32[0] = numVerts >>> 0;
          uDiagHU32[1] = colliderCount >>> 0;
          uDiagHU32[2] = tetRowOff >>> 0;
          uDiagHU32[3] = tetIncOff >>> 0;
          uDiagHU32[4] = tetSlotOff >>> 0;
          uDiagHU32[5] = tetVOff >>> 0;
          uDiagHU32[6] = tetDmInvOff >>> 0;
          uDiagHU32[7] = tetVolOff >>> 0;
          uDiagHF32[8] = invDt2;
          uDiagHF32[9] = targetStiffness;
          uDiagHF32[10] = mu;
          uDiagHF32[11] = lam;
          uDiagHF32[12] = frictionEps;
          uDiagHF32[13] = 0;
          uDiagHF32[14] = 0;
          uDiagHF32[15] = 0;
        }
        writeUniformIfChanged(diagHUniformBuf, uDiagHArr, uDiagHU32);
      }

      // Strain-wrinkle writes only render outputs (strain AO + tangents);
      // no physics pass reads them, so intermediate catch-up ticks skip it.
      const finalTick = frameInput.finalTick !== false;
      const cacheSlot = tickIndex === 0 || tickIndex === 1 || tickIndex === 2 ? tickIndex : -1;
      const dispatchFlags = (useFusedClothGrad ? 1 : 0) |
        (useFusedTetGrad ? 2 : 0) |
        (useV4StatsSingle ? 4 : 0) |
        (useFusedNedoScale ? 8 : 0) |
        (colliderCount > 0 ? 16 : 0) |
        (pipeSweptContact ? 32 : 0) |
        (finalTick ? 64 : 0);

      const cachedKey = cacheSlot >= 0 ? cachedDispatchKeys[cacheSlot] : null;
      let dispatches = cacheSlot >= 0 && cachedKey !== null &&
        cachedKey.substeps === substeps &&
        cachedKey.iterations === iterations &&
        cachedKey.solverMode === solverMode &&
        cachedKey.arch === activeWeights.config.arch &&
        cachedKey.latentDim === activeWeights.config.latent_dim &&
        cachedKey.flags === dispatchFlags
        ? cachedDispatchPlans[cacheSlot]
        : null;
      if (!dispatches) {
        // Prepare cached bind groups.
        const bgInertial = cachedBindGroup("inertial", pipeInertial, [
          { binding: 0, resource: { buffer: inertialUniformBuf } },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: velBuf } },
          { binding: 3, resource: { buffer: posPrevBuf } },
          { binding: 4, resource: { buffer: posYBuf } },
          { binding: 5, resource: { buffer: invMassBuf } },
          { binding: 6, resource: { buffer: targetPosBuf } },
          { binding: 7, resource: { buffer: velPrevBuf } },
          { binding: 8, resource: { buffer: scaleStateBuf } },
        ]);

        const bgGradInertial = cachedBindGroup("grad-inertial-" + tickIndex, pipeGradInertial, [
          { binding: 0, resource: { buffer: gradInertialUniformBuf } },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: posPrevBuf } },
          { binding: 3, resource: { buffer: posYBuf } },
          { binding: 4, resource: { buffer: normalsBuf } },
          { binding: 5, resource: { buffer: invMassBuf } },
          { binding: 6, resource: { buffer: targetPosBuf } },
          { binding: 7, resource: { buffer: targetWeightBuf } },
          { binding: 8, resource: { buffer: gradBuf } },
        ]);

        const bgGradTri = pipeGradTri
          ? cachedBindGroup("grad-tri", pipeGradTri, [
              { binding: 0, resource: { buffer: triUniformBuf } },
              { binding: 1, resource: { buffer: positionsBuf } },
              { binding: 2, resource: { buffer: triRowPtrBuf } },
              { binding: 3, resource: { buffer: triIncIdxBuf } },
              { binding: 4, resource: { buffer: triLocalSlotBuf } },
              { binding: 5, resource: { buffer: triVBuf } },
              { binding: 6, resource: { buffer: triDmInvBuf } },
              { binding: 7, resource: { buffer: triAreaBuf } },
              { binding: 8, resource: { buffer: gradBuf } },
            ])
          : null;

        const bgGradHinge = pipeGradHinge
          ? cachedBindGroup("grad-hinge", pipeGradHinge, [
              { binding: 0, resource: { buffer: hingeGradUniformBuf } },
              { binding: 1, resource: { buffer: positionsBuf } },
              { binding: 2, resource: { buffer: hingeRowPtrBuf } },
              { binding: 3, resource: { buffer: hingeIncIdxBuf } },
              { binding: 4, resource: { buffer: hingeLocalSlotBuf } },
              { binding: 5, resource: { buffer: hingeVBuf } },
              { binding: 6, resource: { buffer: hingeWeightBuf } },
              { binding: 7, resource: { buffer: hingeStateBuf } },
              { binding: 8, resource: { buffer: gradBuf } },
            ])
          : null;

        const bgCommitHinge = pipeGradHinge
          ? cachedBindGroup("commit-hinge", pipeGradHinge, [
              { binding: 0, resource: { buffer: hingeCommitUniformBuf } },
              { binding: 1, resource: { buffer: positionsBuf } },
              { binding: 2, resource: { buffer: hingeRowPtrBuf } },
              { binding: 3, resource: { buffer: hingeIncIdxBuf } },
              { binding: 4, resource: { buffer: hingeLocalSlotBuf } },
              { binding: 5, resource: { buffer: hingeVBuf } },
              { binding: 6, resource: { buffer: hingeWeightBuf } },
              { binding: 7, resource: { buffer: hingeStateBuf } },
              { binding: 8, resource: { buffer: gradBuf } },
            ])
          : null;

        const bgGradTet = pipeGradTet
          ? cachedBindGroup("grad-tet", pipeGradTet, [
              { binding: 0, resource: { buffer: tetUniformBuf } },
              { binding: 1, resource: { buffer: positionsBuf } },
              { binding: 2, resource: { buffer: tetRowPtrBuf } },
              { binding: 3, resource: { buffer: tetIncIdxBuf } },
              { binding: 4, resource: { buffer: tetLocalSlotBuf } },
              { binding: 5, resource: { buffer: tetVBuf } },
              { binding: 6, resource: { buffer: tetDmInvBuf } },
              { binding: 7, resource: { buffer: tetVolBuf } },
              { binding: 8, resource: { buffer: gradBuf } },
            ])
          : null;

        const bgContact = cachedBindGroup("contact", pipeGradContact, [
          { binding: 0, resource: { buffer: contactUniformBuf } },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: posPrevBuf } },
          { binding: 3, resource: { buffer: collidersBuf } },
          { binding: 4, resource: { buffer: gradBuf } },
        ]);

        const warmStartBindings = pipeContactWarmStart ? [
          { binding: 0, resource: { buffer: datUniformBuf } },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: posPrevBuf } },
          { binding: 3, resource: { buffer: invMassBuf } },
          { binding: 4, resource: { buffer: collidersBuf } },
          { binding: 5, resource: { buffer: posAnchorBuf } },
          { binding: 6, resource: { buffer: colliderMotionBuf } },
        ] : null;
        const bgWarmStart = warmStartBindings ? cachedBindGroup("contact-warm-start", pipeContactWarmStart, warmStartBindings) : null;
        const bgSweptContact = pipeSweptContact && warmStartBindings
          ? cachedBindGroup("contact-swept-warm-start", pipeSweptContact, warmStartBindings)
          : null;
        const bgDAT = cachedBindGroup(pipeContactWarmStart ? "dat-warm-anchor" : "dat", pipeDAT, [
          { binding: 0, resource: { buffer: datUniformBuf } },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: datAnchor } },
          { binding: 3, resource: { buffer: dxPredBuf } },
          { binding: 4, resource: { buffer: gradBuf } },
          { binding: 5, resource: { buffer: invMassBuf } },
          { binding: 6, resource: { buffer: collidersBuf } },
          { binding: 7, resource: { buffer: planesBuf } },
          { binding: 8, resource: { buffer: histBuf } },
        ]);

        const bgVelNormal = cachedBindGroup("vel-normal", pipeVelNormal, [
          { binding: 0, resource: { buffer: velNormalUniformBuf } },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: posPrevBuf } },
          { binding: 3, resource: { buffer: triRowPtrBuf } },
          { binding: 4, resource: { buffer: triIncIdxBuf } },
          { binding: 5, resource: { buffer: triVBuf } },
          { binding: 6, resource: { buffer: velBuf } },
          { binding: 7, resource: { buffer: velPrevBuf } },
          { binding: 8, resource: { buffer: normalsBuf } },
        ]);

        const bgStrainWrinkle = cachedBindGroup("strain-wrinkle", pipeStrainWrinkle, [
          { binding: 0, resource: { buffer: strainUniformBuf } },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: restPosBuf } },
          { binding: 3, resource: { buffer: normalsBuf } },
          { binding: 4, resource: { buffer: velBuf } },
          { binding: 5, resource: { buffer: strainTopoBuf } },
          { binding: 6, resource: { buffer: strainAOBuf } },
          { binding: 7, resource: { buffer: uvBuf } },
          { binding: 8, resource: { buffer: tangentsBuf } },
        ]);

        let bgNedoPoolPart: any = null;
        let bgNedoScaleFin: any = null;
        let bgNedoScaleFused: any = null;
        let bgDiagH: any = null;
        let bgV4StatsSingle: any = null;
        let bgV4StatsPart: any = null;
        let bgV4StatsFin: any = null;
        let bgV4Enc: any = null;
        let bgV4Dir: any = null;
        let bgV4ApplyScale: any = null;
        const bgGlobalMean: any[] = [];
        const bgV4Agg: any[] = [];
        let bgGradClothFused: any = null;
        let bgGradTetFused: any = null;
        if (useFusedClothGrad && pipeGradClothFused) {
          bgGradClothFused = cachedBindGroup("grad-cloth-fused", pipeGradClothFused, [
            { binding: 0, resource: { buffer: clothFusedUniformBuf } },
            { binding: 1, resource: { buffer: positionsBuf } },
            { binding: 2, resource: { buffer: posPrevBuf } },
            { binding: 3, resource: { buffer: invMassBuf } },
            { binding: 4, resource: { buffer: clothTopoU32Buf } },
            { binding: 5, resource: { buffer: clothRestF32Buf } },
            { binding: 6, resource: { buffer: hingeStateBuf } },
            { binding: 7, resource: { buffer: collidersBuf } },
            { binding: 8, resource: { buffer: gradBuf } },
          ]);
        }
        if (useFusedTetGrad && pipeGradTetFused) {
          bgGradTetFused = cachedBindGroup("grad-tet-fused", pipeGradTetFused, [
            { binding: 0, resource: { buffer: tetFusedUniformBuf } },
            { binding: 1, resource: { buffer: positionsBuf } },
            { binding: 2, resource: { buffer: posPrevBuf } },
            { binding: 3, resource: { buffer: invMassBuf } },
            { binding: 4, resource: { buffer: tetTopoU32Buf } },
            { binding: 5, resource: { buffer: tetRestF32Buf } },
            { binding: 6, resource: { buffer: collidersBuf } },
            { binding: 7, resource: { buffer: gradBuf } },
          ]);
        }
        if (solverMode === "nedo") {
              if (pipeDiagH) {
                bgDiagH = cachedBindGroup("diag-h", pipeDiagH, [
                  { binding: 0, resource: { buffer: diagHUniformBuf } },
                  { binding: 1, resource: { buffer: positionsBuf } },
                  { binding: 2, resource: { buffer: posPrevBuf } },
                  { binding: 3, resource: { buffer: invMassBuf } },
                  { binding: 4, resource: { buffer: targetWeightBuf } },
                  { binding: 5, resource: { buffer: isCloth ? clothTopoU32Buf : tetTopoU32Buf } },
                  { binding: 6, resource: { buffer: isCloth ? clothRestF32Buf : tetRestF32Buf } },
                  { binding: 7, resource: { buffer: collidersBuf } },
                  { binding: 8, resource: { buffer: diagHBuf } },
                ]);
              }
              if (useV4StatsSingle && pipeV4StatsSingle) {
                bgV4StatsSingle = cachedBindGroup("nedo-v4-stats-single", pipeV4StatsSingle, [
                  { binding: 0, resource: { buffer: nedoUniformBuf } },
                  { binding: 1, resource: { buffer: gradBuf } },
                  { binding: 2, resource: { buffer: diagHBuf } },
                  { binding: 3, resource: { buffer: invMassBuf } },
                  { binding: 4, resource: { buffer: pCurrBuf } },
                  { binding: 5, resource: { buffer: sqrtDiagBuf } },
                  { binding: 6, resource: { buffer: scaleStateBuf } },
                ]);
              } else {
                bgV4StatsPart = cachedBindGroup("nedo-v4-stats-part", pipeV4StatsPart, [
                  { binding: 0, resource: { buffer: nedoUniformBuf } },
                  { binding: 1, resource: { buffer: gradBuf } },
                  { binding: 2, resource: { buffer: diagHBuf } },
                  { binding: 3, resource: { buffer: invMassBuf } },
                  { binding: 4, resource: { buffer: rmsPartialsBuf } },
                  { binding: 5, resource: { buffer: precondStatsBuf } },
                  { binding: 6, resource: { buffer: pCurrBuf } },
                  { binding: 7, resource: { buffer: sqrtDiagBuf } },
                ]);
                bgV4StatsFin = cachedBindGroup("nedo-v4-stats-fin", pipeV4StatsFin, [
                  { binding: 0, resource: { buffer: nedoUniformBuf } },
                  { binding: 1, resource: { buffer: rmsPartialsBuf } },
                  { binding: 2, resource: { buffer: precondStatsBuf } },
                  { binding: 3, resource: { buffer: scaleStateBuf } },
                ]);
              }
              if (pipeV4Enc) {
                bgV4Enc = cachedBindGroup("nedo-v4-encode", pipeV4Enc, [
                  { binding: 0, resource: { buffer: nedoUniformBuf } },
                  { binding: 1, resource: { buffer: gradBuf } },
                  { binding: 2, resource: { buffer: histBuf, offset: 0, size: histSectionBytes } },
                  { binding: 3, resource: { buffer: histBuf, offset: dxHistByteOffset, size: histSectionBytes } },
                  { binding: 4, resource: { buffer: sqrtDiagBuf } },
                  { binding: 5, resource: { buffer: scaleStateBuf } },
                  { binding: 6, resource: { buffer: weightsBuf } },
                  { binding: 7, resource: { buffer: v0Buf } },
                ]);
              }
            for (let l = 0; l < NEDO_V4_AGG_LAYERS; l++) {
              const inBuf = (l & 1) === 0 ? v0Buf : v1Buf;
              const outBuf = (l & 1) === 0 ? v1Buf : v0Buf;
              const dirKey = (l & 1) === 0 ? "01" : "10";
              const layerUni = nedoLayerUniformBufs[l];
              if (activeWeights.config.global_context && pipeNedoGlobalMean) {
                bgGlobalMean[l] = cachedBindGroup("nedo-global-mean-l" + l + "-" + dirKey, pipeNedoGlobalMean, [
                  { binding: 0, resource: { buffer: layerUni } },
                  { binding: 1, resource: { buffer: inBuf } },
                  { binding: 2, resource: { buffer: globalMeanBuf } },
                ]);
              }
              if (pipeNedoV4Agg) {
                bgV4Agg[l] = cachedBindGroup("nedo-v4-agg-l" + l + "-" + dirKey, pipeNedoV4Agg, [
                  { binding: 0, resource: { buffer: layerUni } },
                  { binding: 1, resource: { buffer: inBuf } },
                  { binding: 2, resource: { buffer: csrRowPtrBuf } },
                  { binding: 3, resource: { buffer: csrColIdxBuf } },
                  { binding: 4, resource: { buffer: weightsBuf } },
                  { binding: 5, resource: { buffer: globalMeanBuf } },
                  { binding: 6, resource: { buffer: sqrtDiagBuf } },
                  { binding: 7, resource: { buffer: outBuf } },
                ]);
              }
            }
            if (pipeNedoV4Dir) {
              bgV4Dir = cachedBindGroup("nedo-v4-dir-v0", pipeNedoV4Dir, [
                { binding: 0, resource: { buffer: nedoUniformBuf } },
                { binding: 1, resource: { buffer: v0Buf } },
                { binding: 2, resource: { buffer: weightsBuf } },
                { binding: 3, resource: { buffer: dirOutBuf } },
              ]);
            }
            if (useFusedNedoScale && pipeNedoScaleFused) {
              bgNedoScaleFused = cachedBindGroup("nedo-scale-fused-v0", pipeNedoScaleFused, [
                { binding: 0, resource: { buffer: nedoUniformBuf } },
                { binding: 1, resource: { buffer: v0Buf } },
                { binding: 2, resource: { buffer: weightsBuf } },
                { binding: 3, resource: { buffer: scaleStateBuf } },
              ]);
            } else {
              bgNedoPoolPart = cachedBindGroup("nedo-pool-part-v0", pipeNedoPoolPart, [
                { binding: 0, resource: { buffer: nedoUniformBuf } },
                { binding: 1, resource: { buffer: v0Buf } },
                { binding: 2, resource: { buffer: poolPartialsBuf } },
              ]);
              bgNedoScaleFin = cachedBindGroup("nedo-scale-fin", pipeNedoScaleFin, [
                { binding: 0, resource: { buffer: nedoUniformBuf } },
                { binding: 1, resource: { buffer: poolPartialsBuf } },
                { binding: 2, resource: { buffer: weightsBuf } },
                { binding: 3, resource: { buffer: scaleStateBuf } },
              ]);
            }
            if (pipeNedoV4ApplyScale) {
              bgV4ApplyScale = cachedBindGroup("nedo-v4-apply-scale", pipeNedoV4ApplyScale, [
                { binding: 0, resource: { buffer: nedoUniformBuf } },
                { binding: 1, resource: { buffer: dirOutBuf } },
                { binding: 2, resource: { buffer: scaleStateBuf } },
                { binding: 3, resource: { buffer: pCurrBuf } },
                { binding: 4, resource: { buffer: invMassBuf } },
                { binding: 5, resource: { buffer: dxPredBuf } },
              ]);
            }
        }

        const wgVerts = Math.ceil(numVerts / DEFAULT_WORKGROUP_SIZE);
        const wgPerVertX = Math.min(numVerts, 65535);
        const wgPerVertY = Math.ceil(numVerts / 65535);
        const latentDimNow = activeWeights.config.latent_dim;
        dispatches = [];

        const enqueue = (label: string, pipe: any, bg: any, gx: number, gy = 1, gz = 1) => {
          dispatches!.push({ label, pipe, bg, gx, gy, gz });
        };

        for (let s = 0; s < substeps; s++) {
          enqueue("inertial-" + s, pipeInertial, bgInertial, wgVerts);
          if (s === 0 && bgSweptContact) {
            enqueue("contact-swept-warm-start", pipeSweptContact, bgSweptContact, wgVerts);
          } else if (bgWarmStart) {
            enqueue("contact-warm-start-" + s, pipeContactWarmStart, bgWarmStart, wgVerts);
          }

          for (let k = 0; k < iterations; k++) {
            const tag = s + "-" + k;
            enqueue("grad-inertial-" + tag, pipeGradInertial, bgGradInertial, wgVerts);
            if (useFusedClothGrad && pipeGradClothFused && bgGradClothFused) {
              enqueue("grad-cloth-fused-" + tag, pipeGradClothFused, bgGradClothFused, wgVerts);
            } else if (useFusedTetGrad && pipeGradTetFused && bgGradTetFused) {
              enqueue("grad-tet-fused-" + tag, pipeGradTetFused, bgGradTetFused, wgVerts);
            } else {
              if (pipeGradTri && bgGradTri) {
                enqueue("grad-tri-" + tag, pipeGradTri, bgGradTri, wgVerts);
              }
              if (pipeGradHinge && bgGradHinge) {
                enqueue("grad-hinge-" + tag, pipeGradHinge, bgGradHinge, wgVerts);
              }
              if (pipeGradTet && bgGradTet) {
                enqueue("grad-tet-" + tag, pipeGradTet, bgGradTet, wgVerts);
              }
              if (colliderCount > 0) {
                enqueue("grad-contact-" + tag, pipeGradContact, bgContact, wgVerts);
              }
            }

            if (solverMode === "nedo") {
                  if (pipeDiagH && bgDiagH) {
                    enqueue("diag-h-" + tag, pipeDiagH, bgDiagH, wgVerts);
                  }
                  if (useV4StatsSingle && pipeV4StatsSingle && bgV4StatsSingle) {
                    enqueue("nedo-v4-stats-single-" + tag, pipeV4StatsSingle, bgV4StatsSingle, 1);
                  } else {
                    enqueue("nedo-v4-stats-part-" + tag, pipeV4StatsPart, bgV4StatsPart, rmsNumGroups);
                    enqueue("nedo-v4-stats-fin-" + tag, pipeV4StatsFin, bgV4StatsFin, 1);
                  }
                  enqueue("nedo-v4-encode-" + tag, pipeV4Enc, bgV4Enc, wgPerVertX, wgPerVertY, 1);
                for (let l = 0; l < NEDO_V4_AGG_LAYERS; l++) {
                  if (bgGlobalMean[l]) {
                    enqueue("nedo-global-mean-l" + l + "-" + tag, pipeNedoGlobalMean, bgGlobalMean[l], 1);
                  }
                  enqueue("nedo-v4-agg-l" + l + "-" + tag, pipeNedoV4Agg, bgV4Agg[l], wgPerVertX, wgPerVertY, 1);
                }
                enqueue("nedo-v4-dir-" + tag, pipeNedoV4Dir, bgV4Dir, wgPerVertX, wgPerVertY, 1);
                if (useFusedNedoScale && pipeNedoScaleFused && bgNedoScaleFused) {
                  enqueue("nedo-scale-fused-" + tag, pipeNedoScaleFused, bgNedoScaleFused, 1);
                } else {
                  enqueue("nedo-pool-part-" + tag, pipeNedoPoolPart, bgNedoPoolPart, poolNumGroups, latentDimNow, 1);
                  enqueue("nedo-scale-fin-" + tag, pipeNedoScaleFin, bgNedoScaleFin, 1);
                }
                enqueue("nedo-v4-apply-scale-" + tag, pipeNedoV4ApplyScale, bgV4ApplyScale, wgVerts);
            }

            enqueue("dat-update-" + tag, pipeDAT, bgDAT, wgVerts);
          }

          if (clothContact && pipeClothRefit && pipeClothGather && pipeClothApply) {
            const entries = [
              clothContact.uniform, positionsBuf, posPrevBuf, invMassBuf,
              clothContact.topology, clothContact.bounds, clothContact.correction,
            ].map((buffer, binding) => ({ binding, resource: { buffer } }));
            const refit = cachedBindGroup("cloth-contact-refit", pipeClothRefit, [entries[0], entries[1], entries[2], entries[4], entries[5]]);
            const gather = cachedBindGroup("cloth-contact-gather", pipeClothGather, entries);
            const apply = cachedBindGroup("cloth-contact-apply", pipeClothApply, [
              entries[0], entries[1], entries[6],
              { binding: 7, resource: { buffer: datUniformBuf } },
              { binding: 8, resource: { buffer: collidersBuf } },
            ]);
            for (let pass = 0; pass < 4; pass++) {
              const suffix = s + "-" + pass;
              enqueue("cloth-contact-refit-" + suffix, pipeClothRefit, refit, Math.ceil(clothContact.nodes / 64));
              enqueue("cloth-contact-gather-" + suffix, pipeClothGather, gather, Math.ceil(meshData.numTris / 64));
              enqueue("cloth-contact-apply-" + suffix, pipeClothApply, apply, wgVerts);
            }
          }
          if (pipeGradHinge && bgCommitHinge) {
            enqueue("commit-hinge-" + s, pipeGradHinge, bgCommitHinge, wgVerts);
          }
          enqueue("vel-normal-" + s, pipeVelNormal, bgVelNormal, wgVerts);
        }

        // Compute per-vertex strain micro-wrinkles, crease micro-AO, and speed once per frame.
        // Skipped on intermediate ticks (finalTick === false): render-only output.
        if (finalTick) {
          enqueue("strain-wrinkle", pipeStrainWrinkle, bgStrainWrinkle, wgVerts);
        }
        if (cacheSlot >= 0) {
          cachedDispatchKeys[cacheSlot] = {
            substeps,
            iterations,
            solverMode,
            arch: activeWeights.config.arch,
            latentDim: activeWeights.config.latent_dim,
            flags: dispatchFlags,
          };
          cachedDispatchPlans[cacheSlot] = dispatches;
        }
      }

      motionPending = false;
      lastDispatchesEncoded = dispatches.length;
      const inlineTiming = Boolean(frameInput.inlineTiming ?? frameInput.host?.inlineTiming ?? host?.inlineTiming);
      const hasTS = supportsTimestampQuery(device);
      inlineTimingGuarded = inlineTiming || hasTS;

      // Single-compute-pass hyper-fast batching (supports per-system OR host-shared compute pass).
      if (batchComputePass) {
        chunkCount = 1;
        lastPassesEncoded = 1;
        if (!frameInput.skipSubstepCopy && encoder && typeof encoder.copyBufferToBuffer === "function") {
          encoder.copyBufferToBuffer(positionsBuf, 0, prevPositionsBuf, 0, vertVecBytes);
        }
        const cp = frameInput.sharedComputePass || encoder.beginComputePass(makePassDesc(prefix + "batched-step", !inlineTiming, frameInput.timestampWrites));
        const setPipeline = cp.setPipeline;
        const setBindGroup = cp.setBindGroup;
        const dispatchWorkgroups = cp.dispatchWorkgroups;
        let lastPipe: any = null;
        for (let i = 0; i < dispatches.length; i++) {
          const d = dispatches[i];
          if (d.pipe !== lastPipe) {
            setPipeline.call(cp, d.pipe);
            lastPipe = d.pipe;
          }
          setBindGroup.call(cp, 0, d.bg);
          dispatchWorkgroups.call(cp, d.gx, d.gy, d.gz);
        }
        if (!frameInput.sharedComputePass) {
          cp.end();
        }
        return true;
      }

      lastPassesEncoded = dispatches.length;

      // Metal command-buffer safety: split > maxPassesPerCB (< 64) compute passes
      // across chunked command buffers submitted independently with NO timestampWrites.
      if (dispatches.length > maxPassesPerCB) {
        chunkCount = Math.ceil(dispatches.length / maxPassesPerCB);
        for (let c = 0; c < chunkCount; c++) {
          const start = c * maxPassesPerCB;
          const end = Math.min(dispatches.length, start + maxPassesPerCB);
          const chunkEncoder = device.createCommandEncoder({ label: prefix + "chunk-" + c });
          if (c === 0 && substeps > 1 && typeof chunkEncoder.copyBufferToBuffer === "function") {
            chunkEncoder.copyBufferToBuffer(positionsBuf, 0, prevPositionsBuf, 0, vertVecBytes);
          }
          for (let i = start; i < end; i++) {
            const d = dispatches[i];
            const cp = chunkEncoder.beginComputePass(makePassDesc(prefix + d.label, false, frameInput.timestampWrites));
            cp.setPipeline(d.pipe);
            cp.setBindGroup(0, d.bg);
            cp.dispatchWorkgroups(d.gx, d.gy, d.gz);
            cp.end();
          }
          device.queue.submit([chunkEncoder.finish()]);
          submittedCommandBuffers++;
        }
      } else {
        chunkCount = 1;
        if (substeps > 1 && typeof encoder.copyBufferToBuffer === "function") {
          encoder.copyBufferToBuffer(positionsBuf, 0, prevPositionsBuf, 0, vertVecBytes);
        }
        for (let i = 0; i < dispatches.length; i++) {
          const d = dispatches[i];
          const cp = encoder.beginComputePass(makePassDesc(prefix + d.label, !inlineTiming, frameInput.timestampWrites));
          cp.setPipeline(d.pipe);
          cp.setBindGroup(0, d.bg);
          cp.dispatchWorkgroups(d.gx, d.gy, d.gz);
          cp.end();
        }
      }

      return true;
    }

    function copyPrevPositions(encoder: any): boolean {
      if (disposed || !encoder || typeof encoder.copyBufferToBuffer !== "function") {
        return false;
      }
      encoder.copyBufferToBuffer(positionsBuf, 0, prevPositionsBuf, 0, vertVecBytes);
      return true;
    }

    function prepareVelocityState(
      depthFormatIn: string,
      hasDepth: boolean,
      opts?: DeformableVelocityOptions,
    ): { resolvedPipe: any; bg: any } | null {
      const colorFormat = (opts && opts.format) || "rgba16float";
      const depthWriteEnabled = Boolean(opts && opts.depthWriteEnabled);
      const depthCompare = (opts && opts.depthCompare) || "less-equal";
      const cullMode = (opts && opts.cullMode) || "none";
      const pipeKey = colorFormat + "|" + (hasDepth ? depthFormatIn + "|" + (depthWriteEnabled ? "w" : "r") + "|" + depthCompare : "nodepth") + "|" + cullMode;

      let velPipe = velRenderPipelines.get(pipeKey);
      if (!velPipe) {
        if (!velShaderModule) {
          velShaderModule = device.createShaderModule({ label: prefix + "vel-render-mod", code: WGSL_DEFORMABLE_VELOCITY_RENDER });
        }
        const desc: any = {
          label: prefix + "vel-render-pipe",
          layout: "auto",
          vertex: {
            module: velShaderModule,
            entryPoint: "vs_deformable_velocity",
            buffers: [
              { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
              { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: "float32x3" }] },
              { arrayStride: 16, attributes: [{ shaderLocation: 2, offset: 0, format: "float32x4" }] },
            ],
          },
          fragment: {
            module: velShaderModule,
            entryPoint: "fs_deformable_velocity",
            targets: [{ format: colorFormat }],
          },
          primitive: { topology: "triangle-list", cullMode },
        };
        if (hasDepth) {
          desc.depthStencil = {
            format: depthFormatIn,
            depthWriteEnabled,
            depthCompare,
          };
        }
        velPipe = host && typeof host.create === "function" ? host.create(device, "render", desc) : device.createRenderPipeline(desc);
        velRenderPipelines.set(pipeKey, velPipe);
      }

      const resolvedPipe = resolvePipeline(host, velPipe);
      if (!resolvedPipe) return null;

      let bg = velRenderBGs.get(pipeKey);
      if (!bg) {
        const layout = resolvedPipe.getBindGroupLayout ? resolvedPipe.getBindGroupLayout(0) : undefined;
        bg = device.createBindGroup({
          label: prefix + "vel-render-bg",
          layout,
          entries: [{ binding: 0, resource: { buffer: velRenderUniformBuf } }],
        });
        velRenderBGs.set(pipeKey, bg);
      }
      return { resolvedPipe, bg };
    }

    function drawVelocity(
      pass: any,
      viewProj: Float32Array | ArrayLike<number>,
      prevViewProj?: Float32Array | ArrayLike<number> | null,
      opts?: DeformableVelocityOptions,
    ): boolean {
      if (disposed || !pass || !viewProj || !hasSurfaceTris) return false;
      if (typeof device.createRenderPipeline !== "function") return false;
      const hasDepth = opts?.hasDepth !== undefined ? Boolean(opts.hasDepth) : true;
      const depthFormat = (opts && opts.depthFormat) || "depth24plus";
      const state = prepareVelocityState(depthFormat, hasDepth, opts);
      if (!state) return false;
      const prevMat = prevViewProj || viewProj;
      for (let i = 0; i < 16; i++) {
        uVelRenderF32[i] = Number(viewProj[i]) || 0;
        uVelRenderF32[16 + i] = Number(prevMat[i]) || 0;
      }
      const jitter = (opts && opts.jitter) || [0, 0];
      const prevJitter = (opts && opts.prevJitter) || [0, 0];
      uVelRenderF32[32] = jitter[0] || 0;
      uVelRenderF32[33] = jitter[1] || 0;
      uVelRenderF32[34] = prevJitter[0] || 0;
      uVelRenderF32[35] = prevJitter[1] || 0;
      uVelRenderF32[36] = clampNum(opts?.speedWeight, 0.35, 0.0, 100.0);
      uVelRenderF32[37] = clampNum(opts?.compressionWeight, 0.65, 0.0, 100.0);
      uVelRenderF32[38] = opts && opts.encoding === "clipW" ? 1.0 : 0.0;
      uVelRenderF32[39] = clampNum(opts?.minReactive, 0.01, 0.0, 1.0);
      device.queue.writeBuffer(velRenderUniformBuf, 0, uVelRenderArr);
      pass.setPipeline(state.resolvedPipe);
      pass.setBindGroup(0, state.bg);
      pass.setVertexBuffer(0, positionsBuf);
      pass.setVertexBuffer(1, prevPositionsBuf);
      pass.setVertexBuffer(2, strainAOBuf);
      pass.setIndexBuffer(triVBuf, "uint32");
      pass.drawIndexed(meshData.numTris * 3);
      return true;
    }

    function renderVelocity(
      encoder: any,
      targetView: any,
      depthView: any,
      viewProj: Float32Array | ArrayLike<number>,
      prevViewProj?: Float32Array | ArrayLike<number> | null,
      opts?: DeformableVelocityOptions,
    ): boolean {
      if (disposed || !encoder || !targetView || !viewProj || !hasSurfaceTris) return false;
      if (typeof device.createRenderPipeline !== "function") return false;
      const hasDepth = Boolean(depthView);
      const depthFormat = (opts && opts.depthFormat) || "depth24plus";
      if (!prepareVelocityState(depthFormat, hasDepth, opts)) return false;

      const loadOp = (opts && opts.loadOp) || (opts && opts.clear === false ? "load" : "clear");
      const inlineTiming = Boolean(opts?.inlineTiming ?? host?.inlineTiming);
      const passDesc: any = {
        label: prefix + "velocity-pass",
        colorAttachments: [
          {
            view: targetView,
            loadOp,
            storeOp: "store",
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      };
      if (hasDepth) {
        passDesc.depthStencilAttachment = {
          view: depthView,
          depthLoadOp: (opts && opts.depthLoadOp) || "load",
          depthStoreOp: (opts && opts.depthStoreOp) || "store",
          depthClearValue: 1.0,
        };
      }
      if (opts && opts.timestampWrites && !inlineTiming) {
        passDesc.timestampWrites = opts.timestampWrites;
      }

      const pass = encoder.beginRenderPass(passDesc);
      drawVelocity(pass, viewProj, prevViewProj, Object.assign({}, opts, { hasDepth }));
      pass.end();
      return true;
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      bgCache.clear();
      uniformShadow.clear();
      velRenderPipelines.clear();
      velRenderBGs.clear();
      velShaderModule = null;
      owned.forEach((buf) => {
        if (buf && typeof buf.destroy === "function") buf.destroy();
      });
      owned.clear();
    }

    return {
      step,
      copyPrevPositions,
      renderVelocity,
      drawVelocity,
      setIterations,
      applyQualityTier,
      setSolverMode,
      setCollisionMode,
      setColliders,
      resetWeights: () => { loadWeights(buildDefaultNeDOWeights(options.latentDim ?? 32)); },
      loadWeights,
      buffers: () => buffersView,
      stats: (): DeformableStats => ({
        numVerts,
        kind,
        substeps,
        iterations,
        solverMode,
        collisionMode,
        modelArch: activeWeights.config.arch,
        latentDim: activeWeights.config.latent_dim,
        weightBytes: activeWeights.byteLength,
        colliderCount,
        lastPassesEncoded,
        lastDispatchesEncoded,
        chunkCount,
        submittedCommandBuffers,
        inlineTimingGuarded,
        disposed,
      }),
      dispose,
    };
  }

  window.__gosx_scene3d_deformable_api = {
    METAL_MAX_COMPUTE_PASSES_PER_CB,
    COLLIDER_RECORD_BYTES,
    NEDO_UNIFORM_BYTES,
    WGSL_STRAIN_WRINKLE,
    WGSL_GRAD_INERTIAL_EXTERNAL,
    WGSL_GRAD_TET_INTERNAL_CONTACT,
    WGSL_DEFORMABLE_VELOCITY_RENDER,
    WGSL_DIAG_H_CLOTH,
    WGSL_DIAG_H_TET,
    WGSL_NEDO_V4_SHADERS: {
      WGSL_INERTIAL_PREDICT,
      WGSL_DIAG_H_CLOTH,
      WGSL_DIAG_H_TET,
      WGSL_NEDO_V4_STATS_PART,
      WGSL_NEDO_V4_STATS_FINALIZE,
      WGSL_NEDO_V4_STATS_SINGLE,
      WGSL_NEDO_V4_ENCODE_MLP,
      WGSL_NEDO_GLOBAL_MEAN,
      WGSL_NEDO_V4_CSR_AGG_FFN,
      WGSL_NEDO_V4_DIR_HEAD,
      WGSL_NEDO_SCALE_POOL_PART,
      WGSL_NEDO_SCALE_FINALIZE,
      WGSL_NEDO_SCALE_FUSED,
      WGSL_NEDO_V4_APPLY_SCALE,
      WGSL_DAT_TRUNCATE_AND_UPDATE,
    },
    parseNeDOMLL,
    buildDefaultNeDOWeights,
    buildClothMeshData,
    buildTetMeshData,
    getPipelineCacheStats,
    createDeformableSystem,
  };
})();
