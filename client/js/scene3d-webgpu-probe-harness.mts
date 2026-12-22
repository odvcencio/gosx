// A WebGPU board harness whose device the binding check wraps, with optional
// probes spliced into named renderer functions.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
export const harness = require("./runtime-test-harness.ts");

// Each chunk a probe can sit in. A probed chunk is run again, patched.
const CHUNKS = ["scene3d-compute", "scene3d-webgpu"];

export async function boot(options: { probes?: Record<string, (...args: any[]) => any>; configureDevice?: (device: any) => void; fakeDeviceOptions?: any } = {}) {
  const h = await harness.createBoardWebGPUHarness({
    fresh: true,
    fakeDeviceOptions: options.fakeDeviceOptions,
    configureDevice(device: any) {
      options.configureDevice?.(device);
      checkGPUBindings(device);
    },
  });
  h.canvas.width = 64;
  h.canvas.height = 64;
  const probes = Object.entries(options.probes || {});
  if (probes.length) {
    const sources = CHUNKS.map((chunk) => ({ chunk, source: harness.freshFeatureBundleSource(chunk), probed: chunk === "scene3d-webgpu" }));
    for (const [name, probe] of probes) {
      const head = `function ${name}(`;
      const target = sources.find((entry) => entry.source.includes(head));
      if (!target) throw new Error(`renderer function ${name} must exist`);
      // The probe runs first and the real function follows under its own name.
      target.source = target.source.replace(head, `function ${name}(...args) { globalThis.__probe_${name}(...args); return __real_${name}(...args); }\nfunction __real_${name}(`);
      target.probed = true;
      h.env.context[`__probe_${name}`] = probe;
    }
    h.renderer.dispose();
    for (const { chunk, source, probed } of sources) if (probed) harness.runScript(source, h.env.context, `bootstrap-feature-${chunk}.js`);
    h.renderer = h.env.context.__gosx_scene3d_webgpu_api.createRenderer(h.canvas, {});
    assert.ok(h.renderer, "patched renderer");
  }
  return h;
}

export async function frame(h: any, bundle: any, meta: any = {}) {
  const result = h.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: h.fake.state.submitCount * 16, active: true, ...meta });
  await harness.flushAsyncWork();
  return result;
}

export async function submit(h: any, bundle: any, meta: any = {}) {
  for (let i = 0; i < 12; i++) if (await frame(h, bundle, meta) === "submitted") return;
  assert.fail("no frame was submitted: " + JSON.stringify(h.renderer.diagnostics().pipelineFailures));
}
