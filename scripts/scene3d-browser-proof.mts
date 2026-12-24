// Browser proof for desktop input and the frame-time corpus route.
// Run with Node >=22.23, playwright-core and Chrome. The software lane tests
// input and pixels. Only hardware produces a frame-time budget verdict.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtFile, hasBuilt } from "../client/js/built-runtime.mts";
import { openSceneBrowser, software } from "./scene3d-browser.mts";
import { frameBudget as budget, framePercentiles, sceneFrameArtifacts, softwareAdapter, verifySceneFrameEvidence } from "./scene3d-frame-evidence.mts";

import { checkAreaLight, checkProbeLight, checkPresentedModel, importFixture, type ImportMode } from "./scene3d-canvas-proof.mts";

const root = fileURLToPath(new URL("../", import.meta.url));
const option = (name: string) => process.argv.find((v: string) => v.startsWith("--" + name + "="))?.slice(name.length + 3);
const out = option("out");
const frames = Number(option("frames") || 360);
const release = option("release");
// Keep interaction coordinates stable. Stress only the timed surface, and
// record both CSS and physical dimensions so a DPR cut cannot pass silently.
const scale = Number(option("scale") || 1);
const extra = Number(option("extra") || 0);
const cutouts = process.argv.includes("--cutouts");
const thin = process.argv.includes("--thin");
const solar = process.argv.includes("--sky");
const movers = process.argv.includes("--motion");
const passes = process.argv.includes("--passes") || movers;
assert.ok(!movers || (!process.argv.includes("--passes") && !process.argv.includes("--glb-only")), "Run motion alone");
const optics = process.argv.includes("--optics");
assert.ok(!optics || (!passes && !release && !process.argv.includes("--glb-only")), "Run the material comparison independently");
assert.ok(!solar || (!passes && !optics && !release && !process.argv.includes("--glb-only")), "Run sky lighting alone");
assert.ok(!cutouts || (!solar && !passes && !optics && !release && !process.argv.includes("--glb-only")), "Run cutouts alone");
assert.ok(!thin || (!cutouts && !solar && !passes && !optics && !release && !process.argv.includes("--glb-only")), "Run thin surfaces alone");
const profile = process.argv.includes("--profile");
if (profile) assert.ok(!release && out && !software, "Profiling needs a hardware diagnostics directory");
assert.ok(Number.isInteger(scale) && scale >= 1 && scale <= 6);
assert.ok(Number.isInteger(extra) && extra >= 0 && extra <= 16384);
const size = (mode: Mode) => movers ? { width: 320, height: 180 } : (mode === "surface" || (optics && mode !== "area" && mode !== "sh")) ? { width: 640 * scale, height: 360 * scale } : { width: 640, height: 360 };
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const revision = git("rev-parse", "HEAD");
const dirty = Boolean(git("status", "--porcelain", "--untracked-files=normal"));
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const lock = fs.readFileSync(path.join(root, "client/runtime/bundle.lock.json"));
const hashes = new Map<string, string>(JSON.parse(lock.toString()).outputs.map((o: any) => [o.path, o.sha256]));
assert.ok(Number.isInteger(frames) && frames >= 120 && frames <= 36000);
if (out) fs.mkdirSync(out, { recursive: true });
if (release) {
  assert.equal(release, revision, "Pin a release run to the full checkout SHA");
  assert.ok(scale === 1 && extra === 0 && !passes, "Use the canonical scene for release budgets");
  assert.ok(!dirty && !software && frames >= 360 && out, "Release evidence needs a clean hardware build and artifact directory");
}
const camera = { x: 0, y: 0, z: 6, fov: 60, near: 0.1, far: 100, rotationX: 0, rotationY: 0, rotationZ: 0 };
const materialURL = "/models/scene3d-brdf-velvet-q8.mll";
const skyURL = "/models/scene3d-sky-ibl-q8.mll";
const origin = "http://localhost";
type Mode = "thin" | "sh" | "area" | "sun-mask" | "spot-mask" | "sky" | "fly" | "drag" | "surface" | "bare" | "coated" | "detailed" | "no-intensity" | ImportMode;
function manifest(gpu: boolean, mode: Mode) {
  const surface = mode === "surface" || (optics && mode !== "area" && mode !== "sh");
  const objects: any[] = [{
    id: "target", kind: "box", material: "standard", size: mode === "fly" ? 1 : 2.6,
    pickable: true, color: "#de8352", roughness: 0.48, metalness: 0.23,
    ...(surface && !movers ? { rotationX: 0.18, rotationY: 0.46, parallaxScale: 0.07,
      ...(optics ? {
        // A high-index dielectric keeps the intensity highlight visible
        // through the changing normal, roughness and clearcoat maps.
        ior: 2.48, roughness: 0.4, metalness: 0.02,
        normalMap: "/relief.png?normal", normalScale: 0.12, heightMap: "/relief.png?height",
        metalnessMap: "/relief.png?metal", roughnessMap: "/relief.png?rough", occlusionMap: "/relief.png?ao",
        emissiveMap: "/relief.png?emissive", emissive: 0, thicknessMap: "/relief.png?thickness",
        clearcoat: 0.55, clearcoatRoughness: 0.55, sheen: 0.6, sheenRoughness: 0.45, anisotropy: 0.7,
        ...(mode === "no-intensity" ? {} : { specularIntensityMap: "/relief.png?intensity" }),
        ...(mode === "detailed" || mode === "no-intensity" ? { detail: {
          ground: { albedo: "/relief.png?detail", scale: 2, albedoMix: 0.85 },
          fadeStart: 18, fadeEnd: 28, stochastic: false, triplanar: true,
        } } : {}),
        ...(mode !== "bare" ? { sheenColorMap: "/relief.png?sheen", clearcoatRoughnessMap: "/relief.png?coat",
          clearcoatNormalMap: "/relief.png?cn", sheenRoughnessMap: "/relief.png?sr", anisotropyMap: "/relief.png?aniso" } : {}),
      } : { ormMap: "/relief.png" }),
      ...(gpu ? { neuralBRDF: materialURL } : {}) } : {}),
  }];
  if (surface && !movers) {
    for (let i = 0; i < 48; ++i) {
      const a = i * Math.PI / 24;
      objects.push({ id: "bead-" + i, kind: "sphere", material: "standard", size: 0.24,
        radius: 0.12, x: 3.9 * Math.cos(a), y: 2.5 * Math.sin(a), z: 0.45 * Math.cos(3 * a),
        color: i % 2 ? "#eeb889" : "#75adbc", roughness: (i + 1) / 49, metalness: i % 3 / 2 });
    }
    // Deterministic grid of depth-varying opaque meshes. A small shared
    // palette lets the normal batch planner choose the draw granularity.
    const cols = Math.max(1, Math.ceil(Math.sqrt(extra * 16 / 9))), rows = Math.max(1, Math.ceil(extra / cols));
    const step = Math.min(15 / cols, 8.4 / rows);
    for (let i = 0; i < extra; i++) objects.push({
      id: "tile-" + i, kind: "box", material: "standard", size: step * 0.79,
      x: ((i % cols) - (cols - 1) / 2) * step, y: (Math.floor(i / cols) - (rows - 1) / 2) * step,
      z: -2.1 + 0.26 * Math.sin(i * 0.074), rotationX: i * 0.024, rotationY: i * 0.011,
      color: i % 3 === 0 ? "#3c6578" : "#295267", roughness: 0.39, metalness: 0.25,
    });
  }
  const lights: any[] = [
    { id: "sky", kind: "ambient", intensity: 0.22 },
    { id: "key", kind: "directional", intensity: 1.25, directionX: -0.45, directionY: -0.4, directionZ: -1 },
  ];
  if (surface && !movers) lights.push({ id: "strip", kind: "rect-area", x: -2, y: 2, z: 3, width: 2.8, height: 0.6,
    directionX: 2, directionY: -2, directionZ: -3, color: "#e3eaff", intensity: 4 });
  if (mode === "sh") {
    objects.splice(0, objects.length, { id: "sample", kind: "sphere", radius: 2, size: 4,
      color: "#ffffff", material: "standard", metalness: 0, roughness: 1 });
    lights.splice(0, lights.length, { id: "probe-light", kind: "light-probe", color: "#ffffff", intensity: 1 });
  }
  if (mode === "area") {
    objects.splice(0, objects.length,
      { id: "mirror", kind: "box", width: 5, height: 5, depth: 0.08, z: 0, material: "standard",
        color: "#ebebeb", roughness: 0.25, metalness: 1 });
    lights.splice(0, lights.length, { id: "strip", kind: "rect-area", x: 0, y: 0, z: 3, width: 3.8, height: 0.38,
      directionX: 0, directionY: 0, directionZ: -1, color: "#ffffff", intensity: 2 });
  }
  if (thin) {
    objects.splice(0, objects.length, { id: "target", kind: "box", width: 3, height: 3, depth: 0.02,
      material: "standard", color: "#090909", metalness: 0, roughness: 1, diffuseTransmission: 0 });
    lights.splice(0, lights.length, { id: "back", kind: "directional", directionX: 0, directionY: 0,
      directionZ: 1, color: "#ffffff", intensity: 2 });
  }
  if (cutouts) {
    const spot = mode === "spot-mask";
    objects.splice(0, objects.length,
      { id: "wall", kind: "box", width: 7, height: 4, depth: 0.08, z: -1, color: "#ffffff",
        material: "standard", roughness: 0.95, receiveShadow: true, castShadow: false },
      { id: "sheet", kind: "box", width: 1.65, height: 1.9, depth: 0.02, x: -1.95, z: 1, material: "standard",
        texture: "/relief.png", color: "#ffffff", alphaCutoff: 0.1, doubleSided: true, castShadow: true, staticShadow: !spot });
    lights.splice(0, lights.length, { id: "fill", kind: "ambient", intensity: 0.05 },
      { id: "beam", kind: spot ? "spot" : "directional", x: -6, y: 0, z: 5, directionX: 1, directionY: 0,
        directionZ: -1, intensity: spot ? 120 : 2, angle: 0.55, range: 20, castShadow: true, shadowCascades: 1, shadowSize: 512 });
  }
  return { engines: [{ id: "probe", component: "GoSXScene3D", kind: "surface", mountId: "scene",
    props: {
      ...size(mode), camera, lights, objects, autoRotate: false, animation: false, responsive: false,
      background: "#101820", maxDevicePixelRatio: 1, forceWebGL: !gpu, requireWebGL: !gpu, preferWebGPU: gpu,
      ...(mode === "fly" ? { controls: "fly", pointerLock: true, selectionInputSignal: "$selected",
        gizmoInputSignal: "$gizmoMode", gizmoOutputSignal: "$commit" } : {}),
      ...(mode === "drag" ? { dragToRotate: true, dragSignalNamespace: "$drag" } : {}),
      ...(solar ? { environment: { sky: { mode: "physical", turbidity: 4, sunDirection: { x: 0, y: 1, z: 0 }, neuralIBL: skyURL } } } : {}),
      // The legacy ambient light is flat. Use indirect diffuse here so
      // the packed red channel affects the same weave as roughness and height.
      ...(mode === "surface" && !movers ? { environment: { lightModel: "physical" } } : {}),
      inspector: surface && !movers,
      ...(surface && passes ? { postEffects: movers ? [{ kind: "motionBlur", strength: 0.8 }] : [
        { kind: "taa" },
        ...(gpu ? [
          { kind: "gtao", intensity: 0.6, radius: 1.8, slices: 3, steps: 4 },
          { kind: "ssr", intensity: 0.3, maxDistance: 14, maxSteps: 12 },
          { kind: "volumetricFog", config: { enabled: true, gridWidth: 512, gridHeight: 16, gridDepth: 16, far: 36, density: 0.012 } },
        ] : []),
        { kind: "dof", focusDistance: 5.5, aperture: 0.3, maxBlur: 4 },
        { kind: "motionBlur", intensity: 0.4 },
        { kind: "smaa" },
      ] } : {}),
    },
  }] };
}

