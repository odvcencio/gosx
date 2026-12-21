// WebGPU runtime DAG RenderGraph compiler, aliased resource pool, and pass executor.
// Exposed via window.__gosx_scene3d_rendergraph_wgpu_api.

interface RenderGraphTargetSpec {
  name: string;
  kind?: string;
  format: string;
  dimension?: string;
  lifetime?: string; externalAccess?: string; aliasGroup?: string; // imported ownership: "read-only" | "writable" | "readwrite" (unspecified: legacy)
  width?: number;
  height?: number;
  depthOrArrayLayers?: number;
  scale?: number;
  sampleCount?: number;
  mipLevelCount?: number;
  usage?: string[];
  clearColor?: number[];
  clearDepth?: number;
}

interface RenderGraphEdgeSpec {
  target: string;
  access: string;
  stage?: string;
  loadOp?: string;
  storeOp?: string;
  mipLevel?: number;
  arrayLayer?: number;
}

interface RenderGraphPassSpec {
  name: string;
  kind?: string;
  edges?: RenderGraphEdgeSpec[];
  dependsOn?: string[];
  sideEffect?: boolean;
  workgroupSize?: number[];
  dispatch?: number[];
  label?: string;
  params?: Record<string, number>;
  timestampWrites?: unknown;
}

interface RenderGraphInput {
  targets?: RenderGraphTargetSpec[] | Record<string, RenderGraphTargetSpec>;
  passes?: RenderGraphPassSpec[];
  outputs?: string[];
  orderedPasses?: CompiledGraphPass[];
  prunedPasses?: string[];
  lifetimes?: RenderGraphLifetime[];
  aliasedSlots?: RenderGraphAliasedSlot[];
  viewportWidth?: number;
  viewportHeight?: number;
  unaliasedBytes?: number;
  aliasedBytes?: number;
  memorySavedBytes?: number;
}

interface NormalizedTargetDesc {
  name: string;
  kind: string;
  format: string;
  dimension: string;
  lifetime: string; externalAccess: string; aliasGroup: string;
  width: number;
  height: number;
  depthOrArrayLayers: number;
  scale: number;
  sampleCount: number;
  mipLevelCount: number;
  usage: string[];
  clearColor?: number[];
  clearDepth?: number;
}

interface CompiledGraphPass {
  index: number;
  pass: RenderGraphPassSpec;
  dependsOn?: string[];
  releaseAfter?: string[];
}

interface RenderGraphLifetime {
  name: string;
  lifetime: string;
  firstPass: number;
  lastPass: number;
  aliasedSlot: number;
}

interface RenderGraphAliasedSlot {
  slotIndex: number;
  aliasKey: string;
  kind: string;
  format: string;
  dimension: string;
  width: number;
  height: number;
  depthOrArrayLayers: number;
  sampleCount: number;
  mipLevelCount: number;
  usage: string[];
  estimatedBytes: number;
  firstPass: number;
  lastPass: number;
  resources: string[];
}

interface CompiledRenderGraphPlan {
  viewportWidth: number;
  viewportHeight: number;
  orderedPasses: CompiledGraphPass[];
  prunedPasses: string[];
  targets: Record<string, NormalizedTargetDesc>;
  lifetimes: RenderGraphLifetime[];
  aliasedSlots: RenderGraphAliasedSlot[];
  unaliasedBytes: number;
  aliasedBytes: number;
  memorySavedBytes: number;
  peakBytesWithoutAliasing: number;
  peakBytesWithAliasing: number;
  savedBytes: number;
  telemetry: RenderGraphTelemetry;
  rawSpec?: RenderGraphInput;
}

interface RenderGraphTelemetry {
  passCount: number;
  culledPassCount: number;
  resourceCount: number;
  logicalBytes: number;
  allocatedBytes: number;
  aliasedBytesSaved: number;
  peakBytesWithoutAliasing: number;
  peakBytesWithAliasing: number;
  savedBytes: number;
  allocationCount: number;
}

interface ExternalTargetBinding {
  texture?: unknown;
  view: unknown;
}

interface RenderGraphHostOptions {
  inlineTiming?: boolean;
}

interface RenderGraphExecutorOptions {
  host?: RenderGraphHostOptions;
  labelPrefix?: string;
}

interface RenderGraphPassContext {
  device: any;
  encoder: any;
  passEncoder: any;
  pass: RenderGraphPassSpec;
  passIndex: number;
  inlineTiming: boolean;
  getView: (name: string) => any;
  getTexture: (name: string) => any;
}

interface RenderGraphBundleSpec {
  pipeline: object;
  layout: object;
  revision: string | number;
  encode: RenderGraphPassHandler;
}

type RenderGraphPassHandler = (ctx: RenderGraphPassContext) => void;

interface RenderGraphFrameContext {
  host?: RenderGraphHostOptions;
  external?: Record<string, ExternalTargetBinding>;
  handlers?: Record<string, RenderGraphPassHandler>;
  bundleHandlers?: Record<string, RenderGraphBundleSpec>;
  skipPasses?: Record<string, boolean>;
  timestampWrites?: Record<string, unknown>;
}

interface RenderGraphExecutionReport {
  executedPasses: string[];
  skippedPasses: string[];
  passCount: number;
  telemetry: RenderGraphTelemetry;
}

interface RenderGraphSlotStats {
  slotCount: number;
  textureCount: number;
  aliasedBytes: number;
  unaliasedBytes: number;
  savedBytes: number;
}

