import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { flushAsyncWork, FakeWebGLContext } = require("./runtime-test-harness.ts");
const { mountScene } = require("./runtime-camera-test-helpers.ts");

interface PickInput { type: string; targetID: string }

const W = 640, H = 360;
const box = (id: string, x: number, extra: Record<string, unknown> = {}) =>
  ({ id, kind: "box", size: 1.2, x, color: "#00ff00", wireframe: false, ...extra });

// A mounted scene that takes real pointer events on its canvas.
async function start(props: Record<string, unknown>, objects: unknown[]) {
  const s = await mountScene({ width: W, height: H, forceWebGL: true, camera: { x: 0, y: 0, z: 6, fov: 60 }, ...props, scene: { objects } },
    { enableWebGL2: true }, (env) => { env.context.WebGL2RenderingContext = FakeWebGLContext; });
  for (let i = 0; i < 6; i++) await flushAsyncWork();
  const inputs: PickInput[] = [];
  s.mount.addEventListener("gosx:scene3d:input", (event: { detail?: { input?: PickInput } }) => { if (event.detail?.input) inputs.push(event.detail.input); });
  const send = async (type: string, x: number, y: number) => {
    s.canvas.dispatchEvent({ type, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 4, pointerType: "mouse", isPrimary: true,
      clientX: x, clientY: y, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
    for (let i = 0; i < 3; i++) await flushAsyncWork();
  };
  return { ...s, inputs, send };
}

test("a click counts when an object leaves or joins a batch between press and release", async () => {
  for (const changed of ["a", "c"]) {
    const s = await start({ pickSignalNamespace: "$scene.pick" }, [box("c", -4), box("b", 4), box("a", 0)]);
    await s.send("pointermove", W / 2, H / 2);
    await s.send("pointerdown", W / 2, H / 2);
    // The pressed box, or another one, takes its own draw.
    await s.mounted.handle.applyCommands([{ kind: 3, objectId: changed, data: { depthWrite: false } }]);
    for (let i = 0; i < 4; i++) await flushAsyncWork();
    await s.send("pointerup", W / 2, H / 2);
    const clicked = s.inputs.filter((input) => input.type === "select").map((input) => input.targetID);
    assert.deepEqual(clicked, ["a"], "changed " + changed + ": " + JSON.stringify(s.inputs.map((i) => [i.type, i.targetID])));
  }
});

test("DragToRotate grabs a batched mesh", async () => {
  const grabbed = async (objects: unknown[]) => {
    const s = await start({ dragToRotate: true, dragSignalNamespace: "$scene.drag" }, objects);
    await s.send("pointerdown", W / 2, H / 2);
    return s.canvas.style.cursor;
  };
  const wall = box("wall", 0, { size: 3, z: -4, color: "#ff0000" });
  assert.equal(await grabbed([box("a", 0), box("b", 4)]), "grabbing", "a batched mesh");
  assert.equal(await grabbed([wall]), "grabbing", "control: the wall alone");
  // Planes and small meshes in a batch still refuse the grab.
  assert.notEqual(await grabbed([box("a", 0, { size: 0.3 }), box("b", 4, { size: 0.3 })]), "grabbing", "small batched meshes");
});

// Instances the last frame drew, out of 41 boxes in a row.
async function drawnAfter(camera: Record<string, unknown>, next: Record<string, unknown>) {
  const s = await start({ camera }, Array.from({ length: 41 }, (_, i) => box("o" + i, (i - 20) * 3)));
  const gl = s.canvas.getContext("webgl2")!;
  let drawn: number[] = [];
  const draw = gl.drawArraysInstanced.bind(gl);
  gl.drawArraysInstanced = (mode: number, first: number, count: number, instances: number) => { drawn.push(instances); return draw(mode, first, count, instances); };
  await s.mounted.handle.setCamera(next);
  for (let i = 0; i < 6; i++) await flushAsyncWork();
  return Math.max(0, ...drawn);
}

test("a camera set on the handle draws the batched objects it sees", async () => {
  const at = { x: 0, y: 0, z: 30, fov: 40 };
  for (const [name, camera, next] of [
    ["fov", at, { ...at, fov: 120 }],
    ["pan", at, { ...at, x: 30 }],
    ["orthographic zoom", { x: 0, y: 0, z: 30, kind: "orthographic", zoom: 4 }, { x: 0, y: 0, z: 30, kind: "orthographic", zoom: 1 }],
  ] as const) {
    const wanted = await drawnAfter(next, { ...next, y: 0.001 });
    assert.equal(await drawnAfter(camera, next), wanted, name);
    assert.ok(wanted > 1, name + " draws " + wanted);
  }
});
