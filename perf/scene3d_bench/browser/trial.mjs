// A fresh document drives exactly one backend, scene and measured run.
import { liveFixture } from './fixture.mjs';
import { installMeter } from './gpu-meter.mjs';
import { installTimer } from './gpu-timer.mjs';
import { summarize } from './measure.mjs';
import { classifyDevice } from './check-device.mjs';
import { createSoakMonitor } from './soak.mjs';
import { createSoakWindows } from './soak-windows.mjs';

const tick = () => new Promise(resolve => requestAnimationFrame(resolve));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function loadScript(path) {
  const script = document.createElement('script');
  script.src = path;
  await new Promise((ok, fail) => {
    script.onload = ok;
    script.onerror = () => fail(new Error('Could not load ' + path));
    document.head.append(script);
  });
}

function capture(canvas) {
  const image = document.createElement('canvas');
  image.width = canvas.width;
  image.height = canvas.height;
  const ctx = image.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0);
  return ctx.getImageData(0, 0, image.width, image.height).data;
}

function hasGeometry(data) {
  for (let i = 4; i < data.length; i += 4) {
    if (Math.abs(data[i] - data[0]) + Math.abs(data[i+1] - data[1]) + Math.abs(data[i+2] - data[2]) > 24) return true;
  }
  return false;
}

function encode(data) {
  let raw = '';
  for (let i = 0; i < data.length; i += 16384) raw += String.fromCharCode(...data.subarray(i, i+16384));
  return btoa(raw);
}

function glInfo(gl) {
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return { vendor: gl.getParameter(debug?.UNMASKED_VENDOR_WEBGL ?? gl.VENDOR),
    renderer: gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER) };
}

