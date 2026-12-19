#!/usr/bin/env node
// Real WebGL2 pixel proof for rectangular area-light LTC shading.
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtFile } from "../client/js/built-runtime.mts";
import { openSceneBrowser } from "./scene3d-browser.mts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/js");
const browser = await openSceneBrowser();
try {
  const context = await browser.newContext({ viewport: { width: 640, height: 360 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.setContent('<!doctype html><canvas id="scene" width="640" height="360"></canvas>');
    await page.addScriptTag({ path: path.join(root, "../runtime/host/host-compat.js") });
    await page.addScriptTag({ path: builtFile("bootstrap.js") });
    await page.addScriptTag({ path: builtFile("bootstrap-feature-scene3d-webgl.js") });
    await page.addScriptTag({ path: builtFile("bootstrap-feature-scene3d-hair-sss.js") });
    await page.waitForFunction(() => (window as any).__gosx_scene3d_api && (window as any).__gosx_scene3d_hair_sss_wgpu_api,
      null, { timeout: 10000 });
    const result = await page.evaluate(async () => {
      const w = window as any, api = w.__gosx_scene3d_api;
      const backend = api.sceneBackendRegistry.select({ webgl: true, webgl2: true, webgpu: false, canvas: false, canvas2d: false });
      const canvas = document.getElementById("scene") as HTMLCanvasElement;
      const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true });
      if (!gl) throw new Error("WebGL2 unavailable");
      const uploads: { buffer: WebGLBuffer | null; bytes: number }[] = [];
      const original: (...args: any[]) => void = gl.bufferSubData.bind(gl) as any;
      gl.bufferSubData = ((target: number, offset: number, data: any, ...rest: any[]) => {
        if (target === gl.UNIFORM_BUFFER && offset === 656) uploads.push({ buffer: gl.getParameter(gl.UNIFORM_BUFFER_BINDING), bytes: data.byteLength });
        return original(target, offset, data, ...rest);
      }) as any;
      const renderer = backend.create(canvas, { background: "#000000" }, { tier: "full" });
      if (!["webgl", "webgl2"].includes(renderer.kind)) throw new Error("Expected WebGL2");
      const camera = { x: 0, y: 0, z: 3, rotationX: 0, rotationY: 0, fov: 50, near: 0.1, far: 100 };
      const vertices = { count: 6, immutable: true, revision: 0,
        positions: new Float32Array([-2,-2,0, 2,-2,0, 2,2,0, -2,-2,0, 2,2,0, -2,2,0]),
        normals: new Float32Array([0,0,1, 0,0,1, 0,0,1, 0,0,1, 0,0,1, 0,0,1]),
        uvs: new Float32Array([0,0, 1,0, 1,1, 0,0, 1,1, 0,1]),
        tangents: new Float32Array([1,0,0,1, 1,0,0,1, 1,0,0,1, 1,0,0,1, 1,0,0,1, 1,0,0,1]) };
      const surface = api.normalizeSceneObject({ id: "surface", kind: "mesh", vertices, materialKind: "standard",
        color: "#ffffff", roughness: 0.16, metalness: 1 }, 0);
      const viewport = { cssWidth: 640, cssHeight: 360, width: 640, height: 360 };
      let rect = { width: 3.5, height: 0.35, directionZ: -1 };
      const lights = [{ id: "rect", kind: "rect-area", x: 0, y: 0, z: 2,
        directionX: 0, directionY: 0, directionZ: -1, width: rect.width, height: rect.height, intensity: 8, color: "#ffffff" }];
      const bundle = api.createSceneRenderBundle(640, 360, "#000000", camera, [surface], [], [], [], lights, { ambientIntensity: 0 }, 0.4, [], [], [], [], [], 0, false,
        { retainedGeometry: true });
      bundle.lights = lights;
      const draw = async () => {
        lights[0].width = rect.width; lights[0].height = rect.height; lights[0].directionZ = rect.directionZ;
        let status = "";
        for (let tries = 0; tries < 80; tries++) {
          status = renderer.render(bundle, viewport, { sceneTime: 0 });
          if (status !== "pending") break;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (status !== "submitted") throw new Error("WebGL render " + status);
        if (gl.getError() !== gl.NO_ERROR) throw new Error("WebGL draw error");
        const pixels = new Uint8Array(640 * 360 * 4);
        gl.readPixels(0, 0, 640, 360, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        let mass = 0, xx = 0, yy = 0;
        for (let y = -75; y < 75; y++) for (let x = -75; x < 75; x++) {
          const i = ((180+y)*640 + 320+x)*4, p = ((pixels[i]+pixels[i+1]+pixels[i+2])/765)**4;
          mass += p; xx += p*(x+.5)**2; yy += p*(y+.5)**2;
        }
        return { mass, xx, yy };
      };
      const wide = await draw(); rect = { width: .35, height: 3.5, directionZ: -1 };
      const tall = await draw(); rect = { width: 3.5, height: .35, directionZ: 1 };
      const back = await draw(); rect = { width: 0, height: .35, directionZ: -1 };
      const zero = await draw();
      rect = { width: 3.5, height: .35, directionZ: -1 };
      const fitted = await draw();
      const tableUploads = uploads;
      if (tableUploads.length !== 1 || !tableUploads[0].buffer) throw new Error("Expected one LTC table upload at byte 656");
      gl.bindBuffer(gl.UNIFORM_BUFFER, tableUploads[0].buffer);
      const identity = new Uint16Array(tableUploads[0].bytes / 2);
      for (let i = 0; i < identity.length; i += 8) identity[i] = identity[i + 2] = 0x3c00;
      original(gl.UNIFORM_BUFFER, 656, identity);
      const muted = await draw();
      renderer.dispose?.();
      return { wide, tall, back, zero, fitted, muted, tableUploads: tableUploads.map(upload => upload.bytes), tableSize: tableUploads[0].bytes };
    });
    assert.ok(result.wide.mass > 10 && result.tall.mass > 10, "Expected reflected highlight " + JSON.stringify(result));
    assert.ok(Math.abs(result.wide.mass - result.tall.mass) < result.wide.mass * .1, "Rotating the panel should preserve energy");
    assert.ok(result.wide.yy > result.wide.xx * 2 && result.tall.xx > result.tall.yy * 2, "Highlight should rotate with emitter");
    assert.ok(result.back.mass < result.wide.mass * .05, "Back-facing emitter contributes no light");
    assert.ok(result.zero.mass < result.wide.mass * .05, "Zero-area emitter contributes no light");
    assert.equal(result.tableUploads.length, 1, "Expected exactly one LTC table upload at offset 656");
    assert.equal(result.tableSize, 31 * 31 * 16, "Expected 31x31 packed LTC table");
    assert.ok(result.fitted.mass > 0 && result.muted.mass < result.fitted.mass * .05, "Isotropic highlight must use fitted LTC data");
    assert.ok(errors.length === 0, errors.join("; "));
    console.log(JSON.stringify(result));
  } finally { await context.close(); }
} finally { await browser.close(); }
