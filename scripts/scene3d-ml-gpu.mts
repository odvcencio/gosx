// Run the GPU model and controller checks with Node 24 and playwright-core. Set SCENE3D_CDP to an existing Chromium
// endpoint, or SCENE3D_TOOLS_DIR to a directory with node_modules/playwright-core.
// Pass --software explicitly for a SwiftShader validation run.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const ts = createRequire(new URL("../client/runtime/package.json", import.meta.url))("typescript");
import { openSceneBrowser, software } from "./scene3d-browser.mts";
import { verifyVisibility } from "./scene3d-visibility-gpu.mts";
const browser = await openSceneBrowser();

function runtimeSource(...files: string[]) {
  return files.map(name => ts.transpileModule(
    fs.readFileSync(path.join(root, "client/runtime/scene3d", name + ".ts"), "utf8"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText).join("\n");
}
try {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.on("pageerror", (err: Error) => console.error(err));
    await page.route("http://localhost/**", (route: any) => route.fulfill({
      status: 200, contentType: "text/html", body: "<!doctype html><title>Scene3D GPU test</title>",
    }));
    await page.route("http://localhost/quad.gsd", (route: any) => route.fulfill({
      status: 200, contentType: "application/octet-stream", body: fs.readFileSync(path.join(root, "assetpipe/meshlet/testdata/quad.gsd")),
    }));
    await page.goto("http://localhost/");
    const dir = path.join(root, "examples/gosx-docs/public/models/scene3d-ml");
    const files: string[] = fs.readdirSync(dir).filter((f: string) => f.endsWith("-q8.mll")).sort();
    if (files.length < 5) throw new Error("The trained Scene3D model fixtures are missing");
    const models = files.map(name => fs.readFileSync(path.join(dir, name)).toString("base64"));
    await page.addScriptTag({ content: runtimeSource("neural-mll-wgpu", "ml-shader-wgpu") });
    const result = await page.evaluate(async ({ models, software }: { models: string[]; software: boolean }) => {
      const api = (window as any).__gosx_scene3d_neural_mll_api;
      const adapter = await (navigator as any).gpu?.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("No WebGPU adapter");
      const info = adapter.info || {};
      const adapterName = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
      if (!software && (!adapterName || info.isFallbackAdapter || /swiftshader|llvmpipe|software/i.test(adapterName))) {
        throw new Error("Expected a hardware WebGPU adapter, got " + adapterName);
      }
      const device = await adapter.requestDevice();
      const errors: string[] = [];
      device.addEventListener("uncapturederror", (event: any) => errors.push(event.error.message));
      const usage = (window as any).GPUBufferUsage;
      const cases = [];
      try {
        const count = 256;
        for (const model of models) {
          const bytes = Uint8Array.from(atob(model), c => c.charCodeAt(0));
          const parsed = api.parseShaderMLL(bytes);
          const dims: number[] = parsed.config.dims, inputs = dims[0]!, outputs = dims[3]!;
          const packed = parsed.q8Weights;
          if (!packed || packed.byteLength >= parsed.packedWeights.byteLength) throw new Error("Expected compact Q8 matrices");
          const values = Float32Array.from({ length: count * inputs }, (_, i) =>
            i < inputs ? 0 : Math.sin(i * 19.123) * (i % 8 === 0 ? 3 : 1));
          const reference = Array.from({ length: count }, (_, i) =>
            api.evalShaderMLPJS(parsed, values.subarray(i * inputs, (i + 1) * inputs)));
          device.pushErrorScope("validation");
          const code = [
            "@group(0) @binding(0) var<storage,read> mlpWeights: array<u32>;",
            "@group(0) @binding(1) var<storage,read> inputs: array<array<f32," + inputs + ">>;",
            "@group(0) @binding(2) var<storage,read_write> outputs: array<vec4f>;",
            (window as any).mlShaderWGSL(dims),
            "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {",
            "  outputs[gid.x] = mlEvaluate(inputs[gid.x], true);",
            "}",
          ].join("\n");
          const module = device.createShaderModule({ code });
          const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
          const buffers = [packed, values].map(data => {
            const buf = device.createBuffer({ size: data.byteLength, usage: usage.STORAGE | usage.COPY_DST });
            device.queue.writeBuffer(buf, 0, data);
            return buf;
          });
          const size = count * 16;
          const output = device.createBuffer({ size, usage: usage.STORAGE | usage.COPY_SRC });
          const read = device.createBuffer({ size, usage: usage.MAP_READ | usage.COPY_DST });
          const bg = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [...buffers, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
          });
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(count / 64);
          pass.end();
          encoder.copyBufferToBuffer(output, 0, read, 0, size);
          device.queue.submit([encoder.finish()]);
          const error = await device.popErrorScope();
          if (error) throw new Error(error.message);
          await read.mapAsync((window as any).GPUMapMode.READ);
          const actual = new Float32Array(read.getMappedRange());
          let maxAbs = 0;
          for (let i = 0; i < count; i++) {
            for (let j = 0; j < outputs; j++) {
              const ref = reference[i]![j]!;
              const delta = Math.abs(actual[i * 4 + j]! - ref);
              if (!(delta <= 0.0005 + 0.0002 * Math.abs(ref))) {
                throw new Error([parsed.config.kind, i, j, ref, actual[i * 4 + j]].join(" "));
              }
              maxAbs = Math.max(maxAbs, delta);
            }
          }
          read.unmap();
          for (const buffer of [...buffers, output, read]) buffer.destroy();
          cases.push({ model: parsed.config.kind, count, maxAbs, weightBytes: packed.byteLength,
            floatBytes: parsed.packedWeights.byteLength });
        }
        if (errors.length) throw new Error(errors.join("\n"));
        return { adapter: adapterName, cases };
      } finally { device.destroy(); }
    }, { models, software });
    console.log(JSON.stringify(result, null, 2));
    // Exercise the actual renderer controllers after the numerical check.
    await page.addScriptTag({ content: runtimeSource("neural-denoise-wgpu", "splat-relight-wgsl",
      "neural-brdf-wgpu", "neural-ibl-wgpu", "gpu-bvh-wgpu", "gi-wgpu", "pathtracer-wgpu",
      "neural-radiance-cache-wgpu", "vsm-wgpu") });
    const splats = ["splat-records", "splat-sort-wgsl", "splat-wgsl", "splat-wgpu"].map(name =>
      fs.readFileSync(path.join(root, "client/runtime/scene3d", name + ".ts"), "utf8")
        .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "").replace(/^import\s+["'][^"']+["'];?\s*$/gm, "").replace(/^export type\s+\{[^}]*\};?\s*$/gm, "").replace(/^export /gm, "")).join("\n");
    await page.addScriptTag({ content: ts.transpileModule(splats + "\nwindow.createSplats = createWebGPUSplatPass;", {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText });
    const proof = await page.evaluate(async (assets: Record<string, string>) => {
      const w = window as any, adapter = await (navigator as any).gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("WebGPU adapter unavailable");
      const device = await adapter.requestDevice();
      const limit = device.limits.maxStorageBuffersPerShaderStage;
      const errors: string[] = [], usage = w.GPUBufferUsage;
      device.addEventListener("uncapturederror", (e: any) => errors.push(e.error.message));
      const model = (name: string) => Uint8Array.from(atob(assets["scene3d-" + name + "-q8.mll"]!), c => c.charCodeAt(0));
      const check = async (label: string) => {
        const error = await device.popErrorScope();
        if (error || errors.length) throw new Error(label + " " + (error?.message || errors.join("\n")));
      };
      const identity = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
      const sorted: number[] = [];
      let relit = 0;
      try {
        for (const n of [17, 4097, 65539, 5, 258]) {
          device.pushErrorScope("validation");
          const captured = new Map<string, any>();
          // Enable readback only for this test. All compute and draw setup is
          // the production pass, including buffer sizes, bind groups and sort.
          const instrumented = new Proxy(device, {
            get(target, key) {
              if (key === "createBuffer") return (desc: any) => {
                const read = ["gaussian-splat-order", "gaussian-splats-relit"].includes(desc.label);
                const buffer = target.createBuffer(read ? { ...desc, usage: desc.usage | usage.COPY_SRC } : desc);
                if (read) captured.set(desc.label, buffer);
                return buffer;
              };
              const field = target[key];
              return typeof field === "function" ? field.bind(target) : field;
            },
          });
          const positions = new Float32Array(3 * n), scales = new Float32Array(3 * n), quats = new Float32Array(4 * n);
          const source = Array.from({ length: n }, (_, i) => i);
          for (const i of source) {
            positions[3*i+2] = -1 - (i * 733 % (n > 4096 ? 317 : n));
            scales[3*i] = scales[3*i+1] = 0.02; scales[3*i+2] = 0.005;
            quats[4*i] = 1;
          }
          // Two partial pages separated by a hole exercise a global sort
          // with non-contiguous source offsets and both lookup paths.
          const streamed = n === 5 || n === 258, slotSize = n === 5 ? 8 : 256;
          const cloud = {
            count: n, positions, scales, quats, shRest: null, shBands: 0,
            colors: new Float32Array(n*3).fill(0.3), opacities: new Float32Array(n).fill(0.8),
          };
          const renderer = w.createSplats(instrumented, "rgba8unorm",
            streamed ? { ...cloud, count: 3 * slotSize } : cloud, undefined, streamed ? slotSize : 0);
          const first = n === 5 ? 2 : 256;
          if (streamed) {
            const ranges = [{start: 2*slotSize, count:first}, {start:0, count:n-first}];
            let i = 0;
            for (const {start,count} of ranges) {
              renderer.uploadPage(start, { count, shBands:1, shRest:new Float32Array(count*9),
                positions:positions.subarray(3*i,3*(i+count)), scales:scales.subarray(3*i,3*(i+count)),
                quats:quats.subarray(4*i,4*(i+count)), colors:cloud.colors.subarray(3*i,3*(i+count)),
                opacities:cloud.opacities.subarray(i,i+count) });
              i += count;
            }
            renderer.selectPages(ranges);
          }
          if (n === 4097 && !renderer.setRelighting(model("splat-relight"))) throw new Error("No trained relighter");
          const camera = { view: identity, viewProj: identity.slice(), focal: [4000,4000], viewport: [32,32] };
          camera.viewProj[10] = -0.001;
          const encoder = device.createCommandEncoder();
          renderer.prepareFrame(encoder, camera, camera.viewProj, camera.view);
          const target = device.createTexture({ size: [32,32], format: "rgba8unorm", usage: w.GPUTextureUsage.RENDER_ATTACHMENT });
          const draw = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store" }] });
          renderer.render(draw, camera);
          draw.end();
          const order = device.createBuffer({ size: n*4+64, usage: usage.MAP_READ | usage.COPY_DST });
          encoder.copyBufferToBuffer(captured.get("gaussian-splat-order"), 0, order, 0, n*4);
          if (n === 4097) encoder.copyBufferToBuffer(captured.get("gaussian-splats-relit"), 0, order, n*4, 64);
          device.queue.submit([encoder.finish()]);
          await check("splat count " + n);
          await order.mapAsync(w.GPUMapMode.READ);
          const mapped = order.getMappedRange(), indices = new Uint32Array(mapped, 0, n);
          source.sort((a, b) => positions[3*a+2]! - positions[3*b+2]!);
          for (let i = 0; i < n; i++) {
            const id = source[i]!;
            const expected = !streamed ? id : id < first ? 2*slotSize + id : id - first;
            if (indices[i] !== expected) throw new Error("splat sort " + [n, i, indices[i], expected].join(" "));
          }
          sorted.push(n);
          if (n === 4097) {
            const record = new Float32Array(mapped, n*4, 16);
            if (record[2] !== -1 || record[8] !== 1 || !record.every(Number.isFinite) || Math.abs(record[12]! - 0.3) < 0.00001) {
              throw new Error("incorrect relit record " + record);
            }
            relit = n;
          }
          order.unmap(); order.destroy(); target.destroy(); renderer.dispose();
        }
        device.pushErrorScope("validation");
        const bake = w.__gosx_scene3d_neural_brdf_api.createNeuralBRDFSystem(device);
        const ibl = w.__gosx_scene3d_neural_ibl_api.createNeuralIBLPredictor(device, { radianceSize: 16, irradianceSize: 8 });
        const encoder = device.createCommandEncoder();
        bake.bakeFromMLL(model("brdf-velvet"), encoder);
        ibl.loadWeights(model("sky-ibl"));
        ibl.encode(encoder);
        device.queue.submit([encoder.finish()]);
        const materialTable = w.__gosx_scene3d_neural_brdf_api.bakeMaterialTable(device, model("brdf-iridescent"));
        if (materialTable.size !== 131072) throw new Error("Unexpected BRDF table size");
        await check("BRDF and IBL");
        await device.queue.onSubmittedWorkDone();
        materialTable.destroy(); bake.dispose(); ibl.dispose();
        let traced = 0, inactive = 0, relocated = 0;
        const tracer = w.__gosx_scene3d_pathtracer_wgpu_api;
        if (!tracer.isSupported(device)) throw new Error("Path tracing rejected the default WebGPU device");
        {
          const bvh = w.__gosx_scene3d_bvh_wgpu_api;
          const scene = bvh.upload(device, bvh.buildFromTriangles([
            { v0: [-5,-5,-3], v1: [5,-5,-3], v2: [0,5,-3], materialIndex: 0 },
          ], [{ baseColor: [0.8,0.6,0.3], roughness: 0.5 }]));

          device.pushErrorScope("validation");
          let probeBuffer: any;
          const observed = new Proxy(device, {
            get(target, key) {
              if (key === "createBuffer") return (desc: any) => {
                if (desc.label !== "gosx-gi-ddgi-probes") return target.createBuffer(desc);
                probeBuffer = target.createBuffer({ ...desc, usage: desc.usage | usage.COPY_SRC });
                return probeBuffer;
              };
              const field = target[key];
              return typeof field === "function" ? field.bind(target) : field;
            },
          });
          const gi = w.__gosx_scene3d_gi_wgpu_api.createController(observed, { bvh: scene, config: {
            enabled: true, width: 64, height: 64, ssrEnabled: true,
            cascades: { cascadeCount: 2, baseProbeSpacing: 4, baseRaysPerProbe: 4 },
            ddgi: { origin: [0, 0, -3.05], gridDims: [2, 2, 2], probeSpacing: [1, 1, 1], raysPerProbe: 64 },
          } });
          const positions = device.createBuffer({ size: 512, usage: usage.MAP_READ | usage.COPY_DST });
          for (let i = 0; i < 2; ++i) {
            const command = device.createCommandEncoder();
            if (!gi.renderFrame(command, { viewProj: identity, invViewProj: identity, frameIndex: i })) throw new Error("GI inactive");
            command.copyBufferToBuffer(probeBuffer, 0, positions, 256 * i, 256);
            device.queue.submit([command.finish()]);
          }
          await check("DDGI + radiance cascades + SSR");
          await positions.mapAsync(w.GPUMapMode.READ);
          const meta = new Float32Array(positions.getMappedRange());
          // The first four probes start behind the triangle. They must move
          // across it on the next trace without crossing a cell boundary.
          for (let i = 0; i < 64; i += 8) {
            if (meta[i + 3]! < 0) {
              inactive++;
              const offset = Math.hypot(meta[i + 4]!, meta[i + 5]!, meta[i + 6]!);
              if (offset > 0.45001 || !Number.isFinite(offset)) throw new Error("Probe left its cell");
              if (meta[64 + i + 3]! > 0 && meta[64 + i + 2]! > 0.05) relocated++;
            }
          }
          positions.unmap(); positions.destroy(); gi.dispose();
          if (inactive !== 4 || relocated !== 4) throw new Error("Expected 4 interior probes to relocate, got " + inactive + "/" + relocated);
          device.pushErrorScope("validation");
          const pt = tracer.createController(device, { bvh: scene, config: {
            width: 64, height: 64, enabled: true, samplesPerPixel: 2, maxBounces: 2, maxFrames: 2, neuralDenoise: true,
          } });
          pt.loadDenoiseWeights(model("neural-denoise"));
          const frame = device.createCommandEncoder();
          if (!pt.render(frame, { viewProj: identity, invViewProj: identity })) throw new Error("PT did not submit");
          device.queue.submit([frame.finish()]);
          await check("path tracer");
          await device.queue.onSubmittedWorkDone();
          traced = pt.getStats().sampleCount;
          if (pt.getStats().neuralDenoise !== "ready" || traced !== 2) throw new Error("PT denoiser inactive");
          pt.dispose(); scene.dispose();
        }
        // Draw into two virtual pages with a one-light allocation and read
        // physical texels back. The next frame must reuse both clean pages.
        device.pushErrorScope("validation");
        const shadow = w.__gosx_scene3d_vsm_wgpu_api.createVSMController({ device },
          { maxLights: 1, physicalPoolSize: 512, virtualPagesPerAxis: 16 });
        const dir = [{ lightId: 0, viewProj: identity, kind: "directional" }];
        const requests = [{ lightId: 0, vx: 7, vy: 7 }, { lightId: 0, vx: 8, vy: 8 }];
        const depth = device.createTexture({ size: [32, 32], format: "depth32float",
          usage: w.GPUTextureUsage.TEXTURE_BINDING | w.GPUTextureUsage.RENDER_ATTACHMENT });
        const depthView = depth.createView();
        const caster = device.createBuffer({ size: 36, usage: usage.VERTEX | usage.COPY_DST });
        device.queue.writeBuffer(caster, 0, new Float32Array([-1, -1, 0.25, 3, -1, 0.25, -1, 3, 0.25]));
        const draw = device.createCommandEncoder();
        draw.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
          view: depthView, depthLoadOp: "clear", depthClearValue: 0.5, depthStoreOp: "store" } }).end();
        if (!shadow.markPages(draw, depthView, identity, dir, 32, 32)) throw new Error("VSM inactive");
        const dirty = shadow.allocateAndInvalidate(requests, [], dir, 1);
        const rendered = shadow.renderDirtyPages(draw, dirty.dirtyPages, dir, (pass: any) => {
          pass.setVertexBuffer(0, caster);
          pass.draw(3);
        });
        if (rendered !== 2) throw new Error("Expected both VSM pages to render");
        const coords = dirty.dirtyPages.map((p: any) => "vec2i(" + (128 * p.physX + 64) + "," + (128 * p.physY + 64) + ")");
        const probe = device.createComputePipeline({ layout: "auto", compute: { entryPoint: "read",
          module: device.createShaderModule({ code: `
            @group(0) @binding(0) var atlas: texture_depth_2d;
            @group(0) @binding(1) var<storage, read_write> samples: array<f32>;
            @compute @workgroup_size(1) fn read() {
              samples[0] = textureLoad(atlas, ${coords[0]}, 0);
              samples[1] = textureLoad(atlas, ${coords[1]}, 0);
            }` }) } });
        const values = device.createBuffer({ size: 16, usage: usage.STORAGE | usage.COPY_SRC });
        const readback = device.createBuffer({ size: 32, usage: usage.MAP_READ | usage.COPY_DST });
        const read = draw.beginComputePass();
        read.setPipeline(probe);
        read.setBindGroup(0, device.createBindGroup({ layout: probe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: shadow.physicalPoolView() }, { binding: 1, resource: { buffer: values } },
        ] }));
        read.dispatchWorkgroups(1);
        read.end();
        draw.copyBufferToBuffer(values, 0, readback, 0, 8);
        device.queue.submit([draw.finish()]);
        await check("One-light VSM");
        await readback.mapAsync(w.GPUMapMode.READ);
        const vsmDepths = [...new Float32Array(readback.getMappedRange(), 0, 2)];
        readback.unmap();
        const cached = shadow.allocateAndInvalidate(requests, [], dir, 2);
        if (cached.cacheHits !== 2 || cached.dirtyPages.length || vsmDepths.some(v => v !== 0.25))
          throw new Error("VSM depth or page reuse failed " + vsmDepths);
        shadow.dispose(); depth.destroy(); caster.destroy();

        // Check actual learning, including the two weakly cached query
        // bindings. A no-op training dispatch must fail even if it validates.
        device.pushErrorScope("validation");
        const nrc = w.__gosx_scene3d_nrc_api.createNeuralRadianceCache(device, { hashSize: 256, learningRate: 0.02 });
        const records = new Float32Array(64 * 12);
        for (let i = 0; i < 64; i++) records.set([1, 2, 3, 0.4, 0, 1, 0, 0, 2, 0.25, 0.6, 1], 12 * i);
        const batch = device.createBuffer({ size: records.byteLength, usage: usage.COPY_DST | usage.STORAGE });
        device.queue.writeBuffer(batch, 0, records);
        for (let i = 0; i <= 4; ++i) {
          const train = device.createCommandEncoder();
          if (i) nrc.encodeTrain(train, batch, 64);
          if (i === 0 || i === 4) {
            nrc.encodeQuery(train, batch, values, 1);
            train.copyBufferToBuffer(values, 0, readback, i === 0 ? 0 : 16, 16);
          }
          device.queue.submit([train.finish()]);
        }
        await check("NRC train and query");
        await readback.mapAsync(w.GPUMapMode.READ);
        const color = new Float32Array(readback.getMappedRange());
        const nrcError = [0, 4].map(i => Math.hypot(color[i]! - 2, color[i + 1]! - 0.25, color[i + 2]! - 0.6));
        if (color[3] !== 1 || color[7] !== 1 || !(nrcError[1]! < nrcError[0]!) || nrc.getStats().stepIndex !== 4)
          throw new Error("NRC failed to converge " + nrcError + " " + color);
        readback.unmap();
        batch.destroy(); nrc.dispose(); values.destroy(); readback.destroy();
        return { sorted, relit, traced, inactive, relocated, vsmDepths, nrcError, maxStorageBuffersPerShaderStage: limit };
      } finally { device.destroy(); }
    }, Object.fromEntries(files.map((file, i) => [file, models[i]!])));
    console.log(JSON.stringify(proof));
    await page.addScriptTag({ content: runtimeSource("gpu-scene-wgpu", "visbuffer-wgpu") });
    // Expose the production kernel to the page without changing the runtime API.
    await page.addScriptTag({ content: runtimeSource("webgpu-crowd").replace(
      "return { createSceneWebGPUCrowd };", "return SCENE_WEBGPU_CROWD_CULL_WGSL;") });
    console.log(JSON.stringify({ visibility: await page.evaluate(verifyVisibility) }));
  } finally { await context.close(); }
} finally { await browser.close(); }
