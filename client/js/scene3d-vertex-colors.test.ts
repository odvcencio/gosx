"use strict";
// Vertex colors (COLOR_0) of a mesh. asset-ext.ts rewrites the renderer's own PBR
// shaders for them, alone or together with the second UV set. glslang compiles and
// links each program, and the draw hooks run against a fake context.

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { rendererConstants } = require("./scene3d-shader-constants.ts");

const ts = require("../runtime/node_modules/typescript");
const extSource = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "asset-ext.ts"), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

interface ShaderVariant { vertex(source: string): string; fragment(source: string): string }
interface ProgramInfo { program: { id: string }; attributes?: { position?: number } }
interface Mesh {
  id?: string; skin?: object; retainedGeometry?: boolean; directVertices?: boolean; vertexCount?: number;
  uvs1?: Float32Array; colors?: Float32Array; vertices?: { uvs1?: Float32Array; colors?: Float32Array };
}
type Material = Record<string, unknown>;
interface Creators {
  many?: boolean;
  usable(info: ProgramInfo | null): ProgramInfo | null;
  lobes?(gl: object, material: Material): boolean;
  lobeFragment?(source: string, on: boolean): string;
  [kind: string]: unknown;
}
type DirectBind = (name: string, location: number, width: number) => boolean;
interface Uploads { createBuffer(d: { size: number }): object; queue: { writeBuffer(b: object, offset: number, data: Float32Array): void } }
interface UV1 {
  use(gl: object, obj: Mesh, material: Material, kind: boolean | string, creators: Creators): ProgramInfo | null;
  bind(gl: object, program: object, obj: Mesh, material: Material, direct?: DirectBind): void;
  dispose(gl: object): void;
  gpuWanted(obj: Mesh, material: Material): string;
  gpuBind(device: Uploads, pass: object, obj: Mesh, slot: number, owner: object | undefined, code: string): boolean;
  gpuDispose(device: Uploads): void;
}

function loadExt(): { uv1: UV1 } {
  const window: { __gosx_scene3d_asset_ext?: { uv1: UV1 } } = {};
  vm.runInNewContext(extSource, { window, WeakMap, Object, Map, Math, GPUBufferUsage: { VERTEX: 32, COPY_DST: 8 } });
  return window.__gosx_scene3d_asset_ext!;
}

const MAPS = { occlusionTexCoord: 1 };
const COLORS = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, .5]);
const UVS1 = new Float32Array(6);

// A context whose draws record what each attribute reads.
function fakeGL() {
  const calls: (string | number)[][] = [];
  return {
    ARRAY_BUFFER: 1, FLOAT: 2, DYNAMIC_DRAW: 3, calls,
    getAttribLocation: (_p: object, name: string) => name === "a_uv1" ? 8 : 9,
    getUniformLocation: (_p: object, name: string) => ({ name }),
    uniform1i: (at: { name: string }, value: number) => calls.push(["uniform", at.name, value]),
    createBuffer: () => (calls.push(["createBuffer"]), {}),
    deleteBuffer: () => calls.push(["deleteBuffer"]),
    deleteProgram: () => calls.push(["deleteProgram"]),
    deleteShader: () => {}, bindBuffer: () => {}, enableVertexAttribArray: () => {},
    bufferData: (_t: number, data: Float32Array) => calls.push(["upload", data.length]),
    vertexAttribPointer: (at: number, width: number) => calls.push(["pointer", at, width]),
  };
}

// Builders that name what they built: the kind of program, and whether its
// shaders carry the second UV set, the colors and the lobe maps.
const VERTEX = "out vec2 v_uv;\nflat out vec4 v_instanceColor;\nvoid main() {\n  v_uv = a_uv;\n  gl_Position = u_projectionMatrix * p;\n}";
const FRAGMENT = "in vec2 v_uv;\nflat in vec4 v_instanceColor;";
function builders(built: string[], extra: Partial<Creators> = {}): Creators {
  const creators: Creators = { usable: info => info, lobes: () => false, lobeFragment: source => source + "\nLOBES", ...extra };
  for (const kind of ["base", "skinned", "instanced", "crowd", "motion"]) {
    creators[kind] = (_gl: object, _detail: boolean, variant: ShaderVariant): ProgramInfo => {
      const vertex = variant.vertex(VERTEX), fragment = variant.fragment(FRAGMENT);
      const colors = vertex.includes("in vec4 a_color0;");
      assert.equal(colors, !fragment.includes("flat in vec4 v_instanceColor"), "both stages blend the color between corners, or neither");
      const id = [kind, vertex.includes("a_uv1") && "uv1", colors && "colors", fragment.includes("LOBES") && "lobes"].filter(Boolean).join(" ");
      built.push(id);
      return { program: { id } };
    };
  }
  return creators;
}

