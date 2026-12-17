// WebGPU executor of the Elio graph runner (see elio-graph.ts).
//
// Each kernel pass is one compute pass in the frame's command encoder (the renderer calls runner.run before the main
// pass). A graph buffer is a storage buffer of `count` elements; a graph texture is a storage texture whose mip
// level a binding names. Pipelines come from host.create (wgpuCreateValidatedPipeline) labelled
// gosx-elio-<graph>-<kernel>: nothing is encoded until every pipeline has validated, and a rejected pipeline
// disables the graph through the host's pass guard (the pipeline-recovery module maps the label to the optional
// pass "elioGraph"), never the renderer. Uniform blocks follow the WGSL layout in the kernel's metadata, one buffer
// per pass so queued writes cannot overwrite each other.
(function () {
  const ELEMENT_BYTES: any = { "f32": 4, "u32": 4, "i32": 4, "vec2<f32>": 8, "vec2f": 8, "vec2<u32>": 8, "vec2<i32>": 8, "vec3<f32>": 12, "vec3f": 12, "vec3<u32>": 12, "vec3<i32>": 12, "vec4<f32>": 16, "vec4f": 16, "vec4<u32>": 16, "vec4<i32>": 16, "mat4x4<f32>": 64, "mat4f": 64 };

  function destroyOwned(owned: any[], keep = 0) {
    while (owned.length > keep) owned.pop().destroy?.();
  }

  function make(ctx: any): any {
    const owned: any[] = [];
    try {
      return prepare(ctx, owned);
    } catch (error) {
      destroyOwned(owned);
      throw error;
    }
  }

  function prepare(ctx: any, owned: any[]): any {
    const device = ctx.host.device, graph = ctx.graph, K = ctx.module.kernels, host = ctx.host;
    if (!device) throw Object.assign(new Error("no device"), { fallback: "no-device" });
    const prefix = "gosx-elio-" + ctx.label + "-";
    const resources: any = Object.create(null), pipelines: any = Object.create(null), layouts: any = Object.create(null);
    const views = new Map(); // whole-texture export views retain their identity
    const state = { disposed: false };
    let seq = 0;
    const exported: any = {};
    for (const k of Object.keys(graph.exports || {})) exported[graph.exports[k]] = true;
    const queue = device.queue;
    const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, UNIFORM = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;

    for (const r of graph.resources) {
      if (r.kind === "buffer") {
        let buffer = host.externalBuffers && host.externalBuffers[r.name];
        if (!buffer) {
          const elemBytes = r.elementBytes || r.stride || ELEMENT_BYTES[r.elementType] || 16;
          const size = Math.max(16, Math.ceil(r.count * elemBytes / 4) * 4);
          let usage = STORAGE;
          const u = Array.isArray(r.usage) ? r.usage : (typeof r.usage === "string" ? [r.usage] : []);
          if (u.includes("vertex")) usage |= GPUBufferUsage.VERTEX;
          if (u.includes("indirect")) usage |= GPUBufferUsage.INDIRECT;
          if (u.includes("uniform")) usage |= GPUBufferUsage.UNIFORM;
          buffer = device.createBuffer({ label: prefix + r.name, size: size, usage: usage });
          owned.push(buffer);
        }
        resources[r.name] = { name: r.name, id: ++seq, buffer: buffer };
      } else {
        let texture = host.externalTextures && host.externalTextures[r.name];
        if (!texture) {
          texture = device.createTexture({ label: prefix + r.name, size: [r.width, r.height, 1], format: r.format, mipLevelCount: r.mipLevels || 1,
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
          owned.push(texture);
        }
        resources[r.name] = { name: r.name, id: ++seq, texture: texture, w: r.width, h: r.height, levels: r.mipLevels || 1, format: r.format, levelViews: [] };
      }
    }

    function layoutEntries(bindings: any[]): any[] {
      return bindings.map(function (b: any) {
        const e: any = { binding: b.binding, visibility: GPUShaderStage.COMPUTE };
        if (b.kind === "uniform") e.buffer = { type: "uniform" };
        else if (b.kind === "storage-read") e.buffer = { type: "read-only-storage" };
        else if (b.kind === "storage-rw") e.buffer = { type: "storage" };
        else if (b.kind === "sampled-texture" || b.kind === "texture") e.texture = { sampleType: "unfilterable-float", viewDimension: "2d" }; // textureLoad only, so any float format binds
        else e.storageTexture = { access: "write-only", format: b.format, viewDimension: "2d" };
        return e;
      });
    }
    // One pipeline per (kernel, entry point); a kernel's entry points share its bind group layout.
    for (const step of ctx.steps) {
      const pass = step.pass;
      if (!pass) continue;
      if (pass.type !== "kernel") throw new Error("elio-graph: pass " + pass.name + ": " + pass.type + " passes exist only on webgl2");
      const key = pass.kernel + "/" + pass.entry;
      if (pipelines[key]) continue;
      const kernel = K[ctx.kernelKey(pass.kernel)];
      const bgl = layouts[pass.kernel] || (layouts[pass.kernel] = device.createBindGroupLayout({ label: prefix + pass.kernel, entries: layoutEntries(kernel.bindings) }));
      const module = device.createShaderModule({ label: prefix + pass.kernel, code: kernel.wgsl });
      const handle = host.create(device, "compute", { label: prefix + pass.kernel, layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        compute: { module: module, entryPoint: pass.entry } });
      pipelines[key] = { handle: handle, layout: bgl, kernel: kernel };
    }
    function validated(p: any): any {
      const v = host.validation && host.validation.get(p.handle);
      if (v && (v.failed || v.error) && !state.disposed) {
        const msg = String(v.error || v.message || "pipeline validation failed");
        if (ctx.onFail) ctx.onFail(Object.assign(new Error(msg), { fallback: "pipeline-failed" }));
        return null;
      }
      return !v || v.ready === true ? (v && v.pipeline) || p.handle : null;
    }

    const plans = ctx.steps.map(function (step: any) {
      const pass = step.pass, noUniform = function (name: string): never { throw new Error("elio-graph: pass " + pass.name + " has no uniform block " + name); };
      const p = pipelines[pass.kernel + "/" + pass.entry];
      const blocks = (pass.uniforms || []).map(function (u: any) {
        const lay = p.kernel.uniforms.find(function (x: any) { return x.name === u.name; });
        if (!lay) noUniform(u.name);
        const size = Math.max(16, Math.ceil(lay.size / 16) * 16), buf = new ArrayBuffer(size);
        const buffer = device.createBuffer({ label: prefix + pass.name + "-" + u.name, size: size, usage: UNIFORM });
        owned.push(buffer);
        return { name: u.name, layout: lay, values: u.values, buffer: buffer, constant: ctx.isStatic(u.values), written: false, scratch: { buf: buf, u8: new Uint8Array(buf), view: new DataView(buf) } };
      });
      const bindings = p.kernel.bindings.map(function (b: any) {
        if (b.kind === "uniform") {
          const block = blocks.find(function (x: any) { return x.name === b.name; });
          if (!block) noUniform(b.name);
          return { slot: b.binding, uniform: { buffer: block.buffer } };
        }
        const bound = pass.bindings.find(function (x: any) { return x.name === b.name; });
        if (!bound) throw new Error("elio-graph: pass " + pass.name + " does not bind " + b.name);
        return { slot: b.binding, name: bound.resource, level: bound.level || 0 };
      });
      return { pass, p, blocks, bindings, groups: new Map() };
    });

    // Pass bindings and their mips are static. frameSwaps changes only the
    // resource identities, so a cached group costs no texture views.
    function bindGroup(plan: any): any {
      let key = "";
      for (const b of plan.bindings) if (!b.uniform) key += resources[b.name].id + "|";
      let g = plan.groups.get(key);
      if (g) return g;
      const entries = plan.bindings.map(function (b: any) {
        if (b.uniform) return { binding: b.slot, resource: b.uniform };
        const r = resources[b.name];
        if (r.buffer) return { binding: b.slot, resource: { buffer: r.buffer } };
        const view = r.levelViews[b.level] ||= r.texture.createView({ baseMipLevel: b.level, mipLevelCount: 1 });
        return { binding: b.slot, resource: view };
      });
      g = device.createBindGroup({ label: prefix + plan.pass.name, layout: plan.p.layout, entries });
      plan.groups.set(key, g);
      return g;
    }

    function exchange(pairs: any[]): void { for (const pair of pairs) { const a = resources[pair[0]]; resources[pair[0]] = resources[pair[1]]; resources[pair[1]] = a; } }


    // GPU time of the graph: one query set stamps the start of the first compute pass that runs and the end of the last, the two stamps are
    // resolved into a buffer, copied into a ring of three mappable buffers, and read a frame or two later (a result is never awaited).
    // It exists when the device offers timestamp-query and the host does not opt out with host.timing = false.
    const RING = 3, TIME_SAMPLES = 120;
    let timing: any = null;
    if (host.timing === true && device.features && device.features.has && device.features.has("timestamp-query")) {
      const beforeTiming = owned.length;
      try {
        const slots: any[] = [];
        const querySet = device.createQuerySet({ label: prefix + "time", type: "timestamp", count: 2 });
        owned.push(querySet);
        const resolve = device.createBuffer({ label: prefix + "time-resolve", size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        owned.push(resolve);
        for (let i = 0; i < RING; i++) { const b = device.createBuffer({ label: prefix + "time-" + i, size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }); owned.push(b); slots.push({ buffer: b, state: "free" }); }
        timing = { querySet: querySet, resolve: resolve, slots: slots, samples: [] as number[], ms: null as any };
      } catch (_e) { destroyOwned(owned, beforeTiming); }
    }
    const feedSnapshots = new Map<string, any[]>();

    function byteEqual(a: Uint8Array, b: Uint8Array | null): boolean {
      if (!b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }

    function pollTiming(): void {
      if (!timing) return;
      for (const slot of timing.slots) {
        if (slot.state !== "copied") continue;
        slot.state = "mapping";
        slot.buffer.mapAsync(1 /* GPUMapMode.READ */).then(function () {
          if (state.disposed || slot.state !== "mapping") return;
          const t = new BigUint64Array(slot.buffer.getMappedRange().slice(0, 16));
          slot.buffer.unmap();
          slot.state = "free";
          if (t[1] > t[0]) {
            timing.ms = Number(t[1] - t[0]) / 1e6;
            timing.samples.push(timing.ms);
            if (timing.samples.length > TIME_SAMPLES) timing.samples.shift();
          }
        }, function () { slot.state = "free"; });
      }
    }
    function stampPass(encoder: any, which: string, write: any): void {
      encoder.beginComputePass({ label: prefix + "time-" + which, timestampWrites: Object.assign({ querySet: timing.querySet }, write) }).end();
    }
    function recordTiming(encoder: any): void {
      const slot = timing.slots.find(function (x: any) { return x.state === "free"; });
      encoder.resolveQuerySet(timing.querySet, 0, 2, timing.resolve, 0);
      if (!slot) return; // every staging buffer is still in flight: skip this frame's copy
      encoder.copyBufferToBuffer(timing.resolve, 0, slot.buffer, 0, 16);
      slot.state = "copied";
    }

    const lost = device.lost && device.lost.then ? device.lost : null;
    function onDeviceLost(): void { if (ctx.onFail) ctx.onFail(Object.assign(new Error("WebGPU device lost"), { fallback: "device-lost" })); dispose(); }
    if (lost) lost.then(onDeviceLost, onDeviceLost);

    function dispose(): void {
      if (state.disposed) return;
      state.disposed = true;
      destroyOwned(owned);
      for (const plan of plans) plan.groups.clear();
      views.clear();
    }

    return {
      isReady: function () {
        if (state.disposed) return false;
        for (const k of Object.keys(pipelines)) if (!validated(pipelines[k])) return false;
        return true;
      },
      run: function (params: any, frame: any, changed: any) {
        const encoder = frame.encoder;
        if (!encoder) throw new Error("elio-graph: a webgpu frame needs frame.encoder");
        for (const r of graph.resources) if (r.feed) {
          const data = params[r.feed];
          const prior = feedSnapshots.get(r.name);
          let changed = !prior || prior.length !== data.length;
          if (!changed) for (let i = 0; i < data.length; i++) if (prior[i] !== data[i]) { changed = true; break; }
          if (changed) {
            queue.writeBuffer(resources[r.name].buffer, 0, data);
            feedSnapshots.set(r.name, Array.from(data));
          }
        }
        pollTiming();
        const running = plans.filter(function (plan: any) { return ctx.holds(plan.pass.when, params, changed); });
        // With GPU timing on, the graph's passes always run in a command buffer of their own (even if host.inlineTiming is set) and the
        // two stamps go on empty passes outside it. On Metal (Apple M4 Pro, Chrome 157) a command buffer that holds many compute passes
        // and any timestampWrites (this graph's, !host.inlineTiming fallback, or the renderer's frame stamps) fails with "Insufficient Memory"
        // and loses the device. Also isolate large (>= 64 passes) unstamped compute graphs so they never ride inside a timestamped frame encoder.
        const timed = !!timing && running.length > 0;
        const isolateHeavy = !timed && running.length >= 64 && (!!host.inlineTiming || !!(device.features && device.features.has && device.features.has("timestamp-query")));
        const splitEncoder = timed || isolateHeavy;
        const target = splitEncoder ? device.createCommandEncoder({ label: prefix + "graph" }) : encoder;
        if (timed) {
          const first = device.createCommandEncoder({ label: prefix + "time-begin" });
          stampPass(first, "begin", { beginningOfPassWriteIndex: 0 });
          queue.submit([first.finish()]);
        }
        running.forEach(function (plan: any) {
          const pass = plan.pass;
          for (const b of plan.blocks) {
            if (b.constant && b.written) continue;
            ctx.pack(b.layout, b.values, params, pass.name, b.scratch);
            if (!byteEqual(b.scratch.u8, b.lastBytes)) {
              queue.writeBuffer(b.buffer, 0, b.scratch.u8);
              b.lastBytes = b.scratch.u8.slice();
            }
            b.written = true;
          }
          const cp = target.beginComputePass({ label: prefix + pass.name });
          cp.setPipeline(validated(plan.p)); cp.setBindGroup(0, bindGroup(plan));
          cp.dispatchWorkgroups(pass.dispatch[0], pass.dispatch[1] || 1, pass.dispatch[2] || 1);
          cp.end();
        });
        if (splitEncoder) {
          queue.submit([target.finish()]);
        }
        if (timed) {
          stampPass(encoder, "end", { endOfPassWriteIndex: 1 });
          recordTiming(encoder);
        }
        exchange(graph.frameSwaps || []);
        return true;
      },
      // export names the texture a surface binds: its view, size and mip count as of now.
      export: function (name: string) {
        const r = resources[graph.exports[name]];
        if (r && r.buffer) return { buffer: r.buffer };
        if (!r) return null;
        let view = views.get(r.texture);
        if (!view) { view = r.texture.createView(); views.set(r.texture, view); }
        return { texture: r.texture, view: view, width: r.w, height: r.h, levels: r.levels };
      },
      // gpuTiming reports the graph's GPU milliseconds (null without timestamp-query): the latest sample and the last 120.
      gpuTiming: function () { return timing ? { ms: timing.ms, samples: timing.samples.slice() } : null; },
      dispose: dispose,
    };
  }

  window.__gosx_elio_graph.executors.webgpu = make;
})();