// Bake a small, deterministic linear-data fixture. Occlusion and roughness
// vary with the weave so displacing the UVs visibly changes the surface.
async function reliefPNG(page: any) {
  const data = await page.evaluate((mask: boolean) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d")!, img = ctx.createImageData(64, 64);
    for (let i = 0; i < 4096; ++i) {
      const h = Math.abs(Math.sin((i % 64) * Math.PI / 16) * Math.sin((i >> 6) * Math.PI / 16));
      const alpha = mask ? Math.abs((i % 64) - 31.5) < 15 ? 195 : 35 : h * 255;
      img.data.set([48 + 206 * h, 238 - 186 * h, 96, alpha], i * 4);
    }
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL();
  }, cutouts);
  return Buffer.from(data.split(",")[1], "base64");
}

async function loadRoute(page: any, gpu: boolean, mode: Mode, evidence: any) {
  const { width, height } = size(mode);
  const fixture = mode === "textured" || mode === "cubic" ? importFixture(mode) : null;
  const doc = manifest(gpu, mode);
  if (fixture) Object.assign(doc.engines[0]!.props, fixture.props);
  const html = '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">' +
    `<style>body{margin:0;background:#101820}#scene{position:relative;width:${width}px;height:${height}px}</style></head>` +
    `<body><div id="scene" width="${width}" height="${height}"></div><script id="gosx-manifest" type="application/json">` +
    JSON.stringify(doc) + '</script><script src="/host-compat.js"></script>' +
    '<script data-gosx-script="bootstrap" data-gosx-scene3d-hair-sss-url="/bootstrap-feature-scene3d-hair-sss.js" ' +
    (mode === "cubic" || mode === "area" || mode === "sh" || movers || solar || cutouts || thin ? 'data-gosx-scene3d-command-url="/bootstrap-feature-scene3d-command.js" ' : "") +
    (passes ? ["postfx-webgpu", "postfx-webgl", "depthfx", "smaa", "shadows"].map(name =>
      `data-gosx-scene3d-${name}-url="/bootstrap-feature-scene3d-${name}.js" `).join("") : "") +
    'data-gosx-scene3d-neural-ml-url="/bootstrap-feature-scene3d-neural-ml.js" src="/bootstrap.js"></script></body></html>';
  const png = await reliefPNG(page);
  const routePath = "/scene3d/v1/" + mode;
  await page.route("**/*", async (route: any) => {
    const url = new URL(route.request().url());
    const file = url.pathname;
    if (url.origin === origin) {
      if (file === routePath) return route.fulfill({ contentType: "text/html", body: html });
      if (file === "/_gosx/client-events") return route.fulfill({ status: 204 });
      if (fixture && file === fixture.src) {
        evidence.model = digest(fixture.bytes);
        return route.fulfill({ contentType: "model/gltf-binary", body: fixture.bytes });
      }
      if (file === "/relief.png") {
        evidence.relief = digest(png);
        if (url.search === "?detail") evidence.detailTexture = true;
        if (url.search === "?intensity") evidence.specularTexture = true;
        return route.fulfill({ contentType: "image/png", body: png });
      }
      if (file === materialURL || file === skyURL) {
        const bytes = fs.readFileSync(path.join(root, "examples/gosx-docs/public/models/scene3d-ml", path.basename(file)));
        if (file === skyURL) evidence.skyRequests = (evidence.skyRequests || 0) + 1;
        else evidence.neuralBRDF = digest(bytes);
        return route.fulfill({ contentType: "application/octet-stream", body: bytes });
      }
      if (/^\/(gosx\/)?(bootstrap(-[a-z0-9-]+)?|host-compat)\.js$/.test(file)) {
        const name = path.basename(file);
        const host = name === "host-compat.js";
        const rel = host ? "client/runtime/host/" + name : "client/js/" + name;
        if (host || hasBuilt(name)) {
          const bytes = fs.readFileSync(host ? path.join(root, rel) : builtFile(name));
          const hash = digest(bytes);
          evidence.scripts[name] = hash;
          if (hashes.get(rel) !== hash) evidence.unpinned.push(name);
          return route.fulfill({ contentType: "application/javascript", body: bytes });
        }
      }
    }
    evidence.errors.push("Unexpected request " + file);
    return route.abort();
  });
  if (gpu && optics) await page.addInitScript(() => {
    const w = window as any, proto = w.GPUAdapter?.prototype;
    if (!proto) return;
    const request = proto.requestDevice;
    proto.requestDevice = async function (descriptor: any = {}) {
      const device = await request.call(this, { ...descriptor,
        requiredLimits: { ...descriptor.requiredLimits, maxSampledTexturesPerShaderStage: 16 } });
      w.sampledLimit = device.limits.maxSampledTexturesPerShaderStage;
      return device;
    };
  });
  if (mode === "area") await page.addInitScript(() => {
    const w = window as any, proto = w.GPUDevice?.prototype;
    if (!proto) return;
    const createBuffer = proto.createBuffer, createBindGroup = proto.createBindGroup;
    const probe: any = w.ltc = { sizes: [], bindings: 0 };
    proto.createBuffer = function (desc: any) {
      const buffer = createBuffer.call(this, desc);
      if (desc.label === "gosx-rect-ltc") {
        probe.sizes.push(buffer.size);
        probe.buffer = buffer;
        probe.queue = this.queue;
      }
      return buffer;
    };
    proto.createBindGroup = function (desc: any) {
      const group = createBindGroup.call(this, desc);
      if (probe.buffer && desc.entries.some((e: any) =>
        e.binding === 20 && e.resource.buffer === probe.buffer)) ++probe.bindings;
      return group;
    };
  });
  // Motion blur needs a previous frame no older than 250 ms, and a slow machine
  // never has one. After stepClock(100) the page's clock runs for at most 100 ms,
  // until the next call. stepClock() lets it run on, as the first step of a move
  // does: software WebGL waits up to 800 ms after a slow frame.
  if (passes) await page.addInitScript(() => {
    const real = performance.now.bind(performance);
    (window as any).stepClock = (most = Infinity) => {
      const at = performance.now(), since = real();
      performance.now = () => at + Math.min(real() - since, most);
    };
  });
  if (gpu && (passes || solar)) await page.addInitScript(() => {
    const w = window as any;
    const seen = w.capturedPasses = Object.create(null);
    const proto = w.GPUCommandEncoder?.prototype;
    if (!proto) return;
    for (const method of ["beginRenderPass", "beginComputePass"]) {
      const start = proto[method];
      proto[method] = function (desc: any) {
        const result = start.call(this, desc);
        const label = desc?.label;
        if (label) seen[label] = (seen[label] || 0) + 1;
        return result;
      };
    }
  });
  if (gpu) await page.addInitScript(() => {
    // Pipeline validation reports only "Invalid ShaderModule" on some Dawn
    // builds. Record the compiler diagnostic before a backend fallback hides it.
    const proto = (window as any).GPUDevice?.prototype;
    if (!proto) return;
    const create = proto.createShaderModule;
    proto.createShaderModule = function (descriptor: any) {
      const m = create.call(this, descriptor);
      void m.getCompilationInfo().then((info: any) => {
        for (const e of info.messages) {
          if (e.type !== "error") continue;
          const line = descriptor.code.split("\n")[e.lineNum - 1] || "";
          console.error("[WGSL]", descriptor.label || "shader", e.lineNum + ":" + e.linePos, e.message, line);
        }
      });
      return m;
    };
  });
  await page.goto(origin + routePath);
  await page.waitForFunction(() => {
    const w = window as any, mount = document.getElementById("scene") as any;
    const snapshot = w.__gosx_scene3d_debug?.inspect("scene");
    return mount?.__gosxScene3DHandle && snapshot?.ready && !(snapshot.rendererDiagnostics?.pipelinePending > 0) &&
      mount.__gosxScene3DHandle.getFrameStats().completeFrames > 0;
  }, null, { timeout: 45000 });
  evidence.adapter = await page.evaluate(async (gpu: boolean) => {
    const w = window as any, mount = document.getElementById("scene") as any;
    const snapshot = w.__gosx_scene3d_debug.inspect("scene");
    const h = mount.__gosxScene3DHandle;
    w.probe = { h, mount, commits: [], signals: {}, watched: [] };
    for (const name of ["$drag.active", "$drag.targetIndex", "$drag.x", "$drag.y", "$commit"]) {
      w.__gosx_subscribe_shared_signal(name, (value: any) => {
        w.probe.signals[name] = value;
        w.probe.watched.push([name, value]);
      });
    }
    mount.addEventListener("gosx:scene3d:input", (e: any) => {
      if (e.detail?.kind === "gizmo-commit") w.probe.commits.push(e.detail.input);
    });
    const canvas = mount.querySelector("canvas");
    let name = h.getFrameStats().adapter;
    if (gpu && !name) {
      const info = (await (navigator as any).gpu.requestAdapter())?.info;
      name = [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(" ");
    }
    if (!gpu) {
      const gl = canvas.getContext("webgl2");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      if (info) name = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    }
    return { name, renderer: snapshot.renderer, fallback: snapshot.fallbackReason };
  }, gpu);
  assert.equal(evidence.adapter.renderer, gpu ? "webgpu" : "webgl");
  assert.ok(!evidence.adapter.fallback, evidence.adapter.fallback);
  if (!software) {
    assert.ok(evidence.adapter.name, "Adapter identity required for hardware proof");
    assert.doesNotMatch(evidence.adapter.name, softwareAdapter);
  }
}

// A translating box and a locked camera isolate object vectors from camera
// reprojection. Test the signed velocity target before and after a reversal.
async function movingObject(page: any, gpu: boolean, evidence: any) {
  evidence.motion = await page.evaluate(async (gpu: boolean) => {
    const w = window as any, { h, mount } = w.probe;
    const camera = JSON.stringify(h.getCamera()), first = h.getFrameStats().completeFrames;
    const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const flag = gpu ? "__gosx_scene3d_webgpu_taa_readback" : "__gosx_scene3d_webgl_taa_readback";
    const key = gpu ? "__gosxScene3DWebGPUTAAReadback" : "__gosxScene3DWebGLTAAReadback";
    const samples = [];
    w.__gosx_scene3d_render_truth = true;
    let x = -0.72;
    for (const direction of [1, -1]) {
      for (let i = 0; i < 8; ++i) {
        x += direction * 0.18;
        if (i === 7) {
          mount[key] = null;
          w[flag] = true;
        }
        const drawn = h.getFrameStats().completeFrames, stepLimit = Date.now() + 4000;
        w.stepClock(i ? 100 : Infinity);
        await h.applyCommands([{ kind: 2, objectId: "target", data: { x } }]);
        // Software WebGL draws waiting commands as one frame after a slow one.
        // Velocity needs a frame for every step, so wait until this one is drawn.
        do await next(); while (h.getFrameStats().completeFrames === drawn && Date.now() < stepLimit);
      }
      w.stepClock();
      const limit = Date.now() + 4000;
      while (!mount[key] && Date.now() < limit) await next();
      const result = mount[key];
      if (!result) throw new Error("Missing velocity readback for " + key);
      const pixels = result.data;
      let signed = 0, invalid = 0, max = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const alpha = pixels[i + 3], depth = pixels[i + 2];
        if (gpu ? alpha >= 0 : alpha !== 1) continue;
        const speed = -pixels[i] * direction;
        if (depth > 0 && speed > 0.001 && speed < 0.12 && Math.abs(pixels[i + 1]) < 0.001) ++signed;
        else ++invalid;
        max = Math.max(max, speed);
      }
      samples.push({ direction, signed, invalid, max, read: result.read });
    }
    return { cameraFixed: camera === JSON.stringify(h.getCamera()), samples,
      frames: h.getFrameStats().completeFrames - first,
      stats: { ...w.__gosx_scene3d_depthfx_api?.stats?.motionBlur },
      labels: Object.keys(w.capturedPasses || {}) };
  }, gpu);
  const result = evidence.motion;
  assert.ok(result.cameraFixed && result.frames >= 8 && result.stats.moverFrames > 0, JSON.stringify(result));
  for (const s of result.samples) {
    assert.ok(s.signed > 100 && s.invalid === 0, JSON.stringify(s));
  }
  if (gpu) assert.ok(result.labels.some((key: string) => key.includes("motion-gather")));
}

