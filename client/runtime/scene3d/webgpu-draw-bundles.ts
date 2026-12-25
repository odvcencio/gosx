  // Render bundles and the GPU-driven main pass.
  // SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES is the instance count above which
  // the renderer's own cull kernel pays for itself. Below it, one compute
  // dispatch, one uniform upload and one indirect draw cost more than drawing
  // every instance.
  var SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES = 256;

  // A render bundle captures object identities, offsets and draw counts.
  // Buffer contents may change in place. Match the next command stream
  // before replay and record again on any identity or argument change.

  var SCENE_WEBGPU_BUNDLE_OP_PIPELINE = 1;
  var SCENE_WEBGPU_BUNDLE_OP_BIND_GROUP = 2;
  var SCENE_WEBGPU_BUNDLE_OP_VERTEX_BUFFER = 3;
  var SCENE_WEBGPU_BUNDLE_OP_INDEX_BUFFER = 4;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW = 5;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED = 6;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW_INDIRECT = 7;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED_INDIRECT = 8;

  // A resource may cross recorder boundaries. Assign stamps from a shared counter.
  var sceneWebGPUBundleIDs = { next: 1 }, SCENE_WEBGPU_BUNDLE_OP_PBR = 9;
  function sceneWebGPUBundleObjectID(value: any, counter: any) {
    if (value === null || value === undefined) return 0;
    if (typeof value !== "object" && typeof value !== "function") return 0;
    var id = value.__gosxWGPUBundleID;
    if (typeof id === "number") return id;
    id = counter.next++;
    try {
      Object.defineProperty(value, "__gosxWGPUBundleID", {
        value: id,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    } catch (_stampError) {
      // A frozen or exotic object cannot carry the stamp. Return 0, which never
      // matches a stamped id, so such a frame simply never replays a bundle.
      return 0;
    }
    return id;
  }

  // createSceneWebGPUDrawRecorder returns an object with the GPURenderPassEncoder
  // subset the bundled draw paths use. It appends every call to a reusable
  // numeric token array. It never allocates after the first few frames.
  function createSceneWebGPUDrawRecorder(keepResources = false) {
    var tokens: any[] = [];
    var length = 0;
    var counter = sceneWebGPUBundleIDs;
    var drawCount = 0;
    var unsupported = 0;

    function push(value: any) {
      tokens[length++] = value;
    }

    function pushID(value: any) {
      // A partial pass also needs the resources to emit commands on a
      // cache miss, without rerunning uploads or advancing draw counters.
      if (keepResources) { push(value); return; }
      var id = sceneWebGPUBundleObjectID(value, counter);
      if (id === 0 && value !== null && value !== undefined) unsupported++;
      tokens[length++] = id;
    }

    return {
      reset: function() {
        length = 0;
        drawCount = 0;
        unsupported = 0;
      },
      length: function() { return length; },
      drawCount: function() { return drawCount; },
      // unsupportedCount counts objects that refused an identity stamp. A
      // non-zero count makes the frame ineligible rather than risking a false
      // match on id 0.
      unsupportedCount: function() { return unsupported; },
      tokens: function() { return tokens; },

      setPipeline: function(pipeline: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_PIPELINE);
        pushID(pipeline);
      },
      setBindGroup: function(index: any, group: any, offsets?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_BIND_GROUP);
        push(index);
        pushID(group);
        // Dynamic offsets are numbers, and a changed offset changes the draw, so
        // they belong in the stream.
        if (offsets === null || offsets === undefined) {
          push(-1);
        } else if (typeof offsets === "number") {
          push(1);
          push(offsets);
        } else {
          push(offsets.length);
          for (var i = 0; i < offsets.length; i++) push(offsets[i]);
        }
      },
      // Fixed PBR slots, offsets and strides are implied by the opcode.
      // Partial passes reissue real commands and need the ordinary tokens.
      recordPBR: keepResources ? null : function(a: any, n: number) {
        push(SCENE_WEBGPU_BUNDLE_OP_PBR); push(n);
        pushID(a.positions.buffer); pushID(a.normals.buffer);
        pushID(a.uvs.buffer); pushID(a.tangents.buffer);
      },
      setVertexBuffer: function(slot: any, buffer: any, offset?: any, size?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_VERTEX_BUFFER);
        push(slot);
        pushID(buffer);
        push(offset === undefined ? 0 : offset);
        push(size === undefined ? -1 : size);
      },
      setIndexBuffer: function(buffer: any, format: any, offset?: any, size?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_INDEX_BUFFER);
        pushID(buffer);
        push(format === "uint16" ? 16 : 32);
        push(offset === undefined ? 0 : offset);
        push(size === undefined ? -1 : size);
      },
      draw: function(vertexCount: any, instanceCount?: any, firstVertex?: any, firstInstance?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW);
        push(vertexCount);
        push(instanceCount === undefined ? 1 : instanceCount);
        push(firstVertex === undefined ? 0 : firstVertex);
        push(firstInstance === undefined ? 0 : firstInstance);
        drawCount++;
      },
      drawIndexed: function(indexCount: any, instanceCount?: any, firstIndex?: any, baseVertex?: any, firstInstance?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED);
        push(indexCount);
        push(instanceCount === undefined ? 1 : instanceCount);
        push(firstIndex === undefined ? 0 : firstIndex);
        push(baseVertex === undefined ? 0 : baseVertex);
        push(firstInstance === undefined ? 0 : firstInstance);
        drawCount++;
      },
      drawIndirect: function(buffer: any, offset?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW_INDIRECT);
        pushID(buffer);
        push(offset === undefined ? 0 : offset);
        drawCount++;
      },
      drawIndexedIndirect: function(buffer: any, offset?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED_INDIRECT);
        pushID(buffer);
        push(offset === undefined ? 0 : offset);
        drawCount++;
      },
    };
  }

  // The numeric snapshot holds no GPU resources.
  function sceneWebGPUCopyBundleTokens(tokens: any, length: any) {
    var out = new Array(length);
    for (var i = 0; i < length; i++) out[i] = tokens[i];
    return out;
  }

  // createSceneWebGPUBundleCache owns one cached GPURenderBundle and the token
  // stream it was built from. Call plan() with a function that drives an encoder,
  // then act on the verdict.
  function createSceneWebGPUBundleCache() {
    var recorder = createSceneWebGPUDrawRecorder();
    var savedTokens: any = null;
    var savedLayout = "";
    var bundle: any = null;
    var encodes = 0;
    var replays = 0;
    var lastDrawCount = 0;
    var consecutiveMisses = 0, previousMissTokens: any = null;
    var previousGuard: any = null, staticReplays = 0;

    return {
      recorder: recorder,
      // The first replay verifies the entire command stream. Subsequent
      // immutable frames may reuse it until a binding or the layout changes.
      plan: function(layoutKey: any, encodeFn: any, guard?: any) {
        var last = previousGuard;
        previousGuard = null;
        if (guard && last && bundle && guard.count === lastDrawCount && layoutKey === savedLayout &&
            guard.epoch === last.epoch + 1 && sceneWebGPUBundleTokensMatch(guard.keys, guard.keys.length, last.keys)) {
          previousGuard = guard;
          staticReplays++;
          return { reusable: true, eligible: true, reason: "static-replay" };
        }
        recorder.reset();
        encodeFn(recorder);
        lastDrawCount = recorder.drawCount();
        if (recorder.unsupportedCount() > 0) {
          return { reusable: false, eligible: false, reason: "unstamped-object" };
        }
        if (recorder.drawCount() === 0) {
          return { reusable: false, eligible: false, reason: "no-draws" };
        }
        // Ping-pong bindings never settle. Encode directly until two command
        // streams agree again, so temporary churn does not disable bundles forever.
        if (consecutiveMisses >= 4) {
          if (!sceneWebGPUBundleTokensMatch(recorder.tokens(), recorder.length(), previousMissTokens)) {
            previousMissTokens = sceneWebGPUCopyBundleTokens(recorder.tokens(), recorder.length());
            return { reusable: false, eligible: false, reason: "binding-thrash" };
          }
          consecutiveMisses = 0;
        }
        var reusable = bundle !== null &&
          savedLayout === layoutKey &&
          sceneWebGPUBundleTokensMatch(recorder.tokens(), recorder.length(), savedTokens);
        consecutiveMisses = reusable ? 0 : consecutiveMisses + 1;
        previousMissTokens = !reusable && consecutiveMisses >= 3 ? sceneWebGPUCopyBundleTokens(recorder.tokens(), recorder.length()) : null;
        if (consecutiveMisses >= 4) return { reusable: false, eligible: false, reason: "binding-thrash" };
        if (reusable && guard && lastDrawCount === guard.count) previousGuard = guard;
        return { reusable: reusable, eligible: true, reason: reusable ? "replay" : "re-encode" };
      },
      // adopt stores a freshly finished bundle together with the stream the
      // recorder holds right now. Call it immediately after plan() reported a
      // miss and the caller encoded for real.
      adopt: function(layoutKey: any, finished: any) {
        bundle = finished;
        savedLayout = layoutKey;
        savedTokens = sceneWebGPUCopyBundleTokens(recorder.tokens(), recorder.length());
        encodes++;
      },
      markReplayed: function() { replays++; },
      bundle: function() { return bundle; },
      invalidate: function() {
        previousGuard = null;
        bundle = null;
        savedTokens = null;
        savedLayout = "";
        consecutiveMisses = 0; previousMissTokens = null;
      },
      stats: function() {
        return { encodes: encodes, replays: replays, draws: lastDrawCount, staticReplays };
      },
    };
  }

  // sceneWebGPUBundleLayoutKey names the render-target shape a bundle encoder
  // bakes in. A bundle built for one shape is invalid for another.
  function sceneWebGPUBundleLayoutKey(colorFormat: any, depthFormat: any, sampleCount: any) {
    return String(colorFormat) + "|" + String(depthFormat) + "|" + String(sampleCount);
  }

  // Only mesh and instance draws can share the render bundle. Interleaved
  // draws must keep their order. Compute-owned buffers use the direct encoder.
  function sceneWebGPUBundleIneligibleReason(flags: any) {
    if (!flags) return "no-flags";
    if (flags.disabled) return "disabled";
    if (flags.gpuDrivenSplit) return "gpu-driven-occlusion";
    if (flags.hasWater) return "water";
    if (flags.hasPoints) return "points";
    // Labels render in their own pass after bundle execution.
    // Screen lines render in their own pass after bundle execution.
    if (flags.hasSurfaces) return "surfaces";
    // World lines are replayed directly after bundled geometry.
    if (flags.hasDynamicMeshes) return "dynamic-meshes";
    if (!flags.hasBundleableDraws) return "nothing-to-bundle";
    return "";
  }

  // SCENE_GPU_DRIVEN_INERT_HOST stands in for the GPU-driven instancing host
  // (indirect-instancing.ts, compute chunk) until that chunk publishes its factory.
  // Every method reports "not handled", so render() needs no branch for it.
  var SCENE_GPU_DRIVEN_INERT_HOST = {
    beginFrame: function() { return false; },
    owns: function() { return false; },
    drawMesh: function() { return false; },
    lightView: function() { return false; },
    drawShadowMesh: function() { return false; },
    splitsMainPass: function() { return false; },
    encodeLateCull: () => false, drawLatePass() {},
    prepareMainPass: function() { return false; },
    splitMainPass: function() { return arguments[1]; }, resumeMainPass: function() {},
    finishEncoding: function() { return false; },
    endFrame: function() { return false; },
    dispose: function() {},
  };

  // A later loadOp of "load" needs the original samples even after resolving.
  function wgpuStoreContinuationColors(descriptor: any, transmission: any, wboit: boolean, particles: any) {
    if (transmission || wboit || particles?.length) for (const c of descriptor.colorAttachments) c.storeOp = "store";
  }
  function wgpuPrepareOcclusionMainPass(descriptor: any, gpuDriven: any, crowd: any) {
    if (!gpuDriven.splitsMainPass() && !crowd.splitsMainPass()) return null;
    var resolveTargets = descriptor.colorAttachments.map((c: any) => { c.storeOp = "store"; return c.resolveTarget; });
    var stamps = descriptor.timestampWrites;
    var timestamps = stamps && { querySet: stamps.querySet, endOfPassWriteIndex: stamps.endOfPassWriteIndex };
    crowd.prepareMainPass(descriptor); gpuDriven.prepareMainPass(descriptor);
    return { resolveTargets, timestamps, gpuDriven, crowd };
  }
  function wgpuExecuteOcclusionMainPassSplit(encoder: any, pass: any, descriptor: any, splitCtx: any, frameBindGroup: any, materials: any, opaque: any) {
    if (!splitCtx) return pass;
    pass.end();
    var gpuDriven = splitCtx.gpuDriven, crowd = splitCtx.crowd;
    var depthView = descriptor.depthStencilAttachment.view;
    if (gpuDriven.splitsMainPass()) gpuDriven.encodeLateCull(encoder, depthView);
    if (crowd.splitsMainPass()) crowd.encodeLateCull(encoder, depthView);
    var latePass = encoder.beginRenderPass({ label: "gosx-main-late", colorAttachments: descriptor.colorAttachments.map((c: any, idx: number) => ({ ...c, loadOp: "load", storeOp: "store", resolveTarget: splitCtx.resolveTargets[idx] })), depthStencilAttachment: { view: depthView, depthLoadOp: "load", depthStoreOp: "store" }, timestampWrites: splitCtx.timestamps || undefined });
    if (gpuDriven.splitsMainPass()) gpuDriven.drawLatePass(latePass, frameBindGroup, materials, opaque);
    if (crowd.splitsMainPass()) crowd.drawLatePass(latePass, frameBindGroup, materials);
    gpuDriven.resumeMainPass(descriptor); crowd.resumeMainPass(descriptor);
    for (var idx = 0; idx < splitCtx.resolveTargets.length; idx++) descriptor.colorAttachments[idx].resolveTarget = splitCtx.resolveTargets[idx];
    return latePass;
  }

  // sceneWebGPUDrawListHasDynamicMesh reports whether any object in the three
  // pass lists draws through a path the bundled set excludes.
  function sceneWebGPUDrawListHasDynamicMesh(drawList: any, isDynamic: any) {
    if (!drawList) return false;
    var passes = ["opaque", "alpha", "additive"];
    for (var p = 0; p < passes.length; p++) {
      var list = drawList[passes[p]];
      if (!Array.isArray(list)) continue;
      for (var i = 0; i < list.length; i++) {
        if (isDynamic(list[i])) return true;
      }
    }
    return false;
  }

  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    window.__gosx_scene3d_api.createSceneWebGPUDrawRecorder = createSceneWebGPUDrawRecorder;
    window.__gosx_scene3d_api.createSceneWebGPUBundleCache = createSceneWebGPUBundleCache;
    window.__gosx_scene3d_api.sceneWebGPUBundleLayoutKey = sceneWebGPUBundleLayoutKey;
    window.__gosx_scene3d_api.sceneWebGPUBundleIneligibleReason = sceneWebGPUBundleIneligibleReason;
    window.__gosx_scene3d_api.sceneWebGPUDrawListHasDynamicMesh = sceneWebGPUDrawListHasDynamicMesh;
    window.__gosx_scene3d_api.sceneWebGPUBundleObjectID = sceneWebGPUBundleObjectID;
    window.__gosx_scene3d_api.SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES = SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES;
  }
