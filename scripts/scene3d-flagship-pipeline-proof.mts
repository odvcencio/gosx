// Real Chromium WebGPU proof for the complete Scene3D flagship pipeline.
// Run with --software for the SwiftShader lane or omit it for hardware Chromium.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import {
  STUDIO_IBL_GENERATE_WGSL,
  STUDIO_IBL_PREFILTER_WGSL,
} from "../client/runtime/scene3d/studio-ibl-wgpu.mts";
import {
  PLANAR_REFLECTOR_BLUR_WGSL,
  PLANAR_REFLECTOR_COMPOSITE_WGSL,
  TRANSMISSION_DISPERSION_WGSL,
} from "../client/runtime/scene3d/planar-reflector-wgpu.mts";
import {
  SELENA_CURL_PARTICLES_COMPUTE_WGSL,
  SELENA_CURL_PARTICLES_RENDER_WGSL,
  SELENA_POST_CINEMATIC_WGSL,
} from "../client/runtime/scene3d/selena-effect-wgpu.mts";
import {
  createOpticsTonemapWGSL,
  opticsTonemapParams,
} from "../client/runtime/scene3d/optics-tonemap-wgpu.mts";

export type FlagshipLook = "default" | "punchy" | "golden" | "noir";

export interface FlagshipProofArgs {
  software: boolean;
  out: string | null;
  receipt: string | null;
  look: FlagshipLook;
  width: number;
  height: number;
}

const FLAGSHIP_LOOKS: readonly FlagshipLook[] = ["default", "punchy", "golden", "noir"];
export const FLAGSHIP_MIN_DIMENSION = 16;
export const FLAGSHIP_MAX_DIMENSION = 4096;

function parseDimension(value: string, option: string): number {
  if (!/^\d+$/.test(value)) throw new TypeError(`${option} must be an integer from ${FLAGSHIP_MIN_DIMENSION} to ${FLAGSHIP_MAX_DIMENSION}`);
  const dimension = Number(value);
  if (!Number.isSafeInteger(dimension) || dimension < FLAGSHIP_MIN_DIMENSION || dimension > FLAGSHIP_MAX_DIMENSION) {
    throw new RangeError(`${option} must be an integer from ${FLAGSHIP_MIN_DIMENSION} to ${FLAGSHIP_MAX_DIMENSION}`);
  }
  return dimension;
}