// Trusted pointer and keyboard events exercise the canvas, document listeners,
// the browser's own pointer lock, and the mounted engine's signal boundary.
async function flyAndGizmo(page: any) {
  await page.bringToFront();
  const before = await page.evaluate(() => (window as any).probe.h.getCamera());
  await page.mouse.move(92, 100);
  await page.mouse.down();
  await page.waitForFunction(() => document.pointerLockElement === document.querySelector("#scene canvas"));
  await page.mouse.move(146, 113, { steps: 5 });
  await page.keyboard.down("w");
  await page.waitForFunction((start: any) => {
    const c = (window as any).probe.h.getCamera();
    return Math.hypot(c.x - start.x, c.y - start.y, c.z - start.z) > 0.03;
  }, before);
  const after = await page.evaluate(() => (window as any).probe.h.getCamera());
  await page.keyboard.up("w");
  await page.mouse.up();
  await page.evaluate(() => document.exitPointerLock());
  await page.waitForFunction(() => !document.pointerLockElement);
  await page.evaluate((cam: any) => {
    const w = window as any;
    w.probe.h.setCamera(cam);
    w.__gosx_notify_shared_signal("$selected", JSON.stringify("target"));
    w.__gosx_notify_shared_signal("$gizmoMode", JSON.stringify("translate"));
  }, camera);
  await settle(page);
  await page.mouse.move(362, 180);
  await page.mouse.down();
  await page.mouse.move(393, 180, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => (window as any).probe.signals.$commit?.phase === "end");
  const commit = await page.evaluate(() => {
    const proof = (window as any).probe;
    return { end: proof.commits.filter((p: any) => p.phase === "end"), signal: proof.signals.$commit };
  });
  assert.equal(commit.end.length, 1);
  const move = commit.end[0];
  assert.equal(move.target, "target");
  assert.equal(move.mode, "translate");
  assert.equal(move.axis, "x");
  assert.ok(move.position.x > 0.3 && move.position.x < 1.0);
  assert.deepEqual(commit.signal, move);
  return { before, after, pointerLock: true, commit: move };
}

