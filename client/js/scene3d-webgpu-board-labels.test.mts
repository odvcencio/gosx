import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const source = ["webgpu-mesh-buffers.ts", "webgpu-draw-primitives.ts"].map(file => fs.readFileSync(new URL("../runtime/scene3d/" + file, import.meta.url), "utf8")).join("");
const planner = fs.readFileSync(new URL("./bootstrap-src/15b-scene-planner.ts", import.meta.url), "utf8");
function body(name: any) {
  const text = name.startsWith("sceneCached") ? planner : source;
  const start = text.indexOf("  function " + name + "(");
  assert.notEqual(start, -1, name);
  return text.slice(start, text.indexOf("\n  }", start) + 4);
}

test("board labels bound GPU buffers by concurrent draws across fonts and rewritten IDs", () => {
  const context = {
    GPUBufferUsage: { UNIFORM: 1, VERTEX: 2, COPY_DST: 4 },
    boardTextMaterial: { customUniforms: {} },
    getSelenaPipeline: () => ({ pipeline: {} }),
    ensureBoardGlyphAtlas: () => ({ ascent: 7, descent: 3, glyphs: { x: { w: 5, advance: 4, u0: 0, v0: 0, u1: 1, v1: 1 } } }),
    sceneColorRGBA: () => [1, 1, 1],
    sceneSelenaUniformData: () => new Float32Array(4),
    wgpuRequirePipeline: (x: any) => x,
    wgpuAlignUp: (n: any) => n,
    wgpuCreateBuffer: (_device: any, _usage: any, size: any): { size: any; destroyed?: boolean; destroy(): void } => ({ size, destroy() { (this as any).destroyed = true; } }),
    wgpuTrackedBufferSize: (buffer: any) => buffer.size,
  };
  const code = ["wgpuCreateTrackedBuffer", "wgpuCachedTrackedBuffer", "drawBoardLabels"].map(body).join("\n");
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  const state = { boardTextOwners: new Map(), meshState: { pointsEntryGPUBuffers: new Set() }, gpuRes: {}, selenaState: {} };
  const device = { createBindGroup(x: any) { return x; }, queue: { writeBuffer(b: any, _: any, data: any) { assert.ok(!b.destroyed); b.data = data.slice(); } } };
  const drawn: any[] = [];
  const pass: { positions?: any; setPipeline(): void; setBindGroup(): void; setVertexBuffer(slot: any, b: any): void; draw(count: any): void } = {
    setPipeline() {}, setBindGroup() {},
    setVertexBuffer(slot: any, b: any) { if (!slot) this.positions = b; },
    draw(count: any) { drawn.push({ positions: this.positions, count }); },
  };
  for (let frame = 0; frame < 100; frame++) {
    if (frame === 25) {
      // Start with the standalone fallback, then exercise the real planner cache.
      const cached = ["sceneCachedBuffer", "sceneCachedSlotBuffer", "wgpuUploadTrackedBuffer"].map(body).join("\n");
      vm.runInNewContext(ts.transpileModule(cached, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
    }
    if (frame === 50) {
      // Simulate device recovery. Owners must replace buffers from the lost device.
      for (const buffer of state.meshState.pointsEntryGPUBuffers) (buffer as any).destroy();
      state.meshState.pointsEntryGPUBuffers = new Set();
    }
    const labels = Array.from({ length: 16 }, (_: any, i) => ({
      id: String(frame * 16 + (i >> 1)), font: i % 2 ? "12px serif" : "15px serif",
      text: i === 0 && frame % 2 ? "xxx" : "x", position: { x: i + frame * 100 },
    }));
    if (frame % 2) labels.reverse();
    drawn.length = 0;
    (context as any).drawBoardLabels(state, device, pass, { labels }, "alpha", false);
    assert.equal(drawn.length, 16);
    assert.equal(new Set(drawn.map(d => d.positions)).size, 16);
    assert.equal(state.boardTextOwners.size, 16);
    assert.equal(state.meshState.pointsEntryGPUBuffers.size, 48);
    const byX = new Map(drawn.map(d => [d.positions.data[0], d.count]));
    for (const label of labels) assert.equal(byX.get(label.position.x), 6 * label.text.length);
  }
});
