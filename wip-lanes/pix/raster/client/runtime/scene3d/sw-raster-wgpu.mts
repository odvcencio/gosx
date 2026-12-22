// Compute rasterizer for meshlets whose triangles are only a few pixels wide.
// The cull pass lists them; setup turns each into screen-space triangles; two
// raster passes find the nearest one per pixel; merge draws the result into
// the visibility and depth textures with a depth test, so the shading pass
// sees one visibility buffer.
//
// WebGPU has no 64-bit atomics, so one word cannot hold depth and a triangle.
// The first pass keeps the nearest depth, the second the triangle at that depth.
//
// Coverage follows the hardware's rules, or a pixel on an edge that a hardware
// and a software triangle share belongs to neither: vertices snap to the
// hardware's sub-pixel grid, edge tests are exact integers, a sample on an edge belongs to the
// triangle whose top or left edge it is, and samples sit at the standard
// multisample positions. Both buffers hold one word per sample.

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
  // Samples per pixel of the visibility target: 1 or 4.
  samples?: number;
  triangleCount: number;
  enableSubgroups?: boolean;
  enableF16?: boolean;
  // Called when the drawing would differ if done again, so that a still scene is.
  onChange?: () => void;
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
  coarse: u32, // bits of 1/256 pixel that the hardware drops when it snaps
};
`;

// The hardware's sample positions within a pixel, in 1/256 of a pixel.
const SAMPLE_POSITIONS: Record<number, string> = {
  1: "vec2i(128, 128)",
  4: "vec2i(96, 32), vec2i(224, 96), vec2i(32, 160), vec2i(160, 224)",
};

const rasterBody = (useF16: boolean, samples: number): string => `${RASTER_DECLARATIONS}
@group(0) @binding(0) var<storage, read> triangles: array<RasterTriangle>;
@group(0) @binding(1) var<storage, read_write> depthBuffer: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> params: RasterParams;
@group(0) @binding(3) var<storage, read_write> visBuffer: array<atomic<u32>>;
fn snap(p: vec2f) -> vec2i {
  return vec2i(floor(p * f32(256u >> params.coarse) + vec2f(0.5))) << vec2u(params.coarse);
}
// Exact for a triangle under 181 pixels wide: the products may wrap, their
// difference does not. The cull pass lists no larger meshlet.
fn edge(a: vec2i, b: vec2i, p: vec2i) -> i32 {
  return (p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x);
}
// The least value that is inside: zero on a top or left edge, else one.
fn threshold(a: vec2i, b: vec2i) -> i32 {
  return select(1, 0, b.y > a.y || (b.y == a.y && b.x < a.x));
}
fn scan(triIndex: u32, writeID: bool) {
  if (triIndex >= params.triangleCount) { return; }
  let tri = triangles[triIndex];
  let p0 = snap(tri.a.xy);
  let p1 = snap(tri.b.xy);
  let p2 = snap(tri.c.xy);
  // Front faces have positive area here; hardware culls the rest too.
  let area = edge(p0, p1, p2);
  if (area <= 0) { return; }
  let minX = max(0, min(p0.x, min(p1.x, p2.x)) >> 8u);
  let maxX = min(i32(params.viewport.x) - 1, max(p0.x, max(p1.x, p2.x)) >> 8u);
  let minY = max(0, min(p0.y, min(p1.y, p2.y)) >> 8u);
  let maxY = min(i32(params.viewport.y) - 1, max(p0.y, max(p1.y, p2.y)) >> 8u);
  let least = vec3i(threshold(p1, p2), threshold(p2, p0), threshold(p0, p1));
  var positions = array<vec2i, ${samples}>(${SAMPLE_POSITIONS[samples]});
  // f16 is too coarse for edge functions; it only carries the exact numerator.
  let reciprocalArea = ${useF16 ? "f32(f16(1.0))" : "1.0"} / f32(area);
  for (var y = minY; y <= maxY; y = y + 1) {
    for (var x = minX; x <= maxX; x = x + 1) {
      for (var s = 0u; s < ${samples}u; s = s + 1u) {
        let at = vec2i(x, y) * 256 + positions[s];
        let e = vec3i(edge(p1, p2, at), edge(p2, p0, at), edge(p0, p1, at));
        if (any(e < least)) { continue; }
        let depth = dot(vec3f(e), vec3f(tri.a.z, tri.b.z, tri.c.z)) * reciprocalArea;
        if (depth < 0.0 || depth > 1.0) { continue; }
        // Inverted, so atomicMax keeps the nearest and a cleared word is empty.
        let depthKey = 0xffffffffu - bitcast<u32>(depth);
        let pixelIndex = (u32(y) * params.viewport.x + u32(x)) * ${samples}u + s;
        if (!writeID) {
          atomicMax(&depthBuffer[pixelIndex], depthKey);
        } else if (atomicLoad(&depthBuffer[pixelIndex]) == depthKey) {
          atomicMax(&visBuffer[pixelIndex], triIndex + 1u);
        }
      }
    }
  }
}
@compute @workgroup_size(64, 1, 1)
fn rasterizeDepth(@builtin(global_invocation_id) gid: vec3u) { scan(gid.x, false); }
@compute @workgroup_size(64, 1, 1)
fn rasterizeID(@builtin(global_invocation_id) gid: vec3u) { scan(gid.x, true); }
`;

export function generateSWRasterWGSL(options: { subgroups?: boolean; f16?: boolean; samples?: number } = {}): string {
  const enables: string[] = [];
  if (options.subgroups) enables.push("enable subgroups;");
  if (options.f16) enables.push("enable f16;");
  return `${enables.join("\n")}\n${rasterBody(options.f16 === true, options.samples === 4 ? 4 : 1)}`;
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

export function generateSWMergeWGSL(samples = 1): string {
  return `${RASTER_DECLARATIONS}