test("each kind of draw gets a program of its own for the streams that its mesh carries", () => {
  const { uv1 } = loadExt();
  const gl = fakeGL();
  const built: string[] = [];
  const creators = builders(built);
  const id = (obj: Mesh, material: Material, kind: boolean | string) => uv1.use(gl, obj, material, kind, creators)?.program.id;
  for (const [kind, name] of [[false, "base"], [true, "skinned"], ["instanced", "instanced"], ["crowd", "crowd"], ["motion", "motion"]] as const) {
    for (let frame = 0; frame < 2; frame++) {
      assert.equal(id({ colors: COLORS }, {}, kind), name + " colors");
      assert.equal(id({ uvs1: UVS1 }, MAPS, kind), name + " uv1");
      assert.equal(id({ uvs1: UVS1, colors: COLORS }, MAPS, kind), name + " uv1 colors");
    }
  }
  assert.equal(built.length, 15, "a later frame builds nothing");
  assert.equal(id({}, MAPS, false), undefined);
  assert.equal(id({ colors: COLORS }, { detail: {} }, false), undefined, "detail materials keep their program");
  for (const authored of ["customVertex", "customFragment", "shaderBackend"]) {
    assert.equal(id({ colors: COLORS }, { [authored]: "x" }, false), undefined, authored);
  }
});

test("lobe maps and many lights get programs of their own", () => {
  const { uv1 } = loadExt();
  const gl = fakeGL();
  const built: string[] = [];
  const creators = builders(built, { lobes: (_gl, material) => Boolean(material.sheen) });
  const obj = { colors: COLORS };
  uv1.use(gl, obj, {}, false, creators);
  uv1.use(gl, obj, { sheen: 1 }, false, creators);
  assert.deepEqual(built, ["base colors", "base colors lobes"]);
  // The renderer sets many while the scene has more lights than the plain shader takes.
  creators.many = true;
  uv1.use(gl, obj, {}, false, creators);
  uv1.use(gl, obj, {}, "instanced", creators);
  creators.many = false;
  uv1.use(gl, obj, {}, false, creators);
  uv1.use(gl, obj, {}, "instanced", creators);
  assert.deepEqual(built.slice(2), ["base colors", "instanced colors"]);
});

test("a mesh with too few colors, or none, draws as before", () => {
  const { uv1 } = loadExt();
  const gl = fakeGL();
  const creators = builders([]);
  for (const obj of [{}, { colors: undefined }, { vertexCount: 4, colors: COLORS }, { vertices: { colors: COLORS } }] as Mesh[]) {
    assert.equal(uv1.use(gl, obj, {}, false, creators), null);
    assert.equal(uv1.gpuWanted(obj, {}), "");
  }
  for (const own of [{ directVertices: true }, { retainedGeometry: true }]) {
    const obj = { ...own, vertexCount: 3, vertices: { colors: COLORS } };
    assert.equal(uv1.use(gl, obj, {}, false, creators)?.program.id, "base colors");
    assert.equal(uv1.gpuWanted(obj, {}), "c");
  }
  assert.equal(uv1.gpuWanted({ uvs1: UVS1, colors: COLORS }, { occlusionTexCoord: 1, emissiveTexCoord: 1 }), "oec");
  assert.equal(uv1.gpuWanted({ colors: COLORS }, { detail: {} }), "");
  assert.equal(uv1.gpuWanted({ colors: COLORS }, { customFragmentWGSL: "x" }), "");
});

test("bind uploads the streams that the renderer doesn't keep, once the program has linked", () => {
  const { uv1 } = loadExt();
  const gl = fakeGL();
  let linked = false;
  const info: ProgramInfo = { program: { id: "linking" }, get attributes() { return linked ? { position: 0 } : {}; } };
  const creators = { ...builders([]), base: () => info };
  const obj = { uvs1: UVS1, colors: COLORS };
  uv1.use(gl, obj, MAPS, false, creators);
  uv1.bind(gl, info.program, obj, MAPS);
  assert.deepEqual(gl.calls, [], "a location would wait for the link");
  linked = true;
  uv1.bind(gl, info.program, obj, MAPS);
  assert.deepEqual(gl.calls, [["uniform", "u_occlusionUV1", 1], ["uniform", "u_emissiveUV1", 0],
    ["createBuffer"], ["upload", 6], ["pointer", 8, 2], ["createBuffer"], ["upload", 12], ["pointer", 9, 4]]);
  gl.calls.length = 0;
  const kept: (string | number)[][] = [];
  uv1.bind(gl, info.program, obj, MAPS, (...stream) => (kept.push(stream), stream[0] === "colors"));
  assert.deepEqual(kept, [["uvs1", 8, 2], ["colors", 9, 4]]);
  assert.deepEqual(gl.calls.slice(2), [["upload", 6], ["pointer", 8, 2]], "the renderer bound the colors itself");
  gl.calls.length = 0;
  uv1.bind(gl, { id: "default" }, obj, MAPS);
  assert.deepEqual(gl.calls, [], "other programs have no such inputs");
  uv1.dispose(gl);
  assert.deepEqual(gl.calls.map(call => call[0]).sort(), ["deleteBuffer", "deleteBuffer", "deleteProgram"]);
});

