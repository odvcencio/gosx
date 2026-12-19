import { parseSplatPLY, type ParsedSplatCloud } from './splat-ply.ts';
import { createWebGPUSplatPass } from './splat-wgpu.ts';
import { createWebGLSplatPass, type SplatCameraUniforms } from './splat-gl.ts';

export type SplatBackendKind = 'webgpu' | 'webgl2' | 'microcosm-http' | 'none';
export type SplatUpAxis = 'y' | '-y' | 'z' | '-z';

/** JSON-compatible form of scene.SplatIR together with its scene node identity and transform. */
export interface SplatNodeSnapshot {
  id: string;
  src: string;
  upAxis?: SplatUpAxis;
  opacity?: number;
  shDegree?: number;
  tint?: string;
  clipMin?: [number, number, number];
  clipMax?: [number, number, number];
  pointScale?: number;
  relight?: boolean | Record<string, unknown>;
  visible?: boolean;
  deformable?: { enabled?: boolean; youngsModulus?: number; poissonRatio?: number; density?: number; floorY?: number; gridRes?: number; modelUrl?: string; weightUrl?: string };
  transform?: {
    x?: number; y?: number; z?: number;
    rotationX?: number; rotationY?: number; rotationZ?: number;
    scaleX?: number; scaleY?: number; scaleZ?: number;
    position?: [number, number, number];
    rotation?: [number, number, number] | [number, number, number, number];
    scale?: [number, number, number];
  };
  // Flat transform fields are accepted for the SplatIR compatibility payload.
  x?: number; y?: number; z?: number;
  rotationX?: number; rotationY?: number; rotationZ?: number;
  scaleX?: number; scaleY?: number; scaleZ?: number;
}

export interface SplatCameraState {
  viewMatrix: ArrayLike<number>;
  projMatrix: ArrayLike<number>;
  viewProjMatrix?: ArrayLike<number>;
  viewport: ArrayLike<number>;
  upAxis?: SplatUpAxis;
  /** Optional focal length in pixels; defaults to half the viewport dimensions. */
  focal?: ArrayLike<number>;
}

export interface SplatBackendCapabilities {
  gpuDevice?: unknown | null;
  webgl2?: unknown | null;
  microcosmEndpoint?: string;
}

export function selectSplatBackend(capabilities: SplatBackendCapabilities): SplatBackendKind {
  if (capabilities.gpuDevice) return 'webgpu';
  if (capabilities.webgl2) return 'webgl2';
  if (capabilities.microcosmEndpoint) return 'microcosm-http';
  return 'none';
}

/** Compose a column-major model matrix from a position, quaternion [x,y,z,w], and scale. */
export function composeTransformMatrix(
  position: ArrayLike<number>, rotationQuat: ArrayLike<number>, scale: ArrayLike<number>,
): Float32Array {
  const x = rotationQuat[0] || 0, y = rotationQuat[1] || 0, z = rotationQuat[2] || 0, w = rotationQuat[3] ?? 1;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const sx = scale[0] ?? 1, sy = scale[1] ?? 1, sz = scale[2] ?? 1;
  return new Float32Array([
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    position[0] ?? 0, position[1] ?? 0, position[2] ?? 0, 1,
  ]);
}

/** Convert a parsed cloud to the requested up-axis without modifying the cached source cloud. */
export function reorientGaussianSplats(scene: ParsedSplatCloud, upAxis: SplatUpAxis = 'y'): ParsedSplatCloud {
  if (upAxis === 'y') return scene;
  const result: ParsedSplatCloud = {
    ...scene, positions: scene.positions.slice(), scales: scene.scales.slice(), quats: scene.quats.slice(),
    colors: scene.colors.slice(), opacities: scene.opacities.slice(), shRest: scene.shRest?.slice() ?? null,
    center: [...scene.center],
  };
  const axisQuat: [number, number, number, number] = upAxis === '-y' ? [0, 1, 0, 0]
    : upAxis === 'z' ? [Math.SQRT1_2, -Math.SQRT1_2, 0, 0] : [Math.SQRT1_2, Math.SQRT1_2, 0, 0];
  for (let i = 0; i < scene.count; i++) {
    const at = i * 3, x = scene.positions[at], y = scene.positions[at + 1], z = scene.positions[at + 2];
    if (upAxis === '-y') result.positions.set([x, -y, -z], at);
    else if (upAxis === 'z') result.positions.set([x, z, -y], at);
    else result.positions.set([x, -z, y], at);
    const q = [scene.quats[i * 4], scene.quats[i * 4 + 1], scene.quats[i * 4 + 2], scene.quats[i * 4 + 3]];
    const [aw, ax, ay, az] = axisQuat;
    result.quats.set([
      aw * q[0] - ax * q[1] - ay * q[2] - az * q[3],
      aw * q[1] + ax * q[0] + ay * q[3] - az * q[2],
      aw * q[2] - ax * q[3] + ay * q[0] + az * q[1],
      aw * q[3] + ax * q[2] - ay * q[1] + az * q[0],
    ], i * 4);
  }
  result.center = upAxis === '-y' ? [scene.center[0], -scene.center[1], -scene.center[2]]
    : upAxis === 'z' ? [scene.center[0], scene.center[2], -scene.center[1]] : [scene.center[0], -scene.center[2], scene.center[1]];
  return result;
}

