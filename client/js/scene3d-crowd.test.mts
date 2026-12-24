// Environment.Crowds runtime (crowd*.ts): Go layout parity, instance packing,
// the baked bone palette, mesh winding, crowd frames and the clock offset,
// block culling and level of detail, and the composed shaders, which Naga and
// glslangValidator check when they are installed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { createContext } = require("./runtime-test-harness.ts");
const read = (name: string) => fs.readFileSync(new URL("../runtime/scene3d/" + name, import.meta.url), "utf8");
const transpile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const sources = ["crowd-layout.ts", "crowd-rig.ts", "crowd-state.ts", "crowd-glsl.ts", "crowd-wgsl.ts", "crowd.ts"];
const code = sources.map((name) => transpile(read(name))).join("\n");
const fixture: CrowdFixture = JSON.parse(fs.readFileSync(new URL("./testdata/scene3d-crowd-fixture.json", import.meta.url), "utf8"));

interface CrowdSeat {
  index: number; seat: number; section: number; stand: number; row: number;
  x: number; y: number; z: number; yaw: number; wave: number; seed: number;
  color: number; accent: number; prop: number; variant: number; phase: number; eagerness: number;
}
interface CrowdSection { id: string; stand: number; colors: string[]; accents: string[]; fill: number; rimFill?: number; standing?: boolean; }
interface CrowdFan { height: number; skinTones: string[]; legs: string; }
// A normalized scene.Crowd, with the fields that these tests read or change.
interface CrowdIR {
  id: string; seats: number; rotation?: number; shadeVariation?: number;
  sections: CrowdSection[]; fan: CrowdFan; lod: { fullPixels: number; lowPixels: number; maxFull: number };
}

// testdata/scene3d-crowd-fixture.json: what the Go side computed.
interface GoSeat {
  Index: number; Seat: number; Section: number; Stand: number; Row: number; Position: { x?: number; y?: number; z?: number };
  Yaw: number; Wave: number; Seed: number; Color: number; Accent: number; Prop: number; Variant: number; Phase: number; Eagerness: number;
}
interface GoFrameSection {
  Section: number; From: string; To: string; BlendStart: number; Blend: number; ExcitementFrom: number; ExcitementTo: number;
  ExcitementStart: number; ExcitementRamp: number; Rate: number; Epoch: number; Jitter: number; Synced: boolean; Props: boolean;
}
interface GoFrame {
  Crowd: string; Now: number; Sections: GoFrameSection[]; Waves: { Start: number; Speed: number }[];
  Palettes: { Section: number; Colors: string[]; Accents?: string[] }[];
}
interface CrowdFixture {
  crowds: { ir: CrowdIR; seats: GoSeat[]; count: number; digest: number }[];
  frame: string; frameFields: GoFrame; hashes: Record<string, number>;
  actions: { Action: string; Index: number; Cycle: number; Beat: number }[];
}

interface CrowdPack {
  count: number; mismatch: boolean; records: Uint8Array; sectionFans: Uint32Array;
  blocks: Uint32Array; spheres: Float32Array; props: number; propRecords: Uint8Array; propBlocks: Uint32Array;
}
interface CrowdBake { width: number; height: number; data: Float32Array; clips: Float32Array; }
interface CrowdMesh { vertices: Uint8Array; indices: Uint16Array; vertexCount: number; indexCount: number; bodyIndexCount: number; }
interface CrowdPose { root: number[]; angles: number[][]; }
interface CrowdStore { sections: Float32Array; waves: Float32Array; version: number; lastNow: number; fans?: Uint32Array; }
interface CrowdView { viewProj: Float32Array; proj: Float32Array; camera: { x: number; y: number; z: number }; height: number; }
interface CrowdLevels { loudness: number; sections: { id: string; action: string; excitement: number; fans: number }[]; }
interface DecodedCrowdFrame {
  crowd: string; now: number; sections: Required<CrowdFrameSection>[]; waves: CrowdFrameWave[]; replaceWaves: boolean;
  palettes: { section: number; colors: string[] | null; accents: string[] | null }[];
}
type CrowdMount = { id?: string; getAttribute(name: string): string | null };
interface CrowdRuntime {
  sceneCrowdLayout(ir: CrowdIR, emit: (seat: CrowdSeat) => void): number;
  sceneCrowdPack(ir: CrowdIR): CrowdPack;
  sceneCrowdHash(value: number): number;
  sceneCrowdBake(height: number): CrowdBake;
  sceneCrowdMeshes(height: number, figure?: string): CrowdMesh[];
  sceneCrowdSkinMatrices(pose: CrowdPose, height: number): Float64Array[];
  sceneCrowdActionPose(action: number, t: number): CrowdPose;
  sceneCrowdDecode(frame: Uint8Array): DecodedCrowdFrame;
  sceneCrowdApply(mount: CrowdMount, frame: Uint8Array): boolean;
  sceneCrowdStore(mount: CrowdMount, ir: CrowdIR): CrowdStore;
  sceneCrowdNoteClock(mount: CrowdMount, now: number): void;
  sceneCrowdSelect(gpu: { model?: Float32Array }, packed: CrowdPack, ir: CrowdIR, view: CrowdView): { ranges: number[][]; propRanges: number[][]; fans: number[] };
  sceneCrowdModel(ir: CrowdIR): Float32Array;
  sceneCrowdUniforms(ir: Pick<CrowdIR, "rotation" | "shadeVariation" | "sections"> & { fan: Partial<CrowdFan> }, store: Pick<CrowdStore, "waves">,
    bake: Pick<CrowdBake, "clips">, model: Float32Array, now: number, out: Float32Array): Float32Array;
  sceneCrowdInitialSections(ir: CrowdIR): Float32Array;
  sceneCrowdLevels(mount: CrowdMount, crowdID: string): CrowdLevels | null;
  sceneCrowdFragmentGLSL(pbr: string): string;
  sceneCrowdFragmentWGSL(pbr: string): string;
  sceneCrowdVertexWGSL(frameStructs: string, shade?: boolean): string;
  sceneCrowdShadeGLSL(text: string, shade: boolean): string;
  SCENE_CROWD_GLSL_VERTEX: string;
  SCENE_CROWD_ACTIONS: [name: string, cycle: number, beat: number][];
  SCENE_CROWD_SECTION_TEXELS: number;
  SCENE_CROWD_BLOCK_SEATS: number;
}

function runtime(extra = {}): { c: CrowdRuntime; window: object } {
  const window = {};
  const context = vm.createContext({ window, Math, Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array, Int8Array, ArrayBuffer, DataView,
    TextDecoder, Number, Array, Object, String, JSON, Error, TypeError, Map, Set, WeakMap, performance, ...extra });
  vm.runInContext(code + `
    globalThis.c = { sceneCrowdLayout, sceneCrowdPack, sceneCrowdHash, sceneCrowdBake, sceneCrowdMeshes, sceneCrowdSkinMatrices,
      sceneCrowdActionPose, sceneCrowdDecode, sceneCrowdApply, sceneCrowdStore, sceneCrowdNoteClock, sceneCrowdSelect, sceneCrowdModel,
      sceneCrowdUniforms, sceneCrowdInitialSections, sceneCrowdLevels, sceneCrowdFragmentGLSL, sceneCrowdFragmentWGSL, sceneCrowdVertexWGSL,
      SCENE_CROWD_GLSL_VERTEX, sceneCrowdShadeGLSL, SCENE_CROWD_ACTIONS, SCENE_CROWD_SECTION_TEXELS, SCENE_CROWD_BLOCK_SEATS };`, context);
  return { c: context.c, window };
}

function digest(seats: CrowdSeat[]) {
  let h = 2166136261 >>> 0;
  for (const s of seats) for (const v of [s.seat, s.section, s.row, s.seed, s.color, s.accent, s.prop, s.variant, s.phase, s.eagerness]) {
    let x = v >>> 0;
    for (let k = 0; k < 4; k++) { h = Math.imul((h ^ (x & 255)) >>> 0, 16777619) >>> 0; x >>>= 8; }
  }
  return h >>> 0;
}

function expand(c: CrowdRuntime, ir: CrowdIR) {
  const seats: CrowdSeat[] = [];
  const n = c.sceneCrowdLayout(ir, (seat) => seats.push({ ...seat }));
  return { n, seats };
}

const bowl = () => fixture.crowds.find((entry) => entry.ir.id === "bowl")!;