@group(0) @binding(0) var<storage, read> triangles: array<RasterTriangle>;
@group(0) @binding(1) var<storage, read> depthBuffer: array<u32>;
@group(0) @binding(2) var<uniform> params: RasterParams;
@group(0) @binding(3) var<storage, read> visBuffer: array<u32>;
struct Merged { @location(0) vis: vec4u, @builtin(frag_depth) depth: f32 };
@vertex fn mergeVertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[i], 0.0, 1.0);
}
@fragment fn mergeFragment(@builtin(position) position: vec4f, @builtin(sample_index) s: u32) -> Merged {
  let pixelIndex = (u32(position.y) * params.viewport.x + u32(position.x)) * ${samples}u + s;
  let id = visBuffer[pixelIndex];
  if (id == 0u) { discard; }
  let tri = triangles[id - 1u];
  return Merged(vec4u(tri.metadata.x & 0xffffu, tri.metadata.x >> 16u, tri.metadata.y, 1u), bitcast<f32>(0xffffffffu - depthBuffer[pixelIndex]));
}
`;
}

export const WGSL_SW_RASTER_SCALAR = generateSWRasterWGSL();
export const WGSL_SW_RASTER_SUBGROUPS = generateSWRasterWGSL({ subgroups: true });
export const WGSL_SW_RASTER_F16 = generateSWRasterWGSL({ f16: true });
export const WGSL_SW_RASTER_SUBGROUPS_F16 = generateSWRasterWGSL({ subgroups: true, f16: true });

const coarseness = new WeakMap<object, { bits?: number; probe: Promise<number> }>();

// Most GPUs snap vertices to 1/256 of a pixel; SwiftShader and some mobile ones
// to 1/16. WebGPU does not say which, so draw one pixel with an edge 1/64 past
// its centre: it is covered only if that edge snapped back onto the centre.
function probeCoarseness(device: any): { bits?: number; probe: Promise<number> } {
  let result = coarseness.get(device);
  if (result) return result;
  const probe = (async () => {
    const module = device.createShaderModule({ label: "gosx-sw-raster-probe", code: `
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f, 3>(vec2f(0.03125, -3.0), vec2f(5.0, 0.0), vec2f(0.03125, 3.0))[i], 0.0, 1.0);
}
@fragment fn f() -> @location(0) vec4f { return vec4f(1.0); }` });
    const pipeline = device.createRenderPipeline({ label: "gosx-sw-raster-probe", layout: "auto",
      vertex: { module, entryPoint: "v" }, fragment: { module, entryPoint: "f", targets: [{ format: "rgba8unorm" }] } });
    const texture = device.createTexture({ size: [1, 1], format: "rgba8unorm", usage: 0x01 | 0x10 }); // copy source, attachment
    const readback = device.createBuffer({ label: "gosx-sw-raster-probe", size: 256, usage: 0x01 | BUFFER_COPY_DST }); // map read
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: texture.createView(), loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(pipeline);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer({ texture }, { buffer: readback, bytesPerRow: 256 }, [1, 1]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(1); // read
    const covered = new Uint8Array(readback.getMappedRange())[0]! > 0;
    readback.destroy();
    texture.destroy();
    return covered ? 4 : 0;
  })().catch(() => 0); // a lost device draws nothing anyway
  const entry: { bits?: number; probe: Promise<number> } = { probe };
  void probe.then((bits) => { entry.bits = bits; });
  coarseness.set(device, entry);
  return entry;
}

const BUFFER_COPY_DST = 0x08;
const BUFFER_UNIFORM = 0x40;

export function createSWRasterWGPUController(
  device: SWRasterWGPUDevice,
  options: SWRasterWGPUOptions,
): SWRasterWGPUController {
  const features = device.features;
  const useSubgroups = options.enableSubgroups === true && features?.has("subgroups") === true;
  const useF16 = options.enableF16 === true && features?.has("shader-f16") === true;
  const samples = options.samples === 4 ? 4 : 1;
  const shader = generateSWRasterWGSL({ subgroups: useSubgroups, f16: useF16, samples });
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
  const grid = "createCommandEncoder" in device ? probeCoarseness(device) : null;
  let coarse = grid?.bits ?? 0;
  let listed = 0;
  const writeParams = (count: number): void => {
    listed = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    device.queue.writeBuffer(paramsBuffer, 0, new Uint32Array([options.width, options.height, listed, coarse]));
  };
  writeParams(options.triangleCount);
  void grid?.probe.then((bits) => {
    if (destroyed || bits === coarse) return;
    coarse = bits;
    writeParams(listed);
    options.onChange?.();
  });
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
        const merge = device.createShaderModule({ label: "gosx-sw-raster-merge", code: generateSWMergeWGSL(samples) });
        mergePipeline = device.createRenderPipeline({
          label: "gosx-sw-raster-merge",
          layout: "auto",
          vertex: { module: merge, entryPoint: "mergeVertex" },
          fragment: { module: merge, entryPoint: "mergeFragment", targets: [{ format: "rgba16uint" }] },
          primitive: { topology: "triangle-list" },
          multisample: { count: samples },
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
