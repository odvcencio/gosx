// Shared browser fixture for probes that need a real compiled Scene3D surface.
import fs from "node:fs";
import path from "node:path";
import { builtFile, hasBuilt } from "../client/js/built-runtime.mts";

export async function serveScene(page: any, origin: string, routePath: string, props: any) {
  const { width, height } = props;
  const doc = { engines: [{ id: "probe", component: "GoSXScene3D", kind: "surface", mountId: "scene",
    props: { responsive: false, autoRotate: false, animation: false, maxDevicePixelRatio: 1,
      background: "#101820", preferWebGPU: true, ...props },
  }] };
  const html = '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">' +
    `<style>body{margin:0;background:#101820}#scene{position:relative;width:${width}px;height:${height}px}</style></head>` +
    `<body><div id="scene" width="${width}" height="${height}"></div><script id="gosx-manifest" type="application/json">` +
    JSON.stringify(doc).replaceAll("<", "\\u003c") + '</script><script src="/host-compat.js"></script>' +
    '<script data-gosx-script="bootstrap" data-gosx-scene3d-command-url="/bootstrap-feature-scene3d-command.js" ' +
    'src="/bootstrap.js"></script></body></html>';
  await page.route("**/*", async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const file = url.pathname;
    if (file === routePath) return route.fulfill({ contentType: "text/html", body: html });
    if (file === "/_gosx/client-events") return route.fulfill({ status: 204 });
    if (/^\/(gosx\/)?(bootstrap(-[a-z0-9-]+)?|host-compat)\.js$/.test(file)) {
      const name = path.basename(file), host = name === "host-compat.js";
      if (host || hasBuilt(name)) {
        const body = fs.readFileSync(host ? new URL("../client/runtime/host/host-compat.js", import.meta.url) : builtFile(name));
        return route.fulfill({ contentType: "application/javascript", body });
      }
    }
    return route.continue();
  });
}

export async function waitForScene(frame: any) {
  await frame.waitForFunction(() => {
    const w = window as any, m = document.getElementById("scene") as any;
    const snapshot = w.__gosx_scene3d_debug?.inspect("scene");
    return m?.__gosxScene3DHandle && snapshot?.ready && !(snapshot.rendererDiagnostics?.pipelinePending > 0)
      && m.__gosxScene3DHandle.getFrameStats().completeFrames > 0;
  }, null, { timeout: 45000 });
  return frame.evaluate(async () => {
    const w = window as any, m = document.getElementById("scene") as any;
    const snapshot = w.__gosx_scene3d_debug.inspect("scene");
    const stats = m.__gosxScene3DHandle.getFrameStats();
    let name = stats.adapter;
    if (!name && snapshot.renderer === "webgpu") {
      const info = (await (navigator as any).gpu.requestAdapter())?.info;
      name = [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(" ");
    }
    return { name, renderer: snapshot.renderer, fallback: snapshot.fallbackReason, frames: stats.completeFrames };
  });
}
