import { SplatDeformWebGPUPass, type GaussianTetCage } from './splat-deform.ts';

export interface SplatImpulseEvent {
  objectId: string;
  tick: number;
  hitPoint: [number, number, number];
  impulse: [number, number, number];
  radius: number;
}

/** Optional same-encoder bridge from a deformable system's xyz buffer to splat rendering. */
export class SplatDeformBridge {
  readonly pass: SplatDeformWebGPUPass | null;
  readonly maxQueuedEvents: number;
  readonly maxEventsPerTick: number;
  readonly fallbackBuffer: any;
  private readonly pending: SplatImpulseEvent[] = [];
  private readonly cage: GaussianTetCage;
  private disposed = false;

  constructor(device: any, cage: GaussianTetCage, options: { persistent?: boolean; maxQueuedEvents?: number; maxEventsPerTick?: number } = {}) {
    this.cage = cage;
    this.maxQueuedEvents = Math.max(1, options.maxQueuedEvents ?? 256);
    this.maxEventsPerTick = Math.max(1, options.maxEventsPerTick ?? 32);
    this.pass = device?.createBuffer && device?.createComputePipeline ? new SplatDeformWebGPUPass(device, cage, options.persistent ?? true) : null;
    this.fallbackBuffer = null;
  }

  get outputBuffer(): any { return this.pass?.outputBuffer ?? this.fallbackBuffer; }

  enqueue(event: SplatImpulseEvent): boolean {
    if (this.disposed || !event || !event.objectId || !Number.isFinite(event.tick) || !Number.isFinite(event.radius) || event.radius <= 0 || event.hitPoint.length < 3 || event.impulse.length < 3) return false;
    if (this.pending.length >= this.maxQueuedEvents) this.pending.shift();
    this.pending.push({ ...event, hitPoint: [...event.hitPoint] as [number, number, number], impulse: [...event.impulse] as [number, number, number], radius: Math.max(1e-4, event.radius) });
    return true;
  }

  /** Events are compactly serialized for scene3d transport; callers apply nudges on solver state. */
  drainEvents(tick?: number): SplatImpulseEvent[] {
    const ready: SplatImpulseEvent[] = [], keep: SplatImpulseEvent[] = [];
    for (const event of this.pending) (tick === undefined || event.tick <= tick ? ready : keep).push(event);
    this.pending.length = 0;
    this.pending.push(...keep);
    return ready.slice(0, this.maxEventsPerTick);
  }

  afterStep(encoder: any, livePositionsBuffer: any, _objectId?: string): any {
    if (this.disposed || !this.pass || !encoder || !livePositionsBuffer) return this.fallbackBuffer;
    try { return this.pass.dispatch(encoder, livePositionsBuffer); } catch { return this.fallbackBuffer; }
  }

  encodeEvents(events: readonly SplatImpulseEvent[] = this.pending): Uint8Array {
    const enc = new TextEncoder();
    return enc.encode(JSON.stringify(events.slice(0, this.maxQueuedEvents)));
  }
  decodeEvents(bytes: Uint8Array): SplatImpulseEvent[] {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      if (!Array.isArray(parsed)) return [];
      return parsed.slice(0, this.maxQueuedEvents).filter((e: any) => e && typeof e.objectId === 'string' && Number.isFinite(e.tick) && Array.isArray(e.hitPoint) && Array.isArray(e.impulse) && Number.isFinite(e.radius)).map((e: any) => ({ objectId: e.objectId, tick: e.tick, hitPoint: e.hitPoint.slice(0, 3), impulse: e.impulse.slice(0, 3), radius: Math.max(1e-4, e.radius) }));
    } catch { return []; }
  }
  encodeKeyframe(livePositionsXYZ: Float32Array): Uint8Array {
    return new Uint8Array(livePositionsXYZ.buffer.slice(livePositionsXYZ.byteOffset, livePositionsXYZ.byteOffset + livePositionsXYZ.byteLength));
  }
  decodeKeyframe(bytes: Uint8Array): Float32Array {
    const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
    return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4)).slice();
  }
  keyframeJSON(livePositionsXYZ: Float32Array): string { return JSON.stringify({ version: 1, positions: Array.from(livePositionsXYZ) }); }
  dispose(): void { this.disposed = true; this.pending.length = 0; this.pass?.dispose(); }
}

export function applyGaussianImpulseNudge(positions: Float32Array, velocities: Float32Array, event: SplatImpulseEvent): void {
  const r2 = Math.max(event.radius * event.radius, 1e-8);
  for (let i = 0; i < positions.length / 3; i++) {
    const dx=positions[i*3]!-event.hitPoint[0], dy=positions[i*3+1]!-event.hitPoint[1], dz=positions[i*3+2]!-event.hitPoint[2];
    const w=Math.exp(-0.5*(dx*dx+dy*dy+dz*dz)/r2);
    for(let k=0;k<3;k++) velocities[i*3+k]=(velocities[i*3+k]??0)+event.impulse[k]!*w;
  }
}

export function encodeSplatImpulseEvents(events: readonly SplatImpulseEvent[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(events));
}
export function decodeSplatImpulseEvents(bytes: Uint8Array, maxEvents = 256): SplatImpulseEvent[] {
  try { const value=JSON.parse(new TextDecoder().decode(bytes)); return Array.isArray(value) ? value.slice(0,Math.max(0,maxEvents)) : []; } catch { return []; }
}
export function encodeSplatCageKeyframe(positions: Float32Array): Uint8Array {
  return new Uint8Array(positions.buffer.slice(positions.byteOffset, positions.byteOffset+positions.byteLength));
}
export function decodeSplatCageKeyframe(bytes: Uint8Array): Float32Array {
  const copy=bytes.slice(); return new Float32Array(copy.buffer,copy.byteOffset,Math.floor(copy.byteLength/4)).slice();
}