export interface SplatRenderPass {
  render(...args: any[]): void;
  prepareFrame?(encoder: any, camera: SplatCameraUniforms, viewProj: ArrayLike<number>, view: ArrayLike<number>, count?: number): void;
  setExternalSplatBuffer?(buffer: any): void;
  dispose?(): void;
}
export interface Scene3DSplatControllerOptions {
  fetchFn?: typeof fetch;
  microcosmEndpoint?: string;
  gpu?: any;
  gl?: any;
  canvas?: any;
  format?: string;
  depthFormat?: string;
  device?: any;
  createWebGPURenderer?: (device: any, cloud: ParsedSplatCloud) => SplatRenderPass;
  createWebGL2Renderer?: (gl: any, cloud: ParsedSplatCloud) => SplatRenderPass;
}

interface ActiveSplat { node: SplatNodeSnapshot; source?: string; cloud?: ParsedSplatCloud; pass?: SplatRenderPass; preparing?: Promise<void>; }
interface Inflight { controller: AbortController; promise: Promise<ArrayBuffer>; }

function quaternionFromEuler(x: number, y: number, z: number): [number, number, number, number] {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3];
}
function quaternionForNode(node: SplatNodeSnapshot): [number, number, number, number] {
  const t = node.transform ?? {};
  const rotation = t.rotation;
  if (rotation?.length === 4) return [rotation[0], rotation[1], rotation[2], rotation[3]];
  return quaternionFromEuler(
    t.rotationX ?? node.rotationX ?? rotation?.[0] ?? 0,
    t.rotationY ?? node.rotationY ?? rotation?.[1] ?? 0,
    t.rotationZ ?? node.rotationZ ?? rotation?.[2] ?? 0,
  );
}
function nodeMatrix(node: SplatNodeSnapshot): Float32Array {
  const t = node.transform ?? {};
  const position = t.position ?? [t.x ?? node.x ?? 0, t.y ?? node.y ?? 0, t.z ?? node.z ?? 0];
  const quat = quaternionForNode(node);
  const scale = t.scale ?? [t.scaleX ?? node.scaleX ?? 1, t.scaleY ?? node.scaleY ?? 1, t.scaleZ ?? node.scaleZ ?? 1];
  return composeTransformMatrix(position, quat, scale);
}
function applyMatrix(cloud: ParsedSplatCloud, matrix: Float32Array, modelQuat: ArrayLike<number>): ParsedSplatCloud {
  const transformed = { ...cloud, positions: cloud.positions.slice(), scales: cloud.scales.slice(), quats: cloud.quats.slice(), center: [...cloud.center] as [number, number, number] };
  for (let i = 0; i < cloud.count; i++) {
    const j = i * 3, x = cloud.positions[j], y = cloud.positions[j + 1], z = cloud.positions[j + 2];
    transformed.positions.set([matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12], matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13], matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]], j);
    transformed.scales[j] *= Math.hypot(matrix[0], matrix[1], matrix[2]);
    transformed.scales[j + 1] *= Math.hypot(matrix[4], matrix[5], matrix[6]);
    transformed.scales[j + 2] *= Math.hypot(matrix[8], matrix[9], matrix[10]);
    const w = cloud.quats[i * 4], qx = cloud.quats[i * 4 + 1], qy = cloud.quats[i * 4 + 2], qz = cloud.quats[i * 4 + 3];
    const mx = modelQuat[0], my = modelQuat[1], mz = modelQuat[2], mw = modelQuat[3];
    transformed.quats.set([
      mw * w - mx * qx - my * qy - mz * qz,
      mw * qx + mx * w + my * qz - mz * qy,
      mw * qy - mx * qz + my * w + mz * qx,
      mw * qz + mx * qy - my * qx + mz * w,
    ], i * 4);
  }
  const x = cloud.center[0], y = cloud.center[1], z = cloud.center[2];
  transformed.center = [matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12], matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13], matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]];
  return transformed;
}

