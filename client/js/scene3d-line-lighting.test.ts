'use strict';
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");

// Loads actual bootstrap fragments into a vm context (no full runtime/browser),
// then checks the prepared line-lighting path against original sceneLitColorRGBA.
const read = (name: string): string => fs.readFileSync(__dirname + "/bootstrap-src/" + name, "utf8");
function frag(src: string, name: string, end?: string): string {
  const start = src.indexOf("function " + name + "(");
  assert.ok(start >= 0, name + " fragment");
  let stop = src.length;
  for (const m of ["\n  function ", "\n  // ---", end].filter((m): m is string => typeof m === "string" && m.length > 0)) {
    const i = src.indexOf(m, start + 1);
    if (i >= 0) stop = Math.min(stop, i);
  }
  return src.slice(start, stop);
}
const mathSrc = read("11-scene-math.ts"), utilsSrc = read("10-runtime-scene-utils.ts");
const lightingSrc = read("14-scene-lighting.ts");
const geometrySrc = read("12-scene-geometry.ts");
const circleStart = geometrySrc.indexOf("function circleSegments");
const cylinderStart = geometrySrc.indexOf("function cylinderSegments");
assert.ok(circleStart >= 0 && cylinderStart > circleStart, "geometry fragment markers");
const geometryFragment = geometrySrc.slice(circleStart, cylinderStart);
const helpers = [
  frag(utilsSrc, "sceneNumber", "\n  // Publish"),
  ...["sceneAddPoint", "sceneScalePoint", "sceneMultiplyPoint", "scenePointLength", "sceneNormalizePoint", "sceneDotPoint", "sceneSafeNormal", "clamp01", "sceneColorPoint", "sceneColorRGBA"].map((n) => frag(mathSrc, n)),
  frag(read("13-scene-material.ts"), "sceneMaterialEmissive"),
  frag(read("10-runtime-scene-core.ts"), "sceneFiniteNonnegative"),
].join("\n");
type Vec3 = { x: number; y: number; z: number };
type Material = { color?: unknown; emissive?: unknown; emissiveIntensity?: unknown };
type Light = {
  kind?: string; color?: unknown; groundColor?: unknown; intensity?: number;
  x?: number; y?: number; z?: number; range?: number;
  directionX?: number; directionY?: number; directionZ?: number;
  angle?: number; penumbra?: number;
};
type Environment = {
  ambientIntensity?: number; ambientColor?: unknown;
  skyIntensity?: number; skyColor?: unknown;
  groundIntensity?: number; groundColor?: unknown; exposure?: number;
};
type Prepared = Record<string, unknown> & { active: boolean };
type LitColorFn = (material: Material, point: Vec3, normal: Vec3, lights: Light[] | null, environment: Environment | null) => number[];
type PrepareFn = (material: Material, lights: Light[] | null, environment: Environment | null) => Prepared;
type PreparedFn = (prepared: Prepared, point: Vec3, normal: Vec3) => number[];
// Original unprepared reference, preserved verbatim as an independent raw
// JS implementation (moved out of 14-scene-lighting.ts; same VM context).
const unpreparedReference: string = String.raw`
  function sceneEnvironmentLightContribution(baseColor, normal, environment) {
    let lighting = { x: 0, y: 0, z: 0 };
    if (sceneNumber(environment && environment.ambientIntensity, 0) > 0) {
      lighting = sceneAddPoint(lighting, sceneMultiplyPoint(
        baseColor,
        sceneScalePoint(sceneColorPoint(environment && environment.ambientColor, { x: 1, y: 1, z: 1 }), sceneNumber(environment && environment.ambientIntensity, 0)),
      ));
    }
    if (sceneNumber(environment && environment.skyIntensity, 0) > 0 || sceneNumber(environment && environment.groundIntensity, 0) > 0) {
      const hemi = clamp01((normal.y * 0.5) + 0.5);
      const sky = sceneScalePoint(sceneColorPoint(environment && environment.skyColor, { x: 0.88, y: 0.94, z: 1 }), sceneNumber(environment && environment.skyIntensity, 0) * hemi);
      const ground = sceneScalePoint(sceneColorPoint(environment && environment.groundColor, { x: 0.12, y: 0.16, z: 0.22 }), sceneNumber(environment && environment.groundIntensity, 0) * (1 - hemi));
      lighting = sceneAddPoint(lighting, sceneMultiplyPoint(baseColor, sceneAddPoint(sky, ground)));
    }
    return lighting;
  }

  function sceneAmbientLightContribution(baseColor, light) {
    return sceneMultiplyPoint(
      baseColor,
      sceneScalePoint(sceneColorPoint(light && light.color, { x: 1, y: 1, z: 1 }), sceneNumber(light && light.intensity, 0)),
    );
  }

  function sceneDirectionalLightContribution(baseColor, normal, light) {
    const direction = sceneNormalizePoint({
      x: -sceneNumber(light && light.directionX, 0),
      y: -sceneNumber(light && light.directionY, -1),
      z: -sceneNumber(light && light.directionZ, 0),
    });
    const diffuse = clamp01(sceneDotPoint(normal, direction));
    if (diffuse <= 0) {
      return { x: 0, y: 0, z: 0 };
    }
    return sceneMultiplyPoint(
      baseColor,
      sceneScalePoint(sceneColorPoint(light && light.color, { x: 1, y: 1, z: 1 }), sceneNumber(light && light.intensity, 0) * diffuse),
    );
  }

  function scenePointLightContribution(baseColor, worldPoint, normal, light) {
    const offset = {
      x: sceneNumber(light && light.x, 0) - sceneNumber(worldPoint && worldPoint.x, 0),
      y: sceneNumber(light && light.y, 0) - sceneNumber(worldPoint && worldPoint.y, 0),
      z: sceneNumber(light && light.z, 0) - sceneNumber(worldPoint && worldPoint.z, 0),
    };
    const distance = Math.max(0.0001, scenePointLength(offset));
    const diffuse = clamp01(sceneDotPoint(normal, sceneScalePoint(offset, 1 / distance)));
    if (diffuse <= 0) {
      return { x: 0, y: 0, z: 0 };
    }
    const attenuation = scenePointLightAttenuation(light, distance);
    if (attenuation <= 0) {
      return { x: 0, y: 0, z: 0 };
    }
    return sceneMultiplyPoint(
      baseColor,
      sceneScalePoint(sceneColorPoint(light && light.color, { x: 1, y: 1, z: 1 }), sceneNumber(light && light.intensity, 0) * diffuse * attenuation),
    );
  }

  function sceneSpotLightContribution(baseColor, worldPoint, normal, light) {
    const offset = {
      x: sceneNumber(light && light.x, 0) - sceneNumber(worldPoint && worldPoint.x, 0),
      y: sceneNumber(light && light.y, 0) - sceneNumber(worldPoint && worldPoint.y, 0),
      z: sceneNumber(light && light.z, 0) - sceneNumber(worldPoint && worldPoint.z, 0),
    };
    const distance = Math.max(0.0001, scenePointLength(offset));
    const lightDir = sceneScalePoint(offset, 1 / distance);
    const spotDir = sceneNormalizePoint({
      x: sceneNumber(light && light.directionX, 0),
      y: sceneNumber(light && light.directionY, -1),
      z: sceneNumber(light && light.directionZ, 0),
    });
    const angle = sceneNumber(light && light.angle, Math.PI / 4);
    const penumbra = clamp01(sceneNumber(light && light.penumbra, 0));
    const outer = Math.cos(angle);
    const inner = Math.cos(angle * (1 - penumbra));
    const cone = clamp01((sceneDotPoint(sceneScalePoint(lightDir, -1), spotDir) - outer) / Math.max(0.001, inner - outer));
    if (cone <= 0) {
      return { x: 0, y: 0, z: 0 };
    }
    const point = scenePointLightContribution(baseColor, worldPoint, normal, light);
    return sceneScalePoint(point, cone);
  }

  function sceneHemisphereLightContribution(baseColor, normal, light) {
    const hemi = clamp01((normal.y * 0.5) + 0.5);
    const sky = sceneScalePoint(sceneColorPoint(light && light.color, { x: 0.88, y: 0.94, z: 1 }), hemi);
    const ground = sceneScalePoint(sceneColorPoint(light && light.groundColor, { x: 0.12, y: 0.16, z: 0.22 }), 1 - hemi);
    return sceneMultiplyPoint(
      baseColor,
      sceneScalePoint(sceneAddPoint(sky, ground), sceneNumber(light && light.intensity, 0)),
    );
  }

  function sceneLightContribution(baseColor, worldPoint, normal, light) {
    switch (light && light.kind) {
      case "ambient":
      case "light-probe":
        return sceneAmbientLightContribution(baseColor, light);
      case "directional":
        return sceneDirectionalLightContribution(baseColor, normal, light);
      case "point":
      case "rect-area":
        return scenePointLightContribution(baseColor, worldPoint, normal, light);
      case "spot":
        return sceneSpotLightContribution(baseColor, worldPoint, normal, light);
      case "hemisphere":
        return sceneHemisphereLightContribution(baseColor, normal, light);
      default:
        return { x: 0, y: 0, z: 0 };
    }
  }

  function sceneLitColorRGBA(material, worldPoint, normal, lights, environment) {
    const base = sceneColorRGBA(material && material.color, [0.55, 0.88, 1, 1]);
    if (!sceneLightingActive(lights, environment)) {
      return base;
    }
    const safeNormal = sceneSafeNormal(normal);
    const baseColor = { x: base[0], y: base[1], z: base[2] };
    const emissive = clamp01(sceneMaterialEmissive(material));
    let lighting = sceneEnvironmentLightContribution(baseColor, safeNormal, environment);
    for (const light of Array.isArray(lights) ? lights : []) {
      lighting = sceneAddPoint(lighting, sceneLightContribution(baseColor, worldPoint, safeNormal, light));
    }
    const exposure = sceneNumber(environment && environment.exposure, 1);
    let lit = sceneAddPoint(
      sceneScalePoint(baseColor, emissive),
      sceneScalePoint(lighting, exposure),
    );
    lit = sceneAddPoint(lit, sceneScalePoint(baseColor, 0.06));
    return [clamp01(lit.x), clamp01(lit.y), clamp01(lit.z), base[3]];
  }
`;
const context = vm.createContext(Object.create(null));
vm.runInContext(helpers + "\n" + lightingSrc + "\n" + unpreparedReference + "\n" + geometryFragment, context);
const {
  sceneLitColorRGBA, scenePrepareLitColorRGBA, sceneLitColorRGBAPrepared,
  sphereSegments, circleSegments,
} = context as unknown as {
  sceneLitColorRGBA: LitColorFn;
  scenePrepareLitColorRGBA: PrepareFn;
  sceneLitColorRGBAPrepared: PreparedFn;
  sphereSegments: (object: { radius: number; segments: number }) => readonly unknown[];
  circleSegments: (radius: number, plane: string, segments: number) => unknown[];
};

