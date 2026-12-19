import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
type BVHRefitPack = { nodes: Float32Array; triangles: Float32Array; triIndices: Uint32Array; nodeCount: number; triCount: number };
const ts = createRequire(import.meta.url)("../runtime/node_modules/typescript");
const source = fs.readFileSync(new URL("../runtime/scene3d/bvh-refit.ts", import.meta.url), "utf8");
const createBVHRefitter = vm.runInThisContext("(() => {" +
  ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText +
  "\nreturn createBVHRefitter; })()");

function makePack(): BVHRefitPack {
  const nodes = new Float32Array(5 * 8);
  const tags = new Uint32Array(nodes.buffer);
  tags[3] = 5; // root subtree end
  tags[8 + 3] = 4; // left subtree end
  tags[16 + 3] = 0; tags[16 + 7] = 1; // leaf triangle 2
  tags[24 + 3] = 1; tags[24 + 7] = 1; // leaf triangle 0
  tags[32 + 3] = 2; tags[32 + 7] = 1; // leaf triangle 1
  const triangles = new Float32Array(3 * 12);
  for (let id = 0; id < 3; id++) {
    const z = id + 1, o = id * 12;
    triangles.set([0, 0, z], o); triangles.set([1, 0, 0], o + 4); triangles.set([0, 1, 0], o + 8);
    new Uint32Array(triangles.buffer)[o + 3] = 100 + id;
    new Uint32Array(triangles.buffer)[o + 7] = 200 + id;
    new Uint32Array(triangles.buffer)[o + 11] = 300 + id;
  }
  const triIndices = new Uint32Array([2, 0, 1]);
  return { nodes, triIndices, triangles, nodeCount: 5, triCount: 3 };
}

test("refits only dirty leaf and ancestors, preserving packed metadata", () => {
  const p = makePack();
  // Establish valid starting bounds for three leaves and internal nodes.
  function bounds(node: number, near: number, far: number) {
    p.nodes.set([0,0,near], node * 8);
    p.nodes.set([1,1,far], node * 8 + 4);
  }
  bounds(2, 3, 3); bounds(3, 1, 1); bounds(4, 2, 2);
  bounds(1, 1, 3); bounds(0, 1, 3);
  const tags = new Uint32Array(p.nodes.buffer), beforeTags = [tags[3], tags[7], tags[11], tags[15], tags[19], tags[23], tags[27], tags[31], tags[35], tags[39]];
  const refitter = createBVHRefitter(p);
  const u = new Uint32Array(p.triangles.buffer); u[3] = 77; u[7] = 88; u[11] = 99;
  p.triangles[2] = 9; // move triangle 0 from leaf node 3 only
  const result = refitter.refit([0, 0]);
  assert.deepEqual(result.nodes, [{ offsetBytes: 0, sizeBytes: 64 }, { offsetBytes: 96, sizeBytes: 32 }]);
  assert.deepEqual(result.triangles, [{ offsetBytes: 0, sizeBytes: 48 }]);
  assert.deepEqual([tags[3], tags[7], tags[11], tags[15], tags[19], tags[23], tags[27], tags[31], tags[35], tags[39]], beforeTags);
  assert.equal(p.nodes[24 + 2], 9);
  assert.equal(p.nodes[2], 2);
  assert.equal(p.nodes[6], 9);
  assert.equal(p.nodes[32 + 6], 2);
  assert.deepEqual(refitter.refit([0]).nodes, []);
  assert.equal(u[3], 77); assert.equal(u[7], 88); assert.equal(u[11], 99);
});

test("coalesces contiguous uploads, handles duplicates and rejects invalid indices", () => {
  const p = makePack();
  const refit = createBVHRefitter(p);
  assert.deepEqual(refit.refit([2, 1, 2]).triangles, [{ offsetBytes: 48, sizeBytes: 96 }]);
  assert.throws(() => refit.refit([3]), RangeError);
  assert.throws(() => refit.refit([-1]), RangeError);
});

test("rejects unrepresented triangle IDs", () => {
  const p = makePack(); p.triIndices = new Uint32Array([2, 0]);
  assert.throws(() => createBVHRefitter(p), /leaf range/);
});
