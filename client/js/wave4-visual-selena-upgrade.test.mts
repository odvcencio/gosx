import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readBootstrapAuthoredSources } from "./built-runtime.mts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

function sourceBySymbol(needle: string) {
  const hit = readBootstrapAuthoredSources().find((src: string) => typeof src === "string" && src.includes(needle));
  assert.ok(hit, `expected bootstrap authored source containing ${needle}`);
  return ts.transpileModule(hit, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}
function findSourceBySymbol(needle: string) {
  const hit = readBootstrapAuthoredSources().find((src: string) => typeof src === "string" && src.includes(needle));
  if (!hit) return null;
  return ts.transpileModule(hit, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function extractFunction(src: string, name: string) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `expected function ${name} in source`);
  let i = src.indexOf("{", start);
  assert.ok(i >= 0, `expected opening brace for ${name}`);
  let depth = 0;
  for (let p = i; p < src.length; p += 1) {
    const ch = src[p];
    const next = src[p + 1] || "";
    if (ch === "/" && next === "/") { const e = src.indexOf("\n", p); p = e < 0 ? src.length : e; continue; }
    if (ch === "/" && next === "*") { const e = src.indexOf("*/", p + 2); p = e < 0 ? src.length : e + 1; continue; }
    if (ch === "'" || ch === '"' || ch === "`") {
      p += 1;
      while (p < src.length && src[p] !== ch) { if (src[p] === "\\") p += 1; p += 1; }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) return src.slice(start, p + 1); }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadFunctions(ctx: any, src: string, names: string[]) {
  for (const name of names) vm.runInContext(extractFunction(src, name), ctx);
}
function loadFunctionsIfPresent(ctx: any, src: string | null, names: string[]) {
  if (!src) return;
  for (const name of names) {
    if (src.includes(`function ${name}(`)) vm.runInContext(extractFunction(src, name), ctx);
  }
}

// Cache backing stores may be declared beside the functions that use them.
// Load plain top-level `var name = new Map()` declarations (type annotations
// stripped) so extracted functions can reach their cache in the sandbox.
function loadTopLevelMapCaches(ctx: any, src: string): void {
  const decl = /^[ \t]*var\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=\n]+)?=\s*new Map\(\s*\)\s*;/gm;
  const seen = new Set<string>();
  let hit: RegExpExecArray | null;
  while ((hit = decl.exec(src)) !== null) {
    const name = hit[1];
    if (seen.has(name)) continue;
    seen.add(name);
    vm.runInContext(`var ${name} = new Map();`, ctx);
  }
}

function collectMapCaches(ctx: any, fn: UnknownFn): Array<Map<unknown, unknown>> {
  const out: Array<Map<unknown, unknown>> = [];
  const seen = new Set<unknown>();
  const consider = (value: unknown): void => {
    if (value instanceof Map && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  };
  for (const value of Object.values(ctx)) consider(value);
  for (const value of Object.values(fn as unknown as Record<string, unknown>)) consider(value);
  return out;
}

function makeSandbox(warnings: string[]): any {
  const sandbox: any = {
    console: {
      warn: (...args: any[]) => { warnings.push(args.join(" ")); },
      log: () => {},
      error: (...args: any[]) => { warnings.push(args.join(" ")); },
    },
    Math, Number, String, Boolean, Array, Object, Map, Set, WeakMap,
    Float32Array, Int32Array, Uint32Array, Uint8Array, JSON,
    sceneNumber(v: any, d: any) { const n = Number(v); return Number.isFinite(n) ? n : d; },
    sceneBool(v: any, d: any) { return v == null ? d : !!v; },
    sceneIsPlainObject(v: any) { return Boolean(v && typeof v === "object" && !Array.isArray(v)); },
    sceneObjectKey(v: any) { return v == null ? "" : String(v); },
    sceneColorRGBA(v: any, fallback: any) {
      if (Array.isArray(v)) return [v[0] ?? 1, v[1] ?? 1, v[2] ?? 1, v[3] ?? 1];
      return fallback || [1, 1, 1, 1];
    },
    sceneSelenaMaterialLayout(material: any) { return material && material.shaderLayout ? material.shaderLayout : null; },
    sceneSelenaMaterialValue(m: any, n: string) { return m?.customUniforms?.[n] ?? m?.[n]; },
    window: {},
  };
  sandbox.globalThis = sandbox;
  return vm.createContext(sandbox);
}

type UnknownFn = (...args: any[]) => any;

function getFn(ctx: any, name: string): UnknownFn {
  const fn: unknown = ctx[name];
  assert.equal(typeof fn, "function", `expected loaded function ${name}`);
  return fn as UnknownFn;
}

function assertClose(actual: readonly number[], expected: readonly number[], label: string): void {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-6, `${label}[${i}]: ${actual[i]} !== ${expected[i]}`);
  }
}

interface GlCall { method: string; args: readonly unknown[] }

