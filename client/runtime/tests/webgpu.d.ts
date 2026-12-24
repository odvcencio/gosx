// WebGPU as the tests, the tools and client/runtime/host use it; TypeScript 5.9's DOM library has no WebGPU types.
// Every member was compared with @webgpu/types 0.1.74; its __brand fields and features unused here are left out.

type GPUAddressMode = "clamp-to-edge" | "repeat" | "mirror-repeat";
type GPUAutoLayoutMode = "auto";
type GPUBlendFactor =
  | "zero" | "one" | "src" | "one-minus-src" | "src-alpha" | "one-minus-src-alpha" | "dst" | "one-minus-dst"
  | "dst-alpha" | "one-minus-dst-alpha" | "src-alpha-saturated" | "constant" | "one-minus-constant" | "src1"
  | "one-minus-src1" | "src1-alpha" | "one-minus-src1-alpha";
type GPUBlendOperation = "add" | "subtract" | "reverse-subtract" | "min" | "max";
type GPUBufferBindingType = "uniform" | "storage" | "read-only-storage";
type GPUCanvasAlphaMode = "opaque" | "premultiplied";
type GPUCompareFunction =
  | "never" | "less" | "equal" | "less-equal" | "greater" | "not-equal" | "greater-equal" | "always";
type GPUCompilationMessageType = "error" | "warning" | "info";
type GPUCullMode = "none" | "front" | "back";
type GPUDeviceLostReason = "unknown" | "destroyed";
type GPUErrorFilter = "validation" | "out-of-memory" | "internal";
type GPUFeatureName =
  | "core-features-and-limits" | "depth-clip-control" | "depth32float-stencil8" | "texture-compression-bc"
  | "texture-compression-bc-sliced-3d" | "texture-compression-etc2" | "texture-compression-astc"
  | "texture-compression-astc-sliced-3d" | "timestamp-query" | "indirect-first-instance" | "shader-f16"
  | "rg11b10ufloat-renderable" | "bgra8unorm-storage" | "float32-filterable" | "float32-blendable" | "clip-distances"
  | "dual-source-blending" | "subgroups" | "texture-formats-tier1" | "texture-formats-tier2" | "primitive-index"
  | "texture-component-swizzle" | "subgroup-size-control" | "texture-compression-unaligned" | "atomic-vec2u-min-max";
type GPUFilterMode = "nearest" | "linear";
type GPUFrontFace = "ccw" | "cw";
type GPUIndexFormat = "uint16" | "uint32";
type GPULoadOp = "load" | "clear";
type GPUMipmapFilterMode = "nearest" | "linear";
type GPUPipelineErrorReason = "validation" | "internal";
type GPUPowerPreference = "low-power" | "high-performance";
type GPUPrimitiveTopology = "point-list" | "line-list" | "line-strip" | "triangle-list" | "triangle-strip";
type GPUQueryType = "occlusion" | "timestamp";
type GPUSamplerBindingType = "filtering" | "non-filtering" | "comparison";
type GPUStorageTextureAccess = "write-only" | "read-only" | "read-write";
type GPUStoreOp = "store" | "discard";
type GPUTextureAspect = "all" | "stencil-only" | "depth-only";
type GPUTextureDimension = "1d" | "2d" | "3d";
type GPUTextureFormat =
  | "r8unorm" | "r8snorm" | "r8uint" | "r8sint" | "r16unorm" | "r16snorm" | "r16uint" | "r16sint" | "r16float"
  | "rg8unorm" | "rg8snorm" | "rg8uint" | "rg8sint" | "r32uint" | "r32sint" | "r32float" | "rg16unorm" | "rg16snorm"
  | "rg16uint" | "rg16sint" | "rg16float" | "rgba8unorm" | "rgba8unorm-srgb" | "rgba8snorm" | "rgba8uint" | "rgba8sint"
  | "bgra8unorm" | "bgra8unorm-srgb" | "rgb9e5ufloat" | "rgb10a2uint" | "rgb10a2unorm" | "rg11b10ufloat" | "rg32uint"
  | "rg32sint" | "rg32float" | "rgba16unorm" | "rgba16snorm" | "rgba16uint" | "rgba16sint" | "rgba16float"
  | "rgba32uint" | "rgba32sint" | "rgba32float" | "stencil8" | "depth16unorm" | "depth24plus" | "depth24plus-stencil8"
  | "depth32float" | "depth32float-stencil8" | "bc1-rgba-unorm" | "bc1-rgba-unorm-srgb" | "bc2-rgba-unorm"
  | "bc2-rgba-unorm-srgb" | "bc3-rgba-unorm" | "bc3-rgba-unorm-srgb" | "bc4-r-unorm" | "bc4-r-snorm" | "bc5-rg-unorm"
  | "bc5-rg-snorm" | "bc6h-rgb-ufloat" | "bc6h-rgb-float" | "bc7-rgba-unorm" | "bc7-rgba-unorm-srgb" | "etc2-rgb8unorm"
  | "etc2-rgb8unorm-srgb" | "etc2-rgb8a1unorm" | "etc2-rgb8a1unorm-srgb" | "etc2-rgba8unorm" | "etc2-rgba8unorm-srgb"
  | "eac-r11unorm" | "eac-r11snorm" | "eac-rg11unorm" | "eac-rg11snorm"
  | `astc-${"4x4" | "5x4" | "5x5" | "6x5" | "6x6" | "8x5" | "8x6" | "8x8"}-unorm${"" | "-srgb"}`
  | `astc-${"10x5" | "10x6" | "10x8" | "10x10" | "12x10" | "12x12"}-unorm${"" | "-srgb"}`;
