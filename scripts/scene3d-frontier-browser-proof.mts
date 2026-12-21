// Real Chromium proof for the Scene3D frontier shaders. It compiles the live
// source modules and exercises one AgX frame; --software uses the repo's Dawn /
// SwiftShader launch settings for a deterministic software lane.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import ts from "../client/runtime/node_modules/typescript/lib/typescript.js";
import {
  buildRadianceCascadeIntervals,
  buildRadianceCascadeMergeWGSL,
  buildRadianceCascadeTraceWGSL,
  buildRadianceCascadesConfig,
} from "../client/runtime/scene3d/radiance-cascades-wgpu.mts";
import { createOpticsTonemapWGSL } from "../client/runtime/scene3d/optics-tonemap-wgpu.mts";
import { generateSWRasterWGSL } from "../client/runtime/scene3d/sw-raster-wgpu.mts";
import {
  visBufferTileClassifyWGSL,
  visBufferTileDispatchArgsWGSL,
} from "../client/runtime/scene3d/visbuffer-tile-classify.mts";

const software = process.argv.includes("--software");

const root = fileURLToPath(new URL("../", import.meta.url));

type ShaderSource = { label: string; code: string; kind: "compute" | "fragment"; entryPoint: string };

function classic(relativePath: string, expose = ""): Record<string, any> {
  const source = fs.readFileSync(path.join(root, relativePath), "utf8");
  const output = ts.transpileModule(source + expose, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
    fileName: relativePath,
  });
  assert.equal((output.diagnostics ?? []).length, 0, relativePath + " transpiles cleanly");
  const context: Record<string, any> = { window: {} };
  vm.runInNewContext(output.outputText, context, { filename: relativePath });
  return context;
}

function templateConstant(relativePath: string, name: string): string {
  const source = fs.readFileSync(path.join(root, relativePath), "utf8");
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp("(?:var|const)\\s+" + escaped + "\\s*=\\s*`([\\s\\S]*?)`\\s*;"));
  assert.ok(match, "live shader constant " + name + " exists in " + relativePath);
  return match[1]!;
}

function frontierShaders(): ShaderSource[] {
  const taau = classic("client/runtime/scene3d/taau-wgpu.ts").window.__gosx_scene3d_taau_wgpu_api;
  const gpuScene = classic("client/runtime/scene3d/gpu-scene-wgpu.ts").window.__gosx_scene3d_gpu_scene_wgpu_api;
  const dofContext = classic("client/runtime/scene3d/dof-wgpu.ts",
    "\nglobalThis.__frontierDof = { standard: WGSL_POST_DOF_STANDARD_FRAGMENT };\n");
  const bloomContext = classic("client/runtime/scene3d/webgpu-bloom.ts",
    "\nglobalThis.__frontierBloom = { prefilter: WGSL_BLOOM_KAWASE_PREFILTER, downsample: WGSL_BLOOM_KAWASE_DOWNSAMPLE, upsample: WGSL_BLOOM_KAWASE_UPSAMPLE };\n");
  const dof = dofContext.__frontierDof;
  const bloom = bloomContext.__frontierBloom;
  assert.ok(taau && gpuScene && dof && bloom, "Scene3D live shader exports are available");

  const config = buildRadianceCascadesConfig({ cascadeCount: 2, width: 16, height: 16 });
  const intervals = buildRadianceCascadeIntervals(config);
  const opts: ShaderSource[] = [
    { label: "taau-reactive-mask", code: taau.WGSL_TAAU_REACTIVE_MASK_CS, kind: "compute", entryPoint: "buildReactiveMask" },
    { label: "taau-dilate-velocity", code: taau.WGSL_TAAU_DILATE_VELOCITY_CS, kind: "compute", entryPoint: "dilateVelocity" },
    { label: "taau-accumulate", code: taau.WGSL_TAAU_ACCUMULATE_CS, kind: "compute", entryPoint: "accumulateTAAU" },
    { label: "taau-rcas", code: taau.WGSL_TAAU_RCAS_CS, kind: "compute", entryPoint: "sharpenRCAS" },
    { label: "dof", code: dof.standard, kind: "fragment", entryPoint: "fragmentMain" },
    { label: "dual-kawase-prefilter", code: bloom.prefilter, kind: "fragment", entryPoint: "fragmentMain" },
    { label: "dual-kawase-downsample", code: bloom.downsample, kind: "fragment", entryPoint: "fragmentMain" },
    { label: "dual-kawase-upsample", code: bloom.upsample, kind: "fragment", entryPoint: "fragmentMain" },
    { label: "dual-kawase-composite", code: templateConstant("client/runtime/scene3d/webgpu.ts", "WGSL_POST_BLOOM_COMPOSITE_FRAGMENT"), kind: "fragment", entryPoint: "fragmentMain" },
    { label: "optics-agx", code: createOpticsTonemapWGSL({ mapper: "agx", gamut: "srgb" }), kind: "fragment", entryPoint: "fragmentMain" },
    { label: "optics-pbr-neutral", code: createOpticsTonemapWGSL({ mapper: "pbr-neutral", gamut: "srgb" }), kind: "fragment", entryPoint: "fragmentMain" },
    { label: "sw-raster", code: generateSWRasterWGSL(), kind: "compute", entryPoint: "rasterize" },
    { label: "visbuffer-tile-classify", code: visBufferTileClassifyWGSL(gpuScene.WGSL_GPU_SCENE_STRUCTS), kind: "compute", entryPoint: "classifyVisBufferTiles" },
    { label: "visbuffer-tile-dispatch-args", code: visBufferTileDispatchArgsWGSL(), kind: "compute", entryPoint: "writeMaterialDispatchArgs" },
    { label: "radiance-cascade-trace", code: buildRadianceCascadeTraceWGSL(intervals[0]!, config.skyColor), kind: "compute", entryPoint: "main" },
    { label: "radiance-cascade-merge", code: buildRadianceCascadeMergeWGSL(true, config.skyColor), kind: "compute", entryPoint: "main" },
  ];
  for (const shader of opts) assert.ok(shader.code.trim(), shader.label + " has live WGSL source");
  return opts;
}