test("browser seats match scene.Crowd.Layout from the Go fixture", () => {
  const { c } = runtime();
  assert.equal(fixture.crowds.length, 2);
  for (const entry of fixture.crowds) {
    const { n, seats } = expand(c, entry.ir);
    assert.equal(n, entry.count, entry.ir.id + " seat count");
    assert.equal(entry.ir.seats, entry.count);
    assert.equal(digest(seats), entry.digest, entry.ir.id + " digest over every seat's integer fields");
    for (const want of entry.seats) {
      const got = seats[want.Index];
      for (const [a, b] of [["seat", "Seat"], ["section", "Section"], ["stand", "Stand"], ["row", "Row"], ["seed", "Seed"], ["color", "Color"], ["accent", "Accent"], ["prop", "Prop"], ["variant", "Variant"], ["phase", "Phase"], ["eagerness", "Eagerness"]] as const) {
        assert.equal(got[a], want[b], `${entry.ir.id} seat ${want.Index} ${a}`);
      }
      // Go and the browser share the arithmetic; trig may differ in the last bit.
      for (const [a, b] of [["x", want.Position.x || 0], ["y", want.Position.y || 0], ["z", want.Position.z || 0], ["yaw", want.Yaw], ["wave", want.Wave]] as const) {
        assert.ok(Math.abs(got[a] - b) < 1e-9, `${entry.ir.id} seat ${want.Index} ${a}: ${got[a]} vs ${b}`);
      }
    }
  }
});

test("a crowd frame Go encoded decodes to the same fields", () => {
  const { c } = runtime();
  const bytes = Uint8Array.from(Buffer.from(fixture.frame, "base64"));
  const got = c.sceneCrowdDecode(bytes), want = fixture.frameFields;
  assert.equal(got.crowd, want.Crowd);
  assert.equal(got.now, want.Now);
  assert.equal(got.sections.length, want.Sections.length);
  const names = c.SCENE_CROWD_ACTIONS.map((a) => a[0]);
  want.Sections.forEach((w, i) => {
    const g = got.sections[i];
    assert.equal(g.section, w.Section);
    assert.equal(names[g.from], w.From); assert.equal(names[g.to], w.To);
    for (const [a, b] of [["blendStart", "BlendStart"], ["blend", "Blend"], ["excitementFrom", "ExcitementFrom"], ["excitementTo", "ExcitementTo"], ["rate", "Rate"], ["epoch", "Epoch"], ["jitter", "Jitter"], ["excitementStart", "ExcitementStart"], ["excitementRamp", "ExcitementRamp"]] as const) {
      assert.ok(Math.abs(g[a] - w[b]) < 1e-5, `section ${w.Section} ${a}: ${g[a]} vs ${w[b]}`);
    }
    assert.equal(Boolean(g.flags & 1), w.Synced); assert.equal(Boolean(g.flags & 4), w.Props);
  });
  assert.equal(got.waves.length, 1);
  assert.ok(Math.abs(got.waves[0].start - want.Waves[0].Start) < 1e-5 && Math.abs(got.waves[0].speed - want.Waves[0].Speed) < 1e-6);
  assert.equal(got.palettes.length, want.Palettes.length);
  want.Palettes.forEach((p, i) => {
    assert.equal(got.palettes[i].section, p.Section);
    assert.deepEqual(Array.from(got.palettes[i].colors!), p.Colors);
    assert.deepEqual(got.palettes[i].accents ? Array.from(got.palettes[i].accents!) : null, p.Accents || null);
  });
});

test("hash and action table match the Go side", () => {
  const { c } = runtime();
  for (const [input, want] of Object.entries(fixture.hashes)) assert.equal(c.sceneCrowdHash(Number(input)), want, "hash " + input);
  assert.equal(c.SCENE_CROWD_ACTIONS.length, fixture.actions.length);
  fixture.actions.forEach((action, i) => {
    assert.equal(c.SCENE_CROWD_ACTIONS[i][0], action.Action);
    assert.equal(c.SCENE_CROWD_ACTIONS[i][1], action.Cycle);
    assert.equal(c.SCENE_CROWD_ACTIONS[i][2], action.Beat);
    assert.equal(action.Index, i);
  });
});

test("packing writes one record per fan and blocks that tile each section", () => {
  const { c } = runtime();
  const ir = bowl().ir;
  const packed = c.sceneCrowdPack(ir);
  const { seats } = expand(c, ir);
  assert.equal(packed.count, seats.length);
  assert.equal(packed.records.byteLength, seats.length * 32);
  assert.equal(packed.mismatch, false);
  const f32 = new Float32Array(packed.records.buffer, packed.records.byteOffset, seats.length * 8);
  const u16 = new Uint16Array(packed.records.buffer, packed.records.byteOffset, seats.length * 16);
  const u8 = packed.records;
  for (const i of [0, 1, 777, seats.length - 1]) {
    const s = seats[i];
    assert.equal(f32[i * 8], Math.fround(s.x)); assert.equal(f32[i * 8 + 3], Math.fround(s.yaw)); assert.equal(f32[i * 8 + 4], Math.fround(s.wave));
    assert.equal(u16[i * 16 + 10], s.section); assert.equal(u16[i * 16 + 11], s.phase);
    assert.deepEqual([u8[i * 32 + 24], u8[i * 32 + 25], u8[i * 32 + 26], u8[i * 32 + 27], u8[i * 32 + 28]], [s.color, s.accent, s.prop, s.variant, s.eagerness]);
  }
  let next = 0;
  for (let b = 0; b < packed.blocks.length / 3; b++) {
    const first = packed.blocks[b * 3], count = packed.blocks[b * 3 + 1], section = packed.blocks[b * 3 + 2];
    assert.equal(first, next, "blocks are contiguous");
    assert.ok(count >= 1 && count <= c.SCENE_CROWD_BLOCK_SEATS);
    const [x, y, z, r] = Array.from(packed.spheres.slice(b * 4, b * 4 + 4));
    for (let i = first; i < first + count; i++) {
      assert.equal(seats[i].section, section, "a block holds one section");
      assert.ok(Math.hypot(seats[i].x - x, seats[i].y - y, seats[i].z - z) <= r, "the sphere holds the fan");
    }
    next = first + count;
  }
  assert.equal(next, seats.length);
  // Prop holders: the same records in the same order, tiled by propBlocks.
  const holders = seats.filter((s) => s.prop);
  assert.equal(packed.props, holders.length);
  assert.ok(holders.length > seats.length * 0.05 && holders.length < seats.length * 0.15, "prop share " + holders.length / seats.length);
  let propNext = 0;
  for (let b = 0; b < packed.blocks.length / 3; b++) {
    const first = packed.blocks[b * 3], count = packed.blocks[b * 3 + 1], pf = packed.propBlocks[b * 2], pc = packed.propBlocks[b * 2 + 1];
    assert.equal(pf, propNext);
    assert.equal(pc, seats.slice(first, first + count).filter((s) => s.prop).length);
    propNext = pf + pc;
  }
  assert.equal(propNext, holders.length);
  const p32 = new Float32Array(packed.propRecords.buffer, packed.propRecords.byteOffset, holders.length * 8);
  assert.equal(p32[0], Math.fround(holders[0].x));
  assert.equal(packed.propRecords[(holders.length - 1) * 32 + 26], holders[holders.length - 1].prop);
  let fans = 0;
  for (const n of packed.sectionFans) fans += n;
  assert.equal(fans, seats.length);
});

