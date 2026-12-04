import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Lit2DFrame } from "./wire.mts";

const fixture: Uint8Array = readFileSync(new URL("../../../render/lit2d/testdata/frame-v1.bin", import.meta.url));
const empty: Uint8Array = readFileSync(new URL("../../../render/lit2d/testdata/empty-v1.bin", import.meta.url));

test("Go fixture: every header, class, sprite, light, layer, caster, environment, effect and UI field", () => {
  const f = new Lit2DFrame(fixture);
  assert.equal(fixture.length, 1128);
  assert.deepEqual(f.header, {
    index: 0x89abcdef, time: 123.125, camera: { x: -12.25, y: 33.5, zoom: 3 }, shake: [1.25, -2.5],
    quality: 2, classCount: 3, skyClass: 1, envRevision: 37,
    spriteCount: 2, lightCount: 4, layerCount: 3, casterCount: 2, deltaCount: 13, fxCount: 3,
    uiRect: { x: 2, y: 3, width: 2, height: 2 },
  });
  assert.deepEqual(f.scrollClass(0), { scroll: [-14, 32], anchor: [2, 0], remainder: [0.75, 0.5], kind: 0, z: 0.375 });
  assert.deepEqual(f.scrollClass(1), { scroll: [-13, 10], anchor: [3, 2], remainder: [0.875, 0.375], kind: 1, z: 0.75 });
  assert.deepEqual(f.scrollClass(2), { scroll: [-1, -1], anchor: [0, 0], remainder: [0, 0], kind: 2, z: 0.125 });
  assert.deepEqual(f.sprite(0), { x: -22, y: 31, src: { x: 3, y: 4, width: 5, height: 6 }, atlas: 0x12345678, z: 96, flip: 5, material: 7, emission: 201, emitsGI: 6, occluder: 176, tint: [11, 22, 33, 44] });
  assert.deepEqual(f.sprite(1), { x: 2147483647, y: -2147483648, src: { x: 65535, y: 65535, width: 1, height: 1 }, atlas: 4294967295, z: 254, flip: 15, material: 31, emission: 255, emitsGI: 14, occluder: 255, tint: [0, 128, 255, 192] });
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(f.light(i), { x: i * 10 + 0.5, y: -i * 2 - 0.25, radius: 32 + i, intensity: 1.5, color: [0.25, 0.5, 0.75], aspect: 1.25, kind: i, gi: 0.5 * (i + 1), soft: (i & 1) !== 0, important: (i & 2) !== 0 });
  }
  assert.deepEqual(f.layer(0), { id: 400, class: 0, origin: [-3, 8], dirty: { x: -2, y: -1, width: 7, height: 8 } });
  assert.deepEqual(f.layer(1), { id: 401, class: 1, origin: [0, 0], dirty: { x: 0, y: 0, width: 0, height: 0 } });
  assert.deepEqual(f.layer(2), { id: 402, class: 2, origin: [4, -5], dirty: { x: 0, y: 0, width: 0, height: 0 } });
  assert.deepEqual(f.occluder(0), { x: -100, y: 9, width: 10, height: 20 });
  assert.deepEqual(f.occluder(1), { x: 10, y: -100, width: 20, height: 10 });
  for (let field = 1; field <= 13; field++) {
    const value = [field / 4, 0, 0, 0];
    if ([4, 5, 6, 8].includes(field)) { value[1] = field / 2; value[2] = field; }
    if (field === 7) { value[0] = 0.25; value[1] = 0.75; }
    assert.deepEqual(f.envDelta(field - 1), { field, value });
  }
  assert.deepEqual(f.fx(0), { kind: 0, additive: false, x: 1.25, y: -2.5, a: 3, b: 4, size: 0, color: [10, 20, 30, 40] });
  assert.deepEqual(f.fx(1), { kind: 1, additive: true, x: 5, y: 6, a: 2, b: 0, size: 0, color: [50, 60, 70, 80] });
  assert.deepEqual(f.fx(2), { kind: 2, additive: false, x: -5, y: -6, a: 8, b: 9, size: 1.5, color: [90, 100, 110, 120] });
  assert.deepEqual(Array.from(f.ui), [0, 0, 0, 0, 10, 20, 30, 40, 40, 30, 20, 50, 255, 255, 255, 255]);
  assert.equal(f.sprites.buffer, fixture.buffer);
  assert.equal(f.sprites.byteOffset - fixture.byteOffset, 320);
  assert.equal(f.lights.byteOffset - fixture.byteOffset, 384);
  assert.deepEqual([f.classes.length, f.sprites.length, f.lights.length, f.layers.length, f.casters.length, f.deltas.length, f.effects.length, f.ui.length], [192, 64, 192, 96, 32, 312, 96, 16]);
  assert.ok(f.classes.subarray(72).every((byte) => byte === 0));
});

