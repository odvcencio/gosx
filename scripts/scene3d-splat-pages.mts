import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { openSceneBrowser, software } from "./scene3d-browser.mts";

const { builtFile } = createRequire(import.meta.url)("../client/js/built-runtime.ts");
const origin = "http://localhost";
const sceneId = "splat-pages-test";
const PAGE = 48;
const records = new Uint8Array(PAGE * 2);
const view = new DataView(records.buffer);
// XYZW snorm8 at 24 and unpremultiplied RGBA8 at 28.
for (const [i, z, color] of [[0, -1, [255, 0, 0, 204]], [1, -2, [0, 0, 255, 204]]] as const) {
  const o = i * PAGE;
  view.setFloat32(o, 0, true); view.setFloat32(o + 4, 0, true); view.setFloat32(o + 8, z, true);
  view.setFloat32(o + 12, .2, true); view.setFloat32(o + 16, .2, true); view.setFloat32(o + 20, .2, true);
  view.setInt8(o + 27, 127);
  records.set(color, o + 28);
}
const manifest = { version: 1, count: 2, pages: [
  { id: 0, offset: 0, count: 1, min: [-1,-1,-3], max: [1,1,-.25], shScale: 0, children: [1] },
  { id: 1, offset: PAGE, count: 1, min: [-1,-1,-3], max: [1,1,-1], shScale: 0, children: null },
] };
const browser = await openSceneBrowser();
const context = await browser.newContext({ viewport: { width: 64, height: 64 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors: string[] = [];
page.on("pageerror", (e: Error) => errors.push(e.message));
page.on("console", (m: any) => { if (m.type() === "error") errors.push(m.text()); });
const requests: string[] = [];
await page.route("**/*", async (route: any) => {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><canvas id="c" width="64" height="64"></canvas>' });
  if (url.pathname === "/manifest") return route.fulfill({ contentType: "application/json", body: JSON.stringify(manifest) });
  if (url.pathname === "/pages") {
    requests.push(route.request().headers().range ?? "");
    const range = route.request().headers().range;
    const match = /^bytes=(0|48)-(47|95)$/.exec(range || "");
    if (!match) return route.fulfill({ status: 416 });
    const start = Number(match[1]), end = Number(match[2]);
    return route.fulfill({ status: 206, headers: { "content-range": `bytes ${start}-${end}/96`, "content-length": "48", "accept-ranges": "bytes", "content-type": "application/octet-stream" }, body: Buffer.from(records.subarray(start, end + 1)) });
  }
  return route.abort();
});
try {
  await page.goto(origin + "/");
  await page.addScriptTag({ path: builtFile("bootstrap-feature-scene3d-splat.js") });
  for (const backend of ["webgl", "webgpu"]) {
    requests.length = 0;
    const result = await page.evaluate(async ({ sceneId, sw }: { sceneId: string; sw: string }) => {
      const gpuGlobals = globalThis as unknown as {
        GPUTextureUsage: { RENDER_ATTACHMENT: number; COPY_SRC: number };
        GPUBufferUsage: { COPY_DST: number; MAP_READ: number };
        GPUMapMode: { READ: number };
      };
      const textureUsage = gpuGlobals.GPUTextureUsage;
      const bufferUsage = gpuGlobals.GPUBufferUsage;
      const mapMode = gpuGlobals.GPUMapMode;
      const w = window as any, canvas = document.querySelector("canvas") as HTMLCanvasElement;
      const failures: string[] = [];
      const projection = [1,0,0,0, 0,1,0,0, 0,0,-.1,0, 0,0,0,1];
      const common = { sceneId, bundle: { splats: [{ id: "cloud", src: "/pages", stream: { manifest: "/manifest", budget: { maxResidentBytes: 512, maxUploadBytesPerFrame: 112, maxConcurrentLoads: 1, maxRequestsPerFrame: 1 } } }] },
        view: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], proj: projection, width: 64, height: 64, focal: [32, 32] };
      let gl: any, device: any, context: any;
      if (sw === "webgl") {
        context = canvas.getContext("webgl2", { alpha: false, antialias: false }) as any;
        if (!context) throw new Error("WebGL2 unavailable");
        gl = context; gl.viewport(0, 0, 64, 64); gl.disable(gl.DITHER);
        gl.clearColor(0, 0, 0, 1);
      } else {
        const adapter = await (navigator as any).gpu?.requestAdapter();
        if (!adapter) throw new Error("WebGPU unavailable");
        device = await adapter.requestDevice();
        device.pushErrorScope("validation");
        device.addEventListener("uncapturederror", (e: any) => failures.push(String(e.error?.message || e.error)));
        const color = device.createTexture({ size: [64,64], format: "rgba8unorm", usage: textureUsage.RENDER_ATTACHMENT | textureUsage.COPY_SRC });
        const depth = device.createTexture({ size: [64,64], format: "depth24plus", usage: textureUsage.RENDER_ATTACHMENT });
        context = { device, color, depth };
      }
      const api = w.__gosx_scene3d_splat_api;
      const options = { ...common, device, canvas, format: "rgba8unorm", depthFormat: "depth24plus" };
      const pixel = async (occlude: boolean, x = 32, y = 32) => {
        if (sw === "webgl") {
          gl.clearDepth(occlude ? 0 : 1);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          api.drawWebGL(gl, options);
          const err = gl.getError();
          if (err) failures.push("GL error " + err);
          const out = new Uint8Array(4); gl.readPixels(x,y,1,1,gl.RGBA,gl.UNSIGNED_BYTE,out); return [...out];
        }
        const { device, color, depth } = context;
        const encoder = device.createCommandEncoder();
        api.prepareWebGPU(encoder, options);
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: color.createView(), loadOp: "clear", storeOp: "store", clearValue: { r:0,g:0,b:0,a:1 } }], depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: occlude ? 0 : 1 } });
        api.drawWebGPU(pass, options); pass.end();
        const buffer = device.createBuffer({ size: 256, usage: bufferUsage.COPY_DST | bufferUsage.MAP_READ });
        encoder.copyTextureToBuffer({ texture: color, origin: [x, y, 0] }, { buffer, bytesPerRow: 256 }, [1, 1]);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(mapMode.READ);
        const bytes = new Uint8Array(buffer.getMappedRange()).slice(0, 4);
        buffer.unmap(); buffer.destroy();
        return [...bytes];
      };
      const until = performance.now() + 12000;
      let first;
      do {
        first = await pixel(false);
        if (api.getStatus(sceneId).totalSplats === 2) break;
        if (performance.now() >= until) throw new Error("Stream did not load two records: " + JSON.stringify(api.getStatus(sceneId)));
        await new Promise(requestAnimationFrame);
      } while (true);
      const corner = await pixel(false, 2, 2);
      const blocked = await pixel(true);
      const status = api.getStatus(sceneId);
      if (device) {
        const validation = await device.popErrorScope();
        if (validation) failures.push(validation.message);
        context.color.destroy(); context.depth.destroy();
      }
      api.dispose(sceneId);
      const disposed = api.getStatus(sceneId).backend === "none";
      device?.destroy();
      return { first, corner, blocked, failures, status, disposed };
    }, { sceneId, sw: backend });
    assert.ok(result.first[0] > result.first[2], `near red must dominate: ${result.first}`);
    assert.ok(result.first[2] > 0, `far blue should contribute: ${result.first}`);
    assert.ok(result.corner[0] < 8 && result.corner[1] < 8 && result.corner[2] < 8, `unexpected corner ${result.corner}`);
    assert.ok(result.blocked.slice(0,3).every((v: number) => v < 8), `depth clear must occlude splats: ${result.blocked}`);
    assert.deepEqual(requests, ["bytes=0-47", "bytes=48-95"]);
    assert.equal(result.disposed, true);
    assert.equal(result.status.totalSplats, 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(result.failures, []);
    console.log(JSON.stringify({ backend, software, pixel: result.first, corner: result.corner, occluded: result.blocked, loads: requests }));
  }
} finally { await context.close(); await browser.close(); }
