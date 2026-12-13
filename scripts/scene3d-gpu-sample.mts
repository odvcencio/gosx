declare type GPUQuerySet = any;
declare type GPUBuffer = any;
declare type GPUTexture = any;
declare type GPUTextureView = any;
declare type GPUDevice = any;
declare type GPUQueue = any;
declare type GPUAdapter = any;
declare type GPUAdapterInfo = any;
declare type GPUErrorEvent = any;
declare type GPURenderPassColorAttachment = any;
declare type GPUCanvasContext = any;
declare const GPUTextureUsage: any;
declare const GPUBufferUsage: any;
declare const GPUMapMode: any;
declare const GPUAdapter: any;
declare const GPUQueue: any;
declare const GPUCanvasContext: any;
// Playwright: page.addInitScript(installGPUProbe), then
// await page.evaluate(() => window.__gpuBench.start()); // timed (default)
// await page.evaluate(() => window.__gpuBench.start(false)); // untimed: no per-submit timestamps/fences
// const report = await page.evaluate(async () => window.__gpuBench.stop());
export function installGPUProbe(): void {
  const w = window as unknown as Record<string, unknown>;
  if (w.__gpuBench) return;

  type Stats = { samples: number; p50Ms: number | null; p95Ms: number | null };
  type Slot = {
    busy: boolean;
    querySet: GPUQuerySet;
    resolve: GPUBuffer;
    read: GPUBuffer;
    texture: GPUTexture;
    view: GPUTextureView;
  };

  const MAX_SLOTS = 32;
  const errors: string[] = [];
  const fail = (e: unknown) => {
    errors.push(e instanceof Error ? e.message : String(e));
    if (errors.length > 50) errors.splice(0, errors.length - 50);
  };
  const stats = (xs: number[]): Stats => {
    if (!xs.length) return { samples: 0, p50Ms: null, p95Ms: null };
    const s = [...xs].sort((a, b) => a - b);
    const pick = (p: number) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
    return { samples: s.length, p50Ms: pick(50), p95Ms: pick(95) };
  };

  let sampling = false;
  // timing=false selects an untimed run (see start()): no per-submit
  // timestamp markers and no onSubmittedWorkDone fences are added, so the
  // measured cadence is not perturbed by extra GPU commands or waits.
  let timing = true;
  let startedAt = 0;
  let submits = 0;
  let adapterInfo: unknown = null;
  let backing: { width: number; height: number } | null = null;
  let rafHandle = 0;
  let rafTick = 0;
  let lastFrameTick = -1;
  let lastFrameAt: number | null = null;
  const frameTimes: number[] = [];
  const frameIntervals: number[] = [];
  // gpuSpans are spans per submitted command buffer, not per frame: a
  // frame may submit zero, one or several buffers (shadow, main, post,
  // ...), and each submit gets its own begin/end timestamp pair. Do not
  // divide by frame count or interpret a span as frame GPU time.
  const gpuSpans: number[] = [];
  let invalidGpuSpans = 0;
  const queueLatencies: number[] = [];
  const outstanding = new Set<Promise<void>>();
  const track = (p: Promise<unknown>) => {
    const q: Promise<void> = Promise.resolve(p).then(() => {}, fail);
    outstanding.add(q);
    void q.finally(() => outstanding.delete(q));
  };

  const deviceInfo = new Map<GPUDevice, { timestamp: boolean }>();
  const queueDevice = new Map<GPUQueue, GPUDevice>();
  const slotsByDevice = new Map<GPUDevice, Slot[]>();
  const newSlot = (device: GPUDevice): Slot | null => {
    try {
      // Apple Chrome returns zero for every timestamp in an empty compute
      // pass, so each marker is a 1x1 render pass clearing this texture.
      // Keep the texture alive alongside its view for the slot's lifetime.
      const texture = device.createTexture({
        size: { width: 1, height: 1 },
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      return {
        busy: false,
        querySet: device.createQuerySet({ type: "timestamp", count: 2 }),
        resolve: device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
        read: device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
        texture,
        view: texture.createView(),
      };
    } catch (e) { fail(e); return null; }
  };
  const slotFor = (device: GPUDevice): Slot | null => {
    const slots = slotsByDevice.get(device) ?? [];
    slotsByDevice.set(device, slots);
    let slot = slots.find((s) => !s.busy);
    if (!slot && slots.length < MAX_SLOTS) {
      slot = newSlot(device) ?? undefined;
      if (slot) slots.push(slot);
    }
    return slot ?? null;
  };

  const origRequestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (descriptor: any) {
    const has = (this as GPUAdapter).features?.has("timestamp-query");
    let device: GPUDevice;
    if (has) {
      const features = [...new Set([...(descriptor?.requiredFeatures ?? []), "timestamp-query"])];
      try { device = await origRequestDevice.call(this, { ...descriptor, requiredFeatures: features }); }
      catch (e) { fail(e); device = await origRequestDevice.call(this, descriptor); }
    } else {
      device = await origRequestDevice.call(this, descriptor);
    }
    try {
      const a = this as GPUAdapter & { info?: GPUAdapterInfo };
      const info = a.info ?? (await a.requestAdapterInfo?.().catch(() => null)) ?? null;
      adapterInfo = info ? {
        vendor: info.vendor,
        architecture: info.architecture,
        description: info.description,
        isFallbackAdapter: info.isFallbackAdapter,
      } : null;
    } catch (e) { fail(e); }
    deviceInfo.set(device, { timestamp: has && device.features?.has("timestamp-query") });
    queueDevice.set(device.queue, device);
    device.addEventListener?.("uncapturederror", (e: any) => fail((e as GPUErrorEvent).error?.message ?? "device error"));
    return device;
  };

  const origSubmit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (buffers: any) {
    if (!sampling) return origSubmit.call(this, buffers);
    submits++;
    // Untimed mode: submit untouched and stop there. Retaining the submit
    // count plus the canvas/RAF cadence below gives submits, FPS and
    // pacing without timestamp-write passes (extra GPU commands) or
    // onSubmittedWorkDone fences altering the workload being measured.
    if (!timing) return origSubmit.call(this, buffers);
    const device = queueDevice.get(this);
    const slot = device && deviceInfo.get(device)?.timestamp ? slotFor(device) : null;
    let submittedAt = performance.now();
    if (!slot || !device) {
      // No timestamp slot free (or no timestamp-capable device): still
      // submit the caller's buffers unchanged, and still measure queue
      // latency asynchronously via onSubmittedWorkDone instead of
      // dropping this submit from the latency samples.
      const result = origSubmit.call(this, buffers);
      track(this.onSubmittedWorkDone().then(() => {
        queueLatencies.push(performance.now() - submittedAt);
      }));
      return result;
    }
    slot.busy = true;
    const colorAttachments: GPURenderPassColorAttachment[] = [{ view: slot.view, loadOp: "clear", clearValue: [0, 0, 0, 0], storeOp: "store" }];
    const beginEnc = device.createCommandEncoder();
    beginEnc.beginRenderPass({
      colorAttachments,
      timestampWrites: { querySet: slot.querySet, endOfPassWriteIndex: 0 },
    }).end();
    const beginMarker = beginEnc.finish();
    const endEnc = device.createCommandEncoder();
    endEnc.beginRenderPass({
      colorAttachments,
      timestampWrites: { querySet: slot.querySet, beginningOfPassWriteIndex: 1 },
    }).end();
    endEnc.resolveQuerySet(slot.querySet, 0, 2, slot.resolve, 0);
    endEnc.copyBufferToBuffer(slot.resolve, 0, slot.read, 0, 16);
    const endMarker = endEnc.finish();
    submittedAt = performance.now();
    origSubmit.call(this, [beginMarker, ...buffers, endMarker]);
    track((async () => {
      try {
        await slot.read.mapAsync(GPUMapMode.READ);
        const v = new BigUint64Array(slot.read.getMappedRange());
        // Zero (e.g. Apple Chrome's empty-pass markers) or reversed spans
        // are not GPU times: exclude them and count them instead of
        // letting a false zero/reversed value into the stats.
        if (v[1] > v[0]) gpuSpans.push(Number(v[1] - v[0]) / 1e6);
        else invalidGpuSpans++;
        slot.read.unmap();
      } finally { slot.busy = false; }
    })());
    track(this.onSubmittedWorkDone().then(() => {
      queueLatencies.push(performance.now() - submittedAt);
    }));
  };

  // Frame cadence is sampled at canvas acquisition (getCurrentTexture),
  // i.e. when the app obtains the texture it will draw into for a frame.
  // That is not physical display: it says nothing about vsync, scanout,
  // presentation honouring, or frames dropped after acquisition, so the
  // resulting FPS/interval stats are acquisition cadence, not displayed-
  // frame cadence. It is deliberately independent of GPU timestamps --
  // the RAF loop below ticks even in untimed mode, giving a separate,
  // untimed cadence measurement with no extra GPU commands per submit.
  const origGetTexture = GPUCanvasContext.prototype.getCurrentTexture;
  GPUCanvasContext.prototype.getCurrentTexture = function () {
    const tex = origGetTexture.call(this);
    if (sampling && rafTick !== lastFrameTick) {
      lastFrameTick = rafTick;
      const now = performance.now();
      frameTimes.push(now);
      if (lastFrameAt !== null) frameIntervals.push(now - lastFrameAt);
      lastFrameAt = now;
      backing = { width: tex.width, height: tex.height };
    }
    return tex;
  };

  const rafLoop = () => {
    if (!sampling) return;
    rafTick++;
    rafHandle = requestAnimationFrame(rafLoop);
  };

  w.__gpuBench = {
    // start(timing = true): pass false (or { timing: false }) for an
    // untimed run -- submit count, FPS and canvas pacing are still
    // collected, but per-submit timestamps/fences are disabled.
    start(arg: boolean | { timing?: boolean } = true) {
      timing = typeof arg === "boolean" ? arg : (arg?.timing ?? true);
      sampling = true;
      startedAt = performance.now();
      submits = 0;
      // Reset backing so a run that renders nothing (or whose first
      // getCurrentTexture has not happened yet) cannot report the
      // previous run's canvas size.
      backing = null;
      frameTimes.length = frameIntervals.length = gpuSpans.length = queueLatencies.length = 0;
      invalidGpuSpans = 0;
      lastFrameAt = null; lastFrameTick = -1; rafTick = 0;
      rafHandle = requestAnimationFrame(rafLoop);
    },
    async stop() {
      sampling = false;
      cancelAnimationFrame(rafHandle);
      const durationMs = performance.now() - startedAt;
      const fps = durationMs > 0 ? (frameTimes.length * 1000) / durationMs : null;
      while (outstanding.size) await Promise.allSettled([...outstanding]);
      const fi = stats(frameIntervals);
      return {
        durationMs,
        timing,
        gpuSpanMs: stats(gpuSpans),
        invalidGpuSpans,
        queueLatencyMs: stats(queueLatencies),
        frames: {
          count: frameTimes.length,
          intervalP50Ms: fi.p50Ms,
          intervalP95Ms: fi.p95Ms,
          fps,
          backing,
        },
        submits,
        adapterInfo,
        timestampQuery: [...deviceInfo.values()].some((d) => d.timestamp),
        errors: [...errors],
      };
    },
  };
}