const points = [
  { x: 0, y: 0, z: 0 },
  { x: 1.5, y: -2, z: 3 },
  { x: -4, y: 0.25, z: 0.75 },
];
const normals = [
  { x: 0, y: 1, z: 0 },
  { x: 0.6, y: -0.8, z: 0.2 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 0, z: 0 },
];

function assertParity(material: Material, lights: Light[] | null, environment: Environment | null, label: string): void {
  const prepared = scenePrepareLitColorRGBA(material, lights, environment);
  for (const p of points) {
    for (const n of normals) {
      assert.deepEqual(
        sceneLitColorRGBAPrepared(prepared, p, n),
        sceneLitColorRGBA(material, p, n, lights, environment),
        `${label} at ${JSON.stringify(p)} / ${JSON.stringify(n)}`,
      );
    }
  }
}

test("prepared line lighting matches original sceneLitColorRGBA", () => {
  const material: Material = { color: "#af4912", emissive: 0.3 };
  const lights: Light[] = [
    { kind: "ambient", color: "rgba(50,100,200,0.7)", intensity: 0.4 },
    { kind: "directional", color: "#e6ccff", intensity: 1.3, directionX: 0.5, directionY: -2, directionZ: -0.25 },
    { kind: "point", color: "rgba(255,153,77,0.9)", intensity: 2, x: 1, y: 2, z: -1, range: 10 },
    { kind: "rect-area", color: { x: 0.4, y: 1, z: 0.5 }, intensity: 0.8, x: -2, y: 0, z: 2 },
    { kind: "spot", color: "rgb(255,255,102)", intensity: 1.7, x: 0, y: 3, z: 0, directionX: 0, directionY: -1, directionZ: 0, angle: 0.6, penumbra: 0.4 },
    { kind: "hemisphere", color: "#b3e6ff", groundColor: "rgba(77,51,26,0.8)", intensity: 0.9 },
    { kind: "light-probe", color: "rgba(51,77,102,0.5)", intensity: 0.5 },
    { kind: "mystery", intensity: 5 },
    {},
  ];
  const environment: Environment = {
    ambientIntensity: 0.35, ambientColor: "#ffe6cc",
    skyIntensity: 0.7, skyColor: "rgba(102,153,255,0.6)",
    groundIntensity: 0.25, groundColor: "#4d3320",
    exposure: 1.4,
  };
  assertParity(material, lights, environment, "varied lights + environment");
  // In-place edits: re-preparing picks up every changed field (no caching).
  lights[1].intensity = 0.15;
  lights[1].color = "#102030";
  lights[1].directionY = 3;
  lights[2].x = -7; lights[2].y = 0.5; lights[2].z = 4; lights[2].range = 3;
  lights[2].color = "rgba(10,20,30,0.4)"; lights[2].intensity = 0.25;
  lights[4].angle = 1.1; lights[4].penumbra = 0;
  environment.skyIntensity = 0;
  environment.ambientColor = "rgba(200,100,50,0.5)";
  environment.skyColor = "#000080";
  environment.exposure = 0.5;
  material.color = "rgba(50,100,200,0.7)";
  material.emissiveIntensity = 0.8;
  assertParity(material, lights, environment, "changed values re-prepared");
});

