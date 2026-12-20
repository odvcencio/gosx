export type FrameGraphResourceKind = "texture" | "buffer";

export interface FrameGraphResource {
  readonly name: string;
  readonly kind: FrameGraphResourceKind;
  /** Required allocation size in bytes. Texture sizes can be calculated by the caller. */
  readonly byteSize: number;
  /** Transient resources may share an allocation when their lifetimes do not overlap. Defaults to true. */
  readonly transient?: boolean;
  /** Imported resources have no producer pass and are not allocated by this graph. */
  readonly external?: boolean;
  /** Resources with different allocation classes are never aliased. Defaults to kind. */
  readonly allocationClass?: string;
}

export interface FrameGraphPass {
  readonly name: string;
  readonly reads?: readonly string[];
  readonly writes?: readonly string[];
  readonly dependsOn?: readonly string[];
  /** Keeps the pass alive even when none of its outputs are requested. */
  readonly sideEffect?: boolean;
}

export interface FrameGraphCompileOptions {
  /** Resources whose producers should be retained. Side-effect passes are always retained. */
  readonly outputs?: readonly string[];
}

export interface ResourceLifetime {
  readonly firstPass: number;
  readonly lastPass: number;
}

export interface ResourceAllocation {
  readonly slot: number;
  readonly byteSize: number;
  readonly transient: boolean;
}

export interface FrameGraphTelemetry {
  readonly passCount: number;
  readonly culledPassCount: number;
  readonly resourceCount: number;
  readonly logicalBytes: number;
  readonly allocatedBytes: number;
  readonly aliasedBytesSaved: number;
  readonly allocationCount: number;
}

export interface FrameGraphPlan {
  readonly passes: readonly FrameGraphPass[];
  readonly order: readonly string[];
  readonly culledPasses: readonly string[];
  readonly lifetimes: ReadonlyMap<string, ResourceLifetime>;
  readonly allocations: ReadonlyMap<string, ResourceAllocation>;
  readonly telemetry: FrameGraphTelemetry;
}

interface AllocationSlot {
  readonly id: number;
  readonly kind: FrameGraphResourceKind;
  readonly allocationClass: string;
  readonly transient: boolean;
  byteSize: number;
  lastPass: number;
}

/** A declarative, backend-independent planner for WebGPU frame passes and resources. */
export class WebGPUFrameGraph {
  private readonly resources = new Map<string, FrameGraphResource>();
  private readonly passes = new Map<string, FrameGraphPass>();

  registerResource(resource: FrameGraphResource): this {
    if (!resource.name) throw new Error("Frame graph resource name must not be empty");
    if (this.resources.has(resource.name)) throw new Error(`Duplicate frame graph resource: ${resource.name}`);
    if (!Number.isSafeInteger(resource.byteSize) || resource.byteSize < 0) {
      throw new Error(`Resource ${resource.name} must have a non-negative safe-integer byteSize`);
    }
    this.resources.set(resource.name, { ...resource });
    return this;
  }

  registerPass(pass: FrameGraphPass): this {
    if (!pass.name) throw new Error("Frame graph pass name must not be empty");
    if (this.passes.has(pass.name)) throw new Error(`Duplicate frame graph pass: ${pass.name}`);
    this.passes.set(pass.name, {
      ...pass,
      reads: [...(pass.reads ?? [])],
      writes: [...(pass.writes ?? [])],
      dependsOn: [...(pass.dependsOn ?? [])],
    });
    return this;
  }

