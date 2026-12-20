"use strict";
// Skinned-rig first use and upload: the skin input packer, the bone-matrix change flag, and the
// per-frame budget for rigs drawn for the first time.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");

function loadSection(start: string, end: string, globals: any = {}): any {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
  const source = readSceneRendererBackendSrc("webgpu");
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  const code = ts.transpileModule(source.slice(first, last), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({ ...globals });
  vm.runInContext(code, context);
  return context;
}

test("drawPBRObjects reuses actual frame and material groups across pipeline changes", () => {
  const frameGroup = { name: "frame" }, leanFrameGroup = { name: "lean-frame" };
  const sharedMaterialGroup = { name: "shared-material" }, changedMaterialGroup = { name: "changed-material" };
  const api = loadSection("function wgpuBindPBRSurface(", "function instancedMeshTransformData(", {
    sceneNumber: (value: any, fallback: any) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    sceneOverlayDepthState: (_obj: any, value: any) => value,
    sceneTransmissionDepthWrite: (_obj: any, _mat: any, value: any) => value,
    webGPUObjectIsSkinned: (obj: any) => !!obj.skinned,
    webGPUObjectComputedMorphDrawRecord: () => null,
    sceneWebGPUObjectReflected: (obj: any) => !!obj.reflected,
    getObjectSelenaPipeline: () => null,
    sceneWebGPUPipelineKind: (reflected: any, kind: any) => `${reflected}:${kind}`,
    sceneDetailVariantKey: (kind: any) => `${kind}:detail`,
    pbrVariant: (_state: any, _resources: any, _device: any, material: any) => material?.surface || (material?.lean ? "lean" : true),
    wgpuObjectIsDoubleSided: (_obj: any, material: any) => !!material?.doubleSided,
    wgpuRequirePipeline: (pipeline: any) => pipeline,
    getPBRPipeline: (_state: any, _device: any, _blend: any, _depth: any, winding: any, variant: any, _uv: any, doubleSided: any) => ({ winding, variant, doubleSided }),
    wgpuPBRUsesLean: (_state: any, variant: any) => variant === "lean",
    webGPUFrameMaterialGroup: (_state: any, _index: any, material: any) => material.group,
    sceneWebGPUSelenaSurfaceGroup: (_device: any, _resources: any, _material: any, surface: any) => surface.group,
    sceneWebGPUUploadDetail: (_device: any, _resources: any, material: any) => material.detailGroup,
    webGPUBindElioSkinnedBuffers: () => true,
    webGPUBindRetainedMeshIndexBuffer: () => 0,
    sceneWebGPUSelenaPipelineSuffix: () => "",
    window: { __gosx_scene3d_asset_ext: { uv1: { gpuWanted: () => "" } } },
  });
  const makePass = () => ({
    bindings: [] as any[], pipelines: [] as any[], draws: 0,
    setBindGroup(index: number, group: any, offsets?: any) { this.bindings.push({ index, group, offsets }); },
    setPipeline(pipeline: any) { this.pipelines.push(pipeline); },
    setVertexBuffer() {}, draw() { this.draws++; }, drawIndexed() { this.draws++; },
  });
  const run = (pass: any, objectList: any[], materials: any[], leanFrame: any = leanFrameGroup) => {
    const state: any = {
      pipeState: { wboitActive: false, _nrP: true },
      uniformState: { materialFrame: {}, _lfg: leanFrame },
      gpuRes: {}, meshState: {}, modelDynamicOffsets: [0],
      selenaState: {},
    };
    api.drawPBRObjects(state, {}, pass, objectList, null, materials, frameGroup, "opaque", true, {}, {}, null);
  };
  const firstPair = [
    { id: "skin-a", skinned: true, materialIndex: 0, vertexCount: 3, vertexOffset: 0 },
    { id: "skin-b", skinned: true, reflected: true, materialIndex: 1, vertexCount: 3, vertexOffset: 0 },
  ];
  const materials = [
    { group: sharedMaterialGroup },
    { group: sharedMaterialGroup, doubleSided: true },
    { group: changedMaterialGroup, lean: true },
  ];
  const pass = makePass();
  run(pass, firstPair, materials);
  assert.equal(pass.bindings.filter((binding: any) => binding.index === 0 && binding.group === frameGroup).length, 1);
  assert.equal(pass.bindings.filter((binding: any) => binding.index === 1 && binding.group === sharedMaterialGroup).length, 1);

  run(pass, [{ id: "skin-c", skinned: true, materialIndex: 2, vertexCount: 3, vertexOffset: 0 }], materials);
  assert.equal(pass.bindings.filter((binding: any) => binding.index === 0 && binding.group === leanFrameGroup).length, 1);
  assert.equal(pass.bindings.filter((binding: any) => binding.index === 1 && binding.group === changedMaterialGroup).length, 1);

  const freshPass = makePass();
  run(freshPass, firstPair, materials);
  assert.equal(freshPass.bindings.filter((binding: any) => binding.index === 0 && binding.group === frameGroup).length, 1);
  assert.equal(freshPass.bindings.filter((binding: any) => binding.index === 1 && binding.group === sharedMaterialGroup).length, 1);
  {
    const groupA = { name: "surface-a" }, groupB = { name: "surface-b" };
    const surfaceA = { key: "same-kind", groupLayout: {}, group: groupA };
    const surfaceB = { key: "same-kind", groupLayout: {}, group: groupB };
    const materialA = { group: {}, surface: surfaceA };
    const materialB = { group: {}, surface: surfaceB };
    const object = (id: string, materialIndex: number) => ({ id, skinned: true, materialIndex, vertexCount: 3, vertexOffset: 0 });
    const surfacePass = makePass();
    run(surfacePass, [object("surface-a1", 0), object("surface-a2", 0), object("surface-b", 1)], [materialA, materialB]);
    assert.deepEqual(surfacePass.bindings.filter((binding: any) => binding.index === 2).map((binding: any) => binding.group), [groupA, groupB]);
    assert.equal(surfacePass.pipelines.length, 1, "group identity changes do not imply a pipeline-kind change");

    const detailGroup = { name: "detail" };
    const detailMaterial = { group: {}, detail: true, detailGroup };
    const clobberPass = makePass();
    run(clobberPass, [object("surface-before-detail", 1), object("detail", 0), object("surface-after-detail", 1)], [detailMaterial, materialA]);
    assert.deepEqual(clobberPass.bindings.filter((binding: any) => binding.index === 2).map((binding: any) => binding.group), [groupA, detailGroup, groupA]);

    const nextPass = makePass();
    run(nextPass, [object("next-pass", 0)], [materialA]);
    assert.deepEqual(nextPass.bindings.filter((binding: any) => binding.index === 2).map((binding: any) => binding.group), [groupA]);
  }
});

test("shared skinned shadow caster restores the base after a retained caster", () => {
  const calls: any[] = [];
  const api = loadSection("function drawSharedBufferShadowCaster(", "function drawPBRObjects(", {
    webGPUObjectIsSkinned: (obj: any) => !!obj.skinned,
    webGPUObjectComputedMorphDrawRecord: () => null,
    wgpuRequirePipeline: (pipeline: any) => pipeline,
    webGPUBindRetainedMeshIndexBuffer: () => 0,
    sceneWebGPUObjectReflected: () => false,
    sceneWebGPUPipelineKind: (_reflected: any, kind: any) => kind,
    getShadowPipeline: () => "retained-shadow-pipeline",
    webGPUBindRetainedMeshAttribute: () => true,
    wgpuShadowArenaSet: (_state: any, offset: any, matrix: any) => {
      calls.push(["arena", offset, matrix]);
    },
  });
  const pass: any = {
    setPipeline: (pipeline: any) => calls.push(["pipeline", pipeline]),
    setBindGroup: (index: any, group: any, offsets: any) => calls.push(["bind", index, group, offsets]),
    setVertexBuffer: (...args: any[]) => calls.push(["vertex", ...args]),
    draw: (...args: any[]) => calls.push(["draw", ...args]),
    drawIndexed: (...args: any[]) => calls.push(["drawIndexed", ...args]),
  };
  const shadowState: any = { atBase: true, pipeline: null };
  const drawState: any = { meshState: {}, pipeState: {}, shadowFrameBufferStride: 256 };
  const baseGroup = { name: "shadow" };
  const retained = { vertexCount: 3, positions: {}, materialIndex: 0 };
  assert.equal(api.drawRetainedShadowCaster(drawState, {}, pass, shadowState, [], retained, {
    casterMat: null, matrixSlot: 2, shadowBG: baseGroup,
  }), true);
  assert.equal(shadowState.atBase, false);
  assert.ok(calls.some((call: any[]) => call[0] === "bind" && call[1] === 0 && call[3][0] === 512));

  const shared = { skinned: true, _gosxWGPUElioSkinOutputBuffer: { name: "skin-buffer" }, vertexCount: 3 };
  assert.equal(api.drawSharedBufferShadowCaster(drawState, {}, pass, baseGroup, 0, "shared-shadow-pipeline", shadowState, shared), 1);
  assert.equal(shadowState.atBase, true);
  assert.ok(calls.some((call: any[]) => call[0] === "bind" && call[1] === 0 && call[3][0] === 0));
  assert.equal(api.drawSharedBufferShadowCaster(drawState, {}, pass, baseGroup, 0, "shared-shadow-pipeline", shadowState, shared), 1);
  assert.deepEqual(calls.filter((call: any[]) => call[0] === "bind" && call[1] === 0).map((call: any[]) => call[3][0]), [512, 0]);
});

test("retained skinned direct entries survive the grace window and retire on invalidation", () => {
  const api = loadSection("function webGPURetireRetainedMeshAttribute(", "function webGPURetainedMeshBufferStats(");
  const makeEntry = (id: string, options: any = {}) => {
    const vertices: any = { immutable: options.immutable !== false, revision: options.vertexRevision ?? id };
    if (options.dynamic === true) vertices.dynamic = true;
    const skinBuffer: any = { destroyed: false };
    if (options.skin !== false) {
      const inputs = new Array(8);
      inputs[7] = options.inputRevision === undefined ? vertices.revision : options.inputRevision;
      vertices._gosxWGPUElioSkinVertexData = { buffer: skinBuffer, inputs };
    }
    const makeBuffer = () => ({ destroyed: false, destroy() { this.destroyed = true; } });
    const uvs = makeBuffer(), indices = makeBuffer();
    const entry: any = {
      revision: options.entryRevision,
      lastSeenEpoch: 0,
      attributes: {
        uvs: { buffer: uvs, byteLength: 4 },
        indices: { buffer: indices, byteLength: 8 },
      },
    };
    return { vertices, entry, skinBuffer, uvs, indices };
  };
  const makeState = (meshes: any[]) => {
    const retainedMeshAttributeCache = new Map();
    const pointsEntryGPUBuffers = new Set();
    let liveBytes = 0;
    for (const mesh of meshes) {
      retainedMeshAttributeCache.set(mesh.vertices, mesh.entry);
      pointsEntryGPUBuffers.add(mesh.uvs);
      pointsEntryGPUBuffers.add(mesh.indices);
      if (mesh.vertices._gosxWGPUElioSkinVertexData) pointsEntryGPUBuffers.add(mesh.skinBuffer);
      liveBytes += 12;
    }
    return {
      retainedMeshAttributeEpoch: 0,
      retainedMeshAttributeCache,
      pointsEntryGPUBuffers,
      retainedMeshBufferStats: { liveBytes, retirements: 0, rebuilds: 0, revisionInvalidations: 0 },
    };
  };

  const expiring = makeEntry("expiring"), rebound = makeEntry("rebound");
  const meshState = makeState([expiring, rebound]);
  const initialStats = { ...meshState.retainedMeshBufferStats };
  for (let age = 0; age < 480; age += 1) {
    api.webGPUBeginRetainedMeshFrame(meshState, { meshObjects: [] });
    api.webGPUSweepRetainedMeshBuffers(meshState);
  }
  assert.equal(meshState.retainedMeshAttributeEpoch, 480);
  assert.equal(expiring.entry.lastSeenEpoch, 0);
  assert.equal(rebound.entry.lastSeenEpoch, 0);
  assert.equal(meshState.retainedMeshAttributeCache.get(expiring.vertices), expiring.entry);
  assert.equal(meshState.retainedMeshAttributeCache.get(rebound.vertices), rebound.entry);
  assert.equal(expiring.uvs.destroyed, false);
  assert.equal(expiring.indices.destroyed, false);
  assert.deepEqual(meshState.retainedMeshBufferStats, initialStats);

  api.webGPUBeginRetainedMeshFrame(meshState, { meshObjects: [{ vertices: rebound.vertices, directVertices: true }] });
  api.webGPUSweepRetainedMeshBuffers(meshState);
  assert.equal(meshState.retainedMeshAttributeCache.get(rebound.vertices), rebound.entry);
  assert.equal(rebound.entry.lastSeenEpoch, 481);
  assert.equal(rebound.uvs.destroyed, false);
  assert.equal(rebound.indices.destroyed, false);
  assert.equal(meshState.pointsEntryGPUBuffers.has(rebound.uvs), true);
  assert.equal(meshState.pointsEntryGPUBuffers.has(rebound.indices), true);
  assert.equal(meshState.retainedMeshAttributeCache.has(expiring.vertices), false);
  assert.equal(expiring.uvs.destroyed, true);
  assert.equal(expiring.indices.destroyed, true);
  assert.equal(meshState.retainedMeshBufferStats.liveBytes, 12);
  assert.equal(meshState.retainedMeshBufferStats.retirements, 2);

  const staleRevision = makeEntry("revision", { entryRevision: "old-revision" });
  const untrackedSkin = makeEntry("untracked");
  const rigid = makeEntry("rigid", { skin: false });
  const mutable = makeEntry("mutable", { immutable: false });
  const invalidState = makeState([staleRevision, untrackedSkin, rigid, mutable]);
  invalidState.pointsEntryGPUBuffers.delete(untrackedSkin.skinBuffer);
  api.webGPUBeginRetainedMeshFrame(invalidState, { meshObjects: [] });
  api.webGPUSweepRetainedMeshBuffers(invalidState);
  for (const mesh of [staleRevision, untrackedSkin, rigid, mutable]) {
    assert.equal(invalidState.retainedMeshAttributeCache.has(mesh.vertices), false);
    assert.equal(mesh.uvs.destroyed, true);
    assert.equal(mesh.indices.destroyed, true);
    assert.equal(invalidState.pointsEntryGPUBuffers.has(mesh.uvs), false);
    assert.equal(invalidState.pointsEntryGPUBuffers.has(mesh.indices), false);
  }
  assert.equal(invalidState.retainedMeshBufferStats.liveBytes, 0);
  assert.equal(invalidState.retainedMeshBufferStats.retirements, 8);

  const numericMatch = makeEntry("numeric-match", { vertexRevision: 4, entryRevision: 4 });
  const staleInputs = makeEntry("stale-inputs", { vertexRevision: 4, entryRevision: 4, inputRevision: 3 });
  const staleNumericRevision = makeEntry("stale-numeric-revision", { vertexRevision: 4, entryRevision: 3 });
  const explicitlyDynamic = makeEntry("dynamic", { vertexRevision: 4, entryRevision: 4, dynamic: true });
  const cameraState = makeState([numericMatch, staleInputs, staleNumericRevision, explicitlyDynamic]);
  assert.equal(numericMatch.vertices._gosxWGPUElioSkinVertexData.inputs[7], 4);
  for (let age = 0; age < 480; age += 1) {
    api.webGPUBeginRetainedMeshFrame(cameraState, { meshObjects: [] });
    api.webGPUSweepRetainedMeshBuffers(cameraState);
  }
  api.webGPUBeginRetainedMeshFrame(cameraState, {
    meshObjects: [{ vertices: numericMatch.vertices, directVertices: true }],
  });
  api.webGPUSweepRetainedMeshBuffers(cameraState);
  assert.equal(cameraState.retainedMeshAttributeCache.get(numericMatch.vertices), numericMatch.entry);
  assert.equal(numericMatch.entry.lastSeenEpoch, 481);
  for (const mesh of [staleInputs, staleNumericRevision, explicitlyDynamic]) {
    assert.equal(cameraState.retainedMeshAttributeCache.has(mesh.vertices), false);
    assert.equal(mesh.uvs.destroyed, true);
    assert.equal(mesh.indices.destroyed, true);
  }
});

test("retained skinned entries obey per-sweep count and byte caps with exact resource accounting", () => {
  const api = loadSection("function webGPURetireRetainedMeshAttribute(", "function webGPURetainedMeshBufferStats(");
  const makeMesh = (id: string, byteLength: number) => {
    const vertices: any = { immutable: true, revision: id };
    const inputs = new Array(8);
    inputs[7] = vertices.revision;
    const skinBuffer: any = { destroyed: false };
    vertices._gosxWGPUElioSkinVertexData = { buffer: skinBuffer, inputs };
    const makeBuffer = () => ({ destroyed: false, destroy() { this.destroyed = true; } });
    const uvs = makeBuffer(), indices = makeBuffer();
    const entry = {
      revision: undefined,
      lastSeenEpoch: 0,
      attributes: {
        uvs: { buffer: uvs, byteLength: Math.floor(byteLength / 2) },
        indices: { buffer: indices, byteLength: byteLength - Math.floor(byteLength / 2) },
      },
    };
    return { vertices, entry, skinBuffer, uvs, indices, byteLength };
  };
  const makeState = (meshes: any[]) => {
    const retainedMeshAttributeCache = new Map();
    const pointsEntryGPUBuffers = new Set();
    for (const mesh of meshes) {
      retainedMeshAttributeCache.set(mesh.vertices, mesh.entry);
      pointsEntryGPUBuffers.add(mesh.skinBuffer);
      pointsEntryGPUBuffers.add(mesh.uvs);
      pointsEntryGPUBuffers.add(mesh.indices);
    }
    return {
      retainedMeshAttributeEpoch: 0,
      retainedMeshAttributeCache,
      pointsEntryGPUBuffers,
      retainedMeshBufferStats: {
        liveBytes: meshes.reduce((total, mesh) => total + mesh.byteLength, 0),
        retirements: 0,
        rebuilds: 0,
        revisionInvalidations: 0,
      },
    };
  };

  const many = Array.from({ length: 82 }, (_, index) => makeMesh(`many-${index}`, 8));
  const manyState = makeState(many);
  api.webGPUBeginRetainedMeshFrame(manyState, { meshObjects: [] });
  api.webGPUSweepRetainedMeshBuffers(manyState);
  assert.equal(manyState.retainedMeshAttributeCache.size, 80);
  assert.equal(manyState.retainedMeshBufferStats.liveBytes, 80 * 8);
  assert.equal(manyState.retainedMeshBufferStats.retirements, 4);
  assert.equal(many.filter((mesh) => !manyState.retainedMeshAttributeCache.has(mesh.vertices)).length, 2);
  for (const mesh of many) {
    const retained = manyState.retainedMeshAttributeCache.has(mesh.vertices);
    assert.equal(mesh.uvs.destroyed, !retained);
    assert.equal(mesh.indices.destroyed, !retained);
    assert.equal(manyState.pointsEntryGPUBuffers.has(mesh.uvs), retained);
    assert.equal(manyState.pointsEntryGPUBuffers.has(mesh.indices), retained);
  }

  const eightMiB = 8 * 1024 * 1024;
  const orderedLarge = [
    makeMesh("ordered-old", eightMiB),
    makeMesh("ordered-new", eightMiB),
    makeMesh("ordered-middle", eightMiB),
  ];
  const orderedLargeState = makeState(orderedLarge);
  orderedLarge[0].entry.lastSeenEpoch = 1;
  orderedLarge[1].entry.lastSeenEpoch = 3;
  orderedLarge[2].entry.lastSeenEpoch = 2;
  orderedLargeState.retainedMeshAttributeEpoch = 4;
  api.webGPUBeginRetainedMeshFrame(orderedLargeState, { meshObjects: [] });
  api.webGPUSweepRetainedMeshBuffers(orderedLargeState);
  assert.equal(orderedLargeState.retainedMeshAttributeCache.size, 2);
  assert.equal(orderedLargeState.retainedMeshBufferStats.liveBytes, 16 * 1024 * 1024);
  assert.equal(orderedLargeState.retainedMeshBufferStats.retirements, 2);
  assert.equal(orderedLargeState.retainedMeshAttributeCache.has(orderedLarge[0].vertices), false);
  assert.equal(orderedLargeState.retainedMeshAttributeCache.has(orderedLarge[1].vertices), true);
  assert.equal(orderedLargeState.retainedMeshAttributeCache.has(orderedLarge[2].vertices), true);
  for (const mesh of orderedLarge) {
    const retained = orderedLargeState.retainedMeshAttributeCache.has(mesh.vertices);
    assert.equal(mesh.uvs.destroyed, !retained);
    assert.equal(mesh.indices.destroyed, !retained);
    assert.equal(orderedLargeState.pointsEntryGPUBuffers.has(mesh.uvs), retained);
    assert.equal(orderedLargeState.pointsEntryGPUBuffers.has(mesh.indices), retained);
  }

  const slotPressure = [
    makeMesh("slot-pressure-old", 220 * 1024),
    ...Array.from({ length: 80 }, (_, index) => makeMesh(`slot-pressure-new-${index}`, 1024)),
  ];
  const slotPressureState = makeState(slotPressure);
  assert.equal(slotPressureState.retainedMeshBufferStats.liveBytes, 300 * 1024);
  slotPressure[0].entry.lastSeenEpoch = 1;
  for (let index = 1; index < slotPressure.length; index++) {
    slotPressure[index].entry.lastSeenEpoch = 2;
  }
  slotPressureState.retainedMeshAttributeEpoch = 4;
  api.webGPUBeginRetainedMeshFrame(slotPressureState, { meshObjects: [] });
  api.webGPUSweepRetainedMeshBuffers(slotPressureState);
  assert.equal(slotPressureState.retainedMeshAttributeCache.size, 80);
  assert.equal(slotPressureState.retainedMeshBufferStats.liveBytes, 299 * 1024);
  assert.equal(slotPressureState.retainedMeshBufferStats.retirements, 2);
  assert.equal(slotPressureState.retainedMeshAttributeCache.has(slotPressure[0].vertices), true);
  assert.equal(slotPressureState.retainedMeshAttributeCache.has(slotPressure[80].vertices), false);
  for (const mesh of slotPressure) {
    const retained = slotPressureState.retainedMeshAttributeCache.has(mesh.vertices);
    assert.equal(mesh.uvs.destroyed, !retained);
    assert.equal(mesh.indices.destroyed, !retained);
    assert.equal(slotPressureState.pointsEntryGPUBuffers.has(mesh.uvs), retained);
    assert.equal(slotPressureState.pointsEntryGPUBuffers.has(mesh.indices), retained);
  }

  const bytePressure = [
    makeMesh("byte-pressure-stale", 12 * 1024 * 1024),
    makeMesh("byte-pressure-recent", 5 * 1024 * 1024),
    makeMesh("byte-pressure-middle", 5 * 1024 * 1024),
  ];
  const bytePressureState = makeState(bytePressure);
  assert.equal(bytePressureState.retainedMeshBufferStats.liveBytes, 22 * 1024 * 1024);
  bytePressure[0].entry.lastSeenEpoch = 1;
  bytePressure[1].entry.lastSeenEpoch = 3;
  bytePressure[2].entry.lastSeenEpoch = 2;
  bytePressureState.retainedMeshAttributeEpoch = 4;
  api.webGPUBeginRetainedMeshFrame(bytePressureState, { meshObjects: [] });
  api.webGPUSweepRetainedMeshBuffers(bytePressureState);
  assert.equal(bytePressureState.retainedMeshAttributeCache.size, 2);
  assert.equal(bytePressureState.retainedMeshBufferStats.liveBytes, 10 * 1024 * 1024);
  assert.equal(bytePressureState.retainedMeshBufferStats.retirements, 2);
  assert.equal(bytePressureState.retainedMeshAttributeCache.has(bytePressure[0].vertices), false);
  assert.equal(bytePressureState.retainedMeshAttributeCache.has(bytePressure[1].vertices), true);
  assert.equal(bytePressureState.retainedMeshAttributeCache.has(bytePressure[2].vertices), true);
  for (const mesh of bytePressure) {
    const retained = bytePressureState.retainedMeshAttributeCache.has(mesh.vertices);
    assert.equal(mesh.uvs.destroyed, !retained);
    assert.equal(mesh.indices.destroyed, !retained);
    assert.equal(bytePressureState.pointsEntryGPUBuffers.has(mesh.uvs), retained);
    assert.equal(bytePressureState.pointsEntryGPUBuffers.has(mesh.indices), retained);
  }

  const orderedMany = Array.from({ length: 81 }, (_, index) => makeMesh(`ordered-many-${index}`, 8));
  const orderedManyState = makeState(orderedMany);
  for (let index = 1; index < orderedMany.length - 1; index++) {
    orderedMany[index].entry.lastSeenEpoch = 2;
  }
  orderedMany[0].entry.lastSeenEpoch = 1;
  orderedMany[orderedMany.length - 1].entry.lastSeenEpoch = 3;
  orderedManyState.retainedMeshAttributeEpoch = 4;
  api.webGPUBeginRetainedMeshFrame(orderedManyState, { meshObjects: [] });
  api.webGPUSweepRetainedMeshBuffers(orderedManyState);
  assert.equal(orderedManyState.retainedMeshAttributeCache.size, 80);
  assert.equal(orderedManyState.retainedMeshBufferStats.liveBytes, 80 * 8);
  assert.equal(orderedManyState.retainedMeshBufferStats.retirements, 2);
  assert.equal(orderedManyState.retainedMeshAttributeCache.has(orderedMany[0].vertices), false);
  assert.equal(orderedManyState.retainedMeshAttributeCache.has(orderedMany[orderedMany.length - 1].vertices), true);
  assert.equal(orderedMany[0].uvs.destroyed, true);
  assert.equal(orderedMany[0].indices.destroyed, true);
  assert.equal(orderedMany[orderedMany.length - 1].uvs.destroyed, false);
  assert.equal(orderedMany[orderedMany.length - 1].indices.destroyed, false);

  const large = Array.from({ length: 3 }, (_, index) => makeMesh(`large-${index}`, eightMiB));
  const largeState = makeState(large);
  api.webGPUBeginRetainedMeshFrame(largeState, { meshObjects: [] });
  api.webGPUSweepRetainedMeshBuffers(largeState);
  assert.equal(largeState.retainedMeshAttributeCache.size, 2);
  assert.equal(largeState.retainedMeshBufferStats.liveBytes, 16 * 1024 * 1024);
  assert.equal(largeState.retainedMeshBufferStats.retirements, 2);
  assert.equal(large.filter((mesh) => !largeState.retainedMeshAttributeCache.has(mesh.vertices)).length, 1);
  for (const mesh of large) {
    const retained = largeState.retainedMeshAttributeCache.has(mesh.vertices);
    assert.equal(mesh.uvs.destroyed, !retained);
    assert.equal(mesh.indices.destroyed, !retained);
    assert.equal(largeState.pointsEntryGPUBuffers.has(mesh.uvs), retained);
    assert.equal(largeState.pointsEntryGPUBuffers.has(mesh.indices), retained);
  }
});

test("skinned mesh dispatches are deduplicated until submission and track changed inputs", () => {
  const record: any = { bindGroup: {}, count: 1, paddedCount: 1, workgroups: 1 };
  const obj: any = {
    skin: { _gosxElioPoseRevision: 1 },
    vertices: { _gosxWGPUElioSkinVertexData: {} },
  };
  const meshState: any = {};
  const encoder = {
    beginComputePass: () => ({
      setPipeline: () => {},
      setBindGroup: () => {},
      dispatchWorkgroups: () => {},
      end: () => {},
    }),
  };
  const context = loadSection("function updateElioSkinnedMeshes(", "function webGPUComputedMorphData(", {
    webGPUObjectIsSkinned: () => true,
    webGPUElioSkinRecord: () => record,
    wgpuRequirePipeline: (value: any) => value,
  });

  const dispatch = () => context.updateElioSkinnedMeshes(meshState, {}, { meshObjects: [obj] }, encoder).elioSkinningDispatches;
  assert.equal(dispatch(), 1);
  assert.equal(dispatch(), 1);

  const pending = meshState.elioPending;
  assert.equal(pending[0], record);
  record.submittedGroup = pending[1];
  record.submittedPose = pending[2];
  record.submittedVertices = pending[3];

  assert.equal(dispatch(), 0);

  const acceptPending = () => {
    const entry = meshState.elioPending;
    assert.equal(entry[0], record);
    record.submittedGroup = entry[1];
    record.submittedPose = entry[2];
    record.submittedVertices = entry[3];
  };

  obj.vertices._gosxWGPUElioSkinVertexData = {};
  assert.equal(dispatch(), 1);
  acceptPending();

  record.bindGroup = {};
  assert.equal(dispatch(), 1);
  acceptPending();

  obj.skin._gosxElioPoseRevision++;
  assert.equal(dispatch(), 1);
});

test("webGPUObjectIsSkinned reflects skin and attribute changes within one serial", () => {
  const api = loadSection("  function webGPUObjectVertexCount(", "  function wgpuWriteDirtyRuns(", {
    sceneNumber: (value: any, fallback: any) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    webGPUReflectSerial: 1,
  });
  const vertexData = { count: 3, positions: new Float32Array(9), joints: new Float32Array(12), weights: new Float32Array(12) };
  const object: any = { vertexCount: 3, vertices: vertexData };
  const originalKeys = Reflect.ownKeys(object);
  assert.equal(api.webGPUObjectIsSkinned(object), false, "a static mesh without a skin is not skinned");
  assert.deepEqual(Reflect.ownKeys(object), originalKeys, "the first static check adds no private own properties");
  const skin: { jointMatrices?: Float32Array } = { jointMatrices: new Float32Array(16) };
  const jointMatrices = skin.jointMatrices;
  object.skin = skin;
  assert.equal(api.webGPUObjectIsSkinned(object), true, "adding a valid skin is observed in the same serial");
  const stampedKeys = Object.keys(object).filter((key) => key.startsWith("_gosx"));
  delete object.skin;
  assert.equal(api.webGPUObjectIsSkinned(object), false, "removing the skin invalidates the cached positive answer");
  const assertDetached = () => {
    assert.equal(object._gosxWGPUSkinnedVertices, null);
    assert.equal(object._gosxWGPUSkinnedSkin, null);
    assert.equal(object._gosxWGPUSkinnedJoints, null);
    assert.deepEqual(Object.keys(object).filter((key) => key.startsWith("_gosx")), stampedKeys);
  };
  assertDetached();
  object.skin = skin;
  object.vertices.positions = new Float32Array(9);
  object.vertices.joints = new Float32Array(12);
  object.vertices.weights = new Float32Array(12);
  assert.equal(api.webGPUObjectIsSkinned(object), true, "restoring skin and replacing attributes is observed in the same serial");
  object.vertices = { ...object.vertices, weights: null };
  assert.equal(api.webGPUObjectIsSkinned(object), false, "invalid weights invalidate the cached positive answer");
  delete object.skin;
  assert.equal(api.webGPUObjectIsSkinned(object), false, "detaching the skin after invalid weights remains negative");
  object.vertices.weights = new Float32Array(12);
  object.skin = skin;
  assert.equal(api.webGPUObjectIsSkinned(object), true, "repairing weights and reattaching the same skin restores the positive answer in the same serial");
  api.webGPUReflectSerial++;
  delete skin.jointMatrices;
  assert.equal(api.webGPUObjectIsSkinned(object), false, "a later serial without joint matrices is negative");
  assertDetached();
  skin.jointMatrices = jointMatrices;
  assert.equal(api.webGPUObjectIsSkinned(object), true, "the original skin and joint data remain restorable after the serial change");
});

test("the skin input packer matches the byte layout of the per-field DataView packer it replaced", () => {
  const sceneNumber = (value: any, fallback: any) => { const number = Number(value); return Number.isFinite(number) ? number : fallback; };
  // The earlier packer, kept as the reference: one DataView write per field.
  function reference(src: any, count: number, paddedCount: number, jointCount: number) {
    const [positions, joints, weights, normals, tangents] = src, stride = 72, bytes = new Uint8Array(paddedCount * stride), view = new DataView(bytes.buffer), maxJoint = Math.max(0, jointCount - 1), sn = sceneNumber;
    for (let i = 0; i < paddedCount; i++) {
      const off = i * stride, f = (o: number, v: any, d = 0) => view.setFloat32(off + o, sn(v, d), true);
      if (i >= count) { view.setFloat32(off + 12, 1, true); continue; }
      const p = i * 3, q = i * 4, w0 = Math.max(0, sn(weights[q], 0)), w1 = Math.max(0, sn(weights[q + 1], 0)), w2 = Math.max(0, sn(weights[q + 2], 0)), w3 = Math.max(0, sn(weights[q + 3], 0));
      const sum = w0 + w1 + w2 + w3, ws = sum <= 1e-6 ? [1, 0, 0, 0] : [w0 / sum, w1 / sum, w2 / sum, w3 / sum];
      for (let k = 0; k < 3; k++) { f(k * 4, positions[p + k]); f(44 + k * 4, normals[p + k]); }
      for (let k = 0; k < 4; k++) {
        f(12 + k * 4, ws[k]);
        view.setUint32(off + 28 + k * 4, Math.min(maxJoint, Math.max(0, Math.floor(sn(joints[q + k], 0)))), true);
        f(56 + k * 4, tangents[q + k], k === 0 || k === 3 ? 1 : 0);
      }
    }
    return bytes;
  }
  const api = loadSection("  function wgpuPackElioSkinVertices", "  function sceneWebGPUCanvasAlphaMode", { sceneNumber });
  let seed = 12345;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const count = 37, padded = 64;
  const fill = (n: number) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = rand() * 4 - 2; return a; };
  const positions = fill(count * 3), normals = fill(count * 3), tangents = fill(count * 4), weights = fill(count * 4), joints = fill(count * 4).map((v: number) => Math.floor((v + 2) * 3));
  // Edge cases: zero weights, negative weights, NaN and infinite values, joints past the last joint, plain arrays with strings.
  weights.set([0, 0, 0, 0], 0); weights.set([-1, -2, 0, 0], 4); weights.set([NaN, 1, Infinity, 2], 8);
  positions[3] = NaN; normals[4] = -Infinity; tangents[0] = NaN; tangents[3] = NaN; tangents[5] = Infinity; joints[0] = 99; joints[1] = -3; joints[2] = NaN; joints[3] = 2.9;
  const arrays = [positions, joints, weights, normals, tangents];
  const reusableState: any = {};
  const initial = api.wgpuPackElioSkinVertices(arrays, 2, 3, 5, reusableState);
  assert.equal(initial.byteLength, 3 * 72, "the returned view is exactly the requested byte length");
  assert.deepEqual(Array.from(initial), Array.from(reference(arrays, 2, 3, 5)));
  const packed = api.wgpuPackElioSkinVertices(arrays, count, padded, 5, reusableState);
  assert.equal(packed.byteLength, padded * 72, "a larger request still returns an exact-length view");
  assert.ok(packed.byteOffset + packed.byteLength <= packed.buffer.byteLength, "the view never extends beyond its backing buffer");
  assert.deepEqual(Array.from(packed), Array.from(reference(arrays, count, padded, 5)));
  const reusableBuffer = packed.buffer;
  new Uint8Array(reusableBuffer).fill(0xa5);
  const fewerLive = api.wgpuPackElioSkinVertices(arrays, 2, padded, 5, reusableState);
  assert.equal(fewerLive.buffer, reusableBuffer, "a reusable allocation serves a smaller live count");
  assert.equal(fewerLive.byteLength, padded * 72);
  assert.deepEqual(Array.from(fewerLive), Array.from(reference(arrays, 2, padded, 5)), "padding is clean after poisoning and repacking fewer live vertices");
  new Uint8Array(reusableBuffer).fill(0xa5);
  const fewerPadded = api.wgpuPackElioSkinVertices(arrays, 1, 3, 5, reusableState);
  assert.equal(fewerPadded.buffer, reusableBuffer, "a reusable allocation serves a smaller padded count");
  assert.equal(fewerPadded.byteLength, 3 * 72);
  assert.deepEqual(Array.from(fewerPadded), Array.from(reference(arrays, 1, 3, 5)), "the smaller padded output matches the reference after poisoning");
  const isolatedState: any = {};
  const isolated = api.wgpuPackElioSkinVertices(arrays, 2, 3, 5, isolatedState);
  assert.notEqual(isolated.buffer, initial.buffer, "separate states do not share reusable storage");
  assert.deepEqual(Array.from(isolated), Array.from(reference(arrays, 2, 3, 5)));

  assert.deepEqual(Array.from(api.wgpuPackElioSkinVertices(arrays, count, padded, 5)), Array.from(reference(arrays, count, padded, 5)));
  const plain = arrays.map((a: any) => Array.from(a, (v: number, i: number) => (i % 7 === 0 ? String(v) : v)));
  assert.deepEqual(Array.from(api.wgpuPackElioSkinVertices(plain, count, padded, 5)), Array.from(reference(plain, count, padded, 5)));
  assert.deepEqual(Array.from(api.wgpuPackElioSkinVertices(arrays, count, padded, 0)), Array.from(reference(arrays, count, padded, 0)));
  const uncachedA = api.wgpuPackElioSkinVertices(arrays, 2, 3, 5);
  const uncachedB = api.wgpuPackElioSkinVertices(arrays, 2, 3, 5);
  assert.notEqual(uncachedA.buffer, uncachedB.buffer, "calls without a state do not reuse storage");

  const oversizedState: any = {};
  const oversized = api.wgpuPackElioSkinVertices(arrays, 0, 116509, 5, oversizedState);
  assert.equal(oversized.byteLength, 116509 * 72);
  const afterOversized = api.wgpuPackElioSkinVertices(arrays, 0, 1, 5, oversizedState);
  assert.notEqual(afterOversized.buffer, oversized.buffer, "an allocation over 8 MiB is not retained for the next small request");

  const edgeCount = 3, edgePadded = 5;
  const edgeTyped = [
    new Float32Array([-0, -0, 0, 1.25, -0, -2.5, 7, 8, 9]),
    new Float32Array([1.9, 2.9, Infinity, -Infinity, 3.75, 0.5, 99, -2]),
    new Float32Array([0.4e-6, 0.4e-6, 0.4e-6, 0, 0.2e-6, 0.3e-6, 0.1e-6, 0]),
    new Float32Array([-0, 0.25]),
    new Float32Array([0.5, -0]),
  ];
  const edgeGeneric = edgeTyped.map((a: any) => Array.from(a, (v: number, i: number) => i % 2 === 0 ? String(v) : v));
  new Uint8Array(reusableBuffer).fill(0xa5);
  const edgeTypedPacked = api.wgpuPackElioSkinVertices(edgeTyped, edgeCount, edgePadded, 5, reusableState);
  assert.equal(edgeTypedPacked.buffer, reusableBuffer, "edge inputs reuse scratch after a previous full upload");
  assert.deepEqual(Array.from(edgeTypedPacked), Array.from(reference(edgeTyped, edgeCount, edgePadded, 5)), "typed arrays preserve signed zero, normalize mixed sub-epsilon weights, clamp fractional and infinite joints, default short normal/tangent inputs, and clear padding");
  const edgeGenericPacked = api.wgpuPackElioSkinVertices(edgeGeneric, edgeCount, edgePadded, 5, reusableState);
  assert.equal(edgeGenericPacked.buffer, reusableBuffer);
  assert.deepEqual(Array.from(edgeGenericPacked), Array.from(reference(edgeGeneric, edgeCount, edgePadded, 5)), "generic arrays with numeric strings match the reference for edge inputs and padding");
});

