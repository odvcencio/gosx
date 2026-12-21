"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createBoardWebGPUHarness,
  renderPreparedFrame,
  goBoardBundleRectsJSON,
} = require("./runtime-test-harness.ts");

const identity = () => new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

function skinBundle() {
  const skin = { jointMatrices: identity() };
  const model = identity();
  function mesh(id) {
    const resourceOwner = {};
    return {
      id,
      resourceOwner,
      kind: "gltf-mesh",
      materialIndex: 0,
      vertexOffset: 0,
      vertexCount: 3,
      depthCenter: 4,
      viewCulled: false,
      directVertices: true,
      modelMatrix: model,
      skin,
      vertices: {
        count: 3,
        revision: 1,
        immutable: true,
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
        tangents: new Float32Array([0, 0, 1, -1, 0, 0, 1, -1, 0, 0, 1, -1]),
        uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
        joints: new Float32Array(12),
        weights: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
      },
    };
  }
  return {
    camera: { x: 0, y: 0, z: 6, fov: 60, near: 0.1, far: 100 },
    environment: {},
    materials: [JSON.parse(goBoardBundleRectsJSON).materials[0]],
    meshObjects: [mesh("skin-a"), mesh("skin-b")],
    objects: [],
    worldPositions: new Float32Array(0),
    worldColors: new Float32Array(0),
    worldMeshPositions: new Float32Array(0),
    worldMeshNormals: new Float32Array(0),
  };
}

function skinDispatchCount(fake) {
  return fake.state.computePasses
    .filter((pass) => pass.descriptor && pass.descriptor.label === "gosx-elio-skin-lbs")
    .reduce((total, pass) => total + pass.dispatches.length, 0);
}

async function draw(harness, bundle) {
  return renderPreparedFrame(harness.renderer, bundle, {
    width: harness.canvas.width,
    height: harness.canvas.height,
  });
}

test("WebGPU Elio skin reuses only submitted immutable poses and invalidates palette/input changes", async () => {
  const harness = await createBoardWebGPUHarness({ fresh: true });
  const bundle = skinBundle();
  try {
    let before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 2, "both meshes dispatch on first use");
    const records = bundle.meshObjects.map((mesh) => mesh.resourceOwner._gosxWGPUElioSkinRecord);
    assert.ok(records.every(Boolean), "the first render creates both skin records");
    const submittedToken = records[0].reuseSubmission;
    assert.ok(submittedToken && submittedToken.submitted, "the initial skin token was actually submitted");
    assert.strictEqual(records[1].reuseSubmission, submittedToken, "both mesh records share the submitted frame token");

    before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 0, "unchanged submitted palette and inputs reuse both outputs");
    assert.strictEqual(bundle.meshObjects[0].resourceOwner._gosxWGPUElioSkinRecord, records[0], "the stable frame retains the first skin record");
    assert.strictEqual(bundle.meshObjects[1].resourceOwner._gosxWGPUElioSkinRecord, records[1], "the stable frame retains the second skin record");
    assert.ok(submittedToken.submitted, "reuse is measured only after the token submission completes");

    bundle.meshObjects[0] = { ...bundle.meshObjects[0] };
    before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 0, "a new draw wrapper reuses output through its stable resource owner");

    bundle.meshObjects[0].modelMatrix[12] = 0.5;
    before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 2, "a root transform change versions the shared palette for every dependent mesh");

    bundle.meshObjects[0].skin.jointMatrices[12] = 0.75;
    bundle.meshObjects[1].viewCulled = true;
    before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 1, "the visible mesh dispatches the new joint palette");
    bundle.meshObjects[1].viewCulled = false;
    before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 1, "a hidden mesh refreshes its stale output when it reappears");

    const reusedInputBuffer = bundle.meshObjects[0].vertices._gosxWGPUElioSkinVertexData.buffer;
    bundle.meshObjects[0].vertices.positions[0] = 0.25;
    bundle.meshObjects[0].vertices.revision++;
    before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 1, "in-place vertex changes repack and invalidate their same-buffer upload cache");
    assert.equal(bundle.meshObjects[0].vertices._gosxWGPUElioSkinVertexData.buffer, reusedInputBuffer, "the changed input repacks into the existing GPU buffer");
  } finally {
    harness.renderer.dispose();
  }
});

