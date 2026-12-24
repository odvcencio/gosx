import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";

// A device that accepts every call and keeps the uniforms of global illumination.
function openGI(): { share(light: number): number } {
  let params = new Float32Array();
  const accept: any = new Proxy(() => {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : accept),
    apply: () => accept,
  });
  const named = (desc: { label?: string }) => ({ label: desc.label ?? "", createView: () => accept, destroy() {} });
  const device = new Proxy({
    limits: { maxStorageBuffersPerShaderStage: 16, maxTextureDimension2D: 8192, maxComputeInvocationsPerWorkgroup: 256 },
    createBuffer: named,
    createTexture: named,
    queue: {
      submit() {},
      writeBuffer(buffer: { label: string }, _offset: number, data: unknown) {
        if (buffer.label.endsWith("gi-params")) params = new Float32Array(data as ArrayBuffer).slice();
      },
    },
  } as Record<PropertyKey, unknown>, { get: (known, key) => (key in known ? known[key] : accept) });

  const page: Record<string, any> = vm.createContext({
    console,
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, MAP_READ: 4, STORAGE: 16, COPY_SRC: 32, INDIRECT: 64 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, COPY_SRC: 0x1, TEXTURE_BINDING: 0x4, COPY_DST: 0x2, STORAGE_BINDING: 0x8 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  page.window = page;
  for (const file of ["bvh-refit.ts", "gpu-bvh-wgpu.ts", "gi-wgpu.ts"]) {
    const source = fs.readFileSync(new URL(`../runtime/scene3d/${file}`, import.meta.url), "utf8");
    vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, page, { filename: file });
  }
  return {
    // Draws a frame under a lamp of this strength and returns the usual share of
    // the new light.
    share(light) {
      const drawn = page.__gosx_scene3d_gi_wgpu_api.renderGIFrame({
        device, width: 32, height: 24, gi: { enabled: true, mode: "ddgi" },
        bundle: { materials: [{ color: [1, 1, 1] }], triangles: [{ v0: [0, 0, 0], v1: [1, 0, 0], v2: [0, 1, 0], materialIndex: 0 }] },
        lights: [{ kind: "point", position: [0, 2, 0], range: 9, intensity: light }],
      });
      assert.equal(drawn.rendered, true, drawn.reason);
      return params[24]!;
    },
  };
}

test("every update of the bounced light counts alike while the scene stands still", () => {
  const gi = openGI();
  const first = gi.share(1);
  assert.ok(first > 0.07, `the first frame takes ${first} of the new light, want 0.08`);

  const still = Array.from({ length: 200 }, () => gi.share(1));
  assert.ok(still.every((share, i) => share > 0 && share <= (still[i - 1] ?? first)), still.join());
  assert.ok(Math.abs(still[49]! - 1 / 50) < 1e-6, `after 50 still frames each counts ${still[49]}, want 1/50`);
  assert.equal(still[199], still[150], "the share stops falling when the picture has settled");

  assert.equal(gi.share(2), first, "a lamp that changes starts over");
});
