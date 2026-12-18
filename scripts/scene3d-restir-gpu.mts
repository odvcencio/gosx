// Real WebGPU smoke/correctness probe for the production path tracer. Run with --software for SwiftShader.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { openSceneBrowser, software } from "./scene3d-browser.mts";

const root = fileURLToPath(new URL("../", import.meta.url));
const ts = createRequire(new URL("../client/runtime/package.json", import.meta.url))("typescript");
const runtime = ["gpu-bvh-wgpu", "pathtracer-wgpu"].map(name => ts.transpileModule(
  fs.readFileSync(path.join(root, "client/runtime/scene3d", name + ".ts"), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText).join("\n");
const browser = await openSceneBrowser();
try {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route("http://localhost/**", (route: any) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>" }));
    await page.goto("http://localhost/");
    await page.addScriptTag({ content: runtime });
    const result = await page.evaluate(async ({ software }: { software: boolean }) => {
      const w = window as any;
      const adapter = await (navigator as any).gpu?.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("No WebGPU adapter");
      const info = adapter.info || {};
      const deviceKind = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ") || "unknown";
      if (!software && (info.isFallbackAdapter || /swiftshader|llvmpipe|software/i.test(deviceKind))) throw new Error("Software adapter requires --software");
      const device = await adapter.requestDevice(), errors: string[] = [], usage = w.GPUBufferUsage;
      device.addEventListener("uncapturederror", (e: any) => errors.push(e.error.message));
      const width = 32, height = 32;
      const counts: Record<string, number> = {};
      // A near plane at z = 0 and far plane at z = -5. The transform is its own inverse.
      const project = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,-1,-0.8, 0,0,0,1]);
      const material = { baseColor: [0.72, 0.72, 0.72], roughness: 0.75, metalness: 0 };
      const bvh = w.__gosx_scene3d_bvh_wgpu_api;
      const scene = bvh.upload(device, bvh.buildFromTriangles([
        { v0: [-4,-4,-3], v1: [4,-4,-3], v2: [4,4,-3], materialIndex: 0 },
        { v0: [-4,-4,-3], v1: [4,4,-3], v2: [-4,4,-3], materialIndex: 0 },
      ], [material]));
      const light = (x: number, color: number[]) => ({ kind: "point", position: [x,0,-1], color, intensity: 18, range: 10 });
      const texture = device.createTexture({ size: [width,height], format: "rgba16float",
        usage: w.GPUTextureUsage.STORAGE_BINDING | w.GPUTextureUsage.COPY_SRC });
      const hdrOutputView = texture.createView();
      const rowBytes = Math.ceil(width * 8 / 256) * 256;
      const readback = device.createBuffer({ size: rowBytes * height, usage: usage.MAP_READ | usage.COPY_DST });
      device.pushErrorScope("validation");
      const pt = w.__gosx_scene3d_pathtracer_wgpu_api.createController(device, { bvh: scene,
        lights: [light(-1, [1,0.02,0.01])],
        config: { enabled: true, width, height, samplesPerPixel: 1, maxFrames: 8, maxBounces: 2,
          progressive: true, restirDI: true, restirGI: true, svgf: true, svgfIterations: 2,
          skyColor: [0.015, 0.015, 0.015], sunIntensity: 0,
          diCandidates: 4, diSpatialNeighbors: 2, giSpatialNeighbors: 2 } });
      const half = (b: number) => {
        const sign = (b & 32768) ? -1 : 1, exp = (b >> 10) & 31, m = b & 1023;
        if (exp === 31) throw new Error("Non-finite HDR result");
        return sign * (exp ? (1024 + m) * 2 ** (exp - 25) : m * 2 ** -24);
      };
      const frame = async (geometryHash = "a") => {
        const enc = device.createCommandEncoder();
        const observed = new Proxy(enc, { get(target, key) {
          if (key === "beginComputePass") return (desc: any) => {
            const name = desc.label.slice(desc.label.indexOf("pt-")).replace(/^pt-pt-/, "pt-");
            counts[name] = (counts[name] || 0) + 1;
            return target.beginComputePass(desc);
          };
          const field = target[key];
          return typeof field === "function" ? field.bind(target) : field;
        } });
        if (!pt.render(observed, { viewProj: project, invViewProj: project, prevViewProj: project,
          cameraPos: [0,0,0], cameraForward: [0,0,-1], hdrOutputView, geometryHash })) {
          throw new Error("Path tracer skipped a requested frame");
        }
        enc.copyTextureToBuffer({ texture }, { buffer: readback, bytesPerRow: rowBytes }, [width,height]);
        device.queue.submit([enc.finish()]);
        const validation = await device.popErrorScope();
        if (validation) throw new Error(validation.message);
        device.pushErrorScope("validation");
        await readback.mapAsync(w.GPUMapMode.READ);
        const words = new Uint16Array(readback.getMappedRange());
        const channels = [0,0,0], image = new Float32Array(width * height * 3);
        for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
          const offset = y * rowBytes / 2 + x * 4;
          if (half(words[offset+3]) !== 1) throw new Error("HDR output was not fully written");
          for (let c=0; c<3; c++) {
            const v = half(words[offset+c]);
            image[(y*width+x)*3+c] = v;
            channels[c] += v / (width * height);
          }
        }
        readback.unmap();
        return { image, channels, stats: pt.getStats() };
      };
      try {
        await frame(); await frame();
        const a = await frame();
        pt.setLights([light(1, [0.02,1,0.01])]);
        const b = await frame(), c = await frame(), d = await frame("b");
        const samples = [a,b,c,d].map(f => f.stats.sampleCount);
        const reasons = [b,d].map(f => f.stats.resetReason);
        const deltas = [a,b].map((prev, i) => {
          const next = i === 0 ? b.image : c.image;
          return prev.image.reduce((sum,v,j) => sum + Math.abs(next[j]-v),0) / next.length;
        });
        const validation = await device.popErrorScope();
        if (validation) errors.push(validation.message);
        const proof = { deviceKind, samples, reasons, deltas, counts, lit: [a.channels,b.channels,c.channels], errors };
        for (const name of ["pt-di-init","pt-di-temporal","pt-di-spatial","pt-gi-temporal","pt-gi-spatial",
          "pt-svgf-temporal","pt-svgf-atrous-0","pt-svgf-atrous-1","pt-accumulate","pt-blit-hdr"]) {
          if (counts[name] !== 6) throw new Error("Missing " + name + " " + JSON.stringify(proof));
        }
        if (errors.length || samples.join() !== "3,1,2,1" || reasons.join() !== "lights,geometry" ||
            !(a.channels[0] > a.channels[1] && b.channels[1] > b.channels[0] && deltas[0] > 0)) {
          throw new Error("Invalid ReSTIR lighting or history " + JSON.stringify(proof));
        }
        return proof;
      } finally {
        pt.dispose(); scene.dispose(); texture.destroy(); readback.destroy(); device.destroy();
      }
    }, { software });
    console.log(JSON.stringify(result));
  } finally { await context.close(); }
} finally { await browser.close(); }
