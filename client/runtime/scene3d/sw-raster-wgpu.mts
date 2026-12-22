// Compute rasterizer for meshlets whose triangles are only a few pixels wide.
// The cull pass lists them; setup turns each into screen-space triangles; two
// raster passes find the nearest one per pixel; merge draws the result into
// the visibility and depth textures with a depth test, so the shading pass
// sees one visibility buffer.
//
// WebGPU has no 64-bit atomics, so one word cannot hold depth and a triangle.
// The first pass keeps the nearest depth, the second the triangle at that depth.

export interface SWRasterBuffer {
  destroy?: () => void;
}

export interface SWRasterComputePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroupsIndirect(buffer: SWRasterBuffer, offset: number): void;
}

export interface SWRasterRenderPass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  draw(vertexCount: number): void;
}

export interface SWRasterWGPUDevice {
  features?: ReadonlySet<string>;
  queue: { writeBuffer(buffer: SWRasterBuffer, offset: number, data: Uint32Array): void };
  createShaderModule(descriptor: { code: string; label?: string }): unknown;
  createComputePipeline(descriptor: {
    layout: "auto";
    compute: { module: unknown; entryPoint: string };
    label?: string;
  }): { getBindGroupLayout(index: number): unknown };
  createRenderPipeline?(descriptor: Record<string, unknown>): { getBindGroupLayout(index: number): unknown };
  createBuffer(descriptor: { label: string; size: number; usage: number }): SWRasterBuffer;
  createBindGroup(descriptor: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: SWRasterBuffer } }>;
  }): unknown;
}

// Setup reads the visibility buffer's scene: structsWGSL declares
// GPUSceneViewUniforms, GPUVertex and GPUMeshletDesc.
export interface SWRasterSetupSource {
  structsWGSL: string;
  view: SWRasterBuffer;
  vertexPool: SWRasterBuffer;
  indexPool: SWRasterBuffer;
  meshlets: SWRasterBuffer;
  instancesMaterials: SWRasterBuffer;
}

export interface SWRasterWGPUOptions {
  triangleBuffer: SWRasterBuffer;
  depthBuffer: SWRasterBuffer;
  visBuffer: SWRasterBuffer;
  // Workgroup counts, one workgroup per listed meshlet. With setup, the list
  // follows the three counts in the same buffer.
  indirectArgsBuffer: SWRasterBuffer;
  indirectOffset?: number;
  setup?: SWRasterSetupSource;
  width: number;
  height: number;
  triangleCount: number;
  enableSubgroups?: boolean;
  enableF16?: boolean;
}

export interface SWRasterWGPUController {
  readonly shader: string;
  readonly pipeline: unknown;
  readonly indirectArgsBuffer: SWRasterBuffer;
  updateTriangleCount(count: number): void;
  dispatch(pass: SWRasterComputePass, indirectBuffer?: SWRasterBuffer): void;
  merge(pass: SWRasterRenderPass): void;
  destroy(): void;
}

const RASTER_DECLARATIONS = `
struct RasterTriangle {
  a: vec4f,
  b: vec4f,
  c: vec4f,
  metadata: vec4u,
};
struct RasterParams {
  viewport: vec2u,
  triangleCount: u32,
  _padding: u32,
};
`;

const rasterBody = (useF16: boolean): string => `${RASTER_DECLARATIONS}
@group(0) @binding(0) var<storage, read> triangles: array<RasterTriangle>;
@group(0) @binding(1) var<storage, read_write> depthBuffer: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> params: RasterParams;
@group(0) @binding(3) var<storage, read_write> visBuffer: array<atomic<u32>>;
fn edge(a: vec2f, b: vec2f, p: vec2f) -> f32 {
  return (p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x);
}
fn scan(triIndex: u32, writeID: bool) {
  if (triIndex >= params.triangleCount) { return; }
  let tri = triangles[triIndex];
  let p0 = tri.a.xy;
  let p1 = tri.b.xy;
  let p2 = tri.c.xy;
  // Front faces have positive area here; hardware culls the rest too.
  let area = edge(p0, p1, p2);
  if (area < 0.000001) { return; }
  let minX = max(0, i32(floor(min(p0.x, min(p1.x, p2.x)))));
  let maxX = min(i32(params.viewport.x) - 1, i32(ceil(max(p0.x, max(p1.x, p2.x)))));
  let minY = max(0, i32(floor(min(p0.y, min(p1.y, p2.y)))));
  let maxY = min(i32(params.viewport.y) - 1, i32(ceil(max(p0.y, max(p1.y, p2.y)))));
  // f16 is too coarse for edge functions; it only carries the exact numerator.
  let reciprocalArea = ${useF16 ? "f32(f16(1.0))" : "1.0"} / area;
  for (var y = minY; y <= maxY; y = y + 1) {
    for (var x = minX; x <= maxX; x = x + 1) {
      let pixel = vec2f(f32(x) + 0.5, f32(y) + 0.5);
      let e0 = edge(p1, p2, pixel);
      let e1 = edge(p2, p0, pixel);
      let e2 = edge(p0, p1, pixel);
      if (e0 < 0.0 || e1 < 0.0 || e2 < 0.0) { continue; }
      let depth = (e0 * tri.a.z + e1 * tri.b.z + e2 * tri.c.z) * reciprocalArea;
      if (depth < 0.0 || depth > 1.0) { continue; }
      // Inverted, so atomicMax keeps the nearest and a cleared word is empty.
      let depthKey = 0xffffffffu - bitcast<u32>(depth);
      let pixelIndex = u32(y) * params.viewport.x + u32(x);
      if (!writeID) {
        atomicMax(&depthBuffer[pixelIndex], depthKey);
      } else if (atomicLoad(&depthBuffer[pixelIndex]) == depthKey) {
        atomicMax(&visBuffer[pixelIndex], triIndex + 1u);
      }
    }
  }
}
@compute @workgroup_size(64, 1, 1)
fn rasterizeDepth(@builtin(global_invocation_id) gid: vec3u) { scan(gid.x, false); }
@compute @workgroup_size(64, 1, 1)
fn rasterizeID(@builtin(global_invocation_id) gid: vec3u) { scan(gid.x, true); }
`;

