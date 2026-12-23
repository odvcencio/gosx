import { Engine } from "@babylonjs/core/Engines/engine.js";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine.js";
import { Scene } from "@babylonjs/core/scene.js";
import { Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color.js";
import "@babylonjs/core/Meshes/thinInstanceMesh.js";
import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera.js";
import { MeshBuilder } from "@babylonjs/core/Meshes/meshBuilder.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial.js";
import { PointLight, DirectionalLight, HemisphericLight } from "@babylonjs/core/Lights/index.js";

const unsupported = (reason) => { throw new Error(`unsupported: ${reason}`); };

export async function create(canvas, spec, fixture) {
  if (spec.kind === "shadow" && spec.shadowCount > 0) unsupported("Babylon omnidirectional shadow maps are not configured");
  let engine;
  if (spec.backend === "webgpu") {
    if (!navigator.gpu) unsupported("WebGPU unavailable");
    try {
      engine = new WebGPUEngine(canvas, { adaptToDeviceRatio: false, antialias: false });
      await engine.initAsync({jsPath:"/codec/glslang.js",wasmPath:"/codec/glslang.wasm"}, {jsPath:"/codec/twgsl.js",wasmPath:"/codec/twgsl.wasm"});
    } catch (e) { throw new Error(`unsupported: WebGPU initialization failed: ${e?.message ?? e}`); }
    if (!(engine instanceof WebGPUEngine) || !engine._device || typeof GPUDevice === "undefined" || !(engine._device instanceof GPUDevice)) {
      engine.dispose(); unsupported("WebGPU did not expose an actual GPUDevice");
    }
  } else if (spec.backend === "webgl2") {
    try { engine = new Engine(canvas, false, { adaptToDeviceRatio: false, disableWebGL2Support: false }); }
    catch (e) { throw new Error(`unsupported: WebGL2 initialization failed: ${e?.message ?? e}`); }
    if (!engine.isWebGPU && !(engine._gl instanceof WebGL2RenderingContext)) { engine.dispose(); unsupported("WebGL2 unavailable"); }
  } else unsupported(`unknown backend ${spec.backend}`);

  const scene = new Scene(engine);
  scene.useRightHandedSystem = true;
  scene.clearColor = new Color4(16 / 255, 24 / 255, 32 / 255, 1);
  const camera = new FreeCamera("camera", new Vector3(0, 0, 18), scene);
  camera.setTarget(Vector3.Zero()); camera.fov = 50 * Math.PI / 180; camera.minZ = 0.1; camera.maxZ = 200; camera.aspectRatio = spec.width / spec.height; scene.activeCamera = camera;

  const lit = ["pbr", "lights", "shadow"].includes(spec.kind);
  let material;
  if (lit) {
    material = new PBRMaterial("pbr", scene); material.roughness = 0.55; material.metallic = 0.1;
    if (spec.lightCount) material.maxSimultaneousLights = spec.lightCount + 2;
    const ambient = new HemisphericLight("ambient", new Vector3(0, 1, 0), scene); ambient.intensity = 0.3; ambient.diffuse = Color3.White(); ambient.specular = Color3.Black();
    const directional = new DirectionalLight("directional", new Vector3(-3, -5, -4), scene); directional.intensity = 1.2; directional.diffuse = Color3.White();
    if (spec.kind === "lights") {
      if (!fixture.lights || fixture.lights.length < spec.lightCount * 3) { engine.dispose(); unsupported("point-light positions unavailable"); }
      for (let i = 0; i < spec.lightCount; i++) {
        const l = new PointLight(`point${i}`, new Vector3(fixture.lights[i*3], fixture.lights[i*3+1], fixture.lights[i*3+2]), scene);
        l.diffuse = Color3.White(); l.intensity = 2; l.range = 6;
      }
    }
  }
  const mesh = MeshBuilder.CreateBox("unit", { size: 1 }, scene);
  const objects = [], palette = new Map();
  function materialFor(w) {
    if (palette.has(w)) return palette.get(w);
    const color = Color3.FromInts((w>>>16)&255,(w>>>8)&255,w&255);
    const m=lit ? material.clone("pbr"+w) : new StandardMaterial("mat"+w,scene);
    if (lit) m.albedoColor=color.toLinearSpace();
    else { m.disableLighting=true; m.diffuseColor=Color3.Black(); m.emissiveColor=color; }
    palette.set(w,m);
    return m;
  }
  if (BENCH_KIND !== 'base') {
    mesh.dispose();
    const { build } = await import("./babylon-scenes.mts");
    return build({ engine, scene, camera, spec, fixture, materialFor });
  }
  if (fixture.pose) {
    mesh.thinInstanceSetBuffer("matrix", fixture.pose.transforms, 16, false);
    mesh.material = materialFor(fixture.colors[0]);
  } else if (spec.kind === "instances") {
    const matrices = new Float32Array(spec.count * 16);
    for (let i=0;i<spec.count;i++) {
      const s=fixture.sizes[i], x=fixture.positions[i*3], y=fixture.positions[i*3+1], z=fixture.positions[i*3+2], o=i*16;
      matrices[o]=s; matrices[o+5]=s; matrices[o+10]=s; matrices[o+15]=1; matrices[o+12]=x; matrices[o+13]=y; matrices[o+14]=z;
    }
    mesh.thinInstanceSetBuffer("matrix", matrices, 16, true);
    mesh.material = materialFor(fixture.colors[0]);
  } else {
    mesh.setEnabled(false);
    for (let i=0;i<spec.count;i++) {
      const box=spec.kind==="unique" ? MeshBuilder.CreateBox("box"+i, {size:1}, scene) : mesh.clone("box"+i);
      box.setEnabled(true);
      box.position.set(fixture.positions[i*3],fixture.positions[i*3+1],fixture.positions[i*3+2]);
      box.scaling.setAll(fixture.sizes[i]);
      box.material=materialFor(fixture.colors[i]);
      objects.push(box);
    }
  }
  return {
    backend: spec.backend,
    device: spec.backend === "webgpu" ? engine._device : null,
    frame(index) {
      if (fixture.pose) {
        fixture.pose.update(index);
        mesh.thinInstanceBufferUpdated("matrix");
      }
      if (spec.kind === "camera") camera.position.x = Math.sin(index/60)*3;
      if (spec.kind === "animated") for(let i=0;i<spec.count;i++) objects[i].position.y=fixture.positions[i*3+1]+0.1*Math.sin(index/30+i*0.31);
      // WebGPUEngine flushes its current command encoders in endFrame.
      engine.beginFrame();
      try { scene.render(); } finally { engine.endFrame(); }
    },
    dispose() { scene.dispose(); engine.dispose(); }
  };
}
export default { create };
