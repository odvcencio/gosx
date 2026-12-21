// Real Chromium WebGPU proof for the Wave 40 Scene3D beauty shaders.
// Run with --software for a SwiftShader lane or omit it for hardware Chromium.
import assert from "node:assert/strict";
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

export type BeautyShader = {
  label: string;
  code: string;
  kind: "compute" | "render";
  entryPoint: string;
  vertexEntryPoint?: string;
  vertexCode?: string;
};

/** Return all live Wave 40 beauty shaders and their pipeline entry points. */
export function createBeautyShaderManifest(): BeautyShader[] {
  return [
    { label: "studio-ibl-generate", code: STUDIO_IBL_GENERATE_WGSL, kind: "compute", entryPoint: "generateStudioCube" },
    { label: "studio-ibl-prefilter", code: STUDIO_IBL_PREFILTER_WGSL, kind: "compute", entryPoint: "prefilterStudioCube" },
    { label: "selena-curl-particles-compute", code: SELENA_CURL_PARTICLES_COMPUTE_WGSL, kind: "compute", entryPoint: "updateParticles" },
    { label: "selena-curl-particles-render", code: SELENA_CURL_PARTICLES_RENDER_WGSL, kind: "render", vertexEntryPoint: "particleVertex", entryPoint: "particleFragment" },
    { label: "planar-reflector-blur", code: PLANAR_REFLECTOR_BLUR_WGSL, kind: "compute", entryPoint: "blurMain" },
    { label: "planar-reflector-composite", code: PLANAR_REFLECTOR_COMPOSITE_WGSL, kind: "render", vertexEntryPoint: "fullscreenVertex", entryPoint: "compositeMain" },
    { label: "transmission-dispersion", code: TRANSMISSION_DISPERSION_WGSL, kind: "render", vertexEntryPoint: "fullscreenVertex", vertexCode: PLANAR_REFLECTOR_COMPOSITE_WGSL, entryPoint: "transmissionMain" },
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
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row++) {
    const target = row * (stride + 1);
    scanlines[target] = 0; // PNG filter: None
    Buffer.from(rgba.buffer, rgba.byteOffset + row * stride, stride).copy(scanlines, target + 1);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(scanlines)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

type FrameProof = {
  shadersCompiled: string[];
  frameMs: number;
  width: number;
  height: number;
  rgba: number[];
  adapter: string;
};

function isCliEntry(): boolean {
  const entry = process.argv[1];
  return Boolean(entry && import.meta.url === pathToFileURL(path.resolve(entry)).href);
}

async function runBeautyShowcase(): Promise<void> {
  const width = 256;
  const height = 144;
  const software = process.argv.includes("--software");
  const outIndex = process.argv.indexOf("--out-png");
  const pngPath = outIndex >= 0 ? path.resolve(process.argv[outIndex + 1] ?? "") : null;
  if (outIndex >= 0 && (!process.argv[outIndex + 1] || process.argv[outIndex + 1]!.startsWith("--"))) {
    throw new Error("--out-png requires a file path");
  }

  const root = fileURLToPath(new URL("../", import.meta.url));
  const toolsDir = process.env.SCENE3D_TOOLS_DIR;
  const playwrightCore = process.env.GOSX_PLAYWRIGHT_CORE ||
    (toolsDir ? path.join(toolsDir, "node_modules/playwright-core") : path.join(root, "client/runtime/node_modules/playwright-core"));
  const { chromium } = createRequire(import.meta.url)(playwrightCore);
  const chromePath = process.env.CHROME_PATH || process.env.GOSX_CHROME_BIN || process.env.GOSX_E2E_CHROME || process.env.CHROME_BIN;
  const launchArgs = software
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
    if (!address || typeof address === "string") throw new Error("failed to bind local beauty proof server");
    page = await browser.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (message: any) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error: Error) => pageErrors.push(error.message));
    await page.goto(`http://127.0.0.1:${address.port}/`);
    const proof = await page.evaluate(async ({ sources, frameWidth, frameHeight }: { sources: BeautyShader[]; frameWidth: number; frameHeight: number }): Promise<FrameProof> => {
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
      const format = "rgba16float";
      for (const source of sources) {
        const module = modules.get(source.label);
        if (source.kind === "compute") {
          pipelines.set(source.label, device.createComputePipeline({
            label: `${source.label}-pipeline`, layout: "auto",
            compute: { module, entryPoint: source.entryPoint },
          }));
        } else {
          const targets = [{ format: source.label === "selena-post-cinematic" ? "rgba8unorm" : format }];
          const blend = source.label === "selena-curl-particles-render" ? {
            color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          } : undefined;
          const vertexModule = vertexModules.get(source.label) ?? module;
          pipelines.set(source.label, device.createRenderPipeline({
            label: `${source.label}-pipeline`, layout: "auto",
            vertex: { module: vertexModule, entryPoint: source.vertexEntryPoint },
            fragment: { module, entryPoint: source.entryPoint, targets: [{ ...targets[0], ...(blend ? { blend } : {}) }] },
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
      const createTexture = (label: string, size: any, textureFormat = format, usage = textureUsage.TEXTURE_BINDING | textureUsage.RENDER_ATTACHMENT) =>
        device.createTexture({ label, size, format: textureFormat, usage });
      const createUniform = (label: string, bytes: ArrayBuffer | ArrayBufferView) => {
        const source = ArrayBuffer.isView(bytes) ? bytes : new Uint8Array(bytes);
        const buffer = device.createBuffer({ label, size: Math.max(16, (source.byteLength + 3) & ~3), usage: bufferUsage.UNIFORM | bufferUsage.COPY_DST });
        device.queue.writeBuffer(buffer, 0, source as ArrayBufferView);
        return buffer;
      };
      const createBindGroup = (pipelineName: string, entries: any[]) => device.createBindGroup({
        layout: pipelines.get(pipelineName).getBindGroupLayout(0), entries,
      });
      const makeComputePass = (encoder: any, name: string, bindGroup: any, x: number, y = 1, z = 1) => {
        const pass = encoder.beginComputePass({ label: `${name}-pass` });
        pass.setPipeline(pipelines.get(name));
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(x, y, z);
        pass.end();
      };
      const makeRenderPass = (encoder: any, name: string, view: any, bindGroup: any, targetFormat = format, clearValue = { r: 0, g: 0, b: 0, a: 1 }, drawCount = 3, instanceCount = 1) => {
        const pass = encoder.beginRenderPass({
          label: `${name}-pass`,
          colorAttachments: [{ view, clearValue, loadOp: "clear", storeOp: "store" }],
        });
        pass.setPipeline(pipelines.get(name));
        if (bindGroup) pass.setBindGroup(0, bindGroup);
        pass.draw(drawCount, instanceCount);
        pass.end();
      };
      const frameStart = performance.now();
      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");

      // Generate and prefilter the cyber-neon studio environment cube.
      const cubeSize = 8;
      const cubeUsage = textureUsage.STORAGE_BINDING | textureUsage.TEXTURE_BINDING;
      const sourceCube = createTexture("beauty-studio-source-cube", [cubeSize, cubeSize, 6], "rgba16float", cubeUsage);
      const filteredCube = createTexture("beauty-studio-prefiltered-cube", [cubeSize, cubeSize, 6], "rgba16float", cubeUsage);
      const irradianceCube = createTexture("beauty-studio-irradiance-cube", [4, 4, 6], "rgba16float", cubeUsage);
      const cubeView = (texture: any) => texture.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 6 });
      const generateParams = new ArrayBuffer(32);
      const generateView = new DataView(generateParams);
      [cubeSize, 4, 0, 0].forEach((value, index) => generateView.setUint32(index * 4, value, true));
      generateView.setFloat32(16, 1.45, true);
      const generateUniform = createUniform("beauty-studio-generate-params", generateParams);
      const generateBindGroup = createBindGroup("studio-ibl-generate", [
        { binding: 0, resource: { buffer: generateUniform } },
        { binding: 1, resource: cubeView(sourceCube) },
      ]);

      const prefilterParams = new ArrayBuffer(32);
      const prefilterView = new DataView(prefilterParams);
      [cubeSize, 0, cubeSize, 8].forEach((value, index) => prefilterView.setUint32(index * 4, value, true));
      [0.48, 1.45, 4, 0].forEach((value, index) => prefilterView.setFloat32(16 + index * 4, value, true));
      const prefilterUniform = createUniform("beauty-studio-prefilter-params", prefilterParams);
      const prefilterBindGroup = createBindGroup("studio-ibl-prefilter", [
        { binding: 0, resource: { buffer: prefilterUniform } },
        { binding: 1, resource: cubeView(sourceCube) },
        { binding: 2, resource: cubeView(filteredCube) },
        { binding: 3, resource: cubeView(irradianceCube) },
      ]);

      // Initialize and curl a compact deterministic particle field.
      const particleCount = 64;
      const particleInputData = new Float32Array(particleCount * 8);
      for (let index = 0; index < particleCount; index++) {
        const offset = index * 8;
        const angle = index * 2.399963229728653;
        const radius = 0.12 + 0.72 * ((index % 8) / 8);
        particleInputData[offset] = Math.cos(angle) * radius;
        particleInputData[offset + 1] = Math.sin(angle) * radius * 0.72;
        particleInputData[offset + 2] = 0.18 + (index % 5) * 0.025;
        particleInputData[offset + 3] = 1;
        particleInputData[offset + 4] = -Math.sin(angle) * 0.08;
        particleInputData[offset + 5] = Math.cos(angle) * 0.08;
        particleInputData[offset + 6] = 0;
        particleInputData[offset + 7] = (index % 3) * 0.25;
      }
      const particleInput = device.createBuffer({ label: "beauty-particle-input", size: particleInputData.byteLength, usage: bufferUsage.STORAGE | bufferUsage.COPY_DST });
      const particleOutput = device.createBuffer({ label: "beauty-particle-output", size: particleInputData.byteLength, usage: bufferUsage.STORAGE });
      device.queue.writeBuffer(particleInput, 0, particleInputData);
      const effect = new Float32Array(40);
      effect[0] = 1 / 60;
      effect[1] = 0.75;
      effect[2] = particleCount;
      effect[3] = 0.65;
      effect.set([0, 0, 0.2, 0], 4);
      effect.set([0.8, 0.9, 2.2, 0.055], 8);
      effect[12] = 1; effect[17] = 1; effect[22] = 1; effect[27] = 1;
      effect.set([1, 0, 0, 0], 28);
      effect.set([0, 1, 0, 0], 32);
      effect.set([0.04, 0.82, 1, 0.86], 36);
      const effectUniform = createUniform("beauty-particle-effect-uniform", effect);
      const particleComputeBindGroup = createBindGroup("selena-curl-particles-compute", [
        { binding: 0, resource: { buffer: particleInput } },
        { binding: 1, resource: { buffer: particleOutput } },
        { binding: 2, resource: { buffer: effectUniform } },
      ]);
      const particleRenderBindGroup = createBindGroup("selena-curl-particles-render", [
        { binding: 0, resource: { buffer: particleOutput } },
        { binding: 1, resource: { buffer: effectUniform } },
      ]);
      const sceneTexture = createTexture("beauty-particle-scene", [frameWidth, frameHeight, 1]);

      // Two-axis reflector blur, reflection composite, and glass dispersion.
      const blurTextureX = createTexture("beauty-reflector-blur-x", [frameWidth, frameHeight, 1], format, textureUsage.STORAGE_BINDING | textureUsage.TEXTURE_BINDING);
      const blurTextureY = createTexture("beauty-reflector-blur-y", [frameWidth, frameHeight, 1], format, textureUsage.STORAGE_BINDING | textureUsage.TEXTURE_BINDING);
      const blurBinding = (source: any, output: any, axisX: number, axisY: number) => {
        const bytes = new ArrayBuffer(24);
        const view = new DataView(bytes);
        view.setUint32(0, frameWidth, true); view.setUint32(4, frameHeight, true);
        view.setInt32(8, axisX, true); view.setInt32(12, axisY, true);
        view.setFloat32(16, 2.5, true); view.setFloat32(20, 0.42, true);
        const uniform = createUniform("beauty-reflector-blur-uniform", bytes);
        return createBindGroup("planar-reflector-blur", [
          { binding: 0, resource: source.createView() },
          { binding: 1, resource: output.createView() },
          { binding: 2, resource: { buffer: uniform } },
        ]);
      };
      const blurXBindGroup = blurBinding(sceneTexture, blurTextureX, 1, 0);
      const blurYBindGroup = blurBinding(blurTextureX, blurTextureY, 0, 1);
      const compositeTexture = createTexture("beauty-reflector-composite", [frameWidth, frameHeight, 1]);
      const compositeUniform = createUniform("beauty-reflector-composite-uniform", new Float32Array([0.3, 0.84, 0.04, 0]));
      const compositeBindGroup = createBindGroup("planar-reflector-composite", [
        { binding: 0, resource: sceneTexture.createView() },
        { binding: 1, resource: blurTextureY.createView() },
        { binding: 2, resource: { buffer: compositeUniform } },
      ]);
      const transmissionTexture = createTexture("beauty-transmission-dispersion", [frameWidth, frameHeight, 1]);
      const transmissionUniform = createUniform("beauty-transmission-uniform", new Float32Array([1.02, 1.04, 1.08, 1.2, 0.015, 0.025, 0.035, 0.45]));
      const transmissionBindGroup = createBindGroup("transmission-dispersion", [
        { binding: 0, resource: compositeTexture.createView() },
        { binding: 1, resource: { buffer: transmissionUniform } },
      ]);

      // Cinematic AgX finish into the requested 8-bit readback surface.
      const depthTexture = createTexture("beauty-post-depth", [frameWidth, frameHeight, 1], "r32float", textureUsage.TEXTURE_BINDING | textureUsage.COPY_DST);
      const depth = new Float32Array(frameWidth * frameHeight);
      for (let index = 0; index < depth.length; index++) depth[index] = 0.25 + 0.6 * ((index % frameWidth) / Math.max(frameWidth - 1, 1));
      device.queue.writeTexture({ texture: depthTexture }, depth, { bytesPerRow: frameWidth * 4, rowsPerImage: frameHeight }, [frameWidth, frameHeight, 1]);
      const postUniform = createUniform("beauty-post-uniform", new Float32Array([frameWidth, frameHeight, 1.25, 0.85, 0.7, 0.045, 1.1, 0.35, 0.45, 0, 0, 0]));
      const postBindGroup = createBindGroup("selena-post-cinematic", [
        { binding: 0, resource: transmissionTexture.createView() },
        { binding: 1, resource: depthTexture.createView() },
        { binding: 2, resource: { buffer: postUniform } },
      ]);
      const outputTexture = createTexture("beauty-final-rgba8", [frameWidth, frameHeight, 1], "rgba8unorm", textureUsage.RENDER_ATTACHMENT | textureUsage.COPY_SRC);
      const bytesPerRow = Math.ceil(frameWidth * 4 / 256) * 256;
      const readback = device.createBuffer({ label: "beauty-final-readback", size: bytesPerRow * frameHeight, usage: bufferUsage.COPY_DST | bufferUsage.MAP_READ });

      const encoder = device.createCommandEncoder({ label: "scene3d-beauty-showcase-frame" });
      makeComputePass(encoder, "studio-ibl-generate", generateBindGroup, Math.ceil(cubeSize / 8), Math.ceil(cubeSize / 8), 6);
      makeComputePass(encoder, "studio-ibl-prefilter", prefilterBindGroup, Math.ceil(cubeSize / 8), Math.ceil(cubeSize / 8), 6);
      makeComputePass(encoder, "selena-curl-particles-compute", particleComputeBindGroup, 1);
      const particlePass = encoder.beginRenderPass({
        label: "selena-curl-particles-render-pass",
        colorAttachments: [{ view: sceneTexture.createView(), clearValue: { r: 0.012, g: 0.006, b: 0.035, a: 1 }, loadOp: "clear", storeOp: "store" }],
      });
      particlePass.setPipeline(pipelines.get("selena-curl-particles-render"));
      particlePass.setBindGroup(0, particleRenderBindGroup);
      particlePass.draw(6, particleCount);
      particlePass.end();
      makeComputePass(encoder, "planar-reflector-blur", blurXBindGroup, Math.ceil(frameWidth / 8), Math.ceil(frameHeight / 8));
      makeComputePass(encoder, "planar-reflector-blur", blurYBindGroup, Math.ceil(frameWidth / 8), Math.ceil(frameHeight / 8));
      makeRenderPass(encoder, "planar-reflector-composite", compositeTexture.createView(), compositeBindGroup);
      makeRenderPass(encoder, "transmission-dispersion", transmissionTexture.createView(), transmissionBindGroup);
      makeRenderPass(encoder, "selena-post-cinematic", outputTexture.createView(), postBindGroup, "rgba8unorm");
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
      device.destroy();
      if (errors.length) throw new Error(errors.join("\n"));
      return {
        shadersCompiled: sources.map((source) => source.label), frameMs, width: frameWidth, height: frameHeight, rgba,
        adapter: adapter.info?.description || adapter.info?.device || "WebGPU adapter",
      };
    }, { sources: createBeautyShaderManifest(), frameWidth: width, frameHeight: height }) as FrameProof;
    assert.deepEqual(consoleErrors, [], "Chromium console must be clean");
    assert.deepEqual(pageErrors, [], "Chromium page must exit cleanly");

    const rgba = Uint8Array.from(proof.rgba);
    const channelSums = [0, 0, 0];
    const channelSquares = [0, 0, 0];
    let nonZeroPixels = 0;
    for (let offset = 0; offset < rgba.length; offset += 4) {
      let nonZero = false;
      for (let channel = 0; channel < 3; channel++) {
        const value = rgba[offset + channel]!;
        channelSums[channel]! += value;
        channelSquares[channel]! += value * value;
        if (value > 0) nonZero = true;
      }
      if (nonZero) nonZeroPixels++;
    }
    const pixelCount = width * height;
    const meanRGB = channelSums.map((sum) => Number((sum / pixelCount).toFixed(3)));
    const rgbVariance = channelSums.map((sum, channel) => channelSquares[channel]! / pixelCount - (sum / pixelCount) ** 2);
    assert.ok(nonZeroPixels > 0, "beauty showcase readback must not be blank");
    assert.ok(rgbVariance.every((variance) => variance > 0.01), "beauty showcase must have variance in all RGB channels");
    assert.ok(Math.max(...meanRGB) - Math.min(...meanRGB) > 0.1, "beauty showcase RGB channel means must be distinct");

    if (pngPath) {
      fs.mkdirSync(path.dirname(pngPath), { recursive: true });
      fs.writeFileSync(pngPath, encodePNG(width, height, rgba));
    }
    const summary = {
      shadersCompiled: proof.shadersCompiled,
      frameMs: Number(proof.frameMs.toFixed(3)),
      width,
      height,
      nonZeroPixels,
      meanRGB,
      pngPath,
      backend: { mode: software ? "software" : "hardware", adapter: proof.adapter },
    };
    console.log("Scene3D beauty showcase proof", JSON.stringify(summary));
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
  runBeautyShowcase().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
