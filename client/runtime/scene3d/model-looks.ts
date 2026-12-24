// Per-model looks of mounted Scene3D models: their own morph weights
// (scene.Model.MorphWeights) and joint scales (scene.Model.JointScales),
// gear on their joints (scene.Attachment), material values (a Selena
// material's params) and in-place changes to a mounted model
// (scene.PatchModelsCommand). The functions share the model mount's scope
// in the scene3d bundles.

  // PatchModels (command 16, scene.PatchModelsCommand) changes mounted models
  // in place: their own morph weights, joint scales, scale, visibility,
  // material values and the visibility of their attachments. The declared model list takes
  // the patch too, so a later reload keeps it. Returns the
  // reload's promise when a model must load again to keep its morph targets.
  function applyScenePatchModelsCommand(state: any, data: any) {
    const patches = data && Array.isArray(data.models) ? data.models : [];
    let reload = false;
    for (let index = 0; index < patches.length; index += 1) {
      const patch = patches[index];
      if (!sceneIsPlainObject(patch) || typeof patch.id !== "string" || !patch.id) continue;
      // Before the declaration takes the patch: a new record copies it.
      const records = sceneModelRecords(state, patch.id);
      const declared = scenePatchDeclaredModel(state, patch);
      if (!declared) continue;
      for (const record of records) {
        let repose = false;
        let inPlace = true;
        let retainedModelWeights: any = null;
        if (sceneOwns(patch, "morphWeights")) {
          const retained = scenePatchModelMorphs(record, declared.morphWeights);
          inPlace = retained || !declared.morphWeights;
          reload = !inPlace || reload;
          repose = retained;
          if (retained && declared.morphWeights != null) retainedModelWeights = declared.morphWeights;
        }
        if (sceneOwns(patch, "jointScales")) repose = scenePatchModelJoints(record, declared.jointScales) || repose;
        if (sceneOwns(patch, "attachments")) scenePatchModelAttachments(state, record, declared.attachments, retainedModelWeights);
        if (sceneIsPlainObject(patch.uniforms)) scenePatchModelUniforms(state, record, patch.uniforms);
        sceneApplyModelLivePatch(state, record, patch);
        // The mounted model shows this declaration now: the next generation
        // keeps it under the new one (sceneRefilePatchedModels).
        if (inPlace) record.declared = declared;
        // Every field first, then one pose at the record's new placement.
        if (repose) sceneReposeModel(state, record);
      }
    }
    return reload && !state._modelHydrationPromise ? sceneRehydrateModelsAfterCommand(state) : null;
  }

  // sceneModelRecords lists the mounted records of a model. A static model gets
  // one the first time something changes it.
  function sceneModelRecords(state: any, id: string): any[] {
    if (!state) return [];
    const all: any[] = Array.isArray(state._modelSkins) ? state._modelSkins : [];
    const found = all.filter(function(record: any) { return record && record.id === id && record.model; });
    if (found.length) return found;
    const declared = (state.models || []).find(function(model: any) { return model && model.id === id; });
    const objectIDs = Array.from(state.objects?.keys?.() || []).filter(function(key: any) { return String(key).startsWith(id + "/"); });
    if (!declared || !objectIDs.length) return [];
    const record = { id, model: Object.assign({}, declared), live: [] as string[], objectIDs, rootTransform: sceneModelTransformMatrix(declared),
      animation: "", animationSeq: "", poseDirty: false, staticModel: true };
    state._modelSkins = all.concat(record);
    return [record];
  }

  // A rigid instance shares its geometry and takes the pose as a matrix.
  function sceneApplyRigidModelPose(object: any, model: any, matrix: any): boolean {
    object.parentMatrix = new Float32Array(matrix);
    sceneApplyModelObjectHiddenState(object, model);
    return true;
  }

  // scenePatchDeclaredModel writes a patch into state.models and returns the
  // new declared model, or null when no model has the patch's ID.
  function scenePatchDeclaredModel(state: any, patch: any) {
    const models = state && Array.isArray(state.models) ? state.models : [];
    const at = models.findIndex(function(model: any) { return model && model.id === patch.id; });
    if (at < 0) return null;
    const next = Object.assign({}, models[at]);
    if (sceneOwns(patch, "morphWeights")) {
      next.morphWeights = sceneIsPlainObject(patch.morphWeights) ? Object.assign({}, patch.morphWeights) : null;
    }
    for (const key of ["scaleX", "scaleY", "scaleZ"]) {
      if (sceneOwns(patch, key)) next[key] = sceneNumber(patch[key], next[key]);
    }
    if (sceneOwns(patch, "jointScales")) next.jointScales = sceneIsPlainObject(patch.jointScales) ? Object.assign({}, patch.jointScales) : null;
    if (sceneOwns(patch, "visible")) next.visible = sceneBool(patch.visible, true);
    if (sceneIsPlainObject(patch.uniforms) && sceneIsPlainObject(next.materialOverride)) {
      const values = Object.assign({}, next.materialOverride.customUniforms, patch.uniforms);
      next.materialOverride = Object.assign({}, next.materialOverride, { customUniforms: values });
    }
    if (sceneIsPlainObject(patch.attachments) && Array.isArray(next.attachments)) {
      next.attachments = next.attachments.map(function(entry: any) {
        return entry && sceneOwns(patch.attachments, entry.name) ? Object.assign({}, entry, { hidden: patch.attachments[entry.name] === false }) : entry;
      });
    }
    models[at] = next;
    return next;
  }

  // scenePatchModelMorphs gives a mounted record new morph weights; the
  // next pose folds them. Returns false when the record kept no morph
  // targets (it was declared without weights) and must load again.
  function scenePatchModelMorphs(record: any, weights: any) {
    record.model.morphWeights = weights;
    return Array.isArray(record.morphTargets) && record.morphTargets.length > 0;
  }

  // The next frame poses record again; a record no clip animates poses now.
  function sceneReposeModel(state: any, record: any) {
    record.poseDirty = true;
    const animated = Array.isArray(state._modelAnimations) && state._modelAnimations.indexOf(record) >= 0;
    if (!animated) sceneApplyModelSkinPose(record, 0, false);
  }

  // A model's own joint scales (scene.Model.JointScales) as a factor per
  // node (1 for none) for the pose paths in animation.ts and
  // animation-graph.ts, or null when no node is scaled. A new table
  // replaces the old one; the graph notices the change by reference.
  function sceneModelJointScales(nodes: any, scales: any) {
    if (!sceneIsPlainObject(scales) || !Array.isArray(nodes)) return null;
    const table = new Float64Array(nodes.length).fill(1);
    let any = false;
    for (let i = 0; i < nodes.length; i += 1) {
      const name = nodes[i] && nodes[i].name;
      const f = typeof name === "string" && sceneOwns(scales, name) ? Number(scales[name]) : NaN;
      if (f > 0 && Number.isFinite(f) && f !== 1) { table[i] = f; any = true; }
    }
    return any ? table : null;
  }

  // scenePatchModelJoints gives a mounted record new joint scales. Returns
  // true when the record has a skeleton to pose again.
  function scenePatchModelJoints(record: any, scales: any) {
    record.model.jointScales = scales;
    if (!Array.isArray(record.nodes)) return false;
    record.jointScales = sceneModelJointScales(record.nodes, scales);
    return true;
  }


  // scenePatchModelAttachments shows and hides a mounted record's
  // attachments on the next frame.
  function scenePatchModelAttachments(state: any, record: any, attachments: any, modelWeights?: any) {
    record.model.attachments = attachments;
    const ids = Array.isArray(record.objectIDs) ? record.objectIDs : [];
    for (let i = 0; i < ids.length; i += 1) {
      const object = state.objects && state.objects.get ? state.objects.get(ids[i]) : null;
      if (object && object._attachment) sceneApplyModelObjectHiddenState(object, record.model);
      if (object && object._gearPieces) sceneMergeModelGear(object, attachments, modelWeights);
    }
  }

  // sceneMergeModelGear makes the body's vertices the body and every shown piece of
  // gear in the model's own material.
  // Hydration's bound gear snapshots are immutable. Keep per-host source references and revisions;
  // entry.body/tail must still identify the real glTF merge before repeated patches may skip it.
  function sceneMergeModelGear(host: any, attachments: any, modelWeights?: any) {
    const api = window.__gosx_scene3d_gltf_api;
    if (!api || typeof api.mergeGear !== "function" || !host._morphAnim) return;
    const entry = host._morphAnim;
    const gearPieces = host._gearPieces;
    const prior = host._gearMergeState;
    const list = Array.isArray(attachments) ? attachments : [];
    let unchanged = Boolean(prior && prior.entry === entry && prior.vertices === entry.vertices && prior.body === entry.body &&
      prior.tail === entry.tail && Array.isArray(entry.tail) && prior.api === api && host._gearPieces === prior.gearPieces &&
      Array.isArray(prior.sources) && Array.isArray(prior.revisions));
    let immutable = true;
    let sourceIndex = 0;
    let pieceIndex = 0;
    for (let a = 0; a < list.length; a += 1) {
      const shown = list[a] && !list[a].hidden && gearPieces && gearPieces[list[a].name];
      if (!Array.isArray(shown)) continue;
      if (unchanged && prior.sources[sourceIndex] !== shown) unchanged = false;
      sourceIndex += 1;
      for (let p = 0; p < shown.length; p += 1) {
        const piece = shown[p];
        if (!piece || piece.immutable !== true) immutable = false;
        if (unchanged && (entry.tail[pieceIndex] !== piece || prior.revisions[pieceIndex] !== piece.revision)) unchanged = false;
        pieceIndex += 1;
      }
    }
    if (unchanged && (sourceIndex !== prior.sources.length || pieceIndex !== entry.tail.length ||
      pieceIndex !== prior.revisions.length)) unchanged = false;
    if (unchanged && immutable) return;

    const pieces: any[] = [];
    for (let a = 0; a < list.length; a += 1) {
      const shown = list[a] && !list[a].hidden && gearPieces && gearPieces[list[a].name];
      if (Array.isArray(shown)) for (let p = 0; p < shown.length; p += 1) pieces.push(shown[p]);
    }
    if (host._gearStaticMorph === true && entry.skinned && modelWeights) api.mergeGear(entry, pieces, modelWeights);
    else api.mergeGear(entry, pieces);
    if (!entry.body || !Array.isArray(entry.tail) || entry.tail !== pieces) {
      host._gearMergeState = null;
      return;
    }
    const sources: any[] = [];
    const revisions: any[] = [];
    for (let a = 0; a < list.length; a += 1) {
      const shown = list[a] && !list[a].hidden && gearPieces && gearPieces[list[a].name];
      if (!Array.isArray(shown)) continue;
      sources.push(shown);
      for (let p = 0; p < shown.length; p += 1) revisions.push(shown[p] && shown[p].revision);
    }
    host._gearMergeState = { api, entry, vertices: entry.vertices, body: entry.body, tail: entry.tail, gearPieces, sources, revisions };
  }

  // True when object is an attachment its model hides.
  function sceneModelAttachmentHidden(model: any, object: any) {
    const name = object && object._attachment || model && model._attachment;
    if (!name || !model || !Array.isArray(model.attachments)) return false;
    const entry = model.attachments.find(function(attach: any) { return attach && attach.name === name; });
    return Boolean(entry && entry.hidden);
  }

  // scenePatchModelUniforms sets material uniform values (a Selena
  // material's params) on every object of a mounted record that draws with
  // the model's own material. Attachments with a material of their own keep
  // theirs. The next frame packs the new values.
  function scenePatchModelUniforms(state: any, record: any, uniforms: any) {
    const ids = Array.isArray(record.objectIDs) ? record.objectIDs : [];
    for (let i = 0; i < ids.length; i += 1) {
      const object = state.objects && state.objects.get ? state.objects.get(ids[i]) : null;
      if (!object || !object.customUniforms || typeof object.customUniforms !== "object" || object._attachmentMaterial) continue;
      object.customUniforms = Object.assign({}, object.customUniforms, uniforms);
      object._matRev = ~~object._matRev + 1;
    }
  }
