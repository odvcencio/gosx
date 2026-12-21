import {
  WebGPUFrameGraph,
  type FrameGraphPass,
  type FrameGraphPlan,
  type FrameGraphTelemetry,
} from "./webgpu-frame-graph.mts";

export type FlagshipHDRFormat = "rgba16float" | "rgba32float";
export type FlagshipAgxLook = "default" | "punchy" | "golden" | "noir";

export interface FlagshipPipelineConfig {
  readonly width: number;
  readonly height: number;
  readonly hdrFormat: FlagshipHDRFormat;
  readonly enableStudioIBL: boolean;
  readonly enableVSM: boolean;
  readonly enableVisBuffer: boolean;
  readonly enablePlanarReflector: boolean;
  readonly enableGTAO: boolean;
  readonly enableSSR: boolean;
  readonly enableRadianceCascades: boolean;
  readonly enableOpticsAgX: boolean;
  readonly enableSelenaPost: boolean;
  readonly agxLook: FlagshipAgxLook;
  readonly edrHeadroom: number;
  readonly glareStrength: number;
  readonly iblPreset: string;
}

export interface FlagshipResourceBytesSummary {
  readonly registeredBytes: number;
  readonly logicalBytes: number;
  readonly allocatedBytes: number;
  readonly aliasedBytesSaved: number;
  readonly savedBytes: number;
  readonly byResource: Readonly<Record<string, number>>;
}

export interface FlagshipFramePlan {
  readonly frameGraphPlan: FrameGraphPlan;
  readonly orderedPasses: readonly string[];
  readonly activePasses: readonly FrameGraphPass[];
  readonly culledPasses: readonly string[];
  readonly telemetry: FrameGraphTelemetry;
  readonly resourceBytes: FlagshipResourceBytesSummary;
  readonly aliasedSavingsRatio: number;
  readonly signature: string;
}

export interface FlagshipPassContext {
  readonly owner: any;
  readonly device: any;
  readonly encoder: any;
  readonly environment: any;
  readonly frame: any;
  readonly width: number;
  readonly height: number;
  readonly colorView: any;
  readonly config: FlagshipPipelineConfig;
  readonly plan: FlagshipFramePlan;
  readonly pass: FrameGraphPass;
  readonly passIndex: number;
}

export type FlagshipPassHandler = (context: FlagshipPassContext) => unknown;

export interface FlagshipPassTelemetry {
  readonly passName: string;
  readonly passIndex: number;
  readonly handlerInvoked: boolean;
  readonly result: unknown;
}

export interface FlagshipFrameExecution {
  readonly plan: FlagshipFramePlan;
  readonly signature: string;
  readonly executedPasses: readonly string[];
  readonly passResults: Readonly<Record<string, unknown>>;
  readonly passTelemetry: readonly FlagshipPassTelemetry[];
  readonly telemetry: Readonly<Record<string, unknown>>;
}

interface RegisteredResource {
  readonly name: string;
  readonly kind?: "texture" | "buffer";
  readonly byteSize: number;
  readonly external?: boolean;
  readonly allocationClass?: string;
}

const OWNER_CACHE = "_gosxFlagshipFrameGraphPlans";
const liveOwners = new Set<any>();

export function createDefaultFlagshipConfig(width: number, height: number): FlagshipPipelineConfig {
  validateDimensions(width, height);
  return {
    width,
    height,
    hdrFormat: "rgba16float",
    enableStudioIBL: true,
    enableVSM: true,
    enableVisBuffer: true,
    enablePlanarReflector: true,
    enableGTAO: true,
    enableSSR: true,
    enableRadianceCascades: true,
    enableOpticsAgX: true,
    enableSelenaPost: true,
    agxLook: "default",
    edrHeadroom: 1,
    glareStrength: 0.15,
    iblPreset: "studio",
  };
}

function validateDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError("Flagship frame dimensions must be positive safe integers");
  }
  if (!Number.isSafeInteger(width * height * 16)) {
    throw new RangeError("Flagship frame dimensions exceed safe texture allocation sizes");
  }
}

function bytesPerPixel(format: FlagshipHDRFormat): number {
  return format === "rgba32float" ? 16 : 8;
}

function mipChainBytes(width: number, height: number, bytesPerTexel: number, layers: number): number {
  let total = 0;
  let mipWidth = width;
  let mipHeight = height;
  while (true) {
    total += mipWidth * mipHeight * bytesPerTexel * layers;
    if (mipWidth === 1 && mipHeight === 1) return total;
    mipWidth = Math.max(1, Math.floor(mipWidth / 2));
    mipHeight = Math.max(1, Math.floor(mipHeight / 2));
  }
}