class RecordingGL {
  readonly calls: GlCall[] = [];
  private record(method: string, args: readonly unknown[]): void { this.calls.push({ method, args }); }
  uniform1f(loc: unknown, v: number): void { this.record("uniform1f", [loc, v]); }
  uniform2f(loc: unknown, x: number, y: number): void { this.record("uniform2f", [loc, x, y]); }
  uniform3f(loc: unknown, x: number, y: number, z: number): void { this.record("uniform3f", [loc, x, y, z]); }
  uniform4f(loc: unknown, x: number, y: number, z: number, w: number): void { this.record("uniform4f", [loc, x, y, z, w]); }
  uniform1i(loc: unknown, v: number): void { this.record("uniform1i", [loc, v]); }
  uniform1ui(loc: unknown, v: number): void { this.record("uniform1ui", [loc, v]); }
  uniform1iv(loc: unknown, v: Int32Array): void { this.record("uniform1iv", [loc, v]); }
  uniform1uiv(loc: unknown, v: Uint32Array): void { this.record("uniform1uiv", [loc, v]); }
  uniform1fv(loc: unknown, v: Float32Array): void { this.record("uniform1fv", [loc, v]); }
  uniform2fv(loc: unknown, v: Float32Array): void { this.record("uniform2fv", [loc, v]); }
  uniform3fv(loc: unknown, v: Float32Array): void { this.record("uniform3fv", [loc, v]); }
  uniform4fv(loc: unknown, v: Float32Array): void { this.record("uniform4fv", [loc, v]); }
  uniformMatrix3fv(loc: unknown, transpose: boolean, v: unknown): void { this.record("uniformMatrix3fv", [loc, transpose, v]); }
  uniformMatrix4fv(loc: unknown, transpose: boolean, v: unknown): void { this.record("uniformMatrix4fv", [loc, transpose, v]); }
  last(method: string): GlCall {
    const hit = [...this.calls].reverse().find((c: GlCall) => c.method === method);
    if (!hit) { throw new Error(`expected a ${method} call, saw: ${this.calls.map((c: GlCall) => c.method).join(", ")}`); }
    return hit;
  }
}

