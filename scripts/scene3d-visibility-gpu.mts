// Executed in the page by scene3d-ml-gpu.mts. Use an unextended device so
// the visibility pass cannot depend on primitive_index or firstInstance.
export async function verifyVisibility() {
  const w = window as any, gpu = w.__gosx_scene3d_gpu_scene_wgpu_api;
  const adapter = await w.navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("No adapter for the meshlet visibility check");
  const device = await adapter.requestDevice();
  const usage = w.GPUBufferUsage;
  const errors: string[] = [];
  device.addEventListener("uncapturederror", (e: any) => errors.push(e.error.message));
  const api = w.__gosx_scene3d_visbuffer_wgpu_api, owner = {};
  const vis = api.createVisBufferController({ device, owner });
  try {
    device.pushErrorScope("validation");
    const model = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
    const cluster = { boundsCenter: [0, 0, 0.25], boundsRadius: 1.13, coneAxisI8: [0, 0, 127, 127],
      vertexOffset: 0, indexOffset: 0, vertexCount: 4, triangleCount: 2, materialId: 0 };
    // Two triangles share a diagonal. Both levels deliberately cover the
    // same pixels so the readback checks their IDs across a cut change.
    if (!vis.uploadScene({
      vertexPool: gpu.packGPUVertexPool([-0.8,-0.8,0.25, 0.8,-0.8,0.25, 0.8,0.8,0.25, -0.8,0.8,0.25],
        [0,0,1, 0,0,1, 0,0,1, 0,0,1], [0,0, 1,0, 1,1, 0,1]),
      indexPool: new Uint32Array([0, 1, 2, 0, 2, 3]),
      meshlets: [{ ...cluster, lodError: 0, parentError: 0.1, level: 0 },
        { ...cluster, lodError: 0.1, parentError: 1e30, level: 1 }],
      instances: [{ model, boundsCenter: cluster.boundsCenter, boundsRadius: cluster.boundsRadius,
        firstMeshlet: 0, meshletCount: 2, materialId: 0 }],
      materials: [{ baseColor: [0.6, 0.3, 0.12, 1], roughness: 0.4 }],
    })) throw new Error("Visibility upload failed");
    const sample = device.createComputePipeline({ layout: "auto", compute: { entryPoint: "sampleIDs",
      module: device.createShaderModule({ code: `
        @group(0) @binding(0) var visibility: texture_2d<u32>;
        @group(0) @binding(1) var<storage, read_write> ids: array<vec2u>;
        @group(0) @binding(2) var color: texture_2d_array<f32>; // one layer for each sample
        // The meshlet is in two halves, then comes the triangle.
        fn idsAt(px: vec2i) -> vec2u { let v = textureLoad(visibility, px, 0); return vec2u(v.x | (v.y << 16u), v.z); }
        @compute @workgroup_size(1) fn sampleIDs() {
          ids[0] = idsAt(vec2i(46, 46));
          ids[1] = idsAt(vec2i(18, 18));
          ids[2] = idsAt(vec2i(1, 1));
          let rgb = textureLoad(color, vec2i(46, 46), 0, 0).rgb;
          ids[3] = vec2u(select(0u, 1u, all(rgb >= vec3f(0)) && all(rgb < vec3f(65000)) && any(rgb > vec3f(0.001))), 0u);
        }` }) } });
    const scratch = device.createBuffer({ size: 32, usage: usage.STORAGE | usage.COPY_SRC });
    const result = device.createBuffer({ size: 192, usage: usage.MAP_READ | usage.COPY_DST });
    const ctx = { device, owner, controller: vis, options: { dagURL: "/quad.gsd" }, width: 65, height: 65,
      viewProj: model, eye: [0, 0, 2] };
    const bytesUploaded: number[] = [];
    for (let i = 0; i < 6; ++i) {
      const command = device.createCommandEncoder();
      if (i < 4) {
        if (!vis.render(command, { width: 64, height: 64, eye: [0, 0, 2], viewProj: model,
          lodErrorPixels: i === 2 ? 4 : 1 })) throw new Error("Visibility frame was skipped");
      } else {
        if (i === 4) await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("DAG load timeout")), 10000);
          const start = api.renderVisBufferFrame({ ...ctx, encoder: command,
            onDAGReady() { clearTimeout(timeout); resolve(); } });
          if (start.rendered || start.reason !== "loading-dag") reject(new Error("Expected forward fallback during DAG fetch"));
        });
        const frame = api.renderVisBufferFrame({ ...ctx, encoder: command });
        if (!frame.rendered) throw new Error("DAG render failed " + frame.reason);
        bytesUploaded.push(frame.syncStats.bytesUploaded);
      }
      const pass = command.beginComputePass();
      pass.setPipeline(sample);
      pass.setBindGroup(0, device.createBindGroup({ layout: sample.getBindGroupLayout(0), entries: [
        { binding: 0, resource: vis.visView() }, { binding: 1, resource: { buffer: scratch } },
        { binding: 2, resource: vis.colorView() },
      ] }));
      pass.dispatchWorkgroups(1); pass.end();
      command.copyBufferToBuffer(scratch, 0, result, i * 32, 32);
      device.queue.submit([command.finish()]);
    }
    // Exercise the real cull kernel with a known 64x64 depth pyramid. One
    // uncovered pixel at (20,20) is inside the first projected bound but
    // outside all four of its old corner samples. It can also be covered by
    // a subpixel agent. The last two bounds are entirely behind the wall.
    const code = w.createSceneCrowdImplementation({});
    if (typeof code !== "string") throw new Error("Crowd cull shader unavailable");
    const cull = device.createComputePipeline({ layout: "auto", compute: {
      module: device.createShaderModule({ code }), entryPoint: "cull",
    } });
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const params = new Float32Array(656 / 4), view = new Float32Array(448 / 4);
    params.set(identity);
    params[23] = 1; // unit bounding sphere
    new Uint32Array(params.buffer)[24] = 4; // four pose records
    view.set(identity);
    view.set([64, 64], 40);
    const words = new Uint32Array(view.buffer);
    words.set([0, 1, 6, 0], 44); // late phase, six levels
    const depth: number[] = [];
    for (let level = 0, side = 32; side; ++level, side >>= 1) {
      const offset = depth.length, hole = 20 >> (level + 1);
      words.set([offset, side, side, 0], 48 + 4 * level);
      for (let i = 0; i < side * side; ++i) depth.push(0.25);
      depth[offset + hole * side + hole] = 1;
    }
    const agents = new Float32Array(4 * 16);
    for (let i = 0; i < 4; ++i) {
      const radius = (i & 1 ? 0.2 : 6) / 32;
      const x = ((i < 2 ? 20.5 : 50.5) - 32) / 32;
      agents.set([radius, 0, 0, 0, 0, radius, 0, 0, 0, 0, radius, 0, x, -x, 0.8, 1], i * 16);
    }
    const buffers = [view, params, agents, new Uint32Array(32), new Uint32Array(4),
      new Uint32Array(4), new Float32Array(depth)].map((data, binding) => {
      const buffer = device.createBuffer({ size: data.byteLength,
        usage: (binding < 2 ? usage.UNIFORM : usage.STORAGE) | usage.COPY_SRC | usage.COPY_DST });
      device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    });
    const check = device.createBuffer({ size: 20, usage: usage.COPY_DST | usage.MAP_READ });
    const command = device.createCommandEncoder();
    const pass = command.beginComputePass();
    pass.setPipeline(cull);
    pass.setBindGroup(0, device.createBindGroup({ layout: cull.getBindGroupLayout(0),
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) }));
    pass.dispatchWorkgroups(1);
    pass.end();
    command.copyBufferToBuffer(buffers[3], 4, check, 0, 4);
    command.copyBufferToBuffer(buffers[5], 0, check, 4, 16);
    device.queue.submit([command.finish()]);
    const error = await device.popErrorScope();
    if (error || errors.length) throw new Error(error?.message || errors.join("\n"));
    await check.mapAsync(w.GPUMapMode.READ);
    const crowd = Array.from(new Uint32Array(check.getMappedRange()));
    check.unmap(); check.destroy();
    for (const buffer of buffers) buffer.destroy();
    if (crowd.join() !== "2,1,1,0,0") throw new Error("Incorrect crowd count or visibility " + crowd);
    await result.mapAsync(w.GPUMapMode.READ);
    const pixels = new Uint32Array(result.getMappedRange());
    const levels: number[] = [];
    for (let i = 0; i < 6; ++i) {
      const at = i * 8, m = i === 2 ? 1 : 0;
      const expected = [m, 0, m, 1, 0xffffffff, 0, 1, 0]; // the third pixel holds no meshlet
      if (expected.some((value, j) => value !== pixels[at + j]))
        throw new Error("Unexpected triangle identity, LOD or lighting in frame " + i + " " + pixels);
      levels.push(m);
    }
    const stats = vis.stats();
    if (stats.indirectCalls !== 12 || !stats.compactRaster) throw new Error("Expected one indirect draw per phase");
    if (!bytesUploaded[0] || bytesUploaded[1] !== 0) throw new Error("Unexpected DAG uploads " + bytesUploaded);
    result.unmap(); result.destroy(); scratch.destroy();
    return { levels, bytesUploaded, crowd, draws: stats.indirectCalls, frames: stats.renderedFrames };
  } finally {
    api.dispose(owner);
    device.destroy();
  }
}