test("the palette bakes every action as a closed loop of finite matrices", () => {
  const { c } = runtime();
  const bake = c.sceneCrowdBake(1.75);
  assert.equal(bake.width, 44);
  assert.equal(bake.height, 1 + 9 * 25);
  for (const v of bake.data) assert.ok(Number.isFinite(v));
  // Row 0, the bind pose, skins every joint with the identity.
  for (let j = 0; j < 11; j++) for (let e = 0; e < 16; e++) {
    assert.ok(Math.abs(bake.data[(j * 4) * 4 + e] - (e % 5 === 0 ? 1 : 0)) < 1e-6, `bind joint ${j} element ${e}`);
  }
  const rowOf = (a: number, i: number) => bake.clips[a * 4] + i;
  const texel = (row: number, j: number) => bake.data.subarray((row * bake.width + j * 4) * 4, (row * bake.width + j * 4) * 4 + 16);
  for (let a = 0; a < 8; a++) {
    assert.equal(bake.clips[a * 4 + 1], 24);
    for (let j = 0; j < 11; j++) assert.deepEqual(Array.from(texel(rowOf(a, 24), j)), Array.from(texel(rowOf(a, 0), j)), `action ${a} loops`);
  }
  // The hip moves: seated idle lowers it, a jump lifts it at mid-air.
  const hipY = (a: number, t: number) => c.sceneCrowdSkinMatrices(c.sceneCrowdActionPose(a, t), 1.75)[0][13] + 0.95;
  assert.ok(hipY(0, 0) < 0.6, "idle sits");
  assert.ok(Math.abs(hipY(1, 0) - 0.95) < 0.05, "stand stands");
  assert.ok(hipY(5, 0.5) > 1.15, "jump leaves the ground");
  // The wave clip rises with hands overhead at its middle and sits at both ends.
  const hand = (a: number, t: number) => { const m = c.sceneCrowdSkinMatrices(c.sceneCrowdActionPose(a, t), 1.75)[4]; return m[1] * 0.22 + m[5] * 0.86 + m[13]; };
  assert.ok(hand(8, 0.5) > 1.9 && hand(8, 0) < 1.0 && hand(8, 1) < 1.0, "wave hand heights " + [hand(8, 0), hand(8, 0.5), hand(8, 1)]);
  assert.ok(hand(2, 0) > 1.9, "cheer raises the fists");
});

test("GPU mesh records keep the index split the draws read", () => {
  // Both passes copy the CPU meshes into GPU records; a field the copy drops
  // is undefined in drawIndexed and drawElementsInstanced.
  for (const name of ["crowd-glsl.ts", "crowd-wgsl.ts"]) {
    const source = read(name);
    assert.match(source, /indexCount: mesh\.indexCount, bodyIndexCount: mesh\.bodyIndexCount/, name);
  }
});

test("meshes put body triangles before prop triangles", () => {
  const { c } = runtime();
  for (const mesh of c.sceneCrowdMeshes(1.75)) {
    assert.ok(mesh.bodyIndexCount > 0 && mesh.bodyIndexCount < mesh.indexCount && mesh.bodyIndexCount % 3 === 0);
    for (let i = 0; i < mesh.indexCount; i++) {
      const kind = mesh.vertices[mesh.indices[i] * 36 + 33];
      if (i < mesh.bodyIndexCount) assert.ok(kind === 0 || kind === 5, "body index " + i + " kind " + kind);
      else assert.ok(kind >= 1 && kind <= 4, "prop index " + i + " kind " + kind);
    }
  }
});

test("meshes are closed, outward-wound and use the 11-joint skeleton", () => {
  const { c } = runtime();
  const meshes = c.sceneCrowdMeshes(1.75);
  assert.equal(meshes.length, 3);
  const tris = meshes.map((m) => m.indexCount / 3);
  assert.ok(tris[0] > tris[1] && tris[1] > tris[2] && tris[2] <= 12, "full > low > impostor: " + tris);
  for (const mesh of meshes) {
    const f32 = new Float32Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertexCount * 9), u8 = mesh.vertices;
    for (let v = 0; v < mesh.vertexCount; v++) {
      assert.ok(u8[v * 36 + 24] < 11, "joint index");
      assert.ok(u8[v * 36 + 32] <= 5 && u8[v * 36 + 33] <= 5, "slot and prop kind");
    }
    for (let i = 0; i < mesh.indexCount; i += 3) {
      const [a, b, d] = [mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]];
      assert.ok(a < mesh.vertexCount && b < mesh.vertexCount && d < mesh.vertexCount);
      const p = (k: number) => [f32[k * 9], f32[k * 9 + 1], f32[k * 9 + 2]];
      const [p0, p1, p2] = [p(a), p(b), p(d)];
      const e1 = p1.map((x, k) => x - p0[k]), e2 = p2.map((x, k) => x - p0[k]);
      const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const vn = [0, 1, 2].map((k) => f32[a * 9 + 3 + k] + f32[b * 9 + 3 + k] + f32[d * 9 + 3 + k]);
      assert.ok(n[0] * vn[0] + n[1] * vn[1] + n[2] * vn[2] > 0, "triangle " + i / 3 + " faces its normals");
    }
  }
});

// The box figure is today's figure: its vertex and index bytes are pinned, so
// a change to the person figure or to the figure switch cannot move them.
test("the box figure's meshes are byte-identical to the pinned ones", () => {
  const { c } = runtime();
  const sha = (a: Uint8Array | Uint16Array) => crypto.createHash("sha256").update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest("hex").slice(0, 16);
  const want = [
    [432, 648, 468, "f7de4ecacc126e14", "6e7333c7bb31601b"],
    [80, 360, 180, "286ea2681bee2961", "8452b97ab8371260"],
    [24, 36, 24, "7d3f893e02df9ec3", "111344a69a3f4c9c"],
  ];
  for (const figure of [undefined, "", "box"]) {
    const got = c.sceneCrowdMeshes(1.75, figure).map((m) => [m.vertexCount, m.indexCount, m.bodyIndexCount, sha(m.vertices), sha(m.indices)]);
    assert.equal(JSON.stringify(got), JSON.stringify(want), "figure " + JSON.stringify(figure));
  }
});

test("the shaders of a crowd without shade variation are the pinned text", () => {
  const { c } = runtime();
  const sha = (t: string) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 16);
  assert.equal(sha(c.SCENE_CROWD_GLSL_VERTEX), "a9a68e64cb6e25a4", "the GLSL vertex text moved");
  assert.equal(sha(c.sceneCrowdVertexWGSL("FRAMESTRUCTS")), "ab1a6b5e715649f1", "the WGSL vertex text moved");
  assert.equal(sha(c.sceneCrowdVertexWGSL("FRAMESTRUCTS", false)), "ab1a6b5e715649f1");
  assert.equal(c.sceneCrowdShadeGLSL(c.SCENE_CROWD_GLSL_VERTEX, false), c.SCENE_CROWD_GLSL_VERTEX);
});

test("shade variation scales the colour from the seed in both shader languages", () => {
  const { c } = runtime();
  const wgsl = c.sceneCrowdVertexWGSL("FRAMESTRUCTS", true), glsl = c.sceneCrowdShadeGLSL(c.SCENE_CROWD_GLSL_VERTEX, true);
  assert.match(wgsl, /crowd\.v\[4\]\.z/);
  assert.match(wgsl, /color \* \(1\.0 - shadeV \+ 1\.5 \* shadeV \* shadeH\)/);
  assert.match(glsl, /u_crowd\[4\]\.z/);
  assert.match(glsl, /color \* \(1\.0 - shadeV \+ 1\.5 \* shadeV \* shadeH\)/);
  // The glow keeps the palette colour, and the factor depends on the seed only (no tier term).
  assert.match(wgsl, /crowdGlow = select\(vec4f\(0\.0\), vec4f\(color \*/);
  assert.doesNotMatch(wgsl.split("shadeH =")[1].split(";")[0], /CROWD_TIER/);
  const { c: d } = runtime();
  const u = d.sceneCrowdUniforms({ rotation: 0, shadeVariation: 0.25, sections: [], fan: {} }, { waves: new Float32Array(32) }, { clips: new Float32Array(36) }, new Float32Array(16), 0, new Float32Array(128));
  assert.equal(u[18], 0.25);
  assert.equal(d.sceneCrowdUniforms({ rotation: 0, sections: [], fan: {} }, { waves: new Float32Array(32) }, { clips: new Float32Array(36) }, new Float32Array(16), 0, new Float32Array(128))[18], 0);
});

test("the person figure stays within its triangle limits", () => {
  const { c } = runtime();
  const [full, low, impostor] = c.sceneCrowdMeshes(1.75, "person");
  assert.ok(full.bodyIndexCount / 3 <= 180, "full body triangles " + full.bodyIndexCount / 3);
  assert.ok(low.bodyIndexCount / 3 <= 64, "low body triangles " + low.bodyIndexCount / 3);
  assert.ok(impostor.bodyIndexCount / 3 <= 8, "impostor body triangles " + impostor.bodyIndexCount / 3);
  assert.ok(low.bodyIndexCount / 3 > 40 && full.bodyIndexCount > low.bodyIndexCount, "the tiers still step down");
});

test("the person figure's meshes use the same vertex contract as the box figure", () => {
  const { c } = runtime();
  for (const mesh of c.sceneCrowdMeshes(1.75, "person")) {
    assert.ok(mesh.bodyIndexCount > 0 && mesh.bodyIndexCount < mesh.indexCount && mesh.bodyIndexCount % 3 === 0);
    const f32 = new Float32Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertexCount * 9), u8 = mesh.vertices;
    for (let v = 0; v < mesh.vertexCount; v++) {
      assert.ok(u8[v * 36 + 24] < 11, "joint index");
      assert.equal(u8[v * 36 + 28], 255, "one joint carries the whole weight");
      assert.ok(u8[v * 36 + 32] <= 5 && u8[v * 36 + 33] <= 5, "slot and prop kind");
      assert.ok(Math.abs(Math.hypot(f32[v * 9 + 3], f32[v * 9 + 4], f32[v * 9 + 5]) - 1) < 1e-5, "unit normal");
    }
    for (let i = 0; i < mesh.indexCount; i++) {
      const kind = mesh.vertices[mesh.indices[i] * 36 + 33];
      if (i < mesh.bodyIndexCount) assert.ok(kind === 0 || kind === 5, "body index " + i + " kind " + kind);
      else assert.ok(kind >= 1 && kind <= 4, "prop index " + i + " kind " + kind);
    }
    for (let i = 0; i < mesh.bodyIndexCount; i += 3) {
      // A triangle takes its colour slot from one vertex (the flat instance colour): all three agree.
      const slots = [0, 1, 2].map((k) => mesh.vertices[mesh.indices[i + k] * 36 + 32]);
      assert.ok(slots[0] === slots[1] && slots[1] === slots[2], "triangle " + i / 3 + " mixes colour slots " + slots);
      const [a, b, d] = [mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]];
      const p = (k: number) => [f32[k * 9], f32[k * 9 + 1], f32[k * 9 + 2]];
      const [p0, p1, p2] = [p(a), p(b), p(d)];
      const e1 = p1.map((x, k) => x - p0[k]), e2 = p2.map((x, k) => x - p0[k]);
      const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const vn = [0, 1, 2].map((k) => f32[a * 9 + 3 + k] + f32[b * 9 + 3 + k] + f32[d * 9 + 3 + k]);
      assert.ok(n[0] * vn[0] + n[1] * vn[1] + n[2] * vn[2] > 0, "triangle " + i / 3 + " faces its normals");
    }
  }
});