test("WebGPU Elio skin uses GPU frustum culling only when opted in", async () => {
  const harness = await createBoardWebGPUHarness({ fresh: true });
  const bundle = skinBundle();
  bundle.gpuDriven = { skinnedFrustum: true, shadowCulling: true };
  bundle.meshObjects[0].vertices.indices = new Uint32Array([0, 1, 2]);
  const framePasses = async () => {
    const renderStart = harness.fake.state.renderPasses.length;
    const computeStart = harness.fake.state.computePasses.length;
    await draw(harness, bundle);
    return {
      render: harness.fake.state.renderPasses.slice(renderStart),
      compute: harness.fake.state.computePasses.slice(computeStart),
    };
  };
  const mainDrawPasses = (passes) => passes.filter((pass) => pass.descriptor && pass.descriptor.colorAttachments && pass.descriptor.colorAttachments.length && pass.descriptor.depthStencilAttachment);
  const indirectDraws = (passes) => passes.flatMap((pass) => [...pass.drawIndirects, ...pass.drawIndexedIndirects]);
  try {
    const first = await framePasses();
    const cull = first.compute.find((pass) => pass.descriptor && pass.descriptor.label === "gosx-skin-frustum");
    assert.ok(cull, "opted-in skinned meshes use the separate skin-frustum compute pass");
    assert.equal(cull.dispatches.length, 2, "the skin-frustum pass dispatches once per mesh");
    assert.ok(cull.dispatches.every((dispatch) => dispatch.pipeline.desc.compute.entryPoint === "skinFrustum"), "the pass selects the skinFrustum WGSL entry point");
    const firstMain = mainDrawPasses(first.render);
    assert.ok(firstMain.length > 0, "the main opaque pass has color and depth attachments");
    const firstIndirect = indirectDraws(firstMain);
    assert.equal(firstIndirect.length, 2, "both the indexed and plain skinned mesh use indirect draws in the main opaque pass");
    assert.deepEqual(firstIndirect.map((draw) => draw.buffer.size).sort((a, b) => a - b), [16, 20], "indirect args use exact unpadded draw and indexed-draw sizes");
    assert.ok(firstIndirect.some((draw) => draw.indexBuffer), "the indexed skinned mesh uses drawIndexedIndirect");
    const bufferCount = harness.fake.state.buffers.length;
    const stableIndirectBuffers = firstIndirect.map((draw) => draw.buffer);

    const stable = await framePasses();
    const stableCull = stable.compute.find((pass) => pass.descriptor && pass.descriptor.label === "gosx-skin-frustum");
    assert.ok(stableCull && stableCull.dispatches.length === 2, "unchanged camera and pose are frustum-tested again");
    assert.deepEqual(indirectDraws(mainDrawPasses(stable.render)).map((draw) => draw.buffer), stableIndirectBuffers, "stable frames reuse the indirect argument buffers");
    assert.equal(harness.fake.state.buffers.length, bufferCount, "stable frames allocate no new GPU buffers");

    bundle.camera.x += 1;
    bundle.meshObjects[0].skin.jointMatrices[12] = 0.5;
    const changed = await framePasses();
    const changedCull = changed.compute.find((pass) => pass.descriptor && pass.descriptor.label === "gosx-skin-frustum");
    assert.ok(changedCull && changedCull.dispatches.length === 2, "camera and pose changes are frustum-tested again");
    assert.equal(harness.fake.state.buffers.length, bufferCount, "camera and pose reculling reuses stable resources");

    bundle.gpuDriven = { skinnedFrustum: false, shadowCulling: true };
    const fallback = await framePasses();
    assert.equal(fallback.compute.some((pass) => pass.descriptor && pass.descriptor.label === "gosx-skin-frustum"), false, "opting out disables skin-frustum compute");
    assert.equal(indirectDraws(fallback.render).length, 0, "opted-out skinned meshes return to direct draws");
    assert.equal(fallback.render.reduce((total, pass) => total + pass.draws.length + pass.drawIndexeds.length, 0), 2, "direct fallback draws the plain and indexed mesh");
  } finally {
    harness.renderer.dispose();
  }
});

