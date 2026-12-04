// The WebGPU surface exercised by tool scripts. Keep this independent of the
// runtime's ambient declarations so tools cannot conceal missing types there.
interface GPUBuffer {
  readonly size: number;
  readonly label: string;
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface GPUTextureView {}
interface GPUTexture {
  readonly width: number;
  readonly height: number;
  readonly label: string;
  readonly format: string;
  createView(descriptor?: object): GPUTextureView;
  destroy(): void;
}
declare const GPUTexture: {prototype: GPUTexture};
interface GPUShaderModule {
  getCompilationInfo(): Promise<{messages: {type: string; message: string}[]}>;
}
interface GPUBindGroup {}
interface GPUBindGroupLayout {}
interface GPUSampler {}
interface GPUQuerySet {}
interface GPUPipeline {
  readonly label: string;
  getBindGroupLayout(index: number): GPUBindGroupLayout;
}
type GPURenderPipeline = GPUPipeline;
type GPUComputePipeline = GPUPipeline;
interface GPUBindGroupEntry {
  binding: number;
  resource: GPUTextureView | GPUSampler | {buffer: GPUBuffer; offset?: number; size?: number};
}
interface GPURenderPassDescriptor {
  label?: string;
  colorAttachments: {view: GPUTextureView; loadOp: string; storeOp: string}[];
  depthStencilAttachment?: {view: GPUTextureView; depthLoadOp: string; depthStoreOp: string; depthClearValue: number};
  timestampWrites?: {querySet: GPUQuerySet; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number};
}
interface GPURenderPassEncoder {
  setPipeline(pipeline: GPURenderPipeline): void;
  setBindGroup(index: number, group: GPUBindGroup): void;
  setScissorRect(x: number, y: number, width: number, height: number): void;
  draw(vertices: number): void;
  end(): void;
}
declare const GPURenderPassEncoder: {prototype: GPURenderPassEncoder};
interface GPUComputePassEncoder {
  setPipeline(pipeline: GPUComputePipeline): void;
  setBindGroup(index: number, group: GPUBindGroup): void;
  dispatchWorkgroups(x: number, y: number): void;
  end(): void;
}
interface GPUCommandBuffer {}
interface GPUCommandEncoder {
  beginRenderPass(descriptor: GPURenderPassDescriptor): GPURenderPassEncoder;
  beginComputePass(descriptor?: object): GPUComputePassEncoder;
  copyBufferToBuffer(source: GPUBuffer, sourceOffset: number, dest: GPUBuffer, destOffset: number, size: number): void;
  copyTextureToBuffer(source: {texture: GPUTexture; origin?: {x: number}}, dest: {buffer: GPUBuffer; offset?: number; bytesPerRow?: number}, size: number[]): void;
  resolveQuerySet(queries: GPUQuerySet, first: number, count: number, dest: GPUBuffer, offset: number): void;
  finish(descriptor?: object): GPUCommandBuffer;
}
declare const GPUCommandEncoder: {prototype: GPUCommandEncoder};
interface GPUQueue {
  writeBuffer(buffer: GPUBuffer, offset: number, data: ArrayBuffer | ArrayBufferView, dataOffset?: number, size?: number): void;
  writeTexture(dest: {texture: GPUTexture}, data: ArrayBufferView, layout: {bytesPerRow: number}, size: number[]): void;
  submit(commands: GPUCommandBuffer[]): void;
}
declare const GPUQueue: {prototype: GPUQueue};
interface GPUDevice {
  readonly features: Set<string>;
  readonly queue: GPUQueue;
  createTexture(descriptor: {size: number[]; format: string; usage: number; sampleCount?: number}): GPUTexture;
  createBuffer(descriptor: {size: number; usage: number; label?: string}): GPUBuffer;
  createShaderModule(descriptor: {code: string; label?: string}): GPUShaderModule;
  createComputePipelineAsync(descriptor: object): Promise<GPUComputePipeline>;
  createRenderPipelineAsync(descriptor: object): Promise<GPURenderPipeline>;
  createBindGroup(descriptor: {layout: GPUBindGroupLayout; entries: GPUBindGroupEntry[]}): GPUBindGroup;
  createSampler(descriptor: object): GPUSampler;
  createCommandEncoder(descriptor?: object): GPUCommandEncoder;
  createQuerySet(descriptor: {type: string; count: number}): GPUQuerySet;
  pushErrorScope(scope: string): void;
  popErrorScope(): Promise<{message: string} | null>;
  addEventListener(type: "uncapturederror", callback: (event: {error: {message: string}}) => void): void;
  destroy(): void;
}
declare const GPUDevice: {prototype: GPUDevice};
interface GPUAdapter {
  readonly info: {vendor: string; architecture: string};
  requestDevice(): Promise<GPUDevice>;
}
interface Navigator {
  gpu: {requestAdapter(options?: {powerPreference: string}): Promise<GPUAdapter | null>};
}
declare const GPUBufferUsage: Record<"UNIFORM" | "COPY_DST" | "COPY_SRC" | "MAP_READ" | "STORAGE" | "QUERY_RESOLVE", number>;
declare const GPUTextureUsage: Record<"RENDER_ATTACHMENT" | "TEXTURE_BINDING" | "COPY_DST" | "COPY_SRC", number>;
declare const GPUMapMode: {READ: number};
