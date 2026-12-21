// The frame graph is browser-owned. No dependency on G1's Go scene types.
type LitBackend = "webgpu" | "webgl2";
type LitBackendPreference = LitBackend | "auto";
type LitFormat = "rgba8unorm" | "rg8unorm" | "r8unorm" | "rgba16float" | "rg16float" | "r16float" | "rgba32float" | "r32float" | "depth24plus" | "rg11b10ufloat";
interface LitConfig {
  width: number; height: number;
  backend: LitBackendPreference;
  scaling: "pixel-perfect" | "fill" | "stretch";
  clearColor: readonly [number, number, number, number];
}
interface LitFacts {
  backend: LitBackend; floatTargets: boolean; maxTextureSize: number;
  maxTextures: number; rg11b10Renderable: boolean;
}
interface LitTargetSpec { width: number; height: number; format: LitFormat; sampledOnly?: boolean }
interface LitTexture {
  createView(): object; destroy(): void;
}
interface LitGPUBuffer {
  mapAsync(mode: number): Promise<void>; getMappedRange(): ArrayBuffer;
  unmap(): void; destroy(): void;
}
interface LitGPUPipeline { getBindGroupLayout(index: number): object }
interface LitGPUPass {
  setPipeline(pipeline: LitGPUPipeline): void; setBindGroup(index: number, group: object): void;
  draw(count: number): void; end(): void;
}
interface LitGPUEncoder {
  beginRenderPass(descriptor: object): LitGPUPass;
  copyTextureToBuffer(source: object, destination: object, size: object): void;
  finish(): object;
}
interface LitGPUDevice {
  features: ReadonlySet<string>;
  limits: { maxTextureDimension2D: number; maxSampledTexturesPerShaderStage: number };
  lost: Promise<{ message: string }>;
  queue: {
    writeTexture(destination: object, data: Uint8Array, layout: object, size: object): void;
    writeBuffer(buffer: LitGPUBuffer, offset: number, data: ArrayBuffer): void;
    submit(commands: object[]): void;
  };
  createTexture(descriptor: object): LitTexture;
  createBuffer(descriptor: object): LitGPUBuffer;
  createSampler(descriptor: object): object;
  createShaderModule(descriptor: object): object;
  createRenderPipelineAsync(descriptor: object): Promise<LitGPUPipeline>;
  createBindGroupLayout(descriptor: object): object;
  createPipelineLayout(descriptor: object): object;
  createBindGroup(descriptor: object): object;
  createCommandEncoder(): LitGPUEncoder;
  destroy(): void;
}
interface LitGPUCanvas {
  configure(descriptor: object): void; unconfigure(): void; getCurrentTexture(): LitTexture;
}
interface LitGPUAdapter { requestDevice(): Promise<LitGPUDevice> }
interface LitGPU { requestAdapter(): Promise<LitGPUAdapter | null>; getPreferredCanvasFormat(): string }
interface LitTarget extends LitTargetSpec {
  name: string; bytes: number;
  depthInitialized?: boolean;
  texture?: LitTexture; glTexture?: WebGLTexture; framebuffer?: WebGLFramebuffer;
  destroy(): void;
}
interface LitUniformField {
  name: string; type: string; offset: number; size: number; count?: number; stride?: number;
  class?: string;
}
interface LitScreenLayout {
  schemaVersion?: string; languageVersion?: string; material?: string;
  attributes?: readonly unknown[]; context?: readonly string[];
  metal?: { buffer: number };
  requires?: { glTexSizeUniforms?: readonly string[] };
  kind: string;
  entryPoints: { vertex: string; fragment: string };
  uniformBlock: { size: number; fields: readonly LitUniformField[]; defaults?: readonly { name: string; type?: string; values: readonly number[] }[] };
  wgsl: { group: number; binding: number };
  textures: readonly {
    name: string; dimension: string; format?: string; sampleMode?: string;
    wgsl: { group: number; textureBinding: number; samplerBinding: number };
    gl: { uniform: string; unit: number };
    metal?: { texture: number; sampler: number };
  }[];
  pipeline?: { blend: string; depthTest: boolean; depthWrite: boolean };
}
interface LitScreenMaterial {
  wgsl: string; vertex: string; fragment: string; layout: LitScreenLayout;
}
type LitUniforms = Readonly<Record<string, number | readonly number[]>>;
interface LitDriver {
  facts: LitFacts;
  createTarget(name: string, spec: LitTargetSpec): LitTarget;
  upload(target: LitTarget, bytes: Uint8Array): void;
  /** Submit a render/lit2d wire v1 frame directly to the live WebGPU renderer. */
  submitLitFrame?(bytes: Uint8Array): Promise<void>;
  /** Write a tightly packed rectangle; row 0 of the target is the top row. */
  uploadRect(target: LitTarget, bytes: Uint8Array, x: number, y: number, width: number, height: number): void;
  run(material: LitScreenMaterial, target: LitTarget | null, inputs: Readonly<Record<string, LitTarget>>, uniforms?: LitUniforms, depth?: LitTarget): Promise<void>;
  capture(target: LitTarget | null): Promise<Uint8Array>;
  dispose(): void;
}
interface LitSurfaceHandle {
  canvas: HTMLCanvasElement; config: LitConfig; facts: LitFacts;
  targets: LitTargets; materials: Readonly<Record<string, LitScreenMaterial>>;
  upload(bytes: Uint8Array, name?: string): Promise<void>;
  pass(material: LitScreenMaterial, output: string, inputs?: Readonly<Record<string, string>>, uniforms?: LitUniforms, depth?: string): Promise<void>;
  present(name?: string): Promise<void>;
  /** Palette data in render/palette GPUSnap form; required before submit. */
  setPalette(input: LitPaletteInput): Promise<void>;
  setGrade(options: LitGradeOptions): Promise<void>;
  /** Draw one wire v1 frame through the unlit path (grade, snap, UI, present with classes). */
  submit(frame: Uint8Array): Promise<void>;
  capture(name?: string): Promise<Uint8Array>;
  dispose(): void;
}
interface LitLiveRendererHandle {
  init(): Promise<{ status: string }>;
  renderFrame(bytes: Uint8Array): { rendered: boolean };
  dispose(): void;
}
type LitLiveRendererCtor = new (options: {
  width: number; height: number; canvas: HTMLCanvasElement;
  gpu: LitGPU; device: LitGPUDevice; format: string;
  clearColor: readonly [number, number, number, number];
}) => LitLiveRendererHandle;
declare const __gosxLit2DRendererWGPU: { Lit2DWebGPURenderer?: LitLiveRendererCtor } | undefined;
interface LitEngineEntry { id: string; capabilities?: readonly string[]; litSurface?: unknown; thread?: string }
interface LitRuntimeWindow extends Window {
  __gosx_prepare_engine_surface?: (entry: LitEngineEntry, mount: HTMLElement | null) => Promise<LitSurfaceHandle | undefined>;
  __gosx_scene3d_webgpu_probe_ready?: () => Promise<boolean>;
  __gosx_scene3d_webgpu_probe?: () => { ready: boolean; device: LitGPUDevice | null | false };
  __gosx_lit2d_webgpu_renderer?: LitLiveRendererCtor;
  __gosx_lit2d_debug?: {
    surfaces(): string[];
    inspect(id: string): { facts: LitFacts; config: LitConfig; gpuBytes: number; status: string };
    capture(id: string, target?: string): Promise<number[]>;
  };
}
declare function registerFeature(name: string, factory: () => object): void;