test("the person figure's torso narrows to the waist and its head is narrower than the shoulders", () => {
  const { c } = runtime();
  const low = c.sceneCrowdMeshes(1.75, "person")[1];
  const f32 = new Float32Array(low.vertices.buffer, low.vertices.byteOffset, low.vertexCount * 9);
  const width = (slot: number, joint: number, lo: number, hi: number) => {
    let w = 0;
    for (let v = 0; v < low.vertexCount; v++) {
      if (low.vertices[v * 36 + 32] !== slot || low.vertices[v * 36 + 24] !== joint) continue;
      const y = f32[v * 9 + 1] / (1.75 / 1.75);
      if (y >= lo && y <= hi) w = Math.max(w, Math.abs(f32[v * 9]));
    }
    return w;
  };
  const shoulders = width(0, 1, 1.4, 1.5), waist = width(0, 1, 0.9, 1.0), head = width(1, 2, 1.4, 1.8);
  assert.ok(shoulders / waist > 1.3 && shoulders / waist < 1.45, "shoulders " + shoulders + " waist " + waist);
  // A head a quarter larger than life is still well narrower than the shoulders (two thirds of their half-width at most).
  assert.ok(head < shoulders * 0.7, "head " + head + " shoulders " + shoulders);
});

// Rasterises a mesh's body in the idle (seated) pose from the front, in an
// orthographic view that is `pixels` tall for the standing figure's height, and
// returns the covered pixel count and the mean of the covered colours (shirt,
// skin, legs slots). Later triangles draw over earlier ones, as depth would
// order those in front.
function rasterise(c: CrowdRuntime, mesh: CrowdMesh, pixels: number) {
  const bake = c.sceneCrowdSkinMatrices(c.sceneCrowdActionPose(0, 0), 1.75);
  const f32 = new Float32Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertexCount * 9);
  const colours = [[0.8, 0.1, 0.1], [0.78, 0.55, 0.4], [0.17, 0.18, 0.23]];
  const scale = pixels / 1.85, w = Math.ceil(0.9 * scale) + 4, h = pixels + 4;
  const grid: (number | null)[] = new Array(w * h).fill(null);
  const pos: number[][] = [];
  for (let v = 0; v < mesh.vertexCount; v++) {
    const m = bake[mesh.vertices[v * 36 + 24]], x = f32[v * 9], y = f32[v * 9 + 1], z = f32[v * 9 + 2];
    pos.push([m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]);
  }
  for (let i = 0; i < mesh.bodyIndexCount; i += 3) {
    const t = [0, 1, 2].map((k) => mesh.indices[i + k]), slot = mesh.vertices[t[0] * 36 + 32];
    const q = t.map((v) => [pos[v][0] * scale + w / 2, h - 2 - pos[v][1] * scale]);
    const minX = Math.floor(Math.min(...q.map((p) => p[0]))), maxX = Math.ceil(Math.max(...q.map((p) => p[0])));
    const minY = Math.floor(Math.min(...q.map((p) => p[1]))), maxY = Math.ceil(Math.max(...q.map((p) => p[1])));
    for (let y = Math.max(0, minY); y <= Math.min(h - 1, maxY); y++) for (let x = Math.max(0, minX); x <= Math.min(w - 1, maxX); x++) {
      const px = x + 0.5, py = y + 0.5;
      const e = (a: number[], b: number[]) => (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
      const s = [e(q[0], q[1]), e(q[1], q[2]), e(q[2], q[0])];
      if (s.every((v) => v >= 0) || s.every((v) => v <= 0)) grid[y * w + x] = slot;
    }
  }
  let area = 0; const sum = [0, 0, 0], bySlot = [0, 0, 0];
  for (const slot of grid) if (slot !== null) { area++; bySlot[slot]++; colours[slot].forEach((v, k) => { sum[k] += v; }); }
  return { area, bySlot, mean: sum.map((v) => v / Math.max(1, area)) };
}

// seatedExtent is the height of the seated figure in the idle pose (the mesh's
// highest point less its lowest), the figure the "40 px figure" below measures.
function seatedExtent(c: CrowdRuntime, mesh: CrowdMesh) {
  const bake = c.sceneCrowdSkinMatrices(c.sceneCrowdActionPose(0, 0), 1.75);
  const f32 = new Float32Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertexCount * 9);
  let lo = Infinity, hi = -Infinity;
  for (let v = 0; v < mesh.bodyIndexCount / 3 * 3 && v < mesh.vertexCount; v++) {
    const m = bake[mesh.vertices[v * 36 + 24]], x = f32[v * 9], y = f32[v * 9 + 1], z = f32[v * 9 + 2];
    const py = m[1] * x + m[5] * y + m[9] * z + m[13];
    lo = Math.min(lo, py); hi = Math.max(hi, py);
  }
  return hi - lo;
}

// Pixels the head covers (its width and its area) for a seated figure `pixels`
// tall, seen from the front: the triangles of the head joint's skin.
function headCoverage(c: CrowdRuntime, mesh: CrowdMesh, pixels: number, extent: number) {
  const bake = c.sceneCrowdSkinMatrices(c.sceneCrowdActionPose(0, 0), 1.75);
  const f32 = new Float32Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertexCount * 9);
  const scale = pixels / extent;
  const pos: number[][] = [];
  for (let v = 0; v < mesh.vertexCount; v++) {
    const m = bake[mesh.vertices[v * 36 + 24]], x = f32[v * 9], y = f32[v * 9 + 1], z = f32[v * 9 + 2];
    pos.push([(m[0] * x + m[4] * y + m[8] * z + m[12]) * scale, (m[1] * x + m[5] * y + m[9] * z + m[13]) * scale]);
  }
  const grid = new Set<string>();
  for (let i = 0; i < mesh.bodyIndexCount; i += 3) {
    const t = [0, 1, 2].map((k) => mesh.indices[i + k]);
    if (mesh.vertices[t[0] * 36 + 24] !== 2 || mesh.vertices[t[0] * 36 + 32] !== 1) continue;
    const q = t.map((v) => pos[v]);
    const minX = Math.floor(Math.min(...q.map((p) => p[0]))), maxX = Math.ceil(Math.max(...q.map((p) => p[0])));
    const minY = Math.floor(Math.min(...q.map((p) => p[1]))), maxY = Math.ceil(Math.max(...q.map((p) => p[1])));
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5, py = y + 0.5;
      const e = (a: number[], b: number[]) => (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
      const sgn = [e(q[0], q[1]), e(q[1], q[2]), e(q[2], q[0])];
      if (sgn.every((v) => v >= 0) || sgn.every((v) => v <= 0)) grid.add(x + "," + y);
    }
  }
  const xs = [...grid].map((k) => +k.split(",")[0]);
  return { area: grid.size, width: xs.length ? Math.max(...xs) - Math.min(...xs) + 1 : 0 };
}