async function drag(page: any) {
  await page.mouse.move(320, 180);
  await page.mouse.down();
  await page.waitForFunction(() => {
    const s = (window as any).probe.signals;
    return s["$drag.active"] === true && s["$drag.targetIndex"] === 0;
  });
  await page.mouse.move(367, 203, { steps: 6 });
  await page.waitForFunction(() => {
    const s = (window as any).probe.signals;
    return Math.hypot(s["$drag.x"], s["$drag.y"]) > 0.001;
  });
  const moved = await page.evaluate(() => (window as any).probe.signals);
  await page.mouse.up();
  await page.waitForFunction(() => (window as any).probe.signals["$drag.active"] === false);
  return moved;
}

async function settle(page: any) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
}

async function sampleFrames(page: any, frames: number) {
  return page.evaluate(async (n: number) => {
    const h = (window as any).probe.h;
    // Sample the actual engine hook. A requestAnimationFrame loop outside
    // Scene3D would still report good timings if rendering stopped.
    return new Promise<any>((resolve, reject) => {
      const stamps: number[] = [];
      const warmup = 90;
      const cam = h.getCamera();
      let begin: any, ticks = 0;
      const timeout = setTimeout(() => { remove(); reject(new Error("Incomplete frame window")); }, 30000 + n * 150);
      const remove = h.setFrameHook((now: number, _dt: number, released: boolean) => {
        if (released) return;
        if (ticks === warmup) begin = h.getFrameStats();
        if (ticks >= warmup) stamps.push(now);
        if (stamps.length === n + 1) {
          clearTimeout(timeout);
          const end = h.getFrameStats();
          queueMicrotask(() => {
            remove();
            resolve({ intervals: stamps.slice(1).map((v, i) => v - stamps[i]!), end,
              completed: end.completeFrames - begin.completeFrames });
          });
          return 0;
        }
        ++ticks;
        h.setCamera({ ...cam, x: 0.2 * Math.sin(0.024 * ticks) });
        return 0;
      });
    });
  }, frames);
}