/** Parse the proof CLI without launching a browser. */
export function parseFlagshipProofArgs(argv: readonly string[] = process.argv.slice(2)): FlagshipProofArgs {
  let software = false;
  let out: string | null = null;
  let receipt: string | null = null;
  let look: FlagshipLook = "default";
  let width = 640;
  let height = 360;

  const valueAfter = (index: number, option: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith("--")) throw new TypeError(`${option} requires a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    switch (argument) {
      case "--software":
        software = true;
        break;
      case "--out":
        out = valueAfter(index, argument);
        index++;
        break;
      case "--receipt":
        receipt = valueAfter(index, argument);
        index++;
        break;
      case "--look": {
        const value = valueAfter(index, argument);
        if (!(FLAGSHIP_LOOKS as readonly string[]).includes(value)) {
          throw new TypeError(`--look must be one of ${FLAGSHIP_LOOKS.join("|")}`);
        }
        look = value as FlagshipLook;
        index++;
        break;
      }
      case "--width":
        width = parseDimension(valueAfter(index, argument), argument);
        index++;
        break;
      case "--height":
        height = parseDimension(valueAfter(index, argument), argument);
        index++;
        break;
      default:
        throw new TypeError(`unknown flagship proof argument: ${argument}`);
    }
  }

  return { software, out, receipt, look, width, height };
}

export interface FlagshipStage {
  label: string;
  code: string;
  kind: "compute" | "render";
  entryPoint: string;
  vertexEntryPoint?: string;
  vertexCode?: string;
}

const FLAGSHIP_SCENE_WGSL = /* wgsl */ `
struct SceneParams {
  resolution: vec2f,
  time: f32,
  exposure: f32,
};
@group(0) @binding(0) var environmentTex: texture_2d_array<f32>;
@group(0) @binding(1) var<uniform> scene: SceneParams;

struct SceneVertexOutput {
  @builtin(position) clipPosition: vec4f,
};
@vertex
fn sceneVertex(@builtin(vertex_index) vertexIndex: u32) -> SceneVertexOutput {
  let points = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var output: SceneVertexOutput;
  output.clipPosition = vec4f(points[vertexIndex], 0.0, 1.0);
  return output;
}

fn cubeCoordinate(direction: vec3f) -> vec3f {
  let d = normalize(direction);
  let a = abs(d);
  var face = 0.0;
  var uv = vec2f(0.0);
  if (a.x >= a.y && a.x >= a.z) {
    if (d.x >= 0.0) { face = 0.0; uv = vec2f(-d.z, -d.y) / a.x; }
    else { face = 1.0; uv = vec2f(d.z, -d.y) / a.x; }
  } else if (a.y >= a.z) {
    if (d.y >= 0.0) { face = 2.0; uv = vec2f(d.x, d.z) / a.y; }
    else { face = 3.0; uv = vec2f(d.x, -d.z) / a.y; }
  } else {
    if (d.z >= 0.0) { face = 4.0; uv = vec2f(d.x, -d.y) / a.z; }
    else { face = 5.0; uv = vec2f(-d.x, -d.y) / a.z; }
  }
  return vec3f(uv * 0.5 + vec2f(0.5), face);
}
fn sampleEnvironment(direction: vec3f) -> vec3f {
  let coordinate = cubeCoordinate(direction);
  let extent = textureDimensions(environmentTex, 0);
  let pixel = clamp(vec2i(coordinate.xy * vec2f(extent)), vec2i(0), vec2i(extent) - vec2i(1));
  return textureLoad(environmentTex, pixel, i32(coordinate.z), 0).rgb;
}
fn sphereHit(origin: vec3f, direction: vec3f, center: vec3f, radius: f32) -> f32 {
  let offset = origin - center;
  let halfB = dot(offset, direction);
  let discriminant = halfB * halfB - (dot(offset, offset) - radius * radius);
  if (discriminant < 0.0) { return -1.0; }
  let nearHit = -halfB - sqrt(discriminant);
  if (nearHit > 0.001) { return nearHit; }
  let farHit = -halfB + sqrt(discriminant);
  if (farHit > 0.001) { return farHit; }
  return -1.0;
}
fn softboxHighlight(normal: vec3f, lightDirection: vec3f, power: f32) -> f32 {
  return pow(max(dot(reflect(-lightDirection, normal), vec3f(0.0, 0.0, 1.0)), 0.0), power);
}

@fragment
fn sceneFragment(@builtin(position) fragmentPosition: vec4f) -> @location(0) vec4f {
  let uv = fragmentPosition.xy / scene.resolution;
  let aspect = scene.resolution.x / max(scene.resolution.y, 1.0);
  let origin = vec3f(0.0, 0.05, -3.6);
  let direction = normalize(vec3f((uv.x - 0.5) * 2.9 * aspect, (0.5 - uv.y) * 2.0, 1.8));
  let heroCenter = vec3f(0.0, 0.34, 0.35);
  let heroRadius = 0.84;
  let heroDistance = sphereHit(origin, direction, heroCenter, heroRadius);
  let floorY = -0.58;
  var floorDistance = -1.0;
  if (direction.y < -0.025) { floorDistance = (floorY - origin.y) / direction.y; }

  var color = sampleEnvironment(direction) * 0.62;
  color = color + vec3f(0.004, 0.007, 0.016);
  if (floorDistance > 0.0 && (heroDistance < 0.0 || floorDistance < heroDistance)) {
    let floorPosition = origin + direction * floorDistance;
    let reflectedEnvironment = sampleEnvironment(reflect(direction, vec3f(0.0, 1.0, 0.0)));
    let tile = floor(floorPosition.xz * vec2f(2.4, 1.6));
    let checker = select(0.0, 1.0, (i32(tile.x) + i32(tile.y)) % 2 == 0);
    let gridCoord = fract(floorPosition.xz * vec2f(2.4, 1.6));
    let gridLine = 1.0 - smoothstep(0.0, 0.035, min(min(gridCoord.x, 1.0 - gridCoord.x), min(gridCoord.y, 1.0 - gridCoord.y)));
    let mirrorDistance = length((floorPosition.xz - vec2f(0.0, 0.42)) * vec2f(1.25, 0.72));
    let sphereReflection = exp(-mirrorDistance * mirrorDistance * 3.2);
    color = reflectedEnvironment * (0.22 + checker * 0.035);
    color = color + vec3f(0.025, 0.033, 0.052) + vec3f(0.12, 0.25, 0.36) * gridLine * 0.22;
    color = color + vec3f(0.16, 0.72, 1.05) * sphereReflection * 0.72;
    color = color + vec3f(1.2, 0.43, 0.13) * exp(-abs(floorPosition.x - 0.24) * 7.0 - abs(floorPosition.z - 0.2) * 1.3) * 0.35;
  } else if (heroDistance > 0.0) {
    let position = origin + direction * heroDistance;
    let normal = normalize(position - heroCenter);
    let view = normalize(-direction);
    let reflected = sampleEnvironment(reflect(direction, normal));
    let refractedR = sampleEnvironment(refract(direction, normal, 1.0 / 1.47));
    let refractedG = sampleEnvironment(refract(direction, normal, 1.0 / 1.51));
    let refractedB = sampleEnvironment(refract(direction, normal, 1.0 / 1.56));
    let dispersion = vec3f(refractedR.r, refractedG.g, refractedB.b);
    let fresnel = pow(1.0 - max(dot(normal, view), 0.0), 5.0);
    let facet = 0.93 + 0.07 * sin(atan2(normal.y, normal.x) * 12.0 + normal.z * 18.0);
    let glintA = softboxHighlight(normal, normalize(vec3f(-0.52, 0.68, -0.52)), 52.0);
    let glintB = softboxHighlight(normal, normalize(vec3f(0.7, 0.24, -0.66)), 34.0);
    color = mix(dispersion * vec3f(0.82, 1.08, 1.3), reflected, 0.32 + fresnel * 0.62) * facet;
    color = color + vec3f(1.0, 0.82, 0.61) * glintA * 2.8;
    color = color + vec3f(0.15, 0.75, 1.0) * glintB * 1.4;
    color = color + vec3f(0.04, 0.62, 0.95) * fresnel * 0.55;
  }
  return vec4f(max(color * scene.exposure, vec3f(0.0)), 1.0);
}
`;

const OPTICS_FULLSCREEN_VERTEX_WGSL = /* wgsl */ `
struct OpticsVertexOutput {
  @builtin(position) clipPosition: vec4f,
  @location(0) uv: vec2f,
};
@vertex
fn opticsVertex(@builtin(vertex_index) vertexIndex: u32) -> OpticsVertexOutput {
  let points = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var output: OpticsVertexOutput;
  output.clipPosition = vec4f(points[vertexIndex], 0.0, 1.0);
  output.uv = points[vertexIndex] * 0.5 + vec2f(0.5);
  return output;
}
`;

/** Return every live shader stage used by the flagship frame sequence. */
export function createFlagshipStageManifest(look: FlagshipLook = "default"): FlagshipStage[] {
  if (!(FLAGSHIP_LOOKS as readonly string[]).includes(look)) throw new TypeError(`unsupported flagship look: ${look}`);
  return [
    { label: "studio-ibl-generate", code: STUDIO_IBL_GENERATE_WGSL, kind: "compute", entryPoint: "generateStudioCube" },
    { label: "studio-ibl-prefilter", code: STUDIO_IBL_PREFILTER_WGSL, kind: "compute", entryPoint: "prefilterStudioCube" },
    { label: "flagship-showcase-scene", code: FLAGSHIP_SCENE_WGSL, kind: "render", vertexEntryPoint: "sceneVertex", entryPoint: "sceneFragment" },
    { label: "selena-curl-particles-compute", code: SELENA_CURL_PARTICLES_COMPUTE_WGSL, kind: "compute", entryPoint: "updateParticles" },
    { label: "selena-curl-particles-render", code: SELENA_CURL_PARTICLES_RENDER_WGSL, kind: "render", vertexEntryPoint: "particleVertex", entryPoint: "particleFragment" },
    { label: "planar-reflector-blur", code: PLANAR_REFLECTOR_BLUR_WGSL, kind: "compute", entryPoint: "blurMain" },
    { label: "planar-reflector-composite", code: PLANAR_REFLECTOR_COMPOSITE_WGSL, kind: "render", vertexEntryPoint: "fullscreenVertex", entryPoint: "compositeMain" },
    { label: "transmission-dispersion", code: TRANSMISSION_DISPERSION_WGSL, kind: "render", vertexCode: PLANAR_REFLECTOR_COMPOSITE_WGSL, vertexEntryPoint: "fullscreenVertex", entryPoint: "transmissionMain" },
    { label: "optics-agx-edr-tonemap", code: createOpticsTonemapWGSL({ mapper: "agx", gamut: "display-p3", look, glare: true }), kind: "render", vertexCode: OPTICS_FULLSCREEN_VERTEX_WGSL, vertexEntryPoint: "opticsVertex", entryPoint: "fragmentMain" },
    { label: "selena-post-cinematic", code: SELENA_POST_CINEMATIC_WGSL, kind: "render", vertexEntryPoint: "fullscreenVertex", entryPoint: "cinematicFragment" },
  ];
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** CRC-32 as specified by the PNG container format. */
export function pngCRC32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encode tightly packed RGBA8 pixels as a dependency-free PNG. */
export function encodePNG(width: number, height: number, rgba: Uint8Array): Uint8Array {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError("PNG dimensions must be positive integers");
  }
  if (rgba.byteLength !== width * height * 4) throw new RangeError("RGBA pixel byte count must equal width * height * 4");

  const chunk = (type: string, data: ReturnType<typeof Buffer.alloc>): ReturnType<typeof Buffer.alloc> => {
    const result = Buffer.alloc(12 + data.byteLength);
    result.writeUInt32BE(data.byteLength, 0);
    result.write(type, 4, 4, "ascii");
    data.copy(result, 8);
    result.writeUInt32BE(pngCRC32(result.subarray(4, 8 + data.byteLength)), 8 + data.byteLength);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row++) {
    const target = row * (stride + 1);
    scanlines[target] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + row * stride, stride).copy(scanlines, target + 1);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(scanlines)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export interface FrameMetrics {
  nonZeroPixels: number;
  nonZeroCoverage: number;
  meanLuma: number;
  minLuma: number;
  maxLuma: number;
  dynamicRange: number;
  highlightEnergy: number;
}

function rounded(value: number): number {
  return Number(value.toFixed(6));
}

/** Analyze a tightly packed RGBA8 frame in normalized linear display values. */
export function analyzeFrameMetrics(rgba: ArrayLike<number>, width: number, height: number): FrameMetrics {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError("frame dimensions must be positive integers");
  }
  const expectedBytes = width * height * 4;
  if (!Number.isSafeInteger(expectedBytes) || rgba.length !== expectedBytes) {
    throw new RangeError("RGBA frame byte count must equal width * height * 4");
  }
  let nonZeroPixels = 0;
  let lumaSum = 0;
  let highlightSum = 0;
  let minLuma = Number.POSITIVE_INFINITY;
  let maxLuma = Number.NEGATIVE_INFINITY;
  for (let offset = 0; offset < expectedBytes; offset += 4) {
    const red = Number(rgba[offset]);
    const green = Number(rgba[offset + 1]);
    const blue = Number(rgba[offset + 2]);
    const alpha = Number(rgba[offset + 3]);
    if (![red, green, blue, alpha].every(Number.isFinite)) throw new TypeError(`frame contains a non-finite channel at byte ${offset}`);
    if ([red, green, blue, alpha].some((value) => value < 0 || value > 255)) throw new RangeError(`frame channel at byte ${offset} is outside RGBA8 range`);
    if (red > 0 || green > 0 || blue > 0) nonZeroPixels++;
    const luma = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
    lumaSum += luma;
    highlightSum += Math.max(0, luma - 0.75);
    minLuma = Math.min(minLuma, luma);
    maxLuma = Math.max(maxLuma, luma);
  }
  if (nonZeroPixels === 0 || maxLuma <= 0) throw new Error("frame is empty or black");
  const pixelCount = width * height;
  return {
    nonZeroPixels,
    nonZeroCoverage: rounded(nonZeroPixels / pixelCount),
    meanLuma: rounded(lumaSum / pixelCount),
    minLuma: rounded(minLuma),
    maxLuma: rounded(maxLuma),
    dynamicRange: rounded(maxLuma - minLuma),
    highlightEnergy: rounded(highlightSum / pixelCount),
  };
}

export interface FlagshipReceipt {
  ok: true;
  backend: string;
  adapter: string;
  frameMs: number;
  width: number;
  height: number;
  look: FlagshipLook;
  passesExecuted: string[];
  nonZeroPixels: number;
  meanLuma: number;
  maxLuma: number;
  sha256: string;
  pngPath: string | null;
}

export interface CreateFlagshipReceiptInput {
  backend: string;
  adapter: string;
  frameMs: number;
  width: number;
  height: number;
  look: FlagshipLook;
  passesExecuted: readonly string[];
  metrics: FrameMetrics;
  pngBytes: Uint8Array;
  pngPath: string | null;
}

/** Build the deterministic JSON receipt for a validated PNG frame. */
export function createFlagshipReceipt(input: CreateFlagshipReceiptInput): FlagshipReceipt {
  if (!Number.isFinite(input.frameMs) || input.frameMs < 0) throw new RangeError("frameMs must be a finite non-negative number");
  if (!FLAGSHIP_LOOKS.includes(input.look)) throw new TypeError(`unsupported flagship look: ${input.look}`);
  if (input.pngBytes.byteLength === 0) throw new RangeError("PNG bytes must not be empty");
  return {
    ok: true,
    backend: input.backend,
    adapter: input.adapter,
    frameMs: rounded(input.frameMs),
    width: input.width,
    height: input.height,
    look: input.look,
    passesExecuted: [...input.passesExecuted],
    nonZeroPixels: input.metrics.nonZeroPixels,
    meanLuma: input.metrics.meanLuma,
    maxLuma: input.metrics.maxLuma,
    sha256: createHash("sha256").update(input.pngBytes).digest("hex"),
    pngPath: input.pngPath,
  };
}

interface FrameProof {
  frameMs: number;
  width: number;
  height: number;
  rgba: number[];
  adapter: string;
  passesExecuted: string[];
}

const FLAGSHIP_PASSES = [
  "studio-ibl-generate",
  "studio-ibl-prefilter-mip-chain",
  "flagship-showcase-scene-hdr",
  "selena-curl-particles-compute",
  "selena-curl-particles-render",
  "planar-reflector-blur-horizontal",
  "planar-reflector-blur-vertical",
  "planar-reflector-composite",
  "transmission-dispersion",
  "optics-agx-edr-tonemap-glare",
  "selena-post-cinematic-halation-grain",
] as const;

function isCliEntry(): boolean {
  const entry = process.argv[1];
  return Boolean(entry && import.meta.url === pathToFileURL(path.resolve(entry)).href);
}

async function runFlagshipProof(args: FlagshipProofArgs): Promise<void> {
  const width = args.width;
  const height = args.height;
  const pngPath = args.out ? path.resolve(args.out) : null;
  const receiptPath = args.receipt ? path.resolve(args.receipt) : null;
  const root = fileURLToPath(new URL("../", import.meta.url));
  const toolsDir = process.env.SCENE3D_TOOLS_DIR;
  const playwrightCore = process.env.GOSX_PLAYWRIGHT_CORE ||
    (toolsDir ? path.join(toolsDir, "node_modules/playwright-core") : path.join(root, "client/runtime/node_modules/playwright-core"));
  const { chromium } = createRequire(import.meta.url)(playwrightCore);
  const chromePath = process.env.CHROME_PATH || process.env.GOSX_CHROME_BIN || process.env.GOSX_E2E_CHROME || process.env.CHROME_BIN;
  const launchArgs = args.software
    ? ["--enable-unsafe-webgpu", "--use-gl=angle", "--use-angle=swiftshader", "--use-webgpu-adapter=swiftshader",
      "--enable-unsafe-swiftshader", "--use-gpu-in-tests", "--enable-features=Vulkan,UseSkiaRenderer", "--use-vulkan=swiftshader"]
    : ["--enable-unsafe-webgpu"];
  const browser = await chromium.launch({ executablePath: chromePath || undefined, args: launchArgs });
  const server = http.createServer((_req: any, res: any) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body></body></html>");
  });
  let page: any;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("failed to bind local flagship proof server");
    page = await browser.newPage({ viewport: { width, height } });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (message: any) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error: Error) => pageErrors.push(error.message));
    await page.goto(`http://127.0.0.1:${address.port}/`);
    const opticsParameters = Array.from(opticsTonemapParams({
      mapper: "agx",
      gamut: "display-p3",
      look: args.look,
      exposure: 1.2,
      paperWhite: 1.0,
      edrHeadroom: 1.45,
      glare: true,
      glareStrength: 0.88,
      chromaticGlare: 0.72,
      anamorphicGlare: 2.4,
    }));
    const proof = await page.evaluate(async ({ sources, frameWidth, frameHeight, opticsParameters }: {
      sources: FlagshipStage[];
      frameWidth: number;
      frameHeight: number;
      opticsParameters: number[];
    }): Promise<FrameProof> => {
      const gpu = (navigator as any).gpu;
      if (!gpu) throw new Error("Chromium did not expose WebGPU");
      const adapter = await gpu.requestAdapter();
      if (!adapter) throw new Error("Chromium could not acquire a WebGPU adapter");
      const device = await adapter.requestDevice();
      const uncaptured: string[] = [];
      device.addEventListener("uncapturederror", (event: any) => uncaptured.push(event.error.message));
      const compileFailures: string[] = [];
      const modules = new Map<string, any>();
      const vertexModules = new Map<string, any>();
      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");
      for (const source of sources) {
        const module = device.createShaderModule({ label: source.label, code: source.code });
        modules.set(source.label, module);
        const info = await module.getCompilationInfo();
        for (const message of info.messages) {
          if (message.type === "error") compileFailures.push(`${source.label}: ${message.message}`);
        }
        if (source.kind === "render") {
          const vertexCode = source.vertexCode ?? source.code;
          const vertexModule = vertexCode === source.code ? module : device.createShaderModule({ label: `${source.label}-vertex`, code: vertexCode });
          vertexModules.set(source.label, vertexModule);
          if (vertexModule !== module) {
            const vertexInfo = await vertexModule.getCompilationInfo();
            for (const message of vertexInfo.messages) {
              if (message.type === "error") compileFailures.push(`${source.label} vertex: ${message.message}`);
            }
          }
        }
      }

      const pipelines = new Map<string, any>();
      const pipelineTargets: Record<string, string> = {
        "flagship-showcase-scene": "rgba16float",
        "selena-curl-particles-render": "rgba16float",
        "planar-reflector-composite": "rgba16float",
        "transmission-dispersion": "rgba16float",
        "optics-agx-edr-tonemap": "rgba16float",
        "selena-post-cinematic": "rgba8unorm",
      };
      for (const source of sources) {
        const module = modules.get(source.label);
        if (source.kind === "compute") {
          pipelines.set(source.label, device.createComputePipeline({
            label: `${source.label}-pipeline`,
            layout: "auto",
            compute: { module, entryPoint: source.entryPoint },
          }));
        } else {
          const targetFormat = pipelineTargets[source.label];
          if (!targetFormat) throw new Error(`missing render target format for ${source.label}`);
          const blend = source.label === "selena-curl-particles-render" ? {
            color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          } : undefined;
          pipelines.set(source.label, device.createRenderPipeline({
            label: `${source.label}-pipeline`,
            layout: "auto",
            vertex: { module: vertexModules.get(source.label) ?? module, entryPoint: source.vertexEntryPoint },
            fragment: { module, entryPoint: source.entryPoint, targets: [{ format: targetFormat, ...(blend ? { blend } : {}) }] },
            primitive: { topology: "triangle-list" },
          }));
        }
      }
      const pipelineValidation = await device.popErrorScope();
      const pipelineMemory = await device.popErrorScope();
      if (pipelineValidation) compileFailures.push(`pipeline validation: ${pipelineValidation.message}`);
      if (pipelineMemory) compileFailures.push(`pipeline out-of-memory: ${pipelineMemory.message}`);
      if (compileFailures.length) throw new Error(compileFailures.join("\n"));

      const textureUsage = (globalThis as any).GPUTextureUsage;
      const bufferUsage = (globalThis as any).GPUBufferUsage;
      const mapMode = (globalThis as any).GPUMapMode;
      const hdrFormat = "rgba16float";
      const makeTexture = (label: string, size: any, format = hdrFormat, usage = textureUsage.TEXTURE_BINDING | textureUsage.RENDER_ATTACHMENT, mipLevelCount = 1) =>
        device.createTexture({ label, size, format, usage, mipLevelCount });
      const makeUniform = (label: string, bytes: ArrayBuffer | ArrayBufferView) => {
        const source = ArrayBuffer.isView(bytes) ? bytes : new Uint8Array(bytes);
        const size = Math.max(16, (source.byteLength + 3) & ~3);
        const buffer = device.createBuffer({ label, size, usage: bufferUsage.UNIFORM | bufferUsage.COPY_DST });
        device.queue.writeBuffer(buffer, 0, source as ArrayBufferView);
        return buffer;
      };
      const makeBindGroup = (pipelineName: string, entries: any[]) => device.createBindGroup({
        layout: pipelines.get(pipelineName).getBindGroupLayout(0),
        entries,
      });
      const runComputePass = (encoder: any, name: string, bindGroup: any, x: number, y = 1, z = 1) => {
        const pass = encoder.beginComputePass({ label: `${name}-pass` });
        pass.setPipeline(pipelines.get(name));
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(x, y, z);
        pass.end();
      };
      const runRenderPass = (encoder: any, name: string, view: any, bindGroup: any, clearValue = { r: 0, g: 0, b: 0, a: 1 }, loadOp = "clear", drawCount = 3, instanceCount = 1) => {
        const pass = encoder.beginRenderPass({
          label: `${name}-pass`,
          colorAttachments: [{ view, clearValue, loadOp, storeOp: "store" }],
        });
        pass.setPipeline(pipelines.get(name));
        if (bindGroup) pass.setBindGroup(0, bindGroup);
        pass.draw(drawCount, instanceCount);
        pass.end();
      };

      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");
      const cubeSize = 16;
      const mipCount = Math.floor(Math.log2(cubeSize)) + 1;
      const irradianceSize = 4;
      const cubeUsage = textureUsage.STORAGE_BINDING | textureUsage.TEXTURE_BINDING;
      const sourceCube = makeTexture("flagship-studio-softbox-source-cube", [cubeSize, cubeSize, 6], hdrFormat, cubeUsage);
      const prefilteredCube = makeTexture("flagship-studio-softbox-prefiltered-mip-chain", [cubeSize, cubeSize, 6], hdrFormat, cubeUsage, mipCount);
      const irradianceCube = makeTexture("flagship-studio-softbox-irradiance-cube", [irradianceSize, irradianceSize, 6], hdrFormat, cubeUsage);
      const cubeArrayView = (texture: any, mipLevel = 0) => texture.createView({
        dimension: "2d-array",
        baseArrayLayer: 0,
        arrayLayerCount: 6,
        baseMipLevel: mipLevel,
        mipLevelCount: 1,
      });
      const generateParameters = new ArrayBuffer(32);
      const generateView = new DataView(generateParameters);
      [cubeSize, 8, 0, 0].forEach((value, index) => generateView.setUint32(index * 4, value, true));
      generateView.setFloat32(16, 1.0, true);
      const generateUniform = makeUniform("flagship-studio-generate-params", generateParameters);
      const generateBindGroup = makeBindGroup("studio-ibl-generate", [
        { binding: 0, resource: { buffer: generateUniform } },
        { binding: 1, resource: cubeArrayView(sourceCube) },
      ]);
      const prefilterBindGroups: any[] = [];
      for (let mip = 0; mip < mipCount; mip++) {
        const mipSize = Math.max(1, cubeSize >> mip);
        const prefilterParameters = new ArrayBuffer(32);
        const prefilterView = new DataView(prefilterParameters);
        [mipSize, mip, cubeSize, 16].forEach((value, index) => prefilterView.setUint32(index * 4, value, true));
        const roughness = mipCount === 1 ? 0.0 : 0.06 + (mip / (mipCount - 1)) * 0.82;
        [roughness, 1.08, irradianceSize, 0].forEach((value, index) => prefilterView.setFloat32(16 + index * 4, value, true));
        const prefilterUniform = makeUniform(`flagship-studio-prefilter-params-mip-${mip}`, prefilterParameters);
        prefilterBindGroups.push(makeBindGroup("studio-ibl-prefilter", [
          { binding: 0, resource: { buffer: prefilterUniform } },
          { binding: 1, resource: cubeArrayView(sourceCube) },
          { binding: 2, resource: cubeArrayView(prefilteredCube, mip) },
          { binding: 3, resource: cubeArrayView(irradianceCube) },
        ]));
      }

      const sceneTexture = makeTexture("flagship-hdr-showcase-scene", [frameWidth, frameHeight, 1]);
      const sceneParameters = makeUniform("flagship-scene-params", new Float32Array([frameWidth, frameHeight, 0.38, 0.82]));
      const sceneBindGroup = makeBindGroup("flagship-showcase-scene", [
        { binding: 0, resource: prefilteredCube.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 6 }) },
        { binding: 1, resource: { buffer: sceneParameters } },
      ]);

      const particleCount = 96;
      const particleInputData = new Float32Array(particleCount * 8);
      for (let index = 0; index < particleCount; index++) {
        const offset = index * 8;
        const angle = index * 2.399963229728653;
        const radius = 0.18 + 0.83 * ((index % 12) / 12);
        particleInputData[offset] = Math.cos(angle) * radius;
        particleInputData[offset + 1] = Math.sin(angle) * radius * 0.74 + 0.06;
        particleInputData[offset + 2] = 0.12 + (index % 7) * 0.035;
        particleInputData[offset + 3] = 1;
        particleInputData[offset + 4] = -Math.sin(angle) * 0.075;
        particleInputData[offset + 5] = Math.cos(angle) * 0.075;
        particleInputData[offset + 6] = 0;
        particleInputData[offset + 7] = (index % 3) * 0.25;
      }
      const particleInput = device.createBuffer({ label: "flagship-particle-input", size: particleInputData.byteLength, usage: bufferUsage.STORAGE | bufferUsage.COPY_DST });
      const particleOutput = device.createBuffer({ label: "flagship-particle-curl-output", size: particleInputData.byteLength, usage: bufferUsage.STORAGE });
      device.queue.writeBuffer(particleInput, 0, particleInputData);
      const effect = new Float32Array(40);
      effect[0] = 1 / 60;
      effect[1] = 0.38;
      effect[2] = particleCount;
      effect[3] = 0.5;
      effect.set([0, 0, 0.2, 0], 4);
      effect.set([0.8, 0.9, 2.2, 0.045], 8);
      effect[12] = 1;
      effect[17] = 1;
      effect[22] = 1;
      effect[27] = 1;
      effect.set([1, 0, 0, 0], 28);
      effect.set([0, 1, 0, 0], 32);
      effect.set([0.05, 0.72, 1, 0.85], 36);
      const effectUniform = makeUniform("flagship-particle-effect-params", effect);
      const particleComputeBindGroup = makeBindGroup("selena-curl-particles-compute", [
        { binding: 0, resource: { buffer: particleInput } },
        { binding: 1, resource: { buffer: particleOutput } },
        { binding: 2, resource: { buffer: effectUniform } },
      ]);
      const particleRenderBindGroup = makeBindGroup("selena-curl-particles-render", [
        { binding: 0, resource: { buffer: particleOutput } },
        { binding: 1, resource: { buffer: effectUniform } },
      ]);

      const blurUsage = textureUsage.TEXTURE_BINDING | textureUsage.STORAGE_BINDING;
      const blurTextureX = makeTexture("flagship-reflector-blur-horizontal", [frameWidth, frameHeight, 1], hdrFormat, blurUsage);
      const blurTextureY = makeTexture("flagship-reflector-blur-vertical", [frameWidth, frameHeight, 1], hdrFormat, blurUsage);
      const blurBindGroup = (source: any, output: any, axisX: number, axisY: number) => {
        const bytes = new ArrayBuffer(24);
        const view = new DataView(bytes);
        view.setUint32(0, frameWidth, true);
        view.setUint32(4, frameHeight, true);
        view.setInt32(8, axisX, true);
        view.setInt32(12, axisY, true);
        view.setFloat32(16, 2.4, true);
        view.setFloat32(20, 0.48, true);
        const uniform = makeUniform("flagship-reflector-blur-params", bytes);
        return makeBindGroup("planar-reflector-blur", [
          { binding: 0, resource: source.createView() },
          { binding: 1, resource: output.createView() },
          { binding: 2, resource: { buffer: uniform } },
        ]);
      };
      const blurXBindGroup = blurBindGroup(sceneTexture, blurTextureX, 1, 0);
      const blurYBindGroup = blurBindGroup(blurTextureX, blurTextureY, 0, 1);

      const compositeTexture = makeTexture("flagship-reflector-composite-hdr", [frameWidth, frameHeight, 1]);
      const compositeUniform = makeUniform("flagship-reflector-composite-params", new Float32Array([0.28, 0.88, 0.055, 0]));
      const compositeBindGroup = makeBindGroup("planar-reflector-composite", [
        { binding: 0, resource: sceneTexture.createView() },
        { binding: 1, resource: blurTextureY.createView() },
        { binding: 2, resource: { buffer: compositeUniform } },
      ]);
      const dispersionTexture = makeTexture("flagship-transmission-dispersion-hdr", [frameWidth, frameHeight, 1]);
      const dispersionUniform = makeUniform("flagship-transmission-params", new Float32Array([1.47, 1.51, 1.56, 1.45, 0.09, 0.035, 0.018, 0.82]));
      const dispersionBindGroup = makeBindGroup("transmission-dispersion", [
        { binding: 0, resource: compositeTexture.createView() },
        { binding: 1, resource: { buffer: dispersionUniform } },
      ]);

      const opticsTexture = makeTexture("flagship-optics-tonemap-edr-hdr", [frameWidth, frameHeight, 1]);
      const opticsSampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "nearest" });
      const opticsUniform = makeUniform("flagship-optics-agx-edr-params", new Float32Array(opticsParameters));
      const opticsBindGroup = makeBindGroup("optics-agx-edr-tonemap", [
        { binding: 0, resource: dispersionTexture.createView() },
        { binding: 1, resource: opticsSampler },
        { binding: 2, resource: { buffer: opticsUniform } },
      ]);

      const depthTexture = makeTexture("flagship-selena-post-depth", [frameWidth, frameHeight, 1], "r32float", textureUsage.TEXTURE_BINDING | textureUsage.COPY_DST);
      const depthValues = new Float32Array(frameWidth * frameHeight);
      for (let index = 0; index < depthValues.length; index++) depthValues[index] = 0.2 + 0.55 * ((index % frameWidth) / Math.max(frameWidth - 1, 1));
      device.queue.writeTexture({ texture: depthTexture }, depthValues, { bytesPerRow: frameWidth * 4, rowsPerImage: frameHeight }, [frameWidth, frameHeight, 1]);
      const postUniform = makeUniform("flagship-selena-post-params", new Float32Array([
        frameWidth, frameHeight, 0.38, 0.52, 1.0, 0.35, 0.006, 0.92, 0.25, 0, 0, 0,
      ]));
      const postBindGroup = makeBindGroup("selena-post-cinematic", [
        { binding: 0, resource: dispersionTexture.createView() },
        { binding: 1, resource: depthTexture.createView() },
        { binding: 2, resource: { buffer: postUniform } },
      ]);
      const outputTexture = makeTexture("flagship-final-rgba8", [frameWidth, frameHeight, 1], "rgba8unorm", textureUsage.RENDER_ATTACHMENT | textureUsage.COPY_SRC);
      const bytesPerRow = Math.ceil(frameWidth * 4 / 256) * 256;
      const readback = device.createBuffer({ label: "flagship-final-readback", size: bytesPerRow * frameHeight, usage: bufferUsage.COPY_DST | bufferUsage.MAP_READ });

      const frameStart = performance.now();
      const encoder = device.createCommandEncoder({ label: "scene3d-flagship-pipeline-frame" });
      runComputePass(encoder, "studio-ibl-generate", generateBindGroup, Math.ceil(cubeSize / 8), Math.ceil(cubeSize / 8), 6);
      for (let mip = 0; mip < mipCount; mip++) {
        const mipSize = Math.max(1, cubeSize >> mip);
        runComputePass(encoder, "studio-ibl-prefilter", prefilterBindGroups[mip], Math.ceil(mipSize / 8), Math.ceil(mipSize / 8), 6);
      }
      runRenderPass(encoder, "flagship-showcase-scene", sceneTexture.createView(), sceneBindGroup, { r: 0.003, g: 0.006, b: 0.016, a: 1 });
      runComputePass(encoder, "selena-curl-particles-compute", particleComputeBindGroup, Math.ceil(particleCount / 64));
      runRenderPass(encoder, "selena-curl-particles-render", sceneTexture.createView(), particleRenderBindGroup, undefined, "load", 6, particleCount);
      runComputePass(encoder, "planar-reflector-blur", blurXBindGroup, Math.ceil(frameWidth / 8), Math.ceil(frameHeight / 8));
      runComputePass(encoder, "planar-reflector-blur", blurYBindGroup, Math.ceil(frameWidth / 8), Math.ceil(frameHeight / 8));
      runRenderPass(encoder, "planar-reflector-composite", compositeTexture.createView(), compositeBindGroup);
      runRenderPass(encoder, "transmission-dispersion", dispersionTexture.createView(), dispersionBindGroup);
      runRenderPass(encoder, "optics-agx-edr-tonemap", opticsTexture.createView(), opticsBindGroup);
      runRenderPass(encoder, "selena-post-cinematic", outputTexture.createView(), postBindGroup);
      encoder.copyTextureToBuffer({ texture: outputTexture }, { buffer: readback, bytesPerRow, rowsPerImage: frameHeight }, [frameWidth, frameHeight, 1]);
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      const frameMs = performance.now() - frameStart;
      await readback.mapAsync(mapMode.READ);
      const mapped = new Uint8Array(readback.getMappedRange());
      const rgba = new Array<number>(frameWidth * frameHeight * 4);
      for (let row = 0; row < frameHeight; row++) {
        const sourceOffset = row * bytesPerRow;
        const targetOffset = row * frameWidth * 4;
        for (let column = 0; column < frameWidth * 4; column++) rgba[targetOffset + column] = mapped[sourceOffset + column]!;
      }
      readback.unmap();
      const frameValidation = await device.popErrorScope();
      const frameMemory = await device.popErrorScope();
      const errors = [
        ...(frameValidation ? [`frame validation: ${frameValidation.message}`] : []),
        ...(frameMemory ? [`frame out-of-memory: ${frameMemory.message}`] : []),
        ...uncaptured.map((message) => `uncaptured WebGPU error: ${message}`),
      ];
      const adapterInfo = adapter.info;
      const adapterDescription = adapterInfo?.description || adapterInfo?.device || "WebGPU adapter";
      device.destroy();
      if (errors.length) throw new Error(errors.join("\n"));
      return {
        frameMs,
        width: frameWidth,
        height: frameHeight,
        rgba,
        adapter: adapterDescription,
        passesExecuted: [...sources.map((source) => source.label), "studio-ibl-prefilter-mip-chain", "planar-reflector-blur-horizontal", "planar-reflector-blur-vertical"],
      };
    }, { sources: createFlagshipStageManifest(args.look), frameWidth: width, frameHeight: height, opticsParameters }) as FrameProof;
    assert.deepEqual(consoleErrors, [], "Chromium console must be clean");
    assert.deepEqual(pageErrors, [], "Chromium page must exit cleanly");

    const rgba = Uint8Array.from(proof.rgba);
    const metrics = analyzeFrameMetrics(rgba, width, height);
    assert.ok(metrics.dynamicRange > 0.02, "flagship frame must have a visible dynamic range");
    assert.ok(metrics.maxLuma > 0.2, "flagship frame must preserve highlight energy");
    const pngBytes = encodePNG(width, height, rgba);
    if (pngPath) {
      fs.mkdirSync(path.dirname(pngPath), { recursive: true });
      fs.writeFileSync(pngPath, pngBytes);
    }
    const receipt = createFlagshipReceipt({
      backend: args.software ? "swiftshader" : "hardware",
      adapter: proof.adapter,
      frameMs: proof.frameMs,
      width,
      height,
      look: args.look,
      passesExecuted: [...FLAGSHIP_PASSES],
      metrics,
      pngBytes,
      pngPath,
    });
    if (receiptPath) {
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
      fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    }
    console.log("Scene3D flagship pipeline proof", JSON.stringify(receipt));
  } finally {
    try {
      if (page) await page.close();
    } finally {
      try {
        await browser.close();
      } finally {
        server.close();
      }
    }
  }
}

if (isCliEntry()) {
  try {
    const args = parseFlagshipProofArgs();
    runFlagshipProof(args).catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
