// The native renderer runs the shaders of the browser's spectral ocean. render/bundle/oceanfft holds
// them as files, because Go cannot call the TypeScript that builds the surface shader.
//
// After a change to the ocean shaders, write the files again with
//   GOSX_WRITE_NATIVE_OCEAN=1 node --test client/js/scene3d-native-ocean-shaders.test.mts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import rendererSourceSet from "./scene3d-renderer-source-set.ts";
import { transpileScene3DSource } from "./scene3d-test-source.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scene3d = path.join(root, "client/runtime/scene3d");
const native = path.join(root, "render/bundle/oceanfft");

function shaders(): Record<string, string> {
  const window: Record<string, any> = {};
  const context = vm.createContext({ window });
  for (const name of ["ocean-fft-kernels.ts", "ocean-fft-surface.ts"]) {
    const file = path.join(scene3d, name);
    vm.runInContext(transpileScene3DSource(file, fs.readFileSync(file, "utf8")), context, { filename: file });
  }
  const page = rendererSourceSet.readSceneRendererBackendSrc("webgpu");
  const constant = (name: string): string => {
    const literal = new RegExp(`^const ${name} = (\\[[\\s\\S]*?^\\]\\.join\\("\\\\n"\\));$`, "m").exec(page);
    assert.ok(literal, `the WebGPU renderer has no ${name}`);
    return vm.runInNewContext(literal[1]);
  };
  const kernels = window.__gosx_scene3d_elio_ocean.kernels;
  return {
    "spectrum.wgsl": kernels.oceanSpectrum.wgsl,
    "evolve.wgsl": kernels.oceanEvolve.wgsl,
    "fft64.wgsl": kernels.fftCompute64.wgsl,
    "fft256.wgsl": kernels.fftCompute256.wgsl,
    "assemble.wgsl": kernels.oceanAssemble.wgsl,
    "mip.wgsl": kernels.oceanMip.wgsl,
    "foam.wgsl": kernels.oceanFoam.wgsl,
    "surface.wgsl": window.__gosx_scene3d_ocean_fft_surface.wgsl(constant("WGSL_SCENE_OCEAN"), 1),
    "reflect.wgsl": constant("WGSL_SCENE_OCEAN_REFLECT"),
  };
}

test("the native renderer has the browser's spectral ocean shaders", () => {
  const want = shaders();
  if (process.env.GOSX_WRITE_NATIVE_OCEAN) {
    fs.mkdirSync(native, { recursive: true });
    for (const [name, text] of Object.entries(want)) fs.writeFileSync(path.join(native, name), text);
  }
  assert.deepEqual(fs.readdirSync(native).sort(), Object.keys(want).sort());
  for (const [name, text] of Object.entries(want)) {
    assert.equal(fs.readFileSync(path.join(native, name), "utf8"), text, `render/bundle/oceanfft/${name} is old; the top of this test says how to write it again`);
  }
});
