"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { createBoardWebGPUHarness, makePointsBundle, flushAsyncWork } = require("./runtime-test-harness.ts");

// Run the exact renderer shaders in Chrome. Keep the executable override for
// local SwiftShader checks and use the shared browser for hardware tests.
const hardware = process.env.GOSX_VERIFY_POST_PIXELS === "hardware";
const software = process.env.GOSX_VERIFY_POST_PIXELS === "software" || !!process.env.GOSX_POST_PIXEL_CHROME;
test("direct WebGPU post output matches HDR effect plus present byte for byte", {
  skip: !hardware && !software,
  timeout: 120000,
}, async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  h.canvas.width = h.canvas.height = 64;
  const bundle = makePointsBundle({ id: "p", count: 1, positions: [0, 0, 0] });
  /** @type {{ kind: string, hdr: { vertex: string, vs: string, fragment: string, fs: string, topology: string }, direct: { vertex: string, vs: string, fragment: string, fs: string, topology: string } }[]} */
  const shaders = [];
  // Selena emits a full-screen triangle with its own entry points. The
  // presentation blit and legacy effects use the four-vertex strip.
  /** @param {{ desc: { vertex: { module: { code: string }, entryPoint: string }, fragment: { module: { code: string }, entryPoint: string }, primitive: { topology: string } } }} stage */
  const stages = ({ desc: stage }) => ({
    vertex: desc.vertex.module.code, vs: desc.vertex.entryPoint,
    fragment: desc.fragment.module.code, fs: desc.fragment.entryPoint,
    topology: desc.primitive.topology,
  });
  try {
    for (const kind of ["toneMapping", "fxaa", "vignette", "colorGrade"]) {
      for (const direct of [false, true]) {
        bundle.postEffects = [{ kind }, ...direct ? [] : [{ kind: "unknown" }]];
        for (let frame = 0; frame < 10; frame++) {
          h.renderer.render(bundle, { width: 64, height: 64 });
          await flushAsyncWork();
        }
      }
      const matching = h.fake.state.renderPipelines.filter(p => p.desc.label === "gosx-post-" + kind || p.desc.label === "gosx-post-canvas-" + kind);
      const hdr = matching.find(p => p.desc.fragment.targets[0].format === "rgba16float");
      const direct = matching.find(p => p.desc.fragment.targets[0].format !== "rgba16float");
      assert.ok(hdr && direct, "both variants exist for " + kind);
      shaders.push({ kind, hdr: stages(hdr), direct: stages(direct) });
    }
    const blit = stages(h.fake.state.renderPipelines.find(p => p.desc.label === "gosx-post-present"));
    const presentPass = h.fake.state.renderPasses.find(pass =>
      pass.draws[0]?.pipeline.desc.label === "gosx-post-present");
    blit.sampler = presentPass.bindGroups.find(bg => bg.slot === 0).group.desc.entries
      .find(entry => entry.binding === 1).resource.desc;
    const { openSceneBrowser } = await import("../../scripts/scene3d-browser.mts");
    const browser = await openSceneBrowser({ useSoftware: !hardware, executablePath: process.env.GOSX_POST_PIXEL_CHROME });
    try {
      const page = await browser.newPage();
      await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<title>post pixels</title>" }));
      await page.goto("http://localhost/");
      for (const [width, height] of [[64, 64], [63, 47], [640, 480]]) {
        h.canvas.width = width;
        h.canvas.height = height;
        for (const shader of shaders) {
          bundle.postEffects = [{ kind: shader.kind }];
          h.renderer.render(bundle, { width, height });
          await flushAsyncWork();
          const label = h.fake.state.renderPasses.at(-1).draws[0].pipeline.desc.label;
          assert.equal(label, "gosx-post-canvas-" + shader.kind);
        }
        const results = await page.evaluate(comparePixels, { shaders, blit, width, height, hardware });
        assert.deepEqual(results, shaders.map(s => ({ kind: s.kind, differentBytes: 0 })), `${width}x${height}`);
      }
    } finally {
      await browser.close();
    }
  } finally { h.renderer.dispose(); }
});