function configSignature(config: FlagshipPipelineConfig): string {
  return `flagship-framegraph-v1:${JSON.stringify([
    config.width,
    config.height,
    config.hdrFormat,
    config.enableStudioIBL,
    config.enableVSM,
    config.enableVisBuffer,
    config.enablePlanarReflector,
    config.enableGTAO,
    config.enableSSR,
    config.enableRadianceCascades,
    config.enableOpticsAgX,
    config.enableSelenaPost,
    config.agxLook,
    config.edrHeadroom,
    config.glareStrength,
    config.iblPreset,
  ])}`;
}

export function buildFlagshipFrameGraph(config: FlagshipPipelineConfig): FlagshipFramePlan {
  validateDimensions(config.width, config.height);
  const signature = configSignature(config);
  const pixelCount = config.width * config.height;
  const hdrPixelBytes = bytesPerPixel(config.hdrFormat);
  const hdrBytes = pixelCount * hdrPixelBytes;
  const reflectionWidth = Math.max(1, Math.ceil(config.width / 2));
  const reflectionHeight = Math.max(1, Math.ceil(config.height / 2));
  const reflectionBytes = reflectionWidth * reflectionHeight * hdrPixelBytes;
  const aoWidth = Math.max(1, Math.ceil(config.width / 4));
  const aoHeight = Math.max(1, Math.ceil(config.height / 4));
  const aoBytes = aoWidth * aoHeight * 4;
  const cascadeWidth = Math.max(1, Math.ceil(config.width / 8));
  const cascadeHeight = Math.max(1, Math.ceil(config.height / 8));
  const shadowWidth = Math.max(1, Math.ceil(config.width / 4));
  const shadowHeight = Math.max(1, Math.ceil(config.height / 4));
  const cubemapBytes = 256 * 256 * 8 * 6;
  const prefilteredBytes = mipChainBytes(256, 256, 8, 6);
  const irradianceBytes = mipChainBytes(32, 32, 8, 6);
  const resourceSizes: RegisteredResource[] = [
    { name: "ibl-cubemap", byteSize: cubemapBytes },
    { name: "ibl-prefiltered", byteSize: prefilteredBytes },
    { name: "ibl-irradiance", byteSize: irradianceBytes },
    { name: "environment-irradiance", byteSize: irradianceBytes, external: true },
    { name: "vsm-shadow-map", byteSize: shadowWidth * shadowHeight * 4, allocationClass: "r32float" },
    { name: "vsm-page-pool", kind: "buffer", byteSize: 4 * 1024 * 1024 },
    { name: "shadow-fallback", byteSize: shadowWidth * shadowHeight * 4, external: true, allocationClass: "r32float" },
    { name: "scene-depth", byteSize: pixelCount * 4, allocationClass: "depth32float" },
    { name: "visbuffer-id", byteSize: pixelCount * 4, allocationClass: "r32float" },
    { name: "visbuffer-barycentrics", byteSize: pixelCount * 4, allocationClass: "rgba8unorm" },
    { name: "scene-hdr", byteSize: hdrBytes, allocationClass: config.hdrFormat },
    { name: "planar-reflection", byteSize: reflectionBytes, allocationClass: config.hdrFormat },
    { name: "planar-color", byteSize: hdrBytes, allocationClass: config.hdrFormat },
    { name: "gtao-mask", byteSize: aoBytes, allocationClass: "r32float" },
    { name: "gtao-color", byteSize: hdrBytes, allocationClass: config.hdrFormat },
    { name: "ssr-reflection", byteSize: reflectionBytes, allocationClass: config.hdrFormat },
    { name: "ssr-mask", byteSize: aoBytes, allocationClass: "r32float" },
    { name: "ssr-color", byteSize: hdrBytes, allocationClass: config.hdrFormat },
    { name: "radiance-cascade-volume", byteSize: cascadeWidth * cascadeHeight * 16 * 8, allocationClass: config.hdrFormat },
    { name: "radiance-color", byteSize: hdrBytes, allocationClass: config.hdrFormat },
    { name: "agx-look-lut", byteSize: 256 * 16 * hdrPixelBytes, external: true, allocationClass: config.hdrFormat },
    { name: "optics-color", byteSize: hdrBytes, allocationClass: config.hdrFormat },
    { name: "selena-bloom", byteSize: reflectionBytes, allocationClass: config.hdrFormat },
    { name: "selena-color", byteSize: hdrBytes, allocationClass: config.hdrFormat },
    { name: "swapchain-color", byteSize: pixelCount * 4, external: true, allocationClass: "rgba8unorm" },
  ];
  const graph = new WebGPUFrameGraph();
  for (const resource of resourceSizes) graph.registerResource({ kind: "texture", ...resource });

  graph.registerPass({
    name: "StudioIBL",
    writes: ["ibl-cubemap", "ibl-prefiltered", "ibl-irradiance"],
  });
  graph.registerPass({
    name: "VSMShadow",
    reads: [config.enableStudioIBL ? "ibl-irradiance" : "environment-irradiance"],
    writes: ["vsm-shadow-map", "vsm-page-pool"],
  });
  const sceneReads = [
    config.enableVSM ? "vsm-shadow-map" : "shadow-fallback",
    config.enableStudioIBL ? "ibl-irradiance" : "environment-irradiance",
  ];
  graph.registerPass({
    name: config.enableVisBuffer ? "VisBuffer" : "OpaqueHDR",
    reads: sceneReads,
    writes: config.enableVisBuffer
      ? ["scene-hdr", "scene-depth", "visbuffer-id", "visbuffer-barycentrics"]
      : ["scene-hdr", "scene-depth"],
  });

  let colorInput = "scene-hdr";
  const optionalStages: ReadonlyArray<{
    readonly enabled: boolean;
    readonly name: string;
    readonly extraReads: readonly string[];
    readonly writes: readonly string[];
    readonly colorOutput: string;
  }> = [
    { enabled: config.enablePlanarReflector, name: "PlanarReflector", extraReads: ["scene-depth"], writes: ["planar-reflection", "planar-color"], colorOutput: "planar-color" },
    { enabled: config.enableGTAO, name: "GTAO", extraReads: ["scene-depth"], writes: ["gtao-mask", "gtao-color"], colorOutput: "gtao-color" },
    { enabled: config.enableSSR, name: "SSR", extraReads: ["scene-depth", ...(config.enableGTAO ? ["gtao-mask"] : [])], writes: ["ssr-reflection", "ssr-mask", "ssr-color"], colorOutput: "ssr-color" },
    { enabled: config.enableRadianceCascades, name: "RadianceCascades", extraReads: ["scene-depth", ...(config.enableGTAO && !config.enableSSR ? ["gtao-mask"] : [])], writes: ["radiance-cascade-volume", "radiance-color"], colorOutput: "radiance-color" },
    { enabled: config.enableOpticsAgX, name: "OpticsAgXEDR", extraReads: ["agx-look-lut"], writes: ["optics-color"], colorOutput: "optics-color" },
    { enabled: config.enableSelenaPost, name: "SelenaPostChain", extraReads: [], writes: ["selena-bloom", "selena-color"], colorOutput: "selena-color" },
  ];
  for (const stage of optionalStages) {
    graph.registerPass({
      name: stage.name,
      reads: [colorInput, ...stage.extraReads],
      writes: stage.writes,
    });
    if (stage.enabled) colorInput = stage.colorOutput;
  }
  graph.registerPass({ name: "Present", reads: [colorInput], writes: ["swapchain-color"], sideEffect: true });

  const frameGraphPlan = graph.compile({ outputs: ["swapchain-color"] });
  const logicalBytes = frameGraphPlan.telemetry.logicalBytes;
  const resourceBytes: FlagshipResourceBytesSummary = {
    registeredBytes: resourceSizes
      .filter((resource) => !resource.external)
      .reduce((total, resource) => total + resource.byteSize, 0),
    logicalBytes,
    allocatedBytes: frameGraphPlan.telemetry.allocatedBytes,
    aliasedBytesSaved: frameGraphPlan.telemetry.aliasedBytesSaved,
    savedBytes: frameGraphPlan.telemetry.savedBytes,
    byResource: Object.fromEntries(resourceSizes.map((resource) => [resource.name, resource.byteSize])),
  };
  return {
    frameGraphPlan,
    orderedPasses: frameGraphPlan.order,
    activePasses: frameGraphPlan.passes,
    culledPasses: frameGraphPlan.culledPasses,
    telemetry: frameGraphPlan.telemetry,
    resourceBytes,
    aliasedSavingsRatio: logicalBytes > 0 ? frameGraphPlan.telemetry.savedBytes / logicalBytes : 0,
    signature,
  };
}