// Keep instrumentation out of frame budget measurements. Record the same
// camera sweep in a second window, with draw counters and a DevTools trace.
async function profileFrames(page: any, backend: string, out: string) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 250 });
    await page.evaluate(() => {
      const win = window as any, counts: any = win.drawCounters = {};
      function count(Type: any, names: string[]) {
        if (!Type) return;
        for (const name of names) {
          const fn = Type.prototype[name];
          if (!fn) continue;
          Type.prototype[name] = function(...args: any[]) {
            counts[name] = (counts[name] || 0) + 1;
            return fn.apply(this, args);
          };
        }
      }
      count(win.WebGL2RenderingContext, ["drawElements", "drawArrays", "drawElementsInstanced",
        "drawArraysInstanced", "bufferSubData", "bindVertexArray", "useProgram", "bindTexture"]);
      count(win.GPURenderPassEncoder, ["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect", "executeBundles", "setBindGroup"]);
      count(win.GPUQueue, ["writeBuffer", "submit"]);
    });
    await cdp.send("Profiler.start");
    const sample = await sampleFrames(page, 180);
    const { profile } = await cdp.send("Profiler.stop");
    fs.writeFileSync(path.join(out, backend + ".cpuprofile"), JSON.stringify(profile));
    return { completed: sample.completed, warmup: 90,
      calls: await page.evaluate(() => (window as any).drawCounters) };
  } finally {
    await cdp.detach();
  }
}

// Switching effect chains can schedule asynchronous pipeline compilation.
// A screenshot of the old swap chain is valid until the new frame submits.
async function presentChange<T>(page: any, change: () => Promise<T>) {
  const before = await page.evaluate(() => (window as any).probe.h.getFrameStats().completeFrames);
  const result = await change();
  await page.waitForFunction((start: number) => {
    const w = window as any, stats = w.probe.h.getFrameStats();
    const snapshot = w.__gosx_scene3d_debug.inspect("scene");
    return stats.completeFrames > start && !stats.pendingResources && !(snapshot.rendererDiagnostics?.pipelinePending > 0);
  }, before);
  await settle(page);
  return result;
}

async function probeBuffers(page: any, capture: () => Promise<Uint8Array>, evidence: any) {
  const select = page.getByLabel("Render buffer", { exact: true });
  const set = async (view: string) => {
    await presentChange(page, () => select.selectOption(view));
    return page.locator('[aria-label="Scene3D inspector"] [role="status"]').textContent();
  };
  const baseline = await capture();
  if (out) fs.writeFileSync(path.join(out, "webgpu-before-inspection.png"), baseline);
  const original = digest(baseline);
  const seen = new Set([original]);
  evidence.inspectorViews = {};
  for (const key of ["depth", "normal", "rough", "albedo"]) {
    assert.equal(await set(key), "", "Missing " + key);
    const hash = digest(await capture());
    assert.ok(!seen.has(hash), "Reused pixels for " + key);
    seen.add(hash);
    evidence.inspectorViews[key] = hash;
    if (out) await page.screenshot({ path: path.join(out, "webgpu-" + key + ".png") });
  }
  assert.match(await set("meshlets"), /unavailable/);
  const inactive = await capture();
  if (out) fs.writeFileSync(path.join(out, "webgpu-after-inspection.png"), inactive);
  assert.equal(digest(inactive), original, "An inactive pass left stale pixels");
  assert.equal(await set(""), "");
  assert.equal(digest(await capture()), original, "Final color changed after inspecting buffers");
}