  compile(options: FrameGraphCompileOptions = {}): FrameGraphPlan {
    const passList = [...this.passes.values()];
    const passIndex = new Map(passList.map((pass, index) => [pass.name, index]));
    const producers = new Map<string, string>();
    const dependencies = new Map(passList.map((pass) => [pass.name, new Set<string>()]));

    for (const pass of passList) {
      for (const name of [...(pass.reads ?? []), ...(pass.writes ?? [])]) {
        if (!this.resources.has(name)) throw new Error(`Pass ${pass.name} references unknown resource: ${name}`);
      }
      for (const name of pass.writes ?? []) {
        const previous = producers.get(name);
        if (previous) throw new Error(`Resource ${name} has multiple producers: ${previous} and ${pass.name}`);
        producers.set(name, pass.name);
      }
      for (const dependency of pass.dependsOn ?? []) {
        if (!this.passes.has(dependency)) throw new Error(`Pass ${pass.name} depends on unknown pass: ${dependency}`);
        dependencies.get(pass.name)?.add(dependency);
      }
    }

    for (const pass of passList) {
      for (const name of pass.reads ?? []) {
        const producer = producers.get(name);
        if (producer) dependencies.get(pass.name)?.add(producer);
        else if (!this.resources.get(name)?.external) {
          throw new Error(`Resource ${name} read by ${pass.name} has no producer and is not external`);
        }
      }
    }
    for (const output of options.outputs ?? []) {
      if (!this.resources.has(output)) throw new Error(`Unknown frame graph output: ${output}`);
    }

    const fullOrder = this.topologicalOrder(passList, dependencies, passIndex);
    const retained = new Set<string>();
    const pending = passList
      .filter((pass) => pass.sideEffect || (options.outputs ?? []).some((output) => producers.get(output) === pass.name))
      .map((pass) => pass.name);
    while (pending.length > 0) {
      const name = pending.pop();
      if (name === undefined || retained.has(name)) continue;
      retained.add(name);
      for (const dependency of dependencies.get(name) ?? []) pending.push(dependency);
    }

    const order = fullOrder.filter((name) => retained.has(name));
    const activePasses = order.map((name) => this.passes.get(name) as FrameGraphPass);
    const activeResources = new Set<string>();
    const lifetimes = new Map<string, ResourceLifetime>();
    for (let index = 0; index < activePasses.length; index += 1) {
      const pass = activePasses[index];
      for (const name of [...(pass.reads ?? []), ...(pass.writes ?? [])]) {
        activeResources.add(name);
        const previous = lifetimes.get(name);
        lifetimes.set(name, {
          firstPass: previous ? Math.min(previous.firstPass, index) : index,
          lastPass: previous ? Math.max(previous.lastPass, index) : index,
        });
      }
    }

    const allocations = new Map<string, ResourceAllocation>();
    const slots: AllocationSlot[] = [];
    const activeResourceNames = [...activeResources].sort((left, right) => {
      const a = lifetimes.get(left) as ResourceLifetime;
      const b = lifetimes.get(right) as ResourceLifetime;
      return a.firstPass - b.firstPass || left.localeCompare(right);
    });
    for (const name of activeResourceNames) {
      const resource = this.resources.get(name) as FrameGraphResource;
      if (resource.external) continue;
      const transient = resource.transient !== false;
      const lifetime = lifetimes.get(name) as ResourceLifetime;
      let slot = transient
        ? slots.find((candidate) => candidate.transient
          && candidate.kind === resource.kind
          && candidate.allocationClass === (resource.allocationClass ?? resource.kind)
          && candidate.lastPass < lifetime.firstPass)
        : undefined;
      if (slot) {
        slot.lastPass = lifetime.lastPass;
        slot.byteSize = Math.max(slot.byteSize, resource.byteSize);
      } else {
        slot = {
          id: slots.length,
          kind: resource.kind,
          allocationClass: resource.allocationClass ?? resource.kind,
          transient,
          byteSize: resource.byteSize,
          lastPass: lifetime.lastPass,
        };
        slots.push(slot);
      }
      allocations.set(name, { slot: slot.id, byteSize: resource.byteSize, transient });
    }

    const logicalBytes = [...activeResourceNames]
      .map((name) => this.resources.get(name) as FrameGraphResource)
      .filter((resource) => !resource.external)
      .reduce((total, resource) => total + resource.byteSize, 0);
    const allocatedBytes = slots.reduce((total, slot) => total + slot.byteSize, 0);
    const transientLogicalBytes = [...activeResourceNames]
      .map((name) => this.resources.get(name) as FrameGraphResource)
      .filter((resource) => !resource.external && resource.transient !== false)
      .reduce((total, resource) => total + resource.byteSize, 0);
    const transientAllocatedBytes = slots
      .filter((slot) => slot.transient)
      .reduce((total, slot) => total + slot.byteSize, 0);

    return {
      passes: activePasses,
      order,
      culledPasses: passList.filter((pass) => !retained.has(pass.name)).map((pass) => pass.name),
      lifetimes,
      allocations,
      telemetry: {
        passCount: activePasses.length,
        culledPassCount: passList.length - activePasses.length,
        resourceCount: activeResources.size,
        logicalBytes,
        allocatedBytes,
        aliasedBytesSaved: transientLogicalBytes - transientAllocatedBytes,
        allocationCount: slots.length,
      },
    };
  }

  private topologicalOrder(
    passList: readonly FrameGraphPass[],
    dependencies: ReadonlyMap<string, ReadonlySet<string>>,
    passIndex: ReadonlyMap<string, number>,
  ): string[] {
    const indegree = new Map(passList.map((pass) => [pass.name, dependencies.get(pass.name)?.size ?? 0]));
    const dependents = new Map(passList.map((pass) => [pass.name, [] as string[]]));
    for (const [pass, prerequisites] of dependencies) {
      for (const prerequisite of prerequisites) dependents.get(prerequisite)?.push(pass);
    }
    const ready = passList.filter((pass) => indegree.get(pass.name) === 0).map((pass) => pass.name);
    const order: string[] = [];
    while (ready.length > 0) {
      ready.sort((left, right) => (passIndex.get(left) ?? 0) - (passIndex.get(right) ?? 0));
      const name = ready.shift();
      if (name === undefined) break;
      order.push(name);
      for (const dependent of dependents.get(name) ?? []) {
        const remaining = (indegree.get(dependent) ?? 0) - 1;
        indegree.set(dependent, remaining);
        if (remaining === 0) ready.push(dependent);
      }
    }
    if (order.length !== passList.length) {
      const cycle = passList.filter((pass) => (indegree.get(pass.name) ?? 0) > 0).map((pass) => pass.name);
      throw new Error(`Frame graph contains a dependency cycle: ${cycle.join(" -> ")}`);
    }
    return order;
  }
}

export function createWebGPUFrameGraph(): WebGPUFrameGraph {
  return new WebGPUFrameGraph();
}

export const createFrameGraph = createWebGPUFrameGraph;
export default WebGPUFrameGraph;