test("a mesh with new arrays in every frame keeps one GPU buffer for each stream", () => {
  const { uv1 } = loadExt();
  const alive = new Set<object>();
  let made = 0;
  const writes: number[][] = [];
  const slots: number[][] = [];
  const device: Uploads = {
    createBuffer: () => { const buffer = { destroy: () => alive.delete(buffer) }; made++; alive.add(buffer); return buffer; },
    queue: { writeBuffer: (_b, _o, data) => writes.push(Array.from(data)) },
  };
  const pass = { setVertexBuffer: (slot: number, _b: object, offset: number, size: number) => slots.push([slot, offset, size]) };
  for (let frame = 0; frame < 5; frame++) {
    const obj = { id: "baked", uvs1: UVS1.slice(), colors: COLORS.slice() };
    assert.equal(uv1.gpuBind(device, pass, obj, 4, undefined, "oc"), true);
  }
  assert.equal(made, 2);
  assert.deepEqual(slots.slice(-2), [[4, 0, 24], [5, 0, 48]]);
  assert.deepEqual(writes.at(-1), Array.from(COLORS));
  assert.equal(uv1.gpuBind(device, pass, { id: "baked", colors: COLORS }, 4, undefined, "c"), true);
  assert.deepEqual(slots.at(-1), [4, 0, 48], "colors alone take the first free slot");
  uv1.gpuDispose(device);
  assert.equal(alive.size, 0);
});

const SOURCES = ["SCENE_PBR_VERTEX_SOURCE", "SCENE_PBR_SKINNED_VERTEX_SOURCE", "SCENE_PBR_INSTANCED_VERTEX_SOURCE",
  "SCENE_PBR_CROWD_VERTEX_SOURCE", "SCENE_PBR_CROWD_MOTION_VERTEX_SOURCE"];

test("every rewritten program compiles and links under glslang", (t: import("node:test").TestContext) => {
  if (spawnSync("glslangValidator", ["--version"]).status !== 0) { t.skip("glslangValidator unavailable"); return; }
  const { uv1 } = loadExt();
  const constant = rendererConstants([...SOURCES, "SCENE_PBR_FRAGMENT_SOURCE"]);
  const variants: Record<string, ShaderVariant> = {};
  const capture = (name: string) => ({ ...builders([]), base: (_g: object, _d: boolean, variant: ShaderVariant) => (variants[name] = variant, { program: { id: name } }) });
  uv1.use(fakeGL(), { colors: COLORS }, {}, false, capture("colors"));
  uv1.use(fakeGL(), { uvs1: UVS1, colors: COLORS }, MAPS, false, capture("colors and second UV set"));
  assert.equal(Object.keys(variants).length, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-vertex-colors-"));
  try {
    for (const [name, variant] of Object.entries(variants)) {
      const frag = path.join(dir, "color.frag");
      fs.writeFileSync(frag, variant.fragment(constant("SCENE_PBR_FRAGMENT_SOURCE")));
      for (const source of SOURCES) {
        // The bundle build takes the spaces out of the shaders.
        for (const packed of [false, true]) {
          const text = constant(source);
          const vertex = variant.vertex(packed ? text.replace(/ ?= ?/g, "=") : text);
          const label = `${name}, ${source}${packed ? ", packed" : ""}`;
          assert.equal(vertex.split("v_instanceColor *= a_color0;").length, 2, label + " multiplies the color once");
          const vert = path.join(dir, "color.vert");
          fs.writeFileSync(vert, vertex);
          const linked = spawnSync("glslangValidator", ["-l", vert, frag], { encoding: "utf8" });
          assert.equal(linked.status, 0, label + ": " + linked.stdout + linked.stderr);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
