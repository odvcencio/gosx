import { transpileRuntimeSource } from "./runtime-source.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { Context } from "node:vm";
import { createRequire } from "node:module";
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");

const inputRuntime = transpileRuntimeSource("../runtime/host/controller-input.ts");
const bridge = ts.transpileModule(fs.readFileSync(new URL("../runtime/scene3d/mount-input.ts", import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

interface PickInput { detail: { requestId: string; clientX: number; clientY: number } }
type PickListener = (event: PickInput) => void;
interface SceneCamera { z: number }

test("Scene3D mount projects scaled pointer coordinates and emits scene.Ray-compatible requests", () => {
  const listeners = new Map<string, PickListener>(), events: CustomEvent[] = [];
  const mount = { addEventListener: (name: string, fn: PickListener) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name), dispatchEvent: (e: CustomEvent) => events.push(e) };
  const context: Context = {
    CustomEvent: class { declare type: string; constructor(type: string, init: CustomEventInit) { this.type = type; Object.assign(this, init); } },
    scenePickTargetAtEvent(input: { clientX: number }, canvas: { id: string }, viewport: () => { cssWidth: number },
      bundle: () => { camera: SceneCamera }) {
      assert.equal(input.clientX, 80); assert.equal(canvas.id, "canvas"); assert.equal(viewport().cssWidth, 320); assert.equal(bundle().camera.z, 4);
      return { pointer: { x: 120, y: 60 }, metrics: { width: 320, height: 180 }, target: { object: { id: "end", kind: "box" }, distance: 3, point: { z: 1 }, instanceIndex: 2 } };
    },
    sceneScreenToRay(x: number, y: number, width: number, height: number, camera: SceneCamera) {
      assert.deepEqual([x, y, width, height, camera.z], [120, 60, 320, 180, 4]);
      return { origin: { z: 4 }, dir: { z: -1 } };
    },
  };
  context.window = { __gosx: { host: { controllers: {} } } };
  context.gosxHost = context.window.__gosx.host;
  vm.createContext(context); vm.runInContext(inputRuntime + "\n" + bridge, context);
  const dispose = context.setupSceneControllerPickBridge(mount, { id: "canvas" }, () => ({ cssWidth: 320 }), () => ({ camera: { z: 4 } }));
  const request = listeners.get("gosx:scene3d:pick-request")!;
  request({ detail: { requestId: "drag:1", clientX: 80, clientY: 40 } });
  const event = JSON.parse(JSON.stringify(events[0]));
  assert.equal(event.type, "gosx:scene3d:input"); assert.equal(event.bubbles, true);
  assert.deepEqual(event.detail.input.ray, { origin: { z: 4 }, direction: { z: -1 } });
  assert.equal(event.detail.input.requestId, "drag:1"); assert.equal(event.detail.input.hit.id, "end"); assert.equal(event.detail.input.hit.instanceIndex, 2);
  request({ detail: { requestId: "bad", clientX: NaN, clientY: 0 } }); assert.equal(events.length, 1);
  dispose(); assert.equal(listeners.size, 0);
});

test("Scene3D pick bridge follows current camera and reports misses after scene replacement", () => {
  const listeners = new Map<string, PickListener>(), events: CustomEvent[] = []; let bundle: { camera: SceneCamera } | null = null;
  const context: Context = { CustomEvent: class { constructor(type: string, init: CustomEventInit) { Object.assign(this, init); } },
    scenePickTargetAtEvent: () => ({ pointer: { x: 1, y: 2 }, metrics: { width: 2, height: 4 }, target: null }),
    sceneScreenToRay: (x: number, y: number, width: number, height: number, camera: SceneCamera) => ({ origin: { z: camera.z }, dir: { z: -1 } }),
  };
  context.window = { __gosx: { host: { controllers: {} } } };
  context.gosxHost = context.window.__gosx.host;
  vm.createContext(context); vm.runInContext(inputRuntime + "\n" + bridge, context);
  const mount = { addEventListener: (name: string, fn: PickListener) => listeners.set(name, fn), removeEventListener() {}, dispatchEvent: (e: CustomEvent) => events.push(e) };
  context.setupSceneControllerPickBridge(mount, {}, () => ({}), () => bundle);
  const request = () => listeners.get("gosx:scene3d:pick-request")!({ detail: { requestId: "drag:2", clientX: 1, clientY: 2 } });
  request(); assert.equal(events.length, 0);
  bundle = { camera: { z: 8 } }; request(); assert.equal(events[0].detail.input.ray.origin.z, 8); assert.equal(events[0].detail.input.hit, null);
});