function compareImages(page: any, x: string, y: string) {
  return page.evaluate(async (images: string[]) => {
    const read = async (url: string) => {
      const image = new Image();
      image.src = "data:image/png;base64," + url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const [on, off] = await Promise.all(images.map(read));
    let changed = 0, max = 0;
    for (let i = 0; i < on!.length; i += 4) {
      let error = 0;
      for (let c = 0; c < 3; ++c) error += Math.abs(on![i + c]! - off![i + c]!);
      if (error > 6) ++changed;
      max = Math.max(max, error);
    }
    return { changed, max, pixels: on!.length / 4 };
  }, [x, y]);
}

// The box is outside the center crop. The only part of its image that
// reaches the receiver is its shadow. Change only coverage between frames.
async function thinSurface(page: any, evidence: any) {
  async function read(name: string, data?: any) {
    if (data) await presentChange(page, () => page.evaluate(async (values: any) => {
      const w = window as any;
      await w.probe.h.applyCommands([{ kind: 2, objectId: "target", data: values }]);
      const obj = w.probe.mount.__gosxScene3DState.objects.get("target");
      if (obj.diffuseTransmission !== values.diffuseTransmission) throw new Error("Thin material was not updated");
    }, data));
    await settle(page);
    const png = await page.screenshot({ clip: { x: 264, y: 124, width: 112, height: 112 } });
    if (out) fs.writeFileSync(path.join(out, evidence.backend + "-thin-" + name + ".png"), png);
    return page.evaluate(async (data: string) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const c = document.createElement("canvas");
      c.width = image.width; c.height = image.height;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
      let r = 0, g = 0, b = 0, r2 = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; r2 += rgba[i] * rgba[i];
      }
      const n = c.width * c.height;
      return { r: r / n, g: g / n, b: b / n, deviation: Math.sqrt(Math.max(0, r2 / n - (r / n) ** 2)) };
    }, png.toString("base64"));
  }
  const white = { diffuseTransmission: 1, diffuseTransmissionColor: [1, 1, 1] };
  const off = await read("opaque");
  const red = await read("tint", { ...white, diffuseTransmissionColor: [1, 0, 0] });
  const black = await read("black", { ...white, diffuseTransmissionColor: [0, 0, 0] });
  const plain = await read("white", white);
  const factor = await read("factor", { ...white, diffuseTransmissionMap: "/relief.png?factor" });
  const mapped = await read("both", { ...white, diffuseTransmissionColorMap: "/relief.png?tint" });
  const cleared = await read("cleared", { diffuseTransmission: 0, diffuseTransmissionMap: "", diffuseTransmissionColorMap: "" });
  evidence.delta = { off, red, black, plain, factor, mapped, cleared };
  assert.ok(red.r > off.r + 35 && red.r > red.g + 35 && red.r > red.b + 35, "Backlighting must follow the tint");
  assert.ok(black.r < red.r - 35 && plain.g > red.g + 35, "Black and white tints must remain distinct");
  assert.ok(factor.deviation > 8 && factor.r < plain.r - 8, "Alpha texture must modulate backlighting");
  assert.ok(Math.abs(mapped.g - mapped.r) > 3 && mapped.b < factor.b - 5, "RGB tint texture must affect the scene");
  assert.ok(Math.abs(cleared.r - off.r) < 2 && Math.abs(cleared.g - off.g) < 2, "Thin uniforms must reset");
}

async function cutoutShadow(page: any, evidence: any) {
  const capture = async (name: string) => {
    if (out) await page.screenshot({ path: path.join(out, evidence.backend + "-" + evidence.mode + "-" + name + "-scene.png") });
    const png = await page.screenshot({ clip: { x: 286, y: 149, width: 68, height: 62 } });
    if (out) fs.writeFileSync(path.join(out, evidence.backend + "-" + evidence.mode + "-" + name + ".png"), png);
    return png.toString("base64");
  };
  const change = (alphaCutoff: number, castShadow = true) => presentChange(page, () => page.evaluate(async (data: any) => {
    const w = window as any;
    await w.probe.h.applyCommands([{ kind: 2, objectId: "sheet", data }]);
    const sheet = w.probe.mount.__gosxScene3DState.objects.get("sheet");
    if (sheet?.castShadow !== data.castShadow) throw new Error("Caster state did not update");
    return sheet.alphaCutoff;
  }, { alphaCutoff, castShadow }));
  await settle(page);
  assert.equal(await change(0.05), 0.05);
  const full = await capture("solid");
  assert.equal(await change(0.5), 0.5);
  const striped = await capture("stripe");
  assert.equal(await change(0.95), 0.95);
  const empty = await capture("open");
  await change(0.95, false);
  const clear = await compareImages(page, empty, await capture("disabled"));
  const cut = await compareImages(page, full, striped), remain = await compareImages(page, striped, empty);
  await change(0.05);
  const restored = await compareImages(page, full, await capture("restored"));
  evidence.delta = { cut, remain, clear, restored };
  assert.ok(cut.changed > cut.pixels * 0.15 && remain.changed > remain.pixels * 0.25, JSON.stringify(evidence.delta));
  assert.ok(clear.changed < 20, "An empty shadow map still darkened the wall");
  assert.ok(restored.changed < 20, "Static caster did not recover its original shadow");
}

// Keep geometry, direct lights and camera unchanged while evaluating only
// the contribution of the generated environment on the center of the box.
async function skyLighting(page: any, evidence: any) {
  const gpu = evidence.backend === "webgpu";
  const capture = async (name: string) => {
    const png = await page.screenshot({ clip: { x: 272, y: 132, width: 96, height: 96 } });
    if (out) fs.writeFileSync(path.join(out, evidence.backend + "-" + name + ".png"), png);
    return png.toString("base64");
  };
  const passes = () => page.evaluate(() => (window as any).capturedPasses?.["neural-ibl-irr-pass"] || 0);
  const set = (direction: any, url: string) => presentChange(page, () => page.evaluate(async ({ direction, url }: any) => {
    const sky = { mode: "physical", sunDirection: direction, turbidity: 4, neuralIBL: url };
    await (window as any).probe.h.applyCommands([{ kind: 13, data: { sky } }]);
  }, { direction, url }));
  if (gpu) await page.waitForFunction(() => (window as any).capturedPasses?.["neural-ibl-irr-pass"] > 0);
  await settle(page);
  const noon = await capture("sky-noon");
  const first = await passes();
  assert.equal(first, gpu ? 1 : 0);
  await page.evaluate(async () => {
    const h = (window as any).probe.h, cam = h.getCamera();
    for (let i = 0; i < 6; ++i) {
      h.setCamera({ ...cam, x: (i % 2) * 0.01 });
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }
    h.setCamera(cam);
  });
  await settle(page);
  assert.equal(await passes(), first, "Camera motion rebaked sky lighting");
  const sunset = { x: 1, y: 0.025, z: 0 };
  await set(sunset, skyURL);
  const evening = await capture("sky-evening");
  const second = await passes();
  assert.equal(second, gpu ? 2 : 0);
  await set(sunset, "");
  const off = await capture("sky-off");
  const sun = await compareImages(page, noon, evening);
  const indirect = await compareImages(page, evening, off);
  evidence.delta = { sun, indirect, bakes: second, loads: evidence.skyRequests || 0 };
  if (gpu) {
    assert.equal(evidence.skyRequests, 1);
    assert.ok(sun.changed > 200 && indirect.changed > 200, JSON.stringify(evidence.delta));
  } else {
    assert.equal(evidence.skyRequests || 0, 0);
    assert.equal(indirect.changed, 0, "WebGL2 should preserve its analytic sky");
  }
}