interface RenderGraphExecutor {
  plan: () => CompiledRenderGraphPlan;
  setExternal: (name: string, binding: ExternalTargetBinding | null) => void;
  getView: (name: string) => any;
  getTexture: (name: string) => any;
  getSlotStats: () => RenderGraphSlotStats;
  resize: (width: number, height: number) => void;
  execute: (encoder: any, frameCtx?: RenderGraphFrameContext) => RenderGraphExecutionReport;
  dispose: () => void;
  isDisposed: () => boolean;
}

function rgOwnValue(record: any, key: string): any {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

// GPUTextureUsage flags are also needed during offline planning.
const rgFlags: Record<string, number> = {
  "copy-src": 1, "copy-dst": 2, "texture-binding": 4, "storage-binding": 8, "render-attachment": 16,
};

function rgUsageMask(usages: string[]): number {
  return usages.reduce((mask, name) => mask | (rgFlags[name] || 0), 0);
}

// Snapshot both identities. A handler may change an override for the next
// frame, but this draw must keep the view and texture that passed preflight.
function rgImport(binding: ExternalTargetBinding): ExternalTargetBinding {
  if (!binding?.view) throw new Error("missing external view");
  const { view, texture } = binding, parent = (view as any).texture;
  if (parent && texture && parent !== texture) throw new Error("external texture mismatch");
  return { view, texture: texture ?? parent };
}
(function () {
  const DEPTH_FORMATS: Record<string, boolean> = {
    "depth24plus": true,
    "depth24plus-stencil8": true,
    "depth32float": true,
    "depth32float-stencil8": true,
  };

  // Most formats occupy four bytes. Only the exceptions need entries.
  const BPP_BY_FORMAT: Record<string, number> = {
    r8unorm: 1, r16float: 2, rgba16float: 8, "depth32float-stencil8": 8, rgba32float: 16,
  };

  function rgResolveDims(t: NormalizedTargetDesc, vw: number, vh: number): [number, number, number] {
    const size = (pixels: number, fixed: number) => Math.max(1, t.scale > 0 ? Math.round(pixels * t.scale) : fixed);
    return [size(vw, t.width), size(vh, t.height), Math.max(1, t.depthOrArrayLayers)];
  }

  function rgEstimateBytes(t: NormalizedTargetDesc, vw: number, vh: number): number {
    let [mw, mh, md] = rgResolveDims(t, vw, vh);
    const bpp = BPP_BY_FORMAT[t.format] || 4;
    let total = 0;
    for (let m = 0; m < t.mipLevelCount; m++) {
      total += mw * mh * md * bpp * t.sampleCount;
      if (mw > 1) mw >>= 1;
      if (mh > 1) mh >>= 1;
      if (t.dimension === "3d" && md > 1) md >>= 1;
    }
    return total;
  }

  function rgNormalizeTarget(raw: RenderGraphTargetSpec): NormalizedTargetDesc {
    const name = String(raw?.name || "").trim();
    if (!name) throw new Error("target name must not be empty");
    const format = String(raw.format || "rgba16float");
    const isDepth = !!DEPTH_FORMATS[format];
    const dim = raw.dimension || (raw.kind === "volume3d" ? "3d" : "2d");
    const kind = raw.kind || (isDepth ? "depth" : dim === "3d" ? "volume3d" : "color");
    if (kind === "depth" && !isDepth) throw new Error("depth target " + name + " cannot use " + format);
    if (kind !== "depth" && isDepth) throw new Error("" + kind + " target " + name + " cannot use depth format " + format);
    const sampleCount = raw.sampleCount ? raw.sampleCount | 0 : 1;
    const mipLevelCount = raw.mipLevelCount ? raw.mipLevelCount | 0 : 1;
    if (sampleCount !== 1 && sampleCount !== 4) throw new Error("invalid sampleCount on " + name);
    if (sampleCount > 1 && mipLevelCount > 1) throw new Error("MSAA target " + name + " cannot use mipmaps");
    const defaultUsage = raw.lifetime === "external" ? [] : (kind === "storage" || kind === "volume3d")
      ? ["storage-binding", "texture-binding"]
      : ["render-attachment", "texture-binding"];
    const usage = [...new Set(raw.usage?.length ? raw.usage : defaultUsage)].sort();
    const externalAccess = raw.externalAccess || "";
    if (externalAccess && externalAccess !== "read-only" && externalAccess !== "writable" && externalAccess !== "readwrite") throw new Error("invalid externalAccess " + externalAccess + " on " + name);
    return {
      name,
      kind,
      format,
      dimension: dim,
      lifetime: raw.lifetime || "transient", externalAccess, aliasGroup: raw.aliasGroup || "",
      width: raw.width ? raw.width | 0 : 0,
      height: raw.height ? raw.height | 0 : 0,
      depthOrArrayLayers: raw.depthOrArrayLayers ? raw.depthOrArrayLayers | 0 : 1,
      scale: typeof raw.scale === "number" ? raw.scale : (raw.width && raw.height ? 0 : 1),
      sampleCount,
      mipLevelCount,
      usage,
      clearColor: raw.clearColor?.slice(),
      clearDepth: raw.clearDepth,
    };
  }

  function rgAliasKey(t: NormalizedTargetDesc, vw: number, vh: number): string {
    const dims = rgResolveDims(t, vw, vh);
    return [t.dimension, ...dims, t.format, t.sampleCount, t.mipLevelCount, t.usage, t.aliasGroup].join("|");
  }

  function rgBuildDependencies(
    passes: RenderGraphPassSpec[],
    indexByName: Record<string, number>,
    targets: Record<string, NormalizedTargetDesc>
  ): { adj: number[][]; deps: number[][]; writersByTarget: Record<string, number[]> } {
    const n = passes.length;
    const adjSets = passes.map(() => new Set<number>());
    const depSets = passes.map(() => new Set<number>());
    const addEdge = (from: number, to: number): void => {
      if (from === to) return;
      adjSets[from]!.add(to);
      depSets[to]!.add(from);
    };

    const writersByTarget: Record<string, number[]> = Object.create(null);
    const refs: Record<string, { passIdx: number; access: string }[]> = Object.create(null);
    for (let i = 0; i < n; i++) {
      const pass = passes[i]!;
      for (const name of pass.dependsOn || []) {
        const dep = indexByName[name];
        if (dep === undefined) throw new Error("unknown dependency " + name);
        if (dep === i) throw new Error("self cycle on " + name);
        addEdge(dep, i);
      }
      rgValidateTargetAccess(pass, targets);
      for (const { target, access } of pass.edges || []) {
        (refs[target] ||= []).push({ passIdx: i, access });
        if (access !== "read") (writersByTarget[target] ||= []).push(i);
      }
    }
    for (const name of Object.keys(refs)) {
      rgLinkSingleTarget(targets[name]!, refs[name]!, writersByTarget[name] || [], addEdge);
    }
    return {
      adj: adjSets.map((s) => Array.from(s)),
      deps: depSets.map((s) => Array.from(s)),
      writersByTarget,
    };
  }

  function rgLinkSingleTarget(
    desc: NormalizedTargetDesc,
    refs: { passIdx: number; access: string }[],
    writers: number[],
    addEdge: (from: number, to: number) => void
  ): void {
    const pureTransientWrite = writers.length === 1 && desc.lifetime === "transient" &&
      !refs.some((r) => r.passIdx === writers[0] && r.access === "readwrite");
    if (pureTransientWrite) {
      const w = writers[0]!;
      for (const ref of refs) if (ref.access === "read") addEdge(w, ref.passIdx);
      return;
    }
    let lastWriter = -1;
    let readersSinceWrite: number[] = [];
    for (const r of refs) {
      if (lastWriter >= 0 && lastWriter !== r.passIdx) addEdge(lastWriter, r.passIdx);
      if (r.access === "read") {
        readersSinceWrite.push(r.passIdx);
        continue;
      }
      for (const reader of readersSinceWrite) addEdge(reader, r.passIdx);
      lastWriter = r.passIdx;
      readersSinceWrite = [];
    }
  }

  // Sort the entire graph once, including dead passes, so pruning cannot
  // hide a cycle. Every dependency of a live pass is itself live.
  function rgOrder(passes: RenderGraphPassSpec[], adj: number[][], deps: number[][]) {
    const degree = deps.map(d => d.length);
    const ready = passes.map((_, i) => i).filter(i => !degree[i]);
    const order: number[] = [];
    const readyScore = (i: number): number => (passes[i]!.edges || []).reduce((score, edge) => score + (edge.access === "read" ? 1 : 0), 0);
    while (ready.length) {
      ready.sort((a, b) => readyScore(b) - readyScore(a) || a - b);
      const i = ready.shift()!;
      order.push(i);
      for (const next of adj[i]!) {
        if (--degree[next]! === 0) {
          ready.push(next);
        }
      }
    }
    if (order.length < passes.length) throw new Error("cycle detected at " + passes[degree.findIndex(Boolean)]!.name);
    return order;
  }

  function rgPlanAliasing(
    passes: RenderGraphPassSpec[],
    targets: Record<string, NormalizedTargetDesc>,
    vw: number,
    vh: number
  ): {
    lifetimes: RenderGraphLifetime[];
    slots: RenderGraphAliasedSlot[];
    releaseByPass: Record<number, string[]>;
    unaliasedBytes: number;
    aliasedBytes: number;
  } {
    const used: Record<string, RenderGraphLifetime> = Object.create(null);
    passes.forEach((pass, pos) => {
      for (const { target: name } of pass.edges || []) {
        used[name] ||= { name, lifetime: targets[name]!.lifetime, firstPass: pos, lastPass: pos, aliasedSlot: -1 };
        used[name]!.lastPass = pos;
      }
    });

    const lifetimes = Object.values(used).sort((a, b) => a.firstPass - b.firstPass || a.name.localeCompare(b.name));
    const slots: RenderGraphAliasedSlot[] = [];
    const releaseByPass: Record<number, string[]> = {};
    let unaliasedBytes = 0, aliasedBytes = 0;
    for (const lt of lifetimes) {
      const { name, lifetime, firstPass, lastPass } = lt;
      if (lifetime === "external") continue;
      const desc = targets[name]!;
      const estimatedBytes = rgEstimateBytes(desc, vw, vh);
      unaliasedBytes += estimatedBytes;
      if (lifetime === "persistent") {
        aliasedBytes += estimatedBytes;
        continue;
      }
      const aliasKey = rgAliasKey(desc, vw, vh);
      let slot = slots.find(s => s.aliasKey === aliasKey && s.lastPass < firstPass);
      if (!slot) {
        const [width, height, depthOrArrayLayers] = rgResolveDims(desc, vw, vh);
        const { kind, format, dimension, sampleCount, mipLevelCount, usage } = desc;
        slot = { slotIndex: slots.length, aliasKey, kind, format, dimension, width, height, depthOrArrayLayers,
          sampleCount, mipLevelCount, usage: usage.slice(), estimatedBytes, firstPass, lastPass, resources: [] };
        slots.push(slot);
        aliasedBytes += estimatedBytes;
      }
      lt.aliasedSlot = slot.slotIndex;
      slot.lastPass = lastPass;
      slot.resources.push(name);
      (releaseByPass[lastPass] ||= []).push(name);
    }
    return { lifetimes, slots, releaseByPass, unaliasedBytes, aliasedBytes };
  }

  function validateAcyclicOrder(plan: Pick<CompiledRenderGraphPlan, "orderedPasses" | "targets">): boolean {
    const seen = new Set<string>();
    for (const { pass, dependsOn } of plan.orderedPasses) {
      if (seen.has(pass.name)) throw new Error("duplicate pass: " + pass.name);
      for (const dep of dependsOn || []) {
        if (!seen.has(dep)) throw new Error("invalid topological order for " + pass.name + " <- " + dep);
      }
      seen.add(pass.name);
      rgValidateTargetAccess(pass, plan.targets);
    }
    return true;
  }

  // A precompiled plan supplies the execution order, never allocation
  // authority. Reconstruct ownership, usage, sizes and releases together.
  function rgPlan(targets: Record<string, NormalizedTargetDesc>, orderedPasses: CompiledGraphPass[], prunedPasses: string[],
    viewportWidth: number, viewportHeight: number, rawSpec?: RenderGraphInput): CompiledRenderGraphPlan {
    const order = { targets, orderedPasses };
    if (!rawSpec) validateAcyclicOrder(order);
    const passes = orderedPasses.map(cp => cp.pass);
    const { lifetimes, slots, releaseByPass, unaliasedBytes, aliasedBytes } =
      rgPlanAliasing(passes, targets, viewportWidth, viewportHeight);
    orderedPasses.forEach((cp, i) => { cp.releaseAfter = (releaseByPass[i] || []).sort(); });
    return { ...order, viewportWidth, viewportHeight, prunedPasses, lifetimes, aliasedSlots: slots,
      unaliasedBytes, aliasedBytes, memorySavedBytes: unaliasedBytes - aliasedBytes,
      peakBytesWithoutAliasing: unaliasedBytes, peakBytesWithAliasing: aliasedBytes,
      savedBytes: unaliasedBytes - aliasedBytes,
      telemetry: {
        passCount: orderedPasses.length,
        culledPassCount: prunedPasses.length,
        resourceCount: lifetimes.length,
        logicalBytes: unaliasedBytes,
        allocatedBytes: aliasedBytes,
        aliasedBytesSaved: unaliasedBytes - aliasedBytes,
        peakBytesWithoutAliasing: unaliasedBytes,
        peakBytesWithAliasing: aliasedBytes,
        savedBytes: unaliasedBytes - aliasedBytes,
        allocationCount: slots.length + Object.values(targets).filter(t => t.lifetime === "persistent" && lifetimes.some(lt => lt.name === t.name)).length,
      }, rawSpec };
  }

  function rgFindLivePasses(
    passes: RenderGraphPassSpec[],
    deps: number[][],
    writersByTarget: Record<string, number[]>,
    targets: Record<string, NormalizedTargetDesc>,
    outputs?: string[]
  ): Set<number> {
    const roots = outputs?.length ? outputs : Object.keys(targets).filter(name => targets[name]!.lifetime !== "transient");
    const pending: number[] = [];
    const live = new Set<number>();
    for (const name of roots) pending.push(...(writersByTarget[name] || []));
    passes.forEach((pass, index) => { if (pass.sideEffect) pending.push(index); });
    while (pending.length) {
      const index = pending.pop()!;
      if (live.has(index)) continue;
      live.add(index);
      pending.push(...deps[index]!);
    }
    return live;
  }

  function compile(input: RenderGraphInput, viewportW: number = 1280, viewportH: number = 720): CompiledRenderGraphPlan {
    const vw = Math.max(1, viewportW | 0);
    const vh = Math.max(1, viewportH | 0);
    const targets: Record<string, NormalizedTargetDesc> = Object.create(null);
    if (input.orderedPasses && !Array.isArray(input.targets)) {
      for (const [name, desc] of Object.entries(input.targets || {})) {
        targets[name] = rgNormalizeTarget({ ...desc, name });
      }
      const order = input.orderedPasses.map((cp, index) => ({ index, pass: rgPassCopy(cp.pass), dependsOn: cp.dependsOn?.slice() }));
      return rgPlan(targets, order, input.prunedPasses?.slice() || [], input.viewportWidth || vw, input.viewportHeight || vh);
    }
    for (const raw of Array.isArray(input.targets) ? input.targets : []) {
      const norm = rgNormalizeTarget(raw);
      if (targets[norm.name]) throw new Error("duplicate target " + norm.name);
      targets[norm.name] = norm;
    }

    const rawPasses = input.passes || [];
    const passes: RenderGraphPassSpec[] = [];
    const indexByName: Record<string, number> = Object.create(null);
    for (let i = 0; i < rawPasses.length; i++) {
      const p = rawPasses[i]!;
      const name = String(p?.name || "").trim();
      if (!name) throw new Error("empty pass name at " + i);
      if (indexByName[name] !== undefined) throw new Error("duplicate pass " + name);
      passes.push({ ...rgPassCopy(p), name });
      indexByName[name] = i;
    }

    const { adj, deps, writersByTarget } = rgBuildDependencies(passes, indexByName, targets);
    const sorted = rgOrder(passes, adj, deps);
    const live = rgFindLivePasses(passes, deps, writersByTarget, targets, input.outputs);
    const prunedPasses = passes.filter((_, i) => !live.has(i)).map(p => p.name);
    const order = sorted.filter(i => live.has(i)).map((i, index): CompiledGraphPass => ({
      index, pass: passes[i]!, dependsOn: deps[i]!.map(d => passes[d]!.name).sort(),
    }));
    return rgPlan(targets, order, prunedPasses, vw, vh, input);
  }

  function rgCreateTexture(device: any, label: string, desc: {
    dimension: string;
    width: number;
    height: number;
    depthOrArrayLayers: number;
    format: string;
    sampleCount: number;
    mipLevelCount: number;
    usage: string[];
  }): { texture: any; view: any } {
    const { width, height, depthOrArrayLayers, dimension, format, mipLevelCount, sampleCount, usage } = desc;
    const size = [width, height, dimension === "2d" ? 1 : depthOrArrayLayers];
    const texture = device.createTexture({ label, dimension: dimension === "3d" ? "3d" : "2d", size,
      format, mipLevelCount, sampleCount, usage: rgUsageMask(usage) });
    return { texture, view: texture.createView({ dimension }) };
  }

  interface RenderGraphBundleCache { pipeline: object; layout: object; revision: string | number; bundle: any; bundles: any[]; }
  interface ExecutorState {
    disposed: boolean; prefix: string; plan: CompiledRenderGraphPlan;
    textures: { texture: any; view: any }[]; owned: Set<unknown>; protectsHistory: boolean;
    bindings: Record<string, { texture: any; view: any }>; externalTargets: Record<string, ExternalTargetBinding>;
    bundleCache: Map<string, RenderGraphBundleCache>; pd: Map<string, RenderPassDescriptorScratch>;
    executionReport: RenderGraphExecutionReport; frameContext: RenderGraphFrameContext;
  }

  function rgAllocateAll(state: ExecutorState, device: any): void {
    const { plan, prefix, textures, bindings, owned } = state;
    for (const slot of plan.aliasedSlots)
      textures.push(rgCreateTexture(device, prefix + "slot-" + slot.slotIndex, slot));
    for (const { name, aliasedSlot } of plan.lifetimes) {
      if (aliasedSlot >= 0) bindings[name] = textures[aliasedSlot]!;
    }
    for (const desc of Object.values(plan.targets)) {
      if (desc.lifetime !== "persistent") continue;
      const [width, height, depthOrArrayLayers] = rgResolveDims(desc, plan.viewportWidth, plan.viewportHeight);
      const binding = rgCreateTexture(device, prefix + desc.name, { ...desc, width, height, depthOrArrayLayers });
      bindings[desc.name] = binding;
      textures.push(binding);
    }
    for (const { texture, view } of textures) {
      owned.add(texture);
      owned.add(view);
    }
  }

  function rgReleaseOwned(state: ExecutorState): void {
    for (const binding of state.textures) binding.texture.destroy?.();
    state.textures.length = 0;
    state.owned.clear(); state.pd.clear();
    state.bindings = Object.create(null);
  }

  function rgLookupBinding(state: ExecutorState, name: string, frameExt?: Record<string, ExternalTargetBinding>) {
    if (state.plan.targets[name]?.lifetime === "external")
      return rgOwnValue(frameExt, name) || state.externalTargets[name];
    return state.bindings[name];
  }

  function rgMakePassContext(
    state: ExecutorState,
    device: any,
    encoder: any,
    passEncoder: any,
    cp: CompiledGraphPass,
    frameCtx: RenderGraphFrameContext | undefined,
    inlineTiming: boolean
  ): RenderGraphPassContext {
    const ext = frameCtx?.external;
    return {
      device,
      encoder,
      passEncoder,
      pass: cp.pass,
      passIndex: cp.index,
      inlineTiming,
      getView: (n: string) => rgLookupBinding(state, n, ext)?.view ?? null,
      getTexture: (n: string) => rgLookupBinding(state, n, ext)?.texture ?? null,
    };
  }

  function rgBuildRenderPassDesc(state: ExecutorState, pass: RenderGraphPassSpec, frameExt: Record<string, ExternalTargetBinding> | undefined, frameCtx: RenderGraphFrameContext | undefined, inlineTiming: boolean): Record<string, unknown> {
    return rgRefreshPassDescriptor(state, pass, frameExt, frameCtx, inlineTiming);
  }

  function rgBundleDescriptor(state: ExecutorState, pass: RenderGraphPassSpec): Record<string, unknown> {
    const colorFormats: (string | null)[] = [];
    let depthStencilFormat: string | null = null;
    let sampleCount = 1;
    for (const edge of pass.edges || []) {
      if (edge.access === "read") continue;
      const target = state.plan.targets[edge.target]!;
      sampleCount = target.sampleCount;
      if (target.kind === "depth") depthStencilFormat = target.format;
      else colorFormats.push(target.format);
    }
    return { colorFormats, depthStencilFormat, sampleCount };
  }

  function rgRunBundlePass(
    state: ExecutorState,
    device: any,
    encoder: any,
    cp: CompiledGraphPass,
    frameCtx: RenderGraphFrameContext | undefined,
    inlineTiming: boolean
  ): boolean {
    const pass = cp.pass;
    const spec = rgOwnValue(frameCtx?.bundleHandlers, pass.name) as RenderGraphBundleSpec | undefined;
    if (!spec || pass.kind === "compute" || pass.kind === "copy" || typeof device.createRenderBundleEncoder !== "function") return false;
    let cached = state.bundleCache.get(pass.name);
    if (!cached || cached.pipeline !== spec.pipeline || cached.layout !== spec.layout || cached.revision !== spec.revision) {
      const bundleEncoder = device.createRenderBundleEncoder(rgBundleDescriptor(state, pass));
      spec.encode(rgMakePassContext(state, device, encoder, bundleEncoder, cp, frameCtx, inlineTiming));
      const bundle = bundleEncoder.finish();
      cached = { pipeline: spec.pipeline, layout: spec.layout, revision: spec.revision, bundle, bundles: [bundle] };
      state.bundleCache.set(pass.name, cached);
    }
    const passEncoder = encoder.beginRenderPass(rgBuildRenderPassDesc(state, pass, frameCtx?.external, frameCtx, inlineTiming));
    try {
      passEncoder.executeBundles(cached.bundles);
    } finally {
      passEncoder.end();
    }
    return true;
  }

  function rgRunSinglePass(
    state: ExecutorState,
    device: any,
    encoder: any,
    cp: CompiledGraphPass,
    frameCtx: RenderGraphFrameContext | undefined,
    inlineTiming: boolean,
    sharedComputePass?: any
  ): void {
    const pass = cp.pass;
    const handler = rgOwnValue(frameCtx?.handlers, pass.name);
    let passEncoder = null;
    if (pass.kind === "compute") {
      const passDesc: Record<string, unknown> = { label: pass.label || (state.prefix + pass.name) };
      const writes = rgOwnValue(frameCtx?.timestampWrites, pass.name) || pass.timestampWrites;
      if (writes && !inlineTiming) passDesc.timestampWrites = writes;
      passEncoder = sharedComputePass || encoder.beginComputePass(passDesc);
    } else if (pass.kind !== "copy") {
      passEncoder = encoder.beginRenderPass(rgBuildRenderPassDesc(state, pass, frameCtx?.external, frameCtx, inlineTiming));
    }
    try {
      if (handler) handler(rgMakePassContext(state, device, encoder, passEncoder, cp, frameCtx, inlineTiming));
    } finally {
      if (!sharedComputePass) passEncoder?.end();
    }
  }

  function executorPlan(input: CompiledRenderGraphPlan) {
    const plan = compile(input);
    delete plan.rawSpec;
    return rgFreezePlan(plan);
  }

  function createExecutor(deviceOrResources: any, initialPlan: CompiledRenderGraphPlan, opts?: RenderGraphExecutorOptions): RenderGraphExecutor {
    const resolveDevice = (): any => (typeof deviceOrResources === "function" ? deviceOrResources().device : (deviceOrResources.device || deviceOrResources));
    const plan = executorPlan(initialPlan);
    const state: ExecutorState = {
      disposed: false,
      prefix: (opts && opts.labelPrefix) || "gosx-rg-",
      plan,
      protectsHistory: Object.values(plan.targets).some(t => t.lifetime === "external" && t.externalAccess === "read-only"),
      textures: [],
      owned: new Set(),
      bindings: Object.create(null),
      externalTargets: Object.create(null),
      bundleCache: new Map(),
      pd: new Map(),
      executionReport: { executedPasses: [], skippedPasses: [], passCount: 0, telemetry: plan.telemetry },
      frameContext: {},
    };
    rgAllocateAll(state, resolveDevice());

    return {
      plan: () => state.plan,
      setExternal: (name: string, binding: ExternalTargetBinding | null) => {
        if (!binding) delete state.externalTargets[name];
        else {
          const next = rgImport(binding);
          rgCheckExternals(state, { ...state.externalTargets, [name]: next });
          state.externalTargets[name] = next;
        }
      },
      getView: (name: string) => rgLookupBinding(state, name)?.view ?? null,
      getTexture: (name: string) => rgLookupBinding(state, name)?.texture ?? null,
      getSlotStats: () => ({
        slotCount: state.disposed ? 0 : state.plan.aliasedSlots.length,
        textureCount: state.textures.length,
        aliasedBytes: state.plan.aliasedBytes,
        unaliasedBytes: state.plan.unaliasedBytes,
        savedBytes: state.plan.memorySavedBytes,
        peakBytesWithoutAliasing: state.plan.peakBytesWithoutAliasing,
        peakBytesWithAliasing: state.plan.peakBytesWithAliasing,
      }),
      resize: (width: number, height: number) => {
        if (state.disposed) return;
        const w = Math.max(1, width | 0);
        const h = Math.max(1, height | 0);
        if (w === state.plan.viewportWidth && h === state.plan.viewportHeight) return;
        rgReleaseOwned(state);
        state.bundleCache.clear();
        state.plan = executorPlan({ ...state.plan, viewportWidth: w, viewportHeight: h });
        rgAllocateAll(state, resolveDevice());
      },
      execute: (encoder: any, frameCtx?: RenderGraphFrameContext): RenderGraphExecutionReport => {
        const report = state.executionReport;
        const executedPasses = report.executedPasses;
        const skippedPasses = report.skippedPasses;
        executedPasses.length = 0;
        skippedPasses.length = 0;
        report.passCount = 0;
        report.telemetry = state.plan.telemetry;
        if (state.disposed || !encoder) return report;
        const external = state.frameContext.external || (state.frameContext.external = Object.create(null));
        for (const name in external) if (Object.prototype.hasOwnProperty.call(external, name)) delete external[name];
        Object.assign(external, state.externalTargets);
        const suppliedExternal = frameCtx?.external;
        if (suppliedExternal) for (const name in suppliedExternal) {
          if (Object.prototype.hasOwnProperty.call(suppliedExternal, name)) external[name] = rgImport(suppliedExternal[name]!);
        }
        state.frameContext.host = frameCtx?.host;
        state.frameContext.external = external;
        state.frameContext.handlers = frameCtx?.handlers;
        state.frameContext.bundleHandlers = frameCtx?.bundleHandlers;
        state.frameContext.skipPasses = frameCtx?.skipPasses;
        state.frameContext.timestampWrites = frameCtx?.timestampWrites;
        frameCtx = state.frameContext;
        rgCheckExternals(state, external, frameCtx);
        const device = resolveDevice();
        const inlineTiming = Boolean(frameCtx?.host?.inlineTiming || opts?.host?.inlineTiming);
        for (let i = 0; i < state.plan.orderedPasses.length;) {
          const cp = state.plan.orderedPasses[i]!;
          if (rgOwnValue(frameCtx?.skipPasses, cp.pass.name)) {
            skippedPasses.push(cp.pass.name);
            i++;
            continue;
          }
          const writes = rgOwnValue(frameCtx?.timestampWrites, cp.pass.name) || cp.pass.timestampWrites;
          if (cp.pass.kind === "compute" && !writes) {
            let end = i + 1;
            while (end < state.plan.orderedPasses.length) {
              const next = state.plan.orderedPasses[end]!;
              const nextWrites = rgOwnValue(frameCtx?.timestampWrites, next.pass.name) || next.pass.timestampWrites;
              if (next.pass.kind !== "compute" || nextWrites || rgOwnValue(frameCtx?.skipPasses, next.pass.name)) break;
              end++;
            }
            const computePass = encoder.beginComputePass({ label: state.prefix + "compute-batch" });
            try {
              for (; i < end; i++) {
                const batchPass = state.plan.orderedPasses[i]!;
                rgRunSinglePass(state, device, encoder, batchPass, frameCtx, inlineTiming, computePass);
                executedPasses.push(batchPass.pass.name);
              }
            } finally { computePass.end(); }
            continue;
          }
          if (rgRunBundlePass(state, device, encoder, cp, frameCtx, inlineTiming)) {
            executedPasses.push(cp.pass.name);
            i++;
            continue;
          }
          rgRunSinglePass(state, device, encoder, cp, frameCtx, inlineTiming);
          executedPasses.push(cp.pass.name);
          i++;
        }
        report.passCount = executedPasses.length;
        return report;
      },
      dispose: () => {
        if (state.disposed) return;
        state.disposed = true;
        rgReleaseOwned(state);
        state.bundleCache.clear();
        state.externalTargets = Object.create(null);
      },
      isDisposed: () => state.disposed,
    };
  }

  (window as any).__gosx_scene3d_rendergraph_wgpu_api = { compile, validateAcyclicOrder, createExecutor };
})();
interface RenderPassDescriptorScratch { descriptor: Record<string, unknown>; colorAttachments: any[]; da: Record<string, unknown>; }
interface RgPassState { prefix: string; plan: CompiledRenderGraphPlan; bindings: Record<string, { texture: any; view: any }>; externalTargets: Record<string, ExternalTargetBinding>; pd: Map<string, RenderPassDescriptorScratch>; }
function rgRefreshPassDescriptor(state: RgPassState, pass: RenderGraphPassSpec, frameExt: Record<string, ExternalTargetBinding> | undefined, frameCtx: RenderGraphFrameContext | undefined, inlineTiming: boolean): Record<string, unknown> {
  let s = state.pd.get(pass.name);
  if (!s) {
    const colorAttachments: any[] = [];
    s = { descriptor: { label: pass.label || (state.prefix + pass.name), colorAttachments }, colorAttachments, da: { view: null, depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 } };
    state.pd.set(pass.name, s);
  }
  let ci = 0, hd = false;
  for (const e of pass.edges || []) {
    if (e.access === "read") continue;
    const t = state.plan.targets[e.target], b = rgOwnValue(frameExt, e.target) || rgOwnValue(state.externalTargets, e.target) || state.bindings[e.target];
    if (!t || !b?.view) throw new Error("missing attachment: " + e.target);
    if (t.kind === "depth") {
      const d = s.da; d.view = b.view; d.depthLoadOp = e.loadOp || "clear"; d.depthStoreOp = e.storeOp || "store"; d.depthClearValue = typeof t.clearDepth === "number" ? t.clearDepth : 1; hd = true;
    } else {
      let a = s.colorAttachments[ci] as any;
      if (!a) s.colorAttachments[ci] = a = { view: null, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } };
      const c = t.clearColor; a.view = b.view; a.loadOp = e.loadOp || "clear"; a.storeOp = e.storeOp || "store";
      a.clearValue.r = c?.[0] ?? 0; a.clearValue.g = c?.[1] ?? 0; a.clearValue.b = c?.[2] ?? 0; a.clearValue.a = c?.[3] ?? 1; ci++;
    }
  }
  s.colorAttachments.length = ci; s.descriptor.label = pass.label || (state.prefix + pass.name); delete s.descriptor.timestampWrites;
  const w = rgOwnValue(frameCtx?.timestampWrites, pass.name) || pass.timestampWrites;
  if (w && !inlineTiming) s.descriptor.timestampWrites = w;
  if (hd) s.descriptor.depthStencilAttachment = s.da; else delete s.descriptor.depthStencilAttachment;
  return s.descriptor;
}