export class Scene3DSplatController {
  private readonly nodes = new Map<string, ActiveSplat>();
  private readonly buffers = new Map<string, ArrayBuffer>();
  private readonly parsed = new Map<string, ParsedSplatCloud>();
  private readonly inflight = new Map<string, Inflight>();
  private readonly fetchFn: typeof fetch;
  private readonly options: Scene3DSplatControllerOptions;
  private backend: SplatBackendKind = 'none';
  private rendererContext: any;
  private sharedPass: any = null;
  private lastRenderMS = 0;
  private disposed = false;

  constructor(options: Scene3DSplatControllerOptions = {}) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? globalThis.fetch?.bind(globalThis);
    if (!this.fetchFn) throw new Error('Scene3DSplatController requires fetch');
    this.setBackendContext(options);
  }

  setBackendContext(ctx: { device?: any; gl?: any; format?: string; depthFormat?: string; microcosmEndpoint?: string }): boolean {
    if (this.disposed) return false;
    if (ctx.format) this.options.format = ctx.format;
    if (ctx.depthFormat) this.options.depthFormat = ctx.depthFormat;
    if (ctx.microcosmEndpoint) this.options.microcosmEndpoint = ctx.microcosmEndpoint;
    if (ctx.device) {
      const changed = this.backend !== 'webgpu' || this.rendererContext !== ctx.device;
      this.options.device = ctx.device;
      this.rendererContext = ctx.device;
      this.backend = 'webgpu';
      if (changed) for (const entry of this.nodes.values()) this.releasePass(entry);
      return changed;
    }
    if (ctx.gl && !this.options.gpu) {
      const changed = this.backend !== 'webgl2' || this.rendererContext !== ctx.gl;
      this.options.gl = ctx.gl;
      this.rendererContext = ctx.gl;
      this.backend = 'webgl2';
      if (changed) for (const entry of this.nodes.values()) this.releasePass(entry);
      return changed;
    }
    if (ctx.microcosmEndpoint && this.backend === 'none') {
      this.backend = 'microcosm-http';
      return true;
    }
    return false;
  }

  preloadVisible(onReady?: () => void): void {
    if (this.disposed || this.backend === 'none' || this.backend === 'microcosm-http') return;
    const visible = [...this.nodes.values()].filter((entry) => entry.node.visible !== false);
    if (visible.length === 0) return;
    void Promise.all(visible.map((entry) => this.prepare(entry))).then(() => onReady?.()).catch(() => {});
  }

  async initRenderer(): Promise<SplatBackendKind> {
    if (this.options.device) {
      this.setBackendContext({ device: this.options.device });
      return this.backend;
    }
    const root = globalThis as any;
    const gpu = this.options.gpu ?? root.navigator?.gpu;
    let device: any = null;
    if (gpu) {
      try {
        const adapter = await gpu.requestAdapter?.();
        device = adapter?.requestDevice ? await adapter.requestDevice() : gpu.device ?? null;
      } catch { device = null; }
    }
    const canvas = this.options.canvas;
    const gl = this.options.gl ?? canvas?.getContext?.('webgl2') ?? (typeof root.WebGL2RenderingContext !== 'undefined' ? undefined : null);
    this.rendererContext = device ?? gl;
    this.backend = selectSplatBackend({ gpuDevice: device, webgl2: gl, microcosmEndpoint: this.options.microcosmEndpoint });
    return this.backend;
  }

  attachSharedPass(pass: any): void { this.sharedPass = pass; }

  syncFromSceneIR(splats: SplatNodeSnapshot[], onReady?: () => void): void {
    const incoming = new Set(splats.map((s) => s.id));
    for (const id of this.nodes.keys()) if (!incoming.has(id)) this.removeNode(id);
    for (const splat of splats) this.upsertNode(splat);
    this.preloadVisible(onReady);
  }

  getVisibleEntries(): Array<{ node: SplatNodeSnapshot; cloud?: ParsedSplatCloud; pass?: SplatRenderPass }> {
    return [...this.nodes.values()].filter((entry) => entry.node.visible !== false);
  }
  getActiveEntry(id?: string): any { return id ? this.nodes.get(id) : this.getVisibleEntries()[0]; }
  get backendKind(): SplatBackendKind { return this.backend; }
  get lastRenderDurationMS(): number { return this.lastRenderMS; }

  upsertNode(node: SplatNodeSnapshot): void {
    if (this.disposed) return;
    if (!node.id || !node.src) throw new Error('Splat node requires id and src');
    const previous = this.nodes.get(node.id);
    const merged = { ...previous?.node, ...node, transform: node.transform ? { ...previous?.node.transform, ...node.transform } : previous?.node.transform };
    const srcChanged = previous?.node.src !== merged.src;
    const oldTransform = previous ? JSON.stringify(previous.node.transform ?? [previous.node.x, previous.node.y, previous.node.z, previous.node.rotationX, previous.node.rotationY, previous.node.rotationZ, previous.node.scaleX, previous.node.scaleY, previous.node.scaleZ]) : '';
    const newTransform = JSON.stringify(merged.transform ?? [merged.x, merged.y, merged.z, merged.rotationX, merged.rotationY, merged.rotationZ, merged.scaleX, merged.scaleY, merged.scaleZ]);
    if (previous && (srcChanged || oldTransform !== newTransform || previous.node.upAxis !== merged.upAxis)) this.releasePass(previous);
    const entry: ActiveSplat = previous && !srcChanged && previous.node.upAxis === merged.upAxis ? { ...previous, node: merged } : { node: merged };
    this.nodes.set(node.id, entry);
    if (srcChanged && previous && ![...this.nodes.values()].some((n) => n !== entry && n.node.src === previous.node.src)) this.inflight.get(previous.node.src)?.controller.abort();
  }

  removeNode(id: string): void {
    const previous = this.nodes.get(id);
    if (!previous) return;
    this.releasePass(previous);
    this.nodes.delete(id);
    if (![...this.nodes.values()].some((n) => n.node.src === previous.node.src)) this.inflight.get(previous.node.src)?.controller.abort();
  }

  private releasePass(entry: ActiveSplat): void { entry.pass?.dispose?.(); entry.pass = undefined; entry.cloud = undefined; entry.source = undefined; }

  private loadBuffer(src: string): Promise<ArrayBuffer> {
    const cached = this.buffers.get(src);
    if (cached) return Promise.resolve(cached);
    const pending = this.inflight.get(src);
    if (pending) return pending.promise;
    const controller = new AbortController();
    const promise = this.fetchFn(src, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(`Failed to fetch splat ${src}: ${response.status}`);
      const buffer = await response.arrayBuffer();
      this.buffers.set(src, buffer);
      return buffer;
    }).finally(() => { if (this.inflight.get(src)?.promise === promise) this.inflight.delete(src); });
    this.inflight.set(src, { controller, promise });
    return promise;
  }

  private async prepare(entry: ActiveSplat): Promise<void> {
    if (entry.preparing) return entry.preparing;
    const operation = this.prepareEntry(entry);
    entry.preparing = operation;
    try { await operation; } finally { if (entry.preparing === operation) entry.preparing = undefined; }
  }

  private async prepareEntry(entry: ActiveSplat): Promise<void> {
    const node = entry.node;
    if (node.visible === false || this.backend === 'none' || this.backend === 'microcosm-http') return;
    if (entry.pass && entry.source === node.src) return;
    const bytes = await this.loadBuffer(node.src);
    if (this.disposed || !this.nodes.has(node.id) || this.nodes.get(node.id) !== entry) return;
    const parsed = this.parsed.get(node.src) ?? parseSplatPLY(bytes);
    this.parsed.set(node.src, parsed);
    entry.cloud = applyMatrix(reorientGaussianSplats(parsed, node.upAxis ?? 'y'), nodeMatrix(node), quaternionForNode(node));
    if (node.relight) {
      const relightApi = (globalThis as any).window?.__gosx_scene3d_splat_relight_api;
      if (typeof relightApi?.relightSplat === 'function') {
        try {
          const relit = await relightApi.relightSplat({ node, cloud: entry.cloud, device: this.rendererContext, backend: this.backend });
          if (relit && typeof relit === 'object' && relit.positions) entry.cloud = relit as ParsedSplatCloud;
        } catch { /* Optional relighting must not prevent regular splat rendering. */ }
      }
    }
    entry.source = node.src;
    if (this.backend === 'webgpu') {
      const factory = this.options.createWebGPURenderer ?? ((device, cloud) => createWebGPUSplatPass(device, this.options.format ?? 'bgra8unorm', cloud, this.options.depthFormat));
      entry.pass = factory(this.rendererContext, entry.cloud);
    } else {
      const factory = this.options.createWebGL2Renderer ?? ((gl, cloud) => createWebGLSplatPass(gl, cloud));
      entry.pass = factory(this.rendererContext, entry.cloud);
    }
  }

  async render(camera: SplatCameraState, target?: any, encoder?: any): Promise<void> {
    if (this.disposed) return;
    const started = performanceNow();
    if (this.backend === 'microcosm-http') {
      const endpoint = this.options.microcosmEndpoint!.replace(/\/$/, '');
      await this.fetchFn(`${endpoint}/v1/render`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ splats: [...this.nodes.values()].map(({ node }) => node), camera }) });
    } else if (this.backend !== 'none') {
      const visible = [...this.nodes.values()].filter((entry) => entry.node.visible !== false);
      await Promise.all(visible.map((entry) => this.prepare(entry)));
      const uniforms = buildCameraUniforms(camera);
      const renderTarget = target ?? this.sharedPass;
      const prepareEncoder = encoder ?? (typeof renderTarget?.beginComputePass === 'function' ? renderTarget : undefined);
      for (const entry of visible) {
        if (entry.pass) {
          if (this.backend === 'webgpu') {
            entry.pass.prepareFrame?.(prepareEncoder, uniforms, uniforms.viewProj, uniforms.view, entry.cloud?.count);
            entry.pass.render(renderTarget, uniforms, entry.cloud?.count);
          } else entry.pass.render(uniforms);
        }
      }
    }
    this.lastRenderMS = performanceNow() - started;
  }

  prepareWebGPUSync(encoder: any, camera: SplatCameraState, _opts: any = {}): void {
    const uniforms = buildCameraUniforms(camera);
    for (const entry of this.getVisibleEntries()) if (entry.pass) entry.pass.prepareFrame?.(encoder, uniforms, uniforms.viewProj, uniforms.view, entry.cloud?.count);
  }

  drawWebGPUSync(pass: any, camera: SplatCameraState, opts: any = {}): void {
    const uniforms = buildCameraUniforms(camera);
    for (const entry of this.getVisibleEntries()) entry.pass?.render(pass, uniforms, entry.cloud?.count, opts);
  }

  drawWebGLSync(_gl: any, camera: SplatCameraState): void {
    const uniforms = buildCameraUniforms(camera, false);
    for (const entry of this.getVisibleEntries()) entry.pass?.render(uniforms);
  }

  stats(): { backend: SplatBackendKind; cachedAssets: number; activeNodes: number; totalSplats: number; lastRenderMS: number } {
    return { backend: this.backend, cachedAssets: this.buffers.size, activeNodes: this.nodes.size,
      totalSplats: [...this.nodes.values()].reduce((sum, entry) => sum + (entry.cloud?.count ?? 0), 0), lastRenderMS: this.lastRenderMS };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.nodes.values()) this.releasePass(entry);
    this.nodes.clear();
    for (const request of this.inflight.values()) request.controller.abort();
    this.inflight.clear();
    this.buffers.clear();
    this.parsed.clear();
    this.rendererContext = null;
    this.sharedPass = null;
    this.backend = 'none';
  }
}

function buildCameraUniforms(camera: SplatCameraState, useViewProj = true): SplatCameraUniforms {
  const view = Array.from(camera.viewMatrix), proj = Array.from(camera.projMatrix);
  const viewProj = useViewProj && camera.viewProjMatrix ? Array.from(camera.viewProjMatrix) : multiply4(proj, view);
  const viewport: [number, number] = [camera.viewport[0] ?? 1, camera.viewport[1] ?? 1];
  const focal: [number, number] = camera.focal
    ? [Number(camera.focal[0] ?? 0), Number(camera.focal[1] ?? 0)]
    : [0.5 * viewport[0] * Math.abs(proj[0] || 1), 0.5 * viewport[1] * Math.abs(proj[5] || 1)];
  return { view, viewProj, focal, viewport };
}

function multiply4(a: number[], b: number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++)
    for (let k = 0; k < 4; k++) out[col * 4 + row] += a[k * 4 + row] * b[col * 4 + k];
  return out;
}
function performanceNow(): number { return globalThis.performance?.now?.() ?? Date.now(); }

export { parseSplatPLY };
export type { ParsedSplatCloud } from './splat-ply.ts';