function loadWebGLUpload(ctx: any): UnknownFn {
  const src: string = readSceneRendererBackendSrc("webgl") as string;
  loadTopLevelMapCaches(ctx, src);
  const names: string[] = [
    "sceneSelenaUploadUniform",
    "sceneSelenaUploadUniformArray",
    "sceneSelenaUploadScalar",
    "sceneWebGLSelenaUploadUniformArrayImpl",
    "sceneWebGLSelenaIntValue",
    "sceneWebGLSelenaUploadIntScalar",
    "sceneWebGLSelenaUploadUintScalar",
    "sceneWebGLSelenaUploadHexColor",
    "sceneWebGLSelenaDecodeHexColor",
    "sceneWebGLSelenaColorComponents",
    "sceneWebGLSelenaElementComponents",
  ];
  const parts: string[] = names.map((name: string) => extractFunction(src, name));
  vm.runInContext(ts.transpileModule(parts.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  if (!src.includes("function sceneSelenaFloatCount(")) {
    loadFunctions(ctx, sourceBySymbol("function sceneSelenaFloatCount"), ["sceneSelenaFloatCount"]);
  } else {
    vm.runInContext(ts.transpileModule(extractFunction(src, "sceneSelenaFloatCount"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  }
  return getFn(ctx, "sceneSelenaUploadUniform");
}

test("WebGL2 upload: int/bool scalars via uniform1i and int/bool arrays via uniform1iv (Int32Array)", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const upload = loadWebGLUpload(ctx);
  const gl = new RecordingGL();
  const loc: object = { name: "u" };

  upload(gl, loc, "int", -7, 1);
  assert.deepEqual(gl.last("uniform1i").args, [loc, -7], "int scalar -7");
  upload(gl, loc, "int", 3.9, 1);
  assert.deepEqual(gl.last("uniform1i").args, [loc, 3], "int scalar truncates toward zero");
  upload(gl, loc, "bool", true, 1);
  assert.deepEqual(gl.last("uniform1i").args, [loc, 1], "bool true scalar");
  upload(gl, loc, "bool", false, 1);
  assert.deepEqual(gl.last("uniform1i").args, [loc, 0], "bool false scalar");
  upload(gl, loc, "bool", "true", 1);
  assert.deepEqual(gl.last("uniform1i").args, [loc, 1], "bool 'true' scalar");
  upload(gl, loc, "int", [-11], 1);
  assert.deepEqual(gl.last("uniform1i").args, [loc, -11], "int scalar read from a one-element array");

  upload(gl, loc, "int", [-3, 12], 2);
  const ints = gl.last("uniform1iv").args[1];
  assert.ok(ints instanceof Int32Array, "int array payload is an Int32Array");
  assert.deepEqual(Array.from(ints as Int32Array), [-3, 12], "int array [-3, 12]");
  upload(gl, loc, "bool", [true, false, 1, 0], 4);
  const bools = gl.last("uniform1iv").args[1];
  assert.ok(bools instanceof Int32Array, "bool array payload is an Int32Array");
  assert.deepEqual(Array.from(bools as Int32Array), [1, 0, 1, 0], "bool array [true, false, 1, 0]");
});

test("WebGL2 upload: uint scalars via uniform1ui and uint arrays via uniform1uiv (Uint32Array)", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const upload = loadWebGLUpload(ctx);
  const gl = new RecordingGL();
  const loc: object = { name: "u" };

  upload(gl, loc, "uint", 0x80000005, 1);
  assert.deepEqual(gl.last("uniform1ui").args, [loc, 2147483653], "uint scalar above the signed range");
  upload(gl, loc, "uint", -1, 1);
  assert.deepEqual(gl.last("uniform1ui").args, [loc, 4294967295], "uint scalar -1 wraps to 2^32-1");
  upload(gl, loc, "uint", [9], 1);
  assert.deepEqual(gl.last("uniform1ui").args, [loc, 9], "uint scalar read from a one-element array");

  upload(gl, loc, "uint", [0x80000005, 3, -2], 3);
  const uints = gl.last("uniform1uiv").args[1];
  assert.ok(uints instanceof Uint32Array, "uint array payload is a Uint32Array");
  assert.deepEqual(Array.from(uints as Uint32Array), [2147483653, 3, 4294967294], "uint array words");
});

test("WebGL2 upload: hex color scalars for vec3 and vec4 (#rgb/#rgba/#rrggbb/#rrggbbaa)", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const upload = loadWebGLUpload(ctx);
  const gl = new RecordingGL();
  const loc: object = { name: "u" };
  const g = 128 / 255;

  const vec3Cases: Array<[string, number[]]> = [
    ["#f00", [1, 0, 0]],
    ["#0f08", [0, 1, 0]],
    ["#ff8000", [1, g, 0]],
    ["#FF8000", [1, g, 0]],
    ["#ff800080", [1, g, 0]],
  ];
  for (const [hex, expected] of vec3Cases) {
    upload(gl, loc, "vec3", hex, 1);
    assertClose(gl.last("uniform3f").args.slice(1) as number[], expected, `vec3 ${hex}`);
  }
  const vec4Cases: Array<[string, number[]]> = [
    ["#f00", [1, 0, 0, 1]],
    ["#f008", [1, 0, 0, 136 / 255]],
    ["#ff8000", [1, g, 0, 1]],
    ["#ff800040", [1, g, 0, 64 / 255]],
  ];
  for (const [hex, expected] of vec4Cases) {
    upload(gl, loc, "vec4", hex, 1);
    assertClose(gl.last("uniform4f").args.slice(1) as number[], expected, `vec4 ${hex}`);
  }
  upload(gl, loc, "vec3", ["#00ff00"], 1);
  assertClose(gl.last("uniform3f").args.slice(1) as number[], [0, 1, 0], "vec3 one-element hex array");
  upload(gl, loc, "vec4", ["#0000ff80"], 0);
  assertClose(gl.last("uniform4f").args.slice(1) as number[], [0, 0, 1, 128 / 255], "vec4 one-element hex array, default count");
});

test("WebGL2 upload: hex color arrays for vec3 and vec4, flat numeric arrays unchanged", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const upload = loadWebGLUpload(ctx);
  const gl = new RecordingGL();
  const loc: object = { name: "u" };
  const g = 128 / 255;

  upload(gl, loc, "vec3", ["#f00", "#00ff00", "#0000ff80"], 3);
  const v3 = gl.last("uniform3fv").args[1];
  assert.ok(v3 instanceof Float32Array, "vec3 hex array payload is a Float32Array");
  assertClose(Array.from(v3 as Float32Array), [1, 0, 0, 0, 1, 0, 0, 0, 1], "vec3 hex array (#rrggbbaa alpha dropped)");

  upload(gl, loc, "vec4", ["#f008", "#ff8000"], 2);
  const v4 = gl.last("uniform4fv").args[1];
  assert.ok(v4 instanceof Float32Array, "vec4 hex array payload is a Float32Array");
  assertClose(Array.from(v4 as Float32Array), [1, 0, 0, 136 / 255, 1, g, 0, 1], "vec4 hex array (#rgba alpha kept, #rrggbb alpha padded)");

  upload(gl, loc, "vec3", [1, 2, 3, 4, 5, 6], 2);
  assertClose(Array.from(gl.last("uniform3fv").args[1] as Float32Array), [1, 2, 3, 4, 5, 6], "flat numeric vec3 array still uploads flat");

  upload(gl, loc, "vec3", [[1, 0.5, 0], [0, 0.25, 1]], 2);
  assertClose(Array.from(gl.last("uniform3fv").args[1] as Float32Array), [1, 0.5, 0, 0, 0.25, 1], "nested numeric vec3 array");

  const decode = getFn(ctx, "sceneWebGLSelenaDecodeHexColor");
  assert.equal(decode(255), null, "hex decoder rejects non-strings");
  assert.equal(decode(null), null, "hex decoder rejects null");
  assert.equal(decode(["#f00"]), null, "hex decoder rejects arrays");
  assert.equal(decode("#xyz"), null, "hex decoder rejects non-hex digits");
  assert.equal(decode("#ff001"), null, "hex decoder rejects 5-digit forms");
  assert.equal(decode("#ff00123"), null, "hex decoder rejects 7-digit forms");
});

// ---------------------------------------------------------------- WebGPU packing

function loadWebGPUPacking(ctx: any): { writeField: UnknownFn; writeArray: UnknownFn; uniformDefault: UnknownFn } {
  const src = sourceBySymbol("function sceneSelenaWriteUniformField");
  loadTopLevelMapCaches(ctx, src);
  loadFunctions(ctx, src, [
    "sceneSelenaFloatCount",
    "sceneSelenaWriteTypedWord",
    "sceneSelenaScalar",
    "sceneSelenaDecodeHexColor",
    "sceneSelenaColorComponents",
    "sceneSelenaElementComponents",
    "sceneSelenaWriteArrayUniformField",
    "sceneSelenaWriteUniformField",
    "sceneSelenaUniformDefault",
  ]);
  loadFunctionsIfPresent(ctx, src, [
    "sceneSelenaUniformDefMap",
    "sceneSelenaBuildUniformDefMap",
    "sceneSelenaUniformDefaultsMap",
  ]);
  return { writeField: getFn(ctx, "sceneSelenaWriteUniformField"), writeArray: getFn(ctx, "sceneSelenaWriteArrayUniformField"), uniformDefault: getFn(ctx, "sceneSelenaUniformDefault") };
}

test("WebGPU packing: hex scalars decode #rgb/#rgba/#rrggbb/#rrggbbaa for vec3 and vec4", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const { writeField } = loadWebGPUPacking(ctx);
  const scalar = { count: 1 };
  const g = 128 / 255;

  const pack3 = (value: unknown): number[] => {
    const buf = new Float32Array(4);
    writeField(buf, 0, "vec3", value, scalar);
    return Array.from(buf.slice(0, 3));
  };
  assertClose(pack3("#f00"), [1, 0, 0], "vec3 #rgb");
  assertClose(pack3("#0f08"), [0, 1, 0], "vec3 #rgba (alpha dropped)");
  assertClose(pack3("#ff8000"), [1, g, 0], "vec3 #rrggbb");
  assertClose(pack3("#ff800080"), [1, g, 0], "vec3 #rrggbbaa (alpha dropped)");
  assertClose(pack3(["#00ff00"]), [0, 1, 0], "vec3 one-element hex array");

  const pack4 = (value: unknown): number[] => {
    const buf = new Float32Array(4);
    writeField(buf, 0, "vec4", value, scalar);
    return Array.from(buf);
  };
  assertClose(pack4("#f00"), [1, 0, 0, 1], "vec4 #rgb (alpha padded to 1)");
  assertClose(pack4("#f008"), [1, 0, 0, 136 / 255], "vec4 #rgba");
  assertClose(pack4("#FF8000"), [1, g, 0, 1], "vec4 #rrggbb uppercase");
  assertClose(pack4("#ff800040"), [1, g, 0, 64 / 255], "vec4 #rrggbbaa");

  assertClose(pack3([1, 0.5, 0]), [1, 0.5, 0], "numeric vec3 is not reinterpreted as hex");
  assertClose(pack3("#gggggg"), [0, 0, 0], "invalid hex string packs zeros, not NaN");
  assertClose(pack3("red"), [0, 0, 0], "named color string packs zeros");

  const decode = getFn(ctx, "sceneSelenaDecodeHexColor");
  const components = getFn(ctx, "sceneSelenaColorComponents");
  assert.equal(decode(0xff8000), null, "hex decoder guards typeof value === 'string' (number)");
  assert.equal(decode(null), null, "hex decoder guards typeof value === 'string' (null)");
  assert.equal(decode(["#f00"]), null, "hex decoder guards typeof value === 'string' (array)");
  assert.equal(components(255, 3), null, "color components reject non-strings");
  assertClose(decode("#ff800040") as number[], [1, g, 0, 64 / 255], "decoder expands #rrggbbaa");
});