test("prepared line lighting fallbacks match original", () => {
  assertParity({}, [], {}, "no lights, no environment");
  assertParity({ color: "#0a141e" }, null, null, "null lights/environment");
  assertParity({}, [{ kind: "directional" }, { kind: "spot", x: 1 }, { kind: "point", intensity: 3 }], { exposure: 2 }, "missing fields");
  assertParity({}, [{ kind: "ambient", intensity: 1 }], { ambientIntensity: 0, skyIntensity: 0, groundIntensity: 1 }, "ground-only hemisphere env");
});

test("sphere segments are cached per object and invalidated by in-place edits", () => {
  const fresh = (radius: number, segments: number): unknown[] =>
    [...circleSegments(radius, "xy", segments), ...circleSegments(radius, "xz", segments), ...circleSegments(radius, "yz", segments)];
  // Cross-realm (vm) arrays fail prototype-strict deepEqual; compare by value.
  const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v)) as unknown;
  const object = { radius: 2, segments: 6 };
  const first = sphereSegments(object);
  assert.equal(sphereSegments(object), first, "unchanged object reuses geometry");
  assert.deepEqual(plain(first), plain(fresh(2, 6)));
  assert.ok(Object.isFrozen(first) && first.every((s) => Object.isFrozen(s)), "cached geometry is immutable");

  object.radius = 3;
  const resized = sphereSegments(object);
  assert.notEqual(resized, first, "radius edit invalidates");
  assert.deepEqual(plain(resized), plain(fresh(3, 6)));

  object.segments = 4;
  const resegmented = sphereSegments(object);
  assert.notEqual(resegmented, resized, "segments edit invalidates");
  assert.deepEqual(plain(resegmented), plain(fresh(3, 4)));
  assert.equal(sphereSegments(object), resegmented, "new values cached again");

  const other = { radius: 3, segments: 4 };
  assert.notEqual(sphereSegments(other), resegmented, "distinct objects do not share entries");
  assert.deepEqual(plain(sphereSegments(other)), plain(resegmented));
});

