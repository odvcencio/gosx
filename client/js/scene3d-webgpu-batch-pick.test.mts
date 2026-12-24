// GPU picking of automatic object batches: one instance maps back to its source object.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { boot, frame, harness } from "./scene3d-webgpu-probe-harness.mts";

test("a pick on an object batch returns the source object and hits its triangles", async () => {
  // The fake GPU answers that the pick pass saw ID 2, the batch's second slot.
  const h = await boot({ configureDevice(device: any) {
    const encode = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (desc: any) => {
      const encoder = encode(desc), begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (pass: any) => Object.assign(begin(pass), { setScissorRect() {} });
      return Object.assign(encoder, { copyTextureToBuffer() {} });
    };
    const create = device.createBuffer.bind(device);
    device.createBuffer = (desc: any) => {
      const buffer = create(desc);
      if (desc.label !== "gosx-pick-staging") return buffer;
      return Object.assign(buffer, { mapAsync: () => Promise.resolve(), unmap() {}, getMappedRange: () => new Uint32Array([2]).buffer });
    };
  } });
  try {
    h.env.context.GPUMapMode = { READ: 1 };
    const Float32 = vm.runInContext("Float32Array", h.env.context);
    // Two quads in one batch. Slot 1 holds the object the caller knows as index 7.
    const transforms = new Float32(32);
    for (const [slot, x] of [[0, -2], [1, 0]]) transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1], slot * 16);
    const vertices = {
      positions: new Float32([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]),
      normals: new Float32([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]),
      count: 6,
    };
    const bundle = harness.bundleMeshScene(h.env.context.__gosx_scene3d_api,
      [{ id: "floor", kind: "box", width: 0.1, height: 0.1, depth: 0.1, y: -3, color: "#909090", wireframe: false }]);
    bundle.instancedMeshes = [{
      id: "batch", kind: "box", pickable: true, count: 2, instanceCount: 2, materialIndex: 0, _gosxObjectBatch: true,
      vertices, transforms, _instanceStreamBuffer: transforms, _instanceStreamRevision: 1, localRadius: Math.SQRT2,
      sourceObjects: [{ id: "left", pickable: true }, { id: "middle", pickable: true }],
      sourceObjectIds: ["left", "middle"], sourceObjectIndices: new Uint32Array([3, 7]),
      bounds: { minX: -3, maxX: 1, minY: -1, maxY: 1, minZ: 0, maxZ: 0 },
    }];
    const hits: any[] = [];
    for (let i = 0; i < 3; i++) await frame(h, bundle);
    assert.ok(h.renderer.queuePick(32, 32, 64, 64, (hit: any) => hits.push(hit)));
    for (let i = 0; i < 12 && !hits.length; i++) await frame(h, bundle);
    assert.equal(hits.length, 1, JSON.stringify(Object.entries(h.renderer.diagnostics()).filter(([k]) => /pick/i.test(k))));
    const hit = hits[0];
    assert.equal(hit.object.id, "middle");
    assert.equal(hit.index, 7);
    assert.equal(hit.instanceIndex, 1);
    assert.ok(hit.triangleIndex >= 0, "the hit names a triangle of the source mesh");
  } finally { h.renderer.dispose(); }
});