test("bone matrices are recomputed and flagged changed only when the model or a joint matrix changed", () => {
  const api = loadSection("  // webGPUFiniteOr", "  // webGPUObjectResourceOwner returns", {
    sceneNumber: (value: any, fallback: any) => { const number = Number(value); return Number.isFinite(number) ? number : fallback; },
    webGPUObjectModelMatrix: (obj: any) => obj.model,
  });
  const identity = (): any => { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; };
  const joints = new Float32Array(32); joints.set(identity(), 0); joints.set(identity(), 16); joints[28] = 2;
  const obj: any = { model: identity(), skin: { jointMatrices: joints } };
  obj.model[12] = 5;
  const first = api.webGPUElioBoneData(obj, 2);
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true, "the first frame uploads");
  assert.equal(first[12], 5); assert.equal(first[28], 2 + 5, "joint 1 translation x is its own 2 plus the model's 5");
  const again = api.webGPUElioBoneData({ model: Float32Array.from(obj.model), skin: obj.skin }, 2);
  assert.equal(again, first, "the same array is returned so the uploaded copy stays valid");
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, false, "equal inputs, even in a fresh model array, are unchanged");
  joints[28] = 3;
  const moved = api.webGPUElioBoneData(obj, 2);
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true, "a joint change uploads");
  assert.equal(moved, first);
  assert.equal(moved[28], 3 + 5);
  obj.model[12] = 6;
  api.webGPUElioBoneData(obj, 2);
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true, "a model change uploads");
  const grown = new Float32Array(48); grown.set(joints, 0); grown.set(identity(), 32);
  obj.skin.jointMatrices = grown;
  assert.notEqual(api.webGPUElioBoneData(obj, 3), first, "a new joint count makes a new array");
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true);
});