// Detach descriptors before validation. The timestamp dictionary is shallow
// so the device's GPUQuerySet stays live and retains its identity.
function rgPassCopy(p: RenderGraphPassSpec): RenderGraphPassSpec {
  return { ...p, kind: p.kind || "render", edges: p.edges?.map(edge => ({ ...edge })), dependsOn: p.dependsOn?.slice(),
    workgroupSize: p.workgroupSize?.slice(), dispatch: p.dispatch?.slice(),
    params: p.params && { ...p.params },
    timestampWrites: p.timestampWrites && Object.freeze(Object.assign({}, p.timestampWrites)) };
}

function rgFreezePlan<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) rgFreezePlan(child);
    Object.freeze(value);
  }
  return value;
}

// Validate aliases before checking individual edges. setExternal installs
// one binding at a time. Only execution needs the full set of live imports.
function rgCheckExternals(state: { plan: CompiledRenderGraphPlan; owned: Set<unknown>; protectsHistory: boolean },
  bindings: Record<string, ExternalTargetBinding>, frame?: RenderGraphFrameContext): void {
  const seen = new Map<unknown, boolean>();
  for (const [name, { view, texture }] of Object.entries(bindings)) {
    const target = state.plan.targets[name];
    if (target?.lifetime !== "external") throw new Error("not an external target: " + name);
    const readOnly = target.externalAccess === "read-only";
    for (const resource of [view, texture]) {
      if (!resource) continue;
      if (state.owned.has(resource) || (seen.has(resource) && seen.get(resource) !== readOnly))
        throw new Error("external target aliases read-only input: " + name);
      seen.set(resource, readOnly);
    }
  }
  for (const [name, binding] of Object.entries(bindings)) {
    if (!binding.texture && state.plan.targets[name]!.externalAccess === "read-only")
      throw new Error("missing external texture identity for history protection: " + name);
  }
  for (const { pass } of state.plan.orderedPasses) {
    if (rgOwnValue(frame?.skipPasses, pass.name)) continue;
    for (const edge of pass.edges || []) {
      const desc = state.plan.targets[edge.target]!;
      if (desc.lifetime !== "external") continue;
      const binding = rgOwnValue(bindings, edge.target);
      if (!binding && frame) throw new Error("missing external binding: " + edge.target);
      // Opaque sibling views can alias a protected texture even when their identities differ.
      if (binding && !binding.texture && state.protectsHistory && edge.access !== "read")
        throw new Error("missing external texture identity for history protection: " + edge.target);
      if (binding) rgCheckUsage(pass, edge, desc, binding);
    }
  }
}