export function generateSWRasterWGSL(options: { subgroups?: boolean; f16?: boolean } = {}): string {
  const enables: string[] = [];
  if (options.subgroups) enables.push("enable subgroups;");
  if (options.f16) enables.push("enable f16;");
  return `${enables.join("\n")}\n${rasterBody(options.f16 === true)}`;
}

export function generateSWSetupWGSL(structsWGSL: string): string {
  return `${structsWGSL}
${RASTER_DECLARATIONS}
@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;
@group(0) @binding(1) var<storage, read> vertexPool: array<GPUVertex>;
@group(0) @binding(2) var<storage, read> indexPool: array<u32>;
@group(0) @binding(3) var<storage, read> meshlets: array<GPUMeshletDesc>;
@group(0) @binding(4) var<storage, read> instancesMaterials: array<vec4u>;
@group(0) @binding(5) var<storage, read> drawArgs: array<u32>;
@group(0) @binding(6) var<storage, read_write> triangles: array<RasterTriangle>;
fn project(model: mat4x4f, index: u32) -> vec4f {
  let v = vertexPool[index];
  let clip = view.viewProj * (model * vec4f(v.posX, v.posY, v.posZ, 1.0));
  let ndc = clip.xyz / clip.w;
  return vec4f((ndc.x * 0.5 + 0.5) * view.viewportAndLod.x, (0.5 - ndc.y * 0.5) * view.viewportAndLod.y, ndc.z, 0.0);
}
@compute @workgroup_size(64, 1, 1)
fn setupTriangles(@builtin(global_invocation_id) gid: vec3u) {
  let entry = gid.x / 64u;
  let triangle = gid.x % 64u;
  let list = view.offsets.z + view.offsets.w * 10u;
  if (entry >= drawArgs[list] || gid.x >= arrayLength(&triangles)) { return; }
  let cluster = drawArgs[list + 3u + entry];
  let instBase = view.offsets.x + (cluster >> 14u) * 8u;
  let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));
  let m = meshlets[instancesMaterials[instBase + 5u].x + (cluster & 0x3fffu)];
  if (triangle >= (m.counts & 0xffffu)) {
    triangles[gid.x] = RasterTriangle(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4u(0u));
    return;
  }
  let at = m.indexOffset + triangle * 3u;
  triangles[gid.x] = RasterTriangle(project(model, indexPool[at]), project(model, indexPool[at + 1u]), project(model, indexPool[at + 2u]), vec4u(cluster, triangle, 0u, 0u));
}
`;
}

export function generateSWMergeWGSL(): string {
  return `${RASTER_DECLARATIONS}
@group(0) @binding(0) var<storage, read> triangles: array<RasterTriangle>;
@group(0) @binding(1) var<storage, read> depthBuffer: array<u32>;
@group(0) @binding(2) var<uniform> params: RasterParams;
@group(0) @binding(3) var<storage, read> visBuffer: array<u32>;
struct Merged { @location(0) vis: vec4u, @builtin(frag_depth) depth: f32 };
@vertex fn mergeVertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[i], 0.0, 1.0);
}
@fragment fn mergeFragment(@builtin(position) position: vec4f) -> Merged {
  let pixelIndex = u32(position.y) * params.viewport.x + u32(position.x);
  let id = visBuffer[pixelIndex];
  if (id == 0u) { discard; }
  let tri = triangles[id - 1u];
  return Merged(vec4u(tri.metadata.x, tri.metadata.y, 0u, 1u), bitcast<f32>(0xffffffffu - depthBuffer[pixelIndex]));
}
`;
}

