"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ts = require("../runtime/node_modules/typescript");
const { transpileRuntimeSource } = require("./runtime-source.ts");

type FunctionDeclaration = import("../runtime/node_modules/typescript").FunctionDeclaration;

function transpileScene3DSource(file: string, source = fs.readFileSync(path.join(__dirname, file), "utf8")) {
  if (file.endsWith("/optional-chunks.ts")) source = fs.readFileSync(path.join(__dirname, "../runtime/generated/scene-chunks.ts"), "utf8") + "\n" + source;
  if (/\/(script-loader|optional-chunks)\.ts$/.test(file)) source = fs.readFileSync(path.join(__dirname, "../runtime/host/compatibility.ts"), "utf8") + "\n" + source;
  return transpileRuntimeSource(file, source);
}

// Exercise private helpers with the same host bindings as the shipped leaf.
function sceneFactoryProbe(file: string, factory: string, probe: string, host: string | null = "globalThis") {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const declaration = tree.statements.find((node): node is FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === factory);
  const result = declaration?.body!.statements.findLast(ts.isReturnStatement);
  if (!result) throw new Error("missing factory return in " + file);
  const offset = result.getStart(tree);
  return transpileScene3DSource(file, source.slice(0, offset) + probe + "\n" + source.slice(offset))
    + (host === null ? "" : "\n" + factory + "(" + host + ");");
}

function sceneControlFormsProbe(probe: string) {
  return sceneFactoryProbe("bootstrap-src/scene3d-control-forms.ts", "createSceneControlForms", probe);
}

// The core source as one text, with the crowd batch code that ships in the
// crowd chunk (17c) back in its place, for tests that evaluate sections of it.
function readSceneCoreSource() {
  const read = (name: string) => fs.readFileSync(path.join(__dirname, "bootstrap-src", name), "utf8");
  let core = read("10-runtime-scene-core.ts");
  const start = core.indexOf("  // The node a batch hangs from");
  const end = core.indexOf("\n  }\n", start) + "\n  }\n".length;
  const parent = core.slice(start, end);
  core = core.slice(0, start) + core.slice(end);
  const batches = read("17c-scene-crowd-batch.ts")
    .replace("  // Returns true when the world matrix", () => parent + "\n  // Returns true when the world matrix");
  const at = core.indexOf("  function appendSceneObjectsToBundle(");
  return core.slice(0, at) + batches + "\n" + core.slice(at);
}

// The files of runtime/scene3d from first to last in the build order of a chunk.
// gltf.ts, mount-webgl.ts, deformable-wgpu.ts and mount.ts each have their parts there.
function sceneFileRange(chunk: string, first: string, last: string): string[] {
  const { chunks } = JSON.parse(fs.readFileSync(path.join(__dirname, "bootstrap-src/chunks.json"), "utf8"));
  const names = chunks.find((entry: { name: string }) => entry.name === chunk).sources
    .map((source: string) => path.basename(source));
  if (!names.includes(first) || !names.includes(last)) throw new Error(`${chunk} lacks ${first} or ${last}`);
  return names.slice(names.indexOf(first), names.indexOf(last) + 1);
}
const sceneGLTFFiles = sceneFileRange("bootstrap-feature-scene3d-gltf.js", "gltf-decoder.ts", "gltf.ts");
const sceneMountWebGLFiles = sceneFileRange("bootstrap-feature-scene3d.js", "mount-webgl.ts", "mount-adaptive-quality.ts");
const sceneDeformableFiles = sceneFileRange("bootstrap-feature-scene3d-deformable.js", "deformable-nedo-shaders.ts", "deformable-wgpu.ts");
const sceneMountFiles = sceneFileRange("bootstrap-feature-scene3d.js", "mount-wasm-motion.ts", "mount.ts");
const readSceneFiles = (names: string[]) => names
  .map((name) => fs.readFileSync(path.join(__dirname, "../runtime/scene3d", name), "utf8")).join("\n");
const readSceneGLTFSource = () => readSceneFiles(sceneGLTFFiles);

// The WebGL mount as one text, with the record code that ships in the model
// chunk (mount-model-live.ts) back in its place.
function readSceneMountWebGLSource() {
  const read = (name: string) => fs.readFileSync(path.join(__dirname, "../runtime/scene3d", name), "utf8");
  let mount = readSceneFiles(sceneMountWebGLFiles);
  let moved = read("mount-model-live.ts");
  const before = (text: string, name: string) => {
    let at = text.indexOf("function " + name + "(");
    at = text.lastIndexOf("\n", at) + 1;
    while (text.slice(text.lastIndexOf("\n", at - 2) + 1).startsWith("  //")) at = text.lastIndexOf("\n", at - 2) + 1;
    return at;
  };
  const ownsStart = before(mount, "sceneOwns");
  const ownsEnd = mount.indexOf("\n  }\n", ownsStart) + "\n  }\n".length;
  const owns = mount.slice(ownsStart, ownsEnd);
  mount = mount.slice(0, ownsStart) + mount.slice(ownsEnd);
  const register = before(moved, "sceneRegisterModelAnimationRecord");
  moved = moved.slice(0, register) + owns + "\n" + moved.slice(register);
  const rigid = before(moved, "sceneStaticModelHydrationKey");
  const camera = before(mount, "sceneApplyCameraLiveEvent");
  const hydrate = before(mount, "hydrateSceneStateModels") - 0;
  return mount.slice(0, camera) + moved.slice(before(moved, "sceneModelRootNodes"), rigid)
    + mount.slice(camera, hydrate) + moved.slice(rigid) + "\n" + mount.slice(hydrate);
}

const shared = module.exports = { sceneGLTFFiles, sceneMountWebGLFiles, sceneDeformableFiles, sceneMountFiles, readSceneFiles, readSceneGLTFSource,
  readSceneMountWebGLSource, readSceneCoreSource, transpileScene3DSource, sceneFactoryProbe, sceneControlFormsProbe };
export type Exports = typeof shared;
// What an ES module can import from this CommonJS file by name.
declare module "./scene3d-test-source.ts" {
  export const readSceneMountWebGLSource: Exports["readSceneMountWebGLSource"];
  export const readSceneCoreSource: Exports["readSceneCoreSource"];
  export const transpileScene3DSource: Exports["transpileScene3DSource"];
  export const sceneFactoryProbe: Exports["sceneFactoryProbe"];
  export const sceneControlFormsProbe: Exports["sceneControlFormsProbe"];
}
