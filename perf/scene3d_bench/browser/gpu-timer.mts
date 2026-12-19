export function installTimer() {
  const MAX_PASSES = 2048; // Two writes per pass, 4096 queries per WebGPU query set.
  const frames = [];
  let current = null;
  let adapterSeen = false;
  let unsupported = false;
  let device = null;
  let querySet = null;
  let passCount = 0;
  let failure = null;
  const installed = new WeakSet();

  const instrumentDevice = (value) => {
    device = value;
    if (!value || installed.has(value)) return value;
    installed.add(value);
    if (!value.features || !value.features.has('timestamp-query')) {
      unsupported = true;
      return value;
    }
    try {
      querySet = value.createQuerySet({ type: 'timestamp', count: MAX_PASSES * 2 });
      // Bracket the submitted command buffers without touching the engine's
      // passes or its own timestamp writes. Only the independent GPU replay
      // uses these markers. CPU and presentation measurements stay separate.
      const queue = value.queue;
      const submit = queue.submit;
      function marker(index, first) {
        const encoder = value.createCommandEncoder({label:"benchmark timestamp"});
        const timestampWrites = first
          ? { querySet, endOfPassWriteIndex:index }
          : { querySet, beginningOfPassWriteIndex:index };
        encoder.beginComputePass({timestampWrites}).end();
        return encoder.finish();
      }
      queue.submit = function (buffers) {
        if (!current) return Reflect.apply(submit, this, [buffers]);
        if (passCount === MAX_PASSES) {
          current.invalid = 'timestamp query pool overflow';
          return Reflect.apply(submit, this, [buffers]);
        }
        const base = passCount++ * 2;
        current.queries.push(base);
        const start = marker(base, true), stop = marker(base + 1, false);
        return Reflect.apply(submit, this, [[start, ...buffers, stop]]);
      };
    } catch (error) {
      failure = `timestamp instrumentation failed: ${error && error.message || error}`;
    }
    return value;
  };

  try {
    const gpu = globalThis.navigator && globalThis.navigator.gpu;
    if (!gpu || typeof gpu.requestAdapter !== 'function') unsupported = true;
    else {
      const requestAdapter = gpu.requestAdapter;
      gpu.requestAdapter = function (...args) {
        return Reflect.apply(requestAdapter, this, args).then((adapter) => {
          if (!adapter) { unsupported = true; return adapter; }
          adapterSeen = true;
          let supports = false;
          try { supports = !!adapter.features && adapter.features.has('timestamp-query'); } catch (_) {}
          if (!supports) { unsupported = true; return adapter; }
          const requestDevice = adapter.requestDevice;
          adapter.requestDevice = function (options = {}) {
            const opts = options || {};
            const features = new Set(opts.requiredFeatures || []);
            features.add('timestamp-query');
            return Reflect.apply(requestDevice, this, [{ ...opts, requiredFeatures: [...features] }]).then(instrumentDevice);
          };
          return adapter;
        });
      };
    }
  } catch (_) { unsupported = true; }

  return {
    begin(index) { current = { index, queries: [], invalid: null }; frames.push(current); },
    end() { current = null; },
    async resolve() {
      const unavailable = (reason) => ({ ms: null, reason, passCount });
      if (failure) return unavailable(failure);
      if (!adapterSeen || unsupported || !querySet || !device) return unavailable('timestamp-query unsupported or no WebGPU device');
      if (frames.some((frame) => frame.invalid)) return unavailable(frames.find((frame) => frame.invalid).invalid);
      const measured = frames.filter((frame) => frame.queries.length);
      if (frames.some((frame) => !frame.queries.length)) return unavailable('incomplete: measured frame has no timestamped submissions');
      if (!measured.length) return unavailable('incomplete: no measured frames');
      let resolveBuffer, readBuffer;
      try {
        await device.queue.onSubmittedWorkDone();
        const count = passCount * 2;
        const bytes = count * 8;
        resolveBuffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        readBuffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = device.createCommandEncoder();
        encoder.resolveQuerySet(querySet, 0, count, resolveBuffer, 0);
        encoder.copyBufferToBuffer(resolveBuffer, 0, readBuffer, 0, bytes);
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();
        await readBuffer.mapAsync(GPUMapMode.READ);
        const values = new BigUint64Array(readBuffer.getMappedRange().slice(0));
        const output = frames.map((frame) => {
          let total = 0;
          for (const base of frame.queries) {
            const start = values[base], end = values[base + 1];
            if (end <= start) throw new Error('timestamp results are disjoint or incomplete');
            total += Number(end - start) / 1e6;
          }
          return total;
        });
        readBuffer.unmap();
        return { ms: output, reason: '', passCount };
      } catch (error) {
        return unavailable(`timestamp readback failed: ${error && error.message || error}`);
      } finally {
        readBuffer?.destroy();
        resolveBuffer?.destroy();
        querySet?.destroy();
        querySet = null;
      }
    },
    dispose() {
      current = null;
      try { if (querySet) querySet.destroy(); } catch (_) {}
      querySet = null; device = null;
    },
  };
}