test("first-use skin staging builds rigs within the budget, keeps waiting while some are left, and never stalls", () => {
  const tracked = new Set<any>();
  const meshState = { pointsEntryGPUBuffers: tracked };
  const built: string[] = [];
  const api = loadSection("  // First use of a skinned rig", "  // stamps, when given", {
    webGPUObjectIsSkinned: (obj: any) => !!obj.skin,
    webGPUObjectVertexCount: (obj: any) => obj.vertices.count,
    webGPUElioSkinRecord: (state: any, _device: any, obj: any) => {
      built.push(obj.id);
      const buffer = {}; state.pointsEntryGPUBuffers.add(buffer);
      obj.vertices._gosxWGPUElioSkinVertexData = { buffer };
      return obj.id === "bad" ? null : {};
    },
  });
  const rig = (id: string, count = 64): any => ({ id, skin: {}, vertices: { count } });
  const bytes = 64 * 72;
  const bundle = { meshObjects: [rig("a"), rig("b"), rig("c"), { id: "culled", viewCulled: true, skin: {}, vertices: { count: 64 } }, { id: "static", vertices: { count: 3 } }] };
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, bytes * 2), true, "two of three rigs fit, so one waits");
  assert.deepEqual(built, ["a", "b"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, bytes * 2), false, "the last rig builds and nothing waits");
  assert.deepEqual(built, ["a", "b", "c"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, bytes * 2), false, "built rigs cost nothing");
  assert.equal(built.length, 3, "culled and unskinned objects are never built");
  const huge = { meshObjects: [rig("x", 6400), rig("y", 6400)] };
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, huge, 1), true, "a rig larger than the budget still builds, one per frame");
  assert.deepEqual(built.slice(3), ["x"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, huge, 1), false);
  const failing = { meshObjects: [rig("bad"), rig("d")] };
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, failing, 1), false, "a rig that cannot build spends nothing and does not hold up the next one");
  assert.deepEqual(built.slice(5), ["bad", "d"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, { meshObjects: [rig("e"), rig("f")] }), false, "the default budget covers small scenes in one frame");
});

