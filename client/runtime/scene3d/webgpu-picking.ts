  // GPU picking for the WebGPU renderer.
  // Async ID picking narrows the CPU raycast to one draw.
  var SCENE_WEBGPU_PICK_ID_FORMAT = "r32uint";
  // Read back one texel in a 256-byte aligned row.
  var SCENE_WEBGPU_PICK_ROW_ALIGNMENT = 256;
  // Each dynamic slot stores two matrices and four u32 fields.
  var SCENE_WEBGPU_PICK_SLOT_BYTES = 144;
  // Reserve up to 1 MiB, with one slot per instanced mesh.
  var SCENE_WEBGPU_PICK_MAX_SLOTS = 4096;
  // Keep these in sync with the input picker in 17-scene-input.ts.
  var SCENE_WEBGPU_PICK_MIN_EXTENT_X = 0.12;
  var SCENE_WEBGPU_PICK_MIN_EXTENT_Y = 0.08;

  // Share declarations across all three pick shaders.
  var WGSL_PICK_OUTPUT_STRUCT = `struct PickOutput { @builtin(position) clipPos: vec4f, @location(0) @interpolate(flat) id: u32, };`;
  var WGSL_PICK_UNIFORM_STRUCT = `struct PickUniforms { viewProjection: mat4x4f, baseID: u32, _pad0: u32, _pad1: u32, _pad2: u32, modelMatrix: mat4x4f, };
@group(0) @binding(0) var<uniform> pick: PickUniforms;`;
  var WGSL_PICK_VERTEX = `${WGSL_PICK_UNIFORM_STRUCT}
${WGSL_PICK_OUTPUT_STRUCT}
@vertex fn vertexMain(@location(0) position: vec3f) -> PickOutput { return PickOutput(pick.viewProjection * pick.modelMatrix * vec4f(position, 1.0), pick.baseID); }`;
  var WGSL_PICK_INSTANCED_VERTEX = `${WGSL_PICK_UNIFORM_STRUCT}
${WGSL_PICK_OUTPUT_STRUCT}
struct PickVertexInput { @location(0) position: vec3f, @location(4) instanceMatrix0: vec4f, @location(5) instanceMatrix1: vec4f, @location(6) instanceMatrix2: vec4f, @location(7) instanceMatrix3: vec4f, };
@vertex fn vertexMain(in: PickVertexInput, @builtin(instance_index) instance: u32) -> PickOutput { return PickOutput(pick.viewProjection * mat4x4f(in.instanceMatrix0, in.instanceMatrix1, in.instanceMatrix2, in.instanceMatrix3) * vec4f(in.position, 1.0), pick.baseID + instance); }`;
  var WGSL_PICK_FRAGMENT = `${WGSL_PICK_OUTPUT_STRUCT}
@fragment fn fragmentMain(in: PickOutput) -> @location(0) u32 { return in.id; }`;

  // cullMode "none" and depthCompare "less-equal" match wgpuCreatePBRPipeline,
  // so the pick pass resolves the same front-most surface the main pass paints.
  // Double-sided rasterization also matches the CPU raycast, which accepts both
  // triangle windings.
  function wgpuCreatePickPipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, vertexLayout: any, label: any) {
    return wgpuRenderPipe(device, label, pipelineLayout, wgpuVertexStage(vertexModule, vertexLayout), { module: fragmentModule, entryPoint: "fragmentMain", targets: [{ format: SCENE_WEBGPU_PICK_ID_FORMAT }] }, { topology: "triangle-list", cullMode: "none" }, true);
  }

  function sceneWebGPUPickSharedAPI() {
    if (typeof window === "undefined") return null;
    return window.__gosx_scene3d_api || null;
  }

  function sceneWebGPUPickSharedFn(name: any) {
    var api = sceneWebGPUPickSharedAPI();
    var fn = api ? api[name] : null;
    return typeof fn === "function" ? fn : null;
  }

  // Port of sceneBoundsSize in 17-scene-input.ts: absolute extents, largest
  // first.
  function sceneWebGPUPickBoundsExtents(bounds: any) {
    if (!bounds || typeof bounds !== "object") return [0, 0, 0];
    return [
      Math.abs(sceneNumber(bounds.maxX, 0) - sceneNumber(bounds.minX, 0)),
      Math.abs(sceneNumber(bounds.maxY, 0) - sceneNumber(bounds.minY, 0)),
      Math.abs(sceneNumber(bounds.maxZ, 0) - sceneNumber(bounds.minZ, 0)),
    ].sort(function(a, b) { return b - a; });
  }

  // Port of sceneObjectAllowsPointerPick in 17-scene-input.ts. The pick pass
  // must draw exactly the set that file picks, so a non-pickable object never
  // occludes a pickable one in the ID buffer.
  function sceneWebGPUPickAllowsObject(object: any) {
    if (!object || object.viewCulled || object._crowdBatch === true || object._crowdSkin) return false;
    if (typeof object.pickable === "boolean") return object.pickable;
    if (object.kind === "plane") return false;
    var extents = sceneWebGPUPickBoundsExtents(object.bounds);
    return extents[0] > SCENE_WEBGPU_PICK_MIN_EXTENT_X && extents[1] > SCENE_WEBGPU_PICK_MIN_EXTENT_Y;
  }

  // sceneWebGPUPickIDPlan assigns pick IDs over a bundle. ID 0 stays reserved
  // for background, so the first target gets ID 1 — the same convention as
  // buildInstancedPickTargets(meshes, 1) in render/bundle/pick.go.
  //
  // Group order matches sceneRaycastPick in 17-scene-input.ts: mesh objects
  // first, then instanced meshes. Each entry records the group, the index
  // within that group, and the instance span, so a returned ID maps back to one
  // exact draw.
  function sceneWebGPUPickIDPlan(bundle: any) {
    var plan: any = { entries: [], meshBases: [], instancedBases: [], nextID: 1 };
    if (!bundle) return plan;

    var meshObjects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    for (var m = 0; m < meshObjects.length; m += 1) {
      plan.meshBases[m] = 0;
      var obj = meshObjects[m];
      if (!obj || !sceneWebGPUPickAllowsObject(obj)) continue;
      var vertexCount = Math.floor(sceneNumber(obj.vertexCount, 0));
      if (!Number.isFinite(sceneNumber(obj.vertexOffset, NaN)) || vertexCount <= 0) continue;
      plan.meshBases[m] = plan.nextID;
      plan.entries.push({ id: plan.nextID, group: "mesh", index: m, count: 1, slot: plan.entries.length });
      plan.nextID += 1;
    }

    var instanced = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    for (var i = 0; i < instanced.length; i += 1) {
      plan.instancedBases[i] = 0;
      var mesh = instanced[i];
      if (!mesh || !sceneWebGPUPickAllowsObject(mesh)) continue;
      // A quantized stream keeps packed words; reading transforms here would expand it every frame.
      var packed = mesh._quantizedTRS && !mesh.parentNode ? mesh._quantizedTRS : null;
      var transforms = packed ? null : mesh.transforms;
      if (!packed && (!transforms || typeof transforms.length !== "number")) continue;
      var count = Math.min(
        Math.max(0, Math.floor(sceneNumber(mesh.count, 0))),
        packed ? packed.count : Math.floor(transforms.length / 16)
      );
      if (count <= 0) continue;
      plan.instancedBases[i] = plan.nextID;
      plan.entries.push({ id: plan.nextID, group: "instanced", index: i, count: count, slot: plan.entries.length });
      plan.nextID += count;
    }
    return plan;
  }

  // sceneWebGPUPickEntryForID finds the plan entry that owns an ID and reports
  // the instance offset inside it.
  function sceneWebGPUPickEntryForID(plan: any, id: any) {
    var wanted = Math.floor(sceneNumber(id, 0));
    if (!plan || !Array.isArray(plan.entries) || wanted <= 0) return null;
    for (var i = 0; i < plan.entries.length; i += 1) {
      var entry = plan.entries[i];
      if (!entry) continue;
      if (wanted >= entry.id && wanted < entry.id + entry.count) {
        return { entry: entry, instanceIndex: wanted - entry.id };
      }
    }
    return null;
  }

  // sceneWebGPUPickSingleInstanceMesh clones a mesh down to the one instance
  // the GPU selected. sceneRaycastPickInstancedMeshes then computes the hit for
  // that instance with the identical math WebGL2 uses, instead of re-running
  // its nearest-instance search (which uses a sphere approximation and can
  // disagree with the exact rasterized answer).
  function sceneWebGPUPickSingleInstanceMesh(mesh: any, instanceIndex: any) {
    var transforms = mesh && mesh.transforms;
    var base = instanceIndex * 16;
    if (!transforms || typeof transforms.length !== "number" || base + 15 >= transforms.length) {
      return null;
    }
    var slice = new Float32Array(16);
    for (var k = 0; k < 16; k += 1) {
      slice[k] = sceneNumber(transforms[base + k], 0);
    }
    var clone = Object.create(Object.getPrototypeOf(mesh) || Object.prototype);
    for (var key in mesh) {
      if (Object.prototype.hasOwnProperty.call(mesh, key)) clone[key] = mesh[key];
    }
    clone.count = 1;
    clone.transforms = slice;
    // An object batch maps each slot back to its source object.
    if (mesh.sourceObjects) clone.sourceObjects = [mesh.sourceObjects[instanceIndex]];
    if (mesh.sourceObjectIndices) clone.sourceObjectIndices = [mesh.sourceObjectIndices[instanceIndex]];
    // Part of a batch with mirrored instances maps back to the whole batch.
    if (mesh.sourceInstances) clone.sourceInstances = [mesh.sourceInstances[instanceIndex]];
    return clone;
  }

  // Port of sceneNearestRaycastHit in 17-scene-input.ts.
  function sceneWebGPUPickNearestHit(current: any, candidate: any) {
    if (!candidate) return current;
    if (!current || candidate.distance < current.distance) return candidate;
    return current;
  }

  // sceneWebGPUPickRefineHit turns an ID into the full hit record by running
  // the shared CPU raycast on the ONE target the GPU selected.
  function sceneWebGPUPickRefineHit(bundle: any, plan: any, id: any, ray: any) {
    var found = sceneWebGPUPickEntryForID(plan, id);
    if (!found || !ray) return null;
    var entry = found.entry;

    if (entry.group === "mesh") {
      var raycastGroup = sceneWebGPUPickSharedFn("sceneRaycastPickGroup");
      var meshObjects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
      var obj = meshObjects[entry.index];
      if (!raycastGroup || !obj) return null;
      return raycastGroup(ray, [obj], bundle.worldMeshPositions, entry.index, bundle.worldMeshUVs);
    }

    var raycastInstanced = sceneWebGPUPickSharedFn("sceneRaycastPickInstancedMeshes");
    var instanced = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    var mesh = instanced[entry.index];
    if (!raycastInstanced || !mesh) return null;
    var single = sceneWebGPUPickSingleInstanceMesh(mesh, found.instanceIndex);
    if (!single) return null;
    var hit = raycastInstanced(ray, [single], entry.index);
    if (!hit) return null;
    // Report the real mesh and the real instance index, not the single-instance
    // clone the raycast ran against.
    // A batch hit already names the source object; keep it.
    if (hit.object === single) hit.object = mesh;
    if (!mesh.sourceInstances) hit.instanceIndex = found.instanceIndex;
    return hit;
  }

  // sceneWebGPUPickResolve produces the final hit record for a read-back ID.
  // It returns exactly what sceneRaycastPick returns on WebGL2: the same
  // fields, from the same helpers, plus `ray`. null means background.
  //
  // The third CPU group (bundle.objects over bundle.worldPositions) is merged
  // in on the CPU. The WebGPU renderer rasterizes bundle.worldPositions as a
  // line list, never as triangles, so that group has no ID-buffer draw to
  // resolve. Merging by nearest distance keeps coverage identical to
  // sceneRaycastPick.
  function sceneWebGPUPickResolve(bundle: any, plan: any, id: any, ray: any) {
    if (!bundle || !ray) return null;
    var hit = sceneWebGPUPickRefineHit(bundle, plan, id, ray);
    var raycastGroup = sceneWebGPUPickSharedFn("sceneRaycastPickGroup");
    if (raycastGroup && Array.isArray(bundle.objects) && bundle.objects.length > 0) {
      hit = sceneWebGPUPickNearestHit(
        hit,
        raycastGroup(ray, bundle.objects, bundle.worldPositions, 0, null)
      );
    }
    var raycastLines = sceneWebGPUPickSharedFn("sceneRaycastPickLineDrawn");
    if (raycastLines) hit = sceneWebGPUPickNearestHit(hit, raycastLines(ray, bundle));
    if (hit) hit.ray = ray;
    return hit;
  }

  function sceneWebGPUPickSnapshotBundle(bundle: any) {
    if (!bundle || !Array.isArray(bundle.meshObjects)) return bundle;
    var copy = Object.assign({}, bundle);
    copy.meshObjects = bundle.meshObjects.map(function(obj: any) {
      if (!obj || !obj.retainedGeometry || !obj.modelMatrix || obj.modelMatrix.length < 16) {
        return obj;
      }
      return Object.assign({}, obj, { modelMatrix: new Float32Array(obj.modelMatrix) });
    });
    return copy;
  }

  // The picker owns a single in-flight readback and borrows mesh buffers through the adapter.
  function createSceneWebGPUPicker(device: any, adapter: any) {
    if (!device || !adapter) return null;

    var vertexModule = null;
    var instancedVertexModule = null;
    var fragmentModule = null;
    var bindGroupLayout: any = null;
    var pipelineLayout = null;
    var pipeline: any = null;
    var instancedPipeline: any = null;
    var uniformBuffer: any = null;
    var bindGroup: any = null;
    var idTexture: any = null;
    var idView: any = null;
    var depthTexture: any = null;
    var depthView: any = null;
    var idWidth = 0;
    var idHeight = 0;
    var initFailed = false;
    var uniformSlots = 0;
    var uniformData: any = null;
    var uniformIDs = null;
    var pending: any = null;
    // Superseded requests whose copy is already on the GPU. Their callbacks
    // never fire, but their staging buffers must still be mapped and released
    // or the buffer leaks. Mirrors retiredPicks in render/bundle/pick.go.
    var retired: any[] = [];
    var stats = { requests: 0, drops: 0, passes: 0, draws: 0, readbacks: 0, skipped: 0, lastID: 0, lastError: "" };

    function ensureResources() {
      if (initFailed) return false;
      if (pipeline && instancedPipeline) return true;
      try {
        vertexModule = device.createShaderModule({ label: "pick-vert", code: WGSL_PICK_VERTEX });
        instancedVertexModule = device.createShaderModule({ label: "pick-instanced-vert", code: WGSL_PICK_INSTANCED_VERTEX });
        fragmentModule = device.createShaderModule({ label: "pick-frag", code: WGSL_PICK_FRAGMENT });
        // hasDynamicOffset is what makes one buffer serve every draw. Without
        // it each draw would need its own writeBuffer, and because
        // queue.writeBuffer lands BEFORE the submitted commands run, every draw
        // in the pass would read the LAST baseID written. One slot per draw plus
        // a dynamic offset is the only correct single-buffer form.
        bindGroupLayout = wgpuBGL(device, "gosx-pick-frame", [[{ buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: SCENE_WEBGPU_PICK_SLOT_BYTES } }, 1]]);







        pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
        pipeline = wgpuCreatePickPipeline(
          device, pipelineLayout, vertexModule, fragmentModule,
          WGPU_SHADOW_VERTEX_LAYOUT, "gosx-pick"
        );
        instancedPipeline = wgpuCreatePickPipeline(
          device, pipelineLayout, instancedVertexModule, fragmentModule,
          WGPU_SHADOW_INSTANCED_VERTEX_LAYOUT, "gosx-pick-instanced"
        );
        return true;
      } catch (err) {
        initFailed = true;
        stats.lastError = String(err && ((err as Error).message || err) || "pick-init-failed");
        adapter.onError?.(stats.lastError);
        return false;
      }
    }

    function ensureTargets(width: any, height: any) {
      if (idTexture && idWidth === width && idHeight === height) return true;
      if (idTexture) idTexture.destroy();
      if (depthTexture) depthTexture.destroy();
      idTexture = depthTexture = null;
      idView = depthView = null;
      idWidth = idHeight = 0;
      try {
        idTexture = device.createTexture({
          label: "gosx-pick-id",
          size: [width, height, 1],
          format: SCENE_WEBGPU_PICK_ID_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        depthTexture = device.createTexture({
          label: "gosx-pick-depth",
          size: [width, height, 1],
          format: "depth24plus",
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
        idView = idTexture.createView();
        depthView = depthTexture.createView();
        idWidth = width;
        idHeight = height;
        return true;
      } catch (err) {
        stats.lastError = String(err && ((err as Error).message || err) || "pick-target-failed");
        adapter.onError?.(stats.lastError);
        return false;
      }
    }

    // ensureUniformSlots grows the uniform buffer to hold one 256-byte slot per
    // plan entry, and rebuilds the bind group to match. Returns the slot count
    // the buffer can serve; entries past it are skipped and counted.
    function ensureUniformSlots(wanted: any) {
      var need = Math.max(1, Math.min(wanted, SCENE_WEBGPU_PICK_MAX_SLOTS));
      if (uniformBuffer && uniformSlots >= need) return uniformSlots;
      if (uniformBuffer) uniformBuffer.destroy();
      uniformBuffer = device.createBuffer({
        label: "gosx-pick-uniforms",
        size: need * SCENE_WEBGPU_PICK_ROW_ALIGNMENT,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      bindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [{
          binding: 0,
          resource: { buffer: uniformBuffer, offset: 0, size: SCENE_WEBGPU_PICK_ROW_ALIGNMENT },
        }],
      });
      uniformSlots = need;
      uniformData = new Float32Array(need * SCENE_WEBGPU_PICK_ROW_ALIGNMENT / 4);
      uniformIDs = new Uint32Array(uniformData.buffer);
      return uniformSlots;
    }

    // uploadPickUniforms fills every slot and uploads them in ONE writeBuffer,
    // before the pass begins. Slot i holds the view-projection matrix and the
    // base ID of plan entry i.
    function uploadPickUniforms(plan: any, viewProjection: any, bundle: any) {
      var slots = ensureUniformSlots(plan.entries.length);
      var floatsPerSlot = SCENE_WEBGPU_PICK_ROW_ALIGNMENT / 4;
      var used = Math.min(plan.entries.length, slots);
      for (var i = 0; i < used; i += 1) {
        var base = i * floatsPerSlot;
        if (viewProjection && viewProjection.length >= 16) {
          for (var k = 0; k < 16; k += 1) uniformData[base + k] = viewProjection[k];
        }
        uniformIDs[base + 16] = plan.entries[i].id >>> 0;
        uniformIDs[base + 17] = 0;
        uniformIDs[base + 18] = 0;
        uniformIDs[base + 19] = 0;
        var entry = plan.entries[i];
        var meshObjects = bundle && Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
        var obj = entry && entry.group === "mesh" ? meshObjects[entry.index] : null;
        var model = obj && obj.retainedGeometry && obj.modelMatrix && obj.modelMatrix.length >= 16
          ? obj.modelMatrix
          : null;
        for (var mk = 0; mk < 16; mk++) {
          uniformData[base + 20 + mk] = model
            ? sceneNumber(model[mk], mk % 5 === 0 ? 1 : 0)
            : (mk % 5 === 0 ? 1 : 0);
        }
      }
      if (plan.entries.length > slots) stats.skipped += plan.entries.length - slots;
      device.queue.writeBuffer(uniformBuffer, 0, uniformData, 0, used * floatsPerSlot);
      return used;
    }

    // queuePick records a request in the caller's pointer space. x, y, width,
    // and height must be the SAME values the caller feeds sceneScreenToRay, so
    // the GPU pixel and the CPU ray agree. Only one pick may wait at a time;
    // a newer request replaces an older one that has not been submitted yet,
    // matching QueuePickResult in render/bundle/pick.go.
    function queuePick(x: any, y: any, width: any, height: any, callback: any) {
      if (typeof callback !== "function") return false;
      stats.requests += 1;
      if (pending) {
        stats.drops += 1;
        pending.superseded = true;
        if (pending.submitted && !pending.reading) {
          // The GPU already owns this copy. Keep the request so finishReadback
          // still maps and frees its staging buffer.
          retired.push(pending);
        } else if (!pending.submitted && pending.staging) {
          try { pending.staging.destroy(); } catch {}
        }
        // A request already reading owns its own cleanup.
      }
      pending = {
        x: sceneNumber(x, 0),
        y: sceneNumber(y, 0),
        width: Math.max(1, sceneNumber(width, 1)),
        height: Math.max(1, sceneNumber(height, 1)),
        callback: callback,
        submitted: false,
        superseded: false,
        reading: false,
        staging: null,
        bundle: null,
        plan: null,
        ray: null,
      };
      return true;
    }

    function failPending(request: any) {
      if (!request || request.superseded) return;
      if (pending === request) pending = null;
      request.callback(null);
    }

    // recordPickPass draws the pickable geometry of `bundle` into the ID
    // texture and records the 1x1 copy. Call it with the frame encoder AFTER
    // the main pass has ended, so every vertex and transform buffer exists.
    // targetWidth/targetHeight are the render-target size in device pixels.
    function recordPickPass(encoder: any, bundle: any, targetWidth: any, targetHeight: any) {
      var request = pending;
      if (!request || request.submitted || !encoder || !bundle) return false;
      var deviceWidth = Math.max(1, Math.floor(targetWidth));
      var deviceHeight = Math.max(1, Math.floor(targetHeight));

      var scaleX = deviceWidth / request.width;
      var scaleY = deviceHeight / request.height;
      var px = Math.floor(request.x * scaleX);
      var py = Math.floor(request.y * scaleY);
      if (px < 0 || py < 0 || px >= deviceWidth || py >= deviceHeight) {
        // Outside the surface. Report background, exactly like the
        // out-of-bounds branch of recordPickCopy in render/bundle/pick.go.
        failPending(request);
        return false;
      }

      var plan = sceneWebGPUPickIDPlan(bundle);
      var screenToRay = sceneWebGPUPickSharedFn("sceneScreenToRay");
      if (!screenToRay) {
        failPending(request);
        return false;
      }
      var ray = screenToRay(request.x, request.y, request.width, request.height, bundle.camera);
      if (!ensureResources() || !ensureTargets(deviceWidth, deviceHeight)) {
        failPending(request);
        return false;
      }

      var staging = null;
      try {
        staging = device.createBuffer({
          label: "gosx-pick-staging",
          size: SCENE_WEBGPU_PICK_ROW_ALIGNMENT,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
        });
      } catch (err) {
        stats.lastError = String(err && ((err as Error).message || err) || "pick-staging-failed");
        failPending(request);
        return false;
      }

      // Fill every uniform slot BEFORE the pass. queue.writeBuffer lands ahead
      // of the submitted commands, so per-draw writes would all collapse onto
      // the last value.
      var slots = uploadPickUniforms(
        plan,
        adapter.viewProjection?.() ?? null,
        bundle
      );

      var pass = encoder.beginRenderPass({
        label: "gosx-pick-pass",
        colorAttachments: [{
          view: idView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        }],
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: "clear",
          depthClearValue: 1.0,
          depthStoreOp: "discard",
        },
      });
      // Only the pointer pixel is ever read back, so scissor the pass to it.
      // Vertex work still runs, fragment work does not.
      pass.setScissorRect(px, py, 1, 1);
      var draws = drawPickPass(pass, bundle, plan, slots);
      pass.end();

      encoder.copyTextureToBuffer(
        { texture: idTexture, origin: { x: px, y: py, z: 0 } },
        { buffer: staging, bytesPerRow: SCENE_WEBGPU_PICK_ROW_ALIGNMENT, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 }
      );

      request.staging = staging;
      // Retained objects intentionally reuse one compact model-matrix array
      // across animation frames. Pick readback completes later, so snapshot
      // only those 64-byte matrices here; otherwise CPU hit refinement could
      // observe a newer transform than the GPU ID pass rasterized.
      request.bundle = sceneWebGPUPickSnapshotBundle(bundle);
      request.plan = plan;
      request.ray = ray;
      request.submitted = true;
      stats.passes += 1;
      stats.draws += draws;
      return true;
    }

    // drawPickPass records one draw per plan entry, each bound to its own
    // uniform slot through a dynamic offset. `slots` is the number of entries
    // the uniform buffer can serve; entries past it are dropped, not misdrawn.
    function drawPickPass(pass: any, bundle: any, plan: any, slots: any) {
      var draws = 0;
      var meshRecord = adapter.meshPositions?.() ?? null;
      var meshObjects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
      var instanced = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      var boundPipeline = "";

      for (var e = 0; e < plan.entries.length && e < slots; e += 1) {
        var entry = plan.entries[e];
        if (!entry) continue;
        var offset = [entry.slot * SCENE_WEBGPU_PICK_ROW_ALIGNMENT];

        if (entry.group === "mesh") {
          var obj = meshObjects[entry.index];
          if (!obj) continue;
          var count = Math.floor(sceneNumber(obj.vertexCount, 0));
          if (count <= 0) continue;
          if (boundPipeline !== "mesh") {
            pass.setPipeline(wgpuRequirePipeline(pipeline));
            boundPipeline = "mesh";
          }
          pass.setBindGroup(0, bindGroup, offset);
          if (!adapter.bindMeshPositions(pass, 0, meshRecord, sceneNumber(obj.vertexOffset, 0), count, obj)) continue;
          pass.draw(count);
          draws += 1;
          continue;
        }

        var mesh = instanced[entry.index];
        if (!mesh) continue;
        var instanceCount = adapter.instancedCount(mesh);
        var transformData = adapter.instancedTransforms(mesh, instanceCount);
        if (!transformData) continue;
        var geom = adapter.instancedGeometry(mesh);
        if (!geom || geom.vertexCount <= 0) continue;
        if (boundPipeline !== "instanced") {
          pass.setPipeline(wgpuRequirePipeline(instancedPipeline));
          boundPipeline = "instanced";
        }
        pass.setBindGroup(0, bindGroup, offset);
        pass.setVertexBuffer(0, adapter.instancedGeometryBuffer(geom, "_gosxWGPUInstancedShadowPositionBuffer", geom.positions));
        pass.setVertexBuffer(1, adapter.instancedTransformBuffer(mesh, transformData));
        // Draw every instance in one call so occlusion between a mesh's own
        // instances is right. The shader stamps baseID + instance_index, so the
        // read-back ID still names one exact instance.
        pass.draw(geom.vertexCount, Math.min(instanceCount, entry.count));
        draws += 1;
      }
      return draws;
    }

    // finishReadback starts the async map for a submitted request. It never
    // blocks: mapAsync resolves on a later task, and the callback runs then.
    // Call it right after device.queue.submit.
    function finishReadback() {
      // Drain superseded requests first so their staging buffers are freed even
      // though nothing consumes their result.
      if (retired.length > 0) {
        var stale = retired;
        retired = [];
        for (var i = 0; i < stale.length; i += 1) startReadback(stale[i]);
      }
      return startReadback(pending);
    }

    function startReadback(request: any) {
      if (!request || !request.submitted || !request.staging || request.reading) return false;
      request.reading = true;
      var staging = request.staging;
      staging.mapAsync(GPUMapMode.READ).then(function() {
        var id = 0;
        try {
          id = new Uint32Array(staging.getMappedRange(0, 4).slice(0))[0] >>> 0;
        } catch (err) {
          stats.lastError = String(err && ((err as Error).message || err) || "pick-map-failed");
        }
        try { staging.unmap(); } catch {}
        staging.destroy();
        stats.readbacks += 1;
        stats.lastID = id;
        if (request.superseded) return;
        if (pending === request) pending = null;
        request.callback(sceneWebGPUPickResolve(request.bundle, request.plan, id, request.ray));
      }).catch(function(err: any) {
        stats.lastError = String(err && (err.message || err) || "pick-readback-failed");
        try { staging.destroy(); } catch {}
        if (request.superseded) return;
        if (pending === request) pending = null;
        request.callback(null);
      });
      return true;
    }

    function hasPending() {
      return Boolean(pending);
    }

    function diagnostics() {
      return {
        pickRequests: stats.requests,
        pickDrops: stats.drops,
        pickPasses: stats.passes,
        pickDraws: stats.draws,
        pickSkippedDraws: stats.skipped,
        pickReadbacks: stats.readbacks,
        pickLastID: stats.lastID,
        pickLastError: stats.lastError,
      };
    }

    function dispose() {
      for (const r of retired.concat(pending ? [pending] : [])) {
        r.superseded = true;
        if (r.staging && !r.reading) { try { r.staging.destroy(); } catch {} }
      }
      for (const t of [idTexture, depthTexture, uniformBuffer]) t?.destroy();
      retired = []; pending = idTexture = depthTexture = uniformBuffer = idView = depthView = bindGroup = pipeline = instancedPipeline = uniformData = uniformIDs = null;
      idWidth = idHeight = uniformSlots = 0;
    }

    return {
      preparePipelines: ensureResources,
      queuePick: queuePick,
      recordPickPass: recordPickPass,
      finishReadback: finishReadback,
      hasPending: hasPending,
      diagnostics: diagnostics,
      dispose: dispose,
    };
  }

  // Publish the pure pick helpers so tests and tooling can check them against
  // the WebGL2 pick contract without a GPU.
  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    window.__gosx_scene3d_api.sceneWebGPUPickIDPlan = sceneWebGPUPickIDPlan;
    window.__gosx_scene3d_api.sceneWebGPUPickEntryForID = sceneWebGPUPickEntryForID;
    window.__gosx_scene3d_api.sceneWebGPUPickAllowsObject = sceneWebGPUPickAllowsObject;
    window.__gosx_scene3d_api.sceneWebGPUPickResolve = sceneWebGPUPickResolve;
    window.__gosx_scene3d_api.createSceneWebGPUPicker = createSceneWebGPUPicker;
  }
