import assert from "node:assert/strict";
import { loadShared } from "./pages.mts";

function propsFor(name: string) {
  const gpu = name.endsWith("-webgpu");
  return {
    width: 640, height: 360, responsive: false, maxDevicePixelRatio: 1,
    preferWebGPU: gpu, forceWebGL: !gpu, autoRotate: name.startsWith("game/"),
    camera: { x: 0, y: 0, z: 6, fov: 60, near: 0.1, far: 100 },
    objects: [{ id: "item", kind: "box", size: 1, color: "#0088ff" }],
    lights: [{ kind: "ambient", intensity: 1 }],
  };
}

export function fixtureHTML(name: string) {
  let body = "";
  if (name === "engine/js" || name.startsWith("scene3d/") || name.startsWith("game/")) {
    const engines = [{ id: "probe", component: "GoSXScene3D", kind: "surface", mountId: "scene", props: propsFor(name) }];
    body = `<div id="scene" style="width:640px;height:360px"></div>
      <script id="gosx-manifest" type="application/json">${JSON.stringify({ engines })}</script>
      <script src="/host-compat.js"></script><script data-gosx-script="bootstrap" src="/bootstrap.js"></script>`;
  }
  return `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><body>${body}</body>`;
}

// Warm the runtime once. Keep the same realm and alternate small and large
// scenes so references retained by a disposed scene survive to the next mount.
export async function exerciseScenes(page, name, sample) {
  const props = propsFor(name);
  const ready = () => page.waitForFunction(renderer => {
    const s = window.__gosx_scene3d_debug?.inspect("scene");
    return s?.renderer === renderer && s.ready && !s.rendererDiagnostics?.pipelinePending &&
      document.getElementById("scene").__gosxScene3DHandle.getFrameStats().completeFrames > 0;
  }, props.preferWebGPU ? "webgpu" : "webgl", { timeout: 20000 });
  await ready();
  if (name.includes("/shared-")) await loadShared(page);
  for (let i = 0; i < 6; ++i) {
    await sample();
    assert.equal(await page.evaluate(async () => {
      const el = document.getElementById("scene");
      el.__gosxScene3DHandle.dispose();
      el.remove();
      await window.meters.webgpu.idle();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return document.querySelectorAll("canvas").length;
    }), 0);
    await sample();
    await page.evaluate(async ({ n, props }) => {
      const mount = document.createElement("div");
      mount.id = "scene";
      mount.style = "width:640px;height:360px";
      document.body.append(mount);
      const objects = Array.from({ length: n }, (_, j) => ({
        ...props.objects[0], id: "item" + j, size: 0.48,
        x: (j % 6 - 2.5) * 0.6, y: (Math.floor(j / 6) - 1.5) * 0.6,
      }));
      await window.__gosx_engine_factories.GoSXScene3D({
        id: "probe", component: "GoSXScene3D", mount, props: { ...props, objects }, emit() {},
      });
    }, { props, n: i % 2 ? (name.startsWith("game/") ? 96 : 24) : 1 });
    await sample();
    await ready();
    await page.evaluate(() => window.meters.webgpu.idle());
    await sample();
  }
}
