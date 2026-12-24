import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { FakeGPUBuffer } from "./runtime-test-harness.ts";

const require = createRequire(import.meta.url);
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const {
  createWebGLRendererForPost,
  createBoardWebGPUHarness,
  flushAsyncWork,
  runScript,
  bootstrapFeatureScene3DPostFXWebGLSource,
} = require("./runtime-test-harness.ts");

test("BRDF, gtCurve, and DOF shaders guard NaN/+Inf/opposite-vector singularities", async () => {
  const wgslAll = readSceneRendererBackendSrc("webgpu");
  const glslAll = readSceneRendererBackendSrc("webgl");

  assert.match(wgslAll, /fn gosxHalfVector\(N: vec3f, V: vec3f, L: vec3f\)/);
  assert.match(wgslAll, /let VdotH = clamp\(dot\(H, V\), 0\.0, 1\.0\);/);
  assert.match(wgslAll, /let coatWeight = min\(select\(0\.0, NcDotL \/ max\(NdotL, 0\.01\), NdotL > 0\.0001\), 4\.0\);/);
  assert.match(wgslAll, /let coatR = max\(layer\.coatRoughness, 0\.06\);/);
  assert.match(wgslAll, /vec3f\(64\.0\)/);
  // Selena emits the NaN guard per channel before clamping to its GT limit.
  for (const channel of ["r", "g", "b"]) {
    assert.match(wgslAll, new RegExp(`select\\(0\\.0,\\s*(\\w+)\\.${channel},\\s*\\(\\1\\.${channel}\\s*==\\s*\\1\\.${channel}\\)\\)`));
  }
  assert.match(wgslAll, /(?:let \w+\s*=\s*1024\.0;|vec3f\(1024\.0,\s*1024\.0,\s*1024\.0\))/);

  assert.match(glslAll, /vec3 gosxHalfVector\(vec3 N, vec3 V, vec3 L\)/);
  assert.match(glslAll, /float VdotH = clamp\(dot\(H, V\), 0\.0, 1\.0\);/);
  assert.match(glslAll, /min\(NcDotL \/ max\(NdotL, 0\.01\), 4\.0\)/);
  assert.match(glslAll, /float coatR = max\(layer\.coatRoughness, 0\.06\);/);
  assert.match(glslAll, /vec3\(64\.0\)/);
  assert.match(glslAll, /vec3 cx = clamp\(mix\(x, vec3\(0\.0\), isnan\(x\)\), vec3\(0\.0\), vec3\(1024\.0\)\);/);

  const wgpuHarness = await createBoardWebGPUHarness({ fresh: true });
  const dofWGPU = wgpuHarness.env.context.__gosx_scene3d_postfx_webgpu_api.dofFragment;
  assert.match(dofWGPU, /clamp\(select\(vec3f\(0\.0\), rawCenter, rawCenter == rawCenter\), vec3f\(0\.0\), vec3f\(64\.0\)\)/);
  assert.match(dofWGPU, /clamp\(select\(vec3f\(0\.0\), rawSample, rawSample == rawSample\), vec3f\(0\.0\), vec3f\(64\.0\)\)/);
  wgpuHarness.renderer.dispose();

  const glHarness = createWebGLRendererForPost({ fresh: true });
  runScript(bootstrapFeatureScene3DPostFXWebGLSource, glHarness.env.context, "bootstrap-feature-scene3d-postfx-webgl.js");
  const dofGL = glHarness.env.context.__gosx_scene3d_postfx_webgl_api.dofSource;
  // The build renames the locals: the centre pixel, then each sample, is guarded as soon as it is read.
  assert.match(dofGL, /vec3 (\w+)=\w+\.rgb;\s*vec3 \w+=clamp\(mix\(\1,vec3\(0\.0\),isnan\(\1\)\),vec3\(0\.0\),vec3\(64\.0\)\)/);
  assert.match(dofGL, /vec3 (\w+)=texture\(u_texture,\w+\)\.rgb;\s*vec3 \w+=clamp\(mix\(\1,vec3\(0\.0\),isnan\(\1\)\),vec3\(0\.0\),vec3\(64\.0\)\)/);
  glHarness.renderer.dispose();
});

