// Measured-frame-time quality governor for the render-only Lit2D path.
// Quality numbers follow render/lit2d: high=1, medium=2, low=3, flat=4.
export type LitQualityTier = 1 | 2 | 3 | 4;

export interface LitQualityConfig {
  displayIntervalMs: number;
  initialTier: LitQualityTier;
  floorTier?: LitQualityTier;
  ceilingTier?: LitQualityTier;
  windowFrames?: number;
  downWindows?: number;
  windowMs?: number;
  upAfterMs?: number;
}

export interface LitQualityUpdate {
  tier: LitQualityTier;
  changed: boolean;
  resetGIHistory: boolean;
}

const unchanged = (tier: LitQualityTier): LitQualityUpdate => ({ tier, changed: false, resetGIHistory: false });

/**
 * A wall-clock governor. Feed only intervals for displayed frames; returned
 * resetGIHistory is true exactly when the caller must invalidate accumulated GI.
 */
export class LitQualityController {
  readonly floor: LitQualityTier;
  readonly ceiling: LitQualityTier;
  readonly windowFrames: number;
  readonly downWindows: number;
  readonly windowMs: number;
  readonly upAfterMs: number;
  private tier: LitQualityTier;
  private threshold: number;
  private readonly slowMs: number;
  private best = Number.POSITIVE_INFINITY;
  private now = 0;
  private frames = 0;
  private slow = 0;
  private span = 0;
  private sum = 0;
  private slowWindows = 0;
  private good = 0;
  private held = 0;
  private holdEnd = 0;
  private skip = true;

  constructor(config: LitQualityConfig) {
    if (!Number.isFinite(config.displayIntervalMs) || config.displayIntervalMs <= 0) throw new RangeError("lit2d: invalid display interval");
    const floor = config.floorTier ?? 4, ceiling = config.ceilingTier ?? 1;
    if (floor < 1 || floor > 4 || ceiling < 1 || ceiling > 4 || ceiling > floor) throw new RangeError("lit2d: invalid quality bounds");
    const windowFrames = config.windowFrames ?? 120, downWindows = config.downWindows ?? 2;
    const windowMs = config.windowMs ?? 2000, upAfterMs = config.upAfterMs ?? 20000;
    if (!Number.isSafeInteger(windowFrames) || windowFrames < 0 || !Number.isSafeInteger(downWindows) || downWindows < 0 || !Number.isFinite(windowMs) || windowMs < 0 || !Number.isFinite(upAfterMs) || upAfterMs < 0) throw new RangeError("lit2d: invalid quality governor settings");
    this.floor = floor;
    this.ceiling = ceiling;
    this.windowFrames = Math.max(3, windowFrames || 120);
    this.downWindows = downWindows || 2;
    this.windowMs = windowMs || 2000;
    this.upAfterMs = upAfterMs || 20000;
    this.tier = Math.max(ceiling, Math.min(floor, config.initialTier)) as LitQualityTier;
    this.slowMs = config.displayIntervalMs * 1.11;
    this.threshold = this.slowMs;
    this.hold(30);
  }

  get currentTier(): LitQualityTier { return this.tier; }

  /** Ignore the next displayed interval after a visibility transition. */
  hidden(): void { this.skip = true; }

  /** Exclude short periods after scene changes or quality transitions. */
  hold(frames: number): void {
    if (!Number.isFinite(frames) || frames <= 0) return;
    this.held = Math.max(this.held, Math.ceil(frames));
    this.holdEnd = Math.max(this.holdEnd, this.now + (750 * frames) / 45);
  }

  frame(intervalMs: number): LitQualityUpdate {
    if (Number.isFinite(intervalMs) && intervalMs > 0) this.now += intervalMs;
    if (this.skip) { this.skip = false; return unchanged(this.tier); }
    if (!Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > 20000) return unchanged(this.tier);
    if (this.held > 0) {
      if (this.now < this.holdEnd) { this.held--; return unchanged(this.tier); }
      this.held = 0;
    }

    this.frames++;
    this.span += intervalMs;
    this.sum += Math.min(intervalMs, 250);
    if (intervalMs > this.threshold) this.slow++;
    if (this.frames < 3 || (this.frames < this.windowFrames && this.span < this.windowMs)) return unchanged(this.tier);

    const average = this.span / this.frames;
    const cappedAverage = this.sum / this.frames;
    if (this.tier >= this.floor && cappedAverage < this.best) this.best = cappedAverage;
    this.threshold = Number.isFinite(this.best) ? Math.max(this.slowMs, this.best * 1.3) : this.slowMs;
    const slowWindow = this.slow > this.frames * 0.1;
    const completedSpan = this.span;
    this.frames = this.slow = 0;
    this.span = this.sum = 0;
    if (!slowWindow) {
      this.slowWindows = 0;
      this.good += completedSpan;
      return unchanged(this.tier);
    }
    this.good = 0;
    this.slowWindows++;
    if (this.slowWindows < this.downWindows || this.tier >= this.floor) return unchanged(this.tier);

    this.slowWindows = 0;
    this.tier = Math.min(this.floor, this.tier + 1) as LitQualityTier;
    this.threshold = Math.max(this.threshold, Math.min(average, 250) * 1.3);
    this.held = 0;
    this.hold(45);
    return { tier: this.tier, changed: true, resetGIHistory: true };
  }

  /** The Go governor probes upward only at a scene boundary after sustained good time. */
  newScene(): LitQualityUpdate {
    this.frames = this.slow = 0;
    this.span = this.sum = 0;
    this.slowWindows = 0;
    this.held = 0;
    this.holdEnd = 0;
    if (this.tier > this.ceiling && this.good >= this.upAfterMs) {
      this.good = 0;
      this.tier = (this.tier - 1) as LitQualityTier;
      this.hold(45);
      return { tier: this.tier, changed: true, resetGIHistory: true };
    }
    this.hold(45);
    return unchanged(this.tier);
  }
}

export function litNewQualityController(config: LitQualityConfig): LitQualityController {
  return new LitQualityController(config);
}