test("WebGPU packing: hex arrays respect element stride and numeric arrays stay flat", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const { writeField, writeArray } = loadWebGPUPacking(ctx);
  const g = 128 / 255;

  const tight = new Float32Array(8);
  writeField(tight, 0, "vec3", ["#f00", "#00f"], { count: 2 });
  assertClose(Array.from(tight.slice(0, 6)), [1, 0, 0, 0, 0, 1], "tight vec3 hex array");

  const strided = new Float32Array(8);
  writeField(strided, 0, "vec3", ["#f00", "#00f"], { count: 2, stride: 16 });
  assertClose(Array.from(strided), [1, 0, 0, 0, 0, 0, 1, 0], "vec3 hex array on a 16-byte stride leaves padding at zero");

  const v4 = new Float32Array(8);
  writeArray(v4, 0, "vec4", ["#f008", "#ff8000"], 2, 16);
  assertClose(Array.from(v4), [1, 0, 0, 136 / 255, 1, g, 0, 1], "vec4 hex array via the array writer");

  const flat = new Float32Array(8);
  writeField(flat, 0, "vec3", [1, 2, 3, 4, 5, 6], { count: 2 });
  assertClose(Array.from(flat.slice(0, 6)), [1, 2, 3, 4, 5, 6], "flat numeric vec3 array");

  const nested = new Float32Array(8);
  writeField(nested, 0, "vec4", [[1, 0, 0, 1], "#ff800040"], { count: 2, stride: 16 });
  assertClose(Array.from(nested), [1, 0, 0, 1, 1, g, 0, 64 / 255], "mixed nested numeric and hex vec4 elements");

  const invalid = new Float32Array(8);
  writeField(invalid, 0, "vec3", ["#zzzzzz", "#f00"], { count: 2 });
  assertClose(Array.from(invalid.slice(0, 6)), [0, 0, 0, 1, 0, 0], "invalid hex element packs zeros, valid sibling still decodes");
});

// ------------------------------------------- typed-view reuse and def memoization