const bare = new Map<string, string>();
async function surface(page: any, evidence: any, backend: string) {
  // Exclude the inspector itself from pixel comparisons.
  const capture = () => page.screenshot({ clip: { x: 192 * scale, y: 82 * scale, width: 128 * scale, height: 196 * scale } });
  const control = page.getByLabel("Parallax", { exact: true });
  await control.waitFor({ state: "attached" });
  await page.waitForFunction(() => {
    const el = document.querySelector('[aria-label="Parallax"]') as HTMLInputElement;
    return el && !el.disabled && Number(el.value) > 0;
  });
  await settle(page);
  // Measure only the material. Temporal history, motion blur and edge
  // blending can mask a real change or produce a delta for a flat surface.
  const switchEffects = (enabled: boolean) => presentChange<number>(page, () => page.evaluate((on: boolean) => {
    const boxes = document.querySelectorAll<HTMLInputElement>('[aria-label="Scene3D inspector"] input[type="checkbox"]');
    for (const box of boxes) if (box.checked !== on) box.click();
    return boxes.length;
  }, enabled));
  if (passes) {
    evidence.inspectedEffects = await switchEffects(false);
    assert.ok(evidence.inspectedEffects > 0);
    // A static surface can still present the last filtered frame as the
    // effects switch off. Render the unfiltered view from the same pose.
    const cam = await page.evaluate(() => (window as any).probe.h.getCamera());
    const move = (x: number) => presentChange(page, () => page.evaluate((camera: any) =>
      (window as any).probe.h.setCamera(camera), { ...cam, x }));
    await move(cam.x + 0.01);
    await move(cam.x);
  }
  if (passes && backend === "webgpu") {
    // Leave the live panel's backdrop blur, scroll bar and shadow outside the proof.
    const clean = () => page.screenshot({ clip: { x: 128 * scale, y: 72 * scale, width: 160 * scale, height: 216 * scale } });
    await probeBuffers(page, clean, evidence);
  }
  if (evidence.mode === "surface") {
    evidence.lightModel = await page.evaluate(() => (window as any).probe.mount.__gosxScene3DState.environment.lightModel);
    assert.equal(evidence.lightModel, "physical");
  }
  const a = await capture();
  if (out) await page.screenshot({ path: path.join(out, backend + "-inspector.png") });
  await presentChange(page, () => control.evaluate((el: HTMLInputElement) => {
    el.value = "0";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }));
  assert.equal(await page.evaluate(() => (window as any).probe.mount.__gosxScene3DState.objects.get("target")?.parallaxScale), 0);
  const b = await capture();
  const diff = (x: string, y: string) => compareImages(page, x, y);
  const image = a.toString("base64");
  const delta = await diff(image, b.toString("base64"));
  if (optics && backend === "webgpu") {
    evidence.textureLimit = await page.evaluate(() => (window as any).sampledLimit);
    assert.equal(evidence.textureLimit, 16);
  }
  if (optics && evidence.mode === "bare") bare.set(backend, image);
  if (optics && evidence.mode === "coated") {
    const maps = evidence.opticalMaps = await diff(image, bare.get(backend)!);
    assert.ok(maps.changed > maps.pixels * 0.02, "Optical maps did not change lighting on " + backend);
    console.log("optical maps", backend, JSON.stringify(maps));
    bare.set(backend + "-coated", image);
  }
  if (optics && evidence.mode === "detailed") {
    assert.ok(evidence.specularTexture && evidence.detailTexture, "Missing detail or specular map");
    const detail = evidence.detail = await diff(image, bare.get(backend + "-coated")!);
    assert.ok(detail.changed > detail.pixels * 0.02, "Detail did not change lighting on " + backend);
    console.log("detail texture", backend, JSON.stringify(detail));
    bare.set(backend + "-detailed", image);
  }
  if (optics && evidence.mode === "no-intensity") {
    assert.ok(!evidence.specularTexture && evidence.detailTexture);
    const intensity = evidence.intensity = await diff(image, bare.get(backend + "-detailed")!);
    assert.ok(intensity.changed > intensity.pixels * 0.005, "Specular map did not change highlights on " + backend);
    console.log("specular intensity", backend, JSON.stringify(intensity));
  }
  evidence.delta = delta;
  if (out) {
    const stem = optics ? backend + "-" + evidence.mode : backend;
    fs.writeFileSync(path.join(out, stem + "-relief.png"), a);
    fs.writeFileSync(path.join(out, stem + "-flat.png"), b);
  }
  assert.ok(evidence.relief && delta.changed > delta.pixels * 0.02, "Height change did not move the surface");
  if (backend === "webgpu") assert.ok(evidence.neuralBRDF, "No trained BRDF requested");
  await presentChange(page, () => control.evaluate((el: HTMLInputElement) => {
    el.value = "0.07";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }));
  // Compare with the same panel open so its shadow cannot affect the crop.
  if (evidence.mode === "surface") {
    const restored = await diff(image, (await capture()).toString("base64"));
    evidence.restored = restored;
    assert.equal(restored.changed, 0, "Restoring parallax must reproduce the original surface");
  }
  await control.evaluate((el: HTMLInputElement) => {
    const top = el.closest('[aria-label="Scene3D inspector"]')?.querySelector("details");
    if (top) top.open = false;
  });
  if (passes) assert.equal(await switchEffects(true), evidence.inspectedEffects);
  if (passes && backend === "webgpu") {
    // Static scenes do not continuously render. Advance a real camera
    // through enough frames to build temporal history and motion vectors.
    evidence.passes = await page.evaluate(async () => {
      const w = window as any, h = w.probe.h, cam = h.getCamera();
      for (let i = 1; i <= 12; ++i) {
        h.setCamera({ ...cam, x: 0.008 * i });
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      }
      h.setCamera(cam);
      return w.capturedPasses;
    });
    // Exercise the inspector by isolating motion blur, one drawn frame for
    // each step of the camera.
    evidence.isolated = await page.evaluate(async () => {
      const w = window as any, h = w.probe.h, cam = h.getCamera();
      const options = [...document.querySelectorAll<HTMLInputElement>('[aria-label="Scene3D inspector"] input[type="checkbox"]')];
      const names = options.map(box => box.parentElement?.textContent || "");
      const others = options.filter((box, i) => box.checked && !names[i]?.includes("motionBlur"));
      for (const box of others) box.click();
      for (let i = 0; i < 10; ++i) {
        const drawn = h.getFrameStats().completeFrames, limit = Date.now() + 4000;
        w.stepClock(i ? 100 : Infinity);
        h.setCamera({ ...cam, x: -0.01 * i });
        do await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        while (h.getFrameStats().completeFrames === drawn && Date.now() < limit);
      }
      w.stepClock();
      const result = { names, labels: Object.keys(w.capturedPasses),
        stats: { ...w.__gosx_scene3d_depthfx_api?.stats?.motionBlur } };
      for (const box of others) box.click();
      h.setCamera(cam);
      return result;
    });
    await settle(page);
    evidence.passes = await page.evaluate(() => (window as any).capturedPasses);
    const labels = Object.keys(evidence.passes);
    console.log("Recorded passes", labels.join(", "));
    for (const wanted of ["taa-resolve", "gtao-denoise", "ssr-resolve", "volumetrics-composite", "motion-gather", "smaa-blend"]) {
      assert.ok(labels.some(key => key.includes(wanted)), "No WebGPU " + wanted + " pass reached the command encoder");
    }
  }
  if (software || optics) return;
  const data = await sampleFrames(page, frames);
  const times = framePercentiles(data.intervals);
  evidence.timing = { frames, completed: data.completed, ...times, stats: data.end,
    p95Budget: budget("scene_p95"), p99Budget: budget("scene_p99") };
  if (out) fs.writeFileSync(path.join(out, backend + "-intervals.json"), JSON.stringify(data.intervals));
  assert.equal(data.completed, frames, "Only complete submitted frames qualify");
  assert.equal(data.end.failedResources, 0);
  assert.equal(data.end.pendingResources, 0);
  evidence.pixels = await page.locator("#scene canvas").first().evaluate((el: HTMLCanvasElement) => [el.width, el.height]);
  const { width, height } = size("surface");
  assert.deepEqual(evidence.pixels, [width, height], "Physical drawing buffer dimensions changed");
  if (out) {
    // Capture the overlay after query results have reached the frame meter.
    await page.locator('[aria-label="Scene3D inspector"] details').first().evaluate((el: HTMLDetailsElement) => { el.open = true; });
    const chart = page.getByLabel("Measured GPU pass times");
    if (data.end.gpuSamples) await page.waitForFunction(() => {
      const text = document.querySelector('[aria-label="Measured GPU pass times"]')?.textContent;
      return text && /ms/.test(text);
    });
    evidence.passTimings = await chart.textContent();
    await page.screenshot({ path: path.join(out, backend + "-inspector.png") });
  }
  if (profile && out) evidence.profile = await profileFrames(page, backend, out);
  assert.ok(times.p95 <= budget("scene_p95") && times.p99 <= budget("scene_p99"),
    "Scene frame budget exceeded " + JSON.stringify(evidence.timing));
}