export const WGSL_SW_RASTER_SCALAR = generateSWRasterWGSL();
export const WGSL_SW_RASTER_SUBGROUPS = generateSWRasterWGSL({ subgroups: true });
export const WGSL_SW_RASTER_F16 = generateSWRasterWGSL({ f16: true });
export const WGSL_SW_RASTER_SUBGROUPS_F16 = generateSWRasterWGSL({ subgroups: true, f16: true });

const BUFFER_COPY_DST = 0x08;
const BUFFER_UNIFORM = 0x40;

export function createSWRasterWGPUController(
  device: SWRasterWGPUDevice,
  options: SWRasterWGPUOptions,
): SWRasterWGPUController {
  const features = device.features;
  const useSubgroups = options.enableSubgroups === true && features?.has("subgroups") === true;
  const useF16 = options.enableF16 === true && features?.has("shader-f16") === true;
  const shader = generateSWRasterWGSL({ subgroups: useSubgroups, f16: useF16 });
  const module = device.createShaderModule({ label: "gosx-sw-microtriangle-raster", code: shader });
  const compute = (label: string, source: unknown, entryPoint: string) =>
    device.createComputePipeline({ label, layout: "auto", compute: { module: source, entryPoint } });
  const depthPipeline = compute("gosx-sw-microtriangle-depth", module, "rasterizeDepth");
  const idPipeline = compute("gosx-sw-microtriangle-id", module, "rasterizeID");
  const paramsBuffer = device.createBuffer({
    label: "gosx-sw-microtriangle-raster-params",
    size: 16,
    usage: BUFFER_UNIFORM | BUFFER_COPY_DST,
  });
  const bind = (pipeline: { getBindGroupLayout(index: number): unknown }, buffers: SWRasterBuffer[]) =>
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
  // Both entry points name the ID buffer, so both layouts hold it.
  const depthGroup = bind(depthPipeline, [options.triangleBuffer, options.depthBuffer, paramsBuffer, options.visBuffer]);
  const idGroup = bind(idPipeline, [options.triangleBuffer, options.depthBuffer, paramsBuffer, options.visBuffer]);
  const source = options.setup;
  const setupPipeline = source
    ? compute("gosx-sw-microtriangle-setup", device.createShaderModule({ label: "gosx-sw-microtriangle-setup", code: generateSWSetupWGSL(source.structsWGSL) }), "setupTriangles")
    : null;
  const setupGroup = source && setupPipeline
    ? bind(setupPipeline, [source.view, source.vertexPool, source.indexPool, source.meshlets, source.instancesMaterials, options.indirectArgsBuffer, options.triangleBuffer])
    : null;
  let mergePipeline: { getBindGroupLayout(index: number): unknown } | null = null;
  let mergeGroup: unknown = null;
  let destroyed = false;
  const writeParams = (count: number): void => {
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    device.queue.writeBuffer(paramsBuffer, 0, new Uint32Array([options.width, options.height, safeCount, 0]));
  };
  writeParams(options.triangleCount);
  return {
    shader,
    pipeline: depthPipeline,
    indirectArgsBuffer: options.indirectArgsBuffer,
    updateTriangleCount: writeParams,
    dispatch(pass, indirectBuffer = options.indirectArgsBuffer) {
      if (destroyed) return;
      const steps: Array<[unknown, unknown]> = [[depthPipeline, depthGroup], [idPipeline, idGroup]];
      if (setupPipeline) steps.unshift([setupPipeline, setupGroup]);
      for (const [pipeline, group] of steps) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroupsIndirect(indirectBuffer, options.indirectOffset || 0);
      }
    },
    merge(pass) {
      if (destroyed || !device.createRenderPipeline) return;
      if (!mergePipeline) {
        const merge = device.createShaderModule({ label: "gosx-sw-raster-merge", code: generateSWMergeWGSL() });
        mergePipeline = device.createRenderPipeline({
          label: "gosx-sw-raster-merge",
          layout: "auto",
          vertex: { module: merge, entryPoint: "mergeVertex" },
          fragment: { module: merge, entryPoint: "mergeFragment", targets: [{ format: "rg32uint" }] },
          primitive: { topology: "triangle-list" },
          depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
        });
        mergeGroup = bind(mergePipeline, [options.triangleBuffer, options.depthBuffer, paramsBuffer, options.visBuffer]);
      }
      pass.setPipeline(mergePipeline);
      pass.setBindGroup(0, mergeGroup);
      pass.draw(3);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      paramsBuffer.destroy?.();
    },
  };
}