function configFromContext(ctx: any): FlagshipPipelineConfig {
  const width = ctx.width ?? ctx.frame?.width ?? 1;
  const height = ctx.height ?? ctx.frame?.height ?? 1;
  const defaults = createDefaultFlagshipConfig(width, height);
  const environment = ctx.environment ?? {};
  const supplied = ctx.config ?? environment.flagshipPipeline ?? environment.frameGraphConfig ?? {};
  const result: Record<string, unknown> = { ...defaults };
  const keys = Object.keys(defaults) as Array<keyof FlagshipPipelineConfig>;
  for (const key of keys) {
    if (supplied[key] !== undefined) result[key] = supplied[key];
    else if (environment[key] !== undefined) result[key] = environment[key];
  }
  result.width = width;
  result.height = height;
  return result as unknown as FlagshipPipelineConfig;
}

function ownerPlanCache(owner: any): Map<string, FlagshipFramePlan> {
  if (!owner || (typeof owner !== "object" && typeof owner !== "function")) {
    throw new TypeError("A flagship frame owner object is required");
  }
  let cache = owner[OWNER_CACHE] as Map<string, FlagshipFramePlan> | undefined;
  if (!(cache instanceof Map)) {
    cache = new Map<string, FlagshipFramePlan>();
    owner[OWNER_CACHE] = cache;
  }
  liveOwners.add(owner);
  return cache;
}

