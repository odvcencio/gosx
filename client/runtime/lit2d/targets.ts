const LIT_FORMAT_BYTES: Readonly<Record<LitFormat, number>> = {
  rgba8unorm: 4, rg8unorm: 2, r8unorm: 1, rgba16float: 8, rg16float: 4,
  r16float: 2, rgba32float: 16, r32float: 4, depth24plus: 4, rg11b10ufloat: 4,
};

// Targets are allocated on demand, never a full high-tier graph at mount time.
class LitTargets {
  private readonly live = new Map<string, LitTarget>();
  private closed = false;
  bytes = 0;
  private readonly driver: Pick<LitDriver, "facts" | "createTarget">;
  constructor(driver: Pick<LitDriver, "facts" | "createTarget">) { this.driver = driver; }
  allocate(name: string, spec: LitTargetSpec): LitTarget {
    if (this.closed) throw new Error("lit2d: allocator disposed");
    const facts = this.driver.facts;
    for (const size of [spec.width, spec.height]) {
      if (!Number.isSafeInteger(size) || size < 1 || size > facts.maxTextureSize) throw new Error("lit2d: invalid target size for " + name);
    }
    if (!Object.prototype.hasOwnProperty.call(LIT_FORMAT_BYTES, spec.format)) throw new Error("lit2d: unknown target format");
    if (!spec.sampledOnly && spec.format.includes("float") && !facts.floatTargets) throw new Error("lit2d: float render targets unavailable (flat tier only)");
    if (spec.format === "rg11b10ufloat" && !facts.rg11b10Renderable) throw new Error("lit2d: rg11b10ufloat is not renderable; use rgba16float");
    const old = this.live.get(name);
    if (old && old.width === spec.width && old.height === spec.height && old.format === spec.format && !!old.sampledOnly === !!spec.sampledOnly) return old;
    // Allocate first: a failed resize leaves the previous resource usable.
    const target = this.driver.createTarget(name, spec);
    this.release(name);
    this.live.set(name, target); this.bytes += target.bytes;
    return target;
  }
  get(name: string): LitTarget {
    const target = this.live.get(name);
    if (!target) throw new Error("lit2d: unknown target " + name);
    return target;
  }
  specs(): readonly (LitTargetSpec & { name: string })[] {
    return Array.from(this.live.values(), t => ({ name: t.name, width: t.width, height: t.height, format: t.format, ...(t.sampledOnly ? { sampledOnly: true } : {}) }));
  }
  release(name: string): void {
    const target = this.live.get(name);
    if (target) { this.live.delete(name); this.bytes -= target.bytes; target.destroy(); }
  }
  dispose(): void { for (const name of this.live.keys()) this.release(name); this.closed = true; }
}
