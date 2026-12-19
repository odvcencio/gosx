// Real WebGPU virtual-texture residency and feedback probe.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { openSceneBrowser, software } from "./scene3d-browser.mts";

const root = fileURLToPath(new URL("../", import.meta.url));
const ts = createRequire(new URL("../client/runtime/package.json", import.meta.url))("typescript");
const runtime = ["residency", "virtual-texture"].map(name => ts.transpileModule(
  fs.readFileSync(path.join(root, "client/runtime/scene3d", name + ".ts"), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText.replace(/^import .*;\s*$/gm, "").replace(/^export\s+/gm, "")).join("\n");
const browser = await openSceneBrowser();
try {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route("http://localhost/**", (route: { fulfill(options: { status: number; contentType: string; body: string }): Promise<void> }) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>" }));
    await page.goto("http://localhost/");
    await page.addScriptTag({ content: runtime });
    const result = await page.evaluate(async ({ software }: { software: boolean }) => {
      const w = window as any;
      const adapter = await (navigator as any).gpu?.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("No WebGPU adapter");
      const info = adapter.info || {};
      const deviceKind = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ") || "unknown";
      if (!software && (info.isFallbackAdapter || /swiftshader|llvmpipe|software/i.test(deviceKind))) throw new Error("Software adapter requires --software");
      const device = await adapter.requestDevice(), errors: string[] = [];
      device.addEventListener("uncapturederror", (e: any) => errors.push(e.error.message));
      const api = w.__gosx_scene3d_virtual_texture_api;
      let color = [0,255,0];
      const vt = api.create(device, { size: 64, tileSize: 16, cacheBytes: 2132,
        load: async (mip: number, x: number, y: number) => {
          const c = mip === 2 ? [255,0,0] : color;
          const bytes = new Uint8Array(16 * 16 * 4);
          for (let i=0; i<bytes.length; i+=4) { bytes[i]=c[0]; bytes[i+1]=c[1]; bytes[i+2]=c[2]; bytes[i+3]=255; }
          return bytes;
        } });
      const shader = device.createShaderModule({ code: `${api.wgsl}\n@group(0) @binding(0) var pages: texture_2d<u32>;\n@group(0) @binding(1) var tiles: texture_2d_array<f32>;\n@group(0) @binding(2) var samp: sampler;\n@group(0) @binding(3) var<storage, read_write> out: array<u32>;\n@compute @workgroup_size(1) fn main() { let a=virtualTextureSample(pages,tiles,samp,vec2f(0.125,0.125),0u); let b=virtualTextureSample(pages,tiles,samp,vec2f(0.875,0.875),0u); out[0]=u32(round(a.r*255.0)) | (u32(round(a.g*255.0))<<8u) | (u32(round(a.b*255.0))<<16u); out[1]=u32(round(b.r*255.0)) | (u32(round(b.g*255.0))<<8u) | (u32(round(b.b*255.0))<<16u); out[2]=virtualTextureFeedbackId(0u,vec2u(0u,0u)); out[3]=virtualTextureFeedbackId(0u,vec2u(3u,3u)); }` });
      const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
      const output = device.createBuffer({ size: 16, usage: w.GPUBufferUsage.STORAGE | w.GPUBufferUsage.COPY_SRC });
      const readback = device.createBuffer({ size: 16, usage: w.GPUBufferUsage.MAP_READ | w.GPUBufferUsage.COPY_DST });
      const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: vt.pageTable }, { binding: 1, resource: vt.tiles },
        { binding: 2, resource: device.createSampler({ magFilter: "nearest", minFilter: "nearest" }) },
        { binding: 3, resource: { buffer: output } }] });
      const sample = async () => {
        const enc=device.createCommandEncoder(), pass=enc.beginComputePass(); pass.setPipeline(pipeline); pass.setBindGroup(0,bind); pass.dispatchWorkgroups(1); pass.end();
        enc.copyBufferToBuffer(output,0,readback,0,16); device.queue.submit([enc.finish()]); await readback.mapAsync(w.GPUMapMode.READ);
        const v=new Uint32Array(readback.getMappedRange()).slice(); readback.unmap(); return v;
      };
      const decode=(v: number) => [v&255,(v>>>8)&255,(v>>>16)&255];
      try {
        await vt.idle();
        let r=await sample();
        if (decode(r[0]).join()!=="255,0,0" || decode(r[1]).join()!=="255,0,0") throw new Error("Root fallback not exact red: "+JSON.stringify(Array.from(r)));
        vt.feedback(new Uint32Array([r[2]])); await vt.idle(); r=await sample();
        if (decode(r[0]).join()!=="0,255,0" || decode(r[1]).join()!=="255,0,0") throw new Error("First page residency incorrect");
        color=[0,0,255]; vt.feedback(new Uint32Array([r[3]])); await vt.idle(); r=await sample();
        if (decode(r[0]).join()!=="255,0,0" || decode(r[1]).join()!=="0,0,255") throw new Error("Replacement/stale mapping invalid");
        const stats=vt.stats();
        if (errors.length || stats.capacity!==2 || stats.bytes!==2132 || stats.evictions<1 || stats.failed) throw new Error("Invalid GPU/residency stats: "+JSON.stringify({stats,errors}));
        return { deviceKind, colors:["255,0,0","0,255,0","0,0,255"], stats, errors };
      } finally { vt.destroy(); output.destroy(); readback.destroy(); device.destroy(); }
    }, { software });
    console.log(JSON.stringify(result));
  } finally { await context.close(); }
} finally { await browser.close(); }