test("first-use skin staging detects replaced vertex streams, rebuilt weights, and joint-count changes", () => {
  const tracked = new Set<any>();
  const meshState = { pointsEntryGPUBuffers: tracked };
  const built: string[] = [];
  const api = loadSection("  // First use of a skinned rig", "  // stamps, when given", {
    webGPUObjectIsSkinned: (obj: any) => !!obj.skin,
    webGPUObjectVertexCount: (obj: any) => obj.vertices.count,
    webGPUElioSkinRecord: (state: any, _device: any, obj: any) => {
      built.push(obj.id);
      const buffer = { id: obj.id };
      state.pointsEntryGPUBuffers.add(buffer);
      obj.vertices._gosxWGPUElioSkinVertexData = { buffer, inputs: [obj.vertices.positions, obj.vertices.joints, obj.vertices.weights, obj.vertices.normals, obj.vertices.tangents, 64, Math.floor(obj.skin.jointMatrices.length / 16)] };
      return {};
    },
  });
  const stream = (tag: string) => [tag];
  const makeRig = (id: string): any => {
    const positions = stream(`${id}-positions`);
    const joints = stream(`${id}-joints`);
    const weights = stream(`${id}-weights`);
    const normals = stream(`${id}-normals`);
    const tangents = stream(`${id}-tangents`);
    const jointMatrices = new Float32Array(16);
    const obj: any = {
      id,
      skin: { jointMatrices },
      vertices: { count: 64, positions, joints, weights, normals, tangents },
    };
    const cacheBuffer = { id: `${id}-cache` };
    tracked.add(cacheBuffer);
    obj.vertices._gosxWGPUElioSkinVertexData = { buffer: cacheBuffer, inputs: [positions, joints, weights, normals, tangents, 64, 1] };
    return obj;
  };
  const a = makeRig("a");
  const b = makeRig("b");
  const bundle = { meshObjects: [a, b] };
  const budget = 64 * 72;
  const firstUseBytes = (obj: any) => api.webGPUElioSkinFirstUseBytes(meshState, obj);

  const revised = makeRig("revised");
  assert.equal(firstUseBytes(revised), 0, "unchanged revision does not count as first-use work");
  revised.vertices.revision = 1;
  assert.equal(firstUseBytes(revised), budget, "a changed vertex revision counts at the full rig size");
  revised.vertices._gosxWGPUElioSkinVertexData.inputs[7] = 1;
  assert.equal(firstUseBytes(revised), 0, "a staged vertex revision does not count as first-use work");

  assert.equal(firstUseBytes(a), 0, "unchanged cache does not count as first-use work");
  assert.equal(firstUseBytes(b), 0, "unchanged cache does not count as first-use work");
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, budget), false, "unchanged rigs build none");
  assert.deepEqual(built, []);

  a.skin.jointMatrices = new Float32Array(16).fill(7);
  b.skin.jointMatrices = new Float32Array(16).fill(9);
  assert.equal(firstUseBytes(a), 0, "bone-only update does not count as first-use work");
  assert.equal(firstUseBytes(b), 0, "bone-only update does not count as first-use work");
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, budget), false, "bone-only updates build none");
  assert.deepEqual(built, []);

  a.vertices.positions = stream("a-positions-new");
  b.vertices.positions = stream("b-positions-new");
  assert.equal(firstUseBytes(a), budget, "replaced positions count at the full rig size");
  assert.equal(firstUseBytes(b), budget, "replaced positions count at the full rig size");
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, budget), true, "one rig builds and one is pending");
  assert.deepEqual(built, ["a"]);
  assert.equal(firstUseBytes(a), 0, "built rig has its cache inputs refreshed");
  assert.equal(firstUseBytes(b), budget, "pending rig still counts");
  a.vertices.positions = stream("a-positions-again");
  assert.equal(firstUseBytes(a), 0, "built rig remains zero until the next rig has built");
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, budget), false, "second call completes the pending rig");
  assert.deepEqual(built, ["a", "b"], "no skipped work");
  assert.equal(firstUseBytes(a), budget, "rig replaced during the pending cycle is charged on the next standalone call");
  assert.equal(firstUseBytes(b), 0);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, budget), false, "no further work pending");
  assert.deepEqual(built, ["a", "b", "a"]);
  assert.equal(firstUseBytes(a), 0);
  assert.equal(firstUseBytes(b), 0);

  a.vertices.weights = stream("a-weights-new");
  assert.equal(firstUseBytes(a), budget, "changed weight stream counts via webGPUElioSkinFirstUseBytes");

  b.skin.jointMatrices = new Float32Array(32);
  assert.equal(a.vertices._gosxWGPUElioSkinVertexData.inputs.at(-1), 1, "record stub is expected to refresh cache inputs after a build");
  assert.equal(firstUseBytes(b), budget, "changed joint count counts via webGPUElioSkinFirstUseBytes");
});

