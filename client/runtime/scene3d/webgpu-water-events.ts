  // Object state and the buffers of queued drops and displacements.
  function sceneWaterObjectState(system: any, entry: any, timeSeconds: any, poolWidth: any, poolLength: any) {
    var kind = sceneWaterObjectKind(entry);
    if (!kind) {
      if (system) {
        system.waterObjectMoved = system.waterObjectActive === true;
        system.waterObjectKind = 0;
        system.waterObjectLabel = "";
        system.waterObjectActive = false;
        system.waterObjectSphereCount = 0;
        system.waterObjectHalfSize = { x: 0, y: 0, z: 0 };
        system.waterObjectCenter = { x: 0, y: 0, z: 0 };
        system.waterObjectDisplacementScale = 0;
        system.waterObjectSpheres = [];
      }
      return {
        kind: 0,
        center: { x: 0, y: 0, z: 0 },
        previous: { x: 0, y: 0, z: 0 },
        halfSize: { x: 0, y: 0, z: 0 },
        radius: 0,
        displacementScale: 0,
        subtype: 0,
        spheres: [],
      };
    }
    var currentWorld = sceneWaterObjectCenter(entry, timeSeconds);
    var current = sceneWaterNormalizeObjectCenter(currentWorld, poolWidth, poolLength);
    var signature = sceneWaterObjectMotionSignature(entry, kind);
    var lastCenter = system && system.waterObjectPrevious;
    var objectMoved = !lastCenter || system.waterObjectSignature !== signature ||
      current.x !== lastCenter.x || current.y !== lastCenter.y || current.z !== lastCenter.z;
    var previous = current;
    var explicitPreviousSignature = sceneWaterObjectExplicitPreviousSignature(entry, kind);
    if (system && explicitPreviousSignature && system.waterObjectExplicitPreviousSignature !== explicitPreviousSignature) {
      previous = sceneWaterNormalizeObjectCenter({
        x: sceneNumber(entry && entry.objectPreviousX, currentWorld.x),
        y: sceneNumber(entry && entry.objectPreviousY, currentWorld.y),
        z: sceneNumber(entry && entry.objectPreviousZ, currentWorld.z),
      }, poolWidth, poolLength);
      system.waterObjectExplicitPreviousSignature = explicitPreviousSignature;
    } else if (system && system.waterObjectSignature === signature && system.waterObjectPrevious) {
      previous = system.waterObjectPrevious;
    }
    var halfWidth = Math.max(0.0001, poolWidth);
    var halfLength = Math.max(0.0001, poolLength);
    var radius = sceneNumber(entry && entry.objectRadius, 0);
    if (radius <= 0) radius = kind === 1 ? 0.25 : 0.31;
    var halfSizeX = sceneNumber(entry && entry.objectHalfSizeX, 0);
    var halfSizeY = sceneNumber(entry && entry.objectHalfSizeY, 0);
    var halfSizeZ = sceneNumber(entry && entry.objectHalfSizeZ, 0);
    if (kind === 2) {
      if (halfSizeX <= 0) halfSizeX = radius;
      if (halfSizeY <= 0) halfSizeY = radius;
      if (halfSizeZ <= 0) halfSizeZ = radius;
    }
    var spheres = kind === 3 ? sceneWaterDisplacementSpheres(entry, poolWidth, poolLength) : [];
    var subtype = sceneWaterObjectSubtype(entry, kind);
    var active = kind === 1 || kind === 2 || spheres.length > 0;
    var normalizedHalfSize = {
      x: Math.max(0, halfSizeX) / halfWidth,
      y: Math.max(0, halfSizeY),
      z: Math.max(0, halfSizeZ) / halfLength,
    };
    var normalizedDisplacementScale = Math.max(0, sceneNumber(entry && entry.objectDisplacementScale, 1));
    if (system) {
      system.waterObjectMoved = objectMoved;
      system.waterObjectSignature = signature;
      system.waterObjectPrevious = current;
      system.waterObjectKind = active ? kind : 0;
      system.waterObjectActive = active;
      system.waterObjectSphereCount = spheres.length;
      system.waterObjectSubtype = active ? subtype : 0;
      system.waterObjectRadius = active ? Math.max(0.0001, radius) : 0;
      system.waterObjectLabel = kind === 1 ? "sphere" : kind === 2 ? "cube" : subtype === 1 ? "torus-knot" : subtype === 2 ? "mesh" : "compound";
      // Selena general-pass render-context support (surface/surfaceBelow/
      // caustics/compound-shadow context fields: objectHalf/objectCenter/
      // spheres[]): cache these the same way waterObjectRadius/waterObjectKind
      // already are, so per-pass Selena render-context builders read live
      // per-frame values instead of recomputing this function's math.
      system.waterObjectHalfSize = normalizedHalfSize;
      system.waterObjectCenter = current;
      system.waterObjectDisplacementScale = normalizedDisplacementScale;
      system.waterObjectSpheres = spheres;
    }
    return {
      kind: kind,
      center: current,
      previous: previous,
      halfSize: normalizedHalfSize,
      radius: Math.max(0.0001, radius) / halfLength,
      displacementScale: normalizedDisplacementScale,
      subtype: subtype,
      spheres: spheres,
    };
  }

  // Per-event arena slots: every queued event in one tick writes its own
  // uniform (and sphere snapshot) slot and dispatches through a bind group
  // bound to that slot, so later events cannot overwrite the uniforms an
  // earlier recorded dispatch will read at submission time. Slots are
  // reset each tick in updateWaterSystems; queue order makes next-tick
  // reuse safe. Retired (grown-past) arenas are destroyed at the next reset.
  type WaterEventBufferLike = { destroy: () => void };
  type WaterEventDeviceLike = {
    createBuffer(descriptor: { label: string; size: number; usage: number }): WaterEventBufferLike;
  };
  type WaterEventSystemLike = {
    _waterEventSlot?: number;
    _waterEventUniformBuffer?: WaterEventBufferLike | null;
    _waterEventSphereBuffer?: WaterEventBufferLike | null;
    _waterEventUniformCapacity?: number;
    _waterEventSphereCapacity?: number;
    _waterEventRetiredBuffers?: WaterEventBufferLike[];
    activeIndex?: number;
    bufferA?: unknown;
    bufferB?: unknown;
  };
  function waterEventSlot(system: WaterEventSystemLike): number {
    var slot = Math.max(0, Math.floor(sceneNumber(system && system._waterEventSlot, 0)));
    system._waterEventSlot = slot + 1;
    return slot;
  }
  function ensureWaterEventArena(system: WaterEventSystemLike, device: WaterEventDeviceLike, uniform: boolean, slotsNeeded: number) {
    var bufKey: "_waterEventUniformBuffer" | "_waterEventSphereBuffer" = uniform ? "_waterEventUniformBuffer" : "_waterEventSphereBuffer";
    var capKey: "_waterEventUniformCapacity" | "_waterEventSphereCapacity" = uniform ? "_waterEventUniformCapacity" : "_waterEventSphereCapacity";
    var bytes = uniform ? WATER_EVENT_UNIFORM_BYTES : WATER_EVENT_SPHERE_BYTES;
    var capacity = Math.max(0, Math.floor(sceneNumber(system[capKey], 0)));
    if (system[bufKey] && capacity >= slotsNeeded) return;
    var next = Math.max(WATER_EVENT_UNIFORM_SLOTS, capacity);
    while (next < slotsNeeded) next *= 2;
    if (system[bufKey]) (system._waterEventRetiredBuffers || (system._waterEventRetiredBuffers = [])).push(system[bufKey]!);
    system[bufKey] = device.createBuffer({
      label: uniform ? "gosx-water-event-uniforms" : "gosx-water-event-spheres",
      size: next * bytes,
      usage: (uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE) | GPUBufferUsage.COPY_DST,
    });
    system[capKey] = next;
  }
  function ensureWaterEventArenas(system: WaterEventSystemLike, device: WaterEventDeviceLike, slotsNeeded: number) {
    ensureWaterEventArena(system, device, true, slotsNeeded);
    ensureWaterEventArena(system, device, false, slotsNeeded);
  }
  function destroyRetiredWaterEventArenas(system: WaterEventSystemLike) {
    var retired = system && system._waterEventRetiredBuffers;
    if (!Array.isArray(retired)) return;
    for (var i = 0; i < retired.length; i++) if (retired[i] && typeof retired[i].destroy === "function") retired[i].destroy();
    system._waterEventRetiredBuffers = [];
  }
  function createWaterEventComputeBindGroup(system: WaterEventSystemLike, waterState: any, device: any, uniformSlot: number, sphereSlot: number) {
    var readBuffer = system.activeIndex === 0 ? system.bufferA : system.bufferB;
    var writeBuffer = system.activeIndex === 0 ? system.bufferB : system.bufferA;
    return device.createBindGroup({
      label: "gosx-water-event-compute-bg",
      layout: waterState.waterComputeBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: system._waterEventUniformBuffer, offset: uniformSlot * WATER_EVENT_UNIFORM_BYTES, size: WATER_EVENT_UNIFORM_BYTES } },
        { binding: 1, resource: { buffer: readBuffer } },
        { binding: 2, resource: { buffer: writeBuffer } },
        { binding: 3, resource: { buffer: system._waterEventSphereBuffer, offset: sphereSlot * WATER_EVENT_SPHERE_BYTES, size: WATER_EVENT_SPHERE_BYTES } },
      ],
    });
  }
  function snapshotWaterEventSpheres(system: WaterEventSystemLike, waterState: any, device: any, sphereSlot: number) {
    if (!system._waterEventSphereBuffer || !waterState.waterObjectSphereScratch) return;
    var data = waterState.waterObjectSphereScratch;
    device.queue.writeBuffer(system._waterEventSphereBuffer, sphereSlot * WATER_EVENT_SPHERE_BYTES, data.slice ? data.slice() : data);
  }

  function dispatchWaterObjectDisplacementEvents(system: any, entry: any, encoder: any, pipeline: any, currentTime: any, waterState: any, device: any) {
    if (!system || !encoder || !pipeline) {
      return { dispatches: 0, selena: 0, selenaFallback: 0, lastID: Math.max(0, Math.floor(sceneNumber(system && system.lastObjectDisplacementEventID, 0))) };
    }
    var events = sceneWaterObjectDisplacementEvents(entry);
    if (!events.length) {
      return { dispatches: 0, selena: 0, selenaFallback: 0, lastID: Math.max(0, Math.floor(sceneNumber(system.lastObjectDisplacementEventID, 0))) };
    }
    var lastID = Math.max(0, Math.floor(sceneNumber(system.lastObjectDisplacementEventID, 0)));
    var nextLastID = lastID;
    var dispatches = 0;
    var selenaDispatches = 0;
    var selenaFallbacks = 0;
    for (var i = 0; i < events.length; i++) {
      var event = events[i];
      var id = sceneWaterObjectDisplacementEventID(event);
      if (id <= lastID) continue;
      var eventEntry = sceneWaterObjectDisplacementEventEntry(entry, event);
      var kind = sceneWaterObjectKind(eventEntry);
      if (!kind) {
        nextLastID = Math.max(nextLastID, id);
        continue;
      }
      var slot = waterEventSlot(system);
      ensureWaterEventArenas(system, device, slot + 1);
      device.queue.writeBuffer(system._waterEventUniformBuffer, slot * WATER_EVENT_UNIFORM_BYTES, sceneWaterUniformData(system, eventEntry, 0, currentTime, { transientObject: true }, waterState, device));
      snapshotWaterEventSpheres(system, waterState, device, slot);
      eventEntry._waterEventSlot = slot;
      system._waterEventSlotCurrent = slot;
      // Routed through dispatchWaterComputeStage (not dispatchWaterPass
      // directly) so a per-event displacement dispatch ALSO gets the
      // descriptor-driven Selena compute path, using system.
      // _waterComputeObjectState -- freshly stashed by the
      // sceneWaterUniformData call immediately above -- for this event's
      // own object state (see sceneWaterDisplacementSelenaRenderContext).
      var eventResult = dispatchWaterComputeStage(encoder, system, eventEntry, "displacement", pipeline, undefined, waterState, device, createWaterEventComputeBindGroup(system, waterState, device, slot, slot));
      system._waterEventSlotCurrent = undefined;
      var eventDispatches = eventResult.dispatches;
      selenaDispatches += eventResult.selena;
      selenaFallbacks += eventResult.selenaFallback;
      if (eventDispatches > 0) {
        dispatches += eventDispatches;
        nextLastID = Math.max(nextLastID, id);
      }
    }
    if (nextLastID > lastID) system.lastObjectDisplacementEventID = nextLastID;
    return { dispatches: dispatches, selena: selenaDispatches, selenaFallback: selenaFallbacks, lastID: nextLastID };
  }

  // dispatchWaterDropEvents mirrors dispatchWaterObjectDisplacementEvents
  // immediately above, but for the queued-drop trail (see
  // sceneManagedFluidObjectQueueDrop in 19b-scene-control-forms.ts): a fast
  // pointer stroke can fire several drops between two rendered frames, and
  // upstream (evanw) injects one per DOM event, so a single-slot scalar
  // (entry.dropEventID/dropX/dropZ) would silently coalesce a burst into
  // one ripple. entry.dropEvents carries every drop queued since the last
  // consumed id; each gets its own per-event uniform write + "drop" compute
  // dispatch, same shape as the per-event displacement path. The legacy
  // scalar dispatch below (entry.dropEventID) stays intact as the fallback
  // for any caller that still only supplies the single-shot fields.

  function dispatchWaterDropEvents(system: any, entry: any, encoder: any, pipeline: any, currentTime: any, waterState: any, device: any) {
    if (!system || !encoder || !pipeline) {
      return { dispatches: 0, selena: 0, selenaFallback: 0, lastID: Math.max(0, Math.floor(sceneNumber(system && system.lastDropEventID, 0))) };
    }
    var events = sceneWaterDropEvents(entry);
    if (!events.length) {
      return { dispatches: 0, selena: 0, selenaFallback: 0, lastID: Math.max(0, Math.floor(sceneNumber(system.lastDropEventID, 0))) };
    }
    var lastID = Math.max(0, Math.floor(sceneNumber(system.lastDropEventID, 0)));
    var nextLastID = lastID;
    var dispatches = 0;
    var selenaDispatches = 0;
    var selenaFallbacks = 0;
    for (var i = 0; i < events.length; i++) {
      var event = events[i];
      var id = sceneWaterDropEventID(event);
      if (id <= lastID) continue;
      var eventEntry = sceneWaterDropEventEntry(entry, event);
      var slot = waterEventSlot(system);
      ensureWaterEventArenas(system, device, slot + 1);
      device.queue.writeBuffer(system._waterEventUniformBuffer, slot * WATER_EVENT_UNIFORM_BYTES, sceneWaterUniformData(system, eventEntry, 0, currentTime, { transientObject: true }, waterState, device));
      snapshotWaterEventSpheres(system, waterState, device, slot);
      eventEntry._waterEventSlot = slot;
      var eventResult = dispatchWaterComputeStage(encoder, system, eventEntry, "drop", pipeline, undefined, waterState, device, createWaterEventComputeBindGroup(system, waterState, device, slot, slot));
      var eventDispatches = eventResult.dispatches;
      selenaDispatches += eventResult.selena;
      selenaFallbacks += eventResult.selenaFallback;
      if (eventDispatches > 0) {
        dispatches += eventDispatches;
        nextLastID = Math.max(nextLastID, id);
      }
    }
    if (nextLastID > lastID) system.lastDropEventID = nextLastID;
    return { dispatches: dispatches, selena: selenaDispatches, selenaFallback: selenaFallbacks, lastID: nextLastID };
  }

  // M6 per-frame churn audit (water-parity-campaign), noted but NOT fixed
  // here: like the uniform "commit" write (see waterUniformSnapshotChanged),
  // this re-uploads objectSphereBuffer unconditionally on EVERY
  // sceneWaterUniformData call (both the per-frame {transientObject:true}
  // pack and the per-tick "commit" pack, i.e. up to twice a tick) even when
  // the compound-sphere layout hasn't moved. Deferring a dedup here rather
  // than bolting on a second ad hoc snapshot comparator: this buffer is
  // consumed as a STORAGE binding (sceneSelenaLiveBuffer's "objectSpheres"
  // case) by more than one pass with different freshness requirements (the
  // continuous per-frame object-displacement dispatch above legitimately
  // needs it live while dragging), and getting that gating wrong silently
  // corrupts a live displacement compute run rather than just staling a
  // cosmetic shimmer term the way the uniform-block skip's fallback-only
  // tradeoff does. Worth a follow-up with dedicated verification, not a
  // same-pass copy-paste of this file's other dedup.
  function sceneWaterWriteObjectSphereBuffer(system: any, spheres: any, waterState: any, device: any) {
    if (!system || !system.objectSphereBuffer) return;
    waterState.waterObjectSphereScratch.fill(0);
    var source = Array.isArray(spheres) ? spheres : [];
    for (var i = 0; i < source.length && i < WATER_MAX_DISPLACEMENT_SPHERES; i++) {
      var sphere = source[i] || {};
      var offset = i * 4;
      waterState.waterObjectSphereScratch[offset] = sceneNumber(sphere.x, 0);
      waterState.waterObjectSphereScratch[offset + 1] = sceneNumber(sphere.y, 0);
      waterState.waterObjectSphereScratch[offset + 2] = sceneNumber(sphere.z, 0);
      waterState.waterObjectSphereScratch[offset + 3] = Math.max(0.0001, sceneNumber(sphere.radius, 0));
    }
    device.queue.writeBuffer(system.objectSphereBuffer, 0, waterState.waterObjectSphereScratch);
  }
