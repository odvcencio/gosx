// Page init script for mounted.mts. It runs before any GoSX script, owns
// requestAnimationFrame so that the runner decides when a frame happens, and
// counts WebGPU work. It must stay self-contained: Playwright sends only the
// function source to the page.
export function installCounters(): void {
  const g = globalThis as any;
  const counts: Record<string, number> = {};
  const labels = new Set<string>();
  const errors: string[] = [];
  let adapter = '';
  let fallback = false;
  let device: any = null;
  let secondViewport = false;
  const add = (name: string, n = 1) => { counts[name] = (counts[name] || 0) + n; };
  const note = (kind: string, label: unknown) => { if (typeof label === 'string' && label) labels.add(kind + ':' + label); };
  const wrap = (owner: any, name: string, before: (self: any, args: any[]) => void, after?: (result: any, args: any[], self: any) => any) => {
    const original = owner?.prototype?.[name];
    if (typeof original !== 'function') return;
    owner.prototype[name] = function (...args: any[]) {
      before(this, args);
      const result = Reflect.apply(original, this, args);
      return after ? after(result, args, this) : result;
    };
  };

  let queued: { id: number; run: (now: number) => void }[] = [];
  let nextID = 1;
  g.requestAnimationFrame = (run: (now: number) => void) => { queued.push({ id: nextID, run }); return nextID++; };
  g.cancelAnimationFrame = (id: number) => { queued = queued.filter((q) => q.id !== id); };

  // A render bundle's draws count each time a pass executes it, direct and
  // indirect ones apart.
  type Draws = { draws: number; indirectDraws: number };
  const bundleDraws = new WeakMap<object, Draws>();
  const encoderDraws = new WeakMap<object, Draws>();
  const pipelineLabels = new WeakMap<object, string>();
  for (const [kind, names] of [['draws', ['draw', 'drawIndexed']], ['indirectDraws', ['drawIndirect', 'drawIndexedIndirect']]] as const) {
    for (const name of names) {
      wrap(g.GPURenderPassEncoder, name, () => add(kind));
      wrap(g.GPURenderBundleEncoder, name, (self) => {
        const seen = encoderDraws.get(self) || { draws: 0, indirectDraws: 0 };
        seen[kind]++;
        encoderDraws.set(self, seen);
      });
    }
  }
  wrap(g.GPURenderBundleEncoder, 'finish', () => {}, (bundle, _args, self) => { bundleDraws.set(bundle, encoderDraws.get(self) || { draws: 0, indirectDraws: 0 }); return bundle; });
  wrap(g.GPURenderPassEncoder, 'executeBundles', (_self, args) => {
    for (const bundle of args[0]) for (const [kind, n] of Object.entries(bundleDraws.get(bundle) || {})) if (n) add(kind, n as number);
  });
  wrap(g.GPURenderPassEncoder, 'setViewport', (_self, args) => { if (args[0] > 0 && args[2] > 0) secondViewport = true; });
  for (const owner of [g.GPURenderPassEncoder, g.GPUComputePassEncoder, g.GPURenderBundleEncoder]) {
    wrap(owner, 'setPipeline', (_self, args) => note('pipeline', pipelineLabels.get(args[0]) || args[0]?.label));
  }
  wrap(g.GPUComputePassEncoder, 'dispatchWorkgroups', () => add('dispatches'));
  wrap(g.GPUComputePassEncoder, 'dispatchWorkgroupsIndirect', () => add('dispatches'));
  wrap(g.GPUCommandEncoder, 'beginRenderPass', (_self, args) => { add('renderPasses'); note('pass', args[0]?.label); });
  wrap(g.GPUCommandEncoder, 'beginComputePass', (_self, args) => { add('computePasses'); note('pass', args[0]?.label); });
  wrap(g.GPUQueue, 'submit', () => add('submits'));
  wrap(g.GPUQueue, 'writeBuffer', (_self, args) => {
    add('bufferUploads');
    const [, , data, dataOffset = 0, size] = args;
    // Offsets and sizes are in elements for typed arrays, else in bytes.
    const element = data?.BYTES_PER_ELEMENT || 1;
    add('bufferUploadBytes', size !== undefined ? size * element : data.byteLength - dataOffset * element);
  });
  wrap(g.GPUQueue, 'writeTexture', (_self, args) => { add('textureUploads'); add('textureUploadBytes', args[1]?.byteLength || 0); });
  wrap(g.GPUQueue, 'copyExternalImageToTexture', () => add('textureUploads'));
  for (const name of ['createRenderPipeline', 'createComputePipeline', 'createRenderPipelineAsync', 'createComputePipelineAsync']) {
    wrap(g.GPUDevice, name, () => add('pipelines'), (result, args) => {
      const remember = (p: any) => { if (p && args[0]?.label) pipelineLabels.set(p, args[0].label); return p; };
      return typeof result?.then === 'function' ? result.then(remember) : remember(result);
    });
  }
  wrap(g.GPUDevice, 'createBuffer', (_self, args) => { add('buffersCreated'); add('bufferBytesCreated', args[0]?.size || 0); });
  wrap(g.GPUDevice, 'createTexture', () => add('texturesCreated'));
  wrap(g.GPUDevice, 'createBindGroup', () => add('bindGroupsCreated'));
  wrap(g.GPUAdapter, 'requestDevice', () => {}, async (promise, _args, self) => {
    const info = self.info || {};
    adapter = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ');
    fallback = !!(self.isFallbackAdapter || info.isFallbackAdapter);
    device = await promise;
    device.addEventListener('uncapturederror', (e: any) => { if (errors.length < 4) errors.push(String(e.error?.message || e.error).slice(0, 300)); });
    return device;
  });

  g.__bench = {
    // pump runs the queued frame callbacks and returns their CPU time, or null
    // when nothing asked for a frame.
    pump(): number | null {
      const run = queued;
      queued = [];
      const start = performance.now();
      for (const q of run) q.run(start);
      return run.length ? performance.now() - start : null;
    },
    async idle() { await device?.queue.onSubmittedWorkDone(); },
    device: () => device,
    snapshot() {
      return { counts: { ...counts }, labels: [...labels], errors: errors.slice(), adapter, fallback, secondViewport,
        drew: (counts.draws || 0) + (counts.indirectDraws || 0) > 0 };
    },
  };
}