type GPUTextureSampleType = "float" | "unfilterable-float" | "depth" | "sint" | "uint";
type GPUTextureViewDimension = "1d" | "2d" | "2d-array" | "cube" | "cube-array" | "3d";
type GPUVertexFormat =
  | "uint8" | "uint8x2" | "uint8x4" | "sint8" | "sint8x2" | "sint8x4" | "unorm8" | "unorm8x2" | "unorm8x4" | "snorm8"
  | "snorm8x2" | "snorm8x4" | "uint16" | "uint16x2" | "uint16x4" | "sint16" | "sint16x2" | "sint16x4" | "unorm16"
  | "unorm16x2" | "unorm16x4" | "snorm16" | "snorm16x2" | "snorm16x4" | "float16" | "float16x2" | "float16x4"
  | "float32" | "float32x2" | "float32x3" | "float32x4" | "uint32" | "uint32x2" | "uint32x3" | "uint32x4" | "sint32"
  | "sint32x2" | "sint32x3" | "sint32x4" | "unorm10-10-10-2" | "unorm8x4-bgra" | "snorm10-10-10-2";
type GPUVertexStepMode = "vertex" | "instance";

type GPUSupportedFeatures = ReadonlySet<string>;
type GPUExtent3D = Iterable<number> | GPUExtent3DDict;
type GPUOrigin2D = Iterable<number> | GPUOrigin2DDict;
type GPUOrigin3D = Iterable<number> | GPUOrigin3DDict;
type GPUColor = Iterable<number> | GPUColorDict;
type GPUBindingResource = GPUSampler | GPUTexture | GPUTextureView | GPUBuffer | GPUBufferBinding;
type GPUCopyExternalImageSource =
  | ImageBitmap | ImageData | HTMLImageElement | HTMLVideoElement | VideoFrame | HTMLCanvasElement | OffscreenCanvas;