/** @param {{ shaders: { kind: string, hdr: { vertex: string, vs: string, fragment: string, fs: string, topology: string }, direct: { vertex: string, vs: string, fragment: string, fs: string, topology: string } }[], blit: { vertex: string, vs: string, fragment: string, fs: string, topology: string, sampler: GPUAddressMode | GPUSamplerDescriptor }, width: number, height: number, hardware: boolean }} options */
async function comparePixels({ shaders, blit, width, height, hardware }) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("WebGPU adapter unavailable");
  if (hardware && (adapter.info?.isFallbackAdapter || !adapter.info?.vendor || /swiftshader|software|llvmpipe|lavapipe/i.test(
    [adapter.info.vendor, adapter.info.architecture, adapter.info.description].join(" ")))) throw new Error("A hardware adapter is required");
  const device = await adapter.requestDevice();
  const texture = /** @param {GPUTextureFormat} format */ (format) => device.createTexture({ size: [width, height], format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
  const source = texture("rgba16float");
  // The test runner may be Node 22. Generate half floats in Chrome so the
  // fixture covers edges and values above 1 without a second encoding path.
  const input = Float16Array.from({ length: width * height * 4 }, (_, i) =>
    i % 4 === 3 ? 1 : ((i * 7919 % 16381) / 4096));
  device.queue.writeTexture({ texture: source }, input, { bytesPerRow: width * 8 }, [width, height]);
  const presentSampler = device.createSampler(blit.sampler);
  const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  const results = [];
  device.pushErrorScope("validation");
  for (const shader of shaders) {
    const hdr = texture("rgba16float"), old = texture("rgba8unorm"), direct = texture("rgba8unorm");
    const compose = shader.kind === "toneMapping";
    const values = compose ? [0, 0, 0, 0, 1, 1.3, 1, 0, 1, 0, 0, 0]
      : shader.kind === "colorGrade" ? [1.3, 0.9, 0.8, 0] : [1.3, 1, 0, 0];
    const params = device.createBuffer({ size: values.length * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(params, 0, new Float32Array(values));
    const pipeline = /** @param {{ vertex: string, vs: string, fragment: string, fs: string, topology: string }} stage @param {GPUTextureFormat} format */ async (stage, format) => {
      const vertex = device.createShaderModule({ code: stage.vertex });
      const fragment = stage.fragment === stage.vertex ? vertex : device.createShaderModule({ code: stage.fragment });
      try {
        return await device.createRenderPipelineAsync({ layout: "auto",
          vertex: { module: vertex, entryPoint: stage.vs },
          fragment: { module: fragment, entryPoint: stage.fs, targets: [{ format }] },
          primitive: { topology: stage.topology } });
      } catch (error) {
        for (const module of [vertex, fragment]) {
          const issue = (await module.getCompilationInfo()).messages.find(m => m.type === "error");
          if (issue) throw new Error(shader.kind + " line " + issue.lineNum + " " + issue.message);
        }
        throw error;
      }
    };
    const encode = /** @param {GPUCommandEncoder} encoder @param {GPURenderPipeline} pipeline @param {GPUTexture} input @param {GPUTexture} output @param {boolean} withParams */ (encoder, pipeline, input, output, withParams) => {
      const entries = [{ binding: 0, resource: input.createView() }, { binding: 1, resource: pipeline === present ? presentSampler : sampler }];
      if (withParams && compose) {
        entries.push({ binding: 4, resource: { buffer: params } },
          { binding: 5, resource: entries[0].resource }, { binding: 6, resource: sampler });
      } else if (withParams) entries.push({ binding: 2, resource: { buffer: params } });
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: output.createView(), loadOp: "clear", storeOp: "store" }] });
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.draw(withParams && compose ? 3 : 4); pass.end();
    };
    const [effect, present, final] = await Promise.all([pipeline(shader.hdr, "rgba16float"), pipeline(blit, "rgba8unorm"), pipeline(shader.direct, "rgba8unorm")]);
    const encoder = device.createCommandEncoder();
    encode(encoder, effect, source, hdr, shader.kind !== "fxaa");
    encode(encoder, present, hdr, old, false);
    encode(encoder, final, source, direct, shader.kind !== "fxaa");
    const readbacks = [old, direct].map(texture => {
      const buffer = device.createBuffer({ size: Math.ceil(width / 64) * 256 * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: Math.ceil(width / 64) * 256 }, [width, height]); return buffer;
    });
    device.queue.submit([encoder.finish()]);
    await Promise.all(readbacks.map(buffer => buffer.mapAsync(GPUMapMode.READ)));
    const bytes = readbacks.map(buffer => new Uint8Array(buffer.getMappedRange()));
    results.push({ kind: shader.kind, differentBytes: bytes[0].reduce((n, value, i) => n + (value !== bytes[1][i]), 0) });
    for (const buffer of readbacks) buffer.destroy();
    for (const target of [hdr, old, direct]) target.destroy();
    params.destroy();
  }
  const error = await device.popErrorScope();
  if (error) throw new Error(error.message);
  device.destroy();
  return results;
}
