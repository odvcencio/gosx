"use strict";

// Shared behavioral probe for the WebGL PBR base-uniform cache.
//
// Production (client/runtime/scene3d/webgl-lit-uniforms.ts) no longer spells uniform
// lookups as `gl.getUniformLocation(program, "u_<name>")` literals in the
// cache record. Instead scenePBRCacheBaseUniforms lists bare field names,
// scenePBRProgramLocations / scenePBRUniformLocations look each one up as
// "u_" + name, and scenePBRTagUBOs annotates the returned record. Tests must
// therefore execute the real transpiled cache path against a recording GL
// boundary (the pattern proven in scene3d-material-specular.test.ts) rather
// than matching obsolete source literals.
//
// This helper slices the three production functions between explicit markers
// from the supplied WebGL source, transpiles them, and runs
// scenePBRCacheBaseUniforms against a mock GL whose getUniformLocation
// records every looked-up name and returns "loc:<name>". Callers assert on
// the real returned slots and the recorded lookups, which is equivalent to
// (and stronger than) matching a source literal: it proves the field is
// cached and looked up under exactly the u_-prefixed shader name.

const path = require("node:path");
const vm = require("node:vm");

const ts = require("node:module").createRequire(path.join(__dirname, "..", "runtime", "package.json"))("typescript");

function sliceBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error("start marker located: " + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end <= start) throw new Error("end marker located after start: " + endMarker);
  return source.slice(start, end);
}

// Execute the real transpiled scenePBRCacheBaseUniforms from `source`
// (the WebGL backend source text used by the calling test) against a
// recording mock GL. Returns { uniforms, lookedUp } where uniforms maps each
// cached field name to its mock location and lookedUp lists every name the
// production code passed to getUniformLocation, in order.
function probeBaseUniformLocations(source: string) {
  const production = [
    sliceBetween(source, "function scenePBRProgramLocations", "function scenePBRBuildProgram"),
    sliceBetween(source, "function scenePBRUniformLocations", "function scenePBRSubmitInitialProgram"),
    sliceBetween(source, "function scenePBRCacheBaseUniforms", "function scenePBRCustomUniformName"),
  ].join("\n");
  const transpiled = ts.transpileModule(production, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const context = vm.createContext({ console });
  // scenePBRTagUBOs only annotates the returned record; identity here keeps
  // the real location lookup under test unchanged.
  vm.runInContext("scenePBRTagUBOs = (gl, program, uniforms) => uniforms;", context);
  // It binds a uniform block and caches no location.
  vm.runInContext("sceneWebGLShadowAtlasBlock = () => {};", context);
  vm.runInContext(transpiled, context, { filename: "webgl-uniform-locations.js" });

  const lookedUp: string[] = [];
  const gl = {
    getUniformLocation: (program: object, name: string) => { lookedUp.push(name); return "loc:" + name; },
    getAttribLocation: (program: object, name: string) => { throw new Error("attribute lookup must not run"); },
  };
  context.__gl = gl;
  context.__program = { name: "program" };
  const uniforms: Record<string, string> = vm.runInContext("scenePBRCacheBaseUniforms(__gl, __program)", context);
  return { uniforms, lookedUp };
}

// Assert, behaviorally, that each named field is cached by the real
// scenePBRCacheBaseUniforms and looked up exclusively via its u_-prefixed
// shader name. `absentNames` (optional) asserts those shader names are
// never looked up at all (e.g. the removed u_dielectricF0).
function assertBaseUniformLocations(assert: import("node:assert/strict").PlainAssert, source: string, names: string[], absentNames?: string[]) {
  const { uniforms, lookedUp } = probeBaseUniformLocations(source);
  for (const name of names) {
    assert.strictEqual(uniforms[name], "loc:u_" + name, name + " cached via u_" + name);
    assert.strictEqual(lookedUp.includes(name), false, name + " must not be looked up bare");
    assert.strictEqual(lookedUp.includes("u_" + name), true, "u_" + name + " looked up");
  }
  for (const name of absentNames || []) {
    assert.strictEqual(lookedUp.includes(name), false, name + " must not be looked up");
    assert.strictEqual(lookedUp.includes("u_" + name), false, "u_" + name + " must not be looked up");
  }
  return { uniforms, lookedUp };
}

const shared = module.exports = { probeBaseUniformLocations, assertBaseUniformLocations };
export type Exports = typeof shared;