test("WebGPU packing: int/uint/bool writes reuse the same f32._i32 / f32._u32 typed views", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const { writeField, writeArray } = loadWebGPUPacking(ctx);
  type ViewBuffer = Float32Array & { _i32?: Int32Array; _u32?: Uint32Array };
  const buf = new Float32Array(8) as ViewBuffer;
  const scalar = { count: 1 };
  const asInts = (b: Float32Array): Int32Array => new Int32Array(b.buffer, b.byteOffset, b.length);
  const asUints = (b: Float32Array): Uint32Array => new Uint32Array(b.buffer, b.byteOffset, b.length);

  writeField(buf, 0, "int", -7, scalar);
  const i32First = buf._i32;
  assert.ok(i32First instanceof Int32Array, "first int write installs an Int32Array view");
  assert.equal(i32First?.[0], -7, "int view holds -7");
  assert.equal(asInts(buf)[0], -7, "buffer holds -7 as int32");
  writeField(buf, 0, "int", 42, scalar);
  assert.equal(buf._i32, i32First, "second int write reuses the same Int32Array instance");
  assert.equal(asInts(buf)[0], 42, "reused int view holds the new value 42");
  writeField(buf, 0, "int", 3.9, scalar);
  assert.equal(buf._i32, i32First, "third int write still reuses the same Int32Array instance");
  assert.equal(asInts(buf)[0], 3, "int write truncates toward zero");

  writeArray(buf, 0, "int", [-11, 12], 2, 4);
  assert.equal(buf._i32, i32First, "int array write reuses the same Int32Array instance");
  assert.deepEqual([asInts(buf)[0], asInts(buf)[1]], [-11, 12], "int array words land in the buffer");

  writeField(buf, 2, "uint", 0x80000005, scalar);
  const u32First = buf._u32;
  assert.ok(u32First instanceof Uint32Array, "first uint write installs a Uint32Array view");
  assert.equal(u32First?.[2], 2147483653, "uint view holds 0x80000005");
  writeField(buf, 2, "uint", 9, scalar);
  assert.equal(buf._u32, u32First, "second uint write reuses the same Uint32Array instance");
  assert.equal(asUints(buf)[2], 9, "reused uint view holds the new value 9");
  writeField(buf, 2, "uint", -1, scalar);
  assert.equal(buf._u32, u32First, "third uint write still reuses the same Uint32Array instance");
  assert.equal(asUints(buf)[2], 4294967295, "uint -1 wraps to 2^32-1 in the reused view");

  writeField(buf, 3, "bool", true, scalar);
  const boolView = buf._u32 ?? buf._i32;
  assert.ok(boolView instanceof Uint32Array || boolView instanceof Int32Array, "bool write installs a typed view");
  assert.equal(asUints(buf)[3], 1, "bool true packs as 1");
  writeField(buf, 3, "bool", false, scalar);
  assert.equal(buf._u32 ?? buf._i32, boolView, "bool write reuses the same typed-view instance");
  assert.equal(asUints(buf)[3], 0, "bool false packs as 0 in the reused view");
  writeField(buf, 3, "bool", true, scalar);
  assert.equal(buf._u32 ?? buf._i32, boolView, "repeated bool writes keep reusing the same instance");
  assert.equal(asUints(buf)[3], 1, "bool true packs as 1 again");
  assert.equal(buf._i32, i32First, "bool writes do not replace the int view");
  assert.equal(buf._u32, u32First, "uint view instance is stable across bool writes");

  const backing = new Float32Array(8);
  const offset = new Float32Array(backing.buffer, 8, 4) as ViewBuffer;
  writeField(offset, 1, "int", -5, scalar);
  const offsetView = offset._i32;
  assert.ok(offsetView instanceof Int32Array, "offset buffer gets its own Int32Array view");
  assert.equal(asInts(backing)[3], -5, "offset int view writes at the byte offset, not the buffer start");
  writeField(offset, 1, "int", 6, scalar);
  assert.equal(offset._i32, offsetView, "offset buffer reuses its own view on the second write");
  assert.equal(asInts(backing)[3], 6, "offset view holds the updated value");

  const other = new Float32Array(4) as ViewBuffer;
  writeField(other, 0, "int", 77, scalar);
  assert.ok(other._i32 instanceof Int32Array, "a second buffer installs its own view");
  assert.notEqual(other._i32, i32First, "views are not shared across buffers");
  assert.equal(asInts(other)[0], 77, "second buffer holds its own value");
  assert.equal(asInts(buf)[0], -11, "writing the second buffer does not disturb the first");
});

test("WebGPU packing: uniform defaults memoize into _gosxDefMap for O(1) lookup", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const { uniformDefault } = loadWebGPUPacking(ctx);

  const roughnessValues: number[] = [0.8];
  const tintValues: number[] = [1, 0, 0];
  const countValues: number[] = [3];
  const defaults: Array<{ name: string; values: number[] }> = [
    { name: "roughness", values: roughnessValues },
    { name: "tint", values: tintValues },
    { name: "count", values: countValues },
  ];
  const layout: any = { uniformBlock: { defaults } };

  assert.equal(uniformDefault(layout, "tint"), tintValues, "lookup returns the declared default values array");
  assert.deepEqual(uniformDefault(layout, "roughness"), [0.8], "roughness default");
  assert.equal(uniformDefault(layout, "missing"), undefined, "unknown name has no default");

  const holders: any[] = [layout, layout.uniformBlock, defaults];
  const holder: any = holders.find((c: any) => c && c._gosxDefMap instanceof Map);
  assert.ok(holder, "a _gosxDefMap memo is stored on the layout");
  const memo: Map<unknown, unknown> = holder._gosxDefMap as Map<unknown, unknown>;
  assert.equal(memo.size, 3, "memo holds one entry per declared default");
  assert.equal(memo.get("roughness"), roughnessValues, "memo maps roughness to its values array");
  assert.equal(memo.get("tint"), tintValues, "memo maps tint to its values array");
  assert.equal(memo.get("count"), countValues, "memo maps count to its values array");

  assert.equal(uniformDefault(layout, "count"), countValues, "repeat lookup returns the memoized values");
  assert.equal(holder._gosxDefMap, memo, "the same memo instance is reused across lookups");

  defaults[0] = { name: "roughness", values: [0.1] };
  defaults.push({ name: "late", values: [9] });
  assert.equal(uniformDefault(layout, "roughness"), roughnessValues, "memoized lookup does not rescan mutated defaults");
  assert.equal(uniformDefault(layout, "late"), undefined, "defaults added after memoization are not picked up by a rescan");
  assert.equal(holder._gosxDefMap, memo, "memo instance is unchanged after mutated-defaults lookups");
});

// ------------------------------------------------------------- hex color cache

function generatedHexColors(count: number): Array<{ hex: string; expected: number[] }> {
  const out: Array<{ hex: string; expected: number[] }> = [];
  for (let i = 0; i < count; i += 1) {
    const n = (i * 7919) % 0xffffff;
    const hex = `#${n.toString(16).padStart(6, "0")}`;
    out.push({ hex, expected: [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255] });
  }
  return out;
}

