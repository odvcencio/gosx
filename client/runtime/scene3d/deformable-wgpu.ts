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

  const METAL_MAX_COMPUTE_PASSES_PER_CB = 48;
  const COLLIDER_RECORD_BYTES = 48;
  const NEDO_UNIFORM_BYTES = 144;
  const NEDO_RMS_MAX_WORKGROUPS = 256;
  const NEDO_POOL_MAX_WORKGROUPS = 64;
  const DEFAULT_WORKGROUP_SIZE = 64;

  const DEFAULT_TIER_ITERATIONS: Record<string, number> = {
    ultra: 6,
    high: 4,
    medium: 2,
    low: 1,
    minimal: 1,
  };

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
    const invMassBuf = makeBuffer("inv-mass", vertScalarBytes, STORAGE_RW, meshData.invMass);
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
    const targetWeightBuf = makeBuffer("target-weight", vertScalarBytes, STORAGE_RW);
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
    let weightsBuf = makeBuffer("nedo-weights", activeWeights.packedWeights.byteLength, STORAGE_RW, deferSyntheticWeights ? undefined : activeWeights.packedWeights);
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
    const cachedDispatchKeys: string[] = ["", "", ""];
    const cachedDispatchPlans: (DispatchPlan | null)[] = [null, null, null];

    function invalidateBindGroupsWithPrefix(pfx: string): void {
      bgCache.forEach((_, k) => {
        if (k.startsWith(pfx)) bgCache.delete(k);
      });
      for (let i = 0; i < 3; i++) {
        cachedDispatchKeys[i] = "";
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
        weightsBuf = makeBuffer("nedo-weights", parsed.packedWeights.byteLength, STORAGE_RW, parsed.packedWeights);
        invalidateBindGroupsWithPrefix("nedo-");
      } else {
        device.queue.writeBuffer(weightsBuf, 0, parsed.packedWeights);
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
        device.queue.writeBuffer(weightsBuf, 0, activeWeights.packedWeights);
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
      const dispatchKey = [
        tickIndex,
        substeps,
        iterations,
        solverMode,
        activeWeights.config.arch,
        activeWeights.config.latent_dim,
        useFusedClothGrad ? 1 : 0,
        useFusedTetGrad ? 1 : 0,
        useV4StatsSingle ? 1 : 0,
        useFusedNedoScale ? 1 : 0,
        colliderCount > 0 ? 1 : 0,
        pipeSweptContact ? 1 : 0,
        finalTick ? 1 : 0,
      ].join("|");

      let dispatches = cacheSlot >= 0 && cachedDispatchKeys[cacheSlot] === dispatchKey ? cachedDispatchPlans[cacheSlot] : null;
      if (!dispatches) {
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
          cachedDispatchKeys[cacheSlot] = dispatchKey;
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
        let lastPipe: any = null;
        for (let i = 0; i < dispatches.length; i++) {
          const d = dispatches[i];
          if (d.pipe !== lastPipe) {
            cp.setPipeline(d.pipe);
            lastPipe = d.pipe;
          }
          cp.setBindGroup(0, d.bg);
          cp.dispatchWorkgroups(d.gx, d.gy, d.gz);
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
