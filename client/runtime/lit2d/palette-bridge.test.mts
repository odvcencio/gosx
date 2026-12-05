import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PaletteSnap, atlasSide, atlasXY, cellOf, snapThresholds } from "./palette-bridge.mts";

// Written by render/palette/bridge_test.go; the Go test fails if it drifts.
const v = JSON.parse(readFileSync(new URL("../../../render/palette/testdata/bridge-v1.json", import.meta.url), "utf8"));
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const small = v.small;
const snap = new PaletteSnap(small.size, bytes(small.atlasHex), bytes(small.paletteRowHex), small.thresholds[1], v.bayer,
  small.overrides.map(([rgb, color]: [number, number]) => ({ rgb, color })));

test("atlas layout matches the Go probes", () => {
  assert.equal(v.version, 1);
  assert.deepEqual(atlasSide(64), { side: 512, tilesPerRow: 8 });
  for (const p of v.layoutProbes) assert.deepEqual(atlasXY(p.size, ...(p.cell as [number, number, number])), p.xy, JSON.stringify(p));
  assert.equal(v.full.side, 512);
  assert.equal(v.full.atlasSha256.length, 64);
  assert.equal(small.side, atlasSide(small.size).side);
});

test("channel cells and thresholds match Go", () => {
  assert.deepEqual([0, 3, 4, 254, 255].map((x) => cellOf(64, x)), [0, 0, 1, 63, 63]);
  small.strengths.forEach((w: number, i: number) => assert.deepEqual(snapThresholds(w), small.thresholds[i], `strength ${w}`));
  assert.equal(snapThresholds(0.03)[0], 247);
});

test("sample vectors match Go", () => {
  assert.ok(small.samples.length >= 60);
  for (const s of small.samples) {
    const p = new PaletteSnap(small.size, snap.atlas, snap.paletteRow, small.thresholds[s.strengthIndex], v.bayer, snap.overrides);
    assert.deepEqual(p.pixel(...(s.rgb as [number, number, number]), s.k), s.out, JSON.stringify(s));
  }
  assert.ok(small.overrides.length > 0);
});

test("grid sweep digests match Go for every strength", () => {
  small.strengths.forEach((_: number, si: number) => {
    const p = new PaletteSnap(small.size, snap.atlas, snap.paletteRow, small.thresholds[si], v.bayer, snap.overrides);
    const h = createHash("sha256");
    const out = Buffer.alloc(3);
    for (const r of small.grid.levels) for (const g of small.grid.levels) for (const b of small.grid.levels) {
      for (let k = 0; k < 16; k++) { out.set(p.pixel(r, g, b, k)); h.update(out); }
    }
    assert.equal(h.digest("hex"), small.grid.sha256PerStrength[si], `strength index ${si}`);
  });
});

test("constructor rejects wrong table sizes", () => {
  assert.throws(() => new PaletteSnap(8, new Uint8Array(10), snap.paletteRow, small.thresholds[0], v.bayer), RangeError);
  assert.throws(() => new PaletteSnap(8, snap.atlas, new Uint8Array(4), small.thresholds[0], v.bayer), RangeError);
  assert.throws(() => new PaletteSnap(8, snap.atlas, snap.paletteRow, [1], v.bayer), RangeError);
});
