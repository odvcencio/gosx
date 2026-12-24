// The offscreen worker's bundle mirror keeps object identity across frames and
// sends only what changed (runtime/scene3d/offscreen-worker-mirror.ts).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// The mirror is a classic script, as it is in the bundles.
const { createSceneMirrorDecoder, createSceneMirrorEncoder } = new Function(stripTypeScriptTypes(
  fs.readFileSync(new URL("../runtime/scene3d/offscreen-worker-mirror.ts", import.meta.url), "utf8"),
) + "\nreturn { createSceneMirrorDecoder, createSceneMirrorEncoder };")();

test("unchanged objects stay the same objects and are not sent again", () => {
  const encoder = createSceneMirrorEncoder(), decoder = createSceneMirrorDecoder();
  const basis = Symbol.for("gosx.test.basis");
  const vertices = { immutable: true, revision: 0, positions: new Float32Array([1, 2, 3, NaN]) };
  const mesh = { id: "a", vertices, [basis]: "kept", method() {} } as any;
  const bundle = { meshObjects: [mesh], camera: { z: 5 }, cycle: null as any, lights: new Map([["sun", { intensity: 1 }]]) };
  bundle.cycle = bundle;
  const send = () => structuredClone(encoder.encode(bundle)) as any;

  const first = decoder.decode(send());
  assert.equal(first.cycle, first);
  assert.equal(first.meshObjects[0][basis], "kept");
  assert.equal(first.meshObjects[0].method, undefined);
  assert.equal(first.lights.get("sun").intensity, 1);
  assert.deepEqual(Array.from(first.meshObjects[0].vertices.positions), [1, 2, 3, NaN]);
  const kept = first.meshObjects[0].vertices.positions;

  const idle = send();
  assert.deepEqual([idle.ops.length, idle.drop.length], [0, 0]);
  assert.equal(decoder.decode(idle), first);

  vertices.positions[0] = 9;
  bundle.camera = { z: 6 };
  const changed = send();
  assert.equal(changed.ops.length, 3, "the array, the bundle and the new camera");
  const second = decoder.decode(changed);
  assert.equal(second, first);
  assert.equal(second.meshObjects[0].vertices.positions, kept, "a mutated array is updated in place");
  assert.equal(kept[0], 9);
  assert.equal(second.camera.z, 6);

  bundle.meshObjects = [];
  const removed = send();
  assert.ok(removed.drop.length >= 3);
  assert.equal(decoder.decode(removed).meshObjects.length, 0);
  assert.equal(decoder.size(), encoder.size());
});