test("WebGPU packing: bounded hex cache stays accurate past capacity and across #rgb/#rgba and vec3/vec4", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const { writeField } = loadWebGPUPacking(ctx);
  const decode = getFn(ctx, "sceneSelenaDecodeHexColor");
  const components = getFn(ctx, "sceneSelenaColorComponents");
  const scalar = { count: 1 };

  const colors = generatedHexColors(300);
  assert.ok(new Set(colors.map((c: { hex: string }) => c.hex)).size > 260, "generated colors exceed the cache capacity");
  for (const { hex, expected } of colors) {
    assertClose(decode(hex) as number[], expected, `decode ${hex} past capacity`);
  }
  for (const index of [0, 1, 17, 127, 128, 255, 256, 257, 299]) {
    const c = colors[index];
    assertClose(decode(c.hex) as number[], c.expected, `re-decode ${c.hex} after eviction churn`);
  }
  const caches = collectMapCaches(ctx, decode);
  for (const cache of caches) {
    assert.ok(cache.size <= 256, `hex cache stays bounded at 256 entries, saw ${cache.size}`);
  }

  assertClose(decode("#f00") as number[], [1, 0, 0], "#rgb decodes to three components");
  assertClose(components("#f00", 4) as number[], [1, 0, 0, 1], "#rgb as vec4 pads alpha to 1");
  const afterVec4 = decode("#f00") as number[];
  assertClose(afterVec4, [1, 0, 0], "#rgb decode is unchanged after a vec4 read");
  assert.equal(afterVec4.length, 3, "vec4 read does not grow the cached #rgb entry");
  assertClose(components("#f00", 3) as number[], [1, 0, 0], "#rgb as vec3 drops alpha");
  assertClose(decode("#f008") as number[], [1, 0, 0, 136 / 255], "#rgba decodes to four components");
  assertClose(components("#f008", 3) as number[], [1, 0, 0], "#rgba as vec3 drops its alpha");
  assertClose(decode("#f008") as number[], [1, 0, 0, 136 / 255], "#rgba decode is unchanged after a vec3 read");
  assertClose(components("#ff8000", 4) as number[], [1, 128 / 255, 0, 1], "#rrggbb as vec4 pads alpha");
  assertClose(decode("#ff8000") as number[], [1, 128 / 255, 0], "#rrggbb decode is unchanged after a vec4 read");

  const mutable = components("#0f08", 4) as number[];
  mutable[3] = 0.999;
  assertClose(components("#0f08", 4) as number[], [0, 1, 0, 136 / 255], "mutating a returned vec4 does not contaminate the cache");
  assertClose(decode("#0f08") as number[], [0, 1, 0, 136 / 255], "#rgba entry survives caller mutation of a vec4 copy");

  const pack3 = (value: unknown): number[] => {
    const buf = new Float32Array(4);
    writeField(buf, 0, "vec3", value, scalar);
    return Array.from(buf.slice(0, 3));
  };
  const pack4 = (value: unknown): number[] => {
    const buf = new Float32Array(4);
    writeField(buf, 0, "vec4", value, scalar);
    return Array.from(buf);
  };
  assertClose(pack4("#f00"), [1, 0, 0, 1], "packed vec4 #rgb");
  assertClose(pack3("#f00"), [1, 0, 0], "packed vec3 #rgb after vec4");
  assertClose(pack3("#f008"), [1, 0, 0], "packed vec3 #rgba after vec4");
  assertClose(pack4("#f008"), [1, 0, 0, 136 / 255], "packed vec4 #rgba after vec3");
  for (const index of [3, 200, 256, 299]) {
    const c = colors[index];
    assertClose(pack3(c.hex), c.expected, `packed vec3 ${c.hex} after churn`);
    assertClose(pack4(c.hex), [...c.expected, 1], `packed vec4 ${c.hex} after churn`);
  }
});

test("WebGL2 upload: bounded hex cache stays accurate past capacity and across vec3/vec4", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const upload = loadWebGLUpload(ctx);
  const gl = new RecordingGL();
  const loc: object = { name: "u" };
  const decode = getFn(ctx, "sceneWebGLSelenaDecodeHexColor");
  const components = getFn(ctx, "sceneWebGLSelenaColorComponents");

  const colors = generatedHexColors(300);
  for (const { hex, expected } of colors) {
    upload(gl, loc, "vec3", hex, 1);
    assertClose(gl.last("uniform3f").args.slice(1) as number[], expected, `vec3 upload ${hex} past capacity`);
  }
  for (const index of [0, 42, 255, 256, 299]) {
    const c = colors[index];
    upload(gl, loc, "vec4", c.hex, 1);
    assertClose(gl.last("uniform4f").args.slice(1) as number[], [...c.expected, 1], `vec4 upload ${c.hex} after churn`);
    upload(gl, loc, "vec3", c.hex, 1);
    assertClose(gl.last("uniform3f").args.slice(1) as number[], c.expected, `vec3 upload ${c.hex} after vec4`);
  }
  const caches = collectMapCaches(ctx, decode);
  for (const cache of caches) {
    assert.ok(cache.size <= 256, `hex cache stays bounded at 256 entries, saw ${cache.size}`);
  }

  upload(gl, loc, "vec4", "#f00", 1);
  assertClose(gl.last("uniform4f").args.slice(1) as number[], [1, 0, 0, 1], "vec4 #rgb padded");
  const shortAfterVec4 = decode("#f00") as number[];
  assertClose(shortAfterVec4, [1, 0, 0], "#rgb decode unchanged after vec4 upload");
  assert.equal(shortAfterVec4.length, 3, "vec4 upload does not grow the cached #rgb entry");
  assertClose(components("#f008", 3) as number[], [1, 0, 0], "#rgba as vec3 drops alpha");
  assertClose(decode("#f008") as number[], [1, 0, 0, 136 / 255], "#rgba decode unchanged after vec3 read");
  upload(gl, loc, "vec3", "#f008", 1);
  assertClose(gl.last("uniform3f").args.slice(1) as number[], [1, 0, 0], "vec3 upload #rgba drops alpha");
  upload(gl, loc, "vec4", "#f008", 1);
  assertClose(gl.last("uniform4f").args.slice(1) as number[], [1, 0, 0, 136 / 255], "vec4 upload #rgba keeps alpha");
});

