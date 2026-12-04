interface Window { __museumResolveTimings: {at: number; ms: number}[] }
// Probe only selected resolve passes, in a separate run from frame timings.
(() => {
  type Slot = {queries: GPUQuerySet; resolved: GPUBuffer; read: GPUBuffer; busy: boolean};
  type Probe = {encoder: GPUCommandEncoder; slot: Slot; at: number};
  const encoderDevices = new WeakMap<GPUCommandEncoder, GPUDevice>(), renderPasses = new WeakMap<GPURenderPassEncoder, Probe>();
  const probesByEncoder = new WeakMap<GPUCommandEncoder, Probe>(), probesByCommandBuffer = new WeakMap<GPUCommandBuffer, Probe>(), devices = new WeakMap<GPUDevice, {frame: number; slots: Slot[]}>();
  const measurements: {at: number; ms: number}[] = [];
  const createEncoder = GPUDevice.prototype.createCommandEncoder;
  const beginRender = GPUCommandEncoder.prototype.beginRenderPass;
  const end = GPURenderPassEncoder.prototype.end;
  const finish = GPUCommandEncoder.prototype.finish;
  const submit = GPUQueue.prototype.submit;

  GPUDevice.prototype.createCommandEncoder = function(...args) {
    const encoder = createEncoder.apply(this, args);
    encoderDevices.set(encoder, this);
    return encoder;
  };
  GPUCommandEncoder.prototype.beginRenderPass = function(desc) {
    const device = encoderDevices.get(this);
    if (desc.label !== 'gosx-taa-resolve' || desc.timestampWrites || !device?.features.has('timestamp-query')) {
      return beginRender.call(this, desc);
    }
    let state = devices.get(device);
    if (!state) {
      state = {frame: 0, slots: Array.from({length: 3}, () => ({
        queries: device.createQuerySet({type: 'timestamp', count: 2}),
        resolved: device.createBuffer({size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC}),
        read: device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ}),
        busy: false,
      }))};
      devices.set(device, state);
    }
    const slot = state.frame++ % 16 === 5 ? state.slots.find(s => !s.busy) : null;
    if (!slot) return beginRender.call(this, desc);
    slot.busy = true;
    const pass = beginRender.call(this, {...desc, timestampWrites: {
      querySet: slot.queries, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1,
    }});
    renderPasses.set(pass, {encoder: this, slot, at: performance.now()});
    return pass;
  };
  GPURenderPassEncoder.prototype.end = function() {
    const result = end.call(this);
    const record = renderPasses.get(this);
    if (record) {
      const {encoder, slot} = record;
      encoder.resolveQuerySet(slot.queries, 0, 2, slot.resolved, 0);
      encoder.copyBufferToBuffer(slot.resolved, 0, slot.read, 0, 16);
      probesByEncoder.set(encoder, record);
    }
    return result;
  };
  GPUCommandEncoder.prototype.finish = function(...args) {
    const command = finish.apply(this, args);
    const record = probesByEncoder.get(this);
    if (record) probesByCommandBuffer.set(command, record);
    return command;
  };
  GPUQueue.prototype.submit = function(commands) {
    const result = submit.call(this, commands);
    for (const command of commands) {
      const record = probesByCommandBuffer.get(command);
      if (!record) continue;
      const {slot, at} = record;
      slot.read.mapAsync(GPUMapMode.READ).then(() => {
        const stamps = new BigUint64Array(slot.read.getMappedRange());
        if (stamps[1] > stamps[0]) measurements.push({at, ms: Number(stamps[1] - stamps[0]) / 1e6});
        slot.read.unmap();
      }).catch(() => {}).finally(() => { slot.busy = false; });
    }
    return result;
  };
  window.__museumResolveTimings = measurements;
})();