// Copy-kind handlers may encode a render, storage or copy operation.
function rgValidateTargetAccess(pass: RenderGraphPassSpec, targets: Record<string, NormalizedTargetDesc>): void {
  for (const edge of pass.edges || []) {
    const { target, access } = edge;
    const desc: NormalizedTargetDesc = rgOwnValue(targets, target);
    const fail = (message: string): never => { throw new Error(pass.name + ": " + message + " on " + target); };
    if (!desc) throw new Error("unknown target " + target);
    if (!["read", "write", "readwrite"].includes(access)) fail("unknown access " + access);
    if (access !== "read" && desc.externalAccess === "read-only") fail("write to read-only target");
    if (access !== "write" && desc.externalAccess === "writable") fail("read from writable-only target");
    rgCheckUsage(pass, edge, desc);
  }
}

function rgCheckUsage(pass: RenderGraphPassSpec, { target, access, loadOp }: RenderGraphEdgeSpec, desc: NormalizedTargetDesc, binding?: ExternalTargetBinding): void {
  const copy = pass.kind === "copy";
  let mask = desc.usage.length ? rgUsageMask(desc.usage) : undefined;
  // Imported views may narrow their parent's usage. Opaque wrappers
  // contribute no restriction, but a readable zero mask permits nothing.
  if (binding) for (const resource of [binding.texture, binding.view]) {
    let usage: unknown;
    try { usage = (resource as any)?.usage; } catch { continue; }
    if (typeof usage === "number" && Number.isSafeInteger(usage))
      mask = mask === undefined ? usage : mask & usage;
  }
  const require = (bits: number, label: string) => {
    if (mask !== undefined && !(mask & bits)) throw new Error(pass.name + ": missing " + label + " usage on " + target);
  };
  if (access !== "read") {
    const kind = pass.kind === "compute" ? "storage-binding" : "render-attachment";
    require(copy ? 16 | 8 | 2 : rgFlags[kind]!, copy ? "render-attachment, storage-binding or copy-dst" : kind);
  }
  const attachmentLoad = (pass.kind || "render") === "render" && access === "readwrite" && loadOp === "load";
  if (access !== "write" && !attachmentLoad) require(copy ? 4 | 8 | 1 : 4 | 8, "texture-binding or storage-binding");
}