test("empty Go fixture and an unaligned input view", () => {
  const f = new Lit2DFrame(empty);
  assert.equal(empty.length, 320);
  assert.deepEqual(f.header, { index: 0, time: 0, camera: { x: 0, y: 0, zoom: 1 }, shake: [0, 0], quality: 1, classCount: 1, skyClass: 0, envRevision: 0, spriteCount: 0, lightCount: 0, layerCount: 0, casterCount: 0, deltaCount: 0, fxCount: 0, uiRect: { x: 0, y: 0, width: 0, height: 0 } });
  assert.deepEqual(f.scrollClass(0), { scroll: [-1, -1], anchor: [3, 3], remainder: [0, 0], kind: 0, z: 0.375 });
  const shifted = new Uint8Array(fixture.length + 3);
  shifted.set(fixture, 3);
  const unaligned = new Lit2DFrame(shifted.subarray(3));
  assert.deepEqual(unaligned.header, new Lit2DFrame(fixture).header);
  assert.equal(unaligned.sprite(1).atlas, 4294967295);
});

test("reject truncation, trailing bytes, invalid records and overflowing counts", () => {
  for (let end = 0; end < fixture.length; end++) assert.throws(() => new Lit2DFrame(fixture.subarray(0, end)), RangeError);
  const trailing = new Uint8Array(fixture.length + 1); trailing.set(fixture);
  assert.throws(() => new Lit2DFrame(trailing), RangeError);
  const mutations: ReadonlyArray<readonly [string, (bytes: Uint8Array, view: DataView) => void]> = [
    ["magic", (b) => { b[0] = 0; }], ["version", (b) => { b[4] = 2; }],
    ["header size", (b) => { b[6] = 64; }], ["total", (b) => { b[8] = 0; }],
    ["tier", (b) => { b[52] = 0; }], ["class count", (b) => { b[53] = 9; }],
    ["sky", (b) => { b[54] = 3; }], ["flags", (b) => { b[55] = 1; }],
    ["padding", (b) => { b[104] = 1; }], ["time", (_b, d) => { d.setFloat64(16, NaN, true); }],
    ["camera", (_b, d) => { d.setFloat64(24, Infinity, true); }], ["zoom", (_b, d) => { d.setUint32(40, 0, true); }],
    ["wasm zoom overflow", (_b, d) => { d.setUint32(40, 0x80000000, true); }],
    ["shake", (_b, d) => { d.setFloat32(44, NaN, true); }], ["count", (_b, d) => { d.setUint32(60, 0xffffffff, true); }],
    ["ui", (_b, d) => { d.setUint32(96, 0x7fffffff, true); }],
    ["anchor", (b) => { b[136] = 4; }], ["kind", (b) => { b[138] = 3; }],
    ["class reserved", (b) => { b[139] = 1; }], ["remainder", (_b, d) => { d.setFloat32(140, 0.1, true); }],
    ["depth", (_b, d) => { d.setFloat32(148, 2, true); }], ["unused class", (b) => { b[200] = 1; }],
    ["screen scroll", (b) => { b[176] = 0; }], ["sprite depth", (b) => { b[340] = 255; }],
    ["sprite flip", (b) => { b[341] = 16; }], ["material", (b) => { b[342] = 32; }],
    ["sprite GI", (b) => { b[344] = 15; }], ["sprite reserved", (b) => { b[346] = 1; }],
    ["source width", (_b, d) => { d.setUint16(332, 0, true); }], ["light NaN", (_b, d) => { d.setFloat32(384, NaN, true); }],
    ["light kind fractional", (_b, d) => { d.setFloat32(416, 1.5, true); }], ["light kind wrapping", (_b, d) => { d.setFloat32(416, 256, true); }],
    ["light flags", (_b, d) => { d.setFloat32(424, 4, true); }], ["light radius", (_b, d) => { d.setFloat32(392, 0, true); }],
    ["light kind negative zero", (_b, d) => { d.setFloat32(416, -0, true); }],
    ["light flags negative zero", (_b, d) => { d.setFloat32(424, -0, true); }],
    ["light reserved", (b) => { b[428] = 1; }], ["layer class", (b) => { b[580] = 3; }],
    ["layer reserved", (b) => { b[581] = 1; }], ["caster", (_b, d) => { d.setInt32(680, -1, true); }],
    ["field", (b) => { b[704] = 0; }], ["components", (b) => { b[706] = 4; }],
    ["delta reserved", (b) => { b[724] = 1; }], ["unused component", (_b, d) => { d.setFloat32(712, 1, true); }],
    ["effect kind", (b) => { b[1016] = 3; }], ["effect blend", (b) => { b[1017] = 2; }],
    ["effect reserved", (b) => { b[1044] = 1; }], ["effect size", (_b, d) => { d.setFloat32(1028, 0, true); }],
  ];
  for (const [name, mutate] of mutations) {
    const bad = new Uint8Array(fixture);
    mutate(bad, new DataView(bad.buffer));
    assert.throws(() => new Lit2DFrame(bad), RangeError, name);
  }
});

test("inspection accessors check integer record bounds", () => {
  const f = new Lit2DFrame(fixture);
  for (const i of [-1, 0.5, NaN, Infinity, 999]) {
    assert.throws(() => f.scrollClass(i), RangeError); assert.throws(() => f.sprite(i), RangeError);
    assert.throws(() => f.light(i), RangeError); assert.throws(() => f.layer(i), RangeError);
    assert.throws(() => f.occluder(i), RangeError); assert.throws(() => f.envDelta(i), RangeError);
    assert.throws(() => f.fx(i), RangeError);
  }
});
