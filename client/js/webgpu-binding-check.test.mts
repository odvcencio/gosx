import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { checkGPUBindings, usedBindings } from "./webgpu-binding-check.mts";

const shader = `
struct Params { tint: vec4f };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var source: texture_2d<f32>; // @group(0) @binding(9) var commented: sampler;
@binding(2)@group(0)var<storage,read_write>result:array<vec4f>;
@group(1) @binding(4) var unusedTexture: texture_2d<f32>;
fn halved(p: vec2i) -> vec4f { return textureLoad(source, p, 0) * 0.5; }
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) { result[id.x] = halved(vec2i(id.xy)) * params.tint; }
@compute @workgroup_size(1)
fn clear() { result[0] = vec4f(0.0); }
`;

function fakeDevice(problems: string[]): any {
  return checkGPUBindings({
    createShaderModule: (desc: unknown) => ({ desc }),
    createTexture: (desc: unknown) => ({ desc, createView: () => ({}) }),
    createBindGroupLayout: (desc: unknown) => ({ desc }),
    createPipelineLayout: (desc: unknown) => ({ desc }),
    createComputePipeline: (desc: unknown) => ({ desc, getBindGroupLayout: (index: number) => ({ index }) }),
    createComputePipelineAsync: (desc: unknown) => Promise.resolve({ desc }),
    createBindGroup: (desc: unknown) => ({ desc }),
  }, (problem: string) => { problems.push(problem); });
}

const entries = (...bindings: number[]): { binding: number }[] => bindings.map((binding) => ({ binding }));

test("usedBindings follows calls and ignores comments and unused resources", () => {
  assert.deepEqual([...usedBindings(shader, "compute", "main")?.keys() ?? []].sort(), ["0:0", "0:1", "0:2"]);
  assert.deepEqual([...usedBindings(shader, "compute", "clear")?.keys() ?? []], ["0:2"]);
  assert.deepEqual([...usedBindings(shader, "compute")?.keys() ?? []].sort(), ["0:0", "0:1", "0:2"], "the first entry point of the stage");
  assert.equal(usedBindings(shader, "compute", "halved"), null, "a function without the stage attribute is not an entry point");
});

test("a pipeline layout must hold every binding its entry point uses", async () => {
  const problems: string[] = [], device = fakeDevice(problems);
  const module = device.createShaderModule({ code: shader });
  const layoutOf = (...bindings: number[]): unknown => device.createPipelineLayout({ bindGroupLayouts: [device.createBindGroupLayout({ entries: entries(...bindings) })] });
  device.createComputePipeline({ label: "wide", layout: layoutOf(0, 1, 2, 7), compute: { module, entryPoint: "main" } });
  assert.deepEqual(problems, [], "a layout may hold more than one shader needs");
  device.createComputePipeline({ label: "short", layout: layoutOf(0, 2), compute: { module, entryPoint: "main" } });
  await device.createComputePipelineAsync({ label: "async", layout: layoutOf(0, 2), compute: { module, entryPoint: "main" } });
  assert.deepEqual(problems.splice(0), ["short", "async"].map((label) => `pipeline "${label}": the layout lacks @group(0) @binding(1), which main uses`));
  device.createComputePipeline({ label: "renamed", layout: layoutOf(0), compute: { module, entryPoint: "mian" } });
  device.createComputePipeline({ label: "stub", layout: layoutOf(0), compute: { module: device.createShaderModule({ code: "stub" }), entryPoint: "main" } });
  assert.deepEqual(problems, ['pipeline "renamed": the shader has no @compute function mian']);
});

test("bind group entries must equal their layout, explicit or automatic", () => {
  const problems: string[] = [], device = fakeDevice(problems);
  const layout = device.createBindGroupLayout({ entries: entries(0, 1) });
  device.createBindGroup({ label: "exact", layout, entries: entries(1, 0) });
  assert.deepEqual(problems, []);
  device.createBindGroup({ label: "extra", layout, entries: entries(0, 1, 2) });
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module: device.createShaderModule({ code: shader }), entryPoint: "clear" } });
  device.createBindGroup({ label: "auto", layout: pipeline.getBindGroupLayout(0), entries: entries(0, 2) });
  assert.deepEqual(problems, ['bind group "extra": entries [0,1,2] do not match the layout [0,1]', 'bind group "auto": entries [0,2] do not match the layout [2]']);
});

test("a bound texture must allow the binding, and one bind group must not read and write it", () => {
  const problems: string[] = [], device = fakeDevice(problems);
  const view = (usage: number): unknown => device.createTexture({ usage }).createView();
  const layout = device.createBindGroupLayout({ label: "blur", entries: [{ binding: 0, texture: {} }, { binding: 1, storageTexture: {} }] });
  const bind = (source: unknown, target: unknown): void => { device.createBindGroup({ layout, entries: [{ binding: 0, resource: source }, { binding: 1, resource: target }] }); };
  bind(view(0x4), view(0x8));
  assert.deepEqual(problems, []);
  bind(view(0x4), view(0x4 | 0x10));
  assert.deepEqual(problems.splice(0), ['bind group "blur": the texture at @binding(1) was created without STORAGE_BINDING usage']);
  const both = view(0x4 | 0x8);
  bind(both, both);
  assert.deepEqual(problems.splice(0), ['bind group "blur": the texture at @binding(0) is also written']);
  const code = "@group(0) @binding(0) var a: texture_2d<f32>; @group(0) @binding(1) var b: texture_storage_2d<rgba16float, write>; @compute @workgroup_size(1) fn main() { textureStore(b, vec2i(0), textureLoad(a, vec2i(0), 0)); }";
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module: device.createShaderModule({ code }) } });
  device.createBindGroup({ label: "auto", layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: both }, { binding: 1, resource: both }] });
  assert.deepEqual(problems, ['bind group "auto": the texture at @binding(0) is also written'], "an automatic layout takes the kinds from the shader");
});

test("every fake GPU device in these tests goes through checkGPUBindings", () => {
  const unchecked: string[] = [];
  const here = new URL(".", import.meta.url);
  for (const name of fs.readdirSync(here)) {
    if (!/\.m?ts$/.test(name)) continue;
    const text = fs.readFileSync(new URL(name, here), "utf8");
    if (!text.includes("createBindGroup")) continue;
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    (function visit(node: any): void {
      const members: string[] = ts.isObjectLiteralExpression(node) ? node.properties.map((property: any) => property.name?.getText(file)) : [];
      const fake = members.includes("createBindGroup") && members.some((member) => /^create(?:Buffer|Texture|Sampler|ShaderModule|BindGroupLayout|(?:Compute|Render)Pipeline)$/.test(member));
      if (fake && !(ts.isCallExpression(node.parent) && node.parent.expression.getText(file) === "checkGPUBindings")) {
        unchecked.push(`${name}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
      }
      ts.forEachChild(node, visit);
    })(file);
  }
  assert.deepEqual(unchecked, [], "wrap these fake devices in checkGPUBindings from webgpu-binding-check.mts");
});
