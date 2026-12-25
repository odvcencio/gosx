  // The WebGL2 renderer. Its shaders, passes and programs are in the other webgl-*.ts files of the chunk.
  function scenePBRVertexSlice(source: any, offset: number, count: number, stride: number, scratch: Float32Array) {
    const length = count * stride;
    const start = offset * stride;
    // Float32 draw streams can reach WebGL directly. Views retain their
    // exact bits, including UVs and normals, without a per-vertex copy.
    if (source instanceof Float32Array && Number.isInteger(start) && Number.isInteger(length) &&
        start >= 0 && length >= 0 && start + length <= source.length) {
      return source.subarray(start, start + length);
    }
    for (let i = 0; i < length; i++) {
      scratch[i] = source && source[start + i] !== undefined ? +source[start + i] : 0;
    }
    return scratch.subarray(0, length);
  }

  function sceneWebGLSafeCreatePBRLobeResources(): any {
    return typeof sceneWebGLCreatePBRLobeResources === "function"
      ? sceneWebGLCreatePBRLobeResources()
      : { atlases: new Map(), bake: null, placeholder: null, programs: new Map() };
  }
  function sceneWebGLSafeUploadPBRLobeUniforms(gl: any, uniforms: any, mat: any, textureCache: any, lobeReady: any): number {
    return typeof sceneWebGLUploadPBRLobeUniforms === "function" ? sceneWebGLUploadPBRLobeUniforms(gl, uniforms, mat, textureCache, lobeReady) : 0;
  }

  function createScenePBRRenderer(gl: any, canvas: any) {
    let selectiveBloom = false, lastPostEffects: any[] | null = null;

    const pbrProgram = createScenePBRProgram(gl);
    if (!pbrProgram) {
      return null;
    }

    const program = pbrProgram.program;
    const attribs = pbrProgram.attributes;
    const uniforms = pbrProgram.uniforms;
    const lineProgram = createSceneWebGLProgram(gl);
    const surfaceProgram = createSceneWebGLSurfaceProgram(gl);
    const lineResources = lineProgram && typeof createSceneWebGLResources === "function"
      ? createSceneWebGLResources(gl, lineProgram, surfaceProgram)
      : null;

	    // Skinned PBR program — compiled lazily on first skinned object.
	    var skinnedProgram: any = null;
	    var skinnedProgramFailed = false;
    var detailResources: any = { programs: new Map(), atlases: new Map(), materials: new Map(), bake: null }, lobeResources = sceneWebGLSafeCreatePBRLobeResources(), pbrVariantCreators = sceneWebGLVariantCreators(lobeResources);
    var clusteredPBRProgram: any = null, clusteredPBRProgramFailed = false;
    var clusterLightingResources: any = { clusterLightTexture: null, clusterDataTexture: null };
    var detailEnabled = true;
    var customProgramCache = new Map(), selenaSurfacePrograms = new Map();
    var selenaProgramCache = new Map();

    // Shadow program (depth-only shader for shadow pass).
    const shadowProgram = createSceneShadowProgram(gl, false, false);

    // Shadow resources — up to 2 directional light shadow maps.
    // Created lazily on first use, reused across frames.
    var shadowSlots: any[] = [null, null];
    var shadowAtlas = createSceneWebGLShadowAtlas(gl);
    // Static shadow layer passes drawn since mount: the layer is drawn only when its key changes.
    var shadowStaticPassCount = 0;

    // Post-processing pipeline — created lazily when postEffects are present.
    var postProcessor: any = null;
    //
    var skyResources: any = { renderer: null }, oceanResources: any = { renderer: null, failed: false }, terrainResources: any = {};
    var transmissionResources = sceneCreateTransmissionWebGL(gl);
    var frameLinear = false;
    const programPreparation: ScenePBRPreparationHooks = { ensureSelenaProgram, ensureSelenaSurface: (m: any, s: any) => sceneWebGLSelenaSurfaceProgram(gl, selenaSurfacePrograms, m, s),
      ensureSkinnedProgram, ensureCustomProgram, ensureInstancedProgram, ensurePointsAuthoredGLProgram, ensurePointsProgram, skyResources,
      textureCache: null, placeholder: null, resolveUniform: selenaUniformValue, postProcessor: null, ensureDetail: selectDetailLobeProgram, ensureInstancedDetail: selectInstancedDetailLobeProgram, ensureSoftParticles: () => softParticles.prepare(), ensureShadow: (m: any, kind: string) => { if (kind === "instanced") rigidShadowProgram ||= createSceneShadowProgram(gl, true, false); sceneWebGLWarmShadow(gl, shadowState, m, kind); } };

    // Per-frame shadow state, shared between render() and drawPBRObjectList().
    // Light matrices now live on the per-cascade objects in shadowSlots[s];
    // only the light-index lookup table remains renderer-scoped.
    var shadowLightIndices = [-1, -1];

    // Persistent GPU buffers.
    const positionBuffer = gl.createBuffer();
    const normalBuffer = gl.createBuffer();
    const uvBuffer = gl.createBuffer();
    const tangentBuffer = gl.createBuffer();
    const jointsBuffer = gl.createBuffer();
    const weightsBuffer = gl.createBuffer();
    const selenaPlaceholderTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, selenaPlaceholderTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    scenePBRTextureParameters(gl, gl.LINEAR);

    // Points program — compiled lazily on first points entry.
    var pointsProgram: any = null;
    // Per-layer authored GLSL program cache: layerID → {program, attrs, uniforms} | {failed:true}
    var pointsAuthoredGLPrograms = new Map();

    // Keep GPU storage at renderer scope: repeated static uploads previously
    // caused particle-heavy scenes to hit Firefox's script watchdog.
    // Geometry uses a typed-array WeakMap and uploads once with STATIC_DRAW.
    // Points use stable IDs plus attribute slots: fresh wrappers reuse VBOs,
    // while replaced arrays delete the old VBO before allocating its successor.
    // Dynamic particles reuse per-entry DYNAMIC_DRAW storage with bufferSubData.
    // Instanced streams retain bit-exact snapshots and upload changed spans.
    // Every owned buffer registers in pointsEntryBuffers for unmount cleanup.
    const staticMeshArrayVBOs = new WeakMap();
    const pointsEntryBuffers = new Set();
    const instancedStreamRecords = new Map();
    var instancedStreamEpoch = 0;
    const crowdAtlasTextures = new Map();
    let crowdProgram: any = null, crowdShadowProgram: any = null, crowdFrame = 0;
    let crowdPaletteUploads = 0, crowdPaletteBytes = 0;
    let crowdCapabilities: any = null, crowdCapabilityError: any = null;
    function prepareCrowdAtlas(atlas: any) {
      let record = crowdAtlasTextures.get(atlas);
      if (record) { record.lastUsed = crowdFrame; return record; }
      if (crowdPaletteBytes + atlas.data.byteLength > 32 * 1024 * 1024) throw new Error("crowd palette residency budget exceeded");
      if (crowdCapabilityError) throw crowdCapabilityError;
      if (!crowdCapabilities) {
        const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        const unit = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) - 1;
        if (gl.getParameter(gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS) < 1 || unit < gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)) {
          crowdCapabilityError = new Error("crowd palette capability unavailable"); throw crowdCapabilityError;
        }
        crowdCapabilities = { maxSize, unit };
      }
      const { maxSize, unit } = crowdCapabilities;
      if (atlas.width > maxSize || atlas.height > maxSize) throw new Error("crowd palette capability unavailable: texture dimensions");
      try {
        if (!crowdProgram) crowdProgram = createScenePBRInstancedProgram(gl, true);
        if (!crowdShadowProgram) crowdShadowProgram = createSceneShadowProgram(gl, true, true);
        if (!crowdProgram || !crowdShadowProgram) throw new Error("crowd palette shader unavailable");
      } catch (error) {
        crowdCapabilityError = error; throw error;
      }
      const previousActive = gl.getParameter(gl.ACTIVE_TEXTURE);
      const previousFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
      gl.activeTexture(gl.TEXTURE0 + unit);
      const previousBinding = gl.getParameter(gl.TEXTURE_BINDING_2D);
      let texture = null;
      try {
        texture = gl.createTexture();
        if (!texture) throw new Error("crowd palette texture allocation failed");
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, atlas.width, atlas.height, 0, gl.RGBA, gl.FLOAT, atlas.data);
        if (gl.getError() !== gl.NO_ERROR) throw new Error("crowd palette upload failed");
        record = { texture, unit, lastUsed: crowdFrame };
        crowdAtlasTextures.set(atlas, record); crowdPaletteUploads++; crowdPaletteBytes += atlas.data.byteLength;
      } catch (error) {
        if (texture) gl.deleteTexture(texture);
        crowdCapabilityError = error;
        throw error;
      } finally {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, previousBinding);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, Boolean(previousFlip));
        gl.activeTexture(previousActive);
      }
      record.lastUsed = crowdFrame;
      return record;
    }
    function disposeOwnedProgram(record: any) {
      if (!record) return;
      gl.deleteShader(record.vertexShader);
      gl.deleteShader(record.fragmentShader);
      gl.deleteProgram(record.program);
    }
    function disposeCrowdResources() {
      for (const record of crowdAtlasTextures.values()) gl.deleteTexture(record.texture);
      crowdAtlasTextures.clear();
      crowdPaletteBytes = 0;
      for (const cp of [crowdProgram, crowdShadowProgram, crowdMotionProgram, crowdMotionShadowProgram]) {
        disposeOwnedProgram(cp);
      }
      crowdProgram = crowdShadowProgram = null;
      crowdCapabilities = crowdCapabilityError = null;
      crowdMotionProgram = crowdMotionShadowProgram = crowdMotionShaderError = null;
    }
    function bindCrowdJointAttributes(obj: any, attributes: any, allowed: Record<number, boolean>) {
      for (const name of ["joints", "weights"]) {
        const location = attributes[name]; allowed[location] = true;
        bindScenePBRDirectAttribute(obj, name, location, 4, obj.vertices[name]);
      }
    }
    function bindCrowdAtlasAndJoints(batch: any, ip: any, allowed: Record<number, boolean>) {
      const record = prepareCrowdAtlas(batch.atlas);
      gl.activeTexture(gl.TEXTURE0 + record.unit); gl.bindTexture(gl.TEXTURE_2D, record.texture);
      gl.uniform1i(ip.uniforms.crowdAtlas, record.unit); gl.activeTexture(gl.TEXTURE0);
      gl.uniformMatrix4fv(ip.uniforms.crowdParent, false, batch.parent || SHADOW_IDENTITY_MODEL_MATRIX);
      gl.uniform4fv(ip.uniforms.crowdCut, batch.cut || SCENE_NO_CUT);
      bindCrowdJointAttributes(batch.objects[0], ip.attributes, allowed);
    }
    function bindCrowdBatch(batch: any, ip: any, allowed: any) {
      if (!batch.atlas) return;
      bindCrowdAtlasAndJoints(batch, ip, allowed);
      const location = ip.attributes.pose; allowed[location] = true;
      gl.bindBuffer(gl.ARRAY_BUFFER, uploadPackedStream(batch, "poses", batch.poses));
      gl.enableVertexAttribArray(location); gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 12, 0); gl.vertexAttribDivisor(location, 1);
      bindCrowdBatchColors(batch, ip, allowed);
    }
    function finishCrowdBatch(batch: any, ip: any) {
      if (batch.atlas) { gl.vertexAttribDivisor(ip.attributes.pose, 0); gl.disableVertexAttribArray(ip.attributes.pose); }
      finishCrowdBatchColors(ip);
    }

    // Per-agent tints (linear RGBA, 4 floats per agent) as an instance-rate attribute.
    // They upload when the record's colour generation changes, not with every pose revision.
    // The shadow programs have no a_instanceColor and skip this.
    function bindCrowdBatchColors(batch: any, ip: any, allowed: Record<number, boolean>) {
      const location = ip.attributes.instanceColor;
      if (!(location >= 0)) return;
      // The program keeps its uniforms between draws: say "no tint" whenever this batch has none.
      if (!batch.colors || batch.colors.length < batch.count * 4) { gl.uniform1i(ip.uniforms.hasInstanceColor, 0); return; }
      allowed[location] = true;
      const retained = batch._colorUploaded === undefined ? null : touchInstancedStream(batch, 0, "colors");
      let buffer = retained;
      if (!retained || batch._colorUploaded !== batch._colorGeneration) {
        batch._colorUploaded = batch._colorGeneration;
        buffer = uploadInstancedStream(batch, 0, "colors", batch.colors, batch.count * 4);
      }
      bindInstanceColors(ip, buffer);
      gl.uniform1i(ip.uniforms.hasInstanceColor, 1);
    }
    function bindInstanceColors(ip: any, buffer: WebGLBuffer | null, bindings?: SceneWebGLVAOAttributeSpec[]) {
      const location = ip.attributes.instanceColor;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(location, 1);
      bindings?.push({ location, buffer, size: 4, type: gl.FLOAT, divisor: 1 });
    }
    function finishCrowdBatchColors(ip: any) {
      const location = ip.attributes.instanceColor;
      if (!(location >= 0)) return;
      gl.vertexAttribDivisor(location, 0);
      gl.disableVertexAttribArray(location);
    }

    // --- GPU-driven crowd motion batch binding ---
    //
    // Reuses prepareCrowdAtlas for the joint palette texture (identical
    // format to the legacy crowd path); the clip table is a small uniform
    // array (see SCENE_CROWD_MOTION_ATTRIBUTES_GLSL's doc comment), so it
    // needs no texture-unit budget or cache of its own -- just one
    // gl.uniform4fv call per bound batch.
    //
    // SCENE_CROWD_MOTION_EXTRAPOLATION_SECONDS and
    // SCENE_CROWD_MOTION_RECORD_FLOATS mirror the same-named constants in
    // animation.ts (a JS-side module this chunk cannot import directly --
    // see that file's "GPU-driven crowd motion" section for why the two
    // chunks share no module graph). scene3d-crowd-motion-glsl-constants.
    // test.mjs asserts the literals stay equal.
    const SCENE_CROWD_MOTION_EXTRAPOLATION_SECONDS = 0.25;
    const SCENE_CROWD_MOTION_RECORD_FLOATS = 24;
    // JSON.parse returns the null value with a dynamic type. This keeps the
    // source parseable by the JavaScript-only Scene3D test harness.
    let crowdMotionProgram = JSON.parse("null"), crowdMotionShadowProgram = JSON.parse("null"), crowdMotionShaderError = JSON.parse("null");
    let crowdMotionNow = 0;
    function prepareCrowdMotionShaders() {
      if (crowdMotionProgram && crowdMotionShadowProgram) return true;
      if (crowdMotionShaderError) throw crowdMotionShaderError;
      try {
        if (!crowdMotionProgram) crowdMotionProgram = createScenePBRCrowdMotionProgram(gl);
        if (!crowdMotionShadowProgram) crowdMotionShadowProgram = createSceneShadowMotionProgram(gl);
        if (!crowdMotionProgram || !crowdMotionShadowProgram) throw new Error("crowd motion shader unavailable");
      } catch (error) {
        crowdMotionShaderError = error;
        crowdMotionProgram = crowdMotionShadowProgram = null;
        throw error;
      }
      return true;
    }
    // setCrowdMotionNow is called once per render() (see render()'s top),
    // not per batch or per instance -- the entire point of the GPU-motion
    // path is that advancing time costs one uniform write regardless of how
    // many crowd instances are on screen.
    //
    function setCrowdMotionNow(now: any) { crowdMotionNow = now; }

    // prepareCrowdMotionRecords grows batch.motion to fit batch.count
    // (geometric growth/shrink, matching the legacy transforms/poses buffers
    // above), then copies each instance's _crowdMotion.record into its slot
    // ONLY when that instance was marked dirty since the last call (a new
    // MotionFrame touched it) or the batch's membership/order changed (a
    // JSON scene command added, removed, or reordered an instance --
    // MotionFrame application itself always rejects a membership change, so
    // this is the only other way batch.objects can differ between calls).
    // Dirty flags persist until the next GPU upload. They let a later bind
    // upload only changed instance ranges, even if several snapshots arrive
    // before rendering. batch._motionGeneration advances only on a copy.
    //
    function prepareCrowdMotionRecords(batch: any, ranges: any = null) {
      prepareCrowdAtlas(batch.atlas);
      const stride = SCENE_CROWD_MOTION_RECORD_FLOATS;
      const needed = batch.count * stride;
      let resync = false;
      if (!batch.motion || batch.motion.length < needed || batch.motion.length > Math.max(stride * 8, needed * 4)) {
        let capacity = stride * 8;
        while (capacity < needed) capacity *= 2;
        batch.motion = new Float32Array(capacity);
        batch._motionDirtyFlags = new Uint8Array(capacity / stride);
        resync = true;
      }
      // A crowd batch record lists its agents in batch.members, edited in place
      // by its owner; batch.shape changes when they or their motion records do.
      const members = batch.members || batch.objects;
      if (batch.members) {
        resync = resync || batch._motionShape !== batch.shape || batch._motionCount !== batch.count;
        batch._motionShape = batch.shape; batch._motionCount = batch.count;
      } else {
        if (!resync && (!batch._motionMembers || batch._motionMembers.length !== batch.count)) resync = true;
        if (!resync) for (let i = 0; i < batch.count; i++) if (batch._motionMembers[i] !== members[i]) { resync = true; break; }
      }
      let touched = resync;
      if (resync) batch._motionDirtyFlags.fill(1, 0, batch.count);
      // A caller that knows which slots changed passes [start, end) pairs and
      // the scan skips every other slot.
      const scans = !resync && ranges ? ranges.length : 2;
      for (let r = 0; r < scans; r += 2) {
        const from = !resync && ranges ? Math.max(0, ranges[r]) : 0;
        const to = !resync && ranges ? Math.min(batch.count, ranges[r + 1]) : batch.count;
        for (let i = from; i < to; i++) {
          const motion = members[i]._crowdMotion;
          if (resync || motion.dirty) {
            batch.motion.set(motion.record, i * stride);
            batch._motionDirtyFlags[i] = 1;
            motion.dirty = false;
            touched = true;
          }
        }
      }
      if (touched) {
        batch._motionGeneration = (batch._motionGeneration || 0) + 1;
        if (!batch.members) batch._motionMembers = members.slice();
      }
    }

    // A steady-state bind only touches the stream's retirement epoch. Changed
    // instances form contiguous dirty runs. Keep at most 16 upload calls; for
    // more scattered changes, one covering range costs less CPU call time.
    //
    function crowdMotionStreamBuffer(batch: any) {
      const retained = touchInstancedStream(batch, 0, "motion");
      if (batch._motionUploadedGeneration !== batch._motionGeneration || !retained) {
        const ranges = batch._motionDirtyRanges || (batch._motionDirtyRanges = []);
        ranges.length = 0;
        const flags = batch._motionDirtyFlags;
        for (let i = 0; i < batch.count; i++) {
          if (!flags[i]) continue;
          const start = i;
          while (i + 1 < batch.count && flags[i + 1]) i++;
          ranges.push(start * SCENE_CROWD_MOTION_RECORD_FLOATS, (i + 1) * SCENE_CROWD_MOTION_RECORD_FLOATS);
        }
        if (!retained && !ranges.length) ranges.push(0, batch.count * SCENE_CROWD_MOTION_RECORD_FLOATS);
        if (ranges.length > 32) {
          ranges[1] = ranges[ranges.length - 1];
          ranges.length = 2;
        }
        batch._motionBuffer = uploadInstancedStream(batch, 0, "motion", batch.motion,
          batch.count * SCENE_CROWD_MOTION_RECORD_FLOATS, ranges);
        batch._motionUploadedGeneration = batch._motionGeneration;
        flags.fill(0, 0, batch.count);
      }
      return retained || batch._motionBuffer;
    }

    //
    function bindCrowdMotionBatch(batch: any, ip: any, allowed: any) {
      if (!batch.atlas) return;
      if (batch.clipTable.count > SCENE_CROWD_MOTION_MAX_CLIPS) {
        throw new Error("crowd motion clip table budget exceeded: " + batch.clipTable.count + " > " + SCENE_CROWD_MOTION_MAX_CLIPS);
      }
      bindCrowdAtlasAndJoints(batch, ip, allowed);
      gl.uniform4fv(ip.uniforms.crowdClipTable, batch.clipTable.data);
      gl.uniform1f(ip.uniforms.now, crowdMotionNow);
      gl.uniform1f(ip.uniforms.motionExtrapolationSeconds, SCENE_CROWD_MOTION_EXTRAPOLATION_SECONDS);
      const buffer = crowdMotionStreamBuffer(batch);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      const stride = SCENE_CROWD_MOTION_RECORD_FLOATS * 4;
      const layout = [
        ["motionPrevPos", 3, 0], ["motionPrevRot", 3, 12], ["motionPrevScale", 3, 24], ["tPrev", 1, 36],
        ["motionNextPos", 3, 40], ["motionNextRot", 3, 52], ["motionNextScale", 3, 64], ["tNext", 1, 76],
        ["animState", 4, 80],
      ];
      (batch._motionAttrs = layout).forEach(([name, components, byteOffset]: any) => {
        const location = ip.attributes[name]; allowed[location] = true;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, components, gl.FLOAT, false, stride, byteOffset);
        gl.vertexAttribDivisor(location, 1);
      });
      bindCrowdBatchColors(batch, ip, allowed);
    }
    //
    function finishCrowdMotionBatch(batch: any, ip: any) {
      if (!batch.atlas) return;
      finishCrowdBatchColors(ip);
      for (const [name] of batch._motionAttrs || []) {
        gl.vertexAttribDivisor(ip.attributes[name], 0);
        gl.disableVertexAttribArray(ip.attributes[name]);
      }
    }

    const rigidBatchRecords = new Map();
    const rigidObjectBatches = new Map();
    const prebuiltRigidBatchRecords = new Map();
    let prebuiltRigidBatchEpoch = 0;
    const meshColorVisibility = new Map();
    var rigidBatchSequence = 0;
    var rigidShadowProgram: any = null;
    var rigidShadowProgramFailed = false;
    var rigidFrameDraws = 0;
    var rigidFrameInstances = 0;
    var rigidFrameShadowDraws = 0;
    // Direct mesh buffers are renderer-owned. GPU handles must never live on
    // shared vertex objects: simultaneous renderers may use different
    // contexts, and context recovery may reuse the same JS `gl` identity
    // after all old handles have been deleted.
    const directMeshAttributeCache = new Map();
    var directMeshAttributeEpoch = 0;
    var retainedMeshBufferStats = {
      liveBytes: 0,
      hits: 0,
      misses: 0,
      uploadCalls: 0,
      uploadBytes: 0,
      allocations: 0,
      rebuilds: 0,
      revisionInvalidations: 0,
      retirements: 0,
    };
    var webGLTelemetryAttributeCache = Object.create(null);
    const staticPointEntries = new Set();
    const activeStaticPointEntries = new Set();
    const staticPointKeyedVBOs = new Map();
    const activeStaticPointKeys = new Set();
    const computeParticles = createSceneWebGLComputePoints(releaseStaticPointEntryBuffers);
    var softParticles = createSceneWebGLSoftParticles(gl), exposureGL = sceneWebGLPostfxAutoExposure(gl), motionHelpers = { attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute, indices: bindScenePBRDirectIndexBuffer, instanced: { geometry: getInstancedGeometry, owner: instancedStreamOwner, prepare: scenePrepareInstancedTransforms, capacity: sceneInstancedAttributeCapacity, renderPass: scenePBRObjectRenderPass, bindPositions: bindInstancedVertexAttribute, upload: uploadInstancedStream, bindMatrices: bindInstanceMatrixAttributes, finish: finishRigidBatchMatrices } };
    var lastPreparedScene: any = null; const frameInput: any = {}, skyDraw: any = {}; // reused each frame
    var webglComputeParticleDrawStats = {
      drawEntries: 0,
      drawInstances: 0,
      drawCalls: 0,
      authoredDrawEntries: 0,
      authoredDrawInstances: 0,
      authoredDrawCalls: 0,
      softDrawCalls: 0,
    };
    // Last string this renderer wrote per compute-particle-stats attribute,
    // so an unchanged 0-valued scene stops re-calling setAttribute every
    // frame. Renderer recreation rebuilds this cache from scratch.
    var lastPublishedComputeParticleAttrs = Object.create(null);
    //
    var lastPublishedComputeParticleMount: any = null;

    // webglRenderTruthStats accumulates OBSERVED GPU actions for one frame.
    // Every field counts something that either happened or provably did not;
    // none of it reflects configuration. Reset at the top of each render() so a
    // stalled renderer publishes zeros instead of a stale healthy-looking
    // snapshot -- a frozen counter that still reads "3 meshes" is exactly the
    // failure mode this module exists to remove.
    var webglRenderTruthStats: any = {
      meshDrawn: 0,
      meshViewCulled: 0,
      meshUndrawable: 0,
      meshMaterialFallback: 0,
      materialFallbacks: [],
      // Retained Selena draws skipped because a declared custom attribute had
      // no matching stream, or a component-count mismatch (see
      // bindSelenaCustomAttributes). Fail-closed, so this counts real misses,
      // never partial draws.
      selenaCustomAttributeSkips: 0,
      pointsSubmitted: 0,
      pointsDrawn: 0,
      pointInstancesSubmitted: 0,
      pointInstancesDrawn: 0,
      postChain: null,
      postDOMRegionBoundedPasses: 0,
      postDOMRegionBoundedSkips: 0,
      postDOMRegionBoundedPixels: 0,
    };

    function resetNumericStats(stats: any) {
      for (const key of Object.keys(stats)) if (typeof stats[key] === "number") stats[key] = 0;
    }
    function resetWebGLRenderTruthStats() {
      resetNumericStats(webglRenderTruthStats);
      webglRenderTruthStats.materialFallbacks.length = 0;
      webglRenderTruthStats.postChain = null;
    }

    // Material keys already reported this renderer's lifetime. A substitution is
    // a per-material fact, not a per-frame one: warning once keeps the console
    // readable at 60fps while still making the FIRST occurrence loud.
    var webglMaterialFallbackWarned = new Set();

    // noteWebGLMaterialFallback records that a mesh drew with a DIFFERENT
    // material than the one the author declared.
    //
    // Silence is the defect here, not the substitution. A renderer that
    // quietly swaps a material reports success and draws the wrong thing, and
    // the only way anyone finds out is by looking at the pixels. Every
    // fallback path therefore lands in the render-truth surface
    // (data-gosx-scene3d-render-mesh-material-fallback plus a decoded detail
    // string) and in the render-truth event journal, and warns once on the
    // console.
    //
    // reason values:
    //   selena-not-usable   material declares shaderBackend "selena" but the
    //                       renderer cannot build a program from it (missing
    //                       GLSL sources, or no shaderLayout.uniformBlock.fields)
    //   selena-compile      the Selena GLSL failed to compile or link
    //   selena-skin-augment the skinned Selena variant could not be augmented
    //   custom-compile      a CustomMaterial shader failed to compile or link
    //   custom-skinned-unsupported  a CustomMaterial on a skinned mesh, which
    //                       has no skinned program variant
    //
    // message is emitted through console.warn once per (reason, material), in
    // the wording style of the existing compile-failure warning.
    function noteWebGLMaterialFallback(reason: any, material: any, message: any) {
      webglRenderTruthStats.meshMaterialFallback += 1;
      var layout = material && material.shaderLayout;
      var label = (layout && typeof layout.material === "string" && layout.material) || (material && material.kind) || "";
      var detail = label ? reason + "@" + label : reason;
      var list = webglRenderTruthStats.materialFallbacks;
      if (list.length < 8 && list.indexOf(detail) < 0) {
        list.push(detail);
      }
      var key = detail + "|" + (material && material.key || "");
      if (webglMaterialFallbackWarned.has(key)) {
        return;
      }
      webglMaterialFallbackWarned.add(key);
      webglRenderTruth().record("material-fallback", detail);
      console.warn(message);
    }

    // webglRenderTruth resolves the shared helpers from 15a-scene-postfx-shared.ts
    // through the global, matching how the WebGPU chunk reaches them, so both
    // renderers publish the SAME attribute names from the same code.
    function webglRenderTruth() { return scenePBRRenderTruth(); }

    function publishWebGLRenderTruth(bundle: any) {
      var mount = canvas && canvas.parentNode ? canvas.parentNode : null;
      if (!mount) return;
      function setTelemetryAttribute(name: string, value: string) {
        if (webGLTelemetryAttributeCache[name] === value) return;
        webGLTelemetryAttributeCache[name] = value;
        mount.setAttribute(name, value);
      }
      setTelemetryAttribute("data-gosx-scene3d-retained-mesh-objects", String(sceneNumber(bundle && bundle.retainedMeshObjectCount, 0)));
      setTelemetryAttribute("data-gosx-scene3d-retained-mesh-vertices", String(sceneNumber(bundle && bundle.retainedMeshVertexCount, 0)));
      setTelemetryAttribute("data-gosx-scene3d-world-baked-mesh-objects", String(sceneNumber(bundle && bundle.worldBakedMeshObjectCount, 0)));
      setTelemetryAttribute("data-gosx-scene3d-world-baked-mesh-vertices", String(sceneNumber(bundle && bundle.worldBakedMeshVertexCount, 0)));
      var retainedStats = webGLRetainedMeshBufferStats();
      mount.__gosxScene3DRetainedGeometryStats = retainedStats;
      setTelemetryAttribute("data-gosx-scene3d-retained-cache-entries", String(retainedStats.cacheEntries));
      setTelemetryAttribute("data-gosx-scene3d-retained-cache-hits", String(retainedStats.hits));
      setTelemetryAttribute("data-gosx-scene3d-retained-cache-misses", String(retainedStats.misses));
      setTelemetryAttribute("data-gosx-scene3d-retained-upload-bytes", String(retainedStats.uploadBytes));
      setTelemetryAttribute("data-gosx-scene3d-retained-allocations", String(retainedStats.allocations));
      setTelemetryAttribute("data-gosx-scene3d-retained-rebuilds", String(retainedStats.rebuilds));
      setTelemetryAttribute("data-gosx-scene3d-retained-retirements", String(retainedStats.retirements));
      setTelemetryAttribute("data-gosx-scene3d-retained-live-bytes", String(retainedStats.liveBytes));
      setTelemetryAttribute("data-gosx-scene3d-rigid-instanced-draws", String(rigidFrameDraws));
      setTelemetryAttribute("data-gosx-scene3d-rigid-instanced-meshes", String(rigidFrameInstances));
      setTelemetryAttribute("data-gosx-scene3d-rigid-instanced-shadow-draws", String(rigidFrameShadowDraws));
      setTelemetryAttribute("data-gosx-scene3d-webgl-static-shadow-passes", String(shadowStaticPassCount));
      setTelemetryAttribute("data-gosx-scene3d-webgl-static-shadow-layers", String(shadowSlots.filter(function (slot: any) { return slot && slot.staticReady; }).length));
      setTelemetryAttribute("data-gosx-scene3d-bundle-build-cpu-ms", String(sceneNumber(bundle && bundle.bundleBuildCPUms, 0)));
      setTelemetryAttribute("data-gosx-scene3d-planner-cpu-ms", String(sceneNumber(bundle && bundle.plannerTelemetry && bundle.plannerTelemetry.lastPlannerCPUms, 0)));
      setTelemetryAttribute("data-gosx-scene3d-planner-full-vertex-hash-scans", String(sceneNumber(bundle && bundle.plannerTelemetry && bundle.plannerTelemetry.fullVertexHashScans, 0)));
      setTelemetryAttribute("data-gosx-scene3d-webgl-post-dom-region-bounded-passes", String(webglRenderTruthStats.postDOMRegionBoundedPasses || 0));
      setTelemetryAttribute("data-gosx-scene3d-webgl-post-dom-region-bounded-skips", String(webglRenderTruthStats.postDOMRegionBoundedSkips || 0));
      setTelemetryAttribute("data-gosx-scene3d-webgl-post-dom-region-bounded-pixels", String(webglRenderTruthStats.postDOMRegionBoundedPixels || 0));
      var api = webglRenderTruth();
      if (!api.enabled()) return;
      var meshObjects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects.length : 0;
      api.publish(mount, {
        backend: "webgl",
        postChain: webglRenderTruthStats.postChain,
        meshSubmitted: meshObjects,
        meshDrawn: webglRenderTruthStats.meshDrawn,
        meshViewCulled: webglRenderTruthStats.meshViewCulled,
        meshUndrawable: webglRenderTruthStats.meshUndrawable,
        meshMaterialFallback: webglRenderTruthStats.meshMaterialFallback,
        materialFallbacks: webglRenderTruthStats.materialFallbacks,
        pointsSubmitted: webglRenderTruthStats.pointsSubmitted,
        pointsDrawn: webglRenderTruthStats.pointsDrawn,
        pointInstancesSubmitted: webglRenderTruthStats.pointInstancesSubmitted,
        pointInstancesDrawn: webglRenderTruthStats.pointInstancesDrawn,
        retainedMeshObjects: sceneNumber(bundle && bundle.retainedMeshObjectCount, 0),
        retainedMeshVertices: sceneNumber(bundle && bundle.retainedMeshVertexCount, 0),
        worldBakedMeshObjects: sceneNumber(bundle && bundle.worldBakedMeshObjectCount, 0),
        worldBakedMeshVertices: sceneNumber(bundle && bundle.worldBakedMeshVertexCount, 0),
        uniformTime: sceneSelenaFrameTime,
      });
    }

    function resetWebGLComputeParticleDrawStats() {
      resetNumericStats(webglComputeParticleDrawStats);
    }

    //
    function publishWebGLComputeParticleStatAttr(mount: any, name: any, value: any) {
      //
      if (mount !== lastPublishedComputeParticleMount) {
        lastPublishedComputeParticleMount = mount;
        lastPublishedComputeParticleAttrs = Object.create(null);
      }
      if (lastPublishedComputeParticleAttrs[name] === value) {
        return;
      }
      lastPublishedComputeParticleAttrs[name] = value;
      mount.setAttribute(name, value);
    }

    function publishWebGLComputeParticleDrawStats() {
      var mount = canvas?.parentNode;
      if (!mount?.setAttribute) return;
      const st = webglComputeParticleDrawStats;
      mount.__gosxScene3DWebGLStats = Object.assign({}, st);
      const p = (k: string, v: number) => publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-" + k, String(v));
      p("draw-entries", st.drawEntries); p("draw-instances", st.drawInstances); p("draw-calls", st.drawCalls);
      p("authored-draw-entries", st.authoredDrawEntries); p("authored-draw-instances", st.authoredDrawInstances); p("authored-draw-calls", st.authoredDrawCalls);
    }

    function ensureStaticArrayVBO(cache: any, typedArray: any) {
      return sceneCachedBuffer(cache, typedArray, function() {
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        return buf;
      }, function(buf: any, data: any) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      });
    }

    function sceneInstancedAttributeCapacity(data: any, components: any) {
      if (!data || typeof data.length !== "number" || components <= 0) {
        return 0;
      }
      return Math.floor(data.length / components);
    }

    // Commands replace JS arrays; own mutable streams by batch ID and revision.
    function uploadInstancedStream(mesh: any, index: any, slot: any, data: any, activeLength = data.length, dirtyRanges: any = null) {
      const record = instancedStreamOwner(mesh, index);
      let stream = record[slot];
      if (!stream) {
        stream = { buffer: gl.createBuffer(), bytes: 0, epoch: 0 };
        record[slot] = stream;
        pointsEntryBuffers.add(stream.buffer);
      }
      stream.epoch = instancedStreamEpoch;
      // A change names instance rows of the stream it describes, not of a culled scratch copy of it.
      const change = data?.buffer === (slot === "colors" ? mesh?._cpuCullScratchColors : mesh?._cpuCullScratchTransforms)?.buffer ? null : slot === "transforms" ? mesh?._gosxTransformChange : slot === "colors" ? mesh?._gosxColorChange : null;
      const sourceIdentity = slot === "transforms" ? mesh?.transforms : slot === "colors" ? mesh?.colors : data;
      return webglUploadInstancedStream(gl, stream, data, activeLength, dirtyRanges, webglInstancedOwnedRevision(mesh, slot, data), uploadChangedInstancedStream, { sourceChange: change, sourceIdentity, stride: slot === "colors" ? 4 : 16 });
    }
    function webglInstancedOwnedRevision(mesh: any, slot: any, data: any): string | null {
      if (!mesh || !data || (slot !== "transforms" && slot !== "colors")) return null;
      const isT = slot === "transforms", r = mesh._instanceStreamRevision;
      if (r > 0 && (isT ? mesh._instanceStreamBuffer : mesh._instanceStreamColorStorage?.colorView) === data) return "i" + r + ":" + data.length;
      const rev = isT ? mesh.transformRevision : mesh.colorRevision;
      return Number.isFinite(rev) && rev > 0 && (isT ? mesh.transforms : mesh.colors) === data ? "r" + rev + ":" + data.length : null;
    }
    function webglUploadInstancedStream(gl: any, stream: any, data: any, activeLength: any, dirtyRanges: any, ownedRev: any, uploadChangedFn: any, sourceOpt?: any): any {
      return sceneWebGLUploadStreamImpl(gl, stream, data, activeLength, dirtyRanges, ownedRev, uploadChangedFn, sourceOpt);
    }
    //
    //

    // Own bit-exact snapshots: fresh equal arrays and camera-only frames skip
    // uploads, while in-place edits submit only the first-to-last changed span.
    //
    function uploadChangedInstancedStream(stream: any, data: any, length: any, allocated: any) {
      let words = stream.words;
      if (!words || words.buffer !== data.buffer || words.byteOffset !== data.byteOffset || words.length !== data.length) {
        words = stream.words = new Uint32Array(data.buffer, data.byteOffset, data.length);
      }
      if (!stream.snapshot) {
        stream.snapshot = new Uint32Array(words.length);
        stream.validLength = 0;
      }
      const snapshot = stream.snapshot;
      if (allocated) {
        snapshot.set(words);
        stream.validLength = words.length;
        return;
      }
      let start = 0, end = length;
      const valid = stream.validLength;
      while (start < end && start < valid && words[start] === snapshot[start]) start++;
      while (end > start && end <= valid && words[end - 1] === snapshot[end - 1]) end--;
      if (end > start) {
        sceneWebGLStreamSubData(gl, start * 4, data, start, end - start);
        for (let i = start; i < end; i++) snapshot[i] = words[i];
      }
      stream.validLength = Math.max(valid, length);
    }

    function instancedStreamOwner(mesh: any, index: number) {
      const key = mesh.id ? "id:" + mesh.id : "index:" + index;
      let owner = instancedStreamRecords.get(key);
      if (!owner) { owner = {}; instancedStreamRecords.set(key, owner); }
      return owner;
    }

    // Crowd batches repack only when their revision changes (_packGeneration),
    // so they upload only then, or when the GPU copy was retired.
    //
    function uploadPackedStream(batch: any, slot: any, data: any, activeLength?: any) {
      const retained = batch._packGeneration === undefined ? null : touchInstancedStream(batch, 0, slot);
      const uploaded = batch._streamUploaded || (batch._streamUploaded = {});
      if (retained && uploaded[slot] === batch._packGeneration) return retained;
      uploaded[slot] = batch._packGeneration;
      return uploadInstancedStream(batch, 0, slot, data, activeLength);
    }

    function touchInstancedStream(mesh: any, index: any, slot: any) {
      const key = mesh.id ? "id:" + mesh.id : "index:" + index;
      const record = instancedStreamRecords.get(key);
      if (record && record[slot]) {
        record[slot].epoch = instancedStreamEpoch;
        return record[slot].buffer;
      }
      return null;
    }

    function retireInstancedStreams() {
      for (const [key, record] of instancedStreamRecords) {
        for (const slot of Object.keys(record)) {
          const stream = record[slot];
          if (stream.epoch !== instancedStreamEpoch) {
            gl.deleteBuffer(stream.buffer);
            pointsEntryBuffers.delete(stream.buffer);
            delete record[slot];
          }
        }
        if (!Object.keys(record).length) instancedStreamRecords.delete(key);
      }
    }

    function bindInstancedVertexAttribute(location: any, data: any, components: any, fallback: any, bindings?: SceneWebGLVAOAttributeSpec[]) {
      if (location < 0) {
        return 0;
      }
      var capacity = sceneInstancedAttributeCapacity(data, components);
      if (capacity <= 0) {
        gl.disableVertexAttribArray(location);
        gl.vertexAttrib4f(location, fallback[0] || 0, fallback[1] || 0, fallback[2] || 0, fallback.length > 3 ? fallback[3] : 1);
        return 0;
      }
      const buffer = ensureStaticArrayVBO(staticMeshArrayVBOs, data);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, components, gl.FLOAT, false, 0, 0);
      bindings?.push({ location, buffer, size: components, type: gl.FLOAT });
      return capacity;
    }

    function sceneDisableUnownedVertexAttribArrays(allowed: any) {
      var maxAttribs = Math.max(0, sceneNumber(sceneCachedGLParameter(gl, gl.MAX_VERTEX_ATTRIBS), 0));
      for (var i = 0; i < maxAttribs; i++) {
        if (allowed && allowed[i]) {
          continue;
        }
        gl.vertexAttribDivisor(i, 0);
        gl.disableVertexAttribArray(i);
      }
    }

    function releaseEntryBufferSlot(entry: any, bufferSlot: any, keySlot: any) {
      if (!entry) return;
      var buf = entry[bufferSlot];
      if (buf) {
        gl.deleteBuffer(buf);
        pointsEntryBuffers.delete(buf);
        entry[bufferSlot] = null;
      }
      if (keySlot) {
        entry[keySlot] = null;
      }
    }

    function releaseStaticPointEntryBuffers(entry: any) {
      if (!entry) return;
      for (const s of ["Pos", "Sizes", "Colors"]) releaseEntryBufferSlot(entry, "_vbo" + s, "_vbo" + s + "Source");
      staticPointEntries.delete(entry);
    }

    function staticPointVBOKey(entry: any, bufferSlot: any) {
      var id = entry && typeof entry.id === "string" ? entry.id.trim() : "";
      return id ? id + ":" + String(bufferSlot || "") : "";
    }

    function staticPointSourceToken(entry: any, keySlot: any, typedArray: any) {
      if (!entry) return typedArray;
      if (keySlot === "_vboPosSource" && entry.positions) return entry.positions;
      if (keySlot === "_vboSizesSource" && entry.sizes) return entry.sizes;
      if (keySlot === "_vboColorsSource" && entry.colors) return entry.colors;
      return typedArray;
    }

    function releaseStaticPointKeyedBuffer(key: any, record: any) {
      if (record && record.buffer) {
        gl.deleteBuffer(record.buffer);
        pointsEntryBuffers.delete(record.buffer);
      }
      if (key) {
        staticPointKeyedVBOs.delete(key);
      }
    }

    function allocStaticPointVBO(typedArray: any) {
      var buf = gl.createBuffer();
      pointsEntryBuffers.add(buf);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, typedArray, gl.STATIC_DRAW);
      return buf;
    }

    function ensureKeyedStaticPointVBO(entry: any, bufferSlot: any, keySlot: any, typedArray: any) {
      var key = staticPointVBOKey(entry, bufferSlot);
      if (!key) return null;
      activeStaticPointKeys.add(key);
      var source = staticPointSourceToken(entry, keySlot, typedArray);
      var byteLength = typedArray && Number.isFinite(typedArray.byteLength) ? typedArray.byteLength : 0;
      var record = staticPointKeyedVBOs.get(key);
      if (!record || !record.buffer || record.source !== source || record.byteLength !== byteLength) {
        releaseStaticPointKeyedBuffer(key, record);
        record = { buffer: allocStaticPointVBO(typedArray), source: source, byteLength: byteLength };
        staticPointKeyedVBOs.set(key, record);
      }
      return record.buffer;
    }

    function ensureStaticPointVBO(entry: any, bufferSlot: any, keySlot: any, typedArray: any) {
      if (!entry || !typedArray) return null;
      var keyed = ensureKeyedStaticPointVBO(entry, bufferSlot, keySlot, typedArray);
      if (keyed) return keyed;
      staticPointEntries.add(entry);
      activeStaticPointEntries.add(entry);
      if (entry[keySlot] !== typedArray || !entry[bufferSlot]) {
        releaseEntryBufferSlot(entry, bufferSlot, keySlot);
        entry[bufferSlot] = allocStaticPointVBO(typedArray);
        entry[keySlot] = typedArray;
      }
      return entry[bufferSlot];
    }

    function releaseInactiveStaticPointBuffers() {
      for (const entry of Array.from(staticPointEntries)) {
        if (!activeStaticPointEntries.has(entry)) {
          releaseStaticPointEntryBuffers(entry);
        }
      }
      activeStaticPointEntries.clear();
      for (const key of Array.from(staticPointKeyedVBOs.keys())) {
        if (!activeStaticPointKeys.has(key)) {
          releaseStaticPointKeyedBuffer(key, staticPointKeyedVBOs.get(key));
        }
      }
      activeStaticPointKeys.clear();
    }

    // Dynamic path: used by compute particle systems whose backing
    // Float32Array is stable in identity but whose contents change every
    // frame. sceneWebGLComputePointsEntries attaches a stable per-record entry
    // shell so entry[slot] persists across calls.
    var pointsViewRepeat = false;
    var viewsPageFov = 0; // the page camera's fov while drawing views

    function ensureDynamicPointsVBO(entry: any, slot: any, typedArray: any) {
      return sceneCachedBuffer(entry, typedArray, function() {
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        return buf;
      }, function(buf: any, data: any, state: any) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        if (!state || state.bytesChanged) {
          gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
        } else {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
        }
      }, { slot: slot, dynamic: true });
    }

	    // Instanced PBR program — compiled lazily on first instanced mesh.
	    var instancedProgram: any = null;
	    var instancedProgramFailed = false;

    // Geometry cache: maps "kind:w:h:d:r:s" to generated geometry data.
    var instancedGeometryCache: any = {};

    // Local texture cache for this renderer instance.
    const textureCache: any = Object.assign(new Map(), { _gosxPBRLobeAtlasRes: lobeResources, _gosxSelenaEnvironment: null as { info: number[]; [slot: string]: any } | null, _gosxSelenaLighting: null as any, _gosxSelenaLightingInput: null as any, _sceneTextureEpoch: 0, _gosxGeneration: {
      disposed: false, shadowRevision: 0,
      onResourceReady: function() {
        textureCache._gosxGeneration.shadowRevision++;
        textureCache._sceneTextureEpoch++;
        if (canvas && typeof canvas.dispatchEvent === "function") {
          const event = typeof CustomEvent === "function"
            ? new CustomEvent("gosx:scene3d:resource-ready")
            : { type: "gosx:scene3d:resource-ready" };
          canvas.dispatchEvent(event);
        }
      },
    } });
    function pbrDetailLobeProgram(mat: any, kind: string, builder: () => any) {
      const hasLobes = sceneWebGLMaterialHasPBRLobeMaps(mat);
      if (!hasLobes && !(mat && mat.detail)) return null;
      if (!hasLobes) return sceneWebGLDetailProgram(gl, detailResources, kind); sceneWebGLPBRLobeBakeResources(gl, lobeResources);
      const prog = sceneWebGLPBRLobeProgram(gl, lobeResources, (mat && mat.detail ? "detail:" : "") + kind, builder);
      if (prog && mat && mat.detail && !prog._detailUniformsBound) {
        prog._detailUniformsBound = true;
        Object.assign(prog.uniforms, { detail: gl.getUniformLocation(prog.program, "u_detail[0]"), detailAtlas: gl.getUniformLocation(prog.program, "u_detailAtlas") });
      }
      return prog;
    }

    // Persistent shadow pass state — reuses one GL buffer and one scratch
    // Float32Array across all objects and lights, grown as needed.
    var shadowState: any = {
      buffer: gl.createBuffer(), scratch: null, attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute,
      indices: bindScenePBRDirectIndexBuffer, drawInstancedMeshCasters: drawInstancedShadowCasters, instancedGeometry: getInstancedGeometry,
      batches: rigidObjectBatches, textures: textureCache, drawBatch(batch: any, shader: any, allowed: any) {
        bindAndDrawRigidBatch(batch, shader, allowed); rigidFrameShadowDraws++;
      },
    };
    var shadowHost = {
      pending() { shadowState.pendingMask = true; },
      textures: textureCache, terrain: terrainResources, view: () => ({ camera: _frameCam, height: canvas.height }), dispose: disposeOwnedProgram, attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute, indices: bindScenePBRDirectIndexBuffer,
      surfaceValue: selenaUniformValue, isSelena: sceneSelenaIsMaterial, hasHooks: scenePBRHasCustomHooks, customVertex: scenePBRBuildCustomVertexSource,
      customUniforms(info: any, material: any) {
        info.custom ||= scenePBRCustomUniformLocations(gl, info.program, material.customUniforms);
        uploadCustomUniforms(gl, { customUniforms: info.custom }, material.customUniforms);
      },
      selenaProgram: (material: any, skinned: boolean) => createSceneSelenaProgram(gl, material, skinned),
      // In the order sceneWebGLShadowSelenaBind (shadow-authored-gl.ts) reads.
      selena: () => [scratchSelenaViewProjection, uploadSelenaUniforms, sceneWebGLBindSelenaTextures, selenaPlaceholderTexture, uploadSelenaSkinUniforms, bindSelenaMeshAttribute, bindSelenaSkinAttributes, bindSelenaCustomAttributes],
    };

	    // Pre-allocated scratch buffers for view/projection matrices (Fix 8).
	    var scratchViewMatrix = new Float32Array(16);
	    var scratchProjMatrix = new Float32Array(16);
	    var scratchSelenaViewProjection = new Float32Array(16);
	    // Per-frame clock (seconds) fed to selena materials that declare `param time : float`.
	    // Set once per frame before any selena draw; explicit customUniforms.time still overrides.
	    var sceneSelenaFrameTime = 0, sceneSelenaFrameProximity = 0;

	    // Live per-frame values for Selena `context { ... }` engine inputs: the
	    // camera, key light, ambient, fog, packed lights and both shadow slots
	    // (sceneSelenaFillLighting in 16c2-scene-selena-lighting). Unknown context
	    // names fall through to the material's values; `time` is resolved first.
	    var sceneSelenaFrameContext: any = null;

    function sceneSelenaFrameContextUpdate(cam: any, bundle: any, view: any) { sceneWebGLSyncFrameMeta(textureCache, sceneSelenaFrameTime, bundle); sceneSelenaFrameContext = sceneSelenaFrameLighting(textureCache, cam, view, bundle, shadowSlots, shadowLightIndices, null, "gl"); }
    var identityModelMatrix = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]);

    // Per-frame camera cache — set once in render(), reused in
    // drawPBRObjectList and drawInstancedMeshes. Pre-allocated so
    // sceneRenderCamera can mutate in place instead of returning a fresh
    // object each frame. Owned exclusively by this renderer — no other
    // code writes to this reference.
    var _frameCam = {
      x: 0, y: 0, z: 0,
      rotationX: 0, rotationY: 0, rotationZ: 0,
      fov: 0, near: 0, far: 0,
    };
    // Per-frame lights+environment content hash. Computed once at the top
    // of render() and reused by every scenePBRUploadLights call (main,
    // skinned, instanced) so the ~13µs hash cost is paid once per frame
    // instead of three times. Each uniforms struct still keeps its own
    // _lastLightsHash stamp so per-program dirty tracking works.
    var _frameLightsHash = 0, sceneZeroClear4 = new Float32Array(4);

    var scratchBuffers: Record<string, Float32Array> = {};
    function ensureScratch(name: any, length: any) {
      var b = scratchBuffers[name];
      if (!b || b.length < length) b = scratchBuffers[name] = new Float32Array(length);
      return b;
    }

    // Convert a slice of a Float64Array source to Float32Array, reusing scratch.
    function sliceToFloat32(source: any, offset: any, count: any, stride: any, scratchName: any) {
      return scenePBRVertexSlice(source, offset, count, stride, ensureScratch(scratchName, count * stride));
    }

    function uploadCustomUniforms(gl: any, uniforms: any, values: any) {
      const locations = uniforms && uniforms.customUniforms;
      if (!locations || !values || typeof values !== "object") {
        return;
      }
      const names = Object.keys(locations);
      for (var i = 0; i < names.length; i++) {
        const name = names[i];
        const loc = locations[name];
        if (!loc) {
          continue;
        }
        const value = values[name];
        const len = Array.isArray(value) || (value && typeof value.length === "number") ? value.length : 0;
        if (typeof value === "number" || typeof value === "boolean") gl.uniform1f(loc, sceneNumber(value, 0));
        else if (len >= 4) gl.uniform4f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0), sceneNumber(value[2], 0), sceneNumber(value[3], 0));
        else if (len === 3) gl.uniform3f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0), sceneNumber(value[2], 0));
        else if (len === 2) gl.uniform2f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0));
      }
    }

    function uploadPBRMaterial(program: any, uniforms: any, material: any, materialIndex: number) {
      uploadMaterial(uniforms, material);
      sceneWebGLSafeSyncMaterialUBO(gl, program, material, materialIndex, textureCache, uniforms._uboLobeMapMask);
    }

    function uploadMaterial(uniforms: any, material: any) {

      const mat = material || {};
      const textureEpoch = textureCache && textureCache._sceneTextureEpoch || 0;
      if (uniforms.transmissionScene) transmissionResources.upload(uniforms, mat, scratchViewMatrix, scratchProjMatrix, selenaPlaceholderTexture);
      // Reuse consecutive material uploads while their texture bindings
      // remain valid. Materials are stable bundle objects; post passes
      // advance the epoch whenever they replace the shared texture units.
      if (uniforms._lastMaterial === material && uniforms._lastMaterialTexturesReady && uniforms._lastMaterialTextureEpoch === textureEpoch) {
        if (textureCache) textureCache._gosxLoadedMask = uniforms._uboLoadedMask;
        uploadCustomUniforms(gl, uniforms, mat.customUniforms);
        return;
      }
      uniforms._lastMaterial = material;
      uniforms._lastMaterialTexturesReady = true;
      uniforms._lastMaterialTextureEpoch = textureEpoch;
      if (!uniforms._hasMaterialUBO) scenePBRUploadLegacyMaterial(gl, uniforms, mat);

      scenePBRBindMaterialTextures(gl, uniforms, mat, textureCache, selenaPlaceholderTexture);
      uploadCustomUniforms(gl, uniforms, mat.customUniforms);
    }

    var screenOIT: any = null; // order-independent transparency while the alpha meshes draw
    function endScreenOIT(pass: string, effects: any[]) {
      if (pass !== "additive" || !screenOIT) return effects;
      const chain = screenOIT.end(effects);
      screenOIT = null;
      return chain;
    }
    // The roughness picture reflections read: the opaque meshes drawn once more.
    function screenSurfaces(on: boolean, effects: any[], w: number, h: number, frame: any) {
      if (on) sceneWebGLScreenFX()?.surfaces(gl, effects, w, h, () => {
        gl.useProgram(program);
        if (frame.drawList) drawPBRObjectList(frame.drawList.opaque, frame.bundle, frame.materials);
        drawInstancedMeshes(gl, frame.bundle, frame.view, frame.projection, "opaque");
      });
    }
    function applyBlendMode(gl: any, renderPass: any) {
      if (renderPass === "overlay") return; // drawOverlayPass owns blend and depth state
      if (renderPass === "alpha" && screenOIT) return screenOIT.blend();
      if (renderPass === "alpha") {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else if (renderPass === "additive") {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      } else {
        gl.disable(gl.BLEND);
      }
    }

    function applyDepthMode(gl: any, renderPass: any) {
      if (renderPass === "overlay") return;
      gl.enable(gl.DEPTH_TEST);
      if (renderPass === "opaque") {
        gl.depthMask(true);
        gl.depthFunc(gl.LEQUAL);
      } else {
        gl.depthMask(false);
        gl.depthFunc(gl.LEQUAL);
      }
    }

    // Renderer-scoped scratch arrays for the per-frame draw list so each
    // render() call doesn't allocate three plain arrays + a result object
    // and then throw them all into the GC nursery. Sort in-place on the
    // persistent arrays; reset length to 0 at the top of each build.
    const _drawListOpaque: any[] = [];
    const _drawListAlpha: any[] = [];
    const _drawListAdditive: any[] = [];
    const _drawListOverlay: any[] = [];
    const _drawListResult = { opaque: _drawListOpaque, alpha: _drawListAlpha, additive: _drawListAdditive, overlay: _drawListOverlay };
    let overlayOnly: any = null; // the one overlay batch drawInstancedMeshes may draw

    // Collect objects into render-pass groups and sort translucent objects
    // by depth (back-to-front). Returns a renderer-scoped scratch object —
    // callers MUST NOT retain the reference across another buildPBRDrawList
    // invocation because the underlying arrays are reused in place.
    function buildPBRDrawList(bundle: any) {
      const objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
      const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      _drawListOpaque.length = 0;
      _drawListAlpha.length = 0;
      _drawListAdditive.length = 0;
      _drawListOverlay.length = 0;

      for (var i = 0; i < objects.length; i++) {
        const obj = objects[i];
        // Render truth: split the two reasons an authored mesh never draws.
        // "in the bundle" and "on screen" are different numbers, and conflating
        // them is what let three Selena planes read healthy for two weeks.
        if (!obj || obj.viewCulled) {
          webglRenderTruthStats.meshViewCulled += 1;
          continue;
        }
        if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0) {
          webglRenderTruthStats.meshUndrawable += 1;
          continue;
        }
        const mat = materials[obj.materialIndex] || null;
        const pass = scenePBRObjectRenderPass(obj, mat);
        if (pass === "alpha") {
          _drawListAlpha.push(obj);
        } else if (pass === "additive") {
          _drawListAdditive.push(obj);
        } else if (pass === "overlay") {
          _drawListOverlay.push(obj);
        } else {
          _drawListOpaque.push(obj);
        }
      }

      // Sort opaque (coarse depth band + material) and translucent passes.
      if (_drawListOpaque.length > 1) _drawListOpaque.sort(scenePBRDepthMatSort);
      _drawListAlpha.sort(scenePBRDepthSort); _drawListAdditive.sort(scenePBRDepthSort);

      return _drawListResult;
    }

    function uploadSceneFrameTo(u: any, bundle: any, view = scratchViewMatrix, proj = scratchProjMatrix, skipCam?: boolean) {
      if (!skipCam && !u._hasFrameUBO) { gl.uniformMatrix4fv(u.viewMatrix, false, view); gl.uniformMatrix4fv(u.projectionMatrix, false, proj); gl.uniform3f(u.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z); }
      scenePBRUploadExposure(gl, u, bundle.environment, frameLinear);
      scenePBRUploadLights(gl, u, bundle.lights, bundle.environment, _frameLightsHash);
      scenePBRUploadEnvironmentMap(gl, u, bundle.environment, textureCache, shadowSlots, shadowLightIndices); scenePBRUploadEnvironmentSH(gl, u, bundle.lights, bundle.environment);
      const shadowLights = sceneWebGLShadowLights(bundle); scenePBRUploadShadowUniforms(gl, u, shadowSlots, shadowLightIndices, shadowLights, bundle.environment, textureCache); sceneWebGLUploadAreaLights(gl, u, bundle.environment, shadowLightIndices, shadowLights);
    }
    // The upload finds out which environment images have arrived, so it comes
    // before the frame block that reports them: a still scene has no next frame.
    function uploadMeshFrame(bundle: any, view: any, proj: any, hasMeshes: boolean) {
      if (!hasMeshes && !uniforms._uboEnv && !bundle.environment?.ibl && !bundle.environment?.envMap) return;
      gl.useProgram(program);
      uploadSceneFrameTo(uniforms, bundle, view, proj, true);
    }

    function render(bundle: any, viewport: any, frameMeta: any) {
      if (!bundle) {
        return "empty";
      }

      // Several views (a headset's eyes) share one frame: everything that is
      // chosen by camera is chosen by a camera that covers all of them.
      const views = sceneViewsFromMeta(frameMeta);
      viewsPageFov = views ? (views[0] as any).pageFov || sceneRenderCamera(bundle.camera).fov : 0;
      if (views) bundle = Object.assign({}, bundle, { camera: sceneViewsCullCamera(views, bundle.camera) });

      const preparedScene = typeof prepareScene === "function"
        ? prepareScene(bundle, bundle.camera, viewport, lastPreparedScene as any, {
          mount: canvas && canvas.parentNode || null,
          sentinels: canvas && canvas.parentNode && canvas.parentNode.__gosxScene3DSentinels || null,
        })
        : null;
      if (preparedScene) {
        lastPreparedScene = preparedScene;
        bundle = preparedScene.ir || bundle;
        if (canvas && canvas.parentNode) {
          canvas.parentNode.__gosxScene3DCSSDynamic = Boolean(preparedScene.cssDynamic);
        }
      }
      bundle = sceneAtmosphereBundle(bundle, frameMeta);
      detailEnabled = frameMeta?.detailEnabled !== false;
      sceneWebGLPrepareDetailFrame(gl, detailResources, bundle.materials, textureCache);

      programPreparation.textureCache = textureCache; programPreparation.placeholder = selenaPlaceholderTexture; window.__gosx_scene3d_pipeline_idb_cache_api?.watchGL?.(gl, bundle.environment?.pipelineIDBCache);
      scenePBRPrepareBundlePrograms(gl, scenePBRPreparationBundle(bundle, frameMeta, canvas.parentNode), programPreparation); if (frameMeta?.warmup && (frameMeta.warmup.taken = true)) sceneWebGLPrepareWarmup(gl, scenePBRPreparationBundle(Object.assign({}, frameMeta.warmup, { postEffects: sceneWebGLWarmupEffects(frameMeta.warmup.postEffects || [], bundle.environment, frameMeta) }), frameMeta, canvas.parentNode), programPreparation);
      postProcessor = programPreparation.postProcessor;
      if (!scenePBRFrameProgramsReady(gl, program)) return "pending";
      frameInput.preparedScene = preparedScene; frameInput.views = views;
      if (views) return sceneViewsKeepTarget(gl, () => renderFrame(bundle, viewport, frameMeta, frameInput));
      sceneViewsPublishDropped(canvas, []);
      return renderFrame(bundle, viewport, frameMeta, frameInput);
    }

    // renderStaticShadowLayer fits and draws a directional light's static shadow layer, and says whether it drew one. The layer
    // is skipped (the pass hash matches) until the light direction, the map size or a static caster changes. It leaves
    // slot.staticReady true only while the layer holds a map the cascades may leave their static casters out for.
    function renderStaticShadowLayer(bundle: any, shadowProgram: any, slot: any, candidate: any, size: number, sceneBounds: any) {
      var layer = slot.staticCascade;
      slot.staticReady = false;
      if (!layer || !candidate.staticBounds) return 0;
      var raw = sceneShadowStaticLightSpaceMatrix(candidate.light, candidate.staticBounds);
      if (!raw) return 0;
      layer.lightMatrix = raw;
      layer.biasScale = sceneShadowCascadeBiasScale(sceneShadowLightSpaceMatrix(candidate.light, sceneBounds), raw);
      layer.staticLayer = true;
      layer.staticKey = (sceneShadowStaticKey(bundle, candidate.light, size) ^ shadowState.maskKey) >>> 0;
      var before = layer._lastPassHash;
      renderSceneShadowPass(gl, shadowProgram, layer, raw, bundle, shadowState, bindScenePBRDirectShadowCaster, drawRigidShadowBatch);
      slot.staticReady = layer._lastPassHash === layer.staticKey;
      return slot.staticReady && layer._lastPassHash !== before ? 1 : 0;
    }

    function renderFrame(bundle: any, viewport: any, frameMeta: any, { preparedScene, views }: any) {
      // Optional browser-bench instrumentation brackets complete frame draws.
      resetWebGLRenderTruthStats();
      var perfEnabled = typeof window !== "undefined" && window.__gosx_scene3d_perf === true;
      if (perfEnabled) {
        performance.mark("scene3d-render-start");
      }
      resetWebGLComputeParticleDrawStats();

      // Check that this bundle has PBR-compatible data or points.
      const hasPBRData = Boolean(
        bundle.worldMeshPositions &&
        bundle.worldMeshNormals &&
        Array.isArray(bundle.meshObjects) &&
        bundle.meshObjects.length > 0
      );
      const hasPointsData = (Array.isArray(bundle.points) && bundle.points.length > 0) ||
        (Array.isArray(bundle.computeParticles) && bundle.computeParticles.length > 0) || bundle.ribbons?.length > 0;
      const hasInstancedData = Array.isArray(bundle.instancedMeshes) && bundle.instancedMeshes.length > 0, clipJitter = [0, 0];
      const hasLineData = bundle.worldVertexCount > 0 ||
        (Array.isArray(bundle.surfaces) && bundle.surfaces.some(function(surface: any) {
          return surface && !(surface.sourceKind === "html" && !surface.textureReady);
        }));
      beginWebGLDirectMeshBufferFrame(bundle);
      if (!scenePBRHasFrameData(hasPBRData, hasPointsData, hasInstancedData, hasLineData, frameMeta, oceanResources) && !(bundle.environment && (bundle.environment.sky || bundle.environment.ocean || bundle.environment.terrain)) && !skyResources.renderer && !bundle.splats?.length) {
        sweepWebGLDirectMeshBuffers();
        retireInstancedStreams();
        return "empty";
      }

      // --- Camera Matrices ---
      // Hoisted above the shadow pass because CSM cascade-frustum fitting
      // needs the inverse view matrix to reconstruct world-space frustum
      // corners per cascade.
      sceneRenderCamera(bundle.camera, _frameCam);
      const cam = _frameCam;
      const aspect = views ? bundle.camera.aspect : Math.max(0.0001, canvas.width / Math.max(1, canvas.height));
      const viewMatrix = scenePBRViewMatrix(cam, scratchViewMatrix);
      const projMatrix = scenePBRProjectionMatrixForCamera(cam, aspect, scratchProjMatrix);
      sceneMat4MultiplyInto(scratchSelenaViewProjection, projMatrix, viewMatrix);
      prepareRigidMeshBatches(bundle);
      // Shader and crowd time follow the scene; stateful compute retains wall time.
      sceneSelenaFrameTime = frameMeta?.sceneTime ?? performance.now() / 1000;
      sceneSelenaFrameProximity = Math.max(0, Math.min(1, sceneNumber(bundle.cameraProximity, 0))); window.__gosx_scene3d_terrain_api?.windUpdate(bundle.environment, sceneSelenaFrameTime);
      const batchPrograms = scenePBRPrepareBatchPrograms(gl, rigidObjectBatches, {
        crowdProgram: crowdProgram as any, crowdShadowProgram: crowdShadowProgram as any, rigidShadowProgram, rigidShadowProgramFailed,
        prepareCrowdMotionShaders, ensureInstancedProgram });
      crowdProgram = batchPrograms.crowdProgram; crowdShadowProgram = batchPrograms.crowdShadowProgram;
      rigidShadowProgram = batchPrograms.rigidShadowProgram;
      if (scenePBRProgramsPending(gl)) return "pending";
      // GPU crowd motion uploads this shared clock once per frame.
      setCrowdMotionNow(sceneSelenaFrameTime);

      // --- Shadow Pass ---
      // Identify shadow-casting directional and spot lights (max 2 authored-
      // order slots) and render their depth maps. Reset per-frame shadow state
      // (closure-scoped for drawPBRObjectList access).
      shadowLightIndices[0] = -1; shadowLightIndices[1] = -1;

      if (scenePBRPassReady(gl, shadowProgram)) {
        var lightArray = sceneWebGLShadowLights(bundle);
        // The box that every shadow map of this frame must cover: ordinary
        // meshes, terrain and each instance of an instanced mesh. It reads all
        // instance matrices, so the first map that is drawn fits it, and a
        // frame that draws no map does not.
        const sceneBounds = sceneWebGLShadowFit(bundle);
        var shadowMaxPixels = (typeof bundle.shadowMaxPixels === "number") ? bundle.shadowMaxPixels : 0;
        shadowState.authored ||= window.__gosx_scene3d_shadows_api?.createSceneWebGLAuthoredShadows(gl, shadowHost, sceneWebGLAuthoredShadowKit());

        // Collect eligible lights (max 2) first, then negotiate effective
        // cascade counts against the shared texture budget BEFORE creating
        // slots, fitting matrices, or rendering depth passes. Authored lights
        // are never modified; light.shadowCascades is only a request.
        var shadowCandidates = [], atlasLights = window.__gosx_scene3d_shadows_api?.sceneShadowAtlasLights(bundle) || null;
        for (var li = 0; li < lightArray.length && shadowCandidates.length < sceneWebGLShadowSlotCount(atlasLights); li++) {
          var light = lightArray[li]; if (!sceneWebGLOwnsShadowSlot(light, atlasLights, li)) continue;
          var kind = typeof light.kind === "string" ? light.kind.toLowerCase() : "", isSpot = kind === "spot";
          if (kind !== "directional" && !isSpot) continue;

          // Validate a spot's one-map projection before it can consume either
          // an authored-order slot or texture budget. Unsupported wide cones
          // and malformed projections therefore cannot crowd out a later
          // valid light.
          var validatedMatrix = null;
          if (isSpot) {
            validatedMatrix = sceneShadowLightSpaceMatrix(light, sceneBounds());
            if (!validatedMatrix) continue;
          }
          shadowCandidates.push({
            lightIndex: li,
            light: light,
            staticBounds: isSpot ? null : sceneShadowComputeBounds(bundle, true),
            requestedCascades: isSpot
              ? 1
              : Math.max(1, Math.min(4, (light.shadowCascades | 0) || 1)),
            requestedSize: Math.max(256, Math.min(4096, sceneNumber(light.shadowSize, 256))),
          });
        }

        shadowState.maskKey = sceneShadowMaskKey(bundle, textureCache._gosxGeneration.shadowRevision, shadowCandidates.length + Number(!!atlasLights) > 0);
        var negotiatedCounts = shadowCandidates.length > 0
          ? scenePBRNegotiateShadowCascades(
              shadowCandidates.map(function (c) { return c.requestedCascades; }),
              bundle.environment,
              scenePBRMaxTextureUnits(gl))
          : [];

        for (var candIdx = 0; candIdx < shadowCandidates.length; candIdx++) {
          var candidate = shadowCandidates[candIdx];
          var effectiveCascades = negotiatedCounts[candIdx] | 0;
          var staticLayers = sceneShadowStaticLayerCount(candidate, effectiveCascades);
          var candidateSize = resolveShadowSize(candidate.requestedSize, shadowMaxPixels, effectiveCascades + staticLayers);

          // Reallocate per-cascade resources whenever the budget or the
          // authored request changes the effective count. A zero effective
          // count disposes the slot and disables it — no stale resources,
          // no depth passes, no advertised-but-unbindable cascade count.
          if (shadowSlots[candIdx] && sceneShadowSlotStale(shadowSlots[candIdx], candidateSize, effectiveCascades, staticLayers)) {
            disposeShadowSlot(gl, shadowSlots[candIdx]);
            shadowSlots[candIdx] = null;
          }
          if (effectiveCascades <= 0) {
            shadowLightIndices[candIdx] = -1;
            continue;
          }
          shadowSlots[candIdx] = sceneWebGLShadowSlot(gl, shadowSlots[candIdx], candidateSize, effectiveCascades, staticLayers);

          shadowLightIndices[candIdx] = candidate.lightIndex;
          if (sceneWebGLShadowHeld(shadowSlots[candIdx], bundle.expensivePassCadence, candidate.light.id + ":" + candidate.lightIndex + JSON.stringify(bundle.worldOrigin))) continue;

          // Fit per-cascade matrices for the EFFECTIVE count: the full
          // camera range (near..far) is re-split into N ranges, and a single
          // remaining cascade uses the legacy full-scene fit, so reduced
          // counts never truncate far coverage.
          computeShadowSlotCascadeMatrices(candidate.light, shadowSlots[candIdx], sceneBounds(),
            viewMatrix, cam.fov, aspect, cam.near, cam.far);

          // The static layer first: drawn only when its key (light direction, size, static casters) changed.
          var staticSlot = shadowSlots[candIdx];
          shadowStaticPassCount += renderStaticShadowLayer(bundle, shadowProgram, staticSlot, candidate, candidateSize, sceneBounds());
          // One depth pass per EFFECTIVE cascade; unbudgeted cascades are
          // never drawn.
          for (var ci2 = 0; ci2 < shadowSlots[candIdx].numCascades; ci2++) {
            var cascade = shadowSlots[candIdx].cascades[ci2];
            cascade.skipStatic = staticSlot.staticReady;
            renderSceneShadowPass(gl, shadowProgram, cascade, cascade.lightMatrix, bundle, shadowState, bindScenePBRDirectShadowCaster, drawRigidShadowBatch);
          }
        }

        // Dispose slots whose light disappeared this frame so GPU resources
        // follow the effective allocation.
        for (var staleSlot = shadowCandidates.length; staleSlot < shadowSlots.length; staleSlot++) {
          if (shadowSlots[staleSlot]) {
            disposeShadowSlot(gl, shadowSlots[staleSlot]);
            shadowSlots[staleSlot] = null;
          }
          shadowLightIndices[staleSlot] = -1;
        }
        shadowAtlas.pass(atlasLights, shadowSlots, bundle, shadowMaxPixels, { camera: cam, view: viewMatrix, aspect, fit: sceneBounds, spotMatrix: sceneShadowLightSpaceMatrix, cascadeMatrices: computeShadowSlotCascadeMatrices }, function (record: any, matrix: any) { renderSceneShadowPass(gl, shadowProgram, record, matrix, bundle, shadowState, bindScenePBRDirectShadowCaster, drawRigidShadowBatch); });
      }

      // --- Main Render Pass ---

      var postEffects = Array.isArray(bundle.postEffects) ? bundle.postEffects : [];
      postEffects = sceneSpecularBloomEffects(bundle, postEffects, "webgl", hasLineData || bundle.points?.length > 0 || !!(bundle.waterSystems && bundle.waterSystems.length) || !!(bundle.environment && (bundle.environment.ocean || bundle.environment.clouds)) || sceneWebGLSpecularUnsupported(gl, frameMeta), canvas.parentNode); postEffects = sceneTransmissionEffects(postEffects, bundle.environment, bundle);
      var hasTransmission = sceneTransmissionPresent(bundle);
      var transmissionSettings = sceneTransmissionSettings(frameMeta, canvas.parentNode);
      if (views) postEffects = sceneViewsKeepPost(canvas, bundle, sceneWebGLScreenChain(postEffects, bundle.environment), hasTransmission && transmissionSettings.screen);
      lastPostEffects = postEffects; selectiveBloom = sceneSpecularBloomRequested(postEffects);
      var postFXMaxPixels = typeof bundle.postFXMaxPixels === "number" ? bundle.postFXMaxPixels : 0;
      transmissionSettings.screen = transmissionSettings.screen && hasTransmission && !views;
      postEffects = scenePBRSuppressedEdgeEffects(gl, frameMeta, transmissionSettings.screen ? sceneTransmissionEffects(postEffects, bundle.environment) : postEffects); if (!views) postEffects = sceneWebGLScreenChain(postEffects, bundle.environment);
      const canvasFXAAFallback = !views && scenePBRPostCanvasAntialiasFallback.has(gl) && postEffects.length === 0;
      if (canvasFXAAFallback) {
        postEffects = scenePBRCanvasFXAAEffects;
        postFXMaxPixels = canvas.width * canvas.height;
      }
      var usePostProcessing = postEffects.length > 0;
      frameLinear = usePostProcessing && sceneFrameLinear(postEffects);

      // renderW/renderH reflect the actual render target. When postfx is
      // active with a cap, these may be smaller than canvas dims. All
      // viewport-dependent shader uniforms (u_viewportHeight, etc.) and
      // the main gl.viewport call must use render dims, not canvas dims.
      var renderW = canvas.width;
      var renderH = canvas.height;
      var renderTarget = sceneWebGLRenderTarget(canvas, null);

      if (usePostProcessing) {
        textureCache._sceneTextureEpoch++;
        var scaled = postProcessor.begin(canvas.width, canvas.height, postFXMaxPixels, selectiveBloom, frameLinear, sceneWebGLPostSamples(gl, views, canvasFXAAFallback, frameMeta), frameMeta);
        renderW = scaled.width;
        renderH = scaled.height;
        renderTarget = Object.assign({}, scaled, { linear: frameLinear });
        var requestedPostAA = sceneWebGLRequestedPostAA(postEffects, frameMeta);
        var temporalRequested = requestedPostAA.temporalRequested, spatialRequested = requestedPostAA.spatialRequested;
        var temporalActive = false;
        if (temporalRequested || requestedPostAA.motionRequested) {
          temporalActive = sceneWebGLPrepareTemporal(postProcessor, postEffects, projMatrix, viewMatrix, frameMeta?.compositeOverWater !== true, bundle.lights, clipJitter);
          if (temporalActive) sceneMat4MultiplyInto(scratchSelenaViewProjection, projMatrix, viewMatrix);
        } else postProcessor.resetTemporal();
        var antialiasing = temporalActive ? "taa" : temporalRequested || spatialRequested ? "fxaa" : "none";
        if (canvas.parentNode && canvas.parentNode.getAttribute("data-gosx-scene3d-antialiasing") !== antialiasing) canvas.parentNode.setAttribute("data-gosx-scene3d-antialiasing", antialiasing);
      } else if (postProcessor) {
        postProcessor.releaseSpecular();
        postProcessor.resetTemporal();
      }

      sceneWebGLSyncElioGraphs(gl, oceanResources, bundle, cam, textureCache, sceneSelenaFrameTime, false); sceneWebGLInitEngineTextures(textureCache);
      // Planar and screen reflections copy a full-canvas capture, and soft particles sample its depth; views have neither.
      if (!views) renderTarget = sceneOceanWebGLBegin(oceanResources, gl, { environment: bundle.environment, meta: frameMeta, target: renderTarget, width: renderW, height: renderH });
      transmissionSettings.screen = transmissionResources.prepare(renderW, renderH, Boolean(renderTarget.hdrSupported), transmissionSettings);
      // Compute the lights+environment content hash ONCE per frame and
      // reuse it across every scenePBRUploadLights call (main program,
      // skinned program on switch, instanced program). The hash is ~13µs
      // per call on typical fixtures; computing it 3× per frame was
      // burning ~26µs of overhead relative to a single-shot hoist.
      // Per-program dirty tracking is still preserved via the uniforms
      // stamp — the shared hash just tells each call site whether the
      // content changed since the last time THAT program was uploaded.
      //
      // Lives outside the `if (hasPBRData)` block below because
      // drawInstancedMeshes also uses _frameLightsHash and must see a
      // correct value even on scenes that have no PBR mesh data.
      _frameLightsHash = scenePBRLightsHash(bundle.lights, bundle.environment);

      const drawList = hasPBRData ? (preparedScene && preparedScene.pbrPasses
        ? preparedScene.pbrPasses : buildPBRDrawList(bundle)) : null;
      const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      // Particle simulation steps once per frame; each view draws the same result.
      var frameTimeSeconds = performance.now() / 1000;
      const computePoints = sceneWebGLComputePointsEntries(computeParticles, bundle.computeParticles, frameTimeSeconds);
      // The camera the frame was planned with; a view replaces it while it draws.
      const near = cam.near, far = cam.far;
      sceneViewsEach(views, (viewIndex) => {
        pointsViewRepeat = viewIndex > 0;
      if (views) {
        renderTarget = sceneViewsBeginEye(views[viewIndex], viewIndex, near, far, viewMatrix, projMatrix, cam);
        renderW = renderTarget.width; renderH = renderTarget.height;
      }
      const eye: any = renderTarget.eye;
      // Resize viewport to the render target (scaled when postfx caps are active).
      gl.bindFramebuffer(gl.FRAMEBUFFER, renderTarget.framebuffer); sceneViewsSetRect(gl, renderTarget, renderW, renderH);

      // Clear — "transparent" clears to fully transparent for alpha compositing.
      const implicitOutput = frameLinear && postEffects.find((effect: any) => effect.implicit);
      var bg = sceneRenderBackground(bundle.background, renderTarget.hdrSupported ? implicitOutput : null);
      // RGBA8 cannot store the inverse HDR clear. Mark untouched pixels with
      // zero alpha and restore the authored background in the output pass.
      if (implicitOutput && !renderTarget.hdrSupported) {
        implicitOutput.background = bg.slice();
        bg[3] = 0;
      }

      if (frameMeta?.compositeOverWater !== true) {
        // Fullscreen post passes disable depth writes. Clear must restore the
        // write mask first, or last frame's glass occludes this frame's opaque
        // transmission capture even though the color attachment was cleared.
        gl.depthMask(true);
        gl.clearColor(bg[0], bg[1], bg[2], bg[3]);
        gl.clearDepth(1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        if (selectiveBloom) gl.clearBufferfv(gl.COLOR, 1, sceneZeroClear4);
      }

      skyDraw.canvas = canvas; skyDraw.textureCache = textureCache; skyDraw.placeholder = selenaPlaceholderTexture; skyDraw.environment = bundle.environment; skyDraw.meta = frameMeta; skyDraw.view = viewMatrix; skyDraw.target = renderTarget; skyDraw.camera = cam; skyDraw.aspect = aspect; skyDraw.linear = frameLinear;
      sceneViewsSymmetric(gl, renderTarget, renderW, renderH, () => sceneWebGLDrawSky(gl, skyResources, skyDraw));

      // Refresh the Selena context-injection state (cameraPos/sunDir/
      // sunColor/ambient) — also outside `if (hasPBRData)`, so scenes whose
      // meshes are ALL Selena-dressed still get live context.
      sceneSelenaFrameContextUpdate(cam, bundle, viewMatrix);

      const viewProjMatrix = sceneMat4Multiply(projMatrix, viewMatrix, scratchSelenaViewProjection);
      uploadMeshFrame(bundle, viewMatrix, projMatrix, hasPBRData);
      // UBO synchronization also serves instanced, terrain, and crowd-only frames.
      bundle._gosxUBOFrameMeta = Object.assign({ exposure: uniforms._lastExposure, toneMapMode: uniforms._lastToneMapMode }, uniforms._uboEnv);
      sceneWebGLSafeSyncFrameUBO(gl, program, viewMatrix, projMatrix, cam, bundle, frameLinear);
      sceneWebGLSafeSyncLightsUBO(gl, program, bundle.lights, bundle.environment);
      // Only activate PBR mesh program if there are mesh objects to draw.
      if (hasPBRData) {
      if (!uniforms._hasFrameUBO) { gl.uniformMatrix4fv(uniforms.viewMatrix, false, viewMatrix); gl.uniformMatrix4fv(uniforms.projectionMatrix, false, projMatrix); gl.uniform3f(uniforms.cameraPosition, cam.x, cam.y, cam.z); }
      applyBlendMode(gl, "opaque");
      applyDepthMode(gl, "opaque");
      drawPBRObjectList(drawList.opaque, bundle, materials, frameMeta?.frameRequest, true);
      } // end if (hasPBRData)
      const extraCfg = { environment: bundle.environment, camera: cam, viewProj: viewProjMatrix, height: renderH, uniforms: scenePBRCacheBaseUniforms, fragment: () => scenePBRFragmentSourceForContext(gl, SCENE_PBR_FRAGMENT_SOURCE), program, mount: canvas.parentNode, textureCache, prepare: (u: any, m: any) => { uploadSceneFrameTo(u, bundle, viewMatrix, projMatrix); uploadMaterial(u, m); } };
      drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, "opaque"); window.__gosx_scene3d_terrain_api?.webgl(terrainResources, gl, Object.assign({ time: sceneSelenaFrameTime, load: scenePBRLoadTexture }, extraCfg)); screenSurfaces(usePostProcessing && !views, postEffects, renderW, renderH, { drawList, bundle, materials, view: viewMatrix, projection: projMatrix });
      const oceanReflection = views ? null : sceneOceanWebGLCapture(oceanResources, gl, { environment: bundle.environment, meta: frameMeta, width: renderW, height: renderH, view: viewMatrix, proj: projMatrix, linear: frameLinear, resolve: renderTarget.resolve, draw: (v = viewMatrix,p = projMatrix) => sceneOceanWebGLLoaded().drawOpaque(gl, { program, uniforms, bundle, materials, camera: cam, linear: frameLinear, view: viewMatrix, proj: projMatrix, list: drawList || {opaque: []}, visibility: meshColorVisibility, batches: rigidObjectBatches, draw: (list: any[] = []) => { sceneWebGLCullOff = true; drawPBRObjectList(list, bundle, materials); sceneWebGLCullOff = false; } }, v, p) });
      sceneWebGLSyncEngineTextures(textureCache, oceanReflection, null);
      sceneOceanWebGLFrame(oceanResources, gl, { reflection: oceanReflection, environment: bundle.environment, camera: cam, view: viewMatrix, proj: projMatrix, timeSeconds: sceneSelenaFrameTime, quality: frameMeta?.oceanTier,
        meta: frameMeta, aspect, linear: frameLinear, reuseSimulation: viewIndex > 0, textureCache: textureCache, placeholder: selenaPlaceholderTexture, mount: canvas.parentNode });
      // Shared water must be present in the opaque capture sampled by glass.
      scenePBRCompositePass(gl, frameMeta, renderTarget);
      // Crowds and translucent meshes select their own programs. Water and
      // the composite pass may have overwritten the material texture units.
      window.__gosx_scene3d_crowd_api?.webgl(gl, Object.assign({ proj: projMatrix, time: bundle.timeSeconds }, extraCfg)); window.__gosx_scene3d_hair_sss_wgpu_api?.drawHairWebGL?.(gl, { config: bundle.environment?.hairSSS, lights: bundle.lights, viewProj: viewProjMatrix, eye: cam, linear: frameLinear, frame: bundle._gosxUBOFrameMeta, program });
      if (bundle.environment && bundle.environment.ocean || scenePBRHasComposite(frameMeta)) textureCache._sceneTextureEpoch++;

      if (transmissionSettings.screen) { transmissionResources.capture(renderTarget); sceneWebGLSyncEngineTextures(textureCache, null, transmissionResources); }
      sceneTransmissionPublish(canvas.parentNode, hasTransmission ? transmissionSettings.screen ? "screen" : "environment" : "none");

      screenOIT = sceneWebGLScreenOIT(gl, usePostProcessing, views, postEffects, renderTarget, renderW, renderH); for (const pass of ["alpha", "additive"]) {
        postEffects = endScreenOIT(pass, postEffects); if (drawList && drawList[pass].length > 0) {
          applyBlendMode(gl, pass); applyDepthMode(gl, pass);
          drawPBRObjectList(drawList[pass], bundle, materials, frameMeta?.frameRequest);
        }
        drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, pass);
      }

      if (lineResources && hasLineData) {
        // meshObjects:false — drawPBRObjectList above already drew every mesh
        // with its OWN program (PBR, CustomMaterial or Selena). The legacy
        // world path is used here only for line segments and HTML surfaces.
        // Without this scope it re-drew each untextured mesh with the flat
        // world program on top of the correct draw, silently replacing an
        // authored Selena surface with its companion material's base color.
        // PBR passes changed GL state without updating the legacy cache.
        lineResources.stateCache.blendMode = "";
        lineResources.stateCache.depthMode = "";
        // The legacy line and surface programs project from a camera too.
        const lineBundle = scenePBRLineBundle(bundle, renderTarget, frameMeta);
        sceneViewsDrawLines(gl, Object.assign(renderTarget, { clipJitter }), renderW, renderH, lineBundle, lineResources);
      }

      // Draw points entries (after meshes, before post-processing).
      drawOverlayPass(gl, drawList, bundle, viewMatrix, projMatrix, materials, frameMeta);
      activeStaticPointEntries.clear();
      activeStaticPointKeys.clear();
      drawPointsEntries(gl, Array.isArray(bundle.points) ? bundle.points : [], bundle.environment, viewMatrix, projMatrix, sceneSelenaFrameTime, renderH);
      softParticles.beginFrame(views ? null : renderTarget, renderW, renderH); drawPointsEntries(gl, computePoints, bundle.environment, viewMatrix, projMatrix, frameTimeSeconds, renderH);
      releaseInactiveStaticPointBuffers(); window.__gosx_scene3d_ribbon_api?.webgl(gl, { ribbons: bundle.ribbons, view: viewMatrix, proj: projMatrix, height: canvas.clientHeight && !eye ? canvas.clientHeight : sceneViewsRibbonFallback(canvas, eye, renderH, viewsPageFov, projMatrix), program }); (window as any).__gosx_scene3d_splat_api?.drawWebGL?.(gl, { owner: gl, canvas, bundle, camera: cam, view: viewMatrix, proj: projMatrix, width: renderW, height: renderH, program, frameMeta: sceneViewsRepeatMeta(frameMeta, viewIndex) }); // Ribbons (ribbon.ts); screen widths are CSS pixels, so the height is the displayed canvas height, not the render target's; it skips an empty list and rebinds program
      }); // every view

      publishWebGLComputeParticleDrawStats();

      if (!views) sceneOceanWebGLLoaded()?.end(oceanResources, renderW, renderH);

      // Apply post-processing chain if active.
      if (usePostProcessing && postProcessor) {
        var velocityView = postProcessor.temporalMotion(bundle, motionHelpers);
        exposureGL.apply(renderTarget, renderW, renderH, bundle.environment, cam);
        var postResult = postProcessor.apply(postEffects, renderW, renderH, canvas.width, canvas.height, cam, { projection: projMatrix, view: viewMatrix, lights: bundle.lights, environment: bundle.environment, camera: cam, viewProj: scratchSelenaViewProjection, meta: frameMeta, velocityView, ...window.__gosx_scene3d_shadows_api?.sceneWebGLFogShadows(shadowSlots, shadowLightIndices, bundle) });
        // Post passes replace material texture bindings, including unit zero.
        textureCache._sceneTextureEpoch++;
        if (postResult && postResult.postChain) {
          webglRenderTruthStats.postChain = postResult.postChain;
        }
        if (postResult) {
          webglRenderTruthStats.postDOMRegionBoundedPasses = sceneNumber(postResult.postDOMRegionBoundedPasses, 0);
          webglRenderTruthStats.postDOMRegionBoundedSkips = sceneNumber(postResult.postDOMRegionBoundedSkips, 0);
          webglRenderTruthStats.postDOMRegionBoundedPixels = sceneNumber(postResult.postDOMRegionBoundedPixels, 0);
        }
        // The next frame selects its program before uploading mesh uniforms.
      } else if (webglRenderTruth().enabled()) {
        // A scene with NO authored post effects publishes an empty chain, not
        // a stale one from a previous bundle. "post-authored=0" and
        // "post-authored=1, post-dispatched=0" must never look alike.
        webglRenderTruthStats.postChain = [];
      }
      sweepWebGLDirectMeshBuffers(); window.__gosx_scene3d_elio_synth_api?.fillTextures(gl, textureCache, bundle.environment?.elioSynth);
      publishWebGLRenderTruth(bundle);

      if (perfEnabled) {
        performance.mark("scene3d-render-end");
        performance.measure("scene3d-render", "scene3d-render-start", "scene3d-render-end");
        // Clean up marks so they don't accumulate across frames. Measures
        // are consumed by the page's PerformanceObserver; leaving a short
        // tail of unconsumed measures is fine — the browser caps the buffer.
        performance.clearMarks("scene3d-render-start");
        performance.clearMarks("scene3d-render-end");
      }
      return "submitted";
    }

	    // Ensure the skinned PBR program is compiled (lazy init).
	    function ensureSkinnedProgram() {
	      if (skinnedProgram) return scenePBRUsableProgramInfo(skinnedProgram);
	      if (skinnedProgramFailed) return null;
	      skinnedProgram = createScenePBRSkinnedProgram(gl);
	      if (!skinnedProgram) {
	        skinnedProgramFailed = true;
	        console.warn("[gosx] Skinned PBR failed.");
	      }
	      return skinnedProgram;
	    }

    function ensureCustomProgram(material: any, skinned = false) {
      return skinned ? null : scenePBREnsureCustomProgram(gl, customProgramCache, material);
    }

    function ensureSelenaProgram(material: any, skinned: any) {
      return scenePBREnsureSelenaProgram(gl, selenaProgramCache, material, skinned, selectiveBloom);
    }

    // reportWebGLMeshMaterialFallback classifies why an authored shader material
    // is about to draw with the built-in PBR shader, and routes that fact into
    // the render-truth surface plus one console warning per material.
    //
    // Called on EVERY frame that draws through a fallback, not only on the frame
    // that first discovered it: ensureSelenaProgram / ensureCustomProgram cache
    // their failures, so a compile-time-only counter reads zero forever after
    // the first frame while the framebuffer keeps showing the wrong material.
    function reportWebGLMeshMaterialFallback(material: any, skinned: any) {
      // Cheap gate first. Most materials declare no authored shader at all and
      // must not pay for the classification below on every object of every
      // frame; all four fields are empty strings or null on a plain PBR
      // material, so this short-circuits on the first read.
      if (!material || (!material.shaderBackend && !material.customVertex && !material.customFragment && !material.customUniforms)) {
        return;
      }
      var tail = skinned
        ? "; object will use the standard skinned PBR shader."
        : "; object will use the standard PBR shader.";
      if (material.shaderBackend === "selena") {
        if (!sceneSelenaIsMaterial(material)) {
          // The material DECLARES Selena but the renderer cannot build a
          // program from it: no GLSL sources, or no shaderLayout with a
          // uniformBlock.fields array. Nothing failed to compile, so the
          // compile warning never fired and this substitution was completely
          // silent.
          noteWebGLMaterialFallback("selena-not-usable", material,
            "[gosx] Selena material is incomplete for the WebGL backend" + tail);
          return;
        }
        if (skinned) {
          noteWebGLMaterialFallback("selena-skin-augment", material,
            "[gosx] Skinned Selena shader compile/augment failed" + tail);
          return;
        }
        noteWebGLMaterialFallback("selena-compile", material,
          "[gosx] Selena shader compilation failed" + tail);
        return;
      }
      if (!scenePBRHasCustomHooks(material)) {
        return;
      }
      if (skinned) {
        // ensureCustomProgram is never consulted for skinned draws: there is no
        // skinned variant of the CustomMaterial program. The object still draws
        // with a material the author did not write.
        noteWebGLMaterialFallback("custom-skinned-unsupported", material,
          "[gosx] CustomMaterial has no skinned variant" + tail);
        return;
      }
      noteWebGLMaterialFallback("custom-compile", material,
        "[gosx] CustomMaterial shader compilation failed" + tail);
    }

    function webGLSelenaObjectModelMatrix(obj: any) {
      if (obj && obj.directVertices === true) {
        return obj.modelMatrix || identityModelMatrix;
      }
      return identityModelMatrix;
    }

    function selenaUniformValue(material: any, layout: any, field: any, owner: any) {
      var name = field && field.name;
      if (name === "mvp") return scratchSelenaViewProjection;
      if (name === "modelMatrix") return webGLSelenaObjectModelMatrix(owner);
      if (name === "normalMatrix") return owner && owner.directVertices === true
        ? sceneAffineNormalMatrix(webGLSelenaObjectModelMatrix(owner))
        : [1, 0, 0, 0, 1, 0, 0, 0, 1];
      // time is a reserved auto-uniform (like mvp/normalMatrix): forced BEFORE
      // customUniforms so a declared `param time` — whose compiled default ships
      // in customUniforms via selenaDefaultUniforms — can't shadow the clock.
      var autoUniform = sceneSelenaAutoUniformValue(name, sceneSelenaFrameTime, sceneSelenaFrameProximity); if (autoUniform !== undefined) return autoUniform;
      // Engine context fields resolve to live per-frame scene state (see
      // sceneSelenaFrameContextUpdate); other names fall through below.
      var lightingValue = sceneSelenaLightingValue(sceneSelenaFrameContext, field); if (lightingValue !== undefined) return lightingValue;
      if (field && field.class === "context" && name === "environmentInfo") {
        const environment = textureCache._gosxSelenaEnvironment;
        return environment ? environment.info : [0, 0, 0, 0];
      }
      var values = material && material.customUniforms;
      if (values && typeof values === "object" && Object.prototype.hasOwnProperty.call(values, name)) {
        return values[name];
      }
      return selenaPostFallbackUniformValue(material, layout, field);
    }

    function uploadSelenaUniforms(gl: any, info: any, material: any, owner: any) {
      var layout = info && info.layout;
      var fields = layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields)
        ? layout.uniformBlock.fields
        : [];
      for (var i = 0; i < fields.length; i++) {
        var field = fields[i] || {};
        var loc = info.uniforms && info.uniforms[field.name];
        if (!loc) continue;
        var value = selenaUniformValue(material, layout, field, owner);
        sceneSelenaUploadUniform(gl, loc, field.type, value, field.count);
      }
    }


    function bindMeshStream(buffer: any, location: any, size: any, data: any) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data instanceof Float32Array ? data : new Float32Array(data), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    }

    function bindSelenaMeshAttribute(gl: any, info: any, name: any, obj: any, bundle: any, offset: any, count: any, directVertices: any) {
      var attr = info && info.attributes && info.attributes[name];
      if (!attr || attr.loc < 0) return;
      var directKey = sceneWebGLDirectAttrKey(name);
      var direct = directVertices ? scenePBRDirectAttribute(obj.vertices, directKey, count, attr.size) : null;
      if (bindScenePBRDirectAttribute(obj, directKey, attr.loc, attr.size, direct)) {
        return;
      }
      if (name === "position") {
        var positions = sliceToFloat32(bundle.worldMeshPositions, offset, count, 3, "positions");
        bindMeshStream(positionBuffer, attr.loc, 3, positions);
        return;
      }
      if (name === "normal") {
        var normals = sliceToFloat32(bundle.worldMeshNormals, offset, count, 3, "normals");
        bindMeshStream(normalBuffer, attr.loc, 3, normals);
        return;
      }
      if (name === "uv" && bundle.worldMeshUVs && !directVertices) {
        var uvs = sliceToFloat32(bundle.worldMeshUVs, offset, count, 2, "uvs");
        bindMeshStream(uvBuffer, attr.loc, 2, uvs);
        return;
      }
      if (sceneWebGLBindTangents(name, bundle, directVertices, function() { bindMeshStream(tangentBuffer, attr.loc, 4, sliceToFloat32(bundle.worldMeshTangents, offset, count, 4, "tangents")); })) return;
      gl.disableVertexAttribArray(attr.loc);
      sceneWebGLSetDefaultSelenaAttr(gl, attr.loc, name);
    }

    // Upload the per-draw skin uniforms (u_hasSkin/u_modelMatrix/
    // u_jointMatrices) for a skinned Selena program — the mirror of the
    // built-in skinned-PBR upload a few lines below (isSkinned branch of
    // drawPBRObjectList), reused verbatim here since both paths share the
    // exact same joint-matrix contract (SCENE_PBR_SKINNED_VERTEX_SOURCE).
    function uploadSelenaSkinUniforms(gl: any, info: any, obj: any) {
      var skinUniforms = info && info.skinUniforms;
      if (!skinUniforms) return;
      if (skinUniforms.hasSkin) gl.uniform1i(skinUniforms.hasSkin, 1);
      if (skinUniforms.modelMatrix) {
        gl.uniformMatrix4fv(skinUniforms.modelMatrix, false, obj.modelMatrix || identityModelMatrix);
      }
      sceneUploadSkinJoints(gl, skinUniforms, obj.skin);
    }

    // Bind the a_joints/a_weights attributes for a skinned Selena draw.
    function bindSelenaSkinAttributes(gl: any, info: any, obj: any) {
      var skinAttrs = info && info.skinAttributes;
      if (!skinAttrs) return;
      var vertices = obj && obj.vertices;
      var joints = vertices && vertices.joints;
      var weights = vertices && vertices.weights;
      if (skinAttrs.joints >= 0 && joints) {
        bindMeshStream(jointsBuffer, skinAttrs.joints, 4, joints);
      }
      if (skinAttrs.weights >= 0 && weights) {
        bindMeshStream(weightsBuffer, skinAttrs.weights, 4, weights);
      }
    }

	    function scenePBRDirectAttribute(vertices: any, key: any, count: any, tupleSize: any) {
	      const data = vertices && vertices[key];
	      const required = Math.max(0, Math.floor(sceneNumber(count, 0))) * tupleSize;
	      if (!(data instanceof Float32Array) || data.length < required) {
	        return null;
	      }
	      if (data.length === required) {
	        return data;
	      }
	      let views = vertices._pbrAttributeViews;
	      if (!views) {
	        views = Object.create(null);
	        vertices._pbrAttributeViews = views;
	      }
	      let record = views[key];
	      if (!record || record.source !== data || record.length !== required) {
	        record = {
	          source: data,
	          length: required,
	          view: data.subarray(0, required),
	        };
	        views[key] = record;
	      }
	      return record.view;
	    }

    // bindScenePBRDirectIndexBuffer uploads (once) and binds the optional
    // authored index stream of a direct-vertex mesh as a UNSIGNED_INT element
    // buffer, returning its triangle-index count. Retained geometry reuses its
    // cached buffer until the geometry revision changes; non-retained geometry
    // reuses while the Uint32Array identity is stable and otherwise streams.
    // Returns 0 when there are no valid indices so callers keep drawArrays.
    function bindScenePBRDirectIndexBuffer(obj: any) {
      var vertices = obj && obj.vertices;
      if (!vertices) return 0;
      var data = vertices.indices;
      if (!(data instanceof Uint32Array) || data.length < 3 || data.length % 3 !== 0) {
        return 0;
      }
      var retained = obj.retainedGeometry === true;
      var revision = retained ? obj.geometryRevision : null;
      var entry = webGLDirectMeshEntry(vertices, retained, revision);
      bindWebGLDirectMeshBuffer(entry, "indices", data, 1, gl.ELEMENT_ARRAY_BUFFER);
      return data.length;
    }

    function retireWebGLDirectMeshAttribute(entry: any, key: any) {
      var record = entry && entry.attributes && entry.attributes[key];
      if (!record) return;
      if (record.buffer) {
        sceneWebGLSafeInvalidateVAOBuffer(gl, record.buffer); gl.deleteBuffer(record.buffer);
        pointsEntryBuffers.delete(record.buffer);
      }
      if (entry.retained) {
        retainedMeshBufferStats.liveBytes = Math.max(0, retainedMeshBufferStats.liveBytes - record.byteLength);
        retainedMeshBufferStats.retirements += 1;
      }
      delete entry.attributes[key];
    }

    function retireWebGLDirectMeshEntry(vertices: any, entry: any) {
      if (!entry) return;
      var keys = Object.keys(entry.attributes || {});
      for (var i = 0; i < keys.length; i++) {
        retireWebGLDirectMeshAttribute(entry, keys[i]);
      }
      directMeshAttributeCache.delete(vertices);
    }

    function webGLDirectMeshEntry(vertices: any, retained: boolean, revision: unknown) {
      let entry = directMeshAttributeCache.get(vertices);
      if (
        entry &&
        (entry.retained !== retained || (retained && entry.revision !== revision))
      ) {
        retainedMeshBufferStats.rebuilds += 1;
        if (entry.revision !== revision) retainedMeshBufferStats.revisionInvalidations += 1;
        retireWebGLDirectMeshEntry(vertices, entry);
        entry = null;
      }
      if (!entry) {
        entry = {
          retained,
          revision,
          lastSeenEpoch: directMeshAttributeEpoch,
          attributes: Object.create(null),
        };
        directMeshAttributeCache.set(vertices, entry);
      }
      entry.lastSeenEpoch = directMeshAttributeEpoch;
      return entry;
    }

    function bindWebGLDirectMeshBuffer(entry: any, key: string, data: Float32Array | Uint32Array, size: number, target: number) {
      const retained = entry.retained;
      let record = entry.attributes[key];
      if (!record || record.data !== data || record.size !== size) {
        if (record) {
          if (retained) retainedMeshBufferStats.rebuilds += 1;
          retireWebGLDirectMeshAttribute(entry, key);
        }
        record = { data, size, byteLength: data.byteLength, buffer: gl.createBuffer() };
        pointsEntryBuffers.add(record.buffer);
        entry.attributes[key] = record;
        if (retained) {
          retainedMeshBufferStats.misses += 1;
          retainedMeshBufferStats.allocations += 1;
          retainedMeshBufferStats.liveBytes += data.byteLength;
        }
        gl.bindBuffer(target, record.buffer);
        gl.bufferData(target, data, retained ? gl.STATIC_DRAW : gl.DYNAMIC_DRAW); sceneWebGLSafeInvalidateVAOBuffer(gl, record.buffer, data.byteLength);
        if (retained) {
          retainedMeshBufferStats.uploadCalls += 1;
          retainedMeshBufferStats.uploadBytes += data.byteLength;
        }
      } else {
        gl.bindBuffer(target, record.buffer);
        if (retained) retainedMeshBufferStats.hits += 1;
        else if (target === gl.ARRAY_BUFFER) { gl.bufferData(target, data, gl.DYNAMIC_DRAW); sceneWebGLSafeInvalidateVAOBuffer(gl, record.buffer, data.byteLength); }
      }
    }

    function beginWebGLDirectMeshBufferFrame(bundle: any) {
      directMeshAttributeEpoch += 1;
      instancedStreamEpoch += 1;
      var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
      for (var i = 0; i < objects.length; i++) {
        var obj = objects[i];
        if (!obj || !obj.directVertices || !obj.vertices) continue;
        var entry = directMeshAttributeCache.get(obj.vertices);
        if (entry) entry.lastSeenEpoch = directMeshAttributeEpoch;
      }
    }

    function sweepWebGLDirectMeshBuffers() {
      let idleBytes = 0, idleEntries = 0;
      // Only explicitly shared rigid GLB streams enter this pool. Ordinary
      // meshes and dynamic buffers retain immediate retirement semantics.
      // Keep at most 48 MiB / 64 primitives for 120 rendered frames; dispose
      // still destroys every handle immediately on unmount/context loss.
      for (const [vertices, entry] of directMeshAttributeCache) {
        if (entry.lastSeenEpoch === directMeshAttributeEpoch) continue;
        let bytes = 0;
        for (const attribute of Object.values(entry.attributes || {})) bytes += (attribute as any).byteLength || 0;
        if (!entry.retained || vertices._rigidPool !== true ||
            directMeshAttributeEpoch - entry.lastSeenEpoch > 120 ||
            idleEntries >= 64 || idleBytes + bytes > 48 * 1024 * 1024) {
          retireWebGLDirectMeshEntry(vertices, entry);
        } else {
          idleBytes += bytes; idleEntries++;
        }
      }
      (retainedMeshBufferStats as any).idleBytes = idleBytes;
      (retainedMeshBufferStats as any).idleEntries = idleEntries;
    }

    function webGLRetainedMeshBufferStats() {
      var retainedEntries = 0;
      for (const entry of directMeshAttributeCache.values()) {
        if (entry.retained) retainedEntries += 1;
      }
      return Object.assign({}, retainedMeshBufferStats, {
        cacheEntries: retainedEntries,
        epoch: directMeshAttributeEpoch,
      });
    }

    function bindScenePBRDirectAttribute(obj: any, key: any, attrib: any, size: any, data: any) {
      // World-baked immutable attributes already have the exact Float32
      // representation uploaded by the streaming path. Reuse that snapshot
      // without changing the draw object's world-space/shader semantics.
      var upload = obj && !obj.directVertices && obj._worldBakedUpload;
      if (upload && upload.resident === true) {
        data = scenePBRDirectAttribute(upload.vertices, key, obj.vertexCount, size);
        obj = upload;
      }
      var vertices = obj && obj.vertices;
      if (!vertices || !Number.isFinite(attrib) || attrib < 0 || !(data instanceof Float32Array)) {
        return false;
      }
      var retained = obj.retainedGeometry === true &&
        (!obj._worldBakedUpload || obj._worldBakedUpload.resident === true);
      var revision = retained ? obj.geometryRevision : null;
      var entry = webGLDirectMeshEntry(vertices, retained, revision);
      bindWebGLDirectMeshBuffer(entry, key, data, size, gl.ARRAY_BUFFER);
      gl.enableVertexAttribArray(attrib);
      gl.vertexAttribPointer(attrib, size, gl.FLOAT, false, 0, 0);
      return true;
    }

    // True when the box lies outside any of the four side frustum planes.
    //
    function boundsOutsideSidePlanes(b: any, planes: any) {
      for (let i = 0; i < 4; i++) {
        const p = planes[i];
        if (p[0] * (p[0] >= 0 ? b.maxX : b.minX) + p[1] * (p[1] >= 0 ? b.maxY : b.minY) +
            p[2] * (p[2] >= 0 ? b.maxZ : b.minZ) + p[3] < -.0001) return true;
      }
      return false;
    }

    // A crowd batch record (_crowdBatch) stands for all of a batch's agents and
    // stays the same object while they move. Keep one batch per record id and
    // refresh its streams only when the record's revision changes. The color
    // pass culls a whole batch whose union bounds leave the view; agents are
    // not culled one by one on the CPU, and all of them cast shadows.
    //
    function prepareCrowdBatchRecord(obj: any, planes: any) {
      let batch = prebuiltRigidBatchRecords.get(obj.id);
      if (!batch) {
        batch = { id: obj.id, objects: [obj], count: 0, motion: null, prebuilt: true, epoch: 0, _packGeneration: 0, _packedRevision: -1 };
        prebuiltRigidBatchRecords.set(obj.id, batch);
      }
      batch.epoch = prebuiltRigidBatchEpoch;
      batch.objects[0] = obj;
      const motion = obj.crowdMotion === true;
      if (motion !== (batch.motion !== null) || batch.atlas !== obj.crowdAtlas) {
        batch.motion = motion ? new Float32Array(0) : null;
        batch._packedRevision = -1;
      }
      batch.atlas = obj.crowdAtlas; batch.clipTable = obj.crowdClipTable;
      batch.members = obj.crowdMembers; batch.shape = obj.crowdShape; batch.count = obj.instanceCount;
      batch.transforms = obj.crowdTransforms; batch.poses = obj.crowdPoses; batch.parent = obj.crowdParentMatrix || null; batch.cut = obj.crowdCut || null;
      batch.colors = obj.crowdColors || null; batch._colorGeneration = obj.crowdColorGen;
      if (batch._packedRevision !== obj.crowdRevision) {
        // Dirty slot ranges describe one revision. Use them only when this
        // batch packed the revision just before it.
        const ranges = obj.crowdDirtyRanges && batch._packedRevision === obj.crowdDirtyBase ? obj.crowdDirtyRanges : null;
        batch._packedRevision = obj.crowdRevision;
        batch._packGeneration++;
        if (motion) prepareCrowdMotionRecords(batch, ranges); else prepareCrowdAtlas(batch.atlas);
      }
      meshColorVisibility.set(obj, batch.count > 0 && !(obj.bounds && boundsOutsideSidePlanes(obj.bounds, planes)));
      if (batch.count > 0) rigidObjectBatches.set(obj, batch);
    }

    function prepareRigidMeshBatches(bundle: any) {
      crowdFrame++;
      prebuiltRigidBatchEpoch++;
      // Small prewarmed palettes stay resident under the hard aggregate cap.
      // Expiring by render-frame age would reintroduce later-wave upload hitches.
      rigidObjectBatches.clear();
      meshColorVisibility.clear();
      rigidFrameDraws = rigidFrameInstances = rigidFrameShadowDraws = 0;
      const materials = bundle.materials || [];
      const planes = extractFrustumPlanesJS(scratchSelenaViewProjection, true);
      for (const groups of rigidBatchRecords.values()) {
        for (const batch of groups.values()) batch.objects.length = 0;
      }
      const growTransforms = (b: any, needed: number) => {
        if (!b.transforms || b.transforms.length < needed || b.transforms.length > Math.max(64, needed * 4)) {
          let cap = 32; while (cap < needed) cap *= 2;
          b.transforms = new Float32Array(cap);
        }
      };
      for (const obj of bundle.meshObjects || []) {
        const mat = materials[obj && obj.materialIndex] || null;
        if (obj && obj._crowdBatch === true) {
          prepareCrowdBatchRecord(obj, planes);
          continue;
        }
        if (obj && obj._rigidImportedBatch === true) {
          const authoredCount = Math.max(0, Math.min(Math.floor(sceneNumber(obj.instanceCount, 0)),
            Array.isArray(obj.instanceMatrices) ? obj.instanceMatrices.length : 0));
          let batch = prebuiltRigidBatchRecords.get(obj.id);
          if (!batch) {
            batch = { id: obj.id, objects: [obj], transforms: null, count: 0, atlas: null,
              prebuilt: true, epoch: 0 };
            prebuiltRigidBatchRecords.set(obj.id, batch);
          }
          batch.epoch = prebuiltRigidBatchEpoch;
          batch.objects[0] = obj;
          growTransforms(batch, authoredCount * 16);
          let count = 0;
          const boundsRows = obj.instanceBounds;
          for (let index = 0; index < authoredCount; index++) {
            const bounds = Array.isArray(boundsRows) ? boundsRows[index] : null;
            if (!bounds || boundsOutsideSidePlanes(bounds, planes)) continue;
            const matrix = obj.instanceMatrices[index];
            if (!matrix || matrix.length < 16) continue;
            batch.transforms.set(matrix, count * 16);
            count++;
          }
          batch.count = count;
          if (count === 1) touchInstancedStream(batch, 0, "transforms");
          meshColorVisibility.set(obj, count > 0);
          if (count > 0 && obj.directVertices && obj.retainedGeometry && obj.vertices &&
              obj.vertexCount > 0 && scenePBRObjectRenderPass(obj, mat) === "opaque" &&
              !sceneSelenaIsMaterial(mat) && !scenePBRHasCustomHooks(mat) && !sceneWebGLSelenaSurfaceHook(mat)) {
            if (count === 1) obj.modelMatrix = batch.transforms.subarray(0, 16);
            rigidObjectBatches.set(obj, batch);
          }
          continue;
        }
        let visible = true;
        const bounds = obj && obj.bounds;
        if (bounds && !objectIsSkinned(obj) && !sceneSelenaIsMaterial(mat) && !scenePBRHasCustomHooks(mat)) {
          // Cull the color pass against the four side planes using the
          // positive AABB vertex. Keep off-camera casters in shadow batches:
          // their shadows can still fall onto visible ground.
          visible = !boundsOutsideSidePlanes(bounds, planes);
        }
        meshColorVisibility.set(obj, visible);
        // Only immutable, direct, opaque PBR geometry can share this shader.
        // Keep animation, custom vertex behavior and sorted alpha draws intact.
        if (!obj || obj.viewCulled || !obj.directVertices || !obj.retainedGeometry ||
            !obj.vertices || !(obj.vertexCount > 0) ||
            !(obj.vertices.positions instanceof Float32Array) || obj.vertices.positions.length < obj.vertexCount * 3 ||
            objectIsSkinned(obj) ||
            !obj.modelMatrix || !(sceneAffineDeterminant(obj.modelMatrix, 0) > 0.000001) ||
            scenePBRObjectRenderPass(obj, mat) !== "opaque" ||
            sceneSelenaIsMaterial(mat) || scenePBRHasCustomHooks(mat) || sceneWebGLSelenaSurfaceHook(mat) || window.__gosx_scene3d_rigid_batches === false) continue;
        let groups = rigidBatchRecords.get(obj.vertices);
        if (!groups) {
          groups = new Map();
          rigidBatchRecords.set(obj.vertices, groups);
        }
        const key = sceneRigidBatchKey(obj, visible);
        let batch = groups.get(key);
        if (!batch) {
          batch = {
            id: "rigid-geometry-" + (++rigidBatchSequence), objects: [], transforms: null, count: 0,
            atlas: obj._crowdMotion ? obj._crowdMotion.atlas : (obj._crowdSkin ? obj._crowdSkin.atlas : null),
            motion: obj._crowdMotion ? new Float32Array(0) : null,
            clipTable: obj._crowdMotion ? obj._crowdMotion.clipTable : null,
          };
          groups.set(key, batch);
        }
        batch.objects.push(obj);
        rigidObjectBatches.set(obj, batch);
      }
      for (const [vertices, groups] of rigidBatchRecords) {
        for (const [key, batch] of groups) {
          batch.count = batch.objects.length;
          if (!batch.count) {
            groups.delete(key);
            continue;
          }
          if (batch.count < 2 && !batch.atlas) {
            batch.transforms = null;
            continue;
          }
          if (batch.atlas) scenePrepareCrowdColors(batch);
          if (batch.motion) {
            // GPU-motion crowd batch: no CPU transform/pose math here at all,
            // and prepareCrowdMotionRecords re-copies/re-uploads only when an
            // instance's motion state actually changed since the last frame.
            prepareCrowdMotionRecords(batch);
            continue;
          }
          const needed = batch.count * 16;
          // Geometric growth avoids reallocating when a swarm gains one actor.
          // Shrink after a large decline so a small surviving group cannot
          // retain the entire high-water mark of a long expedition.
          if (!batch.transforms || batch.transforms.length < needed || batch.transforms.length > Math.max(64, needed * 4)) {
            let capacity = 32;
            while (capacity < needed) capacity *= 2;
            batch.transforms = new Float32Array(capacity);
          }
          for (let i = 0; i < batch.count; i++) batch.transforms.set(batch.objects[i].modelMatrix, i * 16);
          if (batch.atlas) {
            prepareCrowdAtlas(batch.atlas);
            if (!batch.poses || batch.poses.length < batch.count * 3 || batch.poses.length > Math.max(12, batch.count * 12)) batch.poses = new Float32Array(batch.transforms.length / 16 * 3);
            for (let i = 0; i < batch.count; i++) batch.poses.set(batch.objects[i]._crowdSkin.rows, i * 3);
          }
        }
        if (!groups.size) rigidBatchRecords.delete(vertices);
      }
      for (const [id, batch] of prebuiltRigidBatchRecords) {
        if (batch.epoch !== prebuiltRigidBatchEpoch) prebuiltRigidBatchRecords.delete(id);
      }
    }

    function bindRigidBatchMatrices(batch: any, attributes: any) {
      const base = attributes.instanceMatrix;
      if (!(base >= 0)) return false;
      gl.bindBuffer(gl.ARRAY_BUFFER, uploadPackedStream(batch, "transforms", batch.transforms, batch.count * 16));
      bindInstanceMatrixAttributes(base);
      return true;
    }

    function bindInstanceMatrixAttributes(base: number, bindings?: SceneWebGLVAOAttributeSpec[], buffer?: WebGLBuffer, byteLength?: number) {
      for (let col = 0; col < 4; col++) {
        gl.enableVertexAttribArray(base + col);
        gl.vertexAttribPointer(base + col, 4, gl.FLOAT, false, 64, col * 16);
        gl.vertexAttribDivisor(base + col, 1);
        if (buffer) bindings?.push({ location: base + col, buffer, size: 4, type: gl.FLOAT, stride: 64, offset: col * 16, divisor: 1, byteLength });
      }
    }

    function finishRigidBatchMatrices(attributes: any) {
      for (let col = 0; col < 4; col++) {
        gl.vertexAttribDivisor(attributes.instanceMatrix + col, 0);
        gl.disableVertexAttribArray(attributes.instanceMatrix + col);
      }
    }

    function drawRigidBatchGeometry(batch: any) {
      const obj = batch.objects[0];
      const indices = bindScenePBRDirectIndexBuffer(obj);
      sceneWebGLSafeDrawInstancedBatch(gl, indices, obj.vertexCount, batch.count, batch);
      // Delegated to webgl-vao-ubo indexed/multi-draw helper when loaded.
    }

    function allowMat4(allowed: any, base: number) { for (let c = 0; c < 4; c++) allowed[base + c] = true; }
    function bindAndDrawRigidBatch(batch: any, ip: any, allowed: any) {
      if (batch.motion) bindCrowdMotionBatch(batch, ip, allowed);
      else { allowMat4(allowed, ip.attributes.instanceMatrix); bindCrowdBatch(batch, ip, allowed); }
      sceneDisableUnownedVertexAttribArrays(allowed);
      if (!batch.motion) bindRigidBatchMatrices(batch, ip.attributes);
      const reflected = batch.parent && sceneAffineDeterminant(batch.parent, 0) < 0; if (reflected) gl.frontFace(gl.CW); drawRigidBatchGeometry(batch); if (reflected) gl.frontFace(gl.CCW);
      if (!batch.motion) finishRigidBatchMatrices(ip.attributes);
      if (batch.motion) finishCrowdMotionBatch(batch, ip); else finishCrowdBatch(batch, ip);
    }

    function drawRigidShadowBatch(obj: any, lightMatrix: any) {
      const batch = rigidObjectBatches.get(obj);
      if (!batch || batch.count < 2 && !batch.atlas || rigidShadowProgramFailed && !batch.atlas) return false;
      if (!batch.atlas && !rigidShadowProgram) {
        rigidShadowProgram = createSceneShadowProgram(gl, true, false);
        if (!rigidShadowProgram || rigidShadowProgram.attributes.instanceMatrix < 0) {
          rigidShadowProgramFailed = true;
          return false;
        }
      }
      if (obj !== batch.objects[0]) return true;
      if (batch.motion) prepareCrowdMotionShaders();
      const ip = batch.motion ? crowdMotionShadowProgram : batch.atlas ? (crowdShadowProgram as any) : rigidShadowProgram;
      if (!scenePBRPassReady(gl, ip)) return false;
      gl.useProgram(ip.program);
      gl.uniformMatrix4fv(ip.uniforms.lightViewProjection, false, lightMatrix);
      const allowed: any = {};
      allowed[ip.attributes.position] = true;
      bindScenePBRDirectAttribute(obj, "positions", ip.attributes.position, 3,
        scenePBRDirectAttribute(obj.vertices, "positions", obj.vertexCount, 3));
      bindAndDrawRigidBatch(batch, ip, allowed);
      rigidFrameShadowDraws++;
      gl.useProgram(shadowProgram.program);
      return true;
    }

    function prepareInstancedTransformsClamped(mesh: any, i: number, count: number) {
      const owner = instancedStreamOwner(mesh, i);
      if (!mesh._cachedTransforms) mesh._cachedTransforms = scenePrepareInstancedTransforms(owner, mesh.transforms);
      const transformData = mesh._cachedTransforms;
      if (!transformData) return null;
      const clamped = Math.min(count, sceneInstancedAttributeCapacity(transformData, 16));
      return clamped > 0 ? { owner, transformData, instanceCount: clamped } : null;
    }

    // drawInstancedShadowCasters draws every scene InstancedMesh that casts a shadow into the bound shadow map, through
    // the instanced depth program and the same retained transform streams the colour pass uploads. It draws all
    // instances (a culling kernel's survivors are a subset of them).
    function drawInstancedShadowCasters(bundle: any, lightMatrix: any) {
      const meshes = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      let complete = true, bound = false;
      for (let i = 0; i < meshes.length; i++) {
        const mesh = meshes[i];
        if (!mesh || !mesh.castShadow || (mesh.shadowCulled !== undefined ? mesh.shadowCulled : mesh.viewCulled) || !mesh.transforms || rigidShadowProgramFailed) continue;
        let instanceCount = sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0));
        if (instanceCount <= 0) continue;
        const geom = getInstancedGeometry(mesh);
        if (!geom || geom.vertexCount <= 0) continue;
        if (!rigidShadowProgram) {
          rigidShadowProgram = createSceneShadowProgram(gl, true, false);
          if (!rigidShadowProgram || rigidShadowProgram.attributes.instanceMatrix < 0) { rigidShadowProgramFailed = true; continue; }
        }
        const material = bundle.materials?.[mesh.materialIndex || 0];
        const authored = shadowState.authored?.instanced(material);
        const mask = !authored && shadowState.maskKey ? sceneShadowCutout(gl, shadowState, material, "instanced") : null;
        if (mask === false) continue;
        const ip = authored || (mask ? mask.shader : rigidShadowProgram);
        if (!scenePBRPassReady(gl, ip)) { complete = false; continue; }
        const prep = prepareInstancedTransformsClamped(mesh, i, instanceCount);
        if (!prep) continue;
        const transformData = prep.transformData;
        instanceCount = prep.instanceCount;
        const allowed: any = { [ip.attributes.position]: true };
        allowMat4(allowed, ip.attributes.instanceMatrix);
        const positionCapacity = bindInstancedVertexAttribute(ip.attributes.position, geom.positions, 3, [0, 0, 0]);
        if (positionCapacity <= 0) continue;
        const colors = mask && sceneInstancedColorBuffer(mesh, instanceCount, prep.owner);
        if (mask) {
          allowed[ip.attributes.uv] = true;
          bindInstancedVertexAttribute(ip.attributes.uv, geom.uvs, 2, [0, 0]);
          if (colors) allowed[ip.attributes.instanceColor] = true;
          else { gl.disableVertexAttribArray(ip.attributes.instanceColor); gl.vertexAttrib4f(ip.attributes.instanceColor, 1, 1, 1, 1); }
          sceneBindShadowCutout(gl, shadowState, mask, lightMatrix);
        } else if (authored) {
          shadowState.authored.use(authored, material, lightMatrix, geom, bindInstancedVertexAttribute, allowed);
          shadowState.pendingMask = true;
        } else {
          gl.useProgram(ip.program);
          gl.uniformMatrix4fv(ip.uniforms.lightViewProjection, false, lightMatrix);
        }
        bound = true;
        sceneDisableUnownedVertexAttribArrays(allowed);
        gl.bindBuffer(gl.ARRAY_BUFFER, uploadInstancedStream(mesh, i, "transforms", transformData));
        bindInstanceMatrixAttributes(ip.attributes.instanceMatrix);
        if (colors) bindInstanceColors(ip, uploadInstancedStream(mesh, i, "colors", colors));
        sceneWebGLDrawInstancedMeshGeometry(gl, staticMeshArrayVBOs, pointsEntryBuffers, geom, Math.min(geom.vertexCount, positionCapacity), instanceCount, sceneCachedBuffer);
        if (colors) finishCrowdBatchColors(ip);
        finishRigidBatchMatrices(ip.attributes);
        if (mask || authored?.cutout) gl.enable(gl.CULL_FACE);
      }
      if (bound) gl.useProgram(shadowProgram.program);
      return complete;
    }

    function drawRigidPBRBatch(batch: any, mat: any, switchPBRProgram: any, frameRequest: any) {
      if (batch.motion) prepareCrowdMotionShaders();
      const kind = batch.motion ? "motion" : batch.atlas ? "crowd" : "instanced", obj = batch.objects[0], uv1 = window.__gosx_scene3d_asset_ext.uv1;
      const ip = uv1.use?.(gl, obj, mat, kind, pbrVariantCreators) || pbrDetailLobeProgram(mat, kind, () => batch.motion ? createScenePBRCrowdMotionProgram(gl, Boolean(mat && mat.detail), true)
        : createScenePBRInstancedProgram(gl, Boolean(batch.atlas), Boolean(mat && mat.detail), true)) || (batch.motion ? crowdMotionProgram : batch.atlas ? (crowdProgram as any) : ensureInstancedProgram());
      if (!scenePBRPassReady(gl, ip) || !batch.motion && ip.attributes.instanceMatrix < 0) return false;
      switchPBRProgram(ip, true);
      uploadPBRMaterial(ip.program, ip.uniforms, mat, obj.materialIndex);
      if (mat && mat.detail) sceneWebGLUploadDetail(gl, detailResources, ip.uniforms, mat, detailEnabled);
      gl.uniform1i(ip.uniforms.receiveShadow, obj.receiveShadow ? 1 : 0);
      gl.uniform1i(ip.uniforms.hasInstanceColor, 0); sceneWebGLWindUpload(gl, ip, null);
      gl.depthMask(sceneTransmissionDepthWrite(obj, mat, scenePBRObjectRenderPass(obj, mat) === "opaque"));
      const allowed: any = {};
      for (const [name, size, fallback] of ([
        ["position", 3, [0, 0, 0]], ["normal", 3, [0, 1, 0]],
        ["uv", 2, [0, 0]], ["tangent", 4, [1, 0, 0, 1]],
      ] as any[])) {
        const location = (ip.attributes as any)[name];
        if (!(location >= 0)) continue;
        allowed[location] = true;
        const key = ({ position: "positions", normal: "normals", uv: "uvs", tangent: "tangents" } as any)[name];
        if (!bindScenePBRDirectAttribute(obj, key, location, size,
          scenePBRDirectAttribute(obj.vertices, key, obj.vertexCount, size))) {
          gl.disableVertexAttribArray(location);
          if (size === 2) gl.vertexAttrib2f(location, fallback[0], fallback[1]);
          if (size === 3) gl.vertexAttrib3f(location, fallback[0], fallback[1], fallback[2]);
          if (size === 4) gl.vertexAttrib4f(location, fallback[0], fallback[1], fallback[2], fallback[3]);
        }
      }
      uv1.bind?.(gl, ip.program, obj, mat, (name: string, location: number, size: number) => (allowed[location] = true) && bindScenePBRDirectAttribute(obj, name, location, size, scenePBRDirectAttribute(obj.vertices, name, obj.vertexCount, size)));
      sceneWebGLWithDoubleSided(gl, obj, mat, () => bindAndDrawRigidBatch(batch, ip, allowed));
      if (frameRequest) for (const object of batch.members || batch.objects) frameRequest.record(object.id);
      rigidFrameDraws++;
      rigidFrameInstances += batch.count;
      webglRenderTruthStats.meshDrawn += batch.count;
      gl.depthMask(true);
      return true;
    }

    function bindSelenaCustomAttributes(gl: any, selenaProgram: any, obj: any) {
      // Trusted ordered flat [name, compiledLocation, width] record; missing or
      // width-mismatched per-object stream fails the draw before binding.
      var custom = selenaProgram.customAttributes;
      var declared = obj && obj.vertices && obj.vertices.attributes;
      for (var i = 0; i < custom.length; i += 3) {
        var entry = declared ? declared[custom[i]] : null;
        if (!entry || entry.itemSize !== custom[i + 2]) return false;
        bindScenePBRDirectAttribute(obj, "custom:" + custom[i], custom[i + 1], custom[i + 2], entry.data);
      }
      return true;
    }

    function selectDetailLobeProgram(mat: any, isSkinned: any) {
      return pbrDetailLobeProgram(mat, isSkinned ? "skinned" : "base", function() {
        return isSkinned
          ? createScenePBRSkinnedProgram(gl, false, {
              vertex: function(v: any) { return v; },
              fragment: function(f: any) { return sceneWebGLPBRLobeFragment(mat.detail ? sceneWebGLDetailFragment(f, true) : f, true); },
            })
          : createScenePBRProgram(gl, Boolean(mat.detail), null, true);
      });
    }

    function bindSkinStreams(obj: any, directVertices: any, count: any, isSkinned: any, a: any) {
      if (isSkinned && a.joints >= 0 && a.weights >= 0) {
        for (const [k, loc, buf] of [["joints", a.joints, jointsBuffer], ["weights", a.weights, weightsBuffer]] as const) {
          const d = directVertices ? scenePBRDirectAttribute(obj.vertices, k, count, 4) : null;
          if (!bindScenePBRDirectAttribute(obj, k, loc, 4, d)) { bindMeshStream(buf, loc, 4, obj.vertices[k]); }
        }
        return;
      }
      if (!(a.joints >= 0)) return; // The base shader omits skin attributes.
      gl.disableVertexAttribArray(a.joints); gl.vertexAttrib4f(a.joints, 0, 0, 0, 0);
      if (a.weights >= 0) { gl.disableVertexAttribArray(a.weights); gl.vertexAttrib4f(a.weights, 0, 0, 0, 0); }
    }

    function resolveClusteredDrawState(bundle: any, staticBound: boolean) {
      const clusteredSelection = sceneWebGLSelectClusterLights(gl, bundle && bundle.lights, bundle && bundle.environment);
      const clusteredInfo = clusteredSelection ? ensureClusteredPBRProgram() : null; pbrVariantCreators.many = Boolean(clusteredInfo);
      const drawInfo = clusteredInfo || pbrProgram;
      if (!staticBound || clusteredInfo) gl.useProgram(drawInfo.program);
      return { clusteredSelection, clusteredInfo, drawInfo };
    }

    function disposeClusteredLightingResources() {
      if (clusterLightingResources.clusterLightTexture) gl.deleteTexture(clusterLightingResources.clusterLightTexture);
      if (clusterLightingResources.clusterDataTexture) gl.deleteTexture(clusterLightingResources.clusterDataTexture);
      if (clusteredPBRProgram) {
        if (clusteredPBRProgram.program) gl.deleteProgram(clusteredPBRProgram.program);
        if (clusteredPBRProgram.vertexShader) gl.deleteShader(clusteredPBRProgram.vertexShader);
        if (clusteredPBRProgram.fragmentShader) gl.deleteShader(clusteredPBRProgram.fragmentShader);
      }
    }

    function drawPBRObjectList(objectList: any, bundle: any, materials: any, frameRequest: any = null, staticBound = false) {
      const { clusteredSelection, clusteredInfo, drawInfo } = resolveClusteredDrawState(bundle, staticBound);
      var lastMaterialIndex = -1;
      // Track which program is currently bound so we can switch between
      // the static PBR program and the skinned variant per object.
      var currentProgram = drawInfo.program;
      var currentAttribs = drawInfo.attributes;
      var currentUniforms = drawInfo.uniforms;

      function uploadFrameUniformsForProgram(targetUniforms: any) {
        if (!targetUniforms._hasFrameUBO) gl.uniform3f(targetUniforms.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z);
        uploadSceneFrameTo(targetUniforms, bundle);
        if (targetUniforms._clusteredLighting) sceneWebGLBindClusterLights(gl, targetUniforms, clusterLightingResources, clusteredSelection.lights, bundle.environment);
      }
      if (clusteredInfo) {
        uploadFrameUniformsForProgram(currentUniforms);
        sceneWebGLSafeBindProgramUBOs(gl, currentProgram);
      }

      // Keep adjacent batches on their instanced program. The next direct
      // draw switches back through this same state, as does the pass exit.
      function switchPBRProgram(p: any, syncFrame: any) {
        if (currentProgram === p.program) return;
        gl.useProgram(p.program); currentProgram = p.program; currentAttribs = p.attributes; currentUniforms = p.uniforms;
        if (syncFrame) { uploadFrameUniformsForProgram(currentUniforms); sceneWebGLSafeBindProgramUBOs(gl, currentProgram); }
        lastMaterialIndex = -1;
      }

      for (var i = 0; i < objectList.length; i++) {
        const obj = objectList[i];
        if (meshColorVisibility.get(obj) === false) {
          webglRenderTruthStats.meshViewCulled++;
          continue;
        }
        const matIndex = sceneNumber(obj.materialIndex, 0);
        const mat = materials[matIndex] || null;
        const rigidBatch = rigidObjectBatches.get(obj);
        const rigidProgram = rigidBatch ? (rigidBatch.motion ? crowdMotionProgram : rigidBatch.atlas ? (crowdProgram as any) : rigidBatch.count > 1 ? ensureInstancedProgram() : null) : null;
        if (rigidProgram && (rigidBatch.motion || rigidProgram.attributes.instanceMatrix >= 0)) {
          if (obj !== rigidBatch.objects[0]) continue;
          if (drawRigidPBRBatch(rigidBatch, mat, switchPBRProgram, frameRequest)) {
            lastMaterialIndex = -1;
            continue;
          }
        }
        var isSkinned = objectIsSkinned(obj);
        // Selena is now reachable on skinned draws too (ensureSelenaProgram
        // compiles+caches the joint-skinning variant of the material's
        // vertex shader — see scenePBRSelenaSkinAugmentVertex). If the
        // material can't be safely augmented (e.g. no `position` attribute
        // in the expected form) this returns null and the object falls
        // through to the standard skinned PBR program below, exactly as
        // before.
        var selenaProgram = ensureSelenaProgram(mat, isSkinned);
        if (selenaProgram) {
          // A late variant publishes its layout only after parallel linking
          // and attribute initialization complete.
          if (!selenaProgram.layout) continue;
          if (currentProgram !== selenaProgram.program) {
            gl.useProgram(selenaProgram.program);
            currentProgram = selenaProgram.program;
            currentAttribs = selenaProgram.attributes;
            currentUniforms = selenaProgram.uniforms;
            lastMaterialIndex = -1;
          }

          var selenaDepthWriteOverride = obj.depthWrite !== undefined && obj.depthWrite !== null;
          if (selenaDepthWriteOverride) {
            gl.depthMask(obj.depthWrite !== false);
          }

          uploadSelenaUniforms(gl, selenaProgram, mat, obj);
          sceneWebGLWindUpload(gl, selenaProgram, null);
          sceneWebGLBindSelenaTextures(gl, selenaProgram, mat, textureCache, selenaPlaceholderTexture);

          if (selenaProgram.skinned && obj.skin) {
            uploadSelenaSkinUniforms(gl, selenaProgram, obj);
          }

          const selenaOffset = obj.vertexOffset;
          const selenaCount = obj.vertexCount;
          const selenaDirectVertices = Boolean(obj.directVertices && obj.vertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "position", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "normal", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "uv", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "tangent", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          if (selenaProgram.skinned && obj.skin) {
            bindSelenaSkinAttributes(gl, selenaProgram, obj);
          }
          // Custom descriptor attributes resolve only against the mesh's own
          // declared custom streams. A declared custom attribute with no
          // matching stream (missing data or a component-count mismatch)
          // fails the authored draw safely: the object is skipped this frame
          // and the miss is journaled — no later location shifts, no
          // substitution of unrelated data, no partial draws.
          if (!bindSelenaCustomAttributes(gl, selenaProgram, obj)) {
            webglRenderTruthStats.selenaCustomAttributeSkips += 1;
            continue;
          }
          const selenaIndexCount = bindScenePBRDirectIndexBuffer(selenaDirectVertices ? obj : null);
          sceneWebGLDrawSelenaTriangles(gl, obj, mat, sceneWebGLObjectReflected(obj, selenaDirectVertices), selenaIndexCount, selenaCount);
          webglRenderTruthStats.meshDrawn += 1;
          if (frameRequest) frameRequest.record(obj.id);

          if (selenaDepthWriteOverride) {
            var selenaPass = scenePBRObjectRenderPass(obj, mat);
            gl.depthMask(selenaPass === "opaque");
          }
          continue;
        }

        var customProgram = sceneWebGLAuthoredProgram(gl, selenaSurfacePrograms, mat, isSkinned, ensureCustomProgram, obj, pbrVariantCreators);
        if (customProgram === false) continue;

        // Reaching this line means the object is about to draw with the
        // built-in PBR shader. If it authored a Selena or CustomMaterial
        // surface, that is a material substitution and must be visible.
        if (!customProgram) {
          reportWebGLMeshMaterialFallback(mat, isSkinned);
        }

        // Switch to skinned program if this object has skin data.
        if (customProgram) {
          switchPBRProgram(customProgram, true);
          sceneWebGLWindUpload(gl, customProgram, null);
        } else if (mat && (mat.detail || sceneWebGLMaterialHasPBRLobeMaps(mat))) {
          var dp = selectDetailLobeProgram(mat, isSkinned);
          if (!dp || !scenePBRProgramReady(gl, dp.program)) continue;
          switchPBRProgram(dp, true);
        } else if (isSkinned) {
          var sp = ensureSkinnedProgram();
          if (sp) switchPBRProgram(sp, true);
          else { isSkinned = false; switchPBRProgram(pbrProgram, false); }
        } else {
          switchPBRProgram(drawInfo, Boolean(clusteredInfo));
        }

        // Upload material uniforms only when the material changes.
        if (matIndex !== lastMaterialIndex) {
          uploadPBRMaterial(currentProgram, currentUniforms, mat, matIndex);
          lastMaterialIndex = matIndex;
        }

        if (mat && mat.detail) sceneWebGLUploadDetail(gl, detailResources, currentUniforms, mat, detailEnabled);
        sceneWebGLUploadSelenaSurface(gl, customProgram, mat, selenaUniformValue);

        // Per-object shadow receive control.
        gl.uniform1i(currentUniforms.receiveShadow, obj.receiveShadow ? 1 : 0);
        if (obj.cut) { gl.uniform4fv(currentUniforms.cut, obj.cut); currentUniforms.cutLive = true; }
        else if (currentUniforms.cutLive) { gl.uniform4fv(currentUniforms.cut, SCENE_NO_CUT); currentUniforms.cutLive = false; }

        // Per-object depth write control.
        var objDepthWriteOverride = obj.depthWrite !== undefined && obj.depthWrite !== null || sceneTransmissionMaterial(mat);
        if (objDepthWriteOverride) {
          gl.depthMask(sceneTransmissionDepthWrite(obj, mat, scenePBRObjectRenderPass(obj, mat) === "opaque"));
        }

	        // Skinning: upload joint matrices and enable skin flag.
	        if (currentUniforms.modelMatrix) {
	          gl.uniformMatrix4fv(
	            currentUniforms.modelMatrix,
	            false,
	            obj.directVertices && obj.modelMatrix ? obj.modelMatrix : identityModelMatrix
	          );
	        }
	        if (isSkinned) {
	          gl.uniform1i(currentUniforms.hasSkin, 1);

          sceneUploadSkinJoints(gl, currentUniforms, obj.skin);
        } else if (currentUniforms.hasSkin) {
          gl.uniform1i(currentUniforms.hasSkin, 0);
        }

        // Upload vertex data for this object.
        const offset = obj.vertexOffset;
        const count = obj.vertexCount;
        const directVertices = Boolean(obj.directVertices && obj.vertices);
        // The second UV set and the vertex colors. Only the programs built for
        // them read these. direct is as in asset-ext.ts.
        const bindExtraStreams = (direct: any) => window.__gosx_scene3d_asset_ext.uv1.bind?.(gl, currentProgram, obj, mat, direct);
        const cachedDirect = directVertices ? directMeshAttributeCache.get(obj.vertices) : null;
        const resident = Boolean(cachedDirect?.retained && obj.retainedGeometry === true && cachedDirect.revision === obj.geometryRevision);
        // False while a stream of this program has no buffer yet. The branch
        // below then uploads what is missing.
        let boundDirectVAO = resident && sceneWebGLSafeBindDirectVAO(gl, currentProgram, obj, currentAttribs, directMeshAttributeCache);
        if (boundDirectVAO) retainedMeshBufferStats.hits += 1;
        let directIndexCount = 0;
        if (!boundDirectVAO) {
          const bindStream = (nm: string, loc: number, buf: any, n: number, wArr?: any, def?: number[]) => {
            const d = directVertices ? scenePBRDirectAttribute(obj.vertices, nm, count, n) : null;
            if (!bindScenePBRDirectAttribute(obj, nm, loc, n, d)) {
              if (wArr && !directVertices) bindMeshStream(buf, loc, n, sliceToFloat32(wArr, offset, count, n, nm));
              else if (def && loc >= 0) { gl.disableVertexAttribArray(loc); gl.vertexAttrib4f(loc, def[0], def[1], def[2], def[3]); }
            }
          };
          bindStream("positions", currentAttribs.position, positionBuffer, 3, bundle.worldMeshPositions);
          bindStream("normals", currentAttribs.normal, normalBuffer, 3, bundle.worldMeshNormals);
          bindStream("uvs", currentAttribs.uv, uvBuffer, 2, bundle.worldMeshUVs, [0, 0, 0, 1]);
          bindStream("tangents", currentAttribs.tangent, tangentBuffer, 4, bundle.worldMeshTangents, [1, 0, 0, 1]);
          bindExtraStreams((nm: string, loc: number, n: number) => {
            return directVertices && bindScenePBRDirectAttribute(obj, nm, loc, n, scenePBRDirectAttribute(obj.vertices, nm, count, n));
          });
          bindSkinStreams(obj, directVertices, count, isSkinned, currentAttribs);
          const direct = directVertices ? obj : null;
          directIndexCount = bindScenePBRDirectIndexBuffer(direct);
          boundDirectVAO = sceneWebGLSafeBindDirectVAO(gl, currentProgram, direct, currentAttribs, directMeshAttributeCache);
        } else {
          bindExtraStreams(() => true); // The vertex array holds the streams.
          directIndexCount = (cachedDirect.attributes.indices?.byteLength || 0) / Uint32Array.BYTES_PER_ELEMENT;
        }
        var reflectedDirect = sceneWebGLObjectReflected(obj, directVertices);
        sceneWebGLDrawPBRMesh(gl, obj, mat, [reflectedDirect, directIndexCount, count]); sceneWebGLSafeResetVAO(gl);
        webglRenderTruthStats.meshDrawn += 1;
          if (frameRequest) frameRequest.record(obj.id);
        if (objDepthWriteOverride) {
          var mat2 = materials[sceneNumber(obj.materialIndex, 0)] || null;
          gl.depthMask(scenePBRObjectRenderPass(obj, mat2) === "opaque");
        }
      }

      // Ensure we leave the static PBR program active for subsequent passes.
      if (currentProgram !== program) {
        gl.useProgram(program);
      }
    }

    // Reused because the shadow path calls the binder once per caster per
    // cascade. A mutable record is safe: renderSceneShadowPass consumes it
    // synchronously before asking for the next caster.
    var directShadowCasterDraw = { indexed: false, count: 0 };

    // Retained casters use local positions, authored indices and a model matrix.
    // Cached world snapshots share their expanded position buffer with the color
    // pass, with identity transform and no second application of authored indices.
    // Returns the exact draw shape so indexed and expanded triangle lists share
    // one retained shadow path.
    function bindScenePBRDirectShadowCaster(obj: any, shadowProgram: any) {
      if (
        !obj ||
        (obj.retainedGeometry !== true && !(obj._worldBakedUpload && obj._worldBakedUpload.resident === true))
      ) {
        return null;
      }
      var count = Math.max(0, Math.floor(sceneNumber(obj.vertexCount, 0)));
      if (count <= 0) return null;
      var positions = obj.directVertices ? scenePBRDirectAttribute(obj.vertices, "positions", count, 3) : null;
      if (!bindScenePBRDirectAttribute(obj, "positions", shadowProgram.attributes.position, 3, positions)) {
        return null;
      }
      var indexCount = obj.directVertices ? bindScenePBRDirectIndexBuffer(obj) : 0;
      if (shadowProgram.uniforms.modelMatrix) {
        gl.uniformMatrix4fv(shadowProgram.uniforms.modelMatrix, false,
          obj.directVertices && obj.modelMatrix || identityModelMatrix);
      }
      directShadowCasterDraw.indexed = indexCount > 0;
      directShadowCasterDraw.count = indexCount > 0 ? indexCount : count;
      return directShadowCasterDraw;
    }

    // Ensure the points program is compiled (lazy init).
    function ensurePointsProgram() {
      if (pointsProgram) return scenePBRUsableProgramInfo(pointsProgram);
      pointsProgram = createScenePointsProgram(gl);
      if (!pointsProgram) {
        console.warn("[gosx] Points shader failed.");
      }
      return pointsProgram;
    }

    // ensurePointsAuthoredGLProgram: compile+link a per-layer GLSL program from
    // entry.customVertex/customFragment. Locations are cached after link completion.
    // Returns the program record or null (fallback to builtin with one console.warn).
    function failPointsAuthoredGLProgram(layerID: string, stage: string): any {
      console.warn("[gosx] Points authored " + stage + " failed for layer '" + layerID + "'; falling back to builtin.");
      pointsAuthoredGLPrograms.set(layerID, { failed: true });
      return null;
    }

    function ensurePointsAuthoredGLProgram(entry: any, layerID: any) {
      var vertSrc = typeof entry.customVertex === "string" ? entry.customVertex.trim() : "";
      var fragSrc = typeof entry.customFragment === "string" ? entry.customFragment.trim() : ""; var specular = entry.specularFragment && selectiveBloom ? entry.specularFragment : ""; if (specular) fragSrc = String(specular).trim();
      if (!vertSrc || !fragSrc) return null; var cacheKey = layerID + "\x00" + vertSrc + "\x00" + fragSrc, cached = pointsAuthoredGLPrograms.get(cacheKey);
      if (cached) { var usable = cached.failed ? null : scenePBRUsableProgramInfo(cached); if (!usable && specular) sceneSpecularBloomEffects.failed.add(specular); return usable; } // a broken specular variant turns its bloom off
      var vs = scenePBRCompileShader(gl, gl.VERTEX_SHADER, sceneWebGLNormalizeCustomShaderSource(vertSrc));
      if (!vs) return failPointsAuthoredGLProgram(cacheKey, "vertex shader");
      var fs = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, sceneWebGLNormalizeCustomShaderSource(fragSrc));
      if (!fs) { gl.deleteShader(vs); return failPointsAuthoredGLProgram(cacheKey, "fragment shader"); }
      var prog = scenePBRLinkProgram(gl, vs, fs, "Points authored '" + layerID + "'");
      if (!prog) return failPointsAuthoredGLProgram(cacheKey, "program link");
      var deferred = scenePBRDeferredProgramInfo(gl, prog, () => scenePointsProgramInfo(gl, prog!, vs!, fs!), { vertexShader: vs, fragmentShader: fs });
      pointsAuthoredGLPrograms.set(cacheKey, deferred);
      return deferred;
    }

    // applyPointsAuthoredCustomUniforms: uploads entry.customUniforms to the
    // authored program. Uses the shaderLayout fields to determine byte count;
    // caches uniform locations on the program info object.
    function applyPointsAuthoredCustomUniforms(prog: any, uniforms: any, frameTimeSeconds: any) {
      if (uniforms && typeof uniforms === "object") {
        for (const name of Object.keys(uniforms)) {
          if (name === "time") continue;
          const value = uniforms[name], loc = sceneWebGLCachedUniformLocation(gl, prog, name);
          if (loc == null) continue;
          const k = typeof value === "number" ? "float" : (Array.isArray(value) || value?.buffer instanceof ArrayBuffer) ? (({ 1: "float", 2: "vec2", 3: "vec3", 4: "vec4", 9: "mat3", 16: "mat4" } as any)[value.length] || "") : "";
          if (k) sceneSelenaUploadUniform(gl, loc, k, k[0] === "m" ? new Float32Array(value) : value);
        }
      }
      // Reserved clock values override authored placeholders on every draw.
      const timeLoc = sceneWebGLCachedUniformLocation(gl, prog, "time");
      if (timeLoc != null && typeof frameTimeSeconds === "number") gl.uniform1f(timeLoc, frameTimeSeconds);
    }

    // Draw all points entries from the render bundle.
    function drawPointsEntries(gl: any, pointsArray: any, environment: any, viewMatrix: any, projMatrix: any, timeSeconds: any, renderH: any) {

      if (pointsArray.length === 0) {
        return;
      }

      // Compile the builtin only for layers needing a fallback, so its
      // failure cannot prevent valid authored layers from rendering.

      // Upload fog uniforms once (shared by all entries in this call).
      var env = environment || {};
      var fogDensity = sceneNumber(env.fogDensity, 0);
      var fogColorRGBA = sceneColorRGBA(env.fogColor, [0.5, 0.5, 0.5, 1]);

      // Enable point sprite rendering.
      gl.enable(gl.DEPTH_TEST);
      var _pointsModelMat = new Float32Array(16);
      var _pointsTilt = new Float32Array(16);
      var _pointsSpin = new Float32Array(16);
      var currentProgram = null; // track active program to avoid redundant useProgram calls

      for (var i = 0; i < pointsArray.length; i++) {
        var entry = pointsArray[i];
        webglRenderTruthStats.pointsSubmitted += 1;
        // Select program: authored (GLSL) when customVertex/Fragment present, else builtin.
        var layerID = (typeof entry.id === "string" && entry.id) ? entry.id : ("points-" + i);
        var pp = ensurePointsAuthoredGLProgram(entry, layerID);
        var usedAuthored = !!pp;
        var softPP = usedAuthored ? null : softParticles.program(entry);
        if (!pp) pp = softPP || ensurePointsProgram();
        // Neither an authored program nor the builtin fallback compiled for
        // this layer (e.g. the builtin failed to compile in this
        // environment) — skip only this entry rather than aborting the rest
        // of the points pass.
        if (!scenePBRPassReady(gl, pp)) continue;
        if (currentProgram !== pp.program) {
          gl.useProgram(pp.program);
          currentProgram = pp.program;
          // Re-upload frame-level uniforms for the new program.
          gl.uniformMatrix4fv(pp.uniforms.viewMatrix, false, viewMatrix);
          gl.uniformMatrix4fv(pp.uniforms.projectionMatrix, false, projMatrix);
          gl.uniform1f(pp.uniforms.viewportHeight, renderH);
          if (pp.uniforms.hasFog != null) gl.uniform1i(pp.uniforms.hasFog, fogDensity > 0 ? 1 : 0);
          if (pp.uniforms.fogDensity != null) gl.uniform1f(pp.uniforms.fogDensity, fogDensity);
          if (pp.uniforms.fogColor != null) gl.uniform3f(pp.uniforms.fogColor, fogColorRGBA[0], fogColorRGBA[1], fogColorRGBA[2]);
        }
        // Upload authored custom uniforms if using an authored program.
        if (usedAuthored) {
          applyPointsAuthoredCustomUniforms(pp, entry.customUniforms, timeSeconds);
        }

        const nE = (k: string, d = 0) => sceneNumber(entry[k], d);
        if (nE("spinX") !== 0 || nE("spinY") !== 0 || nE("spinZ") !== 0) {
          sceneEulerMatrixInto(_pointsSpin, nE("spinX") * timeSeconds, nE("spinY") * timeSeconds, nE("spinZ") * timeSeconds, 0, 0, 0);
          sceneEulerMatrixInto(_pointsTilt, nE("rotationX"), nE("rotationY"), nE("rotationZ"), nE("x"), nE("y"), nE("z"));
          sceneMat4MultiplyInto(_pointsModelMat, _pointsTilt, _pointsSpin);
        } else {
          sceneEulerMatrixInto(_pointsModelMat, nE("rotationX"), nE("rotationY"), nE("rotationZ"), nE("x"), nE("y"), nE("z"));
        }
        sceneWebGLUploadPointModelMatrix(gl, pp, entry, _pointsTilt, _pointsModelMat);
        var count = nE("count");
        webglRenderTruthStats.pointInstancesSubmitted += Math.max(0, count);
        if (count <= 0) continue;

        var blendMode = typeof entry.blendMode === "string" ? entry.blendMode.toLowerCase() : "";
        if (blendMode === "additive") {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
        } else if (blendMode === "alpha") {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        } else {
          gl.disable(gl.BLEND);
        }
        gl.depthMask(entry.depthWrite !== false && !softPP);
        gl.depthFunc(gl.LEQUAL);

        gl.uniform1f(pp.uniforms.opacity, clamp01(nE("opacity", 1)));
        var defaultColorRGBA = sceneColorRGBA(entry.color, [1, 1, 1, 1]);
        gl.uniform4f(pp.uniforms.defaultColor, defaultColorRGBA[0], defaultColorRGBA[1], defaultColorRGBA[2], 1);
        gl.uniform1f(pp.uniforms.defaultSize, nE("size", 1));
        gl.uniform1i(pp.uniforms.sizeAttenuation, entry.attenuation ? 1 : 0);
        gl.uniform1i(pp.uniforms.pointStyle, scenePointStyleCode(entry.style));
        gl.uniform1f(pp.uniforms.minPixelSize, Math.max(0, sceneNumber(entry.minPixelSize, 0)));
        gl.uniform1f(pp.uniforms.maxPixelSize, Math.max(0, sceneNumber(entry.maxPixelSize, 0)));
        if (softPP) softParticles.bind(softPP, entry);

        sceneWebGLCachePointArrays(entry, count);
        if (!entry._cachedPos) continue;
        const bindPtAttr = (slot: string, srcKey: string, loc: number, sz: number, data: any) => {
          // A later view of the same frame draws what the first one uploaded.
          const uploaded = entry._gosxViewVBO || (entry._gosxViewVBO = {});
          var b = entry._dynamic ? (pointsViewRepeat && uploaded[slot]) || (uploaded[slot] = ensureDynamicPointsVBO(entry, slot, data)) : ensureStaticPointVBO(entry, slot, srcKey, data);
          gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, sz, gl.FLOAT, false, 0, 0);
        };
        const setPtOpt = (has: boolean, uName: string, slot: string, srcKey: string, loc: number, sz: number, data: any, defVal: () => void) => {
          gl.uniform1i(pp.uniforms[uName], has ? 1 : 0);
          if (loc >= 0) { if (has) bindPtAttr(slot, srcKey, loc, sz, data); else { gl.disableVertexAttribArray(loc); defVal(); } }
        };
        bindPtAttr("_vboPos", "_vboPosSource", pp.attributes.position, 3, entry._cachedPos);
        setPtOpt(!!entry._cachedSizes, "hasPerVertexSize", "_vboSizes", "_vboSizesSource", pp.attributes.size, 1, entry._cachedSizes, () => gl.vertexAttrib1f(pp.attributes.size, nE("size", 1)));
        setPtOpt(!!entry._cachedColors, "hasPerVertexColor", "_vboColors", "_vboColorsSource", pp.attributes.color, 4, entry._cachedColors, () => gl.vertexAttrib4f(pp.attributes.color, defaultColorRGBA[0], defaultColorRGBA[1], defaultColorRGBA[2], 1));

        gl.drawArrays(gl.POINTS, 0, count);
        webglRenderTruthStats.pointsDrawn++;
        webglRenderTruthStats.pointInstancesDrawn += count;
        if (entry._computeParticlesSynthetic) {
          const st = webglComputeParticleDrawStats;
          st.drawEntries++; st.drawInstances += count; st.drawCalls++;
          if (softPP) st.softDrawCalls++;
          if (usedAuthored) { st.authoredDrawEntries++; st.authoredDrawInstances += count; st.authoredDrawCalls++; }
        }
      }

      // Restore state.
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      if (softParticles.used()) textureCache._sceneTextureEpoch++;

      // Switch back to PBR program.
      gl.useProgram(program);
    }

    function ensureClusteredPBRProgram() {
      if (clusteredPBRProgramFailed) return null;
      if (!clusteredPBRProgram) clusteredPBRProgram = createScenePBRProgram(gl, false, null, false, "clustered");
      if (!clusteredPBRProgram) { clusteredPBRProgramFailed = true; return null; }
      return scenePBRUsableProgramInfo(clusteredPBRProgram);
    }

    // Ensure the instanced PBR program is compiled (lazy init).
	    function ensureInstancedProgram() {
	      if (instancedProgram) return scenePBRUsableProgramInfo(instancedProgram);
	      if (instancedProgramFailed) return null;
	      instancedProgram = createScenePBRInstancedProgram(gl);
	      if (!instancedProgram) {
	        instancedProgramFailed = true;
	        console.warn("[gosx] Instanced PBR failed.");
	      }
	      return instancedProgram;
	    }

    // Look up or generate geometry for an instanced mesh entry.
    function getInstancedGeometry(mesh: any) { var custom = sceneWebGLResolveInstancedBufferGeometry(instancedGeometryCache, mesh, generateInstancedGeometry, gl, staticMeshArrayVBOs, pointsEntryBuffers); if (custom) return custom;
      var kind = normalizeInstancedGeometryKind(mesh && mesh.kind), r = sceneNumber(mesh && mesh.radius, 0.5);
      var spec: Record<string, any> = { size: sceneNumber(mesh && mesh.size, 0), width: sceneNumber(mesh.width, 1), height: sceneNumber(mesh.height, 1), depth: sceneNumber(mesh.depth, 1), radius: r, radiusTop: sceneNumber(mesh.radiusTop, r), radiusBottom: sceneNumber(mesh.radiusBottom, r), tube: sceneNumber(mesh.tube, 0.3), segments: sceneNumber(mesh.segments, 32), radialSegments: sceneNumber(mesh.radialSegments, 32), tubularSegments: sceneNumber(mesh.tubularSegments, 16) };
      var key = kind + ":" + Object.values(spec).join(":");
      return instancedGeometryCache[key] || (instancedGeometryCache[key] = generateInstancedGeometry(kind, spec));
    }

    function sceneInstancedColorBuffer(mesh: any, count: number, owner: object) {
      if (!mesh || count <= 0) return null;
      if (mesh._cachedInstanceColors && mesh._cachedInstanceColors.length >= count * 4) return mesh._cachedInstanceColors;
      return mesh._cachedInstanceColors = scenePrepareInstancedColors(owner, mesh.colors, count);
    }

    // Overlay phase: runs after the alpha and additive passes and before
    // points and post-processing, so tone mapping and bloom treat overlays like
    // the rest of the scene. Overlays never write depth. "always" skips the
    // depth test; "bias" keeps it and pulls the draw toward the camera.
    function drawOverlayPass(gl: any, drawList: any, bundle: any, viewMatrix: any, projMatrix: any, materials: any, frameMeta: any) {
      const steps = sceneOverlaySteps(drawList && drawList.overlay, bundle.instancedMeshes, materials);
      for (const step of steps) {
        applyBlendMode(gl, step.blend);
        gl.enable(gl.DEPTH_TEST); gl.depthMask(false);
        gl.depthFunc(step.mode === "always" ? gl.ALWAYS : gl.LEQUAL);
        const bias = step.bias || sceneOverlayBias(); gl.polygonOffset(bias.slope, bias.units);
        if (step.mode === "bias") gl.enable(gl.POLYGON_OFFSET_FILL);
        if (step.mesh) { overlayOnly = step.mesh; drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, "overlay"); overlayOnly = null; }
        else drawPBRObjectList(step.objects, bundle, materials, frameMeta?.frameRequest);
        gl.disable(gl.POLYGON_OFFSET_FILL);
      }
      if (steps.length > 0) gl.depthFunc(gl.LEQUAL);
    }

    function drawInstancedMeshes(gl: any, bundle: any, viewMatrix: any, projMatrix: any, renderPass: any) {
      var meshes = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      if (!sceneWebGLAnyInstanced(meshes, bundle.materials || [], renderPass, overlayOnly)) {
        if (renderPass === "additive") retireInstancedStreams();
        return;
      }

      var ip = ensureInstancedProgram();
      if (!ip) return;
      var instancedProgram: any = undefined;
      function useInstancedProgram(next: any) {
        if (instancedProgram !== next) gl.useProgram(next);
        instancedProgram = next;
        const state = typeof sceneWebGLGetTurboState === "function" ? sceneWebGLGetTurboState(gl) : null;
        if (state) state.activeProgram = next;
      }
      useInstancedProgram(ip.program);
      applyBlendMode(gl, renderPass);
      applyDepthMode(gl, renderPass);

      function uploadInstancedFrame(ip: any) { if (!ip.uniforms._hasFrameUBO) gl.uniform3f(ip.uniforms.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z); uploadSceneFrameTo(ip.uniforms, bundle, viewMatrix, projMatrix); }
      var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      const uploads = { viewProjection: scratchSelenaViewProjection, selena: uploadSelenaUniforms, pbr: uploadPBRMaterial, custom: uploadCustomUniforms, value: selenaUniformValue, textureCache, placeholder: selenaPlaceholderTexture, detail: detailResources, detailEnabled };
      for (var i = 0; i < meshes.length; i++) {
        var mesh = meshes[i];
        if (!mesh.transforms || mesh.viewCulled) continue;
        var instanceCount = sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0));
        if (instanceCount <= 0) continue;
        var geom = getInstancedGeometry(mesh);
        if (!geom || geom.vertexCount <= 0) continue;
        var mat = materials[sceneNumber(mesh.materialIndex, 0)] || null;
        if (!mat && mesh.color) mat = { color: mesh.color, roughness: sceneNumber(mesh.roughness, 0.5), metalness: sceneNumber(mesh.metalness, 0) };
        if (!sceneInstancedPassMatches(mesh, mat, renderPass, overlayOnly)) continue;
        var surfaceIP = sceneWebGLSelenaSurfaceProgram(gl, selenaSurfacePrograms, mat, "instanced");
        if (surfaceIP === false) continue;
        var authored = surfaceIP ? null : sceneWebGLInstancedAuthoredProgram(gl, selenaProgramCache, mat, selectiveBloom);
        if (authored === false) continue;
        ip = authored || surfaceIP || selectInstancedDetailLobeProgram(mat);
        if (!ip) continue;
        useInstancedProgram(ip.program);
        if (!ip.selena) uploadInstancedFrame(ip);
        sceneWebGLBindInstancedMaterial(gl, ip, surfaceIP, mesh, mat, renderPass, uploads);

        const vaoState = typeof sceneWebGLGetTurboState === "function" ? sceneWebGLGetTurboState(gl) : null;
        if (vaoState && typeof sceneWebGLResetVAOBinding === "function") sceneWebGLResetVAOBinding(gl, vaoState.vaoCache);
        // Record exactly what this pass binds. Reading the VAO back from the
        // driver for every instance batch can stall the entire command queue.
        const bindings: SceneWebGLVAOAttributeSpec[] | undefined = vaoState ? [] : undefined;
        var positionCapacity = bindInstancedVertexAttribute(ip.attributes.position, geom.positions, 3, [0, 0, 0], bindings);
        if (positionCapacity <= 0) continue;
        var drawVertexCount = Math.min(geom.vertexCount, positionCapacity);
        bindInstancedVertexAttribute(ip.attributes.normal, geom.normals, 3, [0, 1, 0], bindings);
        bindInstancedVertexAttribute(ip.attributes.uv, geom.uvs, 2, [0, 0], bindings);
        bindInstancedVertexAttribute(ip.attributes.tangent, geom.tangents, 4, [1, 0, 0, 1], bindings);

        const prep = prepareInstancedTransformsClamped(mesh, i, instanceCount);
        if (!prep) continue;
        const preparationOwner = prep.owner;
        var transformData = prep.transformData;
        instanceCount = Math.min(prep.instanceCount, instanceCount);
        instanceCount = Math.min(instanceCount, sceneInstancedAttributeCapacity(transformData, 16));
        var hasCullConfig = sceneWebGLInstancedCpuCulls(mesh);
        var instanceColorData = sceneInstancedColorBuffer(mesh, instanceCount, preparationOwner);
        if (hasCullConfig) {
          const culled = sceneWebGLCpuCullSurvivors(mesh, transformData, instanceColorData, instanceCount, extractFrustumPlanesJS(scratchSelenaViewProjection, true), sceneWebGLInstancedCullRadius(mesh, geom));
          if (culled.skip) continue;
          instanceCount = culled.instanceCount; transformData = culled.transformData; instanceColorData = culled.instanceColorData;
        }

        var hasInstanceColor = !!(instanceColorData && ip.attributes.instanceColor >= 0);
        if (ip.uniforms.hasInstanceColor) gl.uniform1i(ip.uniforms.hasInstanceColor, hasInstanceColor ? 1 : 0);
        var baseLoc = ip.attributes.instanceMatrix;
        if (baseLoc < 0) continue;
        var instancedAllowedAttribs: any = {};
        for (const a of [ip.attributes.position, ip.attributes.normal, ip.attributes.uv, ip.attributes.tangent]) if (a >= 0) instancedAllowedAttribs[a] = true;
        allowMat4(instancedAllowedAttribs, baseLoc);
        if (hasInstanceColor) instancedAllowedAttribs[ip.attributes.instanceColor] = true;
        sceneDisableUnownedVertexAttribArrays(instancedAllowedAttribs);
        const matrixBuffer = uploadInstancedStream(mesh, i, "transforms", transformData, instanceCount * 16);
        gl.bindBuffer(gl.ARRAY_BUFFER, matrixBuffer);
        bindInstanceMatrixAttributes(baseLoc, bindings, matrixBuffer, instanceCount * 64);
        const colorBuffer = hasInstanceColor ? uploadInstancedStream(mesh, i, "colors", instanceColorData, instanceCount * 4) : null;
        if (hasInstanceColor) bindInstanceColors(ip, colorBuffer, bindings);
        const streams = !authored ? [] : window.__gosx_scene3d_instanced_shaders_api.bindGL(gl, authored, mesh, geom, instanceCount, bindInstancedVertexAttribute, bindings);
        if (!streams) { finishCrowdBatchColors(ip); finishRigidBatchMatrices(ip.attributes); continue; }
        if (vaoState) vaoState.instancedDrawInfo = { program: ip.program, bindings };
        try {
          sceneWebGLWithDoubleSided(gl, mesh, mat, () => {
            sceneWebGLDrawInstancedMeshGeometry(gl, staticMeshArrayVBOs, pointsEntryBuffers, geom, drawVertexCount, instanceCount, sceneCachedBuffer);
            if (vaoState && typeof sceneWebGLResetVAOBinding === "function") sceneWebGLResetVAOBinding(gl, vaoState.vaoCache);
          });
        } finally {
          if (vaoState) vaoState.instancedDrawInfo = null;
        }
        if (hasInstanceColor) finishCrowdBatchColors(ip);
        finishRigidBatchMatrices(ip.attributes);
        if (authored) window.__gosx_scene3d_instanced_shaders_api.releaseGL(gl, streams);
      }
      useInstancedProgram(program);
      if (renderPass === "additive") retireInstancedStreams();
    }
    function selectInstancedDetailLobeProgram(mat: any) {
      return (mat && (mat.detail || sceneWebGLMaterialHasPBRLobeMaps(mat))) ? scenePBRUsableProgramInfo(pbrDetailLobeProgram(mat, "instanced", function() { return createScenePBRInstancedProgram(gl, false, Boolean(mat.detail), true); })) : ensureInstancedProgram();
    }

    function dispose() {
      window.__gosx_scene3d_data_texture_api?.release?.(gl);
      sceneWebGLDisposeDetail(gl, detailResources);
      sceneWebGLDisposePBRLobeResources(gl, lobeResources);
      if (skyResources.renderer) skyResources.renderer.dispose(); sceneCloudDispose(skyResources);
      if (oceanResources.renderer) oceanResources.renderer.dispose(); terrainResources.dispose?.(); window.__gosx_scene3d_elio_synth_api?.disposeDevice(gl); if (oceanResources.fft) oceanResources.fft.dispose(); sceneReflectDispose(oceanResources); sceneWebGLSyncElioGraphs(gl, oceanResources, null, null, textureCache, 0, true);
      skyResources.renderer = null; oceanResources.renderer = null; oceanResources.failed = false;
      transmissionResources.dispose(); window.__gosx_scene3d_hair_sss_wgpu_api?.disposeHairWebGL?.(gl); window.__gosx_scene3d_crowd_api?.dispose(gl); window.__gosx_scene3d_ribbon_api?.dispose(gl); window.__gosx_scene3d_splat_api?.dispose?.(canvas?.parentNode?.id || canvas?.id || "");
      softParticles.dispose(); exposureGL.dispose();
      scenePBRDisposeProgramQueue(gl);

      // Drop cached GL_MAX_* constants: covers context loss (mount.ts calls
      // dispose() first) and normal teardown alike.
      sceneInvalidateGLConstantCache(gl);
      // The base warm record is consumed during construction. A crowd record
      // can remain unused when the requested rig is ineligible; keep that GL
      // ownership renderer-local and release it with the renderer.
      if (pbrProgram.initialProgramOwner) {
        discardScenePBRInitialPrograms(gl, pbrProgram.initialProgramOwner);
      }
      for (const pair of Array.from(directMeshAttributeCache.entries())) {
        retireWebGLDirectMeshEntry(pair[0], pair[1]);
      }
      webGLTelemetryAttributeCache = Object.create(null);
      for (const b of [positionBuffer, normalBuffer, uvBuffer, tangentBuffer, jointsBuffer, weightsBuffer, shadowState.buffer, shadowState.maskUV]) if (b) gl.deleteBuffer(b);
      gl.deleteTexture(selenaPlaceholderTexture);
      disposeClusteredLightingResources();
      for (const buf of pointsEntryBuffers) gl.deleteBuffer(buf);
      for (const c of [pointsEntryBuffers, instancedStreamRecords, rigidBatchRecords, meshColorVisibility, rigidObjectBatches, staticPointEntries, activeStaticPointEntries, staticPointKeyedVBOs, activeStaticPointKeys]) c.clear();
      sceneWebGLSafeDisposeTurbo(gl); disposeCrowdResources(); sceneDisposeJointPalette(gl);
      const safeDispose = (fn: any) => { if (typeof fn === "function") { try { fn(); } catch (_e) {} } };
      for (const k of ["uv1", "color0"]) safeDispose(() => window.__gosx_scene3d_asset_ext[k]?.dispose?.(gl));
      computeParticles.dispose();
      textureCache._gosxGeneration.disposed = true; textureCache._gosxGeneration.onResourceReady();
      for (const record of textureCache.values()) {
        if (record) { record.disposed = true; if (typeof scenePBRRevokeBasisFallbackURL === "function") scenePBRRevokeBasisFallbackURL(record); if (record.image) record.image.onload = record.image.onerror = null; if (record.texture) gl.deleteTexture(record.texture); }
      }
      textureCache.clear();
      disposeOwnedProgram(shadowState.skinnedProgram);
      for (const p of Object.values(shadowState.masks || {})) disposeOwnedProgram(p);
      shadowState.masks = shadowState.skinnedProgram = null;
      for (var si = 0; si < shadowSlots.length; si++) { disposeShadowSlot(gl, shadowSlots[si]); shadowSlots[si] = null; }
      shadowAtlas.dispose(); shadowState.authored?.dispose();
      if (postProcessor) { postProcessor.dispose(); postProcessor = null; }
      for (const p of [rigidShadowProgram, shadowProgram, skinnedProgram, pointsProgram, instancedProgram]) disposeOwnedProgram(p);
      skinnedProgram = pointsProgram = instancedProgram = null;
      for (const r of pointsAuthoredGLPrograms.values()) if (r && !r.failed) disposeOwnedProgram(r);
      pointsAuthoredGLPrograms.clear();
      instancedGeometryCache = {};
      for (const map of [customProgramCache, selenaProgramCache]) {
        for (const r of map.values()) disposeOwnedProgram(r && r.program);
        map.clear(); scenePBRAuthoredProgramKeys.delete(map);
      }
      sceneWebGLDisposeSelenaSurfaces(selenaSurfacePrograms, disposeOwnedProgram);

      if (lineProgram && lineResources) {
        disposeSceneWebGLRenderer(gl, lineProgram, lineResources);
      }

      disposeOwnedProgram(pbrProgram);
    }

    var textureVariantTokens = [];
    try {
      if (typeof window !== "undefined" && typeof window.__gosx_scene3d_texture_tokens === "function") {
        textureVariantTokens = window.__gosx_scene3d_texture_tokens("webgl", gl);
      }
    } catch (_textureVariantError) {
      textureVariantTokens = [];
    }
    var textureVariantContext = {
      backend: "webgl",
      // This renderer owns scenePBRUploadKTX2Texture. Do not consult the
      // page-global KTX2 reader here: the glTF sub-feature may load after the
      // renderer, and sceneLoadGLTFModel settles that reader before selection.
      uploadReady: typeof scenePBRUploadKTX2Texture === "function",
      tokens: Array.isArray(textureVariantTokens) ? textureVariantTokens.slice().sort() : [],
    };

    function diagnostics() {
      var failedTextures = 0, loadedTextures = 0;
      for (const r of textureCache.values()) { if (r?.failed) failedTextures++; if (r?.loaded && !r.placeholder) loadedTextures++; }
      return {
        renderer: "webgl", crowdPaletteUploads, crowdPaletteBytes, crowdPaletteTextures: crowdAtlasTextures.size,
        fragmentTextureUnits: sceneNumber(sceneCachedGLParameter(gl, gl.MAX_TEXTURE_IMAGE_UNITS), 0),
        textureCacheEntries: textureCache.size, loadedTextures, failedTextures,
        ibl: Object.assign({ requested: false, active: false, state: "not-requested", reason: "", radianceMipLevels: 0 }, uniforms._gosxIBLDiagnostics || {}),
        textureVariantContext: { backend: textureVariantContext.backend, uploadReady: textureVariantContext.uploadReady, tokens: textureVariantContext.tokens.slice() },
        retainedGeometry: webGLRetainedMeshBufferStats(), selenaSurfaceStats: sceneWebGLSelenaSurfaceStats(selenaSurfacePrograms),
        postProcessing: postProcessor?.diagnostics?.() || { linearSceneInput: true, hdrIntermediate: false, intermediateFormat: "unallocated", degraded: false, degradationReason: "" },
      };
    }

    //
    function renderSurfaces(bundle: any, target: any) {
      renderScenePBRSurfaces(gl, bundle, canvas, lineResources, target);
    }

    ensureInstancedProgram();

    var frameTimer = createSceneWebGLFrameTimer(gl);
    return {
      kind: "webgl",
      supportsRetainedGeometry: true,
      supportsWorldBakedAttributeViews: true,
      getFailureReason: function() { return scenePBRShaderFailureReason(program); },
      get supportsRigidImportedBatches() {
        return scenePBRPassReady(gl, instancedProgram) && instancedProgram.attributes.instanceMatrix >= 0;
      },
      prepareCrowdAtlas, texturePreparation: { generation: textureCache._gosxGeneration, load: (url: any, descriptor: any, role: any, colorSpace: any, retryFailed = false) => scenePBRLoadTexture(gl, url, textureCache, descriptor, role, colorSpace, retryFailed) },
      // prepareCrowdMotionShaders: call eagerly at hydration time, exactly
      // like prepareCrowdAtlas -- the color/shadow-pass draw dispatch reads
      // crowdMotionProgram directly (see drawPBRObjectList's rigidProgram
      // selection), so a page whose first crowd-motion batch reaches
      // render() before this has ever run would silently skip drawing it.
      prepareCrowdMotionShaders,
  //
      render: function(bundle: any, viewport: any, frameMeta: any) {
        var token = frameTimer.begin();
        try { return render(bundle, viewport, frameMeta); }
        finally { frameTimer.end(token); }
      },
      getFrameTiming: frameTimer.snapshot,
      pollPerformanceSample: frameTimer.sample,
      getPerformanceTimingStatus: frameTimer.timingStatus,
      suppressedPostFXAddsFXAA: function(kept: boolean) { return scenePBRSuppressedFXAA(gl, kept === true); }, screenFX: Boolean((globalThis as any).__gosx_scene3d_screen_fx_api), // whether the mesh shaders were built with its outputs
      // The chain the last frame drew from the author's effects, after the atmosphere tier and the draw path dropped what they cannot run.
      // The mount weighs it, not its own chain, to decide whether suppression takes work off the frame. Null before the first frame.
      drawnPostEffects: function() { return lastPostEffects; },
      renderSurfaces: renderSurfaces,
      dispose: function() { frameTimer.dispose(); dispose(); },
      textureReadiness: function() { return scenePBRTextureReadiness(textureCache); }, diagnostics: diagnostics, iblStatus: function() { return uniforms._gosxIBLDiagnostics || null; }, shaderPrograms: function() { const q = scenePBRCompileContext(gl); return { total: q.total, pending: q.pending.size + (oceanResources.loading ? 1 : 0), failed: q.failed }; },
      type: "webgl-pbr",
      textureVariantContext: textureVariantContext,
    };
  }
