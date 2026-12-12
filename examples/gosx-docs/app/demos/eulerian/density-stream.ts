export {};

const densityEvent = "eulerian:smoke";
const textureKey = "eulerian-smoke";
const nx = 96;
const ny = 136;
const cellCount = nx * ny;
const groupCount = cellCount / 4;
const packedSize = groupCount * 3;
const maskSize = Math.ceil(groupCount / 8);

interface Mount extends HTMLElement {
  __gosxScene3DHandle?: { applyDataTexture(bytes: Uint8Array): TextureWrite | Promise<TextureWrite> };
}

interface TextureWrite {
  applied: boolean;
}

interface Playback {
  mount: Mount;
  source: "live" | "experiment";
  handle: NonNullable<Mount["__gosxScene3DHandle"]>;
  current: Uint8Array;
  from: Uint8Array;
  target: Uint8Array;
  start: number;
  duration: number;
}

interface Experiment {
  panel: HTMLElement;
  button: HTMLButtonElement;
  form: HTMLFormElement;
  status: HTMLElement;
  worker: Worker;
  timeout: number;
  hasFrame: boolean;
  input: AbortController;
}

interface GoWASM {
  importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}

function installWorker(): void {
  const scope = globalThis as unknown as {
    addEventListener(type: "message", handler: (event: MessageEvent) => void, options: { once: boolean }): void;
    importScripts(url: string): void;
    postMessage(data: unknown): void;
    __gosx_standard_go_wasm_ctor?: new () => GoWASM;
  };
  scope.addEventListener("message", async ({ data }) => {
    try {
      scope.importScripts(data.shim);
      const Go = scope.__gosx_standard_go_wasm_ctor;
      if (!Go) throw new Error("Go worker runtime is unavailable");
      const go = new Go();
      const response = await fetch(data.wasm);
      if (!response.ok) throw new Error("Smoke solver could not load");
      const { instance } = await WebAssembly.instantiateStreaming(response, go.importObject);
      await go.run(instance);
    } catch {
      scope.postMessage({ error: true });
    }
  }, { once: true });
}

function decode(encoded: string): Uint8Array | undefined {
  if (encoded.length > packedSize / 3 * 4) return;
  let packed: string;
  try {
    packed = atob(encoded);
  } catch {
    return;
  }
  const sparse = packed.length !== packedSize;
  if (sparse && (packed.length < maskSize || (packed.length - maskSize) % 3 !== 0)) return;

  const result = new Uint8Array(cellCount);
  let input = sparse ? maskSize : 0;
  for (let group = 0; group < groupCount; group++) {
    if (sparse && !(packed.charCodeAt(group >>> 3) & (1 << (group & 7)))) continue;
    if (input + 3 > packed.length) return;
    const a = packed.charCodeAt(input++);
    const b = packed.charCodeAt(input++);
    const c = packed.charCodeAt(input++);
    const output = group * 4;
    result[output] = Math.round((a & 63) * 255 / 63);
    result[output + 1] = Math.round(((a >>> 6) | ((b & 15) << 2)) * 255 / 63);
    result[output + 2] = Math.round(((b >>> 4) | ((c & 3) << 4)) * 255 / 63);
    result[output + 3] = Math.round((c >>> 2) * 255 / 63);
  }
  if (input !== packed.length) return;
  return result;
}

function texelSources(): Uint16Array {
  // A single load holds the four density samples for bilinear filtering
  // on both of Scene3D's native backends.
  const sources = new Uint16Array(cellCount * 4);
  for (let y = 0; y < ny; y++) {
    const row0 = y * nx;
    const row1 = Math.min(y + 1, ny - 1) * nx;
    for (let x = 0; x < nx; x++) {
      const out = (row0 + x) * 4;
      const right = Math.min(x + 1, nx - 1);
      sources[out] = row0 + x;
      sources[out + 1] = row0 + right;
      sources[out + 2] = row1 + x;
      sources[out + 3] = row1 + right;
    }
  }
  return sources;
}

function textureFrame(): { bytes: Uint8Array; header: DataView; texels: Uint8Array } {
  // Native Scene3D GSXT write frame for a full RGBA8 rectangle.
  const key = new TextEncoder().encode(textureKey);
  const headerSize = 44;
  const dataStart = (headerSize + key.length + 3) & ~3;
  const bytes = new Uint8Array(dataStart + cellCount * 4);
  const header = new DataView(bytes.buffer, 0, dataStart);
  bytes.set([71, 83, 88, 84, 1]); // GSXT v1, write, RGBA8
  header.setUint32(16, nx, true);
  header.setUint32(20, ny, true);
  header.setUint32(32, nx, true);
  header.setUint32(36, ny, true);
  header.setUint16(40, key.length, true);
  bytes.set(key, headerSize);
  return { bytes, header, texels: bytes.subarray(dataStart) };
}

