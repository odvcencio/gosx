#!/usr/bin/env node
// Render actual material defaults in Chromium on both browser backends.
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtFile } from "../client/js/built-runtime.mts";
import { openSceneBrowser } from "./scene3d-browser.mts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/js");
const browser = await openSceneBrowser();
try {
  for (const backend of ["webgpu", "webgl"]) {
    const context = await browser.newContext({ viewport: { width: 320, height: 180 } });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error: Error) => errors.push(error.message));
      await page.route("http://localhost/", (route: { fulfill(options: { contentType: string; body: string }): Promise<void> }) => route.fulfill({ contentType: "text/html",
        body: '<!doctype html><canvas id="scene" width="320" height="180"></canvas>' }));
      await page.goto("http://localhost/");
      await page.addScriptTag({ path: path.join(root, "../runtime/host/host-compat.js") });
      for (const name of ["bootstrap.js", "bootstrap-feature-scene3d-" + backend + ".js"]) {
        await page.addScriptTag({ path: builtFile(name) });
      }
      const result = await page.evaluate(async (backend: string) => {
        const w = window as any, api = w.__gosx_scene3d_api;
        const gpu = backend === "webgpu";
        if (gpu && !await w.__gosx_scene3d_webgpu_probe_ready()) throw new Error("WebGPU unavailable");
        const driver = api.sceneBackendRegistry.select({ webgpu: gpu, preferWebGPU: gpu, webgl: !gpu, webgl2: !gpu });
        const canvas = document.getElementById("scene") as HTMLCanvasElement;
        if (!gpu && !canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true })) throw new Error("WebGL2 unavailable");
        const renderer = driver.create(canvas, { background: "#000000", antialias: false, msaa: false }, { tier: "full" });
        if (renderer.kind !== backend) throw new Error("Unexpected backend " + renderer.kind);
        const camera = { x: 0, y: 0, z: 3, rotationX: 0, rotationY: 0, fov: 50, near: 0.1, far: 100 };
        const vertices = { count: 6, immutable: true, revision: 0,
          positions: new Float32Array([-2,-2,0, 2,-2,0, 2,2,0, -2,-2,0, 2,2,0, -2,2,0]),
          normals: new Float32Array([0,0,1, 0,0,1, 0,0,1, 0,0,1, 0,0,1, 0,0,1]),
          uvs: new Float32Array([0,0, 1,0, 1,1, 0,0, 1,1, 0,1]),
          tangents: new Float32Array([1,0,0,1, 1,0,0,1, 1,0,0,1, 1,0,0,1, 1,0,0,1, 1,0,0,1]) };
        const viewport = { cssWidth: 320, cssHeight: 180, width: 320, height: 180 };
        const pixels = document.createElement("canvas").getContext("2d")!;
        async function sample(metalness: number, environment: any, unlit = false, tilt = 0) {
          const z = Math.sqrt(1 - tilt * tilt);
          const normals = new Float32Array(18);
          for (let i = 0; i < 18; i += 3) normals.set([0, tilt, z], i);
          const surface = api.normalizeSceneObject({ id: "surface", kind: "mesh", vertices: { ...vertices, normals },
            materialKind: "standard", unlit, color: "#c87838", metalness, roughness: 0.28 }, 0);
          const bundle = api.createSceneRenderBundle(320, 180, "#000000", camera, [surface], [], [], [], [],
            api.normalizeSceneEnvironment(environment), 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
          for (let tries = 0; tries < 160; tries++) {
            const status = renderer.render(bundle, viewport, { sceneTime: 0 });
            if (status === "pending") { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
            if (status !== "submitted") throw new Error("Draw failed " + status);
            pixels.drawImage(canvas, 160, 90, 1, 1, 0, 0, 1, 1);
            return Array.from(pixels.getImageData(0, 0, 1, 1).data).slice(0, 3);
          }
          throw new Error("Timed out drawing " + backend);
        }
        const dark = { ambientIntensity: 0 };
        const values = { matte: await sample(0, null), metal: await sample(1, null),
          up: await sample(0, null, false, .7), down: await sample(0, null, false, -.7),
          dark: await sample(0, dark), unlit: await sample(0, null, true), unlitDark: await sample(0, dark, true) };
        renderer.dispose?.();
        return values;
      }, backend);
      console.log(backend, JSON.stringify(result));
      assert.equal(errors.length, 0, errors.join("\n"));
      assert.ok(result.matte[0] > 90 && result.matte[0] > result.matte[1] && result.matte[1] > result.matte[2]);
      assert.ok(result.metal[0] > 70 && result.metal[0] > result.metal[1]);
      assert.ok(result.up[0] > result.down[0] + 20);
      assert.ok(result.dark.every((channel: number) => channel <= 1));
      assert.deepEqual(result.unlit, result.unlitDark);
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