test("the person figure's head reads at the sizes a stand is seen at", () => {
  const { c } = runtime();
  const meshes = c.sceneCrowdMeshes(1.75, "person");
  const extent = seatedExtent(c, meshes[1]);
  for (const [name, mesh] of [["full", meshes[0]], ["low", meshes[1]]] as const) {
    const head = headCoverage(c, mesh, 40, extent);
    assert.ok(head.width >= 6 && head.area >= 30, name + " tier at a 40 px figure: the head covers " + head.width + " px across and " + head.area + " px");
  }
  // A quarter larger than life: 16 to 17 per cent of the 1.75 m figure.
  const f32 = new Float32Array(meshes[1].vertices.buffer, meshes[1].vertices.byteOffset, meshes[1].vertexCount * 9);
  let lo = Infinity, hi = -Infinity;
  for (let v = 0; v < meshes[1].vertexCount; v++) if (meshes[1].vertices[v * 36 + 24] === 2 && meshes[1].vertices[v * 36 + 32] === 1) { lo = Math.min(lo, f32[v * 9 + 1]); hi = Math.max(hi, f32[v * 9 + 1]); }
  assert.ok((hi - lo) / 1.75 >= 0.16 && (hi - lo) / 1.75 <= 0.17, "the head is " + ((hi - lo) / 1.75 * 100).toFixed(1) + " per cent of the figure's height");
});

test("the person figure's forearms and hands wear the skin colour in the full and low tiers", () => {
  const { c } = runtime();
  const [full, low] = c.sceneCrowdMeshes(1.75, "person");
  for (const [name, mesh] of [["full", full], ["low", low]] as const) {
    const slots: Record<number, number> = { 0: 0, 1: 0 }, joints: Record<number, number> = {};
    for (let i = 0; i < mesh.bodyIndexCount; i += 3) {
      const v = mesh.indices[i], slot = mesh.vertices[v * 36 + 32];
      // A forearm triangle has all three corners on the forearm's joint (the elbow ring of the upper arm
      // is skinned to it too, so one corner is not enough to tell).
      const onForearm = [0, 1, 2].every((k) => [4, 6].includes(mesh.vertices[mesh.indices[i + k] * 36 + 24]) && mesh.vertices[mesh.indices[i + k] * 36 + 32] === slot);
      if (onForearm && mesh.vertices[v * 36 + 24] !== undefined) {
        const ys = [0, 1, 2].map((k) => new Float32Array(mesh.vertices.buffer, mesh.vertices.byteOffset + mesh.indices[i + k] * 36, 3)[1]);
        if (Math.max(...ys) <= 1.13 + 1e-6) joints[slot] = (joints[slot] || 0) + 1;
      }
      slots[slot] = (slots[slot] || 0) + 1;
    }
    assert.ok(joints[1] > 0, name + ": no forearm triangle is skin");
    assert.equal(joints[0] || 0, 0, name + ": a forearm triangle is shirt");
  }
});

test("the person figure's low tier and impostor match in area and colour at the 20 px threshold", () => {
  const { c } = runtime();
  const [, low, impostor] = c.sceneCrowdMeshes(1.75, "person");
  const a = rasterise(c, low, 20), b = rasterise(c, impostor, 20);
  const big = [rasterise(c, low, 200), rasterise(c, impostor, 200)];
  for (const [name, x, y] of [["20 px", a, b], ["200 px", big[0], big[1]]] as const) {
    assert.ok(Math.abs(x.area - y.area) / x.area <= 0.1, name + " covered area low " + x.area + " [" + x.bySlot + "] impostor " + y.area + " [" + y.bySlot + "]");
    const lum = (m: number[]) => 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(x.mean[k] - y.mean[k]) / x.mean[k] <= 0.1, name + " (slots " + x.bySlot + " / " + y.bySlot + ") mean colour channel " + k + " low " + x.mean + " impostor " + y.mean);
    assert.ok(Math.abs(lum(x.mean) - lum(y.mean)) / lum(x.mean) <= 0.1, name + " luminance");
  }
});

type CrowdFrameSection = {
  section: number; from: number; to: number; blendStart: number; blend: number;
  excitementFrom: number; excitementTo: number; rate: number; epoch: number; jitter: number; flags: number;
  excitementStart?: number; excitementRamp?: number;
};
type CrowdFrameWave = { start: number; origin: number; speed: number; width: number; laps: number };
type CrowdFramePalette = { section: number; colors?: string[]; accents?: string[] };

function crowdFrame({ crowd = "bowl", now = 0, sections = [], waves = [], replace = false, palettes = [] }: {
  crowd?: string; now?: number; sections?: CrowdFrameSection[]; waves?: CrowdFrameWave[]; replace?: boolean; palettes?: CrowdFramePalette[];
}) {
  const id = new TextEncoder().encode(crowd);
  const paletteBytes = palettes.reduce((n, p) => n + 2 + 2 + 3 * ((p.colors || []).length + (p.accents || []).length), 0);
  const size = 4 + 2 + id.length + 8 + 2 + sections.length * 42 + 2 + waves.length * 20 + 2 + paletteBytes;
  const buf = new ArrayBuffer(size), view = new DataView(buf), bytes = new Uint8Array(buf);
  bytes.set([71, 83, 67, 49]); let at = 4;
  view.setUint16(at, id.length, true); at += 2; bytes.set(id, at); at += id.length;
  view.setFloat64(at, now, true); at += 8; view.setUint16(at, sections.length, true); at += 2;
  for (const s of sections) {
    view.setUint16(at, s.section, true); bytes[at + 2] = s.from; bytes[at + 3] = s.to;
    [s.blendStart - now, s.blend, s.excitementFrom, s.excitementTo, s.rate, s.epoch - now, s.jitter, (s.excitementStart ?? s.blendStart) - now, s.excitementRamp ?? 1].forEach((v, k) => view.setFloat32(at + 4 + k * 4, v, true));
    bytes[at + 40] = s.flags; at += 42;
  }
  bytes[at] = waves.length; bytes[at + 1] = replace ? 1 : 0; at += 2;
  for (const w of waves) { [w.start - now, w.origin, w.speed, w.width, w.laps].forEach((v, k) => view.setFloat32(at + k * 4, v, true)); at += 20; }
  view.setUint16(at, palettes.length, true); at += 2;
  for (const p of palettes) {
    view.setUint16(at, p.section, true); at += 2;
    for (const list of [p.colors || [], p.accents || []]) {
      bytes[at++] = list.length;
      for (const hex of list) { const v = parseInt(hex.slice(1), 16); bytes.set([v >> 16, (v >> 8) & 255, v & 255], at); at += 3; }
    }
  }
  return bytes;
}

