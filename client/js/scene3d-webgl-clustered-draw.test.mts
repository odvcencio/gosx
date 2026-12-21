"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
let materialSource = "";
let webglSource = "";
const readSourceFile = (p: string): string => readFileSync(new URL(p, import.meta.url), "utf8");
readSceneRendererBackendSrc("webgl", {
  readSource(sourcePath: string): string {
    const content = readSourceFile(sourcePath);
    if (sourcePath.endsWith("/webgl-material.ts")) materialSource = content;
    else if (sourcePath.endsWith("/webgl.ts")) webglSource = content;
    return content;
  },
});
assert.ok(materialSource && webglSource, "webgl renderer sources are present");
const materialJS = ts.transpileModule(materialSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const materialContext: Record<string, unknown> = {};
vm.runInNewContext(materialJS, materialContext);

function declarationText(source: string, name: string): string {
  const file = ts.createSourceFile("webgl.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  let result = "";
  function visit(node: any): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(file);
    if (!result) ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(result, `missing declaration ${name}`);
  return result;
}

function installWebGLHelpers(context: Record<string, any>, ...names: string[]): void {
  const source = names.map((name) => declarationText(webglSource, name)).join("\n");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  Object.assign(context, materialContext);
  vm.runInNewContext(js, context);
}

function light(index: number, kind = "point"): Record<string, unknown> {
  return {
    kind, x: index, y: 2, z: 3, range: 12, color: [1, 0.5, 0.25], intensity: index + 1,
    directionX: 0, directionY: -1, directionZ: 0, angle: 0.4, penumbra: 0.2,
  };
}

test("clustered PBR builder injects packed-light GLSL and replaces the legacy eight-light loop", () => {
  const context: Record<string, any> = {};
  installWebGLHelpers(context, "sceneWebGLClusteredPBRFragment");
  context.__fragment = "#version 300 es\nfor (int i = 0; i < 8; i++) {\n        if (i >= u_lightCount) break;\n        int lightType = u_lightTypes[i];\n        vec3 lightColor = u_lightColors[i];\n        float intensity = u_lightIntensities[i];\n        vec3 position = u_lightPositions[i];\n        vec3 direction = u_lightDirections[i];\n        float range = u_lightRanges[i];\n        float decay = u_lightDecays[i];\n        float angle = u_lightAngles[i];\n        float penumbra = u_lightPenumbras[i];\n    }";
  const fragment = vm.runInNewContext("sceneWebGLClusteredPBRFragment(globalThis.__fragment)", context) as string;
  assert.ok(fragment.includes("uniform sampler2D u_sceneLightData;"));
  assert.ok(fragment.includes("sceneClusterLightIndex(clusterId, clusterOrdinal)"));
  assert.ok(fragment.includes("sceneLightDirectionType(i).w"));
  assert.ok(fragment.includes("sceneLightPositionRange(i).xyz"));
  assert.ok(fragment.includes("sceneLightColorIntensity(i).rgb"));
  assert.ok(!fragment.includes("for (int i = 0; i < 8; i++)"));
});

test("cluster selection keeps small, unsupported, and shadow-caster scenes on the legacy path", () => {
  const context: Record<string, any> = {};
  installWebGLHelpers(context, "sceneWebGLSelectClusterLights");
  context.gl = {
    RGBA32F: 1, MAX_TEXTURE_SIZE: 2, MAX_TEXTURE_IMAGE_UNITS: 3,
    texStorage2D() {}, createVertexArray() {},
    getParameter(parameter: number) { return parameter === 2 ? 4096 : 16; },
  };
  context.lights = Array.from({ length: 9 }, (_, index) => light(index));
  assert.equal(vm.runInNewContext("sceneWebGLSelectClusterLights(globalThis.gl, globalThis.lights).mode", context), "clustered");
  context.gl.texStorage2D = undefined;
  assert.equal(vm.runInNewContext("sceneWebGLSelectClusterLights(globalThis.gl, globalThis.lights)", context), null);
  context.gl.texStorage2D = function() {};
  context.lights = context.lights.slice(0, 8);
  assert.equal(vm.runInNewContext("sceneWebGLSelectClusterLights(globalThis.gl, globalThis.lights)", context), null);
  context.lights = Array.from({ length: 9 }, (_, index) => light(index));
  (context.lights[0] as Record<string, unknown>).castsShadow = true;
  assert.equal(vm.runInNewContext("sceneWebGLSelectClusterLights(globalThis.gl, globalThis.lights)", context), null);
});

test("cluster light records and one-cell index texture pack every selected direct light", () => {
  const context: Record<string, any> = {
    sceneNumber(value: unknown, fallback: number) { return Number.isFinite(Number(value)) ? Number(value) : fallback; },
    scenePBRLightColor(_cache: unknown, color: unknown, fallback: number[]) { return color || fallback; },
  };
  installWebGLHelpers(context, "sceneWebGLPackClusterLights");
  context.lights = Array.from({ length: 9 }, (_, index) => light(index, index === 0 ? "directional" : "point"));
  const packed = vm.runInNewContext("sceneWebGLPackClusterLights(globalThis.lights, false)", context) as any;
  assert.equal(packed.lightCount, 9);
  assert.deepEqual(Array.from(packed.lightData.slice(0, 12)), [0, 2, 3, 12, 1, 0.5, 0.25, 1, 0, -1, 0, 1]);
  assert.deepEqual(Array.from(packed.clusterData.slice(0, 4)), [0, 9, 0, 0]);
  assert.deepEqual(Array.from(packed.clusterData.slice(4, 13)), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test("PBR draw path binds RGBA32F clustered data only for the selected clustered variant", () => {
  assert.match(webglSource, /lightingMode === "clustered" \? sceneWebGLClusteredPBRFragment/);
  assert.match(webglSource, /sceneWebGLSelectClusterLights\(gl, bundle && bundle\.lights\)/);
  assert.match(webglSource, /sceneWebGLBindClusterLights\(gl, targetUniforms/);
  assert.match(webglSource, /gl\.texImage2D\(gl\.TEXTURE_2D, 0, gl\.RGBA32F/);
  assert.match(webglSource, /scenePBRFinalizeBaseProgram\(gl, compiled, lightingMode === "clustered"\)/);
});

export {};
