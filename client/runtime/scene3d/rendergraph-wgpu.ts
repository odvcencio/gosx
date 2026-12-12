// WebGPU runtime DAG RenderGraph compiler, aliased resource pool, and pass executor.
// Exposed via window.__gosx_scene3d_rendergraph_wgpu_api.

interface RenderGraphTargetSpec {
  name: string;
  kind?: string;
  format: string;
  dimension?: string;
  lifetime?: string;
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
  lifetime: string;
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
  rawSpec?: RenderGraphInput;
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

type RenderGraphPassHandler = (ctx: RenderGraphPassContext) => void;

interface RenderGraphFrameContext {
  host?: RenderGraphHostOptions;
  external?: Record<string, ExternalTargetBinding>;
  handlers?: Record<string, RenderGraphPassHandler>;
  skipPasses?: Record<string, boolean>;
  timestampWrites?: Record<string, unknown>;
}

interface RenderGraphExecutionReport {
  executedPasses: string[];
  skippedPasses: string[];
  passCount: number;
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

function rgReplanViewportAliasing(state: any, w: number, h: number, planAliasing: any): void {
  state.plan.viewportWidth = w; state.plan.viewportHeight = h;
  const passSpecs = state.plan.orderedPasses.map((cp: any) => cp.pass);
  const allTargetsKnown = passSpecs.every((ps: any) => (ps.edges || []).every((e: any) => Object.prototype.hasOwnProperty.call(state.plan.targets, e.target)));
  if (allTargetsKnown) {
    const aliasing = planAliasing(passSpecs, passSpecs.map((_: any, i: number) => i), state.plan.targets, w, h);
    state.plan.lifetimes = aliasing.lifetimes;
    state.plan.aliasedSlots = aliasing.slots;
    state.plan.unaliasedBytes = aliasing.unaliasedBytes;
    state.plan.aliasedBytes = aliasing.aliasedBytes;
    state.plan.memorySavedBytes = aliasing.unaliasedBytes - aliasing.aliasedBytes;
    for (let pi = 0; pi < state.plan.orderedPasses.length; pi++) {
      state.plan.orderedPasses[pi]!.releaseAfter = (aliasing.releaseByPass[pi] || []).slice().sort();
    }
  }
}

(function () {
  const DEPTH_FORMATS: Record<string, boolean> = {
    "depth24plus": true,
    "depth24plus-stencil8": true,
    "depth32float": true,
    "depth32float-stencil8": true,
  };

  const BPP_BY_FORMAT: Record<string, number> = {
    "r8unorm": 1,
    "r16float": 2,
    "rgba8unorm": 4,
    "bgra8unorm": 4,
    "rg16float": 4,
    "r32float": 4,
    "depth24plus": 4,
    "depth24plus-stencil8": 4,
    "depth32float": 4,
    "rgba16float": 8,
    "depth32float-stencil8": 8,
    "rgba32float": 16,
  };

  function rgUsageMask(usages: string[]): number {
    const texUsage = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage : {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
      RENDER_ATTACHMENT: 16,
    };
    const flagMap: Record<string, number> = {
      "render-attachment": texUsage.RENDER_ATTACHMENT,
      "texture-binding": texUsage.TEXTURE_BINDING,
      "storage-binding": texUsage.STORAGE_BINDING,
      "copy-src": texUsage.COPY_SRC,
      "copy-dst": texUsage.COPY_DST,
    };
    let mask = 0;
    for (let i = 0; i < usages.length; i++) {
      mask |= flagMap[usages[i]!] || 0;
    }
    return mask || (texUsage.TEXTURE_BINDING | texUsage.RENDER_ATTACHMENT);
  }

  function rgResolveDims(t: NormalizedTargetDesc, vw: number, vh: number): [number, number, number] {
    const safeW = Math.max(1, vw | 0);
    const safeH = Math.max(1, vh | 0);
    const w = t.scale > 0 ? Math.max(1, Math.round(safeW * t.scale)) : Math.max(1, t.width | 0);
    const h = t.scale > 0 ? Math.max(1, Math.round(safeH * t.scale)) : Math.max(1, t.height | 0);
    const d = Math.max(1, t.depthOrArrayLayers | 0);
    return [w, h, d];
  }

  function rgEstimateBytes(t: NormalizedTargetDesc, vw: number, vh: number): number {
    const dims = rgResolveDims(t, vw, vh);
    let mw = dims[0];
    let mh = dims[1];
    let md = dims[2];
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
    const name = String(raw && raw.name ? raw.name : "").trim();
    if (!name) throw new Error("rendergraph-wgpu: target name must not be empty");
    const format = String(raw.format || "rgba16float");
    const isDepth = !!DEPTH_FORMATS[format];
    const dim = raw.dimension || (raw.kind === "volume3d" ? "3d" : "2d");
    const kind = raw.kind || (isDepth ? "depth" : dim === "3d" ? "volume3d" : "color");
    if (kind === "depth" && !isDepth) throw new Error("rendergraph-wgpu: depth target " + name + " cannot use " + format);
    if (kind !== "depth" && isDepth) throw new Error("rendergraph-wgpu: " + kind + " target " + name + " cannot use depth format " + format);
    const sampleCount = raw.sampleCount ? raw.sampleCount | 0 : 1;
    const mipLevelCount = raw.mipLevelCount ? raw.mipLevelCount | 0 : 1;
    if (sampleCount !== 1 && sampleCount !== 4) throw new Error("rendergraph-wgpu: invalid sampleCount on " + name);
    if (sampleCount > 1 && mipLevelCount > 1) throw new Error("rendergraph-wgpu: MSAA target " + name + " cannot use mipmaps");
    const defaultUsage = (kind === "storage" || kind === "volume3d")
      ? ["storage-binding", "texture-binding"]
      : ["render-attachment", "texture-binding"];
    const usageSet = new Set<string>(raw.usage && raw.usage.length ? raw.usage : defaultUsage);
    const usage = Array.from(usageSet).sort();
    return {
      name,
      kind,
      format,
      dimension: dim,
      lifetime: raw.lifetime || "transient",
      width: raw.width ? raw.width | 0 : 0,
      height: raw.height ? raw.height | 0 : 0,
      depthOrArrayLayers: raw.depthOrArrayLayers ? raw.depthOrArrayLayers | 0 : 1,
      scale: typeof raw.scale === "number" ? raw.scale : (raw.width && raw.height ? 0 : 1),
      sampleCount,
      mipLevelCount,
      usage,
      clearColor: raw.clearColor,
      clearDepth: raw.clearDepth,
    };
  }

  function rgAliasKey(t: NormalizedTargetDesc, vw: number, vh: number): string {
    const dims = rgResolveDims(t, vw, vh);
    return t.dimension + "|" + dims[0] + "x" + dims[1] + "x" + dims[2] + "|" +
      t.format + "|s" + t.sampleCount + "|m" + t.mipLevelCount + "|" + t.usage.join(",");
  }

  function rgBuildDependencies(
    passes: RenderGraphPassSpec[],
    indexByName: Record<string, number>,
    targets: Record<string, NormalizedTargetDesc>
  ): { adj: number[][]; deps: number[][]; writersByTarget: Record<string, number[]> } {
    const n = passes.length;
    const adjSets: Set<number>[] = [];
    const depSets: Set<number>[] = [];
    for (let i = 0; i < n; i++) {
      adjSets.push(new Set<number>());
      depSets.push(new Set<number>());
    }
    const addEdge = (from: number, to: number): void => {
      if (from === to) return;
      adjSets[from]!.add(to);
      depSets[to]!.add(from);
    };

    for (let i = 0; i < n; i++) {
      const explicit = passes[i]!.dependsOn || [];
      for (let d = 0; d < explicit.length; d++) {
        const depName = explicit[d]!;
        const depIdx = indexByName[depName];
        if (depIdx === undefined) throw new Error("rendergraph-wgpu: unknown dependency " + depName);
        if (depIdx === i) throw new Error("rendergraph-wgpu: self cycle on " + depName);
        addEdge(depIdx, i);
      }
    }

    const writersByTarget: Record<string, number[]> = Object.create(null);
    const refsByTarget: Record<string, { passIdx: number; access: string }[]> = Object.create(null);
    for (let i = 0; i < n; i++) {
      const edges = passes[i]!.edges || [];
      for (let e = 0; e < edges.length; e++) {
        const edge = edges[e]!;
        if (!Object.prototype.hasOwnProperty.call(targets, edge.target)) throw new Error("rendergraph-wgpu: unknown target " + edge.target);
        if (!refsByTarget[edge.target]) refsByTarget[edge.target] = [];
        refsByTarget[edge.target]!.push({ passIdx: i, access: edge.access });
        if (edge.access === "write" || edge.access === "readwrite") {
          if (!writersByTarget[edge.target]) writersByTarget[edge.target] = [];
          writersByTarget[edge.target]!.push(i);
        }
      }
    }

    rgLinkResourceEdges(targets, refsByTarget, writersByTarget, addEdge);
    return {
      adj: adjSets.map((s) => Array.from(s).sort((a, b) => a - b)),
      deps: depSets.map((s) => Array.from(s).sort((a, b) => a - b)),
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
      for (let ri = 0; ri < refs.length; ri++) {
        if (refs[ri]!.passIdx !== w && refs[ri]!.access === "read") addEdge(w, refs[ri]!.passIdx);
      }
      return;
    }
    let lastWriter = -1;
    let readersSinceWrite: number[] = [];
    for (let ri = 0; ri < refs.length; ri++) {
      const r = refs[ri]!;
      if (lastWriter >= 0 && lastWriter !== r.passIdx) addEdge(lastWriter, r.passIdx);
      if (r.access === "read") {
        readersSinceWrite.push(r.passIdx);
        continue;
      }
      for (let k = 0; k < readersSinceWrite.length; k++) addEdge(readersSinceWrite[k]!, r.passIdx);
      lastWriter = r.passIdx;
      readersSinceWrite = [];
    }
  }

  function rgLinkResourceEdges(
    targets: Record<string, NormalizedTargetDesc>,
    refsByTarget: Record<string, { passIdx: number; access: string }[]>,
    writersByTarget: Record<string, number[]>,
    addEdge: (from: number, to: number) => void
  ): void {
    const names = Object.keys(refsByTarget).sort();
    for (let ni = 0; ni < names.length; ni++) {
      const tName = names[ni]!;
      rgLinkSingleTarget(targets[tName]!, refsByTarget[tName]!, writersByTarget[tName] || [], addEdge);
    }
  }

  function rgDetectCycle(passes: RenderGraphPassSpec[], adj: number[][]): void {
    const state = new Int8Array(passes.length);
    const stack: number[] = [];
    const visit = (u: number): void => {
      state[u] = 1;
      stack.push(u);
      const next = adj[u]!;
      for (let i = 0; i < next.length; i++) {
        const v = next[i]!;
        if (state[v] === 1) {
          const start = stack.indexOf(v);
          const path = stack.slice(start).map((idx) => passes[idx]!.name);
          path.push(passes[v]!.name);
          throw new Error("rendergraph-wgpu: cycle detected: " + path.join(" -> "));
        }
        if (state[v] === 0) visit(v);
      }
      stack.pop();
      state[u] = 2;
    };
    for (let i = 0; i < passes.length; i++) {
      if (state[i] === 0) visit(i);
    }
  }

  function rgComputeLiveMask(
    passes: RenderGraphPassSpec[],
    deps: number[][],
    writersByTarget: Record<string, number[]>,
    targets: Record<string, NormalizedTargetDesc>,
    outputs: string[]
  ): boolean[] {
    const live = new Array<boolean>(passes.length).fill(false);
    const queue: number[] = [];
    const enqueue = (idx: number): void => {
      if (idx >= 0 && idx < passes.length && !live[idx]) {
        live[idx] = true;
        queue.push(idx);
      }
    };
    for (let i = 0; i < passes.length; i++) {
      if (passes[i]!.sideEffect) enqueue(i);
    }
    const roots = outputs.length > 0
      ? outputs
      : Object.keys(targets).filter((n) => targets[n]!.lifetime === "external" || targets[n]!.lifetime === "persistent");
    for (let r = 0; r < roots.length; r++) {
      const ws = writersByTarget[roots[r]!] || [];
      for (let wi = 0; wi < ws.length; wi++) enqueue(ws[wi]!);
    }
    for (let head = 0; head < queue.length; head++) {
      const ds = deps[queue[head]!]!;
      for (let i = 0; i < ds.length; i++) enqueue(ds[i]!);
    }
    return live;
  }

  function rgTopoSortLive(
    passes: RenderGraphPassSpec[],
    adj: number[][],
    deps: number[][],
    live: boolean[]
  ): number[] {
    const inDeg = new Int32Array(passes.length);
    const ready: number[] = [];
    for (let i = 0; i < passes.length; i++) {
      if (!live[i]) continue;
      let deg = 0;
      const ds = deps[i]!;
      for (let d = 0; d < ds.length; d++) {
        if (live[ds[d]!]) deg++;
      }
      inDeg[i] = deg;
      if (deg === 0) ready.push(i);
    }
    ready.sort((a, b) => a - b);
    const ordered: number[] = [];
    while (ready.length > 0) {
      const u = ready.shift()!;
      ordered.push(u);
      const next = adj[u]!;
      for (let i = 0; i < next.length; i++) {
        const v = next[i]!;
        if (!live[v]) continue;
        inDeg[v]!--;
        if (inDeg[v] === 0) {
          ready.push(v);
          ready.sort((a, b) => a - b);
        }
      }
    }
    return ordered;
  }

  function rgPlanAliasing(
    passes: RenderGraphPassSpec[],
    orderedIndices: number[],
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
    const firstUse: Record<string, number> = Object.create(null);
    const lastUse: Record<string, number> = Object.create(null);
    for (let pos = 0; pos < orderedIndices.length; pos++) {
      const edges = passes[orderedIndices[pos]!]!.edges || [];
      for (let ei = 0; ei < edges.length; ei++) {
        const t = edges[ei]!.target;
        if (firstUse[t] === undefined) firstUse[t] = pos;
        lastUse[t] = pos;
      }
    }

    const usedNames = Object.keys(firstUse).sort();
    const lifetimesByName: Record<string, RenderGraphLifetime> = Object.create(null);
    const transients: { name: string; desc: NormalizedTargetDesc; firstPass: number; lastPass: number; aliasKey: string; bytes: number }[] = [];
    let unaliasedBytes = 0;
    let nonAliasedBytes = 0;

    for (let i = 0; i < usedNames.length; i++) {
      const name = usedNames[i]!;
      const desc = targets[name]!;
      const bytes = rgEstimateBytes(desc, vw, vh);
      if (desc.lifetime === "transient") {
        unaliasedBytes += bytes;
        transients.push({ name, desc, firstPass: firstUse[name]!, lastPass: lastUse[name]!, aliasKey: rgAliasKey(desc, vw, vh), bytes });
      } else {
        if (desc.lifetime === "persistent") {
          unaliasedBytes += bytes;
          nonAliasedBytes += bytes;
        }
        lifetimesByName[name] = { name, lifetime: desc.lifetime, firstPass: firstUse[name]!, lastPass: lastUse[name]!, aliasedSlot: -1 };
      }
    }

    transients.sort((a, b) => (a.firstPass - b.firstPass) || (a.lastPass - b.lastPass) || a.name.localeCompare(b.name));
    const slots: RenderGraphAliasedSlot[] = [];
    const releaseByPass: Record<number, string[]> = {};

    for (let i = 0; i < transients.length; i++) {
      const tr = transients[i]!;
      let slotIdx = slots.findIndex((s) => s.aliasKey === tr.aliasKey && s.lastPass < tr.firstPass);
      if (slotIdx < 0) {
        const dims = rgResolveDims(tr.desc, vw, vh);
        slotIdx = slots.length;
        slots.push({
          slotIndex: slotIdx,
          aliasKey: tr.aliasKey,
          kind: tr.desc.kind,
          format: tr.desc.format,
          dimension: tr.desc.dimension,
          width: dims[0],
          height: dims[1],
          depthOrArrayLayers: dims[2],
          sampleCount: tr.desc.sampleCount,
          mipLevelCount: tr.desc.mipLevelCount,
          usage: tr.desc.usage.slice(),
          estimatedBytes: tr.bytes,
          firstPass: tr.firstPass,
          lastPass: tr.lastPass,
          resources: [tr.name],
        });
      } else {
        slots[slotIdx]!.lastPass = tr.lastPass;
        slots[slotIdx]!.resources.push(tr.name);
      }
      lifetimesByName[tr.name] = { name: tr.name, lifetime: tr.desc.lifetime, firstPass: tr.firstPass, lastPass: tr.lastPass, aliasedSlot: slotIdx };
      if (!releaseByPass[tr.lastPass]) releaseByPass[tr.lastPass] = [];
      releaseByPass[tr.lastPass]!.push(tr.name);
    }

    let aliasedBytes = nonAliasedBytes;
    for (let i = 0; i < slots.length; i++) aliasedBytes += slots[i]!.estimatedBytes;
    const lifetimes = usedNames.map((n) => lifetimesByName[n]!).sort((a, b) => (a.firstPass - b.firstPass) || a.name.localeCompare(b.name));
    return { lifetimes, slots, releaseByPass, unaliasedBytes, aliasedBytes };
  }

  function validateAcyclicOrder(plan: CompiledRenderGraphPlan): boolean {
    const posByName: Record<string, number> = Object.create(null);
    for (let i = 0; i < plan.orderedPasses.length; i++) {
      const cp = plan.orderedPasses[i]!;
      const name = cp.pass.name;
      if (posByName[name] !== undefined) throw new Error("rendergraph-wgpu: duplicate pass in compiled plan: " + name);
      posByName[name] = i;
    }
    for (let i = 0; i < plan.orderedPasses.length; i++) {
      const deps = plan.orderedPasses[i]!.dependsOn || [];
      for (let d = 0; d < deps.length; d++) {
        const depPos = posByName[deps[d]!];
        if (depPos === undefined || depPos >= i) {
          throw new Error("rendergraph-wgpu: invalid topological order for " + plan.orderedPasses[i]!.pass.name + " <- " + deps[d]);
        }
      }
    }
    return true;
  }

  function rgCompilePrebuilt(input: RenderGraphInput, vw: number, vh: number): CompiledRenderGraphPlan {
    const rawTargets = input.targets as Record<string, RenderGraphTargetSpec>;
    const targets: Record<string, NormalizedTargetDesc> = {};
    const tKeys = Object.keys(rawTargets || {});
    for (let i = 0; i < tKeys.length; i++) {
      const key = tKeys[i]!;
      const t = rawTargets[key]!;
      targets[key] = rgNormalizeTarget(Object.assign({ name: t.name || key }, t));
    }
    const plan: CompiledRenderGraphPlan = {
      viewportWidth: input.viewportWidth || vw,
      viewportHeight: input.viewportHeight || vh,
      orderedPasses: (input.orderedPasses || []).map((cp, idx) => ({
        index: idx,
        pass: cp.pass,
        dependsOn: cp.dependsOn || [],
        releaseAfter: cp.releaseAfter || [],
      })),
      prunedPasses: input.prunedPasses || [],
      targets,
      lifetimes: input.lifetimes || [],
      aliasedSlots: input.aliasedSlots || [],
      unaliasedBytes: input.unaliasedBytes || 0,
      aliasedBytes: input.aliasedBytes || 0,
      memorySavedBytes: input.memorySavedBytes || 0,
    };
    validateAcyclicOrder(plan);
    return plan;
  }

  function compile(input: RenderGraphInput, viewportW: number = 1280, viewportH: number = 720): CompiledRenderGraphPlan {
    const vw = Math.max(1, viewportW | 0);
    const vh = Math.max(1, viewportH | 0);
    if (Array.isArray(input.orderedPasses) && !Array.isArray(input.targets)) {
      return rgCompilePrebuilt(input, vw, vh);
    }

    const rawTargets = Array.isArray(input.targets) ? input.targets : [];
    const targets: Record<string, NormalizedTargetDesc> = {};
    for (let i = 0; i < rawTargets.length; i++) {
      const norm = rgNormalizeTarget(rawTargets[i]!);
      if (Object.prototype.hasOwnProperty.call(targets, norm.name)) throw new Error("rendergraph-wgpu: duplicate target " + norm.name);
      targets[norm.name] = norm;
    }

    const rawPasses = input.passes || [];
    const passes: RenderGraphPassSpec[] = [];
    const indexByName: Record<string, number> = Object.create(null);
    for (let i = 0; i < rawPasses.length; i++) {
      const p = rawPasses[i]!;
      const name = String(p && p.name ? p.name : "").trim();
      if (!name) throw new Error("rendergraph-wgpu: empty pass name at " + i);
      if (indexByName[name] !== undefined) throw new Error("rendergraph-wgpu: duplicate pass " + name);
      passes.push(Object.assign({}, p, { name, kind: p.kind || "render" }));
      indexByName[name] = i;
    }

    const { adj, deps, writersByTarget } = rgBuildDependencies(passes, indexByName, targets);
    rgDetectCycle(passes, adj);
    const live = rgComputeLiveMask(passes, deps, writersByTarget, targets, input.outputs || []);
    const orderedIndices = rgTopoSortLive(passes, adj, deps, live);
    const prunedPasses = passes.filter((_, i) => !live[i]).map((p) => p.name);
    const aliasing = rgPlanAliasing(passes, orderedIndices, targets, vw, vh);

    const orderedPasses: CompiledGraphPass[] = orderedIndices.map((origIdx, pos) => {
      const depNames = deps[origIdx]!.filter((d) => live[d]).map((d) => passes[d]!.name).sort();
      const rel = (aliasing.releaseByPass[pos] || []).slice().sort();
      return { index: pos, pass: passes[origIdx]!, dependsOn: depNames, releaseAfter: rel };
    });

    return {
      viewportWidth: vw,
      viewportHeight: vh,
      orderedPasses,
      prunedPasses,
      targets,
      lifetimes: aliasing.lifetimes,
      aliasedSlots: aliasing.slots,
      unaliasedBytes: aliasing.unaliasedBytes,
      aliasedBytes: aliasing.aliasedBytes,
      memorySavedBytes: aliasing.unaliasedBytes - aliasing.aliasedBytes,
      rawSpec: input,
    };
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
    const texDim = desc.dimension === "3d" ? "3d" : "2d";
    const viewDim = desc.dimension;
    const size = desc.dimension === "2d" ? [desc.width, desc.height, 1] : [desc.width, desc.height, desc.depthOrArrayLayers];
    const texture = device.createTexture(Object.assign(
      { label, dimension: texDim, size, format: desc.format, mipLevelCount: desc.mipLevelCount, usage: rgUsageMask(desc.usage) },
      ({ 2: { sampleCount: 2 }, 4: { sampleCount: 4 }, 8: { sampleCount: 8 } } as Record<number, any>)[desc.sampleCount],
    ));
    const view = texture.createView({ dimension: viewDim });
    return { texture, view };
  }

  interface ExecutorState {
    disposed: boolean;
    prefix: string;
    plan: CompiledRenderGraphPlan;
    slotTextures: { texture: any; view: any }[];
    persistentTextures: Record<string, { texture: any; view: any }>;
    externalTargets: Record<string, ExternalTargetBinding>;
    targetSlotMap: Record<string, number>;
  }

  function rgAllocateAll(state: ExecutorState, device: any): void {
    state.targetSlotMap = Object.create(null);
    for (let i = 0; i < state.plan.lifetimes.length; i++) {
      const lt = state.plan.lifetimes[i]!;
      if (lt.aliasedSlot >= 0) state.targetSlotMap[lt.name] = lt.aliasedSlot;
    }
    state.slotTextures = state.plan.aliasedSlots.map((slot) => rgCreateTexture(device, state.prefix + "slot-" + slot.slotIndex, slot));
    const names = Object.keys(state.plan.targets).sort();
    for (let i = 0; i < names.length; i++) {
      const desc = state.plan.targets[names[i]!]!;
      if (desc.lifetime !== "persistent") continue;
      const dims = rgResolveDims(desc, state.plan.viewportWidth, state.plan.viewportHeight);
      state.persistentTextures[desc.name] = rgCreateTexture(device, state.prefix + desc.name, {
        dimension: desc.dimension,
        width: dims[0],
        height: dims[1],
        depthOrArrayLayers: dims[2],
        format: desc.format,
        sampleCount: desc.sampleCount,
        mipLevelCount: desc.mipLevelCount,
        usage: desc.usage,
      });
    }
  }

  function rgReleaseOwned(state: ExecutorState): void {
    for (let i = 0; i < state.slotTextures.length; i++) {
      const s = state.slotTextures[i];
      if (s && s.texture && s.texture.destroy) s.texture.destroy();
    }
    state.slotTextures = [];
    const pNames = Object.keys(state.persistentTextures);
    for (let i = 0; i < pNames.length; i++) {
      const p = state.persistentTextures[pNames[i]!];
      if (p && p.texture && p.texture.destroy) p.texture.destroy();
    }
    state.persistentTextures = Object.create(null);
  }

  function rgLookupBinding(
    state: ExecutorState,
    name: string,
    frameExt?: Record<string, ExternalTargetBinding>
  ): { texture: any; view: any } | null {
    const ext = rgOwnValue(frameExt, name); if (ext) return { texture: ext.texture || null, view: ext.view };
    if (state.externalTargets[name]) return { texture: state.externalTargets[name]!.texture || null, view: state.externalTargets[name]!.view };
    const p = state.persistentTextures[name];
    if (p) return p;
    const slotIdx = state.targetSlotMap[name];
    if (slotIdx !== undefined && state.slotTextures[slotIdx]) return state.slotTextures[slotIdx]!;
    return null;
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
    const ext = frameCtx && frameCtx.external;
    return {
      device,
      encoder,
      passEncoder,
      pass: cp.pass,
      passIndex: cp.index,
      inlineTiming,
      getView: (n: string) => { const b = rgLookupBinding(state, n, ext); return b ? b.view : null; },
      getTexture: (n: string) => { const b = rgLookupBinding(state, n, ext); return b ? b.texture : null; },
    };
  }

  function rgBuildRenderPassDesc(
    state: ExecutorState,
    pass: RenderGraphPassSpec,
    frameExt: Record<string, ExternalTargetBinding> | undefined
  ): Record<string, unknown> {
    const edges = pass.edges || [];
    const colorAttachments: any[] = [];
    let depthStencilAttachment: any = undefined;
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i]!;
      if (edge.access === "read") continue;
      const desc = Object.prototype.hasOwnProperty.call(state.plan.targets, edge.target) ? state.plan.targets[edge.target] : undefined;
      const binding = rgLookupBinding(state, edge.target, frameExt);
      if (!desc || !binding || !binding.view) continue;
      if (desc.kind === "depth") {
        depthStencilAttachment = {
          view: binding.view,
          depthLoadOp: edge.loadOp || "clear",
          depthStoreOp: edge.storeOp || "store",
          depthClearValue: typeof desc.clearDepth === "number" ? desc.clearDepth : 1.0,
        };
      } else {
        const cc = desc.clearColor || [0, 0, 0, 1];
        colorAttachments.push({
          view: binding.view,
          loadOp: edge.loadOp || "clear",
          storeOp: edge.storeOp || "store",
          clearValue: { r: cc[0] || 0, g: cc[1] || 0, b: cc[2] || 0, a: cc[3] !== undefined ? cc[3] : 1 },
        });
      }
    }
    const passDesc: Record<string, unknown> = { label: pass.label || (state.prefix + pass.name), colorAttachments };
    if (depthStencilAttachment) passDesc.depthStencilAttachment = depthStencilAttachment;
    return passDesc;
  }

