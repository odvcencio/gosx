import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { installMeter } from "../scene3d_bench/browser/gpu-meter.mts";
import { installGLMeter } from "./gl.mts";
import { installWasmMeter } from "./wasm.mts";
import { summarize, type Reading } from "./samples.mts";
import { exercisePage } from "./pages.mts";
import { exerciseScenes, fixtureHTML } from "./scenes.mts";

const { builtFile, builtRoot, hasBuilt } = createRequire(import.meta.url)("../../client/js/built-runtime.ts");
const base = "http://localhost";
const modules = {
  "wasm_exec_tiny.js": "runtime/wasm_exec",
  "wasm_exec.js": "runtime/standard-go-wasm_exec",
  "engine.wasm": "runtime/gosx-runtime-engine",
  "core.wasm": "runtime/gosx-runtime-core",
  "worker.wasm": "go-wasm/smoke-worker",
  "counter.wasm": "islands/LiveCounter",
};

function asset(url: string) {
  const key = path.basename(url);
  if (key === "host-compat.js") return "client/runtime/host/host-compat.js";
  if (Object.hasOwn(modules, key)) {
    const stem = "examples/gosx-docs/dist/assets/" + modules[key];
    const matches = fs.globSync(stem + ".*" + path.extname(key));
    assert.equal(matches.length, 1, "Build a fresh production docs dist for " + stem);
    return matches[0];
  }
  if (hasBuilt(key)) return builtFile(key);
  return null;
}

async function serveFixture(page, name) {
  await page.route("**/*", async route => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (u.pathname === "/") return route.fulfill({ contentType: "text/html", body: fixtureHTML(name) });
    if (u.pathname === "/_gosx/client-events") return route.fulfill({ status: 204 });
    const file = asset(u.pathname);
    if (!file) throw new Error("Unexpected fixture asset " + u.pathname);
    return route.fulfill({
      contentType: file.endsWith(".wasm") ? "application/wasm" : "application/javascript",
      path: file,
    });
  });
  await page.goto(base);
}

export async function measure(browser, profile, name, route = null) {
  // The first runtime lookup can synchronously compile the bundles on a cold
  // runner. Finish that work before Playwright starts timing any navigation.
  if (!route) builtRoot();
  const context = await browser.newContext({
    viewport: { width: profile.width, height: profile.height },
    deviceScaleFactor: profile.dprMilli / 1000, serviceWorkers: "block",
  });
  const errors: string[] = [];
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    page.on("pageerror", e => errors.push(e.message));
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuMultiplierMilli / 1000 });
    await page.addInitScript({ content: `
      window.meters = {
        webgpu: (${installMeter.toString()})(),
        gl: (${installGLMeter.toString()})(),
        wasm: (${installWasmMeter.toString()})()
      };
      window.__gosx_scene3d_force_webgl = ${name.endsWith("-webgl2")};
    ` });
    const samples: Reading[] = [];
    // V8 decides on its own when to collect, so uncollected garbage differs
    // from run to run. A collection after each reading keeps it from adding up.
    const collect = () => cdp.send("HeapProfiler.collectGarbage");
    const sample = async () => {
      const [heap, meters] = await Promise.all([
        cdp.send("Runtime.getHeapUsage"),
        page.evaluate(() => {
          const { gl, webgpu, wasm } = window.meters;
          const g = gl.snapshot(), w = webgpu.snapshot(), m = wasm.snapshot();
          return {
            wasm: m.liveBytes, wasmPeak: m.peakBytes,
            gpu: g.liveBytes + w.liveBytes,
            gpuPeak: Math.max(g.peakBytes, w.peakBytes, g.liveBytes + w.liveBytes),
          };
        }),
      ]);
      samples.push({ js: heap.usedSize, ...meters });
      await collect();
    };
    if (route) {
      await route(page, sample);
    } else {
      await serveFixture(page, name);
      if (name === "engine/js" || name.startsWith("scene3d/") || name.startsWith("game/")) {
        await exerciseScenes(page, name, sample);
      } else {
        await exercisePage(page, name, sample);
      }
    }
    await page.waitForTimeout(250);
    // The settled reading holds live memory only, not the idle frames' garbage.
    await collect();
    await sample();
    const gpu = await page.evaluate(() => window.meters.webgpu.snapshot());
    // The capabilities page explicitly destroys its temporary probe device.
    const probe = ["/capabilities", "/capabilities/"].includes(new URL(page.url()).pathname) &&
      await page.locator('[data-gosx-capability-probe][data-gosx-browser-renderer="webgpu"]').count() === 1;
    const losses = gpu.deviceLosses.filter((reason, index) =>
      !(probe && index === 0 && reason.startsWith("destroyed:")));
    assert.deepEqual([...errors, ...losses, ...gpu.validationErrors, ...gpu.handledErrors], []);
    const result = summarize(samples);
    if (name.endsWith("-webgl2") || name.endsWith("-webgpu")) assert(result.gpuInitialBytes > 0, name + " missing GPU allocations");
    if (/shared/.test(name) || ["go-wasm", "island", "preview", "video"].includes(name)) {
      assert(result.wasmPeakBytes > 0, name + " missing WebAssembly");
    }
    return result;
  } catch (error) {
    throw new Error([name, ...errors, error.message].join(" / "), { cause: error });
  } finally {
    await context.close();
  }
}