export function runAliasedFlagshipFrame(ctx: any): FlagshipFrameExecution {
  const owner = ctx.owner;
  const config = configFromContext(ctx);
  const cache = ownerPlanCache(owner);
  const signature = configSignature(config);
  let plan = cache.get(signature);
  if (!plan) {
    plan = buildFlagshipFrameGraph(config);
    cache.set(signature, plan);
  }

  const passResults: Record<string, unknown> = {};
  const passTelemetry: FlagshipPassTelemetry[] = [];
  const handlers = ctx.passHandlers as Record<string, FlagshipPassHandler | { execute: FlagshipPassHandler }> | undefined;
  const baseContext = {
    owner,
    device: ctx.device,
    encoder: ctx.encoder,
    environment: ctx.environment,
    frame: ctx.frame,
    width: config.width,
    height: config.height,
    colorView: ctx.colorView,
    config,
    plan,
  };
  const executedPasses: string[] = [];
  plan.activePasses.forEach((pass, passIndex) => {
    executedPasses.push(pass.name);
    const handler = handlers?.[pass.name];
    let handlerInvoked = false;
    let result: unknown;
    if (typeof handler === "function") {
      handlerInvoked = true;
      result = handler({ ...baseContext, pass, passIndex });
    } else if (handler && typeof handler.execute === "function") {
      handlerInvoked = true;
      result = handler.execute({ ...baseContext, pass, passIndex });
    }
    if (handlerInvoked) passResults[pass.name] = result;
    passTelemetry.push({ passName: pass.name, passIndex, handlerInvoked, result });
  });

  const executionTelemetry: Record<string, unknown> = {
    ...plan.telemetry,
    signature,
    orderedPasses: plan.orderedPasses,
    activePasses: plan.activePasses.map((pass) => pass.name),
    culledPasses: plan.culledPasses,
    executedPasses,
    passTelemetry,
    resourceBytes: plan.resourceBytes,
    aliasedSavingsRatio: plan.aliasedSavingsRatio,
  };
  owner._gosxFrameGraphTelemetry = executionTelemetry;
  if (ctx.frame && typeof ctx.frame === "object") {
    owner._gosxFrameGraphFrame = ctx.frame;
    ctx.frame.frameGraph = executionTelemetry;
  }
  return { plan, signature, executedPasses, passResults, passTelemetry, telemetry: executionTelemetry };
}

export function disposeFlagshipFrameGraph(owner?: any): void {
  const dispose = (target: any): void => {
    if (!target || (typeof target !== "object" && typeof target !== "function")) return;
    const cache = target[OWNER_CACHE] as Map<string, FlagshipFramePlan> | undefined;
    cache?.clear();
    const frame = target._gosxFrameGraphFrame as any;
    if (frame?.frameGraph === target._gosxFrameGraphTelemetry) delete frame.frameGraph;
    delete target[OWNER_CACHE];
    delete target._gosxFrameGraphFrame;
    delete target._gosxFrameGraphTelemetry;
    liveOwners.delete(target);
  };
  if (owner !== undefined) {
    dispose(owner);
    return;
  }
  for (const target of liveOwners) dispose(target);
}

export const runAliasedFrame = runAliasedFlagshipFrame;

export type { FrameGraphPlan, FrameGraphPass, FrameGraphTelemetry };