test("an interrupted shadow pass uploads the matrices its recorded draws will read", () => {
  const { wgpuWriteDirtyRuns } = loadSection("  function wgpuWriteDirtyRuns(", "  // webGPUFiniteOr");
  const arena = loadSection("  // The shadow arena keeps", "  function ensureShadowFrameBufferCapacity", { wgpuWriteDirtyRuns });
  const state = { shadowFrameBuffer: {}, shadowFrameBufferCapacity: 2, shadowFrameBufferStride: 256 };
  const gpu = new Float32Array(128);
  const device = { queue: { writeBuffer(_buffer: unknown, offset: number, data: Float32Array) { gpu.set(data, offset / 4); } } };
  const matrix = Float32Array.from({ length: 16 }, (_, i) => i + 1);
  const pending = Object.assign(new Error("next caster awaits validation"), { pipelineValidation: true });
  const api = loadSection("  function renderShadowPass(", "  function wgpuDrawShadowCasters(", {
    gpuPassTimestampWrites: () => null,
    applyShadowPassViewport() {},
    wgpuDrawShadowCasters() { arena.wgpuShadowArenaSet(state, 256, matrix); throw pending; },
    wgpuShadowArenaFlush: arena.wgpuShadowArenaFlush,
  });
  const encoder = { beginRenderPass: () => ({ end() {} }) };
  assert.throws(() => api.renderShadowPass(state, device, encoder, matrix, {}, { view: {} }, {}), pending);
  assert.deepEqual(gpu.slice(64, 80), matrix);
});