test("WebGPU Elio skin does not validate outputs from an aborted queue submission", async () => {
  let abortNext = false;
  let submitAttempts = 0;
  let successfulSubmits = 0;
  const harness = await createBoardWebGPUHarness({
    fresh: true,
    configureDevice(device) {
      const submit = device.queue.submit;
      device.queue.submit = function(commands) {
        submitAttempts++;
        if (abortNext) {
          abortNext = false;
          throw new Error("simulated aborted submit");
        }
        const result = submit.call(this, commands);
        successfulSubmits++;
        return result;
      };
    },
  });
  const bundle = skinBundle();
  try {
    await draw(harness, bundle);
    const records = bundle.meshObjects.map((mesh) => mesh.resourceOwner._gosxWGPUElioSkinRecord);
    const submittedToken = records[0].reuseSubmission;
    assert.ok(submittedToken.submitted, "the warm-up frame token is submitted before the abort case");
    assert.ok(successfulSubmits > 0, "the warm-up reached the original queue submit");
    assert.strictEqual(records[1].reuseSubmission, submittedToken);
    let before = skinDispatchCount(harness.fake);
    abortNext = true;
    const attemptsBeforeAbort = submitAttempts;
    const successesBeforeAbort = successfulSubmits;
    bundle.meshObjects[0].skin.jointMatrices[12] = 0.75;
    try { await draw(harness, bundle); } catch (_) { /* failure is the simulated non-submission */ }
    assert.equal(abortNext, false, "the simulated abort was consumed by the intercepted queue submit");
    assert.equal(submitAttempts, attemptsBeforeAbort + 1, "the aborted frame reached queue.submit");
    assert.equal(successfulSubmits, successesBeforeAbort, "the aborted frame was not submitted");
    assert.equal(skinDispatchCount(harness.fake) - before, 2, "the changed pose encoded both dispatches before submission failed");
    const abortedToken = records[0].reuseSubmission;
    assert.ok(abortedToken && !abortedToken.submitted, "the aborted frame token remains unsubmitted");
    assert.strictEqual(records[1].reuseSubmission, abortedToken);
  } finally {
    harness.renderer.dispose();
  }
});

test("WebGPU Elio skin retries records sharing a never-submitted token", async () => {
  const harness = await createBoardWebGPUHarness({ fresh: true });
  const bundle = skinBundle();
  try {
    await draw(harness, bundle);
    const records = bundle.meshObjects.map((mesh) => mesh.resourceOwner._gosxWGPUElioSkinRecord);
    const unsubmittedToken = { submitted: false };
    records.forEach((record) => { record.reuseSubmission = unsubmittedToken; });

    let before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 2, "both records dispatch when their shared prior token was never submitted");
    const retryToken = records[0].reuseSubmission;
    assert.ok(retryToken && retryToken.submitted, "the retry's token is submitted");
    assert.notStrictEqual(retryToken, unsubmittedToken, "the retry replaces the unsubmitted token");
    assert.strictEqual(records[1].reuseSubmission, retryToken, "both records share the retry token");

    before = skinDispatchCount(harness.fake);
    await draw(harness, bundle);
    assert.equal(skinDispatchCount(harness.fake) - before, 0, "unchanged follow-up reuses the submitted retry outputs");
  } finally {
    harness.renderer.dispose();
  }
});

test("WebGPU Elio skin reallocates cached uploads after renderer disposal", async () => {
  const bundle = skinBundle();
  const first = await createBoardWebGPUHarness({ fresh: true });
  await draw(first, bundle);
  first.renderer.dispose();

  const second = await createBoardWebGPUHarness({ fresh: true });
  try {
    const before = skinDispatchCount(second.fake);
    await draw(second, bundle);
    assert.equal(skinDispatchCount(second.fake) - before, 2, "foreign-device input/output buffers cannot validate the new renderer records");
  } finally {
    second.renderer.dispose();
  }
});