export async function trial({ spec, engine, scripts, warmup, frames, mode, durationMs, timing }, loadEngine) {
  const canvas = document.querySelector('#bench');
  canvas.width = spec.width;
  canvas.height = spec.height;
  const fixture = liveFixture(spec);
  const gpu = spec.backend === 'webgpu';
  const timer = gpu && timing ? installTimer() : null;
  const meter = installMeter();
  const monitor = createSoakMonitor();
  const soakWindows = durationMs > 0 ? createSoakWindows({ targetSeconds: durationMs / 1000 }) : null;
  let adapter;
  const begin = performance.now();
  try {
    for (const path of scripts) await loadScript(path);
    const { create } = loadEngine ? await loadEngine() : await import('/engine.js');
    const imported = performance.now();
    adapter = await create(canvas, spec, fixture);
    if (adapter.backend !== spec.backend) throw new Error('Selected ' + adapter.backend + ', requested ' + spec.backend);
    const gl = gpu ? null : canvas.getContext('webgl2');
    if (gpu ? !adapter.device || adapter.device !== globalThis.__benchDevice : !gl) {
      throw new Error('Could not verify the selected rendering device');
    }
    async function idle() {
      if (gpu) await adapter.device.queue.onSubmittedWorkDone();
      else gl.finish();
    }
    const ready = performance.now();
    // Verify an actual non-background frame. A completed shader request alone
    // does not mean a scene is visible.
    let retries = 0;
    for (;;) {
      const outcome = await adapter.frame(0);
      if (outcome !== 'pending' && outcome !== 'skipped' && outcome !== 'failed' && hasGeometry(capture(canvas))) break;
      if (performance.now() - ready > 30000 || ++retries > 180) {
        const m = meter.snapshot();
        const image = capture(canvas);
        throw new Error('No visible first frame after ' + retries + ' attempts (' + String(outcome) + ') ' +
          JSON.stringify({ submissions:m.submissions, pipelines:m.pipelines, pixel:[...image.slice(0,4)], errors:m.validationErrors.slice(-2), scoped:m.handledErrors.slice(-1), loss:m.deviceLosses }).slice(0,900));
      }
      await pause(16);
    }
    await idle();
    const firstFrameMs = performance.now() - begin;
    if (canvas.width !== spec.width || canvas.height !== spec.height) throw new Error('Canvas size changed');
    const identity = classifyDevice({ backend: spec.backend, ...(gpu ? meter.snapshot() : glInfo(gl)), userAgent: navigator.userAgent });
    for (let i = 0; i < warmup; i++) {
      await adapter.frame(i);
      if ((i + 1) % 8 === 0) await idle();
    }
    await idle();
    const initial = meter.snapshot();
    if (mode === 'presented') await tick();
    const start = performance.now();
    let previous = start, lastMonitor = 0, i = 0, lastLosses = initial.deviceLosses.length;
    const cpu = [], frame = [];
    let randomState = 0x6d2b79f5, lastObservation = -1;
    // Normal trials retain every observation. For duration-based runs, take
    // one uniform reservoir slot per frame so CPU and frame samples stay paired.
    function recordTiming(cpuMs, frameMs) {
      let slot = i - 1;
      if (soakWindows && i > 8192) {
        randomState ^= randomState << 13; randomState ^= randomState >>> 17; randomState ^= randomState << 5;
        slot = Math.floor((randomState >>> 0) / 4294967296 * i);
        if (slot >= 8192) return;
      }
      cpu[slot] = cpuMs;
      frame[slot] = frameMs;
    }
    function sample(elapsedMs, frameMs, cpuMs) {
      const m = meter.snapshot();
      monitor.push({ elapsedMs, frames: i, liveBytes: m.liveBytes, peakBytes: m.peakBytes,
        heapBytes: performance.memory?.usedJSHeapSize, deviceLosses: m.deviceLosses.length,
        validationErrors: m.validationErrors.length });
      if (soakWindows && elapsedMs > lastObservation) {
        soakWindows.observe({ elapsedMs, frameMs, cpuMs, memoryBytes: performance.memory?.usedJSHeapSize,
          residentBytes: m.liveBytes, deviceLost: m.deviceLosses.length > lastLosses });
        lastObservation = elapsedMs;
      }
      lastLosses = m.deviceLosses.length;
      lastMonitor = elapsedMs;
    }
    sample(0);
    do {

      const t0 = performance.now();
      const outcome = await adapter.frame(i);
      const t1 = performance.now();

      if (outcome === 'pending' || outcome === 'skipped' || outcome === 'failed') {
        await idle();
        const m = meter.snapshot();
        throw new Error('Incomplete measured frame ' + i + ' (' + outcome + ') ' +
          JSON.stringify({ errors:m.validationErrors.slice(-2), scoped:m.handledErrors.slice(-2), loss:m.deviceLosses, stats:adapter.stats?.() }).slice(0,980));
      }
      i++;
      if (mode === 'presented') await tick();
      else if (i % 8 === 0) await idle(); // bounded queue for uncapped throughput
      const now = performance.now();
      const delta = now - previous, elapsed = now - start;
      recordTiming(t1-t0, delta);
      if (elapsed - lastMonitor >= 5000) sample(elapsed, delta, t1-t0);
      else if (soakWindows && elapsed > lastObservation) {
        soakWindows.observe({ elapsedMs:elapsed, frameMs:delta, cpuMs:t1-t0 });
        lastObservation = elapsed;
      }
      previous = now;
    } while (i < frames || previous - start < durationMs);
    await idle();
    const elapsedMs = performance.now() - start;
    if (elapsedMs > lastMonitor) sample(elapsedMs);
    const final = meter.snapshot();
    if (gpu && final.submissions === initial.submissions) throw new Error('No measured GPU submissions');
    if (timer) {
      // Use the same deterministic frame indices without charging query
      // allocation and marker recording to the engine's CPU measurements.
      for (let j=0; j<Math.min(frames,120); j++) {
        timer.begin(j);
        let status;
        try { status = await adapter.frame(j); } finally { timer.end(); }
        if (['pending','skipped','failed'].includes(status)) throw new Error('Incomplete GPU replay frame ' + j);
        if ((j+1)%8===0) await idle();
      }
      await idle();
    }
    const stamps = timer ? await timer.resolve() : { ms:null, reason:gpu ? 'timing disabled' : 'WebGL2', passCount:0 };
    const captures = [];
    for (const index of ['animated','agents','camera'].includes(spec.kind) ? [0, 15, 30] : [0]) {
      await adapter.frame(index);
      const data = capture(canvas);
      if (!hasGeometry(data)) throw new Error('Blank verification frame');
      captures.push(encode(data));
    }
    await idle();
    const errors = meter.snapshot();
    if (errors.validationErrors.length || errors.deviceLosses.length) {
      throw new Error('GPU errors: ' + JSON.stringify([errors.validationErrors, errors.deviceLosses]).slice(0,800));
    }
    return { status:'ok', ...identity, device:identity.id, deviceInfo:gpu ? {
        vendor:final.vendor,architecture:final.architecture,description:final.description,fallback:final.fallback
      } : glInfo(gl), frames:i, cpu:summarize(cpu), frame:summarize(frame), gpu:stamps.ms ? summarize(stamps.ms) : null,
      gpuReason:stamps.reason, gpuSubmissionsTimed:stamps.passCount, selectedBackend:adapter.backend, elapsedMs, fps:i*1000/elapsedMs,
      handledErrors:errors.handledErrors, importMs:imported-begin, initMs:ready-imported, firstFrameMs, retries,
      submissions:final.submissions-initial.submissions, gpuAllocations:final.allocations-initial.allocations,
      peakBytes:final.peakBytes, liveBytes:final.liveBytes, residencyEstimate:final.estimate,
      compilerWaitMs:final.compilerWaitMs, pipelines:final.pipelines,
      timingSamples:cpu.length, soak:monitor.report(), ...(soakWindows ? { soakWindows: soakWindows.finish() } : {}), captures };
  } finally {
    timer?.dispose();
    await adapter?.dispose();
  }
}
