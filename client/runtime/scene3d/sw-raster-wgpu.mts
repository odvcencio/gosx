export interface SWRasterBuffer {
  destroy?: () => void;
}

export interface SWRasterComputePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroupsIndirect(buffer: SWRasterBuffer, offset: number): void;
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
  createBuffer(descriptor: { label: string; size: number; usage: number }): SWRasterBuffer;
  createBindGroup(descriptor: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: SWRasterBuffer } }>;
  }): unknown;
}

export interface SWRasterWGPUOptions {
  triangleBuffer: SWRasterBuffer;
  visBuffer: SWRasterBuffer;
  indirectArgsBuffer: SWRasterBuffer;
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
  destroy(): void;
}

const rasterBody = (useF16: boolean): string => `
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
@group(0) @binding(0) var<storage, read> triangles: array<RasterTriangle>;
@group(0) @binding(1) var<storage, read_write> visBuffer: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> params: RasterParams;
fn edge(a: vec2f, b: vec2f, p: vec2f) -> f32 {
  return (p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x);
}
@compute @workgroup_size(64, 1, 1)
fn rasterize(@builtin(global_invocation_id) gid: vec3u) {
  let triIndex = gid.x;
  if (triIndex >= params.triangleCount) { return; }
  let tri = triangles[triIndex];
  let p0 = tri.a.xy;
  let p1 = tri.b.xy;
  let p2 = tri.c.xy;
  let area = edge(p0, p1, p2);
  if (abs(area) < 0.000001) { return; }
  let minX = max(0, i32(floor(min(p0.x, min(p1.x, p2.x)))));
  let maxX = min(i32(params.viewport.x) - 1, i32(ceil(max(p0.x, max(p1.x, p2.x)))));
  let minY = max(0, i32(floor(min(p0.y, min(p1.y, p2.y)))));
  let maxY = min(i32(params.viewport.y) - 1, i32(ceil(max(p0.y, max(p1.y, p2.y)))));
  ${useF16 ? "let reciprocalArea = f32(f16(1.0) / f16(area));" : "let reciprocalArea = 1.0 / area;"}
  for (var y = minY; y <= maxY; y = y + 1) {
    for (var x = minX; x <= maxX; x = x + 1) {
      let pixel = vec2f(f32(x) + 0.5, f32(y) + 0.5);
      let e0 = edge(p1, p2, pixel);
      let e1 = edge(p2, p0, pixel);
      let e2 = edge(p0, p1, pixel);
      let inside = (e0 >= 0.0 && e1 >= 0.0 && e2 >= 0.0) || (e0 <= 0.0 && e1 <= 0.0 && e2 <= 0.0);
      if (inside) {
        let w0 = e0 * reciprocalArea;
        let w1 = e1 * reciprocalArea;
        let w2 = e2 * reciprocalArea;
        let depth = clamp(w0 * tri.a.z + w1 * tri.b.z + w2 * tri.c.z, 0.0, 1.0);
        // Invert depth so atomicMax selects the nearest fragment; the low 16 bits carry visID.
        let depthKey = 0x0000ffffu - u32(round(depth * 65535.0));
        let packed = (depthKey << 16u) | (tri.metadata.x & 0xffffu);
        let pixelIndex = u32(y) * params.viewport.x + u32(x);
        atomicMax(&visBuffer[pixelIndex], packed);
      }
    }
  }
}
`;

export function generateSWRasterWGSL(options: { subgroups?: boolean; f16?: boolean } = {}): string {
  const enables: string[] = [];
  if (options.subgroups) enables.push("enable subgroups;");
  if (options.f16) enables.push("enable f16;");
  return `${enables.join("\n")}\n${rasterBody(options.f16 === true)}`;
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
  const pipeline = device.createComputePipeline({
    label: "gosx-sw-microtriangle-raster",
    layout: "auto",
    compute: { module, entryPoint: "rasterize" },
  });
  const paramsBuffer = device.createBuffer({
    label: "gosx-sw-microtriangle-raster-params",
    size: 16,
    usage: BUFFER_UNIFORM | BUFFER_COPY_DST,
  });
  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: options.triangleBuffer } },
      { binding: 1, resource: { buffer: options.visBuffer } },
      { binding: 2, resource: { buffer: paramsBuffer } },
    ],
  });
  let destroyed = false;
  const writeParams = (count: number): void => {
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    device.queue.writeBuffer(paramsBuffer, 0, new Uint32Array([options.width, options.height, safeCount, 0]));
  };
  writeParams(options.triangleCount);
  return {
    shader,
    pipeline,
    indirectArgsBuffer: options.indirectArgsBuffer,
    updateTriangleCount: writeParams,
    dispatch(pass, indirectBuffer = options.indirectArgsBuffer) {
      if (destroyed) return;
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroupsIndirect(indirectBuffer, 0);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      paramsBuffer.destroy?.();
    },
  };
}