test("InstancedMesh BufferGeometry normalizes, generates indexed buffers/bounds, and invalidates planner hash", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const rawVertices = {
    count: 4,
    positions: [
      -0.25, -0.5, 0.0,
      0.25, -0.5, 0.0,
      0.25, 0.5, 0.0,
      -0.25, 0.5, 0.0,
    ],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1],
    indices: [0, 1, 2, 0, 2, 3],
    immutable: true,
    revision: 1,
  };
  const entry = api.normalizeSceneInstancedMeshEntry({
    id: "footballs",
    kind: "gltf-mesh",
    count: 2,
    vertices: rawVertices,
    transforms: [
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 1, 0, 1,
    ],
    colors: ["#804020", "#ffffff"],
  }, 0, null);
  assert.ok(entry.vertices, "normalized instanced entry must preserve vertices");
  assert.equal(entry.vertices.count, 4);
  assert.equal(entry.vertices.indices.length, 6);

  const geom = api.generateInstancedGeometry(entry.kind, { vertices: entry.vertices });
  assert.equal(geom.vertexCount, 4);
  assert.equal(geom.indexCount, 6);
  assert.equal(geom.positions.length, 12);
  assert.equal(geom.normals.length, 12);
  assert.equal(geom.uvs.length, 8);
  assert.equal(geom.tangents.length, 16);
  assert.deepEqual(Array.from(geom.indices), [0, 1, 2, 0, 2, 3]);
  assert.deepEqual(JSON.parse(JSON.stringify(geom.bounds)), { minX: -0.25, minY: -0.5, minZ: 0, maxX: 0.25, maxY: 0.5, maxZ: 0 });
  // Auto-synthesized normals should point +Z for CCW quad in XY plane.
  assert.ok(Math.abs(geom.normals[2] - 1) < 1e-5, `expected +Z normal, got ${geom.normals[2]}`);

  const viewport = { cssWidth: 64, cssHeight: 64, width: 64, height: 64 };
  const bundleA = api.createSceneState({
    scene: {
      instancedMeshes: [
        {
          id: "footballs",
          kind: "gltf-mesh",
          count: 2,
          vertices: rawVertices,
          transforms: entry.transforms,
          colors: entry.colors,
        },
      ],
    },
  });
  const planA = api.prepareScene(bundleA, bundleA.camera, viewport, null);
  assert.equal(api.prepareScene(bundleA, bundleA.camera, viewport, planA), planA, "unchanged BufferGeometry should hit planner cache");
  const bundleB = api.createSceneState({
    scene: {
      instancedMeshes: [
        {
          id: "footballs",
          kind: "gltf-mesh",
          count: 2,
          vertices: { ...rawVertices, indices: [0, 2, 1, 0, 3, 2], revision: 2 },
          transforms: entry.transforms,
          colors: entry.colors,
        },
      ],
    },
  });
  const planB = api.prepareScene(bundleB, bundleB.camera, viewport, planA);
  assert.notEqual(planA.signature, planB.signature, "changing BufferGeometry vertices/indices must invalidate planner hash");
  assert.notEqual(planA, planB, "changing BufferGeometry vertices/indices must miss planner cache");
  h.renderer.dispose();
});