const importsOnly = process.argv.includes("--glb-only");
assert.ok(!importsOnly || (!release && !passes && !profile));
const modes: Mode[] = thin ? ["thin"] : cutouts ? ["sun-mask", "spot-mask"] : solar ? ["sky"] : optics ? ["bare", "coated", "detailed", "no-intensity", "sh"] : passes ? ["surface"] : importsOnly ? ["textured", "cubic"] :
  (release || software) ? ["fly", "drag", "textured", "cubic", "surface"] : ["fly", "drag", "surface"];

// Build before starting any browser timeout.
builtFile("bootstrap.js");
const browser = await openSceneBrowser();
const report: any = { revision, dirty, release: release || null, lock: digest(lock), software,
  browser: browser.version(), viewport: [size("surface").width, size("surface").height],
  cutouts, thin, surfaceObjects: cutouts ? 2 : movers || solar || thin ? 1 : 49 + extra, passes, movers, solar, cases: [] };
try {
  for (const gpu of [true, false]) {
    const backend = gpu ? "webgpu" : "webgl";
    for (const mode of gpu && optics ? [...modes, "area" as const] : modes) {
      const context = await browser.newContext({ viewport: size(mode), deviceScaleFactor: 1 });
      const page = await context.newPage();
      page.setDefaultTimeout(software || extra ? 30000 : 12000);
      const evidence: any = { backend, mode, scripts: {}, unpinned: [], errors: [], warnings: [] };
      report.cases.push(evidence);
      page.on("pageerror", (e: any) => evidence.errors.push(String(e).slice(0, 1000)));
      page.on("console", (m: any) => {
        const text = m.text().slice(0, 1400);
        if (m.type() === "error" || /validation error|invalid bind group|invalid shader|uncaptured|device lost|neural (?:BRDF|sky) unavailable/i.test(text))
          evidence.errors.push(text);
        else if (m.type() === "warning" && evidence.warnings.length < 20) evidence.warnings.push(text);
      });
      try {
        await loadRoute(page, gpu, mode, evidence);
        if (mode === "fly") evidence.input = await flyAndGizmo(page);
        if (mode === "drag") evidence.input = await drag(page);
        if (mode === "area") await checkAreaLight(page, evidence, out, presentChange);
        else if (mode === "sh") await checkProbeLight(page, evidence, out, presentChange);
        else if (thin) await thinSurface(page, evidence);
        else if (cutouts) await cutoutShadow(page, evidence);
        else if (solar) await skyLighting(page, evidence);
        else if (movers) await movingObject(page, gpu, evidence);
        else if (mode === "surface" || optics) await surface(page, evidence, backend);
        if (mode === "textured" || mode === "cubic") await checkPresentedModel(page, evidence, out);
        if (release || !dirty) assert.deepEqual(evidence.unpinned, [], "Unpinned JS assets");
        assert.deepEqual(evidence.errors, []);
        await page.evaluate(() => (window as any).probe.h.dispose());
        assert.equal(await page.locator('#scene canvas, [aria-label="Scene3D inspector"]').count(), 0);
        evidence.ok = true;
        console.log(backend, mode, JSON.stringify(evidence.timing || evidence.motion || evidence.delta || evidence.input || evidence.colors || evidence.poses));
      } catch (e) {
        evidence.failure = String(e);
        evidence.debug = await page.evaluate(() => {
          const w = window as any;
          const debug = w.__gosx_scene3d_debug?.inspect("scene");
          const node = document.getElementById("scene");
          return { mount: node?.outerHTML.slice(0, 1200), signals: w.probe?.watched?.slice(-16), commits: w.probe?.commits,
            hit: document.elementFromPoint(320, 180)?.tagName, cursor: node?.querySelector("canvas")?.style.cursor,
            batch: typeof w.__gosx_set_input_batch,
            camera: debug?.camera, renderer: debug?.renderer, diagnostics: debug?.diagnostics, stats: w.probe?.h.getFrameStats() };
        }).catch(() => null);
        console.error(backend, mode, JSON.stringify(evidence).slice(-4800));
        if (out) await page.screenshot({ path: path.join(out, backend + "-" + mode + "-failure.png") }).catch(() => {});
      } finally { await context.close(); }
    }
  }
  assert.ok(report.cases.every((c: any) => c.ok), "One or more Scene3D browser cases failed");
  if (release && out) report.artifacts = sceneFrameArtifacts(out);
  report.ok = true;
} finally {
  if (out) fs.writeFileSync(path.join(out, "scene3d-browser-proof.json"), JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}

if (release && out) verifySceneFrameEvidence(out);
