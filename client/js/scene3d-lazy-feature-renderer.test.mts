// Runs each optional WebGPU feature inside the full renderer. The feature's own
// tests hand it dummy textures, so they cannot see a fault in the textures and
// pipelines it shares with the renderer: any such fault makes the renderer give
// up WebGPU for WebGL2. checkGPUBindings, in the harness, adds the bindings that
// a real device would reject.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { createBoardWebGPUHarness, bundleMeshScene, bundleBoxes, flushAsyncWork } = createRequire(import.meta.url)("./runtime-test-harness.ts");

const areaLight = { kind: "area", position: { x: 1, y: 2, z: 2 }, width: 1, height: 1, color: "#ffffff", intensity: 2 };
const particles = { enabled: true, maxParticles: 512, emitCount: 48 };
const features: { name: string; chunks: string[]; environment: Record<string, unknown>; passes: string[] }[] = [
  { name: "global illumination", chunks: ["gpu-bvh", "gi"], environment: { gi: true }, passes: ["gosx-gi-gi-composite-hdr"] },
  { name: "path tracer", chunks: ["gpu-bvh", "pathtracer"], environment: { pathTracer: true }, passes: ["gosx-pt-pt-raygen", "gosx-pt-pt-accumulate"] },
  { name: "subsurface scattering", chunks: ["hair-sss"], environment: { hairSSS: true }, passes: ["gosx-hair-sss-sss-horiz", "gosx-hair-sss-sss-vert"] },
  { name: "area lights", chunks: ["hair-sss"], environment: { areaLights: [areaLight] }, passes: ["gosx-hair-sss-ltc-area-lights"] },
  { name: "particles", chunks: ["elio-vfx"], environment: { elioVFX: particles }, passes: ["gosx-elio-vfx-sim-compact", "gosx-elio-vfx-render-pass"] },
  { name: "global illumination with subsurface and particles", chunks: ["gpu-bvh", "gi", "hair-sss", "elio-vfx"], environment: { gi: true, hairSSS: true, elioVFX: particles },
    passes: ["gosx-hair-sss-sss-vert", "gosx-gi-gi-composite-hdr", "gosx-elio-vfx-render-pass"] },
  { name: "temporal upscaling", chunks: ["taau"], environment: { taau: { enabled: true, renderScale: 0.67 } }, passes: ["gosx-taau-accumulate", "gosx-taau-rcas"] },
  { name: "visibility buffer", chunks: ["visbuffer"], environment: { visBuffer: true }, passes: ["gosx-visbuffer-raster-early", "gosx-visbuffer-deferred-pbr"] },
  { name: "virtual shadow maps", chunks: ["vsm"], environment: { vsm: true }, passes: ["gosx-vsm-dirty-pages-raster"] },
];

for (const { name, chunks, environment, passes } of features) test(`${name} renders through the WebGPU renderer`, async () => {
  const h = await createBoardWebGPUHarness({ rendererLeaves: [...chunks, "webgpu-post"] });
  try {
    const scene = bundleMeshScene(h.env.context.__gosx_scene3d_api, bundleBoxes(4, 1));
    scene.lights = [{ kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 1, castShadow: true, color: "#ffffff" }];
    scene.environment = environment;
    let result: string | undefined = "";
    for (let frame = 0; frame < 6; frame++) {
      result = h.renderer.render(scene, { width: 64, height: 64 }, { nowMS: frame * 16, active: true });
      await flushAsyncWork();
    }
    assert.equal(result, "submitted", h.mount.getAttribute("data-gosx-scene3d-webgpu-pipeline-failed") || "");
    const labels = new Set([...h.fake.state.computePasses, ...h.fake.state.renderPasses].map((pass) => pass.descriptor?.label));
    for (const pass of passes) assert.ok(labels.has(pass), `${pass} is missing from: ${[...labels].join(" ")}`);
  } finally {
    h.renderer.dispose();
  }
});