function install(): void {
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const sources = texelSources();
  const { bytes, header, texels } = textureFrame();
  const deleteFrame = bytes.slice(0, header.byteLength);
  const deleteHeader = new DataView(deleteFrame.buffer);
  deleteFrame[5] = 2; // GSXT delete
  deleteFrame.fill(0, 16, 40);
  let revision = 0;
  let frame = 0;
  let lastWrite = -Infinity;
  let playback: Playback | undefined;
  let waiting: { mount: Mount; target: Uint8Array; source: Playback["source"] } | undefined;
  let latestLive: { mount: Mount; encoded: string } | undefined;
  let experiment: Experiment | undefined;
  const ready = new MutationObserver(() => {
    const pending = waiting;
    const handle = pending?.mount.__gosxScene3DHandle;
    if (!pending || typeof handle?.applyDataTexture !== "function") return;
    stopWaiting();
    accept(pending.mount, handle, pending.target, pending.source);
  });

  function stopWaiting(): void {
    ready.disconnect();
    waiting = undefined;
  }

  function retire(state: Playback): void {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    deleteHeader.setBigUint64(8, BigInt(++revision), true);
    void Promise.resolve(state.handle.applyDataTexture(deleteFrame)).catch(() => {});
    playback = undefined;
  }

  document.addEventListener("gosx:navigation:state", () => {
    if (playback && !playback.mount.isConnected) retire(playback);
    if (waiting && !waiting.mount.isConnected) stopWaiting();
    if (latestLive && !latestLive.mount.isConnected) latestLive = undefined;
    if (experiment && !experiment.panel.isConnected) stopExperiment();
  });
  window.addEventListener("pagehide", () => stopExperiment());

  function present(state: Playback, now: number): void {
    for (let i = 0; i < texels.length; i++) texels[i] = state.current[sources[i]];
    header.setBigUint64(8, BigInt(++revision), true);
    lastWrite = now;
    void Promise.resolve(state.handle.applyDataTexture(bytes)).then((result) => {
      if (!result.applied || !state.mount.isConnected) return;
      const status = state.mount.parentElement?.querySelector<HTMLElement>(".eulerian-connection");
      if (status) status.hidden = true;
    }).catch(() => {
      if (playback === state) playback = undefined;
    });
  }

  function tick(now: number): void {
    frame = 0;
    const state = playback;
    if (!state) return;
    if (!state.mount.isConnected || state.mount.__gosxScene3DHandle !== state.handle) {
      retire(state);
      return;
    }
    const progress = motion.matches ? 1 : Math.min(1, Math.max(0, (now - state.start) / state.duration));
    if (now - lastWrite >= 32 || progress === 1) {
      for (let i = 0; i < cellCount; i++) {
        state.current[i] = Math.round(state.from[i] + (state.target[i] - state.from[i]) * progress);
      }
      present(state, now);
    }
    if (progress < 1) frame = requestAnimationFrame(tick);
  }

  document.addEventListener("gosx:hub:event", (event) => {
    const detail = (event as CustomEvent<{ event?: string; data?: { density6?: string } }>).detail;
    if (detail?.event !== densityEvent || typeof detail.data?.density6 !== "string") return;
    const mount = document.getElementById("eulerian-plume") as Mount | null;
    if (!mount) return;
    latestLive = { mount, encoded: detail.data.density6 };
    if (!experiment?.hasFrame) useDensity(mount, detail.data.density6, "live");
  });

  function useDensity(mount: Mount, encoded: string, source: Playback["source"]): void {
    if (mount.dataset.gosxScene3dRenderer === "unsupported") {
      stopWaiting();
      if (playback?.mount === mount) retire(playback);
      if (experiment) stopExperiment();
      return;
    }
    const target = decode(encoded);
    if (!target) return;
    const handle = mount.__gosxScene3DHandle;
    if (typeof handle?.applyDataTexture === "function") {
      stopWaiting();
      accept(mount, handle, target, source);
      return;
    }
    if (waiting?.mount !== mount) {
      ready.disconnect();
      ready.observe(mount, { attributes: true, attributeFilter: ["data-gosx-scene3d-command-ready"] });
    }
    // Each packet is a complete density field. Use the newest one on mount.
    waiting = { mount, target, source };
  }

  function accept(mount: Mount, handle: Playback["handle"], target: Uint8Array, source: Playback["source"]): void {
    const now = performance.now();
    const previous = playback?.handle === handle && playback.source === source ? playback : undefined;
    const snap = motion.matches || !previous;
    const from = previous?.current ?? target;
    const duration = previous ? Math.max(40, Math.min(120, now - previous.start)) : 100;
    playback = { mount, source, handle, from, target, current: snap ? target : from.slice(), start: now, duration };
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (snap) present(playback, now);
    else frame = requestAnimationFrame(tick);
  }

  function stopExperiment(message = "", restoreFocus = false): void {
    const local = experiment;
    if (!local) return;
    experiment = undefined;
    clearTimeout(local.timeout);
    local.input.abort();
    local.worker.terminate();
    local.form.hidden = true;
    local.button.hidden = false;
    local.button.disabled = false;
    local.status.textContent = message;
    local.status.hidden = !message;
    if (restoreFocus) local.button.focus();
    if (latestLive?.mount.isConnected && local.hasFrame) useDensity(latestLive.mount, latestLive.encoded, "live");
  }

  function updateExperiment(local: Experiment, reset = false): void {
    const settings: Record<string, number | boolean> = { reset };
    for (const input of local.form.querySelectorAll<HTMLInputElement>("input[type=range]")) {
      if (reset) input.value = input.defaultValue;
      const value = input.valueAsNumber;
      settings[input.name] = value;
      const readout = input.parentElement?.querySelector("output");
      if (readout) readout.textContent = value.toFixed(input.name === "curl" ? 1 : 2) + (input.name === "lift" ? "×" : "");
    }
    local.worker.postMessage(settings);
  }

  function installBrush(mount: Mount, local: Experiment): void {
    const options = { signal: local.input.signal };
    let last: { id: number; x: number; y: number } | undefined;
    function stroke(e: PointerEvent): void {
      const bounds = mount.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const x = (e.clientX - bounds.left) / bounds.width;
      const y = 1 - (e.clientY - bounds.top) / bounds.height;
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      const dx = last ? (x - last.x) * nx : 0;
      const dy = last ? (y - last.y) * ny : 0;
      const scale = 2.8 / Math.max(2, Math.hypot(dx, dy));
      local.worker.postMessage({ puff: true, x, y, vx: dx * scale, vy: last ? dy * scale : 1.8 });
      last = { id: e.pointerId, x, y };
    }
    mount.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary || e.button !== 0 || last) return;
      mount.setPointerCapture(e.pointerId);
      stroke(e);
    }, options);
    mount.addEventListener("pointermove", (e) => {
      if (last?.id === e.pointerId) stroke(e);
    }, options);
    mount.addEventListener("lostpointercapture", (e) => {
      if (last?.id === e.pointerId) last = undefined;
    }, options);
  }

  function startExperiment(button: HTMLButtonElement): void {
    const panel = button.closest<HTMLElement>(".eulerian-controls");
    const form = panel?.querySelector<HTMLFormElement>("form");
    const status = panel?.querySelector<HTMLElement>("[role=status]");
    const urls = panel?.dataset;
    if (experiment || !panel || !form || !status || !urls?.worker || !urls.wasm || !urls.wasmShim) return;
    const unavailable = "The local solver could not start. Live smoke is still available.";
    let worker: Worker;
    try {
      worker = new Worker(urls.worker);
    } catch {
      status.textContent = unavailable;
      status.hidden = false;
      return;
    }
    button.disabled = true;
    status.textContent = "Starting the local solver…";
    status.hidden = false;
    const timeout = window.setTimeout(() => stopExperiment(unavailable), 12_000);
    const local: Experiment = { panel, button, form, status, worker, timeout, hasFrame: false, input: new AbortController() };
    experiment = local;
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      if (experiment === local) stopExperiment(unavailable);
    });
    worker.addEventListener("message", ({ data }) => {
      if (experiment !== local) return;
      if (!panel.isConnected) { stopExperiment(); return; }
      if (data?.error) { stopExperiment(unavailable); return; }
      if (data?.ready) { updateExperiment(local); return; }
      const mount = document.getElementById("eulerian-plume") as Mount | null;
      if (!mount || typeof data?.density6 !== "string") return;
      if (!local.hasFrame) {
        local.hasFrame = true;
        clearTimeout(local.timeout);
        form.hidden = false;
        button.hidden = true;
        status.textContent = "Tap or drag on the smoke. Changes stay in this tab.";
        installBrush(mount, local);
        form.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
      }
      useDensity(mount, data.density6, "experiment");
    });
    worker.postMessage({ wasm: urls.wasm, shim: urls.wasmShim });
  }

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const start = event.target.closest<HTMLButtonElement>("[data-smoke-start]");
    if (start) startExperiment(start);
    const local = experiment;
    if (!local) return;
    if (local.form.contains(event.target.closest("[data-smoke-puff]"))) {
      local.worker.postMessage({ puff: true, x: .27, y: .48, vx: 2.4, vy: 1.5 });
    }
    if (local.form.contains(event.target.closest("[data-smoke-reset]"))) updateExperiment(local, true);
    if (local.form.contains(event.target.closest("[data-smoke-stop]"))) stopExperiment("", true);
  });
  document.addEventListener("input", (event) => {
    if (experiment && event.target instanceof Node && experiment.form.contains(event.target)) updateExperiment(experiment);
  });
}

// Enhanced navigation can load the same adapter again in one document.
if (typeof document === "undefined") {
  installWorker();
} else {
  const owner = document as Document & { __gosxEulerianDensityStream?: boolean };
  if (!owner.__gosxEulerianDensityStream) {
    owner.__gosxEulerianDensityStream = true;
    install();
  }
}