  function rgRunSinglePass(
    state: ExecutorState,
    device: any,
    encoder: any,
    cp: CompiledGraphPass,
    frameCtx: RenderGraphFrameContext | undefined,
    inlineTiming: boolean
  ): void {
    const pass = cp.pass;
    const handler = rgOwnValue(frameCtx && frameCtx.handlers, pass.name);
    if (pass.kind === "copy") {
      if (handler) handler(rgMakePassContext(state, device, encoder, null, cp, frameCtx, inlineTiming));
      return;
    }
    if (pass.kind === "compute") {
      const passDesc: Record<string, unknown> = { label: pass.label || (state.prefix + pass.name) };
      const tsWrites = rgOwnValue(frameCtx && frameCtx.timestampWrites, pass.name) || pass.timestampWrites;
      // CRITICAL: Compute pass encoders MUST NEVER attach timestampWrites when host.inlineTiming is active.
      if (tsWrites && !inlineTiming) passDesc.timestampWrites = tsWrites;
      const passEncoder = encoder.beginComputePass(passDesc);
      try {
        if (handler) handler(rgMakePassContext(state, device, encoder, passEncoder, cp, frameCtx, inlineTiming));
      } finally {
        passEncoder.end();
      }
      return;
    }
    const renderDesc = rgBuildRenderPassDesc(state, pass, frameCtx && frameCtx.external);
    const passEncoder = encoder.beginRenderPass(renderDesc);
    try {
      if (handler) handler(rgMakePassContext(state, device, encoder, passEncoder, cp, frameCtx, inlineTiming));
    } finally {
      passEncoder.end();
    }
  }

