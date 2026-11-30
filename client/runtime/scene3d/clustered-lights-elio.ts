// The fragment reads the full authored light list for an overflowing cell.
const SCENE_CLUSTER_GPU_LIGHTS = 256;
const SCENE_CLUSTER_GPU_FALLBACK_WORDS = SCENE_CLUSTER_GPU_LIGHTS / 2;
const SCENE_CLUSTER_GPU_PARAMS = 160;

type SceneClusterGPUFrame = {
  camera: { near: number; far: number };
  width: number; height: number; count: number; lightRevision: number;
  view: Float32Array; projection: Float32Array;
  lights: any; frame: any; encoder: any;
  timestamps: (edge: string) => any;
};

function writeSceneClusterGPUConfig(device: any, params: any, output: any, grid: SceneClusterGrid, projection: Float32Array, stride: number) {
  const data = new Float32Array(SCENE_CLUSTER_GPU_PARAMS / 4);
  const words = new Uint32Array(data.buffer);
  data.set([projection[0], projection[5],
    grid.orthographic ? -projection[12] : projection[8],
    grid.orthographic ? -projection[13] : projection[9]]);
  words.set([grid.width, grid.height, grid.tile, grid.columns, grid.rows,
    grid.orthographic ? 1 : 0, grid.cells, stride], 4);
  // Derive slice planes with the CPU binner's depth mapping. The compute
  // kernel expands both slab faces before checking intersections.
  for (let slice = 0; slice <= SCENE_CLUSTER_SLICES; slice++) {
    data[12 + slice] = slice === SCENE_CLUSTER_SLICES ? grid.far : sceneClusterDepth(grid, slice);
  }
  const header = new Uint32Array(SCENE_CLUSTER_HEADER);
  header.set([grid.columns, grid.rows, grid.tile, grid.orthographic ? 1 : 0, SCENE_CLUSTER_SLICES, 0, 0, stride]);
  new Float32Array(header.buffer).set([grid.near, grid.scale], 5);
  device.queue.writeBuffer(params, 0, data);
  device.queue.writeBuffer(output, 0, header);
  return data.byteLength + header.byteLength;
}

function createSceneElioClusterGrid(device: any, create: any, validation: WeakMap<object, any>) {
  const module = device.createShaderModule({ label: "gosx-elio-cluster-grid", code: SCENE_ELIO_CLUSTER_GRID_WGSL });
  const bindings = device.createBindGroupLayout({ entries: ["uniform", "read-only-storage", "storage", "storage", "uniform"].map(
    (type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })) });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bindings] });
  const kernels = ["prepareLights", "buildGrid"].map(entryPoint => create(device, "compute", {
    label: "gosx-elio-cluster-grid-" + entryPoint, layout, compute: { module, entryPoint },
  }));

  const previousProjection = new Float32Array(16), previousView = new Float32Array(16), deferDestroy = (b: any) => { if (b) (device.queue?.onSubmittedWorkDone ? device.queue.onSubmittedWorkDone().then(() => { try { b.destroy(); } catch (_e) {} }, () => { try { b.destroy(); } catch (_e) {} }) : b.destroy()); }; device.lost?.then?.(() => { disposed = true; output = prepared = params = group = lights = frame = result = null; }, () => {});
  let params: any, prepared: any, output: any, group: any, lights: any, frame: any;
  let previousLayout = "", revision = -1, lightCount = 0, result: any, disposed = false;

  function build(next: SceneClusterGPUFrame) {
    if (disposed || next.count < 16 || next.count > SCENE_CLUSTER_GPU_LIGHTS ||
        kernels.some(kernel => validation.get(kernel)?.ready !== true)) return null;
    const grid = sceneClusterLayout(next.width, next.height, next.camera, next.projection);
    if (!grid || !grid.cells || !Number.isFinite(grid.scale)) return null;
    // A second bucket keeps high-light-count scenes clustered through dense views.
    const stride = next.count > 128 ? 64 : 32;
    const bytes = (SCENE_CLUSTER_HEADER + SCENE_CLUSTER_GPU_FALLBACK_WORDS + grid.cells * (1 + stride)) * 4;
    if (bytes > device.limits.maxStorageBufferBindingSize || bytes / 2 > 2 ** 20) return null;
    const key = grid.width + ":" + grid.height + ":" + grid.near + ":" + grid.far + ":" + stride;
    const sameLayout = key === previousLayout && sceneClusterSame(next.projection, previousProjection, 16);
    const sameBindings = lights === next.lights && frame === next.frame;
    if (sameLayout && sameBindings && revision === next.lightRevision && lightCount === next.count &&
        sceneClusterSame(next.view, previousView, 16)) return result;

    const start = performance.now();
    params ||= device.createBuffer({ label: "gosx-elio-cluster-params", size: SCENE_CLUSTER_GPU_PARAMS,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    prepared ||= device.createBuffer({ label: "gosx-elio-cluster-view-lights", size: SCENE_CLUSTER_GPU_LIGHTS * 64,
      usage: GPUBufferUsage.STORAGE });
    if (!output || output.size < bytes) {
      const buffer = device.createBuffer({ label: "gosx-elio-cluster-grid", size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      deferDestroy(output);
      output = buffer;
      group = null;
    }
    if (!group || !sameBindings) {
      group = device.createBindGroup({ layout: bindings, entries: [params, next.lights, prepared, output, next.frame].map(
        (buffer, binding) => ({ binding, resource: { buffer } })) });
      lights = next.lights;
      frame = next.frame;
    }
    const inputBytes = sameLayout ? 0 : writeSceneClusterGPUConfig(device, params, output, grid, next.projection, stride);
    for (let i = 0; i < 2; i++) {
      const prepare = i === 0;
      const timestampWrites = next.timestamps(prepare ? "cluster-begin" : "cluster-end");
      const label = prepare ? "gosx-elio-cluster-prepare" : "gosx-elio-cluster-build";
      const pass = next.encoder.beginComputePass(timestampWrites ? { label, timestampWrites } : { label });
      pass.setPipeline(validation.get(kernels[i]).pipeline || kernels[i]);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(prepare ? Math.ceil(next.count / 64) : Math.ceil(grid.cells / 32));
      pass.end();
    }
    previousLayout = key;
    previousProjection.set(next.projection);
    previousView.set(next.view);
    revision = next.lightRevision;
    lightCount = next.count;
    return result = { builder: "elio", reason: "", buffer: output, cells: grid.cells, words: bytes / 4,
      buildMS: performance.now() - start, inputBytes };
  }

  return {
    build,
    dispose() {
      disposed = true; output?.destroy();
      prepared?.destroy();
      params?.destroy();
      output = prepared = params = group = lights = frame = result = null;
    },
  };
}

window.__gosx_scene3d_clustered_lights_api.createGPU = createSceneElioClusterGrid;