interface GPUExtent3DDict {
  width: number;
  height?: number;
  depthOrArrayLayers?: number;
}
interface GPUOrigin2DDict {
  x?: number;
  y?: number;
}
interface GPUOrigin3DDict {
  x?: number;
  y?: number;
  z?: number;
}
interface GPUColorDict {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface GPUObjectDescriptorBase {
  label?: string;
}
type GPUCommandBufferDescriptor = GPUObjectDescriptorBase;
type GPUCommandEncoderDescriptor = GPUObjectDescriptorBase;
type GPURenderBundleDescriptor = GPUObjectDescriptorBase;

interface GPURequestAdapterOptions {
  powerPreference?: GPUPowerPreference;
}
interface GPUDeviceDescriptor extends GPUObjectDescriptorBase {
  requiredFeatures?: Iterable<GPUFeatureName>;
  requiredLimits?: Record<string, number | undefined>;
}
interface GPUCanvasConfiguration {
  device: GPUDevice;
  format: GPUTextureFormat;
  usage?: number;
  colorSpace?: PredefinedColorSpace;
  alphaMode?: GPUCanvasAlphaMode;
}

interface GPUBufferDescriptor extends GPUObjectDescriptorBase {
  size: number;
  usage: number;
  mappedAtCreation?: boolean;
}
interface GPUTextureDescriptor extends GPUObjectDescriptorBase {
  size: GPUExtent3D;
  mipLevelCount?: number;
  sampleCount?: number;
  dimension?: GPUTextureDimension;
  format: GPUTextureFormat;
  usage: number;
}
interface GPUTextureViewDescriptor extends GPUObjectDescriptorBase {
  format?: GPUTextureFormat;
  dimension?: GPUTextureViewDimension;
  usage?: number;
  aspect?: GPUTextureAspect;
  baseMipLevel?: number;
  mipLevelCount?: number;
  baseArrayLayer?: number;
  arrayLayerCount?: number;
}
interface GPUSamplerDescriptor extends GPUObjectDescriptorBase {
  addressModeU?: GPUAddressMode;
  addressModeV?: GPUAddressMode;
  addressModeW?: GPUAddressMode;
  magFilter?: GPUFilterMode;
  minFilter?: GPUFilterMode;
  mipmapFilter?: GPUMipmapFilterMode;
  lodMinClamp?: number;
  lodMaxClamp?: number;
  compare?: GPUCompareFunction;
  maxAnisotropy?: number;
}
interface GPUQuerySetDescriptor extends GPUObjectDescriptorBase {
  type: GPUQueryType;
  count: number;
}
interface GPUShaderModuleDescriptor extends GPUObjectDescriptorBase {
  code: string;
}

interface GPUBindGroupLayoutDescriptor extends GPUObjectDescriptorBase {
  entries: Iterable<GPUBindGroupLayoutEntry>;
}
interface GPUBindGroupLayoutEntry {
  binding: number;
  visibility: number;
  buffer?: GPUBufferBindingLayout;
  sampler?: GPUSamplerBindingLayout;
  texture?: GPUTextureBindingLayout;
  storageTexture?: GPUStorageTextureBindingLayout;
}
interface GPUBufferBindingLayout {
  type?: GPUBufferBindingType;
  hasDynamicOffset?: boolean;
  minBindingSize?: number;
}
interface GPUSamplerBindingLayout {
  type?: GPUSamplerBindingType;
}
interface GPUTextureBindingLayout {
  sampleType?: GPUTextureSampleType;
  viewDimension?: GPUTextureViewDimension;
  multisampled?: boolean;
}
interface GPUStorageTextureBindingLayout {
  access?: GPUStorageTextureAccess;
  format: GPUTextureFormat;
  viewDimension?: GPUTextureViewDimension;
}
interface GPUBindGroupDescriptor extends GPUObjectDescriptorBase {
  layout: GPUBindGroupLayout;
  entries: Iterable<GPUBindGroupEntry>;
}
interface GPUBindGroupEntry {
  binding: number;
  resource: GPUBindingResource;
}
interface GPUBufferBinding {
  buffer: GPUBuffer;
  offset?: number;
  size?: number;
}
interface GPUPipelineLayoutDescriptor extends GPUObjectDescriptorBase {
  bindGroupLayouts: Iterable<GPUBindGroupLayout | null | undefined>;
}

interface GPUPipelineDescriptorBase extends GPUObjectDescriptorBase {
  layout: GPUPipelineLayout | GPUAutoLayoutMode;
}
interface GPUProgrammableStage {
  module: GPUShaderModule;
  entryPoint?: string;
  constants?: Record<string, number>;
}
interface GPUComputePipelineDescriptor extends GPUPipelineDescriptorBase {
  compute: GPUProgrammableStage;
}
interface GPURenderPipelineDescriptor extends GPUPipelineDescriptorBase {
  vertex: GPUVertexState;
  primitive?: GPUPrimitiveState;
  depthStencil?: GPUDepthStencilState;
  multisample?: GPUMultisampleState;
  fragment?: GPUFragmentState;
}
interface GPUVertexState extends GPUProgrammableStage {
  buffers?: Iterable<GPUVertexBufferLayout | null | undefined>;
}
interface GPUVertexBufferLayout {
  arrayStride: number;
  stepMode?: GPUVertexStepMode;
  attributes: Iterable<GPUVertexAttribute>;
}
interface GPUVertexAttribute {
  format: GPUVertexFormat;
  offset: number;
  shaderLocation: number;
}
interface GPUPrimitiveState {
  topology?: GPUPrimitiveTopology;
  stripIndexFormat?: GPUIndexFormat;
  frontFace?: GPUFrontFace;
  cullMode?: GPUCullMode;
}
interface GPUDepthStencilState {
  format: GPUTextureFormat;
  depthWriteEnabled?: boolean;
  depthCompare?: GPUCompareFunction;
  depthBias?: number;
  depthBiasSlopeScale?: number;
  depthBiasClamp?: number;
}
interface GPUMultisampleState {
  count?: number;
  mask?: number;
  alphaToCoverageEnabled?: boolean;
}
interface GPUFragmentState extends GPUProgrammableStage {
  targets: Iterable<GPUColorTargetState | null | undefined>;
}
interface GPUColorTargetState {
  format: GPUTextureFormat;
  blend?: GPUBlendState;
  writeMask?: number;
}
interface GPUBlendState {
  color: GPUBlendComponent;
  alpha: GPUBlendComponent;
}
interface GPUBlendComponent {
  operation?: GPUBlendOperation;
  srcFactor?: GPUBlendFactor;
  dstFactor?: GPUBlendFactor;
}

interface GPURenderPassDescriptor extends GPUObjectDescriptorBase {
  colorAttachments: Iterable<GPURenderPassColorAttachment | null | undefined>;
  depthStencilAttachment?: GPURenderPassDepthStencilAttachment;
  occlusionQuerySet?: GPUQuerySet;
  timestampWrites?: GPURenderPassTimestampWrites;
  maxDrawCount?: number;
}
interface GPURenderPassColorAttachment {
  view: GPUTexture | GPUTextureView;
  depthSlice?: number;
  resolveTarget?: GPUTexture | GPUTextureView;
  clearValue?: GPUColor;
  loadOp: GPULoadOp;
  storeOp: GPUStoreOp;
}
interface GPURenderPassDepthStencilAttachment {
  view: GPUTexture | GPUTextureView;
  depthClearValue?: number;
  depthLoadOp?: GPULoadOp;
  depthStoreOp?: GPUStoreOp;
  depthReadOnly?: boolean;
}
interface GPURenderPassTimestampWrites {
  querySet: GPUQuerySet;
  beginningOfPassWriteIndex?: number;
  endOfPassWriteIndex?: number;
}
interface GPUComputePassDescriptor extends GPUObjectDescriptorBase {
  timestampWrites?: GPUComputePassTimestampWrites;
}
interface GPUComputePassTimestampWrites {
  querySet: GPUQuerySet;
  beginningOfPassWriteIndex?: number;
  endOfPassWriteIndex?: number;
}
interface GPURenderPassLayout extends GPUObjectDescriptorBase {
  colorFormats: Iterable<GPUTextureFormat | null | undefined>;
  depthStencilFormat?: GPUTextureFormat;
  sampleCount?: number;
}
interface GPURenderBundleEncoderDescriptor extends GPURenderPassLayout {
  depthReadOnly?: boolean;
}

interface GPUTexelCopyBufferLayout {
  offset?: number;
  bytesPerRow?: number;
  rowsPerImage?: number;
}
interface GPUTexelCopyBufferInfo extends GPUTexelCopyBufferLayout {
  buffer: GPUBuffer;
}
interface GPUTexelCopyTextureInfo {
  texture: GPUTexture;
  mipLevel?: number;
  origin?: GPUOrigin3D;
  aspect?: GPUTextureAspect;
}
interface GPUCopyExternalImageSourceInfo {
  source: GPUCopyExternalImageSource;
  origin?: GPUOrigin2D;
  flipY?: boolean;
}
interface GPUCopyExternalImageDestInfo extends GPUTexelCopyTextureInfo {
  colorSpace?: PredefinedColorSpace;
  premultipliedAlpha?: boolean;
}

interface Navigator {
  readonly gpu: GPU;
}
interface HTMLCanvasElement {
  getContext(contextId: "webgpu"): GPUCanvasContext | null;
}
interface OffscreenCanvas {
  getContext(contextId: "webgpu"): GPUCanvasContext | null;
}
interface GPU {
  requestAdapter(options?: GPURequestAdapterOptions): Promise<GPUAdapter | null>;
  getPreferredCanvasFormat(): GPUTextureFormat;
}
interface GPUCanvasContext {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  configure(configuration: GPUCanvasConfiguration): void;
  unconfigure(): void;
  getCurrentTexture(): GPUTexture;
}
interface GPUAdapter {
  readonly features: GPUSupportedFeatures;
  readonly limits: GPUSupportedLimits;
  readonly info: GPUAdapterInfo;
  requestDevice(descriptor?: GPUDeviceDescriptor): Promise<GPUDevice>;
}
interface GPUAdapterInfo {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly subgroupMinSize?: number;
  readonly subgroupMaxSize?: number;
  readonly isFallbackAdapter: boolean;
}
interface GPUSupportedLimits {
  readonly maxTextureDimension2D: number;
  readonly maxTextureDimension3D: number;
  readonly maxTextureArrayLayers: number;
  readonly maxBindGroups: number;
  readonly maxSampledTexturesPerShaderStage: number;
  readonly maxSamplersPerShaderStage: number;
  readonly maxStorageBuffersPerShaderStage: number;
  readonly maxStorageBuffersInVertexStage?: number;
  readonly maxStorageTexturesPerShaderStage: number;
  readonly maxUniformBuffersPerShaderStage: number;
  readonly maxStorageBufferBindingSize: number;
  readonly minUniformBufferOffsetAlignment: number;
  readonly minStorageBufferOffsetAlignment: number;
  readonly maxBufferSize: number;
  readonly maxComputeWorkgroupStorageSize: number;
  readonly maxComputeInvocationsPerWorkgroup: number;
  readonly maxComputeWorkgroupSizeX: number;
  readonly maxComputeWorkgroupSizeY: number;
  readonly maxComputeWorkgroupSizeZ: number;
  readonly maxComputeWorkgroupsPerDimension: number;
}

interface GPUObjectBase {
  label: string;
}
interface __GPUDeviceEventMap {
  uncapturederror: GPUUncapturedErrorEvent;
}
interface GPUDevice extends EventTarget, GPUObjectBase {
  readonly features: GPUSupportedFeatures;
  readonly limits: GPUSupportedLimits;
  readonly adapterInfo: GPUAdapterInfo;
  readonly queue: GPUQueue;
  readonly lost: Promise<GPUDeviceLostInfo>;
  destroy(): void;
  createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer;
  createTexture(descriptor: GPUTextureDescriptor): GPUTexture;
  createSampler(descriptor?: GPUSamplerDescriptor): GPUSampler;
  createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout;
  createPipelineLayout(descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout;
  createBindGroup(descriptor: GPUBindGroupDescriptor): GPUBindGroup;
  createShaderModule(descriptor: GPUShaderModuleDescriptor): GPUShaderModule;
  createComputePipeline(descriptor: GPUComputePipelineDescriptor): GPUComputePipeline;
  createRenderPipeline(descriptor: GPURenderPipelineDescriptor): GPURenderPipeline;
  createComputePipelineAsync(descriptor: GPUComputePipelineDescriptor): Promise<GPUComputePipeline>;
  createRenderPipelineAsync(descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline>;
  createCommandEncoder(descriptor?: GPUCommandEncoderDescriptor): GPUCommandEncoder;
  createRenderBundleEncoder(descriptor: GPURenderBundleEncoderDescriptor): GPURenderBundleEncoder;
  createQuerySet(descriptor: GPUQuerySetDescriptor): GPUQuerySet;
  pushErrorScope(filter: GPUErrorFilter): void;
  popErrorScope(): Promise<GPUError | null>;
  addEventListener<K extends keyof __GPUDeviceEventMap>(type: K, listener: (this: GPUDevice, ev: __GPUDeviceEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
  removeEventListener<K extends keyof __GPUDeviceEventMap>(type: K, listener: (this: GPUDevice, ev: __GPUDeviceEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
}
interface GPUDeviceLostInfo {
  readonly reason: GPUDeviceLostReason;
  readonly message: string;
}
interface GPUUncapturedErrorEvent extends Event {
  readonly error: GPUError;
}
interface GPUError {
  readonly message: string;
}
interface GPUValidationError extends GPUError {}
interface GPUOutOfMemoryError extends GPUError {}
interface GPUInternalError extends GPUError {}
interface GPUPipelineError extends DOMException {
  readonly reason: GPUPipelineErrorReason;
}
interface GPUQueue extends GPUObjectBase {
  submit(commandBuffers: Iterable<GPUCommandBuffer>): void;
  onSubmittedWorkDone(): Promise<void>;
  writeBuffer(buffer: GPUBuffer, bufferOffset: number, data: AllowSharedBufferSource, dataOffset?: number, size?: number): void;
  writeTexture(destination: GPUTexelCopyTextureInfo, data: AllowSharedBufferSource, dataLayout: GPUTexelCopyBufferLayout, size: GPUExtent3D): void;
  copyExternalImageToTexture(source: GPUCopyExternalImageSourceInfo, destination: GPUCopyExternalImageDestInfo, copySize: GPUExtent3D): void;
}

interface GPUBuffer extends GPUObjectBase {
  readonly size: number;
  readonly usage: number;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface GPUTexture extends GPUObjectBase {
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers: number;
  readonly mipLevelCount: number;
  readonly sampleCount: number;
  readonly dimension: GPUTextureDimension;
  readonly format: GPUTextureFormat;
  readonly usage: number;
  createView(descriptor?: GPUTextureViewDescriptor): GPUTextureView;
  destroy(): void;
}
interface GPUTextureView extends GPUObjectBase {}
interface GPUSampler extends GPUObjectBase {}
interface GPUBindGroup extends GPUObjectBase {}
interface GPUBindGroupLayout extends GPUObjectBase {}
interface GPUPipelineLayout extends GPUObjectBase {}
interface GPUCommandBuffer extends GPUObjectBase {}
interface GPURenderBundle extends GPUObjectBase {}
interface GPUQuerySet extends GPUObjectBase {
  readonly type: GPUQueryType;
  readonly count: number;
  destroy(): void;
}
interface GPUShaderModule extends GPUObjectBase {
  getCompilationInfo(): Promise<GPUCompilationInfo>;
}
interface GPUCompilationInfo {
  readonly messages: ReadonlyArray<GPUCompilationMessage>;
}
interface GPUCompilationMessage {
  readonly message: string;
  readonly type: GPUCompilationMessageType;
  readonly lineNum: number;
  readonly linePos: number;
  readonly offset: number;
  readonly length: number;
}
interface GPUPipelineBase {
  getBindGroupLayout(index: number): GPUBindGroupLayout;
}
interface GPURenderPipeline extends GPUObjectBase, GPUPipelineBase {}
interface GPUComputePipeline extends GPUObjectBase, GPUPipelineBase {}

interface GPUDebugCommandsMixin {
  pushDebugGroup(groupLabel: string): void;
  popDebugGroup(): void;
  insertDebugMarker(markerLabel: string): void;
}
interface GPUBindingCommandsMixin {
  setBindGroup(index: number, bindGroup: GPUBindGroup | null | undefined, dynamicOffsets?: Iterable<number>): void;
  setBindGroup(index: number, bindGroup: GPUBindGroup | null | undefined, dynamicOffsetsData: Uint32Array, dynamicOffsetsDataStart: number, dynamicOffsetsDataLength: number): void;
}
interface GPURenderCommandsMixin {
  setPipeline(pipeline: GPURenderPipeline): void;
  setIndexBuffer(buffer: GPUBuffer, indexFormat: GPUIndexFormat, offset?: number, size?: number): void;
  setVertexBuffer(slot: number, buffer: GPUBuffer | null | undefined, offset?: number, size?: number): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  drawIndexed(indexCount: number, instanceCount?: number, firstIndex?: number, baseVertex?: number, firstInstance?: number): void;
  drawIndirect(indirectBuffer: GPUBuffer, indirectOffset: number): void;
  drawIndexedIndirect(indirectBuffer: GPUBuffer, indirectOffset: number): void;
}
interface GPUCommandEncoder extends GPUObjectBase, GPUDebugCommandsMixin {
  beginRenderPass(descriptor: GPURenderPassDescriptor): GPURenderPassEncoder;
  beginComputePass(descriptor?: GPUComputePassDescriptor): GPUComputePassEncoder;
  copyBufferToBuffer(source: GPUBuffer, destination: GPUBuffer, size?: number): void;
  copyBufferToBuffer(source: GPUBuffer, sourceOffset: number, destination: GPUBuffer, destinationOffset: number, size?: number): void;
  copyBufferToTexture(source: GPUTexelCopyBufferInfo, destination: GPUTexelCopyTextureInfo, copySize: GPUExtent3D): void;
  copyTextureToBuffer(source: GPUTexelCopyTextureInfo, destination: GPUTexelCopyBufferInfo, copySize: GPUExtent3D): void;
  copyTextureToTexture(source: GPUTexelCopyTextureInfo, destination: GPUTexelCopyTextureInfo, copySize: GPUExtent3D): void;
  clearBuffer(buffer: GPUBuffer, offset?: number, size?: number): void;
  resolveQuerySet(querySet: GPUQuerySet, firstQuery: number, queryCount: number, destination: GPUBuffer, destinationOffset: number): void;
  finish(descriptor?: GPUCommandBufferDescriptor): GPUCommandBuffer;
}
interface GPURenderPassEncoder extends GPUObjectBase, GPUDebugCommandsMixin, GPUBindingCommandsMixin, GPURenderCommandsMixin {
  setViewport(x: number, y: number, width: number, height: number, minDepth: number, maxDepth: number): void;
  setScissorRect(x: number, y: number, width: number, height: number): void;
  setBlendConstant(color: GPUColor): void;
  setStencilReference(reference: number): void;
  beginOcclusionQuery(queryIndex: number): void;
  endOcclusionQuery(): void;
  executeBundles(bundles: Iterable<GPURenderBundle>): void;
  end(): void;
}
interface GPUComputePassEncoder extends GPUObjectBase, GPUDebugCommandsMixin, GPUBindingCommandsMixin {
  setPipeline(pipeline: GPUComputePipeline): void;
  dispatchWorkgroups(workgroupCountX: number, workgroupCountY?: number, workgroupCountZ?: number): void;
  dispatchWorkgroupsIndirect(indirectBuffer: GPUBuffer, indirectOffset: number): void;
  end(): void;
}
interface GPURenderBundleEncoder extends GPUObjectBase, GPUDebugCommandsMixin, GPUBindingCommandsMixin, GPURenderCommandsMixin {
  finish(descriptor?: GPURenderBundleDescriptor): GPURenderBundle;
}

interface GPUBufferUsage {
  readonly MAP_READ: number;
  readonly MAP_WRITE: number;
  readonly COPY_SRC: number;
  readonly COPY_DST: number;
  readonly INDEX: number;
  readonly VERTEX: number;
  readonly UNIFORM: number;
  readonly STORAGE: number;
  readonly INDIRECT: number;
  readonly QUERY_RESOLVE: number;
}
interface GPUTextureUsage {
  readonly COPY_SRC: number;
  readonly COPY_DST: number;
  readonly TEXTURE_BINDING: number;
  readonly STORAGE_BINDING: number;
  readonly RENDER_ATTACHMENT: number;
}
interface GPUShaderStage {
  readonly VERTEX: number;
  readonly FRAGMENT: number;
  readonly COMPUTE: number;
}
interface GPUMapMode {
  readonly READ: number;
  readonly WRITE: number;
}
interface GPUColorWrite {
  readonly RED: number;
  readonly GREEN: number;
  readonly BLUE: number;
  readonly ALPHA: number;
  readonly ALL: number;
}
declare var GPUBufferUsage: GPUBufferUsage;
declare var GPUTextureUsage: GPUTextureUsage;
declare var GPUShaderStage: GPUShaderStage;
declare var GPUMapMode: GPUMapMode;
declare var GPUColorWrite: GPUColorWrite;
declare var GPUAdapter: { prototype: GPUAdapter; new (): never };
declare var GPUQueue: { prototype: GPUQueue; new (): never };
declare var GPUCanvasContext: { prototype: GPUCanvasContext; new (): never };
declare var GPUValidationError: { prototype: GPUValidationError; new (message: string): GPUValidationError };
declare var GPUOutOfMemoryError: { prototype: GPUOutOfMemoryError; new (message: string): GPUOutOfMemoryError };
declare var GPUInternalError: { prototype: GPUInternalError; new (message: string): GPUInternalError };