test("raw scene wrappers, postFX precedence, and normalized shader fields", () => {
  const coreSrc = read("10-runtime-scene-core.ts");
  const stubs = `
    function sceneIsPlainObject(value) {
      return Boolean(value) && typeof value === "object" && !Array.isArray(value);
    }
    function sceneObjectMaterialValue(item, key) {
      return item && item.material && key in item.material ? item.material[key] : item && item[key];
    }
  `;
  const code = [
    stubs,
    frag(coreSrc, "sceneProps"),
    frag(coreSrc, "rawSceneArray"),
    frag(coreSrc, "rawScenePostEffects"),
    frag(coreSrc, "sceneCloneData"),
    frag(coreSrc, "sceneNormalizedShaderFields"),
  ].join("\n");
  const context: Record<string, unknown> = {};
  vm.runInNewContext(code, context);
  const {
    sceneProps, rawSceneArray, rawScenePostEffects, sceneNormalizedShaderFields,
  } = context as unknown as {
    sceneProps: (props: unknown) => Record<string, unknown> | null;
    rawSceneArray: (props: Record<string, unknown>, key: string) => unknown[];
    rawScenePostEffects: (props: Record<string, unknown>) => unknown[];
    sceneNormalizedShaderFields: (
      item: Record<string, unknown>, current: Record<string, unknown>, routed: boolean,
    ) => Record<string, unknown>;
  };
  const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v)) as unknown;

  // sceneProps / rawSceneArray: nested wins (even empty), invalid nested falls back.
  const nested: unknown[] = [];
  const top: unknown[] = [{ id: "top" }];
  assert.equal(sceneProps({ scene: { lights: nested } })?.lights, nested);
  assert.equal(sceneProps({ scene: "nope" }), null);
  assert.equal(sceneProps(null), null);
  assert.equal(rawSceneArray({ lights: top, scene: { lights: nested } }, "lights"), nested, "empty nested array overrides top-level");
  assert.equal(rawSceneArray({ lights: top, scene: { lights: "nope" } }, "lights"), top, "invalid nested falls back to top-level");
  assert.deepEqual(plain(rawSceneArray({ scene: { lights: 42 } }, "lights")), []);
  assert.deepEqual(plain(rawSceneArray({}, "lights")), []);

  // rawScenePostEffects precedence: scene.postEffects > scene.postFX > props.postEffects > props.postFX.
  const fx = (name: string): unknown[] => [{ name }];
  assert.deepEqual(plain(rawScenePostEffects({
    postEffects: fx("props-postEffects"), postFX: fx("props-postFX"),
    scene: { postEffects: fx("scene-postEffects"), postFX: fx("scene-postFX") },
  })), plain(fx("scene-postEffects")));
  assert.deepEqual(plain(rawScenePostEffects({
    postEffects: fx("props-postEffects"), postFX: fx("props-postFX"),
    scene: { postFX: fx("scene-postFX") },
  })), plain(fx("scene-postFX")));
  assert.deepEqual(plain(rawScenePostEffects({
    postEffects: fx("props-postEffects"), postFX: fx("props-postFX"), scene: {},
  })), plain(fx("props-postEffects")));
  assert.deepEqual(plain(rawScenePostEffects({ postFX: fx("props-postFX") })), plain(fx("props-postFX")));
  assert.deepEqual(plain(rawScenePostEffects({
    postEffects: fx("props-postEffects"), scene: { postEffects: [] },
  })), [], "empty scene postEffects overrides");
  assert.deepEqual(plain(rawScenePostEffects({
    postFX: fx("props-postFX"), scene: { postEffects: "nope", postFX: "nope" },
  })), plain(fx("props-postFX")), "invalid nested postFX falls back");

  // sceneNormalizedShaderFields (routed through material stub):
  // "text" keeps raw whitespace, "trim" (shaderSource) trims, "backend" trims + lowercases.
  const uniforms = { gain: 2, tint: "#fff" };
  const item = {
    material: {
      customFragment: "  raw fragment  ",
      shaderSource: "  trimmed source  ",
      shaderBackend: " WebGPU ",
      customUniforms: uniforms,
    },
  };
  const current = { customFragment: "fallback-fragment", shaderSource: "fallback-source", shaderBackend: "fallback" };
  const fields = sceneNormalizedShaderFields(item, current, true);
  assert.equal(fields.customFragment, "  raw fragment  ");
  assert.equal(fields.shaderSource, "trimmed source");
  assert.equal(fields.shaderBackend, "webgpu");
  assert.deepEqual(plain(fields.customUniforms), uniforms);
  assert.notEqual(fields.customUniforms, uniforms, "plain uniforms are cloned");
  (fields.customUniforms as Record<string, unknown>).gain = 99;
  assert.equal(uniforms.gain, 2, "mutating clone leaves source unchanged");

  // Non-string routed values fall back to current strings; invalid uniforms clone current or null.
  const fallbackUniforms = { gain: 1 };
  const invalid = sceneNormalizedShaderFields(
    { material: { customFragment: 42, shaderSource: null, shaderBackend: {}, customUniforms: [1, 2] } },
    { ...current, customUniforms: fallbackUniforms },
    true,
  );
  assert.equal(invalid.customFragment, "fallback-fragment");
  assert.equal(invalid.shaderSource, "fallback-source");
  assert.equal(invalid.shaderBackend, "fallback");
  assert.deepEqual(plain(invalid.customUniforms), fallbackUniforms);
  assert.notEqual(invalid.customUniforms, fallbackUniforms, "fallback uniforms are cloned");
  assert.equal(sceneNormalizedShaderFields({}, {}, true).customUniforms, null);
  assert.equal(sceneNormalizedShaderFields({}, {}, true).customFragment, "");

  // Unrouted reads item directly, and just-key calls (format default "") stay optional.
  const direct = sceneNormalizedShaderFields(
    { customFragment: " direct ", customUniforms: { a: 1 } }, current, false,
  );
  assert.equal(direct.customFragment, " direct ");
  assert.deepEqual(plain(direct.customUniforms), { a: 1 });
});

test("Canvas2D falloff keeps its own shape unless the light says its Decay", () => {
  const attenuation = context.scenePointLightAttenuation as (light: object, distance: number) => number;
  for (const [light, distance, want] of [
    [{ range: 10, decay: 2 }, 5, Math.pow(0.5, 1.35)],
    [{ range: 10, decay: 2, decaySet: true }, 5, 0.25],
    [{ range: 10, decay: 1e-30, decaySet: true }, 5, 1], // scene.Zero
    [{ range: 10, decay: 1e-30, decaySet: true }, 11, 0],
    [{ range: 0, decay: 1e-30, decaySet: true }, 50, 1],
    [{ range: 0, decay: 2 }, 5, 1 / (1 + Math.pow(5 * 0.35, 1.35))],
  ] as const) {
    assert.ok(Math.abs(attenuation(light, distance) - want) < 1e-9, `${JSON.stringify(light)} at ${distance}: ${attenuation(light, distance)}, want ${want}`);
  }
});
