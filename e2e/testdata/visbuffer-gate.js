// Page harness for the visibility-buffer gate (e2e/visbuffer_lattice_gpu_e2e_test.go).
// It renders a lattice-packed asset through the repaired visibility buffer and the same
// level-0 mesh through a plain forward pass, on one device that has NO optional feature
// (no indirect-first-instance, no primitive-index, no timestamp-query).
(() => {
  const G = { errors: [], notes: [] };
  window.__gate = G;

  // ---- matrices (column-major, WebGPU depth 0..1, right-handed, camera looks down -z) ----
  const perspective = (fovy, aspect, near, far) => {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far * nf, -1, 0, 0, far * near * nf, 0];
  };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
  const lookAt = (eye, target, up) => {
    const z = norm(sub(eye, target)), x = norm(cross(up, z)), y = cross(z, x);
    return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1];
  };
  const mul = (a, b) => {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return o;
  };
  const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  const MATERIAL = { baseColor: [0.7, 0.45, 0.3, 1], emissive: [0, 0, 0], roughness: 0.5, metallic: 0, ior: 1.5, clearcoat: 0, clearcoatRoughness: 0.1 };
  const SUN = [0.45, 0.8, 0.4];
  const FOVY = 40 * Math.PI / 180;
  // The visibility-buffer resolve writes mix(ground, sky, 0.5) * ambient * 0.35 where nothing was drawn.
  const SKY = { r: (0.14 + 0.42) / 2 * 0.18 * 0.35, g: (0.12 + 0.62) / 2 * 0.22 * 0.35, b: (0.1 + 0.92) / 2 * 0.28 * 0.35, a: 0 };

  const fetchBytes = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());

  const watch = async (label, fn) => {
    G.device.pushErrorScope("validation");
    G.device.pushErrorScope("out-of-memory");
    let out;
    try { out = await fn(); } finally {
      const oom = await G.device.popErrorScope();
      const val = await G.device.popErrorScope();
      if (oom) G.errors.push(label + ": out-of-memory: " + oom.message);
      if (val) G.errors.push(label + ": validation: " + val.message);
    }
    return out;
  };

  G.init = async (cfg) => {
    G.cfg = cfg;
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("no WebGPU adapter");
    const info = adapter.info || (await adapter.requestAdapterInfo());
    // Ask for nothing: the gate is about core WebGPU.
    G.device = await adapter.requestDevice({});
    G.device.addEventListener("uncapturederror", (e) => G.errors.push("uncaptured: " + e.error.message));
    const features = Array.from(G.device.features);
    const device = G.device;

    const gs = window.__gosx_scene3d_gpu_scene_wgpu_api, vb = window.__gosx_scene3d_visbuffer_wgpu_api;
    if (!gs || !vb) throw new Error("visbuffer chunk did not register its API");
    G.gs = gs; G.vb = vb;

    await watch("upload", async () => {
      const [asset, ref] = await Promise.all([fetchBytes("/asset.gvm"), fetchBytes("/ref.bin")]);
      const dv = new DataView(asset.buffer, asset.byteOffset, asset.byteLength);
      if (String.fromCharCode(...asset.subarray(0, 4)) !== "GVMP") throw new Error("bad asset magic");
      const nc = dv.getUint32(12, true), ng = dv.getUint32(16, true), np = dv.getUint32(20, true);
      const origin = [dv.getFloat32(32, true), dv.getFloat32(36, true), dv.getFloat32(40, true)], step = dv.getFloat32(44, true);
      const base = asset.byteOffset + 64;
      const clusters = new Uint8Array(asset.buffer, base, nc * 48);
      const groups = new Uint8Array(asset.buffer, base + nc * 48, ng * 32);
      const pool = new Uint32Array(asset.buffer, base + nc * 48 + ng * 32, np);
      G.asset = { nc, ng, np, origin, step, bytes: asset.byteLength };
      const R = cfg.radius;
      G.ctrl = vb.createVisBufferController({ device });
      const sync = G.ctrl.syncScene({
        geometryFormat: "packed-lattice", pagePool: pool, groups, meshlets: clusters, meshletCount: nc,
        instances: [{ model: IDENTITY, boundsCenter: [0, 0, 0], boundsRadius: R, firstMeshlet: 0, meshletCount: nc, materialId: 0, latticeOrigin: origin, latticeStep: step }],
        materials: [MATERIAL], geometryHash: cfg.hash, maxVisibleTriangles: cfg.maxVisibleTriangles || 0,
      });
      if (!sync.ok) throw new Error("syncScene failed");

      // Reference: the level-0 mesh as a 32-byte-vertex pool and a uint32 index buffer.
      const rdv = new DataView(ref.buffer, ref.byteOffset, ref.byteLength);
      const nv = rdv.getUint32(0, true), ni = rdv.getUint32(4, true);
      G.ref = { nv, ni, vertexBytes: nv * 32, indexBytes: ni * 4 };
      const mk = (label, bytes, usage) => {
        const b = device.createBuffer({ label, size: Math.max(16, Math.ceil(bytes.byteLength / 4) * 4), usage: usage | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(b, 0, bytes);
        return b;
      };
      G.refVB = mk("ref-vertices", new Uint8Array(ref.buffer, ref.byteOffset + 8, nv * 32), GPUBufferUsage.VERTEX);
      G.refIB = mk("ref-indices", new Uint8Array(ref.buffer, ref.byteOffset + 8 + nv * 32, ni * 4), GPUBufferUsage.INDEX);
      G.W = cfg.width; G.H = cfg.height;
      G.ctrl.prepare(G.W, G.H);
      buildReference();
      buildConvert();
    });
    return { adapter: [info.vendor, info.architecture, info.device, info.description].join(" / "), features, limits: {
      maxStorageBuffersPerShaderStage: device.limits.maxStorageBuffersPerShaderStage,
      maxStorageBuffersInVertexStage: device.limits.maxStorageBuffersInVertexStage,
      maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
    }, asset: G.asset, ref: G.ref };
  };

  const buildReference = () => {
    const device = G.device, gs = G.gs, vb = G.vb;
    const code = [
      gs.WGSL_GPU_SCENE_STRUCTS,
      "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
      vb.wgpuVisBufferLightingWGSL(),
      "fn decodeOctNormal(packed: u32) -> vec3f {",
      "    let ix = f32(i32(packed << 16u) >> 16u) / 32767.0;",
      "    let iy = f32(i32(packed) >> 16u) / 32767.0;",
      "    var n = vec3f(ix, iy, 1.0 - abs(ix) - abs(iy));",
      "    let t = max(-n.z, 0.0);",
      "    n.x += select(t, -t, n.x >= 0.0);",
      "    n.y += select(t, -t, n.y >= 0.0);",
      "    return normalize(n);",
      "}",
      "struct VOut { @builtin(position) pos: vec4f, @location(0) world: vec3f, @location(1) n: vec3f };",
      "@vertex fn vs(@location(0) p: vec3f, @location(1) n: u32) -> VOut {",
      "    var o: VOut; o.pos = view.viewProj * vec4f(p, 1.0); o.world = p; o.n = decodeOctNormal(n); return o;",
      "}",
      "@fragment fn fs(in: VOut) -> @location(0) vec4f {",
      "    let dNdx = dpdx(in.n); let dNdy = dpdy(in.n);",
      "    let variance = clamp(dot(dNdx, dNdx) + dot(dNdy, dNdy), 0.0, 0.25);",
      "    let N = normalize(in.n);",
      "    return vec4f(vbLighting(N, in.world, vec4f(0.7, 0.45, 0.3, 1.0), vec4f(0.0, 0.0, 0.0, 0.5), vec4f(0.0, 1.5, 0.0, 0.1), variance, 1.0), 1.0);",
      "}",
    ].join("\n");
    const module = device.createShaderModule({ label: "ref-forward", code });
    G.refPipe = device.createRenderPipeline({
      label: "ref-forward", layout: "auto",
      vertex: { module, entryPoint: "vs", buffers: [{ arrayStride: 32, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "uint32" }] }] },
      fragment: { module, entryPoint: "fs", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
    });
    const mkTex = (label, format, usage) => device.createTexture({ label, size: [G.W, G.H], format, usage });
    G.refColor = mkTex("ref-color", "rgba16float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
    G.refDepth = mkTex("ref-depth", "depth32float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
  };

  const buildConvert = () => {
    const device = G.device;
    const module = device.createShaderModule({ label: "convert", code: [
      "@group(0) @binding(0) var colorTex: texture_2d<f32>;",
      "@group(0) @binding(1) var depthTex: texture_depth_2d;",
      "@group(0) @binding(2) var outTex: texture_storage_2d<rgba8unorm, write>;",
      "@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) gid: vec3u) {",
      "    let dim = textureDimensions(colorTex);",
      "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
      "    let px = vec2i(gid.xy);",
      "    let c = max(textureLoad(colorTex, px, 0).rgb, vec3f(0.0));",
      "    let d = textureLoad(depthTex, px, 0);",
      "    let s = pow(c / (vec3f(1.0) + c), vec3f(1.0 / 2.2));",
      "    textureStore(outTex, px, vec4f(s, select(0.0, 1.0, d < 1.0)));",
      "}",
    ].join("\n") });
    G.convPipe = device.createComputePipeline({ label: "convert", layout: "auto", compute: { module, entryPoint: "main" } });
    G.ldr = device.createTexture({ label: "ldr", size: [G.W, G.H], format: "rgba8unorm", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
    G.readback = device.createBuffer({ label: "readback", size: G.W * G.H * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  };

  // view: 0 = front, 1 = three-quarter, 2 = close grazing
  const camera = (view) => {
    const R = G.cfg.radius, aspect = G.W / G.H;
    const poses = [
      { eye: [0, 0, R * 3.5], target: [0, 0, 0] },
      { eye: [R * 2.2, R * 1.4, R * 2.4], target: [0, 0, 0] },
      { eye: [R * 0.9, R * 0.5, R * 1.9], target: [0.2 * R, 0.1 * R, 0.6 * R] },
    ];
    const p = poses[view % poses.length];
    const v = lookAt(p.eye, p.target, [0, 1, 0]);
    const proj = perspective(FOVY, aspect, 0.05, 50);
    return { eye: p.eye, viewProj: mul(proj, v) };
  };

  const frameInput = (view, opts) => {
    const cam = camera(view);
    return {
      width: G.W, height: G.H, viewProj: cam.viewProj, eye: cam.eye,
      lodErrorThreshold: opts.tau, hiZOcclusion: Boolean(opts.hiZ),
      sunDir: SUN, sunColor: [3, 2.85, 2.6], ambientColor: [0.18, 0.22, 0.28], skyColor: [0.42, 0.62, 0.92], groundColor: [0.14, 0.12, 0.1],
    };
  };

  const encodeCandidate = (encoder, view, opts) => {
    if (!G.ctrl.render(encoder, frameInput(view, opts))) throw new Error("candidate render returned false");
  };

  const encodeReference = (encoder, view) => {
    const device = G.device;
    const bufs = G.ctrl.gpuScene().buffers();
    if (!G.refBG) G.refBG = device.createBindGroup({ layout: G.refPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: bufs.viewUniforms } }] });
    const pass = encoder.beginRenderPass({
      label: "ref-forward",
      colorAttachments: [{ view: G.refColor.createView(), loadOp: "clear", storeOp: "store", clearValue: SKY }],
      depthStencilAttachment: { view: G.refDepth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 },
    });
    pass.setPipeline(G.refPipe); pass.setBindGroup(0, G.refBG);
    pass.setVertexBuffer(0, G.refVB); pass.setIndexBuffer(G.refIB, "uint32");
    pass.drawIndexed(G.ref.ni);
    pass.end();
  };

  const readLDR = async (colorView, depthView) => {
    const device = G.device;
    const enc = device.createCommandEncoder({ label: "convert" });
    const pass = enc.beginComputePass({ label: "convert" });
    pass.setPipeline(G.convPipe);
    pass.setBindGroup(0, device.createBindGroup({ layout: G.convPipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: colorView }, { binding: 1, resource: depthView }, { binding: 2, resource: G.ldr.createView() }] }));
    pass.dispatchWorkgroups(Math.ceil(G.W / 8), Math.ceil(G.H / 8), 1);
    pass.end();
    enc.copyTextureToBuffer({ texture: G.ldr }, { buffer: G.readback, bytesPerRow: G.W * 4 }, [G.W, G.H]);
    device.queue.submit([enc.finish()]);
    await G.readback.mapAsync(GPUMapMode.READ);
    const out = new Uint8Array(G.readback.getMappedRange().slice(0));
    G.readback.unmap();
    return out;
  };

  // Renders the view once and keeps both images for readRGBA.
  G.render = async (view, opts) => {
    return await watch("render-view" + view, async () => {
      const device = G.device;
      let frames = opts.hiZ ? 3 : 1; // two-pass needs history: the last frame is the steady state
      for (let i = 0; i < frames; i++) {
        const enc = device.createCommandEncoder({ label: "candidate" });
        encodeCandidate(enc, view, opts);
        device.queue.submit([enc.finish()]);
      }
      const enc = device.createCommandEncoder({ label: "reference" });
      encodeReference(enc, view);
      device.queue.submit([enc.finish()]);
      G.last = {
        candidate: await readLDR(G.ctrl.colorView(), G.ctrl.depthView()),
        reference: await readLDR(G.refColor.createView(), G.refDepth.createView()),
      };
      return { stats: G.ctrl.stats() };
    });
  };
  G.readRGBA = async (which) => G.last[which];

  // Median submit-to-idle time per frame, K frames per submit so the GPU stays busy.
  G.timing = async (view, opts, K, reps) => {
    const device = G.device;
    const one = async (kind) => {
      const times = [];
      for (let r = 0; r < reps + 2; r++) {
        const enc = device.createCommandEncoder({ label: "timing-" + kind });
        for (let k = 0; k < K; k++) { if (kind === "candidate") encodeCandidate(enc, view, opts); else encodeReference(enc, view); }
        const cmd = enc.finish();
        await device.queue.onSubmittedWorkDone();
        const t0 = performance.now();
        device.queue.submit([cmd]);
        await device.queue.onSubmittedWorkDone();
        if (r >= 2) times.push((performance.now() - t0) / K);
      }
      times.sort((a, b) => a - b);
      return { p50: times[Math.floor(times.length / 2)], min: times[0], max: times[times.length - 1] };
    };
    return await watch("timing", async () => ({ candidate: await one("candidate"), reference: await one("reference") }));
  };

  G.counters = async () => {
    // Read back the work header and draw argument blocks: visible clusters, drawn triangles, overflow.
    const device = G.device, bufs = G.ctrl.gpuScene().buffers(), c = G.ctrl.gpuScene().counts();
    const size = 64 + 16;
    const rb = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(bufs.work, 0, rb, 0, 16);
    enc.copyBufferToBuffer(bufs.work, c.drawArgsByteOffset[0], rb, 16, 16);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const w = new Uint32Array(rb.getMappedRange().slice(0));
    rb.unmap(); rb.destroy();
    return { visibleClusters: w[0], drawVertices: w[4], drawTriangles: w[4] / 3, maxVisibleTriangles: c.maxVisibleTriangles, size };
  };

  G.memory = () => {
    const s = G.ctrl.stats().gpuScene;
    return { geometryBytes: s.geometryBytes, scratchBytes: s.scratchBytes, refVertexPool: G.ref.vertexBytes, refIndexPool: G.ref.indexBytes };
  };

  // Uploads the same mesh through the legacy path (32-byte vertices, global index pool, 64-triangle clusters).
  G.useLegacy = async () => {
    const mesh = await fetchBytes("/mesh.bin");
    const dv = new DataView(mesh.buffer, mesh.byteOffset, mesh.byteLength);
    const nv = dv.getUint32(0, true), ni = dv.getUint32(4, true);
    const positions = new Float32Array(mesh.buffer.slice(mesh.byteOffset + 8, mesh.byteOffset + 8 + nv * 12));
    const normals = new Float32Array(mesh.buffer.slice(mesh.byteOffset + 8 + nv * 12, mesh.byteOffset + 8 + nv * 24));
    const indices = new Uint32Array(mesh.buffer.slice(mesh.byteOffset + 8 + nv * 24, mesh.byteOffset + 8 + nv * 24 + ni * 4));
    return await watch("legacy-upload", async () => {
      const ex = G.gs.extractSceneForVisBuffer({ bundle: {
        worldMeshPositions: positions, worldMeshNormals: normals, worldMeshIndices: indices, materials: [MATERIAL],
        meshObjects: [{ id: "m", vertexStart: 0, vertexCount: nv, indexStart: 0, indexCount: ni, materialIndex: 0, modelMatrix: IDENTITY }],
      } });
      if (!ex.uploadInput) throw new Error("legacy extraction produced no upload");
      G.packedCtrl = G.packedCtrl || G.ctrl;
      G.ctrl = G.vb.createVisBufferController({ device: G.device }, {});
      const sync = G.ctrl.syncScene(ex.uploadInput);
      if (!sync.ok) throw new Error("legacy syncScene failed");
      G.ctrl.prepare(G.W, G.H);
      G.refBG = null;
      return { clusters: ex.uploadInput.meshlets.length };
    });
  };
  G.usePacked = () => { G.ctrl = G.packedCtrl || G.ctrl; G.refBG = null; };

  G.dispose = () => { try { G.ctrl.dispose(); G.device.destroy(); } catch (e) { /* ignore */ } };
})();