test("crowd frames decode strictly and map the sender clock onto the scene clock", () => {
  const { c } = runtime();
  const mount = { id: "stadium", getAttribute() { return null; } };
  const ir = bowl().ir;
  const frame = crowdFrame({ now: 5, sections: [{ section: 2, from: 0, to: 3, blendStart: 6, blend: 0.5, excitementFrom: 0.1, excitementTo: 0.9, rate: 1.25, epoch: 6, jitter: 0.05, flags: 1 | 4 }],
    waves: [{ start: 7, origin: 0.25, speed: 0.1, width: 0.05, laps: 2 }] });
  assert.throws(() => c.sceneCrowdDecode(frame.subarray(0, frame.length - 1)), /truncated/);
  assert.throws(() => c.sceneCrowdDecode(new Uint8Array([1, 2, 3, 4])), /GSC1/);
  const padded = new Uint8Array(frame.length + 1); padded.set(frame);
  assert.throws(() => c.sceneCrowdDecode(padded), /trailing/);
  // A frame that arrives before the crowd draws waits for it.
  assert.equal(c.sceneCrowdApply(mount, frame), false);
  c.sceneCrowdNoteClock(mount, 100);
  const store = c.sceneCrowdStore(mount, ir);
  const o = 2 * c.SCENE_CROWD_SECTION_TEXELS * 4, d = store.sections;
  assert.deepEqual([d[o], d[o + 1], d[o + 2], d[o + 3]], [0, 3, 101, 0.5], "blend start moved by the clock offset (100 - 5)");
  assert.ok(Math.abs(d[o + 4] - 0.1) < 1e-6 && Math.abs(d[o + 5] - 0.9) < 1e-6 && d[o + 6] === 1.25);
  assert.equal(d[o + 7], 1 | 4, "synced, props raised, declared flags kept");
  assert.equal(d[o + 8], 101);
  assert.deepEqual([d[o + 10], d[o + 11]], [101, 1], "excitement ramp start and length");
  assert.deepEqual(Array.from(store.waves.slice(0, 5)).map((v) => Math.round(v * 1000) / 1000), [102, 0.25, 0.1, 0.05, 2]);
  // A later frame within the clock slack keeps the first offset.
  c.sceneCrowdNoteClock(mount, 110);
  c.sceneCrowdApply(mount, crowdFrame({ now: 15.1, sections: [{ section: 2, from: 3, to: 2, blendStart: 15.1, blend: 0.3, excitementFrom: 0.9, excitementTo: 1, rate: 1, epoch: 0, jitter: 0, flags: 4 }] }));
  assert.ok(Math.abs(d[o + 2] - 110.1) < 1e-4, "offset kept: " + d[o + 2]);
  // A palette frame recolours the named slots and keeps the rest.
  const accentBefore = Array.from(d.slice(o + 28, o + 31));
  c.sceneCrowdApply(mount, crowdFrame({ now: 16, palettes: [{ section: 2, colors: ["#ff0000"] }] }));
  assert.deepEqual(Array.from(d.slice(o + 12, o + 15)).map((v) => Math.round(v * 1000) / 1000), [1, 0, 0], "shirt slot 0 is linear red");
  assert.deepEqual(Array.from(d.slice(o + 28, o + 31)), accentBefore, "accents kept");
  // The standing flag from the declaration survives frames.
  const standing = ir.sections.findIndex((s) => s.standing);
  assert.ok(standing >= 0);
  assert.equal(store.sections[standing * c.SCENE_CROWD_SECTION_TEXELS * 4 + 7] & 8, 8);
});

test("levels report fan-weighted loudness for audio", () => {
  const { c } = runtime({ document: { getElementById: () => null } });
  const mount = { id: "levels", getAttribute() { return null; } };
  const ir = bowl().ir;
  const store = c.sceneCrowdStore(mount, ir);
  store.fans = c.sceneCrowdPack(ir).sectionFans;
  store.lastNow = 50;
  const quiet = c.sceneCrowdLevels(mount, "bowl")!;
  assert.ok(quiet.loudness < 0.05);
  for (let i = 0; i < ir.sections.length; i++) { const o = i * c.SCENE_CROWD_SECTION_TEXELS * 4; store.sections.set([2, 2, 0, 0.5, 1, 1], o); store.sections.set([0, 0.04, 0, 0.5], o + 8); }
  const loud = c.sceneCrowdLevels(mount, "bowl")!;
  assert.ok(loud.loudness > 0.95, "everyone cheering: " + loud.loudness);
  assert.equal(loud.sections[0].action, "cheer");
});

function lookAt(eye: number[], target: number[], fovY: number, aspect: number) {
  const f = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const fl = Math.hypot(...f); f.forEach((v, i) => (f[i] = v / fl));
  let s = [f[1] * 0 - f[2] * 1, f[2] * 0 - f[0] * 0, f[0] * 1 - f[1] * 0];
  const sl = Math.hypot(...s); s = s.map((v) => v / sl);
  const u = [s[1] * f[2] - s[2] * f[1], s[2] * f[0] - s[0] * f[2], s[0] * f[1] - s[1] * f[0]];
  const view = [s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0,
    -(s[0] * eye[0] + s[1] * eye[1] + s[2] * eye[2]), -(u[0] * eye[0] + u[1] * eye[1] + u[2] * eye[2]), f[0] * eye[0] + f[1] * eye[1] + f[2] * eye[2], 1];
  const t = 1 / Math.tan(fovY / 2), near = 0.5, far = 2000;
  const proj = [t / aspect, 0, 0, 0, 0, t, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0];
  const vp = new Float32Array(16);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
    let v = 0; for (let k = 0; k < 4; k++) v += proj[k * 4 + row] * view[col * 4 + k]; vp[col * 4 + row] = v;
  }
  return { viewProj: vp, proj: new Float32Array(proj), camera: { x: eye[0], y: eye[1], z: eye[2] } };
}

test("selection culls blocks outside the view and grades the rest by height on screen", () => {
  const { c } = runtime();
  const ir = bowl().ir, packed = c.sceneCrowdPack(ir), gpu = { model: c.sceneCrowdModel(ir) };
  // A broadcast camera high over the +Z sideline, looking at midfield.
  const wide = c.sceneCrowdSelect(gpu, packed, ir, { ...lookAt([0, 40, 110], [0, 0, 0], Math.PI / 3, 16 / 9), height: 1080 });
  const visible = wide.fans[0] + wide.fans[1] + wide.fans[2];
  assert.ok(visible > packed.count * 0.4 && visible < packed.count, "a broadcast view culls the stand behind it: " + visible + " of " + packed.count);
  assert.ok(wide.fans[2] > wide.fans[0], "most fans are impostors from far away");
  // Prop ranges cover only holders of visible blocks.
  const propFans = wide.propRanges.reduce((n, list) => n + list.reduce((m, v, i) => m + (i % 2 ? v : 0), 0), 0);
  assert.ok(propFans > 0 && propFans < visible * 0.25, "prop fans drawn " + propFans);
  // Ranges merge neighbours: far fewer draws than blocks.
  const draws = wide.ranges.reduce((n, list) => n + list.length / 2, 0);
  assert.ok(draws < packed.blocks.length / 3 / 2, "draws " + draws);
  // Down in the stands, the nearest fans get the full mesh, capped by MaxFull.
  const close = c.sceneCrowdSelect({ model: gpu.model }, packed, { ...ir, lod: { ...ir.lod, maxFull: 500 } }, { ...lookAt([0, 6, 48], [0, 3, 30], Math.PI / 3, 16 / 9), height: 1080 });
  assert.ok(close.fans[0] > 0 && close.fans[0] <= 500, "full fans " + close.fans[0]);
  assert.ok(close.fans[1] > 0, "the budget demotes the rest to the low mesh");
});

test("a crowd that only moves is drawn where it is now", () => {
  const { c } = runtime();
  const ir = { ...bowl().ir }, packed = c.sceneCrowdPack(ir), gpu: { model?: Float32Array } = {};
  const seen = (x: number) => c.sceneCrowdSelect(gpu, packed, Object.assign(ir, { x }), { ...lookAt([x, 40, 110], [x, 0, 0], Math.PI / 3, 16 / 9), height: 1080 }).fans.join();
  const home = seen(0);
  assert.equal(seen(512), home, "the view from the same seat shows the same fans");
  assert.equal(gpu.model![12], 512);
});

test("uniform block layout", () => {
  const { c } = runtime();
  const ir = bowl().ir, bake = c.sceneCrowdBake(1.75);
  const store = { waves: new Float32Array(32), sections: c.sceneCrowdInitialSections(ir) };
  store.waves.set([3, 0.5, 0.1, 0.04, 2]);
  const out = c.sceneCrowdUniforms(ir, store, bake, c.sceneCrowdModel(ir), 12.5, new Float32Array(128));
  assert.equal(out[15], 1); assert.equal(out[16], 12.5);
  assert.equal(out[23], ir.fan.skinTones.length);
  assert.deepEqual(Array.from(out.slice(56, 60)), [1, 24, 4, -1], "idle clip");
  assert.ok(Math.abs(out[93] - 0.5) < 1e-6 && out[96] === 2, "wave A and laps");
  assert.equal(out[124], ir.sections.length);
});