test("WebGL renders indexed BufferGeometry InstancedMesh via drawElementsInstanced in color and shadow passes", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const state = api.createSceneState({
    scene: {
      lights: [
        { id: "sun", kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 2, castShadow: true },
      ],
      instancedMeshes: [{
        id: "footballs",
        kind: "gltf-mesh",
        count: 3,
        castShadow: true,
        receiveShadow: true,
        color: "#8b4513",
        vertices: {
          count: 4,
          positions: [-0.2, -0.3, 0, 0.2, -0.3, 0, 0.2, 0.3, 0, -0.2, 0.3, 0],
          normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
          uvs: [0, 0, 1, 0, 1, 1, 0, 1],
          indices: [0, 1, 2, 0, 2, 3],
          immutable: true,
          revision: 1,
        },
        transforms: [
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1,
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 1, 0, 1,
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 1, 0, 1,
        ],
      }],
    },
  }, { tier: "full" });
  const bundle = api.createSceneRenderBundle(
    320, 180, "#000000",
    { x: 0, y: 2, z: 8, fov: 60, near: 0.1, far: 100 },
    [], [], [], [], api.sceneStateLights(state), state.environment, 0,
    [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
  );
  const gl = h.canvas.getContext("webgl2");
  gl.ops.length = 0;
  h.renderer.render(bundle, { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
  const indexedDraws = gl.ops.filter((op) => op[0] === "drawElementsInstanced");
  assert.ok(indexedDraws.length >= 1, `expected drawElementsInstanced call(s), got ${indexedDraws.length}`);
  assert.ok(indexedDraws.every((op) => op[2] === 6 && op[5] === 3), `expected indexCount=6, instanceCount=3, got ${JSON.stringify(indexedDraws)}`);
  h.renderer.dispose();
});

test("WebGPU renders indexed BufferGeometry InstancedMesh via drawIndexed in color and shadow passes", async () => {
  const drawCalls: { label?: string; indexCount: number; instanceCount?: number }[] = [];
  const h = await createBoardWebGPUHarness({
    fresh: true,
    configureDevice(device) {
      const origEncoder = device.createCommandEncoder.bind(device);
      device.createCommandEncoder = function(desc) {
        const enc = origEncoder(desc);
        const origBegin = enc.beginRenderPass.bind(enc);
        enc.beginRenderPass = function(passDesc) {
          const pass = origBegin(passDesc);
          const origDrawIndexed = pass.drawIndexed.bind(pass);
          pass.drawIndexed = function(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
            drawCalls.push({ label: passDesc && passDesc.label, indexCount, instanceCount });
            return origDrawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance);
          };
          return pass;
        };
        return enc;
      };
    },
  });
  const api = h.env.context.__gosx_scene3d_api;
  h.canvas.width = 320;
  h.canvas.height = 180;
  const state = api.createSceneState({
    scene: {
      lights: [
        { id: "sun", kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 2, castShadow: true },
      ],
      instancedMeshes: [{
        id: "pine-trees",
        kind: "gltf-mesh",
        count: 4,
        castShadow: true,
        receiveShadow: true,
        color: "#226633",
        vertices: {
          count: 4,
          positions: [-0.4, 0, 0, 0.4, 0, 0, 0, 1.5, 0, 0, 0, 0.4],
          normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0],
          uvs: [0, 0, 1, 0, 0.5, 1, 0.5, 0.5],
          indices: [0, 1, 2, 1, 3, 2],
          immutable: true,
          revision: 1,
        },
        transforms: [
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1,
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1,
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -2, 1,
        ],
      }],
    },
  }, { tier: "full" });
  const bundle = api.createSceneRenderBundle(
    320, 180, "#000000",
    { x: 0, y: 2, z: 8, fov: 60, near: 0.1, far: 100 },
    [], [], [], [], api.sceneStateLights(state), state.environment, 0,
    [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
  );
  for (let i = 0; i < 3; i++) {
    h.renderer.render(bundle, { width: 320, height: 180 }, { nowMS: i * 16, active: true });
    await flushAsyncWork();
  }
  const instancedCalls = drawCalls.filter((c) => c.indexCount === 6 && c.instanceCount === 4);
  assert.ok(instancedCalls.length >= 1, `expected WebGPU drawIndexed(6, 4), got ${JSON.stringify(drawCalls)}`);
  h.renderer.dispose();
});

test("WebGL2 unbinds ELEMENT_ARRAY_BUFFER after drawElementsInstanced and deletes stale EBO when mesh geometry is replaced", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const makeBundle = (indices: number[], revision: number) => {
    const state = api.createSceneState({
      scene: {
        lights: [
          { id: "sun", kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 2, castShadow: true },
        ],
        instancedMeshes: [{
          id: "replaceable-quad",
          kind: "gltf-mesh",
          count: 2,
          castShadow: true,
          receiveShadow: true,
          color: "#8b4513",
          vertices: {
            count: 4,
            positions: [-0.2, -0.3, 0, 0.2, -0.3, 0, 0.2, 0.3, 0, -0.2, 0.3, 0],
            normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
            uvs: [0, 0, 1, 0, 1, 1, 0, 1],
            indices,
            immutable: true,
            revision,
          },
          transforms: [
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1,
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 1, 0, 1,
          ],
        }],
      },
    }, { tier: "full" });
    return api.createSceneRenderBundle(
      320, 180, "#000000",
      { x: 0, y: 2, z: 8, fov: 60, near: 0.1, far: 100 },
      [], [], [], [], api.sceneStateLights(state), state.environment, 0,
      [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
    );
  };
  const gl = h.canvas.getContext("webgl2");
  gl.ops.length = 0;
  h.renderer.render(makeBundle([0, 1, 2, 0, 2, 3], 1), { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
  const drawIdx = gl.ops.findIndex((op) => op[0] === "drawElementsInstanced");
  assert.ok(drawIdx >= 0, "expected drawElementsInstanced");
  const unbindOp = gl.ops[drawIdx + 1];
  if (unbindOp[0] === "bindVertexArray") {
    // VAO-backed instanced draws unbind the VAO itself so the cached VAO keeps its EBO binding.
    assert.equal(unbindOp[1], null, "expected VAO unbound to null immediately after drawElementsInstanced");
  } else {
    assert.equal(unbindOp[0], "bindBuffer", "expected bindBuffer unbind immediately after drawElementsInstanced");
    assert.equal(unbindOp[1], gl.ELEMENT_ARRAY_BUFFER, "expected unbind target to equal gl.ELEMENT_ARRAY_BUFFER");
    assert.equal(unbindOp[2], null, "expected ELEMENT_ARRAY_BUFFER unbound to null immediately after drawElementsInstanced");
  }

  gl.ops.length = 0;
  h.renderer.render(makeBundle([0, 1, 2, 0, 2, 3, 0, 1, 3], 2), { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
  const deleted = gl.ops.filter((op) => op[0] === "deleteBuffer" && op[1] != null);
  assert.ok(deleted.length >= 1, `expected gl.deleteBuffer for stale EBO on geometry replacement, got ${JSON.stringify(gl.ops.slice(0, 20))}`);
  h.renderer.dispose();
});

test("WebGPU retires stale instanced GPU buffers after onSubmittedWorkDone when mesh geometry is replaced", async () => {
  const createdBuffers: FakeGPUBuffer[] = [];
  const workDoneCallbacks: (() => void)[] = [];
  let workDoneResolveCount = 0;
  const h = await createBoardWebGPUHarness({
    fresh: true,
    configureDevice(device) {
      const origCreateBuffer = device.createBuffer.bind(device);
      device.createBuffer = function(desc) {
        const buf = origCreateBuffer(desc);
        const origDestroy = typeof buf.destroy === "function" ? buf.destroy.bind(buf) : () => {};
        buf._destroyed = false;
        buf.destroy = function() {
          buf._destroyed = true;
          return origDestroy();
        };
        createdBuffers.push(buf);
        return buf;
      };
      device.queue.onSubmittedWorkDone = function() {
        return new Promise((resolve) => {
          workDoneCallbacks.push(() => {
            workDoneResolveCount++;
            resolve();
          });
        });
      };
    },
  });
  const api = h.env.context.__gosx_scene3d_api;
  h.canvas.width = 320;
  h.canvas.height = 180;
  const makeBundle = (indices: number[], revision: number) => {
    const state = api.createSceneState({
      scene: {
        instancedMeshes: [{
          id: "wgpu-replaceable",
          kind: "gltf-mesh",
          count: 2,
          castShadow: false,
          color: "#226633",
          vertices: {
            count: 4,
            positions: [-0.4, 0, 0, 0.4, 0, 0, 0, 1.5, 0, 0, 0, 0.4],
            normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0],
            uvs: [0, 0, 1, 0, 0.5, 1, 0.5, 0.5],
            indices,
            immutable: true,
            revision,
          },
          transforms: [
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1,
          ],
        }],
      },
    }, { tier: "full" });
    return api.createSceneRenderBundle(
      320, 180, "#000000",
      { x: 0, y: 2, z: 8, fov: 60, near: 0.1, far: 100 },
      [], [], [], [], api.sceneStateLights(state), state.environment, 0,
      [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
    );
  };
  h.renderer.render(makeBundle([0, 1, 2, 1, 3, 2], 1), { width: 320, height: 180 }, { nowMS: 0, active: true });
  await flushAsyncWork();
  const firstBatch = createdBuffers.slice();
  assert.ok(firstBatch.length >= 4, `expected initial instanced GPU buffers created, got ${firstBatch.length}`);

  h.renderer.render(makeBundle([0, 1, 2, 1, 3, 2, 0, 2, 3], 2), { width: 320, height: 180 }, { nowMS: 16, active: true });
  assert.ok(workDoneCallbacks.length >= 1, "expected replacement to await queue.onSubmittedWorkDone before destroying stale buffers");
  assert.ok(firstBatch.every((b) => !b._destroyed), "stale buffers must not be destroyed before onSubmittedWorkDone resolves");
  while (workDoneCallbacks.length > 0) workDoneCallbacks.shift()!();
  await flushAsyncWork();
  assert.ok(workDoneResolveCount >= 1);
  assert.ok(firstBatch.some((b) => b._destroyed), "expected stale instanced GPU buffers destroyed once onSubmittedWorkDone resolves");
  h.renderer.dispose();
});

test("safe handling of empty and out-of-bounds instanced index arrays across WebGL2 and WebGPU", async () => {
  const glH = createWebGLRendererForPost({ fresh: true });
  const api = glH.env.context.__gosx_scene3d_api;
  const oobState = api.createSceneState({
    scene: {
      instancedMeshes: [{
        id: "oob-mesh",
        kind: "gltf-mesh",
        count: 2,
        vertices: {
          count: 3,
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
          indices: [0, 1, 99],
        },
        transforms: [
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1,
        ],
      }],
    },
  }, { tier: "full" });
  const oobBundle = api.createSceneRenderBundle(
    320, 180, "#000000",
    { x: 0, y: 2, z: 8, fov: 60, near: 0.1, far: 100 },
    [], [], [], [], oobState.lights, oobState.environment, 0,
    [], api.sceneStateInstancedMeshesWithMaterials(oobState), [], [], [], 0, false,
  );
  const gl = glH.canvas.getContext("webgl2");
  gl.ops.length = 0;
  glH.renderer.render(oobBundle, { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
  assert.equal(gl.ops.filter((op) => op[0] === "drawElementsInstanced").length, 0, "invalid out-of-bounds indices must not call drawElementsInstanced");
  glH.renderer.dispose();

  const wgpuSrc = readSceneRendererBackendSrc("webgpu");
  const sliceStart = wgpuSrc.indexOf("function wgpuReadOrDefault");
  const sliceEnd = wgpuSrc.indexOf("function wgpuDrawInstancedGeometry");
  assert.ok(sliceStart >= 0 && sliceEnd > sliceStart, "expected WebGPU unindex/bounds helpers in source");
  const endBrace = wgpuSrc.indexOf("\n  }", sliceEnd);
  const { createContext } = require("./runtime-test-harness.ts");
  const { ts } = (() => {
    const mod = require("../runtime/node_modules/typescript");
    return { ts: mod };
  })();
  const helperCode = ts.transpileModule(wgpuSrc.slice(sliceStart, endBrace + 4), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const helperEnv = createContext({});
  runScript(helperCode, helperEnv.context, "wgpu-instanced-helpers.js");
  const unindexed = helperEnv.context.unindexInstancedGeometry({
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    indices: new Uint32Array([0, 99, 2]),
    vertexCount: 3,
    indexCount: 3,
  });
  assert.ok(unindexed, "expected unindexInstancedGeometry result");
  assert.equal(unindexed.vertexCount, 3);
  for (const key of ["positions", "normals", "uvs", "tangents"]) {
    assert.ok(Array.from(unindexed[key]).every(Number.isFinite), `expected all ${key} entries finite, got ${Array.from(unindexed[key])}`);
  }
  const emptyUnindexed = helperEnv.context.unindexInstancedGeometry({
    positions: new Float32Array(0),
    indices: new Uint32Array([0, 1, 2]),
    vertexCount: 0,
    indexCount: 3,
  });
  assert.equal(emptyUnindexed.vertexCount, 0);
  assert.equal(emptyUnindexed.positions.length, 0);
  const oobDrawCalls: string[] = [];
  helperEnv.context.wgpuDrawInstancedGeometry(
    { meshState: {} },
    {},
    { setIndexBuffer() { oobDrawCalls.push("setIndexBuffer"); }, drawIndexed() { oobDrawCalls.push("drawIndexed"); }, draw() { oobDrawCalls.push("draw"); } },
    { positions: new Float32Array(9), indices: new Uint32Array([0, 99, 2]), vertexCount: 3, indexCount: 3 },
    2,
  );
  assert.deepEqual(oobDrawCalls, [], "out-of-bounds indices must skip drawIndexed without panicking or drawing OOB");
});

test("instanced and shape settings reach the normalized records and the geometry", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const warnings: string[] = [];
  h.env.context.console.warn = (message: string) => warnings.push(String(message));
  const batch = (entry: object) => api.normalizeSceneInstancedMeshEntry({ id: "batch", count: 1, ...entry }, 0, null);
  const object = (entry: object) => api.createSceneState({ scene: { objects: [{ id: "o", ...entry }] } }).objects.values().next().value;
  const points = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }];
  const cases: [string, () => unknown, unknown][] = [
    ["default cull backend", () => batch({ kind: "box" }).cullBackend, ""],
    ["cpu cull backend", () => batch({ kind: "box", cullBackend: " CPU " }).cullBackend, "cpu"],
    ["no culling", () => batch({ kind: "box", cullBackend: "none" }).cullBackend, "none"],
    ["elio names the compute path", () => batch({ kind: "box", cullBackend: "elio" }).cullBackend, "webgpu"],
    ["unknown cull backend", () => batch({ kind: "box", cullBackend: "quantum" }).cullBackend, "webgpu"],
    ["instanced plane height", () => batch({ kind: "plane", width: 4, height: 2 }).depth, 2],
    ["instanced line data", () => JSON.stringify(batch({ kind: "lines", points, lineSegments: [[0, 1]], lineWidth: 3 }).lineSegments), "[[0,1]]"],
    ["knot path steps by default", () => object({ kind: "torusknot" }).tubularSegments, 128],
    ["knot path steps authored", () => object({ kind: "torusknot", tubularSegments: 300, radialSegments: 48 }).tubularSegments, 300],
    ["instanced knot is no box", () => api.generateInstancedGeometry("torusknot", { tubularSegments: 32, radialSegments: 8 }).vertexCount > 36, true],
    ["sphere segments under 6", () => api.generateInstancedGeometry("sphere", { segments: 4 }).vertexCount < api.generateInstancedGeometry("sphere", { segments: 6 }).vertexCount, true],
    ["instanced custom streams", () => Object.keys(api.generateInstancedGeometry("gltf-mesh", { vertices: {
      count: 3, positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], attributes: { lift: { itemSize: 1, data: [1, 2, 3] } }, immutable: true, revision: 1,
    } }).attributes || {}).join(), "lift"],
  ];
  for (const [name, got, want] of cases) assert.equal(got(), want, name);
  assert.deepEqual(warnings.filter((message) => message.includes("cullBackend")), ['[gosx] Scene3D: unknown cullBackend "quantum"; using webgpu']);
  h.renderer.dispose();
});

test("WebGL2 culls instances where CullBackend says, with the radius of the geometry", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  // Seen from z=8 at 60 degrees, x=60 is far outside. A sphere of radius 3 at
  // x=10 reaches into view although its centre is more than 2 units outside.
  const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
  const drawn = (entry: object) => {
    const state = api.createSceneState({ scene: { instancedMeshes: [{ id: "batch", kind: "sphere", radius: 3, ...entry }] } });
    const bundle = api.createSceneRenderBundle(320, 180, "#000000", { x: 0, y: 0, z: 8, fov: 60, near: 0.1, far: 100 },
      [], [], [], [], api.sceneStateLights(state), state.environment, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false);
    const gl = h.canvas.getContext("webgl2");
    gl.ops.length = 0;
    h.renderer.render(bundle, { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
    return gl.ops.filter((op) => op[0] === "drawArraysInstanced" || op[0] === "drawElementsInstanced").map((op) => op[op.length - 1]).join();
  };
  const pair = { count: 2, transforms: at(0).concat(at(60)) };
  const cases: [string, object, string][] = [
    ["no kernel, default backend", pair, "2"],
    ["cpu", { ...pair, cullBackend: "cpu" }, "1"],
    ["kernel", { ...pair, cullKernelWGSL: "cull" }, "1"],
    ["kernel with no culling", { ...pair, cullKernelWGSL: "cull", cullBackend: "none" }, "2"],
    ["large geometry at the edge", { count: 1, transforms: at(10), cullBackend: "cpu" }, "1"],
    ["authored radius", { count: 1, transforms: at(10), cullBackend: "cpu", cullRadius: 0.5 }, ""],
  ];
  for (const [name, entry, want] of cases) assert.equal(drawn(entry), want, name);
  h.renderer.dispose();
});

test("the fallback WebGL renderer draws hairlines beside a drawn surface", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const state = api.createSceneState({ scene: { objects: [
    { id: "box", kind: "box", size: 1, wireframe: false },
    { id: "line", kind: "lines", points: [{ x: -2, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }], lineSegments: [[0, 1]] },
  ] } });
  const bundle = api.createSceneRenderBundle(320, 180, "#000000", { x: 0, y: 0, z: 8, fov: 60, near: 0.1, far: 100 },
    Array.from(state.objects.values()), [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
  const gl = h.canvas.getContext("webgl2");
  const resources = api.createSceneWebGLResources(gl, api.createSceneWebGLProgram(gl));
  gl.ops.length = 0;
  api.renderSceneWebGLWorldBundle(gl, bundle, h.canvas, resources);
  const lines = gl.ops.filter((op) => op[0] === "drawArrays" && op[1] === gl.LINES);
  assert.ok(lines.length > 0, `no line draw in ${JSON.stringify(gl.ops.filter((op) => String(op[0]).startsWith("draw")))}`);
  h.renderer.dispose();
});