// ------------------------------------------------------- multi-target resolution

test("sceneResolveMaterialUniforms resolves post:/instanced:/points:/particles:/model:/material: and plain mesh ids", () => {
  const warnings: string[] = [];
  const ctx = makeSandbox(warnings);
  const resolveSrc = sourceBySymbol("function sceneResolveMaterialUniforms");
  loadFunctions(ctx, resolveSrc, ["sceneResolveMaterialUniforms"]);
  loadFunctionsIfPresent(ctx, findSourceBySymbol("function sceneMaterialLookup"), ["sceneMaterialLookup"]);

  const rockUniforms: Record<string, unknown> = { roughness: 0.8 };
  const heroUniforms: Record<string, unknown> = { tint: "red" };
  const state: any = {
    materials: [{ id: "mat1", name: "rock", customUniforms: rockUniforms }],
    objects: new Map<string, any>([
      ["hero", { id: "hero", customUniforms: heroUniforms }],
      ["sidekick", { id: "sidekick", material: "rock" }],
      ["bare", { id: "bare" }],
    ]),
    postEffects: [{ name: "grade", uniforms: { gain: 1 } }],
    instancedMeshes: [{ id: "im1", customUniforms: { scale: 1 } }],
    instancedGLBMeshes: [{ id: "glb1", customUniforms: { pieces: 2 } }],
    points: [{ id: "pts1", customUniforms: { size: 2 } }],
    computeParticles: [{ id: "cp1", renderUniforms: { rate: 1 } }],
    particles: [{ id: "legacy1", customUniforms: { rate: 3 } }],
    models: [{ id: "model1", customUniforms: { tint: "body" } }, { id: "bare-model" }],
  };
  const resolve = getFn(ctx, "sceneResolveMaterialUniforms");
  const bag = (target: string): Record<string, unknown> => {
    const out = resolve(state, target);
    assert.ok(out && typeof out === "object", `${target} resolves to a live uniforms bag`);
    return out as Record<string, unknown>;
  };

  assert.equal(bag("post:grade"), state.postEffects[0].uniforms, "post:<name> returns the post effect uniforms bag");
  assert.equal(bag("instanced:im1"), state.instancedMeshes[0].customUniforms, "instanced:<id>");
  assert.equal(bag("instanced:glb1"), state.instancedGLBMeshes[0].customUniforms, "instanced:<id> falls back to instanced GLB meshes");
  assert.equal(bag("points:pts1"), state.points[0].customUniforms, "points:<id>");
  assert.equal(bag("particles:cp1"), state.computeParticles[0].renderUniforms, "particles:<id> returns the live renderUniforms bag");
  assert.equal(bag("particles:legacy1"), state.particles[0].customUniforms, "particles:<id> falls back to authored particles");
  assert.equal(bag("model:model1"), state.models[0].customUniforms, "model:<id>");
  assert.equal(bag("material:rock"), rockUniforms, "material:<name>");
  assert.equal(bag("hero"), heroUniforms, "plain mesh id returns the object's own bag");
  assert.equal(bag("sidekick"), rockUniforms, "plain mesh id follows a named material reference");

  const bare = bag("bare");
  assert.equal(bare, state.objects.get("bare").customUniforms, "plain mesh id creates the bag when absent");
  assert.equal(bag("bare"), bare, "created bag is stable across calls");
  const bareModel = bag("model:bare-model");
  assert.equal(bag("model:bare-model"), bareModel, "model bag is created once and reused");

  bag("post:grade").gain = 2.5;
  assert.equal(state.postEffects[0].uniforms.gain, 2.5, "writes through the resolved bag are live");

  assert.equal(resolve(state, "post:missing"), null, "unknown post target");
  assert.equal(resolve(state, "material:missing"), null, "unknown material target");
  assert.equal(resolve(state, "model:missing"), null, "unknown model target");
  assert.equal(resolve(state, "missing"), null, "unknown plain mesh id");
  assert.equal(resolve(state, "post:"), null, "empty suffix");
  assert.equal(resolve(null, "hero"), null, "null state");
});

// ------------------------------------------------------------ scene transitions

interface TransitionCommand { kind: number; objectId?: string; data?: unknown }
interface SampledCommand { kind: number; objectId?: string; data?: Record<string, unknown> }
type PrepareFn = (from: readonly TransitionCommand[], to: readonly TransitionCommand[]) => { sample: (t: number) => readonly SampledCommand[] };

let preparePromise: Promise<PrepareFn> | undefined;

