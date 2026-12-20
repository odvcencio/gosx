const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

// Evaluate the production comparator extracted by declaration bounds.
const sourcePath = path.join(__dirname, "bootstrap-src", "13-scene-material.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const fnStart = source.indexOf("function sceneMaterialInputEqual(");
assert.notEqual(fnStart, -1, "sceneMaterialInputEqual declaration not found");
const nextStart = source.indexOf("function sceneNormalUVScale(", fnStart);
assert.notEqual(nextStart, -1, "following declaration not found");
const extracted = source.slice(fnStart, nextStart).trimEnd();
const context: Record<string, unknown> = {};
vm.runInNewContext(
  `${extracted}\n;globalThis.sceneMaterialInputEqual = sceneMaterialInputEqual;` +
    `globalThis.sceneMaterialTintEqual = sceneMaterialTintEqual;`,
  context,
);
const sceneMaterialInputEqual = context.sceneMaterialInputEqual as (
  value: unknown,
  snapshot: unknown,
) => boolean;
const sceneMaterialTintEqual = context.sceneMaterialTintEqual as (
  value: unknown,
  snapshot: unknown,
) => boolean;
assert.equal(typeof sceneMaterialInputEqual, "function");
assert.equal(typeof sceneMaterialTintEqual, "function");

test("sceneObjectMaterialProfile revalidates a rev-bumped successor by deep equality", () => {
  const fnStart = source.indexOf("function sceneObjectMaterialProfile(");
  assert.notEqual(fnStart, -1, "sceneObjectMaterialProfile declaration not found");
  const nextStart = source.indexOf("\n  function ", fnStart);
  assert.notEqual(nextStart, -1, "following declaration not found");
  const extractedProfile = source.slice(fnStart, nextStart).trimEnd();

  const matchStart = source.indexOf("function sceneObjectMaterialInputsMatch(");
  assert.notEqual(matchStart, -1, "sceneObjectMaterialInputsMatch declaration not found");
  const keysStart = source.indexOf("const sceneObjectMaterialInputKeys =");
  assert.notEqual(keysStart, -1, "sceneObjectMaterialInputKeys declaration not found");
  assert.ok(keysStart < matchStart, "sceneObjectMaterialInputKeys must precede the matcher");
  const keysEnd = source.indexOf("];", keysStart);
  assert.notEqual(keysEnd, -1, "sceneObjectMaterialInputKeys array terminator not found");
  const extractedKeys = source.slice(keysStart, keysEnd + 2).trimEnd();

  const matchNextStart = source.indexOf("\n  function ", matchStart);
  assert.notEqual(matchNextStart, -1, "following declaration not found");
  const extractedMatch = source.slice(matchStart, matchNextStart).trimEnd();

  const profiles = new WeakMap<object, unknown>();
  const profileContext: Record<string, unknown> = {
    sceneMaterialInputEqual,
    sceneMaterialTintEqual,
    sceneLastMaterialProfileEntryRef: null,
    sceneObjectMaterialProfiles: profiles,
    sceneMaterialProfileRegistryVersion: 7,
    normalizeSceneMaterialKind: (kind: unknown) => {
      throw new Error(`scene-material-cache-miss:${String(kind)}`);
    },
  };
  vm.runInNewContext(
    `${extractedKeys}\n${extractedMatch}\n${extractedProfile}\n` +
      `;globalThis.sceneObjectMaterialInputKeys = sceneObjectMaterialInputKeys;` +
      `globalThis.sceneObjectMaterialProfile = sceneObjectMaterialProfile;`,
    profileContext,
  );
  const sceneObjectMaterialInputKeys = profileContext.sceneObjectMaterialInputKeys as string[];
  const sceneObjectMaterialProfile = profileContext.sceneObjectMaterialProfile as (
    material: unknown,
  ) => unknown;
  assert.equal(typeof sceneObjectMaterialProfile, "function");

  type Uniforms = { uColor: number[]; nested: { values: number[] } };
  const uniforms: Uniforms = { uColor: [0.25, 0.5, 1], nested: { values: [1, 2, 3] } };
  const marker = { id: "cached-profile" };
  const snapshotInputs = (value: Uniforms) =>
    deepFreeze(
      sceneObjectMaterialInputKeys.map((key) =>
        key === "customUniforms" ? structuredClone(value) : undefined,
      ),
    ) as unknown[];
  const seededInputs = snapshotInputs(uniforms);
  const seededEntry = Object.freeze({
    registryVersion: 7,
    rev: 1,
    inputs: seededInputs,
    profile: marker,
  });

  // The renderer hands the predecessor's exact entry to its successor.
  const predecessor: Record<string, unknown> = { _matRev: 1 };
  const successor: Record<string, unknown> = { _matRev: 2 };
  profiles.set(predecessor, seededEntry);
  profiles.set(successor, seededEntry);

  const liveUniforms = structuredClone(uniforms);
  let uniformReads = 0;
  Object.defineProperty(successor, "customUniforms", {
    enumerable: true,
    get() {
      uniformReads += 1;
      return liveUniforms;
    },
  });

  assert.equal(sceneObjectMaterialProfile(successor), marker);
  assert.ok(uniformReads > 0, "rev bump must revalidate the nested uniforms");

  const upgraded = profiles.get(successor) as {
    registryVersion: number;
    rev: number;
    inputs: unknown[];
    profile: unknown;
  };
  assert.notEqual(upgraded, seededEntry);
  assert.equal(upgraded.registryVersion, 7);
  assert.equal(upgraded.rev, 2);
  assert.equal(upgraded.inputs, seededInputs);
  assert.equal(upgraded.profile, marker);
  assert.ok(Object.isFrozen(seededEntry));
  assert.equal(profiles.get(predecessor), seededEntry);
  assert.equal(seededEntry.rev, 1);

  const readsAfterUpgrade = uniformReads;
  assert.equal(sceneObjectMaterialProfile(successor), marker);
  assert.equal(uniformReads, readsAfterUpgrade);
  assert.equal(profiles.get(successor), upgraded);
  assert.ok(Object.isFrozen(seededEntry));

  successor._matRev = 3;
  liveUniforms.uColor[2] = 0.999;
  assert.throws(() => sceneObjectMaterialProfile(successor), /scene-material-cache-miss/);

  const unrevisedUniforms = structuredClone(uniforms);
  const unrevised: Record<string, unknown> = { customUniforms: unrevisedUniforms };
  profiles.set(
    unrevised,
    Object.freeze({
      registryVersion: 7,
      rev: 1,
      inputs: snapshotInputs(uniforms),
      profile: marker,
    }),
  );
  assert.equal(sceneObjectMaterialProfile(unrevised), marker);
  unrevisedUniforms.nested.values[0] = 99;
  assert.throws(() => sceneObjectMaterialProfile(unrevised), /scene-material-cache-miss/);
});

function deepFreeze(value: unknown): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (ArrayBuffer.isView(value as ArrayBufferView)) {
    return value;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

function makeMaterial(): Record<string, unknown> {
  return {
    materialKind: "standard",
    color: "#8de1ff",
    opacity: 0.75,
    texture: "textures/albedo.png",
    normalMap: "textures/normal.png",
    roughnessMap: "textures/roughness.png",
    metalnessMap: "textures/metalness.png",
    occlusionMap: "textures/occlusion.png",
    emissiveMap: "textures/emissive.png",
    customVertex: "void main() { /* vertex */ }",
    customFragment: "void main() { /* fragment */ }",
    customUniforms: {
      uColor: [0.25, 0.5, 1],
      uEmissiveColor: [1, 0.2, 0.05],
      uTint: [0.1, 0.2, 0.3],
      uPattern: [1, 2, 3, 4],
      uScale: [2, 3],
      uOffset: [-1.5, 0.25],
      uWeights: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      uMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 5, 6, 1]),
      uIndices: new Uint16Array([0, 1, 2, 3]),
      uFlags: new Uint8Array([1, 0, 1, 0]),
      nested: {
        sampledPath: "textures/detail/normal.png",
        source: "uniform sampler2D uDetail;",
        settings: {
          wrapS: "repeat",
          wrapT: "clampToEdge",
          colorSpace: "linear",
          minFilter: "linearMipmapLinear",
          magFilter: "linear",
          anisotropy: 8,
          lodBias: -0.5,
        },
      },
    },
    textureDescriptors: {
      maps: [
        {
          slot: "albedo",
          path: "textures/albedo.png",
          settings: { colorSpace: "srgb", wrap: "repeat" },
          sampledPaths: ["textures/albedo.png", "textures/albedo@2x.png"],
        },
        {
          slot: "normal",
          path: "textures/normal.png",
          settings: { colorSpace: "linear", normalScale: [1, -1] },
          sampledPaths: ["textures/normal.png"],
        },
      ],
      samplers: [
        { name: "albedoSampler", path: "textures/albedo.png", wrap: "repeat" },
        { name: "normalSampler", path: "textures/normal.png", wrap: "repeat" },
      ],
    },
    shaderLayout: {
      attributes: [
        { name: "position", type: "vec3" },
        { name: "normal", type: "vec3" },
      ],
      uniforms: [{ name: "uColor", type: "vec3" }],
    },
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

test("exact deep clone hits for custom uniform descriptors", () => {
  const value = makeMaterial();
  const snapshot = clone(value);
  assert.equal(sceneMaterialInputEqual(value, snapshot), true);
  assert.equal(sceneMaterialInputEqual(snapshot, value), true);
});

test("reordered keys hit; renamed keys and non-enumerable shadows miss", () => {
  const value = {
    alpha: 1,
    nested: { x: "a", y: [1, 2], z: { p: true, q: null } },
    omega: "end",
  };
  const reordered: Record<string, unknown> = {};
  reordered.omega = "end";
  reordered.nested = { z: { q: null, p: true }, y: [1, 2], x: "a" };
  reordered.alpha = 1;
  assert.equal(sceneMaterialInputEqual(value, reordered), true);
  assert.equal(sceneMaterialInputEqual(reordered, value), true);

  // Multiple keys moved, but one is renamed (alpha -> beta).
  const renamed: Record<string, unknown> = {};
  renamed.omega = "end";
  renamed.nested = { z: { q: null, p: true }, y: [1, 2], x: "a" };
  renamed.beta = 1;
  assert.equal(sceneMaterialInputEqual(value, renamed), false);
  assert.equal(sceneMaterialInputEqual(renamed, value), false);

  const changed = clone(reordered) as typeof value;
  changed.alpha = 99;
  assert.equal(sceneMaterialInputEqual(value, changed), false);
  assert.equal(sceneMaterialInputEqual(changed, value), false);

  // A non-enumerable same-valued shadow plus an unrelated key keeps the
  // key count equal but cannot replace a missing own-enumerable key.
  const present = { nested: { needed: 42, keep: 1 } };
  const shadowNested: Record<string, unknown> = { keep: 1, unrelated: 7 };
  Object.defineProperty(shadowNested, "needed", {
    value: 42,
    enumerable: false,
  });
  const shadow = { nested: shadowNested };
  assert.equal(
    Object.keys(present.nested).length,
    Object.keys(shadowNested).length,
  );
  assert.equal(sceneMaterialInputEqual(present, shadow), false);
  assert.equal(sceneMaterialInputEqual(shadow, present), false);
});

test("reused snapshot matches new value objects by deep equality", () => {
  const snapshot = clone(makeMaterial());
  assert.notEqual(snapshot, makeMaterial());
  assert.equal(sceneMaterialInputEqual(makeMaterial(), snapshot), true);
  assert.equal(sceneMaterialInputEqual(makeMaterial(), snapshot), true);

  const changed = makeMaterial();
  (changed.customUniforms as Record<string, unknown>).uColor = [0.25, 0.5, 0.999];
  assert.equal(sceneMaterialInputEqual(changed, snapshot), false);
  // Nested miss does not mutate the reused snapshot.
  assert.equal(sceneMaterialInputEqual(makeMaterial(), snapshot), true);
});

test("in-place nested mutations miss, including same-cardinality changes", () => {
  const cases: Array<{ name: string; mutate: (value: any) => void }> = [
    {
      name: "replace a nested color component",
      mutate: (value) => {
        value.customUniforms.uColor[2] = 0.75;
      },
    },
    {
      name: "replace a nested sampled path",
      mutate: (value) => {
        value.customUniforms.nested.sampledPath = "textures/other.png";
      },
    },
    {
      name: "replace a source string",
      mutate: (value) => {
        value.customUniforms.nested.source = "uniform sampler2D uOther;";
      },
    },
    {
      name: "replace a typed-array element",
      mutate: (value) => {
        value.customUniforms.uWeights[1] = 9;
      },
    },
    {
      name: "append to a nested array",
      mutate: (value) => {
        value.customUniforms.uPattern.push(5);
      },
    },
    {
      name: "append a sampler descriptor",
      mutate: (value) => {
        value.textureDescriptors.samplers.push({
          name: "detailSampler",
          path: "textures/detail.png",
          wrap: "repeat",
        });
      },
    },
    {
      name: "delete a nested setting",
      mutate: (value) => {
        delete value.customUniforms.nested.settings.anisotropy;
      },
    },
    {
      name: "delete a map setting",
      mutate: (value) => {
        delete value.textureDescriptors.maps[0].settings.wrap;
      },
    },
    {
      name: "rename a key keeping the same cardinality",
      mutate: (value) => {
        value.customUniforms.renamedTint = value.customUniforms.uTint;
        delete value.customUniforms.uTint;
      },
    },
    {
      name: "rename a nested setting keeping the same cardinality",
      mutate: (value) => {
        value.customUniforms.nested.settings.anisotropyLevel = value.customUniforms.nested.settings.anisotropy;
        delete value.customUniforms.nested.settings.anisotropy;
      },
    },
    {
      name: "swap two distinct components keeping cardinality",
      mutate: (value) => {
        const tint = value.customUniforms.uTint as number[];
        const first = tint[0];
        tint[0] = tint[1];
        tint[1] = first;
      },
    },
  ];

  for (const { name, mutate } of cases) {
    const snapshot = clone(makeMaterial());
    const value = clone(makeMaterial());
    mutate(value);
    assert.equal(sceneMaterialInputEqual(value, snapshot), false, name);
  }
});

test("arrays never equal records and vice versa", () => {
  assert.equal(sceneMaterialInputEqual([1, 2, 3], { 0: 1, 1: 2, 2: 3 }), false);
  assert.equal(sceneMaterialInputEqual({ 0: 1, 1: 2, 2: 3 }, [1, 2, 3]), false);
  assert.equal(sceneMaterialInputEqual([1, [2, 3]], [1, { 0: 2, 1: 3 }]), false);
  assert.equal(sceneMaterialInputEqual({ list: [1, 2] }, { list: { 0: 1, 1: 2 } }), false);
});

test("NaN, signed zero, and null use exact scalar semantics", () => {
  assert.equal(sceneMaterialInputEqual(NaN, NaN), true);
  assert.equal(sceneMaterialInputEqual({ value: NaN }, { value: NaN }), true);
  assert.equal(sceneMaterialInputEqual([NaN], [NaN]), true);
  assert.equal(sceneMaterialInputEqual({ nested: { value: NaN } }, { nested: { value: NaN } }), true);
  assert.equal(sceneMaterialInputEqual({ value: NaN }, { value: 0 }), false);

  assert.equal(sceneMaterialInputEqual(0, -0), false);
  assert.equal(sceneMaterialInputEqual(-0, -0), true);
  assert.equal(sceneMaterialInputEqual([0], [-0]), false);
  assert.equal(sceneMaterialInputEqual([-0], [-0]), true);
  assert.equal(sceneMaterialInputEqual([[1, 0]], [[1, -0]]), false);
  assert.equal(sceneMaterialInputEqual({ nested: [0] }, { nested: [-0] }), false);

  assert.equal(sceneMaterialInputEqual(null, null), true);
  assert.equal(sceneMaterialInputEqual({ value: null }, { value: null }), true);
  assert.equal(sceneMaterialInputEqual([null], [null]), true);
  assert.equal(sceneMaterialInputEqual(null, undefined), false);
  assert.equal(sceneMaterialInputEqual({ value: null }, { value: undefined }), false);
  assert.equal(sceneMaterialInputEqual([null], [undefined]), false);
  assert.equal(sceneMaterialInputEqual({ value: null }, {}), false);
  assert.equal(sceneMaterialInputEqual({}, { value: null }), false);
});

test("inherited keys are ignored, matching Object.keys comparison", () => {
  const withInherited: Record<string, unknown> = Object.create({ inheritedOnly: "secret" });
  withInherited.own = 1;
  withInherited.nested = { own: [1, 2] };

  const plain: Record<string, unknown> = { own: 1, nested: { own: [1, 2] } };
  assert.equal(sceneMaterialInputEqual(withInherited, plain), true);
  assert.equal(sceneMaterialInputEqual(plain, withInherited), true);

  // An inherited difference alone does not change the own-key comparison.
  const otherInherited: Record<string, unknown> = Object.create({ inheritedOnly: "different" });
  otherInherited.own = 1;
  otherInherited.nested = { own: [1, 2] };
  assert.equal(sceneMaterialInputEqual(withInherited, otherInherited), true);

  // Own keys still must match exactly.
  const differentOwn: Record<string, unknown> = { own: 1, nested: { own: [1, 2] }, extra: true };
  assert.equal(sceneMaterialInputEqual(withInherited, differentOwn), false);
});

test("sparse holes differ from explicit undefined", () => {
  const sparseTwo: number[] = new Array(2);
  const sparseTwoAgain: number[] = new Array(2);
  assert.equal(sceneMaterialInputEqual(sparseTwo, sparseTwoAgain), true);
  assert.equal(sceneMaterialInputEqual(sparseTwo, [undefined, undefined]), false);
  assert.equal(sceneMaterialInputEqual([undefined, undefined], sparseTwo), false);
  assert.equal(sceneMaterialInputEqual([undefined], new Array(1)), false);
  assert.equal(sceneMaterialInputEqual(new Array(1), [undefined]), false);
  assert.equal(sceneMaterialInputEqual([1, , 3], [1, undefined, 3]), false);
  assert.equal(sceneMaterialInputEqual([1, , 3], [1, , 3]), true);
  assert.equal(
    sceneMaterialInputEqual({ values: new Array(2) }, { values: [undefined, undefined] }),
    false,
  );
});

test("comparisons never mutate user data", () => {
  const failing = makeMaterial();
  const passing = makeMaterial();
  const failingBefore = clone(failing);
  const passingBefore = clone(passing);
  deepFreeze(failing);
  deepFreeze(passing);

  assert.equal(sceneMaterialInputEqual(failing, passing), true);

  const mutated = makeMaterial();
  (mutated.customUniforms as any).uColor[0] = 9;
  const mutatedBefore = clone(mutated);
  deepFreeze(mutated);
  assert.equal(sceneMaterialInputEqual(mutated, passing), false);
  assert.equal(sceneMaterialInputEqual(mutated, mutatedBefore), true);

  assert.equal(sceneMaterialInputEqual(failing, failingBefore), true);
  assert.equal(sceneMaterialInputEqual(passing, passingBefore), true);
  assert.deepEqual(clone(failing), failingBefore);
  assert.deepEqual(clone(mutated), mutatedBefore);
});

if (process.env.GOSX_MAT_PROFILE_BENCH === "1") {
  test("informational sceneMaterialInputEqual timing (opt-in)", () => {
    const value = makeMaterial();
    // 72 cloned snapshots of a representative material.
    const snapshots = Array.from({ length: 72 }, () => clone(makeMaterial()));

    // Warm both the extracted comparator and the material/snapshot data.
    let warmEqual = 0;
    for (let i = 0; i < 2000; i += 1) {
      if (sceneMaterialInputEqual(value, snapshots[i % snapshots.length])) {
        warmEqual += 1;
      }
    }
    assert.equal(warmEqual, 2000);

    const batches = 5;
    const comparisonsPerBatch = 12000;
    for (let batch = 1; batch <= batches; batch += 1) {
      let equalCount = 0;
      const start = performance.now();
      for (let i = 0; i < comparisonsPerBatch; i += 1) {
        if (sceneMaterialInputEqual(value, snapshots[i % snapshots.length])) {
          equalCount += 1;
        }
      }
      const elapsed = performance.now() - start;
      assert.equal(equalCount, comparisonsPerBatch);
      console.log(
        `sceneMaterialInputEqual bench batch ${batch}/${batches}: ` +
          `${elapsed.toFixed(3)}ms for ${comparisonsPerBatch} comparisons (${equalCount} equal)`,
      );
    }
  });
}
