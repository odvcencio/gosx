import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const source = ts.transpileModule(fs.readFileSync(new URL("../runtime/scene3d/overlays.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

class NodeStub {
  parentNode: NodeStub | null = null;
  children: NodeStub[] = [];
  attributes: Record<string, string> = {};
  handlers = new Map<string, unknown>();
  textContent = "";
  value = "";
  style = {};
  tag: string;
  constructor(tag: string) { this.tag = tag; }
  setAttribute(name: string, val: string) { this.attributes[name] = val; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  appendChild(child: NodeStub) { child.parentNode = this; this.children.push(child); }
  removeChild(child: NodeStub) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; }
  replaceChildren() { for (const child of this.children) child.parentNode = null; this.children = []; }
  get childElementCount() { return this.children.length; }
  get valueAsNumber() { return Number(this.value); }
  addEventListener(name: string, handler: unknown) { this.handlers.set(name, handler); }
  removeEventListener(name: string) { this.handlers.delete(name); }
  nodes(): NodeStub[] { return [this, ...this.children.flatMap(child => child.nodes())]; }
}

function setup() {
  let now = 100;
  const pending = new Map<number, () => void>();
  const mount = new NodeStub("mount");
  const api: any = { document: { createElement: (tag: string) => new NodeStub(tag) }, sceneNumber: (n: unknown, fallback: number) => typeof n === "number" ? n : fallback,
    Date: { now: () => now }, setTimeout(fn: () => void) { pending.set(now, fn); return now; }, clearTimeout(n: number) { pending.delete(n); } };
  vm.runInNewContext(source, api);
  const state = { objects: new Map<string, any>([["a", { kind: "box", roughness: 0.3, heightMap: "h" }], ["b", { material: "paint" }]]),
    materials: [{ name: "paint", roughness: 0.4 }], environment: { exposure: 1, fog: 2 },
    postEffects: [{ kind: "bloom", intensity: 0.5 }, { kind: "custom", shader: "keep" }] };
  let pick: any = null;
  let calls = 0, renders = 0;
  let gpuPasses: any = { frameMS: 5, mainMS: 3, shadowMS: 1, tailMS: 1, clusterMS: -1 };
  const read = () => { calls++; return { ready: true, renderer: "webgpu", lastPick: pick, gpuPasses }; };
  let gpuSamples = 0;
  const live = { state, stats: () => ({ frames: 100, gpuSamples, gpuMS: 0.7, gpuP95MS: 1.3, cpuP95MS: 2.3, fps: 60,
    width: 960, height: 540, tier: "balanced" }), pick: () => pick, renderer: () => "webgpu",
    patch: (id: string, value: unknown) => Object.assign(state.objects.get(id), value), render: () => renders++ };
  assert.equal(api.createSceneInspectorOverlay(mount, false, read, null), null);
  assert.equal(calls, 0);
  const controller = api.createSceneInspectorOverlay(mount, true, read, live);
  const root: NodeStub = controller.element;
  function control(label: string): any {
    const node = root.nodes().find(n => n.attributes["aria-label"] === label);
    assert.ok(node, label); return node;
  }
  function set(label: string, value: number) {
    const input = control(label);
    input.value = String(value);
    input.oninput();
  }
  return { state, root, mount, controller, control, set, pending, calls: () => calls, renders: () => renders,
    advance: () => { now += 202; }, pick: (id: string) => { pick = { objectID: id }; controller.update(); },
    clearTiming: (samples = 0) => { gpuPasses = null; gpuSamples = samples; controller.update(true); } };
}

test("inspector edits the picked object's inline or shared surface and preserves custom post data", () => {
  const { state, root, controller, control, set, pick, renders } = setup();
  assert.equal(control("Object ID").value, "a");
  set("Roughness", 0.6);
  set("Parallax", 0.046);
  set("Exposure", 1.7);
  assert.equal(state.objects.get("a").roughness, 0.6);
  assert.equal(state.objects.get("a").parallaxScale, 0.046);
  assert.equal(state.environment.fog, 2);
  assert.equal(state.environment.exposure, 1.7);
  pick("b");
  assert.equal(control("Object ID").value, "b");
  assert.equal(control("Parallax").disabled, true);
  set("Roughness", 0.8);
  assert.equal(state.materials[0]!.roughness, 0.8);
  assert.equal(renders(), 4);
  assert.equal(controller.effects(state.postEffects), state.postEffects);
  set("Intensity", 1.2);
  assert.equal(controller.effects(state.postEffects)[0].intensity, 1.2);
  assert.equal(state.postEffects[0]!.intensity, 0.5);
  const box: any = root.nodes().find((n: any) => n.type === "checkbox");
  box.checked = false; box.onchange();
  const remaining = controller.effects(state.postEffects);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0], state.postEffects[1]);
  box.checked = true; box.onchange();
  assert.equal(controller.effects(state.postEffects).length, 2);
  controller.dispose();
});

test("inspector throttles full snapshots, reports only measured timings and cancels the final refresh", () => {
  const { root, mount, controller, calls, pending, control, advance, clearTiming } = setup();
  const timing = control("Measured GPU pass times");
  assert.match(timing.textContent, /Main.*3\.00 ms/);
  assert.doesNotMatch(timing.textContent, /Clusters/);
  for (let i = 0; i < 60; i++) controller.update();
  assert.equal(calls(), 1);
  assert.equal(pending.size, 1);
  advance(); controller.update();
  assert.equal(calls(), 2);
  assert.equal(pending.size, 0);
  clearTiming();
  assert.match(timing.textContent, /unavailable/);
  controller.update();
  assert.equal(pending.size, 1);
  controller.dispose(); controller.dispose(); controller.update();
  assert.equal(calls(), 3);
  assert.equal(pending.size, 0);
  assert.equal(root.handlers.size, 0);
  assert.equal(mount.children.length, 0);
});

test("inspector shows aggregate WebGL timers without inventing pass durations", () => {
  const { clearTiming, control, controller } = setup();
  clearTiming(17);
  assert.match(control("Measured GPU pass times").textContent, /GPU mean  0\.70 ms.*17 frames/);
  const text = control("Frame statistics").textContent;
  assert.match(text, /60 fps.*960 × 540.*balanced/);
  assert.match(text, /CPU p95  2\.30 ms.*GPU p95  1\.30 ms/);
  controller.dispose();
});