async function loadPrepare(): Promise<PrepareFn> {
  if (!preparePromise) {
    preparePromise = (async (): Promise<PrepareFn> => {
      interface MotionLike { prepareSceneTransition?: unknown; registerProgramFeature?: (record: unknown, spec: unknown) => void }
      const motion: MotionLike = { registerProgramFeature: () => undefined };
      const win: { __gosx: { motion: MotionLike } } = { __gosx: { motion } };
      const g = globalThis as unknown as { window?: unknown };
      g.window = win;
      try {
        await import("../runtime/motion/scene.ts");
      } catch {
        // Fall through to the vm load below.
      }
      if (typeof motion.prepareSceneTransition !== "function") {
        const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../runtime/motion/scene.ts");
        const src = fs.readFileSync(file, "utf8");
        const sandbox: Record<string, unknown> = {
          window: win, console, Math, Number, String, Boolean, Array, Object, Map, Set, JSON,
          TextEncoder, RangeError, TypeError, Symbol, WeakMap,
        };
        vm.runInContext(src, vm.createContext(sandbox));
      }
      assert.equal(typeof motion.prepareSceneTransition, "function", "prepareSceneTransition loaded from the motion scene module");
      return motion.prepareSceneTransition as PrepareFn;
    })();
  }
  return preparePromise;
}

test("scene transitions accept every command kind 0..19 (including 16..19)", async () => {
  const prepare = await loadPrepare();
  for (let kind = 0; kind <= 19; kind += 1) {
    const needsId = kind <= 4 || kind === 18;
    const from: TransitionCommand = needsId ? { kind, objectId: "obj", data: { value: 0 } } : { kind, data: { value: 0 } };
    const to: TransitionCommand = needsId ? { kind, objectId: "obj", data: { value: 10 } } : { kind, data: { value: 10 } };
    const plan = prepare([from], [to]);
    const mid = plan.sample(0.5);
    assert.equal(mid.length, 1, `kind ${kind} produces one sampled command`);
    assert.equal(mid[0].kind, kind, `kind ${kind} is preserved`);
    assert.equal(plan.sample(0)[0].data?.value, 0, `kind ${kind} starts at the from value`);
    assert.equal(plan.sample(1)[0].data?.value, 10, `kind ${kind} ends at the to value`);
  }

  const generic = prepare([{ kind: 6, data: { value: 0 } }], [{ kind: 6, data: { value: 10 } }]);
  assert.equal(generic.sample(0.5)[0].data?.value, 5, "a generic kind lerps numeric data");

  assert.throws(() => prepare([{ kind: 20, data: {} }], []), /invalid command/, "kind 20 is rejected");
  assert.throws(() => prepare([{ kind: -1, data: {} }], []), /invalid command/, "negative kind is rejected");
  assert.throws(() => prepare([{ kind: 1.5, data: {} }], []), /invalid command/, "fractional kind is rejected");
});

test("scene transitions: kind 18 (and kinds 0..4) require objectId", async () => {
  const prepare = await loadPrepare();
  assert.doesNotThrow(
    () => prepare([{ kind: 18, objectId: "obj", data: { value: 0 } }], [{ kind: 18, objectId: "obj", data: { value: 1 } }]),
    "kind 18 with objectId is accepted",
  );
  assert.throws(
    () => prepare([{ kind: 18, data: { value: 0 } }], [{ kind: 18, data: { value: 1 } }]),
    /invalid command/,
    "kind 18 without objectId is rejected",
  );
  for (const kind of [16, 17, 19]) {
    assert.doesNotThrow(
      () => prepare([{ kind, data: { value: 0 } }], [{ kind, data: { value: 1 } }]),
      `kind ${kind} does not require objectId`,
    );
  }
  assert.throws(() => prepare([{ kind: 4, data: { value: 0 } }], []), /invalid command/, "kind 4 without objectId is rejected");
});

test("scene transitions: target, attachment and shape stay discrete while other keys lerp", async () => {
  const prepare = await loadPrepare();
  const plan = prepare(
    [{ kind: 3, objectId: "obj", data: { target: "alpha", attachment: "hand", shape: "box", value: 0 } }],
    [{ kind: 3, objectId: "obj", data: { target: "beta", attachment: "foot", shape: "sphere", value: 10 } }],
  );
  const start = plan.sample(0)[0].data ?? {};
  assert.equal(start.target, "alpha");
  assert.equal(start.attachment, "hand");
  assert.equal(start.shape, "box");

  const mid = plan.sample(0.5)[0].data ?? {};
  assert.equal(mid.target, "alpha", "target holds the from value until the end");
  assert.equal(mid.attachment, "hand", "attachment holds the from value until the end");
  assert.equal(mid.shape, "box", "shape holds the from value until the end");
  assert.equal(mid.value, 5, "non-discrete numeric keys lerp alongside discrete ones");

  const end = plan.sample(1)[0].data ?? {};
  assert.equal(end.target, "beta");
  assert.equal(end.attachment, "foot");
  assert.equal(end.shape, "sphere");
  assert.equal(end.value, 10);
});

test("scene transitions: #rrggbb hex lerps on any non-discrete key; other strings stay discrete", async () => {
  const prepare = await loadPrepare();
  const plan = prepare(
    [{ kind: 6, objectId: "obj", data: { groundColor: "#000000", emissiveColor: "#FF0000", label: "#f00" } }],
    [{ kind: 6, objectId: "obj", data: { groundColor: "#ffffff", emissiveColor: "#0000ff", label: "#00f" } }],
  );
  assert.equal(plan.sample(0)[0].data?.groundColor, "#000000", "from endpoint is exact");
  assert.equal(plan.sample(1)[0].data?.groundColor, "#ffffff", "to endpoint is exact");

  const mid = plan.sample(0.5)[0].data ?? {};
  assert.equal(mid.groundColor, "#808080", "groundColor #rrggbb lerps per channel");
  assert.equal(mid.emissiveColor, "#800080", "emissiveColor #rrggbb lerps per channel (uppercase input, lowercase output)");
  assert.equal(mid.label, "#f00", "short hex is not a #rrggbb value and stays discrete");

  const quarter = plan.sample(0.25)[0].data ?? {};
  assert.equal(quarter.groundColor, "#404040", "hex lerp follows the same progress");
});
