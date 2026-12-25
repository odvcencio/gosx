  // Pipeline validation, frame submission and device guards for the WebGPU renderer.
  // wgpuSameItems reports whether two arrays hold the same items, compared by identity.
  function wgpuSameItems(a: any[], b: any[]) {
    if (!a || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // wgpuPackElioSkinVertices packs the Elio skin kernel's input: per vertex, position, normalized weights, clamped joint
  // indices, normal and tangent, 72 bytes. src is [positions, joints, weights, normals, tangents]; padding vertices get weight 1.
  function wgpuPackElioSkinVertices(src: any[], count: number, paddedCount: number, jointCount: number, out?: Uint8Array) {
    var [positions, joints, weights, normals, tangents] = src, stride = 18, needBytes = paddedCount * stride * 4;
    var bytes = !out || out.byteLength < needBytes ? new Uint8Array(needBytes) : out.subarray(0, needBytes);
    var f32 = new Float32Array(bytes.buffer, bytes.byteOffset, needBytes / 4), u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, needBytes / 4), maxJoint = Math.max(0, jointCount - 1);
    var num = function(v: any, d: number) { if (typeof v !== "number") v = Number(v); return v - v === 0 ? v : d; };
    for (var i = 0; i < paddedCount; i++) {
      var o = i * stride;
      if (i >= count) { f32[o + 3] = 1; continue; }
      var p = i * 3, q = i * 4, w0 = Math.max(0, num(weights[q], 0)), w1 = Math.max(0, num(weights[q + 1], 0)), w2 = Math.max(0, num(weights[q + 2], 0)), w3 = Math.max(0, num(weights[q + 3], 0));
      var sum = w0 + w1 + w2 + w3, flat = sum <= 1e-6;
      f32[o] = num(positions[p], 0); f32[o + 1] = num(positions[p + 1], 0); f32[o + 2] = num(positions[p + 2], 0);
      f32[o + 3] = flat ? 1 : w0 / sum; f32[o + 4] = flat ? 0 : w1 / sum; f32[o + 5] = flat ? 0 : w2 / sum; f32[o + 6] = flat ? 0 : w3 / sum;
      for (var k = 0; k < 4; k++) u32[o + 7 + k] = Math.min(maxJoint, Math.max(0, Math.floor(num(joints[q + k], 0))));
      f32[o + 11] = num(normals[p], 0); f32[o + 12] = num(normals[p + 1], 0); f32[o + 13] = num(normals[p + 2], 0);
      f32[o + 14] = num(tangents[q], 1); f32[o + 15] = num(tangents[q + 1], 0); f32[o + 16] = num(tangents[q + 2], 0); f32[o + 17] = num(tangents[q + 3], 1);
    }
    return bytes;
  }

  function wgpuEmitGPUTiming(sample: any) {
    if (typeof window !== "undefined" && window.__gosx_scene3d_perf === true) {
      document.dispatchEvent(new CustomEvent("gosx:scene3d:perf", { detail: sample }));
    }
  }
  type WgpuFrameError = { pipelineValidation?: boolean; message?: string };
  function wgpuCreatePipelineGuard(canvas: any): any {
    // deferKey names the optional work (a post effect, exposure, warm-up) whose
    // pipelines are being requested. deferred counts the unfinished ones by that
    // name: they hold back their own pass, never a frame.
    var guard: any = { frameAbort: null, deferKey: "", deferred: new Map(), deferredCount: 0, pending: 0, created: 0, shadersCreated: 0, pipelinesCreated: 0, frameShadersStart: 0, framePipelinesStart: 0, disposed: false, frameEncoder: null, framePass: null, frameCleanup: null, coreError: "", failures: [], disabled: new Set(), fail: fail, uncaptured: uncaptured, wrapFrame: wrapFrame, release: release, snapshot: snapshot, changed: changed };
    var notificationPending = false;
    function changed() {
      if (guard.disposed || notificationPending) return;
      notificationPending = true;
      Promise.resolve().then(function() {
        notificationPending = false;
        if (!guard.disposed && guard.pending === guard.deferredCount) {
          canvas.dispatchEvent?.(new CustomEvent("gosx:scene3d:resource-ready"));
        }
      });
    }
    function fail(label: string, message: string) {
      wgpuRecoverPipeline(guard, canvas, renderTruth(), label, message);
    }
    function uncaptured(event: any) {
      event?.preventDefault?.();
      var error = event && event.error;
      fail("", String(error && error.message || error || "unknown WebGPU error"));
    }
    function wrapFrame(render: any, endFrame: any) {
      return function(bundle: any, viewport: any, frameMeta: any) {
        try { return render(bundle, viewport, frameMeta); }
        catch (error) {
          wgpuSubmitPendingFrame(guard, error);
          if (!error || !(error as WgpuFrameError).pipelineValidation) fail("frame", String(error && (error as WgpuFrameError).message || error));
          return error && (error as WgpuFrameError).pipelineValidation ? "pending" : "failed";
        } finally { guard.frameEncoder = guard.framePass = guard.frameCleanup = guard.frameAbort = null; endFrame(); }
      };
    }
    function release(raw: any) {
      guard.disposed = true;
      if (raw.removeEventListener) raw.removeEventListener("uncapturederror", uncaptured);
      else if (raw.onuncapturederror === uncaptured) raw.onuncapturederror = null;
    }
    function snapshot(out: any) {
      Object.assign(out, { pipelineCoreError: guard.coreError, pipelineFailures: guard.failures.slice(), disabledPipelinePasses: Array.from(guard.disabled), pipelinePending: guard.pending });
      out.postProcessing = out.postProcessing && !guard.disabled.has("post");
    }
    return guard;
  }

  // A pipeline object can exist even when validation rejected it. Pop each
  // scope before returning, while the device stack still belongs to this call.
  // Only the result promise is asynchronous; scopes never settle out of order.
  var wgpuPipelineValidation = new WeakMap();

  function wgpuRequirePipeline(pipeline: any): any {
    var state = pipeline && wgpuPipelineValidation.get(pipeline);
    if (state && !state.ready) throw state;
    return state && state.pipeline || pipeline;
  }

  function wgpuCreateValidatedPipeline(device: any, kind: string, descriptor: any): any {
    var guard = device.__gosxPipelineGuard;
    var state: any = { ready: false, pipelineValidation: true };
    var pipeline: any;
    var scoped = false;
    var error: any = null;
    var deferKey = guard?.deferKey || "";
    if (guard) {
      guard.pending++; guard.created++;
      if (deferKey) { guard.deferredCount++; guard.deferred.set(deferKey, (guard.deferred.get(deferKey) || 0) + 1); }
    }
    function finish(failure: any) {
      state.ready = !failure;
      if (guard) {
        guard.pending--;
        if (deferKey) {
          guard.deferredCount--;
          var left = guard.deferred.get(deferKey) - 1;
          if (left > 0) guard.deferred.set(deferKey, left); else guard.deferred.delete(deferKey);
        }
        if (failure && !guard.disposed) guard.fail(descriptor.label || kind, failure.message || String(failure));
        if (!guard.pending || guard.pending === guard.deferredCount || deferKey && !guard.deferred.has(deferKey)) guard.changed();
      }
    }
    var createAsync = kind === "render" ? device.createRenderPipelineAsync : device.createComputePipelineAsync;
    if (typeof createAsync === "function") {
      // Async creation reports validation on this descriptor's promise, without
      // sharing a device error scope with parallel builds or frame encoding.
      pipeline = {};
      wgpuPipelineValidation.set(pipeline, state);
      try {
        createAsync.call(device, descriptor).then(function(result: any) {
          state.pipeline = result;
          finish(null);
        }, finish);
      } catch (failure) { finish(failure); }
      return pipeline;
    }
    try {
      device.pushErrorScope("validation");
      scoped = true;
      pipeline = kind === "render" ? device.createRenderPipeline(descriptor) : device.createComputePipeline(descriptor);
    } catch (failure) {
      error = failure;
      pipeline = {};
    }
    wgpuPipelineValidation.set(pipeline, state);
    // popErrorScope removes the scope synchronously, even though its result
    // arrives later. Nested frame scopes therefore keep their own errors.
    if (scoped) {
      try {
        device.popErrorScope().then(function(failure: any) { finish(error || failure); }, finish);
      } catch (failure) { finish(error || failure); }
    } else finish(error);
    return pipeline;
  }

  // Pipeline validation can pause a frame after compute commands have advanced
  // CPU-side simulation state. Submit those valid commands before retrying so
  // seed flags, consumed events and ping-pong indices still describe the GPU.
  // A frame whose pipelines were all ready keeps no record of its open pass
  // (frameAbort is null). The browser then refuses the frame, which is only
  // this one's loss: the next frame has the pipeline.
  function wgpuSubmitPendingFrame(guard: any, error: any) {
    if (!error || !error.pipelineValidation || !guard.frameEncoder) return;
    var device = guard.frameAbort ? null : guard.device;
    device?.pushErrorScope?.("validation");
    try {
      if (guard.framePass) guard.framePass.end();
      if (guard.frameAbort) guard.frameAbort();
      if (guard.frameCleanup) guard.frameCleanup();
      guard.submit([guard.frameEncoder.finish()]);
    } catch (failure) { guard.fail("frame", String(failure && (failure as Error).message || failure)); }
    finally { device?.popErrorScope?.().catch(function() {}); }
  }

  function wgpuFinishGPUDrivenEncoding(host: any, encoder: any) {
    if (host) host.finishEncoding(encoder);
  }

  function wgpuDeferredCanvasView(guard: any, context: any): any {
    guard.canvasContext = context;
    guard.canvasTexture = guard.framePipelinesReady ? context.getCurrentTexture() : null;
    return guard.canvasTexture?.createView() ?? (guard.canvasView ??= {});
  }

  function wgpuReplayFrameCommands(encoder: any, guard: any, commands: any[], view: any) {
    for (var i = 0; i < commands.length; i += 4) {
      var record = commands[i], method = commands[i + 1], args = commands[i + 2], group = commands[i + 3];
      if (method === "beginRenderPass" || method === "beginComputePass") {
        var descriptor = args[0];
        if (record.canvas) descriptor = Object.assign({}, descriptor, { colorAttachments: descriptor.colorAttachments.map(function(attachment: any) {
          if (!attachment) return attachment;
          var resolved = Object.assign({}, attachment);
          if (resolved.view === guard.canvasView) resolved.view = view;
          if (resolved.resolveTarget === guard.canvasView) resolved.resolveTarget = view;
          return resolved;
        }) });
        record.pass = encoder[method](descriptor);
      } else {
        if (group) {
          if (group.view !== view) { group.group = group.create(view); group.view = view; }
          args[1] = group.group;
        }
        var target = record ? record.pass : encoder;
        target[method].apply(target, args);
      }
    }
  }

  var commonMethods = ["setPipeline", "setBindGroup", "pushDebugGroup", "popDebugGroup", "insertDebugMarker", "end"];
  var renderMethods = new Set(commonMethods.concat(["setVertexBuffer", "setIndexBuffer", "setViewport", "setScissorRect", "setBlendConstant", "setStencilReference", "draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect", "executeBundles", "beginOcclusionQuery", "endOcclusionQuery"]));
  var computeMethods = new Set(commonMethods.concat(["dispatchWorkgroups", "dispatchWorkgroupsIndirect"]));

  function wgpuFramePassProxy(record: any, prototype: any, guard: any, commands: any[], state: any, kind: string) {
    var wrappers: any = Object.create(null), active: any;
    active = new Proxy({}, { get: function(_, method) {
      if (wrappers[method]) return wrappers[method];
      var source = record.pass || prototype;
      var member = source ? Reflect.get(source, method, source) : null;
      if (source && typeof member !== "function") return member;
      if (!source && (typeof method !== "string" || !(kind === "render" ? renderMethods : computeMethods).has(method))) return undefined;
      if (!source && method === "executeBundles" && !guard.supportsBundles) return undefined;
      return wrappers[method] = function(...args: any[]) {
        if (method === "end" && guard.framePass === active) guard.framePass = null;
        if (state.recording) {
          var group = method === "setBindGroup" && guard.canvasGroups && guard.canvasGroups.get(args[1]);
          if (method === "setBindGroup" && args[2] && typeof args[2] === "object") args[2] = args[2].slice ? args[2].slice() : Array.from(args[2]);
          commands.push(record, method, args, group || null);
        } else return record.pass[method].apply(record.pass, args);
      };
    } });
    guard.framePass = active;
    return active;
  }

  function wgpuTrackFrameEncoder(encoder: any, guard: any): any {
    guard.frameEncoder = encoder;
    guard.framePass = null;
    guard.frameAbort = null;
    if (guard.framePipelinesReady) return encoder;
    var commands: any[] = [], state = { recording: false }, methods: any = Object.create(null);
    guard.frameAbort = function() { state.recording = false; commands.length = 0; };
    return new Proxy(encoder, { get: function(target, key) {
      var value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (methods[key]) return methods[key];
      if (key === "finish") return methods[key] = function(descriptor: any) {
        var view = state.recording ? guard.canvasContext.getCurrentTexture().createView() : null;
        wgpuReplayFrameCommands(target, guard, commands, view);
        return target.finish(descriptor);
      };
      if (key !== "beginRenderPass" && key !== "beginComputePass") return methods[key] = function(...args: any[]) {
        if (state.recording) { commands.push(null, key, args, null); return; }
        return value.apply(target, args);
      };
      return methods[key] = function(descriptor: any) {
        var kind = key === "beginRenderPass" ? "render" : "compute";
        var canvasPass = guard.canvasView && kind === "render" && descriptor.colorAttachments.some(function(attachment: any) {
          return attachment && (attachment.view === guard.canvasView || attachment.resolveTarget === guard.canvasView);
        });
        if (canvasPass) state.recording = true;
        if (state.recording) {
          descriptor = Object.assign({}, descriptor);
          if (descriptor.colorAttachments) descriptor.colorAttachments = descriptor.colorAttachments.map(function(attachment: any) { return attachment && Object.assign({}, attachment); });
          if (descriptor.depthStencilAttachment) descriptor.depthStencilAttachment = Object.assign({}, descriptor.depthStencilAttachment);
        }
        var pass: any = state.recording ? null : value.call(target, descriptor);
        var types: any = globalThis, constructor = types[kind === "render" ? "GPURenderPassEncoder" : "GPUComputePassEncoder"];
        var prototype = constructor && constructor.prototype || guard[kind + "PassPrototype"];
        if (pass && !prototype) {
          prototype = Object.create(null);
          (kind === "render" ? renderMethods : computeMethods).forEach(function(method: string) {
            if (typeof pass[method] === "function") prototype[method] = pass[method];
          });
          guard[kind + "PassPrototype"] = prototype;
        }
        var record: any = { pass: pass, canvas: canvasPass };
        if (state.recording) commands.push(record, key, [descriptor], null);
        return wgpuFramePassProxy(record, prototype, guard, commands, state, kind);
      };
    } });
  }

  // Keep the frustum pass separate on unverified devices. On Metal (M4 Pro,
  // Chrome 157), combining those dispatches and a frame-end timestamp loses
  // the device. The later Hi-Z work always follows this frame's depth pass.
  function wgpuInlineCulling(probe: any) {
    const vendor = probe.device.adapterInfo?.vendor || probe.adapterInfo?.vendor || probe.adapter.info?.vendor;
    return vendor === "nvidia";
  }

  function wgpuEarlyCullEncoder(s: any, bundle: any, frame: any) {
    return bundle.gpuDriven && !s.inlineCull ? s.device.createCommandEncoder({ label: "gosx-crowd-cull" }) : frame;
  }

  function wgpuGuardDevice(raw: any, guard: any): any {
    var methods = Object.create(null);
    guard.submit = raw.queue.submit.bind(raw.queue); guard.device = raw;
    guard.supportsBundles = typeof raw.createRenderBundleEncoder === "function";
    return new Proxy(raw, {
      get: function(target, key) {
        if (key === "__gosxPipelineGuard") return guard;
        if (key === "__gosxRawDevice") return raw; if (typeof methods[key] === "function") return methods[key];
        if (key === "createCommandEncoder") return (methods[key] = function(descriptor: any) {
          var encoder = target.createCommandEncoder(descriptor);
          return descriptor && descriptor.label === "gosx-frame" ? wgpuTrackFrameEncoder(encoder, guard) : encoder;
        });
        if (key === "createBindGroup") return (methods[key] = function(descriptor: any) {
          if (guard.canvasView && descriptor.entries.some(function(entry: any) { return entry.resource === guard.canvasView; })) {
            var handle = {}, record: any = { view: null, group: null, create: function(view: any) {
              return target.createBindGroup(Object.assign({}, descriptor, { entries: descriptor.entries.map(function(entry: any) {
                return entry.resource === guard.canvasView ? Object.assign({}, entry, { resource: view }) : entry;
              }) }));
            } };
            if (!guard.canvasGroups) guard.canvasGroups = new WeakMap();
            guard.canvasGroups.set(handle, record);
            return handle;
          }
          return target.createBindGroup(descriptor);
        });
        if (key === "createShaderModule") return (methods[key] = function(descriptor: any) {
          guard.shadersCreated++;
          target.pushErrorScope("validation");
          try { return target.createShaderModule(descriptor); }
          finally { target.popErrorScope().catch(function() {}); }
        });
        if ((key === "createRenderPipeline" || key === "createRenderPipelineAsync" || key === "createComputePipeline" || key === "createComputePipelineAsync") && typeof Reflect.get(target, key) === "function") {
          return (methods[key] = function(descriptor: any) { guard.pipelinesCreated++; return target[key](descriptor); });
        }
        var value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (!methods[key] || methods[key].source !== value) methods[key] = { source: value, bound: value.bind(target) };
        return methods[key].bound;
      },
    });
  }

//
  function sceneLatestGPUCompletion(previous: any, next: any) {
    return previous && previous.frameSeq > next.frameSeq ? previous : next;
  }

//
  function sceneWebGPUCompletionSnapshot(status: any, sample: any, disposed: any, lost: any) {
    var state = "measured";
    if (!sample) state = "pending";
    else if (performance.now() - sample.atMS > 1000) state = "stale";
    if (!status.available) state = "unavailable";
    if (status.failed || lost) state = "failed";
    if (disposed) state = "disposed";
    return Object.assign({ status: state, source: "gpu-timestamp", scope: "frame",
      gpuMS: null, frameSeq: 0, atMS: 0 }, state === "measured" ? sample : {});
  }

  // WebGPU uses camera-facing instanced quads for points.
  /**
   * @typedef {object} GoSXSceneWebGPURenderer
   * @property {(bundle: object, frame?: number) => void} render
   * @property {() => void} dispose
   */

  // The shared post-FX chunk can arrive after this one. Resolve its
  // render-truth helpers on demand and tolerate older cached bundles.
  var WEBGPU_RENDER_TRUTH_NOOP = {
    enabled: function() { return false; },
    chain: function(): any[] { return []; },
    mark: function() {},
    publish: function() {},
    record: function() {},
    latch: function() {},
    captureShaderInfo: function() {},
    pipelineFailure: function() {},
    implementation: function() { return "unknown"; },
    PIPELINE_MISSING: "missing",
    PIPELINE_PENDING: "pending",
    PIPELINE_FAILED: "failed",
    PIPELINE_OK: "ok",
  };

  function renderTruth() {
    if (typeof window !== "undefined" && window && window.__gosx_scene3d_render_truth_api) {
      return window.__gosx_scene3d_render_truth_api;
    }
    return WEBGPU_RENDER_TRUTH_NOOP;
  }
