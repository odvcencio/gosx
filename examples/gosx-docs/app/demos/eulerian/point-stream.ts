export {};

export {};

const eventName = "eulerian:dye";
const stride = 7;
const pointLimit = 4096;

interface PointPatch {
  count?: number;
  positions?: Float32Array;
  sizes: Float32Array;
}

interface PointMount extends HTMLElement {
  __gosxScene3DHandle?: { applyLive(event: string, data: PointPatch): Promise<unknown> };
}

interface Playback {
  owner: PointMount;
  handle: NonNullable<PointMount["__gosxScene3DHandle"]>;
  byPosition: Map<number, number>;
  current: Float32Array;
  from: Float32Array;
  to: Float32Array;
  start: number;
  duration: number;
}

function mount(): PointMount | null {
  return document.getElementById("eulerian-plume") as PointMount | null;
}

function packedPointKey(x: number, y: number, z: number): number {
  // Three signed millimetre coordinates fit in an exact 48-bit key.
  return (x + 32768) * 4294967296 + (y + 32768) * 65536 + (z + 32768);
}

function decode(text: string): DataView | null {
  if (text.length > Math.ceil(pointLimit * stride / 3) * 4) return null;
  try {
    const bytes = Uint8Array.from(atob(text), ch => ch.charCodeAt(0));
    if (bytes.length % stride === 0 && bytes.length / stride <= pointLimit) {
      return new DataView(bytes.buffer);
    }
  } catch {
    // A malformed frame leaves the visible plume intact.
  }
  return null;
}

function install(): void {
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let playback: Playback | undefined;
  let frame = 0;

  function apply(current: Playback, patch: PointPatch): void {
    current.handle.applyLive(eventName, patch).catch(() => {
      if (playback === current) playback = undefined;
    });
  }

  function tick(now: number): void {
    frame = 0;
    const current = playback;
    if (!current || !current.owner.isConnected || current.owner.__gosxScene3DHandle !== current.handle) {
      playback = undefined;
      return;
    }
    const progress = reducedMotion.matches ? 1 : Math.min(1, Math.max(0, (now - current.start) / current.duration));
    for (let index = 0; index < current.current.length; index++) {
      current.current[index] = current.from[index] + (current.to[index] - current.from[index]) * progress;
    }
    // The native Live patch refreshes the WebGPU and WebGL point buffers.
    apply(current, { sizes: current.current });
    if (progress < 1) frame = requestAnimationFrame(tick);
  }

  document.addEventListener("gosx:hub:event", (event) => {
    const detail = (event as CustomEvent<{ event?: string; data?: { points16?: string } }>).detail;
    if (detail?.event !== eventName || typeof detail.data?.points16 !== "string") return;
    const owner = mount();
    const handle = owner?.__gosxScene3DHandle;
    if (!owner || !handle) return;
    const view = decode(detail.data.points16);
    if (!view) return;

    const count = view.byteLength / stride;
    const positions = new Float32Array(count * 3);
    const from = new Float32Array(count);
    const to = new Float32Array(count);
    const byPosition = new Map<number, number>();
    const previous = playback?.handle === handle ? playback : undefined;
    const snap = reducedMotion.matches || !previous || count === 0;
    // Each record contains int16 XYZ millimetres and a uint8 quarter-pixel size.
    for (let index = 0; index < count; index++) {
      const offset = index * stride;
      const x = view.getInt16(offset, true);
      const y = view.getInt16(offset + 2, true);
      const z = view.getInt16(offset + 4, true);
      positions[index * 3] = x / 1000;
      positions[index * 3 + 1] = y / 1000;
      positions[index * 3 + 2] = z / 1000;
      to[index] = view.getUint8(offset + 6) / 4;
      const key = packedPointKey(x, y, z);
      const oldIndex = previous?.byPosition.get(key);
      from[index] = snap ? to[index] : oldIndex === undefined ? 0 : previous?.current[oldIndex] ?? 0;
      byPosition.set(key, index);
    }
    const start = performance.now();
    const duration = previous ? Math.max(48, Math.min(150, start - previous.start)) : 100;
    playback = { owner, handle, byPosition, current: from.slice(), from, to, start, duration };
    if (frame) cancelAnimationFrame(frame);
    apply(playback, { count, positions, sizes: from });
    frame = snap ? 0 : requestAnimationFrame(tick);
  });
}

// Enhanced GoSX navigation can load this adapter again in the same document.
const ownerDocument = document as Document & { __gosxEulerianPointStream?: boolean };
if (!ownerDocument.__gosxEulerianPointStream) {
  ownerDocument.__gosxEulerianPointStream = true;
  install();
}