const shaders = frontierShaders();
const playwrightCore = process.env.GOSX_PLAYWRIGHT_CORE ||
  (process.env.SCENE3D_TOOLS_DIR
    ? path.join(process.env.SCENE3D_TOOLS_DIR, "node_modules/playwright-core")
    : path.join(root, "client/runtime/node_modules/playwright-core"));
const { chromium } = createRequire(import.meta.url)(playwrightCore);
const browser = await chromium.launch({
  executablePath: process.env.GOSX_CHROME_BIN || process.env.CHROME_BIN || undefined,
  args: software ? ["--enable-unsafe-webgpu", "--use-gl=angle", "--use-angle=swiftshader", "--use-webgpu-adapter=swiftshader",
    "--enable-unsafe-swiftshader", "--use-gpu-in-tests", "--enable-features=Vulkan,UseSkiaRenderer", "--use-vulkan=swiftshader"] : ["--enable-unsafe-webgpu"],
});
const server = http.createServer((_req: any, res: any) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><html><body></body></html>");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("failed to bind local proof server");
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${address.port}/`);
const consoleErrors: string[] = [];
const pageErrors: string[] = [];
page.on("console", (message: any) => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("pageerror", (error: Error) => pageErrors.push(error.message));
let proof: { compiled: string[]; outputBytes: number; adapter: string } | undefined;
let runError: unknown;
try {
  proof = await page.evaluate(async (sources: ShaderSource[]) => {
    const gpu = (navigator as any).gpu;
    if (!gpu) throw new Error("Chromium did not expose WebGPU");
    const adapter = await gpu.requestAdapter();
    if (!adapter) throw new Error("Chromium could not acquire a WebGPU adapter");
    const device = await adapter.requestDevice();
    const uncaptured: string[] = [];
    device.addEventListener("uncapturederror", (event: any) => uncaptured.push(event.error.message));
    const failures: string[] = [];
    const vertexCode = `
struct VertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f, };
@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> VertexOut {
  let positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let uvs = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0));
  var out: VertexOut; out.position = vec4f(positions[index], 0.0, 1.0); out.uv = uvs[index]; return out;
}`;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    const vertex = device.createShaderModule({ label: "frontier-fullscreen-vertex", code: vertexCode });
    const vertexInfo = await vertex.getCompilationInfo();
    for (const message of vertexInfo.messages) if (message.type === "error") failures.push("fullscreen vertex: " + message.message);
    const vertexValidation = await device.popErrorScope();
    const vertexOutOfMemory = await device.popErrorScope();
    if (vertexValidation) failures.push("fullscreen vertex validation scope: " + vertexValidation.message);
    if (vertexOutOfMemory) failures.push("fullscreen vertex out-of-memory scope: " + vertexOutOfMemory.message);
    const pipelines = new Map<string, any>();
    const compiled: string[] = [];
    for (const source of sources) {
      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");
      const module = device.createShaderModule({ label: source.label, code: source.code });
      const info = await module.getCompilationInfo();
      for (const message of info.messages) {
        if (message.type === "error") failures.push(source.label + ": " + message.message);
      }
      if (source.kind === "compute") {
        pipelines.set(source.label, device.createComputePipeline({
          label: source.label + "-pipeline", layout: "auto",
          compute: { module, entryPoint: source.entryPoint },
        }));
      } else {
        pipelines.set(source.label, device.createRenderPipeline({
          label: source.label + "-pipeline", layout: "auto",
          vertex: { module: vertex, entryPoint: "vertexMain" },
          fragment: { module, entryPoint: source.entryPoint, targets: [{ format: "rgba8unorm" }] },
          primitive: { topology: "triangle-list" },
        }));
      }
      const validation = await device.popErrorScope();
      const outOfMemory = await device.popErrorScope();
      if (validation) failures.push(source.label + " validation scope: " + validation.message);
      if (outOfMemory) failures.push(source.label + " out-of-memory scope: " + outOfMemory.message);
      compiled.push(source.label);
    }

    // Render an actual non-black AgX frame and read it back from the GPU.
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    const texUsage = (globalThis as any).GPUTextureUsage;
    const bufUsage = (globalThis as any).GPUBufferUsage;
    const mapMode = (globalThis as any).GPUMapMode;
    const input = device.createTexture({ label: "frontier-agx-input", size: [2, 2, 1], format: "rgba8unorm", usage: texUsage.TEXTURE_BINDING | texUsage.COPY_DST });
    device.queue.writeTexture({ texture: input }, new Uint8Array([
      160, 96, 48, 255, 128, 72, 36, 255,
      96, 56, 28, 255, 192, 112, 56, 255,
    ]), { bytesPerRow: 8, rowsPerImage: 2 }, [2, 2, 1]);
    const uniform = device.createBuffer({ label: "frontier-agx-uniform", size: 32, usage: bufUsage.UNIFORM | bufUsage.COPY_DST });
    device.queue.writeBuffer(uniform, 0, new Float32Array([1, 1, 1, 0, 0, 0, 1, 0]));
    const bindGroup = device.createBindGroup({
      layout: pipelines.get("optics-agx").getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: input.createView() },
        { binding: 1, resource: device.createSampler({ magFilter: "nearest", minFilter: "nearest" }) },
        { binding: 2, resource: { buffer: uniform } },
      ],
    });
    const output = device.createTexture({ label: "frontier-agx-output", size: [4, 4, 1], format: "rgba8unorm", usage: texUsage.RENDER_ATTACHMENT | texUsage.COPY_SRC });
    const readback = device.createBuffer({ label: "frontier-agx-readback", size: 4 * 256, usage: bufUsage.COPY_DST | bufUsage.MAP_READ });
    const encoder = device.createCommandEncoder({ label: "frontier-agx-frame" });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: output.createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(pipelines.get("optics-agx"));
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: 256, rowsPerImage: 4 }, [4, 4, 1]);
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readback.mapAsync(mapMode.READ);
    const pixels = new Uint8Array(readback.getMappedRange()).slice();
    readback.unmap();
    const outputBytes = pixels.reduce((sum, value, index) => sum + (index % 4 === 3 ? 0 : Number(value > 2)), 0);
    if (outputBytes === 0) failures.push("AgX tone-map pass produced a blank frame");
    const validation = await device.popErrorScope();
    const outOfMemory = await device.popErrorScope();
    if (validation) failures.push("AgX frame validation scope: " + validation.message);
    if (outOfMemory) failures.push("AgX frame out-of-memory scope: " + outOfMemory.message);
    failures.push(...uncaptured.map((message) => "uncaptured WebGPU error: " + message));
    if (failures.length) {
      device.destroy();
      throw new Error(failures.join("\n"));
    }
    device.destroy();
    return { compiled, outputBytes, adapter: adapter.info?.description || adapter.info?.device || "WebGPU adapter" };
  }, shaders);
} catch (error) {
  runError = error;
} finally {
  try {
    await page.close();
  } finally {
    try {
      await browser.close();
    } finally {
      server.close();
    }
  }
}
assert.deepEqual(consoleErrors, [], "Chromium console must be clean");
assert.deepEqual(pageErrors, [], "Chromium page must exit cleanly");
if (runError) throw runError;
if (!proof) throw new Error("Chromium WebGPU proof completed");
assert.equal(proof.compiled.length, shaders.length, "every Scene3D frontier shader compiled and built a pipeline");
assert.ok(proof.outputBytes > 0, "AgX tone-map readback is non-blank");
console.log("Scene3D frontier browser proof", JSON.stringify({ software, ...proof }));
