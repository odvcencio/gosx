import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const source = fs.readFileSync(new URL("../runtime/scene3d/terrain.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const context = vm.createContext({ Math, Float32Array, Float64Array, Uint8Array, Uint16Array, Number, Array, Object, String, JSON, Error, atob });
vm.runInContext(code + "\nglobalThis.build = sceneTerrainBuild;", context);

function original(model: any): any[] {
  const n = [0, 0, 0];
  let width = model.columns, height = model.rows;
  let level = new Float32Array(width * height * 3);
  for (let row = 0; row < height; row++) for (let column = 0; column < width; column++) {
    const left = Math.max(0, column - 1), right = Math.min(model.columns - 1, column + 1);
    const down = Math.max(0, row - 1), up = Math.min(model.rows - 1, row + 1);
    const dx = (model.heights[row * model.columns + right] - model.heights[row * model.columns + left]) * model.scale / ((right - left) * model.texelX);
    const dz = (model.heights[up * model.columns + column] - model.heights[down * model.columns + column]) * model.scale / ((up - down) * model.texelZ);
    const length = Math.hypot(dx, 1, dz);
    n[0] = -dx / length; n[1] = 1 / length; n[2] = -dz / length;
    level.set(n, (row * width + column) * 3);
  }
  const mips: any[] = [];
  for (;;) {
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const length = Math.hypot(level[3 * i], level[3 * i + 1], level[3 * i + 2]) || 1;
      for (let k = 0; k < 3; k++) data[4 * i + k] = Math.round((level[3 * i + k] / length * 0.5 + 0.5) * 255);
      data[4 * i + 3] = 255;
    }
    mips.push({ width, height, data });
    if (width === 1 && height === 1) break;
    const nw = Math.max(1, width >> 1), nh = Math.max(1, height >> 1), next = new Float32Array(nw * nh * 3);
    for (let row = 0; row < nh; row++) for (let column = 0; column < nw; column++)
      for (let dz = 0; dz < 2; dz++) for (let dx = 0; dx < 2; dx++) {
        const c = Math.min(width - 1, column * 2 + dx), r = Math.min(height - 1, row * 2 + dz);
        for (let k = 0; k < 3; k++) next[(row * nw + column) * 3 + k] += level[(r * width + c) * 3 + k] * 0.25;
      }
    level = next; width = nw; height = nh;
  }
  return mips;
}

test("normal mip bytes match the original algorithm for odd, small and nonflat grids", () => {
  for (const [columns, rows] of [[1, 1], [2, 3], [5, 7], [9, 4], [17, 11]]) {
    const samples = new Uint16Array(columns * rows);
    for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++)
      samples[r * columns + c] = (c * c * 7919 + r * r * 3571 + c * r * 1237) & 65535;
    const ir = { columns, rows, sizeX: columns + 2, sizeZ: rows + 3, heightScale: 37, baseY: -2, levels: 1 };
    const model = context.build(ir, samples);
    const expected = original(model);
    assert.equal(model.normals.length, expected.length);
    for (let i = 0; i < expected.length; i++) {
      assert.equal(model.normals[i].width, expected[i].width);
      assert.equal(model.normals[i].height, expected[i].height);
      assert.deepEqual(Array.from(model.normals[i].data), Array.from(expected[i].data), `${columns}x${rows} mip ${i}`);
    }
  }
});