  function createExecutor(deviceOrResources: any, initialPlan: CompiledRenderGraphPlan, opts?: RenderGraphExecutorOptions): RenderGraphExecutor {
    const resolveDevice = (): any => (typeof deviceOrResources === "function" ? deviceOrResources().device : (deviceOrResources.device || deviceOrResources));
    validateAcyclicOrder(initialPlan);
    const state: ExecutorState = {
      disposed: false,
      prefix: (opts && opts.labelPrefix) || "gosx-rg-",
      plan: initialPlan,
      slotTextures: [],
      persistentTextures: Object.create(null),
      externalTargets: Object.create(null),
      targetSlotMap: Object.create(null),
    };
    rgAllocateAll(state, resolveDevice());

    return {
      plan: () => state.plan,
      setExternal: (name: string, binding: ExternalTargetBinding | null) => {
        if (!binding) delete state.externalTargets[name];
        else state.externalTargets[name] = binding;
      },
      getView: (name: string) => { const b = rgLookupBinding(state, name); return b ? b.view : null; },
      getTexture: (name: string) => { const b = rgLookupBinding(state, name); return b ? b.texture : null; },
      getSlotStats: () => ({
        slotCount: state.slotTextures.length,
        textureCount: state.slotTextures.length + Object.keys(state.persistentTextures).length,
        aliasedBytes: state.plan.aliasedBytes,
        unaliasedBytes: state.plan.unaliasedBytes,
        savedBytes: state.plan.memorySavedBytes,
      }),
      resize: (width: number, height: number) => {
        if (state.disposed) return;
        const w = Math.max(1, width | 0);
        const h = Math.max(1, height | 0);
        if (w === state.plan.viewportWidth && h === state.plan.viewportHeight) return;
        rgReleaseOwned(state);
        if (state.plan.rawSpec) state.plan = compile(state.plan.rawSpec, w, h);
        else {
          rgReplanViewportAliasing(state, w, h, rgPlanAliasing);
        }
        rgAllocateAll(state, resolveDevice());
      },
      execute: (encoder: any, frameCtx?: RenderGraphFrameContext): RenderGraphExecutionReport => {
        if (state.disposed || !encoder) return { executedPasses: [], skippedPasses: [], passCount: 0 };
        validateAcyclicOrder(state.plan);
        const device = resolveDevice();
        const inlineTiming = Boolean((frameCtx && frameCtx.host && frameCtx.host.inlineTiming) || (opts && opts.host && opts.host.inlineTiming));
        const executedPasses: string[] = [];
        const skippedPasses: string[] = [];
        for (let i = 0; i < state.plan.orderedPasses.length; i++) {
          const cp = state.plan.orderedPasses[i]!;
          if (rgOwnValue(frameCtx && frameCtx.skipPasses, cp.pass.name)) {
            skippedPasses.push(cp.pass.name);
            continue;
          }
          rgRunSinglePass(state, device, encoder, cp, frameCtx, inlineTiming);
          executedPasses.push(cp.pass.name);
        }
        return { executedPasses, skippedPasses, passCount: executedPasses.length };
      },
      dispose: () => {
        if (state.disposed) return;
        state.disposed = true;
        rgReleaseOwned(state);
        state.externalTargets = Object.create(null);
        state.targetSlotMap = Object.create(null);
      },
      isDisposed: () => state.disposed,
    };
  }

  (window as any).__gosx_scene3d_rendergraph_wgpu_api = {
    compile,
    validateAcyclicOrder,
    createExecutor,
  };
})();