test("the shadow arena uploads a bounded run for adjacent dirty matrices, skips unchanged and clean slots, and survives buffer replacement", () => {
  const { wgpuWriteDirtyRuns } = loadSection("  function wgpuWriteDirtyRuns(", "  // webGPUFiniteOr");
  const arena = loadSection("  // The shadow arena keeps", "  function ensureShadowFrameBufferCapacity", { wgpuWriteDirtyRuns });
  const stride = 256, capacity = 512;
  const backing = new Map<any, Float32Array>();
  const gpuFor = (buffer: any) => {
    let gpu = backing.get(buffer);
    if (!gpu) backing.set(buffer, gpu = new Float32Array(capacity * stride / 4));
    return gpu;
  };
  const writes: any[] = [];
  const device = {
    queue: {
      writeBuffer(buffer: any, offset: number, data: Float32Array) {
        writes.push({ buffer, offset, byteLength: data.byteLength, data: Float32Array.from(data) });
        gpuFor(buffer).set(data, offset / 4);
      },
    },
  };
  const buffer: any = { id: "arena" };
  gpuFor(buffer);
  const state: any = { shadowFrameBuffer: buffer, shadowFrameBufferCapacity: capacity, shadowFrameBufferStride: stride };
  // Distinct exact values per slot (integers are exact in float32 at these magnitudes).
  const matrixFor = (slot: number) => Float32Array.from({ length: 16 }, (_, i) => slot * 100 + i + 1);
  const setSlot = (slot: number) => arena.wgpuShadowArenaSet(state, slot * stride, matrixFor(slot));
  const assertSlotExact = (slot: number, target: any = buffer) => {
    const gpu = gpuFor(target), at = slot * stride / 4;
    assert.deepEqual(Array.from(gpu.slice(at, at + 16)), Array.from(matrixFor(slot)), `slot ${slot} is byte-exact`);
  };
  const overlaps = (write: any, start: number, end: number) => write.offset < end && start < write.offset + write.byteLength;

  // 121 adjacent dirty slots under one 32768-byte bound: 120*256+64 = 30784 bytes.
  for (let slot = 0; slot < 121; slot++) setSlot(slot);
  arena.wgpuShadowArenaFlush(state, device);
  assert.equal(writes.length, 1, "121 adjacent dirty matrices produce one bounded upload");
  assert.equal(writes[0].buffer, buffer);
  assert.equal(writes[0].offset, 0);
  assert.equal(writes[0].byteLength, 120 * stride + 64);
  assert.ok(writes[0].byteLength <= 32768, "the single upload is bounded");
  for (let slot = 0; slot < 121; slot++) assertSlotExact(slot);

  // Unchanged repeat: no writes at all.
  writes.length = 0;
  for (let slot = 0; slot < 121; slot++) setSlot(slot);
  arena.wgpuShadowArenaFlush(state, device);
  assert.equal(writes.length, 0, "unchanged matrices write nothing");

  // Non-adjacent dirty edits must not clobber the clean intermediate slot.
  writes.length = 0;
  const bumped = (slot: number) => Float32Array.from({ length: 16 }, (_, i) => slot * 100 + i + 5001);
  for (const slot of [10, 12]) arena.wgpuShadowArenaSet(state, slot * stride, bumped(slot));
  arena.wgpuShadowArenaFlush(state, device);
  assert.ok(writes.length >= 1, "changed slots upload");
  assert.ok(!writes.some((write: any) => overlaps(write, 11 * stride, 12 * stride)), "no upload covers the clean intermediate slot 11");
  // Slot 11 still holds its previously uploaded matrix, byte-exact, on the GPU mirror.
  assert.deepEqual(Array.from(gpuFor(buffer).slice(11 * stride / 4, 11 * stride / 4 + 16)), Array.from(matrixFor(11)));
  for (const slot of [10, 12]) assert.deepEqual(Array.from(gpuFor(buffer).slice(slot * stride / 4, slot * stride / 4 + 16)), Array.from(bumped(slot)));

  // A long run (300 slots, 76608-byte span) splits into bounded uploads that together cover it exactly.
  writes.length = 0;
  const longMatrixFor = (slot: number) => Float32Array.from({ length: 16 }, (_, i) => 100000 + slot * 100 + i);
  for (let slot = 200; slot < 500; slot++) arena.wgpuShadowArenaSet(state, slot * stride, longMatrixFor(slot));
  arena.wgpuShadowArenaFlush(state, device);
  assert.ok(writes.length >= 2, "a 300-slot run splits into multiple uploads");
  assert.ok(writes.every((write: any) => write.byteLength <= 32768), "every split upload is bounded by 32768 bytes");
  assert.equal(writes[0].offset, 200 * stride, "the split starts at the first dirty slot");
  assert.ok(writes.every((write: any) => write.offset % stride === 0), "every split starts on a slot boundary");
  for (let i = 1; i < writes.length; i++) {
    assert.ok(writes[i].offset >= writes[i - 1].offset + writes[i - 1].byteLength, "split uploads do not overlap");
  }
  const last = writes[writes.length - 1];
  assert.equal(last.offset + last.byteLength, 499 * stride + 64, "uploads end exactly at the last matrix");
  for (let slot = 200; slot < 500; slot++) {
    const at = slot * stride / 4;
    assert.deepEqual(Array.from(gpuFor(buffer).slice(at, at + 16)), Array.from(longMatrixFor(slot)), `long-run slot ${slot} is byte-exact`);
  }

  // Buffer replacement invalidates the cache: the same matrices upload again, to the new buffer only.
  writes.length = 0;
  const replacement: any = { id: "arena-replacement" };
  gpuFor(replacement);
  state.shadowFrameBuffer = replacement;
  for (let slot = 0; slot < 121; slot++) setSlot(slot);
  arena.wgpuShadowArenaFlush(state, device);
  assert.ok(writes.length >= 1, "a replaced buffer re-uploads previously clean matrices");
  assert.ok(writes.every((write: any) => write.buffer === replacement), "all re-uploads target the replacement buffer");
  assert.ok(writes.every((write: any) => write.byteLength <= 32768), "re-uploads stay bounded");
  for (let slot = 0; slot < 121; slot++) assertSlotExact(slot, replacement);
});

test("the default wgpuWriteDirtyRuns does not merge across stride padding", () => {
  const { wgpuWriteDirtyRuns } = loadSection("  function wgpuWriteDirtyRuns(", "  // webGPUFiniteOr");
  const writes: any[] = [];
  const device = { queue: { writeBuffer(_buffer: any, offset: number, data: Float32Array) { writes.push({ offset, byteLength: data.byteLength }); } } };
  const stride = 256, data = new Float32Array(stride / 4 * 3);
  // Slots 0 and 1 are dirty with 64-byte payloads; the 192 bytes of padding between them are not merged over.
  wgpuWriteDirtyRuns(device, {}, data, stride, [0, 1], [64, 64], 2);
  assert.deepEqual(writes, [
    { offset: 0, byteLength: 64 },
    { offset: stride, byteLength: 64 },
  ]);
});
