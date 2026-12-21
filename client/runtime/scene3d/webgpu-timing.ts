  // Per-pass GPU timing.
  // These optional pass counters describe shadow and main draws, plus diagnostic compute ticks.
  // The frame timer also includes compute, water, picking and post effects.
  // Slot layout, per ring entry:
  //   0, 1 first shadow begin/end; 2, 3 main begin/end
  //   4, 5 frame-end marker; 6, 7 skinning; 8, 9 cluster preparation
  //   10, 11 second shadow; 12, 13 third shadow; 14, 15 fourth shadow
  //   16..21 three deformable compute ticks, each a begin/end pair
  // The original 0..15 assignments remain stable; each ring entry reserves
  // six additional stamps for optional deformable tick diagnostics.
  const SCENE_WEBGPU_PASS_STAMPS = 22;
  const SCENE_WEBGPU_PASS_RING = 3;

  function ensureGPUTiming(timingState: any, device: any) {
    if (timingState.gpuTimingDisposed) return false;
    if (timingState.gpuTiming !== null) return timingState.gpuTiming;
    timingState.gpuTiming = false;
    var candidateQuerySet: any = null;
    var candidateBuffers: any[] = [];
    try {
      var supportsTimestamps = device && device.features && typeof device.features.has === "function" && device.features.has("timestamp-query");
      if (!supportsTimestamps || typeof device.createQuerySet !== "function") {
        if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-timing", "timer-unavailable");
        return timingState.gpuTiming;
      }
      candidateQuerySet = device.createQuerySet({ type: "timestamp", count: 6 });
      var slots = [];
      for (var i = 0; i < 3; i++) {
        var resolveBuffer = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        candidateBuffers.push(resolveBuffer);
        var readbackBuffer = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        candidateBuffers.push(readbackBuffer);
        slots.push({ resolve: resolveBuffer, readback: readbackBuffer, pending: false, mapping: false, frameSeq: 0 });
      }
      timingState.gpuTiming = { querySet: candidateQuerySet, slots: slots };
      timingState.gpuTimingEncodingAvailable = null;
      timingState.gpuTimingFailed = false;
      if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-timing", "pending");
    } catch (error) {
      if (candidateQuerySet && typeof candidateQuerySet.destroy === "function") candidateQuerySet.destroy();
      for (var candidateIndex = 0; candidateIndex < candidateBuffers.length; candidateIndex++) {
        var candidateBuffer = candidateBuffers[candidateIndex];
        if (candidateBuffer && typeof candidateBuffer.destroy === "function") candidateBuffer.destroy();
      }
      timingState.gpuTiming = false;
      timingState.gpuTimingFailed = true;
      timingState.lastGPUPerformanceSample = null;
      if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-timing", "failed");
    }
    return timingState.gpuTiming;
  }

  function disableGPUTiming(timingState: any, timing: any) {
    if (!timing || timing === false) return;
    if (timingState.gpuTiming === timing) timingState.gpuTiming = false;
    timingState.gpuTimingFailed = true;
    timingState.lastGPUCompletionSample = null;
    timingState.failedGPUTimings.push({ timing: timing, retireAfterFrame: timingState.gpuTimingFrameSeq + 3 });
    timingState.lastGPUPerformanceSample = null;
    if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-timing", "failed");
  }

  function drainDeferredGPUResources(timingState: any, force: any) {
    for (var i = timingState.failedGPUTimings.length - 1; i >= 0; i--) {
      if (!force && timingState.gpuTimingFrameSeq < timingState.failedGPUTimings[i].retireAfterFrame) continue;
      destroyGPUTimingResources(timingState.failedGPUTimings[i].timing);
      timingState.failedGPUTimings.splice(i, 1);
    }
    for (var j = timingState.deferredWaterTextureRetirements.length - 1; j >= 0; j--) {
      var retirement = timingState.deferredWaterTextureRetirements[j];
      if (!force && timingState.gpuTimingFrameSeq < retirement.retireAfterFrame) continue;
      for (var k = 0; k < retirement.textures.length; k++) {
        destroyRendererGPUResource(retirement.textures[k]);
      }
      timingState.deferredWaterTextureRetirements.splice(j, 1);
    }
    for (var l = timingState.deferredWaterSystemRetirements.length - 1; l >= 0; l--) {
      var systemRetirement = timingState.deferredWaterSystemRetirements[l];
      if (!force && timingState.gpuTimingFrameSeq < systemRetirement.retireAfterFrame) continue;
      if (systemRetirement.system && typeof systemRetirement.system.dispose === "function") {
        try { systemRetirement.system.dispose(); } catch (_err) {}
      }
      timingState.deferredWaterSystemRetirements.splice(l, 1);
    }
  }

  // The frame timer stamps with empty compute passes. Metal (Chrome 157,
  // Apple M4 Pro) writes 0 for both stamps of an empty pass, so the frame
  // timer never measures there, and a stamp pass that does work does not span
  // the render passes on that tile GPU either. After three unusable reads the
  // renderer stops stamping the frame and publishes the render-pass span
  // (shadow begin to main end) as its GPU time instead; post effects are not
  // in that span.
  function noteGPUFrameTimerMiss(timingState: any) {
    if (timingState.gpuFrameTimerUnusable) return;
    timingState.gpuFrameTimerZeroReads = (timingState.gpuFrameTimerZeroReads || 0) + 1;
    if (timingState.gpuFrameTimerZeroReads < 3) return;
    timingState.gpuFrameTimerUnusable = true;
    if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-timing", "pass-span");
  }

  function pollGPUTimingReadback(timingState: any, device: any) {
    var timing = ensureGPUTiming(timingState, device);
    if (!timing) return;
    for (var i = 0; i < timing.slots.length; i++) {
      var slot = timing.slots[i];
      if (!slot.pending || slot.mapping) continue;
      if (!slot.readback || typeof slot.readback.mapAsync !== "function") continue;
      slot.mapping = true;
      (function(activeTiming, activeSlot) {
        activeSlot.readback.mapAsync((typeof GPUMapMode !== "undefined" && GPUMapMode.READ) || 1).then(function() {
          if (!activeSlot.readback || typeof activeSlot.readback.getMappedRange !== "function") return;
          var values = new BigUint64Array(activeSlot.readback.getMappedRange().slice(0));
          if (timingState.gpuTiming === activeTiming && values.length >= 2 && values[1] <= values[0]) {
            noteGPUFrameTimerMiss(timingState);
          }
          if (timingState.gpuTiming === activeTiming && values.length >= 2 && values[1] > values[0]) {
            timingState.gpuFrameTimerZeroReads = 0;
            timingState.lastGPUPerformanceSample = {
              source: "gpu-timestamp",
              scope: "frame",
              frameSeq: activeSlot.frameSeq,
              gpuMS: Number(values[1] - values[0]) / 1000000,
              atMS: (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now(),
            };
            wgpuEmitGPUTiming(timingState.lastGPUPerformanceSample);
            //
            timingState.lastGPUCompletionSample = sceneLatestGPUCompletion(timingState.lastGPUCompletionSample, timingState.lastGPUPerformanceSample);
            if (timingState.mount) {
              timingState.queue("data-gosx-scene3d-webgpu-gpu-ms", timingState.lastGPUPerformanceSample.gpuMS.toFixed(3));
              timingState.queue("data-gosx-scene3d-webgpu-gpu-timing", "measured");
            }
          }
          activeSlot.readback.unmap();
          activeSlot.pending = false;
          activeSlot.mapping = false;
        }).catch(function() {
          activeSlot.pending = false;
          activeSlot.mapping = false;
          if (timingState.gpuTiming === activeTiming) disableGPUTiming(timingState, activeTiming);
        });
      })(timing, slot);
      break;
    }
  }

  function beginGPUFrameTiming(timingState: any, device: any, encoder: any) {
    pollGPUTimingReadback(timingState, device);
    var timing = ensureGPUTiming(timingState, device);
    if (!timing || !encoder || timingState.gpuFrameTimerUnusable) return null;
    if (typeof encoder.beginComputePass !== "function" || typeof encoder.resolveQuerySet !== "function" || typeof encoder.copyBufferToBuffer !== "function") {
      timingState.gpuTimingEncodingAvailable = false;
      if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-timing", "timer-unavailable");
      return null;
    }
    var startIndex = timingState.gpuTimingFrameSeq % timing.slots.length;
    for (var i = 0; i < timing.slots.length; i++) {
      var slotIndex = (startIndex + i) % timing.slots.length;
      var slot = timing.slots[slotIndex];
      if (!slot || slot.pending || slot.mapping) continue;
      try {
        encoder.beginComputePass({ label: "gosx-frame-timer-start", timestampWrites: {
          querySet: timing.querySet, beginningOfPassWriteIndex: slotIndex * 2,
        } }).end();
        timingState.gpuTimingEncodingAvailable = true;
        return { timing: timing, slot: slot, slotIndex: slotIndex };
      } catch (_timestampBeginError) {
        disableGPUTiming(timingState, timing);
        return null;
      }
    }
    return null;
  }

  function endGPUFrameTiming(timingState: any, encoder: any, token: any) {
    if (!token) return;
    try {
      encoder.beginComputePass({ label: "gosx-frame-timer-end", timestampWrites: {
        querySet: token.timing.querySet, endOfPassWriteIndex: token.slotIndex * 2 + 1,
      } }).end();
      encoder.resolveQuerySet(token.timing.querySet, token.slotIndex * 2, 2, token.slot.resolve, 0);
      encoder.copyBufferToBuffer(token.slot.resolve, 0, token.slot.readback, 0, 16);
      token.slot.pending = true;
      token.slot.frameSeq = timingState.gpuTimingFrameSeq;
    } catch (_timestampEndError) {
      token.slot.pending = false;
      token.slot.mapping = false;
      disableGPUTiming(timingState, token.timing);
    }
  }

  function ensureGPUPassTiming(timingState: any, device: any) {
    if (!((typeof window !== "undefined" && window.__gosx_scene3d_webgpu_pass_timing === true) || webGPUPerformanceTelemetry() || timingState.gpuFrameTimerUnusable === true ||
          timingState.mount?.__gosxScene3DInspector)) return false;
    if (timingState.gpuPassTiming !== null) return timingState.gpuPassTiming;
    timingState.gpuPassTiming = false;
    var querySet: any = null, buffers: any[] = [];
    try {
      if (!device?.features?.has?.("timestamp-query") || typeof device.createQuerySet !== "function") {
        if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-timing", "timer-unavailable");
        return false;
      }
      querySet = device.createQuerySet({ type: "timestamp", count: SCENE_WEBGPU_PASS_STAMPS * SCENE_WEBGPU_PASS_RING });
      var slots: any[] = [], sz = SCENE_WEBGPU_PASS_STAMPS * 8;
      for (var i = 0; i < SCENE_WEBGPU_PASS_RING; i++) {
        var resolve = device.createBuffer({ label: "gosx-pass-timing-resolve", size: sz, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        var readback = device.createBuffer({ label: "gosx-pass-timing-readback", size: sz, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        buffers.push(resolve, readback);
        slots.push({
          resolve, readback, pending: false, mapping: false, frameSeq: 0,
          hasShadow: false, shadowCount: 0, hasFrameEnd: false, hasSkin: false,
          deformableTicks: 0, deformableStampMask: 0,
        });
      }
      if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-timing", "pending");
      return (timingState.gpuPassTiming = { querySet, slots });
    } catch (_err) {
      destroyRendererGPUResource(querySet);
      for (var b = 0; b < buffers.length; b++) destroyRendererGPUResource(buffers[b]);
      timingState.gpuPassTiming = false;
      if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-timing", "failed");
      return false;
    }
  }

  // beginGPUPassTimingFrame picks the ring slot this frame writes into. It
  // returns null when no slot is free, so a frame never overwrites a slot whose
  // readback is still in flight.
  function beginGPUPassTimingFrame(timingState: any, device: any) {
    timingState.gpuPassTimingSlot = null;
    var timing = ensureGPUPassTiming(timingState, device);
    if (!timing) return;
    var start = timingState.gpuTimingFrameSeq % timing.slots.length;
    for (var i = 0; i < timing.slots.length; i++) {
      var index = (start + i) % timing.slots.length;
      var slot = timing.slots[index];
      if (!slot || slot.pending || slot.mapping) continue;
      slot.hasShadow = false;
      slot.shadowCount = 0;
      slot.hasFrameEnd = false;
      slot.hasSkin = false;
      slot.hasCluster = false;
      slot.deformableTicks = 0;
      slot.deformableStampMask = 0;
      var token: any = { timing: timing, slot: slot, index: index };
      // Calling this opts the corresponding dispatch range into readback.
      token.deformableStamp = function(tick: number) {
        if (!Number.isInteger(tick) || tick < 0 || tick >= 3) return undefined;
        if (slot.deformableStampMask & (1 << tick)) return undefined;
        slot.deformableStampMask |= 1 << tick;
        // The host alone records completed ticks after successful work.
        var pairBase = index * SCENE_WEBGPU_PASS_STAMPS + 16 + tick * 2;
        return { querySet: timing.querySet, beginningOfPassWriteIndex: pairBase, endOfPassWriteIndex: pairBase + 1 };
      };
      timingState.gpuPassTimingSlot = token;
      return;
    }
  }

  // gpuPassTimestampWrites returns the timestampWrites field for one pass, or
  // null. Spread it into the beginRenderPass descriptor only when it is not
  // null: a null field is a validation error on some implementations.
  function gpuPassTimestampWrites(timingState: any, passName: any) {
    var ps = timingState.gpuPassTimingSlot;
    if (!ps) return null;
    var base = ps.index * SCENE_WEBGPU_PASS_STAMPS, o: any = { querySet: ps.timing.querySet };
    if (passName === "shadow") {
      var shadowOrdinal = ps.slot.shadowCount++;
      if (shadowOrdinal >= 4) return null;
      ps.slot.hasShadow = true;
      var shadowBase = shadowOrdinal === 0 ? 0 : 8 + shadowOrdinal * 2;
      o.beginningOfPassWriteIndex = base + shadowBase;
      o.endOfPassWriteIndex = base + shadowBase + 1;
      return o;
    }
    if (passName === "main") { o.beginningOfPassWriteIndex = base + 2; o.endOfPassWriteIndex = base + 3; return o; }
    if (passName === "skin") { ps.slot.hasSkin = true; o.beginningOfPassWriteIndex = base + 6; o.endOfPassWriteIndex = base + 7; return o; }
    if (passName === "cluster-begin") { o.beginningOfPassWriteIndex = base + 8; return o; }
    if (passName !== "cluster-end") return null;
    ps.slot.hasCluster = true;
    o.endOfPassWriteIndex = base + 9;
    return o;
  }

  // wgpuFrameEndMarker encodes the frame-end marker (stamps 4 and 5) on the
  // presented view. It draws nothing; the load and store keep the image.
  function wgpuFrameEndMarker(token: any, encoder: any, finalView: any) {
    if (!finalView || typeof encoder.beginRenderPass !== "function") return false;
    var base = token.index * SCENE_WEBGPU_PASS_STAMPS;
    try {
      encoder.beginRenderPass({ label: "gosx-frame-end-marker", colorAttachments: [{ view: finalView, loadOp: "load", storeOp: "store" }],
        timestampWrites: { querySet: token.timing.querySet, beginningOfPassWriteIndex: base + 4, endOfPassWriteIndex: base + 5 } }).end();
      return true;
    } catch (_frameEndMarkerError) {
      return false;
    }
  }

  // endGPUPassTimingFrame resolves the slot into its readback buffer. Call it
  // once, after the last timed pass and before submit. finalView, when given,
  // is the presented image, and the frame-end marker is encoded on it.
  function endGPUPassTimingFrame(timingState: any, encoder: any, finalView?: any) {
    if (!timingState.gpuPassTimingSlot || !encoder) return;
    if (typeof encoder.resolveQuerySet !== "function" || typeof encoder.copyBufferToBuffer !== "function") {
      timingState.gpuPassTimingSlot = null;
      return;
    }
    var token = timingState.gpuPassTimingSlot;
    timingState.gpuPassTimingSlot = null;
    try {
      token.slot.hasFrameEnd = wgpuFrameEndMarker(token, encoder, finalView);
      encoder.resolveQuerySet(
        token.timing.querySet,
        token.index * SCENE_WEBGPU_PASS_STAMPS,
        SCENE_WEBGPU_PASS_STAMPS,
        token.slot.resolve,
        0
      );
      encoder.copyBufferToBuffer(token.slot.resolve, 0, token.slot.readback, 0, SCENE_WEBGPU_PASS_STAMPS * 8);
      token.slot.pending = true;
      token.slot.frameSeq = timingState.gpuTimingFrameSeq;
    } catch (_passResolveError) {
      token.slot.pending = false;
      token.slot.mapping = false;
      timingState.gpuPassTiming = false;
    }
  }

  function pollGPUPassTimingReadback(timingState: any) {
    var timing = timingState.gpuPassTiming;
    if (!timing) return;
    for (var i = 0; i < timing.slots.length; i++) {
      var slot = timing.slots[i];
      if (!slot.pending || slot.mapping || timingState.gpuTimingFrameSeq - slot.frameSeq < 2) continue;
      if (!slot.readback || typeof slot.readback.mapAsync !== "function") continue;
      slot.mapping = true;
      (function(activeTiming, activeSlot) {
        activeSlot.readback.mapAsync((typeof GPUMapMode !== "undefined" && GPUMapMode.READ) || 1).then(function() {
          if (activeSlot.readback && typeof activeSlot.readback.getMappedRange === "function") {
            var values = new BigUint64Array(activeSlot.readback.getMappedRange().slice(0));
            recordGPUPassSample(timingState, activeSlot, values);
            activeSlot.readback.unmap();
          }
          activeSlot.pending = false;
          activeSlot.mapping = false;
        }).catch(function() {
          activeSlot.pending = false;
          activeSlot.mapping = false;
        });
      })(timing, slot);
      break;
    }
  }

  // Publish stamp-derived diagnostics without adding per-frame result objects.
  function publishGPUPassShadowAttributes(timingState: any, slot: any, values: any, toMS: any) {
    var shadowValid = 0, earliestShadowBegin: any = null, latestShadowEnd: any = null;
    var shadow2MS = -1, shadow3MS = -1, shadow4MS = -1;
    var stampedShadows = Math.min(slot.shadowCount, 4);
    for (var si = 0; si < stampedShadows; si++) {
      var shadowPair = si === 0 ? 0 : 8 + si * 2;
      var shadowBegin = values[shadowPair], shadowEnd = values[shadowPair + 1];
      var shadowDuration = toMS(shadowBegin, shadowEnd);
      if (si === 1) shadow2MS = shadowDuration;
      else if (si === 2) shadow3MS = shadowDuration;
      else if (si === 3) shadow4MS = shadowDuration;
      if (shadowDuration < 0) continue;
      shadowValid++;
      if (earliestShadowBegin === null || shadowBegin < earliestShadowBegin) earliestShadowBegin = shadowBegin;
      if (latestShadowEnd === null || shadowEnd > latestShadowEnd) latestShadowEnd = shadowEnd;
    }
    var completeShadows = slot.shadowCount > 0 && slot.shadowCount <= 4 && shadowValid === slot.shadowCount;
    var shadowSpanMS = completeShadows ? toMS(earliestShadowBegin, latestShadowEnd) : -1;
    var preMainMS = completeShadows && values[2] >= values[0] ? Number(values[2] - values[0]) / 1000000 : -1;
    var shadowMainGapMS = completeShadows && latestShadowEnd <= values[2] ? Number(values[2] - latestShadowEnd) / 1000000 : -1;
    if (timingState.mount) {
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-count", String(slot.shadowCount));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-valid", String(shadowValid));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-2-ms", shadow2MS < 0 ? "" : shadow2MS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-3-ms", shadow3MS < 0 ? "" : shadow3MS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-4-ms", shadow4MS < 0 ? "" : shadow4MS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-span-ms", shadowSpanMS < 0 ? "" : shadowSpanMS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-pre-main-ms", preMainMS < 0 ? "" : preMainMS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-main-gap-ms", shadowMainGapMS < 0 ? "" : shadowMainGapMS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-frame-seq", String(slot.frameSeq));
    }
  }

  function publishGPUPassDeformableAttributes(timingState: any, slot: any, values: any, toMS: any) {
    var deformableTicks = Number(slot.deformableTicks);
    var deformableMask = Number(slot.deformableStampMask);
    var deformableExpectedMask = Number.isInteger(deformableTicks) && deformableTicks >= 1 && deformableTicks <= 3 ? (1 << deformableTicks) - 1 : 0;
    var deformableMS = -1;
    if (deformableExpectedMask && deformableMask === deformableExpectedMask) {
      var deformableValid = true;
      for (var di = 0; di < deformableTicks; di++) {
        var deformableBegin = values[16 + di * 2], deformableEnd = values[17 + di * 2];
        if (deformableBegin === undefined || deformableBegin === null || deformableEnd <= deformableBegin) { deformableValid = false; break; }
      }
      if (deformableValid) deformableMS = toMS(values[16], values[15 + deformableTicks * 2]);
    }
    if (timingState.mount) {
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-deformable-ticks", Number.isInteger(deformableTicks) && deformableTicks >= 0 ? String(deformableTicks) : "");
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-deformable-ms", deformableMS < 0 ? "" : deformableMS.toFixed(3));
    }
  }

  function recordGPUPassSample(timingState: any, slot: any, values: any) {
    if (!values || values.length < SCENE_WEBGPU_PASS_STAMPS) return;
    var toMS = function(begin: any, end: any) {
      if (end <= begin) return -1;
      return Number(end - begin) / 1000000;
    };
    var shadowMS = slot.hasShadow ? toMS(values[0], values[1]) : -1;
    var mainMS = toMS(values[2], values[3]);
    if (mainMS < 0) return;
    publishGPUPassShadowAttributes(timingState, slot, values, toMS);
    publishGPUPassDeformableAttributes(timingState, slot, values, toMS);
    // The whole-scene span runs from the first stamped pass to the end of the
    // main pass, so it includes the gap between passes — which is real GPU
    // time the frame spent.
    var sceneBegin = slot.hasShadow ? values[0] : values[2];
    var sceneMS = toMS(sceneBegin, values[3]);
    // The frame span runs to the end of the frame-end marker; the tail runs
    // from the main pass's end to the marker's end (picking, post and the
    // marker's own load and store). Only the marker's end is ordered after
    // post: on a tile GPU a pass can begin before the one ahead of it ends, so
    // its begin stamp is reported (markerLeadMS) but not used. Both spans are
    // -1 when the frame had no marker or its end is not after the main pass.
    var markerEnd = slot.hasFrameEnd && values[5] > values[3];
    var frameMS = markerEnd ? toMS(sceneBegin, values[5]) : -1;
    var tailMS = markerEnd ? Number(values[5] - values[3]) / 1000000 : -1;
    var markerLeadMS = slot.hasFrameEnd ? Number(values[4] - values[3]) / 1000000 : null;
    // The skinning pass, and the span from its begin to the marker's end: the
    // frame's GPU work including the skinning before the shadow pass.
    var skinMS = slot.hasSkin ? toMS(values[6], values[7]) : -1;
    var submittedMS = skinMS >= 0 && markerEnd && values[6] < values[5] ? toMS(values[6], values[5]) : -1;
    timingState.lastGPUPassSample = {
      source: "gpu-timestamp", scope: "passes", frameSeq: slot.frameSeq,
      shadowMS: shadowMS < 0 ? 0 : shadowMS,
      mainMS: mainMS,
      sceneMS: sceneMS < 0 ? mainMS : sceneMS,
      frameMS: frameMS, tailMS: tailMS, markerLeadMS: markerLeadMS, skinMS: skinMS, submittedMS: submittedMS,
      clusterMS: slot.hasCluster ? toMS(values[8], values[9]) : -1,
      atMS: (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now(),
    };
    wgpuEmitGPUTiming(timingState.lastGPUPassSample);
    if (timingState.gpuFrameTimerUnusable) {
      // The adaptive governor reads the frame span when the frame-end marker
      // measured one (shadows through post), else the scene span.
      var governed = frameMS > 0 ? frameMS : timingState.lastGPUPassSample.sceneMS;
      timingState.lastGPUPerformanceSample = {
        source: "gpu-pass-timestamp", scope: frameMS > 0 ? "frame-end-marker" : "passes", frameSeq: slot.frameSeq,
        gpuMS: governed, atMS: timingState.lastGPUPassSample.atMS,
      };
      if (timingState.mount) timingState.queue("data-gosx-scene3d-webgpu-gpu-ms", governed.toFixed(3));
    }
    if (timingState.mount) {
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-shadow-ms", shadowMS < 0 ? "" : shadowMS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-main-ms", timingState.lastGPUPassSample.mainMS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-scene-ms", timingState.lastGPUPassSample.sceneMS.toFixed(3));
      if (frameMS > 0) {
        timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-frame-ms", frameMS.toFixed(3));
        timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-tail-ms", tailMS.toFixed(3));
      }
      if (skinMS >= 0) timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-skin-ms", skinMS.toFixed(3));
      if (submittedMS > 0) timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-submitted-ms", submittedMS.toFixed(3));
      timingState.queue("data-gosx-scene3d-webgpu-gpu-pass-timing", "measured");
    }

  }

  function destroyGPUPassTimingResources(timingState: any) {
    var timing = timingState.gpuPassTiming; timingState.gpuPassTiming = null; timingState.gpuPassTimingSlot = null; destroyGPUTimingResources(timing);
  }

  function pollPerformanceSample(timingState: any, device: any) {
    pollGPUTimingReadback(timingState, device); pollGPUPassTimingReadback(timingState); var sample = timingState.lastGPUPerformanceSample; timingState.lastGPUPerformanceSample = null; return sample;
  }

  // Expensive-pass cadence (GOSX-01): throttles the shadow and normal/roughness (AO/SSR) passes to every Nth GPU frame — a WORK reduction only, never a resolution reduction. Cadence arrives on bundle.expensivePassCadence, else the mount quality attrs, cached per frame seq; skipped frames reuse the previous texture.
  function wgpuExpensivePassCadence(source: any): number { const n = Math.floor(sceneNumber(source && source.expensivePassCadence, 1)); return !Number.isFinite(n) || n < 1 ? 1 : Math.min(8, n); }
  function wgpuExpensivePassDue(frameSeq: any, cadence: any, neverDrawn?: boolean): boolean { const c = wgpuExpensivePassCadence({ expensivePassCadence: cadence }); return c <= 1 || neverDrawn === true || Math.max(0, Math.floor(sceneNumber(frameSeq, 0))) % c === 0; }
  function wgpuActiveExpensivePassCadence(drawState: any, bundle: any): number {
    if (bundle && Number(bundle.expensivePassCadence) > 0) return wgpuExpensivePassCadence(bundle);
    var timingState = drawState && drawState.timingState, seq = timingState ? sceneNumber(timingState.gpuTimingFrameSeq, 0) : 0, cached = drawState && drawState._expensiveCadenceCache;
    if (cached && cached.seq === seq) return cached.value;
    var value = 1, mount = timingState && timingState.mount;
    if (mount && typeof mount.getAttribute === "function") { var raw = mount.getAttribute("data-gosx-scene3d-quality-rung-cadence") || mount.getAttribute("data-gosx-scene3d-quality-expensive-pass-cadence"), parsed = Math.floor(sceneNumber(raw, 1)); if (Number.isFinite(parsed) && parsed >= 1) value = Math.min(8, parsed); }
    if (drawState) drawState._expensiveCadenceCache = { seq: seq, value: value };
    return value;
  }

  function getFrameTiming(timingState: any, device: any, lastDeviceLostInfo: any) {
    pollGPUTimingReadback(timingState, device); return sceneWebGPUCompletionSnapshot(getPerformanceTimingStatus(timingState, device), timingState.lastGPUCompletionSample, timingState.gpuTimingDisposed, lastDeviceLostInfo);
  }

  function getPerformanceTimingStatus(timingState: any, device: any) {
    var timing = ensureGPUTiming(timingState, device);
    if (timingState.gpuFrameTimerUnusable) {
      var passTiming = timingState.gpuPassTiming;
      var passActive = Boolean(passTiming && passTiming !== false && Array.isArray(passTiming.slots));
      var passPending = passActive && passTiming.slots.some(function(slot: any) { return slot && (slot.pending || slot.mapping); });
      return { available: passActive, active: passActive, pending: passPending, failed: !passActive, source: "gpu-pass-timestamp" };
    }
    var active = Boolean(timing && timing !== false && Array.isArray(timing.slots) && timingState.gpuTimingEncodingAvailable === true);
    var pending = active && timingState.gpuTiming.slots.some(function(slot: any) { return slot && (slot.pending || slot.mapping); });
    return { available: active, active: active, pending: pending, failed: timingState.gpuTimingFailed, source: "gpu-timestamp" };
  }