function rendererContext(backend: string) {
  const env = createContext({});
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "13-scene-material.ts", "16c1-scene-detail.ts"]) {
    vm.runInContext(fs.readFileSync(new URL("./bootstrap-src/" + file, import.meta.url), "utf8"), env.context);
  }
  const core = fs.readFileSync(new URL("./bootstrap-src/10-runtime-scene-core.ts", import.meta.url), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(transpile(readSceneRendererBackendSrc(backend)), env.context);
  return env.context;
}

function tool(name: string, args: string[]) {
  try { execFileSync(name, args, { stdio: "ignore" }); return true; } catch { return false; }
}
const hasNaga = tool("naga", ["--version"]);
const hasGlslang = tool("glslangValidator", ["--version"]);

test("the WGSL crowd pass composes with the renderer's frame structs and PBR fragment", { skip: hasNaga ? false : "naga is not on PATH" }, () => {
  const { c } = runtime();
  const ctx = rendererContext("webgpu");
  const frameStructs: string = vm.runInContext("WGSL_FRAME_STRUCTS", ctx), fragment: string = vm.runInContext("WGSL_PBR_FRAGMENT", ctx);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-crowd-"));
  try {
    for (const tier of [0, 1, 2]) {
      const file = path.join(dir, `crowd-vertex-${tier}.wgsl`);
      fs.writeFileSync(file, c.sceneCrowdVertexWGSL(frameStructs).replace("override CROWD_TIER: u32 = 0u;", `const CROWD_TIER: u32 = ${tier}u;`));
      execFileSync("naga", [file], { stdio: "pipe" });
    }
    // The shipped bundle strips indentation and renames shader locals; the
    // patch must hold for both forms.
    const shipped = fragment.split("\n").map((line) => line.trim()).join("\n").replace(/\balphaEnabled\b/g, "_r").replace(/\bcoverage\b/g, "_x");
    for (const [name, source] of [["source", fragment], ["shipped", shipped]]) {
      const frag = path.join(dir, "crowd-fragment-" + name + ".wgsl");
      const patched = c.sceneCrowdFragmentWGSL(source);
      assert.match(patched, /@location\(6\) @interpolate\(flat\) crowdGlow: vec4f/);
      assert.equal(patched.split("crowdGlowed(in, gosxPBRColor(in))").length - 1, 3, name + ": color, specular and normal/SSS entry points add the glow");
      fs.writeFileSync(frag, patched);
      execFileSync("naga", [frag], { stdio: "pipe" });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the GLSL crowd pass compiles against the renderer's PBR fragment", { skip: hasGlslang ? false : "glslangValidator is not on PATH" }, () => {
  const { c } = runtime();
  const ctx = rendererContext("webgl");
  const fragment: string = vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", ctx);
  const patched = c.sceneCrowdFragmentGLSL(fragment);
  assert.match(patched, /flat in vec4 v_crowdGlow;/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-crowd-"));
  try {
    for (const tier of [0, 1, 2]) {
      const file = path.join(dir, `crowd-${tier}.vert`);
      fs.writeFileSync(file, c.SCENE_CROWD_GLSL_VERTEX.replace("precision highp int;", "precision highp int;\n#define CROWD_TIER " + tier));
      execFileSync("glslangValidator", [file], { stdio: "pipe" });
    }
    const frag = path.join(dir, "crowd.frag");
    fs.writeFileSync(frag, patched);
    execFileSync("glslangValidator", [frag], { stdio: "pipe" });
    // Every fragment input is a vertex output.
    const outputs = new Set([...c.SCENE_CROWD_GLSL_VERTEX.matchAll(/\bout\s+(?:\w+\s+)?\w+\s+(v_\w+);/g)].map((m) => m[1]));
    for (const m of patched.matchAll(/^\s*(?:flat\s+)?in\s+\w+\s+(v_\w+);/gm)) assert.ok(outputs.has(m[1]), "vertex shader writes " + m[1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("renderer hooks stay single statements on existing lines", () => {
  const gl = readSceneRendererBackendSrc("webgl"), gpu = readSceneRendererBackendSrc("webgpu", { leaves: ["webgpu-crowd"] });
  assert.equal(gl.match(/window\.__gosx_scene3d_crowd_api\?\.webgl\(gl, Object\.assign\(\{/g)!.length, 1);
  assert.equal(gpu.match(/if \(c\) c\.webgpu\(pass, \{/g)!.length, 1);
  assert.equal(gl.match(/window\.__gosx_scene3d_crowd_api\?\.dispose\(gl\)/g)!.length, 1);
  assert.equal(gpu.match(/window\.__gosx_scene3d_crowd_api\?\.dispose\(s\.device\)/g)!.length, 1);
  // The anchors the fragment patches need.
  assert.ok(gl.includes("void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}"));
  assert.equal(gpu.match(/gosxPBRColor\(in\)/g)!.length, 3, "each fragment entry point calls gosxPBRColor(in)");
});

type CrowdDraw = CrowdView & { environment: { crowds: CrowdIR[] }; mount: object; time: number };
interface CrowdDrawRuntime extends Pick<CrowdRuntime, "sceneCrowdSelect" | "sceneCrowdPack" | "sceneCrowdModel"> {
  sceneCrowdGPUDraw(pass: object, o: CrowdDraw): string;
  sceneCrowdGLDraw(gl: object, o: CrowdDraw): string;
}
// A crowd's full level of detail is drawn only when the camera nears the
// stands, which in a match first happens mid-play. Building that level's
// pipeline or program on its first use held the whole WebGPU frame while it
// built (1 s with the frame-rate cap lifted on an Apple M4 Pro) and cost a
// 39 ms synchronous compile on WebGL. The first draw now starts every level.
function drawRuntime(): CrowdDrawRuntime {
  const window = {};
  const context = vm.createContext({ window, Math, Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array, Int8Array, ArrayBuffer, DataView,
    TextDecoder, Number, Array, Object, String, JSON, Error, TypeError, Map, Set, WeakMap, performance,
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, UNIFORM: 64, COPY_DST: 8, STORAGE: 128 }, GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 } });
  vm.runInContext(code + `\n globalThis.d = { sceneCrowdGPUDraw, sceneCrowdGLDraw, sceneCrowdSelect, sceneCrowdPack, sceneCrowdModel };`, context);
  return context.d;
}

// Any property or call on the stub gives the stub; it stands for GPU objects.
const stub: object = new Proxy(function () {}, { get: (_, key) => (key === "then" || typeof key === "symbol") ? undefined : stub, apply: () => stub });
const mount = { setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, dispatchEvent() {} };
const farView = () => ({ ...lookAt([0, 160, 520], [0, 0, 0], Math.PI / 4, 16 / 9), height: 1080 });
// The smallest PBR fragments that carry the anchors the crowd splices into.
const wgslFragment = "struct VertexOutput {\n  @location(5) @interpolate(flat) instanceColor : vec4f,\n};\nfn f() { gosxPBRColor(in); }";
const glslFragment = "void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}";

test("the first crowd draw starts every level of detail's WebGPU pipeline", () => {
  const d = drawRuntime(), ir = bowl().ir;
  const pick = d.sceneCrowdSelect({ model: d.sceneCrowdModel(ir) }, d.sceneCrowdPack(ir), ir, farView());
  assert.equal(pick.fans[0], 0, "precondition: no fan is near enough for the full level");
  assert.ok(pick.fans[1] + pick.fans[2] > 0);
  const built: string[] = [];
  const device = new Proxy({}, { get: (_, key) => key === "queue" ? stub : () => stub });
  const o = { ...farView(), device, environment: { crowds: [ir] }, mount, time: 1, frameStructs: "", fragment: wgslFragment, format: "bgra8unorm", samples: 1,
    specular: false, frameLayout: stub, materialLayout: stub, frameGroup: stub, material: () => ({ data: new Float32Array(64) }),
    create: (_device: object, kind: string, descriptor: { label: string }) => { built.push(descriptor.label); return {}; }, validation: new Map() };
  assert.equal(d.sceneCrowdGPUDraw(stub, o), "ready");
  assert.deepEqual([...new Set(built)].sort(), ["gosx-crowd-0", "gosx-crowd-1", "gosx-crowd-2"], "every level is built on the first draw");
  const count = built.length;
  d.sceneCrowdGPUDraw(stub, o);
  assert.equal(built.length, count, "later draws build nothing");
});

function fakeGL(parallel: boolean) {
  const links: number[] = [], checks: number[] = [];
  let next = 1;
  const gl = new Proxy({}, { get: (_, key) => {
    if (typeof key === "string" && /^[A-Z0-9_]+$/.test(key)) return key;
    switch (key) {
      case "getExtension": return (name: string) => name === "KHR_parallel_shader_compile" && parallel ? { COMPLETION_STATUS_KHR: "COMPLETION_STATUS_KHR" } : null;
      case "getParameter": return (name: string) => name === "VERTEX_ARRAY_BINDING" ? null : 16;
      case "isEnabled": return () => false;
      case "createProgram": return () => ({ id: next++ });
      case "linkProgram": return (program: { id: number }) => links.push(program.id);
      case "getProgramParameter": return (program: { id: number }, name: string) => { if (name === "LINK_STATUS") checks.push(program.id); return true; };
      case "getShaderParameter": return () => true;
      default: return () => stub;
    }
  } });
  return { gl, links, checks };
}

for (const parallel of [true, false]) {
  test(`a crowd ${parallel ? "starts" : "leaves"} its other levels' WebGL programs ${parallel ? "with" : "without"} parallel compile`, () => {
    const d = drawRuntime(), ir = bowl().ir;
    const { gl, links, checks } = fakeGL(parallel);
    const o = { ...farView(), environment: { crowds: [ir] }, mount, time: 1, fragment: glslFragment, uniforms: () => ({}), prepare() {}, surface() {} };
    assert.equal(d.sceneCrowdGLDraw(gl, o), "ready");
    const used = new Set(checks);
    assert.ok(used.size > 0, "the drawn levels are linked and checked");
    assert.equal(links.length, used.size, "the match's first frames compile only the drawn levels");
    // Past the match's first second, one more program starts each frame.
    for (let frame = 1; frame <= 8; frame++) d.sceneCrowdGLDraw(gl, { ...o, time: 1 + frame * 0.5 });
    if (parallel) {
      assert.ok(links.length > used.size, "the other levels start");
      assert.ok(links.some((id) => !used.has(id)), "a started level is not waited for");
    } else {
      assert.equal(links.length, used.size, "without parallel compile only the drawn levels compile");
    }
    const linked = links.length;
    d.sceneCrowdGLDraw(gl, { ...o, time: 9 });
    assert.equal(links.length, linked, "once every level has started, draws compile nothing");
    assert.equal(new Set(links).size, links.length, "no program is compiled twice");
  });
}

test("Crowd v2 rimFill matches Go row-by-row occupancy falloff", () => {
  const { c } = runtime();
  const baseIR = structuredClone(bowl().ir);
  const full = expand(c, baseIR);
  const rimIR = structuredClone(baseIR);
  for (const sec of rimIR.sections) {
    sec.fill = 16777216;
    sec.rimFill = 3355443; // ~0.20 at top row
  }
  const tapered = expand(c, rimIR);
  assert.ok(tapered.n < full.n && tapered.n > 0, `expected rimFill to taper seat count (${tapered.n} < ${full.n})`);
  const countRow = (seats: { row: number }[], row: number) => seats.filter((s) => s.row === row).length;
  assert.equal(countRow(tapered.seats, 0), countRow(full.seats, 0), "row 0 retains full occupancy");
  const topRow = Math.max(...full.seats.map((s) => s.row));
  assert.ok(countRow(tapered.seats, topRow) < countRow(full.seats, topRow) * 0.4, "top rim row falls off toward ~20%");
});

interface CrowdBuffer { label: string; size: number; usage: number; destroyed: boolean; destroy(): void; }
interface CrowdBatchState {
  params: CrowdBuffer | null; agents: CrowdBuffer | null; poses: CrowdBuffer | null; tints: CrowdBuffer | null; identity: CrowdBuffer | null;
  visible: CrowdBuffer | null; visibility: CrowdBuffer | null; capacity: number; motion: boolean; pending: number;
}

test("wgpuCrowdEnsureBatchBuffers keeps state.params alive across initial alloc and capacity growth", async () => {
  const webgpuSrc = readSceneRendererBackendSrc("webgpu", { leaves: ["webgpu-crowd"] });
  const sliceStart = webgpuSrc.indexOf("function wgpuCrowdMaxBatchInstances(");
  const sliceEnd = webgpuSrc.indexOf("function wgpuCrowdDispatchWorkgroups(");
  assert.ok(sliceStart >= 0 && sliceEnd > sliceStart, "crowd buffer helpers found in webgpu source set");
  const helpersTS = webgpuSrc.slice(sliceStart, sliceEnd);
  const pendingDone: Array<() => void> = [];
  const created: CrowdBuffer[] = [];
  const device = {
    limits: { maxStorageBufferBindingSize: 134217728, maxBufferSize: 268435456 },
    queue: {
      writeBuffer() {},
      onSubmittedWorkDone: () => new Promise<void>((resolve) => pendingDone.push(resolve)),
    },
  };
  const ctx = vm.createContext({
    Math, Uint32Array, GPUBufferUsage: { UNIFORM: 64, STORAGE: 128, VERTEX: 32, COPY_DST: 8 },
    SCENE_WEBGPU_CROWD_RECORD_FLOATS: 24,
    SCENE_WEBGPU_CROWD_PARAMS_BYTES: 656,
  });
  vm.runInContext(transpile(helpersTS), ctx);
  const makeBuffer = (label: string, size: number, usage: number) => {
    const buf: CrowdBuffer = { label, size, usage, destroyed: false, destroy() { buf.destroyed = true; } };
    created.push(buf);
    return buf;
  };
  const state: CrowdBatchState = { params: null, agents: null, poses: null, tints: null, identity: null, visible: null, visibility: null, capacity: 0, motion: false, pending: 0 };
  const retire = (r: CrowdBuffer) => ctx.wgpuCrowdRetire(device, state, r);

  ctx.wgpuCrowdEnsureBatchBuffers(device, state, { crowdMotion: false, instanceCount: 4 }, makeBuffer, retire);
  const paramsBuf = state.params;
  const firstAgents = state.agents;
  assert.ok(paramsBuf && firstAgents);
  while (pendingDone.length) pendingDone.shift()!();
  await Promise.resolve();
  assert.equal(paramsBuf.destroyed, false, "params must stay alive after initial batch creation");

  ctx.wgpuCrowdEnsureBatchBuffers(device, state, { crowdMotion: false, instanceCount: 64 }, makeBuffer, retire);
  assert.equal(state.params, paramsBuf, "capacity growth must reuse params buffer");
  while (pendingDone.length) pendingDone.shift()!();
  await Promise.resolve();
  assert.equal(paramsBuf.destroyed, false, "params must stay alive after capacity growth");
  assert.equal(firstAgents.destroyed, true, "replaced agents buffer must be retired on capacity growth");

  ctx.wgpuCrowdReleaseState(state, retire);
  while (pendingDone.length) pendingDone.shift()!();
  await Promise.resolve();
  assert.equal(paramsBuf.destroyed, true, "stale eviction / dispose must destroy params buffer");
});

test("initializing one crowd keeps queued frames for another crowd, in either order", () => {
  for (const order of [["crowd-a", "crowd-b"], ["crowd-b", "crowd-a"]] as const) {
    const { c } = runtime();
    const mount = { id: "multi-" + order.join("-"), getAttribute() { return null; } };
    const base = bowl().ir;
    const irs = {
      "crowd-a": { ...base, id: "crowd-a" },
      "crowd-b": { ...base, id: "crowd-b" },
    };
    assert.equal(c.sceneCrowdApply(mount, crowdFrame({ crowd: "crowd-a", now: 1, palettes: [{ section: 0, colors: ["#ff0000"] }] })), false);
    assert.equal(c.sceneCrowdApply(mount, crowdFrame({ crowd: "crowd-b", now: 1, palettes: [{ section: 0, colors: ["#00ff00"] }] })), false);
    const stores: Record<string, { sections: Float32Array; version: number }> = {};
    for (const id of order) stores[id] = c.sceneCrowdStore(mount, irs[id]);
    const shirt = (id: string) => Array.from(stores[id].sections.slice(12, 15)).map((v: number) => Math.round(v * 1000) / 1000);
    assert.deepEqual(shirt("crowd-a"), [1, 0, 0], `A keeps its red palette (${order})`);
    assert.deepEqual(shirt("crowd-b"), [0, 1, 0], `B keeps its green palette (${order})`);
    assert.equal(stores["crowd-a"].version, 2, "A's queued frame applied exactly once");
    assert.equal(stores["crowd-b"].version, 2, "B's queued frame applied exactly once");
  }
});
